//! 本机 Windows Claude 原生 JSONL 历史归一化、父子链回退裁剪与子代理只读投影。
//!
//! 字段名与业务规则与 `claude_shared.py` 保持 1:1 等价，供上游 `claude.rs`、`claude_tools.rs`、
//! `claude_subagents.rs` 与 `claude_sdk/peer.rs` 无缝复用。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use base64::Engine;
use chrono::DateTime;
use serde_json::{Map, Value, json};

use super::{
    FileIdentity, NativeError, file_stat, find_session_jsonl, html_unescape, is_reparse_or_symlink,
    is_within_root, normalized_path_key, open_shared_read, strip_ansi,
};

pub(super) const ROW_LINK_LIMIT: usize = 4096;
pub(super) const NATIVE_PATCH_LIMIT: usize = 1024 * 1024;
pub(super) const REMOTE_IMAGE_LIMIT: usize = 5 * 1024 * 1024;
pub(super) const REMOTE_IMAGES_TOTAL_LIMIT: usize = 12 * 1024 * 1024;
pub(super) const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

const SDK_INTERRUPTION_TEXTS: [&str; 2] = [
    "[Request interrupted by user]",
    "[Request interrupted by user for tool use]",
];

const INTERRUPTION_HOSTS: [&str; 1] = ["claude-desktop"];

pub(super) const PERMISSION_MODES: [&str; 7] = [
    "default",
    "manual",
    "acceptEdits",
    "plan",
    "auto",
    "dontAsk",
    "bypassPermissions",
];

pub(super) fn native_time(value: Option<&Value>) -> i64 {
    let Some(v) = value else {
        return 0;
    };
    if let Some(s) = v.as_str() {
        if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
            return dt.timestamp_millis().max(0);
        }
        // 兼容未带秒小数或略微不同的 ISO 格式（如末尾 Z 替换）
        let normalized = if let Some(prefix) = s.strip_suffix('Z') {
            format!("{prefix}+00:00")
        } else {
            s.to_owned()
        };
        if let Ok(dt) = DateTime::parse_from_rfc3339(&normalized) {
            return dt.timestamp_millis().max(0);
        }
        return 0;
    }
    if let Some(n) = v.as_i64() {
        return n.max(0);
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
    {
        return (f as i64).max(0);
    }
    0
}

pub(super) fn valid_safe_int(value: Option<&Value>) -> Option<i64> {
    let v = value?;
    if v.is_boolean() || v.is_f64() {
        return None;
    }
    let n = v.as_i64()?;
    (0..=MAX_SAFE_INTEGER).contains(&n).then_some(n)
}

fn is_cmd_ident_char(ch: char) -> bool {
    ch.is_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-')
}

fn is_ascii_id_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

pub(super) fn is_valid_agent_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 64 && value.bytes().all(is_ascii_id_char)
}

pub(super) fn is_valid_client_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 120 && value.bytes().all(is_ascii_id_char)
}

fn is_valid_tool_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value.bytes().all(is_ascii_id_char)
}

fn is_valid_status_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 32
        && value.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

/// 检查完整匹配 `<tag>body</tag>` 并返回 `(body, remaining_after_tag)`（忽略前导空白）。
fn take_xml_tag<'a>(input: &'a str, tag: &str) -> Option<(&'a str, &'a str)> {
    let trimmed = input.trim_start();
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let after_open = trimmed.strip_prefix(&open)?;
    let end = after_open.find(&close)?;
    Some((&after_open[..end], &after_open[end + close.len()..]))
}

/// 贪婪匹配尾部 `<tag>body</tag>`（忽略首尾空白），精确匹配最外层闭合标签以兼容参数/引用正文内含字面 `</tag>`。
/// 与 Python `claude_shared.py` 中 `re.fullmatch` 搭配贪婪 `([\s\S]*)` 1:1 等价。
fn take_trailing_xml_tag<'a>(input: &'a str, tag: &str) -> Option<&'a str> {
    let trimmed = input.trim();
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    trimmed.strip_prefix(&open)?.strip_suffix(&close)
}

/// 提取全文中首次出现的 `<tag>...</tag>` 内容。
fn find_xml_tag<'a>(input: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = input.find(&open)? + open.len();
    let rest = &input[start..];
    let end = rest.find(&close)?;
    Some(&rest[..end])
}

/// 严格按字符数截断字符串。
pub(super) fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

pub(super) fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn native_interruption(row: &Value) -> bool {
    if row.get("type").and_then(Value::as_str) != Some("user") {
        return false;
    }
    let Some(content) = row
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
    else {
        return false;
    };
    let reference = row
        .get("interruptedMessageId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            row.get("nativeToolInterruption")
                .and_then(|v| v.get("responseId"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| {
            row.get("nativeSdkInterruption")
                .and_then(|v| v.get("responseId"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        });
    reference.is_some()
        && content.len() == 1
        && content[0].get("type").and_then(Value::as_str) == Some("text")
        && content[0]
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|t| SDK_INTERRUPTION_TEXTS.contains(&t.trim()))
}

pub(super) fn native_message_ancestor<'a>(
    row: &Value,
    previous: &'a [Value],
    links: Option<&HashMap<String, Option<String>>>,
) -> Option<&'a Value> {
    let mut parent_id = row
        .get("parentUuid")
        .and_then(Value::as_str)
        .map(str::to_owned);
    for _ in 0..64 {
        let current = parent_id.as_deref().filter(|s| !s.is_empty())?;
        if let Some(found) = previous
            .iter()
            .rev()
            .find(|value| value.get("uuid").and_then(Value::as_str) == Some(current))
        {
            return Some(found);
        }
        parent_id = links.and_then(|map| map.get(current)).cloned().flatten();
    }
    None
}

pub(super) fn native_sdk_interruption(
    row: &Value,
    previous: &[Value],
    links: Option<&HashMap<String, Option<String>>>,
) -> Option<Value> {
    if row.get("type").and_then(Value::as_str) != Some("user") {
        return None;
    }
    let entrypoint = row.get("entrypoint").and_then(Value::as_str)?;
    if !entrypoint.starts_with("sdk") && !INTERRUPTION_HOSTS.contains(&entrypoint) {
        return None;
    }
    let content = row
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)?;
    if content.len() != 1
        || content[0].get("type").and_then(Value::as_str) != Some("text")
        || !content[0]
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|t| SDK_INTERRUPTION_TEXTS.contains(&t))
    {
        return None;
    }
    let obj = row.as_object()?;
    for forbidden in [
        "promptSource",
        "turnOrigin",
        "turnAttributionKey",
        "permissionMode",
        "interruptedMessageId",
    ] {
        if obj.contains_key(forbidden) {
            return None;
        }
    }
    let prompt = row
        .get("promptId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let in_prompt = previous
        .iter()
        .rev()
        .find(|value| value.get("promptId").and_then(Value::as_str) == Some(prompt))?;
    let parent = native_message_ancestor(row, previous, links).unwrap_or(in_prompt);
    let response_id = if parent.get("type").and_then(Value::as_str) == Some("assistant") {
        parent
            .get("message")
            .and_then(|m| m.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
    } else {
        None
    };
    let final_id = response_id.or_else(|| parent.get("uuid").and_then(Value::as_str))?;
    Some(json!({
        "responseId": final_id,
        "source": "sdk-interrupt",
    }))
}

pub(super) fn native_tool_interruption(
    row: &Value,
    previous: &[Value],
    links: Option<&HashMap<String, Option<String>>>,
) -> Option<Value> {
    if row.get("type").and_then(Value::as_str) != Some("user")
        || row.get("entrypoint").and_then(Value::as_str) != Some("cli")
    {
        return None;
    }
    let content = row
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)?;
    if content.len() != 1
        || content[0].get("type").and_then(Value::as_str) != Some("text")
        || content[0].get("text").and_then(Value::as_str)
            != Some("[Request interrupted by user for tool use]")
    {
        return None;
    }
    let prompt = row
        .get("promptId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let parent = native_message_ancestor(row, previous, links)?;
    if parent.get("type").and_then(Value::as_str) != Some("user")
        || parent.get("promptId").and_then(Value::as_str) != Some(prompt)
        || parent.get("toolDenialKind").and_then(Value::as_str) != Some("user-rejected")
    {
        return None;
    }
    let result = parent
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)?;
    if result.len() != 1
        || result[0].get("type").and_then(Value::as_str) != Some("tool_result")
        || result[0].get("is_error") != Some(&Value::Bool(true))
    {
        return None;
    }
    let tool = result[0]
        .get("tool_use_id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let assistant_id = parent
        .get("sourceToolAssistantUUID")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let assistant = previous
        .iter()
        .rev()
        .find(|value| value.get("uuid").and_then(Value::as_str) == Some(assistant_id))?;
    if assistant.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let response = assistant.get("message").and_then(Value::as_object)?;
    let blocks = response.get("content").and_then(Value::as_array)?;
    let reference = response
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let has_tool = blocks.iter().any(|part| {
        part.get("type").and_then(Value::as_str) == Some("tool_use")
            && part.get("id").and_then(Value::as_str) == Some(tool)
    });
    if !has_tool {
        return None;
    }
    let parent_uuid = parent.get("uuid").and_then(Value::as_str)?;
    Some(json!({
        "responseId": reference,
        "toolUseId": tool,
        "toolResultId": parent_uuid,
    }))
}

pub(super) fn native_setting_source(row: &Value) -> bool {
    if row.get("type").and_then(Value::as_str) != Some("user") {
        return false;
    }
    let origin = row.get("origin");
    let entrypoint = row.get("entrypoint").and_then(Value::as_str);
    if entrypoint == Some("cli") {
        let non_human_origin = match origin {
            None | Some(Value::Null) => true,
            Some(Value::Object(map)) => map.get("kind").and_then(Value::as_str) != Some("human"),
            _ => false,
        };
        return non_human_origin
            && row.get("promptSource").and_then(Value::as_str) != Some("typed")
            && row.get("turnOrigin").and_then(Value::as_str) != Some("human");
    }
    let Some(obj) = row.as_object() else {
        return false;
    };
    entrypoint.is_some_and(|e| e.starts_with("sdk"))
        && matches!(origin, None | Some(Value::Null))
        && !obj.contains_key("promptSource")
        && !obj.contains_key("turnOrigin")
        && !obj.contains_key("permissionMode")
}

pub(super) fn native_setting_command(row: &Value) -> Option<Value> {
    if !native_setting_source(row) {
        return None;
    }
    let content = row
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)?;
    let (name_raw, rest) = take_xml_tag(content, "command-name")?;
    let name = name_raw.strip_prefix('/')?;
    if !matches!(name, "model" | "effort") {
        return None;
    }
    let (msg_raw, rest) = take_xml_tag(rest, "command-message")?;
    if msg_raw != name {
        return None;
    }
    let (args_raw, rest) = take_xml_tag(rest, "command-args")?;
    if !rest.trim().is_empty()
        || args_raw.contains('<')
        || args_raw.contains('>')
        || args_raw.contains('\r')
        || args_raw.contains('\n')
    {
        return None;
    }
    Some(json!({
        "name": name,
        "value": args_raw.trim(),
    }))
}

