use serde_json::{Value, json};

use super::super::HarnessAuthorization;
use super::store::{Edit, Queued};
use super::{CodexHarness, error, required, sent_key};
use crate::codex_service::{
    attached_parent_id, normalize_session_response, normalize_thread_response,
};

#[cfg(test)]
mod timing_tests {
    use super::*;

    #[tokio::test]
    async fn steer_queued_timing_counts_selected_main_and_side_message() {
        for side in [false, true] {
            let (directory, authorization) = crate::tests::harness_fixture().await;
            let controller = &authorization.controller;
            let main = controller
                .call_authorized(
                    "create",
                    json!({"projectId":"project-a","prompt":"wait"}),
                    &authorization,
                )
                .await
                .unwrap();
            let thread = if side {
                let result = controller
                    .call_authorized(
                        "createSideThread",
                        json!({"threadId":main["threadId"]}),
                        &authorization,
                    )
                    .await
                    .unwrap();
                controller
                    .call_authorized(
                        "send",
                        json!({"threadId":result["threadId"],
                    "prompt":"wait","clientUserMessageId":"first"}),
                        &authorization,
                    )
                    .await
                    .unwrap();
                result["threadId"].as_str().unwrap().to_owned()
            } else {
                main["threadId"].as_str().unwrap().to_owned()
            };
            let file = directory.path().join("timing-attachment.txt");
            std::fs::write(&file, b"fixture").unwrap();
            let mut png = std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgba8(1, 1)
                .write_to(&mut png, image::ImageFormat::Png)
                .unwrap();
            let data_url = format!(
                "data:image/png;base64,{}",
                base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    png.into_inner()
                )
            );
            let input = json!({"prompt":"引导🙂A","clientUserMessageId":"selected-client",
                "images":[{"dataUrl":data_url},{"dataUrl":data_url}],
                "files":[{"kind":"file","name":"fixture","path":file,"size":7}]});
            let selected = Queued::new(input.clone(), &authorization);
            let message_id = selected.id.clone();
            let sibling = Queued::new(
                json!({"prompt":"different sibling","clientUserMessageId":"sibling"}),
                &authorization,
            );
            if side {
                controller
                    .harness
                    .projection
                    .write()
                    .await
                    .sides
                    .threads
                    .get_mut(&thread)
                    .unwrap()
                    .queue
                    .queues
                    .insert(thread.clone(), vec![sibling, selected]);
            } else {
                controller
                    .harness
                    .store
                    .lock()
                    .await
                    .commit(|data| {
                        data.queues.insert(thread.clone(), vec![sibling, selected]);
                        Ok(())
                    })
                    .unwrap();
            }
            let path = directory.path().join("queued-timing.log");
            let _guard = crate::diagnostic_log::test_log_guard(path.clone());
            let timing = crate::send_timing::Collector::new(
                "codex-selected".into(),
                "steerQueued".into(),
                "test-device".into(),
                true,
                &json!({"threadId":thread,"messageId":message_id}),
                std::time::Instant::now(),
            );
            crate::send_timing::scope(
                timing.clone(),
                controller.harness.command(
                    "steerQueued",
                    json!({"threadId":thread,"messageId":message_id}),
                    &authorization,
                ),
            )
            .await
            .unwrap();
            timing.emit();
            let raw = std::fs::read_to_string(path).unwrap();
            let row = raw
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|row| {
                    row["event"] == "send_timing.backend"
                        && row["detail"]["requestId"] == "codex-selected"
                })
                .unwrap();
            assert_eq!(row["detail"]["promptChars"], 4, "side={side}");
            assert_eq!(row["detail"]["imageCount"], 2);
            assert_eq!(row["detail"]["fileCount"], 1);
            assert_eq!(row["detail"]["messageId"], message_id);
            assert_eq!(row["detail"]["clientUserMessageId"], "selected-client");
            assert!(!raw.contains("引导🙂A"));
            controller.harness.release().await;
        }
    }

    #[tokio::test]
    async fn send_mode_steer_steers_active_turn_without_mutating_queue_and_falls_back_when_restricted()
     {
        for side in [false, true] {
            let (_directory, authorization) = crate::tests::harness_fixture().await;
            let controller = &authorization.controller;
            // 将共享设置切换为 steer，同时验证定时消息内部无 sendMode 的 send 仍安全入队
            let initial_shared = controller.shared_settings.snapshot().await.unwrap();
            controller
                .shared_settings
                .update(
                    &json!({
                        "operation": "save",
                        "expectedRevision": initial_shared["revision"],
                        "base": initial_shared["settings"],
                        "patch": { "sessionSendMode": "steer" }
                    }),
                    &authorization,
                )
                .await
                .unwrap();

            let main = controller
                .call_authorized(
                    "create",
                    json!({"projectId": "project-a", "prompt": "wait"}),
                    &authorization,
                )
                .await
                .unwrap();
            let thread = if side {
                let result = controller
                    .call_authorized(
                        "createSideThread",
                        json!({"threadId": main["threadId"]}),
                        &authorization,
                    )
                    .await
                    .unwrap();
                controller
                    .call_authorized(
                        "send",
                        json!({"threadId": result["threadId"], "prompt": "wait", "clientUserMessageId": "side-init"}),
                        &authorization,
                    )
                    .await
                    .unwrap();
                result["threadId"].as_str().unwrap().to_owned()
            } else {
                main["threadId"].as_str().unwrap().to_owned()
            };

            // 1) 无 sendMode（模拟定时消息内部触发）即使全局共享设置为 steer 也严格入队不插队
            let scheduled_like = controller
                .call_authorized(
                    "send",
                    json!({"threadId": thread, "prompt": "已有排队", "clientUserMessageId": "q-existing"}),
                    &authorization,
                )
                .await
                .unwrap();
            assert_eq!(scheduled_like["deliveryState"], "queued", "side={side}");

            // 2) 执行中显式 sendMode: "steer" 直接发起运行中引导，不改写已有排队项
            let steered = controller
                .call_authorized(
                    "send",
                    json!({
                        "threadId": thread,
                        "prompt": "直接引导内容",
                        "clientUserMessageId": "steer-direct-1",
                        "sendMode": "steer"
                    }),
                    &authorization,
                )
                .await
                .unwrap();
            assert_eq!(steered["deliveryState"], "accepted", "side={side}");
            assert_eq!(steered["steered"], true, "side={side}");
            let queue_after = controller
                .harness
                .thread(&json!({"threadId": thread}))
                .await
                .unwrap();
            let queued_list = queue_after["thread"]["queuedMessages"].as_array().unwrap();
            assert_eq!(
                queued_list.len(),
                1,
                "side={side} 引导直发不得删改已有排队或残留隐藏项"
            );
            assert_eq!(
                queued_list[0]["clientUserMessageId"], "q-existing",
                "side={side}"
            );

            // 3) 命中待处理审批/问答请求时静默降级入队并附 steeringFallback
            {
                let mut proj = controller.harness.projection.write().await;
                proj.requests.insert(
                    "req-opt003".to_owned(),
                    json!({
                        "id": "req-opt003",
                        "method": "item/commandExecution/requestApproval",
                        "params": { "threadId": thread }
                    }),
                );
            }
            let fallback_req = controller
                .call_authorized(
                    "send",
                    json!({
                        "threadId": thread,
                        "prompt": "审批期间引导降级",
                        "clientUserMessageId": "steer-fallback-req",
                        "sendMode": "steer"
                    }),
                    &authorization,
                )
                .await
                .unwrap();
            assert_eq!(fallback_req["deliveryState"], "queued", "side={side}");
            assert_eq!(fallback_req["steeringFallback"], true, "side={side}");
            assert!(
                fallback_req["steeringFallbackReason"]
                    .as_str()
                    .unwrap_or("")
                    .contains("审批")
            );
            controller
                .harness
                .projection
                .write()
                .await
                .requests
                .remove("req-opt003");

            // 4) 命中压缩态时降级入队并附 steeringFallback；主会话 steerQueued 压缩中返回 409
            {
                let mut proj = controller.harness.projection.write().await;
                proj.compactions
                    .insert(thread.clone(), json!({"id": "cmp-opt003"}));
            }
            let fallback_cmp = controller
                .call_authorized(
                    "send",
                    json!({
                        "threadId": thread,
                        "prompt": "压缩期间引导降级",
                        "clientUserMessageId": "steer-fallback-cmp",
                        "sendMode": "steer"
                    }),
                    &authorization,
                )
                .await
                .unwrap();
            assert_eq!(fallback_cmp["deliveryState"], "queued", "side={side}");
            assert_eq!(fallback_cmp["steeringFallback"], true, "side={side}");
            assert!(
                fallback_cmp["steeringFallbackReason"]
                    .as_str()
                    .unwrap_or("")
                    .contains("压缩")
            );

            if !side {
                let first_id = queued_list[0]["id"].as_str().unwrap();
                let steer_err = controller
                    .harness
                    .command(
                        "steerQueued",
                        json!({"threadId": thread, "messageId": first_id}),
                        &authorization,
                    )
                    .await
                    .unwrap_err();
                assert!(
                    steer_err.to_string().contains("压缩"),
                    "压缩期间手动 steerQueued 也必须被后端守卫拦截: {steer_err}"
                );
            }

            controller.harness.release().await;
        }
    }
}

impl CodexHarness {
    pub(super) async fn command(
        &self,
        action: &str,
        payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.command_inner(
            crate::action::HarnessAction::parse(action).as_command(),
            action,
            payload,
            authorization,
        )
        .await
    }

