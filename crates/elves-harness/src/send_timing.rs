//! 会话发送分阶段耗时统计：记录 Codex、Claude、Antigravity 在发送及队列引导时
//! 前后端各阶段耗时及首个原生输出延迟，统一写入诊断日志（elves.log）以便后续性能优化分析。
//! 严禁记录用户消息正文、附件内容、文件路径或凭据等敏感信息，仅记录结构化 ID、枚举、计数与毫秒耗时。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde_json::{Map, Value, json};

use crate::{ApiError, Device, WebState, authorized, diagnostic_log};

pub(crate) const MAX_CLIENT_BODY_BYTES: usize = 8 * 1024;
const MAX_DURATION_MS: u64 = 86_400_000;
const MAX_PENDING_TURNS: usize = 128;
const PENDING_TURN_TTL: Duration = Duration::from_secs(300);

tokio::task_local! {
    static CURRENT: Arc<Collector>;
}

#[derive(Debug, Default)]
struct TimingState {
    request_id: String,
    action: String,
    backend: String,
    instance_id: String,
    thread_id: String,
    turn_id: String,
    native_session_id: String,
    message_id: String,
    client_user_message_id: String,
    device_id: String,
    desktop_channel: bool,
    model: String,
    reasoning_effort: String,
    permission_mode: String,
    outcome: String,
    delivery_state: String,
    confirm_by: String,
    cold_start: Option<bool>,
    error_code: Option<u16>,
    prompt_chars: u64,
    image_count: u64,
    file_count: u64,
    returned_pending_after_ms: Option<u64>,
    dispatched_at: Option<Instant>,
    /// 内部以微秒累计，输出时四舍五入为整数毫秒，避免多次短调用截断成 0ms。
    stages_us: BTreeMap<&'static str, u128>,
    checkpoints: HashSet<&'static str>,
    checkpoint_identity: BTreeMap<&'static str, String>,
    emitted: bool,
}

#[derive(Debug)]
pub(crate) struct Collector {
    started_at: Instant,
    logger: diagnostic_log::DiagnosticLogger,
    state: Mutex<TimingState>,
}

impl Collector {
    pub(crate) fn new(
        request_id: String,
        action: String,
        device_id: String,
        desktop_channel: bool,
        payload: &Value,
        started_at: Instant,
    ) -> Arc<Self> {
        Self::new_with_logger(
            request_id,
            action,
            device_id,
            desktop_channel,
            payload,
            started_at,
            diagnostic_log::DiagnosticLogger::default(),
        )
    }

    pub(crate) fn new_with_logger(
        request_id: String,
        action: String,
        device_id: String,
        desktop_channel: bool,
        payload: &Value,
        started_at: Instant,
        logger: diagnostic_log::DiagnosticLogger,
    ) -> Arc<Self> {
        let prompt_chars = payload["prompt"]
            .as_str()
            .map(|s| s.chars().count() as u64)
            .unwrap_or(0);
        let image_count = payload["images"]
            .as_array()
            .map_or(0, |arr| arr.len() as u64);
        let file_count = payload["files"]
            .as_array()
            .map_or(0, |arr| arr.len() as u64);
        let thread_id = payload["threadId"].as_str().unwrap_or("").to_owned();
        let instance_id = payload["instanceId"].as_str().unwrap_or("").to_owned();
        let backend = infer_backend(payload);
        let model = payload["model"].as_str().unwrap_or("").to_owned();
        let reasoning_effort = payload["reasoningEffort"].as_str().unwrap_or("").to_owned();
        let permission_mode = payload["permissionMode"].as_str().unwrap_or("").to_owned();
        Arc::new(Self {
            started_at,
            logger,
            state: Mutex::new(TimingState {
                request_id,
                action,
                backend,
                instance_id,
                thread_id,
                message_id: payload["messageId"].as_str().unwrap_or("").to_owned(),
                client_user_message_id: payload["clientUserMessageId"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned(),
                device_id,
                desktop_channel,
                model,
                reasoning_effort,
                permission_mode,
                prompt_chars,
                image_count,
                file_count,
                ..TimingState::default()
            }),
        })
    }

    pub(crate) fn add_stage_duration(&self, name: &'static str, duration: Duration) {
        if let Ok(mut state) = self.state.lock() {
            *state.stages_us.entry(name).or_insert(0) += duration.as_micros();
        }
    }

    pub(crate) fn set_input(&self, payload: &Value, message_id: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.prompt_chars = payload["prompt"]
                .as_str()
                .map_or(0, |s| s.chars().count() as u64);
            state.image_count = payload["images"].as_array().map_or(0, |v| v.len() as u64);
            state.file_count = payload["files"].as_array().map_or(0, |v| v.len() as u64);
            if !message_id.is_empty() {
                state.message_id = message_id.to_owned();
            }
            if let Some(id) = payload["clientUserMessageId"].as_str() {
                state.client_user_message_id = id.to_owned();
            }
        }
    }