pub(super) fn native_skill_command(row: &Value) -> Option<Value> {
    if row.get("type").and_then(Value::as_str) != Some("user")
        || row.get("isMeta") == Some(&Value::Bool(true))
        || !matches!(
            row.get("entrypoint").and_then(Value::as_str),
            Some("cli" | "sdk-cli")
        )
        || row
            .get("promptId")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
    {
        return None;
    }
    let content = row
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)?;
    let (msg_raw, rest) = take_xml_tag(content, "command-message")?;
    if msg_raw.is_empty() || !msg_raw.chars().all(is_cmd_ident_char) {
        return None;
    }
    let (name_raw, rest) = take_xml_tag(rest, "command-name")?;
    let name = name_raw.strip_prefix('/')?;
    if name.is_empty()
        || !name.chars().all(is_cmd_ident_char)
        || matches!(name, "model" | "effort" | "compact" | "goal")
    {
        return None;
    }
    let args = if rest.trim().is_empty() {
        ""
    } else {
        take_trailing_xml_tag(rest, "command-args")?.trim()
    };
    let text = if args.is_empty() {
        format!("/{name}")
    } else {
        format!("/{name} {args}")
    };
    Some(json!({
        "name": name,
        "text": text,
    }))
}

pub(super) fn skill_input_key(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let first = parts.next().unwrap_or("");
    match parts.next().map(str::trim).filter(|s| !s.is_empty()) {
        Some(rest) => format!("{first} {rest}"),
        None => first.to_owned(),
    }
}

pub(super) fn after_delivery_intent(row: &Value, index: usize, intent: &Value) -> bool {
    if let Some(after_offset) = intent
        .get(elves_protocol_types::internal_keys::KEY_AFTER_OFFSET)
        .and_then(Value::as_i64)
    {
        row.get("nativeOffset")
            .and_then(Value::as_i64)
            .unwrap_or(-1)
            >= after_offset
    } else {
        let after = intent
            .get(elves_protocol_types::internal_keys::KEY_AFTER)
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        index >= after
    }
}

pub(super) fn normalize_skill_records(
    messages: &mut [Value],
    all_messages: &mut [Value],
    pending: &[Value],
) -> bool {
    let mut candidates = Vec::new();
    for (index, row) in messages.iter().enumerate() {
        if let Some(cmd) = row.get("nativeSkillCommand").and_then(Value::as_object)
            && cmd.get("accepted") != Some(&Value::Bool(true))
        {
            candidates.push(index);
        }
    }
    if candidates.is_empty() {
        return false;
    }
    let companions: HashSet<(String, String)> = messages
        .iter()
        .filter_map(|row| {
            if row.get("type").and_then(Value::as_str) == Some("user")
                && row.get("isMeta") == Some(&Value::Bool(true))
                && row.get("turnCompanion") == Some(&Value::Bool(true))
            {
                let parent = row.get("parentUuid").and_then(Value::as_str)?;
                let prompt = row.get("promptId").and_then(Value::as_str)?;
                if !prompt.is_empty() {
                    return Some((parent.to_owned(), prompt.to_owned()));
                }
            }
            None
        })
        .collect();

    let mut changed = false;
    let mut modified_by_uuid: HashMap<String, usize> = HashMap::new();
    for index in candidates {
        let Some(row) = messages.get_mut(index) else {
            continue;
        };
        let Some(cmd_name) = row
            .get("nativeSkillCommand")
            .and_then(|v| v.get("name"))
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            continue;
        };
        let Some(cmd_text) = row
            .get("nativeSkillCommand")
            .and_then(|v| v.get("text"))
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            continue;
        };
        let raw_content = row
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let row_uuid = row.get("uuid").and_then(Value::as_str).map(str::to_owned);
        let matching_intents: Vec<&Value> = pending
            .iter()
            .filter(|intent| after_delivery_intent(row, index, intent))
            .collect();
        if raw_content.as_deref().is_some_and(|raw| {
            matching_intents.iter().any(|intent| {
                intent
                    .get(elves_protocol_types::internal_keys::KEY_NATIVE_TEXT)
                    .and_then(Value::as_str)
                    == Some(raw)
            })
        }) {
            if let Some(obj) = row.as_object_mut() {
                obj.remove("nativeSkillCommand");
            }
            if let Some(uuid) = row_uuid {
                modified_by_uuid.insert(uuid, index);
            }
            continue;
        }
        let has_intent = matching_intents.iter().any(|intent| {
            intent
                .get(elves_protocol_types::internal_keys::KEY_NATIVE_TEXT)
                .and_then(Value::as_str)
                .is_some_and(|t| skill_input_key(t) == cmd_text)
        });
        let has_companion = row_uuid
            .as_deref()
            .zip(row.get("promptId").and_then(Value::as_str))
            .is_some_and(|(u, p)| companions.contains(&(u.to_owned(), p.to_owned())));
        if !has_intent && !has_companion {
            continue;
        }
        if let Some(msg) = row.get_mut("message").and_then(Value::as_object_mut) {
            msg.insert("content".to_owned(), Value::String(cmd_text));
        }
        if let Some(obj) = row.as_object_mut() {
            obj.insert(
                "nativeSkillCommand".to_owned(),
                json!({"name": cmd_name, "accepted": true}),
            );
        }
        if let Some(uuid) = row_uuid {
            modified_by_uuid.insert(uuid, index);
        }
        changed = true;
    }
    if !modified_by_uuid.is_empty() {
        // Rust 版 `NativeHistory::select` 返回克隆副本，必须将本轮被改写或移除 `nativeSkillCommand` 的行
        // 按 uuid 同步回写到 `all_messages`（与 Python 共享 dict 引用语义等价），防止后续轮询重选退回原始 XML。
        for row in all_messages.iter_mut() {
            if let Some(uuid) = row.get("uuid").and_then(Value::as_str)
                && let Some(&msg_idx) = modified_by_uuid.get(uuid)
                && let Some(updated) = messages.get(msg_idx)
            {
                *row = updated.clone();
            }
        }
    }
    changed
}

pub(super) fn native_control_command(row: &Value) -> Option<Value> {
    if !native_setting_source(row) {
        return None;
    }
    let content = row
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)?;
    let (name_raw, rest) = take_xml_tag(content, "command-name")?;
    let name = name_raw.strip_prefix('/')?;
    if !matches!(name, "goal" | "compact") {
        return None;
    }
    let (msg_raw, rest) = take_xml_tag(rest, "command-message")?;
    if msg_raw != name {
        return None;
    }
    let args_raw = take_trailing_xml_tag(rest, "command-args")?;
    Some(json!({
        "name": name,
        "value": args_raw.trim(),
    }))
}

fn extract_task_notification_xml(row: &Value) -> Option<String> {
    let content = row.get("message")?.get("content")?;
    let text = if let Some(s) = content.as_str() {
        s
    } else if let Some(arr) = content.as_array() {
        if arr.len() != 1 || arr[0].get("type").and_then(Value::as_str) != Some("text") {
            return None;
        }
        arr[0].get("text").and_then(Value::as_str)?
    } else {
        return None;
    };
    let trimmed = text.trim();
    if trimmed.starts_with("<task-notification>") && trimmed.ends_with("</task-notification>") {
        Some(text.to_owned())
    } else {
        None
    }
}

