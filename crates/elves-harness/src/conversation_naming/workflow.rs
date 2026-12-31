//! 会话命名的受理、累计、生成和恢复；不重发会话输入，也不把尝试过当作成功。
use std::collections::BTreeSet;
use std::sync::{Arc, Weak};
use std::time::Duration;

use anyhow::Context;
use serde_json::{Value, json};

use super::{
    Attempt, CodexTurnBuffer, ConversationNaming, FIRST_INPUT_CHARS, Record, Settings, SettledTurn,
    checked_outcome, clip_anchor, compact_refresh_turns, item_confirmed_user_text,
    latest_anchor_candidate, ordinary_text, signals,
};
use crate::{HarnessAuthorization, HarnessController};
use elves_core::now_ms;

// 用户确认明确失败最多补试三次，间隔为 30 秒、2 分钟、10 分钟；值为毫秒，未知结果不进入此重试。
const RETRY_DELAYS: [u64; 3] = [30_000, 120_000, 600_000];
// OPT-050：首轮首条文字尚未同步落盘属可预期前置等待，使用独立有界短退避（共 6 次），
// 不写入 remote_access.conversation_naming.failed 日志，也不预消耗正式 LLM 失败的 RETRY_DELAYS 配额。
const INITIAL_SYNC_WAIT_DELAYS: [u64; 6] = [5_000, 10_000, 20_000, 30_000, 60_000, 120_000];

/// `run()` 释放 `runtime` 锁异步读取 `context()` 前采集的并发活动快照，
/// 用于防止陈旧未同步 `context` 返回后覆写并发到来的新消息、回合终态或外部唤醒状态。
struct InitialSyncSnapshot {
    revision: u64,
    retry_count: usize,
    messages: u64,
    turn_ended_at: u64,
    first_turn_settled: bool,
    last_observed_turn_id: String,
    was_waiting: bool,
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(super) struct UnknownOutcome(pub String);

pub(super) fn unknown(error: impl std::fmt::Display) -> anyhow::Error {
    UnknownOutcome(error.to_string()).into()
}

fn configuration(settings: &Settings) -> String {
    elves_core::sha256_hex(&serde_json::to_string(settings).unwrap())
}

pub(super) fn due(record: &Record, settings: &Settings) -> bool {
    if !settings.enabled || !record.force && (record.manual || record.title_source == "external") {
        return false;
    }
    record.force
        || record.generated_title.is_none()
            && record.first_prompt.is_some()
            && !record.defer_initial_to_turn_end
        || !record.side
            && settings.refresh_enabled
            && record.generated_title.is_some()
            && record.pending_refresh
}

pub(super) fn accepted_input(
    action: &str,
    payload: &Value,
    result: &Value,
) -> Option<(String, String, String)> {
    if !matches!(action, "create" | "send")
        || !crate::service_transport::is_confirmed_accepted_send_result(result)
    {
        return None;
    }
    let id = result["conversationId"]
        .as_str()
        .or_else(|| result["threadId"].as_str())
        .or_else(|| payload["threadId"].as_str())
        .filter(|s| !s.is_empty())?;
    let text = ordinary_text(
        crate::queue_input::naming_prompt(payload)
            .as_str()
            .unwrap_or(""),
    )?;
    // 直接发送与队列派发共用 clientUserMessageId；旧创建回执仅在缺少消息身份时按会话去重。
    let identity = result["clientUserMessageId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            payload["clientUserMessageId"]
                .as_str()
                .filter(|s| !s.is_empty())
        })
        .map(|id| format!("client:{id}"))
        .or_else(|| {
            result["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|id| format!("turn:{id}"))
        })
        .or_else(|| (action == "create").then(|| format!("create:{id}")))?;
    Some((
        id.to_owned(),
        elves_core::sha256_hex(&identity),
        text.to_owned(),
    ))
}

fn push_bounded_input(list: &mut Vec<String>, text: String) {
    if list.len() >= 8 {
        if let Some(idx) = list
            .iter()
            .position(|item| signals::is_workflow_or_transition(item))
        {
            list.remove(idx);
        } else {
            list.remove(1);
        }
    }
    list.push(text);
}

fn push_bounded_fallback(
    list: &mut Vec<(Option<String>, String, u64)>,
    turn_id: Option<String>,
    text: String,
    at: u64,
) {
    if list.len() >= 8 {
        if let Some(idx) = list
            .iter()
            .position(|(_, item, _)| signals::is_workflow_or_transition(item))
        {
            list.remove(idx);
        } else {
            list.remove(1);
        }
    }
    list.push((turn_id, text, at));
}

impl Record {
    pub(super) fn receive(&mut self, identity: String, text: &str) -> bool {
        self.receive_at(identity, text, now_ms())
    }

    pub(super) fn receive_at(&mut self, identity: String, text: &str, at: u64) -> bool {
        if !self.seen_inputs.insert(identity) {
            return false;
        }
        let is_first = self.first_prompt.is_none();
        self.messages = self.messages.saturating_add(1);
        self.chars = self.chars.saturating_add(text.chars().count() as u64);
        let clipped: String = text.chars().take(super::FIRST_INPUT_CHARS).collect();
        if is_first {
            self.first_prompt = Some(clipped);
            // 主会话首条消息若极短、纯数字或纯泛指（常配合截图），且首轮尚未结束（!first_turn_settled），
            // 推迟到首轮回合结束后结合终态摘要命名；若极速快回合先一步完成，则不再推迟直接调度。
            if !self.side && !self.first_turn_settled && signals::is_weak_initial_prompt(text) {
                self.defer_initial_to_turn_end = true;
            }
        }
        self.updated_at = at;
        true
    }
}

impl ConversationNaming {
    pub fn manual(&self, id: &str) -> anyhow::Result<()> {
        let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        state.codex_fallback_inputs.remove(id);
        state.codex_active_turns.remove(id);
        state
            .codex_turn_buffers
            .retain(|(thread_id, _), _| thread_id != id);
        self.change_record(&mut state, id, |record| {
            record.manual = true;
            record.title_source = "manual".into();
            record.revision = record
                .revision
                .checked_add(1)
                .context("命名修订号已达上限")?;
            record.phase = "idle".into();
            record.force = false;
            record.pending_refresh = false;
            record.pending_refresh_reason.clear();
            record.pending_anchor_candidate = None;
            record.pending_boundary = false;
            record.defer_initial_to_turn_end = false;
            record.notify_manual_failure = false;
            record.attempt = None;
            record.initial_sync_wait_count = 0;
            record.initial_sync_waiting = false;
            record.retry_at = None;
            record.updated_at = now_ms();
            Ok(())
        })
    }

    /// 权威领域事件入口 1：空闲态独立手动 `/compact` 完成后由后端显式调用，原子置位待消费边界并按 ID 去重。
    pub fn on_standalone_compaction(&self, id: &str, compaction_id: &str) {
        if id.is_empty()
            || crate::claude::Claude::is_subagent_id(id)
            || crate::antigravity::Antigravity::is_subagent_id(id)
        {
            return;
        }
        let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        let (enabled, refresh_enabled) = self.effective_flags_locked(&mut state);
        if enabled
            && refresh_enabled
            && let Some(record) = state.saved.records.get_mut(id)
            && !record.side
            && record.last_observed_compaction_id != compaction_id
        {
            record.last_observed_compaction_id = compaction_id.to_owned();
            record.pending_boundary = true;
            record.updated_at = now_ms();
            let _ = self.persist(&state);
        }
    }