    /// 用户要求能拆开“写到 CLI、取得原生证据、保存回执”：里程碑立即落日志，不等任务结束。
    /// 每个阶段只记一次；附加字段只接收固定枚举、数值和布尔值，不透传正文、路径或原生错误。
    pub(crate) fn checkpoint(&self, phase: &'static str, fields: Value) {
        let detail = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            if !state.checkpoints.insert(phase) {
                return;
            }
            let mut detail = json!({"requestId":state.request_id,
                "phase":phase,"sinceRequestStartMs":duration_ms(self.started_at.elapsed())});
            // 用户要求降低检查点日志量：requestId 与阶段耗时始终保留，身份只写新增/变化值。
            // 身份在持同一把锁时比较并推进，离线分析按 requestId 合并，清空身份也要显式记录。
            for (key, value) in [
                ("action", state.action.clone()),
                ("backend", state.backend.clone()),
                ("instanceId", state.instance_id.clone()),
                ("threadId", state.thread_id.clone()),
                ("turnId", state.turn_id.clone()),
                ("nativeSessionId", state.native_session_id.clone()),
                ("messageId", state.message_id.clone()),
                ("clientUserMessageId", state.client_user_message_id.clone()),
            ] {
                let previous = state.checkpoint_identity.insert(key, value.clone());
                if previous.as_ref() != Some(&value) && (!value.is_empty() || previous.is_some()) {
                    detail[key] = json!(value);
                }
            }
            if let Some(at) = state.dispatched_at {
                detail["sinceDispatchMs"] = json!(duration_ms(at.elapsed()));
            }
            for key in [
                "rpcId",
                "deltaBytes",
                "baselineStep",
                "nativeStep",
                "nativeCreatedAtMs",
                "nativeTimestampResolutionMs",
                "polls",
                "readMs",
                "durationMs",
                "ready",
                "ok",
            ] {
                if let Some(value) = fields.get(key).filter(|v| v.is_u64() || v.is_boolean()) {
                    detail[key] = value.clone();
                }
            }
            for key in ["reason", "confirmBy"] {
                if let Some(value) = fields[key].as_str().filter(|s| {
                    s.len() <= 64 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                }) {
                    detail[key] = json!(value);
                }
            }
            detail
        };
        let _ = self.logger.append("send_timing.checkpoint", detail);
    }

    pub(crate) fn set_backend(&self, backend: &str) {
        if !backend.is_empty()
            && let Ok(mut state) = self.state.lock()
        {
            state.backend = backend.to_owned();
        }
    }

    pub(crate) fn set_instance_id(&self, instance_id: &str) {
        if !instance_id.is_empty()
            && let Ok(mut state) = self.state.lock()
        {
            state.instance_id = instance_id.to_owned();
        }
    }

    pub(crate) fn set_thread_id(&self, thread_id: &str) {
        if !thread_id.is_empty()
            && let Ok(mut state) = self.state.lock()
        {
            state.thread_id = thread_id.to_owned();
        }
    }

    pub(crate) fn set_turn_id(&self, turn_id: &str) {
        if !turn_id.is_empty()
            && let Ok(mut state) = self.state.lock()
        {
            state.turn_id = turn_id.to_owned();
        }
    }

    pub(crate) fn set_native_session_id(&self, native_session_id: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.native_session_id = native_session_id.to_owned();
        }
    }

    pub(crate) fn set_model_and_effort(
        &self,
        model: &str,
        effort: &str,
        permission_mode: Option<&str>,
    ) {
        if let Ok(mut state) = self.state.lock() {
            if !model.is_empty() {
                state.model = model.to_owned();
            }
            if !effort.is_empty() {
                state.reasoning_effort = effort.to_owned();
            }
            if let Some(mode) = permission_mode.filter(|m| !m.is_empty()) {
                state.permission_mode = mode.to_owned();
            }
        }
    }

    pub(crate) fn set_cold_start(&self, cold: bool) {
        if let Ok(mut state) = self.state.lock() {
            // 同一请求里只要任一环节发生了冷启动，即记为 coldStart=true；仅在尚未标记时写 false。
            if cold || state.cold_start.is_none() {
                state.cold_start = Some(cold);
            }
        }
    }

    pub(crate) fn set_confirm_by(&self, confirm_by: &str) {
        if !confirm_by.is_empty()
            && let Ok(mut state) = self.state.lock()
        {
            state.confirm_by = confirm_by.to_owned();
        }
    }

    pub(crate) fn set_delivery_state(&self, delivery_state: &str) {
        if !delivery_state.is_empty()
            && let Ok(mut state) = self.state.lock()
        {
            state.delivery_state = delivery_state.to_owned();
        }
    }

    pub(crate) fn mark_dispatched(&self) -> Instant {
        let now = Instant::now();
        if let Ok(mut state) = self.state.lock() {
            state.dispatched_at.get_or_insert(now);
        }
        now
    }

    pub(crate) fn mark_returned_pending(&self) {
        if let Ok(mut state) = self.state.lock() {
            state
                .returned_pending_after_ms
                .get_or_insert_with(|| duration_ms(self.started_at.elapsed()));
        }
    }

    pub(crate) fn snapshot_for_tracker(
        &self,
    ) -> Option<(String, String, String, String, Instant, Instant)> {
        let state = self.state.lock().ok()?;
        let dispatched = state.dispatched_at.unwrap_or_else(Instant::now);
        Some((
            state.request_id.clone(),
            state.action.clone(),
            state.backend.clone(),
            state.instance_id.clone(),
            self.started_at,
            dispatched,
        ))
    }

    pub(crate) fn absorb_response(
        &self,
        receipt_state: &str,
        result: Option<&Value>,
        error_code: Option<u16>,
    ) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if !receipt_state.is_empty() {
            state.outcome = receipt_state.to_owned();
        }
        if let Some(code) = error_code {
            state.error_code = Some(code);
        }
        if let Some(value) = result {
            if state.thread_id.is_empty()
                && let Some(id) = value["threadId"]
                    .as_str()
                    .or_else(|| value["conversationId"].as_str())
                    .filter(|s| !s.is_empty())
            {
                state.thread_id = id.to_owned();
            }
            if state.turn_id.is_empty()
                && let Some(id) = value["turnId"].as_str().filter(|s| !s.is_empty())
            {
                state.turn_id = id.to_owned();
            }
            if state.delivery_state.is_empty() {
                if value["queued"] == true || value["deliveryState"] == "queued" {
                    state.delivery_state = "queued".to_owned();
                } else if let Some(ds) = value["deliveryState"].as_str().filter(|s| !s.is_empty()) {
                    state.delivery_state = ds.to_owned();
                } else if value["ok"] == true {
                    state.delivery_state = "accepted".to_owned();
                }
            }
            if state.error_code.is_none()
                && let Some(code) = value["code"].as_u64().and_then(|c| u16::try_from(c).ok())
            {
                state.error_code = Some(code);
            }
        }
    }

    pub(crate) fn emit(&self) {
        let payload = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            if state.emitted {
                return;
            }
            state.emitted = true;
            let total_ms = duration_ms(self.started_at.elapsed());
            let mut stages = Map::new();
            for (name, micros) in &state.stages_us {
                stages.insert((*name).to_owned(), json!(micros_to_ms(*micros)));
            }
            let mut detail = Map::new();
            detail.insert("requestId".into(), json!(state.request_id));
            detail.insert("action".into(), json!(state.action));
            detail.insert("backend".into(), json!(state.backend));
            if !state.instance_id.is_empty() {
                detail.insert("instanceId".into(), json!(state.instance_id));
            }
            if !state.thread_id.is_empty() {
                detail.insert("threadId".into(), json!(state.thread_id));
            }
            if !state.turn_id.is_empty() {
                detail.insert("turnId".into(), json!(state.turn_id));
            }
            if !state.native_session_id.is_empty() {
                detail.insert("nativeSessionId".into(), json!(state.native_session_id));
            }
            if !state.message_id.is_empty() {
                detail.insert("messageId".into(), json!(state.message_id));
            }
            if !state.client_user_message_id.is_empty() {
                detail.insert(
                    "clientUserMessageId".into(),
                    json!(state.client_user_message_id),
                );
            }
            detail.insert("deviceId".into(), json!(state.device_id));
            detail.insert("desktopChannel".into(), json!(state.desktop_channel));
            detail.insert(
                "outcome".into(),
                json!(if state.outcome.is_empty() {
                    "unknown"
                } else {
                    state.outcome.as_str()
                }),
            );
            if !state.delivery_state.is_empty() {
                detail.insert("deliveryState".into(), json!(state.delivery_state));
            }
            if let Some(cold) = state.cold_start {
                detail.insert("coldStart".into(), json!(cold));
            }
            if !state.confirm_by.is_empty() {
                detail.insert("confirmBy".into(), json!(state.confirm_by));
            }
            if !state.model.is_empty() {
                detail.insert("model".into(), json!(truncate_token(&state.model, 128)));
            }
            if !state.reasoning_effort.is_empty() {
                detail.insert(
                    "reasoningEffort".into(),
                    json!(truncate_token(&state.reasoning_effort, 64)),
                );
            }
            if !state.permission_mode.is_empty() {
                detail.insert(
                    "permissionMode".into(),
                    json!(truncate_token(&state.permission_mode, 64)),
                );
            }
            if let Some(code) = state.error_code {
                detail.insert("errorCode".into(), json!(code));
            }
            detail.insert("promptChars".into(), json!(state.prompt_chars));
            detail.insert("imageCount".into(), json!(state.image_count));
            detail.insert("fileCount".into(), json!(state.file_count));
            if let Some(pending_ms) = state.returned_pending_after_ms {
                detail.insert("returnedPendingAfterMs".into(), json!(pending_ms));
            }
            detail.insert("totalMs".into(), json!(total_ms));
            detail.insert("stages".into(), Value::Object(stages));
            Value::Object(detail)
        };
        let _ = self.logger.append("send_timing.backend", payload);
    }
}

pub(crate) fn is_tracked_action(action: &str) -> bool {
    matches!(action, "send" | "create" | "setGoal" | "steerQueued")
}

/// 参与发送拦截与 HTTP 前置拒绝诊断日志的动作集合（含定时消息创建）。
pub(crate) fn is_submit_diagnostic_action(action: &str) -> bool {
    is_tracked_action(action) || action == "createScheduledMessage"
}

pub(crate) async fn scope<F: Future>(collector: Arc<Collector>, fut: F) -> F::Output {
    CURRENT.scope(collector, fut).await
}