pub(super) fn native_agent_notification(row: &Value) -> Option<Value> {
    let origin = row.get("origin").and_then(Value::as_object)?;
    if row.get("type").and_then(Value::as_str) != Some("user")
        || origin.get("kind").and_then(Value::as_str) != Some("task-notification")
        || origin.get("producer").and_then(Value::as_str) != Some("session-task")
    {
        return None;
    }
    let content = extract_task_notification_xml(row)?;
    let field = |name: &str| -> String {
        find_xml_tag(&content, name)
            .filter(|v| !v.contains('<'))
            .map(|v| html_unescape(v).trim().to_owned())
            .unwrap_or_default()
    };
    let identity = field("task-id");
    let status = field("status");
    if !is_valid_agent_id(&identity)
        || !matches!(status.as_str(), "completed" | "failed" | "stopped")
    {
        return None;
    }
    let mut map = Map::new();
    map.insert("agentId".to_owned(), Value::String(identity));
    map.insert("status".to_owned(), Value::String(status));
    map.insert("toolUseId".to_owned(), Value::String(field("tool-use-id")));
    map.insert(
        "completedAtMs".to_owned(),
        json!(native_time(row.get("timestamp"))),
    );
    for (tag, key) in [
        ("subagent_tokens", "totalTokens"),
        ("tool_uses", "totalToolUseCount"),
        ("duration_ms", "totalDurationMs"),
    ] {
        let text = field(tag);
        if !text.is_empty()
            && text.bytes().all(|b| b.is_ascii_digit())
            && let Ok(num) = text.parse::<i64>()
        {
            map.insert(key.to_owned(), json!(num));
        }
    }
    Some(Value::Object(map))
}

pub(super) fn native_task_notification(row: &Value) -> Option<Value> {
    let origin = row.get("origin").and_then(Value::as_object)?;
    if row.get("type").and_then(Value::as_str) != Some("user")
        || origin.get("kind").and_then(Value::as_str) != Some("task-notification")
        || !row.get("message").is_some_and(Value::is_object)
    {
        return None;
    }
    let content = extract_task_notification_xml(row)?;
    let field = |name: &str, limit: Option<usize>| -> String {
        let Some(raw) = find_xml_tag(&content, name) else {
            return String::new();
        };
        let text = html_unescape(raw);
        match limit {
            None => text,
            Some(max) => truncate_chars(text.trim(), max),
        }
    };
    let identity = field("task-id", Some(400));
    if !is_valid_agent_id(&identity) {
        return None;
    }
    let mut map = Map::new();
    map.insert("taskId".to_owned(), Value::String(identity));
    map.insert("summary".to_owned(), Value::String(field("summary", None)));
    if row.get("ambient") == Some(&Value::Bool(true)) {
        map.insert("ambient".to_owned(), Value::Bool(true));
    }
    if row.get("shouldQuery") == Some(&Value::Bool(false))
        || row.get("skip_transcript") == Some(&Value::Bool(true))
        || row.get("ambient") == Some(&Value::Bool(true))
    {
        map.insert("statusOnly".to_owned(), Value::Bool(true));
    }
    let status = field("status", Some(400));
    let tool = field("tool-use-id", Some(400));
    let event = field("event", Some(2000));
    if is_valid_status_token(&status) {
        map.insert("status".to_owned(), Value::String(status));
    }
    if is_valid_tool_id(&tool) {
        map.insert("toolUseId".to_owned(), Value::String(tool));
    }
    if !event.is_empty() {
        map.insert("event".to_owned(), Value::String(event));
    }
    Some(Value::Object(map))
}

fn match_local_command_xml(content: &str) -> Option<(String, String)> {
    let (name_raw, rest) = take_xml_tag(content, "command-name")?;
    let name = name_raw.strip_prefix('/')?;
    if name.is_empty() || !name.chars().all(is_cmd_ident_char) {
        return None;
    }
    let (msg_raw, rest) = take_xml_tag(rest, "command-message")?;
    if msg_raw.contains('<') {
        return None;
    }
    let args = if rest.trim().is_empty() {
        ""
    } else {
        take_trailing_xml_tag(rest, "command-args")?
    };
    Some((name.to_owned(), args.to_owned()))
}

pub(super) fn match_local_output_xml(content: &str) -> Option<(&'static str, &str)> {
    let trimmed = content.trim();
    if let Some(body) = trimmed
        .strip_prefix("<local-command-stdout>")
        .and_then(|s| s.strip_suffix("</local-command-stdout>"))
    {
        return Some(("stdout", body));
    }
    if let Some(body) = trimmed
        .strip_prefix("<local-command-stderr>")
        .and_then(|s| s.strip_suffix("</local-command-stderr>"))
    {
        return Some(("stderr", body));
    }
    None
}

pub(super) fn native_local_command(row: &Value, parent: Option<&Value>) -> Option<Value> {
    let content = if row.get("type").and_then(Value::as_str) == Some("system") {
        if row.get("subtype").and_then(Value::as_str) == Some("local_command") {
            row.get("content").and_then(Value::as_str)
        } else {
            None
        }
    } else if native_setting_source(row) && row.get("message").is_some_and(Value::is_object) {
        if row.get("entrypoint").and_then(Value::as_str) == Some("cli") {
            let parent = parent?;
            let caveat = parent
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_str)?;
            let row_prompt = row.get("promptId").filter(|v| !v.is_null())?;
            if !caveat.trim_start().starts_with("<local-command-caveat>")
                || parent.get("isMeta") != Some(&Value::Bool(true))
                || parent.get("promptId") != Some(row_prompt)
            {
                return None;
            }
        }
        row.get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_str)
    } else {
        return None;
    }?;

    let (name, args) = match_local_command_xml(content)?;
    // /goal 与 /compact 由 native_control_command 专门处理；
    // /model 与 /effort 仅在命中合法单行 native_setting_command 时排除，
    // 附带多行引用或非法字符时落入 native_local_command 正常展示，避免被静默丢弃。
    // 同步核对：crates/elves-harness/src/claude_shared.py（native_local_command）。
    if matches!(name.as_str(), "goal" | "compact")
        || (matches!(name.as_str(), "model" | "effort") && native_setting_command(row).is_some())
    {
        return None;
    }
    let mut map = Map::new();
    map.insert("name".to_owned(), Value::String(format!("/{name}")));
    map.insert(
        "args".to_owned(),
        Value::String(truncate_chars(args.trim(), 400)),
    );
    if row
        .get("entrypoint")
        .and_then(Value::as_str)
        .is_some_and(|e| e.starts_with("sdk"))
    {
        map.insert("via".to_owned(), Value::String("sdk".to_owned()));
    }
    Some(Value::Object(map))
}

/// 提取原生命令行记录（覆盖新格式 `system/local_command` 与旧格式 `user` 命令行）的规范化输入键，
/// 供 `read_messages` 核销 SDK 发送的 `/compact`、`/status`、`/clear`、`/context`、`/model`、`/effort` 待确认意图。
/// 注意：`self.messages` 经字段裁剪后不再保留 `entrypoint` 与 `system` 顶层 `content`，
/// 因此既支持裁剪前预计算存入 `session.command_input_keys`，也保留裁剪后 `user` 行的兜底解析。
/// 同步核对：crates/elves-harness/src/claude_shared.py（native_command_input_key）。
pub(super) fn native_command_input_key(row: &Value) -> Option<String> {
    let content = match row.get("type").and_then(Value::as_str) {
        Some("system") => {
            if row.get("subtype").and_then(Value::as_str) != Some("local_command") {
                return None;
            }
            row.get("content").and_then(Value::as_str)?
        }
        Some("user") => {
            let is_native_cmd = row.get("nativeLocalCommand").is_some_and(|v| !v.is_null())
                || row
                    .get("nativeControlCommand")
                    .is_some_and(|v| !v.is_null())
                || row
                    .get("nativeSettingCommand")
                    .is_some_and(|v| !v.is_null())
                || native_setting_source(row);
            if !is_native_cmd {
                return None;
            }
            row.get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_str)?
        }
        _ => return None,
    };
    let (name, args) = match_local_command_xml(content)?;
    let trimmed_args = args.trim();
    let raw = if trimmed_args.is_empty() {
        format!("/{name}")
    } else {
        format!("/{name} {trimmed_args}")
    };
    Some(skill_input_key(&raw))
}

pub(super) fn native_local_output(row: &Value, parent: Option<&Value>) -> Option<Value> {
    let parent = parent?;
    if parent.get("nativeLocalCommand").is_none_or(Value::is_null) {
        return None;
    }
    let content = if row.get("type").and_then(Value::as_str) == Some("system") {
        row.get("content").and_then(Value::as_str)
    } else {
        row.get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_str)
    }?;
    let (stream, body) = match_local_output_xml(content)?;
    let cleaned = strip_ansi(&html_unescape(body));
    let parent_uuid = parent.get("uuid").and_then(Value::as_str)?;
    Some(json!({
        "commandId": parent_uuid,
        "stream": stream,
        "text": truncate_chars(cleaned.trim(), 4000),
    }))
}

