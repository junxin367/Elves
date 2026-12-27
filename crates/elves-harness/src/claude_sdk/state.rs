//! SDK 对端的纯状态：把 CLI 的 stream-json 输出折算成快照字段，不做任何 I/O。
//!
//! 用户要求 Claude 实例改为基于 Claude Agent SDK 的结构化协议对接，不再解析终端画面：
//! 执行状态、审批、问答、计划确认和消息回执都只来自 CLI 的结构化帧，这里不读取画面文字。
//! 帧的形状以 `@anthropic-ai/claude-agent-sdk` 的类型定义为准（`system/session_state_changed`、
//! `command_lifecycle`、`can_use_tool` 等），并已用 Claude Code 2.1.330 实测核对。

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};

use super::background::BackgroundTasks;

/// 会话执行状态；与旧共享对端快照里的 `native_status.tempo` 取值相同，上层队列与视图不需改动。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Tempo {
    Idle,
    Active,
    Blocked,
}

impl Tempo {
    fn as_str(self) -> &'static str {
        match self {
            Tempo::Idle => "idle",
            Tempo::Active => "active",
            Tempo::Blocked => "blocked",
        }
    }
}

/// 网页消息写入 CLI 后的回执阶段，对应 `command_lifecycle` 的 queued → started → completed。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(super) enum Phase {
    Written,
    Queued,
    Started,
    Completed,
}

/// 已写入 CLI 的网页消息只需要回执阶段；消息正文、网页身份与“待确认”展示由读取器按原生记录维护。
#[derive(Clone, Debug)]
pub(super) struct Sent {
    pub phase: Phase,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum RequestKind {
    Tool,
    Question,
    Plan,
}

#[derive(Clone, Debug)]
pub(super) struct Request {
    pub kind: RequestKind,
    pub input: Value,
    pub tool_use_id: String,
    /// 给上层 `permission_request` 的原始请求（工具审批、问答，或计划确认的 native_dialog）。
    pub raw: Value,
    /// 计划确认的选项（序号 → 批准后要切换到的权限模式）。
    pub plan_modes: BTreeMap<u64, Option<String>>,
}

/// 状态折算后需要对端额外处理的事项；纯状态机本身不执行它们。
#[derive(Default, Debug, PartialEq)]
pub(super) struct Observed {
    /// 快照需要重新拼装发出。
    pub dirty: bool,
    /// 终态错误等关键帧须立即冲出快照，不能因合并窗口被随后的 CLI 退出竞态吞掉。
    pub urgent: bool,
    /// 需要告知 Python 读取器的实时信号（压缩进行中、命令失败等）。
    pub signals: Vec<Signal>,
    /// 正文预览有新内容。
    pub preview: bool,
    /// 点停止后 CLI 回传的错误 `result` 诊断载荷（只写诊断日志，不生成界面失败错误）。
    pub interrupt_diagnostic: Option<Value>,
}

/// 阶段 0.6 返工（T7）：记录一次 `interrupt` 请求关联的正在执行用户消息，便于未送达时回滚。
#[derive(Default, Debug)]
pub(super) struct InterruptMark {
    users: Vec<String>,
    unknown_user: bool,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(super) enum Signal {
    /// `system/status: compacting` 开始或结束。
    Compacting(bool),
    /// 压缩命令被 CLI 明确报告失败（`compact_result: failed`）。
    CompactFailed(String),
}

#[derive(Default, Clone, Debug)]
pub(super) struct Actual {
    pub model: String,
    pub permission_mode: String,
    pub effort: String,
}

pub(super) struct PeerState {
    /// 当前 CLI 声明支持的权限模式（来自实例检测），用于生成计划确认的批准选项。
    modes: Vec<String>,
    alive: bool,
    pub version: String,
    pub capabilities: BTreeSet<String>,
    session_state_seen: bool,
    tempo: Tempo,
    compacting: bool,
    since_ms: u64,
    pub actual: Actual,
    sent: BTreeMap<String, Sent>,
    requests: BTreeMap<String, Request>,
    tasks: BackgroundTasks,
    native_task_work: BTreeSet<String>,
    turn_users: Vec<String>,
    /// 保留最近一轮的用户消息 UUID，避免 `session_state_changed: idle` 早于 `result(is_error: true)` 到达时丢失归属。
    last_turn_users: Vec<String>,
    /// 最近一次已写入 CLI 的命令/客户端消息 UUID，用于尚未经过 `status: requesting` 即报错时的兜底归属。
    last_sent_user: Option<String>,
    /// 当前流式消息的各正文内容块（块序号 → 累计文字）；与正式条目 `<message_id>-<index>` 一一对应。
    streaming: BTreeMap<u64, String>,
    message_id: String,
    preview_user: String,
    // 每次主请求的 CLI 原生首字耗时（ttft_ms）独立于对话状态和后台任务；只经合成快照交给统计，不渲染正文。
    first_tokens: Option<Value>,
    /// 当前活跃轮次的瞬态 API 重试状态（来自 `system/api_retry`）；收到正文、结果或空闲时清空。
    api_retry: Option<Value>,
    /// 当前活跃轮次是否已在重试后恢复流式正文输出，防止 JSONL 旧 `api_retry` 在收到首个 token 后闪回前台。
    streaming_recovered: bool,
    /// 当前或刚结束轮次的 SDK 终态错误兜底（来自 `result.is_error == true`），供 JSONL 尚未落盘时同步标记失败。
    sdk_turn_error: Option<Value>,
    /// 阶段 0.6 返工（T7）：发出 `interrupt` 时正在执行的用户消息 UUID 集合；属于这几条的错误 `result` 按中断处理。
    interrupted_users: BTreeSet<String>,
    /// 重启接回宿主时尚未收到 `requesting` 用户 UUID，但已发出 `interrupt` 的兜底标记。
    interrupt_pending_unknown_user: bool,
    /// 主动中断轮次收到错误 `result` 后的中断终态标记（不含错误对象，仅用于投影为 `interrupted` 并记结束时间）。
    sdk_turn_interrupted: Option<Value>,
}

impl PeerState {
    pub(super) fn new(modes: Vec<String>) -> Self {
        Self {
            modes,
            alive: false,
            version: String::new(),
            capabilities: BTreeSet::new(),
            session_state_seen: false,
            tempo: Tempo::Idle,
            compacting: false,
            since_ms: 0,
            actual: Actual::default(),
            sent: BTreeMap::new(),
            requests: BTreeMap::new(),
            tasks: BackgroundTasks::default(),
            native_task_work: BTreeSet::new(),
            turn_users: Vec::new(),
            last_turn_users: Vec::new(),
            last_sent_user: None,
            streaming: BTreeMap::new(),
            message_id: String::new(),
            preview_user: String::new(),
            first_tokens: None,
            api_retry: None,
            streaming_recovered: false,
            sdk_turn_error: None,
            interrupted_users: BTreeSet::new(),
            interrupt_pending_unknown_user: false,
            sdk_turn_interrupted: None,
        }
    }

    pub(super) fn alive(&self) -> bool {
        self.alive
    }
    pub(super) fn owns_shell_task(&self, id: &str, run: &str) -> bool {
        self.alive && self.tasks.can_control(id, run)
    }
    pub(super) fn recognizes_finished_shell(&self, id: &str, run: &str) -> bool {
        self.alive && self.tasks.finished_shell(id, run)
    }
    pub(super) fn save_shell_output(&mut self, id: &str, run: &str, reply: &Value) -> bool {
        self.tasks.save_output(id, run, reply)
    }
    pub(super) fn mark_task_stop(&mut self, id: &str, run: &str, value: bool) -> bool {
        self.alive && self.task_stop_supported() && self.tasks.stop_marker(id, run, value)
    }
    pub(super) fn task_stop_supported(&self) -> bool {
        crate::background_tasks::supported_since(&self.version, "2.1.330")
    }

    #[cfg(test)]
    pub(super) fn has_requests(&self) -> bool {
        !self.requests.is_empty()
    }