    /// 权威领域事件入口 2：任意后端单轮回合进入终态后按时间正序显式调用，直接传入该轮权威用户输入与收口事实。
    pub fn on_turn_settled(self: &Arc<Self>, id: &str, settled: SettledTurn) {
        if id.is_empty()
            || crate::claude::Claude::is_subagent_id(id)
            || crate::antigravity::Antigravity::is_subagent_id(id)
        {
            return;
        }
        let now = now_ms();
        let should_schedule = {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let (enabled, refresh_enabled) = self.effective_flags_locked(&mut state);
            let mut dirty = false;
            let mut trigger_schedule = false;
            if let Some(record) = state.saved.records.get_mut(id) {
                if let Some(tid) = settled.turn_id.as_deref().filter(|s| !s.is_empty()) {
                    if record.last_observed_turn_id == tid {
                        return;
                    }
                    record.last_observed_turn_id = tid.to_owned();
                    dirty = true;
                }
                if let Some(cmp_id) = settled.compaction_id.as_deref().filter(|s| !s.is_empty())
                    && record.last_observed_compaction_id != cmp_id
                {
                    record.last_observed_compaction_id = cmp_id.to_owned();
                    dirty = true;
                }
                if settled.unsuccessful_empty {
                    // 失败/中断且无有效终态回复的空回合：不提前解除弱首条延迟，也不修改 turn_ended_at
                    //（保护首轮重试的 skip_first_prompt 与跨小时恢复时的 60 分钟 idle_resume 判定）。
                    record.updated_at = now;
                    dirty = true;
                } else {
                    let had_boundary_before_turn = record.pending_boundary;
                    // 第 1 轮自身的首条消息仅用于首命名，不得在第 1 轮结束时被当作新消息再次触发 refresh；
                    // 兼容首条带引用/文件附件（first_prompt 为净化正文而原生 userMessage 为组装正文）的场景，
                    // 仅跳过首元素并保留同轮后续 steering 参与评估。
                    let skip_first_prompt = !record.first_turn_settled
                        && record.turn_ended_at == 0
                        && !settled.user_messages.is_empty()
                        && record.first_prompt.as_deref().is_some_and(|fp| {
                            // 兼容 quote_refs 命名源末尾附加的 "\n[引用：...]" 后缀、纯引用及空失败首轮自动重试
                            let fp_head = fp.split("\n[引用：").next().unwrap_or(fp).trim();
                            settled.user_messages[0] == fp
                                || (!fp_head.is_empty()
                                    && settled.user_messages[0].contains(fp_head))
                                || record.messages <= settled.user_messages.len() as u64
                        });
                    let eval_inputs: &[String] = if skip_first_prompt {
                        &settled.user_messages[1..]
                    } else {
                        &settled.user_messages[..]
                    };
                    let turn_closed = !record.side
                        && (settled.runtime_closed
                            || settled
                                .user_messages
                                .iter()
                                .any(|text| signals::has_hard_closure_text(text)));

                    if record.defer_initial_to_turn_end
                        && record.generated_title.is_none()
                        && !record.manual
                        && record.title_source != "external"
                    {
                        record.defer_initial_to_turn_end = false;
                        dirty = true;
                        if enabled {
                            if matches!(record.phase.as_str(), "" | "idle" | "failed" | "retry") {
                                record.phase = "queued".into();
                                record.retry_count = 0;
                                record.initial_sync_wait_count = 0;
                                record.initial_sync_waiting = false;
                                record.retry_at = None;
                                record.error = None;
                            }
                            trigger_schedule = true;
                        }
                    } else if record.generated_title.is_none()
                        && !record.manual
                        && record.title_source != "external"
                        && record.first_prompt.is_some()
                        && !settled.user_messages.is_empty()
                        && (record.phase == "queued"
                            || (record.phase == "retry" && record.initial_sync_waiting)
                            || (record.phase == "idle"
                                && record.initial_sync_wait_count
                                    >= INITIAL_SYNC_WAIT_DELAYS.len()))
                    {
                        // 首条文字同步在途（queued）、前置等待退避（initial_sync_waiting）或超限静默收敛（idle）期间
                        // 收到带用户文字的终态轮次时，立即清零前置等待与旧 retry_at 唤醒首命名（保留既有正式 retry_count）。
                        if enabled {
                            record.phase = "queued".into();
                            record.initial_sync_waiting = false;
                            record.initial_sync_wait_count = 0;
                            record.retry_at = None;
                            record.error = None;
                            trigger_schedule = true;
                            dirty = true;
                        }
                    } else if !record.side
                        && record.generated_title.is_some()
                        && !record.manual
                        && record.title_source != "external"
                        && !eval_inputs.is_empty()
                        && enabled
                        && refresh_enabled
                    {
                        // 兼容升级前存量会话：尚无 active_task_anchor 时从已有标题与首条消息回填已知工单。
                        if record.active_task_anchor.is_none() {
                            if let Some(title) = record.generated_title.as_deref() {
                                record
                                    .anchor_tickets
                                    .extend(signals::extract_ticket_ids(title));
                            }
                            if let Some(first) = record.first_prompt.as_deref() {
                                record
                                    .anchor_tickets
                                    .extend(signals::extract_ticket_ids(first));
                            }
                        }
                        // 第 0 步：纯流程/确认/审查/提交/过渡查询前置免疫，绝不触发更新，也不消耗 pending_boundary。
                        let effective_inputs: Vec<&str> = eval_inputs
                            .iter()
                            .map(String::as_str)
                            .filter(|text| !signals::is_workflow_or_transition(text))
                            .collect();
                        if !effective_inputs.is_empty() {
                            let mut tickets = BTreeSet::new();
                            for text in &effective_inputs {
                                tickets.extend(signals::extract_ticket_ids(text));
                            }
                            let has_new_ticket =
                                tickets.iter().any(|t| !record.anchor_tickets.contains(t));
                            let has_explicit_shift = effective_inputs
                                .iter()
                                .any(|text| signals::has_explicit_shift_text(text));
                            let non_followup_inputs: Vec<&str> = effective_inputs
                                .iter()
                                .copied()
                                .filter(|text| !signals::is_strong_followup(text))
                                .collect();
                            let is_followup = non_followup_inputs.is_empty();
                            let primary_input = effective_inputs
                                .iter()
                                .copied()
                                .find(|text| {
                                    signals::has_explicit_shift_text(text)
                                        || signals::extract_ticket_ids(text)
                                            .iter()
                                            .any(|t| !record.anchor_tickets.contains(t))
                                })
                                .or_else(|| non_followup_inputs.first().copied())
                                .unwrap_or(effective_inputs[0]);
                            let char_len = if !non_followup_inputs.is_empty() {
                                non_followup_inputs
                                    .iter()
                                    .map(|text| text.chars().count())
                                    .max()
                                    .unwrap_or(0)
                            } else {
                                primary_input.chars().count()
                            };
                            let idle_ms = if record.turn_ended_at > 0 && settled.started_at_ms > 0 {
                                settled.started_at_ms.saturating_sub(record.turn_ended_at)
                            } else {
                                0
                            };
                            // 仅使用上一轮及之前遗留的 had_boundary_before_turn 判定 closure_boundary，避免本轮收口自消费。
                            let reason = if had_boundary_before_turn
                                && !is_followup
                                && (char_len >= 10 || has_new_ticket)
                            {
                                record.pending_boundary = false;
                                Some("closure_boundary")
                            } else if has_explicit_shift || has_new_ticket {
                                record.pending_boundary = false;
                                Some("explicit_shift")
                            } else if idle_ms >= signals::IDLE_RESUME_MS
                                && !is_followup
                                && char_len >= 15
                            {
                                Some("idle_resume")
                            } else if !is_followup && char_len >= 20 {
                                record.substantive_since_check =
                                    record.substantive_since_check.saturating_add(1);
                                if record.substantive_since_check
                                    >= signals::SUBSTANTIVE_BACKSTOP_TURNS
                                {
                                    Some("backstop")
                                } else {
                                    None
                                }
                            } else {
                                None
                            };
                            if let Some(reason) = reason {
                                record.pending_refresh = true;
                                record.refresh_seq = record.refresh_seq.saturating_add(1);
                                record.pending_refresh_reason = reason.into();
                                record.substantive_since_check = 0;
                                record.pending_anchor_candidate = Some(clip_anchor(primary_input));
                                if matches!(record.phase.as_str(), "" | "idle" | "failed" | "retry")
                                {
                                    record.phase = "queued".into();
                                    record.retry_count = 0;
                                    record.initial_sync_wait_count = 0;
                                    record.initial_sync_waiting = false;
                                    record.retry_at = None;
                                    record.error = None;
                                }
                                trigger_schedule = true;
                                dirty = true;
                            } else if record.substantive_since_check > 0 {
                                dirty = true;
                            }
                        }
                    }

                    // 本轮自身产生的硬收口在评估完本轮后再落入 pending_boundary，供下一条实质需求使用；
                    // 关闭自动命名或自动更新命名期间不积压边界标记，避免重开开关时被旧历史误触发。
                    if enabled && refresh_enabled && turn_closed && !record.pending_boundary {
                        record.pending_boundary = true;
                        dirty = true;
                    }
                    if !record.first_turn_settled {
                        record.first_turn_settled = true;
                        dirty = true;
                    }
                    if record.turn_ended_at != now {
                        record.turn_ended_at = now;
                        record.updated_at = now;
                        dirty = true;
                    }
                }
            }
            if dirty {
                let _ = self.persist(&state);
            }
            trigger_schedule
        };
        if should_schedule {
            self.schedule(id.to_owned());
        }
    }

