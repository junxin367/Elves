//! Antigravity 用户钩子的 WSL 安全写入，以及已下线超时钩子的迁移和卸载清理。
//! 旧名称和包装命令仅用于精确识别历史配置，不再安装脚本或改写命令参数。

use std::collections::BTreeMap;
use std::fs;
#[cfg(windows)]
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
#[cfg(windows)]
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{ApiError, HarnessAuthorization, permissions};

/// NSIS 在删除主程序前清理旧版 Antigravity 超时钩子。
pub const UNINSTALL_MANAGED_HOOKS_ARG: &str = "--uninstall-managed-hooks";
/// 受管钩子台账文件名（正式版位于 `~/.elves/managed-hooks.json`，Debug 版物理隔离于 `~/.elves-debug/`）。
pub const MANAGED_HOOKS_LEDGER_FILE: &str = "managed-hooks.json";
/// 内置受管钩子允许的最大 `-` 连接符数量（用户要求：不允许超出 4 个 `-` 连接）。
pub const MANAGED_HOOK_MAX_HYPHENS: usize = 4;
/// 内置受管钩子除 `elves-<实例名称>-`（或通用钩子 `elves-`）前缀外的最大字符数（用户要求：不允许超出 20 个字符）。
pub const MANAGED_HOOK_MAX_SUFFIX_CHARS: usize = 20;

const LEDGER_VERSION: u32 = 1;
const MAX_LEDGER_BYTES: u64 = 2 * 1024 * 1024;
// 8c38ac338 改名时没有迁移 v1；同一实例可能同时留下两个名称的记录。
const LEGACY_V1: &str = "elves_antigravity_command_timeout";
const LEGACY_TIMEOUT: &str = "elves-antigravity-cmd-timeout";
const LEGACY_V1_WRAPPER: &str = "test -f ~/.elves/hooks/antigravity/elves_antigravity_command_timeout.py && python3 ~/.elves/hooks/antigravity/elves_antigravity_command_timeout.py || printf '{}'";
const ANTIGRAVITY_TIMEOUT_POSIX_SCRIPT_NAME: &str = "elves-antigravity-cmd-timeout.py";
const ANTIGRAVITY_TIMEOUT_MACOS_SCRIPT_NAME: &str = "elves-antigravity-cmd-timeout.sh";
const ANTIGRAVITY_TIMEOUT_WINDOWS_SCRIPT_NAME: &str = "elves-antigravity-cmd-timeout.cmd";
const ANTIGRAVITY_TIMEOUT_POSIX_WRAPPER: &str = "test -f ~/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.py && python3 ~/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.py || printf '{}'";
const ANTIGRAVITY_TIMEOUT_MACOS_WRAPPER: &str = "test -f ~/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.sh && /bin/sh ~/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.sh || printf '{}'";
const ANTIGRAVITY_TIMEOUT_WINDOWS_WRAPPER: &str = r"pushd %USERPROFILE%\.elves\hooks\antigravity 2>nul && (if exist elves-antigravity-cmd-timeout.cmd (call elves-antigravity-cmd-timeout.cmd & popd) else (popd & echo {})) || echo {}";

/// WSL 受管钩子原子写入/脚本清理脚本（经 `wsl_python::CachedScript` 短 `-c` + `stdin` Base64 传输）：
/// 在目标 WSL `(distribution, user)` 用户上下文内执行，保留原文件 `st_mode & 0o7777`（默认新建 hooks.json 为 `0o600`），
/// 校验 `baseDir` 以下无符号链接/非普通文件及可选 `expectedSha256` 与 `(st_ino, st_mtime_ns, st_size)`，避免 UNC 建出 root 属主文件。
#[cfg(windows)]
const WSL_MANAGED_HOOKS_PY: &str = r#"import base64, hashlib, json, os, stat, sys, tempfile

MAX_REQUEST_BYTES = 4 * 1024 * 1024
MAX_FILE_BYTES = 2 * 1024 * 1024


class HookIoError(Exception):
    def __init__(self, code, message, error_code=None):
        self.code = code
        self.message = message
        self.error_code = error_code


def validate_abs_linux_path(raw, label):
    if not isinstance(raw, str) or not raw.startswith("/") or raw == "/" or "\x00" in raw:
        raise HookIoError(400, f"{label} 路径无效")
    parts = [p for p in raw.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        raise HookIoError(400, f"{label} 路径无效")
    return "/" + "/".join(parts)


def check_ancestors_no_symlink(path, base_dir, create_missing=False):
    prefix = base_dir.rstrip("/") + "/"
    if not path.startswith(prefix):
        raise HookIoError(403, "受管钩子路径越出实例用户主目录")
    rel_parts = [p for p in path[len(prefix):].split("/") if p][:-1]
    cur = base_dir.rstrip("/")
    for seg in rel_parts:
        cur = f"{cur}/{seg}"
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            if not create_missing:
                return False
            os.mkdir(cur, 0o755)
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise HookIoError(403, f"拒绝写入包含符号链接或非目录节点的受管钩子路径：{cur}")
    return True


def write_one_file(item):
    path = validate_abs_linux_path(item.get("path"), "受管钩子")
    base_dir = validate_abs_linux_path(item.get("baseDir"), "实例用户主目录")
    content_b64 = item.get("contentB64")
    if not isinstance(content_b64, str):
        raise HookIoError(400, "缺少文件内容")
    data = base64.b64decode(content_b64.encode("ascii"), validate=True)
    if len(data) > MAX_FILE_BYTES:
        raise HookIoError(413, "配置文件超过 2 MiB")
    default_mode = int(item.get("defaultMode") or 0o600) & 0o7777
    expected_sha = item.get("expectedSha256")
    check_ancestors_no_symlink(path, base_dir, create_missing=True)
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        info = None
    if info is not None:
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
            raise HookIoError(403, "受管钩子目标必须为普通文件，未读取或修改符号链接")
        if not (info.st_mode & 0o222):
            raise HookIoError(403, "配置文件为只读，未修改原文件")
        with open(path, "rb") as reader:
            old_bytes = reader.read(MAX_FILE_BYTES + 1)
        if len(old_bytes) > MAX_FILE_BYTES:
            raise HookIoError(413, "配置文件超过 2 MiB")
    else:
        old_bytes = None
    if expected_sha == "__missing__":
        if info is not None:
            raise HookIoError(409, "Antigravity 钩子配置已变化，请重新读取后再保存", "revisionConflict")
    elif isinstance(expected_sha, str) and expected_sha:
        if info is None or hashlib.sha256(old_bytes).hexdigest() != expected_sha:
            raise HookIoError(409, "Antigravity 钩子配置已变化，请重新读取后再保存", "revisionConflict")
    atomic_replace_bytes(path, data, info, default_mode)


def atomic_replace_bytes(path, data, info, default_mode):
    parent = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix=".elves-hooks-", dir=parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), (info.st_mode & 0o7777) if info is not None else default_mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    try:
        try:
            cur = os.lstat(path)
        except FileNotFoundError:
            cur = None
        if cur is not None and (stat.S_ISLNK(cur.st_mode) or not stat.S_ISREG(cur.st_mode)):
            raise HookIoError(403, "受管钩子目标必须为普通文件，未读取或修改符号链接")
        if (info is None) != (cur is None) or (
            info is not None
            and cur is not None
            and (info.st_ino, info.st_mtime_ns, info.st_size) != (cur.st_ino, cur.st_mtime_ns, cur.st_size)
        ):
            raise HookIoError(409, "Antigravity 钩子配置在保存期间发生变化，请重新读取后再保存", "revisionConflict")
        os.replace(tmp, path)
        tmp = None
    finally:
        if tmp is not None:
            try:
                os.unlink(tmp)
            except OSError:
                pass


