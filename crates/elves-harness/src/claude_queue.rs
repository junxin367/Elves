//! 网页待发送队列与 Claude 已受理内容分开保存；只在实际投递时进入同一个原生会话。
use super::*;
use crate::item_ref::PayloadRef;
use crate::queue_input::publish_queue_changed;
use std::collections::HashSet;

/// 阶段 0.6 返工（T1）：判断 Claude CLI 宿主真实存活状态的唯一三态枚举。
/// 只有经 `attach_only` 探测宿主并收到 `host_exit`（无宿主时同样回此帧）才算 `Exited`；
/// 任何无连接、通道断开、接入超时、宿主回 `host_error` 或 `sessionAlive == false` 一律为 `Unknown`。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum ClaudeCliState {
    Alive,
    Exited,
    Unknown,
}

/// 阶段 0.6 返工（T10）：停止前并发撤回全部待生效引导的等待总预算（超时立即发 `interrupt`，晚到回执在中断后继续核对）。
const STOP_CANCEL_WAIT_BUDGET: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum CancelAsyncOutcome {
    Released,
    Consumed,
    Uncertain,
}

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
    /// 阶段 0.6（0.6-2 / 0.6-3 / 0.6-6）：已交给 CLI 接收但尚未出现在原生 JSONL 中的待生效引导列表。
    #[serde(default)]
    pub(super) pending_steerings: Vec<PendingSteering>,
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

/// 阶段 0.6 第 2.1 节：Claude 唯一的原生消息查找结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum NativeMessageMatch {
    /// 已在原生记录中按编号确认生效。
    Confirmed,
    /// 未按编号命中，但在交给 CLI 之后新增、未归属其他消息的用户记录里发现“疑似是它”（含前 20 字但全文不同）。
    Ambiguous,
    /// 原生记录中未找到。
    NotFound,
}

/// 已交给 Claude CLI 但尚未出现在原生 JSONL 中的待生效引导记录（阶段 0.6：0.6-2 / 0.6-3 / 0.6-6）。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingSteering {
    /// 网页客户端消息编号（`clientUserMessageId`，Claude 中每条用户消息自成一轮，同时也是所属 `turnId`）。
    pub(super) id: String,
    /// 交给 Claude CLI 的原生消息编号（`user` 帧 `uuid`，用于 `cancel_async_message` 与原生记录唯一查找）。
    #[serde(default)]
    pub(super) native_uuid: String,
    /// 原始入队/发送载荷，用于在退回排队区时无损恢复原消息。
    pub(super) payload: Value,
    /// 预先转换好的展示用 `content` 数组（文本与 data URL 图片），供推送与读历史构造待生效 `userMessage`。
    #[serde(default)]
    pub(super) display_content: Value,
    /// 原始排队创建时间（若原来自排队区，退回排队区后保留原创建时间）。
    pub(super) created_at: u64,
    /// 交给 CLI 的时刻（0.6-6：`sentAtMs` 为交给 CLI 的时刻而非排队时刻）。
    pub(super) sent_at_ms: u64,
    pub(super) device_id: String,
    pub(super) key_id: String,
    /// 离开排队区时排在本条之后的可见项 ID 列表，退回排队区时据此插回原位。
    #[serde(default)]
    pub(super) restore_before_ids: Vec<String>,
    /// 是否正处于撤回/CLI 退出后的 2 遍核对流程中，防止并发重复核对。
    #[serde(default)]
    pub(super) verifying_cancel: bool,
    /// 阶段 0.6（C6/C7/M6）：CLI 是否已确认不再拿着该引导（撤回成功、CLI 退出或 Elves 重启），允许后台持续退避核对到底。
    #[serde(default)]
    pub(super) released: bool,
    /// 阶段 0.6 返工（R2）：停止时曾对该条发起撤回但未得到明确结论（Uncertain/超 1 秒预算），
    /// 需在 CLI 保持存活时由后台继续重试 `cancel_async_message` 直到拿到明确结果或原生落盘。
    #[serde(default)]
    pub(super) cancel_requested: bool,
}

impl PendingSteering {
    /// 以消息编号作为 `turnId` 构造待生效轮次与 `userMessage`，统一调用 `apply_pending_steering_item_fields` 补齐协议字段。
    pub(super) fn to_turn(&self) -> Value {
        let content = if self
            .display_content
            .as_array()
            .is_some_and(|parts| !parts.is_empty())
        {
            self.display_content.clone()
        } else {
            display_content_from_raw(&Value::Null, &self.payload)
        };
        let mut item = json!({
            "id": self.id,
            "type": "userMessage",
            "content": content,
        });
        elves_protocol_types::apply_pending_steering_item_fields(
            &mut item,
            &self.id,
            &self.id,
            self.sent_at_ms,
        );
        let mut turn = json!({
            "id": self.id,
            "status": "pending",
            "itemsView": "full",
            "itemsComplete": true,
            "turnStartedAtMs": self.sent_at_ms,
            "items": [item],
        });
        if !self.native_uuid.is_empty() {
            elves_protocol_types::TurnMut::new(&mut turn)
                .set_native_user_id(json!(self.native_uuid));
        }
        turn
    }
}

/// 将原始 Claude 输入内容数组转为前端展示用 `content`（base64 图片转为 `data:` URL；缺省时回退 `payload["prompt"]`）。
pub(super) fn display_content_from_raw(raw_content: &Value, payload: &Value) -> Value {
    if let Some(parts) = raw_content.as_array()
        && !parts.is_empty()
    {
        let converted: Vec<Value> = parts
            .iter()
            .map(|part| {
                projection::base64_image_part_to_data_url(part).unwrap_or_else(|| part.clone())
            })
            .collect();
        return Value::Array(converted);
    }
    let prompt = payload["prompt"].as_str().unwrap_or("");
    if prompt.is_empty() {
        json!([])
    } else {
        json!([{"type": "text", "text": prompt}])
    }
}

fn is_confirmed_native_user_turn(turn: &Value) -> bool {
    turn["items"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            item["type"] == "userMessage"
                && !elves_protocol_types::ItemRef::new(item).pending_steering()
        })
    })
}

