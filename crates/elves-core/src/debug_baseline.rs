//! Elves Debug 独立并存版（`elves-debug.exe`）的状态基线初始化与一键重同步。
//!
//! 用户要求（2026-12-11）：
//! - Debug 版默认使用独立状态目录 `~/.elves-debug` 与独立端口（`46223` / `46222`），
//!   可与已安装正式版 `elves.exe`（`~/.elves`、`45223` / `45222`）同屏并存；
//! - 首次启动自动从正式版 `~/.elves` 只读拷贝项目列表与配置基线（`settings.json` 与 `harness.db` 快照），
//!   并自动改写端口为 `46223` / `46222`、关闭 `localProxyStartupEnabled`（复用正式版 `45221` 代理而不抢占守护）
//!   及关闭 `remoteAccess.enabled`，同时清空副本中的排队消息与在途回执表，绝不写坏正式版 `~/.elves`；
//! - 支持 `elves-debug.exe --reset-debug-state` 随时从正式版 `~/.elves` 重新同步一份干净基线。
//!
//! 用户要求（2026-12-17）：
//! - Debug 版用于与基线安装版实机对比，单向只读同步影响界面展示的状态；
//!   凭据、设备、远程访问、日志与锁文件一律不拷。

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, bail};
use fs2::FileExt;
use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const DEBUG_DESKTOP_PORT: u16 = 46223;
pub const DEBUG_REMOTE_PORT: u16 = 46222;

const BASELINE_MARKER_FILE: &str = ".debug-baseline-v1.json";
const BASELINE_LOCK_FILE: &str = ".debug-baseline.lock";
const SETTINGS_FILE: &str = "settings.json";
const HARNESS_DB_FILE: &str = "harness.db";
const HARNESS_DB_SEED_TMP: &str = "harness.db.seed.tmp";
const SESSION_STORE_DB_FILE: &str = "session-store.db";
const SESSION_STORE_DB_SEED_TMP: &str = "session-store.db.seed.tmp";
const HARNESS_SERVICE_LOCK: &str = "harness-service.lock";
const HARNESS_STORAGE_LOCK: &str = "harness-storage.lock";
const HARNESS_STORAGE_FORMAT_MARKER: &str = "harness-storage-format.json";
const DEBUG_GUI_LOCK_FILE: &str = "elves-gui.lock";
const DESKTOP_INPUT_FILES_DIR: &str = "desktop-input-files";
const CLAUDE_PUBLIC_MODEL_PRICES_FILE: &str = "claude-public-model-prices.json";
const WSL_ENVIRONMENTS_CACHE_FILE: &str = "wsl-environments-cache.json";
const CODEX_TIMING_DB_PREFIX: &str = "codex-request-timings-v3-";
const CODEX_TIMING_DB_SUFFIX: &str = ".sqlite";
const HARNESS_DB_APPLICATION_ID: i64 = 0x454c5653;
const HARNESS_DB_FORMAT_VERSION: i64 = 1;

/// Debug 副本中必须清空的运行态表，避免重放正式版正在排队发送的消息或未完成操作回执。
const SANITIZE_RUNTIME_TABLES: &[&str] =
    &["message_queues", "operation_receipts", "operation_records"];

// 用户要求（2026-12-17）：Debug 版用于与基线安装版实机对比，单向只读同步影响界面展示的状态；凭据、设备、远程访问、日志与锁文件一律不拷。

/// 单向只读同步的普通状态文件白名单（不含经脱敏处理的 `settings.json`、`harness.db` 与动态 SQLite 计时库）。
/// 每项均已确认新代码显示路径会读取且不含令牌、授权、设备标识或密钥：
/// - `claude-public-model-prices.json`：`crates/elves-harness/src/public_prices.rs:33,235`（公开模型单价表，保证会话费用口径一致）
/// - `wsl-environments-cache.json`：`crates/elves-harness/src/preferences.rs:38,687,1127`（WSL 发行版只读建档缓存，保证冷启实例列表一致且不唤醒停止态 WSL）
const SYNC_PLAIN_FILES: &[&str] = &[CLAUDE_PUBLIC_MODEL_PRICES_FILE, WSL_ENVIRONMENTS_CACHE_FILE];

/// 单向只读同步的状态目录白名单（目录内只拷普通非链接文件，先拷到临时目录再改名）。
/// 每项均已确认新代码显示路径会读取且不含令牌、授权、设备标识或密钥：
/// - `claude-session-turns`：`crates/elves-harness/src/claude_store.rs:29,296,345`、`turn_list.rs:89`、`crates/elves-session-store/src/legacy_import.rs:1-5`
/// - `antigravity-session-turns`：`crates/elves-harness/src/antigravity/mod.rs:60,1003,1260`、`turn_list.rs:89`、`storage_upgrade.rs:372`
/// - `codex-session-fees`：`crates/elves-harness/src/session_metrics/fee_history.rs:476,498`
/// - `antigravity-metrics`：`crates/elves-harness/src/antigravity/transcript_metrics.rs:603,675`
/// - `desktop-input-files`：`crates/elves-harness/src/input_files.rs:27,349,433,539,673,773`、`lib.rs:613`、`http_api.rs:2449`
const SYNC_PLAIN_DIRS: &[&str] = &[
    "claude-session-turns",
    "antigravity-session-turns",
    "codex-session-fees",
    "antigravity-metrics",
    DESKTOP_INPUT_FILES_DIR,
];

/// 凭据、设备、远程访问、服务端点、锁、日志、运行时目录及非显示状态：一律不拷（精确条目名清单）。
/// 经核实排除的候选说明：
/// - `mcp-registry.json`：`crates/elves-harness/src/mcp/registry.rs:3-4` 与实测均含 `env`、`headers` 及 URL 查询参数等敏感凭据，一律不拷（按 D3 处理）；
/// - `claude-workspaces` / `antigravity-workspaces`：仅新建无项目会话用作默认 `cwd`，历史显示不读；
/// - `login-signals` / `onboarding-signals`：终端登录/引导临时脚本与信号（可能含登录邮箱），显示不读；
/// - `remote-client-diagnostics`：远程客户端诊断日志目录。
const NEVER_COPY_EXACT_NAMES: &[&str] = &[
    // 远程访问与设备
    "remote-access-frp",
    "harness-desktop-device.json",
    // 服务端点
    "harness-service.json",
    "local-proxy-service.json",
    // 代理缓存与诊断日志
    "local-proxy-session-cache.json",
    "remote-client-diagnostics",
    // 运行时、桌面壳与迁移目录
    "desktop",
    "isolated-runtime",
    "tool-runtime",
    "tools",
    "migrations",
    "codex-app-server",
    "__pycache__",
    // 经核实含凭据或非界面显示状态
    "mcp-registry.json",
    "claude-workspaces",
    "antigravity-workspaces",
    "login-signals",
    "onboarding-signals",
    // 受管钩子与本机 Junction 宿主环境映射台账：与正式版物理隔离，防止 Debug 重置或卸载误伤正式版实例配置
    "managed-hooks.json",
    "antigravity-junction-skills.json",
    // 已删除功能
    "harness-scheduled-messages.json",
];

/// 远程访问、代理请求追踪等前缀黑名单：一律不拷。
const NEVER_COPY_PREFIXES: &[&str] = &["remote-access-", "proxy-requests"];

/// 执行 `--reset-debug-state` 时需先清理的 Debug 状态文件（均位于 `~/.elves-debug` 内）。
/// 刻意保留 `desktop/settings.json`（仅存窗口坐标/大小），避免重同步基线时打乱用户的正式版/Debug 分屏位置。
const RESET_TARGET_FILES: &[&str] = &[
    BASELINE_MARKER_FILE,
    SETTINGS_FILE,
    HARNESS_DB_FILE,
    "harness.db-wal",
    "harness.db-shm",
    HARNESS_DB_SEED_TMP,
    HARNESS_STORAGE_FORMAT_MARKER,
    "harness-desktop-device.json",
    "harness-service.json",
    "devtools-endpoint.json",
    SESSION_STORE_DB_FILE,
    "session-store.db-wal",
    "session-store.db-shm",
    SESSION_STORE_DB_SEED_TMP,
    "migrations/harness-storage-v1.done.json",
    CLAUDE_PUBLIC_MODEL_PRICES_FILE,
    WSL_ENVIRONMENTS_CACHE_FILE,
];

