use fs2::FileExt;
use std::ffi::OsStr;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub const PRODUCTION_APP_STATE_DIR: &str = ".elves";
// 用户要求（2026-12-11）：Debug 版（debug-edition）默认使用独立目录 `~/.elves-debug`，
// 与已安装正式版 `~/.elves` 完全物理隔离，同时继续允许显式 `ELVES_STATE_DIR` 覆盖。
#[cfg(not(feature = "debug-edition"))]
const APP_STATE_DIR: &str = PRODUCTION_APP_STATE_DIR;
#[cfg(feature = "debug-edition")]
const APP_STATE_DIR: &str = ".elves-debug";
pub const LEGACY_APP_STATE_DIR: &str = ".codex-session-delete";

/// 当前二进制是否为独立并存的 Debug 验收版（`elves-debug.exe`）。
pub const fn is_debug_edition() -> bool {
    cfg!(feature = "debug-edition")
}

/// 正式版固定状态目录（`~/.elves`）；供 Debug 版首次启动及 `--reset-debug-state` 只读拷贝基线快照。
pub fn production_app_state_dir() -> PathBuf {
    if let Some(home_dir) = effective_user_home_dir() {
        return home_dir.join(PRODUCTION_APP_STATE_DIR);
    }
    PathBuf::from(PRODUCTION_APP_STATE_DIR)
}
/// 安装器按需提权（含异账户 UAC）时透传原交互用户主目录，不视为隔离重定向。
pub const USER_PROFILE_ENV: &str = "ELVES_USER_PROFILE";
/// 安装器按需提权（含异账户 UAC）时透传原交互用户 LocalAppData 目录，用于旧版桌面数据迁移。
pub const USER_LOCALAPPDATA_ENV: &str = "ELVES_USER_LOCALAPPDATA";
const DESKTOP_DATA_SUBDIR: &str = "desktop";
const CLI_HOME_SUBDIR: &str = "cli";
const SETTINGS_FILE: &str = "settings.json";
const DIAGNOSTIC_LOG_FILE: &str = "elves.log";
const PROXY_LOG_FILE: &str = "proxy-requests.jsonl";
const OBSOLETE_SESSION_BACKUPS_DIR: &str = "backups";
const MIGRATIONS_DIR: &str = "migrations";
const SESSION_BACKUP_CLEANUP_MARKER: &str = "session-backups-v1.done";
const SESSION_BACKUP_CLEANUP_LOCK: &str = "session-backups-v1.lock";

fn non_empty_abs_path(value: Option<&OsStr>) -> Option<PathBuf> {
    let value = value.filter(|raw| !raw.is_empty())?;
    let path = PathBuf::from(value);
    path.is_absolute().then_some(path)
}

fn resolve_user_home_dir_with(
    user_profile_env: Option<&OsStr>,
    fallback_home: Option<PathBuf>,
) -> Option<PathBuf> {
    non_empty_abs_path(user_profile_env).or(fallback_home)
}

fn resolve_app_state_dir_with(
    explicit_state_dir_env: Option<&OsStr>,
    user_profile_env: Option<&OsStr>,
    fallback_home: Option<PathBuf>,
) -> PathBuf {
    // 显式设置 `ELVES_STATE_DIR` 时仍优先用于隔离开发与验收；仅在非空时生效。
    if let Some(directory) = explicit_state_dir_env.filter(|raw| !raw.is_empty()) {
        let directory = PathBuf::from(directory);
        assert!(directory.is_absolute(), "ELVES_STATE_DIR 必须是绝对路径");
        return directory;
    }
    // 未显式隔离时优先使用安装器提权透传的 `ELVES_USER_PROFILE`，避免异账户 UAC 误读管理员 Profile，
    // 且保持 `state_dir_redirected() == false` 以确保旧目录服务端优雅关停仍正常执行。
    if let Some(home_dir) = resolve_user_home_dir_with(user_profile_env, fallback_home) {
        return home_dir.join(APP_STATE_DIR);
    }
    PathBuf::from(APP_STATE_DIR)
}

