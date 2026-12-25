//! 网页待发送队列与 Claude 已受理内容分开保存；只在实际投递时进入同一个原生会话。
use super::*;
use crate::item_ref::PayloadRef;
use crate::queue_input::publish_queue_changed;
use std::collections::HashSet;

/// 只在一次主会话历史投影内使用。工具收到原生结果才算返回，任务转入后台不必等后台任务退出。
#[derive(Default)]
pub(super) struct ReplyEvidence<'a> {
    /// CLI 正在执行的这一轮收下的消息。执行中的引导会并进同一轮，回复只记在最后一条引导名下，
    /// 所以前面的消息要跟着一起算完成，否则排队的消息会一直等下去（用户要求引导完成后队列自然续发）。
    run: Vec<&'a str>,
    /// 这一轮最后收下的那条在原生记录里的 uuid。
    last_input: &'a str,
    open_tools: HashSet<&'a str>,
    pub(super) completed: HashSet<&'a str>,
}

impl<'a> ReplyEvidence<'a> {
    pub(super) fn can_confirm(frame: &Value, generation: &str) -> bool {
        // 只读历史不代表原生连接已空闲；执行、审批、缺少实时状态时也不为队列扫描工具或回复。
        let status = &frame["native_status"];
        !generation.starts_with("native-history-")
            && frame["subagentReadOnly"] != true
            && status["tempo"] == "idle"
            && matches!(status["state"].as_str(), Some("idle" | "done" | "ended"))
            && status["needs"].is_null()
            && (status["outcome"].is_null()
                || status["outcome"] == "completed"
                || status["outcome"] == "success")
            && frame["requests"]
                .as_object()
                .is_some_and(|requests| requests.is_empty())
    }

    /// 收到一条用户消息。`joins_run` 表示它是执行中的引导，并进了正在执行的这一轮。
    pub(super) fn begin_input(
        &mut self,
        native_user: &'a str,
        client: Option<&'a str>,
        joins_run: bool,
    ) {
        self.last_input = native_user;
        self.open_tools.clear();
        if !joins_run {
            self.run.clear();
        }
        self.run.extend(client);
    }

