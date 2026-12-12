//! 本机 Windows Claude SDK 历史读取器（1:1 对应 `claude_shared.py::SdkReader`）。
//!
//! 通过 `tokio::io::duplex` 与 `claude_sdk::peer` 对话，使用完全相同的 NDJSON 控制帧协议，
//! 无需启动外部 Python 进程，同时不阻塞 Tokio 异步调度线程。

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::mpsc as std_mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use elves_protocol_types::{LocalIntentMut, LocalIntentRef};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc as tokio_mpsc;

use super::super::sdk::Io;
use super::history::{
    canonical_json_string, is_valid_client_id, native_history_updated_at, native_status_projection,
};
use super::holders::{HOLDER_RELEASE_WAIT, wait_for_external_holders, wait_for_no_holders};
use super::session::{NativeSession, RewindError};
use super::{NativeError, is_valid_local_cwd};

const SNAPSHOT_FREE_COST: Duration = Duration::from_millis(20);
const SNAPSHOT_COST_FACTOR: u32 = 8;
const SNAPSHOT_MAX_INTERVAL: Duration = Duration::from_secs(5);
const POLL_TICK: Duration = Duration::from_millis(250);

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub(super) struct LocalSdkReader {
    pub session: NativeSession,
    pub compaction_ended_at: Option<Instant>,
    pub next_snapshot_at: Option<Instant>,
    emit_tx: Option<tokio_mpsc::UnboundedSender<Vec<u8>>>,
}

impl LocalSdkReader {
    pub(super) fn new(
        cli: impl Into<String>,
        native_id: impl Into<String>,
        root: Option<PathBuf>,
        emit_tx: Option<tokio_mpsc::UnboundedSender<Vec<u8>>>,
    ) -> Self {
        let session = match root {
            Some(r) => NativeSession::with_root(cli, native_id, r),
            None => NativeSession::new(cli, native_id),
        };
        Self {
            session,
            compaction_ended_at: None,
            next_snapshot_at: None,
            emit_tx,
        }
    }

    fn emit(&self, value: &Value) {
        if let Some(ref tx) = self.emit_tx
            && let Ok(mut bytes) = serde_json::to_vec(value)
        {
            bytes.push(b'\n');
            let _ = tx.send(bytes);
        }
    }

