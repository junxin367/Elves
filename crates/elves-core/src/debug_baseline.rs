//! Elves Debug 独立并存版（`elves-debug.exe`）的状态基线初始化与一键重同步。
//!
//! 用户要求（2026-12-11）：
//! - Debug 版默认使用独立状态目录 `~/.elves-debug` 与独立端口（`46223` / `46222`），
//!   可与已安装正式版 `elves.exe`（`~/.elves`、`45223` / `45222`）同屏并存；
//! - 首次启动自动从正式版 `~/.elves` 只读拷贝项目列表与配置基线（`settings.json` 与 `harness.db` 快照），
//!   并自动改写端口为 `46223` / `46222`、关闭 `localProxyStartupEnabled`（复用正式版 `45221` 代理而不抢占守护）
//!   及关闭 `remoteAccess.enabled`，同时清空副本中的排队消息与在途回执表，绝不写坏正式版 `~/.elves`；
//! - 支持 `elves-debug.exe --reset-debug-state` 随时从正式版 `~/.elves` 重新同步一份干净基线。

use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
const HARNESS_SERVICE_LOCK: &str = "harness-service.lock";
const HARNESS_STORAGE_LOCK: &str = "harness-storage.lock";
const HARNESS_STORAGE_FORMAT_MARKER: &str = "harness-storage-format.json";
const DEBUG_GUI_LOCK_FILE: &str = "elves-gui.lock";
const HARNESS_DB_APPLICATION_ID: i64 = 0x454c5653;
const HARNESS_DB_FORMAT_VERSION: i64 = 1;

/// Debug 副本中必须清空的运行态表，避免重放正式版正在排队发送的消息或未完成操作回执。
const SANITIZE_RUNTIME_TABLES: &[&str] =
    &["message_queues", "operation_receipts", "operation_records"];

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
    "session-store.db",
    "session-store.db-wal",
    "session-store.db-shm",
    "migrations/harness-storage-v1.done.json",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DebugBaselineReport {
    pub skipped_reason: Option<String>,
    pub copied_settings: bool,
    pub copied_harness_db: bool,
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
    warnings: Vec<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn normalize_path_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy().replace('/', "\\");
    let trimmed = text.trim_start_matches(r"\\?\").trim_end_matches('\\');
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_owned()
    }
}

fn same_directory(left: &Path, right: &Path) -> bool {
    normalize_path_key(left) == normalize_path_key(right)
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
    if !meta.is_file() || meta.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    true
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
            let _ = fs::remove_file(&self.path);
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
        for relative in RESET_TARGET_FILES {
            let candidate = target_dir.join(relative);
            match fs::remove_file(&candidate) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(error).with_context(|| {
                        format!("重置 Debug 状态前清理失败：{}", candidate.display())
                    });
                }
            }
        }
    }
    seed_debug_baseline(source_dir, target_dir, true)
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

        let src_db = source_dir.join(HARNESS_DB_FILE);
        let upgrade_pending = source_dir.join("migrations/harness-storage-upgrade.pending.json");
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
    } else {
        report.skipped_reason = Some("source_missing".into());
    }

    let marker = BaselineMarker {
        synced_at_ms: now_ms(),
        source_dir: source_dir.display().to_string(),
        copied_settings: report.copied_settings,
        copied_harness_db: report.copied_harness_db,
        warnings: report.warnings.clone(),
    };
    let bytes = serde_json::to_vec_pretty(&marker)?;
    crate::settings::atomic_write(&marker_path, &bytes)?;

    Ok(report)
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

fn snapshot_and_sanitize_harness_db(source_db: &Path, target_dir: &Path) -> anyhow::Result<()> {
    let tmp_path: PathBuf = target_dir.join(HARNESS_DB_SEED_TMP);
    let _ = fs::remove_file(&tmp_path);
    let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

    // 通过 SQLite 只读连接执行 VACUUM INTO，在正式版运行（WAL 模式）期间也能获得一致性独立快照，
    // 绝不向正式版 `~/.elves/harness.db` 写入任何字节。
    {
        let src = Connection::open_with_flags(
            source_db,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .with_context(|| format!("只读打开正式库失败：{}", source_db.display()))?;
        src.busy_timeout(Duration::from_secs(3))?;
        let app_id: i64 = src.query_row("PRAGMA application_id", [], |row| row.get(0))?;
        let user_ver: i64 = src.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        anyhow::ensure!(
            app_id == HARNESS_DB_APPLICATION_ID && user_ver == HARNESS_DB_FORMAT_VERSION,
            "正式库格式不匹配（application_id=0x{app_id:x}, user_version={user_ver}），已跳过拷贝"
        );
        let tmp_str = tmp_path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("Debug 数据库临时路径包含非 UTF-8 字符"))?;
        src.execute("VACUUM INTO ?1", params![tmp_str])
            .with_context(|| format!("导出正式库只读快照失败：{}", source_db.display()))?;
    }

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

    let final_path = target_dir.join(HARNESS_DB_FILE);
    if final_path.exists() {
        let _ = fs::remove_file(&final_path);
    }
    fs::rename(&tmp_path, &final_path).with_context(|| {
        format!(
            "提交 Debug harness.db 快照失败（{} -> {}）",
            tmp_path.display(),
            final_path.display()
        )
    })?;
    tmp_guard.disarm();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seed_debug_baseline_sanitizes_settings_and_copies_db_snapshot_without_mutating_source() {
        let temp = tempfile::tempdir().unwrap();
        let prod = temp.path().join(".elves");
        let debug = temp.path().join(".elves-debug");
        fs::create_dir_all(&prod).unwrap();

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
        let temp = tempfile::tempdir().unwrap();
        let prod = temp.path().join(".elves");
        let debug = temp.path().join(".elves-debug");
        fs::create_dir_all(&prod).unwrap();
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
}