pub(crate) async fn optional_scope<F: Future>(
    collector: Option<Arc<Collector>>,
    fut: F,
) -> F::Output {
    match collector {
        Some(collector) => scope(collector, fut).await,
        None => fut.await,
    }
}

pub(crate) fn checkpoint(phase: &'static str, fields: Value) {
    if let Some(collector) = current() {
        collector.checkpoint(phase, fields);
    }
}

pub(crate) fn current() -> Option<Arc<Collector>> {
    CURRENT.try_with(Arc::clone).ok()
}

pub(crate) struct StageGuard {
    collector: Option<Arc<Collector>>,
    name: &'static str,
    started: Instant,
}

impl Drop for StageGuard {
    fn drop(&mut self) {
        if let Some(collector) = &self.collector {
            collector.add_stage_duration(self.name, self.started.elapsed());
        }
    }
}

/// 开始一个阶段计时；离开作用域时自动累加到当前发送请求的 `stages` 中。
pub(crate) fn stage(name: &'static str) -> StageGuard {
    StageGuard {
        collector: current(),
        name,
        started: Instant::now(),
    }
}

pub(crate) fn record_stage(name: &'static str, duration: Duration) {
    if let Some(collector) = current() {
        collector.add_stage_duration(name, duration);
    }
}

pub(crate) fn set_backend(backend: &str) {
    if let Some(collector) = current() {
        collector.set_backend(backend);
    }
}

pub(crate) fn set_instance_id(instance_id: &str) {
    if let Some(collector) = current() {
        collector.set_instance_id(instance_id);
    }
}

pub(crate) fn set_thread_id(thread_id: &str) {
    if let Some(collector) = current() {
        collector.set_thread_id(thread_id);
    }
}

pub(crate) fn set_turn_id(turn_id: &str) {
    if let Some(collector) = current() {
        collector.set_turn_id(turn_id);
    }
}

pub(crate) fn set_model_and_effort(model: &str, effort: &str, permission_mode: Option<&str>) {
    if let Some(collector) = current() {
        collector.set_model_and_effort(model, effort, permission_mode);
    }
}

pub(crate) fn set_cold_start(cold: bool) {
    if let Some(collector) = current() {
        collector.set_cold_start(cold);
    }
}

pub(crate) fn set_confirm_by(confirm_by: &str) {
    if let Some(collector) = current() {
        collector.set_confirm_by(confirm_by);
    }
}

pub(crate) fn set_delivery_state(delivery_state: &str) {
    if let Some(collector) = current() {
        collector.set_delivery_state(delivery_state);
    }
}

#[derive(Debug, Clone)]
struct PendingTurn {
    request_id: String,
    action: String,
    backend: String,
    instance_id: String,
    turn_id: Option<String>,
    request_started_at: Instant,
    dispatched_at: Instant,
    accepted_at: Option<Instant>,
    registered_at: Instant,
}

/// 跟踪已派发给引擎的轮次，捕获首个原生输出事件（思考增量、正文增量、非用户消息条目启动或轮次完成），
/// 写出 `send_timing.first_output`，便于区分“发送受理耗时”与“模型首响应耗时”。
#[derive(Debug, Default)]
pub(crate) struct FirstOutputTracker {
    entries: Mutex<HashMap<String, Vec<PendingTurn>>>,
    logger: diagnostic_log::DiagnosticLogger,
}

