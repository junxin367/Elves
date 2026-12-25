use super::*;
use crate::queue_input::publish_queue_changed;

impl Claude {
    pub async fn create_in(
        self: &Arc<Self>,
        config: WslConfig,
        payload: &Value,
        cwd: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(
            self.accepting(),
            "远程服务正在关闭，Claude 首条消息尚未发送"
        );
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        crate::instances::validate_instance_env_config(&config)?;
        crate::send_timing::set_cold_start(true);
        crate::send_timing::set_instance_id(&config.instance_id());
        if let Some(mode) = payload.get("permissionMode") {
            let _stage = crate::send_timing::stage("claudeValidatePermMs");
            let mode = crate::permissions::validate_mode("claude", mode)?;
            if mode != "configured" {
                supported_permission_mode(&config, mode).await?;
            }
        }
        let goal = payload["goalMode"] == true;
        let content = if goal {
            native_controls::goal_argument(payload)?;
            vec![]
        } else {
            input_content_async(payload).await?
        };
        // 用户要求在远程页面确认目录信任；先检查/保存，再启动 CLI 或登记会话，拒绝和取消不留下空会话。
        if payload
            .get("trustProject")
            .is_some_and(|value| !value.is_boolean())
        {
            return Err(error(400, "目录信任确认参数无效"));
        }
        let confirmed = if payload["trustProject"] == true {
            Some(
                payload["expectedProjectPath"]
                    .as_str()
                    .filter(|path| !path.is_empty() && path.len() <= 4096)
                    .ok_or_else(|| error(400, "缺少已确认的项目目录"))?,
            )
        } else {
            None
        };
        let pre_linux_cwd = if !cwd.is_empty() {
            let _stage = crate::send_timing::stage("claudeLinuxCwdMs");
            Some(self.resolve_linux_cwd(&config, cwd).await?)
        } else {
            None
        };
        let trust = {
            let _stage = crate::send_timing::stage("claudeProjectTrustMs");
            self.project_trust_with_linux_cwd(
                config.clone(),
                cwd,
                pre_linux_cwd.as_deref(),
                confirmed,
                Some(authorization),
            )
            .await?
        };
        if trust["trusted"] != true {
            // 单点目录信任准入网关：未信任时绝不创建空会话或启动 CLI，直接返回携带信任边界的结构化 409，
            // 由前端按需弹出确认框并携带 trustProject + expectedProjectPath 重发 create。
            let mut untrusted = ApiError::new(
                409,
                "项目目录尚未被 Claude 信任，请在远程页面确认信任后继续；首条消息尚未发送",
            )
            .with_error_code("CLAUDE_PROJECT_UNTRUSTED")
            .with_extra_field("instanceId", trust["instanceId"].clone())
            .with_extra_field("instanceLabel", trust["instanceLabel"].clone())
            .with_extra_field("trustPath", trust["trustPath"].clone());
            if let Some(project_path) = trust.get("projectPath") {
                untrusted = untrusted.with_extra_field("projectPath", project_path.clone());
            }
            return Err(untrusted.into());
        }
        let native_id = uuid::Uuid::new_v4().to_string();
        let standalone;
        let (cwd, linux_cwd) = if let Some(resolved) = pre_linux_cwd {
            (cwd, resolved)
        } else {
            standalone = self.directory.join("claude-workspaces").join(&native_id);
            std::fs::create_dir_all(&standalone)?;
            let managed_cwd = standalone.to_str().context("无项目工作目录编码无效")?;
            let resolved = {
                let _stage = crate::send_timing::stage("claudeLinuxCwdMs");
                self.resolve_linux_cwd(&config, managed_cwd).await?
            };
            (managed_cwd, resolved)
        };
        let mut c = Conversation {
            backend: claude_backend(),
            id: format!("claude-{}", uuid::Uuid::new_v4()),
            native_id,
            project_id: payload["projectId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map_or(Value::Null, |s| json!(s)),
            cwd: cwd.into(),
            linux_cwd,
            config,
            // 用户要求附件路径与引用前缀不进入会话标题；含引用时取纯提问（空正文回退首条引用摘要）。
            title: crate::queue_input::title_prompt(payload)
                .as_str()
                .filter(|text| !text.trim().is_empty())
                .unwrap_or("Claude 会话")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(30)
                .collect(),
            model: String::new(),
            effort: String::new(),
            permission_mode: payload
                .get("permissionMode")
                .and_then(Value::as_str)
                .map(str::to_owned),
            permission_revision: u64::from(payload.get("permissionMode").is_some()),
            created_at: now_ms(),
            updated_at: now_ms(),
            pinned: false,
            unread: false,
            deleted: false,
            resumed: false,
            turns: Turns::default(),
            last_turn_status: String::new(),
            // 用户要求继续共用原版 CLI 会话；待发送消息先由远程服务保存，实际投递时才进入原生会话。
            shared: true,
            native_status: Value::Null,
            token_usage: Value::Null,
            native_control: Value::Null,
            native_clients: BTreeMap::new(),
            queued_messages: vec![],
            remote_queue: RemoteQueue::default(),
            live_preview: None,
            compaction_anchor: None,
            discovered: false,
            native_title: String::new(),
            native_history_head: String::new(),
            spent_requests: BTreeMap::new(),
            compaction_model_restore: None,
            last_turn_outcome: Value::Null,
        };
        let process = {
            let _stage = crate::send_timing::stage("claudeSpawnMs");
            self.spawn_for_create(&c).await?
        };
        // 用户要求实例默认思考深度用于后续新会话；仅首条消息补齐缺省值，显式等级和显式恢复默认保持优先。
        {
            let _stage = crate::send_timing::stage("claudeApplyModelMs");
            let catalog = self
                .model_visibility(
                    &c.config.instance_id(),
                    normalize_models(&process.initialization),
                )
                .await?;
            let initial_payload = new_session_model_defaults(payload, &catalog);
            apply_model(&process, &mut c, &initial_payload, authorization).await?;
        }
        crate::send_timing::set_thread_id(&c.id);
        crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());
        authorization.check().await?;
        {
            let _stage = crate::send_timing::stage("claudePersistConversationMs");
            self.change(|saved| {
                saved.conversations.insert(c.id.clone(), c.clone());
                Ok(())
            })
            .await?;
        }
        self.processes
            .lock()
            .await
            .insert(c.id.clone(), process.clone());
        self.publish(
            json!({"method":"thread/started","params":{"threadId":c.id,"thread":c.view()}}),
        );
        // 派发首轮前先登记 owner，避免极速快回合先于外层 accepted("create") 结束而丢弃首轮终态标记。
        authorization
            .controller
            .engines
            .conversation_naming()
            .remember_owner(&c.id, &authorization.device.id);
        let started = if goal {
            self.dispatch_native_command(
                &c,
                &process,
                "goal",
                native_controls::goal_argument(payload)?,
                None,
                authorization,
                None,
            )
            .await
        } else {
            self.start_turn(&c.id, &process, content, payload, authorization)
                .await
        };
        let resolved_perm =
            resolved_conversation_permission_mode(&c, Some(&process.initialization));
        match started {
            Ok(mut value) => {
                if let Some(mode) = resolved_perm.as_deref()
                    && value["permissionMode"].as_str().is_none_or(str::is_empty)
                {
                    value["permissionMode"] = json!(mode);
                }
                Ok(value)
            }
            Err(failure) => {
                // 创建记录与发送是两步；失败回执保留原会话 ID，不能让网页盲目重建另一条会话。
                let mut fallback = json!({
                    "ok": false,
                    "threadId": c.id,
                    "status": "created",
                    "confirmed": true,
                    "outcomeUnknown": true,
                    "message": format!("Claude 会话已登记，首条消息结果待核对：{failure}")
                });
                if let Some(mode) = resolved_perm.as_deref() {
                    fallback["permissionMode"] = json!(mode);
                }
                Ok(fallback)
            }
        }
    }

