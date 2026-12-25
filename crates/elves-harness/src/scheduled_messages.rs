//! 已有会话的一次性定时消息：独立保存，到期后复用普通 send 流程。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::{ApiError, HarnessAuthorization, HarnessController};

const MAX_MESSAGES: usize = 256;
const MAX_PROMPT_BYTES: usize = 128 * 1024;
// 定时消息可带图片和文件（正文内联保存），而每次状态变化都整份重写存档：总量必须有上限，
// 与其他持久化存档的单文件上限一致。新增和编辑不能继续扩大超限存档，仍允许缩小与派发状态记录。
const MAX_STORE_BYTES: usize = 64 * 1024 * 1024;
// 用户要求定时发送只允许已有会话，时间按客户端传入的用户本地时间戳保存，最多未来 24 小时。
const MAX_DELAY_MS: u64 = 24 * 60 * 60 * 1000;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScheduledMessage {
    id: String,
    thread_id: String,
    payload: Value,
    send_at_ms: u64,
    device_id: String,
    key_id: String,
    status: String,
    #[serde(default)]
    last_error: Option<String>,
    created_at_ms: u64,
    updated_at_ms: u64,
    #[serde(default)]
    dispatch_started: bool,
    #[serde(default)]
    dispatch_id: Option<String>,
    #[serde(default)]
    compact_dispatched: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    revision: u64,
    messages: Vec<ScheduledMessage>,
}

struct State {
    stored: Stored,
    load_failed: bool,
}

pub(crate) struct ScheduledMessages {
    path: PathBuf,
    state: Mutex<State>,
}

impl ScheduledMessages {
    pub(crate) fn new(directory: &Path) -> anyhow::Result<Self> {
        let path = directory.join("harness-scheduled-messages.json");
        let (stored, load_failed) = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Stored>(&bytes) {
                Ok(mut stored) => {
                    stored.messages.retain(|message| is_uuid(&message.id));
                    // 到期派发使用稳定请求 ID；重启后将未完成的调度恢复为可重试状态，
                    // execute 会复用原回执，不会重复发送已受理的普通消息。
                    for message in &mut stored.messages {
                        if message.status == "running" {
                            message.dispatch_started = true;
                            message.status = "scheduled".into();
                        }
                    }
                    (stored, false)
                }
                Err(error) => {
                    Self::log_failure(&error);
                    (Stored::default(), true)
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                (Stored::default(), false)
            }
            Err(error) => {
                Self::log_failure(&error);
                (Stored::default(), true)
            }
        };
        Ok(Self {
            path,
            state: Mutex::new(State {
                stored,
                load_failed,
            }),
        })
    }