pub(super) fn native_system_notice(row: &Value) -> Option<Value> {
    if row.get("type").and_then(Value::as_str) != Some("system") {
        return None;
    }
    let subtype = row.get("subtype").and_then(Value::as_str)?;
    let content = row.get("content").and_then(Value::as_str);
    if subtype == "away_summary"
        && let Some(text) = content
        && !text.trim().is_empty()
    {
        let stripped = text
            .trim()
            .strip_suffix("(disable recaps in /config)")
            .map(str::trim_end)
            .unwrap_or_else(|| text.trim());
        return Some(json!({
            "kind": "awaySummary",
            "text": truncate_chars(stripped, 2000),
        }));
    }
    if subtype == "informational"
        && let Some(text) = content
        && !text.trim().is_empty()
    {
        return Some(json!({
            "kind": "informational",
            "text": truncate_chars(text.trim(), 2000),
        }));
    }
    if subtype == "stop_hook_summary" {
        let mut errors = Vec::new();
        if let Some(arr) = row.get("hookErrors").and_then(Value::as_array) {
            for item in arr {
                let truthy = match item {
                    Value::Null | Value::Bool(false) => false,
                    Value::String(s) => !s.is_empty(),
                    Value::Array(a) => !a.is_empty(),
                    Value::Object(m) => !m.is_empty(),
                    Value::Number(n) => n.as_f64() != Some(0.0),
                    Value::Bool(true) => true,
                };
                if !truthy {
                    continue;
                }
                let text = if let Some(s) = item.as_str() {
                    s.to_owned()
                } else {
                    serde_json::to_string(item).unwrap_or_default()
                };
                errors.push(truncate_chars(&text, 400));
                if errors.len() >= 5 {
                    break;
                }
            }
        }
        let reason = row
            .get("stopReason")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let prevented = row.get("preventedContinuation") == Some(&Value::Bool(true));
        if !errors.is_empty() || prevented {
            return Some(json!({
                "kind": "stopHook",
                "prevented": prevented,
                "reason": truncate_chars(reason, 1000),
                "errors": errors,
            }));
        }
    }
    None
}

pub(super) fn native_sdk_local_record(row: &Value) -> bool {
    if !row
        .get("entrypoint")
        .and_then(Value::as_str)
        .is_some_and(|e| e.starts_with("sdk"))
        || !native_setting_source(row)
    {
        return false;
    }
    let Some(content) = row
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)
    else {
        return false;
    };
    match_local_command_xml(content).is_some() || match_local_output_xml(content).is_some()
}

pub(super) fn queued_human_prompt(attachment: Option<&Value>) -> Option<Value> {
    let obj = attachment?.as_object()?;
    if obj.get("type").and_then(Value::as_str) != Some("queued_command")
        || obj.get("commandMode").and_then(Value::as_str) != Some("prompt")
    {
        return None;
    }
    let origin = obj.get("origin");
    let human_origin = origin
        .and_then(Value::as_object)
        .and_then(|o| o.get("kind"))
        .and_then(Value::as_str)
        == Some("human");
    if obj.get("humanTurn") == Some(&Value::Bool(true)) {
        if !human_origin {
            return None;
        }
    } else if obj.get("hostsOwnTurn") == Some(&Value::Bool(true))
        && obj.get("humanTurn") != Some(&Value::Bool(false))
    {
        if origin.is_some_and(|v| !v.is_null()) && !human_origin {
            return None;
        }
    } else {
        return None;
    }
    let prompt = obj.get("prompt")?;
    if let Some(s) = prompt.as_str() {
        return (!s.trim().is_empty()).then(|| prompt.clone());
    }
    if let Some(arr) = prompt.as_array()
        && !arr.is_empty()
        && arr.iter().all(Value::is_object)
        && arr.iter().any(|part| {
            let kind = part.get("type").and_then(Value::as_str);
            kind == Some("image")
                || (kind == Some("text")
                    && part
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|t| !t.trim().is_empty()))
        })
    {
        return Some(prompt.clone());
    }
    None
}

pub(super) fn real_user(row: &Value) -> bool {
    for flag in [
        "isMeta",
        "isSidechain",
        "isCompactSummary",
        "isVisibleInTranscriptOnly",
    ] {
        if row.get(flag) == Some(&Value::Bool(true)) {
            return false;
        }
    }
    if native_sdk_local_record(row) {
        return false;
    }
    let control = row
        .get("nativeControlCommand")
        .filter(|v| v.is_object())
        .cloned()
        .or_else(|| native_control_command(row));
    if let Some(cmd) = control {
        let name = cmd.get("name").and_then(Value::as_str).unwrap_or("");
        let val = cmd
            .get("value")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        return name == "goal"
            && !matches!(
                val.as_str(),
                "" | "clear" | "stop" | "off" | "reset" | "none" | "cancel"
            );
    }
    if native_interruption(row)
        || native_agent_notification(row).is_some()
        || row
            .get("nativeAgentNotification")
            .is_some_and(|v| !v.is_null())
        || row
            .get("nativeTaskNotification")
            .is_some_and(|v| !v.is_null())
        || native_task_notification(row).is_some()
        || row.get("nativeLocalCommand").is_some_and(|v| !v.is_null())
        || row.get("nativeLocalOutput").is_some_and(|v| !v.is_null())
        || native_setting_command(row).is_some()
        || row.get("nativeControlOutput").is_some_and(|v| !v.is_null())
        || row
            .get("nativeSettingCommand")
            .is_some_and(|v| !v.is_null())
        || row.get("nativeSettingOutput").is_some_and(|v| !v.is_null())
    {
        return false;
    }
    let kind = row.get("type").and_then(Value::as_str);
    if kind == Some("attachment") {
        return queued_human_prompt(row.get("attachment")).is_some();
    }
    if kind != Some("user") {
        return false;
    }
    let Some(content) = row.get("message").and_then(|m| m.get("content")) else {
        return false;
    };
    if let Some(s) = content.as_str() {
        return !s.trim().is_empty();
    }
    let Some(arr) = content.as_array() else {
        return false;
    };
    arr.iter().any(|part| {
        let ptype = part.get("type").and_then(Value::as_str);
        ptype == Some("image")
            || (ptype == Some("text")
                && part
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|t| !t.trim().is_empty()))
    })
}

pub(super) fn native_turn_start(row: &Value) -> bool {
    real_user(row)
        || row
            .get("nativeTaskNotification")
            .is_some_and(|v| !v.is_null())
        || native_task_notification(row).is_some()
}

pub(super) fn native_turn_finished(messages: &[Value]) -> bool {
    for row in messages.iter().rev() {
        if native_interruption(row) || row.get("isApiErrorMessage") == Some(&Value::Bool(true)) {
            return true;
        }
        if native_turn_start(row) {
            return false;
        }
        if row.get("type").and_then(Value::as_str) == Some("assistant")
            && row
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter()
                        .any(|part| part.get("type").and_then(Value::as_str) == Some("tool_use"))
                })
        {
            return false;
        }
        if row.get("type").and_then(Value::as_str) == Some("system")
            && row.get("subtype").and_then(Value::as_str) == Some("turn_duration")
        {
            return true;
        }
    }
    false
}

/// 校验原生 prompt 内本用户上传目录的 `@路径` 引用（Windows 下兼容 `/`、`\` 与盘符大小写，禁止符号链接与越界）。
pub(super) fn remote_upload_path(line: &str, uploads: &Path) -> Option<PathBuf> {
    let raw = line.strip_prefix('@')?;
    let path = PathBuf::from(raw);
    let file_name = path.file_name()?.to_str()?;
    let mut name_parts = file_name.split('.');
    let idx = name_parts.next()?;
    let ext = name_parts.next()?;
    if name_parts.next().is_some()
        || idx.len() != 1
        || !matches!(idx.as_bytes()[0], b'0'..=b'7')
        || !matches!(ext, "png" | "jpg" | "gif" | "webp")
    {
        return None;
    }
    let parent = path.parent()?;
    let folder_name = parent.file_name()?.to_str()?;
    if !is_valid_client_id(folder_name) {
        return None;
    }
    let grand_parent = parent.parent()?;
    if normalized_path_key(grand_parent) != normalized_path_key(uploads) {
        return None;
    }
    if is_reparse_or_symlink(uploads)
        || is_reparse_or_symlink(parent)
        || is_reparse_or_symlink(&path)
    {
        return None;
    }
    let canon_uploads = fs::canonicalize(uploads).ok()?;
    let canon_parent = fs::canonicalize(parent).ok()?;
    let canon_file = fs::canonicalize(&path).ok()?;
    if canon_parent
        .parent()
        .is_none_or(|p| normalized_path_key(p) != normalized_path_key(&canon_uploads))
    {
        return None;
    }
    if canon_file
        .parent()
        .is_none_or(|p| normalized_path_key(p) != normalized_path_key(&canon_parent))
    {
        return None;
    }
    Some(path)
}

pub(super) fn remote_upload_url(path: &Path) -> Option<(String, usize)> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() > REMOTE_IMAGE_LIMIT as u64 {
        return None;
    }
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    };
    let data = fs::read(path).ok()?;
    let size = data.len();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&data);
    Some((format!("data:{mime};base64,{encoded}"), size))
}

