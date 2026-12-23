use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::process::Command;

const TOOL_MANIFEST: &str = "tool-manifest.json";
const RG_TOOL_ID: &str = "rg";
const NODE_REPL_TOOL_ID: &str = "node_repl";
static BUNDLED_ROOT: OnceLock<PathBuf> = OnceLock::new();

pub fn register_bundled_root(path: PathBuf) {
    let _ = BUNDLED_ROOT.set(path);
}

#[derive(Debug, Clone)]
pub struct ToolRuntimeInfo {
    pub tools_dir: Option<PathBuf>,
    pub rg_path: Option<PathBuf>,
    pub node_repl_path: Option<PathBuf>,
    pub source: &'static str,
    pub verification: &'static str,
}

impl ToolRuntimeInfo {
    pub fn diagnostic_value(&self) -> Value {
        let elves_cmd = resolve_elves_cmd_path();
        let elves_cmd_str = elves_cmd
            .as_ref()
            .map(|path| path.to_string_lossy().to_string());
        serde_json::json!({
            "source": self.source,
            "verification": self.verification,
            "paths": {
                "toolsDir": self.tools_dir.as_ref().map(|path| path.to_string_lossy().to_string()),
                "rgPath": self.rg_path.as_ref().map(|path| path.to_string_lossy().to_string()),
                "nodeReplPath": self.node_repl_path.as_ref().map(|path| path.to_string_lossy().to_string()),
                "elvesCmdPath": elves_cmd_str,
            },
            "toolsDir": self.tools_dir.as_ref().map(|path| path.to_string_lossy().to_string()),
            "rgPath": self.rg_path.as_ref().map(|path| path.to_string_lossy().to_string()),
            "nodeReplPath": self.node_repl_path.as_ref().map(|path| path.to_string_lossy().to_string()),
            "elvesCmdPath": elves_cmd_str,
            "available": {
                "rg": self.rg_path.is_some(),
                "nodeRepl": self.node_repl_path.is_some(),
                "elvesCmd": elves_cmd.is_some(),
            },
        })
    }
}

/// 为 Codex app-server 及其子进程注入 Elves 自带工具目录。
///
/// 用户要求服务模式不依赖 Codex App 或用户 PATH；只修改新建子进程的环境，
/// 不写入系统/用户 PATH。自带文件缺失或校验失败时保留外部 PATH，允许降级运行。
pub fn apply_to_command(command: &mut Command) -> ToolRuntimeInfo {
    let original_path = env::var_os("PATH");
    apply_to_command_with(command, tool_root_candidates(), original_path)
}

/// 返回当前服务可用的检索工具状态，供受保护的诊断接口展示。
pub fn current() -> ToolRuntimeInfo {
    discover()
}

fn apply_to_command_with(
    command: &mut Command,
    candidates: Vec<PathBuf>,
    original_path: Option<OsString>,
) -> ToolRuntimeInfo {
    let info = discover_with(candidates, original_path.clone());
    if let Some(tools_dir) = info.tools_dir.as_ref() {
        let runtime_dir = info
            .rg_path
            .as_deref()
            .and_then(Path::parent)
            .unwrap_or(tools_dir);
        let path = if same_path(runtime_dir, tools_dir) {
            prepend_path(tools_dir, original_path)
        } else {
            prepend_paths([runtime_dir, tools_dir], original_path)
        };
        if let Some(path) = path {
            command.env("PATH", path);
        }
        command.env("ELVES_TOOL_DIR", tools_dir);
    }
    if let Some(path) = info.rg_path.as_ref() {
        command.env("ELVES_RG_PATH", path);
    }
    if let Some(path) = info.node_repl_path.as_ref() {
        command.env("ELVES_NODE_REPL_PATH", path);
    }
    if let Some(cmd_path) = resolve_elves_cmd_path() {
        command.env("ELVES_CMD_PATH", cmd_path);
    }
    info
}

fn discover() -> ToolRuntimeInfo {
    discover_with(tool_root_candidates(), env::var_os("PATH"))
}

fn discover_with(candidates: Vec<PathBuf>, original_path: Option<OsString>) -> ToolRuntimeInfo {
    for tools_dir in candidates {
        let Some(manifest) = read_manifest(&tools_dir) else {
            continue;
        };
        let (Some(rg_path), Some(node_repl_path)) = (
            verified_tool_path(&tools_dir, &manifest, RG_TOOL_ID),
            verified_tool_path(&tools_dir, &manifest, NODE_REPL_TOOL_ID),
        ) else {
            continue;
        };
        return ToolRuntimeInfo {
            tools_dir: Some(tools_dir),
            rg_path: Some(rg_path),
            node_repl_path: Some(node_repl_path),
            source: "bundled",
            verification: "sha256",
        };
    }
    let rg_path = find_on_path(RG_TOOL_ID, original_path.as_ref());
    let node_repl_path = find_on_path(NODE_REPL_TOOL_ID, original_path.as_ref());
    if rg_path.is_some() || node_repl_path.is_some() {
        return ToolRuntimeInfo {
            tools_dir: None,
            rg_path,
            node_repl_path,
            source: "path",
            verification: "external",
        };
    }
    ToolRuntimeInfo {
        tools_dir: None,
        rg_path: None,
        node_repl_path: None,
        source: "unavailable",
        verification: "none",
    }
}

