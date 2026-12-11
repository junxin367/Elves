//! 旧版 `{id}.json` 整会话文件向 5 表规范化 SQLite 的惰性向后兼容导入适配器。
//!
//! 【向后兼容保留声明（强制）】
//! - 用途：用于平滑迁移旧版 `{id}.json` 整会话文件（含 `claude-session-turns/<id>.json` 等
//!   旧轮次侧文件及携带 `turns` / `items` / 可选 `usage` / `spentRequests` 的整会话 JSON），
//!   避免老用户升级后丢失历史对话与已消费 Token 账本。
//! - 计划保留期限：保留至 **`v0.3.0`（或正式发版满 90 天）** 后评估移除；
//!   到期核对旧格式零残留后整文件退场，不得长期固化为永久写路径。
//! - 清理台账登记：已在 `docs/待跟进/架构优化方向索引.md` 登记对应的向后兼容清理项。

use anyhow::{Context, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::blob_codec::DEFAULT_DEFER_OUTPUT_BYTES;
use crate::schema::{SCHEMA_VERSION, with_savepoint};
use crate::token_ledger::{
    CoverageStatus, TokenLedgerEntry, mark_branch_inactive, record_missing_usage_gap,
    upsert_token_entry,
};
use crate::turn_store::{
    SessionMeta, UpsertTurnOptions, prune_turns_from, upsert_session_meta,
    upsert_turn_without_meta_count,
};

/// 旧格式顶层会话级粗粒度兜底账本条目 ID。
const LEGACY_SESSION_USAGE_ENTRY_ID: &str = "legacy-session-usage";
/// 旧格式顶层会话级覆盖缺口条目 ID（存在顶层不完整标记时阻断聚合投影输出伪 `Complete`）。
const LEGACY_SESSION_USAGE_GAP_ENTRY_ID: &str = "legacy-session-usage-gap";

/// 旧版 `{id}.json` 惰性兼容导入结果报告。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyImportReport {
    pub session_id: String,
    /// 若库内已存在该会话且 `legacy_source_mtime_ms` 与入参一致，则直接跳过导入。
    pub skipped: bool,
    pub imported_turns: usize,
    pub deferred_blobs: usize,
    pub imported_token_entries: usize,
}

/// 【向后兼容入口（计划保留至 `v0.3.0` 或正式发版满 90 天后评估移除；已在 `docs/待跟进/架构优化方向索引.md` 登记清理项）】
///
/// 将旧版 `{id}.json` 整会话 JSON（兼容对象形态 `{ turns, usage, tokenUsage, spentRequests }`
/// 与裸数组形态 `[turn, ...]`）以单事务幂等拆解导入 5 张规范化表，大输出按默认阈值自动压缩存入
/// `session_item_outputs`。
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

