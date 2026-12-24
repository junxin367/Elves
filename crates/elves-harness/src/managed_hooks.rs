//! Elves 统一受管钩子（`elves-*`）命名规范、生命周期台账、跨平台自动对账与双通道卸载闭环（OPT-036 方案 B）。
//!
//! 核心规范（用户要求 2026-12-22 修订）：
//! 1. 内置受管钩子键名统一采用全小写连字符 `kebab-case`（`[a-z0-9-]`），以 `elves-` 开头，优先使用简短钩子名：
//!    - 严禁包含下划线 `_`、大写字母、`harness` 词段或 `agy` 等缩写；
//!    - 整条钩子名最多只允许 **4 个 `-` 连接符**（`1..=4` 个 `-`，禁止空段）；
//!    - 除 `elves-<codex|claude|antigravity>-`（实例专属）或 `elves-`（跨实例通用）前缀外，功能后缀长度 **不得超过 20 个字符**（`1..=20`）；
//!    - 实例专属钩子：`elves-<codex|claude|antigravity>-<简短功能名>`（首期：`elves-antigravity-cmd-timeout`，3 个 `-`，后缀 11 字符）；
//!    - 跨实例通用钩子：`elves-<简短功能名>`（第二段避开保留实例全称 `codex` / `claude` / `antigravity`）；
//!    - 跨实例兼容性：Antigravity `hooks.json` 顶层对象键、Codex `config.toml` `[hooks.state.<key>]` 裸键及 `hooks/list` `key`、
//!      Claude `settings.json` 事件规则下的受管脚本文件名均 100% 原生兼容 `kebab-case`；
//! 2. 目标环境脚本按 `<实例 Home>/.elves/hooks/<backend>/<hook-name>.<ext>` 1:1 落盘，纯标准输入/输出处理 JSON，
//!    不依赖 Elves 后台服务在线或回环端口，命令内置存在性短路包装（脚本或二进制缺失时立即输出 `{}` 并以 `0` 退出）：
//!    - WSL 发行版实例落盘 `.py` 并由 `test -f ... && python3 ... || printf '{}'` 驱动；
//!    - 全部实例（本机与 WSL）v3 默认改由 `agy acp` 进程级注入 `AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS=90`，停用全局自动注入并自动清理历史 v1/v2 条目；脚本仅在设置页手动安装时落盘；
//!    - Windows 与 macOS 本机实例：
//!      Windows 落盘无引号 `pushd` 包装的 `.cmd`，macOS 落盘 `/bin/sh` 包装的 `.sh`（避免未装 Xcode CLT 的 Mac 触发 `/usr/bin/python3` 系统安装弹窗），
//!      内部统一经 `resolve_callback_executable` 调用原生回调入口（Windows 优先 `elves-callback.exe` 回退 `elves.exe`，macOS 调用 `Elves.app/Contents/MacOS/elves`，零 Python 依赖）；
//!      经 `agy.exe 1.6.2` 二进制复核：`hookexec.newShellCommand`（`0x141e9e820`）仅设置 `SysProcAttr.CmdLine = "cmd /s /c \"...\""`，未设置 `HideWindow` 或 `CREATE_NO_WINDOW`（`0x08000000`），`hookexec.(*LocalCommandRunner).Run` 亦未修改 `SysProcAttr`。
//! 3. 坏文件保护：若原 `hooks.json` 存在 JSON 语法损坏或非对象根结构，严禁覆盖或清空原文件，仅记诊断日志并在设置页报错；
//! 4. 双通道卸载：支持「设置 → 扩展 → 钩子」手动卸载（记 `userRemoved: true`，保留未安装占位供随时重装）
//!    与 NSIS `uninstall.exe` 调用 `elves.exe --uninstall-managed-hooks` 全量自动清理。

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
pub use elves_core::harness_callbacks::HOOK_ANTIGRAVITY_COMMAND_TIMEOUT;
use elves_core::harness_callbacks::{MANAGED_HOOK_EXEC_ARG, resolve_callback_executable};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{ApiError, HarnessAuthorization, permissions};

/// NSIS 卸载程序专用子命令参数：仅在真正卸载 Elves 主程序时清理已登记的 `elves-*` 受管钩子。
pub const UNINSTALL_MANAGED_HOOKS_ARG: &str = "--uninstall-managed-hooks";
/// 受管钩子台账文件名（正式版位于 `~/.elves/managed-hooks.json`，Debug 版物理隔离于 `~/.elves-debug/`）。
pub const MANAGED_HOOKS_LEDGER_FILE: &str = "managed-hooks.json";
/// v3：全部 Antigravity 实例（Windows / macOS 本机与 WSL）统一改由 Elves 派生 `agy acp` 时进程级注入 `AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS=90`，
/// 默认不再自动向全局 `~/.gemini/config/hooks.json` 写入钩子，并对 v1/v2 历史自动注入条目执行一次性静默清理（保留设置页显式手动安装 v3）。
pub const HOOK_ANTIGRAVITY_COMMAND_TIMEOUT_VERSION: u32 = 3;
pub const ANTIGRAVITY_DEFAULT_COMMAND_TIMEOUT_SECS: u64 = 90;
/// 内置受管钩子允许的最大 `-` 连接符数量（用户要求：不允许超出 4 个 `-` 连接）。
pub const MANAGED_HOOK_MAX_HYPHENS: usize = 4;
/// 内置受管钩子除 `elves-<实例名称>-`（或通用钩子 `elves-`）前缀外的最大字符数（用户要求：不允许超出 20 个字符）。
pub const MANAGED_HOOK_MAX_SUFFIX_CHARS: usize = 20;

const LEDGER_VERSION: u32 = 1;
const MAX_LEDGER_BYTES: u64 = 2 * 1024 * 1024;
const ANTIGRAVITY_HOOK_REL_DIR: &[&str] = &[".elves", "hooks", "antigravity"];
const ANTIGRAVITY_TIMEOUT_POSIX_SCRIPT_NAME: &str = "elves-antigravity-cmd-timeout.py";
const ANTIGRAVITY_TIMEOUT_MACOS_SCRIPT_NAME: &str = "elves-antigravity-cmd-timeout.sh";
const ANTIGRAVITY_TIMEOUT_WINDOWS_SCRIPT_NAME: &str = "elves-antigravity-cmd-timeout.cmd";
const ANTIGRAVITY_TIMEOUT_POSIX_WRAPPER: &str = "test -f ~/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.py && python3 ~/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.py || printf '{}'";
/// macOS 本机 `/bin/sh` 短路包装：调用原生 `Elves.app/Contents/MacOS/elves --managed-hook`，零 Python 依赖、彻底避免未装 Xcode CLT 时 `/usr/bin/python3` 触发系统弹窗。
const ANTIGRAVITY_TIMEOUT_MACOS_WRAPPER: &str = "test -f ~/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.sh && /bin/sh ~/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.sh || printf '{}'";
/// Windows 本机 `cmd.exe /d /s /c` 无双引号短路包装：兼容含空格/中文 `%USERPROFILE%` 及两种 `CreateProcess` 引号转义模式，目录或脚本缺失时安全输出 `{}`。
const ANTIGRAVITY_TIMEOUT_WINDOWS_WRAPPER: &str = r"pushd %USERPROFILE%\.elves\hooks\antigravity 2>nul && (if exist elves-antigravity-cmd-timeout.cmd (call elves-antigravity-cmd-timeout.cmd & popd) else (popd & echo {})) || echo {}";

const ANTIGRAVITY_HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "PreToolUse",
    "PostToolUse",
    "PreInvocation",
    "PostInvocation",
    "Stop",
];

/// 自包含 Python 钩子脚本（v1，供 WSL / POSIX 实例使用）：仅对 `PreToolUse` 的非守护 `run_command` 在未显式传正数 `NotificationTimeoutSeconds` 时注入 90 秒。
pub const ANTIGRAVITY_COMMAND_TIMEOUT_SCRIPT_CONTENT: &str = r#"#!/usr/bin/env python3
# Elves managed hook: elves-antigravity-cmd-timeout (v1)
import json
import sys


