//! 4 表规范化 SQLite 的 O(k) 增量轮次同步适配器（原 `legacy_import.rs` 中旧版 `{id}.json` 兼容导入已按 `v0.2.2` 窗口退役移除）。

use anyhow::{Context, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::blob_codec::DEFAULT_DEFER_OUTPUT_BYTES;
use crate::schema::{SCHEMA_VERSION, with_savepoint};
use crate::turn_store::{
    SessionMeta, UpsertTurnOptions, prune_turns_from, upsert_session_meta,
    upsert_turn_without_meta_count,
};

/// 判断轮次条目是否为 Claude 退役用量哨兵项（不计入活跃 `turn_seq` 与正文表）。
pub fn is_metrics_retired_turn(turn: &Value) -> bool {
    elves_protocol_types::TurnRef::new(turn).is_metrics_retired()
}

/// 增量同步单次变更描述：只携带本次实际发生变化的轮次，未变化轮次完全跳过拆离、压缩与写库。
#[derive(Clone, Debug)]
pub struct IncrementalTurnPatch<'a> {
    /// 活跃对话轮次总长度（不含 `_metricsRetired` 哨兵项），用于裁剪尾部缩容与更新 `session_meta.turn_count`。
    pub total_active_turns: usize,
    /// 本次发生变化的 `(turn_seq, turn_payload)` 列表。
    pub dirty_turns: Vec<(i64, &'a Value)>,
}

/// 增量同步执行回执：精确记录本次写库轮次数、压缩调用次数与 Blob 读写情况。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncrementalSyncReport {
    pub session_id: String,
    /// 本次实际写入 `session_turns` / `session_turn_index` 的轮次数。
    pub written_turns: usize,
    /// 本次实际调用 gzip 压缩的大输出次数（跳过未变轮次与已存在 `blob_id`）。
    pub compression_calls: usize,
    /// 本次实际写入 `session_item_outputs` 的新 Blob 数。
    pub written_blobs: usize,
    /// 本次因 `blob_id` 已存在而跳过压缩与写入的 Blob 数。
    pub skipped_existing_blobs: usize,
    /// 本次缩容/回退清理的尾部旧轮次数。
    pub pruned_turns: usize,
    /// 本次提交后的 `session_meta.content_generation`。
    pub content_generation: u64,
}

/// 按脏轮次集合执行 O(k) 增量同步（默认大输出拆离阈值）：
/// 未变化的轮次完全跳过拆离、压缩与正文写入；仅写入本次变更轮次并在缩容时裁剪尾部旧轮。
pub fn sync_session_turns_incremental(
    conn: &Connection,
    meta: &SessionMeta,
    patch: &IncrementalTurnPatch<'_>,
) -> anyhow::Result<IncrementalSyncReport> {
    sync_session_turns_incremental_with_threshold(conn, meta, patch, DEFAULT_DEFER_OUTPUT_BYTES)
}

/// 允许自定义大输出拆离阈值的增量同步事务入口。
pub fn sync_session_turns_incremental_with_threshold(
    conn: &Connection,
    meta: &SessionMeta,
    patch: &IncrementalTurnPatch<'_>,
    defer_threshold_bytes: usize,
) -> anyhow::Result<IncrementalSyncReport> {
    ensure!(!meta.session_id.trim().is_empty(), "session_id 不能为空");

    // 按 turn_seq 排序并去重（若同一轮次在单次 patch 中重复出现，仅保留最后一次载荷）。
    let mut ordered_dirty: Vec<(i64, &Value)> = Vec::with_capacity(patch.dirty_turns.len());
    for &(seq, turn) in &patch.dirty_turns {
        ensure!(seq >= 0, "增量同步 turn_seq 必须为非负整数");
        if is_metrics_retired_turn(turn) {
            continue;
        }
        ordered_dirty.push((seq, turn));
    }
    ordered_dirty.sort_by_key(|(seq, _)| *seq);
    let mut deduped_dirty: Vec<(i64, &Value)> = Vec::with_capacity(ordered_dirty.len());
    for (seq, turn) in ordered_dirty {
        if let Some(last) = deduped_dirty.last_mut()
            && last.0 == seq
        {
            last.1 = turn;
        } else {
            deduped_dirty.push((seq, turn));
        }
    }

    let total_active_i64 = i64::try_from(patch.total_active_turns).unwrap_or(i64::MAX);
    let content_gen_sql = i64::try_from(meta.content_generation).unwrap_or(i64::MAX);

    with_savepoint(conn, "elves_incremental_sync", |tx| {
        let prev_turn_count: Option<i64> = tx
            .query_row(
                "SELECT turn_count FROM session_meta WHERE session_id = ?1",
                params![meta.session_id],
                |row| row.get(0),
            )
            .optional()
            .with_context(|| format!("读取会话既有 turn_count 失败：{}", meta.session_id))?;

        let mut written_turns = 0usize;
        let mut compression_calls = 0usize;
        let mut written_blobs = 0usize;
        let mut skipped_existing_blobs = 0usize;

        for (turn_seq, raw_turn) in deduped_dirty {
            let options = UpsertTurnOptions::new(meta.updated_at_ms)
                .with_defer_threshold(defer_threshold_bytes);
            let receipt =
                upsert_turn_without_meta_count(tx, &meta.session_id, turn_seq, raw_turn, &options)?;
            written_turns += 1;
            compression_calls += receipt.compression_calls;
            written_blobs += receipt.deferred_blob_ids.len();
            skipped_existing_blobs += receipt.skipped_existing_blobs;
        }

        // 仅当会话发生回退/截断（活跃轮数少于库内原有轮数）时才清理尾部多余轮次与旧 Blob。
        let pruned_turns = if prev_turn_count.is_some_and(|prev| prev > total_active_i64) {
            prune_turns_from(tx, &meta.session_id, total_active_i64)?
        } else {
            0
        };

        // 单次原子更新/插入 session_meta（含 turn_count 与单调推进的 content_generation）。
        if prev_turn_count.is_some() {
            tx.execute(
                "UPDATE session_meta
                 SET backend = ?2,
                     instance_id = ?3,
                     native_id = ?4,
                     title = ?5,
                     created_at_ms = ?6,
                     updated_at_ms = MAX(updated_at_ms, ?7),
                     turn_count = ?8,
                     schema_version = ?9,
                     content_generation = MAX(content_generation, ?10)
                 WHERE session_id = ?1",
                params![
                    meta.session_id,
                    meta.backend,
                    meta.instance_id,
                    meta.native_id,
                    meta.title,
                    meta.created_at_ms,
                    meta.updated_at_ms,
                    total_active_i64,
                    SCHEMA_VERSION,
                    content_gen_sql,
                ],
            )
            .with_context(|| format!("增量更新 session_meta 失败：{}", meta.session_id))?;
        } else {
            let mut meta_to_save = meta.clone();
            meta_to_save.turn_count = total_active_i64;
            meta_to_save.schema_version = SCHEMA_VERSION;
            upsert_session_meta(tx, &meta_to_save)?;
        }

        let committed_generation: i64 = tx.query_row(
            "SELECT content_generation FROM session_meta WHERE session_id = ?1",
            params![meta.session_id],
            |row| row.get(0),
        )?;

        Ok(IncrementalSyncReport {
            session_id: meta.session_id.clone(),
            written_turns,
            compression_calls,
            written_blobs,
            skipped_existing_blobs,
            pruned_turns,
            content_generation: u64::try_from(committed_generation.max(0)).unwrap_or(0),
        })
    })
}
