use std::cmp::Ordering;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::Context;

use crate::settings::BackendSettings;

pub const WRAPPER_EXE: &str = "codex-wrapper.exe";
pub const WRAPPER_SOURCE: &str = "codex-wrapper.cs";
const MAX_VERSION_BYTES: usize = 16 * 1024;
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexCliVersion {
    core: Vec<u64>,
    prerelease: Option<Vec<VersionIdentifier>>,
    pub raw: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum VersionIdentifier {
    Numeric(u64),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrapperInstall {
    pub wrapper_path: PathBuf,
    pub source_path: PathBuf,
    pub real_codex: PathBuf,
    pub codex_home: PathBuf,
}

pub fn ensure_cli_wrapper(settings: &BackendSettings) -> anyhow::Result<Option<WrapperInstall>> {
    let wrapper_dir = wrapper_dir();
    if !should_refresh_cli_wrapper(settings, &wrapper_dir) {
        return Ok(None);
    }
    let real_codex = resolve_real_codex_for_settings(settings).ok_or_else(|| {
        anyhow::anyhow!("未找到系统 Codex CLI，可先启动一次系统 Codex 或重新安装 Codex")
    })?;
    let codex_home = cli_home_dir();
    let wrapper_settings = wrapper_settings_for_refresh(settings, &wrapper_dir);
    install_cli_wrapper_to(&wrapper_dir, &real_codex, &codex_home, &wrapper_settings).map(Some)
}

pub fn should_refresh_cli_wrapper(settings: &BackendSettings, wrapper_dir: &Path) -> bool {
    settings.cli_wrapper_enabled || wrapper_dir.join(WRAPPER_EXE).is_file()
}

pub fn wrapper_settings_for_refresh(
    settings: &BackendSettings,
    wrapper_dir: &Path,
) -> BackendSettings {
    if settings.cli_wrapper_enabled {
        return settings.clone();
    }

    std::fs::read_to_string(wrapper_dir.join(WRAPPER_SOURCE))
        .ok()
        .and_then(|source| parse_wrapper_source_settings(&source))
        .unwrap_or_else(|| settings.clone())
}

pub fn parse_wrapper_source_settings(source: &str) -> Option<BackendSettings> {
    let mut settings = BackendSettings::default();
    settings.cli_wrapper_api_key_env =
        csharp_string_assignment(source, "apiKeyEnv").unwrap_or(settings.cli_wrapper_api_key_env);
    settings.cli_wrapper_base_url =
        csharp_environment_assignment(source, r#"["OPENAI_BASE_URL"]"#).unwrap_or_default();
    settings.cli_wrapper_api_key = csharp_environment_assignment(source, "[apiKeyEnv]")
        .or_else(|| csharp_string_assignment(source, "apiKey"))
        .unwrap_or_default();

    if settings.cli_wrapper_base_url.is_empty() && settings.cli_wrapper_api_key.is_empty() {
        None
    } else {
        Some(settings)
    }
}

pub fn install_cli_wrapper_to(
    wrapper_dir: &Path,
    real_codex: &Path,
    codex_home: &Path,
    settings: &BackendSettings,
) -> anyhow::Result<WrapperInstall> {
    std::fs::create_dir_all(wrapper_dir)
        .with_context(|| format!("failed to create wrapper dir {}", wrapper_dir.display()))?;
    std::fs::create_dir_all(codex_home)
        .with_context(|| format!("failed to create Elves CLI home {}", codex_home.display()))?;

    let source_path = wrapper_dir.join(WRAPPER_SOURCE);
    let wrapper_path = wrapper_dir.join(WRAPPER_EXE);
    let source = build_wrapper_source(real_codex, codex_home, settings);
    std::fs::write(&source_path, source)
        .with_context(|| format!("failed to write {}", source_path.display()))?;

    compile_wrapper(&source_path, &wrapper_path)?;
    Ok(WrapperInstall {
        wrapper_path,
        source_path,
        real_codex: real_codex.to_path_buf(),
        codex_home: codex_home.to_path_buf(),
    })
}

pub fn resolve_real_codex() -> Option<PathBuf> {
    resolve_real_codex_from_candidates(None, &default_user_runtime_candidates())
}

pub fn resolve_real_codex_for_settings(_settings: &BackendSettings) -> Option<PathBuf> {
    resolve_real_codex_from_candidates(None, &default_user_runtime_candidates())
}

pub fn resolve_real_codex_from_candidates(
    _app_dir: Option<&Path>,
    user_runtime_candidates: &[PathBuf],
) -> Option<PathBuf> {
    let mut candidates = user_runtime_candidates
        .iter()
        .filter(|path| path.is_file() && !is_desktop_codex_path(path))
        .cloned()
        .collect::<Vec<_>>();
    sort_codex_paths(&mut candidates);
    candidates.into_iter().next()
}

pub fn default_user_runtime_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if cfg!(windows) {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            // OpenAI 官方 Windows 独立安装脚本（chatgpt.com/codex/install.ps1）默认安装至
            // %LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe；一并纳入候选，使一键安装后无需重启 Elves 即可识别。
            candidates.extend(codex_runtime_candidates_from_bin(
                &local_app_data
                    .join("Programs")
                    .join("OpenAI")
                    .join("Codex")
                    .join("bin"),
            ));
            candidates.extend(codex_runtime_candidates_from_bin(
                &local_app_data.join("OpenAI").join("Codex").join("bin"),
            ));
        }
    }
    if let Some(dirs) = directories::BaseDirs::new() {
        let local_bin = dirs.home_dir().join(".local").join("bin");
        if cfg!(windows) {
            candidates.push(local_bin.join("codex.exe"));
        } else {
            candidates.push(local_bin.join("codex"));
        }
        if cfg!(target_os = "macos") {
            candidates.extend(crate::macos_env::macos_executable_candidates(
                "codex",
                Some(dirs.home_dir()),
            ));
        }
    }
    candidates.retain(|path| !is_desktop_codex_path(path));
    // 用户要求减少重启时的重复探测：这里只收集候选，由调用方统一探测版本并排序。
    candidates
}

pub(crate) fn codex_runtime_candidates_from_bin(bin: &Path) -> Vec<PathBuf> {
    let executable_name = if cfg!(windows) { "codex.exe" } else { "codex" };
    let mut candidates = vec![bin.join(executable_name)];
    let Ok(entries) = std::fs::read_dir(bin) else {
        return candidates;
    };
    let mut nested = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .map(|path| path.join(executable_name))
        .filter(|path| path.is_file())
        .collect::<Vec<_>>();
    nested.sort_by(|left, right| compare_paths_by_mtime_desc(left, right));
    candidates.extend(nested);
    candidates
}

pub fn is_desktop_codex_path(path: &Path) -> bool {
    let normalized = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    normalized.contains("\\windowsapps\\openai.codex_")
        || normalized.contains("\\windowsapps\\openai.codexbeta_")
        || normalized.contains("\\app\\resources\\codex.exe")
        || normalized.contains("\\app\\resources\\codex")
        || normalized.contains("\\codex.app\\contents\\")
}

pub fn probe_codex_cli_version(executable: &Path) -> Option<CodexCliVersion> {
    probe_codex_cli_version_with_timeout(executable, VERSION_PROBE_TIMEOUT)
}

fn probe_codex_cli_version_with_timeout(
    executable: &Path,
    timeout: Duration,
) -> Option<CodexCliVersion> {
    let extension = executable.extension().and_then(|extension| {
        extension
            .to_str()
            .map(|extension| extension.to_ascii_lowercase())
    });
    // 用户要求重启 Codex 时不闪出终端；版本探测的 exe、cmd 和 PowerShell 入口统一走无窗口命令工具。
    let mut command = match (cfg!(windows), extension.as_deref()) {
        (true, Some("ps1")) => {
            let mut command = crate::process::hidden_command("powershell.exe");
            command.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ]);
            command.arg(executable).arg("--version");
            command
        }
        _ => {
            // 命令脚本交给 Rust 处理 Windows 引号，避免手工包一层 cmd 导致版本探测失败。
            let mut command = crate::process::hidden_command(executable);
            command.arg("--version");
            command
        }
    };
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    #[cfg(windows)]
    let _job = {
        use std::os::windows::io::AsRawHandle;
        crate::windows_integration::ProcessJob::attach(child.as_raw_handle(), true).ok()
    };
    let stdout = child.stdout.take()?;
    let stderr = child.stderr.take()?;
    let out_buf = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let err_buf = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (out_tx, out_rx) = std::sync::mpsc::channel();
    let (err_tx, err_rx) = std::sync::mpsc::channel();
    {
        let out_clone = std::sync::Arc::clone(&out_buf);
        std::thread::spawn(move || {
            let mut chunk = [0u8; 1024];
            let mut limited = stdout.take((MAX_VERSION_BYTES + 1) as u64);
            while let Ok(n) = limited.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                out_clone
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .extend_from_slice(&chunk[..n]);
            }
            let _ = out_tx.send(());
        });
    }
    {
        let err_clone = std::sync::Arc::clone(&err_buf);
        std::thread::spawn(move || {
            let mut chunk = [0u8; 1024];
            let mut limited = stderr.take((MAX_VERSION_BYTES + 1) as u64);
            while let Ok(n) = limited.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                err_clone
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .extend_from_slice(&chunk[..n]);
            }
            let _ = err_tx.send(());
        });
    }
    let outcome = crate::process::wait_child_with_timeout(
        &mut child,
        timeout,
        Duration::from_millis(20),
        true,
        |_| {},
    );
    let status = match outcome {
        crate::process::ChildWaitOutcome::Exited(status) => status,
        crate::process::ChildWaitOutcome::TimedOut => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "cli_wrapper.probe_timeout",
                serde_json::json!({
                    "verb": crate::fast_exec::sanitize_command_verb(&executable.to_string_lossy()),
                    "timeoutMs": timeout.as_millis() as u64,
                }),
            );
            return None;
        }
        crate::process::ChildWaitOutcome::WaitError => return None,
    };
    // 主进程退出后最多等待 150ms 排空管道；即便后台孤儿孙进程持握句柄未关，也完整保留主进程退出前已写入的版本文本，同时受 MAX_VERSION_BYTES 保护不越界。
    let _ = out_rx.recv_timeout(crate::fast_exec::POST_EXIT_PIPE_DRAIN_GRACE);
    let _ = err_rx.recv_timeout(crate::fast_exec::POST_EXIT_PIPE_DRAIN_GRACE);
    let stdout = std::mem::take(&mut *out_buf.lock().unwrap_or_else(|e| e.into_inner()));
    let stderr = std::mem::take(&mut *err_buf.lock().unwrap_or_else(|e| e.into_inner()));
    if !status.success()
        || stdout.len() > MAX_VERSION_BYTES
        || stderr.len() > MAX_VERSION_BYTES
        || stdout.len().saturating_add(stderr.len()) > MAX_VERSION_BYTES
    {
        return None;
    }
    let mut version_text = String::from_utf8_lossy(&stdout).trim().to_string();
    if version_text.is_empty() {
        version_text = String::from_utf8_lossy(&stderr).trim().to_string();
    }
    parse_codex_cli_version(&version_text)
}

