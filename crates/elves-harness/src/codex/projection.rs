use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use serde_json::{Value, json};

use super::super::recent_priority::RecentPriority;
use super::projects::push_unique_absolute_root;
use crate::item_ref::{FrameMut, FrameRef};
use elves_core::now_ms;

const MAX_EVENTS: usize = 2048;
const MAX_NOTIFICATIONS: usize = 256;

struct CompactionRecord {
    thread_id: String,
    turn_id: String,
    item: Value,
    position_at_ms: u64,
    sequence: u64,
    usage_received: bool,
}

/// 按 `(turnId, item.id)` 替换并追加压缩转录事件，防止同一压缩条目在 `transcriptEvents` 中重复出现。
fn upsert_compaction_transcript_event(events: &mut Vec<Value>, record: &CompactionRecord) {
    events.retain(|entry| {
        entry["turnId"] != record.turn_id || entry["item"]["id"] != record.item["id"]
    });
    events.push(json!({"turnId": record.turn_id, "item": record.item}));
}

struct PlanSnapshot {
    plan: Value,
    revision: u64,
}

pub(super) struct Projection {
    recent_priority: Option<Arc<RecentPriority>>,
    pub epoch: String,
    pub sequence: u64,
    pub generation: String,
    generation_index: u64,
    hidden_threads: HashSet<String>,
    deleted_threads: HashSet<String>,
    /// OPT-017：与 `Store::data.manual_unread_threads` 同步的 Codex 主会话手动未读集合，供侧栏与详情单源投影。
    manual_unread: HashSet<String>,
    pub threads: HashMap<String, Value>,
    pub subagents: super::subagents::SubagentState,
    pub sides: super::sides::SideState,
    pub persistent_sides: HashMap<String, String>,
    pub requests: HashMap<String, Value>,
    pub active: HashMap<String, String>,
    /// 记录各会话最近已知的轮次 ID（含已结束末轮），供紧随 `turn/completed` 到达的 `thread/goal/updated(complete)` 精准锚定。
    last_turn_ids: HashMap<String, String>,
    /// 各会话原生 `thread/goal/*` 通知修订号，防止飞行中的 `reads.rs::thread()` 回写旧 `thread/goal/get` 快照覆盖新状态。
    goal_revisions: HashMap<String, u64>,
    /// 内存级目标完成轮次记录（按 thread_id 保存），供实时广播后立即刷历史时补齐。
    goal_records: HashMap<String, Vec<Value>>,
    /// 待落盘的新增目标完成锚点（供 `codex/mod.rs` 事件循环取出后写入 `store.data.goal_completions`）。
    pending_goal_completions: HashMap<String, (String, Value)>,
    /// 仅当 `thread/goal/updated(complete)` 未命中去重/隐藏/临时侧边且内存无已知轮次 ID 时登记，
    /// 供 `codex/mod.rs` 显式回查一次 `latest_turn` 补齐锚定，避免误触发冗余 RPC 或错绑新轮次。
    pending_goal_turn_lookups: HashMap<String, (Value, u64)>,
    // 用户要求重装后按原生现状恢复执行与压缩；异步读取只能接替读取开始前的状态，不能覆盖期间的新事件。
    activity_revisions: HashMap<String, u64>,
    pub queue_turn_outcomes: HashMap<String, Value>,
    pub compactions: HashMap<String, Value>,
    /// 手动压缩临时切换到独立压缩模型时，记录本次压缩使用的显式模型名供事件卡片展示。
    pub pending_compaction_models: HashMap<String, String>,
    // 每个主会话仅保留当前轮次的首个原生模型输出时间；服务重启或旧历史缺失时不估算。
    first_token_observations: HashMap<String, (String, Option<u64>)>,
    pub generation_timings: HashMap<String, crate::generation_metrics::GenerationTiming>,
    compaction_records: VecDeque<CompactionRecord>,
    // 用户要求新开页面立即恢复已收到的任务；每个独立引擎只保留各会话/轮次最新计划，
    // 不依赖浏览器是否正在查看，也不从 Codex App 或未包含计划的原生历史推测。
    plans: HashMap<(String, String), PlanSnapshot>,
    retired_plan_turns: HashSet<(String, String)>,
    completed: VecDeque<String>,
    events: VecDeque<(u64, Value)>,
    notifications: VecDeque<Value>,
    pending_notifications: HashMap<String, Value>,
    notification_sequence: u64,
    /// 每个主会话发出过多少次 `remote/relatedThreadsChanged`；关联子智能体缓存据此判断是否过期（见 subagents.rs）。
    related_versions: HashMap<String, u64>,
    /// 新事件入队时的实时唤醒信号，供 Harness 事件直推循环零等待转发（消除 650ms 轮询攒批）。
    event_notify: Arc<tokio::sync::Notify>,
    /// 最近一次原生 `project/list` 返回的本地项目根目录纯内存快照（供跨项目文件边界校验零 RPC 读取）。
    pub native_project_roots: Vec<std::path::PathBuf>,
    /// OPT-020：按 `(threadId, itemId)` 暂存前序 `item/started (type: "fileChange")` 的 `changes` 列表，
    /// 供后续只带 `itemId` 的 `item/fileChange/requestApproval` 关联补全 `approvalFiles`。
    pending_file_changes: HashMap<(String, String), Value>,
    /// AC-R2-08：记录各 Codex 会话当前活跃轮次启动时实际生效的权限模式，供本轮审批卡顶栏原因联动。
    active_turn_permission_modes: HashMap<String, String>,
    /// AC-R2-08：记录各 Codex 会话当前已保存的目标权限模式（下轮生效），与 `SessionPermissions` 同步。
    target_permission_modes: HashMap<String, String>,
}

impl Default for Projection {
    fn default() -> Self {
        Self {
            recent_priority: None,
            epoch: format!("harness-{}", uuid::Uuid::new_v4()),
            sequence: 0,
            generation: String::new(),
            generation_index: 0,
            hidden_threads: HashSet::new(),
            deleted_threads: HashSet::new(),
            manual_unread: HashSet::new(),
            threads: HashMap::new(),
            subagents: super::subagents::SubagentState::default(),
            sides: super::sides::SideState::default(),
            persistent_sides: HashMap::new(),
            requests: HashMap::new(),
            active: HashMap::new(),
            last_turn_ids: HashMap::new(),
            goal_revisions: HashMap::new(),
            goal_records: HashMap::new(),
            pending_goal_completions: HashMap::new(),
            pending_goal_turn_lookups: HashMap::new(),
            activity_revisions: HashMap::new(),
            queue_turn_outcomes: HashMap::new(),
            compactions: HashMap::new(),
            pending_compaction_models: HashMap::new(),
            first_token_observations: HashMap::new(),
            generation_timings: HashMap::new(),
            compaction_records: VecDeque::new(),
            plans: HashMap::new(),
            retired_plan_turns: HashSet::new(),
            completed: VecDeque::new(),
            events: VecDeque::new(),
            notifications: VecDeque::new(),
            pending_notifications: HashMap::new(),
            notification_sequence: 0,
            related_versions: HashMap::new(),
            event_notify: Arc::new(tokio::sync::Notify::new()),
            native_project_roots: Vec::new(),
            pending_file_changes: HashMap::new(),
            active_turn_permission_modes: HashMap::new(),
            target_permission_modes: HashMap::new(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum IngestFlow {
    /// 继续后续流程并在末尾剥离内部键后 `self.push(frame)`。
    Continue,
    /// 已拦截或已自行处理推流，直接从 `ingest_at` 返回，不执行末尾 `self.push(frame)`。
    Stop,
}

struct IngestMeta<'a> {
    method: &'a str,
    thread_id: &'a str,
    generation: &'a str,
    observed_at: u64,
    is_side: bool,
}

impl Projection {
    pub fn with_recent_priority(recent_priority: Arc<RecentPriority>) -> Self {
        Self {
            recent_priority: Some(recent_priority),
            ..Self::default()
        }
    }

    pub fn with_recent_priority_and_notify(
        recent_priority: Arc<RecentPriority>,
        event_notify: Arc<tokio::sync::Notify>,
    ) -> Self {
        Self {
            recent_priority: Some(recent_priority),
            event_notify,
            ..Self::default()
        }
    }

    pub(super) fn priority_runtime_changed(&self) {
        if let Some(priority) = &self.recent_priority {
            priority.runtime_changed();
        }
    }

    fn promote_priority<'a>(&'a self, mut id: &'a str) {
        let Some(priority) = &self.recent_priority else {
            return;
        };
        // 侧边的真实执行及审批沿用主会话的注意状态，不能把侧边子会话单独列入优先事项。
        let mut visited = HashSet::new();
        loop {
            if !visited.insert(id) || self.is_deleted(id) || self.hidden_threads.contains(id) {
                return;
            }
            if let Some(parent) = self
                .sides
                .threads
                .get(id)
                .map(|side| &side.parent)
                .or_else(|| self.persistent_sides.get(id))
            {
                id = parent;
            } else {
                break;
            }
        }
        priority.promote(id);
    }

    pub fn is_deleted(&self, id: &str) -> bool {
        self.deleted_threads.contains(id)
    }

    pub fn is_hidden(&self, id: &str) -> bool {
        self.hidden_threads.contains(id)
    }

    /// 缓存原生 `project/list` 返回的本地项目根目录，供跨项目文件只读核验与历史编辑 mention 保留零 RPC 消费。
    /// 原生 `project/list` 的 `roots` 数组元素为 `{ "path": "<abs_path>" }` 对象（同时兼容纯字符串格式）。
    pub fn record_native_project_roots(&mut self, projects: &[Value]) {
        let mut roots = Vec::new();
        let mut seen = HashSet::new();
        for project in projects {
            let mut candidates: Vec<&str> = Vec::new();
            if let Some(cwd) = project["cwd"].as_str() {
                candidates.push(cwd);
            }
            if let Some(arr) = project["roots"].as_array() {
                for entry in arr {
                    if let Some(p) = entry["path"].as_str().or_else(|| entry.as_str()) {
                        candidates.push(p);
                    }
                }
            }
            for raw in candidates {
                push_unique_absolute_root(&mut roots, &mut seen, raw);
            }
        }
        self.native_project_roots = roots;
    }

    /// 活跃主会话/子智能体的工作目录内存快路径：仅在未删除、未隐藏且已同步非空 cwd 时命中，
    /// 供高频只读 workspaceContext 查询跳过跨进程 thread/read RPC。
    pub fn cached_thread_cwd(&self, id: &str) -> Option<&str> {
        if self.deleted_threads.contains(id) || self.hidden_threads.contains(id) {
            return None;
        }
        self.threads
            .get(id)
            .or_else(|| self.subagents.threads.get(id))
            .and_then(|thread| thread["cwd"].as_str())
            .filter(|cwd| !cwd.is_empty())
    }

    /// 主会话的关联版本：每次为它发出 `remote/relatedThreadsChanged` 都会递增。
    pub fn related_version(&self, id: &str) -> u64 {
        self.related_versions.get(id).copied().unwrap_or(0)
    }

    pub fn forget_deleted_thread(&mut self, id: &str) {
        // 删除事实跨引擎重连保留；迟到的原生快照、状态和审批不能复活此 ID。
        self.manual_unread.remove(id);
        if self.deleted_threads.insert(id.to_owned())
            && let Some(priority) = &self.recent_priority
        {
            priority.forget(id);
        }
        if let Some(parent) = self.persistent_sides.remove(id) {
            self.push(json!({"method":"remote/relatedThreadsChanged","params":{"threadId":parent,"closedThreadIds":[id]}}));
        }
        self.clear_side_runtime(id);
        self.related_versions.remove(id);
        self.queue_turn_outcomes.remove(id);
        self.first_token_observations.remove(id);
        self.generation_timings.remove(id);
        self.last_turn_ids.remove(id);
        self.goal_revisions.remove(id);
        self.goal_records.remove(id);
        self.pending_goal_completions.remove(id);
        self.pending_goal_turn_lookups.remove(id);
        self.active_turn_permission_modes.remove(id);
        self.target_permission_modes.remove(id);
        self.plans.retain(|(thread, _), _| thread != id);
        self.retired_plan_turns.retain(|(thread, _)| thread != id);
        self.notifications.retain(|entry| entry["threadId"] != id);
        self.pending_notifications
            .retain(|_, entry| entry["threadId"] != id);
    }

    pub fn register_side(&mut self, id: String, side: super::sides::SideThread, view: Value) {
        self.hidden_threads.remove(&id);
        self.sides.threads.insert(id.clone(), side);
        self.threads.insert(id.clone(), view);
        self.side_changed(&id);
    }

    pub fn side_changed(&mut self, id: &str) {
        if let Some(side) = self.sides.threads.get(id) {
            let related = json!({"method":"remote/relatedThreadsChanged","params":{
                "threadId":side.parent,"closedThreadIds":if side.closed {json!([id])} else {json!([])}}});
            let queue = side.queue_snapshot();
            self.push(related);
            self.push(json!({"method":"thread/queue/changed","params":queue}));
        }
    }

    pub fn close_side(&mut self, id: &str) {
        if let Some(side) = self.sides.threads.get_mut(id) {
            side.closed = true;
            side.closing = false;
            side.turns.clear();
            side.metrics = Default::default();
            side.sent.clear();
            side.clear_queue();
        }
        self.clear_side_runtime(id);
        self.plans.retain(|(thread, _), _| thread != id);
        self.side_changed(id);
    }

    pub fn expire_side(&mut self, id: &str) {
        if let Some(side) = self.sides.threads.get_mut(id) {
            side.expire();
        }
        self.clear_side_runtime(id);
        self.side_changed(id);
    }

    fn clear_side_runtime(&mut self, id: &str) {
        self.active.remove(id);
        self.active_turn_permission_modes.remove(id);
        self.threads.remove(id);
        self.forget_compactions(id);
        let requests: Vec<_> = self
            .requests
            .iter()
            .filter(|(_, request)| request["params"]["threadId"] == id)
            .map(|(key, _)| key.clone())
            .collect();
        for key in requests {
            self.resolve(&key);
        }
    }

    pub fn push(&mut self, event: Value) {
        if event["method"] == "thread/deleted" {
            self.forget_deleted_thread(event["params"]["threadId"].as_str().unwrap_or(""));
        }
        if event["method"] == "remote/relatedThreadsChanged"
            && let Some(parent) = event["params"]["threadId"].as_str()
        {
            *self.related_versions.entry(parent.to_owned()).or_default() += 1;
        }
        self.sequence += 1;
        self.events.push_back((self.sequence, event));
        while self.events.len() > MAX_EVENTS {
            self.events.pop_front();
        }
        self.event_notify.notify_one();
    }

    pub fn events(&self, payload: &Value) -> Value {
        let cursor = payload["cursor"].as_u64().unwrap_or(0);
        let reset = payload["epoch"] != self.epoch
            || cursor > self.sequence
            || self
                .events
                .front()
                .is_some_and(|(sequence, _)| cursor.saturating_add(1) < *sequence);
        let events: Vec<_> = self
            .events
            .iter()
            .filter(|(sequence, _)| !reset && *sequence > cursor)
            .map(|(_, value)| value.clone())
            .collect();
        json!({"ok":true,"epoch":self.epoch,"cursor":self.sequence,"reset":reset,
            "nativeBridge":"harness","writeAvailable":true,"events":events})
    }

    pub fn requests_for(&self, thread_id: &str) -> Vec<Value> {
        self.requests
            .values()
            .filter(|r| r["params"]["threadId"] == thread_id)
            .cloned()
            .map(|mut request| {
                crate::public_sanitize::sanitize_public_request(&mut request);
                request
            })
            .collect()
    }

    /// OPT-017：更新 Codex 主会话手动未读叠加态（仅与持久化 `manual_unread_threads` 同步）。
    pub(super) fn set_manual_unread(&mut self, id: &str, unread: bool) -> bool {
        if unread {
            self.manual_unread.insert(id.to_owned())
        } else {
            self.manual_unread.remove(id)
        }
    }

    pub(super) fn is_manual_unread(&self, id: &str) -> bool {
        self.manual_unread.contains(id)
    }

    pub(super) fn set_active_turn_permission_mode(&mut self, thread_id: &str, mode: &str) {
        let trimmed = mode.trim();
        if trimmed.is_empty() {
            self.active_turn_permission_modes.remove(thread_id);
        } else {
            self.active_turn_permission_modes
                .insert(thread_id.to_owned(), trimmed.to_owned());
        }
    }

    pub(super) fn clear_active_turn_permission_mode(&mut self, thread_id: &str) {
        self.active_turn_permission_modes.remove(thread_id);
    }

    #[cfg(test)]
    pub(super) fn active_turn_permission_mode(&self, thread_id: &str) -> Option<&str> {
        self.active_turn_permission_modes
            .get(thread_id)
            .map(String::as_str)
    }

    pub(super) fn set_target_permission_mode(&mut self, thread_id: &str, mode: &str) {
        let trimmed = mode.trim();
        if trimmed.is_empty() {
            self.target_permission_modes.remove(thread_id);
        } else {
            self.target_permission_modes
                .insert(thread_id.to_owned(), trimmed.to_owned());
        }
    }

    fn approval_permission_context<'a>(
        &'a self,
        thread_id: &str,
    ) -> crate::approval_view::CodexPermissionRequestContext<'a> {
        let active_turn_mode = self
            .active_turn_permission_modes
            .get(thread_id)
            .map(String::as_str)
            .or_else(|| {
                self.sides
                    .threads
                    .get(thread_id)
                    .and_then(|side| side.metadata["permissionMode"].as_str())
            });
        let target_mode = self
            .target_permission_modes
            .get(thread_id)
            .map(String::as_str);
        crate::approval_view::CodexPermissionRequestContext {
            active_turn_mode,
            target_mode,
        }
    }

    /// AC-R2-08：目标权限更新后重算该会话所有挂起审批卡的 `approvalHeaderHint`，有变化时立即重推 `remote/requestsChanged`。
    pub(super) fn refresh_pending_approval_hints(&mut self, thread_id: &str) -> bool {
        let active_owned = self
            .approval_permission_context(thread_id)
            .active_turn_mode
            .map(str::to_owned);
        let target_owned = self.target_permission_modes.get(thread_id).cloned();
        let ctx = crate::approval_view::CodexPermissionRequestContext {
            active_turn_mode: active_owned.as_deref(),
            target_mode: target_owned.as_deref(),
        };
        let mut changed = false;
        for request in self.requests.values_mut() {
            if request["params"]["threadId"].as_str() == Some(thread_id) {
                changed |= crate::approval_view::refresh_codex_approval_header_hint(request, ctx);
            }
        }
        if changed {
            self.push(json!({
                "method": "remote/requestsChanged",
                "params": {
                    "threadId": thread_id,
                    "requests": self.requests_for(thread_id),
                    "requestsEpoch": self.epoch,
                    "requestsRevision": self.sequence + 1
                }
            }));
        }
        changed
    }

    /// 结合内存投影与最新原生快照判断主会话是否处于执行中或待审批/回复态。
    pub(super) fn is_active_or_waiting(&self, thread_id: &str, thread: &Value) -> bool {
        let status = thread["status"]
            .as_str()
            .or_else(|| thread["status"]["type"].as_str());
        let active = self.active.contains_key(thread_id)
            || matches!(status, Some("active" | "inProgress" | "running"));
        let waiting = self.is_waiting_interaction(thread_id)
            || Self::status_waiting_interaction(&thread["status"]);
        active || waiting
    }

    /// OPT-003：判断快照 `status` 是否处于审批或问答等待态（兼容重连/重启后内存请求表清空但原生 `activeFlags` 仍保留等待态的场景）。
    pub(super) fn status_waiting_interaction(status: &Value) -> bool {
        let kind = status.as_str().or_else(|| status["type"].as_str());
        kind == Some("waiting") || crate::service_history::status_has_waiting_active_flags(status)
    }

