//! Codex 引导消息生命周期、唯一原生条目查找与终态两遍复核模块（阶段 0.6）。
//!
//! 用户要求（2026-12-26，阶段 0.6）：
//! - 引导被 Codex CLI 接收后、尚未被模型读取落盘前，以 `pendingSteering: true`、`clientId`、`turnId`、`sentAtMs`
//!   同时出现在实时推送（先推 `item/updated`，再推 `thread/queue/changed`，后返 HTTP 回执）与读历史接口中；
//! - 原生带同一 `clientId` 的 `userMessage` 到达后原地归位、移除 `pendingSteering` 并保留交给 CLI 的 `sentAtMs`；
//! - 轮次结束、停止、失败或 app-server 退出时，确认 CLI 不再持有该引导后间隔 1 秒完整核对两遍原生记录：
//!   找到则归位；明确失败或停止/失败/退出时两遍未找到且无疑似输入则退回排队区原位标“已暂停”；
//!   正常结束时两遍未找到且无疑似输入则退回排队区队头自动续发；发现疑似输入则留排队区原位标“待核对”不自动重发。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::AsyncBufReadExt;

use super::CodexHarness;
use super::store::{QueueGate, Queued};
use crate::HarnessAuthorization;
use crate::execution;
use crate::item_ref::{
    ItemMut, ItemRef, apply_pending_steering_item_fields, apply_steering_receipt_fields,
    clear_pending_steering_item_flag,
};

const PAUSED_STEER_RETURN_REASON: &str = "引导未生效，已退回排队区并暂停；请手动重试。";
const REJECTED_STEER_RETURN_REASON: &str =
    "CLI 已拒绝该引导消息，已退回排队区并暂停；请核对后重试。";
const SUSPICIOUS_STEER_RETURN_REASON: &str =
    "发现疑似已提交的相似输入，请核对原生记录后再决定是否重发。";
const RETRY_BACKOFF_MIN_MS: u64 = 350;
const RETRY_BACKOFF_MAX_MS: u64 = 5_000;

/// 已由 Codex CLI 接收（`turn/steer` 成功）、尚未确认在原生记录中生效的引导消息。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingSteering {
    pub message_id: String,
    pub client_id: String,
    pub turn_id: String,
    /// 交给 CLI（发起 `turn/steer`）的 Unix 毫秒时刻（阶段 0.6 第 2.2 节），不是排队时刻。
    pub sent_at_ms: u64,
    pub item: Value,
    pub queued: Queued,
    /// 引导前排队区中位于本条之后的可见消息 ID 列表，供停止/失败/退出时退回原位。
    #[serde(default)]
    pub after_ids: Vec<String>,
    /// 主会话原生 rollout 文件路径，供 app-server 退出时完整核对两遍原生记录。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollout_path: Option<String>,
}

/// 触发 0.6-2 终态核对的归因类型；停止/失败/断连优先级高于正常完成。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ReconcileTrigger {
    TurnCompleted,
    TurnStoppedOrFailed,
    EngineDisconnected,
}

impl ReconcileTrigger {
    pub(super) fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::EngineDisconnected, _) | (_, Self::EngineDisconnected) => {
                Self::EngineDisconnected
            }
            (Self::TurnStoppedOrFailed, _) | (_, Self::TurnStoppedOrFailed) => {
                Self::TurnStoppedOrFailed
            }
            _ => Self::TurnCompleted,
        }
    }
}

/// 唯一原生用户消息查找函数的统一判定结果（阶段 0.6 第 2.1 节）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum NativeLookupOutcome {
    Accepted { turn_id: String, item: Value },
    Rejected { turn_id: String, item: Value },
    Suspicious { turn_id: String, item: Value },
    NotFound,
}

/// 引导派发成功后的待生效元信息，供调用方原子落盘与按序推流。
pub(super) struct AcceptedSteeringMeta {
    pub turn_id: String,
    pub sent_at_ms: u64,
    pub item: Value,
}