def _evaluate() -> str:
    raw = sys.stdin.read()
    if not raw or not raw.strip():
        return "{}"
    data = json.loads(raw)
    if not isinstance(data, dict):
        return "{}"
    event = data.get("hookEventName") or data.get("hook_event_name")
    if event != "PreToolUse":
        return "{}"
    tool_call = data.get("toolCall")
    if not isinstance(tool_call, dict) or tool_call.get("name") != "run_command":
        return "{}"
    args = tool_call.get("args")
    if not isinstance(args, dict):
        return "{}"
    if args.get("IsDaemon") is True:
        return "{}"
    timeout = args.get("NotificationTimeoutSeconds")
    if not isinstance(timeout, bool) and isinstance(timeout, (int, float)) and timeout > 0:
        return "{}"
    return '{"decision":"allow","overwrite":{"NotificationTimeoutSeconds":90}}'


if __name__ == "__main__":
    try:
        result = _evaluate()
    except Exception:
        result = "{}"
    sys.stdout.write(result)
    sys.stdout.flush()
"#;

/// WSL 受管钩子原子写入/脚本清理脚本（经 `wsl_python::CachedScript` 短 `-c` + `stdin` Base64 传输）：
/// 在目标 WSL `(distribution, user)` 用户上下文内执行，保留原文件 `st_mode & 0o7777`（默认新建 hooks.json 为 `0o600`、脚本为 `0o644`），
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
        if os.path.basename(parent) in ("antigravity", "codex", "claude", "hooks"):
            try:
                os.rmdir(parent)
            except OSError:
                break
            parent = os.path.dirname(parent)
        else:
            break


def remove_script(raw_path, raw_base):
    path = validate_abs_linux_path(raw_path, "受管钩子脚本")
    base_dir = validate_abs_linux_path(raw_base, "实例用户主目录")
    if "/.elves/hooks/" not in path:
        raise HookIoError(400, "拒绝清理非 Elves 受管钩子脚本路径")
    if not check_ancestors_no_symlink(path, base_dir, create_missing=False):
        return False
    removed = False
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return False
    if not stat.S_ISLNK(st.st_mode) and stat.S_ISREG(st.st_mode):
        os.unlink(path)
        removed = True
    cleanup_empty_hook_dirs(os.path.dirname(path))
    return removed


def uninstall_hook(spec):
    hook_name = spec["hookName"]
    cfg_path = os.path.expanduser(spec["hooksConfigPath"])
    script_path = os.path.expanduser(spec["scriptPath"])
    removed_cfg = False
    removed_script = False
    if os.path.lexists(cfg_path) and not os.path.islink(cfg_path) and os.path.isfile(cfg_path):
        raw = open(cfg_path, "rb").read()
        text = raw.decode("utf-8-sig")
        doc = json.loads(text) if text.strip() else {}
        if isinstance(doc, dict) and hook_name in doc:
            entry = doc.get(hook_name)
            blob = json.dumps(entry, ensure_ascii=False)
            if ".elves/hooks/" in blob and hook_name in blob:
                del doc[hook_name]
                st = os.lstat(cfg_path)
                nl = "\r\n" if b"\r\n" in raw else "\n"
                out = (json.dumps(doc, ensure_ascii=False, indent=2).replace("\n", nl) + nl).encode("utf-8")
                if raw.startswith(b"\xef\xbb\xbf"):
                    out = b"\xef\xbb\xbf" + out
                atomic_replace_bytes(cfg_path, out, st, 0o600)
                removed_cfg = True
    if os.path.lexists(script_path) and not os.path.islink(script_path) and os.path.isfile(script_path):
        norm = os.path.normpath(script_path).replace("\\", "/")
        if "/.elves/hooks/" in norm:
            os.unlink(script_path)
            removed_script = True
            cleanup_empty_hook_dirs(os.path.dirname(script_path))
    return {"ok": True, "removedConfig": removed_cfg, "removedScript": removed_script}


def main():
    try:
        raw_req = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw_req) > MAX_REQUEST_BYTES:
            raise HookIoError(413, "请求体超过上限")
        req = json.loads(raw_req.decode("utf-8"))
        if not isinstance(req, dict):
            raise HookIoError(400, "请求体必须为 JSON 对象")
        if req.get("op") == "uninstallHook":
            sys.stdout.write(json.dumps(uninstall_hook(req)))
            return
        files = req.get("files") or []
        if not isinstance(files, list):
            raise HookIoError(400, "files 必须为数组")
        for item in files:
            if not isinstance(item, dict):
                raise HookIoError(400, "文件项必须为对象")
            write_one_file(item)
        removed = False
        rm_path = req.get("removeScriptPath")
        if rm_path:
            removed = remove_script(rm_path, req.get("removeBaseDir"))
        sys.stdout.write(json.dumps({"ok": True, "removedScript": removed}))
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
fn run_wsl_hooks_script_sync(distribution: &str, user: &str, req: &Value) -> anyhow::Result<Value> {
    if !crate::preferences::valid_distribution_name(distribution) || user.is_empty() {
        anyhow::bail!("WSL 发行版或用户名记录无效");
    }
    let req_bytes = serde_json::to_vec(req)?;
    // 优先通过宿主 Tokio 运行时复用 `WslPythonWorker` 常驻守护池（经独立桥接线程 `handle.block_on` 安全等待，避免嵌套 runtime panic）。
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let dist_owned = distribution.to_owned();
        let user_owned = user.to_owned();
        let req_clone = req_bytes.clone();
        let pooled = std::thread::spawn(move || {
            handle.block_on(async move {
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
            })
        })
        .join();
        if let Ok(Ok(output)) = pooled {
            if !output.status.success() {
                let diag =
                    crate::wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout);
                anyhow::bail!(
                    "{}",
                    if diag.is_empty() {
                        format!("WSL 写入受管钩子失败（退出状态 {}）", output.status)
                    } else {
                        diag
                    }
                );
            }
            let resp: Value = serde_json::from_slice(&output.stdout)?;
            if resp["ok"].as_bool() != Some(true) {
                let msg = resp["message"].as_str().unwrap_or("WSL 写入受管钩子失败");
                anyhow::bail!("{msg}");
            }
            return Ok(resp);
        }
    }
    let payload = WSL_MANAGED_HOOKS_SCRIPT.encode_payload(&req_bytes);
    let bootstrap = WSL_MANAGED_HOOKS_SCRIPT.bootstrap();
    let mut cmd = elves_core::process::hidden_command("wsl.exe");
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
                    let _ = child.kill();
                    let _ = child.wait();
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
    if !status.success() {
        let diag = crate::wsl_python::summarize_wsl_diagnostic(&err_bytes, &out_bytes);
        anyhow::bail!(
            "{}",
            if diag.is_empty() {
                format!("WSL 写入受管钩子失败（退出状态 {status}）")
            } else {
                diag
            }
        );
    }
    let resp: Value = serde_json::from_slice(&out_bytes)?;
    if resp["ok"].as_bool() != Some(true) {
        let msg = resp["message"].as_str().unwrap_or("WSL 写入受管钩子失败");
        anyhow::bail!("{msg}");
    }
    Ok(resp)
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

const fn target_uses_windows_cmd_wrapper(is_local: bool) -> bool {
    cfg!(windows) && is_local
}

const fn target_uses_macos_sh_wrapper(is_local: bool) -> bool {
    cfg!(target_os = "macos") && is_local
}

const fn managed_timeout_script_name(is_local: bool) -> &'static str {
    if target_uses_windows_cmd_wrapper(is_local) {
        ANTIGRAVITY_TIMEOUT_WINDOWS_SCRIPT_NAME
    } else if target_uses_macos_sh_wrapper(is_local) {
        ANTIGRAVITY_TIMEOUT_MACOS_SCRIPT_NAME
    } else {
        ANTIGRAVITY_TIMEOUT_POSIX_SCRIPT_NAME
    }
}

