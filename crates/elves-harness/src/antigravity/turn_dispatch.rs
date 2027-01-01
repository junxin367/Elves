//! Antigravity 会话创建、轮次派发/完成、队列投递/后台排空与分叉/元数据变更。

use elves_protocol_types::{ItemMut, ItemRef, PayloadRef, TurnMut, TurnRef};

use super::*;
use crate::queue_input::publish_queue_changed;

impl Antigravity {
    /// 创建新 Antigravity 会话并发送首条消息（或首条目标）。
    pub(crate) async fn create_in(
        self: &Arc<Self>,
        config: EnvConfig,
        payload: &Value,
        cwd: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(
            self.is_accepting(),
            "远程服务正在关闭，Antigravity 操作尚未派发"
        );
        crate::instances::validate_instance_env_config(&config)?;
        // OPT-046（MUST-2）：新建 WSL Antigravity 会话属于主动前台动作，提前刷新发行版活跃时钟（含复用热宿主场景）。
        if !config.is_local() {
            crate::wsl_gateway::record_foreground_activity(&config.distribution);
        }
        // 新建会话可复用同项目共享 ACP 宿主，不能在此硬编码 set_cold_start(true)（会被 send_timing 粘性锁定），
        // 统一由后续 start_runtime / spawn_ready_host_bundle 按实际是否冷启动宿主写入。
        crate::send_timing::set_instance_id(&config.instance_id());
        authorization.check().await?;

        let goal_mode = payload["goalMode"] == true;
        struct StandaloneWorkspaceGuard(Option<PathBuf>);
        impl Drop for StandaloneWorkspaceGuard {
            fn drop(&mut self) {
                if let Some(dir) = self.0.take() {
                    let _ = std::fs::remove_dir(&dir);
                }
            }
        }
        let mut standalone_guard = StandaloneWorkspaceGuard(None);
        let resolved_cwd = if cwd.is_empty() {
            // 与 Claude 无项目会话（claude-workspaces/<uuid>）对齐：
            // 本地与 WSL 均分配会话专属隔离工作目录，WSL 实例经 Self::linux_cwd 映射为 `/mnt/<drive>/...` 绝对路径，
            // 避免 JSON-RPC `session/new` 收到未展开的 `"~"`，并保证工作区 8 个文件接口与 Open in（WSL / CLI 续接）可用。
            let dir = self
                .directory
                .join("antigravity-workspaces")
                .join(uuid::Uuid::new_v4().to_string());
            std::fs::create_dir_all(&dir)?;
            let path_text = dir.to_string_lossy().into_owned();
            standalone_guard.0 = Some(dir);
            path_text
        } else {
            cwd.to_owned()
        };
        let typed_goal_input = if goal_mode {
            Some(extract_antigravity_goal_input(payload)?)
        } else {
            match parse_antigravity_goal_prompt(payload) {
                Some(AgyGoalCommand::UnsupportedControl) => {
                    return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
                }
                Some(AgyGoalCommand::Set(objective)) => Some((objective, String::new())),
                None => None,
            }
        };
        let mut confirmed_goal_support = self.cached_goal_support(&config, &resolved_cwd).await;
        if goal_mode {
            let supported = self
                .native_goal_supported(&config, &resolved_cwd, confirmed_goal_support)
                .await;
            confirmed_goal_support = Some(supported);
            if !supported {
                return Err(error(409, AGY_GOAL_UNAVAILABLE_MSG));
            }
        }
        let linux_cwd = {
            let _stage = crate::send_timing::stage("agyLinuxCwdMs");
            Self::linux_cwd(&config, &resolved_cwd).await?
        };
        let now = now_ms();
        let inst_id = config.instance_id();
        let (effective_payload, temp_conv) = self.prepare_pending_create_conversation(
            &config,
            &resolved_cwd,
            &linux_cwd,
            payload,
            now,
        );

        let mut mount = {
            let _stage = crate::send_timing::stage("agyEnsureRuntimeMs");
            self.start_runtime(&temp_conv, true, None).await?
        };
        let buffered_updates = self
            .await_initial_commands_for_goal(
                &mut mount,
                &config,
                &resolved_cwd,
                goal_mode,
                typed_goal_input.is_some(),
                &mut confirmed_goal_support,
            )
            .await;
        let native_id = mount.runtime.native_session_id.clone();
        let id = format!("antigravity-{native_id}");
        crate::send_timing::set_thread_id(&id);

        let models_view = projection::normalize_models_from_setup(&mount.setup);
        let mut c = temp_conv;
        c.id = id.clone();
        c.native_id = native_id;
        c.model = models_view["defaultModel"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        c.effort = models_view["defaultReasoningEffort"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        if let Some(modes) = models_view["permissionModes"].as_array() {
            c.available_modes = modes
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
        }
        if let Err(err) = Self::apply_acp_options(&mount.runtime, &mut c, &effective_payload).await
        {
            mount
                .abort_and_close(
                    self.acp_pool.clone(),
                    CloseRuntimeMode::SessionCloseThenClose,
                )
                .await;
            return Err(err);
        }
        crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());

        let (dispatch_payload, active_goal) = Self::prepare_create_goal_dispatch(
            payload,
            typed_goal_input,
            goal_mode,
            confirmed_goal_support,
            now,
        );
        if confirmed_goal_support.is_some() {
            c.supports_native_goal = confirmed_goal_support;
        }
        let confirmed_fork_support =
            projection::supports_session_fork(&mount.runtime.initialize_result);
        let confirmed_fork_history_support =
            projection::supports_session_fork_at_turn(&mount.runtime.initialize_result);
        let confirmed_side_support =
            projection::supports_side_threads(&mount.runtime.initialize_result);
        c.supports_native_fork = Some(confirmed_fork_support);
        c.supports_native_fork_history = Some(confirmed_fork_history_support);
        c.supports_native_side = Some(confirmed_side_support);

        {
            let _stage = crate::send_timing::stage("agyPersistCreateMs");
            let mut saved = self.saved.lock().await;
            saved.conversations.insert(id.clone(), c.clone());
            if let Err(err) = self.persist_locked(&mut saved, Some(&id)).await {
                saved.conversations.remove(&id);
                drop(saved);
                mount
                    .abort_and_close(
                        self.acp_pool.clone(),
                        CloseRuntimeMode::SessionCloseThenClose,
                    )
                    .await;
                return Err(err);
            }
        }
        standalone_guard.0 = None;
        // 必须在正式会话写入 saved 后，再以正式会话 ID 注册 runtime 并启动监听泵，
        // 避免 session/update（思考、工具、回复）与 session/request_permission 误投到临时占位 ID 而丢失。
        let runtime = mount
            .install(self, id.clone(), &inst_id, buffered_updates, false)
            .await;

        let thread_view = c.view_with_capabilities(
            false,
            &self.epoch,
            self.configured_context_window(&c.config.instance_id()),
            confirmed_goal_support,
            Some(confirmed_fork_support),
            Some(confirmed_fork_history_support),
            Some(confirmed_side_support),
        );
        self.publish(json!({
            "method": "thread/started",
            "params": { "threadId": id, "thread": thread_view },
        }));

        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller
                .engines
                .conversation_naming()
                .remember_owner(&id, &authorization.device.id);
        }
        let mut no_guard = None;
        let mut lifecycle_slot = Some(lifecycle);
        let mut started = self
            .dispatch_turn_releasing(
                &id,
                &runtime,
                &dispatch_payload,
                active_goal,
                &mut no_guard,
                &mut lifecycle_slot,
            )
            .await?;
        started["conversationId"] = json!(id);
        started["threadId"] = json!(id);
        if let Some(ref mode) = c.permission_mode {
            started["permissionMode"] = json!(mode);
        }
        if goal_mode {
            self.finalize_create_goal_response(&id, &mut started).await;
        }
        Ok(started)
    }

    /// 解析新建 Antigravity 会话的有效权限模式（供 `create_in` 与 `warm_target_in` 共用，确保 `HostKey` 字节级一致）。
    pub(super) fn resolve_create_permission_mode(
        &self,
        inst_id: &str,
        payload: &Value,
    ) -> Option<String> {
        if let Some(mode) = payload["permissionMode"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(mode.to_owned());
        }
        crate::instance_settings::antigravity_default_permission_mode(&self.directory, inst_id)
            .ok()
            .filter(|mode| !mode.is_empty() && mode != "default")
    }

    /// 合并权限模式解析与待创建占位会话构造（供 `create_in` 与 `warm_target_in` 共用）。
    pub(super) fn prepare_pending_create_conversation(
        &self,
        config: &EnvConfig,
        resolved_cwd: &str,
        linux_cwd: &str,
        payload: &Value,
        now: u64,
    ) -> (Value, Conversation) {
        let inst_id = config.instance_id();
        let mut effective_payload = payload.clone();
        if let Some(mode) = self.resolve_create_permission_mode(&inst_id, payload) {
            effective_payload["permissionMode"] = json!(mode);
        }
        let temp_conv = Self::build_pending_create_conversation(
            config,
            resolved_cwd,
            linux_cwd,
            payload,
            &effective_payload,
            now,
        );
        (effective_payload, temp_conv)
    }

    pub(super) fn build_pending_create_conversation(
        config: &EnvConfig,
        resolved_cwd: &str,
        linux_cwd: &str,
        payload: &Value,
        effective_payload: &Value,
        now: u64,
    ) -> Conversation {
        // 用户要求附件路径与引用前缀不进入会话标题；默认标题取纯提问（空正文回退首条引用摘要）。
        let prompt_preview = crate::queue_input::title_prompt(payload)
            .as_str()
            .unwrap_or("")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(36)
            .collect::<String>();
        Conversation {
            backend: antigravity_backend(),
            id: format!("antigravity-pending-{}", uuid::Uuid::new_v4()),
            native_id: String::new(),
            project_id: payload["projectId"].clone(),
            cwd: resolved_cwd.to_owned(),
            linux_cwd: linux_cwd.to_owned(),
            config: config.clone(),
            title: if prompt_preview.is_empty() {
                "Antigravity 会话".into()
            } else {
                prompt_preview
            },
            model: String::new(),
            effort: String::new(),
            permission_mode: effective_payload["permissionMode"]
                .as_str()
                .map(str::to_owned),
            permission_revision: u64::from(effective_payload["permissionMode"].is_string()),
            available_modes: vec![
                "default".into(),
                "accept-edits".into(),
                "auto".into(),
                "plan".into(),
            ],
            created_at: now,
            updated_at: now,
            pinned: false,
            unread: false,
            deleted: false,
            discovered: false,
            history_loaded: true,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: 0,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            context_updated_at_ms: 0,
            edit_history_head: "agy-head-0".into(),
            token_usage: Value::Null,
            goal: Value::Null,
            supports_native_goal: None,
            supports_native_fork: None,
            supports_native_fork_history: None,
            supports_native_side: None,
            forked_from: None,
            side: None,
            remote_queue: AntigravityQueue::default(),
            active_turn_id: None,
            passive_wakeup: PassiveWakeupState::new_without_transcript(),
            compaction: json!({ "state": "idle" }),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            last_turn_outcome: encode_cached_outcome(Value::Null),
            confirmed_input_steps: BTreeMap::new(),
            pending_steering_records: BTreeMap::new(),
            last_stream_checkpoint_at_ms: 0,
            stream_checkpoint_agent_bytes: 0,
            turns: SharedTurns::default(),
        }
    }

    /// 冷启动手打 `/goal` 时短暂等待 `available_commands_update` 并刷新命令目录缓存，同时暂存期间收到的其他帧。
    async fn await_initial_commands_for_goal(
        &self,
        mount: &mut PendingRuntimeMount,
        config: &EnvConfig,
        resolved_cwd: &str,
        goal_mode: bool,
        has_typed_goal: bool,
        confirmed_goal_support: &mut Option<bool>,
    ) -> Vec<Value> {
        // 冷启动直接手打 `/goal <objective>` 创建新会话时，若握手期尚未收到 available_commands_update，
        // 在挂载泵前短暂等待该帧（最多 500ms），避免漏挂首轮只读目标条或额外再起一个探测进程；
        // 期间收到的其他 session/update 帧完整暂存并在挂载泵时按序重放，绝不丢帧。
        let mut buffered_updates: Vec<Value> = Vec::new();
        if mount.initial_commands.is_none()
            && !goal_mode
            && has_typed_goal
            && confirmed_goal_support.is_none()
        {
            mount.initial_commands = discovery_read::wait_for_available_commands(
                &mut mount.channels.updates,
                Duration::from_millis(500),
                Some(&mut buffered_updates),
            )
            .await;
        }
        if let Some((commands, supports_goal)) = mount.initial_commands.take() {
            // OPT-061（MUST-2 / 第 3 轮 MUST-3）：业务工作区挂载收到的初始命令仅更新该 `(inst_id, cwd_key)` 实时观测，
            // 按物理宿主真实诞生代次解析有效命令代次，绝不事后查 `catalog_store` 错贴版本或反写污染全局 `instance_command_catalogs`。
            let inst_id = config.instance_id();
            if let Some(effective_epoch) = self.resolve_effective_command_epoch_for_host(
                &inst_id,
                mount.runtime.host.as_deref(),
                &mount.runtime,
                mount.command_epoch,
            ) {
                let _ = self
                    .record_workspace_command_catalog(
                        config,
                        resolved_cwd,
                        effective_epoch,
                        mount.runtime.agent_version(),
                        commands,
                        supports_goal,
                    )
                    .await;
            }
            *confirmed_goal_support = Some(supports_goal);
        }
        buffered_updates
    }

    fn prepare_create_goal_dispatch(
        payload: &Value,
        typed_goal_input: Option<(String, String)>,
        goal_mode: bool,
        confirmed_goal_support: Option<bool>,
        now: u64,
    ) -> (Value, Option<Value>) {
        let mut dispatch_payload = payload.clone();
        let active_goal = if let Some((objective, goal_prompt)) = typed_goal_input {
            let use_native_goal = if goal_mode {
                true
            } else {
                confirmed_goal_support.unwrap_or(false)
            };
            if goal_mode {
                // 用户确认方案 A（2026-12-01）：原生透传 `/goal <objective>` 给 agy acp，不改写提示词或注入完成标记。
                dispatch_payload["prompt"] = json!(goal_prompt);
            } else if use_native_goal {
                // 手打前导空白的 `  /goal <目标>` 同步去除前导空白，确保发往 agy acp 的文本严格以 `/goal` 开头。
                dispatch_payload = normalize_leading_goal_prompt_payload(&dispatch_payload);
            }
            if use_native_goal {
                Some(build_antigravity_turn_goal(&objective, now))
            } else {
                None
            }
        } else {
            None
        };
        (dispatch_payload, active_goal)
    }

    /// 返回前复核实时轮次状态：仅当会话仍活跃、当前 `active_turn_id` 匹配 `turn_id` 且目标非空时返回实时目标；
    /// 若本轮已极快完成并被 `finish_turn` 清空，不得把已结束的旧目标回填给前端复活目标条。
    pub(super) async fn live_turn_goal(&self, id: &str, turn_id: Option<&str>) -> Value {
        let saved = self.saved.lock().await;
        saved
            .conversations
            .get(id)
            .filter(|conv| {
                conv.active() && conv.active_turn_id.as_deref() == turn_id && !conv.goal.is_null()
            })
            .map(|conv| conv.goal.clone())
            .unwrap_or(Value::Null)
    }

    async fn finalize_create_goal_response(&self, id: &str, started: &mut Value) {
        started["goal"] = self.live_turn_goal(id, started["turnId"].as_str()).await;
        started["goalSubmission"] = json!({
            "action": "create",
            "threadId": id,
            "phase": "complete",
            "firstTurnAccepted": true,
            "goalSet": "succeeded",
        });
    }

    #[cfg(test)]
    pub(super) async fn dispatch_turn(
        self: &Arc<Self>,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let mut no_guard = None;
        let mut no_lifecycle = None;
        self.dispatch_turn_releasing(
            thread_id,
            runtime,
            payload,
            None,
            &mut no_guard,
            &mut no_lifecycle,
        )
        .await
    }

    pub(super) async fn dispatch_turn_releasing(
        self: &Arc<Self>,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
        payload: &Value,
        turn_goal: Option<Value>,
        guard: &mut Option<tokio::sync::OwnedMutexGuard<()>>,
        lifecycle: &mut Option<tokio::sync::RwLockReadGuard<'_, ()>>,
    ) -> anyhow::Result<Value> {
        if self.has_pending_form(thread_id).await {
            return Err(error(
                409,
                "Antigravity 正在等待问题答复，请先回答或取消当前表单",
            ));
        }
        let mut built = {
            let _stage = crate::send_timing::stage("agyBuildBlocksMs");
            projection::build_prompt_for_dispatch_async(
                self.directory.clone(),
                payload,
                runtime.prompt_capabilities(),
            )
            .await?
        };
        let client_msg_id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let turn_id = format!("agy-turn-{}", uuid::Uuid::new_v4());
        crate::send_timing::set_turn_id(&turn_id);

        let raw_blocks = std::mem::take(&mut built.blocks);
        let prep = self
            .prepare_dispatch_receipt_and_blocks(thread_id, runtime, raw_blocks, &client_msg_id)
            .await?;
        self.maybe_spawn_backfill_legacy_input_steps(thread_id, prep.receipt_source.clone());
        // 阶段 0.6-6（P9）：在基线探测完成后、即将交付给 CLI 前统一拍下 dispatched_at，
        // 使 userMessage.sentAtMs、turnStartedAtMs 与回执 sentAtMs 精确对应交给 CLI 的时刻。
        let dispatched_at = now_ms();
        let turn_goal = turn_goal.map(|mut goal| {
            let now_secs = dispatched_at / 1000;
            goal["createdAt"] = json!(now_secs);
            goal["updatedAt"] = json!(now_secs);
            goal["startedAtMs"] = json!(dispatched_at);
            goal["timeUsedSeconds"] = json!(0);
            goal
        });
        let (user_item, mut turn) = Self::build_dispatch_turn_draft(
            payload,
            &built,
            &turn_id,
            &client_msg_id,
            dispatched_at,
        );
        if prep.injected_side_boundary {
            TurnMut::new(&mut turn).set_side_boundary_injected(true);
        }
        let (confirmation, received) = oneshot::channel();
        self.commit_dispatched_turn(
            thread_id,
            &turn_id,
            &turn,
            turn_goal,
            &prep.native_at_start,
            prep.injected_side_boundary,
            dispatched_at,
            confirmation,
        )
        .await?;

        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller
                .tunnel
                .send_timing_tracker()
                .register_current(thread_id, Some(&turn_id));
        }

