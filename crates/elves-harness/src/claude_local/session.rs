//! 本机 Windows Claude 会话状态与增量 JSONL 读取（1:1 对应 `claude_shared.py::NativeSession`）。

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine;
use elves_core::process::{process_identity, wait_child_with_timeout};
use elves_protocol_types::{FrameMapMut, LocalIntentRef};
use fs2::FileExt;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::super::sdk::local_host::terminate_process_tree;
use super::history::{
    NativeHistory, NativeSubagents, PERMISSION_MODES, REMOTE_IMAGE_LIMIT,
    REMOTE_IMAGES_TOTAL_LIMIT, ROW_LINK_LIMIT, after_delivery_intent, is_valid_agent_id,
    is_valid_client_id, match_local_output_xml, native_agent_notification,
    native_command_input_key, native_interruption, native_local_command, native_local_output,
    native_pending_tool_uses, native_sdk_interruption, native_setting_source, native_skill_command,
    native_system_notice, native_task_notification, native_time, native_tool_interruption,
    native_tool_result, native_turn_start, normalize_skill_records, parse_native_xml_command,
    preview_prompt_key, preview_text_key, queued_human_prompt, real_user, remote_upload_path,
    remote_upload_url, sanitize_message_content, skill_input_key, truncate_chars,
};
use super::{
    FileIdentity, NativeError, content_text_parts, default_claude_root, file_stat,
    find_session_jsonl, is_active_native_command, is_image_content_part, is_reparse_or_symlink,
    is_valid_local_cwd, join_content_text_parts, open_shared_read, strip_ansi,
};

/// Claude CLI 系统提示中的 Goal 纯文本状态通知（上游无结构化枚举，收敛到单一纯函数分类）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ClaudeGoalNotice {
    Paused,
    StillActive,
    ClearedAfterError,
}

impl ClaudeGoalNotice {
    fn next_goal_status(self) -> Option<&'static str> {
        match self {
            Self::Paused => Some("blocked"),
            Self::StillActive => Some("active"),
            Self::ClearedAfterError => None,
        }
    }
}

fn parse_claude_goal_notice(text: &str) -> Option<ClaudeGoalNotice> {
    if text.starts_with("Goal paused") {
        Some(ClaudeGoalNotice::Paused)
    } else if text.starts_with("Goal still active") {
        Some(ClaudeGoalNotice::StillActive)
    } else if text.starts_with("Goal cleared after an unrecoverable error") {
        Some(ClaudeGoalNotice::ClearedAfterError)
    } else {
        None
    }
}

/// 压缩边界是否由 CLI 自动触发；手动 `/compact` 和没有写明来源的旧记录都不算。
fn automatic_compaction(row: &Value) -> bool {
    matches!(
        row["compactMetadata"]["trigger"].as_str(),
        Some("auto" | "automatic")
    )
}

fn rewind_refusal(reason: &str) -> (&'static str, String) {
    match reason {
        "target_not_found" => (
            "ESTALE",
            "原生会话里找不到要编辑的消息（可能已被压缩或回退），请刷新后重试".to_owned(),
        ),
        "stale_target" | "unseen_later_turn" => (
            "ESTALE",
            "原生会话有网页尚未显示的新内容，请刷新后重新编辑".to_owned(),
        ),
        "state_changed" => ("ESTALE", "原生会话状态已变化，请刷新后重新编辑".to_owned()),
        "turn_running" => ("EBUSY", "Claude 仍在执行，请等待结束后再编辑".to_owned()),
        "commands_queued" => (
            "EBUSY",
            "Claude 仍有排队中的输入，请等待处理后再编辑".to_owned(),
        ),
        "prompt_pending" => (
            "EBUSY",
            "Claude 仍有待处理的输入，请等待处理后再编辑".to_owned(),
        ),
        "usage_limited" => ("EBUSY", "当前用量受限，原版暂不允许回退".to_owned()),
        "poll_tool_result_target" | "target_splits_tool_call" => (
            "EUNSUPPORTED",
            "该消息位于工具调用过程中，原版不支持从这里编辑".to_owned(),
        ),
        "delivered_poll_events_in_range" => (
            "EUNSUPPORTED",
            "该消息之后有已送达的后台事件，原版不支持从这里编辑".to_owned(),
        ),
        "persist_failed" => ("ESESSION", "原版未能保存回退记录，未修改历史".to_owned()),
        _ => (
            "EUNSUPPORTED",
            format!("原版 Claude 拒绝回退（{reason}），未修改历史"),
        ),
    }
}

fn parse_setting_stdout(name: &str, text: &str) -> Option<(String, String)> {
    let cleaned = strip_ansi(text);
    let tag_start = cleaned.find("<local-command-stdout>")?;
    let after = &cleaned[tag_start + "<local-command-stdout>".len()..];
    let prefixes: &[&str] = if name == "model" {
        &["Set model to", "Kept model as", "Current model:"]
    } else {
        &[
            "Set effort level to",
            "Kept effort level as",
            "Current effort level:",
        ]
    };
    let (prefix, rest) = prefixes.iter().find_map(|p| {
        let idx = after.find(p)?;
        let tail = &after[idx + p.len()..];
        let trimmed = tail.strip_prefix(|c: char| c.is_whitespace())?.trim_start();
        Some((*p, trimmed))
    })?;
    let label = if let Some(after_tick) = rest.strip_prefix('`') {
        let end = after_tick.find('`')?;
        after_tick[..end].trim()
    } else {
        let end = rest
            .find(|c| c == '<' || c == '\n' || c == '\r')
            .unwrap_or(rest.len());
        rest[..end].trim()
    };
    if label.is_empty() {
        return None;
    }
    Some((prefix.to_owned(), label.to_owned()))
}

fn valid_compaction_model_name(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || value.chars().count() > 200
        || matches!(trimmed, "unknown" | "<synthetic>")
        || value
            .chars()
            .any(|c| (c as u32) < 32 || (127..=159).contains(&(c as u32)))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn is_valid_version_triple(value: &str) -> Option<(u32, u32, u32)> {
    let mut parts = value.split('.');
    let a = parts.next()?.parse::<u32>().ok()?;
    let b = parts.next()?.parse::<u32>().ok()?;
    let c = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((a, b, c))
}

fn parse_data_image_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("data:")?;
    let (mime, b64) = rest.split_once(";base64,")?;
    if !matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) {
        return None;
    }
    if b64.is_empty()
        || !b64
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'\r' | b'\n'))
    {
        return None;
    }
    Some((mime, b64))
}

fn decode_base64_len(data: &str) -> Option<usize> {
    let compact: String = data.chars().filter(|c| !matches!(c, '\r' | '\n')).collect();
    base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .ok()
        .map(|bytes| bytes.len())
}

fn decode_base64_bytes(data: &str) -> Option<Vec<u8>> {
    let compact: String = data.chars().filter(|c| !matches!(c, '\r' | '\n')).collect();
    base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .ok()
}

pub(super) struct PreviewContext {
    pub basis: String,
}

/// 按原生记录的先后推算每次模型请求的开始时间。
///
/// 用户要求（2026-12-23）Claude 在执行中、引导、自动续跑、重启、终端会话和历史会话里都有输出速度：
/// 请求耗时与用量取自同一批原生记录，有用量就有耗时，不依赖轮末 result 汇总（引导后一份汇总对应多条输入，无法归属）。
/// 开始时间取上一次回复、用户输入、工具结果、hook 输出、prompt_snapshot（CLI 发请求前写入）中最晚的一条；
/// 请求失败时从重试等待结束算起。其余附件可能与回复同时写入（如 deferred_tools_record），不能当作开始时间。
/// 同步核对：crates/elves-harness/src/claude_shared.py（RequestClock）。
#[derive(Default)]
struct RequestClock {
    ready_at: i64,
    message_id: Option<String>,
    started_at: i64,
}

impl RequestClock {
    fn observe(&mut self, row: &Value) -> Option<i64> {
        let mut at = native_time(row.get("timestamp"));
        let kind = row["type"].as_str();
        match kind {
            Some("assistant") => {
                if row["isApiErrorMessage"] == true || row["message"]["model"] == "<synthetic>" {
                    self.message_id = None;
                    self.ready_at = self.ready_at.max(at);
                    return None;
                }
                // 同一回复的多个内容块属于同一次请求；块之间插入的工具结果只影响下一次请求。
                // 缺 message.id 时与 session_metrics::observe_claude 一致回退到 uuid，避免 None == None 漏记起点。
                let identity = row["message"]["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| row["uuid"].as_str().filter(|s| !s.is_empty()));
                if identity != self.message_id.as_deref() {
                    self.message_id = identity.map(str::to_owned);
                    self.started_at = self.ready_at;
                }
            }
            Some("attachment") => {
                let name = row["attachment"]["type"].as_str().unwrap_or("");
                if name != "prompt_snapshot" && !name.starts_with("hook_") {
                    return None;
                }
            }
            Some("system")
                if matches!(row["subtype"].as_str(), Some("api_error" | "api_retry")) =>
            {
                if at <= 0 {
                    return None;
                }
                let delay = row
                    .get("retryInMs")
                    .or_else(|| row.get("retry_delay_ms"))
                    .or_else(|| row.get("retryDelayMs"));
                at = at.saturating_add(native_time(delay));
            }
            Some("user") => {}
            _ => return None,
        }
        self.ready_at = self.ready_at.max(at);
        (kind == Some("assistant") && self.started_at > 0).then_some(self.started_at)
    }
}

pub(super) struct NativeSession {
    pub cli: String,
    pub root: PathBuf,
    pub native_id: String,
    pub model: String,
    pub effort: String,
    pub messages: Vec<Value>,
    pub all_messages: Vec<Value>,
    pub row_links: HashMap<String, Option<String>>,
    row_links_order: VecDeque<String>,
    pub reply_owners: HashMap<String, String>,
    pub history: NativeHistory,
    request_clock: RequestClock,
    pub retired_usage: Vec<Value>,
    pub image_inputs: HashMap<String, Vec<Value>>,
    pub clients: BTreeMap<String, String>,
    pub pending: Vec<Value>,
    pub signature: Option<String>,
    pub log_path: Option<PathBuf>,
    pub log_offset: u64,
    pub log_identity: Option<FileIdentity>,
    pub log_mtime: Option<u128>,
    pub initialized: bool,
    pub seen: HashSet<String>,
    pub scheduled_fires: HashMap<String, String>,
    preview_context_cache: Option<(
        (String, Option<FileIdentity>, Option<u128>, u64, usize),
        Option<String>,
    )>,
    pub delivery_started: bool,
    context_files: HashMap<PathBuf, ((u128, u64), HashMap<String, Value>)>,
    pub native_context: Map<String, Value>,
    pub goal: Option<Map<String, Value>>,
    pub goal_revision: String,
    pub goal_notice: String,
    pub compaction: Map<String, Value>,
    pub native_commands: Vec<Value>,
    pub native_capabilities: Map<String, Value>,
    pub compaction_screen_active: bool,
    pub compaction_events: BTreeMap<String, Map<String, Value>>,
    compaction_event_order: Vec<String>,
    pub compaction_event_id: String,
    pub compact_clock: Option<(String, Instant, Option<Instant>)>,
    compact_history_model: Option<(i64, Option<String>, Option<String>)>,
    pub subagents: Option<NativeSubagents>,
    pub setting_changes: Map<String, Value>,
    pub actual_settings: Map<String, Value>,
    setting_evidence_at: HashMap<String, i64>,
    pub setting_catalog: Vec<Value>,
    pub permission_mode: Option<String>,
    pub permission_catalog: Vec<Value>,
    pub session_cwd: String,
    pub version_recovery: Value,
    pub lock_folder: PathBuf,
    pub held_edit_lock: Option<File>,
    pub last_select_cut_before: Option<String>,
    pub last_clients_count: usize,
    /// `slim` 裁剪前按 `uuid` 缓存的完整原生命令输入键（覆盖 `system/local_command` 及超长参数，不污染下发前端的 slim 行）。
    /// 同步核对：crates/elves-harness/src/claude_shared.py（NativeSession.command_input_keys）。
    pub command_input_keys: HashMap<String, String>,
}

impl NativeSession {
    pub(super) fn new(cli: impl Into<String>, native_id: impl Into<String>) -> Self {
        Self::with_root(cli, native_id, default_claude_root())
    }

    pub(super) fn reset_preview_cache(&mut self) {
        self.preview_context_cache = None;
    }