    pub(super) fn observe(&mut self, native_user: &str, row: &'a Value) {
        if native_user != self.last_input {
            return;
        }
        let message = &row["message"];
        let assistant = row["type"] == "assistant";
        let mut has_text = false;
        let mut tool_result = false;
        for part in message["content"].as_array().into_iter().flatten() {
            match part["type"].as_str() {
                Some("tool_use") if assistant => {
                    self.open_tools.insert(part["id"].as_str().unwrap_or(""));
                }
                Some("tool_result") if !assistant => {
                    tool_result = true;
                    if let Some(id) = part["tool_use_id"].as_str().filter(|id| !id.is_empty()) {
                        self.open_tools.remove(id);
                    }
                }
                Some("text") if assistant => {
                    has_text |= part["text"].as_str().is_some_and(|s| !s.trim().is_empty());
                }
                _ => {}
            }
        }
        if !assistant && !tool_result {
            return;
        }
        // end_turn 也会出现在单独的思考块上。只认可沿真实父链归属本轮的最终正文；
        // 同轮后续模型输出或工具活动会取代这份证据，不把它当作通用的 _nativeDone。
        if assistant
            && has_text
            && self.open_tools.is_empty()
            && message["model"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s != "<synthetic>")
            && row["isApiErrorMessage"] != true
            && matches!(
                message["stop_reason"].as_str(),
                Some("end_turn" | "stop_sequence")
            )
            && !native_user.is_empty()
            && row["nativeReplyTo"] == native_user
        {
            self.completed.extend(&self.run);
        } else {
            self.completed.retain(|client| !self.run.contains(client));
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct RemoteQueue {
    pub(super) messages: Vec<Message>,
    pub(super) edits: BTreeMap<String, Edit>,
    accepted: BTreeMap<String, String>,
    // 旧版按等待时长结束的记录不具有“未送达”证据，保留落盘字段但不再用于失败判定或自动重发。
    abandoned: BTreeMap<String, u64>,
    pub(super) revision: u64,
    pub(super) paused: bool,
    // 记录最近一次已触发自动暂停的失败轮次 ID：避免同一失败轮次在用户人工解除后反复重新暂停，
    // 同时确保任何新的失败轮次（即使非本队列启动）都立即暂停后续排队消息。
    #[serde(default)]
    paused_error_turn_id: Option<String>,
    awaiting_turn: Option<String>,
    awaiting_started: bool,
    // 压缩已交给 CLI 后等待同一命令的终态；短暂 idle 不能让后续消息越过压缩。
    awaiting_compaction: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Message {
    id: String,
    payload: Value,
    #[serde(default)]
    compact: bool,
    created_at: u64,
    device_id: String,
    key_id: String,
    pub(super) state: String,
    // 直接发送的在途/未知记录仅用于核对原回执；只有原生明确忙碌后才成为可见等待项。
    #[serde(default)]
    direct: bool,
    // 用户点击“引导”后即使首次投递被版本错位 deferred，也必须保留 nextTurn 语义，
    // 不能在稍后自动续发时退化成普通消息。
    #[serde(default)]
    steer: bool,
    #[serde(default)]
    reason: String,
    // 用户要求支持仅暂停/恢复单条排队消息，与整队系统/重启暂停区分（旧存档缺省为 false）。
    #[serde(default)]
    manual_paused: bool,
    #[serde(default)]
    native_intent: Option<Value>,
    // 历史编辑仅复用直接发送的在途回执；定位由后端核对生成，不接收网页指定的原生路径。
    #[serde(default)]
    native_edit: Option<Value>,
    // 每次实际派发使用单独的原生命令身份，先持久保存；旧尝试的迟到结果不能确认手动重试。
    #[serde(default)]
    native_command_id: Option<String>,
    // 进入 sending（开始派发）或 unknown（结果未知）的时刻，用于判定迟迟没有原生接收记录的消息已不会再送达；
    // 旧存档里没有该字段时为 0，按创建时间计。
    #[serde(default)]
    since: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Edit {
    original: Message,
    state: String,
    fingerprint: Option<String>,
    result: Value,
}

/// 架构收敛（OPT-003 方案 B / R3-3）：手动引导准入前的队列事务回滚快照。
#[derive(Clone)]
struct SteerAdmissionRollback {
    message_id: String,
    prev_state: String,
    prev_manual_paused: bool,
    prev_reason: String,
    prev_device_id: String,
    prev_key_id: String,
    prev_since: u64,
    prev_steer: bool,
    prev_paused: bool,
    prev_awaiting_turn: Option<String>,
    prev_awaiting_started: bool,
    /// 仅记录本次准入由 `freeze_other_queued_if_paused` 实际冻结的条目：(id, prev_state, prev_manual_paused, prev_reason, frozen_reason)。
    frozen_siblings: Vec<(String, String, bool, String, String)>,
    frozen_edits: Vec<(String, String, bool, String, String)>,
}

fn fingerprint(payload: &Value) -> String {
    elves_core::sha256_hex(&serde_json::to_string(payload).unwrap_or_default())
}

fn required<'a>(payload: &'a Value, key: &str) -> anyhow::Result<&'a str> {
    payload[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| error(400, format!("缺少 {key}")))
}

impl Message {
    fn view(&self, paused: bool) -> Value {
        crate::queue_input::build_queued_message_view(crate::queue_input::QueuedMessageViewInput {
            id: &self.id,
            payload: &self.payload,
            compact: self.compact,
            created_at: self.created_at,
            state: &self.state,
            manual_paused: self.manual_paused,
            reason: &self.reason,
            queue_paused: paused,
        })
    }
}

impl crate::queue_edit::QueuedEditMessage for Message {
    crate::impl_queued_edit_message_fields!(
        is_direct: |s| s.direct,
        apply_committed_payload: |s, payload| {
            s.payload = payload;
            s.state = "queued".into();
            s.reason.clear();
            s.manual_paused = false;
        },
        render_view: |s, queue_paused| {
            s.view(queue_paused)
        },
    );
}

impl crate::queue_input::QueueMessageAccess for Message {
    fn as_queue_message_mut(&mut self) -> crate::queue_input::QueueMessageMut<'_> {
        crate::queue_input::QueueMessageMut {
            direct: self.direct,
            state: &mut self.state,
            manual_paused: &mut self.manual_paused,
            reason: &mut self.reason,
            since: Some(&mut self.since),
        }
    }
}

impl crate::queue_input::QueueEditAccess for Edit {
    type Message = Message;

    fn as_queue_edit_mut(&mut self) -> (&mut String, &mut Self::Message) {
        (&mut self.state, &mut self.original)
    }
}

impl crate::queue_edit::QueuedEditStore for RemoteQueue {
    type Message = Message;

    crate::impl_queued_edit_store_common!();

    fn put_edit(
        &mut self,
        edit_id: &str,
        record: crate::queue_edit::QueuedEditRecord<Self::Message>,
    ) {
        self.edits.insert(
            edit_id.to_owned(),
            Edit {
                original: record.original,
                state: record.state,
                fingerprint: record.fingerprint,
                result: record.result,
            },
        );
    }

    fn remove_edit(&mut self, edit_id: &str) -> bool {
        self.edits.remove(edit_id).is_some()
    }

    fn validate_committed_payload(&self, edited_payload: &Value) -> anyhow::Result<()> {
        validate_input_content(edited_payload)
    }

    fn on_edit_committed(&mut self, _thread_id: &str, committed_message_id: &str) {
        if self.paused {
            // 用户再次发送只授权这条编辑稿；原任务失败/停止留下的其他消息与其余并发编辑继续保持暂停。
            self.freeze_other_queued_if_paused(committed_message_id);
            self.paused = false;
        }
    }

    fn normalize_canceled_message(&self, _thread_id: &str, message: &mut Self::Message) {
        // 取消编辑必须保留原暂停状态；若编辑期间队列转为系统暂停，还原后的待发项（含原手动暂停项）须同步升级为系统暂停。
        crate::queue_edit::normalize_paused_canceled_message(self.paused, true, message);
    }
}

impl RemoteQueue {
    pub(super) fn has_messages(&self) -> bool {
        !self.messages.is_empty()
    }
    pub(super) fn is_awaiting_compaction(&self) -> bool {
        self.awaiting_compaction.is_some()
    }
    // 用户要求优先事项“状态优先”排序在会话处理排队消息的轮次切换空窗期不跳位：
    // 原生队列非空或复用 recent_priority::has_active_visible_queue 判定为活跃队列时返回 true。
    pub(super) fn has_active_queue(&self, native_queued: &[Value]) -> bool {
        !native_queued.is_empty()
            || crate::recent_priority::has_active_visible_queue(
                self.paused,
                self.messages
                    .iter()
                    .filter(|m| !m.direct)
                    .map(|m| m.state.as_str()),
                false,
            )
    }

    pub(super) fn observe_compaction(&mut self, control: &Value) {
        let confirmed: Vec<_> = self
            .messages
            .iter()
            .filter(|message| {
                message.compact && matches!(message.state.as_str(), "sending" | "unknown")
            })
            .filter_map(|message| {
                let id = message.native_command_id.as_deref()?;
                let event = control["compactionEvents"]
                    .as_array()
                    .and_then(|events| events.iter().find(|event| event["id"] == id));
                let command = control["commands"].as_array().and_then(|commands| {
                    commands
                        .iter()
                        .find(|command| command["id"] == id && command["name"] == "compact")
                });
                // pending 只是发送前意图；只有相同尝试的原生执行或完成证据可以解除未知状态。
                (event.is_some_and(|event| {
                    matches!(
                        event["status"].as_str(),
                        Some("inProgress" | "completed" | "failed" | "interrupted")
                    )
                }) || command.is_some_and(|command| {
                    matches!(command["state"].as_str(), Some("running" | "completed"))
                }))
                .then(|| {
                    (
                        message.id.clone(),
                        id.to_owned(),
                        fingerprint(&message.payload),
                    )
                })
            })
            .collect();
        for (message_id, command_id, hash) in confirmed {
            self.messages.retain(|message| message.id != message_id);
            self.accepted.insert(message_id, hash);
            self.awaiting_compaction = Some(command_id);
            self.revision += 1;
        }
        let Some(id) = self.awaiting_compaction.as_deref() else {
            return;
        };
        let event = control["compactionEvents"]
            .as_array()
            .and_then(|events| events.iter().find(|event| event["id"] == id));
        let command = control["commands"]
            .as_array()
            .and_then(|commands| commands.iter().find(|command| command["id"] == id));
        let state = event
            .and_then(|event| event["status"].as_str())
            .or_else(|| command.and_then(|command| command["state"].as_str()));
        match state {
            Some("completed") => self.awaiting_compaction = None,
            Some("failed" | "interrupted" | "cancelled" | "canceled") => {
                self.awaiting_compaction = None;
                self.pause();
            }
            _ => {}
        }
    }

    pub(super) fn pause(&mut self) {
        self.pause_with_reason("队列已暂停，请核对后手动重试");
    }

    fn pause_with_reason(&mut self, reason: &str) {
        self.paused = true;
        // 统一将尚未发送的排队消息（含原单条手动暂停项）与并发编辑原件显式标为系统暂停，
        // 避免后续直接发送、单条引导或撤销编辑时顺带放行旧消息，也不得掩盖真实系统暂停原因。
        crate::queue_input::freeze_pending_messages_and_edits(
            &mut self.messages,
            self.edits.values_mut(),
            reason,
        );
        self.revision += 1;
    }

    fn freeze_other_queued_if_paused(
        &mut self,
        excluded_id: &str,
    ) -> (
        Vec<(String, String, bool, String, String)>,
        Vec<(String, String, bool, String, String)>,
    ) {
        let mut frozen_siblings = Vec::new();
        let mut frozen_edits = Vec::new();
        if !self.paused {
            return (frozen_siblings, frozen_edits);
        }
        for message in &mut self.messages {
            if message.id != excluded_id
                && !message.direct
                && (message.state == "queued"
                    || (message.state == "paused" && message.manual_paused))
            {
                let prev_state = message.state.clone();
                let was_manual = message.manual_paused;
                let prev_reason = message.reason.clone();
                message.state = "paused".into();
                message.manual_paused = false;
                if was_manual || message.reason.is_empty() {
                    message.reason = "原队列已暂停，请手动重试".into();
                }
                frozen_siblings.push((
                    message.id.clone(),
                    prev_state,
                    was_manual,
                    prev_reason,
                    message.reason.clone(),
                ));
            }
        }
        for (edit_id, edit) in &mut self.edits {
            if edit.state == "editing"
                && edit.original.id != excluded_id
                && !edit.original.direct
                && (edit.original.state == "queued"
                    || (edit.original.state == "paused" && edit.original.manual_paused))
            {
                let prev_state = edit.original.state.clone();
                let was_manual = edit.original.manual_paused;
                let prev_reason = edit.original.reason.clone();
                edit.original.state = "paused".into();
                edit.original.manual_paused = false;
                if was_manual || edit.original.reason.is_empty() {
                    edit.original.reason = "原队列已暂停，请手动重试".into();
                }
                frozen_edits.push((
                    edit_id.clone(),
                    prev_state,
                    was_manual,
                    prev_reason,
                    edit.original.reason.clone(),
                ));
            }
        }
        (frozen_siblings, frozen_edits)
    }

    /// 架构收敛（OPT-003 方案 B / R3-3）：捕获手动引导准入前的完整可回滚快照（不含未实际冻结的兄弟项）。
    fn snapshot_for_steer_rollback(
        &self,
        message_id: &str,
        restore_steer: Option<bool>,
    ) -> Option<SteerAdmissionRollback> {
        let target = self.messages.iter().find(|m| m.id == message_id)?;
        Some(SteerAdmissionRollback {
            message_id: message_id.to_owned(),
            prev_state: target.state.clone(),
            prev_manual_paused: target.manual_paused,
            prev_reason: target.reason.clone(),
            prev_device_id: target.device_id.clone(),
            prev_key_id: target.key_id.clone(),
            prev_since: target.since,
            prev_steer: restore_steer.unwrap_or(target.steer),
            prev_paused: self.paused,
            prev_awaiting_turn: self.awaiting_turn.clone(),
            prev_awaiting_started: self.awaiting_started,
            frozen_siblings: Vec::new(),
            frozen_edits: Vec::new(),
        })
    }

    /// 架构收敛（OPT-003 方案 B / R3-3）：在手动引导被对端实时受限预检（409 STEER_RESTRICTED，明确未发出）拒绝时，
    /// 仅恢复未被 `.await` 期间后台快照（如轮次报错或 native_draft）覆盖的准入变更：
    /// - 若 `.await` 期间已触发新系统暂停（`self.paused == true`），严禁解封兄弟项/草稿/整队暂停；
    /// - 若 `.await` 期间 `awaiting_turn` 已被结算清空或改写，严禁复活过期旧锚点。
    fn rollback_restricted_steer(&mut self, rollback: &SteerAdmissionRollback) {
        let paused_during_await = self.paused;
        if let Some(m) = self
            .messages
            .iter_mut()
            .find(|m| m.id == rollback.message_id)
        {
            if m.state == "sending" {
                if paused_during_await {
                    m.state = "paused".into();
                    m.manual_paused = false;
                    m.reason = "队列已暂停，请核对后手动重试".into();
                } else {
                    m.state = rollback.prev_state.clone();
                    m.manual_paused = rollback.prev_manual_paused;
                    m.reason = rollback.prev_reason.clone();
                }
                m.device_id = rollback.prev_device_id.clone();
                m.key_id = rollback.prev_key_id.clone();
                m.since = rollback.prev_since;
            }
            m.steer = rollback.prev_steer;
        }
        if !paused_during_await {
            for (sid, sstate, smanual, sreason, frozen_reason) in &rollback.frozen_siblings {
                if let Some(sibling) = self.messages.iter_mut().find(|m| m.id == *sid)
                    && sibling.state == "paused"
                    && !sibling.manual_paused
                    && sibling.reason == *frozen_reason
                {
                    sibling.state = sstate.clone();
                    sibling.manual_paused = *smanual;
                    sibling.reason = sreason.clone();
                }
            }
            for (edit_id, ostate, omanual, oreason, frozen_reason) in &rollback.frozen_edits {
                if let Some(edit) = self.edits.get_mut(edit_id)
                    && edit.state == "editing"
                    && edit.original.state == "paused"
                    && !edit.original.manual_paused
                    && edit.original.reason == *frozen_reason
                {
                    edit.original.state = ostate.clone();
                    edit.original.manual_paused = *omanual;
                    edit.original.reason = oreason.clone();
                }
            }
            self.paused = rollback.prev_paused;
        }
        if self.awaiting_turn.as_deref() == Some(rollback.message_id.as_str()) {
            if paused_during_await {
                self.awaiting_turn = None;
                self.awaiting_started = false;
            } else {
                self.awaiting_turn = rollback.prev_awaiting_turn.clone();
                self.awaiting_started = rollback.prev_awaiting_started;
            }
        }
    }

    pub(super) fn changed(&mut self) {
        self.revision += 1;
    }

    pub(super) fn observe_turns<T: std::borrow::Borrow<Value>>(
        &mut self,
        turns: &[T],
        status: &Value,
    ) {
        // 无论是否正在等待本队列派发的轮次，只要最新一轮报错失败且存在队列消息（含编辑中槽位），
        // 必须立即暂停队列并锚定该失败轮次 ID，既防止把报错当作正常回复续发，也避免编辑提交后永久卡死。
        if let Some(last) = turns.last().map(std::borrow::Borrow::borrow)
            && (last["status"] == "failed" || !last["error"].is_null())
        {
            let last_id = last["id"].as_str().map(str::to_owned);
            let has_queue_entries = self.messages.iter().any(|m| !m.direct);
            if has_queue_entries && last_id.is_some() && self.paused_error_turn_id != last_id {
                self.paused_error_turn_id = last_id;
                self.awaiting_turn = None;
                self.awaiting_started = false;
                self.pause_with_reason("上一轮执行出错，队列已暂停；请核对后手动重试");
                return;
            }
        }
        let Some(client) = self.awaiting_turn.as_deref() else {
            return;
        };
        let Some(index) = turns.iter().position(|t| t.borrow()["id"] == client) else {
            return;
        };
        let turn = turns[index].borrow();
        // 用户要求引导完成后队列自然续发：CLI 可能把完成回执记在后续提示轮次。
        // 同一顺序历史中后续轮次已完成，也确认此前受理请求结束；不按提示文案识别，不解除既有暂停。
        if let Some(ended) = turns[index..]
            .iter()
            .map(std::borrow::Borrow::borrow)
            .find(|turn| {
                elves_protocol_types::TurnRef::new(turn).native_done()
                    || turn["status"] == "failed"
                    || !turn["error"].is_null()
            })
        {
            self.awaiting_turn = None;
            // 原生中断或带错误终态均不能当作正常回复续发；必须保持暂停并暂停尚未发送的排队项。
            let ended_with_error = ended["status"] == "failed" || !ended["error"].is_null();
            if (matches!(ended["status"].as_str(), Some("interrupted" | "failed"))
                || !ended["error"].is_null()
                || elves_protocol_types::TurnRef::new(ended).native_ended_without_reply())
                && !self.paused
            {
                // 接收后被原生结束且没有回复或发生错误时停止自动续发；下一条用户主动发送仍按真实空闲状态直接投递。
                if ended_with_error {
                    self.paused_error_turn_id = ended["id"].as_str().map(str::to_owned);
                    self.pause_with_reason("上一轮执行出错，队列已暂停；请核对后手动重试");
                } else {
                    self.pause_with_reason(
                        "上一轮已中断或未生成回复，队列已暂停；请核对后手动重试",
                    );
                }
            }
        } else if matches!(status["tempo"].as_str(), Some("active" | "blocked")) {
            self.awaiting_started = true;
        } else if self.awaiting_started
            && status["tempo"] == "idle"
            && turn["status"] == "interrupted"
        {
            // 原版 CLI 也可能停止当前轮次；只有真正完成才能自动续发，原生中断后保留暂停。
            self.awaiting_turn = None;
            self.pause_with_reason("上一轮已中断，队列已暂停；请核对后手动重试");
        }
    }

    pub(super) fn observe_final_reply(&mut self, completed: &HashSet<&str>) {
        // 主会话可能不写 turn_duration。只核对所等输入自身的最终正文和同一快照的空闲状态；
        // 不借用后续轮次的 end_turn，不解除暂停，也不重置正在核对的派发。
        if self
            .awaiting_turn
            .as_deref()
            .is_some_and(|id| completed.contains(id))
        {
            self.awaiting_turn = None;
            self.awaiting_started = false;
        }
    }

    fn compact(&mut self) {
        // 编辑结束只保留结果和指纹；图片不在编辑回执中重复保存，最多保留 MAX_COMPLETED_QUEUE_EDITS 个已结束编辑。
        crate::queue_edit::compact_edits_map(
            &mut self.edits,
            |edit| edit.state.as_str(),
            |edit| edit.original.payload = Value::Null,
        );
        while self.accepted.len() > 4096 {
            self.accepted.pop_first();
        }
    }

    pub(super) fn remember_intent(&mut self, intent: &Value) {
        if let Some(message) = self
            .messages
            .iter_mut()
            .find(|m| intent["clientUserMessageId"] == m.id && m.state == "sending")
        {
            message.native_intent = Some(intent.clone());
        }
    }

    pub(super) fn pause_for_version_recovery(&mut self, reason: &str) {
        let Some(reason) = (match reason {
            "native_draft" => Some("Claude 终端有未发送草稿，请先处理后重试"),
            "interaction_unknown" => Some("无法确认 Claude 原生输入状态，请在原生终端核对后重试"),
            _ => None,
        }) else {
            return;
        };
        let mut changed = false;
        for message in &mut self.messages {
            // 有原生派发意图的消息仍需核对送达结果，不能因版本提示覆盖成可重试暂停；
            // 原单条手动暂停项同步升级为系统暂停，确保展示真实版本恢复原因。
            if !message.direct
                && message.native_intent.is_none()
                && (matches!(message.state.as_str(), "queued" | "sending" | "unknown")
                    || (message.state == "paused" && message.manual_paused))
            {
                message.state = "paused".into();
                message.manual_paused = false;
                message.reason = reason.into();
                changed = true;
            }
        }
        // 同步升级进行中编辑的原件（含原手动暂停项），避免取消编辑后掩盖真实版本恢复暂停原因。
        for edit in self.edits.values_mut() {
            if edit.state == "editing"
                && !edit.original.direct
                && edit.original.native_intent.is_none()
                && (edit.original.state == "queued"
                    || (edit.original.state == "paused" && edit.original.manual_paused))
            {
                edit.original.state = "paused".into();
                edit.original.manual_paused = false;
                edit.original.reason = reason.into();
                changed = true;
            }
        }
        if changed {
            self.paused = true;
            self.awaiting_turn = None;
            self.awaiting_started = false;
            self.revision += 1;
        }
    }

    pub(super) fn native_intents(&self) -> Vec<Value> {
        self.messages
            .iter()
            .filter_map(|m| m.native_intent.clone())
            .collect()
    }

    pub(super) fn reconcile(&mut self, clients: &BTreeMap<String, String>, pending: &[Value]) {
        let before = self.messages.len();
        self.messages.retain(|message| {
            let client = message.payload["clientUserMessageId"]
                .as_str()
                .unwrap_or("");
            let received = clients.values().any(|id| id == client)
                || pending
                    .iter()
                    .any(|p| p["clientUserMessageId"] == client && p["deliveryConfirmed"] != false);
            if received && matches!(message.state.as_str(), "sending" | "unknown") {
                self.accepted
                    .insert(client.into(), fingerprint(&message.payload));
                false
            } else {
                true
            }
        });
        if self.messages.len() != before {
            self.revision += 1;
        }
        while self.accepted.len() > 4096 {
            self.accepted.pop_first();
        }
    }

    pub(super) fn naming_confirmations(
        &self,
        clients: &BTreeMap<String, String>,
        pending: &[Value],
    ) -> Vec<(Value, String)> {
        // 只补同一待核对消息的已接收证据，不把读取到的旧历史或编辑回放计为新输入。
        self.messages
            .iter()
            .filter(|m| {
                !m.compact
                    && m.native_edit.is_none()
                    && matches!(m.state.as_str(), "sending" | "unknown")
            })
            .filter(|m| {
                clients.values().any(|id| id == &m.id)
                    || pending.iter().any(|p| {
                        p["clientUserMessageId"] == m.id && p["deliveryConfirmed"] != false
                    })
            })
            .map(|m| (m.payload.clone(), m.device_id.clone()))
            .collect()
    }

    pub(super) fn mark_steer(&mut self, id: &str) -> anyhow::Result<bool> {
        let message = self
            .messages
            .iter_mut()
            .find(|message| message.id == id)
            .ok_or_else(|| error(409, "队列消息已变化"))?;
        anyhow::ensure!(
            matches!(message.state.as_str(), "queued" | "paused"),
            "此消息正在编辑或发送"
        );
        let prev_steer = message.steer;
        message.steer = !message.compact;
        self.revision += 1;
        Ok(prev_steer)
    }

    pub(super) fn record_input_timing(&self, id: &str) {
        if let Some(timing) = crate::send_timing::current()
            && let Some(message) = self.messages.iter().find(|message| message.id == id)
        {
            timing.set_input(&message.payload, &message.id);
        }
    }

    pub(super) fn messages(&self, native: &[Value]) -> Vec<Value> {
        let mut messages: Vec<_> = native
            .iter()
            .filter(|p| {
                !self
                    .messages
                    .iter()
                    .any(|m| m.payload["clientUserMessageId"] == p["clientUserMessageId"])
            })
            .cloned()
            .map(|mut p| {
                // 旧版已经投递的原生队列只能确认接收，不能转成网页待发送后再投递一次。
                p["remoteQueueSource"] = json!("native");
                p["remoteDeliveryState"] = json!("accepted");
                p["canSendNow"] = json!(false);
                p["submission"] = json!({"status":"accepted"});
                p
            })
            .collect();
        messages.extend(
            self.messages
                .iter()
                .filter(|m| m.state != "editing" && !m.direct)
                .map(|m| m.view(self.paused)),
        );
        messages
    }

    pub(super) fn edit_refs<'a>(
        &'a self,
        thread_id: &'a str,
    ) -> impl Iterator<Item = crate::queue_edit::QueuedEditRef<'a, Message>> + 'a {
        self.edits
            .iter()
            .map(move |(edit_id, edit)| crate::queue_edit::QueuedEditRef {
                edit_id: edit_id.as_str(),
                thread_id,
                message_id: edit.original.id.as_str(),
                state: edit.state.as_str(),
                original: &edit.original,
                result: &edit.result,
                fingerprint: edit.fingerprint.as_deref(),
            })
    }
}

impl Conversation {
    pub(super) fn queue_snapshot(&self, epoch: &str) -> Value {
        json!({
            "ok": true,
            "threadId": self.id,
            "queueEpoch": epoch,
            "queueRevision": self.remote_queue.revision,
            "queuedMessages": self.remote_queue.messages(&self.queued_messages),
            "queuedEdits": crate::queue_edit::build_queued_edits_snapshot(
                self.remote_queue.edit_refs(&self.id),
                &self.id,
                self.remote_queue.paused,
            ),
            "queuePaused": self.remote_queue.paused,
        })
    }

