//! Antigravity 会话的远程待发送队列：由 Harness 侧持久化并在轮次空闲时按序通过 ACP `session/prompt` 投递。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::super::ApiError;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct AntigravityQueue {
    pub messages: Vec<QueuedMessage>,
    pub edits: BTreeMap<String, QueuedEdit>,
    pub revision: u64,
    pub paused: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueuedMessage {
    pub id: String,
    pub payload: Value,
    #[serde(default)]
    pub compact: bool,
    pub created_at: u64,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub reason: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueuedEdit {
    pub original: QueuedMessage,
    pub state: String,
    pub result: Value,
    #[serde(default)]
    pub fingerprint: Option<String>,
}

impl QueuedMessage {
    pub(crate) fn view(&self, paused: bool) -> Value {
        let images: Vec<_> = self.payload["images"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|i| json!({ "src": i["dataUrl"], "name": i["name"] }))
            .collect();
        let status = match self.state.as_str() {
            "sending" => "sending",
            "unknown" => "outcome-unknown",
            _ => "queued",
        };
        json!({
            "id": self.id,
            "clientUserMessageId": self.payload["clientUserMessageId"],
            "action": if self.compact { "compact" } else { "send" },
            "text": if self.compact { json!("压缩上下文") } else { crate::queue_input::prompt(&self.payload).clone() },
            "createdAt": self.created_at,
            "remoteQueueSource": "remote",
            "canSendNow": matches!(self.state.as_str(), "queued" | "paused" | ""),
            "pausedReason": if !self.reason.is_empty() {
                json!(self.reason)
            } else if paused {
                json!("队列已暂停")
            } else {
                Value::Null
            },
            "remoteDeliveryState": if status == "outcome-unknown" { "outcome-unknown" } else { "queued" },
            "submission": { "status": status },
            "context": {
                "prompt": crate::queue_input::prompt(&self.payload),
                "imageAttachments": images,
                "fileAttachments": crate::queue_input::files(&self.payload),
                "skills": self.payload["skills"], "composerDraft": self.payload["composerDraft"], "completeInput": true,
            },
            "submissionOptions": {
                "clientUserMessageId": self.payload["clientUserMessageId"],
                "model": self.payload["model"],
                "reasoningEffort": self.payload["reasoningEffort"],
            }
        })
    }
}

impl AntigravityQueue {
    pub(crate) fn recover(&mut self) {
        let mut changed = false;
        for msg in &mut self.messages {
            if msg.state == "sending" {
                // 重启不能证明原请求未送达，禁止把在途消息恢复成可重发项。
                msg.state = "unknown".into();
                msg.reason = "服务曾重启，消息送达结果待核对，未自动重发".into();
                self.paused = true;
                changed = true;
            }
        }
        if changed {
            self.revision += 1;
        }
    }

    pub(crate) fn pause(&mut self, reason: &str) {
        self.paused = true;
        if !reason.is_empty() {
            for msg in &mut self.messages {
                if msg.state.is_empty() || msg.state == "queued" {
                    msg.state = "paused".into();
                    msg.reason = reason.to_owned();
                }
            }
        }
        self.revision += 1;
    }

    pub(crate) fn enqueue(&mut self, payload: Value, now_ms: u64) -> QueuedMessage {
        let id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if let Some(existing) = self.messages.iter().find(|m| m.id == id) {
            return existing.clone();
        }
        let msg = QueuedMessage {
            id,
            payload,
            compact: false,
            created_at: now_ms,
            state: "queued".into(),
            reason: String::new(),
        };
        self.messages.push(msg.clone());
        self.revision += 1;
        msg
    }

    pub(crate) fn enqueue_compact(&mut self, payload: Value, now_ms: u64) -> QueuedMessage {
        let msg = QueuedMessage {
            id: uuid::Uuid::new_v4().to_string(),
            payload,
            compact: true,
            created_at: now_ms,
            state: "queued".into(),
            reason: String::new(),
        };
        self.messages.push(msg.clone());
        self.revision += 1;
        msg
    }

    pub(crate) fn next_ready(&self) -> Option<QueuedMessage> {
        if self.paused
            || self.messages.iter().any(|m| matches!(m.state.as_str(), "sending" | "unknown")) {
            return None;
        }
        self.messages.iter().find(|m| matches!(m.state.as_str(), "" | "queued")).cloned()
    }

    pub(crate) fn ready_by_id(&self, id: &str) -> Result<QueuedMessage, ApiError> {
        let msg = self.messages.iter().find(|m| m.id == id)
            .ok_or_else(|| ApiError::new(404, "待发送消息已不在队列中"))?;
        if !matches!(msg.state.as_str(), "" | "queued" | "paused") {
            return Err(ApiError::new(409, "消息送达结果待核对，不能重复发送或编辑"));
        }
        Ok(msg.clone())
    }

    pub(crate) fn mark_sending(&mut self, id: &str) -> Result<(), ApiError> {
        self.ready_by_id(id)?;
        let msg = self.messages.iter_mut().find(|m| m.id == id).unwrap();
        msg.state = "sending".into();
        msg.reason.clear();
        self.revision += 1;
        Ok(())
    }

    pub(crate) fn delivery_failed(&mut self, id: &str, unknown: bool, reason: &str) {
        if let Some(msg) = self.messages.iter_mut().find(|m| m.id == id) {
            msg.state = if unknown { "unknown" } else { "paused" }.into();
            msg.reason = reason.to_owned();
            self.paused = true;
            self.revision += 1;
        }
    }

    pub(crate) fn confirm_sent(&mut self, id: &str) {
        let before = self.messages.len();
        self.messages.retain(|m| m.id != id);
        if self.messages.len() != before { self.revision += 1; }
    }

    pub(crate) fn remove(&mut self, id: &str) -> Result<(), ApiError> {
        self.ready_by_id(id)?;
        let before = self.messages.len();
        self.messages.retain(|m| m.id != id);
        if self.messages.len() == before {
            return Err(ApiError::new(404, "待发送消息已不在队列中"));
        }
        self.revision += 1;
        Ok(())
    }

    pub(crate) fn reorder(&mut self, ordered_ids: &[String]) -> Result<(), ApiError> {
        let visible: Vec<_> = self.messages.iter().filter(|m| m.state != "editing").collect();
        if ordered_ids.len() != visible.len() {
            return Err(ApiError::new(409, "队列内容已变化，请刷新后重试排序"));
        }
        // 先完整校验再重排，重复/失效标识不得改变用户原顺序。
        let unique: std::collections::HashSet<_> = ordered_ids.iter().collect();
        if unique.len() != visible.len()
            || visible.iter().any(|m| !unique.contains(&m.id)
                || !matches!(m.state.as_str(), "" | "queued" | "paused")) {
            return Err(ApiError::new(409, "队列排序标识无效或已变化"));
        }
        let mut by_id: BTreeMap<String, QueuedMessage> = visible
            .into_iter().cloned()
            .map(|m| (m.id.clone(), m))
            .collect();
        let mut next = Vec::with_capacity(ordered_ids.len());
        for id in ordered_ids {
            let Some(msg) = by_id.remove(id) else {
                return Err(ApiError::new(409, "队列排序标识无效或已变化"));
            };
            next.push(msg);
        }
        for (slot, message) in self.messages.iter_mut().filter(|m| m.state != "editing").zip(next) {
            *slot = message;
        }
        self.revision += 1;
        Ok(())
    }

    pub(crate) fn begin_edit(
        &mut self,
        message_id: &str,
        edit_id: &str,
        payload: &Value,
    ) -> Result<Value, ApiError> {
        if let Some(existing) = self.edits.get(edit_id) {
            if existing.original.id != message_id {
                return Err(ApiError::new(409, "编辑标识已属于另一条消息"));
            }
            return Ok(json!({
                "ok": true,
                "editId": edit_id,
                "editState": existing.state,
                "message": existing.original.view(self.paused),
            }));
        }
        let ready = self.ready_by_id(message_id)?;
        if &payload["originalText"] != crate::queue_input::prompt(&ready.payload)
            || payload["clientUserMessageId"] != ready.payload["clientUserMessageId"]
            || payload["createdAt"] != ready.created_at {
            return Err(ApiError::new(409, "队列消息的内容或身份已变化"));
        }
        if self.edits.values().any(|edit| edit.state == "editing") {
            return Err(ApiError::new(409, "请先完成当前队列编辑"));
        }
        if let Some(expected) = payload["expectedImageSources"].as_array() {
            let sources: Vec<_> = ready.payload["images"].as_array().into_iter().flatten()
                .map(|image| json!(crate::queue_input::inline_image_source(image))).collect();
            if expected != &sources { return Err(ApiError::new(409, "队列图片已变化")); }
        }
        if ready.compact {
            return Err(ApiError::new(400, "压缩操作不支持编辑"));
        }
        // 用户要求取回只暂停该条，后续消息可继续；保留槽位供编辑完成后按剩余原位置续发。
        let msg = ready;
        self.messages.iter_mut().find(|m| m.id == message_id).unwrap().state = "editing".into();
        let view = msg.view(self.paused);
        self.edits.insert(
            edit_id.to_owned(),
            QueuedEdit {
                original: msg,
                state: "editing".into(),
                result: Value::Null,
                fingerprint: None,
            },
        );
        self.revision += 1;
        Ok(json!({
            "ok": true,
            "editId": edit_id,
            "editState": "editing",
            "message": view,
        }))
    }

    pub(crate) fn commit_edit(&mut self, edit_id: &str, payload: &Value) -> anyhow::Result<Value> {
        let Some(edit) = self.edits.get_mut(edit_id) else {
            return Err(ApiError::new(404, "队列编辑会话已失效，请重新编辑").into());
        };
        let fingerprint = crate::queue_input::operation_fingerprint("editQueued", payload);
        if edit.state != "editing" {
            if edit.fingerprint.as_ref() != Some(&fingerprint) {
                return Err(ApiError::new(409, "此次编辑已按其他内容完成，修改已保留").into());
            }
            return Ok(edit.result.clone());
        }
        let mut updated = edit.original.clone();
        updated.payload = crate::queue_input::edit_content(&updated.payload, payload, true)?;
        let original: Vec<_> = edit.original.payload["images"].as_array().into_iter().flatten().collect();
        let retained = payload["retainedImageSources"].as_array();
        if retained.is_some_and(|sources| sources.iter().any(|source|
            !original.iter().any(|image| *source == json!(crate::queue_input::inline_image_source(image))))) {
            return Err(ApiError::new(409, "保留图片的来源已变化").into());
        }
        let mut images: Vec<_> = original.into_iter().filter(|image| retained.is_none_or(|sources|
            sources.contains(&json!(crate::queue_input::inline_image_source(image))))).cloned().collect();
        images.extend(payload["images"].as_array().into_iter().flatten().cloned());
        updated.payload["images"] = json!(images);
        crate::validate_input_images(&updated.payload)?;
        updated.state = "queued".into();
        updated.reason.clear();
        let view = updated.view(self.paused);
        let slot = self.messages.iter_mut().find(|m| m.id == updated.id && m.state == "editing")
            .ok_or_else(|| ApiError::new(409, "编辑中的消息已变化"))?;
        *slot = updated;
        let result = json!({ "ok": true, "editId": edit_id, "editState": "committed", "message": view });
        edit.state = "committed".into();
        edit.fingerprint = Some(fingerprint);
        edit.result = result.clone();
        // 明确提交只恢复本条，其他已暂停消息仍保持 paused。
        self.paused = false;
        self.compact_edits();
        self.revision += 1;
        Ok(result)
    }

    pub(crate) fn cancel_edit(&mut self, edit_id: &str, payload: &Value) -> Result<Value, ApiError> {
        let Some(edit) = self.edits.get_mut(edit_id) else {
            return Err(ApiError::new(409, "队列编辑已失效"));
        };
        let fingerprint = crate::queue_input::operation_fingerprint("cancelQueuedEdit", payload);
        if edit.state != "editing" && edit.fingerprint.as_ref() != Some(&fingerprint) {
            return Err(ApiError::new(409, "此次编辑已按其他内容完成"));
        }
        let mut needs_compact = false;
        if edit.state == "editing" {
            let original = edit.original.clone();
            let slot = self.messages.iter_mut().find(|m| m.id == original.id && m.state == "editing")
                .ok_or_else(|| ApiError::new(409, "编辑中的消息已变化"))?;
            *slot = original;
            edit.state = "canceled".into();
            edit.fingerprint = Some(fingerprint);
            edit.result = json!({ "ok": true, "editId": edit_id, "editState": "canceled" });
            needs_compact = true;
        }
        let result = edit.result.clone();
        if needs_compact {
            self.compact_edits();
            self.revision += 1;
        }
        Ok(result)
    }

    pub(crate) fn dismiss_edit(&mut self, edit_id: &str) -> Value {
        self.edits.remove(edit_id);
        self.revision += 1;
        json!({ "ok": true, "editId": edit_id })
    }

    fn compact_edits(&mut self) {
        let ended: Vec<String> = self
            .edits
            .iter()
            .filter(|(_, e)| e.state != "editing")
            .map(|(k, _)| k.clone())
            .collect();
        if ended.len() > 64 {
            for key in ended.into_iter().take(self.edits.len().saturating_sub(64)) {
                self.edits.remove(&key);
            }
        }
    }

    pub(crate) fn snapshot(&self, thread_id: &str, epoch: &str) -> Value {
        let messages: Vec<Value> = self.messages.iter().filter(|m| m.state != "editing").map(|m| m.view(self.paused)).collect();
        let edits: Vec<Value> = self
            .edits
            .iter()
            .filter(|(_, e)| e.state == "editing")
            .map(|(id, e)| {
                json!({
                    "editId": id,
                    "messageId": e.original.id,
                    "state": e.state,
                    "originalText": crate::queue_input::prompt(&e.original.payload),
                    "message": e.original.view(self.paused),
                })
            })
            .collect();
        json!({
            "ok": true,
            "threadId": thread_id,
            "queueEpoch": epoch,
            "queueRevision": self.revision,
            "queuedMessages": messages,
            "queuedEdits": edits,
            "queuePaused": self.paused,
        })
    }
}