fn resolve_legacy_desktop_candidates_with(
    user_local_app_data_env: Option<&OsStr>,
    local_app_data_env: Option<&OsStr>,
    fallback_local: Option<PathBuf>,
) -> Vec<PathBuf> {
    let local = non_empty_abs_path(user_local_app_data_env)
        .or_else(|| non_empty_abs_path(local_app_data_env))
        .or(fallback_local);
    legacy_desktop_data_candidates_from(local.as_deref())
}

fn is_state_dir_redirected_with(
    test_override: bool,
    explicit_state_dir_env: Option<&OsStr>,
) -> bool {
    test_override || explicit_state_dir_env.is_some_and(|raw| !raw.is_empty())
}

fn effective_user_home_dir() -> Option<PathBuf> {
    let user_profile = std::env::var_os(USER_PROFILE_ENV);
    resolve_user_home_dir_with(
        user_profile.as_deref(),
        directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()),
    )
}

pub fn default_app_state_dir() -> PathBuf {
    if let Some(path) = app_state_dir_for_tests() {
        return path;
    }
    // 用户要求将 Elves 共享配置、桌面端数据与 CLI 目录统一收敛到 `~/.elves` 下，
    // 不再直接读写旧版目录；旧数据仅在安装包阶段单向同步，保留旧目录不变。
    let explicit_state_dir = std::env::var_os("ELVES_STATE_DIR");
    let user_profile = std::env::var_os(USER_PROFILE_ENV);
    let fallback_home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    resolve_app_state_dir_with(
        explicit_state_dir.as_deref(),
        user_profile.as_deref(),
        fallback_home,
    )
}

/// 桌面客户端默认数据目录（`~/.elves/desktop`），存放窗口配置与 WebView2 缓存。
/// 与 `apps/elves/src-tauri/src/desktop.rs` 联动；显式设置 `ELVES_DATA_DIR` 时由客户端优先覆盖。
pub fn default_desktop_data_dir() -> PathBuf {
    default_app_state_dir().join(DESKTOP_DATA_SUBDIR)
}

/// CLI Wrapper 默认 `CODEX_HOME` 目录（`~/.elves/cli`），与 `cli_wrapper::cli_home_dir` 联动。
pub fn default_cli_home_dir() -> PathBuf {
    default_app_state_dir().join(CLI_HOME_SUBDIR)
}

/// 旧版共享状态目录（`~/.codex-session-delete`），仅用于安装包阶段识别并单向同步旧数据。
/// 提权安装时优先基于 `ELVES_USER_PROFILE` 解析原交互用户目录，防止异账户 UAC 读错管理员目录。
pub fn legacy_app_state_dir() -> Option<PathBuf> {
    effective_user_home_dir().map(|home| home.join(LEGACY_APP_STATE_DIR))
}

/// 旧版桌面客户端本地数据候选目录（`%LOCALAPPDATA%\com.elves.app`）。
pub fn legacy_desktop_data_candidates_from(local_app_data: Option<&Path>) -> Vec<PathBuf> {
    let Some(base) = local_app_data else {
        return Vec::new();
    };
    vec![base.join("com.elves.app")]
}

pub fn legacy_desktop_data_candidates() -> Vec<PathBuf> {
    let user_local = std::env::var_os(USER_LOCALAPPDATA_ENV);
    let local = std::env::var_os("LOCALAPPDATA");
    let fallback_local =
        directories::BaseDirs::new().map(|dirs| dirs.data_local_dir().to_path_buf());
    resolve_legacy_desktop_candidates_with(user_local.as_deref(), local.as_deref(), fallback_local)
}

pub fn default_settings_path() -> PathBuf {
    if let Some(path) = settings_path_for_tests() {
        return path;
    }
    default_app_state_dir().join(SETTINGS_FILE)
}

pub fn default_diagnostic_log_path() -> PathBuf {
    default_app_state_dir().join(DIAGNOSTIC_LOG_FILE)
}

pub fn default_proxy_log_path() -> PathBuf {
    if let Some(path) = proxy_log_path_for_tests() {
        return path;
    }
    proxy_log_path_in(&default_app_state_dir())
}

pub fn proxy_log_path_in(state_dir: &Path) -> PathBuf {
    state_dir.join(PROXY_LOG_FILE)
}

