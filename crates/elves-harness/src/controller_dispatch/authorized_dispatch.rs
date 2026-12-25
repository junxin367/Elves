use super::super::*;
use super::cross_project::rewrite_cross_project_mentions_in_prompt;
use super::{targets_antigravity, targets_claude};
use crate::item_ref::PayloadMut;

/// `call_authorized_inner` 跨越后端调用所携带的后处理上下文，避免主分发函数堆积过多局部变量。
pub(super) struct AuthorizedPostContext {
    pub(super) context_thread_id: Option<String>,
    pub(super) codex_creation: bool,
    pub(super) creation_mode: Option<Value>,
    pub(super) creation_instance: String,
    pub(super) codex_request: bool,
    pub(super) detail_id: Option<String>,
    pub(super) fork_source_thread: Option<String>,
    pub(super) fork_turn_id: Option<String>,
    pub(super) naming_input: Option<Value>,
    pub(super) observed_priority: Option<u64>,
    pub(super) closing_side: Option<String>,
}

pub(super) type PendingQuoteCommit = (String, Option<String>, quote_refs::MessageQuoteEntry);

impl HarnessController {
    /// 校验 Ultra 边界、组装引用与跨项目 `@path` 提及，并捕获跨越后端调用所需的命名/权限/优先事项上下文。
    pub(super) async fn prepare_authorized_dispatch_context(
        &self,
        action: &str,
        payload: &mut Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<(AuthorizedPostContext, Option<PendingQuoteCommit>)> {
        let context_thread_id = payload["threadId"]
            .as_str()
            .filter(|id| {
                action == "thread"
                    && !claude::Claude::owns_id(id)
                    && !antigravity::Antigravity::owns_id(id)
            })
            .map(str::to_owned);
        let codex_creation = matches!(action, "create" | "forkThread")
            && payload["backend"] != "claude"
            && payload["backend"] != "antigravity"
            && !payload["instanceId"]
                .as_str()
                .is_some_and(|id| id.starts_with("claude:") || id.starts_with("antigravity:"))
            && !payload["threadId"].as_str().is_some_and(|id| {
                claude::Claude::owns_id(id) || antigravity::Antigravity::owns_id(id)
            });
        let creation_mode = codex_creation
            .then(|| payload.get("permissionMode").cloned())
            .flatten();
        let creation_instance = payload["instanceId"]
            .as_str()
            .unwrap_or("codex:local")
            .to_owned();
        let codex_request = payload["backend"] != "claude"
            && payload["backend"] != "antigravity"
            && !creation_instance.starts_with("claude:")
            && !creation_instance.starts_with("antigravity:")
            && !payload["threadId"].as_str().is_some_and(|id| {
                claude::Claude::owns_id(id) || antigravity::Antigravity::owns_id(id)
            });
        if codex_request
            && payload["reasoningEffort"] == "ultra"
            && !instance_settings::ultra_enabled(&self.state_dir, &creation_instance)?
        {
            return Err(
                ApiError::new(409, "当前实例未开放 Ultra 思考深度，请先在设置中开启").into(),
            );
        }
        let detail_id = (action == "thread")
            .then(|| payload["threadId"].as_str().map(str::to_owned))
            .flatten();
        let pending_quote_commit = Box::pin(self.prepare_authorized_quotes_and_mentions(
            action,
            payload,
            codex_request,
            authorization,
        ))
        .await?;
        let fork_source_thread = (action == "forkThread")
            .then(|| payload["threadId"].as_str().map(str::to_owned))
            .flatten();
        let fork_turn_id = (action == "forkThread")
            .then(|| {
                payload["turnId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .flatten();
        let naming_input = matches!(action, "create" | "send").then(|| {
            json!({"threadId":payload["threadId"],"prompt":queue_input::naming_prompt(payload),
                "clientUserMessageId":payload["clientUserMessageId"]})
        });
        if naming_input.is_some()
            && let Some(id) = payload["threadId"].as_str().filter(|s| !s.is_empty())
        {
            self.engines
                .conversation_naming()
                .remember_owner(id, &authorization.device.id);
        }
        if naming_input.is_some() && targets_antigravity(payload) {
            // 只标记用户的普通输入；ACP 后续确认不能把自主目标续跑或历史编辑重放计入命名。
            PayloadMut::new(payload).set_naming_input(true);
        }
        let observed_priority =
            (action == "sidebar").then(|| self.engines.codex().recent_priority.revision());
        // 临时侧边关闭即释放内容，和删除会话一样要清掉它的定时消息。
        let closing_side = (action == "closeSideThread")
            .then(|| payload["threadId"].as_str().map(str::to_owned))
            .flatten();
        Ok((
            AuthorizedPostContext {
                context_thread_id,
                codex_creation,
                creation_mode,
                creation_instance,
                codex_request,
                detail_id,
                fork_source_thread,
                fork_turn_id,
                naming_input,
                observed_priority,
                closing_side,
            },
            pending_quote_commit,
        ))
    }

    /// 处理 `clearRecentPriority`：以服务端自身状态核对空闲/已读/异常/等待与侧边状态后再清除优先事项。
    pub(super) async fn clear_recent_priority(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let clear_started = Instant::now();
        let invalid = || ApiError::new(400, "待清除的优先事项标识无效");
        let ids = payload["threadIds"]
            .as_array()
            .filter(|ids| !ids.is_empty() && ids.len() <= recent_priority::MAX_CLEAR_IDS)
            .ok_or_else(invalid)?
            .iter()
            .map(|id| notification_thread_id(id).ok_or_else(invalid))
            .collect::<Result<std::collections::HashSet<_>, _>>()?;
        let enabled_instances = parse_enabled_instance_ids(payload)?;
        let allow_error = payload["allowError"] == true;
        let priority = &self.engines.codex().recent_priority;
        let observed = priority.revision();
        // 各端传的是点击时看到的候选会话；服务仍以自身状态为准，不信任页面报告的已读、空闲或归属。
        // 仅核对 recent_priority::clearable 所需的空闲/已读/异常/等待与侧边状态，跳过无关的外部占用探测
        // （如 WSL `wsl.exe python3` 与 Claude `holders`/`discover_in`），并在无 Codex 候选时跳过 Codex 侧栏查询。
        let codex_enabled = enabled_instances
            .as_ref()
            .is_none_or(|enabled| enabled.iter().any(|id| id == "codex:local"));
        let needs_codex = codex_enabled
            && ids
                .iter()
                .any(|id| !claude::Claude::owns_id(id) && !antigravity::Antigravity::owns_id(id));
        let codex_started = Instant::now();
        let mut sidebar = if needs_codex {
            let mut value = self
                .call_codex_backend("sidebar", json!({}), authorization)
                .await
                .and_then(|value| native_result(value).map_err(Into::into))
                .map_err(|error| {
                    error
                        .downcast_ref::<ApiError>()
                        .cloned()
                        .unwrap_or_else(|| ApiError::new(503, "无法核对会话状态，优先事项未清除"))
                })?;
            instances::annotate_codex(&mut value);
            if let Some(enabled) = &enabled_instances {
                instances::filter_sidebar(&mut value, enabled);
            }
            value
        } else {
            json!({
                "ok": true,
                "recent": [],
                "pinnedThreads": [],
                "sideThreadsComplete": true,
                "sideThreadsError": null
            })
        };
        let codex_check_ms = if needs_codex {
            codex_started.elapsed().as_millis() as u64
        } else {
            0
        };
        let (claude_rows, antigravity_rows) = tokio::join!(
            self.engines
                .claude()
                .priority_clear_rows(enabled_instances.as_deref(), &ids),
            self.engines
                .antigravity()
                .priority_clear_rows(enabled_instances.as_deref(), &ids),
        );
        if let Some(recent) = sidebar["recent"].as_array_mut() {
            recent.extend(claude_rows);
            recent.extend(antigravity_rows);
        }
        if needs_codex {
            self.hydrate_priority_unread_state(&mut sidebar, &ids, authorization)
                .await;
        }
        let clear_result = authorization
            .prepare_dispatch()
            .await?
            .commit(|| priority.clear_with_snapshot_options(&sidebar, &ids, observed, allow_error));
        let mut requested_sample = ids.iter().copied().take(32).collect::<Vec<_>>();
        requested_sample.sort_unstable();
        let duration_ms = clear_started.elapsed().as_millis() as u64;
        match &clear_result {
            Ok(outcome) => {
                let _ = self.diagnostic_logger.append(
                    "remote_access.priority_clear",
                    json!({
                        "requestId":authorization.request_id,
                        "deviceId":authorization.device.id,
                        "requestedCount":ids.len(),
                        "requestedIdsSample":requested_sample,
                        "allowError":allow_error,
                        "removed":outcome.removed,
                        "observedRevision":observed,
                        "currentRevision":outcome.revision,
                        "usedCodexSidebar":needs_codex,
                        "codexCheckMs":codex_check_ms,
                        "durationMs":duration_ms,
                        "sideThreadsComplete":sidebar["sideThreadsComplete"],
                        "sideThreadsError":sidebar["sideThreadsError"],
                        "outcome":"completed",
                    }),
                );
            }
            Err(error) => {
                let message = error.to_string().chars().take(512).collect::<String>();
                let _ = self.diagnostic_logger.append(
                    "remote_access.priority_clear",
                    json!({
                        "requestId":authorization.request_id,
                        "deviceId":authorization.device.id,
                        "requestedCount":ids.len(),
                        "requestedIdsSample":requested_sample,
                        "allowError":allow_error,
                        "observedRevision":observed,
                        "currentRevision":priority.revision(),
                        "usedCodexSidebar":needs_codex,
                        "codexCheckMs":codex_check_ms,
                        "durationMs":duration_ms,
                        "sideThreadsComplete":sidebar["sideThreadsComplete"],
                        "sideThreadsError":sidebar["sideThreadsError"],
                        "outcome":"failed",
                        "error":message,
                    }),
                );
            }
        }
        let outcome = clear_result?;
        if outcome.removed != 0 {
            self.publish_event(json!({
                "method": "remote/sidebarChanged",
                "params": {
                    "reason": "priority",
                    "priorityRevision": outcome.revision,
                    "priorityEpoch": outcome.epoch,
                    "originDeviceId": authorization.device.id,
                    "originRequestId": authorization.request_id,
                }
            }));
        }
        Ok(json!({
            "ok": true,
            "removed": outcome.removed,
            "removedIds": outcome.removed_ids,
            "recentPriorityIds": outcome.recent_priority_ids,
            "priorityRevision": outcome.revision,
            "priorityEpoch": outcome.epoch,
        }))
    }

    /// 处理 `setPermissions`：校验子智能体/侧边边界、核对原会话身份后持久化会话级权限覆盖。
    pub(super) async fn set_thread_permissions(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .filter(|id| notification_thread_id(&json!(id)).is_some())
            .ok_or_else(|| ApiError::new(400, "会话 ID 无效"))?;
        if claude::Claude::is_subagent_id(id) || antigravity::Antigravity::is_subagent_id(id) {
            return Err(ApiError::new(403, "子智能体仅支持只读查看").into());
        }
        let is_claude = claude::Claude::owns_id(id);
        let is_antigravity = antigravity::Antigravity::owns_id(id);
        let _codex_serial = if !is_claude && !is_antigravity {
            Some(
                crate::keyed_locks::keyed_lock(&self.engines.codex().locks, id)
                    .await
                    .lock_owned()
                    .await,
            )
        } else {
            None
        };
        if !is_claude && !is_antigravity {
            self.engines.codex().check_deletion_barrier(id).await?;
        }
        // 用户要求侧边继承主会话权限且没有独立切换入口；接口同样禁止保存侧边权限覆盖。
        if self.engines.codex().any_side(id).await || self.engines.antigravity().is_side(id) {
            return Err(ApiError::new(409, "侧边会话沿用创建时继承的主会话权限").into());
        }
        // 只确认原会话身份，不恢复执行；实例来自服务端会话，不能由客户端改投环境。
        let context = self
            .call_backend("workspaceContext", payload.clone(), authorization)
            .await?;
        let backend = if is_claude {
            "claude"
        } else if is_antigravity {
            "antigravity"
        } else {
            "codex"
        };
        let instance = context["instanceId"].as_str().unwrap_or("codex:local");
        let mode = permissions::validate_mode(backend, &payload["permissionMode"])?;
        if backend == "claude" {
            return self
                .engines
                .claude()
                .set_permissions(id, mode, authorization)
                .await
                .map_err(claude::api_error);
        }
        if backend == "antigravity" {
            return self
                .engines
                .antigravity()
                .command_action(
                    elves_protocol_types::action::CommandAction::SetPermissions,
                    &json!({"threadId":id,"permissionMode":mode}),
                    authorization,
                )
                .await
                .map_err(antigravity::api_error);
        }
        let revision = self
            .engines
            .permissions()
            .save(id, instance, mode, authorization)
            .await?;
        // AC-R2-08：同步最新目标权限至 Codex 投影，并实时刷新该会话挂起审批卡的顶栏内联原因提示。
        self.engines
            .codex()
            .sync_target_permission_mode(id, mode)
            .await;
        let result = json!({"ok":true,"threadId":id,"instanceId":instance,
            "permissionMode":mode,"permissionRevision":revision,"appliesTo":"nextTurn"});
        self.publish_event(json!({"method":"thread/settings/updated","params":result}));
        Ok(result)
    }

    /// 注入会话级权限覆盖、校验 `sendMode` 与队列插入锚点，并按服务端规则重新解析 `permissionConfig`。
    pub(super) async fn prepare_authorized_permissions_and_mode(
        &self,
        action: &str,
        payload: &mut Value,
    ) -> anyhow::Result<()> {
        // AC-R2-06：针对已有会话的动作统一先剥离客户端/外部载荷夹带的旧或伪造权限字段，
        // 仅由下方服务端查询到的该会话真实 `selection` 按需注入。
        let is_existing_thread_action =
            !matches!(action, "create" | "warmSession" | "setPermissions")
                && (payload["threadId"]
                    .as_str()
                    .is_some_and(|id| !id.trim().is_empty())
                    || matches!(
                        action,
                        "send"
                            | "retryTurn"
                            | "setGoal"
                            | "updateGoal"
                            | "compact"
                            | "editMessage"
                            | "steerQueued"
                            | "createSideThread"
                            | "forkThread"
                    ));
        if is_existing_thread_action && let Some(obj) = payload.as_object_mut() {
            obj.remove("permissionMode");
            obj.remove("permissionConfig");
        }
        if matches!(
            action,
            "send"
                | "retryTurn"
                | "setGoal"
                | "editMessage"
                | "steerQueued"
                | "createSideThread"
                | "forkThread"
        ) {
            let _perm_stage = send_timing::stage("permissionLookupMs");
            if let Some(selection) = match payload["threadId"].as_str() {
                Some(id) if claude::Claude::owns_id(id) => {
                    self.engines.claude().permission_selection(id).await?
                }
                Some(id) if antigravity::Antigravity::owns_id(id) => None,
                Some(id) => self.engines.permissions().get(id).await,
                None => None,
            } {
                if payload.get("instanceId").is_some_and(|instance| {
                    instance.as_str() != Some(selection.instance_id.as_str())
                }) {
                    return Err(ApiError::new(409, "会话权限所属实例已变化").into());
                }
                // 用户要求会话选择只影响该会话；发送前带入覆盖，不改写实例全局配置。
                payload["permissionMode"] = json!(selection.mode);
            }
        }
        // OPT-003：在统一执行入口校验 sendMode 枚举与动作/互斥边界，确保内部调用与 HTTP 入口口径一致；
        // 定时消息到期内部调用 send 不携带 sendMode，天然保持安全入队、绝不在执行中插队引导。
        validate_send_mode_payload(action, payload)?;
        validate_queue_insert_anchor_payload(action, payload)?;
        if let Some(mode) = payload.get("permissionMode") {
            let _perm_stage = send_timing::stage("permissionLookupMs");
            let backend = if targets_claude(payload) {
                "claude"
            } else if targets_antigravity(payload) {
                "antigravity"
            } else {
                "codex"
            };
            permissions::validate_mode(backend, mode)?;
            // 覆盖值由服务器重新解析，不能信任客户端提供的任意批准策略或文件目录。
            if let Some(obj) = payload.as_object_mut() {
                obj.remove("permissionConfig");
            }
            if backend == "codex"
                && !matches!(action, "create" | "createSideThread" | "warmSession")
                && payload["permissionMode"] == "configured"
            {
                payload["permissionConfig"] = self.engines.codex().configured_permissions().await?;
            }
        }
        Ok(())
    }

    /// 预处理引用组装、跨项目 `@path` 路径改写与 Codex 工作区行内 mention 提取。
    pub(super) async fn prepare_authorized_quotes_and_mentions(
        &self,
        action: &str,
        payload: &mut Value,
        codex_request: bool,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Option<PendingQuoteCommit>> {
        // OPT-011：前端分传纯提问 `prompt` + 结构化 `quotes`，由后端单一真源完成校验与「引用在前、提问在后」纯净 Markdown 组装，
        // 同步生成隔离的默认标题与自动命名源文本；写前仅纯内存暂存旁路索引，确认接受后再经 blocking 池落盘。
        // 全部辅助异步分支均通过 `Box::pin(...)` 在堆帧执行，避免内联叠加进 `call_authorized` 状态机撑爆 Windows 栈帧。
        if codex_request
            && action == "editMessage"
            && let Some(tid) = payload["threadId"].as_str().filter(|s| !s.is_empty())
            && let Some(prev_targets) =
                Box::pin(self.prepare_edit_previous_quote_paths(tid, authorization)).await
        {
            PayloadMut::new(payload).set_previous_quote_workspace_paths(prev_targets);
        }
        let pending_quote_commit =
            Box::pin(self.prepare_quote_submission(action, payload, codex_request, authorization))
                .await?;
        // 用户选择方案 A + 5A：覆盖全部写入动作（create / send / setGoal / editMessage / editQueued，含目标模式跨项目 @file），
        // 即使未携带 quotes 也要处理跨项目 `@path` 解析为受信任原项目真实绝对路径（三端通用），
        // 并为 Codex 提取本机与跨项目行内 `@path` 写入 `_workspaceMentions`（目标模式无跨项目提及时跳过额外 workspaceContext 查询）。
        if pending_quote_commit.is_none()
            && matches!(
                action,
                "create" | "send" | "setGoal" | "editMessage" | "editQueued"
            )
        {
            let cross =
                Box::pin(self.resolve_cross_project_paths(payload, &[], authorization)).await?;
            if cross.has_display_paths() {
                if let Some(raw_prompt) = payload["prompt"].as_str() {
                    let rewritten = rewrite_cross_project_mentions_in_prompt(
                        raw_prompt,
                        payload,
                        &cross,
                        &mut [],
                    )?;
                    if rewritten != raw_prompt {
                        payload["prompt"] = json!(rewritten);
                    }
                } else if let Some(raw_objective) = payload["objective"].as_str() {
                    let rewritten = rewrite_cross_project_mentions_in_prompt(
                        raw_objective,
                        payload,
                        &cross,
                        &mut [],
                    )?;
                    if rewritten != raw_objective {
                        payload["objective"] = json!(rewritten);
                    }
                }
            }
            let is_goal = action == "setGoal" || payload["goalMode"] == true;
            if codex_request && (!is_goal || cross.has_display_paths()) {
                Box::pin(self.resolve_codex_workspace_mentions(
                    payload,
                    None,
                    Some(&cross),
                    action == "editMessage",
                    authorization,
                ))
                .await;
            }
        }
        Ok(pending_quote_commit)
    }

    /// 统一收敛旁路引用暂存：满足提交条件且有已知会话 ID 时落盘，否则丢弃。
    async fn finish_quote_commit(&self, pending: PendingQuoteCommit, should_commit: bool) {
        let (pending_key, target_tid, entry) = pending;
        if should_commit && let Some(tid) = target_tid {
            let quote_refs_commit = self.engines.quote_refs().clone();
            let _ = tokio::task::spawn_blocking(move || {
                quote_refs_commit.commit_pending(&pending_key, &tid, entry);
            })
            .await;
        } else {
            self.engines.quote_refs().discard_pending(&pending_key);
        }
    }

    /// 后端返回错误时收敛旁路引用暂存：明确拒绝丢弃，已有会话结果未知时保守落盘。
    pub(super) async fn finalize_quote_commit_on_error(
        &self,
        pending: PendingQuoteCommit,
        error: &anyhow::Error,
    ) {
        // 仅明确拒绝（!outcome_unknown）或新建会话无已知 threadId 时丢弃暂存；
        // 已有会话在“结果未知”（如传输断连/确认通道关闭）时须同 Ok(outcomeUnknown) 一样落盘，
        // 防止实际已写入原生历史的消息永久丢失旁路引用索引。
        let definite_reject = error
            .downcast_ref::<ApiError>()
            .is_some_and(|api_err| !api_err.outcome_unknown);
        self.finish_quote_commit(pending, !definite_reject).await;
    }

    /// 后端返回 `Ok` 后收敛旁路引用暂存：确认接受或 `outcomeUnknown` 时落盘，否则丢弃。
    pub(super) async fn finalize_quote_commit_on_ok(
        &self,
        pending: PendingQuoteCommit,
        value: &Value,
    ) {
        let (pending_key, target_tid, entry) = pending;
        let committed_tid = value["conversationId"]
            .as_str()
            .or_else(|| value["threadId"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or(target_tid);
        let should_commit = value["ok"] == true || value["outcomeUnknown"] == true;
        self.finish_quote_commit((pending_key, committed_tid, entry), should_commit)
            .await;
    }

    /// 后端调用成功后的统一后处理：分叉拷贝引用、清理定时消息、优先事项/定时消息标注、命名回调、模型过滤、权限落盘与上下文回填。
    pub(super) async fn post_process_authorized_response(
        &self,
        action: &str,
        ctx: AuthorizedPostContext,
        mut value: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if action == "forkThread"
            && value["ok"] == true
            && let Some(source_id) = ctx.fork_source_thread.as_deref()
            && let Some(new_id) = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
                .filter(|s| !s.is_empty())
        {
            Box::pin(self.copy_forked_thread_quotes(
                source_id,
                new_id,
                ctx.fork_turn_id.as_deref(),
                &value,
                authorization,
            ))
            .await;
        }
        let _post_accept_stage = send_timing::stage("postAcceptMs");
        let removed_thread = if action == "deleteThread" && value["deleted"] == true {
            value["threadId"].as_str().map(str::to_owned)
        } else {
            // 仅临时侧边关闭释放时清理定时消息；持久侧边仅关闭标签（historyRetained: true）时保留原定时消息。
            ctx.closing_side
                .filter(|_| value["ok"] == true && value["historyRetained"] != true)
        };
        if let Some(id) = removed_thread {
            self.engines.scheduled_messages().remove_thread(&id).await;
            let quote_refs_rm = self.engines.quote_refs().clone();
            let id_rm = id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                quote_refs_rm.remove_thread(&id_rm);
            })
            .await;
        }
        let priority = &self.engines.codex().recent_priority;
        if let Some(observed) = ctx.observed_priority
            && value["ok"] == true
            && priority.annotate(&mut value, observed)
        {
            self.publish_event(
                json!({"method":"remote/sidebarChanged","params":{"reason":"priority"}}),
            );
        }
        // 定时消息属于 Harness 自有存储；在三类实例目录合并后统一补摘要，不改变原优先事项名单。
        if action == "sidebar" && value["ok"] == true {
            // OPT-026：三实例归属、置顶和优先事项计算完成后再投影可见列表，不删除或改写原记录。
            self.engines.codex().apply_project_visibility(&mut value);
            self.engines
                .scheduled_messages()
                .annotate_sidebar(&mut value)
                .await;
        }
        if matches!(action, "thread" | "history" | "relatedThreads") && value["ok"] == true {
            self.engines
                .scheduled_messages()
                .annotate_response(action, &mut value)
                .await;
        }
        // 没有首轮的主会话分支也应出现在所有端；仅浏览和恢复旧会话不产生创建回执。
        if value["ok"] == true
            && matches!(action, "create" | "forkThread")
            && let Some(id) = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
        {
            priority.promote(id);
            self.publish_event(
                json!({"method":"remote/sidebarChanged","params":{"reason":"priority"}}),
            );
        }
        if let Some(input) = ctx.naming_input {
            self.engines.conversation_naming().accepted(
                action,
                &input,
                &value,
                &authorization.device.id,
            );
        }
        if ctx.codex_request && action == "models" {
            instance_settings::filter_models(
                &mut value,
                instance_settings::ultra_enabled(&self.state_dir, &ctx.creation_instance)?,
            );
            value = instance_settings::decorate_model_visibility(
                &self.state_dir,
                &ctx.creation_instance,
                value,
            )?;
        }
        if let Some(mode) = ctx
            .creation_mode
            .or_else(|| ctx.codex_creation.then(|| value["permissionMode"].clone()))
            .and_then(|mode| mode.as_str().map(str::to_owned))
        {
            if let Some(id) = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
            {
                if let Err(error) = self
                    .engines
                    .permissions()
                    .save(id, &ctx.creation_instance, &mode, authorization)
                    .await
                {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.permissions.persist_failed",
                        json!({"threadId":id,"error":error.to_string()}),
                    );
                    value["permissionWarning"] = json!(
                        "本轮已使用所选权限，但会话权限保存失败，请重新选择；不要重复发送消息"
                    );
                } else if !claude::Claude::owns_id(id) && !antigravity::Antigravity::owns_id(id) {
                    self.engines
                        .codex()
                        .sync_target_permission_mode(id, &mode)
                        .await;
                }
            }
        }
        if let Some(id) = ctx.detail_id
            && let Some(selection) = self.engines.permissions().get(&id).await
            && value["thread"].is_object()
            && value["thread"]["serviceSide"] != true
        {
            value["thread"]["permissionMode"] = json!(selection.mode);
            value["thread"]["permissionRevision"] = json!(selection.revision);
        }
        if let Some(thread_id) = ctx.context_thread_id
            && context_usage::needs_usage(&value, &thread_id)
        {
            let value = Box::pin(self.fill_context_usage_missing(thread_id, value)).await;
            authorization.check().await?;
            return Ok(value);
        }
        Ok(value)
    }

    /// 【向后兼容惰性导入（因 v0.1.3 后直接升至 v0.2.0 未发中间小版本，保障旧版升级用户冷历史数据平滑只读迁入；用户要求计划退役版本：v0.2.2 移除旧 `{id}.json` 兼容读；
    /// 已登记于 `docs/待跟进/架构优化方向索引.md`）】
    ///
    /// 当升级前的旧 Claude / Antigravity 会话首次访问规范化只读端点且尚未落入 `session-store.db` 时，
    /// 按 `thread_id` 执行单飞（singleflight）去重，仅由首个请求从对应后端只读导出规范化快照并幂等导入
    /// 全部 5 张表（含自动拆离大输出与 Token 历史账本），避免并发冷读重复反序列化几十 MB `{id}.json`；
    /// 全程通过镜像代次水位保护，防止与并发保存或删除乱序覆盖、更不会复活已删除会话。
    async fn ensure_session_store_imported(
        &self,
        action: &str,
        thread_id: &str,
    ) -> Result<(), ApiError> {
        if self
            .engines
            .session_store()
            .get_session_meta(thread_id.to_owned())
            .await
            .map_err(|error| session_store_read_error(action, thread_id, error))?
            .is_some()
        {
            return Ok(());
        }

        let is_claude = claude::Claude::owns_id(thread_id);
        let is_antigravity = !is_claude && antigravity::Antigravity::owns_id(thread_id);
        if !is_claude && !is_antigravity {
            return Ok(());
        }

        let _lease = self
            .engines
            .session_store()
            .acquire_lazy_import_lease(thread_id)
            .await;

        // 单飞锁内二次检查：同会话并发首读的后续等待者在此直接命中并返回，避免重复反序列化旧侧文件。
        if self
            .engines
            .session_store()
            .get_session_meta(thread_id.to_owned())
            .await
            .map_err(|error| session_store_read_error(action, thread_id, error))?
            .is_some()
        {
            return Ok(());
        }

        // 若导出期间恰好发生仅改标题等元数据镜像推进代次（导致首次 lazy_import_if_missing 返回 false 且库内仍空），
        // 最多重读 1 次最新快照补齐导入；若会话已被删除则 export 返回 None，绝不复活已删会话。
        for attempt in 0..2 {
            let seen_generation = self
                .engines
                .session_store()
                .current_mirror_generation(thread_id);

            let exported = if is_claude {
                self.engines
                    .claude()
                    .export_session_store_snapshot(thread_id)
                    .await
            } else {
                self.engines
                    .antigravity()
                    .export_session_store_snapshot(thread_id)
                    .await
            };

            let Some((meta, legacy_payload)) = exported else {
                break;
            };

            let imported = self
                .engines
                .session_store()
                .lazy_import_if_missing(seen_generation, meta, legacy_payload)
                .await
                .map_err(|error| session_store_read_error(action, thread_id, error))?;
            if imported || attempt > 0 {
                break;
            }
            if self
                .engines
                .session_store()
                .get_session_meta(thread_id.to_owned())
                .await
                .map_err(|error| session_store_read_error(action, thread_id, error))?
                .is_some()
            {
                break;
            }
        }
        Ok(())
    }

    /// ARCH-R01：读取前比对所属后端当前内容代次与 `session_meta.content_generation`，
    /// 镜像落后时严格按「内存主数据 → 等待在途镜像（最多 2 秒）→ 返回带错误码的同步中失败」顺序处理，
    /// 绝不向只读端点返回过期旧内容。
    async fn resolve_session_store_read_source(
        &self,
        action: &str,
        thread_id: &str,
    ) -> Result<SessionStoreReadSource, ApiError> {
        let expected_gen = self
            .engines
            .session_store()
            .expected_content_generation(thread_id);
        let expected_deleted = self.engines.session_store().is_expected_deleted(thread_id);
        let memory_snapshot = self.loaded_backend_memory_snapshot(thread_id);
        let has_unmirrored_turns = memory_snapshot
            .as_ref()
            .is_some_and(|mem| mem.has_unmirrored_turns);

        if expected_gen == 0 && !expected_deleted && !has_unmirrored_turns {
            self.ensure_session_store_imported(action, thread_id)
                .await?;
            return Ok(SessionStoreReadSource::Sqlite);
        }

        let db_meta = self
            .engines
            .session_store()
            .get_session_meta(thread_id.to_owned())
            .await
            .map_err(|error| session_store_read_error(action, thread_id, error))?;

        if expected_deleted {
            if db_meta.is_none() {
                return Ok(SessionStoreReadSource::Deleted);
            }
            let caught_up = self
                .engines
                .session_store()
                .wait_for_content_generation(
                    thread_id,
                    expected_gen,
                    SESSION_STORE_SYNC_WAIT_TIMEOUT,
                )
                .await;
            if caught_up {
                let recheck = self
                    .engines
                    .session_store()
                    .get_session_meta(thread_id.to_owned())
                    .await
                    .map_err(|error| session_store_read_error(action, thread_id, error))?;
                if recheck.is_none() {
                    return Ok(SessionStoreReadSource::Deleted);
                }
            }
            return Err(session_store_syncing_error());
        }

        let db_fresh = !has_unmirrored_turns
            && db_meta
                .as_ref()
                .is_some_and(|meta| meta.content_generation >= expected_gen);
        if db_fresh {
            return Ok(SessionStoreReadSource::Sqlite);
        }

        // 镜像落后处理顺序 1：会话已加载在内存中时，直接从内存主数据取同一窗口/目录/延迟输出。
        if let Some(mem) = memory_snapshot {
            return Ok(SessionStoreReadSource::Memory(mem));
        }

        // 镜像落后处理顺序 2：会话未加载在内存中时，等待在途镜像最多 2 秒。
        let caught_up = self
            .engines
            .session_store()
            .wait_for_content_generation(thread_id, expected_gen, SESSION_STORE_SYNC_WAIT_TIMEOUT)
            .await;
        if caught_up {
            let recheck = self
                .engines
                .session_store()
                .get_session_meta(thread_id.to_owned())
                .await
                .map_err(|error| session_store_read_error(action, thread_id, error))?;
            if self.engines.session_store().is_expected_deleted(thread_id) && recheck.is_none() {
                return Ok(SessionStoreReadSource::Deleted);
            }
            if recheck
                .as_ref()
                .is_some_and(|meta| meta.content_generation >= expected_gen)
            {
                return Ok(SessionStoreReadSource::Sqlite);
            }
        }

        // 镜像落后处理顺序 3：等待后仍然落后，返回带错误码的失败，由前端按现有重试提示处理。
        Err(session_store_syncing_error())
    }

    fn loaded_backend_memory_snapshot(
        &self,
        thread_id: &str,
    ) -> Option<session_store_bridge::LoadedSessionMemorySnapshot> {
        if claude::Claude::owns_id(thread_id) {
            self.engines
                .claude()
                .loaded_session_store_memory_snapshot(thread_id)
        } else if antigravity::Antigravity::owns_id(thread_id) {
            self.engines
                .antigravity()
                .loaded_session_store_memory_snapshot(thread_id)
        } else {
            None
        }
    }

    /// 受鉴权只读分发：`POST /api/read/turnIndex`（及 Read-Over-WS `turnIndex`）。
    /// - Claude / Antigravity：查 `session_turn_index` 轻目录（镜像落后时按内存→等待 2 秒→同步中错误降级）；
    /// - Codex（ARCH-R04 / OPT-012）：经原生 `app-server` 公开 `thread/turns/list(itemsView: "summary")` 读取轻目录。
    pub(crate) async fn read_turn_index(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<Value, ApiError> {
        let thread_id = parse_session_store_thread_id(payload)?.to_owned();
        authorization.check().await.map_err(authorization_error)?;
        let entries = if !claude::Claude::owns_id(&thread_id)
            && !antigravity::Antigravity::owns_id(&thread_id)
        {
            if self
                .engines
                .codex()
                .should_query_navigation(&thread_id)
                .await
            {
                self.engines
                    .codex()
                    .read_turn_index(&thread_id)
                    .await
                    .map_err(|error| codex_navigation_read_error("turnIndex", &thread_id, error))?
            } else {
                Vec::new()
            }
        } else {
            match self
                .resolve_session_store_read_source("turnIndex", &thread_id)
                .await?
            {
                SessionStoreReadSource::Deleted => Vec::new(),
                SessionStoreReadSource::Memory(mem) => {
                    session_store_bridge::build_user_index_from_turns(
                        &thread_id,
                        &mem.turns,
                        mem.updated_at_ms,
                        session_store_bridge::DEFAULT_DEFER_OUTPUT_BYTES,
                    )
                }
                SessionStoreReadSource::Sqlite => self
                    .engines
                    .session_store()
                    .list_user_index(thread_id.clone())
                    .await
                    .map_err(|error| session_store_read_error("turnIndex", &thread_id, error))?,
            }
        };
        Ok(json!({
            "ok": true,
            "threadId": thread_id,
            "entries": entries,
        }))
    }

    /// 受鉴权只读分发：`POST /api/read/turnsAround`（及 Read-Over-WS `turnsAround`）。
    /// - Claude / Antigravity：按 `turnSeq` 或 `turnId` 双向窗口定位轻量轮次并经 `public_sanitize` 清洗；
    /// - Codex（ARCH-R04 / OPT-012）：经原生 `app-server` 公开 `thread/turns/list(itemsView: "notLoaded")` +
    ///   `thread/items/list(limit: 40)` 仅加载目标附近最多 3 个轮次。
    pub(crate) async fn read_turns_around(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<Value, ApiError> {
        let thread_id = parse_session_store_thread_id(payload)?.to_owned();
        let (turn_seq, turn_id) = parse_turns_around_anchor(payload)?;
        let before = parse_turns_around_half_window(payload, "before")?;
        let after = parse_turns_around_half_window(payload, "after")?;
        authorization.check().await.map_err(authorization_error)?;

        if !claude::Claude::owns_id(&thread_id) && !antigravity::Antigravity::owns_id(&thread_id) {
            let window = if self
                .engines
                .codex()
                .should_query_navigation(&thread_id)
                .await
            {
                self.engines
                    .codex()
                    .read_turns_around(&thread_id, turn_seq, turn_id.as_deref(), before, after)
                    .await
                    .map_err(|error| {
                        codex_navigation_read_error("turnsAround", &thread_id, error)
                    })?
            } else {
                session_store_bridge::TurnWindow {
                    session_id: thread_id.clone(),
                    anchor_turn_seq: None,
                    turns: Vec::new(),
                    has_older: false,
                    has_newer: false,
                    total_turns: 0,
                }
            };
            return Ok(json!({
                "ok": true,
                "threadId": thread_id,
                "anchorTurnSeq": window.anchor_turn_seq,
                "turns": window.turns,
                "hasOlder": window.has_older,
                "hasNewer": window.has_newer,
                "totalTurns": window.total_turns,
            }));
        }

        let (mut window, memory_meta) = match self
            .resolve_session_store_read_source("turnsAround", &thread_id)
            .await?
        {
            SessionStoreReadSource::Deleted => (
                session_store_bridge::TurnWindow {
                    session_id: thread_id.clone(),
                    anchor_turn_seq: None,
                    turns: Vec::new(),
                    has_older: false,
                    has_newer: false,
                    total_turns: 0,
                },
                None,
            ),
            SessionStoreReadSource::Memory(mem) => {
                let window = session_store_bridge::query_turns_around_from_turns(
                    &thread_id,
                    &mem.turns,
                    turn_seq,
                    turn_id.as_deref(),
                    before,
                    after,
                    mem.updated_at_ms,
                    session_store_bridge::DEFAULT_DEFER_OUTPUT_BYTES,
                )
                .map_err(|error| session_store_read_error("turnsAround", &thread_id, error))?;
                (window, Some((mem.backend, mem.native_id)))
            }
            SessionStoreReadSource::Sqlite => {
                let window = self
                    .query_turns_around_from_sqlite(
                        &thread_id,
                        turn_seq,
                        turn_id.as_deref(),
                        before,
                        after,
                    )
                    .await?;
                (window, None)
            }
        };

        if !window.turns.is_empty() {
            let is_claude_id = claude::Claude::owns_id(&thread_id);
            let is_antigravity_id = !is_claude_id && antigravity::Antigravity::owns_id(&thread_id);
            let (backend_hint, fallback_native_id) = if let Some((backend, native_id)) = memory_meta
            {
                (Some(backend.to_owned()), native_id)
            } else if is_claude_id {
                (Some("claude".to_owned()), String::new())
            } else {
                let meta = self
                    .engines
                    .session_store()
                    .get_session_meta(thread_id.clone())
                    .await
                    .map_err(|error| session_store_read_error("turnsAround", &thread_id, error))?;
                let backend = meta.as_ref().map(|item| item.backend.clone());
                let native = meta.map(|item| item.native_id).unwrap_or_default();
                (backend, native)
            };

            if is_claude_id
                || backend_hint
                    .as_deref()
                    .is_some_and(|b| b.eq_ignore_ascii_case("claude"))
            {
                for turn in &mut window.turns {
                    elves_protocol_types::merge_turn_internal_meta(
                        &mut turn.payload,
                        &turn.internal_meta,
                    );
                }
                self.engines.claude().project_session_store_turns(
                    &thread_id,
                    window.turns.iter_mut().map(|turn| &mut turn.payload),
                );
            } else if is_antigravity_id
                || backend_hint
                    .as_deref()
                    .is_some_and(|b| b.eq_ignore_ascii_case("antigravity"))
            {
                for turn in &mut window.turns {
                    elves_protocol_types::merge_turn_internal_meta(
                        &mut turn.payload,
                        &turn.internal_meta,
                    );
                }
                self.engines.antigravity().project_session_store_turns(
                    &thread_id,
                    &fallback_native_id,
                    window.turns.iter_mut().map(|turn| &mut turn.payload),
                );
            } else {
                for turn in &mut window.turns {
                    elves_protocol_types::public_sanitize::sanitize_public_turn(
                        &mut turn.payload,
                        elves_protocol_types::public_sanitize::SanitizeProfile::Strict,
                    );
                }
            }
        }

        Ok(json!({
            "ok": true,
            "threadId": thread_id,
            "anchorTurnSeq": window.anchor_turn_seq,
            "turns": window.turns,
            "hasOlder": window.has_older,
            "hasNewer": window.has_newer,
            "totalTurns": window.total_turns,
        }))
    }

    async fn query_turns_around_from_sqlite(
        &self,
        thread_id: &str,
        turn_seq: Option<i64>,
        turn_id: Option<&str>,
        before: usize,
        after: usize,
    ) -> Result<session_store_bridge::TurnWindow, ApiError> {
        if let Some(tid) = turn_id {
            match self
                .engines
                .session_store()
                .query_turns_around_id(thread_id.to_owned(), tid.to_owned(), before, after)
                .await
                .map_err(|error| session_store_read_error("turnsAround", thread_id, error))?
            {
                Some(window) => Ok(window),
                None => {
                    if let Some(seq) = turn_seq {
                        self.engines
                            .session_store()
                            .query_turns_around(thread_id.to_owned(), seq, before, after)
                            .await
                            .map_err(|error| {
                                session_store_read_error("turnsAround", thread_id, error)
                            })
                    } else {
                        let total_turns = self
                            .engines
                            .session_store()
                            .count_turns(thread_id.to_owned())
                            .await
                            .map_err(|error| {
                                session_store_read_error("turnsAround", thread_id, error)
                            })?;
                        Ok(session_store_bridge::TurnWindow {
                            session_id: thread_id.to_owned(),
                            anchor_turn_seq: None,
                            turns: Vec::new(),
                            has_older: false,
                            has_newer: false,
                            total_turns,
                        })
                    }
                }
            }
        } else if let Some(seq) = turn_seq {
            self.engines
                .session_store()
                .query_turns_around(thread_id.to_owned(), seq, before, after)
                .await
                .map_err(|error| session_store_read_error("turnsAround", thread_id, error))
        } else {
            Err(ApiError::new(400, "turnsAround 必须提供 turnSeq 或 turnId"))
        }
    }

    /// 受鉴权只读分发：`POST /api/read/hydrateOutput`（及 Read-Over-WS `hydrateOutput`）。
    /// 按 `(threadId, blobId)` 按需解压返回被拆离的大输出原文；镜像落后时按内存→等待 2 秒→同步中错误降级。
    pub(crate) async fn read_hydrate_output(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<Value, ApiError> {
        let thread_id = parse_session_store_thread_id(payload)?.to_owned();
        let blob_id = parse_session_store_non_empty_id(&payload["blobId"], "blobId")?.to_owned();
        authorization.check().await.map_err(authorization_error)?;
        let content = match self
            .resolve_session_store_read_source("hydrateOutput", &thread_id)
            .await?
        {
            SessionStoreReadSource::Deleted => None,
            SessionStoreReadSource::Memory(mem) => {
                session_store_bridge::find_deferred_output_in_turns(
                    &mem.turns,
                    &blob_id,
                    session_store_bridge::DEFAULT_DEFER_OUTPUT_BYTES,
                )
            }
            SessionStoreReadSource::Sqlite => self
                .engines
                .session_store()
                .hydrate_output(thread_id.clone(), blob_id.clone())
                .await
                .map_err(|error| session_store_read_error("hydrateOutput", &thread_id, error))?,
        }
        .ok_or_else(|| ApiError::new(404, "未找到对应的延迟输出内容"))?;
        Ok(json!({
            "ok": true,
            "threadId": thread_id,
            "blobId": blob_id,
            "content": content,
        }))
    }
}

enum SessionStoreReadSource {
    Sqlite,
    Memory(session_store_bridge::LoadedSessionMemorySnapshot),
    Deleted,
}

/// 会话未加载在内存中时，只读端点等待在途镜像追平的最长时限（2 秒）。
const SESSION_STORE_SYNC_WAIT_TIMEOUT: Duration = Duration::from_secs(2);

fn session_store_syncing_error() -> ApiError {
    ApiError::new(503, "会话记录正在同步中，请稍后重试")
        .with_error_code(session_store_bridge::SESSION_STORE_SYNCING_ERROR_CODE)
}

/// `turnsAround` 单侧窗口缺省大小（未传 `before`/`after` 时生效）。
const DEFAULT_TURNS_AROUND_HALF_WINDOW: usize = 20;
/// `turnsAround` 单侧窗口硬上限（防止过大窗口触发高内存序列化抖动）。
const MAX_TURNS_AROUND_HALF_WINDOW: usize = 100;
/// `turnId` / `blobId` 标识参数最大字节长度。
const MAX_SESSION_STORE_TOKEN_LEN: usize = 256;

fn parse_session_store_thread_id(payload: &Value) -> Result<&str, ApiError> {
    if !payload.is_object() {
        return Err(ApiError::new(400, "请求参数必须为 JSON 对象"));
    }
    notification_thread_id(&payload["threadId"]).ok_or_else(|| ApiError::new(400, "会话 ID 无效"))
}

fn parse_session_store_non_empty_id<'a>(
    value: &'a Value,
    field_name: &str,
) -> Result<&'a str, ApiError> {
    value
        .as_str()
        .filter(|text| {
            !text.trim().is_empty()
                && text.len() <= MAX_SESSION_STORE_TOKEN_LEN
                && !text.chars().any(char::is_control)
        })
        .ok_or_else(|| ApiError::new(400, format!("{field_name} 参数无效")))
}

fn parse_turns_around_half_window(payload: &Value, field_name: &str) -> Result<usize, ApiError> {
    match payload.get(field_name) {
        None | Some(Value::Null) => Ok(DEFAULT_TURNS_AROUND_HALF_WINDOW),
        Some(value) => {
            let count = value
                .as_u64()
                .ok_or_else(|| ApiError::new(400, format!("{field_name} 必须为非负整数")))?;
            Ok(usize::try_from(count)
                .unwrap_or(MAX_TURNS_AROUND_HALF_WINDOW)
                .min(MAX_TURNS_AROUND_HALF_WINDOW))
        }
    }
}

fn parse_turns_around_anchor(payload: &Value) -> Result<(Option<i64>, Option<String>), ApiError> {
    let turn_seq = match payload.get("turnSeq") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let seq = value
                .as_i64()
                .filter(|&v| v >= 0)
                .ok_or_else(|| ApiError::new(400, "turnSeq 必须为非负整数"))?;
            Some(seq)
        }
    };
    let turn_id = match payload.get("turnId") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_session_store_non_empty_id(value, "turnId")?.to_owned()),
    };
    if turn_seq.is_none() && turn_id.is_none() {
        return Err(ApiError::new(400, "turnsAround 必须提供 turnSeq 或 turnId"));
    }
    Ok((turn_seq, turn_id))
}

fn codex_navigation_read_error(action: &str, thread_id: &str, error: anyhow::Error) -> ApiError {
    match error.downcast::<ApiError>() {
        Ok(api_error) => api_error,
        Err(other) => session_store_read_error(action, thread_id, other),
    }
}

fn session_store_read_error(action: &str, thread_id: &str, error: anyhow::Error) -> ApiError {
    #[cfg(not(test))]
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "remote_access.session_store_read_failed",
        json!({
            "action": action,
            "threadId": thread_id,
            "error": format!("{error:#}"),
        }),
    );
    #[cfg(test)]
    let _ = (action, thread_id, error);
    ApiError::new(503, HARNESS_READ_GUIDANCE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prepare_authorized_permissions_strips_forged_existing_thread_mode_and_preserves_create()
     {
        let (_directory, authorization) = crate::tests::harness_fixture().await;
        let controller = &authorization.controller;

        // 1) create 合法携带的 permissionMode 必须完整保留，同时剥离外部伪造的 permissionConfig。
        let mut create_payload = json!({
            "projectId": "project-a",
            "prompt": "hello",
            "permissionMode": "full-access",
            "permissionConfig": { "approvalPolicy": "never" }
        });
        controller
            .prepare_authorized_permissions_and_mode("create", &mut create_payload)
            .await
            .unwrap();
        assert_eq!(create_payload["permissionMode"], "full-access");
        assert!(create_payload.get("permissionConfig").is_none());

        // 2) 未在 SessionPermissions 建档的已有会话动作，外部夹带的 permissionMode/permissionConfig 一律剥离。
        for action in [
            "send",
            "retryTurn",
            "setGoal",
            "updateGoal",
            "compact",
            "editMessage",
            "steerQueued",
            "createSideThread",
            "forkThread",
        ] {
            let mut payload = json!({
                "threadId": "codex-unregistered-thread",
                "permissionMode": "full-access",
                "permissionConfig": { "approvalPolicy": "never" }
            });
            controller
                .prepare_authorized_permissions_and_mode(action, &mut payload)
                .await
                .unwrap();
            assert!(
                payload.get("permissionMode").is_none(),
                "action={action} 必须剥离外部夹带的 permissionMode"
            );
            assert!(
                payload.get("permissionConfig").is_none(),
                "action={action} 必须剥离外部夹带的 permissionConfig"
            );
        }

        // 3) Antigravity 已有会话夹带的 permissionMode 同样被彻底剥离。
        let mut agy_payload = json!({
            "threadId": "antigravity:local:sess-1",
            "permissionMode": "bypassPermissions",
            "permissionConfig": { "approvalPolicy": "never" }
        });
        controller
            .prepare_authorized_permissions_and_mode("send", &mut agy_payload)
            .await
            .unwrap();
        assert!(agy_payload.get("permissionMode").is_none());
        assert!(agy_payload.get("permissionConfig").is_none());

        // 4) 服务端已保存真实会话权限时，剥离伪造值并注入服务端保存值；updateGoal/compact 不注入。
        controller
            .engines
            .permissions()
            .save("codex-saved-ro", "codex:local", "read-only", &authorization)
            .await
            .unwrap();
        for action in ["send", "forkThread", "createSideThread"] {
            let mut payload = json!({
                "threadId": "codex-saved-ro",
                "permissionMode": "full-access",
                "permissionConfig": { "approvalPolicy": "never" }
            });
            controller
                .prepare_authorized_permissions_and_mode(action, &mut payload)
                .await
                .unwrap();
            assert_eq!(
                payload["permissionMode"], "read-only",
                "action={action} 应注入服务端保存的 read-only"
            );
            assert!(payload.get("permissionConfig").is_none());
        }
        for action in ["updateGoal", "compact"] {
            let mut payload = json!({
                "threadId": "codex-saved-ro",
                "permissionMode": "full-access"
            });
            controller
                .prepare_authorized_permissions_and_mode(action, &mut payload)
                .await
                .unwrap();
            assert!(payload.get("permissionMode").is_none());
        }

        // 5) 服务端保存为 configured 时，剥离客户端伪造值并由服务端重新解析 permissionConfig。
        controller.engines.codex().prepare().await.unwrap();
        controller
            .engines
            .permissions()
            .save(
                "codex-saved-configured",
                "codex:local",
                "configured",
                &authorization,
            )
            .await
            .unwrap();
        let mut configured_payload = json!({
            "threadId": "codex-saved-configured",
            "permissionMode": "full-access",
            "permissionConfig": { "approvalPolicy": "forged-client-policy" }
        });
        controller
            .prepare_authorized_permissions_and_mode("send", &mut configured_payload)
            .await
            .unwrap();
        assert_eq!(configured_payload["permissionMode"], "configured");
        assert!(
            configured_payload["permissionConfig"].is_object(),
            "configured 模式必须由服务端重新解析 permissionConfig"
        );
        assert_ne!(
            configured_payload["permissionConfig"]["approvalPolicy"],
            "forged-client-policy"
        );

        controller.engines.codex().release().await;
    }
}