    async fn command_inner(
        &self,
        action_kind: Option<crate::action::CommandAction>,
        raw_action: &str,
        payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use crate::action::CommandAction;

        if action_kind == Some(CommandAction::DeleteThread) {
            return self
                .delete_thread(required(&payload, "threadId")?, authorization)
                .await;
        }
        if let Some(id) = payload["threadId"].as_str() {
            self.check_deletion_barrier(id).await?;
            if !matches!(
                action_kind,
                Some(CommandAction::MarkRead | CommandAction::CloseSideThread)
            ) {
                self.check_side_idle_barrier(id).await?;
            }
        }
        if action_kind == Some(CommandAction::StopBackgroundTask) {
            let id = required(&payload, "threadId")?;
            return self.stop_background_task(id, &payload, authorization).await;
        }
        if action_kind == Some(CommandAction::SetFast) {
            return self.set_fast(&payload, authorization).await;
        }
        if action_kind == Some(CommandAction::CreateSideThread) {
            return self.create_side(&payload, authorization).await;
        }
        if self
            .known_side(payload["threadId"].as_str().unwrap_or(""))
            .await
        {
            return self.side_command(raw_action, &payload, authorization).await;
        }
        if action_kind == Some(CommandAction::PinThread)
            && let Some(result) = self.pin_native_thread(&payload, authorization).await?
        {
            return Ok(result);
        }
        if matches!(
            action_kind,
            Some(CommandAction::PinProject | CommandAction::PinThread | CommandAction::Sort)
        ) {
            if action_kind == Some(CommandAction::PinThread) {
                // 子智能体只读约束也覆盖旧引擎的本地置顶回退，不能绕过主会话身份校验。
                let id = required(&payload, "threadId")?;
                let identity = self
                    .runtime
                    .request(
                        "thread/read",
                        json!({"threadId":id,"includeTurns":false}),
                        None,
                    )
                    .await?;
                normalize_thread_response(&identity)?;
            }
            return self.preference(raw_action, &payload, authorization).await;
        }
        if action_kind == Some(CommandAction::Create) {
            return self.create(&payload, authorization).await;
        }
        let id = required(&payload, "threadId")?.to_owned();
        // 所有写入口先核对持久主会话；子智能体只读查看不能通过自行构造请求变成写入或接管。
        let identity = {
            let _stage = crate::send_timing::stage("codexReadIdentityMs");
            self.runtime
                .request(
                    "thread/read",
                    json!({"threadId":id,"includeTurns":false}),
                    None,
                )
                .await?
        };
        normalize_session_response(&identity)?;
        let attached_parent = attached_parent_id(&identity["thread"]).map(str::to_owned);
        if let Some(parent) = attached_parent.as_deref() {
            if action_kind == Some(CommandAction::CloseSideThread) {
                if payload["parentThreadId"] != parent {
                    return Err(error(409, "持久侧边的父会话关系已变化"));
                }
                // 用户要求关闭持久侧边标签保留历史；不停止任务、不清队列，也不把原生线程标成已删除。
                return Ok(json!({"ok":true,"threadId":id,"parentThreadId":parent,
                    "closed":true,"ephemeral":false,"historyRetained":true}));
            }
            if !matches!(
                action_kind,
                Some(
                    CommandAction::Send
                        | CommandAction::RetryTurn
                        | CommandAction::Stop
                        | CommandAction::Compact
                        | CommandAction::Rename
                        | CommandAction::MarkRead
                        | CommandAction::SetGoal
                        | CommandAction::UpdateGoal
                        | CommandAction::Approve
                        | CommandAction::Answer
                        | CommandAction::Queue(_)
                        | CommandAction::SteerQueued
                )
            ) {
                return Err(error(409, "持久侧边不支持此操作，请返回主会话"));
            }
            if action_kind != Some(CommandAction::MarkRead) {
                self.persistent_snapshot(&identity["thread"]).await?;
            }
        } else if action_kind == Some(CommandAction::CloseSideThread) {
            return Err(error(409, "此会话不是侧边会话"));
        }
        if action_kind == Some(CommandAction::Answer)
            && payload["method"] == "remote/requestUserInputAsync"
        {
            return self.answer_async(&id, &payload, authorization).await;
        }
        let Some(cmd) = action_kind else {
            return Err(error(404, "不支持的远程会话操作"));
        };
        // 穷尽匹配全部 CommandAction（禁止 `_ =>` 通配臂），确保新增写动作时三后端同步受编译器检查。
        match cmd {
            CommandAction::ForkThread => {
                self.fork_thread(&id, &identity["thread"], &payload, authorization)
                    .await
            }
            CommandAction::Send => {
                self.enqueue(&id, payload, &identity["thread"], authorization)
                    .await
            }
            CommandAction::RetryTurn => {
                self.retry_turn(&id, &payload, &identity["thread"], authorization)
                    .await
            }
            CommandAction::Stop => {
                // 用户禁止桌面桥接：只停止本服务实际加载的会话，不把未知外部任务报告为已停止。
                if !self.engine_loaded(&id).await? {
                    return Err(error(
                        409,
                        "当前会话未由远程服务加载，无法确认或停止其任务。",
                    ));
                }
                let turn_id = self.projection.read().await.active.get(&id).cloned();
                if let Some(turn_id) = turn_id {
                    self.runtime
                        .request(
                            "turn/interrupt",
                            json!({"threadId":id,"turnId":turn_id}),
                            Some(authorization),
                        )
                        .await?;
                }
                self.store.lock().await.commit(|data| {
                    data.pause_queue(&id, "消息已暂停");
                    Ok(())
                })?;
                self.queue_changed(&id).await;
                Ok(json!({"ok":true,"threadId":id}))
            }
            CommandAction::Compact => self.compact(&id, authorization).await,
            CommandAction::Rename => {
                // 自动命名仅在原生名称仍与生成前一致时写回；该比较位于会话写锁内，防止覆盖另一端的手动改名。
                if let Some(expected) = payload["expectedName"].as_str()
                    && identity["thread"]["name"].as_str().unwrap_or("") != expected
                {
                    return Err(error(409, "会话名称已变化，已丢弃自动命名结果"));
                }
                let title = required(&payload, "title")?.trim();
                if title.chars().count() > 200 {
                    return Err(error(400, "标题需为 1–200 个字符"));
                }
                self.runtime
                    .request(
                        "thread/name/set",
                        json!({"threadId":id,"name":title}),
                        Some(authorization),
                    )
                    .await?;
                let event =
                    json!({"method":"thread/name/updated","params":{"threadId":id,"name":title}});
                self.catalog.observe(&event).await;
                self.projection.write().await.push(event);
                if let Some(parent) = attached_parent_id(&identity["thread"]) {
                    self.projection.write().await.push(json!({
                        "method":"remote/relatedThreadsChanged",
                        "params":{"threadId":parent,"title":title}
                    }));
                }
                Ok(json!({"ok":true,"threadId":id}))
            }
            CommandAction::MarkRead => {
                // 最新原生快照已明确无未读（firstUnread: null）时跳过多余 thread/readState/update 写 RPC，
                // 但仍须以该原生快照同步 catalog 与 projection，防止外部已读或 turn/completed 残留的 hasUnreadTurn 蓝点卡死。
                if identity["readState"]
                    .get("firstUnread")
                    .is_some_and(Value::is_null)
                {
                    let event = json!({
                        "method":"thread/readState/changed",
                        "emittedAtMs":crate::now_ms(),
                        "params":{"threadId":id,"readState":identity["readState"]}
                    });
                    self.catalog.observe(&event).await;
                    let cleared_stale_unread = {
                        let mut projection = self.projection.write().await;
                        let had_unread = projection.threads.get(&id).is_some_and(|row| {
                            row["hasUnreadTurn"] == true
                                || !row["readState"]["firstUnread"].is_null()
                        });
                        projection.ingest(event);
                        had_unread
                    };
                    if cleared_stale_unread {
                        // 用户要求（2026-12-10）：Codex / Claude / Antigravity 三端主会话 markRead 统一广播 reason: "read"，
                        // 配合前端 5 秒防重复刷新及下沉/到期补拉侧栏机制；持久侧边与临时侧边统一向父会话广播 reason: "sideRead"。
                        self.recent_priority.runtime_changed();
                        if let Some(parent) = attached_parent.as_deref() {
                            self.projection.write().await.push(json!({
                                "method":"remote/sidebarChanged","params":{"threadId":parent,"reason":"sideRead"}
                            }));
                        } else {
                            self.projection.write().await.push(json!({
                                "method":"remote/sidebarChanged","params":{"threadId":id,"reason":"read"}
                            }));
                        }
                    }
                    return Ok(json!({"ok":true,"threadId":id}));
                }
                if let Some(revision) = identity["readState"]["revision"].as_str() {
                    let read = self
                        .runtime
                        .request(
                            "thread/readState/update",
                            json!({"threadId":id,
                        "expectedRevision":revision,"operation":{"type":"read"}}),
                            Some(authorization),
                        )
                        .await?;
                    let event = json!({
                        "method":"thread/readState/changed",
                        "emittedAtMs":crate::now_ms(),
                        "params":{"threadId":id,"readState":read["readState"]}
                    });
                    self.catalog.observe(&event).await;
                    self.projection.write().await.ingest(event);
                    if !identity["readState"]["firstUnread"].is_null()
                        && read["readState"]
                            .get("firstUnread")
                            .is_some_and(Value::is_null)
                    {
                        // 已读只刷新各端的清除资格；即使原生只返回回执，也不能直接移出共享名单。
                        // 用户要求（2026-12-10）：三端主会话 markRead 统一广播 reason: "read"，持久侧边统一向父会话广播 reason: "sideRead"。
                        self.recent_priority.runtime_changed();
                        if let Some(parent) = attached_parent.as_deref() {
                            self.projection.write().await.push(json!({
                                "method":"remote/sidebarChanged","params":{"threadId":parent,"reason":"sideRead"}
                            }));
                        } else {
                            self.projection.write().await.push(json!({
                                "method":"remote/sidebarChanged","params":{"threadId":id,"reason":"read"}
                            }));
                        }
                    }
                }
                Ok(json!({"ok":true,"threadId":id}))
            }
            CommandAction::SetGoal => self.set_goal(&id, &payload, authorization).await,
            CommandAction::UpdateGoal => self.update_goal(&id, &payload, authorization).await,
            CommandAction::EditMessage => self.edit_message(&id, &payload, authorization).await,
            CommandAction::Approve | CommandAction::Answer => {
                self.respond(&id, cmd.as_str(), &payload, authorization)
                    .await
            }
            CommandAction::Queue(q) => {
                self.edit_queue(&id, q.as_str(), &payload, authorization)
                    .await
            }
            CommandAction::SteerQueued => {
                let message_id = required(&payload, "messageId")?;
                let message = self
                    .store
                    .lock()
                    .await
                    .data
                    .queues
                    .get(&id)
                    .and_then(|q| q.iter().find(|q| q.id == message_id))
                    .cloned()
                    .ok_or_else(|| error(409, "队列消息已变化"))?;
                // 引导请求只带消息 ID；计数必须取选中的原队列输入，诊断不改变派发与确认行为。
                if let Some(timing) = crate::send_timing::current() {
                    timing.set_input(&message.payload, &message.id);
                }
                if !["queued", "paused"].contains(&message.state.as_str()) {
                    return Err(error(409, "此队列消息当前不能引导"));
                }
                if self
                    .store
                    .lock()
                    .await
                    .data
                    .queues
                    .get(&id)
                    .is_some_and(|queue| super::store::has_unconfirmed_message(queue))
                {
                    return Err(error(409, "请先核对尚未确认的消息"));
                }
                // OPT-003 安全加固：后端同步拦截压缩期间与待处理审批/问答期间（含重连后 activeFlags 等待态）的手动引导，防止绕过前端禁用态发 turn/steer。
                if !message.compact {
                    let projection = self.projection.read().await;
                    if projection.compactions.contains_key(&id) {
                        return Err(error(409, "压缩期间不能引导消息"));
                    }
                    if projection.is_waiting_interaction(&id)
                        || super::projection::Projection::status_waiting_interaction(
                            &identity["thread"]["status"],
                        )
                    {
                        return Err(error(409, "当前有待处理审批或问答，不能引导消息"));
                    }
                }
                if message.compact {
                    if self.send_is_running(&id, &identity["thread"]).await? {
                        return Err(error(409, "手动压缩需等待当前任务结束，不能引导执行"));
                    }
                    self.dispatch_queued_inner(&id, &message, authorization, true)
                        .await?;
                    return Ok(self.queue(&id).await);
                }
                let input = inputs(&message.payload)?;
                self.store.lock().await.commit(|data| {
                    let queue = data
                        .queues
                        .get_mut(&id)
                        .ok_or_else(|| error(409, "队列消息已变化"))?;
                    if super::store::has_unconfirmed_message(queue) {
                        return Err(error(409, "请先核对尚未确认的消息"));
                    }
                    let queued = queue
                        .iter_mut()
                        .find(|q| {
                            q.id == message_id && ["queued", "paused"].contains(&q.state.as_str())
                        })
                        .ok_or_else(|| error(409, "队列消息已变化"))?;
                    queued.state = "sending".into();
                    queued.manual_paused = false;
                    Ok(())
                })?;
                let result = self
                    .steer(&id, input, &message.payload, authorization)
                    .await;
                self.store.lock().await.commit(|data| {
                    match &result {
                        Ok(response) => {
                            data.queues
                                .get_mut(&id)
                                .unwrap()
                                .retain(|q| q.id != message_id);
                            data.sent
                                .insert(sent_key(&id, &message.payload), response.clone());
                        }
                        Err(failure) => {
                            // 架构收敛（R3-4）：使用统一明确未发送判定，避免通道满/参数拒绝等未发出错误误入 unknown 锁死队列。
                            let not_sent = crate::service_transport::is_confirmed_not_sent(failure);
                            if let Some(queued) = data
                                .queues
                                .get_mut(&id)
                                .unwrap()
                                .iter_mut()
                                .find(|q| q.id == message_id)
                            {
                                queued.state = if not_sent { "paused" } else { "unknown" }.into();
                                queued.manual_paused = false;
                            }
                            data.pause_queue(
                                &id,
                                "队列消息引导失败或结果待核对，后续操作已暂停；请核对后手动重试",
                            );
                        }
                    }
                    Ok(())
                })?;
                self.queue_changed(&id).await;
                let mut result = result?;
                let snapshot = self.queue(&id).await;
                for key in [
                    "queueEpoch",
                    "queueRevision",
                    "queuedMessages",
                    "queuedEdits",
                ] {
                    if let Some(value) = snapshot.get(key) {
                        result[key] = value.clone();
                    }
                }
                Ok(result)
            }
            // 前置已短路或 Codex 主会话不支持的动作显式列明。
            CommandAction::Create
            | CommandAction::DeleteThread
            | CommandAction::WarmSession
            | CommandAction::CreateSideThread
            | CommandAction::CloseSideThread
            | CommandAction::PinThread
            | CommandAction::PinProject
            | CommandAction::Sort
            | CommandAction::SetPermissions
            | CommandAction::SetFast
            | CommandAction::StopBackgroundTask
            | CommandAction::ReleaseExternalHolders => Err(error(404, "不支持的远程会话操作")),
        }
    }

