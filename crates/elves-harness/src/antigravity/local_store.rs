//! Antigravity 本地配置与本地会话历史读取工具（本机 Windows 与 WSL 共用）。
//!
//! 边界说明（见 AGENTS.md）：
//! - 调用官方运行时与上游在线能力必须经 `agy acp`；
//! - 本地用户配置文件（`~/.gemini/GEMINI.md`、`~/.gemini/config/mcp_config.json`、
//!   `~/.gemini/config/hooks.json`、`~/.gemini/config/skills/`、`~/.gemini/antigravity/skills/`）
//!   以及本地已落盘对话日志（`~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain/<id>/.system_generated/logs/transcript[_full].jsonl`）
//!   仅涉及本机/WSL 本地文件，可直接读写，读写时严格校验路径边界与并发版本。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::{Value, json};

use super::super::{ApiError, HarnessAuthorization, permissions};

const MAX_TRANSCRIPT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_SKILL_BYTES: u64 = 64 * 1024;
const MAX_CANDIDATE_SCAN_ENTRIES: usize = 2000;

fn is_symlink_or_reparse(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// 逐级校验目标路径的所有中间目录与末级条目均不是符号链接或 Windows NTFS Junction（重解析点），
/// 并通过 `canonicalize` 确认最终真实路径严格位于 `root` 之内，防止路径穿越。
fn safe_descendant_path(root: &Path, components: &[&str]) -> Option<(PathBuf, std::fs::Metadata)> {
    safe_descendant_path_checked(root, components).ok().flatten()
}

fn safe_descendant_path_checked(
    root: &Path, components: &[&str],
) -> std::io::Result<Option<(PathBuf, std::fs::Metadata)>> {
    let optional = |result: std::io::Result<_>| match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    };
    if !root.is_absolute() || components.is_empty() {
        return Ok(None);
    }
    let canon_root = match std::fs::canonicalize(root) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut current = root.to_path_buf();
    let mut last_meta = None;
    for (idx, part) in components.iter().enumerate() {
        if part.is_empty() || matches!(*part, "." | "..") || part.contains(['/', '\\', '\0']) {
            return Ok(None);
        }
        current.push(part);
        let Some(meta) = optional(std::fs::symlink_metadata(&current))? else { return Ok(None); };
        if is_symlink_or_reparse(&meta) {
            return Ok(None);
        }
        if idx + 1 < components.len() && !meta.is_dir() {
            return Ok(None);
        }
        last_meta = Some(meta);
    }
    let canon_target = std::fs::canonicalize(&current)?;
    if !canon_target.starts_with(&canon_root) {
        return Ok(None);
    }
    Ok(last_meta.map(|meta| (current, meta)))
}

/// Antigravity 三个官方产品形态对应的本地数据子目录（见官方 customization hooks 文档）。
const PRODUCT_DATA_DIRS: &[&str] = &["antigravity", "antigravity-cli", "antigravity-ide"];

/// Antigravity `hooks.json` 官方支持的生命周期事件键。
const HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "PreToolUse",
    "PostToolUse",
    "PreInvocation",
    "PostInvocation",
    "Stop",
];

#[derive(Debug, Clone)]
pub(crate) struct LocalTranscript {
    pub turns: Vec<Value>,
    pub background_tasks: Vec<Value>,
    pub(super) checkpoints: Vec<super::checkpoints::Checkpoint>,
    pub(super) subagent_spawns: Vec<super::subagents::SubagentSpawnCandidate>,
    pub model: String,
    pub effort: String,
    pub token_usage: Value,
    pub mtime_ms: u64,
    pub file_len: u64,
    /// 被官方 `/rewind` 截掉的失效分支所对应的轮次（仅用于核对 Harness 已保存的轮次是否已被原生回退；
    /// 绝不展示、不参与正文投影）。仅主会话解析填充，子智能体与测试辅助解析为空。
    pub(super) rewound_turns: Vec<Value>,
}

pub(crate) fn valid_native_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// 校验官方 `agy acp --app-data-dir` 允许的产品数据子目录白名单，禁止传入任意路径。
pub(crate) fn valid_app_data_dir(dir: &str) -> bool {
    PRODUCT_DATA_DIRS.contains(&dir)
}

/// 按本地会话库归属检测指定原生会话 ID 实际所属的 Antigravity 数据目录（`antigravity-cli` / `antigravity` / `antigravity-ide`）。
///
/// 背景：`agy acp` 默认使用 `--app-data-dir antigravity-cli`，但其 `session/list` 会跨目录列出桌面 App
/// （`~/.gemini/antigravity/conversations/<id>.db`）中的历史会话；若恢复/续聊时不传对应 `--app-data-dir`，
/// `session/prompt` 会因找不到轨迹而报 `not_found: trajectory not found`。
pub(crate) fn detect_session_app_data_dir(
    gemini_root: &Path,
    native_id: &str,
) -> Option<&'static str> {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return None;
    }
    let order = ["antigravity-cli", "antigravity", "antigravity-ide"];
    for dir in order {
        for ext in ["db", "pb"] {
            let file_name = format!("{native_id}.{ext}");
            if let Some((_, meta)) = safe_descendant_path(gemini_root, &[dir, "conversations", &file_name])
                && meta.is_file()
            {
                return Some(dir);
            }
        }
    }
    for dir in order {
        if let Some((_, meta)) = safe_descendant_path(gemini_root, &[dir, "brain", native_id])
            && meta.is_dir()
        {
            return Some(dir);
        }
    }
    None
}

/// 本机占用探测命中的具体来源（供诊断日志定位误报或确认外部持有形态）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LocalOccupancyKind {
    PresenceLock,
    DbHandle,
}

impl LocalOccupancyKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::PresenceLock => "presence_lock",
            Self::DbHandle => "db_handle",
        }
    }
}

/// 本机占用探测命中详情。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LocalOccupancyHit {
    pub(crate) kind: LocalOccupancyKind,
    pub(crate) os_error: Option<i32>,
}

/// 同一进程内对相同文件路径串行化 Windows `share_mode(0)` 占用探测与 Restart Manager `RmGetList` 句柄反查：
/// 1) 防止并行 `/api/read/thread`、`/api/read/history`、`/api/read/sidebar` 与写路径/删除预检 `share_mode(0)` 互相撞锁；
/// 2) 防止多线程并发调用 `RmGetList` 时，Restart Manager 内部临时打开的目标文件句柄被同进程另一条线程枚举为自身 PID，
///    导致自家共享宿主 PID 豁免校验 Fail-Closed 误报外部占用。
pub(crate) fn local_occupancy_stripe_for_path(path: &Path) -> &'static std::sync::Mutex<()> {
    use std::hash::{Hash, Hasher};
    use std::sync::{Mutex, OnceLock};

    const STRIPE_COUNT: usize = 64;
    static STRIPES: OnceLock<Vec<Mutex<()>>> = OnceLock::new();
    let stripes = STRIPES.get_or_init(|| (0..STRIPE_COUNT).map(|_| Mutex::new(())).collect());
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    #[cfg(windows)]
    {
        canonical
            .to_string_lossy()
            .to_ascii_lowercase()
            .hash(&mut hasher);
    }
    #[cfg(not(windows))]
    {
        canonical.hash(&mut hasher);
    }
    &stripes[(hasher.finish() as usize) % STRIPE_COUNT]
}

#[cfg(windows)]
fn strip_extended_prefix_for_rm(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_owned()
    } else {
        raw.into_owned()
    }
}

/// 通过 Windows 官方 Restart Manager（`RmStartSession` / `RmRegisterResources` / `RmGetList`）
/// 免管理员权限精确查询当前持有目标文件句柄的所有进程 PID（去重）。
///
/// 适用场景（共享 `agy acp` 进程池）：Windows 上 `agy.exe` 在 `session/close` 后仍保留 `<id>.db` 的 SQLite 句柄直至进程退出；
/// 本函数用于精确区分“只有自家已 `session/close` 的共享宿主握着残留句柄”与“外部终端/IDE 也同时打开着该会话”。
/// 同进程内按路径分片锁串行化调用，防止并发 `RmGetList` 临时打开的内部句柄互映自身 PID 引发误报。
/// API 调用失败时返回 `Err(win32_error)`，上层必须按 Fail-Closed 视为被占用，绝不放行。
#[cfg(windows)]
#[allow(dead_code)]
pub(crate) fn windows_file_holder_pids(path: &Path) -> Result<Vec<u32>, u32> {
    let _stripe_guard = local_occupancy_stripe_for_path(path)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    windows_file_holder_pids_unlocked(path)
}

#[cfg(windows)]
fn windows_file_holder_pids_unlocked(path: &Path) -> Result<Vec<u32>, u32> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::ERROR_MORE_DATA;
    use windows::Win32::System::RestartManager::{
        CCH_RM_SESSION_KEY, RM_PROCESS_INFO, RmEndSession, RmGetList, RmRegisterResources,
        RmStartSession,
    };
    use windows::core::{PCWSTR, PWSTR};

    struct RmSessionGuard(u32);
    impl Drop for RmSessionGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = RmEndSession(self.0);
            }
        }
    }

    let mut session_handle: u32 = 0;
    let mut session_key = vec![0u16; (CCH_RM_SESSION_KEY as usize) + 1];
    let rc = unsafe { RmStartSession(&mut session_handle, 0, PWSTR(session_key.as_mut_ptr())) };
    if rc.0 != 0 {
        return Err(rc.0);
    }
    let _guard = RmSessionGuard(session_handle);

    let normalized = strip_extended_prefix_for_rm(path);
    let mut wide: Vec<u16> = std::ffi::OsStr::new(&normalized)
        .encode_wide()
        .collect();
    wide.push(0);
    let files = [PCWSTR(wide.as_ptr())];
    let rc = unsafe { RmRegisterResources(session_handle, Some(&files), None, None) };
    if rc.0 != 0 {
        return Err(rc.0);
    }

    let mut needed: u32 = 0;
    let mut count: u32 = 0;
    let mut reboot_reasons: u32 = 0;
    let mut rc = unsafe { RmGetList(session_handle, &mut needed, &mut count, None, &mut reboot_reasons) };
    if rc.0 == 0 && needed == 0 {
        return Ok(Vec::new());
    }
    for _ in 0..3 {
        if rc != ERROR_MORE_DATA {
            if rc.0 != 0 {
                return Err(rc.0);
            }
            return Ok(Vec::new());
        }
        let alloc = (needed as usize).max(1) + 4;
        let mut infos = vec![RM_PROCESS_INFO::default(); alloc];
        count = alloc as u32;
        rc = unsafe {
            RmGetList(
                session_handle,
                &mut needed,
                &mut count,
                Some(infos.as_mut_ptr()),
                &mut reboot_reasons,
            )
        };
        if rc.0 == 0 {
            let mut pids = Vec::with_capacity(count as usize);
            for info in infos.iter().take(count as usize) {
                let pid = info.Process.dwProcessId;
                if pid != 0 && !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
            return Ok(pids);
        }
    }
    Err(rc.0)
}

#[cfg(windows)]
fn probe_windows_db_handle_once_unlocked(db_path: &Path) -> Option<LocalOccupancyHit> {
    use std::os::windows::fs::OpenOptionsExt;
    match std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(db_path)
    {
        Ok(file) => {
            drop(file);
            None
        }
        Err(err) if matches!(err.raw_os_error(), Some(32 | 33)) => Some(LocalOccupancyHit {
            kind: LocalOccupancyKind::DbHandle,
            os_error: err.raw_os_error(),
        }),
        Err(_) => None,
    }
}

/// 对命中的 Windows `.db` 共享冲突做 PID 级豁免复核（调用方必须已持有 `local_occupancy_stripe_for_path(db_path)`）：
/// - 仅当 `exempt_pids` 非空、`RmGetList` 返回非空 PID 列表且全部 PID 均属于 `exempt_pids` 时直接放行；
/// - 若 `RmGetList` 返回空列表（例如 `Draining` 共享宿主在两次调用之间刚完成退场释放句柄），立即在同锁内复核一次
///   `share_mode(0)` 独占探测：已可打开则放行，仍报 32/33 则维持 `Some(hit)`（严格 Fail-Closed）；
/// - 任何外部 PID 或 API 失败均保持 `Some(hit)`（严格 Fail-Closed）。
#[cfg(windows)]
fn filter_windows_db_hit_with_exempt_unlocked(
    db_path: &Path,
    hit: LocalOccupancyHit,
    exempt_pids: &[u32],
) -> Option<LocalOccupancyHit> {
    if exempt_pids.is_empty() || hit.kind != LocalOccupancyKind::DbHandle {
        return Some(hit);
    }
    match windows_file_holder_pids_unlocked(db_path) {
        Ok(holders)
            if !holders.is_empty() && holders.iter().all(|pid| exempt_pids.contains(pid)) =>
        {
            None
        }
        Ok(holders) if holders.is_empty() => probe_windows_db_handle_once_unlocked(db_path),
        _ => Some(hit),
    }
}

/// 在同一把路径分片锁内原子执行 Windows `share_mode(0)` 句柄探测与 `RmGetList` PID 级豁免复核，
/// 彻底消除同进程多线程并发 `RmGetList` 互映自身 PID 或 `RmGetList` 与 `share_mode(0)` 互相撞锁的误报。
#[cfg(windows)]
fn probe_windows_db_handle_with_exempt(
    db_path: &Path,
    exempt_pids: &[u32],
) -> Option<LocalOccupancyHit> {
    let _stripe_guard = local_occupancy_stripe_for_path(db_path)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let hit = probe_windows_db_handle_once_unlocked(db_path)?;
    filter_windows_db_hit_with_exempt_unlocked(db_path, hit, exempt_pids)
}

/// 严格路径校验：仅目标或中间目录不存在（`NotFound`）时返回 `Ok(None)`；
/// 遇到符号链接/重解析点、路径越界、权限不足或其他 IO 错误一律返回 `Err`（Fail-Closed）。
fn safe_descendant_path_strict(
    root: &Path,
    components: &[&str],
) -> Result<Option<(PathBuf, std::fs::Metadata)>, String> {
    if !root.is_absolute() || components.is_empty() {
        return Err("原生目录路径无效".into());
    }
    let canon_root = match std::fs::canonicalize(root) {
        Ok(path) => path,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("无法校验原生根目录：{err}")),
    };
    let mut current = root.to_path_buf();
    let mut last_meta = None;
    for (idx, part) in components.iter().enumerate() {
        if part.is_empty() || matches!(*part, "." | "..") || part.contains(['/', '\\', '\0']) {
            return Err("原生路径分段非法".into());
        }
        current.push(part);
        let meta = match std::fs::symlink_metadata(&current) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(format!("无法读取原生路径元数据：{err}")),
        };
        if is_symlink_or_reparse(&meta) {
            return Err("原生路径包含符号链接或重解析点".into());
        }
        if idx + 1 < components.len() && !meta.is_dir() {
            return Err("原生中间路径不是普通目录".into());
        }
        last_meta = Some(meta);
    }
    let canon_target = std::fs::canonicalize(&current)
        .map_err(|err| format!("无法规范化原生目标路径：{err}"))?;
    if !canon_target.starts_with(&canon_root) {
        return Err("原生目标路径越界".into());
    }
    Ok(last_meta.map(|meta| (current, meta)))
}

#[cfg(windows)]
fn probe_windows_db_handle_strict_unlocked(db_path: &Path) -> Result<Option<LocalOccupancyHit>, String> {
    use std::os::windows::fs::OpenOptionsExt;
    match std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(db_path)
    {
        Ok(file) => {
            drop(file);
            Ok(None)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) if matches!(err.raw_os_error(), Some(32 | 33)) => Ok(Some(LocalOccupancyHit {
            kind: LocalOccupancyKind::DbHandle,
            os_error: err.raw_os_error(),
        })),
        Err(err) => Err(format!("无法打开原生对话库核验句柄占用：{err}")),
    }
}

/// 严格校验本机全部三个产品目录下的 `presence/<native_id>.lock` 均未被占用且无符号链接/权限错误。
pub(crate) fn probe_local_presence_unoccupied_strict(
    gemini_root: &Path,
    native_id: &str,
) -> Result<(), String> {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return Err("原生会话标识或本地目录无效".into());
    }
    let lock_file_name = format!("{native_id}.lock");
    for dir in PRODUCT_DATA_DIRS {
        if let Some((lock_path, meta)) =
            safe_descendant_path_strict(gemini_root, &[dir, "presence", &lock_file_name])?
        {
            if !meta.is_file() {
                return Err("presence_lock".into());
            }
            match std::fs::OpenOptions::new().read(true).open(&lock_path) {
                Ok(file) => match file.try_lock_shared() {
                    Ok(()) => {
                        let _ = file.unlock();
                    }
                    Err(_) => return Err("presence_lock".into()),
                },
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err)
                    if err.kind() == std::io::ErrorKind::WouldBlock
                        || matches!(err.raw_os_error(), Some(32 | 33)) =>
                {
                    return Err("presence_lock".into());
                }
                Err(err) => return Err(format!("无法核验 presence 锁：{err}")),
            }
        }
    }
    Ok(())
}

/// 供路线 2 在本机摘要 `status == ""`（`step_count > 0`）且已确认 `.db` 仅被自家忙共享宿主握住句柄、
/// `presence/<id>.lock` 空闲时只读复核：
/// 1) 确认全部产品目录的 `presence/<id>.lock` 未占用，且所有摘要行无明确忙碌或非空闲非空状态；
/// 2) 拷贝 `.db`（及并存的非空 `.db-wal`）到临时目录只读校验 `steps` 表非空且全部步骤为已确认终态白名单。
pub(crate) fn probe_local_session_blank_status_steps_terminal(
    gemini_root: &Path,
    native_id: &str,
) -> bool {
    const MAX_WAL_INSPECT_BYTES: u64 = 256 * 1024 * 1024;
    if probe_local_presence_unoccupied_strict(gemini_root, native_id).is_err() {
        return false;
    }
    let mut owner_products: Vec<&str> = Vec::new();
    for dir in PRODUCT_DATA_DIRS {
        let db_name = format!("{native_id}.db");
        let pb_name = format!("{native_id}.pb");
        let has_db = match safe_descendant_path_strict(gemini_root, &[dir, "conversations", &db_name])
        {
            Ok(Some((_, m))) if m.is_file() => true,
            Ok(None) => false,
            _ => return false,
        };
        let has_pb = match safe_descendant_path_strict(gemini_root, &[dir, "conversations", &pb_name])
        {
            Ok(Some((_, m))) if m.is_file() => true,
            Ok(None) => false,
            _ => return false,
        };
        if has_db || has_pb {
            owner_products.push(dir);
        }
    }
    if owner_products.len() != 1 {
        return false;
    }
    let product = owner_products[0];
    let mut saw_owner_row = false;
    for dir in PRODUCT_DATA_DIRS {
        let summary_path = match safe_descendant_path_strict(
            gemini_root,
            &[dir, "conversation_summaries.db"],
        ) {
            Ok(Some((path, meta))) if meta.is_file() => path,
            Ok(None) => continue,
            _ => return false,
        };
        let mut has_active_wal_or_shm = false;
        for sidecar in ["conversation_summaries.db-wal", "conversation_summaries.db-shm"] {
            match safe_descendant_path_strict(gemini_root, &[dir, sidecar]) {
                Ok(Some((_, m))) if m.is_file() => {
                    if sidecar.ends_with("-shm") || m.len() > 0 {
                        has_active_wal_or_shm = true;
                    }
                }
                Ok(None) => {}
                _ => return false,
            }
        }
        let Ok(uri) = sqlite_discovery_uri(&summary_path, !has_active_wal_or_shm) else {
            return false;
        };
        let Ok(conn) = rusqlite::Connection::open_with_flags(
            uri,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                | rusqlite::OpenFlags::SQLITE_OPEN_URI
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            return false;
        };
        let _ = conn.busy_timeout(std::time::Duration::from_millis(500));
        let _ = conn.pragma_update(None, "query_only", true);
        let row: rusqlite::Result<(i64, String)> = conn.query_row(
            "SELECT COALESCE(not_fully_idle, 0), COALESCE(status, '') FROM conversation_summaries WHERE conversation_id = ?",
            [native_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        );
        match row {
            Ok((busy, status)) => {
                if busy != 0 || (!status.is_empty() && status != "CASCADE_RUN_STATUS_IDLE") {
                    return false;
                }
                if *dir == product {
                    saw_owner_row = true;
                }
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => {}
            Err(_) => return false,
        }
    }
    if !saw_owner_row {
        return false;
    }
    let db_name = format!("{native_id}.db");
    let Ok(Some((db_path, db_meta))) =
        safe_descendant_path_strict(gemini_root, &[product, "conversations", &db_name])
    else {
        return false;
    };
    if !db_meta.is_file() {
        return false;
    }
    let wal_name = format!("{native_id}.db-wal");
    let wal_opt = match safe_descendant_path_strict(gemini_root, &[product, "conversations", &wal_name])
    {
        Ok(Some((p, m))) if m.is_file() => Some((p, m.len())),
        Ok(None) => None,
        _ => return false,
    };
    let total_bytes = db_meta
        .len()
        .saturating_add(wal_opt.as_ref().map_or(0, |(_, l)| *l));
    if total_bytes > MAX_WAL_INSPECT_BYTES {
        return false;
    }
    let Ok(temp) = tempfile::tempdir() else {
        return false;
    };
    let temp_db = temp.path().join("session.db");
    if std::fs::copy(&db_path, &temp_db).is_err() {
        return false;
    }
    if let Some((wal_path, wal_len)) = wal_opt
        && wal_len > 0
        && std::fs::copy(&wal_path, temp.path().join("session.db-wal")).is_err()
    {
        return false;
    }
    // 仅在临时副本目录以读写模式打开，使 SQLite 能安全重放复制来的 `-wal`（无需触碰原库或预置 `-shm`）。
    let Ok(conn) = rusqlite::Connection::open_with_flags(
        &temp_db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    let result: rusqlite::Result<(i64, i64)> = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN typeof(status) = 'integer' AND status IN (3, 4, 5, 6, 7, 12) THEN 0 ELSE 1 END), 0) FROM steps",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    );
    matches!(result, Ok((total, 0)) if total > 0)
}

/// 供 Windows 延迟删除预检核验目标 `native_id` 的所有在盘实体数据库文件（`.db` / `.db-wal` / `.db-shm`）的精确句柄持有者：
/// - 若存在 `presence/<native_id>.lock` OS 排他锁、符号链接或权限不足 → 返回 `Err(...)`；
/// - 若无任何文件共享冲突 → 返回 `Ok(None)`（可直接走同步删盘）；
/// - 若命中共享冲突且 `RmGetList` 成功返回非空 PID 集合 → 返回 `Ok(Some(pids))`；
/// - 若命中共享冲突但 `RmGetList` 失败、返回空集合或遇到权限/路径异常 → 返回 `Err(...)`（严格 Fail-Closed，不得转延迟删除）。
#[cfg(windows)]
pub(crate) fn probe_windows_session_db_holders(
    gemini_root: &Path,
    native_id: &str,
) -> Result<Option<Vec<u32>>, String> {
    probe_local_presence_unoccupied_strict(gemini_root, native_id)?;
    let mut all_holders: Vec<u32> = Vec::new();
    for dir in PRODUCT_DATA_DIRS {
        for suffix in [".db", ".db-wal", ".db-shm"] {
            let file_name = format!("{native_id}{suffix}");
            if let Some((db_path, meta)) =
                safe_descendant_path_strict(gemini_root, &[dir, "conversations", &file_name])?
            {
                if !meta.is_file() {
                    return Err("原生对话路径不是普通文件".into());
                }
                let _stripe_guard = local_occupancy_stripe_for_path(&db_path)
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if probe_windows_db_handle_strict_unlocked(&db_path)?.is_some() {
                    let holders = windows_file_holder_pids_unlocked(&db_path)
                        .map_err(|code| format!("RmGetList 失败（Win32={code}）"))?;
                    if holders.is_empty() {
                        return Err("文件被占用但无法确认持有进程 PID".into());
                    }
                    for pid in holders {
                        if !all_holders.contains(&pid) {
                            all_holders.push(pid);
                        }
                    }
                }
            }
        }
    }
    if all_holders.is_empty() {
        Ok(None)
    } else {
        Ok(Some(all_holders))
    }
}

/// 仅核对本机全部三个产品目录的 `presence/<native_id>.lock` 排他锁（永不豁免，绝不被其他目录 `.db` 短路跳过）。
fn probe_local_presence_lock_once(gemini_root: &Path, native_id: &str) -> Option<LocalOccupancyHit> {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return None;
    }
    let lock_file_name = format!("{native_id}.lock");
    for dir in PRODUCT_DATA_DIRS {
        // 需求约束：Elves 自身并发只读探测不得互相触发假阳性，使用共享锁 try_lock_shared 仅与外部排他锁互斥。
        if let Some((lock_path, meta)) =
            safe_descendant_path(gemini_root, &[dir, "presence", &lock_file_name])
            && meta.is_file()
        {
            match std::fs::OpenOptions::new().read(true).open(&lock_path) {
                Ok(file) => match file.try_lock_shared() {
                    Ok(()) => {
                        let _ = file.unlock();
                    }
                    Err(std::fs::TryLockError::WouldBlock) => {
                        return Some(LocalOccupancyHit {
                            kind: LocalOccupancyKind::PresenceLock,
                            os_error: None,
                        });
                    }
                    Err(std::fs::TryLockError::Error(err))
                        if matches!(err.raw_os_error(), Some(32 | 33)) =>
                    {
                        return Some(LocalOccupancyHit {
                            kind: LocalOccupancyKind::PresenceLock,
                            os_error: err.raw_os_error(),
                        });
                    }
                    Err(_) => {}
                },
                Err(err)
                    if err.kind() == std::io::ErrorKind::WouldBlock
                        || matches!(err.raw_os_error(), Some(32 | 33)) =>
                {
                    return Some(LocalOccupancyHit {
                        kind: LocalOccupancyKind::PresenceLock,
                        os_error: err.raw_os_error(),
                    });
                }
                Err(_) => {}
            }
        }
    }
    None
}

/// 扫描全部产品目录的 `.db`/`.db-wal`/`.db-shm` 句柄冲突，在循环内按 `exempt_pids` 逐项过滤，
/// 返回所有非豁免的冲突 `(path, hit)`（确保首个目录命中自家豁免 `.db` 时不会跳过其余目录）。
#[cfg(windows)]
fn probe_windows_non_exempt_db_conflicts(
    gemini_root: &Path,
    native_id: &str,
    exempt_pids: &[u32],
) -> Vec<(PathBuf, LocalOccupancyHit)> {
    let mut hits = Vec::new();
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return hits;
    }
    for dir in PRODUCT_DATA_DIRS {
        for suffix in [".db", ".db-wal", ".db-shm"] {
            let file_name = format!("{native_id}{suffix}");
            if let Some((db_path, meta)) =
                safe_descendant_path(gemini_root, &[dir, "conversations", &file_name])
                && meta.is_file()
                && let Some(filtered) = probe_windows_db_handle_with_exempt(&db_path, exempt_pids)
            {
                hits.push((db_path, filtered));
            }
        }
    }
    hits
}

/// 本机只读核对 Antigravity 会话是否正被其他进程（Antigravity App / IDE / 终端 `agy` CLI / 其他 ACP 进程）占用，
/// 并返回命中的锁/句柄类型及系统错误码。
#[allow(dead_code)]
pub(crate) fn probe_local_session_occupancy(
    gemini_root: &Path,
    native_id: &str,
    confirm_transient_db: bool,
) -> Option<LocalOccupancyHit> {
    probe_local_session_occupancy_with_exempt_pids(gemini_root, native_id, confirm_transient_db, &[])
}

