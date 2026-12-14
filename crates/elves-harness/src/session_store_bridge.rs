//! `elves-harness` 与独立叶级会话存储 crate `elves-session-store` 的异步桥接层（Phase 3 接线）。
//!
//! 架构边界约束：
//! - 独立同级 WAL 数据库 `<data_dir>/session-store.db`：绝不触碰 `crates/elves-harness/src/storage.rs`
//!   管理的 `harness.db`（严格锁定 `user_version` 与表清单），既 100% 保留既有升级兼容，
//!   又彻底消除高频轮次/大输出 Blob 写入与设置/鉴权/优先事项表的锁竞争；
//! - 读写分离与零异步持锁：磁盘 WAL 模式采用「单写连接 + 独立只读连接」，全部同步 SQLite 与
//!   gzip 编解码均在 `tokio::task::spawn_blocking` 内执行并立即释放 `std::sync::Mutex`，
//!   严禁跨 `.await` 持锁，绝不阻塞 Tokio async worker。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use crate::api_error::ApiError;
use crate::turn_cache::SharedTurnVec;
use anyhow::Context;
#[cfg(test)]
use elves_session_store::IncrementalSyncReport;
use elves_session_store::{IncrementalTurnPatch, SessionStore, is_metrics_retired_turn};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::{Value, json};
use tokio::sync::Notify;

pub(crate) use elves_session_store::{
    DEFAULT_DEFER_OUTPUT_BYTES, HistoryPageSnapshot, SessionMeta, StoredTurn, TurnIndexEntry,
    TurnIndexEntry as UserTurnIndexEntry, TurnWindow, build_user_index_from_turns,
    defer_turn_outputs_for_view, find_deferred_output_in_turns, query_turns_around_from_turns,
};

/// 经新鲜度与惰性导入核对后的统一只读数据源判定（ARCH-R01 / ARCH-R02 阶段 A 共用）。
pub(crate) enum FreshReadSource {
    /// SQLite 已追平至最新内容代次（或刚完成冷会话按需惰性导入），可直接读取。
    Sqlite,
    /// 后台镜像尚在途中但会话已加载于内存，直接从内存主数据构建同口径 `deferOutput` 视图。
    Memory(LoadedSessionMemorySnapshot),
    /// 会话已标记删除并确认从库中清除。
    Deleted,
    /// 会话未加载于内存且等待 2 秒后在途镜像仍未追平。
    Syncing,
}

/// `read_history_from_session_store` 经新鲜度核对与参数校验后的统一历史读结果。
pub(crate) enum HistoryStoreReadResult {
    /// 后台镜像尚在途中且会话在内存中：调用方直接使用内存快照构造 `deferOutput` 视图。
    Memory(LoadedSessionMemorySnapshot),
    /// `payload["turnId"]` 非空时的单轮次 SQLite 查询结果。
    TurnItem {
        turn_id: String,
        stored: StoredTurn,
        total_turns: i64,
    },
    /// 常规历史分页 SQLite 查询结果（已校验游标未越界）。
    Page(HistoryPageSnapshot),
}

/// 面向后端镜像写入与惰性导入的会话元数据入参类型别名。
pub(crate) type SessionMetaInput = SessionMeta;

/// 独立同级规范化会话存储 SQLite WAL 文件名（与 `harness.db` 同目录共存）。
pub(crate) const SESSION_STORE_DB_FILE: &str = "session-store.db";

/// ARCH-R01：未加载会话的镜像落后且等待 2 秒后仍未追平时返回的固定错误码，供前端按现有重试提示处理。
pub(crate) const SESSION_STORE_SYNCING_ERROR_CODE: &str = "sessionStoreSyncing";

/// 单会话待镜像至 `session-store.db` 的脏轮次变更记录（ARCH-R01：只同步变化轮次，避免整会话重导）。
#[derive(Clone, Debug, Default)]
pub(crate) struct TurnDirtyLog {
    /// 已明确追踪到发生变化的原始 `turns` 数组下标集合。
    pub(crate) indices: BTreeSet<usize>,
    /// 经裸 `DerefMut` / `iter_mut` 修改时在 COW 前 O(1) 捕获的旧切片基线；
    /// 供后台单写者无序列化逐轮 `Arc::ptr_eq` / `PartialEq` 筛出实际变化的下标后立即释放。
    pub(crate) diff_baseline: Option<SharedTurnVec>,
    /// 若发生过替换/清空/截断/弹出导致轮数可能缩短，置为 true。
    pub(crate) maybe_truncated: bool,
    /// 若需要强制执行一次完整轮次对账（例如新建会话或无法增量推导时），置为 true。
    pub(crate) force_full: bool,
}

impl TurnDirtyLog {
    pub(crate) fn is_empty(&self) -> bool {
        self.indices.is_empty()
            && self.diff_baseline.is_none()
            && !self.maybe_truncated
            && !self.force_full
    }

    pub(crate) fn mark_index(&mut self, index: usize) {
        if !self.force_full {
            self.indices.insert(index);
        }
    }

    pub(crate) fn mark_truncated(&mut self) {
        self.maybe_truncated = true;
    }

    pub(crate) fn mark_full(&mut self) {
        self.force_full = true;
        self.indices.clear();
        self.diff_baseline = None;
        self.maybe_truncated = true;
    }

    pub(crate) fn capture_diff_baseline(&mut self, current_items: &SharedTurnVec) {
        if !self.force_full && self.diff_baseline.is_none() {
            self.diff_baseline = Some(Arc::clone(current_items));
        }
        self.maybe_truncated = true;
    }

    /// 将一个更早尚未落盘的脏记录前置合入当前较新任务：优先保留更早的 `diff_baseline`。
    pub(crate) fn prepend_older(&mut self, mut older: TurnDirtyLog) {
        if self.force_full || older.force_full {
            self.mark_full();
            return;
        }
        older.indices.extend(std::mem::take(&mut self.indices));
        self.indices = older.indices;
        self.maybe_truncated |= older.maybe_truncated;
        if older.diff_baseline.is_some() {
            self.diff_baseline = older.diff_baseline;
        }
    }
}

/// 后端内存中已加载会话的只读主数据快照（仅持按轮次共享 `SharedTurnVec`，零深拷贝、绝不唤醒冷会话读盘）。
pub(crate) struct LoadedSessionMemorySnapshot {
    pub(crate) backend: &'static str,
    pub(crate) native_id: String,
    pub(crate) updated_at_ms: i64,
    pub(crate) turns: SharedTurnVec,
    /// 内存中是否存在尚未进入镜像队列的改动（例如 Claude `change_lazy` 延迟落盘窗口）。
    pub(crate) has_unmirrored_turns: bool,
}

/// 增量镜像/直写提交入参（仅持按轮次共享 `SharedTurnVec` 与脏轮次集合，零整会话序列化与零锁内拷贝）。
pub(crate) struct IncrementalMirrorInput {
    pub(crate) content_generation: u64,
    pub(crate) meta: SessionMetaInput,
    pub(crate) turns: SharedTurnVec,
    pub(crate) dirty: TurnDirtyLog,
    /// 修改前已提交的活跃轮次数（用于跨重启首次同步快速判断是否与库内对齐）。
    pub(crate) prev_active_len: Option<usize>,
    /// 修改前已提交的 `updated_at_ms`（用于跨重启首次同步快速判断是否与库内对齐）。
    pub(crate) prev_updated_at_ms: Option<i64>,
}

/// ARCH-R21（D7-A）：写前捕获的 `session-store.db` 补偿计划（纯数据快照，写前绝不提前递增代次）。
/// 仅在主写部分失败或 `harness.db` 元数据写入失败时，再现时分配严格更新的代次提交补偿回滚。
pub(crate) enum SessionStoreRollbackPlan {
    /// 回滚本次新建的会话：仅删除本次新建会话，绝不波及失败前已存在的会话与轮次。
    Delete(String),
    /// 回滚已有会话的轮次与元数据（强制全量对齐回修改前快照）。
    RestoreTurns {
        meta: SessionMetaInput,
        turns: SharedTurnVec,
    },
    /// 仅回滚已有会话的元数据（用于纯元数据更新或冷会话元信息补偿）。
    RestoreMeta(SessionMetaInput),
}

enum ReadBackend {
    /// 磁盘 WAL 库使用独立只读连接，读查询与写入连接在 SQLite WAL 下并发互不阻塞。
    Dedicated(Mutex<Connection>),
    /// 内存库无法跨独立连接共享同一 `:memory:` 实例，读查询复用主连接锁（仅单元测试使用）。
    #[cfg(test)]
    SharedWriter,
}

struct WriterState {
    store: SessionStore,
    /// 本进程内已确认 `session-store.db` 与后端内存轮次历史对齐的会话集合；
    /// 首次建库或单次写盘失败后移除，确保下次安全对账后再切回 O(k) 纯增量写盘。
    aligned_sessions: HashSet<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MirrorGenerationKind {
    /// 内容镜像写：同步递增 `latest` 与 `content`，并将 `deleted` 置为 `false`。
    Content,
    /// 级联删除：同步递增 `latest` 与 `content`，并将 `deleted` 置为 `true`（确保删除在途时只读端点不暴露旧数据）。
    Delete,
    /// 轻量元数据镜像写：仅递增 `latest`，不递增 `content` 也不改动 `deleted`（避免在飞内容镜像被紧随其后的 `UpdateMeta` 误判为过期而丢失新轮次正文）。
    Meta,
}

#[derive(Clone, Copy, Default)]
struct SessionGenerationState {
    /// 任意镜像写（增量/全量快照、元数据更新）或删除均递增的单调代次。
    latest: u64,
    /// 仅内容变更（增量/全量快照或删除）递增的内容代次：纯元数据更新不递增它，
    /// 避免在飞内容镜像被紧随其后的轻量 `UpdateMeta` 误判为过时而丢失轮次正文。
    content: u64,
    /// 本进程内最近一次已成功提交落盘到 SQLite 的内容代次（或删除落盘完成时的代次）。
    persisted_content: u64,
    /// 该会话当前预期状态是否为已删除（用于只读端点在删除镜像尚在途中时拒绝暴露旧正文）。
    deleted: bool,
}

struct BridgeInner {
    writer: Mutex<WriterState>,
    reader: ReadBackend,
    /// 启动时从 `session_meta` 读出的最大 `content_generation` 下限，
    /// 保证每个 `session_id` 独立递增的同时，跨进程重启后首次分配代次仍严格大于库内既有值。
    initial_max_generation: u64,
    /// 按 `session_id` 维护的镜像写/删单调代次水位（仅内存态）：
    /// 锁顺序严格为「单锁 `mirror_generations`」或「先 `writer` 再短暂锁 `mirror_generations`」，
    /// 绝不反向获取，杜绝死锁；用于在 SQLite 写锁内拦截滞后的旧快照与已删会话复活。
    mirror_generations: Mutex<HashMap<String, SessionGenerationState>>,
    /// 因并发同步提交乱序超车或单次写盘失败而暂存的未落盘脏轮次集（仅单锁访问，绝不嵌套其他锁），
    /// 待同一会话后续增量提交执行时自动前置吸收合并。
    deferred_dirty: Mutex<HashMap<String, TurnDirtyLog>>,
    /// 单写者每次完成内容落盘/删除后唤醒正在等待追平的只读请求（零轮询、最多等 2 秒）。
    mirror_notify: Arc<Notify>,
    /// 按 `session_id` 维护的冷会话首读惰性导入单飞（singleflight）互斥锁槽位，
    /// 最后一个等待者释放后自动回收，避免并发冷读重复反序列化几十 MB `{id}.json`。
    lazy_import_gates: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
    #[cfg(test)]
    last_incremental_reports: Mutex<HashMap<String, IncrementalSyncReport>>,
}

/// 冷会话惰性导入按 `session_id` 的单飞排他租约；释放时先释放互斥锁，再回收无引用弱槽位。
pub(crate) struct LazyImportLease {
    inner: Arc<BridgeInner>,
    session_id: String,
    permit: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for LazyImportLease {
    fn drop(&mut self) {
        drop(self.permit.take());
        let mut gates = self
            .inner
            .lazy_import_gates
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(weak) = gates.get(&self.session_id)
            && weak.strong_count() == 0
        {
            gates.remove(&self.session_id);
        }
    }
}

/// 面向 `HarnessController` 的并发安全会话存储桥接门面。
#[derive(Clone)]
pub(crate) struct SessionStoreBridge {
    inner: Arc<BridgeInner>,
}

impl SessionStoreBridge {
    /// 在指定数据目录下打开（或创建）独立 WAL 文件 `<data_dir>/session-store.db`。
    pub(crate) fn open_in_dir(data_dir: &Path) -> anyhow::Result<Self> {
        Self::open_path(data_dir.join(SESSION_STORE_DB_FILE))
    }

    /// 打开指定路径的独立 SQLite WAL 会话数据库并建立独立只读连接。
    pub(crate) fn open_path(path: impl AsRef<Path>) -> anyhow::Result<Self> {
        let path = path.as_ref().to_path_buf();
        let writer = SessionStore::open(&path)?;
        let initial_max_gen = writer.get_max_content_generation()?;
        let reader_conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .with_context(|| format!("打开会话存储只读 SQLite 连接失败：{}", path.display()))?;
        reader_conn
            .execute_batch(
                "PRAGMA busy_timeout = 5000;
                 PRAGMA query_only = ON;",
            )
            .with_context(|| format!("配置会话存储只读连接 PRAGMA 失败：{}", path.display()))?;
        Ok(Self {
            inner: Arc::new(BridgeInner {
                writer: Mutex::new(WriterState {
                    store: writer,
                    aligned_sessions: HashSet::new(),
                }),
                reader: ReadBackend::Dedicated(Mutex::new(reader_conn)),
                initial_max_generation: initial_max_gen,
                mirror_generations: Mutex::new(HashMap::new()),
                deferred_dirty: Mutex::new(HashMap::new()),
                mirror_notify: Arc::new(Notify::new()),
                lazy_import_gates: Mutex::new(HashMap::new()),
                #[cfg(test)]
                last_incremental_reports: Mutex::new(HashMap::new()),
            }),
        })
    }

    /// 创建内存 SQLite 会话存储桥接（仅隔离单元测试使用）。
    #[cfg(test)]
    pub(crate) fn new_in_memory() -> anyhow::Result<Self> {
        let writer = SessionStore::open_in_memory()?;
        Ok(Self {
            inner: Arc::new(BridgeInner {
                writer: Mutex::new(WriterState {
                    store: writer,
                    aligned_sessions: HashSet::new(),
                }),
                reader: ReadBackend::SharedWriter,
                initial_max_generation: 0,
                mirror_generations: Mutex::new(HashMap::new()),
                deferred_dirty: Mutex::new(HashMap::new()),
                mirror_notify: Arc::new(Notify::new()),
                lazy_import_gates: Mutex::new(HashMap::new()),
                #[cfg(test)]
                last_incremental_reports: Mutex::new(HashMap::new()),
            }),
        })
    }

    fn with_reader_blocking<T, F>(&self, op: F) -> anyhow::Result<T>
    where
        F: FnOnce(&Connection) -> anyhow::Result<T>,
    {
        match &self.inner.reader {
            ReadBackend::Dedicated(reader) => {
                let conn = reader
                    .lock()
                    .map_err(|_| anyhow::anyhow!("会话存储只读连接互斥锁已损坏"))?;
                op(&conn)
            }
            #[cfg(test)]
            ReadBackend::SharedWriter => {
                let guard = self
                    .inner
                    .writer
                    .lock()
                    .map_err(|_| anyhow::anyhow!("会话存储互斥锁已损坏"))?;
                op(guard.store.connection())
            }
        }
    }

    async fn with_reader<T, F>(&self, op: F) -> anyhow::Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> anyhow::Result<T> + Send + 'static,
    {
        let bridge = self.clone();
        tokio::task::spawn_blocking(move || bridge.with_reader_blocking(op))
            .await
            .map_err(|err| anyhow::anyhow!("会话存储读阻塞任务异常结束：{err}"))?
    }

    /// 读取指定会话的元数据（用于后端类型识别与增量水位查询）。
    pub(crate) async fn get_session_meta(
        &self,
        session_id: String,
    ) -> anyhow::Result<Option<SessionMeta>> {
        self.with_reader(move |conn| elves_session_store::get_session_meta(conn, &session_id))
            .await
    }

    /// 毫秒级查询会话全量轻用户消息目录（仅查 `session_turn_index`，不触碰正文与大输出 Blob）。
    pub(crate) async fn list_user_index(
        &self,
        session_id: String,
    ) -> anyhow::Result<Vec<UserTurnIndexEntry>> {
        self.with_reader(move |conn| elves_session_store::list_user_index(conn, &session_id))
            .await
    }

    /// 按 `anchor_turn_seq` 双向窗口查询轻量轮次列表（不加载大输出 Blob）。
    pub(crate) async fn query_turns_around(
        &self,
        session_id: String,
        anchor_turn_seq: i64,
        before: usize,
        after: usize,
    ) -> anyhow::Result<TurnWindow> {
        self.with_reader(move |conn| {
            elves_session_store::query_turns_around(
                conn,
                &session_id,
                anchor_turn_seq,
                before,
                after,
            )
        })
        .await
    }

    /// 按 `turn_id` 双向窗口查询轻量轮次列表（目标 `turn_id` 不存在时返回 `Ok(None)`）。
    pub(crate) async fn query_turns_around_id(
        &self,
        session_id: String,
        turn_id: String,
        before: usize,
        after: usize,
    ) -> anyhow::Result<Option<TurnWindow>> {
        self.with_reader(move |conn| {
            elves_session_store::query_turns_around_id(conn, &session_id, &turn_id, before, after)
        })
        .await
    }

    /// ARCH-R02 阶段 A：在单次 WAL 只读快照中查询 `/api/read/history` 所需的一页轻量轮次、
    /// 全量 `turnIds` 轻索引与可选最新 `plan`（供 Claude `sessionPlan`），零整会话正文加载。
    pub(crate) async fn query_history_page(
        &self,
        session_id: String,
        cursor: Option<usize>,
        page_limit: usize,
        include_latest_plan: bool,
    ) -> anyhow::Result<HistoryPageSnapshot> {
        self.with_reader(move |conn| {
            elves_session_store::query_history_page(
                conn,
                &session_id,
                cursor,
                page_limit,
                include_latest_plan,
            )
        })
        .await
    }

    /// ARCH-R02 阶段 A：统一解析会话的新鲜只读数据源（优先 SQLite；冷会话单飞惰性导入且绝不唤醒内存；
    /// 镜像落后时按「内存主数据 → 等待在途镜像最多 2 秒 → Syncing」顺序防陈旧数据）。
    pub(crate) async fn resolve_fresh_read_source<F, Fut>(
        &self,
        session_id: &str,
        memory_snapshot: Option<LoadedSessionMemorySnapshot>,
        export_legacy: F,
    ) -> anyhow::Result<FreshReadSource>
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = Option<(SessionMetaInput, Value)>>,
    {
        let expected_gen = self.expected_content_generation(session_id);
        let expected_deleted = self.is_expected_deleted(session_id);
        let has_unmirrored_turns = memory_snapshot
            .as_ref()
            .is_some_and(|mem| mem.has_unmirrored_turns);

        if expected_gen == 0 && !expected_deleted && !has_unmirrored_turns {
            if self
                .get_session_meta(session_id.to_owned())
                .await?
                .is_none()
            {
                let _lease = self.acquire_lazy_import_lease(session_id).await;
                if self
                    .get_session_meta(session_id.to_owned())
                    .await?
                    .is_none()
                {
                    for attempt in 0..2 {
                        let seen_gen = self.current_mirror_generation(session_id);
                        let Some((meta, legacy_payload)) = export_legacy().await else {
                            break;
                        };
                        let imported = self
                            .lazy_import_if_missing(seen_gen, meta, legacy_payload)
                            .await?;
                        if imported
                            || attempt > 0
                            || self
                                .get_session_meta(session_id.to_owned())
                                .await?
                                .is_some()
                        {
                            break;
                        }
                    }
                }
            }
            return Ok(FreshReadSource::Sqlite);
        }

        let db_meta = self.get_session_meta(session_id.to_owned()).await?;
        let sync_timeout = Duration::from_secs(2);
        if expected_deleted {
            if db_meta.is_none() {
                return Ok(FreshReadSource::Deleted);
            }
            if self
                .wait_for_content_generation(session_id, expected_gen, sync_timeout)
                .await
                && self
                    .get_session_meta(session_id.to_owned())
                    .await?
                    .is_none()
            {
                return Ok(FreshReadSource::Deleted);
            }
            return Ok(FreshReadSource::Syncing);
        }

        let db_fresh = !has_unmirrored_turns
            && db_meta
                .as_ref()
                .is_some_and(|meta| meta.content_generation >= expected_gen);
        if db_fresh {
            return Ok(FreshReadSource::Sqlite);
        }
        if let Some(mem) = memory_snapshot {
            return Ok(FreshReadSource::Memory(mem));
        }
        if self
            .wait_for_content_generation(session_id, expected_gen, sync_timeout)
            .await
        {
            let recheck = self.get_session_meta(session_id.to_owned()).await?;
            if self.is_expected_deleted(session_id) && recheck.is_none() {
                return Ok(FreshReadSource::Deleted);
            }
            if recheck
                .as_ref()
                .is_some_and(|meta| meta.content_generation >= expected_gen)
            {
                return Ok(FreshReadSource::Sqlite);
            }
        }
        Ok(FreshReadSource::Syncing)
    }

    /// 统计指定会话在 `session_turns` 中的轮次总数（供 `turnId` 未命中时返回准确 `totalTurns`）。
    pub(crate) async fn count_turns(&self, session_id: String) -> anyhow::Result<i64> {
        self.with_reader(move |conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM session_turns WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .with_context(|| format!("统计会话轮次数量失败：{session_id}"))
        })
        .await
    }