    async fn preference(
        &self,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let own_project = if let Some(id) = payload["projectId"].as_str() {
            self.local_project_context(id).await.is_some()
        } else {
            false
        };
        let project_pin_revision = if action == "pinProject" && !own_project {
            let preferences = self.project_preferences().await?;
            let projects = self
                .merge_local_projects(
                    preferences.merge(self.list_all("project/list", json!({"limit":100})).await?),
                )
                .await;
            let id = required(payload, "projectId")?;
            let project = projects
                .iter()
                .find(|project| {
                    ["id", "serverProjectId", "desktopProjectId"]
                        .iter()
                        .any(|key| project[*key].as_str() == Some(id))
                })
                .ok_or_else(|| error(404, "项目不存在"))?;
            preferences.pin_revision(project)
        } else {
            None
        };
        let mut store = self.store.lock().await;
        let permit = authorization.prepare_dispatch().await?;
        permit.commit(|| {
            store.commit(|data| {
            match action {
                "pinThread"|"pinProject" => {
                    let id=required(payload,if action=="pinThread" {"threadId"} else {"projectId"})?;
                    let pins=if action=="pinThread" {&mut data.thread_pins} else {&mut data.project_pins};
                    if payload["pinned"]==true { pins.insert(id.to_owned()); } else { pins.remove(id); }
                    // 远程显式操作保留，但 App 后续调整置顶/排序后必须重新跟随 App。
                    if action=="pinProject" {
                        data.project_pin_overrides.insert(id.to_owned(),payload["pinned"]==true);
                        if let Some(revision) = &project_pin_revision {
                            data.project_pin_desktop_revisions.insert(id.to_owned(),revision.clone());
                        } else {
                            data.project_pin_desktop_revisions.remove(id);
                        }
                    }
                }
                "sort" => {
                    if !["manual","updated_at"].contains(&required(payload,"mode")?) { return Err(error(400,"不支持的排序方式")); }
                    if !data.preferences.is_object() { data.preferences=json!({"mode":"project","chats":"updated_at","projects":"updated_at","pinned":"manual"}); }
                    match required(payload,"target")? {
                        "grouping" => data.preferences["mode"]=json!(if payload["grouping"]=="list" {"list"} else {"project"}),
                        key @ ("chats"|"projects"|"pinned") => data.preferences[key]=payload["mode"].clone(),
                        _ => return Err(error(400,"排序对象无效")),
                    }
                }
                _ => unreachable!(),
            }
            Ok(())
        })
        })?;
        drop(store);
        self.projection
            .write()
            .await
            .push(json!({"method":"remote/sidebarChanged"}));
        Ok(json!({"ok":true}))
    }