    pub(super) fn read_messages(&mut self) {
        self.session.read_messages();
        let has_waiting = self
            .session
            .pending
            .iter()
            .any(|intent| LocalIntentRef::new(intent).native_uuid().is_some());
        if !has_waiting {
            return;
        }
        // 建立 uuid -> index 以及 absorbed queued_command 的 source_uuid -> index 映射。
        let mut by_uuid: HashMap<String, usize> = HashMap::new();
        for (idx, row) in self.session.all_messages.iter().enumerate() {
            if let Some(u) = row.get("uuid").and_then(Value::as_str) {
                by_uuid.insert(u.to_owned(), idx);
            }
        }
        for (idx, row) in self.session.all_messages.iter().enumerate() {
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

        let mut remaining_pending = Vec::with_capacity(self.session.pending.len());
        let mut matched_updates: Vec<(String, Value)> = Vec::new();
        for intent in self.session.pending.drain(..) {
            let matched_uuid = LocalIntentRef::new(&intent)
                .native_uuid()
                .and_then(|nu| by_uuid.get(nu).copied())
                .and_then(|idx| {
                    self.session.all_messages[idx]
                        .get("uuid")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                });
            if let Some(row_uuid) = matched_uuid {
                if let Some(cid) = intent.get("clientUserMessageId").and_then(Value::as_str) {
                    self.session
                        .clients
                        .insert(row_uuid.clone(), cid.to_owned());
                }
                matched_updates.push((row_uuid, intent));
            } else {
                remaining_pending.push(intent);
            }
        }
        self.session.pending = remaining_pending;

        if !matched_updates.is_empty() {
            let mut msgs = std::mem::take(&mut self.session.messages);
            for (row_uuid, intent) in matched_updates {
                if let Some(row) = msgs
                    .iter_mut()
                    .find(|r| r.get("uuid").and_then(Value::as_str) == Some(row_uuid.as_str()))
                {
                    self.session.retain_web_images(row, Some(&intent));
                } else if let Some(mut cloned) = self
                    .session
                    .all_messages
                    .iter()
                    .find(|r| r.get("uuid").and_then(Value::as_str) == Some(row_uuid.as_str()))
                    .cloned()
                {
                    self.session.retain_web_images(&mut cloned, Some(&intent));
                }
            }
            self.session.messages = msgs;
            // 本分支已完成 clients 写入与 retain_web_images 补齐，同步刷新 last_clients_count 避免下次轮询冗余重选。
            self.session.last_clients_count = self.session.clients.len();
        }
    }

    fn expire_compaction(&mut self) {
        let Some(ended_at) = self.compaction_ended_at else {
            return;
        };
        if self.session.compaction_screen_active {
            return;
        }
        let is_in_progress = self
            .session
            .compaction_events
            .get(&self.session.compaction_event_id)
            .is_some_and(|ev| ev.get("status").and_then(Value::as_str) == Some("inProgress"));
        if !is_in_progress {
            self.compaction_ended_at = None;
            return;
        }
        if ended_at.elapsed() < Duration::from_secs(5) {
            return;
        }
        self.compaction_ended_at = None;
        if let Some(ev) = self
            .session
            .compaction_events
            .get_mut(&self.session.compaction_event_id)
        {
            ev.insert("status".to_owned(), json!("unknown"));
        }
        self.session
            .compaction
            .insert("state".to_owned(), json!("unknown"));
        for cmd in &mut self.session.native_commands {
            if let Some(obj) = cmd.as_object_mut()
                && obj.get("name").and_then(Value::as_str) == Some("compact")
                && obj.get("state").and_then(Value::as_str) == Some("running")
            {
                obj.insert("state".to_owned(), json!("unknown"));
            }
        }
    }

    pub(super) fn poll(&mut self, force: bool, skip_unchanged: bool) {
        if !self.session.initialized || self.session.native_id.is_empty() {
            return;
        }
        self.read_messages();
        self.expire_compaction();
        let mut status = native_status_projection(&json!({}), Some(&self.session.messages));
        if self.session.compaction.get("state").and_then(Value::as_str) == Some("running")
            && let Some(obj) = status.as_object_mut()
        {
            obj.insert("tempo".to_owned(), json!("active"));
            obj.insert("state".to_owned(), json!("compacting"));
        }
        if let Some(obj) = status.as_object_mut() {
            obj.insert("sessionAlive".to_owned(), Value::Bool(false));
        }
        let context = self.session.context_configuration();
        let preview = self.session.preview_context();
        let updated_at = if self.session.all_messages.is_empty() {
            native_history_updated_at(&self.session.messages)
        } else {
            native_history_updated_at(&self.session.all_messages)
        };
        let control_proj = self.session.control_projection();
        let sig = format!(
            "{:?}|{:?}|{}|{}|{}|{}|{}|{}",
            self.session.log_identity,
            self.session.log_mtime,
            self.session.log_offset,
            canonical_json_string(&status),
            canonical_json_string(&Value::Array(self.session.pending.clone())),
            canonical_json_string(&context),
            updated_at,
            canonical_json_string(&control_proj),
        );
        if skip_unchanged && self.session.signature.as_deref() == Some(sig.as_str()) {
            return;
        }
        if force || self.session.signature.as_deref() != Some(sig.as_str()) {
            if !force
                && self
                    .next_snapshot_at
                    .is_some_and(|next| Instant::now() < next)
            {
                return;
            }
            self.session.signature = Some(sig);
            let started = Instant::now();
            let clients_json: Map<String, Value> = self
                .session
                .clients
                .iter()
                .map(|(k, v)| (k.clone(), Value::String(v.clone())))
                .collect();
            let snapshot = json!({
                "type": "shared_snapshot",
                "native_id": self.session.native_id,
                "job_id": "",
                "native_status": status,
                "messages": self.session.messages,
                "compaction_anchor": self.session.compaction_anchor(None),
                "history_head": self.session.history.current_head(),
                "retired_usage": self.session.retired_usage,
                "clients": Value::Object(clients_json),
                "pending": self.session.pending,
                "requests": {},
                "preview_basis": preview.map(|p| Value::String(p.basis)).unwrap_or(Value::Null),
                "updated_at": if updated_at > 0 { json!(updated_at) } else { Value::Null },
                "context_configuration": context,
                "native_control": control_proj,
            });
            self.emit(&snapshot);
            let cost = started.elapsed();
            self.next_snapshot_at = if cost < SNAPSHOT_FREE_COST {
                None
            } else {
                let wait = (cost * SNAPSHOT_COST_FACTOR).min(SNAPSHOT_MAX_INTERVAL);
                Some(Instant::now() + wait)
            };
        }
    }

    fn sdk_prepare(&mut self, request: &Value) -> Result<Value, ReaderError> {
        let client_id = request
            .get("client_id")
            .and_then(Value::as_str)
            .ok_or_else(|| ReaderError::native("EINVAL", "Claude 消息格式无效"))?;
        let content = request
            .get("content")
            .and_then(Value::as_array)
            .ok_or_else(|| ReaderError::native("EINVAL", "Claude 消息格式无效"))?;
        let native_uuid = request
            .get("uuid")
            .and_then(Value::as_str)
            .ok_or_else(|| ReaderError::native("EINVAL", "Claude 消息格式无效"))?;
        let parsed = uuid::Uuid::parse_str(native_uuid)
            .map_err(|_| ReaderError::native("EINVAL", "Claude 消息格式无效"))?;
        if parsed.to_string() != native_uuid {
            return Err(ReaderError::native("EINVAL", "Claude 消息格式无效"));
        }
        let has_image = content
            .iter()
            .any(|p| p.get("type").and_then(Value::as_str) == Some("image"));
        if has_image && !is_valid_client_id(client_id) {
            return Err(ReaderError::native(
                "EINVAL",
                "Claude 消息标识无效，图片未保存",
            ));
        }
        self.read_messages();
        let text = self
            .session
            .prepare_text(content, client_id)
            .map_err(ReaderError::Native)?;
        let plain_text = content
            .iter()
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        let mut intent = json!({
            "id": client_id,
            "clientUserMessageId": client_id,
            "text": plain_text,
            "content": content,
            "deliveryConfirmed": false,
        });
        {
            let mut intent_mut = LocalIntentMut::new(&mut intent);
            intent_mut.set_after(self.session.messages.len());
            intent_mut.set_after_offset(self.session.log_offset);
            intent_mut.set_native_text(text.as_str());
            intent_mut.set_native_uuid(json!(native_uuid));
        }
        self.session.pending.push(intent.clone());
        self.emit(&json!({
            "type": "shared_delivery_intent",
            "intent": intent,
        }));
        Ok(json!({"text": text}))
    }

    fn sdk_delivered(&mut self, request: &Value) -> Result<Value, ReaderError> {
        let target_uuid = request.get("uuid").and_then(Value::as_str);
        for intent in &mut self.session.pending {
            if LocalIntentRef::new(intent).native_uuid() == target_uuid
                && let Some(obj) = intent.as_object_mut()
            {
                obj.insert("deliveryConfirmed".to_owned(), Value::Bool(true));
            }
        }
        self.poll(true, false);
        Ok(json!({}))
    }

    fn sdk_abandon(&mut self, request: &Value) -> Result<Value, ReaderError> {
        let target_uuid = request.get("uuid").and_then(Value::as_str);
        self.session
            .pending
            .retain(|intent| LocalIntentRef::new(intent).native_uuid() != target_uuid);
        self.poll(true, false);
        Ok(json!({}))
    }

    fn sdk_command(&mut self, request: &Value) -> Result<Value, ReaderError> {
        let name = request.get("name").and_then(Value::as_str).unwrap_or("");
        let argument = request
            .get("argument")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        if !matches!(name, "goal" | "compact")
            || self
                .session
                .native_capabilities
                .get(name)
                .and_then(Value::as_bool)
                != Some(true)
        {
            return Err(ReaderError::native(
                "EUNSUPPORTED",
                "当前 Claude CLI 未提供此原生命令",
            ));
        }
        if name == "goal" {
            let utf16_len: usize = argument.encode_utf16().count();
            if argument.is_empty() || utf16_len > 4000 {
                return Err(ReaderError::native(
                    "EINVAL",
                    "Claude 目标需要 1–4000 个字符",
                ));
            }
        }
        if name == "compact" && self.session.native_id.is_empty() {
            return Err(ReaderError::native(
                "EINVAL",
                "请先创建会话并产生对话，再压缩上下文",
            ));
        }
        self.read_messages();
        if let Some(expected) = request.get("expectedGoal").filter(|v| !v.is_null()) {
            let matches_goal = self.session.goal.as_ref().is_some_and(|g| {
                ["nativeId", "objective", "status"]
                    .iter()
                    .all(|k| g.get(*k) == expected.get(*k))
            });
            if !matches_goal {
                return Err(ReaderError::native(
                    "EBUSY",
                    "原生目标已变化，请重新读取后操作",
                ));
            }
        }
        if self.session.native_commands.iter().any(|c| {
            c.get("name").and_then(Value::as_str) == Some(name)
                && matches!(
                    c.get("state").and_then(Value::as_str),
                    Some("pending" | "running" | "stopping" | "unknown")
                )
        }) {
            return Err(ReaderError::native(
                "EBUSY",
                "上一条同类原生命令尚未确认，请先核对状态",
            ));
        }
        let cmd_id = request
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let baseline = if name == "goal" {
            json!(self.session.goal_revision)
        } else {
            self.session
                .compaction
                .get("itemId")
                .cloned()
                .unwrap_or(Value::Null)
        };
        let mut command = json!({
            "id": cmd_id,
            "name": name,
            "argument": argument,
            "state": "pending",
            "issuedAt": now_unix_ms(),
            "baseline": baseline,
            "beforeOutput": "",
        });
        if name == "compact" {
            if let Some(obj) = command.as_object_mut() {
                obj.insert(
                    "compactionModel".to_owned(),
                    request
                        .get("compactionModel")
                        .cloned()
                        .unwrap_or(Value::Null),
                );
                obj.insert(
                    "compactionModelSource".to_owned(),
                    request
                        .get("compactionModelSource")
                        .cloned()
                        .unwrap_or(Value::Null),
                );
            }
            self.session.compaction_event_id.clear();
            self.session.compaction.clear();
            self.session
                .compaction
                .insert("state".to_owned(), json!("pending"));
            self.session
                .compaction
                .insert("itemId".to_owned(), json!(cmd_id));
        }
        self.session
            .native_commands
            .retain(|c| c.get("name").and_then(Value::as_str) != Some(name));
        self.session.native_commands.push(command.clone());
        let proj = self.session.control_projection();
        self.emit(&json!({
            "type": "shared_native_command_intent",
            "native_control": proj,
        }));
        Ok(json!({
            "nativeCommand": {
                "id": command["id"],
                "name": command["name"],
                "state": command["state"],
            },
            "nativeControl": proj,
        }))
    }

    fn sdk_command_result(&mut self, request: &Value) -> Result<Value, ReaderError> {
        let req_id = request.get("id").and_then(Value::as_str);
        let state = request.get("state").and_then(Value::as_str);
        let mut compact_id = None;
        for cmd in &mut self.session.native_commands {
            let Some(obj) = cmd.as_object_mut() else {
                continue;
            };
            if obj.get("id").and_then(Value::as_str) != req_id {
                continue;
            }
            if state == Some("failed") {
                obj.insert("state".to_owned(), json!("failed"));
                if obj.get("name").and_then(Value::as_str) == Some("compact") {
                    compact_id = obj.get("id").cloned();
                }
            } else if state == Some("unknown") {
                obj.insert("state".to_owned(), json!("unknown"));
                if obj.get("name").and_then(Value::as_str) == Some("compact") {
                    compact_id = Some(Value::Null);
                }
            }
            break;
        }
        if let Some(cid) = compact_id {
            if state == Some("failed") {
                self.session.compaction.clear();
                self.session
                    .compaction
                    .insert("state".to_owned(), json!("idle"));
                self.session.compaction.insert("itemId".to_owned(), cid);
            } else if state == Some("unknown") {
                self.session
                    .compaction
                    .insert("state".to_owned(), json!("unknown"));
                if let Some(ev) = self
                    .session
                    .compaction_events
                    .get_mut(&self.session.compaction_event_id)
                    && ev.get("status").and_then(Value::as_str) == Some("inProgress")
                {
                    ev.insert("status".to_owned(), json!("unknown"));
                }
            }
        }
        self.poll(true, false);
        Ok(json!({}))
    }

    fn sdk_compacting(&mut self, active: bool) {
        if active && !self.session.compaction_screen_active {
            self.session
                .compaction
                .insert("state".to_owned(), json!("running"));
            let command = self
                .session
                .native_commands
                .iter()
                .find(|v| {
                    v.get("name").and_then(Value::as_str) == Some("compact")
                        && matches!(
                            v.get("state").and_then(Value::as_str),
                            Some("pending" | "running" | "unknown")
                        )
                })
                .cloned();
            let previous = self
                .session
                .compaction_events
                .get(&self.session.compaction_event_id)
                .cloned();
            let identity = if let Some(ref cmd) = command
                && let Some(id) = cmd.get("id").and_then(Value::as_str)
            {
                id.to_owned()
            } else if let Some(ref prev) = previous
                && prev.get("status").and_then(Value::as_str) == Some("unknown")
                && let Some(id) = prev.get("id").and_then(Value::as_str)
            {
                id.to_owned()
            } else {
                uuid::Uuid::new_v4().to_string()
            };
            self.session.compaction_event_id = identity.clone();
            let resumed = self.session.compaction_events.contains_key(&identity)
                || command.as_ref().is_some_and(|c| {
                    matches!(
                        c.get("state").and_then(Value::as_str),
                        Some("unknown" | "running")
                    )
                });
            if previous
                .as_ref()
                .and_then(|p| p.get("id"))
                .and_then(Value::as_str)
                != Some(identity.as_str())
            {
                self.session.compact_clock = None;
            }
            let mut fields = Map::new();
            fields.insert(
                "source".to_owned(),
                json!(if command.is_some() {
                    "manual"
                } else {
                    "automatic"
                }),
            );
            if !resumed {
                let inferred_model = self
                    .session
                    .actual_settings
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&self.session.model)
                    .to_owned();
                if !inferred_model.is_empty() {
                    fields.insert("compactionModel".to_owned(), json!(inferred_model));
                    fields.insert("compactionModelSource".to_owned(), json!("inferred"));
                }
            }
            let event = self.session.record_compaction_event(
                &identity,
                "inProgress",
                None,
                !resumed,
                fields,
            );
            for cmd in &mut self.session.native_commands {
                if let Some(obj) = cmd.as_object_mut()
                    && obj.get("name").and_then(Value::as_str) == Some("compact")
                    && matches!(
                        obj.get("state").and_then(Value::as_str),
                        Some("pending" | "unknown")
                    )
                {
                    obj.insert("state".to_owned(), json!("running"));
                }
            }
            self.session
                .compaction
                .insert("itemId".to_owned(), json!(identity));
            self.emit(&json!({
                "type": "shared_compaction_started",
                "native_id": self.session.native_id,
                "event": event,
            }));
        }
        if self.session.compaction_screen_active && !active {
            let ended = Instant::now();
            let cur_ev_id = self
                .session
                .compaction_events
                .get(&self.session.compaction_event_id)
                .and_then(|ev| ev.get("id").and_then(Value::as_str))
                .map(str::to_owned);
            let cur_stopping = self
                .session
                .compaction_events
                .get(&self.session.compaction_event_id)
                .is_some_and(|ev| ev.get("phase").and_then(Value::as_str) == Some("stopping"));
            if let Some((clock_id, start, maybe_end)) = self.session.compact_clock.as_mut()
                && cur_ev_id.as_deref() == Some(clock_id.as_str())
                && maybe_end.is_none()
            {
                let _ = start;
                *maybe_end = Some(ended);
            }
            if cur_stopping && let Some(id) = cur_ev_id {
                self.session
                    .record_compaction_event(&id, "interrupted", None, true, Map::new());
                self.session.compaction.clear();
                self.session
                    .compaction
                    .insert("state".to_owned(), json!("idle"));
                self.session
                    .compaction
                    .insert("itemId".to_owned(), json!(id));
            }
            let mut stopped_ids = Vec::new();
            for cmd in &mut self.session.native_commands {
                if let Some(obj) = cmd.as_object_mut()
                    && obj.get("name").and_then(Value::as_str) == Some("compact")
                    && obj.get("state").and_then(Value::as_str) == Some("stopping")
                {
                    obj.insert("state".to_owned(), json!("completed"));
                    obj.insert("message".to_owned(), json!("压缩已停止"));
                    if let Some(id) = obj.get("id").and_then(Value::as_str) {
                        stopped_ids.push(id.to_owned());
                    }
                }
            }
            for id in stopped_ids {
                self.session
                    .record_compaction_event(&id, "interrupted", None, true, Map::new());
                self.session.compaction.clear();
                self.session
                    .compaction
                    .insert("state".to_owned(), json!("idle"));
                self.session
                    .compaction
                    .insert("itemId".to_owned(), json!(id));
            }
            self.compaction_ended_at = Some(ended);
        }
        self.session.compaction_screen_active = active;
    }

