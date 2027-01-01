//! Antigravity 会话写命令分发与单会话执行上下文。
//!
//! 从 `antigravity/mod.rs` 机械拆出，不改变对外动作字符串、响应字段、错误码与广播事件；
//! 严格保持 `lifecycle_gate -> deletions.serial -> thread_lock -> discover:<inst_id> -> saved -> requests/runtimes` 锁序。

use super::*;
use crate::queue_input::publish_queue_changed;
use elves_protocol_types::action::{CommandAction, HarnessAction, QueueAction};

/// `Antigravity::command` 进入主分发后的单会话执行上下文。
/// 锁获取顺序为 `lifecycle_gate -> deletions.serial -> thread_lock`；
/// Rust 结构体按字段声明正序 drop，因此字段必须按 `thread_guard -> _deletion_serial -> lifecycle`
/// 排列，确保自动释锁顺序与原函数局部变量 LIFO 释放完全一致。
struct CommandCtx<'a> {
    id: &'a str,
    payload: &'a Value,
    authorization: &'a HarnessAuthorization,
    conversation: Conversation,
    thread_guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    _deletion_serial: Option<tokio::sync::MutexGuard<'a, ()>>,
    lifecycle: Option<tokio::sync::RwLockReadGuard<'a, ()>>,
}

impl<'a> CommandCtx<'a> {
    /// 供 `steerQueued` 按值移交两把锁给 `deliver_queued`。
    fn into_turn_locks(
        mut self,
    ) -> (
        tokio::sync::OwnedMutexGuard<()>,
        tokio::sync::RwLockReadGuard<'a, ()>,
    ) {
        (
            self.thread_guard
                .take()
                .expect("CommandCtx 必须持有 thread_guard"),
            self.lifecycle
                .take()
                .expect("CommandCtx 必须持有 lifecycle"),
        )
    }

    /// 供 `send` 在 pre-commit 409 回滚落盘后、`queue_changed` 广播前显式提前释锁。
    fn release_turn_locks(&mut self) {
        self.thread_guard.take();
        self.lifecycle.take();
    }
}

struct PreparedEditMessage {
    target_idx: usize,
    original_text: String,
    edited_payload: Value,
    dispatch_payload: Value,
    active_goal: Option<Value>,
}

impl Antigravity {
    pub(crate) async fn command(
        self: &Arc<Self>,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.command_inner(
            HarnessAction::parse(action).as_command(),
            payload,
            authorization,
        )
        .await
    }

    pub(crate) async fn command_action(
        self: &Arc<Self>,
        action: CommandAction,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.command_inner(Some(action), payload, authorization)
            .await
    }

    async fn command_inner(
        self: &Arc<Self>,
        action: Option<CommandAction>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let gate = crate::session_command_guard::enter_command_gate(
            &crate::session_command_guard::CommandGuardSpec {
                missing_id_message: "缺少 Antigravity 会话 ID",
                closing_message: "远程服务正在关闭，Antigravity 操作尚未派发",
                storage_failed_message: "Antigravity 业务数据保存失败，已暂停新操作；请检查磁盘后退出并重新启动 Elves",
            },
            action,
            payload,
            authorization,
            self.storage_failed.load(Ordering::Acquire),
            &self.lifecycle_gate,
            || self.is_accepting(),
            &self.deletions.serial,
        )
        .await?;
        let id = gate.id;
        let _deletion_serial = gate.deletion_serial;
        let lifecycle = gate.lifecycle;

        if action == Some(CommandAction::DeleteThread)
            && let Some(record) = self.deletions.get(id)
        {
            return self.reconcile_deletion(record).await;
        }
        if action != Some(CommandAction::CloseSideThread) {
            self.check_permanent_deletion(id).await?;
        }
        // 用户拍板（R26-Q3）：与 Claude 对齐，拒绝显式跨后端 payload["backend"] 的写请求。
        crate::session_command_guard::reject_mismatched_payload_backend(
            payload,
            "antigravity",
            "已创建的 Antigravity 会话不能切换后端",
            || async {
                self.conversation(id).await?;
                Ok(())
            },
        )
        .await?;
        if let Some(cmd) = action
            && cmd.is_metadata()
        {
            return self.change_metadata(cmd.as_str(), id, payload).await;
        }
        // 允许父会话执行中并发创建侧边会话：不抢父会话的发送写锁，仅在 create_side_thread 内按需持 discover 锁。
        if action == Some(CommandAction::CreateSideThread) {
            if let Ok(parent) = self.conversation(id).await
                && !parent.config.is_local()
            {
                crate::wsl_gateway::record_foreground_activity(&parent.config.distribution);
            }
            return self.create_side_thread(id, payload, authorization).await;
        }
        // 跨后端统一会话预热：在获取会话写锁之前执行，只预热共享 `AcpHost`（经 `AcpPool::starting` singleflight 去重），
        // 绝不阻塞同会话的发送/改名/删会话等写操作，且外部占用探测异常时静默跳过不抛错。
        if action == Some(CommandAction::WarmSession) {
            if let Ok(conv) = self.conversation(id).await
                && !conv.config.is_local()
            {
                crate::wsl_gateway::record_foreground_activity(&conv.config.distribution);
            }
            return self
                .warm_session_for_thread(id, payload, authorization)
                .await;
        }

        let lock = self.lock(id).await;
        let thread_guard = {
            let _stage = crate::send_timing::stage("agyLockWaitMs");
            lock.lock_owned().await
        };
        if action == Some(CommandAction::CloseSideThread) {
            return self.close_side_thread(id, payload).await;
        }
        if action == Some(CommandAction::PersistSideThread) {
            return self.persist_side_thread(id, payload).await;
        }
        let mut c = self.conversation(id).await?;
        if let Some(reason) = c.side.as_ref().and_then(|s| s.readonly_reason())
            && !matches!(
                action,
                Some(
                    CommandAction::Stop
                        | CommandAction::Queue(QueueAction::Remove)
                        | CommandAction::DeleteThread
                )
            )
        {
            return Err(error(409, reason));
        }
        crate::send_timing::set_instance_id(&c.config.instance_id());
        // 若该会话正被 Antigravity App 或外部 agy CLI 占用，禁止 Harness 发起任何发送/压缩/目标/编辑/权限/删除写操作。
        // updateGoal 已按方案 A 固定返回 409 拒绝，无需先触发外部占用探测。
        if matches!(
            action,
            Some(
                CommandAction::Send
                    | CommandAction::SteerQueued
                    | CommandAction::Compact
                    | CommandAction::SetGoal
                    | CommandAction::EditMessage
                    | CommandAction::SetPermissions
                    | CommandAction::ForkThread
                    | CommandAction::DeleteThread
            )
        ) {
            // 外部占用探测（尤其 WSL 下）可能耗时数百 ms；完成后立即重读最新内存态，避免沿用过期 active() 快照。
            c = crate::session_command_guard::probe_external_occupancy_and_reload(
                "agyExternalOccupiedCheckMs",
                self.ensure_not_externally_occupied(&c),
                self.conversation(id),
            )
            .await?;
        }

        let Some(cmd) = action else {
            return Err(error(409, "此操作暂不支持 Antigravity 会话"));
        };

        // OPT-046（MUST-2）：Antigravity 主动前台会话入口（含复用已存活热宿主、审批/提问回复、引导与队列编辑）
        // 统一刷新发行版前台活跃时钟，避免宿主退出后因 idle_duration 回退至进程启动时间而提前误停 60s 额度探测。
        if !c.config.is_local()
            && matches!(
                cmd,
                CommandAction::Send
                    | CommandAction::SteerQueued
                    | CommandAction::Queue(_)
                    | CommandAction::SetGoal
                    | CommandAction::EditMessage
                    | CommandAction::SetPermissions
                    | CommandAction::Stop
                    | CommandAction::Approve
                    | CommandAction::Answer
                    | CommandAction::ForkThread
                    | CommandAction::Compact
            )
        {
            crate::wsl_gateway::record_foreground_activity(&c.config.distribution);
        }

        let ctx = CommandCtx {
            id,
            payload,
            authorization,
            conversation: c,
            thread_guard: Some(thread_guard),
            _deletion_serial,
            lifecycle: Some(lifecycle),
        };

        // 穷尽匹配全部 CommandAction（禁止 `_ =>` 通配臂），确保新增写动作时三后端同步受编译器检查。
        match cmd {
            CommandAction::Send => self.cmd_send(ctx).await,
            CommandAction::SteerQueued => self.cmd_steer_queued(ctx).await,
            CommandAction::Queue(queue_action) => self.cmd_edit_queue(queue_action, &ctx).await,
            CommandAction::SetGoal => self.cmd_set_goal(ctx).await,
            CommandAction::UpdateGoal => {
                // 用户确认方案 A（2026-12-01）：官方 agy acp 仅支持 `/goal <objective>`，不提供目标编辑/暂停/恢复/清除接口。
                Err(error(409, AGY_GOAL_UPDATE_UNSUPPORTED_MSG))
            }
            CommandAction::EditMessage => self.cmd_edit_message(ctx).await,
            CommandAction::SetPermissions => self.cmd_set_permissions(&ctx).await,
            CommandAction::Stop => self.cmd_stop(&ctx).await,
            CommandAction::Approve | CommandAction::Answer => {
                self.cmd_respond_pending(cmd.as_str(), &ctx).await
            }
            CommandAction::ForkThread => {
                self.fork_thread(ctx.id, ctx.payload, ctx.authorization)
                    .await
            }
            CommandAction::DeleteThread => {
                self.delete_permanently(&ctx.conversation, ctx.payload, ctx.authorization)
                    .await
            }
            CommandAction::WarmSession => {
                self.warm_session_for_thread(ctx.id, ctx.payload, ctx.authorization)
                    .await
            }
            CommandAction::Compact => self.cmd_compact(&ctx).await,
            // 前置已短路或 Antigravity 不支持的动作显式列明。
            CommandAction::RetryTurn
            | CommandAction::Create
            | CommandAction::CreateSideThread
            | CommandAction::CloseSideThread
            | CommandAction::PersistSideThread
            | CommandAction::MarkRead
            | CommandAction::MarkUnread
            | CommandAction::PinThread
            | CommandAction::Rename
            | CommandAction::PinProject
            | CommandAction::Sort
            | CommandAction::SetFast
            | CommandAction::StopBackgroundTask
            | CommandAction::ReleaseExternalHolders => {
                Err(error(409, "此操作暂不支持 Antigravity 会话"))
            }
        }
    }