    /// 统一事件观察入口：
    /// - 响应 `remote/settingsChanged` 同步刷新开关缓存并触发复核；
    /// - 仅对 Codex 流式单帧协议（`turn/started` / `item/completed` / `turn/completed`）按 `(thread_id, turn_id)`
    ///   组装为强类型 `SettledTurn` / `on_standalone_compaction`；Claude 与 Antigravity 由各自后端直接调用权威回调。
    pub fn observe(self: &Arc<Self>, event: &Value) {
        let method = event["method"].as_str().unwrap_or("");
        if method == "remote/settingsChanged" && event["params"]["kind"] == "preferences" {
            let synced_flags = self.read_settings_flags_sync();
            let ids = {
                let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
                state.settings_flags = synced_flags;
                state.saved.records.keys().cloned().collect::<Vec<_>>()
            };
            if ids.is_empty() {
                self.refresh_settings_cache_async();
            } else {
                for id in ids {
                    self.schedule(id);
                }
            }
            return;
        }
        if !matches!(method, "turn/started" | "item/completed" | "turn/completed") {
            return;
        }
        let Some(id) = event["params"]["threadId"]
            .as_str()
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        // Claude 与 Antigravity 均在后端权威结算点显式调用 on_turn_settled / on_standalone_compaction，此处跳过避免双触发。
        if crate::claude::Claude::owns_id(id) || crate::antigravity::Antigravity::owns_id(id) {
            return;
        }
        match method {
            "turn/started" => {
                let Some(turn_id) = event["params"]["turn"]["id"]
                    .as_str()
                    .or_else(|| event["params"]["turnId"].as_str())
                    .filter(|s| !s.is_empty())
                else {
                    return;
                };
                let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(prev_tid) = state
                    .codex_active_turns
                    .insert(id.to_owned(), turn_id.to_owned())
                    && prev_tid != turn_id
                {
                    // 同一会话启动新轮时回收未收到 turn/completed 的残留旧轮缓冲，防止异常断链泄漏。
                    state.codex_turn_buffers.remove(&(id.to_owned(), prev_tid));
                }
                if state.codex_turn_buffers.len() >= 128
                    && let Some(oldest_key) = state
                        .codex_turn_buffers
                        .iter()
                        .min_by_key(|(_, b)| b.started_at_ms)
                        .map(|(k, _)| k.clone())
                {
                    state.codex_turn_buffers.remove(&oldest_key);
                }
                state
                    .codex_turn_buffers
                    .entry((id.to_owned(), turn_id.to_owned()))
                    .or_insert_with(|| CodexTurnBuffer {
                        started_at_ms: now_ms(),
                        ..Default::default()
                    });
            }
            "item/completed" => {
                let item = &event["params"]["item"];
                let turn_id = event["params"]["turnId"].as_str().filter(|s| !s.is_empty());
                if signals::item_is_completed_compaction(item) {
                    let compaction_id = item["id"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("{}:compaction", turn_id.unwrap_or("item")));
                    let is_active_turn = {
                        let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        let active = turn_id.is_some_and(|tid| {
                            state.codex_active_turns.get(id).map(String::as_str) == Some(tid)
                        });
                        if active && let Some(tid) = turn_id {
                            let buf = state
                                .codex_turn_buffers
                                .entry((id.to_owned(), tid.to_owned()))
                                .or_insert_with(|| CodexTurnBuffer {
                                    started_at_ms: now_ms(),
                                    ..Default::default()
                                });
                            buf.runtime_closed = true;
                            buf.compaction_id = Some(compaction_id.clone());
                        }
                        active
                    };
                    if !is_active_turn {
                        self.on_standalone_compaction(id, &compaction_id);
                    }
                    return;
                }
                let Some(tid) = turn_id else {
                    return;
                };
                let user_text = item_confirmed_user_text(item);
                let is_closure = signals::item_is_runtime_closure(item);
                let is_reply = signals::item_is_terminal_agent_reply(item);
                if user_text.is_none() && !is_closure && !is_reply {
                    return;
                }
                let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
                let buf = state
                    .codex_turn_buffers
                    .entry((id.to_owned(), tid.to_owned()))
                    .or_insert_with(|| CodexTurnBuffer {
                        started_at_ms: now_ms(),
                        ..Default::default()
                    });
                if let Some(text) = user_text {
                    if buf.started_at_ms == 0 {
                        buf.started_at_ms = now_ms();
                    }
                    push_bounded_input(&mut buf.user_messages, text);
                }
                if is_closure {
                    buf.runtime_closed = true;
                }
                if is_reply {
                    buf.has_terminal_reply = true;
                }
            }
            "turn/completed" => {
                let turn = &event["params"]["turn"];
                let turn_id = turn["id"]
                    .as_str()
                    .or_else(|| event["params"]["turnId"].as_str())
                    .filter(|s| !s.is_empty());
                let mut settled = SettledTurn::from_turn(turn, turn_id);
                let (buf, fallback_inputs) = {
                    let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(tid) = turn_id
                        && state.codex_active_turns.get(id).map(String::as_str) == Some(tid)
                    {
                        state.codex_active_turns.remove(id);
                    }
                    let buf = turn_id.and_then(|tid| {
                        state
                            .codex_turn_buffers
                            .remove(&(id.to_owned(), tid.to_owned()))
                    });
                    // 仅取出属于本 turn_id（或无 turn_id 兜底）的 fallback 输入，绝不触碰属于其他明确轮次的输入。
                    let mut taken = Vec::new();
                    if let Some(list) = state.codex_fallback_inputs.get_mut(id) {
                        let mut kept = Vec::new();
                        for entry in list.drain(..) {
                            let belongs = match (&entry.0, turn_id) {
                                (Some(entry_tid), Some(tid)) => entry_tid == tid,
                                (None, _) => true,
                                (Some(_), None) => false,
                            };
                            if belongs {
                                taken.push(entry);
                            } else {
                                kept.push(entry);
                            }
                        }
                        if kept.is_empty() {
                            state.codex_fallback_inputs.remove(id);
                        } else {
                            *list = kept;
                        }
                    }
                    (buf, taken)
                };
                if let Some(buf) = buf {
                    if settled.user_messages.is_empty() {
                        settled.user_messages = buf.user_messages;
                    } else {
                        for text in buf.user_messages {
                            if !settled.user_messages.contains(&text) {
                                push_bounded_input(&mut settled.user_messages, text);
                            }
                        }
                    }
                    settled.runtime_closed |= buf.runtime_closed;
                    if settled.compaction_id.is_none() {
                        settled.compaction_id = buf.compaction_id;
                    }
                    if buf.started_at_ms > 0 {
                        settled.started_at_ms = buf.started_at_ms;
                    }
                    if buf.has_terminal_reply {
                        settled.unsuccessful_empty = false;
                    }
                }
                if settled.user_messages.is_empty() && !fallback_inputs.is_empty() {
                    if let Some((_, _, first_at)) = fallback_inputs.first()
                        && *first_at > 0
                    {
                        settled.started_at_ms = *first_at;
                    }
                    settled.user_messages = fallback_inputs
                        .into_iter()
                        .map(|(_, text, _)| text)
                        .collect();
                }
                self.on_turn_settled(id, settled);
            }
            _ => {}
        }
    }