pub fn obsolete_session_backup_cleanup_needed() -> bool {
    obsolete_session_backup_cleanup_needed_at(&default_app_state_dir())
}

pub fn cleanup_obsolete_session_backups() -> anyhow::Result<usize> {
    cleanup_obsolete_session_backups_at(&default_app_state_dir())
}

fn obsolete_session_backup_cleanup_needed_at(app_state_dir: &std::path::Path) -> bool {
    !session_backup_cleanup_marker_path_from(app_state_dir).is_file()
}

fn cleanup_obsolete_session_backups_at(app_state_dir: &std::path::Path) -> anyhow::Result<usize> {
    let marker_path = session_backup_cleanup_marker_path_from(&app_state_dir);
    if marker_path.is_file() {
        return Ok(0);
    }
    let migrations_dir = app_state_dir.join(MIGRATIONS_DIR);
    std::fs::create_dir_all(&migrations_dir)?;
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(migrations_dir.join(SESSION_BACKUP_CLEANUP_LOCK))?;
    lock_file.lock_exclusive()?;
    if marker_path.is_file() {
        return Ok(0);
    }

    let removed =
        cleanup_obsolete_session_backup_files(&app_state_dir.join(OBSOLETE_SESSION_BACKUPS_DIR))?;
    std::fs::write(marker_path, b"completed\n")?;
    Ok(removed)
}

fn session_backup_cleanup_marker_path_from(app_state_dir: &std::path::Path) -> PathBuf {
    app_state_dir
        .join(MIGRATIONS_DIR)
        .join(SESSION_BACKUP_CLEANUP_MARKER)
}