    async fn cmd_send(self: &Arc<Self>, mut ctx: CommandCtx<'_>) -> anyhow::Result<Value> {
        let id = ctx.id;
        let payload = ctx.payload;
        // 用户确认方案 A（2026-12-01）：拦截发往 agy 的非法 /goal 控制子命令，避免被当成新目标执行。
        let parsed_goal = match parse_antigravity_goal_prompt(payload) {
            Some(AgyGoalCommand::UnsupportedControl) => {
                return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
            }
            other => other,
        };
        // 临时侧边不支持目标模式（对齐 Codex 规范），直接拒绝 `/goal <目标>`。
        if ctx.conversation.side_ephemeral() == Some(true) && parsed_goal.is_some() {
            return Err(error(409, "临时侧边会话不支持目标模式"));
        }
        let want_steer =
            payload["sendMode"] == "steer" && payload["queueOnly"] != true && parsed_goal.is_none();
        // 仅在 saved 锁内明确确认当前会话正在执行时允许入队或按 sendMode 直接引导；空闲时直接通过 ACP 发送。
        if let Some(handled) = self
            .handle_active_send_if_needed(
                id,
                payload,
                want_steer,
                &mut ctx.thread_guard,
                &mut ctx.lifecycle,
            )
            .await?
        {
            return Ok(handled);
        }
        // 空闲会话续发前先同步本地转录，防止外部命令行续聊产生的新轮次被夹在中间而无法追回。
        self.sync_local_transcript_before_write(id).await;
        if let Some(handled) = self
            .handle_active_send_if_needed(
                id,
                payload,
                want_steer,
                &mut ctx.thread_guard,
                &mut ctx.lifecycle,
            )
            .await?
        {
            return Ok(handled);
        }
        let mut c = self.conversation(id).await?;
        let active_goal = self.resolve_active_turn_goal(&c, parsed_goal).await;
        let prev_opts = ConversationOptionsSnapshot::capture(&c);
        // 侧边会话继承并锁定父会话权限，严禁由客户端 send 载荷覆盖权限模式。
        let send_options_payload = prepare_turn_options_payload(&mut c, payload);
        let (runtime, _) = self.ensure_runtime(&c, false).await?;
        // ensure_runtime 期间若存活 ACP 刚被原生异步唤醒，提前转向入队/引导而不篡改运行中会话的模型/权限配置。
        if let Some(handled) = self
            .handle_active_send_if_needed(
                id,
                payload,
                want_steer,
                &mut ctx.thread_guard,
                &mut ctx.lifecycle,
            )
            .await?
        {
            return Ok(handled);
        }
        self.apply_acp_options_or_evict(id, &runtime, &mut c, &send_options_payload)
            .await?;
        crate::send_timing::set_model_and_effort(&c.model, &c.effort, c.permission_mode.as_deref());
        let (queued_mid_flight, prev_queue_before_unpause) = {
            let _stage = crate::send_timing::stage("agyPersistOptionsMs");
            let mut saved = self.saved.lock().await;
            if let Some(conv) = saved.conversations.get_mut(id) {
                if conv.active() {
                    let msg = conv
                        .remote_queue
                        .enqueue_checked_unpausing(send_options_payload.clone(), now_ms())?;
                    self.persist_locked(&mut saved, None).await?;
                    (Some(msg), None)
                } else {
                    let prev_queue = conv.remote_queue.paused.then(|| conv.remote_queue.clone());
                    ConversationOptionsSnapshot::copy_into(&c, conv);
                    if conv.remote_queue.paused {
                        // 直接发送新消息只解除全局暂停标志，先前因失败暂停的旧排队消息及进行中编辑原件仍保持系统 paused 等待人工核对。
                        conv.remote_queue.freeze_pending_if_paused();
                        conv.remote_queue.paused = false;
                    }
                    self.persist_locked(&mut saved, None).await?;
                    (None, prev_queue)
                }
            } else {
                (None, None)
            }
        };
        if let Some(msg) = queued_mid_flight {
            // 刚在 apply_acp_options 改过存活连接选项但转入排队时，尽力恢复原模型/权限避免运行中会话配置分裂。
            prev_opts.restore_acp(&runtime, &c).await;
            return self
                .build_queued_steering_fallback_response(
                    id,
                    &msg,
                    want_steer,
                    "当前任务状态变化，消息已加入排队",
                )
                .await;
        }
        let dispatch_payload = if active_goal.is_some() {
            normalize_leading_goal_prompt_payload(payload)
        } else {
            payload.clone()
        };
        match self
            .dispatch_turn_releasing(
                id,
                &runtime,
                &dispatch_payload,
                active_goal,
                &mut ctx.thread_guard,
                &mut ctx.lifecycle,
            )
            .await
        {
            Ok(sent) => Ok(sent),
            Err(err) => {
                if is_pre_commit_409(ctx.thread_guard.is_some(), &err) {
                    prev_opts.restore_acp(&runtime, &c).await;
                    let (queued_after_409, restored_queue) = {
                        let mut saved = self.saved.lock().await;
                        if let Some(conv) = saved.conversations.get_mut(id) {
                            prev_opts.restore_to(conv);
                            let mut restored_queue = false;
                            if let Some(prev_queue) = prev_queue_before_unpause
                                && !conv.remote_queue.paused
                            {
                                conv.remote_queue = prev_queue;
                                restored_queue = true;
                            }
                            if conv.active() {
                                let msg = conv.remote_queue.enqueue_checked_unpausing(
                                    send_options_payload.clone(),
                                    now_ms(),
                                )?;
                                self.persist_locked(&mut saved, None).await?;
                                (Some(msg), false)
                            } else {
                                let _ = self.persist_locked(&mut saved, None).await;
                                (None, restored_queue)
                            }
                        } else {
                            (None, false)
                        }
                    };
                    ctx.release_turn_locks();
                    if let Some(msg) = queued_after_409 {
                        return self
                            .build_queued_steering_fallback_response(
                                id,
                                &msg,
                                want_steer,
                                "当前会话已进入执行中，消息已加入排队",
                            )
                            .await;
                    }
                    if restored_queue {
                        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
                    }
                }
                Err(err)
            }
        }
    }

    async fn cmd_steer_queued(self: &Arc<Self>, ctx: CommandCtx<'_>) -> anyhow::Result<Value> {
        let id = ctx.id;
        let message_id = ctx.payload["messageId"]
            .as_str()
            .context("缺少队列消息标识")?;
        let msg = ctx.conversation.remote_queue.ready_by_id(message_id)?;
        let (thread_guard, lifecycle) = ctx.into_turn_locks();
        self.deliver_queued(id, msg, true, thread_guard, lifecycle)
            .await
    }