    pub async fn command(
        self: &Arc<Self>,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.command_inner(
            elves_protocol_types::action::HarnessAction::parse(action).as_command(),
            payload,
            authorization,
        )
        .await
    }

    pub(crate) async fn command_action(
        self: &Arc<Self>,
        action: elves_protocol_types::action::CommandAction,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.command_inner(Some(action), payload, authorization)
            .await
    }

    pub(super) async fn command_inner(
        self: &Arc<Self>,
        action: Option<elves_protocol_types::action::CommandAction>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use elves_protocol_types::action::CommandAction;

        // 删除串行锁先于会话锁；其他写入和自动队列也必须遵守跨重启删除保护。
        // 用户拍板（R26-Q3）：与 Antigravity 共用入口前导门控，统一在取删除锁/会话锁前执行鉴权。
        let gate = crate::session_command_guard::enter_command_gate(
            &crate::session_command_guard::CommandGuardSpec {
                missing_id_message: "缺少 Claude 会话 ID",
                closing_message: "远程服务正在关闭，Claude 操作尚未派发",
                storage_failed_message: Self::STORAGE_FAILED_MESSAGE,
            },
            action,
            payload,
            authorization,
            self.is_storage_failed(),
            &self.lifecycle_gate,
            || self.accepting(),
            &self.deletions.serial,
        )
        .await?;
        let id = gate.id;
        let _deletion_serial = gate.deletion_serial;
        let _lifecycle = gate.lifecycle;

        if action == Some(CommandAction::DeleteThread)
            && let Some(record) = self.deletions.get(id)
        {
            return self.reconcile_deletion(record).await;
        }
        self.check_permanent_deletion(id).await?;
        crate::session_command_guard::reject_mismatched_payload_backend(
            payload,
            "claude",
            "已创建的 Claude 会话不能切换后端",
            || self.conversation_exists(id),
        )
        .await?;
        // 用户要求缩短操作等待：已读、置顶、重命名只改会话记录，由 `change` 保证原子，
        // 不取会话锁；否则会排在可能持续数十秒的发送冷启动之后（实测已读最长等了 43 秒）。
        if let Some(cmd) = action
            && cmd.is_metadata()
        {
            self.conversation_exists(id).await?;
            return self
                .change_metadata(cmd.as_str(), id, payload, authorization)
                .await;
        }
        // 队列管理（暂停、恢复、移除、排序及排队编辑）由 `edit_remote_queue` 在单一 `saved` 存储锁内原子串行化，
        // 不触碰原生 CLI 管道；免取单会话进程锁 `self.locks[id]`，避免被冷启动 `spawn` 或慢控制阻塞。
        if let Some(CommandAction::Queue(q)) = action {
            let c = self.conversation(id).await?;
            crate::send_timing::set_instance_id(&c.config.instance_id());
            if c.shared {
                return self
                    .edit_remote_queue(id, q.as_str(), payload, authorization)
                    .await;
            }
            return Err(error(409, "此功能尚未适配 Claude 会话"));
        }
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let _guard = {
            let _stage = crate::send_timing::stage("claudeLockWaitMs");
            lock.lock().await
        };
        self.discovered_synced_at
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        let mut c = self.conversation(id).await?;
        crate::send_timing::set_instance_id(&c.config.instance_id());
        // 当共享会话已持有存活 SDK 连接且实时状态明确处于执行中时，普通/引导发送入口先跳过跨 WSL 快通道的 `/proc` 外部占用扫描，
        // 避免 WSL 高负载时入队被快通道读取器拖慢；若后续 `shared_sync` 刷新发现实际已变空闲需转直发，在 `enqueue_shared_input` 投递前补查。
        let skip_entry_holder_check = action == Some(CommandAction::Send)
            && c.shared
            && c.running_for_send()
            && self
                .processes
                .lock()
                .await
                .get(id)
                .is_some_and(|p| p.channel.live.load(Ordering::Acquire));
        let mut holder_checked = false;
        // 用户要求别的应用持有会话时不能继续写入；这些动作都会向同一份原生记录追加内容。
        if !skip_entry_holder_check
            && matches!(
                action,
                Some(
                    CommandAction::Send
                        | CommandAction::EditMessage
                        | CommandAction::Compact
                        | CommandAction::SetGoal
                        | CommandAction::UpdateGoal
                        | CommandAction::StopBackgroundTask
                )
            )
        {
            // 用户拍板（R26-Q3）：与 Antigravity 对齐，WSL 外部占用探测完成后立即重读最新内存快照。
            c = crate::session_command_guard::probe_external_occupancy_and_reload(
                "claudeExternalHolderCheckMs",
                self.ensure_not_held_elsewhere(&c),
                self.conversation(id),
            )
            .await?;
            holder_checked = true;
        }
        let Some(cmd) = action else {
            return Err(error(409, "此功能尚未适配 Claude 会话"));
        };
        // 穷尽匹配全部 CommandAction（禁止 `_ =>` 通配臂），确保新增写动作时三后端同步受编译器检查。
        match cmd {
            CommandAction::StopBackgroundTask => {
                if c.native_status["taskStopSupported"] != true {
                    return Err(error(409, "此 Claude CLI 尚未验证单任务停止"));
                }
                let proc = self
                    .processes
                    .lock()
                    .await
                    .get(id)
                    .filter(|p| p.shared && p.channel.live.load(Ordering::Acquire))
                    .cloned()
                    .ok_or_else(|| error(409, "此会话没有已连接的 Claude 后台任务"))?;
                let active = c.native_status["backgroundTaskItems"]
                    .as_array()
                    .and_then(|rows| {
                        rows.iter().find(|row| {
                            row["id"] == payload["taskId"] && row["kind"] == "local_bash"
                        })
                    })
                    .ok_or_else(|| error(409, "此任务已结束或不能单独停止"))?;
                let run = active["runId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| error(409, "缺少原生任务运行身份"))?;
                if payload["token"] != format!("{}:{run}", proc.channel.generation) {
                    return Err(error(409, "任务身份已变化，请重新查看"));
                }
                proc.control(
                    json!({"subtype":"stop_task","task_id":payload["taskId"],"run_id":run}),
                    Some(authorization),
                )
                .await?;
                // CLI 对不存在的任务也可能返回 {}；不能以控制回执替代任务的原生结束通知。
                Ok(json!({"ok":true,"threadId":id,"taskId":payload["taskId"],"status":"requested"}))
            }
            CommandAction::EditMessage => {
                // 执行中禁止编辑，提交与普通发送共用已有会话锁；不停止任务、不把编辑重发放入队列。
                if !c.shared || c.active() {
                    return Err(error(409, "请等待 Claude 结束当前执行后再编辑历史消息"));
                }
                let turn = c
                    .turns
                    .iter()
                    .find(|turn| {
                        turn["id"] == payload["turnId"]
                            && elves_protocol_types::TurnRef::new(turn).native_editable()
                            && turn["items"].as_array().is_some_and(|items| {
                                items.iter().any(|item| {
                                    item["type"] == "userMessage"
                                        && item["id"] == payload["messageId"]
                                })
                            })
                    })
                    .ok_or_else(|| error(409, "原生历史消息已变化，请重新打开编辑"))?;
                if c.native_history_head.is_empty()
                    || payload["historyHead"] != c.native_history_head
                {
                    return Err(error(409, "原生历史已变化，请重新打开编辑"));
                }
                let edit = json!({
                    "native_user_id": elves_protocol_types::TurnRef::new(turn)
                        .native_user_id_value()
                        .unwrap_or(&Value::Null),
                    "history_head": c.native_history_head
                });
                let original = turn["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|item| item["id"] == payload["messageId"])
                    .unwrap();
                let edited_payload =
                    crate::input_files::retain_history_files(&self.directory, original, payload)?;
                let payload = &edited_payload;
                let existing = self
                    .processes
                    .lock()
                    .await
                    .get(id)
                    .filter(|process| process.channel.live.load(Ordering::Acquire))
                    .cloned();
                let process = match existing {
                    Some(process) => process,
                    None => {
                        let process = self.spawn(&c).await?;
                        self.processes
                            .lock()
                            .await
                            .insert(id.into(), process.clone());
                        process
                    }
                };
                self.enqueue_shared_edit(id, &process, payload, edit, authorization)
                    .await
            }
            CommandAction::Compact | CommandAction::SetGoal | CommandAction::UpdateGoal => {
                self.native_command_action(&mut c, cmd.as_str(), payload, authorization)
                    .await
            }
            CommandAction::Send => {
                if c.active() && !c.shared {
                    return Err(error(409, "请等待 Claude 完成本轮或先停止生成"));
                }
                // 共享会话入队前仅做快速头校验，真正向 CLI 派发时再执行无感压缩，避免多轮重复解码。
                validate_input_content(payload)?;
                // 普通发送载荷不反写覆盖会话已保存的 permission_mode，避免历史/定时消息篡改会话权限。
                let process = self
                    .processes
                    .lock()
                    .await
                    .get(id)
                    .filter(|p| p.channel.live.load(Ordering::Acquire))
                    .cloned();
                let process = match process {
                    Some(process) => {
                        crate::send_timing::set_cold_start(false);
                        process
                    }
                    None => {
                        crate::send_timing::set_cold_start(true);
                        let process = {
                            let _stage = crate::send_timing::stage("claudeSpawnMs");
                            self.spawn(&c).await?
                        };
                        self.processes
                            .lock()
                            .await
                            .insert(id.into(), process.clone());
                        process
                    }
                };
                if c.shared {
                    return self
                        .enqueue_shared_with_holder_state(
                            id,
                            &process,
                            payload,
                            authorization,
                            holder_checked,
                        )
                        .await;
                }
                let content = input_content_async(payload).await?;
                {
                    let _stage = crate::send_timing::stage("claudeApplyPermissionsMs");
                    apply_permissions(&process, &mut c, payload, authorization).await?;
                }
                {
                    let _stage = crate::send_timing::stage("claudeApplyModelMs");
                    apply_model(&process, &mut c, payload, authorization).await?;
                }
                crate::send_timing::set_model_and_effort(
                    &c.model,
                    &c.effort,
                    c.permission_mode.as_deref(),
                );
                {
                    let _stage = crate::send_timing::stage("claudePersistConversationMs");
                    self.persist_conversation_model_settings(
                        id,
                        c.model,
                        c.effort,
                        c.permission_mode,
                    )
                    .await?;
                }
                self.start_turn(id, &process, content, payload, authorization)
                    .await
            }
            CommandAction::SteerQueued if c.shared => {
                // 用户要求选哪条只投递哪条；其余网页消息仍保存在服务端，不能再释放原生整队。
                let message_id = payload["messageId"].as_str().context("缺少消息标识")?;
                // 架构收敛（OPT-003 方案 B / R3-1）：复用 Conversation::is_compacting / is_waiting_interaction
                // 并联合实时 self.requests 守卫，杜绝压缩中或待处理审批/问答期间手动引导破坏队列状态。
                let has_live_requests = self
                    .requests
                    .lock()
                    .await
                    .get(id)
                    .is_some_and(|requests| !requests.is_empty());
                if c.is_compacting() || c.is_waiting_interaction() || has_live_requests {
                    return Err(error(
                        409,
                        "当前正在压缩或存在待处理审批与问答，不能引导消息",
                    ));
                }
                let process = self
                    .processes
                    .lock()
                    .await
                    .get(id)
                    .cloned()
                    .ok_or_else(|| error(409, "原生会话尚未连接，请稍后核对队列"))?;
                let prev_steer = self
                    .change(|saved| {
                        let conversation = saved
                            .conversations
                            .get_mut(id)
                            .context("Claude 会话不存在")?;
                        let prev = conversation.remote_queue.mark_steer(message_id)?;
                        // 引导入口没有正文；从刚选中的队列消息补齐诊断计数，不改队列或发送语义。
                        conversation.remote_queue.record_input_timing(message_id);
                        Ok(prev)
                    })
                    .await?;
                self.dispatch_remote_with_steer_restore(
                    id,
                    message_id,
                    &process,
                    true,
                    authorization,
                    false,
                    Some(prev_steer),
                )
                .await
            }
            CommandAction::Queue(q) if c.shared => {
                self.edit_remote_queue(id, q.as_str(), payload, authorization)
                    .await
            }
            CommandAction::WarmSession => {
                authorization.check().await?;
                self.warm_session(id, &c, authorization).await
            }
            CommandAction::Stop => {
                authorization.check().await?;
                self.change(|saved| {
                    saved
                        .conversations
                        .get_mut(id)
                        .context("Claude 会话不存在")?
                        .remote_queue
                        .pause();
                    Ok(())
                })
                .await?;
                publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
                // 远程队列空闲时只暂停待发内容；不能把已完成回复改成“已停止”，也不向空闲 CLI 发送按键。
                if c.shared
                    && !c.active()
                    && c.native_status["tempo"] == "idle"
                    && c.native_status["needs"].is_null()
                {
                    return self.queue(id).await;
                }
                let mut forced = false;
                if let Some(process) = self.processes.lock().await.get(id).cloned() {
                    self.change(|saved| {
                        if let Some(turn) = saved
                            .conversations
                            .get_mut(id)
                            .and_then(|c| c.turns.last_mut())
                            .filter(|t| t["status"] == "inProgress")
                        {
                            elves_protocol_types::TurnMut::new(turn).set_stop_requested(true);
                        }
                        Ok(())
                    })
                    .await?;
                    let reply = process
                        .control(json!({"subtype":"interrupt"}), Some(authorization))
                        .await?;
                    // 原生 CLI 一直没有响应停止请求时，对端已强制结束它的进程（见 peer.rs 的 interrupt）；
                    // 带回给网页，让用户知道这次停止是强制的，而不是静默成功。
                    forced = reply["forced"] == true;
                } else {
                    self.finish(id, None, true, None).await?;
                }
                // 停止回执只确认请求已接受；等待原轮次的 result，避免迟到结果结束下一轮。
                Ok(json!({"ok":true,"threadId":id,"forced":forced}))
            }
            // 与发送、编辑共用上面取得的会话锁，关闭期间不会有新的写入同时进行。
            CommandAction::ReleaseExternalHolders => {
                self.release_external_holders(&c, authorization).await
            }
            CommandAction::Approve | CommandAction::Answer => {
                self.respond(id, payload, authorization).await
            }
            CommandAction::DeleteThread => {
                self.delete_permanently(&c, payload, authorization).await
            }
            CommandAction::MarkRead
            | CommandAction::MarkUnread
            | CommandAction::PinThread
            | CommandAction::Rename => {
                self.change_metadata(cmd.as_str(), id, payload, authorization)
                    .await
            }
            // 非共享会话的队列动作及 Claude 尚未适配的写动作显式拒绝。
            CommandAction::SteerQueued
            | CommandAction::Queue(_)
            | CommandAction::RetryTurn
            | CommandAction::Create
            | CommandAction::ForkThread
            | CommandAction::CreateSideThread
            | CommandAction::CloseSideThread
            | CommandAction::PersistSideThread
            | CommandAction::PinProject
            | CommandAction::Sort
            | CommandAction::SetPermissions
            | CommandAction::SetFast => Err(error(409, "此功能尚未适配 Claude 会话")),
        }
    }

    /// 跨后端统一会话预热：新建 Claude 会话受目录信任确认与独立目录约束，静默跳过。
    pub(crate) async fn warm_target_in(
        &self,
        config: &WslConfig,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(self.accepting(), "远程服务正在关闭，Claude 操作尚未派发");
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        authorization.check().await?;
        let inst_id = config.instance_id();
        Ok(crate::session_warm::WarmOutcome::skipped(
            crate::session_warm::WarmSkipReason::Unsupported,
        )
        .into_json(None, Some(&inst_id)))
    }

    /// 用户要求缩短首条消息的等待（CLI 冷启动实测 6–29 秒）：网页输入框开始输入时提前启动 CLI。
    /// 遵循 `session_warm` 跨后端统一契约：只对已有原生会话、当前空闲、没有被别的应用持有的共享会话生效；
    /// 任何一项不满足、或启动失败都静默跳过，不报错也不影响之后的发送（发送时会照常启动并再次核对占用）。
    /// 预热的 CLI 没有被使用时按 `session_warm::WARM_IDLE_RECLAIM`（2 分钟）收回。
    pub(super) async fn warm_session(
        self: &Arc<Self>,
        id: &str,
        c: &Conversation,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use crate::session_warm::{WarmOutcome, WarmSkipReason};

        let inst_id = c.config.instance_id();
        let respond = |outcome: WarmOutcome| outcome.into_json(Some(id), Some(&inst_id));
        if !c.shared || !c.resumed || c.deleted || c.active() {
            return Ok(respond(WarmOutcome::skipped(WarmSkipReason::NotIdle)));
        }
        // 核对不了占用（WSL 暂时不可用）和确实被占用一样跳过，不去抢别的应用正在使用的会话。
        match self.external_holders(c).await {
            Ok(holders) if holders.is_empty() => {}
            Ok(_) => return Ok(respond(WarmOutcome::skipped(WarmSkipReason::HeldElsewhere))),
            Err(_) => return Ok(respond(WarmOutcome::skipped(WarmSkipReason::Unavailable))),
        }
        let existing = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|process| process.channel.live.load(Ordering::Acquire))
            .cloned();
        let process = match existing {
            Some(process) => process,
            None => {
                let Ok(process) = self.spawn(c).await else {
                    return Ok(respond(WarmOutcome::skipped(WarmSkipReason::Unavailable)));
                };
                self.processes
                    .lock()
                    .await
                    .insert(id.into(), process.clone());
                process
            }
        };
        match process
            .control(json!({"subtype":"shared_warm"}), Some(authorization))
            .await
        {
            Ok(reply) if reply["warm"] == true => Ok(respond(WarmOutcome::warmed())),
            Ok(_) => Ok(respond(WarmOutcome::already_warm())),
            Err(_) => Ok(respond(WarmOutcome::skipped(WarmSkipReason::Unavailable))),
        }
    }

    pub(super) async fn conversation_exists(&self, id: &str) -> anyhow::Result<()> {
        self.saved
            .read_snapshot()
            .get(id)
            .filter(|c| !c.deleted)
            .map(|_| ())
            .ok_or_else(|| error(404, "Claude 会话不存在或已删除"))
    }

    fn ensure_mark_unread_eligible(
        c: &Conversation,
        has_pending_requests: bool,
    ) -> anyhow::Result<()> {
        let waiting = has_pending_requests
            || c.is_waiting_interaction()
            || (c.shared && c.native_status["sessionStatus"] == "waiting");
        crate::session_command_guard::check_mark_unread_eligibility(false, c.active(), waiting)
    }

    /// 已读、标未读、置顶、重命名、删除：只修改会话记录。元数据四项不取会话锁（见 `command`），删除仍在会话锁内。
    pub(super) async fn change_metadata(
        &self,
        action: &str,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        authorization.check().await?;
        // 严守锁序：先在任何 saved 写锁前读取待处理审批/问答请求表，防止持 saved 锁再取 requests 锁。
        let has_pending_requests = if action == "markUnread" {
            self.requests
                .lock()
                .await
                .get(id)
                .is_some_and(|map| !map.is_empty())
        } else {
            false
        };
        if let Some(response) = crate::session_command_guard::try_metadata_read_fast_path(
            action,
            id,
            || {
                let conversations = self.saved.read_snapshot();
                let c = conversations
                    .get(id)
                    .filter(|c| !c.deleted)
                    .context("Claude 会话不存在")?;
                self.deletions
                    .barrier(&c.config.instance_id(), &c.native_id)?;
                Ok((
                    c.unread,
                    (action == "markUnread")
                        .then(|| Self::ensure_mark_unread_eligible(c, has_pending_requests)),
                ))
            },
            |eligible| async move { eligible.unwrap_or(Ok(())) },
        )
        .await?
        {
            return Ok(response);
        }
        let (_, changed) = self
            .change_if_changed(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .filter(|c| !c.deleted)
                    .context("Claude 会话不存在")?;
                // 元数据快路径不取会话锁，仍须在真正写入时复核删除保护。
                self.deletions
                    .barrier(&c.config.instance_id(), &c.native_id)?;
                match action {
                    "markRead" => {
                        // 写锁内二次复核未读态，防止并发 markRead 穿透无锁短路造成重复写盘与广播。
                        if !c.unread {
                            return Ok(((), false));
                        }
                        c.unread = false;
                    }
                    "markUnread" => {
                        Self::ensure_mark_unread_eligible(c, has_pending_requests)?;
                        if c.unread {
                            return Ok(((), false));
                        }
                        c.unread = true;
                    }
                    "pinThread" => c.pinned = payload["pinned"] == true,
                    "rename" => {
                        c.title =
                            crate::session_command_guard::validate_rename_title(&c.title, payload)?;
                    }
                    _ => unreachable!(),
                }
                Ok(((), true))
            })
            .await?;
        if changed && action == "markUnread" {
            // 严守 Claude 锁序（不持 saved 锁拿 requests 锁），写盘后二次复核待处理请求消除 TOCTOU；
            // 若期间新进入审批/问答请求，立即回滚 unread=false 并返回 409。
            let late_pending = self
                .requests
                .lock()
                .await
                .get(id)
                .is_some_and(|map| !map.is_empty());
            if late_pending {
                let _ = self
                    .change_if_changed(|saved| {
                        let Some(c) = saved.conversations.get_mut(id) else {
                            return Ok(((), false));
                        };
                        if !c.unread {
                            return Ok(((), false));
                        }
                        c.unread = false;
                        Ok(((), true))
                    })
                    .await;
                crate::session_command_guard::check_mark_unread_eligibility(false, false, true)?;
            }
        }
        if changed {
            let reason = crate::session_command_guard::metadata_sidebar_reason(action);
            self.publish(json!({
                "method": "remote/sidebarChanged",
                "params": {
                    "threadId": id,
                    "reason": reason
                }
            }));
        }
        Ok(json!({"ok":true,"threadId":id,"status":"ok","changed":changed}))
    }