    /// 按主键 `(session_id, blob_id)` 单条按需解压补水大输出原文。
    pub(crate) async fn hydrate_output(
        &self,
        session_id: String,
        blob_id: String,
    ) -> anyhow::Result<Option<String>> {
        self.with_reader(move |conn| {
            elves_session_store::hydrate_output(conn, &session_id, &blob_id)
        })
        .await
    }

    /// 轻量同步查询会话在 SQLite `session_meta` 中的轮次数（零正文读取）：
    /// `Some(n)` 表示该会话已入库且当前有 `n` 轮；`None` 表示尚未入库（供阶段 C 兼容逻辑按需回退检查旧侧文件）。
    pub(crate) fn session_turn_count_blocking(&self, session_id: &str) -> Option<i64> {
        let meta = match &self.inner.reader {
            ReadBackend::Dedicated(reader) => {
                let conn = reader.lock().ok()?;
                elves_session_store::get_session_meta(&conn, session_id).ok()?
            }
            #[cfg(test)]
            ReadBackend::SharedWriter => {
                let guard = self.inner.writer.lock().ok()?;
                guard.store.get_session_meta(session_id).ok()?
            }
        };
        meta.map(|m| m.turn_count)
    }

    /// ARCH-R02 复核补充：启动期一次性只读查询指定后端全部已提交会话的元信息及最新 1 条轮次快照，
    /// 用于恢复“正文已提交 `session-store.db`、元数据尚未写入 `harness.db`”之间进程退出造成的不一致，
    /// 不触发全量正文或 Blob 读取，亦不在后台定时轮询。
    pub(crate) fn list_backend_recovery_snapshots_blocking(
        &self,
        backend: &str,
    ) -> anyhow::Result<Vec<elves_session_store::SessionRecoverySnapshot>> {
        self.with_reader_blocking(|conn| {
            elves_session_store::list_backend_session_recovery_snapshots(conn, backend)
        })
    }

    /// ARCH-R02 复核补充：启动期中断收尾一次性同步提交。
    /// 当进程在崩溃前向 `session-store.db` 提交了 `inProgress` 轮次（或被动未完结项），
    /// 启动恢复将其归一化为 `interrupted` 后立即同步落盘至 `session-store.db`，
    /// 使重启后的只读接口（`/api/read/history`、`turnsAround`、`turnIndex`）与元数据保持一致。
    pub(crate) fn commit_startup_normalized_turns_blocking(
        &self,
        meta: SessionMetaInput,
        turns: &SharedTurnVec,
    ) -> anyhow::Result<()> {
        let session_id = meta.session_id.clone();
        let generation =
            self.next_mirror_generation_for(&session_id, MirrorGenerationKind::Content);
        let meta_with_gen = meta.with_content_generation(generation);
        let patch = build_full_incremental_patch(turns);
        {
            let mut writer_state = self
                .inner
                .writer
                .lock()
                .map_err(|_| anyhow::anyhow!("会话存储写连接互斥锁已损坏"))?;
            writer_state
                .store
                .sync_turns_incremental(&meta_with_gen, &patch)?;
            writer_state.aligned_sessions.insert(session_id.clone());
        }
        self.mark_content_persisted(&session_id, generation, false);
        Ok(())
    }

    /// ARCH-R02 阶段 B：同步从独立只读连接加载并补水单个会话的全部轮次原文（供 `TurnSlot` 写前按需重加载）；
    /// 若 `session_meta` 尚无该会话记录则返回 `Ok(None)`，允许调用方惰性回退读旧 `{id}.json`。
    pub(crate) fn load_session_turns_hydrated_blocking(
        &self,
        session_id: &str,
    ) -> anyhow::Result<Option<Vec<Value>>> {
        self.with_reader_blocking(|conn| {
            elves_session_store::load_session_turns_hydrated(conn, session_id)
        })
    }

    /// ARCH-R21（D7-A）：写前按 SQLite 当前已落盘状态捕获补偿回滚计划（零代次递增、绝不误删既有会话）。
    /// 当无法从只读连接确认写前状态时返回 `None`，宁可跳过也不盲目删除已有会话。
    pub(crate) fn capture_sqlite_rollback_plan_blocking(
        &self,
        session_id: &str,
        meta_only: bool,
    ) -> Option<SessionStoreRollbackPlan> {
        let capture_on = |conn: &Connection| -> Option<SessionStoreRollbackPlan> {
            let existing_meta = elves_session_store::get_session_meta(conn, session_id).ok()?;
            let Some(meta) = existing_meta else {
                return Some(SessionStoreRollbackPlan::Delete(session_id.to_owned()));
            };
            if meta_only {
                return Some(SessionStoreRollbackPlan::RestoreMeta(meta));
            }
            match elves_session_store::load_session_turns_hydrated(conn, session_id).ok()? {
                Some(turns) => Some(SessionStoreRollbackPlan::RestoreTurns {
                    meta,
                    turns: crate::turn_cache::wrap_turns(turns),
                }),
                None => Some(SessionStoreRollbackPlan::RestoreMeta(meta)),
            }
        };
        match &self.inner.reader {
            ReadBackend::Dedicated(reader) => {
                let conn = reader.lock().ok()?;
                capture_on(&conn)
            }
            #[cfg(test)]
            ReadBackend::SharedWriter => {
                let guard = self.inner.writer.lock().ok()?;
                capture_on(guard.store.connection())
            }
        }
    }

    /// 为指定会话获取冷读惰性导入单飞（singleflight）租约，串行化同一 `session_id` 的并发首次导入。
    pub(crate) async fn acquire_lazy_import_lease(&self, session_id: &str) -> LazyImportLease {
        let gate = {
            let mut gates = self
                .inner
                .lazy_import_gates
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = gates.get(session_id).and_then(Weak::upgrade) {
                existing
            } else {
                if gates.len() >= 128 {
                    gates.retain(|_, weak| weak.strong_count() > 0);
                }
                let created = Arc::new(tokio::sync::Mutex::new(()));
                gates.insert(session_id.to_owned(), Arc::downgrade(&created));
                created
            }
        };
        let permit = gate.lock_owned().await;
        LazyImportLease {
            inner: Arc::clone(&self.inner),
            session_id: session_id.to_owned(),
            permit: Some(permit),
        }
    }

    fn advance_session_generation(&self, state: &mut SessionGenerationState) -> u64 {
        let base = state.latest.max(self.inner.initial_max_generation);
        let next = base.saturating_add(1);
        state.latest = next;
        next
    }

    /// 为指定会话分配单调递增的镜像代次（按 `session_id` 独立隔离且跨重启不回退，纯内存 O(1)）。
    ///
    /// 【SQLite 同步镜像/主写（旧 `{id}.json` 只读惰性导入用户要求计划退役版本：v0.1.5；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    pub(crate) fn next_mirror_generation_for(
        &self,
        session_id: &str,
        kind: MirrorGenerationKind,
    ) -> u64 {
        let mut guard = self
            .inner
            .mirror_generations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let state = guard.entry(session_id.to_owned()).or_default();
        let next = self.advance_session_generation(state);
        match kind {
            MirrorGenerationKind::Content => {
                state.content = next;
                state.deleted = false;
            }
            MirrorGenerationKind::Delete => {
                state.content = next;
                state.deleted = true;
            }
            MirrorGenerationKind::Meta => {}
        }
        next
    }

    /// 读取指定会话当前的镜像代次水位（未发生过实时镜像写入/删除时返回 `0`，纯只读不递增）。
    pub(crate) fn current_mirror_generation(&self, session_id: &str) -> u64 {
        let guard = self
            .inner
            .mirror_generations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.get(session_id).map(|s| s.latest).unwrap_or(0)
    }

    /// 读取所属后端当前预期的内容代次（`0` 表示本进程尚未修改过该会话的内容）。
    pub(crate) fn expected_content_generation(&self, session_id: &str) -> u64 {
        self.current_content_generation(session_id)
    }

    /// 检查所属后端当前是否已将该会话标记为删除态。
    pub(crate) fn is_expected_deleted(&self, session_id: &str) -> bool {
        let guard = self
            .inner
            .mirror_generations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.get(session_id).is_some_and(|s| s.deleted)
    }

    fn current_content_generation(&self, session_id: &str) -> u64 {
        let guard = self
            .inner
            .mirror_generations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.get(session_id).map(|s| s.content).unwrap_or(0)
    }

    fn is_content_generation_persisted(&self, session_id: &str, min_generation: u64) -> bool {
        if min_generation == 0 {
            return true;
        }
        let guard = self
            .inner
            .mirror_generations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .get(session_id)
            .is_some_and(|s| s.persisted_content >= min_generation)
    }

    /// 推进指定会话的 `persisted_content` 水位并唤醒等待中的只读请求。
    /// ARCH-R39 S1-1：当 `advance_content_watermark == true`（热会话在 `commit_update_meta_sync`
    /// 单写锁内发现库内尚无该会话行并顺带完成完整轮次补入库）时，同步提升 `content` 至少至本次
    /// `generation`，确保后续只读与增量代次水位一致。
    fn mark_content_persisted(
        &self,
        session_id: &str,
        generation: u64,
        advance_content_watermark: bool,
    ) {
        {
            let mut guard = self
                .inner
                .mirror_generations
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let state = guard.entry(session_id.to_owned()).or_default();
            if advance_content_watermark {
                state.content = state.content.max(generation);
            }
            state.persisted_content = state.persisted_content.max(generation);
        }
        self.inner.mirror_notify.notify_waiters();
    }

    /// 等待指定会话的在途镜像追平到 `min_content_generation`（最长等待 `timeout`，默认 2 秒，零轮询）。
    /// 返回 `true` 表示已在超时前追平，`false` 表示超时后镜像仍然落后。
    pub(crate) async fn wait_for_content_generation(
        &self,
        session_id: &str,
        min_content_generation: u64,
        timeout: Duration,
    ) -> bool {
        if self.is_content_generation_persisted(session_id, min_content_generation) {
            return true;
        }
        if timeout.is_zero() {
            return false;
        }
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.inner.mirror_notify.notified();
            tokio::pin!(notified);
            // 先挂入等待队列再复查状态，彻底消除 check-then-wait 丢唤醒竞态。
            notified.as_mut().enable();
            if self.is_content_generation_persisted(session_id, min_content_generation) {
                return true;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return self.is_content_generation_persisted(session_id, min_content_generation);
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn test_last_incremental_report(
        &self,
        session_id: &str,
    ) -> Option<IncrementalSyncReport> {
        self.inner
            .last_incremental_reports
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .cloned()
    }

    /// 【向后兼容惰性导入（用户要求计划退役版本：v0.1.5 移除旧 `{id}.json` 兼容读；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 供首次访问只读端点的老会话执行幂等按需导入：在 SQLite 写锁内同时核对
    /// 1）导出期间未发生更新的实时保存、元数据变更或删除（`current_generation == expected_generation`），
    /// 2）库内仍不存在该会话元数据（`get_session_meta == None`），
    /// 任一条件不满足则直接跳过返回 `Ok(false)`，既不作废在途镜像也不复活已删除会话。
    pub(crate) async fn lazy_import_if_missing(
        &self,
        expected_generation: u64,
        meta: SessionMetaInput,
        legacy_payload: Value,
    ) -> anyhow::Result<bool> {
        let inner = Arc::clone(&self.inner);
        tokio::task::spawn_blocking(move || {
            let writer_state = inner
                .writer
                .lock()
                .map_err(|_| anyhow::anyhow!("会话存储写连接互斥锁已损坏"))?;
            let unchanged = {
                let gens = inner
                    .mirror_generations
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                gens.get(&meta.session_id).map(|s| s.latest).unwrap_or(0) == expected_generation
            };
            if !unchanged
                || writer_state
                    .store
                    .get_session_meta(&meta.session_id)?
                    .is_some()
            {
                return Ok(false);
            }
            writer_state
                .store
                .import_legacy_session_json(&meta, &legacy_payload)?;
            Ok(true)
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储惰性导入阻塞任务异常结束：{err}"))?
    }

    /// ARCH-R02 阶段 B 主写路径：经单一写入者同步原子提交脏轮次至 SQLite WAL。
    /// - 仅对本次脏轮次（及并发超车暂存的历史未落盘脏轮次）执行输出拆离、压缩（复用既有 `blob_id`）与写库；
    /// - 首次建库、强制全量或跨重启检测到库内与前快照存在偏差时自动执行一次安全对账，随后回到纯增量路径；
    /// - 成功后推进 `session_meta.content_generation` 与内存 `persisted_content` 并唤醒等待中的只读端点；
    /// - 失败立即返回错误并保留脏记录供后续重试，确保写入提交后重启与只读立即可见。
    pub(crate) async fn commit_incremental_sync(
        &self,
        input: IncrementalMirrorInput,
    ) -> anyhow::Result<bool> {
        let bridge = self.clone();
        tokio::task::spawn_blocking(move || {
            let session_id = input.meta.session_id.clone();
            let generation = input.content_generation;
            let mut dirty = input.dirty;
            if let Some(deferred) = bridge.take_deferred_dirty(&session_id) {
                dirty.prepend_older(deferred);
            }
            if bridge.current_content_generation(&session_id) != generation {
                bridge.stash_deferred_dirty(&session_id, dirty);
                return Ok(false);
            }

            let mut writer_state = bridge
                .inner
                .writer
                .lock()
                .map_err(|_| anyhow::anyhow!("会话存储写连接互斥锁已损坏"))?;
            let is_latest = {
                let gens = bridge
                    .inner
                    .mirror_generations
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                gens.get(&session_id).map(|s| s.content) == Some(generation)
            };
            if !is_latest {
                drop(writer_state);
                bridge.stash_deferred_dirty(&session_id, dirty);
                return Ok(false);
            }

            let existing_meta = writer_state.store.get_session_meta(&session_id)?;
            let is_aligned = match &existing_meta {
                None => false,
                Some(_) if dirty.force_full => false,
                Some(_) if writer_state.aligned_sessions.contains(&session_id) => true,
                Some(db_meta) => {
                    let count_matches = input
                        .prev_active_len
                        .and_then(|len| i64::try_from(len).ok())
                        .is_some_and(|len| db_meta.turn_count == len);
                    let mtime_aligned = input
                        .prev_updated_at_ms
                        .is_some_and(|prev_ts| db_meta.updated_at_ms >= prev_ts);
                    count_matches && mtime_aligned
                }
            };

            let meta_with_gen = input.meta.with_content_generation(generation);
            let outcome = if !is_aligned {
                // 首次建库或跨重启对账：复用增量同步接口将全部活跃轮次写入，已存在 blob_id 仍跳过压缩与写库。
                let patch = build_full_incremental_patch(&input.turns);
                writer_state
                    .store
                    .sync_turns_incremental(&meta_with_gen, &patch)
            } else {
                let patch = build_dirty_incremental_patch(&input.turns, &dirty);
                writer_state
                    .store
                    .sync_turns_incremental(&meta_with_gen, &patch)
            };

            match outcome {
                Ok(report) => {
                    writer_state.aligned_sessions.insert(session_id.clone());
                    drop(writer_state);
                    #[cfg(test)]
                    {
                        bridge
                            .inner
                            .last_incremental_reports
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(session_id.clone(), report);
                    }
                    #[cfg(not(test))]
                    let _ = report;
                    bridge.mark_content_persisted(&session_id, generation, false);
                    Ok(true)
                }
                Err(err) => {
                    writer_state.aligned_sessions.remove(&session_id);
                    drop(writer_state);
                    // 失败时把本次未落盘脏记录放回暂存，避免下一次保存仅写新轮次而遗漏失败轮次。
                    bridge.stash_deferred_dirty(&session_id, dirty);
                    Err(err)
                }
            }
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储增量同步提交阻塞任务异常结束：{err}"))?
    }

    /// ARCH-R02 阶段 B 主写路径：经单一写入者同步原子级联删除 4 张会话表记录，
    /// 确保删除之后到达的滞后旧保存任务无法复活已删除会话。
    pub(crate) async fn commit_delete_session_sync(
        &self,
        generation: u64,
        session_id: &str,
    ) -> anyhow::Result<bool> {
        {
            let mut guard = self
                .inner
                .mirror_generations
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(state) = guard.get_mut(session_id)
                && state.content == generation
            {
                state.deleted = true;
            }
        }
        self.clear_deferred_dirty(session_id);

        let bridge = self.clone();
        let session_id = session_id.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut writer_state = bridge
                .inner
                .writer
                .lock()
                .map_err(|_| anyhow::anyhow!("会话存储写连接互斥锁已损坏"))?;
            let is_latest = {
                let gens = bridge
                    .inner
                    .mirror_generations
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                gens.get(&session_id).map(|s| s.content) == Some(generation)
            };
            if !is_latest {
                return Ok(false);
            }
            writer_state.store.delete_session(&session_id)?;
            writer_state.aligned_sessions.remove(&session_id);
            drop(writer_state);
            bridge.clear_deferred_dirty(&session_id);
            bridge.mark_content_persisted(&session_id, generation, false);
            Ok(true)
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储删除同步提交阻塞任务异常结束：{err}"))?
    }

    /// ARCH-R02 阶段 B / ARCH-R39 S1-1 主写路径：经单一写入者同步原子更新既有会话 `session_meta`
    /// （保留既有 `turn_count` 与 `legacy_source_mtime_ms`，绝不为未导入冷会话插入空壳行）。
    /// 当热会话携带零拷贝 `fallback_turns` 且库内尚无该会话行（`update_existing_session_meta` 返回 `Ok(false)`）时，
    /// 在同一 `writer_state` 写锁内顺带完成完整轮次补入库并推进 `content`/`persisted_content` 水位；
    /// 真实 SQLite 错误一律经 `?` 直接向上传播以触发 D7 补偿回滚，绝不吞错退化。
    pub(crate) async fn commit_update_meta_sync(
        &self,
        generation: u64,
        meta: SessionMetaInput,
        fallback_turns: Option<SharedTurnVec>,
    ) -> anyhow::Result<bool> {
        let bridge = self.clone();
        tokio::task::spawn_blocking(move || {
            if bridge.current_mirror_generation(&meta.session_id) != generation {
                return Ok(false);
            }
            let mut writer_state = bridge
                .inner
                .writer
                .lock()
                .map_err(|_| anyhow::anyhow!("会话存储写连接互斥锁已损坏"))?;
            let (is_latest, is_deleted) = {
                let gens = bridge
                    .inner
                    .mirror_generations
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                gens.get(&meta.session_id)
                    .map(|s| (s.latest == generation, s.deleted))
                    .unwrap_or((false, false))
            };
            if !is_latest {
                return Ok(false);
            }
            if writer_state.store.update_existing_session_meta(&meta)? {
                return Ok(true);
            }
            if is_deleted {
                return Ok(false);
            }
            let Some(turns) = fallback_turns else {
                return Ok(false);
            };
            let session_id = meta.session_id.clone();
            let meta_with_gen = meta.with_content_generation(generation);
            let patch = build_full_incremental_patch(&turns);
            let _ = writer_state
                .store
                .sync_turns_incremental(&meta_with_gen, &patch)?;
            writer_state.aligned_sessions.insert(session_id.clone());
            drop(writer_state);
            bridge.mark_content_persisted(&session_id, generation, true);
            Ok(true)
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储元数据同步提交阻塞任务异常结束：{err}"))?
    }

    /// ARCH-R21（D7-A）：仅在主写失败需要补偿回滚时现时分配严格更新的代次并同步执行回滚，
    /// 避免在主写提交前递增代次导致主写被判过时跳过，也避免删除失败提前污染 `deleted` 标志。
    pub(crate) async fn commit_rollback_plans_sync(
        &self,
        plans: Vec<SessionStoreRollbackPlan>,
    ) -> anyhow::Result<()> {
        for plan in plans {
            match plan {
                SessionStoreRollbackPlan::Delete(session_id) => {
                    let generation =
                        self.next_mirror_generation_for(&session_id, MirrorGenerationKind::Delete);
                    self.commit_delete_session_sync(generation, &session_id)
                        .await?;
                }
                SessionStoreRollbackPlan::RestoreTurns { meta, turns } => {
                    let generation = self.next_mirror_generation_for(
                        &meta.session_id,
                        MirrorGenerationKind::Content,
                    );
                    let mut dirty = TurnDirtyLog::default();
                    dirty.mark_full();
                    self.commit_incremental_sync(IncrementalMirrorInput {
                        content_generation: generation,
                        meta,
                        turns,
                        dirty,
                        prev_active_len: None,
                        prev_updated_at_ms: None,
                    })
                    .await?;
                }
                SessionStoreRollbackPlan::RestoreMeta(meta) => {
                    let generation = self
                        .next_mirror_generation_for(&meta.session_id, MirrorGenerationKind::Meta);
                    self.commit_update_meta_sync(generation, meta, None).await?;
                }
            }
        }
        Ok(())
    }

    /// ARCH-R21（D7-A）：仅在 `harness.db` 元数据确认落盘删除成功后，现时分配删除代次并同步级联删除 SQLite 记录。
    pub(crate) async fn commit_post_meta_deletes_sync(
        &self,
        session_ids: Vec<String>,
    ) -> anyhow::Result<()> {
        for session_id in session_ids {
            let generation =
                self.next_mirror_generation_for(&session_id, MirrorGenerationKind::Delete);
            self.commit_delete_session_sync(generation, &session_id)
                .await?;
        }
        Ok(())
    }

    fn take_deferred_dirty(&self, session_id: &str) -> Option<TurnDirtyLog> {
        self.inner
            .deferred_dirty
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id)
    }

    fn stash_deferred_dirty(&self, session_id: &str, dirty: TurnDirtyLog) {
        if dirty.is_empty() || self.is_expected_deleted(session_id) {
            return;
        }
        let mut deferred = self
            .inner
            .deferred_dirty
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match deferred.get_mut(session_id) {
            Some(existing) => existing.prepend_older(dirty),
            None => {
                deferred.insert(session_id.to_owned(), dirty);
            }
        }
    }

    fn clear_deferred_dirty(&self, session_id: &str) {
        self.inner
            .deferred_dirty
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
    }
}

/// 统计原始轮次数组中的活跃对话轮次数量（排除 `_metricsRetired` 哨兵项）。
pub(crate) fn count_active_turns<T: std::borrow::Borrow<Value>>(raw_turns: &[T]) -> usize {
    raw_turns
        .iter()
        .filter(|turn| !is_metrics_retired_turn(turn.borrow()))
        .count()
}

/// 将完整原始轮次数组组装为 `IncrementalTurnPatch`（用于首次入库或跨重启对账，已存在 Blob 仍跳过压缩）。
fn build_full_incremental_patch<'a, T: std::borrow::Borrow<Value>>(
    raw_turns: &'a [T],
) -> IncrementalTurnPatch<'a> {
    let mut dirty_turns = Vec::with_capacity(raw_turns.len());
    let mut active_seq = 0i64;
    for raw_turn_item in raw_turns {
        let raw_turn = raw_turn_item.borrow();
        if is_metrics_retired_turn(raw_turn) {
            continue;
        }
        dirty_turns.push((active_seq, raw_turn));
        active_seq += 1;
    }
    IncrementalTurnPatch {
        total_active_turns: usize::try_from(active_seq).unwrap_or(0),
        dirty_turns,
    }
}

/// 仅提取本次脏轮次对应的 `(active_turn_seq, &Value)` 构造 O(k) `IncrementalTurnPatch`：
/// 未变化的历史轮次完全跳过拆离、压缩与写库；若存在 `diff_baseline`，优先用 O(1) `Arc::ptr_eq` 秒跳过未改轮次。
fn build_dirty_incremental_patch<'a>(
    raw_turns: &'a [Arc<Value>],
    dirty: &TurnDirtyLog,
) -> IncrementalTurnPatch<'a> {
    let mut dirty_raw_indices = dirty.indices.clone();
    if let Some(baseline) = dirty.diff_baseline.as_deref() {
        for (idx, turn) in raw_turns.iter().enumerate() {
            let unchanged = baseline
                .get(idx)
                .is_some_and(|prev| Arc::ptr_eq(prev, turn) || prev == turn);
            if !unchanged {
                dirty_raw_indices.insert(idx);
            }
        }
    }

    let mut dirty_turns = Vec::with_capacity(dirty_raw_indices.len());
    let mut active_seq = 0i64;
    let mut saw_retired_before_dirty = false;
    for (raw_idx, raw_turn_arc) in raw_turns.iter().enumerate() {
        let raw_turn = raw_turn_arc.as_ref();
        if is_metrics_retired_turn(raw_turn) {
            if dirty_raw_indices.contains(&raw_idx) {
                // 退役哨兵若插入/变动在列表中间，可能改变后续活跃轮次的 turn_seq，保守将后续活跃轮次标脏对齐。
                saw_retired_before_dirty = true;
            }
            continue;
        }
        if saw_retired_before_dirty || dirty_raw_indices.contains(&raw_idx) {
            dirty_turns.push((active_seq, raw_turn));
        }
        active_seq += 1;
    }
    IncrementalTurnPatch {
        total_active_turns: usize::try_from(active_seq).unwrap_or(0),
        dirty_turns,
    }
}

/// ARCH-R02 阶段 B / ARCH-R21 / ARCH-R25 / ARCH-R39 S1-1：Claude 与 Antigravity 共用的非删除类单会话同步提交指令。
/// `UpdateMeta` 可选携带热会话零拷贝 `fallback_turns` 快照，在 `spawn_blocking` 单写锁内依据库内是否已有记录
/// 决定仅更新元数据还是顺带补入完整轮次，彻底消除异步持有 `saved.lock().await` 期间的同步 SQLite 查询阻塞。
pub(crate) enum SessionStoreCommit {
    UpdateMeta {
        generation: u64,
        meta: SessionMetaInput,
        fallback_turns: Option<SharedTurnVec>,
    },
    Incremental(IncrementalMirrorInput),
}

impl SessionStoreCommit {
    pub(crate) fn session_id(&self) -> &str {
        match self {
            Self::UpdateMeta { meta, .. } => meta.session_id.as_str(),
            Self::Incremental(input) => input.meta.session_id.as_str(),
        }
    }

    pub(crate) fn is_meta_only(&self) -> bool {
        matches!(self, Self::UpdateMeta { .. })
    }
}

/// 供 `conversation_meta_mirror_changed` 进行零拷贝元信息比较的 8 字段元组视图。
pub(crate) type MetaMirrorKey<'a> = (
    &'a str,
    &'a str,
    &'a str,
    &'a str,
    u64,
    u64,
    &'a str,
    &'a str,
);

/// 构建 `session-store.db` 会话元数据入参（ARCH-R25 Claude/Antigravity 共用唯一实现）。
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_session_store_meta(
    id: &str,
    backend: &str,
    default_backend: &str,
    instance_id: String,
    native_id: &str,
    title: &str,
    created_at: u64,
    updated_at: u64,
) -> SessionMetaInput {
    let resolved_backend = if backend.is_empty() {
        default_backend
    } else {
        backend
    };
    SessionMetaInput::new(
        id,
        resolved_backend,
        instance_id,
        native_id,
        title,
        i64::try_from(created_at).unwrap_or(i64::MAX),
        i64::try_from(updated_at).unwrap_or(i64::MAX),
    )
}

/// 构建镜像与惰性导入载荷（ARCH-R03 D2 选项 A / ARCH-R25 Claude/Antigravity 共用唯一实现）：
/// 会话库仅存储 4 张核心会话表，因此只传递轮次数组（Token 统计继续走各后端生产真源）。
pub(crate) fn build_session_store_payload<T: serde::Serialize>(turns: T) -> Value {
    serde_json::json!({
        "turns": turns,
    })
}

/// 判断单个会话是否有任一影响 `session-store.db` 元数据的字段发生变化（零冷会话唤醒，ARCH-R25 共用）。
pub(crate) fn conversation_meta_mirror_changed(
    old: MetaMirrorKey<'_>,
    new: MetaMirrorKey<'_>,
) -> bool {
    old != new
}

/// Claude 与 Antigravity 会话结构向 `session_store_bridge` 暴露的只读与对账元数据视图（ARCH-R25 共用）。
pub(crate) trait MirrorConversation {
    fn mirror_session_meta(&self) -> SessionMetaInput;
    fn mirror_meta_key(&self) -> MetaMirrorKey<'_>;
    fn mirror_deleted(&self) -> bool;
    fn mirror_native_id(&self) -> &str;
    fn mirror_updated_at(&self) -> u64;
    fn mirror_loaded_turns(&self) -> Option<SharedTurnVec>;
    fn mirror_has_unmirrored_dirty(&self) -> bool;
    fn mirror_reconcile_meta_mut(&mut self) -> ReconcileExistingMeta<'_>;
}

macro_rules! impl_mirror_conversation {
    ($ty:ty, $default_backend:literal) => {
        impl crate::session_store_bridge::MirrorConversation for $ty {
            fn mirror_session_meta(&self) -> crate::session_store_bridge::SessionMetaInput {
                crate::session_store_bridge::build_session_store_meta(
                    &self.id,
                    &self.backend,
                    $default_backend,
                    self.config.instance_id(),
                    &self.native_id,
                    &self.title,
                    self.created_at,
                    self.updated_at,
                )
            }

            fn mirror_meta_key(&self) -> crate::session_store_bridge::MetaMirrorKey<'_> {
                (
                    self.title.as_str(),
                    self.model.as_str(),
                    self.backend.as_str(),
                    self.native_id.as_str(),
                    self.created_at,
                    self.updated_at,
                    self.config.distribution.as_str(),
                    self.config.user.as_str(),
                )
            }

            fn mirror_deleted(&self) -> bool {
                self.deleted
            }

            fn mirror_native_id(&self) -> &str {
                &self.native_id
            }

            fn mirror_updated_at(&self) -> u64 {
                self.updated_at
            }

            fn mirror_loaded_turns(&self) -> Option<crate::turn_cache::SharedTurnVec> {
                self.turns.loaded_arc()
            }

            fn mirror_has_unmirrored_dirty(&self) -> bool {
                self.turns.has_unmirrored_dirty()
            }

            fn mirror_reconcile_meta_mut(
                &mut self,
            ) -> crate::session_store_bridge::ReconcileExistingMeta<'_> {
                crate::session_store_bridge::ReconcileExistingMeta {
                    updated_at: &mut self.updated_at,
                    title: &mut self.title,
                    native_id: &mut self.native_id,
                }
            }
        }
    };
}
pub(crate) use impl_mirror_conversation;