/// 统一提取用户消息条目上的客户端消息 ID（兼容真实 Codex `clientId` 与历史/模拟 `clientUserMessageId`）。
pub(super) fn item_client_id(item: &Value) -> Option<&str> {
    ItemRef::new(item)
        .client_id()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            item.get("clientUserMessageId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
}

/// 统一判断单条原生条目是否精确匹配 `client_id`：
/// 返回 `Some(true)` 表示已接受生效，`Some(false)` 表示 CLI 明确拒绝，`None` 表示不匹配或仅为待生效占位。
pub(super) fn classify_exact_native_item(item: &Value, client_id: &str) -> Option<bool> {
    if client_id.is_empty() || ItemRef::new(item).pending_steering() {
        return None;
    }
    if item_client_id(item) != Some(client_id) {
        return None;
    }
    match item["type"].as_str() {
        Some("userMessage") => Some(true),
        Some("steeringUserMessage") => match item["status"].as_str() {
            Some("accepted") => Some(true),
            Some("rejected" | "failed" | "cancelled") => Some(false),
            _ => None,
        },
        _ => None,
    }
}

/// 提取原生 `userMessage` 条目的纯文本正文，供 2.1 疑似输入前 20 字比对。
pub(super) fn extract_user_item_text(item: &Value) -> String {
    if let Some(parts) = item["content"].as_array() {
        let texts: Vec<&str> = parts
            .iter()
            .filter_map(|part| {
                let kind = part["type"].as_str().unwrap_or("");
                if matches!(kind, "text" | "input_text") {
                    part["text"].as_str()
                } else {
                    None
                }
            })
            .filter(|s| !s.is_empty())
            .collect();
        if !texts.is_empty() {
            return texts.join("\n");
        }
    }
    item["text"].as_str().unwrap_or("").to_owned()
}

/// Codex 唯一的原生用户消息查找函数（阶段 0.6 第 2.1 节第 5 条）：
/// 直接发送核对、自动发出核对、引导生效检查、读历史去重以及终态两遍复核全部复用本函数。
///
/// 匹配规则：
/// 1. 优先按 `clientId` / `clientUserMessageId` 精确匹配原生 `userMessage`（或 `steeringUserMessage`）；
/// 2. 未精确命中且提供 `expected_prompt` 时，检查未归属、无其他 `clientId`、且非目标轮次首条提问的原生 `userMessage`，
///    若包含期望文本前 20 个字符则判定为 `Suspicious`（待核对，绝不自动重发）；
/// 3. 带不同 `clientId` 的其他用户输入（含 F6 同文第一条已落盘消息）与压缩/系统消息均直接跳过。
pub(super) fn lookup_native_user_message(
    turns: &[Value],
    client_id: &str,
    expected_prompt: Option<&str>,
    target_turn_id: Option<&str>,
    claimed_item_ids: &HashSet<String>,
) -> NativeLookupOutcome {
    if client_id.is_empty() {
        return NativeLookupOutcome::NotFound;
    }
    for turn in turns {
        let turn_id = turn["id"].as_str().unwrap_or("").to_owned();
        for item in turn["items"].as_array().into_iter().flatten() {
            if let Some(accepted) = classify_exact_native_item(item, client_id) {
                return if accepted {
                    NativeLookupOutcome::Accepted {
                        turn_id,
                        item: item.clone(),
                    }
                } else {
                    NativeLookupOutcome::Rejected {
                        turn_id,
                        item: item.clone(),
                    }
                };
            }
        }
    }
    let Some(expected_trimmed) = expected_prompt.map(str::trim).filter(|s| !s.is_empty()) else {
        return NativeLookupOutcome::NotFound;
    };
    let prefix_20: String = expected_trimmed.chars().take(20).collect();
    for turn in turns {
        let turn_id = turn["id"].as_str().unwrap_or("");
        let items = turn["items"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        // 目标轮次的首条原生 userMessage 是本轮启动时的初始提问，不属于引导交付后新增输入。
        let first_native_user_idx = if target_turn_id == Some(turn_id) {
            items.iter().position(|item| {
                item["type"] == "userMessage" && !ItemRef::new(item).pending_steering()
            })
        } else {
            None
        };
        for (idx, item) in items.iter().enumerate() {
            if item["type"] != "userMessage" || ItemRef::new(item).pending_steering() {
                continue;
            }
            if first_native_user_idx == Some(idx) {
                continue;
            }
            if let Some(item_id) = item["id"].as_str().filter(|s| !s.is_empty())
                && claimed_item_ids.contains(item_id)
            {
                continue;
            }
            // 带明确其他 clientId 的原生条目属于别的已识别消息（含 F6 同文前序消息），必须跳过。
            if let Some(other_id) = item_client_id(item)
                && other_id != client_id
            {
                continue;
            }
            let native_text = extract_user_item_text(item);
            if native_text.trim().contains(&prefix_20) {
                return NativeLookupOutcome::Suspicious {
                    turn_id: turn_id.to_owned(),
                    item: item.clone(),
                };
            }
        }
    }
    NativeLookupOutcome::NotFound
}

/// 供 `projection.rs::history` 复用：向轮次列表叠加尚未在原生记录中出现的待生效引导条目。
pub(super) fn overlay_pending_steerings_on_turns(
    turns: &mut Vec<Value>,
    pending_list: &[PendingSteering],
    latest: bool,
) {
    let empty_claimed = HashSet::new();
    for pending in pending_list {
        let already_native = matches!(
            lookup_native_user_message(
                turns,
                &pending.client_id,
                None,
                Some(&pending.turn_id),
                &empty_claimed,
            ),
            NativeLookupOutcome::Accepted { .. } | NativeLookupOutcome::Rejected { .. }
        );
        if already_native {
            continue;
        }
        if let Some(target_turn) = turns.iter_mut().find(|turn| turn["id"] == pending.turn_id) {
            if let Some(items) = target_turn["items"].as_array_mut()
                && !items
                    .iter()
                    .any(|existing| item_client_id(existing) == Some(pending.client_id.as_str()))
            {
                items.push(pending.item.clone());
            }
        } else if latest {
            turns.insert(
                0,
                json!({
                    "id": pending.turn_id,
                    "status": "inProgress",
                    "items": [pending.item.clone()],
                    "itemsView": "summary",
                    "itemsComplete": false,
                    "itemsPageComplete": false
                }),
            );
        }
    }
}

/// 供 `projection.rs::history` 复用：向单轮最新分页叠加尚未在原生条目中出现的待生效引导条目。
pub(super) fn overlay_pending_steerings_on_items(
    turn_id: &str,
    items: &mut Vec<Value>,
    pending_list: &[PendingSteering],
) {
    let probe_turn = [json!({"id": turn_id, "items": items.clone()})];
    let empty_claimed = HashSet::new();
    for pending in pending_list.iter().filter(|p| p.turn_id == turn_id) {
        let already_native = matches!(
            lookup_native_user_message(
                &probe_turn,
                &pending.client_id,
                None,
                Some(turn_id),
                &empty_claimed,
            ),
            NativeLookupOutcome::Accepted { .. } | NativeLookupOutcome::Rejected { .. }
        );
        if !already_native
            && !items
                .iter()
                .any(|existing| item_client_id(existing) == Some(pending.client_id.as_str()))
        {
            items.push(pending.item.clone());
        }
    }
}

/// 供 `reads.rs::send_state`（主会话与侧边会话）复用的送达证据查询，委托唯一查找函数。
pub(super) fn lookup_send_state_evidence(
    turns: &[Value],
    thread_id: &str,
    client_id: &str,
) -> Option<(bool, Value)> {
    match lookup_native_user_message(turns, client_id, None, None, &HashSet::new()) {
        NativeLookupOutcome::Accepted { turn_id, item } => Some((
            true,
            json!({
                "ok": true,
                "confirmed": true,
                "deliveryState": "accepted",
                "threadId": thread_id,
                "clientUserMessageId": client_id,
                "clientId": client_id,
                "turnId": turn_id,
                "messageId": item["id"]
            }),
        )),
        NativeLookupOutcome::Rejected { turn_id, item } => Some((
            false,
            json!({
                "ok": true,
                "confirmed": true,
                "deliveryState": "notSent",
                "rejected": true,
                "threadId": thread_id,
                "clientUserMessageId": client_id,
                "clientId": client_id,
                "turnId": turn_id,
                "messageId": item["id"]
            }),
        )),
        NativeLookupOutcome::Suspicious { .. } | NativeLookupOutcome::NotFound => None,
    }
}

/// 构造待生效引导的 `userMessage` 条目，并统一经协议辅助函数写入 `pendingSteering`/`clientId`/`turnId`/`sentAtMs`。
pub(super) fn build_pending_steering_item(
    turn_id: &str,
    client_id: &str,
    input: &[Value],
    sent_at_ms: u64,
) -> Value {
    let item_id = format!("{turn_id}-steer-{client_id}");
    let mut item = json!({
        "id": item_id,
        "type": "userMessage",
        "content": input,
        "messageMetadata": {
            "turnId": turn_id,
            "messageId": item_id,
            "editable": false,
        }
    });
    apply_pending_steering_item_fields(&mut item, client_id, turn_id, sent_at_ms);
    item
}

/// 原生 `userMessage` 到达或核对归位时：清除 `pendingSteering`，补齐 `clientId`/`turnId`，
/// 并以权威交给 CLI 的 `sentAtMs` 对齐时间，保证生效前后与刷新历史时间一致。
pub(super) fn enrich_native_user_item(
    item: &mut Value,
    client_id: &str,
    turn_id: &str,
    sent_at_ms: u64,
) {
    clear_pending_steering_item_flag(item);
    let mut mutator = ItemMut::new(item);
    if mutator.as_ref().client_id().is_none() && !client_id.is_empty() {
        mutator.set_client_id(client_id);
    }
    if mutator.as_ref().turn_id().is_none() && !turn_id.is_empty() {
        mutator.set_turn_id(turn_id);
    }
    if sent_at_ms > 0 {
        mutator.set_sent_at_ms(sent_at_ms);
    }
}

/// 统一为 Codex 发送/引导 HTTP 回执补齐 `clientUserMessageId`/`clientId`/`turnId`/`sentAtMs`/`pendingSteering`。
pub(super) fn apply_receipt_fields(
    receipt: &mut Value,
    client_id: &str,
    turn_id: Option<&str>,
    sent_at_ms: u64,
    pending_steering: bool,
) {
    apply_steering_receipt_fields(receipt, client_id, turn_id, sent_at_ms, pending_steering);
}

/// 记录排队消息出队引导时排在它后面的可见队列项 ID 列表，供未生效退回排队区原位使用。
pub(super) fn collect_after_ids(queue: &[Queued], message_id: &str) -> Vec<String> {
    let Some(pos) = queue.iter().position(|q| q.id == message_id) else {
        return Vec::new();
    };
    queue[pos + 1..]
        .iter()
        .filter(|q| !q.state.starts_with("direct-"))
        .map(|q| q.id.clone())
        .collect()
}

/// 为退回排队区的引导项定位插入位置并重新放回，绝不重复插入同一消息。
pub(super) fn reinsert_returned_steering(
    queue: &mut Vec<Queued>,
    mut queued: Queued,
    after_ids: &[String],
    at_head: bool,
    state: &str,
) {
    let client_id = queued.payload["clientUserMessageId"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    if queue.iter().any(|existing| {
        existing.id == queued.id
            || (!client_id.is_empty()
                && existing.payload["clientUserMessageId"].as_str() == Some(client_id.as_str()))
    }) {
        return;
    }
    queued.state = state.into();
    queued.manual_paused = false;
    if at_head {
        let head_idx = queue
            .iter()
            .position(|q| !q.state.starts_with("direct-"))
            .unwrap_or(queue.len());
        queue.insert(head_idx, queued);
        return;
    }
    let is_eligible = |q: &Queued| {
        !matches!(
            q.state.as_str(),
            "sending" | "unknown" | "direct-sending" | "direct-unknown"
        )
    };
    let anchor_pos = after_ids.iter().find_map(|anchor_id| {
        queue
            .iter()
            .position(|q| is_eligible(q) && q.id == *anchor_id)
    });
    let insert_idx = anchor_pos.unwrap_or_else(|| {
        crate::queue_input::insert_index_for_anchors(queue, &queued.payload, is_eligible, |q| {
            q.id.as_str()
        })
    });
    queue.insert(insert_idx, queued);
}

/// 从主会话 `rollout` JSONL 文件解析原生轮次与用户消息列表，供 app-server 退出时执行两遍完整核对。
async fn read_rollout_turns_for_steering(path: &Path) -> anyhow::Result<Vec<Value>> {
    let file = tokio::fs::File::open(path).await?;
    let mut lines = tokio::io::BufReader::new(file).lines();
    let mut turns: Vec<Value> = Vec::new();
    let mut current_turn_id = String::new();
    let mut line_no: usize = 0;
    while let Some(line) = lines.next_line().await? {
        line_no += 1;
        if line.trim().is_empty() {
            continue;
        }
        let record: Value = serde_json::from_str(&line)?;
        let record_type = record["type"].as_str().unwrap_or("");
        let payload = &record["payload"];
        match record_type {
            "turn_context" => {
                if let Some(tid) = rollout_turn_id(payload) {
                    current_turn_id = tid.to_owned();
                    ensure_turn_entry(&mut turns, &current_turn_id);
                }
            }
            "event_msg" => {
                let event_type = payload["type"].as_str().unwrap_or("");
                if matches!(event_type, "task_started" | "turn_started") {
                    if let Some(tid) = rollout_turn_id(payload) {
                        current_turn_id = tid.to_owned();
                        ensure_turn_entry(&mut turns, &current_turn_id);
                    }
                } else if event_type == "user_message" {
                    push_rollout_user_message(
                        &mut turns,
                        payload,
                        &current_turn_id,
                        "rollout-user",
                        line_no,
                    );
                }
            }
            "response_item" if payload["type"] == "message" && payload["role"] == "user" => {
                push_rollout_user_message(
                    &mut turns,
                    payload,
                    &current_turn_id,
                    "rollout-msg",
                    line_no,
                );
            }
            _ => {}
        }
    }
    Ok(turns)
}

fn rollout_turn_id(payload: &Value) -> Option<&str> {
    payload["turn_id"]
        .as_str()
        .or_else(|| payload["turnId"].as_str())
        .filter(|s| !s.is_empty())
}

fn push_rollout_user_message(
    turns: &mut Vec<Value>,
    payload: &Value,
    current_turn_id: &str,
    fallback_prefix: &str,
    line_no: usize,
) {
    let tid = rollout_turn_id(payload)
        .unwrap_or(current_turn_id)
        .to_owned();
    let turn = ensure_turn_entry(turns, &tid);
    let mut item = json!({
        "id": payload["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{fallback_prefix}-{line_no}")),
        "type": "userMessage",
        "content": rollout_user_content(payload),
    });
    if let Some(cid) = rollout_client_id(payload) {
        ItemMut::new(&mut item).set_client_id(cid);
    }
    if let Some(items) = turn["items"].as_array_mut() {
        items.push(item);
    }
}

fn ensure_turn_entry<'a>(turns: &'a mut Vec<Value>, turn_id: &str) -> &'a mut Value {
    if let Some(idx) = turns.iter().position(|t| t["id"] == turn_id) {
        return &mut turns[idx];
    }
    turns.push(json!({"id": turn_id, "status": "interrupted", "items": []}));
    turns.last_mut().unwrap()
}