    fn version_recovery_blocks_auto_send(&self) -> bool {
        self.native_control["versionRecovery"]["state"] == "pending"
            && matches!(
                self.native_control["versionRecovery"]["reason"].as_str(),
                Some("native_draft" | "interaction_unknown")
            )
    }

    fn can_auto_send(&self) -> bool {
        // 先核对全部轻量元数据与排队条件，再按需检查末轮正文：
        // 避免 750ms `drain_remote_queues` 定时器遍历所有空闲冷会话时误触发 `LazyTurnsCell` 读盘唤醒 `OnceLock`。
        let ready = self.shared
            && !self.deleted
            && !self.active()
            // 原生草稿或输入状态未知时必须等用户处理，不能由 750ms 自动轮询反复触发版本恢复。
            && !self.version_recovery_blocks_auto_send()
            && !matches!(
                self.native_control["compaction"]["state"].as_str(),
                Some("pending" | "running" | "unknown")
            )
            && self.queued_messages.is_empty()
            && !self.remote_queue.paused
            && !crate::queue_input::has_unconfirmed_message_state(
                self.remote_queue.messages.iter().map(|m| m.state.as_str()),
            )
            && self.remote_queue.awaiting_turn.is_none()
            && self.remote_queue.awaiting_compaction.is_none()
            && self
                .remote_queue
                .messages
                // 共用输入框按用户要求把取回内容视为草稿；只跳过编辑槽位，不能跳过暂停或未知消息。
                .iter()
                .find(|m| m.state != "editing")
                .is_some_and(|m| m.state == "queued" && !m.direct);
        if !ready {
            return false;
        }
        // 最新一轮带错或失败且尚未经过暂停核对与人工授权时，绝不把错误当成正常回复自动续发下一条。
        let last_turn_failed_unacknowledged = self.turns.last().is_some_and(|turn| {
            let failed = turn["status"] == "failed" || !turn["error"].is_null();
            failed && self.remote_queue.paused_error_turn_id.as_deref() != turn["id"].as_str()
        });
        if last_turn_failed_unacknowledged {
            return false;
        }
        self.native_status["tempo"] == "idle"
            || self.native_status["tempo"] == "blocked"
                && self.native_status["needs"].is_null()
                && self
                    .turns
                    .last()
                    .is_some_and(|t| t["status"] == "completed" && t["error"].is_null())
    }

