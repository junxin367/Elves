use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::super::HarnessAuthorization;
use elves_core::now_ms;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Queued {
    pub id: String,
    pub payload: Value,
    // 手动压缩与普通消息共用顺序，但不能作为用户正文发送或取回编辑。
    #[serde(default)]
    pub compact: bool,
    pub created_at: u64,
    pub device_id: String,
    pub key_id: String,
    pub state: String,
    // 用户要求仅针对单条队列消息手动暂停与恢复：与系统/重启/出错引发的整队暂停区分，
    // 保留旧存档兼容（缺省为 false），供前端在执行中即时切“重试”并经 resumeQueued 恢复正常队列态。
    #[serde(default)]
    pub manual_paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

impl Queued {
    pub fn new(mut payload: Value, authorization: &HarnessAuthorization) -> Self {
        let id = uuid::Uuid::new_v4().to_string();
        if payload["clientUserMessageId"]
            .as_str()
            .is_none_or(str::is_empty)
        {
            payload["clientUserMessageId"] = json!(uuid::Uuid::new_v4().to_string());
        }
        Self {
            id,
            payload,
            compact: false,
            created_at: now_ms(),
            device_id: authorization.device.id.clone(),
            key_id: authorization.device.key_id.clone(),
            state: "queued".into(),
            manual_paused: false,
            request_id: authorization.request_id.clone(),
        }
    }

    pub fn view(&self) -> Value {
        let images: Vec<_> = self.payload["images"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|image| json!({"src":image.get("localPath").unwrap_or(&image["dataUrl"]),"name":image["name"]}))
            .collect();
        let files = crate::queue_input::files(&self.payload);
        json!({"id":self.id,"clientUserMessageId":self.payload["clientUserMessageId"],
            "action":if self.compact {"compact"} else {"send"},
            "text":if self.compact {json!("压缩上下文")} else {self.payload["prompt"].clone()},
            "prompt":self.payload["prompt"],"createdAt":self.created_at,
            "canSendNow":matches!(self.state.as_str(),"queued"|"paused"),
            "paused":self.state=="paused",
            "manualPaused":self.state=="paused" && self.manual_paused,
            "pausedReason":match self.state.as_str() {
                "unknown" => json!("消息送达状态待核对"),
                "paused" if self.manual_paused => json!("已暂停自动发送，点击重试恢复"),
                "paused" => json!("消息已暂停"),
                _ => Value::Null },
            "remoteDeliveryState":if self.state=="unknown" {"outcome-unknown"} else {"queued"},
            "submission":{"status":match self.state.as_str(){"unknown"=>"outcome-unknown","sending"=>"sending",_=>"queued"}},
            "context":{"prompt":self.payload["prompt"],"imageAttachments":images,"fileAttachments":files,
                "skills":self.payload["skills"],"quotes":self.payload["quotes"],
                "composerDraft":self.payload["composerDraft"],"completeInput":true},
            "submissionOptions":{"clientUserMessageId":self.payload["clientUserMessageId"],
                "model":self.payload["model"],"reasoningEffort":self.payload["reasoningEffort"]}})
    }
}

impl crate::queue_edit::QueuedEditMessage for Queued {
    fn message_id(&self) -> &str {
        &self.id
    }

    fn payload(&self) -> &Value {
        &self.payload
    }

    fn is_compact(&self) -> bool {
        self.compact
    }

    fn created_at(&self) -> u64 {
        self.created_at
    }

    fn state(&self) -> &str {
        &self.state
    }

    fn is_direct(&self) -> bool {
        self.state.starts_with("direct-")
    }

    fn apply_committed_payload(&mut self, payload: Value) {
        self.payload = payload;
        self.state = "queued".into();
        self.manual_paused = false;
    }

    fn render_view(&self, _queue_paused: bool) -> Value {
        self.view()
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Edit {
    pub thread_id: String,
    pub message_id: String,
    pub state: String,
    pub original: Queued,
    pub result: Value,
    #[serde(default)]
    pub terminal_fingerprint: Option<String>,
}

impl Edit {
    pub(super) fn as_edit_ref<'a>(
        &'a self,
        edit_id: &'a str,
    ) -> crate::queue_edit::QueuedEditRef<'a, Queued> {
        crate::queue_edit::QueuedEditRef {
            edit_id,
            thread_id: &self.thread_id,
            message_id: &self.message_id,
            state: &self.state,
            original: &self.original,
            result: &self.result,
            fingerprint: self.terminal_fingerprint.as_deref(),
        }
    }
}

/// Codex 主会话与侧边会话共用的 `queue_edit::QueuedEditStore` 适配器：
/// 保留既有 `Data` / `Edit`（含 `thread_id` 防串号与 `terminal_fingerprint`）落盘结构，零迁移。
pub(super) struct CodexQueueEditStore<'a> {
    pub(super) data: &'a mut Data,
    pub(super) editing_active: Option<String>,
    pub(super) editing_compacting: bool,
}

impl crate::queue_edit::QueuedEditStore for CodexQueueEditStore<'_> {
    type Message = Queued;

    fn is_queue_paused(&self) -> bool {
        false
    }

    fn native_paths(&self) -> bool {
        false
    }

    fn find_message(&self, thread_id: &str, message_id: &str) -> Option<&Self::Message> {
        self.data
            .queues
            .get(thread_id)?
            .iter()
            .find(|message| message.id == message_id)
    }

    fn mark_message_editing(
        &mut self,
        thread_id: &str,
        message_id: &str,
    ) -> Result<(), crate::ApiError> {
        let slot = self
            .data
            .queues
            .get_mut(thread_id)
            .and_then(|queue| queue.iter_mut().find(|message| message.id == message_id))
            .ok_or_else(|| crate::ApiError::new(409, "队列消息已变化"))?;
        slot.state = crate::queue_edit::EDIT_STATE_EDITING.into();
        Ok(())
    }

    fn replace_editing_message(
        &mut self,
        thread_id: &str,
        message_id: &str,
        replacement: Self::Message,
    ) -> Result<(), crate::ApiError> {
        let slot = self
            .data
            .queues
            .get_mut(thread_id)
            .and_then(|queue| {
                queue.iter_mut().find(|message| {
                    message.id == message_id
                        && message.state == crate::queue_edit::EDIT_STATE_EDITING
                })
            })
            .ok_or_else(|| crate::ApiError::new(409, "编辑中的消息已变化"))?;
        *slot = replacement;
        Ok(())
    }

    fn get_edit(
        &self,
        edit_id: &str,
    ) -> Option<crate::queue_edit::QueuedEditRecord<Self::Message>> {
        let edit = self.data.edits.get(edit_id)?;
        Some(crate::queue_edit::QueuedEditRecord {
            thread_id: edit.thread_id.clone(),
            message_id: edit.message_id.clone(),
            state: edit.state.clone(),
            original: edit.original.clone(),
            result: edit.result.clone(),
            fingerprint: edit.terminal_fingerprint.clone(),
        })
    }

    fn put_edit(
        &mut self,
        edit_id: &str,
        record: crate::queue_edit::QueuedEditRecord<Self::Message>,
    ) {
        self.data.edits.insert(
            edit_id.to_owned(),
            Edit {
                thread_id: record.thread_id,
                message_id: record.message_id,
                state: record.state,
                original: record.original,
                result: record.result,
                terminal_fingerprint: record.fingerprint,
            },
        );
    }

    fn remove_edit(&mut self, edit_id: &str) -> bool {
        self.data.edits.remove(edit_id).is_some()
    }

    fn validate_committed_payload(&self, edited_payload: &Value) -> anyhow::Result<()> {
        super::commands::inputs(edited_payload)?;
        Ok(())
    }

    fn on_edit_committed(&mut self, thread_id: &str, committed_message_id: &str) {
        self.data.authorize_queue_edit(
            thread_id,
            committed_message_id,
            self.editing_active.clone(),
            self.editing_compacting,
        );
    }

    fn normalize_canceled_message(&self, thread_id: &str, message: &mut Self::Message) {
        let gate_paused_or_recovering = self
            .data
            .queue_gates
            .get(thread_id)
            .is_some_and(|gate| matches!(gate.phase.as_str(), "paused" | "recovering"));
        if gate_paused_or_recovering {
            message.state = "paused".into();
            message.manual_paused = false;
        } else if message.state != "paused" {
            message.state = "queued".into();
        }
    }

    fn compact_completed_edits(&mut self) {
        crate::queue_edit::compact_edits_map(
            &mut self.data.edits,
            |edit| edit.state.as_str(),
            |edit| edit.original.payload = json!({"prompt": ""}),
        );
    }
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct QueueGate {
    pub turn_id: Option<String>,
    pub kind: String,
    pub phase: String,
    pub reason: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Deletion {
    pub state: String,
    pub device_id: String,
    pub request_id: Option<String>,
    #[serde(default)]
    pub cleanup_pending: bool,
    // 原生客户端创建的持久侧边也要保留父关联；结果未知后退出列表仍须保护父会话删除。
    #[serde(default)]
    pub attached_to_thread_id: Option<String>,
}

/// 用户要求（2026-11-21）：Codex 的后台终端（exec_command 让出后仍在运行的命令）也算执行中，退出或升级时
/// 不能被静默结束。兼容不支持实验性后台列表的引擎，退出保护仍按 item/started 与
/// item/completed 跟踪；Harness 交接时随私有服务代次保存在这里，新 Harness 只在接上同一代次服务时沿用。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OpenCommand {
    pub thread_id: String,
    pub item_id: String,
    pub command: String,
    #[serde(default)]
    pub process_id: Option<String>,
    /// 私有服务代次；stdio 连接为空，Harness 一断开就随 app-server 结束。
    #[serde(default)]
    pub server: Option<String>,
    /// 由上一个 Harness 交接而来：本连接收不到它的 item/completed，需要用 thread/read 核对是否已结束。
    #[serde(default)]
    pub inherited: bool,
}