/// 【向后兼容入口（计划保留至 `v0.3.0` 或正式发版满 90 天后评估移除；已在 `docs/待跟进/架构优化方向索引.md` 登记清理项）】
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
                imported_token_entries: 0,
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
        let mut imported_token_entries = 0usize;
        let mut saw_turn_level_usage = false;
        let mut had_empty_retired_request = false;
        let mut retired_requests_batches: Vec<&Value> = Vec::new();
        let mut next_turn_seq = 0i64;
        let fallback_model = legacy_json
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default();

        for raw_turn in raw_turns {
            // 兼容 Claude 退役用量哨兵项：不作为对话轮次入 `session_turns`，
            // 延后到所有活跃轮落盘与缩容失活之后再合并写入，避免误覆写活跃轮同 `req_id` 的归属。
            if raw_turn.get("_metricsRetired").and_then(Value::as_bool) == Some(true) {
                if let Some(requests) = raw_turn
                    .get("_metricsRequests")
                    .or_else(|| raw_turn.get("spentRequests"))
                {
                    retired_requests_batches.push(requests);
                }
                continue;
            }

            let turn_seq = next_turn_seq;
            next_turn_seq += 1;

            // 先读取覆盖前该序号已存的 turn_id，用于区分“同轮重导口径切换”与“新轮替换旧轮”。
            let prev_turn_id = load_stored_turn_id(tx, &meta.session_id, turn_seq)?;

            let options = UpsertTurnOptions::new(meta.updated_at_ms)
                .with_defer_threshold(defer_threshold_bytes);
            // 批量导入跳过每轮中间 `SELECT COUNT(*)`，循环末一次性更新 `turn_count`，消除 O(N²) 扫描。
            let receipt =
                upsert_turn_without_meta_count(tx, &meta.session_id, turn_seq, raw_turn, &options)?;
            imported_turns += 1;
            deferred_blobs += receipt.deferred_blob_ids.len();

            let (turn_has_usage, added_entries) = sync_turn_token_usage(
                tx,
                &meta.session_id,
                turn_seq,
                prev_turn_id.as_deref(),
                &receipt.turn_id,
                &meta.backend,
                fallback_model,
                meta.updated_at_ms,
                raw_turn,
            )?;
            if turn_has_usage {
                saw_turn_level_usage = true;
            }
            imported_token_entries += added_entries;
        }

        // 重导缩容时清理尾部残留旧轮次及旧 Blob，并同步将尾部旧轮账本标记为非活跃分支：
        // 须在 prune_turns_from 之前归档 turn_seq >= next_turn_seq 的共享粗粒度主键行
        // legacy-turn-{seq}-usage（保留原 turn_id 标签），防止已退役历史行继续占用共享主键，
        // 避免后续推进同序号新轮时覆写丢账；同时保留历史真实总消费并让 latest_turn 指向当前存活最新轮。
        archive_coarse_turn_entries_from(tx, &meta.session_id, next_turn_seq)?;
        prune_turns_from(tx, &meta.session_id, next_turn_seq)?;
        mark_branch_inactive(tx, &meta.session_id, next_turn_seq)?;

        // 统一合并导入 `_metricsRetired` 哨兵项与旧整会话顶层已退役请求账本（如 Claude `spentRequests`）：
        // 若同 `req_id` 已在活跃轮写入 `(turn_seq = Some(seq), active_branch = true)`，按 `max()` 保留消费并维持活跃轮归属，
        // 绝不覆写为 `(None, false)` 导致 `latest_turn` 丢账或数值回退。
        for retired_requests in retired_requests_batches {
            let (added, had_empty) = import_retired_metrics_requests(
                tx,
                &meta.session_id,
                &meta.backend,
                fallback_model,
                meta.updated_at_ms,
                retired_requests,
            )?;
            imported_token_entries += added;
            had_empty_retired_request |= had_empty;
        }
        if let Some(spent) = legacy_json.get("spentRequests") {
            let (added, had_empty) = import_retired_metrics_requests(
                tx,
                &meta.session_id,
                &meta.backend,
                fallback_model,
                meta.updated_at_ms,
                spent,
            )?;
            imported_token_entries += added;
            had_empty_retired_request |= had_empty;
        }

        // 若本次导入已提取出任意轮次级 usage，清理此前可能由旧格式写入的顶层兜底行，
        // 杜绝跨版本重导时整会话历史总消费发生 2x 双算；仅在无轮次级 usage 时才回退导入顶层 usage。
        if saw_turn_level_usage {
            delete_token_entry(tx, &meta.session_id, LEGACY_SESSION_USAGE_ENTRY_ID)?;
        } else if let Some(session_usage) = legacy_json
            .get("usage")
            .or_else(|| legacy_json.get("tokenUsage"))
            .filter(|v| v.is_object())
            && let Some(entry) = parse_usage_object(
                &meta.session_id,
                LEGACY_SESSION_USAGE_ENTRY_ID.to_owned(),
                None,
                &meta.backend,
                fallback_model,
                meta.updated_at_ms,
                true,
                session_usage,
                false,
            )
        {
            upsert_token_entry(tx, &entry)?;
            imported_token_entries += 1;
        }

        // 顶层存在不完整覆盖标记（如 Antigravity `_agyUsageIncomplete` 或 `totalIncomplete`）
        // 或退役请求列表中存在空数值坏行时，显式记录会话级缺失 usage 缺口，严格阻断聚合投影输出伪 `Complete`；
        // 补齐重导时仅清理活跃缺口。
        let session_incomplete = had_empty_retired_request
            || legacy_json
                .get("_agyUsageIncomplete")
                .or_else(|| legacy_json.get("totalIncomplete"))
                .or_else(|| legacy_json.get("usageIncomplete"))
                .and_then(Value::as_bool)
                == Some(true);
        if session_incomplete {
            record_missing_usage_gap(
                tx,
                &meta.session_id,
                LEGACY_SESSION_USAGE_GAP_ENTRY_ID,
                None,
                &format!("legacy:{}:incomplete", meta.backend),
                fallback_model,
                meta.updated_at_ms,
                true,
            )?;
            imported_token_entries += 1;
        } else {
            delete_token_entry(tx, &meta.session_id, LEGACY_SESSION_USAGE_GAP_ENTRY_ID)?;
        }

        // 循环末一次性回写精确的 `turn_count`、`updated_at_ms` 与 `legacy_source_mtime_ms`。
        tx.execute(
            "UPDATE session_meta
             SET turn_count = ?2,
                 updated_at_ms = MAX(updated_at_ms, ?3),
                 legacy_source_mtime_ms = ?4,
                 schema_version = ?5
             WHERE session_id = ?1",
            params![
                meta.session_id,
                i64::try_from(imported_turns).unwrap_or(i64::MAX),
                meta.updated_at_ms,
                meta.legacy_source_mtime_ms,
                SCHEMA_VERSION,
            ],
        )?;

        Ok(LegacyImportReport {
            session_id: meta.session_id.clone(),
            skipped: false,
            imported_turns,
            deferred_blobs,
            imported_token_entries,
        })
    })
}