fn cleanup_obsolete_session_backup_files(backups_dir: &std::path::Path) -> anyhow::Result<usize> {
    let mut removed = 0usize;
    let entries = match std::fs::read_dir(backups_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if obsolete_session_backup_filename(name) {
            match std::fs::remove_file(entry.path()) {
                Ok(()) => removed += 1,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    match std::fs::read_dir(backups_dir) {
        Ok(mut entries) => {
            if entries.next().is_none() {
                if let Err(error) = std::fs::remove_dir(backups_dir) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        return Err(error.into());
                    }
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(removed)
}

fn obsolete_session_backup_filename(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".json") else {
        return false;
    };
    let Some((epoch, token)) = stem.split_once('-') else {
        return false;
    };
    !epoch.is_empty()
        && epoch.bytes().all(|byte| byte.is_ascii_digit())
        && token.len() == 32
        && token.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn settings_path_for_tests() -> Option<PathBuf> {
    SETTINGS_PATH_FOR_TESTS
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|path| path.clone())
}

static SETTINGS_PATH_FOR_TESTS: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static APP_STATE_DIR_FOR_TESTS: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static PROXY_LOG_PATH_FOR_TESTS: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn app_state_dir_for_tests() -> Option<PathBuf> {
    APP_STATE_DIR_FOR_TESTS
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|path| path.clone())
}

/// 默认状态目录是否已被显式隔离改向（测试覆盖或显式 `ELVES_STATE_DIR`）。
/// 诊断日志用它区分“测试自己指定了落点”和“测试没指定、会落进用户真实目录”；
/// 安装器关停检查也据此区分隔离目录与真实用户目录。
/// 注意：安装器提权透传的 `ELVES_USER_PROFILE` / `ELVES_USER_LOCALAPPDATA` 仅标识原交互用户目录，
/// 不属于显式隔离改向，此处必须继续返回 `false`，避免升级时跳过旧目录服务端优雅关停。
pub fn state_dir_redirected() -> bool {
    let explicit_state_dir = std::env::var_os("ELVES_STATE_DIR");
    is_state_dir_redirected_with(
        app_state_dir_for_tests().is_some(),
        explicit_state_dir.as_deref(),
    )
}

/// 判断路径是否是 Cargo 编译出的测试可执行文件，供诊断日志与压缩缓存快照在测试未显式重定向状态目录时跳过写入真实用户目录。
///
/// 判定规则：文件名形如 `<名称>-<16 位十六进制哈希>`，并位于以下两种产物布局之一：
/// - 旧布局 `target/<配置>/deps/<名称>-<哈希>`（本机 Rust 1.95 仍是这种）；
/// - 新布局 `target/<配置>/build/<包名>/<哈希>/out/<名称>-<哈希>`，哈希目录与文件名中的哈希相同。2026-11-29 main 推送的
///   测试工作流用最新稳定版 Rust 1.100.1，测试程序就在这里；只认旧布局时守卫失效，测试会重新写用户真实日志。
///
/// 只看路径形态，不依赖环境变量（Cargo 运行 `cargo run` 时也会设置同样的变量，无法区分）。
pub(crate) fn is_cargo_test_executable(path: &Path) -> bool {
    let Some(hash) = path
        .file_stem()
        .and_then(|name| name.to_str())
        .and_then(|name| name.rsplit_once('-'))
        .map(|(_, hash)| hash)
        .filter(|hash| hash.len() == 16 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
    else {
        return false;
    };
    let mut directories = path.ancestors().skip(1).map(|directory| {
        directory
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
    });
    match directories.next() {
        Some("deps") => true,
        Some("out") => {
            directories.next() == Some(hash)
                && directories
                    .next()
                    .is_some_and(|package| !package.is_empty())
                && directories.next() == Some("build")
        }
        _ => false,
    }
}

fn skip_default_state_dir_for_unconfigured_test_with(
    test_executable: bool,
    state_dir_redirected: bool,
) -> bool {
    test_executable && !state_dir_redirected
}

/// 判断当前进程是否属于未显式重定向默认状态目录的 Cargo 测试可执行文件。
/// 供诊断日志与压缩缓存快照复用，避免测试在未指定落点（`set_app_state_dir_for_tests` 或 `ELVES_STATE_DIR`）时
/// 读写用户真实状态目录。
pub(crate) fn skip_default_state_dir_for_unconfigured_test() -> bool {
    static TEST_EXECUTABLE: OnceLock<bool> = OnceLock::new();
    let test_executable = *TEST_EXECUTABLE
        .get_or_init(|| std::env::current_exe().is_ok_and(|path| is_cargo_test_executable(&path)));
    skip_default_state_dir_for_unconfigured_test_with(test_executable, state_dir_redirected())
}

pub fn set_app_state_dir_for_tests(path: Option<PathBuf>) -> Option<PathBuf> {
    APP_STATE_DIR_FOR_TESTS
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|mut current| std::mem::replace(&mut *current, path))
}

pub fn set_settings_path_for_tests(path: Option<PathBuf>) -> Option<PathBuf> {
    SETTINGS_PATH_FOR_TESTS
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|mut current| std::mem::replace(&mut *current, path))
}

pub(crate) fn proxy_log_path_for_tests() -> Option<PathBuf> {
    PROXY_LOG_PATH_FOR_TESTS
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|path| path.clone())
}

pub fn set_proxy_log_path_for_tests(path: Option<PathBuf>) -> Option<PathBuf> {
    PROXY_LOG_PATH_FOR_TESTS
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|mut current| std::mem::replace(&mut *current, path))
}