    async fn cmd_edit_queue(
        &self,
        action: QueueAction,
        ctx: &CommandCtx<'_>,
    ) -> anyhow::Result<Value> {
        let id = ctx.id;
        let payload = ctx.payload;
        match action {
            QueueAction::Remove => {
                let message_id = payload["messageId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| error(400, "缺少 messageId"))?;
                let confirmed = payload["confirmed"] == true;
                let return_draft = payload["returnDraft"] == true;
                let prepared_draft = if return_draft {
                    let (target_payload, expected_at) = {
                        let saved = self.saved.lock().await;
                        let conv = saved
                            .conversations
                            .get(id)
                            .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                        let msg = conv
                            .remote_queue
                            .messages
                            .iter()
                            .find(|m| !m.direct && m.id == message_id)
                            .ok_or_else(|| error(409, "队列消息已变化"))?;
                        crate::queue_edit::validate_return_draft_preflight(msg, payload)?;
                        (msg.payload.clone(), msg.created_at)
                    };
                    Some(
                        crate::queue_edit::restage_return_draft(
                            self.directory.clone(),
                            ctx.authorization,
                            target_payload,
                            expected_at,
                        )
                        .await?,
                    )
                } else {
                    None
                };
                let commit_result: anyhow::Result<Vec<String>> = async {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    let mut after_ids = Vec::new();
                    if let Some((_, expected_at, expected_payload)) = &prepared_draft {
                        let msg = conv
                            .remote_queue
                            .messages
                            .iter()
                            .find(|m| !m.direct && m.id == message_id)
                            .ok_or_else(|| error(409, "队列消息已变化"))?;
                        crate::queue_edit::validate_return_draft_commit(
                            msg,
                            *expected_at,
                            expected_payload,
                        )?;
                        // 用户要求（2026-12-10）：取回为普通草稿时原子记录后续可见排队项 ID，供重新入队插回原位。
                        after_ids = conv.remote_queue.visible_ids_after(message_id);
                        conv.remote_queue.remove(message_id)?;
                    } else if confirmed {
                        conv.remote_queue.remove_confirmed_unknown(message_id)?;
                    } else {
                        conv.remote_queue.remove(message_id)?;
                    }
                    self.persist_locked(&mut saved, None).await?;
                    Ok(after_ids)
                }
                .await;
                let after_ids = match commit_result {
                    Ok(ids) => ids,
                    Err(err) => {
                        if let Some((restaged, _, _)) = &prepared_draft {
                            restaged.cleanup_orphans();
                        }
                        return Err(err);
                    }
                };
                publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
                let mut view = self.queue(id).await?;
                view["messageId"] = json!(message_id);
                if let Some((restaged, _, _)) = prepared_draft {
                    view["draft"] = restaged.draft;
                    // 队尾同样显式返回空数组，确保前端能明确区分服务端权威空锚点与旧服务缺省。
                    view["queueInsertBeforeIds"] = json!(after_ids);
                }
                Ok(view)
            }
            QueueAction::Pause => self.toggle_queue_item_pause(id, payload, true).await,
            QueueAction::Resume => self.toggle_queue_item_pause(id, payload, false).await,
            QueueAction::Reorder => {
                let ids: Vec<String> = payload["messageIds"]
                    .as_array()
                    .ok_or_else(|| error(400, "缺少排序列表"))?
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                let expected: Option<Vec<String>> =
                    payload["expectedMessageIds"].as_array().map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    });
                {
                    let mut saved = self.saved.lock().await;
                    let conv = saved
                        .conversations
                        .get_mut(id)
                        .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
                    conv.remote_queue
                        .reorder_with_expected(expected.as_deref(), &ids)?;
                    self.persist_locked(&mut saved, None).await?;
                }
                publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
                self.queue(id).await
            }
            QueueAction::BeginEdit => {
                let message_id = payload["messageId"].as_str().context("缺少消息 ID")?;
                let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
                self.apply_queue_edit_op(id, Some(message_id), |conv| {
                    Ok(crate::queue_edit::begin_edit(
                        &mut conv.remote_queue,
                        "",
                        message_id,
                        edit_id,
                        payload,
                    )?)
                })
                .await
            }
            QueueAction::Edit => {
                match parse_antigravity_goal_prompt(payload) {
                    Some(AgyGoalCommand::UnsupportedControl) => {
                        return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
                    }
                    Some(AgyGoalCommand::Set(_))
                        if ctx.conversation.side_ephemeral() == Some(true) =>
                    {
                        return Err(error(409, "临时侧边会话不支持目标模式"));
                    }
                    _ => {}
                }
                let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
                self.apply_queue_edit_op(id, None, |conv| {
                    crate::queue_edit::commit_edit(&mut conv.remote_queue, "", edit_id, payload)
                })
                .await
            }
            QueueAction::CancelEdit => {
                let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
                self.apply_queue_edit_op(id, None, |conv| {
                    Ok(crate::queue_edit::cancel_edit(
                        &mut conv.remote_queue,
                        "",
                        edit_id,
                        payload,
                    )?)
                })
                .await
            }
            QueueAction::DismissEdit => {
                let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
                let confirmed = payload["confirmed"] == true;
                self.apply_queue_edit_op(id, None, |conv| {
                    Ok(crate::queue_edit::dismiss_edit(
                        &mut conv.remote_queue,
                        "",
                        edit_id,
                        confirmed,
                    )?)
                })
                .await
            }
        }
    }

    async fn apply_queue_edit_op<F>(
        &self,
        id: &str,
        message_id: Option<&str>,
        op: F,
    ) -> anyhow::Result<Value>
    where
        F: FnOnce(&mut Conversation) -> anyhow::Result<crate::queue_edit::QueueEditOutcome>,
    {
        let (result, mutated) = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            let outcome = op(conv)?;
            let mut response = conv.remote_queue.snapshot(id, &self.epoch);
            if let (Some(dst), Some(src)) = (response.as_object_mut(), outcome.response.as_object())
            {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            if let Some(mid) = message_id {
                response["messageId"] = json!(mid);
            }
            if outcome.mutated {
                self.persist_locked(&mut saved, None).await?;
            }
            (response, outcome.mutated)
        };
        if mutated {
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        }
        Ok(result)
    }

    async fn cmd_set_goal(self: &Arc<Self>, mut ctx: CommandCtx<'_>) -> anyhow::Result<Value> {
        let id = ctx.id;
        let payload = ctx.payload;
        let mut c = ctx.conversation;
        if c.side_ephemeral() == Some(true) {
            return Err(error(409, "临时侧边会话不支持目标模式"));
        }
        if c.active() || c.compacting() {
            return Err(error(409, "请等待 Antigravity 结束当前执行后再创建目标"));
        }
        if !self
            .native_goal_supported(&c.config, &c.cwd, c.supports_native_goal)
            .await
        {
            return Err(error(409, AGY_GOAL_UNAVAILABLE_MSG));
        }
        let (objective, goal_prompt) = extract_antigravity_goal_input(payload)?;
        let now = now_ms();
        let goal = build_antigravity_turn_goal(&objective, now);
        // 空闲会话续发前先同步本地转录，防止外部命令行续聊产生的新轮次被夹在中间而无法追回。
        self.sync_local_transcript_before_write(id).await;
        c = self.conversation(id).await?;
        if c.active() || c.compacting() {
            return Err(error(409, "请等待 Antigravity 结束当前执行后再创建目标"));
        }
        let prev_opts = ConversationOptionsSnapshot::capture(&c);
        let goal_options_payload = prepare_turn_options_payload(&mut c, payload);
        let (runtime, _) = self.ensure_runtime(&c, false).await?;
        if self.conversation(id).await?.active() {
            return Err(error(409, "请等待 Antigravity 结束当前执行后再创建目标"));
        }
        self.apply_acp_options_or_evict(id, &runtime, &mut c, &goal_options_payload)
            .await?;
        let became_active_for_goal = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            if conv.active() || conv.compacting() {
                true
            } else {
                ConversationOptionsSnapshot::copy_into(&c, conv);
                self.persist_locked(&mut saved, None).await?;
                false
            }
        };
        if became_active_for_goal {
            prev_opts.restore_acp(&runtime, &c).await;
            return Err(error(409, "请等待 Antigravity 结束当前执行后再创建目标"));
        }
        let mut goal_payload = payload.clone();
        // 用户确认方案 A（2026-12-01）：原文透传 `/goal <objective>` 交给 agy 原生目标机制执行。
        goal_payload["prompt"] = json!(goal_prompt);
        let mut sent = match self
            .dispatch_turn_releasing(
                id,
                &runtime,
                &goal_payload,
                Some(goal),
                &mut ctx.thread_guard,
                &mut ctx.lifecycle,
            )
            .await
        {
            Ok(sent) => sent,
            Err(err) => {
                if is_pre_commit_409(ctx.thread_guard.is_some(), &err) {
                    prev_opts.restore_acp(&runtime, &c).await;
                    let mut saved = self.saved.lock().await;
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        prev_opts.restore_to(conv);
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                }
                return Err(err);
            }
        };
        sent["goal"] = self.live_turn_goal(id, sent["turnId"].as_str()).await;
        sent["goalSubmission"] = json!({
            "action": "setGoal",
            "threadId": id,
            "phase": "complete",
            "firstTurnAccepted": true,
            "goalSet": "succeeded",
        });
        Ok(sent)
    }

    async fn cmd_edit_message(self: &Arc<Self>, mut ctx: CommandCtx<'_>) -> anyhow::Result<Value> {
        let id = ctx.id;
        let payload = ctx.payload;
        let mut c = ctx.conversation;
        let prepare_started = std::time::Instant::now();
        let prepared = self.prepare_edit_message(id, payload, &mut c).await?;
        let prepare_elapsed = prepare_started.elapsed();

        // 遵守 `lifecycle_gate -> thread_lock -> discover:<inst_id>` 严格锁序：
        // 优雅关闭自身持有的空闲 ACP 连接后，再做一次无豁免 Fail-Closed 外部占用复核，确认无外部客户端持有句柄后才执行 `/rewind`。
        let discover_lock_started = std::time::Instant::now();
        let discovery_gate = self
            .lock(&format!("discover:{}", c.config.instance_id()))
            .await;
        let discovery_guard = discovery_gate.lock().await;
        let discover_lock_elapsed = discover_lock_started.elapsed();
        self.publish(json!({
            "method": "thread/editProgress",
            "params": { "threadId": id, "stage": "rewinding" }
        }));
        let close_runtime_started = std::time::Instant::now();
        self.close_idle_runtime_for_maintenance(id, &c.native_id)
            .await?;
        let close_runtime_elapsed = close_runtime_started.elapsed();
        let occupancy_check_started = std::time::Instant::now();
        self.ensure_maintenance_unoccupied(None, &c.config, &c.native_id, "目标会话")
            .await?;
        let occupancy_check_elapsed = occupancy_check_started.elapsed();
        // 贯穿 `/rewind`、历史落盘、广播 `remote/threadReverted` 直至新 ACP 宿主接管入表期间持续持有本会话托管租约，
        // 消除 `rewind_lease` 释放与 `ensure_runtime_inner` 之间的无租约空窗，避免桌面端等并发 `detail`/`history`/`sidebar`
        // 在重连瞬间落盘探测旧 `Draining` 宿主残留句柄。
        let edit_lease = self.acquire_owned_session_lease(
            &c.config.instance_id(),
            &c.native_id,
            Some(id),
            "edit_rewind",
        );

        let before_transcript_len = self.probe_transcript_file_len(&c).await;
        rewind_tui::log_rewind_preflight(
            &c.config,
            id,
            &c.native_id,
            prepare_elapsed,
            discover_lock_elapsed,
            close_runtime_elapsed,
            occupancy_check_elapsed,
            before_transcript_len,
            &prepared.original_text,
        );
        // 用户要求（2026-12-03 & 2026-12-24）优化 Antigravity 历史编辑响应速度：
        // 若编辑框打开期间的统一预热（或同项目其他会话）已在 `AcpPool` 备好未加载过本 `native_id` 的干净宿主
        // （或同分组 singleflight 正在启动中），跳过冗余的 `prewarm_acp_client` 避免多起 350MB 进程并彻底规避
        // ConPTY 句柄并发竞争；否则照常在 `openpty` 就绪后与 `/rewind` TUI 并行拉起新 ACP 宿主兜底。
        let will_clear_to_new = prepared.target_idx == 0;
        let reuse_clean_pool_host = self.has_clean_host_for_edit(&c, will_clear_to_new).await;
        let (pty_ready_tx, pty_ready_rx) = tokio::sync::oneshot::channel();
        let mut prewarm_task = (!reuse_clean_pool_host).then(|| {
            AbortOnDrop::new(tokio::spawn({
                let service = self.clone();
                let prewarm_conv = c.clone();
                async move {
                    run_prewarm_after_pty_ready(pty_ready_rx, || async move {
                        service
                            .prewarm_acp_client(&prewarm_conv, will_clear_to_new)
                            .await
                    })
                    .await
                }
            }))
        });
        let rewind_spec = c.build_rewind_target_spec(prepared.target_idx, &prepared.original_text);
        let outcome = match self
            .rewind_target_via_tui(&c, &rewind_spec, pty_ready_tx)
            .await
        {
            Ok(outcome) => outcome,
            Err(err) => {
                if let Some(mut task) = prewarm_task.take()
                    && let Some(handle) = task.take()
                {
                    if handle.is_finished() {
                        if let Ok(Ok(prewarmed)) = handle.await {
                            prewarmed.bundle.client.close().await;
                        }
                    } else {
                        // AcpClient 子进程配置了 kill_on_drop(true)，中止任务会立即回收未绑定会话的空 ACP 进程。
                        handle.abort();
                    }
                }
                return Err(err);
            }
        };

        self.publish(json!({
            "method": "thread/editProgress",
            "params": { "threadId": id, "stage": "reconnecting" }
        }));
        let prewarmed = match prewarm_task.take().and_then(|mut task| task.take()) {
            Some(handle) => match handle.await {
                Ok(Ok(client)) => Some(client),
                Ok(Err(_)) | Err(_) => None,
            },
            None => None,
        };

        let runtime = match outcome {
            rewind_tui::RewindOutcome::RewoundInPlace => {
                self.apply_rewind_in_place(
                    id,
                    &mut c,
                    prepared.target_idx,
                    before_transcript_len,
                    &prepared.edited_payload,
                    prewarmed,
                    discovery_guard,
                    edit_lease,
                )
                .await?
            }
            rewind_tui::RewindOutcome::ClearedToNewSession => {
                self.apply_rewind_cleared_to_new_session(
                    id,
                    &mut c,
                    &prepared.edited_payload,
                    &prepared.dispatch_payload,
                    prewarmed,
                    discovery_guard,
                    edit_lease,
                )
                .await?
            }
        };

        self.publish(json!({
            "method": "thread/editProgress",
            "params": { "threadId": id, "stage": "sending" }
        }));
        let mut sent = self
            .dispatch_turn_releasing(
                id,
                &runtime,
                &prepared.dispatch_payload,
                prepared.active_goal,
                &mut ctx.thread_guard,
                &mut ctx.lifecycle,
            )
            .await?;
        sent["edited"] = json!(true);
        Ok(sent)
    }

    async fn prepare_edit_message(
        self: &Arc<Self>,
        id: &str,
        payload: &Value,
        c: &mut Conversation,
    ) -> anyhow::Result<PreparedEditMessage> {
        if c.is_side() {
            return Err(error(409, "侧边会话不支持编辑历史消息"));
        }
        // 用户要求（2026-12-02）：Antigravity 仅开放最后一条原始用户消息通过官方 `/rewind` 编辑，
        // 并连带回退本轮工作区已修改文件（由前端编辑框按钮行左侧明示）。
        let parsed_goal = match parse_antigravity_goal_prompt(payload) {
            Some(AgyGoalCommand::UnsupportedControl) => {
                return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
            }
            other => other,
        };
        // 用户要求（2026-12-09）：队列门控与 Claude 保持一致，允许带着已暂停/待发排队消息及取回草稿编辑，
        // 仅拦截发送中或送达未知（sending/unknown）消息以及待确认的审批/提问。
        self.ensure_idle_for_edit(id, c).await?;
        // 回退前强制校验并同步最新本地转录（Fail-Closed），避免外部新增轮次或未落盘轮次导致误回退上一轮。
        self.sync_local_transcript_strict_for_edit(id, c).await?;
        // 方案 B（2026-12-22）：若目标会话仍保留旧版“已结算同轮多条用户消息”，先幂等拆分为独立轮次并落盘。
        let _ = self.split_legacy_steered_turns_if_needed(id).await?;
        *c = self.conversation(id).await?;
        self.ensure_idle_for_edit(id, c).await?;
        if !c.edit_history_head.is_empty()
            && payload["historyHead"].as_str() != Some(c.edit_history_head.as_str())
        {
            return Err(error(409, "会话历史已变化，请取消后重新编辑。"));
        }
        let req_turn_id = payload["turnId"].as_str().unwrap_or("");
        let req_msg_id = payload["messageId"].as_str().unwrap_or("");
        let Some(target_idx) = c.editable_turn_target_at(req_turn_id, req_msg_id) else {
            let too_old = c
                .turns
                .iter()
                .position(|t| t["id"].as_str() == Some(req_turn_id))
                .is_some_and(|idx| {
                    idx.saturating_add(Conversation::MAX_EDITABLE_TURNS) < c.turns.len()
                });
            if too_old {
                return Err(error(
                    409,
                    format!(
                        "Antigravity 仅支持编辑最近 {} 条消息（避免终端回退面板翻页），请返回较新消息后重试。",
                        Conversation::MAX_EDITABLE_TURNS
                    ),
                ));
            }
            return Err(error(
                409,
                format!(
                    "当前仅支持编辑 Antigravity 空闲会话最近 {} 条合规的原始用户消息。",
                    Conversation::MAX_EDITABLE_TURNS
                ),
            ));
        };
        let original = c.turns[target_idx]["items"]
            .as_array()
            .and_then(|items| {
                items.iter().find(|item| {
                    item["type"] == "userMessage" && item["id"].as_str() == Some(req_msg_id)
                })
            })
            .ok_or_else(|| error(409, "会话历史已变化，请取消后重新编辑。"))?;
        let original_text = original["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|part| part["type"] == "text")
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let mut edited_payload =
            crate::input_files::retain_history_files(&self.directory, original, payload)?;
        // 始终清除客户端可能传入的内部键，仅允许由下方 `resolve_external_media` 经受控 `.user_uploaded/` 校验后写入。
        elves_protocol_types::PayloadMut::new(&mut edited_payload)
            .clear_agy_external_media_blocks();
        // 保留原消息附带媒体（含统一暂存 localImage、内联 image 与外部本地转录同步而来的图片/音频/视频/PDF；
        // 外部媒体无法安全还原时 Fail-Closed 拦截）。
        let mut preserved_images: Vec<Value> = original["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| match part["type"].as_str() {
                Some("localImage") => part["path"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|path| json!({ "localPath": path })),
                Some("image") => part["url"]
                    .as_str()
                    .or_else(|| part["dataUrl"].as_str())
                    .filter(|s| !s.is_empty())
                    .map(|url| json!({ "dataUrl": url })),
                _ => None,
            })
            .collect();
        let has_external_media = elves_protocol_types::ItemRef::new(original)
            .agy_external_media()
            .is_some_and(|list| !list.is_empty());
        if has_external_media {
            let resolved = self.resolve_external_media(c, original).await?;
            if preserved_images.is_empty() && !resolved.images.is_empty() {
                preserved_images = resolved.images;
            }
            if !resolved.media_blocks.is_empty() {
                elves_protocol_types::PayloadMut::new(&mut edited_payload)
                    .set_agy_external_media_blocks(json!(resolved.media_blocks));
            }
        }
        edited_payload["images"] = json!(preserved_images);
        // 在触发不可逆 `/rewind` 前按当前实例已知多模态能力完成提示词块校验，避免无效载荷先回退磁盘与历史。
        let known_caps = self
            .runtimes
            .lock()
            .await
            .get(id)
            .map(|rt| rt.prompt_capabilities())
            .unwrap_or(projection::PromptCapabilities {
                image: true,
                audio: true,
                embedded_context: true,
            });
        projection::validate_prompt_inputs_with_caps(&edited_payload, known_caps)?;

        let active_goal = self.resolve_active_turn_goal(c, parsed_goal).await;
        if let Some(mode) = parse_valid_permission_mode(&edited_payload) {
            c.permission_mode = Some(mode.to_owned());
        }
        let dispatch_payload = if active_goal.is_some() {
            normalize_leading_goal_prompt_payload(&edited_payload)
        } else {
            edited_payload.clone()
        };
        Ok(PreparedEditMessage {
            target_idx,
            original_text,
            edited_payload,
            dispatch_payload,
            active_goal,
        })
    }

    async fn toggle_queue_item_pause(
        &self,
        id: &str,
        payload: &Value,
        pause: bool,
    ) -> anyhow::Result<Value> {
        let message_id = payload["messageId"].as_str().context("缺少消息 ID")?;
        let changed = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            let changed = if pause {
                conv.remote_queue.pause_item(message_id)?
            } else {
                conv.remote_queue.resume_item(message_id)?
            };
            if changed {
                self.persist_locked(&mut saved, None).await?;
            }
            changed
        };
        if changed {
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        }
        let mut view = self.queue(id).await?;
        view["messageId"] = json!(message_id);
        Ok(view)
    }

    async fn resolve_active_turn_goal(
        self: &Arc<Self>,
        c: &Conversation,
        parsed_goal: Option<AgyGoalCommand>,
    ) -> Option<Value> {
        match parsed_goal {
            Some(AgyGoalCommand::Set(objective))
                if self
                    .native_goal_supported(&c.config, &c.cwd, c.supports_native_goal)
                    .await =>
            {
                Some(build_antigravity_turn_goal(&objective, now_ms()))
            }
            _ => None,
        }
    }

    async fn apply_acp_options_or_evict(
        &self,
        id: &str,
        runtime: &Arc<ActiveRuntime>,
        c: &mut Conversation,
        options_payload: &Value,
    ) -> anyhow::Result<()> {
        if let Err(err) = Self::apply_acp_options(runtime, c, options_payload).await {
            if acp::is_session_not_found(&err) {
                self.evict_stale_runtime_on_missing_session(id, runtime)
                    .await;
            }
            return Err(err);
        }
        Ok(())
    }

    async fn ensure_idle_for_edit(&self, id: &str, c: &Conversation) -> anyhow::Result<()> {
        if c.active() || c.compacting() {
            return Err(error(
                409,
                "请等待 Antigravity 结束当前执行后再编辑最后一条消息",
            ));
        }
        if crate::queue_input::has_unconfirmed_message_state(
            c.remote_queue.messages.iter().map(|m| m.state.as_str()),
        ) {
            return Err(error(409, "请先核对尚未确认的消息，再编辑最后一条消息"));
        }
        if self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|r| !r.is_empty())
        {
            return Err(error(409, "请先处理待确认的审批或提问，再编辑最后一条消息"));
        }
        Ok(())
    }

    async fn persist_rewound_conversation(
        &self,
        id: &str,
        prewarmed: &mut Option<PrewarmedAcpClient>,
        mutate: impl FnOnce(&mut Conversation),
    ) -> anyhow::Result<()> {
        let mut queue_unpaused = false;
        let persist_res: anyhow::Result<()> = async {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            mutate(conv);
            if conv.remote_queue.paused {
                // 用户要求（2026-12-09）：编辑重发对齐 Claude 与 cmd_send——先固化原暂停队列中的所有旧项（含编辑原件）为系统 paused，
                // 再解除全局 paused，既保证旧暂停项不被自动续发，也不阻塞新轮次期间的后续排队与单条暂停/恢复。
                conv.remote_queue.freeze_pending_if_paused();
                conv.remote_queue.paused = false;
                conv.remote_queue.revision += 1;
                queue_unpaused = true;
            }
            self.persist_locked(&mut saved, Some(id)).await?;
            Ok(())
        }
        .await;
        if let Err(err) = persist_res {
            if let Some(p) = prewarmed.take() {
                p.bundle.client.close().await;
            }
            return Err(err);
        }
        if queue_unpaused {
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        }
        self.subagent_discovery_cache.lock().await.remove(id);
        self.remove_live_task_tracker(id);
        Ok(())
    }

    async fn publish_reverted_and_reload(
        &self,
        id: &str,
        c: &mut Conversation,
        prewarmed: &mut Option<PrewarmedAcpClient>,
    ) -> anyhow::Result<()> {
        self.remove_live_task_tracker(id);
        self.publish(json!({
            "method": "remote/threadReverted",
            "params": { "threadId": id }
        }));
        *c = match self.conversation(id).await {
            Ok(conv) => conv,
            Err(err) => {
                if let Some(p) = prewarmed.take() {
                    p.bundle.client.close().await;
                }
                return Err(err);
            }
        };
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn apply_rewind_in_place(
        self: &Arc<Self>,
        id: &str,
        c: &mut Conversation,
        target_idx: usize,
        before_transcript_len: Option<u64>,
        edited_payload: &Value,
        mut prewarmed: Option<PrewarmedAcpClient>,
        discovery_guard: tokio::sync::MutexGuard<'_, ()>,
        edit_lease: Option<OwnedSessionLease>,
    ) -> anyhow::Result<Arc<ActiveRuntime>> {
        let next_permission_mode = c.permission_mode.clone();
        self.persist_rewound_conversation(id, &mut prewarmed, move |conv| {
            conv.turns.truncate(target_idx);
            conv.retain_input_tracking_for_turns();
            conv.passive_wakeup.reset_all();
            conv.passive_wakeup.dirty_since_sync = true;
            conv.passive_wakeup.allow_unbaselined_idle_capture = true;
            conv.edit_history_head = format!("agy-head-{}", uuid::Uuid::new_v4());
            conv.updated_at = now_ms();
            conv.rewound_transcript_len = before_transcript_len.or(Some(conv.local_transcript_len));
            // 清零回退前旧水位，避免重发首轮把回退前 mtime/len 当基线，同时首捕许可仅限紧后单次派发消费一次。
            conv.local_transcript_mtime_ms = 0;
            conv.local_transcript_len = 0;
            conv.observed_checkpoint_step = None;
            // 原位 `/rewind` 仅回退末轮、前序历史仍在上下文中：尽量从剩余有效前缀还原末步上下文占用与步号水位，
            // 保留原有同模型上下文窗口设置，避免重发新轮思考期间上下文进度环短暂归零变“—”。
            let (restored_usage_step, restored_usage) = restore_prefix_token_usage_after_rewind(
                &conv.turns,
                &conv.token_usage,
                &conv.model,
            );
            conv.observed_usage_step = restored_usage_step;
            conv.context_updated_at_ms = 0;
            conv.token_usage = restored_usage;
            conv.goal = Value::Null;
            conv.permission_mode = next_permission_mode;
        })
        .await?;
        // 用户要求（AGY-017 时机 B）：官方 `/rewind` 仅回退 steps 轨迹，不清理 `.system_generated/messages/`
        // 中尚未投递的用户消息；在仍持有会话锁与 `discover:<inst_id>` 锁、旧宿主与回退 TUI 均已退出后、
        // 新宿主恢复并派发新消息前，清理该 `native_id` 信箱中的残留未投递用户消息。
        self.cleanup_undelivered_mailbox_user_messages(
            &c.config,
            &c.native_id,
            local_store::mailbox::MailboxCleanupMode::AllUndeliveredUser,
            "rewind_edit",
        )
        .await;
        drop(discovery_guard);
        self.publish_reverted_and_reload(id, c, &mut prewarmed)
            .await?;
        // `/rewind` 改写磁盘后严禁回到曾加载过旧状态的共享宿主（实测旧进程存在内存脏缓存）：
        // 传 `force_fresh_host = true` 强制在预热的新一代共享宿主上恢复并接棒成为该组 Active 宿主。
        let (rt, _) = self.ensure_runtime_inner(c, false, prewarmed, true).await?;
        // 新 ACP 运行时已完成 `mount.install` 入表 `self.runtimes`，此时无缝交棒并释放编辑过渡租约。
        drop(edit_lease);
        self.apply_acp_options_or_evict(id, &rt, c, edited_payload)
            .await?;
        self.save_options(c).await?;
        Ok(rt)
    }

    #[allow(clippy::too_many_arguments)]
    async fn apply_rewind_cleared_to_new_session(
        self: &Arc<Self>,
        id: &str,
        c: &mut Conversation,
        edited_payload: &Value,
        dispatch_payload: &Value,
        mut prewarmed: Option<PrewarmedAcpClient>,
        discovery_guard: tokio::sync::MutexGuard<'_, ()>,
        edit_lease: Option<OwnedSessionLease>,
    ) -> anyhow::Result<Arc<ActiveRuntime>> {
        // 单轮会话回退已不可逆地还原工作区并清空官方 TUI 会话（原磁盘轨迹仍保留旧首轮）：
        // 先立即把旧 native_id 移入 superseded_native_ids 并清空轮次与指标落盘，
        // 确保即便后续建连/派发失败，会话也已与工作区事实一致且无法触发二次 `/rewind`。
        let next_permission_mode = c.permission_mode.clone();
        self.persist_rewound_conversation(id, &mut prewarmed, move |conv| {
            let old_native = conv.native_id.clone();
            if !old_native.is_empty()
                && !conv.superseded_native_ids.iter().any(|s| s == &old_native)
            {
                conv.superseded_native_ids.push(old_native);
            }
            conv.native_id.clear();
            conv.turns.clear();
            conv.confirmed_input_steps.clear();
            conv.pending_steering_records.clear();
            conv.passive_wakeup.reset_all();
            conv.passive_wakeup.confirmed_no_transcript_on_disk = true;
            conv.local_transcript_len = 0;
            conv.local_transcript_mtime_ms = 0;
            conv.local_projection_version = 0;
            conv.rewound_transcript_len = None;
            conv.observed_checkpoint_step = None;
            conv.observed_usage_step = None;
            conv.context_updated_at_ms = 0;
            conv.token_usage = Value::Null;
            conv.goal = Value::Null;
            conv.supports_native_goal = None;
            conv.supports_native_fork = None;
            conv.supports_native_fork_history = None;
            conv.supports_native_side = None;
            conv.compaction_model_restore = None;
            conv.history_loaded = true;
            conv.permission_mode = next_permission_mode;
            conv.edit_history_head = format!("agy-head-{}", uuid::Uuid::new_v4());
            conv.updated_at = now_ms();
        })
        .await?;
        // 旧 native_id 已清空并移入 superseded_native_ids，后续将创建全新原生会话，释放旧 native_id 的编辑过渡租约。
        drop(edit_lease);
        self.publish_reverted_and_reload(id, c, &mut prewarmed)
            .await?;
        let mount = match prewarmed {
            Some(p) if p.is_compatible(c, true) => self.start_runtime(c, true, Some(p)).await?,
            Some(p) => {
                p.bundle.client.close().await;
                self.start_runtime(c, true, None).await?
            }
            None => self.start_runtime(c, true, None).await?,
        };
        let prepared = async {
            Self::apply_acp_options(&mount.runtime, c, edited_payload).await?;
            projection::validate_prompt_inputs_with_caps(
                dispatch_payload,
                mount.runtime.prompt_capabilities(),
            )?;
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            conv.native_id = mount.runtime.native_session_id.clone();
            ConversationOptionsSnapshot::copy_into(c, conv);
            conv.updated_at = now_ms();
            self.persist_locked(&mut saved, None).await?;
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let Err(err) = prepared {
            mount
                .abort_and_close(
                    self.acp_pool.clone(),
                    CloseRuntimeMode::SessionCloseThenClose,
                )
                .await;
            return Err(err);
        }
        drop(discovery_guard);
        Ok(mount
            .install(self, id.into(), &c.config.instance_id(), Vec::new(), true)
            .await)
    }

    async fn cmd_set_permissions(&self, ctx: &CommandCtx<'_>) -> anyhow::Result<Value> {
        let id = ctx.id;
        let payload = ctx.payload;
        let c = &ctx.conversation;
        if c.is_side() {
            return Err(error(409, "侧边会话继承所属主会话权限，不能单独修改权限"));
        }
        // 用户要求 Antigravity 去除计划模式，增加无限制模式（bypassPermissions）；
        // 切入/切出无限制模式时，若当前会话空闲则关闭旧 ACP 连接，使下一轮按新启动参数接回。
        let mode = payload["permissionMode"]
            .as_str()
            .filter(|m| {
                matches!(
                    *m,
                    "default" | "accept-edits" | "auto" | "bypassPermissions"
                )
            })
            .ok_or_else(|| error(400, "Antigravity 权限模式无效"))?;
        let want_skip = mode == "bypassPermissions";
        // 用户定稿（方案 A）：仅当存在权限组不匹配的存活旧 ACP 进程且当前因轮次活跃或挂起请求无法立即分离时，
        // 才标记为待生效（`nextTurn` / `permissionPending: true`）；空闲会话当场分离旧进程或本就无存活进程时立即生效。
        let mut still_pending_runtime: Option<Arc<ActiveRuntime>> = None;
        let current_runtime = self.runtimes.lock().await.get(id).cloned();
        if let Some(rt) = current_runtime
            && rt.client.is_live()
        {
            if rt.dangerously_skip_permissions == want_skip {
                if !want_skip {
                    if let Err(err) = Self::set_native_mode(&rt, mode).await {
                        if acp::is_session_not_found(&err) {
                            self.evict_stale_runtime_on_missing_session(id, &rt).await;
                        }
                        return Err(err);
                    }
                }
            } else {
                match self
                    .try_detach_idle_runtime(
                        id,
                        IdleDetachSpec {
                            expected_runtime: Some(&rt),
                            protect_unsettled_command: true,
                            lease_reason: "set_permissions_restart",
                        },
                        |_| true,
                        |_| true,
                    )
                    .await
                {
                    IdleDetachOutcome::Detached {
                        runtime: old_rt,
                        closing_lease,
                        ..
                    } => {
                        let _ = spawn_close_runtime_with_lease(
                            self.acp_pool.clone(),
                            old_rt,
                            closing_lease,
                            CloseRuntimeMode::SessionCloseThenClose,
                        )
                        .await;
                    }
                    IdleDetachOutcome::Busy => {
                        still_pending_runtime = Some(rt);
                    }
                    IdleDetachOutcome::NotMatched => {
                        still_pending_runtime = self
                            .runtimes
                            .lock()
                            .await
                            .get(id)
                            .filter(|cur| {
                                cur.client.is_live()
                                    && cur.dangerously_skip_permissions != want_skip
                            })
                            .cloned();
                    }
                }
            }
        }
        let instance_id = c.config.instance_id();
        let prev_skip = c.permission_mode.as_deref() == Some("bypassPermissions");
        if still_pending_runtime.is_none() && want_skip != prev_skip && !c.native_id.is_empty() {
            // 仅在旧权限组连接已当场分离（或无存活旧连接）时将曾加载过本会话的旧共享宿主标为 Draining；
            // 运行中暂缓生效（still_pending_runtime.is_some()）时延后至轮末分离或 ensure_runtime 真正换宿主时再标记，
            // 避免用户在同一轮内反悔切回原权限时无谓淘汰仍在服务同项目其他会话的共享宿主。
            self.acp_pool.drain_hosts_holding_native(
                &instance_id,
                &c.native_id,
                "permission_mode_switched",
            );
        }
        let rev = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            conv.permission_mode = Some(mode.to_owned());
            conv.permission_revision += 1;
            let rev = conv.permission_revision;
            self.persist_locked(&mut saved, None).await?;
            rev
        };
        let (native_settings, is_pending, pending_reason) =
            build_antigravity_native_permission_settings(
                Some(mode),
                still_pending_runtime.as_deref(),
            );
        // 若当前会话有挂起的工具审批请求，同步刷新其顶部同行提示 `approvalHeaderHint`（并清理冲突副标题），
        // 确保用户在审批弹窗期间切换无限制模式时能立即看到或撤销待生效说明。
        let mut pending_requests_updated = false;
        {
            let mut requests = self.requests.lock().await;
            if let Some(map) = requests.get_mut(id) {
                for pending in map.values_mut() {
                    if let PendingRequestKind::Permission(mapped) = &mut pending.kind
                        && !mapped.is_user_input
                    {
                        let rt_for_req = still_pending_runtime
                            .as_deref()
                            .unwrap_or(pending.runtime.as_ref());
                        let eff_mode = rt_for_req.effective_permission_mode();
                        let ctx = projection::AgyPermissionRequestContext {
                            requested_mode: Some(mode),
                            runtime_skip_permissions: rt_for_req.dangerously_skip_permissions,
                            runtime_effective_mode: Some(eff_mode.as_str()),
                        };
                        if mapped.refresh_approval_header_hint(ctx) {
                            pending_requests_updated = true;
                        }
                    }
                }
            }
        }
        if pending_requests_updated {
            self.requests_changed(id).await;
        }
        // 必须同时返回并广播 instanceId、appliesTo、permissionPending 与 nativeSettings，供前端回执核对与待生效提示。
        let applies_to = if is_pending { "nextTurn" } else { "immediate" };
        self.publish(json!({
            "method": "thread/settings/updated",
            "params": {
                "threadId": id,
                "instanceId": instance_id,
                "permissionMode": mode,
                "permissionRevision": rev,
                "appliesTo": applies_to,
                "permissionPending": is_pending,
                "pendingReason": pending_reason,
                "nativeSettings": native_settings,
            }
        }));
        Ok(json!({
            "ok": true,
            "threadId": id,
            "instanceId": instance_id,
            "permissionMode": mode,
            "permissionRevision": rev,
            "appliesTo": applies_to,
            "permissionPending": is_pending,
            "pendingReason": pending_reason,
            "nativeSettings": native_settings,
        }))
    }

    async fn cmd_stop(self: &Arc<Self>, ctx: &CommandCtx<'_>) -> anyhow::Result<Value> {
        let id = ctx.id;
        let mut storage_error = None;
        let mut cleared_idle_goal = false;
        let turn_id = {
            let mut saved = self.saved.lock().await;
            let pause = |conv: &mut Conversation| {
                conv.remote_queue.pause("收到停止请求，队列已暂停");
            };
            if let Some(conv) = saved.conversations.get_mut(id) {
                // 用户要求停止失败不能假成功；先暂停后续派发，不能在原生取消前声称任务已停止。
                pause(conv);
                let turn_id = conv
                    .active_turn_id
                    .clone()
                    .or_else(|| conv.passive_wakeup.turn_id.clone())
                    .or_else(|| {
                        conv.turns
                            .last()
                            .filter(|turn| turn["status"] == "inProgress")
                            .and_then(|turn| turn["id"].as_str())
                            .map(str::to_owned)
                    });
                // 会话已空闲时清理任何残留的单轮运行态目标；执行中则等待 finish_turn 随原生终态一并清除。
                let prev_goal = conv.goal.clone();
                if turn_id.is_none() && !conv.goal.is_null() {
                    conv.goal = Value::Null;
                    cleared_idle_goal = true;
                }
                // cmd_stop 仅暂停队列与清空空闲 goal，不改动正文，无需重写侧文件。
                if let Err(failure) = self.persist_locked(&mut saved, None).await {
                    // 存储故障已全局阻止自动派发，仍允许请求原生停止；不把未保存的暂停或 goal 清理报告为成功。
                    // persist_locked 已将业务字段恢复为干净基线（或早退回滚）：这里先还原未落盘的 goal，
                    // 再保留本进程的暂停意图并显式发布到 published，保证 queue_changed 与空闲/断连早退路径一致。
                    storage_error = Some(format!("{failure:#}"));
                    if let Some(conv) = saved.conversations.get_mut(id) {
                        if cleared_idle_goal {
                            conv.goal = prev_goal;
                        }
                        pause(conv);
                    }
                    cleared_idle_goal = false;
                    self.saved.publish(&saved);
                    self.saved.suppress_drop_publish();
                }
                turn_id
            } else {
                None
            }
        };
        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        if cleared_idle_goal && storage_error.is_none() {
            self.publish(json!({
                "method": "thread/goal/cleared",
                "params": { "threadId": id },
            }));
        }
        let has_requests = self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|r| !r.is_empty());
        if turn_id.is_none() && !has_requests {
            if let Some(failure) = storage_error {
                return Err(error(
                    503,
                    format!("Antigravity 队列暂停状态保存失败：{failure}"),
                ));
            }
            return Ok(json!({"ok":true,"threadId":id,"stopped":true}));
        }
        let runtime = self
            .runtimes
            .lock()
            .await
            .get(id)
            .cloned()
            .filter(|rt| rt.client.is_live())
            .ok_or_else(|| error(503, "Antigravity ACP 连接已断开，无法确认任务已停止"))?;
        runtime
            .client
            .session_cancel(&runtime.native_session_id)
            .await
            .map_err(|failure| map_dispatch_api_error("Antigravity 停止请求发送失败", failure))?;
        let mut passive_stop_gen = None;
        let mut already_stop_requested = false;
        {
            let mut saved = self.saved.lock().await;
            if let Some(conv) = saved.conversations.get_mut(id) {
                if let Some(turn) = conv.turns.find_mut(|turn| {
                    turn["status"] == "inProgress"
                        && turn_id.as_deref().is_some_and(|tid| turn["id"] == tid)
                }) {
                    already_stop_requested =
                        elves_protocol_types::TurnRef::new(turn).stop_requested();
                    elves_protocol_types::TurnMut::new(turn).set_stop_requested(true);
                    if storage_error.is_none()
                        && let Err(failure) = self.persist_locked(&mut saved, Some(id)).await
                    {
                        storage_error = Some(format!("{failure:#}"));
                    }
                } else if conv.active_turn_id.is_none() && conv.passive_wakeup.is_active() {
                    // 实时核对而非沿用 session_cancel 前旧快照：受管轮次刚结束转入被动唤醒时同样触发 AfterStop。
                    conv.passive_wakeup.stop_requested = true;
                    conv.passive_wakeup.stop_deadline_ms =
                        Some(now_ms().saturating_add(PASSIVE_STOP_MAX_DELAY.as_millis() as u64));
                    passive_stop_gen = Some(self.bump_passive_settle_gen(id));
                } else {
                    // 即使本次停止仅命中待审批请求或会话刚在 session_cancel 期间结束，
                    // 仍写入停止冷却戳，阻止紧随取消帧到达的尾部残帧误重入被动活跃态。
                    conv.passive_wakeup.recent_stopped_at_ms = Some(now_ms());
                }
            }
        }
        if let Some(settle_gen) = passive_stop_gen {
            self.spawn_passive_settle(
                id,
                settle_gen,
                PassiveSettleMode::AfterStop(PASSIVE_STOP_SETTLE_DELAY),
            );
        }
        self.cancel_pending_permissions(id, &runtime).await?;
        if let Some(failure) = storage_error {
            let mut error = ApiError::new(
                503,
                format!("Antigravity 停止请求已发送，但状态保存失败：{failure}"),
            );
            error.outcome_unknown = true;
            return Err(error.into());
        }
        // 用户要求（UI-023）：首次点击停止保持等待原生 prompt 取消结果；若同一 inProgress 轮次此前已发送过停止请求仍未退出，
        // 且当前 ACP 宿主未承载其他并发活跃会话，则在短暂宽限后执行优雅强关（遵循 AGY-012 WSL Linux 优先回收）唤醒卡死轮次并返回 forced=true。
        if already_stop_requested
            && let Some(ref active_tid) = turn_id
            && self
                .try_force_close_unresponsive_stop(id, active_tid, &runtime)
                .await
        {
            return Ok(
                json!({ "ok": true, "threadId": id, "stopRequested": true, "forced": true }),
            );
        }
        // 此回执只确认取消通知已写入；执行状态及工具终态仍由原生 prompt 最终结果收尾。
        Ok(json!({ "ok": true, "threadId": id, "stopRequested": true }))
    }

    async fn try_force_close_unresponsive_stop(
        self: &Arc<Self>,
        thread_id: &str,
        turn_id: &str,
        runtime: &Arc<ActiveRuntime>,
    ) -> bool {
        if runtime
            .host
            .as_ref()
            .is_some_and(|host| host.active_session_count() > 1)
        {
            return false;
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1200);
        loop {
            let still_running = {
                let saved = self.saved.read_snapshot();
                saved
                    .conversations
                    .get(thread_id)
                    .and_then(|c| c.turns.iter().find(|t| t["id"] == turn_id))
                    .is_some_and(|t| t["status"] == "inProgress")
            };
            if !still_running || !runtime.client.is_live() {
                return false;
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.antigravity_stop_forced",
            json!({ "threadId": thread_id, "turnId": turn_id }),
        );
        runtime
            .client
            .close_gracefully(Duration::from_millis(1500))
            .await;
        true
    }

    async fn cmd_respond_pending(
        self: &Arc<Self>,
        action: &str,
        ctx: &CommandCtx<'_>,
    ) -> anyhow::Result<Value> {
        let id = ctx.id;
        let payload = ctx.payload;
        let c = &ctx.conversation;
        let req_id = payload["requestId"]
            .as_str()
            .or_else(|| payload["id"].as_str())
            .context("缺少请求标识")?;
        let pending = self
            .requests
            .lock()
            .await
            .get(id)
            .and_then(|map| map.get(req_id))
            .cloned()
            .ok_or_else(|| error(404, "该审批或提问请求已处理或已过期"))?;
        let _response = pending.response_gate.lock().await;
        if !self.pending_request_exists(id, req_id, &pending).await {
            return Err(error(404, "该审批或提问请求已处理或已过期"));
        }
        let rt = self
            .runtimes
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| error(409, "Antigravity ACP 会话连接已断开"))?;
        if !Arc::ptr_eq(&rt, &pending.runtime)
            || rt.native_session_id != c.native_id
            || !rt.client.is_live()
        {
            return Err(error(409, "问题所属的原生连接已变化，请重新核对"));
        }
        let reply = pending.reply(action, payload)?;
        // OPT-020 边界守卫：仅用户显式请求「取消本轮」时才紧跟发送 session/cancel，
        // 避免非法/防越权兜底返回的 outcome: "cancelled" 误杀整轮执行。
        let explicit_cancel = payload["decision"].as_str() == Some("cancel")
            || payload["optionId"].as_str() == Some("__cancel__");
        let should_cancel_turn = explicit_cancel
            && matches!(
                &pending.kind,
                PendingRequestKind::Permission(mapped) if !mapped.is_user_input
            )
            && reply["outcome"]["outcome"] == "cancelled";
        let question_answers = match &pending.kind {
            PendingRequestKind::Form(form) => form.answers_summary(&reply),
            PendingRequestKind::Permission(mapped) => {
                elicitation::permission_question_answers(mapped, &reply)
            }
        };
        // 连接/写入失败保留原请求；只有原生管道接收答复后才移除，避免提问凭空消失。
        rt.client
            .respond(pending.rpc_id.clone(), Ok(reply))
            .await
            .map_err(|failure| map_dispatch_api_error("Antigravity 答复未确认", failure))?;
        // 2026-12-24 agy 1.6.3 实测修正：仅回复 `outcome: "cancelled"` 只会拒绝单次工具并继续跑完本轮，
        // 必须在解除 RPC 后紧跟发送 `session/cancel` 通知，才能真正中止本轮（stopReason = "cancelled"）。
        if should_cancel_turn {
            let _ = rt.client.session_cancel(&rt.native_session_id).await;
        }
        // 严格遵守全局锁序 `saved -> requests / passive_settle_gen`：
        // 在移除待审批请求与持久化问答项之前先刷新 passive_settle_gen，防止旧看门狗在中间窗口趁 requests 为空误判空闲。
        self.remove_pending_request_and_rearm_passive_watchdog(id, req_id)
            .await;
        if let Some(answers) = question_answers {
            self.persist_question_answers_item(id, req_id, &pending, answers)
                .await;
        }
        self.requests_changed(id).await;
        self.publish(json!({
            "method": "serverRequest/resolved",
            "params": { "threadId": id, "requestId": req_id }
        }));
        // 若答复审批/问答后会话已归于空闲且旧 ACP 宿主权限组与已保存目标权限不一致，自动分离旧宿主并广播转正（当前已持有 thread_lock）。
        self.settle_pending_permission_runtime_if_idle_locked(id)
            .await;
        Ok(json!({ "ok": true, "threadId": id, "requestId": req_id }))
    }

    async fn persist_question_answers_item(
        &self,
        id: &str,
        req_id: &str,
        pending: &PendingRequest,
        answers: Vec<Value>,
    ) {
        // 用户要求补齐 Antigravity 问答回复气泡：答复被原生管道确认接收后，
        // 就地把已确认的结构化问答写入对应 ask_question 工具项（无匹配工具项时补写稳定已完成项）、
        // 持久化当前会话轮次到磁盘并清理内部字段后推送前端；若后台流已抢先写入匹配的原生气泡则直接复用避免竞态双气泡。
        let answer_titles = projection::extract_question_titles(&answers);
        let mut emitted: Option<(String, Value)> = None;
        {
            let mut saved = self.saved.lock().await;
            if let Some(conv) = saved.conversations.get_mut(id) {
                let target_turn_idx = pending
                    .turn_id
                    .as_deref()
                    .and_then(|tid| {
                        conv.turns
                            .iter()
                            .rposition(|t| t["id"].as_str() == Some(tid))
                    })
                    .or_else(|| conv.turns.len().checked_sub(1));
                if let Some(t_idx) = target_turn_idx {
                    let turn = &mut conv.turns[t_idx];
                    let turn_id = turn["id"].as_str().unwrap_or("").to_owned();
                    if !turn["items"].is_array() {
                        turn["items"] = json!([]);
                    }
                    let persisted_update = turn["items"].as_array_mut().map(|items| {
                        // 1) 竞态防护：若后台 handle_session_update 在本分支拿锁前已写入匹配的原生 ask_question 气泡，直接复用，绝不重复追加兜底项。
                        let already_projected_native_idx = match &pending.kind {
                            PendingRequestKind::Permission(mapped) => {
                                let tool_item_id = format!("agy-tool-{}", mapped.tool_call_id);
                                items.iter().rposition(|item| {
                                    item["id"] == tool_item_id && has_question_answers_array(item)
                                })
                            }
                            PendingRequestKind::Form(_) => (!answer_titles.is_empty())
                                .then(|| {
                                    items.iter().rposition(|item| {
                                        is_agy_ask_question_item(item)
                                            && !item["id"]
                                                .as_str()
                                                .is_some_and(|s| s.starts_with("agy-question-reply-"))
                                            && item
                                                .get("questionAnswers")
                                                .and_then(Value::as_array)
                                                .is_some_and(|existing| {
                                                    projection::extract_question_titles(existing)
                                                        == answer_titles
                                                })
                                    })
                                })
                                .flatten(),
                        };
                        let mut should_persist = false;
                        let updated_item = if let Some(native_idx) = already_projected_native_idx {
                            items[native_idx].clone()
                        } else {
                            // 2) 仅匹配当前进行中且未绑定答案的 ask_question（优先按题干精准匹配），防止覆写同轮已跳过/失败的旧问答。
                            let existing_idx = match &pending.kind {
                                PendingRequestKind::Permission(mapped) => {
                                    let tool_item_id = format!("agy-tool-{}", mapped.tool_call_id);
                                    items.iter().rposition(|item| item["id"] == tool_item_id)
                                }
                                PendingRequestKind::Form(_) => {
                                    let title_match = (!answer_titles.is_empty())
                                        .then(|| {
                                            items.iter().rposition(|item| {
                                                is_open_unanswered_ask_question(item)
                                                    && projection::extract_question_titles_from_args(
                                                        &item["arguments"],
                                                    ) == answer_titles
                                            })
                                        })
                                        .flatten();
                                    title_match.or_else(|| {
                                        let open_unscoped: Vec<usize> = items
                                            .iter()
                                            .enumerate()
                                            .filter(|(_, item)| {
                                                is_open_unanswered_ask_question(item)
                                                    && projection::extract_question_titles_from_args(
                                                        &item["arguments"],
                                                    )
                                                    .is_empty()
                                            })
                                            .map(|(i, _)| i)
                                            .collect();
                                        (open_unscoped.len() == 1).then(|| open_unscoped[0])
                                    })
                                }
                            };
                            should_persist = true;
                            let completed_at = now_ms();
                            if let Some(item_idx) = existing_idx {
                                let item = &mut items[item_idx];
                                item["type"] = json!("dynamicToolCall");
                                item["source"] = json!("antigravity");
                                item["tool"] = json!("ask_question");
                                item["status"] = json!("completed");
                                item["success"] = json!(true);
                                if item.get("completedAtMs").is_none() {
                                    item["completedAtMs"] = json!(completed_at);
                                }
                                item["questionAnswers"] = json!(answers);
                                item.clone()
                            } else {
                                let item = json!({
                                    "id": format!("agy-question-reply-{req_id}"),
                                    "type": "dynamicToolCall",
                                    "source": "antigravity",
                                    "tool": "ask_question",
                                    "status": "completed",
                                    "success": true,
                                    "completedAtMs": completed_at,
                                    "questionAnswers": answers,
                                });
                                items.push(item.clone());
                                item
                            }
                        };
                        (should_persist, updated_item)
                    });
                    if let Some((should_persist, updated_item)) = persisted_update {
                        if should_persist
                            && let Err(err) = self.persist_locked(&mut saved, Some(id)).await
                        {
                            eprintln!(
                                "[elves-harness] antigravity questionAnswers 持久化失败 ({id}): {err}"
                            );
                        }
                        emitted = Some((turn_id, sanitize_emitted_item(updated_item)));
                    }
                }
            }
        }
        if let Some((turn_id, item)) = emitted {
            self.publish(json!({
                "method": "item/completed",
                "params": { "threadId": id, "turnId": turn_id, "item": item }
            }));
        }
    }

    async fn cmd_compact(self: &Arc<Self>, ctx: &CommandCtx<'_>) -> anyhow::Result<Value> {
        // 在 saved 写锁内复核执行中状态：执行中入队、空闲直接启动压缩，避免异步占用探测后误入队。
        if let Some(queued) = self.enqueue_compact_if_active(ctx.id, ctx.payload).await? {
            return Ok(queued);
        }
        self.start_compaction(ctx.id, ctx.payload).await
    }
}