impl FirstOutputTracker {
    pub(crate) fn with_logger(logger: diagnostic_log::DiagnosticLogger) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            logger,
        }
    }
    pub(crate) fn register_current(&self, thread_id: &str, turn_id: Option<&str>) {
        if thread_id.is_empty() {
            return;
        }
        let Some(collector) = current() else {
            return;
        };
        let dispatched_at = collector.mark_dispatched();
        let Some((request_id, action, backend, instance_id, request_started_at, _)) =
            collector.snapshot_for_tracker()
        else {
            return;
        };
        self.register(
            thread_id,
            request_id,
            action,
            backend,
            instance_id,
            turn_id.filter(|s| !s.is_empty()).map(str::to_owned),
            request_started_at,
            dispatched_at,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn register(
        &self,
        thread_id: &str,
        request_id: String,
        action: String,
        backend: String,
        instance_id: String,
        turn_id: Option<String>,
        request_started_at: Instant,
        dispatched_at: Instant,
    ) {
        if thread_id.is_empty() || request_id.is_empty() {
            return;
        }
        let Ok(mut map) = self.entries.lock() else {
            return;
        };
        let now = Instant::now();
        prune_expired(&mut map, now);
        let list = map.entry(thread_id.to_owned()).or_default();
        if let Some(existing) = list.iter_mut().find(|item| item.request_id == request_id) {
            if turn_id.is_some() {
                existing.turn_id = turn_id;
            }
            existing.dispatched_at = dispatched_at;
            return;
        }
        list.push(PendingTurn {
            request_id,
            action,
            backend,
            instance_id,
            turn_id,
            request_started_at,
            dispatched_at,
            accepted_at: None,
            registered_at: now,
        });
        enforce_limit(&mut map);
    }

    pub(crate) fn bind_turn_and_accepted(
        &self,
        thread_id: &str,
        request_id: &str,
        turn_id: Option<&str>,
    ) {
        if thread_id.is_empty() || request_id.is_empty() {
            return;
        }
        let Ok(mut map) = self.entries.lock() else {
            return;
        };
        let Some(list) = map.get_mut(thread_id) else {
            return;
        };
        if let Some(item) = list.iter_mut().find(|item| item.request_id == request_id) {
            if let Some(tid) = turn_id.filter(|s| !s.is_empty()) {
                item.turn_id = Some(tid.to_owned());
            }
            item.accepted_at.get_or_insert_with(Instant::now);
        }
    }

    pub(crate) fn cancel_request(&self, request_id: &str) {
        if request_id.is_empty() {
            return;
        }
        let Ok(mut map) = self.entries.lock() else {
            return;
        };
        map.retain(|_, list| {
            list.retain(|item| item.request_id != request_id);
            !list.is_empty()
        });
    }

    pub(crate) fn observe(&self, event: &Value) {
        let Some(method) = event["method"].as_str() else {
            return;
        };
        let is_turn_start = method == "turn/started";
        let is_output = is_first_output_event(method, event);
        if !is_turn_start && !is_output {
            return;
        }
        let Some(thread_id) = event["params"]["threadId"]
            .as_str()
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let event_turn_id = event["params"]["turnId"]
            .as_str()
            .or_else(|| event["params"]["turn"]["id"].as_str())
            .filter(|s| !s.is_empty());

        let matched = {
            let Ok(mut map) = self.entries.lock() else {
                return;
            };
            if map.is_empty() {
                return;
            }
            let now = Instant::now();
            prune_expired(&mut map, now);
            let Some(list) = map.get_mut(thread_id) else {
                return;
            };
            if is_turn_start {
                if let Some(tid) = event_turn_id
                    && let Some(item) = list.iter_mut().find(|item| item.turn_id.is_none())
                {
                    item.turn_id = Some(tid.to_owned());
                }
                return;
            }
            let pos = if let Some(tid) = event_turn_id {
                list.iter()
                    .position(|item| item.turn_id.as_deref() == Some(tid))
                    .or_else(|| list.iter().position(|item| item.turn_id.is_none()))
            } else {
                Some(0)
            };
            let removed = pos.map(|idx| list.remove(idx));
            if list.is_empty() {
                map.remove(thread_id);
            }
            removed
        };

        let Some(entry) = matched else {
            return;
        };
        let now = Instant::now();
        let mut detail = Map::new();
        detail.insert("requestId".into(), json!(entry.request_id));
        detail.insert("action".into(), json!(entry.action));
        detail.insert("backend".into(), json!(entry.backend));
        if !entry.instance_id.is_empty() {
            detail.insert("instanceId".into(), json!(entry.instance_id));
        }
        detail.insert("threadId".into(), json!(thread_id));
        if let Some(tid) = entry.turn_id.as_deref().or(event_turn_id) {
            detail.insert("turnId".into(), json!(tid));
        }
        detail.insert("firstEventMethod".into(), json!(method));
        if let Some(item_type) = event["params"]["item"]["type"].as_str() {
            detail.insert("firstItemType".into(), json!(item_type));
        }
        detail.insert(
            "sinceRequestStartMs".into(),
            json!(duration_ms(
                now.saturating_duration_since(entry.request_started_at)
            )),
        );
        detail.insert(
            "sinceDispatchMs".into(),
            json!(duration_ms(
                now.saturating_duration_since(entry.dispatched_at)
            )),
        );
        if let Some(accepted_at) = entry.accepted_at {
            detail.insert(
                "sinceAcceptedMs".into(),
                json!(duration_ms(now.saturating_duration_since(accepted_at))),
            );
        }
        let _ = self
            .logger
            .append("send_timing.first_output", Value::Object(detail));
    }
}

fn is_first_output_event(method: &str, event: &Value) -> bool {
    match method {
        "item/agentMessage/delta"
        | "item/reasoning/summaryTextDelta"
        | "item/reasoning/textDelta"
        | "turn/completed" => true,
        "item/started" | "item/updated" => !matches!(
            event["params"]["item"]["type"].as_str(),
            Some("userMessage" | "contextCompaction")
        ),
        _ => false,
    }
}

fn prune_expired(map: &mut HashMap<String, Vec<PendingTurn>>, now: Instant) {
    map.retain(|_, list| {
        list.retain(|item| now.saturating_duration_since(item.registered_at) <= PENDING_TURN_TTL);
        !list.is_empty()
    });
}

fn enforce_limit(map: &mut HashMap<String, Vec<PendingTurn>>) {
    let total: usize = map.values().map(Vec::len).sum();
    if total <= MAX_PENDING_TURNS {
        return;
    }
    let mut oldest: Option<(String, usize, Instant)> = None;
    for (tid, list) in map.iter() {
        for (idx, item) in list.iter().enumerate() {
            if oldest
                .as_ref()
                .is_none_or(|(_, _, ts)| item.registered_at < *ts)
            {
                oldest = Some((tid.clone(), idx, item.registered_at));
            }
        }
    }
    if let Some((tid, idx, _)) = oldest
        && let Some(list) = map.get_mut(&tid)
    {
        list.remove(idx);
        if list.is_empty() {
            map.remove(&tid);
        }
    }
}

fn infer_backend(payload: &Value) -> String {
    if let Some(backend) = payload["backend"].as_str()
        && matches!(backend, "codex" | "claude" | "antigravity")
    {
        return backend.to_owned();
    }
    if let Some(instance) = payload["instanceId"].as_str() {
        if instance.starts_with("claude:") {
            return "claude".to_owned();
        }
        if instance.starts_with("antigravity:") {
            return "antigravity".to_owned();
        }
        if instance.starts_with("codex:") {
            return "codex".to_owned();
        }
    }
    if let Some(id) = payload["threadId"].as_str() {
        if crate::claude::Claude::owns_id(id) {
            return "claude".to_owned();
        }
        if crate::antigravity::Antigravity::owns_id(id) {
            return "antigravity".to_owned();
        }
    }
    "codex".to_owned()
}

fn duration_ms(duration: Duration) -> u64 {
    micros_to_ms(duration.as_micros())
}

fn micros_to_ms(micros: u128) -> u64 {
    ((micros + 500) / 1000).min(MAX_DURATION_MS as u128) as u64
}

fn truncate_token(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

const TIMING_TOKEN_EXTRA: &[u8] = b"-_:.@/";

fn bounded_u64(value: &Value, max: u64) -> Option<u64> {
    value.as_u64().filter(|v| *v <= max)
}

fn sanitize_client_report(
    payload: &Value,
    device: &Device,
    desktop_channel: bool,
) -> Result<Value, ApiError> {
    let Some(obj) = payload.as_object() else {
        return Err(ApiError::new(400, "发送耗时上报格式无效"));
    };
    let request_id = obj
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 100, false, TIMING_TOKEN_EXTRA))
        .ok_or_else(|| ApiError::new(400, "缺少有效的 requestId"))?;
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .filter(|s| is_tracked_action(s))
        .ok_or_else(|| ApiError::new(400, "发送动作类型无效"))?;
    let backend = obj
        .get("backend")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "codex" | "claude" | "antigravity"))
        .ok_or_else(|| ApiError::new(400, "会话后端类型无效"))?;
    let outcome = obj
        .get("outcome")
        .and_then(Value::as_str)
        .filter(|s| {
            matches!(
                *s,
                "completed" | "queued" | "pending" | "unknown" | "failed" | "aborted"
            )
        })
        .unwrap_or("unknown");

    let mut detail = Map::new();
    detail.insert("requestId".into(), json!(request_id));
    detail.insert("action".into(), json!(action));
    detail.insert("backend".into(), json!(backend));
    detail.insert("deviceId".into(), json!(device.id));
    detail.insert("desktopChannel".into(), json!(desktop_channel));
    detail.insert("outcome".into(), json!(outcome));

    if let Some(surface) = obj
        .get("clientSurface")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "desktop" | "android" | "web"))
    {
        detail.insert("clientSurface".into(), json!(surface));
    }
    if let Some(instance_id) = obj
        .get("instanceId")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 160, false, TIMING_TOKEN_EXTRA))
    {
        detail.insert("instanceId".into(), json!(instance_id));
    }
    if let Some(thread_id) = obj
        .get("threadId")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 160, false, TIMING_TOKEN_EXTRA))
    {
        detail.insert("threadId".into(), json!(thread_id));
    }
    if let Some(turn_id) = obj
        .get("turnId")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 160, false, TIMING_TOKEN_EXTRA))
    {
        detail.insert("turnId".into(), json!(turn_id));
    }
    for field in ["messageId", "clientUserMessageId"] {
        if let Some(value) = obj
            .get(field)
            .and_then(Value::as_str)
            .filter(|s| elves_core::is_ascii_token(s, 160, false, TIMING_TOKEN_EXTRA))
        {
            detail.insert(field.into(), json!(value));
        }
    }
    if let Some(phase) = obj
        .get("reportPhase")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "started" | "receipt" | "rendered" | "expired"))
    {
        detail.insert("reportPhase".into(), json!(phase));
    }
    if let Some(target) = obj
        .get("visualTarget")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "message" | "queue"))
    {
        detail.insert("visualTarget".into(), json!(target));
    }
    if let Some(model) = obj
        .get("model")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 128, false, TIMING_TOKEN_EXTRA))
    {
        detail.insert("model".into(), json!(model));
    }
    if let Some(effort) = obj
        .get("reasoningEffort")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 64, false, TIMING_TOKEN_EXTRA))
    {
        detail.insert("reasoningEffort".into(), json!(effort));
    }
    if let Some(mode) = obj
        .get("permissionMode")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 64, false, TIMING_TOKEN_EXTRA))
    {
        detail.insert("permissionMode".into(), json!(mode));
    }
    for (field, max) in [
        ("promptChars", 1_000_000u64),
        ("imageCount", 128u64),
        ("fileCount", 512u64),
        ("errorCode", 999u64),
        ("totalToAcceptedMs", MAX_DURATION_MS),
        ("totalToVisibleMs", MAX_DURATION_MS),
        ("totalToRenderedMs", MAX_DURATION_MS),
        ("totalToQueueRemovedMs", MAX_DURATION_MS),
        ("elapsedMs", MAX_DURATION_MS),
    ] {
        if let Some(v) = obj.get(field).and_then(|val| bounded_u64(val, max)) {
            detail.insert(field.into(), json!(v));
        }
    }
    if let Some(raw_stages) = obj.get("stages").and_then(Value::as_object) {
        let mut stages = Map::new();
        for allowed in [
            "precheckMs",
            "projectTrustMs",
            "receiptPersistMs",
            "requestMs",
            "postSyncMs",
            "renderMs",
            "queueRenderMs",
        ] {
            if let Some(v) = raw_stages
                .get(allowed)
                .and_then(|val| bounded_u64(val, MAX_DURATION_MS))
            {
                stages.insert(allowed.into(), json!(v));
            }
        }
        detail.insert("stages".into(), Value::Object(stages));
    }
    Ok(Value::Object(detail))
}

