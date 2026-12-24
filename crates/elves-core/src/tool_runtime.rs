use std::env;
use std::ffi::OsString;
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
        serde_json::json!({
            "source": self.source,
            "verification": self.verification,
            "paths": {
                "toolsDir": self.tools_dir.as_ref().map(|path| path.to_string_lossy().to_string()),
                "rgPath": self.rg_path.as_ref().map(|path| path.to_string_lossy().to_string()),
                "nodeReplPath": self.node_repl_path.as_ref().map(|path| path.to_string_lossy().to_string()),
            },
            "toolsDir": self.tools_dir.as_ref().map(|path| path.to_string_lossy().to_string()),
            "rgPath": self.rg_path.as_ref().map(|path| path.to_string_lossy().to_string()),
            "nodeReplPath": self.node_repl_path.as_ref().map(|path| path.to_string_lossy().to_string()),
            "available": {
                "rg": self.rg_path.is_some(),
                "nodeRepl": self.node_repl_path.is_some(),
            },
        })
    }
}

/// 为 Codex app-server 及其子进程注入 Elves 自带工具目录。
///
/// 用户要求服务模式不依赖 Codex App 或用户 PATH；只修改新建子进程的环境，
/// 不写入系统/用户 PATH。自带文件缺失或校验失败时保留外部 PATH，允许降级运行。
/// 用户要求（2026-12-23）：`harness-exec` 加速执行器仅供 Harness 内部使用，不得经此把 `elves-callback` 暴露给 agent；
/// Claude、Antigravity 不走这里，保持用户自己的环境。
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
    info
}

fn discover() -> ToolRuntimeInfo {
    discover_with(tool_root_candidates(), env::var_os("PATH"))
}

fn resolve_tool_target(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("windows", "x86_64") => Some("windows-x64"),
        ("macos", "aarch64") => Some("macos-arm64"),
        ("macos", "x86_64") => Some("macos-x64"),
        _ => None,
    }
}

fn current_tool_target() -> Option<&'static str> {
    resolve_tool_target(env::consts::OS, env::consts::ARCH)
}

fn manifest_declares_tool_for_target(manifest: &Value, tool_id: &str, target: &str) -> bool {
    manifest["tools"][tool_id]["targets"][target].is_object()
}

fn discover_with(candidates: Vec<PathBuf>, original_path: Option<OsString>) -> ToolRuntimeInfo {
    discover_with_target(candidates, original_path, current_tool_target())
}

fn discover_with_target(
    candidates: Vec<PathBuf>,
    original_path: Option<OsString>,
    target: Option<&str>,
) -> ToolRuntimeInfo {
    if let Some(target) = target {
        for tools_dir in candidates {
            let Some(manifest) = read_manifest(&tools_dir) else {
                continue;
            };
            let Some(rg_path) =
                verified_tool_path_for_target(&tools_dir, &manifest, RG_TOOL_ID, target)
            else {
                continue;
            };
            let node_repl_path =
                if manifest_declares_tool_for_target(&manifest, NODE_REPL_TOOL_ID, target) {
                    let Some(verified) = verified_tool_path_for_target(
                        &tools_dir,
                        &manifest,
                        NODE_REPL_TOOL_ID,
                        target,
                    ) else {
                        continue;
                    };
                    Some(verified)
                } else {
                    find_on_path(NODE_REPL_TOOL_ID, original_path.as_ref())
                };
            return ToolRuntimeInfo {
                tools_dir: Some(tools_dir),
                rg_path: Some(rg_path),
                node_repl_path,
                source: "bundled",
                verification: "sha256",
            };
        }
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

fn exe_relative_tool_candidates(executable: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let mut current = executable.parent().map(Path::to_path_buf);
    for _ in 0..=6 {
        let Some(directory) = current else {
            break;
        };
        candidates.push(directory.join("tools"));
        // macOS `.app` 包遵循 Apple TN2206 签名规范将包含 `tool-manifest.json` 的工具目录置于 `Contents/Resources/tools`。
        candidates.push(directory.join("Resources").join("tools"));
        current = directory.parent().map(Path::to_path_buf);
    }
    candidates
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
        candidates.extend(exe_relative_tool_candidates(&executable));
    }
    // 开发构建从仓库 tools/ 读取；安装构建优先使用可执行文件旁或 `.app/Contents/Resources/tools`。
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

#[cfg(test)]
fn verified_tool_path(tools_dir: &Path, manifest: &Value, tool_id: &str) -> Option<PathBuf> {
    verified_tool_path_for_target(tools_dir, manifest, tool_id, current_tool_target()?)
}

fn verified_tool_path_for_target(
    tools_dir: &Path,
    manifest: &Value,
    tool_id: &str,
    target: &str,
) -> Option<PathBuf> {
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

    #[test]
    fn macos_target_uses_bundled_rg_without_requiring_windows_only_node_repl() {
        assert_eq!(resolve_tool_target("macos", "aarch64"), Some("macos-arm64"));
        assert_eq!(resolve_tool_target("macos", "x86_64"), Some("macos-x64"));
        assert_eq!(
            resolve_tool_target("windows", "x86_64"),
            Some("windows-x64")
        );

        let temp = tempfile::tempdir().unwrap();
        let tool_dir = temp.path().join("tools");
        fs::create_dir_all(tool_dir.join("macos-arm64")).unwrap();
        let fake_rg = b"fake-mach-o-rg-payload";
        let rg_file = tool_dir.join("macos-arm64").join("rg");
        fs::write(&rg_file, fake_rg).unwrap();
        let digest = format!("{:x}", Sha256::digest(fake_rg));
        let manifest = serde_json::json!({
            "schemaVersion": 1,
            "tools": {
                "node_repl": {
                    "targets": {
                        "windows-x64": {
                            "path": "windows-x64/node_repl.exe",
                            "sha256": "d203a942481258e0e5125e38cf30a9ed95f78ac9d3cc6a71b2678dcb47728b35"
                        }
                    }
                },
                "rg": {
                    "targets": {
                        "macos-arm64": {
                            "path": "macos-arm64/rg",
                            "sha256": digest
                        }
                    }
                }
            }
        });
        fs::write(
            tool_dir.join(TOOL_MANIFEST),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();

        let info = discover_with_target(vec![tool_dir.clone()], None, Some("macos-arm64"));
        assert_eq!(info.source, "bundled");
        assert_eq!(info.verification, "sha256");
        assert_eq!(info.rg_path.as_deref(), Some(rg_file.as_path()));
        assert!(info.node_repl_path.is_none());

        // Windows 仍要求 node_repl 与 rg 同时校验通过，缺一不可。
        let win_missing_rg = discover_with_target(vec![tool_dir], None, Some("windows-x64"));
        assert_eq!(win_missing_rg.source, "unavailable");

        let mac_bundle_candidates =
            exe_relative_tool_candidates(Path::new("/Applications/Elves.app/Contents/MacOS/elves"));
        assert!(mac_bundle_candidates.contains(&PathBuf::from(
            "/Applications/Elves.app/Contents/Resources/tools"
        )));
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
        // 用户要求（2026-12-23）：agent 只能拿到这三个自带工具变量，Harness 内部辅助程序不得经此暴露。
        let mut injected: Vec<_> = command
            .as_std()
            .get_envs()
            .map(|(key, _)| key.to_string_lossy().into_owned())
            .filter(|key| key.starts_with("ELVES_"))
            .collect();
        injected.sort();
        assert_eq!(
            injected,
            ["ELVES_NODE_REPL_PATH", "ELVES_RG_PATH", "ELVES_TOOL_DIR"]
        );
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