    pub async fn permission_selection(
        &self,
        id: &str,
    ) -> anyhow::Result<Option<crate::permissions::Selection>> {
        let c = self.conversation(id).await?;
        Ok(c.permission_mode.map(|mode| crate::permissions::Selection {
            instance_id: c.config.instance_id(),
            mode,
            revision: c.permission_revision,
        }))
    }

    pub async fn set_permissions(
        self: &Arc<Self>,
        id: &str,
        mode: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(self.accepting(), "远程服务正在关闭，Claude 权限尚未修改");
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let _guard = lock.lock().await;
        let mut c = self.conversation(id).await?;
        let queued = c.has_queued_work();
        if queued || c.active() && !c.shared {
            // 用户要求执行中允许选择权限且不影响会话；旧 stdio 会话保留下一轮生效，
            // 共享 CLI 则交给连接端安全切换，遇到审批、草稿等交互时记录待生效，不停止任务。
            // 已有待发消息保留入队时的权限；新选择仅保存给后续新消息，不能被旧队列投递覆盖。
            let requested = if mode == "configured" {
                self.configured_claude_mode_for_instance(&c.config.instance_id())
                    .await?
            } else {
                mode.to_owned()
            };
            let supported = supported_permission_mode(&c.config, &requested).await?;
            let requested_native_mode = normalize_native_permission_mode(&supported);
            authorization.check().await?;
            c.permission_mode = Some(mode.to_owned());
            let revision = c
                .permission_revision
                .checked_add(1)
                .ok_or_else(|| error(409, "会话权限版本已达上限"))?;
            let reason = if queued { "queued" } else { "nextTurn" };
            let (pending, updated_settings) = self
                .change(|saved| {
                    let current = saved
                        .conversations
                        .get_mut(id)
                        .context("Claude 会话不存在")?;
                    current.permission_mode = Some(mode.to_owned());
                    current.permission_revision = revision;
                    let (pending, updated_settings) = record_deferred_permission_change(
                        &mut current.native_control,
                        &requested_native_mode,
                        reason,
                    );
                    Ok((pending, updated_settings))
                })
                .await?;
            let result = json!({"ok":true,"threadId":id,"instanceId":c.config.instance_id(),
                "permissionMode":mode,"permissionRevision":revision,
                "permissionPending":pending,
                "nativePermissionMode":updated_settings["permissionMode"],
                "nativeSettings":updated_settings,
                "appliesTo":if pending {"nextTurn"} else {"immediate"}});
            self.publish(json!({"method":"thread/settings/updated","params":result}));
            self.refresh_pending_approval_hints(id).await;
            return Ok(result);
        }
        let process = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|process| process.channel.live.load(Ordering::Acquire))
            .cloned();
        let process = match process {
            Some(process) => process,
            None => {
                c.permission_mode = Some(mode.to_owned());
                let process = self.spawn(&c).await?;
                self.processes
                    .lock()
                    .await
                    .insert(id.to_owned(), process.clone());
                process
            }
        };
        apply_permissions(
            &process,
            &mut c,
            &json!({"permissionMode":mode}),
            authorization,
        )
        .await?;
        let revision = c
            .permission_revision
            .checked_add(1)
            .ok_or_else(|| error(409, "会话权限版本已达上限"))?;
        let updated_settings = self
            .change(|saved| {
                let current = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                current.permission_mode = Some(mode.to_owned());
                current.permission_revision = revision;
                merge_native_permission_settings(
                    &mut current.native_control,
                    &c.native_control["settings"],
                );
                Ok(current.native_control["settings"].clone())
            })
            .await?;
        let pending = updated_settings["changes"]["permissionMode"]["state"] == "pending";
        let result = json!({"ok":true,"threadId":id,"instanceId":c.config.instance_id(),
            "permissionMode":mode,"permissionRevision":revision,
            "permissionPending":pending,
            "nativePermissionMode":updated_settings["permissionMode"],
            "nativeSettings":updated_settings,
            "appliesTo":if pending {"whenReady"} else {"immediate"}});
        self.publish(json!({"method":"thread/settings/updated","params":result}));
        self.refresh_pending_approval_hints(id).await;
        Ok(result)
    }

    /// 将生效后的模型、思考深度与权限模式回写至会话存储。
    ///
    /// CLI 可在网页切换模型期间继续产生消息；只更新设置字段，不能用旧快照覆盖实时历史。
    pub(super) async fn persist_conversation_model_settings(
        &self,
        id: &str,
        model: String,
        effort: String,
        permission_mode: Option<String>,
    ) -> anyhow::Result<()> {
        self.change(|saved| {
            let current = saved
                .conversations
                .get_mut(id)
                .context("Claude 会话不存在")?;
            current.model = model;
            current.effort = effort;
            current.permission_mode = permission_mode;
            Ok(())
        })
        .await
    }
}