/// 用户要求增加日志便于排查“新建会话/发送点击无效果”：
/// 仅提取 HTTP `/api/action/*` 前置拒绝时所需的纯元数据摘要，严禁拷贝正文、路径或凭据。
#[derive(Debug, Clone, Default)]
pub(crate) struct HttpActionMeta {
    pub(crate) backend: Option<&'static str>,
    pub(crate) instance_id: Option<String>,
    pub(crate) has_project_id: bool,
    pub(crate) has_thread_id: bool,
    pub(crate) goal_mode: bool,
    pub(crate) prompt_chars: u64,
    pub(crate) image_count: u64,
    pub(crate) file_count: u64,
    pub(crate) quote_count: u64,
}

impl HttpActionMeta {
    pub(crate) fn from_payload(payload: &Value) -> Self {
        let Some(obj) = payload.as_object() else {
            return Self::default();
        };
        let backend = match obj.get("backend").and_then(Value::as_str) {
            Some("codex") => Some("codex"),
            Some("claude") => Some("claude"),
            Some("antigravity") => Some("antigravity"),
            _ => None,
        };
        let instance_id = obj
            .get("instanceId")
            .and_then(Value::as_str)
            .filter(|s| elves_core::is_ascii_token(s, 160, false, TIMING_TOKEN_EXTRA))
            .map(str::to_owned);
        let has_project_id = obj
            .get("projectId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        let has_thread_id = obj
            .get("threadId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        let goal_mode = obj
            .get("goalMode")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let prompt_chars = obj
            .get("prompt")
            .and_then(Value::as_str)
            .map(|s| s.chars().count().min(1_000_000) as u64)
            .unwrap_or(0);
        let array_len = |key: &str| {
            obj.get(key)
                .and_then(Value::as_array)
                .map(|a| a.len().min(1024) as u64)
                .unwrap_or(0)
        };
        Self {
            backend,
            instance_id,
            has_project_id,
            has_thread_id,
            goal_mode,
            prompt_chars,
            image_count: array_len("images"),
            file_count: array_len("files"),
            quote_count: array_len("quotes"),
        }
    }
}

fn sanitize_safe_reason(value: &str, max_chars: usize) -> String {
    value
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_owned()
}

pub(crate) fn log_http_action_rejected(
    logger: &diagnostic_log::DiagnosticLogger,
    action: &str,
    err: &ApiError,
    meta: &HttpActionMeta,
    device_id: Option<&str>,
    idempotency_key: Option<&str>,
    desktop_channel: bool,
) {
    if !is_submit_diagnostic_action(action) {
        return;
    }
    let mut detail = Map::new();
    detail.insert("action".into(), json!(action));
    detail.insert("httpStatus".into(), json!(err.status_code()));
    if let Some(code) = err.error_code() {
        detail.insert("errorCode".into(), json!(code));
    }
    let reason = sanitize_safe_reason(&err.message, 240);
    if !reason.is_empty() {
        detail.insert("reason".into(), json!(reason));
    }
    detail.insert("desktopChannel".into(), json!(desktop_channel));
    detail.insert("authFailed".into(), json!(device_id.is_none()));
    if let Some(dev) = device_id {
        detail.insert("deviceId".into(), json!(dev));
    }
    let valid_req_id =
        idempotency_key.filter(|s| elves_core::is_ascii_token(s, 100, false, TIMING_TOKEN_EXTRA));
    detail.insert("hasIdempotencyKey".into(), json!(valid_req_id.is_some()));
    if let Some(req_id) = valid_req_id {
        detail.insert("requestId".into(), json!(req_id));
    }
    if let Some(backend) = meta.backend {
        detail.insert("backend".into(), json!(backend));
    }
    if let Some(instance_id) = &meta.instance_id {
        detail.insert("instanceId".into(), json!(instance_id));
    }
    detail.insert("hasProjectId".into(), json!(meta.has_project_id));
    detail.insert("hasThreadId".into(), json!(meta.has_thread_id));
    detail.insert("goalMode".into(), json!(meta.goal_mode));
    detail.insert("promptChars".into(), json!(meta.prompt_chars));
    detail.insert("imageCount".into(), json!(meta.image_count));
    detail.insert("fileCount".into(), json!(meta.file_count));
    detail.insert("quoteCount".into(), json!(meta.quote_count));
    let _ = logger.append("send_timing.http_rejected", Value::Object(detail));
}

fn sanitize_client_blocked_report(
    payload: &Value,
    device: &Device,
    desktop_channel: bool,
) -> Result<Value, ApiError> {
    let Some(obj) = payload.as_object() else {
        return Err(ApiError::new(400, "发送拦截上报格式无效"));
    };
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .filter(|s| is_submit_diagnostic_action(s))
        .ok_or_else(|| ApiError::new(400, "发送动作类型无效"))?;
    let backend = obj
        .get("backend")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "codex" | "claude" | "antigravity" | "unknown"))
        .ok_or_else(|| ApiError::new(400, "会话后端类型无效"))?;
    let stage = obj
        .get("stage")
        .and_then(Value::as_str)
        .filter(|s| {
            matches!(
                *s,
                "toolbar_click"
                    | "form_submit"
                    | "composer_submit"
                    | "root_submit"
                    | "submit_controller"
            )
        })
        .ok_or_else(|| ApiError::new(400, "发送拦截阶段无效"))?;
    let reason_code = obj
        .get("reasonCode")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 80, false, TIMING_TOKEN_EXTRA))
        .ok_or_else(|| ApiError::new(400, "缺少有效的拦截原因码"))?;

    let mut detail = Map::new();
    detail.insert("action".into(), json!(action));
    detail.insert("backend".into(), json!(backend));
    detail.insert("stage".into(), json!(stage));
    detail.insert("reasonCode".into(), json!(reason_code));
    detail.insert("deviceId".into(), json!(device.id));
    detail.insert("desktopChannel".into(), json!(desktop_channel));

    if let Some(surface) = obj
        .get("clientSurface")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "desktop" | "android" | "web"))
    {
        detail.insert("clientSurface".into(), json!(surface));
    }
    for (field, max_len) in [
        ("requestId", 100usize),
        ("instanceId", 160usize),
        ("threadId", 160usize),
        ("blockedBy", 64usize),
    ] {
        if let Some(value) = obj
            .get(field)
            .and_then(Value::as_str)
            .filter(|s| elves_core::is_ascii_token(s, max_len, false, TIMING_TOKEN_EXTRA))
        {
            detail.insert(field.into(), json!(value));
        }
    }
    for field in [
        "creating",
        "hasProjectId",
        "hasSubmittableContent",
        "connected",
        "activeConnected",
        "backendConnected",
        "transportConnected",
        "sending",
        "submittingSync",
        "disabled",
        "isPromptDisabled",
        "readOnly",
        "hasPendingReceipt",
        "hasInFlightOwner",
        "activityBusy",
        "activityStopping",
        "targetChanged",
        "silent",
    ] {
        if let Some(value) = obj.get(field).and_then(Value::as_bool) {
            detail.insert(field.into(), json!(value));
        }
    }
    for (field, max) in [
        ("promptChars", 1_000_000u64),
        ("imageCount", 128u64),
        ("fileCount", 512u64),
        ("quoteCount", 128u64),
    ] {
        if let Some(value) = obj.get(field).and_then(|val| bounded_u64(val, max)) {
            detail.insert(field.into(), json!(value));
        }
    }
    if let Some(raw_reason) = obj.get("reason").and_then(Value::as_str) {
        let reason = sanitize_safe_reason(raw_reason, 240);
        if !reason.is_empty() {
            detail.insert("reason".into(), json!(reason));
        }
    }
    Ok(Value::Object(detail))
}

