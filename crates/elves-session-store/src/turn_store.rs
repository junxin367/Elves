//! 规范化会话元数据、O(1) 单轮增量存储、轻目录与双向窗口查询。
//!
//! 读写分层原则：
//! - 轻目录 `list_user_index` 只查 `session_turn_index`，不触碰 `session_turns` 与 `session_item_outputs`；
//! - 双向窗口 `query_turns_around` / `query_turns_around_id` 只查 `session_turns` 与 `session_turn_index`，
//!   默认不加载大输出 Blob；
//! - 单条按需补水 `hydrate_output` 仅按主键 `(session_id, blob_id)` 解压对应大输出。

use anyhow::{Context, ensure};
use elves_protocol_types::{TurnRef, merge_turn_internal_meta, split_turn_internal_meta};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

use crate::blob_codec::{
    DEFAULT_DEFER_OUTPUT_BYTES, MAX_HYDRATED_BLOB_BYTES, build_text_preview,
    decompress_utf8_with_limit, defer_turn_outputs_for_view,
    extract_and_defer_turn_outputs_with_existing, turn_has_deferred_output,
};
use crate::legacy_import::is_metrics_retired_turn;
use crate::schema::{SCHEMA_VERSION, with_savepoint};

/// 用户轻目录 `user_preview` 最大预览字符数。
const USER_PREVIEW_MAX_CHARS: usize = 200;

/// 会话元数据记录（对应 `session_meta` 表）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub session_id: String,
    pub backend: String,
    pub instance_id: String,
    pub native_id: String,
    pub title: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub turn_count: i64,
    pub legacy_source_mtime_ms: Option<i64>,
    pub schema_version: i64,
    /// ARCH-R01：记录镜像最近一次提交落盘对应的内容代次，供只读端点与所属后端当前代次比对新鲜度。
    #[serde(default)]
    pub content_generation: u64,
}

impl SessionMeta {
    /// 构造默认 `schema_version = SCHEMA_VERSION`、`content_generation = 0` 的会话元数据。
    pub fn new(
        session_id: impl Into<String>,
        backend: impl Into<String>,
        instance_id: impl Into<String>,
        native_id: impl Into<String>,
        title: impl Into<String>,
        created_at_ms: i64,
        updated_at_ms: i64,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            backend: backend.into(),
            instance_id: instance_id.into(),
            native_id: native_id.into(),
            title: title.into(),
            created_at_ms,
            updated_at_ms,
            turn_count: 0,
            legacy_source_mtime_ms: None,
            schema_version: SCHEMA_VERSION,
            content_generation: 0,
        }
    }

    pub fn with_content_generation(mut self, content_generation: u64) -> Self {
        self.content_generation = content_generation;
        self
    }
}

/// 轻用户消息目录条目（对应 `session_turn_index` 表）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnIndexEntry {
    pub session_id: String,
    pub turn_seq: i64,
    pub turn_id: String,
    pub role: String,
    pub user_preview: String,
    pub created_at_ms: i64,
    pub status: String,
    pub item_count: i64,
    pub has_deferred_output: bool,
}

/// 窗口查询返回的轻量轮次记录（对应 `session_turns` 公开载荷列 + 内部状态列 + 拆离标记）。
///
/// ARCH-R05 阶段 B：`payload` 仅存公开载荷（结构层私有 `_` 字段已物理分离至 `internal_meta`），
/// 对外序列化自动跳过 `internal_meta`；需要后端展示投影或状态机续跑时调用 [`StoredTurn::into_internal_turn`]。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredTurn {
    pub session_id: String,
    pub turn_seq: i64,
    pub turn_id: String,
    pub payload: Value,
    #[serde(skip)]
    pub internal_meta: Value,
    pub updated_at_ms: i64,
    pub has_deferred_output: bool,
}

impl StoredTurn {
    /// 将分离存储的 `internal_meta` 无损合并回 `payload`，供后端展示投影器或状态机消费。
    pub fn into_internal_turn(mut self) -> Value {
        merge_turn_internal_meta(&mut self.payload, &self.internal_meta);
        self.payload
    }

    /// 借用视图版本：克隆 `payload` 并合并 `internal_meta`。
    pub fn as_internal_turn(&self) -> Value {
        let mut merged = self.payload.clone();
        merge_turn_internal_meta(&mut merged, &self.internal_meta);
        merged
    }
}

/// 双向窗口定位结果（供虚拟列表锚点跳定位与按需翻页）。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnWindow {
    pub session_id: String,
    pub anchor_turn_seq: Option<i64>,
    pub turns: Vec<StoredTurn>,
    pub has_older: bool,
    pub has_newer: bool,
    pub total_turns: i64,
}

/// 单次 WAL 只读快照内的历史分页查询结果（供 `/api/read/history` SQLite 主读路径，ARCH-R02 阶段 A）。
#[derive(Clone, Debug, PartialEq)]
pub struct HistoryPageSnapshot {
    /// 全量活跃轮次 ID 列表（按时间由旧到新升序）。
    pub turn_ids: Vec<String>,
    /// 当前分页窗口内的轻量轮次列表（按由新到旧降序，大输出已替换为 `deferOutput` 存根）。
    pub turns_desc: Vec<StoredTurn>,
    /// 本页在全量 `turn_ids` 中的起始下标（`0` 表示已到最早页，无下一页游标）。
    pub start_index: usize,
    /// 本页在全量 `turn_ids` 中的结束下标（开区间，`end_index == turn_ids.len()` 表示包含最新轮次）。
    pub end_index: usize,
    /// 调用方传入的 `cursor` 是否超出当前总轮次数（合法性由调用方映射为 HTTP 400）。
    pub cursor_out_of_range: bool,
    /// 当 `include_latest_plan = true` 时，同快照内查到的最新数组型 `plan` 字段（供 Claude `sessionPlan`）。
    pub latest_plan: Option<Value>,
}

/// 单轮增量写入参数。
#[derive(Clone, Debug)]
pub struct UpsertTurnOptions {
    /// 大输出自动拆离阈值（字节），默认 `DEFAULT_DEFER_OUTPUT_BYTES`。
    pub defer_threshold_bytes: usize,
    /// 本轮更新时间（毫秒）。
    pub updated_at_ms: i64,
    /// 可选显式创建时间（缺省时自动从轮次载荷提取，提取失败回退 `updated_at_ms`）。
    pub created_at_ms: Option<i64>,
    /// 可选显式角色覆盖（缺省时自动根据 `items` 推断）。
    pub role: Option<String>,
    /// 可选显式用户预览覆盖（缺省时自动从 `userMessage` 提取）。
    pub user_preview: Option<String>,
}

impl UpsertTurnOptions {
    pub fn new(updated_at_ms: i64) -> Self {
        Self {
            defer_threshold_bytes: DEFAULT_DEFER_OUTPUT_BYTES,
            updated_at_ms,
            created_at_ms: None,
            role: None,
            user_preview: None,
        }
    }

    pub fn with_defer_threshold(mut self, threshold_bytes: usize) -> Self {
        self.defer_threshold_bytes = threshold_bytes;
        self
    }
}

