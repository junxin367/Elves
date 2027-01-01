use super::*;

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
pub(super) fn windows_file_holder_pids_unlocked(path: &Path) -> Result<Vec<u32>, u32> {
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

    let normalized = elves_core::strip_verbatim_prefix(path, false)
        .to_string_lossy()
        .into_owned();
    let mut wide: Vec<u16> = std::ffi::OsStr::new(&normalized).encode_wide().collect();
    wide.push(0);
    let files = [PCWSTR(wide.as_ptr())];
    let rc = unsafe { RmRegisterResources(session_handle, Some(&files), None, None) };
    if rc.0 != 0 {
        return Err(rc.0);
    }

    let mut needed: u32 = 0;
    let mut count: u32 = 0;
    let mut reboot_reasons: u32 = 0;
    let mut rc = unsafe {
        RmGetList(
            session_handle,
            &mut needed,
            &mut count,
            None,
            &mut reboot_reasons,
        )
    };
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

/// 在调用方已持有路径分片锁的前提下，以独占共享模式（`share_mode(0)`）探测 Windows 数据库文件句柄占用：
/// - 打开成功或目标不存在（`NotFound`）→ `Ok(None)`；
/// - 命中 Windows 共享/锁定冲突错误码 32/33 → `Ok(Some(LocalOccupancyHit { kind: DbHandle, .. }))`；
/// - 其他 IO 错误：`strict == true` 时返回 `Err(...)`（Fail-Closed），`strict == false` 时宽松返回 `Ok(None)`。
#[cfg(windows)]
pub(super) fn probe_windows_db_handle_unlocked(
    db_path: &Path,
    strict: bool,
) -> Result<Option<LocalOccupancyHit>, String> {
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
        Err(err) if strict => Err(format!("无法打开原生对话库核验句柄占用：{err}")),
        Err(_) => Ok(None),
    }
}

/// 对命中的 Windows `.db` 共享冲突做 PID 级豁免复核（调用方必须已持有 `local_occupancy_stripe_for_path(db_path)`）：
/// - 仅当 `exempt_pids` 非空、`RmGetList` 返回非空 PID 列表且全部 PID 均属于 `exempt_pids` 时直接放行；
/// - 若 `RmGetList` 返回空列表（例如 `Draining` 共享宿主在两次调用之间刚完成退场释放句柄），立即在同锁内复核一次
///   `share_mode(0)` 独占探测：已可打开则放行，仍报 32/33 则维持 `Some(hit)`（严格 Fail-Closed）；
/// - 任何外部 PID 或 API 失败均保持 `Some(hit)`（严格 Fail-Closed）。
#[cfg(windows)]
pub(super) fn filter_windows_db_hit_with_exempt_unlocked(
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
        Ok(holders) if holders.is_empty() => probe_windows_db_handle_unlocked(db_path, false)
            .ok()
            .flatten(),
        _ => Some(hit),
    }
}

/// 在同一把路径分片锁内原子执行 Windows `share_mode(0)` 句柄探测与 `RmGetList` PID 级豁免复核，
/// 彻底消除同进程多线程并发 `RmGetList` 互映自身 PID 或 `RmGetList` 与 `share_mode(0)` 互相撞锁的误报。
#[cfg(windows)]
pub(super) fn probe_windows_db_handle_with_exempt(
    db_path: &Path,
    exempt_pids: &[u32],
) -> Option<LocalOccupancyHit> {
    let _stripe_guard = local_occupancy_stripe_for_path(db_path)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let hit = probe_windows_db_handle_unlocked(db_path, false)
        .ok()
        .flatten()?;
    filter_windows_db_hit_with_exempt_unlocked(db_path, hit, exempt_pids)
}