    /// 轻量判定空闲共享会话是否可能存在待同步给存活 CLI 的权限变更（不执行异步配置读取）。
    pub(super) fn has_idle_permission_sync_hint(&self) -> bool {
        if !self.shared
            || self.deleted
            || self.active()
            || self.is_compacting()
            || self.is_waiting_interaction()
            || self.remote_queue.awaiting_compaction.is_some()
            || self.remote_queue.awaiting_turn.is_some()
            || self.has_queued_work()
        {
            return false;
        }
        let settings = &self.native_control["settings"];
        let change = &settings["changes"]["permissionMode"];
        let change_state = change["state"].as_str();
        let change_reason = change["reason"].as_str();
        if change_state == Some("pending") && change_reason == Some("queued") {
            return true;
        }
        let Some(selected) = self
            .permission_mode
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return false;
        };
        let native_effective = settings["permissionMode"]
            .as_str()
            .map(normalize_native_permission_mode)
            .filter(|s| !s.is_empty() && s != "configured");
        if selected == "configured" {
            // 若 peer 已受理同一 configured 切换（正在重启或已生效），避免每个空闲周期重复查询实例配置。
            if change["requested"].as_str() == Some("configured")
                && (change_state == Some("applied")
                    || (change_state == Some("pending") && change_reason != Some("queued")))
            {
                return false;
            }
            return native_effective.is_some() || change_state == Some("pending");
        }
        let expected = normalize_native_permission_mode(selected);
        if change_state == Some("pending")
            && change_reason != Some("queued")
            && change["requested"]
                .as_str()
                .map(normalize_native_permission_mode)
                .is_some_and(|req| req == expected)
        {
            return false;
        }
        native_effective.is_some_and(|effective| effective != expected)
            || change_state == Some("pending")
    }
}

/// 执行中共享会话普通消息入队前的 `shared_sync` 有界等待预算（1.5 秒）：
/// 正常 WSL/本机读取器同步仅需 2~10ms（若刚变 idle 仍立即转直发）；当 WSL 被高并发压测拖慢超过 1.5s 未响应且连接仍存活时，
/// 先按当前活跃态落盘 `remote_queue` 返回 `queued`，后台 `shared_sync` 继续跑完并在变为空闲时由 `pump_queue` 自动续发。
const ACTIVE_QUEUE_SHARED_SYNC_BUDGET: Duration = Duration::from_millis(1500);

impl Claude {
    pub(super) async fn enqueue_compaction(
        &self,
        c: &Conversation,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        authorization.check().await?;
        let id = uuid::Uuid::new_v4().to_string();
        let mut payload = payload.clone();
        payload["clientUserMessageId"] = json!(id);
        self.change(|saved| {
            let current = saved
                .conversations
                .get_mut(&c.id)
                .context("Claude 会话不存在")?;
            if current.remote_queue.messages.len() >= 100 {
                return Err(error(429, "此会话的待执行操作已达上限"));
            }
            current.remote_queue.messages.push(Message {
                id: id.clone(),
                payload,
                compact: true,
                created_at: now_ms(),
                device_id: authorization.device.id.clone(),
                key_id: authorization.device.key_id.clone(),
                state: "queued".into(),
                direct: false,
                steer: false,
                reason: String::new(),
                manual_paused: false,
                native_intent: None,
                native_edit: None,
                native_command_id: None,
                since: 0,
            });
            // 新压缩不解除旧队列的暂停；停止、失败和未知回执继续按原规则处理。
            current.remote_queue.revision += 1;
            Ok(())
        })
        .await?;
        publish_queue_changed(self.queue(&c.id), |event| self.publish(event)).await;
        let mut response = self.conversation(&c.id).await?.queue_snapshot(&self.epoch);
        response["messageId"] = json!(id);
        response["confirmed"] = json!(true);
        response["deliveryState"] = json!("queued");
        Ok(response)
    }

    pub(crate) async fn queue_send_state(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        let client = required(payload, "clientUserMessageId")?;
        let c = self.conversation(id).await?;
        // 用户要求只在确实未知时保留核对。空闲与等待时长不能证明未送达；
        // 已接收由原生身份确认，明确拒绝由失败回执结案，读取本身不解除未知消息保护。
        let message = c.remote_queue.messages.iter().find(|m| m.id == client);
        let accepted = c.remote_queue.accepted.contains_key(client)
            || c.native_clients.values().any(|id| id == client)
            || c.queued_messages
                .iter()
                .any(|m| m["clientUserMessageId"] == client);
        let queued = message.is_some_and(|m| {
            !m.direct && matches!(m.state.as_str(), "queued" | "paused" | "editing")
        });
        let mut result = c.queue_snapshot(&self.epoch);
        result["clientUserMessageId"] = json!(client);
        result["confirmed"] = json!(accepted || queued);
        result["deliveryState"] = json!(if accepted {
            "accepted"
        } else if queued {
            "queued"
        } else {
            "unknown"
        });
        result["messageId"] = json!(message.map(|m| m.id.as_str()).unwrap_or(client));
        Ok(result)
    }

    pub(crate) async fn queue_edit_state(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        let edit_id = required(payload, "editId")?;
        let c = self.conversation(id).await?;
        let edit = c
            .remote_queue
            .edits
            .get(edit_id)
            .map(|e| crate::queue_edit::QueuedEditRef {
                edit_id,
                thread_id: id,
                message_id: e.original.id.as_str(),
                state: e.state.as_str(),
                original: &e.original,
                result: &e.result,
                fingerprint: e.fingerprint.as_deref(),
            });
        Ok(crate::queue_edit::build_queue_edit_state_view(
            c.queue_snapshot(&self.epoch),
            id,
            edit_id,
            edit,
            c.remote_queue.paused,
        )?)
    }

    pub(super) async fn enqueue_shared(
        &self,
        id: &str,
        process: &Process,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.enqueue_shared_input(id, process, payload, None, authorization, None)
            .await
    }

    pub(super) async fn enqueue_shared_with_holder_state(
        self: &Arc<Self>,
        id: &str,
        process: &Process,
        payload: &Value,
        authorization: &HarnessAuthorization,
        holder_checked: bool,
    ) -> anyhow::Result<Value> {
        let recheck = (!holder_checked).then_some(self);
        self.enqueue_shared_input(id, process, payload, None, authorization, recheck)
            .await
    }

    pub(super) async fn enqueue_shared_edit(
        &self,
        id: &str,
        process: &Process,
        payload: &Value,
        native_edit: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.enqueue_shared_input(id, process, payload, Some(native_edit), authorization, None)
            .await
    }