    fn log_failure(error: impl std::fmt::Display) {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.scheduled_messages_storage_failed",
            json!({"error":format!("{error:#}")}),
        );
    }

    pub(crate) async fn snapshot(&self, thread_id: &str) -> Result<Value, ApiError> {
        let state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时消息存储暂不可用，请重启 Harness 后重试",
            ));
        }
        let mut messages = state
            .stored
            .messages
            .iter()
            .filter(|message| message.thread_id == thread_id)
            .map(public_message)
            .collect::<Vec<_>>();
        messages.sort_by_key(|message| {
            (
                message["sendAtMs"].as_u64().unwrap_or(u64::MAX),
                message["createdAtMs"].as_u64().unwrap_or(u64::MAX),
            )
        });
        let pending = state
            .stored
            .messages
            .iter()
            .filter(|message| {
                message.thread_id == thread_id
                    && message.status == "scheduled"
                    && !message.dispatch_started
            })
            .collect::<Vec<_>>();
        let summary = json!({"count":pending.len(),"nextSendAtMs":pending.iter().map(|message| message.send_at_ms).min()});
        Ok(
            json!({"ok":true,"threadId":thread_id,"messages":messages,"summary":summary,
            "revision":state.stored.revision}),
        )
    }

    pub(crate) async fn annotate_sidebar(&self, sidebar: &mut Value) {
        self.annotate_response("sidebar", sidebar).await;
    }

    pub(crate) async fn annotate_response(&self, action: &str, sidebar: &mut Value) {
        let state = self.state.lock().await;
        let mut summaries: HashMap<String, (usize, u64)> = HashMap::new();
        // 用户要求会话列表显示已保存的待定时发送：只统计尚未派发的记录，不含草稿、失败或重启后待核对的发送。
        // 只输出数量与最近时间，不把正文、附件或设备身份带进列表；三个分组使用同一份存储快照。
        for message in state
            .stored
            .messages
            .iter()
            .filter(|message| message.status == "scheduled" && !message.dispatch_started)
        {
            let summary = summaries
                .entry(message.thread_id.clone())
                .or_insert((0, message.send_at_ms));
            summary.0 += 1;
            summary.1 = summary.1.min(message.send_at_ms);
        }
        // 用户要求侧边与主会话统一六种状态；父列表只聚合已确认关联的侧边，不能把其他会话的定时消息算进来。
        if action == "sidebar" {
            let parents = sidebar["sideThreadParents"]
                .as_object()
                .map(|parents| {
                    parents
                        .iter()
                        .filter_map(|(id, parent)| {
                            parent
                                .as_str()
                                .map(|parent| (id.clone(), parent.to_owned()))
                        })
                        .collect::<HashMap<_, _>>()
                })
                .unwrap_or_default();
            for (id, own) in summaries.clone() {
                let mut current = id.clone();
                let mut visited = HashSet::from([id]);
                while let Some(parent) = parents.get(&current) {
                    if !visited.insert(parent.clone()) {
                        break;
                    }
                    let summary = summaries.entry(parent.clone()).or_insert((0, own.1));
                    summary.0 += own.0;
                    summary.1 = summary.1.min(own.1);
                    current = parent.clone();
                }
            }
        }
        let annotate = |row: &mut Value| {
            let Some(row) = row.as_object_mut() else {
                return;
            };
            let summary = row
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| summaries.get(id))
                .copied();
            row.insert(
                "scheduledMessageSummary".into(),
                if state.load_failed {
                    Value::Null
                } else {
                    json!({"count":summary.map_or(0, |value| value.0),
                    "nextSendAtMs":summary.map(|value| value.1)})
                },
            );
            row.insert(
                "scheduledMessageRevision".into(),
                json!(state.stored.revision),
            );
        };
        if action == "sidebar" {
            for key in ["recent", "pinnedThreads"] {
                for row in sidebar[key].as_array_mut().into_iter().flatten() {
                    annotate(row);
                }
            }
            for project in sidebar["projects"].as_array_mut().into_iter().flatten() {
                for row in project["threads"].as_array_mut().into_iter().flatten() {
                    annotate(row);
                }
            }
        }
        // 详情与关联列表同样带摘要，侧边无需依赖隐藏的左侧目录或先打开输入区才能显示时钟。
        if matches!(action, "thread" | "history")
            && let Some(row) = sidebar.get_mut("thread")
        {
            annotate(row);
        }
        if action == "relatedThreads" {
            for row in sidebar["sideThreads"].as_array_mut().into_iter().flatten() {
                annotate(row);
            }
        }
        // 定时存储故障不阻断会话目录；页面明确报告缺失状态，也不能把旧时钟当作仍在等待发送。
        sidebar["scheduledMessagesError"] = if state.load_failed {
            json!("定时消息存储暂不可用，无法确认待定时发送状态，请重启 Harness 后重试")
        } else {
            Value::Null
        };
    }

    pub(crate) async fn action(
        &self,
        controller: &HarnessController,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        match action {
            "createScheduledMessage" => {
                authorization.check().await?;
                let message = self.create(controller, payload, authorization).await?;
                controller.publish_event(json!({
                    "method":"remote/scheduledMessagesChanged",
                    "params":{"threadId":message.thread_id,"messageId":message.id,"reason":"created"}
                }));
                Ok(json!({"ok":true,"message":public_message(&message)}))
            }
            "cancelScheduledMessage" => {
                authorization.check().await?;
                let thread_id = thread_id(payload)?;
                let message_id = message_id(payload)?;
                self.remove(&thread_id, &message_id).await?;
                controller.publish_event(json!({
                    "method":"remote/scheduledMessagesChanged",
                    "params":{"threadId":thread_id,"messageId":message_id,"reason":"canceled"}
                }));
                Ok(json!({"ok":true,"threadId":thread_id,"messageId":message_id}))
            }
            "updateScheduledMessage" => {
                authorization.check().await?;
                let message = self
                    .update_with_controller(Some(controller), payload, authorization)
                    .await?;
                self.publish_changed(controller, &message, "updated");
                Ok(json!({"ok":true,"message":public_message(&message)}))
            }
            "withdrawScheduledMessage" => {
                authorization.check().await?;
                let message = self.withdraw(payload, authorization).await?;
                self.publish_changed(controller, &message, "withdrawn");
                Ok(
                    json!({"ok":true,"threadId":message.thread_id,"messageId":message.id,
                    "sendAtMs":message.send_at_ms,"draft":message.payload}),
                )
            }
            _ => Err(ApiError::new(404, "不支持的定时消息操作").into()),
        }
    }

    pub(crate) async fn draft_snapshot(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<Value, ApiError> {
        let (_state, message) = self
            .find_withdrawable_message(payload, authorization)
            .await?;
        // 撤回前让页面可靠保存完整原输入；即使撤回后的回执落盘中断，也不会只剩任务摘要。
        Ok(
            json!({"ok":true,"threadId":message.thread_id,"messageId":message.id,
            "sendAtMs":message.send_at_ms,"draft":message.payload}),
        )
    }

    pub(crate) async fn tick(self: &Arc<Self>, controller: &Arc<HarnessController>) {
        if controller.tunnel.is_closing()
            || !controller.auth.is_desktop_running() && !controller.tunnel.is_running()
        {
            return;
        }
        let due = self.claim_due(elves_core::now_ms()).await;
        for message in &due {
            // 页面据此显示“发送中”并停用取消：认领后消息已进入发送流程。
            self.publish_changed(controller, message, "sending");
        }
        // 用户要求定时发送不拖住后台监视循环：派发会走普通发送流程，含 Claude CLI 冷启动时要数秒到数十秒，
        // 逐条等待会让监视循环里的远程访问核对、定时任务一起延后。按会话分组并发派发，
        // 同一会话内按设置的发送时间先后串行，先到期的先进入普通发送流程。
        for group in group_by_thread(due) {
            let (store, controller) = (self.clone(), controller.clone());
            tokio::spawn(async move {
                for message in group {
                    store.dispatch(&controller, message).await;
                }
            });
        }
    }

    async fn execute_until_settled(
        controller: &Arc<HarnessController>,
        device: super::Device,
        request_id: String,
        action: &str,
        payload: Value,
    ) -> Option<Result<Value, ApiError>> {
        loop {
            let result = controller
                .execute(
                    device.clone(),
                    request_id.clone(),
                    action.into(),
                    payload.clone(),
                )
                .await;
            // execute 最多等 40 秒，超时只表示发送或压缩仍在进行（例如 CLI 冷启动较慢）；同一请求 ID 只读回
            // 原回执、不会重复派发，等到有结果再决定删除还是标记。服务关闭时保留“发送中”，重启后按原回执核对。
            if !matches!(&result, Ok(value) if value["state"] == "pending") {
                return Some(result);
            }
            if controller.tunnel.is_closing() {
                return None;
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }

    async fn mark_compact_dispatched(&self, id: &str) {
        let mut state = self.state.lock().await;
        if state.load_failed || !state.stored.messages.iter().any(|m| m.id == id) {
            return;
        }
        if let Err(error) = save_locked(&self.path, &mut state, |stored| {
            if let Some(entry) = stored.messages.iter_mut().find(|m| m.id == id) {
                entry.compact_dispatched = true;
            }
            Ok(())
        }) {
            Self::log_failure(error);
        }
    }

    async fn dispatch(
        self: &Arc<Self>,
        controller: &Arc<HarnessController>,
        message: ScheduledMessage,
    ) {
        let Some(device) = controller
            .resolve_device(&message.device_id, Some(&message.key_id))
            .await
        else {
            self.finish_error(&message.id, "error", "创建定时消息的设备授权已失效")
                .await;
            self.publish_changed(controller, &message, "failed");
            return;
        };
        let request_id = message
            .dispatch_id
            .clone()
            .unwrap_or_else(|| format!("scheduled-{}", message.id));
        // 用户要求定时发送可与上下文压缩结合：纯定时压缩到期直接执行 compact；若同时附带后续提问/附件/引用，
        // 则先触发 compact，确认受理后再串行触发普通 send，并通过 compact_dispatched 持久化保证异常恢复不重发压缩。
        let is_compact = message.payload["compact"] == true;
        let has_followup = payload_has_followup_content(&message.payload);
        if is_compact {
            let compact_request_id = if has_followup {
                format!("{request_id}-compact")
            } else {
                request_id.clone()
            };
            if !message.compact_dispatched {
                let compact_payload = build_compact_dispatch_payload(&message.payload);
                let Some(compact_res) = Self::execute_until_settled(
                    controller,
                    device.clone(),
                    compact_request_id,
                    "compact",
                    compact_payload,
                )
                .await
                else {
                    return;
                };
                match compact_outcome(compact_res) {
                    Ok(()) => {
                        if !has_followup {
                            self.remove_by_id(&message.id).await;
                            self.publish_changed(controller, &message, "triggered");
                            return;
                        }
                        self.mark_compact_dispatched(&message.id).await;
                    }
                    Err((status, reason)) => {
                        self.finish_error(&message.id, status, &reason).await;
                        self.publish_changed(controller, &message, "failed");
                        return;
                    }
                }
            } else if !has_followup {
                self.remove_by_id(&message.id).await;
                self.publish_changed(controller, &message, "triggered");
                return;
            }
        }

        let send_payload = strip_compact_flag_for_send(&message.payload);
        let Some(result) =
            Self::execute_until_settled(controller, device, request_id, "send", send_payload).await
        else {
            return;
        };
        match send_outcome(result) {
            Ok(()) => {
                self.remove_by_id(&message.id).await;
                self.publish_changed(controller, &message, "triggered");
            }
            Err((status, reason)) => {
                self.finish_error(&message.id, status, &reason).await;
                self.publish_changed(controller, &message, "failed");
            }
        }
    }

    pub(crate) async fn remove_thread(&self, thread_id: &str) {
        let mut state = self.state.lock().await;
        if state.load_failed
            || !state
                .stored
                .messages
                .iter()
                .any(|message| message.thread_id == thread_id)
        {
            return;
        }
        if let Err(error) = save_locked(&self.path, &mut state, |stored| {
            stored
                .messages
                .retain(|message| message.thread_id != thread_id);
            Ok(())
        }) {
            Self::log_failure(error);
        }
    }

    async fn create(
        &self,
        controller: &HarnessController,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<ScheduledMessage> {
        let thread_id = thread_id(payload)?;
        let now = elves_core::now_ms();
        let send_at_ms = payload["sendAtMs"]
            .as_u64()
            .ok_or_else(|| ApiError::new(400, "定时发送时间无效"))?;
        if send_at_ms <= now || send_at_ms > now.saturating_add(MAX_DELAY_MS) {
            return Err(ApiError::new(400, "定时发送只能设置在未来 24 小时内").into());
        }
        if payload["goalMode"] == true {
            return Err(ApiError::new(400, "目标模式不支持定时发送").into());
        }
        let prompt = payload["prompt"]
            .as_str()
            .ok_or_else(|| ApiError::new(400, "消息内容无效"))?;
        let is_compact = payload["compact"] == true;
        let has_attachments = payload["images"]
            .as_array()
            .is_some_and(|images| !images.is_empty())
            || payload["files"]
                .as_array()
                .is_some_and(|files| !files.is_empty())
            || super::quote_refs::has_quotes(payload);
        if (prompt.trim().is_empty() && !has_attachments && !is_compact)
            || prompt.len() > MAX_PROMPT_BYTES
        {
            return Err(ApiError::new(400, "消息不能为空或超过 128 KiB").into());
        }
        let mut parsed_quotes = if let Some(quotes) = payload.get("quotes") {
            super::quote_refs::parse_and_validate_quotes(quotes)?
        } else {
            Vec::new()
        };
        // 创建定时消息时前置校验跨项目 `@file` 与工作区引用的合法性及展开后 128 KiB 上限，
        // 避免非法跨项目路径或展开超长直到到期派发才报错；仍保存原载荷供撤回编辑与到期重解析。
        let cross = Box::pin(controller.resolve_cross_project_paths(
            payload,
            &parsed_quotes,
            authorization,
        ))
        .await?;
        let effective_prompt = if cross.has_display_paths() {
            let rewritten = super::controller_dispatch::rewrite_cross_project_mentions_in_prompt(
                prompt,
                payload,
                &cross,
                &mut parsed_quotes,
            )?;
            if rewritten.len() > MAX_PROMPT_BYTES {
                return Err(ApiError::new(400, "跨项目路径展开后消息超过 128 KiB").into());
            }
            rewritten
        } else {
            prompt.to_owned()
        };
        if !parsed_quotes.is_empty() {
            // 预检引用组装后不超 128 KiB 且不与 /goal 目标模式冲突，避免定时到期才失败。
            let guard = controller
                .quote_guard(payload, &effective_prompt, &parsed_quotes, authorization)
                .await;
            let _ = super::quote_refs::assemble_message_with_cross_project_paths(
                &effective_prompt,
                parsed_quotes,
                None,
                cross.has_display_paths().then_some(cross.display_map()),
                guard.as_ref(),
            )?;
        }
        // 用户确认方案 A（2026-12-01）：Antigravity 定时消息创建阶段前置拦截非法 /goal 控制子命令，避免到期派发才报错；
        // 临时侧边同时前置拦截 `/goal <目标>`，与实时发送边界一致。
        if thread_id.starts_with("antigravity-") {
            super::antigravity::validate_goal_control_payload(payload)?;
            if controller
                .engines
                .antigravity()
                .is_ephemeral_side(&thread_id)
            {
                super::antigravity::validate_ephemeral_side_goal_payload(payload)?;
            }
        }
        super::validate_input_images(payload)?;
        super::input_files::validate_for_device(
            payload,
            authorization.device.key_id == super::desktop::DEVICE_KEY_ID,
        )?;
        // 只核对会话仍然存在：完整详情要读历史（Claude 还要经 WSL 检查占用进程），不能为设置定时消息而加载。
        // 进行中的临时侧边会话没有可单独读取的原生记录，沿用详情接口（也能拒绝已关闭的侧边会话）。
        let agy_side_summary = controller
            .engines
            .antigravity()
            .known_side_summary(&thread_id);
        if agy_side_summary
            .as_ref()
            .is_some_and(|summary| summary["readOnly"] == true)
        {
            return Err(
                ApiError::new(409, "此侧边会话已结束或仅支持只读查看，无法创建定时消息").into(),
            );
        }
        let detail =
            controller.engines.codex().known_side(&thread_id).await || agy_side_summary.is_some();
        let response = controller
            .call_backend(
                if detail { "thread" } else { "workspaceContext" },
                json!({"threadId":thread_id}),
                authorization,
            )
            .await?;
        let found = if detail {
            &response["thread"]["id"]
        } else {
            &response["threadId"]
        };
        if found.as_str() != Some(thread_id.as_str()) {
            return Err(ApiError::new(409, "会话身份已变化，请重新打开会话").into());
        }
        if detail
            && (response["thread"]["sideThreadClosed"] == true
                || response["thread"]["sideThreadExpired"] == true
                || (response["thread"]["ephemeral"] != false
                    && response["thread"]["sideIdleReleased"] == true)
                || (response["thread"]["readOnly"] == true
                    && response["thread"]["externalWriter"] != true))
        {
            let reason = response["thread"]["readOnlyReason"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("此侧边会话已结束或仅支持只读查看，无法创建定时消息");
            return Err(ApiError::new(409, reason).into());
        }
        if detail && is_compact && response["thread"]["capabilities"]["compact"] == false {
            return Err(ApiError::new(409, "当前会话不支持上下文压缩，无法创建定时压缩").into());
        }

        let mut message_payload = payload.clone();
        {
            let payload_obj = message_payload
                .as_object_mut()
                .ok_or_else(|| ApiError::new(400, "定时消息参数无效"))?;
            payload_obj.remove("sendAtMs");
            payload_obj.remove("scheduledAtMs");
        }
        // 定时消息落盘不保留创建瞬间的 permissionMode，确保到期按会话最新权限执行。
        strip_permission_mode_from_payload(&mut message_payload);
        let client_id = message_payload["clientUserMessageId"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        message_payload["clientUserMessageId"] = json!(client_id);
        let message = ScheduledMessage {
            id: Uuid::new_v4().to_string(),
            thread_id,
            payload: message_payload,
            send_at_ms,
            device_id: authorization.device.id.clone(),
            key_id: authorization.device.key_id.clone(),
            status: "scheduled".into(),
            last_error: None,
            created_at_ms: now,
            updated_at_ms: now,
            dispatch_started: false,
            dispatch_id: None,
            compact_dispatched: false,
        };
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(503, "定时消息存储暂不可用，请重启 Harness 后重试").into());
        }
        if state.stored.messages.len() >= MAX_MESSAGES {
            return Err(ApiError::new(409, "定时消息数量已达上限").into());
        }
        save_locked(&self.path, &mut state, |stored| {
            stored.messages.push(message.clone());
            Ok(())
        })?;
        Ok(message)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    async fn update(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<ScheduledMessage, ApiError> {
        self.update_with_controller(None, payload, authorization)
            .await
    }

    async fn update_with_controller(
        &self,
        controller: Option<&HarnessController>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<ScheduledMessage, ApiError> {
        validate_update(payload)?;
        let thread_id = thread_id(payload)?;
        let id = message_id(payload)?;
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时消息存储暂不可用，请重启 Harness 后重试",
            ));
        }
        let message = state
            .stored
            .messages
            .iter()
            .find(|message| message.id == id && message.thread_id == thread_id)
            .ok_or_else(|| ApiError::new(404, "定时消息不存在"))?;
        if let Some(reason) = edit_block(message) {
            return Err(ApiError::new(409, reason));
        }
        // OPT-011 + 跨项目单草稿：含引用或结构化行内提及（fileMentions / inlineQuotes / skills）的定时消息
        // 必须走新版完整撤回编辑（withdrawScheduledMessage），禁止旧版原位只改 prompt 导致与旧 composerDraft 撕裂。
        let has_structured_draft = ["fileMentions", "inlineQuotes", "skills"]
            .iter()
            .any(|key| {
                message.payload["composerDraft"][key]
                    .as_array()
                    .is_some_and(|items| !items.is_empty())
            });
        if super::quote_refs::has_quotes(&message.payload) || has_structured_draft {
            return Err(ApiError::new(
                409,
                "含引用、文件提及或 Skill 的定时消息请刷新页面后重新编辑",
            ));
        }
        // 保留旧版页面的原位更新接口；新版页面走完整撤回。两条路径均核对版本并与到期认领共用锁。
        if payload["expectedUpdatedAtMs"].as_u64() != Some(message.updated_at_ms) {
            return Err(ApiError::new(409, "定时消息已变化，请关闭后重新打开编辑"));
        }
        let now = elves_core::now_ms();
        let send_at = payload["sendAtMs"].as_u64().unwrap();
        if send_at <= now || send_at > now.saturating_add(MAX_DELAY_MS) {
            return Err(ApiError::new(400, "定时发送只能设置在未来 24 小时内"));
        }
        let mut next = message.clone();
        next.payload["prompt"] = payload["prompt"].clone();
        // 原位更新替换正文时同步清除或刷新残留的 inputPrompt，避免展示或派发仍读到旧原文。
        if let Some(obj) = next.payload.as_object_mut()
            && obj.contains_key("inputPrompt")
        {
            obj.insert("inputPrompt".into(), payload["prompt"].clone());
        }
        let has_attachments = ["images", "files"].iter().any(|key| {
            next.payload[key]
                .as_array()
                .is_some_and(|items| !items.is_empty())
        });
        if payload["prompt"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .is_empty()
            && !has_attachments
            && next.payload["compact"] != true
        {
            return Err(ApiError::new(400, "消息不能为空"));
        }
        // 用户确认方案 A（2026-12-01）：Antigravity 定时消息原位更新同样必须拦截非法 /goal 控制子命令，
        // 临时侧边同时拦截 `/goal <目标>`，避免先建合法定时消息再通过 update 绕过前置校验。
        if thread_id.starts_with("antigravity-") {
            super::antigravity::validate_goal_control_payload(&next.payload)?;
            if controller.is_some_and(|c| c.engines.antigravity().is_ephemeral_side(&thread_id)) {
                super::antigravity::validate_ephemeral_side_goal_payload(&next.payload)?;
            }
        }
        // 编辑仅替换正文与时间，原图片、文件、Skill 和模型设置完整保留，并按设备归属核对暂存附件。
        super::input_files::validate_for_device(
            &next.payload,
            authorization.device.key_id == super::desktop::DEVICE_KEY_ID,
        )?;
        let has_staged = super::input_files::has_staged_refs(&next.payload)
            || super::desktop_images::has_refs(&next.payload);
        if has_staged && message.device_id != authorization.device.id {
            return Err(ApiError::new(
                403,
                "含暂存附件的定时消息只能由原创建设备修改",
            ));
        }
        if message.status == "error" {
            // 仅确定失败才允许重新安排；新派发身份避开旧失败回执，结果未知时禁止借编辑重发。
            next.dispatch_id = Some(format!("scheduled-{}", Uuid::new_v4()));
            next.payload["clientUserMessageId"] = json!(Uuid::new_v4().to_string());
            if !message.compact_dispatched {
                next.compact_dispatched = false;
            }
        }
        next.dispatch_started = false;
        next.status = "scheduled".into();
        next.last_error = None;
        next.send_at_ms = send_at;
        next.updated_at_ms = now.max(message.updated_at_ms.saturating_add(1));
        next.device_id = authorization.device.id.clone();
        next.key_id = authorization.device.key_id.clone();
        save_locked(&self.path, &mut state, |stored| {
            *stored
                .messages
                .iter_mut()
                .find(|message| message.id == id)
                .unwrap() = next.clone();
            Ok(())
        })?;
        Ok(next)
    }

    async fn find_withdrawable_message(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<(tokio::sync::MutexGuard<'_, State>, ScheduledMessage), ApiError> {
        validate_withdraw(payload)?;
        let thread_id = thread_id(payload)?;
        let id = message_id(payload)?;
        let state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时消息存储暂不可用，请重启 Harness 后重试",
            ));
        }
        let message = state
            .stored
            .messages
            .iter()
            .find(|message| message.id == id && message.thread_id == thread_id)
            .ok_or_else(|| ApiError::new(404, "定时消息不存在"))?;
        if let Some(reason) = edit_block(message) {
            return Err(ApiError::new(409, reason));
        }
        if payload["expectedUpdatedAtMs"].as_u64() != Some(message.updated_at_ms) {
            return Err(ApiError::new(409, "定时消息已变化，请刷新后重新取回"));
        }
        // 用户要求编辑时先撤回为未发送草稿：与到期认领共用锁，不能回填时仍发送旧内容。
        // 附件保持原输入格式；暂存文件/原图按 device.id 隔离，只能由原创建设备取回编辑。
        let desktop = authorization.device.key_id == super::desktop::DEVICE_KEY_ID;
        super::input_files::validate_for_device(&message.payload, desktop)?;
        let has_staged = super::input_files::has_staged_refs(&message.payload)
            || super::desktop_images::has_refs(&message.payload);
        if has_staged && message.device_id != authorization.device.id {
            return Err(ApiError::new(
                403,
                "含暂存附件的定时消息只能由原创建设备取回编辑",
            ));
        }
        let message = message.clone();
        Ok((state, message))
    }

    async fn withdraw(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<ScheduledMessage, ApiError> {
        let (mut state, message) = self
            .find_withdrawable_message(payload, authorization)
            .await?;
        save_locked(&self.path, &mut state, |stored| {
            stored.messages.retain(|entry| entry.id != message.id);
            Ok(())
        })?;
        Ok(message)
    }

    async fn claim_due(&self, now: u64) -> Vec<ScheduledMessage> {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Vec::new();
        }
        // 上一批仍在派发的会话暂不认领新到期的消息：派发可能持续数十秒，两批并发会颠倒发送顺序。
        let busy: HashSet<&str> = state
            .stored
            .messages
            .iter()
            .filter(|message| message.status == "running")
            .map(|message| message.thread_id.as_str())
            .collect();
        let mut due: Vec<ScheduledMessage> = state
            .stored
            .messages
            .iter()
            .filter(|message| {
                message.status == "scheduled"
                    && message.send_at_ms <= now
                    && !busy.contains(message.thread_id.as_str())
            })
            .cloned()
            .collect();
        if due.is_empty() {
            return due;
        }
        for message in &mut due {
            message.status = "running".into();
            message.dispatch_started = true;
            message.updated_at_ms = now.max(message.updated_at_ms.saturating_add(1));
        }
        // 状态只在写盘成功后生效：保存失败时仍是“等待发送”，下一轮再认领。
        let claimed: HashSet<&str> = due.iter().map(|message| message.id.as_str()).collect();
        let saved = save_locked(&self.path, &mut state, |stored| {
            for message in &mut stored.messages {
                if claimed.contains(message.id.as_str()) {
                    message.status = "running".into();
                    message.dispatch_started = true;
                    message.updated_at_ms = now.max(message.updated_at_ms.saturating_add(1));
                }
            }
            Ok(())
        });
        if let Err(error) = saved {
            Self::log_failure(error);
            return Vec::new();
        }
        due
    }

    /// `status` 为 "error"（确定没有发出）或 "unknown"（可能已发出，需在会话中核对）。
    async fn finish_error(&self, id: &str, status: &str, reason: &str) {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return;
        }
        if !state.stored.messages.iter().any(|message| message.id == id) {
            return;
        }
        let saved = save_locked(&self.path, &mut state, |stored| {
            if let Some(message) = stored.messages.iter_mut().find(|message| message.id == id) {
                message.status = status.into();
                message.last_error = Some(reason.chars().take(512).collect());
                message.updated_at_ms =
                    elves_core::now_ms().max(message.updated_at_ms.saturating_add(1));
            }
            Ok(())
        });
        if let Err(error) = saved {
            Self::log_failure(error);
        }
    }

    async fn remove(&self, thread_id: &str, id: &str) -> Result<(), ApiError> {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return Err(ApiError::new(
                503,
                "定时消息存储暂不可用，请重启 Harness 后重试",
            ));
        }
        let Some(message) = state
            .stored
            .messages
            .iter()
            .find(|message| message.id == id && message.thread_id == thread_id)
        else {
            return Err(ApiError::new(404, "定时消息不存在"));
        };
        // 已进入发送流程的消息删除记录也拦不住发送，不能让用户误以为取消成功。
        if message.status == "running" || message.status == "scheduled" && message.dispatch_started
        {
            return Err(ApiError::new(409, "定时消息正在发送，无法取消"));
        }
        save_locked(&self.path, &mut state, |stored| {
            stored.messages.retain(|message| message.id != id);
            Ok(())
        })
    }

    async fn remove_by_id(&self, id: &str) {
        let mut state = self.state.lock().await;
        if state.load_failed {
            return;
        }
        let _ = save_locked(&self.path, &mut state, |stored| {
            stored.messages.retain(|message| message.id != id);
            Ok(())
        });
    }

    fn publish_changed(
        &self,
        controller: &HarnessController,
        message: &ScheduledMessage,
        reason: &str,
    ) {
        controller.publish_event(json!({
            "method":"remote/scheduledMessagesChanged",
            "params":{"threadId":message.thread_id,"messageId":message.id,"reason":reason}
        }));
    }
}