/// 校验工作区或子仓库相对路径是否安全：
/// - 非空且字节长度不超过 `16 * 1024`（16 KiB）；
/// - 不含反斜杠 `\`、冒号 `:`（防止盘符、协议前缀与 NTFS ADS）或空字符 `\0`；
/// - 按 `/` 分段后，每段均非空，不为 `.`、`..` 或忽略 ASCII 大小写的 `.git`，且不以空格 `' '` 或点 `'.'` 结尾。
///
/// 注意：不拦截 `\n` 等普通控制字符，以兼容 Unix/WSL Git 仓库中的合法文件名；
/// 若调用方将路径用于 URL 或窗口参数，需额外自行拦截 `char::is_control`。
pub fn safe_relative_path(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 16 * 1024
        && !raw.contains(['\\', ':', '\0'])
        && raw.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.eq_ignore_ascii_case(".git")
                && !part.ends_with([' ', '.'])
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_settings_path_uses_app_state_directory() {
        let path = default_settings_path();

        assert!(path.ends_with(format!("{APP_STATE_DIR}/settings.json")));
    }

    #[test]
    fn default_desktop_and_cli_paths_live_under_elves_directory() {
        assert!(default_desktop_data_dir().ends_with(format!("{APP_STATE_DIR}/desktop")));
        assert!(default_cli_home_dir().ends_with(format!("{APP_STATE_DIR}/cli")));
    }

    #[test]
    fn default_diagnostic_log_path_uses_app_state_directory() {
        let path = default_diagnostic_log_path();

        assert!(path.ends_with(format!("{APP_STATE_DIR}/elves.log")));
    }

    #[test]
    fn default_proxy_log_path_uses_app_state_directory() {
        let path = default_proxy_log_path();

        assert!(path.ends_with(format!("{APP_STATE_DIR}/proxy-requests.jsonl")));
    }

    #[test]
    fn cleanup_obsolete_session_backups_runs_once_and_preserves_other_files() {
        let temp = tempfile::tempdir().unwrap();
        let app_state_dir = temp.path().join(".elves");
        let backups_dir = app_state_dir.join("backups");
        std::fs::create_dir_all(&backups_dir).unwrap();
        let obsolete = backups_dir.join("1787048785-da1547faf8834dc192a160c1072b7890.json");
        let unrelated = backups_dir.join("env-conflicts-1787048785000.json");
        std::fs::write(&obsolete, "{}").unwrap();
        std::fs::write(&unrelated, "{}").unwrap();
        std::fs::write(app_state_dir.join(SETTINGS_FILE), "{}").unwrap();
        let removed = cleanup_obsolete_session_backups_at(&app_state_dir).unwrap();

        assert_eq!(removed, 1);
        assert!(!obsolete.exists());
        assert!(unrelated.exists());
        assert!(backups_dir.exists());
        assert!(app_state_dir.join(SETTINGS_FILE).exists());
        assert!(!obsolete_session_backup_cleanup_needed_at(&app_state_dir));

        let later_backup = backups_dir.join("1787048786-11111111111111111111111111111111.json");
        std::fs::write(&later_backup, "{}").unwrap();
        assert_eq!(
            cleanup_obsolete_session_backups_at(&app_state_dir).unwrap(),
            0
        );
        assert!(
            later_backup.exists(),
            "完成标记存在后不应再次扫描和删除备份目录"
        );
    }

    #[test]
    fn cleanup_obsolete_session_backups_retries_after_failed_migration() {
        let temp = tempfile::tempdir().unwrap();
        let app_state_dir = temp.path().join(".elves");
        let backups_path = app_state_dir.join("backups");
        std::fs::create_dir_all(&app_state_dir).unwrap();
        std::fs::write(&backups_path, "not a directory").unwrap();

        assert!(cleanup_obsolete_session_backups_at(&app_state_dir).is_err());
        assert!(obsolete_session_backup_cleanup_needed_at(&app_state_dir));

        std::fs::remove_file(&backups_path).unwrap();
        std::fs::create_dir_all(&backups_path).unwrap();
        let obsolete = backups_path.join("1787048785-da1547faf8834dc192a160c1072b7890.json");
        std::fs::write(&obsolete, "{}").unwrap();

        assert_eq!(
            cleanup_obsolete_session_backups_at(&app_state_dir).unwrap(),
            1
        );
        assert!(!obsolete.exists());
        assert!(!obsolete_session_backup_cleanup_needed_at(&app_state_dir));
    }

    #[test]
    fn elevated_user_profile_env_resolves_real_user_dirs_without_marking_redirected() {
        let temp = tempfile::tempdir().unwrap();
        let real_home = temp.path().join("users").join("standard-user");
        let admin_home = temp.path().join("users").join("admin-user");
        let real_local = real_home.join("AppData").join("Local");
        let admin_local = admin_home.join("AppData").join("Local");

        // 仅透传 ELVES_USER_PROFILE / ELVES_USER_LOCALAPPDATA 时，状态目录与旧目录均归属真实用户，
        // 且不触发 state_dir_redirected，确保旧版升级仍检查原用户旧目录服务。
        assert_eq!(
            resolve_app_state_dir_with(None, Some(real_home.as_os_str()), Some(admin_home.clone())),
            real_home.join(APP_STATE_DIR)
        );
        assert!(!is_state_dir_redirected_with(false, None));
        assert!(!is_state_dir_redirected_with(false, Some(OsStr::new(""))));

        assert_eq!(
            resolve_user_home_dir_with(Some(real_home.as_os_str()), Some(admin_home.clone())),
            Some(real_home.clone())
        );
        assert_eq!(
            resolve_legacy_desktop_candidates_with(
                Some(real_local.as_os_str()),
                Some(admin_local.as_os_str()),
                Some(admin_local.clone()),
            ),
            vec![real_local.join("com.elves.app")]
        );

        // 相对路径或空串不可覆盖默认主目录。
        assert_eq!(
            resolve_app_state_dir_with(
                Some(OsStr::new("")),
                Some(OsStr::new("relative-profile")),
                Some(admin_home.clone())
            ),
            admin_home.join(APP_STATE_DIR)
        );

        // 显式设置 ELVES_STATE_DIR 时优先使用隔离目录并标记为 redirected。
        let isolated = temp.path().join("isolated-state");
        assert_eq!(
            resolve_app_state_dir_with(
                Some(isolated.as_os_str()),
                Some(real_home.as_os_str()),
                Some(admin_home)
            ),
            isolated
        );
        assert!(is_state_dir_redirected_with(
            false,
            Some(isolated.as_os_str())
        ));
        assert!(is_state_dir_redirected_with(true, None));
    }

    #[test]
    fn is_cargo_test_executable_matches_legacy_and_modern_layouts_only() {
        let build = |directory: &[&str], file: &str| -> PathBuf {
            directory
                .iter()
                .fold(PathBuf::from("target"), |path, part| path.join(part))
                .join(file)
        };
        for (path, expected) in [
            // 旧 deps/ 布局（16 位小写/大写 hex、带扩展名与无扩展名、名称含多个连字符）
            (
                build(&["debug", "deps"], "elves_core-5de0ffce51a6dcf8.exe"),
                true,
            ),
            (
                build(&["release", "deps"], "protocol_proxy-0123456789ABCDEF"),
                true,
            ),
            (
                build(&["debug", "deps"], "compaction-cache-0123456789abcdef.exe"),
                true,
            ),
            // 新 build/<pkg>/<hash>/out/ 布局
            (
                build(
                    &["debug", "build", "elves-core", "245b699619d6b9ff", "out"],
                    "elves_core-245b699619d6b9ff.exe",
                ),
                true,
            ),
            (
                build(
                    &[
                        "release",
                        "build",
                        "elves-harness",
                        "0123456789abcdef",
                        "out",
                    ],
                    "elves_harness-0123456789abcdef",
                ),
                true,
            ),
            // 15 位 / 17 位 hex、非法字符、无哈希后缀
            (
                build(&["debug", "deps"], "elves_core-5de0ffce51a6dcf.exe"),
                false,
            ),
            (
                build(&["debug", "deps"], "elves_core-5de0ffce51a6dcf89.exe"),
                false,
            ),
            (
                build(&["debug", "deps"], "elves_core-5de0ffce51a6dcfg.exe"),
                false,
            ),
            (build(&["debug", "deps"], "elves_core.exe"), false),
            (
                build(
                    &["debug", "build", "elves-core", "245b699619d6b9ff", "out"],
                    "helper-tool.exe",
                ),
                false,
            ),
            // 哈希目录不匹配或缺少 build 上级目录
            (
                build(
                    &["debug", "build", "elves-core", "0123456789abcdef", "out"],
                    "elves_core-245b699619d6b9ff.exe",
                ),
                false,
            ),
            (
                build(
                    &["debug", "elves-core", "245b699619d6b9ff", "out"],
                    "elves_core-245b699619d6b9ff.exe",
                ),
                false,
            ),
            // 空 package 名（缺少包目录或包目录段为根/空路径）
            (
                PathBuf::from(
                    "target/debug/build//245b699619d6b9ff/out/elves_core-245b699619d6b9ff.exe",
                ),
                false,
            ),
            (
                build(
                    &["debug", "build", "245b699619d6b9ff", "out"],
                    "elves_core-245b699619d6b9ff.exe",
                ),
                false,
            ),
            (
                PathBuf::from("245b699619d6b9ff/out/elves_core-245b699619d6b9ff.exe"),
                false,
            ),
            (
                PathBuf::from("/245b699619d6b9ff/out/elves_core-245b699619d6b9ff.exe"),
                false,
            ),
            // 普通二进制路径
            (build(&["release"], "elves.exe"), false),
            (build(&["debug"], "elves_core-5de0ffce51a6dcf8.exe"), false),
            (Path::new("Elves").join("elves-0123456789abcdef.exe"), false),
        ] {
            assert_eq!(
                is_cargo_test_executable(&path),
                expected,
                "{}",
                path.display()
            );
        }

        let current = std::env::current_exe().expect("current test executable");
        assert!(is_cargo_test_executable(&current), "{}", current.display());
    }

    #[test]
    fn skip_default_state_dir_for_unconfigured_test_guards_unredirected_tests_only() {
        let isolated = OsStr::new("/tmp/elves-isolated-state");
        for (test_executable, test_override, explicit_env, expected) in [
            (true, false, None, true),
            (true, false, Some(OsStr::new("")), true),
            (true, true, None, false),
            (true, false, Some(isolated), false),
            (true, true, Some(isolated), false),
            (false, false, None, false),
            (false, false, Some(OsStr::new("")), false),
            (false, true, None, false),
            (false, false, Some(isolated), false),
        ] {
            let redirected = is_state_dir_redirected_with(test_override, explicit_env);
            assert_eq!(
                skip_default_state_dir_for_unconfigured_test_with(test_executable, redirected),
                expected,
                "test_executable={test_executable}, test_override={test_override}, explicit_env={explicit_env:?}"
            );
        }

        // 当前进程是 cargo test 可执行文件，结果必须严格与 !state_dir_redirected() 一致。
        assert_eq!(
            skip_default_state_dir_for_unconfigured_test(),
            !state_dir_redirected()
        );
    }

    #[test]
    fn safe_relative_path_validates_segments_boundaries_and_windows_suffixes() {
        // 合法相对路径：常规路径、点文件、内部空格/点、中文、Unix/WSL 文件名中的换行符
        for valid in [
            "README.md",
            "src/main.rs",
            "backend/nested",
            ".gitignore",
            ".github/workflows/ci.yml",
            ".gitmodules",
            ".gitattributes",
            "v1.2.3/a b.txt",
            "目录/说明 & #.md",
            "目录/a b\n[1].txt",
        ] {
            assert!(safe_relative_path(valid), "expected valid: {valid:?}");
        }

        // 长度边界：恰好 16 * 1024 字节放行，超出 1 字节拒绝
        let exact_limit = "a".repeat(16 * 1024);
        let over_limit = "a".repeat(16 * 1024 + 1);
        assert!(safe_relative_path(&exact_limit));
        assert!(!safe_relative_path(&over_limit));

        // 空串、绝对路径、反斜杠、空段、. / ..、.git 大小写、尾部空格/尾部点、NUL、冒号/盘符
        for invalid in [
            "",
            "/",
            "/etc/passwd",
            "a/b/",
            "a//b",
            "//server/share",
            r"a\b",
            r"\a",
            r"\\server\share",
            "C:/secret",
            "a:b",
            "file:///etc/passwd",
            "foo.txt:stream",
            "\0",
            "a\0b",
            ".",
            "..",
            "./a",
            "a/./b",
            "a/.",
            "../secret",
            "a/../b",
            "a/..",
            ".git",
            ".git/config",
            "a/.git/index",
            "a/.GIT/index",
            "a/.Git/HEAD",
            "a/.gIt",
            "a./b",
            "a/b.",
            "a /b",
            "a/b ",
            ".git./config",
            ".git /config",
            "...",
            " ",
        ] {
            assert!(
                !safe_relative_path(invalid),
                "expected invalid: {invalid:?}"
            );
        }
    }
}