pub(super) fn native_question_answers(
    result: &Map<String, Value>,
    root: Option<&Path>,
) -> Option<Value> {
    let questions = result.get("questions")?.as_array()?;
    let answers = result.get("answers")?.as_object()?;
    if !questions
        .iter()
        .all(|q| q.get("question").and_then(Value::as_str).is_some())
    {
        return None;
    }
    let uploads = root.map(|r| r.join("remote-attachments"));
    let mut replies = Vec::with_capacity(questions.len());
    let mut total = 0usize;
    for question in questions {
        let q_text = question["question"].as_str().unwrap_or("");
        let Some(answer) = answers.get(q_text).and_then(Value::as_str) else {
            replies.push(json!({"question": q_text, "answer": Value::Null, "images": []}));
            continue;
        };
        let mut lines = Vec::new();
        let mut images: Vec<Value> = Vec::new();
        let mut folder_key: Option<String> = None;
        for line in answer.lines() {
            let path = uploads.as_deref().and_then(|u| remote_upload_path(line, u));
            let Some(path) = path else {
                lines.push(line);
                continue;
            };
            let pkey = path.parent().map(normalized_path_key).unwrap_or_default();
            if folder_key
                .as_deref()
                .is_some_and(|existing| existing != pkey)
            {
                lines.push(line);
                continue;
            }
            folder_key = Some(pkey);
            if let Some((url, size)) = remote_upload_url(&path)
                && size > 0
                && total + size <= REMOTE_IMAGES_TOTAL_LIMIT
                && !images.iter().any(|img| img["url"].as_str() == Some(&url))
            {
                total += size;
                images.push(json!({"url": url}));
            }
        }
        replies.push(json!({
            "question": q_text,
            "answer": lines.join("\n").trim(),
            "images": images,
        }));
    }
    Some(Value::Array(replies))
}

pub(super) fn native_tool_result(row: &Value, root: Option<&Path>) -> Option<Value> {
    if row.get("type").and_then(Value::as_str) != Some("user") {
        return None;
    }
    let result = row.get("toolUseResult").and_then(Value::as_object)?;
    let content = row
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)?;
    let calls: Vec<&str> = content
        .iter()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("tool_result"))
        .filter_map(|part| part.get("tool_use_id").and_then(Value::as_str))
        .collect();
    if calls.len() != 1 {
        return None;
    }
    let mut value = Map::new();
    if let (Some(file_path), Some(patch)) = (
        result.get("filePath").and_then(Value::as_str),
        result.get("structuredPatch").and_then(Value::as_array),
    ) {
        value.insert("filePath".to_owned(), Value::String(file_path.to_owned()));
        value.insert(
            "fileChange".to_owned(),
            Value::String(
                if result.get("type").and_then(Value::as_str) == Some("create") {
                    "create"
                } else {
                    "update"
                }
                .to_owned(),
            ),
        );
        let mut hunks = Vec::with_capacity(patch.len());
        let mut size = 0usize;
        let mut valid_patch = true;
        for hunk in patch {
            let Some(hobj) = hunk.as_object() else {
                valid_patch = false;
                break;
            };
            let nums: Option<[i64; 4]> = (|| {
                Some([
                    valid_safe_int(hobj.get("oldStart"))?,
                    valid_safe_int(hobj.get("oldLines"))?,
                    valid_safe_int(hobj.get("newStart"))?,
                    valid_safe_int(hobj.get("newLines"))?,
                ])
            })();
            let Some([old_start, old_lines, new_start, new_lines]) = nums else {
                valid_patch = false;
                break;
            };
            let Some(lines_arr) = hobj.get("lines").and_then(Value::as_array) else {
                valid_patch = false;
                break;
            };
            let mut lines = Vec::with_capacity(lines_arr.len());
            for l in lines_arr {
                let Some(s) = l.as_str() else {
                    valid_patch = false;
                    break;
                };
                size += s.chars().count() + 1;
                lines.push(Value::String(s.to_owned()));
            }
            if !valid_patch {
                break;
            }
            hunks.push(json!({
                "oldStart": old_start,
                "oldLines": old_lines,
                "newStart": new_start,
                "newLines": new_lines,
                "lines": lines,
            }));
        }
        if valid_patch && size <= NATIVE_PATCH_LIMIT {
            value.insert("structuredPatch".to_owned(), Value::Array(hunks));
        }
    }
    if let Some(task) = result.get("backgroundTaskId").and_then(Value::as_str)
        && is_valid_agent_id(task)
    {
        value.insert(
            "backgroundTaskId".to_owned(),
            Value::String(task.to_owned()),
        );
    }
    if result.get("interrupted") == Some(&Value::Bool(true)) {
        value.insert("interrupted".to_owned(), Value::Bool(true));
    }
    if let Some(created) = result.get("task").and_then(Value::as_object)
        && let Some(id_val) = created.get("id")
    {
        if let Some(s) = id_val.as_str() {
            value.insert("createdTaskId".to_owned(), Value::String(s.to_owned()));
        } else if let Some(n) = valid_safe_int(Some(id_val)) {
            value.insert("createdTaskId".to_owned(), Value::String(n.to_string()));
        }
    }
    if result.get("success") == Some(&Value::Bool(false)) {
        value.insert("success".to_owned(), Value::Bool(false));
    }
    if let Some(replies) = native_question_answers(result, root) {
        value.insert("questionAnswers".to_owned(), replies);
    }
    if value.is_empty() {
        return None;
    }
    value.insert("toolUseId".to_owned(), Value::String(calls[0].to_owned()));
    Some(Value::Object(value))
}

/// 保留原生父子链；回退只改变展示分支，不改写 JSONL 或删除旧分支。
#[derive(Default)]
pub(super) struct NativeHistory {
    pub parents: HashMap<String, Option<String>>,
    pub head: Option<String>,
    pub cut_before: Option<String>,
}

impl NativeHistory {
    pub(super) fn observe(&mut self, row: &Value) {
        let kind = row.get("type").and_then(Value::as_str);
        if kind == Some("last-prompt") {
            if row.get("explicit") == Some(&Value::Bool(true))
                && row.get("rewound") == Some(&Value::Bool(true))
                && let Some(cut) = row.get("cutUuid").and_then(Value::as_str)
                && self.parents.contains_key(cut)
            {
                self.cut_before = Some(cut.to_owned());
            }
            return;
        }
        let Some(identity) = row
            .get("uuid")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        if row.get("isSidechain") == Some(&Value::Bool(true)) || self.parents.contains_key(identity)
        {
            return;
        }
        let mut parent = match row.get("parentUuid") {
            Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
            Some(Value::Null) => None,
            _ => self.head.clone(),
        };
        if let Some(ref p) = parent
            && !self.parents.contains_key(p)
        {
            parent = self.head.clone();
        }
        if row.get("subtype").and_then(Value::as_str) == Some("compact_boundary") {
            let logical = row
                .get("logicalParentUuid")
                .and_then(Value::as_str)
                .filter(|id| self.parents.contains_key(*id))
                .map(str::to_owned);
            parent = logical.or_else(|| self.head.clone());
        }
        self.parents.insert(identity.to_owned(), parent);
        if matches!(kind, Some("user" | "assistant" | "system" | "attachment")) {
            self.head = Some(identity.to_owned());
            if self
                .cut_before
                .as_deref()
                .is_some_and(|cut| cut != identity)
                && real_user(row)
            {
                self.cut_before = None;
            }
        }
    }

    pub(super) fn current_head(&self) -> Option<String> {
        if let Some(ref cut) = self.cut_before {
            self.parents.get(cut).cloned().flatten()
        } else {
            self.head.clone()
        }
    }

    pub(super) fn select(&self, rows: &[Value]) -> Vec<Value> {
        if self.parents.is_empty() {
            return rows.to_vec();
        }
        let mut head = self.current_head();
        let mut active = HashSet::new();
        while let Some(id) = head {
            if !active.insert(id.clone()) {
                break;
            }
            head = self.parents.get(&id).cloned().flatten();
        }
        let mut uses = HashSet::new();
        for row in rows {
            if row
                .get("uuid")
                .and_then(Value::as_str)
                .is_some_and(|u| active.contains(u))
                && row.get("type").and_then(Value::as_str) == Some("assistant")
                && let Some(content) = row
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_array)
            {
                for part in content {
                    if part.get("type").and_then(Value::as_str) == Some("tool_use")
                        && let Some(id) = part.get("id").and_then(Value::as_str)
                    {
                        uses.insert(id.to_owned());
                    }
                }
            }
        }

        let parallel_result = |row: &Value| -> bool {
            if row.get("type").and_then(Value::as_str) != Some("user") {
                return false;
            }
            let Some(content) = row
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            else {
                return false;
            };
            if content.is_empty() {
                return false;
            }
            let Some(uuid) = row.get("uuid").and_then(Value::as_str) else {
                return false;
            };
            let parent_active = self
                .parents
                .get(uuid)
                .and_then(|p| p.as_deref())
                .is_some_and(|p| active.contains(p));
            if !parent_active {
                return false;
            }
            content.iter().all(|part| {
                part.get("type").and_then(Value::as_str) == Some("tool_result")
                    && part
                        .get("tool_use_id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| uses.contains(id))
            })
        };

        rows.iter()
            .filter(|row| {
                row.get("uuid")
                    .and_then(Value::as_str)
                    .is_some_and(|u| active.contains(u))
                    || parallel_result(row)
            })
            .cloned()
            .collect()
    }
}

pub(super) fn native_history_updated_at(rows: &[Value]) -> i64 {
    let mut latest = 0i64;
    for row in rows {
        let meaningful = real_user(row)
            || (row.get("type").and_then(Value::as_str) == Some("assistant")
                && row.get("isApiErrorMessage") != Some(&Value::Bool(true)))
            || row.get("subtype").and_then(Value::as_str) == Some("turn_duration");
        if !meaningful {
            continue;
        }
        let at = row.get("timestampMs").and_then(Value::as_i64).unwrap_or(0);
        if at > latest {
            latest = at;
        }
    }
    latest
}