/// 校验会话 ID 是否允许走 `session-store.db` 内存快照或只读惰性导出（归属校验 + 排除子代理 + 路径分隔符防御 + 删除屏障）。
pub(crate) fn is_exportable_session_id(
    thread_id: &str,
    owns_id: impl FnOnce(&str) -> bool,
    is_subagent_id: impl FnOnce(&str) -> bool,
    deletions: &crate::session_deletion::Store,
) -> bool {
    owns_id(thread_id)
        && !is_subagent_id(thread_id)
        && !thread_id.contains(['/', '\\'])
        && !deletions.confirmed_thread(thread_id)
}

/// ARCH-R01 / ARCH-R25：统一从已发布会话表无锁读取已加载会话主数据快照（绝不唤醒冷会话读盘）。
pub(crate) fn loaded_memory_snapshot_from_map<C: MirrorConversation>(
    backend: &'static str,
    thread_id: &str,
    owns_id: fn(&str) -> bool,
    is_subagent_id: fn(&str) -> bool,
    deletions: &crate::session_deletion::Store,
    map: &std::collections::BTreeMap<String, C>,
) -> Option<LoadedSessionMemorySnapshot> {
    if !is_exportable_session_id(thread_id, owns_id, is_subagent_id, deletions) {
        return None;
    }
    let c = map.get(thread_id)?;
    if c.mirror_deleted() {
        return None;
    }
    let turns = c.mirror_loaded_turns()?;
    Some(build_loaded_memory_snapshot(
        backend,
        c.mirror_native_id(),
        c.mirror_updated_at(),
        turns,
        c.mirror_has_unmirrored_dirty(),
    ))
}

/// 根据修改前快照补齐增量写入所需的对齐基线与兜底 diff（不触碰未加载冷会话，ARCH-R25 共用）。
pub(crate) fn prepare_dirty_turn_delta(
    prev: Option<(bool, u64, Option<SharedTurnVec>)>,
    prev_snapshot_present: bool,
    turns_arc: &SharedTurnVec,
    dirty: &mut TurnDirtyLog,
) -> (Option<usize>, Option<i64>) {
    match prev {
        None => {
            if prev_snapshot_present {
                dirty.mark_full();
            }
            (None, None)
        }
        Some((true, _, _)) => {
            dirty.mark_full();
            (None, None)
        }
        Some((false, old_updated_at, old_turns)) => {
            let prev_updated_at_ms = Some(i64::try_from(old_updated_at).unwrap_or(i64::MAX));
            let prev_active_len = old_turns.map(|old_arc| {
                if dirty.is_empty() && !Arc::ptr_eq(&old_arc, turns_arc) {
                    dirty.capture_diff_baseline(&old_arc);
                }
                count_active_turns(&old_arc)
            });
            (prev_active_len, prev_updated_at_ms)
        }
    }
}

/// 为单个已加载会话分配单调内容代次并组装增量提交指令（ARCH-R25 Claude/Antigravity 共用）。
pub(crate) fn claim_incremental_commit(
    bridge: &SessionStoreBridge,
    meta: SessionMetaInput,
    turns_arc: SharedTurnVec,
    mut dirty: TurnDirtyLog,
    prev: Option<(bool, u64, Option<SharedTurnVec>)>,
    prev_snapshot_present: bool,
    force_full: bool,
) -> SessionStoreCommit {
    let (prev_active_len, prev_updated_at_ms) = if force_full {
        dirty.mark_full();
        (None, None)
    } else {
        prepare_dirty_turn_delta(prev, prev_snapshot_present, &turns_arc, &mut dirty)
    };
    let generation =
        bridge.next_mirror_generation_for(&meta.session_id, MirrorGenerationKind::Content);
    SessionStoreCommit::Incremental(IncrementalMirrorInput {
        content_generation: generation,
        meta,
        turns: turns_arc,
        dirty,
        prev_active_len,
        prev_updated_at_ms,
    })
}

/// 校验 `payload["turnId"]` 与 `payload["itemCursor"]`：无 `turnId` 返回 `Ok(None)`，
/// 非法 `turnId` 或非空 `itemCursor` 返回带调用方前缀标签的 400 错误（Antigravity / Claude 共用）。
pub(crate) fn parse_history_turn_items_request<'a>(
    payload: &'a Value,
    error_prefix: &str,
) -> anyhow::Result<Option<&'a str>> {
    if payload["turnId"].is_null() {
        return Ok(None);
    }
    let turn_id = payload["turnId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::new(400, format!("{error_prefix} 轮次标识无效")))?;
    if !payload["itemCursor"].is_null() {
        return Err(ApiError::new(400, format!("{error_prefix} 消息分页游标无效")).into());
    }
    Ok(Some(turn_id))
}

/// 构造单轮 `scope = "items"` 历史响应（Antigravity / Claude 共用）。
pub(crate) fn build_history_turn_items_response(
    thread_id: &str,
    turn_id: &str,
    mut turn: Value,
    backend: &str,
) -> Value {
    let items = turn
        .get_mut("items")
        .map(Value::take)
        .and_then(|v| match v {
            Value::Array(items) => Some(items),
            _ => None,
        })
        .unwrap_or_default();
    json!({
        "ok": true,
        "scope": "items",
        "threadId": thread_id,
        "turnId": turn_id,
        "data": items,
        "itemsPageComplete": true,
        "itemsComplete": true,
        "itemsNextCursor": Value::Null,
        "transcriptEvents": [],
        "backend": backend,
    })
}

/// ARCH-R02 阶段 A：Antigravity 与 Claude `/api/read/history` 共用的 SQLite 读源解析、
/// 参数校验与单轮/分页查询骨架；差异仅通过 `include_latest_plan` 与 `error_prefix` 传入。
pub(crate) async fn read_history_from_session_store<F, Fut>(
    bridge: &SessionStoreBridge,
    session_id: &str,
    payload: &Value,
    memory_snapshot: Option<LoadedSessionMemorySnapshot>,
    export_legacy: F,
    include_latest_plan: bool,
    error_prefix: &str,
) -> anyhow::Result<HistoryStoreReadResult>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = Option<(SessionMetaInput, Value)>>,
{
    match bridge
        .resolve_fresh_read_source(session_id, memory_snapshot, export_legacy)
        .await?
    {
        FreshReadSource::Deleted => {
            return Err(ApiError::new(404, format!("{error_prefix} 会话已永久删除")).into());
        }
        FreshReadSource::Syncing => {
            return Err(ApiError::new(503, "会话记录正在同步中，请稍后重试")
                .with_error_code(SESSION_STORE_SYNCING_ERROR_CODE)
                .into());
        }
        FreshReadSource::Memory(mem) => return Ok(HistoryStoreReadResult::Memory(mem)),
        FreshReadSource::Sqlite => {}
    }

    if let Some(turn_id) = parse_history_turn_items_request(payload, error_prefix)? {
        let window = bridge
            .query_turns_around_id(session_id.to_owned(), turn_id.to_owned(), 0, 0)
            .await?
            .ok_or_else(|| ApiError::new(404, format!("{error_prefix} 会话轮次不存在")))?;
        let total_turns = window.total_turns;
        let stored = window
            .turns
            .into_iter()
            .next()
            .ok_or_else(|| ApiError::new(404, format!("{error_prefix} 会话轮次不存在")))?;
        return Ok(HistoryStoreReadResult::TurnItem {
            turn_id: turn_id.to_owned(),
            stored,
            total_turns,
        });
    }

    let cursor = match &payload["cursor"] {
        Value::Null => None,
        Value::String(value) => Some(
            value
                .parse::<usize>()
                .map_err(|_| ApiError::new(400, format!("{error_prefix} 历史游标无效")))?,
        ),
        _ => return Err(ApiError::new(400, format!("{error_prefix} 历史游标无效")).into()),
    };
    let page_limit = crate::service_history::parse_history_page_limit(&payload["limit"], 10)
        .map_err(|msg| ApiError::new(400, msg))?;
    let page = bridge
        .query_history_page(
            session_id.to_owned(),
            cursor,
            page_limit,
            include_latest_plan,
        )
        .await?;
    if page.cursor_out_of_range {
        return Err(ApiError::new(400, format!("{error_prefix} 历史游标无效")).into());
    }
    Ok(HistoryStoreReadResult::Page(page))
}

/// 为会话分配纯元数据代次并组装 `UpdateMeta` 提交指令（ARCH-R25 / ARCH-R39 S1-1 Claude/Antigravity 共用）：
/// - 未加载冷会话传 `fallback_turns: None`，绝不唤醒冷会话读盘；
/// - 已加载热会话传 `fallback_turns: Some(turns)`（零拷贝 O(1) `Arc` 克隆），消除异步持 `saved.lock().await`
///   期间的同步 SQLite 查询；若 `spawn_blocking` 单写锁内发现库内尚无该行，则在同一写锁内顺带完成完整轮次补入库。
pub(crate) fn claim_update_meta_commit(
    bridge: &SessionStoreBridge,
    meta: SessionMetaInput,
    fallback_turns: Option<SharedTurnVec>,
) -> SessionStoreCommit {
    let generation =
        bridge.next_mirror_generation_for(&meta.session_id, MirrorGenerationKind::Meta);
    SessionStoreCommit::UpdateMeta {
        generation,
        meta,
        fallback_turns,
    }
}

/// ARCH-R21（D7-A）/ ARCH-R25：写前按修改前基线快照与写前 SQLite 状态捕获 1:1 对齐的纯数据补偿计划
/// （绝不提前递增代次；本次新建删除、已有会话恢复修改前轮次与元数据，绝不删除失败前已存在的数据）。
pub(crate) fn build_pre_write_rollback_plans<T>(
    bridge: &SessionStoreBridge,
    pre_meta_commits: &[SessionStoreCommit],
    has_prev_snapshot: bool,
    mut lookup_prev: impl FnMut(&str) -> Option<T>,
    mut extract_prev: impl FnMut(T) -> (bool, SessionMetaInput, Option<SharedTurnVec>),
) -> Vec<Option<SessionStoreRollbackPlan>> {
    let mut plans = Vec::with_capacity(pre_meta_commits.len());
    for commit in pre_meta_commits {
        let id = commit.session_id();
        let is_meta_only = commit.is_meta_only();
        let plan = if !has_prev_snapshot {
            bridge.capture_sqlite_rollback_plan_blocking(id, is_meta_only)
        } else {
            match lookup_prev(id) {
                None => Some(SessionStoreRollbackPlan::Delete(id.to_owned())),
                Some(old) => {
                    let (deleted, meta, loaded_turns) = extract_prev(old);
                    if deleted {
                        Some(SessionStoreRollbackPlan::Delete(id.to_owned()))
                    } else if is_meta_only {
                        Some(SessionStoreRollbackPlan::RestoreMeta(meta))
                    } else {
                        match loaded_turns {
                            Some(turns) => {
                                Some(SessionStoreRollbackPlan::RestoreTurns { meta, turns })
                            }
                            None => bridge.capture_sqlite_rollback_plan_blocking(id, false),
                        }
                    }
                }
            }
        };
        plans.push(plan);
    }
    plans
}

/// ARCH-R02 阶段 B / ARCH-R21 / ARCH-R25：经单一写入者按顺序同步提交本批非删除变更至 SQLite WAL，
/// 失败时返回已成功提交条数供调用方精确切片回滚（100% 保持 D7-A 语义）。
pub(crate) async fn commit_batch_sync_counted(
    bridge: &Arc<SessionStoreBridge>,
    commits: Vec<SessionStoreCommit>,
) -> Result<(), (usize, anyhow::Error)> {
    let mut committed = 0usize;
    for commit in commits {
        let step = match commit {
            SessionStoreCommit::UpdateMeta {
                generation,
                meta,
                fallback_turns,
            } => bridge
                .commit_update_meta_sync(generation, meta, fallback_turns)
                .await
                .map(|_| ()),
            SessionStoreCommit::Incremental(input) => {
                bridge.commit_incremental_sync(input).await.map(|_| ())
            }
        };
        match step {
            Ok(()) => committed += 1,
            Err(err) => return Err((committed, err)),
        }
    }
    Ok(())
}

/// 同步提交本批非删除变更（不区分部分成功计数，供无需部分回滚的补写路径调用）。
pub(crate) async fn commit_batch_sync(
    bridge: &Arc<SessionStoreBridge>,
    commits: Vec<SessionStoreCommit>,
) -> anyhow::Result<()> {
    commit_batch_sync_counted(bridge, commits)
        .await
        .map_err(|(_, err)| err)
}

/// ARCH-R01 / ARCH-R25：从内存中已加载会话构造零深拷贝只读主数据快照（绝不唤醒冷会话读盘）。
pub(crate) fn build_loaded_memory_snapshot(
    backend: &'static str,
    native_id: &str,
    updated_at: u64,
    turns: SharedTurnVec,
    has_unmirrored_turns: bool,
) -> LoadedSessionMemorySnapshot {
    LoadedSessionMemorySnapshot {
        backend,
        native_id: native_id.to_owned(),
        updated_at_ms: i64::try_from(updated_at).unwrap_or(i64::MAX),
        turns,
        has_unmirrored_turns,
    }
}