/// 同步单轮 Token 账本：
/// - 单轮内优先采用细粒度 `_metricsRequests` / `spentRequests`，命中时不再写入粗粒度 `legacy-turn-{seq}-usage`，
///   彻底避免同轮 2x 双算；
/// - 粗粒度轮次用量依次识别 `usage`、`tokenUsage` 与 Antigravity 真实生产字段 `_acpUsage`；
/// - 若轮次携带 `_agyUsageIncomplete == true`（或 `usageIncomplete == true`），显式写入独立缺口条目
///   `legacy-turn-{seq}-usage-gap`，在保留已观测真实消费的同时严格阻断聚合投影输出伪 `Complete`；
/// - 同轮重导口径从粗粒度升级为细粒度时，仅删除当前活跃（`active_branch != 0`）的粗粒度合成行，
///   绝不物理删除 `active_branch == 0` 的已退役历史消费记录；
/// - 同轮重导口径从细粒度退回粗粒度时，保留既有活跃细粒度真实请求明细，避免叠加双算与伪造覆盖；
/// - 当该 `turn_seq` 被新轮替换（无论新轮是粗粒度、细粒度还是无 usage）或写入新粗粒度/缺口行前库中已存在
///   不同轮 / `active_branch == 0` 的同名行时，一律先归档改名释放共享主键，
///   既保留历史真实总消费与历史缺口，又让 `latest_turn` 精准指向当前存活轮次。
#[allow(clippy::too_many_arguments)]
fn sync_turn_token_usage(
    tx: &Connection,
    session_id: &str,
    turn_seq: i64,
    prev_turn_id: Option<&str>,
    new_turn_id: &str,
    backend: &str,
    fallback_model: &str,
    updated_at_ms: i64,
    raw_turn: &Value,
) -> anyhow::Result<(bool, usize)> {
    let same_turn = prev_turn_id == Some(new_turn_id);
    let coarse_entry_id = format!("legacy-turn-{turn_seq}-usage");
    let gap_entry_id = format!("legacy-turn-{turn_seq}-usage-gap");
    let turn_incomplete = raw_turn
        .get("_agyUsageIncomplete")
        .or_else(|| raw_turn.get("usageIncomplete"))
        .and_then(Value::as_bool)
        == Some(true);
    // 对齐 `antigravity/projection.rs:3557-3558`：仅当轮次明确标记 `_agyNoModelUsage == true`
    // （纯本地命令未调用模型）时才允许无 usage 而不记缺口；其余缺 `_acpUsage`/`_metricsRequests`
    // （含空数值对象）轮次必须记入缺口，严格防止不完整会话错标为 `CoverageStatus::Complete`。
    let no_model_usage = raw_turn
        .get("_agyNoModelUsage")
        .and_then(Value::as_bool)
        == Some(true);

    let (mut fine_entries, mut had_empty_fine_request) = raw_turn
        .get("_metricsRequests")
        .map(|requests| {
            collect_metrics_requests(
                session_id,
                Some(turn_seq),
                backend,
                fallback_model,
                updated_at_ms,
                true,
                requests,
            )
        })
        .unwrap_or_else(|| (Vec::new(), false));
    if fine_entries.is_empty()
        && let Some(requests) = raw_turn.get("spentRequests")
    {
        let (spent_entries, had_empty_spent) = collect_metrics_requests(
            session_id,
            Some(turn_seq),
            backend,
            fallback_model,
            updated_at_ms,
            true,
            requests,
        );
        fine_entries = spent_entries;
        had_empty_fine_request |= had_empty_spent;
    }

    let coarse_entry = if fine_entries.is_empty() {
        let (raw_usage_val, from_acp_usage) =
            if let Some(usage) = raw_turn.get("usage").filter(|v| v.is_object()) {
                (Some(usage), false)
            } else if let Some(usage) = raw_turn.get("tokenUsage").filter(|v| v.is_object()) {
                (Some(usage), false)
            } else if let Some(usage) = raw_turn.get("_acpUsage").filter(|v| v.is_object()) {
                (Some(usage), true)
            } else {
                (None, false)
            };

        raw_usage_val.and_then(|usage_val| {
            parse_usage_object(
                session_id,
                coarse_entry_id.clone(),
                Some(turn_seq),
                backend,
                fallback_model,
                updated_at_ms,
                true,
                usage_val,
                from_acp_usage,
            )
        })
    } else {
        None
    };

    let turn_has_parsed_usage = !fine_entries.is_empty() || coarse_entry.is_some();
    let needs_gap =
        turn_incomplete || had_empty_fine_request || (!turn_has_parsed_usage && !no_model_usage);

    // 先处理同序号既有的不完整缺口行（须在 `deactivate_turn_ledger` 之前清理同轮活跃缺口，
    // 防止同轮晚到补齐 usage 时先把活跃缺口置为非活跃导致无法自愈恢复 Complete）。
    if !same_turn {
        archive_turn_entry_if_present(
            tx,
            session_id,
            turn_seq,
            prev_turn_id,
            &gap_entry_id,
            "usage-gap",
        )?;
    } else {
        if load_token_entry_active_branch(tx, session_id, &gap_entry_id)? == Some(false) {
            archive_turn_entry_if_present(
                tx,
                session_id,
                turn_seq,
                None,
                &gap_entry_id,
                "usage-gap",
            )?;
        }
        if !needs_gap {
            delete_token_entry(tx, session_id, &gap_entry_id)?;
        }
    }

    let (turn_has_usage, mut added_entries) = if !fine_entries.is_empty() {
        if same_turn {
            // 同轮从粗粒度升级为细粒度：仅清理当前活跃粗粒度合成行，绝不删除 active_branch == 0 的历史消费。
            delete_token_entry(tx, session_id, &coarse_entry_id)?;
            // 若旧库在同主键下残留 active_branch == 0 的历史退役行，顺手归档改名释放共享主键。
            if load_token_entry_active_branch(tx, session_id, &coarse_entry_id)? == Some(false) {
                archive_turn_entry_if_present(
                    tx,
                    session_id,
                    turn_seq,
                    None,
                    &coarse_entry_id,
                    "usage",
                )?;
            }
        } else {
            // 旧轮被细粒度新轮替换：立即归档既有粗粒度行，绝不让已退役历史行继续占用共享主键。
            archive_turn_entry_if_present(
                tx,
                session_id,
                turn_seq,
                prev_turn_id,
                &coarse_entry_id,
                "usage",
            )?;
        }
        // 将该轮此前活跃行先标为非活跃；本次仍在列的细粒度条目随后会通过 upsert 恢复为活跃，
        // 不再属于本轮的旧分支/旧请求则保留在历史总消费中且不污染 latest_turn。
        deactivate_turn_ledger(tx, session_id, turn_seq)?;
        for entry in &fine_entries {
            upsert_token_entry(tx, entry)?;
        }
        (true, fine_entries.len())
    } else if let Some(entry) = coarse_entry {
        if same_turn
            && has_active_fine_entries_for_turn(
                tx,
                session_id,
                turn_seq,
                &coarse_entry_id,
                &gap_entry_id,
            )?
        {
            // 同轮此前已具备细粒度真实请求明细，重导若退回粗粒度则保留细粒度口径，绝不叠加 2x 双算。
            (true, 0)
        } else {
            // 写入新的粗粒度行 legacy-turn-{seq}-usage 前，只要库中已存在同名行且满足
            // `!same_turn` 或既有行 `active_branch == 0`，一律无条件先归档改名，防止覆写已退役历史消费。
            if let Some(existing_active) =
                load_token_entry_active_branch(tx, session_id, &coarse_entry_id)?
                && (!same_turn || !existing_active)
            {
                let archive_turn_id = if same_turn { None } else { prev_turn_id };
                archive_turn_entry_if_present(
                    tx,
                    session_id,
                    turn_seq,
                    archive_turn_id,
                    &coarse_entry_id,
                    "usage",
                )?;
            }
            if !same_turn {
                deactivate_turn_ledger(tx, session_id, turn_seq)?;
            }
            upsert_token_entry(tx, &entry)?;
            (true, 1)
        }
    } else {
        if !same_turn {
            // 旧轮被无 usage 新轮替换时，同步归档既有粗粒度行释放共享主键，避免后续同轮补齐 usage 时覆写历史账本。
            archive_turn_entry_if_present(
                tx,
                session_id,
                turn_seq,
                prev_turn_id,
                &coarse_entry_id,
                "usage",
            )?;
            deactivate_turn_ledger(tx, session_id, turn_seq)?;
        }
        (false, 0)
    };

    if needs_gap {
        let gap_model = raw_turn
            .get("_acpUsage")
            .or_else(|| raw_turn.get("usage"))
            .or_else(|| raw_turn.get("tokenUsage"))
            .and_then(|v| v.get("model"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_model);
        let gap_reason = if turn_incomplete {
            "incomplete"
        } else {
            "missing-usage"
        };
        let gap_source = format!("legacy:{backend}:{gap_reason}");
        record_missing_usage_gap(
            tx,
            session_id,
            &gap_entry_id,
            Some(turn_seq),
            &gap_source,
            gap_model,
            updated_at_ms,
            true,
        )?;
        added_entries += 1;
    }

    Ok((turn_has_usage, added_entries))
}

fn load_stored_turn_id(
    tx: &Connection,
    session_id: &str,
    turn_seq: i64,
) -> anyhow::Result<Option<String>> {
    tx.query_row(
        "SELECT turn_id FROM session_turns WHERE session_id = ?1 AND turn_seq = ?2",
        params![session_id, turn_seq],
        |row| row.get(0),
    )
    .optional()
    .with_context(|| format!("读取既有轮次 turn_id 失败：session={session_id}, seq={turn_seq}"))
}

fn deactivate_turn_ledger(
    tx: &Connection,
    session_id: &str,
    turn_seq: i64,
) -> anyhow::Result<usize> {
    tx.execute(
        "UPDATE session_token_ledger
         SET active_branch = 0
         WHERE session_id = ?1
           AND turn_seq = ?2
           AND active_branch != 0",
        params![session_id, turn_seq],
    )
    .with_context(|| format!("失活单轮旧账本记录失败：session={session_id}, seq={turn_seq}"))
}

fn has_active_fine_entries_for_turn(
    tx: &Connection,
    session_id: &str,
    turn_seq: i64,
    coarse_entry_id: &str,
    gap_entry_id: &str,
) -> anyhow::Result<bool> {
    let exists: i64 = tx
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM session_token_ledger
                WHERE session_id = ?1
                  AND turn_seq = ?2
                  AND active_branch != 0
                  AND entry_id != ?3
                  AND entry_id != ?4
            )",
            params![session_id, turn_seq, coarse_entry_id, gap_entry_id],
            |row| row.get(0),
        )
        .with_context(|| {
            format!("检查单轮活跃细粒度账本记录失败：session={session_id}, seq={turn_seq}")
        })?;
    Ok(exists != 0)
}