const FRAME_VERSION_TOKEN_EXTRA: &[u8] = b"-_:.+/";
const FRAME_BACKEND_TOKEN_EXTRA: &[u8] = b"-_:";
const MAX_FRAME_COUNT: u64 = 10_000_000;

struct SanitizedFrameMetricsReport<'a> {
    version: &'a str,
    client: &'static str,
    scene: &'static str,
    backend: &'a str,
    total_frames: u64,
    dropped_frames: u64,
    dropped_ratio: f64,
    max_pause_ms: f64,
}

impl SanitizedFrameMetricsReport<'_> {
    fn into_value(self) -> Value {
        let mut detail = Map::with_capacity(8);
        detail.insert("version".into(), json!(self.version));
        detail.insert("client".into(), json!(self.client));
        detail.insert("scene".into(), json!(self.scene));
        detail.insert("backend".into(), json!(self.backend));
        detail.insert("totalFrames".into(), json!(self.total_frames));
        detail.insert("droppedFrames".into(), json!(self.dropped_frames));
        detail.insert("droppedRatio".into(), json!(self.dropped_ratio));
        detail.insert("maxPauseMs".into(), json!(self.max_pause_ms));
        Value::Object(detail)
    }
}

fn bounded_frame_u64(value: &Value, max: u64) -> Option<u64> {
    if let Some(v) = value.as_u64() {
        return (v <= max).then_some(v);
    }
    let f = value.as_f64()?;
    if !f.is_finite() || f < 0.0 || f.fract() != 0.0 || f > max as f64 {
        return None;
    }
    Some(f as u64)
}

/// 阶段 4 · 4-5 真机帧率诊断白名单清洗：
/// 严格仅保留 8 个统计字段（version/client/scene/backend/totalFrames/droppedFrames/droppedRatio/maxPauseMs），
/// 100% 剥离任何消息文本、标题、会话 ID、工作目录路径、设备或用户隐私字段。
fn sanitize_frame_metrics_report(
    payload: &Value,
    _device: &Device,
    _desktop_channel: bool,
) -> Result<Value, ApiError> {
    let Some(obj) = payload.as_object() else {
        return Err(ApiError::new(400, "帧率诊断上报格式无效"));
    };
    let raw_version = obj
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unknown"));
    let version = match raw_version {
        Some(v) => {
            if !elves_core::is_ascii_token(v, 64, false, FRAME_VERSION_TOKEN_EXTRA) {
                return Err(ApiError::new(400, "帧率上报缺少有效版本号"));
            }
            v
        }
        None => env!("CARGO_PKG_VERSION"),
    };
    let client = match obj.get("client").and_then(Value::as_str) {
        Some("desktop") => "desktop",
        Some("web") => "web",
        Some("pwa") => "pwa",
        Some("android") => "android",
        _ => return Err(ApiError::new(400, "帧率上报客户端类型无效")),
    };
    let scene = match obj.get("scene").and_then(Value::as_str) {
        Some("stream") => "stream",
        Some("switch_thread") => "switch_thread",
        Some("toggle_panel") => "toggle_panel",
        _ => return Err(ApiError::new(400, "帧率上报场景类型无效")),
    };
    let backend = obj
        .get("backend")
        .and_then(Value::as_str)
        .filter(|s| elves_core::is_ascii_token(s, 32, false, FRAME_BACKEND_TOKEN_EXTRA))
        .ok_or_else(|| ApiError::new(400, "帧率上报后端标识无效"))?;
    let total_frames = obj
        .get("totalFrames")
        .and_then(|val| bounded_frame_u64(val, MAX_FRAME_COUNT))
        .ok_or_else(|| ApiError::new(400, "帧率上报总帧数无效"))?;
    let dropped_frames = obj
        .get("droppedFrames")
        .and_then(|val| bounded_frame_u64(val, total_frames))
        .ok_or_else(|| ApiError::new(400, "帧率上报掉帧数无效"))?;
    let raw_ratio = obj
        .get("droppedRatio")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
        .ok_or_else(|| ApiError::new(400, "帧率上报掉帧比例无效"))?;
    let raw_pause = obj
        .get("maxPauseMs")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .ok_or_else(|| ApiError::new(400, "帧率上报最大停顿耗时无效"))?;

    let report = SanitizedFrameMetricsReport {
        version,
        client,
        scene,
        backend,
        total_frames,
        dropped_frames,
        dropped_ratio: (raw_ratio * 10_000.0).round() / 10_000.0,
        max_pause_ms: (raw_pause.min(MAX_DURATION_MS as f64) * 100.0).round() / 100.0,
    };
    Ok(report.into_value())
}