/// 手动压缩临时切换压缩模型时的恢复记录；压缩完成、失败、中断或服务重启后必须切回原会话模型。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompactionModelRestore {
    pub original_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_service_tier: Option<String>,
    pub compaction_model: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Data {
    pub queues: BTreeMap<String, Vec<Queued>>,
    pub edits: BTreeMap<String, Edit>,
    pub sent: BTreeMap<String, Value>,
    pub sent_hashes: BTreeMap<String, String>,
    pub thread_pins: BTreeSet<String>,
    /// OPT-017：Codex 主会话手动“标记为未读”的本地叠加集合（离线/无轮次/全版本 CLI 一致，不改写外部 Codex App）。
    pub manual_unread_threads: BTreeSet<String>,
    pub project_pins: BTreeSet<String>,
    pub project_pin_overrides: BTreeMap<String, bool>,
    pub project_pin_desktop_revisions: BTreeMap<String, String>,
    // 用户从 Elves“添加文件夹”登记的项目由 Harness 自己保存，不写入 Codex App 偏好。
    pub local_projects: BTreeMap<String, Value>,
    pub preferences: Value,
    pub settings: BTreeMap<String, Value>,
    // 持久分支保留可点击的来源和家族标题；临时侧边不写入此表。
    pub fork_sources: BTreeMap<String, Value>,
    // 持久侧边只保存创建时权限与协作模式；正文、父子关系与历史由原生 attached thread 持有。
    pub persistent_sides: BTreeMap<String, super::persistent_sides::PersistentSide>,
    pub answered_questions: BTreeMap<String, Value>,
    pub thread_devices: BTreeMap<String, String>,
    pub queue_gates: BTreeMap<String, QueueGate>,
    pub deletions: BTreeMap<String, Deletion>,
    /// 交接给下一个 Harness 的后台终端，键为 `会话ID:条目ID`；见 OpenCommand。
    pub background_commands: BTreeMap<String, OpenCommand>,
    /// 手动压缩临时切往独立压缩模型后待恢复的原会话模型，按会话持久化防止重启遗留。
    pub compaction_model_restores: BTreeMap<String, CompactionModelRestore>,
    /// 按原生会话、轮次、条目保存压缩证据；历史有对应条目才附加，不据此复活轮次。
    pub compaction_details: BTreeMap<String, Vec<Value>>,
    /// 按原生会话保存目标完成轮次锚点（原生优先 + Elves 旁路持久化），支持刷新/重启与同会话多目标回放。
    pub goal_completions: BTreeMap<String, Vec<Value>>,
    /// 只持久保存已观察完整的最后一轮生成计时；重连不能用未完成区间补造历史。
    pub generation_timings: BTreeMap<String, crate::generation_metrics::GenerationTiming>,
}

pub(super) struct Store {
    pub directory: std::path::PathBuf,
    database: crate::storage::Database,
    pub data: Data,
    pub revision: u64,
    /// 已提交的只读快照：仅在 SQLite 落盘成功后原子替换（Publish-After-Commit），
    /// 供全部切会话读路径 10ns 无锁并发读取，落盘期间不阻塞读者且写失败绝不暴露脏数据。
    snapshot: std::sync::Arc<std::sync::RwLock<std::sync::Arc<(Data, u64)>>>,
}

impl Store {
    pub fn open(directory: &Path) -> anyhow::Result<Self> {
        let database = crate::storage::Database::open(directory)?;
        let mut data: Data = database.load(crate::storage::Domain::Codex)?;
        // 用户要求重连后可继续操作；已派发但无回执的消息必须待核对，不能重发。
        // 删除保护按会话持久保存，不能因刷新、换设备或服务重启丢失原操作的未知状态。
        for deletion in data.deletions.values_mut() {
            if deletion.state == "pending" {
                deletion.state = "unknown".into();
            }
        }
        // 用户要求（2026-12-09）：排队消息不再使用跨端服务端编辑事务；重启时若存档中仍残留旧版 state == "editing" 项，
        // 必须恢复为可见的普通系统暂停项并结束对应 editing 事务标记，避免永久隐藏或阻塞删除/编辑/空闲回收。
        let mut recovered_editing_threads = BTreeSet::new();
        for (id, queue) in &mut data.queues {
            for message in queue.iter_mut() {
                if matches!(message.state.as_str(), "sending" | "direct-sending") {
                    message.state = if message.state == "direct-sending" {
                        "direct-unknown"
                    } else {
                        "unknown"
                    }
                    .into();
                } else if message.state == "editing" {
                    message.state = "paused".into();
                    message.manual_paused = false;
                    recovered_editing_threads.insert(id.clone());
                }
            }
        }
        for edit in data.edits.values_mut() {
            if edit.state == "editing" {
                edit.state = "canceled".into();
                recovered_editing_threads.insert(edit.thread_id.clone());
            }
        }
        // 用户要求异常退出后不自动续发：保留上一轮依赖，重启后重新核对正常完成凭据。
        // 旧版本没有记录依赖轮次的队列、以及重启前仅剩手动暂停项的队列也需要核对，不能残留过期的 waiting 门禁。
        for (id, queue) in &data.queues {
            if queue
                .iter()
                .any(|message| !message.state.starts_with("direct-"))
            {
                let gate = data
                    .queue_gates
                    .entry(id.clone())
                    .or_insert_with(|| QueueGate {
                        kind: "turn".into(),
                        phase: "recovering".into(),
                        ..Default::default()
                    });
                if gate.phase == "waiting" {
                    gate.phase = "recovering".into();
                }
                if recovered_editing_threads.contains(id) && gate.reason.is_empty() {
                    gate.reason =
                        "服务曾重启，未完成的排队编辑已恢复为暂停项，请核对后重试或重新取回编辑"
                            .into();
                }
            }
        }
        let snapshot = std::sync::Arc::new(std::sync::RwLock::new(std::sync::Arc::new((
            data.clone(),
            1,
        ))));
        Ok(Self {
            directory: directory.into(),
            database,
            data,
            revision: 1,
            snapshot,
        })
    }

    pub fn snapshot_handle(
        &self,
    ) -> std::sync::Arc<std::sync::RwLock<std::sync::Arc<(Data, u64)>>> {
        self.snapshot.clone()
    }