/// 仅删除处于当前活跃分支（`active_branch != 0`）的合成账本条目（如顶层兜底行或同轮粗→细升级前的粗粒度行），
/// 严禁物理删除 `active_branch == 0` 的已退役历史消费记录。
fn delete_token_entry(tx: &Connection, session_id: &str, entry_id: &str) -> anyhow::Result<usize> {
    tx.execute(
        "DELETE FROM session_token_ledger
         WHERE session_id = ?1
           AND entry_id = ?2
           AND active_branch != 0",
        params![session_id, entry_id],
    )
    .with_context(|| format!("清理旧粗粒度账本条目失败：session={session_id}, entry={entry_id}"))
}

fn load_token_entry_active_branch(
    tx: &Connection,
    session_id: &str,
    entry_id: &str,
) -> anyhow::Result<Option<bool>> {
    tx.query_row(
        "SELECT active_branch FROM session_token_ledger
         WHERE session_id = ?1 AND entry_id = ?2",
        params![session_id, entry_id],
        |row| Ok(row.get::<_, i64>(0)? != 0),
    )
    .optional()
    .with_context(|| format!("读取账本条目活跃状态失败：session={session_id}, entry={entry_id}"))
}

/// 缩容失活前，将 `turn_seq >= from_turn_seq` 范围内所有占用共享粗粒度主键
/// `legacy-turn-{seq}-usage` 与缺口主键 `legacy-turn-{seq}-usage-gap` 的既有行统一归档改名并置
/// `active_branch = 0`，避免已退役记录滞留在共享主键上被后续新轮覆写或误删。
fn archive_coarse_turn_entries_from(
    tx: &Connection,
    session_id: &str,
    from_turn_seq: i64,
) -> anyhow::Result<()> {
    let candidates: Vec<(i64, String, Option<String>)> = {
        let mut stmt = tx
            .prepare(
                "SELECT l.turn_seq, l.entry_id, t.turn_id
                 FROM session_token_ledger l
                 LEFT JOIN session_turns t
                   ON t.session_id = l.session_id
                  AND t.turn_seq = l.turn_seq
                 WHERE l.session_id = ?1
                   AND l.turn_seq IS NOT NULL
                   AND l.turn_seq >= ?2
                   AND (l.entry_id LIKE 'legacy-turn-%-usage' OR l.entry_id LIKE 'legacy-turn-%-usage-gap')
                 ORDER BY l.turn_seq ASC",
            )
            .with_context(|| {
                format!(
                    "查询缩容尾部粗粒度账本条目失败：session={session_id}, from_turn_seq={from_turn_seq}"
                )
            })?;
        let rows = stmt.query_map(params![session_id, from_turn_seq], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>().with_context(|| {
            format!(
                "读取缩容尾部粗粒度账本条目失败：session={session_id}, from_turn_seq={from_turn_seq}"
            )
        })?
    };

    for (turn_seq, entry_id, prev_turn_id) in candidates {
        let expected_coarse_id = format!("legacy-turn-{turn_seq}-usage");
        let expected_gap_id = format!("legacy-turn-{turn_seq}-usage-gap");
        if entry_id == expected_coarse_id {
            archive_turn_entry_if_present(
                tx,
                session_id,
                turn_seq,
                prev_turn_id.as_deref(),
                &expected_coarse_id,
                "usage",
            )?;
        } else if entry_id == expected_gap_id {
            archive_turn_entry_if_present(
                tx,
                session_id,
                turn_seq,
                prev_turn_id.as_deref(),
                &expected_gap_id,
                "usage-gap",
            )?;
        }
    }
    Ok(())
}

fn archive_turn_entry_if_present(
    tx: &Connection,
    session_id: &str,
    turn_seq: i64,
    prev_turn_id: Option<&str>,
    entry_id: &str,
    suffix_label: &str,
) -> anyhow::Result<()> {
    let exists: i64 = tx
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM session_token_ledger
                WHERE session_id = ?1 AND entry_id = ?2
            )",
            params![session_id, entry_id],
            |row| row.get(0),
        )
        .with_context(|| {
            format!("检查旧轮粗粒度账本条目失败：session={session_id}, entry={entry_id}")
        })?;
    if exists == 0 {
        return Ok(());
    }

    let turn_tag = prev_turn_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("retired");
    let base_archive_id = format!("legacy-retired-turn-{turn_seq}-{turn_tag}-{suffix_label}");
    let mut archive_id = base_archive_id.clone();
    let mut suffix = 2usize;
    while tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM session_token_ledger
            WHERE session_id = ?1 AND entry_id = ?2
        )",
        params![session_id, archive_id],
        |row| row.get::<_, i64>(0),
    )? != 0
    {
        archive_id = format!("{base_archive_id}-{suffix}");
        suffix += 1;
    }

    tx.execute(
        "UPDATE session_token_ledger
         SET entry_id = ?3, active_branch = 0
         WHERE session_id = ?1 AND entry_id = ?2",
        params![session_id, entry_id, archive_id],
    )
    .with_context(|| {
        format!("归档被新轮替换的旧粗粒度账本条目失败：session={session_id}, entry={entry_id}")
    })?;
    Ok(())
}