fn resolve_windows_hook_exe_expr(user_home_fs: &Path) -> Option<String> {
    // 用户要求受管钩子提速且零弹窗：统一通过 `resolve_callback_executable` 优先指向同目录的无窗口轻量回调器 `elves-callback`，缺失时回退主程序。
    let raw_exe = resolve_callback_executable(crate::service::service_executable)?;
    if !raw_exe.is_absolute() {
        return None;
    }
    let (stripped, wsl_unc) =
        elves_core::strip_extended_and_parse_wsl_unc(&raw_exe.to_string_lossy());
    if wsl_unc.is_some() {
        return None;
    }
    let clean_exe = stripped.replace('/', "\\");
    if clean_exe.is_empty()
        || clean_exe
            .chars()
            .any(|c| matches!(c, '"' | '%' | '\r' | '\n' | '\0'))
    {
        return None;
    }
    let (stripped_home, _) =
        elves_core::strip_extended_and_parse_wsl_unc(&user_home_fs.to_string_lossy());
    let clean_home = stripped_home.replace('/', "\\");
    let home_prefix = format!("{}\\", clean_home.trim_end_matches('\\'));
    if !clean_home.is_empty()
        && clean_exe.len() > home_prefix.len()
        && clean_exe.is_char_boundary(home_prefix.len())
        && clean_exe[..home_prefix.len()].eq_ignore_ascii_case(&home_prefix)
    {
        return Some(format!(
            "%USERPROFILE%\\{}",
            &clean_exe[home_prefix.len()..]
        ));
    }
    Some(clean_exe)
}

fn build_windows_cmd_timeout_script(user_home_fs: &Path) -> String {
    let Some(exe_expr) = resolve_windows_hook_exe_expr(user_home_fs) else {
        return format!(
            "@echo off\r\nREM Elves managed hook: {HOOK_ANTIGRAVITY_COMMAND_TIMEOUT} (v{HOOK_ANTIGRAVITY_COMMAND_TIMEOUT_VERSION})\r\necho {{}}\r\nexit /b 0\r\n"
        );
    };
    let chcp_line = if exe_expr.is_ascii() {
        ""
    } else {
        "chcp 65001 >nul\r\n"
    };
    format!(
        "@echo off\r\nREM Elves managed hook: {HOOK_ANTIGRAVITY_COMMAND_TIMEOUT} (v{HOOK_ANTIGRAVITY_COMMAND_TIMEOUT_VERSION})\r\n{chcp_line}set \"ELVES_HOOK_EXE={exe_expr}\"\r\nif not exist \"%ELVES_HOOK_EXE%\" (echo {{}}& exit /b 0)\r\n\"%ELVES_HOOK_EXE%\" {MANAGED_HOOK_EXEC_ARG} {HOOK_ANTIGRAVITY_COMMAND_TIMEOUT}\r\nif errorlevel 1 echo {{}}\r\nexit /b 0\r\n"
    )
}

fn build_macos_sh_timeout_script_for_exe(exe_path: Option<&Path>) -> String {
    // 显式按 POSIX `/` 绝对路径校验（而非平台相关的 `Path::is_absolute`），
    // 确保跨平台单测在 Windows 宿主机上也能真实覆盖 macOS 脚本生成与单引号转义分支。
    let Some(exe) = exe_path
        .and_then(|p| p.to_str())
        .filter(|s| s.starts_with('/') && !s.chars().any(|c| matches!(c, '\r' | '\n' | '\0')))
    else {
        return format!(
            "#!/bin/sh\n# Elves managed hook: {HOOK_ANTIGRAVITY_COMMAND_TIMEOUT} (v{HOOK_ANTIGRAVITY_COMMAND_TIMEOUT_VERSION})\nprintf '{{}}'\nexit 0\n"
        );
    };
    let quoted_exe = format!("'{}'", exe.replace('\'', "'\\''"));
    format!(
        "#!/bin/sh\n# Elves managed hook: {HOOK_ANTIGRAVITY_COMMAND_TIMEOUT} (v{HOOK_ANTIGRAVITY_COMMAND_TIMEOUT_VERSION})\nELVES_HOOK_EXE={quoted_exe}\nif [ ! -x \"$ELVES_HOOK_EXE\" ]; then\n  printf '{{}}'\n  exit 0\nfi\n\"$ELVES_HOOK_EXE\" {MANAGED_HOOK_EXEC_ARG} {HOOK_ANTIGRAVITY_COMMAND_TIMEOUT} || printf '{{}}'\nexit 0\n"
    )
}

fn desired_timeout_script_bytes(user_home_fs: &Path, is_local: bool) -> Vec<u8> {
    if target_uses_windows_cmd_wrapper(is_local) {
        build_windows_cmd_timeout_script(user_home_fs).into_bytes()
    } else if target_uses_macos_sh_wrapper(is_local) {
        let exe = resolve_callback_executable(crate::service::service_executable);
        build_macos_sh_timeout_script_for_exe(exe.as_deref()).into_bytes()
    } else {
        ANTIGRAVITY_COMMAND_TIMEOUT_SCRIPT_CONTENT
            .as_bytes()
            .to_vec()
    }
}

/// 统一核对（及可选创建/原子写入）受管钩子脚本文件：`create_missing == false` 时纯只读，避免经 UNC 建出 root 属主目录。
fn inspect_or_prepare_script_file(
    user_home_fs: &Path,
    is_local: bool,
    create_missing: bool,
) -> anyhow::Result<(PathBuf, bool)> {
    if !user_home_fs.is_absolute() {
        anyhow::bail!("实例用户主目录不是绝对路径");
    }
    let script_name = managed_timeout_script_name(is_local);
    let mut cur = user_home_fs.to_path_buf();
    for seg in ANTIGRAVITY_HOOK_REL_DIR {
        cur.push(seg);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if elves_core::is_link_metadata(&meta) || !meta.is_dir() {
                    anyhow::bail!(
                        "拒绝写入包含符号链接或非目录节点的受管钩子路径：{}",
                        cur.display()
                    );
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if !create_missing {
                    let mut missing = cur;
                    for rest in ANTIGRAVITY_HOOK_REL_DIR
                        .iter()
                        .skip_while(|s| *s != seg)
                        .skip(1)
                    {
                        missing.push(rest);
                    }
                    return Ok((missing.join(script_name), true));
                }
                fs::create_dir_all(&cur)?;
            }
            Err(err) => return Err(err.into()),
        }
    }
    let script_path = cur.join(script_name);
    let desired = desired_timeout_script_bytes(user_home_fs, is_local);
    match fs::symlink_metadata(&script_path) {
        Ok(meta) => {
            if elves_core::is_link_metadata(&meta) || !meta.is_file() {
                anyhow::bail!("受管钩子脚本目标不是普通文件：{}", script_path.display());
            }
            if let Ok(existing) = fs::read(&script_path)
                && existing == desired
            {
                return Ok((script_path, false));
            }
            if !create_missing {
                return Ok((script_path, true));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if !create_missing {
                return Ok((script_path, true));
            }
        }
        Err(err) => return Err(err.into()),
    }
    let tmp = cur.join(format!(".{script_name}.{}.tmp", uuid::Uuid::new_v4()));
    let write_res = (|| -> anyhow::Result<()> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        f.write_all(&desired)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, &script_path)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res?;
    Ok((script_path, true))
}

fn format_hooks_doc(raw_text: &str, doc: &Value) -> anyhow::Result<String> {
    if raw_text.is_empty() {
        let mut pretty = serde_json::to_string_pretty(doc)?;
        pretty.push('\n');
        Ok(pretty)
    } else {
        Ok(elves_core::format_json_preserving_style(raw_text, doc))
    }
}