pub fn parse_codex_cli_version(output: &str) -> Option<CodexCliVersion> {
    let raw = output.split_whitespace().find_map(|token| {
        let token = token
            .strip_prefix('v')
            .or_else(|| token.strip_prefix('V'))
            .unwrap_or(token);
        token
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_digit())
            .then_some(token)
    })?;
    let (core, prerelease) = raw
        .split_once('-')
        .map_or((raw, None), |(core, suffix)| (core, Some(suffix)));
    let core = core
        .split('.')
        .map(str::parse::<u64>)
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    if core.is_empty() {
        return None;
    }
    let prerelease = prerelease.map(|suffix| {
        suffix
            .split('.')
            .map(|part| {
                part.parse::<u64>()
                    .map(VersionIdentifier::Numeric)
                    .unwrap_or_else(|_| VersionIdentifier::Text(part.to_ascii_lowercase()))
            })
            .collect::<Vec<_>>()
    });
    Some(CodexCliVersion {
        core,
        prerelease,
        raw: raw.to_string(),
    })
}

pub fn compare_codex_versions(left: &CodexCliVersion, right: &CodexCliVersion) -> Ordering {
    compare_numeric_components(&left.core, &right.core)
        .then_with(|| compare_prerelease(&left.prerelease, &right.prerelease))
}

