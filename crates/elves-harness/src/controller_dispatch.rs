mod authorized_dispatch;
mod backend_dispatch;
mod backend_sidebar;
mod command_receipts;
mod cross_project;
mod events_and_diagnostics;

use super::*;
use crate::item_ref::PayloadMut;
#[cfg(test)]
pub(crate) use command_receipts::{
    DEFAULT_COMMAND_SYNC_WAIT, FAST_ACK_SYNC_WAIT, command_sync_wait_budget,
};
pub(super) use cross_project::rewrite_cross_project_mentions_in_prompt;

/// 请求是否发往 AGY：新建看 `backend` 或 `instanceId`，已有会话看会话 ID。
fn targets_antigravity(payload: &Value) -> bool {
    payload["backend"] == "antigravity"
        || payload["instanceId"]
            .as_str()
            .is_some_and(|id| id.starts_with("antigravity:"))
        || payload["threadId"]
            .as_str()
            .is_some_and(antigravity::Antigravity::owns_id)
}

/// 请求是否发往 Claude，判断依据同上。
fn targets_claude(payload: &Value) -> bool {
    payload["backend"] == "claude"
        || payload["instanceId"]
            .as_str()
            .is_some_and(|id| id.starts_with("claude:"))
        || payload["threadId"]
            .as_str()
            .is_some_and(claude::Claude::owns_id)
}

impl HarnessController {
    pub(super) async fn call_authorized(
        &self,
        action: &str,
        payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 将大型状态机转移至堆帧执行，保证 `call_authorized` 外层 Future 体积恒为指针级，
        // 避免单函数连续多次 `.await`（及嵌套 Axum handler）在 Windows debug 1 MiB 线程栈下触发栈溢出。
        Box::pin(self.call_authorized_inner(action, payload, authorization)).await
    }

    pub(super) async fn call_authorized_inner(
        &self,
        action: &str,
        mut payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 安全防线：剥离客户端不得伪造的服务端内部下划线控制字段（如 _workspaceMentions / _queueEditFingerprint）。
        quote_refs::strip_internal_fields(&mut payload);
        if action == "editQueued" {
            // 必须在组装引用改写 prompt/quotes 前基于客户端原始输入预计算指纹，保证与浏览器只读核对一致。
            let fingerprint = queue_input::fingerprint(action, &payload);
            PayloadMut::new(&mut payload).set_queue_edit_fingerprint(json!(fingerprint));
        }
        if action == "nameConversation" {
            return self
                .engines
                .conversation_naming()
                .request(&payload, authorization)
                .await;
        }
        // 手动命名与自动标题写回共用锁；用户开始手动改名即停止该会话的后续自动更新。
        let _naming_serial = if action == "rename" {
            let id = payload["threadId"].as_str().unwrap_or("");
            let lock =
                crate::keyed_locks::keyed_lock(&self.engines.conversation_naming().locks, id).await;
            let guard = lock.lock_owned().await;
            authorization
                .prepare_dispatch()
                .await?
                .commit(|| self.engines.conversation_naming().manual(id))?;
            Some(guard)
        } else {
            None
        };
        if action == "openWorkspace" {
            // 工作区打开使用独立原生实现，但沿用持久回执，浏览器/网关重试不能重复启动应用。
            return open_in::dispatch(payload, authorization)
                .await
                .map_err(Into::into);
        }
        if action == "harnessDiagnostics" {
            return self.harness_diagnostics(&payload, authorization).await;
        }
        if matches!(
            action,
            "createScheduledMessage"
                | "cancelScheduledMessage"
                | "updateScheduledMessage"
                | "withdrawScheduledMessage"
        ) {
            return self
                .engines
                .scheduled_messages()
                .action(self, action, &payload, authorization)
                .await;
        }
        if action == "clearRecentPriority" {
            return Box::pin(self.clear_recent_priority(&payload, authorization)).await;
        }
        if action == "removeProject" {
            let result = self
                .engines
                .codex()
                .remove_project(&payload, authorization)
                .await?;
            self.publish_event(json!({"method":"remote/sidebarChanged"}));
            return Ok(result);
        }
        if action == "setPermissions" {
            return Box::pin(self.set_thread_permissions(&payload, authorization)).await;
        }
        self.prepare_authorized_permissions_and_mode(action, &mut payload)
            .await?;
        if matches!(
            action,
            "optimizePrompt" | "promptOptimization" | "cancelPromptOptimize"
        ) {
            // 提示词优化按设置中选定的 Codex / Claude 实例独立执行，不进入当前会话执行引擎准入。
            return execution::Scope::new(
                self.engines.codex().audit.clone(),
                action,
                &payload,
                Some(authorization),
            )
            .recorded(async {
                self.engines
                    .prompt_optimization()
                    .call(action, payload, &self.state_dir, authorization)
                    .await
            })
            .await;
        }
        let (post_ctx, pending_quote_commit) =
            Box::pin(self.prepare_authorized_dispatch_context(action, &mut payload, authorization))
                .await?;
        let value = match Box::pin(self.call_backend(action, payload, authorization)).await {
            Ok(value) => value,
            Err(error) => {
                if let Some(pending) = pending_quote_commit {
                    self.finalize_quote_commit_on_error(pending, &error).await;
                }
                return Err(error);
            }
        };
        if let Some(pending) = pending_quote_commit {
            self.finalize_quote_commit_on_ok(pending, &value).await;
        }
        Box::pin(self.post_process_authorized_response(action, post_ctx, value, authorization))
            .await
    }
}