    pub(super) fn compacting(&self) -> bool {
        self.compacting
    }

    /// OPT-003：判断当前实时状态是否禁止运行中引导（压缩中或存在待处理审批/问答/计划阻塞态）。
    pub(super) fn steer_restricted(&self) -> bool {
        self.compacting || self.tempo == Tempo::Blocked || !self.requests.is_empty()
    }

    pub(super) fn busy(&self) -> bool {
        self.tempo != Tempo::Idle || self.compacting || !self.requests.is_empty()
    }

    pub(super) fn has_background_tasks(&self) -> bool {
        // 本次只调整展示；前台任务不进入菜单，但原有原生任务保活保护不能随之取消。
        !self.native_task_work.is_empty() || self.tasks.has_tasks()
    }

    pub(super) fn set_alive(&mut self, alive: bool, now: u64) {
        if self.alive == alive {
            return;
        }
        self.alive = alive;
        if !alive {
            self.version.clear();
            // 进程已退出：它持有的审批、后台任务和正在执行的轮次都随之结束。
            self.tempo = Tempo::Idle;
            self.compacting = false;
            self.requests.clear();
            self.tasks.clear();
            self.native_task_work.clear();
            if !self.turn_users.is_empty() {
                self.last_turn_users = std::mem::take(&mut self.turn_users);
            }
            self.streaming.clear();
            self.message_id.clear();
            self.preview_user.clear();
            self.api_retry = None;
            self.streaming_recovered = false;
            // 不在此清空 sdk_turn_error：CLI 报错后若立即退出，上层队列与视图仍须看到最后一轮错误并暂停续发。
            self.session_state_seen = false;
        }
        self.since_ms = now;
    }

    // ---------------------------------------------------------------- 消息回执

    pub(super) fn record_sent(&mut self, uuid: &str) {
        self.sent.insert(
            uuid.to_owned(),
            Sent {
                phase: Phase::Written,
            },
        );
        self.last_sent_user = Some(uuid.to_owned());
        self.sdk_turn_error = None;
        self.sdk_turn_interrupted = None;
        self.interrupted_users.remove(uuid);
        self.interrupt_pending_unknown_user = false;
        self.streaming_recovered = false;
    }

    /// 阶段 0.6 返工（T7）：发出 `interrupt` 时记下当前正在执行的用户消息 UUID。
    /// 属于这几条的错误 `result` 不生成 `sdk_turn_error`，该轮标 `interrupted`，诊断文字只写日志。
    pub(super) fn mark_interrupt_requested(
        &mut self,
        fallback_user: Option<&str>,
    ) -> InterruptMark {
        let mut mark = InterruptMark::default();
        let mut candidates: Vec<String> = if !self.turn_users.is_empty() {
            self.turn_users.clone()
        } else if !self.last_turn_users.is_empty() {
            self.last_turn_users.clone()
        } else if let Some(sent) = self.last_sent_user.clone() {
            vec![sent]
        } else {
            Vec::new()
        };
        candidates.extend(
            self.sent
                .iter()
                .filter(|(_, s)| s.phase == Phase::Started)
                .map(|(u, _)| u.clone()),
        );
        let runtime_users_empty = self.turn_users.is_empty()
            && self.last_turn_users.is_empty()
            && self.last_sent_user.is_none();
        for uuid in candidates {
            if !uuid.is_empty() && self.interrupted_users.insert(uuid.clone()) {
                mark.users.push(uuid);
            }
        }
        if self.interrupted_users.is_empty()
            && let Some(fallback) = fallback_user.filter(|u| !u.is_empty())
            && self.interrupted_users.insert(fallback.to_owned())
        {
            mark.users.push(fallback.to_owned());
        }
        // R1：重启/冷连接接回仍在执行的宿主时，新建 PeerState 未见过本轮 requesting（运行期用户集为空），
        // 即使补入了读取器 fallback_user，后续错误 result 的 users 仍可能为空；因此同步置位 unknown_user 标记供单次消费。
        if (runtime_users_empty || self.interrupted_users.is_empty())
            && !self.interrupt_pending_unknown_user
        {
            self.interrupt_pending_unknown_user = true;
            mark.unknown_user = true;
        }
        mark
    }

    pub(super) fn unmark_interrupt_requested(&mut self, mark: &InterruptMark) {
        for u in &mark.users {
            self.interrupted_users.remove(u);
        }
        if mark.unknown_user {
            self.interrupt_pending_unknown_user = false;
        }
    }

    pub(super) fn forget_sent(&mut self, uuid: &str) {
        self.sent.remove(uuid);
    }

    pub(super) fn mark_cancelled(&mut self, uuid: &str) {
        if let Some(sent) = self.sent.get_mut(uuid) {
            sent.phase = Phase::Completed;
        }
    }

    pub(super) fn sent_phase(&self, uuid: &str) -> Option<Phase> {
        self.sent.get(uuid).map(|sent| sent.phase)
    }

    // ---------------------------------------------------------------- CLI 帧

    pub(super) fn observe_cli(&mut self, frame: &Value, now: u64) -> Observed {
        let mut seen = Observed::default();
        match frame["type"].as_str() {
            Some("host_first_tokens") => {
                if self.first_tokens.as_ref() != Some(frame) {
                    self.first_tokens = Some(frame.clone());
                    seen.dirty = true;
                }
            }
            Some("system") => self.observe_system(frame, now, &mut seen),
            Some("command_lifecycle") => self.observe_lifecycle(frame, now, &mut seen),
            Some("control_request") => self.observe_request(frame, now, &mut seen),
            Some("control_cancel_request") => {
                if let Some(id) = frame["request_id"].as_str()
                    && self.requests.remove(id).is_some()
                {
                    self.settle_after_request(&mut seen);
                }
            }
            Some("stream_event") | Some("assistant") => {
                if self.api_retry.take().is_some()
                    || self.sdk_turn_error.take().is_some()
                    || self.sdk_turn_interrupted.take().is_some()
                {
                    seen.dirty = true;
                }
                if !self.streaming_recovered {
                    self.streaming_recovered = true;
                    seen.dirty = true;
                }
                if frame["type"].as_str() == Some("stream_event") {
                    self.observe_stream(frame, &mut seen);
                }
                // Claude CLI 每写完一个内容块就会发一次同 message.id 的 assistant 帧；
                // 不在此清空 streaming，避免多块消息或 120ms 合并窗口内的尾段丢失，由新消息、result 或空闲收敛清理。
            }
            Some("result") => {
                self.streaming.clear();
                self.message_id.clear();
                self.api_retry = None;
                self.streaming_recovered = false;
                if frame["is_error"] == true {
                    let message = frame["result"]
                        .as_str()
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                        .map(str::to_owned)
                        .or_else(|| {
                            frame["errors"].as_array().and_then(|errors| {
                                let joined = errors
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::trim)
                                    .filter(|text| !text.is_empty())
                                    .collect::<Vec<_>>()
                                    .join("\n");
                                (!joined.is_empty()).then_some(joined)
                            })
                        })
                        .unwrap_or_else(|| "Claude 请求执行失败".to_owned());
                    let users: Vec<String> = if !self.turn_users.is_empty() {
                        self.turn_users.clone()
                    } else if !self.last_turn_users.is_empty() {
                        self.last_turn_users.clone()
                    } else if let Some(sent) = &self.last_sent_user {
                        vec![sent.clone()]
                    } else {
                        Vec::new()
                    };
                    let was_interrupted = if !users.is_empty() {
                        let matched = users.iter().any(|u| self.interrupted_users.contains(u));
                        if matched {
                            self.interrupt_pending_unknown_user = false;
                        }
                        matched
                    } else {
                        std::mem::take(&mut self.interrupt_pending_unknown_user)
                    };
                    if was_interrupted {
                        self.sdk_turn_error = None;
                        self.sdk_turn_interrupted = Some(json!({
                            "userUuids": users,
                            "atMs": now,
                        }));
                        seen.interrupt_diagnostic = Some(json!({
                            "subtype": frame["subtype"],
                            "message": message,
                            "userUuids": users,
                        }));
                        seen.urgent = true;
                    } else {
                        self.sdk_turn_interrupted = None;
                        self.sdk_turn_error = Some(json!({
                            "message": message,
                            "subtype": frame["subtype"],
                            "userUuids": users,
                            "atMs": now,
                        }));
                        seen.urgent = true;
                    }
                } else {
                    self.sdk_turn_error = None;
                    self.sdk_turn_interrupted = None;
                    self.interrupt_pending_unknown_user = false;
                }
                if !self.session_state_seen && !self.has_active_lifecycle() {
                    self.set_tempo(Tempo::Idle, now, &mut seen);
                }
                seen.dirty = true;
            }
            _ => {}
        }
        seen
    }