    pub fn accepted(self: &Arc<Self>, action: &str, payload: &Value, result: &Value, owner: &str) {
        if !matches!(action, "create" | "send") || result["ok"] != true {
            return;
        }
        let Some(id) = result["conversationId"]
            .as_str()
            .or_else(|| result["threadId"].as_str())
            .or_else(|| payload["threadId"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        else {
            return;
        };
        if crate::claude::Claude::is_subagent_id(&id)
            || crate::antigravity::Antigravity::is_subagent_id(&id)
        {
            return;
        }
        let input = accepted_input(action, payload, result);
        let turn_id = result["turnId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let owner = owner.to_owned();
        let received_at = now_ms();
        self.remember_owner(&id, &owner);
        let service = self.clone();
        crate::execution::spawn_inherited(async move {
            let Some(controller) = service.controller.get().and_then(Weak::upgrade) else {
                return;
            };
            let outcome = async {
                let settings = service.settings(&controller).await?;
                let side = controller.engines.codex().any_side(&id).await
                    || controller.engines.antigravity().is_side(&id);
                let spawn_worker = {
                    let mut state = service.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    let is_codex = !crate::claude::Claude::owns_id(&id)
                        && !crate::antigravity::Antigravity::owns_id(&id);
                    let mut codex_fallback_entry: Option<(Option<String>, String, u64)> = None;
                    let ready = {
                        let record = state.saved.records.entry(id.clone()).or_default();
                        record.owner = owner;
                        record.side = side;
                        if side {
                            clear_pending_naming_state(record, false, true);
                        }
                        // 入队只登记原授权；真正送达后的回执才产生计数，便于后台派发和重连共用。
                        if settings.enabled {
                            if let Some((_, identity, text)) = input {
                                let was_first = record.first_prompt.is_none();
                                let is_new = record.receive_at(identity, &text, received_at);
                                if is_new && record.generated_title.is_none() {
                                    if record.phase == "retry" && record.initial_sync_waiting {
                                        // 当前 retry_at 明确源自前置同步等待：立即清除退避唤醒复核，并保留既有正式 retry_count。
                                        record.phase = "queued".into();
                                        record.initial_sync_waiting = false;
                                        record.initial_sync_wait_count = 0;
                                        record.retry_at = None;
                                        record.error = None;
                                    } else if record.phase != "retry" {
                                        // 非正式错误退避（含首条 ""、在途 queued 或 6 次耗尽 idle 复活）允许清零前置等待计数；
                                        // 若处于 failed_for_revision 产生的正式错误退避（phase == "retry" && !initial_sync_waiting），
                                        // 既不打断 retry_at，也不误清零既有 initial_sync_wait_count。
                                        record.initial_sync_waiting = false;
                                        record.initial_sync_wait_count = 0;
                                    }
                                }
                                let already_settled = turn_id
                                    .as_deref()
                                    .is_some_and(|tid| record.last_observed_turn_id == tid);
                                if is_new && !side && !was_first && is_codex && !already_settled {
                                    let clipped: String =
                                        text.chars().take(super::FIRST_INPUT_CHARS).collect();
                                    codex_fallback_entry = Some((turn_id, clipped, received_at));
                                }
                            }
                        } else {
                            // 关闭自动命名时不写入输入，并清理残留待命名/边界状态，避免日后开开关批量误命名。
                            clear_pending_naming_state(record, true, false);
                        }
                        let sync_wait_exhausted = record.generated_title.is_none()
                            && !record.force
                            && record.phase == "idle"
                            && record.initial_sync_wait_count >= INITIAL_SYNC_WAIT_DELAYS.len();
                        let ready =
                            settings.enabled && due(record, &settings) && !sync_wait_exhausted;
                        if ready && matches!(record.phase.as_str(), "" | "idle") {
                            record.phase = "queued".into();
                        }
                        ready
                    };
                    if let Some((tid, clipped, at)) = codex_fallback_entry {
                        push_bounded_fallback(
                            state.codex_fallback_inputs.entry(id.clone()).or_default(),
                            tid,
                            clipped,
                            at,
                        );
                    }
                    service.persist(&state)?;
                    // 与写入 seen_inputs 在同一把锁内登记 pending 占位，消除接收落盘与后台调度之间的观测空窗。
                    if ready {
                        if let Some(again) = state.pending.get_mut(&id) {
                            *again = true;
                            false
                        } else {
                            state.pending.insert(id.clone(), false);
                            true
                        }
                    } else {
                        false
                    }
                };
                if spawn_worker {
                    service.spawn_scheduled_worker(id.clone());
                }
                Ok(())
            }
            .await;
            if let Err(error) = outcome {
                // 后台消息受理失败仅记录诊断日志并静默更新非手动记录，绝不干扰并发的显式重生成请求。
                service.failed_for_revision(&controller, &id, None, &error, false);
            }
        });
    }

    pub fn remember_owner(&self, id: &str, owner: &str) {
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let record = state.saved.records.entry(id.to_owned()).or_default();
            if record.owner != owner {
                record.owner = owner.to_owned();
                if let Err(error) = self.persist(&state) {
                    self.log_failure(id, &error);
                }
            }
        }
    }

    pub fn accepted_existing(self: &Arc<Self>, id: &str, payload: &Value, result: &Value) {
        let owner = self
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .saved
            .records
            .get(id)
            .map(|r| r.owner.clone())
            .filter(|s| !s.is_empty());
        if let Some(owner) = owner {
            self.accepted("send", payload, result, &owner);
        }
    }

    /// 同步从本地 SharedSettings 读取最新开关状态：
    /// - 已有共享设置文档时返回准确 `(enabled, refreshEnabled)`；
    /// - 尚无共享设置文档时，已挂载 controller 的真实实例返回默认 `(false, true)`（保守不触发），
    ///   未挂载 controller 的纯单元测试返回 `None`。
    fn read_settings_flags_sync(&self) -> Option<(bool, bool)> {
        match self.storage.read(crate::storage::Domain::SharedSettings) {
            Ok(Some(doc)) => {
                let naming = &doc["values"]["conversationNaming"];
                let enabled = naming["enabled"].as_bool().unwrap_or(false);
                let refresh_enabled = naming["refreshEnabled"].as_bool().unwrap_or(true);
                Some((enabled, refresh_enabled))
            }
            Ok(None) => self.controller.get().is_some().then_some((false, true)),
            Err(_) => self.controller.get().is_some().then_some((false, false)),
        }
    }

    pub(super) fn sync_settings_flags_from_storage(&self) {
        let synced = self.read_settings_flags_sync();
        self.runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .settings_flags = synced;
    }

    fn effective_flags_locked(&self, state: &mut super::Runtime) -> (bool, bool) {
        if let Some(flags) = state.settings_flags {
            return flags;
        }
        if let Some(synced) = self.read_settings_flags_sync() {
            state.settings_flags = Some(synced);
            return synced;
        }
        (true, true)
    }

    async fn settings(&self, controller: &HarnessController) -> anyhow::Result<Settings> {
        let snapshot = controller.engines.shared_settings().snapshot().await?;
        let settings = super::validate(&snapshot["settings"]["conversationNaming"], false)?;
        self.runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .settings_flags = Some((settings.enabled, settings.refresh_enabled));
        Ok(settings)
    }

    fn refresh_settings_cache_async(self: &Arc<Self>) {
        if self.controller.get().is_none() || tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let service = self.clone();
        crate::execution::spawn_inherited(async move {
            let Some(controller) = service.controller.get().and_then(Weak::upgrade) else {
                return;
            };
            let _ = service.settings(&controller).await;
        });
    }

    pub(super) fn start_recovery(self: &Arc<Self>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        self.refresh_settings_cache_async();
        let weak = Arc::downgrade(self);
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let Some(service) = weak.upgrade() else {
                    return;
                };
                let Some(controller) = service.controller.get().and_then(Weak::upgrade) else {
                    return;
                };
                if !service
                    .settings(&controller)
                    .await
                    .is_ok_and(|settings| settings.enabled)
                {
                    continue;
                }
                let ids = {
                    let state = service.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    state
                        .saved
                        .records
                        .iter()
                        .filter(|(_, r)| !r.manual && r.title_source != "external" || r.force)
                        .filter(|(_, r)| {
                            matches!(r.phase.as_str(), "queued" | "retry")
                                && r.retry_at.is_none_or(|at| at <= now_ms())
                                || r.phase == "unknown"
                                    && r.attempt.as_ref().is_some_and(|a| a.generated.is_some())
                        })
                        .map(|(id, _)| id.clone())
                        .collect::<Vec<_>>()
                };
                for id in ids {
                    service.schedule(id);
                }
            }
        });
    }