def cleanup_empty_hook_dirs(parent):
    for _ in range(2):
        if os.path.basename(parent) in ("antigravity", "hooks"):
            try:
                os.rmdir(parent)
            except OSError:
                break
            parent = os.path.dirname(parent)
        else:
            break


def main():
    try:
        raw_req = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw_req) > MAX_REQUEST_BYTES:
            raise HookIoError(413, "请求体超过上限")
        req = json.loads(raw_req.decode("utf-8"))
        if not isinstance(req, dict):
            raise HookIoError(400, "请求体必须为 JSON 对象")
        scripts = req.get("removeScripts", [])
        home = os.path.expanduser("~")
        allowed = {os.path.join(home, ".elves/hooks/antigravity", name) for name in
                   ("elves-antigravity-cmd-timeout.py", "elves_antigravity_command_timeout.py")}
        for script in scripts:
            if script not in allowed:
                raise HookIoError(403, "拒绝清理其他用户或非旧版超时钩子脚本")
            check_ancestors_no_symlink(script, home)
        files = req.get("files") or []
        if not isinstance(files, list):
            raise HookIoError(400, "files 必须为数组")
        for item in files:
            if not isinstance(item, dict):
                raise HookIoError(400, "文件项必须为对象")
            if "removeScripts" in req and (item.get("baseDir") != home or item.get("path") != os.path.join(home, ".gemini/config/hooks.json")):
                raise HookIoError(403, "拒绝清理非当前用户的 Antigravity 钩子配置")
            write_one_file(item)
        for script in scripts:
            if not os.path.lexists(script):
                continue
            if not stat.S_ISREG(os.lstat(script).st_mode):
                raise HookIoError(403, "受管钩子脚本不是普通文件")
            os.unlink(script)
            cleanup_empty_hook_dirs(os.path.dirname(script))
        sys.stdout.write(json.dumps({"ok": True}))
    except HookIoError as err:
        out = {"ok": False, "code": err.code, "message": err.message}
        if err.error_code:
            out["errorCode"] = err.error_code
        sys.stdout.write(json.dumps(out, ensure_ascii=False))
    except Exception as err:
        sys.stdout.write(json.dumps({"ok": False, "code": 503, "message": str(err)[:180]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
"#;

#[cfg(windows)]
static WSL_MANAGED_HOOKS_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new("wsl_managed_hooks.py", WSL_MANAGED_HOOKS_PY);

/// 判断路径是否为 WSL UNC 路径（支持 `\\wsl.localhost\...`、`\\wsl$\...` 及 `\\?\UNC\...`）。
pub(crate) fn is_wsl_unc_path(path: &Path) -> bool {
    elves_core::strip_extended_and_parse_wsl_unc(&path.to_string_lossy())
        .1
        .is_some()
}

/// 仅当在 Windows 宿主机操作非本机且为真实 WSL UNC 路径时，切换到目标 WSL 用户上下文原子写盘。
pub(crate) fn should_use_wsl_user_write(is_local: bool, path: &Path) -> bool {
    cfg!(windows) && !is_local && is_wsl_unc_path(path)
}

fn wsl_linux_path_from_unc(path: &Path) -> Option<String> {
    let (_, wsl_unc) = elves_core::strip_extended_and_parse_wsl_unc(&path.to_string_lossy());
    let (_, tail) = wsl_unc?;
    let linux = format!("/{}", tail.trim_start_matches('/'));
    (linux != "/" && !linux.split('/').any(|seg| seg == "..")).then_some(linux)
}

fn expected_sha256_for_read(raw_text: &str, revision: &str) -> String {
    let missing_revision = elves_core::sha256_hex(&format!("false:{}", elves_core::sha256_hex("")));
    if revision == missing_revision {
        "__missing__".to_owned()
    } else {
        elves_core::sha256_hex(raw_text)
    }
}

fn build_wsl_write_file_item(
    file_path: &Path,
    base_dir: &Path,
    content: &[u8],
    default_mode: u32,
    expected_sha256: Option<&str>,
) -> anyhow::Result<Value> {
    let linux_path = wsl_linux_path_from_unc(file_path)
        .ok_or_else(|| anyhow::anyhow!("无法解析 WSL UNC 目标路径：{}", file_path.display()))?;
    let linux_base = wsl_linux_path_from_unc(base_dir)
        .ok_or_else(|| anyhow::anyhow!("无法解析 WSL UNC 用户主目录：{}", base_dir.display()))?;
    let mut item = json!({
        "path": linux_path,
        "baseDir": linux_base,
        "contentB64": STANDARD.encode(content),
        "defaultMode": default_mode,
    });
    if let Some(sha) = expected_sha256 {
        item["expectedSha256"] = json!(sha);
    }
    Ok(item)
}

#[cfg(windows)]
fn parse_wsl_hooks_script_result(
    status: std::process::ExitStatus,
    stdout: &[u8],
    stderr: &[u8],
) -> anyhow::Result<Value> {
    if !status.success() {
        let diag = crate::wsl_python::summarize_wsl_diagnostic(stderr, stdout);
        anyhow::bail!(
            "{}",
            if diag.is_empty() {
                format!("WSL 写入受管钩子失败（退出状态 {status}）")
            } else {
                diag
            }
        );
    }
    let resp: Value = serde_json::from_slice(stdout)?;
    if resp["ok"].as_bool() != Some(true) {
        let msg = resp["message"].as_str().unwrap_or("WSL 写入受管钩子失败");
        anyhow::bail!("{msg}");
    }
    Ok(resp)
}

#[cfg(windows)]
fn run_wsl_hooks_script_sync_with_hooks<FPooled, FFut, FSync>(
    runtime: Option<tokio::runtime::Handle>,
    run_pooled: FPooled,
    run_sync_no_runtime: FSync,
) -> anyhow::Result<Value>
where
    FPooled: FnOnce() -> FFut + Send + 'static,
    FFut: std::future::Future<
            Output = Result<crate::wsl_python::RunOutput, crate::wsl_python::RunError>,
        > + Send
        + 'static,
    FSync: FnOnce() -> anyhow::Result<Value>,
{
    // OPT-046（R2-MUST-2）：宿主 Tokio 运行时存在时统一经 `wsl_worker::run_pooled_script` 执行
    // （内部已负责安全的未入线 `PreDispatchDisconnected` oneshot 回退并受 `WakePolicy` 与 `ShuttingDown` 保护）；
    // 遇到任何 `Err`（含 `ShuttingDown`/`AfterDispatchDisconnected`/`SlotColdForInFlight`/`WslStopped`）一律直接向上传播，
    // 严禁吞错跌落至裸 `wsl.exe` 同步分支导致关停期逆向起进程或非幂等受管钩子写入脚本双执行。
    if let Some(handle) = runtime {
        let pooled = std::thread::spawn(move || handle.block_on(run_pooled())).join();
        return match pooled {
            Ok(Ok(output)) => {
                parse_wsl_hooks_script_result(output.status, &output.stdout, &output.stderr)
            }
            Ok(Err(run_err)) => Err(anyhow::anyhow!("WSL 写入受管钩子失败：{run_err}")),
            Err(_) => Err(anyhow::anyhow!("WSL 写入受管钩子桥接线程异常终止")),
        };
    }
    if crate::wsl_sidecar::WslSidecarManager::global().is_shutting_down() {
        anyhow::bail!("WSL Sidecar 正在关闭，跳过受管钩子同步写入");
    }
    run_sync_no_runtime()
}

#[cfg(windows)]
fn run_wsl_hooks_script_sync(distribution: &str, user: &str, req: &Value) -> anyhow::Result<Value> {
    if !crate::preferences::valid_distribution_name(distribution) || user.is_empty() {
        anyhow::bail!("WSL 发行版或用户名记录无效");
    }
    let req_bytes = serde_json::to_vec(req)?;
    let dist_owned = distribution.to_owned();
    let user_owned = user.to_owned();
    let req_clone = req_bytes.clone();
    run_wsl_hooks_script_sync_with_hooks(
        tokio::runtime::Handle::try_current().ok(),
        move || async move {
            crate::wsl_worker::run_pooled_script(&crate::wsl_worker::PooledScriptRequest {
                distribution: &dist_owned,
                user: &user_owned,
                cd: None,
                login_shell: false,
                script: &WSL_MANAGED_HOOKS_SCRIPT,
                script_args: &[],
                stdin_bytes: &req_clone,
                timeout: Duration::from_secs(10),
                max_stdout_bytes: 64 * 1024,
                max_stderr_bytes: 8192,
                logger: None,
            })
            .await
        },
        || run_wsl_hooks_script_sync_no_runtime(distribution, user, &req_bytes),
    )
}

#[cfg(windows)]
fn run_wsl_hooks_script_sync_no_runtime(
    distribution: &str,
    user: &str,
    req_bytes: &[u8],
) -> anyhow::Result<Value> {
    let payload = WSL_MANAGED_HOOKS_SCRIPT.encode_payload(req_bytes);
    let bootstrap = WSL_MANAGED_HOOKS_SCRIPT.bootstrap();
    let token = crate::wsl_gateway::next_wsl_token();
    let mut cmd = elves_core::process::hidden_command(crate::wsl_gateway::resolve_wsl_executable());
    cmd.env(crate::wsl_gateway::WSL_TOKEN_ENV, &token);
    let existing_wslenv = std::env::var_os("WSLENV").unwrap_or_default();
    let existing_wslenv_str = existing_wslenv.to_string_lossy();
    let merged_wslenv = if existing_wslenv_str.is_empty() {
        std::ffi::OsString::from(crate::wsl_gateway::WSL_TOKEN_ENV)
    } else if existing_wslenv_str
        .split(':')
        .any(|entry| entry.split('/').next() == Some(crate::wsl_gateway::WSL_TOKEN_ENV))
    {
        existing_wslenv
    } else {
        let mut combined = existing_wslenv;
        combined.push(":");
        combined.push(crate::wsl_gateway::WSL_TOKEN_ENV);
        combined
    };
    cmd.env("WSLENV", merged_wslenv);
    cmd.args([
        "--distribution",
        distribution,
        "--user",
        user,
        "--exec",
        "python3",
        "-c",
        &bootstrap,
    ])
    .stdin(std::process::Stdio::piped())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn()?;
    let writer = child.stdin.take().map(|mut stdin| {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&payload);
        })
    });
    let stdout_reader = child.stdout.take().map(|out| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = out.take(64 * 1024).read_to_end(&mut bytes);
            bytes
        })
    });
    let stderr_reader = child.stderr.take().map(|mut err| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = (&mut err).take(8192).read_to_end(&mut bytes);
            let _ = std::io::copy(&mut err, &mut std::io::sink());
            bytes
        })
    });

    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let status = loop {
        match child.try_wait()? {
            Some(status) => break status,
            None => {
                if std::time::Instant::now() >= deadline {
                    // OPT-046：超时先按 ELVES_WSL_TOKEN 清理 Linux 侧再等待桥接自然退出，最后才兜底 kill。
                    crate::antigravity::wsl_lifecycle::run_wsl_env_cleanup_sync(
                        distribution,
                        user,
                        crate::wsl_gateway::WSL_TOKEN_ENV,
                        &token,
                    );
                    let grace_end = std::time::Instant::now() + Duration::from_millis(500);
                    let mut exited = false;
                    while std::time::Instant::now() < grace_end {
                        if matches!(child.try_wait(), Ok(Some(_))) {
                            exited = true;
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    if !exited {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                    anyhow::bail!("在 WSL 发行版 {distribution} 中写入受管钩子超时");
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        }
    };
    if let Some(handle) = writer {
        let _ = handle.join();
    }
    let out_bytes = stdout_reader
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let err_bytes = stderr_reader
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    parse_wsl_hooks_script_result(status, &out_bytes, &err_bytes)
}

#[cfg(not(windows))]
fn run_wsl_hooks_script_sync(
    _distribution: &str,
    _user: &str,
    _req: &Value,
) -> anyhow::Result<Value> {
    anyhow::bail!("当前平台不支持 WSL 用户上下文写入")
}

#[cfg(windows)]
async fn run_wsl_hooks_script_guarded(
    distribution: &str,
    user: &str,
    instance_id: &str,
    req: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    use crate::extension_store::transport::{WslWriteError, run_wsl_guarded_json_write};
    run_wsl_guarded_json_write(
        distribution,
        user,
        instance_id,
        "Antigravity hooks.json",
        "钩子写入结果",
        "Antigravity 钩子配置写入失败",
        &WSL_MANAGED_HOOKS_SCRIPT,
        req,
        authorization,
        Duration::from_secs(10),
        64 * 1024,
    )
    .await
    .map(|_| ())
    .map_err(|err| match err {
        WslWriteError::BeforeDispatch(api_err) => api_err,
        WslWriteError::RevisionConflict { message, .. } => ApiError::new(409, message),
        WslWriteError::Status { code, message } => ApiError::new(code, message),
        WslWriteError::OutcomeUnknown(msg) => ApiError::new(503, msg),
        WslWriteError::InvalidEnv => ApiError::new(400, "WSL 发行版或用户名无效"),
        WslWriteError::SpawnFailed => ApiError::new(503, "无法启动 WSL Python 写入进程"),
    })
}

#[cfg(not(windows))]
async fn run_wsl_hooks_script_guarded(
    _distribution: &str,
    _user: &str,
    _instance_id: &str,
    _req: &Value,
    _authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    Err(ApiError::new(503, "当前平台不支持 WSL 用户上下文写入"))
}

/// 在目标 WSL `(distribution, user)` 上下文内受授权保护原子写入 `hooks.json`（保留 `st_mode & 0o7777`、BOM 与换行）。
pub(crate) async fn write_wsl_hook_json_guarded(
    distribution: &str,
    user: &str,
    hooks_path: &Path,
    raw_text: &str,
    revision: &str,
    output: &str,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let base_dir = hooks_path
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or_else(|| ApiError::new(400, "无法定位 Antigravity 实例用户主目录"))?;
    let expected_sha = expected_sha256_for_read(raw_text, revision);
    let item = build_wsl_write_file_item(
        hooks_path,
        base_dir,
        output.as_bytes(),
        0o600,
        Some(&expected_sha),
    )
    .map_err(|err| ApiError::new(400, err.to_string()))?;
    let req = json!({ "files": [item] });
    let instance_id = format!("antigravity:wsl:{distribution}:{user}");
    run_wsl_hooks_script_guarded(distribution, user, &instance_id, &req, authorization).await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagedHookKind {
    Backend(&'static str),
    Generic,
}

/// 校验并分类内置受管钩子命名（用户要求 2026-12-22）：
/// - 统一使用 `-` 连接的小写 `kebab-case`（`[a-z0-9-]`），以 `elves-` 开头，禁止 `_`、`harness` 词段与 `agy` 缩写；
/// - 整条名称最多允许 4 个 `-` 连接符（`1..=4` 个 `-`，禁止空段）；
/// - 除 `elves-<codex|claude|antigravity>-`（实例专属）或 `elves-`（跨实例通用）前缀外，功能后缀长度不得超出 20 个字符（`1..=20`），优先使用简短名称。
pub fn classify_managed_hook_name(name: &str) -> Option<ManagedHookKind> {
    if name.is_empty()
        || !name.starts_with("elves-")
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return None;
    }
    let hyphen_count = name.bytes().filter(|&b| b == b'-').count();
    if !(1..=MANAGED_HOOK_MAX_HYPHENS).contains(&hyphen_count) {
        return None;
    }
    let parts: Vec<&str> = name.split('-').collect();
    if parts.len() < 2
        || parts[0] != "elves"
        || parts
            .iter()
            .any(|p| p.is_empty() || matches!(*p, "harness" | "agy"))
    {
        return None;
    }
    let (kind, prefix_len) = match parts[1] {
        "codex" => (ManagedHookKind::Backend("codex"), "elves-codex-".len()),
        "claude" => (ManagedHookKind::Backend("claude"), "elves-claude-".len()),
        "antigravity" => (
            ManagedHookKind::Backend("antigravity"),
            "elves-antigravity-".len(),
        ),
        _ => (ManagedHookKind::Generic, "elves-".len()),
    };
    if matches!(kind, ManagedHookKind::Backend(_)) && parts.len() < 3 {
        return None;
    }
    let suffix = name.get(prefix_len..)?;
    if suffix.is_empty() || suffix.len() > MANAGED_HOOK_MAX_SUFFIX_CHARS {
        return None;
    }
    Some(kind)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagedHookLedgerEntry {
    pub instance_id: String,
    pub hook_name: String,
    pub backend: String,
    /// `"local"` 或 `"wsl"`
    pub env_kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub distribution: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub user: String,
    pub hooks_config_path: String,
    pub script_path: String,
    pub script_version: u32,
    pub user_removed: bool,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagedHooksLedger {
    #[serde(default = "default_ledger_version")]
    pub version: u32,
    #[serde(default)]
    pub entries: BTreeMap<String, ManagedHookLedgerEntry>,
}

fn default_ledger_version() -> u32 {
    LEDGER_VERSION
}

impl Default for ManagedHooksLedger {
    fn default() -> Self {
        Self {
            version: LEDGER_VERSION,
            entries: BTreeMap::new(),
        }
    }
}

pub fn ledger_key(instance_id: &str, hook_name: &str) -> String {
    format!("{instance_id}::{hook_name}")
}

pub fn ledger_path(state_dir: &Path) -> PathBuf {
    state_dir.join(MANAGED_HOOKS_LEDGER_FILE)
}

fn ledger_mutex() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn load_ledger(state_dir: &Path) -> anyhow::Result<ManagedHooksLedger> {
    let path = ledger_path(state_dir);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ManagedHooksLedger::default());
        }
        Err(err) => return Err(err.into()),
    };
    anyhow::ensure!(
        !elves_core::is_link_metadata(&meta) && meta.is_file() && meta.len() <= MAX_LEDGER_BYTES,
        "受管钩子台账文件无效或体积超限"
    );
    let text = fs::read_to_string(&path)?;
    if text.trim().is_empty() {
        return Ok(ManagedHooksLedger::default());
    }
    let parsed: ManagedHooksLedger = serde_json::from_str(text.trim_start_matches('\u{feff}'))?;
    Ok(parsed)
}

fn save_ledger(state_dir: &Path, ledger: &ManagedHooksLedger) -> anyhow::Result<()> {
    if elves_core::paths::skip_default_state_dir_for_unconfigured_test()
        && state_dir == elves_core::paths::default_app_state_dir()
    {
        return Ok(());
    }
    fs::create_dir_all(state_dir)?;
    let bytes = serde_json::to_vec_pretty(ledger)?;
    elves_core::settings::atomic_write(&ledger_path(state_dir), &bytes)
}

pub struct AntigravityHookTarget<'a> {
    pub instance_id: &'a str,
    pub is_local: bool,
    pub distribution: &'a str,
    pub user: &'a str,
    pub gemini_root: &'a Path,
    pub user_home_root: Option<&'a Path>,
}

impl<'a> AntigravityHookTarget<'a> {
    fn resolve_user_home_fs_root(&self) -> Option<PathBuf> {
        self.user_home_root
            .filter(|p| p.is_absolute())
            .map(Path::to_path_buf)
            .or_else(|| {
                self.gemini_root
                    .is_absolute()
                    .then(|| self.gemini_root.parent().map(Path::to_path_buf))
                    .flatten()
            })
    }
}

const LEGACY_SCRIPTS: [(&str, &str, &str); 4] = [
    (
        LEGACY_V1,
        "elves_antigravity_command_timeout.py",
        LEGACY_V1_WRAPPER,
    ),
    (
        LEGACY_TIMEOUT,
        ANTIGRAVITY_TIMEOUT_WINDOWS_SCRIPT_NAME,
        ANTIGRAVITY_TIMEOUT_WINDOWS_WRAPPER,
    ),
    (
        LEGACY_TIMEOUT,
        ANTIGRAVITY_TIMEOUT_MACOS_SCRIPT_NAME,
        ANTIGRAVITY_TIMEOUT_MACOS_WRAPPER,
    ),
    (
        LEGACY_TIMEOUT,
        ANTIGRAVITY_TIMEOUT_POSIX_SCRIPT_NAME,
        ANTIGRAVITY_TIMEOUT_POSIX_WRAPPER,
    ),
];

// 仅移除旧版写入的完整处理器。同名条目中用户追加的命令、其他事件及启停状态均须保留。
fn detach_legacy_handler(doc: &mut Value, id: &str, command: &str) -> bool {
    let Some(root) = doc.as_object_mut() else {
        return false;
    };
    let Some(entry) = root.get_mut(id).and_then(Value::as_object_mut) else {
        return false;
    };
    let Some(rules) = entry.get_mut("PreToolUse").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    rules.retain_mut(|rule| {
        if rule["matcher"] != "run_command" {
            return true;
        }
        let Some(hooks) = rule.get_mut("hooks").and_then(Value::as_array_mut) else {
            return true;
        };
        let before = hooks.len();
        hooks.retain(|hook| hook["type"] != "command" || hook["command"] != command);
        changed |= before != hooks.len();
        before == hooks.len() || !hooks.is_empty()
    });
    if !changed {
        return false;
    }
    if rules.is_empty() {
        entry.remove("PreToolUse");
    }
    if entry.keys().all(|key| key == "enabled") {
        root.remove(id);
    }
    true
}

fn timeout_entry(entry: &ManagedHookLedgerEntry) -> bool {
    entry.backend == "antigravity" && matches!(entry.hook_name.as_str(), LEGACY_V1 | LEGACY_TIMEOUT)
}

fn remove_timeout_files(
    target: &AntigravityHookTarget<'_>,
    registered: &BTreeMap<String, ManagedHookLedgerEntry>,
) -> anyhow::Result<bool> {
    use crate::antigravity::local_store::safe_descendant_path_checked;
    let home = target
        .resolve_user_home_fs_root()
        .ok_or_else(|| anyhow::anyhow!("实例主目录无效"))?;
    anyhow::ensure!(
        target.gemini_root == home.join(".gemini") && home.is_dir(),
        "实例主目录与配置目录不一致"
    );
    let config = target.gemini_root.join("config/hooks.json");
    let wsl = should_use_wsl_user_write(target.is_local, &config);
    anyhow::ensure!(target.is_local || wsl, "无法确认 WSL 实例目录");
    let config_entry = safe_descendant_path_checked(&home, &[".gemini", "config", "hooks.json"])?;
    if config_entry.is_none() && fs::symlink_metadata(&config).is_ok() {
        anyhow::bail!("拒绝修改链接或越界的钩子配置");
    }
    let (raw, revision) = permissions::read_file(&config)?;
    let mut doc = if raw.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}'))?
    };
    anyhow::ensure!(doc.is_object(), "hooks.json 不是 JSON 对象");
    let script_dir = home.join(".elves/hooks/antigravity");
    let mut scripts = Vec::new();
    let mut changed = false;
    for (id, name, command) in LEGACY_SCRIPTS {
        let script = script_dir.join(name);
        if detach_legacy_handler(&mut doc, id, command) {
            changed = true;
        } else {
            // 台账只能证明同一实例固定路径下的残留脚本归属，不能直接作为删除路径。
            let Some(entry) = registered.get(&ledger_key(target.instance_id, id)) else {
                continue;
            };
            if entry.user_removed || doc.get(id).is_some() {
                continue;
            }
            let matches = if wsl {
                wsl_linux_path_from_unc(&script).as_deref() == Some(entry.script_path.as_str())
            } else {
                script == Path::new(&entry.script_path)
            };
            if !matches {
                continue;
            }
        }
        if safe_descendant_path_checked(&home, &[".elves", "hooks", "antigravity", name])?
            .is_some_and(|(_, meta)| meta.is_file())
        {
            scripts.push(script);
        } else {
            match fs::symlink_metadata(&script) {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err.into()),
                Ok(_) => anyhow::bail!("拒绝删除链接或非普通脚本文件"),
            }
        }
    }
    if !changed && scripts.is_empty() {
        return Ok(false);
    }
    let updated = changed.then(|| elves_core::format_json_preserving_style(&raw, &doc));
    if wsl {
        let mut files = Vec::new();
        if let Some(text) = &updated {
            files.push(build_wsl_write_file_item(
                &config,
                &home,
                text.as_bytes(),
                0o600,
                Some(&expected_sha256_for_read(&raw, &revision)),
            )?);
        }
        let paths = scripts
            .iter()
            .map(|path| wsl_linux_path_from_unc(path))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| anyhow::anyhow!("无法解析旧版 WSL 钩子路径"))?;
        let req = json!({"files": files, "removeScripts": paths});
        run_wsl_hooks_script_sync(target.distribution, target.user, &req)?;
    } else {
        if let Some(text) = &updated {
            permissions::save_file(&config, text, &revision)?;
        }
        if !scripts.is_empty() {
            for path in scripts {
                fs::remove_file(path)?;
            }
            let _ = fs::remove_dir(&script_dir);
            let _ = fs::remove_dir(home.join(".elves/hooks"));
        }
    }
    Ok(true)
}