/// 执行 `--reset-debug-state` 时需先清理的 Debug 状态目录清单（与 `SYNC_PLAIN_DIRS` 同步维护）。
const RESET_TARGET_DIRS: &[&str] = SYNC_PLAIN_DIRS;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DebugBaselineReport {
    pub skipped_reason: Option<String>,
    pub copied_settings: bool,
    pub copied_harness_db: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub synced_entries: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaselineMarker {
    synced_at_ms: u64,
    source_dir: String,
    copied_settings: bool,
    copied_harness_db: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    synced_entries: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

fn same_directory(left: &Path, right: &Path) -> bool {
    let left_resolved = fs::canonicalize(left).unwrap_or_else(|_| left.to_path_buf());
    let right_resolved = fs::canonicalize(right).unwrap_or_else(|_| right.to_path_buf());
    crate::normalize_path_key(&left_resolved.to_string_lossy())
        == crate::normalize_path_key(&right_resolved.to_string_lossy())
}

fn ensure_not_locked(path: &Path, busy_message: &str) -> anyhow::Result<()> {
    if !path.is_file() {
        return Ok(());
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .with_context(|| format!("无法核对 Debug 运行锁：{}", path.display()))?;
    if file.try_lock_exclusive().is_err() {
        bail!("{busy_message}");
    }
    let _ = file.unlock();
    Ok(())
}

fn is_regular_non_link_file(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    meta.is_file() && !crate::is_link_metadata(&meta)
}

fn is_regular_non_link_dir(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    meta.is_dir() && !crate::is_link_metadata(&meta)
}

fn is_never_copy_entry(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if NEVER_COPY_EXACT_NAMES
        .iter()
        .any(|exact| lower == exact.to_ascii_lowercase())
    {
        return true;
    }
    if NEVER_COPY_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
    {
        return true;
    }
    // 服务端点：`devtools-*.json`
    if lower.starts_with("devtools-") && lower.ends_with(".json") {
        return true;
    }
    // 锁与内嵌脚本：`*.lock`、`*.py`
    if lower.ends_with(".lock") || lower.ends_with(".py") {
        return true;
    }
    // 日志与轮转日志：`*.log*`
    if lower.contains(".log") {
        return true;
    }
    false
}

fn is_codex_request_timing_db_name(name: &str) -> bool {
    let Some(scope) = name
        .strip_prefix(CODEX_TIMING_DB_PREFIX)
        .and_then(|rest| rest.strip_suffix(CODEX_TIMING_DB_SUFFIX))
    else {
        return false;
    };
    crate::is_hex_len(scope, 64, true) && !is_never_copy_entry(name)
}

fn is_codex_request_timing_artifact_name(name: &str) -> bool {
    if is_codex_request_timing_db_name(name) {
        return true;
    }
    for suffix in ["-wal", "-shm", ".seed.tmp"] {
        if let Some(base) = name.strip_suffix(suffix)
            && is_codex_request_timing_db_name(base)
        {
            return true;
        }
    }
    false
}

fn remove_path_without_following_links(path: &Path) -> std::io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if crate::is_link_metadata(&meta) {
        // 仅移除符号链接或目录联接点本身，绝不跟随并删除外部目标内容。
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(first_err) => match fs::remove_dir(path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(_) => Err(first_err),
            },
        }
    } else if meta.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

fn sqlite_sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = OsString::from(db_path.as_os_str());
    os.push(suffix);
    PathBuf::from(os)
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = remove_path_without_following_links(&self.path);
        }
    }
}

struct TempDirGuard {
    path: PathBuf,
    armed: bool,
}

impl TempDirGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = remove_path_without_following_links(&self.path);
        }
    }
}

/// 由 Debug 桌面客户端进程在生命周期内独占持有的运行锁；
/// 供 `--reset-debug-state` 在停服前先核对 GUI 是否仍在运行，避免把活跃窗口的后台停掉并删库。
pub fn acquire_debug_gui_lock(state_dir: &Path) -> anyhow::Result<std::fs::File> {
    fs::create_dir_all(state_dir)
        .with_context(|| format!("无法创建 Debug 状态目录：{}", state_dir.display()))?;
    let path = state_dir.join(DEBUG_GUI_LOCK_FILE);
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .with_context(|| format!("无法打开 Debug GUI 运行锁：{}", path.display()))?;
    file.try_lock_exclusive()
        .with_context(|| format!("Debug GUI 运行锁已被占用：{}", path.display()))?;
    Ok(file)
}

/// 核对指定状态目录对应的 Debug 桌面窗口未处于运行态；应在请求后台停服前调用。
pub fn ensure_debug_client_not_running(target_dir: &Path) -> anyhow::Result<()> {
    ensure_not_locked(
        &target_dir.join(DEBUG_GUI_LOCK_FILE),
        "Elves Debug 客户端窗口仍在运行，请先从托盘完全退出 Elves Debug 后再执行重置",
    )
}

/// 读取当前 Debug 状态目录关联的正式版只读基线来源目录（例如 `~/.elves`）。
/// 仅当 `.debug-baseline-v1.json` 为普通非链接文件且 `sourceDir` 为与当前目录不同的非链接绝对目录时返回，
/// 供 Debug 并存版只读核验正式版历史会话内嵌的 `desktop-input-files` 附件展示，绝不用于写入正式目录。
pub fn read_baseline_source_dir(state_dir: &Path) -> Option<PathBuf> {
    let marker_path = state_dir.join(BASELINE_MARKER_FILE);
    if !is_regular_non_link_file(&marker_path) {
        return None;
    }
    let meta = fs::symlink_metadata(&marker_path).ok()?;
    if meta.len() == 0 || meta.len() > 64 * 1024 {
        return None;
    }
    let bytes = fs::read(&marker_path).ok()?;
    let marker: BaselineMarker = serde_json::from_slice(&bytes).ok()?;
    let source_dir = PathBuf::from(marker.source_dir.trim());
    if !source_dir.is_absolute() || same_directory(&source_dir, state_dir) {
        return None;
    }
    let source_meta = crate::read_non_link_metadata(&source_dir, false).ok()?;
    source_meta.is_dir().then_some(source_dir)
}

/// 仅在 `debug-edition` 默认状态目录（未显式设 `ELVES_STATE_DIR`）首次启动时，
/// 自动从正式版 `~/.elves` 只读同步一份项目与配置基线到 `~/.elves-debug`。
pub fn ensure_debug_baseline_if_needed() -> anyhow::Result<DebugBaselineReport> {
    if !crate::paths::is_debug_edition() || crate::paths::state_dir_redirected() {
        return Ok(DebugBaselineReport {
            skipped_reason: Some("not_default_debug_dir".into()),
            ..Default::default()
        });
    }
    let source_dir = crate::paths::production_app_state_dir();
    let target_dir = crate::paths::default_app_state_dir();
    seed_debug_baseline(&source_dir, &target_dir, false)
}

/// 供 `elves-debug.exe --reset-debug-state` 调用：清空当前 Debug 状态副本并从正式版 `~/.elves` 重新同步。
/// 调用前应已请求 Debug 后台优雅关停；若仍有运行锁或目标与正式目录重合，立即拒绝执行。
pub fn reset_debug_baseline(
    source_dir: &Path,
    target_dir: &Path,
) -> anyhow::Result<DebugBaselineReport> {
    if same_directory(source_dir, target_dir) {
        bail!("Debug 状态目录不能与正式目录（.elves）相同，已拒绝重置");
    }
    if target_dir.exists() {
        ensure_debug_client_not_running(target_dir)?;
        ensure_not_locked(
            &target_dir.join(HARNESS_SERVICE_LOCK),
            "Elves Debug 后台仍在运行，请先退出 Elves Debug 后再执行重置",
        )?;
        ensure_not_locked(
            &target_dir.join(HARNESS_STORAGE_LOCK),
            "Elves Debug 数据库仍被占用，请先退出 Elves Debug 后再执行重置",
        )?;
        clean_reset_targets(target_dir)?;
    }
    seed_debug_baseline(source_dir, target_dir, true)
}