fn load_token_entry(
    tx: &Connection,
    session_id: &str,
    entry_id: &str,
) -> anyhow::Result<Option<TokenLedgerEntry>> {
    tx.query_row(
        "SELECT session_id, entry_id, turn_seq, source, model,
                input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, total_tokens,
                recorded_at_ms, active_branch, coverage_status
         FROM session_token_ledger
         WHERE session_id = ?1 AND entry_id = ?2",
        params![session_id, entry_id],
        |row| {
            let coverage_raw: String = row.get(13)?;
            Ok(TokenLedgerEntry {
                session_id: row.get(0)?,
                entry_id: row.get(1)?,
                turn_seq: row.get(2)?,
                source: row.get(3)?,
                model: row.get(4)?,
                input_tokens: u64::try_from(row.get::<_, i64>(5)?.max(0)).unwrap_or(0),
                cached_input_tokens: u64::try_from(row.get::<_, i64>(6)?.max(0)).unwrap_or(0),
                cache_creation_tokens: u64::try_from(row.get::<_, i64>(7)?.max(0)).unwrap_or(0),
                output_tokens: u64::try_from(row.get::<_, i64>(8)?.max(0)).unwrap_or(0),
                reasoning_tokens: u64::try_from(row.get::<_, i64>(9)?.max(0)).unwrap_or(0),
                total_tokens: u64::try_from(row.get::<_, i64>(10)?.max(0)).unwrap_or(0),
                recorded_at_ms: row.get(11)?,
                active_branch: row.get::<_, i64>(12)? != 0,
                coverage_status: CoverageStatus::from_db_str(&coverage_raw),
            })
        },
    )
    .optional()
    .with_context(|| format!("读取既有 Token 账本条目失败：session={session_id}, entry={entry_id}"))
}