    /// OPT-003：综合内存实时请求与快照 `status.activeFlags` 判断会话是否存在待处理审批或问答。
    pub(super) fn is_waiting_interaction(&self, thread_id: &str) -> bool {
        !self.requests_for(thread_id).is_empty()
            || self
                .threads
                .get(thread_id)
                .is_some_and(|thread| Self::status_waiting_interaction(&thread["status"]))
    }

    pub fn thread(&self, thread_id: &str, mut thread: Value) -> Value {
        // 过期侧边保留最终内容，但不能沿用旧快照的运行、审批或压缩状态。
        if thread["sideThreadExpired"] == true {
            thread["status"] = json!({"type":"idle"});
            thread["requests"] = json!([]);
            thread["requestsKnown"] = json!(true);
            thread["requestsEpoch"] = json!(&self.epoch);
            thread["requestsRevision"] = json!(self.sequence);
            thread["priority"] = json!({"status":thread["status"],"active":false,"eligible":true,
                "attentionState":if thread["hasUnreadTurn"] == true {"unread"} else {"idle"}});
            return thread;
        }
        if let Some(snapshot) = self.threads.get(thread_id) {
            for field in [
                "status",
                "model",
                "reasoningEffort",
                "goal",
                "tokenUsage",
                "readState",
                "lastTurnOutcome",
            ] {
                if let Some(value) = snapshot.get(field) {
                    thread[field] = value.clone();
                }
            }
        }
        if let Some(unread) = self
            .threads
            .get(thread_id)
            .and_then(|snapshot| snapshot["hasUnreadTurn"].as_bool())
            .filter(|_| thread["serviceSide"] != true || thread["ephemeral"] == false)
        {
            thread["hasUnreadTurn"] = json!(unread);
        }
        // OPT-017：主会话本地手动未读叠加层（排除侧边/子智能体/归档），防止原生 firstUnread=null 快照覆盖用户手动标未读。
        let is_main_thread = thread["archived"] != true
            && thread["serviceSide"] != true
            && thread["attachedToThreadId"].is_null()
            && thread["threadSource"] != "subagent";
        if is_main_thread && self.manual_unread.contains(thread_id) {
            thread["hasUnreadTurn"] = json!(true);
        }
        thread["requests"] = json!(self.requests_for(thread_id));
        thread["requestsKnown"] = json!(thread["status"]["type"] != "unknown");
        thread["requestsEpoch"] = json!(&self.epoch);
        thread["requestsRevision"] = json!(self.sequence);
        // 目录复用旧摘要时，活动/等待状态仍以本轮事件为准，不能沿用缓存中的 idle 优先级。
        let status = thread["status"]
            .as_str()
            .or_else(|| thread["status"]["type"].as_str());
        let active = matches!(status, Some("active" | "inProgress" | "running"))
            || self.active.contains_key(thread_id);
        let waiting = thread["requests"]
            .as_array()
            .is_some_and(|requests| !requests.is_empty())
            || status == Some("waiting")
            || crate::service_history::status_has_waiting_active_flags(&thread["status"]);
        let failed = matches!(
            thread["lastTurnOutcome"]["kind"].as_str(),
            Some("failed" | "rateLimit")
        ) || thread["lastTurnOutcome"]["status"] == "failed";
        thread["priority"] = json!({
            "status":thread["status"],"active":active,"eligible":true,
            "attentionState":if waiting {"waiting"} else if active {"active"}
                else if failed {"error"}
                else if thread["hasUnreadTurn"] == true {"unread"} else {"idle"},
            "error":failed
        });
        self.decorate_compaction(thread_id, &mut thread);
        thread
    }

    pub fn compaction_revision(&self, id: &str) -> u64 {
        self.compaction_records
            .iter()
            .rev()
            .find(|record| record.thread_id == id)
            .map_or(0, |record| record.sequence)
    }

    pub(super) fn activity_version(&self, id: &str) -> (String, u64) {
        (
            self.generation.clone(),
            self.activity_revisions.get(id).copied().unwrap_or(0),
        )
    }

    pub(super) fn activity_changed(&mut self, id: &str) {
        *self.activity_revisions.entry(id.to_owned()).or_default() += 1;
    }

    pub(super) fn reconcile_native_activity(
        &mut self,
        id: &str,
        version: &(String, u64),
        native: &Value,
        latest: Option<&Value>,
    ) {
        if self.is_deleted(id) || native["id"] != id || self.activity_version(id) != *version {
            return;
        }
        let status = &native["status"];
        let status_type = status.as_str().or_else(|| status["type"].as_str());
        let running = matches!(status_type, Some("active" | "inProgress" | "running"));
        let idle = matches!(
            status_type,
            Some(
                "idle"
                    | "notLoaded"
                    | "systemError"
                    | "completed"
                    | "failed"
                    | "interrupted"
                    | "cancelled"
                    | "canceled"
            )
        );
        if !running && !idle {
            return;
        }
        let mut changed = false;
        let snapshot = self
            .threads
            .entry(id.to_owned())
            .or_insert_with(|| json!({}));
        if snapshot["status"] != *status {
            snapshot["status"] = status.clone();
            changed = true;
        }
        if idle {
            changed |= self.active.remove(id).is_some();
            self.active_turn_permission_modes.remove(id);
        }
        if let Some(turn) = latest {
            let turn_id = turn["id"].as_str().unwrap_or("");
            let terminal = matches!(
                turn["status"].as_str(),
                Some("completed" | "failed" | "interrupted" | "cancelled" | "canceled")
            );
            let turn_running = turn["status"] == "inProgress";
            if running
                && turn_running
                && !turn_id.is_empty()
                && self.active.get(id).is_none_or(|active| active != turn_id)
            {
                self.active.insert(id.to_owned(), turn_id.to_owned());
                changed = true;
            }
            let items = turn["items"].as_array();
            for item in items
                .into_iter()
                .flatten()
                .filter(|item| item["type"] == "contextCompaction")
            {
                let item_id = item["id"].as_str().unwrap_or("");
                if turn_id.is_empty() || item_id.is_empty() {
                    continue;
                }
                // 原生旧版本的压缩条目没有 status：仅在完整的当前执行轮次中、末项仍是该压缩时恢复进行中。
                // 结束取同一条目的原生终态或所属轮次终态；重连时间不能补成压缩开始时间或耗时。
                let item_terminal = matches!(
                    item["status"].as_str(),
                    Some("completed" | "failed" | "interrupted" | "cancelled" | "canceled")
                ) || item["completed"] == true
                    || turn["completedItemIds"][item_id] == true;
                let completed = terminal || item_terminal;
                let active = running
                    && turn_running
                    && !completed
                    && (item["status"] == "inProgress"
                        || item["completed"] == false
                        || turn["itemsView"] == "full"
                            && items.and_then(|rows| rows.last()) == Some(item));
                if !completed && !active {
                    continue;
                }
                let already_completed = self
                    .compaction_event(id, turn_id, item_id)
                    .is_some_and(|record| record["completed"] == true);
                if active && already_completed {
                    continue;
                }
                let previous = self.compaction_event(id, turn_id, item_id);
                if previous.is_none() || completed && !already_completed {
                    let mut item = item.clone();
                    item["status"] = if completed {
                        if terminal && !turn["error"].is_null() {
                            json!("failed")
                        } else if terminal {
                            turn["status"].clone()
                        } else {
                            item["status"].clone()
                        }
                    } else {
                        json!("inProgress")
                    };
                    self.remember_compaction(id, turn_id, item, completed, false);
                    changed = true;
                }
                if active {
                    let value = json!({"state":"running","turnId":turn_id,"itemId":item_id});
                    if self.compactions.get(id) != Some(&value) {
                        self.compactions.insert(id.to_owned(), value);
                        changed = true;
                    }
                } else if self
                    .compactions
                    .get(id)
                    .is_some_and(|value| value["turnId"] == turn_id && value["itemId"] == item_id)
                {
                    self.compactions.remove(id);
                    changed = true;
                }
            }
        }
        if changed {
            self.activity_changed(id);
            self.priority_runtime_changed();
            // 只通知重新读取已核对的投影，不重放开始/完成事件，不制造未读、成功回执或自动重发。
            self.push(json!({"method":"remote/resync"}));
        }
    }

    pub fn forget_compactions(&mut self, id: &str) {
        self.compactions.remove(id);
        self.pending_compaction_models.remove(id);
        self.compaction_records
            .retain(|record| record.thread_id != id);
    }

    pub fn retire_turn_plan(&mut self, id: &str, turn_id: &str) {
        // 显式编辑回退只撤销被移除轮次；同代次迟到的计划事件也不能复活它。
        let key = (id.to_owned(), turn_id.to_owned());
        self.plans.remove(&key);
        self.retired_plan_turns.insert(key);
    }

    pub fn retire_history_turns(&mut self, id: &str, turns: &[String]) {
        // 历史编辑移除从原轮次开始的整个后缀；之前的计划和压缩记录必须保留。
        for turn in turns {
            self.retire_turn_plan(id, turn);
        }
        self.compaction_records
            .retain(|record| record.thread_id != id || !turns.contains(&record.turn_id));
        if self
            .generation_timings
            .get(id)
            .is_some_and(|timing| turns.contains(&timing.turn_id))
        {
            self.generation_timings.remove(id);
        }
        if let Some(rows) = self.goal_records.get_mut(id) {
            rows.retain(|row| {
                row["turnId"]
                    .as_str()
                    .is_none_or(|tid| !turns.iter().any(|r| r == tid))
            });
            if rows.is_empty() {
                self.goal_records.remove(id);
            }
        }
        if self
            .pending_goal_completions
            .get(id)
            .is_some_and(|(tid, _)| turns.contains(tid))
        {
            self.pending_goal_completions.remove(id);
        }
        if self
            .last_turn_ids
            .get(id)
            .is_some_and(|tid| turns.contains(tid))
        {
            self.last_turn_ids.remove(id);
        }
    }

    fn decorate_turn_plan(&self, id: &str, turn: &mut Value) {
        let Some(turn_id) = turn["id"].as_str() else {
            return;
        };
        let plan = self.plans.get(&(id.to_owned(), turn_id.to_owned()));
        turn["remotePlanEpoch"] = json!(self.epoch);
        if let Some(plan) = plan {
            // 空数组是原生明确清空，必须与尚未收到计划区分。
            turn["plan"] = plan.plan.clone();
            turn["remotePlanRevision"] = json!(plan.revision);
        }
    }

    pub fn compaction(&self, id: &str) -> Value {
        self.compactions.get(id).cloned().unwrap_or_else(|| {
            self.compaction_records
                .iter()
                .rev()
                .find(|record| record.thread_id == id)
                .map_or_else(
                    || json!({"state":"idle"}),
                    |record| json!({"state":"idle","turnId":record.turn_id,"itemId":record.item["id"]}),
                )
        })
    }