    async fn enqueue(
        &self,
        id: &str,
        payload: Value,
        fresh_thread: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        inputs(&payload)?;
        let direct = {
            let _stage = crate::send_timing::stage("codexCheckRunningMs");
            !self.send_is_running(id, fresh_thread).await?
        };
        // 用户拍板（OPT-003，2026-12-08）：执行中「发送当前」选「引导方式」且非压缩排队时，直接发起原生 turn/steer；
        // 若命中压缩中、存在待处理审批/问答或无活跃轮次等受限态，静默自动降级为入队等待（前端不弹顶部提示，响应附带结构化原因供诊断/测试核验）。
        let want_steer = payload["sendMode"] == "steer" && payload["queueOnly"] != true;
        let (direct_steer, steering_fallback_reason): (bool, Option<&'static str>) =
            if !direct && want_steer {
                let projection = self.projection.read().await;
                if projection.compactions.contains_key(id) {
                    (false, Some("压缩期间暂不支持引导，消息已加入排队"))
                } else if projection.is_waiting_interaction(id)
                    || super::projection::Projection::status_waiting_interaction(
                        &fresh_thread["status"],
                    )
                {
                    (false, Some("当前有待处理审批或问答，消息已加入排队"))
                } else if projection.active.get(id).is_none() {
                    (false, Some("当前任务状态暂不支持引导，消息已加入排队"))
                } else {
                    (true, None)
                }
            } else {
                (false, None)
            };
        let anchor = if direct || direct_steer {
            None
        } else {
            Some(self.queue_anchor(id).await.unwrap_or((None, false)))
        };
        let mut message = Queued::new(payload, authorization);
        let client_id = message.payload["clientUserMessageId"].clone();
        let store_commit_started = std::time::Instant::now();
        let mut store = self.store.lock().await;
        if let Some(previous) = store.data.sent.get(&sent_key(id, &message.payload)) {
            if store
                .data
                .sent_hashes
                .get(&sent_key(id, &message.payload))
                .is_some_and(|hash| hash != &payload_hash(&message.payload))
            {
                return Err(error(409, "消息标识已用于其他内容"));
            }
            return Ok(previous.clone());
        }
        if let Some(previous) = store
            .data
            .queues
            .get(id)
            .into_iter()
            .flatten()
            .find(|q| q.payload["clientUserMessageId"] == client_id)
        {
            if previous.payload != message.payload {
                return Err(error(409, "消息标识已用于其他内容"));
            }
            if matches!(
                previous.state.as_str(),
                "sending" | "unknown" | "direct-sending" | "direct-unknown"
            ) {
                return Ok(
                    json!({"ok":false,"code":409,"outcomeUnknown":true,"threadId":id,
                    "clientUserMessageId":client_id,"message":"原消息送达状态待核对，不会重复发送"}),
                );
            }
            return Ok(
                json!({"ok":true,"confirmed":true,"threadId":id,"messageId":previous.id,
                "clientUserMessageId":client_id,"deliveryState":"queued"}),
            );
        }
        if (direct || direct_steer)
            && store.data.queues.get(id).into_iter().flatten().any(|q| {
                matches!(
                    q.state.as_str(),
                    "sending" | "unknown" | "direct-sending" | "direct-unknown"
                )
            })
        {
            return Err(error(409, "请先核对尚未确认的消息"));
        }
        // 用户要求只有明确执行中且走排队模式才入可见队列；直接发送与直接引导保存的仅是防重复投递保护，不展示为待发送队列。
        if direct || direct_steer {
            message.state = "direct-sending".into();
        }
        let permit = authorization.prepare_dispatch().await?;
        permit.commit(|| {
            store.commit(|data| {
                let queue = data.queues.entry(id.to_owned()).or_default();
                if queue.len() >= 100 {
                    return Err(error(429, "此会话的待发送消息已达上限"));
                }
                if direct || direct_steer {
                    queue.push(message.clone());
                } else {
                    // 用户要求（2026-12-10）：编辑排队消息取回的普通草稿携带原队列位置锚点，
                    // 重新发送进入队列时插回首个仍存且非在途的后续锚点前方，不影响其他行为。
                    let insert_idx = crate::queue_input::insert_index_for_anchors(
                        queue,
                        &message.payload,
                        |q| {
                            !matches!(
                                q.state.as_str(),
                                "sending" | "unknown" | "direct-sending" | "direct-unknown"
                            )
                        },
                        |q| q.id.as_str(),
                    );
                    queue.insert(insert_idx, message.clone());
                }
                if let Some((turn, compacting)) = anchor {
                    data.wait_queue(id, turn, compacting);
                }
                Ok(())
            })
        })?;
        drop(store);
        crate::send_timing::record_stage("codexStoreCommitMs", store_commit_started.elapsed());
        if direct {
            return self.dispatch_direct(id, &message, authorization).await;
        }
        if direct_steer {
            return self
                .dispatch_direct_steer(id, &message, authorization)
                .await;
        }
        crate::send_timing::set_delivery_state("queued");
        self.queue_changed(id).await;
        let mut response = self.queue(id).await;
        response["messageId"] = json!(&message.id);
        response["clientUserMessageId"] = client_id;
        response["deliveryState"] = json!("queued");
        response["confirmed"] = json!(true);
        if let Some(reason) = steering_fallback_reason {
            response["steeringFallback"] = json!(true);
            response["steeringFallbackReason"] = json!(reason);
        }
        Ok(response)
    }

    pub(super) async fn send_is_running(
        &self,
        id: &str,
        fresh_thread: &Value,
    ) -> anyhow::Result<bool> {
        let mut current_thread = fresh_thread.clone();
        let status = &fresh_thread["status"];
        let status = status.as_str().or_else(|| status["type"].as_str());
        let reconcile = {
            let projection = self.projection.read().await;
            (matches!(
                status,
                Some("idle" | "completed" | "failed" | "interrupted")
            ) && projection.compactions.contains_key(id))
            .then(|| projection.activity_version(id))
        };
        if let Some(version) = reconcile {
            // 用户要求重装后不被已结束压缩卡在排队：派发前以同一原生轮次核对旧压缩标记，
            // 读取失败仍返回真实错误，不把未知回执当成成功，也不重发上一条操作。
            let page = self
                .runtime
                .request(
                    "thread/turns/list",
                    json!({"threadId":id,"limit":1,"itemsView":"full","sortDirection":"desc"}),
                    None,
                )
                .await?;
            // fresh_thread 的读取发生在进入本方法之前；版本保护覆盖下面这次重读，避免期间新任务被旧 idle 清掉。
            let identity = self
                .runtime
                .request(
                    "thread/read",
                    json!({"threadId":id,"includeTurns":false}),
                    None,
                )
                .await?;
            crate::codex_service::normalize_session_response(&identity)?;
            current_thread = identity["thread"].clone();
            self.projection.write().await.reconcile_native_activity(
                id,
                &version,
                &current_thread,
                page["data"].as_array().and_then(|turns| turns.first()),
            );
        }
        let projection = self.projection.read().await;
        if projection.compactions.contains_key(id) {
            return Ok(true);
        }
        let status = &current_thread["status"];
        let status = status.as_str().or_else(|| status["type"].as_str());
        Ok(match status {
            Some("active" | "inProgress" | "running") => true,
            Some("idle" | "completed" | "failed" | "interrupted") => false,
            _ => projection.active.contains_key(id),
        })
    }

    async fn dispatch_direct(
        &self,
        id: &str,
        message: &Queued,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let mut attempted = false;
        let mut deferred_anchor = None;
        let result: anyhow::Result<Option<Value>> = async {
            let still_running = {
                let _stage = crate::send_timing::stage("codexRecheckThreadMs");
                let fresh = self
                    .runtime
                    .request(
                        "thread/read",
                        json!({"threadId":id,"includeTurns":false}),
                        None,
                    )
                    .await?;
                normalize_session_response(&fresh)?;
                // 准备之后再检查；只有此时明确开始执行，才把本次意图转换为真正的队列消息。
                self.send_is_running(id, &fresh["thread"]).await?
            };
            if still_running {
                deferred_anchor = Some(self.queue_anchor(id).await.unwrap_or((None, false)));
                return Ok(None);
            }
            authorization.check().await?;
            attempted = true;
            self.start_turn(id, &message.payload, authorization)
                .await
                .map(Some)
        }
        .await;
        let post_commit_started = std::time::Instant::now();
        self.store.lock().await.commit(|data| {
            match &result {
                Ok(Some(response)) => {
                    data.sent
                        .insert(sent_key(id, &message.payload), response.clone());
                    data.sent_hashes.insert(
                        sent_key(id, &message.payload),
                        payload_hash(&message.payload),
                    );
                    if let Some(queue) = data.queues.get_mut(id) {
                        queue.retain(|q| q.id != message.id);
                    }
                }
                Ok(None) => {
                    if let Some(queue) = data.queues.get_mut(id) {
                        if let Some(queued) = queue.iter_mut().find(|q| q.id == message.id) {
                            queued.state = "queued".into();
                        }
                        crate::queue_input::reposition_for_anchors(
                            queue,
                            &message.id,
                            |q| {
                                !matches!(
                                    q.state.as_str(),
                                    "sending" | "unknown" | "direct-sending" | "direct-unknown"
                                )
                            },
                            |q| q.id.as_str(),
                            |q| &q.payload,
                        );
                    }
                    if let Some((turn, compacting)) = deferred_anchor {
                        data.wait_queue(id, turn, compacting);
                    }
                }
                Err(failure) => {
                    let not_sent =
                        !attempted || crate::service_transport::is_confirmed_not_sent(failure);
                    if let Some(queue) = data.queues.get_mut(id) {
                        if not_sent {
                            queue.retain(|q| q.id != message.id);
                        } else if let Some(queued) = queue.iter_mut().find(|q| q.id == message.id) {
                            queued.state = "direct-unknown".into();
                        }
                    }
                }
            }
            Ok(())
        })?;
        self.queue_changed(id).await;
        crate::send_timing::record_stage("codexPostStartMs", post_commit_started.elapsed());
        if let Some(response) = result? {
            return Ok(response);
        }
        crate::send_timing::set_delivery_state("queued");
        let mut response = self.queue(id).await;
        response["messageId"] = json!(message.id);
        response["clientUserMessageId"] = message.payload["clientUserMessageId"].clone();
        response["deliveryState"] = json!("queued");
        response["confirmed"] = json!(true);
        Ok(response)
    }

    /// OPT-003：执行中直发引导（`sendMode: "steer"`）。
    /// 使用对可见队列隐藏的 `direct-sending` / `direct-unknown` 保护项防止重发与队列闪现，
    /// 绝不修改或解冻已有排队消息；若派发瞬间命中压缩或待处理审批/问答，静默转为正常排队项返回。
    async fn dispatch_direct_steer(
        &self,
        id: &str,
        message: &Queued,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let mut attempted = false;
        let mut fallback_reason: Option<&'static str> = None;
        let mut deferred_anchor: Option<(Option<String>, bool)> = None;
        let result: anyhow::Result<Option<Value>> = async {
            let input = inputs(&message.payload)?;
            {
                let projection = self.projection.read().await;
                if projection.compactions.contains_key(id) {
                    fallback_reason = Some("压缩期间暂不支持引导，消息已加入排队");
                    deferred_anchor = Some((
                        projection
                            .compactions
                            .get(id)
                            .and_then(|v| v["turnId"].as_str().map(str::to_owned)),
                        true,
                    ));
                    return Ok(None);
                }
                if projection.is_waiting_interaction(id) {
                    fallback_reason = Some("当前有待处理审批或问答，消息已加入排队");
                    deferred_anchor = Some((projection.active.get(id).cloned(), false));
                    return Ok(None);
                }
            }
            authorization.check().await?;
            attempted = true;
            self.steer(id, input, &message.payload, authorization)
                .await
                .map(Some)
        }
        .await;
        let post_commit_started = std::time::Instant::now();
        self.store.lock().await.commit(|data| {
            match &result {
                Ok(Some(response)) => {
                    data.sent
                        .insert(sent_key(id, &message.payload), response.clone());
                    data.sent_hashes.insert(
                        sent_key(id, &message.payload),
                        payload_hash(&message.payload),
                    );
                    if let Some(queue) = data.queues.get_mut(id) {
                        queue.retain(|q| q.id != message.id);
                    }
                }
                Ok(None) => {
                    if let Some(queue) = data.queues.get_mut(id) {
                        if let Some(queued) = queue.iter_mut().find(|q| q.id == message.id) {
                            queued.state = "queued".into();
                        }
                        crate::queue_input::reposition_for_anchors(
                            queue,
                            &message.id,
                            |q| {
                                !matches!(
                                    q.state.as_str(),
                                    "sending" | "unknown" | "direct-sending" | "direct-unknown"
                                )
                            },
                            |q| q.id.as_str(),
                            |q| &q.payload,
                        );
                    }
                    if let Some((turn, compacting)) = deferred_anchor {
                        data.wait_queue(id, turn, compacting);
                    }
                }
                Err(failure) => {
                    let not_sent =
                        !attempted || crate::service_transport::is_confirmed_not_sent(failure);
                    if let Some(queue) = data.queues.get_mut(id) {
                        if not_sent {
                            queue.retain(|q| q.id != message.id);
                        } else if let Some(queued) = queue.iter_mut().find(|q| q.id == message.id) {
                            queued.state = "direct-unknown".into();
                        }
                    }
                }
            }
            Ok(())
        })?;
        crate::send_timing::record_stage("codexPostStartMs", post_commit_started.elapsed());
        if let Some(response) = result? {
            return Ok(response);
        }
        crate::send_timing::set_delivery_state("queued");
        self.queue_changed(id).await;
        let mut response = self.queue(id).await;
        response["messageId"] = json!(message.id);
        response["clientUserMessageId"] = message.payload["clientUserMessageId"].clone();
        response["deliveryState"] = json!("queued");
        response["confirmed"] = json!(true);
        if let Some(reason) = fallback_reason {
            response["steeringFallback"] = json!(true);
            response["steeringFallbackReason"] = json!(reason);
        }
        Ok(response)
    }

    /// 用户要求仅在 Codex 的限额（429）与服务器过载（529 / serverOverloaded）失败终态提供原位重试：
    /// 经由独立 native `turn/start (input: [])` 续跑原用户轮次，不重复插入用户消息、不放松普通 send 的非空校验。
    async fn retry_turn(
        &self,
        id: &str,
        payload: &Value,
        fresh_thread: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let expected_turn_id = required(payload, "expectedFailedTurnId")?.trim();
        if expected_turn_id.is_empty() || expected_turn_id.len() > 256 {
            return Err(error(400, "缺少有效的待重试失败轮次标识"));
        }
        if self.send_is_running(id, fresh_thread).await? {
            return Err(error(409, "当前会话正在执行或压缩，请等待结束后再重试"));
        }
        if !self.projection.read().await.requests_for(id).is_empty() {
            return Err(error(
                409,
                "当前会话存在待处理的审批或提问，请先处理后再重试",
            ));
        }
        if self
            .store
            .lock()
            .await
            .data
            .queues
            .get(id)
            .into_iter()
            .flatten()
            .any(|message| {
                matches!(
                    message.state.as_str(),
                    "sending" | "unknown" | "direct-sending" | "direct-unknown"
                )
            })
        {
            return Err(error(409, "请先核对尚未确认的消息"));
        }
        let latest = self
            .latest_turn(id)
            .await?
            .ok_or_else(|| error(409, "当前会话没有可重试的失败轮次"))?;
        let latest_id = latest["id"].as_str().unwrap_or("");
        if latest_id != expected_turn_id {
            return Err(error(409, "会话已有更新的轮次，当前错误已无需重试"));
        }
        let is_failed = latest["status"] == "failed" || !latest["error"].is_null();
        if !is_failed {
            return Err(error(409, "当前轮次未处于失败状态，无需重试"));
        }
        if !super::projection::is_retryable_turn_error(&latest["error"]) {
            return Err(error(409, "当前错误类型不支持原位重试"));
        }
        // 只保留允许传给 turn/start 的会话权限配置，避免空 payload 中的 null 字段覆盖已保存模型或深度。
        let mut sanitized = json!({});
        if let Some(obj) = sanitized.as_object_mut() {
            for key in ["permissionMode", "permissionConfig"] {
                if let Some(value) = payload.get(key).filter(|value| !value.is_null()) {
                    obj.insert(key.to_owned(), value.clone());
                }
            }
        }
        let mut response = self
            .start_input_inner(id, &sanitized, Vec::new(), authorization, true)
            .await?;
        response["retriedTurnId"] = json!(expected_turn_id);
        Ok(response)
    }

    pub(super) async fn start_turn(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.start_input(id, payload, inputs(payload)?, authorization)
            .await
    }

    pub(super) async fn start_input(
        &self,
        id: &str,
        payload: &Value,
        input: Vec<Value>,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.start_input_inner(id, payload, input, authorization, false)
            .await
    }

    async fn start_input_inner(
        &self,
        id: &str,
        payload: &Value,
        input: Vec<Value>,
        authorization: &HarnessAuthorization,
        is_retry: bool,
    ) -> anyhow::Result<Value> {
        {
            let _stage = crate::send_timing::stage("codexEnsureLoadedMs");
            self.restore_compaction_model_if_needed(id, Some(authorization))
                .await?;
            self.ensure_loaded(id, authorization).await?;
        }
        self.store.lock().await.commit(|data| {
            data.thread_devices
                .insert(id.to_owned(), authorization.device.id.clone());
            Ok(())
        })?;
        let mut params = json!({"threadId":id,"input":input});
        if !is_retry && !payload["clientUserMessageId"].is_null() {
            params["clientUserMessageId"] = payload["clientUserMessageId"].clone();
        }
        let cwd = self
            .projection
            .read()
            .await
            .threads
            .get(id)
            .and_then(|thread| thread["cwd"].as_str())
            .unwrap_or("")
            .to_owned();
        // 会话菜单只覆盖后续新轮次；steer 不更改正在执行的轮次权限。
        if !self
            .store
            .lock()
            .await
            .data
            .persistent_sides
            .contains_key(id)
        {
            super::super::permissions::apply_codex(payload, &mut params, &cwd, false)?;
        }
        for (source, target) in [
            ("model", "model"),
            ("reasoningEffort", "effort"),
            ("serviceTier", "serviceTier"),
        ] {
            if payload[source].as_str().is_some_and(|s| !s.is_empty()) {
                params[target] = payload[source].clone();
            }
        }
        self.apply_persistent_turn(id, &mut params).await?;
        // Fast 按保存成功后的偏好在新轮次派发时读取，排队消息不冻结入队时的旧档位。
        if is_retry {
            self.apply_fast_to_turn_for_retry(id, &mut params).await?;
        } else {
            self.apply_fast_to_turn(id, &mut params).await?;
        }
        let applied_tier = params["serviceTier"].clone();
        crate::send_timing::set_model_and_effort(
            params["model"].as_str().unwrap_or(""),
            params["effort"].as_str().unwrap_or(""),
            payload["permissionMode"].as_str(),
        );
        if let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade) {
            controller.send_timing_tracker.register_current(id, None);
        }
        let response = {
            let _stage = crate::send_timing::stage("codexTurnStartMs");
            self.runtime
                .request("turn/start", params, Some(authorization))
                .await?
        };
        let turn_id = required(&response["turn"], "id")?;
        crate::send_timing::set_turn_id(turn_id);
        let post_started = std::time::Instant::now();
        self.remember_queue_wait(id, Some(turn_id.to_owned()), false)
            .await?;
        self.projection.write().await.started(id, turn_id);
        if is_retry {
            // 原位重试不回写空的 model/reasoningEffort，仅在本次解析出有效 serviceTier 时同步该字段。
            if !applied_tier.is_null() {
                self.remember_settings(id, &json!({"serviceTier": applied_tier}))
                    .await?;
            }
        } else {
            let mut remembered = payload.clone();
            // 创建草稿中的旧 Fast 值不能在发送回执到达时覆盖执行期间后来保存的会话偏好。
            if let Some(remembered) = remembered.as_object_mut() {
                remembered.remove("fastMode");
            }
            if !applied_tier.is_null() {
                remembered["serviceTier"] = applied_tier;
            }
            self.remember_settings(id, &remembered).await?;
        }
        if !is_retry {
            self.name_persistent_side(id, payload, authorization).await;
        }
        crate::send_timing::record_stage("codexPostStartMs", post_started.elapsed());
        let mut receipt = json!({"ok":true,"confirmed":true,"threadId":id,"turnId":turn_id,
            "deliveryState":"accepted",
            "status":response["turn"]["status"],"nativeBridge":"harness",
            "executionTransport":"app-server-stdio"});
        if !is_retry && !payload["clientUserMessageId"].is_null() {
            receipt["clientUserMessageId"] = payload["clientUserMessageId"].clone();
        }
        Ok(receipt)
    }

