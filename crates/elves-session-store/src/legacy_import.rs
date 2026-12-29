//! 旧版 `{id}.json` 整会话文件向 4 表规范化 SQLite 的惰性向后兼容导入与 O(k) 增量同步适配器。
//!
//! 【向后兼容保留声明（强制）】
//! - 用途：用于平滑迁移旧版 `{id}.json` 整会话文件（含 `claude-session-turns/<id>.json` 等
//!   旧轮次侧文件及携带 `turns` / `items` 的整会话 JSON），避免老用户升级后丢失历史对话。
//! - 顺延说明：因 v0.1.3 后直接升至 v0.2.0 未发中间小版本，且 v0.2.0/v0.2.1 已有 `harness.db` 用户仍可能有未打开的旧侧文件，为保障冷历史平滑只读迁入，兼容窗口顺延。
//! - 计划退役版本（用户要求）：顺延至 **`v0.3.0`**（待独立批量迁移验收后退役移除）；
//!   到期核对旧格式零残留后整文件退场，不得长期固化为永久写路径。
//! - 清理台账登记：已在 `docs/待跟进/架构优化方向索引.md` 登记对应的向后兼容清理项。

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

/// 旧版 `{id}.json` 惰性兼容导入结果报告。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyImportReport {
    pub session_id: String,
    /// 若库内已存在该会话且 `legacy_source_mtime_ms` 与入参一致，则直接跳过导入。
    pub skipped: bool,
    pub imported_turns: usize,
    pub deferred_blobs: usize,
}

/// 【向后兼容入口（因 v0.1.3 后直接升至 v0.2.0 未发中间小版本且 `v0.2.0`/`v0.2.1` 已建 `harness.db` 用户仍可能有未打开的冷历史旧文件，保障旧版升级用户冷历史数据平滑只读迁入；用户要求计划退役版本：`v0.3.0` 移除；已在 `scripts/test-lifecycle-registry.json` 登记清理项）】
///
/// 将旧版 `{id}.json` 整会话 JSON（兼容对象形态 `{ turns }` 与裸数组形态 `[turn, ...]`）以单事务幂等拆解
/// 导入 4 张规范化表，大输出按默认阈值自动压缩存入 `session_item_outputs`。
///
/// 幂等快速跳过策略：若 `session_meta` 已存在且 `legacy_source_mtime_ms` 与入参一致（均为 `Some(mtime)`），
/// 直接返回 `skipped = true`，零写入开销。
pub fn import_legacy_session_json(
    conn: &Connection,
    meta: &SessionMeta,
    legacy_json: &Value,
) -> anyhow::Result<LegacyImportReport> {
    import_legacy_session_json_with_threshold(conn, meta, legacy_json, DEFAULT_DEFER_OUTPUT_BYTES)
}

/// 【向后兼容入口（因 v0.1.3 后直接升至 v0.2.0 未发中间小版本且 `v0.2.0`/`v0.2.1` 已建 `harness.db` 用户仍可能有未打开的冷历史旧文件，保障旧版升级用户冷历史数据平滑只读迁入；用户要求计划退役版本：`v0.3.0` 移除；已在 `scripts/test-lifecycle-registry.json` 登记清理项）】
///
/// 允许自定义大输出拆离阈值的旧版 `{id}.json` 事务导入入口，便于测试与按需调参。
pub fn import_legacy_session_json_with_threshold(
    conn: &Connection,
    meta: &SessionMeta,
    legacy_json: &Value,
    defer_threshold_bytes: usize,
) -> anyhow::Result<LegacyImportReport> {
    ensure!(!meta.session_id.trim().is_empty(), "session_id 不能为空");

    // 若已导入且旧文件 mtime 完全一致，快速跳过，避免重复反序列化与写放大。
    if let Some(target_mtime) = meta.legacy_source_mtime_ms {
        let existing_mtime: Option<Option<i64>> = conn
            .query_row(
                "SELECT legacy_source_mtime_ms FROM session_meta WHERE session_id = ?1",
                params![meta.session_id],
                |row| row.get(0),
            )
            .optional()
            .with_context(|| format!("检查旧会话导入水位失败：{}", meta.session_id))?;
        if existing_mtime.flatten() == Some(target_mtime) {
            return Ok(LegacyImportReport {
                session_id: meta.session_id.clone(),
                skipped: true,
                imported_turns: 0,
                deferred_blobs: 0,
            });
        }
    }

    let raw_turns: &[Value] = if let Some(arr) = legacy_json.as_array() {
        arr.as_slice()
    } else if let Some(arr) = legacy_json.get("turns").and_then(Value::as_array) {
        arr.as_slice()
    } else {
        &[]
    };

    with_savepoint(conn, "elves_legacy_import", |tx| {
        let mut meta_to_save = meta.clone();
        meta_to_save.schema_version = SCHEMA_VERSION;
        upsert_session_meta(tx, &meta_to_save)?;

        let mut imported_turns = 0usize;
        let mut deferred_blobs = 0usize;
        let mut next_turn_seq = 0i64;

        for raw_turn in raw_turns {
            if is_metrics_retired_turn(raw_turn) {
                continue;
            }

            let turn_seq = next_turn_seq;
            next_turn_seq += 1;

            let options = UpsertTurnOptions::new(meta.updated_at_ms)
                .with_defer_threshold(defer_threshold_bytes);
            // 批量导入跳过每轮中间 `SELECT COUNT(*)`，循环末一次性更新 `turn_count`，消除 O(N²) 扫描。
            let receipt =
                upsert_turn_without_meta_count(tx, &meta.session_id, turn_seq, raw_turn, &options)?;
            imported_turns += 1;
            deferred_blobs += receipt.deferred_blob_ids.len();
        }

        // 重导缩容时清理尾部残留旧轮次及旧 Blob。
        prune_turns_from(tx, &meta.session_id, next_turn_seq)?;

        // 循环末一次性回写精确的 `turn_count`、`updated_at_ms`、`legacy_source_mtime_ms` 与 `content_generation`。
        let content_gen_sql = i64::try_from(meta.content_generation).unwrap_or(i64::MAX);
        tx.execute(
            "UPDATE session_meta
             SET turn_count = ?2,
                 updated_at_ms = MAX(updated_at_ms, ?3),
                 legacy_source_mtime_ms = ?4,
                 schema_version = ?5,
                 content_generation = MAX(content_generation, ?6)
             WHERE session_id = ?1",
            params![
                meta.session_id,
                i64::try_from(imported_turns).unwrap_or(i64::MAX),
                meta.updated_at_ms,
                meta.legacy_source_mtime_ms,
                SCHEMA_VERSION,
                content_gen_sql,
            ],
        )?;

        Ok(LegacyImportReport {
            session_id: meta.session_id.clone(),
            skipped: false,
            imported_turns,
            deferred_blobs,
        })
    })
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