    fn schedule(self: &Arc<Self>, id: String) {
        if self.controller.get().is_none() || tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(again) = state.pending.get_mut(&id) {
                *again = true;
                return;
            }
            state.pending.insert(id.clone(), false);
        }
        self.spawn_scheduled_worker(id);
    }

    fn spawn_scheduled_worker(self: &Arc<Self>, id: String) {
        let service = self.clone();
        crate::execution::spawn_inherited(async move {
            loop {
                if let Some(controller) = service.controller.get().and_then(Weak::upgrade) {
                    let mut revision = None;
                    if let Err(error) = service.run(&controller, &id, &mut revision).await {
                        service.failed_for_revision(&controller, &id, revision, &error, true);
                    }
                }
                let mut state = service.runtime.lock().unwrap_or_else(|e| e.into_inner());
                if !state.pending.get_mut(&id).is_some_and(std::mem::take) {
                    state.pending.remove(&id);
                    break;
                }
            }
        });
    }

    async fn context(
        &self,
        controller: &HarnessController,
        id: &str,
        initial: bool,
        sync: bool,
    ) -> anyhow::Result<Value> {
        let mut ctx = if crate::claude::Claude::owns_id(id) {
            controller
                .engines
                .claude()
                .naming_context(id, initial, sync)
                .await?
        } else if crate::antigravity::Antigravity::owns_id(id) {
            controller
                .engines
                .antigravity()
                .naming_context(id, initial)
                .await?
        } else {
            controller
                .engines
                .codex()
                .naming_context(id, initial)
                .await?
        };
        // OPT-011 统一命名净化出口：三引擎原始首条携带长引用（>= 2,000 字）时会被截断丢失纯提问；
        // 在此处统一经 `QuoteStore` 按未截断原文 SHA-256 精确匹配并覆写为「纯提问置前 + 引用出处摘要」，
        // 覆盖首次命名与单轮未初始化重生成，且绝不误伤普通以 `>` 开头的 Markdown 消息。
        let raw_first = ctx
            .as_object_mut()
            .and_then(|obj| obj.remove("firstUserMessageRaw"))
            .and_then(|v| v.as_str().map(str::to_owned));
        if let Some(raw) = raw_first {
            let quote_refs = controller.engines.quote_refs().clone();
            let tid = id.to_owned();
            let raw_for_check = raw.clone();
            if let Ok(Some(sanitized)) = tokio::task::spawn_blocking(move || {
                quote_refs.naming_prompt_for_message(&tid, &raw, FIRST_INPUT_CHARS)
            })
            .await
            {
                if initial {
                    ctx["firstUserMessage"] = json!(sanitized);
                } else if let Some(turns) = ctx["messages"].as_array_mut()
                    && turns.len() == 1
                    && let Some(users) = turns[0]["users"].as_array_mut()
                    && users
                        .first()
                        .and_then(Value::as_str)
                        .is_some_and(|u| !u.is_empty() && raw_for_check.starts_with(u))
                {
                    users[0] = json!(sanitized);
                }
            }
        }
        #[cfg(test)]
        {
            let barrier = {
                let mut slot = self.test_context_barrier.lock().unwrap();
                if slot.as_ref().is_some_and(|b| b.thread_id == id) {
                    slot.take()
                } else {
                    None
                }
            };
            if let Some(barrier) = barrier {
                barrier.entered.notify_one();
                barrier.release.notified().await;
            }
        }
        Ok(ctx)
    }

    async fn run(
        self: &Arc<Self>,
        controller: &Arc<HarnessController>,
        id: &str,
        captured_revision: &mut Option<u64>,
    ) -> anyhow::Result<()> {
        let run_started = std::time::Instant::now();
        *captured_revision = self
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .saved
            .records
            .get(id)
            .map(|r| r.revision);
        let settings = self.settings(controller).await?;
        let config = configuration(&settings);
        let record = {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let Some(record) = state.saved.records.get_mut(id) else {
                return Ok(());
            };
            *captured_revision = Some(record.revision);
            // 关闭自动命名后需同步清零未消耗的手动失败提醒与待刷新状态，避免同配置重开时误触发或雪崩。
            if !settings.enabled {
                let mut changed = false;
                if record.notify_manual_failure {
                    record.notify_manual_failure = false;
                    changed = true;
                }
                if record.pending_refresh
                    || record.pending_boundary
                    || record.substantive_since_check > 0
                    || record.defer_initial_to_turn_end
                    || matches!(record.phase.as_str(), "queued" | "retry")
                {
                    clear_pending_naming_state(record, true, false);
                    changed = true;
                }
                if changed {
                    let _ = self.persist(&state);
                }
                return Ok(());
            }
            if !due(record, &settings) {
                // 任何 !due 场景（关闭自动更新、升级存量存档残留、侧边会话等）一律将 queued/retry 收敛为 idle，
                // 彻底消除 start_recovery 每 5 秒空转；关闭 refresh_enabled 时一并清理刷新与收口边界。
                let mut changed = false;
                if !settings.refresh_enabled
                    && record.generated_title.is_some()
                    && !record.force
                    && (record.pending_refresh
                        || record.pending_boundary
                        || record.substantive_since_check > 0)
                {
                    record.pending_refresh = false;
                    record.pending_refresh_reason.clear();
                    record.pending_anchor_candidate = None;
                    record.pending_boundary = false;
                    record.substantive_since_check = 0;
                    changed = true;
                }
                if matches!(record.phase.as_str(), "queued" | "retry") {
                    record.phase = "idle".into();
                    record.retry_count = 0;
                    record.initial_sync_wait_count = 0;
                    record.initial_sync_waiting = false;
                    record.retry_at = None;
                    record.error = None;
                    changed = true;
                }
                if changed {
                    let _ = self.persist(&state);
                }
                return Ok(());
            }
            if record.phase == "unresolved"
                || record.phase == "unknown"
                    && record
                        .attempt
                        .as_ref()
                        .is_none_or(|a| a.generated.is_none())
            {
                return Ok(());
            }
            // 已超限静默收敛的空壳/无首条文字会话不因命名设置字段变更死灰复燃重跑 6 轮无效轮询；
            // 仅在后续真正收到新消息、带文字回合终态结算或用户显式手动触发 request() 时重新激活。
            let sync_wait_exhausted = record.generated_title.is_none()
                && !record.force
                && record.phase == "idle"
                && record.initial_sync_wait_count >= INITIAL_SYNC_WAIT_DELAYS.len();
            if sync_wait_exhausted {
                return Ok(());
            }
            if record.configuration != config && record.phase != "unknown" {
                record.configuration = config.clone();
                record.retry_count = 0;
                record.initial_sync_wait_count = 0;
                record.initial_sync_waiting = false;
                record.retry_at = None;
                record.notify_manual_failure = false;
                record.phase = "queued".into();
                record.error = None;
            }
            if record.phase == "failed" || record.retry_at.is_some_and(|at| at > now_ms()) {
                return Ok(());
            }
            // 同配置关闭再重开自动命名（record.configuration == config）等合法唤醒场景，
            // 需先将 "" / "idle" 规范化为 "queued" 再释放锁读取上下文，避免被 defer_initial_sync_wait 的 "idle" 守卫误拦。
            if matches!(record.phase.as_str(), "" | "idle") {
                record.phase = "queued".into();
            }
            let result = record.clone();
            self.persist(&state)?;
            result
        };
        let device = controller
            .resolve_device(&record.owner, None)
            .await
            .context("命名所属设备授权已失效")?;
        let authorization = controller.authorization(device, Some("rename"));
        authorization.check().await?;
        let initial = record.generated_title.is_none() && !record.force;
        // unknown 核对只检查本地预期标题，不触发外部 WSL 同步，避免临时 WSL 异常将 unknown 永久降级为 unresolved。
        let context = self
            .context(controller, id, initial, record.phase != "unknown")
            .await?;
        let current_name = context["expectedName"].as_str().unwrap_or("");
        if record.phase == "unknown" {
            if let Some(attempt) = record.attempt.as_ref()
                && attempt.generated.as_deref() == Some(current_name)
                && record.configuration == config
            {
                let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
                let _rename = lock.lock().await;
                let _configuration = self.configuration.read().await;
                if self.settings(controller).await? == settings {
                    authorization.check().await?;
                    self.complete(controller, id, attempt, current_name)?;
                }
            }
            // 只读核对一次仍无法确认时等待用户处理，避免永久轮询已删除会话或反复弹同一错误。
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(current) = state
                .saved
                .records
                .get_mut(id)
                .filter(|r| r.revision == record.revision && r.phase == "unknown")
            {
                current.phase = "unresolved".into();
                current.notify_manual_failure = false;
                self.persist(&state)?;
            }
            return Ok(());
        }
        let title = context["title"].as_str().unwrap_or("");
        if initial && context["eligible"] != true && context["titleSource"] == "unknown" {
            return self.defer_initial_sync_wait(
                id,
                InitialSyncSnapshot {
                    revision: record.revision,
                    retry_count: record.retry_count,
                    messages: record.messages,
                    turn_ended_at: record.turn_ended_at,
                    first_turn_settled: record.first_turn_settled,
                    last_observed_turn_id: record.last_observed_turn_id.clone(),
                    was_waiting: record.initial_sync_waiting,
                },
            );
        }
        if !record.force
            && (record
                .generated_title
                .as_deref()
                .is_some_and(|old| old != title)
                || initial && context["eligible"] != true)
        {
            // 不符合默认名条件只能证明来源不明，不能伪造用户手动改名；显式恢复自动命名后才能覆盖。
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(current) = state
                .saved
                .records
                .get_mut(id)
                .filter(|r| r.revision == record.revision)
            {
                current.title_source = "external".into();
                current.phase = "protected".into();
                current.initial_sync_wait_count = 0;
                current.initial_sync_waiting = false;
                current.retry_at = None;
                current.notify_manual_failure = false;
                self.persist(&state)?;
            }
            return Ok(());
        }
        let mut effective_mode = if initial { "initial" } else { "refresh" };
        let mut trigger_reason = if record.force {
            "force".to_owned()
        } else if initial {
            if record.turn_ended_at > 0 {
                "initial_turn_end".to_owned()
            } else {
                "initial".to_owned()
            }
        } else if !record.pending_refresh_reason.is_empty() {
            record.pending_refresh_reason.clone()
        } else {
            "refresh".to_owned()
        };
        let mut anchor_candidate = record.pending_anchor_candidate.clone();
        let mut assistant_summary: Option<String> = None;
        let mut new_turns_count: Option<usize> = None;
        let mut initial_user_chars: Option<usize> = None;
        let mut initial_assistant_chars: usize = 0;
        let mut compact_user_chars: Option<usize> = None;
        let mut compact_assistant_chars: Option<usize> = None;
        let input = if initial {
            // 首条过短/纯数字/配图延迟至首轮 turn/completed 时，附带首轮终态助手摘要帮助识别真实主题。
            let summary_src = (record.turn_ended_at > 0)
                .then(|| context["firstAssistantSummary"].as_str())
                .flatten();
            let Some(built) = build_initial_naming_input(
                context["firstUserMessage"].as_str(),
                record.first_prompt.as_deref(),
                summary_src,
                settings.max_title_chars,
            ) else {
                return Ok(());
            };
            initial_user_chars = Some(built.user_chars);
            anchor_candidate = Some(built.anchor_candidate);
            initial_assistant_chars = built.assistant_chars;
            assistant_summary = built.assistant_summary;
            built.payload
        } else {
            let turns = context["messages"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            anyhow::ensure!(
                turns.iter().any(|turn| {
                    turn["users"]
                        .as_array()
                        .is_some_and(|users| !users.is_empty())
                }),
                "当前会话没有可用于命名的用户文字"
            );
            // 尚未生成过正式标题且仍为默认/预览名时，不能把截断预览或占位名当作已确认的 currentTitle 锚定模型：
            // 单轮场景直接走 initial 重新生成；多轮显式重生成则置空 currentTitle 并传入全量采样轮次。
            let uninitialized_title =
                record.generated_title.is_none() && context["eligible"] == true;
            if uninitialized_title && turns.len() == 1 {
                let Some(built) = build_initial_naming_input(
                    turns[0]["users"][0].as_str(),
                    record.first_prompt.as_deref(),
                    turns[0]["assistantSummary"].as_str(),
                    settings.max_title_chars,
                ) else {
                    return Ok(());
                };
                effective_mode = "initial";
                if !record.force {
                    trigger_reason = "initial".to_owned();
                }
                initial_user_chars = Some(built.user_chars);
                anchor_candidate = Some(built.anchor_candidate);
                initial_assistant_chars = built.assistant_chars;
                assistant_summary = built.assistant_summary;
                built.payload
            } else if record.force {
                // 用户显式触发“重新生成标题 / 恢复自动命名”时，传入全部近期有效轮次并附带 forceRegenerate 标记。
                new_turns_count = Some(turns.len());
                let current_title_for_model = if uninitialized_title { "" } else { title };
                anchor_candidate = latest_anchor_candidate(&turns);
                json!({
                    "mode": "refresh",
                    "forceRegenerate": true,
                    "maxTitleChars": settings.max_title_chars,
                    "currentTitle": current_title_for_model,
                    "activeTaskAnchor": record.active_task_anchor.as_deref().unwrap_or(""),
                    "taskClosedSinceAnchor": record.pending_boundary,
                    "recentTurns": turns,
                })
            } else {
                // 方案 A：使用紧凑最近 4 轮（总预算 ≤6,000 字符）+ 主任务锚点 + 任务收口状态，
                // 避免 8 轮冗余上下文拉高单次 Token 消耗并把原主任务挤出视野。
                let (recent_turns, u_chars, a_chars) = compact_refresh_turns(turns);
                new_turns_count = Some(recent_turns.len());
                compact_user_chars = Some(u_chars);
                compact_assistant_chars = Some(a_chars);
                if anchor_candidate.is_none() {
                    anchor_candidate = latest_anchor_candidate(&recent_turns);
                }
                let active_anchor = record
                    .active_task_anchor
                    .clone()
                    .or_else(|| record.first_prompt.as_deref().map(clip_anchor))
                    .unwrap_or_default();
                let task_closed = trigger_reason == "closure_boundary";
                json!({
                    "mode": "refresh",
                    "maxTitleChars": settings.max_title_chars,
                    "currentTitle": title,
                    "activeTaskAnchor": active_anchor,
                    "taskClosedSinceAnchor": task_closed,
                    "triggerReason": trigger_reason,
                    "recentTurns": recent_turns,
                })
            }
        };
        let mut attempt = Attempt {
            revision: record.revision,
            messages: record.messages,
            chars: record.chars,
            expected_name: current_name.to_owned(),
            generated: None,
            trigger_reason: trigger_reason.clone(),
            anchor_candidate,
            assistant_summary,
            refresh_seq: record.refresh_seq,
            is_force: record.force,
        };
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let Some(current) = state
                .saved
                .records
                .get_mut(id)
                .filter(|r| r.revision == record.revision)
            else {
                return Ok(());
            };
            current.phase = "generating".into();
            current.initial_sync_wait_count = 0;
            current.initial_sync_waiting = false;
            current.retry_at = None;
            current.attempt = Some(attempt.clone());
            current.attempted = true;
            self.persist(&state)?;
        }
        // 仅在真正发起模型推理期间占用全局并发槽位，避免上下文读取或 WSL I/O 长期占坑拖慢其他实例命名。
        let generate_started = std::time::Instant::now();
        let outcome = {
            let _slot = self.slots.acquire().await?;
            match self
                .generate(controller, &settings, &input, &authorization)
                .await
            {
                Ok(text) => checked_outcome(&text, settings.max_title_chars),
                Err(error) => Err(error),
            }
        };
        let generate_ms = generate_started.elapsed().as_millis() as u64;
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let _rename = lock.lock().await;
        let _configuration = self.configuration.read().await;
        let current_settings = self.settings(controller).await?;
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if state
                .saved
                .records
                .get(id)
                .is_none_or(|r| r.revision != record.revision)
            {
                return Ok(());
            }
            if current_settings != settings {
                if let Some(current) = state.saved.records.get_mut(id) {
                    current.phase = "queued".into();
                    current.notify_manual_failure = false;
                    current.attempt = None;
                }
                self.persist(&state)?;
                return Ok(());
            }
        }
        let outcome = outcome?;
        // 显式二分类门控：非强制重生成且模型判定 decision="keep" 时，强制保留原名，避免措辞微调引发无意义改名。
        let forced_keep = !record.force
            && effective_mode == "refresh"
            && outcome.decision.as_deref() == Some("keep")
            && !current_name.is_empty();
        let generated = if forced_keep {
            current_name.to_owned()
        } else {
            outcome.title
        };
        let effective_decision = if current_name == generated {
            "keep"
        } else {
            "switch"
        };
        authorization.check().await?;
        attempt.generated = Some(generated.clone());
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let current = state.saved.records.get_mut(id).context("命名记录已失效")?;
            current.phase = "applying".into();
            current.attempt = Some(attempt.clone());
            self.persist(&state)?;
        }
        if current_name != generated {
            controller
                .call_backend(
                    "rename",
                    json!({
                        "threadId":id,"title":generated,"expectedName":current_name
                    }),
                    &authorization,
                )
                .await
                .map_err(unknown)?;
        }
        self.complete(controller, id, &attempt, &generated)?;
        // 释放锁后再执行同步诊断日志写盘，避免持锁阻塞写操作。
        drop((_configuration, _rename));
        let stats = &context["contextStats"];
        let log_payload = if effective_mode == "initial" {
            json!({
                "threadId": id,
                "mode": "initial",
                "triggerReason": trigger_reason,
                "decision": effective_decision,
                "force": record.force,
                "previousTitle": current_name,
                "newTitle": generated,
                "userChars": initial_user_chars.unwrap_or(0),
                "assistantChars": initial_assistant_chars,
                "truncated": false,
                "changed": current_name != generated,
                "generateMs": generate_ms,
                "elapsedMs": run_started.elapsed().as_millis() as u64,
            })
        } else {
            json!({
                "threadId": id,
                "mode": "refresh",
                "triggerReason": trigger_reason,
                "decision": effective_decision,
                "force": record.force,
                "previousTitle": current_name,
                "newTitle": generated,
                "turnsPassed": stats["turnsPassed"],
                "validTurns": stats["validTurns"],
                "turnsIncluded": new_turns_count.unwrap_or(0),
                "newTurns": new_turns_count,
                "truncated": stats["truncated"],
                "userChars": compact_user_chars.map(Value::from).unwrap_or_else(|| stats["userChars"].clone()),
                "assistantChars": compact_assistant_chars.map(Value::from).unwrap_or_else(|| stats["assistantChars"].clone()),
                "changed": current_name != generated,
                "generateMs": generate_ms,
                "elapsedMs": run_started.elapsed().as_millis() as u64,
            })
        };
        let _ = self
            .diagnostic_logger
            .append("remote_access.conversation_naming.completed", log_payload);
        Ok(())
    }

    fn complete(
        &self,
        controller: &HarnessController,
        id: &str,
        attempt: &Attempt,
        title: &str,
    ) -> anyhow::Result<()> {
        let status = json!({"state":"completed","threadId":id,"title":title,"updatedAt":now_ms()});
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let Some(record) = state
                .saved
                .records
                .get_mut(id)
                .filter(|r| r.revision == attempt.revision)
            else {
                return Ok(());
            };
            let was_uninitialized = record.generated_title.is_none();
            let switched = was_uninitialized || title != attempt.expected_name;
            record.generated_title = Some(title.to_owned());
            record.title_source = if record.manual { "manual" } else { "auto" }.into();
            // 仅在首次命名或标题确实发生切换时更新主任务锚点；保持原名（含 force 重生成仍保持原名）时不破坏原锚点。
            if switched {
                let candidate = attempt.anchor_candidate.as_deref();
                let next_anchor = if was_uninitialized
                    && candidate.is_some_and(signals::is_weak_initial_prompt)
                {
                    // 弱首条（如“修复这个问题”+截图）的锚点采用最终标题 + 首轮助手摘要，避免保留无信息量原句。
                    let combined = match attempt.assistant_summary.as_deref() {
                        Some(summary) if !summary.is_empty() => format!("{title}：{summary}"),
                        _ => title.to_owned(),
                    };
                    Some(clip_anchor(&combined))
                } else {
                    candidate
                        .map(str::to_owned)
                        .or_else(|| Some(clip_anchor(title)))
                };
                if let Some(anchor) = next_anchor {
                    let mut tickets = signals::extract_ticket_ids(&anchor);
                    tickets.extend(signals::extract_ticket_ids(title));
                    if let Some(summary) = attempt.assistant_summary.as_deref() {
                        tickets.extend(signals::extract_ticket_ids(summary));
                    }
                    record.anchor_tickets = tickets;
                    record.active_task_anchor = Some(anchor);
                }
            } else {
                // 保持原名时将本轮提到的同任务工单与标题工单并入已见集合，防止后续提及同工单重复触发。
                if let Some(candidate) = attempt.anchor_candidate.as_deref() {
                    record
                        .anchor_tickets
                        .extend(signals::extract_ticket_ids(candidate));
                }
                record
                    .anchor_tickets
                    .extend(signals::extract_ticket_ids(title));
            }
            // 用户要求成功检查才推进进度，检查期间新增的消息不能一起清零；保持原名也算一次成功检查。
            record.checked_messages = attempt.messages;
            record.checked_chars = attempt.chars;
            record.phase = "idle".into();
            record.attempt = None;
            record.force = false;
            record.defer_initial_to_turn_end = false;
            // 仅按 refresh_seq 判定是否在途产生了新一轮待刷新事件，避免推理期间收到“继续”等普通消息阻断清零。
            if record.refresh_seq == attempt.refresh_seq {
                record.pending_refresh = false;
                record.pending_refresh_reason.clear();
                record.pending_anchor_candidate = None;
            }
            record.notify_manual_failure = false;
            record.retry_count = 0;
            record.initial_sync_wait_count = 0;
            record.initial_sync_waiting = false;
            record.retry_at = None;
            record.error = None;
            state.saved.status = status.clone();
            self.persist(&state)?;
        }
        controller.publish_event(json!({"method":"remote/conversationNaming","params":status}));
        Ok(())
    }

    /// OPT-050：后台首次自动命名遇到首条文字尚未同步落盘时，走独立有界短退避等待：
    /// 不调用 `log_failure`、不改写全局 `saved.status`、不扣减正式 LLM 生成的 `retry_count`；
    /// 若异步读取 `context()` 期间已并发收到新消息、回合终态落盘或外部唤醒排队，严禁覆写 `retry_at`
    /// 或推进 `initial_sync_wait_count`，立即保持 `queued` 并触发零延迟重查最新上下文；
    /// 超过 `INITIAL_SYNC_WAIT_DELAYS` 上限仍无首条文字的空壳会话静默收敛为 `idle` 停止轮询。
    fn defer_initial_sync_wait(
        self: &Arc<Self>,
        id: &str,
        snapshot: InitialSyncSnapshot,
    ) -> anyhow::Result<()> {
        let needs_external_schedule = {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            // 仅当记录仍处于同版本、未生成标题、未发生并发正式失败（retry_count 未变）且未转入终态/停用/生成态时
            // 才允许推进前置同步等待，避免滞后返回的陈旧空上下文覆写并发 failed_for_revision 退避或复活终态。
            let Some(previous) = state
                .saved
                .records
                .get(id)
                .filter(|r| {
                    r.revision == snapshot.revision
                        && !r.force
                        && !r.manual
                        && r.title_source != "external"
                        && r.generated_title.is_none()
                        && r.retry_count == snapshot.retry_count
                        && !matches!(
                            r.phase.as_str(),
                            "idle"
                                | "failed"
                                | "unknown"
                                | "unresolved"
                                | "generating"
                                | "applying"
                        )
                })
                .cloned()
            else {
                return Ok(());
            };
            let concurrent_activity = previous.messages != snapshot.messages
                || previous.turn_ended_at != snapshot.turn_ended_at
                || previous.first_turn_settled != snapshot.first_turn_settled
                || previous.last_observed_turn_id != snapshot.last_observed_turn_id
                || (previous.phase == "queued"
                    && !previous.initial_sync_waiting
                    && snapshot.was_waiting);
            if concurrent_activity {
                if let Some(current) = state.saved.records.get_mut(id) {
                    current.attempt = None;
                    current.notify_manual_failure = false;
                    current.error = None;
                    current.phase = "queued".into();
                    current.initial_sync_waiting = false;
                    current.retry_at = None;
                }
                if let Err(error) = self.persist(&state) {
                    state.saved.records.insert(id.to_owned(), previous);
                    return Err(error);
                }
                if let Some(again) = state.pending.get_mut(id) {
                    *again = true;
                    false
                } else {
                    true
                }
            } else {
                if let Some(current) = state.saved.records.get_mut(id) {
                    current.attempt = None;
                    current.notify_manual_failure = false;
                    current.error = None;
                    if let Some(delay) =
                        INITIAL_SYNC_WAIT_DELAYS.get(current.initial_sync_wait_count)
                    {
                        current.initial_sync_wait_count += 1;
                        current.initial_sync_waiting = true;
                        current.phase = "retry".into();
                        current.retry_at = Some(now_ms() + delay);
                    } else {
                        current.initial_sync_waiting = false;
                        current.phase = "idle".into();
                        current.retry_at = None;
                    }
                }
                if let Err(error) = self.persist(&state) {
                    state.saved.records.insert(id.to_owned(), previous);
                    return Err(error);
                }
                false
            }
        };
        if needs_external_schedule {
            self.schedule(id.to_owned());
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn failed(&self, controller: &HarnessController, id: &str, error: &anyhow::Error) {
        self.failed_for_revision(controller, id, None, error, true);
    }

    pub(super) fn failed_for_revision(
        &self,
        controller: &HarnessController,
        id: &str,
        expected_revision: Option<u64>,
        error: &anyhow::Error,
        allow_manual_notify: bool,
    ) {
        self.log_failure(id, error);
        let mut unknown = error.downcast_ref::<UnknownOutcome>().is_some();
        let mut manual_trigger = false;
        let mut status = json!({"state":if unknown {"unknown"} else {"failed"},"threadId":id,
            "manual":false,"message":format!("自动命名未完成：{error}"),"updatedAt":now_ms()});
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(record) = state.saved.records.get_mut(id) {
                // 旧后台任务在异步前置阶段被新 request() 抢占时（revision 已递增）必须放弃落盘，
                // 避免吞掉新请求的 notify_manual_failure 或写入 retry_at 阻塞显式重生成。
                if expected_revision.is_some_and(|rev| record.revision != rev) {
                    return;
                }
                if !allow_manual_notify && (record.force || record.notify_manual_failure) {
                    return;
                }
                if !record.force && (record.manual || record.title_source == "external") {
                    return;
                }
                // 只读核对自身失败不能把既有未知写回降级成可重试的生成请求。
                let reconciling = matches!(record.phase.as_str(), "unknown" | "unresolved");
                unknown |= reconciling || record.phase == "applying";
                manual_trigger = allow_manual_notify
                    && record.force
                    && !reconciling
                    && std::mem::take(&mut record.notify_manual_failure);
                status["state"] = json!(if unknown { "unknown" } else { "failed" });
                status["manual"] = json!(manual_trigger);
                if manual_trigger {
                    status["message"] = json!(format!("重新生成标题未完成：{error}"));
                }
                record.error = Some(error.to_string());
                record.initial_sync_waiting = false;
                if unknown {
                    record.phase = if reconciling { "unresolved" } else { "unknown" }.into();
                    record.retry_at = None;
                } else {
                    record.attempt = None;
                    record.retry_at = RETRY_DELAYS
                        .get(record.retry_count)
                        .map(|delay| now_ms() + delay);
                    record.retry_count += 1;
                    record.phase = if record.retry_at.is_some() {
                        "retry"
                    } else {
                        "failed"
                    }
                    .into();
                    status["retryAt"] = json!(record.retry_at);
                }
                status["canRetry"] = json!(!record.manual || record.force);
            }
            state.saved.status = status.clone();
            let _ = self.persist(&state);
        }
        // 用户要求自动命名应静默更新，后台自动命名出错或待核对时不再向用户弹出提醒；
        // 仅在用户于重命名弹窗主动触发“重新生成标题 / 恢复自动命名”首次立即失败时广播前端提示。
        if manual_trigger {
            controller.publish_event(json!({"method":"remote/conversationNaming","params":status}));
        }
    }

    pub async fn request(
        self: &Arc<Self>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("缺少会话 ID")?;
        let mode = payload["mode"].as_str().unwrap_or("");
        anyhow::ensure!(
            matches!(mode, "retry" | "regenerate" | "resume"),
            "命名操作无效"
        );
        let controller = &authorization.controller;
        let settings = self.settings(controller).await?;
        anyhow::ensure!(settings.enabled, "请先开启自动命名并选择命名模型");
        anyhow::ensure!(
            !crate::claude::Claude::is_subagent_id(id)
                && !crate::antigravity::Antigravity::is_subagent_id(id),
            "子智能体会话不参与自动命名"
        );
        authorization.check().await?;
        // 仅校验会话存在与可访问，不在此同步等外部 WSL 历史；真正后台执行 run() 时再按需同步。
        self.context(controller, id, false, false).await?;
        let side = controller.engines.codex().any_side(id).await
            || controller.engines.antigravity().is_side(id);
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let _rename = lock.lock().await;
        let permit = authorization.prepare_dispatch().await?;
        permit.commit(|| {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            self.change_record(&mut state, id, |record| {
                anyhow::ensure!(
                    !matches!(record.phase.as_str(), "generating" | "applying"),
                    "当前命名仍在进行，请稍后重试"
                );
                if mode == "resume" {
                    record.manual = false;
                    record.title_source = "auto".into();
                }
                record.owner = authorization.device.id.clone();
                record.side = side;
                record.revision = record
                    .revision
                    .checked_add(1)
                    .context("命名修订号已达上限")?;
                record.force = true;
                record.notify_manual_failure = true;
                record.pending_refresh = false;
                record.pending_refresh_reason.clear();
                record.pending_anchor_candidate = None;
                record.defer_initial_to_turn_end = false;
                record.phase = "queued".into();
                record.attempt = None;
                record.retry_count = 0;
                record.initial_sync_wait_count = 0;
                record.initial_sync_waiting = false;
                record.retry_at = None;
                record.error = None;
                record.configuration = configuration(&settings);
                Ok(())
            })
        })?;
        self.schedule(id.to_owned());
        Ok(json!({"ok":true,"threadId":id,"state":"queued"}))
    }
}