/// 带自家空闲共享宿主 PID 豁免的本机占用探测：
/// - 第一阶段先扫描全部产品目录的 `presence/<id>.lock` 排他锁（永不豁免、永不被其他目录 `.db` 跳过）；
/// - 第二阶段扫描全部产品目录的 `.db`/`.db-wal`/`.db-shm`，仅当全部持有者 PID 均属于 `exempt_pids` 时放行，其余维持 Fail-Closed。
pub(crate) fn probe_local_session_occupancy_with_exempt_pids(
    gemini_root: &Path,
    native_id: &str,
    confirm_transient_db: bool,
    exempt_pids: &[u32],
) -> Option<LocalOccupancyHit> {
    if let Some(lock_hit) = probe_local_presence_lock_once(gemini_root, native_id) {
        return Some(lock_hit);
    }
    #[cfg(windows)]
    {
        let conflicts = probe_windows_non_exempt_db_conflicts(gemini_root, native_id, exempt_pids);
        if conflicts.is_empty() {
            return None;
        }
        if !confirm_transient_db {
            return Some(conflicts[0].1);
        }
        // 分片锁已在 probe_windows_db_handle_with_exempt 返回时释放，休眠 60ms 期间绝不阻塞同桶无关会话。
        std::thread::sleep(std::time::Duration::from_millis(60));
        for (path, _) in conflicts {
            if let Some(filtered) = probe_windows_db_handle_with_exempt(&path, exempt_pids) {
                return Some(filtered);
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        let _ = (confirm_transient_db, exempt_pids);
        None
    }
}

#[allow(dead_code)]
pub(crate) fn is_local_session_occupied(gemini_root: &Path, native_id: &str) -> bool {
    probe_local_session_occupancy(gemini_root, native_id, false).is_some()
}

/// 批量本机占用探测：开启 `confirm_transient_db` 时，首轮全量无休眠探测，
/// 仅对首次命中 Windows 非豁免 `.db`/`.db-wal`/`.db-shm` 冲突的候选统一休眠一次 60ms 后批量复测（将 O(N*60ms) 降为 O(60ms)）。
pub(crate) fn local_session_occupancy_detailed(
    gemini_root: &Path,
    native_ids: &[String],
    confirm_transient_db: bool,
) -> std::collections::BTreeMap<String, Option<LocalOccupancyHit>> {
    local_session_occupancy_detailed_with_exempt(
        gemini_root,
        native_ids,
        confirm_transient_db,
        &HashMap::new(),
    )
}

pub(crate) fn local_session_occupancy_detailed_with_exempt(
    gemini_root: &Path,
    native_ids: &[String],
    confirm_transient_db: bool,
    exempt_pids_by_native: &HashMap<String, Vec<u32>>,
) -> std::collections::BTreeMap<String, Option<LocalOccupancyHit>> {
    let mut results = BTreeMap::new();
    #[cfg(windows)]
    let mut db_recheck: Vec<(String, Vec<PathBuf>)> = Vec::new();
    for id in native_ids.iter().filter(|id| valid_native_id(id)) {
        if let Some(lock_hit) = probe_local_presence_lock_once(gemini_root, id) {
            results.insert(id.clone(), Some(lock_hit));
            continue;
        }
        #[cfg(windows)]
        {
            let exempt = exempt_pids_by_native
                .get(id)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let conflicts = probe_windows_non_exempt_db_conflicts(gemini_root, id, exempt);
            if conflicts.is_empty() {
                results.insert(id.clone(), None);
            } else if confirm_transient_db {
                results.insert(id.clone(), None);
                db_recheck.push((id.clone(), conflicts.into_iter().map(|(p, _)| p).collect()));
            } else {
                results.insert(id.clone(), Some(conflicts[0].1));
            }
        }
        #[cfg(not(windows))]
        {
            let _ = (confirm_transient_db, exempt_pids_by_native);
            results.insert(id.clone(), None);
        }
    }
    #[cfg(windows)]
    if !db_recheck.is_empty() {
        std::thread::sleep(std::time::Duration::from_millis(60));
        for (id, paths) in db_recheck {
            let exempt = exempt_pids_by_native
                .get(&id)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let mut confirmed = None;
            for path in paths {
                if let Some(filtered) = probe_windows_db_handle_with_exempt(&path, exempt) {
                    confirmed = Some(filtered);
                    break;
                }
            }
            results.insert(id, confirmed);
        }
    }
    results
}

pub(crate) fn local_session_occupancy(
    gemini_root: &Path, native_ids: &[String],
) -> std::collections::BTreeMap<String, bool> {
    local_session_occupancy_detailed(gemini_root, native_ids, false)
        .into_iter()
        .map(|(id, hit)| (id, hit.is_some()))
        .collect()
}

/// WSL 内批量只读核对指定 Antigravity 会话是否正被其他进程占用（检查 `presence/<id>.lock` 的共享 `flock` 与 `/proc/*/fd` 打开的 `.db`），
/// 返回每个会话命中的原因（`None` 表示空闲，`Some("presence_lock")` / `Some("wsl_proc_fd")` 表示被占用）；
/// 探测超时、命令失败或环境无效时返回 `None` 供调用方按三态（Free / Occupied / Unknown）处理。
#[allow(dead_code)]
pub(crate) async fn wsl_session_occupancy_detailed(
    distribution: &str,
    user: &str,
    native_ids: &[String],
) -> Option<std::collections::BTreeMap<String, Option<String>>> {
    wsl_session_occupancy_detailed_with_exempt(
        distribution,
        user,
        native_ids,
        &HashMap::new(),
        None,
    )
    .await
}

/// 带自家 WSL 共享宿主标识（`ELVES_ACP_CONN_ID`）豁免的 WSL 批量只读占用探测：
/// - `presence/<id>.lock` 的排他 `flock` 永不豁免；
/// - `/proc/<pid>/fd` 命中 `.db` 时，仅当目标会话存在 `exempt_host_ids`、持有进程为 `agy ... acp`（含包装脚本与自定义可执行文件名）
///   且 `/proc/<pid>/environ` 中的 `ELVES_ACP_CONN_ID` 精确命中该集合时才跳过，其余进程或读取失败一律按 Fail-Closed 记为 `"wsl_proc_fd"`。
pub(crate) async fn wsl_session_occupancy_detailed_with_exempt(
    distribution: &str,
    user: &str,
    native_ids: &[String],
    exempt_host_ids_by_native: &HashMap<String, Vec<String>>,
    executable: Option<&str>,
) -> Option<std::collections::BTreeMap<String, Option<String>>> {
    wsl_session_occupancy_detailed_with_exempt_mode(
        distribution,
        user,
        native_ids,
        exempt_host_ids_by_native,
        executable,
        false,
    )
    .await
}

/// WSL 只读外部占用探测脚本（共享锁探测 `presence/<id>.lock` + 扫描 `/proc/<pid>/fd` 精准豁免自家 `agy acp` 宿主）。
const WSL_OCCUPANCY_PYTHON_SCRIPT: &str = r#"import fcntl, json, os, sys
raw_in = sys.stdin.read().strip()
payload = json.loads(raw_in) if raw_in else {}
nids = payload.get("nids") or sys.argv[1:]
exempt = {k: set(v) for k, v in (payload.get("exempt") or {}).items() if v}
exe_name = (payload.get("exe") or "").strip().lower()
require_exempt_hit = bool(payload.get("requireExemptHit"))
states = dict.fromkeys(nids, None)
exempt_hits = set()
home = os.path.expanduser("~")
dirs = ("antigravity", "antigravity-cli", "antigravity-ide")
for nid in nids:
    for d in dirs:
        lp = os.path.join(home, ".gemini", d, "presence", nid + ".lock")
        if os.path.islink(lp):
            states[nid] = "presence_lock"
            break
        if os.path.exists(lp):
            try:
                fd = os.open(lp, os.O_RDONLY)
                try:
                    fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except BlockingIOError:
                    states[nid] = "presence_lock"
                finally:
                    os.close(fd)
            except FileNotFoundError:
                pass
            except OSError:
                states[nid] = "presence_lock"
targets = {
    os.path.realpath(os.path.join(home, ".gemini", d, "conversations", nid + suffix)): nid
    for nid in nids if states[nid] is None
    for d in dirs
    for suffix in (".db", ".db-wal", ".db-shm")
}
my_pid = str(os.getpid())
conn_cache = {}
SHELL_RUNNERS = {"sh", "bash", "dash", "zsh"}
NODE_RUNNERS = {"node", "nodejs"}
PY_RUNNERS = {"python", "python3"}
ALL_RUNNERS = {"env"} | SHELL_RUNNERS | NODE_RUNNERS | PY_RUNNERS
NODE_REJECT = {"-e", "--eval", "-p", "--print", "-c", "--check", "-r", "--require", "--import"}
PY_REJECT = {"-c", "-m"}
ENV_VALUE_FLAGS = {"-u", "--unset", "-C", "--chdir"}
def is_target_bin(arg):
    base = os.path.basename(arg).lower()
    if "agy" in base:
        return True
    return bool(exe_name and base == exe_name)
def skip_runner_flags(runner, argv, idx):
    # 安全跳过解释器非执行选项（如 `node --no-warnings`、`sh -e`、`python3 -u`、`env -u VAR`），
    # 同时显式拒绝代码求值/命令注入选项（`-c`/`-e`/`-p`/`-r`/`--import`/`-m`/`-S`），防止 MCP/工具子进程借环境变量绕过。
    if runner == "env":
        while idx < len(argv):
            a = argv[idx]
            if a == "--":
                return idx + 1
            if a in ("-S", "--split-string"):
                return None
            if a in ENV_VALUE_FLAGS:
                idx += 2
                continue
            if a.startswith("-") or "=" in a:
                idx += 1
                continue
            break
        return idx
    if runner in SHELL_RUNNERS:
        while idx < len(argv):
            a = argv[idx]
            if a == "--":
                return idx + 1
            if a in ("-c", "-s", "--command"):
                return None
            if a.startswith("-") and not a.startswith("--"):
                if "c" in a[1:] or "s" in a[1:]:
                    return None
                idx += 1
                continue
            if a.startswith("--"):
                idx += 1
                continue
            break
        return idx
    if runner in NODE_RUNNERS:
        while idx < len(argv):
            a = argv[idx]
            if a == "--":
                return idx + 1
            flag = a.split("=", 1)[0]
            if flag in NODE_REJECT:
                return None
            if a.startswith("-"):
                idx += 1
                continue
            break
        return idx
    if runner in PY_RUNNERS:
        while idx < len(argv):
            a = argv[idx]
            if a == "--":
                return idx + 1
            if a in PY_REJECT or a.startswith("-c") or a.startswith("-m"):
                return None
            if a in ("-W", "-X"):
                idx += 2
                continue
            if a.startswith("-W") or a.startswith("-X"):
                idx += 1
                continue
            if a.startswith("-") and not a.startswith("--"):
                if "c" in a[1:] or "m" in a[1:]:
                    return None
                idx += 1
                continue
            if a.startswith("--"):
                idx += 1
                continue
            break
        return idx
    return idx
def is_agy_acp_cmdline(argv):
    if not argv:
        return False
    if is_target_bin(argv[0]) and "acp" in argv[1:]:
        return True
    idx = 0
    hops = 0
    while idx < len(argv) and hops < 2:
        base = os.path.basename(argv[idx]).lower()
        if base not in ALL_RUNNERS:
            break
        nxt = skip_runner_flags(base, argv, idx + 1)
        if nxt is None or nxt >= len(argv):
            return False
        idx = nxt
        hops += 1
        if is_target_bin(argv[idx]) and "acp" in argv[idx + 1:]:
            return True
    return False
def proc_agy_acp_conn_id(pid):
    if pid in conn_cache:
        return conn_cache[pid]
    val = None
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as cf:
            argv = [a.decode("utf-8", "ignore") for a in cf.read().split(b"\x00") if a]
        if is_agy_acp_cmdline(argv):
            with open(f"/proc/{pid}/environ", "rb") as ef:
                for item in ef.read().split(b"\x00"):
                    if item.startswith(b"ELVES_ACP_CONN_ID="):
                        val = item.split(b"=", 1)[1].decode("utf-8", "ignore")
                        break
    except OSError:
        val = None
    conn_cache[pid] = val
    return val
for pid in os.listdir("/proc"):
    if not pid.isdigit() or pid == my_pid:
        continue
    fd_dir = f"/proc/{pid}/fd"
    try:
        for name in os.listdir(fd_dir):
            try:
                dest = os.path.realpath(os.readlink(os.path.join(fd_dir, name)))
                if dest in targets:
                    nid = targets[dest]
                    allowed = exempt.get(nid)
                    if allowed:
                        cid = proc_agy_acp_conn_id(pid)
                        if cid and cid in allowed:
                            exempt_hits.add(nid)
                            continue
                    states[nid] = "wsl_proc_fd"
            except OSError:
                continue
    except OSError:
        continue
if require_exempt_hit:
    for nid in nids:
        if states[nid] is None and nid not in exempt_hits:
            states[nid] = "unheld"
print(json.dumps(states))
"#;

/// 带 `require_exempt_hit` 选项的 WSL 占用探测：开启时要求目标会话至少被 1 个允许豁免的自家宿主握持 `.db` 句柄
/// 且无任何外部占用才返回 `None`（未命中豁免进程则返回 `"unheld"`），供 `delete_permanently` 精确核验子智能体归属。
pub(crate) async fn wsl_session_occupancy_detailed_with_exempt_mode(
    distribution: &str,
    user: &str,
    native_ids: &[String],
    exempt_host_ids_by_native: &HashMap<String, Vec<String>>,
    executable: Option<&str>,
    require_exempt_hit: bool,
) -> Option<std::collections::BTreeMap<String, Option<String>>> {
    if !cfg!(windows)
        || native_ids.is_empty() || native_ids.len() > 128
        || native_ids.iter().any(|id| !valid_native_id(id))
        || !super::super::preferences::valid_distribution_name(distribution)
        || user.is_empty()
        || user.contains('\0')
    {
        return None;
    }
    // 用户要求列表显示占用；每批最多 128 个、各不超过 128 字符的 ID，避免超过 Windows 命令行长度，并只扫描一次 /proc。
    // 使用 LOCK_SH（共享锁）探测 presence/<id>.lock：与外部排他锁互斥，并发只读探测之间互不撞锁；不创建锁、不读取正文或凭据，失败保持未知。
    const SCRIPT: &str = WSL_OCCUPANCY_PYTHON_SCRIPT;
    let exe_basename = executable
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.rsplit(['/', '\\']).next())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let stdin_json = serde_json::to_vec(&json!({
        "nids": native_ids,
        "exempt": exempt_host_ids_by_native,
        "exe": exe_basename,
        "requireExemptHit": require_exempt_hit,
    }))
    .ok()?;
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command
        .args([
            "--distribution",
            distribution,
            "--user",
            user,
            "--exec",
            "python3",
            "-c",
            SCRIPT,
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = command.spawn().ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let _ = stdin.write_all(&stdin_json).await;
        let _ = stdin.shutdown().await;
    }
    let Ok(Ok(output)) =
        tokio::time::timeout(std::time::Duration::from_secs(4), child.wait_with_output()).await
    else {
        return None;
    };
    output.status.success().then(|| serde_json::from_slice(&output.stdout).ok()).flatten()
}

const MAX_DISCOVERY_TITLE_CHARS: usize = 512;
const MAX_DISCOVERY_CWD_CHARS: usize = 4096;
const MAX_DISCOVERY_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_DISCOVERY_STDERR_BYTES: usize = 64 * 1024;

fn truncate_chars(input: &str, limit: usize) -> String {
    let trimmed = input.trim();
    if trimmed.chars().count() <= limit {
        trimmed.to_owned()
    } else {
        trimmed.chars().take(limit).collect()
    }
}

/// 从 `conversation_summaries.workspace_uris`（JSON 数组、单 JSON 字符串或裸 URI）提取首个工作区路径：
/// - 合法空 JSON 数组 `"[]"`、`"null"`、`"{}"` 返回空串，绝不把字面量 `"[]"` 当作 `cwd`；
/// - 统一交由 `projection::normalize_acp_cwd` 处理本机与 WSL 的 `file://` / `file://localhost/` / UNC / 百分号解码与 NUL 拦截。
fn extract_workspace_cwd(workspace_uris: &str, is_wsl: bool) -> String {
    let trimmed = workspace_uris.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let first_uri = match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Array(items)) => match items
            .into_iter()
            .find_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
        {
            Some(uri) => uri,
            None => return String::new(),
        },
        Ok(Value::String(s)) => s,
        Ok(_) => return String::new(),
        Err(_) => trimmed.to_owned(),
    };
    let normalized = super::projection::normalize_acp_cwd(&first_uri, is_wsl);
    if normalized.contains('\0') {
        return String::new();
    }
    truncate_chars(&normalized, MAX_DISCOVERY_CWD_CHARS)
}

/// 将 `conversation_summaries.last_modified_time` 规整为标准 RFC3339 字符串：
/// - 兼容 `YYYY-MM-DD HH:MM:SS[.f]+00:00`、`YYYY-MM-DD HH:MM:SS[.f] +0000 UTC`、无时区 UTC、小写 `t` 分隔、±HHMM / ±HH 偏移及 Unix 秒/毫秒数字；
/// - 明确过滤 Go 零值时间（`0001-01-01...`）与非正纪元时间戳，避免被下游误用或触发 `now_ms()` 伪置顶。
fn normalize_summary_timestamp(raw: &str) -> String {
    use chrono::Datelike;

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // 兼容部分 SQLite 版本或自定义工具写入的纯数字 Unix 时间戳（秒或毫秒）。
    if trimmed.bytes().all(|b| b.is_ascii_digit())
        && let Ok(num) = trimmed.parse::<i64>()
    {
        let dt = if num >= 100_000_000_000 {
            chrono::DateTime::<chrono::Utc>::from_timestamp_millis(num)
        } else {
            chrono::DateTime::<chrono::Utc>::from_timestamp(num, 0)
        };
        return dt
            .filter(|dt| dt.year() > 1 && dt.timestamp_millis() > 0)
            .map(|dt| dt.to_rfc3339())
            .unwrap_or_default();
    }

    // 剥离 Go `time.Time.String()` 末尾可能附带的时区缩写或 monotonic 后缀（如 ` +0000 UTC`、` +0800 CST m=+0.1`）。
    let mut cleaned = trimmed.to_owned();
    if cleaned.len() > 10 && matches!(cleaned.as_bytes()[10], b' ' | b't' | b'T') {
        cleaned.replace_range(10..11, "T");
    }
    // 处理 `2026-11-23T04:17:51.228 +0000 UTC` 形态：合并时间与偏移之间的空格并丢弃偏移后的附加标记。
    if cleaned.len() > 11 && cleaned.as_bytes()[10] == b'T' {
        let mut parts = cleaned[11..].split_whitespace();
        let time_core = parts.next().unwrap_or("");
        if let Some(second) = parts.next()
            && (second.starts_with('+') || second.starts_with('-'))
        {
            cleaned = format!("{}T{}{}", &cleaned[..10], time_core, second);
        } else {
            cleaned = format!("{}T{}", &cleaned[..10], time_core);
        }
        let time_part = &cleaned[11..];
        let tz_pos = time_part.rfind(['+', '-']);
        if time_part.ends_with('Z') || time_part.ends_with('z') {
            if time_part.ends_with('z') {
                cleaned.pop();
                cleaned.push('Z');
            }
        } else if let Some(rel) = tz_pos {
            let tz = &time_part[rel..];
            if tz.len() == 5 && tz[1..].bytes().all(|b| b.is_ascii_digit()) {
                // ±HHMM -> ±HH:MM
                let abs = 11 + rel;
                cleaned = format!("{}{}:{}", &cleaned[..abs + 3], "", &cleaned[abs + 3..]);
            } else if tz.len() == 3 && tz[1..].bytes().all(|b| b.is_ascii_digit()) {
                // ±HH -> ±HH:00
                cleaned.push_str(":00");
            }
        } else {
            cleaned.push('Z');
        }
    }
    chrono::DateTime::parse_from_rfc3339(&cleaned)
        .ok()
        .filter(|dt| dt.year() > 1 && dt.timestamp_millis() > 0)
        .map(|dt| dt.to_rfc3339())
        .unwrap_or_default()
}

fn sqlite_discovery_uri(path: &Path, immutable: bool) -> anyhow::Result<String> {
    let raw = path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Antigravity 会话索引路径编码无效"))?;
    #[cfg(windows)]
    let normalized = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!("//{}", unc.replace('\\', "/"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.replace('\\', "/")
    } else {
        raw.replace('\\', "/")
    };
    #[cfg(not(windows))]
    let normalized = raw.to_owned();
    let mut encoded = String::with_capacity(normalized.len() + 36);
    if normalized.starts_with("//") {
        encoded.push_str("file:");
    } else if normalized.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }
    for ch in normalized.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3F"),
            '#' => encoded.push_str("%23"),
            _ => encoded.push(ch),
        }
    }
    encoded.push_str(if immutable {
        "?mode=ro&immutable=1"
    } else {
        "?mode=ro"
    });
    Ok(encoded)
}

fn sql_value_to_string(val: rusqlite::types::ValueRef<'_>) -> String {
    match val {
        rusqlite::types::ValueRef::Null => String::new(),
        rusqlite::types::ValueRef::Text(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        rusqlite::types::ValueRef::Integer(i) => i.to_string(),
        rusqlite::types::ValueRef::Real(f) => f.to_string(),
        rusqlite::types::ValueRef::Blob(_) => String::new(),
    }
}

fn sql_value_to_i64(val: rusqlite::types::ValueRef<'_>) -> i64 {
    match val {
        rusqlite::types::ValueRef::Integer(i) => i,
        rusqlite::types::ValueRef::Real(f) => f as i64,
        rusqlite::types::ValueRef::Text(bytes) => std::str::from_utf8(bytes)
            .ok()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0),
        _ => 0,
    }
}

/// 会话发现要扫描的产品数据目录，顺序即同一会话重复出现时的优先顺序（与 `detect_session_app_data_dir` 一致）。
/// 用户要求（AGY-002）：AGY 实例的会话来自 `agy` CLI、桌面 App 与 IDE 三个产品目录，三者都要被发现；
/// 发现入口改成本地只读索引（2026-12-02）后曾只读 CLI 目录，导致 App 独有的会话进不了列表。
const DISCOVERY_PRODUCTS: [&str; 3] = ["antigravity-cli", "antigravity", "antigravity-ide"];

/// 一次发现的结果：`sessions` 为已去重的会话，`errors` 为读取失败的目录及原因。
/// 单个目录读取失败（例如 App 正在运行而锁库）不能让其余目录的会话停止更新，也不能被吞掉：
/// 调用方须把 `errors` 记入发现错误状态与诊断日志。
#[derive(Debug, Default)]
pub(crate) struct DiscoveryOutcome {
    pub sessions: Vec<Value>,
    pub errors: Vec<String>,
}

fn entry_updated_ms(entry: &Value) -> i64 {
    entry["updatedAt"]
        .as_str()
        .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
        .map_or(0, |dt| dt.timestamp_millis())
}

/// 同一会话 ID 出现在多个摘要库（跨产品副本）时只保留一条：更新时间较新的优先，相同则保留先出现的。
pub(crate) fn merge_discovery_entries(entries: Vec<Value>) -> Vec<Value> {
    let mut merged: Vec<Value> = Vec::with_capacity(entries.len());
    let mut position: HashMap<String, usize> = HashMap::new();
    for entry in entries {
        let Some(id) = entry["sessionId"].as_str().map(str::to_owned) else {
            continue;
        };
        match position.get(&id) {
            Some(&index) => {
                if entry_updated_ms(&entry) > entry_updated_ms(&merged[index]) {
                    merged[index] = entry;
                }
            }
            None => {
                position.insert(id, merged.len());
                merged.push(entry);
            }
        }
    }
    merged
}

/// 本机纯只读发现 Antigravity 原生顶层会话（CLI、桌面 App、IDE 三个产品目录）：
/// 用户要求（2026-12-02）与 Claude 对齐，会话发现仅走本地只读逻辑，绝不冷启动 `agy acp`、不拉起 MCP、不复用任何活跃会话连接。
/// 每个产品目录的摘要库单独读取，会话的归属目录以摘要行声明的 `app_data_dir` 为准（为空则取所在摘要库的目录），
/// 并以归属目录下 `conversations/<id>.{db,pb}` 在盘存在为收录条件——摘要库里有大量没有对话文件的残留行，不能只看摘要行。
pub(crate) fn discover_local_sessions(gemini_root: &Path) -> anyhow::Result<DiscoveryOutcome> {
    let mut outcome = DiscoveryOutcome::default();
    if !gemini_root.is_absolute() {
        return Ok(outcome);
    }
    let mut entries = Vec::new();
    for product in DISCOVERY_PRODUCTS {
        match discover_product_sessions(gemini_root, product) {
            Ok(found) => entries.extend(found),
            Err(err) => outcome.errors.push(format!("{product}：{err:#}")),
        }
    }
    outcome.sessions = merge_discovery_entries(entries);
    Ok(outcome)
}