    fn observe_system(&mut self, frame: &Value, now: u64, seen: &mut Observed) {
        match frame["subtype"].as_str() {
            Some("init") => {
                if let Some(version) = frame["claude_code_version"].as_str() {
                    self.version = version.to_owned();
                }
                self.capabilities = frame["capabilities"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                if let Some(model) = frame["model"].as_str() {
                    self.actual.model = model.to_owned();
                }
                if let Some(mode) = frame["permissionMode"].as_str() {
                    self.actual.permission_mode = mode.to_owned();
                }
                seen.dirty = true;
            }
            Some("session_state_changed") => {
                self.session_state_seen = true;
                let tempo = match frame["state"].as_str() {
                    Some("running") => Tempo::Active,
                    Some("requires_action") => Tempo::Blocked,
                    _ => Tempo::Idle,
                };
                if tempo == Tempo::Active {
                    self.sdk_turn_error = None;
                    self.sdk_turn_interrupted = None;
                    self.streaming_recovered = false;
                } else if tempo == Tempo::Idle {
                    if !self.turn_users.is_empty() {
                        self.last_turn_users = std::mem::take(&mut self.turn_users);
                    }
                    self.streaming.clear();
                    self.message_id.clear();
                    self.api_retry = None;
                    self.streaming_recovered = false;
                }
                self.set_tempo(tempo, now, seen);
            }
            Some("api_retry") => {
                // Claude CLI 在 429/529/5xx 瞬态重试时发出 system/api_retry，透传给上层投影为原位“正在重新连接 X/Y”。
                self.streaming_recovered = false;
                let users: Vec<String> = if !self.turn_users.is_empty() {
                    self.turn_users.clone()
                } else if !self.last_turn_users.is_empty() {
                    self.last_turn_users.clone()
                } else if let Some(sent) = &self.last_sent_user {
                    vec![sent.clone()]
                } else {
                    Vec::new()
                };
                let max_retries = if frame["max_retries"].is_null() {
                    frame["maxRetries"].clone()
                } else {
                    frame["max_retries"].clone()
                };
                let retry_delay_ms = if frame["retry_delay_ms"].is_null() {
                    frame["retryDelayMs"].clone()
                } else {
                    frame["retry_delay_ms"].clone()
                };
                let error_status = if frame["error_status"].is_null() {
                    frame["errorStatus"].clone()
                } else {
                    frame["error_status"].clone()
                };
                self.api_retry = Some(json!({
                    "attempt": frame["attempt"],
                    "max_retries": max_retries,
                    "retry_delay_ms": retry_delay_ms,
                    "error_status": error_status,
                    "error": frame["error"],
                    "userUuids": users,
                    "atMs": now,
                }));
                seen.dirty = true;
            }
            Some("status") => {
                if let Some(mode) = frame["permissionMode"].as_str() {
                    self.actual.permission_mode = mode.to_owned();
                    seen.dirty = true;
                }
                let compacting = frame["status"] == "compacting";
                if compacting != self.compacting {
                    self.compacting = compacting;
                    seen.signals.push(Signal::Compacting(compacting));
                    seen.dirty = true;
                }
                if frame["compact_result"] == "failed" {
                    let message = frame["compact_error"].as_str().unwrap_or("原生压缩未完成");
                    seen.signals.push(Signal::CompactFailed(message.to_owned()));
                    seen.dirty = true;
                }
                if frame["status"] == "requesting"
                    && let Some(users) = frame["user_message_uuids"].as_array()
                {
                    self.turn_users = users
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect();
                    if !self.turn_users.is_empty() {
                        self.last_turn_users = self.turn_users.clone();
                    }
                    // 复核 R2 修复：多 UUID（含执行中被吸收的引导）时默认锚定最后一条用户消息；
                    // 若该消息在 JSONL 中以 queued_command 附件生成新 uuid，再由 preview_frame_with_users 按 source_uuid 解析。
                    self.preview_user = self.turn_users.last().cloned().unwrap_or_default();
                    self.message_id.clear();
                    self.streaming.clear();
                    self.api_retry = None;
                    self.streaming_recovered = false;
                    self.sdk_turn_error = None;
                    self.sdk_turn_interrupted = None;
                    self.interrupt_pending_unknown_user = false;
                    // 新一轮用户消息进入请求时，清理上一轮残留的中断标记，防止污染未点停止的新轮次。
                    self.interrupted_users
                        .retain(|u| self.turn_users.iter().any(|cur| cur == u));
                    if !self.session_state_seen {
                        self.set_tempo(Tempo::Active, now, seen);
                    }
                }
            }
            Some("compact_boundary") => {
                // 压缩完成以 JSONL 里的 compact_boundary 记录为证据，由读取器按原有规则投影；这里只结束进行中状态。
                if self.compacting {
                    self.compacting = false;
                    seen.signals.push(Signal::Compacting(false));
                }
                seen.dirty = true;
            }
            Some(
                "background_tasks_changed" | "task_started" | "task_progress" | "task_notification",
            ) => {
                let work_changed = match frame["subtype"].as_str() {
                    Some("background_tasks_changed") => {
                        let next = frame["tasks"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|task| task["ambient"] != true)
                            .filter_map(|task| task["task_id"].as_str().map(str::to_owned))
                            .collect();
                        let changed = self.native_task_work != next;
                        self.native_task_work = next;
                        changed
                    }
                    Some("task_started") => frame["task_id"]
                        .as_str()
                        .is_some_and(|id| self.native_task_work.insert(id.to_owned())),
                    Some("task_notification") => frame["task_id"]
                        .as_str()
                        .is_some_and(|id| self.native_task_work.remove(id)),
                    _ => false,
                };
                seen.dirty |= self.tasks.observe(frame, now) || work_changed;
            }
            _ => {}
        }
    }

    fn observe_lifecycle(&mut self, frame: &Value, now: u64, seen: &mut Observed) {
        let Some(uuid) = frame["command_uuid"].as_str() else {
            return;
        };
        let phase = match frame["state"].as_str() {
            Some("queued") => Phase::Queued,
            Some("started") => Phase::Started,
            // queued、started 之外的状态都是终态：被打断的命令以 cancelled 结束（CLI 2.1.329 实测），
            // 只认 completed 会让它永远停在“进行中”。
            Some(_) => Phase::Completed,
            None => return,
        };
        if let Some(sent) = self.sent.get_mut(uuid)
            && phase > sent.phase
        {
            sent.phase = phase;
            seen.dirty = true;
        }
        if !self.session_state_seen {
            // 旧版 CLI 不发 session_state_changed 时，用消息开始与全部结束推断执行状态。
            if phase == Phase::Started {
                self.set_tempo(Tempo::Active, now, seen);
            } else if phase == Phase::Completed && !self.has_active_lifecycle() {
                self.set_tempo(Tempo::Idle, now, seen);
            }
        }
    }

    fn has_active_lifecycle(&self) -> bool {
        self.sent
            .values()
            .any(|sent| matches!(sent.phase, Phase::Queued | Phase::Started))
    }

    fn observe_request(&mut self, frame: &Value, now: u64, seen: &mut Observed) {
        let (Some(id), request) = (frame["request_id"].as_str(), &frame["request"]) else {
            return;
        };
        if request["subtype"] != "can_use_tool" {
            return;
        }
        let tool = request["tool_name"].as_str().unwrap_or("").to_owned();
        let input = request["input"].clone();
        let tool_use_id = request["tool_use_id"].as_str().unwrap_or("").to_owned();
        let (kind, raw, plan_modes) = match tool.as_str() {
            "AskUserQuestion" => (
                RequestKind::Question,
                json!({"subtype":"can_use_tool","tool_name":tool,"input":input,"tool_use_id":tool_use_id}),
                BTreeMap::new(),
            ),
            "ExitPlanMode" => {
                let (dialog, modes) = self.plan_dialog(id, &input, now);
                (
                    RequestKind::Plan,
                    json!({"subtype":"native_dialog","dialog":dialog}),
                    modes,
                )
            }
            _ => {
                let reason = ["decision_reason", "title"]
                    .iter()
                    .find_map(|key| {
                        request[*key]
                            .as_str()
                            .filter(|text| !text.trim().is_empty())
                    })
                    .map_or(Value::Null, |text| json!(text));
                // OPT-020：完整保留 Claude `can_use_tool` 原生权限建议、描述、默认拒绝与禁止持久放行标记，
                // 供投影层构建统一选项白名单并在用户选择后原样回传给 Claude CLI。
                let mut raw = json!({
                    "subtype": "can_use_tool",
                    "tool_name": tool,
                    "input": input,
                    "tool_use_id": tool_use_id,
                    "decision_reason": reason,
                    "display_name": request["display_name"],
                    "blocked_path": request["blocked_path"],
                });
                if let Some(desc) = request["description"]
                    .as_str()
                    .filter(|text| !text.trim().is_empty())
                {
                    raw["description"] = json!(desc);
                }
                if let Some(reason_type) = request["decision_reason_type"]
                    .as_str()
                    .filter(|text| !text.trim().is_empty())
                {
                    raw["decision_reason_type"] = json!(reason_type);
                }
                if request["permission_suggestions"].is_array() {
                    raw["permission_suggestions"] = request["permission_suggestions"].clone();
                }
                if request["defaultToNo"] == true || request["default_to_no"] == true {
                    raw["defaultToNo"] = json!(true);
                }
                if request["suppressAlwaysAllowRule"] == true
                    || request["suppress_always_allow_rule"] == true
                {
                    raw["suppressAlwaysAllowRule"] = json!(true);
                }
                (RequestKind::Tool, raw, BTreeMap::new())
            }
        };
        self.requests.insert(
            id.to_owned(),
            Request {
                kind,
                input,
                tool_use_id,
                raw,
                plan_modes,
            },
        );
        if !self.session_state_seen {
            self.set_tempo(Tempo::Blocked, now, seen);
        }
        seen.dirty = true;
    }

    fn settle_after_request(&mut self, seen: &mut Observed) {
        seen.dirty = true;
        if !self.session_state_seen && self.requests.is_empty() && self.tempo == Tempo::Blocked {
            self.tempo = Tempo::Active;
        }
    }

    fn observe_stream(&mut self, frame: &Value, seen: &mut Observed) {
        let event = &frame["event"];
        match event["type"].as_str() {
            Some("message_start") => {
                self.message_id = event["message"]["id"].as_str().unwrap_or("").to_owned();
                self.streaming.clear();
            }
            Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
                let index = event["index"].as_u64().unwrap_or(0);
                if let Some(text) = event["delta"]["text"].as_str()
                    && !text.is_empty()
                {
                    let entry = self.streaming.entry(index).or_default();
                    entry.push_str(text);
                    seen.preview = !self.message_id.is_empty()
                        && !self.preview_user.is_empty()
                        && !entry.trim().is_empty();
                }
            }
            _ => {}
        }
    }