    async fn steer(
        &self,
        id: &str,
        input: Vec<Value>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let client_id = payload["clientUserMessageId"].clone();
        let turn_id = self.projection.read().await.active.get(id).cloned();
        if let Some(turn_id) = turn_id {
            let response = self
                .runtime
                .request(
                    "turn/steer",
                    json!({"threadId":id,"input":input,
                "expectedTurnId":turn_id,"clientUserMessageId":client_id}),
                    Some(authorization),
                )
                .await?;
            Ok(
                json!({"ok":true,"threadId":id,"confirmed":true,"deliveryState":"accepted","steered":true,
                "clientUserMessageId":client_id,"turnId":response["turnId"]}),
            )
        } else {
            self.start_turn(id, payload, authorization).await
        }
    }

    async fn create(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        inputs(payload)?;
        crate::send_timing::set_cold_start(true);
        // 用户要求远程独立运行：新建时按原生配置解析默认值，并在派发前重新核对目标项目；显式草稿选择始终优先。
        let (defaults, config) = {
            let _stage = crate::send_timing::stage("codexDefaultsMs");
            self.creation_defaults(payload).await?
        };
        let mut resolved = payload.clone();
        for key in ["model", "reasoningEffort", "permissionMode"] {
            if resolved[key].as_str().is_none_or(|value| value.is_empty())
                && (key != "reasoningEffort" || resolved["model"] == defaults["model"])
                && defaults[key].is_string()
            {
                resolved[key] = defaults[key].clone();
            }
        }
        if resolved["permissionMode"] == "configured" {
            resolved["permissionConfig"] = super::super::permissions::codex_config_preset(&config)?;
        }
        let payload = &resolved;
        if payload["fastMode"] == true {
            self.validate_fast_model(required(payload, "model")?)
                .await?;
        }
        let (cwd, project_id) = {
            let _stage = crate::send_timing::stage("codexProjectResolveMs");
            if let Some(id) = payload["projectId"].as_str().filter(|s| !s.is_empty()) {
                // App 独有项目仅在明确发送时经原生幂等接口登记；创建仍使用核对后的引擎项目 ID。
                let (cwd, server_id) = self.creation_project(id, authorization).await?;
                (cwd, Some(server_id))
            } else {
                let settings = crate::settings::SettingsStore::default().load()?;
                let directory = crate::codex_home::codex_home_dir_for_settings(&settings)
                    .join("remote-workspaces")
                    .join(uuid::Uuid::new_v4().to_string());
                std::fs::create_dir_all(&directory)?;
                (directory.to_string_lossy().into_owned(), None)
            }
        };
        let mut params = json!({"cwd":cwd,"ephemeral":false,"threadSource":"user"});
        if let Some(project_id) = project_id {
            params["projectId"] = json!(project_id);
        }
        if let Some(model) = payload["model"].as_str().filter(|s| !s.is_empty()) {
            params["model"] = json!(model);
        }
        super::super::permissions::apply_codex(payload, &mut params, &cwd, true)?;
        if let Some(effort) = payload["reasoningEffort"]
            .as_str()
            .filter(|value| !value.is_empty())
        {
            if !params["config"].is_object() {
                params["config"] = json!({});
            }
            params["config"]["model_reasoning_effort"] = json!(effort);
        }
        super::super::instance_settings::apply_codex_compaction_default(&config, &mut params);
        let start_model = params["model"].as_str().map(str::to_owned);
        {
            let _stage = crate::send_timing::stage("codexAutoCompactMs");
            self.apply_auto_compact(&config, start_model.as_deref(), &mut params)
                .await;
        }
        let response = {
            let _stage = crate::send_timing::stage("codexThreadStartMs");
            self.runtime
                .request("thread/start", params, Some(authorization))
                .await?
        };
        let id = required(&response["thread"], "id")?.to_owned();
        crate::send_timing::set_thread_id(&id);
        {
            let _stage = crate::send_timing::stage("codexRememberSettingsMs");
            self.catalog
                .observe(&json!({
                    "method":"thread/started","params":{"thread":response["thread"]}
                }))
                .await;
            let mut initial_settings = response.clone();
            // 新会话的 Fast 仅取本次草稿；后续新会话仍默认关闭，不继承全局或其它会话。
            initial_settings["fastMode"] = json!(payload["fastMode"] == true);
            self.remember_settings(&id, &initial_settings).await?;
            let generation = self.runtime.connection().await?.generation.clone();
            self.loaded
                .lock()
                .await
                .insert(id.clone(), generation.clone());
            self.touch_main_thread_loaded(&id, &generation).await;
        }
        // 派发首轮前先登记 owner，避免极速快回合先于外层 accepted("create") 结束而丢弃首轮终态标记。
        authorization
            .controller
            .conversation_naming
            .remember_owner(&id, &authorization.device.id);
        let mut first = payload.clone();
        first["threadId"] = json!(&id);
        // 保留调用方（及 OPT-011 旁路索引 pending_key）已提供的 clientUserMessageId，仅缺失时生成新 ID。
        if first["clientUserMessageId"]
            .as_str()
            .is_none_or(str::is_empty)
        {
            first["clientUserMessageId"] = json!(uuid::Uuid::new_v4().to_string());
        }
        let sent = if payload["goalMode"] == true {
            self.set_goal(&id, &first, authorization).await
        } else {
            self.start_turn(&id, &first, authorization).await
        };
        match sent {
            Ok(mut sent) => {
                sent["conversationId"] = json!(&id);
                sent["status"] = json!("created");
                sent["permissionMode"] = payload["permissionMode"].clone();
                sent["firstTurn"] = json!({"status":"accepted"});
                Ok(sent)
            }
            Err(error) => Ok(
                json!({"ok":false,"code":409,"threadId":id,"conversationId":id,
                "permissionMode":payload["permissionMode"],
                "outcomeUnknown":true,"message":format!("会话已创建，首条消息结果待核对：{error}"),
                "firstTurn":{"status":"outcome-unknown"}}),
            ),
        }
    }