/// 单轮增量写入结果摘要。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpsertTurnReceipt {
    pub turn_seq: i64,
    pub turn_id: String,
    pub deferred_blob_ids: Vec<String>,
    pub removed_orphan_blobs: usize,
    pub has_deferred_output: bool,
    /// 本轮实际触发 gzip 压缩的次数（命中既有 `blob_id` 跳过压缩时不计入）。
    pub compression_calls: usize,
    /// 本轮因已存在相同 `blob_id` 而跳过压缩与写入的复用大输出数。
    pub skipped_existing_blobs: usize,
}

/// 级联删除会话时的 4 表清理统计。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSessionReport {
    pub deleted_meta: usize,
    pub deleted_turn_index: usize,
    pub deleted_turns: usize,
    pub deleted_item_outputs: usize,
}

impl DeleteSessionReport {
    pub fn deleted_any(&self) -> bool {
        self.deleted_meta > 0
            || self.deleted_turn_index > 0
            || self.deleted_turns > 0
            || self.deleted_item_outputs > 0
    }
}

/// 启动期两库崩溃窗口对账的轻量索引行（仅查 `session_meta` 与 `session_turn_index`，
/// 零 `JOIN session_turns`、零大 JSON 读取与反序列化）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRecoveryIndexRow {
    pub meta: SessionMeta,
    pub last_turn_seq: Option<i64>,
    pub last_turn_id: Option<String>,
    pub last_turn_status: Option<String>,
    pub last_turn_has_deferred_output: bool,
}

/// 单轮恢复读取记录别名（与 [`StoredTurn`] 同构，便于跨层按需对账调用）。
pub type StoredTurnRecord = StoredTurn;

/// 启动期两库崩溃窗口对账轻量快照（ARCH-R02 复核补充）：
/// 仅包含 `session_meta` 与最新 1 条活跃轮次元数据/载荷，不加载整会话历史与大输出 Blob。
#[derive(Clone, Debug, PartialEq)]
pub struct SessionRecoverySnapshot {
    pub meta: SessionMeta,
    pub last_turn_id: Option<String>,
    pub last_turn_status: Option<String>,
    pub last_turn: Option<StoredTurn>,
}

/// 幂等写入或更新会话元数据。
pub fn upsert_session_meta(conn: &Connection, meta: &SessionMeta) -> anyhow::Result<()> {
    ensure!(!meta.session_id.trim().is_empty(), "session_id 不能为空");
    let content_gen_sql = i64::try_from(meta.content_generation).unwrap_or(i64::MAX);
    conn.execute(
        "INSERT INTO session_meta (
            session_id, backend, instance_id, native_id, title,
            created_at_ms, updated_at_ms, turn_count, legacy_source_mtime_ms,
            schema_version, content_generation
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
        ON CONFLICT(session_id) DO UPDATE SET
            backend = excluded.backend,
            instance_id = excluded.instance_id,
            native_id = excluded.native_id,
            title = excluded.title,
            created_at_ms = excluded.created_at_ms,
            updated_at_ms = excluded.updated_at_ms,
            turn_count = excluded.turn_count,
            legacy_source_mtime_ms = excluded.legacy_source_mtime_ms,
            schema_version = excluded.schema_version,
            content_generation = MAX(session_meta.content_generation, excluded.content_generation)",
        params![
            meta.session_id,
            meta.backend,
            meta.instance_id,
            meta.native_id,
            meta.title,
            meta.created_at_ms,
            meta.updated_at_ms,
            meta.turn_count,
            meta.legacy_source_mtime_ms,
            if meta.schema_version > 0 {
                meta.schema_version
            } else {
                SCHEMA_VERSION
            },
            content_gen_sql,
        ],
    )
    .with_context(|| format!("写入会话元数据失败：{}", meta.session_id))?;
    Ok(())
}

/// 仅在 `session_meta` 已存在时同步更新元数据字段（保留既有 `turn_count` 与 `legacy_source_mtime_ms`）。
///
/// 返回 `Ok(true)` 表示命中并更新了既有记录，`Ok(false)` 表示该会话尚未导入/镜像入库
/// （绝不插入空壳 `session_meta` 阻断后续冷会话惰性导入）。
pub fn update_existing_session_meta(conn: &Connection, meta: &SessionMeta) -> anyhow::Result<bool> {
    ensure!(!meta.session_id.trim().is_empty(), "session_id 不能为空");
    let changed = conn
        .execute(
            "UPDATE session_meta
             SET backend = ?2,
                 instance_id = ?3,
                 native_id = ?4,
                 title = ?5,
                 created_at_ms = ?6,
                 updated_at_ms = MAX(updated_at_ms, ?7),
                 schema_version = ?8
             WHERE session_id = ?1",
            params![
                meta.session_id,
                meta.backend,
                meta.instance_id,
                meta.native_id,
                meta.title,
                meta.created_at_ms,
                meta.updated_at_ms,
                if meta.schema_version > 0 {
                    meta.schema_version
                } else {
                    SCHEMA_VERSION
                },
            ],
        )
        .with_context(|| format!("更新既有会话元数据失败：{}", meta.session_id))?;
    Ok(changed > 0)
}

/// 读取指定会话的元数据。
pub fn get_session_meta(
    conn: &Connection,
    session_id: &str,
) -> anyhow::Result<Option<SessionMeta>> {
    conn.query_row(
        "SELECT session_id, backend, instance_id, native_id, title,
                created_at_ms, updated_at_ms, turn_count, legacy_source_mtime_ms,
                schema_version, content_generation
         FROM session_meta
         WHERE session_id = ?1",
        params![session_id],
        |row| {
            let content_gen_raw: i64 = row.get(10)?;
            Ok(SessionMeta {
                session_id: row.get(0)?,
                backend: row.get(1)?,
                instance_id: row.get(2)?,
                native_id: row.get(3)?,
                title: row.get(4)?,
                created_at_ms: row.get(5)?,
                updated_at_ms: row.get(6)?,
                turn_count: row.get(7)?,
                legacy_source_mtime_ms: row.get(8)?,
                schema_version: row.get(9)?,
                content_generation: u64::try_from(content_gen_raw.max(0)).unwrap_or(0),
            })
        },
    )
    .optional()
    .with_context(|| format!("查询会话元数据失败：{session_id}"))
}