fn record_antigravity_ledger(
    state_dir: &Path,
    target: &AntigravityHookTarget<'_>,
    hook_name: &str,
    script_fs_path: &Path,
    hooks_path: &Path,
    user_removed: bool,
) {
    let (cfg_record_path, script_record_path) =
        target.resolve_ledger_paths(script_fs_path, hooks_path);
    let _ = upsert_ledger_entry(
        state_dir,
        ManagedHookLedgerEntry {
            instance_id: target.instance_id.to_owned(),
            hook_name: hook_name.to_owned(),
            backend: "antigravity".to_owned(),
            env_kind: if target.is_local {
                "local".to_owned()
            } else {
                "wsl".to_owned()
            },
            distribution: target.distribution.to_owned(),
            user: target.user.to_owned(),
            hooks_config_path: cfg_record_path,
            script_path: script_record_path,
            script_version: HOOK_ANTIGRAVITY_COMMAND_TIMEOUT_VERSION,
            user_removed,
            updated_at_ms: elves_core::now_ms(),
        },
    );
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

fn upsert_ledger_entry(state_dir: &Path, entry: ManagedHookLedgerEntry) -> anyhow::Result<()> {
    let _guard = ledger_mutex().lock().unwrap_or_else(|e| e.into_inner());
    let mut ledger = load_ledger(state_dir).unwrap_or_default();
    let key = ledger_key(&entry.instance_id, &entry.hook_name);
    ledger.entries.insert(key, entry);
    save_ledger(state_dir, &ledger)
}

/// 校验 `hooks.json` 中某具名钩子条目是否确实指向 Elves 受管 `.elves/hooks/` 脚本目录（防卸载误删用户同名钩子）。
pub fn hook_value_points_to_managed_script(val: &Value, hook_name: &str) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    for event in ANTIGRAVITY_HOOK_EVENTS {
        let Some(rules) = obj.get(*event).and_then(Value::as_array) else {
            continue;
        };
        for rule in rules {
            if let Some(hooks) = rule.get("hooks").and_then(Value::as_array) {
                for hook in hooks {
                    if let Some(cmd) = hook.get("command").and_then(Value::as_str) {
                        let normalized = cmd.replace('\\', "/");
                        if normalized.contains(".elves/hooks/") && normalized.contains(hook_name) {
                            return true;
                        }
                    }
                }
            }
            if let Some(cmd) = rule.get("command").and_then(Value::as_str) {
                let normalized = cmd.replace('\\', "/");
                if normalized.contains(".elves/hooks/") && normalized.contains(hook_name) {
                    return true;
                }
            }
        }
    }
    false
}

pub fn build_antigravity_command_timeout_hook_entry(enabled: bool, is_local: bool) -> Value {
    let command = if target_uses_windows_cmd_wrapper(is_local) {
        ANTIGRAVITY_TIMEOUT_WINDOWS_WRAPPER
    } else if target_uses_macos_sh_wrapper(is_local) {
        ANTIGRAVITY_TIMEOUT_MACOS_WRAPPER
    } else {
        ANTIGRAVITY_TIMEOUT_POSIX_WRAPPER
    };
    json!({
        "enabled": enabled,
        "PreToolUse": [
            {
                "matcher": "run_command",
                "hooks": [
                    {
                        "type": "command",
                        "command": command,
                    }
                ]
            }
        ]
    })
}

pub struct AntigravityHookTarget<'a> {
    pub instance_id: &'a str,
    pub is_local: bool,
    pub distribution: &'a str,
    pub user: &'a str,
    pub gemini_root: &'a Path,
    pub user_home_root: Option<&'a Path>,
    /// 实例内部视角的 Home 路径（WSL 如 `/home/junes`，本机如 `C:\Users\junes`）；缺省由 `gemini_root.parent()` 推导。
    pub instance_home_display: Option<&'a str>,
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

    fn resolve_ledger_paths(
        &self,
        script_fs_path: &Path,
        hooks_fs_path: &Path,
    ) -> (String, String) {
        if !self.is_local {
            let base = self
                .instance_home_display
                .map(str::trim)
                .filter(|s| s.starts_with('/'))
                .map(|s| s.trim_end_matches('/').to_owned())
                .unwrap_or_else(|| {
                    if self.user == "root" {
                        "/root".to_owned()
                    } else {
                        format!("/home/{}", self.user)
                    }
                });
            let cfg = format!("{base}/.gemini/config/hooks.json");
            let script =
                format!("{base}/.elves/hooks/antigravity/{ANTIGRAVITY_TIMEOUT_POSIX_SCRIPT_NAME}");
            (cfg, script)
        } else {
            (
                hooks_fs_path.to_string_lossy().into_owned(),
                script_fs_path.to_string_lossy().into_owned(),
            )
        }
    }
}

fn remove_managed_script_and_empty_dirs(user_home_fs: &Path) -> bool {
    if !user_home_fs.is_absolute() {
        return false;
    }
    let mut cur = user_home_fs.to_path_buf();
    for seg in ANTIGRAVITY_HOOK_REL_DIR {
        cur.push(seg);
        let Ok(meta) = fs::symlink_metadata(&cur) else {
            return false;
        };
        if elves_core::is_link_metadata(&meta) || !meta.is_dir() {
            return false;
        }
    }
    let mut removed = false;
    for name in [
        ANTIGRAVITY_TIMEOUT_POSIX_SCRIPT_NAME,
        ANTIGRAVITY_TIMEOUT_MACOS_SCRIPT_NAME,
        ANTIGRAVITY_TIMEOUT_WINDOWS_SCRIPT_NAME,
    ] {
        let script_path = cur.join(name);
        if let Ok(meta) = fs::symlink_metadata(&script_path)
            && !elves_core::is_link_metadata(&meta)
            && meta.is_file()
            && fs::remove_file(&script_path).is_ok()
        {
            removed = true;
        }
    }
    // 仅尝试移除空的 `.elves/hooks/antigravity` 与 `.elves/hooks`，绝不触碰 `.elves` 根目录或其他文件。
    let _ = fs::remove_dir(&cur);
    if let Some(hooks_dir) = cur.parent() {
        let _ = fs::remove_dir(hooks_dir);
    }
    removed
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReconcileHooksOutcome {
    InstalledOrUpdated,
    AlreadyUpToDate,
    SkippedUserRemoved,
    CorruptHooksJson(String),
}

/// 全部 Antigravity 实例（Windows / macOS 本机与 WSL）统一不再默认自动注入全局 `hooks.json`
/// （统一改由 Elves 托管派生的 `agy acp` 进程级注入 `AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS=90`，
/// 根除外部弹窗、每次 `run_command` 派生钩子子进程开销，以及 `PreToolUse` 参数改写横幅污染工具输出）：
/// - 若台账记录为 v3+ 且 `user_removed == false`（即用户在「设置 → 扩展 → 钩子」显式手动点击安装），放行交由常规对账维护；
/// - 否则若发现 v1/v2 历史自动注入的受管条目，自动从 `hooks.json` 与 `.elves/hooks/antigravity/` 清理（100% 保留用户自有钩子）。
fn reconcile_auto_clean_legacy_hooks(
    state_dir: &Path,
    target: &AntigravityHookTarget<'_>,
) -> anyhow::Result<Option<ReconcileHooksOutcome>> {
    let key = ledger_key(target.instance_id, HOOK_ANTIGRAVITY_COMMAND_TIMEOUT);
    let existing_ledger = load_ledger(state_dir)
        .ok()
        .and_then(|mut l| l.entries.remove(&key));
    if let Some(ref entry) = existing_ledger {
        if !entry.user_removed && entry.script_version >= HOOK_ANTIGRAVITY_COMMAND_TIMEOUT_VERSION {
            return Ok(None);
        }
        if entry.user_removed && entry.script_version >= HOOK_ANTIGRAVITY_COMMAND_TIMEOUT_VERSION {
            return Ok(Some(ReconcileHooksOutcome::SkippedUserRemoved));
        }
    }

    let Some(user_home_fs) = target.resolve_user_home_fs_root() else {
        return Ok(Some(ReconcileHooksOutcome::AlreadyUpToDate));
    };
    let hooks_path = crate::antigravity::local_store::hooks_config_path(target.gemini_root);
    let default_script_fs = user_home_fs
        .join(".elves")
        .join("hooks")
        .join("antigravity")
        .join(managed_timeout_script_name(target.is_local));
    let use_wsl_write = should_use_wsl_user_write(target.is_local, &hooks_path);

    let (raw_text, revision) =
        permissions::read_file(&hooks_path).map_err(|err| anyhow::anyhow!("{}", err.message))?;
    if !raw_text.trim().is_empty() {
        let mut doc: Value = match serde_json::from_str::<Value>(
            raw_text.trim_start_matches('\u{feff}'),
        ) {
            Ok(val) if val.is_object() => val,
            _ => {
                let msg = "Antigravity hooks.json 存在 JSON 语法损坏或非对象结构，已跳过受管钩子自动清理并保留原文件".to_owned();
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "managed_hooks.corrupt_hooks_json_skipped",
                    json!({
                        "instanceId": target.instance_id,
                        "path": hooks_path.display().to_string(),
                    }),
                );
                return Ok(Some(ReconcileHooksOutcome::CorruptHooksJson(msg)));
            }
        };
        let is_managed = doc.get(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT).is_some_and(|v| {
            hook_value_points_to_managed_script(v, HOOK_ANTIGRAVITY_COMMAND_TIMEOUT)
        });
        if is_managed {
            if let Some(map) = doc.as_object_mut() {
                map.remove(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT);
            }
            let formatted = format_hooks_doc(&raw_text, &doc)?;
            if use_wsl_write {
                let expected_sha = expected_sha256_for_read(&raw_text, &revision);
                let hooks_item = build_wsl_write_file_item(
                    &hooks_path,
                    &user_home_fs,
                    formatted.as_bytes(),
                    0o600,
                    Some(&expected_sha),
                )?;
                let mut req = json!({ "files": [hooks_item] });
                if let (Some(linux_script), Some(linux_base)) = (
                    wsl_linux_path_from_unc(&default_script_fs),
                    wsl_linux_path_from_unc(&user_home_fs),
                ) {
                    req["removeScriptPath"] = json!(linux_script);
                    req["removeBaseDir"] = json!(linux_base);
                }
                let _ = run_wsl_hooks_script_sync(target.distribution, target.user, &req)?;
            } else {
                permissions::save_file(&hooks_path, &formatted, &revision)?;
                let _ = remove_managed_script_and_empty_dirs(&user_home_fs);
            }
            record_antigravity_ledger(
                state_dir,
                target,
                HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
                &default_script_fs,
                &hooks_path,
                true,
            );
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "managed_hooks.legacy_auto_cleaned",
                json!({
                    "instanceId": target.instance_id,
                    "isLocal": target.is_local,
                    "path": hooks_path.display().to_string(),
                }),
            );
            return Ok(Some(ReconcileHooksOutcome::InstalledOrUpdated));
        }
    }

    let removed_script = if use_wsl_write {
        if fs::symlink_metadata(&default_script_fs).is_ok()
            && let (Some(linux_script), Some(linux_base)) = (
                wsl_linux_path_from_unc(&default_script_fs),
                wsl_linux_path_from_unc(&user_home_fs),
            )
        {
            run_wsl_hooks_script_sync(
                target.distribution,
                target.user,
                &json!({
                    "files": [],
                    "removeScriptPath": linux_script,
                    "removeBaseDir": linux_base,
                }),
            )
            .is_ok()
        } else {
            false
        }
    } else {
        remove_managed_script_and_empty_dirs(&user_home_fs)
    };
    if existing_ledger.is_some() || removed_script {
        record_antigravity_ledger(
            state_dir,
            target,
            HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
            &default_script_fs,
            &hooks_path,
            true,
        );
    }
    Ok(Some(ReconcileHooksOutcome::AlreadyUpToDate))
}