fn compare_numeric_components(left: &[u64], right: &[u64]) -> Ordering {
    let length = left.len().max(right.len());
    (0..length)
        .map(|index| {
            left.get(index)
                .copied()
                .unwrap_or_default()
                .cmp(&right.get(index).copied().unwrap_or_default())
        })
        .find(|ordering| *ordering != Ordering::Equal)
        .unwrap_or(Ordering::Equal)
}

fn compare_prerelease(
    left: &Option<Vec<VersionIdentifier>>,
    right: &Option<Vec<VersionIdentifier>>,
) -> Ordering {
    match (left, right) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(left), Some(right)) => {
            let length = left.len().max(right.len());
            for index in 0..length {
                match (left.get(index), right.get(index)) {
                    (Some(left), Some(right)) => {
                        let ordering = compare_version_identifiers(left, right);
                        if ordering != Ordering::Equal {
                            return ordering;
                        }
                    }
                    (Some(_), None) => return Ordering::Greater,
                    (None, Some(_)) => return Ordering::Less,
                    (None, None) => break,
                }
            }
            Ordering::Equal
        }
    }
}

fn compare_version_identifiers(left: &VersionIdentifier, right: &VersionIdentifier) -> Ordering {
    match (left, right) {
        (VersionIdentifier::Numeric(left), VersionIdentifier::Numeric(right)) => left.cmp(right),
        (VersionIdentifier::Numeric(_), VersionIdentifier::Text(_)) => Ordering::Less,
        (VersionIdentifier::Text(_), VersionIdentifier::Numeric(_)) => Ordering::Greater,
        (VersionIdentifier::Text(left), VersionIdentifier::Text(right)) => left.cmp(right),
    }
}