    /// 供 commit 失败后在内存兜底保留删除保护/tombstone 的场景手动同步只读快照，
    /// 避免并发读者看到已失效的旧 snapshot。
    pub fn publish_snapshot(&self) {
        let published = std::sync::Arc::new((self.data.clone(), self.revision));
        *self.snapshot.write().unwrap_or_else(|e| e.into_inner()) = published;
    }

    pub fn commit<T>(
        &mut self,
        change: impl FnOnce(&mut Data) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        self.commit_if_changed(|data| Ok((change(data)?, true)))
            .map(|(value, _)| value)
    }

    pub fn commit_if_changed<T>(
        &mut self,
        change: impl FnOnce(&mut Data) -> anyhow::Result<(T, bool)>,
    ) -> anyhow::Result<(T, bool)> {
        let mut next = self.data.clone();
        let (value, mutated) = change(&mut next)?;
        if !mutated {
            return Ok((value, false));
        }
        next.prune_stale_queue_gates();
        while next.sent.len() > 4096 {
            next.sent.pop_first();
        }
        next.sent_hashes.retain(|id, _| next.sent.contains_key(id));
        // 已结束编辑只保留回执和内容指纹，不能长期重复保存原图片挤占待发容量。
        crate::queue_edit::compact_edits_map(
            &mut next.edits,
            |edit| edit.state.as_str(),
            |edit| edit.original.payload = json!({"prompt": ""}),
        );
        while next.answered_questions.len() > 4096 {
            next.answered_questions.pop_first();
        }
        let bytes = serde_json::to_vec(&next)?;
        anyhow::ensure!(
            bytes.len() <= 64 * 1024 * 1024,
            "远程待发送内容已达 64 MiB，请先处理现有队列"
        );
        // 用户要求业务记录入库；同次会话变更在一个事务中提交，只更新发生变化的记录。
        self.database.write(crate::storage::Domain::Codex, &next)?;
        self.revision += 1;
        let published = std::sync::Arc::new((next.clone(), self.revision));
        self.data = next;
        *self.snapshot.write().unwrap_or_else(|e| e.into_inner()) = published;
        Ok((value, true))
    }

    pub fn queue(&self, thread_id: &str, epoch: &str) -> Value {
        self.data.queue(thread_id, epoch, self.revision)
    }
}

impl Data {
    /// 用户确认历史 inProgress、已完成编辑回执和编辑草稿不代表真实执行。
    /// 退出只应被待派发、发送中、结果未知或其他仍需处理的队列状态阻塞；
    /// 草稿、完成/取消回执及仅绑定草稿的 queue gate 必须保留数据但允许 Harness 退出。
    /// 用户要求安装/退出被拦截时直接给出可排查的原因：逐条列出仍需派发、发送中、
    /// 结果未知的队列消息，以及未完成的编辑和删除，不能只返回一个布尔值。
    /// queue gate 只有在同一会话仍有非草稿消息时才会阻塞，此时已由 queue_pending 覆盖，
    /// 所以只作为附加信息输出。
    pub fn release_blockers(&self) -> Vec<Value> {
        let mut blockers = Vec::new();
        for (thread_id, messages) in &self.queues {
            let states: Vec<&str> = messages
                .iter()
                .filter(|message| message.state != "editing")
                .map(|message| message.state.as_str())
                .collect();
            if !states.is_empty() {
                blockers.push(json!({
                    "kind":"queue_pending",
                    "threadId":thread_id,
                    "states":states,
                    "gate":self.queue_gates.get(thread_id).map(|gate| gate.phase.as_str())
                }));
            }
        }
        for (edit_id, edit) in &self.edits {
            if !matches!(edit.state.as_str(), "editing" | "committed" | "canceled") {
                blockers.push(json!({
                    "kind":"edit_pending",
                    "threadId":edit.thread_id,
                    "editId":edit_id,
                    "state":edit.state
                }));
            }
        }
        for (thread_id, deletion) in &self.deletions {
            if deletion.state != "deleted" {
                blockers.push(json!({
                    "kind":"deletion_pending",
                    "threadId":thread_id,
                    "state":deletion.state
                }));
            }
        }
        blockers
    }

    pub fn queue(&self, thread_id: &str, epoch: &str, revision: u64) -> Value {
        let messages: Vec<_> = self
            .queues
            .get(thread_id)
            .into_iter()
            .flatten()
            .filter(|q| q.state != "editing" && !q.state.starts_with("direct-"))
            .map(|message| {
                let mut view = message.view();
                if let Some(gate) = self.queue_gates.get(thread_id)
                    && (message.state == "paused" && !message.manual_paused
                        || message.state == "queued" && gate.phase == "recovering")
                    && !gate.reason.is_empty()
                {
                    view["pausedReason"] = json!(&gate.reason);
                }
                view
            })
            .collect();
        let edits = crate::queue_edit::build_queued_edits_snapshot(
            self.edits.iter().map(|(id, edit)| edit.as_edit_ref(id)),
            thread_id,
            false,
        );
        json!({"ok":true,"threadId":thread_id,"queueEpoch":epoch,"queueRevision":revision,
            "queuedMessages":messages,"queuedEdits":edits})
    }

    // 用户要求优先事项“状态优先”排序在会话处理排队消息的轮次切换空窗期不跳位：
    // 复用 recent_priority::has_active_visible_queue（过滤 direct-* 直发记录，尊重队列门控暂停态）。
    pub(super) fn has_active_queue(&self, thread_id: &str) -> bool {
        let Some(queue) = self.queues.get(thread_id) else {
            return false;
        };
        let gate_paused = self
            .queue_gates
            .get(thread_id)
            .is_some_and(|gate| gate.phase == "paused");
        crate::recent_priority::has_active_visible_queue(
            gate_paused,
            queue
                .iter()
                .filter(|m| !m.state.starts_with("direct-"))
                .map(|m| m.state.as_str()),
            false,
        )
    }

    pub(super) fn active_queue_thread_ids(&self) -> std::collections::HashSet<String> {
        self.queues
            .keys()
            .filter(|id| self.has_active_queue(id))
            .cloned()
            .collect()
    }

    pub(super) fn has_queue(&self, id: &str) -> bool {
        self.queues
            .get(id)
            .is_some_and(|queue| queue_has_non_direct(queue))
    }

    pub(super) fn prune_stale_queue_gates(&mut self) {
        self.queue_gates.retain(|id, _| {
            self.queues
                .get(id)
                .is_some_and(|queue| queue_has_non_direct(queue))
        });
    }

    /// 用户要求取回草稿（`editing`）与已终结回执（`committed` / `canceled`）不锁住会话删除或历史编辑；
    /// 仅拦截仍存在未确认编辑事务的会话。
    pub(super) fn has_unconfirmed_edit(&self, thread_id: &str) -> bool {
        self.edits.values().any(|edit| {
            edit.thread_id == thread_id
                && !matches!(edit.state.as_str(), "editing" | "committed" | "canceled")
        })
    }

    pub(super) fn record_sent_and_remove_queued(
        &mut self,
        thread_id: &str,
        message: &Queued,
        response: Value,
    ) {
        let key = super::sent_key(thread_id, &message.payload);
        self.sent.insert(key.clone(), response);
        self.sent_hashes
            .insert(key, super::commands::payload_hash(&message.payload));
        if let Some(queue) = self.queues.get_mut(thread_id) {
            queue.retain(|q| q.id != message.id);
        }
    }
}

pub(super) fn queue_has_non_direct(queue: &[Queued]) -> bool {
    queue
        .iter()
        .any(|message| !message.state.starts_with("direct-"))
}

/// OPT-003：检查队列中是否存在尚未确认送达结果的排队项或隐藏直发保护项，
/// 未确认前严禁自动续发或手动引导后续排队消息，避免破坏顺序语义。
pub(super) fn has_unconfirmed_message(queue: &[Queued]) -> bool {
    queue.iter().any(|message| {
        matches!(
            message.state.as_str(),
            "sending" | "unknown" | "direct-sending" | "direct-unknown"
        )
    })
}