/// 严格路径校验：仅目标或中间目录不存在（`NotFound`）时返回 `Ok(None)`；
/// 遇到符号链接/重解析点、路径越界、权限不足或其他 IO 错误一律返回 `Err`（Fail-Closed）。
pub(crate) fn safe_descendant_path_strict(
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
        if elves_core::is_link_metadata(&meta) {
            return Err("原生路径包含符号链接或重解析点".into());
        }
        if idx + 1 < components.len() && !meta.is_dir() {
            return Err("原生中间路径不是普通目录".into());
        }
        last_meta = Some(meta);
    }
    let canon_target =
        std::fs::canonicalize(&current).map_err(|err| format!("无法规范化原生目标路径：{err}"))?;
    if !canon_target.starts_with(&canon_root) {
        return Err("原生目标路径越界".into());
    }
    Ok(last_meta.map(|meta| (current, meta)))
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
        let has_db =
            match safe_descendant_path_strict(gemini_root, &[dir, "conversations", &db_name]) {
                Ok(Some((_, m))) if m.is_file() => true,
                Ok(None) => false,
                _ => return false,
            };
        let has_pb =
            match safe_descendant_path_strict(gemini_root, &[dir, "conversations", &pb_name]) {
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
        let summary_path =
            match safe_descendant_path_strict(gemini_root, &[dir, "conversation_summaries.db"]) {
                Ok(Some((path, meta))) if meta.is_file() => path,
                Ok(None) => continue,
                _ => return false,
            };
        let mut has_active_wal_or_shm = false;
        for sidecar in [
            "conversation_summaries.db-wal",
            "conversation_summaries.db-shm",
        ] {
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
    let wal_opt =
        match safe_descendant_path_strict(gemini_root, &[product, "conversations", &wal_name]) {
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
                if probe_windows_db_handle_unlocked(&db_path, true)?.is_some() {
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
pub(super) fn probe_local_presence_lock_once(
    gemini_root: &Path,
    native_id: &str,
) -> Option<LocalOccupancyHit> {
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
pub(super) fn probe_windows_non_exempt_db_conflicts(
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
    probe_local_session_occupancy_with_exempt_pids(
        gemini_root,
        native_id,
        confirm_transient_db,
        &[],
    )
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
    gemini_root: &Path,
    native_ids: &[String],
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
pub(super) const WSL_OCCUPANCY_PYTHON_SCRIPT: &str = r#"import fcntl, json, os, sys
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

/// 经 `crate::wsl_python::CachedScript` 短 `-c` 引导与 `stdin` 首行 Base64 传输，
/// 杜绝无超时 `stdin.write_all` 死锁、无界 `wait_with_output()` OOM 与超时残留子进程。
static WSL_OCCUPANCY_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new("wsl_occupancy.py", WSL_OCCUPANCY_PYTHON_SCRIPT);

/// 带 `require_exempt_hit` 选项的 WSL 占用探测（前台/写路径使用，走 `ActiveForeground + RequireRunning`，
/// 确保 Sidecar 空闲 60s 归零冷态后删除、占检、展开子代理等前台操作可正常拉起运行中 WSL 的 Sidecar，
/// 且对 `Stopped` WSL 依然零唤醒）。
pub(crate) async fn wsl_session_occupancy_detailed_with_exempt_mode(
    distribution: &str,
    user: &str,
    native_ids: &[String],
    exempt_host_ids_by_native: &HashMap<String, Vec<String>>,
    executable: Option<&str>,
    require_exempt_hit: bool,
) -> Option<std::collections::BTreeMap<String, Option<String>>> {
    wsl_session_occupancy_detailed_inner(
        distribution,
        user,
        native_ids,
        exempt_host_ids_by_native,
        executable,
        require_exempt_hit,
        false,
    )
    .await
}

/// 后台侧栏周期刷新专用的 WSL 占用探测：空闲满 60s 后自动降级为 `PassivePiggyback`，
/// 绝不冷启已归零的 Sidecar，也不重置 60s 归零空闲时钟。
pub(crate) async fn wsl_session_occupancy_detailed_background(
    distribution: &str,
    user: &str,
    native_ids: &[String],
    exempt_host_ids_by_native: &HashMap<String, Vec<String>>,
    executable: Option<&str>,
) -> Option<std::collections::BTreeMap<String, Option<String>>> {
    wsl_session_occupancy_detailed_inner(
        distribution,
        user,
        native_ids,
        exempt_host_ids_by_native,
        executable,
        false,
        true,
    )
    .await
}

async fn wsl_session_occupancy_detailed_inner(
    distribution: &str,
    user: &str,
    native_ids: &[String],
    exempt_host_ids_by_native: &HashMap<String, Vec<String>>,
    executable: Option<&str>,
    require_exempt_hit: bool,
    background_readonly: bool,
) -> Option<std::collections::BTreeMap<String, Option<String>>> {
    if !cfg!(windows)
        || native_ids.is_empty()
        || native_ids.len() > 128
        || native_ids.iter().any(|id| !valid_native_id(id))
        || !crate::preferences::valid_distribution_name(distribution)
        || user.is_empty()
        || user.contains('\0')
    {
        return None;
    }
    // 用户要求列表显示占用；每批最多 128 个、各不超过 128 字符的 ID，避免超过 Windows 命令行长度，并只扫描一次 /proc。
    // 使用 LOCK_SH（共享锁）探测 presence/<id>.lock：与外部排他锁互斥，并发只读探测之间互不撞锁；不创建锁、不读取正文或凭据，失败保持未知。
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
    const MAX_OCCUPANCY_STDOUT_BYTES: usize = 256 * 1024;
    const MAX_OCCUPANCY_STDERR_BYTES: usize = 4 * 1024;
    let req = crate::wsl_worker::PooledScriptRequest {
        distribution,
        user,
        cd: None,
        login_shell: false,
        script: &WSL_OCCUPANCY_SCRIPT,
        script_args: &[],
        stdin_bytes: &stdin_json,
        timeout: std::time::Duration::from_secs(4),
        max_stdout_bytes: MAX_OCCUPANCY_STDOUT_BYTES,
        max_stderr_bytes: MAX_OCCUPANCY_STDERR_BYTES,
        logger: None,
    };
    let output = if background_readonly {
        crate::wsl_worker::run_background_readonly_script(&req).await
    } else {
        crate::wsl_worker::run_pooled_script_with_policy(
            &req,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
    }
    .ok()?;
    if !output.status.success() {
        super::super::wsl_lifecycle::classify_and_record_wsl_output(
            distribution,
            output.status,
            &output.stdout,
            &output.stderr,
            false,
            |text| (!text.is_empty()).then(|| text.to_owned()),
        );
        return None;
    }
    super::super::wsl_lifecycle::record_wsl_success(distribution);
    serde_json::from_slice(&output.stdout).ok()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    #[test]
    fn probe_windows_db_handle_unlocked_respects_strict_and_lenient_modes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let free_file = dir.path().join("free.db");
        std::fs::write(&free_file, b"ok").expect("write free.db");
        let missing_file = dir.path().join("missing.db");
        let locked_file = dir.path().join("locked.db");
        std::fs::write(&locked_file, b"busy").expect("write locked.db");
        let _holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&locked_file)
            .expect("hold exclusive db handle");

        #[derive(Clone, Copy)]
        enum Expected {
            Free,
            Busy32,
            StrictErr,
        }

        let cases: &[(&Path, bool, Expected)] = &[
            (&free_file, false, Expected::Free),
            (&free_file, true, Expected::Free),
            (&missing_file, false, Expected::Free),
            (&missing_file, true, Expected::Free),
            (&locked_file, false, Expected::Busy32),
            (&locked_file, true, Expected::Busy32),
            (dir.path(), false, Expected::Free),
            (dir.path(), true, Expected::StrictErr),
        ];
        for (path, strict, expected) in cases {
            let res = probe_windows_db_handle_unlocked(path, *strict);
            match expected {
                Expected::Free => assert_eq!(res.unwrap(), None, "strict={strict}"),
                Expected::Busy32 => {
                    let hit = res.unwrap().expect("expected sharing violation hit");
                    assert_eq!(hit.kind, LocalOccupancyKind::DbHandle);
                    assert_eq!(hit.os_error, Some(32));
                }
                Expected::StrictErr => {
                    let err = res.unwrap_err();
                    assert!(
                        err.starts_with("无法打开原生对话库核验句柄占用："),
                        "unexpected err: {err}"
                    );
                }
            }
        }
    }
}
