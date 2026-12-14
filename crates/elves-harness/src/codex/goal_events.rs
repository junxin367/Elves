//! Codex 目标完成事件（原生优先 + Elves 旁路记录轮次锚点）：
//! 1. 实时收到 `thread/goal/updated(status="complete")` 时，将目标完成记录绑定到当前/刚结束的 `turnId` 并持久化到 `store.data.goal_completions`；
//! 2. 读取历史页时，优先检查原生历史中是否已包含 `goalCompleted` 或将目标置为完成的 `update_goal` 工具调用；
//! 3. 未命中原生记录时按 `turnId` 注入已持久化的旁路锚点（支持同一会话多次目标完成、刷新与重启后稳定还原）；
//! 4. 针对脱离 Elves 或旧版本已完成的原生目标，在最新历史页兜底按原生 `thread/goal/get` 的 `updatedAt` 锚定到对应轮次末尾。

use std::collections::HashSet;

use serde_json::{Value, json};

use super::CodexHarness;

const MAX_GOAL_COMPLETIONS_PER_THREAD: usize = 128;

/// 将 Codex 原生 `goal` 对象规范化为统一的 `goalCompleted` 事件项（供实时推送、旁路持久化与历史注入复用）。
pub(super) fn build_codex_goal_completed_item(
    goal: &Value,
    turn_id: &str,
    observed_at_ms: u64,
    snapshot_fallback: bool,
) -> Option<Value> {
    if goal["status"].as_str() != Some("complete") {
        return None;
    }
    let objective = goal["objective"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let created_at_secs = goal["createdAt"].as_u64().filter(|&v| v > 0);
    let updated_at_secs = goal["updatedAt"].as_u64().filter(|&v| v > 0);
    let completed_at_ms = updated_at_secs
        .map(|s| s.saturating_mul(1000))
        .or_else(|| (observed_at_ms > 0).then_some(observed_at_ms));
    let duration_ms = goal["timeUsedSeconds"]
        .as_f64()
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|secs| (secs * 1000.0).round() as u64);
    let tokens_used = goal["tokensUsed"].as_u64().filter(|&v| v > 0);
    let id = if snapshot_fallback {
        format!(
            "codex-goal-snapshot-{}",
            created_at_secs.or(updated_at_secs).unwrap_or(0)
        )
    } else if let Some(created) = created_at_secs {
        format!("codex-goal-{turn_id}-{created}")
    } else {
        format!("codex-goal-{turn_id}")
    };
    Some(crate::service_history::build_goal_completed_item(
        crate::service_history::GoalCompletedSpec {
            id,
            backend: "codex",
            outcome: "completed",
            objective: objective.as_deref(),
            reason: None,
            completed_at_ms,
            duration_ms,
            duration_source: duration_ms.map(|_| "native"),
            tokens_used,
            iterations: None,
            goal_created_at: created_at_secs,
        },
    ))
}

