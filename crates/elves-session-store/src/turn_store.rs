//! 规范化会话元数据、O(1) 单轮增量存储、轻目录与双向窗口查询。
//!
//! 读写分层原则：
//! - 轻目录 `list_user_index` 只查 `session_turn_index`，不触碰 `session_turns` 与 `session_item_outputs`；
//! - 双向窗口 `query_turns_around` / `query_turns_around_id` 只查 `session_turns` 与 `session_turn_index`，
//!   默认不加载大输出 Blob；
//! - 单条按需补水 `hydrate_output` 仅按主键 `(session_id, blob_id)` 解压对应大输出。

use anyhow::{Context, ensure};
use elves_protocol_types::TurnRef;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

use crate::blob_codec::{
    DEFAULT_DEFER_OUTPUT_BYTES, MAX_HYDRATED_BLOB_BYTES, build_text_preview,
    decompress_utf8_with_limit, extract_and_defer_turn_outputs,
};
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
}

impl SessionMeta {
    /// 构造默认 `schema_version = SCHEMA_VERSION` 的会话元数据。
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
        }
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

/// 窗口查询返回的轻量轮次记录（对应 `session_turns` 表 + 拆离标记）。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredTurn {
    pub session_id: String,
    pub turn_seq: i64,
    pub turn_id: String,
    pub payload: Value,
    pub updated_at_ms: i64,
    pub has_deferred_output: bool,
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
}

/// 级联删除会话时的 5 表清理统计。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSessionReport {
    pub deleted_meta: usize,
    pub deleted_turn_index: usize,
    pub deleted_turns: usize,
    pub deleted_item_outputs: usize,
    pub deleted_token_ledger: usize,
}

impl DeleteSessionReport {
    pub fn deleted_any(&self) -> bool {
        self.deleted_meta > 0
            || self.deleted_turn_index > 0
            || self.deleted_turns > 0
            || self.deleted_item_outputs > 0
            || self.deleted_token_ledger > 0
    }
}

/// 幂等写入或更新会话元数据。
pub fn upsert_session_meta(conn: &Connection, meta: &SessionMeta) -> anyhow::Result<()> {
    ensure!(!meta.session_id.trim().is_empty(), "session_id 不能为空");
    conn.execute(
        "INSERT INTO session_meta (
            session_id, backend, instance_id, native_id, title,
            created_at_ms, updated_at_ms, turn_count, legacy_source_mtime_ms, schema_version
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
        ON CONFLICT(session_id) DO UPDATE SET
            backend = excluded.backend,
            instance_id = excluded.instance_id,
            native_id = excluded.native_id,
            title = excluded.title,
            created_at_ms = excluded.created_at_ms,
            updated_at_ms = excluded.updated_at_ms,
            turn_count = excluded.turn_count,
            legacy_source_mtime_ms = excluded.legacy_source_mtime_ms,
            schema_version = excluded.schema_version",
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
                created_at_ms, updated_at_ms, turn_count, legacy_source_mtime_ms, schema_version
         FROM session_meta
         WHERE session_id = ?1",
        params![session_id],
        |row| {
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
            })
        },
    )
    .optional()
    .with_context(|| format!("查询会话元数据失败：{session_id}"))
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

    let extraction =
        extract_and_defer_turn_outputs(turn_payload, turn_seq, options.defer_threshold_bytes)?;
    let turn_ref = TurnRef::new(&extraction.payload);
    let turn_id = turn_ref
        .turn_id()
        .filter(|id| !id.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("turn-{turn_seq}"));
    let status = turn_ref.status_str().unwrap_or("unknown").to_owned();
    let item_count = i64::try_from(turn_ref.items().count()).unwrap_or(i64::MAX);
    let (inferred_role, inferred_preview) = extract_role_and_user_preview(turn_payload);
    let role = options.role.clone().unwrap_or(inferred_role);
    let user_preview = options.user_preview.clone().unwrap_or(inferred_preview);
    let created_at_ms = options
        .created_at_ms
        .or_else(|| extract_turn_created_at_ms(turn_payload))
        .unwrap_or(options.updated_at_ms);

    let payload_json =
        serde_json::to_string(&extraction.payload).context("序列化轻量轮次载荷失败")?;

    with_savepoint(conn, "elves_upsert_turn", |tx| {
        // 先读取该轮已有的 blob_id，用于精准删除覆写后不再被引用的孤儿 Blob。
        let existing_blob_ids = load_turn_blob_ids(tx, session_id, turn_seq)?;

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
            "INSERT INTO session_turns (session_id, turn_seq, turn_id, payload_json, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id, turn_seq) DO UPDATE SET
                turn_id = excluded.turn_id,
                payload_json = excluded.payload_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                session_id,
                turn_seq,
                turn_id,
                payload_json,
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

fn empty_turn_window(session_id: &str) -> TurnWindow {
    TurnWindow {
        session_id: session_id.to_owned(),
        anchor_turn_seq: None,
        turns: Vec::new(),
        has_older: false,
        has_newer: false,
        total_turns: 0,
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
        return Ok(empty_turn_window(session_id));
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
        return Ok(empty_turn_window(session_id));
    };

    let older_limit = i64::try_from(before.saturating_add(1)).unwrap_or(i64::MAX);
    let mut older_stmt = conn.prepare(
        "SELECT t.session_id, t.turn_seq, t.turn_id, t.payload_json, t.updated_at_ms,
                COALESCE(i.has_deferred_output, 0)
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
        "SELECT t.session_id, t.turn_seq, t.turn_id, t.payload_json, t.updated_at_ms,
                COALESCE(i.has_deferred_output, 0)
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

/// 事务级联清理指定会话在全部 5 张规范化表中的所有数据。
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
        let deleted_token_ledger = tx.execute(
            "DELETE FROM session_token_ledger WHERE session_id = ?1",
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
            deleted_token_ledger,
        })
    })
}

/// 内部辅助：截断移除 `turn_seq >= from_turn_seq` 的多余轮次、索引及大输出 Blob（用于旧文件重导缩容）。
pub(crate) fn prune_turns_from(
    conn: &Connection,
    session_id: &str,
    from_turn_seq: i64,
) -> anyhow::Result<()> {
    conn.execute(
        "DELETE FROM session_item_outputs WHERE session_id = ?1 AND turn_seq >= ?2",
        params![session_id, from_turn_seq],
    )?;
    conn.execute(
        "DELETE FROM session_turns WHERE session_id = ?1 AND turn_seq >= ?2",
        params![session_id, from_turn_seq],
    )?;
    conn.execute(
        "DELETE FROM session_turn_index WHERE session_id = ?1 AND turn_seq >= ?2",
        params![session_id, from_turn_seq],
    )?;
    Ok(())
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
    Ok(StoredTurn {
        session_id: row.get(0)?,
        turn_seq: row.get(1)?,
        turn_id: row.get(2)?,
        payload,
        updated_at_ms: row.get(4)?,
        has_deferred_output: row.get::<_, i64>(5)? != 0,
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
        let compact = collapse_whitespace(&raw_text);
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
            build_text_preview(&collapse_whitespace(preview), USER_PREVIEW_MAX_CHARS),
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

fn collapse_whitespace(text: &str) -> String {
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