struct ConversationOptionsSnapshot {
    model: String,
    effort: String,
    permission_mode: Option<String>,
    permission_revision: u64,
    compaction_model_restore: Option<CompactionModelRestore>,
}

impl ConversationOptionsSnapshot {
    fn capture(c: &Conversation) -> Self {
        Self {
            model: c.model.clone(),
            effort: c.effort.clone(),
            permission_mode: c.permission_mode.clone(),
            permission_revision: c.permission_revision,
            compaction_model_restore: c.compaction_model_restore.clone(),
        }
    }

    fn copy_into(src: &Conversation, dst: &mut Conversation) {
        dst.model = src.model.clone();
        dst.effort = src.effort.clone();
        dst.permission_mode = src.permission_mode.clone();
        dst.permission_revision = src.permission_revision;
        dst.compaction_model_restore = src.compaction_model_restore.clone();
    }

    fn restore_to(self, dst: &mut Conversation) {
        dst.model = self.model;
        dst.effort = self.effort;
        dst.permission_mode = self.permission_mode;
        dst.permission_revision = self.permission_revision;
        dst.compaction_model_restore = self.compaction_model_restore;
    }

    async fn restore_acp(&self, runtime: &Arc<ActiveRuntime>, c: &Conversation) {
        Antigravity::restore_acp_options(
            runtime,
            &self.model,
            &self.effort,
            self.permission_mode.as_deref(),
            c,
        )
        .await;
    }
}