/// 读取单个产品目录的摘要库：
/// 1. 逐级校验主库与 `-wal`/`-shm` 旁路文件非符号链接/NTFS Junction；无活跃 WAL/SHM 时以 `immutable=1` 打开避免写入或生成 `-shm`；
/// 2. 先查 `PRAGMA table_info` 适配列演进，将 `COALESCE` 过滤下推至 SQL `WHERE`（在 `LIMIT 2000` 之前），并按行容错解码；
/// 3. 先查库得到有序候选集，再逐条经 `safe_descendant_path` 核对归属目录下的对话文件在盘存在，避免无序目录预扫截断丢失最新会话。
fn discover_product_sessions(
    gemini_root: &Path,
    product: &'static str,
) -> anyhow::Result<Vec<Value>> {
    let Some((db_path, db_meta)) =
        safe_descendant_path(gemini_root, &[product, "conversation_summaries.db"])
    else {
        return Ok(Vec::new());
    };
    if !db_meta.is_file() {
        return Ok(Vec::new());
    }
    // 校验 SQLite WAL 旁路文件（-wal/-shm）：若存在必须是普通文件且非符号链接/Junction，否则拒绝打开。
    let mut has_active_wal_or_shm = false;
    for sidecar in ["conversation_summaries.db-wal", "conversation_summaries.db-shm"] {
        let side_path = db_path.parent().unwrap_or(gemini_root).join(sidecar);
        match std::fs::symlink_metadata(&side_path) {
            Ok(_) => {
                let Some((_, meta)) = safe_descendant_path(gemini_root, &[product, sidecar]) else {
                    return Ok(Vec::new());
                };
                if !meta.is_file() {
                    return Ok(Vec::new());
                }
                if sidecar.ends_with("-shm") || meta.len() > 0 {
                    has_active_wal_or_shm = true;
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Ok(Vec::new()),
        }
    }

    let uri = sqlite_discovery_uri(&db_path, !has_active_wal_or_shm)?;
    let conn = rusqlite::Connection::open_with_flags(
        uri,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            | rusqlite::OpenFlags::SQLITE_OPEN_URI
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(500));
    let _ = conn.pragma_update(None, "query_only", true);
    let table_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries')",
        [],
        |row| row.get::<_, i64>(0),
    )? != 0;
    if !table_exists {
        return Ok(Vec::new());
    }
    let mut cols = std::collections::HashSet::new();
    {
        let mut info = conn.prepare("PRAGMA table_info(conversation_summaries)")?;
        let mut rows = info.query([])?;
        while let Some(row) = rows.next()? {
            if let Ok(name) = row.get::<_, String>(1) {
                cols.insert(name);
            }
        }
    }
    if !cols.contains("conversation_id") {
        return Ok(Vec::new());
    }
    let col_or = |name: &'static str, fallback: &'static str| -> &'static str {
        if cols.contains(name) { name } else { fallback }
    };
    let title_expr = col_or("title", "''");
    let preview_expr = col_or("preview", "''");
    let step_expr = col_or("step_count", "0");
    let lmt_expr = col_or("last_modified_time", "''");
    let uris_expr = col_or("workspace_uris", "''");
    let parent_expr = col_or("parent_conversation_id", "''");
    let depth_expr = col_or("nesting_depth", "0");
    let app_dir_expr = col_or("app_data_dir", "''");
    let sql = format!(
        "SELECT conversation_id, {title_expr}, {preview_expr}, {step_expr}, {lmt_expr}, {uris_expr}, {app_dir_expr} \
         FROM conversation_summaries \
         WHERE COALESCE({parent_expr}, '') = '' \
           AND COALESCE({depth_expr}, 0) = 0 \
           AND (TRIM(COALESCE({title_expr}, '')) != '' OR TRIM(COALESCE({preview_expr}, '')) != '' OR COALESCE({step_expr}, 0) > 0) \
         ORDER BY {lmt_expr} DESC \
         LIMIT 2000"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    let mut sessions = Vec::new();
    while let Some(row) = rows.next()? {
        let Ok(cid_ref) = row.get_ref(0) else {
            continue;
        };
        let cid = sql_value_to_string(cid_ref);
        if !valid_native_id(&cid) {
            continue;
        }
        // 归属目录：摘要行声明了合法产品目录就以它为准，为空则取所在摘要库的目录；声明了未知目录的行不收录。
        let declared = row.get_ref(6).map(sql_value_to_string).unwrap_or_default();
        let owner = if declared.trim().is_empty() {
            product
        } else {
            let Some(owner) = DISCOVERY_PRODUCTS
                .iter()
                .copied()
                .find(|candidate| *candidate == declared.trim())
            else {
                continue;
            };
            owner
        };
        // 按需校验归属目录下的轨迹文件在盘存在且非符号链接/Junction，彻底消除无序目录预扫截断问题。
        let on_disk = [format!("{cid}.db"), format!("{cid}.pb")]
            .iter()
            .any(|file| {
                safe_descendant_path(gemini_root, &[owner, "conversations", file])
                    .is_some_and(|(_, meta)| meta.is_file())
            });
        if !on_disk {
            continue;
        }
        let raw_title = row.get_ref(1).map(sql_value_to_string).unwrap_or_default();
        let raw_preview = row.get_ref(2).map(sql_value_to_string).unwrap_or_default();
        let step_count = row.get_ref(3).map(sql_value_to_i64).unwrap_or(0);
        let title = if !raw_title.trim().is_empty() {
            truncate_chars(&raw_title, MAX_DISCOVERY_TITLE_CHARS)
        } else {
            truncate_chars(&raw_preview, MAX_DISCOVERY_TITLE_CHARS)
        };
        if title.is_empty() && step_count <= 0 {
            continue;
        }
        let lmt = row.get_ref(4).map(sql_value_to_string).unwrap_or_default();
        let workspace_uris = row.get_ref(5).map(sql_value_to_string).unwrap_or_default();
        sessions.push(json!({
            "sessionId": cid,
            "cwd": extract_workspace_cwd(&workspace_uris, false),
            "title": title,
            "updatedAt": normalize_summary_timestamp(&lmt),
        }));
    }
    Ok(sessions)
}

/// 计算 `conversation_summaries.db` 及 `-wal` 旁路文件的元数据水位签名（仅 `symlink_metadata`，绝不打开 SQLite），
/// 供子代理发现缓存在父会话空闲后及时感知晚到的 `run_workflow` 摘要库落盘。无摘要库文件时返回 `0`。
pub(super) fn probe_summary_db_watermark(gemini_root: &Path) -> u64 {
    use std::hash::{Hash, Hasher};
    if !gemini_root.is_absolute() {
        return 0;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let mut found_any = false;
    for product in DISCOVERY_PRODUCTS {
        for name in ["conversation_summaries.db", "conversation_summaries.db-wal"] {
            let path = gemini_root.join(product).join(name);
            if let Ok(meta) = std::fs::symlink_metadata(&path)
                && !is_symlink_or_reparse(&meta)
                && meta.is_file()
            {
                found_any = true;
                product.hash(&mut hasher);
                name.hash(&mut hasher);
                meta.len().hash(&mut hasher);
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .and_then(|d| u64::try_from(d.as_millis()).ok())
                    .unwrap_or(0);
                mtime_ms.hash(&mut hasher);
            }
        }
    }
    if !found_any {
        0
    } else {
        hasher.finish().max(1)
    }
}

fn summary_child_has_on_disk_files(gemini_root: &Path, owner: &str, cid: &str) -> bool {
    let conv_exists = [format!("{cid}.db"), format!("{cid}.pb")].iter().any(|file| {
        safe_descendant_path(gemini_root, &[owner, "conversations", file])
            .is_some_and(|(_, meta)| meta.is_file())
    });
    if conv_exists {
        return true;
    }
    ["transcript_full.jsonl", "transcript.jsonl"].iter().any(|file| {
        safe_descendant_path(
            gemini_root,
            &[owner, "brain", cid, ".system_generated", "logs", file],
        )
        .is_some_and(|(_, meta)| meta.is_file())
    })
}

pub(super) struct SummaryChildrenLookup {
    pub children: Vec<(String, String, u64)>,
    pub incomplete: bool,
}

/// 只读查询本机 `conversation_summaries.db` 中归属于 `parent_native_id` 的直接子会话（供 `agy 1.5.22` `run_workflow` 等
/// 通过 `parent_conversation_id` 关联到父会话的工作子代理发现使用）。
/// 绝不修改数据库，严格复用 `discover_product_sessions` 的 `-wal`/`-shm` 旁路安全校验与 `app_data_dir` + 在盘文件校验，
/// 跳过无本地文件的残留幽灵行；若存在非空摘要库却因锁库或读异常失败，返回 `incomplete = true` 避免不完整结果写入缓存；
/// WSL 实例必须走 `wsl_find_summary_children`，禁止经 Windows 9P 直接打开 WAL SQLite。
pub(super) fn find_summary_children(
    gemini_root: &Path,
    parent_native_id: &str,
) -> SummaryChildrenLookup {
    if !gemini_root.is_absolute() || !valid_native_id(parent_native_id) {
        return SummaryChildrenLookup {
            children: Vec::new(),
            incomplete: false,
        };
    }
    let mut by_id: BTreeMap<String, (String, u64)> = BTreeMap::new();
    let mut incomplete = false;
    for product in DISCOVERY_PRODUCTS {
        let (db_path, meta) = match safe_descendant_path_checked(
            gemini_root,
            &[product, "conversation_summaries.db"],
        ) {
            Ok(Some(found)) => found,
            Ok(None) => continue,
            Err(_) => {
                incomplete = true;
                continue;
            }
        };
        if !meta.is_file() || meta.len() == 0 {
            continue;
        }
        // 与 discover_product_sessions 保持完全一致的 WAL 旁路安全校验：
        // - 存在 -wal/-shm 且为符号链接/Junction/非普通文件/读取失败时拒绝打开该库；
        // - 存在 -shm（哪怕 0 字节）或非空 -wal 时一律视为活跃 WAL，不得使用 immutable=1。
        let mut has_active_wal_or_shm = false;
        let mut sidecar_unsafe = false;
        for sidecar in ["conversation_summaries.db-wal", "conversation_summaries.db-shm"] {
            let side_path = db_path.parent().unwrap_or(gemini_root).join(sidecar);
            match std::fs::symlink_metadata(&side_path) {
                Ok(_) => {
                    let Some((_, m)) = safe_descendant_path(gemini_root, &[product, sidecar]) else {
                        sidecar_unsafe = true;
                        break;
                    };
                    if !m.is_file() {
                        sidecar_unsafe = true;
                        break;
                    }
                    if sidecar.ends_with("-shm") || m.len() > 0 {
                        has_active_wal_or_shm = true;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {
                    sidecar_unsafe = true;
                    break;
                }
            }
        }
        if sidecar_unsafe {
            incomplete = true;
            continue;
        }
        let Ok(uri) = sqlite_discovery_uri(&db_path, !has_active_wal_or_shm) else {
            incomplete = true;
            continue;
        };
        let Ok(conn) = rusqlite::Connection::open_with_flags(
            uri,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                | rusqlite::OpenFlags::SQLITE_OPEN_URI
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            incomplete = true;
            continue;
        };
        let _ = conn.busy_timeout(std::time::Duration::from_millis(300));
        let _ = conn.pragma_update(None, "query_only", true);
        let mut cols = std::collections::HashSet::new();
        let mut pragma_failed = false;
        match conn.prepare("PRAGMA table_info(conversation_summaries)") {
            Ok(mut info) => match info.query([]) {
                Ok(mut rows) => loop {
                    match rows.next() {
                        Ok(Some(row)) => {
                            if let Ok(name) = row.get::<_, String>(1) {
                                cols.insert(name);
                            }
                        }
                        Ok(None) => break,
                        Err(_) => {
                            pragma_failed = true;
                            break;
                        }
                    }
                },
                Err(_) => pragma_failed = true,
            },
            Err(_) => pragma_failed = true,
        }
        if pragma_failed {
            incomplete = true;
            continue;
        }
        if !cols.contains("conversation_id") || !cols.contains("parent_conversation_id") {
            continue;
        }
        let title_expr = if cols.contains("title") { "title" } else { "''" };
        let preview_expr = if cols.contains("preview") { "preview" } else { "''" };
        let lmt_expr = if cols.contains("last_modified_time") {
            "last_modified_time"
        } else {
            "''"
        };
        let app_dir_expr = if cols.contains("app_data_dir") {
            "app_data_dir"
        } else {
            "''"
        };
        let sql = format!(
            "SELECT conversation_id, {title_expr}, {preview_expr}, {lmt_expr}, {app_dir_expr} \
             FROM conversation_summaries \
             WHERE parent_conversation_id = ?1 \
             ORDER BY {lmt_expr} DESC \
             LIMIT 64"
        );
        let Ok(mut stmt) = conn.prepare(&sql) else {
            incomplete = true;
            continue;
        };
        let Ok(mut rows) = stmt.query(rusqlite::params![parent_native_id]) else {
            incomplete = true;
            continue;
        };
        loop {
            let row = match rows.next() {
                Ok(Some(row)) => row,
                Ok(None) => break,
                Err(_) => {
                    incomplete = true;
                    break;
                }
            };
            let Ok(cid_ref) = row.get_ref(0) else {
                continue;
            };
            let cid = sql_value_to_string(cid_ref);
            if !valid_native_id(&cid) || cid == parent_native_id {
                continue;
            }
            let declared = row.get_ref(4).map(sql_value_to_string).unwrap_or_default();
            let owner = if declared.trim().is_empty() {
                product
            } else {
                let Some(owner) = DISCOVERY_PRODUCTS
                    .iter()
                    .copied()
                    .find(|candidate| *candidate == declared.trim())
                else {
                    continue;
                };
                owner
            };
            // 仅收录在盘仍存在真实会话或转录文件的子会话，过滤摘要库中的已删残留幽灵行。
            if !summary_child_has_on_disk_files(gemini_root, owner, &cid) {
                continue;
            }
            let raw_title = row.get_ref(1).map(sql_value_to_string).unwrap_or_default();
            let raw_preview = row.get_ref(2).map(sql_value_to_string).unwrap_or_default();
            let title = if !raw_title.trim().is_empty() {
                truncate_chars(&raw_title, MAX_DISCOVERY_TITLE_CHARS)
            } else {
                truncate_chars(&raw_preview, MAX_DISCOVERY_TITLE_CHARS)
            };
            let lmt = row.get_ref(3).map(sql_value_to_string).unwrap_or_default();
            let ts_ms = {
                let norm = normalize_summary_timestamp(&lmt);
                chrono::DateTime::parse_from_rfc3339(&norm)
                    .ok()
                    .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                    .unwrap_or(0)
            };
            by_id
                .entry(cid)
                .and_modify(|(existing_title, existing_ts)| {
                    if ts_ms >= *existing_ts {
                        *existing_ts = ts_ms;
                        if !title.is_empty() {
                            *existing_title = title.clone();
                        }
                    } else if existing_title.is_empty() && !title.is_empty() {
                        *existing_title = title.clone();
                    }
                })
                .or_insert((title, ts_ms));
        }
    }
    let mut out: Vec<(String, String, u64)> = by_id
        .into_iter()
        .map(|(cid, (title, ts_ms))| (cid, title, ts_ms))
        .collect();
    out.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
    SummaryChildrenLookup {
        children: out,
        incomplete,
    }
}

/// WSL 内纯只读批量查询 `conversation_summaries.db` 中归属于 `root_parent_native_id` 的后代子会话树
/// （单次无窗口 `python3` 调用完成最多 4 层 / 64 条 BFS），彻底避免 Windows 跨 9P 直接打开 WAL SQLite。
/// 返回 `Some((tree, incomplete))`；命令超时/解析失败返回 `None`。
pub(super) async fn wsl_find_summary_children(
    distribution: &str,
    user: &str,
    root_parent_native_id: &str,
) -> Option<(BTreeMap<String, Vec<(String, String, u64)>>, bool)> {
    use tokio::io::AsyncReadExt;

    if !cfg!(windows)
        || !valid_native_id(root_parent_native_id)
        || !super::super::preferences::valid_distribution_name(distribution)
        || !valid_wsl_username(user)
    {
        return None;
    }
    const SCRIPT: &str = r#"import collections, json, os, pathlib, re, sqlite3, stat, sys
root_parent = sys.argv[1] if len(sys.argv) > 1 else ""
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
PRODUCTS = ("antigravity-cli", "antigravity", "antigravity-ide")
if not ID_RE.match(root_parent):
    print(json.dumps({"children": {}, "incomplete": False}))
    sys.exit(0)
home = os.path.expanduser("~")
gemini_root = os.path.realpath(os.path.join(home, ".gemini"))

def safe_inside(base, target):
    if os.path.islink(target):
        return False
    real = os.path.realpath(target)
    return real == base or real.startswith(base + os.sep)

def to_str(v):
    if v is None or isinstance(v, (bytes, bytearray)):
        return ""
    return v if isinstance(v, str) else str(v)

def has_on_disk(owner, cid):
    try:
        conv_dir = os.path.join(gemini_root, owner, "conversations")
        for ext in (".db", ".pb"):
            fp = os.path.join(conv_dir, cid + ext)
            if os.path.lexists(fp) and safe_inside(conv_dir, fp) and os.path.isfile(fp):
                return True
        logs_dir = os.path.join(gemini_root, owner, "brain", cid, ".system_generated", "logs")
        for name in ("transcript_full.jsonl", "transcript.jsonl"):
            fp = os.path.join(logs_dir, name)
            if os.path.lexists(fp) and safe_inside(gemini_root, fp) and os.path.isfile(fp):
                return True
    except OSError:
        return False
    return False

conns = []
had_error = False
try:
    for product in PRODUCTS:
        prod_dir = os.path.join(gemini_root, product)
        db_path = os.path.join(prod_dir, "conversation_summaries.db")
        try:
            p_lst = os.lstat(prod_dir)
        except FileNotFoundError:
            continue
        except OSError:
            had_error = True
            continue
        if stat.S_ISLNK(p_lst.st_mode) or not stat.S_ISDIR(p_lst.st_mode):
            continue
        try:
            if not safe_inside(gemini_root, prod_dir):
                continue
            d_lst = os.lstat(db_path)
        except FileNotFoundError:
            continue
        except OSError:
            had_error = True
            continue
        if stat.S_ISLNK(d_lst.st_mode) or not stat.S_ISREG(d_lst.st_mode) or d_lst.st_size == 0:
            continue
        try:
            if not safe_inside(gemini_root, db_path):
                continue
        except OSError:
            had_error = True
            continue
        has_active = False
        unsafe = False
        for side in ("conversation_summaries.db-wal", "conversation_summaries.db-shm"):
            sp = os.path.join(prod_dir, side)
            try:
                s_lst = os.lstat(sp)
            except FileNotFoundError:
                continue
            except OSError:
                unsafe = True
                break
            try:
                if stat.S_ISLNK(s_lst.st_mode) or not stat.S_ISREG(s_lst.st_mode) or not safe_inside(gemini_root, sp):
                    unsafe = True
                    break
            except OSError:
                unsafe = True
                break
            if side.endswith("-shm") or s_lst.st_size > 0:
                has_active = True
        if unsafe:
            had_error = True
            continue
        uri = pathlib.Path(db_path).as_uri() + ("?mode=ro" if has_active else "?mode=ro&immutable=1")
        try:
            con = sqlite3.connect(uri, uri=True, timeout=0.3)
            con.execute("PRAGMA query_only = ON")
            cols = {r[1] for r in con.execute("PRAGMA table_info(conversation_summaries)").fetchall() if len(r) > 1}
            if "conversation_id" not in cols or "parent_conversation_id" not in cols:
                con.close()
                continue
            t_col = "title" if "title" in cols else "''"
            p_col = "preview" if "preview" in cols else "''"
            m_col = "last_modified_time" if "last_modified_time" in cols else "''"
            a_col = "app_data_dir" if "app_data_dir" in cols else "''"
            sql = (f"SELECT conversation_id, {t_col}, {p_col}, {m_col}, {a_col} "
                   f"FROM conversation_summaries WHERE parent_conversation_id = ? "
                   f"ORDER BY {m_col} DESC LIMIT 64")
            conns.append((product, con, sql))
        except Exception:
            had_error = True
            continue

    tree = {}
    visited = {root_parent}
    queue = collections.deque([(root_parent, 0)])
    total = 0
    while queue and total < 64:
        parent_id, depth = queue.popleft()
        if depth >= 4:
            continue
        found = {}
        for product, con, sql in conns:
            try:
                rows = con.execute(sql, (parent_id,)).fetchall()
            except Exception:
                had_error = True
                continue
            for cid, title, preview, lmt, declared in rows:
                cid = to_str(cid)
                if not ID_RE.match(cid) or cid == parent_id:
                    continue
                declared = to_str(declared).strip()
                owner = product if not declared else (declared if declared in PRODUCTS else None)
                if owner is None or not has_on_disk(owner, cid):
                    continue
                t = (to_str(title).strip() or to_str(preview).strip())[:512]
                m = to_str(lmt)[:128]
                prev = found.get(cid)
                if prev is None or m >= prev["lastModifiedTime"]:
                    found[cid] = {"id": cid, "title": t or (prev["title"] if prev else ""), "lastModifiedTime": m}
                elif not prev["title"] and t:
                    prev["title"] = t
        if found:
            items = list(found.values())
            tree[parent_id] = items
            for item in items:
                cid = item["id"]
                if cid not in visited and total < 64:
                    visited.add(cid)
                    total += 1
                    queue.append((cid, depth + 1))
    print(json.dumps({"children": tree, "incomplete": had_error}, ensure_ascii=False))
finally:
    for _, con, _ in conns:
        try:
            con.close()
        except Exception:
            pass
"#;
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command
        .args([
            "--distribution",
            distribution,
            "--user",
            user,
            "--cd",
            "~",
            "--exec",
            "python3",
            "-c",
            SCRIPT,
            root_parent_native_id,
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let read_io = async {
        let mut out = Vec::new();
        let mut overflow = false;
        let mut chunk = [0u8; 4096];
        const MAX_BYTES: usize = 512 * 1024;
        loop {
            let n = stdout.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            let room = MAX_BYTES.saturating_sub(out.len());
            if room > 0 {
                out.extend_from_slice(&chunk[..n.min(room)]);
            }
            if n > room {
                overflow = true;
            }
        }
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, out, overflow))
    };
    let (status, out_buf, overflow) =
        match tokio::time::timeout(std::time::Duration::from_secs(4), read_io).await {
            Ok(Ok(res)) => res,
            _ => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                return None;
            }
        };
    if overflow || !status.success() {
        return None;
    }
    let parsed: Value = serde_json::from_slice(&out_buf).ok()?;
    let obj = parsed.get("children")?.as_object()?;
    let incomplete = parsed["incomplete"].as_bool().unwrap_or(false);
    let mut result: BTreeMap<String, Vec<(String, String, u64)>> = BTreeMap::new();
    for (parent_id, entries) in obj {
        if !valid_native_id(parent_id) {
            continue;
        }
        let mut list = Vec::new();
        for item in entries.as_array().into_iter().flatten() {
            let Some(cid) = item["id"].as_str().filter(|id| valid_native_id(id)) else {
                continue;
            };
            let title = truncate_chars(item["title"].as_str().unwrap_or(""), MAX_DISCOVERY_TITLE_CHARS);
            let raw_lmt = item["lastModifiedTime"].as_str().unwrap_or("");
            let ts_ms = {
                let norm = normalize_summary_timestamp(raw_lmt);
                chrono::DateTime::parse_from_rfc3339(&norm)
                    .ok()
                    .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                    .unwrap_or(0)
            };
            list.push((cid.to_owned(), title, ts_ms));
        }
        list.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
        result.insert(parent_id.clone(), list);
    }
    Some((result, incomplete))
}

fn valid_wsl_username(user: &str) -> bool {
    !user.is_empty()
        && user.len() <= 64
        && !user.starts_with('-')
        && user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

/// WSL 内纯只读发现 Antigravity 原生顶层会话：
/// 在目标发行版与用户内经无窗口轻量只读 `python3` 查询 `~/.gemini/` 下 CLI、桌面 App、IDE 三个产品目录的
/// `conversation_summaries.db`（归属规则与 `discover_local_sessions` 一致，两处必须同步修改），
/// 避免 Windows 跨 9P 直接打开 WAL SQLite，同时绝不启动 `agy acp`、不拉起 MCP、不触碰凭据或网络；
/// 原始 `workspaceUris` 与 `lastModifiedTime` 回传给 Rust 统一解析，并对 stdout/stderr 实施有界读取防 OOM；
/// 单个产品目录读取失败只记入 `errors`，其余目录的会话照常返回。
pub(crate) async fn discover_wsl_sessions(
    distribution: &str,
    user: &str,
) -> anyhow::Result<DiscoveryOutcome> {
    use tokio::io::AsyncReadExt;

    anyhow::ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
    anyhow::ensure!(
        super::super::preferences::valid_distribution_name(distribution)
            && valid_wsl_username(user),
        "Antigravity WSL 配置无效"
    );
    const SCRIPT: &str = include_str!("wsl_discover.py");
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command
        .args([
            "--distribution",
            distribution,
            "--user",
            user,
            "--cd",
            "~",
            "--exec",
            "python3",
            "-c",
            SCRIPT,
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn()?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow::anyhow!("WSL 只读发现 stdout 不可用"))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| anyhow::anyhow!("WSL 只读发现 stderr 不可用"))?;

    let read_io = async {
        let mut out_buf = Vec::new();
        let mut err_buf = Vec::new();
        let mut out_reader = (&mut stdout).take((MAX_DISCOVERY_STDOUT_BYTES + 1) as u64);
        let mut err_reader = (&mut stderr).take(MAX_DISCOVERY_STDERR_BYTES as u64);
        let (out_res, err_res) = tokio::join!(
            out_reader.read_to_end(&mut out_buf),
            err_reader.read_to_end(&mut err_buf)
        );
        out_res?;
        err_res?;
        let status = child.wait().await?;
        Ok::<_, anyhow::Error>((status, out_buf, err_buf))
    };
    let (status, out_buf, err_buf) =
        match tokio::time::timeout(std::time::Duration::from_secs(5), read_io).await {
            Ok(Ok(res)) => res,
            Ok(Err(err)) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                return Err(err);
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                anyhow::bail!("WSL Antigravity 只读会话发现超时");
            }
        };
    if out_buf.len() > MAX_DISCOVERY_STDOUT_BYTES {
        anyhow::bail!("WSL Antigravity 只读会话发现输出超过 4 MiB 上限");
    }
    if !status.success() {
        let stderr_text = String::from_utf8_lossy(&err_buf);
        anyhow::bail!(
            "WSL Antigravity 只读会话发现失败：{}",
            stderr_text.trim().chars().take(240).collect::<String>()
        );
    }
    let parsed: Value = serde_json::from_slice(&out_buf)?;
    let raw_rows: Vec<Value> = parsed["sessions"].as_array().cloned().unwrap_or_default();
    let errors: Vec<String> = parsed["errors"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let mut sessions = Vec::with_capacity(raw_rows.len());
    for row in raw_rows {
        let Some(cid) = row["sessionId"].as_str().filter(|id| valid_native_id(id)) else {
            continue;
        };
        let title = truncate_chars(row["title"].as_str().unwrap_or(""), MAX_DISCOVERY_TITLE_CHARS);
        let raw_uris = row["workspaceUris"].as_str().unwrap_or("");
        let raw_lmt = row["lastModifiedTime"].as_str().unwrap_or("");
        sessions.push(json!({
            "sessionId": cid,
            "cwd": extract_workspace_cwd(raw_uris, true),
            "title": title,
            "updatedAt": normalize_summary_timestamp(raw_lmt),
        }));
    }
    Ok(DiscoveryOutcome {
        sessions: merge_discovery_entries(sessions),
        errors,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TranscriptProbe {
    Found(PathBuf, u64, u64),
    NotFound,
    TooLarge,
}

#[derive(Debug)]
pub(crate) enum SubagentTranscriptRead {
    Ok(LocalTranscript),
    NotFound,
    TooLarge,
    IoError,
}

/// 探测某原生会话 ID 对应的本地 JSONL 转录文件状态，区分不存在与超过 32 MiB 上限。
pub(crate) fn probe_local_transcript_file(gemini_root: &Path, native_id: &str) -> TranscriptProbe {
    if let Some((path, mtime_ms, len)) =
        find_transcript_file(gemini_root, native_id, Some(MAX_TRANSCRIPT_BYTES))
    {
        return TranscriptProbe::Found(path, mtime_ms, len);
    }
    if find_transcript_file(gemini_root, native_id, None).is_some() {
        return TranscriptProbe::TooLarge;
    }
    TranscriptProbe::NotFound
}

/// 查找某原生会话 ID 对应的本地 JSONL 转录文件（优先完整版 `transcript_full.jsonl`，超限时回退紧凑版）。
pub(crate) fn find_local_transcript_file(gemini_root: &Path, native_id: &str) -> Option<(PathBuf, u64, u64)> {
    find_transcript_file(gemini_root, native_id, Some(MAX_TRANSCRIPT_BYTES))
}

pub(super) fn find_metrics_transcript_file(gemini_root: &Path, native_id: &str) -> Option<(PathBuf, u64, u64)> {
    // 统计采用有界尾读，不因完整历史超过 32 MiB 就停止更新。
    find_transcript_file(gemini_root, native_id, None)
}

/// 尾部只读核对结果：供 Antigravity 空闲态被动唤醒（Reactive Wakeup）判断当前轮段是否已自然结束。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TranscriptTailState {
    /// 末条有效记录为 `PLANNER_RESPONSE(status="DONE")` 且无 `tool_calls`，表示模型已交出控制权。
    IdleYielded,
    /// 末条有效记录仍在执行、等待工具/系统回执，或处于 `ERROR` / `ERROR_MESSAGE`（可能 4 秒重试中）。
    ActiveOrPending,
    /// 未找到转录文件、读取失败或单行超出有界尾读窗口。
    Unknown,
}

/// 本地原生转录尾部的可比对游标，用于确认当前观测到的 `PLANNER_RESPONSE(DONE)`
/// 严格推进于进入本次被动唤醒之前的旧终态，避免误把旧轮结果当成本次完成。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct TranscriptTailCursor {
    pub step_index: Option<u64>,
    pub file_len: u64,
    pub mtime_ms: u64,
    pub is_compact: bool,
    /// 为 true 时表示该游标仅来自 DB 持久化的 `local_transcript_mtime_ms/len`（与 `find_local_transcript_file` 同源），
    /// 只能与 `TranscriptTailSnapshot::canonical_mtime_ms/canonical_file_len` 同源比对，
    /// 绝不跨文件拿紧凑版 `transcript.jsonl` 的晚 1~2ms 修改时间与完整版 `transcript_full.jsonl` 水位比较。
    pub from_canonical_watermark: bool,
}

impl TranscriptTailCursor {
    pub(super) const fn from_canonical_watermark(mtime_ms: u64, file_len: u64) -> Self {
        Self {
            step_index: None,
            file_len,
            mtime_ms,
            is_compact: false,
            from_canonical_watermark: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct TranscriptTailSnapshot {
    pub state: TranscriptTailState,
    pub step_index: Option<u64>,
    pub file_len: u64,
    pub mtime_ms: u64,
    pub is_compact: bool,
    /// 与 `find_local_transcript_file`（优先 `<= MAX_TRANSCRIPT_BYTES` 的 `transcript_full.jsonl`，否则 `transcript.jsonl`）
    /// 同源的文件修改时间与长度，供重启后无内存尾游标时做同源比对。
    pub canonical_mtime_ms: Option<u64>,
    pub canonical_file_len: u64,
}

impl TranscriptTailSnapshot {
    pub(super) const fn unknown() -> Self {
        Self {
            state: TranscriptTailState::Unknown,
            step_index: None,
            file_len: 0,
            mtime_ms: 0,
            is_compact: true,
            canonical_mtime_ms: None,
            canonical_file_len: 0,
        }
    }

    pub(super) const fn cursor(&self) -> TranscriptTailCursor {
        TranscriptTailCursor {
            step_index: self.step_index,
            file_len: self.file_len,
            mtime_ms: self.mtime_ms,
            is_compact: self.is_compact,
            from_canonical_watermark: false,
        }
    }

    /// 核对当前 `IdleYielded` 尾快照是否严格推进于本次被动唤醒前的基线（Fail-Closed）：
    /// - 若基线来自 DB 持久化同源水位（`from_canonical_watermark`），仅与 `canonical_mtime_ms/len` 同源比对，
    ///   彻底消除双文件先后落盘 1~2ms 偏差导致的旧 `DONE` 误判；
    /// - 若基线来自真实尾快照，有 `step_index` 时要求严格递增，无 `step_index` 时仅在同文件下比对长度/修改时间，跨文件保守返回 `false`；
    /// - 无基线游标且为本机实例时，要求有效 `mtime_ms > 0` 且不早于唤醒起点（容忍 50ms 时钟粒度）；
    /// - 若两者皆无（如重启后从未同步过且尚无基线的 WSL 实例），保守返回 `false` 交由看门狗兜底，绝不误判旧 `DONE`。
    pub(super) fn is_advanced_past(
        &self,
        baseline: Option<TranscriptTailCursor>,
        local_started_at_ms: Option<u64>,
    ) -> bool {
        if self.state != TranscriptTailState::IdleYielded {
            return false;
        }
        if let Some(base) = baseline {
            if base.from_canonical_watermark {
                return self.canonical_mtime_ms.is_some_and(|cur_mtime| {
                    cur_mtime > base.mtime_ms
                        || (base.file_len > 0
                            && self.canonical_file_len > 0
                            && cur_mtime >= base.mtime_ms
                            && self.canonical_file_len != base.file_len)
                });
            }
            let progressed = match (self.step_index, base.step_index) {
                (Some(cur), Some(prev)) => cur > prev,
                _ if base.file_len > 0 && self.is_compact == base.is_compact => {
                    self.file_len != base.file_len || self.mtime_ms > base.mtime_ms
                }
                _ if self.is_compact == base.is_compact => self.mtime_ms > base.mtime_ms,
                _ => false,
            };
            return progressed;
        }
        if let Some(started_ms) = local_started_at_ms {
            return self.mtime_ms > 0 && self.mtime_ms.saturating_add(50) >= started_ms;
        }
        false
    }
}

enum SingleTailRead {
    Parsed {
        state: TranscriptTailState,
        step_index: Option<u64>,
        effective_len: u64,
        actual_mtime_ms: u64,
        actual_file_len: u64,
    },
    Oversized {
        actual_mtime_ms: u64,
    },
    EmptyOrUnreadable,
}

fn read_single_transcript_tail_file(path: &Path) -> SingleTailRead {
    const INITIAL_TAIL_WINDOW_BYTES: u64 = 256 * 1024;
    const MAX_TAIL_WINDOW_BYTES: u64 = 1024 * 1024;
    let Ok(mut file) = std::fs::File::open(path) else {
        return SingleTailRead::EmptyOrUnreadable;
    };
    let Ok(meta) = file.metadata() else {
        return SingleTailRead::EmptyOrUnreadable;
    };
    let actual_len = meta.len();
    if actual_len == 0 {
        return SingleTailRead::EmptyOrUnreadable;
    }
    let actual_mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut oversized_tail = false;
    let mut parsed_line: Option<(Vec<u8>, u64)> = None;
    for window in [INITIAL_TAIL_WINDOW_BYTES, MAX_TAIL_WINDOW_BYTES] {
        let start_offset = actual_len.saturating_sub(window);
        if std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(start_offset)).is_err() {
            break;
        }
        let mut buf = Vec::new();
        if std::io::Read::read_to_end(&mut file, &mut buf).is_err() || buf.is_empty() {
            break;
        }
        let effective_len = start_offset.saturating_add(buf.len() as u64);
        let slice = if start_offset > 0 {
            // 从非 0 偏移开始读取时跳过首段可能截断的残行，只解析完整行。
            match buf.iter().position(|&b| b == b'\n') {
                Some(pos) => &buf[pos + 1..],
                None => {
                    if window < MAX_TAIL_WINDOW_BYTES && actual_len > window {
                        continue;
                    }
                    oversized_tail = true;
                    break;
                }
            }
        } else {
            &buf[..]
        };
        let Some(last_line) = slice
            .rsplit(|&b| b == b'\n')
            .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
            .find(|line| !line.iter().all(|b| b.is_ascii_whitespace()))
        else {
            if start_offset > 0 && window < MAX_TAIL_WINDOW_BYTES && actual_len > window {
                continue;
            }
            if start_offset > 0 {
                oversized_tail = true;
            }
            break;
        };
        parsed_line = Some((last_line.to_vec(), effective_len));
        break;
    }
    let Some((last_line, effective_len)) = parsed_line else {
        if oversized_tail {
            return SingleTailRead::Oversized { actual_mtime_ms };
        }
        return SingleTailRead::EmptyOrUnreadable;
    };
    // 末行非完整 JSON 说明原生 CLI 正在半途落盘，保守按活跃中处理，不得跳过并误用上一条旧 DONE。
    let Ok(row) = serde_json::from_slice::<Value>(&last_line) else {
        return SingleTailRead::Parsed {
            state: TranscriptTailState::ActiveOrPending,
            step_index: None,
            effective_len,
            actual_mtime_ms,
            actual_file_len: actual_len,
        };
    };
    let row_type = row["type"].as_str().unwrap_or("");
    let status = row["status"].as_str().unwrap_or("");
    let has_tool_calls = row["tool_calls"]
        .as_array()
        .is_some_and(|calls| !calls.is_empty());
    // agy 1.5.22 起被取消/中断的步骤正式写入 transcript[_full].jsonl；
    // 末行为 PLANNER_RESPONSE(DONE, 无工具) 或被明确取消/中断的 PLANNER_RESPONSE/USER_INPUT 时视为已交回空闲，
    // 而单条 GENERIC(CANCELED) 仍保守按 ActiveOrPending 处理（防止拒绝单个工具后模型继续回复时提前结束被动唤醒）。
    let state = if (row_type == "PLANNER_RESPONSE" && status == "DONE" && !has_tool_calls)
        || (matches!(row_type, "PLANNER_RESPONSE" | "USER_INPUT")
            && is_canceled_step_status(status))
    {
        TranscriptTailState::IdleYielded
    } else {
        TranscriptTailState::ActiveOrPending
    };
    SingleTailRead::Parsed {
        state,
        step_index: row["step_index"].as_u64(),
        effective_len,
        actual_mtime_ms,
        actual_file_len: actual_len,
    }
}

/// O(1) 有界尾读原生转录（默认 256 KiB，单行超窗时最多扩大一次至 1 MiB），
/// 优先检查最新修改的转录（同时间戳优先紧凑版 `transcript.jsonl`，并在同毫秒存在对端文件时联合核验避免误读旧 `DONE`）；
/// 打开文件后以句柄自身 `metadata()` 计算偏移消除 TOCTOU，且最新文件单行超上限时绝不回退到更旧时间戳文件。
pub(super) fn read_local_transcript_tail_snapshot(
    gemini_root: &Path,
    native_id: &str,
) -> TranscriptTailSnapshot {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return TranscriptTailSnapshot::unknown();
    }
    let mut candidates: Vec<(PathBuf, u64, bool)> = Vec::new();
    // 优先按与 `find_local_transcript_file` 一致的 `<= MAX_TRANSCRIPT_BYTES` 规则记录同源规范文件水位；
    // 当该会话所有转录文件均已越过 32 MiB 上限时，回退到同源无上限文件（`find_metrics_transcript_file` 规则），
    // 防止早先 `<= 32 MiB` 留下的 `from_canonical_watermark` 基线在文件越过 32 MiB 后永久锁死 `dirty_since_sync`。
    let mut canonical_within_limit: Option<(PathBuf, u64, u64)> = None;
    let mut canonical_any: Option<(PathBuf, u64, u64)> = None;
    for dir in PRODUCT_DATA_DIRS {
        let mut dir_within_limit_found = false;
        let mut dir_any_found = false;
        for (filename, is_compact) in [("transcript_full.jsonl", false), ("transcript.jsonl", true)] {
            let Some((candidate, meta)) = safe_descendant_path(
                gemini_root,
                &[dir, "brain", native_id, ".system_generated", "logs", filename],
            ) else {
                continue;
            };
            let file_len = meta.len();
            if !meta.is_file() || file_len == 0 {
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            if !dir_any_found {
                dir_any_found = true;
                if canonical_any
                    .as_ref()
                    .is_none_or(|(_, prev_mtime, _)| mtime_ms > *prev_mtime)
                {
                    canonical_any = Some((candidate.clone(), mtime_ms, file_len));
                }
            }
            if !dir_within_limit_found && file_len <= MAX_TRANSCRIPT_BYTES {
                dir_within_limit_found = true;
                if canonical_within_limit
                    .as_ref()
                    .is_none_or(|(_, prev_mtime, _)| mtime_ms > *prev_mtime)
                {
                    canonical_within_limit = Some((candidate.clone(), mtime_ms, file_len));
                }
            }
            candidates.push((candidate, mtime_ms, is_compact));
        }
    }
    let canonical = canonical_within_limit.or(canonical_any);
    let canonical_path = canonical.as_ref().map(|(p, _, _)| p.clone());
    let mut canonical_mtime_ms = canonical.as_ref().map(|(_, m, _)| *m);
    let mut canonical_file_len = canonical.as_ref().map_or(0, |(_, _, l)| *l);
    // 优先核对最新修改的转录；时间相同时优先紧凑版。
    candidates.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
    for (idx, (path, _, is_compact)) in candidates.iter().enumerate() {
        match read_single_transcript_tail_file(path) {
            SingleTailRead::EmptyOrUnreadable | SingleTailRead::Oversized { .. } => {
                // 最新（或同毫秒优先）的候选非空转录文件不可读、仅空白或末行超 1 MiB 无法确认状态，
                // 必须直接 Fail-Closed 返回 Unknown，绝不回退或把其预扫的新 canonical 水位嫁接到旧对端文件上。
                return TranscriptTailSnapshot::unknown();
            }
            SingleTailRead::Parsed {
                state,
                step_index,
                effective_len,
                actual_mtime_ms,
                actual_file_len,
            } => {
                if canonical_path.as_deref() == Some(path.as_path()) {
                    canonical_mtime_ms = Some(actual_mtime_ms);
                    canonical_file_len = actual_file_len;
                }
                let mut best = TranscriptTailSnapshot {
                    state,
                    step_index,
                    file_len: effective_len,
                    mtime_ms: actual_mtime_ms,
                    is_compact: *is_compact,
                    canonical_mtime_ms,
                    canonical_file_len,
                };
                // 同毫秒下若另一个转录文件已推进到 `ActiveOrPending`（新轮刚开始落盘）、超 1 MiB 无法确认、
                // 或更高 `step_index` / 更晚 `mtime_ms`，不得被仍停留旧轮的同毫秒 `transcript.jsonl` 遮蔽。
                if best.state == TranscriptTailState::IdleYielded {
                    for (peer_path, peer_stat_mtime, peer_is_compact) in &candidates[idx + 1..] {
                        if *peer_stat_mtime < best.mtime_ms {
                            continue;
                        }
                        match read_single_transcript_tail_file(peer_path) {
                            SingleTailRead::Parsed {
                                state: peer_state,
                                step_index: peer_step,
                                effective_len: peer_eff_len,
                                actual_mtime_ms: peer_mtime,
                                actual_file_len: peer_file_len,
                            } => {
                                if canonical_path.as_deref() == Some(peer_path.as_path()) {
                                    canonical_mtime_ms = Some(peer_mtime);
                                    canonical_file_len = peer_file_len;
                                    best.canonical_mtime_ms = canonical_mtime_ms;
                                    best.canonical_file_len = canonical_file_len;
                                }
                                if peer_state == TranscriptTailState::ActiveOrPending {
                                    return TranscriptTailSnapshot {
                                        state: TranscriptTailState::ActiveOrPending,
                                        step_index: peer_step,
                                        file_len: peer_eff_len,
                                        mtime_ms: peer_mtime,
                                        is_compact: *peer_is_compact,
                                        canonical_mtime_ms,
                                        canonical_file_len,
                                    };
                                }
                                if peer_state == TranscriptTailState::IdleYielded
                                    && (matches!((peer_step, best.step_index), (Some(p), Some(b)) if p > b)
                                        || peer_mtime > best.mtime_ms)
                                {
                                    best = TranscriptTailSnapshot {
                                        state: peer_state,
                                        step_index: peer_step,
                                        file_len: peer_eff_len,
                                        mtime_ms: peer_mtime,
                                        is_compact: *peer_is_compact,
                                        canonical_mtime_ms,
                                        canonical_file_len,
                                    };
                                }
                            }
                            SingleTailRead::Oversized {
                                actual_mtime_ms: peer_mtime,
                                ..
                            } => {
                                // 同毫秒或更晚的对端文件单行超 1 MiB 无法确认状态，直接 Fail-Closed 返回 Unknown，
                                // 绝不把超限对端的新 canonical 水位覆写到旧 `IdleYielded` 快照上造成 Fail-Open。
                                if peer_mtime >= best.mtime_ms {
                                    return TranscriptTailSnapshot::unknown();
                                }
                            }
                            SingleTailRead::EmptyOrUnreadable => {
                                // 同毫秒或更晚的对端文件突然不可读/截断/仅空白，直接 Fail-Closed 返回 Unknown，
                                // 绝不携带该对端的预扫新 canonical 水位返回旧 IdleYielded。
                                return TranscriptTailSnapshot::unknown();
                            }
                        }
                    }
                }
                return best;
            }
        }
    }
    TranscriptTailSnapshot::unknown()
}

/// 严格核实 `gemini_root` 当前实际可达、非符号链接且对应 `native_id` 在所有官方产品目录下确实不存在转录文件。
/// 当根目录不可达（如 WSL 停机、`\\wsl.localhost` 瞬时不可用、9P I/O 错）或路径经符号链接/Junction 时返回 `false`（Fail-Closed）。
pub(super) fn confirm_transcript_absent(gemini_root: &Path, native_id: &str) -> bool {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return false;
    }
    let Ok(root_meta) = std::fs::symlink_metadata(gemini_root) else {
        return false;
    };
    if !root_meta.is_dir() || is_symlink_or_reparse(&root_meta) {
        return false;
    }
    if std::fs::canonicalize(gemini_root).is_err() || std::fs::read_dir(gemini_root).is_err() {
        return false;
    }
    for dir in PRODUCT_DATA_DIRS {
        let mut current = gemini_root.to_path_buf();
        let mut dir_missing = false;
        for part in [dir, "brain", native_id, ".system_generated", "logs"] {
            current.push(part);
            match std::fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if is_symlink_or_reparse(&meta) {
                        return false;
                    }
                    if !meta.is_dir() {
                        dir_missing = true;
                        break;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    dir_missing = true;
                    break;
                }
                Err(_) => return false,
            }
        }
        if dir_missing {
            continue;
        }
        for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
            let candidate = current.join(filename);
            match std::fs::symlink_metadata(&candidate) {
                Ok(meta) => {
                    if is_symlink_or_reparse(&meta) || meta.is_file() {
                        return false;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return false,
            }
        }
    }
    true
}

#[cfg(test)]
pub(super) fn read_local_transcript_tail_state(
    gemini_root: &Path,
    native_id: &str,
) -> TranscriptTailState {
    read_local_transcript_tail_snapshot(gemini_root, native_id).state
}

fn find_transcript_file(gemini_root: &Path, native_id: &str, max_bytes: Option<u64>) -> Option<(PathBuf, u64, u64)> {
    find_transcript_file_checked(gemini_root, native_id, max_bytes, false).ok().flatten()
}

/// 统计采集必须区分没有源文件与权限/IO 失败；不能在无声降级后采信旧托管累计。
pub(super) fn find_metrics_transcript_file_checked(
    root: &Path, native_id: &str,
) -> std::io::Result<Option<(PathBuf, u64, u64)>> {
    find_transcript_file_checked(root, native_id, None, true)
}

fn find_transcript_file_checked(
    gemini_root: &Path, native_id: &str, max_bytes: Option<u64>, report_errors: bool,
) -> std::io::Result<Option<(PathBuf, u64, u64)>> {
    if !valid_native_id(native_id) || !gemini_root.is_absolute() {
        return Ok(None);
    }
    let mut best: Option<(PathBuf, u64, u64)> = None;
    let mut first_err: Option<std::io::Error> = None;
    let mut transient_io_err: Option<std::io::Error> = None;
    for dir in PRODUCT_DATA_DIRS {
        for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
            let candidate = safe_descendant_path_checked(
                gemini_root,
                &[dir, "brain", native_id, ".system_generated", "logs", filename],
            );
            let Some((candidate, meta)) = (match candidate {
                Ok(candidate) => candidate,
                Err(error) => {
                    // 单个产品目录权限错误不得阻断后续产品目录（如 antigravity-cli）的查找；
                    // 但非权限类瞬时 I/O 错误在 report_errors=true 时必须保留上报，避免静默降级到旧目录陈旧副本。
                    if report_errors {
                        if error.kind() != std::io::ErrorKind::PermissionDenied
                            && transient_io_err.is_none()
                        {
                            transient_io_err = Some(std::io::Error::new(
                                error.kind(),
                                error.to_string(),
                            ));
                        }
                        if first_err.is_none() {
                            first_err = Some(error);
                        }
                    }
                    continue;
                }
            }) else {
                continue;
            };
            if !meta.is_file() || meta.len() == 0 {
                continue;
            }
            if max_bytes.is_some_and(|limit| meta.len() > limit) {
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            if best.as_ref().is_none_or(|(_, prev_mtime, _)| mtime_ms > *prev_mtime) {
                best = Some((candidate, mtime_ms, meta.len()));
            }
            // 同目录下优先选 transcript_full.jsonl，命中即不再降级读紧凑版。
            break;
        }
    }
    if let Some(err) = transient_io_err {
        return Err(err);
    }
    if best.is_none()
        && let Some(err) = first_err
    {
        return Err(err);
    }
    Ok(best)
}

pub(crate) enum LocalTranscriptRead {
    Ok(LocalTranscript),
    NotFound,
    TooLarge,
    Unreadable,
}

/// 区分“文件不存在 / 超过 32 MiB 上限 / 解析或 IO 失败”的受控本地转录读取，
/// 供在线维护路径在改动内存与数据库前预读核验，防止损坏或超限文件清空已有会话正文。
pub(crate) fn read_local_transcript_checked(
    gemini_root: &Path,
    native_id: &str,
) -> LocalTranscriptRead {
    let (path, mtime_ms, file_len) = match probe_local_transcript_file(gemini_root, native_id) {
        TranscriptProbe::Found(path, mtime_ms, file_len) => (path, mtime_ms, file_len),
        TranscriptProbe::NotFound => return LocalTranscriptRead::NotFound,
        TranscriptProbe::TooLarge => return LocalTranscriptRead::TooLarge,
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return LocalTranscriptRead::Unreadable;
    };
    let mut parsed = parse_transcript_jsonl(&text, native_id);
    if parsed.turns.is_empty() {
        return LocalTranscriptRead::Unreadable;
    }
    parsed.mtime_ms = mtime_ms;
    parsed.file_len = file_len;
    LocalTranscriptRead::Ok(parsed)
}

/// 直接读取本地 Antigravity JSONL 转录并投影为 Elves 轮次列表（仅只读本地文件，不阻塞于 ACP 冷启动）。
pub(crate) fn read_local_transcript(gemini_root: &Path, native_id: &str) -> Option<LocalTranscript> {
    match read_local_transcript_checked(gemini_root, native_id) {
        LocalTranscriptRead::Ok(parsed) => Some(parsed),
        _ => None,
    }
}

/// 只读扫描指定 Antigravity 实例本地数据目录下的原生转录候选列表（按修改时间倒序，最多返回 `limit` 条），
/// 供 `/admin/diagnostics` 的 `inspectThread` 比对当前绑定与磁盘完整轨迹；绝不读取任何凭据文件。
/// 与 `find_transcript_file` 统一受 32 MiB 大小限制、逐级防符号链接/Junction 校验与目录项扫描上限保护。
pub(crate) fn list_local_transcript_candidates(gemini_root: &Path, limit: usize) -> Vec<Value> {
    if !gemini_root.is_absolute() || limit == 0 {
        return Vec::new();
    }
    let mut by_id: std::collections::HashMap<String, (u64, u64, &'static str, PathBuf)> =
        std::collections::HashMap::new();
    let mut scanned = 0usize;
    'dirs: for dir in PRODUCT_DATA_DIRS {
        let Some((brain_dir, brain_meta)) = safe_descendant_path(gemini_root, &[dir, "brain"])
        else {
            continue;
        };
        if !brain_meta.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&brain_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            scanned += 1;
            if scanned > MAX_CANDIDATE_SCAN_ENTRIES {
                break 'dirs;
            }
            let Ok(entry_meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if is_symlink_or_reparse(&entry_meta) || !entry_meta.is_dir() {
                continue;
            }
            let Some(native_id) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !valid_native_id(&native_id) {
                continue;
            }
            for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
                let Some((candidate, meta)) = safe_descendant_path(
                    gemini_root,
                    &[dir, "brain", &native_id, ".system_generated", "logs", filename],
                ) else {
                    continue;
                };
                if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_TRANSCRIPT_BYTES {
                    continue;
                }
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let replace = by_id
                    .get(&native_id)
                    .is_none_or(|(prev_mtime, _, _, _)| mtime_ms > *prev_mtime);
                if replace {
                    by_id.insert(native_id.clone(), (mtime_ms, meta.len(), dir, candidate));
                }
                break;
            }
        }
    }
    let mut rows: Vec<(String, u64, u64, &'static str, PathBuf)> = by_id
        .into_iter()
        .map(|(id, (mtime, len, dir, path))| (id, mtime, len, dir, path))
        .collect();
    rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)).then_with(|| a.0.cmp(&b.0)));
    rows.truncate(limit);
    rows.into_iter()
        .map(|(native_id, mtime_ms, file_len, app_data_dir, path)| {
            json!({
                "nativeId": native_id,
                "appDataDir": app_data_dir,
                "transcriptPath": path.display().to_string(),
                "fileLen": file_len,
                "mtimeMs": mtime_ms,
            })
        })
        .collect()
}

/// 直接读取本地 Antigravity 子智能体 JSONL 转录并保留精确失败原因（不存在 / 超限 / IO 错误）。
pub(crate) fn read_subagent_local_transcript_checked(
    gemini_root: &Path,
    child_native_id: &str,
    parent_native_id: &str,
) -> SubagentTranscriptRead {
    let (path, mtime_ms, file_len) = match probe_local_transcript_file(gemini_root, child_native_id) {
        TranscriptProbe::Found(path, mtime_ms, file_len) => (path, mtime_ms, file_len),
        TranscriptProbe::NotFound => return SubagentTranscriptRead::NotFound,
        TranscriptProbe::TooLarge => return SubagentTranscriptRead::TooLarge,
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => return SubagentTranscriptRead::IoError,
    };
    let mut parsed = parse_transcript_jsonl_internal(&text, child_native_id, Some(parent_native_id));
    parsed.mtime_ms = mtime_ms;
    parsed.file_len = file_len;
    SubagentTranscriptRead::Ok(parsed)
}

/// 直接读取本地 Antigravity 子智能体 JSONL 转录：除常规步骤外，将父会话发来的原生 `<SYSTEM_MESSAGE>`
/// 派发指令与后续消息投影为只读用户轮次，便于在子智能体详情页完整回看任务上下文。
#[cfg(test)]
pub(crate) fn read_subagent_local_transcript(
    gemini_root: &Path,
    child_native_id: &str,
    parent_native_id: &str,
) -> Option<LocalTranscript> {
    match read_subagent_local_transcript_checked(gemini_root, child_native_id, parent_native_id) {
        SubagentTranscriptRead::Ok(parsed) => Some(parsed),
        _ => None,
    }
}

/// 解析 Antigravity `transcript.jsonl` / `transcript_full.jsonl` 内容为 Elves 轮次。
pub(crate) fn parse_transcript_jsonl(text: &str, native_id: &str) -> LocalTranscript {
    parse_transcript_jsonl_internal(text, native_id, None)
}

/// 统一判定追加写入的 `USER_INPUT` 是否属于官方 `/rewind` 后的步骤号倒退截断：
/// 多轮回退时 `step > 0` 必为原位回退分支；单轮 `step == 0` 仅当新记录时间戳严格晚于既有 `step == 0` 才截断，
/// 避免把重复的合成测试条目误裁掉。供 `local_store` 与 `transcript_metrics` 共同复用以保持口径一致。
pub(super) fn is_user_input_rewind(
    step: u64,
    existing_ts_ms: Option<u64>,
    new_ts_ms: Option<u64>,
) -> bool {
    step > 0
        || match (existing_ts_ms, new_ts_ms) {
            (Some(old), Some(new)) => new > old,
            _ => false,
        }
}

/// 追加写入的 Antigravity JSONL 转录按官方 `/rewind` 拆分出的分支：`active` 为当前生效记录，
/// `rewound` 为每次回退截掉的失效尾部（按截断发生的先后排列，不含生效记录）。
pub(super) struct TranscriptBranches {
    pub active: Vec<Option<(usize, Value)>>,
    pub rewound: Vec<Vec<Option<(usize, Value)>>>,
}

/// 从追加写入的 Antigravity JSONL 转录中收敛出当前生效分支：
/// 当官方 `/rewind` 回退后重新发送消息时，`transcript_full.jsonl` 会继续追加且新 `USER_INPUT` 的 `step_index`
/// 回到被回退的位置（`<=` 既有最大步骤号），此时截断掉该步骤号及之后的失效尾部记录，保留此前有效轮次与损坏行边界。
pub(super) fn collect_active_transcript_rows(text: &str) -> Vec<Option<(usize, Value)>> {
    collect_transcript_branches(text).active
}

/// 与 `collect_active_transcript_rows` 同口径，同时保留被截掉的失效尾部，供 Harness 判定已保存轮次是否已被原生回退。
pub(super) fn collect_transcript_branches(text: &str) -> TranscriptBranches {
    let parse_ts = |entry: &Value| {
        entry["created_at"]
            .as_str()
            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
    };
    let mut rows: Vec<Option<(usize, Value)>> = Vec::new();
    let mut rewound: Vec<Vec<Option<(usize, Value)>>> = Vec::new();
    for (line_idx, raw) in text.lines().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            rows.push(None);
            continue;
        };
        if entry["type"].as_str() == Some("USER_INPUT")
            && let Some(step) = entry["step_index"].as_u64()
            && let Some(cut_idx) = rows.iter().position(|row| {
                row.as_ref()
                    .and_then(|(_, e)| e["step_index"].as_u64())
                    .is_some_and(|existing| existing >= step)
            })
        {
            let existing_ts = rows[cut_idx].as_ref().and_then(|(_, e)| parse_ts(e));
            if is_user_input_rewind(step, existing_ts, parse_ts(&entry)) {
                rewound.push(rows.split_off(cut_idx));
            }
        }
        rows.push(Some((line_idx, entry)));
    }
    TranscriptBranches {
        active: rows,
        rewound,
    }
}

fn parse_transcript_jsonl_internal(
    text: &str,
    native_id: &str,
    subagent_parent_native_id: Option<&str>,
) -> LocalTranscript {
    let branches = collect_transcript_branches(text);
    let mut parsed = parse_transcript_rows(branches.active, native_id, subagent_parent_native_id);
    if subagent_parent_native_id.is_none() {
        // 失效分支按生效分支同一口径解析，只取轮次用于核对已保存轮次是否已被原生回退。
        parsed.rewound_turns = branches
            .rewound
            .into_iter()
            .flat_map(|rows| parse_transcript_rows(rows, native_id, None).turns)
            .collect();
    }
    parsed
}

pub(super) fn is_canceled_step_status(status: &str) -> bool {
    matches!(status, "CANCELED" | "CANCELLED" | "INTERRUPTED")
}

/// Antigravity 原生 `GENERIC` 步骤的可消费终态/单步后台态分类（`local_store` 与 `subagents` 单一共享源）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum GenericBatchStatus {
    Done,
    Error,
    Canceled,
    Running,
}