    fn set_tempo(&mut self, tempo: Tempo, now: u64, seen: &mut Observed) {
        if self.tempo != tempo {
            self.tempo = tempo;
            self.since_ms = now;
            seen.dirty = true;
        }
    }

    // ---------------------------------------------------------------- 审批与问答

    fn plan_dialog(
        &self,
        id: &str,
        input: &Value,
        now: u64,
    ) -> (Value, BTreeMap<u64, Option<String>>) {
        // 批准项与原版计划确认框一致：先自动模式，再自动接受编辑，再逐项确认；只列出 CLI 实际支持的模式。
        let supports = |mode: &str| self.modes.iter().any(|value| value == mode);
        let mut approvals: Vec<(&str, &str)> = Vec::new();
        if supports("auto") {
            approvals.push(("Yes, and use auto mode", "auto"));
        }
        if supports("acceptEdits") {
            approvals.push(("Yes, auto-accept edits", "acceptEdits"));
        }
        if supports("default") || supports("manual") || approvals.is_empty() {
            approvals.push(("Yes, manually approve edits", "default"));
        }
        let mut options = Vec::new();
        let mut modes = BTreeMap::new();
        for (position, (label, mode)) in approvals.into_iter().enumerate() {
            let index = position as u64 + 1;
            options.push(json!({"index":index,"label":label,"action":"approve"}));
            modes.insert(index, Some(mode.to_owned()));
        }
        let index = options.len() as u64 + 1;
        options
            .push(json!({"index":index,"label":"Tell Claude what to change","action":"feedback"}));
        let plan = input["plan"].as_str().unwrap_or("").trim();
        (
            json!({"kind":"plan","id":id,"target":"","description":plan,
                "planPath":input["planFilePath"],"options":options,
                "statusAtMs":now,"remoteSupported":true,"state":"waiting"}),
            modes,
        )
    }

    /// 把上层对某个请求的回答折算成 CLI 能接受的 `can_use_tool` 回复。
    pub(super) fn answer(&self, request_id: &str, answer: &Value) -> Result<Value, AnswerError> {
        let request = self
            .requests
            .get(request_id)
            .ok_or(AnswerError::Gone)?
            .clone();
        let behavior = answer["behavior"].as_str().unwrap_or("");
        if !matches!(behavior, "allow" | "deny") {
            return Err(AnswerError::Invalid("请选择允许或拒绝"));
        }
        let mut response = match request.kind {
            RequestKind::Question | RequestKind::Tool => {
                if behavior == "allow" {
                    let input = answer.get("updatedInput").filter(|value| value.is_object());
                    let mut value = json!({"behavior":"allow","updatedInput":input.cloned().unwrap_or_else(|| request.input.clone())});
                    if matches!(request.kind, RequestKind::Tool)
                        && let Some(updated_permissions) = answer
                            .get("updatedPermissions")
                            .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
                    {
                        value["updatedPermissions"] = updated_permissions.clone();
                    }
                    value
                } else {
                    json!({"behavior":"deny",
                        "message":answer["message"].as_str().unwrap_or("用户拒绝本次操作"),
                        "interrupt":answer["interrupt"] == true})
                }
            }
            RequestKind::Plan => {
                if behavior == "allow" {
                    let index = answer["option"]
                        .as_u64()
                        .or_else(|| request.plan_modes.keys().next().copied());
                    let mode = index
                        .and_then(|index| request.plan_modes.get(&index))
                        .ok_or(AnswerError::Invalid("计划确认选项无效"))?;
                    let mut value = json!({"behavior":"allow","updatedInput":request.input});
                    if let Some(mode) = mode {
                        // 批准计划并同时决定后续权限模式；只在本会话内生效，不写入用户设置。
                        value["updatedPermissions"] =
                            json!([{"type":"setMode","mode":mode,"destination":"session"}]);
                    }
                    value
                } else {
                    let feedback = answer["feedback"].as_str().unwrap_or("").trim();
                    let message = if feedback.is_empty() {
                        "The user did not approve this plan yet. Stay in plan mode and wait for their feedback.".to_owned()
                    } else {
                        format!(
                            "The user did not approve this plan and asks for these changes. Revise the plan accordingly:\n{feedback}"
                        )
                    };
                    json!({"behavior":"deny","message":message})
                }
            }
        };
        if !request.tool_use_id.is_empty() {
            response["toolUseID"] = json!(request.tool_use_id);
        }
        Ok(response)
    }