/// 【向后兼容惰性导入（用户要求计划退役版本：v0.1.5 移除旧 `{id}.json` 兼容读；
/// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
///
/// ARCH-R25 Claude/Antigravity 共用只读导出实现：
/// 统一完成归属校验、子代理过滤与删除屏障核对，同步查找存活会话后立即释放快照；
/// 内存已加载时借用 `SerializeTurns` 零深拷贝序列化，冷会话在 `spawn_blocking` 中只读旧侧文件
/// 并按需执行后端纯内存归一化，绝不改写内存或磁盘旧状态。
pub(crate) async fn export_session_store_snapshot_with_legacy<C: MirrorConversation + Clone>(
    thread_id: &str,
    owns_id: fn(&str) -> bool,
    is_subagent_id: fn(&str) -> bool,
    deletions: &crate::session_deletion::Store,
    lookup_conv: impl FnOnce() -> Option<C>,
    legacy_path_of: impl FnOnce(&C) -> Option<std::path::PathBuf>,
    normalize_cold: impl FnOnce(&C) -> Option<Box<dyn FnOnce(&mut Vec<Value>) + Send>>,
) -> Option<(SessionMetaInput, Value)> {
    if !is_exportable_session_id(thread_id, owns_id, is_subagent_id, deletions) {
        return None;
    }
    let conversation = lookup_conv().filter(|c| !c.mirror_deleted())?;
    let meta = conversation.mirror_session_meta();
    let loaded_turns = conversation.mirror_loaded_turns();
    let payload = if let Some(loaded) = loaded_turns {
        build_session_store_payload(crate::turn_cache::SerializeTurns(loaded.as_slice()))
    } else {
        let path = legacy_path_of(&conversation)?;
        let normalize = normalize_cold(&conversation);
        let turns = tokio::task::spawn_blocking(move || match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<Vec<Value>>(&bytes)
                .ok()
                .map(|mut turns| {
                    if let Some(normalize) = normalize {
                        normalize(&mut turns);
                    }
                    turns
                }),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(Vec::new()),
            Err(_) => None,
        })
        .await
        .ok()
        .flatten()?;
        build_session_store_payload(&turns)
    };
    Some((meta, payload))
}

/// ARCH-R01 / ARCH-R25：为 Claude / Antigravity 生成统一的无锁内存快照与只读惰性导出入口
/// （【向后兼容惰性导入（用户要求计划退役版本：v0.1.5 移除旧 `{id}.json` 兼容读；已登记于 `docs/待跟进/架构优化方向索引.md`）】）。
macro_rules! impl_backend_session_store_readers {
    (
        $service:ty,
        backend = $backend:literal,
        map = |$snap:ident| $map_expr:expr,
        legacy_path = |$self_p:ident, $conv_p:ident| $path_expr:expr,
        normalize_cold = |$conv_n:ident| $norm_expr:expr
    ) => {
        impl $service {
            /// ARCH-R01：无锁读取内存中已加载会话的主数据快照（绝不唤醒冷会话读盘），
            /// 供 `turnIndex` / `turnsAround` / `hydrateOutput` 在镜像落后时直接返回最新内存窗口。
            pub(crate) fn loaded_session_store_memory_snapshot(
                &self,
                thread_id: &str,
            ) -> Option<crate::session_store_bridge::LoadedSessionMemorySnapshot> {
                let $snap = self.saved.read_snapshot();
                crate::session_store_bridge::loaded_memory_snapshot_from_map(
                    $backend,
                    thread_id,
                    Self::owns_id,
                    Self::is_subagent_id,
                    &self.deletions,
                    $map_expr,
                )
            }

            /// 【向后兼容惰性导入（用户要求计划退役版本：v0.1.5 移除旧 `{id}.json` 兼容读；
            /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
            ///
            /// 只读导出单个存活会话的规范化快照供首次访问只读端点时按需导入 `session-store.db`：
            /// 内存已加载时直接读取发布快照，冷会话在 `spawn_blocking` 中只读旧侧文件，绝不改写内存或磁盘旧状态。
            pub(crate) async fn export_session_store_snapshot(
                &self,
                thread_id: &str,
            ) -> Option<(
                crate::session_store_bridge::SessionMetaInput,
                serde_json::Value,
            )> {
                let $self_p = self;
                crate::session_store_bridge::export_session_store_snapshot_with_legacy(
                    thread_id,
                    Self::owns_id,
                    Self::is_subagent_id,
                    &self.deletions,
                    || {
                        let $snap = self.saved.read_snapshot();
                        ($map_expr).get(thread_id).cloned()
                    },
                    |$conv_p| $path_expr,
                    |$conv_n| $norm_expr,
                )
                .await
            }
        }
    };
}
pub(crate) use impl_backend_session_store_readers;

/// 启动期两库崩溃窗口对账的归一化单条恢复快照视图（ARCH-R25 Claude/Antigravity 共用）。
pub(crate) struct ReconcileSnapshotView {
    pub(crate) session_id: String,
    pub(crate) instance_id: String,
    pub(crate) native_id: String,
    pub(crate) title: String,
    pub(crate) turn_count: i64,
    pub(crate) created_at: u64,
    pub(crate) updated_at: u64,
    pub(crate) last_turn: Option<Value>,
    pub(crate) last_status: String,
}

impl ReconcileSnapshotView {
    pub(crate) fn default_title(&self) -> String {
        if self.title.is_empty() {
            "新会话".to_owned()
        } else {
            self.title.clone()
        }
    }

    pub(crate) fn resolved_created_at(&self) -> u64 {
        if self.created_at > 0 {
            self.created_at
        } else {
            self.updated_at
        }
    }

    pub(crate) fn last_turn_outcome_value(&self) -> Value {
        self.last_turn
            .as_ref()
            .map(|t| {
                crate::service_history::latest_turn_outcome(
                    std::slice::from_ref(t),
                    self.last_status == "inProgress",
                )
            })
            .unwrap_or(Value::Null)
    }
}

/// 启动期对账已有会话的通用元数据提升目标（ARCH-R25 共用）。
pub(crate) struct ReconcileExistingMeta<'a> {
    pub(crate) updated_at: &'a mut u64,
    pub(crate) title: &'a mut String,
    pub(crate) native_id: &'a mut String,
}

/// 核对永久删除屏障（含主 `native_id` 与可选历史 `superseded_native_ids`）。
/// R25-Q2d：对账期间与启动清理统一同时检查主 `native_id` 与历史替代 ID，防止已删会话复活。
pub(crate) fn is_blocked_by_deletion_barrier(
    deletions: &crate::session_deletion::Store,
    instance_id: &str,
    native_id: &str,
    superseded_native_ids: &[String],
) -> bool {
    (!native_id.is_empty() && deletions.barrier(instance_id, native_id).is_err())
        || superseded_native_ids
            .iter()
            .any(|old| deletions.barrier(instance_id, old).is_err())
}

/// 对已有存活会话应用 `session-store.db` 通用元数据提升（`updated_at`、`title`、`native_id`），
/// 返回 `(meta_newer, changed)`。
pub(crate) fn promote_reconcile_existing_meta(
    target: ReconcileExistingMeta<'_>,
    snap: &ReconcileSnapshotView,
) -> (bool, bool) {
    let mut changed = false;
    let meta_newer = snap.updated_at > *target.updated_at;
    if meta_newer {
        *target.updated_at = snap.updated_at;
        changed = true;
    }
    if target.title.is_empty() && !snap.title.is_empty() {
        *target.title = snap.title.clone();
        changed = true;
    }
    if target.native_id.is_empty() && !snap.native_id.is_empty() {
        *target.native_id = snap.native_id.clone();
        changed = true;
    }
    (meta_newer, changed)
}

/// 收集已有会话按 `instance_id` 索引的配置映射，供启动期对账新建会话回填环境配置。
pub(crate) fn collect_existing_instance_configs<'a, C: 'a, K: Clone>(
    conversations: impl IntoIterator<Item = &'a C>,
    extract: impl Fn(&C) -> (String, K),
) -> HashMap<String, K> {
    conversations.into_iter().map(extract).collect()
}

/// 遍历指定后端的 `session-store.db` 恢复快照，统一完成 `owns_id` 校验与时间戳/末轮状态提取。
pub(crate) fn for_each_backend_recovery_snapshot(
    session_store: &SessionStoreBridge,
    backend: &str,
    owns_id: impl Fn(&str) -> bool,
    mut visit: impl FnMut(ReconcileSnapshotView),
) {
    let Ok(snapshots) = session_store.list_backend_recovery_snapshots_blocking(backend) else {
        return;
    };
    for snap in snapshots {
        if !owns_id(&snap.meta.session_id) {
            continue;
        }
        let updated_at = u64::try_from(snap.meta.updated_at_ms.max(0)).unwrap_or(0);
        let created_at = u64::try_from(snap.meta.created_at_ms.max(0)).unwrap_or(0);
        let last_turn = snap.last_turn.as_ref().map(|t| t.as_internal_turn());
        let last_status = last_turn
            .as_ref()
            .and_then(|t| elves_protocol_types::TurnRef::new(t).status_str())
            .or(snap.last_turn_status.as_deref())
            .unwrap_or("")
            .to_owned();
        visit(ReconcileSnapshotView {
            session_id: snap.meta.session_id,
            instance_id: snap.meta.instance_id,
            native_id: snap.meta.native_id,
            title: snap.meta.title,
            turn_count: snap.meta.turn_count,
            created_at,
            updated_at,
            last_turn,
            last_status,
        });
    }
}

/// 后端启动期两库崩溃窗口对账适配器（ARCH-R25 Claude/Antigravity 共用驱动的差异接口）。
pub(crate) trait ReconcileBackend {
    type Conv: MirrorConversation;
    type Config: Clone;

    fn backend_name(&self) -> &'static str;
    fn owns_id(id: &str) -> bool;
    fn collect_configs(&self) -> HashMap<String, Self::Config>;
    fn fallback_config(&self, instance_id: &str) -> Self::Config;
    fn get_existing_mut(&mut self, id: &str) -> Option<&mut Self::Conv>;
    fn existing_barrier_info(conv: &Self::Conv) -> (bool, String, &str, &[String]);
    fn finish_existing(&mut self, snap: ReconcileSnapshotView, meta_newer: bool) -> bool;
    fn insert_recovered(&mut self, snap: ReconcileSnapshotView, config: Self::Config);
}

/// 启动期两库崩溃窗口通用对账驱动（ARCH-R25 Claude/Antigravity 共用唯一实现）：
/// 统一完成快照遍历、删除屏障拦截、已有会话通用元数据提升与新建会话环境配置回填。
pub(crate) fn reconcile_backend_from_session_store<B: ReconcileBackend>(
    backend_state: &mut B,
    deletions: &crate::session_deletion::Store,
    session_store: &SessionStoreBridge,
) -> bool {
    let existing_configs = backend_state.collect_configs();
    let backend_name = backend_state.backend_name();
    let mut metadata_changed = false;
    for_each_backend_recovery_snapshot(session_store, backend_name, B::owns_id, |snap| {
        if let Some(existing) = backend_state.get_existing_mut(&snap.session_id) {
            let (deleted, inst_id, native_id, superseded) = B::existing_barrier_info(existing);
            if deleted || is_blocked_by_deletion_barrier(deletions, &inst_id, native_id, superseded)
            {
                return;
            }
            let (meta_newer, promoted) =
                promote_reconcile_existing_meta(existing.mirror_reconcile_meta_mut(), &snap);
            metadata_changed |= promoted;
            metadata_changed |= backend_state.finish_existing(snap, meta_newer);
        } else {
            if is_blocked_by_deletion_barrier(deletions, &snap.instance_id, &snap.native_id, &[]) {
                return;
            }
            let config = existing_configs
                .get(&snap.instance_id)
                .cloned()
                .unwrap_or_else(|| backend_state.fallback_config(&snap.instance_id));
            backend_state.insert_recovered(snap, config);
            metadata_changed = true;
        }
    });
    metadata_changed
}

/// 后端启动期公共存储上下文（ARCH-R25 Claude/Antigravity 共用唯一实现）：
/// 统一打开 `harness.db`、加载域存档、初始化删除屏障与有界正文缓存。
pub(crate) struct BackendStartupContext<S> {
    pub(crate) storage: crate::storage::Database,
    pub(crate) saved: S,
    pub(crate) deletions: crate::session_deletion::Store,
    pub(crate) turn_cache: Arc<crate::turn_cache::BoundedTurnCache>,
}

pub(crate) fn open_backend_startup_context<S: serde::de::DeserializeOwned + Default>(
    directory: &Path,
    domain: crate::storage::Domain,
    backend: &str,
) -> anyhow::Result<BackendStartupContext<S>> {
    let storage = crate::storage::Database::open(directory)?;
    let saved: S = storage.load(domain)?;
    let deletions = crate::session_deletion::Store::new(directory, backend)?;
    let turn_cache = crate::turn_cache::BoundedTurnCache::with_configured_limit();
    Ok(BackendStartupContext {
        storage,
        saved,
        deletions,
        turn_cache,
    })
}

/// 绑定控制器弱引用并获取当前 Tokio 运行时句柄（无运行时返回 `None`，供各后端 `attach` 共用）。
pub(crate) fn attach_controller_runtime(
    slot: &std::sync::OnceLock<Weak<crate::HarnessController>>,
    controller: Weak<crate::HarnessController>,
) -> Option<tokio::runtime::Handle> {
    let _ = slot.set(controller);
    tokio::runtime::Handle::try_current().ok()
}

/// 仅测试用：打开独立测试目录内的真实 SQLite `SessionStoreBridge` 并构造后端引擎（直走唯一生产构造路径）。
#[cfg(test)]
pub(crate) fn open_backend_for_test<T>(
    directory: &Path,
    build: impl FnOnce(&Path, Arc<SessionStoreBridge>) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    let bridge = Arc::new(SessionStoreBridge::open_in_dir(directory)?);
    build(directory, bridge)
}

/// 仅测试用：把已加载会话的标题、删除标记与克隆后的轮次列表摘要出来（绝不唤醒冷会话读盘）。
#[cfg(test)]
pub(crate) fn summarize_conversation_memory(
    title: &str,
    deleted: bool,
    turns: Option<SharedTurnVec>,
) -> (String, bool, Option<Vec<Value>>) {
    let loaded = turns.map(|arc| arc.iter().map(|t| (**t).clone()).collect());
    (title.to_owned(), deleted, loaded)
}

/// 仅测试用：构造并反序列化两库写盘/崩溃窗口单测共用的基准会话对象（支持附带后端特有字段）。
#[cfg(test)]
pub(crate) fn build_test_conversation<C: serde::de::DeserializeOwned>(
    backend: &str,
    id: &str,
    native_id: &str,
    executable: &str,
    title: &str,
    model: &str,
    extra: &[(&str, Value)],
) -> anyhow::Result<C> {
    let mut map = serde_json::json!({
        "backend": backend,
        "id": id,
        "nativeId": native_id,
        "projectId": null,
        "cwd": "E:/workspace/r21",
        "linuxCwd": "/mnt/e/workspace/r21",
        "config": { "distribution": "", "user": "", "executable": executable },
        "title": title,
        "model": model,
        "effort": "high",
        "createdAt": 1_700_000_000_000u64,
        "updatedAt": 1_700_000_010_000u64,
        "pinned": false,
        "unread": false,
        "deleted": false,
        "discovered": false,
        "turns": [],
    })
    .as_object()
    .cloned()
    .unwrap_or_default();
    for (k, v) in extra {
        map.insert((*k).to_owned(), v.clone());
    }
    Ok(serde_json::from_value(Value::Object(map))?)
}