pub(super) fn classify_generic_batch_status(status: &str) -> Option<GenericBatchStatus> {
    if is_canceled_step_status(status) {
        Some(GenericBatchStatus::Canceled)
    } else {
        match status {
            "DONE" => Some(GenericBatchStatus::Done),
            "ERROR" => Some(GenericBatchStatus::Error),
            // 原生后台 run_command 在转录中仅落一条 RUNNING，后续完成由 SYSTEM_MESSAGE 异步通知，
            // 必须消费其槽位以保持并行批次游标与后续工具/问答对齐。
            "RUNNING" => Some(GenericBatchStatus::Running),
            _ => None,
        }
    }
}

pub(super) enum BatchStepConsume<'a, T> {
    Matched { slot: &'a T, exhausted: bool },
    DuplicateOrStale,
    Overflow,
}

/// 统一管理 `PLANNER_RESPONSE.tool_calls -> GENERIC` 批次游标推进器，
/// 由 `local_store` 与 `subagents` 共享，消除双套状态机游标/状态口径漂移。
/// 同时支持三种原生 `GENERIC(RUNNING)` 轨迹：
/// 1) 同一步 `step_index` 先 `RUNNING` 后 `DONE/ERROR/CANCELED`：原位复用对应槽位，不推进游标；
/// 2) 并行多工具交错 `step=2 RUNNING -> step=3 RUNNING -> step=2 DONE -> step=3 DONE`：按 `consumed` 记录完整追踪所有未终态槽位；
/// 3) 后台 `run_command` 仅落一条 `RUNNING` 后批次槽位已满且后续出现更晚步骤：返回 `Overflow` 以便调用方释放批次走兜底。
#[derive(Debug)]
pub(super) struct TranscriptToolBatch<T> {
    min_step: u64,
    slots: Vec<T>,
    cursor: usize,
    consumed: Vec<(usize, u64, GenericBatchStatus)>,
}

impl<T> TranscriptToolBatch<T> {
    pub(super) fn new(planner_step: u64, slots: Vec<T>) -> Option<Self> {
        (!slots.is_empty()).then_some(Self {
            min_step: planner_step.saturating_add(1),
            slots,
            cursor: 0,
            consumed: Vec::new(),
        })
    }

    fn is_exhausted(&self) -> bool {
        self.cursor >= self.slots.len()
            && self
                .consumed
                .iter()
                .all(|(_, _, k)| *k != GenericBatchStatus::Running)
    }

    pub(super) fn consume_step(
        &mut self,
        step_index: u64,
        kind: GenericBatchStatus,
    ) -> BatchStepConsume<'_, T> {
        if let Some(entry) = self
            .consumed
            .iter_mut()
            .find(|(_, prev_step, _)| *prev_step == step_index)
        {
            if entry.2 == GenericBatchStatus::Running && kind != GenericBatchStatus::Running {
                let slot_idx = entry.0;
                entry.2 = kind;
                let exhausted = self.is_exhausted();
                return BatchStepConsume::Matched {
                    slot: &self.slots[slot_idx],
                    exhausted,
                };
            }
            return BatchStepConsume::DuplicateOrStale;
        }
        if step_index < self.min_step {
            return BatchStepConsume::DuplicateOrStale;
        }
        if self.cursor >= self.slots.len() {
            return BatchStepConsume::Overflow;
        }
        let idx = self.cursor;
        self.cursor += 1;
        self.min_step = step_index.saturating_add(1);
        self.consumed.push((idx, step_index, kind));
        let exhausted = self.is_exhausted();
        BatchStepConsume::Matched {
            slot: &self.slots[idx],
            exhausted,
        }
    }

    pub(super) fn consume_generic(
        &mut self,
        step_index: u64,
        source: &str,
        status: &str,
    ) -> Option<(BatchStepConsume<'_, T>, GenericBatchStatus)> {
        if !(source.is_empty() || source == "MODEL") {
            return None;
        }
        let kind = classify_generic_batch_status(status)?;
        Some((self.consume_step(step_index, kind), kind))
    }
}

fn parse_transcript_rows(
    rows: Vec<Option<(usize, Value)>>,
    native_id: &str,
    subagent_parent_native_id: Option<&str>,
) -> LocalTranscript {
    let mut turns: Vec<Value> = Vec::new();
    let mut last_model = String::new();
    let mut last_effort = String::new();
    // UI-002：全文与热读共用调用规范化；按真实 step 去重，迟到补正保留第一次确认的轮次归属。
    let mut usage_calls: BTreeMap<u64, (usize, Value)> = BTreeMap::new();
    let mut usage_inputs = BTreeMap::new();
    let mut usage_complete = true;
    let mut notices = super::task_notices::TaskNotices::default();
    let mut subagent_observer = super::subagents::SubagentObserver::default();
    let mut origin = super::checkpoints::Origin::default();
    let mut checkpoints: Vec<super::checkpoints::Checkpoint> = Vec::new();
    let mut latest_checkpoint_step: Option<u64> = None;
    // 记录每个工具槽位对应的 `(turn_idx, item_idx, is_untruncated_ask)`，
    // 复用共享 TranscriptToolBatch 游标推进器，既回填未截断 ask_question 答案，
    // 也精准处理 agy 1.5.22+ GENERIC(CANCELED) 中断与后台 run_command 的 GENERIC(RUNNING) 占位。
    let mut pending_tool_batch: Option<TranscriptToolBatch<Option<(usize, usize, bool)>>> = None;

    for row in rows {
        let Some((line_idx, entry)) = row else {
            usage_complete = false;
            notices.interrupt();
            subagent_observer.interrupt();
            origin.invalidate_input();
            pending_tool_batch = None;
            continue;
        };
        let step_index = entry["step_index"]
            .as_u64()
            .unwrap_or(line_idx as u64);
        let ts_ms = entry["created_at"]
            .as_str()
            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
            .unwrap_or(0);
        let entry_type = entry["type"].as_str().unwrap_or("");
        let source = entry["source"].as_str().unwrap_or("");
        let entry_status = entry["status"].as_str().unwrap_or("");
        if (entry_type == "USER_INPUT" || entry_type == "PLANNER_RESPONSE" || source == "USER")
            && !entry["step_index"].is_u64()
        {
            usage_complete = false;
        }
        if (entry_type == "USER_INPUT" || source == "USER") && entry["step_index"].is_u64() {
            usage_inputs.insert(step_index, ts_ms);
        }
        if entry_type == "PLANNER_RESPONSE" && ts_ms > 0
            && (usage_inputs.range(..step_index).next_back().is_some_and(|(_, at)| ts_ms < *at)
                || usage_calls.get(&step_index)
                    .and_then(|(_, u)| u["lastObservedAtMs"].as_u64()).is_some_and(|at| ts_ms < at))
        {
            continue;
        }
        let boundary = origin.observe(&entry);
        if let Some(super::checkpoints::Boundary::Update(update)) = &boundary
            && let Some(cp) = checkpoints.last_mut().filter(|cp| cp.step == update.step)
        {
            cp.apply_update(update);
            if let Some(i) = turns
                .iter_mut()
                .rev()
                .filter_map(|t| t["items"].as_array_mut())
                .flat_map(|items| items.iter_mut().rev())
                .find(|i| i["nativeCheckpointStep"] == update.step)
            {
                *i = cp.item();
            }
        }

        notices.observe(native_id, &entry, &mut turns);
        match entry_type {
            "SYSTEM_MESSAGE" if source == "SYSTEM" && subagent_parent_native_id.is_some() => {
                pending_tool_batch = None;
                // 子智能体详情视图：将所属父会话通过原生 SYSTEM_MESSAGE 派发的任务与续发指令投影为用户轮次。
                let allow_truncated = super::subagents::entry_content_truncated(&entry);
                if let Some((env_ts, sender, body)) = super::subagents::parse_system_message_envelope(
                    entry["content"].as_str().unwrap_or(""),
                    allow_truncated,
                )
                    && Some(sender.as_str()) == subagent_parent_native_id
                    && !body.trim().is_empty()
                {
                    let effective_ts = if ts_ms > 0 { ts_ms } else { env_ts };
                    let mut user_item = json!({
                        "type": "userMessage",
                        "id": format!("agy-local-user-{step_index}"),
                        "content": [{ "type": "text", "text": body }],
                    });
                    if effective_ts > 0 {
                        user_item["sentAtMs"] = json!(effective_ts);
                    }
                    turns.push(json!({
                        "id": format!("agy-local-turn-{step_index}"),
                        "status": "completed",
                        "createdAt": effective_ts,
                        "completedAt": effective_ts,
                        "turnStartedAtMs": effective_ts,
                        "turnCompletedAtMs": effective_ts,
                        "_nativeRequestTimestamps": true,
                        "items": [user_item],
                    }));
                }
            }
            "USER_INPUT" => {
                pending_tool_batch = None;
                let raw_content = entry["content"].as_str().unwrap_or("");
                let user_text = extract_user_request_text(raw_content);
                // 提取外部本地转录用户消息自带的 media 元数据（`.user_uploaded/<file>`），供编辑重发时安全保留或 Fail-Closed 拦截静默丢图。
                let external_media: Vec<Value> = entry["media"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|item| {
                        let mime = item["mime_type"].as_str().unwrap_or("").trim();
                        let uri = item["uri"].as_str().unwrap_or("").replace('\\', "/");
                        let marker = format!("/brain/{native_id}/.user_uploaded/");
                        let file_name = uri
                            .split_once(&marker)
                            .map(|(_, rest)| rest.trim())
                            .filter(|rest| {
                                !rest.is_empty()
                                    && !rest.contains('/')
                                    && !rest.contains('\\')
                                    && !matches!(*rest, "." | "..")
                            })
                            .unwrap_or("");
                        json!({
                            "mimeType": mime,
                            "fileName": file_name,
                        })
                    })
                    .collect();
                // 原生 /compact 会记录一条仅含 `/compact` 的 USER_INPUT 与紧随的 CHECKPOINT；
                // 重读本地轨迹时不将控制命令伪装成普通用户消息泡。
                if (user_text.is_empty() && external_media.is_empty()) || user_text.trim() == "/compact" {
                    continue;
                }
                let mut content = Vec::new();
                if !user_text.is_empty() {
                    content.push(json!({ "type": "text", "text": user_text }));
                }
                let mut user_item = json!({
                    "type": "userMessage",
                    "id": format!("agy-local-user-{step_index}"),
                    "content": content,
                });
                if !external_media.is_empty() {
                    user_item["_agyExternalMedia"] = json!(external_media);
                }
                if ts_ms > 0 {
                    user_item["sentAtMs"] = json!(ts_ms);
                }
                let initial_turn_status = if is_canceled_step_status(entry_status) {
                    "interrupted"
                } else {
                    "completed"
                };
                turns.push(json!({
                    "id": format!("agy-local-turn-{step_index}"),
                    "status": initial_turn_status,
                    "createdAt": ts_ms,
                    "completedAt": ts_ms,
                    "turnStartedAtMs": ts_ms,
                    "turnCompletedAtMs": ts_ms,
                    "_nativeRequestTimestamps": true,
                    "items": [user_item],
                }));
            }
            "CHECKPOINT" => {
                pending_tool_batch = None;
                // 无论自动压缩还是手动 /compact，仅当原生 CHECKPOINT 确认为 DONE 且具备明确 step_index 时
                // 推进 latest_checkpoint_step（与 checkpoints.rs / transcript_metrics.rs 严格对齐），
                // 避免失败/取消的压缩或缺失 step_index 的行（回退物理行号）误清空有效上下文环。
                if entry["status"].as_str() == Some("DONE")
                    && let Some(cp_step) = entry["step_index"].as_u64()
                {
                    latest_checkpoint_step =
                        Some(latest_checkpoint_step.unwrap_or(0).max(cp_step));
                }
                let Some(boundary) = boundary else { continue; };
                if let super::checkpoints::Boundary::Automatic(cp) = boundary {
                    // 用户要求在发生处看见自动压缩：已有轮次时插在前后内容之间，不另起一轮或挪到最终回复后。
                    if turns.is_empty() {
                        // 无用户气泡的原生系统会话，首个可见事件也按实际步骤显示。
                        turns.push(json!({"id":format!("agy-local-turn-{step_index}"),"status":"completed",
                            "createdAt":ts_ms,"turnStartedAtMs":ts_ms,"_nativeRequestTimestamps":true,"items":[]}));
                    }
                    turns.last_mut().unwrap()["items"].as_array_mut().unwrap().push(cp.item());
                    checkpoints.push(cp);
                    continue;
                }
                let summary_input = entry["input_tokens"].as_u64().zip(entry["cache_read_tokens"].as_u64())
                    .and_then(|(a,b)| a.checked_add(b));
                let item_id = format!("agy-local-compact-{step_index}");
                let mut item = json!({
                    "id": item_id,
                    "type": "contextCompaction",
                    "backend": "antigravity",
                    "status": "completed",
                    "completed": true,
                    "source": "manual",
                    "recordedAtMs": (ts_ms > 0).then_some(ts_ms),
                    "remoteInlineEvent": true,
                    "remoteCompactionLifecycle": true,
                });
                // 手动和自动同一口径：检查点是摘要调用用量，一个落盘时间也不是两个计时端点。
                if let Some(input) = summary_input { item["summaryInputTokens"] = json!(input); }
                if let Some(output) = entry["output_tokens"].as_u64() { item["summaryOutputTokens"] = json!(output); }
                if let Some(model_raw) = entry["model"].as_str().and_then(crate::compaction_facts::model) {
                    crate::compaction_facts::set_model(&mut item, Some(&split_model_effort(model_raw).0), "native");
                }
                if let Some(ms) = entry["duration_ms"].as_u64() {
                    item["durationMs"] = json!(ms);
                    item["compactionDurationSource"] = json!("native");
                }
                turns.push(json!({
                    "id": format!("agy-local-compact-turn-{step_index}"),
                    "status": "completed",
                    "createdAt": ts_ms,
                    "completedAt": ts_ms,
                    "turnStartedAtMs": ts_ms,
                    "turnCompletedAtMs": ts_ms,
                    "_nativeRequestTimestamps": true,
                    "items": [item],
                }));
            }
            "PLANNER_RESPONSE" => {
                pending_tool_batch = None;
                let planner_canceled = is_canceled_step_status(entry_status);
                if let Some(model_raw) = entry["model"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    let (base, effort) = split_model_effort(model_raw);
                    last_model = base;
                    if !effort.is_empty() {
                        last_effort = effort;
                    }
                }
                let call_usage = super::transcript_metrics::planner_usage(&entry);

                let thinking = entry["thinking"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let content = entry["content"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let tool_calls = entry["tool_calls"]
                    .as_array()
                    .filter(|calls| !calls.is_empty());

                if turns.is_empty() {
                    turns.push(json!({
                        "id": format!("agy-local-turn-{step_index}"),
                        "status": if planner_canceled { "interrupted" } else { "completed" },
                        "createdAt": ts_ms,
                        "completedAt": ts_ms,
                        "turnStartedAtMs": ts_ms,
                        "turnCompletedAtMs": ts_ms,
                        "_nativeRequestTimestamps": true,
                        "items": [],
                    }));
                }
                let turn_idx = turns.len() - 1;
                if let Some(step) = entry["step_index"].as_u64() {
                    let owner = usage_calls.get(&step).map_or(turn_idx, |(owner, _)| *owner);
                    usage_calls.insert(step, (owner, call_usage));
                } else {
                    // 物理行号可以作为展示 ID，但不能冒充原生调用身份参与累计。
                    usage_complete = false;
                }
                let turn = turns.last_mut().unwrap();
                // agy 1.5.22 起被取消/中断的 PLANNER_RESPONSE 会直接写入转录；
                // 还原为 `interrupted`，若后续同轮出现正常 `DONE` 的 PLANNER_RESPONSE 再恢复为 `completed`。
                if planner_canceled {
                    turn["status"] = json!("interrupted");
                } else if entry_status.is_empty() || entry_status == "DONE" {
                    turn["status"] = json!("completed");
                }
                if ts_ms > 0 {
                    // PLANNER_RESPONSE.created_at 是请求开始时间，不能倒推首 Token 或实际完成时间。
                    turn["completedAt"] = json!(ts_ms);
                    turn["turnCompletedAtMs"] = json!(ts_ms);
                }
                let items = turn["items"].as_array_mut().unwrap();
                let item_status = if planner_canceled {
                    "interrupted"
                } else {
                    "completed"
                };
                if let Some(thought) = thinking {
                    items.push(json!({
                        "id": format!("agy-local-thought-{step_index}"),
                        "type": "reasoning",
                        "summary": [],
                        "content": [thought],
                        "status": item_status,
                    }));
                }
                let mut latest_plan: Option<Vec<Value>> = None;
                if let Some(calls) = tool_calls {
                    let tool_calls_truncated = entry["truncated_fields"]
                        .as_array()
                        .is_some_and(|arr| arr.iter().any(|field| field == "tool_calls"));
                    let initial_tool_status = item_status;
                    // 单个 PLANNER_RESPONSE 可能同批发起多个工具调用（如 [update_steps, ask_question]），
                    // 按原始顺序记录全部槽位，供后续 GENERIC 回填问答或标记被取消的工具。
                    let mut batch_slots: Vec<Option<(usize, usize, bool)>> = Vec::with_capacity(calls.len());
                    for (idx, call) in calls.iter().enumerate() {
                        if !tool_calls_truncated
                            && call["name"].as_str().map(str::trim) == Some("update_steps")
                            && let Some(steps) = call["args"]["steps"].as_array()
                        {
                            latest_plan = Some(super::projection::normalize_plan_entries(steps));
                        }
                        let mut slot = None;
                        if let Some(item) = project_local_tool_call(
                            step_index,
                            idx,
                            call,
                            tool_calls_truncated,
                            initial_tool_status,
                        ) {
                            let is_untruncated_ask = !tool_calls_truncated
                                && item["type"] == "dynamicToolCall"
                                && item["tool"] == "ask_question";
                            items.push(item);
                            slot = Some((turn_idx, items.len() - 1, is_untruncated_ask));
                        }
                        batch_slots.push(slot);
                    }
                    if batch_slots.iter().any(Option::is_some) {
                        pending_tool_batch = TranscriptToolBatch::new(step_index, batch_slots);
                    }
                }
                if let Some(reply) = content {
                    // 用户要求 Antigravity 助手回复与 Codex/Claude 一致展示真实时间：
                    // 仅将原生 PLANNER_RESPONSE.created_at 写入 sentAtMs，绝不写入 startedAtMs/completedAtMs，
                    // 以免 compute_session_metrics 把历史请求开始时间误算作首 Token 延迟或生成耗时。
                    let mut msg = json!({
                        "id": format!("agy-local-msg-{step_index}"),
                        "type": "agentMessage",
                        "text": reply,
                        "status": item_status,
                    });
                    if ts_ms > 0 {
                        msg["sentAtMs"] = json!(ts_ms);
                    }
                    items.push(msg);
                }
                if let Some(plan) = latest_plan {
                    turn["plan"] = json!(plan);
                }
            }
            "ERROR_MESSAGE" => {
                pending_tool_batch = None;
                // 用户要求历史错误也逐字保留；原生实际将错误写在 error 字段，部分记录使用 content。
                // ERROR_MESSAGE.status=DONE 只说明该记录完成，后面仍可能重试成功，不能据此设置 turn.error / failed。
                let mut texts = Vec::new();
                for text in [
                    entry["error"].as_str(),
                    entry["error"]["message"].as_str(),
                    entry["content"].as_str(),
                    entry["error"]["details"].as_str(),
                ].into_iter().flatten() {
                    if !text.is_empty() && !texts.contains(&text) {
                        texts.push(text);
                    }
                }
                if texts.is_empty() {
                    continue;
                }
                if turns.is_empty() {
                    turns.push(json!({
                        "id": format!("agy-local-turn-{step_index}"),
                        "status": "completed",
                        "_nativeRequestTimestamps": true,
                        "items": [],
                    }));
                }
                let mut item = json!({
                    "id": format!("agy-local-error-{step_index}"),
                    "type": "error",
                    "source": "antigravity",
                    "message": texts[0],
                    "nativeMessage": texts[0],
                });
                if texts.len() > 1 {
                    item["nativeDetails"] = json!(&texts[1..]);
                }
                if ts_ms > 0 {
                    item["recordedAtMs"] = json!(ts_ms);
                }
                let items = turns.last_mut().unwrap()["items"].as_array_mut().unwrap();
                if let Some(existing) = items.iter_mut().find(|known| known["id"] == item["id"]) {
                    *existing = item;
                } else {
                    items.push(item);
                }
            }
            "GENERIC" => {
                // 紧随 PLANNER_RESPONSE 工具批次后的 GENERIC 记录通过共享 TranscriptToolBatch 按槽位游标一一对应：
                // - 未截断 DONE 命中 ask_question 时回写 questionAnswers；
                // - agy 1.5.22+ 被取消/中断的 GENERIC 记录将对应工具与当前轮次标为 `interrupted`（同轮后续若再产出正常回复会恢复为 `completed`）；
                // - 后台 run_command 的 RUNNING 记录推进游标但不改写条目状态，并行交错 RUNNING->终态互不覆盖。
                let status = entry["status"].as_str().unwrap_or("");
                if let Some(batch) = pending_tool_batch.as_mut()
                    && let Some((outcome, batch_status)) =
                        batch.consume_generic(step_index, source, status)
                {
                    match outcome {
                        BatchStepConsume::Matched { slot: &slot, exhausted } => {
                            if let Some((turn_idx, item_idx, is_untruncated_ask)) = slot {
                                if batch_status == GenericBatchStatus::Done
                                    && is_untruncated_ask
                                    && !super::subagents::entry_content_truncated(&entry)
                                    && let Some(content) = entry["content"].as_str()
                                    && let Some(item) = turns
                                        .get_mut(turn_idx)
                                        .and_then(|t| t["items"].as_array_mut())
                                        .and_then(|items| items.get_mut(item_idx))
                                    && let Some(answers) =
                                        super::elicitation::parse_ask_question_answers(&item["arguments"], content)
                                {
                                    item["questionAnswers"] = json!(answers);
                                } else if batch_status == GenericBatchStatus::Canceled
                                    && let Some(turn) = turns.get_mut(turn_idx)
                                {
                                    if let Some(item) = turn["items"]
                                        .as_array_mut()
                                        .and_then(|items| items.get_mut(item_idx))
                                        && item["type"] != "collabAgentToolCall"
                                    {
                                        item["status"] = json!("interrupted");
                                    }
                                    turn["status"] = json!("interrupted");
                                }
                            }
                            if exhausted {
                                pending_tool_batch = None;
                            }
                        }
                        BatchStepConsume::Overflow => {
                            pending_tool_batch = None;
                        }
                        BatchStepConsume::DuplicateOrStale => {}
                    }
                }
            }
            _ if source == "USER" => {
                pending_tool_batch = None;
                let user_text = extract_user_request_text(entry["content"].as_str().unwrap_or(""));
                if !user_text.is_empty() {
                    let mut user_item = json!({
                        "type": "userMessage",
                        "id": format!("agy-local-user-{step_index}"),
                        "content": [{ "type": "text", "text": user_text }],
                    });
                    if ts_ms > 0 {
                        user_item["sentAtMs"] = json!(ts_ms);
                    }
                    turns.push(json!({
                        "id": format!("agy-local-turn-{step_index}"),
                        "status": if is_canceled_step_status(entry_status) { "interrupted" } else { "completed" },
                        "createdAt": ts_ms,
                        "completedAt": ts_ms,
                        "turnStartedAtMs": ts_ms,
                        "turnCompletedAtMs": ts_ms,
                        "_nativeRequestTimestamps": true,
                        "items": [user_item],
                    }));
                }
            }
            _ => {}
        }
        // 在当前步骤的轮次项落位后再观察子智能体生命周期，使 invoke_subagent 能在 GENERIC 回执或回信到达时就地升级。
        subagent_observer.observe(native_id, &entry, ts_ms, &mut turns);
    }

    let mut groups: BTreeMap<usize, Vec<Value>> = BTreeMap::new();
    for (owner, usage) in usage_calls.values() {
        groups.entry(*owner).or_default().push(usage.clone());
    }
    for (index, turn) in turns.iter_mut().enumerate() {
        if let Some(usages) = groups.get(&index) {
            turn["_acpUsage"] = super::transcript_metrics::combine(usages);
        } else if usage_complete {
            turn["_agyNoModelUsage"] = json!(true);
        }
        if !usage_complete { turn["_agyUsageIncomplete"] = json!(true); }
    }
    let all = super::transcript_metrics::combine(
        &usage_calls.values().map(|(_, u)| u.clone()).collect::<Vec<_>>());
    let latest_checkpoint_step = checkpoints
        .iter()
        .map(|cp| cp.step)
        .chain(latest_checkpoint_step)
        .max();
    let mut last_token_usage = Value::Null;
    // 对齐 transcript_metrics.rs：若检查点晚于末次 PLANNER_RESPONSE，则不把压缩前的上下文占用写回上下文环。
    if let Some((last_step, (_, last))) = usage_calls.iter().next_back()
        && latest_checkpoint_step.is_none_or(|cp_step| *last_step >= cp_step)
        && let Some(total) = super::transcript_metrics::total(last).filter(|n| *n > 0)
    {
        last_token_usage = json!({
            "last":{"totalTokens":total,"inputTokens":last["inputTokens"],
                "uncachedInputTokens":last["uncachedInputTokens"],"cachedInputTokens":last["cachedReadTokens"],
                "outputTokens":last["outputTokens"],"reasoningOutputTokens":last["thoughtTokens"]},
            "total":{"totalTokens":if usage_complete { all["totalTokens"].clone() } else { Value::Null },
                "inputTokens":all["inputTokens"],"cachedInputTokens":all["cachedReadTokens"],
                "outputTokens":all["outputTokens"],"reasoningOutputTokens":all["thoughtTokens"]},
        });
    }
    if let Some(window) = known_antigravity_context_window(&last_model) {
        if !last_token_usage.is_object() { last_token_usage = json!({}); }
        last_token_usage["modelContextWindow"] = json!(window);
        last_token_usage["modelContextWindowSource"] = json!({"kind":"model-default","key":last_model});
    }
    LocalTranscript {
        turns,
        background_tasks: notices.tasks,
        checkpoints,
        subagent_spawns: subagent_observer.into_spawn_candidates(),
        model: last_model,
        effort: last_effort,
        token_usage: last_token_usage,
        mtime_ms: 0,
        file_len: 0,
        rewound_turns: Vec::new(),
    }
}

pub(super) fn extract_user_request_text(raw: &str) -> String {
    if let Some(start) = raw.find("<USER_REQUEST>") {
        let after = &raw[start + "<USER_REQUEST>".len()..];
        let body = after
            // 使用 rfind 匹配闭合标签，防止用户引用内容（如本仓库代码/日志）包含字面量 `</USER_REQUEST>` 时被提前截断。
            .rfind("</USER_REQUEST>")
            .map(|end| &after[..end])
            .unwrap_or(after);
        return body.trim().to_owned();
    }
    let without_meta = raw
        .split("<ADDITIONAL_METADATA>")
        .next()
        .unwrap_or(raw)
        .split("<USER_SETTINGS>")
        .next()
        .unwrap_or(raw);
    without_meta.trim().to_owned()
}

pub(crate) fn split_model_effort(model: &str) -> (String, String) {
    for suffix in ["-xhigh", "-high", "-medium", "-low", "-max", "-minimal"] {
        if let Some(base) = model.strip_suffix(suffix)
            && !base.is_empty()
        {
            return (base.to_owned(), suffix[1..].to_owned());
        }
    }
    (model.to_owned(), String::new())
}

/// 已知 Antigravity 模型上下文容量表：在未收到实时 `acp.usage_update.size` 前提供准确容量以渲染环形进度，
/// 实时 ACP 返回 `size` 后仍优先采用原生容量（见 `projection::merge_token_usage`，默认表不得覆盖同模型原生值）。
pub(crate) fn known_antigravity_context_window(model: &str) -> Option<u64> {
    let lower = model.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.starts_with("gemini-") || lower.starts_with("orchestrator") {
        Some(1_048_576)
    } else if let Some(rest) = lower.strip_prefix("claude-") {
        // 用户要求（2026-12-07）：agy 账号下 Claude 上下文不能再显示 200k。按 agy 1.5.25 ACP `usage_update.size`
        // 实测，Claude Opus 5.5 / Sonnet 5.5 均为 1,000,000；第 5 代及以后（`claude-<系列>-<主版本>-...`，主版本 ≥ 5）
        // 默认 1M，更早的 Claude（含 `claude-3-5-sonnet` 旧命名）仍按 200k。这里只是无实测值时的兜底。
        let mut parts = rest.split('-');
        let family = parts.next().unwrap_or_default();
        let major = parts.next().and_then(|v| v.parse::<u32>().ok());
        if !family.is_empty() && family.parse::<u32>().is_err() && major.is_some_and(|m| m >= 5) {
            Some(1_000_000)
        } else {
            Some(200_000)
        }
    } else if lower.starts_with("gpt-oss-") {
        Some(131_072)
    } else {
        None
    }
}

fn project_local_tool_call(
    step_index: u64,
    idx: usize,
    call: &Value,
    tool_calls_truncated: bool,
    initial_status: &str,
) -> Option<Value> {
    let name = call["name"].as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    let args = call.get("args").cloned().unwrap_or_else(|| json!({}));
    let id = format!("agy-local-tool-{step_index}-{idx}");
    match name {
        "run_command" => {
            let cmd = args["CommandLine"]
                .as_str()
                .or_else(|| args["command"].as_str())
                .unwrap_or("");
            Some(json!({
                "id": id,
                "type": "commandExecution",
                "command": cmd,
                "status": initial_status,
            }))
        }
        "edit_file" | "write_file" | "replace_file_content" | "multi_replace_file_content" | "write_to_file" => {
            // 仅在原生转录未截断 tool_calls 时还原真实 diff（transcript_full.jsonl）；
            // 紧凑 transcript.jsonl 的 truncated_fields 含 tool_calls 时参数已被截断，不伪造残缺补丁。
            let changes = if !tool_calls_truncated {
                let built = super::projection::build_changes_from_tool_input(name, &args);
                if !built.is_empty() {
                    built
                } else {
                    fallback_local_file_changes(name, &args)
                }
            } else {
                fallback_local_file_changes(name, &args)
            };
            Some(json!({
                "id": id,
                "type": "fileChange",
                "changes": changes,
                "status": initial_status,
            }))
        }
        "search_web" => {
            let query = args["query"]
                .as_str()
                .or_else(|| args["Query"].as_str())
                .unwrap_or("");
            Some(json!({
                "id": id,
                "type": "webSearch",
                "source": "antigravity",
                "query": query,
                "action": { "type": "search", "query": query },
                "contentItems": [],
                "status": initial_status,
            }))
        }
        _ if name.starts_with("mcp__") || name.starts_with("mcp_") => {
            let stripped = name
                .strip_prefix("mcp__")
                .or_else(|| name.strip_prefix("mcp_"))
                .unwrap_or(name);
            let (server, tool) = stripped
                .split_once("__")
                .or_else(|| stripped.split_once('_'))
                .unwrap_or(("mcp", stripped));
            Some(json!({
                "id": id,
                "type": "mcpToolCall",
                "source": "antigravity",
                "server": server,
                "tool": tool,
                "arguments": args,
                "status": initial_status,
            }))
        }
        "invoke_subagent" => {
            let display_name = super::subagents::display_name_from_args(&args);
            let mut item = json!({
                "id": id,
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": display_name,
                "arguments": args,
                "status": initial_status,
            });
            if initial_status == "interrupted" {
                item["displayStatus"] = json!("interrupted");
            }
            Some(item)
        }
        // Antigravity 内置工具（如 read_file、grep_search、find_by_name、list_dir 等）
        // 统一投影为 `source: "antigravity"` 的 `dynamicToolCall`，避免在活动折叠行误报为“已使用 antigravity 集成”。
        _ => {
            let mut normalized_args = args;
            if let Some(raw_path) = normalized_args["Path"].as_str().filter(|s| !s.is_empty()) {
                normalized_args["Path"] = json!(super::projection::normalize_acp_file_path(raw_path));
            }
            Some(json!({
                "id": id,
                "type": "dynamicToolCall",
                "source": "antigravity",
                "tool": name,
                "arguments": normalized_args,
                "status": initial_status,
            }))
        }
    }
}

fn fallback_local_file_changes(name: &str, args: &Value) -> Vec<Value> {
    let raw_path = args["Path"]
        .as_str()
        .or_else(|| args["TargetFile"].as_str())
        .or_else(|| args["path"].as_str())
        .unwrap_or("");
    let path = super::projection::normalize_acp_file_path(raw_path);
    if path.is_empty() {
        return Vec::new();
    }
    let is_create = matches!(name, "write_file" | "write_to_file")
        && args["Overwrite"] != true
        && args["Append"] != true;
    vec![json!({
        "path": path,
        "kind": if is_create { "add" } else { "update" },
        "diff": "",
    })]
}

pub(crate) fn valid_slash_command_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= 256
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-'))
}

/// 校验技能文件为非符号链接/NTFS Junction 且体积未超限的普通文件。
fn valid_skill_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| {
        !is_symlink_or_reparse(&meta) && meta.is_file() && meta.len() <= MAX_SKILL_BYTES
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum SkillPreIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for SkillPreIdent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNumeric(_)) => std::cmp::Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => std::cmp::Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for SkillPreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SkillSemver {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<SkillPreIdent>,
}

impl Ord for SkillSemver {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(|| match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                (true, true) => std::cmp::Ordering::Equal,
                (true, false) => std::cmp::Ordering::Greater,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => self.prerelease.cmp(&other.prerelease),
            })
    }
}