    async fn set_goal(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let existing = self
            .runtime
            .request("thread/goal/get", json!({"threadId":id}), None)
            .await?;
        if !existing["goal"].is_null() && existing["goal"]["status"] != "complete" {
            return Err(error(409, "此会话已有未结束的目标"));
        }
        let mut first = payload.clone();
        let objective = required(payload, "prompt")?.trim().to_owned();
        first["prompt"] = json!(format!("/goal {objective}"));
        first["clientUserMessageId"] = json!(uuid::Uuid::new_v4().to_string());
        let mut sent = self.start_turn(id, &first, authorization).await?;
        let goal = self
            .runtime
            .request(
                "thread/goal/set",
                json!({"threadId":id,"objective":objective,
            "status":"active"}),
                Some(authorization),
            )
            .await;
        match goal {
            Ok(goal) => {
                sent["goal"] = goal["goal"].clone();
                sent["goalSubmission"] = json!({"threadId":id,"phase":"complete","firstTurnAccepted":true,"goalSet":"succeeded"});
                Ok(sent)
            }
            Err(error) => Ok(
                json!({"ok":false,"code":409,"threadId":id,"outcomeUnknown":true,
                "message":format!("首条目标消息已发送，目标状态待核对：{error}"),
                "goalSubmission":{"threadId":id,"phase":"goalSet","firstTurnAccepted":true,"goalSet":"unknown"}}),
            ),
        }
    }

    async fn update_goal(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let current = self
            .runtime
            .request("thread/goal/get", json!({"threadId":id}), None)
            .await?;
        let current = &current["goal"];
        if current["createdAt"] != payload["expectedCreatedAt"]
            || current["objective"] != payload["expectedObjective"]
            || current["status"] != payload["expectedStatus"]
        {
            return Err(error(409, "目标已变化，请重新读取"));
        }
        let operation = payload["operation"].as_str().unwrap_or("edit");
        let response = if operation == "delete" {
            self.runtime
                .request(
                    "thread/goal/clear",
                    json!({"threadId":id}),
                    Some(authorization),
                )
                .await?;
            json!({"goal":null})
        } else {
            let status = match operation {
                "pause" => json!("paused"),
                "resume" => json!("active"),
                _ => current["status"].clone(),
            };
            self.runtime
                .request(
                    "thread/goal/set",
                    json!({"threadId":id,"objective":payload["objective"],
                "status":status}),
                    Some(authorization),
                )
                .await?
        };
        self.projection
            .write()
            .await
            .threads
            .entry(id.to_owned())
            .or_insert_with(|| json!({}))["goal"] = response["goal"].clone();
        Ok(json!({"ok":true,"threadId":id,"goal":response["goal"]}))
    }

    pub(super) async fn respond(
        &self,
        id: &str,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let method = required(payload, "method")?;
        let request = self
            .projection
            .read()
            .await
            .requests
            .values()
            .find(|r| {
                r["params"]["threadId"] == id
                    && r["id"] == payload["requestId"]
                    && r["method"] == method
            })
            .cloned()
            .ok_or_else(|| error(409, "此审批或询问不属于当前服务连接，或已结束"))?;
        let result = approval_response(action, method, payload, &request)?;
        let generation = required(&request, "_generation")?;
        self.runtime
            .respond(generation, request["id"].clone(), result, authorization)
            .await?;
        self.projection
            .write()
            .await
            .resolve(&super::projection::request_key(generation, &request["id"]));
        Ok(json!({"ok":true,"threadId":id}))
    }

    async fn answer_async(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let request_id = required(payload, "requestId")?;
        let key = format!("{id}:{request_id}");
        if self
            .store
            .lock()
            .await
            .data
            .answered_questions
            .contains_key(&key)
        {
            return Err(error(409, "此回答已提交或结果待核对"));
        }
        let current = self.thread(&json!({"threadId":id})).await?;
        let request = current["thread"]["requests"]
            .as_array()
            .and_then(|requests| {
                requests.iter().find(|r| {
                    r["id"] == request_id && r["method"] == "remote/requestUserInputAsync"
                })
            })
            .ok_or_else(|| error(409, "此问题已结束或状态已变化"))?;
        let reply = async_reply_message(request, payload)?;
        let skip = reply.is_none();
        let message = reply
            .unwrap_or_else(|| json!({"clientUserMessageId":uuid::Uuid::new_v4().to_string()}));
        let mut store = self.store.lock().await;
        let permit = authorization.prepare_dispatch().await?;
        permit.commit(|| {
            store.commit(|data|{
            data.answered_questions.insert(key.clone(),json!({"state":if skip {"skipped"} else {"sending"},"clientUserMessageId":message["clientUserMessageId"]}));Ok(())
        })
        })?;
        drop(store);
        if !skip {
            self.steer(id, inputs(&message)?, &message, authorization)
                .await?;
            self.store.lock().await.commit(|data| {
                data.answered_questions.get_mut(&key).unwrap()["state"] = json!("accepted");
                Ok(())
            })?;
        }
        let remaining_async: Vec<Value> = {
            let store = self.store_read();
            current["thread"]["requests"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|r| {
                    r["method"] == "remote/requestUserInputAsync"
                        && r["id"] != request_id
                        && !store
                            .0
                            .answered_questions
                            .contains_key(&format!("{id}:{}", r["id"].as_str().unwrap_or("")))
                })
                .cloned()
                .collect()
        };
        let mut projection = self.projection.write().await;
        let keys: Vec<_> = projection
            .requests
            .iter()
            .filter(|(_, r)| r["id"] == request_id && r["params"]["threadId"] == id)
            .map(|(key, _)| key.clone())
            .collect();
        if keys.is_empty() {
            // 仅从历史轮次重建的异步问答不在 projection.requests 中，必须主动推进 requestsRevision 并通知各端同步移除。
            projection.notify_async_questions_changed(id, remaining_async);
        } else {
            for key in keys {
                projection.resolve(&key);
            }
        }
        Ok(json!({"ok":true,"threadId":id,"requestId":request_id,"skipped":skip}))
    }