fn extract_turn_user_text(turn: &Value) -> String {
    turn["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "userMessage")
        .flat_map(|item| item["content"].as_array().into_iter().flatten())
        .filter_map(|part| {
            (part["type"] == "text")
                .then(|| part["text"].as_str())
                .flatten()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 阶段 0.6 第 2.1 节：Claude 唯一的原生消息查找函数。
/// 直接发送、自动发出、引导、原生快照核销与停止/退出复核统一调用此函数，按原生消息编号查找；
/// 仅当提供 `expected_text` 且未按编号命中时，才在交给 CLI 之后新增、未归属其他消息的用户输入中检测“疑似是它”。
pub(super) fn find_native_claude_message<T: std::borrow::Borrow<Value>>(
    client_id: &str,
    native_uuid: Option<&str>,
    expected_text: Option<&str>,
    sent_at_ms: u64,
    turns: &[T],
    native_clients: &BTreeMap<String, String>,
    raw_messages: Option<&[Value]>,
) -> NativeMessageMatch {
    let clean_uuid = native_uuid.filter(|s| !s.is_empty());
    if let Some(uuid) = clean_uuid {
        if native_clients.contains_key(uuid) {
            return NativeMessageMatch::Confirmed;
        }
        if turns.iter().any(|t| {
            let turn = t.borrow();
            is_confirmed_native_user_turn(turn)
                && elves_protocol_types::TurnRef::new(turn).native_user_id() == Some(uuid)
        }) {
            return NativeMessageMatch::Confirmed;
        }
        if let Some(rows) = raw_messages
            && rows.iter().any(|row| {
                row["type"] == "user"
                    && row["isMeta"] != true
                    && row["isCompactSummary"] != true
                    && row["isVisibleInTranscriptOnly"] != true
                    && projection::native_interruption(row).is_none()
                    && (row["uuid"].as_str() == Some(uuid)
                        || row["attachment"]["source_uuid"].as_str() == Some(uuid))
            })
        {
            return NativeMessageMatch::Confirmed;
        }
    }
    if !client_id.is_empty() {
        if native_clients.values().any(|id| id == client_id) {
            return NativeMessageMatch::Confirmed;
        }
        if turns.iter().any(|t| {
            let turn = t.borrow();
            is_confirmed_native_user_turn(turn) && turn["id"].as_str() == Some(client_id)
        }) {
            return NativeMessageMatch::Confirmed;
        }
    }
    if let Some(expected) = expected_text.map(str::trim).filter(|s| !s.is_empty()) {
        let expected_norm = elves_session_store::collapse_whitespace_text(expected);
        let prefix_20: String = expected_norm.chars().take(20).collect();
        if !prefix_20.is_empty() {
            let earliest_ms = sent_at_ms.saturating_sub(60_000);
            for t in turns {
                let turn = t.borrow();
                if !is_confirmed_native_user_turn(turn) {
                    continue;
                }
                let row_native_id = elves_protocol_types::TurnRef::new(turn)
                    .native_user_id()
                    .unwrap_or("");
                if !row_native_id.is_empty() && native_clients.contains_key(row_native_id) {
                    continue;
                }
                if turn["id"]
                    .as_str()
                    .is_some_and(|tid| !tid.is_empty() && tid != row_native_id)
                {
                    continue;
                }
                let ts = turn["turnStartedAtMs"].as_u64().unwrap_or(0);
                if sent_at_ms > 0 && ts > 0 && ts < earliest_ms {
                    continue;
                }
                let candidate_norm =
                    elves_session_store::collapse_whitespace_text(&extract_turn_user_text(turn));
                // 阶段 0.6（C14）：未按编号命中但时间窗口内新增未归属用户记录包含前 20 字（含全文相同）一律判 Ambiguous，
                // 绝不落入 NotFound 误退回重发。
                if !candidate_norm.is_empty() && candidate_norm.contains(&prefix_20) {
                    return NativeMessageMatch::Ambiguous;
                }
            }
        }
    }
    NativeMessageMatch::NotFound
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
    // 引导派发前捕获的后续可见队列项 ID 锚点，供退回排队区时还原原位。
    #[serde(default)]
    restore_before_ids: Vec<String>,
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
        !self.messages.is_empty() || !self.pending_steerings.is_empty()
    }
    pub(super) fn has_pending_steerings(&self) -> bool {
        !self.pending_steerings.is_empty()
    }
    pub(super) fn pending_steering(&self, id: &str) -> Option<&PendingSteering> {
        self.pending_steerings.iter().find(|ps| ps.id == id)
    }
    pub(super) fn pending_steering_turns<T: std::borrow::Borrow<Value>>(
        &self,
        native_turns: &[T],
    ) -> Vec<Value> {
        self.pending_steerings
            .iter()
            .filter(|ps| !native_turns.iter().any(|t| t.borrow()["id"] == ps.id))
            .map(PendingSteering::to_turn)
            .collect()
    }
    pub(super) fn reset_verifying_cancels(&mut self) {
        for ps in &mut self.pending_steerings {
            ps.verifying_cancel = false;
        }
    }
    pub(super) fn upsert_pending_steering(&mut self, entry: PendingSteering) -> (bool, u64) {
        if let Some(existing) = self
            .pending_steerings
            .iter_mut()
            .find(|ps| ps.id == entry.id)
        {
            let mut updated = false;
            if existing.native_uuid.is_empty() && !entry.native_uuid.is_empty() {
                existing.native_uuid = entry.native_uuid;
                updated = true;
            }
            if !existing
                .display_content
                .as_array()
                .is_some_and(|a| !a.is_empty())
                && entry
                    .display_content
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
            {
                existing.display_content = entry.display_content;
                updated = true;
            }
            if existing.restore_before_ids.is_empty() && !entry.restore_before_ids.is_empty() {
                existing.restore_before_ids = entry.restore_before_ids;
            }
            if existing.sent_at_ms == 0 && entry.sent_at_ms > 0 {
                existing.sent_at_ms = entry.sent_at_ms;
                updated = true;
            }
            let sent_at_ms = existing.sent_at_ms;
            if updated {
                self.revision += 1;
            }
            return (updated, sent_at_ms);
        }
        let sent_at_ms = entry.sent_at_ms;
        self.pending_steerings.push(entry);
        self.revision += 1;
        (true, sent_at_ms)
    }
    pub(super) fn return_pending_steering_to_queue(
        &mut self,
        id: &str,
        ambiguous: bool,
    ) -> Option<PendingSteering> {
        let pos = self.pending_steerings.iter().position(|ps| ps.id == id)?;
        let ps = self.pending_steerings.remove(pos);
        self.accepted.remove(&ps.id);
        if self.awaiting_turn.as_deref() == Some(ps.id.as_str()) {
            self.awaiting_turn = None;
            self.awaiting_started = false;
        }
        let insert_idx = self
            .messages
            .iter()
            .position(|m| {
                !m.direct
                    && m.state != "editing"
                    && ps
                        .restore_before_ids
                        .iter()
                        .any(|after_id| after_id == &m.id)
            })
            .unwrap_or(self.messages.len());
        let restored = Message {
            id: ps.id.clone(),
            payload: ps.payload.clone(),
            compact: false,
            created_at: ps.created_at,
            device_id: ps.device_id.clone(),
            key_id: ps.key_id.clone(),
            state: if ambiguous { "unknown" } else { "paused" }.into(),
            direct: false,
            steer: false,
            reason: if ambiguous {
                "原生记录中存在疑似已消费的输入，请核对后决定是否重发"
            } else {
                "已暂停：未生效的引导已退回排队区"
            }
            .into(),
            manual_paused: false,
            native_intent: None,
            native_edit: None,
            native_command_id: None,
            since: if ambiguous { now_ms() } else { 0 },
            restore_before_ids: Vec::new(),
        };
        if !self.messages.iter().any(|m| m.id == restored.id) {
            self.messages.insert(insert_idx, restored);
        }
        self.paused = true;
        self.revision += 1;
        Some(ps)
    }
    pub(super) fn is_awaiting_compaction(&self) -> bool {
        self.awaiting_compaction.is_some()
    }
    // 用户要求优先事项“状态优先”排序在会话处理排队消息的轮次切换空窗期不跳位：
    // 原生队列非空、存在待生效引导或复用 recent_priority::has_active_visible_queue 判定为活跃队列时返回 true。
    pub(super) fn has_active_queue(&self, native_queued: &[Value]) -> bool {
        !self.pending_steerings.is_empty()
            || !native_queued.is_empty()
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
        let mut intents: Vec<Value> = self
            .messages
            .iter()
            .filter_map(|m| m.native_intent.clone())
            .collect();
        for ps in &self.pending_steerings {
            if ps.native_uuid.is_empty()
                || intents
                    .iter()
                    .any(|item| item["clientUserMessageId"] == ps.id)
            {
                continue;
            }
            let prompt = ps.payload["prompt"].as_str().unwrap_or("");
            let mut intent = json!({
                "id": ps.id,
                "clientUserMessageId": ps.id,
                "text": prompt,
                "content": ps.display_content,
                "deliveryConfirmed": true,
            });
            elves_protocol_types::LocalIntentMut::new(&mut intent)
                .set_native_uuid(json!(ps.native_uuid));
            intents.push(intent);
        }
        intents
    }

    /// 统一按唯一查找函数 `find_native_claude_message` 核销在途消息与待生效引导；
    /// 返回 `pending_steerings` 列表是否发生变化（新增或原生生效移除）。
    pub(super) fn reconcile(
        &mut self,
        turns: &mut [Value],
        clients: &BTreeMap<String, String>,
        pending: &[Value],
        raw_messages: Option<&[Value]>,
    ) -> bool {
        self.reconcile_inner(None, turns, clients, pending, raw_messages)
    }

    pub(super) fn reconcile_with_staged(
        &mut self,
        state_dir: &Path,
        staged_batches: &mut Vec<crate::input_files::StagedBatchKey>,
        turns: &mut [Value],
        clients: &BTreeMap<String, String>,
        pending: &[Value],
        raw_messages: Option<&[Value]>,
    ) -> bool {
        self.reconcile_inner(
            Some((state_dir, staged_batches)),
            turns,
            clients,
            pending,
            raw_messages,
        )
    }

    fn reconcile_inner(
        &mut self,
        mut staged_sink: Option<(&Path, &mut Vec<crate::input_files::StagedBatchKey>)>,
        turns: &mut [Value],
        clients: &BTreeMap<String, String>,
        pending: &[Value],
        raw_messages: Option<&[Value]>,
    ) -> bool {
        let before = self.messages.len();
        let mut promoted_steerings: Vec<PendingSteering> = Vec::new();
        self.messages.retain(|message| {
            let client = message.payload["clientUserMessageId"]
                .as_str()
                .unwrap_or("");
            let intent_uuid = message
                .native_intent
                .as_ref()
                .and_then(|v| elves_protocol_types::LocalIntentRef::new(v).native_uuid());
            let confirmed_native = find_native_claude_message(
                client,
                intent_uuid,
                None,
                message.since,
                turns,
                clients,
                raw_messages,
            ) == NativeMessageMatch::Confirmed;
            let pending_entry = pending
                .iter()
                .find(|p| p["clientUserMessageId"] == client && p["deliveryConfirmed"] != false);
            let received = confirmed_native || pending_entry.is_some();
            if received && matches!(message.state.as_str(), "sending" | "unknown") {
                self.accepted
                    .insert(client.into(), fingerprint(&message.payload));
                // 阶段 0.6（0.6-3）：引导已被 CLI 确认接收但尚未落盘原生记录时，在快照合入当帧立刻转入待生效层，
                // 避免在 dispatch_remote 返回前闪现于可见排队区造成 P12。
                // OPT-058 第 2 轮 MUST-1：转入 PendingSteering 的未落盘引导由持久化 `c.remote_queue` 保护，
                // 推迟到原生记录 Confirmed 接替后再固化进 `c.staged_batches`，避免停止退回并取回草稿后删会话误删。
                let promote_to_pending_steering = !confirmed_native
                    && message.steer
                    && !message.compact
                    && message.native_edit.is_none();
                if !promote_to_pending_steering
                    && let Some((state_dir, staged_batches)) = staged_sink.as_mut()
                {
                    merge_staged_batches_from_payload(
                        state_dir,
                        &message.payload,
                        Some(message.device_id.as_str()),
                        staged_batches,
                    );
                }
                if promote_to_pending_steering {
                    let native_uuid = pending_entry
                        .and_then(|p| elves_protocol_types::LocalIntentRef::new(p).native_uuid())
                        .or(intent_uuid)
                        .unwrap_or("")
                        .to_owned();
                    let display_content = display_content_from_raw(
                        pending_entry.map_or(&Value::Null, |p| &p["content"]),
                        &message.payload,
                    );
                    let sent_at_ms = if message.since > 0 {
                        message.since
                    } else {
                        now_ms()
                    };
                    promoted_steerings.push(PendingSteering {
                        id: message.id.clone(),
                        native_uuid,
                        payload: message.payload.clone(),
                        display_content,
                        created_at: message.created_at,
                        sent_at_ms,
                        device_id: message.device_id.clone(),
                        key_id: message.key_id.clone(),
                        restore_before_ids: message.restore_before_ids.clone(),
                        verifying_cancel: false,
                        released: false,
                        cancel_requested: false,
                    });
                }
                false
            } else {
                true
            }
        });
        let mut pending_changed = false;
        for ps in promoted_steerings {
            let (changed, _) = self.upsert_pending_steering(ps);
            pending_changed |= changed;
        }
        let pending_before = self.pending_steerings.len();
        self.pending_steerings.retain(|ps| {
            let matched = find_native_claude_message(
                &ps.id,
                (!ps.native_uuid.is_empty()).then_some(ps.native_uuid.as_str()),
                None,
                ps.sent_at_ms,
                turns,
                clients,
                raw_messages,
            ) == NativeMessageMatch::Confirmed;
            if matched {
                // OPT-058 第 2 轮 MUST-1（出口 ①）：待生效引导已确认落盘原生记录并移出 `pending_steerings`，
                // 此时固化其受管暂存批次至 `c.staged_batches` 以供后续永久删除擦除与孤儿清扫保护。
                if let Some((state_dir, staged_batches)) = staged_sink.as_mut() {
                    merge_staged_batches_from_payload(
                        state_dir,
                        &ps.payload,
                        Some(ps.device_id.as_str()),
                        staged_batches,
                    );
                }
                // 原生记录到达接替：确保去掉任何残留 pendingSteering 并在原生缺少时间戳时保留交付时刻。
                if let Some(turn_idx) = turns.iter().position(|t| {
                    t["id"] == ps.id
                        || (!ps.native_uuid.is_empty()
                            && elves_protocol_types::TurnRef::new(t).native_user_id()
                                == Some(ps.native_uuid.as_str()))
                }) {
                    let mut filled_sent_at = None;
                    for item in turns[turn_idx]["items"]
                        .as_array_mut()
                        .into_iter()
                        .flatten()
                    {
                        if item["type"] == "userMessage" {
                            elves_protocol_types::clear_pending_steering_item_flag(item);
                            if item["sentAtMs"].as_u64().is_none_or(|ms| ms == 0)
                                && ps.sent_at_ms > 0
                            {
                                elves_protocol_types::ItemMut::new(item)
                                    .set_sent_at_ms(ps.sent_at_ms);
                                filled_sent_at = Some(ps.sent_at_ms);
                            }
                        }
                    }
                    // 阶段 0.6 返工（T6）：若该条原生行是并进当前轮次的 `queued_command` 且原生行本身缺少时间戳，
                    // 由 `ps.sent_at_ms` 补齐最终显示的 `sentAtMs` 时，同步回填上一轮尚未设置的 `turnCompletedAtMs`。
                    if let Some(sent_at) = filled_sent_at
                        && turn_idx > 0
                        && turns[turn_idx - 1]["turnCompletedAtMs"]
                            .as_u64()
                            .is_none_or(|ms| ms == 0)
                    {
                        let native_user =
                            elves_protocol_types::TurnRef::new(&turns[turn_idx]).native_user_id();
                        let is_merged_steer = raw_messages.is_some_and(|rows| {
                            rows.iter().any(|row| {
                                row["attachment"]["type"] == "queued_command"
                                    && (native_user.is_some_and(|nu| row["uuid"] == nu)
                                        || (!ps.native_uuid.is_empty()
                                            && row["attachment"]["source_uuid"] == ps.native_uuid))
                            })
                        });
                        if is_merged_steer {
                            turns[turn_idx - 1]["turnCompletedAtMs"] = json!(sent_at);
                        }
                    }
                }
                false
            } else {
                true
            }
        });
        if self.pending_steerings.len() != pending_before {
            pending_changed = true;
            self.revision += 1;
        }
        if self.messages.len() != before {
            self.revision += 1;
        }
        while self.accepted.len() > 4096 {
            self.accepted.pop_first();
        }
        pending_changed
    }

    pub(super) fn naming_confirmations(
        &self,
        turns: &[Value],
        clients: &BTreeMap<String, String>,
        pending: &[Value],
        raw_messages: Option<&[Value]>,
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
                let intent_uuid = m
                    .native_intent
                    .as_ref()
                    .and_then(|v| elves_protocol_types::LocalIntentRef::new(v).native_uuid());
                find_native_claude_message(
                    &m.id,
                    intent_uuid,
                    None,
                    m.since,
                    turns,
                    clients,
                    raw_messages,
                ) == NativeMessageMatch::Confirmed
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
                let cid = p["clientUserMessageId"].as_str().unwrap_or("");
                !self
                    .messages
                    .iter()
                    .any(|m| m.payload["clientUserMessageId"] == p["clientUserMessageId"])
                    // 阶段 0.6（0.6-3 / P12）：已在待生效正文层显示的引导不再留在可见排队区。
                    && !self.pending_steerings.iter().any(|ps| ps.id == cid)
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

    pub(super) fn can_auto_send(&self) -> bool {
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
            // 阶段 0.6（F7）：仍有尚未被 CLI 消费的待生效引导时，必须等待 CLI 先执行它们，绝不越序自动续发后续排队项。
            && self.remote_queue.pending_steerings.is_empty()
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
                restore_before_ids: Vec::new(),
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

    /// OPT-055：锁外异步只读冷会话最近 N 轮（先经 `resolve_fresh_read_source` 兼容未入库旧 `{id}.json` 且绝不吞错），
    /// 返回 `(最近 N 轮, 全量 turn_ids, 最新 plan)`，绝不触碰 `TurnSlot`。
    async fn load_cold_recent_page(
        &self,
        id: &str,
        limit: usize,
        include_latest_plan: bool,
    ) -> anyhow::Result<(Vec<Value>, Vec<String>, Value)> {
        match self
            .session_store
            .resolve_fresh_read_source(id, None, || self.export_session_store_snapshot(id))
            .await?
        {
            crate::session_store_bridge::FreshReadSource::Syncing => {
                anyhow::bail!("Claude 会话 {id} 存储同步中，暂不执行冷态核对");
            }
            crate::session_store_bridge::FreshReadSource::Deleted => {
                return Ok((Vec::new(), Vec::new(), json!([])));
            }
            crate::session_store_bridge::FreshReadSource::Memory(mem) => {
                let turn_ids = mem
                    .turns
                    .iter()
                    .filter_map(|t| t["id"].as_str().map(str::to_owned))
                    .collect();
                let turns = mem
                    .turns
                    .iter()
                    .rev()
                    .take(limit)
                    .map(|t| (**t).clone())
                    .collect();
                let plan = if include_latest_plan {
                    mem.turns
                        .iter()
                        .rev()
                        .find_map(|t| t.get("plan").filter(|p| p.is_array()).cloned())
                        .unwrap_or_else(|| json!([]))
                } else {
                    json!([])
                };
                return Ok((turns, turn_ids, plan));
            }
            crate::session_store_bridge::FreshReadSource::Sqlite => {}
        }
        let page = self
            .session_store
            .query_history_page(id.to_owned(), None, limit, include_latest_plan)
            .await?;
        let turns = page
            .turns_desc
            .into_iter()
            .map(elves_session_store::StoredTurn::into_internal_turn)
            .collect();
        Ok((
            turns,
            page.turn_ids,
            page.latest_plan.unwrap_or_else(|| json!([])),
        ))
    }

    /// 仅当目标会话当前未驻留内存且确有命中 `targets` 的待核销 `pending_steerings` 时，
    /// 在持有 `self.saved.lock()` 之前异步只读最近 20 轮，避免锁内同步冷读或水合空闲冷会话；
    /// 读库失败或同步中时返回 `Err`，绝不以空切片误判 `NotFound`。
    async fn load_cold_recent_page_if_pending(
        &self,
        id: &str,
        targets: &[String],
    ) -> anyhow::Result<Option<(Vec<Value>, Vec<String>, Value)>> {
        let needs_cold_read = {
            let snap = self.saved.read_snapshot();
            snap.get(id).is_some_and(|c| {
                c.turns.loaded_arc().is_none()
                    && targets
                        .iter()
                        .any(|tid| c.remote_queue.pending_steering(tid).is_some())
            })
        };
        if !needs_cold_read {
            return Ok(None);
        }
        Ok(Some(self.load_cold_recent_page(id, 20, true).await?))
    }

    fn match_pending_steering_in_turns(
        ps: &PendingSteering,
        expected_text: Option<&str>,
        loaded: Option<&crate::turn_cache::SharedTurnVec>,
        cold_page: Option<&(Vec<Value>, Vec<String>, Value)>,
        native_clients: &BTreeMap<String, String>,
    ) -> NativeMessageMatch {
        let uuid = (!ps.native_uuid.is_empty()).then_some(ps.native_uuid.as_str());
        if let Some(loaded) = loaded {
            find_native_claude_message(
                &ps.id,
                uuid,
                expected_text,
                ps.sent_at_ms,
                loaded,
                native_clients,
                None,
            )
        } else {
            let cold_turns = cold_page.map_or(&[][..], |p| p.0.as_slice());
            find_native_claude_message(
                &ps.id,
                uuid,
                expected_text,
                ps.sent_at_ms,
                cold_turns,
                native_clients,
                None,
            )
        }
    }

    fn build_steering_history_update_params(
        &self,
        cur: &Conversation,
        loaded_present: bool,
        cold_page: Option<&(Vec<Value>, Vec<String>, Value)>,
    ) -> Value {
        if loaded_present {
            cur.build_history_update_params(&self.epoch, now_ms(), true, &[], false)
        } else {
            let (turn_ids, plan) =
                cold_page.map_or((&[][..], &Value::Null), |p| (p.1.as_slice(), &p.2));
            let empty_plan = json!([]);
            cur.build_history_update_params_from_cold_page(
                &self.epoch,
                now_ms(),
                turn_ids,
                if plan.is_array() { plan } else { &empty_plan },
            )
        }
    }

    pub(crate) async fn queue_send_state(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        let client = required(payload, "clientUserMessageId")?;
        let c = self.conversation(id).await?;
        // 用户要求只在确实未知时保留核对。空闲与等待时长不能证明未送达；
        // 已接收由原生身份确认，明确拒绝由失败回执结案，读取本身不解除未知消息保护。
        let message = c.remote_queue.messages.iter().find(|m| m.id == client);
        let pending_steering = c.remote_queue.pending_steering(client);
        let pending_uuid = pending_steering
            .and_then(|ps| (!ps.native_uuid.is_empty()).then_some(ps.native_uuid.as_str()));
        let loaded_turns = c.turns.loaded_arc();
        // OPT-055（RW-2 / B3+A建议2）：热会话沿用内存轮次；冷会话当无待核销引导时经 `(session_id, turn_id)`
        // 索引单点查询目标轮次，并严格走 `find_native_claude_message`（要求 `is_confirmed_native_user_turn`）
        // 同时复用真实 `turnStartedAtMs`——既杜绝合成事件轮假阳性，又覆盖任意深度历史且零水合 `TurnSlot`。
        let (confirmed_native, cold_matched_sent_at_ms) = if let Some(ref loaded) = loaded_turns {
            let found = find_native_claude_message(
                client,
                pending_uuid,
                None,
                0,
                loaded,
                &c.native_clients,
                None,
            ) == NativeMessageMatch::Confirmed;
            (found, None)
        } else {
            let mem_native = find_native_claude_message(
                client,
                pending_uuid,
                None,
                0,
                &[] as &[Value],
                &c.native_clients,
                None,
            ) == NativeMessageMatch::Confirmed;
            if pending_steering.is_some() {
                (mem_native, None)
            } else {
                match self
                    .session_store
                    .resolve_fresh_read_source(id, None, || self.export_session_store_snapshot(id))
                    .await
                {
                    Ok(crate::session_store_bridge::FreshReadSource::Memory(mem)) => {
                        let found = mem_native
                            || find_native_claude_message(
                                client,
                                pending_uuid,
                                None,
                                0,
                                &mem.turns,
                                &c.native_clients,
                                None,
                            ) == NativeMessageMatch::Confirmed;
                        let ts = mem
                            .turns
                            .iter()
                            .find(|t| t["id"] == client)
                            .and_then(|t| t["turnStartedAtMs"].as_u64());
                        (found, ts)
                    }
                    Ok(crate::session_store_bridge::FreshReadSource::Sqlite) => {
                        let target_turn = self
                            .session_store
                            .query_turns_around_id(id.to_owned(), client.to_owned(), 0, 0)
                            .await
                            .ok()
                            .flatten()
                            .and_then(|win| win.turns.into_iter().next())
                            .map(elves_session_store::StoredTurn::into_internal_turn)
                            .filter(|t| t["id"].as_str() == Some(client));
                        let found = mem_native
                            || target_turn.as_ref().is_some_and(|turn| {
                                find_native_claude_message(
                                    client,
                                    pending_uuid,
                                    None,
                                    0,
                                    std::slice::from_ref(turn),
                                    &c.native_clients,
                                    None,
                                ) == NativeMessageMatch::Confirmed
                            });
                        let ts = target_turn
                            .as_ref()
                            .and_then(|t| t["turnStartedAtMs"].as_u64());
                        (found, ts)
                    }
                    _ => (mem_native, None),
                }
            }
        };
        let accepted = c.remote_queue.accepted.contains_key(client)
            || pending_steering.is_some()
            || confirmed_native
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
        if let Some(ps) = pending_steering {
            elves_protocol_types::apply_steering_receipt_fields(
                &mut result,
                &ps.id,
                Some(&ps.id),
                ps.sent_at_ms,
                true,
            );
        } else if accepted {
            let native_sent_at_ms = if let Some(ref loaded) = loaded_turns {
                loaded
                    .iter()
                    .find(|t| t["id"] == client)
                    .and_then(|t| t["turnStartedAtMs"].as_u64())
                    .unwrap_or(0)
            } else {
                cold_matched_sent_at_ms.unwrap_or(0)
            };
            elves_protocol_types::apply_steering_receipt_fields(
                &mut result,
                client,
                Some(client),
                native_sent_at_ms,
                false,
            );
        }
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
                    restore_before_ids: Vec::new(),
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
                    // 排队驻留期由持久化 `c.remote_queue.messages` 保护暂存批次；仅在派发确认离队
                    // 或原生对账接替时固化进 `c.staged_batches`，防止取消/取回排队项后永久残留未发绑定。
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
                let restore_before_ids =
                    capture_steer_restore_before_ids(&c.remote_queue.messages, message_id, steer);
                let message = c
                    .remote_queue
                    .messages
                    .iter_mut()
                    .find(|m| m.id == message_id)
                    .ok_or_else(|| error(409, "队列消息已变化"))?;
                message.state = "sending".into();
                message.since = now_ms();
                message.restore_before_ids = restore_before_ids;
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
        let mut prepared_display_content = Value::Null;
        let mut dispatched_at_ms = message.since;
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
                dispatched_at_ms = now_ms();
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
            prepared_display_content =
                display_content_from_raw(&Value::Array(content.clone()), &message.payload);
            // 阶段 0.6（0.6-6）：sentAtMs 必须记录真正交给 CLI 的时刻，而非入队排队时刻。
            dispatched_at_ms = now_ms();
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
        let (pending_history_push, receipt_sent_at_ms, is_pending_steering) = self
            .change(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                if message.compact {
                    c.remote_queue.observe_compaction(&c.native_control);
                    if c.remote_queue.accepted.get(&message.id)
                        == Some(&fingerprint(&message.payload))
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
                let outcome = apply_dispatch_result_to_conversation(
                    c,
                    DispatchOutcomeContext {
                        state_dir: &self.directory,
                        epoch: &self.epoch,
                        message: &message,
                        steer,
                        remove_if_unsent,
                        deferred,
                        manual_version_recovery,
                        not_sent,
                        restricted_steer_reject,
                        steer_rollback: steer_rollback.as_ref(),
                        edit_settings: edit_settings.as_ref(),
                        prepared_display_content: &prepared_display_content,
                        dispatched_at_ms,
                        result: &result,
                    },
                );
                Ok(outcome)
            })
            .await
            .map_err(|e| {
                dispatched_unknown(ApiError::new(503, format!("消息投递状态保存失败：{e}")))
            })?;
        // 阶段 0.6（0.6-3 / P12）：引导被接收后先推送带待生效轮次与已移除排队项的 claude/history/updated，再推队列变更并返回 HTTP 回执。
        if let Some(params) = pending_history_push {
            self.publish(json!({"method": "claude/history/updated", "params": params}));
        }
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
        if !message.compact && !deferred {
            elves_protocol_types::apply_steering_receipt_fields(
                &mut response,
                &message.id,
                Some(&message.id),
                receipt_sent_at_ms,
                is_pending_steering,
            );
        }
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

    /// 阶段 0.6 返工（T1）：判断 Claude CLI 是否已退出的唯一入口（调用方已持会话锁 `self.locks[id]`）。
    /// 只有经 `attach_only` 探测宿主并明确收到 `host_exit`（无宿主时亦回此帧）才返回 `Exited`；
    /// 没有连接对象、通道断开、接入超时、宿主回 `host_error` 或 `sessionAlive == false` 一律返回 `Unknown`。
    pub(super) async fn check_cli_state_locked(
        self: &Arc<Self>,
        id: &str,
        ensure_process: bool,
    ) -> (ClaudeCliState, Option<Arc<Process>>) {
        let mut process = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|p| p.channel.live.load(Ordering::Acquire) && self.has_open_process_writer(p))
            .cloned();
        if process.is_none()
            && ensure_process
            && let Ok(c) = self.conversation(id).await
            && c.shared
            && !c.deleted
            && c.resumed
            && let Ok((spawned, _)) = self
                .ensure_active_process_locked(
                    id,
                    &c,
                    crate::wsl_gateway::WakeReason::ActiveSessionRecovery,
                )
                .await
            && self.accepting()
        {
            process = Some(spawned);
        }
        let Some(proc) = process.filter(|p| p.shared && p.channel.live.load(Ordering::Acquire))
        else {
            return (ClaudeCliState::Unknown, None);
        };
        let state = match proc
            .control(json!({"subtype": "shared_attach"}), None)
            .await
        {
            Ok(reply) => match reply["cliState"].as_str() {
                Some("alive") => ClaudeCliState::Alive,
                Some("exited") => ClaudeCliState::Exited,
                _ => ClaudeCliState::Unknown,
            },
            Err(_) => ClaudeCliState::Unknown,
        };
        (state, Some(proc))
    }

    /// 阶段 0.6（0.6-2）与阶段 0.6 返工（T1）：
    /// 点停止时若尚未接上宿主或存在待生效引导，先通过唯一 `check_cli_state_locked` 接回宿主，
    /// 再对未生效引导发 `cancel_async_message` 撤回并发送 `interrupt`；
    /// 仅在确认撤回成功或宿主明确回 `host_exit` 时，按 2.1 间隔两遍核对原生记录后退回排队区标“已暂停”。
    pub(super) async fn cancel_and_reconcile_pending_steerings_on_stop(
        self: &Arc<Self>,
        id: &str,
        c: &Conversation,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<bool> {
        let pending_list: Vec<(String, String)> = self
            .conversation(id)
            .await?
            .remote_queue
            .pending_steerings
            .iter()
            .filter(|ps| !ps.verifying_cancel)
            .map(|ps| (ps.id.clone(), ps.native_uuid.clone()))
            .collect();
        let existing_live = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|p| p.channel.live.load(Ordering::Acquire))
            .cloned();
        let mut released_ids: Vec<String> = Vec::new();
        let mut uncertain_ids: Vec<String> = Vec::new();

        // 非共享旧 stdio 路径沿用既有行为。
        if !c.shared {
            if let Some(proc) = existing_live.as_ref() {
                let reply = proc
                    .control(json!({"subtype": "interrupt"}), Some(authorization))
                    .await?;
                return Ok(reply["forced"] == true);
            }
            self.finish(id, None, true, None).await?;
            return Ok(false);
        }

        // 无存活连接对象或存在待生效引导时，先经唯一 `check_cli_state_locked` 接回宿主并确认三态；
        // 已有存活连接且无待生效引导时直接发 `interrupt`（若对端未接上宿主，`peer::interrupt` 内部亦会先 `attach_only` 接回宿主）。
        let process = if existing_live.is_none() || !pending_list.is_empty() {
            let (cli_state, proc) = self.check_cli_state_locked(id, true).await;
            match cli_state {
                ClaudeCliState::Alive => proc,
                ClaudeCliState::Exited => {
                    if !pending_list.is_empty() {
                        let all_ids: Vec<String> =
                            pending_list.iter().map(|(sid, _)| sid.clone()).collect();
                        let settled = self
                            .reconcile_released_pending_steerings_locked(
                                id,
                                &all_ids,
                                proc.as_ref(),
                            )
                            .await?;
                        if !settled {
                            self.spawn_verify_pending_steerings(id.to_owned());
                        }
                    }
                    return Ok(false);
                }
                ClaudeCliState::Unknown => {
                    if !pending_list.is_empty() {
                        self.spawn_verify_pending_steerings(id.to_owned());
                    }
                    return Err(error(
                        503,
                        "尚未接上 Claude 宿主，无法确认停止是否生效，请稍后重试",
                    ));
                }
            }
        } else {
            existing_live
        };

        let Some(proc) = process.as_ref() else {
            if !pending_list.is_empty() {
                self.spawn_verify_pending_steerings(id.to_owned());
            }
            return Err(error(
                503,
                "尚未接上 Claude 宿主，无法确认停止是否生效，请稍后重试",
            ));
        };

        // 阶段 0.6 返工（T10）：同时并发撤回全部未生效引导，最多等 1 秒即发 `interrupt`；
        // 1 秒内没等到回执的交给后台收割任务在中断后继续核对，中断失败时也先安排好核对再返回错误。
        let (cancel_tx, mut cancel_rx) = mpsc::unbounded_channel::<(String, CancelAsyncOutcome)>();
        let mut in_flight: HashSet<String> = HashSet::new();
        for (steer_id, native_uuid) in &pending_list {
            if native_uuid.is_empty() {
                uncertain_ids.push(steer_id.clone());
                continue;
            }
            in_flight.insert(steer_id.clone());
            let proc_clone = proc.clone();
            let auth_clone = authorization.clone();
            let tx = cancel_tx.clone();
            let sid = steer_id.clone();
            let uuid_owned = native_uuid.clone();
            tokio::spawn(async move {
                let outcome = match proc_clone
                    .control(
                        json!({"subtype": "cancel_async_message", "message_uuid": uuid_owned}),
                        Some(&auth_clone),
                    )
                    .await
                {
                    Ok(reply)
                        if reply["cancelled"] == true
                            || reply["cliState"] == "exited"
                            || reply["cliExited"] == true =>
                    {
                        CancelAsyncOutcome::Released
                    }
                    Ok(reply) if reply["unknown"] == true || reply["refused"] == true => {
                        CancelAsyncOutcome::Uncertain
                    }
                    Ok(_) => {
                        // cancelled: false 且 CLI 仍存活说明已被 CLI 读取消费，保持待生效等待原生记录落盘，绝不退回。
                        CancelAsyncOutcome::Consumed
                    }
                    Err(_) => {
                        // 连接报错或超时均不算 CLI 已退出，先标为不确定，后续经唯一判断函数确认。
                        CancelAsyncOutcome::Uncertain
                    }
                };
                let _ = tx.send((sid, outcome));
            });
        }
        drop(cancel_tx);
        if !in_flight.is_empty() {
            tokio::task::yield_now().await;
            let deadline = tokio::time::Instant::now() + STOP_CANCEL_WAIT_BUDGET;
            while !in_flight.is_empty() {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    break;
                }
                match tokio::time::timeout(remaining, cancel_rx.recv()).await {
                    Ok(Some((sid, outcome))) => {
                        in_flight.remove(&sid);
                        match outcome {
                            CancelAsyncOutcome::Released => released_ids.push(sid),
                            CancelAsyncOutcome::Consumed => {}
                            CancelAsyncOutcome::Uncertain => uncertain_ids.push(sid),
                        }
                    }
                    Ok(None) | Err(_) => break,
                }
            }
        }
        let had_in_flight = !in_flight.is_empty();
        let mut pending_cancel_ids: Vec<String> = uncertain_ids.clone();
        pending_cancel_ids.extend(in_flight.iter().cloned());
        if !pending_cancel_ids.is_empty() {
            self.update_pending_steerings_flags(id, &pending_cancel_ids, None, Some(true))
                .await;
        }
        if had_in_flight {
            self.spawn_collect_late_cancel_results(id.to_owned(), in_flight.clone(), cancel_rx);
        }
        self.change(|saved| {
            if let Some(turn) = saved
                .conversations
                .get_mut(id)
                .and_then(|cur| cur.turns.last_mut())
                .filter(|t| t["status"] == "inProgress")
            {
                elves_protocol_types::TurnMut::new(turn).set_stop_requested(true);
            }
            Ok(())
        })
        .await?;
        let reply = match proc
            .control(json!({"subtype": "interrupt"}), Some(authorization))
            .await
        {
            Ok(reply) => reply,
            Err(err) => {
                // 阶段 0.6 返工（T10）：发中断报错时，先安排好已撤回和不确定引导的核对，再返回错误。
                self.update_pending_steerings_flags(id, &released_ids, Some(true), Some(false))
                    .await;
                if !released_ids.is_empty() || !uncertain_ids.is_empty() || had_in_flight {
                    self.spawn_verify_pending_steerings(id.to_owned());
                }
                return Err(err);
            }
        };
        // 原生 CLI 一直没有响应停止请求时，对端已强制结束它的进程（见 peer.rs 的 interrupt）；
        // 带回给网页，让用户知道这次停止是强制的，而不是静默成功。
        let forced = reply["forced"] == true;
        if !uncertain_ids.is_empty() || had_in_flight {
            let cli_exited = if forced || reply["cliState"] == "exited" {
                ClaudeCliState::Exited
            } else {
                self.check_cli_state_locked(id, false).await.0
            };
            match cli_exited {
                ClaudeCliState::Exited => {
                    released_ids.extend(uncertain_ids);
                    released_ids.extend(in_flight);
                }
                // R2：CLI 保持存活或状态未知时，均须交给后台核对循环重试未决定的 cancel_async_message 或继续探测宿主。
                ClaudeCliState::Unknown | ClaudeCliState::Alive => {
                    self.spawn_verify_pending_steerings(id.to_owned());
                }
            }
        }
        if !released_ids.is_empty() {
            let settled = self
                .reconcile_released_pending_steerings_locked(id, &released_ids, Some(proc))
                .await?;
            // 阶段 0.6（C7/M6）：前台单次原生同步失败时不放弃确认，交由后台按 350ms -> 5s 持续退避核对直到得出结局。
            if !settled {
                self.spawn_verify_pending_steerings(id.to_owned());
            }
        }
        Ok(forced)
    }

    async fn update_pending_steerings_flags(
        &self,
        id: &str,
        target_ids: &[String],
        set_released: Option<bool>,
        set_cancel_requested: Option<bool>,
    ) {
        if target_ids.is_empty() {
            return;
        }
        let _ = self
            .change(|saved| {
                if let Some(cur) = saved.conversations.get_mut(id) {
                    for ps in &mut cur.remote_queue.pending_steerings {
                        if target_ids.iter().any(|tid| tid == &ps.id) {
                            if let Some(val) = set_released {
                                ps.released = val;
                            }
                            if let Some(val) = set_cancel_requested {
                                ps.cancel_requested = val;
                            }
                        }
                    }
                }
                Ok(())
            })
            .await;
    }

    /// 阶段 0.6 返工（R2）：CLI 保持存活且存在 `cancel_requested && !released` 的待生效引导时，
    /// 先刷新一次原生记录，对仍未落盘的条目重发 `cancel_async_message` 得出明确结论（避免首撤 Uncertain 永久卡死）。
    /// 返回 `(新确认已释放的 ID 列表, 是否仍有 Uncertain 需继续退避重试)`。
    async fn retry_cancel_requested_while_alive(
        self: &Arc<Self>,
        id: &str,
        proc: Option<&Arc<Process>>,
    ) -> (Vec<String>, bool) {
        let Some(proc) = proc else {
            return (Vec::new(), true);
        };
        let _ = proc.control(json!({"subtype": "shared_sync"}), None).await;
        let to_retry: Vec<(String, String)> = self
            .saved
            .read_snapshot()
            .get(id)
            .map(|cur| {
                cur.remote_queue
                    .pending_steerings
                    .iter()
                    .filter(|ps| ps.cancel_requested && !ps.released)
                    .map(|ps| (ps.id.clone(), ps.native_uuid.clone()))
                    .collect()
            })
            .unwrap_or_default();
        if to_retry.is_empty() {
            return (Vec::new(), false);
        }
        let mut newly_released = Vec::new();
        let mut consumed = Vec::new();
        let mut still_uncertain = false;
        for (sid, native_uuid) in to_retry {
            if native_uuid.is_empty() {
                still_uncertain = true;
                continue;
            }
            let req = json!({"subtype": "cancel_async_message", "message_uuid": native_uuid});
            match tokio::time::timeout(Duration::from_secs(2), proc.control(req, None)).await {
                Ok(Ok(reply))
                    if reply["cancelled"] == true
                        || reply["cliState"] == "exited"
                        || reply["cliExited"] == true =>
                {
                    newly_released.push(sid);
                }
                Ok(Ok(reply)) if reply["unknown"] == true || reply["refused"] == true => {
                    still_uncertain = true;
                }
                Ok(Ok(_)) => {
                    consumed.push(sid);
                }
                Ok(Err(_)) | Err(_) => {
                    still_uncertain = true;
                }
            }
        }
        self.update_pending_steerings_flags(id, &newly_released, Some(true), Some(false))
            .await;
        self.update_pending_steerings_flags(id, &consumed, None, Some(false))
            .await;
        if !consumed.is_empty() {
            let _ = proc.control(json!({"subtype": "shared_sync"}), None).await;
        }
        (newly_released, still_uncertain)
    }

    /// 阶段 0.6 返工（T10）：收割停止前 1 秒预算内尚未返回的并发撤回请求回执，
    /// 一旦收到 `Released` 立即标记 `released` 并触发统一后台核对；收到 `Uncertain` 同样触发核对。
    fn spawn_collect_late_cancel_results(
        self: &Arc<Self>,
        id: String,
        mut pending_ids: HashSet<String>,
        mut rx: mpsc::UnboundedReceiver<(String, CancelAsyncOutcome)>,
    ) {
        let service = self.clone();
        tokio::spawn(async move {
            while !pending_ids.is_empty() {
                let Some((sid, outcome)) = rx.recv().await else {
                    break;
                };
                pending_ids.remove(&sid);
                match outcome {
                    CancelAsyncOutcome::Released => {
                        service
                            .update_pending_steerings_flags(&id, &[sid], Some(true), Some(false))
                            .await;
                        service.spawn_verify_pending_steerings(id.clone());
                    }
                    CancelAsyncOutcome::Uncertain => {
                        service
                            .update_pending_steerings_flags(&id, &[sid], None, Some(true))
                            .await;
                        service.spawn_verify_pending_steerings(id.clone());
                    }
                    CancelAsyncOutcome::Consumed => {
                        service
                            .update_pending_steerings_flags(&id, &[sid], None, Some(false))
                            .await;
                    }
                }
            }
            if !pending_ids.is_empty() {
                let leftover: Vec<String> = pending_ids.into_iter().collect();
                service
                    .update_pending_steerings_flags(&id, &leftover, None, Some(true))
                    .await;
                service.spawn_verify_pending_steerings(id);
            }
        });
    }

    /// 阶段 0.6 返工（T1）：启动按会话去重的后台待生效引导核实循环。
    /// 绝不把断线、重启、`sessionAlive == false` 当成 CLI 已退出：
    /// - 宿主仍在（Alive）：保持待生效，等 CLI 自己执行（仅核对先前显式 `released` 的项）；
    /// - 宿主明确回 `host_exit`（Exited）：完整读两遍原生记录，都没有才退回排队区；
    /// - 无法确认（Unknown）：隔 350 毫秒～5 秒再接一次宿主，不退回、不重发。
    /// 经由 `Pin<Box<dyn Future>>` 擦除具体异步状态机类型，避免 `apply_shared_snapshot -> spawn -> launch_io` 的递归类型环。
    pub(super) fn spawn_verify_pending_steerings(self: &Arc<Self>, id: String) {
        if id.is_empty() || !self.accepting() {
            return;
        }
        {
            let mut active = self
                .pending_steering_verifiers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(rerun) = active.get_mut(&id) {
                *rerun = true;
                return;
            }
            active.insert(id.clone(), false);
        }
        let service = self.clone();
        let fut: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
            Box::pin(async move {
                struct VerifierGuard {
                    service: Arc<Claude>,
                    id: String,
                }
                impl Drop for VerifierGuard {
                    fn drop(&mut self) {
                        self.service
                            .pending_steering_verifiers
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&self.id);
                    }
                }
                let _guard = VerifierGuard {
                    service: service.clone(),
                    id: id.clone(),
                };
                loop {
                    service.verify_pending_steerings_background(&id).await;
                    let rerun = {
                        let mut active = service
                            .pending_steering_verifiers
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        if active.get(&id).copied() == Some(true) {
                            active.insert(id.clone(), false);
                            true
                        } else {
                            active.remove(&id);
                            false
                        }
                    };
                    if !rerun || !service.accepting() {
                        break;
                    }
                }
            });
        tokio::spawn(fut);
    }

    async fn verify_pending_steerings_background(self: &Arc<Self>, id: &str) {
        if !self.accepting() {
            return;
        }
        let mut backoff = Duration::from_millis(350);
        let max_backoff = Duration::from_millis(5_000);
        let retry_delay = |cur: Duration| {
            let interval = self.steering_recheck_interval();
            if interval < Duration::from_millis(350) {
                interval.max(Duration::from_millis(20))
            } else {
                cur
            }
        };
        while self.accepting() {
            let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
                tokio::time::sleep(retry_delay(backoff)).await;
                backoff = (backoff * 2).min(max_backoff);
                continue;
            };
            let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
            let _guard = lock.lock().await;
            let Ok(cur) = self.conversation(id).await else {
                return;
            };
            if cur.remote_queue.pending_steerings.is_empty() {
                return;
            }
            let released_ids: Vec<String> = cur
                .remote_queue
                .pending_steerings
                .iter()
                .filter(|ps| ps.released)
                .map(|ps| ps.id.clone())
                .collect();
            let unreleased_ids: Vec<String> = cur
                .remote_queue
                .pending_steerings
                .iter()
                .filter(|ps| !ps.released)
                .map(|ps| ps.id.clone())
                .collect();

            let (target_ids, proc, keep_polling_unknown) = if unreleased_ids.is_empty() {
                let proc = self
                    .processes
                    .lock()
                    .await
                    .get(id)
                    .filter(|p| p.channel.live.load(Ordering::Acquire))
                    .cloned();
                (released_ids, proc, false)
            } else {
                // OPT-046（1-b4）：后台待生效引导退避重试前必须前置 RequireRunning，
                // 停机 WSL 绝不唤醒，保持待生效等待后续唤醒或用户显式交互再核实。
                if !cur.config.is_local()
                    && self
                        .check_wsl_wake(&cur.config, crate::wsl_gateway::WakePolicy::RequireRunning)
                        .await
                        .is_err()
                {
                    drop(_guard);
                    drop(_lifecycle);
                    tokio::time::sleep(retry_delay(backoff)).await;
                    backoff = (backoff * 2).min(max_backoff);
                    continue;
                }
                let (cli_state, proc) = self.check_cli_state_locked(id, true).await;
                match cli_state {
                    ClaudeCliState::Alive => {
                        // 宿主仍在运行：未要求撤回的引导保持待生效，绝不退回或重发；
                        // 对此前停止时因 Uncertain 标记了 cancel_requested 的引导重发撤回以得出明确结论（R2）。
                        let (newly_released, still_uncertain) = self
                            .retry_cancel_requested_while_alive(id, proc.as_ref())
                            .await;
                        let mut targets = released_ids;
                        targets.extend(newly_released);
                        if targets.is_empty() && !still_uncertain {
                            return;
                        }
                        (targets, proc, still_uncertain)
                    }
                    ClaudeCliState::Exited => {
                        // 宿主经 attach_only 明确返回 host_exit：所有待生效引导执行两遍原生核对，两遍都没有才退回排队区。
                        let mut all_ids = released_ids;
                        all_ids.extend(unreleased_ids);
                        (all_ids, proc, false)
                    }
                    ClaudeCliState::Unknown => {
                        // 证据未拿到：仅可尝试核对先前已显式撤回（released）的项，其余保持待生效，按 350ms -> 5s 再探测宿主。
                        (released_ids, proc, true)
                    }
                }
            };

            let reconciled = if target_ids.is_empty() {
                Ok(false)
            } else {
                self.reconcile_released_pending_steerings_locked(id, &target_ids, proc.as_ref())
                    .await
            };
            if !keep_polling_unknown && matches!(reconciled, Ok(true)) {
                return;
            }
            drop(_guard);
            drop(_lifecycle);
            tokio::time::sleep(retry_delay(backoff)).await;
            backoff = (backoff * 2).min(max_backoff);
        }
    }

    /// 按阶段 0.6 第 2.1 节，在 CLI 已释放引导后间隔 `steering_recheck_interval`（默认 1 秒）核对两遍原生记录：
    /// - 任一遍命中原生记录：确认生效，不退回；
    /// - 两遍均未命中且无“疑似是它”：移出待生效与正文，退回排队区原位标“已暂停”；
    /// - 命中“疑似是它”：退回排队区原位标“待核对”（`outcome-unknown`），绝不自动重发；
    /// - 返回 `Ok(false)` 表示原生同步临时失败，调用方应交由后台按 350ms -> 5s 退避持续重试。
    pub(super) async fn reconcile_released_pending_steerings_locked(
        self: &Arc<Self>,
        id: &str,
        target_ids: &[String],
        process: Option<&Arc<Process>>,
    ) -> anyhow::Result<bool> {
        let active_targets: Vec<String> = self
            .change(|saved| {
                let Some(cur) = saved.conversations.get_mut(id) else {
                    return Ok(Vec::new());
                };
                let mut claimed = Vec::new();
                for ps in &mut cur.remote_queue.pending_steerings {
                    if target_ids.iter().any(|tid| tid == &ps.id) {
                        ps.released = true;
                        ps.cancel_requested = false;
                        if !ps.verifying_cancel {
                            ps.verifying_cancel = true;
                            claimed.push(ps.id.clone());
                        }
                    }
                }
                Ok(claimed)
            })
            .await?;
        if active_targets.is_empty() {
            return Ok(true);
        }
        // 第 1 遍完整刷新原生记录。
        if !self.sync_native_for_steering_check(id, process).await {
            self.clear_verifying_cancel_flags(id, &active_targets).await;
            return Ok(false);
        }
        let remaining = match self
            .prune_confirmed_pending_targets(id, &active_targets)
            .await
        {
            Ok(rem) => rem,
            Err(_) => {
                // OPT-055（R2-3）：第 1 遍遇 Syncing 或瞬时读库失败时必须清零 `verifying_cancel` 互斥标记并返回 `Ok(false)`，
                // 严禁 `?` 提前退出导致 `verifying_cancel` 永久锁死为 true 阻断外层后台重试循环。
                self.clear_verifying_cancel_flags(id, &active_targets).await;
                return Ok(false);
            }
        };
        if remaining.is_empty() {
            return Ok(true);
        }
        // 按 2.1 节间隔 1 秒（单测可注入短间隔）做第 2 遍核对，捕捉晚落盘的原生记录。
        tokio::time::sleep(self.steering_recheck_interval()).await;
        if !self.sync_native_for_steering_check(id, process).await {
            self.clear_verifying_cancel_flags(id, &remaining).await;
            return Ok(false);
        }
        let mut cold_page = match self.load_cold_recent_page_if_pending(id, &remaining).await {
            Ok(page) => page,
            Err(_) => {
                // 无法读取权威历史时严禁基于空切片误退已生效引导或广播空 `turnIds: []`。
                self.clear_verifying_cancel_flags(id, &remaining).await;
                return Ok(false);
            }
        };
        let mut history_push = None;
        let mut abandoned_uuids = Vec::new();
        for attempt in 0..2 {
            let outcome = self
                .change(|saved| {
                    // 先经只读引用检测热转冷 TOCTOU，避免无变更重试白增 `Conversations.rev`。
                    if let Some(cur_ro) = saved.conversations.get(id) {
                        let loaded = cur_ro.turns.loaded_arc();
                        let has_pending = remaining
                            .iter()
                            .any(|tid| cur_ro.remote_queue.pending_steering(tid).is_some());
                        if loaded.is_none() && cold_page.is_none() && has_pending {
                            return Ok(None);
                        }
                    } else {
                        return Ok(Some((None, Vec::new())));
                    }
                    let Some(cur) = saved.conversations.get_mut(id) else {
                        return Ok(Some((None, Vec::new())));
                    };
                    let loaded = cur.turns.loaded_arc();
                    let mut changed = false;
                    let mut abandoned = Vec::new();
                    for tid in &remaining {
                        let Some(ps) = cur.remote_queue.pending_steering(tid).cloned() else {
                            continue;
                        };
                        let expected_text = ps.payload["prompt"].as_str().unwrap_or("");
                        let verdict = Self::match_pending_steering_in_turns(
                            &ps,
                            Some(expected_text),
                            loaded.as_ref(),
                            cold_page.as_ref(),
                            &cur.native_clients,
                        );
                        match verdict {
                            NativeMessageMatch::Confirmed => {
                                // OPT-058 第 2 轮 MUST-1（出口 ②）：释放核对确认原生已落盘，固化暂存批次至 `staged_batches`。
                                cur.record_staged_batches_from_payload(
                                    &self.directory,
                                    &ps.payload,
                                    Some(ps.device_id.as_str()),
                                );
                                cur.remote_queue
                                    .pending_steerings
                                    .retain(|entry| entry.id != ps.id);
                                cur.remote_queue.revision += 1;
                                changed = true;
                            }
                            NativeMessageMatch::Ambiguous | NativeMessageMatch::NotFound => {
                                let ambiguous = verdict == NativeMessageMatch::Ambiguous;
                                if let Some(removed) = cur
                                    .remote_queue
                                    .return_pending_steering_to_queue(&ps.id, ambiguous)
                                {
                                    cur.queued_messages
                                        .retain(|m| m["clientUserMessageId"] != removed.id);
                                    if !removed.native_uuid.is_empty() {
                                        abandoned.push(removed.native_uuid);
                                    }
                                    changed = true;
                                }
                            }
                        }
                    }
                    let push = changed.then(|| {
                        self.build_steering_history_update_params(
                            cur,
                            loaded.is_some(),
                            cold_page.as_ref(),
                        )
                    });
                    Ok(Some((push, abandoned)))
                })
                .await?;
            match outcome {
                Some((push, abandoned)) => {
                    history_push = push;
                    abandoned_uuids = abandoned;
                    break;
                }
                None if attempt == 0 => match self.load_cold_recent_page(id, 20, true).await {
                    Ok(page) => cold_page = Some(page),
                    Err(_) => {
                        self.clear_verifying_cancel_flags(id, &remaining).await;
                        return Ok(false);
                    }
                },
                None => {
                    self.clear_verifying_cancel_flags(id, &remaining).await;
                    return Ok(false);
                }
            }
        }
        for uuid in abandoned_uuids {
            if let Some(proc) = process.filter(|p| p.channel.live.load(Ordering::Acquire)) {
                let _ = proc
                    .control(json!({"subtype": "abandon_pending", "uuid": uuid}), None)
                    .await;
            }
        }
        if let Some(params) = history_push {
            self.publish(json!({"method": "claude/history/updated", "params": params}));
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        }
        Ok(true)
    }

    async fn clear_verifying_cancel_flags(&self, id: &str, targets: &[String]) {
        let _ = self
            .change(|saved| {
                if let Some(cur) = saved.conversations.get_mut(id) {
                    for ps in &mut cur.remote_queue.pending_steerings {
                        if targets.iter().any(|tid| tid == &ps.id) {
                            ps.verifying_cancel = false;
                        }
                    }
                }
                Ok(())
            })
            .await;
    }

    pub(super) async fn prune_confirmed_pending_targets(
        &self,
        id: &str,
        targets: &[String],
    ) -> anyhow::Result<Vec<String>> {
        let mut cold_page = self.load_cold_recent_page_if_pending(id, targets).await?;
        let mut remaining = Vec::new();
        let mut history_push = None;
        for attempt in 0..2 {
            let outcome = self
                .change(|saved| {
                    if let Some(cur_ro) = saved.conversations.get(id) {
                        let loaded = cur_ro.turns.loaded_arc();
                        let has_pending = targets
                            .iter()
                            .any(|tid| cur_ro.remote_queue.pending_steering(tid).is_some());
                        if loaded.is_none() && cold_page.is_none() && has_pending {
                            return Ok(None);
                        }
                    } else {
                        return Ok(Some((Vec::new(), None)));
                    }
                    let Some(cur) = saved.conversations.get_mut(id) else {
                        return Ok(Some((Vec::new(), None)));
                    };
                    let loaded = cur.turns.loaded_arc();
                    let mut rem = Vec::new();
                    let mut confirmed_ids = Vec::new();
                    for tid in targets {
                        let Some(ps) = cur.remote_queue.pending_steering(tid) else {
                            continue;
                        };
                        let matched = Self::match_pending_steering_in_turns(
                            ps,
                            None,
                            loaded.as_ref(),
                            cold_page.as_ref(),
                            &cur.native_clients,
                        ) == NativeMessageMatch::Confirmed;
                        if matched {
                            confirmed_ids.push(tid.clone());
                        } else {
                            rem.push(tid.clone());
                        }
                    }
                    let push = if !confirmed_ids.is_empty() {
                        // OPT-058 第 2 轮 MUST-1（出口 ③）：定向核销已确认原生引导前，先将其暂存批次固化至 `staged_batches`。
                        let confirmed_payloads: Vec<(Value, String)> = cur
                            .remote_queue
                            .pending_steerings
                            .iter()
                            .filter(|ps| confirmed_ids.iter().any(|cid| cid == &ps.id))
                            .map(|ps| (ps.payload.clone(), ps.device_id.clone()))
                            .collect();
                        for (payload, device_id) in &confirmed_payloads {
                            cur.record_staged_batches_from_payload(
                                &self.directory,
                                payload,
                                Some(device_id.as_str()),
                            );
                        }
                        cur.remote_queue
                            .pending_steerings
                            .retain(|ps| !confirmed_ids.iter().any(|cid| cid == &ps.id));
                        cur.remote_queue.revision += 1;
                        Some(self.build_steering_history_update_params(
                            cur,
                            loaded.is_some(),
                            cold_page.as_ref(),
                        ))
                    } else {
                        None
                    };
                    Ok(Some((rem, push)))
                })
                .await?;
            match outcome {
                Some((rem, push)) => {
                    remaining = rem;
                    history_push = push;
                    break;
                }
                None if attempt == 0 => {
                    cold_page = Some(self.load_cold_recent_page(id, 20, true).await?);
                }
                None => anyhow::bail!("Claude 会话 {id} 核销待生效引导期间并发驱逐重试耗尽"),
            }
        }
        if let Some(params) = history_push {
            self.publish(json!({"method": "claude/history/updated", "params": params}));
        }
        Ok(remaining)
    }

    async fn sync_native_for_steering_check(
        self: &Arc<Self>,
        id: &str,
        process: Option<&Arc<Process>>,
    ) -> bool {
        if let Some(proc) = process.filter(|p| p.channel.live.load(Ordering::Acquire)) {
            return proc
                .control(json!({"subtype": "shared_sync"}), None)
                .await
                .is_ok();
        }
        let Ok(c) = self.conversation(id).await else {
            return false;
        };
        if !c.config.is_local()
            && self
                .check_wsl_wake(&c.config, crate::wsl_gateway::WakePolicy::RequireRunning)
                .await
                .is_err()
        {
            return false;
        }
        let Ok(reader) = self.native_fast_reader(&c.config).await else {
            return false;
        };
        let mut pending = c.queued_messages.clone();
        pending.extend(c.remote_queue.native_intents());
        let Ok(frame) = reader
            .control(
                json!({
                    "subtype": "read_history",
                    "native_id": c.native_id,
                    "clients": c.native_clients,
                    "pending": pending,
                    "model": c.model,
                    "native_control": c.native_control,
                }),
                None,
            )
            .await
        else {
            return false;
        };
        self.apply_shared_snapshot(
            id,
            &format!("native-history-{}", c.native_id),
            &frame,
            json!({}),
            false,
        )
        .await
        .is_ok()
    }

    async fn try_lock_auto_send_candidate(
        &self,
        id: &str,
    ) -> Option<(tokio::sync::OwnedMutexGuard<()>, Conversation)> {
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let guard = lock.try_lock_owned().ok()?;
        let c = self.conversation(id).await.ok()?;
        c.can_auto_send().then_some((guard, c))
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
        let mut passivated_to_activate: Vec<String> = Vec::new();
        for id in candidates {
            let Some((_guard, c)) = self.try_lock_auto_send_candidate(&id).await else {
                continue;
            };
            let process = self
                .processes
                .lock()
                .await
                .get(&id)
                .filter(|p| {
                    p.channel.live.load(Ordering::Acquire) && self.has_open_process_writer(p)
                })
                .cloned();
            let Some(process) = process else {
                // OPT-046（1-b4）：禁止在持有 lifecycle_gate.read() 期间 await 长耗时 spawn（会阻塞 release() 关停），
                // 先记录待激活 ID，释放读锁后再按 RequireRunning 锁内激活并同步本代快照，由下一拍安全投递。
                passivated_to_activate.push(id);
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
        drop(_lifecycle);

        // 释放 lifecycle_gate.read() 后再激活已钝化的待排空会话，确保 release() 关停不被长耗时 spawn 阻塞。
        for id in passivated_to_activate {
            if !self.accepting() {
                break;
            }
            let Some((_guard, c)) = self.try_lock_auto_send_candidate(&id).await else {
                continue;
            };
            if !c.config.is_local()
                && self
                    .check_wsl_wake(&c.config, crate::wsl_gateway::WakePolicy::RequireRunning)
                    .await
                    .is_err()
            {
                continue;
            }
            let activated = tokio::select! {
                _ = self.shutdown_notify.notified() => break,
                res = self.ensure_active_process_locked(
                    &id,
                    &c,
                    crate::wsl_gateway::WakeReason::ActiveSessionRecovery,
                ) => res,
            };
            if let Ok((proc, _)) = activated {
                if !self.accepting() {
                    self.graceful_shutdown_process(&proc, Duration::from_secs(1))
                        .await;
                    break;
                }
                let _ = proc.control(json!({"subtype":"shared_sync"}), None).await;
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
                        if let Ok((process, _)) = service
                            .ensure_active_process_locked(
                                &thread_id,
                                &latest,
                                crate::wsl_gateway::WakeReason::UserSendOrCreate,
                            )
                            .await
                        {
                            drop(_guard);
                            let _ = process
                                .control(json!({"subtype":"shared_sync"}), None)
                                .await;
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

fn capture_steer_restore_before_ids(
    messages: &[Message],
    message_id: &str,
    steer: bool,
) -> Vec<String> {
    if !steer {
        return Vec::new();
    }
    let Some(pos) = messages.iter().position(|m| m.id == message_id) else {
        return Vec::new();
    };
    let slice = if messages[pos].direct {
        messages
    } else {
        &messages[pos + 1..]
    };
    slice
        .iter()
        .filter(|m| m.id != message_id && !m.direct && m.state != "editing")
        .map(|m| m.id.clone())
        .collect()
}

struct DispatchOutcomeContext<'a> {
    state_dir: &'a Path,
    epoch: &'a str,
    message: &'a Message,
    steer: bool,
    remove_if_unsent: bool,
    deferred: bool,
    manual_version_recovery: bool,
    not_sent: bool,
    restricted_steer_reject: bool,
    steer_rollback: Option<&'a SteerAdmissionRollback>,
    edit_settings: Option<&'a (String, String)>,
    prepared_display_content: &'a Value,
    dispatched_at_ms: u64,
    result: &'a anyhow::Result<Value>,
}

/// 将 `dispatch_remote_with_steer_restore` 的投递结果原子写入会话队列与待生效引导列表，
/// 返回 `(是否需主动补推 claude/history/updated, 交付时刻 sentAtMs, 当前是否仍处待生效态)`。
fn apply_dispatch_result_to_conversation(
    c: &mut Conversation,
    ctx: DispatchOutcomeContext<'_>,
) -> (Option<Value>, u64, bool) {
    let DispatchOutcomeContext {
        state_dir,
        epoch,
        message,
        steer,
        remove_if_unsent,
        deferred,
        manual_version_recovery,
        not_sent,
        restricted_steer_reject,
        steer_rollback,
        edit_settings,
        prepared_display_content,
        dispatched_at_ms,
        result,
    } = ctx;
    let mut pending_history_push = None;
    let mut receipt_sent_at_ms = dispatched_at_ms;
    let mut is_pending_steering = false;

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
                    |item| !item.direct && !matches!(item.state.as_str(), "sending" | "unknown"),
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
    } else if let Ok(send_reply) = result {
        if message.compact {
            c.remote_queue.awaiting_compaction = send_reply["nativeCommand"]["id"]
                .as_str()
                .map(str::to_owned);
            c.remote_queue.observe_compaction(&c.native_control);
        }
        if let Some((model, effort)) = edit_settings {
            c.model = model.clone();
            c.effort = effort.clone();
        }
        if !message.compact {
            // 用户要求（OPT-017）：Claude 共享会话普通发送/编辑重发/队列出队/引导确认投递后清除未读。
            c.unread = false;
        }
        let stored_intent_uuid = c
            .remote_queue
            .messages
            .iter()
            .find(|m| m.id == message.id)
            .and_then(|m| m.native_intent.as_ref())
            .and_then(|v| elves_protocol_types::LocalIntentRef::new(v).native_uuid())
            .map(str::to_owned);
        c.remote_queue.messages.retain(|m| m.id != message.id);
        c.remote_queue
            .accepted
            .insert(message.id.clone(), fingerprint(&message.payload));
        let native_uuid = send_reply["nativeUuid"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or(stored_intent_uuid)
            .unwrap_or_default();
        receipt_sent_at_ms = send_reply["sentAtMs"]
            .as_u64()
            .filter(|&ms| ms > 0)
            .unwrap_or(dispatched_at_ms);
        // 阶段 0.6（0.6-3）：引导已被 CLI 接收且尚未出现在原生记录中时，记入待生效引导并准备补推历史更新。
        if steer && !message.compact && message.native_edit.is_none() {
            let already_native = find_native_claude_message(
                &message.id,
                (!native_uuid.is_empty()).then_some(native_uuid.as_str()),
                None,
                receipt_sent_at_ms,
                c.turns.as_arcs(),
                &c.native_clients,
                None,
            ) == NativeMessageMatch::Confirmed;
            if !already_native {
                let (changed, effective_sent_at_ms) =
                    c.remote_queue.upsert_pending_steering(PendingSteering {
                        id: message.id.clone(),
                        native_uuid,
                        payload: message.payload.clone(),
                        display_content: if prepared_display_content.is_array() {
                            prepared_display_content.clone()
                        } else {
                            display_content_from_raw(&Value::Null, &message.payload)
                        },
                        created_at: message.created_at,
                        sent_at_ms: receipt_sent_at_ms,
                        device_id: message.device_id.clone(),
                        key_id: message.key_id.clone(),
                        restore_before_ids: message.restore_before_ids.clone(),
                        verifying_cancel: false,
                        released: false,
                        cancel_requested: false,
                    });
                receipt_sent_at_ms = effective_sent_at_ms;
                is_pending_steering = true;
                c.queued_messages
                    .retain(|m| m["clientUserMessageId"] != message.id);
                if changed {
                    pending_history_push =
                        Some(c.build_history_update_params(epoch, now_ms(), true, &[], false));
                }
            }
        }
        // OPT-058 第 2 轮 MUST-1：普通非引导消息或已命中原生记录的引导立即固化进 `c.staged_batches`；
        // 转入 `PendingSteering` 的引导驻留期已由持久化 `c.remote_queue` 保护，推迟到原生 Confirmed 接替再写入。
        if !is_pending_steering {
            c.record_staged_batches_from_payload(
                state_dir,
                &message.payload,
                Some(message.device_id.as_str()),
            );
        }
    } else if not_sent && remove_if_unsent {
        // 明确未投递的新消息回到原输入框；已有待发消息的重试失败和送达未知仍保留原有核对机制。
        c.remote_queue.messages.retain(|m| m.id != message.id);
        if c.remote_queue.awaiting_turn.as_deref() == Some(message.id.as_str()) {
            c.remote_queue.awaiting_turn = None;
        }
    } else if restricted_steer_reject {
        // 架构收敛（OPT-003 方案 B / R3-3）：经由 RemoteQueue::rollback_restricted_steer 完整还原
        // 目标项、兄弟项（含 reason）、编辑草稿 original 与队列门禁，绝不清空前序 awaiting_turn 或误暂停整队。
        if let Some(rollback) = steer_rollback {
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
    if (message.compact || !remove_if_unsent) && result.is_err() && !restricted_steer_reject {
        // 队列消息投递失败或结果待核对时暂停整个队列，防止后续排队项跳过出错项继续发送。
        c.remote_queue.pause();
    }
    c.remote_queue.revision += 1;
    c.remote_queue.compact();
    (
        pending_history_push,
        receipt_sent_at_ms,
        is_pending_steering,
    )
}

#[cfg(test)]
pub(crate) fn apply_dispatch_result_to_conversation_for_test(
    state_dir: &Path,
    c: &mut Conversation,
    message: &Message,
    result: &anyhow::Result<Value>,
) -> (Option<Value>, u64, bool) {
    let not_sent = result
        .as_ref()
        .err()
        .is_some_and(crate::service_transport::is_confirmed_not_sent);
    apply_dispatch_result_to_conversation(
        c,
        DispatchOutcomeContext {
            state_dir,
            epoch: "test-epoch",
            message,
            steer: message.steer,
            remove_if_unsent: message.direct,
            deferred: false,
            manual_version_recovery: false,
            not_sent,
            restricted_steer_reject: false,
            steer_rollback: None,
            edit_settings: None,
            prepared_display_content: &Value::Null,
            dispatched_at_ms: 1,
            result,
        },
    )
}

#[cfg(test)]
mod staged_steering_tests {
    use super::*;
    use crate::session_deletion::{self as permanent, Record};

    async fn resolve_staged_image_payload(
        dir: &Path,
        auth: &HarnessAuthorization,
        file_name: &str,
        prompt: &str,
    ) -> (
        crate::input_files::StagedBatchKey,
        std::path::PathBuf,
        std::path::PathBuf,
        Value,
    ) {
        let png = crate::tests::encode_solid_rgb_png(24, 24);
        let (key, batch_dir, img_path) =
            crate::input_files::stage_file_batch_for_test(dir, &auth.device.id, file_name, &png);
        let mut payload = json!({
            "clientUserMessageId": uuid::Uuid::new_v4().to_string(),
            "prompt": prompt,
            "images": [{
                "name": file_name,
                "mime": "image/png",
                "size": png.len(),
                "staged": { "id": key.batch_id, "index": 0, "entries": 1 }
            }]
        });
        crate::desktop_images::resolve(dir.to_path_buf(), &mut payload, auth)
            .await
            .unwrap();
        (key, batch_dir, img_path, payload)
    }

    fn make_delete_record(tid: &str, nid: &str) -> Record {
        let cfg = WslConfig {
            distribution: String::new(),
            user: String::new(),
            executable: "C:/bin/claude.exe".into(),
        };
        Record {
            thread_id: tid.to_owned(),
            instance_id: cfg.instance_id(),
            thread_ids: vec![tid.to_owned()],
            native_ids: vec![nid.to_owned()],
            device_id: "dev".into(),
            request_id: Some("req-steer-staged".into()),
            state: "deleted".into(),
            plan: Value::Null,
            environment: serde_json::to_value(&cfg).unwrap(),
            payload_hash: "0".repeat(64),
            deferred_at_ms: None,
            deferred_blocked_logged: false,
            root_native_ids: vec![nid.to_owned()],
            deferred_step_counts: std::collections::BTreeMap::new(),
        }
    }

    #[tokio::test]
    async fn claude_steering_recalled_to_draft_before_native_confirm_preserves_staged_on_delete() {
        let (dir, auth) = crate::tests::service_dispatch_fixture().await;
        let controller = auth.controller.clone();
        let claude = controller.engines.claude().clone();
        let device_id = auth.device.id.clone();

        let (batch_key, batch_dir, img_path, payload) =
            resolve_staged_image_payload(dir.path(), &auth, "steer-draft.png", "引导待撤回截图")
                .await;
        let msg_id = payload["clientUserMessageId"].as_str().unwrap().to_owned();
        let nid = uuid::Uuid::new_v4().to_string();
        let tid = format!("claude-{nid}");
        claude
            .test_create_conversation_and_save(
                &tid,
                &nid,
                "claude-steer-recall",
                json!({"id": "t0", "status": "completed", "items": []}),
            )
            .await
            .unwrap();

        let steer_msg: Message = serde_json::from_value(json!({
            "id": msg_id,
            "payload": payload,
            "createdAt": 10,
            "deviceId": device_id,
            "keyId": "k1",
            "state": "sending",
            "direct": true,
            "steer": true
        }))
        .unwrap();
        let ok_reply: anyhow::Result<Value> =
            Ok(json!({"nativeUuid": "u-steer-pending-1", "sentAtMs": 20}));

        // 1) 引导被 CLI 缓冲接收但尚未落盘原生（!already_native）：进入 PendingSteering，绝不得提前写入 c.staged_batches。
        claude
            .change(|saved| {
                let c = saved.conversations.get_mut(&tid).unwrap();
                c.shared = true;
                c.remote_queue.messages.push(steer_msg.clone());
                let (_, _, is_pending) = apply_dispatch_result_to_conversation_for_test(
                    dir.path(),
                    c,
                    &steer_msg,
                    &ok_reply,
                );
                assert!(is_pending, "尚未落盘原生的引导必须转入 PendingSteering");
                assert!(
                    c.staged_batches.is_empty(),
                    "未落盘原生的 PendingSteering 绝不得提前固化进 c.staged_batches"
                );
                assert!(c.remote_queue.pending_steering(&msg_id).is_some());
                Ok(())
            })
            .await
            .unwrap();

        // 2) PendingSteering 驻留期间仍受 c.remote_queue 保护，超 24h 孤儿清扫不得误删。
        let fake_now = std::time::SystemTime::now() + std::time::Duration::from_secs(48 * 3600);
        let sweep = crate::input_files::sweep_expired_orphan_staged_batches(
            &controller,
            std::time::Duration::from_secs(24 * 3600),
            fake_now,
        )
        .await;
        assert!(sweep.aborted_reason.is_none());
        assert!(
            batch_dir.exists(),
            "PendingSteering 驻留期间批次必须受 c.remote_queue 保护"
        );

        // 3) 停止撤回退回排队区 -> 同设备 restage_queued_draft 原地复用同一 batch_S 并移出队列 -> 永久删除原会话。
        let recalled_payload = claude
            .change(|saved| {
                let c = saved.conversations.get_mut(&tid).unwrap();
                assert!(
                    c.remote_queue
                        .return_pending_steering_to_queue(&msg_id, false)
                        .is_some()
                );
                let queued = c.remote_queue.messages.remove(0);
                Ok(queued.payload)
            })
            .await
            .unwrap();
        let restaged =
            crate::input_files::restage_queued_draft(dir.path(), &device_id, &recalled_payload)
                .unwrap();
        assert_eq!(
            restaged.draft["images"][0]["staged"]["id"].as_str(),
            Some(batch_key.batch_id.as_str()),
            "同设备取回草稿原地复用原 batch_S"
        );
        assert!(
            claude
                .saved
                .read_snapshot()
                .get(&tid)
                .unwrap()
                .staged_batches
                .is_empty()
        );

        let rec = make_delete_record(&tid, &nid);
        assert!(<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await);
        assert!(
            img_path.is_file() && batch_dir.exists(),
            "引导撤回并取回草稿后永久删除原会话，编辑框草稿复用的 <batch_S> 磁盘原图必须 100% 保留不误删"
        );
    }

    #[tokio::test]
    async fn claude_steering_confirmed_by_native_via_all_three_exits_purges_staged_on_delete() {
        let (dir, auth) = crate::tests::service_dispatch_fixture().await;
        let controller = auth.controller.clone();
        let claude = controller.engines.claude().clone();
        let device_id = auth.device.id.clone();

        let (k1, dir1, _, p1) =
            resolve_staged_image_payload(dir.path(), &auth, "steer-e1.png", "出口一接替").await;
        let (k2, dir2, _, p2) =
            resolve_staged_image_payload(dir.path(), &auth, "steer-e2.png", "出口二接替").await;
        let (k3, dir3, _, p3) =
            resolve_staged_image_payload(dir.path(), &auth, "steer-e3.png", "出口三接替").await;

        let id1 = p1["clientUserMessageId"].as_str().unwrap().to_owned();
        let id2 = p2["clientUserMessageId"].as_str().unwrap().to_owned();
        let id3 = p3["clientUserMessageId"].as_str().unwrap().to_owned();
        let nid = uuid::Uuid::new_v4().to_string();
        let tid = format!("claude-{nid}");
        claude
            .test_create_conversation_and_save(
                &tid,
                &nid,
                "claude-steer-confirmed",
                json!({"id": "t0", "status": "completed", "items": []}),
            )
            .await
            .unwrap();

        // 1) 出口 ①：先经 apply_shared_snapshot 将发送中引导转入 PendingSteering（未固化），
        //    再经原生 JSONL 到达由 reconcile_inner 出口 ① 确认接替并固化 k1。
        let m1: Message = serde_json::from_value(json!({
            "id": id1,
            "payload": p1,
            "createdAt": 1,
            "deviceId": device_id,
            "keyId": "k1",
            "state": "sending",
            "direct": true,
            "steer": true
        }))
        .unwrap();
        claude
            .change(|saved| {
                let c = saved.conversations.get_mut(&tid).unwrap();
                c.shared = true;
                c.remote_queue.messages.push(m1.clone());
                Ok(())
            })
            .await
            .unwrap();
        let snap_pending = json!({
            "type": "shared_snapshot",
            "native_id": nid,
            "job_id": "",
            "clients": {},
            "native_status": { "tempo": "running" },
            "pending": [{
                "clientUserMessageId": id1,
                "deliveryConfirmed": true,
                "nativeUuid": "u-native-e1",
                "content": [{ "type": "text", "text": "出口一接替" }]
            }],
            "messages": []
        });
        claude
            .apply_shared_snapshot(&tid, "gen-e1-a", &snap_pending, json!({}), false)
            .await
            .unwrap();
        assert!(
            claude
                .saved
                .read_snapshot()
                .get(&tid)
                .unwrap()
                .staged_batches
                .is_empty(),
            "reconcile_inner 转入 PendingSteering 时绝不得提前写入 c.staged_batches"
        );
        let snap_confirmed = json!({
            "type": "shared_snapshot",
            "native_id": nid,
            "job_id": "",
            "clients": { "u-native-e1": id1 },
            "native_status": { "tempo": "idle" },
            "pending": [],
            "messages": [{
                "uuid": "u-native-e1",
                "type": "user",
                "message": { "role": "user", "content": [{ "type": "text", "text": "出口一接替" }] }
            }]
        });
        claude
            .apply_shared_snapshot(&tid, "gen-e1-b", &snap_confirmed, json!({}), false)
            .await
            .unwrap();
        assert!(
            claude
                .saved
                .read_snapshot()
                .get(&tid)
                .unwrap()
                .staged_batches
                .contains(&k1),
            "出口 ①（reconcile_inner Confirmed）必须将 k1 固化进 staged_batches"
        );

        // 2) 出口 ②（reconcile_released_pending_steerings_locked 第 2 遍晚到确认）
        //    与出口 ③（prune_confirmed_pending_targets 直接核销），两条出口互不遮挡、各自独立命中。
        let make_ps = |id: &str, nuuid: &str, payload: &Value| PendingSteering {
            id: id.to_owned(),
            native_uuid: nuuid.to_owned(),
            payload: payload.clone(),
            display_content: json!([]),
            created_at: 2,
            sent_at_ms: 2,
            device_id: device_id.clone(),
            key_id: "k1".into(),
            restore_before_ids: Vec::new(),
            verifying_cancel: false,
            released: true,
            cancel_requested: false,
        };
        claude
            .change(|saved| {
                let c = saved.conversations.get_mut(&tid).unwrap();
                // 仅提前让 id3 命中原生以单独测出口 ③；id2 等第 2 次 shared_sync 才写入 native_clients 以精准命中出口 ②。
                c.native_clients.insert("u-native-e3".into(), id3.clone());
                c.turns.push(json!({
                    "id": id3,
                    "status": "completed",
                    "items": [{ "id": "u-native-e3", "type": "userMessage", "content": [{"type":"text","text":"出口三接替"}] }]
                }));
                let _ = c
                    .remote_queue
                    .upsert_pending_steering(make_ps(&id2, "u-native-e2", &p2));
                let _ = c
                    .remote_queue
                    .upsert_pending_steering(make_ps(&id3, "u-native-e3", &p3));
                Ok(())
            })
            .await
            .unwrap();

        let channel = Arc::new(Channel {
            live: AtomicBool::new(true),
            generation: "gen-e2".into(),
            pending: Mutex::new(HashMap::new()),
        });
        let (pipe_in, pipe_out) = tokio::io::duplex(64 * 1024);
        let (writer, _) = spawn_writer(pipe_in, WRITE_TIMEOUT);
        let mock_proc = Arc::new(Process {
            _child: Mutex::new(None),
            writer,
            channel: channel.clone(),
            initialization: json!({}),
            shared: true,
            stateless_reader: false,
            catalog_epoch: 0,
        });
        let claude_bg = claude.clone();
        let tid_bg = tid.clone();
        let id2_bg = id2.clone();
        let ch_bg = channel.clone();
        let responder = tokio::spawn(async move {
            let mut lines = BufReader::new(pipe_out).lines();
            let mut sync_count = 0usize;
            while let Ok(Some(line)) = lines.next_line().await {
                let frame: Value = serde_json::from_str(&line).unwrap();
                let req_id = frame["request_id"].as_str().unwrap_or("").to_owned();
                if frame["request"]["subtype"] == "shared_sync" {
                    sync_count += 1;
                    if sync_count == 2 {
                        let _ = claude_bg
                            .change(|saved| {
                                let c = saved.conversations.get_mut(&tid_bg).unwrap();
                                c.native_clients.insert("u-native-e2".into(), id2_bg.clone());
                                c.turns.push(json!({
                                    "id": id2_bg,
                                    "status": "completed",
                                    "items": [{ "id": "u-native-e2", "type": "userMessage", "content": [{"type":"text","text":"出口二接替"}] }]
                                }));
                                Ok(())
                            })
                            .await;
                    }
                }
                if let Some(tx) = ch_bg.pending.lock().await.remove(&req_id) {
                    let _ = tx.send(Ok(json!({})));
                }
            }
        });

        assert!(
            claude
                .reconcile_released_pending_steerings_locked(&tid, &[id2.clone()], Some(&mock_proc))
                .await
                .unwrap()
        );
        drop(mock_proc);
        let _ = responder.await;
        assert!(
            claude
                .saved
                .read_snapshot()
                .get(&tid)
                .unwrap()
                .staged_batches
                .contains(&k2),
            "出口 ②（reconcile_released_pending_steerings_locked 第 2 遍 Confirmed）必须将 k2 固化进 staged_batches"
        );

        let remaining = claude
            .prune_confirmed_pending_targets(&tid, &[id3.clone()])
            .await
            .unwrap();
        assert!(remaining.is_empty());
        {
            let snap = claude.saved.read_snapshot();
            let batches = &snap.get(&tid).unwrap().staged_batches;
            assert!(batches.contains(&k1) && batches.contains(&k2) && batches.contains(&k3));
        }

        // 3) 永久删除会话后，三出口确认接替的暂存批次必须全部物理擦除。
        let rec = make_delete_record(&tid, &nid);
        assert!(<Claude as permanent::Backend>::clean_local(claude.as_ref(), &rec).await);
        assert!(
            !dir1.exists() && !dir2.exists() && !dir3.exists(),
            "原生确认接替后的全部引导暂存批次在永久删除会话后必须彻底物理擦除"
        );
    }
}

#[cfg(test)]
#[path = "claude_queue/tests.rs"]
mod tests;
