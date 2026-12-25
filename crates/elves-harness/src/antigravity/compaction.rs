//! Antigravity ACP 模型/权限选项同步与手动压缩流程。

use super::*;
use crate::queue_input::publish_queue_changed;

fn apply_finished_compaction_usage(
    c: &mut Conversation,
    turn_id: &str,
    prompt_usage: Option<&Value>,
    standalone: bool,
    owns_turn: bool,
) -> Option<(Value, Value, String, String)> {
    let turn_started = {
        let turn = c.turns.iter().find(|t| t["id"] == turn_id)?;
        turn["turnStartedAtMs"].as_u64().unwrap_or(0)
    };
    let can_apply = owns_turn
        || (c.active_turn_id.is_none()
            && (turn_started == 0 || c.context_updated_at_ms <= turn_started));
    if !can_apply {
        return None;
    }
    let before = c.token_usage.clone();
    // 官方 `agy acp` 裸 `/compact` 执行「生成检查点摘要即停」（不发起压缩后新一轮模型请求），
    // 其 `usage_update.used` 与 `PromptResponse.usage` 均对应摘要调用本身或压缩前旧步骤占用，绝非压缩后剩余上下文；
    // 压缩成功必须立即将 `last` 置空失效（圆环更新为 `—`），仅合并非独立压缩模型的窗口容量，待下次真实请求或转录接替。
    projection::merge_compaction_window(
        &mut c.token_usage,
        prompt_usage.unwrap_or(&Value::Null),
        &c.model,
        standalone,
    );
    crate::compaction_facts::update_context(&mut c.token_usage, None);
    // 仅锚定到压缩开始时刻：既阻断压缩前已落盘旧步骤回填，也不因 WSL/宿主机小幅跨时钟偏差拦截压缩后新轮转录。
    if turn_started > c.context_updated_at_ms {
        c.context_updated_at_ms = turn_started;
    }
    Some((
        before,
        c.token_usage.clone(),
        c.model.clone(),
        c.config.instance_id(),
    ))
}