/// 启动、设置页和卸载共用同一清理路径。成功后只移除本实例的旧记录，绝不重建脚本。
pub(crate) fn remove_legacy_timeout_hook(
    state_dir: &Path,
    target: &AntigravityHookTarget<'_>,
) -> anyhow::Result<bool> {
    let mut existing = load_ledger(state_dir)?.entries;
    existing.retain(|key, entry| {
        timeout_entry(entry)
            && entry.instance_id == target.instance_id
            && *key == ledger_key(target.instance_id, &entry.hook_name)
    });
    let changed = remove_timeout_files(target, &existing)?;
    if !existing.is_empty() {
        let _guard = ledger_mutex().lock().unwrap_or_else(|e| e.into_inner());
        let mut ledger = load_ledger(state_dir)?;
        let previous = ledger.entries.len();
        ledger
            .entries
            .retain(|key, entry| existing.get(key) != Some(entry));
        if ledger.entries.len() != previous {
            if ledger.entries.is_empty() {
                fs::remove_file(ledger_path(state_dir))?;
            } else {
                save_ledger(state_dir, &ledger)?;
            }
        }
    }
    Ok(changed)
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedHooksUninstallReport {
    pub total_entries: usize,
    pub cleaned_entries: usize,
    pub skipped_entries: usize,
    pub summary_lines: Vec<String>,
}

fn uninstall_instance_timeout(
    state_dir: &Path,
    entry: Option<&ManagedHookLedgerEntry>,
) -> anyhow::Result<bool> {
    // NSIS 可能提权，使用原交互用户目录；WSL 只处理登记过的发行版及用户，不扫描其他实例。
    let is_local = entry.is_none_or(|e| e.env_kind == "local");
    let home = if let Some(e) = entry.filter(|_| !is_local) {
        anyhow::ensure!(
            e.env_kind == "wsl" && !e.user.is_empty(),
            "无效的 WSL 钩子记录"
        );
        let base = e
            .hooks_config_path
            .strip_suffix("/.gemini/config/hooks.json")
            .ok_or_else(|| anyhow::anyhow!("无效的 WSL 钩子配置路径"))?;
        crate::preferences::wsl_path(&e.distribution, base)?
    } else {
        anyhow::ensure!(
            state_dir
                .file_name()
                .is_some_and(|n| n == ".elves" || n == ".elves-debug"),
            "无法确认卸载用户目录"
        );
        state_dir
            .parent()
            .ok_or_else(|| anyhow::anyhow!("无法确认卸载用户目录"))?
            .to_owned()
    };
    let gemini = home.join(".gemini");
    let target = AntigravityHookTarget {
        instance_id: entry.map_or("antigravity:local", |e| &e.instance_id),
        is_local,
        distribution: entry.map_or("", |e| &e.distribution),
        user: entry.map_or("", |e| &e.user),
        gemini_root: &gemini,
        user_home_root: Some(&home),
    };
    remove_legacy_timeout_hook(state_dir, &target)
}

pub fn uninstall_all_managed_hooks_at(state_dir: &Path) -> ManagedHooksUninstallReport {
    let mut report = ManagedHooksUninstallReport::default();
    let ledger = match load_ledger(state_dir) {
        Ok(value) => value,
        Err(err) => {
            report
                .summary_lines
                .push(format!("读取旧钩子台账失败，未修改文件：{err:#}"));
            return report;
        }
    };
    let mut targets: BTreeMap<_, _> = ledger
        .entries
        .values()
        .filter(|e| timeout_entry(e))
        .map(|e| (e.instance_id.as_str(), Some(e)))
        .collect();
    // 历史安装可能已写入 hooks.json 但未写完台账，此时本机仅按原包装命令识别。
    targets.entry("antigravity:local").or_insert(None);
    for (id, entry) in targets {
        match uninstall_instance_timeout(state_dir, entry) {
            Ok(false) if entry.is_none() => continue,
            Ok(changed) => {
                report.cleaned_entries += 1;
                if changed {
                    report
                        .summary_lines
                        .push(format!("已清理 {id} 的旧版命令超时钩子"));
                }
            }
            Err(err) => {
                report.skipped_entries += 1;
                report.summary_lines.push(format!(
                    "未能清理 {id} 的旧版命令超时钩子，保留台账：{err:#}"
                ));
            }
        }
    }
    report.total_entries = report.cleaned_entries + report.skipped_entries;
    report
}

pub fn run_uninstall_managed_hooks_for_installer() -> ManagedHooksUninstallReport {
    let state_dir = elves_core::paths::default_app_state_dir();
    let report = uninstall_all_managed_hooks_at(&state_dir);
    let _ = elves_core::diagnostic_log::append_diagnostic_log_sync(
        "installer.uninstall_managed_hooks",
        &report,
    );
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_managed_hook_name_enforces_kebab_case_hyphen_and_20char_suffix_limits() {
        assert_eq!(
            classify_managed_hook_name("elves-antigravity-cmd-timeout"),
            Some(ManagedHookKind::Backend("antigravity"))
        );
        assert_eq!(
            classify_managed_hook_name("elves-codex-guard"),
            Some(ManagedHookKind::Backend("codex"))
        );
        assert_eq!(
            classify_managed_hook_name("elves-claude-pre-bash"),
            Some(ManagedHookKind::Backend("claude"))
        );
        // 边界：恰好 4 个 `-` 且后缀恰好 20 字符。
        assert_eq!(
            classify_managed_hook_name("elves-codex-abcd-efgh-1234567890"),
            Some(ManagedHookKind::Backend("codex"))
        );
        assert_eq!(
            classify_managed_hook_name("elves-trace"),
            Some(ManagedHookKind::Generic)
        );
        assert_eq!(
            classify_managed_hook_name("elves-audit-trace"),
            Some(ManagedHookKind::Generic)
        );

        // 严禁下划线、超 4 个 `-`、后缀超 20 字符、含 harness/agy、无后缀或空段。
        for invalid in [
            "",
            "elves-",
            "elves--guard",
            "elves-codex",
            "elves-codex-",
            "elves_antigravity_command_timeout",
            "elves_antigravity_cmd_timeout",
            "elves-agy-cmd-timeout",
            "elves-harness-timeout",
            "elves-antigravity-harness-timeout",
            "elves-codex-a-b-c-d",
            "elves-a-b-c-d-e",
            "elves-codex-123456789012345678901",
            "elves-123456789012345678901",
            "Elves-antigravity-cmd-timeout",
            "fastsh-enforce",
        ] {
            assert_eq!(
                classify_managed_hook_name(invalid),
                None,
                "expected invalid hook name: {invalid}"
            );
        }
    }

    #[test]
    fn wsl_unc_helpers_parse_linux_paths_and_distinguish_missing_vs_empty_sha() {
        assert_eq!(
            wsl_linux_path_from_unc(Path::new(
                r"\\wsl.localhost\Ubuntu\home\dev\.gemini\config\hooks.json"
            )),
            Some("/home/dev/.gemini/config/hooks.json".to_owned())
        );
        assert_eq!(
            wsl_linux_path_from_unc(Path::new(
                r"\\wsl$\wsl-cc-us\home\junes\.elves\hooks\antigravity\elves-antigravity-cmd-timeout.py"
            )),
            Some(
                "/home/junes/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.py".to_owned()
            )
        );
        assert_eq!(
            wsl_linux_path_from_unc(Path::new(
                r"\\?\UNC\wsl.localhost\Ubuntu\home\dev\..\etc\passwd"
            )),
            None
        );
        assert_eq!(
            wsl_linux_path_from_unc(Path::new(r"C:\Users\dev\.gemini\config\hooks.json")),
            None
        );
        assert!(!should_use_wsl_user_write(
            true,
            Path::new(r"\\wsl.localhost\Ubuntu\home\dev\.gemini\config\hooks.json")
        ));
        assert!(!should_use_wsl_user_write(
            false,
            Path::new(r"C:\Users\dev\.gemini\config\hooks.json")
        ));
        assert_eq!(
            should_use_wsl_user_write(
                false,
                Path::new(r"\\wsl.localhost\Ubuntu\home\dev\.gemini\config\hooks.json")
            ),
            cfg!(windows)
        );
        let missing_rev = elves_core::sha256_hex(&format!("false:{}", elves_core::sha256_hex("")));
        let empty_rev = elves_core::sha256_hex(&format!("true:{}", elves_core::sha256_hex("")));
        assert_eq!(expected_sha256_for_read("", &missing_rev), "__missing__");
        assert_eq!(
            expected_sha256_for_read("", &empty_rev),
            elves_core::sha256_hex("")
        );
    }

    #[cfg(windows)]
    fn invoke_hooks_on_mock_manager(
        handle: tokio::runtime::Handle,
        mgr: &std::sync::Arc<crate::wsl_sidecar::WslSidecarManager>,
        distro: &'static str,
        oneshot_calls: &std::sync::Arc<std::sync::atomic::AtomicUsize>,
        raw_fallback_calls: &std::sync::Arc<std::sync::atomic::AtomicUsize>,
    ) -> anyhow::Result<Value> {
        use std::sync::Arc;
        use std::sync::atomic::Ordering;

        let mgr_run = Arc::clone(mgr);
        let oneshot_run = Arc::clone(oneshot_calls);
        let raw_fb = Arc::clone(raw_fallback_calls);
        run_wsl_hooks_script_sync_with_hooks(
            Some(handle),
            move || async move {
                let req = crate::wsl_worker::PooledScriptRequest {
                    distribution: distro,
                    user: "elves-test",
                    cd: None,
                    login_shell: false,
                    script: &WSL_MANAGED_HOOKS_SCRIPT,
                    script_args: &[],
                    stdin_bytes: b"{}",
                    timeout: Duration::from_secs(5),
                    max_stdout_bytes: 64 * 1024,
                    max_stderr_bytes: 8192,
                    logger: None,
                };
                crate::wsl_worker::run_pooled_script_on_manager(
                    &mgr_run,
                    &req,
                    crate::wsl_sidecar::LeaseKind::ActiveForeground,
                    crate::wsl_gateway::WakePolicy::AllowWake(
                        crate::wsl_gateway::WakeReason::UserConfigSave,
                    ),
                    move |_r, _p| {
                        oneshot_run.fetch_add(1, Ordering::AcqRel);
                        Box::pin(async {
                            Ok(crate::wsl_python::RunOutput {
                                status: elves_core::process::exit_status_from_code(0),
                                stdout: br#"{"ok":true}"#.to_vec(),
                                stderr: Vec::new(),
                            })
                        })
                    },
                )
                .await
            },
            move || {
                raw_fb.fetch_add(1, Ordering::AcqRel);
                Ok(json!({"ok": true}))
            },
        )
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn opt046_r2_must2_pooled_shutdown_and_after_dispatch_never_fallback_to_raw_wsl() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let handle = tokio::runtime::Handle::current();

        // 1) ShuttingDown：经真实 run_pooled_script_on_manager 在 shutdown_all() 后调用，
        //    必须向上传播错误且 raw_sync_fallback_calls == 0、oneshot_calls == 0、spawn_count == 0。
        let distro1 = "opt046-r2-must2-hooks-shutdown";
        let (_g1, ctrl1, inner1, _k1) =
            crate::wsl_sidecar::client::tests::make_mock_manager_fixture(
                distro1,
                Duration::from_secs(60),
            );
        let mgr1 = Arc::new(crate::wsl_sidecar::WslSidecarManager::from_inner_for_test(
            inner1,
        ));
        mgr1.shutdown_all().await;

        let raw_fallback1 = Arc::new(AtomicUsize::new(0));
        let oneshot1 = Arc::new(AtomicUsize::new(0));
        let err1 =
            invoke_hooks_on_mock_manager(handle.clone(), &mgr1, distro1, &oneshot1, &raw_fallback1)
                .expect_err("R2-MUST-2：ShuttingDown 时绝不可吞错回退裸 wsl.exe");
        assert!(
            err1.to_string().contains("WSL 写入受管钩子失败"),
            "期望向上传播受管钩子错误，实得: {err1:?}"
        );
        assert_eq!(raw_fallback1.load(Ordering::Acquire), 0);
        assert_eq!(oneshot1.load(Ordering::Acquire), 0);
        assert_eq!(ctrl1.spawn_count.load(Ordering::Acquire), 0);

        // 2) AfterDispatchDisconnected：非幂等受管钩子写入脚本已送达 Sidecar（exec_received_count==1）后断连，
        //    必须向上传播错误且 raw_sync_fallback_calls == 0、oneshot_calls == 0，严禁双执行！
        let distro2 = "opt046-r2-must2-hooks-after-dispatch";
        let (_g2, ctrl2, inner2, _k2) =
            crate::wsl_sidecar::client::tests::make_mock_manager_fixture(
                distro2,
                Duration::from_secs(60),
            );
        *ctrl2.crash_on_exec_label.lock().unwrap() =
            Some(WSL_MANAGED_HOOKS_SCRIPT.label().to_owned());
        let mgr2 = Arc::new(crate::wsl_sidecar::WslSidecarManager::from_inner_for_test(
            inner2,
        ));
        let raw_fallback2 = Arc::new(AtomicUsize::new(0));
        let oneshot2 = Arc::new(AtomicUsize::new(0));
        let _err2 = invoke_hooks_on_mock_manager(handle, &mgr2, distro2, &oneshot2, &raw_fallback2)
            .expect_err(
                "R2-MUST-2：已入线派发后断连绝不可回退裸 wsl.exe 双执行非幂等受管钩子写脚本",
            );
        assert_eq!(ctrl2.exec_received_count.load(Ordering::Acquire), 1);
        assert_eq!(raw_fallback2.load(Ordering::Acquire), 0);
        assert_eq!(oneshot2.load(Ordering::Acquire), 0);

        // 3) 对照：无 Tokio runtime（None）且未关停时正常走同步分支
        let sync_calls = Arc::new(AtomicUsize::new(0));
        let sync_c = Arc::clone(&sync_calls);
        let ok = run_wsl_hooks_script_sync_with_hooks(
            None,
            || async { unreachable!("无 runtime 不应调用 pooled") },
            move || {
                sync_c.fetch_add(1, Ordering::AcqRel);
                Ok(json!({"ok": true}))
            },
        )
        .expect("无 Tokio runtime 时应允许同步路径");
        assert_eq!(ok["ok"], json!(true));
        assert_eq!(sync_calls.load(Ordering::Acquire), 1);
        mgr2.shutdown_all().await;
    }
}