fn clean_reset_targets(target_dir: &Path) -> anyhow::Result<()> {
    for relative in RESET_TARGET_FILES {
        let candidate = target_dir.join(relative);
        remove_path_without_following_links(&candidate)
            .with_context(|| format!("重置 Debug 状态前清理文件失败：{}", candidate.display()))?;
    }
    for file_name in SYNC_PLAIN_FILES {
        let tmp = target_dir.join(format!(".{file_name}.seed.tmp"));
        remove_path_without_following_links(&tmp)
            .with_context(|| format!("重置 Debug 状态前清理临时文件失败：{}", tmp.display()))?;
    }
    for dir_name in RESET_TARGET_DIRS {
        for candidate in [
            target_dir.join(dir_name),
            target_dir.join(format!(".{dir_name}.seed.tmp")),
            target_dir.join(format!(".{dir_name}.old.tmp")),
        ] {
            remove_path_without_following_links(&candidate).with_context(|| {
                format!("重置 Debug 状态前清理目录失败：{}", candidate.display())
            })?;
        }
    }
    // 动态命名的 Codex 请求计时库及其 WAL/SHM/临时快照一并清理，防止切换或重置后残留旧空库。
    let entries = fs::read_dir(target_dir)
        .with_context(|| format!("重置 Debug 状态前扫描目录失败：{}", target_dir.display()))?;
    for entry in entries {
        let entry = entry.with_context(|| {
            format!("重置 Debug 状态前读取目录项失败：{}", target_dir.display())
        })?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if is_codex_request_timing_artifact_name(name_str) {
            let candidate = entry.path();
            remove_path_without_following_links(&candidate).with_context(|| {
                format!("重置 Debug 状态前清理计时库失败：{}", candidate.display())
            })?;
        }
    }
    Ok(())
}

/// 从 `source_dir`（只读）向 `target_dir` 写入隔离后的 Debug 基线。
pub fn seed_debug_baseline(
    source_dir: &Path,
    target_dir: &Path,
    force: bool,
) -> anyhow::Result<DebugBaselineReport> {
    if same_directory(source_dir, target_dir) {
        bail!("Debug 状态目录不能与正式目录相同，已中止基线同步");
    }
    fs::create_dir_all(target_dir)
        .with_context(|| format!("无法创建 Debug 状态目录：{}", target_dir.display()))?;

    let lock_path = target_dir.join(BASELINE_LOCK_FILE);
    let lock_file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
        .with_context(|| format!("无法打开 Debug 基线同步锁：{}", lock_path.display()))?;
    lock_file
        .lock_exclusive()
        .with_context(|| format!("无法获取 Debug 基线同步锁：{}", lock_path.display()))?;

    let marker_path = target_dir.join(BASELINE_MARKER_FILE);
    if !force
        && (marker_path.is_file()
            || target_dir.join(SETTINGS_FILE).is_file()
            || target_dir.join(HARNESS_DB_FILE).is_file()
            || target_dir.join(HARNESS_STORAGE_FORMAT_MARKER).is_file())
    {
        return Ok(DebugBaselineReport {
            skipped_reason: Some("already_initialized".into()),
            ..Default::default()
        });
    }

    let mut report = DebugBaselineReport::default();

    if source_dir.is_dir() {
        let src_settings = source_dir.join(SETTINGS_FILE);
        if is_regular_non_link_file(&src_settings) {
            match copy_and_sanitize_settings(&src_settings, &target_dir.join(SETTINGS_FILE)) {
                Ok(()) => report.copied_settings = true,
                Err(error) => report.warnings.push(format!(
                    "同步 settings.json 失败，已改用 Debug 默认配置：{error:#}"
                )),
            }
        }

        let upgrade_pending = source_dir.join("migrations/harness-storage-upgrade.pending.json");
        let src_db = source_dir.join(HARNESS_DB_FILE);
        if is_regular_non_link_file(&src_db) {
            if upgrade_pending.exists() {
                report.warnings.push(
                    "检测到正式版正在执行存储升级，已跳过 harness.db 快照并改用空白数据库".into(),
                );
            } else {
                match snapshot_and_sanitize_harness_db(&src_db, target_dir) {
                    Ok(()) => report.copied_harness_db = true,
                    Err(error) => report.warnings.push(format!(
                        "同步 harness.db 快照失败，已改用空白数据库：{error:#}"
                    )),
                }
            }
        }

        // 自 ARCH-R02 阶段 C 起，新会话及侧边会话轮次正文已停写旧 JSON 目录并全部落盘于 session-store.db；
        // 在非存储升级期间复用 SQLite 只读 VACUUM INTO 导出一致性快照，绝不写入或锁住正式库。
        let src_session_store = source_dir.join(SESSION_STORE_DB_FILE);
        if is_regular_non_link_file(&src_session_store) {
            if upgrade_pending.exists() {
                report
                    .warnings
                    .push("检测到正式版正在执行存储升级，已跳过 session-store.db 快照".into());
            } else {
                match snapshot_readonly_sqlite(
                    &src_session_store,
                    target_dir,
                    SESSION_STORE_DB_FILE,
                ) {
                    Ok(()) => report.synced_entries.push(SESSION_STORE_DB_FILE.to_owned()),
                    Err(error) => report.warnings.push(format!(
                        "同步 {SESSION_STORE_DB_FILE} 快照失败，已跳过：{error:#}"
                    )),
                }
            }
        }

        sync_plain_files(source_dir, target_dir, &mut report);
        sync_codex_request_timing_dbs(source_dir, target_dir, &mut report);
        sync_plain_dirs(source_dir, target_dir, &mut report);
    } else {
        report.skipped_reason = Some("source_missing".into());
    }

    let marker = BaselineMarker {
        synced_at_ms: crate::now_ms(),
        source_dir: source_dir.display().to_string(),
        copied_settings: report.copied_settings,
        copied_harness_db: report.copied_harness_db,
        synced_entries: report.synced_entries.clone(),
        warnings: report.warnings.clone(),
    };
    let bytes = serde_json::to_vec_pretty(&marker)?;
    crate::settings::atomic_write(&marker_path, &bytes)?;

    Ok(report)
}

fn sync_plain_files(source_dir: &Path, target_dir: &Path, report: &mut DebugBaselineReport) {
    for &file_name in SYNC_PLAIN_FILES {
        if is_never_copy_entry(file_name) {
            continue;
        }
        let src_path = source_dir.join(file_name);
        let Ok(meta) = fs::symlink_metadata(&src_path) else {
            continue;
        };
        if !meta.is_file() || crate::is_link_metadata(&meta) {
            report
                .warnings
                .push(format!("已跳过非常规文件或链接：{file_name}"));
            continue;
        }
        match copy_regular_file_atomic(&src_path, &target_dir.join(file_name), file_name) {
            Ok(()) => report.synced_entries.push(file_name.to_owned()),
            Err(error) => report
                .warnings
                .push(format!("同步 {file_name} 失败，已跳过：{error:#}")),
        }
    }
}

fn sync_codex_request_timing_dbs(
    source_dir: &Path,
    target_dir: &Path,
    report: &mut DebugBaselineReport,
) {
    let entries = match fs::read_dir(source_dir) {
        Ok(entries) => entries,
        Err(error) => {
            report.warnings.push(format!(
                "扫描正式目录 Codex 请求计时库失败，已跳过：{error}"
            ));
            return;
        }
    };
    let mut matched = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if is_codex_request_timing_db_name(name_str) {
            matched.push(name_str.to_owned());
        }
    }
    matched.sort();
    for file_name in matched {
        let src_path = source_dir.join(&file_name);
        if !is_regular_non_link_file(&src_path) {
            report
                .warnings
                .push(format!("已跳过非常规计时库文件或链接：{file_name}"));
            continue;
        }
        match snapshot_readonly_sqlite(&src_path, target_dir, &file_name) {
            Ok(()) => report.synced_entries.push(file_name),
            Err(error) => report
                .warnings
                .push(format!("同步 {file_name} 快照失败，已跳过：{error:#}")),
        }
    }
}

fn sync_plain_dirs(source_dir: &Path, target_dir: &Path, report: &mut DebugBaselineReport) {
    for &dir_name in SYNC_PLAIN_DIRS {
        if is_never_copy_entry(dir_name) {
            continue;
        }
        let src_dir = source_dir.join(dir_name);
        let Ok(meta) = fs::symlink_metadata(&src_dir) else {
            continue;
        };
        if !meta.is_dir() || crate::is_link_metadata(&meta) {
            report
                .warnings
                .push(format!("已跳过非常规目录或链接：{dir_name}"));
            continue;
        }
        let preserve_all_filenames = dir_name == DESKTOP_INPUT_FILES_DIR;
        match copy_directory_atomic(&src_dir, target_dir, dir_name, preserve_all_filenames) {
            Ok(()) => report.synced_entries.push(format!("{dir_name}/")),
            Err(error) => report
                .warnings
                .push(format!("同步目录 {dir_name}/ 失败，已跳过：{error:#}")),
        }
    }
}

