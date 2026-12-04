//! 会话命名的受理、累计、生成和恢复；不重发会话输入，也不把尝试过当作成功。
use std::sync::{Arc, Weak};
use std::time::Duration;

use anyhow::Context;
use serde_json::{Value, json};

use super::{Attempt, ConversationNaming, Record, Settings, checked_title, ordinary_text};
use crate::{HarnessAuthorization, HarnessController, now_ms};

// 用户确认明确失败最多补试三次，间隔为 30 秒、2 分钟、10 分钟；值为毫秒，未知结果不进入此重试。
const RETRY_DELAYS: [u64; 3] = [30_000, 120_000, 600_000];

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(super) struct UnknownOutcome(pub String);

pub(super) fn unknown(error: impl std::fmt::Display) -> anyhow::Error {
    UnknownOutcome(error.to_string()).into()
}

fn configuration(settings: &Settings) -> String {
    crate::hash(&serde_json::to_string(settings).unwrap())
}

pub(super) fn due(record: &Record, settings: &Settings) -> bool {
    if !settings.enabled || !record.force && (record.manual || record.title_source == "external") {
        return false;
    }
    record.force
        || record.generated_title.is_none() && record.first_prompt.is_some()
        || !record.side
            && settings.refresh_enabled
            && record.generated_title.is_some()
            && (record.messages.saturating_sub(record.checked_messages)
                >= settings.refresh_every_messages
                || record.chars.saturating_sub(record.checked_chars)
                    >= settings.refresh_after_chars)
}

pub(super) fn accepted_input(
    action: &str,
    payload: &Value,
    result: &Value,
) -> Option<(String, String, String)> {
    if !matches!(action, "create" | "send")
        || result["ok"] != true
        || result["queued"] == true
        || result["deliveryState"] == "queued"
        || result["deliveryState"] == "unknown"
        || result["confirmed"] == false
        || result["outcomeUnknown"] == true
    {
        return None;
    }
    let id = result["conversationId"]
        .as_str()
        .or_else(|| result["threadId"].as_str())
        .or_else(|| payload["threadId"].as_str())
        .filter(|s| !s.is_empty())?;
    let text = ordinary_text(crate::queue_input::prompt(payload).as_str().unwrap_or(""))?;
    // 直接发送与队列派发共用 clientUserMessageId；旧创建回执仅在缺少消息身份时按会话去重。
    let identity = result["clientUserMessageId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            payload["clientUserMessageId"]
                .as_str()
                .filter(|s| !s.is_empty())
        })
        .map(|id| format!("client:{id}"))
        .or_else(|| {
            result["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|id| format!("turn:{id}"))
        })
        .or_else(|| (action == "create").then(|| format!("create:{id}")))?;
    Some((id.to_owned(), crate::hash(&identity), text.to_owned()))
}

impl Record {
    pub(super) fn receive(&mut self, identity: String, text: &str) -> bool {
        if !self.seen_inputs.insert(identity) {
            return false;
        }
        self.messages = self.messages.saturating_add(1);
        self.chars = self.chars.saturating_add(text.chars().count() as u64);
        if self.first_prompt.is_none() {
            self.first_prompt = Some(text.chars().take(super::FIRST_INPUT_CHARS).collect());
        }
        self.updated_at = now_ms();
        true
    }
}

impl ConversationNaming {
    pub fn manual(&self, id: &str) -> anyhow::Result<()> {
        let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        self.change_record(&mut state, id, |record| {
            record.manual = true;
            record.title_source = "manual".into();
            record.revision = record.revision.checked_add(1).context("命名修订号已达上限")?;
            record.phase = "idle".into();
            record.force = false;
            record.notify_manual_failure = false;
            record.attempt = None;
            record.retry_at = None;
            record.updated_at = now_ms();
            Ok(())
        })
    }

    pub fn observe(self: &Arc<Self>, event: &Value) {
        // 用户要求压缩不触发检查也不清零。轮次完成、历史重放和工具输出均不参与计数。
        if event["method"] == "remote/settingsChanged" && event["params"]["kind"] == "preferences" {
            let ids = self
                .runtime
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .saved
                .records
                .keys()
                .cloned()
                .collect::<Vec<_>>();
            for id in ids {
                self.schedule(id);
            }
        }
    }