    pub(super) async fn edit_queue(
        &self,
        id: &str,
        action: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let (editing_active, editing_compacting) = {
            let projection = self.projection.read().await;
            (
                projection.active.get(id).cloned(),
                projection.compactions.contains_key(id),
            )
        };
        let return_draft = action == "removeQueued" && payload["returnDraft"] == true;
        let prepared_draft = if return_draft {
            let message_id = required(payload, "messageId")?;
            let was_side = self.known_side(id).await;
            let (target_payload, expected_at) = if was_side {
                let projection = self.projection.read().await;
                let side = projection
                    .sides
                    .threads
                    .get(id)
                    .ok_or_else(|| error(404, "侧边会话不存在"))?;
                if side.closed || side.closing || side.expired {
                    return Err(error(409, "侧边会话已关闭或过期，不能修改队列"));
                }
                let msg = side
                    .queue
                    .queues
                    .get(id)
                    .into_iter()
                    .flatten()
                    .find(|q| q.id == message_id)
                    .ok_or_else(|| error(409, "队列消息已变化"))?;
                if !["queued", "paused"].contains(&msg.state.as_str()) {
                    return Err(error(409, "消息正在发送或待核对"));
                }
                if msg.compact {
                    return Err(error(400, "排队压缩不能编辑，只能删除或调整顺序"));
                }
                if let Some(expected_cid) = payload.get("expectedClientUserMessageId")
                    && !expected_cid.is_null()
                    && expected_cid != &msg.payload["clientUserMessageId"]
                {
                    return Err(error(409, "队列消息的内容或身份已变化"));
                }
                if let Some(expected_created) = payload.get("expectedCreatedAt")
                    && !expected_created.is_null()
                    && expected_created != &json!(msg.created_at)
                {
                    return Err(error(409, "队列消息的内容或身份已变化"));
                }
                (msg.payload.clone(), msg.created_at)
            } else {
                let store = self.store_read();
                let msg = store
                    .0
                    .queues
                    .get(id)
                    .into_iter()
                    .flatten()
                    .find(|q| q.id == message_id)
                    .ok_or_else(|| error(409, "队列消息已变化"))?;
                if !["queued", "paused"].contains(&msg.state.as_str()) {
                    return Err(error(409, "消息正在发送或待核对"));
                }
                if msg.compact {
                    return Err(error(400, "排队压缩不能编辑，只能删除或调整顺序"));
                }
                if let Some(expected_cid) = payload.get("expectedClientUserMessageId")
                    && !expected_cid.is_null()
                    && expected_cid != &msg.payload["clientUserMessageId"]
                {
                    return Err(error(409, "队列消息的内容或身份已变化"));
                }
                if let Some(expected_created) = payload.get("expectedCreatedAt")
                    && !expected_created.is_null()
                    && expected_created != &json!(msg.created_at)
                {
                    return Err(error(409, "队列消息的内容或身份已变化"));
                }
                (msg.payload.clone(), msg.created_at)
            };
            let restaged = crate::input_files::restage_queued_draft_async(
                self.state_dir.clone(),
                authorization.device.id.clone(),
                target_payload.clone(),
            )
            .await?;
            Some((restaged, expected_at, target_payload, was_side))
        } else {
            None
        };
        let mut mutated = true;
        let was_side = prepared_draft.as_ref().is_some_and(|p| p.3);
        let commit_result: anyhow::Result<Value> = async {
            let mut response = json!({"ok":true,"threadId":id});
            let change = |data: &mut super::store::Data| {
                let queue = data.queues.entry(id.to_owned()).or_default();
                if action == "reorderQueued" {
                    let visible: Vec<_> = queue
                        .iter()
                        .filter(|q| q.state != "editing" && !q.state.starts_with("direct-"))
                        .collect();
                    let ids = payload["messageIds"]
                        .as_array()
                        .ok_or_else(|| error(400, "队列顺序无效"))?;
                    let expected = payload["expectedMessageIds"]
                        .as_array()
                        .ok_or_else(|| error(400, "缺少队列顺序基线"))?;
                    if ids.len() != visible.len()
                        || expected.len() != visible.len()
                        || visible
                            .iter()
                            .zip(expected)
                            .any(|(q, id)| id != &json!(q.id))
                        || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
                        || visible
                            .iter()
                            .any(|q| !["queued", "paused"].contains(&q.state.as_str()))
                        || ids
                            .iter()
                            .any(|id| !visible.iter().any(|q| id == &json!(q.id)))
                    {
                        return Err(error(409, "队列顺序已变化"));
                    }
                    // 只重排仍可见的待发项，取回草稿的槽位留在原处。
                    let mut reordered: Vec<_> = visible.into_iter().cloned().collect();
                    reordered
                        .sort_by_key(|q| ids.iter().position(|id| id == &json!(q.id)).unwrap());
                    for (slot, message) in queue
                        .iter_mut()
                        .filter(|q| q.state != "editing" && !q.state.starts_with("direct-"))
                        .zip(reordered)
                    {
                        *slot = message;
                    }
                    return Ok(());
                }
                if matches!(
                    action,
                    "editQueued" | "cancelQueuedEdit" | "dismissQueuedEdit"
                ) && payload["editId"].is_string()
                {
                    let edit_id = required(payload, "editId")?;
                    if action == "dismissQueuedEdit" {
                        if payload["confirmed"] != true {
                            return Err(error(409, "编辑尚未结束"));
                        }
                        if let Some(edit) = data.edits.get(edit_id) {
                            if edit.thread_id != id {
                                return Err(error(409, "编辑标识不属于此会话"));
                            }
                            if edit.state == "editing" {
                                return Err(error(409, "编辑尚未结束"));
                            }
                            data.edits.remove(edit_id);
                            response["editState"] = json!("dismissed");
                        } else {
                            // 服务端已无该编辑记录（与 /api/read/queueEdit 的 editState: missing / canDismiss: true 对齐），幂等确认结束。
                            response["editState"] = json!("missing");
                        }
                        response["editId"] = json!(edit_id);
                        return Ok(());
                    }
                    let edit = data
                        .edits
                        .get_mut(edit_id)
                        .ok_or_else(|| error(409, "队列编辑已失效"))?;
                    if edit.thread_id != id {
                        return Err(error(409, "编辑标识不属于此会话"));
                    }
                    if edit.state != "editing" {
                        if edit.terminal_fingerprint.as_deref()
                            != Some(&crate::queue_input::operation_fingerprint(action, payload))
                        {
                            return Err(error(409, "这次编辑已按其他内容完成"));
                        }
                        response = edit.result.clone();
                        return Ok(());
                    }
                    let message = queue
                        .iter_mut()
                        .find(|q| q.id == edit.message_id && q.state == "editing")
                        .ok_or_else(|| error(409, "编辑中的队列消息已变化"))?;
                    if action == "editQueued" {
                        message.payload =
                            crate::queue_input::edit_content(&message.payload, payload, false)?;
                        let retained = payload["retainedImageSources"].as_array();
                        if retained.is_some_and(|sources| {
                            sources.iter().any(|source| {
                                !edit.original.payload["images"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .any(|image| *source == json!(image_source(image)))
                            })
                        }) {
                            return Err(error(409, "保留图片的来源已变化"));
                        }
                        let mut images: Vec<_> = edit.original.payload["images"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|i| {
                                retained
                                    .is_none_or(|sources| sources.contains(&json!(image_source(i))))
                            })
                            .cloned()
                            .collect();
                        images.extend(payload["images"].as_array().into_iter().flatten().cloned());
                        // 未传保留列表时会保留旧图；按最终合并后的真实张数和内联大小拒绝超限。
                        if images.len() > super::super::MAX_INPUT_IMAGE_COUNT {
                            return Err(error(400, "每条消息最多保留或新增 8 张图片"));
                        }
                        let inline_bytes = images
                            .iter()
                            .filter(|image| image.get("localPath").is_none())
                            .filter_map(|image| image["size"].as_u64())
                            .fold(0, u64::saturating_add);
                        if inline_bytes > super::super::MAX_INPUT_IMAGES_TOTAL_BYTES as u64 {
                            return Err(error(413, "图片总大小不能超过 12 MiB"));
                        }
                        message.payload["images"] = json!(images);
                        inputs(&message.payload)?;
                    } else {
                        *message = edit.original.clone();
                    }
                    message.state = if action == "cancelQueuedEdit"
                        && (edit.original.state == "paused"
                            || data.queue_gates.get(id).is_some_and(|gate| {
                                matches!(gate.phase.as_str(), "paused" | "recovering")
                            })) {
                        "paused"
                    } else {
                        "queued"
                    }
                    .into();
                    if action == "editQueued" {
                        message.manual_paused = false;
                    }
                    edit.state = if action == "editQueued" {
                        "committed"
                    } else {
                        "canceled"
                    }
                    .into();
                    response["editId"] = json!(edit_id);
                    response["editState"] = json!(&edit.state);
                    response["messageId"] = json!(&message.id);
                    edit.result = response.clone();
                    edit.terminal_fingerprint =
                        Some(crate::queue_input::operation_fingerprint(action, payload));
                    if action == "editQueued" {
                        data.authorize_queue_edit(
                            id,
                            response["messageId"].as_str().unwrap(),
                            editing_active.clone(),
                            editing_compacting,
                        );
                    }
                    return Ok(());
                }
                let confirmed_unknown = action == "removeQueued" && payload["confirmed"] == true;
                let message_id = payload["messageId"].as_str().filter(|s| !s.is_empty());
                let client_id_match = payload["clientUserMessageId"]
                    .as_str()
                    .filter(|s| !s.is_empty());
                let index = if let Some(mid) = message_id {
                    queue
                        .iter()
                        .position(|q| q.id == mid)
                        .ok_or_else(|| error(409, "队列消息已变化"))?
                } else if confirmed_unknown && let Some(cid) = client_id_match {
                    queue
                        .iter()
                        .position(|q| {
                            q.payload["clientUserMessageId"] == cid
                                && matches!(q.state.as_str(), "unknown" | "direct-unknown")
                        })
                        .ok_or_else(|| error(409, "队列消息已变化"))?
                } else {
                    let mid = required(payload, "messageId")?;
                    queue
                        .iter()
                        .position(|q| q.id == mid)
                        .ok_or_else(|| error(409, "队列消息已变化"))?
                };
                let target_id = queue[index].id.clone();
                let message_id = target_id.as_str();
                let removable_unknown = confirmed_unknown
                    && matches!(queue[index].state.as_str(), "unknown" | "direct-unknown");
                if !["queued", "paused"].contains(&queue[index].state.as_str())
                    && !removable_unknown
                {
                    return Err(error(409, "消息正在发送或待核对"));
                }
                if action == "removeQueued" {
                    if let Some((restaged, expected_at, expected_payload, _)) = &prepared_draft {
                        if queue[index].compact {
                            return Err(error(400, "排队压缩不能编辑，只能删除或调整顺序"));
                        }
                        if queue[index].created_at != *expected_at
                            || queue[index].payload != *expected_payload
                        {
                            return Err(error(409, "队列消息的内容或身份已变化"));
                        }
                        response["draft"] = restaged.draft.clone();
                        // 用户要求（2026-12-10）：取回为普通草稿时原子记录其后续可见排队项 ID，供重新入队插回原位；
                        // 即使目标位于队尾也显式返回空数组，使前端能明确区分权威“队尾无锚点”与旧服务缺省字段。
                        let after_ids: Vec<String> = queue[index + 1..]
                            .iter()
                            .filter(|q| !q.state.starts_with("direct-"))
                            .map(|q| q.id.clone())
                            .collect();
                        response["queueInsertBeforeIds"] = json!(after_ids);
                    }
                    let removed = queue.remove(index);
                    response["messageId"] = json!(removed.id);
                    if let Some(cid) = removed.payload["clientUserMessageId"].as_str() {
                        response["clientUserMessageId"] = json!(cid);
                    }
                    return Ok(());
                }
                if action == "pauseQueued" {
                    // 用户要求仅暂停当前这一条排队消息，其他排队项保持正常，也不触发整队级 gate 暂停；
                    // 已处于系统/异常暂停的项保持原系统原因不降级。
                    if queue[index].state == "queued" {
                        queue[index].state = "paused".into();
                        queue[index].manual_paused = true;
                    }
                    response["messageId"] = json!(message_id);
                    return Ok(());
                }
                if action == "resumeQueued" {
                    // 用户要求点击“重试”后仅恢复当前单条手动暂停消息为正常排队状态：
                    // 绝不调用 authorize_queue_edit 覆写现有 waiting/ready/recovering 门禁或冻结兄弟项；
                    // 系统/重启/出错暂停项保持走原有 steerQueued 重试链路，禁止由 resumeQueued 越权放行。
                    if queue[index].state == "paused" && !queue[index].manual_paused {
                        return Err(error(409, "该消息因异常或重启已暂停，请直接重试或引导"));
                    }
                    if queue[index].state == "paused" && queue[index].manual_paused {
                        queue[index].state = "queued".into();
                        queue[index].manual_paused = false;
                        queue[index].device_id = authorization.device.id.clone();
                        queue[index].key_id = authorization.device.key_id.clone();
                    }
                    response["messageId"] = json!(message_id);
                    return Ok(());
                }
                if queue[index].compact {
                    return Err(error(409, "排队压缩不能编辑，只能删除或调整顺序"));
                }
                if payload["originalText"] != queue[index].payload["prompt"]
                    || payload["clientUserMessageId"] != queue[index].payload["clientUserMessageId"]
                    || payload["createdAt"] != queue[index].created_at
                {
                    return Err(error(409, "队列消息的内容或身份已变化"));
                }
                if action == "beginQueuedEdit" {
                    let edit_id = required(payload, "editId")?;
                    if data.edits.contains_key(edit_id) {
                        return Err(error(409, "编辑标识已使用"));
                    }
                    // 用户要求参考 Codex App 的队列编辑逻辑：允许同会话连续取回多条排队消息编辑，
                    // 不按单编辑互斥锁死；各条通过独立 editId 保留原位槽位与原始附件快照（与 Claude / Antigravity 对齐）。
                    let original = queue[index].clone();
                    if let Some(expected) = payload["expectedImageSources"].as_array() {
                        let current: Vec<_> = original.payload["images"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|i| json!(image_source(i)))
                            .collect();
                        if &current != expected {
                            return Err(error(409, "队列图片已变化"));
                        }
                    }
                    queue[index].state = "editing".into();
                    data.edits.insert(
                        edit_id.to_owned(),
                        Edit {
                            thread_id: id.to_owned(),
                            message_id: message_id.to_owned(),
                            state: "editing".into(),
                            original,
                            result: Value::Null,
                            terminal_fingerprint: None,
                        },
                    );
                    response["editId"] = json!(edit_id);
                    response["editState"] = json!("editing");
                    response["messageId"] = json!(message_id);
                    response["message"] = data.edits[edit_id].original.view();
                } else {
                    if crate::quote_refs::has_quotes(&queue[index].payload) {
                        return Err(crate::ApiError::new(
                            409,
                            "该排队消息包含引用内容，请使用新版编辑或撤回后重新发送",
                        )
                        .into());
                    }
                    queue[index].payload["prompt"] = payload["prompt"].clone();
                    // 用户选择方案 A：旧版无 editId 的 editQueued 同步刷新或清理 `_workspaceMentions`，避免编辑删改 `@path` 后残留旧 mention。
                    if let Some(obj) = queue[index].payload.as_object_mut() {
                        if let Some(mentions) = payload.get("_workspaceMentions") {
                            obj.insert("_workspaceMentions".into(), mentions.clone());
                        } else {
                            obj.remove("_workspaceMentions");
                        }
                    }
                    queue[index].state = "queued".into();
                    queue[index].manual_paused = false;
                    inputs(&queue[index].payload)?;
                    response["messageId"] = json!(message_id);
                    // 与新版带 editId 的 editQueued 保持一致：旧版无 editId 编辑提交后同步授权当前条目的门禁，避免系统暂停门禁滞留导致 750ms 空转。
                    data.authorize_queue_edit(
                        id,
                        message_id,
                        editing_active.clone(),
                        editing_compacting,
                    );
                }
                Ok(())
            };
            let is_noop_pause_resume = |data: &super::store::Data| -> bool {
                let Some(message_id) = payload["messageId"].as_str().filter(|s| !s.is_empty())
                else {
                    return false;
                };
                let Some(msg) = data
                    .queues
                    .get(id)
                    .and_then(|queue| queue.iter().find(|q| q.id == message_id))
                else {
                    return false;
                };
                (action == "pauseQueued" && msg.state == "paused")
                    || (action == "resumeQueued" && msg.state == "queued" && !msg.manual_paused)
            };
            if self.known_side(id).await || was_side {
                let permit = authorization.prepare_dispatch().await?;
                let mut projection = self.projection.write().await;
                let side = projection
                    .sides
                    .threads
                    .get_mut(id)
                    .ok_or_else(|| error(404, "侧边会话不存在"))?;
                if side.closed || side.closing || side.expired {
                    return Err(error(409, "侧边会话已关闭或过期，不能修改队列"));
                }
                if is_noop_pause_resume(&side.queue) {
                    mutated = false;
                    response["messageId"] = json!(payload["messageId"].as_str().unwrap_or(""));
                } else if action == "removeQueued"
                    && payload["confirmed"] == true
                    && let Some(cid) = payload["clientUserMessageId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                    && !side.queue.queues.get(id).into_iter().flatten().any(|q| {
                        payload["messageId"].as_str().is_some_and(|mid| q.id == mid)
                            || q.payload["clientUserMessageId"] == cid
                    })
                    && side.sent.get(cid).is_some_and(|(_, r)| {
                        crate::service_transport::is_removable_unknown_side_receipt(r)
                    })
                {
                    // OPT-003：允许人工 confirmed=true 核销卡在 side.sent 中的直发引导 unknown 保护项，避免永久锁死侧边队列。
                    permit.commit(|| {
                        side.sent.remove(cid);
                        side.queue_revision += 1;
                        Ok(())
                    })?;
                    response["clientUserMessageId"] = json!(cid);
                } else {
                    permit.commit(|| side.change_queue(change))?;
                    if action == "removeQueued"
                        && payload["confirmed"] == true
                        && let Some(cid) = response["clientUserMessageId"].as_str()
                        && side.sent.get(cid).is_some_and(|(_, r)| {
                            crate::service_transport::is_removable_unknown_side_receipt(r)
                        })
                    {
                        side.sent.remove(cid);
                    }
                }
            } else {
                let mut store = self.store.lock().await;
                let permit = authorization.prepare_dispatch().await?;
                if is_noop_pause_resume(&store.data) {
                    mutated = false;
                    response["messageId"] = json!(payload["messageId"].as_str().unwrap_or(""));
                } else {
                    permit.commit(|| store.commit(change))?;
                }
            }
            Ok(response)
        }
        .await;
        let mut response = match commit_result {
            Ok(response) => response,
            Err(err) => {
                if let Some((restaged, _, _, _)) = &prepared_draft {
                    restaged.cleanup_orphans();
                }
                return Err(err);
            }
        };
        let snapshot = self.queue(id).await;
        for key in [
            "queueEpoch",
            "queueRevision",
            "queuedMessages",
            "queuedEdits",
        ] {
            response[key] = snapshot[key].clone();
        }
        if mutated {
            self.queue_changed(id).await;
        }
        Ok(response)
    }
}