        let (written, write_observed) = oneshot::channel();
        let item_id = format!("{turn_id}-user");
        let fallback_matcher = input_receipt::input_matcher_for_blocks(
            &prep.dispatched_blocks,
            prep.expected_input.as_ref(),
        );
        self.spawn_acp_prompt_task(
            thread_id,
            &turn_id,
            runtime,
            prep.dispatched_blocks,
            written,
        );

        // 轮次已持久化并交给原生 ACP：此时才释放会话锁与生命周期锁（pre-commit 失败路径保持持锁供调用方原子回滚）。
        guard.take();
        lifecycle.take();

        self.await_dispatch_confirmation(
            thread_id,
            &turn_id,
            &item_id,
            runtime,
            prep.receipt_source,
            prep.baseline_cursor,
            prep.expected_input,
            fallback_matcher,
            prep.transcript_origin,
            prep.claimed_steps,
            write_observed,
            dispatched_at,
            received,
        )
        .await?;
        let mut response = json!({
            "ok": true,
            "threadId": thread_id,
            "turnId": turn_id,
            "confirmed": true,
            "deliveryState": "accepted",
            "item": sanitize_emitted_item(user_item),
            "backend": "antigravity",
        });
        elves_protocol_types::apply_steering_receipt_fields(
            &mut response,
            &client_msg_id,
            Some(&turn_id),
            dispatched_at,
            false,
        );
        Ok(response)
    }

    fn build_dispatch_turn_draft(
        payload: &Value,
        built: &projection::BuiltPrompt,
        turn_id: &str,
        client_msg_id: &str,
        now: u64,
    ) -> (Value, Value) {
        let user_content = projection::build_user_message_content(
            built.acp_text.as_deref(),
            payload,
            &built.inline_files,
        );
        let mut user_item = json!({
            "id": format!("{turn_id}-user"),
            "type": "userMessage",
            "content": user_content,
            "messageMetadata": {
                "turnId": turn_id,
                "messageId": format!("{turn_id}-user"),
                // 执行中的轮次不可编辑；仅在轮次完成且空闲时由 displayed_turn_with_edit 对末条原始用户消息开放 `/rewind` 编辑。
                "editable": false,
            }
        });
        {
            let mut mutator = ItemMut::new(&mut user_item);
            mutator.set_client_id(client_msg_id);
            mutator.set_turn_id(turn_id);
            mutator.set_sent_at_ms(now);
        }
        let payload_ref = PayloadRef::new(payload);
        if payload_ref.is_naming_input() {
            // 取回编辑后按本次真正派发的原文统计，不能沿用入队时的旧文字。
            ItemMut::new(&mut user_item)
                .set_naming_prompt(crate::queue_input::naming_prompt(payload).clone());
        }
        if let Some(title_src) = payload_ref.quote_title_source_value() {
            ItemMut::new(&mut user_item).set_quote_title_source(title_src.clone());
        }
        let external_media_meta = projection::external_media_metadata_from_payload(payload);
        if !external_media_meta.is_empty() {
            // 经 `/rewind` 编辑重发的外部音频/视频/PDF 须延续 `_agyExternalMedia` 元数据（展示层会剥离内部键），
            // 确保换绑新原生会话或二次 `/rewind` 编辑时不会静默丢附件。
            ItemMut::new(&mut user_item).set_agy_external_media(json!(external_media_meta));
        }
        let mut turn = json!({
            "id": turn_id,
            "status": "inProgress",
            "turnStartedAtMs": now,
            "startedAt": now,
            "items": [],
        });
        {
            let mut tm = TurnMut::new(&mut turn);
            tm.set_pending_user_item(user_item.clone());
            tm.set_pending_prompts(1);
            tm.set_generation_timing(json!(crate::generation_metrics::GenerationTiming::new(
                turn_id
            )));
        }
        (user_item, turn)
    }

    async fn prepare_dispatch_receipt_and_blocks(
        &self,
        thread_id: &str,
        runtime: &ActiveRuntime,
        blocks: Vec<Value>,
        client_msg_id: &str,
    ) -> anyhow::Result<DispatchTurnPrep> {
        let (
            transcript_origin,
            expected_input,
            native_at_start,
            dispatched_blocks,
            injected_side_boundary,
            claimed_steps,
        ) = {
            let saved = self.saved.lock().await;
            let c = saved
                .conversations
                .get(thread_id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if c.active() {
                return Err(error(
                    409,
                    "Antigravity 当前轮次仍在执行，请等待结束或使用队列引导",
                ));
            }
            // 用户拍板（2026-12-09，方案 C）：AGY 侧边会话首条非斜杠用户消息前注入一次性
            // `<side_conversation_boundary>` 物理分界标记，仅修改派发给原生 `agy acp` 的 blocks，
            // 前端展示的 `user_item` 与标题保持干净原文；同时用实际派发的 `dispatched_blocks` 核对转录送达回执。
            let inject_side_boundary =
                c.side.as_ref().is_some_and(|side| {
                    sides::should_inject_side_first_prompt_boundary(side, &blocks)
                }) && !sides::has_in_flight_side_boundary(&c.turns);
            let dispatched_blocks = if inject_side_boundary {
                let parent_native_id = c.side.as_ref().and_then(|side| side.parent_native_id());
                let prior_slash = sides::count_prior_side_slash_user_messages(&c.turns);
                sides::prepend_side_boundary_to_blocks_with_prior_slash(
                    &blocks,
                    parent_native_id,
                    prior_slash,
                )
            } else {
                blocks
            };
            let transcript_origin = c.transcript_origin(true, 0);
            let expected = runtime
                .receipt_source
                .as_ref()
                .filter(|_| c.native_id == runtime.native_session_id)
                .and_then(|_| input_receipt::matchable_input(&dispatched_blocks, &c.turns))
                .filter(|expected| {
                    !c.remote_queue
                        .has_conflicting_in_flight_prompt(client_msg_id, &expected.text)
                });
            let claimed = c.claimed_input_steps();
            (
                transcript_origin,
                expected,
                c.native_id.clone(),
                dispatched_blocks,
                inject_side_boundary,
                claimed,
            )
        };
        let receipt_source = runtime
            .receipt_source
            .clone()
            .filter(|_| native_at_start == runtime.native_session_id);
        // OPT-061（复验 R-2）：只要存在本地转录源，无论 `expected_input` 是否为 `None`（如前序外部同文、纯媒体或斜杠命令），
        // 均在派发前拍下精确 `baseline_cursor`，供后台 `backfill` 与同文引导同步回扫严守增量起点、杜绝 60s 容差误绑外部旧消息。
        let baseline_cursor = {
            let _stage = crate::send_timing::stage("agyReceiptBaselineMs");
            match &receipt_source {
                Some(source) => source.clone().baseline(transcript_origin).await,
                None => None,
            }
        };
        crate::send_timing::checkpoint(
            "agy_receipt_probe_ready",
            json!({"ready": receipt_source.is_some() && expected_input.is_some(), "hasBaseline": baseline_cursor.is_some()}),
        );
        Ok(DispatchTurnPrep {
            native_at_start,
            dispatched_blocks,
            injected_side_boundary,
            receipt_source,
            baseline_cursor,
            expected_input,
            transcript_origin,
            claimed_steps,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn commit_dispatched_turn(
        &self,
        thread_id: &str,
        turn_id: &str,
        turn: &Value,
        turn_goal: Option<Value>,
        native_at_start: &str,
        injected_side_boundary: bool,
        now: u64,
        confirmation: oneshot::Sender<Result<&'static str, ApiError>>,
    ) -> anyhow::Result<()> {
        let _stage = crate::send_timing::stage("agyPersistTurnMs");
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut(thread_id)
            .filter(|c| !c.deleted)
            .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
        if !c.can_accept_runtime_write() {
            return Err(error(409, "临时侧边会话已关闭，无法继续发送"));
        }
        if c.active()
            || c.native_id != native_at_start
            || (injected_side_boundary
                && (c.side.as_ref().is_some_and(|s| s.boundary_injected)
                    || sides::has_in_flight_side_boundary(&c.turns)))
        {
            return Err(error(409, "Antigravity 会话状态已改变，本条消息未派发"));
        }
        c.turns.push(turn.clone());
        c.active_turn_id = Some(turn_id.to_owned());
        // 用户要求（OPT-017）：发送新消息启动新轮次时自动清除此前保留的未读标记。
        c.unread = false;
        let prev_mtime = c.local_transcript_mtime_ms;
        let prev_len = c.local_transcript_len;
        c.passive_wakeup
            .mark_dirty_for_new_work(prev_mtime, prev_len);
        // 失效持久化到 DB 的旧轮水位（运行期同源水位已保留在 passive_wakeup 中），
        // 避免服务重启且冷启动预读返回 Unknown 时误将更早轮次的水位当作最新基线造成 Fail-Open。
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        let _ = self.bump_passive_settle_gen(thread_id);
        let cleared_stale_goal = if let Some(goal) = turn_goal.as_ref() {
            c.goal = goal.clone();
            false
        } else if !c.goal.is_null() {
            // 新发普通消息（非 /goal）时清理可能残留的前轮旧目标，防止新轮误挂旧目标条。
            c.goal = Value::Null;
            true
        } else {
            false
        };
        c.updated_at = now;
        c.edit_history_head = format!("agy-head-{}", uuid::Uuid::new_v4());
        self.persist_locked(&mut saved, Some(thread_id)).await?;
        self.prompt_confirmations.lock().await.insert(
            turn_id.to_owned(),
            (confirmation, crate::send_timing::current()),
        );
        let mut emitted_turn = turn.clone();
        crate::public_sanitize::sanitize_public_turn(
            &mut emitted_turn,
            crate::public_sanitize::SanitizeProfile::Strict,
        );
        // 在释放 saved 写锁前同步发布快照与 turn/started，杜绝与前序 settle_passive_active 或后续通知乱序。
        saved.publish_now();
        self.publish(json!({
            "method": "turn/started",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "turn": emitted_turn,
                "startedAtMs": now,
            }
        }));
        if let Some(goal) = turn_goal {
            // 严格在 spawn session/prompt 之前广播 thread/goal/updated，
            // 确保绝对早于 finish_turn 的 thread/goal/cleared，避免极快结束的轮次复活残留目标条。
            self.publish(json!({
                "method": "thread/goal/updated",
                "params": {
                    "threadId": thread_id,
                    "goal": goal,
                }
            }));
        } else if cleared_stale_goal {
            self.publish(json!({
                "method": "thread/goal/cleared",
                "params": { "threadId": thread_id }
            }));
        }
        Ok(())
    }

    /// 异步执行 ACP `session/prompt`，流式更新由 pump 实时投影并推送 SSE；完成后更新终态。
    fn spawn_acp_prompt_task(
        self: &Arc<Self>,
        thread_id: &str,
        turn_id: &str,
        runtime: &Arc<ActiveRuntime>,
        dispatched_blocks: Vec<Value>,
        written: oneshot::Sender<()>,
    ) {
        let service = self.clone();
        let tid = thread_id.to_owned();
        let active_turn_id = turn_id.to_owned();
        let rt = runtime.clone();
        let prompt_timing = crate::send_timing::current();
        // 独立原生任务继承本次计时；收到送达回执后仍保留 RPC 结束事件，不与后续请求串线。
        tokio::spawn(crate::send_timing::optional_scope(
            prompt_timing,
            async move {
                let prompt_res = rt
                    .client
                    .session_prompt_observing_write(
                        &rt.native_session_id,
                        dispatched_blocks,
                        Some(written),
                    )
                    .await;
                let session_missing = prompt_res
                    .as_ref()
                    .err()
                    .is_some_and(acp::is_session_not_found);
                if prompt_res.is_ok() {
                    service
                        .confirm_turn_message(&tid, &active_turn_id, "prompt_complete")
                        .await;
                }
                // 无论成功路径因会话变化提前返回还是 RPC 失败，都须结清确认通道，防止等待方挂死；
                // 明确原生拒绝保留 outcome_unknown=false，连接中断等未知终态保持 outcome_unknown=true。
                if let Some((sender, _)) = service
                    .prompt_confirmations
                    .lock()
                    .await
                    .remove(&active_turn_id)
                {
                    let api = match &prompt_res {
                        Err(failure) => failure
                            .downcast_ref::<ApiError>()
                            .cloned()
                            .unwrap_or_else(|| ApiError::new(503, failure.to_string())),
                        Ok(_) => {
                            let mut err =
                                ApiError::new(503, "Antigravity 消息送达结果待核对，未自动重发");
                            err.outcome_unknown = true;
                            err
                        }
                    };
                    let _ = sender.send(Err(api));
                }
                let should_evict = service
                    .finish_turn_checking_missing_session(
                        &tid,
                        &active_turn_id,
                        prompt_res,
                        session_missing,
                    )
                    .await;
                if should_evict {
                    service
                        .evict_stale_runtime_on_missing_session(&tid, &rt)
                        .await;
                }
            },
        ));
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn await_dispatch_confirmation(
        self: &Arc<Self>,
        thread_id: &str,
        turn_id: &str,
        item_id: &str,
        runtime: &Arc<ActiveRuntime>,
        receipt_source: Option<input_receipt::Source>,
        baseline_cursor: Option<input_receipt::Cursor>,
        expected_input: Option<input_receipt::ExpectedInput>,
        fallback_matcher: input_receipt::InputMatcher,
        transcript_origin: input_receipt::TranscriptOrigin,
        claimed_steps: HashSet<u64>,
        write_observed: oneshot::Receiver<()>,
        dispatched_at: u64,
        mut received: oneshot::Receiver<Result<&'static str, ApiError>>,
    ) -> anyhow::Result<()> {
        // 阶段 0.6-1（R4）+ OPT-061（H-5）：
        // 直接发送与引导共用唯一查找函数；同时将 `write_observed` 桥接为转录监听与软超时双通知：
        // 仅当 JSON-RPC 请求已完整写入存活 ACP 管道且 `received` 未报错/未断连、超过可配置软确认预算（默认 2500ms）时，
        // 按 `acp_pipe_written` 释放 HTTP `send` 回执并在后台继续经 `spawn_backfill_input_step_index` 补齐精确 `step_index`；
        // 管道写入前失败、连接异常断开或收到原生错误时绝不伪造确认，严格按错误或 `outcome_unknown = true` 返回。
        let (verify_written_tx, verify_written_rx) = oneshot::channel::<()>();
        let (soft_written_tx, soft_written_rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            if write_observed.await.is_ok() {
                let _ = verify_written_tx.send(());
                let _ = soft_written_tx.send(());
            }
        });
        let direct_target = expected_input.map(|expected| input_receipt::InputLookupTarget {
            item_id: item_id.to_owned(),
            matcher: input_receipt::InputMatcher::Exact(expected),
            dispatched_at,
        });
        let soft_baseline_cursor = baseline_cursor.clone();
        let verify = input_receipt::observe_input_if_runtime_alive(
            input_receipt::ObserveInputRequest {
                source: receipt_source.clone(),
                cursor: baseline_cursor,
                target: direct_target,
                claimed_steps,
                origin: transcript_origin,
                initial_skip: None,
                written: Some(verify_written_rx),
            },
            &self.runtimes,
            thread_id,
            runtime,
        );
        let soft_timeout_ms = self
            .dispatch_soft_confirm_timeout_ms
            .load(Ordering::Relaxed);
        let soft_confirm_ready = async move {
            if soft_timeout_ms == 0 || soft_written_rx.await.is_err() {
                std::future::pending::<()>().await;
            }
            tokio::time::sleep(Duration::from_millis(soft_timeout_ms)).await;
        };
        let mut verify = Box::pin(verify);
        let mut verify_active = true;
        let mut soft_confirm = Box::pin(soft_confirm_ready);
        let mut soft_active = true;
        let mut confirmed_by_transcript = false;
        enum WaitOutcome {
            Received(Result<&'static str, ApiError>),
            Closed,
        }
        let outcome = {
            let _stage = crate::send_timing::stage("agyWaitConfirmationMs");
            loop {
                tokio::select! {
                    biased;
                    result = &mut received => break match result {
                        Ok(inner) => WaitOutcome::Received(inner),
                        Err(_) => WaitOutcome::Closed,
                    },
                    matched = &mut verify, if verify_active => {
                        verify_active = false;
                        if let Some(hit) = matched {
                            confirmed_by_transcript = true;
                            self.confirm_matching_turn_message_with_step(
                                thread_id,
                                turn_id,
                                Some(&runtime.native_session_id),
                                "transcript_receipt",
                                Some(hit.step_index),
                            )
                            .await;
                            break match received.await {
                                Ok(inner) => WaitOutcome::Received(inner),
                                Err(_) => WaitOutcome::Closed,
                            };
                        }
                    },
                    _ = &mut soft_confirm, if soft_active => {
                        soft_active = false;
                        match received.try_recv() {
                            Ok(result) => break WaitOutcome::Received(result),
                            Err(oneshot::error::TryRecvError::Closed) => break WaitOutcome::Closed,
                            Err(oneshot::error::TryRecvError::Empty) => {}
                        }
                        let runtime_still_bound_and_live = runtime.client.is_healthy_for_pool()
                            && self
                                .runtimes
                                .lock()
                                .await
                                .get(thread_id)
                                .is_some_and(|current| Arc::ptr_eq(current, runtime));
                        if runtime_still_bound_and_live {
                            // OPT-061（MUST-3 / 复验 R-2 / #3 / R-7）：在释放 `acp_pipe_written` 软超时确认前先登记未绑定步号状态
                            // 及派发前基线游标，确保紧随其后派发的同文引导能零缝隙隔离历史 60s 内外部同文消息并跨 >60s 安全跳过。
                            self.mark_soft_confirmed_unbound(
                                turn_id,
                                item_id,
                                dispatched_at,
                                soft_baseline_cursor.clone(),
                            );
                            self.confirm_matching_turn_message_with_step(
                                thread_id,
                                turn_id,
                                Some(&runtime.native_session_id),
                                "acp_pipe_written",
                                None,
                            )
                            .await;
                            match received.try_recv() {
                                Ok(result) => break WaitOutcome::Received(result),
                                Err(oneshot::error::TryRecvError::Closed) => break WaitOutcome::Closed,
                                Err(oneshot::error::TryRecvError::Empty) => {}
                            }
                        }
                    },
                }
            }
        };
        match outcome {
            WaitOutcome::Received(Ok(confirm_by)) => {
                if confirmed_by_transcript || confirm_by != "acp_pipe_written" {
                    let turn_still_active = self
                        .saved
                        .read_snapshot()
                        .conversations
                        .get(thread_id)
                        .is_some_and(|c| c.active_turn_id.as_deref() == Some(turn_id));
                    if turn_still_active {
                        self.clear_soft_confirmed_unbound_item(Some(turn_id), item_id);
                    } else {
                        self.clear_soft_confirmed_unbound_turn(turn_id);
                    }
                }
                // 阶段 0.6-1：若由模型输出、RPC 完成或存活管道软超时先确认而尚未拿到 step_index，后台静默补记。
                if !confirmed_by_transcript && receipt_source.is_some() {
                    self.spawn_backfill_input_step_index(
                        thread_id.to_owned(),
                        runtime.native_session_id.clone(),
                        receipt_source,
                        soft_baseline_cursor,
                        input_receipt::InputLookupTarget {
                            item_id: item_id.to_owned(),
                            matcher: fallback_matcher,
                            dispatched_at,
                        },
                        transcript_origin,
                    );
                }
                crate::send_timing::set_confirm_by(confirm_by);
                crate::send_timing::checkpoint(
                    "agy_delivery_confirmed",
                    json!({"confirmBy":confirm_by}),
                );
                Ok(())
            }
            WaitOutcome::Received(Err(err)) => {
                self.clear_soft_confirmed_unbound_turn(turn_id);
                crate::send_timing::set_confirm_by("error");
                Err(err.into())
            }
            WaitOutcome::Closed => {
                self.clear_soft_confirmed_unbound_turn(turn_id);
                crate::send_timing::set_confirm_by("channel_closed");
                let mut failure = ApiError::new(503, "Antigravity 消息送达结果待核对，未自动重发");
                failure.outcome_unknown = true;
                Err(failure.into())
            }
        }
    }

    pub(super) async fn confirm_active_turn_message(
        &self,
        thread_id: &str,
        confirm_by: &'static str,
    ) {
        // 流式通知只读取当前轮次标识，走只读快照避免与写锁竞争或复制整段会话历史。
        let turn_id = self
            .saved
            .read_snapshot()
            .conversations
            .get(thread_id)
            .and_then(|c| c.active_turn_id.clone());
        if let Some(turn_id) = turn_id {
            self.confirm_turn_message(thread_id, &turn_id, confirm_by)
                .await;
        }
    }

    pub(super) async fn confirm_turn_message(
        &self,
        thread_id: &str,
        turn_id: &str,
        confirm_by: &'static str,
    ) {
        self.confirm_matching_turn_message_with_step(thread_id, turn_id, None, confirm_by, None)
            .await;
    }

    pub(super) async fn confirm_matching_turn_message(
        &self,
        thread_id: &str,
        turn_id: &str,
        native: Option<&str>,
        confirm_by: &'static str,
    ) {
        self.confirm_matching_turn_message_with_step(thread_id, turn_id, native, confirm_by, None)
            .await;
    }

    pub(super) async fn confirm_matching_turn_message_with_step(
        &self,
        thread_id: &str,
        turn_id: &str,
        native: Option<&str>,
        confirm_by: &'static str,
        matched_step: Option<u64>,
    ) {
        let timing = self
            .prompt_confirmations
            .lock()
            .await
            .get(turn_id)
            .and_then(|(_, timing)| timing.clone());
        let (item, side_auto_title, queue_snapshot) = {
            let lock_started = Instant::now();
            let mut saved = self.saved.lock().await;
            if let Some(timing) = &timing {
                timing.add_stage_duration("agyConfirmationLockWaitMs", lock_started.elapsed());
            }
            let Some(c) = saved
                .conversations
                .get_mut(thread_id)
                .filter(|c| c.can_accept_runtime_write())
            else {
                return;
            };
            if native
                .is_some_and(|id| c.native_id != id || c.active_turn_id.as_deref() != Some(turn_id))
            {
                return;
            }
            let Some(turn_idx) = c.turns.iter().position(|t| t["id"] == turn_id) else {
                return;
            };
            let Some((item, injected_side_boundary)) = ({
                let turn = &mut c.turns[turn_idx];
                if native.is_some()
                    && (TurnRef::new(turn).pending_prompts() != 1
                        || TurnRef::new(turn)
                            .prompt_error()
                            .is_some_and(Value::is_object))
                {
                    return;
                }
                let Some(mut item) = TurnMut::new(turn).clear_pending_user_item() else {
                    return;
                };
                if let Some(usage) = item
                    .as_object_mut()
                    .and_then(|item| item.remove("turnUsage"))
                    && usage["turnId"] == turn["id"]
                    && TurnRef::new(turn).pending_prompts() == 1
                    && !TurnRef::new(turn).items().any(|i| i.is_type("userMessage"))
                {
                    TurnMut::new(turn).set_acp_usage(usage);
                }
                let injected_side_boundary = TurnMut::new(turn)
                    .clear_side_boundary_injected()
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if let Some(timing) = &timing {
                    timing.checkpoint("agy_confirmation_evidence", json!({"confirmBy":confirm_by}));
                }
                if !turn["items"].is_array() {
                    turn["items"] = json!([]);
                }
                if let Some(items) = turn["items"].as_array_mut() {
                    items.insert(0, item.clone());
                }
                Some((item, injected_side_boundary))
            }) else {
                return;
            };
            if let Some(step) = matched_step
                && let Some(item_id) = item["id"].as_str()
            {
                c.confirmed_input_steps.insert(item_id.to_owned(), step);
            }
            if injected_side_boundary && let Some(side) = c.side.as_mut() {
                side.boundary_injected = true;
            }
            if let Some(client_id) = item["clientId"].as_str() {
                c.remote_queue.confirm_sent(client_id);
            }
            let mut side_auto_title: Option<String> = None;
            if let Some(side) = c.side.as_mut()
                && !side.initial_title_applied
                && c.title == sides::SIDE_DEFAULT_TITLE
                && let Some(text) = ItemRef::new(&item)
                    .quote_title_source()
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .or_else(|| sides::extract_user_item_text(&item))
            {
                let fallback = crate::conversation_naming::side_title_from_message(&text);
                if !fallback.is_empty() {
                    c.title = fallback.clone();
                    side.initial_title_applied = true;
                    side.default_title_fallback = Some(fallback.clone());
                    side_auto_title = Some(fallback);
                }
            }
            let queue_snapshot = c.remote_queue.snapshot(thread_id, &self.epoch);
            let persist_started = Instant::now();
            let persisted = self
                .persist_locked(&mut saved, Some(thread_id))
                .await
                .is_ok();
            saved.publish_now();
            if let Some(timing) = &timing {
                timing.add_stage_duration("agyConfirmationPersistMs", persist_started.elapsed());
                timing.checkpoint("agy_confirmation_saved", json!({"ok":persisted}));
            }
            (item, side_auto_title, queue_snapshot)
        };
        if let Some(title) = side_auto_title {
            self.publish(json!({
                "method": "thread/name/updated",
                "params": { "threadId": thread_id, "name": title, "title": title }
            }));
        }
        // 阶段 0.6-3：先同步发送正文 item/updated 与队列移除 thread/queue/changed，再唤醒 HTTP 回执返回。
        self.publish(json!({"method":"item/updated",
            "params":{"threadId":thread_id,"turnId":turn_id,"item":sanitize_emitted_item(item.clone())}}));
        self.publish(crate::queue_input::queue_changed_event(queue_snapshot));
        if let Some(prompt) = ItemRef::new(&item).naming_prompt()
            && let Some(controller) = self.controller.get().and_then(Weak::upgrade)
        {
            controller.engines.conversation_naming().accepted_existing(thread_id,
                &json!({"threadId":thread_id,"clientUserMessageId":item["clientId"],"prompt":prompt}),
                &json!({"ok":true,"threadId":thread_id,"clientUserMessageId":item["clientId"],
                    "confirmed":true,"deliveryState":"accepted"}));
        }
        if let Some((sender, _)) = self.prompt_confirmations.lock().await.remove(turn_id) {
            let _ = sender.send(Ok(confirm_by));
        }
    }

    pub(super) async fn finish_turn(
        &self,
        thread_id: &str,
        turn_id: &str,
        result: anyhow::Result<Value>,
    ) {
        let _ = self
            .finish_turn_checking_missing_session(thread_id, turn_id, result, false)
            .await;
    }

    /// 结束一笔在途 prompt 并在最后一个 `_pendingPrompts` 归零时收尾轮次；
    /// 返回本次收尾后是否曾命中 ACP `-32002`（会话不存在），供调用方在轮次完全空闲后摘除失效运行时。
    pub(super) async fn finish_turn_checking_missing_session(
        &self,
        thread_id: &str,
        turn_id: &str,
        result: anyhow::Result<Value>,
        session_missing_hint: bool,
    ) -> bool {
        if self.deletions.confirmed_thread(thread_id) {
            self.clear_turn_steering_signals(turn_id);
            return false;
        }
        let Some((result, turn_missing_session, injected_side_boundary)) = self
            .record_prompt_completion_and_decrement(
                thread_id,
                turn_id,
                result,
                session_missing_hint,
            )
            .await
        else {
            return false;
        };
        self.stop_turn_steering_promoters(turn_id);
        let ended = result.is_err()
            || result.as_ref().is_ok_and(|value| {
                matches!(value["stopReason"].as_str(), Some("cancelled" | "canceled"))
            });
        // 阶段 0.6-1 / 0.6-2（R5、P5、P6）：轮次结束、停止、失败或 CLI 退出时，
        // 在清除待生效标记与拆轮之前，先按 2.1 核对原生记录两次并落地（已生效归位，未生效退回排队区）。
        let is_abnormal_end = ended
            || self
                .saved
                .read_snapshot()
                .conversations
                .get(thread_id)
                .and_then(|c| c.turns.iter().find(|t| t["id"] == turn_id))
                .is_some_and(|turn| {
                    TurnRef::new(turn).stop_requested()
                        || !turn["error"].is_null()
                        || turn_ended_with_acp_error_key(turn, 0).is_some()
                });
        self.reconcile_pending_steerings_at_turn_end(thread_id, turn_id, is_abnormal_end)
            .await;
        let now = now_ms();
        self.cleanup_requests_for_finished_turn(thread_id, turn_id, ended)
            .await;
        let (final_turn, token_usage_event) = match self
            .finalize_settled_turn_in_saved(thread_id, turn_id, result, injected_side_boundary, now)
            .await
        {
            FinalizeTurnLockedOutcome::Rejected => {
                self.clear_live_background_tasks_and_notify(thread_id).await;
                return false;
            }
            FinalizeTurnLockedOutcome::TurnMissing => {
                self.clear_live_background_tasks_and_notify(thread_id).await;
                return turn_missing_session;
            }
            FinalizeTurnLockedOutcome::Settled {
                final_turn,
                token_usage_event,
            } => (final_turn, token_usage_event),
        };
        self.clear_live_background_tasks_and_notify(thread_id).await;
        // 用户定稿（方案 A）：本轮完全结束后，若用户在本轮内切换了无限制/普通权限组，
        // 立即自动分离已空闲的旧权限组 ACP 宿主并广播 `thread/settings/updated` 转正，避免待生效提示滞留。
        self.settle_pending_permission_runtime_if_idle(thread_id)
            .await;
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.engines.conversation_naming().on_turn_settled(
                thread_id,
                crate::conversation_naming::SettledTurn::from_turn(&final_turn, Some(turn_id)),
            );
        }
        if let Some((usage, model, inst_id)) = token_usage_event {
            let effective = projection::apply_configured_context_window(
                &usage,
                &model,
                self.configured_context_window(&inst_id),
            );
            self.publish(json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread_id, "tokenUsage": effective }
            }));
        }
        let needs_post_turn_subagent_bind =
            subagents::turns_have_unbound_subagent_cards(std::slice::from_ref(&final_turn), None);
        if needs_post_turn_subagent_bind {
            self.spawn_live_subagent_bind(thread_id);
        }
        self.refresh_waits_after_yield(thread_id);
        self.spawn_capture_idle_transcript_tail(thread_id);
        publish_queue_changed(self.queue(thread_id), |event| self.publish(event)).await;
        turn_missing_session
    }

    /// 登记单笔在途 prompt 的完成结果并递减 `_pendingPrompts`；仍有在途 prompt 时发出让位信号并返回 `None`。
    async fn record_prompt_completion_and_decrement(
        &self,
        thread_id: &str,
        turn_id: &str,
        result: anyhow::Result<Value>,
        session_missing_hint: bool,
    ) -> Option<(Result<Value, Value>, bool, bool)> {
        // 引导复用原轮次；前一个 prompt 提前返回时仍等待所有在途 prompt，避免把继续执行显示为空闲。
        let clean_end_turn = matches!(
            &result,
            Ok(value) if value["stopReason"].as_str().unwrap_or("end_turn") == "end_turn"
        );
        let mut saved = self.saved.lock().await;
        let Some(turn) = saved
            .conversations
            .get_mut(thread_id)
            .filter(|c| c.can_accept_runtime_write())
            .and_then(|c| c.turns.find_mut(|t| t["id"] == turn_id))
        else {
            drop(saved);
            self.clear_turn_steering_signals(turn_id);
            return None;
        };
        if session_missing_hint {
            TurnMut::new(turn).set_session_missing(true);
        }
        match result {
            Ok(value) => {
                let mut tm = TurnMut::new(turn);
                if value["usage"].is_object() {
                    tm.set_prompt_usage(value["usage"].clone());
                    tm.increment_agy_prompt_usage_responses();
                }
                if matches!(value["stopReason"].as_str(), Some("cancelled" | "canceled")) {
                    tm.set_prompt_stop(value["stopReason"].clone());
                }
            }
            // 原生最终错误连同来源一起保存，重进会话仍显示原文；不把 CLI 内部重试日志投影为失败。
            Err(err) => {
                let mut tm = TurnMut::new(turn);
                if acp::is_session_not_found(&err) {
                    tm.set_session_missing(true);
                }
                tm.set_prompt_error(acp::turn_error(&err));
            }
        }
        let remaining = TurnRef::new(turn)
            .pending_prompts_opt()
            .unwrap_or(1)
            .saturating_sub(1);
        TurnMut::new(turn).set_pending_prompts(remaining);
        if remaining > 0 {
            // 官方 `agy acp` 受理运行中引导后（FinishSteer），会立即让前序在途 session/prompt 以 end_turn 返回；
            // 仅当本次是干净 end_turn、本轮未请求手动停止且无报错时，才向在途引导发出让位信号。
            let notify_superseded = clean_end_turn
                && !TurnRef::new(turn).stop_requested()
                && !TurnRef::new(turn)
                    .prompt_error()
                    .is_some_and(Value::is_object);
            let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
            drop(saved);
            if notify_superseded {
                self.notify_turn_prompt_superseded(turn_id);
            }
            return None;
        }
        let (turn_missing_session, injected_side_boundary, pending_user) = {
            let mut tm = TurnMut::new(turn);
            let turn_missing_session = tm.take_session_missing().is_some_and(|v| v == true);
            let injected_side_boundary = tm
                .clear_side_boundary_injected()
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            tm.clear_side_boundary_steering_id();
            let pending_user = tm.clear_pending_user_item();
            (turn_missing_session, injected_side_boundary, pending_user)
        };
        // 回执观察期结束后才返回原生拒绝，也要让同一条消息的只读查询结案。已经有接受证据或仅断线均不能据此判拒绝。
        if let Some(pending) = pending_user
            && TurnRef::new(turn)
                .prompt_error()
                .is_some_and(|err| err["source"] == "antigravity")
            && pending["clientId"].is_string()
        {
            TurnMut::new(turn).set_rejected_input_id(pending["clientId"].clone());
        }
        let turn_ref = TurnRef::new(turn);
        let outcome = if let Some(prompt_err) = turn_ref.prompt_error().filter(|v| v.is_object()) {
            Err(prompt_err.clone())
        } else {
            Ok(json!({
                "stopReason": turn_ref.prompt_stop().unwrap_or("end_turn"),
                "usage": turn_ref.prompt_usage().unwrap_or(&Value::Null),
            }))
        };
        Some((outcome, turn_missing_session, injected_side_boundary))
    }

    async fn cleanup_requests_for_finished_turn(
        &self,
        thread_id: &str,
        turn_id: &str,
        ended: bool,
    ) {
        if ended {
            let pending = self
                .requests
                .lock()
                .await
                .get(thread_id)
                .cloned()
                .unwrap_or_default();
            for (id, request) in pending.into_iter().filter(|(_, request)| {
                request.is_form() && request.turn_id.as_deref() == Some(turn_id)
            }) {
                let _ = self.cancel_pending_request(thread_id, &id, &request).await;
            }
        }
        // 用户要求问答不会随轮次结束消失：表单仅在原生答复写入、明确取消或所属连接失效后移除。
        let removed_requests = {
            let mut all = self.requests.lock().await;
            if let Some(requests) = all.get_mut(thread_id) {
                let before = requests.len();
                // 旧轮次迟到的结束结果不能清除下一轮的审批或问答。
                requests.retain(|_, request| {
                    request.is_form() || request.turn_id.as_deref() != Some(turn_id)
                });
                let removed = before != requests.len();
                if requests.is_empty() {
                    all.remove(thread_id);
                }
                removed
            } else {
                false
            }
        };
        if removed_requests {
            self.requests_changed(thread_id).await;
        }
    }

    async fn finalize_settled_turn_in_saved(
        &self,
        thread_id: &str,
        turn_id: &str,
        result: Result<Value, Value>,
        injected_side_boundary: bool,
        now: u64,
    ) -> FinalizeTurnLockedOutcome {
        let mut saved = self.saved.lock().await;
        let Some(c) = saved
            .conversations
            .get_mut(thread_id)
            .filter(|c| c.can_accept_runtime_write())
        else {
            return FinalizeTurnLockedOutcome::Rejected;
        };
        let Some(turn) = c.turns.find_mut(|t| t["id"] == turn_id) else {
            if c.active_turn_id.as_deref() == Some(turn_id) {
                c.active_turn_id = None;
            }
            if !c.goal.is_null() {
                c.goal = Value::Null;
                saved.publish_now();
                self.publish(json!({
                    "method": "thread/goal/cleared",
                    "params": { "threadId": thread_id }
                }));
            }
            return FinalizeTurnLockedOutcome::TurnMissing;
        };
        let (status, error_obj, interrupted, failed, prompt_usage) = match result {
            Ok(value) => {
                // 停止通知写入成功也不等于轮次已取消；与停止同时自然结束时保留原生完成结果。
                let outcome = projection::parse_prompt_ok_outcome(&value);
                (
                    outcome.status,
                    Value::Null,
                    outcome.interrupted,
                    outcome.failed,
                    outcome.usage,
                )
            }
            Err(error_obj) => ("failed", error_obj, false, true, None),
        };
        turn["status"] = json!(status);
        turn["turnCompletedAtMs"] = json!(now);
        turn["completedAt"] = json!(now);
        if !error_obj.is_null() {
            turn["error"] = error_obj;
        }
        projection::finalize_turn_items(turn, failed, interrupted, now);

        let mut usage_ev = None;
        if let Some(mut u) = prompt_usage
            && projection::normalize_usage_update(&u).is_some()
        {
            // UI-002：只给已确认单次 prompt 的最终回执授予本轮覆盖，旧存量数字和
            // 多 prompt 共用轮次均不能靠取最大值冒充全轮；后者等待原生逐调用账本。
            let single = TurnRef::new(turn).agy_prompt_usage_responses() == Some(1)
                && single_prompt_input(turn);
            // OPT-033：停止或断连时可能只有窗口或空用量，不能抹掉最后已结算的明细。
            let live = TurnRef::new(turn)
                .acp_usage()
                .filter(|u| u["source"] == "turn-usage");
            if live.is_none()
                || (single
                    && transcript_metrics::turn_usage_snapshot(&u).is_some()
                    && (!interrupted
                        || transcript_metrics::total(&u)
                            >= live.and_then(transcript_metrics::total)))
            {
                u["lastObservedAtMs"] = json!(now);
                u["source"] = json!("prompt");
                u["turnId"] = turn["id"].clone();
                u["promptScope"] = json!(if single { "single" } else { "unknown" });
                if !c.model.is_empty() {
                    u["model"] = json!(c.model);
                }
                TurnMut::new(turn).set_acp_usage(u.clone());
            }
            // PromptResponse.usage 是整轮所有模型调用的累计总和，不能覆盖单次请求上下文占用 c.token_usage.last；
            // 仅当原生明确提供上下文占用（used）或窗口容量（size）时才更新上下文视图并广播。
            if let Some(normalized) = projection::normalize_context_usage_from_prompt(&u) {
                if u["used"].is_u64() {
                    c.context_updated_at_ms = now;
                }
                let merged = projection::merge_token_usage(&c.token_usage, &normalized, &c.model);
                c.token_usage = merged.clone();
                usage_ev = Some((merged, c.model.clone(), c.config.instance_id()));
            }
        }

        if c.active_turn_id.as_deref() == Some(turn_id) {
            c.active_turn_id = None;
        }
        if injected_side_boundary
            && !failed
            && let Some(side) = c.side.as_mut()
        {
            side.boundary_injected = true;
        }
        // 受管轮次由用户手动停止结束时同步写入停止冷却时间戳，阻止紧随其后的迟到审批被误放行。
        if interrupted || TurnRef::new(turn).stop_requested() {
            c.passive_wakeup.recent_stopped_at_ms = Some(now);
        }
        // 不在 finish_turn 提前清零 rewound_transcript_len：ACP PromptResponse 可能先于 JSONL 落盘，
        // 仅在 sync_local_transcript_from_root 确认文件长度严格增长超过回退水位后才解除保护。
        c.updated_at = now;
        c.unread = true;
        // 官方 `agy acp` 经 agent_message_chunk 下发错误后常以 end_turn 收尾；若本轮末项本身即为实时错误，
        // 同样视为执行出错并按错误项专属键暂停队列，绝不把报错当正常回复继续派发后续排队消息。
        let acp_error_key = turn_ended_with_acp_error_key(turn, 0);
        if failed || interrupted || !turn["error"].is_null() {
            c.remote_queue.pause_for_error(
                turn_id,
                "上一轮执行出错或未正常完成，队列已暂停；请核对后手动重试",
            );
        } else if let Some(error_key) = acp_error_key.as_deref() {
            c.remote_queue.pause_for_error(
                error_key,
                "上一轮执行出错或未正常完成，队列已暂停；请核对后手动重试",
            );
        }
        // 用户确认方案 A（2026-12-01 / 2026-12-09）：Antigravity ACP 不上报目标状态，原生 `/goal` 仅覆盖当前这一轮；
        // 本轮结束时若正文包含 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->`，剥离哨兵并附加实测耗时 `goalCompleted` 事件项，
        // 同时清除单轮运行态目标并通知前端移除只读目标条。
        let goal_objective = c.goal["objective"].as_str().map(str::to_owned);
        let goal_proj = turn_sync::project_turn_goal_completion(
            turn,
            goal_objective.as_deref(),
            Some(now),
            "observed",
        );
        if !failed && !interrupted && turn["error"].is_null() && acp_error_key.is_none() {
            let started = turn["turnStartedAtMs"].as_u64();
            let _ = projection::mark_settled_wave_terminal_reply(turn, started, Some(now));
        }
        let goal_cleared = !c.goal.is_null();
        if goal_cleared {
            c.goal = Value::Null;
        }
        // 方案 B（2026-12-22）+ 阶段 0.6-7（P11）：若本轮曾吸收已确认落盘（非 `pendingSteering`）的运行中引导消息，
        // 在轮次结算时按原生 `USER_INPUT` 边界拆分为独立轮次，并为拆出的每一轮都发送 `turn/completed` 通知，
        // 避免前端因原轮从未收到结束通知而持续显示停止按钮（UI-039）。
        let split_parts = Conversation::split_settled_turn_at_steered_users(turn);
        let did_split = split_parts.is_some();
        let settled_parts: Vec<Value> = if let Some(parts) = split_parts {
            let split_pos = c.turns.iter().position(|t| t["id"] == turn_id);
            if let Some(pos) = split_pos {
                let arcs = c.turns.as_arcs();
                let mut rebuilt: Vec<Value> = Vec::with_capacity(arcs.len() + parts.len() - 1);
                rebuilt.extend(arcs[..pos].iter().map(|t| (**t).clone()));
                rebuilt.extend(parts.iter().cloned());
                rebuilt.extend(arcs[pos + 1..].iter().map(|t| (**t).clone()));
                c.turns = rebuilt.into();
            }
            c.last_turn_outcome =
                encode_cached_outcome(crate::service_history::latest_turn_outcome(&c.turns, false));
            parts
        } else {
            vec![turn.clone()]
        };
        let has_waiting = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|m| !m.is_empty());
        let allow_edit = !has_waiting && !c.is_side();
        let displayed_parts: Vec<Value> = settled_parts
            .iter()
            .map(|part| c.displayed_turn_with_edit(part, allow_edit))
            .collect();
        let final_displayed = displayed_parts
            .last()
            .cloned()
            .unwrap_or_else(|| c.displayed_turn_with_edit(&settled_parts[0], allow_edit));
        let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
        // 在释放 saved 写锁前同步发布快照与 turn/completed，确保紧随其后的被动唤醒 thread/status/changed(active) 绝不抢先到达。
        saved.publish_now();
        // 对流式阶段曾推送但因纯哨兵被移除的 agentMessage 补发空文本更新，确保前端 live-ingest 立即隐藏幽灵气泡。
        for removed in goal_proj.removed_items {
            self.publish(json!({
                "method": "item/updated",
                "params": {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "item": sanitize_emitted_item(removed),
                }
            }));
        }
        if goal_cleared {
            self.publish(json!({
                "method": "thread/goal/cleared",
                "params": { "threadId": thread_id }
            }));
        }
        for (idx, part_displayed) in displayed_parts.iter().enumerate() {
            let part_turn_id = part_displayed["id"].as_str().unwrap_or(turn_id);
            let completed_at_ms = if idx + 1 == displayed_parts.len() {
                now
            } else {
                part_displayed["turnCompletedAtMs"]
                    .as_u64()
                    .or_else(|| part_displayed["completedAt"].as_u64())
                    .unwrap_or(now)
            };
            // 阶段 0.6（真机 46ms 闪失根修）：拆轮首条 turn/completed 附带完整 splitTurns，
            // 让前端在同一次状态更新里原子落位所有拆出轮次（0 帧过程/回答闪失），同时保留逐轮 turn/completed 通知。
            let mut params = json!({
                "threadId": thread_id,
                "turnId": part_turn_id,
                "turn": part_displayed,
                "completedAtMs": completed_at_ms,
            });
            if did_split && idx == 0 {
                params["splitTurns"] = json!(displayed_parts);
            }
            self.publish(json!({
                "method": "turn/completed",
                "params": params,
            }));
        }
        if did_split {
            // 仅在真正拆分引导轮次时触发单会话静默重同步，让订阅面板及时展示拆分后的独立轮次与编辑按钮。
            self.publish(json!({
                "method": "remote/resync",
                "params": {
                    "threadId": thread_id,
                    "reason": "antigravity_steered_turn_split",
                }
            }));
        }
        FinalizeTurnLockedOutcome::Settled {
            final_turn: final_displayed,
            token_usage_event: usage_ev,
        }
    }

    pub(super) async fn deliver_queued(
        self: &Arc<Self>,
        id: &str,
        msg: queue::QueuedMessage,
        allow_steering: bool,
        guard: tokio::sync::OwnedMutexGuard<()>,
        lifecycle: tokio::sync::RwLockReadGuard<'_, ()>,
    ) -> anyhow::Result<Value> {
        let mut flags = DeliverOutcomeFlags::default();
        // 严格遵守全局锁序 `lifecycle_gate -> thread_lock`：调用方已先取 lifecycle 再取 guard，
        // 在真正提交轮次或移交 steering 前始终保持两者持锁，确保 pre-commit 409 回滚原子且与关停/并发命令互斥。
        let mut guard_slot = Some(guard);
        let mut lifecycle_slot = Some(lifecycle);
        let result = self
            .deliver_queued_inner(
                id,
                &msg,
                allow_steering,
                &mut flags,
                &mut guard_slot,
                &mut lifecycle_slot,
            )
            .await;
        // OPT-003：若 msg.direct 命中明确的活跃受限态，必须在释放 guard_slot / lifecycle_slot 之前
        // 原子校验会话可写且仍活跃，将隐藏保护项晋升为可见排队项并落盘，彻底杜绝无锁竞态与误晋升已关闭侧边。
        let (direct_promoted, direct_visible_unknown) = if let Err(failure) = &result {
            self.reconcile_failed_queued_delivery(id, &msg, failure, &flags)
                .await
        } else {
            (None, false)
        };
        guard_slot.take();
        lifecycle_slot.take();
        if let Some((promoted_msg, reason)) = direct_promoted {
            return self
                .build_queued_steering_fallback_response(id, &promoted_msg, true, &reason)
                .await;
        }
        if (!msg.direct || direct_visible_unknown)
            && self
                .saved
                .read_snapshot()
                .conversations
                .get(id)
                .is_some_and(|c| c.can_accept_runtime_write())
        {
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        }
        result
    }

    async fn deliver_queued_inner(
        self: &Arc<Self>,
        id: &str,
        msg: &queue::QueuedMessage,
        allow_steering: bool,
        flags: &mut DeliverOutcomeFlags,
        guard_slot: &mut Option<tokio::sync::OwnedMutexGuard<()>>,
        lifecycle_slot: &mut Option<tokio::sync::RwLockReadGuard<'_, ()>>,
    ) -> anyhow::Result<Value> {
        anyhow::ensure!(
            self.is_accepting(),
            "远程服务正在关闭，Antigravity 操作尚未派发"
        );
        let mut c = self.conversation(id).await?;
        // 入口表单守卫置于 inner 内，确保 msg.direct 在活跃态命中表单时走原子晋升入队、空闲态走未送达清理，绝不遗留僵尸 direct 项。
        if self.has_pending_form(id).await {
            flags.waiting_for_form = true;
            flags.direct_restricted_fallback = msg.direct && c.active();
            return Err(error(
                409,
                "Antigravity 正在等待问题答复，请先回答或取消当前表单",
            ));
        }
        if let Some(reason) = c.side.as_ref().and_then(|s| s.readonly_reason()) {
            return Err(error(409, reason));
        }
        if msg.compact {
            return self.deliver_queued_compaction(id, msg, &c, flags).await;
        }
        // 无论空闲派发还是运行中 steerQueued 引导，均在派发前拦截非法 /goal 控制子命令，
        // 并禁止临时侧边借 editQueued / 队列绕过目标模式禁用边界；同时对合法 `/goal <目标>` 提前去除前导空白。
        let effective_queued_payload = match parse_antigravity_goal_prompt(&msg.payload) {
            Some(AgyGoalCommand::UnsupportedControl) => {
                return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
            }
            Some(AgyGoalCommand::Set(_)) if c.side_ephemeral() == Some(true) => {
                return Err(error(409, "临时侧边会话不支持目标模式"));
            }
            Some(AgyGoalCommand::Set(_)) => normalize_leading_goal_prompt_payload(&msg.payload),
            None => msg.payload.clone(),
        };
        if let Some(timing) = crate::send_timing::current() {
            timing.set_input(&effective_queued_payload, &msg.id);
        }
        // 被动唤醒态下并无受管 session/prompt 在途，提前拒绝立即引导并保留队列为 queued，不得误触发 delivery_failed 暂停整条队列。
        if allow_steering && c.active_turn_id.is_none() && c.passive_wakeup.is_active() {
            flags.deferred_for_active = true;
            flags.direct_restricted_fallback = msg.direct;
            return Err(error(
                409,
                "Antigravity 当前处于原生异步续跑中，暂不支持立即引导；消息已保留，请等待当前步骤结束或先点击停止",
            ));
        }
        let mut steering_prep = self
            .prepare_queued_steering_context(
                id,
                msg,
                &effective_queued_payload,
                allow_steering,
                &mut c,
                flags,
            )
            .await?;
        let active = self
            .commit_queued_sending_transition(
                id,
                msg,
                allow_steering,
                steering_prep.as_ref(),
                flags,
            )
            .await?;
        if !msg.direct {
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        }
        if let Some(active_commit) = active {
            let prep_ctx = steering_prep
                .take()
                .expect("active steering path always prepares runtime");
            crate::send_timing::set_turn_id(&active_commit.turn_id);
            // 用户要求（2026-12-07）ACP 内采用双层状态模型 + 秒级接单（不强杀慢步骤）：
            // 收到本条原生转录落盘证据或前序 prompt 正常让位信号即返回送达，原 RPC 继续处理执行终态。
            // 释放会话锁与生命周期锁，等待接收或最终回执期间审批、停止及服务退出仍可使用。
            guard_slot.take();
            lifecycle_slot.take();
            flags.steering_dispatched = true;
            return self
                .dispatch_active_steering_from_queue(
                    id,
                    msg,
                    &effective_queued_payload,
                    prep_ctx,
                    active_commit,
                )
                .await;
        }
        let mut response = self
            .deliver_queued_idle_turn(id, msg, flags, guard_slot, lifecycle_slot)
            .await?;
        {
            let mut saved = self.saved.lock().await;
            if let Some(c) = saved
                .conversations
                .get_mut(id)
                .filter(|c| c.can_accept_runtime_write())
            {
                c.remote_queue.confirm_sent(&msg.id);
                if let Err(err) = self.persist_locked(&mut saved, None).await {
                    let mut failure =
                        ApiError::new(503, format!("消息已投递，但回执保存失败：{err}"));
                    failure.outcome_unknown = true;
                    return Err(failure.into());
                }
            }
        }
        response["messageId"] = json!(msg.id);
        response["clientUserMessageId"] = json!(msg.id);
        response["confirmed"] = json!(true);
        response["deliveryState"] = json!("accepted");
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller
                .engines
                .conversation_naming()
                .accepted_existing(id, &msg.payload, &response);
        }
        Ok(response)
    }

    async fn deliver_queued_compaction(
        self: &Arc<Self>,
        id: &str,
        msg: &queue::QueuedMessage,
        c: &Conversation,
        flags: &mut DeliverOutcomeFlags,
    ) -> anyhow::Result<Value> {
        if c.active() || c.compacting() {
            flags.deferred_for_active = true;
            return Err(error(409, "手动压缩需等待当前任务结束，不能引导执行"));
        }
        {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.active() || conv.compacting() {
                flags.deferred_for_active = true;
                return Err(error(409, "手动压缩需等待当前任务结束，不能引导执行"));
            }
            conv.remote_queue.mark_sending(&msg.id)?;
            self.persist_locked(&mut saved, None).await?;
        }
        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        let mut response = match self.start_compaction(id, &msg.payload).await {
            Ok(resp) => resp,
            Err(err) => {
                if err
                    .downcast_ref::<ApiError>()
                    .is_some_and(|e| e.status_code() == 409 && !e.outcome_unknown)
                {
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        conv.remote_queue.requeue_sending(&msg.id);
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                    flags.deferred_for_active = true;
                }
                return Err(err);
            }
        };
        {
            let mut saved = self.saved.lock().await;
            if let Some(conv) = saved.conversations.get_mut(id) {
                conv.remote_queue.confirm_sent(&msg.id);
                self.persist_locked(&mut saved, None).await?;
            }
        }
        response["messageId"] = json!(msg.id);
        response["confirmed"] = json!(true);
        response["deliveryState"] = json!("accepted");
        Ok(response)
    }

    async fn prepare_queued_steering_context(
        self: &Arc<Self>,
        id: &str,
        msg: &queue::QueuedMessage,
        effective_queued_payload: &Value,
        allow_steering: bool,
        c: &mut Conversation,
        flags: &mut DeliverOutcomeFlags,
    ) -> anyhow::Result<Option<PreparedSteeringContext>> {
        // 仅在确认走运行中引导路径（`allow_steering && c.active()`）时才提前 `ensure_runtime` 并构块；
        // 空闲出队（`drain_queues`）与 `!allow_steering` 直接进入下方空闲路径，避免重复读取/压缩 30 MiB 媒体与提前建连。
        if !(allow_steering && c.active()) {
            self.guard_compacting_and_pending_interactions(id, msg, c, flags)
                .await?;
            return Ok(None);
        }
        let (runtime, _) = self.ensure_runtime(c, false).await?;
        crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());
        let built = {
            let _stage = crate::send_timing::stage("agyBuildBlocksMs");
            projection::build_prompt_for_dispatch_async(
                self.directory.clone(),
                effective_queued_payload,
                runtime.prompt_capabilities(),
            )
            .await?
        };
        // 异步准备后重读当前轮次，不能按点击时的旧状态取消任务或错误引导。
        *c = self.conversation(id).await?;
        self.guard_compacting_and_pending_interactions(id, msg, c, flags)
            .await?;
        if c.active_turn_id.is_none() && c.passive_wakeup.is_active() {
            flags.deferred_for_active = true;
            flags.direct_restricted_fallback = msg.direct;
            return Err(error(
                409,
                "Antigravity 当前处于原生异步续跑中，暂不支持立即引导；消息已保留，请等待当前步骤结束或先点击停止",
            ));
        }
        // 若首轮为斜杠命令（未注入物理边界）且运行中发起非斜杠引导，同步在首条非斜杠引导前注入
        // `<side_conversation_boundary>`，同时排除已有在途分界注入（首轮普通消息或在途引导占位）防重复注入。
        let inject_side_boundary = c.active_turn_id.is_some()
            && runtime.supports_steering
            && c.side.as_ref().is_some_and(|side| {
                sides::should_inject_side_first_prompt_boundary(side, &built.blocks)
            })
            && !sides::has_in_flight_side_boundary(&c.turns);
        let steering_blocks = if inject_side_boundary {
            let parent_native_id = c.side.as_ref().and_then(|side| side.parent_native_id());
            let prior_slash = sides::count_prior_side_slash_user_messages(&c.turns);
            sides::prepend_side_boundary_to_blocks_with_prior_slash(
                &built.blocks,
                parent_native_id,
                prior_slash,
            )
        } else {
            built.blocks.clone()
        };
        let receipt_prep = if c.active_turn_id.is_some() && runtime.supports_steering {
            let _stage = crate::send_timing::stage("agyReceiptBaselineMs");
            let prep = self
                .steering_receipt(c, &runtime, &steering_blocks, &msg.id)
                .await;
            self.maybe_spawn_backfill_legacy_input_steps(id, prep.source.clone());
            Some(prep)
        } else {
            None
        };
        crate::send_timing::checkpoint(
            "agy_receipt_probe_ready",
            json!({"ready": receipt_prep.as_ref().is_some_and(|p| p.source.is_some() && p.exact_expected.is_some())}),
        );
        Ok(Some(PreparedSteeringContext {
            runtime,
            built,
            inject_side_boundary,
            steering_blocks,
            receipt_prep,
        }))
    }

    async fn guard_compacting_and_pending_interactions(
        &self,
        id: &str,
        msg: &queue::QueuedMessage,
        c: &Conversation,
        flags: &mut DeliverOutcomeFlags,
    ) -> anyhow::Result<()> {
        if c.compacting() {
            flags.deferred_for_active = true;
            flags.direct_restricted_fallback = msg.direct;
            return Err(error(
                409,
                if msg.direct {
                    "压缩期间暂不支持引导，消息已加入排队"
                } else {
                    "压缩期间不能引导消息"
                },
            ));
        }
        if self.has_pending_form(id).await {
            flags.waiting_for_form = true;
            flags.direct_restricted_fallback = msg.direct && c.active();
            return Err(error(
                409,
                "Antigravity 正在等待问题答复，请先回答或取消当前表单",
            ));
        }
        // 用户拍板（OPT-003，2026-12-08）：执行中直发引导（msg.direct）遇普通工具审批或问答等待时统一静默降级入队。
        if msg.direct
            && self
                .requests
                .lock()
                .await
                .get(id)
                .is_some_and(|map| !map.is_empty())
        {
            flags.waiting_for_form = true;
            flags.direct_restricted_fallback = c.active();
            return Err(error(409, "当前有待处理审批或问答，消息已加入排队"));
        }
        Ok(())
    }

    /// 持 `saved` 写锁二次复核表单/审批/压缩/被动唤醒并提交 `mark_sending` 与在途引导占位。
    async fn commit_queued_sending_transition(
        &self,
        id: &str,
        msg: &queue::QueuedMessage,
        allow_steering: bool,
        steering_prep: Option<&PreparedSteeringContext>,
        flags: &mut DeliverOutcomeFlags,
    ) -> anyhow::Result<Option<ActiveSteeringCommit>> {
        let _stage = crate::send_timing::stage("agyPersistTurnMs");
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut(id)
            .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
        if let Some(reason) = c.side.as_ref().and_then(|s| s.readonly_reason()) {
            return Err(error(409, reason));
        }
        // OPT-003 消除 steering_receipt 异步探测窗口（最长 350ms）内的 TOCTOU：
        // 严格按全局锁序 `saved -> requests / runtimes`（两把子锁分步释放、不嵌套）在 mark_sending 前复核实时表单与审批状态。
        let (has_form_req, has_any_request) = {
            let requests = self.requests.lock().await;
            let form_req = requests
                .get(id)
                .is_some_and(|map| map.values().any(PendingRequest::is_form));
            let any_req = requests.get(id).is_some_and(|map| !map.is_empty());
            (form_req, any_req)
        };
        let live_elicitation = if has_form_req {
            true
        } else if let Some(prep) = steering_prep {
            prep.runtime.client.is_live() && prep.runtime.has_pending_elicitation()
        } else {
            self.runtimes
                .lock()
                .await
                .get(id)
                .is_some_and(|rt| rt.client.is_live() && rt.has_pending_elicitation())
        };
        let has_live_form = has_form_req || live_elicitation;
        if has_live_form {
            flags.waiting_for_form = true;
            flags.direct_restricted_fallback = msg.direct && c.active();
            return Err(error(
                409,
                "Antigravity 正在等待问题答复，请先回答或取消当前表单",
            ));
        }
        if msg.direct && c.active() && has_any_request {
            flags.waiting_for_form = true;
            flags.direct_restricted_fallback = true;
            return Err(error(409, "当前有待处理审批或问答，消息已加入排队"));
        }
        let active_turn_idx = if c.active() {
            if c.compacting() {
                flags.deferred_for_active = true;
                flags.direct_restricted_fallback = msg.direct;
                return Err(error(
                    409,
                    if msg.direct {
                        "压缩期间暂不支持引导，消息已加入排队"
                    } else {
                        "压缩期间不能引导消息"
                    },
                ));
            }
            // 先核对被动唤醒态（并发窗口内 `runtime_events` 可能在无 `steering_prep` 时激活被动唤醒），
            // 避免将原生异步续跑误报为“当前 Antigravity 不支持运行中引导”。
            if c.active_turn_id.is_none() && c.passive_wakeup.is_active() {
                flags.deferred_for_active = true;
                flags.direct_restricted_fallback = msg.direct;
                return Err(error(
                    409,
                    "Antigravity 当前处于原生异步续跑中，暂不支持立即引导；消息已保留，请等待当前步骤结束或先点击停止",
                ));
            }
            let can_steer =
                allow_steering && steering_prep.is_some_and(|prep| prep.runtime.supports_steering);
            if !can_steer {
                flags.deferred_for_active = true;
                flags.direct_restricted_fallback = msg.direct;
                return Err(error(
                    409,
                    "当前 Antigravity 不支持运行中引导，消息已保留，请等待本轮结束",
                ));
            }
            let Some(idx) = c
                .turns
                .iter()
                .position(|t| Some(t["id"].as_str().unwrap_or("")) == c.active_turn_id.as_deref())
            else {
                flags.deferred_for_active = true;
                flags.direct_restricted_fallback = msg.direct;
                return Err(error(409, "当前轮次状态待核对，消息已保留"));
            };
            Some(idx)
        } else {
            None
        };
        // 先通过 mark_sending 校验后再修改 turn 字段，避免 mark_sending 失败留下半成品内存态。
        c.remote_queue.mark_sending(&msg.id)?;
        let steering_inject_side_boundary =
            steering_prep.is_some_and(|prep| prep.inject_side_boundary);
        let steering_boundary_valid = steering_inject_side_boundary
            && active_turn_idx.is_some()
            && c.side.as_ref().is_some_and(|s| !s.boundary_injected)
            && !sides::has_in_flight_side_boundary(&c.turns);
        let mut prev_pending_prompts = None;
        let active_meta = active_turn_idx.map(|idx| {
            let turn = &mut c.turns[idx];
            let prev = TurnRef::new(turn).pending_prompts_opt().unwrap_or(1);
            prev_pending_prompts = Some((idx, prev));
            let mut tm = TurnMut::new(turn);
            tm.set_pending_prompts(prev + 1);
            if steering_boundary_valid {
                // 在持有 saved 写锁的临界区内原子登记在途分界引导 ID，
                // 防止首条引导尚未收到回执前并发进来的第二条引导重复注入 `<side_conversation_boundary>`。
                tm.set_side_boundary_steering_id(msg.id.as_str());
            }
            // ACP 引导与原请求共用输出通道且缺少逐请求身份；不能把交错输出合成可靠生成时长。
            crate::generation_metrics::update_turn(turn, |timing| timing.disconnect());
            turn["id"].as_str().unwrap_or_default().to_owned()
        });
        if let Err(err) = self.persist_locked(&mut saved, Some(id)).await {
            // persist_locked 失败时会保留内存 turns；此处必须回滚未实际派发的 _pendingPrompts 增量与在途分界占位，
            // 防止原在途 prompt 结束后 remaining 永不归零或卡死后续分界注入。
            if let Some((idx, prev)) = prev_pending_prompts
                && let Some(conv) = saved.conversations.get_mut(id)
                && let Some(turn) = conv.turns.get_mut(idx)
            {
                TurnMut::new(turn).set_pending_prompts(prev);
                if steering_boundary_valid
                    && TurnRef::new(turn).side_boundary_steering_id() == Some(msg.id.as_str())
                {
                    TurnMut::new(turn).clear_side_boundary_steering_id();
                }
                saved.publish_now();
            }
            return Err(err);
        }
        // 落盘成功后仍在 saved 写锁内拍下前序 prompt 让位基准，避免失败泄漏孤儿信号条目且不漏收通知。
        Ok(active_meta.map(|turn_id| {
            let (superseded_rx, superseded_before) = self.subscribe_turn_superseded(&turn_id);
            ActiveSteeringCommit {
                turn_id,
                superseded_rx,
                superseded_before,
                steering_boundary_valid,
            }
        }))
    }

    async fn dispatch_active_steering_from_queue(
        self: &Arc<Self>,
        id: &str,
        msg: &queue::QueuedMessage,
        effective_queued_payload: &Value,
        prep_ctx: PreparedSteeringContext,
        active_commit: ActiveSteeringCommit,
    ) -> anyhow::Result<Value> {
        let blocks = prep_ctx.built.blocks;
        let runtime_source = prep_ctx.runtime.receipt_source.clone();
        let (dispatched_steering_blocks, prep) =
            if prep_ctx.inject_side_boundary && !active_commit.steering_boundary_valid {
                // OPT-061（复验 #4）：基线探测窗口内若已有其他轮次先一步完成边界注入，则退回不带前缀的普通引导，
                // 但完整保留原 `receipt_prep` 中已算好的游标、已认领步号、首条软超时跳过凭据与派发基线，绝不归零丢失。
                let preserved = prep_ctx.receipt_prep;
                (
                    blocks.clone(),
                    steering::SteeringReceiptPrep {
                        source: preserved
                            .as_ref()
                            .and_then(|p| p.source.clone())
                            .or(runtime_source),
                        cursor: preserved.as_ref().and_then(|p| p.cursor.clone()),
                        exact_expected: None,
                        promotion_matcher: input_receipt::input_matcher_for_blocks(&blocks, None),
                        origin: preserved
                            .as_ref()
                            .map_or(input_receipt::TranscriptOrigin::Existing, |p| p.origin),
                        initial_skip: preserved.as_ref().and_then(|p| p.initial_skip.clone()),
                        initial_user_item_id: preserved
                            .as_ref()
                            .and_then(|p| p.initial_user_item_id.clone()),
                        initial_dispatched_at_ms: preserved
                            .as_ref()
                            .and_then(|p| p.initial_dispatched_at_ms),
                        initial_baseline_cursor: preserved
                            .as_ref()
                            .and_then(|p| p.initial_baseline_cursor.clone()),
                        skip_initial_even_nonempty: preserved
                            .as_ref()
                            .is_some_and(|p| p.skip_initial_even_nonempty),
                        claimed_steps: preserved.map(|p| p.claimed_steps).unwrap_or_default(),
                    },
                )
            } else {
                let prep = prep_ctx
                    .receipt_prep
                    .unwrap_or_else(|| steering::SteeringReceiptPrep {
                        source: runtime_source,
                        cursor: None,
                        exact_expected: None,
                        promotion_matcher: input_receipt::input_matcher_for_blocks(
                            &prep_ctx.steering_blocks,
                            None,
                        ),
                        origin: input_receipt::TranscriptOrigin::Existing,
                        initial_skip: None,
                        initial_user_item_id: None,
                        initial_dispatched_at_ms: None,
                        initial_baseline_cursor: None,
                        skip_initial_even_nonempty: false,
                        claimed_steps: HashSet::new(),
                    });
                (prep_ctx.steering_blocks, prep)
            };
        let mut steering_msg = msg.clone();
        steering_msg.payload = effective_queued_payload.clone();
        let mut steered_resp = self
            .deliver_steering(steering::DeliverSteeringRequest {
                id: id.to_owned(),
                runtime: prep_ctx.runtime,
                message: steering_msg,
                turn_id: active_commit.turn_id,
                blocks: dispatched_steering_blocks,
                acp_text: prep_ctx.built.acp_text,
                inline_files: prep_ctx.built.inline_files,
                receipt_prep: prep,
                superseded_rx: active_commit.superseded_rx,
                superseded_before: active_commit.superseded_before,
                injected_side_boundary: active_commit.steering_boundary_valid,
            })
            .await?;
        steered_resp["steered"] = json!(true);
        Ok(steered_resp)
    }

    /// 会话进入活跃态时将正在派发的队列消息退回排队、落盘、置延迟标志并返回 409。
    async fn defer_message_while_active(
        &self,
        id: &str,
        msg: &queue::QueuedMessage,
        flags: &mut DeliverOutcomeFlags,
    ) -> anyhow::Error {
        let mut saved = self.saved.lock().await;
        if let Some(conv) = saved.conversations.get_mut(id) {
            conv.remote_queue.requeue_sending(&msg.id);
            let _ = self.persist_locked(&mut saved, None).await;
        }
        flags.deferred_for_active = true;
        flags.direct_restricted_fallback = msg.direct;
        error(
            409,
            "Antigravity 当前正在执行，消息已保留在队列中等待当前步骤结束",
        )
    }

    /// 空闲会话的队列出队派发路径：同步转录、应用模型/权限选项、派发新轮并在 pre-commit 409 时原子回滚。
    async fn deliver_queued_idle_turn(
        self: &Arc<Self>,
        id: &str,
        msg: &queue::QueuedMessage,
        flags: &mut DeliverOutcomeFlags,
        guard_slot: &mut Option<tokio::sync::OwnedMutexGuard<()>>,
        lifecycle_slot: &mut Option<tokio::sync::RwLockReadGuard<'_, ()>>,
    ) -> anyhow::Result<Value> {
        // 转录基线准备期间原任务可能刚结束；派发前同步可能存在的外部 CLI 新增轮次，
        // 再按最新空闲状态重新应用这条消息的模型和权限，避免中间轮次被后续托管轮次越过。
        self.sync_local_transcript_before_write(id).await;
        let mut current = self.conversation(id).await?;
        if let Some(reason) = current.side.as_ref().and_then(|s| s.readonly_reason()) {
            return Err(error(409, reason));
        }
        if current.active() {
            return Err(self.defer_message_while_active(id, msg, flags).await);
        }
        let queued_goal = match parse_antigravity_goal_prompt(&msg.payload) {
            Some(AgyGoalCommand::UnsupportedControl) => {
                return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
            }
            Some(AgyGoalCommand::Set(_)) if current.side_ephemeral() == Some(true) => {
                return Err(error(409, "临时侧边会话不支持目标模式"));
            }
            Some(AgyGoalCommand::Set(objective))
                if self
                    .native_goal_supported(
                        &current.config,
                        &current.cwd,
                        current.supports_native_goal,
                    )
                    .await =>
            {
                Some(build_antigravity_turn_goal(&objective, now_ms()))
            }
            _ => None,
        };
        let (prev_model, prev_effort, prev_mode, prev_perm_rev, prev_compaction_restore) = (
            current.model.clone(),
            current.effort.clone(),
            current.permission_mode.clone(),
            current.permission_revision,
            current.compaction_model_restore.clone(),
        );
        // 已有会话的权限模式统一仅允许通过独立的 setPermissions 命令变更：
        // 发送与排队消费端忽略并剥离历史或旧端载荷中夹带的 permissionMode，防止覆盖用户已切换的无限制/常规权限。
        let mut options_payload = msg.payload.clone();
        if let Some(obj) = options_payload.as_object_mut() {
            obj.remove("permissionMode");
        }
        let (runtime, _) = self.ensure_runtime(&current, false).await?;
        if self.conversation(id).await?.active() {
            return Err(self.defer_message_while_active(id, msg, flags).await);
        }
        if let Err(err) = Self::apply_acp_options(&runtime, &mut current, &options_payload).await {
            if acp::is_session_not_found(&err) {
                self.evict_stale_runtime_on_missing_session(id, &runtime)
                    .await;
            }
            if err
                .downcast_ref::<ApiError>()
                .is_some_and(|e| e.status_code() == 409 && !e.outcome_unknown)
            {
                Self::restore_acp_options(
                    &runtime,
                    &prev_model,
                    &prev_effort,
                    prev_mode.as_deref(),
                    &current,
                )
                .await;
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(id) {
                    conv.remote_queue.requeue_sending(&msg.id);
                    if msg.direct && conv.can_accept_runtime_write() && conv.active() {
                        flags.direct_restricted_fallback = true;
                    }
                    let _ = self.persist_locked(&mut saved, None).await;
                }
                flags.deferred_for_active = !msg.direct || flags.direct_restricted_fallback;
            }
            return Err(err);
        }
        let became_active_before_dispatch = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if let Some(reason) = conv.side.as_ref().and_then(|s| s.readonly_reason()) {
                return Err(error(409, reason));
            }
            if conv.active() {
                conv.remote_queue.requeue_sending(&msg.id);
                let _ = self.persist_locked(&mut saved, None).await;
                true
            } else {
                conv.model = current.model.clone();
                conv.effort = current.effort.clone();
                conv.permission_mode = current.permission_mode.clone();
                conv.permission_revision = current.permission_revision;
                conv.compaction_model_restore = current.compaction_model_restore.clone();
                self.persist_locked(&mut saved, None).await?;
                false
            }
        };
        if became_active_before_dispatch {
            Self::restore_acp_options(
                &runtime,
                &prev_model,
                &prev_effort,
                prev_mode.as_deref(),
                &current,
            )
            .await;
            flags.deferred_for_active = true;
            flags.direct_restricted_fallback = msg.direct;
            return Err(error(
                409,
                "Antigravity 当前正在执行，消息已保留在队列中等待当前步骤结束",
            ));
        }
        let dispatch_payload = if queued_goal.is_some() {
            normalize_leading_goal_prompt_payload(&msg.payload)
        } else {
            msg.payload.clone()
        };
        crate::send_timing::set_model_and_effort(
            &current.model,
            &current.effort,
            current.permission_mode.as_deref(),
        );
        match self
            .dispatch_turn_releasing(
                id,
                &runtime,
                &dispatch_payload,
                queued_goal,
                guard_slot,
                lifecycle_slot,
            )
            .await
        {
            Ok(resp) => Ok(resp),
            Err(err) => {
                // guard_slot 仍为 Some 即精确证明尚未提交轮次且全程持有 thread_lock 与 lifecycle_gate：
                // 在持锁状态下原子恢复 ACP 选项、会话配置与队列状态，绝不误暂停整条队列或与并发命令竞态。
                let pre_commit_409 = guard_slot.is_some()
                    && err
                        .downcast_ref::<ApiError>()
                        .is_some_and(|e| e.status_code() == 409 && !e.outcome_unknown);
                if pre_commit_409 {
                    Self::restore_acp_options(
                        &runtime,
                        &prev_model,
                        &prev_effort,
                        prev_mode.as_deref(),
                        &current,
                    )
                    .await;
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        conv.model = prev_model;
                        conv.effort = prev_effort;
                        conv.permission_mode = prev_mode;
                        conv.permission_revision = prev_perm_rev;
                        conv.compaction_model_restore = prev_compaction_restore;
                        conv.remote_queue.requeue_sending(&msg.id);
                        // 仅当会话实际处于活跃状态时才允许将 msg.direct 降级晋升为可见排队项；
                        // 已关闭侧边或空闲态 409 不误晋升，后续走未送达清理并原样报错。
                        if msg.direct && conv.can_accept_runtime_write() && conv.active() {
                            flags.direct_restricted_fallback = true;
                        }
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                    flags.deferred_for_active = !msg.direct || flags.direct_restricted_fallback;
                }
                Err(err)
            }
        }
    }

    /// 持锁窗口内收敛失败投递：按受限态决定晋升直发保护项为可见排队，或标为失败/清理隐藏项。
    async fn reconcile_failed_queued_delivery(
        &self,
        id: &str,
        msg: &queue::QueuedMessage,
        failure: &anyhow::Error,
        flags: &DeliverOutcomeFlags,
    ) -> (Option<(queue::QueuedMessage, String)>, bool) {
        let mut direct_promoted = None;
        let mut direct_visible_unknown = false;
        if msg.direct && flags.direct_restricted_fallback {
            let reason = failure.to_string();
            let mut saved = self.saved.lock().await;
            let promoted_opt = saved
                .conversations
                .get_mut(id)
                .filter(|c| c.can_accept_runtime_write() && c.active())
                .and_then(|c| c.remote_queue.promote_direct_to_queued(&msg.id));
            if let Some(promoted) = promoted_opt {
                if self.persist_locked(&mut saved, None).await.is_ok() {
                    direct_promoted = Some((promoted, reason));
                } else if let Some(c) = saved.conversations.get_mut(id) {
                    c.remote_queue.delivery_failed(&msg.id, false, &reason);
                }
            } else if let Some(c) = saved
                .conversations
                .get_mut(id)
                .filter(|c| c.can_accept_runtime_write())
            {
                c.remote_queue.delivery_failed(&msg.id, false, &reason);
                let _ = self.persist_locked(&mut saved, None).await;
            }
        } else if !flags.steering_dispatched
            && !flags.waiting_for_form
            && !flags.deferred_for_active
        {
            let unknown = failure
                .downcast_ref::<ApiError>()
                .is_some_and(|e| e.outcome_unknown);
            let mut saved = self.saved.lock().await;
            if let Some(c) = saved
                .conversations
                .get_mut(id)
                .filter(|c| c.can_accept_runtime_write())
            {
                c.remote_queue
                    .delivery_failed(&msg.id, unknown, &failure.to_string());
                if msg.direct && unknown {
                    direct_visible_unknown = true;
                }
                let _ = self.persist_locked(&mut saved, None).await;
            }
        } else if msg.direct && !flags.steering_dispatched {
            // 未命中允许降级晋升的受限态（如空闲态表单/已关闭侧边 409）：清理隐藏直发保护项，保留前端草稿并原样报错。
            let mut saved = self.saved.lock().await;
            if let Some(c) = saved
                .conversations
                .get_mut(id)
                .filter(|c| c.can_accept_runtime_write())
            {
                c.remote_queue
                    .delivery_failed(&msg.id, false, &failure.to_string());
                let _ = self.persist_locked(&mut saved, None).await;
            }
        }
        (direct_promoted, direct_visible_unknown)
    }

    /// 定期检查空闲 Antigravity 会话的待发送队列并顺序派发。
    /// 用户确认方案 A（2026-12-01）：目标改走原生 `/goal`，不再由宿主定时器循环续跑。
    pub(super) async fn drain_queues(self: &Arc<Self>) {
        if self.storage_failed.load(Ordering::Acquire) {
            return;
        }
        let candidates: Vec<String> = {
            let saved = self.saved.read_snapshot();
            saved
                .conversations
                .values()
                .filter(|c| {
                    !c.deleted
                        && !c.active()
                        && !c.compacting()
                        && !c.side.as_ref().is_some_and(|s| s.is_readonly())
                        && !c.remote_queue.paused
                        && c.remote_queue.next_ready().is_some()
                })
                .map(|c| c.id.clone())
                .collect()
        };
        for id in candidates {
            // 严格遵守全局锁序 `lifecycle_gate -> thread_lock`，杜绝与关停/并发命令形成 AB-BA 死锁。
            let lifecycle = self.lifecycle_gate.read().await;
            if !self.is_accepting() || self.storage_failed.load(Ordering::Acquire) {
                return;
            }
            let lock = self.lock(&id).await;
            let Ok(guard) = lock.try_lock_owned() else {
                continue;
            };
            let has_reqs = self
                .requests
                .lock()
                .await
                .get(&id)
                .is_some_and(|m| !m.is_empty());
            if has_reqs {
                continue;
            }
            if let Ok(candidate_conv) = self.conversation(&id).await
                && self
                    .is_externally_occupied_with_source(&candidate_conv, "queue_drain")
                    .await
            {
                let paused = {
                    let mut saved = self.saved.lock().await;
                    if let Some(c) = saved.conversations.get_mut(&id) {
                        let mut changed = false;
                        if !c.remote_queue.paused && !c.remote_queue.messages.is_empty() {
                            c.remote_queue.pause("会话已在另一个应用中打开，队列已暂停");
                            changed = true;
                        }
                        if changed {
                            let _ = self.persist_locked(&mut saved, None).await;
                        }
                        changed
                    } else {
                        false
                    }
                };
                if paused {
                    publish_queue_changed(self.queue(&id), |event| self.publish(event)).await;
                }
                continue;
            }
            let (next, paused_for_error) = {
                let mut saved = self.saved.lock().await;
                let Some(c) = saved.conversations.get_mut(&id).filter(|c| {
                    !c.deleted
                        && !c.active()
                        && !c.compacting()
                        && !c.side.as_ref().is_some_and(|s| s.is_readonly())
                }) else {
                    continue;
                };
                // 队列自动续发前再次核对末轮结果：若最新轮次失败或带有错误且尚未触发暂停，
                // 必须立即暂停队列并落盘，绝不把报错轮次当正常回复继续续发后续消息。
                let last_idx = c.turns.len().saturating_sub(1);
                let last_failed_id = c.turns.last().and_then(|turn| {
                    let failed = matches!(turn["status"].as_str(), Some("failed" | "interrupted"))
                        || !turn["error"].is_null();
                    if failed {
                        Some(
                            turn["id"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("turn-index-{last_idx}")),
                        )
                    } else {
                        turn_ended_with_acp_error_key(turn, last_idx)
                    }
                });
                if let Some(failed_id) = last_failed_id
                    && c.remote_queue.pause_for_error(
                        &failed_id,
                        "上一轮执行出错或未正常完成，队列已暂停；请核对后手动重试",
                    )
                {
                    let _ = self.persist_locked(&mut saved, None).await;
                    (None, true)
                } else {
                    (c.remote_queue.next_ready(), false)
                }
            };
            if paused_for_error {
                publish_queue_changed(self.queue(&id), |event| self.publish(event)).await;
                continue;
            }
            if let Some(msg) = next {
                let _ = self.deliver_queued(&id, msg, false, guard, lifecycle).await;
            }
        }
    }

    /// 在持有 `saved` 写锁时二次核对真实执行状态：仅当会话确处于执行中（受管或被动唤醒）才入队并返回 `Some(snap)`，
    /// 若异步准备期间已转为空闲则返回 `None` 交由调用方继续直接发送，严格遵守禁止空闲误入队约束。
    pub(super) async fn enqueue_send_if_active(
        &self,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<Option<Value>> {
        self.enqueue_send_if_active_with_fallback(id, payload, None)
            .await
    }

    pub(super) async fn enqueue_send_if_active_with_fallback(
        &self,
        id: &str,
        payload: &Value,
        steering_fallback_reason: Option<&str>,
    ) -> anyhow::Result<Option<Value>> {
        let msg = {
            let _stage = crate::send_timing::stage("agyPersistQueueMs");
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if !conv.active() {
                return Ok(None);
            }
            let mut queued_payload = payload.clone();
            if let Some(obj) = queued_payload.as_object_mut() {
                obj.remove("permissionMode");
            }
            let msg = conv
                .remote_queue
                .enqueue_checked_unpausing(queued_payload, now_ms())?;
            self.persist_locked(&mut saved, None).await?;
            msg
        };
        crate::send_timing::set_delivery_state("queued");
        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        let mut snap = self.queue(id).await?;
        snap["queued"] = json!(true);
        snap["queuedMessage"] = msg.view(false);
        if let Some(reason) = steering_fallback_reason {
            snap["steeringFallback"] = json!(true);
            snap["steeringFallbackReason"] = json!(reason);
        }
        Ok(Some(snap))
    }

    /// 统一构造排队或引导降级为排队的响应载荷，并同步设置 `send_timing` 送达状态与广播队列变更。
    pub(super) async fn build_queued_steering_fallback_response(
        &self,
        id: &str,
        msg: &queue::QueuedMessage,
        want_steer: bool,
        steering_fallback_reason: &str,
    ) -> anyhow::Result<Value> {
        crate::send_timing::set_delivery_state("queued");
        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        let mut snap = self.queue(id).await?;
        snap["queued"] = json!(true);
        snap["queuedMessage"] = msg.view(false);
        if want_steer {
            snap["steeringFallback"] = json!(true);
            snap["steeringFallbackReason"] = json!(steering_fallback_reason);
        }
        Ok(snap)
    }

    /// 用户拍板（OPT-003，2026-12-08）：Antigravity 执行中根据 `sendMode` 决定走排队还是直接引导：
    /// - `want_steer == false`：沿用原入队路径；
    /// - `want_steer == true`：若处于压缩、待处理审批/问答、被动唤醒异步续跑或已知 agy < 1.5.0，静默自动降级为入队（前端不弹顶部提示）；
    ///   否则以隐藏 `direct = true` 保护项直发 `deliver_queued(..., allow_steering = true)`，异步准备期若撞上受限态则原地翻转为可见排队项。
    pub(super) async fn handle_active_send_if_needed<'a>(
        self: &Arc<Self>,
        id: &str,
        payload: &Value,
        want_steer: bool,
        guard_slot: &mut Option<tokio::sync::OwnedMutexGuard<()>>,
        lifecycle_slot: &mut Option<tokio::sync::RwLockReadGuard<'a, ()>>,
    ) -> anyhow::Result<Option<Value>> {
        if !want_steer {
            return self.enqueue_send_if_active(id, payload).await;
        }
        let has_pending_requests = self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|map| !map.is_empty());
        let known_runtime_steering = self
            .runtimes
            .lock()
            .await
            .get(id)
            .filter(|rt| rt.client.is_live())
            .map(|rt| rt.supports_steering);
        let outcome = {
            let _stage = crate::send_timing::stage("agyPersistQueueMs");
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if !conv.active() {
                return Ok(None);
            }
            let fallback_reason = if conv.compacting() {
                Some("压缩期间暂不支持引导，消息已加入排队")
            } else if has_pending_requests {
                Some("当前有待处理审批或问答，消息已加入排队")
            } else if conv.active_turn_id.is_none() && conv.passive_wakeup.is_active() {
                Some("当前处于原生异步续跑中，消息已加入排队")
            } else if known_runtime_steering == Some(false) {
                Some("当前 Antigravity 版本暂不支持运行中引导，消息已加入排队")
            } else {
                None
            };
            let mut queued_payload = payload.clone();
            if let Some(obj) = queued_payload.as_object_mut() {
                obj.remove("permissionMode");
            }
            if let Some(reason) = fallback_reason {
                let msg = conv
                    .remote_queue
                    .enqueue_checked_unpausing(queued_payload, now_ms())?;
                self.persist_locked(&mut saved, None).await?;
                Err((msg, reason))
            } else {
                let direct_msg = conv.remote_queue.enqueue_direct(queued_payload, now_ms())?;
                self.persist_locked(&mut saved, None).await?;
                Ok(direct_msg)
            }
        };
        let direct_msg = match outcome {
            Ok(msg) => msg,
            Err((msg, reason)) => {
                return Ok(Some(
                    self.build_queued_steering_fallback_response(id, &msg, true, reason)
                        .await?,
                ));
            }
        };
        if !direct_msg.direct {
            // 幂等重发命中了已存在的可见排队项，直接返回排队快照。
            let mut snap = self.queue(id).await?;
            snap["queued"] = json!(true);
            snap["queuedMessage"] = direct_msg.view(false);
            return Ok(Some(snap));
        }
        let guard = guard_slot
            .take()
            .ok_or_else(|| error(500, "Antigravity 发送锁状态异常"))?;
        let lifecycle = lifecycle_slot
            .take()
            .ok_or_else(|| error(500, "Antigravity 生命周期锁状态异常"))?;
        let resp = self
            .deliver_queued(id, direct_msg, true, guard, lifecycle)
            .await?;
        Ok(Some(resp))
    }

    pub(super) async fn enqueue_compact_if_active(
        &self,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<Option<Value>> {
        let msg = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.compacting() {
                return Err(error(409, "已有压缩正在执行，请等待完成后重试"));
            }
            if !conv.active() {
                return Ok(None);
            }
            conv.remote_queue.freeze_pending_if_paused();
            conv.remote_queue.paused = false;
            let mut queued_payload = payload.clone();
            if let Some(obj) = queued_payload.as_object_mut() {
                obj.remove("permissionMode");
            }
            let msg = conv.remote_queue.enqueue_compact(queued_payload, now_ms());
            self.persist_locked(&mut saved, None).await?;
            msg
        };
        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        let mut snap = self.queue(id).await?;
        snap["messageId"] = json!(msg.id);
        snap["confirmed"] = json!(true);
        snap["deliveryState"] = json!("queued");
        Ok(Some(snap))
    }

    /// 提取某轮对应的 `agy acp 1.5.28+` 按轮分叉锚点 `messageId`（`step-<N>`）。
    /// 优先使用流式 `agent_message_chunk`/`agent_thought_chunk` 或本地转录解析记录的 `_agyForkMessageId`，
    /// 其次对非继承轮次复用经本地转录核实的 `_acpUsage.lastStepIndex`（覆盖 >32 MiB 跳过全量重读或旧存档），
    /// 最后兼容兜底从 `agy-local-turn-<N>` 推导 `step-<N>`；绝不构造无依据的假 ID。
    fn extract_turn_fork_message_id(turn: &Value) -> Option<String> {
        let turn_ref = TurnRef::new(turn);
        if let Some(mid) = turn_ref
            .agy_fork_message_id()
            .and_then(projection::normalize_message_id)
        {
            return Some(mid.to_owned());
        }
        if !is_inherited_turn(turn)
            && let Some(usage) = turn_ref.acp_usage()
            && usage["source"] == "transcript"
            && let Some(step) = usage["lastStepIndex"].as_u64()
        {
            return Some(format!("step-{step}"));
        }
        let id = turn["id"].as_str()?;
        let rest = id.strip_prefix("agy-local-turn-")?;
        let step = rest.parse::<u64>().ok()?;
        Some(format!("step-{step}"))
    }

    /// 通过官方 `agy acp` 标准 `session/fork` 在当前工作区分支出新会话：
    /// - 只允许源会话当前工作区，拒绝客户端指定 cwd/worktree/destination/beforeTurnId 等字段；
    /// - 从最新轮次分支时保持零扩展参数兼容所有支持 `sessionCapabilities.fork` 的 CLI；
    /// - 从较早历史轮次分支时，需要 `agy >= 1.5.28` 并携带 `_meta.jetbrains.air.fork.messageId`（`step-<N>`），
    ///   旧版 CLI 明确返回 409 提示升级；
    /// - 创建成功后的模型/权限同步失败仅记为 warning，绝不把已创建的分支报失败诱发重复创建。
    pub(super) async fn fork_thread(
        self: &Arc<Self>,
        id: &str,
        payload: &Value,
        _authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let check = self.validate_fork_source_and_turn(id, payload).await?;
        let c = check.source;
        let turn_id = check.turn_id;
        let target_turn_idx = check.target_turn_idx;
        let is_truncated_fork = check.is_truncated_fork;

        // 用户要求（AGY-018）：按源会话完整忙态（含 has_pending_native_wait 与活跃后台任务）分流宿主：
        // - 源会话完全空闲且无挂起后台任务时复用共享 Active 宿主；
        // - 源会话存在挂起后台等待/活跃后台任务或活跃/审批态时开辟独立附属分叉宿主，不污染且不降级原 Active 宿主。
        let start_cmd_epoch = self.current_command_epoch(&c.config.instance_id());
        let mut source_busy = self.fork_source_requires_isolated_host(&c).await;
        let (initial_reservation, mut effective_cwd, _) =
            Box::pin(self.acquire_shared_host(&c, HostAcquireIntent::for_fork(source_busy), None))
                .await?;
        let mut reservation = Some(initial_reservation);
        let mut host = reservation
            .as_ref()
            .expect("reservation present")
            .host()
            .clone();
        if !projection::supports_session_fork(&host.init) {
            // 若该宿主目前无任何活跃挂载会话（例如仅因本次 fork 尝试刚冷启动的空壳宿主），
            // 标为 Draining 以便随 reservation drop 立即退出，避免用户升级 agy CLI 后仍复用旧能力空宿主。
            if host.active_session_count() == 0 {
                self.acp_pool.drain_host(&host, "unsupported_session_fork");
            }
            return Err(error(
                409,
                "当前 Antigravity CLI 版本不支持 ACP session/fork，请先升级 agy CLI 后再试",
            ));
        }
        let mut confirmed_fork_history_support =
            projection::supports_session_fork_at_turn(&host.init);
        let fork_message_id = if let Some(idx) =
            target_turn_idx.filter(|&idx| idx + 1 < c.turns.len())
        {
            if !confirmed_fork_history_support {
                self.record_native_capability_support(
                    super::discovery_read::NativeCapabilityKind::ForkHistory,
                    &c.config.instance_id(),
                    Some(id),
                    false,
                )
                .await;
                if host.active_session_count() == 0 {
                    self.acp_pool
                        .drain_host(&host, "unsupported_session_fork_history");
                }
                return Err(error(
                    409,
                    "当前 Antigravity CLI 版本仅支持从最新进度分支，从较早历史回复分支需要 agy 1.5.28 及以上",
                ));
            }
            let Some(mid) = Self::extract_turn_fork_message_id(&c.turns[idx]) else {
                return Err(error(
                    409,
                    "未能定位该历史回复的原生步骤编号，请重新读取会话后再尝试分支",
                ));
            };
            Some(mid)
        } else {
            None
        };
        // 与本实例后台发现互斥（沿用 deletion.rs 的 conv_lock -> discover:<inst_id> -> saved 锁序），
        // 防止 `session/fork` 在磁盘落盘新会话后、`saved.conversations.insert` 完成前被 `discover_in_core`
        // 并发抢注为空壳会话并导致此处误报身份冲突。
        let discovery_gate = self
            .lock(&format!("discover:{}", c.config.instance_id()))
            .await;
        let _discovery_guard = discovery_gate.lock().await;
        // 加锁后二次复核源会话忙态（如等待锁期间触发被动唤醒或新后台等待），必要时切走独立附属分叉宿主。
        let latest_source = {
            let snap = self.saved.read_snapshot();
            snap.conversations
                .get(id)
                .filter(|conv| !conv.deleted)
                .cloned()
        };
        if let Some(latest_source) = latest_source
            && latest_source.native_id == c.native_id
            && Box::pin(self.switch_to_isolated_fork_host_if_source_became_busy(
                &latest_source,
                &mut source_busy,
                &mut reservation,
                &mut effective_cwd,
            ))
            .await?
        {
            host = reservation
                .as_ref()
                .expect("reservation present")
                .host()
                .clone();
            if !projection::supports_session_fork(&host.init) {
                if host.active_session_count() == 0 {
                    self.acp_pool.drain_host(&host, "unsupported_session_fork");
                }
                return Err(error(
                    409,
                    "当前 Antigravity CLI 版本不支持 ACP session/fork，请先升级 agy CLI 后再试",
                ));
            }
            confirmed_fork_history_support = projection::supports_session_fork_at_turn(&host.init);
            if is_truncated_fork && !confirmed_fork_history_support {
                if host.active_session_count() == 0 {
                    self.acp_pool
                        .drain_host(&host, "unsupported_session_fork_history");
                }
                return Err(error(
                    409,
                    "当前 Antigravity CLI 版本仅支持从最新进度分支，从较早历史回复分支需要 agy 1.5.28 及以上",
                ));
            }
        }
        let reservation = reservation.expect("reservation present");
        let client = host.client.clone();
        // `session/fork` 读取源会话 `.db` 复制轨迹，若源会话当前处于空闲态，短暂持源会话过渡租约避免并发探测把 Elves 自身分支读盘误判为外部占用。
        let source_fork_lease = self.acquire_owned_session_lease(
            &c.config.instance_id(),
            &c.native_id,
            Some(id),
            "fork_source",
        );
        host.record_loaded_native(&c.native_id);
        let setup = match client
            .session_fork(
                &c.native_id,
                &effective_cwd,
                None,
                fork_message_id.as_deref(),
            )
            .await
        {
            Ok(setup) => {
                drop(source_fork_lease);
                setup
            }
            Err(err) => {
                self.handle_session_fork_error(&c.config, &host, source_fork_lease, &err)
                    .await;
                return Err(err);
            }
        };
        let Some(new_native_id) = setup["sessionId"]
            .as_str()
            .filter(|s| local_store::valid_native_id(s))
            .map(str::to_owned)
        else {
            return Ok(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "原生分支未返回新会话身份，请核对会话列表；不要重复创建",
            }));
        };
        let new_id = format!("antigravity-{new_native_id}");
        // 拿到新原生身份后第一时间登记过渡租约（早于 remember_quota_login 与冲突关闭分支），覆盖入表或关闭全过程。
        let fork_lease = self.acquire_owned_session_lease(
            &c.config.instance_id(),
            &new_native_id,
            Some(&new_id),
            "forking",
        );
        if new_native_id == c.native_id {
            // 绝不可在共享连接上对源会话 `c.native_id` 发送 `session/close`，防止异常 CLI 返回同 ID 时误杀源会话。
            drop(fork_lease);
            return Ok(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "原生分支返回身份无效，请核对会话列表；不要重复创建",
            }));
        }
        if new_id == id
            || self
                .saved
                .read_snapshot()
                .conversations
                .contains_key(&new_id)
        {
            if !host.has_any_attached(&new_native_id) {
                let _ = client.session_close(&new_native_id).await;
            }
            drop(fork_lease);
            return Ok(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "原生分支返回身份与已有会话冲突，请核对会话列表；不要重复创建",
            }));
        }
        let mut mount = self
            .commit_forked_session_mount(runtime_host::ForkedSessionMountRequest {
                reservation,
                config: &c.config,
                new_native_id: new_native_id.clone(),
                new_id: &new_id,
                setup,
                startup_lease: fork_lease,
                command_epoch_before: start_cmd_epoch,
            })
            .await;

        let (parent_catalog_goal, parent_signed_out) =
            self.cached_goal_support_with_auth(&c.config, &c.cwd).await;
        let mut built = self.build_forked_conversation(
            id,
            &c,
            &new_id,
            &new_native_id,
            turn_id.as_deref(),
            target_turn_idx,
            is_truncated_fork,
            confirmed_fork_history_support,
            &mount,
            parent_catalog_goal,
            parent_signed_out,
        );
        let (keep_runtime, warnings) = Self::sync_forked_acp_options(
            &c,
            &mount,
            &mut built.conv,
            built.setup_model,
            built.setup_effort,
        )
        .await;
        if let Some((commands, supports_goal)) = mount.initial_commands.take() {
            // OPT-061（MUST-2 / 第 3 轮 MUST-3）：分叉业务工作区挂载收到的初始命令仅更新该 `(inst_id, cwd_key)` 实时观测，
            // 按物理宿主真实诞生代次解析有效命令代次，绝不反写污染全局 `instance_command_catalogs`。
            let inst_id = c.config.instance_id();
            if let Some(effective_epoch) = self.resolve_effective_command_epoch_for_host(
                &inst_id,
                mount.runtime.host.as_deref(),
                &mount.runtime,
                mount.command_epoch,
            ) {
                let _ = self
                    .record_workspace_command_catalog(
                        &c.config,
                        &c.cwd,
                        effective_epoch,
                        mount.runtime.agent_version(),
                        commands,
                        supports_goal,
                    )
                    .await;
            }
        }
        if let Err(unknown_resp) = self
            .persist_forked_conversation(&new_id, &built.base_title, &mut built.conv)
            .await
        {
            mount
                .abort_and_close(
                    self.acp_pool.clone(),
                    CloseRuntimeMode::SessionCloseThenClose,
                )
                .await;
            return Ok(unknown_resp);
        }
        drop(_discovery_guard);
        self.finalize_forked_thread_publish(
            id,
            &c,
            built.conv,
            built.origin,
            confirmed_fork_history_support,
            built.confirmed_side_support,
            keep_runtime,
            warnings,
            mount,
        )
        .await
    }

    async fn validate_fork_source_state(
        &self,
        id: &str,
        conv: &Conversation,
        check_side: bool,
    ) -> anyhow::Result<()> {
        if check_side && conv.is_side() {
            return Err(error(409, "侧边会话不支持分支到新聊天"));
        }
        self.deletions
            .barrier(&conv.config.instance_id(), &conv.native_id)?;
        if conv.native_id.is_empty() {
            return Err(error(
                409,
                "当前 Antigravity 会话尚未建立原生会话，暂不能分支",
            ));
        }
        if conv.active() {
            return Err(error(
                409,
                "当前 Antigravity 会话正在执行中，请等待本轮结束或停止后再分支",
            ));
        }
        if conv.compacting() {
            return Err(error(
                409,
                "当前 Antigravity 会话正在压缩上下文，请在压缩完成后再分支",
            ));
        }
        if self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|map| !map.is_empty())
        {
            return Err(error(
                409,
                "当前 Antigravity 会话存在待处理审批或问答，请先处理后再分支",
            ));
        }
        Ok(())
    }

    async fn validate_fork_source_and_turn(
        &self,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<ForkSourceCheck> {
        if [
            "cwd",
            "workspaceRoots",
            "worktree",
            "destination",
            "ephemeral",
            "beforeTurnId",
        ]
        .iter()
        .any(|key| payload.get(key).is_some())
        {
            return Err(error(400, "分支只支持源会话的当前工作区"));
        }
        let turn_id = match payload.get("turnId") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|value| !value.is_empty() && value.len() <= 120)
                    .ok_or_else(|| error(400, "分支轮次无效"))?
                    .to_owned(),
            ),
        };
        let initial = self.conversation(id).await?;
        self.validate_fork_source_state(id, &initial, true).await?;

        // 先同步源会话最新本地转录，保证分支继承的历史与末轮核对基于磁盘最新状态。
        self.sync_local_transcript_before_write(id).await;
        let c = self.conversation(id).await?;
        self.validate_fork_source_state(id, &c, false).await?;

        let mut target_turn_idx: Option<usize> = None;
        if let Some(target) = turn_id.as_deref() {
            let Some(idx) = c.turns.iter().position(|turn| turn["id"] == target) else {
                return Err(error(409, "分支回复已不在源会话中，请重新读取后操作"));
            };
            if !matches!(
                c.turns[idx]["status"].as_str(),
                Some("completed" | "failed" | "interrupted")
            ) {
                return Err(error(409, "该回复所属轮次尚未结束，暂不能从此处分支"));
            }
            target_turn_idx = Some(idx);
        }
        let is_truncated_fork = target_turn_idx.is_some_and(|idx| idx + 1 < c.turns.len());
        // 若已知当前实例或会话为 `< 1.5.28` 旧版，提前快速返回版本提示，避免不必要地冷启共享宿主。
        if is_truncated_fork
            && self
                .cached_fork_history_support(&c.config)
                .await
                .or(c.supports_native_fork_history)
                == Some(false)
        {
            return Err(error(
                409,
                "当前 Antigravity CLI 版本仅支持从最新进度分支，从较早历史回复分支需要 agy 1.5.28 及以上",
            ));
        }
        Ok(ForkSourceCheck {
            source: c,
            turn_id,
            target_turn_idx,
            is_truncated_fork,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn build_forked_conversation(
        &self,
        id: &str,
        c: &Conversation,
        new_id: &str,
        new_native_id: &str,
        turn_id: Option<&str>,
        target_turn_idx: Option<usize>,
        is_truncated_fork: bool,
        confirmed_fork_history_support: bool,
        mount: &PendingRuntimeMount,
        catalog_goal_support: Option<bool>,
        signed_out: bool,
    ) -> BuiltForkedConversation {
        let source_title = {
            let trimmed = c.title.trim();
            if trimmed.is_empty() {
                "Antigravity 会话".to_owned()
            } else {
                trimmed.to_owned()
            }
        };
        let base_title = c
            .forked_from
            .as_ref()
            .and_then(|origin| origin["baseTitle"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&source_title)
            .to_owned();
        let existing_titles: Vec<String> = self
            .saved
            .read_snapshot()
            .conversations
            .values()
            .filter(|conv| !conv.deleted)
            .map(|conv| conv.title.clone())
            .collect();
        let title = crate::conversation_naming::unique_fork_title(&base_title, |candidate| {
            existing_titles.iter().any(|existing| existing == candidate)
        });
        let origin = json!({
            "threadId": id,
            "title": source_title,
            "baseTitle": base_title,
            "turnId": turn_id,
        });

        let models_view = projection::normalize_models_from_setup(&mount.setup);
        let setup_model = models_view["defaultModel"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let setup_effort = models_view["defaultReasoningEffort"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let available_modes = models_view["permissionModes"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| c.available_modes.clone());
        let inherited_slice = match target_turn_idx {
            Some(idx) if idx + 1 < c.turns.len() => &c.turns[..=idx],
            _ => &c.turns[..],
        };
        let inherited_turns = prepare_inherited_turns(inherited_slice);
        let inherited_token_usage = if is_truncated_fork {
            Value::Null
        } else {
            c.token_usage.clone()
        };
        let needs_replay_sync = c.discovered && !c.history_loaded && inherited_turns.is_empty();
        let now = now_ms();
        let confirmed_goal_support = mount
            .initial_commands
            .as_ref()
            .map(|(_, supports_goal)| *supports_goal)
            .or_else(|| {
                Self::resolve_effective_goal_support(
                    c.supports_native_goal,
                    catalog_goal_support,
                    signed_out,
                )
            });
        let confirmed_side_support =
            projection::supports_side_threads(&mount.runtime.initialize_result);
        let conv = Conversation {
            backend: antigravity_backend(),
            id: new_id.to_owned(),
            native_id: new_native_id.to_owned(),
            project_id: c.project_id.clone(),
            cwd: c.cwd.clone(),
            linux_cwd: c.linux_cwd.clone(),
            config: c.config.clone(),
            title,
            // 调用 `apply_acp_options` 前暂不把 `setup` 默认模型/思考深度填入 `new_conv`，
            // 防止源会话未显式配置模型（`c.model == ""`）时对默认模型发出多余 `set_config_option` RPC。
            model: String::new(),
            effort: String::new(),
            permission_mode: c.permission_mode.clone(),
            permission_revision: 0,
            available_modes,
            created_at: now,
            updated_at: now,
            pinned: false,
            unread: false,
            deleted: false,
            discovered: needs_replay_sync,
            history_loaded: !needs_replay_sync,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: c.local_projection_version,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            context_updated_at_ms: 0,
            edit_history_head: format!("agy-head-{}", inherited_turns.len()),
            token_usage: inherited_token_usage,
            goal: Value::Null,
            supports_native_goal: confirmed_goal_support,
            supports_native_fork: Some(true),
            supports_native_fork_history: Some(confirmed_fork_history_support),
            supports_native_side: Some(confirmed_side_support),
            forked_from: Some(origin.clone()),
            side: None,
            remote_queue: AntigravityQueue::default(),
            active_turn_id: None,
            passive_wakeup: PassiveWakeupState::from_forked_parent(c),
            compaction: json!({ "state": "idle" }),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            last_turn_outcome: encode_cached_outcome(crate::service_history::latest_turn_outcome(
                &inherited_turns,
                false,
            )),
            confirmed_input_steps: BTreeMap::new(),
            pending_steering_records: BTreeMap::new(),
            last_stream_checkpoint_at_ms: 0,
            stream_checkpoint_agent_bytes: 0,
            turns: inherited_turns.into(),
        };
        BuiltForkedConversation {
            conv,
            base_title,
            origin,
            setup_model,
            setup_effort,
            confirmed_side_support,
        }
    }

    async fn sync_forked_acp_options(
        c: &Conversation,
        mount: &PendingRuntimeMount,
        new_conv: &mut Conversation,
        setup_model: String,
        setup_effort: String,
    ) -> (bool, Vec<String>) {
        // 独立进程 `session/fork` 返回的新会话使用默认模型和默认模式；尝试立即同步继承源会话的模型、思考深度与权限模式。
        // 创建成功之后的选项同步失败仅作附加 warning 并关闭热连接（待下次发送再重连应用），绝不报失败诱发重复创建。
        let mut warnings = Vec::new();
        let mut inherit_payload = serde_json::Map::new();
        if !c.model.is_empty() {
            inherit_payload.insert("model".into(), json!(c.model));
        }
        if !c.effort.is_empty() {
            inherit_payload.insert("reasoningEffort".into(), json!(c.effort));
        }
        let setup_mode = mount.setup["modes"]["currentModeId"].as_str().unwrap_or("");
        if let Some(mode) = c.permission_mode.as_deref()
            && (mode == "bypassPermissions" || mode != setup_mode)
        {
            inherit_payload.insert("permissionMode".into(), json!(mode));
        }
        let mut keep_runtime = true;
        if !inherit_payload.is_empty()
            && let Err(err) =
                Self::apply_acp_options(&mount.runtime, new_conv, &Value::Object(inherit_payload))
                    .await
        {
            warnings.push(format!("分支已创建，模型或权限同步未确认：{err}"));
            if !c.model.is_empty() {
                new_conv.model = c.model.clone();
            }
            if !c.effort.is_empty() {
                new_conv.effort = c.effort.clone();
            }
            new_conv.permission_mode = c.permission_mode.clone();
            new_conv.permission_revision = u64::from(c.permission_mode.is_some());
            keep_runtime = false;
        }
        if new_conv.model.is_empty() {
            new_conv.model = setup_model;
            if new_conv.effort.is_empty() {
                new_conv.effort = setup_effort;
            }
        }
        if new_conv.permission_revision == 0 && new_conv.permission_mode.is_some() {
            new_conv.permission_revision = 1;
        }
        (keep_runtime, warnings)
    }

    async fn persist_forked_conversation(
        &self,
        new_id: &str,
        base_title: &str,
        new_conv: &mut Conversation,
    ) -> Result<(), Value> {
        let mut saved = self.saved.lock().await;
        if saved.conversations.contains_key(new_id) {
            return Err(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "原生分支返回身份与已有会话冲突，请核对会话列表；不要重复创建",
            }));
        }
        // 在写锁内用最新会话列表再核一次标题去重，防止并发分支产生同名标题。
        let live_titles: Vec<String> = saved
            .conversations
            .values()
            .filter(|conv| !conv.deleted)
            .map(|conv| conv.title.clone())
            .collect();
        new_conv.title = crate::conversation_naming::unique_fork_title(base_title, |candidate| {
            live_titles.iter().any(|existing| existing == candidate)
        });
        saved
            .conversations
            .insert(new_id.to_owned(), new_conv.clone());
        if let Err(err) = self.persist_locked(&mut saved, Some(new_id)).await {
            saved.conversations.remove(new_id);
            return Err(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": format!("分支已由原生创建，但本地会话保存失败：{err}；请核对会话列表，不要重复创建"),
            }));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn finalize_forked_thread_publish(
        self: &Arc<Self>,
        source_id: &str,
        c: &Conversation,
        new_conv: Conversation,
        origin: Value,
        confirmed_fork_history_support: bool,
        confirmed_side_support: bool,
        keep_runtime: bool,
        warnings: Vec<String>,
        mount: PendingRuntimeMount,
    ) -> anyhow::Result<Value> {
        let new_id = new_conv.id.clone();
        if keep_runtime {
            let _ = mount
                .install(
                    self,
                    new_id.clone(),
                    &c.config.instance_id(),
                    Vec::new(),
                    false,
                )
                .await;
        } else {
            mount
                .abort_and_close(
                    self.acp_pool.clone(),
                    CloseRuntimeMode::SessionCloseThenClose,
                )
                .await;
        }
        let (catalog_goal_support, signed_out) = self
            .cached_goal_support_with_auth(&new_conv.config, &new_conv.cwd)
            .await;
        let mut thread_view = new_conv.view_with_capabilities(
            false,
            &self.epoch,
            self.configured_context_window(&new_conv.config.instance_id()),
            catalog_goal_support,
            Some(true),
            Some(confirmed_fork_history_support),
            Some(confirmed_side_support),
        );
        Self::apply_resolved_goal_capability_to_view(
            &mut thread_view,
            new_conv.supports_native_goal,
            catalog_goal_support,
            signed_out,
            new_conv.side_ephemeral() == Some(true),
        );
        self.publish(json!({
            "method": "thread/started",
            "params": { "threadId": new_id, "thread": thread_view },
        }));
        self.publish(json!({
            "method": "remote/sidebarChanged",
            "params": { "threadId": new_id, "reason": "fork" },
        }));
        Ok(json!({
            "ok": true,
            "status": "created",
            "threadId": new_id,
            "conversationId": new_id,
            "sourceThreadId": source_id,
            "forkedFrom": origin,
            "warning": warnings.join("；"),
        }))
    }

    /// 按 Antigravity 全局锁序（`saved -> requests / runtimes`，两把子锁分步释放、不嵌套）
    /// 检查指定会话是否存在待处理审批或实时提问表单。
    async fn has_pending_interaction_locked(&self, id: &str) -> bool {
        let has_req = self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|map| !map.is_empty());
        if has_req {
            return true;
        }
        self.runtimes
            .lock()
            .await
            .get(id)
            .is_some_and(|rt| rt.client.is_live() && rt.has_pending_elicitation())
    }

    pub(super) async fn change_metadata(
        &self,
        action: &str,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        if let Some(response) = crate::session_command_guard::try_metadata_read_fast_path(
            action,
            id,
            || {
                let snap = self.saved.read_snapshot();
                let c = snap
                    .conversations
                    .get(id)
                    .filter(|c| !c.deleted)
                    .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
                self.deletions
                    .barrier(&c.config.instance_id(), &c.native_id)?;
                Ok((c.unread, (c.is_side(), c.active())))
            },
            |(is_side, is_active)| async move {
                let pending = self.has_pending_interaction_locked(id).await;
                crate::session_command_guard::check_mark_unread_eligibility(
                    is_side, is_active, pending,
                )
            },
        )
        .await?
        {
            return Ok(response);
        }
        let mut renamed_title: Option<String> = None;
        let mut side_parent_id: Option<String> = None;
        {
            let mut saved = self.saved.lock().await;
            let pending = if action == "markUnread" {
                self.has_pending_interaction_locked(id).await
            } else {
                false
            };
            let c = saved
                .conversations
                .get_mut(id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
            self.deletions
                .barrier(&c.config.instance_id(), &c.native_id)?;
            match action {
                "markRead" => {
                    // 已读会话切入也会上报 markRead：权威状态本就是已读时幂等短路，
                    // 跳过 persist_locked 全量落盘与 remote/sidebarChanged 全员侧栏刷新广播。
                    if !c.unread {
                        return Ok(crate::session_command_guard::metadata_unchanged_response(
                            id,
                        ));
                    }
                    c.unread = false;
                    side_parent_id = c.side.as_ref().map(|side| side.parent_id.clone());
                }
                "markUnread" => {
                    // 持 saved 写锁内按 `saved -> requests / runtimes` 复核实时审批与提问表单，彻底消除 TOCTOU。
                    crate::session_command_guard::check_mark_unread_eligibility(
                        c.is_side(),
                        c.active(),
                        pending,
                    )?;
                    if c.unread {
                        return Ok(crate::session_command_guard::metadata_unchanged_response(
                            id,
                        ));
                    }
                    c.unread = true;
                }
                "pinThread" => {
                    if c.is_side() {
                        return Err(error(409, "侧边会话不支持置顶"));
                    }
                    c.pinned = payload["pinned"] == true;
                }
                "rename" => {
                    if let Some(reason) = c.side.as_ref().and_then(|s| s.readonly_reason()) {
                        return Err(error(409, reason));
                    }
                    c.title =
                        crate::session_command_guard::validate_rename_title(&c.title, payload)?;
                    if let Some(side) = c.side.as_mut() {
                        // 手动改名或自动命名落定后不再被首条 15 字回退名覆盖。
                        side.initial_title_applied = true;
                        if payload["expectedName"].is_null() {
                            side.default_title_fallback = None;
                        }
                    }
                    renamed_title = Some(c.title.clone());
                }
                _ => unreachable!(),
            }
            self.persist_locked(&mut saved, None).await?;
        }
        {
            if let Some(title) = renamed_title {
                self.publish(json!({
                    "method": "thread/name/updated",
                    "params": { "threadId": id, "name": title, "title": title }
                }));
            }
            // 用户要求（2026-12-10）：三端主会话 markRead 统一广播 reason: "read" 以对齐 5 秒防重复刷新；
            // 侧边会话 markRead 与 Codex sides.rs 保持一致，向所属父会话广播 reason: "sideRead" 以实时更新父聚合未读与清除资格。
            if action == "markRead"
                && let Some(parent_id) = side_parent_id
            {
                self.publish(json!({
                    "method": "remote/sidebarChanged",
                    "params": { "threadId": parent_id, "reason": "sideRead" }
                }));
            } else {
                let reason = crate::session_command_guard::metadata_sidebar_reason(action);
                self.publish(json!({
                    "method": "remote/sidebarChanged",
                    "params": { "threadId": id, "reason": reason }
                }));
            }
        }
        Ok(json!({
            "ok": true,
            "threadId": id,
            "status": "ok",
            "changed": true,
        }))
    }

    /// 主会话分支与侧边会话 `session/fork` 失败后的统一收尾：
    /// 按需登录或写入通道断开状态更新额度身份、排空宿主并释放源会话过渡租约。
    pub(super) async fn handle_session_fork_error(
        &self,
        config: &EnvConfig,
        host: &Arc<acp_pool::AcpHost>,
        source_fork_lease: Option<OwnedSessionLease>,
        err: &anyhow::Error,
    ) {
        if let Some(account) = &host.account
            && acp::needs_login(err)
        {
            self.update_quota_identity(config, Some((&account.scope, None, None, true)))
                .await;
            self.acp_pool.drain_host(host, "auth_required");
        } else if host.client.is_writer_broken() {
            self.acp_pool.drain_host(host, "writer_broken");
        }
        drop(source_fork_lease);
    }
}

struct DispatchTurnPrep {
    native_at_start: String,
    dispatched_blocks: Vec<Value>,
    injected_side_boundary: bool,
    receipt_source: Option<input_receipt::Source>,
    baseline_cursor: Option<input_receipt::Cursor>,
    expected_input: Option<input_receipt::ExpectedInput>,
    transcript_origin: input_receipt::TranscriptOrigin,
    claimed_steps: HashSet<u64>,
}

enum FinalizeTurnLockedOutcome {
    Rejected,
    TurnMissing,
    Settled {
        final_turn: Value,
        token_usage_event: Option<(Value, String, String)>,
    },
}

#[derive(Default)]
struct DeliverOutcomeFlags {
    steering_dispatched: bool,
    waiting_for_form: bool,
    deferred_for_active: bool,
    /// 仅在 msg.direct 命中明确的活跃受限态（压缩/审批表单/被动唤醒/低版本不支持/运行中抢占）时置 true，
    /// 绝不对已关闭侧边或空闲态 409 误晋升为可见排队项。
    direct_restricted_fallback: bool,
}

struct PreparedSteeringContext {
    runtime: Arc<ActiveRuntime>,
    built: projection::BuiltPrompt,
    inject_side_boundary: bool,
    steering_blocks: Vec<Value>,
    receipt_prep: Option<steering::SteeringReceiptPrep>,
}

struct ActiveSteeringCommit {
    turn_id: String,
    superseded_rx: tokio::sync::watch::Receiver<u64>,
    superseded_before: u64,
    steering_boundary_valid: bool,
}

struct ForkSourceCheck {
    source: Conversation,
    turn_id: Option<String>,
    target_turn_idx: Option<usize>,
    is_truncated_fork: bool,
}

struct BuiltForkedConversation {
    conv: Conversation,
    base_title: String,
    origin: Value,
    setup_model: String,
    setup_effort: String,
    confirmed_side_support: bool,
}