    pub fn decorate_compaction(&self, id: &str, thread: &mut Value) {
        if self.compactions.contains_key(id) || self.compaction_revision(id) > 0 {
            thread["compaction"] = self.compaction(id);
        } else if thread["compaction"].is_null() {
            thread["compaction"] = json!({"state":"idle"});
        }
        let events = thread["transcriptEvents"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut events = events;
        for record in self
            .compaction_records
            .iter()
            .filter(|record| record.thread_id == id)
        {
            upsert_compaction_transcript_event(&mut events, record);
        }
        thread["transcriptEvents"] = json!(events);
    }

    fn remember_compaction(
        &mut self,
        id: &str,
        turn_id: &str,
        mut item: Value,
        completed: bool,
        live: bool,
    ) {
        if id.is_empty() || turn_id.is_empty() || item["id"].as_str().is_none_or(str::is_empty) {
            return;
        }
        let mut position_at_ms = None;
        let mut usage_received = false;
        let explicit = item["compactionModel"]
            .as_str()
            .or_else(|| item["model"].as_str())
            .map(str::to_owned);
        // native item 自己带的型号才是原生证据；派发或首次开始时的型号分别标「指定」「推定」并冻结。
        if let Some(name) = explicit.as_deref().and_then(crate::compaction_facts::model) {
            item["compactionModel"] = json!(name);
            item["compactionModelSource"] = json!("native");
        }
        if let Some(index) = self.compaction_records.iter().position(|record| {
            record.thread_id == id && record.turn_id == turn_id && record.item["id"] == item["id"]
        }) {
            let previous = self.compaction_records.remove(index).unwrap();
            usage_received = previous.usage_received;
            position_at_ms = Some(previous.position_at_ms);
            if previous.item["completed"] == true && !completed {
                item = previous.item;
            } else {
                // 终态/重放可以缺字段。只合并同一条目的证据，空值不能抹掉已确认的型号和计时。
                for key in [
                    "hoverObservedStartedAtMs",
                    "hoverObservedCompletedAtMs",
                    "source",
                    "status",
                    "compactionAnchor",
                ] {
                    if item[key].is_null() && !previous.item[key].is_null() {
                        item[key] = previous.item[key].clone();
                    }
                }
                super::compaction_details::merge(&mut item, &previous.item);
            }
        }
        item["completed"] = json!(completed || item["completed"] == true);
        if position_at_ms.is_none() && live {
            if let Some(name) = self.pending_compaction_models.remove(id) {
                crate::compaction_facts::set_model(&mut item, Some(&name), "specified");
            } else if !completed {
                let metadata = self
                    .sides
                    .threads
                    .get(id)
                    .map(|s| &s.metadata)
                    .or_else(|| self.threads.get(id));
                crate::compaction_facts::set_model(
                    &mut item,
                    metadata.and_then(|t| t["model"].as_str()),
                    "inferred",
                );
            }
        }
        crate::compaction_facts::timing(&mut item);
        // 缺少原生开始时间时只用收帧时间给正文定位，不能把定位回退传成 Token hover 的实测起点。
        let position_at_ms = item["startedAtMs"]
            .as_u64()
            .or_else(|| item["hoverObservedStartedAtMs"].as_u64())
            .or(position_at_ms)
            .unwrap_or_else(now_ms);
        self.compaction_records.push_back(CompactionRecord {
            thread_id: id.to_owned(),
            turn_id: turn_id.to_owned(),
            item,
            position_at_ms,
            sequence: self.sequence + 1,
            usage_received,
        });
        // 与实时事件队列同上限；只淘汰已结束记录，进行中的压缩不能因其它会话活动而丢失。
        while self.compaction_records.len() > MAX_EVENTS {
            let Some(index) = self
                .compaction_records
                .iter()
                .position(|record| record.item["completed"] == true)
            else {
                break;
            };
            self.compaction_records.remove(index);
        }
    }

    pub(super) fn compaction_event(&self, id: &str, turn: &str, item: &str) -> Option<&Value> {
        self.compaction_records
            .iter()
            .rev()
            .find(|r| r.thread_id == id && r.turn_id == turn && r.item["id"] == item)
            .map(|r| &r.item)
    }

    pub(super) fn goal_records_for(&self, id: &str) -> Vec<Value> {
        self.goal_records.get(id).cloned().unwrap_or_default()
    }

    pub(super) fn goal_version(&self, id: &str) -> (String, u64) {
        (
            self.generation.clone(),
            self.goal_revisions.get(id).copied().unwrap_or(0),
        )
    }

    /// 持锁原子核对并回写原生 `thread/goal/get` 快照：
    /// 仅当读取期间同代次内未收到更新的 `thread/goal/*` 事件时写入并返回该快照，
    /// 否则保留投影中的更新值并返回它，彻底消除锁外二次加读锁 TOCTOU 与跨重连碰撞。
    pub(super) fn reconcile_native_goal(
        &mut self,
        id: &str,
        version: &(String, u64),
        goal: &Value,
    ) -> Value {
        if self.goal_version(id) != *version {
            return self
                .threads
                .get(id)
                .and_then(|t| t.get("goal"))
                .cloned()
                .unwrap_or_else(|| goal.clone());
        }
        self.threads
            .entry(id.to_owned())
            .or_insert_with(|| json!({}))["goal"] = goal.clone();
        goal.clone()
    }

    pub(super) fn take_pending_goal_completion(
        &mut self,
        id: &str,
    ) -> Option<(String, String, Value)> {
        self.pending_goal_completions
            .remove(id)
            .map(|(turn_id, item)| (id.to_owned(), turn_id, item))
    }

    pub(super) fn take_pending_goal_turn_lookup(&mut self, id: &str) -> Option<(Value, u64)> {
        self.pending_goal_turn_lookups.remove(id)
    }

    pub(super) fn remember_latest_turn_id(&mut self, id: &str, turn_id: &str) {
        if !turn_id.is_empty() && !self.active.contains_key(id) {
            self.last_turn_ids.insert(id.to_owned(), turn_id.to_owned());
        }
    }

    /// 判定会话是否存在核心活跃工作：运行中轮次、进行中压缩、待答复服务端请求或活跃目标。
    pub(super) fn has_active_work(&self, id: &str) -> bool {
        self.active.contains_key(id)
            || self.compactions.contains_key(id)
            || !self.requests_for(id).is_empty()
            || self
                .threads
                .get(id)
                .is_some_and(|thread| thread["goal"]["status"] == "active")
    }

    fn try_append_goal_completion_record(
        &mut self,
        id: &str,
        turn_id: &str,
        goal: &Value,
        observed_at: u64,
    ) -> Option<Value> {
        let item =
            super::goal_events::build_codex_goal_completed_item(goal, turn_id, observed_at, false)?;
        let already_recorded = self.goal_records.get(id).is_some_and(|rows| {
            super::goal_events::has_goal_completion_record(rows, turn_id, &item)
        });
        if already_recorded {
            return None;
        }
        self.goal_records
            .entry(id.to_owned())
            .or_default()
            .push(json!({"turnId": turn_id, "item": item}));
        Some(item)
    }

    /// 重启冷启动期间收到 `thread/goal/updated(complete)` 且内存 `last_turn_ids` 为空时，
    /// 由事件循环异步补查 `latest_turn` 后调用本方法补记旁路锚点并即时推送 `item/completed(goalCompleted)`。
    pub(super) fn record_goal_completion_for_turn(
        &mut self,
        id: &str,
        turn_id: &str,
        goal: &Value,
        observed_at: u64,
    ) -> Option<Value> {
        if turn_id.is_empty() || self.is_deleted(id) || self.sides.threads.contains_key(id) {
            return None;
        }
        let item = self.try_append_goal_completion_record(id, turn_id, goal, observed_at)?;
        self.last_turn_ids
            .entry(id.to_owned())
            .or_insert_with(|| turn_id.to_owned());
        self.push(json!({
            "method": "item/completed",
            "params": {
                "threadId": id,
                "turnId": turn_id,
                "item": item,
            }
        }));
        Some(item)
    }

    /// 检查投影层是否持有尚未落盘进 `latest_turn` 的活跃计划轮次或压缩记录（严格对齐 `history()` 补轮条件）：
    /// - 历史更早轮次的已完成压缩（`position_at_ms < latest_started_ms`）不视为未落盘，避免曾压缩会话指纹永久为 null；
    /// - 同轮压缩若原生 `latest_turn["items"]` 尚未包含该条目或尚未落盘终态，则返回 true 触发安全静默校准。
    pub(crate) fn has_unpersisted_latest_turn(
        &self,
        id: &str,
        latest_turn: Option<&Value>,
    ) -> bool {
        let latest_turn_id = latest_turn
            .and_then(|turn| turn.get("id").or_else(|| turn.get("turnId")))
            .and_then(Value::as_str);
        if let Some(active_turn_id) = self.active.get(id)
            && self
                .plans
                .contains_key(&(id.to_owned(), active_turn_id.clone()))
            && latest_turn_id != Some(active_turn_id.as_str())
        {
            return true;
        }
        let latest_started_ms = latest_turn.and_then(turn_started_ms);
        let latest_items = latest_turn.and_then(|turn| turn["items"].as_array());
        self.compaction_records
            .iter()
            .filter(|record| record.thread_id == id)
            .any(|record| {
                let record_completed = record.item["completed"] == true;
                if latest_turn_id == Some(record.turn_id.as_str()) {
                    // 同轮压缩：核对原生末轮 items 是否已落盘该条目及终态
                    let record_item_id = record.item["id"].as_str();
                    let found = latest_items.and_then(|items| {
                        items.iter().find(|item| {
                            record_item_id.is_some() && item["id"].as_str() == record_item_id
                        })
                    });
                    match found {
                        None => true,
                        Some(native) => {
                            record_completed
                                && native["completed"] != true
                                && !matches!(
                                    native["status"]
                                        .as_str()
                                        .or_else(|| native["status"]["type"].as_str()),
                                    Some(
                                        "completed"
                                            | "failed"
                                            | "interrupted"
                                            | "cancelled"
                                            | "canceled"
                                    )
                                )
                        }
                    }
                } else if !record_completed {
                    // 进行中的压缩尚未进入原生末轮
                    true
                } else {
                    // 已完成的压缩仅当晚于/等于当前末轮起始时间（或无末轮）时才可能是尚未落盘的最新独立压缩轮
                    latest_started_ms.is_none_or(|started| record.position_at_ms >= started)
                }
            })
    }

    pub fn history(&self, id: &str, mut history: Value, latest: bool) -> Value {
        let mut events = history["transcriptEvents"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let item_turn = history["turnId"].as_str().map(str::to_owned);
        let mut turns = history["data"].as_array().cloned().unwrap_or_default();
        // 原生轮次尚未进入历史页时，已收到的真实计划仍可展示；仅补当前执行轮次，
        // 不根据旧清单制造已完成轮次，也不改变原生分页游标。
        if latest
            && item_turn.is_none()
            && let Some(turn_id) = self.active.get(id)
            && self.plans.contains_key(&(id.to_owned(), turn_id.clone()))
            && !turns.iter().any(|turn| turn["id"] == turn_id.as_str())
        {
            turns.insert(
                0,
                json!({"id":turn_id,"status":"inProgress","items":[],
                "itemsView":"summary","itemsComplete":false,"itemsPageComplete":false}),
            );
        }
        let oldest = turns.iter().filter_map(turn_started_ms).min().unwrap_or(0);
        for record in self
            .compaction_records
            .iter()
            .filter(|record| record.thread_id == id)
        {
            let included = if let Some(turn_id) = &item_turn {
                *turn_id == record.turn_id
            } else {
                let exists = turns.iter().any(|turn| turn["id"] == record.turn_id);
                let started = record.position_at_ms;
                // 用户要求切回会话立即显示压缩；历史尚未落盘该轮时，以已收到的真实生命周期补齐。
                if !exists && latest && (record.item["completed"] != true || started >= oldest) {
                    let status = if record.item["completed"] != true {
                        "inProgress"
                    } else {
                        record.item["status"]
                            .as_str()
                            .filter(|status| {
                                matches!(
                                    *status,
                                    "failed" | "interrupted" | "cancelled" | "canceled"
                                )
                            })
                            .unwrap_or("completed")
                    };
                    let index = turns
                        .iter()
                        .position(|turn| turn_started_ms(turn).unwrap_or(0) < started)
                        .unwrap_or(turns.len());
                    turns.insert(
                        index,
                        json!({"id":record.turn_id,"status":status,
                        "startedAt":started / 1000,"turnStartedAtMs":started,"items":[],
                        "itemsView":"summary","itemsPageComplete":false,"itemsComplete":false}),
                    );
                    history["itemsPaginationByTurnId"][&record.turn_id] = json!({
                        "nextCursor":null,"hasMore":false,"complete":false,"pageComplete":false,
                        "direction":"older","order":"asc"});
                }
                exists || turns.iter().any(|turn| turn["id"] == record.turn_id)
            };
            if included {
                upsert_compaction_transcript_event(&mut events, record);
            }
        }
        if item_turn.is_none() {
            for turn in &mut turns {
                self.decorate_turn_plan(id, turn);
            }
            history["data"] = json!(turns);
        } else if let Some(turn_id) = item_turn {
            let mut turn = json!({"id":turn_id});
            self.decorate_turn_plan(id, &mut turn);
            for field in ["plan", "remotePlanEpoch", "remotePlanRevision"] {
                if let Some(value) = turn.get(field) {
                    history[field] = value.clone();
                }
            }
        }
        history["transcriptEvents"] = json!(events);
        history
    }

    pub fn ingest(&mut self, frame: Value) {
        let observed_at = FrameRef::new(&frame)
            .generation_observed_at_ms()
            .unwrap_or_else(now_ms);
        self.ingest_at(frame, observed_at);
    }

    fn ingest_at(&mut self, mut frame: Value, observed_at: u64) {
        let generation = FrameRef::new(&frame).generation().unwrap_or("").to_owned();
        if frame["method"] == "harness/connected" {
            self.ingest_connected(&frame, &generation);
            return;
        }
        // 进程代次只由连接建立事件更新；旧连接迟到的通知和断线不能覆盖新状态。
        if !generation.is_empty() && generation != self.generation {
            return;
        }
        let method = frame["method"].as_str().unwrap_or("").to_owned();
        if method == "harness/disconnected" {
            for timing in self.generation_timings.values_mut() {
                timing.disconnect();
            }
        }
        let id = frame["params"]["threadId"]
            .as_str()
            .or_else(|| frame["params"]["thread"]["id"].as_str())
            .unwrap_or("")
            .to_owned();
        if self.is_deleted(&id) && method != "thread/deleted" {
            return;
        }
        if matches!(
            method.as_str(),
            "thread/started" | "thread/status/changed" | "turn/started" | "turn/completed"
        ) || method.starts_with("item/")
            && frame["params"]["item"]["type"] == "contextCompaction"
        {
            self.activity_changed(&id);
        }
        // 历史编辑移除的轮次不能被同代次迟到的消息、计划或压缩事件重新放回正文。
        if let Some(turn_id) = frame["params"]["turnId"]
            .as_str()
            .or_else(|| frame["params"]["turn"]["id"].as_str())
            && self
                .retired_plan_turns
                .contains(&(id.clone(), turn_id.to_owned()))
        {
            return;
        }
        Self::stamp_item_hover_times(&method, &mut frame);
        if method == "turn/plan/updated"
            && self.ingest_plan_update(&id, &mut frame) == IngestFlow::Stop
        {
            return;
        }
        let is_side = self.sides.threads.contains_key(&id);
        let meta = IngestMeta {
            method: &method,
            thread_id: &id,
            generation: &generation,
            observed_at,
            is_side,
        };
        if self.observe_related_and_requests(&mut frame, &meta) == IngestFlow::Stop {
            return;
        }
        self.observe_generation_timing(&frame, &meta);
        match method.as_str() {
            "thread/started" => {
                if is_side {
                    // 早退推送侧边事件前同样剥离顶层内部控制键（_generation 等），避免泄漏至对外事件流（P1-3）。
                    crate::public_sanitize::sanitize_public_frame(&mut frame);
                    self.push(frame);
                    return;
                }
                if self.ingest_thread_started(&frame, &id) == IngestFlow::Stop {
                    return;
                }
            }
            "thread/status/changed" => {
                if frame["params"]["status"]["type"] == "idle" {
                    self.active.remove(&id);
                    self.active_turn_permission_modes.remove(&id);
                }
                if self
                    .threads
                    .get(&id)
                    .is_none_or(|thread| thread["status"] != frame["params"]["status"])
                {
                    self.priority_runtime_changed();
                }
                self.threads.entry(id.clone()).or_insert_with(|| json!({}))["status"] =
                    frame["params"]["status"].clone();
            }
            "thread/settings/updated" => {
                let thread = self.threads.entry(id.clone()).or_insert_with(|| json!({}));
                let settings = frame["params"]
                    .get("threadSettings")
                    .unwrap_or(&frame["params"]);
                for (source, target) in [
                    ("model", "model"),
                    ("reasoningEffort", "reasoningEffort"),
                    ("effort", "reasoningEffort"),
                    ("fastMode", "fastMode"),
                ] {
                    if let Some(value) = settings.get(source) {
                        thread[target] = value.clone();
                    }
                }
            }
            "thread/readState/updated" | "thread/readState/changed" => {
                if self
                    .threads
                    .get(&id)
                    .is_none_or(|thread| thread["readState"] != frame["params"]["readState"])
                {
                    self.priority_runtime_changed();
                }
                let thread = self.threads.entry(id.clone()).or_insert_with(|| json!({}));
                thread["readState"] = frame["params"]["readState"].clone();
                thread["hasUnreadTurn"] =
                    json!(!frame["params"]["readState"]["firstUnread"].is_null());
            }
            "thread/archived" => {
                self.manual_unread.remove(&id);
                self.pending_file_changes.retain(|(tid, _), _| tid != &id);
                self.threads.entry(id.clone()).or_insert_with(|| json!({}))["archived"] =
                    json!(true);
                self.priority_runtime_changed();
            }
            "error" => self.ingest_terminal_error(&frame, &id),
            "turn/started" => self.ingest_turn_started(&frame, &id),
            "turn/completed" => {
                if self.ingest_turn_completed(&frame, &id) == IngestFlow::Stop {
                    return;
                }
            }
            "item/started" if frame["params"]["item"]["type"] == "fileChange" => {
                if let Some(item_id) = frame["params"]["item"]["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    && frame["params"]["item"]["changes"].is_array()
                {
                    self.pending_file_changes.insert(
                        (id.clone(), item_id.to_owned()),
                        frame["params"]["item"]["changes"].clone(),
                    );
                }
            }
            "item/completed" if frame["params"]["item"]["type"] == "fileChange" => {
                if let Some(item_id) = frame["params"]["item"]["id"].as_str() {
                    self.pending_file_changes
                        .remove(&(id.clone(), item_id.to_owned()));
                }
            }
            "item/started" if frame["params"]["item"]["type"] == "contextCompaction" => {
                if self.ingest_compaction_item(&mut frame, &id, false) == IngestFlow::Stop {
                    return;
                }
            }
            "item/completed" if frame["params"]["item"]["type"] == "contextCompaction" => {
                self.ingest_compaction_item(&mut frame, &id, true);
            }
            "item/completed" if frame["params"]["item"]["type"] == "agentMessage" => {
                if let Some(mut request) =
                    async_question(&id, &frame["params"]["turnId"], &frame["params"]["item"])
                {
                    FrameMut::new(&mut request).set_generation(generation.as_str());
                    self.ingest(request);
                }
            }
            "thread/goal/updated" | "thread/goal/cleared" => {
                *self.goal_revisions.entry(id.clone()).or_insert(0) += 1;
                let prev_goal = self
                    .threads
                    .get(&id)
                    .and_then(|t| t.get("goal"))
                    .cloned()
                    .unwrap_or(Value::Null);
                let next_goal = frame["params"]["goal"].clone();
                self.threads.entry(id.clone()).or_insert_with(|| json!({}))["goal"] =
                    next_goal.clone();
                if method == "thread/goal/updated"
                    && next_goal["status"].as_str() == Some("complete")
                    && !self.sides.threads.contains_key(&id)
                {
                    let prev_was_same_complete = prev_goal["status"].as_str() == Some("complete")
                        && prev_goal["createdAt"] == next_goal["createdAt"]
                        && prev_goal["objective"] == next_goal["objective"];
                    let turn_id = self
                        .active
                        .get(&id)
                        .or_else(|| self.last_turn_ids.get(&id))
                        .cloned();
                    if !prev_was_same_complete {
                        if let Some(ref turn_id) = turn_id {
                            if let Some(item) = self.try_append_goal_completion_record(
                                &id,
                                turn_id,
                                &next_goal,
                                observed_at,
                            ) {
                                self.pending_goal_completions
                                    .insert(id.clone(), (turn_id.clone(), item.clone()));
                                // 先发原 `thread/goal/updated` 收起顶部目标条，再发 `item/completed(goalCompleted)` 渲染正文完成事件行。
                                crate::public_sanitize::sanitize_public_frame(&mut frame);
                                self.push(frame);
                                self.push(json!({
                                    "method": "item/completed",
                                    "params": {
                                        "threadId": id,
                                        "turnId": turn_id,
                                        "item": item,
                                    }
                                }));
                                return;
                            }
                        } else {
                            // 仅在内存确无已知轮次 ID（如冷启动刚重连）且未去重时，显式登记一次回查。
                            self.pending_goal_turn_lookups
                                .insert(id.clone(), (next_goal, observed_at));
                        }
                    }
                }
            }
            "thread/tokenUsage/updated" => {
                if self.ingest_token_usage_updated(&id, &frame) == IngestFlow::Stop {
                    return;
                }
            }
            "serverRequest/resolved" => {
                let key = request_key(&generation, &frame["params"]["requestId"]);
                self.resolve(&key);
            }
            "harness/disconnected" => {
                self.ingest_disconnected();
                return;
            }
            _ => {}
        }
        crate::public_sanitize::sanitize_public_frame(&mut frame);
        self.push(frame);
    }

    fn ingest_token_usage_updated(&mut self, id: &str, frame: &Value) -> IngestFlow {
        // 原生用量和压缩完成通知可能以任一顺序到达，不能在完成时再次抹掉新值；
        // 但仅匹配当前压缩轮次 turnId 且非摘要模型输出（outputTokens / reasoningOutputTokens 为 0 或缺失，
        // 如 Codex `recompute_token_usage` 重算的压缩后上下文）才算压缩后新值。
        // 压缩进行中收到的摘要 LLM 调用（outputTokens > 0）仅更新累计 total 与窗口容量，不覆盖压缩前 last 也不锁死完成失效。
        let incoming_usage = &frame["params"]["tokenUsage"];
        let is_summary_generation_usage = incoming_usage["last"]["outputTokens"]
            .as_u64()
            .is_some_and(|n| n > 0)
            || incoming_usage["last"]["reasoningOutputTokens"]
                .as_u64()
                .is_some_and(|n| n > 0);
        let mut suppress_summary_last = false;
        if self.compactions.contains_key(id)
            && incoming_usage["last"]["totalTokens"].is_u64()
            && let Some(record) = self.compaction_records.iter_mut().rev().find(|r| {
                r.thread_id == id
                    && r.item["completed"] != true
                    && !r.turn_id.is_empty()
                    && frame["params"]["turnId"].as_str() == Some(r.turn_id.as_str())
            })
        {
            if is_summary_generation_usage {
                suppress_summary_last = true;
            } else {
                record.usage_received = true;
            }
        }
        if suppress_summary_last {
            let prev_last = self
                .threads
                .get(id)
                .and_then(|t| t.get("tokenUsage"))
                .and_then(|u| u.get("last"))
                .cloned()
                .unwrap_or(Value::Null);
            let mut sanitized = incoming_usage.clone();
            if sanitized.is_object() {
                sanitized["last"] = prev_last;
            }
            self.threads
                .entry(id.to_owned())
                .or_insert_with(|| json!({}))["tokenUsage"] = sanitized;
            return IngestFlow::Stop;
        }
        self.threads
            .entry(id.to_owned())
            .or_insert_with(|| json!({}))["tokenUsage"] = incoming_usage.clone();
        IngestFlow::Continue
    }

    fn ingest_connected(&mut self, frame: &Value, generation: &str) {
        let index = FrameRef::new(frame).generation_index().unwrap_or(0);
        if index <= self.generation_index {
            return;
        }
        self.generation_index = index;
        self.priority_runtime_changed();
        self.generation = generation.to_owned();
        self.epoch = format!("harness-{}", uuid::Uuid::new_v4());
        self.events.clear();
        self.sequence = 0;
        self.requests.clear();
        self.pending_notifications.clear();
        self.notifications.clear();
        self.notification_sequence = 0;
        self.active.clear();
        self.last_turn_ids.clear();
        self.goal_revisions.clear();
        self.goal_records.clear();
        self.pending_goal_completions.clear();
        self.pending_goal_turn_lookups.clear();
        for timing in self.generation_timings.values_mut() {
            timing.disconnect();
        }
        self.queue_turn_outcomes.clear();
        self.compactions.clear();
        self.activity_revisions.clear();
        self.compaction_records.clear();
        self.pending_compaction_models.clear();
        // 新引擎没有旧计划的恢复证据；旧代次缓存不能冒充当前原生状态。
        self.plans.clear();
        self.retired_plan_turns.clear();
        self.completed.clear();
        self.hidden_threads.clear();
        self.pending_file_changes.clear();
        self.subagents = super::subagents::SubagentState::default();
        self.sides.expire();
        self.push(json!({"method":"remote/resync"}));
    }

    fn stamp_item_hover_times(method: &str, frame: &mut Value) {
        if frame.get("id").is_none()
            && matches!(method, "item/started" | "item/completed")
            && matches!(
                frame["params"]["item"]["type"].as_str(),
                Some(
                    "commandExecution"
                        | "fileChange"
                        | "mcpToolCall"
                        | "dynamicToolCall"
                        | "webSearch"
                        | "imageView"
                        | "imageGeneration"
                        | "collabAgentToolCall"
                        | "collabToolCall"
                        | "sleep"
                        | "contextCompaction"
                )
            )
        {
            // 旧原生版本仅通知开始与结束；为 Token hover 记录服务接收时间，不补造原生时间。
            // 侧边历史和网页合并须保留这一对独立字段；轮次结束不能替代条目结束。
            let (native, observed) = if method == "item/started" {
                ("startedAtMs", "hoverObservedStartedAtMs")
            } else {
                ("completedAtMs", "hoverObservedCompletedAtMs")
            };
            if frame["params"]["item"][native].as_u64().is_none()
                && let Some(at) = frame["params"][native].as_u64()
            {
                frame["params"]["item"][native] = json!(at);
            }
            frame["params"]["item"][observed] = json!(now_ms());
        }
    }

    fn ingest_plan_update(&mut self, id: &str, frame: &mut Value) -> IngestFlow {
        let Some(turn_id) = frame["params"]["turnId"]
            .as_str()
            .filter(|turn| !turn.is_empty())
        else {
            return IngestFlow::Stop;
        };
        let key = (id.to_owned(), turn_id.to_owned());
        if id.is_empty()
            || !frame["params"]["plan"].is_array()
            || self.retired_plan_turns.contains(&key)
        {
            return IngestFlow::Stop;
        }
        let revision = self.sequence + 1;
        self.plans.insert(
            key,
            PlanSnapshot {
                plan: frame["params"]["plan"].clone(),
                revision,
            },
        );
        frame["params"]["remotePlanEpoch"] = json!(self.epoch);
        frame["params"]["remotePlanRevision"] = json!(revision);
        IngestFlow::Continue
    }

    fn observe_related_and_requests(
        &mut self,
        frame: &mut Value,
        meta: &IngestMeta<'_>,
    ) -> IngestFlow {
        let id = meta.thread_id;
        if let Some(parent) = crate::codex_service::attached_parent_id(&frame["params"]["thread"]) {
            self.persistent_sides
                .insert(id.to_owned(), parent.to_owned());
        }
        if let Some(parent) = self.persistent_sides.get(id).cloned() {
            self.push(
                json!({"method":"remote/relatedThreadsChanged","params":{"threadId":parent}}),
            );
        }
        if let Some((_, closed)) = self.sides.observe(frame) {
            if closed {
                self.close_side(id);
            } else if self.sides.threads[id].expired {
                self.expire_side(id);
            } else {
                self.side_changed(id);
            }
        }
        if meta.is_side && (self.sides.threads[id].closed || self.sides.threads[id].expired) {
            return IngestFlow::Stop;
        }
        let (subagent, parents) = self.subagents.observe(frame);
        for parent in parents {
            self.push(
                json!({"method":"remote/relatedThreadsChanged","params":{"threadId":parent}}),
            );
        }
        if subagent {
            // 子智能体事件只用于只读展示，不加入主会话队列、审批或通知集合；
            // 早退推送前须剥离顶层内部路由键（_generation 等），避免泄漏至对外事件流（P1-3）。
            if frame.get("id").is_none() {
                crate::public_sanitize::sanitize_public_frame(frame);
                self.push(std::mem::take(frame));
            }
            return IngestFlow::Stop;
        }
        if self.hidden_threads.contains(id) {
            return IngestFlow::Stop;
        }
        if meta.method == "thread/section/changed" {
            // 原生置顶或取消置顶后沿用网页现有侧栏刷新事件，不要求客户端借用桌面注入同步。
            self.push(json!({"method":"remote/sidebarChanged","params":{"reason":"section"}}));
            return IngestFlow::Stop;
        }
        if frame.get("id").is_some() {
            if let Some(timing) = self.generation_timings.get_mut(id) {
                timing.end_at_tool_dispatch(meta.observed_at);
            }
            // 请求与普通通知分开保存；审批必须回复原连接和原请求 ID。
            let key = request_key(meta.generation, &frame["id"]);
            if !self.requests.contains_key(&key) {
                self.promote_priority(id);
            }
            let mut stored_frame = frame.clone();
            let cached_changes = frame["params"]["itemId"].as_str().and_then(|item_id| {
                self.pending_file_changes
                    .get(&(id.to_owned(), item_id.to_owned()))
            });
            let perm_ctx = self.approval_permission_context(id);
            crate::approval_view::enrich_codex_approval_request_with_context(
                &mut stored_frame,
                cached_changes,
                perm_ctx,
            );
            self.requests.insert(key.clone(), stored_frame);
            self.notify(
                id,
                if meta.method.contains("Approval") {
                    "approval"
                } else {
                    "question"
                },
                Some(&key),
            );
            self.push(
                json!({"method":"remote/requestsChanged","params":{"threadId":id,
                "requests":self.requests_for(id),"requestsEpoch":self.epoch,
                "requestsRevision":self.sequence+1}}),
            );
            return IngestFlow::Stop;
        }
        IngestFlow::Continue
    }

    fn observe_generation_timing(&mut self, frame: &Value, meta: &IngestMeta<'_>) {
        let id = meta.thread_id;
        // 用户要求首 Token 只统计真实模型输出；工具输出不计入，同一轮次仅记录第一次非空文本/思考/计划片段。
        if matches!(
            meta.method,
            "item/agentMessage/delta"
                | "item/plan/delta"
                | "item/reasoning/summaryTextDelta"
                | "item/reasoning/textDelta"
        ) && frame["params"]["delta"]
            .as_str()
            .is_some_and(|delta| !delta.is_empty())
            && let Some(turn_id) = frame["params"]["turnId"].as_str()
        {
            if let Some(timing) = self
                .generation_timings
                .get_mut(id)
                .filter(|timing| timing.turn_id == turn_id)
            {
                timing.token(meta.observed_at);
            }
            let observation = self
                .first_token_observations
                .entry(id.to_owned())
                .or_insert_with(|| (turn_id.to_owned(), None));
            if observation.0 == turn_id && observation.1.is_none() {
                observation.1 = Some(meta.observed_at);
            }
        }
        // 模型发起新工具调用（item/started）标志着本次模型吐完工具参数、工具尚未执行：
        // 若本步已有首个流式分片则推进尾边界并封口；上下文压缩等非模型工具项只封口不延长。
        // 用量通知只封口可见生成区间，不再用该区间推算完整请求速度。
        if meta.method == "thread/tokenUsage/updated" {
            let turn = frame["params"]["turnId"].as_str();
            if let Some(timing) = self
                .generation_timings
                .get_mut(id)
                .filter(|timing| turn == Some(timing.turn_id.as_str()))
            {
                timing.boundary();
            }
        } else if meta.method == "item/started" {
            let item_type = frame["params"]["item"]["type"].as_str();
            if !matches!(item_type, Some("agentMessage" | "reasoning" | "plan")) {
                let turn = frame["params"]["turnId"].as_str();
                if let Some(timing) = self
                    .generation_timings
                    .get_mut(id)
                    .filter(|timing| turn == Some(timing.turn_id.as_str()))
                {
                    if matches!(
                        item_type,
                        Some(
                            "commandExecution"
                                | "fileChange"
                                | "mcpToolCall"
                                | "dynamicToolCall"
                                | "webSearch"
                                | "imageView"
                                | "imageGeneration"
                                | "collabAgentToolCall"
                                | "collabToolCall"
                                | "sleep"
                        )
                    ) {
                        timing.end_at_tool_dispatch(meta.observed_at);
                    } else {
                        timing.boundary();
                    }
                }
            }
        }
    }

    fn ingest_thread_started(&mut self, frame: &Value, id: &str) -> IngestFlow {
        if let Ok(mut thread) = crate::codex_service::normalize_session_response(
            &json!({"thread":frame["params"]["thread"]}),
        ) {
            if let Some(previous) = self.threads.get(id) {
                for key in ["model", "reasoningEffort", "serviceTier"] {
                    if thread[key].is_null() {
                        thread[key] = previous[key].clone();
                    }
                }
            }
            self.threads.insert(id.to_owned(), thread);
            IngestFlow::Continue
        } else {
            self.hidden_threads.insert(id.to_owned());
            IngestFlow::Stop
        }
    }

    fn ingest_terminal_error(&mut self, frame: &Value, id: &str) {
        let error_payload = if frame["params"]["error"].is_object() {
            &frame["params"]["error"]
        } else {
            &frame["params"]
        };
        let will_retry = frame["params"]["willRetry"] == true
            || frame["params"]["will_retry"] == true
            || error_payload["willRetry"] == true
            || error_payload["will_retry"] == true;
        if !will_retry && super::queue_gate::native_terminal_error(error_payload) {
            let turn_id = frame["params"]["turnId"]
                .as_str()
                .or_else(|| frame["params"]["turn"]["id"].as_str())
                .or_else(|| error_payload["turnId"].as_str())
                .unwrap_or("");
            let matches_active = self
                .active
                .get(id)
                .is_some_and(|active| turn_id.is_empty() || active == turn_id);
            if matches_active {
                // 终态错误可能独立于 turn/completed 到达；释放当前活跃轮次，避免重试被永久 409 锁死。
                self.active.remove(id);
                self.active_turn_permission_modes.remove(id);
                self.threads
                    .entry(id.to_owned())
                    .or_insert_with(|| json!({}))["status"] = json!({"type":"idle"});
                self.priority_runtime_changed();
            }
            if !turn_id.is_empty() {
                // 终态错误通知到达时立即锚定队列结果为失败，防止后续迟到或缺失完成事件把错误当正常回复续发。
                self.queue_turn_outcomes.insert(
                    id.to_owned(),
                    json!({
                        "turnId": turn_id,
                        "status": "failed",
                        "recoveryCheck": FrameRef::new(frame).is_queue_recovery_check()
                    }),
                );
                if matches_active || !self.active.contains_key(id) {
                    let synthetic_turn = json!({
                        "id": turn_id,
                        "status": "failed",
                        "error": error_payload,
                    });
                    let thread = self
                        .threads
                        .entry(id.to_owned())
                        .or_insert_with(|| json!({}));
                    thread["lastTurnOutcome"] = json!({
                        "turnId": turn_id,
                        "status": "failed",
                        "kind": turn_outcome_kind(&synthetic_turn),
                        "error": error_payload,
                        "completedAtMs": frame["params"]["completedAtMs"].as_u64()
                    });
                    thread["hasUnreadTurn"] = json!(true);
                }
            }
        }
    }

    fn ingest_turn_started(&mut self, frame: &Value, id: &str) {
        self.manual_unread.remove(id);
        if let Some(turn_id) = frame["params"]["turn"]["id"].as_str() {
            self.last_turn_ids.insert(id.to_owned(), turn_id.to_owned());
            if self
                .generation_timings
                .get(id)
                .is_none_or(|timing| timing.turn_id != turn_id)
                && !self.completed.contains(&format!("{id}:{turn_id}"))
            {
                self.generation_timings.insert(
                    id.to_owned(),
                    crate::generation_metrics::GenerationTiming::new(turn_id),
                );
            }
            let observation = self
                .first_token_observations
                .entry(id.to_owned())
                .or_insert_with(|| (turn_id.to_owned(), None));
            if observation.0 != turn_id {
                *observation = (turn_id.to_owned(), None);
            }
            let already_completed = self.completed.contains(&format!("{id}:{turn_id}"));
            self.started(id, turn_id);
            if !already_completed {
                let thread = self
                    .threads
                    .entry(id.to_owned())
                    .or_insert_with(|| json!({}));
                thread["lastTurnOutcome"] = Value::Null;
                // 报错/失败/中断（如 systemError）后重试或续发时同样切回活跃态，
                // 与 session_live_turn 共用 is_live_status 口径且不覆盖带 activeFlags 的 active/waiting。
                if !Self::is_live_status(&thread["status"]) {
                    thread["status"] = json!({"type": "active"});
                }
            }
        }
    }

    fn ingest_turn_completed(&mut self, frame: &Value, id: &str) -> IngestFlow {
        let turn = &frame["params"]["turn"];
        if let Some(turn_id) = turn["id"].as_str() {
            self.last_turn_ids.insert(id.to_owned(), turn_id.to_owned());
        }
        if !FrameRef::new(frame).is_queue_recovery_check()
            && let Some(timing) = self
                .generation_timings
                .get_mut(id)
                .filter(|timing| turn["id"] == timing.turn_id)
        {
            timing.finish();
        }
        if self
            .active
            .get(id)
            .is_none_or(|active| turn["id"] == *active)
            && self
                .compactions
                .get(id)
                .is_none_or(|compact| compact["turnId"] == turn["id"])
        {
            // OPT-020 内存边界：轮次结束（含拒绝/取消审批后异常中止）时回收该会话残留的 fileChange 缓存。
            self.pending_file_changes.retain(|(tid, _), _| tid != id);
            // 同一轮次已经结束时立即退出执行态；缺失 thread/status/changed 不能让重连快照一直显示 active。
            // 较旧轮次的迟到完成事件不得清除另一条已经开始的轮次或压缩。
            self.threads
                .entry(id.to_owned())
                .or_insert_with(|| json!({}))["status"] = json!({"type":"idle"});
        }
        let prior_failed_error = turn["error"]
            .is_null()
            .then(|| {
                let prior_outcome = self
                    .threads
                    .get(id)
                    .and_then(|t| t.get("lastTurnOutcome"))
                    .filter(|o| o["turnId"] == turn["id"] && o["status"] == "failed");
                let prior_queue_failed = self
                    .queue_turn_outcomes
                    .get(id)
                    .is_some_and(|o| o["turnId"] == turn["id"] && o["status"] == "failed");
                if prior_outcome.is_some() || prior_queue_failed {
                    Some(
                        prior_outcome
                            .map(|o| o["error"].clone())
                            .unwrap_or(Value::Null),
                    )
                } else {
                    None
                }
            })
            .flatten();
        let effective_error = if !turn["error"].is_null() {
            turn["error"].clone()
        } else {
            prior_failed_error.clone().unwrap_or(Value::Null)
        };
        let turn_status = if !effective_error.is_null() || prior_failed_error.is_some() {
            "failed"
        } else {
            turn["status"].as_str().unwrap_or("completed")
        };
        let mut turn_for_kind = turn.clone();
        if !effective_error.is_null() {
            turn_for_kind["error"] = effective_error.clone();
            turn_for_kind["status"] = json!("failed");
        }
        let outcome = json!({
            "turnId": turn["id"],
            "status": turn_status,
            "kind": turn_outcome_kind(&turn_for_kind),
            "error": effective_error,
            "completedAtMs": frame["params"]["completedAtMs"]
                .as_u64()
                .or_else(|| turn["completedAtMs"].as_u64())
        });
        self.threads
            .entry(id.to_owned())
            .or_insert_with(|| json!({}))["lastTurnOutcome"] = outcome;
        // 完成事件本身就是新内容的权威边界；当前打开端随后会发 readState changed
        // 清除它，其他端则直接从同一投影得到未读，避免等到点击会话才补出蓝点。
        self.threads
            .entry(id.to_owned())
            .or_insert_with(|| json!({}))["hasUnreadTurn"] = json!(true);
        if self
            .active
            .get(id)
            .is_some_and(|turn| frame["params"]["turn"]["id"] == *turn)
        {
            // 用户要求完成事件的服务端投影原子地结束运行态，再通知优先事项刷新；
            // 这样同一份侧栏快照不会在 active 和 unread 之间产生短暂叠加。
            self.active.remove(id);
            self.active_turn_permission_modes.remove(id);
        }
        if let Some(turn_id) = frame["params"]["turn"]["id"].as_str() {
            let key = format!("{id}:{turn_id}");
            if self.completed.contains(&key) {
                return IngestFlow::Stop;
            }
            self.completed.push_back(key);
            while self.completed.len() > 2048 {
                self.completed.pop_front();
            }
        }
        self.priority_runtime_changed();
        self.queue_turn_outcomes.insert(
            id.to_owned(),
            json!({
                "turnId":frame["params"]["turn"]["id"],
                "status":if turn_status == "failed" {
                    json!("failed")
                } else {
                    frame["params"]["turn"]["status"].clone()
                },
                "recoveryCheck": FrameRef::new(frame).is_queue_recovery_check()
            }),
        );
        if self
            .compactions
            .get(id)
            .is_some_and(|state| state["turnId"] == frame["params"]["turn"]["id"])
        {
            self.compactions.remove(id);
        }
        let turn_id = frame["params"]["turn"]["id"].as_str().unwrap_or("");
        for record in self.compaction_records.iter_mut().filter(|record| {
            record.thread_id == id && record.turn_id == turn_id && record.item["completed"] != true
        }) {
            record.item["completed"] = json!(true);
            record.item["status"] = frame["params"]["turn"]["status"].clone();
            record.sequence = self.sequence + 1;
        }
        self.notify(
            id,
            if frame["params"]["turn"]["status"] == "failed" {
                "failed"
            } else {
                "completed"
            },
            None,
        );
        IngestFlow::Continue
    }

    fn ingest_compaction_item(
        &mut self,
        frame: &mut Value,
        id: &str,
        completed: bool,
    ) -> IngestFlow {
        let turn_id = frame["params"]["turnId"].as_str().unwrap_or("");
        let item = &frame["params"]["item"];
        let previous = self.compaction_records.iter().rev().find(|record| {
            record.thread_id == id && record.turn_id == turn_id && record.item["id"] == item["id"]
        });
        let has_previous = previous.is_some();
        let already_completed = previous.is_some_and(|record| record.item["completed"] == true);
        if !completed && already_completed {
            return IngestFlow::Stop;
        }
        let explicit_post_tokens = item["postTokens"].as_u64();
        let active_compact_turn = self
            .compactions
            .get(id)
            .and_then(|state| state["turnId"].as_str())
            .unwrap_or("")
            .to_owned();
        let effective_turn_id = if !turn_id.is_empty() {
            turn_id
        } else {
            active_compact_turn.as_str()
        };
        let has_compact_context =
            !effective_turn_id.is_empty() || self.compactions.contains_key(id);
        if completed
            && !already_completed
            && !id.is_empty()
            && has_compact_context
            && crate::conversation_naming::signals::item_is_completed_compaction(item)
            && (explicit_post_tokens.is_some()
                || !previous.is_some_and(|record| record.usage_received))
        {
            let thread = self
                .threads
                .entry(id.to_owned())
                .or_insert_with(|| json!({}));
            let usage = &mut thread["tokenUsage"];
            crate::compaction_facts::update_context(usage, explicit_post_tokens);
            let event = if !effective_turn_id.is_empty() {
                json!({"method":"thread/tokenUsage/updated",
                    "params":{"threadId":id,"turnId":effective_turn_id,"tokenUsage":usage}})
            } else {
                json!({"method":"thread/tokenUsage/updated",
                    "params":{"threadId":id,"tokenUsage":usage}})
            };
            self.push(event);
        }
        // 用户要求压缩启动瞬间按会话当时状态一次定锚（压缩中与压缩后同位零跳动）：
        // 首次收到实时压缩且尚无 compactionAnchor 时，按 source 或目标轮次是否已闭合冻结 afterTurn，后续完成事件不重算覆盖。
        let mut incoming_item = frame["params"]["item"].clone();
        if !has_previous && !incoming_item["compactionAnchor"].is_object() {
            let is_active_turn =
                !turn_id.is_empty() && self.active.get(id).map(String::as_str) == Some(turn_id);
            let after_turn = match incoming_item["source"].as_str() {
                Some("manual") => true,
                Some("automatic") => false,
                _ => !is_active_turn,
            };
            incoming_item["compactionAnchor"] = json!({ "afterTurn": after_turn });
        }
        self.remember_compaction(id, turn_id, incoming_item, completed, true);
        if let Some(enriched) = self.compaction_event(
            id,
            turn_id,
            frame["params"]["item"]["id"].as_str().unwrap_or(""),
        ) {
            frame["params"]["item"] = enriched.clone();
        }
        if !completed {
            self.compactions.insert(
                id.to_owned(),
                json!({"state":"running",
                "turnId":frame["params"]["turnId"],"itemId":frame["params"]["item"]["id"]}),
            );
        } else if self.compactions.get(id).is_some_and(|state| {
            state["turnId"].is_null() || state["turnId"] == frame["params"]["turnId"]
        }) {
            self.compactions.remove(id);
        }
        IngestFlow::Continue
    }

    fn ingest_disconnected(&mut self) {
        self.pending_compaction_models.clear();
        self.active.clear();
        self.active_turn_permission_modes.clear();
        self.last_turn_ids.clear();
        self.goal_revisions.clear();
        self.goal_records.clear();
        self.pending_goal_completions.clear();
        self.pending_goal_turn_lookups.clear();
        self.priority_runtime_changed();
        let sides: Vec<_> = self.sides.threads.keys().cloned().collect();
        for id in sides {
            self.expire_side(&id);
        }
        self.requests.clear();
        self.pending_file_changes.clear();
        self.pending_notifications.clear();
        for thread in self.threads.values_mut() {
            thread["status"] = json!({"type":"notLoaded"});
            if let Some(obj) = thread.as_object_mut() {
                obj.remove("goal");
            }
        }
        self.push(json!({"method":"remote/resync"}));
    }

    pub fn started(&mut self, thread_id: &str, turn_id: &str) {
        self.manual_unread.remove(thread_id);
        if !self.completed.contains(&format!("{thread_id}:{turn_id}")) {
            self.activity_changed(thread_id);
            if self
                .active
                .get(thread_id)
                .is_none_or(|active| active != turn_id)
            {
                self.promote_priority(thread_id);
            }
            self.active.insert(thread_id.to_owned(), turn_id.to_owned());
        }
    }

    pub fn session_first_token(&self, thread_id: &str) -> Option<(String, u64)> {
        self.first_token_observations
            .get(thread_id)
            .and_then(|(turn_id, observed)| observed.map(|observed| (turn_id.clone(), observed)))
    }

    fn is_live_status(status: &Value) -> bool {
        matches!(
            status.as_str().or_else(|| status["type"].as_str()),
            Some("active" | "inProgress" | "running" | "waiting")
        )
    }

    /// 仅当当前活跃连接确认该会话正处于执行态时，返回 `(active_turn_id, now_ms)` 供 rollout 统计推进实时本轮耗时；
    /// 连接断开或线程非活跃时返回 `None`，防止崩溃残留 rollout 被误算为无限增长耗时。
    pub fn session_live_turn(&self, thread_id: &str) -> Option<(String, u64)> {
        let turn_id = self.active.get(thread_id)?;
        if self
            .threads
            .get(thread_id)
            .is_some_and(|thread| !Self::is_live_status(&thread["status"]))
        {
            return None;
        }
        Some((turn_id.clone(), now_ms()))
    }

    pub fn side_session_metrics(&self, thread_id: &str) -> Option<Value> {
        let side = self.sides.threads.get(thread_id)?;
        let live_now =
            (!side.closed && !side.expired && Self::is_live_status(&side.metadata["status"]))
                .then(now_ms);
        // 用户要求侧边统计只使用侧边自己的响应和首 Token，不能回退到父会话 rollout。
        Some(
            side.metrics
                .value_at(&side.turns, self.session_first_token(thread_id), live_now),
        )
    }

    pub fn side_session_timing_filters(
        &self,
        thread_id: &str,
    ) -> Option<(
        std::collections::HashSet<String>,
        std::collections::HashSet<String>,
        std::collections::HashSet<String>,
    )> {
        self.sides
            .threads
            .get(thread_id)
            .map(|side| side.timing_turn_filters())
    }

    pub fn resolve(&mut self, key: &str) {
        let request = self.requests.remove(key);
        if request.is_some() {
            self.priority_runtime_changed();
        }
        if let Some(previous) = self.pending_notifications.remove(key) {
            self.notification_sequence += 1;
            let mut event = previous;
            event["id"] = json!(format!("{}:{}", self.epoch, self.notification_sequence));
            event["sequence"] = json!(self.notification_sequence);
            event["action"] = json!("dismiss");
            event["createdAtMs"] = json!(now_ms());
            self.add_notification(event);
        }
        if let Some(request) = request {
            let thread_id = request["params"]["threadId"].as_str().unwrap_or("");
            self.push(
                json!({"method":"remote/requestsChanged","params":{"threadId":thread_id,
                "requests":self.requests_for(thread_id),"requestsEpoch":self.epoch,
                "requestsRevision":self.sequence+1}}),
            );
        }
    }

    /// 异步问答经历史轮次重建（不在内存 `requests` 表中）结案后，仍须推进 `sequence`（即 `requestsRevision`）
    /// 并广播 `remote/asyncQuestionsChanged`，避免其他端刷新因版本号不变被旧快照缓存复活已答问题。
    pub fn notify_async_questions_changed(&mut self, thread_id: &str, requests: Vec<Value>) {
        self.priority_runtime_changed();
        self.push(json!({
            "method": "remote/asyncQuestionsChanged",
            "params": {
                "threadId": thread_id,
                "requests": requests,
            }
        }));
    }

    fn notify(&mut self, thread_id: &str, kind: &str, pending_key: Option<&str>) {
        if thread_id.is_empty() {
            return;
        }
        self.notification_sequence += 1;
        let id = format!("{}:{}", self.epoch, self.notification_sequence);
        let title: String = self
            .threads
            .get(thread_id)
            .and_then(|t| t["title"].as_str())
            .unwrap_or("会话")
            .chars()
            .filter(|c| !c.is_control())
            .take(160)
            .collect();
        let event = json!({"id":id,"epoch":self.epoch,"sequence":self.notification_sequence,
            "threadId":thread_id,"kind":kind,"title":if title.is_empty() {"会话"} else {&title},
            "createdAtMs":now_ms(),"action":"notify","notificationId":id});
        if let Some(key) = pending_key {
            self.pending_notifications
                .insert(key.to_owned(), event.clone());
        }
        self.add_notification(event);
    }

    fn add_notification(&mut self, event: Value) {
        self.notifications.push_back(event.clone());
        while self.notifications.len() > MAX_NOTIFICATIONS {
            self.notifications.pop_front();
        }
        self.push(json!({"method":"remote/notification","params":event}));
    }

    pub fn notifications(&self, payload: &Value) -> Value {
        let cursor = payload["cursor"].as_u64().unwrap_or(0);
        let reset = payload["epoch"] != self.epoch
            || cursor > self.notification_sequence
            || self
                .notifications
                .front()
                .is_some_and(|e| cursor.saturating_add(1) < e["sequence"].as_u64().unwrap_or(0));
        let events: Vec<_> = self
            .notifications
            .iter()
            .filter(|e| !reset && e["sequence"].as_u64().unwrap_or(0) > cursor)
            .cloned()
            .collect();
        let pending: Vec<_> = self.pending_notifications.values().cloned().collect();
        json!({"ok":true,"schemaVersion":1,"notificationEpoch":self.epoch,
            "notificationCursor":self.notification_sequence,"reset":reset,"truncated":false,
            "pending":pending,"events":events})
    }
}

fn turn_outcome_kind(turn: &Value) -> &'static str {
    let status = turn["status"].as_str().unwrap_or("");
    if turn["error"].is_null() && status != "failed" {
        return "completed";
    }
    // 统一复用 service_history 限流分类器，避免把 insufficient_quota / disk quota 误判为 rateLimit。
    if crate::service_history::is_rate_limit_error(&turn["error"]) {
        "rateLimit"
    } else {
        "failed"
    }
}

pub(super) fn error_status_code(error: &Value) -> Option<u16> {
    if let Some(code) = [
        "/upstreamStatusCode",
        "/statusCode",
        "/status_code",
        "/httpStatusCode",
        "/http_status_code",
        "/error/statusCode",
        "/error/status_code",
        "/error/status",
        "/codexErrorInfo/httpConnectionFailed/httpStatusCode",
        "/codexErrorInfo/responseStreamConnectionFailed/httpStatusCode",
        "/codexErrorInfo/responseStreamDisconnected/httpStatusCode",
        "/codexErrorInfo/responseTooManyFailedAttempts/httpStatusCode",
        "/codex_error_info/http_connection_failed/http_status_code",
        "/codex_error_info/response_stream_connection_failed/http_status_code",
        "/codex_error_info/response_stream_disconnected/http_status_code",
        "/codex_error_info/response_too_many_failed_attempts/http_status_code",
        "/code",
    ]
    .iter()
    .filter_map(|pointer| error.pointer(pointer))
    .find_map(crate::service_history::parse_http_status_value)
    {
        return Some(code);
    }
    if let Some(message) = error["message"].as_str() {
        let trimmed = message.trim();
        if let Some(code) = crate::service_history::parse_api_error_http_status(trimmed) {
            return Some(code);
        }
        if trimmed.starts_with('{')
            && trimmed.ends_with('}')
            && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
        {
            for pointer in [
                "/statusCode",
                "/status_code",
                "/status",
                "/error/statusCode",
                "/error/status_code",
                "/error/status",
            ] {
                if let Some(code) = parsed
                    .pointer(pointer)
                    .and_then(crate::service_history::parse_http_status_value)
                {
                    return Some(code);
                }
            }
        }
    }
    None
}

/// 仅 Codex 的限额限制（429 / usageLimitExceeded）与服务器过载（529 / serverOverloaded / policyCapacityUnavailable）
/// 允许通过空输入 `turn/start (input: [])` 原位重试；鉴权、计费余额不足、上下文、地区限制、模型不存在及通用失败均不允许。
/// 与前端 `assets/harness/features/conversation/turn-error.js` 的 `isRetryableTurnError` 保持一致。
pub(super) fn is_retryable_turn_error(error: &Value) -> bool {
    if !error.is_object() {
        return false;
    }
    let message = error["message"].as_str().unwrap_or("").to_ascii_lowercase();
    let details = error["additionalDetails"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let error_code = error["errorCode"]
        .as_str()
        .or_else(|| error["error"]["type"].as_str())
        .or_else(|| error["error"]["code"].as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let combined = format!("{message}\n{details}\n{error_code}");
    // 明确属于鉴权、计费余额不足、订阅受限、地区限制或上下文超限的失败，即便伴随 429 也不允许重试。
    if matches!(
        error_code.as_str(),
        "authentication_failed"
            | "authentication_error"
            | "billing_error"
            | "subscription_required"
            | "permission_error"
            | "forbidden"
            | "insufficient_quota"
    ) || [
        "unsupported_country_region_territory",
        "country, region, or territory not supported",
        "region not supported",
        "authentication required",
        "authentication_error",
        "invalid_api_key",
        "invalid api key",
        "unauthorized",
        "subscription_required",
        "credit balance is too low",
        "insufficient_quota",
        "insufficient quota",
        "insufficient_balance",
        "insufficient balance",
        "insufficient_credits",
        "insufficient credits",
        "context window",
        "context_window_exceeded",
    ]
    .iter()
    .any(|needle| combined.contains(needle))
    {
        return false;
    }
    let code = error_status_code(error);
    if matches!(code, Some(400 | 401 | 402 | 403 | 404 | 413 | 422)) {
        return false;
    }
    if matches!(code, Some(429 | 529)) {
        return true;
    }
    let info = error
        .get("codexErrorInfo")
        .or_else(|| error.get("codex_error_info"));
    if let Some(info) = info {
        let variant = info.as_str().or_else(|| {
            info.as_object()
                .and_then(|map| map.keys().next().map(String::as_str))
        });
        if let Some(variant) = variant {
            let lower = variant.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "usagelimitexceeded"
                    | "usage_limit_exceeded"
                    | "serveroverloaded"
                    | "server_overloaded"
                    | "policycapacityunavailable"
                    | "policy_capacity_unavailable"
            ) {
                return true;
            }
            if matches!(
                lower.as_str(),
                "contextwindowexceeded"
                    | "context_window_exceeded"
                    | "unauthorized"
                    | "badrequest"
                    | "bad_request"
                    | "sandboxerror"
                    | "sandbox_error"
            ) {
                return false;
            }
        }
    }
    [
        "usage limit",
        "usage_limit",
        "usage-limit",
        "rate limit",
        "rate_limit",
        "rate-limit",
        "ratelimit",
        "too many requests",
        "server overloaded",
        "server_overloaded",
        "server-overloaded",
        "overloaded_error",
        "temporarily overloaded",
        "capacity unavailable",
        "capacity_unavailable",
        "capacity-unavailable",
        "capacity exhausted",
        "capacity_exhausted",
        "capacity-exhausted",
        "quota exceeded",
        "quota_exceeded",
        "quota-exceeded",
        "quota exhausted",
        "quota_exhausted",
        "quota-exhausted",
    ]
    .iter()
    .any(|needle| combined.contains(needle))
}
#[cfg(test)]
#[test]
fn error_status_code_and_retryable_classification_cover_camel_and_snake_case() {
    assert_eq!(
        error_status_code(
            &json!({"codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":529}}})
        ),
        Some(529)
    );
    assert_eq!(
        error_status_code(
            &json!({"codex_error_info":{"response_stream_disconnected":{"http_status_code":429}}})
        ),
        Some(429)
    );
    assert_eq!(error_status_code(&json!({"code":-32603})), None);
    assert!(is_retryable_turn_error(
        &json!({"statusCode":429,"message":"rate limit"})
    ));
    assert!(is_retryable_turn_error(
        &json!({"codexErrorInfo":"serverOverloaded","message":"overloaded"})
    ));
    assert!(is_retryable_turn_error(
        &json!({"codexErrorInfo":"policyCapacityUnavailable","message":"capacity"})
    ));
    assert!(!is_retryable_turn_error(
        &json!({"statusCode":401,"message":"unauthorized"})
    ));
    assert!(!is_retryable_turn_error(
        &json!({"statusCode":403,"message":"unsupported_country_region_territory"})
    ));
    assert!(!is_retryable_turn_error(
        &json!({"codexErrorInfo":"contextWindowExceeded","message":"context"})
    ));
    assert!(!is_retryable_turn_error(
        &json!({"message":"connection reset by peer"})
    ));
    assert!(
        !is_retryable_turn_error(
            &json!({"statusCode":429,"message":"You exceeded your current quota: insufficient_quota"})
        ),
        "计费余额不足(insufficient_quota)即便带 429 也不允许原位重试"
    );
    assert_eq!(
        error_status_code(
            &json!({"message":"{\"error\":{\"status\":529,\"message\":\"Overloaded\"}}"})
        ),
        Some(529)
    );
    assert!(is_retryable_turn_error(
        &json!({"message":"{\"error\":{\"status\":429,\"message\":\"rate_limit exceeded\"}}"})
    ));
}

#[cfg(test)]
#[test]
fn terminal_error_clears_active_and_blank_turn_completed_does_not_overwrite_failed() {
    let mut projection = Projection::default();
    projection
        .ingest(json!({"method":"turn/started","params":{"threadId":"t1","turn":{"id":"turn-1"}}}));
    assert_eq!(
        projection.active.get("t1").map(String::as_str),
        Some("turn-1")
    );

    projection.ingest(json!({
        "method": "error",
        "params": {
            "threadId": "t1",
            "turnId": "turn-1",
            "willRetry": false,
            "error": {"statusCode": 429, "message": "usage limit reached"}
        }
    }));
    assert!(
        !projection.active.contains_key("t1"),
        "终态错误须释放 active 锁"
    );
    assert_eq!(projection.threads["t1"]["status"]["type"], "idle");
    assert_eq!(projection.queue_turn_outcomes["t1"]["status"], "failed");

    // 紧随其后到达的空白 turn/completed 不能擦除已记录的 failed 结果。
    projection.ingest(json!({
        "method": "turn/completed",
        "params": {
            "threadId": "t1",
            "turn": {"id": "turn-1", "status": "completed", "error": null}
        }
    }));
    assert_eq!(projection.queue_turn_outcomes["t1"]["status"], "failed");
    assert_eq!(
        projection.threads["t1"]["lastTurnOutcome"]["status"],
        "failed"
    );
    assert_eq!(
        projection.threads["t1"]["lastTurnOutcome"]["error"]["statusCode"],
        429
    );
}

#[cfg(test)]
#[test]
fn recent_priority_uses_native_activity_without_replaying_completed_rounds() {
    let dir = tempfile::tempdir().unwrap();
    let priority = Arc::new(RecentPriority::new(dir.path()));
    let mut projection = Projection::with_recent_priority(priority.clone());
    projection
        .persistent_sides
        .insert("side".into(), "main".into());
    let mut sidebar = json!({"recent":[
        {"id":"main","status":{"type":"idle"},"hasUnreadTurn":false},
        {"id":"idle","status":{"type":"idle"},"hasUnreadTurn":false}
    ]});
    projection.ingest(json!({"method":"thread/status/changed","params":{"threadId":"idle","status":{"type":"idle"}}}));
    priority.annotate(&mut sidebar, priority.revision());
    assert_eq!(sidebar["recentPriorityIds"], json!([]));
    let started =
        json!({"method":"turn/started","params":{"threadId":"side","turn":{"id":"first"}}});
    projection.ingest(started.clone());
    priority.annotate(&mut sidebar, priority.revision());
    assert_eq!(sidebar["recentPriorityIds"], json!(["main"]));
    projection.ingest(json!({"method":"turn/completed","params":{"threadId":"side","turn":{"id":"first","status":"completed"}}}));
    priority
        .clear(&sidebar, &HashSet::from(["main"]), priority.revision())
        .unwrap();
    // 测试引擎重复发旧轮次通知时，优先事项不复活；真正的新轮才再次加入。
    projection.ingest(started);
    priority.annotate(&mut sidebar, priority.revision());
    assert_eq!(sidebar["recentPriorityIds"], json!([]));
    projection.ingest(
        json!({"method":"turn/started","params":{"threadId":"side","turn":{"id":"second"}}}),
    );
    priority.annotate(&mut sidebar, priority.revision());
    assert_eq!(sidebar["recentPriorityIds"], json!(["main"]));
}

pub(super) fn request_key(generation: &str, id: &Value) -> String {
    format!("{generation}:{id}")
}

pub(super) fn async_question(thread_id: &str, turn_id: &Value, item: &Value) -> Option<Value> {
    let item_id = item["id"].as_str()?;
    let turn_id = turn_id.as_str()?;
    let questions:Vec<_>=item["questions"].as_array()?.iter().enumerate().filter_map(|(index,q)|{
        Some(json!({"id":serde_json::to_string(&json!(["request_user_input_async",item_id,index])).ok()?,
            "question":q["title"].as_str()?,"options":q["options"].as_array().into_iter().flatten()
                .filter_map(|o|o.as_str().map(|label|json!({"label":label}))).collect::<Vec<_>>()}))
    }).collect();
    if questions.is_empty() {
        return None;
    }
    Some(
        json!({"id":serde_json::to_string(&json!(["async-question",turn_id,item_id])).ok()?,
        "method":"remote/requestUserInputAsync","params":{"threadId":thread_id,"turnId":turn_id,"questions":questions}}),
    )
}

fn turn_started_ms(turn: &Value) -> Option<u64> {
    turn["turnStartedAtMs"].as_u64().or_else(|| {
        turn["startedAt"].as_u64().map(|value| {
            if value < 100_000_000_000 {
                value.saturating_mul(1000)
            } else {
                value
            }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn harness_plan_snapshot_restores_without_event_replay_and_keeps_explicit_empty() {
        let mut projection = Projection::default();
        let plan = json!([{"step":"核对实现","status":"inProgress"}]);
        projection.ingest(json!({"method":"turn/started","params":{
            "threadId":"main","turn":{"id":"turn","status":"inProgress","items":[]}}}));
        projection.ingest(json!({"method":"turn/plan/updated","params":{
            "threadId":"main","turnId":"turn","plan":plan}}));
        let revision = projection.sequence;
        // 新客户端不能依赖有限事件队列重播；计划需要独立保留。
        for _ in 0..=MAX_EVENTS {
            projection.push(json!({"method":"remote/sidebarChanged","params":{}}));
        }
        let page = json!({"scope":"turns","data":[{"id":"turn","items":[]}],"nextCursor":"older"});
        let restored = projection.history("main", page.clone(), true);
        assert_eq!(restored["data"][0]["plan"], plan);
        assert_eq!(restored["data"][0]["remotePlanRevision"], revision);
        assert_eq!(restored["data"][0]["remotePlanEpoch"], projection.epoch);
        assert_eq!(restored["nextCursor"], "older");
        let early = projection.history("main", json!({"data":[],"nextCursor":null}), true);
        assert_eq!(early["data"][0]["plan"], plan);
        assert_eq!(early["data"][0]["id"], "turn");
        assert_eq!(early["data"][0]["itemsComplete"], false);
        assert!(
            projection.history("other", page.clone(), true)["data"][0]
                .get("plan")
                .is_none()
        );
        let items = projection.history(
            "main",
            json!({"scope":"items","turnId":"turn","data":[],"itemsNextCursor":"items"}),
            false,
        );
        assert_eq!(items["plan"], plan);
        assert_eq!(items["itemsNextCursor"], "items");

        projection.ingest(json!({"method":"turn/plan/updated","params":{
            "threadId":"main","turnId":"turn","plan":[]}}));
        projection.ingest(json!({"method":"turn/plan/updated","params":{
            "threadId":"main","turnId":"turn"}}));
        assert_eq!(
            projection.history("main", page, true)["data"][0]["plan"],
            json!([])
        );
    }

    #[test]
    fn harness_plan_snapshot_retires_reverted_turn_and_isolates_engine_generations() {
        let mut projection = Projection::default();
        for turn in ["kept", "edited", "later"] {
            projection.ingest(json!({"method":"turn/plan/updated","params":{
                "threadId":"main","turnId":turn,"plan":[{"step":turn,"status":"pending"}]}}));
            projection.remember_compaction(
                "main",
                turn,
                json!({"id":format!("compact-{turn}"),"type":"contextCompaction"}),
                true,
                false,
            );
        }
        projection.retire_history_turns("main", &["edited".into(), "later".into()]);
        assert_eq!(projection.compaction_records.len(), 1);
        assert_eq!(projection.compaction_records[0].turn_id, "kept");
        projection.ingest(json!({"method":"turn/plan/updated","params":{
            "threadId":"main","turnId":"edited","plan":[{"step":"迟到旧任务","status":"pending"}]}}));
        projection.ingest(json!({"method":"item/completed","params":{
            "threadId":"main","turnId":"later","item":{"id":"late-compact","type":"contextCompaction"}}}));
        assert_eq!(projection.compaction_records.len(), 1);
        let page = json!({"data":[{"id":"kept","items":[]},{"id":"edited","items":[]}]});
        let history = projection.history("main", page.clone(), true);
        assert_eq!(history["data"][0]["plan"][0]["step"], "kept");
        assert!(history["data"][1].get("plan").is_none());
        assert!(
            !projection
                .plans
                .contains_key(&("main".into(), "later".into()))
        );

        let previous_epoch = projection.epoch.clone();
        projection
            .ingest(json!({"method":"harness/connected","_generation":"new","_generationIndex":1}));
        projection.ingest(
            json!({"method":"turn/plan/updated","_generation":"old","params":{
            "threadId":"main","turnId":"kept","plan":[{"step":"旧引擎","status":"pending"}]}}),
        );
        let history = projection.history("main", page, true);
        assert_ne!(history["data"][0]["remotePlanEpoch"], previous_epoch);
        assert!(history["data"][0].get("plan").is_none());
        projection.ingest(
            json!({"method":"turn/plan/updated","_generation":"new","params":{
            "threadId":"main","turnId":"new-turn","plan":[]}}),
        );
        projection.forget_deleted_thread("main");
        assert!(projection.plans.is_empty());
    }

    #[test]
    fn harness_first_token_uses_first_model_delta_and_resets_for_new_turn() {
        let mut projection = Projection::default();
        projection.ingest(json!({"method":"turn/started","params":{
            "threadId":"main","turn":{"id":"turn-a"}}}));
        projection.ingest(
            json!({"method":"item/commandExecution/outputDelta","params":{
            "threadId":"main","turnId":"turn-a","delta":"工具输出"}}),
        );
        assert!(projection.session_first_token("main").is_none());
        projection.ingest(json!({"method":"item/agentMessage/delta","params":{
            "threadId":"main","turnId":"turn-a","delta":""}}));
        assert!(projection.session_first_token("main").is_none());
        projection.ingest(json!({"method":"item/agentMessage/delta","params":{
            "threadId":"main","turnId":"turn-a","delta":"首个回复片段"}}));
        let first = projection.session_first_token("main").unwrap();
        assert_eq!(first.0, "turn-a");
        projection.ingest(json!({"method":"item/reasoning/summaryTextDelta","params":{
            "threadId":"main","turnId":"turn-a","delta":"后续思考"}}));
        assert_eq!(projection.session_first_token("main"), Some(first));

        projection.ingest(json!({"method":"turn/started","params":{
            "threadId":"main","turn":{"id":"turn-b"}}}));
        assert!(projection.session_first_token("main").is_none());
        projection.ingest(json!({"method":"item/agentMessage/delta","params":{
            "threadId":"main","turnId":"turn-a","delta":"旧轮次迟到片段"}}));
        assert!(projection.session_first_token("main").is_none());
        projection.ingest(json!({"method":"item/plan/delta","params":{
            "threadId":"main","turnId":"turn-b","delta":"新轮次"}}));
        assert_eq!(projection.session_first_token("main").unwrap().0, "turn-b");
    }

    #[test]
    fn session_live_turn_tracks_active_status_and_clears_on_disconnect() {
        let mut p = Projection::default();
        p.ingest(json!({"method":"turn/started","params":{"threadId":"main","turn":{"id":"t1"}}}));
        assert_eq!(
            p.session_live_turn("main").map(|(id, _)| id),
            Some("t1".into())
        );
        // 审批等待态仍属活跃轮次。
        p.ingest(json!({"method":"thread/status/changed","params":{"threadId":"main","status":{"type":"waiting"}}}));
        assert_eq!(
            p.session_live_turn("main").map(|(id, _)| id),
            Some("t1".into())
        );
        // 完成后立即退出活跃。
        p.ingest(json!({"method":"turn/completed","params":{"threadId":"main","turn":{"id":"t1","status":"completed"}}}));
        assert!(p.session_live_turn("main").is_none());
        // 下一轮 turn/started 即使早于 thread/status/changed 也能恢复活跃。
        p.ingest(json!({"method":"turn/started","params":{"threadId":"main","turn":{"id":"t2"}}}));
        assert_eq!(
            p.session_live_turn("main").map(|(id, _)| id),
            Some("t2".into())
        );
        // 报错进入 systemError 后重试/续发，turn/started 早于 thread/status/changed 时同样恢复活跃。
        p.ingest(json!({"method":"thread/status/changed","params":{"threadId":"main","status":{"type":"systemError"}}}));
        p.ingest(json!({"method":"turn/started","params":{"threadId":"main","turn":{"id":"t3"}}}));
        assert_eq!(
            p.session_live_turn("main").map(|(id, _)| id),
            Some("t3".into())
        );
        // 未进入 threads 表的会话在断连后同样必须清除 active，防止 rollout 耗时无限增长。
        p.started("persistent-side", "ps-1");
        assert_eq!(
            p.session_live_turn("persistent-side").map(|(id, _)| id),
            Some("ps-1".into())
        );
        p.ingest(json!({"method":"harness/disconnected","params":{}}));
        assert!(p.session_live_turn("main").is_none());
        assert!(p.session_live_turn("persistent-side").is_none());
    }

    #[test]
    fn generation_timing_codex_excludes_tools_waits_replay_and_other_turns() {
        let mut p = Projection::default();
        p.ingest_at(
            json!({"method":"turn/started","params":{"threadId":"main","turn":{"id":"one"}}}),
            1000,
        );
        for at in [1100, 1170] {
            p.ingest_at(json!({"method":"item/reasoning/textDelta","params":{"threadId":"main","turnId":"one","delta":"x"}}), at);
        }
        p.ingest_at(
            json!({"method":"item/started","params":{"threadId":"main","turnId":"one",
            "item":{"id":"tool","type":"commandExecution"}}}),
            20_000,
        );
        p.ingest_at(json!({"method":"item/commandExecution/outputDelta","params":{"threadId":"main","turnId":"one","delta":"tool"}}), 50_000);
        // 工具发起（item/started）代表模型刚吐完工具参数、工具尚未执行，尾边界推进到 20_000（18_900ms）；
        // 后续工具输出（50_000）与等待均不计入。
        assert_eq!(p.generation_timings["main"].duration(), Some(18_900));
        for at in [60_000, 60_030] {
            p.ingest_at(json!({"method":"item/agentMessage/delta","params":{"threadId":"main","turnId":"one","delta":"answer"}}), at);
        }
        p.ingest_at(json!({"method":"thread/tokenUsage/updated","params":{"threadId":"main","turnId":"one"}}), 70_000);
        p.ingest_at(json!({"method":"turn/completed","params":{"threadId":"main","turn":{"id":"one","status":"completed"}}}), 90_000);
        assert_eq!(p.generation_timings["main"].duration(), Some(18_930));
        p.ingest_at(
            json!({"method":"turn/started","params":{"threadId":"main","turn":{"id":"one"}}}),
            100_000,
        );
        p.ingest_at(json!({"method":"item/agentMessage/delta","params":{"threadId":"main","turnId":"one","delta":"late"}}), 200_000);
        assert_eq!(p.generation_timings["main"].duration(), Some(18_930));
        p.ingest_at(
            json!({"method":"turn/started","params":{"threadId":"main","turn":{"id":"two"}}}),
            300_000,
        );
        p.ingest_at(json!({"method":"item/agentMessage/delta","params":{"threadId":"main","turnId":"one","delta":"old"}}), 400_000);
        assert_eq!(p.generation_timings["main"].duration(), None);
        // 审批请求到达在用户等待之前先封口，用户审批后迟到的 item/started 与 contextCompaction 均不延长生成耗时。
        p.ingest_at(
            json!({"method":"turn/started","params":{"threadId":"approval","turn":{"id":"a1"}}}),
            1_000,
        );
        p.ingest_at(json!({"method":"item/reasoning/textDelta","params":{"threadId":"approval","turnId":"a1","delta":"think"}}), 2_000);
        p.ingest_at(json!({"id":1,"method":"item/commandExecution/requestApproval","params":{"threadId":"approval","turnId":"a1"}}), 5_000);
        p.ingest_at(json!({"method":"item/started","params":{"threadId":"approval","turnId":"a1","item":{"id":"cmd","type":"commandExecution"}}}), 125_000);
        p.ingest_at(json!({"method":"item/started","params":{"threadId":"approval","turnId":"a1","item":{"id":"cmp","type":"contextCompaction"}}}), 130_000);
        assert_eq!(p.generation_timings["approval"].duration(), Some(3_000));
        p.ingest_at(json!({"method":"item/agentMessage/delta","params":{"threadId":"main","turnId":"two","delta":"new"}}), 500_000);
        p.ingest_at(json!({"method":"harness/disconnected"}), 510_000);
        p.ingest_at(json!({"method":"item/agentMessage/delta","params":{"threadId":"main","turnId":"two","delta":"after gap"}}), 600_000);
        assert_eq!(p.generation_timings["main"].duration(), None);
    }

    #[test]
    fn harness_deleted_projection_rejects_late_activity_and_approvals_across_reconnect() {
        let mut projection = Projection::default();
        projection.ingest(json!({"method":"thread/status/changed","params":{"threadId":"gone","status":{"type":"active"}}}));
        projection.ingest(
            json!({"method":"turn/started","params":{"threadId":"gone","turn":{"id":"turn"}}}),
        );
        projection.ingest(json!({"id":1,"method":"item/commandExecution/requestApproval","params":{"threadId":"gone"}}));
        projection.push(json!({"method":"thread/deleted","params":{"threadId":"gone"}}));
        assert!(!projection.threads.contains_key("gone"));
        assert!(!projection.active.contains_key("gone"));
        assert!(projection.requests_for("gone").is_empty());
        projection
            .ingest(json!({"method":"harness/connected","_generation":"new","_generationIndex":1}));
        let sequence = projection.sequence;
        projection.ingest(json!({"method":"thread/status/changed","params":{"threadId":"gone","status":{"type":"active"}}}));
        projection.ingest(json!({"id":2,"method":"item/commandExecution/requestApproval","params":{"threadId":"gone"}}));
        assert!(projection.is_deleted("gone"));
        assert!(!projection.threads.contains_key("gone"));
        assert!(projection.requests_for("gone").is_empty());
        assert_eq!(projection.sequence, sequence);
        projection.ingest(json!({"method":"thread/status/changed","params":{"threadId":"control","status":{"type":"idle"}}}));
        assert!(projection.threads.contains_key("control"));
    }

    #[test]
    fn compaction_times_use_the_item_not_its_turn_or_a_new_clock() {
        let mut p = Projection::default();
        p.threads
            .insert("main".into(), json!({"model":"main-at-start"}));
        for (phase, t) in [("started", 1000), ("completed", 1008)] {
            let mut params = json!({"threadId":"main","turnId":"turn","item":{"id":"cut","type":"contextCompaction"}});
            params[&format!("{phase}AtMs")] = json!(t);
            p.ingest(json!({"method":format!("item/{phase}"),"params":params}));
            p.threads.get_mut("main").unwrap()["model"] = json!("changed");
        }
        p.ingest(json!({"method":"turn/completed","params":{"threadId":"main","turn":{"id":"turn","status":"completed","durationMs":18}}}));
        let item = p.compaction_event("main", "turn", "cut").unwrap();
        assert_eq!(item["recordedAtMs"], 1008);
        assert_eq!(item["durationMs"], 8);
        assert_eq!(item["compactionModel"], "main-at-start");
        assert_eq!(item["compactionModelSource"], "inferred");
        let mut mixed = json!({"startedAtMs":1000,"hoverObservedCompletedAtMs":2000});
        crate::compaction_facts::timing(&mut mixed);
        assert!(mixed["durationMs"].is_null());
        let mut claude = json!({"backend":"claude","startedAtMs":1000,"completedAtMs":2000,
            "durationMs":12,"compactionDurationSource":"observed"});
        crate::compaction_facts::timing(&mut claude);
        assert_eq!(claude["compactionDurationSource"], "observed");
        assert_eq!(claude["durationMs"], 12);
    }

    #[test]
    fn compaction_usage_is_invalidated_once_and_accepts_both_event_orders() {
        let mut p = Projection::default();
        let usage = |n: u64| {
            json!({"method":"thread/tokenUsage/updated","params":{
            "threadId":"main","turnId":"t","tokenUsage":{"last":{"totalTokens":n},
            "modelContextWindow":200_000,"total":{"totalTokens":500_000}}}})
        };
        let compact = |method: &str, id: &str, status: &str| {
            json!({"method":method,"params":{
            "threadId":"main","turnId":"t","item":{"id":id,"type":"contextCompaction","status":status}}})
        };
        p.ingest(usage(18_420));
        p.ingest(compact("item/completed", "failed", "failed"));
        assert_eq!(
            p.threads["main"]["tokenUsage"]["last"]["totalTokens"],
            18_420
        );
        p.ingest(compact("item/started", "one", "inProgress"));
        p.ingest(compact("item/completed", "one", "completed"));
        let view = p.thread(
            "main",
            json!({"tokenUsage":{"last":{"totalTokens":18_420}}}),
        );
        assert!(view["tokenUsage"]["last"]["totalTokens"].is_null());
        assert_eq!(view["tokenUsage"]["modelContextWindow"], 200_000);
        assert_eq!(view["tokenUsage"]["total"]["totalTokens"], 500_000);
        p.ingest(usage(4_000));
        p.ingest(compact("item/completed", "one", "completed"));
        assert_eq!(
            p.threads["main"]["tokenUsage"]["last"]["totalTokens"],
            4_000
        );
        p.ingest(compact("item/started", "two", "inProgress"));
        p.ingest(usage(0));
        p.ingest(compact("item/completed", "two", "completed"));
        assert_eq!(p.threads["main"]["tokenUsage"]["last"]["totalTokens"], 0);
        let mut done = compact("item/completed", "three", "completed");
        done["params"]["item"]["postTokens"] = json!(123);
        p.ingest(done);
        assert_eq!(p.threads["main"]["tokenUsage"]["last"]["totalTokens"], 123);

        // 压缩中收到无 turnId 的旧/切换模型用量帧不得提前锁死 completion 失效；
        // 且完成项明确携带 postTokens 时优先采用 postTokens 覆盖之前收到的用量。
        p.ingest(compact("item/started", "four", "inProgress"));
        p.ingest(json!({"method":"thread/tokenUsage/updated","params":{
            "threadId":"main","tokenUsage":{"last":{"totalTokens":90_000},
            "modelContextWindow":200_000,"total":{"totalTokens":500_000}}}}));
        p.ingest(compact("item/completed", "four", "completed"));
        assert!(
            p.threads["main"]["tokenUsage"]["last"]["totalTokens"].is_null(),
            "缺少 turnId 的旧用量通知不得阻止压缩完成时失效旧占用"
        );

        p.ingest(compact("item/started", "five", "inProgress"));
        p.ingest(usage(88_000));
        let mut done_five = compact("item/completed", "five", "completed");
        done_five["params"]["item"]["postTokens"] = json!(5_400);
        p.ingest(done_five);
        assert_eq!(
            p.threads["main"]["tokenUsage"]["last"]["totalTokens"], 5_400,
            "完成项明确携带 postTokens 时必须覆盖此前收到的用量"
        );

        // 活跃压缩中到达缺少 turnId 的完成项仍必须失效并广播。
        p.ingest(usage(77_000));
        p.ingest(compact("item/started", "six", "inProgress"));
        p.ingest(json!({"method":"item/completed","params":{
            "threadId":"main","item":{"id":"six","type":"contextCompaction","status":"completed"}}}));
        assert!(
            p.threads["main"]["tokenUsage"]["last"]["totalTokens"].is_null(),
            "活跃压缩中缺少 turnId 的完成项仍须失效旧占用"
        );

        // 真实 Codex 本地压缩期间，摘要 LLM 调用先上报带 outputTokens > 0 的 tokenUsage（含压缩前完整输入），
        // 若未再发出 recompute_token_usage（outputTokens == 0），完成项仍必须失效 last 而非滞留摘要调用占用；
        // 若随后发出 recompute_token_usage（outputTokens == 0），则正常显示重算后的压缩后上下文。
        p.ingest(usage(150_000));
        p.ingest(compact("item/started", "seven", "inProgress"));
        p.ingest(json!({"method":"thread/tokenUsage/updated","params":{
            "threadId":"main","turnId":"t","tokenUsage":{
                "last":{"inputTokens":150_000,"cachedInputTokens":120_000,"outputTokens":2_400,"totalTokens":152_400},
                "modelContextWindow":200_000,"total":{"totalTokens":652_400}}}}));
        assert_eq!(
            p.threads["main"]["tokenUsage"]["last"]["totalTokens"], 150_000,
            "压缩进行中的摘要生成调用不得提前把圆环抬高为摘要输入+输出"
        );
        assert_eq!(
            p.threads["main"]["tokenUsage"]["total"]["totalTokens"],
            652_400
        );
        p.ingest(compact("item/completed", "seven", "completed"));
        assert!(
            p.threads["main"]["tokenUsage"]["last"]["totalTokens"].is_null(),
            "仅有摘要生成调用 tokenUsage 时，压缩完成后必须将 last 置空失效"
        );

        p.ingest(usage(150_000));
        p.ingest(compact("item/started", "eight", "inProgress"));
        p.ingest(json!({"method":"thread/tokenUsage/updated","params":{
            "threadId":"main","turnId":"t","tokenUsage":{
                "last":{"inputTokens":150_000,"cachedInputTokens":0,"outputTokens":1_800,"totalTokens":151_800},
                "modelContextWindow":200_000,"total":{"totalTokens":804_200}}}}));
        p.ingest(json!({"method":"thread/tokenUsage/updated","params":{
            "threadId":"main","turnId":"t","tokenUsage":{
                "last":{"inputTokens":0,"cachedInputTokens":0,"outputTokens":0,"totalTokens":14_200},
                "modelContextWindow":200_000,"total":{"totalTokens":804_200}}}}));
        p.ingest(compact("item/completed", "eight", "completed"));
        assert_eq!(
            p.threads["main"]["tokenUsage"]["last"]["totalTokens"], 14_200,
            "recompute_token_usage（outputTokens == 0）必须在压缩完成后保留"
        );
    }

    #[test]
    fn harness_compaction_survives_reentry_before_history_persistence_and_after_completion() {
        let mut projection = Projection::default();
        let item = json!({"id":"compact-item","type":"contextCompaction","startedAtMs":2000});
        projection.ingest(json!({"method":"item/started","params":{
            "threadId":"main","turnId":"compact-turn","item":item}}));
        let history = json!({"scope":"turns","data":[{"id":"previous","startedAt":1,"items":[]}],
            "itemsPaginationByTurnId":{},"transcriptEvents":[]});
        let active = projection.history("main", history.clone(), true);
        assert_eq!(active["data"][0]["id"], "compact-turn");
        assert_eq!(active["data"][0]["status"], "inProgress");
        assert_eq!(active["transcriptEvents"][0]["item"]["completed"], false);
        assert_eq!(
            active["itemsPaginationByTurnId"]["compact-turn"]["complete"],
            false
        );
        let thread = projection.thread("main", json!({}));
        assert_eq!(thread["compaction"]["state"], "running");
        assert_eq!(thread["transcriptEvents"][0]["item"]["id"], "compact-item");
        projection.ingest(json!({"method":"item/completed","params":{
            "threadId":"main","turnId":"compact-turn","item":item}}));
        let completed = projection.history("main", history, true);
        assert_eq!(completed["transcriptEvents"][0]["item"]["completed"], true);
        let measured = &completed["transcriptEvents"][0]["item"];
        assert_eq!(measured["startedAtMs"], 2000);
        assert!(
            measured["hoverObservedStartedAtMs"].as_u64().unwrap()
                <= measured["hoverObservedCompletedAtMs"].as_u64().unwrap()
        );
        assert_eq!(projection.compaction("main")["state"], "idle");
        // 迟到的开始事件不能把完成记录重新锁定，且不依赖发送新消息来恢复显示。
        projection.ingest(json!({"method":"item/started","params":{
            "threadId":"main","turnId":"compact-turn","item":item}}));
        assert_eq!(projection.compaction("main")["state"], "idle");
        assert_eq!(
            projection.thread("main", json!({}))["transcriptEvents"][0]["item"]["completed"],
            true
        );
        projection.ingest(json!({"method":"item/completed","params":{
            "threadId":"other","turnId":"other-turn","completedAtMs":3000,
            "item":{"type":"contextCompaction","id":"finish-only"}}}));
        let other = projection.thread("other", json!({}));
        let finish_only = &other["transcriptEvents"][0]["item"];
        assert_eq!(finish_only["completedAtMs"], 3000);
        assert!(finish_only["startedAtMs"].is_null());
        assert!(finish_only["hoverObservedStartedAtMs"].is_null());
    }

    #[test]
    fn harness_compaction_history_keeps_pagination_and_other_threads_isolated() {
        let mut projection = Projection::default();
        projection.ingest(
            json!({"method":"item/started","params":{"threadId":"main","turnId":"compact-turn",
            "item":{"id":"compact","type":"contextCompaction","startedAtMs":2000}}}),
        );
        let page = json!({"scope":"turns","data":[{"id":"older","startedAt":1,"items":[]}],
            "itemsPaginationByTurnId":{},"transcriptEvents":[],"nextCursor":"older-cursor"});
        let older = projection.history("main", page.clone(), false);
        let mut expected = page.clone();
        expected["data"][0]["remotePlanEpoch"] = json!(projection.epoch);
        assert_eq!(older, expected);
        assert_eq!(projection.history("other", page.clone(), true), expected);
        let persisted = json!({"scope":"turns","data":[{"id":"compact-turn","startedAt":2,"items":[]}],
            "itemsPaginationByTurnId":{},"transcriptEvents":[]});
        assert_eq!(
            projection.history("main", persisted, true)["data"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        projection
            .ingest(json!({"method":"harness/connected","_generation":"new","_generationIndex":1}));
        assert!(projection.compaction_records.is_empty());
    }

    #[test]
    fn restart_activity_recovers_native_compaction_and_retires_stale_execution() {
        let mut projection = Projection::default();
        projection.ingest(
            json!({"method":"harness/connected","_generation":"reconnected","_generationIndex":1}),
        );
        projection.threads.insert(
            "main".into(),
            json!({"model":"current-model-after-reinstall"}),
        );
        projection
            .pending_compaction_models
            .insert("main".into(), "another-command-model".into());
        let active = json!({"id":"main","cwd":"test","status":{"type":"active"}});
        let compact = json!({"id":"compact-turn","status":"inProgress","itemsView":"full","items":[
            {"id":"compact-item","type":"contextCompaction"}]});
        let version = projection.activity_version("main");
        projection.reconcile_native_activity("main", &version, &active, Some(&compact));
        assert_eq!(projection.compaction("main")["state"], "running");
        let item = projection
            .compaction_event("main", "compact-turn", "compact-item")
            .unwrap();
        assert_eq!(item["completed"], false);
        assert!(item["hoverObservedStartedAtMs"].is_null());
        assert!(
            item["compactionModel"].is_null(),
            "重连时不能借当前型号推定旧压缩型号"
        );
        assert_eq!(
            projection.pending_compaction_models["main"], "another-command-model",
            "恢复历史条目不能消耗另一操作的模型证据"
        );

        let mut completed = compact.clone();
        completed["status"] = json!("completed");
        let idle = json!({"id":"main","cwd":"test","status":{"type":"idle"}});
        let version = projection.activity_version("main");
        projection.reconcile_native_activity("main", &version, &idle, Some(&completed));
        let view = projection.thread("main", active.clone());
        assert_eq!(view["priority"]["active"], false);
        assert_eq!(view["compaction"]["state"], "idle");
        assert_eq!(view["transcriptEvents"][0]["item"]["completed"], true);
        assert_ne!(view["hasUnreadTurn"], true, "状态核对不是新回复");
        let sequence = projection.sequence;
        let version = projection.activity_version("main");
        projection.reconcile_native_activity("main", &version, &idle, Some(&completed));
        assert_eq!(projection.sequence, sequence, "相同快照不能反复触发重读");

        let version = projection.activity_version("main");
        projection.ingest(
            json!({"method":"turn/started","params":{"threadId":"main","turn":{"id":"new-turn"}}}),
        );
        projection.reconcile_native_activity("main", &version, &idle, Some(&completed));
        assert_eq!(
            projection.active["main"], "new-turn",
            "迟到读取不能清除新轮次"
        );
        projection.ingest(json!({"method":"turn/completed","params":{
            "threadId":"main","turn":{"id":"compact-turn","status":"completed"}}}));
        assert_eq!(projection.active["main"], "new-turn");

        let version = projection.activity_version("main");
        projection.ingest(
            json!({"method":"harness/connected","_generation":"next","_generationIndex":2}),
        );
        projection.reconcile_native_activity("main", &version, &active, Some(&compact));
        assert!(
            projection.compactions.is_empty(),
            "旧连接读取不能恢复旧执行"
        );
    }

    #[test]
    fn restart_activity_does_not_infer_running_from_old_or_incomplete_compaction_items() {
        let mut projection = Projection::default();
        let native = json!({"id":"main","cwd":"test","status":{"type":"active"}});
        for turn in [
            json!({"id":"old","status":"completed","itemsView":"full","items":[{"id":"c","type":"contextCompaction"}]}),
            json!({"id":"partial","status":"inProgress","itemsView":"summary","items":[{"id":"c","type":"contextCompaction"}]}),
            json!({"id":"replying","status":"inProgress","itemsView":"full","completedItemIds":{"c":true},
                "items":[{"id":"c","type":"contextCompaction"},{"id":"reply","type":"agentMessage","text":"继续"}]}),
        ] {
            let version = projection.activity_version("main");
            projection.reconcile_native_activity("main", &version, &native, Some(&turn));
            assert_eq!(projection.compaction("main")["state"], "idle");
        }
        let version = projection.activity_version("main");
        projection.reconcile_native_activity(
            "main",
            &version,
            &json!({"id":"main","status":{"type":"unknown"}}),
            None,
        );
        assert_eq!(
            projection.threads["main"]["status"]["type"], "active",
            "未知读取不能假报空闲"
        );
    }

    #[test]
    fn harness_cached_summary_uses_live_activity_approval_and_read_state() {
        let mut projection = Projection::default();
        let cached = crate::codex_service::normalize_thread(&json!({
            "id":"main","cwd":"test","status":{"type":"idle"},"hasUnreadTurn":true
        }))
        .unwrap();
        projection.ingest(json!({"method":"thread/status/changed",
            "params":{"threadId":"main","status":{"type":"active"}}}));
        projection.ingest(json!({"method":"turn/started","params":{
            "threadId":"main","turn":{"id":"turn-a"}
        }}));
        assert_eq!(
            projection.thread("main", cached.clone())["priority"]["active"],
            true
        );
        projection.ingest(
            json!({"id":7,"method":"item/commandExecution/requestApproval",
            "params":{"threadId":"main","turnId":"turn-a"}}),
        );
        assert_eq!(
            projection.thread("main", cached.clone())["priority"]["attentionState"],
            "waiting"
        );
        projection.resolve(&request_key("", &json!(7)));
        projection.ingest(json!({"method":"turn/completed","params":{
            "threadId":"main","turn":{"id":"turn-a","status":"completed"}
        }}));
        projection.ingest(json!({"method":"thread/readState/updated","params":{
            "threadId":"main","readState":{"firstUnread":null,"revision":"read"}
        }}));
        let idle = projection.thread("main", cached);
        assert_eq!(idle["priority"]["active"], false);
        assert_eq!(idle["priority"]["attentionState"], "idle");
        assert_eq!(idle["hasUnreadTurn"], false);
    }

    #[test]
    fn harness_read_state_changed_and_failed_turns_update_sidebar_projection() {
        let mut projection = Projection::default();
        let cached = crate::codex_service::normalize_thread(&json!({
            "id":"main","cwd":"test","status":{"type":"idle"},"hasUnreadTurn":false
        }))
        .unwrap();
        projection.ingest(json!({"method":"thread/readState/changed","params":{
            "threadId":"main","readState":{"firstUnread":{"turnId":"turn-a"},"revision":"r1"}
        }}));
        assert_eq!(
            projection.thread("main", cached.clone())["hasUnreadTurn"],
            true
        );
        projection.ingest(json!({"method":"thread/readState/changed","params":{
            "threadId":"main","readState":{"firstUnread":null,"revision":"r2"}
        }}));
        assert_eq!(
            projection.thread("main", cached.clone())["hasUnreadTurn"],
            false
        );
        projection.ingest(json!({"method":"turn/completed","params":{
            "threadId":"main","turn":{"id":"turn-b","status":"failed",
                "error":{"statusCode":429,"message":"rate limit exceeded"}}
        }}));
        let failed = projection.thread("main", cached);
        assert_eq!(failed["lastTurnOutcome"]["kind"], "rateLimit");
        assert_eq!(failed["hasUnreadTurn"], true);
        assert_eq!(failed["priority"]["attentionState"], "error");
        assert_eq!(failed["priority"]["error"], true);

        projection.ingest(json!({"method":"turn/completed","params":{
            "threadId":"main","turn":{"id":"turn-c","status":"failed",
                "error":{"code":"429","codex_error_info":{
                    "response_too_many_failed_attempts":{"http_status_code":429}
                }}}
        }}));
        assert_eq!(
            projection.thread("main", json!({"id":"main"}))["lastTurnOutcome"]["kind"],
            "rateLimit"
        );
    }

    #[test]
    fn harness_projection_rejects_old_generations_and_preserves_terminal_order() {
        let mut projection = Projection::default();
        projection
            .ingest(json!({"method":"harness/connected","_generation":"new","_generationIndex":2}));
        let epoch = projection.epoch.clone();
        projection
            .ingest(json!({"method":"harness/connected","_generation":"old","_generationIndex":1}));
        projection.ingest(json!({"method":"harness/disconnected","_generation":"old"}));
        assert_eq!(projection.epoch, epoch);
        projection.ingest(json!({"method":"turn/completed","_generation":"new",
            "params":{"threadId":"thread-a","turn":{"id":"turn-a","status":"completed"}}}));
        projection.started("thread-a", "turn-a");
        assert!(projection.active.is_empty());
        assert_eq!(
            projection.thread("thread-a", json!({}))["lastTurnOutcome"]["status"],
            "completed"
        );
        projection
            .active
            .insert("thread-a".to_owned(), "turn-a".to_owned());
        let sequence = projection.sequence;
        projection.ingest(json!({"method":"turn/completed","_generation":"new",
            "params":{"threadId":"thread-a","turn":{"id":"turn-a","status":"completed"}}}));
        assert_eq!(projection.sequence, sequence);
        assert!(projection.active.is_empty());
    }

    #[test]
    fn harness_projection_approval_notifications_survive_snapshot_and_resolve() {
        let mut projection = Projection::default();
        projection.ingest(
            json!({"method":"harness/connected","_generation":"engine","_generationIndex":1}),
        );
        projection.ingest(
            json!({"id":7,"method":"item/commandExecution/requestApproval","_generation":"engine",
            "params":{"threadId":"thread-a","command":"echo test"}}),
        );
        let snapshot = projection.notifications(&json!({}));
        assert_eq!(snapshot["pending"].as_array().unwrap().len(), 1);
        super::super::super::validate_notifications_response(&snapshot, &json!({})).unwrap();
        let cursor = projection.notification_sequence;
        projection.resolve(&request_key("engine", &json!(7)));
        let request = json!({"epoch":projection.epoch,"cursor":cursor});
        let updated = projection.notifications(&request);
        super::super::super::validate_notifications_response(&updated, &request).unwrap();
        assert_eq!(updated["pending"], json!([]));
        assert_eq!(updated["events"][0]["action"], "dismiss");
        assert!(projection.requests.is_empty());
    }

    #[test]
    fn harness_subagent_events_refresh_parents_without_adding_writable_requests() {
        let mut projection = Projection::default();
        projection
            .ingest(json!({"method":"harness/connected","_generation":"one","_generationIndex":1}));
        projection.ingest(
            json!({"method":"thread/started","_generation":"one","params":{
            "thread":{"id":"child","cwd":"test","parentThreadId":"parent","ephemeral":true,
                "agentNickname":"测试子智能体","status":{"type":"active"}}}}),
        );
        assert!(projection.subagents.threads.contains_key("child"));
        assert!(!projection.threads.contains_key("child"));
        projection.ingest(
            json!({"id":17,"method":"item/commandExecution/requestApproval","_generation":"one",
            "params":{"threadId":"child","turnId":"turn"}}),
        );
        projection.ingest(
            json!({"method":"item/agentMessage/delta","_generation":"one",
            "params":{"threadId":"child","turnId":"turn","itemId":"reply","delta":"片段"}}),
        );
        assert!(projection.requests.is_empty());
        assert!(projection.notifications.is_empty());
        assert!(projection.events.iter().any(|(_, event)| event["method"]
            == "remote/relatedThreadsChanged"
            && event["params"]["threadId"] == "parent"));
        assert!(
            projection
                .events
                .iter()
                .any(|(_, event)| event["method"] == "item/agentMessage/delta"
                    && event["params"]["threadId"] == "child")
        );
        projection
            .ingest(json!({"method":"harness/connected","_generation":"two","_generationIndex":2}));
        projection.ingest(
            json!({"method":"thread/started","_generation":"one","params":{
            "thread":{"id":"old-child","cwd":"test","parentThreadId":"parent","ephemeral":true}}}),
        );
        assert!(
            projection.subagents.threads.is_empty(),
            "旧连接的临时子会话不能在重连后复活"
        );
    }

    #[test]
    fn harness_projection_filters_ephemeral_children_and_resets_truncated_event_cursors() {
        let mut projection = Projection::default();
        projection.ingest(json!({"method":"thread/started","params":{"thread":{"id":"child","cwd":"test","ephemeral":true}}}));
        projection.ingest(json!({"method":"turn/completed","params":{"threadId":"child","turn":{"id":"child-turn","status":"completed"}}}));
        assert!(projection.notifications.is_empty());
        for index in 0..MAX_EVENTS + 2 {
            projection.push(json!({"method":"test/event","params":{"index":index}}));
        }
        let response = projection.events(&json!({"epoch":projection.epoch,"cursor":0}));
        assert_eq!(response["reset"], true);
        assert_eq!(response["events"], json!([]));
    }

    #[test]
    fn has_unpersisted_latest_turn_ignores_older_completed_compactions_and_detects_same_turn_pending()
     {
        let mut projection = Projection::default();
        let thread_id = "codex-thread-compact";
        // 1) 更早历史轮次的已完成压缩不得让最新轮次指纹永久为 null（startedAt 按秒自动换算毫秒）
        projection.compaction_records.push_back(CompactionRecord {
            usage_received: false,
            thread_id: thread_id.to_owned(),
            turn_id: "turn-old".to_owned(),
            position_at_ms: 1_700_000_001_000,
            sequence: 1,
            item: json!({ "id": "cmp-old", "type": "contextCompaction", "completed": true }),
        });
        let latest_turn = json!({
            "id": "turn-new",
            "status": "completed",
            "startedAt": 1_700_000_002,
            "items": [{ "id": "u-1", "type": "userMessage" }]
        });
        assert!(
            !projection.has_unpersisted_latest_turn(thread_id, Some(&latest_turn)),
            "历史轮次已完成压缩早于末轮起始时间时，不应被判为未落盘"
        );

        // 2) 同轮压缩尚未进入原生 latest_turn.items 时必须判未落盘
        projection.compaction_records.push_back(CompactionRecord {
            usage_received: false,
            thread_id: thread_id.to_owned(),
            turn_id: "turn-new".to_owned(),
            position_at_ms: 1_700_000_002_500,
            sequence: 2,
            item: json!({ "id": "cmp-same", "type": "contextCompaction", "completed": true }),
        });
        assert!(
            projection.has_unpersisted_latest_turn(thread_id, Some(&latest_turn)),
            "同轮压缩尚未落盘进 latest_turn.items 时必须返回 true"
        );

        // 3) 同轮压缩已进入 latest_turn.items 但原生条目尚未落盘终态 -> 仍判未落盘
        let latest_in_progress_cmp = json!({
            "id": "turn-new",
            "status": "inProgress",
            "turnStartedAtMs": 1_700_000_002_000u64,
            "items": [{ "id": "cmp-same", "type": "contextCompaction", "status": "inProgress", "completed": false }]
        });
        assert!(projection.has_unpersisted_latest_turn(thread_id, Some(&latest_in_progress_cmp)));

        // 4) 同轮压缩已在原生条目落盘完成态 -> 允许输出指纹
        let latest_done_cmp = json!({
            "id": "turn-new",
            "status": "completed",
            "turnStartedAtMs": 1_700_000_002_000u64,
            "items": [{ "id": "cmp-same", "type": "contextCompaction", "status": "completed", "completed": true }]
        });
        assert!(!projection.has_unpersisted_latest_turn(thread_id, Some(&latest_done_cmp)));

        // 5) 晚于末轮起始时间的其他轮独立已完成压缩 -> 仍判未落盘
        projection.compaction_records.push_back(CompactionRecord {
            usage_received: false,
            thread_id: thread_id.to_owned(),
            turn_id: "turn-after".to_owned(),
            position_at_ms: 1_700_000_003_000,
            sequence: 3,
            item: json!({ "id": "cmp-after", "type": "contextCompaction", "completed": true }),
        });
        assert!(projection.has_unpersisted_latest_turn(thread_id, Some(&latest_done_cmp)));
    }

    #[test]
    fn ingest_compaction_item_freezes_start_anchor_for_closed_and_active_turns() {
        let mut projection =
            Projection::with_recent_priority(Arc::new(RecentPriority::new(&std::env::temp_dir())));
        projection.ingest(json!({
            "method": "harness/connected",
            "_generation": "gen-anchor",
            "_generationIndex": 1
        }));

        // 1) 已结束轮次触发无 source 字段的压缩：启动瞬间冻结 afterTurn = true，完成事件不得覆盖
        projection.ingest(json!({
            "method": "item/started",
            "_generation": "gen-anchor",
            "params": {
                "threadId": "t-closed",
                "turnId": "turn-closed",
                "item": { "id": "cmp-closed", "type": "contextCompaction" }
            }
        }));
        assert_eq!(
            projection
                .compaction_event("t-closed", "turn-closed", "cmp-closed")
                .unwrap()["compactionAnchor"]["afterTurn"],
            true
        );
        projection
            .active
            .insert("t-closed".to_owned(), "turn-closed".to_owned());
        projection.ingest(json!({
            "method": "item/completed",
            "_generation": "gen-anchor",
            "params": {
                "threadId": "t-closed",
                "turnId": "turn-closed",
                "item": { "id": "cmp-closed", "type": "contextCompaction", "status": "completed" }
            }
        }));
        assert_eq!(
            projection
                .compaction_event("t-closed", "turn-closed", "cmp-closed")
                .unwrap()["compactionAnchor"]["afterTurn"],
            true,
            "完成事件到达时必须保留启动瞬间冻结的 afterTurn=true 锚点"
        );

        // 2) 活跃执行中轮次触发轮内压缩：启动瞬间冻结 afterTurn = false，轮次结束后完成也不跳到轮末
        projection.ingest(json!({
            "method": "turn/started",
            "_generation": "gen-anchor",
            "params": {
                "threadId": "t-active",
                "turn": { "id": "turn-active", "status": "inProgress" }
            }
        }));
        projection.ingest(json!({
            "method": "item/started",
            "_generation": "gen-anchor",
            "params": {
                "threadId": "t-active",
                "turnId": "turn-active",
                "item": { "id": "cmp-active", "type": "contextCompaction" }
            }
        }));
        assert_eq!(
            projection
                .compaction_event("t-active", "turn-active", "cmp-active")
                .unwrap()["compactionAnchor"]["afterTurn"],
            false
        );
        projection.active.remove("t-active");
        projection.ingest(json!({
            "method": "item/completed",
            "_generation": "gen-anchor",
            "params": {
                "threadId": "t-active",
                "turnId": "turn-active",
                "item": { "id": "cmp-active", "type": "contextCompaction", "status": "completed" }
            }
        }));
        assert_eq!(
            projection
                .compaction_event("t-active", "turn-active", "cmp-active")
                .unwrap()["compactionAnchor"]["afterTurn"],
            false,
            "轮内压缩完成后即使所属轮次已结束，也必须保持启动时冻结的 afterTurn=false"
        );
    }

    #[tokio::test]
    async fn push_notifies_event_waiter_immediately_for_streaming_deltas() {
        let notify = Arc::new(tokio::sync::Notify::new());
        let mut projection = Projection::with_recent_priority_and_notify(
            Arc::new(RecentPriority::new(&std::env::temp_dir())),
            notify.clone(),
        );
        let initial = projection.events(&json!({"cursor": 0, "epoch": ""}));
        let epoch = initial["epoch"].as_str().unwrap().to_owned();
        let cursor = initial["cursor"].as_u64().unwrap();

        let waiter = notify.notified();
        tokio::pin!(waiter);
        waiter.as_mut().enable();

        projection.push(json!({
            "method": "item/agentMessage/delta",
            "params": {"threadId": "thread-1", "turnId": "turn-1", "itemId": "msg-1", "delta": "你好"}
        }));

        tokio::time::timeout(std::time::Duration::from_millis(50), waiter)
            .await
            .expect("Projection::push 必须立即唤醒直推等待者，不得等待轮询间隔");
        let drained = projection.events(&json!({"cursor": cursor, "epoch": epoch}));
        assert_eq!(drained["reset"], false);
        assert_eq!(drained["events"].as_array().unwrap().len(), 1);
        assert_eq!(drained["events"][0]["params"]["delta"], "你好");
    }

    #[test]
    fn is_waiting_interaction_detects_reconnect_active_flags_and_waiting_status() {
        let mut projection = Projection::default();
        assert!(!projection.is_waiting_interaction("t-1"));
        projection.threads.insert(
            "t-1".into(),
            json!({"id":"t-1","status":{"type":"active","activeFlags":["waitingOnApproval"]}}),
        );
        assert!(projection.is_waiting_interaction("t-1"));
        projection.threads.insert(
            "t-2".into(),
            json!({"id":"t-2","status":{"type":"active","activeFlags":["waitingOnUserInput"]}}),
        );
        assert!(projection.is_waiting_interaction("t-2"));
        projection.threads.insert(
            "t-3".into(),
            json!({"id":"t-3","status":{"type":"waiting"}}),
        );
        assert!(projection.is_waiting_interaction("t-3"));
        projection.threads.insert(
            "t-4".into(),
            json!({"id":"t-4","status":{"type":"active","activeFlags":[]}}),
        );
        assert!(!projection.is_waiting_interaction("t-4"));
    }

    #[test]
    fn ingest_characterization_thread_settings_goal_usage_section_hover_and_resolve() {
        let mut projection = Projection::default();
        projection.ingest(json!({
            "method": "harness/connected",
            "_generation": "g1",
            "_generationIndex": 1
        }));

        // 1) thread/started 继承既有 model/reasoningEffort/serviceTier；非法线程写入 hidden_threads 拦截后续事件。
        projection.threads.insert(
            "t-1".into(),
            json!({"id":"t-1","model":"gpt-6","reasoningEffort":"high","serviceTier":"pro"}),
        );
        projection.ingest(json!({
            "method": "thread/started",
            "_generation": "g1",
            "params": {"thread": {"id": "t-1", "cwd": "E:/work"}}
        }));
        assert_eq!(projection.threads["t-1"]["model"], "gpt-6");
        assert_eq!(projection.threads["t-1"]["reasoningEffort"], "high");
        assert_eq!(projection.threads["t-1"]["serviceTier"], "pro");

        projection.ingest(json!({
            "method": "thread/started",
            "_generation": "g1",
            "params": {"thread": {"id": "t-hidden", "ephemeral": true}}
        }));
        assert!(projection.hidden_threads.contains("t-hidden"));
        let seq_before_hidden = projection.sequence;
        projection.ingest(json!({
            "method": "thread/goal/updated",
            "_generation": "g1",
            "params": {"threadId": "t-hidden", "goal": {"text": "ignored"}}
        }));
        assert_eq!(projection.sequence, seq_before_hidden);

        // 2) thread/settings/updated 支持 threadSettings 嵌套与顶层回退（含 effort -> reasoningEffort 与 fastMode）。
        projection.ingest(json!({
            "method": "thread/settings/updated",
            "_generation": "g1",
            "params": {
                "threadId": "t-1",
                "threadSettings": {"model": "gpt-6.1", "effort": "xhigh", "fastMode": true}
            }
        }));
        assert_eq!(projection.threads["t-1"]["model"], "gpt-6.1");
        assert_eq!(projection.threads["t-1"]["reasoningEffort"], "xhigh");
        assert_eq!(projection.threads["t-1"]["fastMode"], true);
        projection.ingest(json!({
            "method": "thread/settings/updated",
            "_generation": "g1",
            "params": {"threadId": "t-1", "reasoningEffort": "medium", "fastMode": false}
        }));
        assert_eq!(projection.threads["t-1"]["reasoningEffort"], "medium");
        assert_eq!(projection.threads["t-1"]["fastMode"], false);

        // 3) thread/goal/updated 与 thread/goal/cleared 读写 threads[id]["goal"]。
        projection.ingest(json!({
            "method": "thread/goal/updated",
            "_generation": "g1",
            "params": {"threadId": "t-1", "goal": {"title": "重构"}}
        }));
        assert_eq!(projection.threads["t-1"]["goal"]["title"], "重构");
        projection.ingest(json!({
            "method": "thread/goal/cleared",
            "_generation": "g1",
            "params": {"threadId": "t-1", "goal": null}
        }));
        assert!(projection.threads["t-1"]["goal"].is_null());

        // 4) thread/tokenUsage/updated 写入 threads[id]["tokenUsage"]。
        projection.ingest(json!({
            "method": "thread/tokenUsage/updated",
            "_generation": "g1",
            "params": {"threadId": "t-1", "turnId": "turn-1", "tokenUsage": {"total": {"totalTokens": 123}}}
        }));
        assert_eq!(
            projection.threads["t-1"]["tokenUsage"]["total"]["totalTokens"],
            123
        );

        // 5) serverRequest/resolved 经 ingest 路径移除挂起请求。
        projection.ingest(json!({
            "id": "req-1",
            "method": "item/commandExecution/requestApproval",
            "_generation": "g1",
            "params": {"threadId": "t-1"}
        }));
        assert_eq!(projection.requests_for("t-1").len(), 1);
        projection.ingest(json!({
            "method": "serverRequest/resolved",
            "_generation": "g1",
            "params": {"threadId": "t-1", "requestId": "req-1"}
        }));
        assert!(projection.requests_for("t-1").is_empty());

        // 6) thread/section/changed 推送 sidebarChanged(section) 且工具项补齐 hoverObservedStartedAtMs。
        projection.ingest(json!({
            "method": "thread/section/changed",
            "_generation": "g1",
            "params": {"threadId": "t-1"}
        }));
        assert!(
            projection
                .events
                .iter()
                .any(|(_, ev)| ev["method"] == "remote/sidebarChanged"
                    && ev["params"]["reason"] == "section")
        );
        projection.ingest(json!({
            "method": "item/started",
            "_generation": "g1",
            "params": {
                "threadId": "t-1",
                "turnId": "turn-1",
                "startedAtMs": 4200,
                "item": {"id": "cmd-1", "type": "commandExecution"}
            }
        }));
        let (_, tool_ev) = projection
            .events
            .iter()
            .rev()
            .find(|(_, ev)| ev["method"] == "item/started")
            .unwrap();
        assert_eq!(tool_ev["params"]["item"]["startedAtMs"], 4200);
        assert!(
            tool_ev["params"]["item"]["hoverObservedStartedAtMs"]
                .as_u64()
                .is_some()
        );
        crate::public_sanitize::assert_no_leaked_internal_keys(
            tool_ev,
            crate::public_sanitize::SanitizeProfile::Strict,
        );
    }

    #[test]
    fn turn_outcome_kind_reuses_rate_limit_classifier_without_misclassifying_quota_errors() {
        assert_eq!(
            turn_outcome_kind(&json!({ "status": "completed", "error": null })),
            "completed"
        );
        // 计费余额不足与磁盘配额错误不得误标为限流 rateLimit。
        for non_rate_limit in [
            json!({ "status": "failed", "error": { "statusCode": 429, "message": "You exceeded your current quota (insufficient_quota)" } }),
            json!({ "status": "failed", "error": { "message": "write failed: disk quota exceeded" } }),
            json!({ "status": "failed", "error": { "message": "Your credit balance is too low" } }),
            json!({ "status": "failed", "error": { "code": "billing_not_active", "message": "quota disabled" } }),
            json!({ "status": "failed", "error": { "statusCode": 401, "message": "rate limit header invalid" } }),
        ] {
            assert_eq!(
                turn_outcome_kind(&non_rate_limit),
                "failed",
                "不应误判为 rateLimit: {non_rate_limit}"
            );
        }
        // 真实 429 与上游限流文案应判为 rateLimit。
        for rate_limited in [
            json!({ "status": "failed", "error": { "statusCode": 429, "message": "Too many requests" } }),
            json!({
                "status": "failed",
                "error": {
                    "codexErrorInfo": { "httpConnectionFailed": { "httpStatusCode": 429 } },
                    "message": "connection failed"
                }
            }),
            json!({ "status": "failed", "error": { "message": "RESOURCE_EXHAUSTED: please retry later" } }),
            json!({ "status": "failed", "error": { "message": "Rate limit exceeded" } }),
        ] {
            assert_eq!(
                turn_outcome_kind(&rate_limited),
                "rateLimit",
                "真实限流应判为 rateLimit: {rate_limited}"
            );
        }
    }

    #[test]
    fn codex_requests_and_emitted_frames_do_not_leak_internal_keys() {
        let mut projection = Projection::default();
        projection.ingest(json!({
            "method": "harness/connected",
            "_generation": "g1",
            "_generationIndex": 1
        }));
        projection.ingest(json!({
            "id": "req-sanitize-1",
            "method": "item/commandExecution/requestApproval",
            "_generation": "g1",
            "_generationIndex": 1,
            "_queueRecoveryCheck": true,
            "params": { "threadId": "t-1", "command": "cargo check" }
        }));
        let requests = projection.requests_for("t-1");
        assert_eq!(requests.len(), 1);
        crate::public_sanitize::assert_no_leaked_internal_keys(
            &json!({ "requests": requests }),
            crate::public_sanitize::SanitizeProfile::Strict,
        );
        for (_, ev) in &projection.events {
            crate::public_sanitize::assert_no_leaked_internal_keys(
                ev,
                crate::public_sanitize::SanitizeProfile::Strict,
            );
        }
    }

    #[tokio::test]
    async fn early_return_side_thread_started_and_subagent_frames_strip_internal_keys() {
        // 1) 通过真实侧边创建流程登记 `sides.threads`，验证 `is_side` 的 `thread/started` 早退分支清洗内部键。
        let (_directory, authorization) = crate::tests::harness_fixture().await;
        let controller = &authorization.controller;
        let parent = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"侧边清洗回归父会话"}),
                &authorization,
            )
            .await
            .unwrap();
        let parent_id = parent["threadId"].as_str().unwrap().to_owned();
        let side = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent_id}),
                &authorization,
            )
            .await
            .unwrap();
        let side_id = side["threadId"].as_str().unwrap().to_owned();

        let (epoch, cursor) = {
            let mut projection = controller.engines.codex().projection.write().await;
            let cursor = projection.sequence;
            let epoch = projection.epoch.clone();
            let generation = projection.generation.clone();
            assert!(projection.sides.threads.contains_key(&side_id));
            projection.ingest(json!({
                "method": "thread/started",
                "_generation": generation,
                "_generationIndex": 9,
                "_generationObservedAtMs": 123456,
                "params": {
                    "thread": {
                        "id": side_id,
                        "cwd": "E:/work",
                        "ephemeral": true
                    }
                }
            }));
            projection.ingest(json!({
                "method": "thread/started",
                "_generation": generation,
                "_generationIndex": 10,
                "_generationObservedAtMs": 123457,
                "params": {
                    "thread": {
                        "id": "sub-sanitize-child",
                        "cwd": "E:/work",
                        "parentThreadId": parent_id,
                        "ephemeral": true,
                        "status": { "type": "active" }
                    }
                }
            }));
            projection.ingest(json!({
                "method": "item/started",
                "_generation": generation,
                "_generationIndex": 11,
                "_generationObservedAtMs": 123458,
                "params": {
                    "threadId": "sub-sanitize-child",
                    "turnId": "turn-sub-1",
                    "item": { "id": "msg-sub-1", "type": "agentMessage", "text": "hello" }
                }
            }));
            (epoch, cursor)
        };

        let events_payload = controller
            .engines
            .codex()
            .projection
            .read()
            .await
            .events(&json!({ "epoch": epoch, "cursor": cursor }));
        let events = events_payload["events"].as_array().unwrap();
        assert!(
            events
                .iter()
                .any(|ev| ev["method"] == "thread/started"
                    && ev["params"]["thread"]["id"] == side_id),
            "侧边 thread/started 早退帧应正常推送"
        );
        assert!(
            events.iter().any(|ev| ev["method"] == "thread/started"
                && ev["params"]["thread"]["id"] == "sub-sanitize-child"),
            "子智能体 thread/started 早退帧应正常推送"
        );
        assert!(
            events.iter().any(|ev| ev["method"] == "item/started"
                && ev["params"]["threadId"] == "sub-sanitize-child"),
            "子智能体 item/started 早退帧应正常推送"
        );
        crate::public_sanitize::assert_no_leaked_internal_keys(
            &events_payload,
            crate::public_sanitize::SanitizeProfile::Strict,
        );
    }

    #[test]
    fn codex_streaming_push_contract_preserves_ids_isolates_item_and_grows_monotonically() {
        let mut projection = Projection::default();
        let thread_id = "codex-stream-contract";
        let turn_id = "codex-turn-1";
        let item_id = "msg-codex-1";
        projection.ingest(json!({
            "method": "turn/started",
            "params": { "threadId": thread_id, "turn": { "id": turn_id, "status": "inProgress", "items": [] } }
        }));
        projection.ingest(json!({
            "method": "item/started",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": { "id": "step-1", "type": "commandExecution", "command": "rg -n test", "status": "inProgress" }
            }
        }));
        projection.ingest(json!({
            "method": "item/completed",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {
                    "id": "step-1",
                    "type": "commandExecution",
                    "command": "rg -n test",
                    "aggregatedOutput": "step-1-tool-output",
                    "status": "completed"
                }
            }
        }));
        projection.ingest(json!({
            "method": "item/started",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": { "id": item_id, "type": "agentMessage", "text": "", "phase": "final_answer", "status": "inProgress" }
            }
        }));
        for delta in ["第一段", "完整正文", "，结束"] {
            projection.ingest(json!({
                "method": "item/agentMessage/delta",
                "params": { "threadId": thread_id, "turnId": turn_id, "itemId": item_id, "delta": delta }
            }));
        }
        projection.ingest(json!({
            "method": "item/completed",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {
                    "id": item_id,
                    "type": "agentMessage",
                    "text": "第一段完整正文，结束",
                    "phase": "final_answer",
                    "status": "completed"
                }
            }
        }));
        projection.ingest(json!({
            "method": "turn/completed",
            "params": { "threadId": thread_id, "turn": { "id": turn_id, "status": "completed", "items": [] } }
        }));

        let events: Vec<&Value> = projection.events.iter().map(|(_, ev)| ev).collect();
        let deltas: Vec<&Value> = events
            .iter()
            .copied()
            .filter(|ev| ev["method"] == "item/agentMessage/delta")
            .collect();
        assert_eq!(deltas.len(), 3, "Codex 应推送 3 次正向增量 delta");

        // 断言 ① 与 ②：出字事件只含该条目 delta，不含其他步骤，且编号全程与 item/started、item/completed 一致。
        let started_id = events
            .iter()
            .find(|ev| {
                ev["method"] == "item/started" && ev["params"]["item"]["type"] == "agentMessage"
            })
            .expect("应推送正文 item/started")["params"]["item"]["id"]
            .as_str()
            .unwrap();
        let completed_item = &events
            .iter()
            .find(|ev| {
                ev["method"] == "item/completed" && ev["params"]["item"]["type"] == "agentMessage"
            })
            .expect("应推送正文 item/completed")["params"]["item"];
        assert_eq!(started_id, item_id);
        assert_eq!(completed_item["id"].as_str(), Some(item_id));
        let mut accumulated = String::new();
        let mut snapshots = Vec::new();
        for ev in &deltas {
            let params = &ev["params"];
            assert_eq!(params["threadId"], thread_id);
            assert_eq!(params["turnId"], turn_id);
            assert_eq!(params["itemId"].as_str(), Some(item_id));
            assert!(params.get("turns").is_none());
            assert!(params.get("items").is_none());
            assert!(
                !ev.to_string().contains("step-1"),
                "出字增量不得携带过程步骤 step-1：{ev}"
            );
            let piece = params["delta"].as_str().unwrap();
            assert!(!piece.is_empty(), "出字增量必须非空");
            accumulated.push_str(piece);
            snapshots.push(accumulated.clone());
        }

        // 断言 ③：累计正文只增不减，并与写完后的正式正文完全一致。
        assert_eq!(
            snapshots,
            vec!["第一段", "第一段完整正文", "第一段完整正文，结束"]
        );
        for pair in snapshots.windows(2) {
            assert!(pair[1].starts_with(&pair[0]) && pair[1].len() > pair[0].len());
        }
        assert_eq!(completed_item["text"], "第一段完整正文，结束");
    }
}