pub(super) fn payload_hash(payload: &Value) -> String {
    super::super::hash(&serde_json::to_string(payload).unwrap_or_default())
}

pub(super) fn async_reply_message(
    request: &Value,
    payload: &Value,
) -> anyhow::Result<Option<Value>> {
    let response = &payload["response"];
    if response["skip"] == true {
        if response.as_object().is_none_or(|object| object.len() != 1) {
            return Err(error(400, "跳过问题不能同时提交回答"));
        }
        return Ok(None);
    }
    let answers = response["answers"]
        .as_object()
        .ok_or_else(|| error(400, "询问答案无效"))?;
    let questions = request["params"]["questions"]
        .as_array()
        .ok_or_else(|| error(400, "问题内容无效"))?;
    if answers.len() != questions.len() {
        return Err(error(400, "请回答所有问题"));
    }
    let mut replies = Vec::new();
    for question in questions {
        let id = required(question, "id")?;
        let values = answers
            .get(id)
            .and_then(|answer| answer["answers"].as_array())
            .filter(|answers| answers.len() == 1)
            .ok_or_else(|| error(400, "请回答所有问题"))?;
        let answer = values[0]
            .as_str()
            .filter(|answer| !answer.trim().is_empty())
            .ok_or_else(|| error(400, "回答不能为空"))?;
        replies.push(
            json!({"questionItemId":id,"question":question["question"],"answer":answer.trim()}),
        );
    }
    Ok(Some(
        json!({"prompt":format!("<send_user_message_question_reply>\n{}\n</send_user_message_question_reply>",serde_json::to_string(&replies)?),
        "clientUserMessageId":uuid::Uuid::new_v4().to_string()}),
    ))
}

fn image_source(image: &Value) -> String {
    if let Some(path) = image["localPath"].as_str() {
        return path.to_owned();
    }
    use sha2::{Digest, Sha256};
    image["dataUrl"]
        .as_str()
        .and_then(|source| {
            super::super::decode_data_image(source, super::super::MAX_INPUT_IMAGE_BYTES).ok()
        })
        .map(|image| format!("inline:{:x}", Sha256::digest(&image.bytes)))
        .unwrap_or_default()
}

pub(super) fn inputs(payload: &Value) -> anyhow::Result<Vec<Value>> {
    let mut input = Vec::new();
    if let Some(text) = payload["prompt"].as_str().filter(|s| !s.trim().is_empty()) {
        input.push(json!({"type":"text","text":text,"text_elements":[]}));
    }
    let mut seen_mention_paths = std::collections::HashSet::new();
    for file in payload["files"].as_array().into_iter().flatten() {
        let kind = required(file, "kind")?;
        let name = required(file, "name")?;
        let path = required(file, "path")?;
        if !super::super::input_files::staged_attachment_is_readable(
            std::path::Path::new(path),
            kind,
            file["size"].as_u64(),
        ) {
            return Err(error(409, "本机文件或文件夹已不可读，请重新添加"));
        }
        // 文件和文件夹沿用 Codex app-server 的结构化 mention；路径不再写入用户正文。
        // app-server 原生 mention 只接受 name/path；附件类型仅用于 Harness 的校验和界面显示。
        seen_mention_paths.insert(crate::quote_refs::normalize_mention_cmp_path(path));
        input.push(json!({"type":"mention","name":name,"path":path}));
    }
    // OPT-011 + 方案 A：工作区原位整文件引用与行内 `@path` 提及（已在 lib.rs 经工作区严格解析器核验安全范围），
    // 按规范化物理路径去重后映射为 Codex 原生 mention。
    for mention in payload["_workspaceMentions"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if let (Some(name), Some(path)) = (mention["name"].as_str(), mention["path"].as_str())
            && seen_mention_paths.insert(crate::quote_refs::normalize_mention_cmp_path(path))
        {
            input.push(json!({"type":"mention","name":name,"path":path}));
        }
    }
    for image in payload["images"].as_array().into_iter().flatten() {
        // 本机 Codex 使用后端已确认的暂存原图路径；预览图与内联 Data URL 均不进入这个分支。
        if let Some(path) = image["localPath"].as_str() {
            if !super::super::input_files::staged_image_is_readable(
                std::path::Path::new(path),
                image["size"].as_u64(),
            ) {
                return Err(error(409, "本机原图已不可读，请重新添加"));
            }
            input.push(json!({"type":"localImage","path":path}));
        } else {
            input.push(json!({"type":"image","url":required(image,"dataUrl")?}));
        }
    }
    for skill in payload["skills"].as_array().into_iter().flatten() {
        input.push(
            json!({"type":"skill","name":required(skill,"name")?,"path":required(skill,"path")?}),
        );
    }
    if input.is_empty() {
        return Err(error(400, "消息不能为空"));
    }
    Ok(input)
}

fn approval_response(
    action: &str,
    method: &str,
    payload: &Value,
    request: &Value,
) -> anyhow::Result<Value> {
    if action == "approve" {
        let decision = required(payload, "decision")?;
        if !["accept", "acceptForSession", "decline", "cancel"].contains(&decision)
            || request["params"]["availableDecisions"]
                .as_array()
                .is_some_and(|a| !a.contains(&json!(decision)))
        {
            return Err(error(400, "此请求不允许该审批决定"));
        }
        if ![
            "item/commandExecution/requestApproval",
            "item/fileChange/requestApproval",
        ]
        .contains(&method)
        {
            return Err(error(400, "此请求需要回答表单"));
        }
        return Ok(json!({"decision":decision}));
    }
    let response = &payload["response"];
    match method {
        "item/tool/requestUserInput" => {
            let answers = response["answers"]
                .as_object()
                .ok_or_else(|| error(400, "询问答案无效"))?;
            let questions = request["params"]["questions"]
                .as_array()
                .ok_or_else(|| error(400, "询问内容无效"))?;
            if answers
                .keys()
                .any(|id| !questions.iter().any(|q| q["id"] == *id))
                || questions.iter().any(|q| {
                    q["id"].as_str().is_none_or(|id| {
                        answers
                            .get(id)
                            .and_then(|a| a["answers"].as_array())
                            .is_none_or(|a| !a.iter().all(Value::is_string))
                    })
                })
            {
                return Err(error(400, "请用文本回答所有问题"));
            }
            Ok(json!({"answers":answers}))
        }
        "item/permissions/requestApproval" => {
            if !["turn", "session"].contains(&response["scope"].as_str().unwrap_or(""))
                || !response["grant"].is_boolean()
            {
                return Err(error(400, "权限决定无效"));
            }
            Ok(
                json!({"scope":response["scope"],"permissions":if response["grant"]==true {
                request["params"]["permissions"].clone()} else {json!({})}}),
            )
        }
        "mcpServer/elicitation/request" => {
            if !["accept", "decline", "cancel"].contains(&response["action"].as_str().unwrap_or(""))
            {
                return Err(error(400, "回答无效"));
            }
            Ok(response.clone())
        }
        _ => Err(error(400, "不支持的回答类型")),
    }
}