/// 轻量前端发送耗时、发前拦截与真机帧率上报路由：仅接受白名单统计字段，写入同一诊断日志 `elves.log`。
pub(crate) async fn report(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let device = authorized(&state, &headers).await?;
    if state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    let event_kind = payload.get("event").and_then(Value::as_str);
    let (event_name, detail) = if event_kind == Some("client_blocked") {
        (
            "send_timing.client_blocked",
            sanitize_client_blocked_report(&payload, &device, state.desktop)?,
        )
    } else if event_kind == Some("frame_metrics") {
        (
            "send_timing.frame_metrics",
            sanitize_frame_metrics_report(&payload, &device, state.desktop)?,
        )
    } else {
        (
            "send_timing.client",
            sanitize_client_report(&payload, &device, state.desktop)?,
        )
    };
    let _ = state
        .controller
        .diagnostic_logger()
        .append(event_name, detail);
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoints_emit_only_identity_changes_but_always_keep_request_phase_and_time() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("delta.jsonl");
        let timing = Collector::new_with_logger(
            "delta-request".into(),
            "steerQueued".into(),
            "device".into(),
            true,
            &json!({"backend":"antigravity","threadId":"thread","messageId":"queued"}),
            Instant::now(),
            diagnostic_log::DiagnosticLogger::with_path(path.clone()),
        );
        timing.checkpoint("received", json!({}));
        timing.checkpoint("unchanged", json!({"polls":2,"prompt":"never-log-this"}));
        timing.set_turn_id("turn-2");
        timing.set_native_session_id("native-1");
        timing.mark_dispatched();
        timing.checkpoint("changed", json!({}));
        timing.checkpoint("changed", json!({}));
        let raw = std::fs::read_to_string(path).unwrap();
        let rows: Vec<Value> = raw
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["detail"].clone())
            .collect();
        assert_eq!(rows.len(), 3);
        for row in &rows {
            assert_eq!(row["requestId"], "delta-request");
            assert!(row["phase"].is_string() && row["sinceRequestStartMs"].is_u64());
        }
        assert_eq!(rows[0]["backend"], "antigravity");
        assert!(rows[1].get("backend").is_none() && rows[1].get("threadId").is_none());
        assert_eq!(rows[1]["polls"], 2);
        assert_eq!(rows[2]["turnId"], "turn-2");
        assert_eq!(rows[2]["nativeSessionId"], "native-1");
        assert!(rows[2]["sinceDispatchMs"].is_u64());
        assert!(rows[2].get("messageId").is_none());
        assert!(!raw.contains("never-log-this"));
    }

    #[tokio::test]
    async fn collector_records_nested_stages_and_first_output_without_sensitive_prompt() {
        let temp = tempfile::tempdir().expect("tempdir");
        let log_path = temp.path().join("send-timing.log");
        let logger = diagnostic_log::DiagnosticLogger::with_path(log_path.clone());

        let tracker = FirstOutputTracker::with_logger(logger.clone());
        let collector = Collector::new_with_logger(
            "req-timing-1".into(),
            "send".into(),
            "dev-1".into(),
            true,
            &json!({
                "threadId": "antigravity-sess-1",
                "instanceId": "antigravity:local",
                "prompt": "秘密正文内容绝不能出现在日志中",
                "model": "gemini-2.5-pro",
                "reasoningEffort": "high",
                "images": [{}],
            }),
            Instant::now(),
            logger,
        );
        scope(collector.clone(), async {
            {
                let _g = stage("agyEnsureRuntimeMs");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            set_cold_start(true);
            set_confirm_by("first_event");
            set_turn_id("agy-turn-1");
            tracker.register_current("antigravity-sess-1", Some("agy-turn-1"));
            tracker.bind_turn_and_accepted(
                "antigravity-sess-1",
                "req-timing-1",
                Some("agy-turn-1"),
            );
            collector.checkpoint(
                "agy_prompt_written",
                json!({
                    "rpcId":7,"ok":true,"prompt":"秘密正文内容","path":"C:/private/input.png"
                }),
            );
            collector.checkpoint("agy_prompt_written", json!({"rpcId":7,"ok":true}));
        })
        .await;
        collector.absorb_response(
            "completed",
            Some(&json!({"ok": true, "threadId": "antigravity-sess-1", "turnId": "agy-turn-1"})),
            None,
        );
        collector.emit();

        // userMessage 与 contextCompaction 不应提前触发首输出统计。
        tracker.observe(&json!({
            "method": "item/started",
            "params": {
                "threadId": "antigravity-sess-1",
                "turnId": "agy-turn-1",
                "item": { "type": "userMessage" }
            }
        }));
        tracker.observe(&json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "antigravity-sess-1",
                "turnId": "agy-turn-1",
                "delta": "hello"
            }
        }));
        // 同一轮后续 delta 不重复记第二条 first_output。
        tracker.observe(&json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "antigravity-sess-1",
                "turnId": "agy-turn-1",
                "delta": " world"
            }
        }));

        let raw = std::fs::read_to_string(&log_path).expect("read diagnostic log");

        assert!(!raw.contains("秘密正文内容"), "日志中严禁写入用户正文");
        let records: Vec<Value> = raw
            .lines()
            .map(|line| serde_json::from_str(line).expect("valid json line"))
            .collect();
        assert_eq!(records.len(), 3);
        assert_eq!(records[0]["event"], "send_timing.checkpoint");
        assert_eq!(records[0]["detail"]["rpcId"], 7);
        assert!(records[0]["detail"].get("prompt").is_none());
        assert!(records[0]["detail"].get("path").is_none());
        let records = &records[1..];
        assert_eq!(records[0]["event"], "send_timing.backend");
        assert_eq!(records[0]["detail"]["requestId"], "req-timing-1");
        assert_eq!(records[0]["detail"]["backend"], "antigravity");
        assert_eq!(records[0]["detail"]["coldStart"], true);
        assert_eq!(records[0]["detail"]["confirmBy"], "first_event");
        assert_eq!(records[0]["detail"]["imageCount"], 1);
        assert_eq!(records[0]["detail"]["promptChars"], 15);
        assert!(
            records[0]["detail"]["stages"]["agyEnsureRuntimeMs"]
                .as_u64()
                .unwrap()
                >= 4
        );

        assert_eq!(records[1]["event"], "send_timing.first_output");
        assert_eq!(records[1]["detail"]["requestId"], "req-timing-1");
        assert_eq!(
            records[1]["detail"]["firstEventMethod"],
            "item/agentMessage/delta"
        );
        assert!(records[1]["detail"]["sinceDispatchMs"].as_u64().is_some());
    }

    #[test]
    fn sanitize_client_report_drops_unknown_fields_and_rejects_invalid_ids() {
        let device = Device {
            id: "dev-client".into(),
            name: "Desktop".into(),
            token_hash: String::new(),
            created_at_ms: 0,
            expires_at_ms: 0,
            last_seen_at_ms: 0,
            key_id: String::new(),
            public_origin: None,
            client_id_hash: String::new(),
        };
        let sanitized = sanitize_client_report(
            &json!({
                "requestId": "req-123",
                "action": "steerQueued",
                "backend": "claude",
                "instanceId": "claude:Ubuntu:root",
                "threadId": "claude-abc",
                "outcome": "completed",
                "clientSurface": "desktop",
                "prompt": "严禁透传的正文",
                "totalToAcceptedMs": 412,
                "totalToVisibleMs": 456,
                "totalToRenderedMs": 444,
                "totalToQueueRemovedMs": 430,
                "reportPhase": "rendered",
                "messageId": "queue-123",
                "stages": {
                    "precheckMs": 12,
                    "receiptPersistMs": 8,
                    "requestMs": 390,
                    "postSyncMs": 44,
                    "renderMs": 4,
                    "maliciousStage": 999
                }
            }),
            &device,
            true,
        )
        .expect("valid report");
        assert!(sanitized.get("prompt").is_none());
        assert!(sanitized["stages"].get("maliciousStage").is_none());
        assert_eq!(sanitized["stages"]["requestMs"], 390);
        assert_eq!(sanitized["deviceId"], "dev-client");
        assert_eq!(sanitized["action"], "steerQueued");
        assert_eq!(sanitized["reportPhase"], "rendered");
        assert_eq!(sanitized["totalToQueueRemovedMs"], 430);
        assert_eq!(sanitized["totalToRenderedMs"], 444);
        assert_eq!(sanitized["stages"]["renderMs"], 4);

        assert!(
            sanitize_client_report(
                &json!({"requestId": "bad id with space", "action": "send", "backend": "codex"}),
                &device,
                true
            )
            .is_err()
        );
    }

    #[test]
    fn sanitize_client_blocked_report_keeps_whitelist_and_drops_sensitive_fields() {
        let device = Device {
            id: "dev-blocked".into(),
            name: "Desktop".into(),
            token_hash: String::new(),
            created_at_ms: 0,
            expires_at_ms: 0,
            last_seen_at_ms: 0,
            key_id: String::new(),
            public_origin: None,
            client_id_hash: String::new(),
        };
        let sanitized = sanitize_client_blocked_report(
            &json!({
                "event": "client_blocked",
                "action": "create",
                "backend": "antigravity",
                "stage": "submit_controller",
                "reasonCode": "post_preload_pending_receipt",
                "clientSurface": "desktop",
                "instanceId": "antigravity:local",
                "creating": true,
                "hasProjectId": false,
                "hasPendingReceipt": true,
                "silent": true,
                "promptChars": 42,
                "imageCount": 1,
                "fileCount": 0,
                "quoteCount": 2,
                "reason": "预读后\n待确认",
                "prompt": "严禁落盘的用户正文",
                "text": "严禁落盘的草稿",
                "path": "C:/secret/file.txt"
            }),
            &device,
            true,
        )
        .expect("valid blocked report");
        assert!(sanitized.get("prompt").is_none());
        assert!(sanitized.get("text").is_none());
        assert!(sanitized.get("path").is_none());
        assert_eq!(sanitized["action"], "create");
        assert_eq!(sanitized["stage"], "submit_controller");
        assert_eq!(sanitized["reasonCode"], "post_preload_pending_receipt");
        assert_eq!(sanitized["creating"], true);
        assert_eq!(sanitized["silent"], true);
        assert_eq!(sanitized["deviceId"], "dev-blocked");
        assert_eq!(sanitized["reason"], "预读后 待确认");

        assert!(
            sanitize_client_blocked_report(
                &json!({"action": "rename", "backend": "codex", "stage": "root_submit", "reasonCode": "offline"}),
                &device,
                true
            )
            .is_err()
        );
        assert!(
            sanitize_client_blocked_report(
                &json!({"action": "create", "backend": "codex", "stage": "unknown_stage", "reasonCode": "offline"}),
                &device,
                true
            )
            .is_err()
        );
    }

    #[test]
    fn log_http_action_rejected_writes_metadata_without_prompt_or_token() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("http-rejected.jsonl");
        let logger = diagnostic_log::DiagnosticLogger::with_path(path.clone());
        let meta = HttpActionMeta::from_payload(&json!({
            "backend": "codex",
            "instanceId": "codex:local",
            "projectId": "proj-1",
            "prompt": "绝不能写入日志的秘密消息",
            "images": [{"url": "data:image/png;base64,secret"}],
            "quotes": [{"id": "q1"}]
        }));
        log_http_action_rejected(
            &logger,
            "create",
            &ApiError::new(400, "消息不能为空或超过 128 KiB"),
            &meta,
            Some("dev-1"),
            Some("req-create-1"),
            true,
        );
        log_http_action_rejected(
            &logger,
            "create",
            &ApiError::device_unauthorized("未授权"),
            &meta,
            None,
            Some("bad key with space"),
            false,
        );
        // 非发送类操作不写入 http_rejected，避免日志噪音。
        log_http_action_rejected(
            &logger,
            "rename",
            &ApiError::new(400, "标题无效"),
            &meta,
            Some("dev-1"),
            None,
            true,
        );
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("绝不能写入日志的秘密消息"));
        assert!(!raw.contains("data:image/png;base64,secret"));
        assert!(!raw.contains("bad key with space"));
        let rows: Vec<Value> = raw
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["event"], "send_timing.http_rejected");
        assert_eq!(rows[0]["detail"]["action"], "create");
        assert_eq!(rows[0]["detail"]["httpStatus"], 400);
        assert_eq!(rows[0]["detail"]["authFailed"], false);
        assert_eq!(rows[0]["detail"]["deviceId"], "dev-1");
        assert_eq!(rows[0]["detail"]["requestId"], "req-create-1");
        assert_eq!(rows[0]["detail"]["hasProjectId"], true);
        assert_eq!(rows[0]["detail"]["imageCount"], 1);
        assert_eq!(rows[0]["detail"]["quoteCount"], 1);
        assert_eq!(rows[1]["detail"]["httpStatus"], 401);
        assert_eq!(rows[1]["detail"]["authFailed"], true);
        assert!(rows[1]["detail"].get("deviceId").is_none());
        assert_eq!(rows[1]["detail"]["hasIdempotencyKey"], false);
    }

    #[test]
    fn sanitize_frame_metrics_report_enforces_strict_whitelist_and_strips_private_fields() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("frame-metrics.jsonl");
        let logger = diagnostic_log::DiagnosticLogger::with_path(path.clone());
        let device = Device {
            id: "dev-private-should-not-leak".into(),
            name: "PrivateUserPC".into(),
            token_hash: String::new(),
            created_at_ms: 0,
            expires_at_ms: 0,
            last_seen_at_ms: 0,
            key_id: String::new(),
            public_origin: None,
            client_id_hash: String::new(),
        };

        let sanitized = sanitize_frame_metrics_report(
            &json!({
                "event": "frame_metrics",
                "version": "1.9.0-stage4",
                "client": "desktop",
                "scene": "stream",
                "backend": "antigravity",
                "totalFrames": 240,
                "droppedFrames": 6,
                "droppedRatio": 0.025,
                "maxPauseMs": 31.45,
                "title": "私密会话标题绝不落盘",
                "text": "私密消息正文绝不落盘",
                "prompt": "私密提问原文绝不落盘",
                "cwd": "E:/private/repo/secret",
                "threadId": "th-private-session-999",
                "path": "C:/Users/alice/secret.md",
                "username": "alice_secret_user"
            }),
            &device,
            true,
        )
        .expect("valid frame_metrics payload");

        logger
            .append("send_timing.frame_metrics", sanitized.clone())
            .expect("append frame_metrics");
        let raw = std::fs::read_to_string(&path).unwrap();
        for forbidden in [
            "私密会话标题绝不落盘",
            "私密消息正文绝不落盘",
            "私密提问原文绝不落盘",
            "E:/private/repo/secret",
            "th-private-session-999",
            "C:/Users/alice/secret.md",
            "alice_secret_user",
            "dev-private-should-not-leak",
            "PrivateUserPC",
        ] {
            assert!(
                !raw.contains(forbidden),
                "frame_metrics 日志严禁包含隐私值: {forbidden}"
            );
        }

        let obj = sanitized.as_object().expect("object");
        assert_eq!(obj.len(), 8);
        assert_eq!(sanitized["version"], "1.9.0-stage4");
        assert_eq!(sanitized["client"], "desktop");
        assert_eq!(sanitized["scene"], "stream");
        assert_eq!(sanitized["backend"], "antigravity");
        assert_eq!(sanitized["totalFrames"], 240);
        assert_eq!(sanitized["droppedFrames"], 6);
        assert_eq!(sanitized["droppedRatio"], 0.025);
        assert_eq!(sanitized["maxPauseMs"], 31.45);

        let err_client = sanitize_frame_metrics_report(
            &json!({
                "event": "frame_metrics",
                "version": "1.9.0",
                "client": "ios",
                "scene": "stream",
                "backend": "codex",
                "totalFrames": 60,
                "droppedFrames": 0,
                "droppedRatio": 0.0,
                "maxPauseMs": 16.7
            }),
            &device,
            false,
        )
        .expect_err("invalid client must return 400");
        assert_eq!(err_client.status_code(), 400);

        let err_scene = sanitize_frame_metrics_report(
            &json!({
                "event": "frame_metrics",
                "version": "1.9.0",
                "client": "pwa",
                "scene": "free_scroll",
                "backend": "claude",
                "totalFrames": 60,
                "droppedFrames": 0,
                "droppedRatio": 0.0,
                "maxPauseMs": 16.7
            }),
            &device,
            false,
        )
        .expect_err("invalid scene must return 400");
        assert_eq!(err_scene.status_code(), 400);

        let fallback_version = sanitize_frame_metrics_report(
            &json!({
                "event": "frame_metrics",
                "version": "unknown",
                "client": "desktop",
                "scene": "stream",
                "backend": "codex",
                "totalFrames": 60,
                "droppedFrames": 0,
                "droppedRatio": 0.0,
                "maxPauseMs": 16.7
            }),
            &device,
            true,
        )
        .expect("unknown version should fall back to real crate version");
        assert_eq!(fallback_version["version"], env!("CARGO_PKG_VERSION"));
        assert_ne!(fallback_version["version"], "1.9.0");

        let err_dropped = sanitize_frame_metrics_report(
            &json!({
                "event": "frame_metrics",
                "version": "1.9.0",
                "client": "android",
                "scene": "switch_thread",
                "backend": "codex",
                "totalFrames": 10,
                "droppedFrames": 11,
                "droppedRatio": 0.5,
                "maxPauseMs": 20.0
            }),
            &device,
            false,
        )
        .expect_err("droppedFrames > totalFrames must return 400");
        assert_eq!(err_dropped.status_code(), 400);
    }
}