pub(super) fn native_status_projection(job: &Value, messages: Option<&[Value]>) -> Value {
    let mut status = Map::new();
    for key in [
        "tempo",
        "state",
        "needs",
        "detail",
        "outcome",
        "endedAtMs",
        "sessionStatus",
        "sessionStatusAtMs",
    ] {
        status.insert(key.to_owned(), job.get(key).cloned().unwrap_or(Value::Null));
    }
    let session_status = job.get("sessionStatus").and_then(Value::as_str);
    let job_empty = job.as_object().is_none_or(Map::is_empty);
    let job_state = job.get("state").and_then(Value::as_str);
    let job_outcome = job
        .get("outcome")
        .is_some_and(|v| !v.is_null() && v.as_str() != Some(""));

    if session_status == Some("busy") {
        status.insert("tempo".to_owned(), json!("active"));
        status.insert("state".to_owned(), json!("working"));
        status.insert("endedAtMs".to_owned(), Value::Null);
    } else if session_status == Some("waiting") {
        status.insert("tempo".to_owned(), json!("blocked"));
        status.insert("state".to_owned(), json!("blocked"));
        status.insert("endedAtMs".to_owned(), Value::Null);
    } else if job_empty
        || matches!(job_state, Some("done" | "stopped" | "failed" | "ended"))
        || job_outcome
    {
        status.insert("tempo".to_owned(), json!("idle"));
    } else if matches!(
        status.get("tempo").and_then(Value::as_str),
        Some("active" | "blocked")
    ) && messages.is_some_and(native_turn_finished)
    {
        status.insert("tempo".to_owned(), json!("idle"));
    }
    if status.get("tempo").and_then(Value::as_str) == Some("idle") {
        status.insert("needs".to_owned(), Value::Null);
    }
    Value::Object(status)
}

