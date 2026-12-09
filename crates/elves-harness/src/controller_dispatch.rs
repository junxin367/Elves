use super::*;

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
            payload["_queueEditFingerprint"] = json!(queue_input::fingerprint(action, &payload));
        }
        if action == "nameConversation" {
            return self.conversation_naming.request(&payload, authorization).await;
        }
        // 手动命名与自动标题写回共用锁；用户开始手动改名即停止该会话的后续自动更新。
        let _naming_serial = if action == "rename" {
            let id = payload["threadId"].as_str().unwrap_or("");
            let lock = self.conversation_naming.rename_lock(id).await;
            let guard = lock.lock_owned().await;
            authorization
                .prepare_dispatch()
                .await?
                .commit(|| self.conversation_naming.manual(id))?;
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
        if action.ends_with("ScheduledTask") {
            return self
                .scheduled_tasks
                .action(self, action, &payload, authorization)
                .await;
        }
        if matches!(action, "createScheduledMessage" | "cancelScheduledMessage" | "updateScheduledMessage" | "withdrawScheduledMessage") {
            return self
                .scheduled_messages
                .action(self, action, &payload, authorization)
                .await;
        }
        if action == "clearRecentPriority" {
            let clear_started = Instant::now();
            let invalid = || ApiError::new(400, "待清除的优先事项标识无效");
            let ids = payload["threadIds"]
                .as_array()
                .filter(|ids| !ids.is_empty() && ids.len() <= recent_priority::MAX_CLEAR_IDS)
                .ok_or_else(invalid)?
                .iter()
                .map(|id| notification_thread_id(id).ok_or_else(invalid))
                .collect::<Result<std::collections::HashSet<_>, _>>()?;
            let enabled_instances = parse_enabled_instance_ids(&payload)?;
            let priority = &self.harness.recent_priority;
            let observed = priority.revision();
            // 各端传的是点击时看到的候选会话；服务仍以自身状态为准，不信任页面报告的已读、空闲或归属。
            // 仅核对 recent_priority::clearable 所需的空闲/已读/异常/等待与侧边状态，跳过无关的外部占用探测
            // （如 WSL `wsl.exe python3` 与 Claude `holders`/`discover_in`），并在无 Codex 候选时跳过 Codex 侧栏查询。
            let codex_enabled = enabled_instances
                .as_ref()
                .is_none_or(|enabled| enabled.iter().any(|id| id == "codex:local"));
            let needs_codex = codex_enabled
                && ids.iter().any(|id| {
                    !claude::Claude::owns_id(id) && !antigravity::Antigravity::owns_id(id)
                });
            let codex_started = Instant::now();
            let mut sidebar = if needs_codex {
                let mut value = self
                    .call_codex_backend("sidebar", json!({}), authorization)
                    .await
                    .and_then(|value| native_result(value).map_err(Into::into))
                    .map_err(|error| {
                        error.downcast_ref::<ApiError>().cloned().unwrap_or_else(|| {
                            ApiError::new(503, "无法核对会话状态，优先事项未清除")
                        })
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
                self.claude
                    .priority_clear_rows(enabled_instances.as_deref(), &ids),
                self.antigravity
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
                .commit(|| priority.clear_with_snapshot(&sidebar, &ids, observed));
            let mut requested_sample = ids.iter().copied().take(32).collect::<Vec<_>>();
            requested_sample.sort_unstable();
            let duration_ms = clear_started.elapsed().as_millis() as u64;
            match &clear_result {
                Ok(outcome) => {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.priority_clear",
                        json!({
                            "requestId":authorization.request_id,
                            "deviceId":authorization.device.id,
                            "requestedCount":ids.len(),
                            "requestedIdsSample":requested_sample,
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
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.priority_clear",
                        json!({
                            "requestId":authorization.request_id,
                            "deviceId":authorization.device.id,
                            "requestedCount":ids.len(),
                            "requestedIdsSample":requested_sample,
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
            return Ok(json!({
                "ok": true,
                "removed": outcome.removed,
                "removedIds": outcome.removed_ids,
                "recentPriorityIds": outcome.recent_priority_ids,
                "priorityRevision": outcome.revision,
                "priorityEpoch": outcome.epoch,
            }));
        }
        if action == "setPermissions" {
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
                Some(self.harness.thread_lock(id).await.lock_owned().await)
            } else {
                None
            };
            if !is_claude && !is_antigravity {
                self.harness.check_deletion_barrier(id).await?;
            }
            // 用户要求侧边继承主会话权限且没有独立切换入口；接口同样禁止保存侧边权限覆盖。
            if self.harness.any_side(id).await || self.antigravity.is_side(id) {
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
                    .claude
                    .set_permissions(id, mode, authorization)
                    .await
                    .map_err(claude::api_error);
            }
            if backend == "antigravity" {
                return self
                    .antigravity
                    .command_action(
                        action::CommandAction::SetPermissions,
                        &json!({"threadId":id,"permissionMode":mode}),
                        authorization,
                    )
                    .await
                    .map_err(antigravity::api_error);
            }
            let revision = self
                .permissions
                .save(id, instance, mode, authorization)
                .await?;
            let result = json!({"ok":true,"threadId":id,"instanceId":instance,
                "permissionMode":mode,"permissionRevision":revision,"appliesTo":"nextTurn"});
            self.publish_event(json!({"method":"thread/settings/updated","params":result}));
            return Ok(result);
        }
        if matches!(
            action,
            "send" | "retryTurn" | "setGoal" | "editMessage" | "steerQueued" | "createSideThread" | "forkThread"
        ) {
            let _perm_stage = send_timing::stage("permissionLookupMs");
            if let Some(selection) = match payload["threadId"].as_str() {
                Some(id) if claude::Claude::owns_id(id) => {
                    self.claude.permission_selection(id).await?
                }
                Some(id) if antigravity::Antigravity::owns_id(id) => None,
                Some(id) => self.permissions.get(id).await,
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
        validate_send_mode_payload(action, &payload)?;
        if let Some(mode) = payload.get("permissionMode") {
            let _perm_stage = send_timing::stage("permissionLookupMs");
            let backend = if payload["backend"] == "claude"
                || payload["instanceId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("claude:"))
                || payload["threadId"]
                    .as_str()
                    .is_some_and(claude::Claude::owns_id)
            {
                "claude"
            } else if payload["backend"] == "antigravity"
                || payload["instanceId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("antigravity:"))
                || payload["threadId"]
                    .as_str()
                    .is_some_and(antigravity::Antigravity::owns_id)
            {
                "antigravity"
            } else {
                "codex"
            };
            permissions::validate_mode(backend, mode)?;
            // 覆盖值由服务器重新解析，不能信任客户端提供的任意批准策略或文件目录。
            payload.as_object_mut().unwrap().remove("permissionConfig");
            if backend == "codex"
                && !matches!(action, "create" | "createSideThread")
                && payload["permissionMode"] == "configured"
            {
                payload["permissionConfig"] = self.harness.configured_permissions().await?;
            }
        }
        if matches!(
            action,
            "optimizePrompt" | "promptOptimization" | "cancelPromptOptimize"
        ) {
            // 提示词优化按设置中选定的 Codex / Claude 实例独立执行，不进入当前会话执行引擎准入。
            return execution::Scope::new(
                self.harness.audit.clone(),
                action,
                &payload,
                Some(authorization),
            )
            .recorded(async {
                self.prompt_optimization
                    .call(action, payload, &self.state_dir, authorization)
                    .await
            })
            .await;
        }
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
            && !payload["threadId"]
                .as_str()
                .is_some_and(|id| {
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
        // OPT-011：前端分传纯提问 `prompt` + 结构化 `quotes`，由后端单一真源完成校验与「引用在前、提问在后」纯净 Markdown 组装，
        // 同步生成隔离的默认标题与自动命名源文本；写前仅纯内存暂存旁路索引，确认接受后再经 blocking 池落盘。
        // 全部辅助异步分支均通过 `Box::pin(...)` 在堆帧执行，避免内联叠加进 `call_authorized` 状态机撑爆 Windows 栈帧。
        if codex_request
            && action == "editMessage"
            && let Some(tid) = payload["threadId"].as_str().filter(|s| !s.is_empty())
            && let Some(prev_targets) =
                Box::pin(self.prepare_edit_previous_quote_paths(tid, authorization)).await
        {
            payload["_previousQuoteWorkspacePaths"] = prev_targets;
        }
        let pending_quote_commit = Box::pin(self.prepare_quote_submission(
            action,
            &mut payload,
            codex_request,
            authorization,
        ))
        .await?;
        // 用户选择方案 A：覆盖全部 Codex 写入动作（create / send / editMessage / editQueued，排除 goalMode），
        // 即使未携带 quotes 也要从纯正文中提取行内 `@path` 并经严格工作区边界解析后写入 `_workspaceMentions`。
        if pending_quote_commit.is_none()
            && codex_request
            && matches!(action, "create" | "send" | "editMessage" | "editQueued")
            && payload["goalMode"] != true
        {
            Box::pin(self.resolve_codex_workspace_mentions(&mut payload, None, authorization)).await;
        }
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
        let naming_input = matches!(action, "create" | "send")
            .then(|| json!({"threadId":payload["threadId"],"prompt":queue_input::naming_prompt(&payload),
                "clientUserMessageId":payload["clientUserMessageId"]}));
        if naming_input.is_some() && let Some(id) = payload["threadId"].as_str().filter(|s| !s.is_empty()) {
            self.conversation_naming.remember_owner(id, &authorization.device.id);
        }
        if naming_input.is_some()
            && (payload["backend"] == "antigravity"
                || payload["instanceId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("antigravity:"))
                || payload["threadId"]
                    .as_str()
                    .is_some_and(antigravity::Antigravity::owns_id))
        {
            // 只标记用户的普通输入；ACP 后续确认不能把自主目标续跑或历史编辑重放计入命名。
            payload["_namingInput"] = json!(true);
        }
        let priority = &self.harness.recent_priority;
        let observed_priority = (action == "sidebar").then(|| priority.revision());
        // 临时侧边关闭即释放内容，和删除会话一样要清掉它的定时消息。
        let closing_side = (action == "closeSideThread")
            .then(|| payload["threadId"].as_str().map(str::to_owned))
            .flatten();
        let mut value = match self.call_backend(action, payload, authorization).await {
            Ok(value) => value,
            Err(error) => {
                if let Some((pending_key, target_tid, entry)) = pending_quote_commit {
                    // 仅明确拒绝（!outcome_unknown）或新建会话无已知 threadId 时丢弃暂存；
                    // 已有会话在“结果未知”（如传输断连/确认通道关闭）时须同 Ok(outcomeUnknown) 一样落盘，
                    // 防止实际已写入原生历史的消息永久丢失旁路引用索引。
                    let definite_reject = error
                        .downcast_ref::<ApiError>()
                        .is_some_and(|api_err| !api_err.outcome_unknown);
                    if !definite_reject && let Some(tid) = target_tid {
                        let quote_refs_commit = self.quote_refs.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            quote_refs_commit.commit_pending(&pending_key, &tid, entry);
                        })
                        .await;
                    } else {
                        self.quote_refs.discard_pending(&pending_key);
                    }
                }
                return Err(error);
            }
        };
        if let Some((pending_key, target_tid, entry)) = pending_quote_commit {
            let committed_tid = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or(target_tid);
            if (value["ok"] == true || value["outcomeUnknown"] == true)
                && let Some(tid) = committed_tid
            {
                let quote_refs_commit = self.quote_refs.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    quote_refs_commit.commit_pending(&pending_key, &tid, entry);
                })
                .await;
            } else {
                self.quote_refs.discard_pending(&pending_key);
            }
        }
        if action == "forkThread"
            && value["ok"] == true
            && let Some(source_id) = fork_source_thread.as_deref()
            && let Some(new_id) = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
                .filter(|s| !s.is_empty())
        {
            Box::pin(self.copy_forked_thread_quotes(
                source_id,
                new_id,
                fork_turn_id.as_deref(),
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
            closing_side.filter(|_| value["ok"] == true && value["historyRetained"] != true)
        };
        if let Some(id) = removed_thread {
            self.scheduled_messages.remove_thread(&id).await;
            let quote_refs_rm = self.quote_refs.clone();
            let id_rm = id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                quote_refs_rm.remove_thread(&id_rm);
            })
            .await;
        }
        if let Some(observed) = observed_priority
            && value["ok"] == true
            && priority.annotate(&mut value, observed)
        {
            self.publish_event(json!({"method":"remote/sidebarChanged","params":{"reason":"priority"}}));
        }
        // 定时消息属于 Harness 自有存储；在三类实例目录合并后统一补摘要，不改变原优先事项名单。
        if action == "sidebar" && value["ok"] == true {
            self.scheduled_messages.annotate_sidebar(&mut value).await;
        }
        if matches!(action, "thread" | "history" | "relatedThreads") && value["ok"] == true {
            self.scheduled_messages.annotate_response(action, &mut value).await;
        }
        // 没有首轮的主会话分支也应出现在所有端；仅浏览和恢复旧会话不产生创建回执。
        if value["ok"] == true
            && matches!(action, "create" | "forkThread")
            && let Some(id) = value["conversationId"].as_str().or_else(|| value["threadId"].as_str())
        {
            priority.promote(id);
            self.publish_event(json!({"method":"remote/sidebarChanged","params":{"reason":"priority"}}));
        }
        if let Some(input) = naming_input {
            self.conversation_naming
                .accepted(action, &input, &value, &authorization.device.id);
        }
        if codex_request && action == "models" {
            instance_settings::filter_models(
                &mut value,
                instance_settings::ultra_enabled(&self.state_dir, &creation_instance)?,
            );
            value = instance_settings::decorate_codex_model_visibility(
                &self.state_dir,
                &creation_instance,
                value,
            )?;
        }
        if let Some(mode) = creation_mode
            .or_else(|| codex_creation.then(|| value["permissionMode"].clone()))
            .and_then(|mode| mode.as_str().map(str::to_owned))
        {
            if let Some(id) = value["conversationId"]
                .as_str()
                .or_else(|| value["threadId"].as_str())
            {
                if let Err(error) = self
                    .permissions
                    .save(id, &creation_instance, &mode, authorization)
                    .await
                {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.permissions.persist_failed",
                        json!({"threadId":id,"error":error.to_string()}),
                    );
                    value["permissionWarning"] = json!(
                        "本轮已使用所选权限，但会话权限保存失败，请重新选择；不要重复发送消息"
                    );
                }
            }
        }
        if let Some(id) = detail_id
            && let Some(selection) = self.permissions.get(&id).await
            && value["thread"].is_object()
            && value["thread"]["serviceSide"] != true
        {
            value["thread"]["permissionMode"] = json!(selection.mode);
            value["thread"]["permissionRevision"] = json!(selection.revision);
        }
        if let Some(thread_id) = context_thread_id
            && context_usage::needs_usage(&value, &thread_id)
        {
            let value = Box::pin(self.fill_context_usage_missing(thread_id, value)).await;
            authorization.check().await?;
            return Ok(value);
        }
        Ok(value)
    }

    pub(super) async fn fill_context_usage_missing(&self, thread_id: String, value: Value) -> Value {
        let live_home = self.harness.live_codex_home_dir().await;
        let settings_path = self.state_dir.join("settings.json");
        let fallback = value.clone();
        tokio::task::spawn_blocking(move || {
            let home = live_home.unwrap_or_else(|| {
                let settings = SettingsStore::new(settings_path)
                    .load()
                    .unwrap_or_default();
                crate::codex_home::codex_home_dir_for_settings(&settings)
            });
            context_usage::fill_missing(&home, &thread_id, value)
        })
        .await
        .unwrap_or(fallback)
    }

    pub(super) async fn codex_session_metrics_fallback(&self, id: String) -> Value {
        let live_home = self.harness.live_codex_home_dir().await;
        let settings_path = self.state_dir.join("settings.json");
        let timing_directory = self.state_dir.clone();
        let first_token = self.harness.session_first_token(&id).await;
        let live_turn = self.harness.session_live_turn(&id).await;
        let attached = self.harness.any_side(&id).await;
        tokio::task::spawn_blocking(move || {
            let home = live_home.unwrap_or_else(|| {
                let settings = SettingsStore::new(settings_path)
                    .load()
                    .unwrap_or_default();
                crate::codex_home::codex_home_dir_for_settings(&settings)
            });
            session_metrics::codex_thread_live_at(&timing_directory, &home, &id, first_token, attached, live_turn)
        })
        .await
        .unwrap_or(Value::Null)
    }

    pub(super) async fn harness_diagnostics(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let thread_id = payload["threadId"]
            .as_str()
            .filter(|id| notification_thread_id(&json!(id)).is_some())
            .map(str::to_owned);
        let mut enabled_instance_ids = vec!["codex:local".to_owned()];
        // 目标是 Claude / Antigravity 会话时只补查该会话所属实例，避免诊断入口默认扫描所有环境。
        if let Some(id) = thread_id
            .as_deref()
            .filter(|id| claude::Claude::owns_id(id))
            && let Ok(instance_id) = self.claude.instance_id(id).await
        {
            enabled_instance_ids.push(instance_id);
        } else if let Some(id) = thread_id
            .as_deref()
            .filter(|id| antigravity::Antigravity::owns_id(id))
            && let Ok(instance_id) = self.antigravity.instance_id(id).await
        {
            enabled_instance_ids.push(instance_id);
        }
        let sidebar = self
            .call_backend(
                "sidebar",
                json!({"enabledInstanceIds":enabled_instance_ids}),
                authorization,
            )
            .await?;
        let mut target = Value::Null;
        let mut detail = Value::Null;
        let mut related = Value::Null;
        let mut thread_read_error = Value::Null;
        let mut related_threads_error = Value::Null;
        let mut related_for_id = Value::Null;
        if let Some(id) = thread_id.as_deref() {
            target = ["recent", "pinnedThreads"]
                .into_iter()
                .flat_map(|key| sidebar[key].as_array().into_iter().flatten())
                .find(|row| row["id"].as_str() == Some(id))
                .cloned()
                .unwrap_or(Value::Null);
            match self
                .call_backend("thread", json!({"threadId":id}), authorization)
                .await
            {
                Ok(value) => {
                    detail = value;
                    related_for_id = detail["thread"]["parentThreadId"]
                        .as_str()
                        .or_else(|| detail["thread"]["attachedToThreadId"].as_str())
                        .unwrap_or(id)
                        .into();
                }
                Err(error) => {
                    thread_read_error = json!(format!("{error:#}"));
                    related_for_id = json!(id);
                }
            }
            let related_id = related_for_id.as_str().unwrap_or(id);
            match self
                .call_backend(
                    "relatedThreads",
                    json!({"threadId":related_id}),
                    authorization,
                )
                .await
            {
                Ok(value) => related = value,
                Err(error) => related_threads_error = json!(format!("{error:#}")),
            }
        }
        let unknown_unread_ids = ["recent", "pinnedThreads"]
            .into_iter()
            .flat_map(|key| sidebar[key].as_array().into_iter().flatten())
            .filter_map(|row| {
                row["hasUnreadTurn"]
                    .is_null()
                    .then(|| row["id"].as_str())
                    .flatten()
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>();
        Ok(json!({
            "ok":true,
            "capturedAtMs":now_ms(),
            "buildId":crate::assets::DIAGNOSTIC_BUILD_ID,
            "version":crate::version::VERSION,
            "runtime":{
                "desktop":true,
                "desktopRunning":self.desktop_running.load(Ordering::Acquire),
                "serviceConnected":self.harness_connected.load(Ordering::Acquire),
                "codexHarnessEnabled":self.harness.enabled.load(Ordering::Acquire),
                "closing":self.closing.load(Ordering::Acquire),
                "desktopPort":self.desktop_port.load(Ordering::Acquire)
            },
            "priority":{
                "ids":sidebar["recentPriorityIds"],
                "clearableIds":sidebar["recentPriorityClearableIds"],
                "unknownUnreadIds":unknown_unread_ids,
                "sideThreadsComplete":sidebar["sideThreadsComplete"],
                "sideThreadsError":sidebar["sideThreadsError"]
            },
            "persistentSides":{
                "ids":sidebar["sideThreadIds"],
                "unread":sidebar["unreadSideThreads"]
            },
            "target":{
                "requestedId":thread_id,
                "foundInSidebar":!target.is_null(),
                "relatedForId":related_for_id,
                "sidebar":target,
                "threadRead":detail["thread"],
                "threadReadError":thread_read_error,
                "relatedThreads":related,
                "relatedThreadsError":related_threads_error
            }
        }))
    }

    /// 为 Codex `editMessage` 预取需要剥离的旧工作区整文件 mention 目标路径集合：
    /// 优先直接消费 `QuoteSummary.resolved_path` 单一真源，并对尚无 `resolved_path` 的老记录经 Git 工作区根与
    /// 文件本体 `canonicalize`（校验结果仍在 `canon_root` 内）补全，覆盖 Git 子目录、软链接文件与 WSL UNC。
    pub(super) async fn prepare_edit_previous_quote_paths(
        &self,
        tid: &str,
        authorization: &HarnessAuthorization,
    ) -> Option<Value> {
        let quote_refs_lookup = self.quote_refs.clone();
        let tid_owned = tid.to_owned();
        let (resolved_saved, legacy_rel_paths) = tokio::task::spawn_blocking(move || {
            quote_refs_lookup.workspace_file_targets_for_thread(&tid_owned)
        })
        .await
        .ok()?;
        if resolved_saved.is_empty() && legacy_rel_paths.is_empty() {
            return None;
        }
        let mut resolved_targets = resolved_saved;
        if !legacy_rel_paths.is_empty() {
            if let Ok(ctx_res) = self
                .call_codex_backend("workspaceContext", json!({"threadId": tid}), authorization)
                .await
                && let Ok(ctx) = native_result(ctx_res)
                && ctx["hostId"] == "local"
                && let Some(cwd_str) = ctx["cwd"].as_str().filter(|s| !s.is_empty())
            {
                let cwd = PathBuf::from(cwd_str);
                if cwd.is_absolute()
                    && let Ok(ws_root) = workspace::resolve_workspace_root(cwd, authorization).await
                {
                    let rels_for_fs = legacy_rel_paths.clone();
                    let extra = tokio::task::spawn_blocking(move || {
                        let mut paths = Vec::new();
                        let canon_root = std::fs::canonicalize(&ws_root).ok();
                        for rel in &rels_for_fs {
                            let joined = ws_root.join(rel);
                            paths.push(joined.to_string_lossy().into_owned());
                            if let Some(canon) = &canon_root {
                                paths.push(canon.join(rel).to_string_lossy().into_owned());
                                // 对工作区内软链接文件本体同步做 canonicalize，匹配写入时解析出的真实物理目标路径。
                                if let Ok(canon_target) = std::fs::canonicalize(&joined)
                                    && canon_target.starts_with(canon)
                                {
                                    paths.push(canon_target.to_string_lossy().into_owned());
                                }
                            }
                        }
                        paths
                    })
                    .await
                    .unwrap_or_default();
                    resolved_targets.extend(extra);
                }
            }
            // 同时附带相对路径作为无 workspaceContext 时的兜底匹配。
            resolved_targets.extend(legacy_rel_paths);
        }
        (!resolved_targets.is_empty()).then(|| json!(resolved_targets))
    }

    /// 用户选择方案 A + OPT-011：合并工作区整文件引用（`assembled.workspace_file_paths`）与纯正文行内 `@path` 提及，
    /// 单次调用 `workspace::resolve_strict_workspace_targets_batch` 核验物理工作区边界（拒绝软链接逃逸、引擎目录与 `.git`）；
    /// 有 `workspaceFile` 引用时在 `stage_pending` 之前回填单源 `resolved_path`，并按规范化物理路径去重写入 `_workspaceMentions`。
    pub(super) async fn resolve_codex_workspace_mentions(
        &self,
        payload: &mut Value,
        assembled: Option<&mut quote_refs::AssembledMessage>,
        authorization: &HarnessAuthorization,
    ) {
        if payload["goalMode"] == true {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        }
        let pure_prompt_text = assembled
            .as_deref()
            .map(|item| item.pure_prompt.as_str())
            .unwrap_or_else(|| payload["prompt"].as_str().unwrap_or(""));

        let mut candidates: Vec<(String, String, Option<bool>, bool)> = Vec::new();
        let mut seen_rels = std::collections::HashSet::new();
        if let Some(assembled_ref) = assembled.as_deref() {
            for (name, rel_path, is_dir) in &assembled_ref.workspace_file_paths {
                if seen_rels.insert(rel_path.clone()) {
                    candidates.push((name.clone(), rel_path.clone(), Some(*is_dir), true));
                }
            }
        }
        for rel_path in quote_refs::extract_inline_workspace_mentions(pure_prompt_text) {
            if seen_rels.insert(rel_path.clone()) {
                let name = std::path::Path::new(&rel_path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&rel_path)
                    .to_owned();
                candidates.push((name, rel_path, None, false));
            }
        }
        if candidates.is_empty() {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        }

        let identity = if let Some(tid) = payload["threadId"].as_str().filter(|s| !s.is_empty()) {
            Some(json!({"threadId": tid}))
        } else if let Some(pid) = payload["projectId"].as_str().filter(|s| !s.is_empty()) {
            Some(json!({"projectId": pid}))
        } else {
            None
        };
        let Some(identity) = identity else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };
        let Ok(ctx_res) = self
            .call_codex_backend("workspaceContext", identity, authorization)
            .await
        else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };
        let Ok(ctx) = native_result(ctx_res) else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };
        if ctx["hostId"] != "local" {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        }
        let Some(cwd_str) = ctx["cwd"].as_str().filter(|s| !s.is_empty()) else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };
        let cwd = PathBuf::from(cwd_str);
        if !cwd.is_absolute() {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        }

        let meta_by_rel: HashMap<String, (String, bool)> = candidates
            .iter()
            .map(|(name, rel, _, from_quote)| (rel.clone(), (name.clone(), *from_quote)))
            .collect();
        let batch_items: Vec<(String, Option<bool>)> = candidates
            .into_iter()
            .map(|(_, rel, expected_is_dir, _)| (rel, expected_is_dir))
            .collect();
        let Ok(resolved_targets) =
            workspace::resolve_strict_workspace_targets_batch(cwd, batch_items, authorization).await
        else {
            quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            return;
        };

        let mut mentions = Vec::new();
        let mut resolved_map = HashMap::new();
        let mut seen_physical = std::collections::HashSet::new();
        for (rel_path, full_path) in resolved_targets {
            let Some((name, from_quote)) = meta_by_rel.get(&rel_path) else {
                continue;
            };
            let full_str = full_path.to_string_lossy().into_owned();
            if *from_quote {
                resolved_map.insert(rel_path.clone(), full_str.clone());
            }
            if seen_physical.insert(quote_refs::normalize_mention_cmp_path(&full_str)) {
                mentions.push(json!({
                    "name": name,
                    "path": full_str,
                    "relativePath": rel_path,
                    "quoteWorkspaceFile": *from_quote
                }));
            }
        }
        if let Some(assembled_mut) = assembled {
            assembled_mut.attach_resolved_workspace_paths(&resolved_map);
        }
        quote_refs::set_codex_workspace_mentions(payload, mentions);
    }

    /// 校验、组装带引用的发送/编辑载荷，解析 Codex 原位整文件与行内 `@path` mention 并回填单源 `resolved_path`，随后暂存旁路索引。
    pub(super) async fn prepare_quote_submission(
        &self,
        action: &str,
        payload: &mut Value,
        codex_request: bool,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Option<(String, Option<String>, quote_refs::MessageQuoteEntry)>> {
        if !matches!(action, "send" | "create" | "editMessage" | "editQueued")
            || !quote_refs::has_quotes(payload)
        {
            return Ok(None);
        }
        if payload["goalMode"] == true {
            return Err(ApiError::new(400, "目标模式暂不支持携带引用内容").into());
        }
        let parsed_quotes = quote_refs::parse_and_validate_quotes(&payload["quotes"])?;
        let raw_prompt = payload["prompt"].as_str().unwrap_or("");
        let client_msg_id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let mut assembled = quote_refs::assemble_message(
            raw_prompt,
            parsed_quotes,
            client_msg_id.clone(),
        )?;
        let title_source =
            quote_refs::default_title_source(&assembled.pure_prompt, &assembled.quotes);
        let naming_source =
            quote_refs::naming_prompt_source(&assembled.pure_prompt, &assembled.quotes);
        let sanitized_quotes = quote_refs::sanitize_quotes_for_storage(&assembled.quotes);
        if codex_request {
            Box::pin(self.resolve_codex_workspace_mentions(
                payload,
                Some(&mut assembled),
                authorization,
            ))
            .await;
        }
        payload["prompt"] = json!(assembled.assembled_prompt);
        payload["quotes"] = sanitized_quotes.clone();
        // 保留前端 composerDraft.text 原文不覆写，防止破坏带偏移量的 Skill token `_offset` 还原。
        if let Some(draft) = payload.get_mut("composerDraft").and_then(Value::as_object_mut) {
            draft.insert("quotes".into(), sanitized_quotes);
        }
        payload["_quoteTitleSource"] = json!(title_source);
        payload["_quoteNamingSource"] = json!(naming_source);
        let target_tid = (action != "create")
            .then(|| {
                payload["threadId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .flatten();
        let pending_key = client_msg_id
            .unwrap_or_else(|| format!("{action}-quote-{}", uuid::Uuid::new_v4()));
        self.quote_refs
            .stage_pending(&pending_key, target_tid.as_deref(), assembled.entry.clone());
        Ok(Some((pending_key, target_tid, assembled.entry)))
    }

    /// 分支到新聊天（`forkThread`）成功后浅拷贝截至分叉点的旁路引用索引，独立生命周期：
    /// 仅当父会话存在旁路引用时才执行分页采集；若分页失败或游标成环，保守回退 `None` 全量拷贝不误删。
    pub(super) async fn copy_forked_thread_quotes(
        &self,
        source_id: &str,
        new_id: &str,
        fork_turn_id: Option<&str>,
        value: &Value,
        authorization: &HarnessAuthorization,
    ) {
        let source_has_quotes = {
            let quote_refs_check = self.quote_refs.clone();
            let source_owned = source_id.to_owned();
            tokio::task::spawn_blocking(move || quote_refs_check.has_entries(&source_owned))
                .await
                .unwrap_or(false)
        };
        if !source_has_quotes {
            return;
        }
        let keep_hashes = if fork_turn_id.is_some() {
            let mut hashes = std::collections::HashSet::new();
            let collect_turns = |turns: &[Value], out: &mut std::collections::HashSet<String>| {
                for turn in turns {
                    for item in turn["items"].as_array().into_iter().flatten() {
                        if matches!(
                            item["type"].as_str(),
                            Some("userMessage" | "steeringUserMessage")
                        ) && let Some(h) = quote_refs::item_text_hash(item)
                        {
                            out.insert(h);
                        }
                    }
                }
            };
            if let Some(turns) = value["thread"]["turns"]
                .as_array()
                .or_else(|| value["turns"].as_array())
            {
                collect_turns(turns, &mut hashes);
                Some(hashes)
            } else {
                let mut cursor: Option<String> = None;
                let mut seen_cursors = std::collections::HashSet::new();
                let mut complete = false;
                for _ in 0..100 {
                    let mut req = json!({"threadId": new_id, "limit": 200});
                    if let Some(c) = cursor.as_deref() {
                        req["cursor"] = json!(c);
                    }
                    let Ok(hist_res) = self.call_backend("history", req, authorization).await else {
                        complete = false;
                        break;
                    };
                    let Ok(hist) = native_result(hist_res) else {
                        complete = false;
                        break;
                    };
                    if hist["scope"] == "items" {
                        for item in hist["data"].as_array().into_iter().flatten() {
                            if matches!(
                                item["type"].as_str(),
                                Some("userMessage" | "steeringUserMessage")
                            ) && let Some(h) = quote_refs::item_text_hash(item)
                            {
                                hashes.insert(h);
                            }
                        }
                    } else if let Some(turns) = hist["data"].as_array() {
                        collect_turns(turns, &mut hashes);
                    }
                    let next = hist["nextCursor"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    match next {
                        None => {
                            complete = true;
                            break;
                        }
                        Some(next_cursor) if seen_cursors.insert(next_cursor.clone()) => {
                            cursor = Some(next_cursor);
                        }
                        Some(_) => {
                            // 遇到跨页重复游标成环说明历史页不完整，保守回退 None 避免误删未遍历轮次的引用索引。
                            complete = false;
                            break;
                        }
                    }
                }
                if complete { Some(hashes) } else { None }
            }
        } else {
            None
        };
        let quote_refs_fork = self.quote_refs.clone();
        let source_owned = source_id.to_owned();
        let new_owned = new_id.to_owned();
        let _ = tokio::task::spawn_blocking(move || {
            quote_refs_fork.copy_thread_filtered(&source_owned, &new_owned, keep_hashes.as_ref());
        })
        .await;
    }

    pub(super) async fn call_backend(
        &self,
        action: &str,
        mut payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use action::{CommandAction, HarnessAction, QueueAction, ReadAction};

        if self.closing.load(Ordering::Acquire) {
            return Err(ApiError::new(503, "远程服务正在关闭，操作尚未派发").into());
        }
        let action_kind = HarnessAction::parse(action);
        if matches!(
            action_kind,
            HarnessAction::Command(
                CommandAction::Send | CommandAction::Create | CommandAction::Queue(QueueAction::Edit)
            )
        ) {
            queue_input::validate_draft(&payload)?;
        }
        // 仅在缺失时计算兜底指纹，绝不覆盖 `call_authorized` 在引用组装改写 prompt/quotes 之前基于原始载荷预计算的指纹。
        if matches!(
            action_kind,
            HarnessAction::Command(CommandAction::Queue(
                QueueAction::Edit | QueueAction::CancelEdit
            ))
        ) && payload.get("_queueEditFingerprint").is_none()
        {
            payload["_queueEditFingerprint"] =
                json!(queue_input::fingerprint(action_kind.as_str(), &payload));
        }
        let instance_id = payload
            .get("instanceId")
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 160)
                    .map(str::to_owned)
                    .ok_or_else(|| ApiError::new(400, "会话实例标识无效"))
            })
            .transpose()?;
        if let Some(id) = &instance_id {
            let backend = id.split(':').next().unwrap_or("");
            if !instances::TYPES.iter().any(|kind| kind.id == backend) {
                return Err(ApiError::new(400, "未知会话实例类型").into());
            }
            if payload.get("backend").is_some_and(|value| value != backend) {
                return Err(ApiError::new(409, "会话类型与实例不匹配").into());
            }
            payload["backend"] = json!(backend);
        }
        let thread_id_owned = payload["threadId"].as_str().map(str::to_owned);
        let thread_id = thread_id_owned.as_deref();
        let claude_thread = thread_id.is_some_and(claude::Claude::owns_id);
        let antigravity_thread = thread_id.is_some_and(antigravity::Antigravity::owns_id);
        if action_kind == HarnessAction::Command(CommandAction::ReleaseExternalHolders)
            && !claude_thread
        {
            // 只有 Claude 会话能核对并关闭别的进程的持有；Codex 与 Antigravity 的占用提示仍只提供重试。
            return Err(ApiError::new(409, "仅 Claude 会话支持关闭其他占用").into());
        }
        if action_kind == HarnessAction::Command(CommandAction::RetryTurn)
            && (claude_thread || antigravity_thread)
        {
            // 用户要求仅在支持原生空输入续跑的 Codex 实例开放原位重试；Claude 与 Antigravity 不支持该接口。
            return Err(ApiError::new(409, "当前实例不支持原位重试").into());
        }
        let requested_owned = payload["backend"].as_str().map(str::to_owned);
        let requested = requested_owned.as_deref();
        if requested.is_some_and(|backend| !instances::TYPES.iter().any(|kind| kind.id == backend))
        {
            return Err(ApiError::new(400, "会话后端无效").into());
        }
        if requested.is_some_and(|backend| !matches!(backend, "codex" | "claude" | "antigravity"))
        {
            // 新类型可先注册检测和设置，但必须提供执行适配器后才能派发，不能默认落到 Codex。
            return Err(ApiError::new(409, "该会话类型的执行接入尚未支持").into());
        }
        // 用户要求创建后类型固定；以已保存会话身份路由，不能由页面改写。
        if thread_id.is_some()
            && let Some(backend) = requested
        {
            let expected_backend = if claude_thread {
                "claude"
            } else if antigravity_thread {
                "antigravity"
            } else {
                "codex"
            };
            if backend != expected_backend {
                return Err(ApiError::new(409, "已创建的会话不能切换运行类型").into());
            }
        }
        // 用户要求每个实例独立控制；已有会话的实例来自保存身份，客户端不能通过参数改投另一个环境。
        if let Some(id) = &instance_id {
            let expected = if let Some(thread_id) = thread_id {
                if claude_thread {
                    self.claude.instance_id(thread_id).await?
                } else if antigravity_thread {
                    self.antigravity.instance_id(thread_id).await?
                } else {
                    "codex:local".into()
                }
            } else {
                id.clone()
            };
            if *id != expected {
                return Err(ApiError::new(409, "已创建的会话不能切换运行实例").into());
            }
            if requested == Some("codex") && id != "codex:local" {
                return Err(ApiError::new(409, "该 Codex 实例的执行接入尚未支持").into());
            }
        }
        // Antigravity 子代理只允许只读动作：在附件落盘与路径映射之前拦截写请求，避免产生临时文件或返回 409。
        if antigravity_thread
            && let Some(id) = thread_id
            && antigravity::Antigravity::is_subagent_id(id)
            && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_preflight())
        {
            return Err(ApiError::new(
                403,
                "Antigravity 子代理仅支持只读查看，请返回主会话操作",
            )
            .into());
        }
        if desktop_images::has_refs(&payload) {
            let _stage = send_timing::stage("attachmentsStageMs");
            // 用户要求全实例与全端统一暂存架构：桌面与远程设备均可提交归属自身的暂存原图引用，
            // 在此按 device.id 隔离校验并解析为 localPath（不修改磁盘原图），再由 Codex/Claude/Antigravity 出站层无感适配。
            if !matches!(
                action_kind,
                HarnessAction::Command(
                    CommandAction::Send
                        | CommandAction::Create
                        | CommandAction::SetGoal
                        | CommandAction::Queue(QueueAction::Edit)
                )
            ) {
                return Err(ApiError::new(400, "当前操作不接受图片附件").into());
            }
            desktop_images::resolve(self.state_dir.clone(), &mut payload, authorization).await?;
        }
        if payload.get("files").is_some() {
            let _stage = send_timing::stage("attachmentsStageMs");
            if !matches!(
                action_kind,
                HarnessAction::Command(
                    CommandAction::Send
                        | CommandAction::Create
                        | CommandAction::SetGoal
                        | CommandAction::Queue(QueueAction::Edit)
                )
            ) {
                return Err(ApiError::new(400, "当前操作不接受文件和文件夹附件").into());
            }
            let paths = input_files::stage(self.state_dir.clone(), &payload, authorization).await?;
            if claude_thread || requested == Some("claude") {
                let config = if !claude_thread {
                    match &instance_id {
                        Some(id) => Some(self.claude_instance_config(id).await?),
                        None => None,
                    }
                } else {
                    None
                };
                let target_paths = self.claude
                    .local_input_paths(thread_id, config, paths)
                    .await
                    .map_err(|error| {
                        ApiError::new(
                            409,
                            format!("附件无法映射到目标 Claude 环境，消息尚未发送：{error}"),
                        )
                    })?
                    ;
                // Claude 原生 CLI 当前仍通过正文接收目标 WSL 路径；Codex 走下方结构化 mention。
                input_files::replace_paths(&mut payload, target_paths.iter().map(PathBuf::from).collect())?;
                input_files::append_paths(&mut payload, target_paths);
            } else if antigravity_thread || requested == Some("antigravity") {
                let config = if !antigravity_thread {
                    match &instance_id {
                        Some(id) => Some(self.antigravity_instance_config(id).await?),
                        None => None,
                    }
                } else {
                    None
                };
                let target_paths = self
                    .antigravity
                    .local_input_paths(thread_id, config, paths)
                    .await
                    .map_err(|error| {
                        ApiError::new(
                            409,
                            format!("附件无法映射到目标 Antigravity 环境，消息尚未发送：{error}"),
                        )
                    })?;
                // Antigravity ACP 协议中通过正文携带映射后的文件路径，保持纯 ACP 协议边界。
                input_files::replace_paths(&mut payload, target_paths.iter().map(PathBuf::from).collect())?;
                input_files::append_paths(&mut payload, target_paths);
            } else {
                input_files::replace_paths(&mut payload, paths)?;
            }
        }
        if action_kind == HarnessAction::Read(ReadAction::SessionMetrics) {
            let id = thread_id.ok_or_else(|| ApiError::new(400, "缺少会话 ID"))?;
            authorization.check().await?;
            let mut metrics = if claude_thread {
                self.claude.session_metrics(id).await?
            } else if antigravity_thread {
                self.antigravity.session_metrics(id).await?
            } else if let Some(mut side) = self.harness.side_session_metrics(&id).await {
                let live = self.harness.session_live_turn(id).await.map(|(turn,_)| turn);
                if let Some(turn) = live.or_else(||side["turnId"].as_str().map(str::to_owned))
                    && let Some(home) = self.harness.live_codex_home_dir().await {
                    let directory = self.state_dir.clone();
                    let thread = id.to_owned();
                    let owner = turn.clone();
                    if let Ok(Some(timing)) = tokio::task::spawn_blocking(move ||
                        crate::codex_request_timing::read(&directory,&home,&thread,&owner,None)).await {
                        if side["turnId"]!=turn {side=json!({"source":"codex-side","turnId":turn});}
                        timing.apply(&mut side);
                    }
                }
                side
            } else {
                Box::pin(self.codex_session_metrics_fallback(id.to_owned())).await
            };
            if !claude_thread && !antigravity_thread {
                self.harness.apply_generation_metrics(id, &mut metrics).await;
            }
            let metrics = session_metrics::with_cache_expiry(metrics, id);
            let metrics = session_metrics_cost::enrich(metrics, &self.state_dir);
            let backend = if claude_thread {
                "claude"
            } else if antigravity_thread {
                "antigravity"
            } else {
                "codex"
            };
            return Ok(json!({"ok":true,"threadId":id,"backend":backend,"metrics":metrics}));
        }
        if action_kind == HarnessAction::Read(ReadAction::ClaudeUsage) {
            // 本地消费扫描只在用户展开额度详情时按需执行，不进入默认额度轮询或消息发送链路。
            let include_local = payload["includeLocal"] == true;
            let allow_probe = authorization.device.key_id == desktop::DEVICE_KEY_ID
                || !self
                    .access_policy
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .read_only;
            // 用户要求只能经会话所属 WSL 的 Claude 读取额度；已有会话始终使用保存的实例身份。
            let manual_refresh = payload["manualRefresh"] == true;
            return if claude_thread {
                self.claude
                    .session_subscription_usage_with_mode(
                        thread_id.unwrap(),
                        allow_probe,
                        include_local,
                        manual_refresh,
                    )
                    .await
            } else if requested == Some("claude") {
                let config = if let Some(id) = &instance_id {
                    self.claude_instance_config(id).await?
                } else {
                    self.claude.config()?
                };
                self.claude
                    .subscription_usage_with_mode(config, allow_probe, include_local, manual_refresh)
                    .await
            } else if antigravity_thread {
                // 用户要求 AGY 自动查询：所属实例后台 TUI 负责采集，服务端按账号合并 60 秒内的请求。
                self.antigravity
                    .session_subscription_usage_for(
                        thread_id.unwrap(),
                        allow_probe,
                        include_local,
                        manual_refresh,
                        payload["bootstrapGroup"].as_str(),
                    )
                    .await
                    .map_err(antigravity::api_error)
            } else if requested == Some("antigravity") {
                let config = if let Some(id) = &instance_id {
                    self.antigravity_instance_config(id).await?
                } else {
                    self.antigravity_default_config().await?
                };
                self.antigravity
                    .subscription_usage_for(
                        config,
                        allow_probe,
                        include_local,
                        manual_refresh,
                        payload["bootstrapGroup"].as_str(),
                    )
                    .await
                    .map_err(antigravity::api_error)
            } else {
                Err(ApiError::new(400, "额度读取仅支持 Claude 或 Antigravity 实例").into())
            };
        }
        if action_kind == HarnessAction::Read(ReadAction::AntigravityUsage) {
            let allow_probe = authorization.device.key_id == desktop::DEVICE_KEY_ID
                || !self
                    .access_policy
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .read_only;
            // 用户要求 Antigravity 必须通过官方 CLI 的 ACP 协议获取账号与统计信息，不绕过 CLI。
            return if antigravity_thread {
                self.antigravity
                    .session_account_usage(thread_id.unwrap(), allow_probe)
                    .await
                    .map_err(antigravity::api_error)
            } else if requested == Some("antigravity") {
                let config = if let Some(id) = &instance_id {
                    self.antigravity_instance_config(id).await?
                } else {
                    self.antigravity_default_config().await?
                };
                self.antigravity
                    .account_usage(config, allow_probe)
                    .await
                    .map_err(antigravity::api_error)
            } else {
                Err(ApiError::new(400, "Antigravity 账号与统计读取仅支持 Antigravity 实例").into())
            };
        }
        if matches!(
            action_kind,
            HarnessAction::Read(ReadAction::Models | ReadAction::Skills)
        ) && (claude_thread || requested == Some("claude"))
            && authorization.device.key_id != desktop::DEVICE_KEY_ID
            && self
                .access_policy
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .read_only
        {
            // 只读设备不启动可能加载 Hooks / MCP 的目录探测 CLI；模型和 Skill 共用此边界。
            return Ok(
                json!({"ok":true,"backend":"claude","readOnly":true,"data":[],
                "defaultModel":"","defaultReasoningEffort":""}),
            );
        }
        if matches!(
            action_kind,
            HarnessAction::Read(ReadAction::Models | ReadAction::Skills)
        ) && (antigravity_thread || requested == Some("antigravity"))
            && authorization.device.key_id != desktop::DEVICE_KEY_ID
            && self
                .access_policy
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .read_only
        {
            // 只读设备不启动新的 ACP 探测进程；与 Claude 保持一致的安全边界。
            return Ok(json!({
                "ok": true,
                "backend": "antigravity",
                "readOnly": true,
                "data": [],
                "defaultModel": "",
                "defaultReasoningEffort": ""
            }));
        }
        if antigravity_thread {
            let id = thread_id.unwrap();
            send_timing::set_backend("antigravity");
            send_timing::set_thread_id(id);
            let _backend_stage = send_timing::stage("backendTotalMs");
            // Antigravity 子代理只复用只读查看页；任何发送、停止、审批、删除或设置写入都不能改投其主会话。
            if antigravity::Antigravity::is_subagent_id(id)
                && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_backend())
            {
                return Err(ApiError::new(
                    403,
                    "Antigravity 子代理仅支持只读查看，请返回主会话操作",
                )
                .into());
            }
            return execution::Scope::new(
                self.harness.audit.clone(),
                action_kind.as_str(),
                &payload,
                Some(authorization),
            )
            .recorded(async {
                execution::transport(
                    "antigravity-acp-stdio",
                    action_kind.as_str(),
                    action_kind == HarnessAction::Command(CommandAction::Send),
                );
                match &action_kind {
                    HarnessAction::Read(ReadAction::Thread) => {
                        self.antigravity
                            .detail_authorized(id, Some(authorization))
                            .await
                    }
                    HarnessAction::Read(ReadAction::History) => {
                        self.antigravity
                            .history_authorized(&payload, Some(authorization))
                            .await
                    }
                    HarnessAction::Read(ReadAction::WorkspaceContext) => {
                        self.antigravity.workspace(id).await
                    }
                    HarnessAction::Read(ReadAction::Models) => {
                        self.antigravity
                            .session_models(
                                id,
                                payload["includeAvailable"] == true,
                                payload["forceReload"] == true,
                            )
                            .await
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        self.antigravity
                            .session_skills(id, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Queue) => self.antigravity.queue(id).await,
                    HarnessAction::Read(ReadAction::QueueEdit) => {
                        self.antigravity.queue_edit_state(&payload).await
                    }
                    HarnessAction::Read(ReadAction::SendState) => {
                        self.antigravity.queue_send_state(&payload).await
                    }
                    HarnessAction::Read(ReadAction::RelatedThreads) => {
                        self.antigravity.related_threads(id).await
                    }
                    HarnessAction::Read(ReadAction::SidePresence) => {
                        self.antigravity
                            .side_presence(&payload, authorization)
                            .await
                    }
                    HarnessAction::Read(
                        ReadAction::BackgroundTaskRecords | ReadAction::BackgroundTaskDetail,
                    ) => {
                        self.antigravity
                            .task_records(id, payload["taskId"].as_str())
                            .await
                    }
                    HarnessAction::Read(ReadAction::BackgroundTasks)
                    | HarnessAction::Command(CommandAction::StopBackgroundTask) => {
                        Err(ApiError::new(
                            409,
                            "AGY 尚无已验证的实时后台任务列表和单任务停止接口",
                        )
                        .into())
                    }
                    HarnessAction::Command(cmd) => {
                        self.antigravity
                            .command_action(*cmd, &payload, authorization)
                            .await
                    }
                    HarnessAction::Read(_) | HarnessAction::Other(_) => {
                        self.antigravity
                            .command(action_kind.as_str(), &payload, authorization)
                            .await
                    }
                }
            })
            .await
            .map_err(antigravity::api_error);
        }
        if requested == Some("antigravity") {
            send_timing::set_backend("antigravity");
            let selected_config = {
                let _stage = send_timing::stage("resolveProjectMs");
                if let Some(id) = &instance_id {
                    self.antigravity_instance_config(id).await?
                } else {
                    self.antigravity_default_config().await?
                }
            };
            send_timing::set_instance_id(&selected_config.instance_id());
            let cwd = {
                let _stage = send_timing::stage("resolveProjectMs");
                if let Some(project_id) = payload["projectId"].as_str().filter(|s| !s.is_empty()) {
                    let context = self
                        .call_codex_backend(
                            "workspaceContext",
                            json!({"projectId":project_id}),
                            authorization,
                        )
                        .await?;
                    let context = native_result(context)?;
                    anyhow::ensure!(
                        context["hostId"] == "local" && context["projectId"] == project_id,
                        "Antigravity 仅支持已确认的本机项目"
                    );
                    context["cwd"]
                        .as_str()
                        .context("项目工作目录不可用")?
                        .to_owned()
                } else {
                    String::new()
                }
            };
            let _backend_stage = send_timing::stage("backendTotalMs");
            return execution::Scope::new(
                self.harness.audit.clone(),
                action_kind.as_str(),
                &payload,
                Some(authorization),
            )
            .recorded(async {
                execution::transport(
                    "antigravity-acp-stdio",
                    action_kind.as_str(),
                    action_kind == HarnessAction::Command(CommandAction::Send),
                );
                match &action_kind {
                    HarnessAction::Read(ReadAction::Models) => {
                        self.antigravity
                            .models_in(selected_config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        self.antigravity
                            .skills_in(selected_config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Command(CommandAction::Create) => {
                        self.antigravity
                            .create_in(selected_config, &payload, &cwd, authorization)
                            .await
                    }
                    _ => Err(ApiError::new(400, "此操作需要已创建的 Antigravity 会话").into()),
                }
            })
            .await
            .map_err(antigravity::api_error);
        }
        if claude_thread {
            let id = thread_id.unwrap();
            send_timing::set_backend("claude");
            send_timing::set_thread_id(id);
            let _backend_stage = send_timing::stage("backendTotalMs");
            // Claude 子代理只复用现有查看页；任何发送、停止、审批或设置写入都不能改投其主会话。
            if claude::Claude::is_subagent_id(id)
                && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_backend())
            {
                return Err(
                    ApiError::new(403, "Claude 子代理仅支持只读查看，请返回主会话操作").into(),
                );
            }
            return execution::Scope::new(
                self.harness.audit.clone(),
                action_kind.as_str(),
                &payload,
                Some(authorization),
            )
            .recorded(async {
                execution::transport(
                    "claude-wsl-stdio",
                    action_kind.as_str(),
                    action_kind == HarnessAction::Command(CommandAction::Send),
                );
                match &action_kind {
                    HarnessAction::Read(ReadAction::Thread) => {
                        self.claude.detail_authorized(id, Some(authorization)).await
                    }
                    HarnessAction::Read(ReadAction::History) => {
                        self.claude
                            .history_authorized(&payload, Some(authorization))
                            .await
                    }
                    HarnessAction::Read(ReadAction::WorkspaceContext) => {
                        self.claude.workspace(id).await
                    }
                    HarnessAction::Read(ReadAction::Models) => {
                        self.claude
                            .session_models(
                                id,
                                payload["includeAvailable"] == true,
                                payload["forceReload"] == true,
                            )
                            .await
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        self.claude
                            .session_skills(id, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Queue) => self.claude.queue(id).await,
                    HarnessAction::Read(ReadAction::QueueEdit) => {
                        self.claude.queue_edit_state(&payload).await
                    }
                    HarnessAction::Read(ReadAction::SendState) => {
                        self.claude.queue_send_state(&payload).await
                    }
                    HarnessAction::Read(ReadAction::RelatedThreads) => {
                        self.claude.related_threads(id).await
                    }
                    HarnessAction::Read(
                        ReadAction::BackgroundTaskRecords
                        | ReadAction::BackgroundTaskDetail
                        | ReadAction::BackgroundTasks,
                    ) => {
                        self.claude
                            .background_tasks(action_kind.as_str(), &payload, authorization)
                            .await
                    }
                    HarnessAction::Command(cmd) => {
                        self.claude
                            .command_action(*cmd, &payload, authorization)
                            .await
                    }
                    HarnessAction::Read(_) | HarnessAction::Other(_) => {
                        self.claude
                            .command(action_kind.as_str(), &payload, authorization)
                            .await
                    }
                }
            })
            .await
            .map_err(claude::api_error);
        }
        if requested == Some("claude") {
            send_timing::set_backend("claude");
            let selected_config = {
                let _stage = send_timing::stage("resolveProjectMs");
                if let Some(id) = &instance_id {
                    Some(self.claude_instance_config(id).await?)
                } else {
                    None
                }
            };
            if let Some(cfg) = &selected_config {
                send_timing::set_instance_id(&cfg.instance_id());
            }
            let cwd = {
                let _stage = send_timing::stage("resolveProjectMs");
                if let Some(project_id) = payload["projectId"].as_str().filter(|s| !s.is_empty()) {
                    let context = self
                        .call_codex_backend(
                            "workspaceContext",
                            json!({"projectId":project_id}),
                            authorization,
                        )
                        .await?;
                    let context = native_result(context)?;
                    anyhow::ensure!(
                        context["hostId"] == "local" && context["projectId"] == project_id,
                        "Claude 仅支持已确认的本机项目"
                    );
                    context["cwd"]
                        .as_str()
                        .context("项目工作目录不可用")?
                        .to_owned()
                } else {
                    String::new()
                }
            };
            let _backend_stage = send_timing::stage("backendTotalMs");
            return execution::Scope::new(
                self.harness.audit.clone(),
                action_kind.as_str(),
                &payload,
                Some(authorization),
            )
            .recorded(async {
                execution::transport(
                    "claude-wsl-stdio",
                    action_kind.as_str(),
                    action_kind == HarnessAction::Command(CommandAction::Send),
                );
                match &action_kind {
                    HarnessAction::Read(ReadAction::ProjectTrust) => {
                        let config = match selected_config {
                            Some(config) => config,
                            None => self.claude.config()?,
                        };
                        self.claude.project_trust(config, &cwd, None, None).await
                    }
                    HarnessAction::Read(ReadAction::Models) => {
                        if let Some(config) = selected_config {
                            self.claude
                                .models_in(config, &cwd, payload["forceReload"] == true)
                                .await
                        } else {
                            self.claude
                                .models(&cwd, payload["forceReload"] == true)
                                .await
                        }
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        let config = match selected_config {
                            Some(config) => config,
                            None => self.claude.config()?,
                        };
                        self.claude
                            .skills_in(config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Command(CommandAction::Create) => {
                        if let Some(config) = selected_config {
                            self.claude
                                .create_in(config, &payload, &cwd, authorization)
                                .await
                        } else {
                            self.claude.create(&payload, &cwd, authorization).await
                        }
                    }
                    _ => Err(ApiError::new(400, "此操作需要已创建的 Claude 会话").into()),
                }
            })
            .await
            .map_err(claude::api_error);
        }
        // 用户要求默认仅 Codex；旧客户端或后台读取未显式启用 Claude 时也不能启动 WSL 扫描。
        let include_claude = payload["includeClaude"] == true;
        let is_sidebar = action_kind == HarnessAction::Read(ReadAction::Sidebar);
        // 托盘后台未读角标轮询携带 lightweight=true：仅做纯内存未读聚合，跳过全部目录发现与外部占用扫描。
        let lightweight_sidebar = is_sidebar && payload["lightweight"] == true;
        let enabled_instances = parse_enabled_instance_ids(&payload)?;
        if let Some(object) = payload.as_object_mut() {
            object.remove("instanceId");
            object.remove("enabledInstanceIds");
            object.remove("backend");
            if !lightweight_sidebar {
                object.remove("lightweight");
            }
        }
        // 实例显示开关不改变既有项目发现；仅在 Codex 未启用且目录确实不可用时保留 Harness 自有项目。
        send_timing::set_backend("codex");
        send_timing::set_instance_id("codex:local");
        let _codex_backend_stage = send_timing::stage("backendTotalMs");
        let mut result = match self
            .call_codex_backend(action_kind.as_str(), payload, authorization)
            .await
        {
            Ok(value) => value,
            Err(failure)
                if is_sidebar
                    && enabled_instances
                        .as_ref()
                        .is_some_and(|ids| !ids.iter().any(|id| id == "codex:local")) =>
            {
                let mut value = self.harness.folder_sidebar().await;
                value["projectPreferencesWarning"] = json!(format!(
                    "Codex 项目目录暂不可用：{failure}。已保留 Harness 登记及本机已保存的项目。"
                ));
                value
            }
            Err(failure) => return Err(failure),
        };
        instances::annotate_codex(&mut result);
        if is_sidebar {
            let projects = result["projects"].as_array().cloned().unwrap_or_default();
            result["projects"] = json!(self.harness.merge_local_projects(projects).await);
        }
        if is_sidebar
            && let Some(ids) = &enabled_instances
        {
            // 按实例筛选只改变返回列表；关闭实例不停止原生任务，也不删除会话。
            instances::filter_sidebar(&mut result, ids);
            if lightweight_sidebar {
                self.claude
                    .merge_sidebar_instances_lightweight(&mut result, Some(ids))
                    .await;
                self.antigravity
                    .merge_sidebar_instances_lightweight(&mut result, Some(ids))
                    .await;
            } else {
                // 用户要求完整支持本机与 WSL Claude 识别和发现；对所有已启用 claude:* 实例执行只读发现。
                for id in ids.iter().filter(|id| id.starts_with("claude:")) {
                    let outcome = async {
                        let config = self.claude_instance_config(id).await?;
                        self.claude.discover_in(&config, &result).await
                    }
                    .await;
                    if let Err(failure) = outcome {
                        // 首次升级后若存在未运行且尚未探测过的 WSL，不因暂未解析出该实例配置而在侧栏误报红字。
                        let suppressed_stopped_wsl = id.starts_with("claude:wsl:")
                            && failure.downcast_ref::<ApiError>().is_some_and(|e| e.code == 409)
                            && preferences::detect(&self.state_dir, false)
                                .await
                                .iter()
                                .any(|env| {
                                    env.error.as_deref()
                                        == Some(preferences::WSL_STOPPED_UNPROBED_ERROR)
                                });
                        if !suppressed_stopped_wsl {
                            result["claudeDiscoveryError"] =
                                json!(format!("Claude 实例发现暂不可用：{failure}"));
                        }
                    }
                }
                self.claude
                    .merge_sidebar_instances(&mut result, Some(ids))
                    .await;
                // 用户要求（2026-12-02）：对齐 Claude 只读发现逻辑，Antigravity 会话发现仅走本地只读索引
                // （`conversation_summaries.db`），不再冷启 `agy acp` 与 MCP；先原子抢占 in-flight 守卫，
                // 再将环境配置解析与只读扫描一并下沉至后台批量任务，彻底消除冷启动阻塞与 TOCTOU 并发重入。
                let mut due_antigravity = Vec::new();
                for id in ids.iter().filter(|id| id.starts_with("antigravity:")) {
                    if self.antigravity.should_schedule_discovery(id).await
                        && let Some(guard) = self.antigravity.try_acquire_discovery_inflight(id)
                    {
                        due_antigravity.push((id.clone(), guard));
                    }
                    if let Some(failure) = self.antigravity.last_discovery_error(id).await {
                        result["antigravityDiscoveryError"] =
                            json!(format!("Antigravity 实例发现暂不可用：{failure}"));
                    }
                }
                if !due_antigravity.is_empty() {
                    let controller = authorization.controller.clone();
                    let sidebar_snapshot = result.clone();
                    tokio::spawn(async move {
                        controller
                            .run_antigravity_discovery_batch(due_antigravity, sidebar_snapshot)
                            .await;
                    });
                }
                self.antigravity
                    .merge_sidebar_instances(&mut result, Some(ids))
                    .await;
            }
        } else if is_sidebar && include_claude {
            // 用户要求默认仅启用 Codex；网页明确关闭 Claude 时不触发 WSL 原生会话发现。
            // 用户要求在正常列表刷新中只读发现指定 WSL 原生会话；不能复制其他服务登记文件或启动/恢复模型来“发现”。
            if lightweight_sidebar {
                self.claude.merge_sidebar_lightweight(&mut result).await;
            } else {
                if let Err(failure) = self.claude.discover(&result).await {
                    result["claudeDiscoveryError"] =
                        json!(format!("Claude 原生会话发现暂不可用：{failure}"));
                }
                // 两种后端共用同一项目目录；在同一服务目录中合并 Claude 会话。
                self.claude.merge_sidebar(&mut result).await;
            }
        }
        Ok(result)
    }

    pub(super) async fn claude_instance_config(&self, id: &str) -> anyhow::Result<claude::WslConfig> {
        if let Ok(default) = self.claude.config()
            && id == default.instance_id()
        {
            return Ok(default);
        }
        // 新实例只能从服务端检测结果解析；不接受请求携带的发行版、用户或程序路径。
        let environments = preferences::detect(&self.state_dir, false).await;
        let instance = instances::catalog(&environments)
            .into_iter()
            .find(|instance| instance.id == id && instance.backend == "claude" && instance.ready)
            .ok_or_else(|| ApiError::new(409, "所选 Claude 实例暂不可用或执行接入尚未支持"))?;
        Ok(claude::WslConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    /// 按共享设置中已启用的 Antigravity 实例执行一次启动期纯只读会话发现预热。
    pub(super) async fn discover_enabled_antigravity_instances(&self) {
        if self.closing.load(Ordering::Acquire) {
            return;
        }
        let ids = self.shared_settings.enabled_antigravity_instance_ids().await;
        if ids.is_empty() {
            return;
        }
        let mut due = Vec::new();
        for id in ids {
            if self.antigravity.should_schedule_discovery(&id).await
                && let Some(guard) = self.antigravity.try_acquire_discovery_inflight(&id)
            {
                due.push((id, guard));
            }
        }
        if due.is_empty() {
            return;
        }
        let mut sidebar = self.harness.folder_sidebar().await;
        let projects = sidebar["projects"].as_array().cloned().unwrap_or_default();
        sidebar["projects"] = json!(self.harness.merge_local_projects(projects).await);
        self.run_antigravity_discovery_batch(due, sidebar).await;
    }

    /// 在后台批量执行已抢占去重守卫的 Antigravity 只读会话发现：
    /// 同一批次共享一次 `preferences::detect` 环境目录快照，配置缺失也写入冷却退避，避免热路径反复探测。
    pub(super) async fn run_antigravity_discovery_batch(
        &self,
        items: Vec<(String, antigravity::DiscoveryInflightGuard)>,
        sidebar: Value,
    ) {
        if items.is_empty() || self.closing.load(Ordering::Acquire) {
            return;
        }
        let environments = preferences::detect(&self.state_dir, false).await;
        let catalog = instances::catalog(&environments);
        for (id, _inflight) in items {
            if self.closing.load(Ordering::Acquire) {
                break;
            }
            let config = catalog
                .iter()
                .find(|instance| {
                    instance.id == id && instance.backend == "antigravity" && instance.ready
                })
                .map(|instance| antigravity::acp::EnvConfig {
                    distribution: instance.distribution.clone(),
                    user: instance.user.clone(),
                    executable: instance.executable.clone(),
                });
            let Some(config) = config else {
                let has_stopped_unprobed_wsl = id.starts_with("antigravity:wsl:")
                    && environments.iter().any(|env| {
                        env.error.as_deref() == Some(preferences::WSL_STOPPED_UNPROBED_ERROR)
                    });
                if has_stopped_unprobed_wsl {
                    // 目标 WSL 当前未运行且尚未探测过：静默推迟复查，不向侧栏输出误导性错误，也不冷启 WSL。
                    self.antigravity.defer_stopped_wsl_discovery(&id).await;
                } else {
                    self.antigravity
                        .record_discovery_error(
                            &id,
                            "所选 Antigravity 实例暂不可用或未检测到 agy CLI".into(),
                        )
                        .await;
                }
                continue;
            };
            if let Err(error) = self
                .antigravity
                .discover_in_and_notify(&config, &sidebar)
                .await
            {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.discovery_failed",
                    json!({
                        "instanceId": id,
                        "message": format!("{error:#}"),
                    }),
                );
            }
        }
    }

    pub(super) async fn antigravity_instance_config(
        &self,
        id: &str,
    ) -> anyhow::Result<antigravity::acp::EnvConfig> {
        // 新实例只能从服务端检测结果解析；不接受请求携带的发行版、用户或程序路径。
        let environments = preferences::detect(&self.state_dir, false).await;
        let instance = instances::catalog(&environments)
            .into_iter()
            .find(|instance| {
                instance.id == id && instance.backend == "antigravity" && instance.ready
            })
            .ok_or_else(|| ApiError::new(409, "所选 Antigravity 实例暂不可用或未检测到 agy CLI"))?;
        Ok(antigravity::acp::EnvConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    pub(super) async fn antigravity_default_config(&self) -> anyhow::Result<antigravity::acp::EnvConfig> {
        let environments = preferences::detect(&self.state_dir, false).await;
        let mut candidates: Vec<_> = instances::catalog(&environments)
            .into_iter()
            .filter(|instance| instance.backend == "antigravity" && instance.ready)
            .collect();
        // 优先使用本机 Antigravity 实例，不存在时回退至已检测就绪的 WSL Antigravity 实例。
        candidates.sort_by_key(|instance| !instance.distribution.is_empty());
        let instance = candidates
            .into_iter()
            .next()
            .ok_or_else(|| ApiError::new(409, "未检测到可用的 Antigravity 实例（需要官方 agy CLI）"))?;
        Ok(antigravity::acp::EnvConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    pub(super) async fn call_codex_backend(
        &self,
        action: &str,
        payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if action == "workspaceContext"
            && payload["threadId"].is_null()
            && let Some(id) = payload["projectId"].as_str()
            && let Some(context) = self.harness.local_project_context(id).await
        {
            return Ok(context);
        }
        // 用户要求移除远程桌面注入路由：所有 Codex 读写都由服务管理，失败只保留原错误与回执，不换通道重发。
        #[cfg(test)]
        if let Some(bridge) = self.test_backend.get() {
            return bridge.call_authorized(action, payload, authorization).await;
        }
        execution::Scope::service(
            self.harness.audit.clone(),
            action,
            &payload,
            Some(authorization),
        )
        .recorded(self.harness.call(action, payload, Some(authorization)))
        .await
    }

    pub(super) async fn hydrate_priority_unread_state(
        &self,
        sidebar: &mut Value,
        requested: &HashSet<&str>,
        authorization: &HarnessAuthorization,
    ) {
        let targets = ["recent", "pinnedThreads"]
            .into_iter()
            .flat_map(|key| {
                sidebar[key]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|row| {
                        let id = notification_thread_id(&row["id"])?;
                        (requested.contains(id) && row["hasUnreadTurn"].is_null())
                            .then(|| id.to_owned())
                    })
            })
            .collect::<HashSet<_>>();
        if targets.is_empty() {
            return;
        }

        // 用户要求优先事项清除必须依据实际已读状态；原生 thread/list 对 notLoaded 会话不返回已读字段，
        // 这里只补读本次目标，读取失败继续保留 null，不能把未知状态直接当成已读。
        let started = Instant::now();
        let target_count = targets.len();
        let mut resolved = HashMap::new();
        let mut failure_count = 0usize;
        let mut failure_samples = Vec::new();
        let record_failure = |samples: &mut Vec<Value>,
                              count: &mut usize,
                              thread_id: &str,
                              stage: &str,
                              detail: Value| {
            *count += 1;
            if samples.len() < 32 {
                samples.push(json!({"threadId":thread_id,"stage":stage,"detail":detail}));
            }
        };
        // 使用有界并发补读多个未加载目标，避免批量清除时按 O(N) 串行等待。
        const HYDRATE_CONCURRENCY: usize = 8;
        use futures_util::StreamExt;
        let outcomes = stream::iter(targets)
            .map(|id| async move {
                let result = self
                    .call_backend("thread", json!({"threadId":id}), authorization)
                    .await;
                (id, result)
            })
            .buffer_unordered(HYDRATE_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        for (id, result) in outcomes {
            let value = match result {
                Ok(value) => value,
                Err(error) => {
                    let message = error.to_string().chars().take(512).collect::<String>();
                    record_failure(
                        &mut failure_samples,
                        &mut failure_count,
                        &id,
                        "thread_read_error",
                        json!({"message":message}),
                    );
                    continue;
                }
            };
            let thread = &value["thread"];
            if thread["id"].as_str() != Some(id.as_str()) {
                record_failure(
                    &mut failure_samples,
                    &mut failure_count,
                    &id,
                    "thread_identity_mismatch",
                    json!({"returnedId":thread["id"]}),
                );
                continue;
            }
            let Some(unread) = thread["hasUnreadTurn"].as_bool() else {
                record_failure(
                    &mut failure_samples,
                    &mut failure_count,
                    &id,
                    "unread_state_missing",
                    json!({"hasUnreadTurn":thread["hasUnreadTurn"],"readState":thread["readState"]}),
                );
                continue;
            };
            resolved.insert(id, (unread, thread["readState"].clone()));
        }

        for key in ["recent", "pinnedThreads"] {
            for row in sidebar[key]
                .as_array_mut()
                .into_iter()
                .flatten()
            {
                let Some(id) = notification_thread_id(&row["id"]) else {
                    continue;
                };
                let Some((unread, read_state)) = resolved.get(id) else {
                    continue;
                };
                row["hasUnreadTurn"] = json!(*unread);
                if !read_state.is_null() {
                    row["readState"] = read_state.clone();
                }
            }
        }
        let mut requested_sample = requested.iter().copied().take(32).collect::<Vec<_>>();
        requested_sample.sort_unstable();
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "remote_access.priority_unread_hydration",
            json!({
                "requestId":authorization.request_id,
                "deviceId":authorization.device.id,
                "requestedCount":requested.len(),
                "requestedIdsSample":requested_sample,
                "targetCount":target_count,
                "resolvedCount":resolved.len(),
                "failureCount":failure_count,
                "failureSamples":failure_samples,
                "durationMs":started.elapsed().as_millis(),
            }),
        );
    }

    pub(super) fn publish_backend_event(&self, source: &str, mut event: Value) {
        let should_remove_scheduled = event["method"] == "thread/deleted"
            || (event["method"] == "remote/sideIdleReleased"
                && event["params"]["ephemeral"] == true);
        if event["method"] == "thread/deleted"
            && let Some(id) = event["params"]["threadId"].as_str()
        {
            // 仅永久删除会话时清理旁路引用索引；临时侧边闲置释放（sideIdleReleased）仍可恢复历史查看，不得误删索引。
            self.quote_refs.remove_thread(id);
        }
        if should_remove_scheduled
            && let Some(id) = event["params"]["threadId"].as_str()
        {
            let scheduled_messages = self.scheduled_messages.clone();
            let id = id.to_owned();
            tokio::spawn(async move {
                scheduled_messages.remove_thread(&id).await;
            });
        }
        // Codex 在原生投影接受事件时维护名单；不能在轮询转发历史事件时再次加入已清除项。
        if source == "claude"
            && let Some(id) = event["params"]["threadId"].as_str()
            && claude::Claude::owns_id(id) && !claude::Claude::is_subagent_id(id)
        {
            let priority = &self.harness.recent_priority;
            match event["method"].as_str() {
                Some("thread/deleted") => priority.forget(id),
                Some("thread/started" | "turn/started") => priority.promote(id),
                Some("remote/requestsChanged") if event["params"]["requests"].as_array().is_some_and(|requests| !requests.is_empty()) =>
                    priority.promote(id),
                Some("turn/completed" | "remote/requestsChanged" | "remote/sidebarChanged") =>
                    priority.runtime_changed(),
                _ => {}
            }
        }
        if source == "antigravity"
            && let Some(id) = event["params"]["threadId"].as_str()
            && antigravity::Antigravity::owns_id(id)
            && !antigravity::Antigravity::is_subagent_id(id)
        {
            let priority = &self.harness.recent_priority;
            // 侧边会话本身不进入 RecentPriority 主名单；其执行与待处理审批事件按父子归属提升所属主会话。
            let side_parent = self.antigravity.side_parent_id(id);
            let target_id = side_parent.as_deref().unwrap_or(id);
            match event["method"].as_str() {
                Some("thread/deleted") => {
                    if side_parent.is_none() {
                        priority.forget(id);
                    } else {
                        priority.runtime_changed();
                    }
                }
                Some("thread/started") if side_parent.is_some() => priority.runtime_changed(),
                Some("thread/started" | "turn/started") => priority.promote(target_id),
                Some("thread/status/changed") => {
                    let status_type = event["params"]["status"]["type"]
                        .as_str()
                        .or_else(|| event["params"]["status"].as_str())
                        .unwrap_or("");
                    if matches!(status_type, "active" | "inProgress" | "running") {
                        priority.promote(target_id);
                    } else {
                        priority.runtime_changed();
                    }
                }
                Some("remote/requestsChanged")
                    if event["params"]["requests"]
                        .as_array()
                        .is_some_and(|requests| !requests.is_empty()) =>
                {
                    priority.promote(target_id);
                }
                Some("turn/completed" | "remote/requestsChanged" | "remote/sidebarChanged") => {
                    priority.runtime_changed();
                }
                _ => {}
            }
        }
        // 用户要求（2026-12-04）：Codex、Claude、Antigravity 三端实时事件统一在唯一出口登记队列与正文图片/文件附件，
        // 避免统一暂存原图（localPath）在 Claude/Antigravity 的 thread/queue/changed 或 claude/history/updated 中漏掉 remoteImages。
        if let Some(tid) = event
            .pointer("/params/threadId")
            .and_then(Value::as_str)
            .or_else(|| event.pointer("/params/turn/threadId").and_then(Value::as_str))
            .or_else(|| event.pointer("/params/thread/id").and_then(Value::as_str))
            .filter(|id| !id.is_empty())
            && !self.quote_refs.is_thread_loaded(tid)
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            // 遇到冷态会话事件时在后台异步预热该会话旁路缓存（绝不阻塞实时事件热路径）。
            let quote_refs_warm = self.quote_refs.clone();
            let tid_owned = tid.to_owned();
            handle.spawn_blocking(move || {
                quote_refs_warm.ensure_thread_loaded(&tid_owned);
            });
        }
        self.attach_event_images(&mut event);
        event["_runtimeSource"] = json!(source);
        self.publish_event(event);
    }

    pub(super) async fn event_for_device(&self, device_id: &str, mut event: Value) -> Value {
        let suppressed = event["_targetDevice"]
            .as_str()
            .is_some_and(|id| id != device_id);
        if suppressed {
            // 设备定向事件仍保留连续序号；屏蔽其他设备的内容时用空心跳占位。
            return json!({"method":"remote/heartbeat","channelEpoch":event["channelEpoch"],
                "channelSequence":event["channelSequence"]});
        }
        if let Some(object) = event.as_object_mut() {
            object.remove("_runtimeSource");
            object.remove("_targetDevice");
        }
        event
    }

    pub(super) async fn replay_for_device(&self, device_id: &str, mut replay: Value) -> Value {
        if let Some(events) = replay["events"].as_array_mut() {
            for event in events {
                *event = self.event_for_device(device_id, event.clone()).await;
            }
        }
        replay
    }

    pub(super) async fn execute(
        self: &Arc<Self>,
        device: Device,
        request_id: String,
        action: String,
        payload: Value,
    ) -> Result<Value, ApiError> {
        self.execute_with_timing(device, request_id, action, payload, Instant::now(), false)
            .await
    }

    pub(super) async fn execute_with_timing(
        self: &Arc<Self>,
        device: Device,
        request_id: String,
        action: String,
        payload: Value,
        http_started_at: Instant,
        desktop_channel: bool,
    ) -> Result<Value, ApiError> {
        // 用户要求发送与引导都可追踪：统一 requestId 贯穿前后端，不记录正文或敏感内容。
        let timing = send_timing::is_tracked_action(&action).then(|| {
            let collector = send_timing::Collector::new(
                request_id.clone(),
                action.clone(),
                device.id.clone(),
                desktop_channel,
                &payload,
                http_started_at,
            );
            collector.add_stage_duration("httpValidateMs", http_started_at.elapsed());
            collector.checkpoint("request_received", json!({}));
            collector
        });
        let auth_check_started = Instant::now();
        let mut authorization = self.authorization(device.clone(), Some(&action));
        authorization.request_id = Some(request_id.clone());
        authorization.check().await.map_err(authorization_error)?;
        if request_id.is_empty()
            || request_id.len() > 100
            || !request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(ApiError::new(400, "需要稳定的客户端请求 ID"));
        }
        let key = format!("{}:{request_id}", device.id);
        let digest = hash(&serde_json::to_string(&json!([action, payload])).unwrap());
        // 未完成删除清理仍依赖原成功回执；换设备或原授权过期不能先淘汰唯一的持久确认。
        let protected_deletions = self.protected_delete_receipts().await;
        if let Some(t) = &timing {
            t.add_stage_duration("authCheckMs", auth_check_started.elapsed());
        }
        let reserve_started = Instant::now();
        let written = {
            let desktop = self.desktop_device.lock().await;
            let mut auth = self.auth.lock().await;
            if !auth
                .resolve_device(desktop.as_ref(), &device.id, Some(&device.key_id))
                .is_some_and(|current| constant_time_eq(&current.token_hash, &device.token_hash))
            {
                return Err(ApiError::new(401, "设备授权已撤销或过期"));
            }
            let mut active_devices = auth
                .devices
                .iter()
                .filter(|device| device.expires_at_ms > now_ms())
                .map(|device| device.id.clone())
                .collect::<std::collections::HashSet<_>>();
            // 本机回执按持久身份保留；远程关闭、换密钥或设备清理不能导致重复执行桌面操作。
            if let Some(desktop) = desktop.as_ref() {
                active_devices.insert(desktop.id.clone());
            }
            drop(desktop);
            // 用户要求（2026-11-29）回执不能堆满后让写操作全部失败：按 receipts.rs 的规则整理，
            // 7 天后精简已处理回执，超限时淘汰最旧的已处理回执，为本次新增留出一个空位。
            receipts::apply_retention(
                &mut auth.receipts,
                now_ms(),
                &active_devices,
                &protected_deletions,
                1,
            );
            if let Some(receipt) = auth.receipts.get(&key) {
                if receipt.payload_hash != digest {
                    return Err(ApiError::new(409, "请求 ID 已用于不同操作"));
                }
                let receipt = receipt.clone();
                let value = receipt_value(&receipt);
                drop(auth);
                let value = self.recover_delete_receipt(&receipt, value).await;
                self.authorization(device, None)
                    .check()
                    .await
                    .map_err(|error| authorization_error(error).after_admission())?;
                return Ok(value);
            }
            if auth.receipts.len() >= MAX_RECEIPTS {
                // 整理后仍满，说明剩下的都是受理中、结果未知或受保护的删除回执，不能淘汰。
                return Err(ApiError::new(
                    429,
                    "结果未确认的操作过多，暂停新的写操作，请先在会话中核对这些操作",
                ));
            }
            auth.receipts.insert(
                key.clone(),
                Receipt {
                    device_id: device.id.clone(),
                    request_id: request_id.clone(),
                    payload_hash: digest.clone(),
                    created_at_ms: now_ms(),
                    state: "pending".into(),
                    result: None,
                    compacted: false,
                },
            );
            let written = self.receipt_log.append(&key, auth.receipts.get(&key));
            self.receipt_log.compact_if_needed(&auth.receipts);
            drop(auth);
            written
        };
        if let Some(t) = &timing {
            t.add_stage_duration("receiptReserveMs", reserve_started.elapsed());
        }
        let controller = self.clone();
        let dispatch_authorization = authorization.clone();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let operation_id = request_id.clone();
        let task_timing = timing.clone();
        // 用户要求受理和持久化一致：排队后由独立任务接管写盘确认及失败清理，
        // 客户端取消等待不能留下永远 pending 的回执；只有受理回执刷盘成功才派发。
        tokio::spawn(async move {
            let flush_started = Instant::now();
            let flushed = written.finished().await;
            if let Some(t) = &task_timing {
                t.add_stage_duration("receiptFlushMs", flush_started.elapsed());
            }
            if let Err(error) = flushed {
                let mut auth = controller.auth.lock().await;
                if auth.receipts.get(&key).is_some_and(|receipt| {
                    receipt.state == "pending" && receipt.payload_hash == digest
                }) {
                    auth.receipts.remove(&key);
                    drop(controller.receipt_log.append(&key, None));
                }
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.receipt_save_failed",
                    json!({"action":action,"error":format!("{error:#}")}),
                );
                if let Some(t) = &task_timing {
                    t.absorb_response("failed", None, Some(503));
                    t.emit();
                }
                let _ = sender.send(Err(ApiError::new(503, "无法保存回执，操作未发送")));
                return;
            }
            let result = match &task_timing {
                Some(t) => {
                    t.checkpoint("backend_dispatch", json!({}));
                    send_timing::scope(
                        t.clone(),
                        controller.call_authorized(&action, payload, &dispatch_authorization),
                    )
                    .await
                }
                None => {
                    controller
                        .call_authorized(&action, payload, &dispatch_authorization)
                        .await
                }
            };
            let finalize_started = Instant::now();
            let mut timing_error_code = None;
            let mut auth = controller.auth.lock().await;
            let receipt = auth.receipts.get_mut(&key).unwrap();
            match result {
                Ok(mut value) => {
                    controller.attach_response_images(&mut value);
                    receipt.state = if value["outcomeUnknown"] == true {
                        "unknown"
                    } else if value["ok"] == true {
                        "completed"
                    } else {
                        "failed"
                    }
                    .into();
                    receipt.result = Some(value);
                }
                Err(error)
                    if error
                        .downcast_ref::<ApiError>()
                        .is_some_and(|error| !error.outcome_unknown) =>
                {
                    let error = error.downcast_ref::<ApiError>().unwrap();
                    timing_error_code = Some(error.code);
                    receipt.state = "failed".into();
                    receipt.result = Some(
                        json!({"ok":false,"notSent":true,"code":error.code,"message":error.message}),
                    );
                }
                Err(error) => {
                    timing_error_code = error.downcast_ref::<ApiError>().map(|e| e.code);
                    // 服务引擎可能已接受操作；连接中断不能据此宣告失败或自动重发。
                    receipt.state = "unknown".into();
                    // 用户要求删除失败能定位原因；删除回执不能套用发送提示，类型化原生错误也不能被吞掉。
                    receipt.result = Some(if action == "deleteThread" {
                        let message = error.downcast_ref::<ApiError>().map_or_else(
                            || "删除结果尚未确认，请在原生客户端核对，勿重复删除。".to_owned(),
                            |error| {
                                format!(
                                    "删除结果尚未确认：{}。请在原生客户端核对，勿重复删除。",
                                    error.message
                                )
                            },
                        );
                        json!({"ok":false,"outcomeUnknown":true,"message":message})
                    } else if action == "forkThread" {
                        // 分支创建属于有副作用的创建操作：结果未确认时明确提示核对会话列表、不要重复创建，不套用通用“不要重复发送”。
                        let detail = error
                            .downcast_ref::<ApiError>()
                            .map(|error| format!("：{}", error.message))
                            .unwrap_or_default();
                        json!({
                            "ok": false,
                            "outcomeUnknown": true,
                            "message": format!("分支创建结果尚未确认{detail}，请核对会话列表，不要重复创建"),
                        })
                    } else if action == "createSideThread" {
                        // 侧边会话创建同样具备原生落盘副作用：结果未确认时明确提示核对关联会话列表、不要重复创建。
                        let detail = error
                            .downcast_ref::<ApiError>()
                            .map(|error| format!("：{}", error.message))
                            .unwrap_or_default();
                        json!({
                            "ok": false,
                            "outcomeUnknown": true,
                            "message": format!("侧边会话创建结果尚未确认{detail}，请核对关联会话列表，不要重复创建"),
                        })
                    } else if action == "stop" {
                        // 停止可以重复提交，没有重复执行的风险：如实说明没有得到确认并允许再点一次。
                        // 不能沿用“请查看原生会话”——那是让用户替 Harness 去原生客户端核对结果。
                        let detail = error
                            .downcast_ref::<ApiError>()
                            .map(|error| format!("（{}）", error.message))
                            .unwrap_or_default();
                        json!({"message":format!("停止请求没有得到确认{detail}，可以再点一次停止")})
                    } else {
                        json!({"message":"送达状态未知，请查看原生会话，不要重复发送"})
                    });
                }
            }
            let receipt_state_snapshot = receipt.state.clone();
            let receipt_result_snapshot = receipt.result.clone();
            let response = receipt_value(receipt);
            let written = controller.receipt_log.append(&key, auth.receipts.get(&key));
            controller.receipt_log.compact_if_needed(&auth.receipts);
            drop(auth);
            let finalize_ok = written.finished().await.is_ok();
            if let Some(t) = &task_timing {
                t.add_stage_duration("receiptFinalizeMs", finalize_started.elapsed());
                let final_state = if finalize_ok {
                    receipt_state_snapshot.as_str()
                } else {
                    "unknown"
                };
                t.absorb_response(final_state, receipt_result_snapshot.as_ref(), timing_error_code);
                t.checkpoint("receipt_ready", json!({"ok":finalize_ok && final_state == "completed"}));
                let accepted = receipt_result_snapshot
                    .as_ref()
                    .is_some_and(crate::service_transport::is_confirmed_accepted_send_result);
                if final_state == "completed" && accepted {
                    let tid = receipt_result_snapshot
                        .as_ref()
                        .and_then(|v| v["threadId"].as_str().or_else(|| v["conversationId"].as_str()))
                        .unwrap_or("");
                    let turn_id = receipt_result_snapshot
                        .as_ref()
                        .and_then(|v| v["turnId"].as_str());
                    controller
                        .send_timing_tracker
                        .bind_turn_and_accepted(tid, &operation_id, turn_id);
                } else {
                    controller.send_timing_tracker.cancel_request(&operation_id);
                }
                t.emit();
            }
            if !finalize_ok {
                let _ = sender.send(Ok(json!({"requestId":operation_id,"state":"unknown","result":{"message":"回执保存失败，请查看会话确认结果"}})));
            } else {
                let _ = sender.send(Ok(response));
            }
        });
        let value = match tokio::time::timeout(Duration::from_secs(40), receiver).await {
            Ok(Ok(Ok(value))) => value,
            Ok(Ok(Err(error))) => return Err(error),
            _ => {
                if let Some(t) = &timing {
                    t.mark_returned_pending();
                    t.checkpoint("response_pending", json!({}));
                }
                json!({"requestId":request_id,"state":"pending"})
            }
        };
        self.authorization(device, None)
            .check()
            .await
            .map_err(|error| authorization_error(error).after_admission())?;
        Ok(value)
    }
}
