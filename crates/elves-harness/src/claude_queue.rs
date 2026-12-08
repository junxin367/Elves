//! 网页待发送队列与 Claude 已受理内容分开保存；只在实际投递时进入同一个原生会话。
use super::*;
use std::collections::HashSet;

/// 只在一次主会话历史投影内使用。工具收到原生结果才算返回，任务转入后台不必等后台任务退出。
#[derive(Default)]
pub(super) struct ReplyEvidence<'a> {
    current_client: Option<&'a str>,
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

    pub(super) fn observe(&mut self, client: &'a str, native_user: &str, row: &'a Value) {
        if self.current_client != Some(client) {
            self.open_tools.clear();
            self.current_client = Some(client);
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
            self.completed.insert(client);
        } else {
            self.completed.remove(client);
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct RemoteQueue {
    messages: Vec<Message>,
    edits: BTreeMap<String, Edit>,
    accepted: BTreeMap<String, String>,
    // 旧版按等待时长结束的记录不具有“未送达”证据，保留落盘字段但不再用于失败判定或自动重发。
    abandoned: BTreeMap<String, u64>,
    revision: u64,
    paused: bool,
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
struct Message {
    id: String,
    payload: Value,
    #[serde(default)]
    compact: bool,
    created_at: u64,
    device_id: String,
    key_id: String,
    state: String,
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
struct Edit {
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
    super::super::hash(&serde_json::to_string(payload).unwrap_or_default())
}

fn image_source(image: &Value) -> String {
    crate::queue_input::image_source(image)
}

fn edit_fingerprint(action: &str, payload: &Value) -> String {
    crate::queue_input::operation_fingerprint(action, payload)
}

fn required<'a>(payload: &'a Value, key: &str) -> anyhow::Result<&'a str> {
    payload[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| error(400, format!("缺少 {key}")))
}

impl Message {
    fn view(&self, paused: bool) -> Value {
        let images: Vec<_> = self.payload["images"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|i| json!({"src":i.get("localPath").unwrap_or(&i["dataUrl"]),"name":i["name"]}))
            .collect();
        json!({"id":self.id,"clientUserMessageId":self.payload["clientUserMessageId"],
            "action":if self.compact {"compact"} else {"send"},
            "text":if self.compact {json!("压缩上下文")} else {crate::queue_input::prompt(&self.payload).clone()},
            "createdAt":self.created_at,"remoteQueueSource":"remote",
            "canSendNow":matches!(self.state.as_str(),"queued"|"paused"),
            "paused":self.state=="paused" || paused,
            "manualPaused":self.state=="paused" && self.manual_paused,
            "pausedReason":if self.reason.is_empty() {
                if self.state == "paused" && self.manual_paused {
                    json!("已暂停自动发送，点击重试恢复")
                } else if paused {
                    json!("队列已暂停")
                } else {
                    Value::Null
                }
            } else {json!(self.reason)},
            "remoteDeliveryState":if self.state=="unknown" {"outcome-unknown"} else {"queued"},
            "submission":{"status":match self.state.as_str() {
                "sending"=>"sending","unknown"=>"outcome-unknown",_=>"queued"}},
            "context":{"prompt":crate::queue_input::prompt(&self.payload),"imageAttachments":images,
                "fileAttachments":crate::queue_input::files(&self.payload),"skills":self.payload["skills"],
                "quotes":self.payload["quotes"],
                "composerDraft":self.payload["composerDraft"],"completeInput":true},
            "submissionOptions":{"clientUserMessageId":self.payload["clientUserMessageId"],
                "model":self.payload["model"],"reasoningEffort":self.payload["reasoningEffort"]}})
    }
}

impl RemoteQueue {
    pub(super) fn delivery_pending(&self) -> bool {
        self.messages.iter().any(|m| matches!(m.state.as_str(), "sending" | "unknown"))
    }
    pub(super) fn is_awaiting_compaction(&self) -> bool {
        self.awaiting_compaction.is_some()
    }
    // 用户要求优先事项“状态优先”排序在会话处理排队消息的轮次切换空窗期不跳位：
    // 仅当存在原生队列项、正在派发的非直发排队消息，或整队未暂停且队头（跳过编辑草稿与直发记录）为待自动派发 queued 时返回 true；
    // 单条手动暂停、系统暂停或送达未知均不视为活跃队列。
    pub(super) fn has_active_queue(&self, native_queued: &[Value]) -> bool {
        if !native_queued.is_empty() {
            return true;
        }
        if self
            .messages
            .iter()
            .any(|m| !m.direct && m.state == "sending")
        {
            return true;
        }
        if self.paused {
            return false;
        }
        self.messages
            .iter()
            .find(|m| m.state != "editing" && !m.direct)
            .is_some_and(|m| m.state == "queued")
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
        // 统一将尚未发送的排队消息（含原单条手动暂停项）显式标为系统暂停，
        // 避免后续直接发送或单条引导清除 paused 标志时顺带放行旧消息，也不得掩盖真实系统暂停原因。
        for message in &mut self.messages {
            if !message.direct
                && (message.state == "queued" || (message.state == "paused" && message.manual_paused))
            {
                let was_manual = message.manual_paused;
                message.state = "paused".into();
                message.manual_paused = false;
                if was_manual || message.reason.is_empty() {
                    message.reason = reason.to_owned();
                }
            }
        }
        // 多条并发编辑期间发生暂停：同步将进行中的原始消息状态标记为系统暂停，
        // 避免后续提交其中一条并清除 self.paused 后，撤销另一条（Ctrl+Z）误复活为可执行 queued 或掩盖系统原因。
        for edit in self.edits.values_mut() {
            if edit.state == "editing"
                && !edit.original.direct
                && (edit.original.state == "queued"
                    || (edit.original.state == "paused" && edit.original.manual_paused))
            {
                let was_manual = edit.original.manual_paused;
                edit.original.state = "paused".into();
                edit.original.manual_paused = false;
                if was_manual || edit.original.reason.is_empty() {
                    edit.original.reason = reason.to_owned();
                }
            }
        }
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

    /// 架构收敛（OPT-003 方案 B / R3-3）：在手动引导被对端实时受限预检（409 EBUSY，明确未发出）拒绝时，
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

    pub(super) fn observe_turns(&mut self, turns: &[Value], status: &Value) {
        // 无论是否正在等待本队列派发的轮次，只要最新一轮报错失败且存在队列消息（含编辑中槽位），
        // 必须立即暂停队列并锚定该失败轮次 ID，既防止把报错当作正常回复续发，也避免编辑提交后永久卡死。
        if let Some(last) = turns.last()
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
        let Some(index) = turns.iter().position(|t| t["id"] == client) else {
            return;
        };
        let turn = &turns[index];
        // 用户要求引导完成后队列自然续发：CLI 可能把完成回执记在后续提示轮次。
        // 同一顺序历史中后续轮次已完成，也确认此前受理请求结束；不按提示文案识别，不解除既有暂停。
        if let Some(ended) = turns[index..]
            .iter()
            .find(|turn| {
                turn["_nativeDone"] == true
                    || turn["status"] == "failed"
                    || !turn["error"].is_null()
            })
        {
            self.awaiting_turn = None;
            // 原生中断或带错误终态均不能当作正常回复续发；必须保持暂停并暂停尚未发送的排队项。
            let ended_with_error =
                ended["status"] == "failed" || !ended["error"].is_null();
            if (matches!(ended["status"].as_str(), Some("interrupted" | "failed"))
                || !ended["error"].is_null()
                || ended["_nativeEndedWithoutReply"] == true)
                && !self.paused
            {
                // 接收后被原生结束且没有回复或发生错误时停止自动续发；下一条用户主动发送仍按真实空闲状态直接投递。
                if ended_with_error {
                    self.paused_error_turn_id = ended["id"].as_str().map(str::to_owned);
                    self.pause_with_reason("上一轮执行出错，队列已暂停；请核对后手动重试");
                } else {
                    self.pause_with_reason("上一轮已中断或未生成回复，队列已暂停；请核对后手动重试");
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
        // 编辑结束只保留结果和指纹；图片不在编辑回执中重复保存，最多保留 256 个已结束编辑。
        let ended: Vec<_> = self
            .edits
            .iter_mut()
            .filter(|(_, e)| e.state != "editing")
            .map(|(id, e)| {
                e.original.payload = Value::Null;
                id.clone()
            })
            .collect();
        for id in ended.iter().take(ended.len().saturating_sub(256)) {
            self.edits.remove(id);
        }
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
    pub(super) fn recover(&mut self) {
        // 用户要求断线不丢消息；派发中断只能待核对，服务重启绝不能把未知结果恢复成可自动发送。
        let mut had_sending = false;
        for message in &mut self.messages {
            if message.state == "sending" {
                message.state = "unknown".into();
                message.reason = "消息送达结果待核对，未自动重发".into();
                // 从服务重启起算：重启后对端重新接上原生会话，这段时间里仍可能出现接收记录。
                message.since = now_ms();
                had_sending = true;
            }
        }
        if had_sending {
            self.pause_with_reason("服务曾重启，队列已暂停，请核对后手动重试");
        } else if self.paused {
            // 旧存档或重启前在整队系统暂停期入队的 queued / manual_paused 项（含编辑原件）启动时统一归一化为系统暂停。
            let mut changed = false;
            for message in &mut self.messages {
                if !message.direct
                    && (message.state == "queued"
                        || (message.state == "paused" && message.manual_paused))
                {
                    let was_manual = message.manual_paused;
                    message.state = "paused".into();
                    message.manual_paused = false;
                    if was_manual || message.reason.is_empty() {
                        message.reason = "服务曾重启，队列已暂停，请核对后手动重试".into();
                    }
                    changed = true;
                }
            }
            for edit in self.edits.values_mut() {
                if edit.state == "editing"
                    && !edit.original.direct
                    && (edit.original.state == "queued"
                        || (edit.original.state == "paused" && edit.original.manual_paused))
                {
                    let was_manual = edit.original.manual_paused;
                    edit.original.state = "paused".into();
                    edit.original.manual_paused = false;
                    if was_manual || edit.original.reason.is_empty() {
                        edit.original.reason = "服务曾重启，队列已暂停，请核对后手动重试".into();
                    }
                    changed = true;
                }
            }
            if changed {
                self.revision += 1;
            }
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

    pub(super) fn naming_confirmations(&self, clients: &BTreeMap<String, String>, pending: &[Value]) -> Vec<(Value, String)> {
        // 只补同一待核对消息的已接收证据，不把读取到的旧历史或编辑回放计为新输入。
        self.messages.iter().filter(|m| !m.compact && m.native_edit.is_none()
            && matches!(m.state.as_str(), "sending" | "unknown"))
            .filter(|m| clients.values().any(|id| id == &m.id)
                || pending.iter().any(|p| p["clientUserMessageId"] == m.id && p["deliveryConfirmed"] != false))
            .map(|m| (m.payload.clone(), m.device_id.clone())).collect()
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

    pub(super) fn edits(&self) -> Vec<Value> {
        self.edits
            .iter()
            .filter(|(_, e)| e.state == "editing")
            .map(|(id, e)| {
                json!({"editId":id,"messageId":e.original.id,"state":e.state,
                "originalText":crate::queue_input::prompt(&e.original.payload),"createdAt":e.original.created_at,
                "message":e.original.view(self.paused)})
            })
            .collect()
    }
}

impl Conversation {
    pub(super) fn queue_snapshot(&self, epoch: &str) -> Value {
        json!({"ok":true,"threadId":self.id,"queueEpoch":epoch,
            "queueRevision":self.remote_queue.revision,
            "queuedMessages":self.remote_queue.messages(&self.queued_messages),
            "queuedEdits":self.remote_queue.edits(),"queuePaused":self.remote_queue.paused})
    }

    fn version_recovery_blocks_auto_send(&self) -> bool {
        self.native_control["versionRecovery"]["state"] == "pending"
            && matches!(
                self.native_control["versionRecovery"]["reason"].as_str(),
                Some("native_draft" | "interaction_unknown")
            )
    }

    fn can_auto_send(&self) -> bool {
        let last_turn_failed_unacknowledged = self.turns.last().is_some_and(|turn| {
            let failed = turn["status"] == "failed" || !turn["error"].is_null();
            failed
                && self.remote_queue.paused_error_turn_id.as_deref()
                    != turn["id"].as_str()
        });
        self.shared
            && !self.deleted
            && !self.active()
            // 最新一轮带错或失败且尚未经过暂停核对与人工授权时，绝不把错误当成正常回复自动续发下一条。
            && !last_turn_failed_unacknowledged
            // 原生草稿或输入状态未知时必须等用户处理，不能由 750ms 自动轮询反复触发版本恢复。
            && !self.version_recovery_blocks_auto_send()
            && !matches!(
                self.native_control["compaction"]["state"].as_str(),
                Some("pending" | "running" | "unknown")
            )
            && self.queued_messages.is_empty()
            && !self.remote_queue.paused
            && !self.remote_queue.delivery_pending()
            && self.remote_queue.awaiting_turn.is_none()
            && self.remote_queue.awaiting_compaction.is_none()
            && self
                .remote_queue
                .messages
                // 共用输入框按用户要求把取回内容视为草稿；只跳过编辑槽位，不能跳过暂停或未知消息。
                .iter()
                .find(|m| m.state != "editing")
                .is_some_and(|m| m.state == "queued" && !m.direct)
            && (self.native_status["tempo"] == "idle"
                || self.native_status["tempo"] == "blocked"
                    && self.native_status["needs"].is_null()
                    && self
                        .turns
                        .last()
                        .is_some_and(|t| t["status"] == "completed" && t["error"].is_null()))
    }
}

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
        self.remote_queue_changed(&c.id).await;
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

    pub(super) async fn remote_queue_changed(&self, id: &str) {
        if let Ok(snapshot) = self.queue(id).await {
            self.publish(json!({"method":"thread/queue/changed","params":snapshot}));
        }
    }

    pub(crate) async fn queue_edit_state(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        let edit_id = required(payload, "editId")?;
        let c = self.conversation(id).await?;
        let edit = c.remote_queue.edits.get(edit_id);
        let mut result = c.queue_snapshot(&self.epoch);
        result["editId"] = json!(edit_id);
        result["editState"] = json!(edit.map(|e| e.state.as_str()).unwrap_or("missing"));
        result["canResume"] = json!(edit.is_some_and(|e| e.state == "editing"));
        result["canDismiss"] = json!(edit.is_none_or(|e| e.state != "editing"));
        result["operationPending"] = json!(false);
        result["operationFingerprint"] = edit.and_then(|e| e.fingerprint.clone()).into();
        result["result"] = edit.map(|e| e.result.clone()).unwrap_or(Value::Null);
        result["message"] = edit.filter(|e| e.state == "editing").map(|e| e.original.view(c.remote_queue.paused)).unwrap_or(Value::Null);
        Ok(result)
    }

    pub(super) async fn enqueue_shared(
        &self,
        id: &str,
        process: &Process,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.enqueue_shared_input(id, process, payload, None, authorization)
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
        self.enqueue_shared_input(id, process, payload, Some(native_edit), authorization)
            .await
    }

    async fn enqueue_shared_input(
        &self,
        id: &str,
        process: &Process,
        payload: &Value,
        native_edit: Option<Value>,
        authorization: &HarnessAuthorization,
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
        // 用户要求以当前执行状态决定排队：发送前刷新同一连接的原生快照，不能沿用上轮 active 缓存。
        // 此处仅查询；失败时本次消息尚未准入，必须保留草稿，不能转成送达未知或创建队列项。
        {
            let _stage = crate::send_timing::stage("claudeSharedSyncMs");
            process
                .control(json!({"subtype":"shared_sync"}), Some(authorization))
                .await
                .map_err(|failure| {
                    if failure
                        .downcast_ref::<ApiError>()
                        .is_some_and(|e| matches!(e.code, 401 | 403))
                    {
                        failure
                    } else {
                        // 提示里带上 Claude 连接端给出的实际原因（例如历史读取器启动失败），不能只说“无法核对”。
                        let notice = "暂时无法核对 Claude 当前执行状态，本次消息尚未投递";
                        match failure.to_string().strip_prefix("Claude 控制请求失败：") {
                            Some(reason) => error(503, format!("{notice}（{reason}）")),
                            None => error(503, notice),
                        }
                    }
                })?;
        }
        authorization.check().await?;
        // 用户拍板（OPT-003，2026-12-08）：Claude 共享会话执行中选「引导方式」且非历史编辑/压缩排队时，
        // 以隐藏 direct=true, steer=true 直接派发原生 priority="next" 引导，不改动已有排队消息；
        // 命中压缩或待处理交互等受限态时静默自动降级为入队等待。
        let want_steer = native_edit.is_none()
            && payload["sendMode"] == "steer"
            && payload["queueOnly"] != true;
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
                let running = c.running_for_send();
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
                c.remote_queue.messages.push(Message {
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
                });
                if direct && !direct_steer {
                    if c.remote_queue.paused && !c.active() && c.queued_messages.is_empty() {
                        c.remote_queue.awaiting_turn = None;
                    }
                    // 直接发送新消息只解除当前直接投递的阻塞，不能把原已暂停队列里的待发项顺带放行。
                    c.remote_queue.freeze_other_queued_if_paused(&client_id);
                    c.remote_queue.paused = false;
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
                result["steeringFallbackReason"] = json!("当前会话状态暂不支持立即引导，消息已加入排队");
            }
            return Ok(result);
        }
        crate::send_timing::set_delivery_state("queued");
        self.remote_queue_changed(id).await;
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
            self.remote_queue_changed(id).await;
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
            if let Some(edit) = &message.native_edit {
                let (model, effort) = (model.to_owned(), effort.to_owned());
                edit_settings = Some((model.clone(), effort.clone()));
                return process
                    .control(
                        json!({"subtype":"shared_edit_message","client_id":message.id,
                    "native_user_id":edit["native_user_id"],"history_head":edit["history_head"],
                    "prompt":message.payload["prompt"],"model":model,"effort":effort}),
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
            crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());
            self.change(|saved| {
                let current = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                current.model = c.model;
                current.effort = c.effort;
                current.permission_mode = c.permission_mode;
                Ok(())
            })
            .await?;
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller.send_timing_tracker.register_current(id, None);
            }
            let _send_stage = crate::send_timing::stage("claudeSharedSendMs");
            let content = input_content_async(&message.payload).await?;
            process
                .control(
                    json!({"subtype":"shared_send","client_id":message.id,
                    // 远程队列自行管理普通消息顺序；只有点击“引导”或 OPT-003 直发引导才把 steer=true 交给原生 nextTurn。
                    "content":content,"steer":steer,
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
        let restricted_steer_reject = steer
            && !remove_if_unsent
            && not_sent
            && result
                .as_ref()
                .err()
                .and_then(|e| e.downcast_ref::<ApiError>())
                .is_some_and(|e| e.code == 409);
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
                    if m.direct {
                        m.direct = false;
                        m.steer = false;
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
        self.remote_queue_changed(id).await;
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
        if !message.compact && message.native_edit.is_none()
            && let Some(controller) = self.controller.get().and_then(Weak::upgrade)
        {
            controller.conversation_naming.accepted("send", &message.payload, &response, &authorization.device.id);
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
            let lock = self.lock(&id).await;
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
    }

    pub(super) async fn edit_remote_queue(
        self: &Arc<Self>,
        id: &str,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        authorization.check().await?;
        // 在单一 saved 写锁内原子判断与变更：幂等空操作自动回滚免写盘，杜绝锁外只读预检与异步 ingest 的竞态。
        let (mut response, mutated) = self
            .change_if_changed(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                let (result, changed) =
                    c.remote_queue
                        .edit_with_auth(action, payload, Some(authorization))?;
                if changed {
                    c.remote_queue.compact();
                    c.remote_queue.revision += 1;
                }
                Ok((result, changed))
            })
            .await?;
        let c = self.conversation(id).await?;
        for (key, value) in c.queue_snapshot(&self.epoch).as_object().unwrap() {
            response[key] = value.clone();
        }
        if mutated {
            self.remote_queue_changed(id).await;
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
                        let lock = service.lock(&thread_id).await;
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
            let visible: Vec<_> = self
                .messages
                .iter()
                .filter(|m| !m.direct && m.state != "editing")
                .collect();
            let ids = payload["messageIds"]
                .as_array()
                .ok_or_else(|| error(400, "队列顺序无效"))?;
            let expected = payload["expectedMessageIds"]
                .as_array()
                .ok_or_else(|| error(400, "缺少队列顺序基线"))?;
            if !(ids.len() == visible.len()
                && expected.len() == visible.len()
                && visible
                    .iter()
                    .zip(expected)
                    .all(|(m, id)| id == &json!(m.id))
                && ids.iter().collect::<HashSet<_>>().len() == ids.len()
                && visible
                    .iter()
                    .all(|m| matches!(m.state.as_str(), "queued" | "paused"))
                && ids
                    .iter()
                    .all(|id| visible.iter().any(|m| id == &json!(m.id))))
            {
                return Err(error(409, "队列顺序已变化，请刷新后重试"));
            }
            let mut reordered: Vec<_> = visible.into_iter().cloned().collect();
            reordered.sort_by_key(|m| ids.iter().position(|id| id == &json!(m.id)).unwrap());
            for (slot, message) in self
                .messages
                .iter_mut()
                .filter(|m| !m.direct && m.state != "editing")
                .zip(reordered)
            {
                *slot = message;
            }
            return Ok((response, true));
        }
        if matches!(
            action,
            "editQueued" | "cancelQueuedEdit" | "dismissQueuedEdit"
        ) {
            let edit_id = required(payload, "editId")?;
            if action == "dismissQueuedEdit" {
                if payload["confirmed"] != true {
                    return Err(error(409, "编辑尚未结束"));
                }
                if let Some(edit) = self.edits.get(edit_id) {
                    if edit.state == "editing" {
                        return Err(error(409, "编辑尚未结束"));
                    }
                    self.edits.remove(edit_id);
                }
                // 服务端已无该编辑记录（与 /api/read/queueEdit 的 editState: missing / canDismiss: true 对齐），幂等返回。
                return Ok((json!({"ok":true,"editId":edit_id,"editState":"missing"}), true));
            }
            let edit = self
                .edits
                .get(edit_id)
                .cloned()
                .ok_or_else(|| error(409, "队列编辑已失效"))?;
            let operation = edit_fingerprint(action, payload);
            if edit.state != "editing" {
                if edit.fingerprint.as_deref() != Some(&operation) {
                    return Err(error(409, "此次编辑已按其他内容完成"));
                }
                return Ok((edit.result, true));
            }
            let message = self
                .messages
                .iter_mut()
                .find(|m| m.id == edit.original.id && m.state == "editing")
                .ok_or_else(|| error(409, "编辑中的消息已变化"))?;
            if action == "cancelQueuedEdit" {
                *message = edit.original.clone();
                // 取消编辑必须保留原暂停状态；若编辑期间队列转为系统暂停，还原后的待发项（含原手动暂停项）须同步升级为系统暂停。
                if self.paused
                    && !message.direct
                    && (message.state == "queued"
                        || (message.state == "paused" && message.manual_paused))
                {
                    let was_manual = message.manual_paused;
                    message.state = "paused".into();
                    message.manual_paused = false;
                    if was_manual || message.reason.is_empty() {
                        message.reason = "原队列已暂停，请手动重试".into();
                    }
                }
            } else {
                let mut edited = crate::queue_input::edit_content(&message.payload, payload, true)?;
                let original: Vec<_> = edit.original.payload["images"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .collect();
                let retained = payload["retainedImageSources"].as_array();
                // 用户要求最多 8 张原图完整编辑；每张只解码并计算一次摘要，校验与筛选复用，保留原图片顺序。
                let sources: Vec<_> = if retained.is_some() {
                    original
                        .iter()
                        .map(|image| json!(image_source(image)))
                        .collect()
                } else {
                    Vec::new()
                };
                if let Some(retained) = retained {
                    if !(retained.iter().all(|source| sources.contains(source))
                        && retained.iter().collect::<HashSet<_>>().len() == retained.len())
                    {
                        return Err(error(409, "保留图片的来源已变化"));
                    }
                }
                let mut images: Vec<_> = original
                    .into_iter()
                    .enumerate()
                    .filter(|(index, _)| {
                        retained.is_none_or(|values| values.contains(&sources[*index]))
                    })
                    .map(|(_, image)| image.clone())
                    .collect();
                images.extend(payload["images"].as_array().into_iter().flatten().cloned());
                edited["images"] = json!(images);
                // 用户要求保留+新增仍共用 8 张、12 MiB 内联总量上限；暂存原图（localPath）不计入内联额度。
                super::super::validate_merged_input_images(&edited)?;
                validate_input_content(&edited)?;
                message.payload = edited;
                message.state = "queued".into();
                message.reason.clear();
                message.manual_paused = false;
            }
            let state = if action == "editQueued" {
                "committed"
            } else {
                "canceled"
            };
            response = json!({"ok":true,"editId":edit_id,"messageId":message.id,"editState":state});
            self.edits.insert(
                edit_id.into(),
                Edit {
                    original: edit.original,
                    state: state.into(),
                    fingerprint: Some(operation),
                    result: response.clone(),
                },
            );
            if action == "editQueued" && self.paused {
                // 用户再次发送只授权这条编辑稿；原任务失败/停止留下的其他消息与其余并发编辑继续保持暂停。
                let committed_id = response["messageId"].as_str().unwrap_or("");
                self.freeze_other_queued_if_paused(committed_id);
                self.paused = false;
            }
            return Ok((response, true));
        }
        let message_id = required(payload, "messageId")?;
        let index = self
            .messages
            .iter()
            .position(|m| !m.direct && m.id == message_id)
            .ok_or_else(|| error(409, "此消息已交给 Claude，或队列已经变化"))?;
        if !matches!(self.messages[index].state.as_str(), "queued" | "paused") {
            return Err(error(409, "消息正在编辑、发送或等待核对"));
        }
        if action == "removeQueued" {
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
        if action == "resumeQueued" {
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
            return Ok((response, changed));
        }
        if self.messages[index].compact {
            return Err(error(400, "排队压缩不能编辑，只能删除或调整顺序"));
        }
        if &payload["originalText"] != crate::queue_input::prompt(&self.messages[index].payload)
            || payload["clientUserMessageId"]
                != self.messages[index].payload["clientUserMessageId"]
            || payload["createdAt"] != self.messages[index].created_at
        {
            return Err(error(409, "队列消息的内容或身份已变化"));
        }
        if action != "beginQueuedEdit" {
            return Err(error(400, "不支持的队列操作"));
        }
        let edit_id = required(payload, "editId")?;
        if self.edits.contains_key(edit_id) {
            return Err(error(409, "编辑标识已使用"));
        }
        // 用户要求参考 Codex App 的队列编辑逻辑：允许编辑某条排队消息时继续取回编辑其他排队消息，
        // 不再按会话互斥阻断；各条通过独立 editId 保留各自原位槽位与原始附件快照。
        if let Some(expected) = payload["expectedImageSources"].as_array() {
            let images: Vec<_> = self.messages[index].payload["images"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|i| json!(image_source(i)))
                .collect();
            if expected != &images {
                return Err(error(409, "队列图片已变化"));
            }
        }
        let original = self.messages[index].clone();
        self.messages[index].state = "editing".into();
        self.edits.insert(
            edit_id.into(),
            Edit {
                original,
                state: "editing".into(),
                fingerprint: None,
                result: Value::Null,
            },
        );
        Ok((json!({"ok":true,"editId":edit_id,"messageId":message_id,"editState":"editing",
            "message":self.edits[edit_id].original.view(self.paused)}), true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use std::collections::VecDeque;

    #[derive(Clone, Copy)]
    enum Reply {
        Accepted,
        Deferred,
        DeferredNativeDraft,
        Rejected,
        ControlRejected,
        Unknown,
        CompletedUnknown,
        WrongCommand,
        SyncIdle,
        SyncActive,
        SyncRejected,
        // 对端因 CLI 一直不响应停止请求而强制结束了它的进程（interrupt 的答复带 forced）。
        Forced,
        PermissionPending,
    }

    async fn fixture() -> (
        tempfile::TempDir,
        tempfile::TempDir,
        Arc<Claude>,
        Conversation,
        HarnessAuthorization,
        Arc<Mutex<Vec<Value>>>,
        Arc<Mutex<VecDeque<Reply>>>,
    ) {
        let (directory, service, mut c) = super::super::tests::fixture();
        let (auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
        c.shared = true;
        c.native_status = json!({"tempo":"active","state":"working"});
        service
            .change(|saved| {
                saved.conversations.insert(c.id.clone(), c.clone());
                Ok(())
            })
            .await
            .unwrap();
        service
            .controller
            .set(Arc::downgrade(&auth.controller))
            .ok();
        let channel = Arc::new(Channel {
            live: AtomicBool::new(true),
            generation: "queue-fixture".into(),
            pending: Mutex::new(HashMap::new()),
        });
        let (input, output) = tokio::io::duplex(64 * 1024);
        let (writer, _) = spawn_writer(input, WRITE_TIMEOUT);
        let process = Arc::new(Process {
            _child: Mutex::new(None),
            writer,
            channel: channel.clone(),
            shared: true,
            stateless_reader: false,
            catalog_epoch: 0,
            initialization: json!({"models":[{"value":"test-model","supportedEffortLevels":["low","max"]}],
                "commands":[{"name":"compact"}]}),
        });
        service.processes.lock().await.insert(c.id.clone(), process);
        service
            .observed
            .lock()
            .await
            .insert(c.id.clone(), channel.generation.clone());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let replies = Arc::new(Mutex::new(VecDeque::<Reply>::new()));
        let (record, plan, weak, id) = (
            calls.clone(),
            replies.clone(),
            Arc::downgrade(&service),
            c.id.clone(),
        );
        tokio::spawn(async move {
            let mut lines = BufReader::new(output).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let frame: Value = serde_json::from_str(&line).unwrap();
                let request = &frame["request"];
                if request["subtype"] == "shared_sync" {
                    let next = {
                        let mut plan = plan.lock().await;
                        if matches!(
                            plan.front(),
                            Some(Reply::SyncIdle | Reply::SyncActive | Reply::SyncRejected)
                        ) {
                            plan.pop_front()
                        } else {
                            None
                        }
                    };
                    if let Some(state @ (Reply::SyncIdle | Reply::SyncActive)) = next
                        && let Some(service) = weak.upgrade()
                    {
                        service
                            .change(|saved| {
                                let c = saved.conversations.get_mut(&id).unwrap();
                                let active = matches!(state, Reply::SyncActive);
                                c.native_status =
                                    json!({"tempo":if active {"active"} else {"idle"}});
                                c.turns.last_mut().unwrap()["status"] =
                                    json!(if active { "inProgress" } else { "completed" });
                                Ok(())
                            })
                            .await
                            .unwrap();
                    }
                    if let Some(sender) = channel
                        .pending
                        .lock()
                        .await
                        .remove(frame["request_id"].as_str().unwrap())
                    {
                        let response = if matches!(next, Some(Reply::SyncRejected)) {
                            // 与真实读取链路一致：保留原因并标记结果未知。发送前的查询失败仍须按未投递处理。
                            Err(dispatched_unknown(ApiError::new(
                                503,
                                "Claude 控制请求失败：状态查询失败",
                            ))
                            .into())
                        } else {
                            Ok(json!({}))
                        };
                        let _ = sender.send(response);
                    }
                    continue;
                }
                record.lock().await.push(request.clone());
                let reply = plan.lock().await.pop_front().unwrap_or(Reply::Accepted);
                if request["subtype"] == "shared_send"
                    && matches!(reply, Reply::Accepted)
                    && let Some(service) = weak.upgrade()
                {
                    service
                        .change(|saved| {
                            let c = saved.conversations.get_mut(&id).unwrap();
                            c.native_status = json!({"tempo":"active","state":"working"});
                            c.queued_messages.push(json!({"id":request["client_id"],
                            "clientUserMessageId":request["client_id"],"deliveryConfirmed":true}));
                            Ok(())
                        })
                        .await
                        .unwrap();
                }
                if request["subtype"] == "shared_native_command"
                    && matches!(reply, Reply::Accepted)
                    && let Some(service) = weak.upgrade()
                {
                    service
                        .change(|saved| {
                            let c = saved.conversations.get_mut(&id).unwrap();
                            c.native_control = json!({"compaction":{"state":"pending"},
                            "commands":[{"id":request["id"],"name":"compact","state":"pending"}]});
                            Ok(())
                        })
                        .await
                        .unwrap();
                }
                if request["subtype"] == "shared_native_command"
                    && matches!(reply, Reply::CompletedUnknown)
                    && let Some(service) = weak.upgrade()
                {
                    service
                        .change(|saved| {
                            let current = saved.conversations.get_mut(&id).unwrap();
                            current.native_control = json!({"compaction":{"state":"idle"},
                            "commands":[{"id":request["id"],"name":"compact","state":"completed"}],
                            "compactionEvents":[{"id":request["id"],"status":"completed"}]});
                            Ok(())
                        })
                        .await
                        .unwrap();
                }
                let response = match reply {
                    Reply::Accepted if request["subtype"] == "shared_native_command" => Ok(
                        json!({"accepted":true,"nativeCommand":{"id":request["id"],"state":"pending"}}),
                    ),
                    Reply::Accepted => Ok(json!({"accepted":true})),
                    Reply::Forced => Ok(json!({"forced":true})),
                    Reply::Deferred => Ok(json!({"deferred":true,"accepted":false})),
                    Reply::DeferredNativeDraft => Ok(json!({
                        "deferred":true,"accepted":false,
                        "versionRecovery":{"state":"pending","reason":"native_draft"}
                    })),
                    Reply::Rejected => Err(ApiError::new(409, "尚未投递").into()),
                    Reply::ControlRejected => Err(ApiError::new(
                        503,
                        "Claude 控制请求失败：原生会话仍在其他 CLI 中打开",
                    )
                    .into()),
                    Reply::Unknown | Reply::CompletedUnknown => {
                        Err(ApiError::new(503, "回执未知").after_admission().into())
                    }
                    Reply::WrongCommand => Ok(json!({"accepted":true,
                        "nativeCommand":{"id":"another-command","name":"compact","state":"pending"}})),
                    Reply::PermissionPending => Ok(json!({"permissionPending":true,
                        "nativeSettings":{"permissionMode":"acceptEdits","changes":{
                            "permissionMode":{"id":"pending-permission","requested":"configured",
                            "state":"pending","reason":"原生正在等待审批"}}}})),
                    Reply::SyncIdle | Reply::SyncActive | Reply::SyncRejected => unreachable!(),
                };
                if let Some(sender) = channel
                    .pending
                    .lock()
                    .await
                    .remove(frame["request_id"].as_str().unwrap())
                {
                    let _ = sender.send(response);
                }
            }
        });
        (directory, auth_directory, service, c, auth, calls, replies)
    }

    fn payload(c: &Conversation, id: &str) -> Value {
        json!({"threadId":c.id,"clientUserMessageId":id,"prompt":format!("正文-{id}")})
    }

    #[tokio::test]
    async fn compaction_boundary_deferred_retry_uses_the_current_device_authorization() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        let compact = service
            .command("compact", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        let mut device = auth.device.clone();
        device.id = "new-compaction-device".into();
        auth.controller
            .auth
            .lock()
            .await
            .devices
            .push(device.clone());
        let current_auth = auth
            .controller
            .authorization(device.clone(), Some("steerQueued"));
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns[0]["status"] = json!("completed");
                Ok(())
            })
            .await
            .unwrap();
        replies.lock().await.push_back(Reply::SyncActive);
        let deferred = service
            .command(
                "steerQueued",
                &json!({"threadId":c.id,"messageId":compact["messageId"]}),
                &current_auth,
            )
            .await
            .unwrap();
        assert_eq!(deferred["deliveryState"], "queued");
        let rebound = service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .messages[0]
            .clone();
        assert_eq!(rebound.device_id, device.id);
        auth.controller
            .auth
            .lock()
            .await
            .devices
            .retain(|device| device.id != auth.device.id);
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns[0]["status"] = json!("completed");
                // 反事实核对：恢复旧版本遗留的设备绑定时，原有撤销保护会阻止续发。
                current.remote_queue.messages[0].device_id = auth.device.id.clone();
                Ok(())
            })
            .await
            .unwrap();
        service.drain_remote_queues().await;
        assert!(calls.lock().await.is_empty());
        service
            .change(|saved| {
                saved
                    .conversations
                    .get_mut(&c.id)
                    .unwrap()
                    .remote_queue
                    .messages[0]
                    .device_id = rebound.device_id;
                Ok(())
            })
            .await
            .unwrap();
        service.drain_remote_queues().await;
        assert_eq!(
            calls.lock().await.len(),
            1,
            "恢复同次显式重试的有效设备后，压缩应只续发一次"
        );
        assert_eq!(calls.lock().await[0]["subtype"], "shared_native_command");
    }

    #[tokio::test]
    async fn compaction_boundary_retry_rejects_old_attempt_completion() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        let compact = service
            .command("compact", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns[0]["status"] = json!("completed");
                Ok(())
            })
            .await
            .unwrap();
        for reply in [Reply::Rejected, Reply::Unknown] {
            replies.lock().await.push_back(reply);
            assert!(
                service
                    .command(
                        "steerQueued",
                        &json!({"threadId":c.id,"messageId":compact["messageId"]}),
                        &auth
                    )
                    .await
                    .is_err()
            );
        }
        let attempts = calls.lock().await.clone();
        assert_ne!(
            attempts[0]["id"], attempts[1]["id"],
            "明确重试必须取得新的原生命令身份"
        );
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current
                    .remote_queue
                    .observe_compaction(&json!({"compactionEvents":[{
                "id":attempts[0]["id"],"status":"completed"}]}));
                assert_eq!(current.remote_queue.messages.len(), 1);
                current
                    .remote_queue
                    .observe_compaction(&json!({"compactionEvents":[{
                "id":attempts[1]["id"],"status":"completed"}]}));
                assert!(current.remote_queue.messages.is_empty());
                assert!(current.remote_queue.paused, "核对未知回执不能解除原有暂停");
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn compaction_boundary_native_completion_precedes_unknown_reply_and_wrong_reply_is_rejected()
     {
        for reply in [Reply::CompletedUnknown, Reply::WrongCommand] {
            let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
            let compact = service
                .command("compact", &json!({"threadId":c.id}), &auth)
                .await
                .unwrap();
            service
                .change(|saved| {
                    let current = saved.conversations.get_mut(&c.id).unwrap();
                    current.native_status = json!({"tempo":"idle"});
                    current.turns[0]["status"] = json!("completed");
                    Ok(())
                })
                .await
                .unwrap();
            replies.lock().await.push_back(reply);
            let result = service
                .command(
                    "steerQueued",
                    &json!({"threadId":c.id,"messageId":compact["messageId"]}),
                    &auth,
                )
                .await;
            let queue = service.queue(&c.id).await.unwrap();
            if matches!(reply, Reply::CompletedUnknown) {
                assert_eq!(result.unwrap()["deliveryState"], "accepted");
                assert!(queue["queuedMessages"].as_array().unwrap().is_empty());
            } else {
                assert!(result.is_err());
                assert_eq!(
                    queue["queuedMessages"][0]["submission"]["status"],
                    "outcome-unknown"
                );
            }
            assert_eq!(calls.lock().await.len(), 1, "回包异常不能重发压缩");
        }
    }

    #[tokio::test]
    async fn compaction_boundary_rejected_head_keeps_followers_paused_after_removal() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        let compact = service
            .command("compact", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        service
            .command("send", &payload(&c, "follower"), &auth)
            .await
            .unwrap();
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns[0]["status"] = json!("completed");
                Ok(())
            })
            .await
            .unwrap();
        replies.lock().await.push_back(Reply::Rejected);
        assert!(
            service
                .command(
                    "steerQueued",
                    &json!({"threadId":c.id,"messageId":compact["messageId"]}),
                    &auth
                )
                .await
                .is_err()
        );
        service
            .command(
                "removeQueued",
                &json!({"threadId":c.id,"messageId":compact["messageId"]}),
                &auth,
            )
            .await
            .unwrap();
        service.drain_remote_queues().await;
        assert_eq!(
            calls.lock().await.len(),
            1,
            "删除失败压缩后不能自动发送后续消息"
        );
        assert_eq!(service.queue(&c.id).await.unwrap()["queuePaused"], true);
    }

    #[tokio::test]
    async fn compaction_boundary_unknown_result_accepts_only_the_same_native_attempt() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        let compact = service
            .command("compact", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns[0]["status"] = json!("completed");
                Ok(())
            })
            .await
            .unwrap();
        replies.lock().await.push_back(Reply::Unknown);
        assert!(
            service
                .command(
                    "steerQueued",
                    &json!({"threadId":c.id,"messageId":compact["messageId"]}),
                    &auth
                )
                .await
                .is_err()
        );
        let command = calls.lock().await[0].clone();
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                for control in [
                    json!({"commands":[{"id":command["id"],"name":"compact","state":"pending"}]}),
                    json!({"compactionEvents":[{"id":"other-attempt","status":"completed"}]}),
                ] {
                    current.remote_queue.observe_compaction(&control);
                    assert_eq!(
                        current.remote_queue.messages.len(),
                        1,
                        "意图或其它压缩不能确认原请求"
                    );
                }
                current.remote_queue.observe_compaction(&json!({
                    "compactionEvents":[{"id":command["id"],"status":"completed"}]
                }));
                assert!(
                    current.remote_queue.messages.is_empty(),
                    "相同原生命令的完成证据必须解除未知队列项"
                );
                assert!(current.remote_queue.awaiting_compaction.is_none());
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn manual_compaction_queues_with_messages_and_waits_for_its_own_terminal_status() {
        for outcome in ["completed", "failed", "interrupted", "unknown"] {
            let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
            let compact = service
                .command("compact", &json!({"threadId":c.id}), &auth)
                .await
                .unwrap();
            assert_eq!(compact["deliveryState"], "queued");
            let queued = compact["queuedMessages"][0].clone();
            assert_eq!(queued["action"], "compact");
            assert_eq!(queued["text"], "压缩上下文");
            service
                .command("send", &payload(&c, "after-compact"), &auth)
                .await
                .unwrap();
            assert!(
                calls.lock().await.is_empty(),
                "执行中不能派发压缩或后续消息"
            );
            assert!(
                service
                    .command(
                        "steerQueued",
                        &json!({"threadId":c.id,"messageId":queued["id"]}),
                        &auth
                    )
                    .await
                    .is_err()
            );
            assert!(
                service
                    .command(
                        "beginQueuedEdit",
                        &json!({"threadId":c.id,"messageId":queued["id"],"editId":"compact-edit"}),
                        &auth
                    )
                    .await
                    .is_err()
            );
            service
                .change(|saved| {
                    let current = saved.conversations.get_mut(&c.id).unwrap();
                    current.native_status = json!({"tempo":"idle"});
                    current.turns[0]["status"] = json!("completed");
                    Ok(())
                })
                .await
                .unwrap();
            service.drain_remote_queues().await;
            service.drain_remote_queues().await;
            let command = calls.lock().await[0].clone();
            assert_eq!(command["subtype"], "shared_native_command");
            assert_eq!(command["name"], "compact");
            assert_eq!(
                calls.lock().await.len(),
                1,
                "压缩仅受理或短暂空闲时不能续发"
            );
            service
                .change(|saved| {
                    let current = saved.conversations.get_mut(&c.id).unwrap();
                    current.native_control = json!({"compaction":{"state":"idle"},
                    "commands":[{"id":command["id"],"state":"completed"}],
                    "compactionEvents":[{"id":command["id"],"status":outcome}]});
                    current
                        .remote_queue
                        .observe_compaction(&current.native_control);
                    Ok(())
                })
                .await
                .unwrap();
            service.drain_remote_queues().await;
            assert_eq!(
                calls.lock().await.len(),
                if outcome == "completed" { 2 } else { 1 }
            );
            if outcome == "completed" {
                assert_eq!(calls.lock().await[1]["client_id"], "after-compact");
            }
        }
    }

    #[tokio::test]
    async fn manual_compaction_waits_behind_a_turn_blocked_on_native_approval() {
        let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"blocked","needs":"permission prompt"});
                Ok(())
            })
            .await
            .unwrap();
        let queued = service
            .command("compact", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        assert_eq!(queued["deliveryState"], "queued");
        service.drain_remote_queues().await;
        assert!(
            calls.lock().await.is_empty(),
            "等待当前轮次审批时不能直接派发压缩"
        );
    }

    #[tokio::test]
    async fn manual_compaction_rechecks_running_state_after_applying_model_choice() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        replies.lock().await.extend([
            Reply::SyncIdle,
            Reply::Accepted,
            Reply::Accepted,
            Reply::SyncActive,
        ]);
        let queued = tokio::time::timeout(
            Duration::from_secs(5),
            service.command(
                "compact",
                &json!({"threadId":c.id,"reasoningEffort":"max"}),
                &auth,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(queued["deliveryState"], "queued");
        assert_eq!(queued["queuedMessages"][0]["action"], "compact");
        assert_eq!(calls.lock().await.len(), 2);
        assert_eq!(calls.lock().await[0]["subtype"], "set_model");
        assert_eq!(calls.lock().await[1]["subtype"], "apply_flag_settings");
    }

    #[tokio::test]
    async fn manual_compaction_keeps_idle_direct_and_safe_retry() {
        for reply in [Reply::Accepted, Reply::Rejected, Reply::Unknown] {
            let (directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
            let queued = service
                .command("compact", &json!({"threadId":c.id}), &auth)
                .await
                .unwrap();
            service
                .command("stop", &json!({"threadId":c.id}), &auth)
                .await
                .unwrap();
            service
                .change(|saved| {
                    let current = saved.conversations.get_mut(&c.id).unwrap();
                    current.native_status = json!({"tempo":"idle"});
                    current.turns[0]["status"] = json!("completed");
                    Ok(())
                })
                .await
                .unwrap();
            service.drain_remote_queues().await;
            assert_eq!(calls.lock().await.len(), 1, "停止后队列保持暂停");
            replies.lock().await.push_back(reply);
            let result = service
                .command(
                    "steerQueued",
                    &json!({"threadId":c.id,"messageId":queued["messageId"]}),
                    &auth,
                )
                .await;
            let queue = service.queue(&c.id).await.unwrap();
            if matches!(reply, Reply::Accepted) {
                assert!(result.is_ok());
                assert!(queue["queuedMessages"].as_array().unwrap().is_empty());
            } else {
                assert!(result.is_err());
                assert_eq!(
                    queue["queuedMessages"][0]["submission"]["status"],
                    if matches!(reply, Reply::Unknown) {
                        "outcome-unknown"
                    } else {
                        "queued"
                    }
                );
                let restored = Claude::new(directory.path()).unwrap();
                assert_eq!(
                    restored.queue(&c.id).await.unwrap()["queuedMessages"][0]["action"],
                    "compact"
                );
            }
            service.drain_remote_queues().await;
            assert_eq!(calls.lock().await.len(), 2, "未知或失败压缩不能自动重放");
        }
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        replies.lock().await.push_back(Reply::SyncIdle);
        let direct = service
            .command("compact", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        assert!(direct["nativeCommand"].is_object());
        assert_ne!(direct["deliveryState"], "queued");
        assert_eq!(calls.lock().await.len(), 1);
    }

    #[tokio::test]
    async fn permission_pending_during_native_approval_does_not_block_direct_send() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"blocked","sessionStatus":"waiting",
                    "needs":"permission prompt"});
                current.permission_mode = Some("plan".into());
                Ok(())
            })
            .await
            .unwrap();
        replies
            .lock()
            .await
            .extend([Reply::PermissionPending, Reply::Accepted]);
        let mut input = payload(&c, "permission-followup");
        input["permissionMode"] = json!("configured");
        let result = service.command("send", &input, &auth).await.unwrap();
        assert_eq!(result["deliveryState"], "accepted");
        let calls = calls.lock().await;
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["subtype"], "set_permission_mode");
        assert_eq!(calls[1]["subtype"], "shared_send");
        assert_eq!(calls[1]["steer"], false);
        assert_eq!(calls[1]["idle_only"], false);
        let current = service.conversation(&c.id).await.unwrap();
        assert_eq!(current.permission_mode.as_deref(), Some("plan"));
        assert_eq!(current.turns[0]["status"], "inProgress");
        assert_ne!(current.turns[0]["_stopRequested"], true);
    }

    #[tokio::test]
    async fn permission_change_while_running_preserves_the_turn_and_reports_pending_state() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        replies.lock().await.push_back(Reply::PermissionPending);
        let result = service
            .set_permissions(&c.id, "configured", &auth)
            .await
            .unwrap();
        assert_eq!(result["permissionPending"], true);
        assert_eq!(result["appliesTo"], "whenReady");
        assert_eq!(result["nativePermissionMode"], "acceptEdits");
        let current = service.conversation(&c.id).await.unwrap();
        assert_eq!(current.permission_mode.as_deref(), Some("configured"));
        assert_eq!(current.turns[0]["status"], "inProgress");
        assert_eq!(
            current.native_control["settings"]["changes"]["permissionMode"]["state"],
            "pending"
        );
        assert_eq!(calls.lock().await.len(), 1);
        assert_eq!(calls.lock().await[0]["subtype"], "set_permission_mode");
    }

    #[test]
    fn queue_image_edit_preserves_selected_original_and_rejects_foreign_sources() {
        let images: Vec<_> = (0..3).map(|color| {
            let mut png = std::io::Cursor::new(Vec::new());
            image::DynamicImage::ImageRgb8(image::ImageBuffer::from_pixel(1, 1, image::Rgb([color, 0, 0])))
                .write_to(&mut png, image::ImageFormat::Png).unwrap();
            json!({"name":format!("{color}.png"),"mime":"image/png","size":png.get_ref().len(),
                "dataUrl":format!("data:image/png;base64,{}",base64::engine::general_purpose::STANDARD.encode(png.get_ref()))})
        }).collect();
        let original = Message {
            native_command_id: None,
            since: 0,
            compact: false,
            id: "images".into(),
            payload: json!({"prompt":"原图","clientUserMessageId":"images",
            "images":[images[0],images[1]],"files":[{"kind":"file","name":"old.txt","path":"/tmp/old.txt","size":1}]}),
            created_at: 1,
            device_id: "device".into(),
            key_id: "key".into(),
            state: "queued".into(),
            direct: false,
            steer: false,
            reason: String::new(),
            manual_paused: false,
            native_intent: None,
            native_edit: None,
        };
        let mut queue = RemoteQueue {
            messages: vec![original.clone()],
            ..Default::default()
        };
        queue.edit("beginQueuedEdit", &json!({"messageId":"images","editId":"edit-images","clientUserMessageId":"images",
            "originalText":"原图","createdAt":1,"expectedImageSources":[image_source(&images[0]),image_source(&images[1])]})).unwrap();
        assert!(
            queue
                .edit(
                    "editQueued",
                    &json!({"editId":"edit-images","prompt":"修改",
            "retainedImageSources":["inline:foreign"]})
                )
                .is_err()
        );
        assert_eq!(queue.messages[0].payload, original.payload);
        queue
            .edit(
                "editQueued",
                &json!({"editId":"edit-images","prompt":"修改",
            "retainedImageSources":[image_source(&images[1])],"images":[images[2]],
            "skills":[],"files":[{"kind":"file","name":"new.txt","path":"/tmp/new.txt","size":1}],"retainedFileSources":[]}),
            )
            .unwrap();
        assert_eq!(
            queue.messages[0].payload["images"],
            json!([images[1], images[2]])
        );
        assert_eq!(queue.messages[0].payload["files"].as_array().unwrap().len(), 1);
        assert!(!queue.messages[0].payload["prompt"].as_str().unwrap().contains("old.txt"));
        assert_eq!(queue.messages[0].view(false)["text"], "修改");
        assert!(queue.edit("editQueued", &json!({"editId":"edit-images","prompt":"修改","skills":[],"files":[]})).is_err(),
            "终态回执不能忽略附件差异");
    }

    #[test]
    fn editing_queue_validates_combined_retained_and_new_image_size_without_losing_original() {
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(1, 1)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let mut bytes = png.into_inner();
        bytes.resize(4 * 1024 * 1024, 0);
        let image = json!({"name":"image.png","mime":"image/png","size":bytes.len(),
            "dataUrl":format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))});
        let payload = json!({"clientUserMessageId":"image-message","prompt":"原内容","images":[image.clone(),image.clone(),image.clone()]});
        super::super::super::validate_input_images(&payload).unwrap();
        let original = Message {
            native_command_id: None,
            since: 0,
            compact: false,
            id: "image-message".into(),
            payload: payload.clone(),
            created_at: 1,
            device_id: "device".into(),
            key_id: "key".into(),
            state: "queued".into(),
            direct: false,
            steer: false,
            reason: String::new(),
            manual_paused: false,
            native_intent: None,
            native_edit: None,
        };
        let mut queue = RemoteQueue {
            messages: vec![original],
            ..Default::default()
        };
        queue
            .edit(
                "beginQueuedEdit",
                &json!({"messageId":"image-message","editId":"image-edit",
            "originalText":"原内容","clientUserMessageId":"image-message","createdAt":1}),
            )
            .unwrap();
        let failure = queue
            .edit(
                "editQueued",
                &json!({"editId":"image-edit","prompt":"修改",
            "images":[image.clone()]}),
            )
            .unwrap_err();
        assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 413);
        assert_eq!(queue.messages[0].payload, payload);
        assert_eq!(queue.messages[0].state, "editing");
        queue
            .edit(
                "editQueued",
                &json!({"editId":"image-edit","prompt":"移除旧图后保存",
            "retainedImageSources":[],"images":[image]}),
            )
            .unwrap();
        assert_eq!(
            queue.messages[0].payload["images"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn remote_queue_allows_multiple_concurrent_edits_and_preserves_positions_on_commit_or_undo() {
        let make = |id: &str, prompt: &str, created_at: u64| Message {
            native_command_id: None,
            since: 0,
            compact: false,
            id: id.into(),
            payload: json!({"prompt": prompt, "clientUserMessageId": id}),
            created_at,
            device_id: "device".into(),
            key_id: "key".into(),
            state: "queued".into(),
            direct: false,
            steer: false,
            reason: String::new(),
            manual_paused: false,
            native_intent: None,
            native_edit: None,
        };
        let mut queue = RemoteQueue {
            messages: vec![make("m1", "第一条", 1), make("m2", "第二条", 2), make("m3", "第三条", 3)],
            ..Default::default()
        };
        // 连续取回第一条和第二条，不互相阻塞且不影响第三条可执行
        queue
            .edit("beginQueuedEdit", &json!({"messageId":"m1","editId":"e1","originalText":"第一条","clientUserMessageId":"m1","createdAt":1}))
            .unwrap();
        queue
            .edit("beginQueuedEdit", &json!({"messageId":"m2","editId":"e2","originalText":"第二条","clientUserMessageId":"m2","createdAt":2}))
            .unwrap();
        assert_eq!(queue.edits().len(), 2);
        let visible = queue.messages(&[]);
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0]["id"], "m3");
        // 先提交第二条修改，再撤销取回第一条（Ctrl+Z 放回队列原位）
        queue
            .edit("editQueued", &json!({"editId":"e2","prompt":"第二条修改"}))
            .unwrap();
        queue
            .edit("cancelQueuedEdit", &json!({"editId":"e1"}))
            .unwrap();
        assert_eq!(queue.edits().len(), 0);
        let after = queue.messages(&[]);
        let ids: Vec<_> = after.iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect();
        let texts: Vec<_> = after.iter().map(|m| m["text"].as_str().unwrap().to_owned()).collect();
        assert_eq!(ids, vec!["m1", "m2", "m3"]);
        assert_eq!(texts, vec!["第一条", "第二条修改", "第三条"]);

        // 多条并发编辑期间发生暂停，提交一条后再撤销另一条，被撤销项必须保留 paused 不绕过暂停自动发送
        let mut paused_q = RemoteQueue {
            messages: vec![make("a", "A", 1), make("b", "B", 2), make("c", "C", 3)],
            ..Default::default()
        };
        paused_q
            .edit("beginQueuedEdit", &json!({"messageId":"a","editId":"ea","originalText":"A","clientUserMessageId":"a","createdAt":1}))
            .unwrap();
        paused_q
            .edit("beginQueuedEdit", &json!({"messageId":"b","editId":"eb","originalText":"B","clientUserMessageId":"b","createdAt":2}))
            .unwrap();
        paused_q.pause_with_reason("轮次失败暂停");
        paused_q
            .edit("editQueued", &json!({"editId":"eb","prompt":"B-修改"}))
            .unwrap();
        paused_q
            .edit("cancelQueuedEdit", &json!({"editId":"ea"}))
            .unwrap();
        assert_eq!(paused_q.messages[0].state, "paused", "撤销 A 须保留原暂停态");
        assert_eq!(paused_q.messages[1].state, "queued", "提交的 B 应恢复 queued");
        assert_eq!(paused_q.messages[2].state, "paused", "未授权的 C 仍为 paused");

        // dismissQueuedEdit 对服务端已 missing 的 editId 幂等成功
        let dismissed = paused_q
            .edit("dismissQueuedEdit", &json!({"editId":"non-existent","confirmed":true}))
            .unwrap();
        assert_eq!(dismissed["editState"], "missing");
    }

    #[tokio::test]
    async fn steer_queued_timing_counts_selected_claude_message() {
        let (directory, _auth_directory, service, c, auth, _calls, _) = fixture().await;
        service.command("send", &payload(&c, "sibling"), &auth).await.unwrap();
        let file = directory.path().join("timing-attachment.txt");
        std::fs::write(&file, b"fixture").unwrap();
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(1, 1).write_to(&mut png, image::ImageFormat::Png).unwrap();
        let data_url = format!("data:image/png;base64,{}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, png.into_inner()));
        let input = json!({"threadId":c.id,"prompt":"引导🙂A","clientUserMessageId":"selected",
            "images":[{"dataUrl":data_url},{"dataUrl":data_url}],
            "files":[{"kind":"file","name":"fixture","path":file,"size":7}]});
        // 排队只保存输入，计时仍必须取选中的原始载荷，不能使用只带 messageId 的引导请求。
        service.command("send", &input, &auth).await.unwrap();
        let path = directory.path().join("claude-steer-timing.jsonl");
        let _guard = crate::diagnostic_log::test_log_guard(path.clone());
        let timing = crate::send_timing::Collector::new("claude-selected".into(), "steerQueued".into(),
            "test-device".into(), true, &json!({"threadId":c.id,"messageId":"selected"}), Instant::now());
        crate::send_timing::scope(timing.clone(), service.command("steerQueued",
            &json!({"threadId":c.id,"messageId":"selected"}), &auth)).await.unwrap();
        timing.emit();
        let raw = std::fs::read_to_string(path).unwrap();
        let row = raw.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|row| row["event"] == "send_timing.backend" && row["detail"]["requestId"] == "claude-selected").unwrap();
        assert_eq!(row["detail"]["promptChars"], 4);
        assert_eq!(row["detail"]["imageCount"], 2);
        assert_eq!(row["detail"]["fileCount"], 1);
        assert_eq!(row["detail"]["messageId"], "selected");
        assert_eq!(row["detail"]["clientUserMessageId"], "selected");
        assert!(!raw.contains("引导🙂A"));
    }

    #[tokio::test]
    async fn remote_queue_holds_multiple_messages_and_steers_only_selected_message() {
        let (directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        for id in ["B", "C", "D"] {
            let result = service
                .command("send", &payload(&c, id), &auth)
                .await
                .unwrap();
            assert_eq!(result["deliveryState"], "queued");
        }
        assert!(
            calls.lock().await.is_empty(),
            "执行中排队不能触碰原生输入或模型设置"
        );
        let restored = Claude::new(directory.path()).unwrap();
        assert_eq!(
            restored.queue(&c.id).await.unwrap()["queuedMessages"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        let result = service
            .command(
                "steerQueued",
                &json!({"threadId":c.id,"messageId":"C"}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(result["scope"], "single");
        let sent = calls.lock().await.clone();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["subtype"], "shared_send");
        assert_eq!(sent[0]["client_id"], "C");
        assert_eq!(sent[0]["steer"], true);
        assert_eq!(sent[0]["idle_only"], false);
        let current = service.conversation(&c.id).await.unwrap();
        assert_eq!(current.turns[0]["status"], "inProgress");
        assert_ne!(
            current.turns[0]["_stopRequested"], true,
            "原生引导不能被解释为停止旧轮次"
        );
        assert_eq!(
            current
                .remote_queue
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["B", "D"]
        );
        assert_eq!(current.native_id, c.native_id);
        let old_native = service.queue(&c.id).await.unwrap();
        assert_eq!(
            old_native["queuedMessages"][0]["remoteDeliveryState"],
            "accepted"
        );
        assert!(
            service
                .command(
                    "removeQueued",
                    &json!({"threadId":c.id,"messageId":"C"}),
                    &auth
                )
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn deferred_steer_keeps_next_turn_when_the_queue_retries() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        service
            .command("send", &payload(&c, "B"), &auth)
            .await
            .unwrap();
        replies.lock().await.push_back(Reply::Deferred);
        let result = service
            .command(
                "steerQueued",
                &json!({"threadId":c.id,"messageId":"B"}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(result["deliveryState"], "queued");
        let queued = service.conversation(&c.id).await.unwrap();
        assert!(queued.remote_queue.messages[0].steer);

        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns[0]["status"] = json!("completed");
                Ok(())
            })
            .await
            .unwrap();
        replies.lock().await.push_back(Reply::Accepted);
        service.drain_remote_queues().await;
        let sent: Vec<_> = calls
            .lock()
            .await
            .iter()
            .filter(|call| call["subtype"] == "shared_send")
            .cloned()
            .collect();
        assert_eq!(sent.last().unwrap()["steer"], true);
    }

    #[tokio::test]
    async fn main_reply_end_without_duration_drains_only_once_after_idle() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        replies.lock().await.push_back(Reply::SyncIdle);
        for (id, expected) in [("A", "accepted"), ("B", "queued"), ("C", "queued")] {
            let result = service
                .command("send", &payload(&c, id), &auth)
                .await
                .unwrap();
            assert_eq!(result["deliveryState"], expected);
        }
        let mut frame = json!({"native_id":c.native_id,"clients":{"u":"A"},"pending":[],"requests":{},
            "messages":[{"type":"user","uuid":"u","message":{"content":"问题"}},
                {"type":"assistant","uuid":"a","nativeReplyTo":"u","message":{"id":"response",
                    "model":"real","stop_reason":"end_turn","content":[{"type":"text","text":"完成"}]}}]});
        frame["native_status"] = json!({"tempo":"idle","state":"idle"});
        service
            .apply_shared_snapshot(&c.id, "native-history-test", &frame, json!({}), false)
            .await
            .unwrap();
        assert_eq!(
            service
                .conversation(&c.id)
                .await
                .unwrap()
                .remote_queue
                .awaiting_turn
                .as_deref(),
            Some("A")
        );
        for (status, expected) in [
            (json!({"tempo":"active","state":"working"}), vec!["A"]),
            (
                json!({"tempo":"blocked","state":"blocked","needs":"permission prompt"}),
                vec!["A"],
            ),
            (
                json!({"tempo":"idle","state":"idle","needs":"input needed"}),
                vec!["A"],
            ),
            (json!({"tempo":"idle","state":"idle"}), vec!["A", "B"]),
            (json!({"tempo":"idle","state":"idle"}), vec!["A", "B"]),
        ] {
            frame["native_status"] = status;
            service
                .ingest_shared(&c.id, "queue-fixture", &frame)
                .await
                .unwrap();
            service.drain_remote_queues().await;
            let calls = calls.lock().await;
            let sent: Vec<_> = calls
                .iter()
                .filter(|r| r["subtype"] == "shared_send")
                .map(|r| r["client_id"].as_str().unwrap())
                .collect();
            assert_eq!(sent, expected);
        }
        assert_eq!(
            service
                .conversation(&c.id)
                .await
                .unwrap()
                .remote_queue
                .awaiting_turn
                .as_deref(),
            Some("B")
        );
    }

    #[test]
    fn main_reply_end_requires_final_text_matching_the_input_and_all_tool_results() {
        let user = json!({"type":"user","uuid":"u","message":{"content":"问题"}});
        let mut reply = json!({"type":"assistant","nativeReplyTo":"u","message":{"id":"r","model":"real",
            "stop_reason":"end_turn","content":[{"type":"text","text":"完成"}]}});
        let released = |rows: Vec<Value>| {
            let frame = json!({"clients":{"u":"A","u2":"B"},"messages":rows,"requests":{},
                "native_status":{"tempo":"idle","state":"idle"}});
            let (turns, _, completed) = super::super::project_anchored_history(&frame, "test");
            let mut queue = RemoteQueue {
                awaiting_turn: Some("A".into()),
                ..Default::default()
            };
            queue.observe_turns(&turns, &frame["native_status"]);
            queue.observe_final_reply(&completed);
            queue.awaiting_turn.is_none() && !queue.paused
        };
        for (key, value) in [
            ("stop_reason", json!("max_tokens")),
            ("model", json!("<synthetic>")),
            (
                "content",
                json!([{"type":"thinking","thinking":"结束前的思考"}]),
            ),
        ] {
            let mut invalid = reply.clone();
            invalid["message"][key] = value;
            assert!(!released(vec![user.clone(), invalid]));
        }
        let mut other = reply.clone();
        other["nativeReplyTo"] = json!("u2");
        assert!(!released(vec![user.clone(), other.clone()]));
        assert!(!released(vec![
            user.clone(),
            json!({"type":"user","uuid":"u2","message":{"content":"另一条"}}),
            other
        ]));
        let mut failure = reply.clone();
        failure["isApiErrorMessage"] = json!(true);
        assert!(!released(vec![user.clone(), failure]));
        let calls = json!({"type":"assistant","message":{"id":"tools","stop_reason":"tool_use",
            "content":[{"type":"tool_use","id":"t1","name":"Bash"},{"type":"tool_use","id":"t2","name":"Bash"}]}});
        let result = |id: &str| json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":id}]}});
        let mut rows = vec![user.clone(), calls.clone(), result("t1"), reply.clone()];
        assert!(!released(rows.clone()));
        rows.push(result("t2"));
        assert!(!released(rows.clone()), "仅补齐工具结果不能代替最终回复");
        reply["message"]["stop_reason"] = json!("stop_sequence");
        rows.push(reply.clone());
        assert!(released(rows.clone()));
        rows.push(calls);
        assert!(!released(rows), "后续工具不能沿用之前的完成证据");
    }

    #[test]
    fn compact_summary_completion_releases_the_real_awaiting_turn_without_pausing() {
        let frame = json!({"clients":{"native-user":"web-client"},"native_status":{"tempo":"idle"},"messages":[
            {"type":"user","uuid":"native-user","message":{"content":"真实消息"}},
            {"type":"user","uuid":"compact","isCompactSummary":true,"isVisibleInTranscriptOnly":true,
                "message":{"content":"内部摘要"}},
            {"type":"assistant","message":{"id":"reply","content":[{"type":"text","text":"完成回复"}]}},
            {"type":"system","subtype":"turn_duration","timestampMs":100}
        ]});
        let turns = super::super::project_shared_history(&frame, "reconnected");
        let mut queue = RemoteQueue {
            awaiting_turn: Some("web-client".into()),
            awaiting_started: true,
            ..Default::default()
        };
        queue.observe_turns(&turns, &frame["native_status"]);
        assert!(queue.awaiting_turn.is_none());
        assert!(!queue.paused, "真实完成后现有队列可自然续发，不误判为中断");
    }

    #[test]
    fn failed_latest_turn_pauses_queue_even_without_awaiting_turn_and_blocks_auto_send() {
        let mut queue = RemoteQueue::default();
        queue.messages.push(Message {
            id: "queued-1".into(),
            payload: json!({"prompt":"下一条排队消息","clientUserMessageId":"queued-1"}),
            compact: false,
            created_at: 100,
            device_id: "dev".into(),
            key_id: "key".into(),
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
        let failed_turns = vec![json!({
            "id": "turn-err",
            "status": "failed",
            "_nativeDone": true,
            "error": {"source": "claude", "message": "API Error: 429 rate limit", "statusCode": 429},
            "items": [{"id": "u1", "type": "userMessage"}]
        })];
        // 即使 awaiting_turn 为空（例如非本队列启动的轮次），最新轮次报错也必须立即暂停队列。
        queue.observe_turns(&failed_turns, &json!({"tempo": "idle"}));
        assert!(queue.paused, "会话返回错误时队列必须立即暂停");
        assert_eq!(queue.messages[0].state, "paused");
        assert_eq!(queue.paused_error_turn_id.as_deref(), Some("turn-err"));

        // 队列仅有一条正在 editing 的消息时遇到失败轮次：应锚定 paused_error_turn_id，
        // 取消编辑时保持 paused，确认提交时解除暂停且不触发 can_auto_send 死锁。
        let mut editing_queue = RemoteQueue::default();
        let original_msg = Message {
            id: "queued-edit".into(),
            payload: json!({"prompt":"原编辑草稿","clientUserMessageId":"queued-edit"}),
            compact: false,
            created_at: 200,
            device_id: "dev".into(),
            key_id: "key".into(),
            state: "queued".into(),
            direct: false,
            steer: false,
            reason: String::new(),
            manual_paused: false,
            native_intent: None,
            native_edit: None,
            native_command_id: None,
            since: 0,
        };
        editing_queue.messages.push(original_msg.clone());
        editing_queue
            .edit(
                "beginQueuedEdit",
                &json!({
                    "messageId": "queued-edit",
                    "editId": "edit-1",
                    "originalText": "原编辑草稿",
                    "clientUserMessageId": "queued-edit",
                    "createdAt": 200
                }),
            )
            .unwrap();
        editing_queue.observe_turns(&failed_turns, &json!({"tempo": "idle"}));
        assert!(editing_queue.paused);
        assert_eq!(editing_queue.paused_error_turn_id.as_deref(), Some("turn-err"));
        editing_queue
            .edit("cancelQueuedEdit", &json!({"editId": "edit-1"}))
            .unwrap();
        assert_eq!(
            editing_queue.messages[0].state, "paused",
            "编辑期间发生错误暂停后，取消编辑必须恢复为 paused 而非 queued"
        );
    }

    #[test]
    fn remote_queue_has_active_queue_covers_native_sending_and_fifo_pause_boundaries() {
        let make = |id: &str, state: &str, direct: bool| Message {
            id: id.into(),
            payload: json!({"prompt": id, "clientUserMessageId": id}),
            compact: false,
            created_at: 100,
            device_id: "dev".into(),
            key_id: "key".into(),
            state: state.into(),
            direct,
            steer: false,
            reason: String::new(),
            manual_paused: state == "paused",
            native_intent: None,
            native_edit: None,
            native_command_id: None,
            since: 0,
        };
        let mut q = RemoteQueue::default();
        assert!(!q.has_active_queue(&[]));
        // 原生队列有待执行项 -> true
        assert!(q.has_active_queue(&[json!({"id": "native-1"})]));

        // 仅直发或编辑草稿不算活跃队列
        q.messages.push(make("d1", "sending", true));
        q.messages.push(make("e1", "editing", false));
        assert!(!q.has_active_queue(&[]));

        // 队头 queued -> true；整队暂停 -> false；非直发 sending 优先返回 true
        q.messages.push(make("q1", "queued", false));
        assert!(q.has_active_queue(&[]));
        q.paused = true;
        assert!(!q.has_active_queue(&[]));
        q.messages.push(make("s1", "sending", false));
        assert!(q.has_active_queue(&[]));

        // 队头 paused 或 unknown 阻塞后续 queued -> false
        let mut blocked = RemoteQueue::default();
        blocked.messages.push(make("p1", "paused", false));
        blocked.messages.push(make("q2", "queued", false));
        assert!(!blocked.has_active_queue(&[]));
        blocked.messages[0].state = "unknown".into();
        assert!(!blocked.has_active_queue(&[]));
    }

    #[test]
    fn native_empty_end_clears_waiting_but_does_not_auto_send_the_next_message() {
        let mut queue = RemoteQueue {
            awaiting_turn: Some("web-client".into()),
            awaiting_started: false,
            ..Default::default()
        };
        queue.observe_turns(
            &[json!({"id":"web-client","status":"completed",
            "_nativeDone":true,"_nativeEndedWithoutReply":true})],
            &json!({"tempo":"idle"}),
        );
        assert!(queue.awaiting_turn.is_none());
        assert!(queue.paused, "无回复的原生结束不能当作正常回复后自动续发");
    }

    #[test]
    fn later_native_completion_releases_prior_request_without_resuming_paused_queue() {
        let mut turns = vec![
            json!({"id":"older","status":"completed","_nativeDone":true}),
            json!({"id":"web-client","status":"completed"}),
            json!({"id":"native-notice","status":"completed"}),
        ];
        let idle = json!({"tempo":"idle"});
        let mut queue = RemoteQueue {
            awaiting_turn: Some("web-client".into()),
            awaiting_started: true,
            ..Default::default()
        };
        queue.observe_turns(&turns, &idle);
        assert_eq!(
            queue.awaiting_turn.as_deref(),
            Some("web-client"),
            "更早的完成回执不能释放当前请求"
        );
        turns[2]["_nativeDone"] = json!(true);
        queue.observe_turns(&turns, &idle);
        assert!(
            queue.awaiting_turn.is_none(),
            "后续原生提示轮次的真实完成回执也应释放此前受理请求"
        );
        assert!(!queue.paused);

        queue.awaiting_turn = Some("web-client".into());
        queue.paused = true;
        queue.observe_turns(&turns, &idle);
        assert!(queue.awaiting_turn.is_none());
        assert!(queue.paused, "完成确认不能解除用户已暂停的队列");

        queue.awaiting_turn = Some("web-client".into());
        queue.paused = false;
        turns[2].as_object_mut().unwrap().remove("_nativeDone");
        turns[1]["status"] = json!("interrupted");
        queue.observe_turns(&turns, &idle);
        assert!(queue.awaiting_turn.is_none());
        assert!(queue.paused, "没有后续完成回执的原生中断仍须暂停");
    }

    #[tokio::test]
    async fn remote_queue_unknown_survives_restart_and_never_becomes_retryable() {
        let (directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        service
            .command("send", &payload(&c, "B"), &auth)
            .await
            .unwrap();
        replies.lock().await.push_back(Reply::Unknown);
        assert!(
            service
                .command(
                    "steerQueued",
                    &json!({"threadId":c.id,"messageId":"B"}),
                    &auth
                )
                .await
                .is_err()
        );
        let restored = Claude::new(directory.path()).unwrap();
        let message = restored.queue(&c.id).await.unwrap()["queuedMessages"][0].clone();
        assert_eq!(message["submission"]["status"], "outcome-unknown");
        assert_eq!(message["canSendNow"], false);
        assert!(
            service
                .command(
                    "steerQueued",
                    &json!({"threadId":c.id,"messageId":"B"}),
                    &auth
                )
                .await
                .is_err()
        );
        assert_eq!(calls.lock().await.len(), 1);
        service
            .change(|saved| {
                let c = saved.conversations.get_mut(&c.id).unwrap();
                c.native_clients.insert("native-B".into(), "B".into());
                c.remote_queue.reconcile(&c.native_clients, &[]);
                Ok(())
            })
            .await
            .unwrap();
        assert!(
            service
                .conversation(&c.id)
                .await
                .unwrap()
                .remote_queue
                .messages
                .is_empty()
        );
    }

    #[test]
    fn native_interruption_completion_marker_does_not_resume_the_queue() {
        let mut queue = RemoteQueue {
            awaiting_turn: Some("client".into()),
            awaiting_started: true,
            ..Default::default()
        };
        queue.observe_turns(
            &[
                json!({"id":"client","status":"interrupted","_nativeDone":true,
                "nativeInterruption":{"source":"claude"}}),
            ],
            &json!({"tempo":"idle"}),
        );
        assert!(queue.awaiting_turn.is_none());
        assert!(queue.paused, "已结束的中断轮次不能被当成正常完成后自动续发");
    }

    #[tokio::test]
    async fn only_confirmed_running_enqueues_new_messages() {
        for state in [
            "idle",
            "unknown",
            "unknown-stale-history",
            "old-queue",
            "stale-history",
            "blocked",
        ] {
            let (_directory, _auth_directory, service, c, auth, calls, _replies) = fixture().await;
            if state == "old-queue" {
                service
                    .command("send", &payload(&c, "old"), &auth)
                    .await
                    .unwrap();
                assert!(calls.lock().await.is_empty(), "明确执行中应入队");
            }
            service
                .change(|saved| {
                    let current = saved.conversations.get_mut(&c.id).unwrap();
                    current.native_status = match state {
                        "unknown" | "unknown-stale-history" => json!({}),
                        "blocked" => json!({"tempo":"blocked","needs":{"kind":"clarification"}}),
                        _ => json!({"tempo":"idle"}),
                    };
                    if !matches!(state, "stale-history" | "unknown-stale-history") {
                        current.turns.last_mut().unwrap()["status"] = json!("completed");
                    }
                    if state == "old-queue" {
                        current.queued_messages.push(json!({"id":"native-old"}));
                        current.remote_queue.awaiting_turn = Some("old".into());
                    }
                    Ok(())
                })
                .await
                .unwrap();
            let result = service
                .command("send", &payload(&c, "new"), &auth)
                .await
                .unwrap();
            assert_eq!(result["deliveryState"], "accepted", "{state}: {result}");
            assert_eq!(calls.lock().await.len(), 1, "{state} 应直接投递一次");
            let current = service.conversation(&c.id).await.unwrap();
            assert!(current.remote_queue.accepted.contains_key("new"));
            assert_eq!(
                current.remote_queue.messages.len(),
                usize::from(state == "old-queue")
            );
            if state == "old-queue" {
                assert_eq!(current.remote_queue.messages[0].id, "old");
            }
        }
    }

    #[tokio::test]
    async fn new_send_refreshes_activity_before_admission_and_query_failure_stays_unsent() {
        for (reply, cached_active, expected) in [
            (Reply::SyncIdle, true, "accepted"),
            (Reply::SyncActive, false, "queued"),
            (Reply::SyncRejected, true, "failed"),
        ] {
            let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
            service
                .change(|saved| {
                    let c = saved.conversations.get_mut(&c.id).unwrap();
                    c.native_status = json!({"tempo":if cached_active {"active"} else {"idle"}});
                    c.turns.last_mut().unwrap()["status"] = json!(if cached_active {
                        "inProgress"
                    } else {
                        "completed"
                    });
                    Ok(())
                })
                .await
                .unwrap();
            replies.lock().await.push_back(reply);
            let input = payload(&c, "fresh-status");
            let result = service.command("send", &input, &auth).await;
            if expected == "failed" {
                let failure = result.unwrap_err();
                assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
                assert_eq!(
                    failure.to_string(),
                    "暂时无法核对 Claude 当前执行状态，本次消息尚未投递（状态查询失败）"
                );
                assert!(
                    service.queue(&c.id).await.unwrap()["queuedMessages"]
                        .as_array()
                        .unwrap()
                        .is_empty()
                );
            } else {
                assert_eq!(result.unwrap()["deliveryState"], expected);
            }
            assert_eq!(
                calls.lock().await.len(),
                usize::from(expected == "accepted")
            );
        }
    }

    #[tokio::test]
    async fn idle_unknown_receipt_does_not_admit_another_waiting_message() {
        let (_directory, _auth_directory, service, c, auth, calls, _replies) = fixture().await;
        service
            .command("send", &payload(&c, "old"), &auth)
            .await
            .unwrap();
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.remote_queue.messages[0].state = "unknown".into();
                Ok(())
            })
            .await
            .unwrap();
        assert!(
            service
                .command("send", &payload(&c, "new"), &auth)
                .await
                .is_err()
        );
        let current = service.conversation(&c.id).await.unwrap();
        assert_eq!(current.remote_queue.messages.len(), 1);
        assert_eq!(current.remote_queue.messages[0].id, "old");
        assert_eq!(current.remote_queue.messages[0].state, "unknown");
        assert!(
            calls.lock().await.is_empty(),
            "未知回执不能触发重发或另建等待项"
        );
    }

    #[tokio::test]
    async fn new_direct_send_rejection_drops_queue_entry_but_preserves_deferred_and_unknown() {
        for reply in [Reply::ControlRejected, Reply::Deferred, Reply::Unknown] {
            let (directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
            service
                .change(|saved| {
                    let c = saved.conversations.get_mut(&c.id).unwrap();
                    c.native_status = json!({"tempo":"idle"});
                    c.turns.last_mut().unwrap()["status"] = json!("completed");
                    Ok(())
                })
                .await
                .unwrap();
            let mut input = payload(&c, "first-direct");
            let mut png = std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(1, 1)
                .write_to(&mut png, image::ImageFormat::Png)
                .unwrap();
            input["images"] = json!([{"name":"fixture.png","mime":"image/png","size":png.get_ref().len(),
                "dataUrl":format!("data:image/png;base64,{}",base64::engine::general_purpose::STANDARD.encode(png.get_ref()))}]);
            let original = input.clone();
            replies.lock().await.push_back(reply);
            let result = service.command("send", &input, &auth).await;
            assert_eq!(input, original, "失败不能改写原文字或图片");
            assert_eq!(calls.lock().await.len(), 1, "每次提交只投递一次");
            let restored = Claude::new(directory.path()).unwrap();
            let queue = restored.queue(&c.id).await.unwrap();
            let state = restored.queue_send_state(&input).await.unwrap();
            if matches!(reply, Reply::ControlRejected) {
                let failure = result.unwrap_err();
                assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
                assert!(queue["queuedMessages"].as_array().unwrap().is_empty());
                let restored = restored.conversation(&c.id).await.unwrap();
                assert!(restored.remote_queue.awaiting_turn.is_none());
                assert!(restored.remote_queue.accepted.is_empty());
                assert_eq!(state["confirmed"], false, "明确拒绝不能被回读误认为已排队");
                service.drain_remote_queues().await;
                assert_eq!(calls.lock().await.len(), 1, "明确拒绝不能随后自动投递");
            } else if matches!(reply, Reply::Deferred) {
                assert_eq!(result.unwrap()["deliveryState"], "queued");
                assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
                assert_eq!(state["confirmed"], true, "原生忙碌时仍支持正常排队");
            } else {
                assert!(
                    result
                        .unwrap_err()
                        .downcast_ref::<ApiError>()
                        .unwrap()
                        .outcome_unknown
                );
                assert!(
                    queue["queuedMessages"].as_array().unwrap().is_empty(),
                    "直接发送的未知意图不能显示为待发送队列"
                );
                let current = restored.conversation(&c.id).await.unwrap();
                assert_eq!(current.remote_queue.messages[0].state, "unknown");
                assert!(current.remote_queue.messages[0].direct);
                assert_eq!(
                    state["confirmed"], false,
                    "送达未知不能误报已排队或允许重发"
                );
                let repeated = service.command("send", &input, &auth).await.unwrap_err();
                assert!(
                    repeated.downcast_ref::<ApiError>().unwrap().outcome_unknown,
                    "相同未知消息身份仍保留待核对，不能改报入队成功"
                );
                assert_eq!(calls.lock().await.len(), 1);
            }
        }
    }

    #[tokio::test]
    async fn remote_queue_known_rejection_can_retry_but_native_busy_stays_queued() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        service
            .command("send", &payload(&c, "B"), &auth)
            .await
            .unwrap();
        replies.lock().await.push_back(Reply::Deferred);
        let process = service.processes.lock().await[&c.id].clone();
        let result = service
            .dispatch_remote(&c.id, "B", &process, false, &auth, false)
            .await
            .unwrap();
        assert_eq!(result["deliveryState"], "queued");
        assert_eq!(
            service
                .conversation(&c.id)
                .await
                .unwrap()
                .remote_queue
                .messages[0]
                .state,
            "queued"
        );
        replies.lock().await.push_back(Reply::Rejected);
        assert!(
            service
                .dispatch_remote(&c.id, "B", &process, true, &auth, false)
                .await
                .is_err()
        );
        assert_eq!(
            service
                .conversation(&c.id)
                .await
                .unwrap()
                .remote_queue
                .messages[0]
                .state,
            "paused"
        );
        service
            .dispatch_remote(&c.id, "B", &process, true, &auth, false)
            .await
            .unwrap();
        assert_eq!(calls.lock().await.len(), 3);
    }

    #[tokio::test]
    async fn version_recovery_draft_pauses_queue_and_blocks_auto_retry() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns.last_mut().unwrap()["status"] = json!("completed");
                Ok(())
            })
            .await
            .unwrap();
        replies.lock().await.push_back(Reply::DeferredNativeDraft);
        let result = service
            .command("send", &payload(&c, "draft-blocked"), &auth)
            .await
            .unwrap();
        assert_eq!(result["deliveryState"], "queued");
        let current = service.conversation(&c.id).await.unwrap();
        assert!(current.remote_queue.paused);
        assert_eq!(current.remote_queue.messages[0].state, "paused");
        assert_eq!(
            current.remote_queue.messages[0].reason,
            "Claude 终端有未发送草稿，请先处理后重试"
        );
        assert!(current.remote_queue.awaiting_turn.is_none());

        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.remote_queue.paused = false;
                current.remote_queue.messages[0].state = "queued".into();
                current.remote_queue.messages[0].reason.clear();
                current.native_control = json!({
                    "versionRecovery":{"state":"pending","reason":"native_draft"}
                });
                Ok(())
            })
            .await
            .unwrap();
        let mut restored = service.conversation(&c.id).await.unwrap();
        restored
            .remote_queue
            .pause_for_version_recovery("native_draft");
        assert_eq!(restored.remote_queue.messages[0].state, "paused");
        assert!(restored.remote_queue.paused);
        service.drain_remote_queues().await;
        assert_eq!(
            calls.lock().await.len(),
            1,
            "旧持久化状态也不能在原生草稿存在时循环重试"
        );
    }

    #[tokio::test]
    async fn remote_queue_auto_sends_one_in_order_and_respects_stop_and_revocation() {
        let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        for id in ["B", "C", "D"] {
            service
                .command("send", &payload(&c, id), &auth)
                .await
                .unwrap();
        }
        let idle = |saved: &mut Saved| {
            let c = saved.conversations.get_mut(&c.id).unwrap();
            c.native_status = json!({"tempo":"idle"});
            c.queued_messages.clear();
            c.turns.last_mut().unwrap()["status"] = json!("completed");
            Ok(())
        };
        service.change(idle).await.unwrap();
        service.drain_remote_queues().await;
        service.drain_remote_queues().await;
        assert_eq!(calls.lock().await.len(), 1);
        assert_eq!(calls.lock().await[0]["client_id"], "B");
        assert_eq!(calls.lock().await[0]["idle_only"], true);
        service.change(idle).await.unwrap();
        service.drain_remote_queues().await;
        assert_eq!(
            calls.lock().await.len(),
            1,
            "接收后短暂 idle 还不是本轮完成，不能提前续发"
        );
        service
            .change(|saved| {
                let c = saved.conversations.get_mut(&c.id).unwrap();
                c.turns
                    .push(json!({"id":"B","status":"completed","_nativeDone":true,"items":[]}));
                c.remote_queue.observe_turns(&c.turns, &c.native_status);
                Ok(())
            })
            .await
            .unwrap();
        service.drain_remote_queues().await;
        assert_eq!(calls.lock().await[1]["client_id"], "C");
        service
            .command("stop", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        service.change(idle).await.unwrap();
        service.drain_remote_queues().await;
        assert_eq!(
            calls.lock().await.len(),
            3,
            "停止后只增加停止请求，剩余队列保持暂停"
        );
        assert_eq!(calls.lock().await[2]["subtype"], "interrupt");
        service
            .change(|saved| {
                let c = saved.conversations.get_mut(&c.id).unwrap();
                c.remote_queue.paused = false;
                c.remote_queue.awaiting_turn = None;
                Ok(())
            })
            .await
            .unwrap();
        auth.controller
            .auth
            .lock()
            .await
            .devices
            .retain(|d| d.id != auth.device.id);
        service.drain_remote_queues().await;
        assert_eq!(calls.lock().await.len(), 3, "撤销授权后不能自动续发");
        assert_eq!(
            service
                .conversation(&c.id)
                .await
                .unwrap()
                .remote_queue
                .messages
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn desktop_queue_auto_sends_without_remote_access_and_stops_with_desktop() {
        let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        let auth = crate::tests::desktop_authorization(auth).await;
        for id in ["B", "C"] {
            service
                .command("send", &payload(&c, id), &auth)
                .await
                .unwrap();
        }
        let idle = |saved: &mut Saved| {
            let current = saved.conversations.get_mut(&c.id).unwrap();
            current.native_status = json!({"tempo":"idle"});
            current.queued_messages.clear();
            current.turns.last_mut().unwrap()["status"] = json!("completed");
            Ok(())
        };
        service.change(idle).await.unwrap();
        service.drain_remote_queues().await;
        assert_eq!(calls.lock().await.len(), 1);
        assert_eq!(calls.lock().await[0]["client_id"], "B");
        service.change(idle).await.unwrap();
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current
                    .turns
                    .push(json!({"id":"B","status":"completed","_nativeDone":true,"items":[]}));
                current
                    .remote_queue
                    .observe_turns(&current.turns, &current.native_status);
                Ok(())
            })
            .await
            .unwrap();
        auth.controller
            .desktop_running
            .store(false, Ordering::Release);
        service.drain_remote_queues().await;
        assert_eq!(calls.lock().await.len(), 1, "本机入口停止后不能继续派发");
    }

    #[tokio::test]
    async fn remote_queue_edit_draft_does_not_block_and_resend_preserves_position() {
        for resend in [false, true] {
            let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
            for id in ["B", "C", "D"] {
                service
                    .command("send", &payload(&c, id), &auth)
                    .await
                    .unwrap();
            }
            let original = service
                .conversation(&c.id)
                .await
                .unwrap()
                .remote_queue
                .messages[0]
                .clone();
            service
                .command(
                    "beginQueuedEdit",
                    &json!({"threadId":c.id,"messageId":"B","editId":"draft-B",
                        "originalText":"正文-B","clientUserMessageId":"B","createdAt":original.created_at}),
                    &auth,
                )
                .await
                .unwrap();
            let finish_current = |saved: &mut Saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.queued_messages.clear();
                if let Some(client) = current.remote_queue.awaiting_turn.clone() {
                    current.turns.push(
                        json!({"id":client,"status":"completed","_nativeDone":true,"items":[]}),
                    );
                } else {
                    current.turns.last_mut().unwrap()["status"] = json!("completed");
                }
                current
                    .remote_queue
                    .observe_turns(&current.turns, &current.native_status);
                Ok(())
            };
            service.change(finish_current).await.unwrap();
            for state in ["paused", "unknown", "sending"] {
                service
                    .change(|saved| {
                        saved
                            .conversations
                            .get_mut(&c.id)
                            .unwrap()
                            .remote_queue
                            .messages[1]
                            .state = state.into();
                        Ok(())
                    })
                    .await
                    .unwrap();
                service.drain_remote_queues().await;
                assert!(
                    calls.lock().await.is_empty(),
                    "跳过编辑草稿不能跳过暂停、发送中或未知结果"
                );
            }
            service
                .change(|saved| {
                    saved
                        .conversations
                        .get_mut(&c.id)
                        .unwrap()
                        .remote_queue
                        .messages[1]
                        .state = "queued".into();
                    Ok(())
                })
                .await
                .unwrap();
            service.drain_remote_queues().await;
            assert_eq!(calls.lock().await[0]["client_id"], "C");
            assert_eq!(
                service
                    .conversation(&c.id)
                    .await
                    .unwrap()
                    .remote_queue
                    .edits["draft-B"]
                    .state,
                "editing",
                "原消息仍是未发送草稿"
            );
            if resend {
                service
                    .command(
                        "editQueued",
                        &json!({"threadId":c.id,"editId":"draft-B","prompt":"编辑后-B"}),
                        &auth,
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    service
                        .conversation(&c.id)
                        .await
                        .unwrap()
                        .remote_queue
                        .messages
                        .iter()
                        .map(|message| message.id.as_str())
                        .collect::<Vec<_>>(),
                    ["B", "D"]
                );
                service.change(finish_current).await.unwrap();
                service.drain_remote_queues().await;
            }
            service.change(finish_current).await.unwrap();
            service.drain_remote_queues().await;
            assert_eq!(
                calls
                    .lock()
                    .await
                    .iter()
                    .map(|request| request["client_id"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                if resend {
                    vec!["C", "B", "D"]
                } else {
                    vec!["C", "D"]
                }
            );
        }
    }

    #[tokio::test]
    async fn remote_queue_edit_reorder_delete_and_recovery_preserve_position_and_images() {
        let (directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(1, 1)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let image = json!({"name":"test.png","mime":"image/png","size":png.get_ref().len(),
            "dataUrl":format!("data:image/png;base64,{}",base64::engine::general_purpose::STANDARD.encode(png.get_ref()))});
        let source = image_source(&image);
        for id in ["B", "C", "D"] {
            let mut input = payload(&c, id);
            if id == "B" {
                input["images"] = json!([image]);
            }
            service.command("send", &input, &auth).await.unwrap();
        }
        service
            .command(
                "reorderQueued",
                &json!({"threadId":c.id,
            "expectedMessageIds":["B","C","D"],"messageIds":["D","B","C"]}),
                &auth,
            )
            .await
            .unwrap();
        assert!(
            service
                .command(
                    "reorderQueued",
                    &json!({"threadId":c.id,
            "expectedMessageIds":["B","C","D"],"messageIds":["C","B","D"]}),
                    &auth
                )
                .await
                .is_err()
        );
        let message = service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .messages[1]
            .clone();
        let begin = json!({"threadId":c.id,"messageId":"B","editId":"edit-B","originalText":"正文-B",
            "clientUserMessageId":"B","createdAt":message.created_at,"expectedImageSources":[source]});
        service
            .command("beginQueuedEdit", &begin, &auth)
            .await
            .unwrap();
        let restored = Claude::new(directory.path()).unwrap();
        assert_eq!(
            restored
                .queue_edit_state(&json!({"threadId":c.id,"editId":"edit-B"}))
                .await
                .unwrap()["canResume"],
            true
        );
        let edit = json!({"threadId":c.id,"editId":"edit-B","prompt":"编辑后-B","retainedImageSources":[source]});
        assert_eq!(
            service.command("editQueued", &edit, &auth).await.unwrap()["editState"],
            "committed"
        );
        assert_eq!(
            service.command("editQueued", &edit, &auth).await.unwrap()["editState"],
            "committed"
        );
        assert!(
            service
                .command(
                    "editQueued",
                    &json!({"threadId":c.id,"editId":"edit-B","prompt":"冲突"}),
                    &auth
                )
                .await
                .is_err()
        );
        service
            .command(
                "removeQueued",
                &json!({"threadId":c.id,"messageId":"C"}),
                &auth,
            )
            .await
            .unwrap();
        let current = service.conversation(&c.id).await.unwrap();
        assert_eq!(
            current
                .remote_queue
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["D", "B"]
        );
        assert_eq!(
            current.remote_queue.messages[1].payload["prompt"],
            "编辑后-B"
        );
        assert_eq!(
            current.remote_queue.messages[1].payload["images"],
            json!([image])
        );
        let mut second_begin = begin.clone();
        second_begin["editId"] = json!("edit-B2");
        second_begin["originalText"] = json!("编辑后-B");
        service
            .command("beginQueuedEdit", &second_begin, &auth)
            .await
            .unwrap();
        service
            .command(
                "cancelQueuedEdit",
                &json!({"threadId":c.id,"editId":"edit-B2"}),
                &auth,
            )
            .await
            .unwrap();
        let restored = service.conversation(&c.id).await.unwrap();
        assert_eq!(
            restored.remote_queue.messages[1].payload,
            current.remote_queue.messages[1].payload
        );
        assert_eq!(
            service
                .queue_send_state(&json!({"threadId":c.id,"clientUserMessageId":"B"}))
                .await
                .unwrap()["deliveryState"],
            "queued"
        );
        assert!(calls.lock().await.is_empty());
    }

    #[test]
    fn unconfirmed_intent_is_not_native_acceptance_and_dispatching_restarts_as_unknown() {
        let message = Message {
            native_command_id: None,
            since: 0,
            compact: false,
            id: "C".into(),
            payload: json!({"clientUserMessageId":"C","prompt":"C"}),
            created_at: 1,
            device_id: "device".into(),
            key_id: "key".into(),
            state: "sending".into(),
            direct: false,
            steer: false,
            reason: String::new(),
            manual_paused: false,
            native_intent: Some(json!({"clientUserMessageId":"C","deliveryConfirmed":false})),
            native_edit: None,
        };
        let mut queue = RemoteQueue {
            messages: vec![message],
            ..Default::default()
        };
        queue.recover();
        queue.reconcile(
            &BTreeMap::new(),
            &[json!({"clientUserMessageId":"C","deliveryConfirmed":false})],
        );
        assert_eq!(queue.messages[0].state, "unknown");
        assert_eq!(queue.messages(&[])[0]["canSendNow"], false);
        queue.reconcile(
            &BTreeMap::new(),
            &[json!({"clientUserMessageId":"C","deliveryConfirmed":true})],
        );
        assert!(queue.messages.is_empty());
        assert!(queue.accepted.contains_key("C"));
    }

    #[tokio::test]
    async fn pausing_an_idle_remote_queue_does_not_interrupt_a_completed_reply_or_touch_cli() {
        let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        service
            .command("send", &payload(&c, "B"), &auth)
            .await
            .unwrap();
        service
            .change(|saved| {
                let c = saved.conversations.get_mut(&c.id).unwrap();
                c.native_status = json!({"tempo":"idle"});
                c.turns[0]["status"] = json!("completed");
                Ok(())
            })
            .await
            .unwrap();
        let result = service
            .command("stop", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        assert_eq!(result["queuePaused"], true);
        let c = service.conversation(&c.id).await.unwrap();
        assert_eq!(c.turns[0]["status"], "completed");
        assert_ne!(c.turns[0]["_stopRequested"], true);
        assert!(calls.lock().await.is_empty());
    }

    fn tracked(id: &str, state: &str, since: u64, compact: bool) -> Message {
        Message {
            native_command_id: None,
            compact,
            id: id.into(),
            payload: json!({"clientUserMessageId":id,"prompt":id}),
            created_at: since,
            device_id: "device".into(),
            key_id: "key".into(),
            state: state.into(),
            direct: true,
            steer: false,
            reason: String::new(),
            manual_paused: false,
            native_intent: None,
            native_edit: None,
            since,
        }
    }

    #[test]
    fn receipt_recovery_preserves_unknown_messages_regardless_of_age() {
        let mut queue = RemoteQueue {
            messages: vec![
                tracked("old-unknown", "unknown", 1, false),
                tracked("old-sending", "sending", 1, false),
                tracked("old-queued", "queued", 1, false),
                tracked("old-compact", "unknown", 1, true),
            ],
            awaiting_turn: Some("old-sending".into()),
            awaiting_started: true,
            ..Default::default()
        };
        queue.recover();
        let restored: RemoteQueue = serde_json::from_value(serde_json::to_value(&queue).unwrap()).unwrap();
        assert_eq!(restored.messages.len(), 4);
        assert_eq!(restored.messages[0].state, "unknown");
        assert_eq!(restored.messages[1].state, "unknown");
        assert_eq!(restored.messages[2].state, "queued");
        assert_eq!(restored.messages[3].state, "unknown");
        assert!(restored.abandoned.is_empty());
        assert_eq!(restored.awaiting_turn.as_deref(), Some("old-sending"));
    }

    #[tokio::test]
    async fn receipt_from_legacy_timeout_is_not_proof_of_non_delivery() {
        let (_directory, _auth_directory, service, c, _auth, _calls, _replies) = fixture().await;
        service.change(|saved| {
            saved.conversations.get_mut(&c.id).unwrap().remote_queue.abandoned.insert("old".into(), 1);
            Ok(())
        }).await.unwrap();
        let state = service.queue_send_state(&json!({"threadId":c.id,"clientUserMessageId":"old"})).await.unwrap();
        assert_eq!(state["deliveryState"], "unknown");
        assert_eq!(state["confirmed"], false);
    }

    #[tokio::test]
    async fn an_idle_unknown_message_keeps_its_receipt_and_does_not_allow_resend() {
        let (_directory, _auth_directory, service, c, auth, calls, _replies) = fixture().await;
        service
            .command("send", &payload(&c, "old"), &auth)
            .await
            .unwrap();
        // 原生已经空闲且长期没有接收记录，仍不足以证明此消息未送达。
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns[0]["status"] = json!("completed");
                let message = &mut current.remote_queue.messages[0];
                message.state = "unknown".into();
                message.since = now_ms() - 1_000;
                Ok(())
            })
            .await
            .unwrap();
        let state = service
            .queue_send_state(&json!({"threadId":c.id,"clientUserMessageId":"old"}))
            .await
            .unwrap();
        assert_eq!(state["deliveryState"], "unknown");
        assert!(
            service
                .command("send", &payload(&c, "blocked"), &auth)
                .await
                .is_err(),
            "不能越过未知消息"
        );

        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                // 年龄取 since 与创建时间中较晚者，两者都要调早。
                let message = &mut current.remote_queue.messages[0];
                message.since = now_ms() - 600_000;
                message.created_at = message.since;
                Ok(())
            })
            .await
            .unwrap();
        let state = service
            .queue_send_state(&json!({"threadId":c.id,"clientUserMessageId":"old"}))
            .await
            .unwrap();
        assert_eq!(state["deliveryState"], "unknown");
        assert_eq!(state["confirmed"], false);
        let current = service.conversation(&c.id).await.unwrap();
        assert_eq!(current.remote_queue.messages.len(), 1);
        assert!(current.remote_queue.abandoned.is_empty());
        assert!(
            calls.lock().await.is_empty(),
            "读取不能重发旧消息"
        );

        assert!(service
            .command("send", &payload(&c, "new"), &auth)
            .await
            .is_err());
        assert!(calls.lock().await.is_empty());
    }

    /// 迟到的原生记录只确认原消息；等待期间不曾把消息宣告为失败。
    #[tokio::test]
    async fn a_late_native_receipt_resolves_the_original_unknown_message() {
        let (_directory, _auth_directory, service, c, auth, _calls, _replies) = fixture().await;
        service
            .command("send", &payload(&c, "late"), &auth)
            .await
            .unwrap();
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current.native_status = json!({"tempo":"idle"});
                current.turns[0]["status"] = json!("completed");
                let message = &mut current.remote_queue.messages[0];
                message.state = "unknown".into();
                message.since = now_ms() - 600_000;
                message.created_at = message.since;
                Ok(())
            })
            .await
            .unwrap();
        let closed = service
            .queue_send_state(&json!({"threadId":c.id,"clientUserMessageId":"late"}))
            .await
            .unwrap();
        assert_eq!(closed["deliveryState"], "unknown");
        service
            .change(|saved| {
                let current = saved.conversations.get_mut(&c.id).unwrap();
                current
                    .native_clients
                    .insert("native-late".into(), "late".into());
                Ok(())
            })
            .await
            .unwrap();
        let state = service
            .queue_send_state(&json!({"threadId":c.id,"clientUserMessageId":"late"}))
            .await
            .unwrap();
        assert_eq!(state["deliveryState"], "accepted");
        assert_eq!(state["confirmed"], true);
    }

    /// 停止的结果必须明确：CLI 不响应时对端会强制结束进程，页面要能区分“已停止”和“已强制停止”。
    #[tokio::test]
    async fn a_forced_stop_is_reported_while_a_normal_stop_is_not() {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        replies.lock().await.push_back(Reply::Forced);
        let forced = service
            .command("stop", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        assert_eq!(forced["forced"], true);
        assert_eq!(calls.lock().await[0]["subtype"], "interrupt");
        let normal = service
            .command("stop", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        assert_eq!(normal["forced"], false);
        assert_eq!(normal["ok"], true);
    }

    #[test]
    fn claude_single_message_pause_and_resume_keeps_siblings_normal_and_respects_fifo() {
        let make = |id: &str, prompt: &str, created_at: u64, compact: bool, direct: bool| Message {
            native_command_id: None,
            since: 0,
            compact,
            id: id.into(),
            payload: json!({"prompt": prompt, "clientUserMessageId": id}),
            created_at,
            device_id: "device".into(),
            key_id: "key".into(),
            state: "queued".into(),
            direct,
            steer: false,
            reason: String::new(),
            manual_paused: false,
            native_intent: None,
            native_edit: None,
        };
        let mut queue = RemoteQueue {
            messages: vec![
                make("m1", "第一条", 1, false, false),
                make("m2", "第二条", 2, false, false),
                make("c1", "压缩上下文", 3, true, false),
                make("d1", "直接发送占位", 4, false, true),
            ],
            ..Default::default()
        };

        // 1) 仅暂停第 2 条：第 1 条不受影响，整队级 paused 仍为 false，且响应返回 messageId。
        let (pause_res, changed) = queue
            .edit_with_auth("pauseQueued", &json!({"messageId": "m2"}), None)
            .unwrap();
        assert!(changed);
        assert_eq!(pause_res["messageId"], "m2");
        assert!(!queue.paused, "单条暂停不得置位整队 paused");
        let views = queue.messages(&[]);
        assert_eq!(views[0]["paused"], false);
        assert_eq!(views[0]["manualPaused"], false);
        assert!(views[0]["pausedReason"].is_null());
        assert_eq!(views[1]["paused"], true);
        assert_eq!(views[1]["manualPaused"], true);
        assert_eq!(views[1]["pausedReason"], "已暂停自动发送，点击重试恢复");

        // 重复 pauseQueued 幂等返回 changed == false，带 messageId。
        let (dup_pause, dup_changed) = queue
            .edit_with_auth("pauseQueued", &json!({"messageId": "m2"}), None)
            .unwrap();
        assert!(!dup_changed);
        assert_eq!(dup_pause["messageId"], "m2");

        // 2) 排队压缩项同样支持单条暂停与恢复；direct 占位项不得被命中。
        let (_, compact_paused) = queue
            .edit_with_auth("pauseQueued", &json!({"messageId": "c1"}), None)
            .unwrap();
        assert!(compact_paused);
        assert!(queue.messages[2].manual_paused);
        let (compact_resumed, changed_c) = queue
            .edit_with_auth("resumeQueued", &json!({"messageId": "c1"}), None)
            .unwrap();
        assert!(changed_c);
        assert_eq!(compact_resumed["messageId"], "c1");
        assert_eq!(queue.messages[2].state, "queued");
        assert!(!queue.messages[2].manual_paused);
        assert!(queue.edit_with_auth("pauseQueued", &json!({"messageId": "d1"}), None).is_err());

        // 3) 恢复单条手动暂停项仅恢复本条，绝不清除整队 paused 或冻结其他项；对已 queued 项重复恢复幂等。
        let (_, m1_paused) = queue
            .edit_with_auth("pauseQueued", &json!({"messageId": "m1"}), None)
            .unwrap();
        assert!(m1_paused);
        queue.paused = true;
        let (resume_res, resumed_changed) = queue
            .edit_with_auth("resumeQueued", &json!({"messageId": "m1"}), None)
            .unwrap();
        assert!(resumed_changed);
        assert_eq!(resume_res["messageId"], "m1");
        assert!(queue.paused, "单条 resumeQueued 绝不得越权清除整队系统 paused");
        assert_eq!(queue.messages[0].state, "queued");
        assert!(!queue.messages[0].manual_paused);
        assert_eq!(queue.messages[1].state, "paused");
        assert!(queue.messages[1].manual_paused);
        let (_, dup_resume_changed) = queue
            .edit_with_auth("resumeQueued", &json!({"messageId": "m1"}), None)
            .unwrap();
        assert!(!dup_resume_changed);

        // 4) 发生系统整队暂停时，原手动暂停项 m2 同步升级为系统暂停并覆写原因，之后直接调用 resumeQueued 返回 409。
        queue.pause_with_reason("上一轮执行中断，队列已暂停");
        assert!(!queue.messages[1].manual_paused);
        assert_eq!(queue.messages[1].reason, "上一轮执行中断，队列已暂停");
        let sys_err = queue
            .edit_with_auth("resumeQueued", &json!({"messageId": "m2"}), None)
            .unwrap_err();
        assert_eq!(
            sys_err.downcast_ref::<ApiError>().map(|e| e.code),
            Some(409)
        );
        // removeQueued 响应同样返回 messageId，保障回执校验不死锁。
        let (remove_res, removed) = queue
            .edit_with_auth("removeQueued", &json!({"messageId": "m2"}), None)
            .unwrap();
        assert!(removed);
        assert_eq!(remove_res["messageId"], "m2");

        // 5) 手动暂停项进入编辑后若触发 pause_for_version_recovery，编辑原件也必须同步升级为系统暂停，
        // 撤销编辑后不得残留 manual_paused 掩盖版本恢复原因。
        let mut vq = RemoteQueue {
            messages: vec![make("v1", "待编辑", 10, false, false)],
            ..Default::default()
        };
        vq.edit_with_auth("pauseQueued", &json!({"messageId": "v1"}), None).unwrap();
        vq.edit_with_auth(
            "beginQueuedEdit",
            &json!({"messageId":"v1","editId":"ev1","originalText":"待编辑","clientUserMessageId":"v1","createdAt":10}),
            None,
        )
        .unwrap();
        vq.pause_for_version_recovery("native_draft");
        assert!(vq.paused);
        assert!(!vq.edits["ev1"].original.manual_paused);
        assert_eq!(vq.edits["ev1"].original.reason, "Claude 终端有未发送草稿，请先处理后重试");
        vq.edit_with_auth("cancelQueuedEdit", &json!({"editId": "ev1"}), None).unwrap();
        assert_eq!(vq.messages[0].state, "paused");
        assert!(!vq.messages[0].manual_paused);
        assert_eq!(vq.messages[0].reason, "Claude 终端有未发送草稿，请先处理后重试");

        // 6) 整队 self.paused == true 下：view 显式 paused:true、pauseQueued 不降级为 manual_paused、
        // freeze_other_queued_if_paused 与 recover() 同步归一化剩余 queued 与 manual_paused 为系统暂停。
        let mut pq = RemoteQueue {
            paused: true,
            messages: vec![
                make("p1", "整队暂停下的新消息", 20, false, false),
                {
                    let mut m = make("p2", "手动暂停遗留", 21, false, false);
                    m.state = "paused".into();
                    m.manual_paused = true;
                    m.reason = "已暂停自动发送，点击重试恢复".into();
                    m
                },
            ],
            ..Default::default()
        };
        assert_eq!(pq.messages(&[])[0]["paused"], true);
        let (_, downgraded) = pq.edit_with_auth("pauseQueued", &json!({"messageId": "p1"}), None).unwrap();
        assert!(!downgraded, "整队系统暂停期不得把 queued 项降级为 manual_paused");
        assert!(!pq.messages[0].manual_paused);
        pq.freeze_other_queued_if_paused("other");
        assert!(!pq.messages[1].manual_paused);
        assert_eq!(pq.messages[1].reason, "原队列已暂停，请手动重试");

        let mut rq = RemoteQueue {
            paused: true,
            messages: vec![make("r1", "重启前整队暂停项", 30, false, false)],
            ..Default::default()
        };
        rq.recover();
        assert_eq!(rq.messages[0].state, "paused");
        assert!(!rq.messages[0].manual_paused);
        assert_eq!(rq.messages[0].reason, "服务曾重启，队列已暂停，请核对后手动重试");
    }

    #[tokio::test]
    async fn send_mode_steer_dispatches_directly_skips_model_change_and_falls_back_when_compacting() {
        let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        // 1) 先放入一条普通排队消息并设原队列处于 paused + awaiting_turn，核对直发引导绝不篡改原队列状态
        let queued = service.command("send", &payload(&c, "Q1"), &auth).await.unwrap();
        assert_eq!(queued["deliveryState"], "queued");
        {
            let mut saved = service.saved.lock().await;
            let conv = saved.conversations.get_mut(&c.id).unwrap();
            conv.remote_queue.paused = true;
            conv.remote_queue.awaiting_turn = Some("prev-turn-anchor".into());
        }

        // 2) 执行中带 sendMode: "steer" 与不同思考深度：直接发 shared_send(steer: true)，跳过 set_model，保留 Q1 与原队列门禁
        let steer_payload = json!({
            "threadId": c.id,
            "prompt": "立即引导 Claude",
            "clientUserMessageId": "S1",
            "sendMode": "steer",
            "model": "test-model",
            "reasoningEffort": "max"
        });
        let steered = service.command("send", &steer_payload, &auth).await.unwrap();
        assert_eq!(steered["deliveryState"], "accepted");
        assert_eq!(steered["steered"], true);
        let sent = calls.lock().await.clone();
        assert_eq!(sent.len(), 1, "执行中引导只发 shared_send，不得额外调用 set_model/set_permission_mode");
        assert_eq!(sent[0]["subtype"], "shared_send");
        assert_eq!(sent[0]["client_id"], "S1");
        assert_eq!(sent[0]["steer"], true);
        let current = service.conversation(&c.id).await.unwrap();
        assert!(current.remote_queue.paused, "执行中直发引导不得清零原队列 paused");
        assert_eq!(
            current.remote_queue.awaiting_turn.as_deref(),
            Some("prev-turn-anchor"),
            "执行中直发引导不得覆写或销毁原队列 awaiting_turn"
        );
        assert_eq!(current.remote_queue.messages[0].state, "queued", "不得篡改原排队项状态");
        assert_eq!(
            current
                .remote_queue
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["Q1"],
            "直发引导成功后应仅保留原远程排队项 Q1"
        );
        let queue_after = service.queue(&c.id).await.unwrap();
        let items = queue_after["queuedMessages"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["remoteDeliveryState"], "accepted");
        assert_eq!(items[1]["id"], "Q1");
        assert_eq!(items[1]["remoteQueueSource"], "remote");

        // 3) 压缩态下带 sendMode: "steer" 静默降级入队并附 steeringFallback
        {
            let mut saved = service.saved.lock().await;
            saved
                .conversations
                .get_mut(&c.id)
                .unwrap()
                .native_control["compaction"] = json!({"state": "running"});
        }
        let fallback = service
            .command(
                "send",
                &json!({
                    "threadId": c.id,
                    "prompt": "压缩期间引导降级",
                    "clientUserMessageId": "S2",
                    "sendMode": "steer"
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(fallback["deliveryState"], "queued");
        assert_eq!(fallback["steeringFallback"], true);
        assert!(fallback["steeringFallbackReason"].as_str().unwrap_or("").contains("压缩"));
        assert_eq!(calls.lock().await.len(), 1, "压缩期降级入队不得立即调用 shared_send");

        // 4) R3-1 回归：tempo != "blocked" 但 native_status["needs"] 为字符串（"input needed"）时，
        // steerQueued 预检必须识别等待交互并返回 409，不进入 mark_steer / dispatch_remote。
        {
            let mut saved = service.saved.lock().await;
            let conv = saved.conversations.get_mut(&c.id).unwrap();
            conv.native_control["compaction"] = json!({"state": "idle"});
            conv.native_status = json!({"tempo": "active", "state": "active", "needs": "input needed"});
            assert!(conv.is_waiting_interaction(), "字符串 needs='input needed' 必须判定为等待交互");
        }
        let steer_err = service
            .command("steerQueued", &json!({"threadId": c.id, "messageId": "Q1"}), &auth)
            .await
            .unwrap_err();
        assert_eq!(
            steer_err.downcast_ref::<ApiError>().map(|e| e.code),
            Some(409),
            "needs 为字符串时 steerQueued 必须直接返回 409 拒绝"
        );
        assert_eq!(calls.lock().await.len(), 1, "409 预检拒绝不得发起 shared_send");
    }

    #[test]
    fn restricted_steer_rollback_restores_siblings_reason_and_editing_originals() {
        let mut queue = RemoteQueue {
            paused: true,
            awaiting_turn: Some("anchor-turn".into()),
            awaiting_started: true,
            ..Default::default()
        };
        let make_msg = |id: &str, state: &str, manual: bool, reason: &str| Message {
            compact: false,
            id: id.into(),
            payload: json!({"prompt": id}),
            created_at: 1,
            device_id: "dev-a".into(),
            key_id: "key-a".into(),
            state: state.into(),
            manual_paused: manual,
            reason: reason.into(),
            since: 10,
            steer: false,
            direct: false,
            native_intent: None,
            native_edit: None,
            native_command_id: None,
        };
        queue.messages.push(make_msg("M-target", "queued", false, ""));
        queue.messages.push(make_msg("M-manual", "paused", true, ""));
        queue.messages.push(make_msg("M-queued", "queued", false, ""));
        queue.edits.insert(
            "edit-1".into(),
            Edit {
                state: "editing".into(),
                original: make_msg("M-edit", "paused", true, ""),
                result: Value::Null,
                fingerprint: None,
            },
        );
        let mut rollback = queue.snapshot_for_steer_rollback("M-target", Some(false)).unwrap();
        // 模拟 dispatch_remote 准入修改 + freeze_other_queued_if_paused 冻结兄弟项与编辑草稿
        queue.messages[0].state = "sending".into();
        queue.messages[0].steer = true;
        let (frozen_siblings, frozen_edits) = queue.freeze_other_queued_if_paused("M-target");
        rollback.frozen_siblings = frozen_siblings;
        rollback.frozen_edits = frozen_edits;
        queue.paused = false;
        queue.awaiting_turn = Some("M-target".into());
        queue.awaiting_started = false;
        assert_eq!(queue.messages[1].reason, "原队列已暂停，请手动重试");
        assert_eq!(queue.edits["edit-1"].original.reason, "原队列已暂停，请手动重试");
        assert!(!queue.edits["edit-1"].original.manual_paused);

        // 1) 正常 409 受限拒发：完整无损事务回滚
        queue.rollback_restricted_steer(&rollback);
        assert!(queue.paused);
        assert_eq!(queue.awaiting_turn.as_deref(), Some("anchor-turn"));
        assert!(queue.awaiting_started);
        assert_eq!(queue.messages[0].state, "queued");
        assert!(!queue.messages[0].steer);
        assert_eq!(queue.messages[1].state, "paused");
        assert!(queue.messages[1].manual_paused);
        assert_eq!(queue.messages[1].reason, "", "兄弟项 reason 不得残留系统冻结脏文案");
        assert_eq!(queue.messages[2].state, "queued");
        assert_eq!(queue.messages[2].reason, "");
        assert_eq!(queue.edits["edit-1"].original.state, "paused");
        assert!(queue.edits["edit-1"].original.manual_paused, "编辑中草稿 original 必须恢复手动暂停标记");
        assert_eq!(queue.edits["edit-1"].original.reason, "", "编辑中草稿 original.reason 必须清零恢复");

        // 2) 并发边界：.await 期间后台快照已结算清空 awaiting_turn 且触发真实轮次报错暂停时，
        // rollback 不得解封新系统暂停、不得清空新错误原因、也不得复活旧 awaiting_turn。
        queue.paused = false;
        queue.awaiting_turn = Some("turn-0".into());
        queue.awaiting_started = true;
        queue.messages[0].steer = true; // 模拟此前 deferred 保留的 nextTurn 标记
        let mut rb2 = queue.snapshot_for_steer_rollback("M-target", None).unwrap();
        queue.messages[0].state = "sending".into();
        let (fs2, fe2) = queue.freeze_other_queued_if_paused("M-target");
        rb2.frozen_siblings = fs2;
        rb2.frozen_edits = fe2;
        queue.awaiting_turn = Some("M-target".into());
        queue.awaiting_started = false;
        // 模拟 .await 期间后台收到轮次失败：整队暂停、兄弟项标错、awaiting_turn 清空
        queue.pause_with_reason("上一轮执行失败，已暂停队列");
        queue.awaiting_turn = None;
        queue.rollback_restricted_steer(&rb2);
        assert!(queue.paused, "不得把 .await 期间新触发的系统暂停覆盖回 false");
        assert!(queue.awaiting_turn.is_none(), "不得复活 .await 期间已被结算清空的旧 awaiting_turn");
        assert_eq!(queue.messages[0].state, "paused", "新系统暂停下未发出目标项应随队保持 paused");
        assert!(queue.messages[0].steer, "原已带有 deferred steer 标记的项不得被误清零");
        assert_eq!(queue.messages[2].state, "paused", "不得解冻 .await 期间因轮次失败暂停的兄弟项");
        assert_eq!(queue.messages[2].reason, "上一轮执行失败，已暂停队列");

        // 3) 并发边界：.await 期间未触发暂停，但原轮次已完成结算清空 awaiting_turn，rollback 不得复活旧锚点
        let mut q3 = RemoteQueue {
            paused: false,
            awaiting_turn: Some("turn-finished".into()),
            awaiting_started: true,
            ..Default::default()
        };
        q3.messages.push(make_msg("M-only", "queued", false, ""));
        let rb3 = q3.snapshot_for_steer_rollback("M-only", Some(false)).unwrap();
        q3.messages[0].state = "sending".into();
        q3.messages[0].steer = true;
        q3.awaiting_turn = Some("M-only".into());
        q3.awaiting_started = false;
        // .await 期间后台结算清空 awaiting_turn
        q3.awaiting_turn = None;
        q3.rollback_restricted_steer(&rb3);
        assert!(q3.awaiting_turn.is_none(), "已结算清空的 awaiting_turn 不得被 rollback 复活");
        assert_eq!(q3.messages[0].state, "queued");
        assert!(!q3.messages[0].steer);
    }
}