    fn sdk_compact_failed(&mut self, message: &str) {
        let lower = message.to_ascii_lowercase();
        let is_noop = lower.contains("nothing to compact")
            || lower.contains("not enough messages")
            || lower.contains("conversation too short");
        let mut updates = Vec::new();
        for cmd in &mut self.session.native_commands {
            let Some(obj) = cmd.as_object_mut() else {
                continue;
            };
            if obj.get("name").and_then(Value::as_str) != Some("compact")
                || !matches!(
                    obj.get("state").and_then(Value::as_str),
                    Some("pending" | "running")
                )
            {
                continue;
            }
            let Some(id) = obj.get("id").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            if is_noop {
                obj.insert("state".to_owned(), json!("completed"));
                obj.insert("message".to_owned(), json!("当前历史无需压缩"));
            } else {
                obj.insert("state".to_owned(), json!("failed"));
                obj.insert(
                    "message".to_owned(),
                    json!("原生压缩未完成，请在 CLI 中核对错误"),
                );
            }
            updates.push(id);
        }
        for id in updates {
            let mut fields = Map::new();
            let status = if is_noop {
                fields.insert("outcome".to_owned(), json!("noop"));
                "completed"
            } else {
                "failed"
            };
            self.session
                .record_compaction_event(&id, status, None, true, fields);
            self.session.compaction_event_id = id.clone();
            self.session.compaction.clear();
            self.session
                .compaction
                .insert("state".to_owned(), json!("idle"));
            self.session
                .compaction
                .insert("itemId".to_owned(), json!(id));
            self.compaction_ended_at = None;
        }
    }