    pub fn accepted(self: &Arc<Self>, action: &str, payload: &Value, result: &Value, owner: &str) {
        if !matches!(action, "create" | "send") || result["ok"] != true {
            return;
        }
        let Some(id) = result["conversationId"]
            .as_str()
            .or_else(|| result["threadId"].as_str())
            .or_else(|| payload["threadId"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        else {
            return;
        };
        let input = accepted_input(action, payload, result);
        let owner = owner.to_owned();
        self.remember_owner(&id, &owner);
        let service = self.clone();
        crate::execution::spawn_inherited(async move {
            let Some(controller) = service.controller.get().and_then(Weak::upgrade) else {
                return;
            };
            let outcome = async {
                let settings = service.settings(&controller).await?;
                if crate::claude::Claude::is_subagent_id(&id)
                    || crate::antigravity::Antigravity::is_subagent_id(&id)
                {
                    return anyhow::Ok(());
                }
                let side = controller.harness.any_side(&id).await;
                let should_run = {
                    let mut state = service.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    let record = state.saved.records.entry(id.clone()).or_default();
                    record.owner = owner;
                    record.side = side;
                    // 入队只登记原授权；真正送达后的回执才产生计数，便于后台派发和重连共用。
                    if settings.enabled
                        && let Some((_, identity, text)) = input
                    {
                        record.receive(identity, &text);
                    }
                    let ready = settings.enabled && due(record, &settings);
                    if ready && matches!(record.phase.as_str(), "" | "idle") {
                        record.phase = "queued".into();
                    }
                    service.persist(&state)?;
                    ready
                };
                if should_run {
                    service.schedule(id.clone());
                }
                Ok(())
            }
            .await;
            if let Err(error) = outcome {
                // 后台消息受理失败仅记录诊断日志并静默更新非手动记录，绝不干扰并发的显式重生成请求。
                service.failed_for_revision(&controller, &id, None, &error, false);
            }
        });
    }

    pub fn remember_owner(&self, id: &str, owner: &str) {
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let record = state.saved.records.entry(id.to_owned()).or_default();
            if record.owner != owner {
                record.owner = owner.to_owned();
                if let Err(error) = self.persist(&state) {
                    self.log_failure(id, &error);
                }
            }
        }
    }

    pub fn accepted_existing(self: &Arc<Self>, id: &str, payload: &Value, result: &Value) {
        let owner = self
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .saved
            .records
            .get(id)
            .map(|r| r.owner.clone())
            .filter(|s| !s.is_empty());
        if let Some(owner) = owner {
            self.accepted("send", payload, result, &owner);
        }
    }

    async fn settings(&self, controller: &HarnessController) -> anyhow::Result<Settings> {
        let snapshot = controller.shared_settings.snapshot().await?;
        Ok(super::validate(
            &snapshot["settings"]["conversationNaming"],
            false,
        )?)
    }

    pub(super) fn start_recovery(self: &Arc<Self>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let weak = Arc::downgrade(self);
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let Some(service) = weak.upgrade() else {
                    return;
                };
                let Some(controller) = service.controller.get().and_then(Weak::upgrade) else {
                    return;
                };
                if !service
                    .settings(&controller)
                    .await
                    .is_ok_and(|settings| settings.enabled)
                {
                    continue;
                }
                let ids = {
                    let state = service.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    state
                        .saved
                        .records
                        .iter()
                        .filter(|(_, r)| !r.manual && r.title_source != "external" || r.force)
                        .filter(|(_, r)| {
                            matches!(r.phase.as_str(), "queued" | "retry")
                                && r.retry_at.is_none_or(|at| at <= now_ms())
                                || r.phase == "unknown"
                                    && r.attempt.as_ref().is_some_and(|a| a.generated.is_some())
                        })
                        .map(|(id, _)| id.clone())
                        .collect::<Vec<_>>()
                };
                for id in ids {
                    service.schedule(id);
                }
            }
        });
    }

    fn schedule(self: &Arc<Self>, id: String) {
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(again) = state.pending.get_mut(&id) {
                *again = true;
                return;
            }
            state.pending.insert(id.clone(), false);
        }
        let service = self.clone();
        crate::execution::spawn_inherited(async move {
            loop {
                if let Some(controller) = service.controller.get().and_then(Weak::upgrade) {
                    let mut revision = None;
                    if let Err(error) = service.run(&controller, &id, &mut revision).await {
                        service.failed_for_revision(&controller, &id, revision, &error, true);
                    }
                }
                let mut state = service.runtime.lock().unwrap_or_else(|e| e.into_inner());
                if !state.pending.get_mut(&id).is_some_and(std::mem::take) {
                    state.pending.remove(&id);
                    break;
                }
            }
        });
    }

    async fn context(
        &self,
        controller: &HarnessController,
        id: &str,
        initial: bool,
        sync: bool,
    ) -> anyhow::Result<Value> {
        if crate::claude::Claude::owns_id(id) {
            controller.claude.naming_context(id, initial, sync).await
        } else if crate::antigravity::Antigravity::owns_id(id) {
            controller.antigravity.naming_context(id, initial).await
        } else {
            controller.harness.naming_context(id, initial).await
        }
    }

    async fn run(
        &self,
        controller: &Arc<HarnessController>,
        id: &str,
        captured_revision: &mut Option<u64>,
    ) -> anyhow::Result<()> {
        let run_started = std::time::Instant::now();
        *captured_revision = self
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .saved
            .records
            .get(id)
            .map(|r| r.revision);
        let settings = self.settings(controller).await?;
        let config = configuration(&settings);
        let record = {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let Some(record) = state.saved.records.get_mut(id) else {
                return Ok(());
            };
            *captured_revision = Some(record.revision);
            // 关闭自动命名后需同步清零未消耗的手动失败提醒标记，避免同配置重开时误把配置补查当作当次手动点击。
            if !settings.enabled {
                if record.notify_manual_failure {
                    record.notify_manual_failure = false;
                    let _ = self.persist(&state);
                }
                return Ok(());
            }
            if !due(record, &settings) {
                return Ok(());
            }
            if record.phase == "unresolved"
                || record.phase == "unknown"
                    && record
                        .attempt
                        .as_ref()
                        .is_none_or(|a| a.generated.is_none())
            {
                return Ok(());
            }
            if record.configuration != config && record.phase != "unknown" {
                record.configuration = config.clone();
                record.retry_count = 0;
                record.retry_at = None;
                record.notify_manual_failure = false;
                record.phase = "queued".into();
                record.error = None;
            }
            if record.phase == "failed" || record.retry_at.is_some_and(|at| at > now_ms()) {
                return Ok(());
            }
            let result = record.clone();
            self.persist(&state)?;
            result
        };
        let device = controller
            .resolve_device(&record.owner, None)
            .await
            .context("命名所属设备授权已失效")?;
        let authorization = controller.authorization(device, Some("rename"));
        authorization.check().await?;
        let initial = record.generated_title.is_none() && !record.force;
        // unknown 核对只检查本地预期标题，不触发外部 WSL 同步，避免临时 WSL 异常将 unknown 永久降级为 unresolved。
        let context = self
            .context(controller, id, initial, record.phase != "unknown")
            .await?;
        let current_name = context["expectedName"].as_str().unwrap_or("");
        if record.phase == "unknown" {
            if let Some(attempt) = record.attempt.as_ref()
                && attempt.generated.as_deref() == Some(current_name)
                && record.configuration == config
            {
                let lock = self.rename_lock(id).await;
                let _rename = lock.lock().await;
                let _configuration = self.configuration.read().await;
                if self.settings(controller).await? == settings {
                    authorization.check().await?;
                    self.complete(controller, id, attempt, current_name)?;
                }
            }
            // 只读核对一次仍无法确认时等待用户处理，避免永久轮询已删除会话或反复弹同一错误。
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(current) = state
                .saved
                .records
                .get_mut(id)
                .filter(|r| r.revision == record.revision && r.phase == "unknown")
            {
                current.phase = "unresolved".into();
                current.notify_manual_failure = false;
                self.persist(&state)?;
            }
            return Ok(());
        }
        let title = context["title"].as_str().unwrap_or("");
        if initial && context["eligible"] != true && context["titleSource"] == "unknown" {
            anyhow::bail!("会话首条文字尚未同步，稍后重新核对命名");
        }
        if !record.force
            && (record
                .generated_title
                .as_deref()
                .is_some_and(|old| old != title)
                || initial && context["eligible"] != true)
        {
            // 不符合默认名条件只能证明来源不明，不能伪造用户手动改名；显式恢复自动命名后才能覆盖。
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(current) = state
                .saved
                .records
                .get_mut(id)
                .filter(|r| r.revision == record.revision)
            {
                current.title_source = "external".into();
                current.phase = "protected".into();
                current.notify_manual_failure = false;
                self.persist(&state)?;
            }
            return Ok(());
        }
        let mut effective_mode = if initial { "initial" } else { "refresh" };
        let mut new_turns_count: Option<usize> = None;
        let mut initial_user_chars: Option<usize> = None;
        let input = if initial {
            let first = context["firstUserMessage"]
                .as_str()
                .and_then(ordinary_text)
                .or_else(|| record.first_prompt.as_deref().and_then(ordinary_text));
            let Some(first) = first else { return Ok(()) };
            initial_user_chars = Some(first.chars().count());
            json!({"mode":"initial","maxTitleChars":settings.max_title_chars,"firstUserMessage":first})
        } else {
            let turns = context["messages"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            anyhow::ensure!(
                turns.iter().any(|turn| {
                    turn["users"]
                        .as_array()
                        .is_some_and(|users| !users.is_empty())
                }),
                "当前会话没有可用于命名的用户文字"
            );
            // 尚未生成过正式标题且仍为默认/预览名时，不能把截断预览或占位名当作已确认的 currentTitle 锚定模型：
            // 单轮场景直接走 initial 重新生成；多轮显式重生成则置空 currentTitle 并传入全量采样轮次。
            let uninitialized_title =
                record.generated_title.is_none() && context["eligible"] == true;
            if uninitialized_title && turns.len() == 1 {
                let first = turns[0]["users"][0]
                    .as_str()
                    .and_then(ordinary_text)
                    .or_else(|| record.first_prompt.as_deref().and_then(ordinary_text));
                let Some(first) = first else { return Ok(()) };
                effective_mode = "initial";
                initial_user_chars = Some(first.chars().count());
                json!({"mode":"initial","maxTitleChars":settings.max_title_chars,"firstUserMessage":first})
            } else if record.force {
                // 用户显式触发“重新生成标题 / 恢复自动命名”时，不再按 delta==0 只切末轮（避免末轮为提交短词时锁死旧名），
                // 将全部近期有效轮次作为评估主体并附带 forceRegenerate 标记。
                new_turns_count = Some(turns.len());
                let current_title_for_model = if uninitialized_title { "" } else { title };
                json!({
                    "mode": "refresh",
                    "forceRegenerate": true,
                    "maxTitleChars": settings.max_title_chars,
                    "currentTitle": current_title_for_model,
                    "earlierContext": [],
                    "newTurnsSinceLastCheck": turns,
                })
            } else {
                let delta_messages = record.messages.saturating_sub(record.checked_messages);
                let (earlier_context, new_turns) =
                    super::split_refresh_turns(turns, delta_messages);
                new_turns_count = Some(new_turns.len());
                json!({
                    "mode": "refresh",
                    "maxTitleChars": settings.max_title_chars,
                    "currentTitle": title,
                    "earlierContext": earlier_context,
                    "newTurnsSinceLastCheck": new_turns,
                })
            }
        };
        let mut attempt = Attempt {
            revision: record.revision,
            messages: record.messages,
            chars: record.chars,
            expected_name: current_name.to_owned(),
            generated: None,
        };
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let Some(current) = state
                .saved
                .records
                .get_mut(id)
                .filter(|r| r.revision == record.revision)
            else {
                return Ok(());
            };
            current.phase = "generating".into();
            current.attempt = Some(attempt.clone());
            current.attempted = true;
            self.persist(&state)?;
        }
        // 仅在真正发起模型推理期间占用全局并发槽位，避免上下文读取或 WSL I/O 长期占坑拖慢其他实例命名。
        let generate_started = std::time::Instant::now();
        let generated = {
            let _slot = self.slots.acquire().await?;
            match self
                .generate(controller, &settings, &input, &authorization)
                .await
            {
                Ok(text) => checked_title(&text, settings.max_title_chars),
                Err(error) => Err(error),
            }
        };
        let generate_ms = generate_started.elapsed().as_millis() as u64;
        let lock = self.rename_lock(id).await;
        let _rename = lock.lock().await;
        let _configuration = self.configuration.read().await;
        let current_settings = self.settings(controller).await?;
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if state
                .saved
                .records
                .get(id)
                .is_none_or(|r| r.revision != record.revision)
            {
                return Ok(());
            }
            if current_settings != settings {
                if let Some(current) = state.saved.records.get_mut(id) {
                    current.phase = "queued".into();
                    current.notify_manual_failure = false;
                    current.attempt = None;
                }
                self.persist(&state)?;
                return Ok(());
            }
        }
        let generated = generated?;
        authorization.check().await?;
        attempt.generated = Some(generated.clone());
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let current = state.saved.records.get_mut(id).context("命名记录已失效")?;
            current.phase = "applying".into();
            current.attempt = Some(attempt.clone());
            self.persist(&state)?;
        }
        if current_name != generated {
            controller
                .call_backend(
                    "rename",
                    json!({
                        "threadId":id,"title":generated,"expectedName":current_name
                    }),
                    &authorization,
                )
                .await
                .map_err(unknown)?;
        }
        self.complete(controller, id, &attempt, &generated)?;
        // 释放锁后再执行同步诊断日志写盘，避免持锁阻塞写操作。
        drop((_configuration, _rename));
        let stats = &context["contextStats"];
        let log_payload = if effective_mode == "initial" {
            json!({
                "threadId": id,
                "mode": "initial",
                "force": record.force,
                "userChars": initial_user_chars.unwrap_or(0),
                "assistantChars": 0,
                "truncated": false,
                "changed": current_name != generated,
                "generateMs": generate_ms,
                "elapsedMs": run_started.elapsed().as_millis() as u64,
            })
        } else {
            json!({
                "threadId": id,
                "mode": "refresh",
                "force": record.force,
                "turnsPassed": stats["turnsPassed"],
                "validTurns": stats["validTurns"],
                "turnsIncluded": stats["turnsIncluded"],
                "newTurns": new_turns_count,
                "truncated": stats["truncated"],
                "userChars": stats["userChars"],
                "assistantChars": stats["assistantChars"],
                "changed": current_name != generated,
                "generateMs": generate_ms,
                "elapsedMs": run_started.elapsed().as_millis() as u64,
            })
        };
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "remote_access.conversation_naming.completed",
            log_payload,
        );
        Ok(())
    }

    fn complete(
        &self,
        controller: &HarnessController,
        id: &str,
        attempt: &Attempt,
        title: &str,
    ) -> anyhow::Result<()> {
        let status = json!({"state":"completed","threadId":id,"title":title,"updatedAt":now_ms()});
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let Some(record) = state
                .saved
                .records
                .get_mut(id)
                .filter(|r| r.revision == attempt.revision)
            else {
                return Ok(());
            };
            record.generated_title = Some(title.to_owned());
            record.title_source = if record.manual { "manual" } else { "auto" }.into();
            // 用户要求成功检查才推进进度，检查期间新增的消息不能一起清零；保持原名也算一次成功检查。
            record.checked_messages = attempt.messages;
            record.checked_chars = attempt.chars;
            record.phase = "idle".into();
            record.attempt = None;
            record.force = false;
            record.notify_manual_failure = false;
            record.retry_count = 0;
            record.retry_at = None;
            record.error = None;
            state.saved.status = status.clone();
            self.persist(&state)?;
        }
        controller.publish_event(json!({"method":"remote/conversationNaming","params":status}));
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn failed(&self, controller: &HarnessController, id: &str, error: &anyhow::Error) {
        self.failed_for_revision(controller, id, None, error, true);
    }

    pub(super) fn failed_for_revision(
        &self,
        controller: &HarnessController,
        id: &str,
        expected_revision: Option<u64>,
        error: &anyhow::Error,
        allow_manual_notify: bool,
    ) {
        self.log_failure(id, error);
        let mut unknown = error.downcast_ref::<UnknownOutcome>().is_some();
        let mut manual_trigger = false;
        let mut status = json!({"state":if unknown {"unknown"} else {"failed"},"threadId":id,
            "manual":false,"message":format!("自动命名未完成：{error}"),"updatedAt":now_ms()});
        {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(record) = state.saved.records.get_mut(id) {
                // 旧后台任务在异步前置阶段被新 request() 抢占时（revision 已递增）必须放弃落盘，
                // 避免吞掉新请求的 notify_manual_failure 或写入 retry_at 阻塞显式重生成。
                if expected_revision.is_some_and(|rev| record.revision != rev) {
                    return;
                }
                if !allow_manual_notify && (record.force || record.notify_manual_failure) {
                    return;
                }
                if !record.force && (record.manual || record.title_source == "external") {
                    return;
                }
                // 只读核对自身失败不能把既有未知写回降级成可重试的生成请求。
                let reconciling = matches!(record.phase.as_str(), "unknown" | "unresolved");
                unknown |= reconciling || record.phase == "applying";
                manual_trigger = allow_manual_notify
                    && record.force
                    && !reconciling
                    && std::mem::take(&mut record.notify_manual_failure);
                status["state"] = json!(if unknown { "unknown" } else { "failed" });
                status["manual"] = json!(manual_trigger);
                if manual_trigger {
                    status["message"] = json!(format!("重新生成标题未完成：{error}"));
                }
                record.error = Some(error.to_string());
                if unknown {
                    record.phase = if reconciling { "unresolved" } else { "unknown" }.into();
                    record.retry_at = None;
                } else {
                    record.attempt = None;
                    record.retry_at = RETRY_DELAYS
                        .get(record.retry_count)
                        .map(|delay| now_ms() + delay);
                    record.retry_count += 1;
                    record.phase = if record.retry_at.is_some() {
                        "retry"
                    } else {
                        "failed"
                    }
                    .into();
                    status["retryAt"] = json!(record.retry_at);
                }
                status["canRetry"] = json!(!record.manual || record.force);
            }
            state.saved.status = status.clone();
            let _ = self.persist(&state);
        }
        // 用户要求自动命名应静默更新，后台自动命名出错或待核对时不再向用户弹出提醒；
        // 仅在用户于重命名弹窗主动触发“重新生成标题 / 恢复自动命名”首次立即失败时广播前端提示。
        if manual_trigger {
            controller.publish_event(json!({"method":"remote/conversationNaming","params":status}));
        }
    }

    pub async fn request(
        self: &Arc<Self>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("缺少会话 ID")?;
        let mode = payload["mode"].as_str().unwrap_or("");
        anyhow::ensure!(
            matches!(mode, "retry" | "regenerate" | "resume"),
            "命名操作无效"
        );
        let controller = &authorization.controller;
        let settings = self.settings(controller).await?;
        anyhow::ensure!(settings.enabled, "请先开启自动命名并选择命名模型");
        anyhow::ensure!(
            !crate::claude::Claude::is_subagent_id(id)
                && !crate::antigravity::Antigravity::is_subagent_id(id),
            "子智能体会话不参与自动命名"
        );
        authorization.check().await?;
        // 仅校验会话存在与可访问，不在此同步等外部 WSL 历史；真正后台执行 run() 时再按需同步。
        self.context(controller, id, false, false).await?;
        let side = controller.harness.any_side(id).await;
        let lock = self.rename_lock(id).await;
        let _rename = lock.lock().await;
        let permit = authorization.prepare_dispatch().await?;
        permit.commit(|| {
            let mut state = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            self.change_record(&mut state, id, |record| {
                anyhow::ensure!(
                    !matches!(record.phase.as_str(), "generating" | "applying"),
                    "当前命名仍在进行，请稍后重试"
                );
                if mode == "resume" {
                    record.manual = false;
                    record.title_source = "auto".into();
                }
                record.owner = authorization.device.id.clone();
                record.side = side;
                record.revision = record.revision.checked_add(1).context("命名修订号已达上限")?;
                record.force = true;
                record.notify_manual_failure = true;
                record.phase = "queued".into();
                record.attempt = None;
                record.retry_count = 0;
                record.retry_at = None;
                record.error = None;
                record.configuration = configuration(&settings);
                Ok(())
            })
        })?;
        self.schedule(id.to_owned());
        Ok(json!({"ok":true,"threadId":id,"state":"queued"}))
    }
}
