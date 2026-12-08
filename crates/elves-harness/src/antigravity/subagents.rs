//! Antigravity（AGY）子智能体只读投影：身份绑定主会话及所属实例（本机或 WSL），
//! 仅只读本地已落盘转录与父会话内存投影，绝不启动、恢复或控制子智能体 ACP 进程。

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::Context;
use serde_json::{Value, json};

use super::super::{ApiError, now_ms};
use super::{Antigravity, Conversation, error, local_store};

// ID 最长 18（前缀）+48（父原生 ID）+2（双下划线分隔符）+48（子原生 ID）=116 字符；
// 实际 AGY 原生 UUID 为 36 字符（总长 92 字符，去前缀后 80 字符），严格满足前端
// `antigravityThreadId`（前缀后 <=100 字符）与 `validRelatedThreadId`（总长 <=120 字符）。
const PREFIX: &str = "antigravity-agent-";
const SEP: &str = "__";
const MAX_SUBAGENT_THREAD_ID_LEN: usize = 112;
const MAX_SEGMENT_LEN: usize = 48;
const MAX_DESCENDANT_DEPTH: usize = 4;
const MAX_DESCENDANT_COUNT: usize = 64;
const CREATED_SUBAGENT_MARKER: &str = "Created the following subagent:";
const SYSTEM_ENVELOPE: &str = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";

pub(crate) fn valid_segment(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_SEGMENT_LEN
        && !matches!(id, "." | "..")
        && !id.contains(SEP)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) fn child_id(parent_thread_id: &str, child_native_id: &str) -> Option<String> {
    let parent_native = parent_thread_id.strip_prefix("antigravity-")?;
    if !valid_segment(parent_native)
        || !valid_segment(child_native_id)
        || parent_native == child_native_id
    {
        return None;
    }
    let full = format!("{PREFIX}{parent_native}{SEP}{child_native_id}");
    (full.len() <= MAX_SUBAGENT_THREAD_ID_LEN).then_some(full)
}

pub(crate) fn parse_id(id: &str) -> Option<(String, &str)> {
    if id.len() > MAX_SUBAGENT_THREAD_ID_LEN {
        return None;
    }
    let rest = id.strip_prefix(PREFIX)?;
    let (parent_native, child_native) = rest.split_once(SEP)?;
    if !valid_segment(parent_native)
        || !valid_segment(child_native)
        || parent_native == child_native
    {
        return None;
    }
    Some((format!("antigravity-{parent_native}"), child_native))
}

/// 解包 AGY 转录参数字符串：紧凑 `transcript.jsonl` 会把字符串字段再 JSON 编码一层（形如 `"\"Role\""`），
/// 完整 `transcript_full.jsonl` 与实时 ACP `rawInput` 则为普通字符串；两者统一还原为纯净文本。
pub(crate) fn unwrap_arg_string(value: &Value) -> Option<String> {
    let raw = value.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.len() >= 2
        && raw.starts_with('"')
        && raw.ends_with('"')
        && let Ok(decoded) = serde_json::from_str::<String>(raw)
    {
        let trimmed = decoded.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    Some(raw.to_owned())
}

fn unwrap_arg_string_list(value: &Value) -> Vec<String> {
    if let Some(arr) = value.as_array() {
        return arr.iter().filter_map(unwrap_arg_string).collect();
    }
    if let Some(raw) = value.as_str() {
        let trimmed = raw.trim();
        if trimmed.starts_with('[')
            && let Ok(parsed) = serde_json::from_str::<Vec<Value>>(trimmed)
        {
            return parsed.iter().filter_map(unwrap_arg_string).collect();
        }
        if trimmed.starts_with('"')
            && let Ok(decoded) = serde_json::from_str::<String>(trimmed)
            && let Ok(parsed) = serde_json::from_str::<Vec<Value>>(decoded.trim())
        {
            return parsed.iter().filter_map(unwrap_arg_string).collect();
        }
    }
    Vec::new()
}

/// 严格解析 AGY `invoke_subagent` 原生回执块中的 `conversationId`。
/// 只接受原生 `Created the following subagent:\n{ ... }` JSON 结构，不靠正则扫描普通文本。
pub(crate) fn extract_created_subagent_id(content: &str) -> Option<String> {
    let idx = content.find(CREATED_SUBAGENT_MARKER)?;
    let after = &content[idx + CREATED_SUBAGENT_MARKER.len()..];
    let brace_start = after.find('{')?;
    let json_slice = &after[brace_start..];
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let mut end_offset = None;
    for (offset, ch) in json_slice.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    end_offset = Some(offset + ch.len_utf8());
                    break;
                }
            }
            _ => {}
        }
    }
    let block = &json_slice[..end_offset?];
    let parsed: Value = serde_json::from_str(block).ok()?;
    let id = parsed["conversationId"].as_str()?.trim();
    valid_segment(id).then(|| id.to_owned())
}

/// 判断 AGY 紧凑转录记录是否显式标记了 `content` 字段被截断。
pub(crate) fn entry_content_truncated(entry: &Value) -> bool {
    entry["truncated_fields"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|field| field == "content"))
}

/// 严格解析 AGY 原生 `<SYSTEM_MESSAGE>` 信封，返回 `(timestamp_ms, sender, body)`。
/// 仅当条目明确带有 `truncated_fields: ["content"]` 时允许缺失尾部 `</SYSTEM_MESSAGE>`，仍强制校验完整头部格式。
pub(crate) fn parse_system_message_envelope(
    content: &str,
    allow_truncated: bool,
) -> Option<(u64, String, String)> {
    let normalized = content.replace("\r\n", "\n");
    let rest = normalized.strip_prefix(SYSTEM_ENVELOPE)?;
    let rest = rest.strip_prefix("\n\n<SYSTEM_MESSAGE>\n")?;
    let trimmed_end = rest.trim_end();
    let body_with_header = match trimmed_end.strip_suffix("</SYSTEM_MESSAGE>") {
        Some(inner) => inner,
        None if allow_truncated => trimmed_end,
        None => return None,
    };
    let header_rest = body_with_header.strip_prefix("[Message] timestamp=")?;
    let (ts_raw, after_ts) = header_rest.split_once(" sender=")?;
    let ts_ms = chrono::DateTime::parse_from_rfc3339(ts_raw.trim())
        .ok()
        .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())?;
    let (sender_raw, after_sender) = after_ts.split_once(" priority=")?;
    let (priority_raw, body) = after_sender.split_once(" content=")?;
    let sender = sender_raw.trim();
    let priority = priority_raw.trim();
    if sender.is_empty()
        || sender.chars().any(char::is_whitespace)
        || priority.is_empty()
        || priority.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some((ts_ms, sender.to_owned(), body.trim_end().to_owned()))
}

pub(crate) fn display_name_from_args(args: &Value) -> String {
    unwrap_arg_string(&args["Role"])
        .or_else(|| unwrap_arg_string(&args["role"]))
        .or_else(|| unwrap_arg_string(&args["TypeName"]))
        .or_else(|| unwrap_arg_string(&args["typeName"]))
        .unwrap_or_else(|| "子智能体".to_owned())
}

#[derive(Debug, Clone)]
pub(crate) struct DiscoveredSubagent {
    pub native_id: String,
    pub parent_native_id: String,
    pub name: String,
    pub type_name: String,
    pub requested_model: String,
    pub started_at_ms: u64,
    pub last_activation_ms: u64,
    pub fallback_updated_at_ms: u64,
    pub activation_count: u32,
    pub last_reply_ms: Option<u64>,
    pub reply_count: u32,
    pub killed_at_ms: Option<u64>,
    pub spawn_failed: bool,
}

impl DiscoveredSubagent {
    fn merge_from(&mut self, other: DiscoveredSubagent) {
        if (self.name.is_empty() || self.name == "子智能体")
            && !other.name.is_empty()
            && other.name != "子智能体"
        {
            self.name = other.name;
        }
        if self.type_name.is_empty() && !other.type_name.is_empty() {
            self.type_name = other.type_name;
        }
        if self.requested_model.is_empty() && !other.requested_model.is_empty() {
            self.requested_model = other.requested_model;
        }
        if self.started_at_ms == 0 || (other.started_at_ms > 0 && other.started_at_ms < self.started_at_ms) {
            self.started_at_ms = other.started_at_ms;
        }
        if other.last_activation_ms > self.last_activation_ms {
            self.last_activation_ms = other.last_activation_ms;
        }
        self.fallback_updated_at_ms = self.fallback_updated_at_ms.max(other.fallback_updated_at_ms);
        self.activation_count = self.activation_count.max(other.activation_count);
        if let Some(reply) = other.last_reply_ms {
            self.last_reply_ms = Some(self.last_reply_ms.map_or(reply, |prev| prev.max(reply)));
        }
        self.reply_count = self.reply_count.max(other.reply_count);
        if let Some(killed) = other.killed_at_ms {
            self.killed_at_ms = Some(self.killed_at_ms.map_or(killed, |prev| prev.max(killed)));
        }
        if self.last_reply_ms.is_some() {
            self.spawn_failed = false;
        }
    }
}

/// 从本地 `transcript.jsonl` 解析出的单次 `invoke_subagent` 创建候选记录，
/// 用于将真实 `conversationId` 与状态精准回填到 Elves 托管轮次（`agy-turn-*`）的 `collabAgentToolCall` 卡片。
#[derive(Debug, Clone)]
pub(crate) struct SubagentSpawnCandidate {
    pub native_id: String,
    pub display_name: String,
    pub role: String,
    pub type_name: String,
    pub requested_model: String,
    pub prompt_raw: String,
    pub turn_user_texts: Vec<String>,
    pub turn_started_at_ms: u64,
    pub completed_at_ms: Option<u64>,
    pub display_status: String,
}

enum BatchCallKind {
    InvokeSubagent {
        item_id: String,
        name: String,
        role: String,
        type_name: String,
        requested_model: String,
        prompt_raw: String,
        started_at_ms: u64,
    },
    SendMessage {
        recipient: String,
        ts_ms: u64,
    },
    ManageSubagents {
        action: String,
        targets: Vec<String>,
        ts_ms: u64,
    },
    Other,
}

/// 在解析 AGY 本地 JSONL 转录时同步追踪 `invoke_subagent` / `send_message` / `manage_subagents`
/// 与子智能体回信事件，并就地将父会话里的 `invoke_subagent` 工具项升级为可点击的 `collabAgentToolCall`。
#[derive(Default)]
pub(crate) struct SubagentObserver {
    batch: Option<local_store::TranscriptToolBatch<BatchCallKind>>,
    order: Vec<String>,
    records: BTreeMap<String, DiscoveredSubagent>,
    item_to_child: Vec<(String, String)>,
    current_user_text: String,
    current_turn_started_at_ms: u64,
    spawns: Vec<SubagentSpawnCandidate>,
}

impl SubagentObserver {
    pub(crate) fn interrupt(&mut self) {
        self.batch = None;
    }

    pub(crate) fn into_discovered(mut self) -> Vec<DiscoveredSubagent> {
        let mut out = Vec::with_capacity(self.order.len());
        for key in self.order {
            if let Some(rec) = self.records.remove(&key) {
                out.push(rec);
            }
        }
        out
    }

    pub(crate) fn into_spawn_candidates(self) -> Vec<SubagentSpawnCandidate> {
        self.spawns
    }

    fn record_discovered(&mut self, rec: DiscoveredSubagent) {
        let key = rec.native_id.clone();
        if let Some(existing) = self.records.get_mut(&key) {
            existing.merge_from(rec);
        } else {
            self.order.push(key.clone());
            self.records.insert(key, rec);
        }
    }

    pub(crate) fn observe(
        &mut self,
        parent_native_id: &str,
        row: &Value,
        ts_ms: u64,
        turns: &mut [Value],
    ) {
        let Some(step) = row["step_index"].as_u64() else {
            self.batch = None;
            return;
        };
        let kind = row["type"].as_str().unwrap_or("");
        let source = row["source"].as_str().unwrap_or("");

        if kind == "USER_INPUT" || source == "USER" {
            self.current_user_text =
                local_store::extract_user_request_text(row["content"].as_str().unwrap_or(""));
            self.current_turn_started_at_ms = ts_ms;
            self.batch = None;
            return;
        }

        if kind == "PLANNER_RESPONSE" && source == "MODEL" {
            let calls = row["tool_calls"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            if calls.is_empty() {
                self.batch = None;
                return;
            }
            let mut entries = Vec::with_capacity(calls.len());
            for (idx, call) in calls.iter().enumerate() {
                let name = call["name"].as_str().map(str::trim).unwrap_or("");
                let args = call.get("args").unwrap_or(&Value::Null);
                let item_id = format!("agy-local-tool-{step}-{idx}");
                match name {
                    "invoke_subagent" => {
                        let display = display_name_from_args(args);
                        let role = unwrap_arg_string(&args["Role"])
                            .or_else(|| unwrap_arg_string(&args["role"]))
                            .unwrap_or_default();
                        let type_name = unwrap_arg_string(&args["TypeName"])
                            .or_else(|| unwrap_arg_string(&args["typeName"]))
                            .unwrap_or_default();
                        let requested_model = unwrap_arg_string(&args["Model"])
                            .or_else(|| unwrap_arg_string(&args["model"]))
                            .filter(|m| !m.eq_ignore_ascii_case("inherit"))
                            .unwrap_or_default();
                        let prompt_raw = args["Prompt"]
                            .as_str()
                            .or_else(|| args["prompt"].as_str())
                            .unwrap_or("")
                            .to_owned();
                        entries.push(BatchCallKind::InvokeSubagent {
                            item_id,
                            name: display,
                            role,
                            type_name,
                            requested_model,
                            prompt_raw,
                            started_at_ms: ts_ms,
                        });
                    }
                    "send_message" => {
                        let recipient = unwrap_arg_string(&args["Recipient"]).unwrap_or_default();
                        entries.push(BatchCallKind::SendMessage { recipient, ts_ms });
                    }
                    "manage_subagents" => {
                        let action = unwrap_arg_string(&args["Action"])
                            .unwrap_or_default()
                            .to_ascii_lowercase();
                        let targets = unwrap_arg_string_list(&args["ConversationIds"]);
                        entries.push(BatchCallKind::ManageSubagents {
                            action,
                            targets,
                            ts_ms,
                        });
                    }
                    _ => entries.push(BatchCallKind::Other),
                }
            }
            self.batch = local_store::TranscriptToolBatch::new(step, entries);
            return;
        }

        if kind == "GENERIC" && (source.is_empty() || source == "MODEL") {
            let status = row["status"].as_str().unwrap_or("");
            let content = row["content"].as_str().unwrap_or("");
            if let Some(batch_status) = local_store::classify_generic_batch_status(status)
                && let Some(mut batch) = self.batch.take()
            {
                match batch.consume_step(step, batch_status) {
                    local_store::BatchStepConsume::Matched {
                        slot: call,
                        exhausted,
                    } => {
                        match call {
                    BatchCallKind::InvokeSubagent {
                        item_id,
                        name,
                        role,
                        type_name,
                        requested_model,
                        prompt_raw,
                        started_at_ms,
                    } => {
                        if let Some(child_native) = extract_created_subagent_id(content)
                            && child_native != parent_native_id
                        {
                            let effective_start = if *started_at_ms > 0 {
                                *started_at_ms
                            } else if let Some(prev) = self.records.get(&child_native)
                                && prev.last_activation_ms > 0
                            {
                                prev.last_activation_ms
                            } else {
                                ts_ms
                            };
                            let display_status = match batch_status {
                                local_store::GenericBatchStatus::Error => "failed",
                                local_store::GenericBatchStatus::Canceled => "interrupted",
                                _ => "active",
                            };
                            let completed_at_ms = parse_generic_completed_at_ms(content)
                                .or((ts_ms > 0).then_some(ts_ms));
                            let rec = DiscoveredSubagent {
                                native_id: child_native.clone(),
                                parent_native_id: parent_native_id.to_owned(),
                                name: name.clone(),
                                type_name: type_name.clone(),
                                requested_model: requested_model.clone(),
                                started_at_ms: effective_start,
                                last_activation_ms: effective_start,
                                fallback_updated_at_ms: 0,
                                activation_count: 1,
                                last_reply_ms: None,
                                reply_count: 0,
                                killed_at_ms: None,
                                spawn_failed: batch_status == local_store::GenericBatchStatus::Error,
                            };
                            self.record_discovered(rec);
                            // 同一 step 从 RUNNING 升级为 ERROR 时，在同源 observe 路径显式传播 spawn_failed，
                            // 不在 merge_from 无条件覆盖（防止 collect_from_turns 的回写失败卡片锁死恢复后的子代理）。
                            if batch_status == local_store::GenericBatchStatus::Error
                                && let Some(existing) = self.records.get_mut(&child_native)
                                && existing.last_reply_ms.is_none()
                            {
                                existing.spawn_failed = true;
                            }
                            let already_replied = self
                                .records
                                .get(&child_native)
                                .is_some_and(|r| parent_reply_covers_latest_activation(r).is_some());
                            let effective_display_status = if already_replied {
                                "completed"
                            } else {
                                display_status
                            };
                            if !self
                                .item_to_child
                                .iter()
                                .any(|(iid, cid)| iid == item_id && cid == &child_native)
                            {
                                self.item_to_child.push((item_id.clone(), child_native.clone()));
                            }
                            if let Some(existing_spawn) = self
                                .spawns
                                .iter_mut()
                                .find(|s| s.native_id == child_native)
                            {
                                existing_spawn.display_status = effective_display_status.to_owned();
                                if completed_at_ms.is_some() {
                                    existing_spawn.completed_at_ms = completed_at_ms;
                                }
                            } else {
                                let turn_user_texts = if self.current_user_text.is_empty() {
                                    Vec::new()
                                } else {
                                    vec![self.current_user_text.clone()]
                                };
                                self.spawns.push(SubagentSpawnCandidate {
                                    native_id: child_native.clone(),
                                    display_name: name.clone(),
                                    role: role.clone(),
                                    type_name: type_name.clone(),
                                    requested_model: requested_model.clone(),
                                    prompt_raw: prompt_raw.clone(),
                                    turn_user_texts,
                                    turn_started_at_ms: self.current_turn_started_at_ms,
                                    completed_at_ms,
                                    display_status: effective_display_status.to_owned(),
                                });
                            }
                            upgrade_turn_item(
                                turns,
                                item_id,
                                name,
                                Some(&child_native),
                                effective_display_status,
                            );
                        } else if matches!(
                            batch_status,
                            local_store::GenericBatchStatus::Error
                                | local_store::GenericBatchStatus::Canceled
                        ) {
                            let next_display = if batch_status == local_store::GenericBatchStatus::Error {
                                "failed"
                            } else {
                                "interrupted"
                            };
                            let prior_child = self
                                .item_to_child
                                .iter()
                                .rev()
                                .find(|(iid, _)| iid == item_id)
                                .map(|(_, cid)| cid.clone());
                            let already_replied = prior_child.as_ref().is_some_and(|cid| {
                                self.records
                                    .get(cid)
                                    .is_some_and(|r| parent_reply_covers_latest_activation(r).is_some())
                            });
                            let effective_display = if already_replied {
                                "completed"
                            } else {
                                next_display
                            };
                            if let Some(ref cid) = prior_child {
                                for spawn in &mut self.spawns {
                                    if spawn.native_id == *cid {
                                        spawn.display_status = effective_display.to_owned();
                                    }
                                }
                                if !already_replied
                                    && batch_status == local_store::GenericBatchStatus::Error
                                    && let Some(rec) = self.records.get_mut(cid)
                                    && rec.last_reply_ms.is_none()
                                {
                                    rec.spawn_failed = true;
                                }
                            }
                            upgrade_turn_item(
                                turns,
                                item_id,
                                name,
                                prior_child.as_deref(),
                                effective_display,
                            );
                        }
                    }
                    BatchCallKind::SendMessage { recipient, ts_ms: call_ts } => {
                        if batch_status == local_store::GenericBatchStatus::Done
                            && let Some(rec) = self.records.get_mut(recipient)
                        {
                            let act = (*call_ts).max(ts_ms);
                            if act > rec.last_activation_ms {
                                rec.last_activation_ms = act;
                            }
                            rec.activation_count = rec.activation_count.saturating_add(1);
                            rec.spawn_failed = false;
                            for (item_id, child_id) in &self.item_to_child {
                                if child_id == recipient {
                                    set_turn_item_status(turns, item_id, "active");
                                }
                            }
                            for spawn in &mut self.spawns {
                                if spawn.native_id == *recipient {
                                    spawn.display_status = "active".to_owned();
                                }
                            }
                        }
                    }
                    BatchCallKind::ManageSubagents {
                        action,
                        targets,
                        ts_ms: call_ts,
                    } => {
                        if batch_status == local_store::GenericBatchStatus::Done {
                            let kill_ts = (*call_ts).max(ts_ms).max(1);
                            if action == "kill_all" {
                                for rec in self.records.values_mut() {
                                    if parent_reply_covers_latest_activation(rec).is_none() {
                                        rec.killed_at_ms = Some(kill_ts);
                                    }
                                }
                                for (item_id, child_id) in &self.item_to_child {
                                    if self
                                        .records
                                        .get(child_id)
                                        .is_some_and(|r| r.killed_at_ms == Some(kill_ts))
                                    {
                                        set_turn_item_status(turns, item_id, "interrupted");
                                    }
                                }
                                for spawn in &mut self.spawns {
                                    if self
                                        .records
                                        .get(&spawn.native_id)
                                        .is_some_and(|r| r.killed_at_ms == Some(kill_ts))
                                    {
                                        spawn.display_status = "interrupted".to_owned();
                                    }
                                }
                            } else if action == "kill" {
                                for target in targets {
                                    if let Some(rec) = self.records.get_mut(target) {
                                        rec.killed_at_ms = Some(kill_ts);
                                    }
                                    for (item_id, child_id) in &self.item_to_child {
                                        if child_id == target {
                                            set_turn_item_status(turns, item_id, "interrupted");
                                        }
                                    }
                                    for spawn in &mut self.spawns {
                                        if spawn.native_id == *target {
                                            spawn.display_status = "interrupted".to_owned();
                                        }
                                    }
                                }
                            }
                        }
                    }
                    BatchCallKind::Other => {}
                        }
                        if !exhausted {
                            self.batch = Some(batch);
                        }
                        return;
                    }
                    local_store::BatchStepConsume::DuplicateOrStale => {
                        self.batch = Some(batch);
                        return;
                    }
                    // 批次槽位已满且新 step 严格大于既有步骤时，释放旧批次并落入下方孤立创建回执兜底逻辑。
                    local_store::BatchStepConsume::Overflow => {}
                }
            }
            // 兜底：若前序 PLANNER_RESPONSE 行损坏/缺失导致批次中断，仍从原生 GENERIC 创建回执中补收子智能体。
            if let Some(child_native) = extract_created_subagent_id(content)
                && child_native != parent_native_id
            {
                let effective_start = self
                    .records
                    .get(&child_native)
                    .map(|prev| prev.last_activation_ms)
                    .filter(|&v| v > 0)
                    .unwrap_or(ts_ms);
                self.record_discovered(DiscoveredSubagent {
                    native_id: child_native.clone(),
                    parent_native_id: parent_native_id.to_owned(),
                    name: "子智能体".to_owned(),
                    type_name: String::new(),
                    requested_model: String::new(),
                    started_at_ms: effective_start,
                    last_activation_ms: effective_start,
                    fallback_updated_at_ms: 0,
                    activation_count: 1,
                    last_reply_ms: None,
                    reply_count: 0,
                    killed_at_ms: None,
                    spawn_failed: status == "ERROR",
                });
                if status == "ERROR"
                    && let Some(existing) = self.records.get_mut(&child_native)
                    && existing.last_reply_ms.is_none()
                {
                    existing.spawn_failed = true;
                }
            }
            return;
        }

        if kind == "SYSTEM_MESSAGE" && source == "SYSTEM" {
            // 并行工具返回间隙可能穿插早先子智能体的 SYSTEM_MESSAGE 回信，不能清空未消费的工具批次。
            let content = row["content"].as_str().unwrap_or("");
            if let Some((env_ts, sender, _body)) =
                parse_system_message_envelope(content, entry_content_truncated(row))
                && let Some(rec) = self.records.get_mut(&sender)
            {
                let reply_ts = env_ts.max(ts_ms);
                rec.last_reply_ms = Some(rec.last_reply_ms.map_or(reply_ts, |p| p.max(reply_ts)));
                rec.reply_count = rec.reply_count.saturating_add(1);
                rec.spawn_failed = false;
                for (item_id, child_id) in &self.item_to_child {
                    if child_id == &sender {
                        set_turn_item_status(turns, item_id, "completed");
                    }
                }
                for spawn in &mut self.spawns {
                    if spawn.native_id == sender {
                        spawn.display_status = "completed".to_owned();
                    }
                }
            }
            return;
        }

        // 新用户消息或新一轮模型规划才结束当前工具批次；ERROR_MESSAGE/CHECKPOINT 等异步中间步骤保留批次。
        if kind == "PLANNER_RESPONSE" {
            self.batch = None;
        }
    }
}

fn upgrade_turn_item(
    turns: &mut [Value],
    item_id: &str,
    display_name: &str,
    child_native_id: Option<&str>,
    display_status: &str,
) {
    for turn in turns.iter_mut().rev() {
        if let Some(items) = turn["items"].as_array_mut()
            && let Some(item) = items.iter_mut().rev().find(|it| it["id"] == item_id)
        {
            item["type"] = json!("collabAgentToolCall");
            item["source"] = json!("antigravity");
            item["tool"] = json!("spawn_agent");
            item["displayName"] = json!(display_name);
            item["displayStatus"] = json!(display_status);
            item["status"] = json!(match display_status {
                "active" => "inProgress",
                "failed" => "failed",
                "interrupted" => "interrupted",
                _ => "completed",
            });
            if let Some(child) = child_native_id {
                item["_agySubagentNativeId"] = json!(child);
            }
            return;
        }
    }
}

fn set_turn_item_status(turns: &mut [Value], item_id: &str, display_status: &str) {
    for turn in turns.iter_mut().rev() {
        if let Some(items) = turn["items"].as_array_mut()
            && let Some(item) = items.iter_mut().rev().find(|it| it["id"] == item_id)
        {
            if item["type"] == "collabAgentToolCall" {
                item["displayStatus"] = json!(display_status);
                item["status"] = json!(match display_status {
                    "active" => "inProgress",
                    "failed" => "failed",
                    "interrupted" => "interrupted",
                    _ => "completed",
                });
            }
            return;
        }
    }
}

/// 将内部 `_agySubagentNativeId` 装饰为前端可点击的 `agentThreadId` 并移除内部字段；
/// 额外核对 `root_parent_native_id`（若重绑后父会话 `id` 与当前 `native_id` 不同，仍禁止自引用）。
pub(crate) fn decorate_turn_with_native(
    root_parent_thread_id: &str,
    root_parent_native_id: &str,
    turn: &mut Value,
) {
    let Some(items) = turn["items"].as_array_mut() else {
        return;
    };
    for item in items.iter_mut() {
        let child_native = item
            .get("_agySubagentNativeId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if let Some(obj) = item.as_object_mut() {
            obj.remove("_agySubagentNativeId");
            obj.remove("_agySpawnAccepted");
            obj.remove("_agySpawnCompletedAtMs");
        }
        if let Some(child) = child_native
            && child != root_parent_native_id
            && let Some(tid) = child_id(root_parent_thread_id, &child)
        {
            item["agentThreadId"] = json!(tid);
        }
    }
}

#[cfg(test)]
pub(crate) fn decorate_turn(root_parent_thread_id: &str, turn: &mut Value) {
    let parent_native = root_parent_thread_id
        .strip_prefix("antigravity-")
        .unwrap_or("");
    decorate_turn_with_native(root_parent_thread_id, parent_native, turn);
}

/// 判断轮次列表中是否包含需要同步状态的 `collabAgentToolCall` 卡片（普通无子代理会话可零成本跳过）。
pub(crate) fn turns_have_subagent_cards(turns: &[Value]) -> bool {
    turns.iter().any(|turn| {
        turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| item["type"] == "collabAgentToolCall")
    })
}