fn copy_regular_file_atomic(
    source_path: &Path,
    target_path: &Path,
    file_name: &str,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        is_regular_non_link_file(source_path),
        "源文件不是普通非链接文件：{}",
        source_path.display()
    );
    let target_dir = target_path.parent().context("目标文件路径缺少父目录")?;
    let tmp_path = target_dir.join(format!(".{file_name}.seed.tmp"));
    let _ = remove_path_without_following_links(&tmp_path);
    let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

    fs::copy(source_path, &tmp_path).with_context(|| {
        format!(
            "只读复制文件到临时路径失败（{} -> {}）",
            source_path.display(),
            tmp_path.display()
        )
    })?;
    let _ = remove_path_without_following_links(target_path);
    fs::rename(&tmp_path, target_path).with_context(|| {
        format!(
            "提交 Debug 状态文件失败（{} -> {}）",
            tmp_path.display(),
            target_path.display()
        )
    })?;
    tmp_guard.disarm();
    Ok(())
}

fn copy_directory_atomic(
    source_subdir: &Path,
    target_dir: &Path,
    dir_name: &str,
    preserve_all_filenames: bool,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        is_regular_non_link_dir(source_subdir),
        "源目录不是普通非链接目录：{}",
        source_subdir.display()
    );
    let tmp_dir = target_dir.join(format!(".{dir_name}.seed.tmp"));
    let old_dir = target_dir.join(format!(".{dir_name}.old.tmp"));
    let _ = remove_path_without_following_links(&tmp_dir);
    let _ = remove_path_without_following_links(&old_dir);

    fs::create_dir_all(&tmp_dir)
        .with_context(|| format!("无法创建 Debug 同步临时目录：{}", tmp_dir.display()))?;
    let mut tmp_guard = TempDirGuard::new(tmp_dir.clone());

    copy_dir_entries_readonly(source_subdir, &tmp_dir, preserve_all_filenames)?;

    let final_dir = target_dir.join(dir_name);
    let mut moved_old = false;
    match fs::symlink_metadata(&final_dir) {
        Ok(meta) if meta.is_dir() && !crate::is_link_metadata(&meta) => {
            fs::rename(&final_dir, &old_dir).with_context(|| {
                format!(
                    "移走旧 Debug 状态目录失败（{} -> {}）",
                    final_dir.display(),
                    old_dir.display()
                )
            })?;
            moved_old = true;
        }
        Ok(_) => {
            remove_path_without_following_links(&final_dir)
                .with_context(|| format!("清理冲突目标路径失败：{}", final_dir.display()))?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(error)
                .with_context(|| format!("检查目标目录状态失败：{}", final_dir.display()));
        }
    }

    if let Err(error) = fs::rename(&tmp_dir, &final_dir) {
        if moved_old {
            let _ = fs::rename(&old_dir, &final_dir);
        }
        return Err(error).with_context(|| {
            format!(
                "提交 Debug 状态目录失败（{} -> {}）",
                tmp_dir.display(),
                final_dir.display()
            )
        });
    }
    tmp_guard.disarm();
    if moved_old {
        let _ = remove_path_without_following_links(&old_dir);
    }
    Ok(())
}

fn copy_dir_entries_readonly(
    src_dir: &Path,
    dst_dir: &Path,
    preserve_all_filenames: bool,
) -> anyhow::Result<()> {
    let entries = fs::read_dir(src_dir)
        .with_context(|| format!("只读扫描源目录失败：{}", src_dir.display()))?;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("读取源目录项失败：{}", src_dir.display()));
            }
        };
        let src_path = entry.path();
        let meta = match fs::symlink_metadata(&src_path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("读取源条目元数据失败：{}", src_path.display()));
            }
        };
        if crate::is_link_metadata(&meta) {
            // 严格跳过符号链接与目录联接点，防止越界读取或递归死循环。
            continue;
        }
        let file_name = entry.file_name();
        let name_lossy = file_name.to_string_lossy();
        if meta.is_dir() {
            // `desktop-input-files` 内正在上传的 `.upload-*` 临时目录属于在途运行态，不拷贝。
            if preserve_all_filenames && name_lossy.starts_with(".upload-") {
                continue;
            }
            let child_dst = dst_dir.join(&file_name);
            fs::create_dir_all(&child_dst)
                .with_context(|| format!("创建同步子目录失败：{}", child_dst.display()))?;
            copy_dir_entries_readonly(&src_path, &child_dst, preserve_all_filenames)?;
            continue;
        }
        if !is_regular_non_link_file(&src_path) {
            continue;
        }
        // 非附件目录跳过正式版并发原子写盘的 `.tmp` 临时中间文件；附件目录保留用户原件名称。
        if !preserve_all_filenames && (name_lossy.ends_with(".tmp") || name_lossy.contains(".tmp."))
        {
            continue;
        }
        let dst_path = dst_dir.join(&file_name);
        match fs::copy(&src_path, &dst_path) {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error).with_context(|| {
                    format!(
                        "只读拷贝目录文件失败（{} -> {}）",
                        src_path.display(),
                        dst_path.display()
                    )
                });
            }
        }
    }
    Ok(())
}

fn copy_and_sanitize_settings(source_path: &Path, target_path: &Path) -> anyhow::Result<()> {
    let raw = fs::read_to_string(source_path)
        .with_context(|| format!("无法读取正式配置：{}", source_path.display()))?;
    let mut parsed: Value = serde_json::from_str(&raw)
        .with_context(|| format!("解析正式配置 JSON 失败：{}", source_path.display()))?;
    let Some(root) = parsed.as_object_mut() else {
        bail!("正式 settings.json 顶层不是 JSON 对象");
    };

    // Debug 版固定使用独立本机入口 46223、独立远程入口 46222（默认关闭），并关闭本地代理自动拉起以复用正式版 45221。
    let harness_obj = root
        .entry("harness")
        .or_insert_with(|| Value::Object(Map::new()));
    if !harness_obj.is_object() {
        *harness_obj = Value::Object(Map::new());
    }
    if let Some(map) = harness_obj.as_object_mut() {
        map.insert("desktopPort".into(), Value::from(DEBUG_DESKTOP_PORT));
    }

    root.insert("localProxyStartupEnabled".into(), Value::Bool(false));

    let remote_obj = root
        .entry("remoteAccess")
        .or_insert_with(|| Value::Object(Map::new()));
    if !remote_obj.is_object() {
        *remote_obj = Value::Object(Map::new());
    }
    if let Some(map) = remote_obj.as_object_mut() {
        map.insert("enabled".into(), Value::Bool(false));
        map.insert("port".into(), Value::from(DEBUG_REMOTE_PORT));
    }

    let bytes = serde_json::to_vec_pretty(&parsed)?;
    crate::settings::atomic_write(target_path, &bytes)
        .with_context(|| format!("写入 Debug settings.json 失败：{}", target_path.display()))
}

fn vacuum_into_temp_sqlite(
    source_db: &Path,
    tmp_path: &Path,
    expected_format: Option<(i64, i64)>,
) -> anyhow::Result<()> {
    // 通过 SQLite 只读连接执行 VACUUM INTO，在正式版运行（含 WAL 模式）期间也能获得一致性独立快照，
    // 绝不向正式版 `~/.elves` 中的源库写入任何字节。
    let src = Connection::open_with_flags(
        source_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("只读打开正式库失败：{}", source_db.display()))?;
    src.busy_timeout(Duration::from_secs(3))?;
    if let Some((expected_app_id, expected_user_ver)) = expected_format {
        let app_id: i64 = src.query_row("PRAGMA application_id", [], |row| row.get(0))?;
        let user_ver: i64 = src.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        anyhow::ensure!(
            app_id == expected_app_id && user_ver == expected_user_ver,
            "正式库格式不匹配（application_id=0x{app_id:x}, user_version={user_ver}），已跳过拷贝"
        );
    }
    let tmp_str = tmp_path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Debug 数据库临时路径包含非 UTF-8 字符"))?;
    src.execute("VACUUM INTO ?1", params![tmp_str])
        .with_context(|| format!("导出正式库只读快照失败：{}", source_db.display()))?;
    Ok(())
}

fn commit_sqlite_snapshot(tmp_path: &Path, final_path: &Path) -> anyhow::Result<()> {
    for obsolete in [
        final_path.to_path_buf(),
        sqlite_sidecar_path(final_path, "-wal"),
        sqlite_sidecar_path(final_path, "-shm"),
    ] {
        let _ = remove_path_without_following_links(&obsolete);
    }
    fs::rename(tmp_path, final_path).with_context(|| {
        format!(
            "提交 Debug SQLite 快照失败（{} -> {}）",
            tmp_path.display(),
            final_path.display()
        )
    })
}