/// 按统一优先级比较两个 Codex CLI 候选：
/// 1. 有版本优先于无版本；双有版本按版本号降序；双无版本按发现序号升序。
/// 2. 主序相同时执行调用方传入的次级比较器（如按修改时间降序，或原生可执行文件优先于脚本包装器）。
/// 3. 仍相同时按路径字典序升序兜底。
pub fn compare_codex_candidate_order(
    left_version: Option<&CodexCliVersion>,
    left_ordinal: usize,
    left_path: &Path,
    right_version: Option<&CodexCliVersion>,
    right_ordinal: usize,
    right_path: &Path,
    secondary_tie_breaker: impl FnOnce() -> Ordering,
) -> Ordering {
    match (left_version, right_version) {
        (Some(left), Some(right)) => compare_codex_versions(right, left),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => left_ordinal.cmp(&right_ordinal),
    }
    .then_with(secondary_tie_breaker)
    .then_with(|| left_path.cmp(right_path))
}

fn compare_paths_by_mtime_desc(left: &Path, right: &Path) -> Ordering {
    crate::file_modified_time(right)
        .cmp(&crate::file_modified_time(left))
        .then_with(|| left.cmp(right))
}

fn sort_codex_paths(paths: &mut Vec<PathBuf>) {
    let mut ranked = paths
        .drain(..)
        .enumerate()
        .map(|(ordinal, path)| {
            let version = probe_codex_cli_version(&path);
            (path, version, ordinal)
        })
        .collect::<Vec<_>>();
    ranked.sort_by(|left, right| {
        compare_codex_candidate_order(
            left.1.as_ref(),
            left.2,
            &left.0,
            right.1.as_ref(),
            right.2,
            &right.0,
            || compare_paths_by_mtime_desc(&left.0, &right.0),
        )
    });
    paths.extend(ranked.into_iter().map(|(path, _, _)| path));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_cli_versions_sort_newest_first() {
        let old = parse_codex_cli_version("codex-cli 0.130.0-alpha.5").unwrap();
        let current = parse_codex_cli_version("codex-cli 0.166.0-alpha.5.1").unwrap();
        let stable = parse_codex_cli_version("codex-cli 0.166.0").unwrap();

        assert_eq!(compare_codex_versions(&current, &old), Ordering::Greater);
        assert_eq!(compare_codex_versions(&stable, &current), Ordering::Greater);
    }

    #[test]
    fn codex_cli_versions_accept_v_prefix_and_reject_invalid_output() {
        assert_eq!(
            parse_codex_cli_version("codex-cli v0.166.0-alpha.5.1")
                .unwrap()
                .raw,
            "0.166.0-alpha.5.1"
        );
        let upper = parse_codex_cli_version("codex-cli V0.166.0-alpha.5.1").unwrap();
        let plain = parse_codex_cli_version("codex-cli 0.166.0-alpha.5.1").unwrap();
        assert_eq!(upper.raw, "0.166.0-alpha.5.1");
        assert_eq!(compare_codex_versions(&upper, &plain), Ordering::Equal);
        assert!(parse_codex_cli_version("v2beta 0.150.0").is_none());
        assert!(parse_codex_cli_version("V2beta 0.150.0").is_none());
        assert!(parse_codex_cli_version("not a version").is_none());
    }

    #[test]
    fn compare_codex_versions_handles_padding_case_folding_and_prerelease_ordering() {
        for (left, right, expected) in [
            (&[0u64, 150][..], &[0u64, 150, 0][..], Ordering::Equal),
            (&[0, 150, 1][..], &[0, 150][..], Ordering::Greater),
            (&[][..], &[0, 0][..], Ordering::Equal),
            (&[][..], &[0, 1][..], Ordering::Less),
        ] {
            assert_eq!(compare_numeric_components(left, right), expected);
            assert_eq!(compare_numeric_components(right, left), expected.reverse());
        }

        for (left, right, expected) in [
            ("0.150", "0.150.0", Ordering::Equal),
            ("0.150.1", "0.150", Ordering::Greater),
            ("0.150.0-ALPHA.5", "0.150.0-alpha.5", Ordering::Equal),
            ("0.150.0-1", "0.150.0-alpha", Ordering::Less),
            ("0.150.0-alpha.1", "0.150.0-alpha.beta", Ordering::Less),
            ("0.150.0-alpha.12", "0.150.0-alpha.9", Ordering::Greater),
            ("0.150.0-alpha.1.0", "0.150.0-alpha.1", Ordering::Greater),
            ("0.150.0-Beta.1", "0.150.0-alpha.12", Ordering::Greater),
            ("0.150.0", "0.150.0-Beta.1", Ordering::Greater),
        ] {
            let lhs = parse_codex_cli_version(left).unwrap();
            let rhs = parse_codex_cli_version(right).unwrap();
            assert_eq!(
                compare_codex_versions(&lhs, &rhs),
                expected,
                "{left} vs {right}"
            );
            assert_eq!(
                compare_codex_versions(&rhs, &lhs),
                expected.reverse(),
                "{right} vs {left}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn codex_cli_version_probe_has_a_bounded_wait() {
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("slow-version.ps1");
        std::fs::write(
            &script,
            "Start-Sleep -Seconds 30\nWrite-Output 'codex-cli 0.166.0'\n",
        )
        .unwrap();
        let started = std::time::Instant::now();
        assert!(probe_codex_cli_version_with_timeout(&script, Duration::from_millis(50)).is_none());
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn desktop_codex_paths_are_excluded() {
        assert!(is_desktop_codex_path(Path::new(
            r"C:\Program Files\WindowsApps\OpenAI.Codex_1.0.0.0_x64__abc\app\Codex.exe"
        )));
        assert!(is_desktop_codex_path(Path::new(
            r"C:\Program Files\WindowsApps\OpenAI.Codex_1.0.0.0_x64__abc\app\resources\codex.exe"
        )));
        assert!(!is_desktop_codex_path(Path::new(
            r"C:\Users\me\AppData\Local\OpenAI\Codex\bin\current\codex.exe"
        )));
    }

    #[test]
    fn compare_codex_candidate_order_table() {
        let v_new = parse_codex_cli_version("0.174.0");
        let v_old = parse_codex_cli_version("0.166.0");
        let path_a = Path::new("a/codex.exe");
        let path_b = Path::new("b/codex.exe");

        struct Case<'a> {
            name: &'static str,
            left_ver: &'a Option<CodexCliVersion>,
            left_ord: usize,
            left_path: &'a Path,
            right_ver: &'a Option<CodexCliVersion>,
            right_ord: usize,
            right_path: &'a Path,
            secondary: Ordering,
            expect_secondary_called: bool,
            expected: Ordering,
        }

        let cases = [
            Case {
                name: "version_descending_wins_before_secondary",
                left_ver: &v_new,
                left_ord: 5,
                left_path: path_b,
                right_ver: &v_old,
                right_ord: 0,
                right_path: path_a,
                secondary: Ordering::Greater,
                expect_secondary_called: false,
                expected: Ordering::Less,
            },
            Case {
                name: "some_version_beats_none",
                left_ver: &v_old,
                left_ord: 9,
                left_path: path_b,
                right_ver: &None,
                right_ord: 0,
                right_path: path_a,
                secondary: Ordering::Greater,
                expect_secondary_called: false,
                expected: Ordering::Less,
            },
            Case {
                name: "none_loses_to_some_version",
                left_ver: &None,
                left_ord: 0,
                left_path: path_a,
                right_ver: &v_old,
                right_ord: 9,
                right_path: path_b,
                secondary: Ordering::Less,
                expect_secondary_called: false,
                expected: Ordering::Greater,
            },
            Case {
                name: "both_none_ordered_by_ordinal_ascending",
                left_ver: &None,
                left_ord: 1,
                left_path: path_b,
                right_ver: &None,
                right_ord: 2,
                right_path: path_a,
                secondary: Ordering::Greater,
                expect_secondary_called: false,
                expected: Ordering::Less,
            },
            Case {
                name: "equal_version_uses_secondary_tie_breaker",
                left_ver: &v_new,
                left_ord: 0,
                left_path: path_b,
                right_ver: &v_new,
                right_ord: 1,
                right_path: path_a,
                secondary: Ordering::Less,
                expect_secondary_called: true,
                expected: Ordering::Less,
            },
            Case {
                name: "equal_version_and_secondary_falls_back_to_path_ascending",
                left_ver: &v_new,
                left_ord: 1,
                left_path: path_a,
                right_ver: &v_new,
                right_ord: 0,
                right_path: path_b,
                secondary: Ordering::Equal,
                expect_secondary_called: true,
                expected: Ordering::Less,
            },
            Case {
                name: "both_none_equal_ordinal_uses_secondary_then_path",
                left_ver: &None,
                left_ord: 0,
                left_path: path_b,
                right_ver: &None,
                right_ord: 0,
                right_path: path_a,
                secondary: Ordering::Equal,
                expect_secondary_called: true,
                expected: Ordering::Greater,
            },
        ];

        for case in cases {
            let mut called = false;
            let actual = compare_codex_candidate_order(
                case.left_ver.as_ref(),
                case.left_ord,
                case.left_path,
                case.right_ver.as_ref(),
                case.right_ord,
                case.right_path,
                || {
                    called = true;
                    case.secondary
                },
            );
            assert_eq!(actual, case.expected, "{}", case.name);
            assert_eq!(called, case.expect_secondary_called, "{}", case.name);
        }
    }
}

pub fn wrapper_dir() -> PathBuf {
    if cfg!(windows) {
        if let Some(roaming) = std::env::var_os("APPDATA").map(PathBuf::from) {
            return wrapper_dir_from_roaming(&roaming);
        }
    }
    crate::paths::default_app_state_dir().join("cli-wrapper")
}

pub fn wrapper_dir_from_roaming(roaming: &Path) -> PathBuf {
    let raw = roaming.as_os_str().to_string_lossy();
    if raw.contains('\\') && (!raw.contains('/') || cfg!(not(windows))) {
        return PathBuf::from(format!("{}\\Elves", raw.trim_end_matches(['\\', '/'])));
    }
    roaming.join("Elves")
}

pub fn cli_home_dir() -> PathBuf {
    // 用户要求将 CLI Wrapper 目录统一收敛到 `~/.elves/cli`。
    crate::paths::default_cli_home_dir()
}

pub fn build_wrapper_source(
    real_codex: &Path,
    codex_home: &Path,
    settings: &BackendSettings,
) -> String {
    let base_url_line = if settings.cli_wrapper_base_url.trim().is_empty() {
        String::new()
    } else {
        format!(
            r#"        startInfo.EnvironmentVariables["OPENAI_BASE_URL"] = @{};"#,
            cs_string_literal(settings.cli_wrapper_base_url.trim())
        )
    };
    let api_key_line = if settings.cli_wrapper_api_key.trim().is_empty() {
        String::new()
    } else {
        format!(
            r#"        startInfo.EnvironmentVariables[apiKeyEnv] = @{};"#,
            cs_string_literal(settings.cli_wrapper_api_key.trim())
        )
    };
    let api_key_present = if settings.cli_wrapper_api_key.trim().is_empty() {
        "false"
    } else {
        "true"
    };

    format!(
        r#"using System;
using System.Diagnostics;
using System.IO;
using System.Text;

class CodexWrapper
{{
    static int Main(string[] args)
    {{
        string realCodex = @{real_codex};
        string codexHome = @{codex_home};
        string apiKeyEnv = @{api_key_env};
        Directory.CreateDirectory(codexHome);
        string logPath = Path.Combine(codexHome, "codex-wrapper.log");
        AppendLog(logPath, "codex-wrapper start args=" + string.Join(" ", args));
        AppendLog(logPath, "real_codex=" + realCodex);
        AppendLog(logPath, "CODEX_HOME=" + codexHome);
        AppendLog(logPath, "api_key_env=" + apiKeyEnv + " api_key_present={api_key_present}");
        var startInfo = new ProcessStartInfo(realCodex);
        startInfo.UseShellExecute = false;
        startInfo.RedirectStandardInput = false;
        startInfo.RedirectStandardOutput = false;
        startInfo.RedirectStandardError = false;
        startInfo.EnvironmentVariables["CODEX_HOME"] = codexHome;
{base_url_line}
{api_key_line}
        foreach (string arg in args) startInfo.Arguments += QuoteArgument(arg) + " ";
        using (var process = Process.Start(startInfo))
        {{
            process.WaitForExit();
            AppendLog(logPath, "exit_code=" + process.ExitCode);
            return process.ExitCode;
        }}
    }}

    static void AppendLog(string path, string message)
    {{
        File.AppendAllText(path, "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message + Environment.NewLine, Encoding.UTF8);
    }}

    static string QuoteArgument(string value)
    {{
        if (value.Length == 0) return "\"\"";
        if (value.IndexOfAny(new char[] {{ ' ', '\t', '\n', '\r', '\"' }}) < 0) return value;
        return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }}
}}
"#,
        real_codex = cs_string_literal(&real_codex.to_string_lossy()),
        codex_home = cs_string_literal(&codex_home.to_string_lossy()),
        api_key_env = cs_string_literal(settings.cli_wrapper_api_key_env.trim()),
    )
}

fn compile_wrapper(source_path: &Path, wrapper_path: &Path) -> anyhow::Result<()> {
    let csc =
        find_csc().ok_or_else(|| anyhow::anyhow!("未找到 csc.exe，无法编译 Elves wrapper"))?;
    let output_arg = format!("/out:{}", wrapper_path.display());
    let mut command = crate::process::hidden_command(&csc);
    command
        .args(["/nologo", "/target:exe"])
        .arg(output_arg)
        .arg(source_path);
    let status = command
        .status()
        .with_context(|| format!("failed to run {}", csc.display()))?;
    if status.success() {
        Ok(())
    } else {
        anyhow::bail!("csc.exe exited with {status}")
    }
}

fn find_csc() -> Option<PathBuf> {
    if let Some(windir) = std::env::var_os("WINDIR").map(PathBuf::from) {
        for relative in [
            ["Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"],
            ["Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"],
        ] {
            let path = relative
                .iter()
                .fold(windir.clone(), |path, segment| path.join(segment));
            if path.is_file() {
                return Some(path);
            }
        }
    }
    Some(PathBuf::from("csc.exe"))
}

fn cs_string_literal(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn csharp_string_assignment(source: &str, variable: &str) -> Option<String> {
    let marker = format!("string {variable} = @\"");
    let rest = source.split_once(&marker)?.1;
    parse_csharp_verbatim_string(rest)
}

fn csharp_environment_assignment(source: &str, key: &str) -> Option<String> {
    let marker = format!("startInfo.EnvironmentVariables{key} = @\"");
    let rest = source.split_once(&marker)?.1;
    parse_csharp_verbatim_string(rest)
}

fn parse_csharp_verbatim_string(rest: &str) -> Option<String> {
    let mut value = String::new();
    let mut chars = rest.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            if chars.peek() == Some(&'"') {
                chars.next();
                value.push('"');
                continue;
            }
            return Some(value);
        }
        value.push(ch);
    }
    None
}