struct InitialNamingInput {
    payload: Value,
    user_chars: usize,
    anchor_candidate: String,
    assistant_summary: Option<String>,
    assistant_chars: usize,
}

/// 构造首次命名（`mode = "initial"`）请求载荷与锚点/字数统计；
/// 供常规首次命名分支与单轮未初始化重生成分支共用，调用方各自传入首条用户消息来源及门控后的助手摘要。
fn build_initial_naming_input(
    raw_user: Option<&str>,
    fallback_prompt: Option<&str>,
    assistant_summary: Option<&str>,
    max_title_chars: usize,
) -> Option<InitialNamingInput> {
    let first = raw_user
        .and_then(ordinary_text)
        .or_else(|| fallback_prompt.and_then(ordinary_text))?;
    let user_chars = first.chars().count();
    let anchor_candidate = clip_anchor(first);
    let mut payload = json!({
        "mode": "initial",
        "maxTitleChars": max_title_chars,
        "firstUserMessage": first,
    });
    let assistant_summary = assistant_summary
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let assistant_chars = if let Some(summary) = assistant_summary.as_deref() {
        payload["firstAssistantSummary"] = json!(summary);
        summary.chars().count()
    } else {
        0
    };
    Some(InitialNamingInput {
        payload,
        user_chars,
        anchor_candidate,
        assistant_summary,
        assistant_chars,
    })
}

