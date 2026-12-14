//! Antigravity 会话的远程待发送队列：由 Harness 侧持久化并在轮次空闲时按序通过 ACP `session/prompt` 投递。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::super::ApiError;

const MAX_PAUSED_ERROR_KEYS: usize = 16;
const MANUAL_PAUSED_REASON: &str = "已暂停自动发送，点击重试恢复";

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
    // 有界保留近期已触发过暂停的错误键集合（含同一末轮的派生被动中断/断连子键），
    // 防止派生子键覆写原 `<turn_id>` / `<turn_id>:<error_item_id>` 导致 drain_queues 将用户已恢复的队列重新暂停。
    #[serde(default)]
    pub paused_error_keys: Vec<String>,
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
    // 用户要求支持仅暂停/恢复单条排队消息，与整队系统/重启暂停区分（旧存档缺省为 false）。
    #[serde(default)]
    pub manual_paused: bool,
    // 用户拍板（OPT-003，2026-12-08）：执行中直发引导使用对外不可见的 direct 保护项防止队列闪现与重启重发；
    // 若派发前撞上受限态则翻转为 direct = false 成为正常可见排队项。
    #[serde(default)]
    pub direct: bool,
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
            .map(|i| json!({ "src": i.get("localPath").unwrap_or(&i["dataUrl"]), "name": i["name"] }))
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
            "paused": self.state == "paused" || paused,
            "manualPaused": self.state == "paused" && self.manual_paused,
            "pausedReason": if !self.reason.is_empty() {
                json!(self.reason)
            } else if self.state == "paused" && self.manual_paused {
                json!(MANUAL_PAUSED_REASON)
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
                "skills": self.payload["skills"],
                "quotes": self.payload["quotes"],
                "composerDraft": self.payload["composerDraft"], "completeInput": true,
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
                // OPT-003 防死锁：直发引导保护项（msg.direct）在服务重启落入 unknown 时显露为可见待核对项（direct=false）
                // 供 sendState 自动核销或用户手动确认清理，绝不黑洞卡死整条会话，且不设整队 paused 冻结兄弟项。
                msg.state = "unknown".into();
                msg.reason = "服务曾重启，消息送达结果待核对，未自动重发".into();
                if msg.direct {
                    msg.direct = false;
                } else {
                    self.paused = true;
                }
                changed = true;
            } else if msg.state == "editing" {
                // 用户要求（2026-12-09）：重启后不再保留旧版服务端 editing 事务，恢复为可见暂停项供核对、重试或取回草稿。
                msg.state = "paused".into();
                msg.manual_paused = false;
                msg.reason =
                    "服务曾重启，未完成的排队编辑已恢复为暂停项，请核对后重试或重新取回编辑".into();
                changed = true;
            }
        }
        for edit in self.edits.values_mut() {
            if edit.state == "editing" {
                edit.state = "canceled".into();
                changed = true;
            }
        }
        // OPT-003 防僵尸死锁：进程在 enqueue_direct 落盘后、mark_sending 派发前崩溃重启时，
        // 尚未进入 sending 的直发保护项从未派发到 ACP 且未向用户展示为已入队，重启恢复时必须清理，
        // 否则会作为永久不可见项阻塞末条消息编辑、侧边空闲回收与同 clientUserMessageId 重发。
        let before_direct = self.messages.len();
        self.messages.retain(|msg| !msg.direct);
        if self.messages.len() != before_direct {
            changed = true;
        }
        if self.paused {
            for msg in &mut self.messages {
                if msg.direct {
                    continue;
                }
                if msg.state.is_empty()
                    || msg.state == "queued"
                    || (msg.state == "paused" && msg.manual_paused)
                {
                    let was_manual = msg.manual_paused;
                    msg.state = "paused".into();
                    msg.manual_paused = false;
                    if was_manual || msg.reason.is_empty() {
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
            if msg.direct {
                continue;
            }
            if msg.state.is_empty()
                || msg.state == "queued"
                || (msg.state == "paused" && msg.manual_paused)
            {
                let was_manual = msg.manual_paused;
                msg.state = "paused".into();
                msg.manual_paused = false;
                if was_manual || msg.reason.is_empty() {
                    msg.reason = "原队列已暂停，请手动重试".into();
                }
            }
        }
        for edit in self.edits.values_mut() {
            if edit.state == "editing"
                && (edit.original.state.is_empty()
                    || edit.original.state == "queued"
                    || (edit.original.state == "paused" && edit.original.manual_paused))
            {
                let was_manual = edit.original.manual_paused;
                edit.original.state = "paused".into();
                edit.original.manual_paused = false;
                if was_manual || edit.original.reason.is_empty() {
                    edit.original.reason = "原队列已暂停，请手动重试".into();
                }
            }
        }
    }

    pub(crate) fn pause(&mut self, reason: &str) {
        self.paused = true;
        let effective_reason = if reason.is_empty() {
            "队列已暂停，请核对后手动重试"
        } else {
            reason
        };
        for msg in &mut self.messages {
            if msg.direct {
                continue;
            }
            if msg.state.is_empty()
                || msg.state == "queued"
                || (msg.state == "paused" && msg.manual_paused)
            {
                msg.state = "paused".into();
                msg.manual_paused = false;
                msg.reason = effective_reason.to_owned();
            }
        }
        // 多条并发编辑期间发生暂停：同步将进行中的原始消息标为系统暂停（并清除手动暂停标记），
        // 避免后续提交其中一条清除 self.paused 后，撤销另一条（Ctrl+Z）误复活为可执行 queued 或掩盖系统原因。
        for edit in self.edits.values_mut() {
            if edit.state == "editing"
                && (edit.original.state.is_empty()
                    || edit.original.state == "queued"
                    || (edit.original.state == "paused" && edit.original.manual_paused))
            {
                let was_manual = edit.original.manual_paused;
                edit.original.state = "paused".into();
                edit.original.manual_paused = false;
                if was_manual || edit.original.reason.is_empty() {
                    edit.original.reason = effective_reason.to_owned();
                }
            }
        }
        self.revision += 1;
    }

    pub(crate) fn pause_for_error(&mut self, turn_id: &str, reason: &str) -> bool {
        if !turn_id.is_empty()
            && (self.paused_error_turn_id.as_deref() == Some(turn_id)
                || self.paused_error_keys.iter().any(|k| k == turn_id))
        {
            return false;
        }
        if !turn_id.is_empty() {
            if let Some(prev) = self.paused_error_turn_id.as_ref()
                && !self.paused_error_keys.iter().any(|k| k == prev)
            {
                self.paused_error_keys.push(prev.clone());
            }
            self.paused_error_turn_id = Some(turn_id.to_owned());
            self.paused_error_keys.push(turn_id.to_owned());
            if self.paused_error_keys.len() > MAX_PAUSED_ERROR_KEYS {
                let overflow = self.paused_error_keys.len() - MAX_PAUSED_ERROR_KEYS;
                self.paused_error_keys.drain(0..overflow);
            }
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
            manual_paused: false,
            direct: false,
        };
        // 用户要求（2026-12-10）：编辑排队消息取回的普通草稿重新入队时按锚点插回原队列位置。
        let insert_idx = crate::queue_input::insert_index_for_anchors(
            &self.messages,
            &msg.payload,
            |m| !m.direct && !matches!(m.state.as_str(), "sending" | "unknown"),
            |m| m.id.as_str(),
        );
        self.messages.insert(insert_idx, msg.clone());
        self.revision += 1;
        msg
    }

    /// 写入可见队列前检查同 clientUserMessageId 是否命中在途/未知或隐藏直发项，防止重发绕过防重入保护；
    /// 仅在校验通过后再冻结原暂停兄弟项并清零整队 paused，避免 409 拒绝时向 SavedGuard 发布未落盘的脏状态。
    pub(crate) fn enqueue_checked_unpausing(
        &mut self,
        payload: Value,
        now_ms: u64,
    ) -> Result<QueuedMessage, ApiError> {
        let id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if let Some(existing) = self.messages.iter().find(|m| m.id == id) {
            if existing.direct || matches!(existing.state.as_str(), "sending" | "unknown") {
                return Err(
                    ApiError::new(409, "原消息送达状态待核对，不会重复发送").after_admission()
                );
            }
            return Ok(existing.clone());
        }
        self.freeze_pending_if_paused();
        self.paused = false;
        Ok(self.enqueue(payload, now_ms))
    }

    /// OPT-003：写入对可见队列隐藏的执行中直发引导保护项，不改变或解冻已有队列。
    pub(crate) fn enqueue_direct(
        &mut self,
        payload: Value,
        now_ms: u64,
    ) -> Result<QueuedMessage, ApiError> {
        let id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if let Some(existing) = self.messages.iter().find(|m| m.id == id) {
            if existing.direct || matches!(existing.state.as_str(), "sending" | "unknown") {
                return Err(
                    ApiError::new(409, "原消息送达状态待核对，不会重复发送").after_admission()
                );
            }
            return Ok(existing.clone());
        }
        if self
            .messages
            .iter()
            .any(|m| matches!(m.state.as_str(), "sending" | "unknown"))
        {
            return Err(ApiError::new(409, "请先核对尚未确认的消息"));
        }
        let msg = QueuedMessage {
            id,
            payload,
            compact: false,
            created_at: now_ms,
            state: "queued".into(),
            reason: String::new(),
            manual_paused: false,
            direct: true,
        };
        self.messages.push(msg.clone());
        self.revision += 1;
        Ok(msg)
    }

    /// OPT-003：当直发引导在异步准备阶段命中受限态时，在持锁期将隐藏直发保护项原子翻转为正常可见排队项；
    /// 同步按普通入队规则冻结原暂停项并清零整队 paused，避免晋升项卡在暂停队列中与返回视图矛盾。
    pub(crate) fn promote_direct_to_queued(&mut self, id: &str) -> Option<QueuedMessage> {
        let pos = self.messages.iter().position(|m| m.id == id && m.direct)?;
        self.freeze_pending_if_paused();
        self.paused = false;
        let mut msg = self.messages.remove(pos);
        msg.direct = false;
        msg.state = "queued".into();
        msg.manual_paused = false;
        msg.reason.clear();
        let insert_idx = crate::queue_input::insert_index_for_anchors(
            &self.messages,
            &msg.payload,
            |m| !m.direct && !matches!(m.state.as_str(), "sending" | "unknown"),
            |m| m.id.as_str(),
        );
        self.messages.insert(insert_idx, msg.clone());
        self.revision += 1;
        Some(msg)
    }

    pub(crate) fn visible_ids_after(&self, id: &str) -> Vec<String> {
        let Some(pos) = self.messages.iter().position(|m| !m.direct && m.id == id) else {
            return Vec::new();
        };
        self.messages[pos + 1..]
            .iter()
            .filter(|m| !m.direct)
            .map(|m| m.id.clone())
            .collect()
    }

    pub(crate) fn enqueue_compact(&mut self, payload: Value, now_ms: u64) -> QueuedMessage {
        let msg = QueuedMessage {
            id: uuid::Uuid::new_v4().to_string(),
            payload,
            compact: true,
            created_at: now_ms,
            state: "queued".into(),
            reason: String::new(),
            manual_paused: false,
            direct: false,
        };
        self.messages.push(msg.clone());
        self.revision += 1;
        msg
    }

    pub(crate) fn has_unconfirmed_message(&self) -> bool {
        self.messages
            .iter()
            .any(|m| matches!(m.state.as_str(), "sending" | "unknown"))
    }

    pub(crate) fn next_ready(&self) -> Option<QueuedMessage> {
        if self.paused || self.has_unconfirmed_message() {
            return None;
        }
        // 严格 FIFO：仅跳过正在取回编辑的草稿槽位与隐藏直发保护项，绝不跳过处于 paused 状态的队头消息。
        self.messages
            .iter()
            .find(|m| !m.direct && m.state != "editing")
            .filter(|m| matches!(m.state.as_str(), "" | "queued"))
            .cloned()
    }

    // 用户要求优先事项“状态优先”排序在会话处理排队消息的轮次切换空窗期不跳位：
    // 复用 recent_priority::has_active_visible_queue（兼容 Antigravity 旧空串排队态）。
    pub(crate) fn has_active_queue(&self) -> bool {
        crate::recent_priority::has_active_visible_queue(
            self.paused,
            self.messages
                .iter()
                .filter(|m| !m.direct)
                .map(|m| m.state.as_str()),
            true,
        )
    }

    pub(crate) fn ready_by_id(&self, id: &str) -> Result<QueuedMessage, ApiError> {
        let msg = self
            .messages
            .iter()
            .find(|m| !m.direct && m.id == id)
            .ok_or_else(|| ApiError::new(404, "待发送消息已不在队列中"))?;
        if !matches!(msg.state.as_str(), "" | "queued" | "paused") {
            return Err(ApiError::new(409, "消息送达结果待核对，不能重复发送或编辑"));
        }
        Ok(msg.clone())
    }

    pub(crate) fn mark_sending(&mut self, id: &str) -> Result<(), ApiError> {
        let msg = self
            .messages
            .iter_mut()
            .find(|m| m.id == id)
            .ok_or_else(|| ApiError::new(404, "待发送消息已不在队列中"))?;
        if !matches!(msg.state.as_str(), "" | "queued" | "paused") {
            return Err(ApiError::new(409, "消息送达结果待核对，不能重复发送或编辑"));
        }
        msg.state = "sending".into();
        msg.reason.clear();
        msg.manual_paused = false;
        self.revision += 1;
        Ok(())
    }

    /// 异步准备期撞上原生被动唤醒且尚未向 ACP 派发时，将当前 `sending` 项无损退回 `queued`，
    /// 绝不误标失败或暂停整条待发送队列。
    pub(crate) fn requeue_sending(&mut self, id: &str) {
        if let Some(msg) = self
            .messages
            .iter_mut()
            .find(|m| m.id == id && m.state == "sending")
        {
            msg.state = "queued".into();
            msg.reason.clear();
            msg.manual_paused = false;
            self.revision += 1;
        }
    }

    pub(crate) fn delivery_failed(&mut self, id: &str, unknown: bool, reason: &str) {
        if let Some(is_direct) = self.messages.iter().find(|m| m.id == id).map(|m| m.direct) {
            if is_direct {
                // OPT-003：直发引导保护项明确未送达时直接移除（保留前端草稿，不污染或暂停已有队列）；
                // 结果未知时转为可见 unknown（direct=false）但不设整队 paused、不冻结兄弟项，
                // 确保既不黑洞卡死整条会话，又可由 sendState 核销或用户手动确认清理。
                if unknown {
                    if let Some(msg) = self.messages.iter_mut().find(|m| m.id == id) {
                        msg.direct = false;
                        msg.state = "unknown".into();
                        msg.reason = reason.to_owned();
                    }
                } else {
                    self.messages.retain(|m| m.id != id);
                }
                self.revision += 1;
                return;
            }
        }
        if let Some(msg) = self.messages.iter_mut().find(|m| m.id == id) {
            msg.state = if unknown { "unknown" } else { "paused" }.into();
            msg.reason = reason.to_owned();
            msg.manual_paused = false;
            self.paused = true;
            // 同步冻结其余尚未发送的排队消息及进行中的编辑原件（含原单条手动暂停项），
            // 防止后续单条操作解除 paused 或撤销编辑时顺带放行旧项或掩盖系统失败原因。
            for other in &mut self.messages {
                if other.direct {
                    continue;
                }
                if other.id != id
                    && (other.state.is_empty()
                        || other.state == "queued"
                        || (other.state == "paused" && other.manual_paused))
                {
                    let was_manual = other.manual_paused;
                    other.state = "paused".into();
                    other.manual_paused = false;
                    if was_manual || other.reason.is_empty() {
                        other.reason = "上一条消息投递失败，队列已暂停；请核对后手动重试".into();
                    }
                }
            }
            for edit in self.edits.values_mut() {
                if edit.state == "editing"
                    && edit.original.id != id
                    && (edit.original.state.is_empty()
                        || edit.original.state == "queued"
                        || (edit.original.state == "paused" && edit.original.manual_paused))
                {
                    let was_manual = edit.original.manual_paused;
                    edit.original.state = "paused".into();
                    edit.original.manual_paused = false;
                    if was_manual || edit.original.reason.is_empty() {
                        edit.original.reason =
                            "上一条消息投递失败，队列已暂停；请核对后手动重试".into();
                    }
                }
            }
            self.revision += 1;
        }
    }

    pub(crate) fn confirm_sent(&mut self, id: &str) {
        let before = self.messages.len();
        self.messages.retain(|m| m.id != id);
        if self.messages.len() != before {
            self.revision += 1;
        }
    }

    /// 经用户显式人工确认（confirmed: true）后清理送达结果未知项，解除异常阻塞。
    pub(crate) fn remove_confirmed_unknown(&mut self, id: &str) -> Result<(), ApiError> {
        let Some(pos) = self
            .messages
            .iter()
            .position(|m| m.id == id && m.state == "unknown")
        else {
            return self.remove(id);
        };
        self.messages.remove(pos);
        self.revision += 1;
        Ok(())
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

    /// 用户要求仅暂停当前这一条排队消息，队列中其余项保持正常且不设置整队级 `paused`。
    /// 整队已处于系统暂停或目标项已暂停时幂等返回 `Ok(false)`，不降级系统暂停语义并跳过写盘与广播。
    pub(crate) fn pause_item(&mut self, id: &str) -> Result<bool, ApiError> {
        let Some(msg) = self.messages.iter_mut().find(|m| !m.direct && m.id == id) else {
            return Err(ApiError::new(409, "待发送消息已不在队列中"));
        };
        if !matches!(msg.state.as_str(), "" | "queued" | "paused") {
            return Err(ApiError::new(409, "消息送达结果待核对，不能重复发送或编辑"));
        }
        if !self.paused && (msg.state.is_empty() || msg.state == "queued") {
            msg.state = "paused".into();
            msg.manual_paused = true;
            msg.reason = MANUAL_PAUSED_REASON.into();
            self.revision += 1;
            return Ok(true);
        }
        Ok(false)
    }

    /// 用户要求点击“重试”后仅恢复当前单条手动暂停消息为正常排队状态：执行中等待本轮结束，空闲时由队列循环自动派发。
    /// 绝不修改整队 `paused` 或其他条目；系统/重启/出错暂停项统一返回 409 走原有 `steerQueued` 链路。
    /// 返回 `Ok(true)` 表示发生实际状态变更；已是正常 `queued` 状态返回 `Ok(false)` 幂等跳过写盘与广播。
    pub(crate) fn resume_item(&mut self, id: &str) -> Result<bool, ApiError> {
        let Some(msg) = self.messages.iter_mut().find(|m| !m.direct && m.id == id) else {
            return Err(ApiError::new(409, "待发送消息已不在队列中"));
        };
        if !matches!(msg.state.as_str(), "" | "queued" | "paused") {
            return Err(ApiError::new(409, "消息送达结果待核对，不能重复发送或编辑"));
        }
        if msg.state == "paused" && !msg.manual_paused {
            return Err(ApiError::new(
                409,
                "该消息因异常或重启已暂停，请直接重试或引导",
            ));
        }
        if msg.state == "paused" && msg.manual_paused {
            msg.state = "queued".into();
            msg.manual_paused = false;
            msg.reason.clear();
            self.revision += 1;
            return Ok(true);
        }
        Ok(false)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn reorder(&mut self, ordered_ids: &[String]) -> Result<(), ApiError> {
        self.reorder_with_expected(None, ordered_ids)
    }

    pub(crate) fn reorder_with_expected(
        &mut self,
        expected_ids: Option<&[String]>,
        ordered_ids: &[String],
    ) -> Result<(), ApiError> {
        let visible: Vec<_> = self
            .messages
            .iter()
            .filter(|m| !m.direct && m.state != "editing")
            .collect();
        if ordered_ids.len() != visible.len() {
            return Err(ApiError::new(409, "队列内容已变化，请刷新后重试排序"));
        }
        if let Some(expected) = expected_ids
            && (expected.len() != visible.len()
                || visible.iter().zip(expected).any(|(m, id)| m.id != *id))
        {
            return Err(ApiError::new(409, "队列顺序已变化，请刷新后重试"));
        }
        // 先完整校验再重排，重复/失效标识不得改变用户原顺序。
        let unique: std::collections::HashSet<_> = ordered_ids.iter().collect();
        if unique.len() != visible.len()
            || visible.iter().any(|m| {
                !unique.contains(&m.id) || !matches!(m.state.as_str(), "" | "queued" | "paused")
            })
        {
            return Err(ApiError::new(409, "队列排序标识无效或已变化"));
        }
        let mut by_id: BTreeMap<String, QueuedMessage> = visible
            .into_iter()
            .cloned()
            .map(|m| (m.id.clone(), m))
            .collect();
        let mut next = Vec::with_capacity(ordered_ids.len());
        for id in ordered_ids {
            let Some(msg) = by_id.remove(id) else {
                return Err(ApiError::new(409, "队列排序标识无效或已变化"));
            };
            next.push(msg);
        }
        for (slot, message) in self
            .messages
            .iter_mut()
            .filter(|m| !m.direct && m.state != "editing")
            .zip(next)
        {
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
            || payload["createdAt"] != ready.created_at
        {
            return Err(ApiError::new(409, "队列消息的内容或身份已变化"));
        }
        // 用户要求参考 Codex App 的队列编辑逻辑：允许编辑某条排队消息时继续取回编辑其他排队消息，
        // 不再按会话互斥阻断；各条通过独立 editId 保留各自原位槽位与原始附件快照。
        if let Some(expected) = payload["expectedImageSources"].as_array() {
            let sources: Vec<_> = ready.payload["images"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|image| json!(crate::queue_input::image_source(image)))
                .collect();
            if expected != &sources {
                return Err(ApiError::new(409, "队列图片已变化"));
            }
        }
        if ready.compact {
            return Err(ApiError::new(400, "压缩操作不支持编辑"));
        }
        // 用户要求取回只暂停该条，后续消息可继续；保留槽位供编辑完成后按剩余原位置续发。
        let msg = ready;
        self.messages
            .iter_mut()
            .find(|m| m.id == message_id)
            .unwrap()
            .state = "editing".into();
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
        let original: Vec<_> = edit.original.payload["images"]
            .as_array()
            .into_iter()
            .flatten()
            .collect();
        let retained = payload["retainedImageSources"].as_array();
        if retained.is_some_and(|sources| {
            sources.iter().any(|source| {
                !original
                    .iter()
                    .any(|image| *source == json!(crate::queue_input::image_source(image)))
            })
        }) {
            return Err(ApiError::new(409, "保留图片的来源已变化").into());
        }
        let mut images: Vec<_> = original
            .into_iter()
            .filter(|image| {
                retained.is_none_or(|sources| {
                    sources.contains(&json!(crate::queue_input::image_source(image)))
                })
            })
            .cloned()
            .collect();
        images.extend(payload["images"].as_array().into_iter().flatten().cloned());
        updated.payload["images"] = json!(images);
        crate::validate_merged_input_images(&updated.payload)?;
        // 提交阶段快速核验图片可读性与非空内容（原生兼容文件与外部媒体附件），派发时再执行无感压缩与多模态适配。
        super::projection::validate_prompt_inputs(&updated.payload, true)?;
        updated.state = "queued".into();
        updated.reason.clear();
        updated.manual_paused = false;
        let committed_id = updated.id.clone();
        let slot = self
            .messages
            .iter_mut()
            .find(|m| m.id == updated.id && m.state == "editing")
            .ok_or_else(|| ApiError::new(409, "编辑中的消息已变化"))?;
        *slot = updated.clone();
        // 明确提交只恢复本条，原任务失败/停止留下的其他待发消息与其余并发编辑（含原手动暂停项）显式转为系统 paused 防止被顺带续发。
        if self.paused {
            for other in &mut self.messages {
                if other.direct {
                    continue;
                }
                if other.id != committed_id
                    && (other.state.is_empty()
                        || other.state == "queued"
                        || (other.state == "paused" && other.manual_paused))
                {
                    let was_manual = other.manual_paused;
                    other.state = "paused".into();
                    other.manual_paused = false;
                    if was_manual || other.reason.is_empty() {
                        other.reason = "原队列已暂停，请手动重试".into();
                    }
                }
            }
            for other_edit in self.edits.values_mut() {
                if other_edit.state == "editing"
                    && other_edit.original.id != committed_id
                    && (other_edit.original.state.is_empty()
                        || other_edit.original.state == "queued"
                        || (other_edit.original.state == "paused"
                            && other_edit.original.manual_paused))
                {
                    let was_manual = other_edit.original.manual_paused;
                    other_edit.original.state = "paused".into();
                    other_edit.original.manual_paused = false;
                    if was_manual || other_edit.original.reason.is_empty() {
                        other_edit.original.reason = "原队列已暂停，请手动重试".into();
                    }
                }
            }
            self.paused = false;
        }
        let view = updated.view(self.paused);
        let stored_result = json!({
            "ok": true, "editId": edit_id, "messageId": committed_id, "editState": "committed"
        });
        let result = json!({
            "ok": true, "editId": edit_id, "messageId": committed_id, "editState": "committed", "message": view
        });
        let edit = self.edits.get_mut(edit_id).unwrap();
        edit.state = "committed".into();
        edit.fingerprint = Some(fingerprint);
        // 已结束回执只存精简元数据，不重复保存完整 base64 图片避免 SQLite 存档膨胀。
        edit.result = stored_result;
        self.compact_edits();
        self.revision += 1;
        Ok(result)
    }

    pub(crate) fn cancel_edit(
        &mut self,
        edit_id: &str,
        payload: &Value,
    ) -> Result<Value, ApiError> {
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
            // 若编辑期间队列转为系统暂停，取消编辑还原后须同步升级为系统暂停，不得绕过系统暂停保护。
            if self.paused
                && (original.state.is_empty()
                    || original.state == "queued"
                    || (original.state == "paused" && original.manual_paused))
            {
                let was_manual = original.manual_paused;
                original.state = "paused".into();
                original.manual_paused = false;
                if was_manual || original.reason.is_empty() {
                    original.reason = "原队列已暂停，请手动重试".into();
                }
            }
            let canceled_id = original.id.clone();
            let slot = self
                .messages
                .iter_mut()
                .find(|m| m.id == original.id && m.state == "editing")
                .ok_or_else(|| ApiError::new(409, "编辑中的消息已变化"))?;
            *slot = original;
            edit.state = "canceled".into();
            edit.fingerprint = Some(fingerprint);
            edit.result = json!({ "ok": true, "editId": edit_id, "messageId": canceled_id, "editState": "canceled" });
            needs_compact = true;
        }
        let result = edit.result.clone();
        if needs_compact {
            self.compact_edits();
            self.revision += 1;
        }
        Ok(result)
    }

    pub(crate) fn dismiss_edit(&mut self, edit_id: &str) -> Result<Value, ApiError> {
        if self
            .edits
            .get(edit_id)
            .is_some_and(|e| e.state == "editing")
        {
            return Err(ApiError::new(409, "编辑尚未结束，不能清除取回草稿"));
        }
        self.edits.remove(edit_id);
        self.revision += 1;
        Ok(json!({ "ok": true, "editId": edit_id, "editState": "missing" }))
    }

    fn compact_edits(&mut self) {
        let mut ended = Vec::new();
        for (key, edit) in &mut self.edits {
            if edit.state != "editing" {
                // 已结束的编辑仅保留回执与指纹，释放原载荷中的内联图片避免持久库膨胀。
                edit.original.payload = Value::Null;
                ended.push(key.clone());
            }
        }
        if ended.len() > 64 {
            for key in ended.iter().take(ended.len().saturating_sub(64)) {
                self.edits.remove(key);
            }
        }
    }

    pub(crate) fn snapshot(&self, thread_id: &str, epoch: &str) -> Value {
        let messages: Vec<Value> = self
            .messages
            .iter()
            .filter(|m| !m.direct && m.state != "editing")
            .map(|m| m.view(self.paused))
            .collect();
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
                    "createdAt": e.original.created_at,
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
        assert!(
            queue.next_ready().is_none(),
            "失败暂停后不能继续自动发送排队消息"
        );
        assert_eq!(queue.messages[0].state, "paused");
        assert_eq!(queue.messages[1].state, "paused");
        // 同一失败轮次不重复改写人工后续操作
        assert!(!queue.pause_for_error("turn-failed", "重复调用"));

        // 编辑第一条后只恢复第一条，第二条保持 paused 不被顺带续发
        queue
            .begin_edit(
                &m1.id,
                "edit-1",
                &json!({
                    "originalText": "第一条",
                    "clientUserMessageId": "m1",
                    "createdAt": 10
                }),
            )
            .unwrap();
        let committed = queue
            .commit_edit("edit-1", &json!({"prompt": "修改后的第一条"}))
            .unwrap();
        assert!(
            committed["message"]["pausedReason"].is_null(),
            "提交后返回视图不应残留已暂停提示"
        );
        assert!(!queue.paused);
        assert_eq!(queue.next_ready().unwrap().id, m1.id);
        assert_eq!(
            queue.messages.iter().find(|m| m.id == m2.id).unwrap().state,
            "paused"
        );

        // 严格 FIFO：当队头处于 paused 时，后追加的 queued 消息不能越过队头自动发送。
        let mut fifo = AntigravityQueue::default();
        let a = fifo.enqueue(json!({"prompt":"A","clientUserMessageId":"a"}), 1);
        assert!(fifo.pause_for_error("t1", "出错暂停"));
        fifo.freeze_pending_if_paused();
        fifo.paused = false;
        let _b = fifo.enqueue(json!({"prompt":"B","clientUserMessageId":"b"}), 2);
        assert_eq!(fifo.messages[0].id, a.id);
        assert_eq!(fifo.messages[0].state, "paused");
        assert!(
            fifo.next_ready().is_none(),
            "队头 paused 必须阻塞后续 queued，严守 FIFO"
        );

        // 编辑期间遇到错误暂停，取消编辑必须恢复为 paused。
        let mut edit_pause = AntigravityQueue::default();
        let c = edit_pause.enqueue(json!({"prompt":"C","clientUserMessageId":"c"}), 3);
        edit_pause
            .begin_edit(
                &c.id,
                "e-c",
                &json!({"originalText":"C","clientUserMessageId":"c","createdAt":3}),
            )
            .unwrap();
        assert!(edit_pause.pause_for_error("t2", "出错暂停"));
        edit_pause
            .cancel_edit("e-c", &json!({"editId":"e-c"}))
            .unwrap();
        assert_eq!(edit_pause.messages[0].state, "paused");
    }

    #[test]
    fn allows_multiple_concurrent_edits_and_preserves_positions_on_commit_or_undo() {
        let mut queue = AntigravityQueue::default();
        let m1 = queue.enqueue(json!({"prompt":"第一条","clientUserMessageId":"m1"}), 10);
        let m2 = queue.enqueue(json!({"prompt":"第二条","clientUserMessageId":"m2"}), 20);
        let m3 = queue.enqueue(json!({"prompt":"第三条","clientUserMessageId":"m3"}), 30);
        // 连续取回两条，允许并存且第三条仍可执行
        queue
            .begin_edit(
                &m1.id,
                "e1",
                &json!({"originalText":"第一条","clientUserMessageId":"m1","createdAt":10}),
            )
            .unwrap();
        queue
            .begin_edit(
                &m2.id,
                "e2",
                &json!({"originalText":"第二条","clientUserMessageId":"m2","createdAt":20}),
            )
            .unwrap();
        let snap = queue.snapshot("t", "ep");
        assert_eq!(snap["queuedEdits"].as_array().unwrap().len(), 2);
        assert_eq!(snap["queuedEdits"][0]["createdAt"], 10);
        assert_eq!(snap["queuedEdits"][1]["createdAt"], 20);
        assert_eq!(snap["queuedMessages"].as_array().unwrap().len(), 1);
        assert_eq!(queue.next_ready().unwrap().id, m3.id);
        // 先提交第二条修改，再撤销取回第一条，均回到原相对位置
        queue
            .commit_edit("e2", &json!({"prompt":"第二条修改"}))
            .unwrap();
        queue.cancel_edit("e1", &json!({"editId":"e1"})).unwrap();
        let final_snap = queue.snapshot("t", "ep");
        assert_eq!(final_snap["queuedEdits"].as_array().unwrap().len(), 0);
        let msgs = final_snap["queuedMessages"].as_array().unwrap();
        let texts: Vec<_> = msgs.iter().map(|m| m["text"].as_str().unwrap()).collect();
        assert_eq!(texts, vec!["第一条", "第二条修改", "第三条"]);

        // 多条并发编辑期间发生暂停，提交一条再撤销另一条，被撤销项必须保留 paused
        let mut pq = AntigravityQueue::default();
        let pa = pq.enqueue(json!({"prompt":"A","clientUserMessageId":"pa"}), 1);
        let pb = pq.enqueue(json!({"prompt":"B","clientUserMessageId":"pb"}), 2);
        let pc = pq.enqueue(json!({"prompt":"C","clientUserMessageId":"pc"}), 3);
        pq.begin_edit(
            &pa.id,
            "ea",
            &json!({"originalText":"A","clientUserMessageId":"pa","createdAt":1}),
        )
        .unwrap();
        pq.begin_edit(
            &pb.id,
            "eb",
            &json!({"originalText":"B","clientUserMessageId":"pb","createdAt":2}),
        )
        .unwrap();
        pq.pause_for_error("turn-err", "失败暂停");
        pq.commit_edit("eb", &json!({"prompt":"B-修改"})).unwrap();
        pq.cancel_edit("ea", &json!({"editId":"ea"})).unwrap();
        assert_eq!(pq.messages[0].state, "paused", "撤销 A 必须保留暂停态");
        assert_eq!(pq.messages[1].state, "queued");
        assert_eq!(pq.messages[2].id, pc.id);
        assert_eq!(pq.messages[2].state, "paused");

        // reorder 校验 expectedMessageIds 顺序基线冲突返回 409
        let err = pq
            .reorder_with_expected(
                Some(&[pc.id.clone(), pb.id.clone(), pa.id.clone()]),
                &[pb.id.clone(), pa.id.clone(), pc.id.clone()],
            )
            .unwrap_err();
        assert_eq!(err.status_code(), 409);

        // dismiss_edit 禁止清除仍在 editing 中的项，对已 missing 项幂等返回
        let mut dq = AntigravityQueue::default();
        let dm = dq.enqueue(json!({"prompt":"D","clientUserMessageId":"dm"}), 5);
        dq.begin_edit(
            &dm.id,
            "ed",
            &json!({"originalText":"D","clientUserMessageId":"dm","createdAt":5}),
        )
        .unwrap();
        assert_eq!(dq.dismiss_edit("ed").unwrap_err().status_code(), 409);
        assert_eq!(
            dq.dismiss_edit("missing-id").unwrap()["editState"],
            "missing"
        );
    }

    #[test]
    fn single_item_manual_pause_and_resume_preserves_siblings_and_fifo() {
        let mut queue = AntigravityQueue::default();
        let m1 = queue.enqueue(json!({"prompt":"第一条","clientUserMessageId":"m1"}), 1);
        let m2 = queue.enqueue(json!({"prompt":"第二条","clientUserMessageId":"m2"}), 2);
        let c1 = queue.enqueue_compact(json!({"prompt":""}), 3);

        // 1) 仅暂停第 2 条：第 1 条仍可自动发送，且不置位整队 paused；重复暂停幂等返回 false 且不增 revision。
        assert!(queue.pause_item(&m2.id).unwrap());
        let rev_after_pause = queue.revision;
        assert!(!queue.pause_item(&m2.id).unwrap());
        assert_eq!(queue.revision, rev_after_pause);
        assert!(!queue.paused);
        assert_eq!(queue.next_ready().unwrap().id, m1.id);
        let snap1 = queue.snapshot("t", "ep");
        assert_eq!(snap1["queuedMessages"][0]["paused"], false);
        assert_eq!(snap1["queuedMessages"][0]["manualPaused"], false);
        assert!(snap1["queuedMessages"][0]["pausedReason"].is_null());
        assert_eq!(snap1["queuedMessages"][1]["paused"], true);
        assert_eq!(snap1["queuedMessages"][1]["manualPaused"], true);
        assert_eq!(
            snap1["queuedMessages"][1]["pausedReason"],
            MANUAL_PAUSED_REASON
        );

        // 2) 暂停队头第 1 条与排队压缩项：严格 FIFO 不越过队头自动发送；恢复第 1 条后重复恢复幂等。
        assert!(queue.pause_item(&m1.id).unwrap());
        assert!(queue.pause_item(&c1.id).unwrap());
        assert!(queue.next_ready().is_none());
        assert!(queue.resume_item(&m1.id).unwrap());
        let rev_after_resume = queue.revision;
        assert!(!queue.resume_item(&m1.id).unwrap());
        assert_eq!(queue.revision, rev_after_resume);
        assert!(queue.resume_item(&c1.id).unwrap());
        assert_eq!(queue.next_ready().unwrap().id, m1.id);
        let snap2 = queue.snapshot("t", "ep");
        assert_eq!(snap2["queuedMessages"][0]["manualPaused"], false);
        assert!(snap2["queuedMessages"][0]["pausedReason"].is_null());
        assert_eq!(snap2["queuedMessages"][1]["manualPaused"], true);

        // 3) 手动暂停项编辑取消保留 manual_paused，提交编辑清除 manual_paused。
        queue
            .begin_edit(
                &m2.id,
                "e-cancel",
                &json!({"originalText":"第二条","clientUserMessageId":"m2","createdAt":2}),
            )
            .unwrap();
        queue
            .cancel_edit("e-cancel", &json!({"editId":"e-cancel"}))
            .unwrap();
        assert!(queue.messages[1].manual_paused);
        assert_eq!(queue.messages[1].state, "paused");

        // 4) 系统整队暂停同步升级原手动暂停项并覆写原因；系统暂停项与缺失目标调用 resume_item/pause_item 均返回 409。
        queue.pause("收到停止请求，队列已暂停");
        assert!(!queue.messages[1].manual_paused);
        assert_eq!(queue.messages[1].reason, "收到停止请求，队列已暂停");
        assert_eq!(queue.resume_item(&m2.id).unwrap_err().status_code(), 409);
        assert_eq!(
            queue.pause_item("non-existent").unwrap_err().status_code(),
            409
        );
        assert_eq!(
            queue.resume_item("non-existent").unwrap_err().status_code(),
            409
        );

        // 5) delivery_failed 发生时同步升级正在编辑中的手动暂停原件，撤销编辑后不得残留 manual_paused。
        let mut dq = AntigravityQueue::default();
        let d1 = dq.enqueue(json!({"prompt":"发送中","clientUserMessageId":"d1"}), 1);
        let d2 = dq.enqueue(json!({"prompt":"暂停后编辑","clientUserMessageId":"d2"}), 2);
        dq.pause_item(&d2.id).unwrap();
        dq.begin_edit(
            &d2.id,
            "ed2",
            &json!({"originalText":"暂停后编辑","clientUserMessageId":"d2","createdAt":2}),
        )
        .unwrap();
        dq.mark_sending(&d1.id).unwrap();
        dq.delivery_failed(&d1.id, false, "投递失败");
        assert!(!dq.edits["ed2"].original.manual_paused);
        dq.cancel_edit("ed2", &json!({"editId":"ed2"})).unwrap();
        assert_eq!(dq.messages[1].state, "paused");
        assert!(!dq.messages[1].manual_paused);
        assert_eq!(dq.resume_item(&d2.id).unwrap_err().status_code(), 409);

        // 6) freeze_pending_if_paused 与 pause("") 同步升级 manual_paused（含编辑原件）；整队 paused 时 pause_item 不降级。
        let mut fq = AntigravityQueue::default();
        let f1 = fq.enqueue(json!({"prompt":"f1","clientUserMessageId":"f1"}), 1);
        let f2 = fq.enqueue(json!({"prompt":"f2","clientUserMessageId":"f2"}), 2);
        fq.pause_item(&f1.id).unwrap();
        fq.paused = true;
        assert_eq!(fq.snapshot("t", "ep")["queuedMessages"][1]["paused"], true);
        assert!(
            !fq.pause_item(&f2.id).unwrap(),
            "整队暂停下不得降级为 manual_paused"
        );
        fq.freeze_pending_if_paused();
        assert!(!fq.messages[0].manual_paused);
        assert_eq!(fq.messages[0].reason, "原队列已暂停，请手动重试");
        assert_eq!(fq.messages[1].state, "paused");

        let mut eq = AntigravityQueue::default();
        let e1 = eq.enqueue(json!({"prompt":"e1","clientUserMessageId":"e1"}), 1);
        eq.pause_item(&e1.id).unwrap();
        eq.pause("");
        assert!(!eq.messages[0].manual_paused);
        assert_eq!(eq.messages[0].reason, "队列已暂停，请核对后手动重试");
    }

    #[test]
    fn has_active_queue_tracks_ready_and_sending_items_while_excluding_paused_and_unknown() {
        let mut queue = AntigravityQueue::default();
        assert!(!queue.has_active_queue());

        let m1 = queue.enqueue(json!({"prompt":"第一条","clientUserMessageId":"a1"}), 1);
        let m2 = queue.enqueue(json!({"prompt":"第二条","clientUserMessageId":"a2"}), 2);
        assert!(queue.has_active_queue());

        // 队头手动暂停阻塞自动派发 -> false
        queue.pause_item(&m1.id).unwrap();
        assert!(!queue.has_active_queue());

        // 恢复队头后恢复 true；标记 sending 即使整队 paused 也为 true
        queue.resume_item(&m1.id).unwrap();
        assert!(queue.has_active_queue());
        queue.mark_sending(&m1.id).unwrap();
        queue.paused = true;
        assert!(queue.has_active_queue());

        // sending 转 unknown 且整队暂停 -> false
        queue.messages[0].state = "unknown".into();
        assert!(!queue.has_active_queue());

        // 仅编辑草稿 -> false；编辑后存在未暂停 queued -> true
        let mut edit_only = AntigravityQueue::default();
        let e1 = edit_only.enqueue(json!({"prompt":"草稿","clientUserMessageId":"e1"}), 1);
        edit_only
            .begin_edit(
                &e1.id,
                "ed1",
                &json!({"originalText":"草稿","clientUserMessageId":"e1","createdAt":1}),
            )
            .unwrap();
        assert!(!edit_only.has_active_queue());
        let _ = m2;
        edit_only.enqueue(json!({"prompt":"后续","clientUserMessageId":"e2"}), 2);
        assert!(edit_only.has_active_queue());
    }

    #[test]
    fn direct_message_is_isolated_from_visible_queue_and_promotes_cleanly() {
        let mut queue = AntigravityQueue::default();
        let visible = queue.enqueue(json!({"prompt":"可见排队","clientUserMessageId":"v1"}), 1);
        let direct = queue
            .enqueue_direct(json!({"prompt":"隐藏直发","clientUserMessageId":"d1"}), 2)
            .unwrap();
        assert!(direct.direct);

        // 1) direct 项对可见快照、队头自动派发、单条暂停/重排均不可见
        let snap = queue.snapshot("t", "ep");
        assert_eq!(snap["queuedMessages"].as_array().unwrap().len(), 1);
        assert_eq!(snap["queuedMessages"][0]["id"], visible.id);
        assert_eq!(queue.next_ready().unwrap().id, visible.id);
        assert!(queue.ready_by_id(&direct.id).is_err());
        assert_eq!(queue.pause_item(&direct.id).unwrap_err().status_code(), 409);
        assert_eq!(queue.remove(&direct.id).unwrap_err().status_code(), 404);

        // 2) direct 项允许内部 mark_sending；明确未送达直接移除且不暂停可见队列
        queue.mark_sending(&direct.id).unwrap();
        queue.delivery_failed(&direct.id, false, "未发出");
        assert!(!queue.paused, "direct 明确未送达不得暂停可见队列");
        assert_eq!(queue.messages.len(), 1);
        assert_eq!(queue.messages[0].id, visible.id);
        assert_eq!(queue.messages[0].state, "queued");

        // 3) 未知结果转为可见 unknown（不暂停可见兄弟项，杜绝僵尸死锁），阻塞并发直发与 enqueue_checked_unpausing，且可经人工确认清理
        let direct_unknown = queue
            .enqueue_direct(json!({"prompt":"未知直发","clientUserMessageId":"d2"}), 3)
            .unwrap();
        assert!(!queue.has_active_queue() || queue.messages[0].state == "queued");
        queue.mark_sending(&direct_unknown.id).unwrap();
        // 暂将 visible 暂停，验证 direct + sending 不让 has_active_queue 返回 true
        queue.pause_item(&visible.id).unwrap();
        assert!(
            !queue.has_active_queue(),
            "隐藏 direct + sending 不得算作活跃可见队列"
        );
        queue.resume_item(&visible.id).unwrap();
        queue.delivery_failed(&direct_unknown.id, true, "连接断开");
        assert!(
            !queue.paused,
            "direct 落入 unknown 不得设置整队 paused 冻结兄弟项"
        );
        let snap_unknown = queue.snapshot("t", "ep");
        assert_eq!(snap_unknown["queuedMessages"].as_array().unwrap().len(), 2);
        assert_eq!(
            snap_unknown["queuedMessages"][1]["remoteDeliveryState"],
            "outcome-unknown"
        );
        assert_eq!(
            queue
                .enqueue_checked_unpausing(
                    json!({"prompt":"重复普通入队","clientUserMessageId":"d2"}),
                    4
                )
                .err()
                .expect("同 ID 命中 unknown 必须返回 409 防重发")
                .status_code(),
            409
        );
        assert_eq!(
            queue
                .enqueue_direct(json!({"prompt":"重复直发","clientUserMessageId":"d3"}), 4)
                .err()
                .expect("存在未确认项时必须拒绝并发直发")
                .status_code(),
            409
        );
        queue.remove_confirmed_unknown(&direct_unknown.id).unwrap();
        assert_eq!(
            queue.snapshot("t", "ep")["queuedMessages"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // 4) recover() 对 direct + sending 转可见 unknown 且不暂停兄弟项；
        // 对尚未进入 sending 的 direct + queued 保护项直接清理，绝不遗留不可见僵尸项。
        let direct_queued_crash = queue
            .enqueue_direct(
                json!({"prompt":"派发前崩溃","clientUserMessageId":"d-pre"}),
                5,
            )
            .unwrap();
        assert!(direct_queued_crash.direct);
        assert_eq!(direct_queued_crash.state, "queued");
        queue.recover();
        assert!(
            queue
                .messages
                .iter()
                .all(|m| m.id != direct_queued_crash.id),
            "未进入 sending 的 direct 保护项在重启 recover() 后必须被彻底清理"
        );
        assert!(
            !queue.paused,
            "清理未进入 sending 的 direct 项不得暂停可见兄弟项"
        );

        let direct_restart = queue
            .enqueue_direct(
                json!({"prompt":"重启中断","clientUserMessageId":"d-rst"}),
                5,
            )
            .unwrap();
        queue.mark_sending(&direct_restart.id).unwrap();
        queue.recover();
        assert!(!queue.paused, "direct 重启恢复不得暂停可见兄弟项");
        assert_eq!(queue.messages[0].state, "queued");
        assert_eq!(queue.messages[1].state, "unknown");
        assert!(!queue.messages[1].direct);
        queue.confirm_sent(&direct_restart.id);

        // 5) 异步准备遇受限态可原子翻转为可见正常排队项，且冻结原暂停兄弟项并清零整队 paused
        queue.paused = true;
        let direct_promote = queue
            .enqueue_direct(json!({"prompt":"需降级入队","clientUserMessageId":"d4"}), 6)
            .unwrap();
        queue.mark_sending(&direct_promote.id).unwrap();
        let promoted = queue.promote_direct_to_queued(&direct_promote.id).unwrap();
        assert!(!promoted.direct);
        assert_eq!(promoted.state, "queued");
        assert!(
            !queue.paused,
            "晋升后整队 paused 必须清零避免晋升项与视图矛盾"
        );
        assert_eq!(
            queue.messages[0].state, "paused",
            "原暂停队列中的兄弟项应被显式冻结"
        );
        let after_promote = queue.snapshot("t", "ep");
        assert_eq!(after_promote["queuedMessages"].as_array().unwrap().len(), 2);
        assert_eq!(after_promote["queuedMessages"][1]["id"], direct_promote.id);
    }

    #[test]
    fn recover_restores_legacy_editing_items_to_visible_paused_state() {
        let mut queue = AntigravityQueue::default();
        let m1 = queue.enqueue(
            json!({"prompt":"旧编辑项","clientUserMessageId":"legacy-e1"}),
            1,
        );
        let m2 = queue.enqueue(
            json!({"prompt":"后续排队","clientUserMessageId":"legacy-q2"}),
            2,
        );
        queue
            .begin_edit(
                &m1.id,
                "legacy-edit",
                &json!({"originalText":"旧编辑项","clientUserMessageId":"legacy-e1","createdAt":1}),
            )
            .unwrap();
        let rev_before = queue.revision;
        queue.recover();
        assert!(
            queue.revision > rev_before,
            "恢复旧 editing 项必须推进 revision"
        );
        assert_eq!(queue.messages[0].state, "paused");
        assert!(!queue.messages[0].manual_paused);
        assert_eq!(queue.messages[1].id, m2.id);
        assert_eq!(queue.messages[1].state, "queued");
        assert_eq!(queue.edits["legacy-edit"].state, "canceled");
        let snap = queue.snapshot("t", "ep");
        assert_eq!(snap["queuedMessages"].as_array().unwrap().len(), 2);
        assert_eq!(snap["queuedEdits"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn enqueue_checked_unpausing_handles_conflict_idempotency_and_unpause_freezing() {
        let mut queue = AntigravityQueue::default();
        let queued_sibling = queue.enqueue(
            json!({"prompt":"未发兄弟","clientUserMessageId":"q-sib"}),
            1,
        );
        let manual_sibling = queue.enqueue(
            json!({"prompt":"手动暂停兄弟","clientUserMessageId":"q-man"}),
            2,
        );
        let editing_sibling = queue.enqueue(
            json!({"prompt":"编辑中兄弟","clientUserMessageId":"q-ed"}),
            3,
        );
        queue.pause_item(&manual_sibling.id).unwrap();
        queue
            .begin_edit(
                &editing_sibling.id,
                "edit-sib",
                &json!({"originalText":"编辑中兄弟","clientUserMessageId":"q-ed","createdAt":3}),
            )
            .unwrap();
        let direct_item = queue
            .enqueue_direct(json!({"prompt":"隐藏直发","clientUserMessageId":"d-1"}), 4)
            .unwrap();
        queue.paused = true;
        let rev_before_reject = queue.revision;

        // 1) 同 ID 命中 direct 保护项返回 409 after_admission，不解暂停、不冻结兄弟项、不推进 revision
        let err = queue
            .enqueue_checked_unpausing(
                json!({"prompt":"重复直发","clientUserMessageId":direct_item.id}),
                5,
            )
            .err()
            .expect("同 ID 命中 direct 项必须返回 409");
        assert_eq!(err.status_code(), 409);
        assert_eq!(err.error_payload(false)["outcomeUnknown"], true);
        assert!(queue.paused);
        assert_eq!(queue.messages[0].state, "queued");
        assert!(queue.messages[1].manual_paused);
        assert_eq!(queue.revision, rev_before_reject);

        // 2) 同 ID 命中已有可见 queued 项幂等返回原项，不解暂停、不推进 revision
        let idem = queue
            .enqueue_checked_unpausing(
                json!({"prompt":"幂等重试","clientUserMessageId":queued_sibling.id}),
                6,
            )
            .unwrap();
        assert_eq!(idem.id, queued_sibling.id);
        assert!(queue.paused);
        assert_eq!(queue.revision, rev_before_reject);

        // 3) 同 ID 命中 sending 项返回 409 after_admission，不改写整队 paused 与兄弟项状态
        let sending_item = queue.enqueue(json!({"prompt":"发送中","clientUserMessageId":"s-1"}), 7);
        queue.mark_sending(&sending_item.id).unwrap();
        let rev_before_sending_err = queue.revision;
        let sending_err = queue
            .enqueue_checked_unpausing(
                json!({"prompt":"重复发送中","clientUserMessageId":"s-1"}),
                8,
            )
            .err()
            .expect("同 ID 命中 sending 项必须返回 409");
        assert_eq!(sending_err.status_code(), 409);
        assert_eq!(sending_err.error_payload(false)["outcomeUnknown"], true);
        assert!(queue.paused);
        assert_eq!(queue.revision, rev_before_sending_err);

        // 4) 全新 ID 在整队 paused 下入队：冻结原 queued/manual_paused 兄弟与编辑原件，清零 paused 并入队新项
        let fresh = queue
            .enqueue_checked_unpausing(
                json!({"prompt":"全新入队","clientUserMessageId":"new-1"}),
                9,
            )
            .unwrap();
        assert_eq!(fresh.id, "new-1");
        assert_eq!(fresh.state, "queued");
        assert!(!queue.paused, "新项校验通过入队后必须清零整队 paused");
        assert_eq!(queue.messages[0].state, "paused");
        assert!(!queue.messages[0].manual_paused);
        assert_eq!(queue.messages[0].reason, "原队列已暂停，请手动重试");
        assert_eq!(queue.messages[1].state, "paused");
        assert!(!queue.messages[1].manual_paused);
        assert_eq!(queue.messages[1].reason, "原队列已暂停，请手动重试");
        assert_eq!(queue.edits["edit-sib"].original.state, "paused");
        assert!(!queue.edits["edit-sib"].original.manual_paused);
        assert_eq!(
            queue.edits["edit-sib"].original.reason,
            "原队列已暂停，请手动重试"
        );
        assert!(queue.revision > rev_before_sending_err);

        // 5) 未暂停状态下全新入队正常追加，不影响已有项
        let rev_before_normal = queue.revision;
        let normal = queue
            .enqueue_checked_unpausing(
                json!({"prompt":"正常追加","clientUserMessageId":"new-2"}),
                10,
            )
            .unwrap();
        assert_eq!(normal.id, "new-2");
        assert_eq!(normal.state, "queued");
        assert!(!queue.paused);
        assert_eq!(queue.revision, rev_before_normal + 1);
    }
}