    pub(super) fn answered(&mut self, request_id: &str, now: u64) -> Observed {
        let mut seen = Observed::default();
        if self.requests.remove(request_id).is_some() {
            self.settle_after_request(&mut seen);
            if !self.session_state_seen {
                self.set_tempo(Tempo::Active, now, &mut seen);
            }
        }
        seen
    }

    // ---------------------------------------------------------------- 快照字段

    pub(super) fn status(&self) -> Value {
        let waiting = !self.requests.is_empty();
        let questions = self
            .requests
            .values()
            .any(|request| request.kind == RequestKind::Question);
        let (tempo, state) = if waiting {
            ("blocked", "blocked")
        } else if self.compacting {
            ("active", "compacting")
        } else {
            (
                self.tempo.as_str(),
                match self.tempo {
                    Tempo::Idle => "idle",
                    Tempo::Active => "working",
                    Tempo::Blocked => "blocked",
                },
            )
        };
        let mut status = json!({"tempo":tempo,"state":state,"detail":null,"outcome":null,
            "endedAtMs":null,"sessionAlive":self.alive,
            "needs":if waiting {json!(if questions {"input needed"} else {"permission prompt"})} else {Value::Null}});
        if self.alive {
            status["sessionStatus"] = json!(if waiting {
                "waiting"
            } else if tempo == "active" {
                "busy"
            } else {
                "idle"
            });
            status["sessionStatusAtMs"] = json!(self.since_ms);
        }
        // 用户要求后台任务进入会话菜单；明细只来自当前在线 CLI，不缓存成历史运行状态。
        status["backgroundTaskItems"] = if self.alive {
            self.tasks.items()
        } else {
            json!([])
        };
        status["taskStopSupported"] = json!(self.alive && self.task_stop_supported());
        if self.alive && self.tasks.has_tasks() {
            status["background"] = json!(self.tasks.summary());
        }
        status
    }

    pub(super) fn requests_value(&self) -> Value {
        let mut map = serde_json::Map::new();
        for (id, request) in &self.requests {
            map.insert(id.clone(), request.raw.clone());
        }
        Value::Object(map)
    }

    /// 以读取器的 JSONL 快照为底，叠加对端从结构化帧得到的实时字段。
    ///
    /// 消息的网页身份（`clients`）与“待确认”列表（`pending`）由读取器按原生记录维护，这里原样保留；
    /// `changes` 是对端自己登记的设置变更（目前只有需要重启才生效的完全访问权限）。
    pub(super) fn compose(&self, reader: &Value, changes: &Value) -> Value {
        let mut frame = reader.clone();
        if let Some(receipt) = &self.first_tokens {
            frame["first_tokens"] = receipt.clone();
        }
        if let Some(retry) = &self.api_retry {
            frame["sdk_api_retry"] = retry.clone();
        }
        if self.streaming_recovered {
            frame["sdk_api_retry_cleared"] = json!(true);
        }
        if let Some(turn_error) = &self.sdk_turn_error {
            frame["sdk_turn_error"] = turn_error.clone();
        }
        if let Some(turn_interrupted) = &self.sdk_turn_interrupted {
            frame["sdk_turn_interrupted"] = turn_interrupted.clone();
        }
        frame["job_id"] = json!("");
        frame["native_status"] = self.status();
        if !self.tasks.receipts().is_empty() {
            frame["background_task_results"] = json!(self.tasks.receipts());
        }
        frame["requests"] = self.requests_value();
        if frame["native_control"].is_object() {
            // 权限模式、模型与等级以 CLI 刚报告的实际值为准；JSONL 要等下一条用户记录才带这些字段。
            let settings = &mut frame["native_control"]["settings"];
            if !settings.is_object() {
                *settings = json!({});
            }
            if !self.actual.permission_mode.is_empty() {
                settings["permissionMode"] = json!(self.actual.permission_mode);
            }
            if !self.actual.model.is_empty() {
                settings["model"] = json!(self.actual.model);
            }
            if !self.actual.effort.is_empty() {
                settings["effort"] = json!(self.actual.effort);
            }
            settings["changes"] = if changes.is_object() {
                changes.clone()
            } else {
                json!({})
            };
            frame["native_control"]["dialog"] = Value::Null;
            frame["native_control"]["versionRecovery"] = Value::Null;
        }
        frame
    }

    fn resolve_preview_user<'a>(&'a self, reader_users: &'a [(String, Option<String>)]) -> &'a str {
        if !self.turn_users.is_empty()
            && !reader_users.is_empty()
            && let Some((row_uuid, _)) =
                reader_users.iter().rev().find(|(row_uuid, source_uuid)| {
                    self.turn_users.iter().any(|candidate| {
                        candidate == row_uuid || source_uuid.as_deref() == Some(candidate.as_str())
                    })
                })
        {
            return row_uuid.as_str();
        }
        self.preview_user.as_str()
    }

    /// 正文预览：绑定当前轮次的用户消息（含被吸收 `queued_command` 引导的附件行 UUID 映射）与正式条目编号
    /// （`<message_id>-<index>`），一条消息有几段文字就是几个独立条目，不再拼成一段。
    pub(super) fn preview_frame_with_users(
        &self,
        reader_users: &[(String, Option<String>)],
    ) -> Option<Value> {
        let native_user_id = self.resolve_preview_user(reader_users);
        if self.message_id.is_empty() || native_user_id.is_empty() {
            return None;
        }
        let items: Vec<Value> = self
            .streaming
            .iter()
            .filter(|(_, text)| !text.trim().is_empty())
            .map(|(index, text)| {
                json!({
                    "id": format!("{}-{index}", self.message_id),
                    "index": index,
                    "text": text,
                })
            })
            .collect();
        if items.is_empty() {
            return None;
        }
        Some(json!({
            "type": "shared_preview",
            "native_user_id": native_user_id,
            "message_id": self.message_id,
            "items": items,
        }))
    }