fn tool_root_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(value) = env::var_os("ELVES_TOOL_DIR") {
        candidates.push(PathBuf::from(value));
    }
    if let Some(root) = BUNDLED_ROOT.get() {
        candidates.push(root.clone());
    }
    if let Ok(executable) = env::current_exe() {
        let mut current = executable.parent().map(Path::to_path_buf);
        for _ in 0..=6 {
            let Some(directory) = current else {
                break;
            };
            candidates.push(directory.join("tools"));
            current = directory.parent().map(Path::to_path_buf);
        }
    }
    // 开发构建从仓库 tools/ 读取；安装构建优先使用可执行文件旁的 tools/。
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("tools"),
    );
    dedupe_paths(candidates)
}

fn dedupe_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut result = Vec::new();
    let mut seen = Vec::new();
    for path in paths {
        let key = path.to_string_lossy().to_ascii_lowercase();
        if seen.iter().any(|value| value == &key) {
            continue;
        }
        seen.push(key);
        result.push(path);
    }
    result
}

fn read_manifest(tools_dir: &Path) -> Option<Value> {
    let path = tools_dir.join(TOOL_MANIFEST);
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn verified_tool_path(tools_dir: &Path, manifest: &Value, tool_id: &str) -> Option<PathBuf> {
    let target = if cfg!(windows) && env::consts::ARCH == "x86_64" {
        "windows-x64"
    } else {
        return None;
    };
    let relative = manifest["tools"][tool_id]["targets"][target]["path"].as_str()?;
    let expected = manifest["tools"][tool_id]["targets"][target]["sha256"]
        .as_str()?
        .to_ascii_lowercase();
    let relative_path = Path::new(relative);
    if relative_path.is_absolute()
        || relative_path.components().any(|component| {
            matches!(
                component,
                std::path::Component::Prefix(_)
                    | std::path::Component::RootDir
                    | std::path::Component::ParentDir
            )
        })
    {
        return None;
    }
    let path = tools_dir.join(relative_path);
    if !path.is_file() || expected.len() != 64 {
        return None;
    }
    let actual = sha256_file(&path).ok()?;
    (actual == expected).then_some(path)
}

fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn prepend_path(directory: &Path, original: Option<OsString>) -> Option<OsString> {
    prepend_paths(std::iter::once(directory), original)
}

fn prepend_paths<'a, I>(directories: I, original: Option<OsString>) -> Option<OsString>
where
    I: IntoIterator<Item = &'a Path>,
{
    let mut paths = directories
        .into_iter()
        .map(Path::to_path_buf)
        .collect::<Vec<_>>();
    if let Some(original) = original {
        for path in env::split_paths(&original) {
            if !paths.iter().any(|existing| same_path(existing, &path)) {
                paths.push(path);
            }
        }
    }
    env::join_paths(paths).ok()
}

fn same_path(left: &Path, right: &Path) -> bool {
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

fn find_on_path(name: &str, original_path: Option<&OsString>) -> Option<PathBuf> {
    let executable = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    original_path
        .into_iter()
        .flat_map(|value| env::split_paths(&value).collect::<Vec<_>>())
        .map(|directory| directory.join(&executable))
        .find(|path| path.is_file())
}

/// 返回系统原生 `cmd.exe` 的受信任绝对路径（`%SystemRoot%\System32\cmd.exe`），
/// 供无窗口 `cmd.exe` 垫片回源转发，严禁通过 `PATH` 查找以免递归调用垫片自身。
pub fn system_real_cmd_exe() -> PathBuf {
    let system_root = env::var_os("SystemRoot")
        .or_else(|| env::var_os("WINDIR"))
        .filter(|val| !val.is_empty())
        .unwrap_or_else(|| OsString::from(r"C:\Windows"));
    PathBuf::from(system_root).join("System32").join("cmd.exe")
}

/// 定位 Elves 自研无窗口极速命令程序 `elves-cmd(.exe)`：
/// 优先读取 `ELVES_CMD_PATH`，其次查找当前可执行文件同目录（覆盖正式安装目录 `$INSTDIR` 与 `target/<profile>/`）
/// 及开发期 `target/{release-fast,release,debug}` 目录。
pub fn resolve_elves_cmd_path() -> Option<PathBuf> {
    let bin_name = if cfg!(windows) {
        "elves-cmd.exe"
    } else {
        "elves-cmd"
    };
    if let Some(override_path) = env::var_os("ELVES_CMD_PATH") {
        let candidate = PathBuf::from(override_path);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Ok(exe) = env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join(bin_name);
        if sibling.is_file() {
            return Some(sibling);
        }
        // 单元测试可执行文件位于 `target/<profile>/deps/`，向上一级即为 `target/<profile>/`。
        if let Some(parent) = dir.parent() {
            let parent_sibling = parent.join(bin_name);
            if parent_sibling.is_file() {
                return Some(parent_sibling);
            }
        }
    }
    if let Some(bundled) = BUNDLED_ROOT.get() {
        let candidate = bundled.join("windows-x64").join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let workspace_target = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("target");
    for profile in ["release-fast", "release", "debug"] {
        let candidate = workspace_target.join(profile).join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn ensure_non_link_dir(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if crate::is_link_metadata(&meta) || !meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("拒绝使用符号链接或非目录路径：{}", path.display()),
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(path)?;
            let meta = fs::symlink_metadata(path)?;
            if crate::is_link_metadata(&meta) || !meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("创建后的目录校验失败：{}", path.display()),
                ));
            }
            Ok(())
        }
        Err(err) => Err(err),
    }
}