/// 从 AGY 原生 `GENERIC` 创建回执头部解析 `Completed At: <RFC3339>`，仅扫描创建标记之前的原生头行。
fn parse_generic_completed_at_ms(content: &str) -> Option<u64> {
    let header = content.split(CREATED_SUBAGENT_MARKER).next().unwrap_or("");
    for line in header.lines() {
        let Some(raw) = line.trim().strip_prefix("Completed At:") else {
            continue;
        };
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(raw.trim())
            && let Ok(ms) = u64::try_from(dt.timestamp_millis())
        {
            return Some(ms);
        }
    }
    None
}

/// 安全解码被 AGY 紧凑转录截断的双层 JSON 字符串前缀（形如 `"\"文本...\\n...\n<truncated N bytes>"`），
/// 遇到末尾被切断的转义序列或截断替换字符时提前止步，避免误解码。
fn decode_json_string_prefix(inner: &str) -> String {
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            break;
        }
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        let Some(esc) = chars.next() else {
            break;
        };
        match esc {
            '"' => out.push('"'),
            '\\' => out.push('\\'),
            '/' => out.push('/'),
            'b' => out.push('\x08'),
            'f' => out.push('\x0c'),
            'n' => out.push('\n'),
            'r' => out.push('\r'),
            't' => out.push('\t'),
            'u' => {
                let mut hex = String::with_capacity(4);
                for _ in 0..4 {
                    if let Some(h) = chars.next() {
                        hex.push(h);
                    } else {
                        break;
                    }
                }
                if hex.len() != 4 {
                    break;
                }
                let Ok(code) = u16::from_str_radix(&hex, 16) else {
                    break;
                };
                if (0xD800..=0xDBFF).contains(&code) {
                    if chars.next() != Some('\\') || chars.next() != Some('u') {
                        break;
                    }
                    let mut low_hex = String::with_capacity(4);
                    for _ in 0..4 {
                        if let Some(h) = chars.next() {
                            low_hex.push(h);
                        } else {
                            break;
                        }
                    }
                    if low_hex.len() != 4 {
                        break;
                    }
                    let Ok(low) = u16::from_str_radix(&low_hex, 16) else {
                        break;
                    };
                    if !(0xDC00..=0xDFFF).contains(&low) {
                        break;
                    }
                    let combined =
                        0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                    if let Some(scalar) = char::from_u32(combined) {
                        out.push(scalar);
                    } else {
                        break;
                    }
                } else if let Some(scalar) = char::from_u32(code as u32) {
                    out.push(scalar);
                } else {
                    break;
                }
            }
            _ => break,
        }
    }
    out.trim_end_matches('\u{FFFD}').to_owned()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PromptMatch {
    Exact,
    TruncatedPrefix,
    TooShort,
    Missing,
    Mismatch,
}

/// 严格校验 AGY 紧凑转录尾部截断标记（`\n<truncated <digits> bytes>`），
/// 避免完整 `transcript_full.jsonl` 正文中恰好出现字面 `\n<truncated ` 时误判为截断模式。
fn split_truncated_prompt_prefix(raw: &str) -> Option<&str> {
    let trimmed = raw.trim_end();
    let (prefix, tail) = trimmed.rsplit_once("\n<truncated ")?;
    let digits = tail.strip_suffix(" bytes>")?;
    if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
        Some(prefix)
    } else {
        None
    }
}

fn prompt_match_kind(saved_prompt: &str, candidate_prompt_raw: &str) -> PromptMatch {
    let saved_norm = saved_prompt.replace("\r\n", "\n");
    let saved_trimmed = saved_norm.trim();
    let cand_trimmed = candidate_prompt_raw.trim();
    if saved_trimmed.is_empty() || cand_trimmed.is_empty() {
        return PromptMatch::Missing;
    }
    if let Some(before_trunc) = split_truncated_prompt_prefix(candidate_prompt_raw) {
        let decoded = if let Some(inner) = before_trunc.strip_prefix('"') {
            decode_json_string_prefix(inner)
        } else {
            before_trunc.trim_end_matches('\u{FFFD}').to_owned()
        };
        // 截断落在 `\r\n` 中间时末尾会残留孤立 `\r`，去掉后再与归一化正文做前缀比较。
        let prefix_norm = decoded.replace("\r\n", "\n");
        let prefix_trimmed = prefix_norm.trim_start().trim_end_matches('\r');
        if prefix_trimmed.chars().count() < 16 {
            return PromptMatch::TooShort;
        }
        return if saved_trimmed.starts_with(prefix_trimmed) {
            PromptMatch::TruncatedPrefix
        } else {
            PromptMatch::Mismatch
        };
    }
    let Some(unwrapped) = unwrap_arg_string(&Value::String(candidate_prompt_raw.to_owned())) else {
        return PromptMatch::Missing;
    };
    let unwrapped_norm = unwrapped.replace("\r\n", "\n");
    if saved_trimmed == unwrapped_norm.trim() {
        PromptMatch::Exact
    } else {
        PromptMatch::Mismatch
    }
}

fn turn_user_texts(turn: &Value) -> Vec<String> {
    let mut texts = Vec::new();
    for item in turn["items"].as_array().into_iter().flatten() {
        if item["type"] != "userMessage" {
            continue;
        }
        let text = item["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_owned();
        if !text.is_empty() && !texts.contains(&text) {
            texts.push(text);
        }
    }
    texts
}

fn turn_started_ms(turn: &Value) -> u64 {
    turn["items"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| item["type"] == "userMessage")
        .and_then(|item| item["sentAtMs"].as_u64())
        .or_else(|| turn["turnStartedAtMs"].as_u64())
        .or_else(|| turn["createdAt"].as_u64())
        .unwrap_or(0)
}

fn is_accepted_spawn_card(item: &Value) -> bool {
    item["_agySpawnAccepted"] == true
        || item["_agySpawnCompletedAtMs"].is_u64()
        || item["completedAtMs"].is_u64()
}

fn is_unbound_managed_subagent_card(item: &Value) -> bool {
    item["type"] == "collabAgentToolCall"
        && item["source"] == "antigravity"
        && !matches!(item["status"].as_str(), Some("failed" | "interrupted"))
        && !matches!(item["displayStatus"].as_str(), Some("failed" | "interrupted"))
        && item["_agySubagentNativeId"]
            .as_str()
            .is_none_or(|s| !valid_segment(s))
        && item["agentThreadId"].as_str().and_then(parse_id).is_none()
}

/// 判断非继承轮次中是否存在尚未绑定子代理原生 ID 的 `collabAgentToolCall` 卡片。
pub(crate) fn turns_have_unbound_subagent_cards(turns: &[Value]) -> bool {
    turns.iter().any(|turn| {
        turn["_agyInheritedHistory"] != true
            && turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .any(is_unbound_managed_subagent_card)
    })
}

/// 判断非继承轮次中是否存在已受理完成（`_agySpawnAccepted`/历史 `completedAtMs` 或所属轮次已非执行中）
/// 但仍缺子代理原生 ID 的卡片，避免在同批兄弟子代理尚未创建完毕时抢绑或无效等待。
pub(crate) fn turns_have_completed_unbound_subagent_cards(
    turns: &[Value],
    active_turn_id: Option<&str>,
) -> bool {
    turns.iter().any(|turn| {
        if turn["_agyInheritedHistory"] == true {
            return false;
        }
        let is_active_turn = active_turn_id.is_some_and(|aid| turn["id"].as_str() == Some(aid));
        turn["items"].as_array().into_iter().flatten().any(|item| {
            is_unbound_managed_subagent_card(item)
                && (!is_active_turn || is_accepted_spawn_card(item))
        })
    })
}

/// 计算当前可绑定未绑定子代理卡片集合的轻量签名，配合 `(mtime_ms, file_len)` 做负结果扫描缓存，
/// 防止无法匹配的残缺卡片在高频读取时反复触发 32 MiB 全量 JSONL 解析。
pub(crate) fn unbound_subagent_cards_signature(
    turns: &[Value],
    active_turn_id: Option<&str>,
) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    active_turn_id.unwrap_or("").hash(&mut hasher);
    for turn in turns {
        if turn["_agyInheritedHistory"] == true {
            continue;
        }
        let is_active_turn = active_turn_id.is_some_and(|aid| turn["id"].as_str() == Some(aid));
        for item in turn["items"].as_array().into_iter().flatten() {
            if !is_unbound_managed_subagent_card(item) {
                continue;
            }
            if is_active_turn && !is_accepted_spawn_card(item) {
                continue;
            }
            turn["id"].as_str().unwrap_or("").hash(&mut hasher);
            item["id"].as_str().unwrap_or("").hash(&mut hasher);
            item["status"].as_str().unwrap_or("").hash(&mut hasher);
            item["displayStatus"].as_str().unwrap_or("").hash(&mut hasher);
            is_accepted_spawn_card(item).hash(&mut hasher);
        }
    }
    hasher.finish()
}