    #[cfg(test)]
    pub(super) fn preview_frame(&self) -> Option<Value> {
        self.preview_frame_with_users(&[])
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum AnswerError {
    /// 请求已被 CLI 取消或已回答。
    Gone,
    Invalid(&'static str),
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> PeerState {
        PeerState::new(
            ["default", "acceptEdits", "plan", "auto"]
                .map(str::to_owned)
                .to_vec(),
        )
    }

    fn lifecycle(uuid: &str, name: &str) -> Value {
        json!({"type":"command_lifecycle","command_uuid":uuid,"state":name})
    }

    fn session_state(state: &str) -> Value {
        json!({"type":"system","subtype":"session_state_changed","state":state})
    }

    #[test]
    fn first_token_receipts_are_replayed_as_metrics_without_changing_execution() {
        let mut state = state();
        let receipt = json!({"type":"host_first_tokens","session_id":"native",
            "messages":[{"message_id":"model-response","first_token_ms":405}]});
        let before = state.status();
        assert!(state.observe_cli(&receipt, 1000).dirty);
        assert!(!state.observe_cli(&receipt, 90000).dirty);
        assert_eq!(state.status(), before);
        let snapshot = state.compose(&json!({"messages":[],"native_id":"native"}), &json!({}));
        assert_eq!(snapshot["first_tokens"], receipt);
        assert_eq!(snapshot["messages"], json!([]));
    }

    #[test]
    fn session_state_frames_drive_the_tempo_and_waiting_status() {
        let mut state = state();
        state.set_alive(true, 1);
        assert_eq!(state.status()["tempo"], "idle");
        assert_eq!(state.status()["sessionStatus"], "idle");

        assert!(state.observe_cli(&session_state("running"), 2).dirty);
        assert_eq!(state.status()["tempo"], "active");
        assert_eq!(state.status()["sessionStatus"], "busy");

        let request = json!({"type":"control_request","request_id":"r1","request":{
            "subtype":"can_use_tool","tool_name":"Bash","input":{"command":"touch a"},
            "tool_use_id":"toolu_1","description":"create a file"}});
        state.observe_cli(&request, 3);
        state.observe_cli(&session_state("requires_action"), 3);
        let status = state.status();
        assert_eq!(status["tempo"], "blocked");
        assert_eq!(status["sessionStatus"], "waiting");
        assert_eq!(status["needs"], "permission prompt");
        let raw = &state.requests_value()["r1"];
        assert_eq!(raw["subtype"], "can_use_tool");
        assert_eq!(raw["decision_reason"], "create a file");

        assert!(state.answered("r1", 4).dirty);
        state.observe_cli(&session_state("running"), 4);
        state.observe_cli(&session_state("idle"), 5);
        assert_eq!(state.status()["tempo"], "idle");
        assert!(state.requests_value().as_object().unwrap().is_empty());
    }

    #[test]
    fn older_cli_without_session_state_events_falls_back_to_message_lifecycle() {
        let mut state = state();
        state.set_alive(true, 1);
        state.record_sent("u1");
        state.observe_cli(&lifecycle("u1", "queued"), 3);
        assert_eq!(state.status()["tempo"], "idle", "排队本身不是执行");
        state.observe_cli(&lifecycle("u1", "started"), 4);
        assert_eq!(state.status()["tempo"], "active");
        state.observe_cli(&lifecycle("u1", "completed"), 5);
        assert_eq!(state.status()["tempo"], "idle");
    }

    /// 真实 CLI 联调发现：被打断的命令以 cancelled 结束，不是 completed；它也必须结束“进行中”。
    #[test]
    fn a_cancelled_message_is_finished_not_left_in_flight() {
        let mut state = state();
        state.set_alive(true, 1);
        state.record_sent("u1");
        state.observe_cli(&lifecycle("u1", "queued"), 2);
        state.observe_cli(&lifecycle("u1", "started"), 3);
        assert!(state.has_active_lifecycle());
        state.observe_cli(&lifecycle("u1", "cancelled"), 4);
        assert_eq!(state.sent_phase("u1"), Some(Phase::Completed));
        assert!(!state.has_active_lifecycle());
    }

    #[test]
    fn written_messages_only_count_as_work_after_the_cli_acknowledges_them() {
        let mut state = state();
        state.set_alive(true, 1);
        state.record_sent("u1");
        assert_eq!(state.sent_phase("u1"), Some(Phase::Written));
        assert!(!state.has_active_lifecycle());
        state.observe_cli(&lifecycle("u1", "queued"), 3);
        assert!(state.has_active_lifecycle());
        state.forget_sent("u1");
        assert!(!state.has_active_lifecycle());
    }

    #[test]
    fn question_requests_keep_the_questions_and_need_input() {
        let mut state = state();
        state.set_alive(true, 1);
        let request = json!({"type":"control_request","request_id":"q1","request":{
            "subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"toolu_q",
            "input":{"questions":[{"question":"Pick?","header":"H","multiSelect":true,
                "options":[{"label":"A","description":"a"},{"label":"B","description":"b"}]}]}}});
        state.observe_cli(&request, 2);
        assert_eq!(state.status()["needs"], "input needed");
        let raw = &state.requests_value()["q1"];
        assert_eq!(raw["tool_name"], "AskUserQuestion");
        assert_eq!(raw["input"]["questions"][0]["multiSelect"], true);

        let answered =
            json!({"behavior":"allow","updatedInput":{"questions":[],"answers":{"Pick?":"A, B"}}});
        let reply = state.answer("q1", &answered).unwrap();
        assert_eq!(reply["behavior"], "allow");
        assert_eq!(reply["updatedInput"]["answers"]["Pick?"], "A, B");
        assert_eq!(reply["toolUseID"], "toolu_q");
    }

    #[test]
    fn denied_tool_requests_carry_the_message_and_cancel_flag() {
        let mut state = state();
        state.observe_cli(
            &json!({"type":"control_request","request_id":"r","request":{
                "subtype":"can_use_tool","tool_name":"Bash","input":{"command":"rm x"},"tool_use_id":"t"}}),
            1,
        );
        let reply = state
            .answer(
                "r",
                &json!({"behavior":"deny","message":"用户拒绝本次操作","interrupt":true}),
            )
            .unwrap();
        assert_eq!(reply["behavior"], "deny");
        assert_eq!(reply["interrupt"], true);
        assert_eq!(reply["message"], "用户拒绝本次操作");
        assert_eq!(
            state.answer("r", &json!({"behavior":"allow"})).unwrap()["behavior"],
            "allow"
        );
        assert!(state.answered("r", 2).dirty);
        assert_eq!(
            state.answer("r", &json!({"behavior":"allow"})),
            Err(AnswerError::Gone)
        );
    }

    #[test]
    fn plan_approval_offers_native_modes_and_applies_the_chosen_one_to_the_session() {
        let mut state = state();
        state.observe_cli(
            &json!({"type":"control_request","request_id":"p1","request":{
                "subtype":"can_use_tool","tool_name":"ExitPlanMode","tool_use_id":"toolu_p",
                "input":{"plan":"# Plan\n1. step"}}}),
            1,
        );
        let raw = &state.requests_value()["p1"];
        assert_eq!(raw["subtype"], "native_dialog");
        let dialog = &raw["dialog"];
        assert_eq!(dialog["kind"], "plan");
        assert_eq!(dialog["description"], "# Plan\n1. step");
        let labels: Vec<_> = dialog["options"]
            .as_array()
            .unwrap()
            .iter()
            .map(|option| option["label"].as_str().unwrap())
            .collect();
        assert_eq!(
            labels,
            [
                "Yes, and use auto mode",
                "Yes, auto-accept edits",
                "Yes, manually approve edits",
                "Tell Claude what to change"
            ]
        );
        let approved = state
            .answer("p1", &json!({"behavior":"allow","option":2}))
            .unwrap();
        assert_eq!(approved["behavior"], "allow");
        assert_eq!(approved["updatedPermissions"][0]["mode"], "acceptEdits");
        assert_eq!(approved["updatedPermissions"][0]["destination"], "session");

        let revised = state
            .answer("p1", &json!({"behavior":"deny","feedback":"请拆成两步"}))
            .unwrap();
        assert_eq!(revised["behavior"], "deny");
        assert!(revised["message"].as_str().unwrap().contains("请拆成两步"));
        assert_eq!(
            state.answer("p1", &json!({"behavior":"allow","option":9})),
            Err(AnswerError::Invalid("计划确认选项无效"))
        );
    }

    #[test]
    fn cancelled_requests_disappear_without_an_answer() {
        let mut state = state();
        state.observe_cli(
            &json!({"type":"control_request","request_id":"r","request":{
                "subtype":"can_use_tool","tool_name":"Bash","input":{},"tool_use_id":"t"}}),
            1,
        );
        assert!(state.has_requests());
        let seen = state.observe_cli(
            &json!({"type":"control_cancel_request","request_id":"r"}),
            2,
        );
        assert!(seen.dirty);
        assert!(!state.has_requests());
    }

    #[test]
    fn streaming_text_becomes_a_preview_bound_to_the_turn_user_message() {
        let mut state = state();
        state.set_alive(true, 1);
        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":"requesting","user_message_uuids":["u1"]}),
            2,
        );
        // 尚未收到 message_start 携带正式消息编号时，不能生成无主预览。
        assert!(state.preview_frame().is_none());
        state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}),
            3,
        );
        // 思考块（index 0）不进入正文预览，但保留后续正文块的真实段落序号。
        let thinking = state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,
                "delta":{"type":"thinking_delta","thinking":"先想一想"}}}),
            4,
        );
        assert!(!thinking.preview);
        assert!(state.preview_frame().is_none());

        let seen = state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"content_block_delta","index":1,
                "delta":{"type":"text_delta","text":"你好"}}}),
            5,
        );
        assert!(seen.preview);
        state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"content_block_delta","index":1,
                "delta":{"type":"text_delta","text":"，世界"}}}),
            6,
        );
        // 完整块到达后预览仍保留，直到正式快照或新消息/轮次结束接替，且不影响同一消息的第二段正文。
        state.observe_cli(
            &json!({"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"你好，世界"}]}}),
            7,
        );
        let seen_second = state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"content_block_delta","index":2,
                "delta":{"type":"text_delta","text":"第二段"}}}),
            8,
        );
        assert!(seen_second.preview);

        let frame = state.preview_frame().unwrap();
        assert_eq!(frame["native_user_id"], "u1");
        assert_eq!(frame["message_id"], "m1");
        assert_eq!(
            frame["items"],
            json!([
                { "id": "m1-1", "index": 1, "text": "你好，世界" },
                { "id": "m1-2", "index": 2, "text": "第二段" }
            ])
        );

        // 本轮结束后清空流式预览缓冲。
        state.observe_cli(&json!({"type":"result","is_error":false}), 9);
        assert!(state.preview_frame().is_none());
    }

    #[test]
    fn preview_frame_resolves_absorbed_queued_command_uuid_after_steering() {
        let mut state = state();
        state.set_alive(true, 1);
        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":"requesting","user_message_uuids":["u1","steer-src"]}),
            2,
        );
        state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"m-steer"}}}),
            3,
        );
        state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":"收到引导"}}}),
            4,
        );
        // 附件行尚未写入快照前仍匹配旧首轮 u1，避免早丢字；写入后按 source_uuid 精准映射到新附件行 att-u2。
        let before_steer_row = vec![("u1".to_owned(), None)];
        assert_eq!(
            state.preview_frame_with_users(&before_steer_row).unwrap()["native_user_id"],
            "u1"
        );
        let after_steer_row = vec![
            ("u1".to_owned(), None),
            ("att-u2".to_owned(), Some("steer-src".to_owned())),
        ];
        assert_eq!(
            state.preview_frame_with_users(&after_steer_row).unwrap()["native_user_id"],
            "att-u2"
        );
        // 即使 CLI 仅上报单条引导 source_uuid，也能映射到附件行 UUID。
        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":"requesting","user_message_uuids":["steer-src"]}),
            5,
        );
        state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"m-steer-2"}}}),
            6,
        );
        state.observe_cli(
            &json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":"继续作答"}}}),
            7,
        );
        assert_eq!(
            state.preview_frame_with_users(&after_steer_row).unwrap()["native_user_id"],
            "att-u2"
        );
    }

    #[test]
    fn compaction_status_is_reported_as_active_and_forwarded_as_a_signal() {
        let mut state = state();
        state.set_alive(true, 1);
        let seen = state.observe_cli(
            &json!({"type":"system","subtype":"status","status":"compacting"}),
            2,
        );
        assert_eq!(seen.signals, vec![Signal::Compacting(true)]);
        assert_eq!(state.status()["tempo"], "active");
        assert_eq!(state.status()["state"], "compacting");

        let seen = state.observe_cli(
            &json!({"type":"system","subtype":"status","status":null,"compact_result":"failed","compact_error":"boom"}),
            3,
        );
        assert_eq!(
            seen.signals,
            vec![
                Signal::Compacting(false),
                Signal::CompactFailed("boom".into())
            ]
        );
        assert_eq!(state.status()["tempo"], "idle");
    }

    #[test]
    fn background_tasks_are_summarized_like_the_native_footer() {
        let mut state = state();
        state.set_alive(true, 1);
        state.observe_cli(
            &json!({"type":"system","subtype":"background_tasks_changed","tasks":[
                {"task_id":"a","task_type":"local_bash","description":"x"},
                {"task_id":"b","task_type":"local_bash","description":"y"},
                {"task_id":"c","task_type":"monitor","description":"z"},
                {"task_id":"d","task_type":"local_workflow","description":"hidden","ambient":true}]}),
            2,
        );
        assert_eq!(state.status()["background"], "2 shells, 1 monitor");
        state.observe_cli(
            &json!({"type":"system","subtype":"background_tasks_changed","tasks":[]}),
            3,
        );
        assert!(state.status().get("background").is_none());
    }

    #[test]
    fn foreground_task_is_hidden_without_removing_native_lifetime_protection() {
        let mut state = state();
        state.set_alive(true, 1);
        state.observe_cli(
            &json!({"type":"system","subtype":"task_started",
            "task_id":"foreground","task_type":"local_bash","is_backgrounded":false}),
            2,
        );
        assert!(
            state.has_background_tasks(),
            "只调整显示，仍保留原生任务保活保护"
        );
        assert!(
            state.status()["backgroundTaskItems"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        state.observe_cli(
            &json!({"type":"system","subtype":"task_notification",
            "task_id":"foreground","status":"completed"}),
            3,
        );
        assert!(!state.has_background_tasks());
    }

    #[test]
    fn background_task_terminal_frame_survives_exit_without_claiming_a_wake() {
        let mut state = state();
        state.set_alive(true, 1);
        let ended = json!({"type":"system","subtype":"task_notification","status":"failed",
            "task_id":"bg","tool_use_id":"tool","summary":"  原生错误\r\n "});
        assert!(state.observe_cli(&ended, 2).dirty);
        assert!(!state.observe_cli(&ended, 3).dirty);
        state.set_alive(false, 4);
        let frame = state.compose(&json!({"messages":[]}), &Value::Null);
        assert_eq!(
            frame["background_task_results"].as_array().unwrap().len(),
            1
        );
        assert_eq!(
            frame["background_task_results"][0]["summary"],
            "  原生错误\r\n "
        );
        assert_eq!(frame["messages"], json!([]));
        assert_eq!(frame["native_status"]["backgroundTaskItems"], json!([]));
        assert!(!state.has_background_tasks());
    }

    #[test]
    fn process_exit_clears_everything_that_died_with_it() {
        let mut state = state();
        state.set_alive(true, 1);
        state.observe_cli(&session_state("running"), 2);
        state.observe_cli(
            &json!({"type":"control_request","request_id":"r","request":{
                "subtype":"can_use_tool","tool_name":"Bash","input":{},"tool_use_id":"t"}}),
            3,
        );
        state.set_alive(false, 4);
        let status = state.status();
        assert_eq!(status["tempo"], "idle");
        assert_eq!(status["sessionAlive"], false);
        assert!(status["needs"].is_null());
        assert!(!state.has_requests());
    }

    #[test]
    fn composed_snapshot_keeps_the_reader_history_and_overrides_live_fields() {
        let mut state = state();
        state.set_alive(true, 1);
        state.observe_cli(&session_state("running"), 2);
        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":null,"permissionMode":"plan"}),
            2,
        );
        state.record_sent("u2");
        state.observe_cli(&lifecycle("u2", "queued"), 3);
        let reader = json!({"type":"shared_snapshot","native_id":"n","job_id":"stale",
            "native_status":{"tempo":"idle"},"messages":[{"uuid":"u1","type":"user"}],
            "history_head":"h","clients":{"old":"x"},"pending":[{"id":"old"}],
            "requests":{"native-x":{}},
            "native_control":{"settings":{"model":"m","permissionMode":"default","changes":{"model":{"state":"pending"}}},
                "dialog":{"kind":"unknown"},"versionRecovery":{"state":"pending"}}});
        let frame = state.compose(&reader, &json!({}));
        assert_eq!(frame["job_id"], "");
        assert_eq!(frame["history_head"], "h");
        assert_eq!(frame["messages"][0]["uuid"], "u1");
        assert_eq!(frame["native_status"]["tempo"], "active");
        // 网页消息身份与待确认列表属于读取器，对端不改写。
        assert_eq!(frame["pending"][0]["id"], "old");
        assert_eq!(frame["clients"]["old"], "x");
        assert!(frame["requests"].as_object().unwrap().is_empty());
        assert_eq!(
            frame["native_control"]["settings"]["permissionMode"],
            "plan"
        );
        assert_eq!(frame["native_control"]["settings"]["model"], "m");
        assert!(
            frame["native_control"]["settings"]["changes"]
                .as_object()
                .unwrap()
                .is_empty()
        );
        let pending =
            json!({"permissionMode":{"id":"c1","requested":"bypassPermissions","state":"pending"}});
        let frame = state.compose(&reader, &pending);
        assert_eq!(
            frame["native_control"]["settings"]["changes"]["permissionMode"]["state"],
            "pending"
        );
        assert!(frame["native_control"]["dialog"].is_null());
        assert!(frame["native_control"]["versionRecovery"].is_null());
    }

    #[test]
    fn api_retry_and_result_error_are_composed_and_cleared_on_recovery() {
        let mut state = state();
        state.set_alive(true, 1);
        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":"requesting","user_message_uuids":["u1"]}),
            2,
        );
        let retry = json!({"type":"system","subtype":"api_retry","attempt":1,"max_retries":5,"error_status":529,"error":"overloaded_error","retry_delay_ms":1500});
        assert!(state.observe_cli(&retry, 3).dirty);
        let snap1 = state.compose(&json!({"messages":[]}), &json!({}));
        assert_eq!(snap1["sdk_api_retry"]["attempt"], 1);
        assert_eq!(snap1["sdk_api_retry"]["error_status"], 529);

        let err_result = json!({"type":"result","subtype":"error_during_execution","is_error":true,"errors":["API Error: 529 Overloaded"]});
        assert!(state.observe_cli(&err_result, 4).dirty);
        let snap2 = state.compose(&json!({"messages":[]}), &json!({}));
        assert!(snap2.get("sdk_api_retry").is_none());
        assert_eq!(
            snap2["sdk_turn_error"]["message"],
            "API Error: 529 Overloaded"
        );

        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":"requesting","user_message_uuids":["u2"]}),
            5,
        );
        let snap3 = state.compose(&json!({"messages":[]}), &json!({}));
        assert!(snap3.get("sdk_turn_error").is_none());
    }

    #[test]
    fn sdk_turn_error_retains_user_uuid_across_idle_and_cli_exit_and_clears_on_next_send() {
        let mut state = state();
        state.set_alive(true, 1);
        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":"requesting","user_message_uuids":["u-prev"]}),
            2,
        );
        // idle 先于 result(is_error: true) 到达时，仍应保留本轮用户 UUID 归属。
        state.observe_cli(
            &json!({"type":"system","subtype":"session_state_changed","state":"idle"}),
            3,
        );
        let seen = state.observe_cli(
            &json!({"type":"result","subtype":"error_during_execution","is_error":true,"errors":["API Error: 529 Overloaded"]}),
            4,
        );
        assert!(seen.dirty);
        assert!(seen.urgent, "终态错误须立刻推送快照");
        // CLI 紧接着退出不得擦除 sdk_turn_error。
        state.set_alive(false, 5);
        let snap = state.compose(&json!({"messages":[]}), &json!({}));
        assert_eq!(snap["sdk_turn_error"]["userUuids"], json!(["u-prev"]));
        assert_eq!(
            snap["sdk_turn_error"]["message"],
            "API Error: 529 Overloaded"
        );
        // 直到下次发送或新一轮开始才清除。
        state.record_sent("client-next");
        let snap_after_send = state.compose(&json!({"messages":[]}), &json!({}));
        assert!(snap_after_send.get("sdk_turn_error").is_none());
    }

    #[test]
    fn steer_restricted_detects_compacting_and_blocked_or_pending_requests() {
        let mut state = state();
        state.set_alive(true, 1);
        assert!(!state.steer_restricted());
        state.observe_cli(
            &json!({"type":"system","subtype":"session_state_changed","state":"running"}),
            2,
        );
        assert!(!state.steer_restricted());
        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":"compacting"}),
            3,
        );
        assert!(state.steer_restricted());
        state.observe_cli(
            &json!({"type":"system","subtype":"status","status":null}),
            4,
        );
        assert!(!state.steer_restricted());
        state.observe_cli(
            &json!({"type":"system","subtype":"session_state_changed","state":"requires_action"}),
            5,
        );
        assert!(state.steer_restricted());
    }

    #[test]
    fn tool_approval_preserves_suggestions_and_forwards_updated_permissions() {
        let mut state = state();
        let suggestion = json!({
            "type": "addRules",
            "destination": "localSettings",
            "behavior": "allow",
            "rules": [{ "toolName": "Bash", "ruleContent": "npm test:*" }]
        });
        state.observe_cli(
            &json!({
                "type": "control_request",
                "request_id": "req-opt020",
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": "Bash",
                    "tool_use_id": "tu-1",
                    "input": { "command": "npm test" },
                    "description": "运行项目单元测试",
                    "decision_reason": "命令需要用户确认",
                    "decision_reason_type": "rule",
                    "defaultToNo": true,
                    "suppressAlwaysAllowRule": true,
                    "permission_suggestions": [suggestion.clone()]
                }
            }),
            10,
        );

        let raw_requests = state.requests_value();
        let stored = &raw_requests["req-opt020"];
        assert_eq!(stored["description"], "运行项目单元测试");
        assert_eq!(stored["decision_reason"], "命令需要用户确认");
        assert_eq!(stored["decision_reason_type"], "rule");
        assert_eq!(stored["defaultToNo"], true);
        assert_eq!(stored["suppressAlwaysAllowRule"], true);
        assert_eq!(
            stored["permission_suggestions"],
            json!([suggestion.clone()])
        );

        // 回传普通工具的 updatedPermissions 时原样透传给 Claude CLI，并补齐 toolUseID 与 updatedInput。
        let reply = state
            .answer(
                "req-opt020",
                &json!({
                    "behavior": "allow",
                    "updatedPermissions": [suggestion.clone()]
                }),
            )
            .expect("带 updatedPermissions 的工具批准应通过校验");
        assert_eq!(reply["behavior"], "allow");
        assert_eq!(reply["updatedInput"], json!({ "command": "npm test" }));
        assert_eq!(reply["updatedPermissions"], json!([suggestion]));
        assert_eq!(reply["toolUseID"], "tu-1");
    }

    #[test]
    fn r1_cold_attach_interrupt_with_fallback_user_marks_error_result_interrupted() {
        // R1（只读 #1）：重启/冷连接接回仍在执行的宿主后点停止，新建 PeerState 未见过本轮 requesting，
        // 即使传入了读取器 fallback_user，收到错误 result（users 为空）时仍须标 sdk_turn_interrupted 而不生成 sdk_turn_error；
        // 且不能污染后续未点停止的真实错误 result。
        let mut state = state();
        state.mark_interrupt_requested(Some("reader-u1"));
        let obs = state.observe_cli(
            &json!({
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": true,
                "result": "[ede_diagnostic] stop_reason=tool_use"
            }),
            100,
        );
        assert!(
            state.sdk_turn_error.is_none(),
            "冷连接停止后错误 result 不得误报 sdk_turn_error：{:?}",
            state.sdk_turn_error
        );
        assert!(
            state.sdk_turn_interrupted.is_some(),
            "冷连接停止后错误 result 必须标为 sdk_turn_interrupted"
        );
        assert!(obs.interrupt_diagnostic.is_some());

        // 下一轮未点停止收到错误 result，仍须照常生成 sdk_turn_error。
        state.observe_cli(
            &json!({
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": true,
                "result": "API Error: 500"
            }),
            200,
        );
        assert_eq!(
            state
                .sdk_turn_error
                .as_ref()
                .and_then(|v| v["message"].as_str()),
            Some("API Error: 500"),
            "一次冷连接停止消费后不得屏蔽后续未停止轮次的真实错误"
        );
    }
}