/// 在 `<state_dir>/bin/win-hidden-cmd/` 下按需原子同步 GUI 子系统的无窗口 `cmd.exe` 垫片（源为 `elves-cmd.exe`）。
///
/// 用户要求（2026-12-23）：仅向 Elves 自己拉起的后台子进程（如 `agy.exe acp`）前置此进程级 `PATH` 目录，
/// 绝不写入系统或用户注册表 `PATH`。当 `agy.exe` 内部通过 `exec.CommandContext(ctx, "cmd")` 拉起钩子或命令时，
/// 优先命中该 GUI 子系统垫片并以 `CREATE_NO_WINDOW` 原样转发至 `%SystemRoot%\System32\cmd.exe`，彻底封死弹窗。
pub fn ensure_hidden_cmd_shim_dir(state_dir: &Path) -> Option<PathBuf> {
    if !cfg!(windows) || !state_dir.is_absolute() {
        return None;
    }
    let source_exe = resolve_elves_cmd_path()?;
    ensure_hidden_cmd_shim_dir_from(state_dir, &source_exe)
}

pub fn ensure_hidden_cmd_shim_dir_from(state_dir: &Path, source_exe: &Path) -> Option<PathBuf> {
    if !state_dir.is_absolute() || !source_exe.is_file() {
        return None;
    }
    let source_meta = fs::symlink_metadata(source_exe).ok()?;
    if crate::is_link_metadata(&source_meta) {
        return None;
    }
    ensure_non_link_dir(state_dir).ok()?;
    let bin_root = state_dir.join("bin");
    ensure_non_link_dir(&bin_root).ok()?;
    let shim_dir = bin_root.join("win-hidden-cmd");
    ensure_non_link_dir(&shim_dir).ok()?;

    // 同时同步 `cmd.exe`（无窗口 GUI 垫片）与 `elves-cmd.exe`（供新用户开箱即用在进程级 PATH 内直接调用 CLI）
    for leaf in ["cmd.exe", "elves-cmd.exe"] {
        if !sync_shim_binary(&shim_dir, leaf, source_exe, &source_meta) && leaf == "cmd.exe" {
            return None;
        }
    }
    Some(shim_dir)
}

fn sync_shim_binary(
    shim_dir: &Path,
    leaf: &str,
    source_exe: &Path,
    source_meta: &fs::Metadata,
) -> bool {
    let target = shim_dir.join(leaf);
    if let Ok(existing_meta) = fs::symlink_metadata(&target) {
        if crate::is_link_metadata(&existing_meta) {
            return false;
        }
        if existing_meta.is_file()
            && existing_meta.len() == source_meta.len()
            && existing_meta.modified().ok() >= source_meta.modified().ok()
        {
            return true;
        }
    }
    let tmp_path = shim_dir.join(format!(".{leaf}-{}.tmp", uuid::Uuid::new_v4()));
    if fs::copy(source_exe, &tmp_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    if crate::replace_file_with_lock_retry(&tmp_path, &target).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return fs::symlink_metadata(&target).ok().is_some_and(|m| {
            !crate::is_link_metadata(&m) && m.is_file() && m.len() == source_meta.len()
        });
    }
    true
}