fn merge_coverage_status(a: CoverageStatus, b: CoverageStatus) -> CoverageStatus {
    match (a, b) {
        (CoverageStatus::Complete, _) | (_, CoverageStatus::Complete) => CoverageStatus::Complete,
        (CoverageStatus::Partial, _) | (_, CoverageStatus::Partial) => CoverageStatus::Partial,
        (CoverageStatus::Unknown, CoverageStatus::Unknown) => CoverageStatus::Unknown,
    }
}

/// 合并导入退役请求条目（`_metricsRetired` 或会话顶层 `spentRequests`）：
/// - 若同 `entry_id` 已在活跃轮 `_metricsRequests` 中以 `(turn_seq = Some(seq), active_branch = true)` 写入，
///   严禁用 `(turn_seq = None, active_branch = false)` 原地覆写，必须保留活跃轮归属并按分项 `max()` 保留消费，
///   避免 `latest_turn` 丢账或数值回退；
/// - 若已存在历史非活跃条目，同样按分项 `max()` 保留较高消费值，防止旧流式小快照盖住完整消费。
fn merge_retired_metrics_entry(tx: &Connection, incoming: &TokenLedgerEntry) -> anyhow::Result<()> {
    let Some(existing) = load_token_entry(tx, &incoming.session_id, &incoming.entry_id)? else {
        return upsert_token_entry(tx, incoming);
    };
    let input_tokens = existing.input_tokens.max(incoming.input_tokens);
    let cached_input_tokens = existing
        .cached_input_tokens
        .max(incoming.cached_input_tokens);
    let cache_creation_tokens = existing
        .cache_creation_tokens
        .max(incoming.cache_creation_tokens);
    let output_tokens = existing.output_tokens.max(incoming.output_tokens);
    let reasoning_tokens = existing.reasoning_tokens.max(incoming.reasoning_tokens);
    let total_tokens = existing
        .total_tokens
        .max(incoming.total_tokens)
        .max(input_tokens.saturating_add(output_tokens));
    let merged = TokenLedgerEntry {
        session_id: existing.session_id,
        entry_id: existing.entry_id,
        turn_seq: if existing.active_branch {
            existing.turn_seq
        } else {
            existing.turn_seq.or(incoming.turn_seq)
        },
        source: if existing.active_branch && !existing.source.is_empty() {
            existing.source
        } else if !incoming.source.is_empty() {
            incoming.source.clone()
        } else {
            existing.source
        },
        model: if !existing.model.is_empty() {
            existing.model
        } else {
            incoming.model.clone()
        },
        input_tokens,
        cached_input_tokens,
        cache_creation_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens,
        recorded_at_ms: existing.recorded_at_ms.max(incoming.recorded_at_ms),
        active_branch: existing.active_branch,
        coverage_status: merge_coverage_status(existing.coverage_status, incoming.coverage_status),
    };
    upsert_token_entry(tx, &merged)
}