/// 直接扫描父会话本地 `transcript.jsonl`（遵循 `/rewind` 步骤号回落语义）提取按时间序排列的 `invoke_subagent` 创建候选。
pub(crate) fn scan_transcript_spawn_candidates(
    gemini_root: &Path,
    parent_native_id: &str,
) -> Vec<SubagentSpawnCandidate> {
    let local_store::TranscriptProbe::Found(path, _, _) =
        local_store::probe_local_transcript_file(gemini_root, parent_native_id)
    else {
        return Vec::new();
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut observer = SubagentObserver::default();
    let mut dummy_turns = Vec::new();
    for row in local_store::collect_active_transcript_rows(&text) {
        let Some((_, entry)) = row else {
            observer.interrupt();
            continue;
        };
        let ts_ms = entry["created_at"]
            .as_str()
            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
            .unwrap_or(0);
        observer.observe(parent_native_id, &entry, ts_ms, &mut dummy_turns);
    }
    observer.into_spawn_candidates()
}

/// 从已解析的 `local_store::read_local_transcript` 轮次中提取 `invoke_subagent` 创建候选（零额外磁盘 I/O）。
pub(crate) fn candidates_from_parsed_turns(
    parent_native_id: &str,
    parsed_turns: &[Value],
) -> Vec<SubagentSpawnCandidate> {
    let mut out = Vec::new();
    for turn in parsed_turns {
        let texts = turn_user_texts(turn);
        let started_ms = turn_started_ms(turn);
        for item in turn["items"].as_array().into_iter().flatten() {
            if item["type"] != "collabAgentToolCall" || item["source"] != "antigravity" {
                continue;
            }
            let Some(child_native) = item["_agySubagentNativeId"]
                .as_str()
                .filter(|s| valid_segment(s) && *s != parent_native_id)
                .map(str::to_owned)
            else {
                continue;
            };
            let args = item.get("arguments").unwrap_or(&Value::Null);
            let display_name = item["displayName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| display_name_from_args(args));
            let role = unwrap_arg_string(&args["Role"])
                .or_else(|| unwrap_arg_string(&args["role"]))
                .unwrap_or_default();
            let type_name = unwrap_arg_string(&args["TypeName"])
                .or_else(|| unwrap_arg_string(&args["typeName"]))
                .unwrap_or_default();
            let requested_model = unwrap_arg_string(&args["Model"])
                .or_else(|| unwrap_arg_string(&args["model"]))
                .filter(|m| !m.eq_ignore_ascii_case("inherit"))
                .unwrap_or_default();
            let prompt_raw = args["Prompt"]
                .as_str()
                .or_else(|| args["prompt"].as_str())
                .unwrap_or("")
                .to_owned();
            let display_status = item["displayStatus"]
                .as_str()
                .unwrap_or("active")
                .to_owned();
            out.push(SubagentSpawnCandidate {
                native_id: child_native,
                display_name,
                role,
                type_name,
                requested_model,
                prompt_raw,
                turn_user_texts: texts.clone(),
                turn_started_at_ms: started_ms,
                completed_at_ms: item["completedAtMs"].as_u64(),
                display_status,
            });
        }
    }
    out
}

/// 用户要求 Antigravity 正文子代理卡片在实时执行与历史回看时均可点击进入并同步状态：
/// 原生 `agy acp` 对 `kind: "other"` 工具（含 `invoke_subagent`）成功完成时不回传 `rawOutput`/`content`，
/// 这里按角色、类型、模型、提示词（兼容紧凑转录截断前缀）、轮次用户输入与时间窗口严格匹配，
/// 将本地 `transcript.jsonl` 已落盘的 `conversationId` 精准回填到托管轮次（`agy-turn-*`）的卡片，
/// 跳过继承历史轮次与失败调用，绝不把同一子代理 ID 重复绑给多张卡片。
pub(crate) fn bind_managed_turn_subagents(
    parent_native_id: &str,
    saved_turns: &mut [Value],
    candidates: &[SubagentSpawnCandidate],
    active_turn_id: Option<&str>,
) -> Vec<(usize, usize)> {
    const TIME_WINDOW_MS: u64 = 120_000;
    const MAX_TIME_GAP_MS: u64 = 600_000;

    if candidates.is_empty() {
        return Vec::new();
    }
    let mut used_native_ids: HashSet<String> = HashSet::new();
    for turn in saved_turns.iter() {
        if turn["_agyInheritedHistory"] == true {
            continue;
        }
        for item in turn["items"].as_array().into_iter().flatten() {
            if let Some(child) = item["_agySubagentNativeId"]
                .as_str()
                .filter(|s| valid_segment(s))
            {
                used_native_ids.insert(child.to_owned());
            } else if let Some((_, child)) = item["agentThreadId"].as_str().and_then(parse_id) {
                used_native_ids.insert(child.to_owned());
            }
        }
    }

    let mut used_candidates = vec![false; candidates.len()];
    for (idx, cand) in candidates.iter().enumerate() {
        if !valid_segment(&cand.native_id)
            || cand.native_id == parent_native_id
            || used_native_ids.contains(&cand.native_id)
        {
            used_candidates[idx] = true;
        }
    }

    struct CardMeta {
        turn_idx: usize,
        item_idx: usize,
        display_name: String,
        role: String,
        type_name: String,
        requested_model: String,
        prompt: String,
        user_texts: Vec<String>,
        turn_started_at_ms: u64,
        item_spawn_completed_at_ms: u64,
    }

    let mut unbound: Vec<CardMeta> = Vec::new();
    for (turn_idx, turn) in saved_turns.iter().enumerate() {
        if turn["_agyInheritedHistory"] == true {
            continue;
        }
        let is_active_turn = active_turn_id.is_some_and(|aid| turn["id"].as_str() == Some(aid));
        let user_texts = turn_user_texts(turn);
        let turn_started_at_ms = turn_started_ms(turn);
        for (item_idx, item) in turn["items"].as_array().into_iter().flatten().enumerate() {
            if !is_unbound_managed_subagent_card(item) {
                continue;
            }
            // 活跃轮次中尚未收到 tool_call_update(completed) 的兄弟卡片绝不能抢绑已完成同批子代理的 ID。
            if is_active_turn && !is_accepted_spawn_card(item) {
                continue;
            }
            let args = item.get("arguments").unwrap_or(&Value::Null);
            let display_name = item["displayName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| display_name_from_args(args));
            if display_name.is_empty() {
                continue;
            }
            let role = unwrap_arg_string(&args["Role"])
                .or_else(|| unwrap_arg_string(&args["role"]))
                .unwrap_or_default();
            let type_name = unwrap_arg_string(&args["TypeName"])
                .or_else(|| unwrap_arg_string(&args["typeName"]))
                .unwrap_or_default();
            let requested_model = unwrap_arg_string(&args["Model"])
                .or_else(|| unwrap_arg_string(&args["model"]))
                .filter(|m| !m.eq_ignore_ascii_case("inherit"))
                .unwrap_or_default();
            let prompt = unwrap_arg_string(&args["Prompt"])
                .or_else(|| unwrap_arg_string(&args["prompt"]))
                .unwrap_or_default();
            // 仅取工具受理完成时间（不把 startedAtMs 冒充为 completedAtMs）。
            let item_spawn_completed_at_ms = item["_agySpawnCompletedAtMs"]
                .as_u64()
                .or_else(|| item["completedAtMs"].as_u64())
                .unwrap_or(0);
            unbound.push(CardMeta {
                turn_idx,
                item_idx,
                display_name,
                role,
                type_name,
                requested_model,
                prompt,
                user_texts: user_texts.clone(),
                turn_started_at_ms,
                item_spawn_completed_at_ms,
            });
        }
    }
    if unbound.is_empty() {
        return Vec::new();
    }

    let basic_compatible = |card: &CardMeta, cand: &SubagentSpawnCandidate| -> Option<PromptMatch> {
        if card.display_name != cand.display_name {
            return None;
        }
        if !card.role.is_empty() && !cand.role.is_empty() && card.role != cand.role {
            return None;
        }
        if !card.type_name.is_empty() && !cand.type_name.is_empty() && card.type_name != cand.type_name {
            return None;
        }
        if !card.requested_model.is_empty()
            && !cand.requested_model.is_empty()
            && card.requested_model != cand.requested_model
        {
            return None;
        }
        let pm = prompt_match_kind(&card.prompt, &cand.prompt_raw);
        if matches!(pm, PromptMatch::Mismatch | PromptMatch::TooShort) {
            return None;
        }
        Some(pm)
    };

    let turn_text_matches = |card: &CardMeta, cand: &SubagentSpawnCandidate| -> bool {
        !card.user_texts.is_empty()
            && !cand.turn_user_texts.is_empty()
            && card
                .user_texts
                .iter()
                .any(|u| cand.turn_user_texts.iter().any(|cu| cu == u))
    };

    let time_distance = |card: &CardMeta, cand: &SubagentSpawnCandidate| -> Option<u64> {
        if let Some(cand_done) = cand.completed_at_ms.filter(|&v| v > 0)
            && card.item_spawn_completed_at_ms > 0
        {
            return Some(card.item_spawn_completed_at_ms.abs_diff(cand_done));
        }
        if card.turn_started_at_ms > 0 && cand.turn_started_at_ms > 0 {
            return Some(card.turn_started_at_ms.abs_diff(cand.turn_started_at_ms));
        }
        None
    };

    let pick_nearest = |candidates: &[SubagentSpawnCandidate],
                        used: &[bool],
                        used_ids: &HashSet<String>,
                        card: &CardMeta,
                        predicate: &dyn Fn(&SubagentSpawnCandidate, PromptMatch, Option<u64>) -> bool|
     -> Option<usize> {
        let mut best: Option<(u64, usize)> = None;
        for (ci, cand) in candidates.iter().enumerate() {
            if used[ci] || used_ids.contains(&cand.native_id) {
                continue;
            }
            let Some(pm) = basic_compatible(card, cand) else {
                continue;
            };
            let dist = time_distance(card, cand);
            if !predicate(cand, pm, dist) {
                continue;
            }
            let rank = dist.unwrap_or(u64::MAX);
            if best.is_none_or(|(best_rank, _)| rank < best_rank) {
                best = Some((rank, ci));
            }
        }
        best.map(|(_, ci)| ci)
    };

    let mut assigned: Vec<Option<usize>> = vec![None; unbound.len()];

    // 第一轮：最高置信度匹配（Prompt 精确/截断前缀一致 + 同轮用户输入一致 + 时间窗口 <= 120s），按最小时间差配对。
    for (ui, card) in unbound.iter().enumerate() {
        if let Some(ci) = pick_nearest(
            candidates,
            &used_candidates,
            &used_native_ids,
            card,
            &|cand, pm, dist| {
                matches!(pm, PromptMatch::Exact | PromptMatch::TruncatedPrefix)
                    && turn_text_matches(card, cand)
                    && dist.is_some_and(|d| d <= TIME_WINDOW_MS)
            },
        ) {
            used_candidates[ci] = true;
            used_native_ids.insert(candidates[ci].native_id.clone());
            assigned[ui] = Some(ci);
        }
    }

    // 第二轮：高置信度匹配（Prompt 精确/截断前缀一致 + 同轮用户输入或时间窗口吻合，且无跨长时段冲突 <= 600s），
    // 防止同模板截断前缀在实时尚未落盘时被更早轮次的历史子代理抢绑。
    for (ui, card) in unbound.iter().enumerate() {
        if assigned[ui].is_some() {
            continue;
        }
        if let Some(ci) = pick_nearest(
            candidates,
            &used_candidates,
            &used_native_ids,
            card,
            &|cand, pm, dist| {
                let time_close = dist.is_some_and(|d| d <= TIME_WINDOW_MS);
                let time_conflict = dist.is_some_and(|d| d > MAX_TIME_GAP_MS);
                matches!(pm, PromptMatch::Exact | PromptMatch::TruncatedPrefix)
                    && !time_conflict
                    && (turn_text_matches(card, cand) || time_close)
            },
        ) {
            used_candidates[ci] = true;
            used_native_ids.insert(candidates[ci].native_id.clone());
            assigned[ui] = Some(ci);
        }
    }

    // 第三轮：受控兜底：
    // - Exact Prompt + 同轮用户输入一致（兼容 WSL2 时钟漂移与 session/load 回放，仅在无歧义或按最近时间差匹配）；
    // - Exact/TruncatedPrefix + 无时间冲突（兼容纯图片/技能包装导致的用户文本差异）；
    // - Missing Prompt（精简夹具）仅在无时间冲突且用户输入或时间窗口吻合时承接；
    // - TooShort / Mismatch 严禁绑定。
    for (ui, card) in unbound.iter().enumerate() {
        if assigned[ui].is_some() {
            continue;
        }
        if let Some(ci) = pick_nearest(
            candidates,
            &used_candidates,
            &used_native_ids,
            card,
            &|cand, pm, dist| {
                let text_ok = turn_text_matches(card, cand);
                let time_close = dist.is_some_and(|d| d <= TIME_WINDOW_MS);
                let time_conflict = dist.is_some_and(|d| d > MAX_TIME_GAP_MS);
                match pm {
                    PromptMatch::Exact => text_ok || !time_conflict,
                    PromptMatch::TruncatedPrefix => !time_conflict,
                    PromptMatch::Missing => (text_ok && !time_conflict) || time_close,
                    PromptMatch::TooShort | PromptMatch::Mismatch => false,
                }
            },
        ) {
            used_candidates[ci] = true;
            used_native_ids.insert(candidates[ci].native_id.clone());
            assigned[ui] = Some(ci);
        }
    }

    let mut bound_positions = Vec::new();
    for (ui, maybe_ci) in assigned.into_iter().enumerate() {
        let Some(ci) = maybe_ci else {
            continue;
        };
        let card = &unbound[ui];
        let cand = &candidates[ci];
        let Some(item) = saved_turns
            .get_mut(card.turn_idx)
            .and_then(|t| t["items"].as_array_mut())
            .and_then(|items| items.get_mut(card.item_idx))
        else {
            continue;
        };
        item["_agySubagentNativeId"] = json!(cand.native_id);
        if matches!(
            cand.display_status.as_str(),
            "completed" | "failed" | "interrupted"
        ) {
            item["displayStatus"] = json!(cand.display_status);
            item["status"] = json!(match cand.display_status.as_str() {
                "failed" => "failed",
                "interrupted" => "interrupted",
                _ => "completed",
            });
        } else {
            // 修复历史已落盘但被旧版 finalize_turn_items 写成 status=completed + displayStatus=active 的分裂状态。
            item["displayStatus"] = json!("active");
            item["status"] = json!("inProgress");
            if let Some(obj) = item.as_object_mut() {
                if let Some(old_done) = obj.remove("completedAtMs")
                    && !obj.contains_key("_agySpawnCompletedAtMs")
                {
                    obj.insert("_agySpawnCompletedAtMs".to_owned(), old_done);
                }
            }
        }
        bound_positions.push((card.turn_idx, card.item_idx));
    }
    bound_positions
}

/// 在 `Conversation::sync_local_turns` 受保护前缀同步期间，从已解析的本地转录回填托管子代理卡片身份；
/// 优先使用 `LocalTranscript.subagent_spawns`（保留精确 `GENERIC Completed At` 时间戳），缺省回退至 `parsed_turns`。
pub(crate) fn sync_managed_turns_from_transcript(
    parent_native_id: &str,
    saved_turns: &mut [Value],
    parsed_turns: &[Value],
    transcript_spawns: &[SubagentSpawnCandidate],
    active_turn_id: Option<&str>,
) -> bool {
    if !turns_have_unbound_subagent_cards(saved_turns) {
        return false;
    }
    let fallback;
    let candidates = if !transcript_spawns.is_empty() {
        transcript_spawns
    } else {
        fallback = candidates_from_parsed_turns(parent_native_id, parsed_turns);
        &fallback
    };
    !bind_managed_turn_subagents(parent_native_id, saved_turns, candidates, active_turn_id)
        .is_empty()
}

/// 将核对后的子智能体真实状态（已完成/失败/已停止/执行中）回填到父会话正文的 `collabAgentToolCall` 卡片，
/// 避免未向父会话发回信或刚收尾的子智能体在父正文中长期停留“开始工作”。
pub(crate) fn reconcile_turn_subagent_cards(turns: &mut [Value], resolved: &[ResolvedSubagent]) {
    let _ = reconcile_turn_subagent_cards_with_changes(turns, resolved);
}

/// 子代理卡片终态核对结果：将“需要写盘持久化的字段变更（含静默对齐 completedAtMs）”
/// 与“需要通过 SSE 推送给前端的可见状态变更”解耦，避免老会话仅对齐时间戳时触发全历史 SSE 广播。
#[derive(Debug, Default)]
pub(crate) struct ReconcileSubagentCardsOutcome {
    pub persisted_any: bool,
    pub visible_changes: Vec<(usize, usize)>,
}

/// 同 `reconcile_turn_subagent_cards`，区分持久化变更与前端可见状态变更，
/// 供实时同步按需写盘并仅对真实可见状态跃迁向前端推送 `item/updated`。
pub(crate) fn reconcile_turn_subagent_cards_with_changes(
    turns: &mut [Value],
    resolved: &[ResolvedSubagent],
) -> ReconcileSubagentCardsOutcome {
    if resolved.is_empty() {
        return ReconcileSubagentCardsOutcome::default();
    }
    let by_native: std::collections::HashMap<&str, &ResolvedSubagent> = resolved
        .iter()
        .map(|item| (item.native_id.as_str(), item))
        .collect();
    let mut outcome = ReconcileSubagentCardsOutcome::default();
    for (turn_idx, turn) in turns.iter_mut().enumerate() {
        let Some(items) = turn["items"].as_array_mut() else {
            continue;
        };
        for (item_idx, item) in items.iter_mut().enumerate() {
            if item["type"] != "collabAgentToolCall" {
                continue;
            }
            let child_native = item["_agySubagentNativeId"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| {
                    item["agentThreadId"]
                        .as_str()
                        .and_then(parse_id)
                        .map(|(_, child)| child.to_owned())
                });
            let Some(child_native) = child_native else {
                continue;
            };
            let Some(info) = by_native.get(child_native.as_str()) else {
                continue;
            };
            let display_status = match info.outcome {
                Some("completed") => "completed",
                Some("failed") => "failed",
                Some("interrupted") => "interrupted",
                _ => "active",
            };
            let next_status = match display_status {
                "active" => "inProgress",
                "failed" => "failed",
                "interrupted" => "interrupted",
                _ => "completed",
            };
            let mut persisted_changed = false;
            let mut visible_changed = false;
            if item["displayStatus"].as_str() != Some(display_status) {
                item["displayStatus"] = json!(display_status);
                persisted_changed = true;
                visible_changed = true;
            }
            if item["status"].as_str() != Some(next_status) {
                item["status"] = json!(next_status);
                persisted_changed = true;
                visible_changed = true;
            }
            if display_status == "active" {
                // 活跃或续跑唤醒中的子代理不保留旧终态 completedAtMs，保持与前后端完成态判定一致。
                if let Some(obj) = item.as_object_mut()
                    && obj.remove("completedAtMs").is_some()
                {
                    persisted_changed = true;
                    visible_changed = true;
                }
            } else if let Some(done) = info.completed_at_ms {
                let existing_done = item["completedAtMs"].as_u64().unwrap_or(0);
                let effective_done = if existing_done > done && existing_done / 1000 == done / 1000 {
                    existing_done
                } else {
                    done
                };
                if item["completedAtMs"].as_u64() != Some(effective_done) {
                    item["completedAtMs"] = json!(effective_done);
                    persisted_changed = true;
                }
            }
            if persisted_changed {
                outcome.persisted_any = true;
            }
            if visible_changed {
                outcome.visible_changes.push((turn_idx, item_idx));
            }
        }
    }
    outcome
}

/// 扫描父会话内存 `turns` 中的实时 ACP 工具条目，提取尚未落盘或正在运行的子智能体。
pub(crate) fn collect_from_turns(
    parent_native_id: &str,
    turns: &[Value],
) -> Vec<DiscoveredSubagent> {
    let mut order: Vec<String> = Vec::new();
    let mut map: BTreeMap<String, DiscoveredSubagent> = BTreeMap::new();
    for turn in turns {
        let turn_ts = turn["turnStartedAtMs"]
            .as_u64()
            .or_else(|| turn["createdAt"].as_u64())
            .unwrap_or(0);
        for item in turn["items"].as_array().into_iter().flatten() {
            let item_type = item["type"].as_str().unwrap_or("");
            let tool = item["tool"].as_str().unwrap_or("");
            let item_ts = item["startedAtMs"]
                .as_u64()
                .or_else(|| item["completedAtMs"].as_u64())
                .unwrap_or(turn_ts);
            if item_type == "collabAgentToolCall" || (item_type == "dynamicToolCall" && tool == "invoke_subagent") {
                let child_native = item["_agySubagentNativeId"]
                    .as_str()
                    .filter(|s| valid_segment(s))
                    .map(str::to_owned)
                    .or_else(|| {
                        item["agentThreadId"]
                            .as_str()
                            .and_then(parse_id)
                            .map(|(_, c)| c.to_owned())
                    })
                    .or_else(|| {
                        item["result"]["text"]
                            .as_str()
                            .and_then(extract_created_subagent_id)
                    })
                    .or_else(|| {
                        item["_acpRawOutput"]
                            .as_str()
                            .and_then(extract_created_subagent_id)
                    });
                let Some(child_native) = child_native.filter(|c| c != parent_native_id) else {
                    continue;
                };
                let args = item.get("arguments").unwrap_or(&Value::Null);
                let name = item["displayName"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| display_name_from_args(args));
                let type_name = unwrap_arg_string(&args["TypeName"]).unwrap_or_default();
                let requested_model = unwrap_arg_string(&args["Model"])
                    .filter(|m| !m.eq_ignore_ascii_case("inherit"))
                    .unwrap_or_default();
                let rec = DiscoveredSubagent {
                    native_id: child_native.clone(),
                    parent_native_id: parent_native_id.to_owned(),
                    name,
                    type_name,
                    requested_model,
                    started_at_ms: item_ts,
                    last_activation_ms: item_ts,
                    fallback_updated_at_ms: 0,
                    activation_count: 1,
                    last_reply_ms: None,
                    reply_count: 0,
                    killed_at_ms: None,
                    spawn_failed: item["status"] == "failed",
                };
                if let Some(existing) = map.get_mut(&child_native) {
                    existing.merge_from(rec);
                } else {
                    order.push(child_native.clone());
                    map.insert(child_native, rec);
                }
            } else if item_type == "dynamicToolCall" && tool == "send_message" && item["status"] == "completed" {
                if let Some(recipient) = unwrap_arg_string(&item["arguments"]["Recipient"])
                    && let Some(rec) = map.get_mut(&recipient)
                {
                    let act = item["completedAtMs"].as_u64().unwrap_or(item_ts);
                    if act > rec.last_activation_ms {
                        rec.last_activation_ms = act;
                    }
                    rec.activation_count = rec.activation_count.saturating_add(1);
                    rec.spawn_failed = false;
                }
            } else if item_type == "dynamicToolCall" && tool == "manage_subagents" && item["status"] == "completed" {
                let action = unwrap_arg_string(&item["arguments"]["Action"])
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let kill_ts = item["completedAtMs"].as_u64().unwrap_or(item_ts).max(1);
                if action == "kill_all" {
                    for rec in map.values_mut() {
                        rec.killed_at_ms = Some(kill_ts);
                    }
                } else if action == "kill" {
                    for target in unwrap_arg_string_list(&item["arguments"]["ConversationIds"]) {
                        if let Some(rec) = map.get_mut(&target) {
                            rec.killed_at_ms = Some(kill_ts);
                        }
                    }
                }
            }
        }
    }
    order.into_iter().filter_map(|k| map.remove(&k)).collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
enum ChildTranscriptProbe {
    #[default]
    NotFound,
    Found,
    TooLarge,
    ReadError,
}

/// 子转录状态摘要（仅扫描单文件，不加载完整投影用于列表加速，但同时收集嵌套后代）。
#[derive(Debug, Default)]
struct ChildTranscriptSummary {
    probe: ChildTranscriptProbe,
    found: bool,
    had_corrupt_lines: bool,
    step0_sender: Option<String>,
    parent_message_count: u32,
    first_step_ts_ms: u64,
    last_step_ts_ms: u64,
    mtime_ms: u64,
    last_step_type: String,
    last_step_status: String,
    last_step_has_tools: bool,
    model: String,
    effort: String,
    token_usage: Value,
    nested_children: Vec<DiscoveredSubagent>,
}

fn inspect_child_transcript(
    gemini_root: &Path,
    child_native_id: &str,
    expected_parent_native_id: &str,
) -> ChildTranscriptSummary {
    let (path, mtime_ms, _len) =
        match local_store::probe_local_transcript_file(gemini_root, child_native_id) {
            local_store::TranscriptProbe::Found(path, mtime_ms, len) => (path, mtime_ms, len),
            local_store::TranscriptProbe::NotFound => return ChildTranscriptSummary::default(),
            local_store::TranscriptProbe::TooLarge => {
                return ChildTranscriptSummary {
                    probe: ChildTranscriptProbe::TooLarge,
                    ..ChildTranscriptSummary::default()
                };
            }
        };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return ChildTranscriptSummary {
            probe: ChildTranscriptProbe::ReadError,
            ..ChildTranscriptSummary::default()
        };
    };
    let mut summary = ChildTranscriptSummary {
        probe: ChildTranscriptProbe::Found,
        found: true,
        mtime_ms,
        token_usage: Value::Null,
        ..ChildTranscriptSummary::default()
    };
    let mut observer = SubagentObserver::default();
    let mut dummy_turns = Vec::new();
    let mut cumulative_in = 0u64;
    let mut cumulative_cached = 0u64;
    let mut cumulative_out = 0u64;
    let mut cumulative_thought = 0u64;

    for raw in text.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            summary.had_corrupt_lines = true;
            observer.interrupt();
            continue;
        };
        let ts_ms = entry["created_at"]
            .as_str()
            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
            .unwrap_or(0);
        if summary.first_step_ts_ms == 0 && ts_ms > 0 {
            summary.first_step_ts_ms = ts_ms;
        }
        if ts_ms > 0 {
            summary.last_step_ts_ms = ts_ms;
        }
        let entry_type = entry["type"].as_str().unwrap_or("");
        let source = entry["source"].as_str().unwrap_or("");
        let status = entry["status"].as_str().unwrap_or("");
        if entry_type == "SYSTEM_MESSAGE"
            && source == "SYSTEM"
            && let Some((_, sender, _)) = parse_system_message_envelope(
                entry["content"].as_str().unwrap_or(""),
                entry_content_truncated(&entry),
            )
        {
            if summary.step0_sender.is_none() {
                summary.step0_sender = Some(sender.clone());
            }
            if sender == expected_parent_native_id {
                summary.parent_message_count = summary.parent_message_count.saturating_add(1);
            }
        }
        if entry_type == "PLANNER_RESPONSE" {
            if let Some(raw_model) = entry["model"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                let (base, effort) = local_store::split_model_effort(raw_model);
                summary.model = base;
                if !effort.is_empty() {
                    summary.effort = effort;
                }
            }
            let uncached = entry["input_tokens"].as_u64().unwrap_or(0);
            let cached = entry["cache_read_tokens"].as_u64().unwrap_or(0);
            let out = entry["output_tokens"].as_u64().unwrap_or(0);
            let thought = entry["thinking_tokens"]
                .as_u64()
                .or_else(|| entry["thought_tokens"].as_u64())
                .unwrap_or(0);
            let step_in = uncached.saturating_add(cached);
            let step_total = step_in.saturating_add(out);
            if step_total > 0 {
                cumulative_in = cumulative_in.saturating_add(step_in);
                cumulative_cached = cumulative_cached.saturating_add(cached);
                cumulative_out = cumulative_out.saturating_add(out);
                cumulative_thought = cumulative_thought.saturating_add(thought);
                let cumulative_total = cumulative_in.saturating_add(cumulative_out);
                summary.token_usage = json!({
                    "last": {
                        "totalTokens": step_total,
                        "inputTokens": step_in,
                        "uncachedInputTokens": uncached,
                        "cachedInputTokens": cached,
                        "outputTokens": out,
                        "reasoningOutputTokens": thought,
                    },
                    "total": {
                        "totalTokens": cumulative_total,
                        "inputTokens": cumulative_in,
                        "cachedInputTokens": cumulative_cached,
                        "outputTokens": cumulative_out,
                        "reasoningOutputTokens": cumulative_thought,
                    }
                });
            }
        }
        summary.last_step_type = entry_type.to_owned();
        summary.last_step_status = status.to_owned();
        summary.last_step_has_tools = entry["tool_calls"]
            .as_array()
            .is_some_and(|calls| !calls.is_empty());
        observer.observe(child_native_id, &entry, ts_ms, &mut dummy_turns);
    }
    summary.nested_children = observer.into_discovered();
    summary
}

#[derive(Debug, Clone)]
pub(crate) struct ResolvedSubagent {
    thread_id: String,
    parent_thread_id: String,
    native_id: String,
    parent_native_id: String,
    name: String,
    model: String,
    effort: String,
    status: &'static str,
    outcome: Option<&'static str>,
    started_at_ms: u64,
    updated_at_ms: u64,
    completed_at_ms: Option<u64>,
    elapsed_ms: u64,
    token_usage: Value,
}

impl ResolvedSubagent {
    #[cfg(test)]
    pub(crate) fn test_sentinel(
        parent_thread_id: &str,
        parent_native_id: &str,
        status: &'static str,
        outcome: Option<&'static str>,
    ) -> Self {
        Self {
            thread_id: format!("{parent_thread_id}-sub-sentinel"),
            parent_thread_id: parent_thread_id.to_owned(),
            native_id: "sentinel-child".to_owned(),
            parent_native_id: parent_native_id.to_owned(),
            name: "测试子代理".to_owned(),
            model: "gemini-4-neon".to_owned(),
            effort: "high".to_owned(),
            status,
            outcome,
            started_at_ms: 1_700_000_000_000,
            updated_at_ms: 1_700_000_001_000,
            completed_at_ms: outcome.map(|_| 1_700_000_002_000),
            elapsed_ms: 1_000,
            token_usage: Value::Null,
        }
    }

    fn to_list_item(&self) -> Value {
        let mut item = json!({
            "id": self.thread_id,
            "nativeId": self.native_id,
            "parentThreadId": self.parent_thread_id,
            "name": self.name,
            "status": self.status,
            "outcome": self.outcome,
            "ephemeral": false,
            "startedAtMs": self.started_at_ms,
            "updatedAtMs": self.updated_at_ms,
            "elapsedMs": self.elapsed_ms,
        });
        if let Some(done) = self.completed_at_ms {
            item["completedAtMs"] = json!(done);
        }
        if !self.model.is_empty() {
            item["model"] = json!(self.model);
        }
        if !self.effort.is_empty() {
            item["reasoningEffort"] = json!(self.effort);
        }
        item
    }
}

#[derive(Clone)]
pub(crate) struct ResolvedDiscovery {
    pub(crate) resolved: Vec<ResolvedSubagent>,
    pub(crate) complete: bool,
    pub(crate) error: Option<String>,
}

impl ResolvedDiscovery {
    pub(crate) fn has_live_subagents(&self) -> bool {
        // evaluate_child_status 仅返回 "active"(outcome=None) 与 "idle"(outcome=Some)；
        // 只要存在尚未落定 outcome 或状态非 idle 的子智能体，即视为活跃态并走短 TTL。
        self.resolved
            .iter()
            .any(|item| item.outcome.is_none() || item.status != "idle")
    }
}

/// 计算父会话内存轮次中所有子智能体相关条目的轻量签名，
/// 覆盖 `collect_from_turns` 实际读取的全部 AGY 字段，防止活跃同轮内 ACP 更新内存态但父转录未刷盘时误命中旧缓存。
pub(super) fn turns_subagent_signature(turns: &[Value]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    turns.len().hash(&mut hasher);
    for turn in turns {
        let Some(items) = turn["items"].as_array() else {
            continue;
        };
        let turn_ts = turn["turnStartedAtMs"]
            .as_u64()
            .or_else(|| turn["createdAt"].as_u64())
            .unwrap_or(0);
        for item in items {
            let item_type = item["type"].as_str().unwrap_or("");
            let tool = item["tool"].as_str().unwrap_or("");
            let is_subagent_related = item_type == "collabAgentToolCall"
                || matches!(
                    tool,
                    "invoke_subagent" | "send_message" | "manage_subagents" | "run_workflow"
                );
            if !is_subagent_related {
                continue;
            }
            turn_ts.hash(&mut hasher);
            item["id"].as_str().unwrap_or("").hash(&mut hasher);
            item_type.hash(&mut hasher);
            tool.hash(&mut hasher);
            item["status"]
                .as_str()
                .or_else(|| item["status"]["type"].as_str())
                .unwrap_or("")
                .hash(&mut hasher);
            item["displayStatus"].as_str().unwrap_or("").hash(&mut hasher);
            item["displayName"].as_str().unwrap_or("").hash(&mut hasher);
            item["_agySubagentNativeId"].as_str().unwrap_or("").hash(&mut hasher);
            item["agentThreadId"].as_str().unwrap_or("").hash(&mut hasher);
            item["startedAtMs"].as_u64().unwrap_or(0).hash(&mut hasher);
            item["completedAtMs"].as_u64().unwrap_or(0).hash(&mut hasher);
            item["result"]["text"].as_str().unwrap_or("").hash(&mut hasher);
            item["_acpRawOutput"].as_str().unwrap_or("").hash(&mut hasher);
            if let Some(args) = item.get("arguments").filter(|v| v.is_object()) {
                unwrap_arg_string(&args["Role"]).hash(&mut hasher);
                unwrap_arg_string(&args["role"]).hash(&mut hasher);
                unwrap_arg_string(&args["TypeName"]).hash(&mut hasher);
                unwrap_arg_string(&args["typeName"]).hash(&mut hasher);
                unwrap_arg_string(&args["Model"]).hash(&mut hasher);
                unwrap_arg_string(&args["model"]).hash(&mut hasher);
                unwrap_arg_string(&args["Recipient"]).hash(&mut hasher);
                unwrap_arg_string(&args["Action"]).hash(&mut hasher);
                unwrap_arg_string_list(&args["ConversationIds"]).hash(&mut hasher);
            }
            if let Some(ids) = item["receiverThreadIds"].as_array() {
                ids.len().hash(&mut hasher);
                for id in ids {
                    id.as_str().unwrap_or("").hash(&mut hasher);
                }
            }
            if let Some(states) = item["agentsStates"].as_object() {
                states.len().hash(&mut hasher);
                let mut pairs: Vec<(&str, &str)> = states
                    .iter()
                    .map(|(k, v)| (k.as_str(), v["status"].as_str().unwrap_or("")))
                    .collect();
                pairs.sort_unstable();
                for (k, st) in pairs {
                    k.hash(&mut hasher);
                    st.hash(&mut hasher);
                }
            }
            if let Some(content) = item["contentItems"].as_array() {
                content.len().hash(&mut hasher);
            }
        }
    }
    hasher.finish()
}

fn summary_covers_latest_activation(
    rec: &DiscoveredSubagent,
    summary: &ChildTranscriptSummary,
) -> bool {
    if !summary.found {
        return false;
    }
    let last_ts = summary.last_step_ts_ms.max(summary.mtime_ms);
    if rec.last_activation_ms > 0 && last_ts < rec.last_activation_ms {
        return false;
    }
    // 同一秒内向子智能体续发 send_message 时，仅靠 1 秒精度时间戳无法区分旧终态与新终态；
    // 每次父级激活都会在子转录中落盘一条来自 parent_native_id 的 SYSTEM_MESSAGE，必须确认该轮已到达。
    if rec.activation_count > 1 && summary.parent_message_count < rec.activation_count {
        return false;
    }
    true
}

fn parent_reply_covers_latest_activation(rec: &DiscoveredSubagent) -> Option<u64> {
    let reply = rec.last_reply_ms?;
    if reply > rec.last_activation_ms {
        return Some(reply);
    }
    if reply == rec.last_activation_ms
        && (rec.activation_count <= 1 || rec.reply_count >= rec.activation_count)
    {
        return Some(reply);
    }
    None
}

fn needs_occupancy_check(
    rec: &DiscoveredSubagent,
    summary: &ChildTranscriptSummary,
    parent_active: bool,
) -> bool {
    if parent_active {
        return false;
    }
    if rec.killed_at_ms.is_some_and(|k| k >= rec.last_activation_ms) || rec.spawn_failed {
        return false;
    }
    if parent_reply_covers_latest_activation(rec).is_some() {
        return false;
    }
    if summary_covers_latest_activation(rec, summary)
        && ((summary.last_step_type == "PLANNER_RESPONSE"
            && summary.last_step_status == "DONE"
            && !summary.last_step_has_tools)
            || summary.last_step_type == "ERROR_MESSAGE"
            || matches!(
                summary.last_step_status.as_str(),
                "ERROR" | "FAILED" | "CANCELED" | "CANCELLED" | "INTERRUPTED"
            ))
    {
        return false;
    }
    true
}

fn evaluate_child_status(
    rec: &DiscoveredSubagent,
    summary: &ChildTranscriptSummary,
    parent_active: bool,
    child_occupied: bool,
    now: u64,
) -> (&'static str, Option<&'static str>, Option<u64>) {
    // 1) 父会话明确执行了 manage_subagents kill / kill_all 且晚于最后一次激活。
    if let Some(killed) = rec.killed_at_ms
        && killed >= rec.last_activation_ms
    {
        return ("idle", Some("interrupted"), Some(killed));
    }
    if rec.spawn_failed {
        let at = rec.started_at_ms.max(summary.last_step_ts_ms);
        return ("idle", Some("failed"), (at > 0).then_some(at));
    }

    // 2) 子转录文件本身呈现明确终态（实测正常完成均以无 tool_calls 的 PLANNER_RESPONSE DONE 收尾）。
    if summary_covers_latest_activation(rec, summary) {
        let last_ts = summary.last_step_ts_ms.max(summary.mtime_ms);
        if summary.last_step_type == "PLANNER_RESPONSE"
            && summary.last_step_status == "DONE"
            && !summary.last_step_has_tools
        {
            let done = if summary.last_step_ts_ms > 0 {
                summary.last_step_ts_ms
            } else {
                summary.mtime_ms
            };
            return ("idle", Some("completed"), (done > 0).then_some(done));
        }
        if summary.last_step_type == "ERROR_MESSAGE"
            || matches!(summary.last_step_status.as_str(), "ERROR" | "FAILED")
        {
            return ("idle", Some("failed"), (last_ts > 0).then_some(last_ts));
        }
        if matches!(
            summary.last_step_status.as_str(),
            "CANCELED" | "CANCELLED" | "INTERRUPTED"
        ) {
            return ("idle", Some("interrupted"), (last_ts > 0).then_some(last_ts));
        }
    }

    // 3) 子智能体已向父会话发回消息且父会话未再续发。
    if let Some(reply) = parent_reply_covers_latest_activation(rec) {
        return ("idle", Some("completed"), Some(reply));
    }

    // 4) 无明确终态时：仅当父会话仍在运行或子会话文件被真实进程占用才视为执行中，避免残留僵尸计时条目。
    if parent_active || child_occupied {
        return ("active", None, None);
    }

    let fallback_done = summary
        .last_step_ts_ms
        .max(summary.mtime_ms)
        .max(rec.last_activation_ms)
        .min(now);
    (
        "idle",
        Some("interrupted"),
        (fallback_done > 0).then_some(fallback_done),
    )
}

struct ScannedSubagent {
    thread_id: String,
    parent_thread_id: String,
    rec: DiscoveredSubagent,
    summary: ChildTranscriptSummary,
    needs_occupancy: bool,
}

struct ScannedDiscovery {
    entries: Vec<ScannedSubagent>,
    complete: bool,
    error: Option<String>,
    needs_wsl_workflow_discovery: bool,
}

fn note_incomplete(complete: &mut bool, error: &mut Option<String>, reason: impl Into<String>) {
    *complete = false;
    if error.is_none() {
        *error = Some(reason.into());
    }
}

/// 当父会话同时存在 `/rewind` 已回退分支和生效分支中的 `run_workflow` 调用时，
/// 结合子会话创建时间与最近前置 `run_workflow` 调用归属判定该 workflow 子会话是否属于已回退分支，避免回退后复活或误杀有效子代理。
fn is_workflow_child_rewound(child_ts: u64, workflow_events: &[(u64, bool)]) -> bool {
    if child_ts == 0 || !workflow_events.iter().any(|(_, active)| !active) {
        return false;
    }
    // 若生效分支存在缺时间戳的 run_workflow 事件，无法安全建立时间截断界，保守不排除。
    if workflow_events.iter().any(|&(ts, active)| active && ts == 0) {
        return false;
    }
    const SLACK_MS: u64 = 2_000;
    let earliest_active = workflow_events
        .iter()
        .filter(|&&(ts, active)| active && ts > 0)
        .map(|&(ts, _)| ts)
        .min();
    if let Some(first_active) = earliest_active
        && child_ts.saturating_add(SLACK_MS) < first_active
    {
        return true;
    }
    // 原生 conversation_summaries.db 未记录父分支或触发 step_index，且父内存 startedAtMs（毫秒）
    // 与原生转录 created_at（秒级）存在天然时钟粒度差；因此同时计算最近前置事件 `best_before` 与
    // 容差窗内最近后置事件 `earliest_after`：当旧回退事件与刚触发的新生效事件夹住 `child_ts` 时
    // 按时间距离择近判定，避免几分钟前的历史回退事件架空 2s 容差窗误杀新启动的有效子代理。
    let mut best_before: Option<(u64, bool)> = None;
    for &(ts, active) in workflow_events {
        if ts == 0 || ts > child_ts {
            continue;
        }
        match best_before {
            None => best_before = Some((ts, active)),
            Some((best_ts, best_active)) => {
                if ts > best_ts || (ts == best_ts && active && !best_active) {
                    best_before = Some((ts, active));
                }
            }
        }
    }
    let mut earliest_after: Option<(u64, bool)> = None;
    for &(ts, active) in workflow_events {
        if ts <= child_ts || ts > child_ts.saturating_add(SLACK_MS) {
            continue;
        }
        match earliest_after {
            None => earliest_after = Some((ts, active)),
            Some((best_ts, best_active)) => {
                if ts < best_ts || (ts == best_ts && active && !best_active) {
                    earliest_after = Some((ts, active));
                }
            }
        }
    }
    match (best_before, earliest_after) {
        (Some((_, true)), _) => false,
        (Some((before_ts, false)), Some((after_ts, true))) => {
            child_ts.saturating_sub(before_ts) <= after_ts.saturating_sub(child_ts)
        }
        (Some((_, false)), _) => true,
        (None, Some((_, active))) => !active,
        (None, None) => false,
    }
}

#[cfg_attr(not(test), allow(dead_code))]
fn scan_parent_subagents(
    root_parent_thread_id: &str,
    root_parent_native_id: &str,
    parent_turns: &[Value],
    gemini_root: Option<&Path>,
    parent_active: bool,
) -> ScannedDiscovery {
    scan_parent_subagents_with_options(
        root_parent_thread_id,
        root_parent_native_id,
        parent_turns,
        gemini_root,
        parent_active,
        true,
        None,
    )
}

fn scan_parent_subagents_with_options(
    root_parent_thread_id: &str,
    root_parent_native_id: &str,
    parent_turns: &[Value],
    gemini_root: Option<&Path>,
    parent_active: bool,
    is_local: bool,
    preloaded_summary_children: Option<&BTreeMap<String, Vec<(String, String, u64)>>>,
) -> ScannedDiscovery {
    let mut initial_order: Vec<String> = Vec::new();
    let mut initial_map: BTreeMap<String, DiscoveredSubagent> = BTreeMap::new();
    let mut rewound_child_ids: HashSet<String> = HashSet::new();
    let mut workflow_events: Vec<(u64, bool)> = Vec::new();
    let mut has_run_workflow = false;
    for turn in parent_turns {
        let turn_ts = turn["turnStartedAtMs"]
            .as_u64()
            .or_else(|| turn["createdAt"].as_u64())
            .unwrap_or(0);
        if let Some(items) = turn["items"].as_array() {
            for item in items {
                if item["type"] == "dynamicToolCall" && item["tool"].as_str() == Some("run_workflow")
                {
                    has_run_workflow = true;
                    let ts = item["startedAtMs"].as_u64().unwrap_or(turn_ts);
                    workflow_events.push((ts, true));
                }
            }
        }
    }
    let mut complete = true;
    let mut error: Option<String> = None;
    let mut needs_wsl_workflow_discovery = false;

    // 先从父会话本地转录提取全历史（含更早轮次），再合并内存实时轮次（覆盖尚未落盘的最新子智能体）。
    match gemini_root {
        None => {
            note_incomplete(
                &mut complete,
                &mut error,
                "无法定位此 AGY 实例的本地转录目录，子智能体列表可能不完整",
            );
        }
        Some(root) => match local_store::probe_local_transcript_file(root, root_parent_native_id) {
            local_store::TranscriptProbe::NotFound => {}
            local_store::TranscriptProbe::TooLarge => {
                note_incomplete(
                    &mut complete,
                    &mut error,
                    "主会话本地转录超过 32 MiB 读取上限，子智能体列表可能不完整",
                );
            }
            local_store::TranscriptProbe::Found(path, _, _) => match std::fs::read_to_string(&path) {
                Err(_) => {
                    note_incomplete(
                        &mut complete,
                        &mut error,
                        "读取主会话本地转录失败，子智能体列表可能不完整",
                    );
                }
                Ok(text) => {
                    let mut observer = SubagentObserver::default();
                    let mut dummy_turns = Vec::new();
                    let mut had_corrupt = false;
                    // 与本地转录历史投影一致采用 collect_transcript_branches，/rewind 后不再列出被回退分支的幽灵子代理，
                    // 同时记录失效分支的子代理 ID 与 run_workflow 时间点，防止后续合并摘要库子会话时把已回退子代理复活。
                    let branches = local_store::collect_transcript_branches(&text);
                    for row in branches.active {
                        let Some((_, entry)) = row else {
                            had_corrupt = true;
                            observer.interrupt();
                            continue;
                        };
                        let ts_ms = entry["created_at"]
                            .as_str()
                            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
                            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                            .unwrap_or(0);
                        if entry["type"] == "PLANNER_RESPONSE"
                            && entry["tool_calls"].as_array().is_some_and(|calls| {
                                calls
                                    .iter()
                                    .any(|call| call["name"].as_str().map(str::trim) == Some("run_workflow"))
                            })
                        {
                            has_run_workflow = true;
                            workflow_events.push((ts_ms, true));
                        }
                        observer.observe(root_parent_native_id, &entry, ts_ms, &mut dummy_turns);
                    }
                    for rewound_branch in branches.rewound {
                        let mut rewound_obs = SubagentObserver::default();
                        let mut rewound_dummy = Vec::new();
                        let mut branch_ts = 0u64;
                        for row in rewound_branch {
                            let Some((_, entry)) = row else {
                                rewound_obs.interrupt();
                                continue;
                            };
                            let ts_ms = entry["created_at"]
                                .as_str()
                                .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
                                .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                                .unwrap_or(0);
                            if ts_ms > 0 {
                                branch_ts = if branch_ts == 0 { ts_ms } else { branch_ts.min(ts_ms) };
                            }
                            if entry["type"] == "PLANNER_RESPONSE"
                                && entry["tool_calls"].as_array().is_some_and(|calls| {
                                    calls.iter().any(|call| {
                                        call["name"].as_str().map(str::trim) == Some("run_workflow")
                                    })
                                })
                            {
                                workflow_events.push((if ts_ms > 0 { ts_ms } else { branch_ts }, false));
                            }
                            rewound_obs.observe(root_parent_native_id, &entry, ts_ms, &mut rewound_dummy);
                        }
                        for rec in rewound_obs.into_discovered() {
                            rewound_child_ids.insert(rec.native_id);
                        }
                    }
                    if had_corrupt {
                        note_incomplete(
                            &mut complete,
                            &mut error,
                            "主会话本地转录包含无法解析的记录，子智能体列表可能不完整",
                        );
                    }
                    for rec in observer.into_discovered() {
                        if !initial_map.contains_key(&rec.native_id) {
                            initial_order.push(rec.native_id.clone());
                        }
                        initial_map
                            .entry(rec.native_id.clone())
                            .and_modify(|existing| existing.merge_from(rec.clone()))
                            .or_insert(rec);
                    }
                }
            },
        },
    }

    for rec in collect_from_turns(root_parent_native_id, parent_turns) {
        if !initial_map.contains_key(&rec.native_id) {
            initial_order.push(rec.native_id.clone());
        }
        initial_map
            .entry(rec.native_id.clone())
            .and_modify(|existing| existing.merge_from(rec.clone()))
            .or_insert(rec);
    }

    let lookup_summary_children = |parent_id: &str,
                                   needs_wsl: &mut bool,
                                   complete: &mut bool,
                                   error: &mut Option<String>|
     -> Vec<(String, String, u64)> {
        if let Some(preloaded) = preloaded_summary_children {
            return preloaded.get(parent_id).cloned().unwrap_or_default();
        }
        if !is_local {
            *needs_wsl = true;
            return Vec::new();
        }
        match gemini_root {
            Some(root) => {
                let res = local_store::find_summary_children(root, parent_id);
                if res.incomplete {
                    note_incomplete(
                        complete,
                        error,
                        "部分摘要库暂时不可读，Workflow 子智能体列表可能不完整",
                    );
                }
                res.children
            }
            None => Vec::new(),
        }
    };

    // agy 1.5.22 将 `run_workflow` 子会话通过 `parent_conversation_id` 关联到父会话摘要库；
    // 当活跃父会话包含 `run_workflow` 调用时，只读补齐未在 `invoke_subagent` 出现且未被 `/rewind` 回退的 workflow 子会话。
    // 注意：workflow 子代理的 started_at_ms / last_activation_ms 置 0，仅保留 fallback_updated_at_ms 作为缺转录兜底，
    // 避免摘要库晚于末步落盘的 last_modified_time 破坏 summary_covers_latest_activation 或令耗时恒为 0ms。
    if has_run_workflow {
        for (child_native, title, updated_at_ms) in lookup_summary_children(
            root_parent_native_id,
            &mut needs_wsl_workflow_discovery,
            &mut complete,
            &mut error,
        ) {
            if !valid_segment(&child_native)
                || child_native == root_parent_native_id
                || initial_map.contains_key(&child_native)
                || rewound_child_ids.contains(&child_native)
            {
                continue;
            }
            let display_name = if !title.trim().is_empty() {
                title
            } else {
                "Workflow 子智能体".to_owned()
            };
            initial_order.push(child_native.clone());
            initial_map.insert(
                child_native.clone(),
                DiscoveredSubagent {
                    native_id: child_native,
                    parent_native_id: root_parent_native_id.to_owned(),
                    name: display_name,
                    type_name: "workflow".to_owned(),
                    requested_model: String::new(),
                    started_at_ms: 0,
                    last_activation_ms: 0,
                    fallback_updated_at_ms: updated_at_ms,
                    activation_count: 1,
                    last_reply_ms: None,
                    reply_count: 0,
                    killed_at_ms: None,
                    spawn_failed: false,
                },
            );
        }
    }

    let mut visited: HashSet<String> = HashSet::new();
    visited.insert(root_parent_native_id.to_owned());

    let mut queue: std::collections::VecDeque<(DiscoveredSubagent, usize)> = initial_order
        .into_iter()
        .filter_map(|k| initial_map.remove(&k))
        .map(|rec| (rec, 0usize))
        .collect();

    let mut entries = Vec::new();
    while let Some((rec, depth)) = queue.pop_front() {
        if entries.len() >= MAX_DESCENDANT_COUNT || !visited.insert(rec.native_id.clone()) {
            continue;
        }
        let Some(tid) = child_id(root_parent_thread_id, &rec.native_id) else {
            continue;
        };
        let parent_tid = if rec.parent_native_id == root_parent_native_id {
            root_parent_thread_id.to_owned()
        } else {
            child_id(root_parent_thread_id, &rec.parent_native_id)
                .unwrap_or_else(|| root_parent_thread_id.to_owned())
        };
        let mut summary = gemini_root
            .map(|root| inspect_child_transcript(root, &rec.native_id, &rec.parent_native_id))
            .unwrap_or_default();

        if rec.type_name == "workflow" {
            // 摘要库残留行或空会话在父空闲后若仍无在盘转录文件，点击详情会直接 404，不展示为幽灵子代理。
            if matches!(summary.probe, ChildTranscriptProbe::NotFound) && !parent_active {
                continue;
            }
            if depth == 0 {
                let child_ts = if summary.first_step_ts_ms > 0 {
                    summary.first_step_ts_ms
                } else if summary.last_step_ts_ms > 0 {
                    summary.last_step_ts_ms
                } else {
                    rec.fallback_updated_at_ms
                };
                if is_workflow_child_rewound(child_ts, &workflow_events) {
                    continue;
                }
            }
        }

        match summary.probe {
            ChildTranscriptProbe::TooLarge => {
                note_incomplete(
                    &mut complete,
                    &mut error,
                    "部分子智能体本地转录超过 32 MiB 读取上限，状态或嵌套后代可能不完整",
                );
            }
            ChildTranscriptProbe::ReadError => {
                note_incomplete(
                    &mut complete,
                    &mut error,
                    "读取部分子智能体本地转录失败，状态或嵌套后代可能不完整",
                );
            }
            ChildTranscriptProbe::Found if summary.had_corrupt_lines => {
                note_incomplete(
                    &mut complete,
                    &mut error,
                    "部分子智能体本地转录包含无法解析的记录，状态可能不完整",
                );
            }
            _ => {}
        }

        if depth + 1 < MAX_DESCENDANT_DEPTH {
            for nested in std::mem::take(&mut summary.nested_children) {
                if !visited.contains(&nested.native_id) {
                    queue.push_back((nested, depth + 1));
                }
            }
            if rec.type_name == "workflow" {
                for (child_native, title, updated_at_ms) in lookup_summary_children(
                    &rec.native_id,
                    &mut needs_wsl_workflow_discovery,
                    &mut complete,
                    &mut error,
                ) {
                    if valid_segment(&child_native)
                        && !visited.contains(&child_native)
                        && !rewound_child_ids.contains(&child_native)
                    {
                        queue.push_back((
                            DiscoveredSubagent {
                                native_id: child_native,
                                parent_native_id: rec.native_id.clone(),
                                name: if !title.trim().is_empty() {
                                    title
                                } else {
                                    "Workflow 子智能体".to_owned()
                                },
                                type_name: "workflow".to_owned(),
                                requested_model: String::new(),
                                started_at_ms: 0,
                                last_activation_ms: 0,
                                fallback_updated_at_ms: updated_at_ms,
                                activation_count: 1,
                                last_reply_ms: None,
                                reply_count: 0,
                                killed_at_ms: None,
                                spawn_failed: false,
                            },
                            depth + 1,
                        ));
                    }
                }
            }
        }
        let needs_occupancy = needs_occupancy_check(&rec, &summary, parent_active);
        entries.push(ScannedSubagent {
            thread_id: tid,
            parent_thread_id: parent_tid,
            rec,
            summary,
            needs_occupancy,
        });
    }

    ScannedDiscovery {
        entries,
        complete,
        error,
        needs_wsl_workflow_discovery,
    }
}

fn finalize_scanned_subagents(
    entries: Vec<ScannedSubagent>,
    parent_active: bool,
    occupancy: &BTreeMap<String, bool>,
) -> Vec<ResolvedSubagent> {
    let now = now_ms();
    entries
        .into_iter()
        .map(|entry| {
            let child_occupied = occupancy.get(&entry.rec.native_id).copied().unwrap_or(false);
            let (status, outcome, completed_at_ms) =
                evaluate_child_status(&entry.rec, &entry.summary, parent_active, child_occupied, now);
            let started_at_ms = if entry.rec.started_at_ms > 0 {
                entry.rec.started_at_ms
            } else {
                entry.summary.first_step_ts_ms
            };
            let updated_at_ms = completed_at_ms
                .unwrap_or(0)
                .max(entry.summary.last_step_ts_ms)
                .max(entry.summary.mtime_ms)
                .max(started_at_ms)
                .max(entry.rec.fallback_updated_at_ms);
            let end_for_elapsed = completed_at_ms.unwrap_or(now);
            let elapsed_ms = if started_at_ms > 0 {
                end_for_elapsed.saturating_sub(started_at_ms)
            } else {
                0
            };
            let model = if !entry.summary.model.is_empty() {
                entry.summary.model
            } else {
                entry.rec.requested_model
            };
            ResolvedSubagent {
                thread_id: entry.thread_id,
                parent_thread_id: entry.parent_thread_id,
                native_id: entry.rec.native_id,
                parent_native_id: entry.rec.parent_native_id,
                name: if entry.rec.name.is_empty() {
                    "子智能体".to_owned()
                } else {
                    entry.rec.name
                },
                model,
                effort: entry.summary.effort,
                status,
                outcome,
                started_at_ms,
                updated_at_ms,
                completed_at_ms,
                elapsed_ms,
                token_usage: entry.summary.token_usage,
            }
        })
        .collect()
}

impl Antigravity {
    async fn query_subagent_occupancy(
        &self,
        config: &super::acp::EnvConfig,
        gemini_root: Option<&Path>,
        native_ids: Vec<String>,
    ) -> Option<BTreeMap<String, bool>> {
        if native_ids.is_empty() {
            return Some(BTreeMap::new());
        }
        if config.is_local() {
            let root = gemini_root?.to_path_buf();
            tokio::task::spawn_blocking(move || local_store::local_session_occupancy(&root, &native_ids))
                .await
                .ok()
        } else {
            let mut out = BTreeMap::new();
            for chunk in native_ids.chunks(128) {
                let states = self.wsl_occupancy_detailed(config, chunk).await?;
                out.extend(states.into_iter().map(|(id, hit)| (id, hit.is_some())));
            }
            Some(out)
        }
    }

    async fn cached_subagent_discovery(
        &self,
        parent_id: &str,
        parent_native_id: &str,
        parent_turn_count: usize,
        parent_active: bool,
        transcript_sig: Option<(u64, u64)>,
        summary_db_sig: u64,
        memory_subagents_sig: u64,
    ) -> Option<ResolvedDiscovery> {
        let mut cache = self.subagent_discovery_cache.lock().await;
        let entry = cache.get_mut(parent_id)?;
        if entry.parent_native_id == parent_native_id
            && entry.parent_turn_count == parent_turn_count
            && entry.parent_active == parent_active
            && entry.transcript_sig == transcript_sig
            && entry.summary_db_sig == summary_db_sig
            && entry.memory_subagents_sig == memory_subagents_sig
            && entry.discovery.complete
        {
            // 活跃父会话、父转录未落盘或存在运行中子代理时仅走 1500ms 短 TTL；
            // 即使空闲全终态也设 15s 有限 TTL，避免子转录滞后刷盘导致终态长期滞后。
            let ttl = if parent_active
                || transcript_sig.is_none()
                || entry.discovery.has_live_subagents()
            {
                std::time::Duration::from_millis(1500)
            } else {
                std::time::Duration::from_secs(15)
            };
            if entry.created_at.elapsed() < ttl {
                entry.last_accessed_at = std::time::Instant::now();
                return Some(entry.discovery.clone());
            }
        }
        None
    }

    pub(super) async fn discover_resolved_subagents(
        &self,
        c: &Conversation,
        gemini_root_override: Option<PathBuf>,
    ) -> anyhow::Result<ResolvedDiscovery> {
        struct SubagentInflightGuard<'a> {
            map: &'a std::sync::Mutex<
                std::collections::HashMap<String, (u64, tokio::sync::watch::Receiver<bool>)>,
            >,
            key: String,
            token: u64,
            tx: tokio::sync::watch::Sender<bool>,
        }
        impl Drop for SubagentInflightGuard<'_> {
            fn drop(&mut self) {
                if let Ok(mut guard) = self.map.lock()
                    && guard.get(&self.key).is_some_and(|(t, _)| *t == self.token)
                {
                    guard.remove(&self.key);
                }
                let _ = self.tx.send(true);
            }
        }

        let use_cache = gemini_root_override.is_none();
        let is_local = c.config.is_local() || gemini_root_override.is_some();
        let gemini_root = match gemini_root_override {
            Some(root) => Some(root),
            None => self.resolve_gemini_root(&c.config).await,
        };
        let parent_id = c.id.clone();
        let parent_native_id = c.native_id.clone();
        let parent_turn_count = c.turns.len();
        let parent_active = c.active();
        let memory_subagents_sig = turns_subagent_signature(&c.turns);
        let (transcript_sig, summary_db_sig) = if use_cache {
            if let Some(root) = gemini_root.clone() {
                let native = parent_native_id.clone();
                tokio::task::spawn_blocking(move || {
                    let t_sig = match local_store::probe_local_transcript_file(&root, &native) {
                        local_store::TranscriptProbe::Found(_, mtime, len) => Some((mtime, len)),
                        _ => None,
                    };
                    let db_sig = local_store::probe_summary_db_watermark(&root);
                    (t_sig, db_sig)
                })
                .await
                .unwrap_or((None, 0))
            } else {
                (None, 0)
            }
        } else {
            (None, 0)
        };
        let mut _inflight_guard = None;
        if use_cache {
            if let Some(hit) = self
                .cached_subagent_discovery(
                    &parent_id,
                    &parent_native_id,
                    parent_turn_count,
                    parent_active,
                    transcript_sig,
                    summary_db_sig,
                    memory_subagents_sig,
                )
                .await
            {
                return Ok(hit);
            }
            // 同父会话并发去重（singleflight）：并发 /api/read/thread + /api/read/history 共享一次磁盘/WSL 探活，
            // 并由 Drop 守卫保证外层超时取消时立即清理并唤醒等待方，绝不死锁或泄漏。
            for _ in 0..2 {
                let wait_rx = {
                    let mut inflight = self
                        .subagent_inflight
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some((_, rx)) = inflight.get(&parent_id) {
                        Some(rx.clone())
                    } else {
                        let token = self
                            .subagent_scan_seq
                            .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                            + 1;
                        let (tx, rx) = tokio::sync::watch::channel(false);
                        inflight.insert(parent_id.clone(), (token, rx));
                        _inflight_guard = Some(SubagentInflightGuard {
                            map: &self.subagent_inflight,
                            key: parent_id.clone(),
                            token,
                            tx,
                        });
                        None
                    }
                };
                if let Some(mut rx) = wait_rx {
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        rx.wait_for(|done| *done),
                    )
                    .await;
                    if let Some(hit) = self
                        .cached_subagent_discovery(
                            &parent_id,
                            &parent_native_id,
                            parent_turn_count,
                            parent_active,
                            transcript_sig,
                            summary_db_sig,
                            memory_subagents_sig,
                        )
                        .await
                    {
                        return Ok(hit);
                    }
                } else {
                    break;
                }
            }
        }
        // 使用单调递增 scan_seq 防止并发旧扫描倒灌（不按 parent_turn_count 拦截，确保 /rewind 缩轮后缓存可正常写回）。
        let scan_seq = self
            .subagent_scan_seq
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
            + 1;
        let scan_started = std::time::Instant::now();
        let parent_turns = c.turns.clone();
        let scan_root = gemini_root.clone();
        let scan_parent_id = parent_id.clone();
        let scan_parent_native = parent_native_id.clone();
        let mut scanned = tokio::task::spawn_blocking(move || {
            scan_parent_subagents_with_options(
                &scan_parent_id,
                &scan_parent_native,
                &parent_turns,
                scan_root.as_deref(),
                parent_active,
                is_local,
                None,
            )
        })
        .await?;

        // WSL 实例不经 Windows 9P 直接打开 WAL SQLite；仅当父会话确实调用了 `run_workflow` 时，
        // 经单次只读 `wsl_find_summary_children` 批量取回子会话树再复跑统一过滤逻辑。
        if scanned.needs_wsl_workflow_discovery {
            match local_store::wsl_find_summary_children(
                &c.config.distribution,
                &c.config.user,
                &c.native_id,
            )
            .await
            {
                Some((wsl_children, wsl_incomplete)) => {
                    if !wsl_children.is_empty() {
                        let parent_turns = c.turns.clone();
                        let scan_root = gemini_root.clone();
                        let scan_parent_id = parent_id.clone();
                        let scan_parent_native = parent_native_id.clone();
                        scanned = tokio::task::spawn_blocking(move || {
                            scan_parent_subagents_with_options(
                                &scan_parent_id,
                                &scan_parent_native,
                                &parent_turns,
                                scan_root.as_deref(),
                                parent_active,
                                false,
                                Some(&wsl_children),
                            )
                        })
                        .await?;
                    }
                    if wsl_incomplete {
                        note_incomplete(
                            &mut scanned.complete,
                            &mut scanned.error,
                            "部分 WSL 摘要库暂时不可读，Workflow 子智能体列表可能不完整",
                        );
                    }
                }
                None => {
                    note_incomplete(
                        &mut scanned.complete,
                        &mut scanned.error,
                        "无法读取 WSL 摘要库中的 Workflow 子智能体，列表可能不完整",
                    );
                }
            }
        }

        let need_ids: Vec<String> = scanned
            .entries
            .iter()
            .filter(|e| e.needs_occupancy)
            .map(|e| e.rec.native_id.clone())
            .collect();
        let occupancy = match self
            .query_subagent_occupancy(&c.config, gemini_root.as_deref(), need_ids)
            .await
        {
            Some(map) => map,
            None => {
                note_incomplete(
                    &mut scanned.complete,
                    &mut scanned.error,
                    "无法核对子智能体的实时运行占用状态，部分状态可能滞后",
                );
                BTreeMap::new()
            }
        };
        let resolved = finalize_scanned_subagents(scanned.entries, parent_active, &occupancy);
        let result = ResolvedDiscovery {
            resolved,
            complete: scanned.complete,
            error: scanned.error,
        };
        if use_cache && result.complete {
            let mut cache = self.subagent_discovery_cache.lock().await;
            let stale_overwrite = cache
                .get(&c.id)
                .is_some_and(|existing| existing.scan_seq > scan_seq);
            if !stale_overwrite {
                if cache.len() >= 64 && !cache.contains_key(&c.id) {
                    if let Some(lru_key) = cache
                        .iter()
                        .min_by_key(|(_, entry)| entry.last_accessed_at)
                        .map(|(k, _)| k.clone())
                    {
                        cache.remove(&lru_key);
                    }
                }
                cache.insert(
                    c.id.clone(),
                    super::CachedSubagentDiscovery {
                        created_at: scan_started,
                        last_accessed_at: std::time::Instant::now(),
                        scan_seq,
                        parent_native_id: c.native_id.clone(),
                        parent_turn_count,
                        parent_active,
                        transcript_sig,
                        summary_db_sig,
                        memory_subagents_sig,
                        discovery: result.clone(),
                    },
                );
            }
        }
        drop(_inflight_guard);
        Ok(result)
    }

    async fn verify_and_resolve_child_async(
        &self,
        parent: &Conversation,
        child_thread_id: &str,
        child_native_id: &str,
        gemini_root: Option<PathBuf>,
    ) -> anyhow::Result<(ResolvedSubagent, Vec<ResolvedSubagent>)> {
        let discovery = self
            .discover_resolved_subagents(parent, gemini_root.clone())
            .await?;
        if let Some(found) = discovery
            .resolved
            .iter()
            .find(|item| item.native_id == child_native_id)
            .cloned()
        {
            return Ok((found, discovery.resolved));
        }

        // 兜底核验：若父转录被压缩/截断，但子转录 Step 0 的原生 SYSTEM_MESSAGE 明确写明 sender == parent.native_id，
        // 仍可视为经原生归属证明的子智能体；绝不放行任意未声明归属的会话 ID。
        let effective_root = match gemini_root {
            Some(root) => Some(root),
            None => self.resolve_gemini_root(&parent.config).await,
        };
        if let Some(root) = effective_root {
            let scan_root = root.clone();
            let child_key = child_native_id.to_owned();
            let parent_native = parent.native_id.clone();
            let summary = tokio::task::spawn_blocking(move || {
                inspect_child_transcript(&scan_root, &child_key, &parent_native)
            })
            .await?;
            if summary.found && summary.step0_sender.as_deref() == Some(parent.native_id.as_str()) {
                let parent_active = parent.active();
                let synthetic = DiscoveredSubagent {
                    native_id: child_native_id.to_owned(),
                    parent_native_id: parent.native_id.clone(),
                    name: "子智能体".to_owned(),
                    type_name: String::new(),
                    requested_model: String::new(),
                    started_at_ms: summary.first_step_ts_ms,
                    last_activation_ms: summary.first_step_ts_ms,
                    fallback_updated_at_ms: 0,
                    activation_count: summary.parent_message_count.max(1),
                    last_reply_ms: None,
                    reply_count: 0,
                    killed_at_ms: None,
                    spawn_failed: false,
                };
                let child_occupied = if needs_occupancy_check(&synthetic, &summary, parent_active) {
                    self.query_subagent_occupancy(
                        &parent.config,
                        Some(root.as_path()),
                        vec![child_native_id.to_owned()],
                    )
                    .await
                    .and_then(|map| map.get(child_native_id).copied())
                    .unwrap_or(false)
                } else {
                    false
                };
                let now = now_ms();
                let (status, outcome, completed_at_ms) =
                    evaluate_child_status(&synthetic, &summary, parent_active, child_occupied, now);
                let updated_at_ms = completed_at_ms
                    .unwrap_or(0)
                    .max(summary.last_step_ts_ms)
                    .max(summary.mtime_ms)
                    .max(summary.first_step_ts_ms);
                let elapsed_ms = if summary.first_step_ts_ms > 0 {
                    completed_at_ms
                        .unwrap_or(now)
                        .saturating_sub(summary.first_step_ts_ms)
                } else {
                    0
                };
                let resolved = ResolvedSubagent {
                    thread_id: child_thread_id.to_owned(),
                    parent_thread_id: parent.id.clone(),
                    native_id: child_native_id.to_owned(),
                    parent_native_id: parent.native_id.clone(),
                    name: "子智能体".to_owned(),
                    model: summary.model,
                    effort: summary.effort,
                    status,
                    outcome,
                    started_at_ms: summary.first_step_ts_ms,
                    updated_at_ms,
                    completed_at_ms,
                    elapsed_ms,
                    token_usage: summary.token_usage,
                };
                return Ok((resolved, discovery.resolved));
            }
        }

        Err(ApiError::new(404, "Antigravity 子代理不存在或不属于该主会话").into())
    }

    pub(crate) async fn related_threads_impl(
        &self,
        id: &str,
        gemini_root_override: Option<PathBuf>,
    ) -> anyhow::Result<Value> {
        if parse_id(id).is_some() {
            // 与 Claude 一致：子智能体详情沿用只读子视图，列表入口归于主会话，不开放侧边会话写入口。
            return Ok(json!({
                "ok": true,
                "threadId": id,
                "subagents": [],
                "completedSubagents": [],
                "completedSubagentCount": 0,
                "subagentsComplete": true,
                "subagentsLoading": false,
                "sideThreads": [],
                "canCreateSideThread": false,
            }));
        }
        let mut c = self.conversation(id).await?;
        if c.is_side() {
            return Ok(json!({
                "ok": true,
                "threadId": id,
                "subagents": [],
                "completedSubagents": [],
                "completedSubagentCount": 0,
                "subagentsComplete": true,
                "subagentsLoading": false,
                "sideThreads": [],
                "sideThreadsComplete": true,
                "sideThreadsError": Value::Null,
                "canCreateSideThread": false,
            }));
        }
        // 会话菜单刷新时若主会话仍有未绑定 ID 的托管子代理卡片，顺手从同源本地转录补齐并推给前端；
        // emit_related_changed=false 避免菜单自身刷新触发多余的二次刷新。
        if turns_have_completed_unbound_subagent_cards(&c.turns, c.effective_active_turn_id()) {
            let _ = self
                .backfill_unbound_subagents_from_transcript(
                    id,
                    gemini_root_override.clone(),
                    true,
                    false,
                )
                .await;
            if let Ok(refreshed) = self.conversation(id).await {
                c = refreshed;
            }
        }
        let expected_edit_head = c.edit_history_head.clone();
        let expected_sig = turns_subagent_signature(&c.turns);
        let expected_active = c.active();
        let discovery = self
            .discover_resolved_subagents(&c, gemini_root_override)
            .await?;
        // 仅在完整核对成功（discovery.complete == true）且会话状态未并发变更时同步回写正文卡片，
        // 防止 WSL 占用查询超时或读盘失败把运行中子代理误写死为 interrupted 并落盘。
        if discovery.complete && !discovery.resolved.is_empty() && turns_have_subagent_cards(&c.turns) {
            self.sync_live_subagent_card_statuses(
                id,
                &c.native_id,
                &expected_edit_head,
                expected_sig,
                expected_active,
                &discovery.resolved,
            )
            .await;
        }

        let mut active = Vec::new();
        let mut completed = Vec::new();
        for item in discovery.resolved {
            if item.outcome.is_some() {
                completed.push(item.to_list_item());
            } else {
                active.push(item.to_list_item());
            }
        }
        let (side_threads, can_create_side_thread) =
            self.collect_side_threads_for_parent(&c).await;
        let mut response = json!({
            "ok": true,
            "threadId": id,
            "subagents": active,
            "completedSubagentCount": completed.len(),
            "completedSubagents": completed,
            "subagentsComplete": discovery.complete,
            "subagentsLoading": false,
            "sideThreads": side_threads,
            "sideThreadsComplete": true,
            "sideThreadsError": Value::Null,
            "canCreateSideThread": can_create_side_thread,
        });
        if let Some(err) = discovery.error {
            response["subagentsError"] = json!(err);
        }
        Ok(response)
    }

    pub(crate) async fn subagent_detail_impl(
        &self,
        child: &str,
        gemini_root_override: Option<PathBuf>,
    ) -> anyhow::Result<Value> {
        let (parent_id, child_native) =
            parse_id(child).ok_or_else(|| error(400, "Antigravity 子代理身份无效"))?;
        let parent = self.conversation(&parent_id).await?;
        anyhow::ensure!(
            child_native != parent.native_id,
            error(400, "Antigravity 子代理身份不能指向父会话自身")
        );
        let (resolved, _) = self
            .verify_and_resolve_child_async(&parent, child, child_native, gemini_root_override)
            .await?;

        let mut view = parent.view(
            false,
            &self.epoch,
            self.configured_context_window(&parent.config.instance_id()),
            None,
        );
        let token_usage = if resolved.token_usage.is_null() {
            Value::Null
        } else {
            super::projection::apply_configured_context_window(
                &resolved.token_usage,
                &resolved.model,
                self.configured_context_window(&parent.config.instance_id()),
            )
        };
        let capabilities = json!({
            "subagents": true,
            "sideThreads": false,
            "queue": false,
            "queueSendNow": false,
            "remoteQueue": false,
            "queueEditRecovery": false,
            "queuedImageEditing": false,
            "queuedDraftEditing": false,
            "queuedImageRemoval": false,
            "messageEdit": false,
            "messageEditHistory": false,
            "messageEditRevertsFiles": false,
            "messageEditModelSettings": false,
            "goalComposer": false,
            "goalPause": false,
            "goalResume": false,
            "goalClear": false,
            "goalEdit": false,
            "compact": false,
            "sessionPermissions": false,
            "forkThread": false,
            "forkHistory": false,
        });
        let subagent_active = resolved.status == "active";
        let subagent_status = json!({ "type": if subagent_active { "active" } else { "idle" } });
        // 子智能体详情必须与父会话的失败结果和优先事项隔离，避免父会话报错时正常子智能体误挂异常图标。
        let overrides = json!({
            "id": resolved.thread_id,
            "nativeId": resolved.native_id,
            "nativeParentId": parent.native_id,
            "parentThreadId": resolved.parent_thread_id,
            "viewKind": "subagent",
            "readOnly": true,
            "externalWriter": false,
            "agentName": resolved.name,
            "title": resolved.name,
            "model": resolved.model,
            "reasoningEffort": resolved.effort,
            "status": subagent_status,
            "passiveActiveTurnId": null,
            "passiveStartedAtMs": null,
            "lastTurnOutcome": null,
            "priority": {
                "status": subagent_status,
                "active": subagent_active,
                "eligible": false,
                "attentionState": if subagent_active { "active" } else { "idle" },
                "error": false,
            },
            "createdAt": resolved.started_at_ms,
            "updatedAt": resolved.updated_at_ms,
            "outcome": resolved.outcome,
            "hasUnreadTurn": false,
            "pinned": false,
            "cliCommand": "",
            "goal": null,
            "compaction": { "state": "idle" },
            "nativeCommands": [],
            "tokenUsage": token_usage,
            "editableMessage": null,
            "queuedMessages": [],
            "queuedEdits": [],
            "requests": [],
            "requestsKnown": true,
            "requestsEpoch": self.epoch,
            "requestsRevision": 0,
            "forkedFrom": Value::Null,
            "nativeCapabilities": {
                "goal": false,
                "compact": false,
                "fork": false,
            },
            "capabilities": capabilities,
        });
        for (key, value) in overrides.as_object().unwrap() {
            view[key] = value.clone();
        }
        Ok(json!({
            "ok": true,
            "thread": view,
            "nativeBridge": "antigravity-acp",
        }))
    }

    pub(crate) async fn subagent_history_impl(
        &self,
        payload: &Value,
        gemini_root_override: Option<PathBuf>,
    ) -> anyhow::Result<Value> {
        let child = payload["threadId"]
            .as_str()
            .context("缺少 Antigravity 子代理 ID")?;
        let (parent_id, child_native) =
            parse_id(child).ok_or_else(|| error(400, "Antigravity 子代理身份无效"))?;
        let parent = self.conversation(&parent_id).await?;
        anyhow::ensure!(
            child_native != parent.native_id,
            error(400, "Antigravity 子代理身份不能指向父会话自身")
        );
        let gemini_root = match gemini_root_override {
            Some(root) => Some(root),
            None => self.resolve_gemini_root(&parent.config).await,
        };
        let (resolved, all_resolved) = self
            .verify_and_resolve_child_async(&parent, child, child_native, gemini_root.clone())
            .await?;

        let mut turns = match gemini_root {
            None => {
                return Err(error(
                    503,
                    "无法定位此 AGY 实例的本地转录目录，暂无法读取子智能体正文",
                ));
            }
            Some(root) => {
                let native = resolved.native_id.clone();
                let parent_native = resolved.parent_native_id.clone();
                let read = tokio::task::spawn_blocking(move || {
                    local_store::read_subagent_local_transcript_checked(&root, &native, &parent_native)
                })
                .await?;
                match read {
                    local_store::SubagentTranscriptRead::Ok(parsed) => parsed.turns,
                    local_store::SubagentTranscriptRead::TooLarge => {
                        return Err(error(
                            503,
                            "该 Antigravity 子代理的本地转录超过 32 MiB 读取上限，暂无法完整读取正文",
                        ));
                    }
                    local_store::SubagentTranscriptRead::IoError => {
                        return Err(error(
                            503,
                            "读取该 Antigravity 子代理的本地转录失败，请稍后重试",
                        ));
                    }
                    local_store::SubagentTranscriptRead::NotFound => {
                        if resolved.outcome.is_some() {
                            return Err(error(
                                404,
                                "该 Antigravity 子代理的本地转录文件不存在或已被清理，无法读取正文",
                            ));
                        }
                        Vec::new()
                    }
                }
            }
        };

        if let Some(last) = turns.last_mut() {
            match resolved.outcome {
                Some(outcome @ ("completed" | "failed" | "interrupted")) => {
                    last["status"] = json!(outcome);
                    if last["turnCompletedAtMs"].is_null()
                        && let Some(done) = resolved.completed_at_ms
                    {
                        last["turnCompletedAtMs"] = json!(done);
                    }
                }
                None if resolved.status == "active" => {
                    last["status"] = json!("inProgress");
                }
                _ => {}
            }
        }

        for turn in &mut turns {
            *turn = parent.displayed_turn(turn);
            if let Some(items) = turn["items"].as_array_mut() {
                for item in items.iter_mut() {
                    if item["type"] == "userMessage"
                        && let Some(meta) = item.get_mut("messageMetadata").and_then(Value::as_object_mut)
                    {
                        meta.insert("editable".to_owned(), json!(false));
                    }
                }
            }
        }
        if turns_have_subagent_cards(&turns) {
            reconcile_turn_subagent_cards(&mut turns, &all_resolved);
        }

        // 与主会话一致支持按 turnId 返回 scope="items"，使子智能体正文内失效图片可重试重新注册。
        if !payload["turnId"].is_null() {
            let turn_id = payload["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| error(400, "Antigravity 子代理轮次标识无效"))?;
            if !payload["itemCursor"].is_null() {
                return Err(error(400, "Antigravity 子代理消息分页游标无效"));
            }
            let turn = turns
                .into_iter()
                .find(|turn| turn["id"] == turn_id)
                .ok_or_else(|| error(404, "Antigravity 子代理轮次不存在"))?;
            let items = turn["items"].as_array().cloned().unwrap_or_default();
            return Ok(json!({
                "ok": true,
                "scope": "items",
                "threadId": child,
                "turnId": turn_id,
                "data": items,
                "itemsPageComplete": true,
                "itemsComplete": true,
                "itemsNextCursor": Value::Null,
                "transcriptEvents": [],
                "backend": "antigravity",
            }));
        }

        let end = match &payload["cursor"] {
            Value::Null => turns.len(),
            Value::String(value) => value
                .parse::<usize>()
                .ok()
                .filter(|end| *end <= turns.len())
                .ok_or_else(|| error(400, "Antigravity 子代理历史游标无效"))?,
            _ => return Err(error(400, "Antigravity 子代理历史游标无效")),
        };
        let page_limit = crate::service_history::parse_history_page_limit(&payload["limit"], 10)
            .map_err(|msg| error(400, msg))?;
        let start = end.saturating_sub(page_limit);
        Ok(json!({
            "ok": true,
            "threadId": child,
            "data": turns[start..end].iter().rev().collect::<Vec<_>>(),
            "turnIds": turns.iter().map(|turn| &turn["id"]).collect::<Vec<_>>(),
            "nextCursor": if start == 0 { Value::Null } else { json!(start.to_string()) },
            "transcriptEvents": [],
            "backend": "antigravity",
        }))
    }

    pub(crate) async fn subagent_models(&self, child: &str) -> anyhow::Result<Value> {
        // 子代理详情只读：复用本地转录提取的模型元数据，绝不为查看记录启动 ACP。
        let detail = self.subagent_detail_impl(child, None).await?;
        let thread = &detail["thread"];
        let data: Vec<Value> = thread["model"]
            .as_str()
            .filter(|m| !m.is_empty())
            .map(|m| {
                json!({
                    "id": m,
                    "model": m,
                    "displayName": m,
                    "supportedReasoningEfforts": [],
                })
            })
            .into_iter()
            .collect();
        Ok(json!({
            "ok": true,
            "backend": "antigravity",
            "readOnly": true,
            "data": data,
            "defaultModel": thread["model"],
            "defaultReasoningEffort": thread["reasoningEffort"],
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::antigravity::acp::EnvConfig;
    use crate::antigravity::projection;

    fn write_jsonl(root: &Path, native_id: &str, filename: &str, rows: &[Value]) {
        let dir = root
            .join("antigravity-cli")
            .join("brain")
            .join(native_id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&dir).unwrap();
        let body = rows
            .iter()
            .map(|r| serde_json::to_string(r).unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(dir.join(filename), format!("{body}\n")).unwrap();
    }

    fn envelope(ts: &str, sender: &str, body: &str) -> String {
        format!(
            "{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp={ts} sender={sender} priority=MESSAGE_PRIORITY_HIGH content={body}\n</SYSTEM_MESSAGE>"
        )
    }

    #[test]
    fn agy_subagent_ids_bind_parent_and_reject_traversal_or_overlong() {
        let parent_uuid = "027a2c7f-9939-46e3-a555-607bfd5db7c7";
        let child_uuid = "945a55fc-4560-4180-8d04-304de672710a";
        let parent_tid = format!("antigravity-{parent_uuid}");
        let cid = child_id(&parent_tid, child_uuid).unwrap();
        assert_eq!(cid.len(), 92);
        assert!(Antigravity::owns_id(&cid));
        assert!(Antigravity::is_subagent_id(&cid));
        assert!(!Antigravity::is_subagent_id(&parent_tid));
        assert_eq!(parse_id(&cid), Some((parent_tid.clone(), child_uuid)));

        for bad in [
            "../other",
            "a/b",
            "a__b",
            "",
            parent_uuid,
            &"x".repeat(49),
        ] {
            assert!(child_id(&parent_tid, bad).is_none(), "should reject {bad}");
        }
        assert!(parse_id("antigravity-agent-a__b__c").is_none());
        assert!(parse_id("antigravity-agent-中文__x").is_none());
    }

    #[test]
    fn unwrap_args_and_extract_created_subagent_match_compact_and_full_transcripts() {
        assert_eq!(
            unwrap_arg_string(&json!("\"Cross-Crate Dependency Auditor\"")).as_deref(),
            Some("Cross-Crate Dependency Auditor")
        );
        assert_eq!(
            unwrap_arg_string(&json!("Cross-Crate Dependency Auditor")).as_deref(),
            Some("Cross-Crate Dependency Auditor")
        );

        let generic = "Created At: 2026-11-30T20:34:58+08:00\nCompleted At: 2026-11-30T20:35:05+08:00\nCreated the following subagent:\n{\n  \"conversationId\":  \"945a55fc-4560-4180-8d04-304de672710a\",\n  \"logAbsoluteUri\":  \"file:///C:/Users/junes/.gemini/antigravity-cli/brain/945a55fc-4560-4180-8d04-304de672710a/.system_generated/logs/transcript.jsonl\"\n}\nThe subagent will send you a message.";
        assert_eq!(
            extract_created_subagent_id(generic).as_deref(),
            Some("945a55fc-4560-4180-8d04-304de672710a")
        );
        // 普通用户文本里引用的 UUID 不能冒充创建回执
        assert_eq!(
            extract_created_subagent_id("请查看会话 945a55fc-4560-4180-8d04-304de672710a"),
            None
        );
    }

    #[test]
    fn live_acp_invoke_subagent_projects_collab_item_and_signals_related_change() {
        let mut turn = json!({"id": "agy-turn-1", "items": []});
        let e1 = projection::apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call-sub-1",
                "title": "invoke_subagent",
                "kind": "other",
                "status": "in_progress",
                "rawInput": { "Role": "Codebase Researcher", "TypeName": "research", "Prompt": "inspect" }
            }),
            1000,
        );
        assert!(!e1.related_threads_changed);
        assert_eq!(turn["items"][0]["type"], "collabAgentToolCall");
        assert_eq!(turn["items"][0]["displayName"], "Codebase Researcher");
        assert_eq!(turn["items"][0]["displayStatus"], "active");

        let e2 = projection::apply_session_update(
            &mut turn,
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-sub-1",
                "status": "completed",
                "rawOutput": "Created the following subagent:\n{\"conversationId\":\"child-live-1\"}"
            }),
            2000,
        );
        assert!(e2.related_threads_changed);
        assert_eq!(turn["items"][0]["type"], "collabAgentToolCall");
        assert_eq!(turn["items"][0]["_agySubagentNativeId"], "child-live-1");
        assert_eq!(turn["items"][0]["displayStatus"], "active");

        let mut displayed = turn.clone();
        decorate_turn("antigravity-parent-1", &mut displayed);
        assert_eq!(
            displayed["items"][0]["agentThreadId"],
            "antigravity-agent-parent-1__child-live-1"
        );
        assert!(displayed["items"][0].get("_agySubagentNativeId").is_none());
    }

    #[tokio::test]
    async fn related_detail_and_history_project_parent_children_grandchild_and_reject_forged_ids() {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = "027a2c7f-9939-46e3-a555-607bfd5db7c7";
        let done_child = "945a55fc-4560-4180-8d04-304de672710a";
        let active_child = "ad3773b1-ed4f-48ba-a634-2dbd269b95d0";
        let killed_child = "1025a74c-9386-452d-a80b-48285223c17e";
        let grandchild = "4d9b595c-744f-44a7-8b6d-8c08ff064488";
        let unrelated = "ffffffff-ffff-4fff-8fff-ffffffffffff";
        let parent_tid = format!("antigravity-{parent_native}");

        // 1) 父会话紧凑转录：含 JSON 编码引号的 Role、3 个子代理创建、killed_child 被终止、done_child 回信
        write_jsonl(
            &gemini_root,
            parent_native,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "source": "USER", "type": "USER_INPUT", "status": "DONE",
                    "created_at": "2026-11-30T12:34:00Z", "content": "<USER_REQUEST>开始盘点</USER_REQUEST>"
                }),
                json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": "2026-11-30T12:34:38Z", "model": "gemini-4-neon-xhigh",
                    "tool_calls": [
                        {"name": "invoke_subagent", "args": {"Role": "\"Cross-Crate Auditor\"", "TypeName": "\"research\""}},
                        {"name": "invoke_subagent", "args": {"Role": "\"Live Watcher\"", "TypeName": "\"research\""}},
                        {"name": "invoke_subagent", "args": {"Role": "\"Canceled Worker\"", "TypeName": "\"research\""}}
                    ]
                }),
                json!({
                    "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                    "created_at": "2026-11-30T12:34:58Z",
                    "content": format!("Created the following subagent:\n{{\"conversationId\":\"{done_child}\"}}")
                }),
                json!({
                    "step_index": 3, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                    "created_at": "2026-11-30T12:35:00Z",
                    "content": format!("Created the following subagent:\n{{\"conversationId\":\"{active_child}\"}}")
                }),
                json!({
                    "step_index": 4, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                    "created_at": "2026-11-30T12:35:02Z",
                    "content": format!("Created the following subagent:\n{{\"conversationId\":\"{killed_child}\"}}")
                }),
                json!({
                    "step_index": 5, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": "2026-11-30T12:35:20Z", "model": "gemini-4-neon-xhigh",
                    "tool_calls": [
                        {"name": "manage_subagents", "args": {"Action": "\"kill\"", "ConversationIds": format!("[\"{killed_child}\"]")}}
                    ]
                }),
                json!({
                    "step_index": 6, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                    "created_at": "2026-11-30T12:35:21Z", "content": "Killed subagents"
                }),
                json!({
                    "step_index": 7, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                    "created_at": "2026-11-30T12:41:49Z",
                    "content": envelope("2026-11-30T12:41:49Z", done_child, "盘点完成")
                }),
            ],
        );

        // 2) done_child 完整转录：Step 0 来自父会话 + 嵌套派生 grandchild + 最终无 tool_calls 的 PLANNER_RESPONSE DONE
        write_jsonl(
            &gemini_root,
            done_child,
            "transcript_full.jsonl",
            &[
                json!({
                    "step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                    "created_at": "2026-11-30T12:35:05Z",
                    "content": envelope("2026-11-30T12:35:05Z", parent_native, "Audit every cross-crate usage")
                }),
                json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": "2026-11-30T12:36:00Z", "model": "gemini-4-neon-xhigh",
                    "input_tokens": 100, "cache_read_tokens": 50, "output_tokens": 20,
                    "thinking": "delegating nested check",
                    "tool_calls": [
                        {"name": "invoke_subagent", "args": {"Role": "Nested Helper", "TypeName": "research"}}
                    ]
                }),
                json!({
                    "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                    "created_at": "2026-11-30T12:36:02Z",
                    "content": format!("Created the following subagent:\n{{\"conversationId\":\"{grandchild}\"}}")
                }),
                json!({
                    "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": "2026-11-30T12:41:49Z", "model": "gemini-4-neon-xhigh",
                    "content": "已通过 send_message 发送报告。"
                }),
            ],
        );

        // 3) grandchild 已完成
        write_jsonl(
            &gemini_root,
            grandchild,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                    "created_at": "2026-11-30T12:36:03Z",
                    "content": envelope("2026-11-30T12:36:03Z", done_child, "check leaf")
                }),
                json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": "2026-11-30T12:37:00Z", "model": "gemini-4-neon-high",
                    "content": "leaf done"
                }),
            ],
        );

        // 4) active_child 正在执行工具中（父会话 active 时应归入 active subagents）
        write_jsonl(
            &gemini_root,
            active_child,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                    "created_at": "2026-11-30T12:35:05Z",
                    "content": envelope("2026-11-30T12:35:05Z", parent_native, "watch files")
                }),
                json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": "2026-11-30T12:35:10Z", "model": "gemini-4-neon-xhigh",
                    "tool_calls": [{"name": "read_file", "args": {"Path": "E:/code/demo.rs"}}]
                }),
            ],
        );

        // 5) 无关会话（不得被越权冒充为父会话的子代理）
        write_jsonl(
            &gemini_root,
            unrelated,
            "transcript.jsonl",
            &[json!({
                "step_index": 0, "source": "USER", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-11-30T12:00:00Z", "content": "<USER_REQUEST>private</USER_REQUEST>"
            })],
        );

        let service = Antigravity::new(dir.path()).unwrap();
        {
            let mut saved = service.saved.lock().await;
            let conv = Conversation {
                backend: "antigravity".to_owned(),
                id: parent_tid.clone(),
                native_id: parent_native.to_owned(),
                project_id: json!("proj-1"),
                cwd: "E:\\code\\demo".to_owned(),
                linux_cwd: String::new(),
                config: EnvConfig {
                    executable: dir.path().join("agy.exe").to_string_lossy().into_owned(),
                    ..EnvConfig::default()
                },
                title: "主会话".to_owned(),
                model: String::new(),
                effort: String::new(),
                permission_mode: None,
                permission_revision: 0,
                available_modes: Vec::new(),
                created_at: 1000,
                updated_at: 2000,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: false,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: 0,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: "agy-head-0".to_owned(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                // 模拟父会话正在执行中，使 mid-turn 的 active_child 呈现 active 状态
                active_turn_id: Some("agy-turn-live".to_owned()),
                passive_wakeup: Default::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
                turns: Vec::new().into(),
            };
            saved.conversations.insert(parent_tid.clone(), conv);
        }

        // 验证父转录投影时，正文 invoke_subagent 升级为 collabAgentToolCall 且带完整 agentThreadId
        let parent_parsed = local_store::read_local_transcript(&gemini_root, parent_native).unwrap();
        let mut t0 = parent_parsed.turns[0].clone();
        decorate_turn(&parent_tid, &mut t0);
        let collab_items: Vec<&Value> = t0["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|it| it["type"] == "collabAgentToolCall")
            .collect();
        assert_eq!(collab_items.len(), 3);
        assert_eq!(collab_items[0]["displayName"], "Cross-Crate Auditor");
        assert_eq!(collab_items[0]["displayStatus"], "completed");
        assert_eq!(
            collab_items[0]["agentThreadId"],
            child_id(&parent_tid, done_child).unwrap()
        );
        assert_eq!(collab_items[2]["displayStatus"], "interrupted");

        // 验证 related_threads_impl：1 个运行中（active_child）+ 3 个已完成（done_child、killed_child、grandchild）
        let related = service
            .related_threads_impl(&parent_tid, Some(gemini_root.clone()))
            .await
            .unwrap();
        assert_eq!(related["ok"], true);
        assert_eq!(related["subagentsComplete"], true);
        assert_eq!(related["canCreateSideThread"], false);
        assert_eq!(related["subagents"].as_array().unwrap().len(), 1);
        assert_eq!(related["subagents"][0]["name"], "Live Watcher");
        assert_eq!(related["subagents"][0]["status"], "active");
        assert_eq!(related["completedSubagentCount"], 3);
        let completed = related["completedSubagents"].as_array().unwrap();
        let by_native = |n: &str| completed.iter().find(|it| it["nativeId"] == n).unwrap();
        assert_eq!(by_native(done_child)["outcome"], "completed");
        assert_eq!(by_native(done_child)["model"], "gemini-4-neon");
        assert_eq!(by_native(done_child)["reasoningEffort"], "xhigh");
        assert_eq!(by_native(killed_child)["outcome"], "interrupted");
        assert_eq!(
            by_native(grandchild)["parentThreadId"],
            child_id(&parent_tid, done_child).unwrap()
        );

        // 验证只读详情与历史：Step 0 SYSTEM_MESSAGE 投影为只读 userMessage，且不可编辑
        let done_tid = child_id(&parent_tid, done_child).unwrap();
        let detail = service
            .subagent_detail_impl(&done_tid, Some(gemini_root.clone()))
            .await
            .unwrap();
        assert_eq!(detail["thread"]["viewKind"], "subagent");
        assert_eq!(detail["thread"]["readOnly"], true);
        assert_eq!(detail["thread"]["title"], "Cross-Crate Auditor");
        assert_eq!(detail["thread"]["capabilities"]["subagents"], true);
        assert_eq!(detail["thread"]["capabilities"]["queue"], false);
        assert_eq!(detail["thread"]["capabilities"]["messageEdit"], false);

        let history = service
            .subagent_history_impl(
                &json!({"threadId": done_tid, "cursor": null}),
                Some(gemini_root.clone()),
            )
            .await
            .unwrap();
        assert_eq!(history["backend"], "antigravity");
        let data = history["data"].as_array().unwrap();
        assert_eq!(data.len(), 1);
        let items = data[0]["items"].as_array().unwrap();
        assert_eq!(items[0]["type"], "userMessage");
        assert_eq!(items[0]["content"][0]["text"], "Audit every cross-crate usage");
        assert_eq!(items[0]["messageMetadata"]["editable"], false);
        assert!(items.iter().any(|it| it["type"] == "collabAgentToolCall"
            && it["agentThreadId"] == child_id(&parent_tid, grandchild).unwrap()));
        assert!(items.iter().any(|it| it["type"] == "agentMessage"
            && it["text"] == "已通过 send_message 发送报告。"));

        // 验证越权伪造的无关会话 ID 被严格拒绝（404）
        let forged = child_id(&parent_tid, unrelated).unwrap();
        let err = service
            .subagent_detail_impl(&forged, Some(gemini_root.clone()))
            .await
            .unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().unwrap().code, 404);

        // 验证打开子智能体页时的额度接口解包归属主会话配置（不返回 404）
        let account_usage = service.session_account_usage(&done_tid, false).await.unwrap();
        assert_eq!(account_usage["ok"], true);
        let sub_usage = service
            .session_subscription_usage_for(&done_tid, false, false, false, None)
            .await
            .unwrap();
        assert_eq!(sub_usage["ok"], true);
    }

    #[test]
    fn parse_system_message_envelope_handles_truncated_only_when_marked() {
        let truncated = format!(
            "{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T12:35:05Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=very long body cut off..."
        );
        assert!(parse_system_message_envelope(&truncated, false).is_none());
        let (ts, sender, body) = parse_system_message_envelope(&truncated, true).unwrap();
        assert!(ts > 0);
        assert_eq!(sender, "parent-1");
        assert_eq!(body, "very long body cut off...");

        // 截断模式下仍拒绝非法 sender（含空白）或无头部文本
        let bad = format!(
            "{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T12:35:05Z sender=bad sender priority=MESSAGE_PRIORITY_HIGH content=x"
        );
        assert!(parse_system_message_envelope(&bad, true).is_none());
    }

    #[test]
    fn observer_survives_interleaved_system_message_and_orphan_generic() {
        let mut observer = SubagentObserver::default();
        let mut turns = Vec::new();
        let parent = "parent-native-1";
        let child_a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let child_b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        let child_orphan = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

        observer.observe(
            parent,
            &json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "source": "MODEL",
                "tool_calls": [
                    { "name": "invoke_subagent", "args": { "Role": "\"Worker A\"", "TypeName": "\"research\"" } },
                    { "name": "invoke_subagent", "args": { "Role": "\"Worker B\"", "TypeName": "\"research\"" } }
                ]
            }),
            1000,
            &mut turns,
        );
        observer.observe(
            parent,
            &json!({
                "step_index": 2,
                "type": "GENERIC",
                "source": "MODEL",
                "status": "DONE",
                "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_a}\"}}")
            }),
            1001,
            &mut turns,
        );
        // 并行批次中穿插 SYSTEM_MESSAGE（例如前序子代理回信）不能丢弃尚未消费的第二个 invoke_subagent
        observer.observe(
            parent,
            &json!({
                "step_index": 3,
                "type": "SYSTEM_MESSAGE",
                "source": "SYSTEM",
                "content": envelope("2026-11-30T12:35:05Z", child_a, "done early")
            }),
            1002,
            &mut turns,
        );
        observer.observe(
            parent,
            &json!({
                "step_index": 4,
                "type": "GENERIC",
                "source": "MODEL",
                "status": "DONE",
                "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_b}\"}}")
            }),
            1003,
            &mut turns,
        );
        // 批次中断后遇到孤立 GENERIC 创建回执仍兜底登记子智能体
        observer.interrupt();
        observer.observe(
            parent,
            &json!({
                "step_index": 10,
                "type": "GENERIC",
                "source": "MODEL",
                "status": "DONE",
                "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_orphan}\"}}")
            }),
            2000,
            &mut turns,
        );

        let discovered = observer.into_discovered();
        assert_eq!(discovered.len(), 3);
        assert_eq!(discovered[0].native_id, child_a);
        assert_eq!(discovered[0].name, "Worker A");
        assert_eq!(discovered[1].native_id, child_b);
        assert_eq!(discovered[1].name, "Worker B");
        assert_eq!(discovered[2].native_id, child_orphan);
        assert_eq!(discovered[2].name, "子智能体");
    }

    #[test]
    fn same_second_send_message_reactivation_does_not_falsely_complete_from_turn1() {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = "11111111-1111-4111-8111-111111111111";
        let child_native = "22222222-2222-4222-8222-222222222222";
        let parent_tid = format!("antigravity-{parent_native}");

        // 父会话在 12:35:05 同秒内收到 Turn 1 完成并立刻 send_message 续发 Turn 2
        write_jsonl(
            &gemini_root,
            parent_native,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "type": "PLANNER_RESPONSE", "source": "MODEL",
                    "created_at": "2026-11-30T12:35:00Z",
                    "tool_calls": [{ "name": "invoke_subagent", "args": { "Role": "\"Reused Worker\"" } }]
                }),
                json!({
                    "step_index": 1, "type": "GENERIC", "source": "MODEL", "status": "DONE",
                    "created_at": "2026-11-30T12:35:00Z",
                    "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_native}\"}}")
                }),
                json!({
                    "step_index": 2, "type": "SYSTEM_MESSAGE", "source": "SYSTEM",
                    "created_at": "2026-11-30T12:35:05Z",
                    "content": envelope("2026-11-30T12:35:05Z", child_native, "turn 1 done")
                }),
                json!({
                    "step_index": 3, "type": "PLANNER_RESPONSE", "source": "MODEL",
                    "created_at": "2026-11-30T12:35:05Z",
                    "tool_calls": [{ "name": "send_message", "args": { "Recipient": format!("\"{child_native}\""), "Message": "\"turn 2\"" } }]
                }),
                json!({
                    "step_index": 4, "type": "GENERIC", "source": "MODEL", "status": "DONE",
                    "created_at": "2026-11-30T12:35:05Z",
                    "content": "Message sent"
                }),
            ],
        );

        // 子转录目前只落盘了 Turn 1 的终态（parent_message_count == 1，但父级 activation_count == 2）
        write_jsonl(
            &gemini_root,
            child_native,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "type": "SYSTEM_MESSAGE", "source": "SYSTEM",
                    "created_at": "2026-11-30T12:35:00Z",
                    "content": envelope("2026-11-30T12:35:00Z", parent_native, "turn 1 prompt")
                }),
                json!({
                    "step_index": 1, "type": "PLANNER_RESPONSE", "source": "MODEL", "status": "DONE",
                    "created_at": "2026-11-30T12:35:05Z",
                    "content": "turn 1 answer"
                }),
            ],
        );

        let scanned = scan_parent_subagents(&parent_tid, parent_native, &[], Some(&gemini_root), true);
        let resolved = finalize_scanned_subagents(scanned.entries, true, &BTreeMap::new());
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].status, "active");
        assert_eq!(resolved[0].outcome, None, "同秒续发不能被 Turn 1 旧终态误判已完成");

        // 补齐子转录 Turn 2 的 SYSTEM_MESSAGE 与终态后，即使仍在同一秒也应准确判为 completed
        write_jsonl(
            &gemini_root,
            child_native,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "type": "SYSTEM_MESSAGE", "source": "SYSTEM",
                    "created_at": "2026-11-30T12:35:00Z",
                    "content": envelope("2026-11-30T12:35:00Z", parent_native, "turn 1 prompt")
                }),
                json!({
                    "step_index": 1, "type": "PLANNER_RESPONSE", "source": "MODEL", "status": "DONE",
                    "created_at": "2026-11-30T12:35:05Z",
                    "content": "turn 1 answer"
                }),
                json!({
                    "step_index": 2, "type": "SYSTEM_MESSAGE", "source": "SYSTEM",
                    "created_at": "2026-11-30T12:35:05Z",
                    "content": envelope("2026-11-30T12:35:05Z", parent_native, "turn 2 prompt")
                }),
                json!({
                    "step_index": 3, "type": "PLANNER_RESPONSE", "source": "MODEL", "status": "DONE",
                    "created_at": "2026-11-30T12:35:05Z",
                    "content": "turn 2 answer"
                }),
            ],
        );
        let scanned2 = scan_parent_subagents(&parent_tid, parent_native, &[], Some(&gemini_root), true);
        let resolved2 = finalize_scanned_subagents(scanned2.entries, true, &BTreeMap::new());
        assert_eq!(resolved2[0].outcome, Some("completed"));
    }

    #[test]
    fn finalize_turn_items_preserves_spawned_subagent_and_reconcile_updates_cards() {
        let parent_tid = "antigravity-33333333-3333-4333-8333-333333333333";
        let child_native = "44444444-4444-4444-8444-444444444444";
        let mut turn = json!({
            "id": "agy-turn-1",
            "items": [
                {
                    "id": "agy-tool-spawned",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Silent Worker",
                    "displayStatus": "active",
                    "status": "inProgress",
                    "_agySubagentNativeId": child_native
                },
                {
                    "id": "agy-tool-unspawned",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Unfinished Spawn",
                    "displayStatus": "active",
                    "status": "inProgress"
                }
            ]
        });

        // 父轮中断时：已建成的子代理卡片不能被误改成 interrupted，未建成的调用仍应收尾
        projection::finalize_turn_items(&mut turn, false, true, 5000);
        assert_eq!(turn["items"][0]["status"], "inProgress");
        assert_eq!(turn["items"][0]["displayStatus"], "active");
        assert_eq!(turn["items"][1]["status"], "interrupted");

        decorate_turn(parent_tid, &mut turn);
        let mut turns = vec![turn];
        let resolved = vec![ResolvedSubagent {
            thread_id: child_id(parent_tid, child_native).unwrap(),
            parent_thread_id: parent_tid.to_owned(),
            native_id: child_native.to_owned(),
            parent_native_id: "33333333-3333-4333-8333-333333333333".to_owned(),
            name: "Silent Worker".to_owned(),
            model: String::new(),
            effort: String::new(),
            status: "idle",
            outcome: Some("completed"),
            started_at_ms: 1000,
            updated_at_ms: 9000,
            completed_at_ms: Some(9000),
            elapsed_ms: 8000,
            token_usage: Value::Null,
        }];
        reconcile_turn_subagent_cards(&mut turns, &resolved);
        assert_eq!(turns[0]["items"][0]["displayStatus"], "completed");
        assert_eq!(turns[0]["items"][0]["status"], "completed");
        assert_eq!(turns[0]["items"][0]["completedAtMs"], 9000);
    }

    #[tokio::test]
    async fn related_threads_reports_incomplete_on_corrupt_transcript_and_preserves_memory_subagents() {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = "55555555-5555-4555-8555-555555555555";
        let mem_child = "66666666-6666-4666-8666-666666666666";
        let parent_tid = format!("antigravity-{parent_native}");

        // 写入含损坏行的父转录，不应伪装为 subagentsComplete: true
        let logs = gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join(parent_native)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("transcript.jsonl"), "{corrupt json line\n").unwrap();

        let service = Antigravity::new(dir.path()).unwrap();
        {
            let mut saved = service.saved.lock().await;
            saved.conversations.insert(
                parent_tid.clone(),
                Conversation {
                    backend: "antigravity".to_owned(),
                    id: parent_tid.clone(),
                    native_id: parent_native.to_owned(),
                    project_id: Value::Null,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    linux_cwd: String::new(),
                    config: EnvConfig::default(),
                    title: "Corrupt Parent".to_owned(),
                    model: String::new(),
                    effort: String::new(),
                    permission_mode: None,
                    permission_revision: 0,
                    available_modes: Vec::new(),
                    created_at: 1000,
                    updated_at: 2000,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: 4,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: "agy-head-1".to_owned(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    supports_native_side: None,
                    forked_from: None,
                    side: None,
                    remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                    active_turn_id: Some("agy-turn-live".to_owned()),
                    passive_wakeup: Default::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![json!({
                        "id": "agy-turn-live",
                        "turnStartedAtMs": 2000,
                        "items": [{
                            "id": "agy-tool-mem",
                            "type": "collabAgentToolCall",
                            "displayName": "Memory Worker",
                            "displayStatus": "active",
                            "status": "inProgress",
                            "_agySubagentNativeId": mem_child,
                        }]
                    })].into(),
                },
            );
        }

        let related = service
            .related_threads_impl(&parent_tid, Some(gemini_root))
            .await
            .unwrap();
        assert_eq!(related["subagentsComplete"], false);
        assert!(related["subagentsError"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(related["subagents"].as_array().unwrap().len(), 1);
        assert_eq!(related["subagents"][0]["nativeId"], mem_child);
    }

    #[test]
    fn truncated_prompt_prefix_decoding_and_matching_handles_escapes_and_rejects_mismatch() {
        let saved = "第一行 \"引用\" \\路径\\file\n第二行 🚀 排查 Antigravity 子代理卡片点击问题";
        let encoded = serde_json::to_string(saved).unwrap();
        assert_eq!(prompt_match_kind(saved, &encoded), PromptMatch::Exact);
        assert_eq!(prompt_match_kind(saved, saved), PromptMatch::Exact);

        // 模拟 AGY 紧凑转录截断双层 JSON 字符串，并在转义序列或 UTF-8 边界处截断
        let cut = encoded.find("Antigravity").unwrap();
        let truncated = format!("{}\n<truncated 128 bytes>", &encoded[..cut]);
        assert_eq!(prompt_match_kind(saved, &truncated), PromptMatch::TruncatedPrefix);

        let cut_mid_escape = format!("{}\\\n<truncated 99 bytes>", &encoded[..cut]);
        assert_eq!(prompt_match_kind(saved, &cut_mid_escape), PromptMatch::TruncatedPrefix);

        let other = "完全不同的子代理任务提示词内容，长度足够长用于校验不误匹配";
        assert_eq!(prompt_match_kind(other, &truncated), PromptMatch::Mismatch);
    }

    #[test]
    fn sync_local_turns_backfills_managed_subagent_cards_with_truncation_duplicates_and_failures() {
        let parent_native = "77777777-7777-4777-8777-777777777777";
        let child_1 = "88888888-8888-4888-8888-888888888881";
        let child_2 = "88888888-8888-4888-8888-888888888882";
        let child_3 = "88888888-8888-4888-8888-888888888883";

        let prompt_a = "请检查前端流式数据渲染与 DOM 更新链路是否存在攒批和延迟问题";
        let prompt_b = "请检查 Antigravity ACP 协议输出与托管轮次同步逻辑是否存在截断问题";
        let prompt_c = "请检查 Codex 与 Claude 子代理状态核对和缓存失效逻辑是否存在竞态";
        let trunc_b = format!(
            "{}\n<truncated 512 bytes>",
            &serde_json::to_string(prompt_b).unwrap()[..48]
        );

        let parsed_turns = vec![json!({
            "id": "agy-local-turn-0",
            "turnStartedAtMs": 1_700_000_000_000u64,
            "items": [
                {
                    "id": "agy-local-user-0",
                    "type": "userMessage",
                    "sentAtMs": 1_700_000_000_000u64,
                    "content": [{ "type": "text", "text": "帮我排查三个实例" }]
                },
                {
                    "id": "agy-local-tool-1-1",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Shared Auditor",
                    "displayStatus": "completed",
                    "_agySubagentNativeId": child_1,
                    "arguments": {
                        "Role": "\"Shared Auditor\"",
                        "TypeName": "\"research\"",
                        "Prompt": serde_json::to_string(prompt_a).unwrap(),
                    }
                },
                {
                    "id": "agy-local-tool-1-2",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Shared Auditor",
                    "displayStatus": "active",
                    "_agySubagentNativeId": child_2,
                    "arguments": {
                        "Role": "\"Shared Auditor\"",
                        "TypeName": "\"research\"",
                        "Prompt": trunc_b,
                    }
                },
                {
                    "id": "agy-local-tool-1-3",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Extra Auditor",
                    "displayStatus": "active",
                    "_agySubagentNativeId": child_3,
                    "arguments": {
                        "Role": "\"Extra Auditor\"",
                        "TypeName": "\"research\"",
                        "Prompt": serde_json::to_string(prompt_c).unwrap(),
                    }
                }
            ]
        })];

        let mut saved_turns = vec![
            // 继承历史轮次绝不能被当前转录的候选误绑
            json!({
                "id": "agy-turn-inherited",
                "_agyInheritedHistory": true,
                "turnStartedAtMs": 1_699_000_000_000u64,
                "items": [
                    {
                        "id": "u-old",
                        "type": "userMessage",
                        "content": [{ "type": "text", "text": "帮我排查三个实例" }]
                    },
                    {
                        "id": "agy-tool-old",
                        "type": "collabAgentToolCall",
                        "source": "antigravity",
                        "tool": "spawn_agent",
                        "displayName": "Shared Auditor",
                        "displayStatus": "active",
                        "status": "completed",
                        "arguments": { "Role": "Shared Auditor", "TypeName": "research", "Prompt": prompt_a }
                    }
                ]
            }),
            json!({
                "id": "agy-turn-managed-1",
                "turnStartedAtMs": 1_700_000_000_500u64,
                "items": [
                    {
                        "id": "u-1",
                        "type": "userMessage",
                        "sentAtMs": 1_700_000_000_500u64,
                        "content": [{ "type": "text", "text": "帮我排查三个实例" }]
                    },
                    // 失败的启动调用不能抢占后续成功子代理的 ID
                    {
                        "id": "agy-tool-failed",
                        "type": "collabAgentToolCall",
                        "source": "antigravity",
                        "tool": "spawn_agent",
                        "displayName": "Shared Auditor",
                        "displayStatus": "failed",
                        "status": "failed",
                        "arguments": { "Role": "Shared Auditor", "TypeName": "research", "Prompt": prompt_a }
                    },
                    // 同名 Role 两个并行子代理，按完整 Prompt 与截断前缀精确区分
                    {
                        "id": "agy-tool-b",
                        "type": "collabAgentToolCall",
                        "source": "antigravity",
                        "tool": "spawn_agent",
                        "displayName": "Shared Auditor",
                        "displayStatus": "active",
                        "status": "completed",
                        "arguments": { "Role": "Shared Auditor", "TypeName": "research", "Prompt": prompt_b }
                    },
                    {
                        "id": "agy-tool-a",
                        "type": "collabAgentToolCall",
                        "source": "antigravity",
                        "tool": "spawn_agent",
                        "displayName": "Shared Auditor",
                        "displayStatus": "active",
                        "status": "completed",
                        "arguments": { "Role": "Shared Auditor", "TypeName": "research", "Prompt": prompt_a }
                    },
                    {
                        "id": "agy-tool-c",
                        "type": "collabAgentToolCall",
                        "source": "antigravity",
                        "tool": "spawn_agent",
                        "displayName": "Extra Auditor",
                        "displayStatus": "active",
                        "status": "completed",
                        "arguments": { "Role": "Extra Auditor", "TypeName": "research", "Prompt": prompt_c }
                    }
                ]
            }),
        ];

        assert!(sync_managed_turns_from_transcript(
            parent_native,
            &mut saved_turns,
            &parsed_turns,
            &[],
            None,
        ));
        assert!(saved_turns[0]["items"][1].get("_agySubagentNativeId").is_none(), "继承轮次不得误绑");
        assert!(saved_turns[1]["items"][1].get("_agySubagentNativeId").is_none(), "失败卡片不得绑定");
        assert_eq!(saved_turns[1]["items"][2]["_agySubagentNativeId"], child_2);
        assert_eq!(saved_turns[1]["items"][2]["status"], "inProgress");
        assert!(saved_turns[1]["items"][2].get("completedAtMs").is_none());
        assert_eq!(saved_turns[1]["items"][3]["_agySubagentNativeId"], child_1);
        assert_eq!(saved_turns[1]["items"][3]["displayStatus"], "completed");
        assert_eq!(saved_turns[1]["items"][3]["status"], "completed");
        assert_eq!(saved_turns[1]["items"][4]["_agySubagentNativeId"], child_3);
        assert_eq!(saved_turns[1]["items"][4]["status"], "inProgress");
    }

    #[tokio::test]
    async fn live_acp_without_raw_output_backfills_from_transcript_and_syncs_status_on_related_read() {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = "99999999-9999-4999-8999-999999999999";
        let child_native = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let parent_tid = format!("antigravity-{parent_native}");
        let expected_child_tid = child_id(&parent_tid, child_native).unwrap();
        let prompt = "核查 Antigravity 子代理卡片实时点击回填与终态更新全链路";
        let base_ms = now_ms().saturating_sub(5_000);
        let ts = |delta_ms: u64| {
            chrono::DateTime::from_timestamp_millis((base_ms + delta_ms) as i64)
                .unwrap()
                .to_rfc3339()
        };

        // 1) 写入父会话本地转录（模拟 agy 在 invoke_subagent 完成瞬间已落盘 GENERIC 创建回执）
        write_jsonl(
            &gemini_root,
            parent_native,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                    "created_at": ts(0),
                    "content": "<USER_REQUEST>\n帮我检查子代理\n</USER_REQUEST>"
                }),
                json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": ts(1_000), "model": "gemini-4-neon-xhigh",
                    "tool_calls": [{
                        "name": "invoke_subagent",
                        "args": {
                            "Role": "\"Stream Auditor\"",
                            "TypeName": "\"research\"",
                            "Prompt": serde_json::to_string(prompt).unwrap(),
                        }
                    }]
                }),
                json!({
                    "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                    "created_at": ts(2_000),
                    "content": format!(
                        "Created At: {}\nCompleted At: {}\nCreated the following subagent:\n{{\n  \"conversationId\":  \"{child_native}\"\n}}\nThe subagent will send you a message.",
                        ts(2_000),
                        ts(3_000)
                    )
                }),
            ],
        );

        let service = Antigravity::new(dir.path()).unwrap();
        *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        {
            let mut saved = service.saved.lock().await;
            saved.conversations.insert(
                parent_tid.clone(),
                Conversation {
                    backend: "antigravity".to_owned(),
                    id: parent_tid.clone(),
                    native_id: parent_native.to_owned(),
                    project_id: Value::Null,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    linux_cwd: String::new(),
                    config: EnvConfig::default(),
                    title: "Live Parent".to_owned(),
                    model: "gemini-4-neon".to_owned(),
                    effort: "xhigh".to_owned(),
                    permission_mode: None,
                    permission_revision: 0,
                    available_modes: Vec::new(),
                    created_at: base_ms,
                    updated_at: base_ms,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: super::super::TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: "agy-head-1".to_owned(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    supports_native_side: None,
                    forked_from: None,
                    side: None,
                    remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                    active_turn_id: Some("agy-turn-live".to_owned()),
                    passive_wakeup: Default::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![json!({
                        "id": "agy-turn-live",
                        "status": "inProgress",
                        "turnStartedAtMs": base_ms,
                        "items": [{
                            "id": "u-live",
                            "type": "userMessage",
                            "sentAtMs": base_ms,
                            "content": [{ "type": "text", "text": "帮我检查子代理" }]
                        }]
                    })].into(),
                },
            );
        }

        // 2) 模拟真实 agy acp：tool_call + 无 rawOutput/content 的 tool_call_update(completed)
        service
            .handle_session_update(
                &parent_tid,
                &json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call_live_1",
                    "kind": "other",
                    "title": "Run invoke_subagent",
                    "status": "in_progress",
                    "rawInput": { "Role": "Stream Auditor", "TypeName": "research", "Prompt": prompt }
                }),
            )
            .await;
        service
            .handle_session_update(
                &parent_tid,
                &json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_live_1",
                    "kind": "other",
                    "title": "Run invoke_subagent",
                    "status": "completed"
                }),
            )
            .await;

        // 3) 等待异步实时回填完成：内存轮次写入 _agySubagentNativeId，且已向前端推送带 agentThreadId 的 item/updated 与 relatedThreadsChanged
        let mut bound_event = None;
        for _ in 0..40 {
            let events = service.published_events.lock().unwrap().clone();
            bound_event = events.into_iter().find(|ev| {
                ev["method"] == "item/updated"
                    && ev["params"]["item"]["id"] == "agy-tool-call_live_1"
                    && ev["params"]["item"]["agentThreadId"] == expected_child_tid
            });
            if bound_event.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let bound_item = &bound_event.as_ref().expect("实时回填应立即推送携带 agentThreadId 的 item/updated")["params"]["item"];
        assert!(bound_item.get("completedAtMs").is_none(), "活跃子代理卡片不应暴露 completedAtMs");
        assert!(bound_item.get("_agySpawnAccepted").is_none(), "内部字段不得泄露给前端");
        assert!(bound_item.get("_agySpawnCompletedAtMs").is_none(), "内部字段不得泄露给前端");
        assert!(
            service
                .published_events
                .lock()
                .unwrap()
                .iter()
                .any(|ev| ev["method"] == "remote/relatedThreadsChanged"
                    && ev["params"]["threadId"] == parent_tid),
            "实时回填成功后应通知会话菜单刷新"
        );

        // 4) 活跃期间读取 history 也必须直接返回可点击的 agentThreadId，且不含 completedAtMs
        let history = service
            .history_authorized(&json!({ "threadId": parent_tid }), None)
            .await
            .unwrap();
        let card = history["data"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "agy-tool-call_live_1")
            .unwrap();
        assert_eq!(card["agentThreadId"], expected_child_tid);
        assert_eq!(card["displayStatus"], "active");
        assert_eq!(card["status"], "inProgress");
        assert!(card.get("completedAtMs").is_none());

        // 5) 写入子代理完成转录，随后会话菜单查询 relatedThreads 时应同步把正文卡片由 active 推成 completed
        write_jsonl(
            &gemini_root,
            child_native,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                    "created_at": ts(3_000),
                    "content": envelope(&ts(3_000), parent_native, prompt)
                }),
                json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": ts(4_000), "model": "gemini-4-neon-xhigh",
                    "content": "审查完成"
                }),
            ],
        );
        service.published_events.lock().unwrap().clear();
        let related = service
            .related_threads_impl(&parent_tid, Some(gemini_root))
            .await
            .unwrap();
        assert_eq!(related["completedSubagentCount"], 1);

        let done_event = service
            .published_events
            .lock()
            .unwrap()
            .iter()
            .find(|ev| {
                ev["method"] == "item/updated"
                    && ev["params"]["item"]["id"] == "agy-tool-call_live_1"
                    && ev["params"]["item"]["agentThreadId"] == expected_child_tid
                    && ev["params"]["item"]["displayStatus"] == "completed"
                    && ev["params"]["item"]["status"] == "completed"
            })
            .cloned();
        assert!(done_event.is_some(), "会话菜单核对出子代理终态后应同步推送正文卡片 completed 状态");
        assert!(done_event.unwrap()["params"]["item"]["completedAtMs"].is_u64());
    }

    #[tokio::test]
    async fn reconcile_subagent_cards_persists_completed_timestamp_without_redundant_sse_broadcast() {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = "aaaaaaaa-1111-4111-8111-111111111111";
        let child_done_native = "bbbbbbbb-2222-4222-8222-222222222222";
        let child_active_native = "cccccccc-3333-4333-8333-333333333333";
        let parent_tid = format!("antigravity-{parent_native}");
        let ts = |secs: u64| {
            chrono::DateTime::from_timestamp(1_796_150_000 + secs as i64, 0)
                .unwrap()
                .to_rfc3339()
        };
        let done_ts_ms = (1_796_150_000 + 20) * 1000;
        let active_done_ts_ms = (1_796_150_000 + 40) * 1000;

        write_jsonl(
            &gemini_root,
            child_done_native,
            "transcript.jsonl",
            &[json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": ts(20), "model": "gemini-4-neon-xhigh",
                "content": "已完成"
            })],
        );
        write_jsonl(
            &gemini_root,
            child_active_native,
            "transcript.jsonl",
            &[json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": ts(40), "model": "gemini-4-neon-xhigh",
                "content": "刚刚完成"
            })],
        );

        let mut turns = vec![
            // 旧历史轮次：卡片早已处于 completed，仅缺 completedAtMs 时间戳对齐
            json!({
                "id": "agy-turn-old",
                "status": "completed",
                "items": [{
                    "id": "agy-tool-old",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Historical Auditor",
                    "status": "completed",
                    "displayStatus": "completed",
                    "_agySubagentNativeId": child_done_native
                }]
            }),
            // 活跃跃迁轮次：卡片仍停在 active/inProgress，需要推送可见终态跃迁
            json!({
                "id": "agy-turn-recent",
                "status": "completed",
                "items": [{
                    "id": "agy-tool-recent",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Recent Auditor",
                    "status": "inProgress",
                    "displayStatus": "active",
                    "_agySubagentNativeId": child_active_native
                }]
            }),
        ];

        let resolved = vec![
            ResolvedSubagent {
                thread_id: child_id(&parent_tid, child_done_native).unwrap(),
                parent_thread_id: parent_tid.clone(),
                native_id: child_done_native.to_owned(),
                parent_native_id: parent_native.to_owned(),
                name: "Historical Auditor".to_owned(),
                model: String::new(),
                effort: String::new(),
                status: "completed",
                outcome: Some("completed"),
                started_at_ms: done_ts_ms - 5_000,
                updated_at_ms: done_ts_ms,
                completed_at_ms: Some(done_ts_ms),
                elapsed_ms: 5_000,
                token_usage: Value::Null,
            },
            ResolvedSubagent {
                thread_id: child_id(&parent_tid, child_active_native).unwrap(),
                parent_thread_id: parent_tid.clone(),
                native_id: child_active_native.to_owned(),
                parent_native_id: parent_native.to_owned(),
                name: "Recent Auditor".to_owned(),
                model: String::new(),
                effort: String::new(),
                status: "completed",
                outcome: Some("completed"),
                started_at_ms: active_done_ts_ms - 5_000,
                updated_at_ms: active_done_ts_ms,
                completed_at_ms: Some(active_done_ts_ms),
                elapsed_ms: 5_000,
                token_usage: Value::Null,
            },
        ];

        let outcome = reconcile_turn_subagent_cards_with_changes(&mut turns, &resolved);
        assert!(outcome.persisted_any, "时间戳对齐与状态跃迁均须触发持久化");
        assert_eq!(
            turns[0]["items"][0]["completedAtMs"].as_u64(),
            Some(done_ts_ms),
            "旧轮次 completedAtMs 仍须准确写回落盘数据"
        );
        assert_eq!(
            turns[1]["items"][0]["displayStatus"], "completed",
            "新跃迁轮次必须更新为 completed"
        );
        assert_eq!(
            outcome.visible_changes,
            vec![(1, 0)],
            "仅对发生可见状态跃迁的卡片推送 SSE，不得对纯 completedAtMs 对齐的旧轮次广播冗余 item/updated"
        );

        // 仅含纯 completedAtMs 对齐的场景：persisted_any=true，visible_changes 为空
        let mut only_timestamp = vec![json!({
            "id": "agy-turn-old-only",
            "status": "completed",
            "items": [{
                "id": "agy-tool-old-only",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Historical Auditor",
                "status": "completed",
                "displayStatus": "completed",
                "_agySubagentNativeId": child_done_native
            }]
        })];
        let ts_only = reconcile_turn_subagent_cards_with_changes(&mut only_timestamp, &resolved);
        assert!(ts_only.persisted_any);
        assert!(ts_only.visible_changes.is_empty());
        assert_eq!(only_timestamp[0]["items"][0]["completedAtMs"].as_u64(), Some(done_ts_ms));
    }

    #[tokio::test]
    async fn rewind_watermark_blocks_binding_and_scan_excludes_rewound_branch() {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = "11111111-1111-4111-8111-111111111111";
        let rewound_child = "22222222-2222-4222-8222-222222222222";
        let active_child = "33333333-3333-4333-8333-333333333333";
        let parent_tid = format!("antigravity-{parent_native}");
        let prompt = "请排查 Antigravity 倒带分支子代理是否被错误恢复到活跃列表";

        // 构造含倒带分支的父转录：step 1-2 属于旧分支，后续再次从 step 1 开始的新分支覆盖它
        write_jsonl(
            &gemini_root,
            parent_native,
            "transcript.jsonl",
            &[
                json!({
                    "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                    "created_at": "2026-12-02T03:00:00Z",
                    "content": "<USER_REQUEST>\n原提问\n</USER_REQUEST>"
                }),
                json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": "2026-12-02T03:00:01Z",
                    "tool_calls": [{
                        "name": "invoke_subagent",
                        "args": { "Role": "\"Rewound Auditor\"", "Prompt": serde_json::to_string(prompt).unwrap() }
                    }]
                }),
                json!({
                    "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                    "created_at": "2026-12-02T03:00:02Z",
                    "content": format!("Created the following subagent:\n{{\n  \"conversationId\": \"{rewound_child}\"\n}}")
                }),
                // 倒带后重新发送 USER_INPUT（step_index 回退到 0 且时间更新），再重新执行 step 1-2
                json!({
                    "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                    "created_at": "2026-12-02T03:05:00Z",
                    "content": "<USER_REQUEST>\n编辑后的新提问\n</USER_REQUEST>"
                }),
                json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": "2026-12-02T03:05:01Z",
                    "tool_calls": [{
                        "name": "invoke_subagent",
                        "args": { "Role": "\"Active Auditor\"", "Prompt": serde_json::to_string(prompt).unwrap() }
                    }]
                }),
                json!({
                    "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                    "created_at": "2026-12-02T03:05:02Z",
                    "content": format!("Created the following subagent:\n{{\n  \"conversationId\": \"{active_child}\"\n}}")
                }),
            ],
        );

        let scanned = scan_parent_subagents(&parent_tid, parent_native, &[], Some(&gemini_root), false);
        assert!(scanned.complete);
        let found_ids: Vec<&str> = scanned.entries.iter().map(|e| e.rec.native_id.as_str()).collect();
        assert_eq!(found_ids, vec![active_child], "倒带废弃分支的子代理不得出现在扫描结果中");

        // 设置 rewound_transcript_len >= 文件长度时，backfill_unbound_subagents_from_transcript 必须拦截旧内容回填
        let transcript_len = std::fs::metadata(
            gemini_root
                .join("antigravity-cli/brain")
                .join(parent_native)
                .join(".system_generated/logs/transcript.jsonl"),
        )
        .unwrap()
        .len();
        let service = Antigravity::new(dir.path()).unwrap();
        *service.test_gemini_root.lock().unwrap() = Some(gemini_root);
        {
            let mut saved = service.saved.lock().await;
            saved.conversations.insert(
                parent_tid.clone(),
                Conversation {
                    backend: "antigravity".to_owned(),
                    id: parent_tid.clone(),
                    native_id: parent_native.to_owned(),
                    project_id: Value::Null,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    linux_cwd: String::new(),
                    config: EnvConfig::default(),
                    title: "Rewound Parent".to_owned(),
                    model: "gemini-4-neon".to_owned(),
                    effort: "xhigh".to_owned(),
                    permission_mode: None,
                    permission_revision: 0,
                    available_modes: Vec::new(),
                    created_at: 1_796_180_400_000,
                    updated_at: 1_796_180_400_000,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: super::super::TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: "agy-head-rewind".to_owned(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    supports_native_side: None,
                    forked_from: None,
                    side: None,
                    remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: Default::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: Some(transcript_len),
                    turns: vec![json!({
                        "id": "agy-turn-after-rewind",
                        "status": "completed",
                        "turnStartedAtMs": 1_796_180_700_000u64,
                        "items": [{
                            "id": "agy-tool-after-rewind",
                            "type": "collabAgentToolCall",
                            "source": "antigravity",
                            "tool": "spawn_agent",
                            "displayName": "Active Auditor",
                            "displayStatus": "active",
                            "status": "inProgress",
                            "_agySpawnAccepted": true,
                            "arguments": { "Role": "Active Auditor", "Prompt": prompt }
                        }]
                    })].into(),
                },
            );
        }
        assert_eq!(
            service
                .backfill_unbound_subagents_from_transcript(&parent_tid, None, false, false)
                .await,
            0,
            "文件尚未增长越过倒带水位时不得回填旧子代理"
        );
    }

    #[test]
    fn active_turn_skips_unaccepted_sibling_and_parent_failure_preserves_accepted_spawn() {
        let parent_native = "11111111-1111-4111-8111-111111111119";
        let child_native = "44444444-4444-4444-8444-444444444444";
        let prompt = "校验并行启动两个同名子代理时未受理卡片绝不抢绑另一张已受理卡片的 ID";
        let candidates = vec![SubagentSpawnCandidate {
            native_id: child_native.to_owned(),
            display_name: "Twin Auditor".to_owned(),
            role: "Twin Auditor".to_owned(),
            type_name: "research".to_owned(),
            requested_model: String::new(),
            prompt_raw: serde_json::to_string(prompt).unwrap(),
            turn_user_texts: vec!["检查并行子代理".to_owned()],
            turn_started_at_ms: 1_796_182_000_000,
            completed_at_ms: Some(1_796_182_001_000),
            display_status: "active".to_owned(),
        }];
        let mut turns = vec![json!({
            "id": "agy-turn-active",
            "status": "inProgress",
            "turnStartedAtMs": 1_796_182_000_000u64,
            "items": [
                {
                    "id": "u-1",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "检查并行子代理" }]
                },
                // 卡片 1 仍在执行中（未收到 tool_call_update completed），不能提前绑定
                {
                    "id": "agy-tool-unaccepted",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Twin Auditor",
                    "displayStatus": "active",
                    "status": "inProgress",
                    "startedAtMs": 1_796_182_000_100u64,
                    "arguments": { "Role": "Twin Auditor", "Prompt": prompt }
                },
                // 卡片 2 已受理（_agySpawnAccepted: true），应绑定 child_native
                {
                    "id": "agy-tool-accepted",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Twin Auditor",
                    "displayStatus": "active",
                    "status": "inProgress",
                    "startedAtMs": 1_796_182_000_200u64,
                    "_agySpawnAccepted": true,
                    "_agySpawnCompletedAtMs": 1_796_182_001_000u64,
                    "arguments": { "Role": "Twin Auditor", "Prompt": prompt }
                }
            ]
        })];

        let changed = bind_managed_turn_subagents(
            parent_native,
            &mut turns,
            &candidates,
            Some("agy-turn-active"),
        );
        assert_eq!(changed.len(), 1);
        assert!(
            turns[0]["items"][1].get("_agySubagentNativeId").is_none(),
            "活跃轮次里未受理的兄弟卡片不得提前绑定"
        );
        assert_eq!(turns[0]["items"][2]["_agySubagentNativeId"], child_native);

        // 父轮次失败收尾时，已受理但尚未绑定的子代理卡片不得被误改成 failed；未受理卡片则照常收尾为 failed
        let mut fail_turn = json!({
            "id": "agy-turn-fail",
            "status": "inProgress",
            "items": [
                {
                    "id": "agy-tool-pending",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "displayStatus": "active",
                    "status": "inProgress"
                },
                {
                    "id": "agy-tool-accepted-unbound",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "displayStatus": "active",
                    "status": "inProgress",
                    "_agySpawnAccepted": true
                }
            ]
        });
        projection::finalize_turn_items(&mut fail_turn, true, false, 1_796_182_010_000);
        assert_eq!(fail_turn["items"][0]["status"], "failed");
        assert_eq!(
            fail_turn["items"][1]["status"], "inProgress",
            "已受理但尚未异步回填 ID 的子代理卡片不得被父轮失败覆盖"
        );
    }

    #[tokio::test]
    async fn interrupted_card_excluded_and_incomplete_discovery_blocks_status_writeback() {
        let interrupted_card = json!({
            "id": "agy-tool-int",
            "type": "collabAgentToolCall",
            "source": "antigravity",
            "displayStatus": "interrupted",
            "status": "interrupted"
        });
        assert!(
            !is_unbound_managed_subagent_card(&interrupted_card),
            "已中断的未绑定卡片不得再被视为待回填目标"
        );

        // 父转录缺失导致 discovery.complete == false 时，related_threads_impl 不得把已绑定卡片覆写成 interrupted
        let dir = tempfile::tempdir().unwrap();
        let empty_root = dir.path().join("empty-gemini-root");
        let parent_native = "55555555-5555-4555-8555-555555555555";
        let child_native = "66666666-6666-4666-8666-666666666666";
        let parent_tid = format!("antigravity-{parent_native}");
        let service = Antigravity::new(dir.path()).unwrap();
        *service.test_gemini_root.lock().unwrap() = Some(empty_root.clone());
        {
            let mut saved = service.saved.lock().await;
            saved.conversations.insert(
                parent_tid.clone(),
                Conversation {
                    backend: "antigravity".to_owned(),
                    id: parent_tid.clone(),
                    native_id: parent_native.to_owned(),
                    project_id: Value::Null,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    linux_cwd: String::new(),
                    config: EnvConfig::default(),
                    title: "Incomplete Discovery Parent".to_owned(),
                    model: "gemini-4-neon".to_owned(),
                    effort: "xhigh".to_owned(),
                    permission_mode: None,
                    permission_revision: 0,
                    available_modes: Vec::new(),
                    created_at: 1_796_182_000_000,
                    updated_at: 1_796_182_000_000,
                    pinned: false,
                    unread: false,
                    deleted: false,
                    discovered: false,
                    history_loaded: true,
                    local_transcript_mtime_ms: 0,
                    local_transcript_len: 0,
                    local_projection_version: super::super::TRANSCRIPT_PROJECTION_VERSION,
                    observed_checkpoint_step: None,
                    observed_usage_step: None,
                    edit_history_head: "agy-head-inc".to_owned(),
                    token_usage: Value::Null,
                    goal: Value::Null,
                    supports_native_goal: None,
                    supports_native_fork: None,
                    supports_native_side: None,
                    forked_from: None,
                    side: None,
                    remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                    active_turn_id: None,
                    passive_wakeup: Default::default(),
                    compaction: json!({ "state": "idle" }),
                    compaction_model_restore: None,
                    superseded_native_ids: Vec::new(),
                    rewound_transcript_len: None,
                    turns: vec![json!({
                        "id": "agy-turn-1",
                        "status": "completed",
                        "items": [{
                            "id": "agy-tool-bound",
                            "type": "collabAgentToolCall",
                            "source": "antigravity",
                            "displayStatus": "active",
                            "status": "inProgress",
                            "_agySubagentNativeId": child_native
                        }]
                    })].into(),
                },
            );
        }
        // 写入含损坏行的父转录以触发 discovery.complete = false
        let logs = empty_root
            .join("antigravity-cli/brain")
            .join(parent_native)
            .join(".system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("transcript.jsonl"), "{corrupt json line\n").unwrap();

        let related = service
            .related_threads_impl(&parent_tid, Some(empty_root))
            .await
            .unwrap();
        assert_eq!(related["subagentsComplete"], false);

        let saved = service.saved.lock().await;
        let card = &saved.conversations[&parent_tid].turns[0]["items"][0];
        assert_eq!(
            card["displayStatus"], "active",
            "discovery 不完整时严禁将正文已绑定卡片错误写回为 interrupted"
        );
    }

    #[test]
    fn prompt_matching_handles_crlf_too_short_literal_marker_and_time_conflict() {
        let parent_native = "11111111-1111-4111-8111-111111111120";
        let full_prompt = "核对 Antigravity 截断提示词前缀与时间冲突保护边界条件是否严密";
        let raw_json = serde_json::to_string(full_prompt).unwrap();
        let prefix: String = raw_json.chars().take(24).collect();
        let crlf_truncated = format!("{prefix}\r\n<truncated 256 bytes>");
        assert_eq!(
            prompt_match_kind(full_prompt, &crlf_truncated),
            PromptMatch::TruncatedPrefix,
            "CRLF 截断尾标应正确解码前缀并命中 TruncatedPrefix"
        );

        assert_eq!(
            prompt_match_kind("short", "\"short\""),
            PromptMatch::Exact
        );
        assert_eq!(
            prompt_match_kind("short", "\"sh\n<truncated 10 bytes>"),
            PromptMatch::TooShort,
            "短于 16 字符的截断前缀应返回 TooShort 而非 Missing"
        );

        // 正文内部包含字面 "\n<truncated " 但没有完整数字尾标时，不得误判为截断前缀
        let literal_prompt = "说明日志格式：\n<truncated 示例文本> 请保留原文";
        assert_eq!(
            prompt_match_kind(literal_prompt, literal_prompt),
            PromptMatch::Exact
        );
        assert_eq!(
            prompt_match_kind(
                "说明日志格式：其它完全不同的任务内容",
                "说明日志格式：\n<truncated 示例文本> 请保留原文"
            ),
            PromptMatch::Mismatch
        );

        // TruncatedPrefix 遇到 >10 分钟时间冲突时不得跨时间段误绑
        let candidates = vec![SubagentSpawnCandidate {
            native_id: "77777777-7777-4777-8777-777777777777".to_owned(),
            display_name: "Auditor".to_owned(),
            role: "Auditor".to_owned(),
            type_name: "research".to_owned(),
            requested_model: String::new(),
            prompt_raw: crlf_truncated,
            turn_user_texts: vec!["核对边界".to_owned()],
            turn_started_at_ms: 1_700_000_000_000,
            completed_at_ms: Some(1_700_000_001_000),
            display_status: "completed".to_owned(),
        }];
        let mut turns = vec![json!({
            "id": "agy-turn-far",
            "status": "completed",
            "turnStartedAtMs": 1_700_001_000_000u64, // 相差 1000s > 600s
            "items": [
                { "id": "u", "type": "userMessage", "content": [{ "type": "text", "text": "核对边界" }] },
                {
                    "id": "agy-tool-far",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "displayName": "Auditor",
                    "displayStatus": "active",
                    "status": "inProgress",
                    "_agySpawnCompletedAtMs": 1_700_001_001_000u64,
                    "arguments": { "Role": "Auditor", "Prompt": full_prompt }
                }
            ]
        })];
        assert!(
            bind_managed_turn_subagents(parent_native, &mut turns, &candidates, None).is_empty(),
            "超过 10 分钟时间冲突时不得使用 TruncatedPrefix 跨轮误绑"
        );
    }

    #[test]
    #[ignore = "需通过 ELVES_AGY_REAL_PARENT_ID 指定本机真实 AGY 会话 ID，仅只读核对"]
    fn reads_real_local_antigravity_parent_subagents_read_only() {
        let parent_native = std::env::var("ELVES_AGY_REAL_PARENT_ID").expect("ELVES_AGY_REAL_PARENT_ID");
        let root = directories::BaseDirs::new().unwrap().home_dir().join(".gemini");
        let parent_tid = format!("antigravity-{parent_native}");
        let scanned = scan_parent_subagents(&parent_tid, &parent_native, &[], Some(&root), false);
        assert!(scanned.complete, "真实父会话转录扫描应完整: {:?}", scanned.error);
        let need_ids: Vec<String> = scanned
            .entries
            .iter()
            .filter(|e| e.needs_occupancy)
            .map(|e| e.rec.native_id.clone())
            .collect();
        let occupancy = local_store::local_session_occupancy(&root, &need_ids);
        let resolved = finalize_scanned_subagents(scanned.entries, false, &occupancy);
        assert!(!resolved.is_empty(), "应发现至少一个真实子智能体");
        for item in &resolved {
            eprintln!(
                "real subagent: id={} name={:?} model={:?} effort={:?} status={} outcome={:?} elapsed={}ms",
                item.native_id, item.name, item.model, item.effort, item.status, item.outcome, item.elapsed_ms
            );
            let parsed = local_store::read_subagent_local_transcript(&root, &item.native_id, &item.parent_native_id)
                .expect("子智能体转录应可解析");
            assert!(!parsed.turns.is_empty());
            assert_eq!(parsed.turns[0]["items"][0]["type"], "userMessage");
        }
    }

    #[test]
    fn discovers_run_workflow_children_from_summary_db_while_excluding_rewound_subagents() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let parent_native = "11111111-1111-4111-8111-111111111111";
        let workflow_child = "22222222-2222-4222-8222-222222222222";
        let rewound_child = "33333333-3333-4333-8333-333333333333";

        let cli_dir = root.join("antigravity-cli");
        let parent_logs = cli_dir
            .join("brain")
            .join(parent_native)
            .join(".system_generated/logs");
        let child_logs = cli_dir
            .join("brain")
            .join(workflow_child)
            .join(".system_generated/logs");
        std::fs::create_dir_all(&parent_logs).unwrap();
        std::fs::create_dir_all(&child_logs).unwrap();

        // 父转录包含一段已 /rewind 的 invoke_subagent 与已 /rewind 的 run_workflow，以及生效分支中的 run_workflow。
        let rewound_wf_child = "44444444-4444-4444-8444-444444444444";
        let ghost_wf_child = "55555555-5555-4555-8555-555555555555";
        let rewound_wf_logs = cli_dir
            .join("brain")
            .join(rewound_wf_child)
            .join(".system_generated/logs");
        std::fs::create_dir_all(&rewound_wf_logs).unwrap();

        let parent_jsonl = [
            json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:00:00Z","content":"旧请求"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"2026-12-06T01:00:01Z","tool_calls":[{"name":"invoke_subagent","args":{"Role":"旧代理","TypeName":"research","Prompt":"x"}},{"name":"run_workflow","args":{"Description":"旧工作流"}}]}),
            json!({"type":"GENERIC","step_index":2,"status":"DONE","source":"MODEL","created_at":"2026-12-06T01:00:02Z","content":format!("Created the following subagent:\n{{\"conversationId\":\"{rewound_child}\"}}")}),
            json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:05:00Z","content":"新工作流请求"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"2026-12-06T01:05:01Z","tool_calls":[{"name":"run_workflow","args":{"Description":"并行检查"}}]}),
        ]
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        std::fs::write(parent_logs.join("transcript_full.jsonl"), format!("{parent_jsonl}\n")).unwrap();
        // 真实时序：子转录 01:05:02 开始、01:05:05.100 完成，摘要库晚 400ms 写为 01:05:05.500；
        // finalize 后必须正确识别为 completed 且耗时 ~3.1s（绝非 interrupted / active 或 0ms）。
        std::fs::write(
            child_logs.join("transcript.jsonl"),
            format!(
                "{}\n{}\n",
                json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:05:02.000Z","content":"执行检查"}),
                json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"2026-12-06T01:05:05.100Z","model":"gemini-4-neon","content":"工作流节点完成"})
            ),
        )
        .unwrap();
        std::fs::write(
            rewound_wf_logs.join("transcript.jsonl"),
            format!(
                "{}\n",
                json!({"type":"PLANNER_RESPONSE","step_index":0,"status":"DONE","created_at":"2026-12-06T01:00:05.000Z","content":"已回退的工作流节点"})
            ),
        )
        .unwrap();

        let conn = rusqlite::Connection::open(cli_dir.join("conversation_summaries.db")).unwrap();
        conn.execute(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT, preview TEXT, last_modified_time TEXT, app_data_dir TEXT)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
            rusqlite::params![workflow_child, parent_native, "Workflow 检查节点", "2026-12-06T01:05:05.500Z"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
            rusqlite::params![rewound_child, parent_native, "被回退的子代理", "2026-12-06T01:00:03Z"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
            rusqlite::params![rewound_wf_child, parent_native, "被回退的 Workflow", "2026-12-06T01:00:05Z"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
            rusqlite::params![ghost_wf_child, parent_native, "无盘文件幽灵节点", "2026-12-06T01:05:06Z"],
        )
        .unwrap();
        drop(conn);

        let parent_tid = format!("antigravity-{parent_native}");
        let scanned = scan_parent_subagents(&parent_tid, parent_native, &[], Some(root), false);
        assert!(scanned.complete, "{:?}", scanned.error);
        let ids: Vec<&str> = scanned
            .entries
            .iter()
            .map(|e| e.rec.native_id.as_str())
            .collect();
        assert_eq!(
            ids,
            vec![workflow_child],
            "应发现有效 run_workflow 子会话，并排除已 /rewind 的子代理、已 /rewind 的 workflow 与无盘文件幽灵行"
        );
        assert_eq!(scanned.entries[0].rec.name, "Workflow 检查节点");
        assert_eq!(scanned.entries[0].rec.type_name, "workflow");

        let resolved = finalize_scanned_subagents(scanned.entries, false, &BTreeMap::new());
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].status, "idle");
        assert_eq!(resolved[0].outcome, Some("completed"), "摘要库晚于末步落盘不得误判为 interrupted");
        assert_eq!(resolved[0].elapsed_ms, 3100, "workflow 子代理耗时应按首末步差计算，不得恒为 0ms");

        // turns_subagent_signature 必须覆盖 run_workflow 状态变更。
        let sig_empty = turns_subagent_signature(&[]);
        let sig_wf = turns_subagent_signature(&[json!({
            "id": "t1",
            "turnStartedAtMs": 1000,
            "items": [{ "id": "wf-1", "type": "dynamicToolCall", "tool": "run_workflow", "status": "completed" }]
        })]);
        assert_ne!(sig_empty, sig_wf, "turns_subagent_signature 必须感知 run_workflow");

        // 非本地（WSL）扫描不得直开 9P SQLite，须标记 needs_wsl_workflow_discovery 交由异步 WSL 只读查询处理。
        let wsl_scan = scan_parent_subagents_with_options(
            &parent_tid,
            parent_native,
            &[],
            Some(root),
            false,
            false,
            None,
        );
        assert!(wsl_scan.needs_wsl_workflow_discovery);
        assert!(wsl_scan.entries.is_empty());

        // 两段式时间窗口边界回归：2 秒内的后续回合事件不得覆盖真正前置事件，零时间戳生效事件须保守放行。
        assert!(
            !is_workflow_child_rewound(1100, &[(1000, true), (2900, false)]),
            "生效 Turn 1 子代理不得被 1.8s 后的已回退 Turn 2 误杀"
        );
        assert!(
            is_workflow_child_rewound(1100, &[(1000, false), (2900, true)]),
            "已回退 Turn 1 子代理不得被 1.8s 后的新 Turn 2 复活"
        );
        assert!(
            !is_workflow_child_rewound(1500, &[(1000, false), (0, true)]),
            "生效分支缺少时间戳时应保守不排除有效子代理"
        );
        assert!(
            !is_workflow_child_rewound(100_000, &[(10_000, false), (100_420, true)]),
            "历史回退事件不得架空 2s 容差窗误杀秒级/毫秒级时钟差下新启动的有效子代理"
        );

        // 同 step_index 先 RUNNING（带创建回执）后 ERROR 升级：不得重复建 spawns，且必须传递 spawn_failed；
        // 末槽位停在后台 run_command RUNNING 后出现孤立创建回执时，Overflow 须放行兜底补收。
        let mut obs = SubagentObserver::default();
        let mut turns = vec![json!({
            "id": "t-obs",
            "items": [{
                "id": "agy-local-tool-1-0",
                "type": "collabAgentToolCall",
                "tool": "spawn_agent",
                "status": "completed",
            }]
        })];
        obs.observe(
            parent_native,
            &json!({"type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"DONE","tool_calls":[{"name":"invoke_subagent","args":{"Role":"校验","TypeName":"research","Prompt":"check"}}]}),
            1000,
            &mut turns,
        );
        let child_dup = "66666666-6666-4666-8666-666666666666";
        obs.observe(
            parent_native,
            &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_dup}\"}}")}),
            1100,
            &mut turns,
        );
        obs.observe(
            parent_native,
            &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"ERROR","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_dup}\"}}")}),
            1200,
            &mut turns,
        );
        // 后台 run_command 占满末槽位停在 RUNNING 后，更晚的孤立创建回执必须能落入兜底。
        obs.observe(
            parent_native,
            &json!({"type":"PLANNER_RESPONSE","step_index":3,"source":"MODEL","status":"DONE","tool_calls":[{"name":"run_command","args":{"CommandLine":"npm run dev"}}]}),
            1300,
            &mut turns,
        );
        obs.observe(
            parent_native,
            &json!({"type":"GENERIC","step_index":4,"source":"MODEL","status":"RUNNING","content":"background started"}),
            1400,
            &mut turns,
        );
        let child_orphan = "77777777-7777-4777-8777-777777777777";
        obs.observe(
            parent_native,
            &json!({"type":"GENERIC","step_index":7,"source":"MODEL","status":"DONE","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_orphan}\"}}")}),
            1500,
            &mut turns,
        );
        assert_eq!(turns[0]["items"][0]["status"], "failed");
        assert_eq!(obs.spawns.len(), 1, "同 step RUNNING+ERROR 不得重复 push spawns");
        assert_eq!(obs.spawns[0].display_status, "failed");
        let discovered = obs.into_discovered();
        assert_eq!(discovered.len(), 2, "应同时保留同 step 升级项与 Overflow 兜底项");
        assert!(discovered.iter().any(|r| r.native_id == child_dup && r.spawn_failed));
        assert!(discovered.iter().any(|r| r.native_id == child_orphan));

        // 回归：卡片回写 status="failed" 的 collect_from_turns 记录经 merge_from 合并到权威 spawn_failed=false 时，
        // 绝不得把恢复/续跑的子代理重新锁死为 spawn_failed=true。
        let mut authoritative = DiscoveredSubagent {
            native_id: "88888888-8888-4888-8888-888888888888".to_owned(),
            parent_native_id: parent_native.to_owned(),
            name: "已恢复子代理".to_owned(),
            type_name: "research".to_owned(),
            requested_model: String::new(),
            started_at_ms: 1000,
            last_activation_ms: 1000,
            fallback_updated_at_ms: 0,
            activation_count: 1,
            last_reply_ms: None,
            reply_count: 0,
            killed_at_ms: None,
            spawn_failed: false,
        };
        let mut stale_failed_card = authoritative.clone();
        stale_failed_card.spawn_failed = true;
        authoritative.merge_from(stale_failed_card);
        assert!(
            !authoritative.spawn_failed,
            "回写失败卡片不得经 merge_from 污染权威 spawn_failed=false"
        );

        // 回归：同 step_index 的 RUNNING 与迟到 DONE/ERROR 之间若已到达该子代理的 SYSTEM_MESSAGE 回信，
        // 卡片与 spawns 必须保持 completed 且清除 spawn_failed，绝不倒退为 active/failed。
        let mut obs_reply = SubagentObserver::default();
        let mut turns_reply = vec![json!({
            "id": "t-reply-race",
            "items": [{
                "id": "agy-local-tool-1-0",
                "type": "collabAgentToolCall",
                "tool": "spawn_agent",
                "status": "inProgress",
            }]
        })];
        let child_reply = "99999999-9999-4999-8999-999999999999";
        obs_reply.observe(
            parent_native,
            &json!({"type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"DONE","tool_calls":[
                {"name":"invoke_subagent","args":{"Role":"速回","TypeName":"research","Prompt":"fast"}},
                {"name":"read_file","args":{"Path":"a.rs"}}
            ]}),
            0,
            &mut turns_reply,
        );
        let base_ts = 1_796_515_201_000_u64; // 2026-12-06T00:00:01Z
        obs_reply.observe(
            parent_native,
            &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_reply}\"}}")}),
            base_ts,
            &mut turns_reply,
        );
        obs_reply.observe(
            parent_native,
            &json!({"type":"SYSTEM_MESSAGE","step_index":3,"source":"SYSTEM","content":format!("{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T00:00:02Z sender={child_reply} priority=MESSAGE_PRIORITY_NORMAL content=done\n</SYSTEM_MESSAGE>")}),
            base_ts + 1_000,
            &mut turns_reply,
        );
        obs_reply.observe(
            parent_native,
            &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"DONE","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_reply}\"}}")}),
            base_ts + 2_000,
            &mut turns_reply,
        );
        assert_eq!(turns_reply[0]["items"][0]["status"], "completed");
        assert_eq!(turns_reply[0]["items"][0]["displayStatus"], "completed");
        assert_eq!(obs_reply.spawns[0].display_status, "completed");
        let reply_disc = obs_reply.into_discovered();
        assert!(!reply_disc[0].spawn_failed);
        assert!(parent_reply_covers_latest_activation(&reply_disc[0]).is_some());

        // 孤立兜底分支（无 batch）下同样须复用已有 last_activation_ms，避免迟到 DONE 破坏回信覆盖判定。
        let mut obs_orphan_reply = SubagentObserver::default();
        let mut empty_turns = Vec::new();
        let child_orphan_reply = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        obs_orphan_reply.observe(
            parent_native,
            &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_orphan_reply}\"}}")}),
            base_ts,
            &mut empty_turns,
        );
        obs_orphan_reply.observe(
            parent_native,
            &json!({"type":"SYSTEM_MESSAGE","step_index":3,"source":"SYSTEM","content":format!("{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T00:00:02Z sender={child_orphan_reply} priority=MESSAGE_PRIORITY_NORMAL content=done\n</SYSTEM_MESSAGE>")}),
            base_ts + 1_000,
            &mut empty_turns,
        );
        obs_orphan_reply.observe(
            parent_native,
            &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"DONE","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_orphan_reply}\"}}")}),
            base_ts + 2_000,
            &mut empty_turns,
        );
        let orphan_disc = obs_orphan_reply.into_discovered();
        assert!(parent_reply_covers_latest_activation(&orphan_disc[0]).is_some());
    }
}