/// 到期消息按会话分组：组内按设置的发送时间先后（再按创建时间），组间按各自最早的发送时间。
fn group_by_thread(mut due: Vec<ScheduledMessage>) -> Vec<Vec<ScheduledMessage>> {
    due.sort_by_key(|message| (message.send_at_ms, message.created_at_ms));
    let mut groups: Vec<Vec<ScheduledMessage>> = Vec::new();
    for message in due {
        match groups
            .iter_mut()
            .find(|group| group[0].thread_id == message.thread_id)
        {
            Some(group) => group.push(message),
            None => groups.push(vec![message]),
        }
    }
    groups
}

fn payload_has_followup_content(payload: &Value) -> bool {
    payload["prompt"]
        .as_str()
        .is_some_and(|text| !text.trim().is_empty())
        || payload["images"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
        || payload["files"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
        || super::quote_refs::has_quotes(payload)
}

fn build_compact_dispatch_payload(payload: &Value) -> Value {
    let mut compact_payload = json!({
        "threadId": payload["threadId"],
    });
    if let Some(obj) = compact_payload.as_object_mut() {
        // 定时压缩仅携带会话与模型/思考深度，不透传历史保存时的 permissionMode 以免覆盖此后已切换的会话权限。
        for key in ["model", "reasoningEffort", "instanceId"] {
            if let Some(val) = payload.get(key).filter(|v| !v.is_null()) {
                obj.insert((*key).to_owned(), val.clone());
            }
        }
    }
    compact_payload
}

fn strip_permission_mode_from_payload(payload: &mut Value) {
    if let Some(obj) = payload.as_object_mut() {
        obj.remove("permissionMode");
        if let Some(draft_obj) = obj.get_mut("composerDraft").and_then(Value::as_object_mut) {
            draft_obj.remove("permissionMode");
        }
    }
}

fn strip_compact_flag_for_send(payload: &Value) -> Value {
    let mut next = payload.clone();
    if let Some(obj) = next.as_object_mut() {
        obj.remove("compact");
        if let Some(draft_obj) = obj.get_mut("composerDraft").and_then(Value::as_object_mut) {
            draft_obj.remove("compact");
        }
    }
    // 历史落盘的定时普通消息到期派发时同步剥离 permissionMode，避免旧权限覆盖后续已切换的会话权限。
    strip_permission_mode_from_payload(&mut next);
    next
}

fn outcome_with_labels(
    result: Result<Value, ApiError>,
    failed_fallback: &'static str,
    unknown_fallback: &'static str,
) -> Result<(), (&'static str, String)> {
    match result {
        Ok(value) if value["state"] == "completed" => Ok(()),
        Ok(value) => {
            let (status, fallback) = if value["state"] == "failed" {
                ("error", failed_fallback)
            } else {
                ("unknown", unknown_fallback)
            };
            let reason = value["result"]["message"].as_str().unwrap_or(fallback);
            Err((status, reason.to_owned()))
        }
        Err(error) if error.outcome_unknown => Err(("unknown", error.to_string())),
        Err(error) => Err(("error", error.to_string())),
    }
}

/// 只有普通发送流程明确完成（含进入队列）才算已触发；失败或结果未知都保留定时消息并写明原因，
/// 不能把“发送结果待确认”当成已发送而悄悄删掉记录，也不能把可能已发出的显示成“发送失败”诱导重发。
fn send_outcome(result: Result<Value, ApiError>) -> Result<(), (&'static str, String)> {
    outcome_with_labels(
        result,
        "定时消息发送失败",
        "定时消息发送结果待确认，请在会话中核对后再决定是否重发",
    )
}

fn compact_outcome(result: Result<Value, ApiError>) -> Result<(), (&'static str, String)> {
    outcome_with_labels(
        result,
        "定时压缩执行失败",
        "定时压缩结果待确认，请在会话中核对后再决定是否重试",
    )
}

fn public_message(message: &ScheduledMessage) -> Value {
    let attachment_count: usize = ["images", "files"]
        .iter()
        .map(|key| message.payload[key].as_array().map_or(0, Vec::len))
        .sum();
    json!({
        "id":message.id,
        "threadId":message.thread_id,
        "sendAtMs":message.send_at_ms,
        "prompt":message.payload["prompt"],
        "compact":message.payload["compact"] == true,
        "clientUserMessageId":message.payload["clientUserMessageId"],
        "status":message.status,
        "lastError":message.last_error,
        "createdAtMs":message.created_at_ms,
        "updatedAtMs":message.updated_at_ms,
        "canEdit":edit_block(message).is_none(),
        "editDisabledReason":edit_block(message),
        "canCancel":!(message.status == "running" || message.status == "scheduled" && message.dispatch_started),
        "attachmentCount":attachment_count,
        "quoteCount":super::quote_refs::quote_count(&message.payload)
    })
}

fn edit_block(message: &ScheduledMessage) -> Option<&'static str> {
    match message.status.as_str() {
        "scheduled" if !message.dispatch_started => None,
        "error" => None,
        "unknown" => Some("发送结果待确认，不能修改或重新安排"),
        _ => Some("定时消息已进入发送流程，无法编辑"),
    }
}

pub(crate) fn validate_update(payload: &Value) -> Result<(), ApiError> {
    if payload.as_object().is_none_or(|object| {
        object.keys().any(|key| {
            ![
                "threadId",
                "messageId",
                "expectedUpdatedAtMs",
                "prompt",
                "sendAtMs",
            ]
            .contains(&key.as_str())
        })
    }) || payload["prompt"]
        .as_str()
        .is_none_or(|text| text.len() > MAX_PROMPT_BYTES)
        || payload["expectedUpdatedAtMs"].as_u64().is_none()
        || payload["sendAtMs"].as_u64().is_none()
    {
        return Err(ApiError::new(400, "定时消息编辑参数无效"));
    }
    thread_id(payload)?;
    message_id(payload)?;
    Ok(())
}

pub(crate) fn validate_withdraw(payload: &Value) -> Result<(), ApiError> {
    if payload.as_object().is_none_or(|object| {
        object
            .keys()
            .any(|key| !["threadId", "messageId", "expectedUpdatedAtMs"].contains(&key.as_str()))
    }) || payload["expectedUpdatedAtMs"].as_u64().is_none()
    {
        return Err(ApiError::new(400, "定时消息取回参数无效"));
    }
    thread_id(payload)?;
    message_id(payload)?;
    Ok(())
}

fn thread_id(payload: &Value) -> Result<String, ApiError> {
    super::notification_thread_id(&payload["threadId"])
        .map(str::to_owned)
        .ok_or_else(|| ApiError::new(400, "会话 ID 无效"))
}

fn message_id(payload: &Value) -> Result<String, ApiError> {
    payload["messageId"]
        .as_str()
        .filter(|id| is_uuid(id))
        .map(str::to_owned)
        .ok_or_else(|| ApiError::new(400, "定时消息标识无效"))
}

fn is_uuid(id: &str) -> bool {
    Uuid::parse_str(id).is_ok()
}

fn save_locked(
    path: &Path,
    state: &mut State,
    change: impl FnOnce(&mut Stored) -> anyhow::Result<()>,
) -> Result<(), ApiError> {
    save_locked_within(path, state, MAX_STORE_BYTES, change)
}

fn save_locked_within(
    path: &Path,
    state: &mut State,
    limit: usize,
    change: impl FnOnce(&mut Stored) -> anyhow::Result<()>,
) -> Result<(), ApiError> {
    let mut next = state.stored.clone();
    change(&mut next).map_err(|error| ApiError::new(500, error.to_string()))?;
    next.revision = next
        .revision
        .checked_add(1)
        .ok_or_else(|| ApiError::new(409, "定时消息版本已达上限"))?;
    let bytes = serde_json::to_vec(&next).map_err(|error| ApiError::new(500, error.to_string()))?;
    if bytes.len() > limit
        && next.messages.iter().any(|next| {
            state
                .stored
                .messages
                .iter()
                .find(|old| old.id == next.id)
                .is_none_or(|old| old.payload != next.payload)
        })
        && bytes.len()
            > serde_json::to_vec(&state.stored)
                .map_err(|error| ApiError::new(500, error.to_string()))?
                .len()
    {
        return Err(ApiError::new(
            409,
            "定时消息总大小已达上限，请缩短内容或先删除部分定时消息",
        ));
    }
    crate::settings::atomic_write(path, &bytes)
        .map_err(|error| ApiError::new(503, format!("无法保存定时消息：{error}")))?;
    state.stored = next;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::Ordering;

    use super::*;

    fn message(
        id: u8,
        thread: &str,
        send_at_ms: u64,
        created_at_ms: u64,
        bytes: usize,
    ) -> ScheduledMessage {
        ScheduledMessage {
            id: Uuid::from_bytes([id; 16]).to_string(),
            thread_id: thread.into(),
            payload: json!({"prompt":"x".repeat(bytes)}),
            send_at_ms,
            device_id: "device".into(),
            key_id: "key".into(),
            status: "scheduled".into(),
            last_error: None,
            created_at_ms,
            updated_at_ms: created_at_ms,
            dispatch_started: false,
            dispatch_id: None,
            compact_dispatched: false,
        }
    }

    #[test]
    fn due_messages_are_grouped_by_session_and_ordered_by_their_scheduled_time() {
        let groups = group_by_thread(vec![
            message(1, "thread-a", 300, 10, 1),
            message(2, "thread-b", 200, 11, 1),
            message(3, "thread-a", 100, 12, 1),
            message(4, "thread-a", 100, 9, 1),
        ]);
        let ids =
            |group: &Vec<ScheduledMessage>| group.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
        assert_eq!(groups.len(), 2, "每个会话一组，不同会话可以并发派发");
        assert_eq!(
            groups[0][0].thread_id, "thread-a",
            "组按各自最早的发送时间排列"
        );
        assert_eq!(
            ids(&groups[0]),
            [4, 3, 1].map(|n| Uuid::from_bytes([n; 16]).to_string()),
            "同一会话先按发送时间、同时刻再按创建先后"
        );
        assert_eq!(groups[1].len(), 1);
        assert!(group_by_thread(Vec::new()).is_empty());
    }

    #[test]
    fn only_a_completed_send_counts_as_triggered() {
        assert_eq!(send_outcome(Ok(json!({"state":"completed"}))), Ok(()));
        assert_eq!(
            send_outcome(Ok(
                json!({"state":"failed","result":{"message":"会话已被其他应用打开"}})
            )),
            Err(("error", "会话已被其他应用打开".into()))
        );
        assert_eq!(
            send_outcome(Ok(json!({"state":"failed"}))),
            Err(("error", "定时消息发送失败".into()))
        );
        for state in ["unknown", "pending"] {
            let (status, reason) = send_outcome(Ok(json!({"state":state}))).unwrap_err();
            assert_eq!(status, "unknown", "{state}：可能已发出，不能显示成发送失败");
            assert!(
                reason.contains("待确认"),
                "{state}：结果未知不能当作已发送删除记录"
            );
        }
        assert_eq!(
            send_outcome(Err(ApiError::new(409, "会话繁忙"))),
            Err(("error", "会话繁忙".into()))
        );
        assert_eq!(
            send_outcome(Err(
                ApiError::device_unauthorized("授权失效").after_admission()
            ))
            .unwrap_err()
            .0,
            "unknown",
            "已受理后授权失效：结果无法确认"
        );
    }

    fn store_with(directory: &Path, messages: Vec<ScheduledMessage>) -> ScheduledMessages {
        let store = ScheduledMessages::new(directory).unwrap();
        let mut state = store.state.try_lock().unwrap();
        save_locked(&store.path, &mut state, |stored| {
            stored.messages = messages;
            Ok(())
        })
        .unwrap();
        drop(state);
        store
    }

    #[tokio::test]
    async fn sidebar_summary_counts_only_saved_messages_awaiting_dispatch() {
        let directory = tempfile::tempdir().unwrap();
        let mut running = message(4, "thread-a", 50, 4, 1);
        running.status = "running".into();
        let mut unknown = message(5, "thread-a", 50, 5, 1);
        unknown.status = "unknown".into();
        let mut failed = message(6, "thread-a", 50, 6, 1);
        failed.status = "error".into();
        let mut recovering = message(7, "thread-a", 50, 7, 1);
        recovering.dispatch_started = true;
        let store = store_with(
            directory.path(),
            vec![
                message(1, "thread-a", 100, 1, 1),
                message(2, "thread-a", 200, 2, 1),
                message(3, "thread-b", 300, 3, 1),
                running,
                unknown,
                failed,
                recovering,
            ],
        );
        let mut sidebar = json!({
            "recent":[{"id":"thread-a"},{"id":"thread-b"},{"id":"thread-empty"}],
            "pinnedThreads":[{"id":"thread-a"}],
            "projects":[{"threads":[{"id":"thread-a"}]}]
        });
        store.annotate_sidebar(&mut sidebar).await;
        let expected = json!({"count":2,"nextSendAtMs":100});
        assert_eq!(sidebar["recent"][0]["scheduledMessageSummary"], expected);
        assert_eq!(
            sidebar["pinnedThreads"][0]["scheduledMessageSummary"],
            expected
        );
        assert_eq!(
            sidebar["projects"][0]["threads"][0]["scheduledMessageSummary"],
            expected
        );
        assert_eq!(
            sidebar["recent"][1]["scheduledMessageSummary"],
            json!({"count":1,"nextSendAtMs":300})
        );
        assert_eq!(
            sidebar["recent"][2]["scheduledMessageSummary"],
            json!({"count":0,"nextSendAtMs":null})
        );
        store
            .remove("thread-a", &Uuid::from_bytes([1; 16]).to_string())
            .await
            .unwrap();
        store.annotate_sidebar(&mut sidebar).await;
        assert_eq!(
            sidebar["recent"][0]["scheduledMessageSummary"],
            json!({"count":1,"nextSendAtMs":200})
        );
        store.remove_thread("thread-a").await;
        store.annotate_sidebar(&mut sidebar).await;
        assert_eq!(sidebar["recent"][0]["scheduledMessageSummary"]["count"], 0);
        assert_eq!(store.claim_due(300).await.len(), 1);
        store.annotate_sidebar(&mut sidebar).await;
        assert_eq!(
            sidebar["recent"][1]["scheduledMessageSummary"]["count"], 0,
            "派发中不再显示待定时发送"
        );
        let recovered = ScheduledMessages::new(directory.path()).unwrap();
        recovered.annotate_sidebar(&mut sidebar).await;
        assert_eq!(
            sidebar["recent"][1]["scheduledMessageSummary"]["count"], 0,
            "重启后待核对的发送不能变回时钟"
        );
        recovered.state.lock().await.load_failed = true;
        recovered.annotate_sidebar(&mut sidebar).await;
        assert!(sidebar["recent"][0]["scheduledMessageSummary"].is_null());
        assert!(
            sidebar["scheduledMessagesError"]
                .as_str()
                .unwrap()
                .contains("无法确认")
        );
    }

    #[tokio::test]
    async fn side_summaries_follow_identity_and_only_aggregate_verified_parents() {
        let directory = tempfile::tempdir().unwrap();
        let store = store_with(
            directory.path(),
            vec![
                message(1, "parent", 300, 1, 1),
                message(2, "side", 100, 2, 1),
                message(3, "other", 50, 3, 1),
            ],
        );
        let mut sidebar = json!({"recent":[{"id":"parent"},{"id":"side"}],
            "pinnedThreads":[],"projects":[],"sideThreadParents":{"side":"parent"}});
        store.annotate_sidebar(&mut sidebar).await;
        assert_eq!(
            sidebar["recent"][0]["scheduledMessageSummary"],
            json!({"count":2,"nextSendAtMs":100})
        );
        assert_eq!(
            sidebar["recent"][1]["scheduledMessageSummary"],
            json!({"count":1,"nextSendAtMs":100})
        );
        let mut related = json!({"sideThreads":[{"id":"side"}]});
        store
            .annotate_response("relatedThreads", &mut related)
            .await;
        assert_eq!(
            related["sideThreads"][0]["scheduledMessageSummary"],
            json!({"count":1,"nextSendAtMs":100})
        );
        assert!(
            related.get("recent").is_none(),
            "关联接口不能混入主侧栏字段"
        );
        let mut detail = json!({"thread":{"id":"side"}});
        store.annotate_response("thread", &mut detail).await;
        assert_eq!(
            detail["thread"]["scheduledMessageSummary"],
            related["sideThreads"][0]["scheduledMessageSummary"]
        );
        assert_eq!(
            detail["thread"]["scheduledMessageRevision"],
            related["sideThreads"][0]["scheduledMessageRevision"]
        );
        let first = store.snapshot("side").await.unwrap();
        assert_eq!(
            first["summary"],
            detail["thread"]["scheduledMessageSummary"]
        );
        store.remove_thread("side").await;
        let next = store.snapshot("side").await.unwrap();
        assert_eq!(next["summary"], json!({"count":0,"nextSendAtMs":null}));
        assert!(next["revision"].as_u64() > first["revision"].as_u64());
        store.annotate_sidebar(&mut sidebar).await;
        assert_eq!(
            sidebar["recent"][0]["scheduledMessageSummary"],
            json!({"count":1,"nextSendAtMs":300})
        );
    }

    #[tokio::test]
    async fn a_session_waits_for_its_running_batch_and_running_messages_cannot_be_canceled() {
        let directory = tempfile::tempdir().unwrap();
        let store = store_with(
            directory.path(),
            vec![
                message(1, "thread-a", 100, 1, 1),
                message(2, "thread-a", 200, 2, 1),
                message(3, "thread-b", 200, 3, 1),
            ],
        );
        let ids = |due: &[ScheduledMessage]| due.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
        let id = |n: u8| Uuid::from_bytes([n; 16]).to_string();
        assert_eq!(ids(&store.claim_due(150).await), vec![id(1)]);
        assert_eq!(
            ids(&store.claim_due(250).await),
            vec![id(3)],
            "同一会话上一条还在发送时不并发认领下一条，其他会话不受影响"
        );
        let refused = store.remove("thread-a", &id(1)).await.unwrap_err();
        assert_eq!(refused.status_code(), 409, "正在发送的消息不能假装取消");
        store.finish_error(&id(1), "unknown", "结果待确认").await;
        assert_eq!(ids(&store.claim_due(250).await), vec![id(2)]);
        store.remove("thread-a", &id(1)).await.unwrap();
        let reloaded = ScheduledMessages::new(directory.path()).unwrap();
        let snapshot = reloaded.snapshot("thread-a").await.unwrap();
        assert_eq!(
            snapshot["messages"][0]["status"], "scheduled",
            "重启后未完成的发送恢复为等待发送，由原回执去重"
        );
        assert_eq!(
            snapshot["messages"][0]["canEdit"], false,
            "原回执尚未核对时不能通过编辑改写在途发送"
        );
        assert_eq!(snapshot["messages"][0]["canCancel"], false);
    }

    #[tokio::test]
    async fn edits_keep_payload_and_identity_check_versions_and_serialize_with_dispatch() {
        let (directory, authorization) = crate::tests::service_dispatch_fixture().await;
        let thread = "01234567-89ab-4cde-8123-456789abcdef";
        let mut original = message(1, thread, elves_core::now_ms() + 60_000, 1, 1);
        original.payload = json!({"threadId":thread,"prompt":"原内容","clientUserMessageId":"original",
            "images":[{"dataUrl":"data:image/png;base64,AQ=="}],
            "skills":[{"name":"test","path":"C:/test/SKILL.md"}],"model":"test-model","reasoningEffort":"high"});
        let store = store_with(directory.path(), vec![original.clone()]);
        let request = json!({"threadId":thread,"messageId":original.id,"expectedUpdatedAtMs":1,
            "prompt":"修改内容","sendAtMs":elves_core::now_ms() + 120_000});
        let changed = store.update(&request, &authorization).await.unwrap();
        assert_eq!(changed.id, original.id);
        assert_eq!(changed.payload["prompt"], "修改内容");
        for key in [
            "images",
            "skills",
            "model",
            "reasoningEffort",
            "clientUserMessageId",
        ] {
            assert_eq!(
                changed.payload[key], original.payload[key],
                "{key} 必须保留"
            );
        }
        assert!(changed.updated_at_ms > original.updated_at_ms);
        assert_eq!(
            store
                .update(&request, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            409,
            "旧页面不能覆盖新修改"
        );
        let mut invalid = request.clone();
        invalid["expectedUpdatedAtMs"] = json!(changed.updated_at_ms);
        invalid["sendAtMs"] = json!(elves_core::now_ms() + MAX_DELAY_MS + 60_000);
        assert_eq!(
            store
                .update(&invalid, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            400
        );
        invalid["sendAtMs"] = json!(1);
        assert_eq!(
            store
                .update(&invalid, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            400
        );
        invalid["sendAtMs"] = changed.send_at_ms.into();
        invalid["threadId"] = json!("01234567-89ab-4cde-8123-456789abcdee");
        assert_eq!(
            store
                .update(&invalid, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            404
        );
        assert!(
            validate_update(&json!({"threadId":thread,"messageId":original.id,
            "expectedUpdatedAtMs":1,"prompt":"x","sendAtMs":1,"model":"replace"}))
            .is_err()
        );
        let reloaded = ScheduledMessages::new(directory.path()).unwrap();
        assert_eq!(
            reloaded.snapshot(thread).await.unwrap()["messages"][0]["prompt"],
            "修改内容"
        );
        assert!(
            store.claim_due(changed.send_at_ms - 1).await.is_empty(),
            "改期后旧时间不派发"
        );
        assert_eq!(store.claim_due(changed.send_at_ms).await.len(), 1);
        assert_eq!(
            store
                .update(&request, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            409
        );
        store
            .finish_error(&changed.id, "unknown", "可能已发出")
            .await;
        assert_eq!(
            store
                .update(&request, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            409
        );
    }

    struct SendBridge {
        calls: std::sync::Mutex<Vec<(String, Value)>>,
        send_fails: std::sync::atomic::AtomicBool,
    }

    #[tokio::test]
    async fn withdrawal_restores_full_input_and_cannot_race_dispatch_or_overwrite_newer_versions() {
        let (directory, authorization) = crate::tests::service_dispatch_fixture().await;
        let thread = "01234567-89ab-4cde-8123-456789abcdef";
        let mut original = message(1, thread, elves_core::now_ms() + 60_000, 1, 1);
        original.payload = json!({"threadId":thread,"prompt":"$test 原内容",
            "composerDraft":{"text":" 原内容","skills":[{"name":"test","path":"C:/test/SKILL.md","_offset":0}]},
            "skills":[{"name":"test","path":"C:/test/SKILL.md"}],
            "images":[{"dataUrl":"data:image/png;base64,AQ=="}],"files":[],
            "model":"test-model","reasoningEffort":"high"});
        let store = store_with(directory.path(), vec![original.clone()]);
        let request = json!({"threadId":thread,"messageId":original.id,"expectedUpdatedAtMs":1});
        let snapshot = store
            .draft_snapshot(&request, &authorization)
            .await
            .unwrap();
        assert_eq!(snapshot["draft"], original.payload);
        assert_eq!(
            store.snapshot(thread).await.unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            1,
            "读取原输入不能提前撤回任务"
        );
        let mut stale = request.clone();
        stale["expectedUpdatedAtMs"] = json!(0);
        assert_eq!(
            store
                .withdraw(&stale, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            409
        );
        stale["expectedUpdatedAtMs"] = json!(1);
        stale["threadId"] = json!("01234567-89ab-4cde-8123-456789abcdee");
        assert_eq!(
            store
                .withdraw(&stale, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            404
        );
        let taken = store.withdraw(&request, &authorization).await.unwrap();
        assert_eq!(
            taken.payload, original.payload,
            "正文、Skill、附件和发送设置完整保留"
        );
        assert_eq!(taken.send_at_ms, original.send_at_ms);
        assert!(
            store.claim_due(original.send_at_ms + 1).await.is_empty(),
            "撤回后不再按旧时间发送"
        );
        assert_eq!(
            ScheduledMessages::new(directory.path())
                .unwrap()
                .snapshot(thread)
                .await
                .unwrap()["messages"],
            json!([])
        );
        assert_eq!(
            store
                .withdraw(&request, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            404
        );

        let store = store_with(directory.path(), vec![original.clone()]);
        assert_eq!(store.claim_due(original.send_at_ms).await.len(), 1);
        assert_eq!(
            store
                .withdraw(&request, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            409,
            "认领已经开始的消息不能通过编辑撤回"
        );
        store
            .finish_error(&original.id, "unknown", "结果待确认")
            .await;
        assert_eq!(
            store
                .withdraw(&request, &authorization)
                .await
                .unwrap_err()
                .status_code(),
            409
        );
        store
            .finish_error(&original.id, "error", "明确未发出")
            .await;
        let snapshot = store.snapshot(thread).await.unwrap();
        let mut retry = request.clone();
        retry["expectedUpdatedAtMs"] = snapshot["messages"][0]["updatedAtMs"].clone();
        assert!(
            store.withdraw(&retry, &authorization).await.is_ok(),
            "仅明确失败可取回重新编辑"
        );
        retry["prompt"] = json!("不能借取回改写内容");
        assert!(validate_withdraw(&retry).is_err());
    }

    #[async_trait::async_trait]
    impl crate::TestRemoteBackend for SendBridge {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            self.calls
                .lock()
                .unwrap()
                .push((action.to_string(), payload.clone()));
            if action == "send" && self.send_fails.load(Ordering::SeqCst) {
                return Err(ApiError::new(409, "会话已被其他应用打开").into());
            }
            if action == "sidebar" {
                return Ok(json!({"ok":true,"complete":true,"recent":[
                    {"id":"01234567-89ab-4cde-8123-456789abcdef"}],
                    "pinnedThreads":[],"projects":[]}));
            }
            Ok(json!({"ok":true,"threadId":payload["threadId"]}))
        }
    }

    #[tokio::test]
    async fn a_scheduled_message_is_sent_as_an_ordinary_message_when_due() {
        let directory = tempfile::tempdir().unwrap();
        let bridge = Arc::new(SendBridge {
            calls: Default::default(),
            send_fails: Default::default(),
        });
        // 访问密钥须在控制器创建前写入，控制器只在启动时读取。
        crate::tests::install_test_access_key(directory.path());
        let controller =
            HarnessController::with_test_backend(bridge.clone(), directory.path().to_path_buf())
                .unwrap();
        controller.publish_access_policy(&crate::RemoteAccessSettings {
            enabled: true,
            ..Default::default()
        });
        controller.tunnel.set_running(true);
        let device = {
            let mut auth = controller.auth.lock_state().await;
            let device = crate::Device {
                id: "scheduled-device".into(),
                name: "定时发送测试".into(),
                token_hash: elves_core::sha256_hex("scheduled-cookie"),
                client_id_hash: String::new(),
                created_at_ms: elves_core::now_ms(),
                expires_at_ms: elves_core::now_ms() + 3_600_000,
                last_seen_at_ms: elves_core::now_ms(),
                key_id: auth.access_key.as_ref().unwrap().id.clone(),
                public_origin: None,
            };
            auth.devices.push(device.clone());
            device
        };
        let thread_id = "01234567-89ab-4cde-8123-456789abcdef";
        let store = controller.engines.scheduled_messages().clone();
        let schedule = |request: &str, prompt: &str| {
            controller.execute(
                device.clone(),
                request.into(),
                "createScheduledMessage".into(),
                json!({"threadId":thread_id,"prompt":prompt,"clientUserMessageId":request,
                    "sendAtMs":elves_core::now_ms() + 60_000,"scheduledAtMs":elves_core::now_ms() + 60_000}),
            )
        };
        // 首条走真实的 HTTP 操作入口，载荷字段与网页一致，覆盖字段白名单和输入校验。
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            axum::http::HeaderValue::from_static("elves_device=scheduled-cookie"),
        );
        headers.insert(
            "idempotency-key",
            axum::http::HeaderValue::from_static("create-1"),
        );
        let send_at = elves_core::now_ms() + 60_000;
        let created = crate::action(
            axum::extract::State(crate::WebState {
                desktop: false,
                controller: controller.clone(),
                settings: Default::default(),
            }),
            axum::extract::Path("createScheduledMessage".to_string()),
            headers,
            axum::Json(json!({"prompt":"到点发送","instanceId":"codex:local","threadId":thread_id,
                "clientUserMessageId":"create-1","sendAtMs":send_at,"scheduledAtMs":send_at,
                "model":"gpt-fixture","reasoningEffort":"high","skills":[{"name":"s","path":"C:/s/SKILL.md"}]})),
        )
        .await
        .map_err(|error| error.to_string())
        .unwrap()
        .0;
        assert_eq!(created["state"], "completed", "{created}");
        let authorization = controller.authorization(device.clone(), None);
        let sidebar = controller
            .call_authorized("sidebar", json!({}), &authorization)
            .await
            .unwrap();
        assert_eq!(
            sidebar["recent"][0]["scheduledMessageSummary"],
            json!({"count":1,"nextSendAtMs":send_at})
        );
        let original = &created["result"]["message"];
        let mut edit_headers = axum::http::HeaderMap::new();
        edit_headers.insert(
            axum::http::header::COOKIE,
            axum::http::HeaderValue::from_static("elves_device=scheduled-cookie"),
        );
        edit_headers.insert(
            "idempotency-key",
            axum::http::HeaderValue::from_static("edit-1"),
        );
        let edited = crate::action(
            axum::extract::State(crate::WebState {
                desktop: false,
                controller: controller.clone(),
                settings: Default::default(),
            }),
            axum::extract::Path("updateScheduledMessage".to_string()),
            edit_headers,
            axum::Json(json!({"threadId":thread_id,"messageId":original["id"],
                "expectedUpdatedAtMs":original["updatedAtMs"],"prompt":"修改后到点发送",
                "sendAtMs":elves_core::now_ms() + 90_000})),
        )
        .await
        .map_err(|error| error.to_string())
        .unwrap()
        .0;
        assert_eq!(edited["state"], "completed", "{edited}");
        let sidebar = controller
            .call_authorized("sidebar", json!({}), &authorization)
            .await
            .unwrap();
        assert_eq!(
            sidebar["recent"][0]["scheduledMessageSummary"]["nextSendAtMs"],
            edited["result"]["message"]["sendAtMs"]
        );
        assert_eq!(
            edited["result"]["message"]["id"], original["id"],
            "编辑原位保存，不删除再创建"
        );
        assert!(
            store.claim_due(elves_core::now_ms()).await.is_empty(),
            "未到时间不发送"
        );
        let due = store.claim_due(elves_core::now_ms() + 120_000).await;
        assert_eq!(due.len(), 1);
        let sidebar = controller
            .call_authorized("sidebar", json!({}), &authorization)
            .await
            .unwrap();
        assert_eq!(sidebar["recent"][0]["scheduledMessageSummary"]["count"], 0);
        store.dispatch(&controller, due[0].clone()).await;
        let sends = || {
            bridge
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(action, _)| action == "send")
                .map(|(_, payload)| payload.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(sends().len(), 1);
        assert_eq!(sends()[0]["prompt"], "修改后到点发送");
        assert_eq!(sends()[0]["clientUserMessageId"], "create-1");
        assert_eq!(sends()[0]["skills"][0]["name"], "s");
        assert_eq!(sends()[0]["model"], "gpt-fixture");
        assert!(sends()[0].get("sendAtMs").is_none() && sends()[0].get("scheduledAtMs").is_none());
        let empty = store.snapshot(thread_id).await.unwrap();
        assert_eq!(empty["messages"], json!([]), "发送完成后删除定时消息");

        let created = schedule("create-withdrawal", "撤回后再编辑").await.unwrap();
        let original = &created["result"]["message"];
        let request = json!({"threadId":thread_id,"messageId":original["id"],
            "expectedUpdatedAtMs":original["updatedAtMs"]});
        let withdrawn = controller
            .execute(
                device.clone(),
                "withdraw-1".into(),
                "withdrawScheduledMessage".into(),
                request.clone(),
            )
            .await
            .unwrap();
        assert_eq!(withdrawn["state"], "completed", "{withdrawn}");
        assert_eq!(withdrawn["result"]["draft"]["prompt"], "撤回后再编辑");
        let repeated = controller
            .execute(
                device.clone(),
                "withdraw-1".into(),
                "withdrawScheduledMessage".into(),
                request,
            )
            .await
            .unwrap();
        assert_eq!(withdrawn, repeated, "相同请求只返回原撤回结果");
        assert!(
            store
                .claim_due(elves_core::now_ms() + 120_000)
                .await
                .is_empty()
        );
        assert_eq!(sends().len(), 1, "取回编辑不发送原消息");

        bridge.send_fails.store(true, Ordering::SeqCst);
        assert_eq!(
            schedule("create-2", "会失败").await.unwrap()["state"],
            "completed"
        );
        let due = store.claim_due(elves_core::now_ms() + 120_000).await;
        store.dispatch(&controller, due[0].clone()).await;
        let failed = store.snapshot(thread_id).await.unwrap();
        assert_eq!(failed["messages"][0]["status"], "error", "{failed}");
        assert_eq!(failed["messages"][0]["lastError"], "会话已被其他应用打开");
        assert_eq!(sends().len(), 2, "失败后不自动重发");
        assert!(
            store
                .claim_due(elves_core::now_ms() + 120_000)
                .await
                .is_empty(),
            "失败的定时消息不再自动认领"
        );
        let failed = &failed["messages"][0];
        let rescheduled = controller.execute(device, "edit-failed".into(), "updateScheduledMessage".into(),
            json!({"threadId":thread_id,"messageId":failed["id"],"expectedUpdatedAtMs":failed["updatedAtMs"],
                "prompt":"修改后重试","sendAtMs":elves_core::now_ms() + 60_000})).await.unwrap();
        assert_eq!(rescheduled["state"], "completed", "{rescheduled}");
        bridge.send_fails.store(false, Ordering::SeqCst);
        let due = store.claim_due(elves_core::now_ms() + 120_000).await;
        store.dispatch(&controller, due[0].clone()).await;
        assert_eq!(
            sends().len(),
            3,
            "明确失败后编辑重新安排使用新回执，实际只多发送一次"
        );
        assert_eq!(sends()[2]["prompt"], "修改后重试");
        assert_ne!(sends()[2]["clientUserMessageId"], "create-2");
        assert!(
            store.snapshot(thread_id).await.unwrap()["messages"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn the_store_cannot_grow_past_its_limit_but_can_always_shrink() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("harness-scheduled-messages.json");
        let mut state = State {
            stored: Stored::default(),
            load_failed: false,
        };
        let limit = 3000;
        save_locked_within(&path, &mut state, limit, |stored| {
            stored.messages.push(message(1, "thread-a", 100, 1, 1200));
            Ok(())
        })
        .unwrap();
        save_locked_within(&path, &mut state, limit, |stored| {
            stored.messages.push(message(2, "thread-a", 200, 2, 1200));
            Ok(())
        })
        .unwrap();
        let refused = save_locked_within(&path, &mut state, limit, |stored| {
            stored.messages.push(message(3, "thread-a", 300, 3, 1200));
            Ok(())
        })
        .unwrap_err();
        assert_eq!(refused.status_code(), 409, "总量超限时拒绝新增");
        assert_eq!(state.stored.messages.len(), 2, "被拒绝的新增不留痕");
        assert!(
            std::fs::read(&path).unwrap().len() <= limit,
            "磁盘上的存档也没有被写成超限内容"
        );
        let refused_edit = save_locked_within(&path, &mut state, limit, |stored| {
            stored.messages[0].payload["prompt"] = json!("x".repeat(5000));
            Ok(())
        })
        .unwrap_err();
        assert_eq!(
            refused_edit.status_code(),
            409,
            "编辑不能通过保持条数绕过存储上限"
        );
        assert_eq!(
            state.stored.messages[0].payload["prompt"]
                .as_str()
                .unwrap()
                .len(),
            1200
        );
        // 存档已经超限（例如以前没有上限时写入）：取消、到期清理等缩小操作仍必须成功。
        save_locked_within(&path, &mut state, 100, |stored| {
            stored.messages.remove(0);
            Ok(())
        })
        .unwrap();
        assert_eq!(state.stored.messages.len(), 1);
    }

    #[tokio::test]
    async fn update_rejects_antigravity_goal_control_subcommands_and_syncs_input_prompt() {
        let directory = tempfile::tempdir().unwrap();
        let bridge = Arc::new(SendBridge {
            calls: Default::default(),
            send_fails: Default::default(),
        });
        let controller =
            HarnessController::with_test_backend(bridge, directory.path().to_path_buf()).unwrap();
        let store = controller.engines.scheduled_messages().clone();
        let device = crate::Device {
            id: "desktop-dev".into(),
            name: "Desktop".into(),
            token_hash: String::new(),
            client_id_hash: String::new(),
            created_at_ms: 1,
            expires_at_ms: u64::MAX,
            last_seen_at_ms: 1,
            key_id: crate::desktop::DEVICE_KEY_ID.into(),
            public_origin: None,
        };
        let auth = controller.authorization(device, None);
        let now = elves_core::now_ms();
        let mut msg = message(1, "antigravity-sched-1", now + 60_000, now, 10);
        msg.payload["prompt"] = json!("原始消息");
        msg.payload["inputPrompt"] = json!("原始输入展示");
        {
            let mut state = store.state.lock().await;
            save_locked(&store.path, &mut state, |stored| {
                stored.messages.push(msg.clone());
                Ok(())
            })
            .unwrap();
        }
        // 更新为非法 /goal 控制子命令必须被 400 拒绝。
        for bad in ["/goal", "  /goal clear", "/goal pause", "/goal edit"] {
            let err = store
                .update(
                    &json!({
                        "threadId": "antigravity-sched-1",
                        "messageId": msg.id,
                        "expectedUpdatedAtMs": msg.updated_at_ms,
                        "prompt": bad,
                        "sendAtMs": now + 120_000,
                    }),
                    &auth,
                )
                .await
                .unwrap_err();
            assert_eq!(err.status_code(), 400, "update 应拒绝非法子命令：{bad}");
        }
        // 合法更新同时刷新 prompt 与 inputPrompt。
        let updated = store
            .update(
                &json!({
                    "threadId": "antigravity-sched-1",
                    "messageId": msg.id,
                    "expectedUpdatedAtMs": msg.updated_at_ms,
                    "prompt": "/goal 修复回归",
                    "sendAtMs": now + 120_000,
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(updated.payload["prompt"], "/goal 修复回归");
        assert_eq!(updated.payload["inputPrompt"], "/goal 修复回归");
    }

    #[tokio::test]
    async fn staged_attachments_in_scheduled_messages_enforce_original_device_ownership() {
        let (_dir, auth_a) = crate::tests::service_dispatch_fixture().await;
        let controller = auth_a.controller.clone();
        let other_device = {
            let mut auth = controller.auth.lock_state().await;
            let key_id = auth.access_key.as_ref().unwrap().id.clone();
            let device = crate::Device {
                id: "other-scheduled-device".into(),
                name: "另一台远程设备".into(),
                token_hash: elves_core::sha256_hex("other-scheduled-token"),
                client_id_hash: String::new(),
                key_id,
                created_at_ms: elves_core::now_ms(),
                expires_at_ms: elves_core::now_ms() + 3_600_000,
                last_seen_at_ms: elves_core::now_ms(),
                public_origin: None,
            };
            auth.devices.push(device.clone());
            device
        };
        let auth_b = controller.authorization(other_device, Some("send"));
        let store = controller.engines.scheduled_messages().clone();
        let now = elves_core::now_ms();
        let thread_id = "01234567-89ab-4cde-8123-456789abcdef";
        let mut msg = message(1, thread_id, now + 60_000, now, 1);
        msg.device_id = auth_a.device.id.clone();
        msg.key_id = auth_a.device.key_id.clone();
        msg.payload = json!({
            "threadId": thread_id,
            "prompt": "定时发暂存图",
            "images": [{
                "name": "shot.png",
                "mime": "image/png",
                "size": 128,
                "staged": { "id": "00000000-0000-4000-8000-0000000000aa", "index": 0, "entries": 1 }
            }]
        });
        {
            let mut state = store.state.lock().await;
            save_locked(&store.path, &mut state, |stored| {
                stored.messages.push(msg.clone());
                Ok(())
            })
            .unwrap();
        }
        // 设备 B 读取草稿、更新或撤回含设备 A 暂存附件的定时消息均必须被 403 拒绝。
        let read_err = store
            .draft_snapshot(
                &json!({ "threadId": msg.thread_id, "messageId": msg.id, "expectedUpdatedAtMs": msg.updated_at_ms }),
                &auth_b,
            )
            .await
            .unwrap_err();
        assert_eq!(read_err.status_code(), 403);
        let update_err = store
            .update(
                &json!({
                    "threadId": msg.thread_id,
                    "messageId": msg.id,
                    "expectedUpdatedAtMs": msg.updated_at_ms,
                    "prompt": "越权修改",
                    "sendAtMs": now + 120_000
                }),
                &auth_b,
            )
            .await
            .unwrap_err();
        assert_eq!(update_err.status_code(), 403);
        let withdraw_err = store
            .withdraw(
                &json!({ "threadId": msg.thread_id, "messageId": msg.id, "expectedUpdatedAtMs": msg.updated_at_ms }),
                &auth_b,
            )
            .await
            .unwrap_err();
        assert_eq!(withdraw_err.status_code(), 403);

        // 原创建设备 A 可以读取草稿、修改时间正文并撤回。
        let draft = store
            .draft_snapshot(
                &json!({ "threadId": msg.thread_id, "messageId": msg.id, "expectedUpdatedAtMs": msg.updated_at_ms }),
                &auth_a,
            )
            .await
            .unwrap();
        assert_eq!(
            draft["draft"]["images"][0]["staged"]["id"],
            "00000000-0000-4000-8000-0000000000aa"
        );
        let updated = store
            .update(
                &json!({
                    "threadId": msg.thread_id,
                    "messageId": msg.id,
                    "expectedUpdatedAtMs": msg.updated_at_ms,
                    "prompt": "原设备修改",
                    "sendAtMs": now + 120_000
                }),
                &auth_a,
            )
            .await
            .unwrap();
        let withdrawn = store
            .withdraw(
                &json!({ "threadId": msg.thread_id, "messageId": msg.id, "expectedUpdatedAtMs": updated.updated_at_ms }),
                &auth_a,
            )
            .await
            .unwrap();
        assert_eq!(withdrawn.payload["prompt"], "原设备修改");
    }

    #[tokio::test]
    async fn scheduled_compaction_triggers_compact_and_optional_followup_send_when_due() {
        let directory = tempfile::tempdir().unwrap();
        let bridge = Arc::new(SendBridge {
            calls: Default::default(),
            send_fails: Default::default(),
        });
        crate::tests::install_test_access_key(directory.path());
        let controller =
            HarnessController::with_test_backend(bridge.clone(), directory.path().to_path_buf())
                .unwrap();
        controller.publish_access_policy(&crate::RemoteAccessSettings {
            enabled: true,
            ..Default::default()
        });
        controller.tunnel.set_running(true);
        let device = {
            let mut auth = controller.auth.lock_state().await;
            let device = crate::Device {
                id: "scheduled-compact-device".into(),
                name: "定时压缩测试".into(),
                token_hash: elves_core::sha256_hex("scheduled-compact-cookie"),
                client_id_hash: String::new(),
                created_at_ms: elves_core::now_ms(),
                expires_at_ms: elves_core::now_ms() + 3_600_000,
                last_seen_at_ms: elves_core::now_ms(),
                key_id: auth.access_key.as_ref().unwrap().id.clone(),
                public_origin: None,
            };
            auth.devices.push(device.clone());
            device
        };
        let thread_id = "01234567-89ab-4cde-8123-456789abcdef";
        let store = controller.engines.scheduled_messages().clone();

        // 1. 纯定时压缩（空 prompt + compact: true）：通过真实 HTTP action 校验白名单与空正文放行。
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            axum::http::HeaderValue::from_static("elves_device=scheduled-compact-cookie"),
        );
        headers.insert(
            "idempotency-key",
            axum::http::HeaderValue::from_static("create-compact-only"),
        );
        let send_at = elves_core::now_ms() + 60_000;
        let created = crate::action(
            axum::extract::State(crate::WebState {
                desktop: false,
                controller: controller.clone(),
                settings: Default::default(),
            }),
            axum::extract::Path("createScheduledMessage".to_string()),
            headers,
            axum::Json(json!({
                "prompt": "",
                "compact": true,
                "composerDraft": { "text": "", "skills": [], "compact": true },
                "instanceId": "codex:local",
                "threadId": thread_id,
                "clientUserMessageId": "create-compact-only",
                "sendAtMs": send_at,
                "scheduledAtMs": send_at,
                "model": "gpt-fixture",
                "reasoningEffort": "high"
            })),
        )
        .await
        .map_err(|error| error.to_string())
        .unwrap()
        .0;
        assert_eq!(created["state"], "completed", "{created}");
        assert_eq!(created["result"]["message"]["compact"], true);
        assert_eq!(created["result"]["message"]["prompt"], "");

        let due = store.claim_due(send_at + 1).await;
        assert_eq!(due.len(), 1);
        store.dispatch(&controller, due[0].clone()).await;

        let recorded = || {
            bridge
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(action, _)| action == "compact" || action == "send")
                .cloned()
                .collect::<Vec<_>>()
        };
        assert_eq!(recorded().len(), 1, "纯定时压缩只派发 compact，不触发 send");
        assert_eq!(recorded()[0].0, "compact");
        assert_eq!(recorded()[0].1["threadId"], thread_id);
        assert_eq!(recorded()[0].1["model"], "gpt-fixture");
        let snap_first = store.snapshot(thread_id).await.unwrap();
        assert!(snap_first["messages"].as_array().unwrap().is_empty());

        // 2. 定时压缩 + 后续指令（非空 prompt + compact: true）：先 compact，再串行 send，且 send 载荷剥离 compact 字段。
        let send_at_2 = elves_core::now_ms() + 90_000;
        let combo = controller
            .execute(
                device.clone(),
                "create-compact-send".into(),
                "createScheduledMessage".into(),
                json!({
                    "threadId": thread_id,
                    "prompt": "压缩后继续完成重构",
                    "compact": true,
                    "composerDraft": { "text": "压缩后继续完成重构", "skills": [], "compact": true },
                    "clientUserMessageId": "combo-msg-1",
                    "sendAtMs": send_at_2,
                    "scheduledAtMs": send_at_2,
                    "model": "gpt-fixture"
                }),
            )
            .await
            .unwrap();
        assert_eq!(combo["state"], "completed", "{combo}");
        let due_2 = store.claim_due(send_at_2 + 1).await;
        assert_eq!(due_2.len(), 1);
        store.dispatch(&controller, due_2[0].clone()).await;

        let actions = recorded();
        assert_eq!(actions.len(), 3);
        assert_eq!(actions[1].0, "compact");
        assert_eq!(actions[2].0, "send");
        assert_eq!(actions[2].1["prompt"], "压缩后继续完成重构");
        assert!(actions[2].1.get("compact").is_none());
        assert!(actions[2].1["composerDraft"].get("compact").is_none());
        let snap_after = store.snapshot(thread_id).await.unwrap();
        assert!(snap_after["messages"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn scheduled_message_create_and_send_strip_stale_permission_mode() {
        // 1) strip_compact_flag_for_send 剥离顶层与 composerDraft 中的 compact 及 permissionMode，保留其他字段。
        let stripped = strip_compact_flag_for_send(&json!({
            "threadId": "t1",
            "prompt": "按最新权限执行",
            "compact": true,
            "permissionMode": "default",
            "model": "gpt-fixture",
            "composerDraft": {
                "text": "按最新权限执行",
                "compact": true,
                "permissionMode": "default",
                "skills": []
            }
        }));
        assert!(stripped.get("compact").is_none());
        assert!(stripped.get("permissionMode").is_none());
        assert!(stripped["composerDraft"].get("compact").is_none());
        assert!(stripped["composerDraft"].get("permissionMode").is_none());
        assert_eq!(stripped["prompt"], "按最新权限执行");
        assert_eq!(stripped["model"], "gpt-fixture");
        assert_eq!(stripped["composerDraft"]["text"], "按最新权限执行");

        // 2) 创建落盘与历史遗留定时消息到期派发均不得携带旧 permissionMode。
        let directory = tempfile::tempdir().unwrap();
        let bridge = Arc::new(SendBridge {
            calls: Default::default(),
            send_fails: Default::default(),
        });
        crate::tests::install_test_access_key(directory.path());
        let controller =
            HarnessController::with_test_backend(bridge.clone(), directory.path().to_path_buf())
                .unwrap();
        controller.publish_access_policy(&crate::RemoteAccessSettings {
            enabled: true,
            ..Default::default()
        });
        controller.tunnel.set_running(true);
        let device = {
            let mut auth = controller.auth.lock_state().await;
            let device = crate::Device {
                id: "scheduled-perm-device".into(),
                name: "定时权限清理测试".into(),
                token_hash: elves_core::sha256_hex("scheduled-perm-cookie"),
                client_id_hash: String::new(),
                created_at_ms: elves_core::now_ms(),
                expires_at_ms: elves_core::now_ms() + 3_600_000,
                last_seen_at_ms: elves_core::now_ms(),
                key_id: auth.access_key.as_ref().unwrap().id.clone(),
                public_origin: None,
            };
            auth.devices.push(device.clone());
            device
        };
        let thread_id = "01234567-89ab-4cde-8123-456789abcdef";
        let store = controller.engines.scheduled_messages().clone();
        let send_at = elves_core::now_ms() + 60_000;

        // 2a) 新创建定时消息落盘即剥离 permissionMode。
        let created = controller
            .execute(
                device.clone(),
                "create-strip-perm".into(),
                "createScheduledMessage".into(),
                json!({
                    "threadId": thread_id,
                    "prompt": "新建定时消息",
                    "model": "gpt-fixture",
                    "permissionMode": "default",
                    "composerDraft": { "text": "新建定时消息", "skills": [], "permissionMode": "default" },
                    "clientUserMessageId": "strip-perm-new",
                    "sendAtMs": send_at,
                    "scheduledAtMs": send_at
                }),
            )
            .await
            .unwrap();
        assert_eq!(created["state"], "completed", "{created}");
        {
            let state = store.state.lock().await;
            let saved = state
                .stored
                .messages
                .iter()
                .find(|m| m.thread_id == thread_id)
                .expect("新建定时消息应落盘");
            assert!(saved.payload.get("permissionMode").is_none());
            assert!(
                saved.payload["composerDraft"]
                    .get("permissionMode")
                    .is_none()
            );
        }

        // 2b) 模拟历史旧版已落盘（仍残留 permissionMode）的定时消息到期派发，send 载荷同样必须剥离。
        let legacy_send_at = elves_core::now_ms() + 65_000;
        {
            let mut state = store.state.lock().await;
            let now = elves_core::now_ms();
            state.stored.messages.push(ScheduledMessage {
                id: "legacy-perm-msg".into(),
                thread_id: thread_id.into(),
                payload: json!({
                    "threadId": thread_id,
                    "prompt": "历史落盘定时消息",
                    "model": "gpt-fixture",
                    "permissionMode": "default",
                    "composerDraft": { "text": "历史落盘定时消息", "skills": [], "permissionMode": "default" },
                    "clientUserMessageId": "legacy-perm-client"
                }),
                send_at_ms: legacy_send_at,
                device_id: device.id.clone(),
                key_id: device.key_id.clone(),
                status: "scheduled".into(),
                last_error: None,
                created_at_ms: now,
                updated_at_ms: now,
                dispatch_started: false,
                dispatch_id: None,
                compact_dispatched: false,
            });
        }
        let due = store.claim_due(legacy_send_at + 1).await;
        assert_eq!(due.len(), 2);
        for msg in due {
            store.dispatch(&controller, msg).await;
        }
        let sends: Vec<Value> = bridge
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(action, _)| action == "send")
            .map(|(_, payload)| payload.clone())
            .collect();
        assert_eq!(sends.len(), 2);
        for sent in sends {
            assert!(
                sent.get("permissionMode").is_none(),
                "派发载荷不得残留顶层 permissionMode：{sent}"
            );
            assert!(
                sent["composerDraft"].get("permissionMode").is_none(),
                "派发载荷不得残留 composerDraft.permissionMode：{sent}"
            );
        }
    }
}
