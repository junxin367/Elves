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
    // 记录最近一次已触发暂停的失败轮次 ID，防止出错后队列把错误当正常回复自动续发，同时避免同一失败轮次反复覆盖人工操作。
    #[serde(default)]
    pub paused_error_turn_id: Option<String>,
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
        if self.paused {
            for msg in &mut self.messages {
                if msg.state.is_empty() || msg.state == "queued" {
                    msg.state = "paused".into();
                    if msg.reason.is_empty() {
                        msg.reason = "服务曾重启，队列已暂停；请核对后手动重试".into();
                    }
                    changed = true;
                }
            }
        }
        if changed {
            self.revision += 1;
        }
    }

    pub(crate) fn freeze_pending_if_paused(&mut self) {
        if !self.paused {
            return;
        }
        for msg in &mut self.messages {
            if msg.state.is_empty() || msg.state == "queued" {
                msg.state = "paused".into();
                if msg.reason.is_empty() {
                    msg.reason = "原队列已暂停，请手动重试".into();
                }
            }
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

    pub(crate) fn pause_for_error(&mut self, turn_id: &str, reason: &str) -> bool {
        if !turn_id.is_empty() && self.paused_error_turn_id.as_deref() == Some(turn_id) {
            return false;
        }
        if !turn_id.is_empty() {
            self.paused_error_turn_id = Some(turn_id.to_owned());
        }
        self.pause(reason);
        true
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
        // 严格 FIFO：仅跳过正在取回编辑的草稿槽位，绝不跳过处于 paused 状态的队头消息。
        self.messages
            .iter()
            .find(|m| m.state != "editing")
            .filter(|m| matches!(m.state.as_str(), "" | "queued"))
            .cloned()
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
            // 同步冻结其余尚未发送的排队消息，防止后续单条操作解除 paused 时顺带放行旧项。
            for other in &mut self.messages {
                if other.id != id && (other.state.is_empty() || other.state == "queued") {
                    other.state = "paused".into();
                    if other.reason.is_empty() {
                        other.reason = "上一条消息投递失败，队列已暂停；请核对后手动重试".into();
                    }
                }
            }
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
        let committed_id = updated.id.clone();
        let slot = self.messages.iter_mut().find(|m| m.id == updated.id && m.state == "editing")
            .ok_or_else(|| ApiError::new(409, "编辑中的消息已变化"))?;
        *slot = updated.clone();
        // 明确提交只恢复本条，原任务失败/停止留下的其他待发消息显式转为 paused 防止被顺带续发。
        if self.paused {
            for other in &mut self.messages {
                if other.id != committed_id && (other.state.is_empty() || other.state == "queued") {
                    other.state = "paused".into();
                    if other.reason.is_empty() {
                        other.reason = "原队列已暂停，请手动重试".into();
                    }
                }
            }
            self.paused = false;
        }
        let view = updated.view(self.paused);
        let result = json!({ "ok": true, "editId": edit_id, "editState": "committed", "message": view });
        let edit = self.edits.get_mut(edit_id).unwrap();
        edit.state = "committed".into();
        edit.fingerprint = Some(fingerprint);
        edit.result = result.clone();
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
            let mut original = edit.original.clone();
            // 若编辑期间队列转为暂停，取消编辑还原后须同步保留暂停态，不得绕过暂停自动发送。
            if self.paused && (original.state.is_empty() || original.state == "queued") {
                original.state = "paused".into();
                if original.reason.is_empty() {
                    original.reason = "原队列已暂停，请手动重试".into();
                }
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pause_for_error_and_commit_edit_keep_other_messages_paused() {
        let mut queue = AntigravityQueue::default();
        let m1 = queue.enqueue(json!({"prompt":"第一条","clientUserMessageId":"m1"}), 10);
        let m2 = queue.enqueue(json!({"prompt":"第二条","clientUserMessageId":"m2"}), 20);
        assert!(queue.pause_for_error("turn-failed", "上一轮出错，队列已暂停"));
        assert!(queue.paused);
        assert!(queue.next_ready().is_none(), "失败暂停后不能继续自动发送排队消息");
        assert_eq!(queue.messages[0].state, "paused");
        assert_eq!(queue.messages[1].state, "paused");
        // 同一失败轮次不重复改写人工后续操作
        assert!(!queue.pause_for_error("turn-failed", "重复调用"));

        // 编辑第一条后只恢复第一条，第二条保持 paused 不被顺带续发
        queue.begin_edit(&m1.id, "edit-1", &json!({
            "originalText": "第一条",
            "clientUserMessageId": "m1",
            "createdAt": 10
        })).unwrap();
        let committed = queue.commit_edit("edit-1", &json!({"prompt": "修改后的第一条"})).unwrap();
        assert!(committed["message"]["pausedReason"].is_null(), "提交后返回视图不应残留已暂停提示");
        assert!(!queue.paused);
        assert_eq!(queue.next_ready().unwrap().id, m1.id);
        assert_eq!(queue.messages.iter().find(|m| m.id == m2.id).unwrap().state, "paused");

        // 严格 FIFO：当队头处于 paused 时，后追加的 queued 消息不能越过队头自动发送。
        let mut fifo = AntigravityQueue::default();
        let a = fifo.enqueue(json!({"prompt":"A","clientUserMessageId":"a"}), 1);
        assert!(fifo.pause_for_error("t1", "出错暂停"));
        fifo.freeze_pending_if_paused();
        fifo.paused = false;
        let _b = fifo.enqueue(json!({"prompt":"B","clientUserMessageId":"b"}), 2);
        assert_eq!(fifo.messages[0].id, a.id);
        assert_eq!(fifo.messages[0].state, "paused");
        assert!(fifo.next_ready().is_none(), "队头 paused 必须阻塞后续 queued，严守 FIFO");

        // 编辑期间遇到错误暂停，取消编辑必须恢复为 paused。
        let mut edit_pause = AntigravityQueue::default();
        let c = edit_pause.enqueue(json!({"prompt":"C","clientUserMessageId":"c"}), 3);
        edit_pause
            .begin_edit(&c.id, "e-c", &json!({"originalText":"C","clientUserMessageId":"c","createdAt":3}))
            .unwrap();
        assert!(edit_pause.pause_for_error("t2", "出错暂停"));
        edit_pause.cancel_edit("e-c", &json!({"editId":"e-c"})).unwrap();
        assert_eq!(edit_pause.messages[0].state, "paused");
    }
}