/// 清理记录中残留的待命名/待刷新边界状态，并按条件将 `queued`/`retry` 收敛为 `idle`。
/// - `clear_substantive`：是否清零 `substantive_since_check`；
/// - `idle_only_when_titled`：为 `true` 时仅在已生成标题时收敛 `queued`/`retry`（侧边会话保留首轮命名队列）。
fn clear_pending_naming_state(
    record: &mut Record,
    clear_substantive: bool,
    idle_only_when_titled: bool,
) {
    record.defer_initial_to_turn_end = false;
    record.pending_boundary = false;
    if clear_substantive {
        record.substantive_since_check = 0;
    }
    record.pending_refresh = false;
    record.pending_refresh_reason.clear();
    record.pending_anchor_candidate = None;
    if (!idle_only_when_titled || record.generated_title.is_some())
        && matches!(record.phase.as_str(), "queued" | "retry")
    {
        record.phase = "idle".into();
        record.retry_count = 0;
        record.initial_sync_wait_count = 0;
        record.initial_sync_waiting = false;
        record.retry_at = None;
        record.error = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_pending_naming_state_respects_flags() {
        let cases = [
            // (clear_substantive, idle_only_when_titled, generated_title, initial_phase, expect_substantive, expect_phase, expect_retry_cleared)
            (false, true, None, "queued", 3, "queued", false),
            (false, true, Some("已有标题"), "retry", 3, "idle", true),
            (true, false, None, "queued", 0, "idle", true),
            (true, false, None, "generating", 0, "generating", false),
        ];
        for (
            clear_substantive,
            idle_only_when_titled,
            title,
            phase,
            expect_substantive,
            expect_phase,
            expect_retry_cleared,
        ) in cases
        {
            let mut record = Record {
                defer_initial_to_turn_end: true,
                pending_boundary: true,
                substantive_since_check: 3,
                pending_refresh: true,
                pending_refresh_reason: "boundary".into(),
                pending_anchor_candidate: Some("anchor".into()),
                generated_title: title.map(str::to_owned),
                phase: phase.into(),
                retry_count: 2,
                initial_sync_wait_count: 4,
                initial_sync_waiting: true,
                retry_at: Some(99),
                error: Some("err".into()),
                ..Default::default()
            };
            clear_pending_naming_state(&mut record, clear_substantive, idle_only_when_titled);
            assert!(!record.defer_initial_to_turn_end);
            assert!(!record.pending_boundary);
            assert!(!record.pending_refresh);
            assert!(record.pending_refresh_reason.is_empty());
            assert!(record.pending_anchor_candidate.is_none());
            assert_eq!(record.substantive_since_check, expect_substantive);
            assert_eq!(record.phase, expect_phase);
            assert_eq!(record.retry_count == 0, expect_retry_cleared);
            assert_eq!(record.initial_sync_wait_count == 0, expect_retry_cleared);
            assert_eq!(!record.initial_sync_waiting, expect_retry_cleared);
            assert_eq!(record.retry_at.is_none(), expect_retry_cleared);
            assert_eq!(record.error.is_none(), expect_retry_cleared);
        }
    }
}