fn parse_valid_permission_mode(payload: &Value) -> Option<&str> {
    payload["permissionMode"]
        .as_str()
        .map(str::trim)
        .filter(|m| {
            matches!(
                *m,
                "default" | "accept-edits" | "auto" | "bypassPermissions"
            )
        })
}

fn prepare_turn_options_payload(c: &mut Conversation, payload: &Value) -> Value {
    let mut options_payload = payload.clone();
    if c.is_side() {
        if let Some(obj) = options_payload.as_object_mut() {
            obj.remove("permissionMode");
        }
    } else if let Some(mode) = parse_valid_permission_mode(payload) {
        c.permission_mode = Some(mode.to_owned());
    }
    options_payload
}

fn is_pre_commit_409(holds_thread_guard: bool, err: &anyhow::Error) -> bool {
    holds_thread_guard
        && err
            .downcast_ref::<ApiError>()
            .is_some_and(|e| e.status_code() == 409 && !e.outcome_unknown)
}

pub(super) fn map_dispatch_api_error(prefix: &str, failure: anyhow::Error) -> ApiError {
    let mut error = ApiError::new(503, format!("{prefix}：{failure}"));
    error.outcome_unknown = failure
        .downcast_ref::<crate::service_transport::DispatchFailure>()
        .is_some_and(|dispatch| dispatch.dispatched);
    error
}

fn is_open_unanswered_ask_question(item: &Value) -> bool {
    item["type"] == "dynamicToolCall"
        && item["source"] == "antigravity"
        && item["tool"] == "ask_question"
        && item["status"] == "inProgress"
        && item.get("questionAnswers").is_none()
}