    async fn enqueue_shared_input(
        &self,
        id: &str,
        process: &Process,
        payload: &Value,
        native_edit: Option<Value>,
        authorization: &HarnessAuthorization,
        holder_recheck: Option<&Arc<Self>>,
    ) -> anyhow::Result<Value> {
        validate_input_content(payload)?;
        let c = self.conversation(id).await?;
        let catalog = normalize_models(&process.initialization);
        let (model, effort) = model_selection(&c, payload, &catalog)?;
        let mut payload = payload.clone();
        let client_id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        anyhow::ensure!(
            client_id.len() <= 128
                && client_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
            "消息标识无效"
        );
        payload["clientUserMessageId"] = json!(client_id);
        payload["model"] = json!(model);
        payload["reasoningEffort"] = json!(effort);
        let payload_hash = fingerprint(&payload);
        let want_steer =
            native_edit.is_none() && payload["sendMode"] == "steer" && payload["queueOnly"] != true;
        // 用户要求以当前执行状态决定排队：发送前刷新同一连接的原生快照，不能沿用上轮 active 缓存。
        // 全新未恢复且尚无任何轮次/历史派发记录的新建空会话在磁盘尚无原生 JSONL，首条消息直发可安全跳过空历史 shared_sync。
        // 其余已有会话在此处仅查询；失败时本次消息尚未准入，必须保留草稿，不能转成送达未知或创建队列项。
        let is_brand_new_empty = !c.resumed
            && !c.discovered
            && c.turns.is_empty()
            && c.remote_queue.messages.is_empty()
            && c.remote_queue.accepted.is_empty();
        let map_shared_sync_err = |failure: anyhow::Error| {
            if failure.downcast_ref::<ApiError>().is_some_and(|e| {
                e.is_device_auth() || e.is_backend_auth_required() || e.status_code() == 403
            }) {
                failure
            } else {
                // 提示里带上 Claude 连接端给出的实际原因（例如历史读取器启动失败），不能只说“无法核对”。
                let notice = "暂时无法核对 Claude 当前执行状态，本次消息尚未投递";
                match failure.to_string().strip_prefix("Claude 控制请求失败：") {
                    Some(reason) => error(503, format!("{notice}（{reason}）")),
                    None => error(503, notice),
                }
            }
        };
        let mut degraded_active_queue = false;
        if !is_brand_new_empty {
            let _stage = crate::send_timing::stage("claudeSharedSyncMs");
            let can_degrade_sync_to_queue = native_edit.is_none()
                && !want_steer
                && c.running_for_send()
                && process.channel.live.load(Ordering::Acquire);
            if can_degrade_sync_to_queue {
                authorization.check().await?;
                let sync_task = process.spawn_detached_control(json!({"subtype":"shared_sync"}));
                match tokio::time::timeout(ACTIVE_QUEUE_SHARED_SYNC_BUDGET, sync_task).await {
                    Ok(Ok(Ok(_))) => {}
                    Ok(Ok(Err(failure))) => return Err(map_shared_sync_err(failure)),
                    Ok(Err(join_err)) => {
                        return Err(map_shared_sync_err(anyhow::Error::new(join_err)));
                    }
                    Err(_) => {
                        if !process.channel.live.load(Ordering::Acquire) {
                            return Err(error(
                                503,
                                "暂时无法核对 Claude 当前执行状态，本次消息尚未投递（连接已断开）",
                            ));
                        }
                        degraded_active_queue = true;
                        diagnose_event(
                            "claude.shared_sync.degraded_to_queue",
                            json!({
                                "threadId": id,
                                "budgetMs": ACTIVE_QUEUE_SHARED_SYNC_BUDGET.as_millis() as u64,
                            }),
                        );
                    }
                }
            } else {
                process
                    .control(json!({"subtype":"shared_sync"}), Some(authorization))
                    .await
                    .map_err(map_shared_sync_err)?;
            }
        }
        authorization.check().await?;
        // 入口因内存 running_for_send()==true 跳过了跨 WSL 外部占用扫描，但 `shared_sync` 返回后发现实际已变空闲（即将直发）
        // 或用户显式要求立即引导直接写管道时，必须在向原生会话写入前补做外部占用核验，确保防护边界零降级。
        if !degraded_active_queue && let Some(service_arc) = holder_recheck {
            let refreshed = self.conversation(id).await?;
            let will_write_native_now =
                native_edit.is_some() || !refreshed.running_for_send() || want_steer;
            if will_write_native_now {
                let _ = crate::session_command_guard::probe_external_occupancy_and_reload(
                    "claudeExternalHolderCheckMs",
                    service_arc.ensure_not_held_elsewhere(&refreshed),
                    self.conversation(id),
                )
                .await?;
            }
        }
        // 用户拍板（OPT-003，2026-12-08）：Claude 共享会话执行中选「引导方式」且非历史编辑/压缩排队时，
        // 以隐藏 direct=true, steer=true 直接派发原生 priority="next" 引导，不改动已有排队消息；
        // 命中压缩或待处理交互等受限态时静默自动降级为入队等待。
        let (direct, direct_steer, steering_fallback_reason) = {
            let _stage = crate::send_timing::stage("claudeQueuePersistMs");
            self.change(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                if let Some(hash) = c.remote_queue.accepted.get(&client_id) {
                    anyhow::ensure!(hash == &payload_hash, "相同消息标识的内容已变化");
                    return Ok((false, false, None));
                }
                if let Some(existing) = c.remote_queue.messages.iter().find(|m| m.id == client_id) {
                    anyhow::ensure!(
                        fingerprint(&existing.payload) == payload_hash,
                        "相同消息标识的内容已变化"
                    );
                    if existing.direct || matches!(existing.state.as_str(), "sending" | "unknown") {
                        return Err(ApiError::new(409, "原消息送达状态待核对，不会重复发送")
                            .after_admission()
                            .into());
                    }
                    return Ok((false, false, None));
                }
                // 普通消息只在确认执行中时排队；旧队列、awaiting 标记或未知状态不能替代执行证据。
                if native_edit.is_some()
                    && (c.active()
                        || c.native_status["tempo"] != "idle"
                        || !c.native_status["needs"].is_null())
                {
                    return Err(error(409, "请等待 Claude 结束当前执行后再编辑历史消息"));
                }
                let running = degraded_active_queue || c.running_for_send();
                let (direct, direct_steer, fallback_reason) = if native_edit.is_some() || !running {
                    (true, false, None)
                } else if want_steer {
                    // 架构收敛（OPT-003 方案 B）：复用 Conversation::is_compacting / is_waiting_interaction 单一权威口径。
                    if c.is_compacting() {
                        (false, false, Some("压缩期间暂不支持引导，消息已加入排队"))
                    } else if c.is_waiting_interaction() {
                        (false, false, Some("当前有待处理审批或问答，消息已加入排队"))
                    } else {
                        (true, true, None)
                    }
                } else {
                    (false, false, None)
                };
                if direct
                    && c.remote_queue
                        .messages
                        .iter()
                        .any(|m| matches!(m.state.as_str(), "sending" | "unknown"))
                {
                    return Err(error(409, "请先核对尚未确认的消息"));
                }
                let new_message = Message {
                    compact: false,
                    id: client_id.clone(),
                    payload: payload.clone(),
                    created_at: now_ms(),
                    device_id: authorization.device.id.clone(),
                    key_id: authorization.device.key_id.clone(),
                    state: "queued".into(),
                    direct,
                    steer: direct_steer,
                    reason: String::new(),
                    manual_paused: false,
                    native_intent: None,
                    native_edit: native_edit.clone(),
                    native_command_id: None,
                    since: 0,
                };
                if direct {
                    c.remote_queue.messages.push(new_message);
                } else {
                    // 用户要求（2026-12-10）：编辑排队消息取回的普通草稿重新入队时插回原队列位置锚点。
                    let insert_idx = crate::queue_input::insert_index_for_anchors(
                        &c.remote_queue.messages,
                        &new_message.payload,
                        |m| !m.direct && !matches!(m.state.as_str(), "sending" | "unknown"),
                        |m| m.id.as_str(),
                    );
                    c.remote_queue.messages.insert(insert_idx, new_message);
                }
                if direct && !direct_steer {
                    if c.remote_queue.paused && !c.active() && c.queued_messages.is_empty() {
                        c.remote_queue.awaiting_turn = None;
                    }
                    // 直接发送新消息只解除当前直接投递的阻塞，不能把原已暂停队列里的待发项顺带放行。
                    c.remote_queue.freeze_other_queued_if_paused(&client_id);
                    c.remote_queue.paused = false;
                }
                if !direct {
                    // 用户要求（OPT-017）：排队消息确认入队落盘时自动清除已留存的未读标记。
                    c.unread = false;
                }
                c.remote_queue.revision += 1;
                c.updated_at = now_ms();
                Ok((direct, direct_steer, fallback_reason))
            })
            .await?
        };
        if direct {
            let mut result = self
                .dispatch_remote(id, &client_id, process, direct_steer, authorization, true)
                .await?;
            if direct_steer && result["deliveryState"] == "accepted" {
                result["steered"] = json!(true);
            } else if direct_steer && result["deliveryState"] == "queued" {
                result["steeringFallback"] = json!(true);
                result["steeringFallbackReason"] =
                    json!("当前会话状态暂不支持立即引导，消息已加入排队");
            }
            return Ok(result);
        }
        crate::send_timing::set_delivery_state("queued");
        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        let c = self.conversation(id).await?;
        let mut result = c.queue_snapshot(&self.epoch);
        result["confirmed"] = json!(true);
        result["clientUserMessageId"] = json!(client_id);
        result["messageId"] = json!(client_id);
        result["deliveryState"] = json!(if c.remote_queue.accepted.contains_key(&client_id) {
            "accepted"
        } else {
            "queued"
        });
        if let Some(reason) = steering_fallback_reason {
            result["steeringFallback"] = json!(true);
            result["steeringFallbackReason"] = json!(reason);
        }
        Ok(result)
    }

    pub(super) async fn dispatch_remote(
        &self,
        id: &str,
        message_id: &str,
        process: &Process,
        steer: bool,
        authorization: &HarnessAuthorization,
        remove_if_unsent: bool,
    ) -> anyhow::Result<Value> {
        self.dispatch_remote_with_steer_restore(
            id,
            message_id,
            process,
            steer,
            authorization,
            remove_if_unsent,
            None,
        )
        .await
    }

    pub(super) async fn dispatch_remote_with_steer_restore(
        &self,
        id: &str,
        message_id: &str,
        process: &Process,
        steer: bool,
        authorization: &HarnessAuthorization,
        remove_if_unsent: bool,
        restore_steer: Option<bool>,
    ) -> anyhow::Result<Value> {
        self.check_permanent_deletion(id).await?;
        let admission = async {
            let _stage = crate::send_timing::stage("claudeAdmissionMs");
            authorization.check().await?;
            self.change(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                anyhow::ensure!(
                    !c.remote_queue
                        .messages
                        .iter()
                        .any(|m| matches!(m.state.as_str(), "sending" | "unknown")),
                    "请先核对尚未确认的消息"
                );
                let message = c
                    .remote_queue
                    .messages
                    .iter_mut()
                    .find(|m| m.id == message_id)
                    .ok_or_else(|| error(409, "队列消息已变化"))?;
                if message.compact && c.native_status["tempo"] == "active" && steer {
                    return Err(error(409, "手动压缩需等待当前任务结束，不能引导执行"));
                }
                anyhow::ensure!(
                    matches!(message.state.as_str(), "queued" | "paused"),
                    "此消息正在编辑或发送"
                );
                let mut steer_rollback = c
                    .remote_queue
                    .snapshot_for_steer_rollback(message_id, restore_steer);
                let message = c
                    .remote_queue
                    .messages
                    .iter_mut()
                    .find(|m| m.id == message_id)
                    .ok_or_else(|| error(409, "队列消息已变化"))?;
                message.state = "sending".into();
                message.since = now_ms();
                message.reason.clear();
                message.manual_paused = false;
                // 显式重试接管该条操作的后续派发授权；原生暂缓后不能继续绑定已撤销的旧设备而永久滞留。
                message.device_id = authorization.device.id.clone();
                message.key_id = authorization.device.key_id.clone();
                if message.compact {
                    message.native_command_id = Some(uuid::Uuid::new_v4().to_string());
                }
                let result = message.clone();
                // OPT-003：执行中直发引导（direct && steer）不解冻或冻结已有排队项，不改写整队 paused，
                // 也不覆写前序轮次的 awaiting_turn 门禁。
                if !(result.direct && steer) {
                    let (frozen_siblings, frozen_edits) =
                        c.remote_queue.freeze_other_queued_if_paused(message_id);
                    if let Some(rollback) = &mut steer_rollback {
                        rollback.frozen_siblings = frozen_siblings;
                        rollback.frozen_edits = frozen_edits;
                    }
                    c.remote_queue.paused = false;
                    c.remote_queue.awaiting_turn = (!result.compact).then(|| message_id.into());
                    c.remote_queue.awaiting_started = false;
                }
                c.remote_queue.revision += 1;
                Ok((result, steer_rollback))
            })
            .await
        }
        .await;
        let (message, steer_rollback) = match admission {
            Ok(tuple) => tuple,
            Err(failure) => {
                if remove_if_unsent {
                    // 直接发送尚未准入时失败（含授权或并发核对），不能留下新建的等待项。
                    self.change(|saved| {
                        if let Some(c) = saved.conversations.get_mut(id) {
                            c.remote_queue.messages.retain(|m| {
                                m.id != message_id
                                    || !matches!(m.state.as_str(), "queued" | "paused")
                            });
                            c.remote_queue.revision += 1;
                        }
                        Ok(())
                    })
                    .await?;
                }
                return Err(failure);
            }
        };
        // 用户要求即时发送未成功时不能留下队列项；首次投递先记录送达意图，确认排队后再通知页面。
        if !remove_if_unsent {
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        }
        let mut edit_settings = None;
        let mut result = async {
            let mut c = self.conversation(id).await?;
            if message.compact {
                return self
                    .execute_native_command(
                        &mut c,
                        process,
                        "compact",
                        &message.payload,
                        authorization,
                        message.native_command_id.as_deref(),
                    )
                    .await;
            }
            // 普通消息或历史编辑派发前，必须先确认上次手动压缩切过的模型已恢复原模型。
            self.restore_compaction_model_if_needed(&mut c, process, Some(authorization))
                .await?;
            // 用户要求权限不能阻断消息：普通投递交由连接端确认或登记待生效，原生审批和草稿继续保留；
            // 显式 next 引导仍不改写当前轮次权限。
            if !steer {
                let _stage = crate::send_timing::stage("claudeApplyPermissionsMs");
                apply_permissions(process, &mut c, &message.payload, authorization).await?;
            }
            let catalog = normalize_models(&process.initialization);
            let (model, effort) = model_selection(&c, &message.payload, &catalog)?;
            let prompt_start = PayloadRef::new(&message.payload).quote_prompt_start();
            if let Some(edit) = &message.native_edit {
                let (model, effort) = (model.to_owned(), effort.to_owned());
                edit_settings = Some((model.clone(), effort.clone()));
                return process
                    .control(
                        json!({"subtype":"shared_edit_message","client_id":message.id,
                    "native_user_id":edit["native_user_id"],"history_head":edit["history_head"],
                    "prompt":message.payload["prompt"],"prompt_start":prompt_start,
                    "model":model,"effort":effort}),
                        Some(authorization),
                    )
                    .await;
            }
            let explicit_pending_setting = [("model", "model"), ("effort", "reasoningEffort")]
                .into_iter()
                .any(|(name, field)| {
                    message.payload.get(field).is_some()
                        && matches!(
                            c.native_control["settings"]["changes"][name]["state"].as_str(),
                            Some("pending" | "confirmation" | "confirming")
                        )
                });
            // 待确认目标与实际模型分开保存；用户明确重新选择原值时也须交给 CLI，不能按旧实际值跳过。
            // OPT-003：运行中引导（steer=true）与权限一样不改写当前执行轮次的模型/思考深度，避免中断当前轮或误弹确认。
            if !steer && (model != c.model || effort != c.effort || explicit_pending_setting) {
                let _stage = crate::send_timing::stage("claudeApplyModelMs");
                apply_model(process, &mut c, &message.payload, authorization).await?;
            }
            crate::send_timing::set_model_and_effort(
                &c.model,
                &c.effort,
                c.permission_mode.as_deref(),
            );
            self.persist_conversation_model_settings(id, c.model, c.effort, c.permission_mode)
                .await?;
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller
                    .tunnel
                    .send_timing_tracker()
                    .register_current(id, None);
            }
            let _send_stage = crate::send_timing::stage("claudeSharedSendMs");
            let content = input_content_async(&message.payload).await?;
            process
                .control(
                    json!({"subtype":"shared_send","client_id":message.id,
                    // 远程队列自行管理普通消息顺序；只有点击“引导”或 OPT-003 直发引导才把 steer=true 交给原生 nextTurn。
                    "content":content,"prompt_start":prompt_start,"steer":steer,
                    // OPT-003：区分执行中直发引导（遇压缩/审批静默降级 deferred）与手动队列引导（遇受限态直接拒绝）。
                    "fallback_on_restricted":steer && remove_if_unsent,
                    // 普通直接发送允许由 CLI 保留到审批完成；只有网页队列的自动续发才要求原生空闲。
                    "idle_only":!steer && !remove_if_unsent}),
                    Some(authorization),
                )
                .await
        }
        .await;
        let finalize_started = std::time::Instant::now();
        let not_sent = result
            .as_ref()
            .err()
            .is_some_and(crate::service_transport::is_confirmed_not_sent);
        // 仅非压缩的普通手动引导收到专属 409/STEER_RESTRICTED 时才无损回滚队列；
        // 手动压缩（compact）与普通 409 拒绝必须走常规暂停保护，防止后续消息越过压缩边界或误把真实拒发当受限回滚。
        let restricted_steer_reject = !message.compact
            && steer
            && !remove_if_unsent
            && not_sent
            && result
                .as_ref()
                .err()
                .and_then(|e| e.downcast_ref::<ApiError>())
                .is_some_and(|e| {
                    e.status_code() == 409 && e.error_code() == Some("STEER_RESTRICTED")
                });
        let deferred = result.as_ref().is_ok_and(|r| r["deferred"] == true);
        let manual_version_recovery = result.as_ref().is_ok_and(|r| {
            matches!(
                r["versionRecovery"]["reason"].as_str(),
                Some("native_draft" | "interaction_unknown")
            )
        });
        self.change(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("Claude 会话不存在")?;
            if message.compact {
                c.remote_queue.observe_compaction(&c.native_control);
                if c.remote_queue.accepted.get(&message.id) == Some(&fingerprint(&message.payload))
                    && !c
                        .remote_queue
                        .messages
                        .iter()
                        .any(|queued| queued.id == message.id)
                {
                    // 原生证据可以先于控制回包到达，不能将已执行的同次压缩重新保存为未知、再让用户重试。
                    result = Ok(json!({"nativeCommand":{"id":message.native_command_id},
                        "compaction":c.native_control["compaction"]}));
                }
            }
            if deferred {
                if c.remote_queue.awaiting_turn.as_deref() == Some(message.id.as_str()) {
                    c.remote_queue.awaiting_turn = None;
                    c.remote_queue.awaiting_started = false;
                }
                if let Some(m) = c
                    .remote_queue
                    .messages
                    .iter_mut()
                    .find(|m| m.id == message.id)
                {
                    // 版本恢复遇到原生草稿或无法确认输入画面时转为暂停，避免旧运行时或后台轮询把
                    // 同一条消息永久显示为 sending；执行中的版本错位仍保留 queued 以便自动等待。
                    // 若原为直发引导（m.direct == true）降级为可见排队项，同步重置 m.steer = false，
                    // 确保后续空闲自动续发时正常应用权限/模型且遵守 idle_only 约束。
                    m.state = if manual_version_recovery {
                        "paused".into()
                    } else {
                        "queued".into()
                    };
                    let mut promoted_from_direct = false;
                    if m.direct {
                        m.direct = false;
                        m.steer = false;
                        promoted_from_direct = true;
                    }
                    m.manual_paused = false;
                    m.reason = match manual_version_recovery {
                        true if result
                            .as_ref()
                            .is_ok_and(|r| r["versionRecovery"]["reason"] == "native_draft") =>
                        {
                            "Claude 终端有未发送草稿，请先处理后重试".into()
                        }
                        true => "无法确认 Claude 原生输入状态，请在原生终端核对后重试".into(),
                        false => String::new(),
                    };
                    if promoted_from_direct {
                        crate::queue_input::reposition_for_anchors(
                            &mut c.remote_queue.messages,
                            &message.id,
                            |item| {
                                !item.direct
                                    && !matches!(item.state.as_str(), "sending" | "unknown")
                            },
                            |item| item.id.as_str(),
                            |item| &item.payload,
                        );
                    }
                }
                if manual_version_recovery {
                    let version_reason = result
                        .as_ref()
                        .ok()
                        .and_then(|r| r["versionRecovery"]["reason"].as_str())
                        .unwrap_or("interaction_unknown");
                    c.remote_queue.pause_for_version_recovery(version_reason);
                    c.remote_queue.paused = true;
                }
            } else if result.is_ok() {
                if message.compact {
                    c.remote_queue.awaiting_compaction =
                        result.as_ref().ok().and_then(|response| {
                            response["nativeCommand"]["id"].as_str().map(str::to_owned)
                        });
                    c.remote_queue.observe_compaction(&c.native_control);
                }
                if let Some((model, effort)) = &edit_settings {
                    c.model = model.clone();
                    c.effort = effort.clone();
                }
                if !message.compact {
                    // 用户要求（OPT-017）：Claude 共享会话普通发送/编辑重发/队列出队/引导确认投递后清除未读。
                    c.unread = false;
                }
                c.remote_queue.messages.retain(|m| m.id != message.id);
                c.remote_queue
                    .accepted
                    .insert(message.id.clone(), fingerprint(&message.payload));
                // 原生 next 引导只确认消息投递；不能把正在继续执行或已经完成的旧轮次标成“已停止”。
            } else if not_sent && remove_if_unsent {
                // 明确未投递的新消息回到原输入框；已有待发消息的重试失败和送达未知仍保留原有核对机制。
                c.remote_queue.messages.retain(|m| m.id != message.id);
                if c.remote_queue.awaiting_turn.as_deref() == Some(message.id.as_str()) {
                    c.remote_queue.awaiting_turn = None;
                }
            } else if restricted_steer_reject {
                // 架构收敛（OPT-003 方案 B / R3-3）：经由 RemoteQueue::rollback_restricted_steer 完整还原
                // 目标项、兄弟项（含 reason）、编辑草稿 original 与队列门禁，绝不清空前序 awaiting_turn 或误暂停整队。
                if let Some(rollback) = &steer_rollback {
                    c.remote_queue.rollback_restricted_steer(rollback);
                }
            } else if let Some(m) = c
                .remote_queue
                .messages
                .iter_mut()
                .find(|m| m.id == message.id)
            {
                m.state = if not_sent { "paused" } else { "unknown" }.into();
                m.manual_paused = false;
                if !not_sent {
                    m.since = now_ms();
                }
                m.reason = if not_sent {
                    "投递尚未开始，请核对后重试"
                } else {
                    "消息送达结果待核对，未自动重发"
                }
                .into();
                if not_sent {
                    c.remote_queue.awaiting_turn = None;
                }
            }
            if (message.compact || !remove_if_unsent) && result.is_err() && !restricted_steer_reject
            {
                // 队列消息投递失败或结果待核对时暂停整个队列，防止后续排队项跳过出错项继续发送。
                c.remote_queue.pause();
            }
            c.remote_queue.revision += 1;
            c.remote_queue.compact();
            Ok(())
        })
        .await
        .map_err(|e| {
            dispatched_unknown(ApiError::new(503, format!("消息投递状态保存失败：{e}")))
        })?;
        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        crate::send_timing::record_stage("claudeFinalizeQueueMs", finalize_started.elapsed());
        if deferred {
            crate::send_timing::set_delivery_state("queued");
        }
        result?;
        let c = self.conversation(id).await?;
        let mut response = c.queue_snapshot(&self.epoch);
        response["confirmed"] = json!(true);
        response["messageId"] = json!(message.id);
        response["clientUserMessageId"] = json!(message.id);
        response["scope"] = json!("single");
        response["deliveryState"] = json!(if deferred { "queued" } else { "accepted" });
        response["executionTransport"] = json!(if c.config.is_local() {
            "claude-local-shared"
        } else {
            "claude-wsl-shared"
        });
        response["nativeId"] = json!(c.native_id);
        // 用户要求队列实际接收才累计命名输入；历史编辑和压缩均不成为新的普通消息。
        if !message.compact
            && message.native_edit.is_none()
            && let Some(controller) = self.controller.get().and_then(Weak::upgrade)
        {
            controller.engines.conversation_naming().accepted(
                "send",
                &message.payload,
                &response,
                &authorization.device.id,
            );
        }
        Ok(response)
    }

    pub(super) async fn drain_remote_queues(self: &Arc<Self>) {
        if !self.accepting() {
            return;
        }
        let _lifecycle = self.lifecycle_gate.read().await;
        if !self.accepting() {
            return;
        }
        let restore_candidates: Vec<_> = self
            .saved
            .read_snapshot()
            .values()
            .filter(|c| {
                !c.deleted
                    && !c.active()
                    && c.compaction_model_restore.is_some()
                    && !matches!(
                        c.native_control["compaction"]["state"].as_str(),
                        Some("pending" | "running")
                    )
                    && c.remote_queue.awaiting_compaction.is_none()
            })
            .map(|c| c.id.clone())
            .collect();
        for id in restore_candidates {
            self.restore_compaction_model_background(&id).await;
        }
        let candidates: Vec<_> = self
            .saved
            .read_snapshot()
            .values()
            .filter(|c| c.can_auto_send())
            .map(|c| c.id.clone())
            .collect();
        for id in candidates {
            let lock = crate::keyed_locks::keyed_lock(&self.locks, &id).await;
            let Ok(_guard) = lock.try_lock() else {
                continue;
            };
            let Ok(c) = self.conversation(&id).await else {
                continue;
            };
            if !c.can_auto_send() {
                continue;
            }
            let Some(process) = self
                .processes
                .lock()
                .await
                .get(&id)
                .filter(|p| p.channel.live.load(Ordering::Acquire))
                .cloned()
            else {
                continue;
            };
            // 重启后必须先收到本代连接的原生快照；旧的 idle 缓存不能触发自动发送。
            if self.observed.lock().await.get(&id) != Some(&process.channel.generation)
                || self
                    .requests
                    .lock()
                    .await
                    .get(&id)
                    .is_some_and(|r| !r.is_empty())
            {
                continue;
            }
            let Some(message) = c
                .remote_queue
                .messages
                .iter()
                .find(|m| m.state != "editing")
                .cloned()
            else {
                continue;
            };
            let Some(controller) = self.controller.get().and_then(Weak::upgrade) else {
                continue;
            };
            let device = controller
                .resolve_device(&message.device_id, Some(&message.key_id))
                .await;
            let Some(device) = device else { continue };
            let auth = controller.authorization(
                device,
                Some(if message.compact { "compact" } else { "send" }),
            );
            // 自动续发也逐次核对原设备授权；退出、只读或撤销后不能继续派发。
            if auth.check().await.is_err() {
                continue;
            }
            let _ = self
                .dispatch_remote(&id, &message.id, &process, message.steer, &auth, false)
                .await;
        }
        // 队列排空或删空变空闲后，主动将待生效/滞后权限同步给仍存活的 CLI，避免下一轮撞上旧权限进程。
        let live_process_ids: Vec<String> = self
            .processes
            .lock()
            .await
            .iter()
            .filter(|(id, p)| !id.is_empty() && p.channel.live.load(Ordering::Acquire))
            .map(|(id, _)| id.clone())
            .collect();
        if !live_process_ids.is_empty() {
            let perm_candidates: Vec<String> = {
                let snapshot = self.saved.read_snapshot();
                live_process_ids
                    .into_iter()
                    .filter(|id| {
                        snapshot
                            .get(id)
                            .is_some_and(Conversation::has_idle_permission_sync_hint)
                    })
                    .collect()
            };
            for id in perm_candidates {
                self.sync_pending_permission_when_idle_locked(&id).await;
            }
        }
    }

    /// 精确计算空闲共享会话需要补偿同步给存活 CLI 的目标 `permissionMode`。
    async fn pending_idle_permission_sync_target(&self, c: &Conversation) -> Option<String> {
        if !c.has_idle_permission_sync_hint() {
            return None;
        }
        let settings = &c.native_control["settings"];
        let change = &settings["changes"]["permissionMode"];
        let change_state = change["state"].as_str();
        let change_reason = change["reason"].as_str();
        let change_requested = change["requested"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let selected = c
            .permission_mode
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if change_state == Some("pending") && change_reason == Some("queued") {
            return selected.or(change_requested).map(str::to_owned);
        }

        let target = selected?;
        let expected_native = if target == "configured" {
            self.configured_claude_mode_for_instance(&c.config.instance_id())
                .await
                .ok()
                .map(|m| normalize_native_permission_mode(&m))?
        } else {
            normalize_native_permission_mode(target)
        };
        if expected_native.is_empty() || expected_native == "configured" {
            return None;
        }
        let change_matches_target = change_requested.is_some_and(|req| {
            req == target || normalize_native_permission_mode(req) == expected_native
        });
        // peer 已接手同一目标的待重启（非 queued）变更时不重复下发，等待 peer 重启转正。
        if change_state == Some("pending")
            && change_reason != Some("queued")
            && change_matches_target
        {
            return None;
        }
        let native_effective = settings["permissionMode"]
            .as_str()
            .map(normalize_native_permission_mode)
            .filter(|s| !s.is_empty() && s != "configured");
        if let Some(effective) = native_effective {
            if effective != expected_native || change_state == Some("pending") {
                return Some(target.to_owned());
            }
            return None;
        }
        if change_state == Some("pending") {
            return Some(target.to_owned());
        }
        None
    }

    /// 在调用方已持有 `lifecycle_gate.read()` 时执行单会话空闲权限同步补偿，避免 RwLock 重入死锁。
    async fn sync_pending_permission_when_idle_locked(self: &Arc<Self>, id: &str) {
        if !self.accepting() {
            return;
        }
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let Ok(_guard) = lock.try_lock() else {
            return;
        };
        let Ok(mut c) = self.conversation(id).await else {
            return;
        };
        if self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|r| !r.is_empty())
        {
            return;
        }
        let Some(process) = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|p| p.channel.live.load(Ordering::Acquire))
            .cloned()
        else {
            return;
        };
        let Some(target_mode) = self.pending_idle_permission_sync_target(&c).await else {
            return;
        };
        if let Err(failure) = apply_permissions_with_state_dir(
            &process,
            &mut c,
            &json!({"permissionMode": target_mode}),
            &self.directory,
            None,
        )
        .await
        {
            diagnose_event(
                "claude.permission.idle_sync_failed",
                json!({"threadId": id, "error": format!("{failure:#}")}),
            );
            return;
        }
        let Ok(Some(event)) = self
            .change(|saved| {
                let Some(current) = saved.conversations.get_mut(id).filter(|cur| !cur.deleted)
                else {
                    return Ok(None);
                };
                merge_native_permission_settings(
                    &mut current.native_control,
                    &c.native_control["settings"],
                );
                let updated_settings = current.native_control["settings"].clone();
                let pending = updated_settings["changes"]["permissionMode"]["state"] == "pending";
                Ok(Some(json!({
                    "ok": true,
                    "threadId": id,
                    "instanceId": current.config.instance_id(),
                    "permissionMode": current.permission_mode,
                    "permissionRevision": current.permission_revision,
                    "permissionPending": pending,
                    "nativePermissionMode": updated_settings["permissionMode"],
                    "nativeSettings": updated_settings,
                    "appliesTo": if pending { "whenReady" } else { "immediate" },
                })))
            })
            .await
        else {
            return;
        };
        self.publish(json!({"method": "thread/settings/updated", "params": event}));
        self.refresh_pending_approval_hints(id).await;
    }

    /// 供队列清空、快照变空闲等异步触发点调用的后台权限补偿入口。
    pub(super) async fn sync_pending_permission_background(self: &Arc<Self>, id: &str) {
        if !self.accepting() {
            return;
        }
        let _lifecycle = self.lifecycle_gate.read().await;
        self.sync_pending_permission_when_idle_locked(id).await;
    }

    pub(super) async fn edit_remote_queue(
        self: &Arc<Self>,
        id: &str,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        authorization.check().await?;
        let return_draft = action == "removeQueued" && payload["returnDraft"] == true;
        let prepared_draft = if return_draft {
            let message_id = required(payload, "messageId")?;
            let (target_payload, expected_at) = {
                let c = self.conversation(id).await?;
                let msg = c
                    .remote_queue
                    .messages
                    .iter()
                    .find(|m| !m.direct && m.id == message_id)
                    .ok_or_else(|| error(409, "队列消息已变化"))?;
                crate::queue_edit::validate_return_draft_preflight(msg, payload)?;
                (msg.payload.clone(), msg.created_at)
            };
            Some(
                crate::queue_edit::restage_return_draft(
                    self.directory.clone(),
                    authorization,
                    target_payload,
                    expected_at,
                )
                .await?,
            )
        } else {
            None
        };
        // 在单一 saved 写锁内原子判断与变更：幂等空操作自动回滚免写盘，杜绝锁外只读预检与异步 ingest 的竞态。
        let commit_result = self
            .change_if_changed(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                if let Some((restaged, expected_at, expected_payload)) = &prepared_draft {
                    let message_id = required(payload, "messageId")?;
                    let msg = c
                        .remote_queue
                        .messages
                        .iter()
                        .find(|m| !m.direct && m.id == message_id)
                        .ok_or_else(|| error(409, "队列消息已变化"))?;
                    crate::queue_edit::validate_return_draft_commit(
                        msg,
                        *expected_at,
                        expected_payload,
                    )?;
                    let _ = restaged;
                }
                let (mut result, changed) =
                    c.remote_queue
                        .edit_with_auth(action, payload, Some(authorization))?;
                if let Some((restaged, _, _)) = &prepared_draft {
                    result["draft"] = restaged.draft.clone();
                }
                if changed {
                    c.remote_queue.compact();
                    c.remote_queue.revision += 1;
                }
                Ok((result, changed))
            })
            .await;
        let (mut response, mutated) = match commit_result {
            Ok(ok) => ok,
            Err(err) => {
                if let Some((restaged, _, _)) = &prepared_draft {
                    restaged.cleanup_orphans();
                }
                return Err(err);
            }
        };
        let c = self.conversation(id).await?;
        for (key, value) in c.queue_snapshot(&self.epoch).as_object().unwrap() {
            response[key] = value.clone();
        }
        if mutated {
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
            // 排队消息或排队编辑被删除/取消后若队列已排空且会话空闲，立即后台同步待生效权限。
            if c.has_idle_permission_sync_hint() && self.accepting() {
                let weak = Arc::downgrade(self);
                let thread_id = id.to_owned();
                tokio::spawn(async move {
                    if let Some(service) = weak.upgrade() {
                        service.sync_pending_permission_background(&thread_id).await;
                    }
                });
            }
        }
        // 空闲态实际恢复队列项后，若目标共享会话无存活进程（如冷会话或空闲退出），
        // 经每会话去重 + lifecycle_gate 停机栅栏 + 持锁重读最新会话，安全拉起并同步快照。
        if action == "resumeQueued" && mutated && c.can_auto_send() && self.accepting() {
            let has_live = self
                .processes
                .lock()
                .await
                .get(id)
                .is_some_and(|p| p.channel.live.load(Ordering::Acquire));
            if !has_live {
                let inserted = self
                    .queue_wakeups
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(id.to_owned());
                if inserted {
                    struct QueueWakeupGuard {
                        service: Weak<Claude>,
                        thread_id: String,
                    }
                    impl Drop for QueueWakeupGuard {
                        fn drop(&mut self) {
                            if let Some(service) = self.service.upgrade() {
                                service
                                    .queue_wakeups
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&self.thread_id);
                            }
                        }
                    }
                    let weak = Arc::downgrade(self);
                    let thread_id = id.to_owned();
                    tokio::spawn(async move {
                        let _wakeup = QueueWakeupGuard {
                            service: weak.clone(),
                            thread_id: thread_id.clone(),
                        };
                        let Some(service) = weak.upgrade() else {
                            return;
                        };
                        // 不跨 6~29s 的 spawn 过程长持 lifecycle_gate.read()，避免停机/升级时长时间阻塞 Claude::release()。
                        if !service.accepting() {
                            return;
                        }
                        let lock = crate::keyed_locks::keyed_lock(&service.locks, &thread_id).await;
                        let _guard = lock.lock().await;
                        if !service.accepting() {
                            return;
                        }
                        let still_missing = service
                            .processes
                            .lock()
                            .await
                            .get(&thread_id)
                            .is_none_or(|p| !p.channel.live.load(Ordering::Acquire));
                        if !still_missing {
                            return;
                        }
                        let Ok(latest) = service.conversation(&thread_id).await else {
                            return;
                        };
                        if !(latest.shared
                            && latest.resumed
                            && !latest.deleted
                            && latest.can_auto_send())
                        {
                            return;
                        }
                        if let Ok(process) = service.spawn(&latest).await {
                            let registered = {
                                // 仅在进程登记短临界区以非阻塞 try_read() 对齐停机栅栏；
                                // 已进入停机时直接 drop 断链让空闲 SDK 宿主自行收尾，绝不阻塞 release()。
                                let Ok(_lifecycle) = service.lifecycle_gate.try_read() else {
                                    drop(process);
                                    return;
                                };
                                if !service.accepting() {
                                    drop(process);
                                    return;
                                }
                                service
                                    .processes
                                    .lock()
                                    .await
                                    .insert(thread_id, process.clone());
                                true
                            };
                            drop(_guard);
                            if registered {
                                let _ = process
                                    .control(json!({"subtype":"shared_sync"}), None)
                                    .await;
                            }
                        }
                    });
                }
            }
        }
        Ok(response)
    }
}