impl PartialOrd for SkillSemver {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_semver_u64(raw: &str) -> Option<u64> {
    if raw.is_empty()
        || !raw.bytes().all(|b| b.is_ascii_digit())
        || (raw.len() > 1 && raw.starts_with('0'))
    {
        return None;
    }
    raw.parse::<u64>().ok()
}

fn parse_skill_semver(raw: &str) -> Option<SkillSemver> {
    let trimmed = raw.strip_prefix('v').or_else(|| raw.strip_prefix('V')).unwrap_or(raw);
    let without_build = trimmed.split_once('+').map_or(trimmed, |(core, _)| core);
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p)),
        Some(_) => return None,
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parse_semver_u64(parts.next()?)?;
    let minor = parse_semver_u64(parts.next()?)?;
    let patch = parse_semver_u64(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    let prerelease = match pre {
        Some(p) => {
            let mut items = Vec::new();
            for ident in p.split('.') {
                if ident.is_empty() {
                    return None;
                }
                if ident.bytes().all(|b| b.is_ascii_digit()) {
                    items.push(SkillPreIdent::Numeric(parse_semver_u64(ident)?));
                } else if ident.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                    items.push(SkillPreIdent::AlphaNumeric(ident.to_owned()));
                } else {
                    return None;
                }
            }
            items
        }
        None => Vec::new(),
    };
    Some(SkillSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

/// 解析技能目录中的 `SKILL.md`：
/// 1) 优先读取直接子文件 `<folder>/SKILL.md`；
/// 2) 对齐 agy 1.5.21 版本化技能目录 `<package>/<version>/SKILL.md`：直接先探测 `stable/SKILL.md`，
///    否则遍历最多 `MAX_CANDIDATE_SCAN_ENTRIES` 个子目录取最高 SemVer（全面拦截符号链接与 Windows NTFS Junction）。
fn resolve_skill_entry_file(folder: &Path) -> Option<PathBuf> {
    let direct = folder.join("SKILL.md");
    if valid_skill_file(&direct) {
        return Some(direct);
    }
    let stable_dir = folder.join("stable");
    if let Ok(meta) = std::fs::symlink_metadata(&stable_dir)
        && !is_symlink_or_reparse(&meta)
        && meta.is_dir()
    {
        let stable_file = stable_dir.join("SKILL.md");
        if valid_skill_file(&stable_file) {
            return Some(stable_file);
        }
    }
    let entries = std::fs::read_dir(folder).ok()?;
    let mut best_semver: Option<(SkillSemver, PathBuf)> = None;
    for entry in entries.flatten().take(MAX_CANDIDATE_SCAN_ENTRIES) {
        let sub = entry.path();
        let Ok(sub_meta) = std::fs::symlink_metadata(&sub) else {
            continue;
        };
        if is_symlink_or_reparse(&sub_meta) || !sub_meta.is_dir() {
            continue;
        }
        let sub_name = entry.file_name().to_string_lossy().into_owned();
        let Some(ver) = parse_skill_semver(&sub_name) else {
            continue;
        };
        let candidate = sub.join("SKILL.md");
        if !valid_skill_file(&candidate) {
            continue;
        }
        if best_semver.as_ref().is_none_or(|(best, _)| ver > *best) {
            best_semver = Some((ver, candidate));
        }
    }
    best_semver.map(|(_, path)| path)
}

/// 扫描到的单条本地 Skill 摘要（供输入区 `/` 菜单与 AGY 侧边会话动态系统提示词复用）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiscoveredSkillSummary {
    pub name: String,
    pub description: String,
    pub skill_file: PathBuf,
}

fn collect_skill_scan_dirs(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<(&'static str, PathBuf)> {
    let mut dirs: Vec<(&'static str, PathBuf)> = Vec::new();
    if let Some(ws) = workspace_root.filter(|p| p.is_absolute()) {
        dirs.push(("ws-gemini", ws.join(".gemini").join("skills")));
        dirs.push(("ws-agents", ws.join(".agents").join("skills")));
        // 对齐 agy 1.5.21：兼容单数 `.agent/` 目录中的工作区技能。
        dirs.push(("ws-agent", ws.join(".agent").join("skills")));
    }
    if gemini_root.is_absolute() {
        dirs.push(("config", gemini_root.join("config").join("skills")));
        dirs.push(("antigravity", gemini_root.join("antigravity").join("skills")));
        dirs.push(("cli", gemini_root.join("antigravity-cli").join("skills")));
    }
    if let Some(home) = user_home_root.filter(|p| p.is_absolute()) {
        dirs.push(("agents", home.join(".agents").join("skills")));
    }
    dirs
}

/// 扫描当前会话/工作区及用户级目录下的可用 Skills（返回名称、描述与真实 `SKILL.md` 路径）。
pub(crate) fn scan_discovered_skills(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<DiscoveredSkillSummary> {
    let dirs = collect_skill_scan_dirs(gemini_root, user_home_root, workspace_root);
    let mut seen = BTreeSet::new();
    let mut rows: Vec<(String, DiscoveredSkillSummary)> = Vec::new();
    for (_tag, dir) in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let folder = entry.path();
            let Ok(folder_meta) = std::fs::symlink_metadata(&folder) else {
                continue;
            };
            // 用户要求 Skills 通过软链/Junction 统一指向 ~/.agents/skills，放行指向真实目录的链接（仍拒绝断链与非目录）。
            let resolved_folder = if is_symlink_or_reparse(&folder_meta) {
                let Ok(canonical) = std::fs::canonicalize(&folder) else {
                    continue;
                };
                if !std::fs::metadata(&canonical).is_ok_and(|m| m.is_dir()) {
                    continue;
                }
                canonical
            } else if folder_meta.is_dir() {
                folder
            } else {
                continue;
            };
            let Some(skill_file) = resolve_skill_entry_file(&resolved_folder) else {
                continue;
            };
            let Ok(text) = std::fs::read_to_string(&skill_file) else {
                continue;
            };
            let folder_name = entry.file_name().to_string_lossy().into_owned();
            let (parsed_name, description) = parse_skill_frontmatter(&text);
            let name = if parsed_name.is_empty() {
                folder_name
            } else {
                parsed_name
            };
            if !valid_slash_command_name(&name) {
                continue;
            }
            let dedup_key = name.to_ascii_lowercase();
            if matches!(dedup_key.as_str(), "goal" | "compact") || !seen.insert(dedup_key.clone()) {
                continue;
            }
            rows.push((
                dedup_key,
                DiscoveredSkillSummary {
                    name,
                    description,
                    skill_file,
                },
            ));
        }
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    rows.into_iter().map(|(_, v)| v).collect()
}

/// 扫描当前会话/工作区及用户级目录下的可用 Skills，格式化为输入区 `/` 菜单条目。
pub(crate) fn scan_slash_skills(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<Value> {
    scan_discovered_skills(gemini_root, user_home_root, workspace_root)
        .into_iter()
        .map(|item| {
            json!({
                "name": item.name,
                "command": item.name,
                "path": format!("antigravity-skill:{}", item.name),
                "description": item.description,
                "argumentHint": "",
                "backend": "antigravity",
                "source": "antigravity",
            })
        })
        .collect()
}

/// 计算指定实例与工作区的 Skills + MCP 目录轻量指纹（只读元数据，不读文件内容）。
/// 供 `AcpPool` 在新建/恢复/分叉会话时感知外部或设置页的 Skills/MCP 变化并温和退场旧宿主。
pub(crate) fn compute_skills_mcp_fingerprint(
    gemini_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> String {
    use sha2::{Digest, Sha256};

    let Some(root) = gemini_root.filter(|p| p.is_absolute()) else {
        return String::new();
    };
    let user_home = root.parent();
    let mut records: Vec<String> = Vec::new();

    let mcp_path = root.join("config").join("mcp_config.json");
    if let Ok(meta) = std::fs::metadata(&mcp_path) {
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        records.push(format!("mcp|{}|{}", meta.len(), mtime));
    } else {
        records.push("mcp|missing".into());
    }

    for (tag, dir) in collect_skill_scan_dirs(root, user_home, workspace_root) {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut dir_items: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            let folder = entry.path();
            let Ok(folder_meta) = std::fs::symlink_metadata(&folder) else {
                continue;
            };
            let resolved_folder = if is_symlink_or_reparse(&folder_meta) {
                let Ok(canonical) = std::fs::canonicalize(&folder) else {
                    continue;
                };
                if !std::fs::metadata(&canonical).is_ok_and(|m| m.is_dir()) {
                    continue;
                }
                canonical
            } else if folder_meta.is_dir() {
                folder
            } else {
                continue;
            };
            let Some(skill_file) = resolve_skill_entry_file(&resolved_folder) else {
                continue;
            };
            let (len, mtime) = std::fs::metadata(&skill_file)
                .map(|m| {
                    let t = m
                        .modified()
                        .ok()
                        .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_nanos())
                        .unwrap_or(0);
                    (m.len(), t)
                })
                .unwrap_or((0, 0));
            let name = entry.file_name().to_string_lossy().into_owned();
            dir_items.push(format!("{tag}|{name}|{len}|{mtime}"));
        }
        dir_items.sort();
        records.extend(dir_items);
    }

    let mut hasher = Sha256::new();
    for line in records {
        hasher.update(line.as_bytes());
        hasher.update(b"\n");
    }
    format!("{:x}", hasher.finalize())
}

/// 扫描所选 Antigravity 实例的本地用户级 Skills 目录（遵循官方定制路径，不读取项目或凭据）。
pub(crate) fn scan_local_skills(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
) -> Result<Value, ApiError> {
    let mut roots: Vec<(&str, PathBuf)> = vec![
        ("config", gemini_root.join("config").join("skills")),
        ("antigravity", gemini_root.join("antigravity").join("skills")),
        ("cli", gemini_root.join("antigravity-cli").join("skills")),
    ];
    if let Some(home) = user_home_root {
        roots.push(("agents", home.join(".agents").join("skills")));
    }

    let mut seen = BTreeSet::new();
    let mut rows: Vec<(String, Value)> = Vec::new();
    for (scope, dir) in roots {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let folder = entry.path();
            let Ok(folder_meta) = std::fs::symlink_metadata(&folder) else {
                continue;
            };
            // 用户要求 Skills 通过软链/Junction 统一指向 ~/.agents/skills，放行指向真实目录的链接（仍拒绝断链与非目录）。
            let resolved_folder = if is_symlink_or_reparse(&folder_meta) {
                let Ok(canonical) = std::fs::canonicalize(&folder) else {
                    continue;
                };
                if !std::fs::metadata(&canonical).is_ok_and(|m| m.is_dir()) {
                    continue;
                }
                canonical
            } else if folder_meta.is_dir() {
                folder
            } else {
                continue;
            };
            let Some(skill_file) = resolve_skill_entry_file(&resolved_folder) else {
                continue;
            };
            let Ok(text) = std::fs::read_to_string(&skill_file) else {
                continue;
            };
            let folder_name = entry.file_name().to_string_lossy().into_owned();
            let (parsed_name, description) = parse_skill_frontmatter(&text);
            let name = if parsed_name.is_empty() {
                folder_name
            } else {
                parsed_name
            };
            let dedup_key = name.to_ascii_lowercase();
            if name.is_empty() || !seen.insert(dedup_key.clone()) {
                continue;
            }
            rows.push((
                dedup_key,
                json!({
                    "id": format!("antigravity-skill:{name}"),
                    "name": name,
                    "description": description,
                    "scope": scope,
                    "enabled": true,
                    "canToggle": false,
                    "readOnlyReason": "目录发现",
                }),
            ));
        }
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let data: Vec<Value> = rows.into_iter().map(|(_, row)| row).collect();
    Ok(json!({
        "data": data,
        "message": "扫描所选实例用户目录中的 Skills（~/.gemini/config/skills、~/.gemini/antigravity/skills 与 ~/.agents/skills）；目录内 Skill 默认自动生效。",
    }))
}

fn parse_skill_frontmatter(text: &str) -> (String, String) {
    let trimmed = text.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed
        .strip_prefix("---\r\n")
        .or_else(|| trimmed.strip_prefix("---\n"))
    else {
        return (String::new(), String::new());
    };
    let mut name = String::new();
    let mut description = String::new();
    let mut summary = String::new();
    let mut multiline_target: Option<&str> = None;
    let mut desc_lines: Vec<String> = Vec::new();
    let mut summary_lines: Vec<String> = Vec::new();
    for line in rest.lines() {
        let stripped = line.trim_end_matches('\r');
        if stripped.trim() == "---" {
            break;
        }
        if let Some(target) = multiline_target {
            if stripped.starts_with(' ') || stripped.starts_with('\t') || stripped.trim().is_empty() {
                let part = stripped.trim();
                if !part.is_empty() {
                    if target == "description" {
                        desc_lines.push(part.to_owned());
                    } else {
                        summary_lines.push(part.to_owned());
                    }
                }
                continue;
            }
            multiline_target = None;
        }
        if let Some(val) = stripped.strip_prefix("name:") {
            name = unquote_yaml_scalar(val);
        } else if let Some(val) = stripped.strip_prefix("description:") {
            let trimmed_val = val.trim();
            if matches!(trimmed_val, ">" | ">-" | "|" | "|-") {
                multiline_target = Some("description");
            } else {
                description = unquote_yaml_scalar(trimmed_val);
            }
        } else if let Some(val) = stripped.strip_prefix("summary:") {
            // 对齐 agy 1.5.23：支持 frontmatter `summary` 字段作为缺失 `description` 时的摘要回退。
            let trimmed_val = val.trim();
            if matches!(trimmed_val, ">" | ">-" | "|" | "|-") {
                multiline_target = Some("summary");
            } else {
                summary = unquote_yaml_scalar(trimmed_val);
            }
        }
    }
    if description.is_empty() && !desc_lines.is_empty() {
        description = desc_lines.join(" ");
    }
    if description.is_empty() {
        description = if !summary.is_empty() {
            summary
        } else {
            summary_lines.join(" ")
        };
    }
    if description.chars().count() > 260 {
        description = format!("{}…", description.chars().take(259).collect::<String>());
    }
    (name, description)
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2
        && ((s.starts_with('\'') && s.ends_with('\''))
            || (s.starts_with('"') && s.ends_with('"')))
    {
        return s[1..s.len() - 1].trim().to_owned();
    }
    s.to_owned()
}

pub(crate) fn mcp_config_path(gemini_root: &Path) -> PathBuf {
    gemini_root.join("config").join("mcp_config.json")
}

pub(crate) fn hooks_config_path(gemini_root: &Path) -> PathBuf {
    gemini_root.join("config").join("hooks.json")
}

/// 读取 Antigravity 用户级 `~/.gemini/config/mcp_config.json`（只返回名称、传输方式与启停状态，不暴露 env/headers/url 凭据）。
pub(crate) fn read_mcp_inventory(gemini_root: &Path) -> Result<(Value, String), ApiError> {
    let path = mcp_config_path(gemini_root);
    let (text, revision) = permissions::read_file(&path)?;
    let document: Value = if text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|_| ApiError::new(422, "Antigravity mcp_config.json 格式无效，未覆盖原文件"))?
    };
    if !document.is_object() {
        return Err(ApiError::new(422, "Antigravity mcp_config.json 必须为 JSON 对象"));
    }
    let servers = match document.get("mcpServers") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => {
            return Err(ApiError::new(
                422,
                "Antigravity mcp_config.json 中的 mcpServers 必须为对象",
            ));
        }
    };
    let mut rows: Vec<(String, Value)> = servers
        .into_iter()
        .flatten()
        .filter(|(_, val)| val.is_object())
        .map(|(name, val)| {
            let enabled = if let Some(disabled) = val["disabled"].as_bool() {
                !disabled
            } else if let Some(enabled) = val["enabled"].as_bool() {
                enabled
            } else {
                true
            };
            let transport = if val["command"].is_string() {
                "stdio"
            } else if val["url"].is_string() || val["serverUrl"].is_string() {
                "http"
            } else {
                "未指定连接方式"
            };
            (
                name.to_ascii_lowercase(),
                json!({
                    "id": name,
                    "name": name,
                    "enabled": enabled,
                    "canToggle": true,
                    "transport": transport,
                }),
            )
        })
        .collect();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let data: Vec<Value> = rows.into_iter().map(|(_, row)| row).collect();
    Ok((
        json!({
            "data": data,
            "message": "仅管理所选实例的用户级 ~/.gemini/config/mcp_config.json；增删 MCP 服务可继续使用 agy mcp 命令。",
        }),
        revision,
    ))
}

/// 切换 `~/.gemini/config/mcp_config.json` 中已有 MCP 服务的启用状态，保留原文件其他键、环境变量与换行风格。
pub(crate) async fn update_mcp_server_enabled(
    gemini_root: &Path,
    expected_revision: &str,
    change: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let id = change["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 200)
        .ok_or_else(|| ApiError::new(400, "请选择当前实例的 MCP 服务"))?;
    let enabled = change["enabled"]
        .as_bool()
        .ok_or_else(|| ApiError::new(400, "MCP 开关必须为布尔值"))?;
    let path = mcp_config_path(gemini_root);
    let (text, revision) = permissions::read_file(&path)?;
    if revision != expected_revision {
        return Err(ApiError::new(409, "Antigravity MCP 配置已变化，请重新读取后再保存"));
    }
    let mut document: Value = if text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|_| ApiError::new(422, "Antigravity mcp_config.json 格式无效，未覆盖原文件"))?
    };
    let server = document["mcpServers"]
        .as_object_mut()
        .and_then(|map| map.get_mut(id))
        .and_then(Value::as_object_mut)
        .ok_or_else(|| ApiError::new(409, "MCP 服务已不在当前实例中，请重新读取"))?;
    if enabled {
        server.remove("disabled");
        if server.contains_key("enabled") {
            server.insert("enabled".into(), json!(true));
        }
    } else {
        server.insert("disabled".into(), json!(true));
        if server.contains_key("enabled") {
            server.insert("enabled".into(), json!(false));
        }
    }
    let output = format_json_preserving_style(&text, &document);
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    permit
        .commit(|| permissions::save_file(&path, &output, &revision))
        .map_err(super::super::authorization_error)
}

/// 读取 Antigravity 用户级 `~/.gemini/config/hooks.json`（只返回具名钩子、监听事件和启停状态，不暴露 shell 命令原文）。
pub(crate) fn read_hooks_inventory(gemini_root: &Path) -> Result<(Value, String), ApiError> {
    let path = hooks_config_path(gemini_root);
    let (text, revision) = permissions::read_file(&path)?;
    let document: Value = if text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|_| ApiError::new(422, "Antigravity hooks.json 格式无效，未覆盖原文件"))?
    };
    let Some(map) = document.as_object() else {
        return Err(ApiError::new(422, "Antigravity hooks.json 必须为 JSON 对象"));
    };
    let mut rows: Vec<(String, Value)> = map
        .iter()
        .filter(|(_, val)| val.is_object())
        .map(|(name, val)| {
            let enabled = val["enabled"].as_bool().unwrap_or(true);
            let mut events = Vec::new();
            let mut rule_count = 0usize;
            for event in HOOK_EVENTS {
                if let Some(arr) = val.get(*event).and_then(Value::as_array)
                    && !arr.is_empty()
                {
                    events.push(*event);
                    rule_count += arr.len();
                }
            }
            let description = if events.is_empty() {
                "未配置事件处理器".to_owned()
            } else {
                format!("{}（共 {} 条）", events.join("、"), rule_count)
            };
            (
                name.to_ascii_lowercase(),
                json!({
                    "id": name,
                    "name": name,
                    "description": description,
                    "enabled": enabled,
                    "canToggle": true,
                }),
            )
        })
        .collect();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let data: Vec<Value> = rows.into_iter().map(|(_, row)| row).collect();
    Ok((
        json!({
            "data": data,
            "enabled": Value::Null,
            "message": "仅管理所选实例的用户级 ~/.gemini/config/hooks.json；每个具名钩子支持独立启停，插件钩子继续由插件管理。",
        }),
        revision,
    ))
}

/// 切换 `~/.gemini/config/hooks.json` 中已有具名钩子的 `enabled` 字段。
pub(crate) async fn update_hook_enabled(
    gemini_root: &Path,
    expected_revision: &str,
    change: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let id = change["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 200)
        .ok_or_else(|| ApiError::new(400, "请选择当前实例的钩子"))?;
    let enabled = change["enabled"]
        .as_bool()
        .ok_or_else(|| ApiError::new(400, "钩子开关必须为布尔值"))?;
    let path = hooks_config_path(gemini_root);
    let (text, revision) = permissions::read_file(&path)?;
    if revision != expected_revision {
        return Err(ApiError::new(409, "Antigravity 钩子配置已变化，请重新读取后再保存"));
    }
    let mut document: Value = if text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|_| ApiError::new(422, "Antigravity hooks.json 格式无效，未覆盖原文件"))?
    };
    let hook = document
        .as_object_mut()
        .and_then(|map| map.get_mut(id))
        .and_then(Value::as_object_mut)
        .ok_or_else(|| ApiError::new(409, "该钩子已不在当前实例中，请重新读取"))?;
    hook.insert("enabled".into(), json!(enabled));
    let output = format_json_preserving_style(&text, &document);
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    permit
        .commit(|| permissions::save_file(&path, &output, &revision))
        .map_err(super::super::authorization_error)
}

