//! `elves-harness` 与独立叶级会话存储 crate `elves-session-store` 的异步桥接层（Phase 3 接线）。
//!
//! 架构边界约束：
//! - 独立同级 WAL 数据库 `<data_dir>/session-store.db`：绝不触碰 `crates/elves-harness/src/storage.rs`
//!   管理的 `harness.db`（严格锁定 `user_version` 与表清单），既 100% 保留既有升级兼容，
//!   又彻底消除高频轮次/大输出 Blob 写入与设置/鉴权/优先事项表的锁竞争；
//! - 读写分离与零异步持锁：磁盘 WAL 模式采用「单写连接 + 独立只读连接」，全部同步 SQLite 与
//!   gzip 编解码均在 `tokio::task::spawn_blocking` 内执行并立即释放 `std::sync::Mutex`，
//!   严禁跨 `.await` 持锁，绝不阻塞 Tokio async worker。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::Context;
use elves_session_store::SessionStore;
use rusqlite::{Connection, OpenFlags, params};
use serde_json::Value;

#[allow(unused_imports)]
pub(crate) use elves_session_store::{
    CoverageStatus, DeleteSessionReport, LegacyImportReport, SessionMeta, StoredTurn,
    TokenLedgerEntry, TokenUsageBreakdown, TokenUsageProjection, TurnIndexEntry,
    TurnIndexEntry as UserTurnIndexEntry, TurnWindow, UpsertTurnOptions, UpsertTurnReceipt,
};

/// 独立同级规范化会话存储 SQLite WAL 文件名（与 `harness.db` 同目录共存）。
pub(crate) const SESSION_STORE_DB_FILE: &str = "session-store.db";

enum ReadBackend {
    /// 磁盘 WAL 库使用独立只读连接，读查询与写入连接在 SQLite WAL 下并发互不阻塞。
    Dedicated(Mutex<Connection>),
    /// 内存库无法跨独立连接共享同一 `:memory:` 实例，读查询复用主连接锁。
    SharedWriter,
}

struct BridgeInner {
    db_path: Option<PathBuf>,
    writer: Mutex<SessionStore>,
    reader: ReadBackend,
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
                writer: Mutex::new(writer),
                reader: ReadBackend::Dedicated(Mutex::new(reader_conn)),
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
                writer: Mutex::new(writer),
                reader: ReadBackend::SharedWriter,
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
            op(&guard)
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
                op(guard.connection())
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

    /// 【向后兼容桥接（计划保留至 `v0.3.0` 或正式发版满 90 天后评估移除；已在 `docs/待跟进/架构优化方向索引.md` 登记清理项）】
    ///
    /// 将旧版 `{id}.json` 整会话 JSON 以单事务惰性导入 5 张规范化表，供老用户升级后平滑迁移历史。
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

    /// 供后续 Phase 3 后端 Token 账本接线共用：幂等写入或修订 Token 流水记录。
    #[allow(dead_code)]
    pub(crate) async fn upsert_token_entry(&self, entry: TokenLedgerEntry) -> anyhow::Result<()> {
        self.with_writer(move |store| store.upsert_token_entry(&entry))
            .await
    }

    /// 供后续 Phase 3 后端回退路径接线共用：标记被回退分支为非活跃（保留历史真实总消费）。
    #[allow(dead_code)]
    pub(crate) async fn mark_branch_inactive(
        &self,
        session_id: String,
        from_turn_seq: i64,
    ) -> anyhow::Result<usize> {
        self.with_writer(move |store| store.mark_branch_inactive(&session_id, from_turn_seq))
            .await
    }

    /// 供后续 Phase 3 后端 Token 账本接线共用：登记缺失 usage 的请求缺口，阻断伪 `Complete`。
    #[allow(dead_code, clippy::too_many_arguments)]
    pub(crate) async fn record_missing_usage_gap(
        &self,
        session_id: String,
        entry_id: String,
        turn_seq: Option<i64>,
        source: String,
        model: String,
        recorded_at_ms: i64,
        active_branch: bool,
    ) -> anyhow::Result<()> {
        self.with_writer(move |store| {
            store.record_missing_usage_gap(
                &session_id,
                &entry_id,
                turn_seq,
                &source,
                &model,
                recorded_at_ms,
                active_branch,
            )
        })
        .await
    }

    /// 供后续 Phase 3 后端 Token 账本接线共用：投影会话历史真实总消费、最新活跃轮次消费与完整度。
    #[allow(dead_code)]
    pub(crate) async fn project_token_usage(
        &self,
        session_id: String,
    ) -> anyhow::Result<TokenUsageProjection> {
        self.with_reader(move |conn| elves_session_store::project_token_usage(conn, &session_id))
            .await
    }

