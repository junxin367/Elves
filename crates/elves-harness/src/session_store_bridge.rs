//! `elves-harness` 与独立叶级会话存储 crate `elves-session-store` 的异步桥接层（Phase 3 接线）。
//!
//! 架构边界约束：
//! - 独立同级 WAL 数据库 `<data_dir>/session-store.db`：绝不触碰 `crates/elves-harness/src/storage.rs`
//!   管理的 `harness.db`（严格锁定 `user_version` 与表清单），既 100% 保留既有升级兼容，
//!   又彻底消除高频轮次/大输出 Blob 写入与设置/鉴权/优先事项表的锁竞争；
//! - 读写分离与零异步持锁：磁盘 WAL 模式采用「单写连接 + 独立只读连接」，全部同步 SQLite 与
//!   gzip 编解码均在 `tokio::task::spawn_blocking` 内执行并立即释放 `std::sync::Mutex`，
//!   严禁跨 `.await` 持锁，绝不阻塞 Tokio async worker。

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use crate::turn_cache::SharedTurnVec;
use anyhow::Context;
#[cfg(test)]
use elves_session_store::IncrementalSyncReport;
use elves_session_store::{IncrementalTurnPatch, SessionStore, is_metrics_retired_turn};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::{Value, json};
use tokio::sync::Notify;

