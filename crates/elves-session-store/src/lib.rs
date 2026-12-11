//! Elves 独立叶级规范化 SQLite WAL 会话存储与持久化 Token 账本 crate（ARCH-001 后段）。
//!
//! 架构边界约束：
//! - 严格零反向依赖：仅依赖基础数据/压缩/SQLite 库与 `elves-protocol-types`，
//!   严禁引入 `elves-harness`、`elves-core` 或 `elves-data`，在编译期锁死底层存储边界；
//! - 同时提供两种挂载方式：
//!   1. 通过 [`SessionStore::open`] / [`SessionStore::open_in_memory`] 管理独立 SQLite WAL 数据库；
//!   2. 直接在外部已有 `&rusqlite::Connection`（如 `elves-harness/src/storage.rs` 单写 N 读池）上调用
//!      [`init_schema`] 及各子模块自由函数，实现零迁移阻力的平滑集成。

pub mod blob_codec;
pub mod legacy_import;
pub mod schema;
pub mod token_ledger;
pub mod turn_store;

use anyhow::Context;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::path::Path;

pub use blob_codec::{
    CODEC_GZIP, DEFAULT_DEFER_OUTPUT_BYTES, DEFAULT_DEFER_PREVIEW_CHARS, DeferExtractionResult,
    DeferredBlobRecord, DeferredOutputStub, build_text_preview, compress_utf8, compute_blob_id,
    decompress_utf8, deferred_stub_blob_id, extract_and_defer_turn_outputs,
};
pub use legacy_import::{
    LegacyImportReport, import_legacy_session_json, import_legacy_session_json_with_threshold,
};
pub use schema::{
    REQUIRED_TABLES, SCHEMA_VERSION, configure_connection, init_schema, verify_schema,
};
pub use token_ledger::{
    CoverageStatus, TokenLedgerEntry, TokenUsageBreakdown, TokenUsageProjection,
    list_token_entries, mark_branch_inactive, project_token_usage, record_missing_usage_gap,
    upsert_token_entry,
};
pub use turn_store::{
    DeleteSessionReport, SessionMeta, StoredTurn, TurnIndexEntry, TurnWindow, UpsertTurnOptions,
    UpsertTurnReceipt, delete_session, get_session_meta, hydrate_output, list_user_index,
    query_turns_around, query_turns_around_id, update_existing_session_meta, upsert_session_meta,
    upsert_turn,
};

/// 独立持有一个已配置 SQLite WAL 连接的会话存储门面。
pub struct SessionStore {
    conn: Connection,
    defer_threshold_bytes: usize,
}