fn import_retired_metrics_requests(
    tx: &Connection,
    session_id: &str,
    backend: &str,
    fallback_model: &str,
    recorded_at_ms: i64,
    requests: &Value,
) -> anyhow::Result<(usize, bool)> {
    let (entries, had_empty_request) = collect_metrics_requests(
        session_id,
        None,
        backend,
        fallback_model,
        recorded_at_ms,
        false,
        requests,
    );
    for entry in &entries {
        merge_retired_metrics_entry(tx, entry)?;
    }
    Ok((entries.len(), had_empty_request))
}

#[allow(clippy::too_many_arguments)]
fn collect_metrics_requests(
    session_id: &str,
    turn_seq: Option<i64>,
    backend: &str,
    fallback_model: &str,
    recorded_at_ms: i64,
    active_branch: bool,
    requests: &Value,
) -> (Vec<TokenLedgerEntry>, bool) {
    let mut entries = Vec::new();
    let mut had_empty_request = false;
    if let Some(map) = requests.as_object() {
        for (req_id, payload) in map {
            if let Some(entry) = parse_usage_object(
                session_id,
                format!("legacy-req-{req_id}"),
                turn_seq,
                backend,
                fallback_model,
                recorded_at_ms,
                active_branch,
                payload,
                false,
            ) {
                entries.push(entry);
            } else {
                had_empty_request = true;
            }
        }
    } else if let Some(arr) = requests.as_array() {
        for (idx, payload) in arr.iter().enumerate() {
            let req_id = payload
                .get("id")
                .or_else(|| payload.get("requestId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|id| format!("legacy-req-{id}"))
                .unwrap_or_else(|| match turn_seq {
                    Some(seq) => format!("legacy-turn-{seq}-req-{idx}"),
                    None => format!("legacy-retired-req-{idx}"),
                });
            if let Some(entry) = parse_usage_object(
                session_id,
                req_id,
                turn_seq,
                backend,
                fallback_model,
                recorded_at_ms,
                active_branch,
                payload,
                false,
            ) {
                entries.push(entry);
            } else {
                had_empty_request = true;
            }
        }
    }
    (entries, had_empty_request)
}

#[allow(clippy::too_many_arguments)]
fn parse_usage_object(
    session_id: &str,
    entry_id: String,
    turn_seq: Option<i64>,
    backend: &str,
    fallback_model: &str,
    default_recorded_at_ms: i64,
    active_branch: bool,
    raw: &Value,
    from_acp_usage: bool,
) -> Option<TokenLedgerEntry> {
    let obj = raw.as_object()?;
    let usage = obj
        .get("total")
        .or_else(|| obj.get("usage"))
        .and_then(Value::as_object)
        .unwrap_or(obj);

    let raw_input = first_u64(usage, &["inputTokens", "input_tokens", "promptTokens"]);
    let cached = first_u64(
        usage,
        &[
            "cachedInputTokens",
            "cached_input_tokens",
            "cachedReadTokens",
            "cacheReadInputTokens",
            "cache_read_input_tokens",
        ],
    );
    let cache_creation = first_u64(
        usage,
        &[
            "cacheCreationTokens",
            "cache_creation_tokens",
            "cacheCreationInputTokens",
            "cache_creation_input_tokens",
        ],
    );
    let output = first_u64(
        usage,
        &["outputTokens", "output_tokens", "completionTokens"],
    );
    let reasoning = first_u64(
        usage,
        &[
            "reasoningTokens",
            "reasoning_tokens",
            "reasoningOutputTokens",
            "thoughtTokens",
        ],
    );
    let explicit_total = first_u64(usage, &["totalTokens", "total_tokens"]);

    // 对齐 Antigravity `transcript_metrics::input` 口径：
    // - 来自本地转录合并的 `_acpUsage` 携带 `uncachedInputTokens`，此时 `inputTokens` 已含 `cachedReadTokens`；
    // - 来自 ACP 原生 `prompt`/`usage-update` 的 `_acpUsage` 不含 `uncachedInputTokens`，`inputTokens` 与
    //   `cachedReadTokens` 互斥（除非 `explicit_total == raw_input + output` 明确表明 `inputTokens` 已含缓存）。
    let input = if from_acp_usage && !usage.contains_key("uncachedInputTokens") {
        match (raw_input, cached) {
            (Some(raw_in), Some(c))
                if c > 0 && explicit_total != output.and_then(|o| raw_in.checked_add(o)) =>
            {
                Some(raw_in.saturating_add(c))
            }
            _ => raw_input,
        }
    } else {
        raw_input
    };

    let has_any_metric = input.is_some()
        || cached.is_some()
        || cache_creation.is_some()
        || output.is_some()
        || reasoning.is_some()
        || explicit_total.is_some();

    let incomplete_flag = obj
        .get("totalIncomplete")
        .or_else(|| usage.get("totalIncomplete"))
        .or_else(|| obj.get("incomplete"))
        .or_else(|| usage.get("incomplete"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || (from_acp_usage && obj.get("promptScope").and_then(Value::as_str) == Some("unknown"));

    if !has_any_metric && !incomplete_flag {
        return None;
    }

    let input_tokens = input.unwrap_or(0);
    let cached_input_tokens = cached.unwrap_or(0);
    let cache_creation_tokens = cache_creation.unwrap_or(0);
    let output_tokens = output.unwrap_or(0);
    let reasoning_tokens = reasoning.unwrap_or(0);
    let total_tokens = explicit_total.unwrap_or_else(|| input_tokens.saturating_add(output_tokens));

    let coverage_status = if !has_any_metric {
        CoverageStatus::Unknown
    } else if incomplete_flag || input.is_none() || output.is_none() {
        CoverageStatus::Partial
    } else {
        CoverageStatus::Complete
    };

    let model = obj
        .get("model")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_model)
        .to_owned();
    let source = obj
        .get("source")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("legacy:{backend}"));
    let recorded_at_ms = obj
        .get("recordedAtMs")
        .or_else(|| obj.get("timestampMs"))
        .or_else(|| obj.get("lastObservedAtMs"))
        .and_then(Value::as_i64)
        .filter(|&v| v > 0)
        .unwrap_or(default_recorded_at_ms);

    Some(TokenLedgerEntry {
        session_id: session_id.to_owned(),
        entry_id,
        turn_seq,
        source,
        model,
        input_tokens,
        cached_input_tokens,
        cache_creation_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens,
        recorded_at_ms,
        active_branch,
        coverage_status,
    })
}

fn first_u64(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|&key| map.get(key).and_then(Value::as_u64))
}