fn rollout_client_id(payload: &Value) -> Option<&str> {
    payload["clientId"]
        .as_str()
        .or_else(|| payload["client_id"].as_str())
        .or_else(|| payload["clientUserMessageId"].as_str())
        .or_else(|| payload["client_user_message_id"].as_str())
        .filter(|s| !s.is_empty())
}

fn rollout_user_content(payload: &Value) -> Value {
    if let Some(arr) = payload["content"].as_array() {
        return Value::Array(arr.clone());
    }
    if let Some(text) = payload["message"]
        .as_str()
        .or_else(|| payload["text"].as_str())
    {
        return json!([{"type": "text", "text": text}]);
    }
    json!([])
}

enum NativeReadAttempt {
    Ready {
        turns: Vec<Value>,
        from_rollout: bool,
    },
    StillRunning,
    SideClosedOrExpired,
}

enum FinalDecision {
    Accepted {
        pending: PendingSteering,
        turn_id: String,
        item: Value,
    },
    Rejected {
        pending: PendingSteering,
    },
    Suspicious {
        pending: PendingSteering,
    },
    NotEffective {
        pending: PendingSteering,
    },
}

/// 供 `mod.rs` 事件循环在 `projection.ingest(frame)` 之后调用：
/// 同步清理实时已归位引导的持久化记录，并在终态/断连/重连时启动 0.6-2 两遍原生记录核对。
pub(super) struct SteeringEventSignal {
    pub method: String,
    pub thread_id: Option<String>,
    pub turn_id: String,
    pub turn_completed_clean: bool,
    pub is_terminal_error: bool,
    pub status_became_idle: bool,
    pub is_recovery_check: bool,
}