fn format_json_preserving_style(original: &str, document: &Value) -> String {
    let ending = if original.contains("\r\n") { "\r\n" } else { "\n" };
    let mut output = serde_json::to_string_pretty(document)
        .expect("JSON 序列化不应失败")
        .replace('\n', ending);
    if original.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    output.push_str(ending);
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    fn background_rows(commands: &[&str]) -> Vec<Value> {
        let mut calls = vec![json!({"name":"read_file","args":{"Path":"sample.txt"}})];
        calls.extend(commands.iter().map(|command| json!({"name":"run_command","args":{"CommandLine":command}})));
        let mut rows = vec![
            json!({"type":"USER_INPUT","step_index":0,"content":"测试"}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,"tool_calls":calls}),
            json!({"type":"GENERIC","source":"MODEL","status":"DONE","step_index":2,"content":"普通文件内容"}),
        ];
        for (i, command) in commands.iter().enumerate() {
            let step = i + 3;
            rows.push(json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":step,
                "created_at":"2026-11-30T01:00:00Z",
                "content":format!("Created At: 2026-11-30T01:00:00Z\nTool is running as a background task with task id: local/task-{step}\nTask Description: {command}\nTask logs are available at: file:///native/task-{step}.log")}));
        }
        rows
    }

    fn background_end(step: usize, task: usize, priority: &str, disposition: &str, result: &str) -> Value {
        json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":step,
            "content":format!("The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T01:00:05Z sender=local/task-{task} priority=MESSAGE_PRIORITY_{priority} content=Task id \"local/task-{task}\" {disposition}\n{result}\n\nCommand output:\n  原始输出\n第二行  \n</SYSTEM_MESSAGE>")})
    }

    fn parse_background_rows(rows: &[Value]) -> LocalTranscript {
        parse_transcript_jsonl(&rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n"), "local")
    }

    #[test]
    fn background_tasks_include_mixed_parallel_commands_and_low_priority_cancellation() {
        let mut rows = background_rows(&["first\nsecond", "another"]);
        rows.push(background_end(5, 4, "LOW", "was canceled with result:", "Tool execution was canceled"));
        rows.push(background_end(6, 3, "HIGH", "finished with result:", "Command exited with code 0."));
        let parsed = parse_background_rows(&rows);
        assert_eq!(parsed.background_tasks.len(), 2);
        assert_eq!(parsed.background_tasks[0]["backgroundStatus"], "completed");
        assert_eq!(parsed.background_tasks[1]["backgroundDisposition"], "cancelled");
        assert_eq!(parsed.background_tasks[0]["command"], "first\nsecond");
        assert_eq!(parsed.background_tasks[0]["aggregatedOutput"], "  原始输出\n第二行  ");
        assert_eq!(parsed.turns[0]["items"][2]["backgroundTaskId"], "local/task-3");
        assert_eq!(parsed.turns[0]["items"][3]["backgroundTaskId"], "local/task-4");
        assert!(parsed.turns[0]["items"].as_array().unwrap().iter().all(|i| i["type"] != "backgroundTaskContinuation"));
    }

    #[test]
    fn background_tasks_keep_duplicate_commands_separate_without_guessing_chat_owners() {
        let mut rows = background_rows(&["same", "same"]);
        rows.push(background_end(5, 3, "HIGH", "finished with result:", "Command exited with code 0."));
        rows.push(background_end(6, 4, "HIGH", "finished with result:", "Command exited with code 7."));
        rows.push(rows[5].clone());
        let parsed = parse_background_rows(&rows);
        assert_eq!(parsed.background_tasks.len(), 2);
        assert_eq!(parsed.background_tasks[0]["exitCode"], 0);
        assert_eq!(parsed.background_tasks[1]["exitCode"], 7);
        assert!(parsed.turns[0]["items"].as_array().unwrap().iter().all(|i| i["backgroundTaskId"].is_null()));
        let view = crate::background_tasks::historical(&[json!({"items":parsed.background_tasks})], None);
        assert_eq!(view.len(), 2);
        assert!(view.values().all(|row| row["canStop"] == false && row.get("output").is_none()));
    }

    #[test]
    fn background_tasks_accept_verified_receipts_between_parallel_results() {
        let mut rows = background_rows(&["first", "second"]);
        let mut second = rows.pop().unwrap();
        rows.push(background_end(4, 3, "HIGH", "finished with result:", "Command exited with code 0."));
        second["step_index"] = json!(5);
        second["content"] = json!(second["content"].as_str().unwrap().replace("task-4", "task-5"));
        rows.push(second);
        rows.push(background_end(6, 5, "LOW", "was canceled with result:", "Tool execution was canceled"));
        let parsed = parse_background_rows(&rows);
        assert_eq!(parsed.background_tasks.len(), 2);
        assert_eq!(parsed.background_tasks[0]["backgroundStatus"], "completed");
        assert_eq!(parsed.background_tasks[1]["backgroundDisposition"], "cancelled");
    }

    #[test]
    fn background_tasks_require_native_launch_scope_and_exact_command_description() {
        let original = background_rows(&["work"]);
        for (field, value) in [
            ("source", json!("USER")),
            ("status", json!("DONE")),
            ("step_index", json!(99)),
            ("content", json!(original[3]["content"].as_str().unwrap().replace("local/task-", "other/task-"))),
            ("content", json!(original[3]["content"].as_str().unwrap().replace("Task Description: work", "Task Description: workload"))),
            ("content", json!("stdout\nTool is running as a background task with task id: local/task-3")),
        ] {
            let mut rows = original.clone();
            rows[3][field] = value;
            rows.push(background_end(4, 3, "HIGH", "finished with result:", "Command exited with code 0."));
            assert!(parse_background_rows(&rows).background_tasks.is_empty(), "{field}");
        }
        let mut rows = original;
        rows.push(background_end(4, 3, "HIGH", "finished with result:", "Command exited with code 0."));
        let text = format!("{}\n{{broken", rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n"));
        let parsed = parse_transcript_jsonl(&text, "local");
        assert_eq!(parsed.background_tasks[0]["backgroundStatus"], "completed", "截断尾行不能清除已经核实的结果");
    }

    #[test]
    fn background_task_receipts_only_explain_a_verified_native_continuation() {
        const LAUNCH: &str = "Tool is running as a background task with task id: local/task-2";
        let receipt = |tail: &str, first: &str| format!(
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T02:56:50Z sender=local/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id \"local/task-2\" {tail}\n{first}\n\nCommand output:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>");
        let rows = vec![
            json!({"type":"USER_INPUT","step_index":0,"content":"跑测试"}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,
                "tool_calls":[{"name":"run_command","args":{"CommandLine":"test"}}]}),
            json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":2,"content":LAUNCH}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":3,"content":"已转入后台"}),
            json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":4,
                "content":receipt("finished with result:", "Command exited with code 0.")}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":5,"content":"原生回复"})
        ];
        let parse = |rows: &[Value]| parse_transcript_jsonl(&rows.iter().map(Value::to_string)
            .collect::<Vec<_>>().join("\n"), "local").turns;
        let count = |turns: &[Value]| turns.iter().flat_map(|turn| turn["items"].as_array().unwrap())
            .filter(|item| item["type"] == "backgroundTaskContinuation").count();
        assert_eq!(count(&parse(&rows[..5])), 0, "只有回执，没有续跑");
        let projected = parse(&rows);
        let items = projected[0]["items"].as_array().unwrap();
        assert_eq!(items[1]["backgroundStatus"], "completed");
        assert_eq!(items[1]["aggregatedOutput"], "Command exited with code 0.");
        assert_eq!(items[3]["type"], "backgroundTaskContinuation");
        assert_eq!(items[4]["text"], "原生回复");
        let mut managed = vec![json!({"id":"agy-turn-test","error":{"message":"原错误"},"items":[
            {"type":"commandExecution","id":"agy-tool-one","command":"test","aggregatedOutput":LAUNCH},
            {"type":"agentMessage","id":"agy-msg-one","text":"原生回复"}]})];
        assert!(super::super::task_notices::has_unsettled_command(&managed[0], "local"));
        assert!(!super::super::task_notices::has_unsettled_command(&managed[0], "different"));
        for _ in 0..2 { super::super::task_notices::merge_managed(&mut managed, &projected); }
        assert_eq!(count(&managed), 1);
        assert_eq!(managed[0]["items"][1]["id"], items[3]["id"]);
        assert_eq!(managed[0]["items"][2]["id"], "agy-msg-one");
        assert_eq!(managed[0]["items"][0]["aggregatedOutput"], "Command exited with code 0.");
        assert_eq!(managed[0]["error"]["message"], "原错误");
        assert!(!super::super::task_notices::has_unsettled_command(&managed[0], "local"));
        for (tail, line, expected) in [
            ("finished with result:", "Command exited with code 1.", "failed"),
            ("was canceled with result:", "Tool execution was canceled", "stopped"),
            ("finished with result:", "arbitrary tool output", "unknown"),
        ] {
            let mut sample = rows.clone();
            sample[4]["content"] = json!(receipt(tail, line));
            let result = parse(&sample);
            assert_eq!(count(&result), 0);
            assert_eq!(result[0]["items"][1]["backgroundStatus"], expected);
            let records=crate::background_tasks::historical(&result, Some("local/task-2"));
            let row=records.get("local/task-2").expect("已核实的所属命令");
            assert_eq!(row["status"], if expected=="stopped" {"cancelled"} else {expected});
            assert_eq!(row["canStop"],false);
            let view=crate::background_tasks::result("local",records.into_values().collect(),None,None);
            assert_eq!(view["records"].as_array().unwrap().len(),usize::from(expected!="unknown"));
            assert_eq!(result[0]["items"].as_array().unwrap().last().unwrap()["text"], "原生回复");
        }
        for (row, key, value) in [(4,"source",json!("USER")),(5,"step_index",json!(7)),
            (3,"tool_calls",json!([{"name":"read_file"}])),(2,"content",json!("lookalike")),
            (4,"content",json!(receipt("finished with result:","Command exited with code 0.").replace("sender=local","sender=other")))] {
            let mut sample = rows.clone(); sample[row][key] = value;
            assert_eq!(count(&parse(&sample)), 0, "{key}");
        }
    }

    #[test]
    fn history_error_records_preserve_native_fields_and_record_time() {
        let raw = " \tQuota  exceeded\r\n重置：2:40pm (America/Los_Angeles)  \n";
        let detail = "  <native-detail>\r\n保留原文\t";
        let entries = [
            json!({"type":"USER_INPUT","step_index":0,"content":"question"}),
            json!({"type":"ERROR_MESSAGE","step_index":1,"source":"SYSTEM","status":"DONE",
                "created_at":"1970-01-01T00:00:02Z","error":raw,"content":detail}),
            json!({"type":"ERROR_MESSAGE","step_index":1,"source":"SYSTEM","status":"DONE",
                "created_at":"1970-01-01T00:00:02Z","error":raw,"content":detail}),
            json!({"type":"ERROR_MESSAGE","step_index":2,"content":detail,"created_at":"unknown"}),
        ];
        let parsed = parse_transcript_jsonl(&entries.iter().map(Value::to_string).collect::<Vec<_>>().join("\n"), "test");
        let turn = &parsed.turns[0];
        assert!(turn.get("error").is_none(), "历史单条错误不是整轮终态");
        let items = turn["items"].as_array().unwrap();
        assert_eq!(items.len(), 3, "重复步骤按原生身份去重，不能生成重复错误记录");
        assert_eq!(items[1]["type"], "error");
        assert_eq!(items[1]["source"], "antigravity");
        assert_eq!(items[1]["nativeMessage"], raw);
        assert_eq!(items[1]["nativeDetails"], json!([detail]));
        assert_eq!(items[1]["recordedAtMs"], 2000);
        assert_eq!(items[2]["nativeMessage"], detail, "content 原文也不能裁剪");
        assert!(items[2].get("recordedAtMs").is_none(), "未知时间不能借用轮次结束时间");
    }

    #[test]
    fn history_error_does_not_override_a_later_success_or_invent_a_user_message() {
        let raw = "  temporary upstream failure\r\n";
        let entries = [
            json!({"type":"ERROR_MESSAGE","step_index":3,"source":"SYSTEM","status":"DONE","error":raw}),
            json!({"type":"PLANNER_RESPONSE","step_index":4,"status":"DONE","content":"recovered reply"}),
        ];
        let parsed = parse_transcript_jsonl(&entries.iter().map(Value::to_string).collect::<Vec<_>>().join("\n"), "test");
        let turn = &parsed.turns[0];
        assert_eq!(turn["status"], "completed");
        assert!(turn.get("error").is_none());
        assert_eq!(turn["items"][0]["nativeMessage"], raw);
        assert_eq!(turn["items"][1]["text"], "recovered reply");
        assert!(turn["items"].as_array().unwrap().iter().all(|item| item["type"] != "userMessage"));
        let trailing = parse_transcript_jsonl(&json!({
            "type":"ERROR_MESSAGE","step_index":5,"status":"DONE","error":{"message":raw,"details":"detail"}
        }).to_string(), "test");
        assert!(trailing.turns[0].get("error").is_none(), "文件末尾有错误记录也不能猜测整轮已失败");
        assert_eq!(trailing.turns[0]["items"][0]["nativeMessage"], raw);
        assert_eq!(trailing.turns[0]["items"][0]["nativeDetails"], json!(["detail"]));
    }

    #[test]
    fn agy_metrics_full_history_deduplicates_and_repairs_usage_without_changing_owner() {
        let rows = [
            json!({"type":"USER_INPUT","step_index":0,"content":"a"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"input_tokens":100,"output_tokens":10}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"input_tokens":100,"cache_read_tokens":20,"output_tokens":10}),
            json!({"type":"USER_INPUT","step_index":2,"content":"b"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"input_tokens":200,"cache_read_tokens":20,"output_tokens":10}),
            json!({"type":"PLANNER_RESPONSE","step_index":3,"input_tokens":10,"cache_read_tokens":0,"output_tokens":1}),
        ];
        let parsed = parse_transcript_jsonl(&rows.map(|r| r.to_string()).join("\n"), "test");
        assert_eq!(parsed.turns[0]["_acpUsage"]["totalTokens"], 230);
        assert_eq!(parsed.turns[0]["_acpUsage"]["steps"], 1);
        assert_eq!(parsed.turns[1]["_acpUsage"]["totalTokens"], 11);
        assert_eq!(parsed.token_usage["total"]["totalTokens"], 241);
        let incomplete = parse_transcript_jsonl(concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"content\":\"a\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"input_tokens\":100,\"output_tokens\":10}\n",
        ), "test");
        assert!(incomplete.turns[0]["_acpUsage"]["totalTokens"].is_null());
        assert!(incomplete.turns[0]["_acpUsage"]["cachedReadTokens"].is_null());
        let missing_step = parse_transcript_jsonl(concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"content\":\"a\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"input_tokens\":100,\"cache_read_tokens\":0,\"output_tokens\":10}\n",
        ), "test");
        assert_eq!(missing_step.turns[0]["_agyUsageIncomplete"], true);
        assert!(missing_step.turns[0]["_acpUsage"].is_null(), "物理行号不能用来伪造调用身份");
    }

    #[test]
    fn parses_real_antigravity_transcript_jsonl_into_elves_turns() {
        let sample = concat!(
            r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-26T02:07:15Z","content":"<USER_REQUEST>\nAntigravity 是否支持自定义系统提示词\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-26T10:07:15+08:00.\n</ADDITIONAL_METADATA>"}"#, "\n",
            r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-26T02:07:16Z","model":"gemini-4-neon-xhigh","input_tokens":19520,"cache_read_tokens":0,"output_tokens":321,"thinking":"Checking customization docs","tool_calls":[{"name":"read_file","args":{"Path":"C:\\Users\\demo\\SKILL.md"}}]}"#, "\n",
            r#"{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-11-26T02:07:17Z","content":"tool output"}"#, "\n",
            r#"{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-26T02:07:20Z","model":"gemini-4-neon-xhigh","input_tokens":3000,"cache_read_tokens":19520,"output_tokens":500,"content":"支持，可通过 ~/.gemini/GEMINI.md 配置。"}"#, "\n",
            r#"{"step_index":4,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-26T02:11:07Z","content":"<USER_REQUEST>\n第二个问题\n</USER_REQUEST>"}"#, "\n",
            r#"{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-26T02:11:10Z","model":"gemini-4-neon-high","content":"第二个回答"}"#, "\n"
        );
        let parsed = parse_transcript_jsonl(sample, "test");
        assert_eq!(parsed.turns.len(), 2);
        assert_eq!(parsed.model, "gemini-4-neon");
        assert_eq!(parsed.effort, "high");
        assert_eq!(
            parsed.turns[0]["items"][0]["content"][0]["text"],
            "Antigravity 是否支持自定义系统提示词"
        );
        assert_eq!(parsed.turns[0]["items"][1]["type"], "reasoning");
        assert_eq!(parsed.turns[0]["items"][2]["type"], "dynamicToolCall");
        assert_eq!(parsed.turns[0]["items"][2]["source"], "antigravity");
        assert_eq!(parsed.turns[0]["items"][2]["tool"], "read_file");
        assert_eq!(parsed.turns[0]["_acpUsage"]["steps"], 2);
        assert_eq!(parsed.turns[0]["_acpUsage"]["totalTokens"], 42_861);
        assert_eq!(parsed.token_usage["modelContextWindow"], 1_048_576);
        assert_eq!(
            parsed.turns[0]["items"][3]["text"],
            "支持，可通过 ~/.gemini/GEMINI.md 配置。"
        );
        assert_eq!(parsed.turns[1]["items"][0]["content"][0]["text"], "第二个问题");
        assert_eq!(parsed.turns[1]["items"][1]["text"], "第二个回答");
    }

    #[test]
    fn parses_checkpoint_and_skips_bare_compact_command() {
        let sample = concat!(
            r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-27T02:00:00Z","content":"<USER_REQUEST>\nhello\n</USER_REQUEST>"}"#, "\n",
            r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-27T02:00:02Z","model":"claude-sonnet-5-5","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":100,"content":"world"}"#, "\n",
            r#"{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-27T02:01:00Z","content":"<USER_REQUEST>\n/compact\n</USER_REQUEST>"}"#, "\n",
            r#"{"step_index":3,"source":"MODEL","type":"CHECKPOINT","status":"DONE","created_at":"2026-11-27T02:01:03Z","model":"gemini-3.8-flash-high","input_tokens":19000,"cache_read_tokens":0,"output_tokens":450}"#, "\n"
        );
        let parsed = parse_transcript_jsonl(sample, "test");
        assert_eq!(parsed.turns.len(), 2);
        assert_eq!(parsed.turns[0]["items"][0]["content"][0]["text"], "hello");
        assert_eq!(parsed.turns[1]["items"][0]["type"], "contextCompaction");
        assert_eq!(parsed.turns[1]["items"][0]["status"], "completed");
        assert_eq!(parsed.turns[1]["items"][0]["summaryInputTokens"], 19000);
        assert_eq!(parsed.turns[1]["items"][0]["summaryOutputTokens"], 450);
        assert!(parsed.turns[1]["items"][0].get("postTokens").is_none());
        assert_eq!(parsed.turns[1]["items"][0]["compactionModel"], "gemini-3.8-flash");
        assert_eq!(parsed.model, "claude-sonnet-5-5");
    }

    #[test]
    fn automatic_checkpoint_stays_at_native_step_without_summary_leak_or_invented_tokens() {
        let rows = [
            json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":1,"created_at":"2026-11-26T03:12:00Z","content":"继续"}),
            json!({"type":"PLANNER_RESPONSE","step_index":2,"content":"压缩前"}),
            json!({"type":"CHECKPOINT","source":"SYSTEM","status":"RUNNING","step_index":3}),
            json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":3,"created_at":"2026-11-26T03:13:00Z",
                "input_tokens":100,"cache_read_tokens":400,"output_tokens":23,"content":"private summary"}),
            json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":3,"created_at":"2026-11-26T03:13:00Z"}),
            json!({"type":"PLANNER_RESPONSE","step_index":4,"content":"压缩后"}),
        ];
        let parsed = parse_transcript_jsonl(&rows.map(|r| r.to_string()).join("\n"), "sample");
        assert_eq!(parsed.turns.len(), 1);
        let items = parsed.turns[0]["items"].as_array().unwrap();
        assert_eq!(items.iter().map(|i| i["type"].as_str().unwrap()).collect::<Vec<_>>(),
            ["userMessage","agentMessage","contextCompaction","agentMessage"]);
        assert_eq!(items[2]["source"], "automatic");
        assert_eq!(items[2]["summaryInputTokens"], 500);
        assert_eq!(items[2]["summaryOutputTokens"], 23);
        assert!(items[2].get("postTokens").is_none() && items[2].get("durationMs").is_none());
        assert!(!items[2].to_string().contains("private summary"));
    }

    #[test]
    fn compaction_model_requires_matching_calls_within_the_same_input() {
        let user=json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"2026-11-26T03:12:00Z","content":"test"});
        let before=json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":1,"status":"DONE","model":"model-a","content":"before"});
        let cp=json!({"type":"CHECKPOINT","source":"SYSTEM","step_index":2,"status":"DONE","created_at":"2026-11-26T03:13:00Z"});
        let after=json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":4,"status":"DONE","model":"model-a","content":"after"});
        let run=|middle:&[Value],model:&str,checkpoint:Value|{
            let mut end=after.clone();end["model"]=json!(model);
            let rows=[user.clone(),before.clone(),checkpoint].into_iter().chain(middle.iter().cloned()).chain([end]);
            let parsed=parse_transcript_jsonl(&rows.map(|v|v.to_string()).collect::<Vec<_>>().join("\n"),"sandbox");
            parsed.checkpoints[0].item()
        };
        assert_eq!(run(&[],"model-a",cp.clone())["compactionModelSource"],"inferred");
        assert!(run(&[],"model-b",cp.clone())["compactionModel"].is_null());
        assert!(run(&[user.clone()],"model-a",cp.clone())["compactionModel"].is_null());
        assert!(run(&[json!({"type":"ERROR_MESSAGE","step_index":3})],"model-a",cp.clone())["compactionModel"].is_null());
        let mut explicit=cp;explicit["model"]=json!("explicit");
        assert_eq!(run(&[],"model-a",explicit)["compactionModel"],"explicit");
    }

    #[test]
    fn automatic_checkpoint_in_native_system_session_needs_no_user_bubble() {
        let root = json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":0,"created_at":"2026-11-26T12:17:02Z"});
        let cp = json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":116,"created_at":"2026-11-26T12:24:26Z"});
        let reply = json!({"type":"PLANNER_RESPONSE","step_index":117,"content":"继续"});
        let parsed = parse_transcript_jsonl(&format!("{root}\n{cp}\n{reply}\n"), "system-session");
        assert_eq!(parsed.turns[0]["items"][0]["source"],"automatic");
        assert_eq!(parsed.turns[0]["items"][1]["type"],"agentMessage");
        assert_eq!(parsed.turns[0]["items"].as_array().unwrap().len(),2);
        let tail = parse_transcript_jsonl(&format!("{cp}\n{reply}\n"), "truncated");
        assert!(tail.checkpoints.is_empty(), "缺少原生起点的尾部不能借用当前打开会话");
    }

    #[test]
    fn automatic_checkpoint_calculates_duration_from_same_turn_next_step_only() {
        let user = json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"2026-11-30T03:12:00Z","content":"继续"});
        let before = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":1,"status":"DONE","created_at":"2026-11-30T03:12:05Z","model":"gemini-4-neon","content":"before"});
        let cp = json!({"type":"CHECKPOINT","source":"SYSTEM","step_index":2,"status":"DONE","created_at":"2026-11-30T03:13:00Z","input_tokens":500000,"cache_read_tokens":16524,"output_tokens":4894});
        let after = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":3,"status":"DONE","created_at":"2026-11-30T03:13:49Z","model":"gemini-4-neon","content":"after"});
        let parsed = parse_transcript_jsonl(
            &[user.clone(), before.clone(), cp.clone(), after]
                .map(|r| r.to_string())
                .join("\n"),
            "calc",
        );
        let item = &parsed.turns[0]["items"][2];
        assert_eq!(item["durationMs"], 49_000);
        assert_eq!(item["compactionDurationSource"], "calculated");
        assert_eq!(item["compactionModel"], "gemini-4-neon");
        assert_eq!(item["compactionModelSource"], "inferred");

        // 原生若显式返回 duration_ms，保持 native 优先，不被推算覆盖。
        let mut native_cp = cp.clone();
        native_cp["duration_ms"] = json!(48_123);
        let after_native = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":3,"status":"DONE","created_at":"2026-11-30T03:13:49Z","model":"gemini-4-neon","content":"after"});
        let parsed_native = parse_transcript_jsonl(
            &[user.clone(), before.clone(), native_cp, after_native]
                .map(|r| r.to_string())
                .join("\n"),
            "native-dur",
        );
        assert_eq!(parsed_native.turns[0]["items"][2]["durationMs"], 48_123);
        assert_eq!(
            parsed_native.turns[0]["items"][2]["compactionDurationSource"],
            "native"
        );

        // 跨新用户输入不能把用户空闲间隔算成压缩耗时。
        let next_user = json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":3,"created_at":"2026-11-30T03:15:00Z","content":"下一轮"});
        let parsed_cross = parse_transcript_jsonl(
            &[user.clone(), before.clone(), cp.clone(), next_user]
                .map(|r| r.to_string())
                .join("\n"),
            "cross-turn",
        );
        assert!(parsed_cross.turns[0]["items"][2].get("durationMs").is_none());

        // 超出 30 分钟异常跨度不采用。
        let stale_after = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":3,"status":"DONE","created_at":"2026-11-30T04:00:00Z","content":"late"});
        let parsed_stale = parse_transcript_jsonl(
            &[user, before, cp, stale_after]
                .map(|r| r.to_string())
                .join("\n"),
            "stale",
        );
        assert!(parsed_stale.turns[0]["items"][2].get("durationMs").is_none());
    }

    #[test]
    #[ignore = "显式指定本机原生转录，仅只读核对位置，不打印正文"]
    fn replays_native_automatic_checkpoint_positions() {
        let path = std::env::var_os("ELVES_TEST_AGY_TRANSCRIPT").expect("需要原生转录路径");
        let input = std::fs::read_to_string(path).unwrap();
        let rows: Vec<Value> = input.lines().filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str(l).unwrap()).collect();
        let parsed = parse_transcript_jsonl(&input, "offline");
        let expected: Vec<u64> = rows.iter().filter(|r| r["type"] == "CHECKPOINT" && r["status"] == "DONE"
            && r["source"] == "SYSTEM").filter_map(|r| r["step_index"].as_u64()).collect();
        assert!(!expected.is_empty());
        assert!(!rows.iter().any(|r| r["type"] == "USER_INPUT"
            && extract_user_request_text(r["content"].as_str().unwrap_or("")) == "/compact"), "本用例针对自动压缩样本");
        let mut actual = Vec::new();
        let mut counts = [0;3];
        for turn in parsed.turns {
            let items = turn["items"].as_array().unwrap();
            for (ix, i) in items.iter().enumerate().filter(|(_,i)| i["source"] == "automatic") {
                let step = i["nativeCheckpointStep"].as_u64().unwrap();
                  counts[0] += usize::from(i["recordedAtMs"].is_u64());
                  counts[1] += usize::from(i["compactionModelSource"]=="inferred");
                  counts[2] += usize::from(i["durationMs"].is_u64());
                  assert!(i["preTokens"].is_null() && i["postTokens"].is_null());
                if rows.iter().any(|r| r["type"] == "USER_INPUT" && r["step_index"].as_u64().is_some_and(|s| s < step)) {
                    assert!(items[..ix].iter().any(|i| i["type"]=="userMessage"));
                }
                let steps = |i:&Value| i["id"].as_str()?.strip_prefix("agy-local-")?
                    .split_once('-')?.1.split('-').next()?.parse::<u64>().ok();
                assert!(items[..ix].iter().filter_map(steps).all(|s| s < step));
                assert!(items[ix+1..].iter().filter_map(steps).all(|s| s > step));
                actual.push(step);
            }
        }
        assert_eq!(actual, expected);
        if let Some(path) = std::env::var_os("ELVES_TEST_AGY_SAVED_TURNS") {
            // 读取明确选定的同一原生会话存档，只在内存重放托管合并；验证正文、错误与顺序不因补标记改变。
            let mut saved: Vec<Value> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            let non_events = |turns: &[Value]| turns.iter().flat_map(|t| t["items"].as_array().into_iter().flatten())
                .filter(|i| i["type"] != "contextCompaction").cloned().collect::<Vec<_>>();
            let prior = non_events(&saved);
            super::super::checkpoints::merge(&mut saved, &parsed.checkpoints);
            assert!(!super::super::checkpoints::merge(&mut saved, &parsed.checkpoints));
            for turn in &mut saved { super::super::checkpoints::display(turn); }
            assert!(non_events(&saved) == prior, "回看检查点不能改变原有会话内容");
            let restored: Vec<_> = saved.iter().flat_map(|t| t["items"].as_array().into_iter().flatten())
                .filter_map(|i| i["nativeCheckpointStep"].as_u64()).collect();
            assert_eq!(restored,expected);
        }
        eprintln!("核对原生压缩位置：{actual:?}，有记录时间/推定型号/耗时：{counts:?}");
    }

    #[test]
    fn scans_local_skills_and_reads_mcp_and_hooks_safely() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let skill_dir = gemini.join("antigravity").join("skills").join("demo-skill");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: demo-skill\ndescription: 'Use for testing skill scan'\n---\n# Body\n",
        )
        .unwrap();
        let cfg = gemini.join("config");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::write(
            cfg.join("mcp_config.json"),
            r#"{"mcpServers":{"fs":{"command":"npx","args":["-y","server"],"env":{"SECRET":"do-not-leak"}},"api":{"url":"https://example.com/mcp","disabled":true}}}"#,
        )
        .unwrap();
        std::fs::write(
            cfg.join("hooks.json"),
            r#"{"lint-check":{"PostToolUse":[{"matcher":"run_command","hooks":[{"command":"./secret.sh"}]}]},"gate":{"enabled":false,"PreToolUse":[{"matcher":"*","hooks":[{"command":"./gate.sh"}]}]}}"#,
        )
        .unwrap();

        let slash_skills = scan_slash_skills(&gemini, Some(dir.path()), None);
        assert_eq!(slash_skills.len(), 1);
        assert_eq!(slash_skills[0]["command"], "demo-skill");
        assert_eq!(slash_skills[0]["path"], "antigravity-skill:demo-skill");
        assert_eq!(slash_skills[0]["backend"], "antigravity");

        let skills = scan_local_skills(&gemini, Some(dir.path())).unwrap();
        assert_eq!(skills["data"].as_array().unwrap().len(), 1);
        assert_eq!(skills["data"][0]["name"], "demo-skill");
        assert_eq!(skills["data"][0]["description"], "Use for testing skill scan");

        let (mcp, _rev) = read_mcp_inventory(&gemini).unwrap();
        let mcp_json = serde_json::to_string(&mcp).unwrap();
        assert!(!mcp_json.contains("do-not-leak"));
        assert!(!mcp_json.contains("example.com"));
        let rows = mcp["data"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["name"], "api");
        assert_eq!(rows[0]["enabled"], false);
        assert_eq!(rows[0]["transport"], "http");
        assert_eq!(rows[1]["name"], "fs");
        assert_eq!(rows[1]["enabled"], true);
        assert_eq!(rows[1]["transport"], "stdio");

        let (hooks, _hrev) = read_hooks_inventory(&gemini).unwrap();
        let hooks_json = serde_json::to_string(&hooks).unwrap();
        assert!(!hooks_json.contains("secret.sh"));
        let hrows = hooks["data"].as_array().unwrap();
        assert_eq!(hrows.len(), 2);
        assert_eq!(hrows[0]["name"], "gate");
        assert_eq!(hrows[0]["enabled"], false);
        assert_eq!(hrows[1]["name"], "lint-check");
        assert_eq!(hrows[1]["enabled"], true);
    }

    #[test]
    fn detects_session_app_data_dir_across_cli_app_and_ide() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        std::fs::create_dir_all(gemini.join("antigravity").join("conversations")).unwrap();
        std::fs::create_dir_all(gemini.join("antigravity-cli").join("conversations")).unwrap();
        std::fs::create_dir_all(gemini.join("antigravity-ide").join("brain").join("ide-1")).unwrap();
        std::fs::write(
            gemini.join("antigravity").join("conversations").join("app-1.db"),
            b"sqlite",
        )
        .unwrap();
        std::fs::write(
            gemini.join("antigravity-cli").join("conversations").join("cli-1.db"),
            b"sqlite",
        )
        .unwrap();

        assert_eq!(detect_session_app_data_dir(&gemini, "app-1"), Some("antigravity"));
        assert_eq!(detect_session_app_data_dir(&gemini, "cli-1"), Some("antigravity-cli"));
        assert_eq!(detect_session_app_data_dir(&gemini, "ide-1"), Some("antigravity-ide"));
        assert_eq!(detect_session_app_data_dir(&gemini, "missing-1"), None);
        assert_eq!(detect_session_app_data_dir(&gemini, "../escape"), None);
    }

    #[test]
    fn detects_local_occupancy_via_presence_lock_and_db_handle() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let presence = gemini.join("antigravity").join("presence");
        let convs = gemini.join("antigravity-cli").join("conversations");
        std::fs::create_dir_all(&presence).unwrap();
        std::fs::create_dir_all(&convs).unwrap();

        // 1) 残留未加锁的 .lock 文件不构成外部占用
        let lock_path = presence.join("app-sess-1.lock");
        std::fs::write(&lock_path, b"").unwrap();
        assert!(!is_local_session_occupied(&gemini, "app-sess-1"));

        // 持有排他锁后应立即判定为外部占用
        let owner = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        owner.lock().unwrap();
        assert!(is_local_session_occupied(&gemini, "app-sess-1"));
        let ids = vec!["app-sess-1".into(), "free-sess".into(), "../escape".into()];
        assert_eq!(local_session_occupancy(&gemini, &ids),
            [("app-sess-1".into(), true), ("free-sess".into(), false)].into_iter().collect());
        owner.unlock().unwrap();
        drop(owner);
        assert!(!is_local_session_occupied(&gemini, "app-sess-1"));
        assert_eq!(local_session_occupancy(&gemini, &ids)["app-sess-1"], false);

        // 2) Windows 下其他进程持有 conversations/<id>.db 句柄时也应判定为外部占用
        let db_path = convs.join("cli-sess-2.db");
        std::fs::write(&db_path, b"sqlite-placeholder").unwrap();
        assert!(!is_local_session_occupied(&gemini, "cli-sess-2"));
        #[cfg(windows)]
        {
            let holder = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&db_path)
                .unwrap();
            assert!(is_local_session_occupied(&gemini, "cli-sess-2"));
            drop(holder);
            assert!(!is_local_session_occupied(&gemini, "cli-sess-2"));
        }
    }

    #[test]
    fn concurrent_local_occupancy_probes_never_false_positive_on_free_session() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let presence = gemini.join("antigravity-cli").join("presence");
        let convs = gemini.join("antigravity-cli").join("conversations");
        std::fs::create_dir_all(&presence).unwrap();
        std::fs::create_dir_all(&convs).unwrap();

        let nid = "concurrent-free-sess";
        std::fs::write(presence.join(format!("{nid}.lock")), b"").unwrap();
        std::fs::write(convs.join(format!("{nid}.db")), b"sqlite-placeholder").unwrap();

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let root = gemini.clone();
            let barrier = std::sync::Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                let ids = vec![nid.to_owned()];
                for _ in 0..50 {
                    assert!(
                        !is_local_session_occupied(&root, nid),
                        "并发只读探测同一空闲会话绝不能因排他锁或 share_mode(0) 互相撞锁误报占用"
                    );
                    assert_eq!(
                        local_session_occupancy_detailed(&root, &ids, true)[nid],
                        None
                    );
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_transient_db_handle_is_filtered_by_confirm_while_persistent_handle_is_detected() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let convs = gemini.join("antigravity-cli").join("conversations");
        std::fs::create_dir_all(&convs).unwrap();
        let nid = "transient-db-sess";
        let db_path = convs.join(format!("{nid}.db"));
        std::fs::write(&db_path, b"sqlite-placeholder").unwrap();

        // 1) 持续持有 .db 句柄时，启用二次复核仍稳定检出 DbHandle
        let persistent = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&db_path)
            .unwrap();
        let hit = probe_local_session_occupancy(&gemini, nid, true);
        assert_eq!(hit.map(|h| h.kind), Some(LocalOccupancyKind::DbHandle));
        drop(persistent);

        // 2) 短暂只读打开 30ms 后释放（模拟杀毒/索引扫描）：先确认无复核会命中，再验证复核路径实际走满 ~60ms 且过滤掉闪锁
        let db_for_thread = db_path.clone();
        let ready = std::sync::Arc::new(std::sync::Barrier::new(2));
        let ready_worker = std::sync::Arc::clone(&ready);
        let release_gate = std::sync::Arc::new(std::sync::Barrier::new(2));
        let release_worker = std::sync::Arc::clone(&release_gate);
        let scanner = std::thread::spawn(move || {
            let file = std::fs::OpenOptions::new().read(true).open(&db_for_thread).unwrap();
            ready_worker.wait();
            release_worker.wait();
            std::thread::sleep(std::time::Duration::from_millis(25));
            drop(file);
        });
        ready.wait();
        assert_eq!(
            probe_local_session_occupancy(&gemini, nid, false).map(|h| h.kind),
            Some(LocalOccupancyKind::DbHandle),
            "先决确认：scanner 持句柄期间无复核探测必须命中 DbHandle"
        );
        let started = std::time::Instant::now();
        release_gate.wait();
        assert_eq!(
            probe_local_session_occupancy(&gemini, nid, true),
            None,
            "毫秒级只读扫描触发的瞬时 .db 共享冲突应被 60ms 二次复核过滤"
        );
        assert!(
            started.elapsed() >= std::time::Duration::from_millis(50),
            "必须实际走过 60ms 二次复核路径，避免未命中首次冲突就虚假通过"
        );
        scanner.join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_pid_exempt_distinguishes_owned_db_handle_from_external_and_never_exempts_presence_lock() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let presence = gemini.join("antigravity-cli").join("presence");
        let convs = gemini.join("antigravity-cli").join("conversations");
        std::fs::create_dir_all(&presence).unwrap();
        std::fs::create_dir_all(&convs).unwrap();

        let nid = "11111111-2222-4333-8444-555555555555";
        let db_path = convs.join(format!("{nid}.db"));
        let lock_path = presence.join(format!("{nid}.lock"));
        std::fs::write(&db_path, b"sqlite-placeholder").unwrap();
        std::fs::write(&lock_path, b"").unwrap();

        let self_pid = std::process::id();
        // 1) 本进程持有 .db 句柄：无豁免报 DbHandle，仅本进程在豁免列表时放行，非本进程 PID 列表仍报占用。
        let db_holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&db_path)
            .unwrap();
        let holders = windows_file_holder_pids(&db_path).unwrap();
        assert!(holders.contains(&self_pid), "RmGetList 应检出当前进程 PID={self_pid}，实际 {holders:?}");
        assert_eq!(
            probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[]).map(|h| h.kind),
            Some(LocalOccupancyKind::DbHandle)
        );
        assert_eq!(
            probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[self_pid]),
            None,
            "仅被自家已豁免共享宿主 PID 持有 .db 句柄时应判定无外部占用"
        );
        assert_eq!(
            probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[self_pid.wrapping_add(9999)])
                .map(|h| h.kind),
            Some(LocalOccupancyKind::DbHandle),
            "持有者不在豁免列表时必须 Fail-Closed 判定占用"
        );
        assert_eq!(
            probe_windows_session_db_holders(&gemini, nid).unwrap(),
            Some(vec![self_pid])
        );

        // 2) 另起外部子进程同时打开同一 .db：即便 self_pid 在豁免列表，也因存在外部 PID 而必须报占用。
        let mut ext = crate::process::hidden_command("node");
        ext.args([
            "-e",
            "const fs=require('fs'); const fd=fs.openSync(process.argv[1],'r+'); console.log('READY'); setTimeout(()=>{fs.closeSync(fd);}, 15000);",
            db_path.to_str().unwrap(),
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
        let mut child = ext.spawn().unwrap();
        {
            use std::io::{BufRead, BufReader};
            let mut line = String::new();
            let mut reader = BufReader::new(child.stdout.take().unwrap());
            let _ = reader.read_line(&mut line);
            assert!(line.contains("READY"));
        }
        let ext_pid = child.id();
        let both = probe_windows_session_db_holders(&gemini, nid).unwrap().unwrap();
        assert!(both.contains(&self_pid) && both.contains(&ext_pid), "应同时检出双方 PID，实际 {both:?}");
        assert_eq!(
            probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[self_pid]).map(|h| h.kind),
            Some(LocalOccupancyKind::DbHandle),
            "存在外部子进程同时握着 .db 句柄时绝不能被自家 PID 豁免放行"
        );
        let _ = child.kill();
        let _ = child.wait();

        // 3) presence/<id>.lock 排他锁永不豁免，哪怕 self_pid 在 exempt_pids 中。
        let lock_holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        lock_holder.lock().unwrap();
        assert_eq!(
            probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[self_pid]).map(|h| h.kind),
            Some(LocalOccupancyKind::PresenceLock),
            "presence 排他锁绝不可被 PID 豁免"
        );
        assert_eq!(
            probe_windows_session_db_holders(&gemini, nid).unwrap_err(),
            "presence_lock"
        );
        lock_holder.unlock().unwrap();
        drop(lock_holder);
        drop(db_holder);
        assert_eq!(probe_windows_session_db_holders(&gemini, nid).unwrap(), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_concurrent_pid_exempt_probe_never_reports_self_pid_as_external_holder() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let convs = gemini.join("antigravity-cli").join("conversations");
        std::fs::create_dir_all(&convs).unwrap();

        let nid = "22222222-3333-4444-8555-666666666666";
        let db_path = convs.join(format!("{nid}.db"));
        std::fs::write(&db_path, b"sqlite-placeholder").unwrap();

        // 用真实外部子进程模拟自家已 session/close 但尚未退出的共享宿主，排除用 self_pid 模拟时掩盖自身 PID 泄漏的盲区。
        let mut host_proc = crate::process::hidden_command("node");
        host_proc
            .args([
                "-e",
                "const fs=require('fs'); const fd=fs.openSync(process.argv[1],'r+'); console.log('READY'); setTimeout(()=>{fs.closeSync(fd);}, 20000);",
                db_path.to_str().unwrap(),
            ])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());
        let mut child = host_proc.spawn().unwrap();
        {
            use std::io::{BufRead, BufReader};
            let mut line = String::new();
            let mut reader = BufReader::new(child.stdout.take().unwrap());
            let _ = reader.read_line(&mut line);
            assert!(line.contains("READY"));
        }
        let host_pid = child.id();
        let self_pid = std::process::id();

        let worker_count = 4usize;
        let barrier = std::sync::Barrier::new(worker_count);
        std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                handles.push(s.spawn(|| {
                    barrier.wait();
                    for _ in 0..2 {
                        let holders = windows_file_holder_pids(&db_path).unwrap();
                        assert!(
                            !holders.contains(&self_pid),
                            "并发 RmGetList 绝不能将当前进程 PID={self_pid} 枚举为文件持有者，实际 {holders:?}"
                        );
                        assert_eq!(holders, vec![host_pid]);
                        assert_eq!(
                            probe_local_session_occupancy_with_exempt_pids(
                                &gemini,
                                nid,
                                false,
                                &[host_pid],
                            ),
                            None,
                            "并发探测自家已豁免共享宿主握持的 .db 时绝不能误报外部占用"
                        );
                    }
                }));
            }
            for handle in handles {
                handle.join().unwrap();
            }
        });

        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn local_transcript_restores_unified_diff_for_full_logs_and_skips_truncated_tool_calls() {
        let full_transcript = [
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-11-30T10:00:00Z",
                "content": "修复文件",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-11-30T10:00:01Z",
                "tool_calls": [
                    {
                        "name": "edit_file",
                        "args": {
                            "Path": "/E:/code/repo/src/lib.rs",
                            "Target": "let a = 1;\nlet b = 2;\n",
                            "Replacement": "let a = 1;\nlet b = 3;\nlet c = 4;\n",
                        }
                    },
                    {
                        "name": "write_file",
                        "args": {
                            "Path": "/E:/code/repo/src/new.rs",
                            "Content": "pub fn hi() {}\n",
                        }
                    }
                ],
                "content": "完成",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 2,
                "created_at": "2026-11-30T10:00:02Z",
                "truncated_fields": ["tool_calls"],
                "tool_calls": [
                    {
                        "name": "edit_file",
                        "args": {
                            "Path": "E:\\code\\repo\\src\\truncated.rs",
                            "Target": "truncated_old",
                            "Replacement": "truncated_new",
                        }
                    }
                ],
                "content": "截断记录",
            }),
        ]
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_transcript_jsonl(&full_transcript, "sess-diff");
        let items = parsed.turns[0]["items"].as_array().unwrap();
        let edit_item = items.iter().find(|it| it["id"] == "agy-local-tool-1-0").unwrap();
        assert_eq!(edit_item["type"], "fileChange");
        assert_eq!(edit_item["changes"][0]["path"], r"E:\code\repo\src\lib.rs");
        assert_eq!(edit_item["changes"][0]["kind"], "update");
        let edit_diff = edit_item["changes"][0]["diff"].as_str().unwrap();
        assert_eq!(
            edit_diff,
            "@@ -1,2 +1,3 @@\n let a = 1;\n-let b = 2;\n+let b = 3;\n+let c = 4;"
        );

        let write_item = items.iter().find(|it| it["id"] == "agy-local-tool-1-1").unwrap();
        assert_eq!(write_item["changes"][0]["path"], r"E:\code\repo\src\new.rs");
        assert_eq!(write_item["changes"][0]["kind"], "add");
        assert_eq!(write_item["changes"][0]["diff"], "pub fn hi() {}\n");

        let truncated_item = items.iter().find(|it| it["id"] == "agy-local-tool-2-0").unwrap();
        assert_eq!(truncated_item["changes"][0]["path"], r"E:\code\repo\src\truncated.rs");
        assert_eq!(truncated_item["changes"][0]["kind"], "update");
        assert_eq!(truncated_item["changes"][0]["diff"], "");
    }

    #[test]
    fn local_transcript_restores_web_search_action_query_and_update_steps_plan() {
        let transcript = [
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-11-30T10:00:00Z",
                "content": "搜索资料并执行计划",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-11-30T10:00:01Z",
                "tool_calls": [
                    {
                        "name": "search_web",
                        "args": { "query": "elves acp spec" }
                    },
                    {
                        "name": "update_steps",
                        "args": {
                            "steps": [
                                { "title": "搜索文档", "status": "done" },
                                { "title": "实现改动", "status": "in_progress" }
                            ]
                        }
                    },
                    {
                        "name": "read_file",
                        "args": { "Path": "/E:/code/repo/README.md" }
                    }
                ],
                "content": "已查完",
            }),
        ]
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_transcript_jsonl(&transcript, "sess-search-plan");
        let turn = &parsed.turns[0];
        let items = turn["items"].as_array().unwrap();
        let search = items.iter().find(|it| it["type"] == "webSearch").unwrap();
        assert_eq!(search["source"], "antigravity");
        assert_eq!(search["query"], "elves acp spec");
        assert_eq!(search["action"]["query"], "elves acp spec");

        let read = items.iter().find(|it| it["tool"] == "read_file").unwrap();
        assert_eq!(read["arguments"]["Path"], r"E:\code\repo\README.md");

        let plan = turn["plan"].as_array().unwrap();
        assert_eq!(plan.len(), 2);
        assert_eq!(plan[0], json!({ "step": "搜索文档", "status": "completed" }));
        assert_eq!(plan[1], json!({ "step": "实现改动", "status": "inProgress" }));
    }

    #[test]
    fn local_transcript_projects_ask_question_answers_and_skips_unanswered_or_truncated() {
        let questions_str = serde_json::to_string(&json!([
            { "question": "构建范围？", "options": ["独立客户端 EXE", "完整安装包"] },
            { "question": "是否推送？", "options": ["是", "否"] },
        ]))
        .unwrap();
        let transcript = [
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-12-01T10:00:00Z",
                "content": "帮我构建",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-12-01T10:00:01Z",
                "tool_calls": [{
                    "name": "ask_question",
                    "args": { "questions": questions_str },
                }],
            }),
            json!({
                "type": "GENERIC",
                "step_index": 2,
                "status": "DONE",
                "created_at": "2026-12-01T10:00:20Z",
                "content": "Created At: 2026-12-01T10:00:01+08:00\nCompleted At: 2026-12-01T10:00:20+08:00\nA1: 1\nA2: User Skipped",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 3,
                "created_at": "2026-12-01T10:00:25Z",
                "truncated_fields": ["tool_calls"],
                "tool_calls": [{
                    "name": "ask_question",
                    "args": { "questions": "[{\"question\":\"截断" },
                }],
            }),
            json!({
                "type": "GENERIC",
                "step_index": 4,
                "status": "DONE",
                "created_at": "2026-12-01T10:00:30Z",
                "content": "Created At: 2026-12-01T10:00:25+08:00\nA1: 1",
            }),
        ]
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_transcript_jsonl(&transcript, "sess-ask-question");
        let items = parsed.turns[0]["items"].as_array().unwrap();
        let ask_items: Vec<&Value> = items
            .iter()
            .filter(|it| it["type"] == "dynamicToolCall" && it["tool"] == "ask_question")
            .collect();
        assert_eq!(ask_items.len(), 2);
        assert_eq!(
            ask_items[0]["questionAnswers"],
            json!([
                { "question": "构建范围？", "answer": "独立客户端 EXE" },
                { "question": "是否推送？", "answer": null },
            ])
        );
        assert!(
            ask_items[1].get("questionAnswers").is_none(),
            "被截断的 ask_question 参数不得伪造结构化问答气泡"
        );
    }

    #[test]
    fn local_transcript_multi_tool_batch_and_truncated_generic_preserve_exact_ask_question_answers() {
        let q_batch = serde_json::to_string(&json!([
            { "question": "并行批处理测试？", "options": ["保留顺序", "跳过"] }
        ])).unwrap();
        let q_err = serde_json::to_string(&json!([
            { "question": "失败的提问？", "options": ["是", "否"] }
        ])).unwrap();
        let q_trunc = serde_json::to_string(&json!([
            { "question": "截断输出的提问？", "options": ["A", "B"] }
        ])).unwrap();
        let transcript = [
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-12-02T01:00:00Z",
                "content": "多工具批次问答测试",
            }),
            // 同批并行 [update_steps, ask_question]：第一个 GENERIC 属于 update_steps，第二个才属于 ask_question。
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-12-02T01:00:01Z",
                "tool_calls": [
                    { "name": "update_steps", "args": { "steps": [{ "title": "收集意见", "status": "in_progress" }] } },
                    { "name": "ask_question", "args": { "questions": q_batch } },
                ],
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 2,
                "status": "DONE",
                "content": "OK",
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 3,
                "status": "RUNNING",
                "content": "",
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 3,
                "status": "DONE",
                "content": "Created At: 2026-12-02T01:00:02+08:00\nA1: 1",
            }),
            // 同批 [ask_question, read_file]：ask_question ERROR 后，后续 read_file 的 GENERIC(DONE) 不得误配为问答答案。
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 4,
                "created_at": "2026-12-02T01:00:05Z",
                "tool_calls": [
                    { "name": "ask_question", "args": { "questions": q_err } },
                    { "name": "read_file", "args": { "Path": "notes.txt" } },
                ],
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 5,
                "status": "ERROR",
                "content": "cancelled",
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 6,
                "status": "DONE",
                "content": "A1: 1",
            }),
            // GENERIC.content 被截断时不生成残缺问答气泡。
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 7,
                "created_at": "2026-12-02T01:00:10Z",
                "tool_calls": [
                    { "name": "ask_question", "args": { "questions": q_trunc } },
                ],
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 8,
                "status": "DONE",
                "truncated_fields": ["content"],
                "content": "A1: 1",
            }),
        ]
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_transcript_jsonl(&transcript, "sess-batch-ask");
        let ask_items: Vec<&Value> = parsed.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|it| it["type"] == "dynamicToolCall" && it["tool"] == "ask_question")
            .collect();
        assert_eq!(ask_items.len(), 3);
        assert_eq!(
            ask_items[0]["questionAnswers"],
            json!([{ "question": "并行批处理测试？", "answer": "保留顺序" }])
        );
        assert!(ask_items[1].get("questionAnswers").is_none(), "ask_question 失败后不得把同批 read_file 输出误配成答案");
        assert!(ask_items[2].get("questionAnswers").is_none(), "GENERIC content 被截断时不得生成残缺气泡");
    }

    #[test]
    fn local_transcript_projects_native_message_timestamps_without_claiming_stream_latency() {
        let transcript = [
            json!({
                "type": "USER_INPUT",
                "source": "USER_EXPLICIT",
                "step_index": 0,
                "created_at": "2026-12-02T01:00:00Z",
                "content": "请检查",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-12-02T01:00:05Z",
                "content": "第一步检查完成",
                "input_tokens": 100,
                "output_tokens": 20,
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 2,
                "created_at": "2026-12-02T01:00:12Z",
                "content": "全部完成",
                "input_tokens": 120,
                "output_tokens": 30,
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 3,
                "content": "无时间戳回复",
            }),
        ]
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_transcript_jsonl(&transcript, "sess-ts");
        assert_eq!(parsed.turns.len(), 1);
        let items = parsed.turns[0]["items"].as_array().unwrap();
        assert_eq!(items.len(), 4);

        let ts = |raw: &str| {
            chrono::DateTime::parse_from_rfc3339(raw)
                .unwrap()
                .timestamp_millis() as u64
        };
        let t0 = ts("2026-12-02T01:00:00Z");
        let t1 = ts("2026-12-02T01:00:05Z");
        let t2 = ts("2026-12-02T01:00:12Z");
        assert_eq!(items[0]["type"], "userMessage");
        assert_eq!(items[0]["sentAtMs"], t0);
        assert_eq!(items[1]["type"], "agentMessage");
        assert_eq!(items[1]["sentAtMs"], t1);
        assert!(items[1].get("startedAtMs").is_none());
        assert!(items[1].get("completedAtMs").is_none());
        assert_eq!(items[2]["type"], "agentMessage");
        assert_eq!(items[2]["sentAtMs"], t2);
        assert!(items[3].get("sentAtMs").is_none(), "缺失 created_at 时不伪造 sentAtMs");

        // 历史转录仅写 sentAtMs、不写 startedAtMs/completedAtMs，不能误触发首 Token 或生成速率指标。
        let metrics = crate::antigravity::projection::compute_session_metrics(
            &parsed.turns,
            &parsed.token_usage,
            "gemini-3-pro",
            t2 + 10_000,
        );
        assert!(metrics["firstTokenMs"].is_null());
        assert!(metrics["durationMs"].is_null());
        assert!(metrics["tokensPerSecond"].is_null());
        assert!(metrics["cacheObservedAtMs"].is_null());

        // 子智能体 SYSTEM_MESSAGE 同样保留原生时间戳。
        let envelope = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T01:05:00Z sender=parent-native priority=MESSAGE_PRIORITY_HIGH content=请帮我核对配置\n</SYSTEM_MESSAGE>";
        let sub_transcript = [
            json!({
                "type": "SYSTEM_MESSAGE",
                "source": "SYSTEM",
                "step_index": 0,
                "created_at": "2026-12-02T01:05:00Z",
                "content": envelope,
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-12-02T01:05:08Z",
                "content": "核对无误",
            }),
        ]
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n");
        let sub = parse_transcript_jsonl_internal(&sub_transcript, "child-native", Some("parent-native"));
        assert_eq!(sub.turns.len(), 1);
        assert_eq!(sub.turns[0]["items"][0]["type"], "userMessage");
        assert_eq!(sub.turns[0]["items"][0]["sentAtMs"], ts("2026-12-02T01:05:00Z"));
        assert_eq!(sub.turns[0]["items"][1]["type"], "agentMessage");
        assert_eq!(sub.turns[0]["items"][1]["sentAtMs"], ts("2026-12-02T01:05:08Z"));
    }

    #[test]
    fn parse_transcript_truncates_rewound_branch_when_user_input_step_index_resets() {
        let rewound = [
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T00:52:49Z",
                "content": "<USER_REQUEST>\n第一轮保留问题\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T00:52:50Z",
                "model": "gemini-4-hydrogen-low", "input_tokens": 100, "cache_read_tokens": 0, "output_tokens": 10,
                "content": "第一轮回答"
            }),
            // 旧第二轮（随后被 /rewind 回退）
            json!({
                "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T00:53:18Z",
                "content": "<USER_REQUEST>\n被回退的旧第二轮\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T00:53:22Z",
                "model": "gemini-4-hydrogen-low", "input_tokens": 200, "cache_read_tokens": 50, "output_tokens": 20,
                "content": "旧第二轮回答"
            }),
            // /rewind 后重发的新第二轮：step_index 回到 2
            json!({
                "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T01:00:43Z",
                "content": "<USER_REQUEST>\n编辑后的新第二轮\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T01:00:44Z",
                "model": "gemini-4-hydrogen-low", "input_tokens": 150, "cache_read_tokens": 80, "output_tokens": 15,
                "content": "新第二轮回答"
            }),
        ]
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_transcript_jsonl(&rewound, "native-rewound");
        assert_eq!(parsed.turns.len(), 2, "被 /rewind 截断的旧第二轮不得继续出现在轮次列表中");
        assert_eq!(parsed.turns[0]["items"][0]["content"][0]["text"], "第一轮保留问题");
        assert_eq!(parsed.turns[1]["items"][0]["content"][0]["text"], "编辑后的新第二轮");
        assert_eq!(parsed.turns[1]["items"][1]["text"], "新第二轮回答");
        // 仅累计生效分支（step 1 + 新 step 3），不含被回退旧 step 3。
        assert_eq!(parsed.token_usage["total"]["outputTokens"], 25);
        // AGY-008：被截掉的旧分支单独保留为 rewound_turns（仅供核对已保存轮次，不进入正文）。
        assert_eq!(parsed.rewound_turns.len(), 1);
        assert_eq!(
            parsed.rewound_turns[0]["items"][0]["content"][0]["text"],
            "被回退的旧第二轮"
        );
        assert_eq!(parsed.rewound_turns[0]["items"][1]["text"], "旧第二轮回答");
        // 没有回退的转录不产生失效分支；子智能体解析也不填充。
        let plain = parse_transcript_jsonl(
            &serde_json::to_string(&json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T00:52:49Z",
                "content": "<USER_REQUEST>\n只有一轮\n</USER_REQUEST>"
            }))
            .unwrap(),
            "native-plain",
        );
        assert!(plain.rewound_turns.is_empty());
        let sub = parse_transcript_jsonl_internal(&rewound, "child-native", Some("parent-native"));
        assert!(sub.rewound_turns.is_empty(), "子智能体转录不填充被回退分支");
    }

    #[test]
    fn parse_transcript_keeps_every_rewound_branch_in_truncation_order() {
        // 连续两次 /rewind 到同一步骤：两段失效分支都要保留，且生效分支只剩最后一次输入。
        let row = |step: u64, ty: &str, ts: &str, content: &str| {
            let source = if ty == "USER_INPUT" {
                "USER_EXPLICIT"
            } else {
                "MODEL"
            };
            let body = if ty == "USER_INPUT" {
                format!("<USER_REQUEST>\n{content}\n</USER_REQUEST>")
            } else {
                content.to_owned()
            };
            serde_json::to_string(&json!({
                "step_index": step, "source": source, "type": ty, "status": "DONE",
                "created_at": ts, "content": body
            }))
            .unwrap()
        };
        let text = [
            row(0, "USER_INPUT", "2026-12-02T00:00:00Z", "保留的第一轮"),
            row(1, "PLANNER_RESPONSE", "2026-12-02T00:00:01Z", "回答一"),
            row(2, "USER_INPUT", "2026-12-02T00:01:00Z", "旧第二轮甲"),
            row(3, "PLANNER_RESPONSE", "2026-12-02T00:01:01Z", "回答甲"),
            row(2, "USER_INPUT", "2026-12-02T00:02:00Z", "旧第二轮乙"),
            row(3, "PLANNER_RESPONSE", "2026-12-02T00:02:01Z", "回答乙"),
            row(2, "USER_INPUT", "2026-12-02T00:03:00Z", "最终第二轮"),
        ]
        .join("\n");
        let parsed = parse_transcript_jsonl(&text, "native-twice");
        let texts = |turns: &[Value]| -> Vec<String> {
            turns
                .iter()
                .filter_map(|t| {
                    t["items"][0]["content"][0]["text"]
                        .as_str()
                        .map(str::to_owned)
                })
                .collect()
        };
        assert_eq!(texts(&parsed.turns), ["保留的第一轮", "最终第二轮"]);
        assert_eq!(texts(&parsed.rewound_turns), ["旧第二轮甲", "旧第二轮乙"]);
    }

    #[test]
    fn discover_local_sessions_parses_workspace_uris_timestamps_and_missing_table() {
        // 空 JSON 数组/null/对象不得回落成字面量 "[]"。
        for empty in ["", "[]", r#"[""]"#, "null", "{}"] {
            assert_eq!(extract_workspace_cwd(empty, false), "", "empty={empty}");
            assert_eq!(extract_workspace_cwd(empty, true), "", "empty_wsl={empty}");
        }
        // 单次解析与二次 normalize_acp_cwd 保持幂等，不破坏目录名中的字面 %20。
        let literal_pct = extract_workspace_cwd(r#"["FILE:///e%3A/code/100%2520done"]"#, false);
        assert_eq!(literal_pct, r"E:\code\100%20done");
        assert_eq!(
            super::super::projection::normalize_acp_cwd(&literal_pct, false),
            r"E:\code\100%20done"
        );
        assert_eq!(
            extract_workspace_cwd(r#"["file://localhost/e%3A/code/my%20app"]"#, false),
            r"E:\code\my app"
        );
        assert_eq!(
            extract_workspace_cwd(r#"["file://server/share/my%20repo"]"#, false),
            r"\\server\share\my repo"
        );
        assert_eq!(
            extract_workspace_cwd(r#"["file://localhost/home/dev/my%20repo"]"#, true),
            "/home/dev/my repo"
        );
        assert_eq!(
            extract_workspace_cwd(r#"["file:///e%3A/bad%00path"]"#, false),
            ""
        );

        // 时间戳归一化：支持 Go time.Time.String()、负偏移、紧凑偏移、Unix 数字，并过滤 Go 零值时间。
        assert_eq!(normalize_summary_timestamp("0001-01-01 00:00:00+00:00"), "");
        assert!(
            chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp(
                "2026-11-23 04:17:51.2280079+00:00"
            ))
            .is_ok()
        );
        assert!(
            chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp(
                "2026-11-23 04:17:51.228 +0000 UTC"
            ))
            .is_ok()
        );
        assert!(
            chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp(
                "2026-11-23 04:17:51-05:00"
            ))
            .is_ok()
        );
        assert!(
            chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp(
                "2026-11-23 04:17:51+0800"
            ))
            .is_ok()
        );
        assert!(
            chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp("2026-11-23 04:17:51"))
                .is_ok()
        );
        assert!(
            chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp("1764000000"))
                .is_ok()
        );

        // 无 conversation_summaries 表的空库应安全返回空列表而非报错。
        let dir = tempfile::tempdir().unwrap();
        let cli_dir = dir.path().join("antigravity-cli");
        std::fs::create_dir_all(cli_dir.join("conversations")).unwrap();
        std::fs::write(cli_dir.join("conversations/s1.db"), b"").unwrap();
        let db_path = cli_dir.join("conversation_summaries.db");
        {
            let _conn = rusqlite::Connection::open(&db_path).unwrap();
        }
        assert!(
            discover_local_sessions(dir.path())
                .unwrap()
                .sessions
                .is_empty()
        );

        // 缺可选列（仅 conversation_id/title/parent_conversation_id=NULL）且已关闭 WAL 库：
        // 应正确读取顶层 NULL 行且不会在原目录生成残留 -shm 文件。
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT,
                    parent_conversation_id TEXT
                 );
                 INSERT INTO conversation_summaries VALUES ('s1', '极简表结构会话', NULL);",
            )
            .unwrap();
        }
        assert!(!cli_dir.join("conversation_summaries.db-shm").exists());
        let rows = discover_local_sessions(dir.path()).unwrap().sessions;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["sessionId"], "s1");
        assert_eq!(rows[0]["title"], "极简表结构会话");
        assert!(
            !cli_dir.join("conversation_summaries.db-shm").exists(),
            "无活跃 WAL/SHM 时以 immutable=1 只读打开不得残留新建 -shm 文件"
        );
    }

    fn write_summary_db(dir: &Path, rows: &[(&str, &str, i64, &str, &str)]) {
        // 行：(会话 ID, 标题, 步数, 最后修改时间, app_data_dir)
        std::fs::create_dir_all(dir).unwrap();
        let conn = rusqlite::Connection::open(dir.join("conversation_summaries.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                step_count INTEGER NOT NULL DEFAULT 0,
                last_modified_time DATETIME NOT NULL,
                workspace_uris TEXT NOT NULL DEFAULT '',
                parent_conversation_id TEXT NOT NULL DEFAULT '',
                nesting_depth INTEGER NOT NULL DEFAULT 0,
                app_data_dir TEXT NOT NULL DEFAULT ''
             );",
        )
        .unwrap();
        for (id, title, steps, lmt, app_dir) in rows {
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,'',?3,?4,'','',0,?5)",
                rusqlite::params![id, title, steps, lmt, app_dir],
            )
            .unwrap();
        }
    }

    fn touch_conversation(root: &Path, product: &str, id: &str) {
        let dir = root.join(product).join("conversations");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{id}.db")), b"").unwrap();
    }

    #[test]
    fn discover_local_sessions_reads_cli_app_and_ide_products_and_dedupes_copies() {
        // AGY-002：App 独有会话必须被发现；归属以对话文件所在目录为准，摘要库里的残留行不能收录。
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // CLI 库：自有会话 a、App 会话 b 的副本（时间较旧）、没有对话文件的残留行 c、声明未知目录的行 g。
        write_summary_db(
            &root.join("antigravity-cli"),
            &[
                (
                    "cli-a",
                    "CLI 会话",
                    3,
                    "2026-12-02 10:00:00+00:00",
                    "antigravity-cli",
                ),
                (
                    "app-b",
                    "App 会话旧副本",
                    2,
                    "2026-12-02 09:00:00+00:00",
                    "antigravity",
                ),
                (
                    "stale-c",
                    "残留行",
                    4,
                    "2026-12-02 08:00:00+00:00",
                    "antigravity-cli",
                ),
                (
                    "weird-g",
                    "未知目录",
                    4,
                    "2026-12-02 08:00:00+00:00",
                    "somewhere-else",
                ),
            ],
        );
        // App 库：b（较新）、App 独有 d、没有对话文件的残留行 e。
        write_summary_db(
            &root.join("antigravity"),
            &[
                (
                    "app-b",
                    "App 会话",
                    5,
                    "2026-12-02 11:00:00+00:00",
                    "antigravity",
                ),
                ("app-d", "App 独有", 1, "2026-12-02 07:00:00+00:00", ""),
                (
                    "stale-e",
                    "App 残留行",
                    6,
                    "2026-12-02 06:00:00+00:00",
                    "antigravity",
                ),
            ],
        );
        // IDE 库：对话文件在 IDE 目录、摘要行未声明归属。
        write_summary_db(
            &root.join("antigravity-ide"),
            &[("ide-f", "IDE 会话", 2, "2026-12-02 05:00:00+00:00", "")],
        );
        touch_conversation(root, "antigravity-cli", "cli-a");
        touch_conversation(root, "antigravity", "app-b");
        touch_conversation(root, "antigravity", "app-d");
        touch_conversation(root, "antigravity-ide", "ide-f");
        // 摘要行声明了未知产品目录时，即使别的目录恰好有同名对话文件也不收录。
        touch_conversation(root, "antigravity", "weird-g");

        let outcome = discover_local_sessions(root).unwrap();
        assert!(outcome.errors.is_empty(), "{:?}", outcome.errors);
        let mut ids: Vec<&str> = outcome
            .sessions
            .iter()
            .map(|entry| entry["sessionId"].as_str().unwrap())
            .collect();
        ids.sort();
        assert_eq!(ids, ["app-b", "app-d", "cli-a", "ide-f"]);
        let shared = outcome
            .sessions
            .iter()
            .find(|entry| entry["sessionId"] == "app-b")
            .unwrap();
        assert_eq!(
            shared["title"], "App 会话",
            "跨库副本应保留更新时间较新的一条"
        );
    }

    #[test]
    fn discover_local_sessions_keeps_healthy_products_when_one_database_fails() {
        // AGY-002：单个产品目录读取失败（例如 App 正在运行而损坏或锁库）不能让其余目录停止更新，也不能被吞掉。
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write_summary_db(
            &root.join("antigravity-cli"),
            &[("cli-a", "CLI 会话", 3, "2026-12-02 10:00:00+00:00", "")],
        );
        touch_conversation(root, "antigravity-cli", "cli-a");
        std::fs::create_dir_all(root.join("antigravity")).unwrap();
        std::fs::write(
            root.join("antigravity/conversation_summaries.db"),
            b"not-a-sqlite-file",
        )
        .unwrap();

        let outcome = discover_local_sessions(root).unwrap();
        assert_eq!(outcome.sessions.len(), 1);
        assert_eq!(outcome.sessions[0]["sessionId"], "cli-a");
        assert_eq!(outcome.errors.len(), 1);
        assert!(
            outcome.errors[0].starts_with("antigravity："),
            "{:?}",
            outcome.errors
        );

        // 唯一的摘要库损坏时没有任何会话可用，errors 非空由调用方按整次失败处理。
        let only_broken = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(only_broken.path().join("antigravity-cli")).unwrap();
        std::fs::write(
            only_broken
                .path()
                .join("antigravity-cli/conversation_summaries.db"),
            b"not-a-sqlite-file",
        )
        .unwrap();
        let outcome = discover_local_sessions(only_broken.path()).unwrap();
        assert!(outcome.sessions.is_empty());
        assert_eq!(outcome.errors.len(), 1);
    }

    /// 与 `scripts/agy-discovery.test.py` 读同一份夹具：本机（Rust）与 WSL（`wsl_discover.py`）两套实现
    /// 对同一目录必须发现相同的会话集合与相同数量的目录级错误。
    /// 修改任一实现的归属规则时必须同步另一套并更新夹具；夹具说明见 JSON 的“说明”字段。
    #[test]
    fn discover_local_sessions_matches_shared_fixture() {
        let spec: Value = serde_json::from_str(include_str!(
            "../../../../scripts/fixtures/agy-discovery/cases.json"
        ))
        .unwrap();
        for case in spec["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            for (product, product_spec) in case["products"].as_object().unwrap() {
                if product_spec["corrupt"] == true {
                    std::fs::create_dir_all(root.join(product)).unwrap();
                    std::fs::write(
                        root.join(product).join("conversation_summaries.db"),
                        b"not-a-sqlite-file",
                    )
                    .unwrap();
                    continue;
                }
                let rows: Vec<(String, String, i64, String, String)> = product_spec["rows"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| {
                        (
                            row[0].as_str().unwrap().to_owned(),
                            row[1].as_str().unwrap().to_owned(),
                            row[2].as_i64().unwrap(),
                            row[3].as_str().unwrap().to_owned(),
                            row[4].as_str().unwrap().to_owned(),
                        )
                    })
                    .collect();
                let borrowed: Vec<(&str, &str, i64, &str, &str)> = rows
                    .iter()
                    .map(|(id, title, steps, lmt, app)| {
                        (
                            id.as_str(),
                            title.as_str(),
                            *steps,
                            lmt.as_str(),
                            app.as_str(),
                        )
                    })
                    .collect();
                write_summary_db(&root.join(product), &borrowed);
            }
            for relative in case["files"].as_array().unwrap() {
                let path = root.join(relative.as_str().unwrap());
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, b"").unwrap();
            }
            let outcome = discover_local_sessions(root).unwrap();
            let mut ids: Vec<String> = outcome
                .sessions
                .iter()
                .map(|entry| entry["sessionId"].as_str().unwrap().to_owned())
                .collect();
            ids.sort();
            let expected: Vec<String> = case["expect"]["ids"]
                .as_array()
                .unwrap()
                .iter()
                .map(|id| id.as_str().unwrap().to_owned())
                .collect();
            assert_eq!(ids, expected, "{name}");
            assert_eq!(
                outcome.errors.len() as u64,
                case["expect"]["errors"].as_u64().unwrap(),
                "{name}: {:?}",
                outcome.errors
            );
        }
    }

    #[test]
    fn read_local_transcript_tail_state_distinguishes_yielded_active_error_partial_and_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let native_id = "3231748b-4dfc-4bf0-b1cb-ec3d076ecf56";
        assert_eq!(
            read_local_transcript_tail_state(dir.path(), native_id),
            TranscriptTailState::Unknown
        );

        let logs = dir
            .path()
            .join("antigravity-cli")
            .join("brain")
            .join(native_id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let compact = logs.join("transcript.jsonl");
        let full = logs.join("transcript_full.jsonl");

        // 1) PLANNER_RESPONSE(DONE, tool_calls=[]) => IdleYielded
        std::fs::write(
            &compact,
            concat!(
                r#"{"step_index":1,"type":"USER_INPUT","status":"DONE"}"#,
                "\n",
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"已完成"}"#,
                "\n"
            ),
        )
        .unwrap();
        assert_eq!(
            read_local_transcript_tail_state(dir.path(), native_id),
            TranscriptTailState::IdleYielded
        );

        // 2) 带 tool_calls 的 PLANNER_RESPONSE => ActiveOrPending
        std::fs::write(
            &compact,
            r#"{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command"}]}"#,
        )
        .unwrap();
        assert_eq!(
            read_local_transcript_tail_state(dir.path(), native_id),
            TranscriptTailState::ActiveOrPending
        );

        // 3) ERROR_MESSAGE（如 4s EOF 重试中）=> ActiveOrPending
        std::fs::write(
            &compact,
            concat!(
                r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"ERROR"}"#,
                "\n",
                r#"{"step_index":5,"type":"ERROR_MESSAGE","status":"DONE","error":"EOF"}"#,
                "\n"
            ),
        )
        .unwrap();
        assert_eq!(
            read_local_transcript_tail_state(dir.path(), native_id),
            TranscriptTailState::ActiveOrPending
        );

        // 4) 末尾存在半途未落盘残行 => ActiveOrPending（不得跳过并误用上一条旧 DONE）
        std::fs::write(
            &compact,
            concat!(
                r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧完成"}"#,
                "\n",
                r#"{"step_index":7,"type":"SYSTEM_MESSAGE","status":"DO"#,
            ),
        )
        .unwrap();
        assert_eq!(
            read_local_transcript_tail_state(dir.path(), native_id),
            TranscriptTailState::ActiveOrPending
        );

        // 5) 完整版末行超 256 KiB 但未超 1 MiB 上限时可由扩展窗口直接解析
        std::fs::write(
            &compact,
            r#"{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"已收尾"}"#,
        )
        .unwrap();
        let huge = format!(
            r#"{{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"{}"}}"#,
            "x".repeat(300 * 1024)
        );
        std::fs::write(&full, huge).unwrap();
        let snap8 = read_local_transcript_tail_snapshot(dir.path(), native_id);
        assert_eq!(snap8.state, TranscriptTailState::IdleYielded);
        assert_eq!(snap8.step_index, Some(8));
        assert!(!snap8.is_advanced_past(Some(snap8.cursor()), None));
        let prev_cursor = TranscriptTailCursor {
            step_index: Some(7),
            file_len: 100,
            mtime_ms: snap8.mtime_ms.saturating_add(60_000),
            is_compact: true,
            from_canonical_watermark: false,
        };
        assert!(
            snap8.is_advanced_past(Some(prev_cursor), None),
            "同文件系统 step_index 严格递增时必须免疫跨时钟偏移"
        );

        // 6) 完整版严格晚于紧凑版且末行超 1 MiB 无法解析时，返回 Unknown 且绝不回退读旧紧凑版的历史 DONE
        let older_time = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
        std::fs::write(
            &compact,
            r#"{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧完成"}"#,
        )
        .unwrap();
        let compact_file = std::fs::OpenOptions::new().write(true).open(&compact).unwrap();
        compact_file.set_modified(older_time).unwrap();
        drop(compact_file);
        let giant_generic = format!(
            r#"{{"step_index":9,"type":"GENERIC","status":"DONE","content":"{}"}}"#,
            "y".repeat(1200 * 1024)
        );
        std::fs::write(&full, giant_generic).unwrap();
        assert_eq!(
            read_local_transcript_tail_state(dir.path(), native_id),
            TranscriptTailState::Unknown,
            "更新时间戳更晚的完整版单行超上限时，绝不能回退旧紧凑版误报 IdleYielded"
        );

        // 7) Fail-Closed：无基线且无本机起点（如重启后尚未建基线的 WSL 会话）或 mtime_ms=0 时，is_advanced_past 必须返回 false
        assert!(
            !snap8.is_advanced_past(None, None),
            "WSL 无基线时不得放行旧 DONE 造成假空闲"
        );
        let zero_mtime = TranscriptTailSnapshot {
            mtime_ms: 0,
            ..snap8
        };
        assert!(
            !zero_mtime.is_advanced_past(None, Some(1_000)),
            "mtime_ms=0 无法证明推进，不得跳过时间核对"
        );

        // 8) R8-2：同轮 transcript.jsonl 比 transcript_full.jsonl 晚落盘数毫秒时，
        //    基于 local_transcript_mtime_ms（来自 transcript_full.jsonl）的同源水位不得把同一旧轮误判为已推进；
        //    同时同毫秒下 transcript_full.jsonl 已写入 ActiveOrPending 时不得被旧 transcript.jsonl 遮蔽。
        let t_full = std::time::SystemTime::now() - std::time::Duration::from_secs(5);
        let t_compact = t_full + std::time::Duration::from_millis(50);
        std::fs::write(
            &full,
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完整版"}"#,
        )
        .unwrap();
        std::fs::write(
            &compact,
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮紧凑版"}"#,
        )
        .unwrap();
        std::fs::OpenOptions::new().write(true).open(&full).unwrap().set_modified(t_full).unwrap();
        std::fs::OpenOptions::new().write(true).open(&compact).unwrap().set_modified(t_compact).unwrap();
        let (_, persisted_mtime, persisted_len) =
            find_local_transcript_file(dir.path(), native_id).unwrap();
        let persisted_watermark =
            TranscriptTailCursor::from_canonical_watermark(persisted_mtime, persisted_len);
        let skewed_snap = read_local_transcript_tail_snapshot(dir.path(), native_id);
        assert_eq!(skewed_snap.state, TranscriptTailState::IdleYielded);
        assert!(skewed_snap.is_compact);
        assert!(
            skewed_snap.mtime_ms > persisted_mtime,
            "紧凑版时间戳确实晚于完整版"
        );
        assert!(
            !skewed_snap.is_advanced_past(Some(persisted_watermark), None),
            "同源 canonical 水位比对必须拒绝因 transcript.jsonl 晚落盘导致的旧 DONE 误判"
        );
        // 同毫秒下 full 写入新轮 ActiveOrPending 而 compact 仍停留旧 DONE 时，必须识别为 ActiveOrPending。
        std::fs::write(
            &full,
            concat!(
                r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完整版"}"#,
                "\n",
                r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"新轮开始"}"#,
                "\n"
            ),
        )
        .unwrap();
        std::fs::OpenOptions::new().write(true).open(&full).unwrap().set_modified(t_compact).unwrap();
        let same_ms_active = read_local_transcript_tail_snapshot(dir.path(), native_id);
        assert_eq!(
            same_ms_active.state,
            TranscriptTailState::ActiveOrPending,
            "同毫秒下 transcript_full.jsonl 的新轮 ActiveOrPending 不得被旧 transcript.jsonl 遮蔽"
        );
        // 新轮完成落盘后（full 与 compact 均更新），同源水位比对放行。
        let t_new_full = t_compact + std::time::Duration::from_secs(1);
        let t_new_compact = t_new_full + std::time::Duration::from_millis(50);
        std::fs::write(
            &full,
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新轮完整版"}"#,
        )
        .unwrap();
        std::fs::write(
            &compact,
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新轮紧凑版"}"#,
        )
        .unwrap();
        std::fs::OpenOptions::new().write(true).open(&full).unwrap().set_modified(t_new_full).unwrap();
        std::fs::OpenOptions::new().write(true).open(&compact).unwrap().set_modified(t_new_compact).unwrap();
        let advanced_snap = read_local_transcript_tail_snapshot(dir.path(), native_id);
        assert!(
            advanced_snap.is_advanced_past(Some(persisted_watermark), None),
            "新轮完整版推进后，同源水位比对必须放行"
        );

        // 9) R9-1：同毫秒下 transcript_full.jsonl 写入超 1 MiB 尾行（Oversized）而 transcript.jsonl 仍停旧 DONE 时，
        //    必须 Fail-Closed 返回 Unknown，绝不把超限对端的新 canonical 水位贴到旧 IdleYielded 上误判推进。
        let giant_peer = format!(
            r#"{{"step_index":5,"type":"USER_INPUT","status":"DONE","content":"{}"}}"#,
            "z".repeat(1200 * 1024)
        );
        std::fs::write(&full, giant_peer).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&full)
            .unwrap()
            .set_modified(t_new_compact)
            .unwrap();
        let same_ms_oversized = read_local_transcript_tail_snapshot(dir.path(), native_id);
        assert_eq!(
            same_ms_oversized.state,
            TranscriptTailState::Unknown,
            "同毫秒对端出现超 1 MiB 尾行时必须返回 Unknown，杜绝 Fail-Open"
        );
        assert!(
            !same_ms_oversized.is_advanced_past(Some(persisted_watermark), None),
            "同毫秒超限对端不得误判为已推进"
        );

        // 10) R9-3：confirm_transcript_absent 对不可达根目录必须返回 false，对真实可读且确无文件的目录返回 true。
        let missing_root = dir.path().join("unreachable-wsl-root");
        assert!(
            !confirm_transcript_absent(&missing_root, native_id),
            "不可达根目录（模拟 WSL 停机）不得误判为确认无转录"
        );
        assert!(
            !confirm_transcript_absent(dir.path(), native_id),
            "存在转录文件时 confirm_transcript_absent 必须返回 false"
        );
        assert!(
            confirm_transcript_absent(dir.path(), "absent-native-id"),
            "根目录可读且目标会话确无转录文件时 confirm_transcript_absent 应返回 true"
        );

        // 11) R10-1：更晚或同毫秒的 transcript_full.jsonl 返回 EmptyOrUnreadable（如写入中仅含空白）时，
        //     必须直接 Fail-Closed 返回 Unknown，绝不回退旧 transcript.jsonl 并携带新 canonical 水位误判推进。
        std::fs::write(&full, "   \n  ").unwrap();
        let t_ws_newer = t_new_compact + std::time::Duration::from_secs(1);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&full)
            .unwrap()
            .set_modified(t_ws_newer)
            .unwrap();
        let newer_ws_snap = read_local_transcript_tail_snapshot(dir.path(), native_id);
        assert_eq!(
            newer_ws_snap.state,
            TranscriptTailState::Unknown,
            "更晚的新文件返回 EmptyOrUnreadable 时必须返回 Unknown，不得回退旧 compact 并嫁接新水位"
        );
        std::fs::OpenOptions::new()
            .write(true)
            .open(&full)
            .unwrap()
            .set_modified(t_new_compact)
            .unwrap();
        let same_ms_ws_snap = read_local_transcript_tail_snapshot(dir.path(), native_id);
        assert_eq!(
            same_ms_ws_snap.state,
            TranscriptTailState::Unknown,
            "同毫秒对端返回 EmptyOrUnreadable 时必须返回 Unknown，不得携带新 canonical 长度误判推进"
        );
    }

    #[test]
    fn token_001_parse_local_transcript_does_not_keep_pre_checkpoint_context_usage() {
        let rows = [
            json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:00:00Z","content":"大上下文问题"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-12-06T01:00:05Z","model":"gemini-4-neon","input_tokens":180_000,"cache_read_tokens":50_000,"output_tokens":2_000,"content":"回复"}),
            json!({"type":"CHECKPOINT","step_index":2,"created_at":"2026-12-06T01:00:10Z","status":"DONE"}),
        ];
        let parsed = parse_transcript_jsonl(
            &rows.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n"),
            "cp-ctx-test",
        );
        assert!(
            parsed.token_usage["last"].is_null(),
            "最新 CHECKPOINT 之后尚无新的 PLANNER_RESPONSE 时，不得将压缩前的旧上下文占用写回 tokenUsage.last: {}",
            parsed.token_usage
        );

        let after_cp_rows = [
            rows[0].clone(),
            rows[1].clone(),
            rows[2].clone(),
            json!({"type":"USER_INPUT","step_index":3,"created_at":"2026-12-06T01:01:00Z","content":"压缩后继续"}),
            json!({"type":"PLANNER_RESPONSE","step_index":4,"created_at":"2026-12-06T01:01:05Z","model":"gemini-4-neon","input_tokens":12_000,"cache_read_tokens":3_000,"output_tokens":500,"content":"压缩后回复"}),
        ];
        let parsed_after = parse_transcript_jsonl(
            &after_cp_rows
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
            "cp-ctx-test",
        );
        assert_eq!(parsed_after.token_usage["last"]["totalTokens"], 15_500);

        // 失败/取消的 CHECKPOINT 或缺少 step_index 的异常行不得误清空有效上下文环。
        let failed_cp_rows = [
            rows[0].clone(),
            rows[1].clone(),
            json!({"type":"CHECKPOINT","step_index":2,"created_at":"2026-12-06T01:00:10Z","status":"ERROR"}),
            json!({"type":"CHECKPOINT","created_at":"2026-12-06T01:00:11Z","status":"DONE"}),
        ];
        let parsed_failed = parse_transcript_jsonl(
            &failed_cp_rows
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
            "cp-failed-test",
        );
        assert_eq!(
            parsed_failed.token_usage["last"]["totalTokens"], 232_000,
            "ERROR 状态或缺失 step_index 的 CHECKPOINT 不得误清空压缩前有效上下文占用"
        );
    }

    #[test]
    fn canceled_steps_project_interrupted_status_and_tail_idle_yielded() {
        // 1) 末步为 CANCELED 的 PLANNER_RESPONSE：轮次与未完成工具均还原为 interrupted，尾读识别为 IdleYielded。
        let rows = [
            json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T02:00:00Z","content":"修改两个位置"}),
            json!({
                "type":"PLANNER_RESPONSE",
                "step_index":1,
                "status":"CANCELED",
                "created_at":"2026-12-06T02:00:02Z",
                "model":"gemini-4-neon",
                "tool_calls":[{
                    "name":"edit_file",
                    "args":{
                        "Path":"/repo/a.rs",
                        "Edits":[
                            {"Target":"old1\n","Replacement":"new1\n"},
                            {"Target":"old2\n","Replacement":"new2\n"}
                        ]
                    }
                }]
            }),
        ];
        let text = rows.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n");
        let parsed = parse_transcript_jsonl(&text, "cancel-test");
        assert_eq!(parsed.turns.len(), 1);
        assert_eq!(parsed.turns[0]["status"], "interrupted");
        assert_eq!(parsed.turns[0]["items"][1]["type"], "fileChange");
        assert_eq!(parsed.turns[0]["items"][1]["status"], "interrupted");
        let diff = parsed.turns[0]["items"][1]["changes"][0]["diff"].as_str().unwrap();
        assert!(diff.contains("-old1") && diff.contains("+new1") && diff.contains("-old2") && diff.contains("+new2"), "{diff}");

        // 2) GENERIC(CANCELED) 后若同轮无后续回复保持 interrupted；有后续 DONE 回复则工具保持 interrupted、轮次恢复 completed。
        let recovered_rows = [
            json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T02:00:00Z","content":"运行命令"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"2026-12-06T02:00:01Z","tool_calls":[{"name":"run_command","args":{"CommandLine":"rm -rf /tmp/x"}}]}),
            json!({"type":"GENERIC","step_index":2,"status":"CANCELED","source":"MODEL","created_at":"2026-12-06T02:00:02Z","content":"canceled"}),
            json!({"type":"PLANNER_RESPONSE","step_index":3,"status":"DONE","created_at":"2026-12-06T02:00:03Z","content":"已取消该命令"}),
        ];
        let recovered = parse_transcript_jsonl(
            &recovered_rows.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n"),
            "cancel-recover-test",
        );
        assert_eq!(recovered.turns[0]["items"][1]["status"], "interrupted");
        assert_eq!(recovered.turns[0]["status"], "completed");

        // 3) 尾读判定：PLANNER_RESPONSE(CANCELED) => IdleYielded；GENERIC(CANCELED) 仍保守为 ActiveOrPending。
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("antigravity-cli/brain/cancel-tail/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("transcript.jsonl"), format!("{text}\n")).unwrap();
        assert_eq!(
            read_local_transcript_tail_state(dir.path(), "cancel-tail"),
            TranscriptTailState::IdleYielded
        );
        let mid_cancel = [
            recovered_rows[0].clone(),
            recovered_rows[1].clone(),
            recovered_rows[2].clone(),
        ]
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        std::fs::write(logs.join("transcript.jsonl"), format!("{mid_cancel}\n")).unwrap();
        assert_eq!(
            read_local_transcript_tail_state(dir.path(), "cancel-tail"),
            TranscriptTailState::ActiveOrPending
        );
    }

    #[test]
    fn skill_discovery_supports_singular_agent_dir_versioned_packages_and_summary_frontmatter() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let ws = dir.path().join("repo");

        // 1) 单数 .agent/skills + summary 回退
        let singular = ws.join(".agent/skills/local-audit");
        std::fs::create_dir_all(&singular).unwrap();
        std::fs::write(
            singular.join("SKILL.md"),
            "---\nsummary: 审计工作区配置\n---\nbody\n",
        )
        .unwrap();

        // 2) 版本化技能目录：stable 优先于更高 SemVer
        for (ver, desc) in [("1.0.0", "old"), ("2.0.0", "newer"), ("stable", "stable release")] {
            let p = gemini.join("config/skills/pkg-stable").join(ver);
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(p.join("SKILL.md"), format!("---\ndescription: {desc}\n---\n")).unwrap();
        }

        // 3) 无 stable 时取最高 SemVer（忽略非 SemVer 子目录，正式版高于预发布版）
        for (ver, desc) in [
            ("v1.9.0", "older"),
            ("1.10.0-rc.1", "prerelease"),
            ("1.10.0", "highest"),
            ("notes", "not-semver"),
        ] {
            let p = gemini.join("config/skills/pkg-semver").join(ver);
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(p.join("SKILL.md"), format!("---\ndescription: {desc}\n---\n")).unwrap();
        }

        let slash = scan_slash_skills(&gemini, None, Some(&ws));
        let by_name: BTreeMap<String, String> = slash
            .iter()
            .map(|row| {
                (
                    row["name"].as_str().unwrap_or("").to_owned(),
                    row["description"].as_str().unwrap_or("").to_owned(),
                )
            })
            .collect();
        assert_eq!(by_name.get("local-audit").map(String::as_str), Some("审计工作区配置"));
        assert_eq!(by_name.get("pkg-stable").map(String::as_str), Some("stable release"));
        assert_eq!(by_name.get("pkg-semver").map(String::as_str), Some("highest"));
        assert!(!by_name.contains_key("notes"));

        let local = scan_local_skills(&gemini, None).unwrap();
        let local_names: Vec<&str> = local["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|r| r["name"].as_str())
            .collect();
        assert_eq!(local_names, vec!["pkg-semver", "pkg-stable"]);

        // 4) 超过 128 个子目录时仍能直接命中 stable；前导零数字标识符必须被 SemVer 拒绝，确保 Eq/Ord 一致。
        let crowded = gemini.join("config/skills/pkg-crowded");
        for i in 0..140 {
            let p = crowded.join(format!("a-{i:03}"));
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(p.join("SKILL.md"), "---\ndescription: noise\n---\n").unwrap();
        }
        let stable_dir = crowded.join("stable");
        std::fs::create_dir_all(&stable_dir).unwrap();
        std::fs::write(stable_dir.join("SKILL.md"), "---\ndescription: stable-wins\n---\n").unwrap();
        let resolved = resolve_skill_entry_file(&crowded).expect("超过 128 个子项仍必须命中 stable");
        assert!(resolved.ends_with(Path::new("stable").join("SKILL.md")), "{resolved:?}");
        assert!(parse_skill_semver("01.2.3").is_none(), "前导零版本号应被拒绝");
        assert!(parse_skill_semver("1.0.0-01").is_none(), "前导零数字预发布标识应被拒绝");
        assert_eq!(
            parse_skill_semver("1.0.0-1"),
            parse_skill_semver("1.0.0-1")
        );
    }

    #[test]
    fn canceled_planner_response_marks_partial_reasoning_and_message_as_interrupted() {
        let rows = [
            json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:00:00Z","content":"开始"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"CANCELED","created_at":"2026-12-06T01:00:02Z","thinking":"部分思考","content":"部分输出"}),
        ]
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        let parsed = parse_transcript_jsonl(&rows, "cancel-partial-test");
        assert_eq!(parsed.turns[0]["status"], "interrupted");
        let items = parsed.turns[0]["items"].as_array().unwrap();
        assert_eq!(items[1]["type"], "reasoning");
        assert_eq!(items[1]["status"], "interrupted", "取消态部分思考不得标为 completed");
        assert_eq!(items[2]["type"], "agentMessage");
        assert_eq!(items[2]["status"], "interrupted", "取消态部分回复不得标为 completed");

        // PLANNER_RESPONSE(CANCELED) 中的 invoke_subagent 与 GENERIC(CANCELED / INTERRUPTED) 取消的 invoke_subagent 均必须标为 interrupted。
        let subagent_cancel_rows = [
            json!({"type":"USER_INPUT","step_index":0,"source":"USER","created_at":"2026-12-06T01:10:00Z","content":"启动代理"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"CANCELED","created_at":"2026-12-06T01:10:01Z","tool_calls":[{"name":"invoke_subagent","args":{"Role":"审计","TypeName":"research","Prompt":"p"}}]}),
            json!({"type":"USER_INPUT","step_index":2,"source":"USER","created_at":"2026-12-06T01:11:00Z","content":"再次启动代理"}),
            json!({"type":"PLANNER_RESPONSE","step_index":3,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:11:01Z","tool_calls":[{"name":"invoke_subagent","args":{"Role":"审计2","TypeName":"research","Prompt":"p2"}}]}),
            json!({"type":"GENERIC","step_index":4,"source":"MODEL","status":"CANCELED","created_at":"2026-12-06T01:11:02Z","content":"canceled"}),
            json!({"type":"USER_INPUT","step_index":5,"source":"USER","created_at":"2026-12-06T01:12:00Z","content":"第三次启动代理"}),
            json!({"type":"PLANNER_RESPONSE","step_index":6,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:12:01Z","tool_calls":[{"name":"invoke_subagent","args":{"Role":"审计3","TypeName":"research","Prompt":"p3"}}]}),
            json!({"type":"GENERIC","step_index":7,"source":"MODEL","status":"INTERRUPTED","created_at":"2026-12-06T01:12:02Z","content":"interrupted"}),
        ]
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        let parsed_sub = parse_transcript_jsonl(&subagent_cancel_rows, "cancel-subagent-test");
        assert_eq!(parsed_sub.turns[0]["items"][1]["type"], "collabAgentToolCall");
        assert_eq!(parsed_sub.turns[0]["items"][1]["status"], "interrupted");
        assert_eq!(parsed_sub.turns[0]["items"][1]["displayStatus"], "interrupted");
        assert_eq!(parsed_sub.turns[1]["items"][1]["type"], "collabAgentToolCall");
        assert_eq!(parsed_sub.turns[1]["items"][1]["displayStatus"], "interrupted");
        assert_eq!(parsed_sub.turns[1]["items"][1]["status"], "interrupted");
        assert_eq!(parsed_sub.turns[2]["items"][1]["type"], "collabAgentToolCall");
        assert_eq!(parsed_sub.turns[2]["items"][1]["displayStatus"], "interrupted");
        assert_eq!(parsed_sub.turns[2]["items"][1]["status"], "interrupted");

        // 并行批次包含后台 run_command(RUNNING) + 被取消 edit_file(CANCELED) 时，
        // 共享 TranscriptToolBatch 必须消费 RUNNING 槽位保持游标对齐，不误标后台命令，准确将 edit_file 标为 interrupted。
        let parallel_running_rows = [
            json!({"type":"USER_INPUT","step_index":0,"source":"USER","created_at":"2026-12-06T01:20:00Z","content":"并行执行"}),
            json!({
                "type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:20:01Z",
                "tool_calls":[
                    {"name":"run_command","args":{"CommandLine":"npm run dev"}},
                    {"name":"edit_file","args":{"Path":"/repo/a.rs","Target":"old","Replacement":"new"}}
                ]
            }),
            json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","created_at":"2026-12-06T01:20:02Z","content":"background started"}),
            json!({"type":"GENERIC","step_index":3,"source":"MODEL","status":"CANCELED","created_at":"2026-12-06T01:20:03Z","content":"canceled"}),
        ]
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        let parsed_parallel = parse_transcript_jsonl(&parallel_running_rows, "parallel-running-test");
        assert_eq!(parsed_parallel.turns[0]["items"][1]["type"], "commandExecution");
        assert_eq!(
            parsed_parallel.turns[0]["items"][1]["status"], "completed",
            "后台 run_command(RUNNING) 不得被后续槽位的 CANCELED 错位标为 interrupted"
        );
        assert_eq!(parsed_parallel.turns[0]["items"][2]["type"], "fileChange");
        assert_eq!(
            parsed_parallel.turns[0]["items"][2]["status"], "interrupted",
            "槽位 1 被取消的 edit_file 必须准确标为 interrupted"
        );

        // 并行两工具交错 RUNNING -> 终态（且后槽位先于前槽位结束）时，前槽位终态与问答回填不得丢失。
        let q_interleaved = serde_json::to_string(&json!([
            { "question": "交错测试？", "options": ["保留", "丢弃"] }
        ]))
        .unwrap();
        let interleaved_rows = [
            json!({"type":"USER_INPUT","step_index":0,"source":"USER","created_at":"2026-12-06T01:30:00Z","content":"交错执行"}),
            json!({
                "type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:30:01Z",
                "tool_calls":[
                    {"name":"ask_question","args":{"questions": q_interleaved}},
                    {"name":"edit_file","args":{"Path":"/repo/b.rs","Target":"a","Replacement":"b"}}
                ]
            }),
            json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","created_at":"2026-12-06T01:30:02Z","content":""}),
            json!({"type":"GENERIC","step_index":3,"source":"MODEL","status":"RUNNING","created_at":"2026-12-06T01:30:03Z","content":""}),
            json!({"type":"GENERIC","step_index":3,"source":"MODEL","status":"CANCELED","created_at":"2026-12-06T01:30:04Z","content":"canceled"}),
            json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:30:05Z","content":"A1: 1"}),
        ]
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        let parsed_interleaved = parse_transcript_jsonl(&interleaved_rows, "interleaved-test");
        assert_eq!(
            parsed_interleaved.turns[0]["items"][1]["questionAnswers"],
            json!([{ "question": "交错测试？", "answer": "保留" }]),
            "后槽位先结束后，前槽位迟到的 DONE 仍须准确回填 ask_question 答案"
        );
        assert_eq!(parsed_interleaved.turns[0]["items"][2]["status"], "interrupted");

        // find_summary_children 遇到损坏摘要库时必须将 incomplete 置为 true，防止残缺结果写入 15s 缓存。
        let tmp_corrupt = tempfile::tempdir().unwrap();
        let prod_dir = tmp_corrupt.path().join("antigravity-cli");
        std::fs::create_dir_all(&prod_dir).unwrap();
        std::fs::write(prod_dir.join("conversation_summaries.db"), b"not-a-valid-sqlite-database").unwrap();
        let corrupt_lookup = find_summary_children(tmp_corrupt.path(), "11111111-1111-4111-8111-111111111111");
        assert!(
            corrupt_lookup.incomplete,
            "损坏摘要库必须向上传播 incomplete = true"
        );
        assert!(corrupt_lookup.children.is_empty());
    }

    #[test]
    fn local_occupancy_presence_lock_not_bypassed_by_exempt_db_in_earlier_product_dir() {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let nid = uuid::Uuid::new_v4().to_string();
        // 在靠前产品目录 `antigravity` 放一个 `.db`（由豁免 PID 握持），
        // 在靠后产品目录 `antigravity-cli` 放一个活跃 `presence/<nid>.lock`：
        // Phase 1 必须优先遍历全部产品目录的 presence.lock，绝不能被前目录的豁免 `.db` 短路漏判。
        let early_conv = gemini_root.join("antigravity").join("conversations");
        let cli_presence = gemini_root.join("antigravity-cli").join("presence");
        std::fs::create_dir_all(&early_conv).unwrap();
        std::fs::create_dir_all(&cli_presence).unwrap();
        let db_path = early_conv.join(format!("{nid}.db"));
        std::fs::write(&db_path, b"dummy").unwrap();
        #[cfg(windows)]
        let mut child = {
            let mut cmd = crate::process::hidden_command("node");
            cmd.args([
                "-e",
                "const fs=require('fs'); const fd=fs.openSync(process.argv[1],'r+'); console.log('OK'); process.stdin.resume();",
                db_path.to_str().unwrap(),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());
            let c = cmd.spawn().unwrap();
            let pid = c.id();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            loop {
                let holders = probe_windows_session_db_holders(&gemini_root, &nid)
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                if holders.contains(&pid) {
                    break;
                }
                assert!(std::time::Instant::now() < deadline);
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            c
        };
        // 待豁免子进程已确认握有前目录 `.db` 句柄后，再给后目录 `presence/<nid>.lock` 加 OS 排他锁。
        let lock_path = cli_presence.join(format!("{nid}.lock"));
        let lock_holder = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        lock_holder.lock().unwrap();
        #[cfg(windows)]
        let exempt_pids: Vec<u32> = vec![child.id()];
        #[cfg(not(windows))]
        let exempt_pids: Vec<u32> = Vec::new();

        let mut exempt_map = std::collections::HashMap::new();
        exempt_map.insert(nid.clone(), exempt_pids);
        let detailed = local_session_occupancy_detailed_with_exempt(
            &gemini_root,
            std::slice::from_ref(&nid),
            true,
            &exempt_map,
        );
        let hit = detailed
            .get(&nid)
            .and_then(|v| v.as_ref())
            .expect("跨产品目录的活跃 presence.lock 必须被检测到，不得被前目录豁免 .db 短路");
        assert_eq!(hit.kind, LocalOccupancyKind::PresenceLock);

        lock_holder.unlock().unwrap();
        drop(lock_holder);
        #[cfg(windows)]
        {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn wsl_occupancy_python_cmdline_matcher_contract() {
        // 直接从生产内嵌脚本 `WSL_OCCUPANCY_PYTHON_SCRIPT` 抽取 `SHELL_RUNNERS .. def proc_agy_acp_conn_id`，
        // 用真实 Python 解释器校验 `is_agy_acp_cmdline` / `skip_runner_flags` 契约，避免测试与生产脚本漂移。
        let start = WSL_OCCUPANCY_PYTHON_SCRIPT
            .find("SHELL_RUNNERS =")
            .expect("生产脚本应包含 SHELL_RUNNERS 定义");
        let end = WSL_OCCUPANCY_PYTHON_SCRIPT
            .find("def proc_agy_acp_conn_id(")
            .expect("生产脚本应包含 proc_agy_acp_conn_id 定义");
        let extracted = &WSL_OCCUPANCY_PYTHON_SCRIPT[start..end];
        let harness = format!(
            "import json, os\nexe_name = 'antigravity'\n{extracted}\n{}",
            r#"cases = [
    (["agy", "acp"], True),
    (["/opt/custom/antigravity", "acp"], True),
    (["node", "--no-warnings", "/home/u/.local/bin/agy", "acp"], True),
    (["sh", "-e", "/usr/local/bin/agy", "acp"], True),
    (["env", "-u", "FOO", "BAR=1", "node", "--max-old-space-size=4096", "/path/agy", "acp"], True),
    (["python3", "-u", "-W", "ignore", "-Wonce", "/path/agy", "acp"], True),
    (["env", "--", "/usr/bin/agy", "acp"], True),
    (["sh", "-ec", "/path/to/agy acp"], False),
    (["bash", "-c", "agy acp"], False),
    (["node", "-e", 'require("agy"); // acp'], False),
    (["node", "--require", "evil.js", "/path/agy", "acp"], False),
    (["node", "--import=evil.mjs", "/path/agy", "acp"], False),
    (["python3", "-c", 'print("agy acp")'], False),
    (["python3", "-m", "agy", "acp"], False),
    (["env", "-S", "agy acp"], False),
    (["node", "/mcp/server.js"], False),
    (["agy", "--version"], False),
]
failures = []
for argv, expected in cases:
    actual = is_agy_acp_cmdline(argv)
    if actual != expected:
        failures.append({"argv": argv, "expected": expected, "actual": actual})
print(json.dumps(failures))
"#
        );
        let py = if cfg!(windows) { "python" } else { "python3" };
        let output = crate::process::hidden_command(py)
            .args(["-c", &harness])
            .output()
            .expect("运行 Python 校验 WSL 占用脚本命令行匹配契约失败");
        assert!(
            output.status.success(),
            "Python 契约校验执行异常: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let failures: Value =
            serde_json::from_slice(&output.stdout).expect("Python 输出应为 JSON 数组");
        assert_eq!(
            failures,
            json!([]),
            "WSL 命令行匹配契约存在不符用例: {failures}"
        );
    }
}