    pub(super) fn with_root(
        cli: impl Into<String>,
        native_id: impl Into<String>,
        root: PathBuf,
    ) -> Self {
        let mut compaction = Map::new();
        compaction.insert("state".to_owned(), json!("idle"));
        let lock_folder = crate::paths::default_app_state_dir().join("claude-edit-locks");
        Self {
            cli: cli.into(),
            root,
            native_id: native_id.into(),
            model: String::new(),
            effort: String::new(),
            messages: Vec::new(),
            all_messages: Vec::new(),
            row_links: HashMap::new(),
            row_links_order: VecDeque::new(),
            reply_owners: HashMap::new(),
            history: NativeHistory::default(),
            request_clock: RequestClock::default(),
            retired_usage: Vec::new(),
            image_inputs: HashMap::new(),
            clients: BTreeMap::new(),
            pending: Vec::new(),
            signature: None,
            log_path: None,
            log_offset: 0,
            log_identity: None,
            log_mtime: None,
            initialized: false,
            seen: HashSet::new(),
            scheduled_fires: HashMap::new(),
            preview_context_cache: None,
            delivery_started: false,
            context_files: HashMap::new(),
            native_context: Map::new(),
            goal: None,
            goal_revision: String::new(),
            goal_notice: String::new(),
            compaction,
            native_commands: Vec::new(),
            native_capabilities: Map::new(),
            compaction_screen_active: false,
            compaction_events: BTreeMap::new(),
            compaction_event_order: Vec::new(),
            compaction_event_id: String::new(),
            compact_clock: None,
            compact_history_model: None,
            subagents: None,
            setting_changes: Map::new(),
            actual_settings: Map::new(),
            setting_evidence_at: HashMap::new(),
            setting_catalog: Vec::new(),
            permission_mode: None,
            permission_catalog: Vec::new(),
            session_cwd: String::new(),
            version_recovery: Value::Null,
            lock_folder,
            held_edit_lock: None,
            last_select_cut_before: None,
            last_clients_count: 0,
            command_input_keys: HashMap::new(),
        }
    }

    pub(super) fn permission_modes(&self) -> Vec<Value> {
        if !self.permission_catalog.is_empty() {
            return self.permission_catalog.clone();
        }
        [
            "default",
            "manual",
            "acceptEdits",
            "plan",
            "auto",
            "bypassPermissions",
            "dontAsk",
        ]
        .iter()
        .map(|s| json!(s))
        .collect()
    }

    pub(super) fn settings_projection(&self) -> Value {
        let mut map = self.actual_settings.clone();
        map.insert(
            "changes".to_owned(),
            Value::Object(self.setting_changes.clone()),
        );
        Value::Object(map)
    }

    pub(super) fn control_projection(&mut self) -> Value {
        if !self.compaction_event_id.is_empty() && !self.messages.is_empty() {
            let needs_anchor = self
                .compaction_events
                .get_mut(&self.compaction_event_id)
                .is_some_and(|ev| {
                    ev.get("afterUuid").is_none_or(Value::is_null)
                        && !FrameMapMut::new(ev).is_anchor_resolved()
                });
            if needs_anchor {
                let before = self
                    .compaction_events
                    .get(&self.compaction_event_id)
                    .and_then(|ev| {
                        ev.get("startedAtMs")
                            .or_else(|| ev.get("completedAtMs"))
                            .and_then(Value::as_i64)
                    });
                let anchor = self.compaction_anchor(before);
                if let Some(ev) = self.compaction_events.get_mut(&self.compaction_event_id) {
                    ev.insert(
                        "afterUuid".to_owned(),
                        anchor.map(Value::String).unwrap_or(Value::Null),
                    );
                    FrameMapMut::new(ev).set_anchor_resolved(true);
                }
            }
        }
        let mut capabilities = self.native_capabilities.clone();
        capabilities.insert(
            "permissionModes".to_owned(),
            Value::Array(self.permission_modes()),
        );
        let events: Vec<Value> = self
            .compaction_event_order
            .iter()
            .filter_map(|id| self.compaction_events.get(id).cloned().map(Value::Object))
            .collect();
        json!({
            "goal": self.goal.as_ref().map(|g| Value::Object(g.clone())).unwrap_or(Value::Null),
            "goalRevision": self.goal_revision,
            "goalNotice": self.goal_notice,
            "compaction": Value::Object(self.compaction.clone()),
            "commands": self.native_commands,
            "capabilities": Value::Object(capabilities),
            "compactionEvents": events,
            "compactionEventId": self.compaction_event_id,
            "settings": self.settings_projection(),
            "versionRecovery": self.version_recovery,
        })
    }

    pub(super) fn restore_settings(&mut self, control: &Value) {
        let Some(settings) = control.get("settings").and_then(Value::as_object) else {
            return;
        };
        let changes = settings.get("changes").and_then(Value::as_object);
        for name in ["model", "effort"] {
            if let Some(val) = settings.get(name).and_then(Value::as_str) {
                self.actual_settings
                    .insert(name.to_owned(), Value::String(val.to_owned()));
            }
            if let Some(change) = changes.and_then(|c| c.get(name)).and_then(Value::as_object)
                && change
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            {
                self.setting_changes
                    .insert(name.to_owned(), Value::Object(change.clone()));
            }
        }
        if let Some(pm) = settings.get("permissionMode").and_then(Value::as_str)
            && PERMISSION_MODES.contains(&pm)
        {
            self.actual_settings
                .insert("permissionMode".to_owned(), Value::String(pm.to_owned()));
        }
        if let Some(permission) = changes
            .and_then(|c| c.get("permissionMode"))
            .and_then(Value::as_object)
            && permission
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
            && permission.get("requested").and_then(Value::as_str)
                == self.permission_mode.as_deref()
        {
            self.setting_changes.insert(
                "permissionMode".to_owned(),
                Value::Object(permission.clone()),
            );
        }
    }

    pub(super) fn configured_permission_mode(&self) -> Result<String, NativeError> {
        let path = self.root.join("settings.json");
        let settings: Value = if path.exists() {
            let meta = fs::metadata(&path).map_err(|_| {
                NativeError::new("ECONFIG", "无法读取 Claude 实例的全局权限，已暂缓切换权限")
            })?;
            if meta.len() > 2 * 1024 * 1024 {
                return Err(NativeError::new(
                    "ECONFIG",
                    "无法读取 Claude 实例的全局权限，已暂缓切换权限",
                ));
            }
            let raw = fs::read_to_string(&path).map_err(|_| {
                NativeError::new("ECONFIG", "无法读取 Claude 实例的全局权限，已暂缓切换权限")
            })?;
            let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
            serde_json::from_str(text).map_err(|_| {
                NativeError::new("ECONFIG", "无法读取 Claude 实例的全局权限，已暂缓切换权限")
            })?
        } else {
            json!({})
        };
        let mode = settings
            .get("permissions")
            .and_then(|p| p.get("defaultMode"))
            .and_then(Value::as_str)
            .unwrap_or("default");
        if !PERMISSION_MODES.contains(&mode) {
            return Err(NativeError::new(
                "ECONFIG",
                "Claude 实例的默认权限模式无效，已暂缓切换权限",
            ));
        }
        Ok(mode.to_owned())
    }

    fn resolve_setting_label(&self, name: &str, label: &str) -> Option<String> {
        if name == "effort" {
            let lower = label.to_ascii_lowercase();
            let value = lower.strip_suffix(" effort").unwrap_or(&lower);
            return if value == "auto" {
                Some(String::new())
            } else if matches!(value, "low" | "medium" | "high" | "xhigh" | "max") {
                Some(value.to_owned())
            } else {
                None
            };
        }
        for model in &self.setting_catalog {
            let matches_any = ["value", "resolvedModel", "displayName"]
                .iter()
                .any(|k| model.get(*k).and_then(Value::as_str) == Some(label));
            if matches_any && let Some(val) = model.get("value").and_then(Value::as_str) {
                return Some(val.to_owned());
            }
        }
        None
    }

    fn observe_used_setting(&mut self, name: &str, actual: &str, row: &Value) {
        let at = native_time(row.get("timestamp"));
        if at < self.setting_evidence_at.get(name).copied().unwrap_or(0) {
            return;
        }
        self.actual_settings
            .insert(name.to_owned(), Value::String(actual.to_owned()));
        self.setting_evidence_at.insert(name.to_owned(), at);
        let Some(change_val) = self.setting_changes.get(name).cloned() else {
            return;
        };
        let Some(mut change) = change_val.as_object().cloned() else {
            return;
        };
        let state = change.get("state").and_then(Value::as_str).unwrap_or("");
        let issued_at = change.get("issuedAt").and_then(Value::as_i64).unwrap_or(0);
        if !matches!(state, "pending" | "confirmation" | "confirming") || at < issued_at {
            return;
        }
        let normalize = |v: &str| -> String {
            self.resolve_setting_label(name, v)
                .unwrap_or_else(|| v.to_owned())
        };
        let requested = change
            .get("requested")
            .and_then(Value::as_str)
            .unwrap_or("");
        let previous = change.get("previous").and_then(Value::as_str).unwrap_or("");
        let dialog_id_present = change
            .get("dialogId")
            .is_some_and(|v| !v.is_null() && v.as_str() != Some(""));
        let dialog_at = change
            .get("dialogAtMs")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let new_state = if normalize(actual) == normalize(requested) {
            "applied"
        } else if dialog_id_present && at >= dialog_at && normalize(actual) == normalize(previous) {
            "rejected"
        } else {
            return;
        };
        change.insert("state".to_owned(), json!(new_state));
        change.insert("actual".to_owned(), json!(actual));
        if let Some(uuid) = row.get("uuid") {
            change.insert("resultId".to_owned(), uuid.clone());
        }
        self.setting_changes
            .insert(name.to_owned(), Value::Object(change));
        if name == "model" {
            self.model = actual.to_owned();
        } else if name == "effort" {
            self.effort = actual.to_owned();
        }
    }