/// 对已启用 Antigravity 实例执行幂等受管钩子自动对账（本机与 WSL 默认统一改用进程级环境变量并自动清理 v1/v2 遗留全局钩子；设置页显式手动安装 v3 条目继续受管维护）。
pub fn reconcile_antigravity_managed_hooks(
    state_dir: &Path,
    target: &AntigravityHookTarget<'_>,
) -> anyhow::Result<ReconcileHooksOutcome> {
    if let Some(clean_outcome) = reconcile_auto_clean_legacy_hooks(state_dir, target)? {
        return Ok(clean_outcome);
    }
    let key = ledger_key(target.instance_id, HOOK_ANTIGRAVITY_COMMAND_TIMEOUT);
    if let Ok(ledger) = load_ledger(state_dir)
        && ledger
            .entries
            .get(&key)
            .is_some_and(|entry| entry.user_removed)
    {
        return Ok(ReconcileHooksOutcome::SkippedUserRemoved);
    }

    let Some(user_home_fs) = target.resolve_user_home_fs_root() else {
        anyhow::bail!("无法定位 Antigravity 实例的用户主目录");
    };
    let hooks_path = crate::antigravity::local_store::hooks_config_path(target.gemini_root);
    let (raw_text, revision) =
        permissions::read_file(&hooks_path).map_err(|err| anyhow::anyhow!("{}", err.message))?;
    let mut doc: Value = if raw_text.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str::<Value>(raw_text.trim_start_matches('\u{feff}')) {
            Ok(val) if val.is_object() => val,
            _ => {
                let msg = "Antigravity hooks.json 存在 JSON 语法损坏或非对象结构，已跳过受管钩子自动写入并保留原文件".to_owned();
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "managed_hooks.corrupt_hooks_json_skipped",
                    json!({
                        "instanceId": target.instance_id,
                        "path": hooks_path.display().to_string(),
                    }),
                );
                return Ok(ReconcileHooksOutcome::CorruptHooksJson(msg));
            }
        }
    };

    let use_wsl_write = should_use_wsl_user_write(target.is_local, &hooks_path);
    let (script_fs_path, script_changed) =
        inspect_or_prepare_script_file(&user_home_fs, target.is_local, !use_wsl_write)?;
    let existing_hook = doc.get(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT);
    // 若用户已在 hooks.json 中创建了非 `.elves/hooks/` 归属的同名自定义钩子，尊重用户配置不覆盖。
    if let Some(existing) = existing_hook
        && !hook_value_points_to_managed_script(existing, HOOK_ANTIGRAVITY_COMMAND_TIMEOUT)
    {
        return Ok(ReconcileHooksOutcome::AlreadyUpToDate);
    }

    let desired_enabled = existing_hook
        .and_then(|v| v.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let desired_entry =
        build_antigravity_command_timeout_hook_entry(desired_enabled, target.is_local);
    let config_needs_write = existing_hook != Some(&desired_entry);
    let formatted_config = if config_needs_write {
        if let Some(map) = doc.as_object_mut() {
            map.insert(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT.to_owned(), desired_entry);
        }
        Some(format_hooks_doc(&raw_text, &doc)?)
    } else {
        None
    };
    if use_wsl_write {
        let mut files = Vec::new();
        if script_changed {
            files.push(build_wsl_write_file_item(
                &script_fs_path,
                &user_home_fs,
                ANTIGRAVITY_COMMAND_TIMEOUT_SCRIPT_CONTENT.as_bytes(),
                0o644,
                None,
            )?);
        }
        if let Some(formatted) = formatted_config.as_deref() {
            let expected_sha = expected_sha256_for_read(&raw_text, &revision);
            files.push(build_wsl_write_file_item(
                &hooks_path,
                &user_home_fs,
                formatted.as_bytes(),
                0o600,
                Some(&expected_sha),
            )?);
        }
        if !files.is_empty() {
            let _ = run_wsl_hooks_script_sync(
                target.distribution,
                target.user,
                &json!({ "files": files }),
            )?;
        }
    } else if let Some(formatted) = formatted_config.as_deref() {
        permissions::save_file(&hooks_path, formatted, &revision)?;
    }

    record_antigravity_ledger(
        state_dir,
        target,
        HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
        &script_fs_path,
        &hooks_path,
        false,
    );

    if config_needs_write || script_changed {
        Ok(ReconcileHooksOutcome::InstalledOrUpdated)
    } else {
        Ok(ReconcileHooksOutcome::AlreadyUpToDate)
    }
}