    /// 供后续 Phase 3 后端会话删除路径共用：事务级联清理该会话在全部 5 张规范化表中的数据。
    #[allow(dead_code)]
    pub(crate) async fn delete_session(
        &self,
        session_id: String,
    ) -> anyhow::Result<DeleteSessionReport> {
        self.with_writer(move |store| store.delete_session(&session_id))
            .await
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
    async fn token_ledger_projection_roundtrip_and_branch_inactivation() {
        let bridge = SessionStoreBridge::new_in_memory().unwrap();
        let session_id = "token-thread-1";
        bridge
            .upsert_session_meta(sample_meta(session_id, "claude"))
            .await
            .unwrap();

        bridge
            .upsert_token_entry(TokenLedgerEntry {
                session_id: session_id.into(),
                entry_id: "req-1".into(),
                turn_seq: Some(0),
                source: "claude".into(),
                model: "claude-sonnet".into(),
                input_tokens: 1_000,
                cached_input_tokens: 200,
                cache_creation_tokens: 50,
                output_tokens: 300,
                reasoning_tokens: 40,
                total_tokens: 1_300,
                recorded_at_ms: 1_700_000_001_000,
                active_branch: true,
                coverage_status: CoverageStatus::Complete,
            })
            .await
            .unwrap();
        bridge
            .upsert_token_entry(TokenLedgerEntry {
                session_id: session_id.into(),
                entry_id: "req-2".into(),
                turn_seq: Some(1),
                source: "claude".into(),
                model: "claude-sonnet".into(),
                input_tokens: 2_000,
                cached_input_tokens: 500,
                cache_creation_tokens: 0,
                output_tokens: 400,
                reasoning_tokens: 60,
                total_tokens: 2_400,
                recorded_at_ms: 1_700_000_002_000,
                active_branch: true,
                coverage_status: CoverageStatus::Complete,
            })
            .await
            .unwrap();

        // 回退第 1 轮：仅标非活跃，历史真实总消费保持 3700 不缩水，最新活跃轮次退回第 0 轮。
        let inactivated = bridge
            .mark_branch_inactive(session_id.into(), 1)
            .await
            .unwrap();
        assert_eq!(inactivated, 1);

        let projection = bridge.project_token_usage(session_id.into()).await.unwrap();
        assert_eq!(projection.coverage, CoverageStatus::Complete);
        assert_eq!(projection.total.total_tokens, 3_700);
        assert_eq!(
            projection.latest_turn.map(|turn| turn.total_tokens),
            Some(1_300)
        );

        // 登记缺失 usage 缺口后，绝不输出伪 Complete。
        bridge
            .record_missing_usage_gap(
                session_id.into(),
                "req-3-gap".into(),
                Some(2),
                "claude".into(),
                "claude-sonnet".into(),
                1_700_000_003_000,
                true,
            )
            .await
            .unwrap();
        let gapped = bridge.project_token_usage(session_id.into()).await.unwrap();
        assert_eq!(gapped.coverage, CoverageStatus::Partial);
        assert_eq!(gapped.total.total_tokens, 3_700);
        assert_eq!(gapped.latest_turn, None);
    }

    #[tokio::test]
    async fn delete_session_cascades_all_five_tables() {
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
        bridge
            .upsert_token_entry(TokenLedgerEntry {
                session_id: session_id.into(),
                entry_id: "req-del-1".into(),
                turn_seq: Some(0),
                source: "codex".into(),
                model: "gpt-5".into(),
                input_tokens: 100,
                cached_input_tokens: 0,
                cache_creation_tokens: 0,
                output_tokens: 50,
                reasoning_tokens: 0,
                total_tokens: 150,
                recorded_at_ms: 1_700_000_002_000,
                active_branch: true,
                coverage_status: CoverageStatus::Complete,
            })
            .await
            .unwrap();

        let report = bridge.delete_session(session_id.into()).await.unwrap();
        assert_eq!(report.deleted_meta, 1);
        assert_eq!(report.deleted_turn_index, 1);
        assert_eq!(report.deleted_turns, 1);
        assert_eq!(report.deleted_item_outputs, 1);
        assert_eq!(report.deleted_token_ledger, 1);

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
        let proj = bridge.project_token_usage(session_id.into()).await.unwrap();
        assert_eq!(proj.coverage, CoverageStatus::Unknown);
        assert!(proj.total.is_all_zero());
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

    #[tokio::test]
    async fn http_read_endpoints_enforce_auth_readonly_sanitize_and_validation() {
        let dir = tempfile::tempdir().unwrap();
        crate::configure_access_key(dir.path(), "session-store-test-key-1234").unwrap();
        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller.tunnel.running.store(true, Ordering::SeqCst);
        controller.auth.access_policy.write().unwrap().enabled = true;
        controller.auth.access_policy.write().unwrap().read_only = true;
        {
            let mut auth = controller.auth.state.lock().await;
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
            .session_store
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
            .session_store
            .upsert_session_meta(sample_meta(claude_thread, "claude"))
            .await
            .unwrap();
        controller
            .engines
            .session_store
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
}