/// 生成同一目标完成的去重指纹：优先使用 `(goalCreatedAt, objective)`，缺失时退回 `item.id`。
pub(super) fn goal_completion_identity(item: &Value) -> String {
    let created = item["goalCreatedAt"]
        .as_u64()
        .or_else(|| item["createdAt"].as_u64())
        .filter(|&v| v > 0);
    let objective = item["objective"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (created, objective) {
        (Some(c), Some(o)) => format!("c:{c}:o:{o}"),
        (Some(c), None) => format!("c:{c}"),
        _ => item["id"]
            .as_str()
            .map(|id| format!("id:{id}"))
            .unwrap_or_default(),
    }
}

/// 判定单条目标完成记录是否与给定 `(turn_id, item)`（或预计算目标指纹）匹配。
fn matches_goal_completion_record(
    row: &Value,
    turn_id: &str,
    item: &Value,
    next_ident: &str,
) -> bool {
    (row["turnId"] == turn_id && row["item"]["id"] == item["id"])
        || (!next_ident.is_empty() && goal_completion_identity(&row["item"]) == next_ident)
}

/// 判定目标完成记录列表中是否已存在同一轮次同 ID 或同一目标指纹的完成记录。
pub(super) fn has_goal_completion_record(rows: &[Value], turn_id: &str, item: &Value) -> bool {
    let next_ident = goal_completion_identity(item);
    rows.iter()
        .any(|row| matches_goal_completion_record(row, turn_id, item, &next_ident))
}

/// 检测单个历史条目是否为原生目标完成标记（原生 `goalCompleted` 或将目标状态置为 `complete` 的 `update_goal` 工具调用）。
fn native_goal_completion_from_item(item: &Value, turn_id: &str) -> Option<Value> {
    if item["type"] == "goalCompleted" {
        return Some(item.clone());
    }
    let tool_name = item["tool"]
        .as_str()
        .or_else(|| item["name"].as_str())
        .map(str::trim);
    if tool_name != Some("update_goal") {
        return None;
    }
    let args = item
        .get("arguments")
        .or_else(|| item.get("input"))
        .unwrap_or(&Value::Null);
    let parsed_args = if let Some(raw) = args.as_str() {
        serde_json::from_str::<Value>(raw).ok()
    } else {
        None
    };
    let effective_args = parsed_args.as_ref().unwrap_or(args);
    let status = effective_args["status"]
        .as_str()
        .or_else(|| item["result"]["goal"]["status"].as_str())
        .or_else(|| item["output"]["goal"]["status"].as_str());
    if !matches!(status, Some("complete" | "completed")) {
        return None;
    }
    let goal_obj = if item["result"]["goal"].is_object() {
        &item["result"]["goal"]
    } else if item["output"]["goal"].is_object() {
        &item["output"]["goal"]
    } else {
        effective_args
    };
    let mut normalized = goal_obj.clone();
    normalized["status"] = json!("complete");
    let at_ms = item["completedAtMs"]
        .as_u64()
        .or_else(|| item["startedAtMs"].as_u64())
        .unwrap_or(0);
    build_codex_goal_completed_item(&normalized, turn_id, at_ms, false)
}

#[derive(Default)]
struct GoalCompletionAcc {
    events: Vec<Value>,
    seen_ids: HashSet<String>,
    seen_identities: HashSet<String>,
    seen_turns_with_goal: HashSet<String>,
    native_turns_without_created_at: HashSet<String>,
    native_objectives_without_created_at: HashSet<String>,
}

fn collect_native_goal_completions_from_items(
    items: &[Value],
    turn_id: &str,
    acc: &mut GoalCompletionAcc,
) {
    for item in items {
        let Some(native_ev) = native_goal_completion_from_item(item, turn_id) else {
            continue;
        };
        let ident = goal_completion_identity(&native_ev);
        let eid = native_ev["id"].as_str().unwrap_or_default().to_owned();
        acc.seen_turns_with_goal.insert(turn_id.to_owned());
        if native_ev["goalCreatedAt"]
            .as_u64()
            .filter(|&v| v > 0)
            .is_none()
        {
            acc.native_turns_without_created_at
                .insert(turn_id.to_owned());
            if let Some(obj) = native_ev["objective"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                acc.native_objectives_without_created_at
                    .insert(obj.to_owned());
            }
        }
        if !ident.is_empty() {
            acc.seen_identities.insert(ident);
        }
        if item["type"] != "goalCompleted" && acc.seen_ids.insert(eid) {
            acc.events
                .push(json!({"turnId": turn_id, "item": native_ev}));
        }
    }
}

fn turn_timestamp_ms(turn: &Value) -> Option<u64> {
    for key in [
        "turnCompletedAtMs",
        "completedAt",
        "turnStartedAtMs",
        "startedAt",
        "createdAt",
    ] {
        if let Some(v) = turn[key].as_u64().filter(|&n| n > 0) {
            return Some(if v < 10_000_000_000 { v * 1000 } else { v });
        }
    }
    None
}

impl CodexHarness {
    /// 持久化 Codex 目标完成的旁路轮次锚点（仅保存元数据与目标摘要，绝不复制对话正文）。
    pub(super) async fn save_goal_completion(
        &self,
        id: &str,
        turn_id: &str,
        item: &Value,
    ) -> anyhow::Result<()> {
        if id.is_empty() || turn_id.is_empty() || item["type"] != "goalCompleted" {
            return Ok(());
        }
        let mut store = self.store.lock().await;
        if store
            .data
            .deletions
            .get(id)
            .is_some_and(|d| d.state == "deleted")
        {
            return Ok(());
        }
        let mut rows = store
            .data
            .goal_completions
            .get(id)
            .cloned()
            .unwrap_or_default();
        let entry = json!({
            "turnId": turn_id,
            "item": item,
        });
        let identity = goal_completion_identity(item);
        if let Some(pos) = rows
            .iter()
            .position(|row| matches_goal_completion_record(row, turn_id, item, &identity))
        {
            if rows[pos] == entry {
                return Ok(());
            }
            rows.remove(pos);
        }
        rows.push(entry);
        if rows.len() > MAX_GOAL_COMPLETIONS_PER_THREAD {
            rows.remove(0);
        }
        store.commit(|data| {
            data.goal_completions.insert(id.to_owned(), rows);
            Ok(())
        })
    }

    /// 历史读取统一合入目标完成事件：
    /// 1) 原生优先（扫描本页是否已有原生 `goalCompleted` 或将目标置为完成的 `update_goal` 工具调用）；
    /// 2) 其次按 `turnId` 注入 Elves 旁路持久化锚点与内存运行态记录；
    /// 3) 最新页若仍无命中且原生 `thread/goal/get` 为 `status == "complete"`，按 `updatedAt` 兜底锚定对应轮次。
    pub(super) async fn apply_goal_history_events(
        &self,
        id: &str,
        mut history: Value,
        latest_page: bool,
        allow_side_anchor_on_items: bool,
        subagent: bool,
    ) -> Value {
        if subagent {
            return history;
        }
        let is_items = history["scope"] == "items";
        let item_turn = history["turnId"].as_str().map(str::to_owned);
        let page_turn_ids: HashSet<String> = if is_items {
            item_turn.iter().cloned().collect()
        } else {
            history["data"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|t| t["id"].as_str().map(str::to_owned))
                .collect()
        };
        if page_turn_ids.is_empty() {
            return history;
        }

        let mut acc = GoalCompletionAcc {
            events: history["transcriptEvents"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
            ..Default::default()
        };

        for ev in &acc.events {
            if ev["item"]["type"] == "goalCompleted" {
                if let Some(eid) = ev["item"]["id"].as_str() {
                    acc.seen_ids.insert(eid.to_owned());
                }
                let ident = goal_completion_identity(&ev["item"]);
                if !ident.is_empty() {
                    acc.seen_identities.insert(ident);
                }
                if let Some(tid) = ev["turnId"].as_str() {
                    acc.seen_turns_with_goal.insert(tid.to_owned());
                }
            }
        }

        // 1) 原生优先：扫描本页已有条目中是否已存在原生目标完成记录或 `update_goal(status="complete")`。
        if is_items {
            if let Some(turn_id) = item_turn.as_deref()
                && let Some(items) = history["data"].as_array()
            {
                collect_native_goal_completions_from_items(items, turn_id, &mut acc);
            }
        } else if let Some(turns) = history["data"].as_array() {
            for turn in turns {
                let Some(turn_id) = turn["id"].as_str() else {
                    continue;
                };
                if let Some(items) = turn["items"].as_array() {
                    collect_native_goal_completions_from_items(items, turn_id, &mut acc);
                }
            }
        }

        // 2) Elves 旁路持久化锚点（先读 store 持久化快照，再合并 projection 内存态）。
        let persisted = self
            .store_read()
            .0
            .goal_completions
            .get(id)
            .cloned()
            .unwrap_or_default();
        let (in_memory, current_goal) = {
            let proj = self.projection.read().await;
            (
                proj.goal_records_for(id),
                proj.threads
                    .get(id)
                    .and_then(|t| t.get("goal"))
                    .cloned()
                    .unwrap_or(Value::Null),
            )
        };
        if !is_items || allow_side_anchor_on_items {
            for row in persisted.iter().chain(in_memory.iter()) {
                let Some(turn_id) = row["turnId"].as_str() else {
                    continue;
                };
                if !page_turn_ids.contains(turn_id) {
                    continue;
                }
                let item = &row["item"];
                if item["type"] != "goalCompleted" {
                    continue;
                }
                let eid = item["id"].as_str().unwrap_or_default().to_owned();
                let ident = goal_completion_identity(item);
                // 若本轮已存在缺少 goalCreatedAt 的原生目标完成记录，不再追加同轮旁路锚点防止重复两条事件行。
                if acc.native_turns_without_created_at.contains(turn_id)
                    || (!eid.is_empty() && acc.seen_ids.contains(&eid))
                    || (!ident.is_empty() && acc.seen_identities.contains(&ident))
                {
                    continue;
                }
                if !eid.is_empty() {
                    acc.seen_ids.insert(eid);
                }
                if !ident.is_empty() {
                    acc.seen_identities.insert(ident);
                }
                acc.seen_turns_with_goal.insert(turn_id.to_owned());
                acc.events.push(json!({"turnId": turn_id, "item": item}));
            }
        }

        // 3) 历史旧会话 / 外部终端完成兜底：仅最新 turns 页生效，原生 goal 处于 complete 且无任何原生/旁路锚点时，
        // 按 updatedAt 匹配对应轮次（默认最新一轮）。
        let has_any_anchor_for_identity = |ident: &str| -> bool {
            if ident.is_empty() {
                return false;
            }
            acc.seen_identities.contains(ident)
                || persisted
                    .iter()
                    .chain(in_memory.iter())
                    .any(|row| goal_completion_identity(&row["item"]) == ident)
        };
        if latest_page && !is_items && current_goal["status"].as_str() == Some("complete") {
            let candidate = build_codex_goal_completed_item(&current_goal, "", 0, true);
            if let Some(snapshot_item) = candidate {
                let ident = goal_completion_identity(&snapshot_item);
                let snapshot_obj = snapshot_item["objective"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let matched_native_without_created_at = snapshot_obj
                    .is_some_and(|obj| acc.native_objectives_without_created_at.contains(obj));
                if !matched_native_without_created_at
                    && !has_any_anchor_for_identity(&ident)
                    && let Some(turns) = history["data"].as_array()
                    && !turns.is_empty()
                {
                    let target_ms = snapshot_item["completedAtMs"].as_u64().unwrap_or(0);
                    // turns 按降序排列（最新在前）：寻找时间最接近且不晚于目标完成时刻（仅留 5s 时钟抖动容差）的轮次；
                    // 若当前最新页全部轮次都明显晚于目标完成时刻（说明完成发生在更早历史页），不再错挂到无关最新轮次。
                    let matched_turn_id = if target_ms > 0 {
                        turns
                            .iter()
                            .find(|t| {
                                turn_timestamp_ms(t)
                                    .is_some_and(|ts| ts <= target_ms.saturating_add(5_000))
                            })
                            .and_then(|t| t["id"].as_str())
                    } else {
                        turns.first().and_then(|t| t["id"].as_str())
                    };
                    if let Some(turn_id) = matched_turn_id
                        && !acc.seen_turns_with_goal.contains(turn_id)
                    {
                        acc.events
                            .push(json!({"turnId": turn_id, "item": snapshot_item}));
                    }
                }
            }
        }

        history["transcriptEvents"] = json!(acc.events);
        history
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_native_goal_completions_from_items_dedups_and_tracks_missing_created_at() {
        let items = vec![
            json!({ "type": "agentMessage", "text": "ignored" }),
            json!({ "type": "goalCompleted", "id": "native-1", "objective": " 无时间戳目标 " }),
            json!({
                "type": "toolCall",
                "name": "update_goal",
                "arguments": { "status": "complete", "objective": "完成迁移", "createdAt": 1234 },
                "completedAtMs": 5678
            }),
            json!({
                "type": "toolCall",
                "name": "update_goal",
                "arguments": { "status": "complete", "objective": "完成迁移", "createdAt": 1234 },
                "completedAtMs": 5678
            }),
        ];
        let mut acc = GoalCompletionAcc::default();
        collect_native_goal_completions_from_items(&items, "turn-1", &mut acc);

        assert!(acc.seen_turns_with_goal.contains("turn-1"));
        assert!(acc.native_turns_without_created_at.contains("turn-1"));
        assert!(
            acc.native_objectives_without_created_at
                .contains("无时间戳目标")
        );
        // 原生 goalCompleted 不重复 push；重复 update_goal 按 seen_ids 去重后只追加一条
        assert_eq!(acc.events.len(), 1);
        assert_eq!(acc.events[0]["turnId"], json!("turn-1"));
        assert_eq!(acc.events[0]["item"]["objective"], json!("完成迁移"));
    }
}