impl RemoteQueue {
    #[cfg_attr(not(test), allow(dead_code))]
    fn edit(&mut self, action: &str, payload: &Value) -> anyhow::Result<Value> {
        Ok(self.edit_with_auth(action, payload, None)?.0)
    }

    fn edit_with_auth(
        &mut self,
        action: &str,
        payload: &Value,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<(Value, bool)> {
        let mut response = json!({"ok":true});
        if action == "reorderQueued" {
            crate::queue_input::reorder_visible_items(
                &mut self.messages,
                payload,
                |m| !m.direct && m.state != "editing",
                |m| m.id.as_str(),
                |m| m.state.as_str(),
            )?;
            return Ok((response, true));
        }
        if action == "beginQueuedEdit" {
            let message_id = required(payload, "messageId")?;
            let edit_id = required(payload, "editId")?;
            let outcome = crate::queue_edit::begin_edit(self, "", message_id, edit_id, payload)?;
            return Ok((outcome.response, outcome.mutated));
        }
        if action == "editQueued" {
            let edit_id = required(payload, "editId")?;
            let outcome = crate::queue_edit::commit_edit(self, "", edit_id, payload)?;
            return Ok((outcome.response, outcome.mutated));
        }
        if action == "cancelQueuedEdit" {
            let edit_id = required(payload, "editId")?;
            let outcome = crate::queue_edit::cancel_edit(self, "", edit_id, payload)?;
            return Ok((outcome.response, outcome.mutated));
        }
        if action == "dismissQueuedEdit" {
            let edit_id = required(payload, "editId")?;
            let confirmed = payload["confirmed"] == true;
            let outcome = crate::queue_edit::dismiss_edit(self, "", edit_id, confirmed)?;
            return Ok((outcome.response, outcome.mutated));
        }
        if !matches!(action, "removeQueued" | "pauseQueued" | "resumeQueued") {
            return Err(error(400, "不支持的队列操作"));
        }
        let message_id = required(payload, "messageId")?;
        let index = self
            .messages
            .iter()
            .position(|m| !m.direct && m.id == message_id)
            .ok_or_else(|| error(409, "此消息已交给 Claude，或队列已经变化"))?;
        if !matches!(
            self.messages[index].state.as_str(),
            "" | "queued" | "paused"
        ) {
            return Err(error(409, "消息正在编辑、发送或等待核对"));
        }
        if action == "removeQueued" {
            if payload["returnDraft"] == true {
                // 用户要求（2026-12-10）：取回为普通草稿时原子记录后续可见排队项 ID，供重新入队插回原位；
                // 队尾同样显式返回空数组，避免前端误穿透本地陈旧兜底锚点。
                let after_ids: Vec<String> = self.messages[index + 1..]
                    .iter()
                    .filter(|m| !m.direct)
                    .map(|m| m.id.clone())
                    .collect();
                response["queueInsertBeforeIds"] = json!(after_ids);
            }
            self.messages.remove(index);
            response["messageId"] = json!(message_id);
            return Ok((response, true));
        }
        if action == "pauseQueued" {
            // 用户要求仅暂停当前这一条排队消息，不影响队列中其他项，也不触发整队级 paused；
            // 已处于系统/异常暂停（含整队 self.paused）的项保留原系统暂停语义，不降级为 manual_paused。
            let mut changed = false;
            if !self.paused && self.messages[index].state == "queued" {
                self.messages[index].state = "paused".into();
                self.messages[index].manual_paused = true;
                self.messages[index].reason = "已暂停自动发送，点击重试恢复".into();
                changed = true;
            }
            response["messageId"] = json!(message_id);
            return Ok((response, changed));
        }
        // action == "resumeQueued"
        // 用户要求点击“重试”后仅恢复当前单条手动暂停消息为正常排队状态：
        // 绝不清整队级 self.paused 或误冻结其他兄弟项；系统/重启/出错暂停项走既有 steerQueued 链路。
        if self.messages[index].state == "paused" && !self.messages[index].manual_paused {
            return Err(error(409, "该消息因异常或重启已暂停，请直接重试或引导"));
        }
        let mut changed = false;
        if self.messages[index].state == "paused" && self.messages[index].manual_paused {
            self.messages[index].state = "queued".into();
            self.messages[index].manual_paused = false;
            self.messages[index].reason.clear();
            if let Some(auth) = authorization {
                self.messages[index].device_id = auth.device.id.clone();
                self.messages[index].key_id = auth.device.key_id.clone();
            }
            changed = true;
        }
        response["messageId"] = json!(message_id);
        Ok((response, changed))
    }
}

#[cfg(test)]
#[path = "claude_queue/tests.rs"]
mod tests;
