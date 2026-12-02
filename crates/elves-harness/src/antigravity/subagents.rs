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

enum BatchCallKind {
    InvokeSubagent {
        item_id: String,
        name: String,
        type_name: String,
        requested_model: String,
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

struct PendingBatch {
    min_step: u64,
    calls: Vec<BatchCallKind>,
    cursor: usize,
}

/// 在解析 AGY 本地 JSONL 转录时同步追踪 `invoke_subagent` / `send_message` / `manage_subagents`
/// 与子智能体回信事件，并就地将父会话里的 `invoke_subagent` 工具项升级为可点击的 `collabAgentToolCall`。
#[derive(Default)]
pub(crate) struct SubagentObserver {
    batch: Option<PendingBatch>,
    order: Vec<String>,
    records: BTreeMap<String, DiscoveredSubagent>,
    item_to_child: Vec<(String, String)>,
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
                        let type_name = unwrap_arg_string(&args["TypeName"]).unwrap_or_default();
                        let requested_model = unwrap_arg_string(&args["Model"])
                            .filter(|m| !m.eq_ignore_ascii_case("inherit"))
                            .unwrap_or_default();
                        entries.push(BatchCallKind::InvokeSubagent {
                            item_id,
                            name: display,
                            type_name,
                            requested_model,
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
            self.batch = Some(PendingBatch {
                min_step: step.saturating_add(1),
                calls: entries,
                cursor: 0,
            });
            return;
        }

        if kind == "GENERIC" && source == "MODEL" {
            let status = row["status"].as_str().unwrap_or("");
            let content = row["content"].as_str().unwrap_or("");
            if let Some(mut batch) = self.batch.take()
                && step >= batch.min_step
                && batch.cursor < batch.calls.len()
            {
                match &batch.calls[batch.cursor] {
                    BatchCallKind::InvokeSubagent {
                        item_id,
                        name,
                        type_name,
                        requested_model,
                        started_at_ms,
                    } => {
                        if let Some(child_native) = extract_created_subagent_id(content)
                            && child_native != parent_native_id
                        {
                            let effective_start = if *started_at_ms > 0 {
                                *started_at_ms
                            } else {
                                ts_ms
                            };
                            let rec = DiscoveredSubagent {
                                native_id: child_native.clone(),
                                parent_native_id: parent_native_id.to_owned(),
                                name: name.clone(),
                                type_name: type_name.clone(),
                                requested_model: requested_model.clone(),
                                started_at_ms: effective_start,
                                last_activation_ms: effective_start,
                                activation_count: 1,
                                last_reply_ms: None,
                                reply_count: 0,
                                killed_at_ms: None,
                                spawn_failed: status == "ERROR",
                            };
                            self.record_discovered(rec);
                            self.item_to_child.push((item_id.clone(), child_native.clone()));
                            upgrade_turn_item(
                                turns,
                                item_id,
                                name,
                                Some(&child_native),
                                if status == "ERROR" { "failed" } else { "active" },
                            );
                        } else if status == "ERROR" {
                            upgrade_turn_item(turns, item_id, name, None, "failed");
                        }
                    }
                    BatchCallKind::SendMessage { recipient, ts_ms: call_ts } => {
                        if status == "DONE"
                            && let Some(rec) = self.records.get_mut(recipient)
                        {
                            let act = (*call_ts).max(ts_ms);
                            if act > rec.last_activation_ms {
                                rec.last_activation_ms = act;
                            }
                            rec.activation_count = rec.activation_count.saturating_add(1);
                            for (item_id, child_id) in &self.item_to_child {
                                if child_id == recipient {
                                    set_turn_item_status(turns, item_id, "active");
                                }
                            }
                        }
                    }
                    BatchCallKind::ManageSubagents {
                        action,
                        targets,
                        ts_ms: call_ts,
                    } => {
                        if status == "DONE" {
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
                                }
                            }
                        }
                    }
                    BatchCallKind::Other => {}
                }
                batch.cursor += 1;
                batch.min_step = step.saturating_add(1);
                if batch.cursor < batch.calls.len() {
                    self.batch = Some(batch);
                }
                return;
            }
            // 兜底：若前序 PLANNER_RESPONSE 行损坏/缺失导致批次中断，仍从原生 GENERIC 创建回执中补收子智能体。
            if let Some(child_native) = extract_created_subagent_id(content)
                && child_native != parent_native_id
            {
                self.record_discovered(DiscoveredSubagent {
                    native_id: child_native,
                    parent_native_id: parent_native_id.to_owned(),
                    name: "子智能体".to_owned(),
                    type_name: String::new(),
                    requested_model: String::new(),
                    started_at_ms: ts_ms,
                    last_activation_ms: ts_ms,
                    activation_count: 1,
                    last_reply_ms: None,
                    reply_count: 0,
                    killed_at_ms: None,
                    spawn_failed: status == "ERROR",
                });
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
                for (item_id, child_id) in &self.item_to_child {
                    if child_id == &sender {
                        set_turn_item_status(turns, item_id, "completed");
                    }
                }
            }
            return;
        }

        // 新用户消息或新一轮模型规划才结束当前工具批次；ERROR_MESSAGE/CHECKPOINT 等异步中间步骤保留批次。
        if kind == "USER_INPUT" || source == "USER" || kind == "PLANNER_RESPONSE" {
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

/// 将核对后的子智能体真实状态（已完成/失败/已停止/执行中）回填到父会话正文的 `collabAgentToolCall` 卡片，
/// 避免未向父会话发回信或刚收尾的子智能体在父正文中长期停留“开始工作”。
pub(crate) fn reconcile_turn_subagent_cards(turns: &mut [Value], resolved: &[ResolvedSubagent]) {
    if resolved.is_empty() {
        return;
    }
    let by_native: std::collections::HashMap<&str, &ResolvedSubagent> = resolved
        .iter()
        .map(|item| (item.native_id.as_str(), item))
        .collect();
    for turn in turns.iter_mut() {
        let Some(items) = turn["items"].as_array_mut() else {
            continue;
        };
        for item in items.iter_mut() {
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
            item["displayStatus"] = json!(display_status);
            item["status"] = json!(match display_status {
                "active" => "inProgress",
                "failed" => "failed",
                "interrupted" => "interrupted",
                _ => "completed",
            });
            if let Some(done) = info.completed_at_ms {
                item["completedAtMs"] = json!(done);
            }
        }
    }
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
                || matches!(tool, "invoke_subagent" | "send_message" | "manage_subagents");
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
}

fn note_incomplete(complete: &mut bool, error: &mut Option<String>, reason: impl Into<String>) {
    *complete = false;
    if error.is_none() {
        *error = Some(reason.into());
    }
}

fn scan_parent_subagents(
    root_parent_thread_id: &str,
    root_parent_native_id: &str,
    parent_turns: &[Value],
    gemini_root: Option<&Path>,
    parent_active: bool,
) -> ScannedDiscovery {
    let mut initial_order: Vec<String> = Vec::new();
    let mut initial_map: BTreeMap<String, DiscoveredSubagent> = BTreeMap::new();
    let mut complete = true;
    let mut error: Option<String> = None;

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
                    for raw in text.lines() {
                        let trimmed = raw.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
                            had_corrupt = true;
                            observer.interrupt();
                            continue;
                        };
                        let ts_ms = entry["created_at"]
                            .as_str()
                            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
                            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                            .unwrap_or(0);
                        observer.observe(root_parent_native_id, &entry, ts_ms, &mut dummy_turns);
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
                .max(started_at_ms);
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
            local_store::wsl_session_occupancy(&config.distribution, &config.user, &native_ids).await
        }
    }

    async fn cached_subagent_discovery(
        &self,
        parent_id: &str,
        parent_native_id: &str,
        parent_turn_count: usize,
        parent_active: bool,
        transcript_sig: Option<(u64, u64)>,
        memory_subagents_sig: u64,
    ) -> Option<ResolvedDiscovery> {
        let mut cache = self.subagent_discovery_cache.lock().await;
        let entry = cache.get_mut(parent_id)?;
        if entry.parent_native_id == parent_native_id
            && entry.parent_turn_count == parent_turn_count
            && entry.parent_active == parent_active
            && entry.transcript_sig == transcript_sig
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
        let gemini_root = match gemini_root_override {
            Some(root) => Some(root),
            None => self.resolve_gemini_root(&c.config).await,
        };
        let parent_id = c.id.clone();
        let parent_native_id = c.native_id.clone();
        let parent_turn_count = c.turns.len();
        let parent_active = c.active();
        let memory_subagents_sig = turns_subagent_signature(&c.turns);
        let transcript_sig = if use_cache {
            if let Some(root) = gemini_root.clone() {
                let native = parent_native_id.clone();
                tokio::task::spawn_blocking(move || match local_store::probe_local_transcript_file(&root, &native) {
                    local_store::TranscriptProbe::Found(_, mtime, len) => Some((mtime, len)),
                    _ => None,
                })
                .await
                .ok()
                .flatten()
            } else {
                None
            }
        } else {
            None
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
        let mut scanned = tokio::task::spawn_blocking(move || {
            scan_parent_subagents(
                &parent_id,
                &parent_native_id,
                &parent_turns,
                scan_root.as_deref(),
                parent_active,
            )
        })
        .await?;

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
        let c = self.conversation(id).await?;
        let discovery = self
            .discover_resolved_subagents(&c, gemini_root_override)
            .await?;

        let mut active = Vec::new();
        let mut completed = Vec::new();
        for item in discovery.resolved {
            if item.outcome.is_some() {
                completed.push(item.to_list_item());
            } else {
                active.push(item.to_list_item());
            }
        }
        let mut response = json!({
            "ok": true,
            "threadId": id,
            "subagents": active,
            "completedSubagentCount": completed.len(),
            "completedSubagents": completed,
            "subagentsComplete": discovery.complete,
            "subagentsLoading": false,
            "sideThreads": [],
            "canCreateSideThread": false,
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
                remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                // 模拟父会话正在执行中，使 mid-turn 的 active_child 呈现 active 状态
                active_turn_id: Some("agy-turn-live".to_owned()),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
                turns: Vec::new(),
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
                    remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                    active_turn_id: Some("agy-turn-live".to_owned()),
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
                    })],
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
}