/// 生成「设置 → 扩展 → 钩子」中 `elves-antigravity-cmd-timeout` 的展示条目（覆盖已安装与未安装可重装二态，Windows 本机与 WSL 统一支持）。
pub fn build_antigravity_managed_hook_row(
    existing_entry: Option<&Value>,
    read_only: bool,
) -> Value {
    if let Some(val) = existing_entry.filter(|v| v.is_object()) {
        let enabled = val["enabled"].as_bool().unwrap_or(true);
        let is_ours = hook_value_points_to_managed_script(val, HOOK_ANTIGRAVITY_COMMAND_TIMEOUT);
        return json!({
            "id": HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
            "name": HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
            "description": if is_ours {
                "Elves 受管钩子 · PreToolUse（run_command，共 1 条）：为非守护后台命令默认补充 90 秒超时唤醒，防止漏设超时导致会话卡在执行中。"
            } else {
                "用户自定义同名钩子 · PreToolUse（run_command）"
            },
            "enabled": enabled,
            "canToggle": !read_only,
            "managed": is_ours,
            "installed": true,
            "canInstall": false,
            "canUninstall": is_ours && !read_only,
        });
    }

    json!({
        "id": HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
        "name": HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
        "description": "Elves 受管钩子 · 未安装（安装后为非守护 run_command 默认补充 90 秒超时唤醒，防止后台命令静默卡住会话）。",
        "enabled": Value::Null,
        "canToggle": false,
        "managed": true,
        "installed": false,
        "canInstall": !read_only,
        "canUninstall": false,
        "readOnlyReason": "未安装",
    })
}