/// 为 Elves 托管启动的后台异步子进程前置无窗口 `cmd.exe` 垫片目录（进程级 `PATH` 隔离，不污染外部环境）。
pub fn apply_hidden_cmd_shim(command: &mut Command, state_dir: &Path) -> Option<PathBuf> {
    let shim_dir = ensure_hidden_cmd_shim_dir(state_dir)?;
    let configured_path = command
        .as_std()
        .get_envs()
        .find_map(|(k, v)| {
            k.eq_ignore_ascii_case("PATH")
                .then(|| v.map(OsStr::to_os_string))
        })
        .flatten()
        .or_else(|| env::var_os("PATH"));
    if let Some(merged_path) = prepend_path(&shim_dir, configured_path) {
        command.env("PATH", merged_path);
    }
    command.env("ELVES_REAL_COMSPEC", system_real_cmd_exe());
    if let Some(elves_cmd) = resolve_elves_cmd_path() {
        command.env("ELVES_CMD_PATH", elves_cmd);
    }
    Some(shim_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepends_tool_directory_without_duplicate_path_entries() {
        let directory = PathBuf::from(if cfg!(windows) {
            r"C:\Elves\tools"
        } else {
            "/opt/Elves/tools"
        });
        let original = env::join_paths([
            directory.clone(),
            directory.join("nested"),
            PathBuf::from("existing"),
        ])
        .unwrap();
        let merged = prepend_path(&directory, Some(original)).unwrap();
        let entries: Vec<_> = env::split_paths(&merged).collect();
        assert_eq!(entries[0], directory);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[2], PathBuf::from("existing"));
    }

    #[test]
    fn manifest_rejects_hash_mismatch() {
        let temp = tempfile::tempdir().unwrap();
        let tool_dir = temp.path().join("tools");
        fs::create_dir_all(tool_dir.join("windows-x64")).unwrap();
        fs::write(tool_dir.join("windows-x64").join("rg.exe"), b"wrong").unwrap();
        let manifest = serde_json::json!({
            "tools":{"rg":{"targets":{"windows-x64":{
                "path":"windows-x64/rg.exe",
                "sha256":"0000000000000000000000000000000000000000000000000000000000000000"
            }}}}
        });
        assert!(verified_tool_path(&tool_dir, &manifest, RG_TOOL_ID).is_none());
        let traversal = serde_json::json!({
            "tools":{"rg":{"targets":{"windows-x64":{
                "path":"../rg.exe",
                "sha256":"0000000000000000000000000000000000000000000000000000000000000000"
            }}}}
        });
        assert!(verified_tool_path(&tool_dir, &traversal, RG_TOOL_ID).is_none());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn bundled_tools_are_resolved_without_codex_app_or_parent_path() {
        let tools_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("tools");
        let system_root =
            env::var_os("SystemRoot").unwrap_or_else(|| OsString::from(r"C:\Windows"));
        let parent_path = env::var_os("PATH");
        let where_path = PathBuf::from(&system_root)
            .join("System32")
            .join("where.exe");
        let mut command = crate::process::hidden_tokio_command(where_path.clone());
        command.arg("rg.exe");
        command.env_clear();
        command.env("SystemRoot", system_root.clone());
        command.env("PATHEXT", ".COM;.EXE;.BAT;.CMD");
        let info = apply_to_command_with(
            &mut command,
            vec![tools_dir],
            Some(OsString::from(r"C:\elves-test-empty-path")),
        );

        assert_eq!(info.source, "bundled");
        assert_eq!(info.verification, "sha256");
        for (name, expected_path) in [
            ("rg.exe", info.rg_path.clone().unwrap()),
            ("node_repl.exe", info.node_repl_path.clone().unwrap()),
        ] {
            let mut probe = crate::process::hidden_tokio_command(
                PathBuf::from(
                    env::var_os("SystemRoot").unwrap_or_else(|| OsString::from(r"C:\Windows")),
                )
                .join("System32")
                .join("where.exe"),
            );
            probe.arg(name);
            probe.env_clear();
            probe.env("SystemRoot", system_root.clone());
            probe.env("PATHEXT", ".COM;.EXE;.BAT;.CMD");
            let output = {
                apply_to_command_with(
                    &mut probe,
                    vec![
                        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                            .join("../..")
                            .join("tools"),
                    ],
                    Some(OsString::from(r"C:\elves-test-empty-path")),
                );
                probe.output().await.unwrap()
            };
            assert!(
                output.status.success(),
                "where.exe failed for {name}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let resolved = String::from_utf8_lossy(&output.stdout)
                .lines()
                .next()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(PathBuf::from)
                .and_then(|path| fs::canonicalize(path).ok())
                .unwrap();
            assert_eq!(
                fs::canonicalize(expected_path).unwrap(),
                resolved,
                "where.exe returned {} for {name}",
                resolved.display()
            );
        }
        assert_eq!(env::var_os("PATH"), parent_path);
    }
}