pub(super) fn strip_markdown_links(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let is_img = bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[';
        let is_link = bytes[i] == b'[';
        if is_img || is_link {
            let bracket_start = if is_img { i + 2 } else { i + 1 };
            if let Some(rel_close) = bytes[bracket_start..].iter().position(|&b| b == b']') {
                let bracket_end = bracket_start + rel_close;
                if bracket_end + 1 < bytes.len() && bytes[bracket_end + 1] == b'(' {
                    let paren_start = bracket_end + 2;
                    if let Some(rel_paren) = bytes[paren_start..]
                        .iter()
                        .position(|&b| b == b')' || b == b'\n')
                        && bytes[paren_start + rel_paren] == b')'
                    {
                        out.push_str(&input[bracket_start..bracket_end]);
                        i = paren_start + rel_paren + 1;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub(super) fn preview_text_key(value: &str) -> String {
    let unescaped = html_unescape(value);
    let delinked = strip_markdown_links(&unescaped);
    let mut lines_out = Vec::new();
    for line in delinked.split('\n') {
        let mut s = line;
        let leading_ws = s
            .chars()
            .take_while(|c| c.is_whitespace() && *c != '\n')
            .count();
        if leading_ws <= 3 {
            let trimmed: &str = s.trim_start_matches(|c: char| c.is_whitespace() && c != '\n');
            let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
            if (1..=6).contains(&hashes) {
                let after_hash = &trimmed[hashes..];
                if after_hash.chars().next().is_some_and(|c| c.is_whitespace()) {
                    s = after_hash.trim_start();
                }
            } else if trimmed.starts_with('>') {
                let after_gt = trimmed.trim_start_matches('>');
                s = after_gt.trim_start();
            }
        }
        lines_out.push(s);
    }
    lines_out
        .join("\n")
        .chars()
        .filter(|c| !matches!(c, '`' | '*' | '_' | '~' | '<' | '>') && !c.is_whitespace())
        .collect()
}

pub(super) fn preview_prompt_key(content: &Value) -> String {
    let text = if let Some(s) = content.as_str() {
        s.to_owned()
    } else if let Some(arr) = content.as_array() {
        arr.iter()
            .filter_map(|part| {
                if part.get("type").and_then(Value::as_str) == Some("text") {
                    part.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        return String::new();
    };
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

pub(super) fn native_pending_tool_uses(rows: &[Value]) -> HashSet<String> {
    let mut pending = HashSet::new();
    for row in rows {
        let Some(content) = row
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        for part in content {
            match part.get("type").and_then(Value::as_str) {
                Some("tool_use") => {
                    if let Some(id) = part
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        pending.insert(id.to_owned());
                    }
                }
                Some("tool_result") => {
                    if let Some(id) = part.get("tool_use_id").and_then(Value::as_str) {
                        pending.remove(id);
                    }
                }
                _ => {}
            }
        }
    }
    pending
}

pub(super) fn sanitize_message_content(content: &Value) -> Value {
    let Some(arr) = content.as_array() else {
        return content.clone();
    };
    let mut out = Vec::with_capacity(arr.len());
    for part in arr {
        let Some(obj) = part.as_object() else {
            continue;
        };
        let ptype = obj.get("type").and_then(Value::as_str);
        if ptype == Some("redacted_thinking") {
            continue;
        }
        if ptype == Some("thinking") {
            let mut filtered = Map::new();
            for (k, v) in obj {
                if k != "signature" && k != "data" {
                    filtered.insert(k.clone(), v.clone());
                }
            }
            out.push(Value::Object(filtered));
        } else {
            out.push(part.clone());
        }
    }
    Value::Array(out)
}

pub(super) fn is_elves_internal_title(custom: &str) -> bool {
    custom.strip_prefix("elves-").is_some_and(|rest| {
        rest.len() == 10 && rest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

// ------------------------------------------------------------------ NativeSubagents

struct CachedSubagentLog {
    offset: u64,
    rows: Vec<Value>,
    seen: HashSet<String>,
    signature: Option<(FileIdentity, u64, u128)>,
    history: NativeHistory,
}

impl Default for CachedSubagentLog {
    fn default() -> Self {
        Self {
            offset: 0,
            rows: Vec::new(),
            seen: HashSet::new(),
            signature: None,
            history: NativeHistory::default(),
        }
    }
}

pub(super) struct NativeSubagents {
    projects: PathBuf,
    native_id: String,
    logs: HashMap<PathBuf, CachedSubagentLog>,
}

impl NativeSubagents {
    pub(super) fn new(root: &Path, native_id: &str) -> Result<Self, NativeError> {
        let parsed = uuid::Uuid::parse_str(native_id)
            .map_err(|_| NativeError::new("EINVAL", "原生会话 ID 无效"))?;
        Ok(Self {
            projects: root.join("projects"),
            native_id: parsed.to_string(),
            logs: HashMap::new(),
        })
    }

    fn path(&self) -> Result<PathBuf, NativeError> {
        let found = find_session_jsonl(&self.projects, &self.native_id);
        found
            .into_iter()
            .next()
            .ok_or_else(|| NativeError::runtime("原生主会话记录暂不可读取"))
    }

    fn rows(&mut self, path: &Path, agent_id: Option<&str>) -> Result<Vec<Value>, NativeError> {
        if !path.exists() {
            return Ok(Vec::new());
        }
        if is_reparse_or_symlink(path) || !is_within_root(path, &self.projects) {
            return Err(NativeError::new(
                "EACCES",
                "原生子代理记录不在所属会话目录内",
            ));
        }
        let stat = file_stat(path)
            .map_err(|e| NativeError::new("EIO", format!("无法读取原生子代理记录：{e}")))?;
        let signature = (stat.identity, stat.size, stat.mtime_ns);
        let cached = self.logs.entry(path.to_path_buf()).or_default();
        if let Some(prev) = cached.signature
            && (prev.0 != stat.identity
                || stat.size < cached.offset
                || (prev.1 == stat.size && prev.2 != stat.mtime_ns))
        {
            *cached = CachedSubagentLog::default();
        }
        if cached.signature == Some(signature) {
            return Ok(if agent_id.is_some() {
                cached.rows.clone()
            } else {
                cached.history.select(&cached.rows)
            });
        }

        let file = open_shared_read(path)
            .map_err(|e| NativeError::new("EIO", format!("无法打开原生子代理记录：{e}")))?;
        let mut reader = BufReader::new(file);
        reader
            .seek(SeekFrom::Start(cached.offset))
            .map_err(|e| NativeError::new("EIO", format!("定位原生子代理记录失败：{e}")))?;
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let pos = reader.stream_position().unwrap_or(cached.offset);
            let read = reader
                .read_until(b'\n', &mut buf)
                .map_err(|e| NativeError::new("EIO", format!("读取原生子代理记录失败：{e}")))?;
            if read == 0 {
                break;
            }
            if !buf.ends_with(b"\n") {
                cached.offset = pos;
                break;
            }
            cached.offset = pos + read as u64;
            let Ok(row) = serde_json::from_slice::<Value>(&buf) else {
                continue;
            };
            if !row.is_object() {
                continue;
            }
            if agent_id.is_none() {
                cached.history.observe(&row);
            }
            let Some(uuid) = row
                .get("uuid")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let kind = row.get("type").and_then(Value::as_str);
            if !matches!(kind, Some("user" | "assistant" | "system")) {
                continue;
            }
            if row
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or(&self.native_id)
                != self.native_id
            {
                continue;
            }
            if let Some(aid) = agent_id {
                if row.get("agentId").and_then(Value::as_str).unwrap_or(aid) != aid {
                    continue;
                }
            } else if row.get("isSidechain") == Some(&Value::Bool(true)) {
                continue;
            }
            if cached.seen.contains(uuid) {
                continue;
            }
            if matches!(kind, Some("user" | "assistant"))
                && !row.get("message").is_some_and(Value::is_object)
            {
                continue;
            }
            let interruption = native_tool_interruption(&row, &cached.rows, None);
            let mut value = Map::new();
            for key in [
                "type",
                "uuid",
                "parentUuid",
                "timestamp",
                "subtype",
                "agentId",
                "parentAgentId",
                "isMeta",
                "isApiErrorMessage",
                "isCompactSummary",
                "isVisibleInTranscriptOnly",
                "apiBlockIndex",
                "requestedModel",
                "effort",
                "interruptedMessageId",
                "promptId",
                "toolDenialKind",
                "sourceToolAssistantUUID",
            ] {
                if let Some(v) = row.get(key) {
                    value.insert(key.to_owned(), v.clone());
                }
            }
            if let Some(inter) = interruption {
                value.insert("nativeToolInterruption".to_owned(), inter);
            }
            value.insert(
                "timestampMs".to_owned(),
                json!(native_time(row.get("timestamp"))),
            );
            if agent_id.is_some()
                && kind == Some("user")
                && row
                    .get("origin")
                    .and_then(|o| o.get("kind"))
                    .and_then(Value::as_str)
                    == Some("coordinator")
            {
                value.insert("isMeta".to_owned(), Value::Bool(false));
                value.insert("nativeSubagentInput".to_owned(), Value::Bool(true));
            }
            if let Some(msg) = row.get("message").and_then(Value::as_object) {
                let mut m = Map::new();
                for key in ["role", "id", "model", "content", "usage", "stop_reason"] {
                    if let Some(v) = msg.get(key) {
                        if key == "content" {
                            m.insert(key.to_owned(), sanitize_message_content(v));
                        } else {
                            m.insert(key.to_owned(), v.clone());
                        }
                    }
                }
                value.insert("message".to_owned(), Value::Object(m));
            }
            if let Some(res) = row.get("toolUseResult").and_then(Value::as_object)
                && res
                    .get("agentId")
                    .or_else(|| res.get("resumedAgentId"))
                    .and_then(Value::as_str)
                    .is_some_and(is_valid_agent_id)
            {
                let mut r = Map::new();
                for key in [
                    "agentId",
                    "resumedAgentId",
                    "status",
                    "description",
                    "resolvedModel",
                    "totalDurationMs",
                    "totalTokens",
                    "totalToolUseCount",
                ] {
                    if let Some(v) = res.get(key) {
                        r.insert(key.to_owned(), v.clone());
                    }
                }
                value.insert("toolUseResult".to_owned(), Value::Object(r));
            }
            if let Some(tr) = native_tool_result(&row, None) {
                value.insert("nativeToolResult".to_owned(), tr);
            }
            if let Some(notif) = native_agent_notification(&row) {
                value.insert("nativeAgentNotification".to_owned(), notif);
            }
            cached.seen.insert(uuid.to_owned());
            cached.rows.push(Value::Object(value));
        }
        cached.signature = Some(signature);
        Ok(if agent_id.is_some() {
            cached.rows.clone()
        } else {
            cached.history.select(&cached.rows)
        })
    }

    pub(super) fn collect(
        &mut self,
        requested: Option<&str>,
        include_messages: bool,
    ) -> Result<Vec<Value>, NativeError> {
        if let Some(req) = requested
            && !is_valid_agent_id(req)
        {
            return Err(NativeError::new("EINVAL", "原生子代理 ID 无效"));
        }
        let parent = self.path()?;
        let directory = parent.with_extension("").join("subagents");
        if directory.exists() {
            let expected = parent
                .parent()
                .map(|p| p.join(&self.native_id).join("subagents"))
                .unwrap_or_default();
            if is_reparse_or_symlink(&directory)
                || fs::canonicalize(&directory)
                    .ok()
                    .zip(fs::canonicalize(&expected).ok())
                    .is_none_or(|(a, b)| normalized_path_key(&a) != normalized_path_key(&b))
            {
                return Err(NativeError::new("EACCES", "原生子代理目录不属于当前会话"));
            }
        }

        let parent_rows = self.rows(&parent, None)?;
        let mut calls: HashMap<String, (Value, i64)> = HashMap::new();
        let mut agents: HashMap<String, Map<String, Value>> = HashMap::new();
        let mut notifications: HashMap<String, Value> = HashMap::new();
        let mut resumes: HashMap<String, i64> = HashMap::new();

        for row in &parent_rows {
            let ts = row["timestampMs"].as_i64().unwrap_or(0);
            if let Some(content) = row
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for part in content {
                    let ptype = part.get("type").and_then(Value::as_str);
                    if ptype == Some("tool_use")
                        && matches!(
                            part.get("name").and_then(Value::as_str),
                            Some("Agent" | "Task")
                        )
                        && let Some(id) = part.get("id").and_then(Value::as_str)
                    {
                        calls.insert(
                            id.to_owned(),
                            (part.get("input").cloned().unwrap_or_else(|| json!({})), ts),
                        );
                    }
                    if ptype == Some("tool_result")
                        && let Some(tuid) = part.get("tool_use_id").and_then(Value::as_str)
                        && calls.contains_key(tuid)
                        && let Some(res) = row.get("toolUseResult").and_then(Value::as_object)
                        && let Some(aid) = res.get("agentId").and_then(Value::as_str)
                        && is_valid_agent_id(aid)
                    {
                        let mut merged = res.clone();
                        merged.insert("toolUseId".to_owned(), Value::String(tuid.to_owned()));
                        agents.insert(aid.to_owned(), merged);
                    }
                }
            }
            if let Some(notif) = row.get("nativeAgentNotification")
                && let Some(aid) = notif.get("agentId").and_then(Value::as_str)
            {
                notifications.insert(aid.to_owned(), notif.clone());
            }
            if let Some(resumed_id) = row
                .get("toolUseResult")
                .and_then(|r| r.get("resumedAgentId"))
                .and_then(Value::as_str)
                && is_valid_agent_id(resumed_id)
            {
                resumes.insert(resumed_id.to_owned(), ts);
            }
        }

        let all_rows = self
            .logs
            .get(&parent)
            .map(|c| c.rows.clone())
            .unwrap_or_default();
        let mut discarded_calls = HashSet::new();
        for row in &all_rows {
            if let Some(content) = row
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for part in content {
                    if part.get("type").and_then(Value::as_str) == Some("tool_use")
                        && matches!(
                            part.get("name").and_then(Value::as_str),
                            Some("Agent" | "Task")
                        )
                        && let Some(id) = part.get("id").and_then(Value::as_str)
                        && !calls.contains_key(id)
                    {
                        discarded_calls.insert(id.to_owned());
                    }
                }
            }
        }
        let mut discarded_agents = HashSet::new();
        for row in &all_rows {
            let has_discarded = row
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter().any(|part| {
                        part.get("type").and_then(Value::as_str) == Some("tool_result")
                            && part
                                .get("tool_use_id")
                                .and_then(Value::as_str)
                                .is_some_and(|id| discarded_calls.contains(id))
                    })
                });
            if has_discarded
                && let Some(aid) = row
                    .get("toolUseResult")
                    .and_then(|r| r.get("agentId"))
                    .and_then(Value::as_str)
            {
                discarded_agents.insert(aid.to_owned());
            }
        }

        let mut identities: BTreeSet<String> = agents.keys().cloned().collect();
        if let Ok(entries) = fs::read_dir(&directory) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(s) = name.to_str() else {
                    continue;
                };
                if let Some(rest) = s.strip_prefix("agent-") {
                    let id = rest
                        .strip_suffix(".jsonl")
                        .or_else(|| rest.strip_suffix(".meta.json"));
                    if let Some(id) = id
                        && is_valid_agent_id(id)
                    {
                        identities.insert(id.to_owned());
                    }
                }
            }
        }

        if let Some(req) = requested
            && !identities.contains(req)
        {
            return Err(NativeError::new("ENOENT", "当前主会话没有该原生子代理记录"));
        }

        let mut result = Vec::new();
        for identity in identities {
            if let Some(req) = requested
                && req != identity
            {
                continue;
            }
            let metadata_path = directory.join(format!("agent-{identity}.meta.json"));
            let mut metadata = Map::new();
            if metadata_path.exists() {
                if is_reparse_or_symlink(&metadata_path)
                    || !is_within_root(&metadata_path, &directory)
                {
                    return Err(NativeError::new("EACCES", "原生子代理元数据不属于当前会话"));
                }
                if let Ok(raw) = fs::read_to_string(&metadata_path)
                    && let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw)
                {
                    metadata = obj;
                }
            }
            let native = agents.get(&identity);
            let tool_id = metadata
                .get("toolUseId")
                .and_then(Value::as_str)
                .or_else(|| {
                    native
                        .and_then(|n| n.get("toolUseId"))
                        .and_then(Value::as_str)
                })
                .unwrap_or("")
                .to_owned();
            if discarded_calls.contains(&tool_id) || discarded_agents.contains(&identity) {
                discarded_agents.insert(identity);
                continue;
            }
            let mut call = calls.get(&tool_id).cloned();
            let agent_path = directory.join(format!("agent-{identity}.jsonl"));
            if include_messages && !agent_path.is_file() {
                return Err(NativeError::runtime("原生子代理记录暂不可读取"));
            }
            if agent_path.exists()
                && (is_reparse_or_symlink(&agent_path) || !is_within_root(&agent_path, &directory))
            {
                return Err(NativeError::new("EACCES", "原生子代理记录不属于当前会话"));
            }
            let mut rows = self.rows(&agent_path, Some(&identity))?;
            let is_fork = metadata.get("isFork") == Some(&Value::Bool(true));
            if call.is_none() && is_fork {
                'outer: for row in &rows {
                    if let Some(content) = row
                        .get("message")
                        .and_then(|m| m.get("content"))
                        .and_then(Value::as_array)
                    {
                        for part in content {
                            if part.get("type").and_then(Value::as_str) == Some("tool_use")
                                && part.get("id").and_then(Value::as_str) == Some(tool_id.as_str())
                                && matches!(
                                    part.get("name").and_then(Value::as_str),
                                    Some("Agent" | "Task")
                                )
                            {
                                call = Some((
                                    part.get("input").cloned().unwrap_or_else(|| json!({})),
                                    row["timestampMs"].as_i64().unwrap_or(0),
                                ));
                                break 'outer;
                            }
                        }
                    }
                }
            }
            let (task, call_at) = call
                .as_ref()
                .map(|(inp, at)| (inp.clone(), *at))
                .unwrap_or_else(|| (json!({}), 0));
            if is_fork {
                let boundary = rows.iter().position(|row| {
                    row.get("type").and_then(Value::as_str) == Some("user")
                        && row
                            .get("message")
                            .and_then(|m| m.get("content"))
                            .and_then(Value::as_array)
                            .is_some_and(|arr| {
                                arr.iter().any(|part| {
                                    part.get("type").and_then(Value::as_str) == Some("tool_result")
                                        && part.get("tool_use_id").and_then(Value::as_str)
                                            == Some(tool_id.as_str())
                                })
                            })
                });
                rows = match boundary {
                    Some(idx) => rows.split_off(idx + 1),
                    None => Vec::new(),
                };
                if let Some(prompt) = task.get("prompt").filter(|v| {
                    v.as_str().is_some_and(|s| !s.is_empty())
                        || v.as_array().is_some_and(|a| !a.is_empty())
                }) {
                    let mut prefixed = Vec::with_capacity(rows.len() + 1);
                    prefixed.push(json!({
                        "type": "user",
                        "uuid": format!("task-{identity}"),
                        "timestampMs": call_at,
                        "message": {"role": "user", "content": prompt},
                    }));
                    prefixed.extend(rows);
                    rows = prefixed;
                }
            }

            let notification = notifications.get(&identity);
            let mut model = native
                .and_then(|n| n.get("resolvedModel"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let mut effort = String::new();
            let mut updated = 0i64;
            let mut started = call_at;
            let mut latest_prompt = 0i64;
            let mut latest_final = 0i64;
            for row in &rows {
                let ts = row["timestampMs"].as_i64().unwrap_or(0);
                updated = updated.max(ts);
                if started == 0 {
                    started = ts;
                }
                if real_user(row) {
                    latest_prompt = latest_prompt.max(ts);
                }
                if row.get("type").and_then(Value::as_str) == Some("assistant")
                    && let Some(msg) = row.get("message").and_then(Value::as_object)
                    && let Some(m) = msg.get("model").and_then(Value::as_str)
                    && !m.is_empty()
                    && m != "<synthetic>"
                {
                    model = m.to_owned();
                    if matches!(
                        msg.get("stop_reason").and_then(Value::as_str),
                        Some("end_turn" | "stop_sequence")
                    ) {
                        latest_final = latest_final.max(ts);
                    }
                }
                if let Some(eff) = row.get("effort").and_then(Value::as_str)
                    && !eff.is_empty()
                {
                    effort = eff.to_owned();
                }
            }

            let current_input = latest_prompt.max(resumes.get(&identity).copied().unwrap_or(0));
            let notif_completed = notification
                .and_then(|n| n.get("completedAtMs"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let resumed = notif_completed > 0 && current_input > notif_completed;
            let mut status = notification
                .and_then(|n| n.get("status"))
                .and_then(Value::as_str)
                .or_else(|| native.and_then(|n| n.get("status")).and_then(Value::as_str))
                .unwrap_or("")
                .to_owned();
            if metadata.get("finished") == Some(&Value::Bool(false))
                || (resumed && latest_final < current_input)
            {
                status = "active".to_owned();
            } else if metadata.get("finished") == Some(&Value::Bool(true)) {
                if resumed || !matches!(status.as_str(), "failed" | "stopped") {
                    status = "completed".to_owned();
                }
            } else if resumed {
                status = "active".to_owned();
            } else if !matches!(status.as_str(), "completed" | "failed" | "stopped") {
                status = if matches!(status.as_str(), "active" | "async_launched" | "running") {
                    "active".to_owned()
                } else {
                    "unknown".to_owned()
                };
            }
            if resumed && status == "active" {
                started = current_input;
            }
            let outcome = if matches!(status.as_str(), "completed" | "failed" | "stopped") {
                Some(status.clone())
            } else {
                None
            };
            let name = task
                .get("description")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    metadata
                        .get("description")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or(&identity)
                .to_owned();
            let agent_type = metadata
                .get("agentType")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| task.get("subagent_type").and_then(Value::as_str))
                .unwrap_or("")
                .to_owned();
            let parent_agent_id = rows
                .iter()
                .find_map(|r| {
                    r.get("parentAgentId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                })
                .map(str::to_owned);

            let mut entry = Map::new();
            entry.insert("nativeId".to_owned(), Value::String(identity.clone()));
            entry.insert("toolUseId".to_owned(), Value::String(tool_id));
            entry.insert("name".to_owned(), Value::String(name));
            entry.insert("agentType".to_owned(), Value::String(agent_type));
            entry.insert("model".to_owned(), Value::String(model));
            entry.insert("reasoningEffort".to_owned(), Value::String(effort));
            entry.insert("status".to_owned(), Value::String(status));
            entry.insert(
                "outcome".to_owned(),
                outcome.as_deref().map(|s| json!(s)).unwrap_or(Value::Null),
            );
            entry.insert(
                "startedAtMs".to_owned(),
                if started > 0 {
                    json!(started)
                } else {
                    Value::Null
                },
            );
            entry.insert(
                "updatedAtMs".to_owned(),
                if updated > 0 {
                    json!(updated)
                } else {
                    Value::Null
                },
            );
            entry.insert(
                "parentAgentId".to_owned(),
                parent_agent_id.map(|s| json!(s)).unwrap_or(Value::Null),
            );
            if !resumed {
                for key in ["totalDurationMs", "totalTokens", "totalToolUseCount"] {
                    let val = notification
                        .and_then(|n| n.get(key))
                        .or_else(|| native.and_then(|n| n.get(key)));
                    if let Some(v) = val
                        && (v.is_i64() || v.is_u64() || v.is_f64())
                        && !v.is_boolean()
                    {
                        entry.insert(key.to_owned(), v.clone());
                    }
                }
            }
            if outcome.is_some() {
                let completed_at = if resumed {
                    updated
                } else if notif_completed > 0 {
                    notif_completed
                } else {
                    updated
                };
                entry.insert(
                    "completedAtMs".to_owned(),
                    if completed_at > 0 {
                        json!(completed_at)
                    } else {
                        Value::Null
                    },
                );
            }
            if include_messages {
                entry.insert("messages".to_owned(), Value::Array(rows));
            }
            result.push(Value::Object(entry));
        }

        loop {
            let mut newly_removed = Vec::new();
            for row in &result {
                if let Some(parent_id) = row.get("parentAgentId").and_then(Value::as_str)
                    && discarded_agents.contains(parent_id)
                    && let Some(nid) = row.get("nativeId").and_then(Value::as_str)
                    && !discarded_agents.contains(nid)
                {
                    newly_removed.push(nid.to_owned());
                }
            }
            if newly_removed.is_empty() {
                break;
            }
            discarded_agents.extend(newly_removed);
        }

        Ok(result
            .into_iter()
            .filter(|row| {
                row.get("nativeId")
                    .and_then(Value::as_str)
                    .is_none_or(|id| !discarded_agents.contains(id))
            })
            .collect())
    }
}

/// 辅助按稳定 key 序列化 JSON 对象（用于 `SdkReader::poll` 的快照变更签名）。
pub(super) fn canonical_json_string(value: &Value) -> String {
    fn sort_value(v: &Value) -> Value {
        match v {
            Value::Object(map) => {
                let sorted: BTreeMap<&String, Value> =
                    map.iter().map(|(k, val)| (k, sort_value(val))).collect();
                let mut out = Map::new();
                for (k, val) in sorted {
                    out.insert(k.clone(), val);
                }
                Value::Object(out)
            }
            Value::Array(arr) => Value::Array(arr.iter().map(sort_value).collect()),
            other => other.clone(),
        }
    }
    serde_json::to_string(&sort_value(value)).unwrap_or_default()
}