/// OPT-055：启动期两库崩溃窗口对账的轻量索引查询（只读 `session_meta` 与 `session_turn_index` 末轮索引，
/// 严禁 `JOIN session_turns`，避免冷启动全表反序列化数百条末轮大 JSON 推高进程堆水位）。
pub fn list_backend_session_recovery_index(
    conn: &Connection,
    backend: &str,
) -> anyhow::Result<Vec<SessionRecoveryIndexRow>> {
    let mut stmt = conn.prepare(
        "SELECT
            m.session_id,
            m.backend,
            m.instance_id,
            m.native_id,
            m.title,
            m.created_at_ms,
            m.updated_at_ms,
            m.turn_count,
            m.legacy_source_mtime_ms,
            m.schema_version,
            m.content_generation,
            idx.turn_seq,
            idx.turn_id,
            idx.status,
            idx.has_deferred_output
         FROM session_meta m
         LEFT JOIN session_turn_index idx
           ON idx.session_id = m.session_id
          AND idx.turn_seq = (
              SELECT MAX(i2.turn_seq)
              FROM session_turn_index i2
              WHERE i2.session_id = m.session_id
          )
         WHERE m.backend = ?1
         ORDER BY m.session_id ASC",
    )?;
    let rows = stmt.query_map(params![backend], |row| {
        let content_gen_raw: i64 = row.get(10)?;
        let meta = SessionMeta {
            session_id: row.get(0)?,
            backend: row.get(1)?,
            instance_id: row.get(2)?,
            native_id: row.get(3)?,
            title: row.get(4)?,
            created_at_ms: row.get(5)?,
            updated_at_ms: row.get(6)?,
            turn_count: row.get(7)?,
            legacy_source_mtime_ms: row.get(8)?,
            schema_version: row.get(9)?,
            content_generation: u64::try_from(content_gen_raw.max(0)).unwrap_or(0),
        };
        let last_turn_seq: Option<i64> = row.get(11)?;
        let last_turn_id: Option<String> = row.get(12)?;
        let last_turn_status: Option<String> = row.get(13)?;
        let has_deferred: Option<i64> = row.get(14)?;
        Ok(SessionRecoveryIndexRow {
            meta,
            last_turn_seq,
            last_turn_id,
            last_turn_status,
            last_turn_has_deferred_output: has_deferred.unwrap_or(0) != 0,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// OPT-055：单会话末轮按主键按需读取（仅在轻索引判定需要恢复新建/未同步/非终态/活跃态会话时调用）。
pub fn load_session_turn_for_recovery(
    conn: &Connection,
    session_id: &str,
    turn_seq: i64,
) -> anyhow::Result<Option<StoredTurnRecord>> {
    let row = conn
        .query_row(
            "SELECT
                idx.turn_id,
                t.payload_json,
                t.internal_meta_json,
                t.updated_at_ms,
                idx.has_deferred_output
             FROM session_turns t
             LEFT JOIN session_turn_index idx
               ON idx.session_id = t.session_id
              AND idx.turn_seq = t.turn_seq
             WHERE t.session_id = ?1 AND t.turn_seq = ?2",
            params![session_id, turn_seq],
            |row| {
                let turn_id: Option<String> = row.get(0)?;
                let payload_json: String = row.get(1)?;
                let internal_meta_json: Option<String> = row.get(2)?;
                let updated_at_ms: i64 = row.get(3)?;
                let has_deferred: Option<i64> = row.get(4)?;
                Ok((
                    turn_id,
                    payload_json,
                    internal_meta_json,
                    updated_at_ms,
                    has_deferred,
                ))
            },
        )
        .optional()
        .with_context(|| format!("按需读取恢复末轮失败：{session_id}#{turn_seq}"))?;
    let Some((turn_id, raw_payload, internal_meta_json, updated_at_ms, has_deferred)) = row else {
        return Ok(None);
    };
    let Ok(payload) = serde_json::from_str::<Value>(&raw_payload) else {
        return Ok(None);
    };
    let resolved_turn_id = turn_id
        .or_else(|| payload["id"].as_str().map(str::to_owned))
        .unwrap_or_default();
    let internal_meta = internal_meta_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .unwrap_or(Value::Null);
    Ok(Some(StoredTurn {
        session_id: session_id.to_owned(),
        turn_seq,
        turn_id: resolved_turn_id,
        payload,
        internal_meta,
        updated_at_ms,
        has_deferred_output: has_deferred.unwrap_or(0) != 0,
    }))
}

/// ARCH-R02 复核补充：一次性读取指定后端在 `session-store.db` 中的全部会话元信息及各自最新 1 条轮次快照，
/// 供兼容调用与既有单测使用；内部复用轻索引查询与单点按需读，消除重复 SQL。
pub fn list_backend_session_recovery_snapshots(
    conn: &Connection,
    backend: &str,
) -> anyhow::Result<Vec<SessionRecoverySnapshot>> {
    let index_rows = list_backend_session_recovery_index(conn, backend)?;
    let mut out = Vec::with_capacity(index_rows.len());
    for row in index_rows {
        let last_turn = match row.last_turn_seq {
            Some(turn_seq) => load_session_turn_for_recovery(conn, &row.meta.session_id, turn_seq)?,
            None => None,
        };
        out.push(SessionRecoverySnapshot {
            meta: row.meta,
            last_turn_id: row.last_turn_id,
            last_turn_status: row.last_turn_status,
            last_turn,
        });
    }
    Ok(out)
}

/// 读取全库既有 `session_meta.content_generation` 的最大值，用于进程重启后继续严格单调递增分配内容代次。
pub fn get_max_content_generation(conn: &Connection) -> anyhow::Result<u64> {
    let max_val: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(content_generation), 0) FROM session_meta",
            [],
            |row| row.get(0),
        )
        .context("查询 session_meta 最大 content_generation 失败")?;
    Ok(u64::try_from(max_val.max(0)).unwrap_or(0))
}

/// O(1) 单轮增量写入/覆写更新：自动压缩拆离大输出、清理同轮孤儿 Blob 并同步轻索引与 `session_meta.turn_count`。
pub fn upsert_turn(
    conn: &Connection,
    session_id: &str,
    turn_seq: i64,
    turn_payload: &Value,
    options: &UpsertTurnOptions,
) -> anyhow::Result<UpsertTurnReceipt> {
    upsert_turn_inner(conn, session_id, turn_seq, turn_payload, options, true)
}

/// 批量导入内部辅助：写入单轮正文、大输出 Blob 与轻索引，跳过中间 `SELECT COUNT(*)` 统计，
/// 由批量调用方在循环末一次性回写 `session_meta.turn_count`，消除 O(N²) 索引扫描。
pub(crate) fn upsert_turn_without_meta_count(
    conn: &Connection,
    session_id: &str,
    turn_seq: i64,
    turn_payload: &Value,
    options: &UpsertTurnOptions,
) -> anyhow::Result<UpsertTurnReceipt> {
    upsert_turn_inner(conn, session_id, turn_seq, turn_payload, options, false)
}

fn upsert_turn_inner(
    conn: &Connection,
    session_id: &str,
    turn_seq: i64,
    turn_payload: &Value,
    options: &UpsertTurnOptions,
    sync_meta_turn_count: bool,
) -> anyhow::Result<UpsertTurnReceipt> {
    ensure!(!session_id.trim().is_empty(), "session_id 不能为空");
    ensure!(turn_seq >= 0, "turn_seq 必须为非负整数");

    let (inferred_role, inferred_preview) = extract_role_and_user_preview(turn_payload);
    let role = options.role.clone().unwrap_or(inferred_role);
    let user_preview = options.user_preview.clone().unwrap_or(inferred_preview);
    let created_at_ms = options
        .created_at_ms
        .or_else(|| extract_turn_created_at_ms(turn_payload))
        .unwrap_or(options.updated_at_ms);

    with_savepoint(conn, "elves_upsert_turn", |tx| {
        // 先读取该轮已有的 blob_id：一方面在拆离阶段跳过已存在相同 blob_id 的重复压缩与写库，
        // 另一方面用于精准删除覆写后不再被引用的孤儿 Blob。
        let existing_blob_ids = load_turn_blob_ids(tx, session_id, turn_seq)?;
        let mut extraction = extract_and_defer_turn_outputs_with_existing(
            turn_payload,
            turn_seq,
            options.defer_threshold_bytes,
            &existing_blob_ids,
        )?;
        let turn_ref = TurnRef::new(&extraction.payload);
        let turn_id = turn_ref
            .turn_id()
            .filter(|id| !id.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("turn-{turn_seq}"));
        let status = turn_ref.status_str().unwrap_or("unknown").to_owned();
        let item_count = i64::try_from(turn_ref.items().count()).unwrap_or(i64::MAX);
        // ARCH-R05 阶段 B：写入 SQLite 时将结构层私有 `_` 状态物理分离到 `internal_meta_json` 列，
        // `payload_json` 仅存纯公开载荷，工具载荷中的用户 `_` 字段原样保留。
        let internal_meta = split_turn_internal_meta(&mut extraction.payload);
        let payload_json =
            serde_json::to_string(&extraction.payload).context("序列化轻量公开轮次载荷失败")?;
        let internal_meta_json =
            serde_json::to_string(&internal_meta).context("序列化轮次内部状态元数据失败")?;

        for blob in &extraction.new_blobs {
            let raw_bytes = i64::try_from(blob.raw_bytes).unwrap_or(i64::MAX);
            tx.execute(
                "INSERT INTO session_item_outputs (
                    session_id, blob_id, turn_seq, item_id, field_name, codec, raw_bytes, compressed_blob
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                ON CONFLICT(session_id, blob_id) DO UPDATE SET
                    turn_seq = excluded.turn_seq,
                    item_id = excluded.item_id,
                    field_name = excluded.field_name,
                    codec = excluded.codec,
                    raw_bytes = excluded.raw_bytes,
                    compressed_blob = excluded.compressed_blob",
                params![
                    session_id,
                    blob.blob_id,
                    blob.turn_seq,
                    blob.item_id,
                    blob.field_name,
                    blob.codec,
                    raw_bytes,
                    blob.compressed_blob,
                ],
            )
            .with_context(|| {
                format!(
                    "写入大输出 Blob 失败：session={session_id}, blob={}",
                    blob.blob_id
                )
            })?;
        }

        let mut removed_orphan_blobs = 0usize;
        if extraction.referenced_blob_ids.is_empty() {
            if !existing_blob_ids.is_empty() {
                removed_orphan_blobs = tx.execute(
                    "DELETE FROM session_item_outputs WHERE session_id = ?1 AND turn_seq = ?2",
                    params![session_id, turn_seq],
                )?;
            }
        } else {
            for old_blob_id in existing_blob_ids {
                if !extraction.referenced_blob_ids.contains(&old_blob_id) {
                    removed_orphan_blobs += tx.execute(
                        "DELETE FROM session_item_outputs
                         WHERE session_id = ?1 AND turn_seq = ?2 AND blob_id = ?3",
                        params![session_id, turn_seq, old_blob_id],
                    )?;
                }
            }
        }

        tx.execute(
            "INSERT INTO session_turns (session_id, turn_seq, turn_id, payload_json, internal_meta_json, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(session_id, turn_seq) DO UPDATE SET
                turn_id = excluded.turn_id,
                payload_json = excluded.payload_json,
                internal_meta_json = excluded.internal_meta_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                session_id,
                turn_seq,
                turn_id,
                payload_json,
                internal_meta_json,
                options.updated_at_ms
            ],
        )
        .with_context(|| {
            format!("写入 session_turns 失败：session={session_id}, seq={turn_seq}")
        })?;

        tx.execute(
            "INSERT INTO session_turn_index (
                session_id, turn_seq, turn_id, role, user_preview,
                created_at_ms, status, item_count, has_deferred_output
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            ON CONFLICT(session_id, turn_seq) DO UPDATE SET
                turn_id = excluded.turn_id,
                role = excluded.role,
                user_preview = excluded.user_preview,
                created_at_ms = excluded.created_at_ms,
                status = excluded.status,
                item_count = excluded.item_count,
                has_deferred_output = excluded.has_deferred_output",
            params![
                session_id,
                turn_seq,
                turn_id,
                role,
                user_preview,
                created_at_ms,
                status,
                item_count,
                i64::from(extraction.has_deferred_output),
            ],
        )
        .with_context(|| {
            format!("写入 session_turn_index 失败：session={session_id}, seq={turn_seq}")
        })?;

        if sync_meta_turn_count {
            // 若 session_meta 已存在，同步刷新 turn_count 与 updated_at_ms。
            tx.execute(
                "UPDATE session_meta
                 SET turn_count = (SELECT COUNT(*) FROM session_turns WHERE session_id = ?1),
                     updated_at_ms = MAX(updated_at_ms, ?2)
                 WHERE session_id = ?1",
                params![session_id, options.updated_at_ms],
            )?;
        }

        Ok(UpsertTurnReceipt {
            turn_seq,
            turn_id,
            deferred_blob_ids: extraction
                .new_blobs
                .into_iter()
                .map(|blob| blob.blob_id)
                .collect(),
            removed_orphan_blobs,
            has_deferred_output: extraction.has_deferred_output,
            compression_calls: extraction.compression_calls,
            skipped_existing_blobs: extraction.skipped_existing_blobs,
        })
    })
}

/// 按主键 `(session_id, blob_id)` 单条按需解压补水大输出原文。
///
/// 解压前先校验 `session_item_outputs.raw_bytes` 不得为负且不得超过 [`MAX_HYDRATED_BLOB_BYTES`]，
/// 解压时以 `min(raw_bytes, MAX_HYDRATED_BLOB_BYTES)` 作为流式读取硬上限，并在解压后校验实际字节数
/// 严格等于 `raw_bytes`，防止压缩炸弹或损坏行引发 OOM / 静默截断。
pub fn hydrate_output(
    conn: &Connection,
    session_id: &str,
    blob_id: &str,
) -> anyhow::Result<Option<String>> {
    let row: Option<(String, i64, Vec<u8>)> = conn
        .query_row(
            "SELECT codec, raw_bytes, compressed_blob
             FROM session_item_outputs
             WHERE session_id = ?1 AND blob_id = ?2",
            params![session_id, blob_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .with_context(|| format!("读取大输出 Blob 失败：session={session_id}, blob={blob_id}"))?;

    let Some((codec, raw_bytes_sql, compressed)) = row else {
        return Ok(None);
    };

    ensure!(
        raw_bytes_sql >= 0,
        "大输出 Blob 元数据异常（raw_bytes={raw_bytes_sql} < 0）：session={session_id}, blob={blob_id}"
    );
    let expected_raw_bytes = usize::try_from(raw_bytes_sql).with_context(|| {
        format!(
            "大输出 Blob raw_bytes 超出平台范围（raw_bytes={raw_bytes_sql}）：session={session_id}, blob={blob_id}"
        )
    })?;
    ensure!(
        expected_raw_bytes <= MAX_HYDRATED_BLOB_BYTES,
        "大输出 Blob 声明大小超过安全上限（{expected_raw_bytes} > {MAX_HYDRATED_BLOB_BYTES} 字节）：session={session_id}, blob={blob_id}"
    );

    let max_allowed = expected_raw_bytes.min(MAX_HYDRATED_BLOB_BYTES);
    let text = decompress_utf8_with_limit(&codec, &compressed, max_allowed)
        .with_context(|| format!("解压大输出 Blob 失败：session={session_id}, blob={blob_id}"))?;
    ensure!(
        text.len() == expected_raw_bytes,
        "大输出 Blob 解压实际字节数与 raw_bytes 不一致（actual={} != expected={}）：session={session_id}, blob={blob_id}",
        text.len(),
        expected_raw_bytes
    );
    Ok(Some(text))
}

/// 毫秒级查询会话全量轻用户消息目录（严格只读 `session_turn_index`，不触碰正文与 Blob 表）。
pub fn list_user_index(conn: &Connection, session_id: &str) -> anyhow::Result<Vec<TurnIndexEntry>> {
    let mut stmt = conn
        .prepare(
            "SELECT session_id, turn_seq, turn_id, role, user_preview,
                    created_at_ms, status, item_count, has_deferred_output
             FROM session_turn_index
             WHERE session_id = ?1
             ORDER BY turn_seq ASC",
        )
        .context("预编译 list_user_index SQL 失败")?;

    let rows = stmt.query_map(params![session_id], |row| {
        Ok(TurnIndexEntry {
            session_id: row.get(0)?,
            turn_seq: row.get(1)?,
            turn_id: row.get(2)?,
            role: row.get(3)?,
            user_preview: row.get(4)?,
            created_at_ms: row.get(5)?,
            status: row.get(6)?,
            item_count: row.get(7)?,
            has_deferred_output: row.get::<_, i64>(8)? != 0,
        })
    })?;

    rows.collect::<Result<Vec<_>, _>>()
        .with_context(|| format!("读取轻用户消息目录失败：{session_id}"))
}

/// 在给定连接上固定单一 WAL 只读快照事务，保证多条 `SELECT` 读取同一逻辑快照；
/// 若外部调用方已处于显式事务中则直接复用外层快照，避免嵌套 `BEGIN` 报错。
fn with_readonly_snapshot<T, F>(conn: &Connection, f: F) -> anyhow::Result<T>
where
    F: FnOnce(&Connection) -> anyhow::Result<T>,
{
    if !conn.is_autocommit() {
        return f(conn);
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)
        .context("开启 SQLite WAL 只读快照事务失败")?;
    let result = f(&tx);
    // 只读快照在退出时自动 ROLLBACK 释放 WAL 读标记，既不写盘也完全兼容 `PRAGMA query_only = ON`。
    drop(tx);
    result
}

/// 构造指定会话的空双向轮次窗口（无锚点、无轮次、无前后页，`total_turns` 饱和转换至 `i64`）。
pub fn empty_turn_window(session_id: &str, total_turns: usize) -> TurnWindow {
    TurnWindow {
        session_id: session_id.to_owned(),
        anchor_turn_seq: None,
        turns: Vec::new(),
        has_older: false,
        has_newer: false,
        total_turns: i64::try_from(total_turns).unwrap_or(i64::MAX),
    }
}

/// 原生 SQL 双向窗口定位：围绕 `anchor_turn_seq` 取前 `before` 条 + 锚点 + 后 `after` 条轻量轮次。
///
/// 边界语义：
/// - 全部多条 `SELECT` 包裹在单一 WAL 只读快照事务中，消除并发删/改/追加引发的快照撕裂与锚点失联；
/// - 读快照中会话无轮次或已被删空时干净返回空窗口（`anchor_turn_seq = None`, `has_older = false`, `has_newer = false`）；
/// - `anchor_turn_seq` 不存在（稀疏序号或越界）时，优先收敛到 `<= anchor_turn_seq` 的最大序号，
///   若所有轮次都大于 `anchor_turn_seq` 则收敛到最小序号；
/// - 使用 `LIMIT (n + 1)` 探测法精确计算 `has_older` / `has_newer`，天然支持稀疏 `turn_seq` 且不扫描 Blob 表。
pub fn query_turns_around(
    conn: &Connection,
    session_id: &str,
    anchor_turn_seq: i64,
    before: usize,
    after: usize,
) -> anyhow::Result<TurnWindow> {
    with_readonly_snapshot(conn, |tx| {
        query_turns_around_in_snapshot(tx, session_id, anchor_turn_seq, before, after)
    })
}

fn query_turns_around_in_snapshot(
    conn: &Connection,
    session_id: &str,
    anchor_turn_seq: i64,
    before: usize,
    after: usize,
) -> anyhow::Result<TurnWindow> {
    let total_turns: i64 = conn.query_row(
        "SELECT COUNT(*) FROM session_turns WHERE session_id = ?1",
        params![session_id],
        |row| row.get(0),
    )?;
    if total_turns == 0 {
        return Ok(empty_turn_window(session_id, 0));
    }

    let resolved_anchor: Option<i64> = match conn
        .query_row(
            "SELECT turn_seq FROM session_turns
             WHERE session_id = ?1 AND turn_seq <= ?2
             ORDER BY turn_seq DESC
             LIMIT 1",
            params![session_id, anchor_turn_seq],
            |row| row.get(0),
        )
        .optional()?
    {
        Some(seq) => Some(seq),
        None => conn
            .query_row(
                "SELECT turn_seq FROM session_turns
                 WHERE session_id = ?1
                 ORDER BY turn_seq ASC
                 LIMIT 1",
                params![session_id],
                |row| row.get(0),
            )
            .optional()?,
    };
    let Some(resolved_anchor) = resolved_anchor else {
        return Ok(empty_turn_window(session_id, 0));
    };

    let older_limit = i64::try_from(before.saturating_add(1)).unwrap_or(i64::MAX);
    let mut older_stmt = conn.prepare(
        "SELECT t.session_id, t.turn_seq, t.turn_id, t.payload_json, t.internal_meta_json,
                t.updated_at_ms, COALESCE(i.has_deferred_output, 0)
         FROM session_turns t
         LEFT JOIN session_turn_index i
           ON i.session_id = t.session_id AND i.turn_seq = t.turn_seq
         WHERE t.session_id = ?1 AND t.turn_seq < ?2
         ORDER BY t.turn_seq DESC
         LIMIT ?3",
    )?;
    let mut older = older_stmt
        .query_map(
            params![session_id, resolved_anchor, older_limit],
            map_stored_turn,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    let has_older = older.len() > before;
    if has_older {
        older.truncate(before);
    }
    older.reverse();

    let newer_take = 1usize.saturating_add(after);
    let newer_limit = i64::try_from(newer_take.saturating_add(1)).unwrap_or(i64::MAX);
    let mut newer_stmt = conn.prepare(
        "SELECT t.session_id, t.turn_seq, t.turn_id, t.payload_json, t.internal_meta_json,
                t.updated_at_ms, COALESCE(i.has_deferred_output, 0)
         FROM session_turns t
         LEFT JOIN session_turn_index i
           ON i.session_id = t.session_id AND i.turn_seq = t.turn_seq
         WHERE t.session_id = ?1 AND t.turn_seq >= ?2
         ORDER BY t.turn_seq ASC
         LIMIT ?3",
    )?;
    let mut anchor_and_newer = newer_stmt
        .query_map(
            params![session_id, resolved_anchor, newer_limit],
            map_stored_turn,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    let has_newer = anchor_and_newer.len() > newer_take;
    if has_newer {
        anchor_and_newer.truncate(newer_take);
    }

    let mut turns = Vec::with_capacity(older.len() + anchor_and_newer.len());
    turns.extend(older);
    turns.extend(anchor_and_newer);

    Ok(TurnWindow {
        session_id: session_id.to_owned(),
        anchor_turn_seq: Some(resolved_anchor),
        turns,
        has_older,
        has_newer,
        total_turns,
    })
}

/// 按 `turn_id` 双向窗口定位：在单一 WAL 只读快照内完成 `turn_id -> turn_seq` 解析与窗口查询，
/// 若目标 `turn_id` 不存在，返回 `Ok(None)`。
pub fn query_turns_around_id(
    conn: &Connection,
    session_id: &str,
    turn_id: &str,
    before: usize,
    after: usize,
) -> anyhow::Result<Option<TurnWindow>> {
    with_readonly_snapshot(conn, |tx| {
        let turn_seq: Option<i64> = match tx
            .query_row(
                "SELECT turn_seq FROM session_turn_index
                 WHERE session_id = ?1 AND turn_id = ?2
                 ORDER BY turn_seq ASC
                 LIMIT 1",
                params![session_id, turn_id],
                |row| row.get(0),
            )
            .optional()?
        {
            Some(seq) => Some(seq),
            None => tx
                .query_row(
                    "SELECT turn_seq FROM session_turns
                     WHERE session_id = ?1 AND turn_id = ?2
                     ORDER BY turn_seq ASC
                     LIMIT 1",
                    params![session_id, turn_id],
                    |row| row.get(0),
                )
                .optional()?,
        };

        let Some(anchor_seq) = turn_seq else {
            return Ok(None);
        };
        query_turns_around_in_snapshot(tx, session_id, anchor_seq, before, after).map(Some)
    })
}

/// ARCH-R02 阶段 A：在单一 WAL 只读快照内原子查询 `/api/read/history` 所需的一页轻量轮次、
/// 全量 `turn_ids` 轻索引以及可选最新 `plan`（供 Claude `sessionPlan`），零整会话正文读入且不查 Blob 表。
pub fn query_history_page(
    conn: &Connection,
    session_id: &str,
    cursor: Option<usize>,
    page_limit: usize,
    include_latest_plan: bool,
) -> anyhow::Result<HistoryPageSnapshot> {
    with_readonly_snapshot(conn, |tx| {
        let mut idx_stmt = tx
            .prepare(
                "SELECT turn_seq, turn_id
                 FROM session_turn_index
                 WHERE session_id = ?1
                 ORDER BY turn_seq ASC",
            )
            .context("预编译 query_history_page 索引 SQL 失败")?;
        let indexed: Vec<(i64, String)> = idx_stmt
            .query_map(params![session_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()
            .with_context(|| format!("读取历史分页轻索引失败：{session_id}"))?;

        let total = indexed.len();
        let turn_ids: Vec<String> = indexed.iter().map(|(_, id)| id.clone()).collect();
        let end_index = match cursor {
            None => total,
            Some(n) if n <= total => n,
            Some(_) => {
                return Ok(HistoryPageSnapshot {
                    turn_ids,
                    turns_desc: Vec::new(),
                    start_index: 0,
                    end_index: 0,
                    cursor_out_of_range: true,
                    latest_plan: None,
                });
            }
        };
        let start_index = end_index.saturating_sub(page_limit);

        let turns_desc = if start_index < end_index {
            let min_seq = indexed[start_index].0;
            let max_seq = indexed[end_index - 1].0;
            let mut turn_stmt = tx
                .prepare(
                    "SELECT t.session_id, t.turn_seq, t.turn_id, t.payload_json, t.internal_meta_json,
                            t.updated_at_ms, COALESCE(i.has_deferred_output, 0)
                     FROM session_turns AS t
                     LEFT JOIN session_turn_index AS i
                       ON i.session_id = t.session_id AND i.turn_seq = t.turn_seq
                     WHERE t.session_id = ?1 AND t.turn_seq >= ?2 AND t.turn_seq <= ?3
                     ORDER BY t.turn_seq DESC",
                )
                .context("预编译 query_history_page 轮次 SQL 失败")?;
            turn_stmt
                .query_map(params![session_id, min_seq, max_seq], map_stored_turn)?
                .collect::<Result<Vec<_>, _>>()
                .with_context(|| format!("读取历史分页轻量轮次失败：{session_id}"))?
        } else {
            Vec::new()
        };

        let latest_plan = if include_latest_plan {
            query_latest_turn_plan_in_snapshot(tx, session_id)?
        } else {
            None
        };

        Ok(HistoryPageSnapshot {
            turn_ids,
            turns_desc,
            start_index,
            end_index,
            cursor_out_of_range: false,
            latest_plan,
        })
    })
}

/// 在单一 WAL 只读快照内倒序查找会话最新一条带数组型 `plan` 字段的轮次快照（供 Claude `sessionPlan`）。
pub fn query_latest_turn_plan(
    conn: &Connection,
    session_id: &str,
) -> anyhow::Result<Option<Value>> {
    with_readonly_snapshot(conn, |tx| {
        query_latest_turn_plan_in_snapshot(tx, session_id)
    })
}

fn query_latest_turn_plan_in_snapshot(
    conn: &Connection,
    session_id: &str,
) -> anyhow::Result<Option<Value>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT json_extract(payload_json, '$.plan')
             FROM session_turns
             WHERE session_id = ?1 AND json_type(payload_json, '$.plan') = 'array'
             ORDER BY turn_seq DESC
             LIMIT 1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()
        .with_context(|| format!("读取最新会话计划失败：{session_id}"))?;
    raw.map(|text| serde_json::from_str::<Value>(&text))
        .transpose()
        .with_context(|| format!("反序列化最新会话计划失败：{session_id}"))
}

/// ARCH-R02 阶段 B：在单一 WAL 只读快照内从 SQLite 主存储完整加载会话全部轮次并原位还原 `deferOutput` 原文。
/// 若 `session_meta` 中尚无该会话记录，返回 `Ok(None)`（供调用方惰性回退导入旧 `{id}.json`）。
pub fn load_session_turns_hydrated(
    conn: &Connection,
    session_id: &str,
) -> anyhow::Result<Option<Vec<Value>>> {
    load_session_turns_inner(conn, session_id, true)
}

/// OPT-055（RW-1）：在单一 WAL 只读快照内从 SQLite 主存储加载会话全部轮次及 `internal_meta`，
/// 物理零触碰、零解压 `session_item_outputs` 大工具输出表（供冷统计等不读取工具输出正文的只读路径使用）。
/// 若 `session_meta` 中尚无该会话记录，返回 `Ok(None)`。
pub fn load_session_turns_unhydrated(
    conn: &Connection,
    session_id: &str,
) -> anyhow::Result<Option<Vec<Value>>> {
    load_session_turns_inner(conn, session_id, false)
}

fn load_session_turns_inner(
    conn: &Connection,
    session_id: &str,
    hydrate_blobs: bool,
) -> anyhow::Result<Option<Vec<Value>>> {
    with_readonly_snapshot(conn, |tx| {
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM session_meta WHERE session_id = ?1 LIMIT 1",
                params![session_id],
                |row| row.get(0),
            )
            .optional()
            .with_context(|| format!("检查会话元数据存在性失败：{session_id}"))?;
        if exists.is_none() {
            return Ok(None);
        }

        let mut stmt = tx
            .prepare(
                "SELECT t.payload_json, t.internal_meta_json, COALESCE(i.has_deferred_output, 0)
                 FROM session_turns AS t
                 LEFT JOIN session_turn_index AS i
                   ON i.session_id = t.session_id AND i.turn_seq = t.turn_seq
                 WHERE t.session_id = ?1
                 ORDER BY t.turn_seq ASC",
            )
            .context("预编译 load_session_turns 轮次 SQL 失败")?;
        let rows: Vec<(String, String, i64)> = stmt
            .query_map(params![session_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?
            .collect::<Result<Vec<_>, _>>()
            .with_context(|| format!("读取 SQLite 会话全部轮次失败：{session_id}"))?;

        let mut turns = Vec::with_capacity(rows.len());
        let mut needs_blobs = false;
        for (payload_json, internal_meta_json, has_deferred) in rows {
            let mut turn: Value = serde_json::from_str(&payload_json)
                .with_context(|| format!("反序列化 SQLite 轮次 JSON 失败：{session_id}"))?;
            if internal_meta_json != "{}" && !internal_meta_json.is_empty() {
                let internal_meta: Value = serde_json::from_str(&internal_meta_json)
                    .with_context(|| format!("反序列化 SQLite 内部状态元数据失败：{session_id}"))?;
                merge_turn_internal_meta(&mut turn, &internal_meta);
            }
            if hydrate_blobs && has_deferred != 0 {
                needs_blobs = true;
            }
            turns.push(turn);
        }

        if hydrate_blobs && needs_blobs {
            let mut blob_stmt = tx
                .prepare(
                    "SELECT blob_id, codec, compressed_blob
                     FROM session_item_outputs
                     WHERE session_id = ?1",
                )
                .context("预编译 load_session_turns_hydrated Blob SQL 失败")?;
            let blob_rows: Vec<(String, String, Vec<u8>)> = blob_stmt
                .query_map(params![session_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?
                .collect::<Result<Vec<_>, _>>()
                .with_context(|| format!("批量读取 SQLite 大输出 Blob 失败：{session_id}"))?;
            let mut blob_map: std::collections::HashMap<String, (String, Vec<u8>)> =
                std::collections::HashMap::with_capacity(blob_rows.len());
            for (blob_id, codec, compressed) in blob_rows {
                blob_map.insert(blob_id, (codec, compressed));
            }
            let mut decompressed_cache: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();
            for turn in &mut turns {
                crate::blob_codec::rehydrate_deferred_turn_outputs(turn, &mut |blob_id| {
                    if let Some(cached) = decompressed_cache.get(blob_id) {
                        return Ok(Some(cached.clone()));
                    }
                    let Some((codec, compressed)) = blob_map.get(blob_id) else {
                        return Ok(None);
                    };
                    let raw = crate::blob_codec::decompress_utf8(codec, compressed)?;
                    decompressed_cache.insert(blob_id.to_owned(), raw.clone());
                    Ok(Some(raw))
                })?;
            }
        }

        Ok(Some(turns))
    })
}

/// 事务级联清理指定会话在全部 4 张规范化表中的所有数据。
pub fn delete_session(conn: &Connection, session_id: &str) -> anyhow::Result<DeleteSessionReport> {
    with_savepoint(conn, "elves_delete_session", |tx| {
        let deleted_item_outputs = tx.execute(
            "DELETE FROM session_item_outputs WHERE session_id = ?1",
            params![session_id],
        )?;
        let deleted_turns = tx.execute(
            "DELETE FROM session_turns WHERE session_id = ?1",
            params![session_id],
        )?;
        let deleted_turn_index = tx.execute(
            "DELETE FROM session_turn_index WHERE session_id = ?1",
            params![session_id],
        )?;
        let deleted_meta = tx.execute(
            "DELETE FROM session_meta WHERE session_id = ?1",
            params![session_id],
        )?;
        Ok(DeleteSessionReport {
            deleted_meta,
            deleted_turn_index,
            deleted_turns,
            deleted_item_outputs,
        })
    })
}

/// 内部辅助：截断移除 `turn_seq >= from_turn_seq` 的多余轮次、索引及大输出 Blob（用于缩容/回退），
/// 返回实际被移除的 `session_turns` 行数。
pub(crate) fn prune_turns_from(
    conn: &Connection,
    session_id: &str,
    from_turn_seq: i64,
) -> anyhow::Result<usize> {
    conn.execute(
        "DELETE FROM session_item_outputs WHERE session_id = ?1 AND turn_seq >= ?2",
        params![session_id, from_turn_seq],
    )?;
    let removed_turns = conn.execute(
        "DELETE FROM session_turns WHERE session_id = ?1 AND turn_seq >= ?2",
        params![session_id, from_turn_seq],
    )?;
    conn.execute(
        "DELETE FROM session_turn_index WHERE session_id = ?1 AND turn_seq >= ?2",
        params![session_id, from_turn_seq],
    )?;
    Ok(removed_turns)
}

/// 纯内存轻用户消息目录投影（与 `list_user_index` 保持严格同口径、自动跳过 `_metricsRetired` 哨兵项）：
/// 供只读端点在镜像落后且会话已加载在内存时直接从内存主数据返回最新目录，零 SQLite 读取且零 gzip 压缩。
pub fn build_user_index_from_turns<T: std::borrow::Borrow<Value>>(
    session_id: &str,
    raw_turns: &[T],
    default_updated_at_ms: i64,
    defer_threshold_bytes: usize,
) -> Vec<TurnIndexEntry> {
    let mut entries = Vec::new();
    let mut turn_seq = 0i64;
    for raw_turn_item in raw_turns {
        let raw_turn = raw_turn_item.borrow();
        if is_metrics_retired_turn(raw_turn) {
            continue;
        }
        let current_seq = turn_seq;
        turn_seq += 1;
        let turn_ref = TurnRef::new(raw_turn);
        let turn_id = turn_ref
            .turn_id()
            .filter(|id| !id.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("turn-{current_seq}"));
        let status = turn_ref.status_str().unwrap_or("unknown").to_owned();
        let item_count = i64::try_from(turn_ref.items().count()).unwrap_or(i64::MAX);
        let (role, user_preview) = extract_role_and_user_preview(raw_turn);
        let created_at_ms = extract_turn_created_at_ms(raw_turn).unwrap_or(default_updated_at_ms);
        let has_deferred_output = turn_has_deferred_output(raw_turn, defer_threshold_bytes);
        entries.push(TurnIndexEntry {
            session_id: session_id.to_owned(),
            turn_seq: current_seq,
            turn_id,
            role,
            user_preview,
            created_at_ms,
            status,
            item_count,
            has_deferred_output,
        });
    }
    entries
}

/// 纯内存双向窗口定位（与 `query_turns_around` / `query_turns_around_id` 保持严格同口径）：
/// 供只读端点在镜像落后且会话已加载在内存时直接从内存主数据取同一窗口；仅对窗口内少量轮次生成
/// `deferOutput` 轻存根，不触发任何 gzip 压缩，也不遍历无关轮次正文。
#[allow(clippy::too_many_arguments)]
pub fn query_turns_around_from_turns<T: std::borrow::Borrow<Value>>(
    session_id: &str,
    raw_turns: &[T],
    anchor_turn_seq: Option<i64>,
    anchor_turn_id: Option<&str>,
    before: usize,
    after: usize,
    default_updated_at_ms: i64,
    defer_threshold_bytes: usize,
) -> anyhow::Result<TurnWindow> {
    let active_turns: Vec<&Value> = raw_turns
        .iter()
        .map(std::borrow::Borrow::borrow)
        .filter(|turn| !is_metrics_retired_turn(turn))
        .collect();
    let total_turns = i64::try_from(active_turns.len()).unwrap_or(i64::MAX);
    if active_turns.is_empty() {
        return Ok(empty_turn_window(session_id, 0));
    }

    let resolved_idx = if let Some(target_id) = anchor_turn_id {
        let matched = active_turns.iter().enumerate().find_map(|(idx, turn)| {
            let turn_id = TurnRef::new(turn)
                .turn_id()
                .filter(|id| !id.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("turn-{idx}"));
            (turn_id == target_id).then_some(idx)
        });
        match matched {
            Some(idx) => Some(idx),
            None => anchor_turn_seq.map(|seq| resolve_memory_anchor_index(active_turns.len(), seq)),
        }
    } else {
        anchor_turn_seq.map(|seq| resolve_memory_anchor_index(active_turns.len(), seq))
    };

    let Some(anchor_idx) = resolved_idx else {
        return Ok(TurnWindow {
            session_id: session_id.to_owned(),
            anchor_turn_seq: None,
            turns: Vec::new(),
            has_older: false,
            has_newer: false,
            total_turns,
        });
    };

    let start_idx = anchor_idx.saturating_sub(before);
    let end_exclusive = anchor_idx
        .saturating_add(1)
        .saturating_add(after)
        .min(active_turns.len());
    let has_older = start_idx > 0;
    let has_newer = end_exclusive < active_turns.len();

    let mut turns = Vec::with_capacity(end_exclusive.saturating_sub(start_idx));
    for (idx, raw_turn) in active_turns
        .iter()
        .enumerate()
        .take(end_exclusive)
        .skip(start_idx)
    {
        let seq = i64::try_from(idx).unwrap_or(i64::MAX);
        let (mut light_payload, has_deferred_output) =
            defer_turn_outputs_for_view(raw_turn, seq, defer_threshold_bytes)?;
        let internal_meta = split_turn_internal_meta(&mut light_payload);
        let turn_id = TurnRef::new(&light_payload)
            .turn_id()
            .filter(|id| !id.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("turn-{seq}"));
        turns.push(StoredTurn {
            session_id: session_id.to_owned(),
            turn_seq: seq,
            turn_id,
            payload: light_payload,
            internal_meta,
            updated_at_ms: default_updated_at_ms,
            has_deferred_output,
        });
    }

    Ok(TurnWindow {
        session_id: session_id.to_owned(),
        anchor_turn_seq: Some(i64::try_from(anchor_idx).unwrap_or(i64::MAX)),
        turns,
        has_older,
        has_newer,
        total_turns,
    })
}

fn resolve_memory_anchor_index(len: usize, anchor_turn_seq: i64) -> usize {
    if anchor_turn_seq <= 0 {
        return 0;
    }
    usize::try_from(anchor_turn_seq)
        .unwrap_or(usize::MAX)
        .min(len.saturating_sub(1))
}

fn load_turn_blob_ids(
    conn: &Connection,
    session_id: &str,
    turn_seq: i64,
) -> anyhow::Result<HashSet<String>> {
    let mut stmt = conn.prepare(
        "SELECT blob_id FROM session_item_outputs WHERE session_id = ?1 AND turn_seq = ?2",
    )?;
    let ids = stmt
        .query_map(params![session_id, turn_seq], |row| row.get::<_, String>(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    Ok(ids)
}

fn map_stored_turn(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredTurn> {
    let payload_text: String = row.get(3)?;
    let payload: Value = serde_json::from_str(&payload_text).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(err))
    })?;
    let internal_meta_text: String = row.get(4)?;
    let internal_meta: Value = if internal_meta_text == "{}" || internal_meta_text.is_empty() {
        Value::Object(serde_json::Map::new())
    } else {
        serde_json::from_str(&internal_meta_text).map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(err))
        })?
    };
    Ok(StoredTurn {
        session_id: row.get(0)?,
        turn_seq: row.get(1)?,
        turn_id: row.get(2)?,
        payload,
        internal_meta,
        updated_at_ms: row.get(5)?,
        has_deferred_output: row.get::<_, i64>(6)? != 0,
    })
}

fn extract_role_and_user_preview(turn_payload: &Value) -> (String, String) {
    for item in TurnRef::new(turn_payload).items() {
        let is_user = item.is_type("userMessage")
            || item
                .as_value()
                .get("role")
                .and_then(Value::as_str)
                .is_some_and(|role| role.eq_ignore_ascii_case("user"));
        if !is_user {
            continue;
        }
        let raw_text = extract_item_text(item.as_value());
        let compact = collapse_whitespace_text(&raw_text);
        return (
            "user".to_owned(),
            build_text_preview(&compact, USER_PREVIEW_MAX_CHARS),
        );
    }

    if let Some(preview) = turn_payload
        .get("userPreview")
        .or_else(|| turn_payload.get("prompt"))
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
    {
        let role = turn_payload
            .get("role")
            .and_then(Value::as_str)
            .filter(|role| !role.trim().is_empty())
            .unwrap_or("user")
            .to_owned();
        return (
            role,
            build_text_preview(&collapse_whitespace_text(preview), USER_PREVIEW_MAX_CHARS),
        );
    }

    let fallback_role = turn_payload
        .get("role")
        .and_then(Value::as_str)
        .filter(|role| !role.trim().is_empty())
        .unwrap_or("assistant")
        .to_owned();
    (fallback_role, String::new())
}

fn extract_item_text(item: &Value) -> String {
    if let Some(content) = item.get("content") {
        if let Some(text) = content.as_str() {
            return text.to_owned();
        }
        if let Some(parts) = content.as_array() {
            let mut segments = Vec::new();
            for part in parts {
                if let Some(text) = part.as_str() {
                    if !text.trim().is_empty() {
                        segments.push(text.trim().to_owned());
                    }
                } else if let Some(text) = part
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    segments.push(text.trim().to_owned());
                }
            }
            if !segments.is_empty() {
                return segments.join(" ");
            }
        }
    }
    item.get("text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

/// 将文本中任意连续空白字符（含空格、换行、制表符及 Unicode 空白）折叠为单个 ASCII 空格，并去除首尾空白。
pub fn collapse_whitespace_text(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn extract_turn_created_at_ms(turn_payload: &Value) -> Option<i64> {
    for key in ["createdAtMs", "startedAtMs", "timestampMs", "sentAtMs"] {
        if let Some(ts) = turn_payload
            .get(key)
            .and_then(Value::as_i64)
            .filter(|&v| v > 0)
        {
            return Some(ts);
        }
    }
    for item in TurnRef::new(turn_payload).items() {
        if let Some(ts) = item
            .sent_at_ms()
            .or_else(|| item.started_at_ms())
            .and_then(|v| i64::try_from(v).ok())
            .filter(|&v| v > 0)
        {
            return Some(ts);
        }
    }
    None
}