impl Antigravity {
    pub(super) async fn apply_acp_options(
        runtime: &Arc<ActiveRuntime>,
        c: &mut Conversation,
        payload: &Value,
    ) -> anyhow::Result<()> {
        let _apply_stage = crate::send_timing::stage("agyApplyOptionsMs");
        // 先校验无限制模式与当前存活连接的启动参数是否兼容，避免后续报 409 前先半途篡改模型/思考深度。
        // 侧边会话继承并锁定父会话权限，底层彻底忽略客户端 payload["permissionMode"]，仅沿用 c.permission_mode。
        let requested_mode = if c.is_side() {
            c.permission_mode.as_deref()
        } else {
            payload["permissionMode"]
                .as_str()
                .or(c.permission_mode.as_deref())
        }
        .map(str::trim)
        .filter(|s| {
            matches!(
                *s,
                "default" | "accept-edits" | "auto" | "bypassPermissions"
            )
        });
        if let Some(mode) = requested_mode
            && (mode == "bypassPermissions") != runtime.dangerously_skip_permissions
        {
            return Err(error(409, "权限模式将在当前任务结束并重新连接后生效"));
        }
        if let Some(restore) = c.compaction_model_restore.take() {
            // 若上次手动压缩切模型后尚未切回（例如服务重启或连接中断），下次发送前先按原模型恢复。
            if c.model.is_empty() && !restore.original_model.is_empty() {
                c.model = restore.original_model;
            }
            if c.effort.is_empty() && !restore.original_effort.is_empty() {
                c.effort = restore.original_effort;
            }
        }
        let saved_effort = c.effort.clone();
        let mut restore_effort = true;
        if let Some(model) = payload["model"]
            .as_str()
            .or_else(|| (!c.model.is_empty()).then_some(c.model.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let changing_model = model != c.model;
            let updated = {
                let _stage = crate::send_timing::stage("agySetModelMs");
                runtime
                    .client
                    .session_set_config_option(&runtime.native_session_id, "model", model)
                    .await?
            };
            c.model = model.to_owned();
            // 更换模型后采用该模型实际返回的默认思考深度；无 thought_level 的模型不能继承旧模型等级。
            restore_effort = !changing_model;
            if let Some(options) = updated["configOptions"].as_array() {
                let thought = options
                    .iter()
                    .find(|o| o["id"] == "thought_level" || o["category"] == "thought_level");
                c.effort = thought
                    .and_then(|o| o["currentValue"].as_str())
                    .unwrap_or("")
                    .to_owned();
                restore_effort &= thought.is_some();
            } else if changing_model {
                c.effort.clear();
            }
        }
        if let Some(effort) = payload["reasoningEffort"]
            .as_str()
            .or_else(|| {
                (restore_effort && !saved_effort.is_empty()).then_some(saved_effort.as_str())
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            // 用户选择必须以原生成功回执为准；重连后也重新应用，不能拿本地保存值当作实际状态。
            let _stage = crate::send_timing::stage("agySetEffortMs");
            runtime
                .client
                .session_set_config_option(&runtime.native_session_id, "thought_level", effort)
                .await?;
            c.effort = effort.to_owned();
        }
        if let Some(mode) = requested_mode {
            // 无限制模式由启动参数 `--dangerously-skip-permissions` 控制，不调用 session/set_mode 发送非原生值。
            if (mode == "bypassPermissions") != runtime.dangerously_skip_permissions {
                return Err(error(409, "权限模式将在当前任务结束并重新连接后生效"));
            }
            if mode != "bypassPermissions" {
                let _stage = crate::send_timing::stage("agySetModeMs");
                Self::set_native_mode(runtime, mode).await?;
            }
            c.permission_mode = Some(mode.to_owned());
            c.permission_revision += 1;
        }
        Ok(())
    }

    pub(super) async fn set_native_mode(runtime: &ActiveRuntime, mode: &str) -> anyhow::Result<()> {
        match runtime
            .client
            .session_set_mode(&runtime.native_session_id, mode)
            .await
        {
            Ok(_) => {
                runtime.set_active_acp_mode(mode);
                Ok(())
            }
            // 只对官方未实现的设置入口使用另一个公开入口；参数拒绝、登录或连接失败必须原样返回。
            Err(err)
                if err
                    .downcast_ref::<ApiError>()
                    .is_some_and(|e| e.status_code() == 501) =>
            {
                runtime
                    .client
                    .session_set_config_option(&runtime.native_session_id, "mode", mode)
                    .await?;
                runtime.set_active_acp_mode(mode);
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    /// 存活 ACP 连接收到 agy 1.5.20/1.5.23 `-32002`（会话不存在）时，在严格 `saved -> requests -> runtimes` 锁序下
    /// 仅当该连接仍为当前登记句柄且无活跃执行/待处理审批时摘除并关闭，防止失效 sessionId 持续污染后续操作。
    pub(super) async fn evict_stale_runtime_on_missing_session(
        &self,
        id: &str,
        runtime: &Arc<ActiveRuntime>,
    ) {
        let evicted = {
            let saved = self.saved.lock().await;
            let is_active = saved
                .conversations
                .get(id)
                .is_some_and(|conv| conv.active() || conv.compacting());
            let has_requests = self
                .requests
                .lock()
                .await
                .get(id)
                .is_some_and(|map| !map.is_empty());
            if !is_active && !has_requests {
                let inst_id = saved
                    .conversations
                    .get(id)
                    .map(|conv| conv.config.instance_id())
                    .unwrap_or_default();
                let mut runtimes = self.runtimes.lock().await;
                self.remove_runtime_with_closing_lease(
                    &mut runtimes,
                    id,
                    &inst_id,
                    Some(runtime),
                    "evict_missing_session",
                )
            } else {
                None
            }
        };
        if let Some((old_rt, closing_lease)) = evicted {
            let _ = spawn_close_runtime_with_lease(
                self.acp_pool.clone(),
                old_rt,
                closing_lease,
                CloseRuntimeMode::Immediate,
            )
            .await;
        }
    }

    pub(super) async fn restore_acp_options(
        runtime: &Arc<ActiveRuntime>,
        prev_model: &str,
        prev_effort: &str,
        prev_mode: Option<&str>,
        applied: &Conversation,
    ) {
        if !prev_model.is_empty() && prev_model != applied.model {
            let _ = runtime
                .client
                .session_set_config_option(&runtime.native_session_id, "model", prev_model)
                .await;
        }
        if !prev_effort.is_empty() && (prev_effort != applied.effort || prev_model != applied.model)
        {
            let _ = runtime
                .client
                .session_set_config_option(&runtime.native_session_id, "thought_level", prev_effort)
                .await;
        }
        if let Some(mode) = prev_mode
            && mode != "bypassPermissions"
            && Some(mode) != applied.permission_mode.as_deref()
        {
            let _ = Self::set_native_mode(runtime, mode).await;
        }
    }

    pub(super) async fn save_options(&self, c: &Conversation) -> anyhow::Result<()> {
        let mut saved = self.saved.lock().await;
        let current = saved
            .conversations
            .get_mut(&c.id)
            .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
        current.model = c.model.clone();
        current.effort = c.effort.clone();
        current.permission_mode = c.permission_mode.clone();
        current.permission_revision = c.permission_revision;
        current.compaction_model_restore = c.compaction_model_restore.clone();
        self.persist_locked(&mut saved, None).await
    }

    /// 经官方 ACP `/compact` 执行 Antigravity 手动上下文压缩：
    /// 仅在空闲时按实例「压缩模型」策略临时切换模型，压缩完成后无论成功、取消或失败均自动切回原模型。
    pub(super) async fn start_compaction(
        self: &Arc<Self>,
        thread_id: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let mut c = self.conversation(thread_id).await?;
        if c.compacting() {
            return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
        }
        if c.active() {
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }
        self.sync_local_transcript_before_write(thread_id).await;
        c = self.conversation(thread_id).await?;
        if c.compacting() {
            return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
        }
        if c.active() {
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }
        // 在 ensure_runtime 前记录原会话设置并预应用非侧边载荷中的合法 permissionMode，
        // 避免空闲会话携带跨组 permissionMode 触发手动压缩（含排队压缩出队）时命中旧宿主而误报 409。
        let requested_perm_override = (!c.is_side())
            .then(|| {
                payload["permissionMode"]
                    .as_str()
                    .map(str::trim)
                    .filter(|m| {
                        matches!(
                            *m,
                            "default" | "accept-edits" | "auto" | "bypassPermissions"
                        )
                    })
                    .map(str::to_owned)
            })
            .flatten();
        if let Some(ref mode) = requested_perm_override {
            c.permission_mode = Some(mode.clone());
        }
        let (runtime, _) = self.ensure_runtime(&c, false).await?;
        c = self.conversation(thread_id).await?;
        if c.compacting() {
            return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
        }
        if c.active() {
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }
        let (prev_model, prev_effort, prev_mode) =
            (c.model.clone(), c.effort.clone(), c.permission_mode.clone());
        if let Some(mode) = requested_perm_override
            && c.permission_mode.as_deref() != Some(mode.as_str())
        {
            c.permission_mode = Some(mode);
            c.permission_revision += 1;
        }
        if let Err(err) = Self::apply_acp_options(&runtime, &mut c, payload).await {
            if acp::is_session_not_found(&err) {
                self.evict_stale_runtime_on_missing_session(thread_id, &runtime)
                    .await;
            }
            return Err(err);
        }
        let mut settings_changed = false;
        let mut perm_changed = false;
        let active_after_options = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(thread_id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.compacting() || conv.active() {
                true
            } else {
                perm_changed = conv.permission_mode != c.permission_mode;
                if perm_changed && c.permission_revision <= conv.permission_revision {
                    c.permission_revision = conv.permission_revision + 1;
                }
                settings_changed = conv.model != c.model || conv.effort != c.effort || perm_changed;
                conv.model = c.model.clone();
                conv.effort = c.effort.clone();
                conv.permission_mode = c.permission_mode.clone();
                conv.permission_revision = c.permission_revision;
                conv.compaction_model_restore = c.compaction_model_restore.clone();
                self.persist_locked(&mut saved, None).await?;
                false
            }
        };
        if active_after_options {
            Self::restore_acp_options(
                &runtime,
                &prev_model,
                &prev_effort,
                prev_mode.as_deref(),
                &c,
            )
            .await;
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }
        if settings_changed {
            // 手动压缩前顺带应用了输入区新选的模型、思考深度或权限模式时，同步广播给各客户端刷新输入区状态（含排队压缩出队场景）。
            let mut params = json!({
                "threadId": thread_id,
                "model": c.model,
                "reasoningEffort": c.effort,
            });
            if perm_changed {
                let (native_settings, is_pending, pending_reason) =
                    build_antigravity_native_permission_settings(
                        c.permission_mode.as_deref(),
                        Some(&runtime),
                    );
                params["instanceId"] = json!(c.config.instance_id());
                params["permissionMode"] = json!(c.permission_mode);
                params["permissionRevision"] = json!(c.permission_revision);
                params["appliesTo"] = json!(if is_pending { "nextTurn" } else { "immediate" });
                params["permissionPending"] = json!(is_pending);
                params["pendingReason"] = json!(pending_reason);
                params["nativeSettings"] = native_settings;
            }
            self.publish(json!({
                "method": "thread/settings/updated",
                "params": params,
            }));
        }

        let original_model = c.model.clone();
        let original_effort = c.effort.clone();
        let mut actual_model = original_model.clone();
        let mut switched_restore: Option<CompactionModelRestore> = None;

        // 用户要求仅在手动压缩时按策略临时切换压缩模型；执行中由原生自动压缩处理，不走此逻辑。
        if let Ok(pref) = crate::instance_settings::compaction_model_preference(
            &self.directory,
            &c.config.instance_id(),
        ) && pref.enabled
            && pref.model.is_some()
        {
            let cache_valid = pref.needs_cache_check(&original_model)
                && crate::session_metrics::cache_is_valid(
                    &self.session_metrics(thread_id).await.unwrap_or(Value::Null),
                    &original_model,
                    now_ms(),
                );
            if let Some(target_model) = crate::instance_settings::resolve_manual_compaction_model(
                &pref,
                &original_model,
                cache_valid,
            ) {
                let restore = CompactionModelRestore {
                    original_model: original_model.clone(),
                    original_effort: original_effort.clone(),
                    compaction_model: target_model.clone(),
                };
                {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(thread_id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    if conv.compacting() {
                        return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
                    }
                    if conv.active() {
                        return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
                    }
                    conv.compaction_model_restore = Some(restore.clone());
                    self.persist_locked(&mut saved, None).await?;
                }
                if let Err(failure) = runtime
                    .client
                    .session_set_config_option(&runtime.native_session_id, "model", &target_model)
                    .await
                {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(thread_id) {
                        conv.compaction_model_restore = None;
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                    drop(saved);
                    if acp::is_session_not_found(&failure) {
                        self.evict_stale_runtime_on_missing_session(thread_id, &runtime)
                            .await;
                    }
                    // 压缩准备被原生拒绝时同样返回实例原文，不在错误前后追加说明。
                    return Err(failure);
                }
                actual_model = target_model;
                switched_restore = Some(restore);
            }
        }

        let now = now_ms();
        let turn_id = format!("agy-compact-turn-{}", uuid::Uuid::new_v4());
        let item_id = format!("agy-compact-{}", uuid::Uuid::new_v4());
        let mut item = json!({
            "id": item_id,
            "type": "contextCompaction",
            "backend": "antigravity",
            "status": "inProgress",
            "completed": false,
            "source": "manual",
            "startedAtMs": now,
            "recordedAtMs": now,
            "remoteInlineEvent": true,
            "remoteCompactionLifecycle": true,
        });
        crate::compaction_facts::set_model(
            &mut item,
            Some(&actual_model),
            if switched_restore.is_some() {
                "specified"
            } else {
                "inferred"
            },
        );
        let turn = json!({
            "id": turn_id,
            "status": "inProgress",
            "turnStartedAtMs": now,
            "startedAt": now,
            "items": [item.clone()],
        });
        let compaction_state = json!({
            "state": "running",
            "turnId": turn_id,
            "itemId": item_id,
        });
        let abort_compaction_due_to_active = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(thread_id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.compacting() || conv.active() {
                true
            } else {
                conv.turns.push(turn.clone());
                conv.active_turn_id = Some(turn_id.clone());
                let prev_mtime = conv.local_transcript_mtime_ms;
                let prev_len = conv.local_transcript_len;
                conv.passive_wakeup
                    .mark_dirty_for_new_work(prev_mtime, prev_len);
                // 失效持久化到 DB 的旧轮水位（运行期同源水位已保留在 passive_wakeup 中），
                // 避免服务重启且冷启动预读返回 Unknown 时误将更早轮次的水位当作最新基线造成 Fail-Open。
                conv.local_transcript_mtime_ms = 0;
                conv.local_transcript_len = 0;
                let _ = self.bump_passive_settle_gen(thread_id);
                conv.compaction = compaction_state.clone();
                conv.updated_at = now;
                conv.edit_history_head = format!("agy-head-{}", conv.turns.len());
                self.persist_locked(&mut saved, Some(thread_id)).await?;
                // 在释放 saved 写锁前同步发布快照与 turn/started / item/started，确保与后续流式帧和被动唤醒严格按提交序串行。
                saved.publish_now();
                self.publish(json!({
                    "method": "turn/started",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "turn": turn,
                        "startedAtMs": now,
                    }
                }));
                self.publish(json!({
                    "method": "item/started",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "item": item,
                    }
                }));
                false
            }
        };
        if abort_compaction_due_to_active {
            // 与 finish_compaction 对齐：必须先切回原模型/思考深度并确认成功（或连接已断开重连后会重设）再清除 compaction_model_restore。
            if let Some(restore) = switched_restore {
                let restored_cleanly = restore.original_model.is_empty()
                    || !runtime.client.is_live()
                    || Self::restore_compaction_model_options(&runtime, &restore, None).await;
                if restored_cleanly {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(thread_id)
                        && conv.compaction_model_restore.as_ref() == Some(&restore)
                    {
                        conv.compaction_model_restore = None;
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                }
            }
            return Err(error(409, "Antigravity 当前轮次仍在执行，请等待结束"));
        }

        let service = self.clone();
        let tid = thread_id.to_owned();
        let active_turn_id = turn_id.clone();
        let active_item_id = item_id.clone();
        let rt = runtime.clone();
        tokio::spawn(async move {
            let clock = Instant::now();
            let prompt_res = rt
                .client
                .session_prompt(
                    &rt.native_session_id,
                    vec![json!({ "type": "text", "text": "/compact" })],
                )
                .await;
            let session_missing = prompt_res
                .as_ref()
                .err()
                .is_some_and(acp::is_session_not_found);
            service
                .finish_compaction(
                    &tid,
                    &active_turn_id,
                    &active_item_id,
                    &rt,
                    switched_restore,
                    now_ms(),
                    clock.elapsed().as_millis() as u64,
                    prompt_res,
                )
                .await;
            if session_missing {
                service
                    .evict_stale_runtime_on_missing_session(&tid, &rt)
                    .await;
            }
        });

        Ok(json!({
            "ok": true,
            "threadId": thread_id,
            "backend": "antigravity",
            "compaction": compaction_state,
            "model": original_model,
            "reasoningEffort": original_effort,
        }))
    }

    pub(super) async fn restore_compaction_model_options(
        runtime: &ActiveRuntime,
        restore: &CompactionModelRestore,
        log_failure_thread_id: Option<&str>,
    ) -> bool {
        if restore.original_model.is_empty() || !runtime.client.is_live() {
            return false;
        }
        match runtime
            .client
            .session_set_config_option(&runtime.native_session_id, "model", &restore.original_model)
            .await
        {
            Ok(updated) => {
                let supports_thought = updated["configOptions"].as_array().is_some_and(|opts| {
                    opts.iter()
                        .any(|o| o["id"] == "thought_level" || o["category"] == "thought_level")
                });
                if supports_thought && !restore.original_effort.is_empty() {
                    let _ = runtime
                        .client
                        .session_set_config_option(
                            &runtime.native_session_id,
                            "thought_level",
                            &restore.original_effort,
                        )
                        .await;
                }
                true
            }
            Err(failure) => {
                if let Some(thread_id) = log_failure_thread_id {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.antigravity_compaction_model_restore_failed",
                        json!({"threadId": thread_id, "model": restore.original_model, "error": format!("{failure:#}")}),
                    );
                }
                false
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn finish_compaction(
        &self,
        thread_id: &str,
        turn_id: &str,
        item_id: &str,
        runtime: &Arc<ActiveRuntime>,
        restore: Option<CompactionModelRestore>,
        now: u64,
        duration_ms: u64,
        result: anyhow::Result<Value>,
    ) {
        // 时间和型号绑定本次 /compact。ACP 返回即停表，不把恢复会话模型的时间算入压缩。
        let reported_duration = result.as_ref().ok().and_then(|r| r["durationMs"].as_u64());
        let reported_model = result
            .as_ref()
            .ok()
            .and_then(|r| {
                r["compactionModel"]
                    .as_str()
                    .or_else(|| r["model"].as_str())
            })
            .and_then(crate::compaction_facts::model)
            .map(str::to_owned);
        let (status, error_obj, failed, interrupted, prompt_usage) = match result {
            Ok(value) => {
                let outcome = projection::parse_prompt_ok_outcome(&value);
                (
                    outcome.status,
                    Value::Null,
                    outcome.failed,
                    outcome.interrupted,
                    outcome.usage,
                )
            }
            Err(err) => (
                "failed",
                // 压缩与普通发送共用原生错误投影，保留原文及扩展详情，不退回统一限额模板。
                acp::turn_error(&err),
                true,
                false,
                None,
            ),
        };

        // 压缩成功返回即先提交并广播新上下文占用，避免等待替换模型切回原模型/思考深度期间圆圈长期滞留旧值；
        // 此时仍保持 active_turn_id、compaction 与 compaction_model_restore 直至模型恢复完成，防止新消息抢发到临时模型。
        let mut usage_updated = false;
        if !failed && !interrupted {
            let mut saved = self.saved.lock().await;
            if let Some(c) = saved
                .conversations
                .get_mut(thread_id)
                .filter(|c| c.can_accept_runtime_write())
            {
                let owns_turn = c.active_turn_id.as_deref() == Some(turn_id);
                if let Some((before, usage, model, instance_id)) = apply_finished_compaction_usage(
                    c,
                    turn_id,
                    prompt_usage.as_ref(),
                    restore.is_some(),
                    owns_turn,
                ) {
                    let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
                    saved.publish_now();
                    self.publish_token_usage_if_display_changed(
                        thread_id,
                        &before,
                        &usage,
                        &model,
                        &instance_id,
                    );
                    usage_updated = true;
                }
            }
        }

        let restored_cleanly = match &restore {
            None => true,
            Some(restore) => {
                Self::restore_compaction_model_options(runtime, restore, Some(thread_id)).await
            }
        };

        let standalone_compaction_id = {
            let mut saved = self.saved.lock().await;
            let Some(c) = saved
                .conversations
                .get_mut(thread_id)
                .filter(|c| c.can_accept_runtime_write())
            else {
                return;
            };
            if restored_cleanly {
                c.compaction_model_restore = None;
            }
            let owns_turn = c.active_turn_id.as_deref() == Some(turn_id);
            if owns_turn {
                c.active_turn_id = None;
            }
            c.compaction = json!({ "state": "idle" });
            let before = c.token_usage.clone();
            if !usage_updated && !failed && !interrupted {
                let _ = apply_finished_compaction_usage(
                    c,
                    turn_id,
                    prompt_usage.as_ref(),
                    restore.is_some(),
                    owns_turn,
                );
            }
            let mut item_snapshot = Value::Null;
            let mut turn_snapshot = Value::Null;
            let mut stop_requested = false;
            if let Some(turn) = c.turns.find_mut(|t| t["id"] == turn_id) {
                stop_requested = elves_protocol_types::TurnRef::new(turn).stop_requested();
                elves_protocol_types::TurnMut::new(turn).set_stop_requested(false);
                turn["status"] = json!(status);
                turn["turnCompletedAtMs"] = json!(now);
                turn["completedAt"] = json!(now);
                if !error_obj.is_null() {
                    turn["error"] = error_obj;
                }
                if let Some(items) = turn["items"].as_array_mut()
                    && let Some(item) = items.iter_mut().find(|it| it["id"] == item_id)
                {
                    item["status"] = json!(status);
                    item["completed"] = json!(true);
                    item["completedAtMs"] = json!(now);
                    item["recordedAtMs"] = json!(now);
                    if let Some(ms) =
                        reported_duration.or_else(|| (duration_ms > 0).then_some(duration_ms))
                    {
                        item["durationMs"] = json!(ms);
                        item["compactionDurationSource"] = json!(if reported_duration.is_some() {
                            "native"
                        } else {
                            "observed"
                        });
                    }
                    crate::compaction_facts::set_model(item, reported_model.as_deref(), "native");
                    if !failed
                        && !interrupted
                        && let Some(u) = &prompt_usage
                    {
                        // ACP inputTokens 与缓存读取互斥；缺失不补零，更不能拿本轮或前一轮的用量作前后容量。
                        if let Some(input) = transcript_metrics::input(u) {
                            item["summaryInputTokens"] = json!(input);
                        }
                        if let Some(output) = u["outputTokens"].as_u64() {
                            item["summaryOutputTokens"] = json!(output);
                        }
                    }
                    item_snapshot = item.clone();
                }
                turn_snapshot = turn.clone();
            }
            c.updated_at = now;
            if interrupted || stop_requested {
                // 使用释放 active_turn_id 当下的新鲜时间戳而非切回压缩模型前的旧 now，避免模型恢复耗时提前耗尽冷却窗。
                c.passive_wakeup.recent_stopped_at_ms = Some(now_ms());
            }
            if failed || interrupted {
                c.remote_queue
                    .pause_for_error(turn_id, "压缩未确认完成，后续操作已暂停；请核对后手动重试");
            }
            let is_side = c.is_side();
            let usage = c.token_usage.clone();
            let model = c.model.clone();
            let instance_id = c.config.instance_id();
            let displayed = if turn_snapshot.is_object() {
                c.displayed_turn(&turn_snapshot)
            } else {
                Value::Null
            };
            let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
            // 在释放 saved 写锁前同步发布快照与压缩完成事件，确保紧随其后的被动唤醒 thread/status/changed(active) 绝不抢先到达。
            saved.publish_now();
            self.publish_token_usage_if_display_changed(
                thread_id,
                &before,
                &usage,
                &model,
                &instance_id,
            );
            if item_snapshot.is_object() {
                self.publish(json!({
                    "method": "item/completed",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "item": item_snapshot,
                    }
                }));
            }
            if displayed.is_object() {
                self.publish(json!({
                    "method": "turn/completed",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "turn": displayed,
                        "completedAtMs": now,
                    }
                }));
            }
            (!failed
                && !interrupted
                && !is_side
                && crate::conversation_naming::signals::item_is_completed_compaction(
                    &item_snapshot,
                ))
            .then(|| crate::conversation_naming::compaction_item_id(&item_snapshot, turn_id))
        };
        if let Some(compaction_id) = standalone_compaction_id
            && let Some(controller) = self.controller.get().and_then(Weak::upgrade)
        {
            controller
                .engines
                .conversation_naming()
                .on_standalone_compaction(thread_id, &compaction_id);
        }

        // 手动压缩走独立收尾路径（不经 finish_turn）：若用户在压缩执行期间切换了无限制/普通权限组，
        // 压缩结束归于空闲后立即自动分离旧宿主并广播转正，避免待生效状态滞留。
        self.settle_pending_permission_runtime_if_idle(thread_id)
            .await;
        self.spawn_capture_idle_transcript_tail(thread_id);
        publish_queue_changed(self.queue(thread_id), |event| self.publish(event)).await;
    }
}