    fn observe_setting_record(&mut self, row: &Value) {
        let at = native_time(row.get("timestamp"));
        if let Some(output) = row.get("nativeSettingOutput").and_then(Value::as_object) {
            let Some(name) = output.get("name").and_then(Value::as_str) else {
                return;
            };
            let mut requested = output
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if name == "effort" && requested == "auto" {
                requested.clear();
            }
            let Some(content) = row
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_str)
            else {
                return;
            };
            let Some((prefix, label)) = parse_setting_stdout(name, content) else {
                return;
            };
            let state = if prefix.starts_with("Kept ") {
                "rejected"
            } else {
                "applied"
            };
            let change = self
                .setting_changes
                .get(name)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let issued_at = change.get("issuedAt").and_then(Value::as_i64).unwrap_or(0);
            let prev_evidence = self.setting_evidence_at.get(name).copied().unwrap_or(0);
            if at < prev_evidence.max(issued_at) {
                return;
            }
            let mut actual = if state == "applied" && !requested.is_empty() {
                Some(requested.clone())
            } else {
                self.resolve_setting_label(name, &label)
            };
            if actual.is_none() && state == "rejected" {
                actual = change
                    .get("previous")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
            let Some(actual) = actual else {
                return;
            };
            let matching = change.get("requested").and_then(Value::as_str)
                == Some(requested.as_str())
                || change.get("source").and_then(Value::as_str) == Some("native");
            let change_state = change.get("state").and_then(Value::as_str).unwrap_or("");
            if !matching && matches!(change_state, "pending" | "confirmation" | "confirming") {
                if let Some(c) = self
                    .setting_changes
                    .get_mut(name)
                    .and_then(Value::as_object_mut)
                {
                    c.insert("previous".to_owned(), Value::String(actual.clone()));
                }
            } else {
                let id_val = if matching {
                    change.get("id").cloned().unwrap_or(Value::Null)
                } else {
                    output.get("commandId").cloned().unwrap_or(Value::Null)
                };
                let prev_val = change
                    .get("previous")
                    .cloned()
                    .or_else(|| self.actual_settings.get(name).cloned())
                    .unwrap_or_else(|| json!(""));
                let dialog_id = if matching {
                    change.get("dialogId").cloned().unwrap_or(Value::Null)
                } else {
                    Value::Null
                };
                self.setting_changes.insert(
                    name.to_owned(),
                    json!({
                        "id": id_val,
                        "requested": requested,
                        "previous": prev_val,
                        "state": state,
                        "actual": actual,
                        "resultId": row.get("uuid").cloned().unwrap_or(Value::Null),
                        "issuedAt": at,
                        "dialogId": dialog_id,
                    }),
                );
            }
            self.actual_settings
                .insert(name.to_owned(), Value::String(actual.clone()));
            self.setting_evidence_at.insert(name.to_owned(), at);
            if name == "model" {
                self.model = actual;
            } else if name == "effort" {
                self.effort = actual;
            }
        } else if row.get("type").and_then(Value::as_str) == Some("assistant")
            && row.get("isApiErrorMessage") != Some(&Value::Bool(true))
        {
            let model = row
                .get("requestedModel")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    row.get("message")
                        .and_then(|m| m.get("model"))
                        .and_then(Value::as_str)
                });
            if let Some(m) = model
                && !m.is_empty()
                && m != "<synthetic>"
            {
                self.observe_used_setting("model", m, row);
            }
            if let Some(eff) = row.get("effort").and_then(Value::as_str) {
                self.observe_used_setting("effort", eff, row);
            }
        }
    }

    pub(super) fn restore_compaction_events(&mut self, control: &Value) {
        if let Some(arr) = control.get("compactionEvents").and_then(Value::as_array) {
            for ev in arr {
                if let Some(obj) = ev.as_object()
                    && let Some(id) = obj.get("id").and_then(Value::as_str)
                    && !self.compaction_events.contains_key(id)
                {
                    self.compaction_events.insert(id.to_owned(), obj.clone());
                    self.compaction_event_order.push(id.to_owned());
                }
            }
        }
        if let Some(id) = control.get("compactionEventId").and_then(Value::as_str)
            && !id.is_empty()
        {
            self.compaction_event_id = id.to_owned();
        }
        if self.compaction.get("state").and_then(Value::as_str) == Some("unknown") {
            self.settle_unconfirmed_compaction();
        }
    }

    /// 当前这次压缩是否还没有记下结果。
    pub(super) fn compaction_in_progress(&self) -> bool {
        self.compaction_events
            .get(&self.compaction_event_id)
            .is_some_and(|ev| ev.get("status").and_then(Value::as_str) == Some("inProgress"))
    }

    /// 压缩已经停下却没有结果：这一行标为“待确认”。手动压缩要等用户核对；自动压缩没有要等的命令，任务会照常往下走，
    /// 不能因为缺一个结果就一直挡住引导和排队的消息。同步核对 claude_shared.py 的同名函数。
    pub(super) fn settle_unconfirmed_compaction(&mut self) {
        let mut state = "unknown";
        if let Some(event) = self.compaction_events.get_mut(&self.compaction_event_id) {
            if event.get("status").and_then(Value::as_str) == Some("inProgress") {
                event.insert("status".to_owned(), json!("unknown"));
            }
            if event.get("source").and_then(Value::as_str) == Some("automatic")
                && event.get("id") == self.compaction.get("itemId")
            {
                state = "idle";
            }
        }
        self.compaction.insert("state".to_owned(), json!(state));
    }

    pub(super) fn compaction_anchor(&self, before: Option<i64>) -> Option<String> {
        for row in self.messages.iter().rev() {
            let Some(uuid) = row
                .get("uuid")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if let Some(limit) = before
                && native_time(row.get("timestamp")) > limit
            {
                continue;
            }
            // 同步覆盖原生中断行（native_interruption），确保用户在停止轮次后触发压缩时锚定到该结束边界（afterTurn = true）。
            let eligible = real_user(row)
                || native_interruption(row)
                || row.get("type").and_then(Value::as_str) == Some("assistant")
                || row.get("subtype").and_then(Value::as_str) == Some("turn_duration");
            if eligible {
                return Some(uuid.to_owned());
            }
        }
        None
    }

    pub(super) fn record_compaction_event(
        &mut self,
        identity: &str,
        status: &str,
        at: Option<i64>,
        measure_start: bool,
        mut fields: Map<String, Value>,
    ) -> Value {
        let anchor = self.compaction_anchor(None);
        if !self.compaction_events.contains_key(identity) {
            let mut base = Map::new();
            base.insert("id".to_owned(), json!(identity));
            base.insert(
                "afterUuid".to_owned(),
                anchor.map(Value::String).unwrap_or(Value::Null),
            );
            base.insert("source".to_owned(), json!("manual"));
            self.compaction_events.insert(identity.to_owned(), base);
            self.compaction_event_order.push(identity.to_owned());
        }

        let cmd_model: Option<(Option<String>, Option<String>)> = self
            .native_commands
            .iter()
            .find(|c| {
                c.get("id").and_then(Value::as_str) == Some(identity)
                    && c.get("name").and_then(Value::as_str) == Some("compact")
            })
            .map(|c| {
                (
                    c.get("compactionModel")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    c.get("compactionModelSource")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
            });

        let field_model = fields
            .remove("compactionModel")
            .and_then(|v| v.as_str().map(str::to_owned));
        let field_source = fields
            .remove("compactionModelSource")
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| "native".to_owned());

        let event = self.compaction_events.get_mut(identity).unwrap();
        let candidates = [
            (
                cmd_model.as_ref().and_then(|(m, _)| m.as_deref()),
                cmd_model
                    .as_ref()
                    .and_then(|(_, s)| s.as_deref())
                    .unwrap_or(""),
            ),
            (field_model.as_deref(), field_source.as_str()),
        ];
        for (maybe_val, source) in candidates {
            if let Some(raw_val) = maybe_val
                && let Some(clean_val) = valid_compaction_model_name(raw_val)
            {
                let existing_rank = if event
                    .get("compactionModel")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    crate::compaction_facts::rank(
                        event
                            .get("compactionModelSource")
                            .and_then(Value::as_str)
                            .unwrap_or("native"),
                    )
                } else {
                    0
                };
                if crate::compaction_facts::rank(source) > existing_rank {
                    event.insert("compactionModel".to_owned(), Value::String(clean_val));
                    event.insert("compactionModelSource".to_owned(), json!(source));
                }
            }
        }

        event.insert("status".to_owned(), json!(status));
        for (k, v) in fields {
            event.insert(k, v);
        }
        let observed_at = at.unwrap_or_else(elves_core::now_ms_i64);
        if observed_at > 0 {
            event.insert("recordedAtMs".to_owned(), json!(observed_at));
        }
        if status == "inProgress" {
            if measure_start {
                event
                    .entry("startedAtMs".to_owned())
                    .or_insert_with(|| json!(observed_at));
                if at.is_none() && self.compact_clock.is_none() {
                    self.compact_clock = Some((identity.to_owned(), Instant::now(), None));
                }
            }
        } else if matches!(status, "completed" | "failed" | "interrupted") {
            event.insert("completedAtMs".to_owned(), json!(observed_at));
            if let Some((clock_id, start, maybe_end)) = self.compact_clock.as_ref()
                && clock_id == identity
            {
                let end = maybe_end.unwrap_or_else(Instant::now);
                let elapsed = end.duration_since(*start).as_millis() as i64;
                if elapsed > 0
                    && !event.contains_key("durationMs")
                    && event.get("outcome").and_then(Value::as_str) != Some("noop")
                {
                    event.insert("durationMs".to_owned(), json!(elapsed));
                    event.insert("compactionDurationSource".to_owned(), json!("observed"));
                }
                self.compact_clock = None;
            }
            event.remove("phase");
        }
        Value::Object(self.compaction_events.get(identity).unwrap().clone())
    }

    pub(super) fn mark_compaction_interrupted(&mut self, id: &str) {
        self.record_compaction_event(id, "interrupted", None, true, Map::new());
        self.compaction.clear();
        self.compaction.insert("state".to_owned(), json!("idle"));
        self.compaction.insert("itemId".to_owned(), json!(id));
    }

    pub(super) fn complete_matching_native_commands(
        &mut self,
        name: &str,
        allowed_states: &[&str],
        row_uuid: &str,
        at: i64,
        predicate: impl Fn(&Map<String, Value>) -> bool,
    ) {
        for cmd in &mut self.native_commands {
            let Some(obj) = cmd.as_object_mut() else {
                continue;
            };
            if obj.get("name").and_then(Value::as_str) == Some(name)
                && obj
                    .get("state")
                    .and_then(Value::as_str)
                    .is_some_and(|st| allowed_states.contains(&st))
                && at >= obj.get("issuedAt").and_then(Value::as_i64).unwrap_or(0)
                && obj.get("baseline").and_then(Value::as_str) != Some(row_uuid)
                && predicate(obj)
            {
                obj.insert("state".to_owned(), json!("completed"));
                obj.insert("nativeId".to_owned(), json!(row_uuid));
            }
        }
    }

    fn observe_control_record(&mut self, row: &Value) {
        let kind = row.get("type").and_then(Value::as_str);
        if kind == Some("assistant") && row.get("isSidechain") != Some(&Value::Bool(true)) {
            let model = if row.get("isApiErrorMessage") != Some(&Value::Bool(true))
                && row.get("isUnmetered") != Some(&Value::Bool(true))
            {
                row.get("message")
                    .and_then(|m| m.get("model"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            } else {
                None
            };
            self.compact_history_model = Some((
                native_time(row.get("timestamp")),
                model,
                row.get("uuid").and_then(Value::as_str).map(str::to_owned),
            ));
        } else if real_user(row)
            || (kind == Some("user")
                && row
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .map(|c| {
                        let s = if let Some(t) = c.as_str() {
                            t.to_owned()
                        } else {
                            c.to_string()
                        };
                        truncate_chars(&s, 512).contains("<command-name>/model</command-name>")
                    })
                    .unwrap_or(false))
        {
            self.compact_history_model = None;
        }

        if self.native_capabilities.is_empty()
            && let Some(version) = row.get("version").and_then(Value::as_str)
            && let Some(triple) = is_valid_version_triple(version)
        {
            let supported = triple >= (2, 1, 322);
            self.native_capabilities
                .insert("goal".to_owned(), Value::Bool(supported));
            self.native_capabilities
                .insert("compact".to_owned(), Value::Bool(supported));
        }

        let at = native_time(row.get("timestamp"));
        let attachment = row.get("attachment").and_then(Value::as_object);
        let row_uuid = row.get("uuid").and_then(Value::as_str).unwrap_or("");

        if kind == Some("attachment")
            && attachment
                .and_then(|a| a.get("type"))
                .and_then(Value::as_str)
                == Some("goal_status")
        {
            if let Some(att) = attachment {
                self.observe_goal_status_attachment(att, row_uuid, at);
            }
        } else if kind == Some("system")
            && row.get("subtype").and_then(Value::as_str) == Some("informational")
        {
            if let Some(text) = row.get("content").and_then(Value::as_str)
                && let Some(notice) = parse_claude_goal_notice(text)
            {
                self.goal_notice = truncate_chars(text, 2000);
                if let (Some(g), Some(status)) = (self.goal.as_mut(), notice.next_goal_status()) {
                    g.insert("status".to_owned(), json!(status));
                }
            }
        } else if kind == Some("system")
            && row.get("subtype").and_then(Value::as_str) == Some("compact_boundary")
        {
            self.observe_compact_boundary(row, row_uuid, at);
        }
    }

    fn observe_goal_status_attachment(
        &mut self,
        att: &Map<String, Value>,
        row_uuid: &str,
        at: i64,
    ) {
        let Some(condition) = att
            .get("condition")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        else {
            return;
        };
        let Some(met) = att.get("met").and_then(Value::as_bool) else {
            return;
        };
        self.goal_revision = row_uuid.to_owned();
        let sentinel = att.get("sentinel") == Some(&Value::Bool(true));
        if sentinel {
            if !met {
                self.goal_notice.clear();
                let mut g = Map::new();
                g.insert("objective".to_owned(), json!(condition));
                g.insert("status".to_owned(), json!("active"));
                g.insert("createdAt".to_owned(), json!(at / 1000));
                g.insert("updatedAt".to_owned(), json!(at / 1000));
                g.insert("nativeId".to_owned(), json!(row_uuid));
                g.insert("source".to_owned(), json!("claude"));
                self.goal = Some(g);
            } else if self
                .goal
                .as_ref()
                .is_none_or(|g| g.get("status").and_then(Value::as_str) != Some("completed"))
            {
                self.goal = None;
                self.goal_notice.clear();
            }
        } else if let Some(g) = self.goal.as_mut()
            && g.get("objective").and_then(Value::as_str) == Some(condition)
        {
            g.insert(
                "status".to_owned(),
                json!(if met { "completed" } else { "active" }),
            );
            if met {
                self.goal_notice.clear();
            }
            g.insert("updatedAt".to_owned(), json!(at / 1000));
            if let Some(reason) = att.get("reason").and_then(Value::as_str) {
                g.insert("reason".to_owned(), json!(truncate_chars(reason, 4000)));
            }
            for (source, target) in [
                ("tokens", "tokensUsed"),
                ("iterations", "iterations"),
                ("durationMs", "timeUsedSeconds"),
            ] {
                if let Some(val) = elves_core::valid_safe_int(att.get(source)) {
                    if source == "durationMs" {
                        g.insert(target.to_owned(), json!(val as f64 / 1000.0));
                    } else {
                        g.insert(target.to_owned(), json!(val));
                    }
                }
            }
        }
        self.complete_matching_native_commands(
            "goal",
            &["pending", "unknown"],
            row_uuid,
            at,
            |obj| {
                let arg = obj.get("argument").and_then(Value::as_str).unwrap_or("");
                (arg == condition && !met) || (arg == "clear" && met && sentinel)
            },
        );
    }

    fn observe_compact_boundary(&mut self, row: &Value, row_uuid: &str, at: i64) {
        let metadata = row
            .get("compactMetadata")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let automatic = automatic_compaction(row);
        let active_cmd = self
            .native_commands
            .iter()
            .find(|c| is_active_native_command(c, "compact", true))
            .cloned();
        let current_ev = self
            .compaction_events
            .get(&self.compaction_event_id)
            .cloned();
        let stale = if let Some(ref active) = active_cmd {
            automatic
                || at < active.get("issuedAt").and_then(Value::as_i64).unwrap_or(0)
                || active.get("baseline").and_then(Value::as_str) == Some(row_uuid)
        } else if let Some(ref cur) = current_ev
            && matches!(
                cur.get("status").and_then(Value::as_str),
                Some("inProgress" | "unknown")
            )
        {
            at < cur.get("startedAtMs").and_then(Value::as_i64).unwrap_or(0)
        } else {
            false
        };

        let known_id = self
            .compaction_events
            .values()
            .find(|ev| ev.get("nativeId").and_then(Value::as_str) == Some(row_uuid))
            .and_then(|ev| ev.get("id").and_then(Value::as_str))
            .map(str::to_owned);
        let identity = if let Some(id) = known_id {
            id
        } else if let Some(ref active) = active_cmd
            && !stale
            && let Some(id) = active.get("id").and_then(Value::as_str)
        {
            id.to_owned()
        } else if let Some(ref cur) = current_ev
            && !stale
            && matches!(
                cur.get("status").and_then(Value::as_str),
                Some("inProgress" | "unknown")
            )
            && let Some(id) = cur.get("id").and_then(Value::as_str)
        {
            id.to_owned()
        } else {
            row_uuid.to_owned()
        };

        let mut fields = Map::new();
        for key in ["preTokens", "postTokens", "durationMs"] {
            if let Some(val) = elves_core::valid_safe_int(metadata.get(key)) {
                fields.insert(key.to_owned(), json!(val));
            }
        }
        let explicit_model = ["compactionModel", "model"].iter().find_map(|k| {
            metadata
                .get(*k)
                .and_then(Value::as_str)
                .and_then(valid_compaction_model_name)
        });
        if let Some(m) = explicit_model {
            fields.insert("compactionModel".to_owned(), Value::String(m));
            fields.insert("compactionModelSource".to_owned(), json!("native"));
        } else if let Some((ev_at, Some(ref ev_model), Some(ref ev_uuid))) =
            self.compact_history_model
            && ev_at > 0
            && ev_at <= at
            && (row.get("parentUuid").and_then(Value::as_str) == Some(ev_uuid.as_str())
                || row.get("logicalParentUuid").and_then(Value::as_str) == Some(ev_uuid.as_str()))
        {
            fields.insert(
                "compactionModel".to_owned(),
                Value::String(ev_model.clone()),
            );
            fields.insert("compactionModelSource".to_owned(), json!("inferred"));
        }
        self.compact_history_model = None;
        if let Some(dur) = fields.get("durationMs").and_then(Value::as_i64) {
            fields.insert("compactionDurationSource".to_owned(), json!("native"));
            if at >= dur {
                fields.insert("startedAtMs".to_owned(), json!(at - dur));
            }
        }
        fields.insert("nativeId".to_owned(), json!(row_uuid));
        fields.insert(
            "source".to_owned(),
            json!(if automatic { "automatic" } else { "manual" }),
        );
        self.record_compaction_event(&identity, "completed", Some(at), true, fields);
        if stale {
            return;
        }
        self.compaction_event_id = identity;
        self.compaction.clear();
        self.compaction.insert("state".to_owned(), json!("idle"));
        self.compaction.insert("itemId".to_owned(), json!(row_uuid));
        self.complete_matching_native_commands(
            "compact",
            &["pending", "running", "stopping", "unknown"],
            row_uuid,
            at,
            |_| true,
        );
    }

    pub(super) fn context_configuration(&mut self) -> Value {
        let key = "CLAUDE_CODE_MAX_CONTEXT_TOKENS";
        let keys = [
            key,
            "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
            "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
        ];
        let mut values: HashMap<&str, (Option<String>, &'static str)> = keys
            .iter()
            .map(|&name| (name, (std::env::var(name).ok(), "environment")))
            .collect();

        let path = self.root.join("settings.json");
        if let Ok(meta) = fs::metadata(&path) {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let sig = (mtime, meta.len());
            let need_reload = self
                .context_files
                .get(&path)
                .is_none_or(|(cached_sig, _)| *cached_sig != sig);
            if need_reload
                && let Ok(raw) = fs::read_to_string(&path)
                && let Ok(data) =
                    serde_json::from_str::<Value>(raw.strip_prefix('\u{feff}').unwrap_or(&raw))
            {
                let mut extracted = HashMap::new();
                if let Some(env_map) = data.get("env").and_then(Value::as_object) {
                    for &name in &keys {
                        if let Some(v) = env_map.get(name) {
                            extracted.insert(name.to_owned(), v.clone());
                        }
                    }
                }
                self.context_files.insert(path.clone(), (sig, extracted));
            }
            if let Some((_, configured)) = self.context_files.get(&path) {
                for &name in &keys {
                    if let Some(v) = configured.get(name) {
                        values.insert(name, (v.as_str().map(str::to_owned), "user-settings.env"));
                    }
                }
            }
        }

        let model = self
            .messages
            .iter()
            .rev()
            .find_map(|row| {
                if row.get("type").and_then(Value::as_str) != Some("assistant")
                    || row.get("isUnmetered") == Some(&Value::Bool(true))
                    || row.get("isApiErrorMessage") == Some(&Value::Bool(true))
                {
                    return None;
                }
                let msg = row.get("message")?;
                let m = msg.get("model").and_then(Value::as_str).unwrap_or("");
                if m == "<synthetic>" {
                    return None;
                }
                if elves_core::valid_safe_int(msg.get("usage").and_then(|u| u.get("input_tokens")))
                    .is_some()
                {
                    Some(m.to_owned())
                } else {
                    None
                }
            })
            .unwrap_or_else(|| self.model.clone());

        let mut result = Map::new();
        result.insert("model".to_owned(), Value::String(model.clone()));
        for (name, field) in [
            (key, "maxContextTokens"),
            ("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "windowTokens"),
            ("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "triggerPercent"),
        ] {
            let Some((Some(raw), scope)) = values.get(name) else {
                continue;
            };
            let trimmed = raw.trim();
            let digits = trimmed.strip_prefix('+').unwrap_or(trimmed);
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(count) = digits.parse::<i64>() else {
                continue;
            };
            let upper = if field == "triggerPercent" {
                100
            } else {
                elves_core::MAX_SAFE_INTEGER
            };
            if count <= 0 || count > upper {
                continue;
            }
            let source = json!({
                "kind": "configuration",
                "key": name,
                "scope": scope,
                "model": model,
            });
            if name == key {
                result.insert("maxContextTokens".to_owned(), json!(count));
                result.insert("source".to_owned(), source);
            } else {
                let comp = result
                    .entry("compaction".to_owned())
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(comp_obj) = comp.as_object_mut() {
                    comp_obj.insert(field.to_owned(), json!(count));
                    comp_obj.insert(format!("{field}Source"), source);
                }
            }
        }
        if self.native_context.get("model").and_then(Value::as_str) == Some(model.as_str()) {
            result.insert(
                "native".to_owned(),
                Value::Object(self.native_context.clone()),
            );
        }
        if result.len() > 1 {
            Value::Object(result)
        } else {
            json!({})
        }
    }

    fn observe_native_context(&mut self, row: &Value) {
        let row_sid = row
            .get("session_id")
            .or_else(|| row.get("sessionId"))
            .and_then(Value::as_str)
            .unwrap_or(&self.native_id);
        if row_sid != self.native_id {
            return;
        }
        let message = row.get("message").and_then(Value::as_object);
        let context = row
            .get("context_window")
            .and_then(Value::as_object)
            .or_else(|| {
                message
                    .and_then(|m| m.get("context_window"))
                    .and_then(Value::as_object)
            });
        let Some(context) = context else { return };
        let model = match row.get("model") {
            Some(Value::Object(m)) => m.get("id").and_then(Value::as_str),
            Some(Value::String(s)) => Some(s.as_str()),
            _ => message.and_then(|m| m.get("model")).and_then(Value::as_str),
        };
        let Some(model) = model.filter(|s| !s.is_empty()) else {
            return;
        };
        let Some(size) =
            elves_core::valid_safe_int(context.get("context_window_size")).filter(|&n| n > 0)
        else {
            return;
        };
        let mut report = Map::new();
        report.insert("model".to_owned(), json!(model));
        report.insert("context_window_size".to_owned(), json!(size));
        if let Some(pct) = context.get("used_percentage")
            && !pct.is_boolean()
            && let Some(f) = pct.as_f64()
            && (0.0..=100.0).contains(&f)
        {
            report.insert("used_percentage".to_owned(), pct.clone());
        }
        if let Some(usage) = context.get("current_usage").and_then(Value::as_object) {
            let mut u = Map::new();
            for key in [
                "input_tokens",
                "cache_read_input_tokens",
                "cache_creation_input_tokens",
            ] {
                if let Some(v) = elves_core::valid_safe_int(usage.get(key)) {
                    u.insert(key.to_owned(), json!(v));
                }
            }
            report.insert("current_usage".to_owned(), Value::Object(u));
        }
        self.native_context = report;
    }

    pub(super) fn prepare_text(
        &self,
        content: &[Value],
        client_id: &str,
    ) -> Result<String, NativeError> {
        let mut text = join_content_text_parts(content, "\n");
        let images: Vec<&Value> = content
            .iter()
            .filter(|part| is_image_content_part(part))
            .collect();
        if !images.is_empty() {
            if !is_valid_client_id(client_id) {
                return Err(NativeError::new(
                    "EINVAL",
                    "Claude 消息标识无效，图片未保存",
                ));
            }
            let folder = self.root.join("remote-attachments").join(client_id);
            fs::create_dir_all(&folder)
                .map_err(|e| NativeError::new("EIO", format!("无法创建 Claude 附件目录：{e}")))?;
            for (index, image) in images.iter().enumerate() {
                let source = image
                    .get("source")
                    .and_then(Value::as_object)
                    .ok_or_else(|| NativeError::new("EINVAL", "Claude 图片格式无效"))?;
                let media_type = source
                    .get("media_type")
                    .and_then(Value::as_str)
                    .ok_or_else(|| NativeError::new("EINVAL", "Claude 图片类型无效"))?;
                let ext = match media_type {
                    "image/png" => ".png",
                    "image/jpeg" => ".jpg",
                    "image/gif" => ".gif",
                    "image/webp" => ".webp",
                    _ => return Err(NativeError::new("EINVAL", "不支持的 Claude 图片类型")),
                };
                let b64 = source
                    .get("data")
                    .and_then(Value::as_str)
                    .ok_or_else(|| NativeError::new("EINVAL", "Claude 图片内容无效"))?;
                let bytes = decode_base64_bytes(b64)
                    .ok_or_else(|| NativeError::new("EINVAL", "Claude 图片编码无效"))?;
                let path = folder.join(format!("{index}{ext}"));
                fs::write(&path, bytes)
                    .map_err(|e| NativeError::new("EIO", format!("保存 Claude 图片失败：{e}")))?;
                text.push_str(&format!("\n@{}", path.display()));
            }
        }
        Ok(text)
    }

    pub(super) fn acquire_edit_lock_file(&self) -> Result<File, NativeError> {
        let parsed = uuid::Uuid::parse_str(&self.native_id)
            .map_err(|_| NativeError::new("EINVAL", "原生会话 ID 无效"))?;
        fs::create_dir_all(&self.lock_folder)
            .map_err(|_| NativeError::new("ESESSION", "无法创建编辑锁目录，未修改历史"))?;
        if is_reparse_or_symlink(&self.lock_folder) {
            return Err(NativeError::new(
                "ESESSION",
                "编辑锁目录归属异常，未修改历史",
            ));
        }
        let lock_path = self.lock_folder.join(format!("edit-{parsed}.lock"));
        if is_reparse_or_symlink(&lock_path) {
            return Err(NativeError::new("ESESSION", "编辑锁文件异常，未修改历史"));
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(&lock_path)
            .map_err(|_| NativeError::new("ESESSION", "无法打开编辑锁文件，未修改历史"))?;
        file.try_lock_exclusive().map_err(|_| {
            NativeError::new(
                "EBUSY",
                "该会话正在由另一个网页编辑历史或恢复环境，请稍后重试",
            )
        })?;
        Ok(file)
    }

    pub(super) fn release_held_edit_lock(&mut self) {
        if let Some(file) = self.held_edit_lock.take() {
            let _ = file.unlock();
        }
    }

    fn scheduled_prompt(&self, row: &Value) -> Option<Value> {
        if row.get("type").and_then(Value::as_str) != Some("user") {
            return None;
        }
        let parent_uuid = row.get("parentUuid").and_then(Value::as_str)?;
        let fire = self.scheduled_fires.get(parent_uuid)?;
        let content = row.get("message")?.get("content")?;
        let text = if let Some(s) = content.as_str() {
            s.to_owned()
        } else if let Some(arr) = content.as_array() {
            join_content_text_parts(arr, "\n")
        } else {
            return None;
        };
        if text.trim().is_empty() {
            return None;
        }
        Some(json!({
            "taskId": "scheduled",
            "kind": "schedule",
            "summary": truncate_chars(text.trim(), 400),
            "event": fire,
        }))
    }

    /// 兜底回退路径：无窗口启动本机 Claude CLI 短进程执行 `initialize` + `rewind_conversation`。
    pub(super) fn run_rewind(
        &mut self,
        target: &str,
        last_seen: Option<&str>,
        cwd: &str,
    ) -> Result<Value, RewindError> {
        let mut command = crate::process::hidden_command(&self.cli);
        crate::claude::strip_claude_parent_session_env_std(&mut command);
        let mut child = command
            .args([
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--strict-mcp-config",
                "--settings",
                r#"{"disableAllHooks":true}"#,
                "--resume",
                &self.native_id,
            ])
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| {
                RewindError::Native(NativeError::new(
                    "ESESSION",
                    "无法启动原生回退进程，未修改历史",
                ))
            })?;

        let child_pid = child.id();
        let child_created = process_identity(child_pid).map(|(c, _)| c);
        let mut stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let (tx, rx) = mpsc::channel::<Option<Vec<u8>>>();
        let drain_handle = stdout.map(|out| {
            std::thread::spawn(move || {
                let mut reader = BufReader::new(out);
                let mut line = Vec::new();
                loop {
                    line.clear();
                    match reader.read_until(b'\n', &mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if tx.send(Some(line.clone())).is_err() {
                                break;
                            }
                        }
                    }
                }
                let _ = tx.send(None);
            })
        });

        let send_request = |stdin_opt: &mut Option<std::process::ChildStdin>,
                            subtype: &str,
                            timeout: Duration,
                            extra: Value|
         -> Result<Value, ()> {
            let stdin = stdin_opt.as_mut().ok_or(())?;
            let req_id = uuid::Uuid::new_v4().simple().to_string();
            let mut req_body = extra.as_object().cloned().unwrap_or_default();
            req_body.insert("subtype".to_owned(), json!(subtype));
            let payload = json!({
                "type": "control_request",
                "request_id": req_id,
                "request": Value::Object(req_body),
            });
            let mut bytes = serde_json::to_vec(&payload).map_err(|_| ())?;
            bytes.push(b'\n');
            stdin.write_all(&bytes).map_err(|_| ())?;
            stdin.flush().map_err(|_| ())?;
            let deadline = Instant::now() + timeout;
            loop {
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .unwrap_or_else(|| Duration::from_millis(10));
                let raw = rx.recv_timeout(remaining).map_err(|_| ())?.ok_or(())?;
                if let Ok(frame) = serde_json::from_slice::<Value>(&raw)
                    && frame.get("type").and_then(Value::as_str) == Some("control_response")
                    && let Some(resp) = frame.get("response")
                    && resp.get("request_id").and_then(Value::as_str) == Some(req_id.as_str())
                {
                    return Ok(resp.clone());
                }
                if Instant::now() >= deadline {
                    return Err(());
                }
            }
        };

        let run_result = (|| -> Result<Value, RewindError> {
            let ready = send_request(&mut stdin, "initialize", Duration::from_secs(60), json!({}))
                .map_err(|_| {
                    RewindError::Native(NativeError::new(
                        "ESESSION",
                        "无法启动原生回退进程，未修改历史",
                    ))
                })?;
            if ready.get("subtype").and_then(Value::as_str) != Some("success") {
                return Err(RewindError::Native(NativeError::new(
                    "ESESSION",
                    "原生回退进程初始化失败，未修改历史",
                )));
            }
            // 从发出回退请求起记录可能已被修改；失去答复只能按未知处理。
            self.delivery_started = true;
            let response = send_request(
                &mut stdin,
                "rewind_conversation",
                Duration::from_secs(30),
                json!({
                    "target_message_uuid": target,
                    "last_seen_user_message_uuid": last_seen,
                }),
            )
            .map_err(|_| {
                RewindError::Unknown(
                    "原生回退结果未知，修改后的消息未发送，请刷新核对历史".to_owned(),
                )
            })?;
            Ok(response)
        })();

        // 关闭 stdin 并等待短进程安全退出（最多 20s，否则递归清理进程树）。
        drop(stdin);
        let _ = wait_child_with_timeout(
            &mut child,
            Duration::from_secs(20),
            Duration::from_millis(50),
            true,
            |pid| terminate_process_tree(pid, child_created),
        );
        if let Some(handle) = drain_handle {
            let _ = handle.join();
        }

        let response = run_result?;
        let value = if response.get("subtype").and_then(Value::as_str) == Some("success") {
            response.get("response").cloned()
        } else {
            None
        };
        if let Some(ref val) = value
            && val.get("rewound") == Some(&Value::Bool(true))
        {
            return Ok(val.clone());
        }
        self.delivery_started = false;
        let reason = value
            .as_ref()
            .and_then(|v| v.get("reason"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let Some(reason) = reason else {
            return Err(RewindError::Native(NativeError::new(
                "EUNSUPPORTED",
                "当前原版 Claude 未接受结构化回退，未修改历史",
            )));
        };
        let (code, message) = rewind_refusal(reason);
        Err(RewindError::Native(NativeError::new(code, message)))
    }

    pub(super) fn edit_content(
        &self,
        target_idx: usize,
        prompt: &str,
    ) -> Result<Vec<Value>, NativeError> {
        let target = &self.messages[target_idx];
        let mut content = vec![json!({"type": "text", "text": prompt})];
        let mut total = 0usize;
        let blocks: Vec<Value> = if let Some(originals) =
            target.get("web_images").and_then(Value::as_array)
            && !originals.is_empty()
        {
            originals
                .iter()
                .filter_map(|img| img.get("url").and_then(Value::as_str))
                .map(|url| json!({"type": "image", "url": url}))
                .collect()
        } else {
            let mut list = target
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for row in &self.messages[target_idx + 1..] {
                if row.get("type").and_then(Value::as_str) != Some("attachment") {
                    break;
                }
                if let Some(arr) = row
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_array)
                {
                    list.extend(arr.iter().cloned());
                }
            }
            list
        };

        for block in blocks {
            if block.get("type").and_then(Value::as_str) != Some("image") {
                continue;
            }
            let image = if let Some(url) = block.get("url").and_then(Value::as_str)
                && let Some((mime, b64)) = parse_data_image_url(url)
            {
                json!({"type": "base64", "media_type": mime, "data": b64})
            } else {
                block.get("source").cloned().unwrap_or(Value::Null)
            };
            let Some(img_obj) = image.as_object() else {
                return Err(NativeError::new(
                    "EIMAGE",
                    "原消息图片暂不可恢复，未回退历史",
                ));
            };
            if img_obj.get("type").and_then(Value::as_str) != Some("base64")
                || !matches!(
                    img_obj.get("media_type").and_then(Value::as_str),
                    Some("image/png" | "image/jpeg" | "image/gif" | "image/webp")
                )
            {
                return Err(NativeError::new(
                    "EIMAGE",
                    "原消息图片暂不可恢复，未回退历史",
                ));
            }
            let size = img_obj
                .get("data")
                .and_then(Value::as_str)
                .and_then(decode_base64_len)
                .ok_or_else(|| {
                    NativeError::new("EIMAGE", "原消息图片内容暂不可恢复，未回退历史")
                })?;
            total += size;
            if content.len() > 8 || size > REMOTE_IMAGE_LIMIT || total > REMOTE_IMAGES_TOTAL_LIMIT {
                return Err(NativeError::new(
                    "EIMAGE",
                    "原消息图片超过远程输入限制，请在原版 CLI 编辑；未回退历史",
                ));
            }
            content.push(json!({"type": "image", "source": image}));
        }
        Ok(content)
    }

    pub(super) fn retain_web_images(&mut self, row: &mut Value, intent: Option<&Value>) {
        let Some(row_uuid) = row.get("uuid").and_then(Value::as_str).map(str::to_owned) else {
            return;
        };
        let client = self
            .clients
            .get(&row_uuid)
            .map(String::as_str)
            .unwrap_or("");
        let text = match row.get("message").and_then(|m| m.get("content")) {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Array(arr)) => join_content_text_parts(arr, "\n"),
            _ => String::new(),
        };
        let uploads = self.root.join("remote-attachments");
        let mut folder_key = if is_valid_client_id(client) {
            Some(elves_core::normalized_fs_path_key(&uploads.join(client)))
        } else {
            None
        };
        let mut paths: Vec<PathBuf> = Vec::new();
        let mut seen_keys: HashSet<String> = HashSet::new();
        for line in text.lines() {
            let Some(path) = remote_upload_path(line, &uploads) else {
                continue;
            };
            let pkey = path
                .parent()
                .map(elves_core::normalized_fs_path_key)
                .unwrap_or_default();
            if folder_key.is_none() {
                folder_key = Some(pkey.clone());
            }
            if folder_key.as_deref() == Some(pkey.as_str())
                && seen_keys.insert(elves_core::normalized_fs_path_key(&path))
            {
                paths.push(path);
            }
        }
        if let Some(obj) = row.as_object_mut() {
            obj.insert(
                "remote_upload_paths".to_owned(),
                Value::Array(
                    paths
                        .iter()
                        .map(|p| Value::String(p.to_string_lossy().into_owned()))
                        .collect(),
                ),
            );
        }
        let saved: HashMap<String, String> = self
            .image_inputs
            .get(&row_uuid)
            .into_iter()
            .flatten()
            .filter_map(|img| {
                Some((
                    img.get("filename")?.as_str()?.to_owned(),
                    img.get("url")?.as_str()?.to_owned(),
                ))
            })
            .collect();
        let originals: Vec<&Value> = intent
            .and_then(|i| i.get("content"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|part| is_image_content_part(part))
            .collect();

        let mut images: Vec<Value> = Vec::new();
        let mut total = 0usize;
        for (index, path) in paths.iter().enumerate() {
            let path_str = path.to_string_lossy().into_owned();
            let mut url = saved.get(&path_str).cloned();
            if index < originals.len()
                && let Some(source) = originals[index].get("source")
                && let (Some(mime), Some(data)) = (
                    source.get("media_type").and_then(Value::as_str),
                    source.get("data").and_then(Value::as_str),
                )
            {
                url = Some(format!("data:{mime};base64,{data}"));
            }
            let Some(final_url) = url.or_else(|| remote_upload_url(path).map(|(u, _)| u)) else {
                continue;
            };
            let size = final_url
                .split_once(',')
                .and_then(|(_, b64)| decode_base64_len(b64))
                .unwrap_or(0);
            if size == 0 || size > REMOTE_IMAGE_LIMIT || total + size > REMOTE_IMAGES_TOTAL_LIMIT {
                continue;
            }
            total += size;
            if !images
                .iter()
                .any(|img| img.get("filename").and_then(Value::as_str) == Some(path_str.as_str()))
            {
                images.push(json!({"filename": path_str, "url": final_url}));
            }
        }
        self.image_inputs.insert(row_uuid, images.clone());
        if let Some(obj) = row.as_object_mut() {
            obj.insert("web_images".to_owned(), Value::Array(images));
        }
    }

    pub(super) fn read_messages(&mut self) {
        if self.log_path.is_none() && !self.native_id.is_empty() {
            let projects = self.root.join("projects");
            let found = find_session_jsonl(&projects, &self.native_id);
            if let Some(first) = found.into_iter().next() {
                self.log_path = Some(first);
            }
        }
        let Some(log_path) = self.log_path.clone() else {
            return;
        };
        if !log_path.exists() {
            return;
        }
        let mut previous_offset: i128 = self.log_offset as i128;
        let Ok(stat) = file_stat(&log_path) else {
            return;
        };
        if self.log_identity == Some(stat.identity)
            && stat.size == self.log_offset
            && self.log_mtime == Some(stat.mtime_ns)
            && self.pending.is_empty()
            && self.last_select_cut_before == self.history.cut_before
            && self.last_clients_count == self.clients.len()
        {
            return;
        }
        let replaced = self.log_identity.is_some_and(|id| id != stat.identity)
            || stat.size < self.log_offset
            || (self.log_mtime.is_some_and(|mt| mt != stat.mtime_ns)
                && stat.size == self.log_offset);
        if replaced {
            self.reset_for_replaced_log();
            previous_offset = -1;
        }
        self.log_identity = Some(stat.identity);
        self.log_mtime = Some(stat.mtime_ns);

        let uploads_prefix = format!(
            "{}/",
            elves_core::normalized_fs_path_key(&self.root.join("remote-attachments"))
        );
        self.read_new_log_lines(&log_path, &uploads_prefix);

        self.messages = self.history.select(&self.all_messages);
        self.last_select_cut_before = self.history.cut_before.clone();
        let offset_changed = self.log_offset as i128 != previous_offset;
        if offset_changed
            && normalize_skill_records(&mut self.messages, &mut self.all_messages, &self.pending)
        {
            self.preview_context_cache = None;
        }
        if offset_changed {
            self.rebuild_retired_usage();
        }
        self.bind_exact_native_uuid_intents();
        self.reconcile_pending_intents_and_web_images();
        // 必须在 pending 核销并写入 self.clients 之后记录计数，避免首次核销后 250ms 轮询误触发多余的 history.select()。
        self.last_clients_count = self.clients.len();
    }

    /// 优先按精确 `_nativeUuid`（含被吸收 `queued_command` 的 `attachment.source_uuid`）核销待确认意图，
    /// 顺序与 `claude_shared.py::_bind_exact_native_uuid_intents` 对齐：先于按正文匹配，防止同文消息串领或无 `_nativeText` 意图漏绑。
    fn bind_exact_native_uuid_intents(&mut self) {
        let has_waiting = self
            .pending
            .iter()
            .any(|intent| LocalIntentRef::new(intent).native_uuid().is_some());
        if !has_waiting {
            return;
        }
        let mut by_uuid: HashMap<String, usize> = HashMap::new();
        for (idx, row) in self.all_messages.iter().enumerate() {
            if let Some(u) = row.get("uuid").and_then(Value::as_str) {
                by_uuid.insert(u.to_owned(), idx);
            }
        }
        for (idx, row) in self.all_messages.iter().enumerate() {
            if row.get("type").and_then(Value::as_str) == Some("user")
                && row.get("uuid").and_then(Value::as_str).is_some()
                && let Some(source) = row
                    .get("attachment")
                    .and_then(|a| a.get("source_uuid"))
                    .and_then(Value::as_str)
            {
                by_uuid.entry(source.to_owned()).or_insert(idx);
            }
        }
        let mut remaining_pending = Vec::with_capacity(self.pending.len());
        let mut matched_updates: Vec<(String, Value)> = Vec::new();
        for intent in self.pending.drain(..) {
            let matched_uuid = LocalIntentRef::new(&intent)
                .native_uuid()
                .and_then(|nu| by_uuid.get(nu).copied())
                .and_then(|idx| {
                    self.all_messages[idx]
                        .get("uuid")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                });
            if let Some(row_uuid) = matched_uuid {
                if let Some(cid) = intent.get("clientUserMessageId").and_then(Value::as_str) {
                    self.clients.insert(row_uuid.clone(), cid.to_owned());
                }
                matched_updates.push((row_uuid, intent));
            } else {
                remaining_pending.push(intent);
            }
        }
        self.pending = remaining_pending;
        if !matched_updates.is_empty() {
            let mut msgs = std::mem::take(&mut self.messages);
            for (row_uuid, intent) in matched_updates {
                if let Some(row) = msgs
                    .iter_mut()
                    .find(|r| r.get("uuid").and_then(Value::as_str) == Some(row_uuid.as_str()))
                {
                    self.retain_web_images(row, Some(&intent));
                } else if let Some(mut cloned) = self
                    .all_messages
                    .iter()
                    .find(|r| r.get("uuid").and_then(Value::as_str) == Some(row_uuid.as_str()))
                    .cloned()
                {
                    self.retain_web_images(&mut cloned, Some(&intent));
                }
            }
            self.messages = msgs;
        }
    }

    /// 日志文件被替换、截断或同长覆写时清空增量状态，保留活跃压缩命令对应的前端状态映射。
    fn reset_for_replaced_log(&mut self) {
        self.messages.clear();
        self.all_messages.clear();
        self.command_input_keys.clear();
        self.log_offset = 0;
        self.seen.clear();
        self.row_links.clear();
        self.row_links_order.clear();
        self.reply_owners.clear();
        self.compact_history_model = None;
        self.history = NativeHistory::default();
        self.request_clock = RequestClock::default();
        self.scheduled_fires.clear();
        self.retired_usage.clear();
        self.native_context.clear();
        self.goal = None;
        self.goal_revision.clear();
        self.goal_notice.clear();
        let active_compact = self
            .native_commands
            .iter()
            .find(|c| is_active_native_command(c, "compact", true));
        self.compaction.clear();
        if let Some(cmd) = active_compact {
            let st = cmd.get("state").and_then(Value::as_str).unwrap_or("");
            let mapped = if matches!(st, "pending" | "unknown") {
                st
            } else if self.compaction_screen_active {
                "running"
            } else {
                "unknown"
            };
            self.compaction.insert("state".to_owned(), json!(mapped));
            if let Some(id) = cmd.get("id") {
                self.compaction.insert("itemId".to_owned(), id.clone());
            }
        } else {
            self.compaction.insert("state".to_owned(), json!("idle"));
        }
        self.signature = None;
    }

    /// 从当前 `log_offset` 增量读取完整 JSONL 行并逐条摄入。
    fn read_new_log_lines(&mut self, log_path: &Path, uploads_prefix: &str) {
        let Ok(file) = open_shared_read(log_path) else {
            return;
        };
        let mut reader = BufReader::new(file);
        if reader.seek(SeekFrom::Start(self.log_offset)).is_err() {
            return;
        }
        let mut line_buf = Vec::new();
        loop {
            line_buf.clear();
            let position = reader.stream_position().unwrap_or(self.log_offset);
            let Ok(read) = reader.read_until(b'\n', &mut line_buf) else {
                break;
            };
            if read == 0 {
                break;
            }
            if !line_buf.ends_with(b"\n") {
                self.log_offset = position;
                break;
            }
            self.log_offset = position + read as u64;
            let Ok(row) = serde_json::from_slice::<Value>(&line_buf) else {
                self.compact_history_model = None;
                continue;
            };
            if !row.is_object() {
                self.compact_history_model = None;
                continue;
            }
            self.ingest_jsonl_row(row, position, uploads_prefix);
        }
    }

    /// 维护消息父子链与回复归属映射，并按 `ROW_LINK_LIMIT` 淘汰最旧条目。
    fn track_row_link_and_owner(
        &mut self,
        uuid: &str,
        parent_uuid: Option<&str>,
        row: &Value,
    ) -> Option<String> {
        if !self.row_links.contains_key(uuid) {
            self.row_links_order.push_back(uuid.to_owned());
        }
        self.row_links
            .insert(uuid.to_owned(), parent_uuid.map(str::to_owned));
        // 压缩边界的 parentUuid 固定为空，压缩前的最后一条记在 logicalParentUuid。执行到一半的自动压缩没有换输入，
        // 压缩后的回复仍归原来那条，排队的消息才能自然续发；手动 `/compact` 是单独的命令，不接到之前的输入上。
        // 同步核对：crates/elves-harness/src/claude_shared.py（NativeSession.read_messages）。
        let previous = if row["subtype"] == "compact_boundary" {
            row["logicalParentUuid"]
                .as_str()
                .filter(|_| automatic_compaction(row))
        } else {
            parent_uuid
        };
        let owner = previous.and_then(|p| self.reply_owners.get(p)).cloned();
        if let Some(ref own) = owner {
            self.reply_owners.insert(uuid.to_owned(), own.clone());
        }
        while self.row_links.len() > ROW_LINK_LIMIT {
            if let Some(oldest) = self.row_links_order.pop_front() {
                self.row_links.remove(&oldest);
                self.reply_owners.remove(&oldest);
            } else {
                break;
            }
        }
        owner
    }

    /// 归一化单条 `attachment` 行（目标状态、排队吸收输入或内联图片）；不支持的附件返回 `None`。
    fn normalize_attachment_row(row: Value, uuid: &str, uploads_prefix: &str) -> Option<Value> {
        let att = row.get("attachment").cloned().unwrap_or_else(|| json!({}));
        let absorbed = queued_human_prompt(Some(&att));
        if att.get("type").and_then(Value::as_str) == Some("goal_status") {
            let mut slim = Map::new();
            for k in [
                "type",
                "condition",
                "met",
                "sentinel",
                "reason",
                "tokens",
                "iterations",
                "durationMs",
            ] {
                if let Some(v) = att.get(k) {
                    slim.insert(k.to_owned(), v.clone());
                }
            }
            let Value::Object(mut row_map) = row else {
                return None;
            };
            row_map.insert("attachment".to_owned(), Value::Object(slim));
            return Some(Value::Object(row_map));
        }
        if let Some(prompt_val) = absorbed {
            let mut slim = Map::new();
            for k in ["type", "source_uuid", "delivery_id"] {
                if let Some(v) = att.get(k) {
                    slim.insert(k.to_owned(), v.clone());
                }
            }
            let Value::Object(mut row_map) = row else {
                return None;
            };
            row_map.insert("type".to_owned(), json!("user"));
            row_map.insert(
                "message".to_owned(),
                json!({"role": "user", "content": prompt_val}),
            );
            row_map.insert("attachment".to_owned(), Value::Object(slim));
            return Some(Value::Object(row_map));
        }
        let image = att.get("content").and_then(Value::as_object);
        if att.get("type").and_then(Value::as_str) != Some("file")
            || image.and_then(|i| i.get("type")).and_then(Value::as_str) != Some("image")
        {
            return None;
        }
        let source = image
            .and_then(|i| i.get("file"))
            .and_then(Value::as_object)?;
        let mime = source.get("type").and_then(Value::as_str)?;
        let b64 = source.get("base64").and_then(Value::as_str)?;
        let filename = att.get("filename").and_then(Value::as_str).unwrap_or("");
        let remote_upload = !filename.is_empty()
            && elves_core::normalized_fs_path_key(Path::new(filename)).starts_with(uploads_prefix);
        Some(json!({
            "type": "attachment",
            "uuid": uuid,
            "timestamp": row.get("timestamp").cloned().unwrap_or(Value::Null),
            "filename": filename,
            "remote_upload": remote_upload,
            "message": {
                "content": [{
                    "type": "image",
                    "url": format!("data:{mime};base64,{b64}"),
                }]
            }
        }))
    }

    /// 补充控制命令/设置命令及其成对 stdout 输出关联标记。
    fn attach_control_and_setting_tags(
        &self,
        row: Value,
        kind: Option<&str>,
        parent_uuid: Option<&str>,
    ) -> Option<Value> {
        let ctrl_cmd = parse_native_xml_command(&row, &["goal", "compact"], false);
        let ctrl_output = if ctrl_cmd.is_none()
            && kind == Some("user")
            && let Some(c_str) = row
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_str)
            && match_local_output_xml(c_str).is_some_and(|(s, _)| s == "stdout")
        {
            self.all_messages.iter().rev().find_map(|m| {
                if m.get("uuid").and_then(Value::as_str) == parent_uuid {
                    m.get("nativeControlCommand").cloned()
                } else {
                    None
                }
            })
        } else {
            None
        };
        let setting_cmd = parse_native_xml_command(&row, &["model", "effort"], true);
        let setting_output = if setting_cmd.is_none()
            && native_setting_source(&row)
            && let Some(c_str) = row
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_str)
            && match_local_output_xml(c_str).is_some_and(|(s, _)| s == "stdout")
        {
            self.all_messages.iter().rev().find_map(|m| {
                if m.get("uuid").and_then(Value::as_str) == parent_uuid
                    && let Some(sc) = m.get("nativeSettingCommand").and_then(Value::as_object)
                    && let Some(cuuid) = m.get("uuid").and_then(Value::as_str)
                {
                    let mut out = sc.clone();
                    out.insert("commandId".to_owned(), json!(cuuid));
                    Some(Value::Object(out))
                } else {
                    None
                }
            })
        } else {
            None
        };
        let Value::Object(mut row_map) = row else {
            return None;
        };
        if let Some(ctrl) = ctrl_cmd {
            row_map.insert("nativeControlCommand".to_owned(), ctrl);
        }
        if let Some(pc) = ctrl_output {
            row_map.insert("nativeControlOutput".to_owned(), pc);
        }
        if let Some(setting) = setting_cmd {
            row_map.insert("nativeSettingCommand".to_owned(), setting);
        }
        if let Some(ps) = setting_output {
            row_map.insert("nativeSettingOutput".to_owned(), ps);
        }
        Some(Value::Object(row_map))
    }

    /// 裁剪单条 JSONL 行为下发/缓存所需的精简结构，并关联工具结果、子代理结果及回复归属。
    fn build_slim_row(
        &self,
        row: &Value,
        kind: Option<&str>,
        owner: Option<&str>,
        notification: Option<Value>,
        task_notification: Option<Value>,
    ) -> Value {
        let mut slim = Map::new();
        for k in [
            "type",
            "uuid",
            "parentUuid",
            "interruptedMessageId",
            "nativeToolInterruption",
            "nativeSdkInterruption",
            "toolDenialKind",
            "sourceToolAssistantUUID",
            "timestamp",
            "message",
            "subtype",
            "isMeta",
            "isCompactSummary",
            "isVisibleInTranscriptOnly",
            "isApiErrorMessage",
            "error",
            "error_status",
            "errorStatus",
            "statusCode",
            "attempt",
            "max_retries",
            "maxRetries",
            "retry_delay_ms",
            "retryDelayMs",
            "isUnmetered",
            "apiBlockIndex",
            "durationMs",
            "requestStartedAtMs",
            "requestedModel",
            "effort",
            "filename",
            "remote_upload",
            "nativeSettingCommand",
            "nativeSettingOutput",
            "nativeControlCommand",
            "nativeControlOutput",
            "attachment",
            "compactMetadata",
            "nativeEditable",
            "nativeOffset",
            "nativeSkillCommand",
            "promptId",
            "turnCompanion",
            "nativeLocalCommand",
            "nativeLocalOutput",
            "nativeSystemNotice",
        ] {
            if let Some(v) = row.get(k) {
                slim.insert(k.to_owned(), v.clone());
            }
        }
        if let Some(notif) = notification {
            slim.insert("nativeAgentNotification".to_owned(), notif);
        }
        if let Some(tn) = task_notification {
            slim.insert("nativeTaskNotification".to_owned(), tn);
        }
        if let Some(res) = row.get("toolUseResult").and_then(Value::as_object)
            && res
                .get("agentId")
                .or_else(|| res.get("resumedAgentId"))
                .and_then(Value::as_str)
                .is_some_and(is_valid_agent_id)
        {
            let mut agent_res = Map::new();
            for k in [
                "agentId",
                "status",
                "resolvedModel",
                "totalDurationMs",
                "totalTokens",
                "totalToolUseCount",
            ] {
                if let Some(v) = res.get(k) {
                    agent_res.insert(k.to_owned(), v.clone());
                }
            }
            if let Some(resumed_id) = res
                .get("resumedAgentId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                agent_res.insert("agentId".to_owned(), json!(resumed_id));
                agent_res.insert("status".to_owned(), json!("async_launched"));
                agent_res.insert("resumed".to_owned(), Value::Bool(true));
            }
            slim.insert("nativeAgentResult".to_owned(), Value::Object(agent_res));
        }
        if let Some(tr) = native_tool_result(row, Some(&self.root)) {
            slim.insert("nativeToolResult".to_owned(), tr);
        }
        if let Some(msg) = row.get("message").and_then(Value::as_object) {
            let mut m = Map::new();
            for k in ["role", "id", "model", "content", "usage", "stop_reason"] {
                if let Some(v) = msg.get(k) {
                    if k == "content" {
                        m.insert(k.to_owned(), sanitize_message_content(v));
                    } else {
                        m.insert(k.to_owned(), v.clone());
                    }
                }
            }
            if kind == Some("assistant")
                && row.get("isApiErrorMessage") != Some(&Value::Bool(true))
                && let Some(own) = owner
                && matches!(
                    m.get("stop_reason").and_then(Value::as_str),
                    Some("end_turn" | "stop_sequence")
                )
            {
                slim.insert("nativeReplyTo".to_owned(), Value::String(own.to_owned()));
            }
            slim.insert("message".to_owned(), Value::Object(m));
        }
        if row.get("timestamp").is_some_and(|v| !v.is_null()) {
            slim.insert(
                "timestampMs".to_owned(),
                json!(native_time(row.get("timestamp"))),
            );
        }
        Value::Object(slim)
    }

    /// 消费单条已解析的 JSONL 对象行：观测上下文与控制记录、归一化附件并追加入 `all_messages`。
    fn ingest_jsonl_row(&mut self, row: Value, position: u64, uploads_prefix: &str) {
        self.history.observe(&row);
        if self.session_cwd.is_empty()
            && row.get("isSidechain") != Some(&Value::Bool(true))
            && let Some(cwd) = row.get("cwd").and_then(Value::as_str)
            && is_valid_local_cwd(cwd)
        {
            self.session_cwd = cwd.to_owned();
        }
        if row.get("isSidechain") != Some(&Value::Bool(true)) {
            self.observe_native_context(&row);
        }
        let Some(uuid) = row
            .get("uuid")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        else {
            return;
        };
        if row.get("isSidechain") == Some(&Value::Bool(true)) {
            return;
        }
        if matches!(
            row.get("type").and_then(Value::as_str),
            Some("user" | "assistant")
        ) && !row.get("message").is_some_and(Value::is_object)
        {
            return;
        }
        if self.seen.contains(&uuid) {
            return;
        }
        let parent_uuid = row
            .get("parentUuid")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let owner = self.track_row_link_and_owner(&uuid, parent_uuid.as_deref(), &row);
        let request_started = self.request_clock.observe(&row);

        self.observe_control_record(&row);
        if row.get("type").and_then(Value::as_str) == Some("user")
            && let Some(pm) = row.get("permissionMode").and_then(Value::as_str)
            && PERMISSION_MODES.contains(&pm)
        {
            self.actual_settings
                .insert("permissionMode".to_owned(), Value::String(pm.to_owned()));
        }
        let text_content = if row.get("type").and_then(Value::as_str) == Some("system") {
            row.get("content")
                .and_then(Value::as_str)
                .map(str::to_owned)
        } else {
            row.get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        let (local_command, local_output) = if let Some(ref c_str) = text_content
            && (c_str.contains("<command-name>") || c_str.contains("<local-command-"))
        {
            let recent_start = self.all_messages.len().saturating_sub(8);
            let parent = self.all_messages[recent_start..]
                .iter()
                .rev()
                .find(|m| m.get("uuid").and_then(Value::as_str) == parent_uuid.as_deref());
            (
                native_local_command(&row, parent),
                native_local_output(&row, parent),
            )
        } else {
            (None, None)
        };
        let system_notice = native_system_notice(&row);
        if row.get("type").and_then(Value::as_str) == Some("system")
            && row.get("subtype").and_then(Value::as_str) == Some("scheduled_task_fire")
        {
            let content_s = row
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            self.scheduled_fires
                .insert(uuid.clone(), truncate_chars(content_s, 200));
        }
        let notification = native_agent_notification(&row);
        let task_notification =
            native_task_notification(&row).or_else(|| self.scheduled_prompt(&row));
        let tool_interruption =
            native_tool_interruption(&row, &self.all_messages, Some(&self.row_links));
        let sdk_interruption =
            native_sdk_interruption(&row, &self.all_messages, Some(&self.row_links));
        // 批量操作 `serde_json::Map<String, Value>` 再重新包装为 `Value::Object`，消除重复 `as_object_mut().unwrap()`。
        let Value::Object(mut row_map) = row else {
            return;
        };
        if let Some(lc) = local_command {
            row_map.insert("nativeLocalCommand".to_owned(), lc);
        }
        if let Some(lo) = local_output {
            row_map.insert("nativeLocalOutput".to_owned(), lo);
        }
        if let Some(notice) = system_notice {
            row_map.insert("nativeSystemNotice".to_owned(), notice);
        }
        if let Some(ref notif) = notification {
            row_map.insert("nativeAgentNotification".to_owned(), notif.clone());
        }
        if let Some(ref tn) = task_notification {
            row_map.insert("nativeTaskNotification".to_owned(), tn.clone());
        }
        if let Some(inter) = tool_interruption {
            row_map.insert("nativeToolInterruption".to_owned(), inter);
        }
        if let Some(sdk_inter) = sdk_interruption {
            row_map.insert("nativeSdkInterruption".to_owned(), sdk_inter);
        }
        let mut row = Value::Object(row_map);
        let native_editable =
            row.get("type").and_then(Value::as_str) == Some("user") && real_user(&row);
        if row.get("type").and_then(Value::as_str) == Some("attachment") {
            let Some(normalized) = Self::normalize_attachment_row(row, &uuid, uploads_prefix)
            else {
                return;
            };
            row = normalized;
        }

        let kind = row.get("type").and_then(Value::as_str).map(str::to_owned);
        if !matches!(
            kind.as_deref(),
            Some("user" | "assistant" | "system" | "attachment")
        ) {
            return;
        }
        if kind.as_deref() == Some("system")
            && !matches!(
                row.get("subtype").and_then(Value::as_str),
                Some("turn_duration" | "compact_boundary" | "api_retry")
            )
            && row.get("nativeLocalCommand").is_none()
            && row.get("nativeLocalOutput").is_none()
            && row.get("nativeSystemNotice").is_none()
        {
            return;
        }

        let Some(row) =
            self.attach_control_and_setting_tags(row, kind.as_deref(), parent_uuid.as_deref())
        else {
            return;
        };

        self.observe_setting_record(&row);
        let skill_cmd = native_skill_command(&row);
        if kind.as_deref() == Some("user") && (native_turn_start(&row) || notification.is_some()) {
            self.reply_owners.insert(uuid.clone(), uuid.clone());
        }
        self.seen.insert(uuid.clone());
        let Value::Object(mut row_map) = row else {
            return;
        };
        if let Some(skill) = skill_cmd {
            row_map.insert("nativeSkillCommand".to_owned(), skill);
        }
        let is_ctrl_cmd = row_map.contains_key("nativeControlCommand");
        row_map.insert(
            "nativeEditable".to_owned(),
            Value::Bool(native_editable && !is_ctrl_cmd),
        );
        row_map.insert("nativeOffset".to_owned(), json!(position));
        if let Some(at) = request_started {
            row_map.insert("requestStartedAtMs".to_owned(), json!(at));
        }
        let row = Value::Object(row_map);
        // 在 slim 裁剪丢弃顶层 content/entrypoint 前预计算完整命令输入键（覆盖新格式 system/local_command 与超长参数）。
        if let Some(cmd_key) = native_command_input_key(&row)
            && !cmd_key.is_empty()
        {
            self.command_input_keys.insert(uuid.clone(), cmd_key);
        }

        let slim = self.build_slim_row(
            &row,
            kind.as_deref(),
            owner.as_deref(),
            notification,
            task_notification,
        );
        self.all_messages.push(slim);
    }

    /// 从全量历史中收集已被回退/裁剪分支的助手用量记录，供累计统计使用。
    fn rebuild_retired_usage(&mut self) {
        let active: HashSet<&str> = self
            .messages
            .iter()
            .filter_map(|r| r.get("uuid").and_then(Value::as_str))
            .collect();
        self.retired_usage = self
            .all_messages
            .iter()
            .filter(|row| {
                row.get("uuid")
                    .and_then(Value::as_str)
                    .is_some_and(|u| !active.contains(u))
                    && row.get("type").and_then(Value::as_str) == Some("assistant")
                    && row
                        .get("message")
                        .and_then(|m| m.get("usage"))
                        .is_some_and(|u| !u.is_null())
            })
            .map(|row| {
                let mut m = Map::new();
                if let Some(msg) = row.get("message").and_then(Value::as_object) {
                    for k in ["id", "model", "usage"] {
                        if let Some(v) = msg.get(k) {
                            m.insert(k.to_owned(), v.clone());
                        }
                    }
                }
                json!({
                    "type": "assistant",
                    "uuid": row.get("uuid").cloned().unwrap_or(Value::Null),
                    "timestampMs": row.get("timestampMs").cloned().unwrap_or(Value::Null),
                    "isApiErrorMessage": row.get("isApiErrorMessage").cloned().unwrap_or(Value::Null),
                    "message": Value::Object(m),
                })
            })
            .collect();
    }

    /// 同步按正文与原生命令键核销待确认意图，并恢复网页上传图片元数据。
    fn reconcile_pending_intents_and_web_images(&mut self) {
        let mut messages = std::mem::take(&mut self.messages);
        for (index, row) in messages.iter_mut().enumerate() {
            if !real_user(row) {
                // SDK 内置斜杠命令（/compact、/status、/clear、/context、/model、/effort 等）落盘后不归类为 real_user，
                // 需按原生命令行键值核销对应的 pending 意图并登记 clientUserMessageId，避免永久残留；
                // 优先查 slim 裁剪前预存的完整命令键（覆盖 system/local_command 与超长参数），未命中再兜底解析。
                // 同步核对：crates/elves-harness/src/claude_shared.py（NativeSession.read_messages）。
                if let Some(uuid) = row.get("uuid").and_then(Value::as_str).map(str::to_owned)
                    && !self.clients.contains_key(&uuid)
                    && let Some(cmd_key) = self
                        .command_input_keys
                        .get(&uuid)
                        .cloned()
                        .or_else(|| native_command_input_key(row))
                {
                    let matched_pos = self.pending.iter().position(|p| {
                        let Some(nt) = LocalIntentRef::new(p).native_text() else {
                            return false;
                        };
                        after_delivery_intent(row, index, p) && skill_input_key(nt) == cmd_key
                    });
                    if let Some(pos) = matched_pos {
                        let intent = self.pending.remove(pos);
                        if let Some(cid) = intent.get("clientUserMessageId").and_then(Value::as_str)
                        {
                            self.clients.insert(uuid, cid.to_owned());
                        }
                    }
                }
                continue;
            }
            let Some(uuid) = row.get("uuid").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            if self.clients.contains_key(&uuid) {
                if row.get("web_images").is_none() {
                    self.retain_web_images(row, None);
                }
                continue;
            }
            let text = match row.get("message").and_then(|m| m.get("content")) {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(arr)) => join_content_text_parts(arr, "\n"),
                _ => String::new(),
            };
            let skill_accepted = row
                .get("nativeSkillCommand")
                .and_then(|s| s.get("accepted"))
                == Some(&Value::Bool(true));
            // 阶段 0.6 返工（T8）：没有 `_nativeText` 的待生效引导意图只按 `_nativeUuid` 配对，不参加按文字配对（绝不当成空文字错配）。
            let matched_pos = self.pending.iter().position(|p| {
                let Some(nt) = LocalIntentRef::new(p).native_text() else {
                    return false;
                };
                if !after_delivery_intent(row, index, p) {
                    return false;
                }
                text == nt || (skill_accepted && text == skill_input_key(nt))
            });
            if let Some(pos) = matched_pos {
                let intent = self.pending.remove(pos);
                if let Some(cid) = intent.get("clientUserMessageId").and_then(Value::as_str) {
                    self.clients.insert(uuid, cid.to_owned());
                }
                self.retain_web_images(row, Some(&intent));
            } else if row.get("web_images").is_none() {
                self.retain_web_images(row, None);
            }
        }
        self.messages = messages;
    }

    pub(super) fn preview_context(&mut self) -> Option<PreviewContext> {
        let key = (
            self.native_id.clone(),
            self.log_identity,
            self.log_mtime,
            self.log_offset,
            self.messages.len(),
        );
        if let Some((ref cached_key, ref cached_basis)) = self.preview_context_cache
            && *cached_key == key
        {
            return cached_basis.as_ref().map(|basis| PreviewContext {
                basis: basis.clone(),
            });
        }
        let mut start = self.messages.iter().rposition(native_turn_start);
        if let Some(idx) = start
            && !real_user(&self.messages[idx])
        {
            start = None;
        }
        let basis = start.and_then(|idx| {
            let user = &self.messages[idx];
            let user_uuid = user.get("uuid").and_then(Value::as_str)?;
            let mut records: Vec<Value> = Vec::new();
            for row in &self.messages[idx + 1..] {
                if row.get("type").and_then(Value::as_str) != Some("assistant") {
                    continue;
                }
                let Some(message) = row.get("message").and_then(Value::as_object) else {
                    continue;
                };
                let Some(content) = message.get("content").and_then(Value::as_array) else {
                    continue;
                };
                let texts = content_text_parts(content, true);
                if message.get("model").and_then(Value::as_str) == Some("<synthetic>")
                    && row.get("isApiErrorMessage") == Some(&Value::Bool(false))
                    && content.len() == 1
                    && texts.len() == 1
                    && texts[0].trim() == "No response requested."
                {
                    continue;
                }
                if !texts.is_empty() {
                    records.push(json!([
                        row.get("uuid").cloned().unwrap_or(Value::Null),
                        message.get("id").cloned().unwrap_or(Value::Null),
                        row.get("apiBlockIndex").cloned().unwrap_or(Value::Null),
                        texts,
                    ]));
                }
            }
            let payload = serde_json::to_vec(&json!([user_uuid, records])).ok()?;
            let digest = Sha256::digest(&payload);
            let mut hex = String::with_capacity(64);
            for b in digest {
                use std::fmt::Write as _;
                let _ = write!(&mut hex, "{b:02x}");
            }
            // 保留无副作用引用校验函数编译覆盖，与上游逻辑保持一致。
            let _ = preview_prompt_key(
                user.get("message")
                    .and_then(|m| m.get("content"))
                    .unwrap_or(&Value::Null),
            );
            let _ = preview_text_key("");
            let _ = native_pending_tool_uses(&self.messages[idx + 1..]);
            Some(hex)
        });
        self.preview_context_cache = Some((key, basis.clone()));
        basis.map(|b| PreviewContext { basis: b })
    }
}

pub(super) enum RewindError {
    Native(NativeError),
    Unknown(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_claude_goal_notice_maps_all_three_native_states_and_rejects_unrelated_text() {
        let paused = parse_claude_goal_notice("Goal paused: waiting for user confirmation")
            .expect("应识别 Goal paused");
        assert_eq!(paused, ClaudeGoalNotice::Paused);
        assert_eq!(paused.next_goal_status(), Some("blocked"));

        let active = parse_claude_goal_notice("Goal still active (iteration 3)")
            .expect("应识别 Goal still active");
        assert_eq!(active, ClaudeGoalNotice::StillActive);
        assert_eq!(active.next_goal_status(), Some("active"));

        let cleared = parse_claude_goal_notice(
            "Goal cleared after an unrecoverable error: permission denied",
        )
        .expect("应识别 Goal cleared after an unrecoverable error");
        assert_eq!(cleared, ClaudeGoalNotice::ClearedAfterError);
        assert_eq!(cleared.next_goal_status(), None);

        assert_eq!(parse_claude_goal_notice("Goal completed"), None);
        assert_eq!(parse_claude_goal_notice("Normal system notice"), None);
        assert_eq!(parse_claude_goal_notice(""), None);
    }

    #[test]
    fn replies_after_an_automatic_compaction_still_belong_to_the_running_input() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = NativeSession::with_root("unused", "s", dir.path().to_path_buf());
        let message = |kind: &str, uuid: &str, parent: &str| {
            json!({"type":kind,"uuid":uuid,"parentUuid":parent,"message":{"id":uuid,"model":"real",
                "stop_reason":"end_turn","content":[{"type":"text","text":uuid}]}})
        };
        let compaction = |trigger: &str, previous: &str| {
            let mut summary = message("user", &format!("{trigger}-summary"), trigger);
            summary["isCompactSummary"] = json!(true);
            [
                json!({"type":"system","subtype":"compact_boundary","uuid":trigger,"parentUuid":null,
                    "logicalParentUuid":previous,"compactMetadata":{"trigger":trigger}}),
                summary,
            ]
        };
        let rows = [
            vec![message("user", "u", "")],
            compaction("auto", "u").into(),
            vec![message("assistant", "a", "auto-summary")],
            // 手动压缩之后没有新输入，这时的回复不能算到之前的输入上。
            compaction("manual", "a").into(),
            vec![message("assistant", "b", "manual-summary")],
        ];
        for row in rows.into_iter().flatten() {
            session.ingest_jsonl_row(row, 0, "");
        }
        let owner = |uuid: &str| {
            let row = session.all_messages.iter().find(|m| m["uuid"] == uuid);
            row.unwrap()["nativeReplyTo"].as_str()
        };
        assert_eq!(owner("a"), Some("u"));
        assert_eq!(owner("b"), None);
    }

    #[test]
    fn request_clock_tracks_prompt_hooks_retries_interleaved_tools_and_fallback_uuid() {
        let mut clock = RequestClock::default();
        // 1) 首轮加载附件不污染起点，prompt_snapshot 与 hook_* 推进起点。
        assert_eq!(
            clock.observe(&json!({"type":"user","uuid":"u1","timestamp":10_000})),
            None
        );
        assert_eq!(
            clock.observe(&json!({"type":"attachment","uuid":"a1","timestamp":12_000,"attachment":{"type":"environment"}})),
            None
        );
        assert_eq!(
            clock.observe(&json!({"type":"attachment","uuid":"a2","timestamp":11_000,"attachment":{"type":"prompt_snapshot"}})),
            None
        );
        assert_eq!(
            clock.observe(&json!({"type":"attachment","uuid":"a3","timestamp":11_500,"attachment":{"type":"hook_additional_context"}})),
            None
        );
        // 与回复同时写入的 deferred_tools_record 和早先入队的 queued_command 不应改写起点。
        assert_eq!(
            clock.observe(&json!({"type":"attachment","uuid":"a4","timestamp":14_000,"attachment":{"type":"deferred_tools_record"}})),
            None
        );
        assert_eq!(
            clock.observe(&json!({"type":"attachment","uuid":"a5","timestamp":9_000,"attachment":{"type":"queued_command"}})),
            None
        );
        // 2) 同一回复的多个内容块共用起点，块间穿插的 tool_result 只影响下一次请求。
        assert_eq!(
            clock.observe(&json!({"type":"assistant","uuid":"m1a","timestamp":13_000,"message":{"id":"msg_1"}})),
            Some(11_500)
        );
        assert_eq!(
            clock.observe(&json!({"type":"user","uuid":"tr1","timestamp":13_200})),
            None
        );
        assert_eq!(
            clock.observe(&json!({"type":"assistant","uuid":"m1b","timestamp":13_500,"message":{"id":"msg_1"}})),
            Some(11_500)
        );
        assert_eq!(
            clock.observe(
                &json!({"type":"assistant","uuid":"m2","timestamp":15_000,"message":{"id":"msg_2"}})
            ),
            Some(13_500)
        );
        // 3) api_error / api_retry 重试等待后，下一次请求从重试等待结束算起；缺时间戳的重试行被忽略。
        assert_eq!(
            clock.observe(
                &json!({"type":"system","subtype":"api_error","uuid":"e0","retryInMs":5_000})
            ),
            None
        );
        assert_eq!(
            clock.observe(&json!({"type":"system","subtype":"api_error","uuid":"e1","timestamp":16_000,"retryInMs":4_000})),
            None
        );
        assert_eq!(
            clock.observe(
                &json!({"type":"assistant","uuid":"m3","timestamp":22_000,"message":{"id":"msg_3"}})
            ),
            Some(20_000)
        );
        // 4) 合成/报错助手行推进 ready_at 且不返回起点；缺 message.id 的真实助手行回退 uuid。
        assert_eq!(
            clock.observe(&json!({"type":"assistant","uuid":"syn1","timestamp":23_000,"message":{"model":"<synthetic>"}})),
            None
        );
        assert_eq!(
            clock.observe(&json!({"type":"assistant","uuid":"noid1","timestamp":25_000,"message":{"model":"claude-opus-5-6"}})),
            Some(23_000)
        );
        assert_eq!(
            clock.observe(&json!({"type":"assistant","uuid":"noid2","timestamp":27_000,"message":{"model":"claude-opus-5-6"}})),
            Some(25_000)
        );
    }

    /// 阶段 0.6 返工（T8，防无 `_nativeText` 的待生效引导意图在终端消息会话中错配）：
    /// 没有 `_nativeText` 的待生效引导意图（由 `claude_queue.rs::native_intents()` 合成）
    /// 只按 `_nativeUuid` 配对，不得按空字符串错配到终端里发出的消息（含纯图片空文字消息）。
    #[test]
    fn t8_pending_steering_intent_without_native_text_matches_only_by_uuid() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("projects").join("-tmp");
        std::fs::create_dir_all(&proj).unwrap();
        let jsonl = proj.join("test-session-t8.jsonl");
        let rows = [
            json!({
                "type": "user",
                "uuid": "u-terminal-text",
                "parentUuid": Value::Null,
                "sessionId": "test-session-t8",
                "cwd": "/tmp",
                "timestamp": "2026-12-26T10:00:00.000Z",
                "message": {"role": "user", "content": "我在终端里直接发的"}
            }),
            json!({
                "type": "user",
                "uuid": "u-terminal-img",
                "parentUuid": "u-terminal-text",
                "sessionId": "test-session-t8",
                "cwd": "/tmp",
                "timestamp": "2026-12-26T10:00:05.000Z",
                "message": {"role": "user", "content": [
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AA=="}}
                ]}
            }),
            json!({
                "type": "user",
                "uuid": "u-elves",
                "parentUuid": "u-terminal-img",
                "sessionId": "test-session-t8",
                "cwd": "/tmp",
                "timestamp": "2026-12-26T10:01:00.000Z",
                "message": {"role": "user", "content": "在 Elves 里发的任务"}
            }),
        ];
        let content: String = rows
            .iter()
            .map(|r| format!("{}\n", serde_json::to_string(r).unwrap()))
            .collect();
        std::fs::write(&jsonl, &content).unwrap();

        let mut session =
            NativeSession::with_root("unused", "test-session-t8", dir.path().to_path_buf());
        session.clients.insert("u-elves".into(), "cid-1".into());
        // 与 claude_queue.rs::native_intents() 合成的待生效引导意图一致：只有 _nativeUuid，没有 _nativeText。
        session.pending.push(json!({
            "id": "steer-1",
            "clientUserMessageId": "steer-1",
            "text": "引导内容",
            "content": [{"type": "text", "text": "引导内容"}],
            "deliveryConfirmed": true,
            "_nativeUuid": "native-steer-1"
        }));

        session.read_messages();
        assert!(
            !session.clients.contains_key("u-terminal-text")
                && !session.clients.contains_key("u-terminal-img"),
            "T8：没有 _nativeText 的待生效引导意图不得按空文字错配到终端消息：{:?}",
            session.clients
        );
        assert_eq!(
            session.pending.len(),
            1,
            "原生记录尚未出现 native-steer-1 时，待生效引导意图应保持在 pending"
        );

        // 随后原生记录写入匹配 _nativeUuid 的 queued_command 附件行 -> 精确按 _nativeUuid 绑定。
        let absorbed = json!({
            "type": "attachment",
            "uuid": "att-steer-1",
            "parentUuid": "u-elves",
            "sessionId": "test-session-t8",
            "cwd": "/tmp",
            "timestamp": "2026-12-26T10:01:10.000Z",
            "attachment": {
                "type": "queued_command",
                "commandMode": "prompt",
                "hostsOwnTurn": true,
                "source_uuid": "native-steer-1",
                "prompt": "引导内容"
            }
        });
        let updated = format!("{content}{}\n", serde_json::to_string(&absorbed).unwrap());
        std::fs::write(&jsonl, updated).unwrap();
        session.read_messages();
        assert_eq!(
            session.clients.get("att-steer-1").map(String::as_str),
            Some("steer-1"),
            "T8：应按 _nativeUuid 精确绑定到 steer-1"
        );
        assert!(session.pending.is_empty());
    }
}