/// 用户要求取回编辑后等同未发送草稿，不阻塞后续队列；原槽位仅供再次发送时恢复顺序。
/// 这里只跳过 `editing`，暂停、发送中或结果未知的消息仍保持原有等待边界。
pub(super) fn has_dispatchable_queued_message(queue: &[Queued]) -> bool {
    !has_unconfirmed_message(queue)
        && queue
            .iter()
            .find(|message| message.state != "editing")
            .is_some_and(|message| message.state == "queued")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_active_queue_distinguishes_auto_dispatch_from_paused_editing_and_unknown() {
        let make = |id: &str, state: &str, manual_paused: bool| Queued {
            id: id.into(),
            payload: json!({"prompt": id, "clientUserMessageId": id}),
            compact: false,
            created_at: 1,
            device_id: "device".into(),
            key_id: "key".into(),
            state: state.into(),
            manual_paused,
            request_id: None,
        };
        let mut data = Data::default();
        assert!(!data.has_active_queue("t-empty"));

        // 仅编辑草稿与直发记录不算活跃队列
        data.queues.insert(
            "t-editing".into(),
            vec![
                make("e1", "editing", false),
                make("d1", "direct-sending", false),
            ],
        );
        assert!(!data.has_active_queue("t-editing"));

        // 跳过队头 editing 后下一条为 queued -> true
        data.queues.insert(
            "t-queued".into(),
            vec![make("e1", "editing", false), make("q1", "queued", false)],
        );
        assert!(data.has_active_queue("t-queued"));
        assert!(data.active_queue_thread_ids().contains("t-queued"));

        // 队头手动暂停阻塞后续 queued -> false；但若有 sending 仍为 true
        data.queues.insert(
            "t-manual-paused".into(),
            vec![make("p1", "paused", true), make("q2", "queued", false)],
        );
        assert!(!data.has_active_queue("t-manual-paused"));
        data.queues
            .get_mut("t-manual-paused")
            .unwrap()
            .push(make("s1", "sending", false));
        assert!(data.has_active_queue("t-manual-paused"));

        // 队头送达未知 -> false；门控系统暂停 -> false
        data.queues.insert(
            "t-unknown".into(),
            vec![make("u1", "unknown", false), make("q3", "queued", false)],
        );
        assert!(!data.has_active_queue("t-unknown"));
        data.queue_gates.insert(
            "t-queued".into(),
            QueueGate {
                turn_id: None,
                kind: "turn".into(),
                phase: "paused".into(),
                reason: "失败暂停".into(),
            },
        );
        assert!(!data.has_active_queue("t-queued"));
    }

    #[test]
    fn release_ignores_history_and_editing_drafts_but_keeps_pending_work_blocked() {
        let queued = |id: &str, prompt: &str| Queued {
            id: id.into(),
            payload: json!({"prompt":prompt,"clientUserMessageId":id}),
            compact: false,
            created_at: 1,
            device_id: "device".into(),
            key_id: "key".into(),
            state: "queued".into(),
            manual_paused: false,
            request_id: None,
        };
        let mut data = Data::default();
        data.edits.insert(
            "completed".into(),
            Edit {
                thread_id: "draft-thread".into(),
                message_id: "completed-message".into(),
                state: "committed".into(),
                original: queued("completed-message", "done"),
                result: json!({"ok":true}),
                terminal_fingerprint: Some("fingerprint".into()),
            },
        );
        data.edits.insert(
            "editing".into(),
            Edit {
                thread_id: "draft-thread".into(),
                message_id: "editing-message".into(),
                state: "editing".into(),
                original: queued("editing-message", "draft"),
                result: Value::Null,
                terminal_fingerprint: None,
            },
        );
        data.queues.insert(
            "draft-thread".into(),
            vec![Queued {
                state: "editing".into(),
                ..queued("draft-message", "draft")
            }],
        );
        data.queue_gates.insert(
            "draft-thread".into(),
            QueueGate {
                phase: "paused".into(),
                ..Default::default()
            },
        );
        assert!(
            data.release_blockers().is_empty(),
            "历史回执、编辑草稿和仅绑定草稿的 gate 不能阻塞退出"
        );

        data.queues.get_mut("draft-thread").unwrap()[0].state = "queued".into();
        assert!(
            !data.release_blockers().is_empty(),
            "待发送队列必须继续阻塞退出"
        );
        data.deletions.insert(
            "deleting-thread".into(),
            Deletion {
                state: "unknown".into(),
                device_id: "device".into(),
                request_id: None,
                cleanup_pending: false,
                attached_to_thread_id: None,
            },
        );
        // 安装器和托盘退出要逐条展示原因，明细必须带出会话 ID 与具体状态。
        assert_eq!(
            data.release_blockers(),
            vec![
                json!({"kind":"queue_pending","threadId":"draft-thread",
                    "states":["queued"],"gate":"paused"}),
                json!({"kind":"deletion_pending","threadId":"deleting-thread","state":"unknown"}),
            ]
        );
    }

    #[test]
    fn harness_store_restart_never_replays_an_unconfirmed_dispatch() {
        for state in ["sending", "direct-sending"] {
            let directory = tempfile::tempdir().unwrap();
            let mut store = Store::open(directory.path()).unwrap();
            store
                .commit(|data| {
                    data.queues.insert(
                        "thread-a".into(),
                        vec![Queued {
                            compact: false,
                            id: "message-a".into(),
                            payload: json!({"prompt":"test","clientUserMessageId":"client-a"}),
                            created_at: 1,
                            device_id: "device-a".into(),
                            key_id: "key-a".into(),
                            state: state.into(),
                            manual_paused: false,
                            request_id: None,
                        }],
                    );
                    Ok(())
                })
                .unwrap();
            let reopened = Store::open(directory.path()).unwrap();
            assert_eq!(
                reopened.data.queues["thread-a"][0].state,
                if state == "sending" {
                    "unknown"
                } else {
                    "direct-unknown"
                }
            );
            let view = reopened.queue("thread-a", "epoch");
            if state == "direct-sending" {
                assert!(
                    view["queuedMessages"].as_array().unwrap().is_empty(),
                    "直接发送意图重启后继续只读核对，不能变成待发送队列"
                );
                continue;
            }
            assert_eq!(view["queuedMessages"][0]["canSendNow"], false);
            assert_eq!(
                view["queuedMessages"][0]["submission"]["status"],
                "outcome-unknown"
            );
        }
    }

    #[test]
    fn harness_store_restart_preserves_delete_identity_and_unknown_protection() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(directory.path()).unwrap();
        store
            .commit(|data| {
                for state in ["pending", "unknown", "deleted"] {
                    data.deletions.insert(
                        state.into(),
                        Deletion {
                            state: state.into(),
                            device_id: "device".into(),
                            request_id: Some(format!("delete-{state}")),
                            cleanup_pending: false,
                            attached_to_thread_id: Some("parent".into()),
                        },
                    );
                }
                Ok(())
            })
            .unwrap();
        let reopened = Store::open(directory.path()).unwrap();
        assert_eq!(reopened.data.deletions["pending"].state, "unknown");
        assert_eq!(
            reopened.data.deletions["pending"]
                .attached_to_thread_id
                .as_deref(),
            Some("parent")
        );
        assert_eq!(
            reopened.data.deletions["pending"].request_id.as_deref(),
            Some("delete-pending")
        );
        assert_eq!(reopened.data.deletions["unknown"].state, "unknown");
        assert_eq!(reopened.data.deletions["deleted"].state, "deleted");
        assert_eq!(reopened.data.deletions.len(), 3);
    }

    #[test]
    fn harness_store_failed_persistence_does_not_publish_a_mutation() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(directory.path()).unwrap();
        let _blocked = crate::storage::block_writes_for_tests(directory.path());
        let revision = store.revision;
        assert!(
            store
                .commit(|data| {
                    data.thread_pins.insert("thread-a".into());
                    Ok(())
                })
                .is_err()
        );
        assert!(store.data.thread_pins.is_empty());
        assert_eq!(store.revision, revision);
    }

    #[test]
    fn legacy_task_records_are_retired_only_after_successful_installation() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("remote-harness-state.json");
        let bytes = serde_json::to_vec(
            &json!({"threadPins":["pinned"],"taskRecords":{"a":[{"id":"old"}]}}),
        )
        .unwrap();
        std::fs::write(&path, &bytes).unwrap();
        assert!(Store::open(directory.path()).is_err());
        let report = crate::storage_upgrade::migrate_fixture(directory.path()).unwrap();
        assert!(!path.exists());
        assert!(!report.backup_directory.exists());
        assert!(report.cleanup.warnings.is_empty());
        let mut store = Store::open(directory.path()).unwrap();
        assert!(store.data.thread_pins.contains("pinned"));
        store
            .commit(|data| {
                data.thread_pins.insert("new".into());
                Ok(())
            })
            .unwrap();
        assert!(!path.exists());
        assert!(
            store
                .database
                .read(crate::storage::Domain::Codex)
                .unwrap()
                .unwrap()
                .get("taskRecords")
                .is_none()
        );
    }

    #[test]
    fn obsolete_task_archive_is_cleaned_after_install_without_a_runtime_compatibility_reader() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("remote-harness-task-records.json");
        std::fs::write(&path, b"{broken").unwrap();
        assert!(Store::open(directory.path()).is_err());
        let report = crate::storage_upgrade::migrate_fixture(directory.path()).unwrap();
        assert!(!path.exists());
        assert!(!report.backup_directory.exists());
        assert!(report.cleanup.warnings.is_empty());
        Store::open(directory.path()).unwrap();
    }

    #[test]
    fn generation_timing_completed_codex_turn_survives_store_restart() {
        let directory = tempfile::tempdir().unwrap();
        let mut timing = crate::generation_metrics::GenerationTiming::new("turn");
        timing.token(10);
        timing.token(151);
        timing.finish();
        Store::open(directory.path())
            .unwrap()
            .commit(|data| {
                data.generation_timings.insert("thread".into(), timing);
                Ok(())
            })
            .unwrap();
        let store = Store::open(directory.path()).unwrap();
        assert_eq!(
            store.data.generation_timings["thread"].duration(),
            Some(141)
        );
    }

    #[test]
    fn manual_paused_single_codex_message_persists_and_keeps_siblings_normal() {
        let directory = tempfile::tempdir().unwrap();
        let make = |id: &str, prompt: &str, state: &str, manual_paused: bool| Queued {
            compact: false,
            id: id.into(),
            payload: json!({"prompt": prompt, "clientUserMessageId": id}),
            created_at: 1,
            device_id: "device".into(),
            key_id: "key".into(),
            state: state.into(),
            manual_paused,
            request_id: None,
        };
        let mut store = Store::open(directory.path()).unwrap();
        store
            .commit(|data| {
                data.queues.insert(
                    "thread-manual".into(),
                    vec![
                        make("m1", "第一条暂停", "paused", true),
                        make("m2", "第二条正常", "queued", false),
                    ],
                );
                data.queue_gates.insert(
                    "thread-manual".into(),
                    QueueGate {
                        turn_id: Some("turn-1".into()),
                        kind: "turn".into(),
                        phase: "waiting".into(),
                        reason: "旧系统原因".into(),
                    },
                );
                Ok(())
            })
            .unwrap();
        // 运行态：单条手动暂停保留独立原因，同队列其他正常项不受影响。
        let live_view = store.queue("thread-manual", "ep");
        let live_items = live_view["queuedMessages"].as_array().unwrap();
        assert_eq!(live_items.len(), 2);
        assert_eq!(live_items[0]["paused"], true);
        assert_eq!(live_items[0]["manualPaused"], true);
        assert_eq!(
            live_items[0]["pausedReason"],
            "已暂停自动发送，点击重试恢复"
        );
        assert_eq!(live_items[1]["paused"], false);
        assert_eq!(live_items[1]["manualPaused"], false);
        assert!(
            live_items[1]["pausedReason"].is_null(),
            "运行态其他排队消息不受单条手动暂停影响"
        );

        // 重启后：即使 waiting 门禁转入 recovering，单条手动暂停仍保留自身标记与提示，不被旧系统原因覆盖；
        // 未暂停的 queued 项即使附带 gate.reason，其显式 paused 布尔字段仍为 false。
        let reopened = Store::open(directory.path()).unwrap();
        let reopened_view = reopened.queue("thread-manual", "ep");
        let reopened_items = reopened_view["queuedMessages"].as_array().unwrap();
        assert_eq!(reopened_items[0]["paused"], true);
        assert_eq!(reopened_items[0]["manualPaused"], true);
        assert_eq!(
            reopened_items[0]["pausedReason"],
            "已暂停自动发送，点击重试恢复"
        );
        assert_eq!(reopened_items[1]["paused"], false);
        assert_eq!(reopened_items[1]["manualPaused"], false);
        assert_eq!(reopened_items[1]["pausedReason"], "旧系统原因");

        // 门禁恢复 ready 后重开：m1 仍保持手动暂停，m2 保持正常无暂停原因。
        store
            .commit(|data| {
                data.queue_gates.get_mut("thread-manual").unwrap().phase = "ready".into();
                Ok(())
            })
            .unwrap();
        let reopened_ready = Store::open(directory.path()).unwrap();
        let ready_view = reopened_ready.queue("thread-manual", "ep");
        let ready_items = ready_view["queuedMessages"].as_array().unwrap();
        assert_eq!(ready_items[0]["manualPaused"], true);
        assert_eq!(
            ready_items[0]["pausedReason"],
            "已暂停自动发送，点击重试恢复"
        );
        assert_eq!(ready_items[1]["manualPaused"], false);
        assert!(
            ready_items[1]["pausedReason"].is_null(),
            "ready 状态下其他排队消息不受单条手动暂停影响"
        );

        // 队列仅剩 manual_paused 项且原门禁为 waiting 时，重启后同样须转为 recovering，不能残留过期 waiting 门禁。
        store
            .commit(|data| {
                data.queues.insert(
                    "thread-only-paused".into(),
                    vec![make("p1", "唯一手动暂停", "paused", true)],
                );
                data.queue_gates.insert(
                    "thread-only-paused".into(),
                    QueueGate {
                        turn_id: Some("turn-2".into()),
                        kind: "turn".into(),
                        phase: "waiting".into(),
                        reason: String::new(),
                    },
                );
                Ok(())
            })
            .unwrap();
        let reopened_only = Store::open(directory.path()).unwrap();
        assert_eq!(
            reopened_only.data.queue_gates["thread-only-paused"].phase, "recovering",
            "仅剩手动暂停项的队列重启后也必须将 waiting 门禁转入 recovering"
        );
    }

    fn test_queued(id: &str, state: &str) -> Queued {
        Queued {
            compact: false,
            id: id.into(),
            payload: json!({"prompt": id, "clientUserMessageId": format!("client-{id}")}),
            created_at: 1,
            device_id: "device".into(),
            key_id: "key".into(),
            state: state.into(),
            manual_paused: false,
            request_id: None,
        }
    }

    #[test]
    fn queue_has_non_direct_has_queue_and_prune_stale_queue_gates_ignore_direct_entries() {
        assert!(!queue_has_non_direct(&[]));
        assert!(!queue_has_non_direct(&[
            test_queued("d1", "direct-sending"),
            test_queued("d2", "direct-unknown"),
        ]));
        assert!(queue_has_non_direct(&[
            test_queued("d1", "direct-sending"),
            test_queued("q1", "queued"),
        ]));
        assert!(queue_has_non_direct(&[test_queued("e1", "editing")]));

        let mut data = Data::default();
        data.queues.insert("t-empty".into(), Vec::new());
        data.queues.insert(
            "t-direct".into(),
            vec![
                test_queued("d1", "direct-sending"),
                test_queued("d2", "direct-unknown"),
            ],
        );
        data.queues
            .insert("t-queued".into(), vec![test_queued("q1", "queued")]);
        data.queues
            .insert("t-paused".into(), vec![test_queued("p1", "paused")]);
        assert!(!data.has_queue("t-missing"));
        assert!(!data.has_queue("t-empty"));
        assert!(!data.has_queue("t-direct"));
        assert!(data.has_queue("t-queued"));
        assert!(data.has_queue("t-paused"));

        for id in ["t-missing", "t-empty", "t-direct", "t-queued", "t-paused"] {
            data.queue_gates.insert(
                id.into(),
                QueueGate {
                    phase: "waiting".into(),
                    ..Default::default()
                },
            );
        }
        data.prune_stale_queue_gates();
        assert!(!data.queue_gates.contains_key("t-missing"));
        assert!(!data.queue_gates.contains_key("t-empty"));
        assert!(!data.queue_gates.contains_key("t-direct"));
        assert!(data.queue_gates.contains_key("t-queued"));
        assert!(data.queue_gates.contains_key("t-paused"));
    }

    #[test]
    fn has_unconfirmed_message_covers_sending_and_unknown_variants_only() {
        assert!(!has_unconfirmed_message(&[]));
        assert!(!has_unconfirmed_message(&[
            test_queued("q1", "queued"),
            test_queued("p1", "paused"),
            test_queued("e1", "editing"),
        ]));
        for state in ["sending", "unknown", "direct-sending", "direct-unknown"] {
            assert!(
                has_unconfirmed_message(&[test_queued("q1", "queued"), test_queued("u1", state),]),
                "状态 {state} 必须判定为未确认消息"
            );
        }
    }

    #[test]
    fn has_unconfirmed_edit_allows_editing_and_terminal_states_only() {
        let mut data = Data::default();
        assert!(!data.has_unconfirmed_edit("t1"));

        for (edit_id, thread_id, state) in [
            ("e-editing", "t1", "editing"),
            ("e-committed", "t1", "committed"),
            ("e-canceled", "t1", "canceled"),
            ("e-other-thread", "t2", "unknown"),
        ] {
            data.edits.insert(
                edit_id.into(),
                Edit {
                    thread_id: thread_id.into(),
                    message_id: edit_id.into(),
                    state: state.into(),
                    original: test_queued(edit_id, "queued"),
                    result: Value::Null,
                    terminal_fingerprint: None,
                },
            );
        }
        assert!(!data.has_unconfirmed_edit("t1"));
        assert!(data.has_unconfirmed_edit("t2"));

        data.edits.insert(
            "e-unknown".into(),
            Edit {
                thread_id: "t1".into(),
                message_id: "m-unknown".into(),
                state: "unknown".into(),
                original: test_queued("m-unknown", "queued"),
                result: Value::Null,
                terminal_fingerprint: None,
            },
        );
        assert!(data.has_unconfirmed_edit("t1"));
    }

    #[test]
    fn has_dispatchable_queued_message_skips_editing_and_respects_unconfirmed_or_paused() {
        assert!(!has_dispatchable_queued_message(&[]));
        assert!(!has_dispatchable_queued_message(&[test_queued(
            "e1", "editing"
        )]));
        assert!(has_dispatchable_queued_message(&[
            test_queued("e1", "editing"),
            test_queued("q1", "queued"),
        ]));
        assert!(!has_dispatchable_queued_message(&[
            test_queued("e1", "editing"),
            test_queued("p1", "paused"),
            test_queued("q1", "queued"),
        ]));
        for state in ["sending", "unknown", "direct-sending", "direct-unknown"] {
            assert!(
                !has_dispatchable_queued_message(&[
                    test_queued("q1", "queued"),
                    test_queued("u1", state),
                ]),
                "存在未确认消息 {state} 时禁止派发后续队列"
            );
        }
    }

    #[test]
    fn record_sent_and_remove_queued_stores_receipt_hash_and_removes_only_target_item() {
        let mut data = Data::default();
        let target = test_queued("m1", "sending");
        let sibling = test_queued("m2", "queued");
        let other = test_queued("m3", "queued");
        data.queues
            .insert("t1".into(), vec![target.clone(), sibling.clone()]);
        data.queues.insert("t2".into(), vec![other.clone()]);

        let response = json!({"ok": true, "turnId": "turn-1"});
        data.record_sent_and_remove_queued("t1", &target, response.clone());

        let expected_key = super::super::sent_key("t1", &target.payload);
        assert_eq!(data.sent.get(&expected_key), Some(&response));
        assert_eq!(
            data.sent_hashes.get(&expected_key),
            Some(&super::super::commands::payload_hash(&target.payload))
        );
        assert_eq!(data.queues["t1"].len(), 1);
        assert_eq!(data.queues["t1"][0].id, sibling.id);
        assert_eq!(data.queues["t2"].len(), 1);
        assert_eq!(data.queues["t2"][0].id, other.id);

        // 目标线程不存在队列时也应正常写入回执和哈希，不 panic
        let orphan = test_queued("m-orphan", "direct-sending");
        let orphan_response = json!({"ok": true, "turnId": "turn-2"});
        data.record_sent_and_remove_queued("t-missing", &orphan, orphan_response.clone());
        let orphan_key = super::super::sent_key("t-missing", &orphan.payload);
        assert_eq!(data.sent.get(&orphan_key), Some(&orphan_response));
        assert_eq!(
            data.sent_hashes.get(&orphan_key),
            Some(&super::super::commands::payload_hash(&orphan.payload))
        );
    }

    #[test]
    fn codex_queue_edit_store_covers_begin_commit_cancel_dismiss_and_cross_thread_guards() {
        let make_msg = |id: &str, prompt: &str, state: &str, manual_paused: bool| Queued {
            id: id.into(),
            payload: json!({
                "prompt": prompt,
                "clientUserMessageId": format!("cid-{id}"),
            }),
            compact: false,
            created_at: 100,
            device_id: "device".into(),
            key_id: "key".into(),
            state: state.into(),
            manual_paused,
            request_id: None,
        };
        let dir = tempfile::tempdir().unwrap();
        let img_a_path = dir.path().join("a.png");
        let img_b_path = dir.path().join("b.png");
        std::fs::write(&img_a_path, b"0123456789").unwrap();
        std::fs::write(&img_b_path, b"0123456789").unwrap();
        let img_a = img_a_path.to_string_lossy().into_owned();
        let img_b = img_b_path.to_string_lossy().into_owned();

        let mut data = Data::default();
        let mut img_msg = make_msg("m1", "原始文本", "queued", false);
        img_msg.payload["images"] = json!([
            {"name": "a.png", "localPath": img_a, "size": 10},
            {"name": "b.png", "localPath": img_b, "size": 10},
        ]);
        let mut compact_msg = make_msg("m-compact", "压缩上下文", "queued", false);
        compact_msg.compact = true;
        let direct_msg = make_msg("m-direct", "直发", "direct-sending", false);
        let sending_msg = make_msg("m-sending", "发送中", "sending", false);
        let m2 = make_msg("m2", "第二条", "queued", false);
        let m3_manual = make_msg("m3", "手动暂停项", "paused", true);
        let m4_sys = make_msg("m4", "系统暂停项", "queued", false);
        data.queues.insert(
            "t1".into(),
            vec![
                img_msg,
                compact_msg,
                direct_msg,
                sending_msg,
                m2,
                m3_manual,
                m4_sys,
            ],
        );
        data.queues.insert(
            "t2".into(),
            vec![make_msg("m-other", "异会话", "queued", false)],
        );

        let mut store = CodexQueueEditStore {
            data: &mut data,
            editing_active: None,
            editing_compacting: false,
        };

        // 1) begin_edit：直发项 409、压缩项 400、非可编辑态 409、图片不匹配 409
        let direct_err = crate::queue_edit::begin_edit(
            &mut store,
            "t1",
            "m-direct",
            "e-direct",
            &json!({"originalText": "直发", "clientUserMessageId": "cid-m-direct", "createdAt": 100}),
        )
        .unwrap_err();
        assert_eq!(direct_err.status_code(), 409);

        let compact_err = crate::queue_edit::begin_edit(
            &mut store,
            "t1",
            "m-compact",
            "e-compact",
            &json!({"originalText": "压缩上下文", "clientUserMessageId": "cid-m-compact", "createdAt": 100}),
        )
        .unwrap_err();
        assert_eq!(compact_err.status_code(), 400);
        assert_eq!(compact_err.message, "排队压缩不能编辑，只能删除或调整顺序");

        let busy_err = crate::queue_edit::begin_edit(
            &mut store,
            "t1",
            "m-sending",
            "e-sending",
            &json!({"originalText": "发送中", "clientUserMessageId": "cid-m-sending", "createdAt": 100}),
        )
        .unwrap_err();
        assert_eq!(busy_err.status_code(), 409);

        let bad_img_err = crate::queue_edit::begin_edit(
            &mut store,
            "t1",
            "m1",
            "e1",
            &json!({
                "originalText": "原始文本",
                "clientUserMessageId": "cid-m1",
                "createdAt": 100,
                "expectedImageSources": [img_a],
            }),
        )
        .unwrap_err();
        assert_eq!(bad_img_err.status_code(), 409);

        // 正常进入 editing，并验证同会话同消息幂等、异消息 409、跨会话 409
        let begin_payload = json!({
            "originalText": "原始文本",
            "clientUserMessageId": "cid-m1",
            "createdAt": 100,
            "expectedImageSources": [img_a, img_b],
        });
        let begun =
            crate::queue_edit::begin_edit(&mut store, "t1", "m1", "e1", &begin_payload).unwrap();
        assert!(begun.mutated);
        assert_eq!(begun.response["editState"], "editing");

        let idem =
            crate::queue_edit::begin_edit(&mut store, "t1", "m1", "e1", &begin_payload).unwrap();
        assert!(!idem.mutated);
        assert_eq!(idem.response["editState"], "editing");

        let reused_err =
            crate::queue_edit::begin_edit(&mut store, "t1", "m2", "e1", &begin_payload)
                .unwrap_err();
        assert_eq!(reused_err.status_code(), 409);
        assert_eq!(reused_err.message, "编辑标识已使用");

        let cross_thread_err =
            crate::queue_edit::begin_edit(&mut store, "t2", "m1", "e1", &begin_payload)
                .unwrap_err();
        assert_eq!(cross_thread_err.status_code(), 409);
        assert_eq!(cross_thread_err.message, "编辑标识不属于此会话");

        // 2) R33-Q31 dismiss_edit：!confirmed、仍在 editing、跨会话均返 409
        let unconfirmed_err =
            crate::queue_edit::dismiss_edit(&mut store, "t1", "e1", false).unwrap_err();
        assert_eq!(unconfirmed_err.status_code(), 409);
        assert_eq!(unconfirmed_err.message, "编辑尚未结束，不能清除取回草稿");
        let active_dismiss_err =
            crate::queue_edit::dismiss_edit(&mut store, "t1", "e1", true).unwrap_err();
        assert_eq!(active_dismiss_err.status_code(), 409);
        assert_eq!(active_dismiss_err.message, "编辑尚未结束，不能清除取回草稿");
        let cross_dismiss_err =
            crate::queue_edit::dismiss_edit(&mut store, "t2", "e1", true).unwrap_err();
        assert_eq!(cross_dismiss_err.status_code(), 409);
        assert_eq!(cross_dismiss_err.message, "编辑标识不属于此会话");

        // 3) commit_edit：retainedImageSources 查重 409、空正文无图校验失败且不污染原槽位
        let dup_img_err = crate::queue_edit::commit_edit(
            &mut store,
            "t1",
            "e1",
            &json!({
                "prompt": "修改后",
                "retainedImageSources": [img_a, img_a],
                "images": [],
            }),
        )
        .unwrap_err()
        .downcast::<crate::ApiError>()
        .unwrap();
        assert_eq!(dup_img_err.status_code(), 409);
        assert_eq!(dup_img_err.message, "保留图片的来源已变化");

        let empty_err = crate::queue_edit::commit_edit(
            &mut store,
            "t1",
            "e1",
            &json!({
                "prompt": "   ",
                "retainedImageSources": [],
                "images": [],
            }),
        )
        .unwrap_err()
        .downcast::<crate::ApiError>()
        .unwrap();
        assert_eq!(empty_err.status_code(), 400);
        // 失败未污染队列槽位和编辑态
        assert_eq!(store.data.queues["t1"][0].state, "editing");
        assert_eq!(store.data.edits["e1"].state, "editing");

        // 正常提交：先将门禁置 paused 验证 on_edit_committed 触发 authorize_queue_edit 冻结兄弟项
        store.data.queue_gates.insert(
            "t1".into(),
            QueueGate {
                turn_id: None,
                kind: "turn".into(),
                phase: "paused".into(),
                reason: "失败暂停".into(),
            },
        );
        let commit_payload = json!({
            "prompt": "已修改",
            "retainedImageSources": [img_a],
            "images": [],
        });
        let committed =
            crate::queue_edit::commit_edit(&mut store, "t1", "e1", &commit_payload).unwrap();
        assert!(committed.mutated);
        assert_eq!(committed.response["editState"], "committed");
        assert_eq!(committed.response["message"]["text"], "已修改");
        assert!(store.data.edits["e1"].result.get("message").is_none());
        assert_eq!(store.data.queue_gates["t1"].phase, "ready");
        // m2 在暂停门禁下被 authorize_queue_edit 冻结为 paused
        assert_eq!(
            store.data.queues["t1"]
                .iter()
                .find(|q| q.id == "m2")
                .unwrap()
                .state,
            "paused"
        );

        // 终态同指纹幂等重放（mutated = false），异指纹 409 "此次编辑已按其他内容完成"
        let replayed =
            crate::queue_edit::commit_edit(&mut store, "t1", "e1", &commit_payload).unwrap();
        assert!(!replayed.mutated);
        assert_eq!(replayed.response["editState"], "committed");

        let conflict_err = crate::queue_edit::commit_edit(
            &mut store,
            "t1",
            "e1",
            &json!({"prompt": "换个内容", "retainedImageSources": [], "images": []}),
        )
        .unwrap_err()
        .downcast::<crate::ApiError>()
        .unwrap();
        assert_eq!(conflict_err.status_code(), 409);
        assert_eq!(conflict_err.message, "此次编辑已按其他内容完成");

        // R33-Q31：对已结束编辑 dismiss_edit(confirmed=true) 返回 editState="missing"，二次调用幂等
        let dismissed = crate::queue_edit::dismiss_edit(&mut store, "t1", "e1", true).unwrap();
        assert!(dismissed.mutated);
        assert_eq!(dismissed.response["editState"], "missing");
        assert!(!store.data.edits.contains_key("e1"));

        let dismissed_again =
            crate::queue_edit::dismiss_edit(&mut store, "t1", "e1", true).unwrap();
        assert!(!dismissed_again.mutated);
        assert_eq!(dismissed_again.response["editState"], "missing");

        // 4) cancel_edit 暂停态归一化：手动暂停保持 manual_paused=true；gate=paused 时升级为系统暂停
        // 先恢复 gate 为 ready，测试手动暂停项保留 manual_paused=true
        store.data.queue_gates.insert(
            "t1".into(),
            QueueGate {
                phase: "ready".into(),
                ..Default::default()
            },
        );
        // m3_manual 在前面 authorize_queue_edit 被升级成系统暂停，重新设回手动暂停做独立验证
        if let Some(m3) = store
            .data
            .queues
            .get_mut("t1")
            .unwrap()
            .iter_mut()
            .find(|q| q.id == "m3")
        {
            m3.state = "paused".into();
            m3.manual_paused = true;
        }
        crate::queue_edit::begin_edit(
            &mut store,
            "t1",
            "m3",
            "e-manual",
            &json!({"originalText": "手动暂停项", "clientUserMessageId": "cid-m3", "createdAt": 100}),
        )
        .unwrap();
        let cancel_manual = crate::queue_edit::cancel_edit(
            &mut store,
            "t1",
            "e-manual",
            &json!({"editId": "e-manual"}),
        )
        .unwrap();
        assert!(cancel_manual.mutated);
        assert_eq!(cancel_manual.response["editState"], "canceled");
        let m3_after = store.data.queues["t1"]
            .iter()
            .find(|q| q.id == "m3")
            .unwrap();
        assert_eq!(m3_after.state, "paused");
        assert!(m3_after.manual_paused);

        // 再测试 gate 为 recovering 时取消原 queued 项升级为系统暂停（manual_paused=false）
        if let Some(m4) = store
            .data
            .queues
            .get_mut("t1")
            .unwrap()
            .iter_mut()
            .find(|q| q.id == "m4")
        {
            m4.state = "queued".into();
            m4.manual_paused = false;
        }
        crate::queue_edit::begin_edit(
            &mut store,
            "t1",
            "m4",
            "e-sys",
            &json!({"originalText": "系统暂停项", "clientUserMessageId": "cid-m4", "createdAt": 100}),
        )
        .unwrap();
        store.data.queue_gates.insert(
            "t1".into(),
            QueueGate {
                phase: "recovering".into(),
                ..Default::default()
            },
        );
        crate::queue_edit::cancel_edit(&mut store, "t1", "e-sys", &json!({"editId": "e-sys"}))
            .unwrap();
        let m4_after = store.data.queues["t1"]
            .iter()
            .find(|q| q.id == "m4")
            .unwrap();
        assert_eq!(m4_after.state, "paused");
        assert!(!m4_after.manual_paused);

        // cancel 终态同指纹幂等 & 异指纹冲突
        let cancel_idem =
            crate::queue_edit::cancel_edit(&mut store, "t1", "e-sys", &json!({"editId": "e-sys"}))
                .unwrap();
        assert!(!cancel_idem.mutated);
        let cancel_conflict = crate::queue_edit::commit_edit(
            &mut store,
            "t1",
            "e-sys",
            &json!({"prompt": "尝试提交已取消编辑"}),
        )
        .unwrap_err()
        .downcast::<crate::ApiError>()
        .unwrap();
        assert_eq!(cancel_conflict.status_code(), 409);
        assert_eq!(cancel_conflict.message, "此次编辑已按其他内容完成");
    }

    #[test]
    fn codex_store_commit_compacts_completed_edits_via_shared_helper_and_skips_noop() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(directory.path()).unwrap();
        let initial_rev = store.revision;

        // commit_if_changed 返回 false 时不递增 revision 也不写库
        let (_, mutated) = store
            .commit_if_changed(|data| {
                data.thread_pins.insert("should-not-persist".into());
                Ok(((), false))
            })
            .unwrap();
        assert!(!mutated);
        assert_eq!(store.revision, initial_rev);
        assert!(!store.data.thread_pins.contains("should-not-persist"));

        // 插入 260 条已结束编辑与 1 条进行中编辑，验证 compact_edits_map 裁剪到 256 并保留 editing 原载荷
        store
            .commit(|data| {
                for index in 0..260usize {
                    let mut orig = test_queued(&format!("m-{index:03}"), "queued");
                    orig.payload = json!({
                        "prompt": format!("done-{index:03}"),
                        "images": [{"dataUrl": "data:image/png;base64,AAAA"}],
                    });
                    data.edits.insert(
                        format!("edit-{index:03}"),
                        Edit {
                            thread_id: "t1".into(),
                            message_id: format!("m-{index:03}"),
                            state: if index % 2 == 0 {
                                "committed"
                            } else {
                                "canceled"
                            }
                            .into(),
                            original: orig,
                            result: json!({"ok": true}),
                            terminal_fingerprint: Some(format!("fp-{index:03}")),
                        },
                    );
                }
                let mut active = test_queued("m-active", "editing");
                active.payload = json!({
                    "prompt": "保留中的草稿",
                    "images": [{"dataUrl": "data:image/png;base64,BBBB"}],
                });
                data.edits.insert(
                    "edit-000-active".into(),
                    Edit {
                        thread_id: "t1".into(),
                        message_id: "m-active".into(),
                        state: "editing".into(),
                        original: active,
                        result: Value::Null,
                        terminal_fingerprint: None,
                    },
                );
                Ok(())
            })
            .unwrap();

        assert_eq!(
            store.data.edits.len(),
            crate::queue_edit::MAX_COMPLETED_QUEUE_EDITS + 1
        );
        // 最早 4 条已结束记录（edit-000 .. edit-003）被淘汰
        for evicted in ["edit-000", "edit-001", "edit-002", "edit-003"] {
            assert!(!store.data.edits.contains_key(evicted));
        }
        assert!(store.data.edits.contains_key("edit-004"));
        assert_eq!(
            store.data.edits["edit-004"].original.payload,
            json!({"prompt": ""})
        );
        // 进行中的草稿即使字典序靠前也不会被淘汰且保留原载荷
        assert_eq!(
            store.data.edits["edit-000-active"].original.payload["prompt"],
            "保留中的草稿"
        );
        assert!(
            store.data.edits["edit-000-active"].original.payload["images"]
                .as_array()
                .is_some_and(|images| images.len() == 1)
        );
    }

    #[test]
    fn codex_queue_snapshot_and_edit_state_view_use_unified_queue_edit_builders() {
        let mut data = Data::default();
        let mut orig = test_queued("m1", "queued");
        orig.payload = json!({
            "prompt": "合并引用后的文本",
            "inputPrompt": "纯输入正文",
            "clientUserMessageId": "cid-m1",
        });
        data.edits.insert(
            "e-active".into(),
            Edit {
                thread_id: "t1".into(),
                message_id: "m1".into(),
                state: "editing".into(),
                original: orig.clone(),
                result: Value::Null,
                terminal_fingerprint: None,
            },
        );
        data.edits.insert(
            "e-done".into(),
            Edit {
                thread_id: "t1".into(),
                message_id: "m2".into(),
                state: "committed".into(),
                original: test_queued("m2", "queued"),
                result: json!({"ok": true, "editId": "e-done", "editState": "committed"}),
                terminal_fingerprint: Some("fp-done".into()),
            },
        );
        data.edits.insert(
            "e-other".into(),
            Edit {
                thread_id: "t2".into(),
                message_id: "m3".into(),
                state: "editing".into(),
                original: test_queued("m3", "queued"),
                result: Value::Null,
                terminal_fingerprint: None,
            },
        );

        let snap = data.queue("t1", "ep1", 3);
        let edits = snap["queuedEdits"].as_array().unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0]["editId"], "e-active");
        assert_eq!(edits[0]["messageId"], "m1");
        assert_eq!(edits[0]["editState"], "editing");
        assert_eq!(edits[0]["originalText"], "纯输入正文");

        let active_view = crate::queue_edit::build_queue_edit_state_view(
            snap.clone(),
            "t1",
            "e-active",
            Some(data.edits["e-active"].as_edit_ref("e-active")),
            false,
        )
        .unwrap();
        assert_eq!(active_view["messageId"], "m1");
        assert_eq!(active_view["editState"], "editing");
        assert_eq!(active_view["canResume"], true);
        assert_eq!(active_view["canDismiss"], false);
        assert_eq!(active_view["draftText"], "纯输入正文");
        assert!(active_view["message"].is_object());

        let done_view = crate::queue_edit::build_queue_edit_state_view(
            snap.clone(),
            "t1",
            "e-done",
            Some(data.edits["e-done"].as_edit_ref("e-done")),
            false,
        )
        .unwrap();
        assert_eq!(done_view["messageId"], "m2");
        assert_eq!(done_view["editState"], "committed");
        assert_eq!(done_view["canResume"], false);
        assert_eq!(done_view["canDismiss"], true);
        assert_eq!(done_view["operationFingerprint"], "fp-done");
        assert!(done_view["message"].is_null());

        let cross_err = crate::queue_edit::build_queue_edit_state_view(
            snap.clone(),
            "t1",
            "e-other",
            Some(data.edits["e-other"].as_edit_ref("e-other")),
            false,
        )
        .unwrap_err();
        assert_eq!(cross_err.status_code(), 409);
        assert_eq!(cross_err.message, "编辑标识不属于此会话");

        let missing_view = crate::queue_edit::build_queue_edit_state_view::<Queued>(
            snap,
            "t1",
            "e-missing",
            None,
            false,
        )
        .unwrap();
        assert_eq!(missing_view["editState"], "missing");
        assert_eq!(missing_view["canDismiss"], true);
        assert!(missing_view["messageId"].is_null());
    }
}