/// 仅测试用：为 Claude / Antigravity 生成统一的测试构造、建会话落盘、热加载检测与内存摘要辅助方法（消除重复测试样板）。
#[cfg(test)]
macro_rules! impl_backend_store_test_helpers {
    (
        $service:ty,
        $conv:ty,
        backend = $backend:literal,
        executable = $executable:literal,
        model = $model:literal,
        extra = $extra:expr,
        map = |$snap:ident| $map_expr:expr,
        save = |$svc:ident, $id_var:ident, $conv_var:ident| $save_expr:expr
    ) => {
        impl $service {
            pub(crate) fn open_for_test(
                directory: &std::path::Path,
            ) -> anyhow::Result<std::sync::Arc<Self>> {
                crate::session_store_bridge::open_backend_for_test(
                    directory,
                    Self::new_with_session_store,
                )
            }

            pub(crate) fn new_with_session_store(
                directory: &std::path::Path,
                session_store: std::sync::Arc<crate::session_store_bridge::SessionStoreBridge>,
            ) -> anyhow::Result<std::sync::Arc<Self>> {
                Self::new_with_session_store_and_logger(
                    directory,
                    session_store,
                    Default::default(),
                )
            }

            pub(crate) fn test_is_turns_loaded(&self, id: &str) -> Option<bool> {
                let $snap = self.saved.read_snapshot();
                ($map_expr).get(id).map(|c| c.turns.is_loaded())
            }

            pub(crate) async fn test_create_conversation_and_save(
                &self,
                id: &str,
                native_id: &str,
                title: &str,
                initial_turn: serde_json::Value,
            ) -> anyhow::Result<()> {
                let mut $conv_var: $conv = crate::session_store_bridge::build_test_conversation(
                    $backend,
                    id,
                    native_id,
                    $executable,
                    title,
                    $model,
                    $extra,
                )?;
                $conv_var.turns.push(initial_turn);
                let $svc = self;
                let $id_var = id;
                $save_expr
            }

            pub(crate) fn test_read_memory_summary(
                &self,
                id: &str,
            ) -> Option<(String, bool, Option<Vec<serde_json::Value>>)> {
                let $snap = self.saved.read_snapshot();
                ($map_expr).get(id).map(|c| {
                    crate::session_store_bridge::summarize_conversation_memory(
                        &c.title,
                        c.deleted,
                        c.turns.loaded_arc(),
                    )
                })
            }
        }
    };
}
#[cfg(test)]
pub(crate) use impl_backend_store_test_helpers;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::RemoteAccessSettings;
    use crate::{COOKIE_NAME, Device, HarnessController};
    use elves_core::{now_ms, sha256_hex};
    use elves_session_store::DEFAULT_DEFER_OUTPUT_BYTES;
    use serde_json::json;

    fn sample_meta(session_id: &str, backend: &str) -> SessionMeta {
        SessionMeta::new(
            session_id,
            backend,
            format!("{backend}:local"),
            format!("native-{session_id}"),
            format!("标题-{session_id}"),
            1_700_000_000_000,
            1_700_000_000_500,
        )
    }

    fn user_message_item(id: &str, text: &str) -> Value {
        json!({
            "id": id,
            "type": "userMessage",
            "content": [{ "type": "text", "text": text }]
        })
    }

    fn command_execution_item(id: &str, output_key: &str, output: &str, completed: bool) -> Value {
        let mut item = json!({
            "id": id,
            "type": "commandExecution",
        });
        if completed {
            item["status"] = json!("completed");
        }
        item[output_key] = json!(output);
        item
    }

    fn sample_turn(id: &str, created_at_ms: Option<i64>, items: Vec<Value>) -> Value {
        let mut turn = json!({
            "id": id,
            "status": "completed",
            "items": items
        });
        if let Some(ts) = created_at_ms {
            turn["createdAtMs"] = json!(ts);
        }
        turn
    }

    fn sample_turn_with_output(seq: i64, prompt: &str, output: &str) -> Value {
        sample_turn(
            &format!("turn-id-{seq}"),
            Some(1_700_000_000_000i64 + seq * 1_000),
            vec![
                user_message_item(&format!("user-{seq}"), prompt),
                command_execution_item(&format!("cmd-{seq}"), "output", output, false),
            ],
        )
    }

    struct LegacyConvSpec<'a> {
        backend: &'a str,
        id: &'a str,
        native_id: &'a str,
        cwd: &'a str,
        linux_cwd: &'a str,
        executable: &'a str,
        title: &'a str,
        model: &'a str,
        created_at: u64,
        updated_at: u64,
    }

    fn build_legacy_conv(spec: LegacyConvSpec<'_>, extra: Value) -> Value {
        let mut conv = json!({
            "backend": spec.backend,
            "id": spec.id,
            "nativeId": spec.native_id,
            "projectId": null,
            "cwd": spec.cwd,
            "linuxCwd": spec.linux_cwd,
            "config": {
                "distribution": "",
                "user": "",
                "executable": spec.executable,
            },
            "title": spec.title,
            "model": spec.model,
            "effort": "high",
            "createdAt": spec.created_at,
            "updatedAt": spec.updated_at,
            "pinned": false,
            "unread": false,
            "deleted": false,
        });
        if let (Some(base), Value::Object(fields)) = (conv.as_object_mut(), extra) {
            base.extend(fields);
        }
        conv
    }

    fn legacy_claude_conv(
        id: &str,
        native_id: &str,
        cwd: &str,
        title: &str,
        updated_at: u64,
    ) -> Value {
        build_legacy_conv(
            LegacyConvSpec {
                backend: "claude",
                id,
                native_id,
                cwd,
                linux_cwd: "/mnt/e/workspace/demo",
                executable: "C:/bin/claude.exe",
                title,
                model: "claude-sonnet-4-5",
                created_at: 1_700_000_000_000,
                updated_at,
            },
            json!({
                "resumed": true,
                "discovered": true,
                "turns": [],
                "shared": true,
            }),
        )
    }

    fn legacy_agy_conv(
        id: &str,
        native_id: &str,
        title: &str,
        created_at: u64,
        updated_at: u64,
    ) -> Value {
        build_legacy_conv(
            LegacyConvSpec {
                backend: "antigravity",
                id,
                native_id,
                cwd: "E:/workspace/agy",
                linux_cwd: "",
                executable: "C:/bin/agy.exe",
                title,
                model: "gemini-3-pro",
                created_at,
                updated_at,
            },
            json!({}),
        )
    }

    fn acp_usage(
        input: i64,
        uncached: i64,
        cached: i64,
        output: i64,
        thought: i64,
        total: i64,
        observed_at_ms: i64,
    ) -> Value {
        json!({
            "inputTokens": input,
            "uncachedInputTokens": uncached,
            "cachedReadTokens": cached,
            "outputTokens": output,
            "thoughtTokens": thought,
            "totalTokens": total,
            "model": "gemini-3-pro",
            "lastObservedAtMs": observed_at_ms,
            "source": "transcript"
        })
    }

    fn write_domain_conversations(
        dir: &Path,
        domain: crate::storage::Domain,
        entries: Vec<(&str, Value)>,
    ) {
        let mut map = serde_json::Map::new();
        for (id, value) in entries {
            map.insert(id.to_owned(), value);
        }
        let db = crate::storage::Database::open(dir).unwrap();
        db.write(domain, &json!({ "conversations": Value::Object(map) }))
            .unwrap();
    }

    fn write_sidecar_turns(dir: &Path, subdir: &str, thread_id: &str, turns: &[Value]) {
        let turns_dir = dir.join(subdir);
        std::fs::create_dir_all(&turns_dir).unwrap();
        std::fs::write(
            turns_dir.join(format!("{thread_id}.json")),
            serde_json::to_vec(turns).unwrap(),
        )
        .unwrap();
    }

    async fn commit_turns_via_primary(
        bridge: &SessionStoreBridge,
        generation: u64,
        meta: SessionMetaInput,
        turns: Vec<Value>,
    ) -> bool {
        let mut dirty = TurnDirtyLog::default();
        dirty.mark_full();
        bridge
            .commit_incremental_sync(IncrementalMirrorInput {
                content_generation: generation,
                meta,
                turns: crate::turn_cache::wrap_turns(turns),
                dirty,
                prev_active_len: None,
                prev_updated_at_ms: None,
            })
            .await
            .unwrap()
    }

    async fn commit_dirty_index(
        bridge: &SessionStoreBridge,
        generation: u64,
        session_id: &str,
        turns: Vec<Value>,
        dirty_index: usize,
        prev_active_len: usize,
    ) -> bool {
        let mut dirty = TurnDirtyLog::default();
        dirty.mark_index(dirty_index);
        bridge
            .commit_incremental_sync(IncrementalMirrorInput {
                content_generation: generation,
                meta: sample_meta(session_id, "claude"),
                turns: crate::turn_cache::wrap_turns(turns),
                dirty,
                prev_active_len: Some(prev_active_len),
                prev_updated_at_ms: None,
            })
            .await
            .unwrap()
    }

    async fn assert_session_cleared(bridge: &SessionStoreBridge, session_id: &str) {
        assert_eq!(
            bridge.get_session_meta(session_id.into()).await.unwrap(),
            None
        );
        assert!(
            bridge
                .list_user_index(session_id.into())
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            bridge
                .query_turns_around(session_id.into(), 0, 5, 5)
                .await
                .unwrap()
                .total_turns,
            0
        );
    }

    async fn wait_for_session_meta<F>(
        bridge: &SessionStoreBridge,
        session_id: &str,
        timeout_msg: &str,
        predicate: F,
    ) -> SessionMeta
    where
        F: Fn(&SessionMeta) -> bool,
    {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let meta = bridge.get_session_meta(session_id.into()).await.unwrap();
            if let Some(found) = meta.filter(|m| predicate(m)) {
                return found;
            }
            assert!(tokio::time::Instant::now() < deadline, "{timeout_msg}");
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
    }

    struct ReadonlyWebFixture {
        controller: Arc<HarnessController>,
        server: crate::tests::SpawnedTestWebServer,
        cookie: String,
        client: reqwest::Client,
    }

    impl ReadonlyWebFixture {
        async fn start(dir: &Path, device_id: &str, device_name: &str, token: &str) -> Self {
            crate::tests::install_test_access_key(dir);
            let controller = HarnessController::new(dir.to_path_buf()).unwrap();
            controller.tunnel.set_running(true);
            controller.auth.update_access_policy_for_test(|policy| {
                policy.enabled = true;
                policy.read_only = true;
            });
            {
                let mut auth = controller.auth.lock_state().await;
                let key_id = auth.access_key.as_ref().unwrap().id.clone();
                auth.devices.push(Device {
                    id: device_id.into(),
                    name: device_name.into(),
                    token_hash: sha256_hex(token),
                    client_id_hash: String::new(),
                    key_id,
                    created_at_ms: now_ms(),
                    last_seen_at_ms: now_ms(),
                    expires_at_ms: now_ms() + 120_000,
                    public_origin: None,
                });
            }
            let server = crate::tests::spawn_test_web_server(
                controller.clone(),
                RemoteAccessSettings {
                    enabled: true,
                    read_only: true,
                    ..RemoteAccessSettings::default()
                },
                false,
            )
            .await;
            Self {
                controller,
                server,
                cookie: format!("{COOKIE_NAME}={token}"),
                client: crate::tests::local_no_proxy_client(),
            }
        }

        async fn post_raw(&self, path: &str, body: Value, with_cookie: bool) -> reqwest::Response {
            let mut req = self
                .client
                .post(format!("{}{path}", self.server.origin))
                .header("Origin", &self.server.origin);
            if with_cookie {
                req = req.header("Cookie", &self.cookie);
            }
            req.json(&body).send().await.unwrap()
        }

        async fn post_json(&self, path: &str, body: Value) -> Value {
            self.post_raw(path, body, true)
                .await
                .json::<Value>()
                .await
                .unwrap()
        }

        async fn shutdown(self) {
            self.server.shutdown().await;
        }
    }

    #[tokio::test]
    async fn coexists_with_harness_db_in_same_state_dir_without_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let harness_db = crate::storage::Database::open(dir.path()).unwrap();
        let bridge = SessionStoreBridge::open_in_dir(dir.path()).unwrap();

        assert!(dir.path().join(crate::storage::FILE).is_file());
        assert!(dir.path().join(SESSION_STORE_DB_FILE).is_file());

        let sid = "antigravity-coexist-thread-1";
        let g1 = bridge.next_mirror_generation_for(sid, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(
                &bridge,
                g1,
                sample_meta(sid, "antigravity"),
                vec![sample_turn_with_output(0, "验证共存", "ok")],
            )
            .await
        );

        // 写连接提交后，独立只读连接必须立即可见最新 WAL 提交。
        let entries = bridge.list_user_index(sid.into()).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].user_preview, "验证共存");

        // `harness.db` 的 `user_version` 与表清单校验必须继续 100% 通过。
        drop(harness_db);
        let reopened = crate::storage::Database::open(dir.path()).unwrap();
        drop(reopened);
    }

    #[tokio::test]
    async fn primary_sync_commit_read_window_hydrate_and_delete_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = SessionStoreBridge::open_in_dir(dir.path()).unwrap();
        let session_id = "antigravity-roundtrip-thread-1";

        let huge_output = format!(
            "HEAD-MARKER\n{}\nTAIL-MARKER",
            "line-output-payload-0123456789\n".repeat(200)
        );
        assert!(huge_output.len() > DEFAULT_DEFER_OUTPUT_BYTES);

        let turns: Vec<Value> = (0..5i64)
            .map(|seq| {
                let output = if seq == 2 {
                    huge_output.as_str()
                } else {
                    "short-output"
                };
                sample_turn_with_output(seq, &format!("第 {seq} 轮提问"), output)
            })
            .collect();
        let g1 = bridge.next_mirror_generation_for(session_id, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(&bridge, g1, sample_meta(session_id, "antigravity"), turns,)
                .await
        );

        let index = bridge.list_user_index(session_id.into()).await.unwrap();
        assert_eq!(index.len(), 5);
        assert_eq!(index[2].turn_id, "turn-id-2");
        assert_eq!(index[2].user_preview, "第 2 轮提问");
        assert!(index[2].has_deferred_output);
        assert!(!index[1].has_deferred_output);

        let window_by_seq = bridge
            .query_turns_around(session_id.into(), 2, 1, 1)
            .await
            .unwrap();
        assert_eq!(window_by_seq.anchor_turn_seq, Some(2));
        assert_eq!(window_by_seq.total_turns, 5);
        assert!(window_by_seq.has_older);
        assert!(window_by_seq.has_newer);
        let seqs: Vec<i64> = window_by_seq.turns.iter().map(|t| t.turn_seq).collect();
        assert_eq!(seqs, vec![1, 2, 3]);
        assert_eq!(
            window_by_seq.turns[1].payload["items"][1]["output"]["deferred"],
            json!(true)
        );
        let blob_id = window_by_seq.turns[1].payload["items"][1]["output"]["blobId"]
            .as_str()
            .expect("第 2 轮大输出应拆离出 blobId")
            .to_owned();

        let window_by_id = bridge
            .query_turns_around_id(session_id.into(), "turn-id-2".into(), 1, 1)
            .await
            .unwrap()
            .expect("按 turn_id 定位应命中窗口");
        assert_eq!(window_by_id, window_by_seq);

        let hydrated = bridge
            .hydrate_output(session_id.into(), blob_id.clone())
            .await
            .unwrap();
        assert_eq!(hydrated.as_deref(), Some(huge_output.as_str()));
        assert_eq!(
            bridge
                .hydrate_output(session_id.into(), "b-missing-blob".into())
                .await
                .unwrap(),
            None
        );

        // 未命中会话边界校验。
        assert!(
            bridge
                .list_user_index("nonexistent-session".into())
                .await
                .unwrap()
                .is_empty()
        );
        let empty_window = bridge
            .query_turns_around("nonexistent-session".into(), 0, 10, 10)
            .await
            .unwrap();
        assert_eq!(empty_window.anchor_turn_seq, None);
        assert!(empty_window.turns.is_empty());
        assert_eq!(empty_window.total_turns, 0);
        assert_eq!(
            bridge
                .query_turns_around_id("nonexistent-session".into(), "turn-0".into(), 10, 10)
                .await
                .unwrap(),
            None
        );

        // 生产级联删除同步提交应彻底清理全部 4 张表数据。
        let g_del = bridge.next_mirror_generation_for(session_id, MirrorGenerationKind::Delete);
        assert!(
            bridge
                .commit_delete_session_sync(g_del, session_id)
                .await
                .unwrap()
        );
        assert_session_cleared(&bridge, session_id).await;
        assert_eq!(
            bridge
                .hydrate_output(session_id.into(), blob_id)
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn http_read_endpoints_enforce_auth_readonly_sanitize_and_validation() {
        let dir = tempfile::tempdir().unwrap();
        let fixture = ReadonlyWebFixture::start(
            dir.path(),
            "readonly-device",
            "只读测试设备",
            "readonly-device-token",
        )
        .await;
        let store = fixture.controller.engines.session_store();

        // 1) 经生产同步主写提交一份带大输出与内部 `_` 键的 Antigravity 会话（Strict 清洗），
        //    以及一份带白名单/非白名单 `_` 键的 Claude 会话（ClaudeCompat 清洗）。
        let agy_thread = "antigravity-http-thread-1";
        let huge_output = "A".repeat(DEFAULT_DEFER_OUTPUT_BYTES + 512);
        let mut agy_u0 = user_message_item("u0", "第一轮问题");
        agy_u0["_secretItemKey"] = json!("must-strip");
        agy_u0["_meta"] = json!({ "itemKeep": 1 });
        agy_u0["content"][0]["_nativePath"] = json!("/tmp/secret");
        let mut agy_t0 = sample_turn(
            "agy-turn-0",
            None,
            vec![
                agy_u0,
                command_execution_item("c0", "output", &huge_output, false),
            ],
        );
        agy_t0["_secretTurnKey"] = json!("must-strip");
        agy_t0["_meta"] = json!({ "keep": true });
        let agy_t1 = sample_turn(
            "agy-turn-1",
            None,
            vec![user_message_item("u1", "第二轮问题")],
        );
        let g_agy = store.next_mirror_generation_for(agy_thread, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(
                store,
                g_agy,
                sample_meta(agy_thread, "antigravity"),
                vec![agy_t0, agy_t1],
            )
            .await
        );

        let claude_thread = "claude-11111111-2222-3333-4444-555555555555";
        let mut cu0 = user_message_item("cu0", "Claude 问题");
        cu0["_nativePreview"] = json!("keep-preview");
        cu0["_internalItemSecret"] = json!("must-strip");
        cu0["content"][0]["_nativePath"] = json!("/secret");
        let mut claude_t0 = sample_turn("claude-turn-0", None, vec![cu0]);
        claude_t0["_nativeUserId"] = json!("u-keep");
        claude_t0["_claudeInternalSecret"] = json!("must-strip");
        claude_t0["_meta"] = json!({ "ok": true });
        let g_claude =
            store.next_mirror_generation_for(claude_thread, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(
                store,
                g_claude,
                sample_meta(claude_thread, "claude"),
                vec![claude_t0],
            )
            .await
        );

        // 2) 未授权设备访问 3 条只读端点均须被拒绝（401）。
        for (path, body) in [
            ("/api/read/turnIndex", json!({ "threadId": agy_thread })),
            (
                "/api/read/turnsAround",
                json!({ "threadId": agy_thread, "turnSeq": 0 }),
            ),
            (
                "/api/read/hydrateOutput",
                json!({ "threadId": agy_thread, "blobId": "b-0000" }),
            ),
        ] {
            let unauth = fixture.post_raw(path, body, false).await;
            assert_eq!(
                unauth.status(),
                reqwest::StatusCode::UNAUTHORIZED,
                "未授权访问 {path} 必须返回 401"
            );
        }

        // 3) 只读设备访问 /api/read/turnIndex（有记录 / 无记录非 Claude-AGY 线程 / 非法参数）。
        let idx_res = fixture
            .post_raw(
                "/api/read/turnIndex",
                json!({ "threadId": agy_thread }),
                true,
            )
            .await;
        assert_eq!(idx_res.status(), reqwest::StatusCode::OK);
        let idx_body: Value = idx_res.json().await.unwrap();
        assert_eq!(idx_body["ok"], json!(true));
        assert_eq!(idx_body["threadId"], json!(agy_thread));
        assert_eq!(idx_body["entries"].as_array().map(Vec::len), Some(2));
        assert_eq!(idx_body["entries"][0]["hasDeferredOutput"], json!(true));

        let empty_idx_res = fixture
            .post_raw(
                "/api/read/turnIndex",
                json!({ "threadId": "missing-thread-id" }),
                true,
            )
            .await;
        assert_eq!(empty_idx_res.status(), reqwest::StatusCode::OK);
        let empty_idx_body: Value = empty_idx_res.json().await.unwrap();
        assert_eq!(empty_idx_body["ok"], json!(true));
        assert_eq!(empty_idx_body["entries"], json!([]));

        let bad_idx_res = fixture
            .post_raw("/api/read/turnIndex", json!({ "threadId": "" }), true)
            .await;
        assert_eq!(bad_idx_res.status(), reqwest::StatusCode::BAD_REQUEST);

        // 4) /api/read/turnsAround：缺锚点返回 400；按 turnSeq / turnId 查询返回经公开清洗的窗口并钳位 before/after。
        let no_anchor = fixture
            .post_raw(
                "/api/read/turnsAround",
                json!({ "threadId": agy_thread }),
                true,
            )
            .await;
        assert_eq!(no_anchor.status(), reqwest::StatusCode::BAD_REQUEST);

        let win_res = fixture
            .post_raw(
                "/api/read/turnsAround",
                json!({
                    "threadId": agy_thread,
                    "turnId": "agy-turn-0",
                    "before": 9999,
                    "after": 9999
                }),
                true,
            )
            .await;
        assert_eq!(win_res.status(), reqwest::StatusCode::OK);
        let win_body: Value = win_res.json().await.unwrap();
        assert_eq!(win_body["ok"], json!(true));
        assert_eq!(win_body["threadId"], json!(agy_thread));
        assert_eq!(win_body["totalTurns"], json!(2));
        assert_eq!(win_body["hasOlder"], json!(false));
        assert_eq!(win_body["hasNewer"], json!(false));
        let first_payload = &win_body["turns"][0]["payload"];
        assert!(first_payload.get("_secretTurnKey").is_none());
        assert_eq!(first_payload["_meta"]["keep"], json!(true));
        assert!(first_payload["items"][0].get("_secretItemKey").is_none());
        assert_eq!(first_payload["items"][0]["_meta"]["itemKeep"], json!(1));
        assert!(
            first_payload["items"][0]["content"][0]
                .get("_nativePath")
                .is_none()
        );
        let blob_id = first_payload["items"][1]["output"]["blobId"]
            .as_str()
            .expect("大输出应保留 deferOutput.blobId")
            .to_owned();

        // 验证 Claude 会话采用 ClaudeCompat 白名单清洗（保留契约键，剥离非白名单内部键）。
        let claude_win = fixture
            .post_json(
                "/api/read/turnsAround",
                json!({ "threadId": claude_thread, "turnSeq": 0 }),
            )
            .await;
        let claude_payload = &claude_win["turns"][0]["payload"];
        assert_eq!(claude_payload["_nativeUserId"], json!("u-keep"));
        assert!(claude_payload.get("_claudeInternalSecret").is_none());
        assert_eq!(
            claude_payload["items"][0]["_nativePreview"],
            json!("keep-preview")
        );
        assert!(
            claude_payload["items"][0]
                .get("_internalItemSecret")
                .is_none()
        );
        assert!(
            claude_payload["items"][0]["content"][0]
                .get("_nativePath")
                .is_none()
        );

        // 5) /api/read/hydrateOutput：空参数 400、未命中 404、命中 200 原样解压。
        let bad_hydrate = fixture
            .post_raw(
                "/api/read/hydrateOutput",
                json!({ "threadId": agy_thread, "blobId": "   " }),
                true,
            )
            .await;
        assert_eq!(bad_hydrate.status(), reqwest::StatusCode::BAD_REQUEST);

        let missing_hydrate = fixture
            .post_raw(
                "/api/read/hydrateOutput",
                json!({ "threadId": agy_thread, "blobId": "b-not-found" }),
                true,
            )
            .await;
        assert_eq!(missing_hydrate.status(), reqwest::StatusCode::NOT_FOUND);

        let ok_hydrate = fixture
            .post_raw(
                "/api/read/hydrateOutput",
                json!({ "threadId": agy_thread, "blobId": blob_id }),
                true,
            )
            .await;
        assert_eq!(ok_hydrate.status(), reqwest::StatusCode::OK);
        let hydrate_body: Value = ok_hydrate.json().await.unwrap();
        assert_eq!(hydrate_body["ok"], json!(true));
        assert_eq!(hydrate_body["threadId"], json!(agy_thread));
        assert_eq!(hydrate_body["blobId"], json!(blob_id));
        assert_eq!(hydrate_body["content"], json!(huge_output));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn mirror_generation_guards_against_stale_writes_and_deleted_resurrection() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let session_id = "claude-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        let other_id = "antigravity-other-session";

        // 1) 单调递增且按 session_id 独立隔离。
        assert_eq!(bridge.current_mirror_generation(session_id), 0);
        let g1 = bridge.next_mirror_generation_for(session_id, MirrorGenerationKind::Content);
        let g2 = bridge.next_mirror_generation_for(session_id, MirrorGenerationKind::Content);
        let g_other = bridge.next_mirror_generation_for(other_id, MirrorGenerationKind::Content);
        assert_eq!(g1, 1);
        assert_eq!(g2, 2);
        assert_eq!(g_other, 1);
        assert_eq!(bridge.current_mirror_generation(session_id), 2);

        // 2) 新代次先写盘，滞后旧代次必须被跳过且绝不覆盖新内容。
        let mut meta_v2 = sample_meta(session_id, "claude");
        meta_v2.title = "最新标题-v2".into();
        assert!(
            commit_turns_via_primary(
                &bridge,
                g2,
                meta_v2,
                vec![
                    sample_turn_with_output(0, "第一轮最新问题", "v2-output"),
                    sample_turn_with_output(1, "第二轮最新问题", "v2-output-2"),
                ],
            )
            .await,
            "当前最新代次 g2 应当落盘成功"
        );

        let mut meta_v1 = sample_meta(session_id, "claude");
        meta_v1.title = "过期旧标题-v1".into();
        assert!(
            !commit_turns_via_primary(
                &bridge,
                g1,
                meta_v1,
                vec![sample_turn_with_output(0, "过期旧问题", "v1-output")],
            )
            .await,
            "过时代次 g1 必须跳过，绝不覆盖 g2"
        );

        let stored_meta = bridge
            .get_session_meta(session_id.into())
            .await
            .unwrap()
            .expect("会话元数据应存在");
        assert_eq!(stored_meta.title, "最新标题-v2");
        assert_eq!(stored_meta.turn_count, 2);
        let idx = bridge.list_user_index(session_id.into()).await.unwrap();
        assert_eq!(idx.len(), 2);
        assert_eq!(idx[0].user_preview, "第一轮最新问题");

        // 3) 删除后滞后旧提交绝不能复活已删除会话。
        let g_stale_save =
            bridge.next_mirror_generation_for(session_id, MirrorGenerationKind::Content);
        let g_delete = bridge.next_mirror_generation_for(session_id, MirrorGenerationKind::Delete);
        assert_eq!(g_stale_save, 3);
        assert_eq!(g_delete, 4);
        assert!(
            bridge
                .commit_delete_session_sync(g_delete, session_id)
                .await
                .unwrap(),
            "最新删除代次应级联清理 4 张表"
        );
        assert_eq!(
            bridge.get_session_meta(session_id.into()).await.unwrap(),
            None
        );

        let huge = "Z".repeat(DEFAULT_DEFER_OUTPUT_BYTES + 128);
        assert!(
            !commit_turns_via_primary(
                &bridge,
                g_stale_save,
                sample_meta(session_id, "claude"),
                vec![sample_turn_with_output(0, "企图复活", &huge)],
            )
            .await,
            "删除后的滞后旧提交必须跳过，绝不复活已删会话"
        );
        assert_session_cleared(&bridge, session_id).await;

        // 4) 滞后惰性导入（expected_generation 落后于最新删除代次）同样绝不复活已删会话。
        assert!(
            !bridge
                .lazy_import_if_missing(
                    0,
                    sample_meta(session_id, "claude"),
                    json!({ "turns": [sample_turn_with_output(0, "滞后惰性导入", "x")] })
                )
                .await
                .unwrap(),
            "代次已推进后的滞后惰性导入必须跳过"
        );
        assert_eq!(
            bridge.get_session_meta(session_id.into()).await.unwrap(),
            None
        );

        // 5) 过时删除代次绝不能误删较新的保存。
        let g_old_del = bridge.next_mirror_generation_for(other_id, MirrorGenerationKind::Delete);
        let g_new_save = bridge.next_mirror_generation_for(other_id, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(
                &bridge,
                g_new_save,
                sample_meta(other_id, "antigravity"),
                vec![sample_turn_with_output(0, "存活新会话", "ok")],
            )
            .await
        );
        assert!(
            !bridge
                .commit_delete_session_sync(g_old_del, other_id)
                .await
                .unwrap(),
            "过期删除代次必须跳过，不得误删新保存"
        );
        assert!(
            bridge
                .get_session_meta(other_id.into())
                .await
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn lazy_import_end_to_end_for_legacy_claude_and_antigravity_sessions() {
        let dir = tempfile::tempdir().unwrap();

        let claude_uuid = "11111111-2222-4333-8444-555555555555";
        let claude_thread = format!("claude-{claude_uuid}");
        let deleted_claude_uuid = "22222222-3333-4444-8555-666666666666";
        let deleted_claude_thread = format!("claude-{deleted_claude_uuid}");
        let agy_thread = "antigravity-legacy-e2e-1";

        let claude_huge = format!(
            "CLAUDE-HEAD\n{}\nCLAUDE-TAIL",
            "claude-output-chunk-0123456789\n".repeat(220)
        );
        assert!(claude_huge.len() > DEFAULT_DEFER_OUTPUT_BYTES);
        let agy_huge = format!(
            "AGY-HEAD\n{}\nAGY-TAIL",
            "agy-output-chunk-9876543210\n".repeat(220)
        );
        assert!(agy_huge.len() > DEFAULT_DEFER_OUTPUT_BYTES);

        // 1) 在创建 HarnessController / session-store.db 之前，模拟升级前遗留的
        //    harness.db 元数据与侧文件 `{id}.json`（冷态未读盘）。
        // 标记为历史发现冷会话：既覆盖未加载侧文件惰性导入，又避免单测里 `claude.attach` 触发 `reconnect()` 派生子进程。
        let mut active_claude = legacy_claude_conv(
            &claude_thread,
            claude_uuid,
            "E:/workspace/demo",
            "旧版 Claude 历史会话",
            1_700_000_005_000,
        );
        active_claude["spentRequests"] = json!({
            "retired-req-1": { "inputTokens": 400, "outputTokens": 100 }
        });
        let mut deleted_claude = legacy_claude_conv(
            &deleted_claude_thread,
            deleted_claude_uuid,
            "E:/workspace/demo",
            "已删除旧 Claude 会话",
            1_700_000_001_000,
        );
        deleted_claude["config"] = json!({});
        deleted_claude["deleted"] = json!(true);
        deleted_claude.as_object_mut().unwrap().remove("discovered");
        write_domain_conversations(
            dir.path(),
            crate::storage::Domain::Claude,
            vec![
                (&claude_thread, active_claude),
                (&deleted_claude_thread, deleted_claude),
            ],
        );

        let mut legacy_agy = legacy_agy_conv(
            agy_thread,
            "agy-native-1",
            "旧版 Antigravity 历史会话",
            1_700_000_010_000,
            1_700_000_015_000,
        );
        // 注入单步上下文窗口占用 `tokenUsage`，反向验证导出载荷绝不会误把上下文占用塞入历史累计账本。
        legacy_agy["tokenUsage"] = json!({
            "last": { "totalTokens": 999_999, "inputTokens": 999_000, "outputTokens": 999 },
            "modelContextWindow": 1_000_000
        });
        write_domain_conversations(
            dir.path(),
            crate::storage::Domain::Antigravity,
            vec![(agy_thread, legacy_agy)],
        );

        let mut cu0 = user_message_item("cu-0", "Claude 历史提问一");
        cu0["_nativePreview"] = json!("keep-preview");
        cu0["_internalOnly"] = json!("strip-me");
        let mut c_turn_0 = sample_turn(
            "claude-legacy-turn-0",
            Some(1_700_000_001_000),
            vec![
                cu0,
                command_execution_item("cc-0", "output", &claude_huge, false),
            ],
        );
        c_turn_0["_nativeUserId"] = json!("native-user-keep");
        c_turn_0["_claudeInternalSecret"] = json!("must-be-stripped");
        c_turn_0["_metricsRequests"] = json!({
            "req-c0": { "inputTokens": 1_200, "cachedInputTokens": 300, "outputTokens": 250 }
        });
        let c_turn_1 = sample_turn(
            "claude-legacy-turn-1",
            Some(1_700_000_004_000),
            vec![user_message_item("cu-1", "Claude 历史提问二")],
        );
        write_sidecar_turns(
            dir.path(),
            "claude-session-turns",
            &claude_thread,
            &[c_turn_0, c_turn_1],
        );

        let mut a_turn_0 = sample_turn(
            "agy-turn-0",
            Some(1_700_000_011_000),
            vec![user_message_item("au-0", "Agy 历史提问一")],
        );
        a_turn_0["_agyUsageIncomplete"] = json!(true);
        a_turn_0["_acpUsage"] = acp_usage(250, 200, 50, 50, 10, 300, 1_700_000_011_500);
        let mut a_turn_1 = sample_turn(
            "agy-turn-1",
            Some(1_700_000_014_000),
            vec![
                user_message_item("au-1", "Agy 历史提问二"),
                command_execution_item("ac-1", "output", &agy_huge, false),
            ],
        );
        a_turn_1["_agyPrivateKey"] = json!("must-be-stripped");
        a_turn_1["_meta"] = json!({ "keep": "ok" });
        a_turn_1["_acpUsage"] = acp_usage(800, 500, 300, 200, 40, 1_000, 1_700_000_014_500);
        write_sidecar_turns(
            dir.path(),
            "antigravity-session-turns",
            agy_thread,
            &[a_turn_0, a_turn_1],
        );

        // 2) 启动控制器：冷启动阶段不应把旧会话提前写入 session-store.db。
        let fixture = ReadonlyWebFixture::start(
            dir.path(),
            "lazy-device",
            "惰性导入测试设备",
            "lazy-device-token",
        )
        .await;
        let store = fixture.controller.engines.session_store();
        assert_eq!(
            store.get_session_meta(claude_thread.clone()).await.unwrap(),
            None
        );
        assert_eq!(
            store.get_session_meta(agy_thread.into()).await.unwrap(),
            None
        );

        // 3) Claude 旧会话：turnIndex 触发按需惰性导入 → turnsAround 返回清洗后窗口 → hydrateOutput 完整解压。
        let claude_idx = fixture
            .post_json("/api/read/turnIndex", json!({ "threadId": claude_thread }))
            .await;
        assert_eq!(claude_idx["ok"], json!(true));
        assert_eq!(claude_idx["entries"].as_array().map(Vec::len), Some(2));
        assert_eq!(
            claude_idx["entries"][0]["userPreview"],
            json!("Claude 历史提问一")
        );
        assert_eq!(claude_idx["entries"][0]["hasDeferredOutput"], json!(true));
        assert_eq!(
            claude_idx["entries"][1]["userPreview"],
            json!("Claude 历史提问二")
        );
        assert_eq!(claude_idx["entries"][1]["hasDeferredOutput"], json!(false));

        let claude_win = fixture
            .post_json(
                "/api/read/turnsAround",
                json!({ "threadId": claude_thread, "turnSeq": 0, "before": 0, "after": 0 }),
            )
            .await;
        assert_eq!(claude_win["ok"], json!(true));
        assert_eq!(claude_win["totalTurns"], json!(2));
        assert_eq!(claude_win["hasNewer"], json!(true));
        let c_turn0 = &claude_win["turns"][0]["payload"];
        assert_eq!(c_turn0["_nativeUserId"], json!("native-user-keep"));
        assert!(c_turn0.get("_claudeInternalSecret").is_none());
        assert_eq!(c_turn0["items"][0]["_nativePreview"], json!("keep-preview"));
        assert!(c_turn0["items"][0].get("_internalOnly").is_none());
        assert_eq!(
            c_turn0["items"][0]["messageMetadata"]["turnId"],
            json!("claude-legacy-turn-0")
        );
        assert_eq!(
            c_turn0["items"][0]["messageMetadata"]["messageId"],
            json!("cu-0")
        );
        assert_eq!(c_turn0["items"][1]["output"]["deferred"], json!(true));
        let claude_blob_id = c_turn0["items"][1]["output"]["blobId"]
            .as_str()
            .expect("Claude 大输出应拆离 blobId")
            .to_owned();

        let claude_hydrated = fixture
            .post_json(
                "/api/read/hydrateOutput",
                json!({ "threadId": claude_thread, "blobId": claude_blob_id }),
            )
            .await;
        assert_eq!(claude_hydrated["ok"], json!(true));
        assert_eq!(claude_hydrated["content"], json!(claude_huge));

        // 已删除的旧 Claude 会话绝不触发惰性导入。
        let del_idx = fixture
            .post_json(
                "/api/read/turnIndex",
                json!({ "threadId": deleted_claude_thread }),
            )
            .await;
        assert_eq!(del_idx["ok"], json!(true));
        assert_eq!(del_idx["entries"], json!([]));
        assert_eq!(
            store.get_session_meta(deleted_claude_thread).await.unwrap(),
            None
        );

        // 4) Antigravity 旧会话：turnIndex 触发按需惰性导入 → turnsAround（按 turnId）→ hydrateOutput。
        let agy_idx = fixture
            .post_json("/api/read/turnIndex", json!({ "threadId": agy_thread }))
            .await;
        assert_eq!(agy_idx["ok"], json!(true));
        assert_eq!(agy_idx["entries"].as_array().map(Vec::len), Some(2));
        assert_eq!(
            agy_idx["entries"][0]["userPreview"],
            json!("Agy 历史提问一")
        );
        assert_eq!(agy_idx["entries"][0]["hasDeferredOutput"], json!(false));
        assert_eq!(
            agy_idx["entries"][1]["userPreview"],
            json!("Agy 历史提问二")
        );
        assert_eq!(agy_idx["entries"][1]["hasDeferredOutput"], json!(true));

        let agy_meta = store
            .get_session_meta(agy_thread.into())
            .await
            .unwrap()
            .expect("Antigravity 会话元数据应已惰性落盘");
        assert_eq!(agy_meta.backend, "antigravity");
        assert_eq!(agy_meta.turn_count, 2);

        let agy_win = fixture
            .post_json(
                "/api/read/turnsAround",
                json!({ "threadId": agy_thread, "turnId": "agy-turn-1", "before": 0, "after": 0 }),
            )
            .await;
        assert_eq!(agy_win["ok"], json!(true));
        assert_eq!(agy_win["anchorTurnSeq"], json!(1));
        assert_eq!(agy_win["hasOlder"], json!(true));
        assert_eq!(agy_win["hasNewer"], json!(false));
        let a_turn1 = &agy_win["turns"][0]["payload"];
        assert!(a_turn1.get("_agyPrivateKey").is_none());
        assert_eq!(a_turn1["_meta"]["keep"], json!("ok"));
        assert_eq!(a_turn1["items"][1]["output"]["deferred"], json!(true));
        let agy_blob_id = a_turn1["items"][1]["output"]["blobId"]
            .as_str()
            .expect("Antigravity 大输出应拆离 blobId")
            .to_owned();

        let agy_hydrated = fixture
            .post_json(
                "/api/read/hydrateOutput",
                json!({ "threadId": agy_thread, "blobId": agy_blob_id }),
            )
            .await;
        assert_eq!(agy_hydrated["ok"], json!(true));
        assert_eq!(agy_hydrated["content"], json!(agy_huge));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn claude_flush_mirrors_metadata_only_updates_and_persist_locked_mirrors_non_shared() {
        let dir = tempfile::tempdir().unwrap();
        let shared_uuid = "aaaaaaaa-1111-4222-8333-444444444444";
        let shared_id = format!("claude-{shared_uuid}");
        let cold_uuid = "bbbbbbbb-1111-4222-8333-555555555555";
        let cold_id = format!("claude-{cold_uuid}");
        let non_shared_uuid = "cccccccc-1111-4222-8333-666666666666";
        let non_shared_id = format!("claude-{non_shared_uuid}");

        let mut shared_conv = legacy_claude_conv(
            &shared_id,
            shared_uuid,
            "E:/workspace/demo",
            "共享会话初始标题",
            1_700_000_001_000,
        );
        shared_conv["lastTurnStatus"] = json!("inProgress");
        shared_conv["spentRequests"] = json!({});

        let mut cold_conv = legacy_claude_conv(
            &cold_id,
            cold_uuid,
            "E:/workspace/demo",
            "未加载冷会话",
            1_700_000_001_000,
        );
        cold_conv["lastTurnStatus"] = json!("completed");

        let mut non_shared_conv = legacy_claude_conv(
            &non_shared_id,
            non_shared_uuid,
            "E:/workspace/demo",
            "非共享旧版会话",
            1_700_000_001_000,
        );
        non_shared_conv["resumed"] = json!(false);
        non_shared_conv["discovered"] = json!(false);
        non_shared_conv["shared"] = json!(false);

        write_domain_conversations(
            dir.path(),
            crate::storage::Domain::Claude,
            vec![
                (&shared_id, shared_conv),
                (&cold_id, cold_conv),
                (&non_shared_id, non_shared_conv),
            ],
        );
        write_sidecar_turns(
            dir.path(),
            "claude-session-turns",
            &shared_id,
            &[sample_turn(
                "shared-t0",
                Some(1_700_000_000_500),
                vec![user_message_item("su-0", "共享首轮提问")],
            )],
        );
        write_sidecar_turns(
            dir.path(),
            "claude-session-turns",
            &cold_id,
            &[sample_turn(
                "cold-t0",
                None,
                vec![user_message_item("cu-0", "冷会话历史")],
            )],
        );

        let bridge = Arc::new(SessionStoreBridge::open_in_dir(dir.path()).unwrap());
        let claude =
            crate::claude::Claude::new_with_session_store(dir.path(), Arc::clone(&bridge)).unwrap();

        assert_eq!(claude.test_is_turns_loaded(&shared_id), Some(true));
        assert_eq!(
            claude.test_is_turns_loaded(&cold_id),
            Some(false),
            "冷会话启动后必须保持未加载状态"
        );

        // 路径 A-1：共享会话经 change_lazy 仅更新 title（完全不触碰 turns），
        // 随后 flush() 必须将其镜像入 session-store.db 且绝不唤醒未加载冷会话读盘。
        claude
            .test_change_lazy_update_title(&shared_id, "共享会话仅改元数据")
            .await
            .unwrap();
        claude.flush().await.unwrap();
        wait_for_session_meta(
            &bridge,
            &shared_id,
            "路径 A-1：flush 未能镜像仅修改 title 的共享会话",
            |m| m.title == "共享会话仅改元数据" && m.turn_count == 1,
        )
        .await;
        assert_eq!(
            claude.test_is_turns_loaded(&cold_id),
            Some(false),
            "flush 绝不能唤醒未加载冷会话读盘"
        );
        assert_eq!(
            bridge.get_session_meta(cold_id.clone()).await.unwrap(),
            None
        );

        // 路径 A-2：change_lazy 再次更新标题后，另一会话先调用 change() 顺带将主存档落盘
        // （导致 flush 中 saved.prepare 返回 Ok(None)），后续 flush() 仍须补齐镜像不丢失元数据更新。
        claude
            .test_change_lazy_update_title(&shared_id, "共享会话二次改元数据")
            .await
            .unwrap();
        claude
            .test_change_conversation_title(&cold_id, "冷会话仅改标题")
            .await
            .unwrap();
        claude.flush().await.unwrap();
        wait_for_session_meta(
            &bridge,
            &shared_id,
            "路径 A-2：主存档被其他 change 顺带落盘后，flush 仍须补齐待镜像会话的元数据",
            |m| m.title == "共享会话二次改元数据" && m.turn_count == 1,
        )
        .await;
        assert_eq!(
            claude.test_is_turns_loaded(&cold_id),
            Some(false),
            "冷会话仅改标题后也不得被唤醒读盘"
        );
        assert_eq!(
            bridge.get_session_meta(cold_id.clone()).await.unwrap(),
            None,
            "尚未惰性导入的冷会话仅改标题时绝不得插入空壳 session_meta 阻断后续惰性导入"
        );

        // 路径 A-3：已惰性导入的冷会话（内存 turns 仍未加载）再次修改标题时，
        // 必须同步更新 session-store.db 的 session_meta（保留 turn_count）且仍不唤醒冷会话读盘。
        let (cold_meta, cold_payload) = claude
            .export_session_store_snapshot(&cold_id)
            .await
            .expect("冷会话只读导出应成功");
        let cold_gen = bridge.current_mirror_generation(&cold_id);
        assert!(
            bridge
                .lazy_import_if_missing(cold_gen, cold_meta, cold_payload)
                .await
                .unwrap()
        );
        assert_eq!(
            claude.test_is_turns_loaded(&cold_id),
            Some(false),
            "只读导出冷会话不得唤醒内存 turns"
        );
        claude
            .test_change_conversation_title(&cold_id, "冷会话已导入后重命名")
            .await
            .unwrap();
        let cold_updated = wait_for_session_meta(
            &bridge,
            &cold_id,
            "路径 A-3：已惰性导入的冷会话改标题后未能同步更新 session_meta",
            |m| m.title == "冷会话已导入后重命名",
        )
        .await;
        assert_eq!(
            cold_updated.turn_count, 1,
            "冷会话仅改元数据须保留既有 turn_count"
        );
        assert_eq!(
            claude.test_is_turns_loaded(&cold_id),
            Some(false),
            "已导入冷会话同步元数据更新后仍不得被唤醒读盘"
        );

        // 路径 B：非共享会话（shared == false）直接锁内修改 saved 后调 persist_locked（无 begin()、无侧文件），
        // 必须通过快照对比纳入 mirror_ids 并实时镜像入 session-store.db。
        claude
            .test_persist_locked_non_shared(
                &non_shared_id,
                sample_turn(
                    "ns-turn-0",
                    Some(1_700_000_002_000),
                    vec![user_message_item("nsu-0", "非共享会话首轮问题")],
                ),
                json!({ "inputTokens": 999_000, "outputTokens": 999, "totalTokens": 999_999 }),
                "非共享会话已更新",
            )
            .await
            .unwrap();

        let ns_meta = wait_for_session_meta(
            &bridge,
            &non_shared_id,
            "路径 B：非共享会话 persist_locked 未能镜像入 session-store.db",
            |m| m.title == "非共享会话已更新",
        )
        .await;
        assert_eq!(ns_meta.turn_count, 1);
        let idx = bridge.list_user_index(non_shared_id.clone()).await.unwrap();
        assert_eq!(idx.len(), 1);
        assert_eq!(idx[0].user_preview, "非共享会话首轮问题");
    }

    #[tokio::test]
    async fn turns_around_projects_claude_and_antigravity_displayed_turns_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let fixture = ReadonlyWebFixture::start(
            dir.path(),
            "proj-device",
            "展示投影测试设备",
            "proj-device-token",
        )
        .await;
        let store = fixture.controller.engines.session_store();

        // 1) 写入含隐藏 statusOnly 通知、可见 schedule 通知与时间戳的 Claude 轮次。
        let claude_thread = "claude-33333333-4444-4555-8666-777777777777";
        let mut cu0 = user_message_item("cu-0", "帮我设个定时提醒");
        cu0["sentAtMs"] = json!(1_700_000_100_000i64);
        let mut claude_t0 = sample_turn(
            "claude-proj-t0",
            Some(1_700_000_100_000),
            vec![
                cu0,
                json!({
                    "id": "ctrl-hidden",
                    "type": "claudeTaskNotification",
                    "statusOnly": true,
                    "kind": "schedule",
                    "text": "不应展示的内部控制通知"
                }),
                json!({
                    "id": "sched-visible",
                    "type": "claudeTaskNotification",
                    "statusOnly": false,
                    "kind": "schedule",
                    "text": "定时任务已触发"
                }),
            ],
        );
        claude_t0["_nativeUserId"] = json!("nu-keep-1");
        claude_t0["_claudeInternalSecret"] = json!("strip-me");
        let g_claude =
            store.next_mirror_generation_for(claude_thread, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(
                store,
                g_claude,
                sample_meta(claude_thread, "claude"),
                vec![claude_t0],
            )
            .await
        );

        // 2) 写入含子代理 _agySubagentNativeId、_agyCheckpoints、pendingSteering 与 GOAL_COMPLETE 哨兵的 AGY 轮次。
        let agy_thread = "antigravity-proj-parent";
        let mut agy_meta = sample_meta(agy_thread, "antigravity");
        agy_meta.native_id = "proj-parent".into();
        let mut au0 = user_message_item("au-0", "完成自动目标");
        au0["sentAtMs"] = json!(1_700_000_200_000i64);
        let mut agy_t0 = sample_turn(
            "agy-proj-t0",
            None,
            vec![
                au0,
                json!({
                    "id": "sub-0",
                    "type": "collabAgentToolCall",
                    "startedAtMs": 1_700_000_202_000i64,
                    "_agySubagentNativeId": "agy-child-native-42"
                }),
                json!({
                    "id": "am-0",
                    "type": "agentMessage",
                    "pendingSteering": true,
                    "completedAtMs": 1_700_000_205_000i64,
                    "text": "任务已全部完成。\n<!-- GOAL_COMPLETE -->"
                }),
            ],
        );
        agy_t0["turnStartedAtMs"] = json!(1_700_000_200_000i64);
        agy_t0["turnCompletedAtMs"] = json!(1_700_000_205_000i64);
        agy_t0["_agyPrivateSecret"] = json!("strip-me");
        agy_t0["_agyCheckpoints"] = json!([{
            "id": "cp-step-3",
            "type": "checkpoint",
            "nativeCheckpointStep": 3,
            "recordedAtMs": 1_700_000_201_500i64
        }]);
        let g_agy = store.next_mirror_generation_for(agy_thread, MirrorGenerationKind::Content);
        assert!(commit_turns_via_primary(store, g_agy, agy_meta, vec![agy_t0]).await);

        // 验证 Claude turnsAround 展示投影。
        let claude_res = fixture
            .post_json(
                "/api/read/turnsAround",
                json!({ "threadId": claude_thread, "turnSeq": 0 }),
            )
            .await;
        let claude_turn = &claude_res["turns"][0]["payload"];
        assert_eq!(claude_turn["_nativeUserId"], json!("nu-keep-1"));
        assert!(claude_turn.get("_claudeInternalSecret").is_none());
        let claude_items = claude_turn["items"].as_array().expect("items 应为数组");
        assert!(
            claude_items.iter().all(|item| item["id"] != "ctrl-hidden"),
            "statusOnly=true 的隐藏 claudeTaskNotification 必须被过滤"
        );
        assert!(
            claude_items
                .iter()
                .any(|item| item["id"] == "sched-visible"),
            "可见 schedule 通知必须保留"
        );
        assert_eq!(
            claude_items[0]["messageMetadata"],
            json!({ "turnId": "claude-proj-t0", "messageId": "cu-0", "editable": false })
        );

        // 验证 Antigravity turnsAround 展示投影。
        let agy_res = fixture
            .post_json(
                "/api/read/turnsAround",
                json!({ "threadId": agy_thread, "turnSeq": 0 }),
            )
            .await;
        let agy_turn = &agy_res["turns"][0]["payload"];
        assert!(agy_turn.get("_agyPrivateSecret").is_none());
        assert!(agy_turn.get("_agyCheckpoints").is_none());
        let agy_items = agy_turn["items"].as_array().expect("items 应为数组");
        let user_item = agy_items
            .iter()
            .find(|item| item["id"] == "au-0")
            .expect("应保留 userMessage");
        assert_eq!(
            user_item["messageMetadata"],
            json!({ "turnId": "agy-proj-t0", "messageId": "au-0", "editable": false })
        );
        let cp_item = agy_items
            .iter()
            .find(|item| item["id"] == "cp-step-3")
            .expect("checkpoints::display 应将检查点合并入 items");
        assert_eq!(cp_item["beforeItemId"], json!("sub-0"));
        let sub_item = agy_items
            .iter()
            .find(|item| item["id"] == "sub-0")
            .expect("应保留子代理卡片");
        assert!(sub_item.get("_agySubagentNativeId").is_none());
        assert!(
            sub_item["agentThreadId"]
                .as_str()
                .is_some_and(|tid| tid.contains("agy-child-native-42")),
            "subagents::decorate_turn_with_native 必须保留可点击 agentThreadId"
        );
        let agent_item = agy_items
            .iter()
            .find(|item| item["id"] == "am-0")
            .expect("应保留正文回复");
        assert!(agent_item.get("pendingSteering").is_none());
        assert!(
            !agent_item["text"]
                .as_str()
                .unwrap_or_default()
                .contains("GOAL_COMPLETE"),
            "goalCompleted 投影必须剥离 GOAL_COMPLETE 哨兵"
        );
        assert!(
            agy_items.iter().any(|item| item["type"] == "goalCompleted"),
            "非运行态轮次必须补齐 goalCompleted 事件项"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn antigravity_metadata_only_persist_and_concurrent_cold_lazy_import_singleflight() {
        let dir = tempfile::tempdir().unwrap();
        let agy_thread = "antigravity-meta-sync-cold-1";
        write_domain_conversations(
            dir.path(),
            crate::storage::Domain::Antigravity,
            vec![(
                agy_thread,
                legacy_agy_conv(
                    agy_thread,
                    "agy-native-orig",
                    "冷态 AGY 初始标题",
                    1_700_000_000_000,
                    1_700_000_005_000,
                ),
            )],
        );
        write_sidecar_turns(
            dir.path(),
            "antigravity-session-turns",
            agy_thread,
            &[
                sample_turn_with_output(0, "冷态 AGY 第一轮", "ok-0"),
                sample_turn_with_output(1, "冷态 AGY 第二轮", "ok-1"),
            ],
        );

        let fixture =
            ReadonlyWebFixture::start(dir.path(), "sf-device", "单飞测试设备", "sf-device-token")
                .await;
        let store = fixture.controller.engines.session_store();
        assert_eq!(
            fixture
                .controller
                .engines
                .antigravity()
                .test_is_turns_loaded(agy_thread),
            Some(false),
            "启动后冷态 AGY 会话正文应保持未加载"
        );

        // 1) 并发 8 个冷读请求同时打向同一未导入冷会话：经单飞去重安全导入并全部成功返回 2 轮目录。
        let mut handles = Vec::new();
        for _ in 0..8 {
            let client = fixture.client.clone();
            let url = format!("{}/api/read/turnIndex", fixture.server.origin);
            let origin = fixture.server.origin.clone();
            let cookie = fixture.cookie.clone();
            handles.push(tokio::spawn(async move {
                client
                    .post(url)
                    .header("Origin", origin)
                    .header("Cookie", cookie)
                    .json(&json!({ "threadId": agy_thread }))
                    .send()
                    .await
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap()
            }));
        }
        for handle in handles {
            let body = handle.await.unwrap();
            assert_eq!(body["ok"], json!(true));
            assert_eq!(body["entries"].as_array().map(Vec::len), Some(2));
        }
        assert!(
            store.inner.lazy_import_gates.lock().unwrap().is_empty(),
            "全部并发冷读完成后，单飞租约槽位必须自动回收清零"
        );

        // 2) touched_turn_id == None 元数据变更（重命名 + 换绑 native_id + 改模型）：
        //    不唤醒冷会话读盘，但即时同步更新 session-store.db 中的 session_meta 并保留 turn_count=2。
        fixture
            .controller
            .engines
            .antigravity()
            .test_persist_metadata_only(
                agy_thread,
                Some("重命名后的AGY"),
                Some("agy-native-rebound"),
                Some("gemini-4-neon"),
            )
            .await
            .unwrap();

        let meta = wait_for_session_meta(
            store,
            agy_thread,
            "touched_turn_id == None 元数据修改超时未同步到 session-store.db",
            |m| m.title == "重命名后的AGY" && m.native_id == "agy-native-rebound",
        )
        .await;
        assert_eq!(meta.turn_count, 2, "仅改元数据时必须保留既有 turn_count");
        assert_eq!(
            fixture
                .controller
                .engines
                .antigravity()
                .test_is_turns_loaded(agy_thread),
            Some(false),
            "元数据同步绝不得唤醒冷会话读盘"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn r01_incremental_mirror_only_writes_modified_last_turn_and_coalesces_dirty_turns() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = Arc::new(SessionStoreBridge::open_in_dir(dir.path()).unwrap());

        let sid = "claude-22222222-2222-4222-8222-222222222222";
        let initial_turns: Vec<Value> = (0..12usize)
            .map(|i| {
                let big = format!("claude-turn-{i}-big-output-").repeat(260);
                sample_turn(
                    &format!("turn-{i}"),
                    Some(1_700_000_000_000_i64 + (i as i64) * 1000),
                    vec![
                        user_message_item(&format!("u-{i}"), &format!("提问 {i}")),
                        command_execution_item(&format!("cmd-{i}"), "aggregatedOutput", &big, true),
                    ],
                )
            })
            .collect();

        // 写入旧会话元数据与侧文件，再启动 Claude 实例并通过真实保存链路触发首次入库。
        write_sidecar_turns(dir.path(), "claude-session-turns", sid, &initial_turns);
        let mut conv = legacy_claude_conv(
            sid,
            "22222222-2222-4222-8222-222222222222",
            &dir.path().to_string_lossy(),
            "R01 增量镜像验证",
            1_700_000_012_000,
        );
        conv["config"] = json!({});
        write_domain_conversations(
            dir.path(),
            crate::storage::Domain::Claude,
            vec![(sid, conv)],
        );

        let claude =
            crate::claude::Claude::new_with_session_store(dir.path(), bridge.clone()).unwrap();

        // 首次修改并保存：触发首次建库对齐全部 12 轮。
        claude
            .test_replace_turns_and_save(sid, initial_turns.clone())
            .await
            .unwrap();
        let gen_init = bridge.expected_content_generation(sid);
        assert!(
            bridge
                .wait_for_content_generation(sid, gen_init, std::time::Duration::from_secs(3))
                .await
        );
        let init_rep = bridge
            .test_last_incremental_report(sid)
            .expect("首次对齐应记录增量报告");
        assert_eq!(init_rep.written_turns, 12);
        assert_eq!(init_rep.compression_calls, 12);

        // 1) 只修改最后一轮小字段（未新增大输出）：写库轮次数必须为 1，压缩调用次数必须为 0！
        claude
            .test_mutate_turn_and_save(sid, 11, |turn| {
                turn["items"].as_array_mut().unwrap().push(json!({
                    "id": "a-11-small",
                    "type": "agentMessage",
                    "text": "仅改最后一轮简短结论"
                }));
            })
            .await
            .unwrap();
        let gen_small = bridge.expected_content_generation(sid);
        assert!(
            bridge
                .wait_for_content_generation(sid, gen_small, std::time::Duration::from_secs(3))
                .await
        );
        let small_rep = bridge.test_last_incremental_report(sid).unwrap();
        assert_eq!(
            small_rep.written_turns, 1,
            "只改最后一轮时写库轮次数必须为 1"
        );
        assert_eq!(
            small_rep.compression_calls, 0,
            "未新增大输出时压缩调用次数必须为 0"
        );
        assert_eq!(small_rep.written_blobs, 0);
        assert_eq!(small_rep.skipped_existing_blobs, 1);

        // 2) 只修改最后一轮并新增 1 个大输出：写库轮次数必须为 1，压缩调用次数必须为 1！
        let added_big = "last-turn-added-huge-output-".repeat(260);
        let added_big_clone = added_big.clone();
        claude
            .test_mutate_turn_and_save(sid, 11, move |turn| {
                turn["items"]
                    .as_array_mut()
                    .unwrap()
                    .push(command_execution_item(
                        "cmd-11-added",
                        "aggregatedOutput",
                        &added_big_clone,
                        true,
                    ));
            })
            .await
            .unwrap();
        let gen_added = bridge.expected_content_generation(sid);
        assert!(
            bridge
                .wait_for_content_generation(sid, gen_added, std::time::Duration::from_secs(3))
                .await
        );
        let added_rep = bridge.test_last_incremental_report(sid).unwrap();
        assert_eq!(
            added_rep.written_turns, 1,
            "只改最后一轮时写库轮次数必须为 1"
        );
        assert_eq!(
            added_rep.compression_calls, 1,
            "只新增 1 个大输出时压缩调用次数必须为 1"
        );
        assert_eq!(added_rep.written_blobs, 1);
        assert_eq!(added_rep.skipped_existing_blobs, 1);

        // 3a) ARCH-R02 阶段 B：连续两次保存走 SQLite 单一写入者同步直写，每次均仅增量写出修改的那 1 轮且即时落盘。
        claude
            .test_mutate_turn_and_save(sid, 3, |turn| {
                turn["items"][0]["content"][0]["text"] = json!("合流修改-第3轮");
            })
            .await
            .unwrap();
        assert_eq!(
            bridge
                .test_last_incremental_report(sid)
                .unwrap()
                .written_turns,
            1
        );
        claude
            .test_mutate_turn_and_save(sid, 11, |turn| {
                turn["items"][0]["content"][0]["text"] = json!("合流修改-第11轮");
            })
            .await
            .unwrap();
        assert_eq!(
            bridge
                .test_last_incremental_report(sid)
                .unwrap()
                .written_turns,
            1
        );
        let idx = bridge.list_user_index(sid.into()).await.unwrap();
        assert_eq!(idx[3].user_preview, "合流修改-第3轮");
        assert_eq!(idx[11].user_preview, "合流修改-第11轮");

        // 3b) 并发同步提交乱序超车时（较早代次 g_c1 晚于较新代次 g_c2 到达），
        //     被跳过的旧代次脏轮次必须暂存至 deferred_dirty 并在下一次同步提交 g_c3 时自动前置合入（written_turns == 2），绝不丢脏！
        let base_turns = bridge
            .load_session_turns_hydrated_blocking(sid)
            .unwrap()
            .unwrap();
        let mut turns_step1 = base_turns.clone();
        turns_step1[4]["items"][0]["content"][0]["text"] = json!("超车暂存-第4轮");
        let g_c1 = bridge.next_mirror_generation_for(sid, MirrorGenerationKind::Content);

        let mut turns_step2 = turns_step1.clone();
        turns_step2[9]["items"][0]["content"][0]["text"] = json!("先行提交-第9轮");
        let g_c2 = bridge.next_mirror_generation_for(sid, MirrorGenerationKind::Content);

        // g_c2 先行落盘，随后滞后到达的 g_c1 被跳过但把 dirty1(idx=4) 暂存进 deferred_dirty。
        assert!(
            commit_dirty_index(
                &bridge,
                g_c2,
                sid,
                turns_step2.clone(),
                9,
                turns_step2.len()
            )
            .await
        );
        assert!(
            !commit_dirty_index(&bridge, g_c1, sid, turns_step1, 4, base_turns.len()).await,
            "滞后到达的 g_c1 应跳过写库并将未落盘脏下标暂存"
        );

        let mut turns_step3 = turns_step2;
        turns_step3[10]["items"][0]["content"][0]["text"] = json!("吸收合流-第10轮");
        let g_c3 = bridge.next_mirror_generation_for(sid, MirrorGenerationKind::Content);
        assert!(
            commit_dirty_index(
                &bridge,
                g_c3,
                sid,
                turns_step3.clone(),
                10,
                turns_step3.len()
            )
            .await
        );
        let coalesced_rep = bridge.test_last_incremental_report(sid).unwrap();
        assert_eq!(
            coalesced_rep.written_turns, 2,
            "吸收暂存脏轮次后必须且仅写出第 4 轮与第 10 轮，不丢第 4 轮也不重写其余 10 轮"
        );
        let idx = bridge.list_user_index(sid.into()).await.unwrap();
        assert_eq!(idx[4].user_preview, "超车暂存-第4轮");
        assert_eq!(idx[9].user_preview, "先行提交-第9轮");
        assert_eq!(idx[10].user_preview, "吸收合流-第10轮");

        // 4) 跨重启代次单调校验：重新打开同一 session-store.db 后，新分配代次必须严格大于既有 content_generation。
        let persisted_gen = bridge
            .get_session_meta(sid.into())
            .await
            .unwrap()
            .unwrap()
            .content_generation;
        assert!(persisted_gen >= g_c3);
        let reopened = SessionStoreBridge::open_in_dir(dir.path()).unwrap();
        let next_after_restart =
            reopened.next_mirror_generation_for(sid, MirrorGenerationKind::Content);
        assert!(
            next_after_restart > persisted_gen,
            "跨重启分配的新代次 {next_after_restart} 必须严格大于库内既有代次 {persisted_gen}"
        );
    }

    #[tokio::test]
    async fn r01_read_after_save_never_returns_stale_turns_around() {
        let dir = tempfile::tempdir().unwrap();

        let sid = "claude-33333333-3333-4333-8333-333333333333";
        let huge_v1 = "v1-large-output-".repeat(400);
        let huge_v2 = "v2-fresh-large-output-".repeat(420);
        let turns_v1 = vec![
            sample_turn(
                "turn-0",
                Some(1_700_000_001_000),
                vec![user_message_item("u-0", "第一轮历史")],
            ),
            sample_turn(
                "turn-1",
                Some(1_700_000_002_000),
                vec![
                    user_message_item("u-1", "旧版最后一轮-V1"),
                    command_execution_item("cmd-1", "aggregatedOutput", &huge_v1, true),
                ],
            ),
        ];
        write_sidecar_turns(dir.path(), "claude-session-turns", sid, &turns_v1);
        let mut conv = legacy_claude_conv(
            sid,
            "33333333-3333-4333-8333-333333333333",
            &dir.path().to_string_lossy(),
            "R01 新鲜度验证",
            1_700_000_002_000,
        );
        conv["config"] = json!({});
        write_domain_conversations(
            dir.path(),
            crate::storage::Domain::Claude,
            vec![(sid, conv)],
        );

        let fixture = ReadonlyWebFixture::start(
            dir.path(),
            "r01-fresh-device",
            "R01 新鲜度测试设备",
            "r01-fresh-token",
        )
        .await;
        let store = fixture.controller.engines.session_store();

        // 先完成 v1 入库，确保 SQLite 中明确存在旧内容 V1。
        fixture
            .controller
            .engines
            .claude()
            .test_replace_turns_and_save(sid, turns_v1)
            .await
            .unwrap();
        let gen_v1 = store.expected_content_generation(sid);
        assert!(
            store
                .wait_for_content_generation(sid, gen_v1, std::time::Duration::from_secs(3))
                .await
        );

        // === 场景 1：会话已加载在内存中 ===
        // 同步主写 V2 后立即追平；当新一次提交已分配代次但尚未落盘时，只读接口优先走内存主数据返回最新 V2，绝不退回旧快照。
        let huge_v2_clone = huge_v2.clone();
        fixture
            .controller
            .engines
            .claude()
            .test_mutate_turn_and_save(sid, 1, move |turn| {
                turn["items"][0]["content"][0]["text"] = json!("新版最后一轮-V2");
                turn["items"][1]["aggregatedOutput"] = json!(huge_v2_clone);
            })
            .await
            .unwrap();
        let gen_v2 = store.expected_content_generation(sid);
        assert_eq!(
            store
                .get_session_meta(sid.into())
                .await
                .unwrap()
                .unwrap()
                .content_generation,
            gen_v2
        );
        assert!(gen_v2 > gen_v1);
        // 模拟新一轮保存刚在锁内分配代次、尚未完成 SQLite 写盘的在途窗口，确认只读端点优先走内存主数据。
        let _pending_gen = store.next_mirror_generation_for(sid, MirrorGenerationKind::Content);
        let loaded_mem = fixture
            .controller
            .engines
            .claude()
            .loaded_session_store_memory_snapshot(sid);
        let fresh_src = store
            .resolve_fresh_read_source(sid, loaded_mem, || async { None })
            .await
            .unwrap();
        assert!(
            matches!(fresh_src, FreshReadSource::Memory(_)),
            "当期望代次领先 SQLite 且会话仍在内存时，必须走内存主数据而非旧 SQLite 快照"
        );

        let win_resp = fixture
            .post_raw(
                "/api/read/turnsAround",
                json!({ "threadId": sid, "turnSeq": 1, "before": 0, "after": 0 }),
                true,
            )
            .await;
        assert_eq!(win_resp.status(), reqwest::StatusCode::OK);
        let win_body: Value = win_resp.json().await.unwrap();
        assert_eq!(win_body["ok"], json!(true));
        assert_eq!(
            win_body["turns"][0]["payload"]["items"][0]["content"][0]["text"],
            json!("新版最后一轮-V2"),
            "期望代次领先但会话已在内存时，turnsAround 必须立刻返回新内容 V2"
        );
        let v2_blob_id = win_body["turns"][0]["payload"]["items"][1]["aggregatedOutput"]["blobId"]
            .as_str()
            .expect("内存兜底窗口同样应返回确定性 deferOutput 存根")
            .to_owned();

        let idx_body = fixture
            .post_json("/api/read/turnIndex", json!({ "threadId": sid }))
            .await;
        assert_eq!(
            idx_body["entries"][1]["userPreview"],
            json!("新版最后一轮-V2")
        );

        let hyd_body = fixture
            .post_json(
                "/api/read/hydrateOutput",
                json!({ "threadId": sid, "blobId": v2_blob_id }),
            )
            .await;
        assert_eq!(hyd_body["ok"], json!(true));
        assert_eq!(hyd_body["content"], json!(huge_v2));

        // === 场景 2：会话未加载在内存中 + 在途同步提交在 2 秒内完成 -> 等待追平后返回新内容 ===
        let unloaded_sid = "antigravity-r01-unloaded-wait";
        let g_u1 = store.next_mirror_generation_for(unloaded_sid, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(
                store,
                g_u1,
                sample_meta(unloaded_sid, "antigravity"),
                vec![sample_turn_with_output(0, "未加载旧版-V1", "ok")],
            )
            .await
        );

        // 先分配新代次 g_u2，150ms 后通过生产 commit_incremental_sync 提交 V2，让只读请求在 2 秒窗口内被唤醒追平。
        let g_u2 = store.next_mirror_generation_for(unloaded_sid, MirrorGenerationKind::Content);
        let store_for_catchup = Arc::clone(store);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            let _ = commit_turns_via_primary(
                &store_for_catchup,
                g_u2,
                sample_meta(unloaded_sid, "antigravity"),
                vec![sample_turn_with_output(0, "未加载追平新版-V2", "ok")],
            )
            .await;
        });
        let wait_resp = fixture
            .post_raw(
                "/api/read/turnsAround",
                json!({ "threadId": unloaded_sid, "turnSeq": 0, "before": 0, "after": 0 }),
                true,
            )
            .await;
        assert_eq!(wait_resp.status(), reqwest::StatusCode::OK);
        let wait_body: Value = wait_resp.json().await.unwrap();
        assert_eq!(
            wait_body["turns"][0]["payload"]["items"][0]["content"][0]["text"],
            json!("未加载追平新版-V2"),
            "未加载会话等待在途同步提交追平后必须返回新内容，绝不能返回旧内容"
        );

        // === 场景 3：会话未加载在内存中 + 在途提交超过 2 秒仍未落盘 -> 返回 503 + sessionStoreSyncing，绝不返回旧内容 ===
        let _g_u3 = store.next_mirror_generation_for(unloaded_sid, MirrorGenerationKind::Content);

        let syncing_resp = fixture
            .post_raw(
                "/api/read/turnsAround",
                json!({ "threadId": unloaded_sid, "turnSeq": 0, "before": 0, "after": 0 }),
                true,
            )
            .await;
        assert_eq!(
            syncing_resp.status(),
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
            "等待超过 2 秒仍未追平时必须返回 503 同步中错误，绝不返回旧内容"
        );
        let syncing_body: Value = syncing_resp.json().await.unwrap();
        assert_eq!(syncing_body["ok"], json!(false));
        assert_eq!(
            syncing_body["errorCode"],
            json!(SESSION_STORE_SYNCING_ERROR_CODE)
        );
        assert!(
            syncing_body.get("turns").is_none(),
            "同步中失败响应绝不得携带旧轮次内容"
        );

        fixture.shutdown().await;
    }

    /// ARCH-R39 S1-1：未入库热会话携带 `fallback_turns: Some(...)` 走 `commit_update_meta_sync` 时，
    /// 须在同一写锁内顺带补入完整轮次与元数据，并推进 `content`/`persisted_content` 与 `aligned_sessions`。
    #[tokio::test]
    async fn r39_update_meta_with_fallback_inserts_missing_hot_session_and_updates_persisted_content()
     {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let session_id = "claude-r39-fallback-missing";
        let mut meta = sample_meta(session_id, "claude");
        meta.title = "未入库热会话补写标题".into();
        let turns = crate::turn_cache::wrap_turns(vec![
            sample_turn_with_output(0, "未入库第一轮提问", "out-0"),
            sample_turn_with_output(1, "未入库第二轮提问", "out-1"),
        ]);

        assert_eq!(
            bridge.get_session_meta(session_id.into()).await.unwrap(),
            None
        );
        assert_eq!(bridge.expected_content_generation(session_id), 0);

        let commit = claim_update_meta_commit(&bridge, meta, Some(Arc::clone(&turns)));
        let (generation, claimed_meta, fallback_turns) = match commit {
            SessionStoreCommit::UpdateMeta {
                generation,
                meta,
                fallback_turns,
            } => (generation, meta, fallback_turns),
            SessionStoreCommit::Incremental(_) => panic!("热会话纯元数据更新应构造 UpdateMeta"),
        };
        assert!(
            fallback_turns
                .as_ref()
                .is_some_and(|arc| Arc::ptr_eq(arc, &turns)),
            "热会话 fallback_turns 必须零拷贝共享原 Arc 切片"
        );

        let committed = bridge
            .commit_update_meta_sync(generation, claimed_meta, fallback_turns)
            .await
            .unwrap();
        assert!(
            committed,
            "未入库热会话携带 fallback_turns 应补写入库并返回 true"
        );

        let stored = bridge
            .get_session_meta(session_id.into())
            .await
            .unwrap()
            .expect("补写后库内应存在 session_meta");
        assert_eq!(stored.title, "未入库热会话补写标题");
        assert_eq!(stored.turn_count, 2);
        assert_eq!(stored.content_generation, generation);

        let index = bridge.list_user_index(session_id.into()).await.unwrap();
        assert_eq!(index.len(), 2);
        assert_eq!(index[0].user_preview, "未入库第一轮提问");
        assert_eq!(index[1].user_preview, "未入库第二轮提问");

        let window = bridge
            .query_turns_around(session_id.into(), 0, 0, 5)
            .await
            .unwrap();
        assert_eq!(window.total_turns, 2);
        assert_eq!(window.turns.len(), 2);

        assert_eq!(bridge.expected_content_generation(session_id), generation);
        assert!(
            bridge
                .wait_for_content_generation(session_id, generation, Duration::ZERO)
                .await,
            "补写完成后 persisted_content 必须至少推进至本次 generation"
        );
        let gen_state = bridge
            .inner
            .mirror_generations
            .lock()
            .unwrap()
            .get(session_id)
            .copied()
            .expect("mirror_generations 应记录本次补写水位");
        assert_eq!(gen_state.content, generation);
        assert_eq!(gen_state.persisted_content, generation);
        assert!(
            bridge
                .inner
                .writer
                .lock()
                .unwrap()
                .aligned_sessions
                .contains(session_id),
            "补写完整轮次后应加入 aligned_sessions"
        );
    }

    /// ARCH-R39 S1-1：已入库热会话携带 `fallback_turns: Some(...)` 走 `commit_update_meta_sync` 时，
    /// 须仅更新元数据而不覆盖库内既有轮次，亦不误推进 `content`/`persisted_content`。
    #[tokio::test]
    async fn r39_update_meta_with_fallback_preserves_existing_turns_for_persisted_hot_session() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let session_id = "antigravity-r39-fallback-existing";
        let mut initial_meta = sample_meta(session_id, "antigravity");
        initial_meta.title = "库内原始标题".into();
        let g1 = bridge.next_mirror_generation_for(session_id, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(
                &bridge,
                g1,
                initial_meta.clone(),
                vec![
                    sample_turn_with_output(0, "库内既有第一轮", "db-out-0"),
                    sample_turn_with_output(1, "库内既有第二轮", "db-out-1"),
                ],
            )
            .await
        );

        let mut updated_meta = initial_meta;
        updated_meta.title = "已入库热会话更新标题".into();
        updated_meta.native_id = "native-r39-updated".into();
        updated_meta.updated_at_ms += 5_000;
        // 故意传入不同内容与轮数的 fallback 快照，验证命中既有行时绝不覆盖库内既有轮次。
        let decoy_fallback = crate::turn_cache::wrap_turns(vec![sample_turn_with_output(
            0,
            "不应覆盖库内轮次的备用快照",
            "decoy-out",
        )]);

        let commit = claim_update_meta_commit(&bridge, updated_meta, Some(decoy_fallback));
        let (g2, claimed_meta, fallback_turns) = match commit {
            SessionStoreCommit::UpdateMeta {
                generation,
                meta,
                fallback_turns,
            } => (generation, meta, fallback_turns),
            SessionStoreCommit::Incremental(_) => panic!("热会话纯元数据更新应构造 UpdateMeta"),
        };
        assert_eq!(g2, g1 + 1);

        let committed = bridge
            .commit_update_meta_sync(g2, claimed_meta, fallback_turns)
            .await
            .unwrap();
        assert!(committed, "已入库热会话纯元数据更新应返回 true");

        let stored = bridge
            .get_session_meta(session_id.into())
            .await
            .unwrap()
            .expect("已有会话元数据应存在");
        assert_eq!(stored.title, "已入库热会话更新标题");
        assert_eq!(stored.native_id, "native-r39-updated");
        assert_eq!(
            stored.turn_count, 2,
            "仅更新元数据时绝不得覆盖既有 turn_count"
        );
        assert_eq!(
            stored.content_generation, g1,
            "仅更新既有会话元数据时不应改写既有 content_generation"
        );

        let index = bridge.list_user_index(session_id.into()).await.unwrap();
        assert_eq!(index.len(), 2);
        assert_eq!(index[0].user_preview, "库内既有第一轮");
        assert_eq!(index[1].user_preview, "库内既有第二轮");

        let gen_state = bridge
            .inner
            .mirror_generations
            .lock()
            .unwrap()
            .get(session_id)
            .copied()
            .expect("mirror_generations 应记录会话代次");
        assert_eq!(gen_state.latest, g2);
        assert_eq!(gen_state.content, g1);
        assert_eq!(gen_state.persisted_content, g1);
    }

    /// ARCH-R39 S1-1：当 `update_existing_session_meta` 遭遇真实 SQLite 写入错误时，
    /// `commit_update_meta_sync` 与 `commit_batch_sync_counted` 必须直接返回 `Err`，绝不吞错退化重写。
    #[tokio::test]
    async fn r39_update_meta_propagates_real_sqlite_error_without_swallowing() {
        let bridge = Arc::new(SessionStoreBridge::new_in_memory().unwrap());
        let existing_id = "claude-r39-sqlite-trigger-err";
        let mut initial_meta = sample_meta(existing_id, "claude");
        initial_meta.title = "写错前原始标题".into();
        let g1 = bridge.next_mirror_generation_for(existing_id, MirrorGenerationKind::Content);
        assert!(
            commit_turns_via_primary(
                &bridge,
                g1,
                initial_meta.clone(),
                vec![sample_turn_with_output(0, "原始既有轮次", "orig-out")],
            )
            .await
        );

        // 1) 在已有行上通过真实 SQLite BEFORE UPDATE 触发器制造写错误：错误必须原样向上传播，绝不回退覆盖轮次。
        {
            let guard = bridge.inner.writer.lock().unwrap();
            guard
                .store
                .connection()
                .execute_batch(
                    "CREATE TRIGGER fail_session_meta_update
                     BEFORE UPDATE ON session_meta
                     BEGIN
                         SELECT RAISE(ABORT, 'simulated_meta_update_failure');
                     END;",
                )
                .unwrap();
        }
        let mut failing_meta = initial_meta;
        failing_meta.title = "不应落盘的失败标题".into();
        let fallback_turns = crate::turn_cache::wrap_turns(vec![sample_turn_with_output(
            0,
            "绝不能因吞错而写入的轮次",
            "bad-out",
        )]);
        let commit = claim_update_meta_commit(&bridge, failing_meta, Some(fallback_turns));
        let (committed_count, err) = commit_batch_sync_counted(&bridge, vec![commit])
            .await
            .expect_err("真实 SQLite 更新失败必须向上返回 Err 而非被吞掉");
        assert_eq!(committed_count, 0);
        let err_chain = format!("{err:#}");
        assert!(
            err_chain.contains("更新既有会话元数据失败"),
            "错误链应保留 update_existing_session_meta 上下文，实际：{err_chain}"
        );
        assert!(
            err_chain.contains("simulated_meta_update_failure"),
            "错误链应保留底层 SQLite 错误原因，实际：{err_chain}"
        );

        let stored = bridge
            .get_session_meta(existing_id.into())
            .await
            .unwrap()
            .expect("失败后既有元数据应保持完整");
        assert_eq!(stored.title, "写错前原始标题");
        assert_eq!(stored.turn_count, 1);
        let index = bridge.list_user_index(existing_id.into()).await.unwrap();
        assert_eq!(index.len(), 1);
        assert_eq!(index[0].user_preview, "原始既有轮次");

        // 2) 将 SQLite 置为只读（PRAGMA query_only = ON）后对未入库会话执行 UpdateMeta：
        //    `update_existing_session_meta` 立刻返回 SQLITE_READONLY 错误，不得被吞错跳过或推进 persisted_content。
        {
            let guard = bridge.inner.writer.lock().unwrap();
            guard
                .store
                .connection()
                .execute_batch("PRAGMA query_only = ON;")
                .unwrap();
        }
        let readonly_id = "claude-r39-sqlite-readonly-err";
        let readonly_meta = sample_meta(readonly_id, "claude");
        let readonly_turns = crate::turn_cache::wrap_turns(vec![sample_turn_with_output(
            0,
            "只读失败轮次",
            "ro-out",
        )]);
        let readonly_gen =
            bridge.next_mirror_generation_for(readonly_id, MirrorGenerationKind::Meta);
        let readonly_err = bridge
            .commit_update_meta_sync(readonly_gen, readonly_meta, Some(readonly_turns))
            .await
            .expect_err("SQLite query_only 下更新元数据必须直接返回 Err");
        let readonly_chain = format!("{readonly_err:#}");
        assert!(
            readonly_chain.contains("更新既有会话元数据失败"),
            "只读错误链应保留 update_existing_session_meta 上下文，实际：{readonly_chain}"
        );
        assert_eq!(bridge.expected_content_generation(readonly_id), 0);
        assert_eq!(
            bridge.get_session_meta(readonly_id.into()).await.unwrap(),
            None
        );
    }

    #[test]
    fn next_mirror_generation_for_tracks_latest_content_and_deleted_by_kind() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let sid = "session-gen-kind-table";
        let cases = [
            (MirrorGenerationKind::Content, 1, 1, false),
            (MirrorGenerationKind::Meta, 2, 1, false),
            (MirrorGenerationKind::Delete, 3, 3, true),
            (MirrorGenerationKind::Meta, 4, 3, true),
            (MirrorGenerationKind::Content, 5, 5, false),
        ];
        for (kind, expected_latest, expected_content, expected_deleted) in cases {
            let generation = bridge.next_mirror_generation_for(sid, kind);
            assert_eq!(generation, expected_latest);
            assert_eq!(bridge.current_mirror_generation(sid), expected_latest);
            assert_eq!(bridge.expected_content_generation(sid), expected_content);
            assert_eq!(bridge.is_expected_deleted(sid), expected_deleted);
        }
        assert_eq!(
            bridge.next_mirror_generation_for("session-gen-kind-other", MirrorGenerationKind::Meta),
            1
        );
        assert_eq!(
            bridge.expected_content_generation("session-gen-kind-other"),
            0
        );
        assert!(!bridge.is_expected_deleted("session-gen-kind-other"));
    }

    #[test]
    fn parse_history_turn_items_request_table() {
        let cases = [
            ("无 turnId", json!({}), "Antigravity", Ok(None)),
            ("null turnId", json!({ "turnId": null }), "Claude", Ok(None)),
            (
                "有效 turnId",
                json!({ "turnId": "turn-1" }),
                "Antigravity",
                Ok(Some("turn-1")),
            ),
            (
                "空串 turnId",
                json!({ "turnId": "" }),
                "Antigravity",
                Err((400, "Antigravity 轮次标识无效")),
            ),
            (
                "非字符串 turnId",
                json!({ "turnId": 42 }),
                "Claude",
                Err((400, "Claude 轮次标识无效")),
            ),
            (
                "非空 itemCursor",
                json!({ "turnId": "turn-1", "itemCursor": "0" }),
                "Claude",
                Err((400, "Claude 消息分页游标无效")),
            ),
        ];
        for (name, payload, prefix, expected) in cases {
            let result = parse_history_turn_items_request(&payload, prefix);
            match (result, expected) {
                (Ok(actual), Ok(want)) => assert_eq!(actual, want, "case={name}"),
                (Err(err), Err((want_code, want_msg))) => {
                    let api = err.downcast_ref::<ApiError>().expect("应返回 ApiError");
                    assert_eq!(api.status_code(), want_code, "case={name}");
                    assert_eq!(api.message, want_msg, "case={name}");
                }
                (other, want) => panic!("case={name}: actual={other:?}, expected={want:?}"),
            }
        }
    }

    #[tokio::test]
    async fn read_history_from_session_store_table() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let sid = "session-history-read-table";
        let meta = sample_meta(sid, "claude");
        let g1 = bridge.next_mirror_generation_for(sid, MirrorGenerationKind::Content);
        let mut turn0 = sample_turn_with_output(0, "p0", "o0");
        turn0["plan"] = json!([{ "step": "s1", "status": "completed" }]);
        let turn1 = sample_turn_with_output(1, "p1", "o1");
        assert!(commit_turns_via_primary(&bridge, g1, meta, vec![turn0, turn1]).await);

        // 1) Page 分支：include_latest_plan = false vs true 及非法/越界游标与非法 limit
        let page_cases = [
            ("不含 plan", false, "Antigravity", false),
            ("含 plan", true, "Claude", true),
        ];
        for (name, include_plan, prefix, expect_plan) in page_cases {
            let res = read_history_from_session_store(
                &bridge,
                sid,
                &json!({ "limit": 10 }),
                None,
                || async { None },
                include_plan,
                prefix,
            )
            .await
            .unwrap();
            match res {
                HistoryStoreReadResult::Page(page) => {
                    assert_eq!(page.turn_ids, vec!["turn-id-0", "turn-id-1"], "case={name}");
                    assert_eq!(page.latest_plan.is_some(), expect_plan, "case={name}");
                }
                _ => panic!("case={name}: 预期 Page"),
            }
        }

        let err_cases = [
            (
                "非法游标类型",
                json!({ "cursor": 123 }),
                "Antigravity",
                400,
                "Antigravity 历史游标无效",
            ),
            (
                "非法游标字符串",
                json!({ "cursor": "abc" }),
                "Claude",
                400,
                "Claude 历史游标无效",
            ),
            (
                "越界游标",
                json!({ "cursor": "99" }),
                "Antigravity",
                400,
                "Antigravity 历史游标无效",
            ),
            (
                "不存在轮次",
                json!({ "turnId": "missing" }),
                "Claude",
                404,
                "Claude 会话轮次不存在",
            ),
            ("非法 limit", json!({ "limit": 0 }), "Claude", 400, ""),
        ];
        for (name, payload, prefix, want_code, want_msg) in err_cases {
            let err = match read_history_from_session_store(
                &bridge,
                sid,
                &payload,
                None,
                || async { None },
                false,
                prefix,
            )
            .await
            {
                Ok(_) => panic!("case={name}: 预期返回错误"),
                Err(err) => err,
            };
            let api = err.downcast_ref::<ApiError>().expect("应返回 ApiError");
            assert_eq!(api.status_code(), want_code, "case={name}");
            if !want_msg.is_empty() {
                assert_eq!(api.message, want_msg, "case={name}");
            }
        }

        // 2) TurnItem 命中分支
        match read_history_from_session_store(
            &bridge,
            sid,
            &json!({ "turnId": "turn-id-1" }),
            None,
            || async { None },
            false,
            "Antigravity",
        )
        .await
        .unwrap()
        {
            HistoryStoreReadResult::TurnItem {
                turn_id,
                stored,
                total_turns,
            } => {
                assert_eq!(turn_id, "turn-id-1");
                assert_eq!(stored.turn_seq, 1);
                assert_eq!(total_turns, 2);
            }
            _ => panic!("预期 TurnItem"),
        }

        // 3) Memory 分支（存在未镜像轮次且传入内存快照）
        let mem_turns = crate::turn_cache::wrap_turns(vec![sample_turn_with_output(0, "m", "o")]);
        let mem_snap = LoadedSessionMemorySnapshot {
            backend: "claude",
            native_id: String::new(),
            updated_at_ms: 1_700_000_000_000,
            turns: Arc::clone(&mem_turns),
            has_unmirrored_turns: true,
        };
        match read_history_from_session_store(
            &bridge,
            sid,
            &json!({}),
            Some(mem_snap),
            || async { None },
            true,
            "Claude",
        )
        .await
        .unwrap()
        {
            HistoryStoreReadResult::Memory(mem) => assert!(Arc::ptr_eq(&mem.turns, &mem_turns)),
            _ => panic!("预期 Memory"),
        }

        // 4) Deleted 分支（404 + 前缀）与 Syncing 分支（503 + errorCode）
        let deleted_sid = "session-history-deleted";
        let _ = bridge.next_mirror_generation_for(deleted_sid, MirrorGenerationKind::Delete);
        let del_err = match read_history_from_session_store(
            &bridge,
            deleted_sid,
            &json!({}),
            None,
            || async { None },
            false,
            "Antigravity",
        )
        .await
        {
            Ok(_) => panic!("Deleted 应返回 404"),
            Err(err) => err,
        };
        let del_api = del_err.downcast_ref::<ApiError>().unwrap();
        assert_eq!(del_api.status_code(), 404);
        assert_eq!(del_api.message, "Antigravity 会话已永久删除");

        let syncing_sid = "session-history-syncing";
        let _ = bridge.next_mirror_generation_for(syncing_sid, MirrorGenerationKind::Content);
        let sync_err = match read_history_from_session_store(
            &bridge,
            syncing_sid,
            &json!({}),
            None,
            || async { None },
            true,
            "Claude",
        )
        .await
        {
            Ok(_) => panic!("Syncing 应返回 503"),
            Err(err) => err,
        };
        let sync_api = sync_err.downcast_ref::<ApiError>().unwrap();
        assert_eq!(sync_api.status_code(), 503);
        assert_eq!(sync_api.message, "会话记录正在同步中，请稍后重试");
        assert_eq!(
            sync_api.error_code(),
            Some(SESSION_STORE_SYNCING_ERROR_CODE)
        );
    }

    #[test]
    fn claim_update_meta_commit_handles_none_and_some_fallback() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let turns = crate::turn_cache::wrap_turns(vec![sample_turn_with_output(0, "q", "a")]);
        let cases = [
            ("冷会话 None", "sid-meta-none", None),
            ("热会话 Some", "sid-meta-some", Some(Arc::clone(&turns))),
        ];
        for (name, sid, fallback) in cases {
            let expect_some = fallback.is_some();
            let commit = claim_update_meta_commit(&bridge, sample_meta(sid, "claude"), fallback);
            match commit {
                SessionStoreCommit::UpdateMeta {
                    generation,
                    meta,
                    fallback_turns,
                } => {
                    assert_eq!(generation, 1, "case={name}");
                    assert_eq!(meta.session_id, sid, "case={name}");
                    assert_eq!(fallback_turns.is_some(), expect_some, "case={name}");
                    if let Some(arc) = fallback_turns {
                        assert!(Arc::ptr_eq(&arc, &turns), "case={name}");
                    }
                }
                SessionStoreCommit::Incremental(_) => panic!("case={name}: 预期 UpdateMeta"),
            }
            assert_eq!(bridge.expected_content_generation(sid), 0, "case={name}");
        }
    }

    #[test]
    fn mark_content_persisted_respects_advance_content_watermark() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let cases = [
            ("普通落盘不推 content 水位", "sid-mark-normal", 5, false, 0),
            (
                "补入库同步推进 content 水位",
                "sid-mark-fallback",
                7,
                true,
                7,
            ),
        ];
        for (name, sid, gen_num, advance_content, expect_content) in cases {
            bridge.mark_content_persisted(sid, gen_num, advance_content);
            assert!(
                bridge.is_content_generation_persisted(sid, gen_num),
                "case={name}"
            );
            assert_eq!(
                bridge.expected_content_generation(sid),
                expect_content,
                "case={name}"
            );
        }
    }
}