pub(super) fn is_terminal_error_frame(frame: &Value) -> bool {
    frame["method"].as_str() == Some("error") && {
        let params = &frame["params"];
        let payload = if params["error"].is_object() {
            &params["error"]
        } else {
            params
        };
        let will_retry = params["willRetry"] == true
            || params["will_retry"] == true
            || payload["willRetry"] == true
            || payload["will_retry"] == true;
        !will_retry && super::queue_gate::native_terminal_error(payload)
    }
}

pub(super) fn record_pending_steering_in_store(
    data: &mut super::store::Data,
    thread_id: &str,
    pending: &PendingSteering,
) {
    let list = data
        .pending_steerings
        .entry(thread_id.to_owned())
        .or_default();
    list.retain(|existing| existing.client_id != pending.client_id);
    list.push(pending.clone());
}

impl SteeringEventSignal {
    pub(super) fn from_frame(frame: &Value) -> Self {
        let method = frame["method"].as_str().unwrap_or("").to_owned();
        let thread_id = frame["params"]["threadId"]
            .as_str()
            .or_else(|| frame["params"]["thread"]["id"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let turn_id = frame["params"]["turn"]["id"]
            .as_str()
            .or_else(|| frame["params"]["turnId"].as_str())
            .or_else(|| frame["params"]["error"]["turnId"].as_str())
            .unwrap_or("")
            .to_owned();
        let turn_completed_clean = method == "turn/completed"
            && frame["params"]["turn"]["error"].is_null()
            && frame["params"]["turn"]["status"].as_str() == Some("completed");
        let is_terminal_error = is_terminal_error_frame(frame);
        let status_became_idle = method == "thread/status/changed"
            && matches!(
                frame["params"]["status"]["type"]
                    .as_str()
                    .or_else(|| frame["params"]["status"].as_str()),
                Some("idle" | "notLoaded" | "systemError")
            );
        let is_recovery_check = crate::item_ref::FrameRef::new(frame).is_queue_recovery_check();
        Self {
            method,
            thread_id,
            turn_id,
            turn_completed_clean,
            is_terminal_error,
            status_became_idle,
            is_recovery_check,
        }
    }
}

impl CodexHarness {
    /// 事件循环收帧后处理：同步落盘已实时归位的引导，并在轮次结束/停止/失败/断连/重连时触发 0.6-2 核对。
    pub(super) async fn observe_steering_after_ingest(
        self: &Arc<Self>,
        signal: SteeringEventSignal,
        settled_pending: Vec<(String, String)>,
    ) {
        if !settled_pending.is_empty() {
            let _ = self.store.lock().await.commit(|data| {
                for (tid, cid) in &settled_pending {
                    if let Some(list) = data.pending_steerings.get_mut(tid) {
                        list.retain(|p| p.client_id != *cid);
                        if list.is_empty() {
                            data.pending_steerings.remove(tid);
                        }
                    }
                }
                Ok(())
            });
        }
        if signal.method == "harness/disconnected" {
            let threads: Vec<String> = {
                let projection = self.projection.read().await;
                let mut set: HashSet<String> = projection
                    .pending_steerings
                    .keys()
                    .filter(|tid| !projection.sides.threads.contains_key(*tid))
                    .cloned()
                    .collect();
                for tid in self.store_read().0.pending_steerings.keys() {
                    set.insert(tid.clone());
                }
                set.into_iter().collect()
            };
            for tid in threads {
                self.schedule_steering_reconcile(&tid, ReconcileTrigger::EngineDisconnected)
                    .await;
            }
            return;
        }
        if signal.method == "harness/connected" {
            let threads: Vec<String> = self
                .projection
                .read()
                .await
                .pending_steerings
                .keys()
                .cloned()
                .collect();
            for tid in threads {
                // R4：重连/首次连接私有服务时用 EngineDisconnected 触发核对，使 effective_reconcile_trigger
                // 按 RPC 查到的真实轮次终态区分“正常完成退回队头自动发”与“停止/失败/已退出标已暂停”。
                self.schedule_steering_reconcile(&tid, ReconcileTrigger::EngineDisconnected)
                    .await;
            }
            return;
        }
        let Some(thread_id) = signal.thread_id.as_deref() else {
            return;
        };
        let (has_pending, still_active, stop_requested, last_failed_or_interrupted) = {
            let projection = self.projection.read().await;
            let has = projection.has_pending_steerings(thread_id);
            let active = projection.active.contains_key(thread_id);
            let stopped = !signal.turn_id.is_empty()
                && projection.is_stop_requested(thread_id, &signal.turn_id);
            let last_bad = projection.threads.get(thread_id).is_some_and(|t| {
                matches!(
                    t["lastTurnOutcome"]["status"].as_str(),
                    Some("failed" | "interrupted" | "cancelled" | "canceled")
                )
            });
            (has, active, stopped, last_bad)
        };
        if !has_pending {
            return;
        }
        if signal.method == "turn/completed" && !signal.is_recovery_check {
            let trigger =
                if signal.turn_completed_clean && !stop_requested && !last_failed_or_interrupted {
                    ReconcileTrigger::TurnCompleted
                } else {
                    ReconcileTrigger::TurnStoppedOrFailed
                };
            self.schedule_steering_reconcile(thread_id, trigger).await;
        } else if signal.is_terminal_error {
            self.schedule_steering_reconcile(thread_id, ReconcileTrigger::TurnStoppedOrFailed)
                .await;
        } else if signal.status_became_idle && !still_active {
            let trigger = if stop_requested || last_failed_or_interrupted {
                ReconcileTrigger::TurnStoppedOrFailed
            } else {
                ReconcileTrigger::TurnCompleted
            };
            self.schedule_steering_reconcile(thread_id, trigger).await;
        }
    }

    /// 阶段 0.6 返工 T11：4 处引导登记（排队引导、直接引导、异步问答引导、侧边引导）共用入口。
    /// 登记 `pending_steerings` 后立即复核目标轮次是否已在 `turn/steer` 往返期间结束；
    /// 若该轮已不再活跃或已进入终态，按终态类型立即安排 0.6-2 核对，避免错过终态通知导致永久卡在待生效。
    pub(super) async fn schedule_steering_reconcile_if_turn_ended(
        &self,
        thread_id: &str,
        turn_id: &str,
        authorization: &HarnessAuthorization,
    ) {
        let trigger = {
            let projection = self.projection.read().await;
            if !projection.has_pending_steerings(thread_id) {
                return;
            }
            let same_active = projection.active.get(thread_id).map(String::as_str) == Some(turn_id);
            let already_completed = projection.is_turn_completed(thread_id, turn_id);
            if same_active && !already_completed {
                return;
            }
            let stop_or_bad = projection.is_stop_requested(thread_id, turn_id)
                || projection.threads.get(thread_id).is_some_and(|t| {
                    let outcome = &t["lastTurnOutcome"];
                    (outcome["turnId"].is_null() || outcome["turnId"] == turn_id)
                        && matches!(
                            outcome["status"].as_str(),
                            Some("failed" | "interrupted" | "cancelled" | "canceled")
                        )
                })
                || projection
                    .sides
                    .threads
                    .get(thread_id)
                    .and_then(|side| side.turns.iter().find(|t| t["id"] == turn_id))
                    .is_some_and(|turn| {
                        matches!(
                            turn["status"].as_str(),
                            Some("failed" | "interrupted" | "cancelled" | "canceled")
                        )
                    });
            if stop_or_bad {
                ReconcileTrigger::TurnStoppedOrFailed
            } else {
                ReconcileTrigger::TurnCompleted
            }
        };
        authorization
            .controller
            .engines
            .codex()
            .schedule_steering_reconcile(thread_id, trigger)
            .await;
    }

    /// 登记并启动单会话串行的 0.6-2 终态两遍原生记录核对任务（同会话自动去重并合并更高优先级的停止/断连触发器）。
    /// 显式返回 boxed `Send` Future 以打断 `drain_queues -> sides -> schedule_steering_reconcile` 的异步 `Send` 推导环。
    pub(super) fn schedule_steering_reconcile<'a>(
        self: &'a Arc<Self>,
        thread_id: &'a str,
        trigger: ReconcileTrigger,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            if thread_id.is_empty() {
                return;
            }
            {
                let mut triggers = self.steering_reconcile_triggers.lock().await;
                triggers
                    .entry(thread_id.to_owned())
                    .and_modify(|existing| *existing = existing.merge(trigger))
                    .or_insert(trigger);
            }
            let should_spawn = self
                .reconciling_steerings
                .lock()
                .await
                .insert(thread_id.to_owned());
            if !should_spawn {
                return;
            }
            let service = self.clone();
            let tid = thread_id.to_owned();
            execution::spawn_service(self.audit.clone(), "steering-reconcile", async move {
                service.run_steering_reconcile_loop(&tid).await;
            });
        })
    }

    async fn run_steering_reconcile_loop(self: &Arc<Self>, thread_id: &str) {
        loop {
            let trigger = {
                let mut triggers = self.steering_reconcile_triggers.lock().await;
                triggers.remove(thread_id)
            };
            let Some(mut trigger) = trigger else {
                // 持锁释放防重入标记并复核期间是否有新触发器到达，彻底消除竞态且避免递归 async。
                let mut reconciling = self.reconciling_steerings.lock().await;
                let has_more = self
                    .steering_reconcile_triggers
                    .lock()
                    .await
                    .contains_key(thread_id);
                if has_more {
                    continue;
                }
                reconciling.remove(thread_id);
                break;
            };
            let candidates = self.collect_reconcile_candidates(thread_id).await;
            if candidates.is_empty() {
                continue;
            }
            let Some((pass1_turns, is_side, pass1_from_rollout)) = self
                .read_native_turns_with_backoff(thread_id, &candidates)
                .await
            else {
                continue;
            };
            let pass1_trigger =
                effective_reconcile_trigger(trigger, &pass1_turns, &candidates, pass1_from_rollout);
            let (immediate, deferred, suspicious_pass1) = evaluate_pass(&pass1_turns, &candidates);
            if !immediate.is_empty() {
                self.commit_steering_decisions(thread_id, is_side, pass1_trigger, immediate)
                    .await;
            }
            if deferred.is_empty() {
                continue;
            }
            // 阶段 0.6 第 2.1 节：CLI 不再持有该消息后完整读第一遍，间隔 1 秒（可注入测试间隔）再完整读第二遍。
            tokio::time::sleep(self.steering_recheck_delay()).await;
            if let Some(newer) = self
                .steering_reconcile_triggers
                .lock()
                .await
                .remove(thread_id)
            {
                trigger = trigger.merge(newer);
            }
            let still_pending = self.filter_still_pending(thread_id, deferred).await;
            if still_pending.is_empty() {
                continue;
            }
            let Some((pass2_turns, is_side, pass2_from_rollout)) = self
                .read_native_turns_with_backoff(thread_id, &still_pending)
                .await
            else {
                continue;
            };
            let pass2_trigger = effective_reconcile_trigger(
                trigger,
                &pass2_turns,
                &still_pending,
                pass2_from_rollout,
            );
            let final_decisions =
                finalize_second_pass(&pass2_turns, &still_pending, &suspicious_pass1);
            self.commit_steering_decisions(thread_id, is_side, pass2_trigger, final_decisions)
                .await;
        }
    }

    async fn collect_reconcile_candidates(&self, thread_id: &str) -> Vec<PendingSteering> {
        let projection = self.projection.read().await;
        let active_turn = projection.active.get(thread_id).cloned();
        projection
            .pending_steerings
            .get(thread_id)
            .into_iter()
            .flatten()
            // 阶段 0.6 返工 T2：断线只负责触发核对，不能跳过“这一轮还在执行”的检查。
            .filter(|pending| active_turn.as_deref() != Some(pending.turn_id.as_str()))
            .cloned()
            .collect()
    }

    async fn filter_still_pending(
        &self,
        thread_id: &str,
        candidates: Vec<PendingSteering>,
    ) -> Vec<PendingSteering> {
        let projection = self.projection.read().await;
        let active_turn = projection.active.get(thread_id).cloned();
        let live_ids: HashSet<&str> = projection
            .pending_steerings
            .get(thread_id)
            .into_iter()
            .flatten()
            .map(|p| p.client_id.as_str())
            .collect();
        candidates
            .into_iter()
            .filter(|pending| {
                live_ids.contains(pending.client_id.as_str())
                    && active_turn.as_deref() != Some(pending.turn_id.as_str())
            })
            .collect()
    }

    async fn read_native_turns_with_backoff(
        &self,
        thread_id: &str,
        candidates: &[PendingSteering],
    ) -> Option<(Vec<Value>, bool, bool)> {
        let mut backoff_ms = RETRY_BACKOFF_MIN_MS;
        loop {
            let is_side = self.known_side(thread_id).await;
            let still_has_any = {
                let projection = self.projection.read().await;
                projection
                    .pending_steerings
                    .get(thread_id)
                    .is_some_and(|list| {
                        list.iter()
                            .any(|p| candidates.iter().any(|c| c.client_id == p.client_id))
                    })
            };
            if !still_has_any {
                return None;
            }
            match self
                .try_read_native_turns_once(thread_id, is_side, candidates)
                .await
            {
                Ok(NativeReadAttempt::Ready {
                    turns,
                    from_rollout,
                }) => return Some((turns, is_side, from_rollout)),
                Ok(NativeReadAttempt::SideClosedOrExpired) => {
                    self.projection
                        .write()
                        .await
                        .pending_steerings
                        .remove(thread_id);
                    return None;
                }
                Ok(NativeReadAttempt::StillRunning) => {
                    // 阶段 0.6 第 2.1 节（C5）：CLI 仍显示目标轮次在执行时绝不能提前放弃退出核对循环，
                    // 按 350ms -> 5s 退避持续等待直至该轮真正结束、CLI 退出，或该条引导在实时事件里已归位。
                    self.sleep_steering_backoff(&mut backoff_ms).await;
                }
                Err(err) => {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.codex_steering_recheck_retry",
                        json!({"threadId": thread_id, "backoffMs": backoff_ms, "error": format!("{err:#}")}),
                    );
                    self.sleep_steering_backoff(&mut backoff_ms).await;
                }
            }
        }
    }

    async fn sleep_steering_backoff(&self, backoff_ms: &mut u64) {
        let interval = self.steering_recheck_delay();
        let delay = if interval < Duration::from_millis(RETRY_BACKOFF_MIN_MS) {
            interval.max(Duration::from_millis(20))
        } else {
            Duration::from_millis(*backoff_ms)
        };
        tokio::time::sleep(delay).await;
        *backoff_ms = (backoff_ms.saturating_mul(2)).min(RETRY_BACKOFF_MAX_MS);
    }

    async fn configured_codex_home_dir(&self) -> PathBuf {
        if let Some(home) = self.runtime.known_codex_home().await {
            return home;
        }
        let local_settings_path = self.state_dir.join("settings.json");
        let store = if local_settings_path.is_file() {
            crate::settings::SettingsStore::new(local_settings_path)
        } else {
            crate::settings::SettingsStore::default()
        };
        let settings = store.load().unwrap_or_default();
        crate::codex_home::codex_home_dir_for_settings(&settings)
    }

    async fn try_read_native_turns_once(
        &self,
        thread_id: &str,
        is_side: bool,
        candidates: &[PendingSteering],
    ) -> anyhow::Result<NativeReadAttempt> {
        let target_turn_ids: HashSet<&str> =
            candidates.iter().map(|c| c.turn_id.as_str()).collect();
        if is_side {
            let projection = self.projection.read().await;
            let Some(side) = projection.sides.threads.get(thread_id) else {
                return Ok(NativeReadAttempt::SideClosedOrExpired);
            };
            if side.closed || side.expired {
                return Ok(NativeReadAttempt::SideClosedOrExpired);
            }
            if has_active_target_turn(&side.turns, &target_turn_ids) {
                return Ok(NativeReadAttempt::StillRunning);
            }
            return Ok(NativeReadAttempt::Ready {
                turns: side.turns.clone(),
                from_rollout: false,
            });
        }
        // 阶段 0.6 返工 T2：Elves 断线/退出/重启不等于 CLI 已退出。
        // 只要连接存活或私有 app-server 进程仍在运行，一律走 RPC（连不上则报错退避等待重连），
        // 必须由 thread/turns/list 确认该轮不在执行中才能核对；只有确认私有服务已退出或 stdio 已断开时，才改读 rollout。
        let fallback_home = self.configured_codex_home_dir().await;
        match self.runtime.cli_liveness(&fallback_home).await {
            super::runtime::CliLiveness::Connected
            | super::runtime::CliLiveness::PrivateServerAlive => {
                self.read_native_turns_via_rpc(thread_id, &target_turn_ids)
                    .await
            }
            super::runtime::CliLiveness::Exited => {
                if let Some(path) = self.resolve_rollout_path(thread_id, candidates).await {
                    return self.read_rollout_attempt(&path).await;
                }
                // 阶段 0.6 第 2.1 节（M7/C13）：确认退出但缺少 rollout 路径时绝不能假装读完空记录而误退回排队区，
                // 返回错误交由外层按 350ms -> 5s 持续等待重连或路径就绪后再核对。
                Err(anyhow::anyhow!(
                    "app-server 已退出且缺少原生 rollout 路径，等待恢复连接后继续核对"
                ))
            }
        }
    }

    async fn read_native_turns_via_rpc(
        &self,
        thread_id: &str,
        target_turn_ids: &HashSet<&str>,
    ) -> anyhow::Result<NativeReadAttempt> {
        let page = self
            .runtime
            .request(
                "thread/turns/list",
                json!({
                    "threadId": thread_id,
                    "limit": 10,
                    "itemsView": "full",
                    "sortDirection": "desc"
                }),
                None,
            )
            .await?;
        let mut turns = page["data"]
            .as_array()
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("原生轮次列表返回无效"))?;
        if has_active_target_turn(&turns, target_turn_ids) {
            return Ok(NativeReadAttempt::StillRunning);
        }
        // 若某目标轮次未完整返回 items（如超过单页上限），绕过缓存全页补齐，避免漏查引导消息。
        for turn in &mut turns {
            let tid = turn["id"].as_str().unwrap_or("").to_owned();
            let incomplete = turn["items"].as_array().is_none()
                || turn["itemsComplete"] == false
                || turn["itemsView"] == "notLoaded";
            if !tid.is_empty() && incomplete && target_turn_ids.contains(tid.as_str()) {
                let items = self
                    .read_all_native_turn_items_uncached(thread_id, &tid)
                    .await?;
                turn["items"] = json!(items);
            }
        }
        Ok(NativeReadAttempt::Ready {
            turns,
            from_rollout: false,
        })
    }

    async fn read_all_native_turn_items_uncached(
        &self,
        thread_id: &str,
        turn_id: &str,
    ) -> anyhow::Result<Vec<Value>> {
        let mut pages = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen = HashSet::new();
        loop {
            let page = self
                .runtime
                .request(
                    "thread/items/list",
                    json!({
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "cursor": cursor,
                        "limit": 40,
                        "sortDirection": "desc"
                    }),
                    None,
                )
                .await?;
            let (items, next_cursor) =
                crate::codex_service::normalize_history_items_page(&page, cursor.as_deref())?;
            pages.push(items);
            let Some(next) = next_cursor else {
                break;
            };
            if !seen.insert(next.clone()) {
                break;
            }
            cursor = Some(next);
        }
        let mut dedup = HashSet::new();
        Ok(pages
            .into_iter()
            .rev()
            .flatten()
            .filter(|item| {
                let id = item["id"].as_str().unwrap_or("");
                id.is_empty() || dedup.insert(id.to_owned())
            })
            .collect())
    }

    async fn resolve_rollout_path(
        &self,
        thread_id: &str,
        candidates: &[PendingSteering],
    ) -> Option<PathBuf> {
        for candidate in candidates {
            if let Some(path) = candidate.rollout_path.as_deref().filter(|s| !s.is_empty()) {
                return Some(PathBuf::from(path));
            }
        }
        let from_proj = self
            .projection
            .read()
            .await
            .threads
            .get(thread_id)
            .and_then(|t| {
                t["path"]
                    .as_str()
                    .or_else(|| t["rolloutPath"].as_str())
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
            });
        if from_proj.is_some() {
            return from_proj;
        }
        let home = self.configured_codex_home_dir().await;
        crate::context_usage::rollout_path(&home, thread_id)
    }

    async fn read_rollout_attempt(&self, path: &Path) -> anyhow::Result<NativeReadAttempt> {
        match read_rollout_turns_for_steering(path).await {
            Ok(turns) => Ok(NativeReadAttempt::Ready {
                turns,
                from_rollout: true,
            }),
            Err(err)
                if err
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound) =>
            {
                Ok(NativeReadAttempt::Ready {
                    turns: Vec::new(),
                    from_rollout: true,
                })
            }
            Err(err) => Err(err),
        }
    }

    async fn commit_steering_decisions(
        self: &Arc<Self>,
        thread_id: &str,
        is_side: bool,
        trigger: ReconcileTrigger,
        decisions: Vec<FinalDecision>,
    ) {
        if decisions.is_empty() {
            return;
        }
        let lock = crate::keyed_locks::keyed_lock(&self.locks, thread_id).await;
        let _serial = lock.lock().await;
        let should_drain = if is_side {
            self.commit_side_steering_decisions(thread_id, trigger, decisions)
                .await
        } else {
            self.commit_main_steering_decisions(thread_id, trigger, decisions)
                .await
        };
        if should_drain {
            let service = self.clone();
            execution::spawn_service(self.audit.clone(), "steering-auto-drain", async move {
                service.drain_queues().await;
            });
        }
    }

    async fn commit_main_steering_decisions(
        &self,
        thread_id: &str,
        trigger: ReconcileTrigger,
        decisions: Vec<FinalDecision>,
    ) -> bool {
        let classified = {
            let projection = self.projection.read().await;
            classify_live_steering_decisions(&projection, thread_id, trigger, decisions)
        };
        if classified.settled_ids.is_empty() {
            return false;
        }
        let settled_set: HashSet<&str> =
            classified.settled_ids.iter().map(String::as_str).collect();
        if let Err(err) = self.store.lock().await.commit(|data| {
            if let Some(list) = data.pending_steerings.get_mut(thread_id) {
                list.retain(|p| !settled_set.contains(p.client_id.as_str()));
                if list.is_empty() {
                    data.pending_steerings.remove(thread_id);
                }
            }
            for client_id in classified.returned_client_ids() {
                let key = format!("{thread_id}:{client_id}");
                data.sent.remove(&key);
                data.sent_hashes.remove(&key);
            }
            apply_steering_returns_to_queue_data(data, thread_id, &classified);
            Ok(())
        }) {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "remote_access.codex_steering_reconcile_commit_failed",
                json!({"threadId": thread_id, "error": format!("{err:#}")}),
            );
            return false;
        }
        let store_snap = self.store_read();
        {
            let mut projection = self.projection.write().await;
            projection.remove_pending_steerings(thread_id, &settled_set);
            for (turn_id, _, item) in &classified.promoted_events {
                projection.push(json!({
                    "method": "item/updated",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "item": item
                    }
                }));
            }
            if classified.queue_mutated() {
                let snapshot = store_snap
                    .0
                    .queue(thread_id, &projection.epoch, store_snap.1);
                projection.push(crate::queue_input::queue_changed_event(snapshot));
            }
        }
        self.runtime.invalidate_read(thread_id).await;
        classified.should_auto_drain()
    }

    async fn commit_side_steering_decisions(
        &self,
        thread_id: &str,
        trigger: ReconcileTrigger,
        decisions: Vec<FinalDecision>,
    ) -> bool {
        let mut projection = self.projection.write().await;
        let classified =
            classify_live_steering_decisions(&projection, thread_id, trigger, decisions);
        if classified.settled_ids.is_empty() {
            return false;
        }
        let settled_set: HashSet<&str> =
            classified.settled_ids.iter().map(String::as_str).collect();
        projection.remove_pending_steerings(thread_id, &settled_set);
        let queue_mutated = classified.queue_mutated();
        if let Some(side) = projection.sides.threads.get_mut(thread_id) {
            if side.closed || side.expired {
                return false;
            }
            for (turn_id, client_id, item) in &classified.promoted_events {
                if let Some(turn) = side.turns.iter_mut().find(|t| t["id"] == turn_id.as_str())
                    && let Some(items) = turn["items"].as_array_mut()
                    && let Some(slot) = items
                        .iter_mut()
                        .find(|existing| item_client_id(existing) == Some(client_id.as_str()))
                {
                    *slot = item.clone();
                }
            }
            for client_id in classified.returned_client_ids() {
                side.sent.remove(client_id);
            }
            apply_steering_returns_to_queue_data(&mut side.queue, thread_id, &classified);
            if queue_mutated {
                side.queue_revision += 1;
            }
        }
        for (turn_id, _, item) in &classified.promoted_events {
            projection.push(json!({
                "method": "item/updated",
                "params": {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "item": item
                }
            }));
        }
        if queue_mutated {
            projection.side_changed(thread_id);
        }
        classified.should_auto_drain()
    }
}