impl SessionStore {
    /// 打开（或创建）磁盘上的 SQLite WAL 会话数据库并幂等初始化 5 张规范化表。
    pub fn open(path: impl AsRef<Path>) -> anyhow::Result<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("创建会话存储目录失败：{}", parent.display()))?;
        }
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .with_context(|| format!("打开会话存储 SQLite 数据库失败：{}", path.display()))?;
        Self::from_connection(conn)
    }

    /// 打开内存 SQLite 会话数据库（适合独立单测与临时计算）。
    pub fn open_in_memory() -> anyhow::Result<Self> {
        let conn = Connection::open_in_memory().context("创建内存会话存储 SQLite 失败")?;
        Self::from_connection(conn)
    }

    /// 接管既有 SQLite 连接，配置 WAL/外键/忙等待 PRAGMA 并幂等初始化 Schema。
    pub fn from_connection(conn: Connection) -> anyhow::Result<Self> {
        configure_connection(&conn)?;
        init_schema(&conn)?;
        Ok(Self {
            conn,
            defer_threshold_bytes: DEFAULT_DEFER_OUTPUT_BYTES,
        })
    }

    /// 调整本实例默认的大输出自动拆离阈值（字节）。
    pub fn with_defer_threshold(mut self, threshold_bytes: usize) -> Self {
        self.defer_threshold_bytes = threshold_bytes;
        self
    }

    pub fn defer_threshold_bytes(&self) -> usize {
        self.defer_threshold_bytes
    }

    pub fn connection(&self) -> &Connection {
        &self.conn
    }

    pub fn connection_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }

    pub fn upsert_session_meta(&self, meta: &SessionMeta) -> anyhow::Result<()> {
        upsert_session_meta(&self.conn, meta)
    }

    pub fn update_existing_session_meta(&self, meta: &SessionMeta) -> anyhow::Result<bool> {
        update_existing_session_meta(&self.conn, meta)
    }

    pub fn get_session_meta(&self, session_id: &str) -> anyhow::Result<Option<SessionMeta>> {
        get_session_meta(&self.conn, session_id)
    }

    pub fn upsert_turn(
        &self,
        session_id: &str,
        turn_seq: i64,
        turn_payload: &Value,
        updated_at_ms: i64,
    ) -> anyhow::Result<UpsertTurnReceipt> {
        let options =
            UpsertTurnOptions::new(updated_at_ms).with_defer_threshold(self.defer_threshold_bytes);
        upsert_turn(&self.conn, session_id, turn_seq, turn_payload, &options)
    }

    pub fn upsert_turn_with_options(
        &self,
        session_id: &str,
        turn_seq: i64,
        turn_payload: &Value,
        options: &UpsertTurnOptions,
    ) -> anyhow::Result<UpsertTurnReceipt> {
        upsert_turn(&self.conn, session_id, turn_seq, turn_payload, options)
    }

    pub fn hydrate_output(
        &self,
        session_id: &str,
        blob_id: &str,
    ) -> anyhow::Result<Option<String>> {
        hydrate_output(&self.conn, session_id, blob_id)
    }

    pub fn list_user_index(&self, session_id: &str) -> anyhow::Result<Vec<TurnIndexEntry>> {
        list_user_index(&self.conn, session_id)
    }

    pub fn query_turns_around(
        &self,
        session_id: &str,
        anchor_turn_seq: i64,
        before: usize,
        after: usize,
    ) -> anyhow::Result<TurnWindow> {
        query_turns_around(&self.conn, session_id, anchor_turn_seq, before, after)
    }

    pub fn query_turns_around_id(
        &self,
        session_id: &str,
        turn_id: &str,
        before: usize,
        after: usize,
    ) -> anyhow::Result<Option<TurnWindow>> {
        query_turns_around_id(&self.conn, session_id, turn_id, before, after)
    }

    pub fn delete_session(&self, session_id: &str) -> anyhow::Result<DeleteSessionReport> {
        delete_session(&self.conn, session_id)
    }

    pub fn upsert_token_entry(&self, entry: &TokenLedgerEntry) -> anyhow::Result<()> {
        upsert_token_entry(&self.conn, entry)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_missing_usage_gap(
        &self,
        session_id: &str,
        entry_id: &str,
        turn_seq: Option<i64>,
        source: &str,
        model: &str,
        recorded_at_ms: i64,
        active_branch: bool,
    ) -> anyhow::Result<()> {
        record_missing_usage_gap(
            &self.conn,
            session_id,
            entry_id,
            turn_seq,
            source,
            model,
            recorded_at_ms,
            active_branch,
        )
    }

    pub fn mark_branch_inactive(
        &self,
        session_id: &str,
        from_turn_seq: i64,
    ) -> anyhow::Result<usize> {
        mark_branch_inactive(&self.conn, session_id, from_turn_seq)
    }

    pub fn project_token_usage(&self, session_id: &str) -> anyhow::Result<TokenUsageProjection> {
        project_token_usage(&self.conn, session_id)
    }

    pub fn list_token_entries(&self, session_id: &str) -> anyhow::Result<Vec<TokenLedgerEntry>> {
        list_token_entries(&self.conn, session_id)
    }

    pub fn import_legacy_session_json(
        &self,
        meta: &SessionMeta,
        legacy_json: &Value,
    ) -> anyhow::Result<LegacyImportReport> {
        import_legacy_session_json_with_threshold(
            &self.conn,
            meta,
            legacy_json,
            self.defer_threshold_bytes,
        )
    }
}

#[cfg(test)]
mod tests;