    fn sdk_signal(&mut self, request: &Value) -> Result<Value, ReaderError> {
        if let Some(compacting) = request.get("compacting") {
            let active = match compacting {
                Value::Bool(b) => *b,
                Value::Null => false,
                Value::Number(n) => n.as_i64() != Some(0),
                Value::String(s) => !s.is_empty(),
                _ => true,
            };
            self.sdk_compacting(active);
        }
        if let Some(failed) = request.get("compact_failed").filter(|v| !v.is_null()) {
            let text = failed
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| failed.to_string());
            self.sdk_compact_failed(&text);
        }
        if request.get("stopping") == Some(&Value::Bool(true))
            && self.session.compaction.get("state").and_then(Value::as_str) == Some("running")
        {
            if let Some(ev) = self
                .session
                .compaction_events
                .get_mut(&self.session.compaction_event_id)
                && ev.get("status").and_then(Value::as_str) == Some("inProgress")
            {
                ev.insert("phase".to_owned(), json!("stopping"));
            }
            for cmd in &mut self.session.native_commands {
                if let Some(obj) = cmd.as_object_mut()
                    && obj.get("name").and_then(Value::as_str) == Some("compact")
                    && obj.get("state").and_then(Value::as_str) == Some("running")
                {
                    obj.insert("state".to_owned(), json!("stopping"));
                }
            }
        }
        self.poll(true, false);
        Ok(json!({}))
    }

    fn sdk_edit_prepare(&mut self, request: &Value) -> Result<Value, ReaderError> {
        self.session.delivery_started = false;
        self.read_messages();
        let target_id = request.get("native_user_id").and_then(Value::as_str);
        let target_idx = self.session.messages.iter().position(|row| {
            row.get("uuid").and_then(Value::as_str) == target_id
                && row.get("nativeEditable") == Some(&Value::Bool(true))
        });
        let req_head = request
            .get("history_head")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let Some(target_idx) = target_idx else {
            return Err(ReaderError::native(
                "ESTALE",
                "原生历史已变化，请重新打开要编辑的消息",
            ));
        };
        if req_head != self.session.history.current_head() {
            return Err(ReaderError::native(
                "ESTALE",
                "原生历史已变化，请重新打开要编辑的消息",
            ));
        }
        let prompt = request
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| ReaderError::native("EINVAL", "修改后的消息不能为空或超过 128 KiB"))?;
        if prompt.trim().is_empty() || prompt.len() > 128 * 1024 {
            return Err(ReaderError::native(
                "EINVAL",
                "修改后的消息不能为空或超过 128 KiB",
            ));
        }
        let content = self
            .session
            .edit_content(target_idx, prompt)
            .map_err(ReaderError::Native)?;
        if self.session.compaction.get("state").and_then(Value::as_str) == Some("running") {
            return Err(ReaderError::native(
                "EBUSY",
                "请等待压缩结束后再编辑历史消息",
            ));
        }
        let last_seen = self.session.messages.iter().rev().find_map(|row| {
            if row.get("type").and_then(Value::as_str) == Some("user")
                && row.get("isMeta") != Some(&Value::Bool(true))
            {
                row.get("uuid").and_then(Value::as_str).map(str::to_owned)
            } else {
                None
            }
        });
        let cwd = self.session.session_cwd.clone();
        if !is_valid_local_cwd(&cwd) || !std::path::Path::new(&cwd).is_dir() {
            return Err(ReaderError::native(
                "ESESSION",
                "找不到原生会话的项目目录，未修改历史",
            ));
        }
        let target_uuid = self.session.messages[target_idx]["uuid"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        Ok(json!({
            "content": content,
            "target": target_uuid,
            "last_seen": last_seen,
            "cwd": cwd,
        }))
    }

    fn sdk_edit_lock_acquire(&mut self, request: &Value) -> Result<Value, ReaderError> {
        if self.session.held_edit_lock.is_some() {
            return Err(ReaderError::native(
                "EBUSY",
                "该会话正在编辑历史，请稍后重试",
            ));
        }
        let lock_file = self
            .session
            .acquire_edit_lock_file()
            .map_err(ReaderError::Native)?;
        self.read_messages();
        let req_head = request
            .get("history_head")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if req_head != self.session.history.current_head() {
            drop(lock_file);
            return Err(ReaderError::native("ESTALE", "原生历史已变化，未提交编辑"));
        }
        let allowed_pid = request
            .get("allowed_pid")
            .and_then(|v| (!v.is_boolean()).then(|| v.as_u64()).flatten())
            .and_then(|n| u32::try_from(n).ok())
            .filter(|&n| n > 0);
        if !wait_for_external_holders(
            &self.session.root,
            &self.session.native_id,
            allowed_pid,
            Duration::from_millis(500),
        )
        .is_empty()
        {
            drop(lock_file);
            return Err(ReaderError::native(
                "ESESSIONOPEN",
                "原生会话仍在其他 CLI 中打开，未修改历史",
            ));
        }
        self.session.held_edit_lock = Some(lock_file);
        Ok(json!({"locked": true}))
    }

    fn sdk_edit_lock_release(&mut self, request: &Value) -> Result<Value, ReaderError> {
        let rewound = request.get("rewound") == Some(&Value::Bool(true));
        // 与 `claude_shared.py::SdkReader.sdk_edit_lock_release` 对齐：
        // 原地 rewind 成功后 peer 会显式传 `emit_snapshot: false` 以避免大会话冗余全量推送。
        let emit_snapshot = request.get("emit_snapshot") != Some(&Value::Bool(false));
        let target = request
            .get("target")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if rewound {
            self.session.delivery_started = false;
            self.session.reset_preview_cache();
            self.read_messages();
            if let Some(ref target_uuid) = target
                && self
                    .session
                    .messages
                    .iter()
                    .any(|r| r.get("uuid").and_then(Value::as_str) == Some(target_uuid.as_str()))
            {
                self.session.history.cut_before = Some(target_uuid.clone());
                self.session.messages = self.session.history.select(&self.session.all_messages);
                self.session.last_select_cut_before = self.session.history.cut_before.clone();
            }
        }
        self.session.release_held_edit_lock();
        if rewound && emit_snapshot {
            self.poll(true, false);
        }
        Ok(json!({"released": true}))
    }

    fn sdk_rewind(&mut self, request: &Value) -> Result<Value, ReaderError> {
        let target = request
            .get("target")
            .and_then(Value::as_str)
            .ok_or_else(|| ReaderError::native("EINVAL", "缺少回退目标"))?
            .to_owned();
        let last_seen = request
            .get("last_seen")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let cwd = request
            .get("cwd")
            .and_then(Value::as_str)
            .ok_or_else(|| ReaderError::native("EINVAL", "缺少项目目录"))?
            .to_owned();
        let lock_file = self
            .session
            .acquire_edit_lock_file()
            .map_err(ReaderError::Native)?;
        let res = (|| -> Result<(), ReaderError> {
            self.read_messages();
            let req_head = request
                .get("history_head")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if req_head != self.session.history.current_head() {
                return Err(ReaderError::native("ESTALE", "原生历史已变化，未提交编辑"));
            }
            if !wait_for_no_holders(
                &self.session.root,
                &self.session.native_id,
                HOLDER_RELEASE_WAIT,
            )
            .is_empty()
            {
                return Err(ReaderError::native(
                    "ESESSIONOPEN",
                    "原生会话仍在其他 CLI 中打开，未修改历史",
                ));
            }
            self.session
                .run_rewind(&target, last_seen.as_deref(), &cwd)
                .map_err(|e| match e {
                    RewindError::Native(n) => ReaderError::Native(n),
                    RewindError::Unknown(msg) => ReaderError::Runtime(msg),
                })?;
            self.session.delivery_started = false;
            self.session.reset_preview_cache();
            self.read_messages();
            if self
                .session
                .messages
                .iter()
                .any(|r| r.get("uuid").and_then(Value::as_str) == Some(target.as_str()))
            {
                self.session.history.cut_before = Some(target.clone());
                self.session.messages = self.session.history.select(&self.session.all_messages);
                self.session.last_select_cut_before = self.session.history.cut_before.clone();
            }
            Ok(())
        })();
        drop(lock_file);
        res?;
        self.poll(true, false);
        Ok(json!({"rewound": true}))
    }

    fn initialize(&mut self, request: &Value) -> Result<Value, ReaderError> {
        self.session.model = request
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        self.session.effort = request
            .get("effort")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        self.session.permission_mode = request
            .get("permission_mode")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let catalog = request
            .get("catalog")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        self.session.permission_catalog = catalog
            .get("permissionModes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        self.session.setting_catalog = catalog
            .get("models")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let native_control = request
            .get("native_control")
            .cloned()
            .unwrap_or_else(|| json!({}));
        self.session.restore_settings(&native_control);
        self.session.clients = request
            .get("clients")
            .and_then(Value::as_object)
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned())))
                    .collect::<BTreeMap<_, _>>()
            })
            .unwrap_or_default();
        self.session.pending = request
            .get("pending")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        self.session.native_commands = native_control
            .get("commands")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(prev_comp) = native_control.get("compaction").and_then(Value::as_object)
            && matches!(
                prev_comp.get("state").and_then(Value::as_str),
                Some("pending" | "running" | "unknown")
            )
        {
            self.session.compaction = prev_comp.clone();
            self.session
                .compaction
                .insert("state".to_owned(), json!("unknown"));
        }
        self.session.restore_compaction_events(&native_control);
        let cmd_names: std::collections::HashSet<&str> = catalog
            .get("commands")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|c| c.get("name").and_then(Value::as_str))
            .collect();
        self.session.native_capabilities.clear();
        for name in ["goal", "compact"] {
            self.session
                .native_capabilities
                .insert(name.to_owned(), Value::Bool(cmd_names.contains(name)));
        }
        self.session.initialized = true;
        let mut out = catalog;
        out.insert(
            "contextConfiguration".to_owned(),
            self.session.context_configuration(),
        );
        Ok(Value::Object(out))
    }

    pub(super) fn control(&mut self, request: &Value) -> Result<Value, ReaderError> {
        match request.get("subtype").and_then(Value::as_str) {
            Some("initialize") => self.initialize(request),
            Some("shared_sync") => {
                self.poll(true, true);
                Ok(json!({}))
            }
            Some("sdk_prepare") => self.sdk_prepare(request),
            Some("sdk_configured_mode") => self
                .session
                .configured_permission_mode()
                .map(|mode| json!({"mode": mode}))
                .map_err(ReaderError::Native),
            Some("sdk_edit_prepare") => self.sdk_edit_prepare(request),
            Some("sdk_edit_lock_acquire") => self.sdk_edit_lock_acquire(request),
            Some("sdk_edit_lock_release") => self.sdk_edit_lock_release(request),
            Some("sdk_rewind") => self.sdk_rewind(request),
            Some("sdk_delivered") => self.sdk_delivered(request),
            Some("sdk_abandon") => self.sdk_abandon(request),
            Some("sdk_command") => self.sdk_command(request),
            Some("sdk_command_result") => self.sdk_command_result(request),
            Some("sdk_signal") => self.sdk_signal(request),
            _ => Err(ReaderError::native(
                "EUNSUPPORTED",
                "此原生 Claude 控制操作尚未适配",
            )),
        }
    }
}