struct ClassifiedDecisions {
    settled_ids: Vec<String>,
    promoted_events: Vec<(String, String, Value)>,
    head_returns: Vec<(PendingSteering, String)>,
    paused_returns: Vec<(PendingSteering, &'static str)>,
    unknown_returns: Vec<PendingSteering>,
}

impl ClassifiedDecisions {
    fn queue_mutated(&self) -> bool {
        !self.head_returns.is_empty()
            || !self.paused_returns.is_empty()
            || !self.unknown_returns.is_empty()
    }

    fn should_auto_drain(&self) -> bool {
        !self.head_returns.is_empty()
            && self.paused_returns.is_empty()
            && self.unknown_returns.is_empty()
    }

    fn returned_client_ids(&self) -> impl Iterator<Item = &str> {
        self.paused_returns
            .iter()
            .map(|(p, _)| p.client_id.as_str())
            .chain(self.unknown_returns.iter().map(|p| p.client_id.as_str()))
            .chain(self.head_returns.iter().map(|(p, _)| p.client_id.as_str()))
    }
}

/// 主会话与侧边会话共用的复核结局分类器：按实时 `pending_steerings` 与 `stop_requested_turns` 去重过滤并分流。
fn classify_live_steering_decisions(
    projection: &super::projection::Projection,
    thread_id: &str,
    trigger: ReconcileTrigger,
    decisions: Vec<FinalDecision>,
) -> ClassifiedDecisions {
    let live_ids: HashSet<&str> = projection
        .pending_steerings
        .get(thread_id)
        .into_iter()
        .flatten()
        .map(|p| p.client_id.as_str())
        .collect();
    let mut out = ClassifiedDecisions {
        settled_ids: Vec::new(),
        promoted_events: Vec::new(),
        head_returns: Vec::new(),
        paused_returns: Vec::new(),
        unknown_returns: Vec::new(),
    };
    for decision in decisions {
        if !live_ids.contains(decision_client_id(&decision)) {
            continue;
        }
        match decision {
            FinalDecision::Accepted {
                pending,
                turn_id,
                mut item,
            } => {
                out.settled_ids.push(pending.client_id.clone());
                let effective_turn = if turn_id.is_empty() {
                    pending.turn_id.clone()
                } else {
                    turn_id
                };
                enrich_native_user_item(
                    &mut item,
                    &pending.client_id,
                    &effective_turn,
                    pending.sent_at_ms,
                );
                out.promoted_events
                    .push((effective_turn, pending.client_id, item));
            }
            FinalDecision::Rejected { pending } => {
                out.settled_ids.push(pending.client_id.clone());
                out.paused_returns
                    .push((pending, REJECTED_STEER_RETURN_REASON));
            }
            FinalDecision::Suspicious { pending } => {
                out.settled_ids.push(pending.client_id.clone());
                out.unknown_returns.push(pending);
            }
            FinalDecision::NotEffective { pending } => {
                out.settled_ids.push(pending.client_id.clone());
                let stopped = trigger != ReconcileTrigger::TurnCompleted
                    || projection.is_stop_requested(thread_id, &pending.turn_id);
                if stopped {
                    out.paused_returns
                        .push((pending, PAUSED_STEER_RETURN_REASON));
                } else {
                    let tid = pending.turn_id.clone();
                    out.head_returns.push((pending, tid));
                }
            }
        }
    }
    out
}

/// 主会话 `store.data` 与侧边 `side.queue` 共用的未生效引导退回排队区提交逻辑（零重复）。
fn apply_steering_returns_to_queue_data(
    data: &mut super::store::Data,
    thread_id: &str,
    classified: &ClassifiedDecisions,
) {
    // 先按交付顺序插回原位（暂停/待核对），再逆序插回队头（正常结束自动续发），确保顺序严格还原。
    for (pending, reason) in &classified.paused_returns {
        let queue = data.queues.entry(thread_id.to_owned()).or_default();
        reinsert_returned_steering(
            queue,
            pending.queued.clone(),
            &pending.after_ids,
            false,
            "paused",
        );
        data.pause_queue(thread_id, reason);
    }
    for pending in &classified.unknown_returns {
        let queue = data.queues.entry(thread_id.to_owned()).or_default();
        reinsert_returned_steering(
            queue,
            pending.queued.clone(),
            &pending.after_ids,
            false,
            "unknown",
        );
        data.pause_queue(thread_id, SUSPICIOUS_STEER_RETURN_REASON);
    }
    if !classified.head_returns.is_empty() {
        let completed_turn = classified.head_returns[0].1.clone();
        let queue = data.queues.entry(thread_id.to_owned()).or_default();
        for (pending, _) in classified.head_returns.iter().rev() {
            reinsert_returned_steering(
                queue,
                pending.queued.clone(),
                &pending.after_ids,
                true,
                "queued",
            );
        }
        if classified.paused_returns.is_empty() && classified.unknown_returns.is_empty() {
            data.queue_gates.insert(
                thread_id.to_owned(),
                QueueGate {
                    turn_id: Some(completed_turn),
                    kind: "turn".into(),
                    phase: "ready".into(),
                    reason: String::new(),
                },
            );
        }
    }
}

fn effective_reconcile_trigger(
    trigger: ReconcileTrigger,
    turns: &[Value],
    candidates: &[PendingSteering],
    from_rollout: bool,
) -> ReconcileTrigger {
    // 若仅因短暂断线触发核对，实际重连后经 RPC 查到目标轮次已正常完成（而非 CLI 退出/中断/失败），
    // 按正常完成退回队头自动续发；若来自 rollout（CLI 已退出）则保持断线触发（退回原位标已暂停）。
    if trigger == ReconcileTrigger::EngineDisconnected && !from_rollout && !candidates.is_empty() {
        let all_completed_clean = candidates.iter().all(|pending| {
            turns.iter().any(|turn| {
                turn["id"] == pending.turn_id
                    && turn["status"] == "completed"
                    && turn["error"].is_null()
            })
        });
        if all_completed_clean {
            return ReconcileTrigger::TurnCompleted;
        }
    }
    trigger
}

fn has_active_target_turn(turns: &[Value], target_turn_ids: &HashSet<&str>) -> bool {
    turns.iter().any(|turn| {
        turn["id"]
            .as_str()
            .is_some_and(|tid| target_turn_ids.contains(tid))
            && super::reads::executing_history_turn(&turn["status"])
    })
}

fn decision_client_id(decision: &FinalDecision) -> &str {
    match decision {
        FinalDecision::Accepted { pending, .. }
        | FinalDecision::Rejected { pending }
        | FinalDecision::Suspicious { pending }
        | FinalDecision::NotEffective { pending } => &pending.client_id,
    }
}

fn scan_candidates_once(
    turns: &[Value],
    candidates: &[PendingSteering],
) -> Vec<(PendingSteering, NativeLookupOutcome)> {
    let mut results = Vec::with_capacity(candidates.len());
    let mut claimed = HashSet::new();
    for pending in candidates {
        let expected = crate::queue_input::prompt(&pending.queued.payload).as_str();
        let outcome = lookup_native_user_message(
            turns,
            &pending.client_id,
            expected,
            Some(&pending.turn_id),
            &claimed,
        );
        if let NativeLookupOutcome::Accepted { item, .. }
        | NativeLookupOutcome::Rejected { item, .. }
        | NativeLookupOutcome::Suspicious { item, .. } = &outcome
            && let Some(id) = item["id"].as_str().filter(|s| !s.is_empty())
        {
            claimed.insert(id.to_owned());
        }
        results.push((pending.clone(), outcome));
    }
    results
}

fn evaluate_pass(
    turns: &[Value],
    candidates: &[PendingSteering],
) -> (Vec<FinalDecision>, Vec<PendingSteering>, HashSet<String>) {
    let mut immediate = Vec::new();
    let mut deferred = Vec::new();
    let mut suspicious = HashSet::new();
    for (pending, outcome) in scan_candidates_once(turns, candidates) {
        match outcome {
            NativeLookupOutcome::Accepted { turn_id, item } => {
                immediate.push(FinalDecision::Accepted {
                    pending,
                    turn_id,
                    item,
                });
            }
            NativeLookupOutcome::Rejected { .. } => {
                immediate.push(FinalDecision::Rejected { pending });
            }
            NativeLookupOutcome::Suspicious { .. } => {
                suspicious.insert(pending.client_id.clone());
                deferred.push(pending);
            }
            NativeLookupOutcome::NotFound => deferred.push(pending),
        }
    }
    (immediate, deferred, suspicious)
}

fn finalize_second_pass(
    turns: &[Value],
    candidates: &[PendingSteering],
    suspicious_pass1: &HashSet<String>,
) -> Vec<FinalDecision> {
    scan_candidates_once(turns, candidates)
        .into_iter()
        .map(|(pending, outcome)| match outcome {
            NativeLookupOutcome::Accepted { turn_id, item } => FinalDecision::Accepted {
                pending,
                turn_id,
                item,
            },
            NativeLookupOutcome::Rejected { .. } => FinalDecision::Rejected { pending },
            NativeLookupOutcome::Suspicious { .. } => FinalDecision::Suspicious { pending },
            NativeLookupOutcome::NotFound => {
                if suspicious_pass1.contains(&pending.client_id) {
                    FinalDecision::Suspicious { pending }
                } else {
                    FinalDecision::NotEffective { pending }
                }
            }
        })
        .collect()
}

#[cfg(test)]
mod tests;