fn snapshot_readonly_sqlite(
    source_db: &Path,
    target_dir: &Path,
    file_name: &str,
) -> anyhow::Result<()> {
    let tmp_path = target_dir.join(format!("{file_name}.seed.tmp"));
    let _ = remove_path_without_following_links(&tmp_path);
    let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

    vacuum_into_temp_sqlite(source_db, &tmp_path, None)?;
    commit_sqlite_snapshot(&tmp_path, &target_dir.join(file_name))?;
    tmp_guard.disarm();
    Ok(())
}

fn snapshot_and_sanitize_harness_db(source_db: &Path, target_dir: &Path) -> anyhow::Result<()> {
    let tmp_path: PathBuf = target_dir.join(HARNESS_DB_SEED_TMP);
    let _ = remove_path_without_following_links(&tmp_path);
    let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

    vacuum_into_temp_sqlite(
        source_db,
        &tmp_path,
        Some((HARNESS_DB_APPLICATION_ID, HARNESS_DB_FORMAT_VERSION)),
    )?;

    // 清理副本中的运行态队列/回执表，避免 Debug 版重放正式版排队消息或操作回执。
    {
        let dst = Connection::open_with_flags(
            &tmp_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .with_context(|| format!("打开 Debug 快照库清理运行态表失败：{}", tmp_path.display()))?;
        dst.busy_timeout(Duration::from_secs(3))?;
        for table in SANITIZE_RUNTIME_TABLES {
            let exists: bool = dst
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                    params![*table],
                    |row| row.get(0),
                )
                .unwrap_or(false);
            if exists {
                dst.execute(&format!("DELETE FROM {table}"), [])?;
            }
        }
    }

    commit_sqlite_snapshot(&tmp_path, &target_dir.join(HARNESS_DB_FILE))?;
    tmp_guard.disarm();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_test_dirs() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let prod = temp.path().join(".elves");
        let debug = temp.path().join(".elves-debug");
        fs::create_dir_all(&prod).unwrap();
        (temp, prod, debug)
    }

    #[test]
    fn seed_debug_baseline_sanitizes_settings_and_copies_db_snapshot_without_mutating_source() {
        let (_temp, prod, debug) = setup_test_dirs();

        let prod_settings = serde_json::json!({
            "settingsVersion": 2,
            "harness": { "desktopPort": 45223 },
            "localProxyStartupEnabled": true,
            "relayProfilesEnabled": true,
            "remoteAccess": { "enabled": true, "port": 45222, "bindHost": "127.0.0.1" },
            "relayProfiles": [{ "id": "p1", "name": "Demo" }]
        });
        fs::write(
            prod.join(SETTINGS_FILE),
            serde_json::to_vec_pretty(&prod_settings).unwrap(),
        )
        .unwrap();

        let src_db = prod.join(HARNESS_DB_FILE);
        {
            let conn = Connection::open(&src_db).unwrap();
            conn.execute_batch(
                "PRAGMA application_id = 0x454c5653;
                 PRAGMA user_version = 1;
                 PRAGMA journal_mode = WAL;
                 CREATE TABLE projects(k TEXT PRIMARY KEY, v TEXT NOT NULL);
                 CREATE TABLE message_queues(k TEXT PRIMARY KEY, v TEXT NOT NULL);
                 CREATE TABLE operation_receipts(k TEXT PRIMARY KEY, v TEXT NOT NULL);
                 INSERT INTO projects VALUES ('p1', '{\"path\":\"E:/demo\"}');
                 INSERT INTO message_queues VALUES ('q1', '{\"text\":\"queued\"}');
                 INSERT INTO operation_receipts VALUES ('r1', '{\"state\":\"pending\"}');",
            )
            .unwrap();

            // 模拟正式版仍在 WAL 运行期间触发只读快照
            let report = seed_debug_baseline(&prod, &debug, false).unwrap();
            assert!(report.copied_settings);
            assert!(report.copied_harness_db);
            assert!(report.warnings.is_empty(), "{:?}", report.warnings);
        }

        // 正式目录设置保持原样
        let prod_after: Value =
            serde_json::from_slice(&fs::read(prod.join(SETTINGS_FILE)).unwrap()).unwrap();
        assert_eq!(prod_after["harness"]["desktopPort"], 45223);
        assert_eq!(prod_after["localProxyStartupEnabled"], true);
        assert_eq!(prod_after["remoteAccess"]["enabled"], true);

        // Debug 目录配置已改写隔离端口与代理策略，同时保留上游渠道
        let debug_settings: Value =
            serde_json::from_slice(&fs::read(debug.join(SETTINGS_FILE)).unwrap()).unwrap();
        assert_eq!(debug_settings["harness"]["desktopPort"], DEBUG_DESKTOP_PORT);
        assert_eq!(debug_settings["localProxyStartupEnabled"], false);
        assert_eq!(debug_settings["remoteAccess"]["enabled"], false);
        assert_eq!(debug_settings["remoteAccess"]["port"], DEBUG_REMOTE_PORT);
        assert_eq!(debug_settings["relayProfiles"][0]["id"], "p1");

        // Debug 数据库保留 projects、清空运行态排队与回执表、保留 application_id/user_version
        let dst_conn = Connection::open(debug.join(HARNESS_DB_FILE)).unwrap();
        let app_id: i64 = dst_conn
            .query_row("PRAGMA application_id", [], |row| row.get(0))
            .unwrap();
        let user_ver: i64 = dst_conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        let project_count: i64 = dst_conn
            .query_row("SELECT COUNT(*) FROM projects", [], |row| row.get(0))
            .unwrap();
        let queue_count: i64 = dst_conn
            .query_row("SELECT COUNT(*) FROM message_queues", [], |row| row.get(0))
            .unwrap();
        let receipt_count: i64 = dst_conn
            .query_row("SELECT COUNT(*) FROM operation_receipts", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(app_id, 0x454c5653);
        assert_eq!(user_ver, 1);
        assert_eq!(project_count, 1);
        assert_eq!(queue_count, 0);
        assert_eq!(receipt_count, 0);

        // 二次非强制调用应幂等跳过
        let second = seed_debug_baseline(&prod, &debug, false).unwrap();
        assert_eq!(
            second.skipped_reason.as_deref(),
            Some("already_initialized")
        );
    }

    #[test]
    fn reset_debug_baseline_rejects_same_directory_as_production() {
        let temp = tempfile::tempdir().unwrap();
        let prod = temp.path().join(".elves");
        fs::create_dir_all(&prod).unwrap();
        assert!(reset_debug_baseline(&prod, &prod).is_err());
    }

    #[test]
    fn reset_debug_baseline_blocks_while_gui_lock_is_held_and_preserves_window_layout() {
        let (_temp, prod, debug) = setup_test_dirs();
        fs::create_dir_all(debug.join("desktop")).unwrap();
        let layout_path = debug.join("desktop").join("settings.json");
        fs::write(&layout_path, r#"{"window":{"x":960,"y":0}}"#).unwrap();

        let gui_lock = acquire_debug_gui_lock(&debug).unwrap();
        assert!(reset_debug_baseline(&prod, &debug).is_err());
        drop(gui_lock);

        reset_debug_baseline(&prod, &debug).unwrap();
        assert_eq!(
            fs::read_to_string(&layout_path).unwrap(),
            r#"{"window":{"x":960,"y":0}}"#,
            "重置基线应保留 Debug 分屏窗口位置记忆"
        );
    }

    fn collect_tree_hashes(root: &Path) -> std::collections::BTreeMap<String, String> {
        fn walk(base: &Path, current: &Path, out: &mut std::collections::BTreeMap<String, String>) {
            let mut entries: Vec<_> = fs::read_dir(current)
                .unwrap()
                .map(|entry| entry.unwrap())
                .collect();
            entries.sort_by_key(|entry| entry.file_name());
            for entry in entries {
                let path = entry.path();
                let rel = path
                    .strip_prefix(base)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                let meta = fs::symlink_metadata(&path).unwrap();
                if crate::is_link_metadata(&meta) {
                    out.insert(rel, "<link>".into());
                } else if meta.is_dir() {
                    out.insert(format!("{rel}/"), "<dir>".into());
                    walk(base, &path, out);
                } else {
                    let bytes = fs::read(&path).unwrap();
                    out.insert(rel, crate::sha256_hex(bytes));
                }
            }
        }

        let mut map = std::collections::BTreeMap::new();
        if root.exists() {
            walk(root, root, &mut map);
        }
        map
    }

    fn create_sample_timing_db(path: &Path, rows: &[(&str, &str, &str, &str, i64, i64)]) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS completions(
                thread TEXT NOT NULL,
                turn TEXT NOT NULL,
                request TEXT NOT NULL,
                response TEXT NOT NULL,
                output INTEGER NOT NULL,
                micros INTEGER NOT NULL,
                PRIMARY KEY(thread, turn, request),
                UNIQUE(thread, turn, response)
            ) WITHOUT ROWID;",
        )
        .unwrap();
        for (thread, turn, request, response, output, micros) in rows {
            conn.execute(
                "INSERT INTO completions(thread, turn, request, response, output, micros)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                params![thread, turn, request, response, output, micros],
            )
            .unwrap();
        }
    }

    fn read_timing_rows(path: &Path) -> Vec<(String, String, String, String, i64, i64)> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT thread, turn, request, response, output, micros
                 FROM completions ORDER BY thread, turn, request",
            )
            .unwrap();
        stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        })
        .unwrap()
        .map(|item| item.unwrap())
        .collect()
    }

    #[test]
    fn whitelist_and_blacklist_cover_all_required_rules_without_overlap() {
        let valid_scope = "3d8dd176a5ab9abd46ccdc9d0a5e9204e5626c04ad0a7886c8bd4329abd5ff36";
        let valid_timing_db = format!("codex-request-timings-v3-{valid_scope}.sqlite");

        for allowed in [
            SETTINGS_FILE,
            HARNESS_DB_FILE,
            SESSION_STORE_DB_FILE,
            valid_timing_db.as_str(),
        ]
        .into_iter()
        .chain(SYNC_PLAIN_FILES.iter().copied())
        .chain(SYNC_PLAIN_DIRS.iter().copied())
        {
            assert!(
                !is_never_copy_entry(allowed),
                "白名单项不应命中黑名单：{allowed}"
            );
        }

        assert!(is_codex_request_timing_db_name(&valid_timing_db));
        assert!(!is_codex_request_timing_db_name(&format!(
            "{valid_timing_db}-wal"
        )));
        assert!(!is_codex_request_timing_db_name(
            "codex-request-timings-v3-nothex.sqlite"
        ));
        assert!(is_codex_request_timing_artifact_name(&format!(
            "{valid_timing_db}-wal"
        )));
        assert!(is_codex_request_timing_artifact_name(&format!(
            "{valid_timing_db}-shm"
        )));
        assert!(is_codex_request_timing_artifact_name(&format!(
            "{valid_timing_db}.seed.tmp"
        )));

        for forbidden in [
            // 远程访问与设备
            "remote-access-key.json",
            "remote-access-devices.json",
            "remote-access-primary.json",
            "remote-access-ngrok.json",
            "remote-access-zrok.json",
            "remote-access-frp",
            "harness-desktop-device.json",
            // 服务端点
            "harness-service.json",
            "local-proxy-service.json",
            "devtools-endpoint.json",
            "devtools-port.json",
            // 锁与日志
            "harness-service.lock",
            "harness-storage.lock",
            "mcp-registry.lock",
            "elves.log",
            "elves.log.1",
            "codex-elves.log",
            "codex-elves.log.2",
            "proxy-requests.jsonl",
            "proxy-requests.lock",
            "proxy-requests-details",
            "local-proxy-session-cache.json",
            "remote-client-diagnostics",
            // 运行时/桌面/迁移目录
            "desktop",
            "isolated-runtime",
            "tool-runtime",
            "tools",
            "migrations",
            "codex-app-server",
            "__pycache__",
            // 经核实含凭据或非界面显示状态
            "mcp-registry.json",
            "claude-workspaces",
            "antigravity-workspaces",
            "login-signals",
            "onboarding-signals",
            // 其他脚本与已删除功能
            "claude-shared.py",
            "claude-sdk-host.py",
            "harness-scheduled-messages.json",
        ] {
            assert!(is_never_copy_entry(forbidden), "黑名单应拦截：{forbidden}");
        }
    }

    #[test]
    fn seed_debug_baseline_copies_whitelist_skips_blacklist_and_preserves_source_hashes() {
        let (_temp, prod, debug) = setup_test_dirs();

        // 1. 白名单内容：配置、主库、普通文件、动态计时 SQLite、多层目录
        fs::write(
            prod.join(SETTINGS_FILE),
            serde_json::to_vec_pretty(&serde_json::json!({
                "harness": { "desktopPort": 45223 },
                "localProxyStartupEnabled": true,
                "remoteAccess": { "enabled": true, "port": 45222 }
            }))
            .unwrap(),
        )
        .unwrap();
        {
            let conn = Connection::open(prod.join(HARNESS_DB_FILE)).unwrap();
            conn.execute_batch(
                "PRAGMA application_id = 0x454c5653;
                 PRAGMA user_version = 1;
                 CREATE TABLE projects(k TEXT PRIMARY KEY, v TEXT NOT NULL);
                 INSERT INTO projects VALUES ('p1', '{\"name\":\"demo\"}');",
            )
            .unwrap();
        }
        fs::write(
            prod.join(CLAUDE_PUBLIC_MODEL_PRICES_FILE),
            br#"{"format":3,"models":{"demo":{"input_cost_per_token":0.000001}}}"#,
        )
        .unwrap();
        fs::write(
            prod.join(WSL_ENVIRONMENTS_CACHE_FILE),
            br#"[{"id":"wsl:demo","distribution":"wsl-demo","user":"tester"}]"#,
        )
        .unwrap();

        let timing_name = "codex-request-timings-v3-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.sqlite";
        create_sample_timing_db(
            &prod.join(timing_name),
            &[("t1", "turn-1", "req-1", "resp-1", 420, 1_250_000)],
        );

        fs::create_dir_all(prod.join("claude-session-turns")).unwrap();
        fs::write(
            prod.join("claude-session-turns/claude-1.json"),
            br#"[{"id":"turn-1","items":[{"type":"userMessage"}]}]"#,
        )
        .unwrap();
        fs::write(
            prod.join("claude-session-turns/claude-1.json.tmp"),
            b"in-flight-write",
        )
        .unwrap();

        fs::create_dir_all(prod.join("antigravity-session-turns")).unwrap();
        fs::write(
            prod.join("antigravity-session-turns/agy-1.json"),
            br#"[{"id":"turn-a","status":"completed"}]"#,
        )
        .unwrap();

        fs::create_dir_all(prod.join("codex-session-fees")).unwrap();
        fs::write(
            prod.join("codex-session-fees/fee-1.json"),
            br#"{"version":1,"totals":{"cumulative":100}}"#,
        )
        .unwrap();

        fs::create_dir_all(prod.join("antigravity-metrics")).unwrap();
        fs::write(
            prod.join("antigravity-metrics/m-1.json"),
            br#"{"version":4,"offset":512}"#,
        )
        .unwrap();

        let owner_dir = prod
            .join(DESKTOP_INPUT_FILES_DIR)
            .join("405dc75f0c1a82d17bc8be8dd4c5caf619b628a32049fa234b6e844a06cc6a2c");
        let slot_dir = owner_dir
            .join("0c44362b-e84b-4c7a-8079-ab63e4dfa082")
            .join("0");
        fs::create_dir_all(&slot_dir).unwrap();
        fs::write(slot_dir.join("note.tmp"), b"user-original-tmp-attachment").unwrap();
        fs::write(
            owner_dir
                .join("0c44362b-e84b-4c7a-8079-ab63e4dfa082")
                .join("inputs.json"),
            br#"[{"kind":"file","name":"note.tmp","size":26}]"#,
        )
        .unwrap();
        let uploading_dir = owner_dir.join(".upload-in-progress");
        fs::create_dir_all(&uploading_dir).unwrap();
        fs::write(uploading_dir.join("part.bin"), b"partial").unwrap();

        // 2. 黑名单内容：凭据、远程访问、设备、端点、锁、日志、运行时与非显示目录
        let blacklisted_files = [
            "remote-access-key.json",
            "remote-access-devices.json",
            "remote-access-primary.json",
            "remote-access-ngrok.json",
            "remote-access-zrok.json",
            "harness-desktop-device.json",
            "harness-service.json",
            "local-proxy-service.json",
            "devtools-endpoint.json",
            "devtools-port.json",
            "harness-service.lock",
            "mcp-registry.lock",
            "elves.log",
            "elves.log.1",
            "codex-elves.log",
            "proxy-requests.jsonl",
            "local-proxy-session-cache.json",
            "mcp-registry.json",
            "claude-shared.py",
            "harness-scheduled-messages.json",
        ];
        for file in blacklisted_files {
            fs::write(prod.join(file), format!("secret-or-runtime:{file}")).unwrap();
        }
        let blacklisted_dirs = [
            "remote-access-frp",
            "proxy-requests-details",
            "remote-client-diagnostics",
            "desktop",
            "isolated-runtime",
            "tool-runtime",
            "tools",
            "migrations",
            "codex-app-server",
            "__pycache__",
            "claude-workspaces",
            "antigravity-workspaces",
            "login-signals",
            "onboarding-signals",
        ];
        for dir in blacklisted_dirs {
            let path = prod.join(dir);
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("marker.txt"), format!("never-copy:{dir}")).unwrap();
        }

        let source_hashes_before = collect_tree_hashes(&prod);

        let report = seed_debug_baseline(&prod, &debug, false).unwrap();
        assert!(report.copied_settings);
        assert!(report.copied_harness_db);
        assert!(report.warnings.is_empty(), "{:?}", report.warnings);

        // 3. 断言白名单已拷且内容完全一致
        for rel in [
            CLAUDE_PUBLIC_MODEL_PRICES_FILE,
            WSL_ENVIRONMENTS_CACHE_FILE,
            "claude-session-turns/claude-1.json",
            "antigravity-session-turns/agy-1.json",
            "codex-session-fees/fee-1.json",
            "antigravity-metrics/m-1.json",
            "desktop-input-files/405dc75f0c1a82d17bc8be8dd4c5caf619b628a32049fa234b6e844a06cc6a2c/0c44362b-e84b-4c7a-8079-ab63e4dfa082/0/note.tmp",
            "desktop-input-files/405dc75f0c1a82d17bc8be8dd4c5caf619b628a32049fa234b6e844a06cc6a2c/0c44362b-e84b-4c7a-8079-ab63e4dfa082/inputs.json",
        ] {
            assert_eq!(
                fs::read(debug.join(rel)).unwrap(),
                fs::read(prod.join(rel)).unwrap(),
                "白名单文件未原样同步：{rel}"
            );
        }
        assert!(
            !debug
                .join("claude-session-turns/claude-1.json.tmp")
                .exists(),
            "非附件目录应跳过并发写盘临时 .tmp 文件"
        );
        assert!(
            !debug
                .join(DESKTOP_INPUT_FILES_DIR)
                .join("405dc75f0c1a82d17bc8be8dd4c5caf619b628a32049fa234b6e844a06cc6a2c")
                .join(".upload-in-progress")
                .exists(),
            "附件目录应跳过在途上传 .upload-* 临时目录"
        );
        assert_eq!(
            read_timing_rows(&debug.join(timing_name)),
            vec![(
                "t1".into(),
                "turn-1".into(),
                "req-1".into(),
                "resp-1".into(),
                420,
                1_250_000,
            )]
        );

        // 4. 断言全部黑名单条目均未被拷贝
        for forbidden in blacklisted_files.into_iter().chain(blacklisted_dirs) {
            assert!(
                !debug.join(forbidden).exists(),
                "黑名单条目不应被同步到 Debug：{forbidden}"
            );
        }

        // 5. 断言源目录在同步前后哈希集合完全一致（只读无任何写入或副产物）
        let source_hashes_after = collect_tree_hashes(&prod);
        assert_eq!(
            source_hashes_before, source_hashes_after,
            "同步前后正式目录哈希必须完全不变"
        );
    }

    #[test]
    fn seed_and_reset_skip_links_without_touching_external_targets() {
        let temp = tempfile::tempdir().unwrap();
        let prod = temp.path().join(".elves");
        let debug = temp.path().join(".elves-debug");
        let external = temp.path().join("external-secret");
        fs::create_dir_all(&prod).unwrap();
        fs::create_dir_all(&external).unwrap();
        fs::write(external.join("token.txt"), b"external-secret-data").unwrap();
        let external_hashes_before = collect_tree_hashes(&external);

        let turns_dir = prod.join("claude-session-turns");
        fs::create_dir_all(&turns_dir).unwrap();
        fs::write(turns_dir.join("normal.json"), br#"[{"id":"ok"}]"#).unwrap();

        // 创建指向外部目录的联接点（Windows）/ 符号链接（Unix）
        let nested_link = turns_dir.join("linked-dir");
        let top_dir_link = prod.join("codex-session-fees");
        let file_link = turns_dir.join("linked-file.json");
        let mut created_file_link = false;

        #[cfg(windows)]
        {
            for link in [&nested_link, &top_dir_link] {
                let ok = crate::process::hidden_command("cmd")
                    .args([
                        "/C",
                        "mklink",
                        "/J",
                        &link.to_string_lossy(),
                        &external.to_string_lossy(),
                    ])
                    .output()
                    .is_ok_and(|output| output.status.success());
                assert!(ok, "创建测试目录联接点失败：{}", link.display());
            }
            if std::os::windows::fs::symlink_file(external.join("token.txt"), &file_link).is_ok() {
                created_file_link = true;
            }
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&external, &nested_link).unwrap();
            std::os::unix::fs::symlink(&external, &top_dir_link).unwrap();
            std::os::unix::fs::symlink(external.join("token.txt"), &file_link).unwrap();
            created_file_link = true;
        }

        let report = seed_debug_baseline(&prod, &debug, false).unwrap();
        assert!(debug.join("claude-session-turns/normal.json").is_file());
        assert!(
            !debug.join("claude-session-turns/linked-dir").exists(),
            "目录内联接点/目录符号链接必须被跳过"
        );
        if created_file_link {
            assert!(
                !debug.join("claude-session-turns/linked-file.json").exists(),
                "目录内文件符号链接必须被跳过"
            );
        }
        assert!(
            !debug.join("codex-session-fees").exists(),
            "顶层白名单目录为联接点时必须跳过"
        );
        assert!(
            report
                .warnings
                .iter()
                .any(|w| w.contains("codex-session-fees")),
            "顶层目录为链接时应记录提示：{:?}",
            report.warnings
        );

        // 若 Debug 目录中存在指向外部目录的联接点，重同步清理时必须只删联接点本身、绝不删外部文件
        let debug_metrics_link = debug.join("antigravity-metrics");
        #[cfg(windows)]
        {
            let ok = crate::process::hidden_command("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &debug_metrics_link.to_string_lossy(),
                    &external.to_string_lossy(),
                ])
                .output()
                .is_ok_and(|output| output.status.success());
            assert!(ok, "创建 Debug 测试目录联接点失败");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&external, &debug_metrics_link).unwrap();
        }

        reset_debug_baseline(&prod, &debug).unwrap();
        assert!(fs::symlink_metadata(&debug_metrics_link).is_err());
        assert_eq!(
            collect_tree_hashes(&external),
            external_hashes_before,
            "重同步清理联接点时绝不能改动或删除外部目标目录"
        );
    }

    #[test]
    fn reset_debug_baseline_cleans_all_synced_entries_and_resyncs_fresh_state() {
        let (_temp, prod, debug) = setup_test_dirs();

        let scope_old = "1111111111111111111111111111111111111111111111111111111111111111";
        let scope_new = "2222222222222222222222222222222222222222222222222222222222222222";
        let timing_old = format!("codex-request-timings-v3-{scope_old}.sqlite");
        let timing_new = format!("codex-request-timings-v3-{scope_new}.sqlite");

        // 初次数据
        fs::write(prod.join(CLAUDE_PUBLIC_MODEL_PRICES_FILE), b"prices-v1").unwrap();
        fs::write(prod.join(WSL_ENVIRONMENTS_CACHE_FILE), b"wsl-v1").unwrap();
        create_sample_timing_db(
            &prod.join(&timing_old),
            &[("t-old", "turn-1", "r1", "resp1", 10, 1000)],
        );
        for dir in SYNC_PLAIN_DIRS {
            let p = prod.join(dir);
            fs::create_dir_all(&p).unwrap();
            fs::write(p.join("old.json"), b"v1").unwrap();
        }

        seed_debug_baseline(&prod, &debug, false).unwrap();

        // 在 Debug 目录制造运行后残留及应保留的窗口布局文件
        fs::create_dir_all(debug.join("desktop")).unwrap();
        let layout_path = debug.join("desktop/settings.json");
        fs::write(&layout_path, r#"{"window":{"x":120,"y":40}}"#).unwrap();
        fs::write(debug.join("session-store.db"), b"stale-session-store").unwrap();
        fs::write(debug.join(SESSION_STORE_DB_SEED_TMP), b"stale-session-tmp").unwrap();
        fs::write(debug.join(format!("{timing_old}-wal")), b"stale-wal").unwrap();
        fs::write(debug.join(format!("{timing_old}-shm")), b"stale-shm").unwrap();
        fs::write(debug.join(format!("{timing_old}.seed.tmp")), b"stale-tmp").unwrap();
        for dir in SYNC_PLAIN_DIRS {
            fs::write(debug.join(dir).join("debug-only-stale.json"), b"stale").unwrap();
        }

        // 更新正式版：切换计时库 scope、替换文件并删除旧条目
        fs::remove_file(prod.join(&timing_old)).unwrap();
        create_sample_timing_db(
            &prod.join(&timing_new),
            &[("t-new", "turn-2", "r2", "resp2", 88, 2222)],
        );
        fs::write(prod.join(CLAUDE_PUBLIC_MODEL_PRICES_FILE), b"prices-v2").unwrap();
        fs::write(prod.join(WSL_ENVIRONMENTS_CACHE_FILE), b"wsl-v2").unwrap();
        for dir in SYNC_PLAIN_DIRS {
            let p = prod.join(dir);
            fs::remove_file(p.join("old.json")).unwrap();
            fs::write(p.join("fresh.json"), b"v2").unwrap();
        }

        let report = reset_debug_baseline(&prod, &debug).unwrap();
        assert!(report.warnings.is_empty(), "{:?}", report.warnings);

        // 旧计时库及其 WAL/SHM/临时文件与 session-store.db 全部清干净
        assert!(!debug.join(&timing_old).exists());
        assert!(!debug.join(format!("{timing_old}-wal")).exists());
        assert!(!debug.join(format!("{timing_old}-shm")).exists());
        assert!(!debug.join(format!("{timing_old}.seed.tmp")).exists());
        assert!(!debug.join("session-store.db").exists());
        assert!(!debug.join(SESSION_STORE_DB_SEED_TMP).exists());

        // 新状态已就位，旧目录内残留文件消失
        assert_eq!(
            fs::read(debug.join(CLAUDE_PUBLIC_MODEL_PRICES_FILE)).unwrap(),
            b"prices-v2"
        );
        assert_eq!(
            fs::read(debug.join(WSL_ENVIRONMENTS_CACHE_FILE)).unwrap(),
            b"wsl-v2"
        );
        assert_eq!(
            read_timing_rows(&debug.join(&timing_new)),
            vec![(
                "t-new".into(),
                "turn-2".into(),
                "r2".into(),
                "resp2".into(),
                88,
                2222,
            )]
        );
        for dir in SYNC_PLAIN_DIRS {
            assert!(!debug.join(dir).join("old.json").exists());
            assert!(!debug.join(dir).join("debug-only-stale.json").exists());
            assert_eq!(fs::read(debug.join(dir).join("fresh.json")).unwrap(), b"v2");
        }
        // 窗口布局继续保留
        assert_eq!(
            fs::read_to_string(&layout_path).unwrap(),
            r#"{"window":{"x":120,"y":40}}"#
        );

        // 正式目录移除所有扩展条目后再次重置，Debug 中已拷贝条目应全部清理干净
        fs::remove_file(prod.join(&timing_new)).unwrap();
        fs::remove_file(prod.join(CLAUDE_PUBLIC_MODEL_PRICES_FILE)).unwrap();
        fs::remove_file(prod.join(WSL_ENVIRONMENTS_CACHE_FILE)).unwrap();
        for dir in SYNC_PLAIN_DIRS {
            fs::remove_dir_all(prod.join(dir)).unwrap();
        }
        reset_debug_baseline(&prod, &debug).unwrap();
        assert!(!debug.join(&timing_new).exists());
        assert!(!debug.join(CLAUDE_PUBLIC_MODEL_PRICES_FILE).exists());
        assert!(!debug.join(WSL_ENVIRONMENTS_CACHE_FILE).exists());
        for dir in SYNC_PLAIN_DIRS {
            assert!(
                !debug.join(dir).exists(),
                "重置后应彻底清理已删除源目录：{dir}"
            );
        }
    }

    #[test]
    fn seed_debug_baseline_snapshots_session_store_readonly_and_skips_during_upgrade() {
        let (_temp, prod, debug) = setup_test_dirs();

        let src_session_store = prod.join(SESSION_STORE_DB_FILE);
        {
            let conn = Connection::open(&src_session_store).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE turns(session_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(session_id, seq));
                 INSERT INTO turns VALUES ('antigravity-main', 1, 'hello main');
                 INSERT INTO turns VALUES ('antigravity-side', 1, 'hello side');",
            )
            .unwrap();

            let prod_db_hash_before = crate::sha256_hex(fs::read(&src_session_store).unwrap());
            let prod_wal_hash_before = crate::sha256_hex(
                fs::read(sqlite_sidecar_path(&src_session_store, "-wal")).unwrap(),
            );
            let report = seed_debug_baseline(&prod, &debug, false).unwrap();
            assert!(report.warnings.is_empty(), "{:?}", report.warnings);
            assert!(
                report
                    .synced_entries
                    .contains(&SESSION_STORE_DB_FILE.to_owned()),
                "{:?}",
                report.synced_entries
            );
            // WAL 运行期 SQLite 只读连接会更新 -shm 共享内存读槽位，但绝不能改写主库与 WAL 日志字节。
            assert_eq!(
                crate::sha256_hex(fs::read(&src_session_store).unwrap()),
                prod_db_hash_before,
                "只读快照 session-store.db 时绝不能改写正式主库"
            );
            assert_eq!(
                crate::sha256_hex(
                    fs::read(sqlite_sidecar_path(&src_session_store, "-wal")).unwrap()
                ),
                prod_wal_hash_before,
                "只读快照 session-store.db 时绝不能改写正式 WAL"
            );
            assert_eq!(
                collect_tree_hashes(&prod)
                    .keys()
                    .filter(|name| !name.ends_with("-shm"))
                    .collect::<Vec<_>>(),
                vec![
                    &"session-store.db".to_owned(),
                    &"session-store.db-wal".to_owned()
                ]
            );
        }

        let dst_conn = Connection::open_with_flags(
            debug.join(SESSION_STORE_DB_FILE),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let count: i64 = dst_conn
            .query_row("SELECT COUNT(*) FROM turns", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2);
        drop(dst_conn);

        // 存储升级期间重置时应跳过 session-store.db 快照并清理旧库与残留临时文件
        fs::create_dir_all(prod.join("migrations")).unwrap();
        fs::write(
            prod.join("migrations/harness-storage-upgrade.pending.json"),
            b"{}",
        )
        .unwrap();
        fs::write(debug.join(SESSION_STORE_DB_SEED_TMP), b"stale-tmp").unwrap();

        let report_during_upgrade = reset_debug_baseline(&prod, &debug).unwrap();
        assert!(!debug.join(SESSION_STORE_DB_FILE).exists());
        assert!(!debug.join(SESSION_STORE_DB_SEED_TMP).exists());
        assert!(
            report_during_upgrade
                .warnings
                .iter()
                .any(|w| w.contains(SESSION_STORE_DB_FILE)),
            "{:?}",
            report_during_upgrade.warnings
        );
    }

    #[test]
    fn read_baseline_source_dir_returns_valid_production_dir_and_rejects_invalid_markers() {
        let temp = tempfile::tempdir().unwrap();
        let prod = temp.path().join("prod");
        let debug = temp.path().join("debug");
        fs::create_dir_all(&prod).unwrap();
        fs::create_dir_all(&debug).unwrap();

        assert!(read_baseline_source_dir(&debug).is_none());

        seed_debug_baseline(&prod, &debug, false).unwrap();
        let resolved = read_baseline_source_dir(&debug).expect("应解析出正式版只读来源目录");
        assert!(same_directory(&resolved, &prod));

        // 指向自身或损坏 JSON 时一律返回 None
        let self_marker = serde_json::json!({
            "syncedAtMs": 1,
            "sourceDir": debug.to_string_lossy(),
            "copiedSettings": false,
            "copiedHarnessDb": false,
        });
        fs::write(
            debug.join(BASELINE_MARKER_FILE),
            serde_json::to_vec(&self_marker).unwrap(),
        )
        .unwrap();
        assert!(read_baseline_source_dir(&debug).is_none());

        fs::write(debug.join(BASELINE_MARKER_FILE), b"{broken").unwrap();
        assert!(read_baseline_source_dir(&debug).is_none());
    }
}