#[derive(Debug)]
pub(super) enum ReaderError {
    Native(NativeError),
    Runtime(String),
}

impl ReaderError {
    fn native(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Native(NativeError::new(code, msg))
    }

    fn code(&self) -> Option<&'static str> {
        match self {
            Self::Native(n) => n.code,
            Self::Runtime(_) => None,
        }
    }

    fn message(&self) -> &str {
        match self {
            Self::Native(n) => &n.message,
            Self::Runtime(m) => m,
        }
    }

    fn is_native(&self) -> bool {
        matches!(self, Self::Native(n) if n.code.is_some())
    }
}

/// 启动一个进程内 `LocalSdkReader` 实例，返回 `claude_sdk::Io` 管道供 `peer.rs` 直接收发控制帧。
pub(crate) fn spawn_local_sdk_reader(cli: String, native_id: String) -> anyhow::Result<Io> {
    spawn_local_sdk_reader_in(cli, native_id, None)
}

pub(crate) fn spawn_local_sdk_reader_in(
    cli: String,
    native_id: String,
    root: Option<PathBuf>,
) -> anyhow::Result<Io> {
    let (peer_writer, reader_rx_pipe) = tokio::io::duplex(1 << 20);
    let (reader_tx_pipe, peer_reader) = tokio::io::duplex(1 << 20);

    let (in_tx, in_rx) = std_mpsc::channel::<Option<Vec<u8>>>();
    let (out_tx, mut out_rx) = tokio_mpsc::unbounded_channel::<Vec<u8>>();

    // 异步读泵：从 duplex 读 NDJSON 请求送到同步工作线程。
    tokio::spawn(async move {
        let mut reader = BufReader::new(reader_rx_pipe);
        let mut line = Vec::new();
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if in_tx.send(Some(line.clone())).is_err() {
                        break;
                    }
                }
            }
        }
        let _ = in_tx.send(None);
    });

    // 异步写泵：把工作线程产出的响应与推送帧写回 duplex。
    tokio::spawn(async move {
        let mut writer = reader_tx_pipe;
        while let Some(bytes) = out_rx.recv().await {
            if writer.write_all(&bytes).await.is_err() {
                break;
            }
            if writer.flush().await.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });

    // 专用同步工作线程承载磁盘增量读取、编辑锁与 250ms 轮询，不占 Tokio worker 线程。
    let emit_tx = out_tx.clone();
    std::thread::Builder::new()
        .name("elves-claude-local-reader".into())
        .spawn(move || {
            let mut reader = LocalSdkReader::new(cli, native_id, root, Some(emit_tx));
            let mut next_poll = Instant::now();
            loop {
                if Instant::now() >= next_poll {
                    reader.poll(false, false);
                    next_poll = Instant::now() + POLL_TICK;
                }
                let wait = next_poll
                    .checked_duration_since(Instant::now())
                    .unwrap_or_else(|| Duration::from_millis(10))
                    .min(POLL_TICK);
                let line = match in_rx.recv_timeout(wait) {
                    Ok(Some(bytes)) => bytes,
                    Ok(None) | Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                        reader.session.release_held_edit_lock();
                        return;
                    }
                    Err(std_mpsc::RecvTimeoutError::Timeout) => continue,
                };
                let Ok(frame) = serde_json::from_slice::<Value>(&line) else {
                    continue;
                };
                let Some(request_id) = frame.get("request_id").and_then(Value::as_str) else {
                    continue;
                };
                let req = frame.get("request").cloned().unwrap_or_else(|| json!({}));
                let response = match reader.control(&req) {
                    Ok(val) => json!({
                        "subtype": "success",
                        "request_id": request_id,
                        "response": val,
                    }),
                    Err(err) => {
                        let sub = req.get("subtype").and_then(Value::as_str).unwrap_or("");
                        let not_sent = if matches!(
                            sub,
                            "shared_send" | "shared_native_command" | "shared_edit_message"
                        ) {
                            !reader.session.delivery_started
                        } else {
                            err.is_native()
                        };
                        let mut resp = json!({
                            "subtype": "error",
                            "request_id": request_id,
                            "error": err.message(),
                            "not_sent": not_sent,
                        });
                        if let Some(code) = err.code() {
                            resp["code"] = json!(code);
                        }
                        resp
                    }
                };
                if let Ok(mut bytes) = serde_json::to_vec(&json!({
                    "type": "control_response",
                    "response": response,
                })) {
                    bytes.push(b'\n');
                    if out_tx.send(bytes).is_err() {
                        reader.session.release_held_edit_lock();
                        return;
                    }
                }
            }
        })
        .map_err(|e| anyhow::anyhow!("无法启动本机 Claude 历史读取线程：{e}"))?;

    Ok(Io {
        writer: Box::new(peer_writer),
        reader: Box::new(peer_reader),
        stderr: None,
        guard: Box::new(()),
    })
}
