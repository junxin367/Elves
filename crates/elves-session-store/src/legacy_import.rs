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
use crate::token_ledger::{CoverageStatus, TokenLedgerEntry, upsert_token_entry};
use crate::turn_store::{
    SessionMeta, UpsertTurnOptions, prune_turns_from, upsert_session_meta, upsert_turn,
};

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
        let mut next_turn_seq = 0i64;
        let fallback_model = legacy_json
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default();

        for raw_turn in raw_turns {
            // 兼容 Claude 退役用量哨兵项：不作为对话轮次入 `session_turns`，
            // 但保留其中 `_metricsRequests` 为非活跃分支的历史真实消费。
            if raw_turn.get("_metricsRetired").and_then(Value::as_bool) == Some(true) {
                if let Some(requests) = raw_turn.get("_metricsRequests") {
                    imported_token_entries += import_metrics_requests(
                        tx,
                        &meta.session_id,
                        None,
                        &meta.backend,
                        fallback_model,
                        meta.updated_at_ms,
                        false,
                        requests,
                    )?;
                }
                continue;
            }

            let turn_seq = next_turn_seq;
            next_turn_seq += 1;

            let options = UpsertTurnOptions::new(meta.updated_at_ms)
                .with_defer_threshold(defer_threshold_bytes);
            let receipt = upsert_turn(tx, &meta.session_id, turn_seq, raw_turn, &options)?;
            imported_turns += 1;
            deferred_blobs += receipt.deferred_blob_ids.len();

            // 提取轮次级可选 usage（兼容 `_metricsRequests` / `usage` / `tokenUsage`）。
            if let Some(requests) = raw_turn.get("_metricsRequests") {
                let count = import_metrics_requests(
                    tx,
                    &meta.session_id,
                    Some(turn_seq),
                    &meta.backend,
                    fallback_model,
                    meta.updated_at_ms,
                    true,
                    requests,
                )?;
                if count > 0 {
                    saw_turn_level_usage = true;
                    imported_token_entries += count;
                }
            }
            if let Some(usage_val) = raw_turn
                .get("usage")
                .or_else(|| raw_turn.get("tokenUsage"))
                .filter(|v| v.is_object())
                && let Some(entry) = parse_usage_object(
                    &meta.session_id,
                    format!("legacy-turn-{turn_seq}-usage"),
                    Some(turn_seq),
                    &meta.backend,
                    fallback_model,
                    meta.updated_at_ms,
                    true,
                    usage_val,
                )
            {
                upsert_token_entry(tx, &entry)?;
                saw_turn_level_usage = true;
                imported_token_entries += 1;
            }
        }

        // 重导缩容时清理尾部残留旧轮次及旧 Blob。
        prune_turns_from(tx, &meta.session_id, next_turn_seq)?;

        // 导入旧整会话顶层已退役请求账本（如 Claude `spentRequests`），标记为非活跃分支并按请求 ID 去重。
        if let Some(spent) = legacy_json.get("spentRequests") {
            imported_token_entries += import_metrics_requests(
                tx,
                &meta.session_id,
                None,
                &meta.backend,
                fallback_model,
                meta.updated_at_ms,
                false,
                spent,
            )?;
        }

        // 仅在轮次级未提取出任何 usage 时，导入顶层会话级 `usage` / `tokenUsage`，防止与轮次级双算。
        if !saw_turn_level_usage
            && let Some(session_usage) = legacy_json
                .get("usage")
                .or_else(|| legacy_json.get("tokenUsage"))
                .filter(|v| v.is_object())
            && let Some(entry) = parse_usage_object(
                &meta.session_id,
                "legacy-session-usage".to_owned(),
                None,
                &meta.backend,
                fallback_model,
                meta.updated_at_ms,
                true,
                session_usage,
            )
        {
            upsert_token_entry(tx, &entry)?;
            imported_token_entries += 1;
        }

        // 最终回写精确的 `turn_count` 与 `legacy_source_mtime_ms`。
        tx.execute(
            "UPDATE session_meta
             SET turn_count = ?2, legacy_source_mtime_ms = ?3, schema_version = ?4
             WHERE session_id = ?1",
            params![
                meta.session_id,
                i64::try_from(imported_turns).unwrap_or(i64::MAX),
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

#[allow(clippy::too_many_arguments)]
fn import_metrics_requests(
    tx: &Connection,
    session_id: &str,
    turn_seq: Option<i64>,
    backend: &str,
    fallback_model: &str,
    recorded_at_ms: i64,
    active_branch: bool,
    requests: &Value,
) -> anyhow::Result<usize> {
    let mut imported = 0usize;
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
            ) {
                upsert_token_entry(tx, &entry)?;
                imported += 1;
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
            ) {
                upsert_token_entry(tx, &entry)?;
                imported += 1;
            }
        }
    }
    Ok(imported)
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
) -> Option<TokenLedgerEntry> {
    let obj = raw.as_object()?;
    let usage = obj
        .get("total")
        .or_else(|| obj.get("usage"))
        .and_then(Value::as_object)
        .unwrap_or(obj);

    let input = first_u64(usage, &["inputTokens", "input_tokens", "promptTokens"]);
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
        .and_then(Value::as_bool)
        .unwrap_or(false);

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