/// 在设置页执行 Antigravity 受管钩子的手动安装（`action: "install"`）或手动卸载（`action: "uninstall"`）。
pub(crate) async fn apply_antigravity_managed_hook_action(
    state_dir: &Path,
    target: &AntigravityHookTarget<'_>,
    expected_revision: &str,
    hook_id: &str,
    action: &str,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    if hook_id != HOOK_ANTIGRAVITY_COMMAND_TIMEOUT
        || classify_managed_hook_name(hook_id) != Some(ManagedHookKind::Backend("antigravity"))
    {
        return Err(ApiError::new(400, "不支持的 Elves 受管钩子名称"));
    }
    let Some(user_home_fs) = target.resolve_user_home_fs_root() else {
        return Err(ApiError::new(
            404,
            "无法确认该 Antigravity 实例的用户主目录",
        ));
    };
    let hooks_path = crate::antigravity::local_store::hooks_config_path(target.gemini_root);
    let (raw_text, revision) = permissions::read_file(&hooks_path)?;
    if revision != expected_revision {
        return Err(ApiError::new(
            409,
            "Antigravity 钩子配置已变化，请重新读取后再操作",
        ));
    }
    let mut doc: Value = if raw_text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(raw_text.trim_start_matches('\u{feff}'))
            .map_err(|_| ApiError::new(422, "Antigravity hooks.json 格式无效，未覆盖原文件"))?
    };
    if !doc.is_object() {
        return Err(ApiError::new(
            422,
            "Antigravity hooks.json 必须为 JSON 对象",
        ));
    }

    let script_name = managed_timeout_script_name(target.is_local);
    match action {
        "install" => {
            if let Some(existing) = doc.get(hook_id)
                && !hook_value_points_to_managed_script(existing, hook_id)
            {
                return Err(ApiError::new(
                    409,
                    "hooks.json 中已存在同名自定义钩子，未覆盖用户原有配置",
                ));
            }
            if let Some(map) = doc.as_object_mut() {
                map.insert(
                    hook_id.to_owned(),
                    build_antigravity_command_timeout_hook_entry(true, target.is_local),
                );
            }
            let output = format_hooks_doc(&raw_text, &doc)
                .map_err(|_| ApiError::new(500, "序列化 hooks.json 失败"))?;
            let script_fs_path = if should_use_wsl_user_write(target.is_local, &hooks_path) {
                let script_path = user_home_fs
                    .join(".elves")
                    .join("hooks")
                    .join("antigravity")
                    .join(script_name);
                let expected_sha = expected_sha256_for_read(&raw_text, &revision);
                let script_item = build_wsl_write_file_item(
                    &script_path,
                    &user_home_fs,
                    ANTIGRAVITY_COMMAND_TIMEOUT_SCRIPT_CONTENT.as_bytes(),
                    0o644,
                    None,
                )
                .map_err(|err| ApiError::new(400, err.to_string()))?;
                let hooks_item = build_wsl_write_file_item(
                    &hooks_path,
                    &user_home_fs,
                    output.as_bytes(),
                    0o600,
                    Some(&expected_sha),
                )
                .map_err(|err| ApiError::new(400, err.to_string()))?;
                let req = json!({ "files": [script_item, hooks_item] });
                run_wsl_hooks_script_guarded(
                    target.distribution,
                    target.user,
                    target.instance_id,
                    &req,
                    authorization,
                )
                .await?;
                script_path
            } else {
                let is_local = target.is_local;
                let permit = authorization
                    .prepare_dispatch()
                    .await
                    .map_err(crate::authorization_error)?;
                permit
                    .commit(|| -> anyhow::Result<PathBuf> {
                        let (script_path, _) =
                            inspect_or_prepare_script_file(&user_home_fs, is_local, true)?;
                        permissions::save_file(&hooks_path, &output, &revision)?;
                        Ok(script_path)
                    })
                    .map_err(crate::authorization_error)?
            };
            record_antigravity_ledger(
                state_dir,
                target,
                hook_id,
                &script_fs_path,
                &hooks_path,
                false,
            );
            Ok(())
        }
        "uninstall" => {
            if let Some(existing) = doc.get(hook_id)
                && !hook_value_points_to_managed_script(existing, hook_id)
            {
                return Err(ApiError::new(
                    409,
                    "当前条目属于用户自定义钩子，不能按 Elves 受管钩子卸载",
                ));
            }
            let had_key = doc
                .as_object_mut()
                .and_then(|map| map.remove(hook_id))
                .is_some();
            let output_opt = if had_key {
                Some(
                    format_hooks_doc(&raw_text, &doc)
                        .map_err(|_| ApiError::new(500, "序列化 hooks.json 失败"))?,
                )
            } else {
                None
            };
            let default_script_fs = user_home_fs
                .join(".elves")
                .join("hooks")
                .join("antigravity")
                .join(script_name);
            if should_use_wsl_user_write(target.is_local, &hooks_path) {
                let mut files = Vec::new();
                if let Some(output) = output_opt.as_deref() {
                    let expected_sha = expected_sha256_for_read(&raw_text, &revision);
                    files.push(
                        build_wsl_write_file_item(
                            &hooks_path,
                            &user_home_fs,
                            output.as_bytes(),
                            0o600,
                            Some(&expected_sha),
                        )
                        .map_err(|err| ApiError::new(400, err.to_string()))?,
                    );
                }
                let linux_script = wsl_linux_path_from_unc(&default_script_fs)
                    .ok_or_else(|| ApiError::new(400, "无法解析 WSL UNC 受管钩子脚本路径"))?;
                let linux_base = wsl_linux_path_from_unc(&user_home_fs)
                    .ok_or_else(|| ApiError::new(400, "无法解析 WSL UNC 用户主目录"))?;
                let req = json!({
                    "files": files,
                    "removeScriptPath": linux_script,
                    "removeBaseDir": linux_base,
                });
                run_wsl_hooks_script_guarded(
                    target.distribution,
                    target.user,
                    target.instance_id,
                    &req,
                    authorization,
                )
                .await?;
            } else {
                let permit = authorization
                    .prepare_dispatch()
                    .await
                    .map_err(crate::authorization_error)?;
                permit
                    .commit(|| -> anyhow::Result<()> {
                        if let Some(output) = output_opt.as_deref() {
                            permissions::save_file(&hooks_path, output, &revision)?;
                        }
                        let _ = remove_managed_script_and_empty_dirs(&user_home_fs);
                        Ok(())
                    })
                    .map_err(crate::authorization_error)?;
            }
            record_antigravity_ledger(
                state_dir,
                target,
                hook_id,
                &default_script_fs,
                &hooks_path,
                true,
            );
            Ok(())
        }
        _ => Err(ApiError::new(400, "不支持的钩子管理操作")),
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedHooksUninstallReport {
    pub total_entries: usize,
    pub cleaned_entries: usize,
    pub skipped_entries: usize,
    pub summary_lines: Vec<String>,
}

fn uninstall_local_ledger_entry(entry: &ManagedHookLedgerEntry) -> anyhow::Result<(bool, bool)> {
    let cfg_path = PathBuf::from(&entry.hooks_config_path);
    let script_path = PathBuf::from(&entry.script_path);
    let mut removed_cfg = false;
    let mut removed_script = false;

    if cfg_path.is_absolute()
        && let Ok(meta) = fs::symlink_metadata(&cfg_path)
        && !elves_core::is_link_metadata(&meta)
        && meta.is_file()
        && meta.len() <= MAX_LEDGER_BYTES
    {
        let raw_text = fs::read_to_string(&cfg_path)?;
        if !raw_text.trim().is_empty()
            && let Ok(mut doc) =
                serde_json::from_str::<Value>(raw_text.trim_start_matches('\u{feff}'))
            && let Some(map) = doc.as_object_mut()
            && let Some(existing) = map.get(&entry.hook_name)
            && hook_value_points_to_managed_script(existing, &entry.hook_name)
        {
            let (_, rev) =
                permissions::read_file(&cfg_path).map_err(|e| anyhow::anyhow!("{}", e.message))?;
            map.remove(&entry.hook_name);
            let formatted = elves_core::format_json_preserving_style(&raw_text, &doc);
            permissions::save_file(&cfg_path, &formatted, &rev)?;
            removed_cfg = true;
        }
    }

    let normalized_script = entry.script_path.replace('\\', "/");
    if script_path.is_absolute()
        && normalized_script.contains("/.elves/hooks/")
        && normalized_script.contains(&entry.hook_name)
        && let Ok(meta) = fs::symlink_metadata(&script_path)
        && !elves_core::is_link_metadata(&meta)
        && meta.is_file()
    {
        fs::remove_file(&script_path)?;
        removed_script = true;
        if let Some(backend_dir) = script_path.parent() {
            let _ = fs::remove_dir(backend_dir);
            if let Some(hooks_dir) = backend_dir.parent() {
                let _ = fs::remove_dir(hooks_dir);
            }
        }
    }

    Ok((removed_cfg, removed_script))
}

#[cfg(windows)]
fn uninstall_wsl_ledger_entry(entry: &ManagedHookLedgerEntry) -> anyhow::Result<(bool, bool)> {
    let req = json!({
        "op": "uninstallHook",
        "hookName": entry.hook_name,
        "hooksConfigPath": entry.hooks_config_path,
        "scriptPath": entry.script_path,
    });
    let resp = run_wsl_hooks_script_sync(&entry.distribution, &entry.user, &req)?;
    Ok((
        resp["removedConfig"].as_bool().unwrap_or(false),
        resp["removedScript"].as_bool().unwrap_or(false),
    ))
}

#[cfg(not(windows))]
fn uninstall_wsl_ledger_entry(entry: &ManagedHookLedgerEntry) -> anyhow::Result<(bool, bool)> {
    uninstall_local_ledger_entry(entry)
}

/// 供 `elves.exe --uninstall-managed-hooks`（NSIS `Section "Uninstall"`）调用：
/// 按指定状态目录（默认复原 `ELVES_USER_PROFILE` 下的 `~/.elves/managed-hooks.json`）清理全部已登记受管钩子与脚本目录，
/// 严守归属校验（不碰用户自建钩子与 `~/.elves` 会话/配置数据），遇离线/已卸载 WSL 仅输出中文提示不阻塞卸载。
pub fn uninstall_all_managed_hooks_at(state_dir: &Path) -> ManagedHooksUninstallReport {
    let mut report = ManagedHooksUninstallReport::default();
    let ledger = match load_ledger(state_dir) {
        Ok(ledger) => ledger,
        Err(err) => {
            report
                .summary_lines
                .push(format!("读取受管钩子台账失败，已跳过钩子清理：{err:#}"));
            return report;
        }
    };
    if ledger.entries.is_empty() {
        return report;
    }

    report.total_entries = ledger.entries.len();
    let mut remaining = BTreeMap::new();
    for (key, entry) in ledger.entries {
        if classify_managed_hook_name(&entry.hook_name).is_none() {
            report.skipped_entries += 1;
            report.summary_lines.push(format!(
                "已跳过非受管命名记录：{}（{}）",
                entry.hook_name, entry.instance_id
            ));
            continue;
        }
        let outcome = if entry.env_kind == "wsl" {
            uninstall_wsl_ledger_entry(&entry)
        } else {
            uninstall_local_ledger_entry(&entry)
        };
        match outcome {
            Ok((removed_cfg, removed_script)) => {
                report.cleaned_entries += 1;
                if removed_cfg || removed_script {
                    report.summary_lines.push(format!(
                        "已清理受管钩子 {}（实例 {}）",
                        entry.hook_name, entry.instance_id
                    ));
                }
            }
            Err(err) => {
                report.skipped_entries += 1;
                report.summary_lines.push(format!(
                    "未能清理实例 {} 的受管钩子 {}（已跳过，不阻塞卸载）：{err:#}",
                    entry.instance_id, entry.hook_name
                ));
                remaining.insert(key, entry);
            }
        }
    }

    let _guard = ledger_mutex().lock().unwrap_or_else(|e| e.into_inner());
    if remaining.is_empty() {
        let _ = fs::remove_file(ledger_path(state_dir));
    } else {
        let _ = save_ledger(
            state_dir,
            &ManagedHooksLedger {
                version: LEDGER_VERSION,
                entries: remaining,
            },
        );
    }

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
    fn reconcile_supports_windows_local_and_wsl_preserves_user_hooks_and_uninstalls_cleanly() {
        let temp = tempfile::tempdir().unwrap();
        let state_dir = temp.path().join("state");
        let home_dir = temp.path().join("wsl-home");
        let gemini_dir = home_dir.join(".gemini");
        let config_dir = gemini_dir.join("config");
        fs::create_dir_all(&config_dir).unwrap();

        let target = AntigravityHookTarget {
            instance_id: "antigravity:wsl:Ubuntu:dev",
            is_local: false,
            distribution: "Ubuntu",
            user: "dev",
            gemini_root: &gemini_dir,
            user_home_root: Some(&home_dir),
            instance_home_display: Some("/home/dev"),
        };

        // 1. 损坏的 hooks.json 严禁被覆盖或清空。
        let broken_content = "{ broken json // user comment";
        fs::write(config_dir.join("hooks.json"), broken_content).unwrap();
        let corrupt_res = reconcile_antigravity_managed_hooks(&state_dir, &target).unwrap();
        assert!(matches!(
            corrupt_res,
            ReconcileHooksOutcome::CorruptHooksJson(_)
        ));
        assert_eq!(
            fs::read_to_string(config_dir.join("hooks.json")).unwrap(),
            broken_content
        );

        // 2. 合法 hooks.json（含用户自有 fastsh-enforce + 历史 v2 自动注入的 WSL 受管条目）：首次对账自动清理受管钩子并 100% 保留用户钩子。
        let script_file = home_dir
            .join(".elves")
            .join("hooks")
            .join("antigravity")
            .join(ANTIGRAVITY_TIMEOUT_POSIX_SCRIPT_NAME);
        let (_, _) = inspect_or_prepare_script_file(&home_dir, false, true).unwrap();
        assert!(script_file.is_file());
        let mut wsl_legacy_doc = json!({
            "fastsh-enforce": {"enabled": true, "PreToolUse": [{"matcher": "run_command", "hooks": [{"command": "fastsh hook"}]}]}
        });
        wsl_legacy_doc[HOOK_ANTIGRAVITY_COMMAND_TIMEOUT] =
            build_antigravity_command_timeout_hook_entry(true, false);
        fs::write(
            config_dir.join("hooks.json"),
            serde_json::to_string_pretty(&wsl_legacy_doc).unwrap(),
        )
        .unwrap();
        let _ = upsert_ledger_entry(
            &state_dir,
            ManagedHookLedgerEntry {
                instance_id: "antigravity:wsl:Ubuntu:dev".to_owned(),
                hook_name: HOOK_ANTIGRAVITY_COMMAND_TIMEOUT.to_owned(),
                backend: "antigravity".to_owned(),
                env_kind: "wsl".to_owned(),
                distribution: "Ubuntu".to_owned(),
                user: "dev".to_owned(),
                hooks_config_path: "/home/dev/.gemini/config/hooks.json".to_owned(),
                script_path: "/home/dev/.elves/hooks/antigravity/elves-antigravity-cmd-timeout.py"
                    .to_owned(),
                script_version: 2,
                user_removed: false,
                updated_at_ms: 1,
            },
        );
        let wsl_cleaned = reconcile_antigravity_managed_hooks(&state_dir, &target).unwrap();
        assert_eq!(wsl_cleaned, ReconcileHooksOutcome::InstalledOrUpdated);
        assert!(
            !script_file.exists(),
            "v1/v2 遗留 WSL 钩子脚本应被自动迁移清理"
        );
        let after_wsl_clean: Value =
            serde_json::from_str(&fs::read_to_string(config_dir.join("hooks.json")).unwrap())
                .unwrap();
        assert!(
            after_wsl_clean
                .get(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT)
                .is_none()
        );
        assert!(after_wsl_clean["fastsh-enforce"].is_object());

        // 3. 用户在设置页显式手动安装 WSL v3 条目后，自动对账予以保留，且手动关闭 enabled=false 后再次自动对账保持 enabled=false 零多余写盘。
        record_antigravity_ledger(
            &state_dir,
            &target,
            HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
            &script_file,
            &config_dir.join("hooks.json"),
            false,
        );
        let first = reconcile_antigravity_managed_hooks(&state_dir, &target).unwrap();
        assert_eq!(first, ReconcileHooksOutcome::InstalledOrUpdated);
        assert!(script_file.is_file());

        let installed_doc: Value =
            serde_json::from_str(&fs::read_to_string(config_dir.join("hooks.json")).unwrap())
                .unwrap();
        assert!(installed_doc["fastsh-enforce"].is_object());
        assert_eq!(
            installed_doc[HOOK_ANTIGRAVITY_COMMAND_TIMEOUT]["enabled"],
            true
        );

        let mut disabled_doc = installed_doc.clone();
        disabled_doc[HOOK_ANTIGRAVITY_COMMAND_TIMEOUT]["enabled"] = json!(false);
        fs::write(
            config_dir.join("hooks.json"),
            serde_json::to_string_pretty(&disabled_doc).unwrap(),
        )
        .unwrap();
        let second = reconcile_antigravity_managed_hooks(&state_dir, &target).unwrap();
        assert_eq!(second, ReconcileHooksOutcome::AlreadyUpToDate);
        let after_second: Value =
            serde_json::from_str(&fs::read_to_string(config_dir.join("hooks.json")).unwrap())
                .unwrap();
        assert_eq!(
            after_second[HOOK_ANTIGRAVITY_COMMAND_TIMEOUT]["enabled"],
            false
        );

        // 4. 本机实例（is_local = true，覆盖 Windows 与 macOS）：默认同样不自动注入全局 hooks.json，自动迁移清理旧版遗留钩子，同时保留显式手动安装 v3 与完整卸载闭环。
        let local_home = temp.path().join("local-home");
        let local_gemini = local_home.join(".gemini");
        let local_cfg_dir = local_gemini.join("config");
        fs::create_dir_all(&local_cfg_dir).unwrap();
        let local_target = AntigravityHookTarget {
            instance_id: "antigravity:local",
            is_local: true,
            distribution: "",
            user: "",
            gemini_root: &local_gemini,
            user_home_root: Some(&local_home),
            instance_home_display: None,
        };
        let local_script = local_home
            .join(".elves")
            .join("hooks")
            .join("antigravity")
            .join(managed_timeout_script_name(true));

        // 4a) 模拟历史 v1 自动注入过的 hooks.json + 脚本，首次对账必须自动清理受管钩子并 100% 保留用户自有 orca-status！
        let (_, _) = inspect_or_prepare_script_file(&local_home, true, true).unwrap();
        assert!(local_script.is_file());
        let mut legacy_doc = json!({
            "orca-status": {"enabled": true, "Stop": [{"hooks": [{"command": "orca"}]}]}
        });
        legacy_doc[HOOK_ANTIGRAVITY_COMMAND_TIMEOUT] =
            build_antigravity_command_timeout_hook_entry(true, true);
        fs::write(
            local_cfg_dir.join("hooks.json"),
            serde_json::to_string_pretty(&legacy_doc).unwrap(),
        )
        .unwrap();
        let _ = upsert_ledger_entry(
            &state_dir,
            ManagedHookLedgerEntry {
                instance_id: "antigravity:local".to_owned(),
                hook_name: HOOK_ANTIGRAVITY_COMMAND_TIMEOUT.to_owned(),
                backend: "antigravity".to_owned(),
                env_kind: "local".to_owned(),
                distribution: String::new(),
                user: String::new(),
                hooks_config_path: local_cfg_dir.join("hooks.json").display().to_string(),
                script_path: local_script.display().to_string(),
                script_version: 1,
                user_removed: false,
                updated_at_ms: 1,
            },
        );

        let cleaned = reconcile_antigravity_managed_hooks(&state_dir, &local_target).unwrap();
        assert_eq!(cleaned, ReconcileHooksOutcome::InstalledOrUpdated);
        assert!(!local_script.exists(), "v1 遗留本机钩子脚本应被自动清理");
        let after_clean: Value =
            serde_json::from_str(&fs::read_to_string(local_cfg_dir.join("hooks.json")).unwrap())
                .unwrap();
        assert!(after_clean.get(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT).is_none());
        assert!(after_clean["orca-status"].is_object());

        // 4b) 模拟用户在设置页显式手动安装 v2（script_version == 2, user_removed == false），对账应保留，卸载时完整清理。
        record_antigravity_ledger(
            &state_dir,
            &local_target,
            HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
            &local_script,
            &local_cfg_dir.join("hooks.json"),
            false,
        );
        let manual_keep = reconcile_antigravity_managed_hooks(&state_dir, &local_target).unwrap();
        assert_eq!(manual_keep, ReconcileHooksOutcome::InstalledOrUpdated);
        assert!(local_script.is_file());
        let local_doc: Value =
            serde_json::from_str(&fs::read_to_string(local_cfg_dir.join("hooks.json")).unwrap())
                .unwrap();
        let cmd_text =
            local_doc[HOOK_ANTIGRAVITY_COMMAND_TIMEOUT]["PreToolUse"][0]["hooks"][0]["command"]
                .as_str()
                .unwrap();
        if cfg!(windows) {
            assert!(
                !cmd_text.contains('"'),
                "Windows hooks.json 命令包装不得包含易受转义干扰的双引号"
            );
        } else if cfg!(target_os = "macos") {
            assert!(cmd_text.contains("/bin/sh"));
            assert!(!cmd_text.contains("python3"));
        }

        // 4c) 跨平台核验 macOS 原生 `/bin/sh` 钩子脚本构造（零 Python 依赖、安全单引号转义）。
        let mac_sh = build_macos_sh_timeout_script_for_exe(Some(Path::new(
            "/Applications/Elves's App.app/Contents/MacOS/elves",
        )));
        assert!(mac_sh.starts_with("#!/bin/sh\n"));
        assert!(
            mac_sh.contains(
                "ELVES_HOOK_EXE='/Applications/Elves'\\''s App.app/Contents/MacOS/elves'"
            )
        );
        assert!(mac_sh.contains("--managed-hook elves-antigravity-cmd-timeout"));
        assert!(!mac_sh.contains("python3"));

        // 移除早先注册的虚拟 WSL 台账条目以独立验证本机卸载清理闭环
        {
            let mut l = load_ledger(&state_dir).unwrap();
            l.entries.remove(&ledger_key(
                "antigravity:wsl:Ubuntu:dev",
                HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
            ));
            save_ledger(&state_dir, &l).unwrap();
        }
        let report = uninstall_all_managed_hooks_at(&state_dir);
        assert_eq!(report.cleaned_entries, 1);
        assert!(!local_script.exists());
        let after_uninst: Value =
            serde_json::from_str(&fs::read_to_string(local_cfg_dir.join("hooks.json")).unwrap())
                .unwrap();
        assert!(after_uninst.get(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT).is_none());
        assert!(after_uninst["orca-status"].is_object());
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
}