#[allow(unused_imports)]
pub(crate) use elves_session_store::{
    DEFAULT_DEFER_OUTPUT_BYTES, DeleteSessionReport, HistoryPageSnapshot, LegacyImportReport,
    SessionMeta, StoredTurn, TurnIndexEntry, TurnIndexEntry as UserTurnIndexEntry, TurnWindow,
    UpsertTurnOptions, UpsertTurnReceipt, build_user_index_from_turns, defer_turn_outputs_for_view,
    find_deferred_output_in_turns, query_turns_around_from_turns,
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

/// 面向后端镜像写入与惰性导入的会话元数据入参类型别名。
pub(crate) type SessionMetaInput = SessionMeta;

/// 独立同级规范化会话存储 SQLite WAL 文件名（与 `harness.db` 同目录共存）。
pub(crate) const SESSION_STORE_DB_FILE: &str = "session-store.db";

/// ARCH-R01：未加载会话的镜像落后且等待 2 秒后仍未追平时返回的固定错误码，供前端按现有重试提示处理。
pub(crate) const SESSION_STORE_SYNCING_ERROR_CODE: &str = "sessionStoreSyncing";

/// 写镜像失败诊断日志（单元测试不写入宿主机真实诊断日志）。
fn diagnose_event(event: &str, detail: Value) {
    #[cfg(not(test))]
    let _ = crate::diagnostic_log::append_diagnostic_log(event, detail);
    #[cfg(test)]
    let _ = (event, detail);
}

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

    /// 合并更早或较晚的增量脏记录：保留较早的 `diff_baseline`，对 `indices` 取并集，任一方 `force_full` 则升级为全量。
    pub(crate) fn merge_from(&mut self, newer: TurnDirtyLog) {
        if self.force_full || newer.force_full {
            self.mark_full();
            return;
        }
        self.indices.extend(newer.indices);
        self.maybe_truncated |= newer.maybe_truncated;
        if self.diff_baseline.is_none() {
            self.diff_baseline = newer.diff_baseline;
        }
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

enum ReadBackend {
    /// 磁盘 WAL 库使用独立只读连接，读查询与写入连接在 SQLite WAL 下并发互不阻塞。
    Dedicated(Mutex<Connection>),
    /// 内存库无法跨独立连接共享同一 `:memory:` 实例，读查询复用主连接锁。
    SharedWriter,
}

struct WriterState {
    store: SessionStore,
    /// 本进程内已确认 `session-store.db` 与后端内存轮次历史对齐的会话集合；
    /// 首次建库或单次写盘失败后移除，确保下次安全对账后再切回 O(k) 纯增量写盘。
    aligned_sessions: HashSet<String>,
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

type LazySnapshotBuilder = Box<dyn FnOnce() -> Option<Value> + Send + 'static>;

enum PendingMirrorOp {
    /// ARCH-R01 主路径：按脏轮次增量落盘，合流覆盖时取脏轮次并集，绝不丢失未落盘修改。
    Incremental(IncrementalMirrorInput),
    /// 全量快照镜像（保留给兼容入口与测试钩子；落盘同样写入 `content_generation` 并复用既有 Blob）。
    Snapshot {
        content_generation: u64,
        meta: SessionMetaInput,
        build_payload: LazySnapshotBuilder,
    },
    /// 仅更新既有会话的 `session_meta`（绝不插入空壳，且不丢弃未执行的待落盘内容任务）。
    UpdateMeta { meta: SessionMetaInput },
    /// 级联删除 4 张表中的会话数据。
    Delete { content_generation: u64 },
}

struct PendingMirrorTask {
    latest_generation: u64,
    op: PendingMirrorOp,
}

#[derive(Default)]
struct MirrorQueueState {
    /// 按 `session_id` 维护每个会话最新的待镜像槽位；增量任务合流时合并脏轮次集，旧大对象在锁外立即释放。
    slots: HashMap<String, PendingMirrorTask>,
    /// FIFO 待消费会话 ID 队列（与 `slots` 键集严格 1:1 对应，同一 `session_id` 至多入队一次）。
    order: VecDeque<String>,
    /// 因在途旧增量任务被更新代次超车跳过时暂存的未落盘脏轮次集，待更新任务入队或执行时自动吸收合并。
    deferred_dirty: HashMap<String, TurnDirtyLog>,
    /// 是否已有唯一的后台单写者消费者在运行（保证至多 1 个后台镜像 blocking 任务在飞）。
    worker_running: bool,
}

struct BridgeInner {
    db_path: Option<PathBuf>,
    writer: Mutex<WriterState>,
    reader: ReadBackend,
    /// 启动时从 `session_meta` 读出的最大 `content_generation` 下限，
    /// 保证每个 `session_id` 独立递增的同时，跨进程重启后首次分配代次仍严格大于库内既有值。
    initial_max_generation: u64,
    /// 按 `session_id` 维护的镜像写/删单调代次水位（仅内存态）：
    /// 锁顺序严格为「单锁 `mirror_generations`」或「先 `writer` 再短暂锁 `mirror_generations`」，
    /// 绝不反向获取，杜绝死锁；用于在 SQLite 写锁内拦截滞后的旧快照与已删会话复活。
    mirror_generations: Mutex<HashMap<String, SessionGenerationState>>,
    /// 实时镜像合流覆盖队列（仅单锁访问，绝不在持有此锁期间获取 `writer` 或执行旧闭包 Drop）。
    mirror_queue: Mutex<MirrorQueueState>,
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

struct MirrorWorkerGuard {
    inner: Arc<BridgeInner>,
    armed: bool,
}

impl Drop for MirrorWorkerGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let should_respawn = {
            let mut queue = self
                .inner
                .mirror_queue
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if queue.slots.is_empty() {
                queue.worker_running = false;
                false
            } else if tokio::runtime::Handle::try_current().is_ok() {
                true
            } else {
                queue.worker_running = false;
                false
            }
        };
        if should_respawn && let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let bridge = SessionStoreBridge {
                inner: Arc::clone(&self.inner),
            };
            runtime.spawn(async move {
                bridge.run_mirror_worker().await;
            });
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
                db_path: Some(path),
                writer: Mutex::new(WriterState {
                    store: writer,
                    aligned_sessions: HashSet::new(),
                }),
                reader: ReadBackend::Dedicated(Mutex::new(reader_conn)),
                initial_max_generation: initial_max_gen,
                mirror_generations: Mutex::new(HashMap::new()),
                mirror_queue: Mutex::new(MirrorQueueState::default()),
                mirror_notify: Arc::new(Notify::new()),
                lazy_import_gates: Mutex::new(HashMap::new()),
                #[cfg(test)]
                last_incremental_reports: Mutex::new(HashMap::new()),
            }),
        })
    }

    /// 创建内存 SQLite 会话存储桥接（适用于隔离单元测试与临时内存场景）。
    #[allow(dead_code)]
    pub(crate) fn new_in_memory() -> anyhow::Result<Self> {
        let writer = SessionStore::open_in_memory()?;
        Ok(Self {
            inner: Arc::new(BridgeInner {
                db_path: None,
                writer: Mutex::new(WriterState {
                    store: writer,
                    aligned_sessions: HashSet::new(),
                }),
                reader: ReadBackend::SharedWriter,
                initial_max_generation: 0,
                mirror_generations: Mutex::new(HashMap::new()),
                mirror_queue: Mutex::new(MirrorQueueState::default()),
                mirror_notify: Arc::new(Notify::new()),
                lazy_import_gates: Mutex::new(HashMap::new()),
                #[cfg(test)]
                last_incremental_reports: Mutex::new(HashMap::new()),
            }),
        })
    }

    /// 返回当前磁盘数据库路径（内存模式返回 `None`）。
    #[allow(dead_code)]
    pub(crate) fn db_path(&self) -> Option<&Path> {
        self.inner.db_path.as_deref()
    }

    async fn with_writer<T, F>(&self, op: F) -> anyhow::Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&SessionStore) -> anyhow::Result<T> + Send + 'static,
    {
        let inner = Arc::clone(&self.inner);
        tokio::task::spawn_blocking(move || {
            let guard = inner
                .writer
                .lock()
                .map_err(|_| anyhow::anyhow!("会话存储写连接互斥锁已损坏"))?;
            op(&guard.store)
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储写阻塞任务异常结束：{err}"))?
    }

    async fn with_reader<T, F>(&self, op: F) -> anyhow::Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> anyhow::Result<T> + Send + 'static,
    {
        let inner = Arc::clone(&self.inner);
        tokio::task::spawn_blocking(move || match &inner.reader {
            ReadBackend::Dedicated(reader) => {
                let conn = reader
                    .lock()
                    .map_err(|_| anyhow::anyhow!("会话存储只读连接互斥锁已损坏"))?;
                op(&conn)
            }
            ReadBackend::SharedWriter => {
                let guard = inner
                    .writer
                    .lock()
                    .map_err(|_| anyhow::anyhow!("会话存储互斥锁已损坏"))?;
                op(guard.store.connection())
            }
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储读阻塞任务异常结束：{err}"))?
    }

    /// 供后续 Phase 3 后端增量落盘接线共用：幂等写入或更新会话元数据。
    #[allow(dead_code)]
    pub(crate) async fn upsert_session_meta(&self, meta: SessionMeta) -> anyhow::Result<()> {
        self.with_writer(move |store| store.upsert_session_meta(&meta))
            .await
    }

    /// 读取指定会话的元数据（用于后端类型识别与增量水位查询）。
    pub(crate) async fn get_session_meta(
        &self,
        session_id: String,
    ) -> anyhow::Result<Option<SessionMeta>> {
        self.with_reader(move |conn| elves_session_store::get_session_meta(conn, &session_id))
            .await
    }

    /// 供后续 Phase 3 后端增量落盘接线共用：O(1) 单轮增量落盘（自动拆离大输出 Blob 并更新轻索引）。
    #[allow(dead_code)]
    pub(crate) async fn upsert_turn(
        &self,
        session_id: String,
        turn_seq: i64,
        turn_payload: Value,
        updated_at_ms: i64,
    ) -> anyhow::Result<UpsertTurnReceipt> {
        self.with_writer(move |store| {
            store.upsert_turn(&session_id, turn_seq, &turn_payload, updated_at_ms)
        })
        .await
    }

    /// 供后续 Phase 3 后端增量落盘接线与单测调参共用：按显式选项执行单轮增量落盘。
    #[allow(dead_code)]
    pub(crate) async fn upsert_turn_with_options(
        &self,
        session_id: String,
        turn_seq: i64,
        turn_payload: Value,
        options: UpsertTurnOptions,
    ) -> anyhow::Result<UpsertTurnReceipt> {
        self.with_writer(move |store| {
            store.upsert_turn_with_options(&session_id, turn_seq, &turn_payload, &options)
        })
        .await
    }

    /// 【向后兼容桥接（用户要求计划退役版本：v0.1.5 移除旧文件导入路径；已在 `docs/待跟进/架构优化方向索引.md` 登记清理项）】
    ///
    /// 将旧版 `{id}.json` 整会话 JSON 以单事务惰性导入 4 张规范化表，供老用户升级后平滑迁移历史。
    #[allow(dead_code)]
    pub(crate) async fn import_legacy_session_json(
        &self,
        meta: SessionMeta,
        legacy_json: Value,
    ) -> anyhow::Result<LegacyImportReport> {
        self.with_writer(move |store| store.import_legacy_session_json(&meta, &legacy_json))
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

    /// ARCH-R02 阶段 B：同步从独立只读连接加载并补水单个会话的全部轮次原文（供 `TurnSlot` 写前按需重加载）；
    /// 若 `session_meta` 尚无该会话记录则返回 `Ok(None)`，允许调用方惰性回退读旧 `{id}.json`。
    /// 轻量同步查询会话在 SQLite `session_meta` 中的轮次数（零正文读取）：
    /// `Some(n)` 表示该会话已入库且当前有 `n` 轮；`None` 表示尚未入库（供阶段 C 兼容逻辑按需回退检查旧侧文件）。
    pub(crate) fn session_turn_count_blocking(&self, session_id: &str) -> Option<i64> {
        let meta = match &self.inner.reader {
            ReadBackend::Dedicated(reader) => {
                let conn = reader.lock().ok()?;
                elves_session_store::get_session_meta(&conn, session_id).ok()?
            }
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
        match &self.inner.reader {
            ReadBackend::Dedicated(reader) => {
                let conn = reader
                    .lock()
                    .map_err(|_| anyhow::anyhow!("会话存储只读连接互斥锁已损坏"))?;
                elves_session_store::list_backend_session_recovery_snapshots(&conn, backend)
            }
            ReadBackend::SharedWriter => {
                let guard = self
                    .inner
                    .writer
                    .lock()
                    .map_err(|_| anyhow::anyhow!("会话存储互斥锁已损坏"))?;
                elves_session_store::list_backend_session_recovery_snapshots(
                    guard.store.connection(),
                    backend,
                )
            }
        }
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
        let generation = self.next_mirror_generation(&session_id);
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
        self.mark_content_persisted(&session_id, generation);
        Ok(())
    }

    pub(crate) fn load_session_turns_hydrated_blocking(
        &self,
        session_id: &str,
    ) -> anyhow::Result<Option<Vec<Value>>> {
        match &self.inner.reader {
            ReadBackend::Dedicated(reader) => {
                let conn = reader
                    .lock()
                    .map_err(|_| anyhow::anyhow!("会话存储只读连接互斥锁已损坏"))?;
                elves_session_store::load_session_turns_hydrated(&conn, session_id)
            }
            ReadBackend::SharedWriter => {
                let guard = self
                    .inner
                    .writer
                    .lock()
                    .map_err(|_| anyhow::anyhow!("会话存储互斥锁已损坏"))?;
                elves_session_store::load_session_turns_hydrated(
                    guard.store.connection(),
                    session_id,
                )
            }
        }
    }

    /// 供后续 Phase 3 后端会话删除路径共用：事务级联清理该会话在全部 4 张规范化表中的数据。
    #[allow(dead_code)]
    pub(crate) async fn delete_session(
        &self,
        session_id: String,
    ) -> anyhow::Result<DeleteSessionReport> {
        self.with_writer(move |store| store.delete_session(&session_id))
            .await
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

    /// 为指定会话分配单调递增的内容镜像代次（按 `session_id` 独立隔离且跨重启不回退，纯内存 O(1)）。
    ///
    /// 【SQLite 同步镜像/主写（旧 `{id}.json` 只读惰性导入用户要求计划退役版本：v0.1.5；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    pub(crate) fn next_mirror_generation(&self, session_id: &str) -> u64 {
        let mut guard = self
            .inner
            .mirror_generations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let state = guard.entry(session_id.to_owned()).or_default();
        let next = self.advance_session_generation(state);
        state.content = next;
        state.deleted = false;
        next
    }

    /// 为指定会话分配级联删除内容代次（同步标记 `deleted = true`，确保删除在途时只读端点不暴露旧数据）。
    pub(crate) fn next_mirror_delete_generation(&self, session_id: &str) -> u64 {
        let mut guard = self
            .inner
            .mirror_generations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let state = guard.entry(session_id.to_owned()).or_default();
        let next = self.advance_session_generation(state);
        state.content = next;
        state.deleted = true;
        next
    }

    /// 为指定会话分配单调递增的轻量元数据镜像代次（仅递增 `latest`，不递增 `content`，
    /// 避免在飞内容镜像被紧随其后的 `UpdateMeta` 误判为过期而丢失新轮次正文）。
    pub(crate) fn next_mirror_meta_generation(&self, session_id: &str) -> u64 {
        let mut guard = self
            .inner
            .mirror_generations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let state = guard.entry(session_id.to_owned()).or_default();
        self.advance_session_generation(state)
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

    fn mark_content_persisted(&self, session_id: &str, generation: u64) {
        {
            let mut guard = self
                .inner
                .mirror_generations
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let state = guard.entry(session_id.to_owned()).or_default();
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

    /// 【SQLite 同步镜像/主写（旧 `{id}.json` 只读惰性导入用户要求计划退役版本：v0.1.5；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 在 `spawn_blocking` 内前置核对内容代次、构造载荷，并在 SQLite 写锁内再次原子核对
    /// `content_generation[session_id] == generation` 后单事务落盘全部 4 张表：
    /// - 过时代次在 blocking 线程首步即返回 `Ok(false)`，零深拷贝且绝不阻塞 Tokio async worker；
    /// - `build_payload()` 期间若发生更新的保存/删除，进入 `writer` 锁后的二次原子校验立即跳过，绝不覆盖新版本或复活已删会话。
    pub(crate) async fn mirror_conversation_snapshot_lazy<F>(
        &self,
        generation: u64,
        meta: SessionMetaInput,
        build_payload: F,
    ) -> anyhow::Result<bool>
    where
        F: FnOnce() -> Option<Value> + Send + 'static,
    {
        let bridge = self.clone();
        tokio::task::spawn_blocking(move || {
            if bridge.current_content_generation(&meta.session_id) != generation {
                return Ok(false);
            }
            let Some(legacy_payload) = build_payload() else {
                return Ok(false);
            };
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
                gens.get(&meta.session_id).map(|s| s.content) == Some(generation)
            };
            if !is_latest {
                return Ok(false);
            }
            let meta_with_gen = meta.with_content_generation(generation);
            let res = writer_state
                .store
                .import_legacy_session_json(&meta_with_gen, &legacy_payload);
            match res {
                Ok(_) => {
                    writer_state
                        .aligned_sessions
                        .insert(meta_with_gen.session_id.clone());
                    drop(writer_state);
                    bridge.mark_content_persisted(&meta_with_gen.session_id, generation);
                    Ok(true)
                }
                Err(err) => {
                    writer_state
                        .aligned_sessions
                        .remove(&meta_with_gen.session_id);
                    Err(err)
                }
            }
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储快照镜像阻塞任务异常结束：{err}"))?
    }

    /// ARCH-R01 增量镜像核心写盘执行：
    /// - 仅对本次脏轮次（及合并后的历史未落盘脏轮次）执行输出拆离、压缩（复用既有 `blob_id`）与写库；
    /// - 首次建库、强制全量或跨重启检测到库内与前快照存在偏差时自动执行一次安全对账，随后回到纯增量路径；
    /// - 成功后推进 `session_meta.content_generation` 与内存 `persisted_content` 并唤醒等待中的只读端点。
    async fn mirror_incremental_input(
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
                    bridge.mark_content_persisted(&session_id, generation);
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
        .map_err(|err| anyhow::anyhow!("会话存储增量镜像阻塞任务异常结束：{err}"))?
    }

    /// 【SQLite 同步镜像/主写（旧 `{id}.json` 只读惰性导入用户要求计划退役版本：v0.1.5；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 在 SQLite 写锁内核对 `content_generation[session_id] == generation`：
    /// 过时代次直接跳过返回 `Ok(false)`；否则单事务落盘全部 4 张表（含大输出压缩 Blob）。
    #[allow(dead_code)]
    pub(crate) async fn mirror_conversation_snapshot(
        &self,
        generation: u64,
        meta: SessionMetaInput,
        legacy_payload: Value,
    ) -> anyhow::Result<bool> {
        self.mirror_conversation_snapshot_lazy(generation, meta, move || Some(legacy_payload))
            .await
    }

    /// 在 SQLite 写锁内核对 `latest_generation[session_id] == generation` 后仅更新既有会话的 `session_meta`
    /// （保留既有 `turn_count` 与 `legacy_source_mtime_ms`，绝不为未导入冷会话插入空壳行）。
    pub(crate) async fn mirror_update_session_meta(
        &self,
        generation: u64,
        meta: SessionMetaInput,
    ) -> anyhow::Result<bool> {
        let bridge = self.clone();
        tokio::task::spawn_blocking(move || {
            if bridge.current_mirror_generation(&meta.session_id) != generation {
                return Ok(false);
            }
            let writer_state = bridge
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
                gens.get(&meta.session_id).map(|s| s.latest) == Some(generation)
            };
            if !is_latest {
                return Ok(false);
            }
            writer_state.store.update_existing_session_meta(&meta)
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储元数据镜像阻塞任务异常结束：{err}"))?
    }

    /// 【SQLite 同步镜像/主写（旧 `{id}.json` 只读惰性导入用户要求计划退役版本：v0.1.5；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 在 SQLite 写锁内核对 `content_generation[session_id] == generation` 后级联删除全部 4 张表，
    /// 确保删除之后到达的滞后旧保存任务无法复活已删除会话。
    pub(crate) async fn mirror_delete_session(
        &self,
        generation: u64,
        session_id: &str,
    ) -> anyhow::Result<bool> {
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
            bridge.mark_content_persisted(&session_id, generation);
            Ok(true)
        })
        .await
        .map_err(|err| anyhow::anyhow!("会话存储删除镜像阻塞任务异常结束：{err}"))?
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

    /// 【SQLite 同步镜像/主写（旧 `{id}.json` 只读惰性导入用户要求计划退役版本：v0.1.5；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 非阻塞调度会话快照镜像写入：进入按 `session_id` 合流覆盖队列并由唯一单写者后台消费，
    /// 失败记入 `session_store.mirror-failed`，绝不阻塞后端 `saved` 锁或阻断主保存链路。
    #[allow(dead_code)]
    pub(crate) fn schedule_mirror_snapshot(
        &self,
        generation: u64,
        meta: SessionMetaInput,
        legacy_payload: Value,
    ) {
        self.schedule_mirror_snapshot_lazy(generation, meta, move || Some(legacy_payload));
    }

    /// 【SQLite 同步镜像/主写（旧 `{id}.json` 只读惰性导入用户要求计划退役版本：v0.1.5；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 延迟组装载荷的非阻塞合流覆盖镜像调度：
    /// - 按 `session_id` 维护最新待镜像槽位与唯一后台单写者消费者，绝不无界 `tokio::spawn` + `spawn_blocking`
    ///   堆积在 `writer.lock()` 上拖垮全局 blocking 池；
    /// - 同一会话高频连续写盘或保存与删除交错时，新代次当场覆写淘汰旧任务并在锁外立即释放旧闭包捕获的 `Arc`；
    /// - 载荷构造（`build_payload`）与 SQLite 写盘全部在单写者 `spawn_blocking` 内执行并双重核对代次。
    pub(crate) fn schedule_mirror_snapshot_lazy<F>(
        &self,
        generation: u64,
        meta: SessionMetaInput,
        build_payload: F,
    ) where
        F: FnOnce() -> Option<Value> + Send + 'static,
    {
        let session_id = meta.session_id.clone();
        self.enqueue_mirror_task(
            session_id,
            PendingMirrorTask {
                latest_generation: generation,
                op: PendingMirrorOp::Snapshot {
                    content_generation: generation,
                    meta,
                    build_payload: Box::new(build_payload),
                },
            },
        );
    }

    /// 非阻塞调度轻量 `session_meta` 同步（仅更新既有库内记录，不唤醒冷会话读盘、不丢弃队列中待落盘的快照正文）。
    pub(crate) fn schedule_mirror_meta_update(&self, generation: u64, meta: SessionMetaInput) {
        let session_id = meta.session_id.clone();
        self.enqueue_mirror_task(
            session_id,
            PendingMirrorTask {
                latest_generation: generation,
                op: PendingMirrorOp::UpdateMeta { meta },
            },
        );
    }

    /// ARCH-R02 阶段 B 主写路径：经单一写入者同步原子提交脏轮次至 SQLite WAL。
    /// 先摘除并吸收同会话在异步队列中可能遗留的更早脏轮次，再经唯一写连接原子提交，
    /// 失败立即返回错误并保留脏记录供重试，确保写入提交后重启与只读立即可见。
    pub(crate) async fn commit_incremental_sync(
        &self,
        mut input: IncrementalMirrorInput,
    ) -> anyhow::Result<bool> {
        let session_id = input.meta.session_id.clone();
        let evicted = {
            let mut queue = self
                .inner
                .mirror_queue
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(deferred) = queue.deferred_dirty.remove(&session_id) {
                input.dirty.prepend_older(deferred);
            }
            match queue.slots.get(&session_id) {
                Some(existing) if existing.latest_generation <= input.content_generation => {
                    let removed = queue.slots.remove(&session_id);
                    if let Some(PendingMirrorTask {
                        op: PendingMirrorOp::Incremental(older_inc),
                        ..
                    }) = &removed
                    {
                        input.dirty.prepend_older(older_inc.dirty.clone());
                        if input.prev_active_len.is_none() {
                            input.prev_active_len = older_inc.prev_active_len;
                        }
                        if input.prev_updated_at_ms.is_none() {
                            input.prev_updated_at_ms = older_inc.prev_updated_at_ms;
                        }
                    } else if matches!(
                        removed,
                        Some(PendingMirrorTask {
                            op: PendingMirrorOp::Delete { .. } | PendingMirrorOp::Snapshot { .. },
                            ..
                        })
                    ) {
                        input.dirty.mark_full();
                    }
                    removed
                }
                _ => None,
            }
        };
        drop(evicted);
        self.mirror_incremental_input(input).await
    }

    /// ARCH-R02 阶段 B 主写路径：经单一写入者同步原子级联删除 4 张会话表记录。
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
        let evicted = {
            let mut queue = self
                .inner
                .mirror_queue
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            queue.deferred_dirty.remove(session_id);
            match queue.slots.get(session_id) {
                Some(existing) if existing.latest_generation <= generation => {
                    queue.slots.remove(session_id)
                }
                _ => None,
            }
        };
        drop(evicted);
        self.mirror_delete_session(generation, session_id).await
    }

    /// ARCH-R02 阶段 B 主写路径：经单一写入者同步原子更新既有会话 `session_meta`。
    pub(crate) async fn commit_update_meta_sync(
        &self,
        generation: u64,
        meta: SessionMetaInput,
    ) -> anyhow::Result<bool> {
        let session_id = meta.session_id.clone();
        let merged_into_pending = {
            let mut queue = self
                .inner
                .mirror_queue
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = queue.slots.get_mut(&session_id)
                && existing.latest_generation < generation
            {
                match &mut existing.op {
                    PendingMirrorOp::Incremental(inc) => {
                        existing.latest_generation = generation;
                        inc.meta = meta.clone();
                        true
                    }
                    PendingMirrorOp::Snapshot {
                        meta: slot_meta, ..
                    } => {
                        existing.latest_generation = generation;
                        *slot_meta = meta.clone();
                        true
                    }
                    PendingMirrorOp::Delete { .. } => true,
                    PendingMirrorOp::UpdateMeta { .. } => {
                        let _ = queue.slots.remove(&session_id);
                        false
                    }
                }
            } else {
                false
            }
        };
        if merged_into_pending {
            return Ok(false);
        }
        self.mirror_update_session_meta(generation, meta).await
    }

    /// ARCH-R01：非阻塞调度按脏轮次增量镜像任务。
    /// 进入按 `session_id` 合流队列后，若同会话存在未落盘增量任务，自动合并脏轮次集而非覆盖丢脏。
    pub(crate) fn schedule_mirror_incremental(&self, input: IncrementalMirrorInput) {
        let session_id = input.meta.session_id.clone();
        let generation = input.content_generation;
        self.enqueue_mirror_task(
            session_id,
            PendingMirrorTask {
                latest_generation: generation,
                op: PendingMirrorOp::Incremental(input),
            },
        );
    }

    /// 【SQLite 同步镜像/主写（旧 `{id}.json` 只读惰性导入用户要求计划退役版本：v0.1.5；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 非阻塞调度会话级联删除镜像：进入合流覆盖队列后立刻淘汰同会话待执行的旧快照并释放其 `Arc`，
    /// 由单写者消费者核对代次后级联清理全部 4 张表，失败记入 `session_store.mirror-failed`。
    pub(crate) fn schedule_mirror_delete(&self, generation: u64, session_id: String) {
        {
            let mut guard = self
                .inner
                .mirror_generations
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(state) = guard.get_mut(&session_id)
                && state.content == generation
            {
                state.deleted = true;
            }
        }
        self.enqueue_mirror_task(
            session_id,
            PendingMirrorTask {
                latest_generation: generation,
                op: PendingMirrorOp::Delete {
                    content_generation: generation,
                },
            },
        );
    }

    fn take_deferred_dirty(&self, session_id: &str) -> Option<TurnDirtyLog> {
        self.inner
            .mirror_queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .deferred_dirty
            .remove(session_id)
    }

    fn stash_deferred_dirty(&self, session_id: &str, dirty: TurnDirtyLog) {
        if dirty.is_empty() {
            return;
        }
        let mut queue = self
            .inner
            .mirror_queue
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(PendingMirrorTask {
            op: PendingMirrorOp::Incremental(existing),
            ..
        }) = queue.slots.get_mut(session_id)
        {
            existing.dirty.prepend_older(dirty);
            return;
        }
        if matches!(
            queue.slots.get(session_id),
            Some(PendingMirrorTask {
                op: PendingMirrorOp::Delete { .. },
                ..
            })
        ) {
            return;
        }
        match queue.deferred_dirty.get_mut(session_id) {
            Some(existing) => existing.prepend_older(dirty),
            None => {
                queue.deferred_dirty.insert(session_id.to_owned(), dirty);
            }
        }
    }

    fn clear_deferred_dirty(&self, session_id: &str) {
        self.inner
            .mirror_queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .deferred_dirty
            .remove(session_id);
    }

    fn enqueue_mirror_task(&self, session_id: String, incoming: PendingMirrorTask) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };

        // 入队前先快速核对代次：若已过时直接淘汰，但增量任务须先把未落盘脏下标合入暂存/队列，杜绝并发乱序丢脏。
        let stale_before_enqueue = match &incoming.op {
            PendingMirrorOp::Incremental(inc) => {
                self.current_content_generation(&session_id) != inc.content_generation
            }
            PendingMirrorOp::Snapshot {
                content_generation, ..
            }
            | PendingMirrorOp::Delete { content_generation } => {
                self.current_content_generation(&session_id) != *content_generation
            }
            PendingMirrorOp::UpdateMeta { .. } => {
                self.current_mirror_generation(&session_id) != incoming.latest_generation
            }
        };
        if stale_before_enqueue {
            if let PendingMirrorOp::Incremental(inc) = incoming.op {
                self.stash_deferred_dirty(&session_id, inc.dirty);
            }
            return;
        }

        let mut evicted: Option<PendingMirrorTask> = None;
        let should_spawn = {
            let mut queue = self
                .inner
                .mirror_queue
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut incoming = incoming;
            if let PendingMirrorOp::Incremental(inc) = &mut incoming.op
                && let Some(deferred) = queue.deferred_dirty.remove(&session_id)
            {
                inc.dirty.prepend_older(deferred);
            }
            if matches!(incoming.op, PendingMirrorOp::Delete { .. }) {
                queue.deferred_dirty.remove(&session_id);
            }
            if let Some(existing) = queue.slots.get_mut(&session_id) {
                if existing.latest_generation >= incoming.latest_generation {
                    // 乱序到达的旧代次绝不覆写更高代次槽位；若双方均为增量任务则合并其未落盘脏轮次。
                    if let (
                        PendingMirrorOp::Incremental(existing_inc),
                        PendingMirrorOp::Incremental(older_inc),
                    ) = (&mut existing.op, incoming.op)
                    {
                        existing_inc.dirty.prepend_older(older_inc.dirty);
                    }
                } else {
                    let PendingMirrorTask {
                        latest_generation,
                        op,
                    } = incoming;
                    match op {
                        PendingMirrorOp::Incremental(mut newer_inc) => match &mut existing.op {
                            PendingMirrorOp::Incremental(existing_inc) => {
                                // 合并连续两次增量保存的脏轮次集合，并保留更早的对齐基线。
                                existing_inc.dirty.merge_from(newer_inc.dirty);
                                let merged_dirty = std::mem::take(&mut existing_inc.dirty);
                                let merged_prev_len = existing_inc.prev_active_len;
                                let merged_prev_ts = existing_inc.prev_updated_at_ms;
                                newer_inc.dirty = merged_dirty;
                                newer_inc.prev_active_len = merged_prev_len;
                                newer_inc.prev_updated_at_ms = merged_prev_ts;
                                let old = std::mem::replace(
                                    existing,
                                    PendingMirrorTask {
                                        latest_generation,
                                        op: PendingMirrorOp::Incremental(newer_inc),
                                    },
                                );
                                evicted = Some(old);
                            }
                            PendingMirrorOp::Delete { .. } => {
                                // 先删后重建同名会话：强制升级为全量同步，避免沿用旧表状态。
                                newer_inc.dirty.mark_full();
                                let old = std::mem::replace(
                                    existing,
                                    PendingMirrorTask {
                                        latest_generation,
                                        op: PendingMirrorOp::Incremental(newer_inc),
                                    },
                                );
                                evicted = Some(old);
                            }
                            PendingMirrorOp::Snapshot { .. } => {
                                newer_inc.dirty.mark_full();
                                let old = std::mem::replace(
                                    existing,
                                    PendingMirrorTask {
                                        latest_generation,
                                        op: PendingMirrorOp::Incremental(newer_inc),
                                    },
                                );
                                evicted = Some(old);
                            }
                            PendingMirrorOp::UpdateMeta { .. } => {
                                let old = std::mem::replace(
                                    existing,
                                    PendingMirrorTask {
                                        latest_generation,
                                        op: PendingMirrorOp::Incremental(newer_inc),
                                    },
                                );
                                evicted = Some(old);
                            }
                        },
                        op
                        @ (PendingMirrorOp::Snapshot { .. } | PendingMirrorOp::Delete { .. }) => {
                            let old = std::mem::replace(
                                existing,
                                PendingMirrorTask {
                                    latest_generation,
                                    op,
                                },
                            );
                            evicted = Some(old);
                        }
                        PendingMirrorOp::UpdateMeta { meta: new_meta } => match &mut existing.op {
                            PendingMirrorOp::Incremental(existing_inc) => {
                                existing.latest_generation = latest_generation;
                                existing_inc.meta = new_meta;
                            }
                            PendingMirrorOp::Snapshot { meta, .. } => {
                                // 队列里已有待落盘的全量快照：升级其元数据与最新代次，绝不丢弃待写盘的轮次闭包。
                                existing.latest_generation = latest_generation;
                                *meta = new_meta;
                            }
                            PendingMirrorOp::UpdateMeta { meta } => {
                                existing.latest_generation = latest_generation;
                                *meta = new_meta;
                            }
                            PendingMirrorOp::Delete { .. } => {
                                // 删除优先：已排队删除的会话绝不被后续孤立元数据更新覆盖复活。
                            }
                        },
                    }
                }
            } else {
                queue.slots.insert(session_id.clone(), incoming);
                queue.order.push_back(session_id);
            }
            let spawn = !queue.worker_running && !queue.slots.is_empty();
            if spawn {
                queue.worker_running = true;
            }
            spawn
        };

        // 在释放 `mirror_queue` 锁后立即释放被淘汰旧任务及其闭包捕获的 `Arc<Vec<Value>>`。
        drop(evicted);

        if should_spawn {
            let bridge = self.clone();
            runtime.spawn(async move {
                bridge.run_mirror_worker().await;
            });
        }
    }

    async fn run_mirror_worker(self) {
        let mut guard = MirrorWorkerGuard {
            inner: Arc::clone(&self.inner),
            armed: true,
        };
        loop {
            let next_task = {
                let mut queue = self
                    .inner
                    .mirror_queue
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let mut popped = None;
                while let Some(session_id) = queue.order.pop_front() {
                    if let Some(task) = queue.slots.remove(&session_id) {
                        popped = Some((session_id, task));
                        break;
                    }
                }
                if popped.is_none() {
                    // 在同一把队列锁内原子清除 worker_running，杜绝“生产者入队、消费者刚退出”的丢唤醒竞态。
                    queue.worker_running = false;
                    guard.armed = false;
                    return;
                }
                popped
            };

            let Some((session_id, task)) = next_task else {
                continue;
            };

            let latest_gen = task.latest_generation;
            let (op_name, outcome) = match task.op {
                PendingMirrorOp::Incremental(inc) => {
                    if self.current_content_generation(&session_id) != inc.content_generation {
                        self.stash_deferred_dirty(&session_id, inc.dirty);
                        continue;
                    }
                    ("incremental", self.mirror_incremental_input(inc).await)
                }
                PendingMirrorOp::Snapshot {
                    content_generation,
                    meta,
                    build_payload,
                } => {
                    if self.current_content_generation(&session_id) != content_generation {
                        drop(build_payload);
                        continue;
                    }
                    (
                        "snapshot",
                        self.mirror_conversation_snapshot_lazy(
                            content_generation,
                            meta,
                            build_payload,
                        )
                        .await,
                    )
                }
                PendingMirrorOp::UpdateMeta { meta } => {
                    if self.current_mirror_generation(&session_id) != latest_gen {
                        continue;
                    }
                    (
                        "meta",
                        self.mirror_update_session_meta(latest_gen, meta).await,
                    )
                }
                PendingMirrorOp::Delete { content_generation } => {
                    if self.current_content_generation(&session_id) != content_generation {
                        continue;
                    }
                    (
                        "delete",
                        self.mirror_delete_session(content_generation, &session_id)
                            .await,
                    )
                }
            };

            if let Err(error) = outcome {
                diagnose_event(
                    "session_store.mirror-failed",
                    json!({
                        "op": op_name,
                        "sessionId": session_id,
                        "generation": latest_gen,
                        "error": format!("{error:#}"),
                    }),
                );
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::RemoteAccessSettings;
    use crate::{COOKIE_NAME, Device, HarnessController, hash, now_ms, web_router};
    use elves_session_store::DEFAULT_DEFER_OUTPUT_BYTES;
    use serde_json::json;
    use std::sync::atomic::Ordering;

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

    fn sample_turn_with_output(seq: i64, prompt: &str, output: &str) -> Value {
        json!({
            "id": format!("turn-id-{seq}"),
            "status": "completed",
            "createdAtMs": 1_700_000_000_000i64 + seq * 1_000,
            "items": [
                {
                    "id": format!("user-{seq}"),
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": prompt }]
                },
                {
                    "id": format!("cmd-{seq}"),
                    "type": "commandExecution",
                    "output": output
                }
            ]
        })
    }

    #[tokio::test]
    async fn coexists_with_harness_db_in_same_state_dir_without_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let harness_db = crate::storage::Database::open(dir.path()).unwrap();
        let bridge = SessionStoreBridge::open_in_dir(dir.path()).unwrap();

        assert!(dir.path().join(crate::storage::FILE).is_file());
        assert!(dir.path().join(SESSION_STORE_DB_FILE).is_file());
        assert_eq!(
            bridge.db_path(),
            Some(dir.path().join(SESSION_STORE_DB_FILE).as_path())
        );

        bridge
            .upsert_session_meta(sample_meta("coexist-thread-1", "codex"))
            .await
            .unwrap();
        bridge
            .upsert_turn(
                "coexist-thread-1".into(),
                0,
                sample_turn_with_output(0, "验证共存", "ok"),
                1_700_000_001_000,
            )
            .await
            .unwrap();

        // 写连接提交后，独立只读连接必须立即可见最新 WAL 提交。
        let entries = bridge
            .list_user_index("coexist-thread-1".into())
            .await
            .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].user_preview, "验证共存");

        // `harness.db` 的 `user_version` 与表清单校验必须继续 100% 通过。
        drop(harness_db);
        let reopened = crate::storage::Database::open(dir.path()).unwrap();
        drop(reopened);
    }

    #[tokio::test]
    async fn upsert_turn_defer_output_index_window_and_hydrate_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = SessionStoreBridge::open_in_dir(dir.path()).unwrap();
        let session_id = "roundtrip-thread-1";
        bridge
            .upsert_session_meta(sample_meta(session_id, "codex"))
            .await
            .unwrap();

        let huge_output = format!(
            "HEAD-MARKER\n{}\nTAIL-MARKER",
            "line-output-payload-0123456789\n".repeat(200)
        );
        assert!(huge_output.len() > DEFAULT_DEFER_OUTPUT_BYTES);

        let mut deferred_blob_id = None;
        for seq in 0..5i64 {
            let output = if seq == 2 {
                huge_output.as_str()
            } else {
                "short-output"
            };
            let receipt = bridge
                .upsert_turn(
                    session_id.into(),
                    seq,
                    sample_turn_with_output(seq, &format!("第 {seq} 轮提问"), output),
                    1_700_000_010_000 + seq * 1_000,
                )
                .await
                .unwrap();
            if seq == 2 {
                assert!(receipt.has_deferred_output);
                assert_eq!(receipt.deferred_blob_ids.len(), 1);
                deferred_blob_id = Some(receipt.deferred_blob_ids[0].clone());
            } else {
                assert!(!receipt.has_deferred_output);
                assert!(receipt.deferred_blob_ids.is_empty());
            }
        }
        let blob_id = deferred_blob_id.expect("第 2 轮大输出应拆离出 blob_id");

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
        assert_eq!(
            window_by_seq.turns[1].payload["items"][1]["output"]["blobId"],
            json!(blob_id)
        );

        let window_by_id = bridge
            .query_turns_around_id(session_id.into(), "turn-id-2".into(), 1, 1)
            .await
            .unwrap()
            .expect("按 turn_id 定位应命中窗口");
        assert_eq!(window_by_id, window_by_seq);

        let hydrated = bridge
            .hydrate_output(session_id.into(), blob_id)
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
    }

    #[tokio::test]
    async fn delete_session_cascades_all_four_tables() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let session_id = "delete-thread-1";
        bridge
            .upsert_session_meta(sample_meta(session_id, "codex"))
            .await
            .unwrap();
        let huge = "X".repeat(DEFAULT_DEFER_OUTPUT_BYTES + 256);
        let receipt = bridge
            .upsert_turn(
                session_id.into(),
                0,
                sample_turn_with_output(0, "待删会话", &huge),
                1_700_000_001_000,
            )
            .await
            .unwrap();
        let blob_id = receipt.deferred_blob_ids[0].clone();

        let report = bridge.delete_session(session_id.into()).await.unwrap();
        assert_eq!(report.deleted_meta, 1);
        assert_eq!(report.deleted_turn_index, 1);
        assert_eq!(report.deleted_turns, 1);
        assert_eq!(report.deleted_item_outputs, 1);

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
        assert_eq!(
            bridge
                .hydrate_output(session_id.into(), blob_id)
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn invalid_params_and_missing_session_boundaries() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        assert!(
            bridge
                .upsert_turn("   ".into(), 0, json!({"id": "t0"}), 1_700_000_000_000)
                .await
                .is_err()
        );
        assert!(
            bridge
                .upsert_turn(
                    "valid-session".into(),
                    -1,
                    json!({"id": "t0"}),
                    1_700_000_000_000
                )
                .await
                .is_err()
        );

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
        assert_eq!(
            bridge
                .hydrate_output("nonexistent-session".into(), "b-missing".into())
                .await
                .unwrap(),
            None
        );
    }

    /// 仅用于本模块测试：跨并行用例复用同一份 `remote-access-key.json` 材料，
    /// 避免 `credentials::verify_stored_key_material` 单槽 PBKDF2 缓存在 debug 并行执行时反复失效。
    fn install_test_access_key(state_dir: &Path) {
        static KEY_BYTES: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
        let bytes = KEY_BYTES.get_or_init(|| {
            let seed_dir = tempfile::tempdir().unwrap();
            crate::configure_access_key(seed_dir.path(), "session-store-test-key-1234").unwrap();
            std::fs::read(seed_dir.path().join("remote-access-key.json")).unwrap()
        });
        std::fs::write(state_dir.join("remote-access-key.json"), bytes).unwrap();
    }

    #[tokio::test]
    async fn http_read_endpoints_enforce_auth_readonly_sanitize_and_validation() {
        let dir = tempfile::tempdir().unwrap();
        install_test_access_key(dir.path());
        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller.tunnel.set_running(true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.enabled = true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.read_only = true);
        {
            let mut auth = controller.auth.lock_state().await;
            let key_id = auth.access_key.as_ref().unwrap().id.clone();
            auth.devices.push(Device {
                id: "readonly-device".into(),
                name: "只读测试设备".into(),
                token_hash: hash("readonly-device-token"),
                client_id_hash: String::new(),
                key_id,
                created_at_ms: now_ms(),
                last_seen_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                public_origin: None,
            });
        }

        // 1) 通过桥接导入一份带大输出与内部 `_` 键的 Codex 会话，以及一份带白名单/非白名单 `_` 键的 Claude 会话。
        let codex_thread = "codex-http-thread-1";
        let huge_output = "A".repeat(DEFAULT_DEFER_OUTPUT_BYTES + 512);
        let import_report = controller
            .engines
            .session_store()
            .import_legacy_session_json(
                sample_meta(codex_thread, "codex"),
                json!({
                    "turns": [
                        {
                            "id": "codex-turn-0",
                            "status": "completed",
                            "_secretTurnKey": "must-strip",
                            "_meta": { "keep": true },
                            "items": [
                                {
                                    "id": "u0",
                                    "type": "userMessage",
                                    "_secretItemKey": "must-strip",
                                    "_meta": { "itemKeep": 1 },
                                    "content": [
                                        { "type": "text", "text": "第一轮问题", "_nativePath": "/tmp/secret" }
                                    ]
                                },
                                {
                                    "id": "c0",
                                    "type": "commandExecution",
                                    "output": huge_output
                                }
                            ]
                        },
                        {
                            "id": "codex-turn-1",
                            "status": "completed",
                            "items": [
                                {
                                    "id": "u1",
                                    "type": "userMessage",
                                    "content": [{ "type": "text", "text": "第二轮问题" }]
                                }
                            ]
                        }
                    ]
                }),
            )
            .await
            .unwrap();
        assert_eq!(import_report.imported_turns, 2);
        assert_eq!(import_report.deferred_blobs, 1);

        let claude_thread = "claude-11111111-2222-3333-4444-555555555555";
        controller
            .engines
            .session_store()
            .upsert_session_meta(sample_meta(claude_thread, "claude"))
            .await
            .unwrap();
        controller
            .engines
            .session_store()
            .upsert_turn(
                claude_thread.into(),
                0,
                json!({
                    "id": "claude-turn-0",
                    "status": "completed",
                    "_nativeUserId": "u-keep",
                    "_claudeInternalSecret": "must-strip",
                    "_meta": { "ok": true },
                    "items": [
                        {
                            "id": "cu0",
                            "type": "userMessage",
                            "_nativePreview": "keep-preview",
                            "_internalItemSecret": "must-strip",
                            "content": [{ "type": "text", "text": "Claude 问题", "_nativePath": "/secret" }]
                        }
                    ]
                }),
                1_700_000_010_000,
            )
            .await
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = web_router(
            controller.clone(),
            RemoteAccessSettings {
                enabled: true,
                read_only: true,
                port: address.port(),
                ..RemoteAccessSettings::default()
            },
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let origin = format!("http://{address}");
        let cookie = format!("{COOKIE_NAME}=readonly-device-token");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 2) 未授权设备访问 3 条只读端点均须被拒绝（401）。
        for (path, body) in [
            ("/api/read/turnIndex", json!({ "threadId": codex_thread })),
            (
                "/api/read/turnsAround",
                json!({ "threadId": codex_thread, "turnSeq": 0 }),
            ),
            (
                "/api/read/hydrateOutput",
                json!({ "threadId": codex_thread, "blobId": "b-0000" }),
            ),
        ] {
            let unauth = client
                .post(format!("{origin}{path}"))
                .header("Origin", &origin)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert_eq!(
                unauth.status(),
                reqwest::StatusCode::UNAUTHORIZED,
                "未授权访问 {path} 必须返回 401"
            );
        }

        // 3) 只读设备访问 /api/read/turnIndex（有记录 / 无记录 / 非法参数）。
        let idx_res = client
            .post(format!("{origin}/api/read/turnIndex"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": codex_thread }))
            .send()
            .await
            .unwrap();
        assert_eq!(idx_res.status(), reqwest::StatusCode::OK);
        let idx_body: Value = idx_res.json().await.unwrap();
        assert_eq!(idx_body["ok"], json!(true));
        assert_eq!(idx_body["threadId"], json!(codex_thread));
        assert_eq!(idx_body["entries"].as_array().map(Vec::len), Some(2));
        assert_eq!(idx_body["entries"][0]["hasDeferredOutput"], json!(true));

        let empty_idx_res = client
            .post(format!("{origin}/api/read/turnIndex"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": "missing-thread-id" }))
            .send()
            .await
            .unwrap();
        assert_eq!(empty_idx_res.status(), reqwest::StatusCode::OK);
        let empty_idx_body: Value = empty_idx_res.json().await.unwrap();
        assert_eq!(empty_idx_body["ok"], json!(true));
        assert_eq!(empty_idx_body["entries"], json!([]));

        let bad_idx_res = client
            .post(format!("{origin}/api/read/turnIndex"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": "" }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_idx_res.status(), reqwest::StatusCode::BAD_REQUEST);

        // 4) /api/read/turnsAround：缺锚点返回 400；按 turnSeq / turnId 查询返回经公开清洗的窗口并钳位 before/after。
        let no_anchor = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": codex_thread }))
            .send()
            .await
            .unwrap();
        assert_eq!(no_anchor.status(), reqwest::StatusCode::BAD_REQUEST);

        let win_res = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({
                "threadId": codex_thread,
                "turnId": "codex-turn-0",
                "before": 9999,
                "after": 9999
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(win_res.status(), reqwest::StatusCode::OK);
        let win_body: Value = win_res.json().await.unwrap();
        assert_eq!(win_body["ok"], json!(true));
        assert_eq!(win_body["threadId"], json!(codex_thread));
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
        let claude_win: Value = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": claude_thread, "turnSeq": 0 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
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
        let bad_hydrate = client
            .post(format!("{origin}/api/read/hydrateOutput"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": codex_thread, "blobId": "   " }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_hydrate.status(), reqwest::StatusCode::BAD_REQUEST);

        let missing_hydrate = client
            .post(format!("{origin}/api/read/hydrateOutput"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": codex_thread, "blobId": "b-not-found" }))
            .send()
            .await
            .unwrap();
        assert_eq!(missing_hydrate.status(), reqwest::StatusCode::NOT_FOUND);

        let ok_hydrate = client
            .post(format!("{origin}/api/read/hydrateOutput"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": codex_thread, "blobId": blob_id }))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_hydrate.status(), reqwest::StatusCode::OK);
        let hydrate_body: Value = ok_hydrate.json().await.unwrap();
        assert_eq!(hydrate_body["ok"], json!(true));
        assert_eq!(hydrate_body["threadId"], json!(codex_thread));
        assert_eq!(hydrate_body["blobId"], json!(blob_id));
        assert_eq!(hydrate_body["content"], json!(huge_output));

        server.abort();
    }

    #[tokio::test]
    async fn mirror_generation_guards_against_stale_writes_and_deleted_resurrection() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let session_id = "claude-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        let other_id = "antigravity-other-session";

        // 1) 单调递增且按 session_id 独立隔离。
        assert_eq!(bridge.current_mirror_generation(session_id), 0);
        let g1 = bridge.next_mirror_generation(session_id);
        let g2 = bridge.next_mirror_generation(session_id);
        let g_other = bridge.next_mirror_generation(other_id);
        assert_eq!(g1, 1);
        assert_eq!(g2, 2);
        assert_eq!(g_other, 1);
        assert_eq!(bridge.current_mirror_generation(session_id), 2);

        // 2) 新代次先写盘，滞后旧代次必须被跳过且绝不覆盖新内容。
        let mut meta_v2 = sample_meta(session_id, "claude");
        meta_v2.title = "最新标题-v2".into();
        let payload_v2 = json!({
            "turns": [
                sample_turn_with_output(0, "第一轮最新问题", "v2-output"),
                sample_turn_with_output(1, "第二轮最新问题", "v2-output-2")
            ],
            "model": "claude-sonnet"
        });
        assert!(
            bridge
                .mirror_conversation_snapshot(g2, meta_v2, payload_v2)
                .await
                .unwrap(),
            "当前最新代次 g2 应当落盘成功"
        );

        let mut meta_v1 = sample_meta(session_id, "claude");
        meta_v1.title = "过期旧标题-v1".into();
        let payload_v1 = json!({
            "turns": [sample_turn_with_output(0, "过期旧问题", "v1-output")],
            "model": "claude-sonnet"
        });
        assert!(
            !bridge
                .mirror_conversation_snapshot(g1, meta_v1, payload_v1)
                .await
                .unwrap(),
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

        // 3) 删除后滞后旧快照绝不能复活已删除会话。
        let g_stale_save = bridge.next_mirror_generation(session_id);
        let g_delete = bridge.next_mirror_generation(session_id);
        assert_eq!(g_stale_save, 3);
        assert_eq!(g_delete, 4);
        assert!(
            bridge
                .mirror_delete_session(g_delete, session_id)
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
            !bridge
                .mirror_conversation_snapshot(
                    g_stale_save,
                    sample_meta(session_id, "claude"),
                    json!({ "turns": [sample_turn_with_output(0, "企图复活", &huge)] })
                )
                .await
                .unwrap(),
            "删除后的滞后旧快照必须跳过，绝不复活已删会话"
        );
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
        let g_old_del = bridge.next_mirror_generation(other_id);
        let g_new_save = bridge.next_mirror_generation(other_id);
        assert!(
            bridge
                .mirror_conversation_snapshot(
                    g_new_save,
                    sample_meta(other_id, "antigravity"),
                    json!({ "turns": [sample_turn_with_output(0, "存活新会话", "ok")] })
                )
                .await
                .unwrap()
        );
        assert!(
            !bridge
                .mirror_delete_session(g_old_del, other_id)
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
    async fn realtime_mirror_schedule_snapshot_and_delete_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = SessionStoreBridge::open_in_dir(dir.path()).unwrap();
        let session_id = "antigravity-schedule-roundtrip";
        let huge = "M".repeat(DEFAULT_DEFER_OUTPUT_BYTES + 256);

        let g1 = bridge.next_mirror_generation(session_id);
        let g2 = bridge.next_mirror_generation(session_id);
        // 故意先调度 g2、再调度过期 g1，确认最终收敛在 g2。
        let mut meta_v2 = sample_meta(session_id, "antigravity");
        meta_v2.title = "并发最终版".into();
        bridge.schedule_mirror_snapshot(
            g2,
            meta_v2,
            json!({ "turns": [sample_turn_with_output(0, "最新调度轮次", &huge)] }),
        );
        let mut meta_v1 = sample_meta(session_id, "antigravity");
        meta_v1.title = "过期调度版".into();
        bridge.schedule_mirror_snapshot(
            g1,
            meta_v1,
            json!({ "turns": [sample_turn_with_output(0, "过期调度轮次", "old")] }),
        );

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            if let Some(meta) = bridge.get_session_meta(session_id.into()).await.unwrap() {
                assert_eq!(meta.title, "并发最终版");
                assert_eq!(meta.turn_count, 1);
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "后台快照镜像超时未收敛"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }

        let g3 = bridge.next_mirror_generation(session_id);
        bridge.schedule_mirror_delete(g3, session_id.into());
        let del_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            if bridge
                .get_session_meta(session_id.into())
                .await
                .unwrap()
                .is_none()
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < del_deadline,
                "后台删除镜像超时未收敛"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
        assert!(
            bridge
                .list_user_index(session_id.into())
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn lazy_import_end_to_end_for_legacy_claude_and_antigravity_sessions() {
        let dir = tempfile::tempdir().unwrap();
        install_test_access_key(dir.path());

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
        {
            let db = crate::storage::Database::open(dir.path()).unwrap();
            db.write(
                crate::storage::Domain::Claude,
                &json!({
                    "conversations": {
                        &claude_thread: {
                            "backend": "claude",
                            "id": &claude_thread,
                            "nativeId": claude_uuid,
                            "projectId": null,
                            "cwd": "E:/workspace/demo",
                            "linuxCwd": "/mnt/e/workspace/demo",
                            "config": {
                                "distribution": "",
                                "user": "",
                                "executable": "C:/bin/claude.exe"
                            },
                            "title": "旧版 Claude 历史会话",
                            "model": "claude-sonnet-4-5",
                            "effort": "high",
                            "createdAt": 1_700_000_000_000u64,
                            "updatedAt": 1_700_000_005_000u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": false,
                            "resumed": true,
                            // 标记为历史发现冷会话：既覆盖未加载侧文件惰性导入，又避免单测里 `claude.attach` 触发 `reconnect()` 派生子进程。
                            "discovered": true,
                            "turns": [],
                            "shared": true,
                            "spentRequests": {
                                "retired-req-1": {
                                    "inputTokens": 400,
                                    "outputTokens": 100
                                }
                            }
                        },
                        &deleted_claude_thread: {
                            "backend": "claude",
                            "id": &deleted_claude_thread,
                            "nativeId": deleted_claude_uuid,
                            "projectId": null,
                            "cwd": "E:/workspace/demo",
                            "linuxCwd": "/mnt/e/workspace/demo",
                            "config": {},
                            "title": "已删除旧 Claude 会话",
                            "model": "claude-sonnet-4-5",
                            "effort": "high",
                            "createdAt": 1_700_000_000_000u64,
                            "updatedAt": 1_700_000_001_000u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": true,
                            "resumed": true,
                            "turns": [],
                            "shared": true
                        }
                    }
                }),
            )
            .unwrap();
            db.write(
                crate::storage::Domain::Antigravity,
                &json!({
                    "conversations": {
                        agy_thread: {
                            "backend": "antigravity",
                            "id": agy_thread,
                            "nativeId": "agy-native-1",
                            "projectId": null,
                            "cwd": "E:/workspace/agy",
                            "linuxCwd": "",
                            "config": {
                                "distribution": "",
                                "user": "",
                                "executable": "C:/bin/agy.exe"
                            },
                            "title": "旧版 Antigravity 历史会话",
                            "model": "gemini-3-pro",
                            "effort": "high",
                            "createdAt": 1_700_000_010_000u64,
                            "updatedAt": 1_700_000_015_000u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": false,
                            // 注入单步上下文窗口占用 `tokenUsage`，反向验证导出载荷绝不会误把上下文占用塞入历史累计账本。
                            "tokenUsage": {
                                "last": {
                                    "totalTokens": 999_999,
                                    "inputTokens": 999_000,
                                    "outputTokens": 999
                                },
                                "modelContextWindow": 1_000_000
                            }
                        }
                    }
                }),
            )
            .unwrap();
        }

        let claude_turns_dir = dir.path().join("claude-session-turns");
        std::fs::create_dir_all(&claude_turns_dir).unwrap();
        std::fs::write(
            claude_turns_dir.join(format!("{claude_thread}.json")),
            serde_json::to_vec(&json!([
                {
                    "id": "claude-legacy-turn-0",
                    "status": "completed",
                    "createdAtMs": 1_700_000_001_000i64,
                    "_nativeUserId": "native-user-keep",
                    "_claudeInternalSecret": "must-be-stripped",
                    "_metricsRequests": {
                        "req-c0": {
                            "inputTokens": 1_200,
                            "cachedInputTokens": 300,
                            "outputTokens": 250
                        }
                    },
                    "items": [
                        {
                            "id": "cu-0",
                            "type": "userMessage",
                            "_nativePreview": "keep-preview",
                            "_internalOnly": "strip-me",
                            "content": [{ "type": "text", "text": "Claude 历史提问一" }]
                        },
                        {
                            "id": "cc-0",
                            "type": "commandExecution",
                            "output": claude_huge
                        }
                    ]
                },
                {
                    "id": "claude-legacy-turn-1",
                    "status": "completed",
                    "createdAtMs": 1_700_000_004_000i64,
                    "items": [
                        {
                            "id": "cu-1",
                            "type": "userMessage",
                            "content": [{ "type": "text", "text": "Claude 历史提问二" }]
                        }
                    ]
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let agy_turns_dir = dir.path().join("antigravity-session-turns");
        std::fs::create_dir_all(&agy_turns_dir).unwrap();
        std::fs::write(
            agy_turns_dir.join(format!("{agy_thread}.json")),
            serde_json::to_vec(&json!([
                {
                    "id": "agy-turn-0",
                    "status": "completed",
                    "createdAtMs": 1_700_000_011_000i64,
                    "_agyUsageIncomplete": true,
                    "_acpUsage": {
                        "inputTokens": 250,
                        "uncachedInputTokens": 200,
                        "cachedReadTokens": 50,
                        "outputTokens": 50,
                        "thoughtTokens": 10,
                        "totalTokens": 300,
                        "model": "gemini-3-pro",
                        "lastObservedAtMs": 1_700_000_011_500i64,
                        "source": "transcript"
                    },
                    "items": [
                        {
                            "id": "au-0",
                            "type": "userMessage",
                            "content": [{ "type": "text", "text": "Agy 历史提问一" }]
                        }
                    ]
                },
                {
                    "id": "agy-turn-1",
                    "status": "completed",
                    "createdAtMs": 1_700_000_014_000i64,
                    "_agyPrivateKey": "must-be-stripped",
                    "_meta": { "keep": "ok" },
                    "_acpUsage": {
                        "inputTokens": 800,
                        "uncachedInputTokens": 500,
                        "cachedReadTokens": 300,
                        "outputTokens": 200,
                        "thoughtTokens": 40,
                        "totalTokens": 1_000,
                        "model": "gemini-3-pro",
                        "lastObservedAtMs": 1_700_000_014_500i64,
                        "source": "transcript"
                    },
                    "items": [
                        {
                            "id": "au-1",
                            "type": "userMessage",
                            "content": [{ "type": "text", "text": "Agy 历史提问二" }]
                        },
                        {
                            "id": "ac-1",
                            "type": "commandExecution",
                            "output": agy_huge
                        }
                    ]
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        // 2) 启动控制器：冷启动阶段不应把旧会话提前写入 session-store.db。
        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller.tunnel.set_running(true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.enabled = true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.read_only = true);
        {
            let mut auth = controller.auth.lock_state().await;
            let key_id = auth.access_key.as_ref().unwrap().id.clone();
            auth.devices.push(Device {
                id: "lazy-device".into(),
                name: "惰性导入测试设备".into(),
                token_hash: hash("lazy-device-token"),
                client_id_hash: String::new(),
                key_id,
                created_at_ms: now_ms(),
                last_seen_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                public_origin: None,
            });
        }
        assert_eq!(
            controller
                .engines
                .session_store()
                .get_session_meta(claude_thread.clone())
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            controller
                .engines
                .session_store()
                .get_session_meta(agy_thread.into())
                .await
                .unwrap(),
            None
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = web_router(
            controller.clone(),
            RemoteAccessSettings {
                enabled: true,
                read_only: true,
                port: address.port(),
                ..RemoteAccessSettings::default()
            },
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let origin = format!("http://{address}");
        let cookie = format!("{COOKIE_NAME}=lazy-device-token");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 3) Claude 旧会话：turnIndex 触发按需惰性导入 → turnsAround 返回清洗后窗口 → hydrateOutput 完整解压。
        let claude_idx: Value = client
            .post(format!("{origin}/api/read/turnIndex"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": claude_thread }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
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

        let claude_win: Value = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": claude_thread, "turnSeq": 0, "before": 0, "after": 0 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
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

        let claude_hydrated: Value = client
            .post(format!("{origin}/api/read/hydrateOutput"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": claude_thread, "blobId": claude_blob_id }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(claude_hydrated["ok"], json!(true));
        assert_eq!(claude_hydrated["content"], json!(claude_huge));

        // 已删除的旧 Claude 会话绝不触发惰性导入。
        let del_idx: Value = client
            .post(format!("{origin}/api/read/turnIndex"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": deleted_claude_thread }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(del_idx["ok"], json!(true));
        assert_eq!(del_idx["entries"], json!([]));
        assert_eq!(
            controller
                .engines
                .session_store()
                .get_session_meta(deleted_claude_thread)
                .await
                .unwrap(),
            None
        );

        // 4) Antigravity 旧会话：turnIndex 触发按需惰性导入 → turnsAround（按 turnId）→ hydrateOutput。
        let agy_idx: Value = client
            .post(format!("{origin}/api/read/turnIndex"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": agy_thread }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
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

        let agy_meta = controller
            .engines
            .session_store()
            .get_session_meta(agy_thread.into())
            .await
            .unwrap()
            .expect("Antigravity 会话元数据应已惰性落盘");
        assert_eq!(agy_meta.backend, "antigravity");
        assert_eq!(agy_meta.turn_count, 2);

        let agy_win: Value = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(
                &json!({ "threadId": agy_thread, "turnId": "agy-turn-1", "before": 0, "after": 0 }),
            )
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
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

        let agy_hydrated: Value = client
            .post(format!("{origin}/api/read/hydrateOutput"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": agy_thread, "blobId": agy_blob_id }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(agy_hydrated["ok"], json!(true));
        assert_eq!(agy_hydrated["content"], json!(agy_huge));

        server.abort();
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

        {
            let db = crate::storage::Database::open(dir.path()).unwrap();
            db.write(
                crate::storage::Domain::Claude,
                &json!({
                    "conversations": {
                        &shared_id: {
                            "backend": "claude",
                            "id": &shared_id,
                            "nativeId": shared_uuid,
                            "projectId": null,
                            "cwd": "E:/workspace/demo",
                            "linuxCwd": "/mnt/e/workspace/demo",
                            "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                            "title": "共享会话初始标题",
                            "model": "claude-sonnet-4-5",
                            "effort": "high",
                            "createdAt": 1_700_000_000_000u64,
                            "updatedAt": 1_700_000_001_000u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": false,
                            "resumed": true,
                            "discovered": true,
                            "lastTurnStatus": "inProgress",
                            "turns": [],
                            "shared": true,
                            "spentRequests": {}
                        },
                        &cold_id: {
                            "backend": "claude",
                            "id": &cold_id,
                            "nativeId": cold_uuid,
                            "projectId": null,
                            "cwd": "E:/workspace/demo",
                            "linuxCwd": "/mnt/e/workspace/demo",
                            "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                            "title": "未加载冷会话",
                            "model": "claude-sonnet-4-5",
                            "effort": "high",
                            "createdAt": 1_700_000_000_000u64,
                            "updatedAt": 1_700_000_001_000u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": false,
                            "resumed": true,
                            "discovered": true,
                            "lastTurnStatus": "completed",
                            "turns": [],
                            "shared": true
                        },
                        &non_shared_id: {
                            "backend": "claude",
                            "id": &non_shared_id,
                            "nativeId": non_shared_uuid,
                            "projectId": null,
                            "cwd": "E:/workspace/demo",
                            "linuxCwd": "/mnt/e/workspace/demo",
                            "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                            "title": "非共享旧版会话",
                            "model": "claude-sonnet-4-5",
                            "effort": "high",
                            "createdAt": 1_700_000_000_000u64,
                            "updatedAt": 1_700_000_001_000u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": false,
                            "resumed": false,
                            "discovered": false,
                            "turns": [],
                            "shared": false
                        }
                    }
                }),
            )
            .unwrap();
        }
        let turns_dir = dir.path().join("claude-session-turns");
        std::fs::create_dir_all(&turns_dir).unwrap();
        std::fs::write(
            turns_dir.join(format!("{shared_id}.json")),
            serde_json::to_vec(&json!([
                {
                    "id": "shared-t0",
                    "status": "completed",
                    "createdAtMs": 1_700_000_000_500i64,
                    "items": [{
                        "id": "su-0",
                        "type": "userMessage",
                        "content": [{ "type": "text", "text": "共享首轮提问" }]
                    }]
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            turns_dir.join(format!("{cold_id}.json")),
            serde_json::to_vec(&json!([
                {
                    "id": "cold-t0",
                    "status": "completed",
                    "items": [{
                        "id": "cu-0",
                        "type": "userMessage",
                        "content": [{ "type": "text", "text": "冷会话历史" }]
                    }]
                }
            ]))
            .unwrap(),
        )
        .unwrap();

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

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let meta = bridge.get_session_meta(shared_id.clone()).await.unwrap();
            if meta
                .as_ref()
                .is_some_and(|m| m.title == "共享会话仅改元数据" && m.turn_count == 1)
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "路径 A-1：flush 未能镜像仅修改 title 的共享会话"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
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

        let deadline_a2 = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let meta = bridge.get_session_meta(shared_id.clone()).await.unwrap();
            if meta
                .as_ref()
                .is_some_and(|m| m.title == "共享会话二次改元数据" && m.turn_count == 1)
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline_a2,
                "路径 A-2：主存档被其他 change 顺带落盘后，flush 仍须补齐待镜像会话的元数据"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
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
        let deadline_a3 = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let meta = bridge.get_session_meta(cold_id.clone()).await.unwrap();
            if meta
                .as_ref()
                .is_some_and(|m| m.title == "冷会话已导入后重命名")
            {
                assert_eq!(
                    meta.unwrap().turn_count,
                    1,
                    "冷会话仅改元数据须保留既有 turn_count"
                );
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline_a3,
                "路径 A-3：已惰性导入的冷会话改标题后未能同步更新 session_meta"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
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
                json!({
                    "id": "ns-turn-0",
                    "status": "completed",
                    "createdAtMs": 1_700_000_002_000i64,
                    "items": [{
                        "id": "nsu-0",
                        "type": "userMessage",
                        "content": [{ "type": "text", "text": "非共享会话首轮问题" }]
                    }]
                }),
                json!({ "inputTokens": 999_000, "outputTokens": 999, "totalTokens": 999_999 }),
                "非共享会话已更新",
            )
            .await
            .unwrap();

        let deadline_b = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let meta = bridge
                .get_session_meta(non_shared_id.clone())
                .await
                .unwrap();
            if meta.as_ref().is_some_and(|m| m.title == "非共享会话已更新") {
                assert_eq!(meta.unwrap().turn_count, 1);
                let idx = bridge.list_user_index(non_shared_id.clone()).await.unwrap();
                assert_eq!(idx.len(), 1);
                assert_eq!(idx[0].user_preview, "非共享会话首轮问题");
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline_b,
                "路径 B：非共享会话 persist_locked 未能镜像入 session-store.db"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
    }

    #[tokio::test]
    async fn mirror_snapshot_lazy_skips_build_payload_when_stale_and_runs_in_blocking() {
        use std::sync::atomic::AtomicBool;

        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let session_id = "antigravity-lazy-blocking-guard";

        // 1) 过时代次：进入 blocking 线程首步直接早退，build_payload 闭包绝不得被调用（零深拷贝）。
        let g_stale = bridge.next_mirror_generation(session_id);
        let g_latest = bridge.next_mirror_generation(session_id);
        let stale_built = Arc::new(AtomicBool::new(false));
        let stale_flag = Arc::clone(&stale_built);
        let wrote = bridge
            .mirror_conversation_snapshot_lazy(
                g_stale,
                sample_meta(session_id, "antigravity"),
                move || {
                    stale_flag.store(true, Ordering::SeqCst);
                    Some(json!({ "turns": [sample_turn_with_output(0, "不应构造", "stale")] }))
                },
            )
            .await
            .unwrap();
        assert!(!wrote, "过时代次必须返回 Ok(false)");
        assert!(
            !stale_built.load(Ordering::SeqCst),
            "过时代次前置早退时绝不得调用 build_payload 执行深拷贝"
        );

        // 2) 正常代次：build_payload 在 blocking 线程执行（与当前 async worker 线程分离）并成功落盘。
        let caller_thread = std::thread::current().id();
        let built_on_other_thread = Arc::new(AtomicBool::new(false));
        let thread_flag = Arc::clone(&built_on_other_thread);
        let wrote_latest = bridge
            .mirror_conversation_snapshot_lazy(
                g_latest,
                sample_meta(session_id, "antigravity"),
                move || {
                    thread_flag.store(
                        std::thread::current().id() != caller_thread,
                        Ordering::SeqCst,
                    );
                    Some(json!({
                        "turns": [sample_turn_with_output(0, "blocking 构造", "ok")],
                        "model": "gemini-3-pro"
                    }))
                },
            )
            .await
            .unwrap();
        assert!(wrote_latest, "当前最新代次应成功落盘");
        assert!(
            built_on_other_thread.load(Ordering::SeqCst),
            "build_payload 必须在 spawn_blocking 线程而非当前 async worker 线程上执行"
        );
        assert_eq!(
            bridge
                .get_session_meta(session_id.into())
                .await
                .unwrap()
                .expect("应已落盘")
                .turn_count,
            1
        );

        // 3) 若在 build_payload 构造期间另一方推进代次（如发生更新保存或删除），
        //    进入 writer 锁后的二次原子校验必须跳过写盘，绝不覆写新状态。
        let g_mid = bridge.next_mirror_generation(session_id);
        let bridge_for_race = bridge.clone();
        let mut race_meta = sample_meta(session_id, "antigravity");
        race_meta.title = "竞态旧快照".into();
        let wrote_race = bridge
            .mirror_conversation_snapshot_lazy(g_mid, race_meta, move || {
                // 模拟构造载荷期间另一方推进了更新代次。
                let _ = bridge_for_race.next_mirror_generation(session_id);
                Some(json!({
                    "turns": [sample_turn_with_output(0, "竞态旧内容", "race")]
                }))
            })
            .await
            .unwrap();
        assert!(
            !wrote_race,
            "build_payload 期间代次过期时，writer 锁内二次核对必须跳过写盘"
        );
        assert_eq!(
            bridge
                .get_session_meta(session_id.into())
                .await
                .unwrap()
                .unwrap()
                .title,
            format!("标题-{session_id}"),
            "竞态旧快照绝不得覆写既有元数据"
        );
    }

    #[tokio::test]
    async fn coalescing_mirror_queue_evicts_stale_arcs_immediately_and_preserves_pending_snapshot_across_meta_update()
     {
        use std::sync::atomic::AtomicUsize;

        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let blocker_id = "antigravity-queue-blocker";
        let target_id = "antigravity-queue-target";

        // 1) 用一个占住唯一单写者消费者的 blocker 任务把消费者稳定停在 blocking 阶段。
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let g_blocker = bridge.next_mirror_generation(blocker_id);
        bridge.schedule_mirror_snapshot_lazy(
            g_blocker,
            sample_meta(blocker_id, "antigravity"),
            move || {
                let _ = entered_tx.send(());
                let _ = release_rx.blocking_recv();
                Some(json!({ "turns": [sample_turn_with_output(0, "阻塞占位", "ok")] }))
            },
        );
        entered_rx
            .await
            .expect("单写者消费者应立即启动并进入 blocker");

        // 2) 消费者被占住期间，对同一 target_id 连续调度 20 次全量快照镜像：
        //    每次新代次必须同步覆写淘汰旧槽位并立即释放旧闭包捕获的 Arc，队列内仅保留 1 槽。
        let build_calls = Arc::new(AtomicUsize::new(0));
        let mut weaks = Vec::new();
        for version in 1..=20usize {
            let gen_v = bridge.next_mirror_generation(target_id);
            let mut meta = sample_meta(target_id, "antigravity");
            meta.title = format!("快照版本-{version}");
            let sentinel = Arc::new(version);
            weaks.push(Arc::downgrade(&sentinel));
            let counter = Arc::clone(&build_calls);
            bridge.schedule_mirror_snapshot_lazy(gen_v, meta, move || {
                counter.fetch_add(1, Ordering::SeqCst);
                let v = *sentinel;
                Some(json!({
                    "turns": [sample_turn_with_output(0, &format!("正文版本-{v}"), "ok")],
                    "model": "gemini-3-pro"
                }))
            });
        }

        for (idx, weak) in weaks.iter().take(19).enumerate() {
            assert!(
                weak.upgrade().is_none(),
                "第 {} 个旧快照闭包捕获的 Arc 必须在被新代次覆盖时立即释放",
                idx + 1
            );
        }
        assert!(
            weaks[19].upgrade().is_some(),
            "最新第 20 版快照在等待消费期间应保留在合流槽位中"
        );
        {
            let queue = bridge.inner.mirror_queue.lock().unwrap();
            assert_eq!(queue.slots.len(), 1, "同一会话在合流队列中至多占 1 个槽位");
            assert_eq!(
                queue.order.len(),
                1,
                "同一会话在待消费 FIFO 队列中至多出现 1 次"
            );
        }

        // 3) 紧接着对排队中的 target_id 调度一次轻量 UpdateMeta（改标题）：
        //    必须升级合流槽位的元数据而绝不丢弃待落盘的第 20 版快照闭包！
        let g_meta = bridge.next_mirror_meta_generation(target_id);
        let mut updated_meta = sample_meta(target_id, "antigravity");
        updated_meta.title = "合流后最新标题".into();
        bridge.schedule_mirror_meta_update(g_meta, updated_meta);
        assert!(
            weaks[19].upgrade().is_some(),
            "UpdateMeta 合流进待落盘 Snapshot 时绝不得丢弃原快照闭包"
        );

        // 放行 blocker，等待单写者消费者把合流后的第 20 版快照 + 最新标题一次性落盘。
        let _ = release_tx.send(());
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let meta = bridge.get_session_meta(target_id.into()).await.unwrap();
            if meta.as_ref().is_some_and(|m| m.title == "合流后最新标题") {
                assert_eq!(meta.unwrap().turn_count, 1);
                let idx = bridge.list_user_index(target_id.into()).await.unwrap();
                assert_eq!(idx[0].user_preview, "正文版本-20");
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "合流后的第 20 版快照与新标题超时未落盘"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
        assert_eq!(
            build_calls.load(Ordering::SeqCst),
            1,
            "20 次连续调度经合流覆盖后，build_payload 必须仅执行 1 次"
        );

        // 4) 保存后紧跟删除交错：Delete 必须立即淘汰队列里待执行的 Snapshot 并同步释放其 Arc，且最终彻底删除。
        let (entered_tx2, entered_rx2) = tokio::sync::oneshot::channel::<()>();
        let (release_tx2, release_rx2) = tokio::sync::oneshot::channel::<()>();
        let g_blocker2 = bridge.next_mirror_generation(blocker_id);
        bridge.schedule_mirror_snapshot_lazy(
            g_blocker2,
            sample_meta(blocker_id, "antigravity"),
            move || {
                let _ = entered_tx2.send(());
                let _ = release_rx2.blocking_recv();
                Some(json!({ "turns": [sample_turn_with_output(0, "第二次占位", "ok")] }))
            },
        );
        entered_rx2.await.expect("第二次 blocker 应进入执行");

        let evicted_by_delete_built = Arc::new(AtomicUsize::new(0));
        let evicted_counter = Arc::clone(&evicted_by_delete_built);
        let save_arc = Arc::new(99usize);
        let save_weak = Arc::downgrade(&save_arc);
        let g_save_before_del = bridge.next_mirror_generation(target_id);
        bridge.schedule_mirror_snapshot_lazy(
            g_save_before_del,
            sample_meta(target_id, "antigravity"),
            move || {
                evicted_counter.fetch_add(1, Ordering::SeqCst);
                let _ = *save_arc;
                Some(json!({ "turns": [sample_turn_with_output(0, "不应落盘", "no")] }))
            },
        );
        let g_del = bridge.next_mirror_generation(target_id);
        bridge.schedule_mirror_delete(g_del, target_id.into());
        assert!(
            save_weak.upgrade().is_none(),
            "Delete 覆盖待执行 Snapshot 时必须同步释放其闭包捕获的 Arc"
        );
        let _ = release_tx2.send(());

        let del_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            if bridge
                .get_session_meta(target_id.into())
                .await
                .unwrap()
                .is_none()
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < del_deadline,
                "删除任务超时未收敛"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
        assert_eq!(
            evicted_by_delete_built.load(Ordering::SeqCst),
            0,
            "被 Delete 覆写淘汰的旧快照闭包绝不得执行"
        );
    }

    #[tokio::test]
    async fn turns_around_projects_claude_and_antigravity_displayed_turns_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        install_test_access_key(dir.path());
        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller.tunnel.set_running(true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.enabled = true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.read_only = true);
        {
            let mut auth = controller.auth.lock_state().await;
            let key_id = auth.access_key.as_ref().unwrap().id.clone();
            auth.devices.push(Device {
                id: "proj-device".into(),
                name: "展示投影测试设备".into(),
                token_hash: hash("proj-device-token"),
                client_id_hash: String::new(),
                key_id,
                created_at_ms: now_ms(),
                last_seen_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                public_origin: None,
            });
        }

        // 1) 写入含隐藏 statusOnly 通知、可见 schedule 通知与时间戳的 Claude 轮次。
        let claude_thread = "claude-33333333-4444-4555-8666-777777777777";
        controller
            .engines
            .session_store()
            .upsert_session_meta(sample_meta(claude_thread, "claude"))
            .await
            .unwrap();
        controller
            .engines
            .session_store()
            .upsert_turn(
                claude_thread.into(),
                0,
                json!({
                    "id": "claude-proj-t0",
                    "status": "completed",
                    "createdAtMs": 1_700_000_100_000i64,
                    "_nativeUserId": "nu-keep-1",
                    "_claudeInternalSecret": "strip-me",
                    "items": [
                        {
                            "id": "cu-0",
                            "type": "userMessage",
                            "sentAtMs": 1_700_000_100_000i64,
                            "content": [{ "type": "text", "text": "帮我设个定时提醒" }]
                        },
                        {
                            "id": "ctrl-hidden",
                            "type": "claudeTaskNotification",
                            "statusOnly": true,
                            "kind": "schedule",
                            "text": "不应展示的内部控制通知"
                        },
                        {
                            "id": "sched-visible",
                            "type": "claudeTaskNotification",
                            "statusOnly": false,
                            "kind": "schedule",
                            "text": "定时任务已触发"
                        }
                    ]
                }),
                1_700_000_101_000,
            )
            .await
            .unwrap();

        // 2) 写入含子代理 _agySubagentNativeId、_agyCheckpoints、pendingSteering 与 GOAL_COMPLETE 哨兵的 AGY 轮次。
        let agy_thread = "antigravity-proj-parent";
        let mut agy_meta = sample_meta(agy_thread, "antigravity");
        agy_meta.native_id = "proj-parent".into();
        controller
            .engines
            .session_store()
            .upsert_session_meta(agy_meta)
            .await
            .unwrap();
        controller
            .engines
            .session_store()
            .upsert_turn(
                agy_thread.into(),
                0,
                json!({
                    "id": "agy-proj-t0",
                    "status": "completed",
                    "turnStartedAtMs": 1_700_000_200_000i64,
                    "turnCompletedAtMs": 1_700_000_205_000i64,
                    "_agyPrivateSecret": "strip-me",
                    "_agyCheckpoints": [
                        {
                            "id": "cp-step-3",
                            "type": "checkpoint",
                            "nativeCheckpointStep": 3,
                            "recordedAtMs": 1_700_000_201_500i64
                        }
                    ],
                    "items": [
                        {
                            "id": "au-0",
                            "type": "userMessage",
                            "sentAtMs": 1_700_000_200_000i64,
                            "content": [{ "type": "text", "text": "完成自动目标" }]
                        },
                        {
                            "id": "sub-0",
                            "type": "collabAgentToolCall",
                            "startedAtMs": 1_700_000_202_000i64,
                            "_agySubagentNativeId": "agy-child-native-42"
                        },
                        {
                            "id": "am-0",
                            "type": "agentMessage",
                            "pendingSteering": true,
                            "completedAtMs": 1_700_000_205_000i64,
                            "text": "任务已全部完成。\n<!-- GOAL_COMPLETE -->"
                        }
                    ]
                }),
                1_700_000_205_000,
            )
            .await
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = web_router(
            controller.clone(),
            RemoteAccessSettings {
                enabled: true,
                read_only: true,
                port: address.port(),
                ..RemoteAccessSettings::default()
            },
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let origin = format!("http://{address}");
        let cookie = format!("{COOKIE_NAME}=proj-device-token");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 验证 Claude turnsAround 展示投影。
        let claude_res: Value = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": claude_thread, "turnSeq": 0 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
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
        let agy_res: Value = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": agy_thread, "turnSeq": 0 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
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

        server.abort();
    }

    #[tokio::test]
    async fn antigravity_metadata_only_persist_and_concurrent_cold_lazy_import_singleflight() {
        let dir = tempfile::tempdir().unwrap();
        install_test_access_key(dir.path());
        let agy_thread = "antigravity-meta-sync-cold-1";
        {
            let db = crate::storage::Database::open(dir.path()).unwrap();
            db.write(
                crate::storage::Domain::Antigravity,
                &json!({
                    "conversations": {
                        agy_thread: {
                            "backend": "antigravity",
                            "id": agy_thread,
                            "nativeId": "agy-native-orig",
                            "projectId": null,
                            "cwd": "E:/workspace/agy",
                            "linuxCwd": "",
                            "config": {
                                "distribution": "",
                                "user": "",
                                "executable": "C:/bin/agy.exe"
                            },
                            "title": "冷态 AGY 初始标题",
                            "model": "gemini-3-pro",
                            "effort": "high",
                            "createdAt": 1_700_000_000_000u64,
                            "updatedAt": 1_700_000_005_000u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": false
                        }
                    }
                }),
            )
            .unwrap();
        }
        let agy_turns_dir = dir.path().join("antigravity-session-turns");
        std::fs::create_dir_all(&agy_turns_dir).unwrap();
        std::fs::write(
            agy_turns_dir.join(format!("{agy_thread}.json")),
            serde_json::to_vec(&json!([
                sample_turn_with_output(0, "冷态 AGY 第一轮", "ok-0"),
                sample_turn_with_output(1, "冷态 AGY 第二轮", "ok-1")
            ]))
            .unwrap(),
        )
        .unwrap();

        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller.tunnel.set_running(true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.enabled = true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.read_only = true);
        {
            let mut auth = controller.auth.lock_state().await;
            let key_id = auth.access_key.as_ref().unwrap().id.clone();
            auth.devices.push(Device {
                id: "sf-device".into(),
                name: "单飞测试设备".into(),
                token_hash: hash("sf-device-token"),
                client_id_hash: String::new(),
                key_id,
                created_at_ms: now_ms(),
                last_seen_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                public_origin: None,
            });
        }
        assert_eq!(
            controller
                .engines
                .antigravity()
                .test_is_turns_loaded(agy_thread),
            Some(false),
            "启动后冷态 AGY 会话正文应保持未加载"
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = web_router(
            controller.clone(),
            RemoteAccessSettings {
                enabled: true,
                read_only: true,
                port: address.port(),
                ..RemoteAccessSettings::default()
            },
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let origin = format!("http://{address}");
        let cookie = format!("{COOKIE_NAME}=sf-device-token");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1) 并发 8 个冷读请求同时打向同一未导入冷会话：经单飞去重安全导入并全部成功返回 2 轮目录。
        let mut handles = Vec::new();
        for _ in 0..8 {
            let client = client.clone();
            let url = format!("{origin}/api/read/turnIndex");
            let origin = origin.clone();
            let cookie = cookie.clone();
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
            controller
                .engines
                .session_store()
                .inner
                .lazy_import_gates
                .lock()
                .unwrap()
                .is_empty(),
            "全部并发冷读完成后，单飞租约槽位必须自动回收清零"
        );

        // 2) touched_turn_id == None 元数据变更（重命名 + 换绑 native_id + 改模型）：
        //    不唤醒冷会话读盘，但即时同步更新 session-store.db 中的 session_meta 并保留 turn_count=2。
        controller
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

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let meta = controller
                .engines
                .session_store()
                .get_session_meta(agy_thread.into())
                .await
                .unwrap();
            if meta
                .as_ref()
                .is_some_and(|m| m.title == "重命名后的AGY" && m.native_id == "agy-native-rebound")
            {
                assert_eq!(
                    meta.unwrap().turn_count,
                    2,
                    "仅改元数据时必须保留既有 turn_count"
                );
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "touched_turn_id == None 元数据修改超时未同步到 session-store.db"
            );
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
        assert_eq!(
            controller
                .engines
                .antigravity()
                .test_is_turns_loaded(agy_thread),
            Some(false),
            "元数据同步绝不得唤醒冷会话读盘"
        );

        server.abort();
    }

    #[tokio::test]
    async fn r01_incremental_mirror_only_writes_modified_last_turn_and_coalesces_dirty_turns() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = Arc::new(SessionStoreBridge::open_in_dir(dir.path()).unwrap());

        let sid = "claude-22222222-2222-4222-8222-222222222222";
        let initial_turns: Vec<Value> = (0..12usize)
            .map(|i| {
                let big = format!("claude-turn-{i}-big-output-").repeat(260);
                json!({
                    "id": format!("turn-{i}"),
                    "status": "completed",
                    "createdAtMs": 1_700_000_000_000_i64 + (i as i64) * 1000,
                    "items": [
                        {
                            "id": format!("u-{i}"),
                            "type": "userMessage",
                            "content": [{ "type": "text", "text": format!("提问 {i}") }]
                        },
                        {
                            "id": format!("cmd-{i}"),
                            "type": "commandExecution",
                            "status": "completed",
                            "aggregatedOutput": big
                        }
                    ]
                })
            })
            .collect();

        // 写入旧会话元数据与侧文件，再启动 Claude 实例并通过真实保存链路触发首次入库。
        std::fs::create_dir_all(dir.path().join("claude-session-turns")).unwrap();
        std::fs::write(
            dir.path().join(format!("claude-session-turns/{sid}.json")),
            serde_json::to_vec(&initial_turns).unwrap(),
        )
        .unwrap();
        {
            let db = crate::storage::Database::open(dir.path()).unwrap();
            db.write(
                crate::storage::Domain::Claude,
                &json!({
                    "conversations": {
                        sid: {
                            "id": sid,
                            "backend": "claude",
                            "nativeId": "22222222-2222-4222-8222-222222222222",
                            "projectId": null,
                            "cwd": dir.path().to_string_lossy(),
                            "linuxCwd": "/mnt/e/workspace/demo",
                            "config": {},
                            "title": "R01 增量镜像验证",
                            "model": "claude-sonnet-4-5",
                            "effort": "high",
                            "createdAt": 1_700_000_000_000_u64,
                            "updatedAt": 1_700_000_012_000_u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": false,
                            "resumed": true,
                            "discovered": true,
                            "shared": true,
                            "turns": []
                        }
                    }
                }),
            )
            .unwrap();
        }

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
                turn["items"].as_array_mut().unwrap().push(json!({
                    "id": "cmd-11-added",
                    "type": "commandExecution",
                    "status": "completed",
                    "aggregatedOutput": added_big_clone
                }));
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

        // 3b) 阻塞异步镜像单写者期间连续两次入队不同脏轮次（先改第 4 轮，再改第 9 轮）：
        //     合流队列必须取脏轮次并集（written_turns == 2），绝不因新任务覆盖队列而丢掉第 4 轮！
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let blocker_id = "antigravity-r01-coalesce-blocker";
        let g_blocker = bridge.next_mirror_generation(blocker_id);
        bridge.schedule_mirror_snapshot_lazy(
            g_blocker,
            sample_meta(blocker_id, "antigravity"),
            move || {
                let _ = entered_tx.send(());
                let _ = release_rx.blocking_recv();
                Some(json!({ "turns": [sample_turn_with_output(0, "占位", "ok")] }))
            },
        );
        entered_rx.await.unwrap();

        let base_turns = bridge
            .load_session_turns_hydrated_blocking(sid)
            .unwrap()
            .unwrap();
        let mut turns_step1 = base_turns.clone();
        turns_step1[4]["items"][0]["content"][0]["text"] = json!("异步合流-第4轮");
        let mut dirty1 = TurnDirtyLog::default();
        dirty1.mark_index(4);
        let g_c1 = bridge.next_mirror_generation(sid);
        bridge.schedule_mirror_incremental(IncrementalMirrorInput {
            content_generation: g_c1,
            meta: sample_meta(sid, "claude"),
            turns: crate::turn_cache::wrap_turns(turns_step1.clone()),
            dirty: dirty1,
            prev_active_len: Some(turns_step1.len()),
            prev_updated_at_ms: None,
        });
        let mut turns_step2 = turns_step1;
        turns_step2[9]["items"][0]["content"][0]["text"] = json!("异步合流-第9轮");
        let mut dirty2 = TurnDirtyLog::default();
        dirty2.mark_index(9);
        let g_c2 = bridge.next_mirror_generation(sid);
        bridge.schedule_mirror_incremental(IncrementalMirrorInput {
            content_generation: g_c2,
            meta: sample_meta(sid, "claude"),
            turns: crate::turn_cache::wrap_turns(turns_step2.clone()),
            dirty: dirty2,
            prev_active_len: Some(turns_step2.len()),
            prev_updated_at_ms: None,
        });
        let gen_coalesced = bridge.expected_content_generation(sid);
        let _ = release_tx.send(());
        assert!(
            bridge
                .wait_for_content_generation(sid, gen_coalesced, std::time::Duration::from_secs(3))
                .await
        );
        let coalesced_rep = bridge.test_last_incremental_report(sid).unwrap();
        assert_eq!(
            coalesced_rep.written_turns, 2,
            "两次不同轮次异步合流后必须且仅写出这 2 轮，不丢第 4 轮也不重写其余 10 轮"
        );
        let idx = bridge.list_user_index(sid.into()).await.unwrap();
        assert_eq!(idx[4].user_preview, "异步合流-第4轮");
        assert_eq!(idx[9].user_preview, "异步合流-第9轮");

        // 4) 跨重启代次单调校验：重新打开同一 session-store.db 后，新分配代次必须严格大于既有 content_generation。
        let persisted_gen = bridge
            .get_session_meta(sid.into())
            .await
            .unwrap()
            .unwrap()
            .content_generation;
        assert!(persisted_gen >= gen_coalesced);
        let reopened = SessionStoreBridge::open_in_dir(dir.path()).unwrap();
        let next_after_restart = reopened.next_mirror_generation(sid);
        assert!(
            next_after_restart > persisted_gen,
            "跨重启分配的新代次 {next_after_restart} 必须严格大于库内既有代次 {persisted_gen}"
        );
    }

    #[tokio::test]
    async fn r01_read_after_save_never_returns_stale_turns_around() {
        use crate::http_api::web_router;
        use crate::{COOKIE_NAME, Device, HarnessController, RemoteAccessSettings, hash, now_ms};

        let dir = tempfile::tempdir().unwrap();
        install_test_access_key(dir.path());
        std::fs::create_dir_all(dir.path().join("claude-session-turns")).unwrap();

        let sid = "claude-33333333-3333-4333-8333-333333333333";
        let huge_v1 = "v1-large-output-".repeat(400);
        let huge_v2 = "v2-fresh-large-output-".repeat(420);
        let turns_v1 = vec![
            json!({
                "id": "turn-0",
                "status": "completed",
                "createdAtMs": 1_700_000_001_000_i64,
                "items": [{ "id": "u-0", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮历史" }] }]
            }),
            json!({
                "id": "turn-1",
                "status": "completed",
                "createdAtMs": 1_700_000_002_000_i64,
                "items": [
                    { "id": "u-1", "type": "userMessage", "content": [{ "type": "text", "text": "旧版最后一轮-V1" }] },
                    { "id": "cmd-1", "type": "commandExecution", "status": "completed", "aggregatedOutput": huge_v1 }
                ]
            }),
        ];
        std::fs::write(
            dir.path().join(format!("claude-session-turns/{sid}.json")),
            serde_json::to_vec(&turns_v1).unwrap(),
        )
        .unwrap();
        {
            let db = crate::storage::Database::open(dir.path()).unwrap();
            db.write(
                crate::storage::Domain::Claude,
                &json!({
                    "conversations": {
                        sid: {
                            "id": sid,
                            "backend": "claude",
                            "nativeId": "33333333-3333-4333-8333-333333333333",
                            "projectId": null,
                            "cwd": dir.path().to_string_lossy(),
                            "linuxCwd": "/mnt/e/workspace/demo",
                            "config": {},
                            "title": "R01 新鲜度验证",
                            "model": "claude-sonnet-4-5",
                            "effort": "high",
                            "createdAt": 1_700_000_000_000_u64,
                            "updatedAt": 1_700_000_002_000_u64,
                            "pinned": false,
                            "unread": false,
                            "deleted": false,
                            "resumed": true,
                            "discovered": true,
                            "shared": true,
                            "turns": []
                        }
                    }
                }),
            )
            .unwrap();
        }

        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller.tunnel.set_running(true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.enabled = true);
        controller
            .auth
            .update_access_policy_for_test(|policy| policy.read_only = true);
        {
            let mut auth = controller.auth.lock_state().await;
            let key_id = auth.access_key.as_ref().unwrap().id.clone();
            auth.devices.push(Device {
                id: "r01-fresh-device".into(),
                name: "R01 新鲜度测试设备".into(),
                token_hash: hash("r01-fresh-token"),
                client_id_hash: String::new(),
                key_id,
                created_at_ms: now_ms(),
                last_seen_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                public_origin: None,
            });
        }
        // 先完成 v1 入库，确保 SQLite 中明确存在旧内容 V1。
        controller
            .engines
            .claude()
            .test_replace_turns_and_save(sid, turns_v1)
            .await
            .unwrap();
        let gen_v1 = controller
            .engines
            .session_store()
            .expected_content_generation(sid);
        assert!(
            controller
                .engines
                .session_store()
                .wait_for_content_generation(sid, gen_v1, std::time::Duration::from_secs(3))
                .await
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = web_router(
            controller.clone(),
            RemoteAccessSettings {
                enabled: true,
                read_only: true,
                port: address.port(),
                ..RemoteAccessSettings::default()
            },
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let origin = format!("http://{address}");
        let cookie = format!("{COOKIE_NAME}=r01-fresh-token");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // === 场景 1：会话已加载在内存中 + 单写者被阻塞（SQLite 明确停留在旧版 V1）===
        // 保存 V2 后立即读 turnsAround / turnIndex / hydrateOutput -> 必须从内存主数据直接得到 V2 新内容，绝不能是 V1！
        let (entered_tx1, entered_rx1) = tokio::sync::oneshot::channel::<()>();
        let (release_tx1, release_rx1) = tokio::sync::oneshot::channel::<()>();
        let blocker_id = "antigravity-r01-fresh-blocker";
        let g_b1 = controller
            .engines
            .session_store()
            .next_mirror_generation(blocker_id);
        controller
            .engines
            .session_store()
            .schedule_mirror_snapshot_lazy(
                g_b1,
                sample_meta(blocker_id, "antigravity"),
                move || {
                    let _ = entered_tx1.send(());
                    let _ = release_rx1.blocking_recv();
                    Some(json!({ "turns": [sample_turn_with_output(0, "阻塞1", "ok")] }))
                },
            );
        entered_rx1.await.unwrap();

        let huge_v2_clone = huge_v2.clone();
        controller
            .engines
            .claude()
            .test_mutate_turn_and_save(sid, 1, move |turn| {
                turn["items"][0]["content"][0]["text"] = json!("新版最后一轮-V2");
                turn["items"][1]["aggregatedOutput"] = json!(huge_v2_clone);
            })
            .await
            .unwrap();
        let gen_v2 = controller
            .engines
            .session_store()
            .expected_content_generation(sid);
        // ARCH-R02 阶段 B：同步主写 SQLite 后无需等待后台队列，数据库代次已立即追平至 V2。
        assert_eq!(
            controller
                .engines
                .session_store()
                .get_session_meta(sid.into())
                .await
                .unwrap()
                .unwrap()
                .content_generation,
            gen_v2
        );
        assert!(gen_v2 > gen_v1);
        // 额外模拟一次后台镜像落后（登记更高代次但未落盘），确认 resolve_fresh_read_source 优先走内存主数据绝不返回旧版。
        let _pending_gen = controller
            .engines
            .session_store()
            .next_mirror_generation(sid);
        let loaded_mem = controller
            .engines
            .claude()
            .loaded_session_store_memory_snapshot(sid);
        let fresh_src = controller
            .engines
            .session_store()
            .resolve_fresh_read_source(sid, loaded_mem, || async { None })
            .await
            .unwrap();
        assert!(
            matches!(fresh_src, FreshReadSource::Memory(_)),
            "当期望代次领先 SQLite 且会话仍在内存时，必须走内存主数据而非旧 SQLite 快照"
        );

        let win_resp = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": sid, "turnSeq": 1, "before": 0, "after": 0 }))
            .send()
            .await
            .unwrap();
        assert_eq!(win_resp.status(), reqwest::StatusCode::OK);
        let win_body: Value = win_resp.json().await.unwrap();
        assert_eq!(win_body["ok"], json!(true));
        assert_eq!(
            win_body["turns"][0]["payload"]["items"][0]["content"][0]["text"],
            json!("新版最后一轮-V2"),
            "镜像落后但会话已在内存时，turnsAround 必须立刻返回新内容 V2，绝不能返回旧内容 V1"
        );
        let v2_blob_id = win_body["turns"][0]["payload"]["items"][1]["aggregatedOutput"]["blobId"]
            .as_str()
            .expect("内存兜底窗口同样应返回确定性 deferOutput 存根")
            .to_owned();

        let idx_body: Value = client
            .post(format!("{origin}/api/read/turnIndex"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": sid }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            idx_body["entries"][1]["userPreview"],
            json!("新版最后一轮-V2")
        );

        let hyd_body: Value = client
            .post(format!("{origin}/api/read/hydrateOutput"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": sid, "blobId": v2_blob_id }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(hyd_body["ok"], json!(true));
        assert_eq!(hyd_body["content"], json!(huge_v2));

        // 放行 blocker，确认随后落盘追平到 V2。
        let _ = release_tx1.send(());
        assert!(
            controller
                .engines
                .session_store()
                .wait_for_content_generation(sid, gen_v2, std::time::Duration::from_secs(3))
                .await
        );

        // === 场景 2：会话未加载在内存中 + 在途镜像在 2 秒内追平 -> 等待后返回新内容 ===
        let unloaded_sid = "antigravity-r01-unloaded-wait";
        let g_u1 = controller
            .engines
            .session_store()
            .next_mirror_generation(unloaded_sid);
        controller
            .engines
            .session_store()
            .mirror_conversation_snapshot(
                g_u1,
                sample_meta(unloaded_sid, "antigravity"),
                json!({ "turns": [sample_turn_with_output(0, "未加载旧版-V1", "ok")] }),
            )
            .await
            .unwrap();

        let (entered_tx2, entered_rx2) = tokio::sync::oneshot::channel::<()>();
        let (release_tx2, release_rx2) = tokio::sync::oneshot::channel::<()>();
        let g_b2 = controller
            .engines
            .session_store()
            .next_mirror_generation(blocker_id);
        controller
            .engines
            .session_store()
            .schedule_mirror_snapshot_lazy(
                g_b2,
                sample_meta(blocker_id, "antigravity"),
                move || {
                    let _ = entered_tx2.send(());
                    let _ = release_rx2.blocking_recv();
                    Some(json!({ "turns": [sample_turn_with_output(0, "阻塞2", "ok")] }))
                },
            );
        entered_rx2.await.unwrap();

        let g_u2 = controller
            .engines
            .session_store()
            .next_mirror_generation(unloaded_sid);
        controller
            .engines
            .session_store()
            .schedule_mirror_snapshot_lazy(
                g_u2,
                sample_meta(unloaded_sid, "antigravity"),
                move || {
                    Some(
                        json!({ "turns": [sample_turn_with_output(0, "未加载追平新版-V2", "ok")] }),
                    )
                },
            );

        // 150ms 后放行 blocker，让未加载会话在 2 秒窗口内追平。
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            let _ = release_tx2.send(());
        });
        let wait_resp = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": unloaded_sid, "turnSeq": 0, "before": 0, "after": 0 }))
            .send()
            .await
            .unwrap();
        assert_eq!(wait_resp.status(), reqwest::StatusCode::OK);
        let wait_body: Value = wait_resp.json().await.unwrap();
        assert_eq!(
            wait_body["turns"][0]["payload"]["items"][0]["content"][0]["text"],
            json!("未加载追平新版-V2"),
            "未加载会话等待在途镜像追平后必须返回新内容，绝不能返回旧内容"
        );

        // === 场景 3：会话未加载在内存中 + 镜像阻塞超过 2 秒仍落后 -> 返回 503 + sessionStoreSyncing，绝不返回旧内容 ===
        let (entered_tx3, entered_rx3) = tokio::sync::oneshot::channel::<()>();
        let (release_tx3, release_rx3) = tokio::sync::oneshot::channel::<()>();
        let g_b3 = controller
            .engines
            .session_store()
            .next_mirror_generation(blocker_id);
        controller
            .engines
            .session_store()
            .schedule_mirror_snapshot_lazy(
                g_b3,
                sample_meta(blocker_id, "antigravity"),
                move || {
                    let _ = entered_tx3.send(());
                    let _ = release_rx3.blocking_recv();
                    Some(json!({ "turns": [sample_turn_with_output(0, "阻塞3", "ok")] }))
                },
            );
        entered_rx3.await.unwrap();

        let g_u3 = controller
            .engines
            .session_store()
            .next_mirror_generation(unloaded_sid);
        controller
            .engines
            .session_store()
            .schedule_mirror_snapshot_lazy(
                g_u3,
                sample_meta(unloaded_sid, "antigravity"),
                move || {
                    Some(
                        json!({ "turns": [sample_turn_with_output(0, "未加载超迟新版-V3", "ok")] }),
                    )
                },
            );

        let syncing_resp = client
            .post(format!("{origin}/api/read/turnsAround"))
            .header("Origin", &origin)
            .header("Cookie", &cookie)
            .json(&json!({ "threadId": unloaded_sid, "turnSeq": 0, "before": 0, "after": 0 }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            syncing_resp.status(),
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
            "等待超过 2 秒镜像仍落后时必须返回 503 同步中错误，绝不返回旧内容"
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

        let _ = release_tx3.send(());
        server.abort();
    }
}
