use super::super::tests::mutate_conversation;
use super::*;
use base64::Engine;
use std::collections::VecDeque;

#[derive(Clone)]
enum Reply {
    Accepted,
    Deferred,
    DeferredNativeDraft,
    Rejected,
    SteerRestricted,
    ControlRejected,
    Unknown,
    CompletedUnknown,
    WrongCommand,
    SyncIdle,
    SyncActive,
    SyncRejected,
    SyncStalled(Arc<tokio::sync::Notify>),
    // 对端因 CLI 一直不响应停止请求而强制结束了它的进程（interrupt 的答复带 forced）。
    Forced,
    PermissionPending,
}

async fn fixture() -> (
    tempfile::TempDir,
    tempfile::TempDir,
    Arc<Claude>,
    Conversation,
    HarnessAuthorization,
    Arc<Mutex<Vec<Value>>>,
    Arc<Mutex<VecDeque<Reply>>>,
) {
    let (directory, service, mut c) = super::super::tests::fixture();
    let (auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    c.shared = true;
    c.native_status = json!({"tempo":"active","state":"working"});
    super::super::tests::insert_conversation(&service, &c).await;
    service
        .controller
        .set(Arc::downgrade(&auth.controller))
        .ok();
    let (process, channel, output) = super::super::tests::mock_duplex_process(
        "queue-fixture",
        json!({
            "models": [{"value": "test-model", "supportedEffortLevels": ["low", "max"]}],
            "commands": [{"name": "compact"}]
        }),
        0,
    );
    service.processes.lock().await.insert(c.id.clone(), process);
    service
        .observed
        .lock()
        .await
        .insert(c.id.clone(), channel.generation.clone());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let replies = Arc::new(Mutex::new(VecDeque::<Reply>::new()));
    let (record, plan, weak, id) = (
        calls.clone(),
        replies.clone(),
        Arc::downgrade(&service),
        c.id.clone(),
    );
    tokio::spawn(async move {
        let mut lines = BufReader::new(output).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let frame: Value = serde_json::from_str(&line).unwrap();
            let request = &frame["request"];
            if request["subtype"] == "shared_sync" {
                let next = {
                    let mut plan = plan.lock().await;
                    if matches!(
                        plan.front(),
                        Some(
                            Reply::SyncIdle
                                | Reply::SyncActive
                                | Reply::SyncRejected
                                | Reply::SyncStalled(_)
                        )
                    ) {
                        plan.pop_front()
                    } else {
                        None
                    }
                };
                if let Some(Reply::SyncStalled(release)) = next {
                    let ch = Arc::clone(&channel);
                    tokio::spawn(async move {
                        release.notified().await;
                        super::super::tests::reply_pending(&ch, &frame, Ok(json!({}))).await;
                    });
                    continue;
                }
                if let Some(state @ (Reply::SyncIdle | Reply::SyncActive)) = &next
                    && let Some(service) = weak.upgrade()
                {
                    let active = matches!(state, Reply::SyncActive);
                    mutate_conversation(&service, &id, |c| {
                        c.native_status = json!({"tempo": if active { "active" } else { "idle" }});
                        c.turns.last_mut().unwrap()["status"] =
                            json!(if active { "inProgress" } else { "completed" });
                    })
                    .await;
                }
                let response = if matches!(next, Some(Reply::SyncRejected)) {
                    // 与真实读取链路一致：保留原因并标记结果未知。发送前的查询失败仍须按未投递处理。
                    Err(
                        dispatched_unknown(ApiError::new(503, "Claude 控制请求失败：状态查询失败"))
                            .into(),
                    )
                } else {
                    Ok(json!({}))
                };
                super::super::tests::reply_pending(&channel, &frame, response).await;
                continue;
            }
            record.lock().await.push(request.clone());
            let reply = plan.lock().await.pop_front().unwrap_or(Reply::Accepted);
            if let Some(service) = weak.upgrade() {
                if request["subtype"] == "shared_send" && matches!(reply, Reply::Accepted) {
                    mutate_conversation(&service, &id, |c| {
                        c.native_status = json!({"tempo": "active", "state": "working"});
                        c.queued_messages.push(json!({
                            "id": request["client_id"],
                            "clientUserMessageId": request["client_id"],
                            "deliveryConfirmed": true
                        }));
                    })
                    .await;
                } else if request["subtype"] == "shared_native_command"
                    && matches!(reply, Reply::Accepted)
                {
                    mutate_conversation(&service, &id, |c| {
                        c.native_control = json!({
                            "compaction": {"state": "pending"},
                            "commands": [{"id": request["id"], "name": "compact", "state": "pending"}]
                        });
                    })
                    .await;
                } else if request["subtype"] == "shared_native_command"
                    && matches!(reply, Reply::CompletedUnknown)
                {
                    mutate_conversation(&service, &id, |current| {
                        current.native_control = json!({
                            "compaction": {"state": "idle"},
                            "commands": [{"id": request["id"], "name": "compact", "state": "completed"}],
                            "compactionEvents": [{"id": request["id"], "status": "completed"}]
                        });
                    })
                    .await;
                }
            }
            let response = match reply {
                Reply::Accepted if request["subtype"] == "shared_native_command" => Ok(
                    json!({"accepted":true,"nativeCommand":{"id":request["id"],"state":"pending"}}),
                ),
                Reply::Accepted => Ok(json!({"accepted":true})),
                Reply::Forced => Ok(json!({"forced":true})),
                Reply::Deferred => Ok(json!({"deferred":true,"accepted":false})),
                Reply::DeferredNativeDraft => Ok(json!({
                    "deferred":true,"accepted":false,
                    "versionRecovery":{"state":"pending","reason":"native_draft"}
                })),
                Reply::Rejected => Err(ApiError::new(409, "尚未投递").into()),
                Reply::SteerRestricted => Err(ApiError::new(
                    409,
                    "Claude 控制请求失败：当前正在压缩或存在待处理审批与问答，不能引导消息",
                )
                .with_error_code("STEER_RESTRICTED")
                .into()),
                Reply::ControlRejected => Err(ApiError::new(
                    503,
                    "Claude 控制请求失败：原生会话仍在其他 CLI 中打开",
                )
                .into()),
                Reply::Unknown | Reply::CompletedUnknown => {
                    Err(ApiError::new(503, "回执未知").after_admission().into())
                }
                Reply::WrongCommand => Ok(json!({"accepted":true,
                    "nativeCommand":{"id":"another-command","name":"compact","state":"pending"}})),
                Reply::PermissionPending => Ok(json!({"permissionPending":true,
                    "nativeSettings":{"permissionMode":"acceptEdits","changes":{
                        "permissionMode":{"id":"pending-permission","requested":"configured",
                        "state":"pending","reason":"原生正在等待审批"}}}})),
                Reply::SyncIdle
                | Reply::SyncActive
                | Reply::SyncRejected
                | Reply::SyncStalled(_) => unreachable!(),
            };
            super::super::tests::reply_pending(&channel, &frame, response).await;
        }
    });
    (directory, auth_directory, service, c, auth, calls, replies)
}

fn payload(c: &Conversation, id: &str) -> Value {
    json!({"threadId":c.id,"clientUserMessageId":id,"prompt":format!("正文-{id}")})
}

fn png_image_attachment(name: &str, bytes: &[u8]) -> Value {
    json!({
        "name": name,
        "mime": "image/png",
        "size": bytes.len(),
        "dataUrl": format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )
    })
}

fn solid_png_attachment(name: &str) -> Value {
    png_image_attachment(name, &crate::tests::encode_solid_rgb_png(1, 1))
}

fn queued_message(id: &str, prompt: &str, created_at: u64) -> Message {
    Message {
        native_command_id: None,
        since: 0,
        compact: false,
        id: id.into(),
        payload: json!({"prompt": prompt, "clientUserMessageId": id}),
        created_at,
        device_id: "device".into(),
        key_id: "key".into(),
        state: "queued".into(),
        direct: false,
        steer: false,
        reason: String::new(),
        manual_paused: false,
        native_intent: None,
        native_edit: None,
        restore_before_ids: Vec::new(),
    }
}

async fn set_conversation_idle(service: &Claude, id: &str) {
    mutate_conversation(service, id, |current| {
        current.native_status = json!({"tempo": "idle"});
        current.turns.last_mut().unwrap()["status"] = json!("completed");
    })
    .await;
}

async fn set_conversation_idle_cleared(service: &Claude, id: &str) {
    mutate_conversation(service, id, |current| {
        current.native_status = json!({"tempo": "idle"});
        current.queued_messages.clear();
        current.turns.last_mut().unwrap()["status"] = json!("completed");
    })
    .await;
}

async fn enqueue_compact(service: &Arc<Claude>, id: &str, auth: &HarnessAuthorization) -> Value {
    service
        .command("compact", &json!({"threadId": id}), auth)
        .await
        .unwrap()
}

async fn enqueue_messages(
    service: &Arc<Claude>,
    c: &Conversation,
    auth: &HarnessAuthorization,
    ids: &[&str],
) {
    for id in ids {
        service
            .command("send", &payload(c, id), auth)
            .await
            .unwrap();
    }
}

async fn steer_queued_cmd(
    service: &Arc<Claude>,
    thread_id: &str,
    message_id: &Value,
    auth: &HarnessAuthorization,
) -> anyhow::Result<Value> {
    service
        .command(
            "steerQueued",
            &json!({"threadId": thread_id, "messageId": message_id}),
            auth,
        )
        .await
}

async fn read_send_state(service: &Claude, thread_id: &str, client_id: &str) -> Value {
    service
        .queue_send_state(&json!({"threadId": thread_id, "clientUserMessageId": client_id}))
        .await
        .unwrap()
}

async fn complete_turn_and_observe(service: &Claude, id: &str, turn_id: &str) {
    mutate_conversation(service, id, |current| {
        current
            .turns
            .push(json!({"id": turn_id, "status": "completed", "_nativeDone": true, "items": []}));
        current
            .remote_queue
            .observe_turns(&current.turns, &current.native_status);
    })
    .await;
}

async fn finish_current_turn_idle(service: &Claude, id: &str) {
    mutate_conversation(service, id, |current| {
        current.native_status = json!({"tempo": "idle"});
        current.queued_messages.clear();
        if let Some(client) = current.remote_queue.awaiting_turn.clone() {
            current.turns.push(
                json!({"id": client, "status": "completed", "_nativeDone": true, "items": []}),
            );
        } else {
            current.turns.last_mut().unwrap()["status"] = json!("completed");
        }
        current
            .remote_queue
            .observe_turns(&current.turns, &current.native_status);
    })
    .await;
}

async fn set_idle_unknown_message(service: &Claude, id: &str, age_ms: u64, sync_created_at: bool) {
    mutate_conversation(service, id, |current| {
        current.native_status = json!({"tempo": "idle"});
        current.turns[0]["status"] = json!("completed");
        let message = &mut current.remote_queue.messages[0];
        message.state = "unknown".into();
        message.since = now_ms() - age_ms;
        if sync_created_at {
            message.created_at = message.since;
        }
    })
    .await;
}

#[tokio::test]
async fn compaction_boundary_deferred_retry_uses_the_current_device_authorization() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    let compact = enqueue_compact(&service, &c.id, &auth).await;
    let mut device = auth.device.clone();
    device.id = "new-compaction-device".into();
    auth.controller
        .auth
        .lock_state()
        .await
        .devices
        .push(device.clone());
    let current_auth = auth
        .controller
        .authorization(device.clone(), Some("steerQueued"));
    set_conversation_idle(&service, &c.id).await;
    replies.lock().await.push_back(Reply::SyncActive);
    let deferred = steer_queued_cmd(&service, &c.id, &compact["messageId"], &current_auth)
        .await
        .unwrap();
    assert_eq!(deferred["deliveryState"], "queued");
    let rebound = service
        .conversation(&c.id)
        .await
        .unwrap()
        .remote_queue
        .messages[0]
        .clone();
    assert_eq!(rebound.device_id, device.id);
    auth.controller
        .auth
        .lock_state()
        .await
        .devices
        .retain(|device| device.id != auth.device.id);
    set_conversation_idle(&service, &c.id).await;
    mutate_conversation(&service, &c.id, |current| {
        // 反事实核对：恢复旧版本遗留的设备绑定时，原有撤销保护会阻止续发。
        current.remote_queue.messages[0].device_id = auth.device.id.clone();
    })
    .await;
    service.drain_remote_queues().await;
    assert!(calls.lock().await.is_empty());
    mutate_conversation(&service, &c.id, |current| {
        current.remote_queue.messages[0].device_id = rebound.device_id;
    })
    .await;
    service.drain_remote_queues().await;
    assert_eq!(
        calls.lock().await.len(),
        1,
        "恢复同次显式重试的有效设备后，压缩应只续发一次"
    );
    assert_eq!(calls.lock().await[0]["subtype"], "shared_native_command");
}

#[tokio::test]
async fn compaction_boundary_retry_rejects_old_attempt_completion() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    let compact = enqueue_compact(&service, &c.id, &auth).await;
    set_conversation_idle(&service, &c.id).await;
    for reply in [Reply::Rejected, Reply::Unknown] {
        replies.lock().await.push_back(reply);
        assert!(
            steer_queued_cmd(&service, &c.id, &compact["messageId"], &auth)
                .await
                .is_err()
        );
    }
    let attempts = calls.lock().await.clone();
    assert_ne!(
        attempts[0]["id"], attempts[1]["id"],
        "明确重试必须取得新的原生命令身份"
    );
    mutate_conversation(&service, &c.id, |current| {
        current
            .remote_queue
            .observe_compaction(&json!({"compactionEvents":[{
        "id":attempts[0]["id"],"status":"completed"}]}));
        assert_eq!(current.remote_queue.messages.len(), 1);
        current
            .remote_queue
            .observe_compaction(&json!({"compactionEvents":[{
        "id":attempts[1]["id"],"status":"completed"}]}));
        assert!(current.remote_queue.messages.is_empty());
        assert!(current.remote_queue.paused, "核对未知回执不能解除原有暂停");
    })
    .await;
}

#[tokio::test]
async fn compaction_boundary_native_completion_precedes_unknown_reply_and_wrong_reply_is_rejected()
{
    for reply in [Reply::CompletedUnknown, Reply::WrongCommand] {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        let compact = enqueue_compact(&service, &c.id, &auth).await;
        set_conversation_idle(&service, &c.id).await;
        replies.lock().await.push_back(reply.clone());
        let result = steer_queued_cmd(&service, &c.id, &compact["messageId"], &auth).await;
        let queue = service.queue(&c.id).await.unwrap();
        if matches!(reply, Reply::CompletedUnknown) {
            assert_eq!(result.unwrap()["deliveryState"], "accepted");
            assert!(queue["queuedMessages"].as_array().unwrap().is_empty());
        } else {
            assert!(result.is_err());
            assert_eq!(
                queue["queuedMessages"][0]["submission"]["status"],
                "outcome-unknown"
            );
        }
        assert_eq!(calls.lock().await.len(), 1, "回包异常不能重发压缩");
    }
}

#[tokio::test]
async fn compaction_boundary_rejected_head_keeps_followers_paused_after_removal() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    let compact = enqueue_compact(&service, &c.id, &auth).await;
    enqueue_messages(&service, &c, &auth, &["follower"]).await;
    set_conversation_idle(&service, &c.id).await;
    replies.lock().await.push_back(Reply::Rejected);
    assert!(
        steer_queued_cmd(&service, &c.id, &compact["messageId"], &auth)
            .await
            .is_err()
    );
    service
        .command(
            "removeQueued",
            &json!({"threadId":c.id,"messageId":compact["messageId"]}),
            &auth,
        )
        .await
        .unwrap();
    service.drain_remote_queues().await;
    assert_eq!(
        calls.lock().await.len(),
        1,
        "删除失败压缩后不能自动发送后续消息"
    );
    assert_eq!(service.queue(&c.id).await.unwrap()["queuePaused"], true);
}

#[tokio::test]
async fn compaction_boundary_unknown_result_accepts_only_the_same_native_attempt() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    let compact = enqueue_compact(&service, &c.id, &auth).await;
    set_conversation_idle(&service, &c.id).await;
    replies.lock().await.push_back(Reply::Unknown);
    assert!(
        steer_queued_cmd(&service, &c.id, &compact["messageId"], &auth)
            .await
            .is_err()
    );
    let command = calls.lock().await[0].clone();
    mutate_conversation(&service, &c.id, |current| {
        for (label, control) in [
            (
                "pending-command-intent",
                json!({"commands":[{"id":command["id"],"name":"compact","state":"pending"}]}),
            ),
            (
                "other-compaction-attempt",
                json!({"compactionEvents":[{"id":"other-attempt","status":"completed"}]}),
            ),
        ] {
            current.remote_queue.observe_compaction(&control);
            assert_eq!(
                current.remote_queue.messages.len(),
                1,
                "{label}: 意图或其它压缩不能确认原请求"
            );
        }
        current.remote_queue.observe_compaction(&json!({
            "compactionEvents":[{"id":command["id"],"status":"completed"}]
        }));
        assert!(
            current.remote_queue.messages.is_empty(),
            "相同原生命令的完成证据必须解除未知队列项"
        );
        assert!(current.remote_queue.awaiting_compaction.is_none());
    })
    .await;
}

#[tokio::test]
async fn manual_compaction_queues_with_messages_and_waits_for_its_own_terminal_status() {
    for outcome in ["completed", "failed", "interrupted", "unknown"] {
        let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        let compact = enqueue_compact(&service, &c.id, &auth).await;
        assert_eq!(compact["deliveryState"], "queued");
        let queued = compact["queuedMessages"][0].clone();
        assert_eq!(queued["action"], "compact");
        assert_eq!(queued["text"], "压缩上下文");
        enqueue_messages(&service, &c, &auth, &["after-compact"]).await;
        assert!(
            calls.lock().await.is_empty(),
            "执行中不能派发压缩或后续消息"
        );
        assert!(
            steer_queued_cmd(&service, &c.id, &queued["id"], &auth)
                .await
                .is_err()
        );
        assert!(
            service
                .command(
                    "beginQueuedEdit",
                    &json!({"threadId":c.id,"messageId":queued["id"],"editId":"compact-edit"}),
                    &auth
                )
                .await
                .is_err()
        );
        set_conversation_idle(&service, &c.id).await;
        service.drain_remote_queues().await;
        service.drain_remote_queues().await;
        let command = calls.lock().await[0].clone();
        assert_eq!(command["subtype"], "shared_native_command");
        assert_eq!(command["name"], "compact");
        assert_eq!(
            calls.lock().await.len(),
            1,
            "压缩仅受理或短暂空闲时不能续发"
        );
        mutate_conversation(&service, &c.id, |current| {
            current.native_control = json!({"compaction":{"state":"idle"},
            "commands":[{"id":command["id"],"state":"completed"}],
            "compactionEvents":[{"id":command["id"],"status":outcome}]});
            current
                .remote_queue
                .observe_compaction(&current.native_control);
        })
        .await;
        service.drain_remote_queues().await;
        assert_eq!(
            calls.lock().await.len(),
            if outcome == "completed" { 2 } else { 1 }
        );
        if outcome == "completed" {
            assert_eq!(calls.lock().await[1]["client_id"], "after-compact");
        }
    }
}

#[tokio::test]
async fn manual_compaction_waits_behind_a_turn_blocked_on_native_approval() {
    let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
    service
        .change(|saved| {
            let current = saved.conversations.get_mut(&c.id).unwrap();
            current.native_status = json!({"tempo":"blocked","needs":"permission prompt"});
            Ok(())
        })
        .await
        .unwrap();
    let queued = service
        .command("compact", &json!({"threadId":c.id}), &auth)
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    service.drain_remote_queues().await;
    assert!(
        calls.lock().await.is_empty(),
        "等待当前轮次审批时不能直接派发压缩"
    );
}

#[tokio::test]
async fn manual_compaction_rechecks_running_state_after_applying_model_choice() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    replies.lock().await.extend([
        Reply::SyncIdle,
        Reply::Accepted,
        Reply::Accepted,
        Reply::SyncActive,
    ]);
    let queued = tokio::time::timeout(
        Duration::from_secs(5),
        service.command(
            "compact",
            &json!({"threadId":c.id,"reasoningEffort":"max"}),
            &auth,
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    assert_eq!(queued["queuedMessages"][0]["action"], "compact");
    assert_eq!(calls.lock().await.len(), 2);
    assert_eq!(calls.lock().await[0]["subtype"], "set_model");
    assert_eq!(calls.lock().await[1]["subtype"], "apply_flag_settings");
}

#[tokio::test]
async fn manual_compaction_keeps_idle_direct_and_safe_retry() {
    for reply in [Reply::Accepted, Reply::Rejected, Reply::Unknown] {
        let (directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        let queued = enqueue_compact(&service, &c.id, &auth).await;
        service
            .command("stop", &json!({"threadId":c.id}), &auth)
            .await
            .unwrap();
        set_conversation_idle(&service, &c.id).await;
        service.drain_remote_queues().await;
        assert_eq!(calls.lock().await.len(), 1, "停止后队列保持暂停");
        replies.lock().await.push_back(reply.clone());
        let result = steer_queued_cmd(&service, &c.id, &queued["messageId"], &auth).await;
        let queue = service.queue(&c.id).await.unwrap();
        if matches!(reply, Reply::Accepted) {
            assert!(result.is_ok());
            assert!(queue["queuedMessages"].as_array().unwrap().is_empty());
        } else {
            assert!(result.is_err());
            assert_eq!(
                queue["queuedMessages"][0]["submission"]["status"],
                if matches!(reply, Reply::Unknown) {
                    "outcome-unknown"
                } else {
                    "queued"
                }
            );
            let restored = Claude::open_for_test(directory.path()).unwrap();
            assert_eq!(
                restored.queue(&c.id).await.unwrap()["queuedMessages"][0]["action"],
                "compact"
            );
        }
        service.drain_remote_queues().await;
        assert_eq!(calls.lock().await.len(), 2, "未知或失败压缩不能自动重放");
    }
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    replies.lock().await.push_back(Reply::SyncIdle);
    let direct = enqueue_compact(&service, &c.id, &auth).await;
    assert!(direct["nativeCommand"].is_object());
    assert_ne!(direct["deliveryState"], "queued");
    assert_eq!(calls.lock().await.len(), 1);
}

#[tokio::test]
async fn permission_pending_during_native_approval_does_not_block_direct_send() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    service
        .change(|saved| {
            let current = saved.conversations.get_mut(&c.id).unwrap();
            current.native_status = json!({"tempo":"blocked","sessionStatus":"waiting",
                "needs":"permission prompt"});
            current.permission_mode = Some("plan".into());
            Ok(())
        })
        .await
        .unwrap();
    replies
        .lock()
        .await
        .extend([Reply::PermissionPending, Reply::Accepted]);
    let mut input = payload(&c, "permission-followup");
    input["permissionMode"] = json!("configured");
    let result = service.command("send", &input, &auth).await.unwrap();
    assert_eq!(result["deliveryState"], "accepted");
    let calls = calls.lock().await;
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["subtype"], "set_permission_mode");
    assert_eq!(calls[1]["subtype"], "shared_send");
    assert_eq!(calls[1]["steer"], false);
    assert_eq!(calls[1]["idle_only"], false);
    let current = service.conversation(&c.id).await.unwrap();
    assert_eq!(current.permission_mode.as_deref(), Some("plan"));
    assert_eq!(current.turns[0]["status"], "inProgress");
    assert_ne!(current.turns[0]["_stopRequested"], true);
}

#[tokio::test]
async fn permission_change_while_running_preserves_the_turn_and_reports_pending_state() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    replies.lock().await.push_back(Reply::PermissionPending);
    let result = service
        .set_permissions(&c.id, "configured", &auth)
        .await
        .unwrap();
    assert_eq!(result["permissionPending"], true);
    assert_eq!(result["appliesTo"], "whenReady");
    assert_eq!(result["nativePermissionMode"], "acceptEdits");
    let current = service.conversation(&c.id).await.unwrap();
    assert_eq!(current.permission_mode.as_deref(), Some("configured"));
    assert_eq!(current.turns[0]["status"], "inProgress");
    assert_eq!(
        current.native_control["settings"]["changes"]["permissionMode"]["state"],
        "pending"
    );
    assert_eq!(calls.lock().await.len(), 1);
    assert_eq!(calls.lock().await[0]["subtype"], "set_permission_mode");
}

#[test]
fn queue_image_edit_preserves_selected_original_and_rejects_foreign_sources() {
    let images: Vec<_> = (0..3)
        .map(|color| {
            let mut png = std::io::Cursor::new(Vec::new());
            image::DynamicImage::ImageRgb8(image::ImageBuffer::from_pixel(
                1,
                1,
                image::Rgb([color, 0, 0]),
            ))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
            png_image_attachment(&format!("{color}.png"), png.get_ref())
        })
        .collect();
    let mut original = queued_message("images", "原图", 1);
    original.payload = json!({
        "prompt": "原图",
        "clientUserMessageId": "images",
        "images": [images[0], images[1]],
        "files": [{"kind": "file", "name": "old.txt", "path": "/tmp/old.txt", "size": 1}]
    });
    let mut queue = RemoteQueue {
        messages: vec![original.clone()],
        ..Default::default()
    };
    queue.edit("beginQueuedEdit", &json!({"messageId":"images","editId":"edit-images","clientUserMessageId":"images",
        "originalText":"原图","createdAt":1,"expectedImageSources":[crate::queue_input::image_source(&images[0]),crate::queue_input::image_source(&images[1])]})).unwrap();
    assert!(
        queue
            .edit(
                "editQueued",
                &json!({"editId":"edit-images","prompt":"修改",
        "retainedImageSources":["inline:foreign"]})
            )
            .is_err()
    );
    assert_eq!(queue.messages[0].payload, original.payload);
    queue
        .edit(
            "editQueued",
            &json!({"editId":"edit-images","prompt":"修改",
        "retainedImageSources":[crate::queue_input::image_source(&images[1])],"images":[images[2]],
        "skills":[],"files":[{"kind":"file","name":"new.txt","path":"/tmp/new.txt","size":1}],"retainedFileSources":[]}),
        )
        .unwrap();
    assert_eq!(
        queue.messages[0].payload["images"],
        json!([images[1], images[2]])
    );
    assert_eq!(
        queue.messages[0].payload["files"].as_array().unwrap().len(),
        1
    );
    assert!(
        !queue.messages[0].payload["prompt"]
            .as_str()
            .unwrap()
            .contains("old.txt")
    );
    assert_eq!(queue.messages[0].view(false)["text"], "修改");
    assert!(
        queue
            .edit(
                "editQueued",
                &json!({"editId":"edit-images","prompt":"修改","skills":[],"files":[]})
            )
            .is_err(),
        "终态回执不能忽略附件差异"
    );
}

#[test]
fn editing_queue_validates_combined_retained_and_new_image_size_without_losing_original() {
    let mut bytes = crate::tests::encode_solid_rgb_png(1, 1);
    bytes.resize(4 * 1024 * 1024, 0);
    let image = png_image_attachment("image.png", &bytes);
    let payload = json!({"clientUserMessageId":"image-message","prompt":"原内容","images":[image.clone(),image.clone(),image.clone()]});
    super::super::super::validate_input_images(&payload).unwrap();
    let mut original = queued_message("image-message", "原内容", 1);
    original.payload = payload.clone();
    let mut queue = RemoteQueue {
        messages: vec![original],
        ..Default::default()
    };
    queue
        .edit(
            "beginQueuedEdit",
            &json!({"messageId":"image-message","editId":"image-edit",
        "originalText":"原内容","clientUserMessageId":"image-message","createdAt":1}),
        )
        .unwrap();
    let failure = queue
        .edit(
            "editQueued",
            &json!({"editId":"image-edit","prompt":"修改",
        "images":[image.clone()]}),
        )
        .unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        413
    );
    assert_eq!(queue.messages[0].payload, payload);
    assert_eq!(queue.messages[0].state, "editing");
    queue
        .edit(
            "editQueued",
            &json!({"editId":"image-edit","prompt":"移除旧图后保存",
        "retainedImageSources":[],"images":[image]}),
        )
        .unwrap();
    assert_eq!(
        queue.messages[0].payload["images"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn remote_queue_commit_keeps_other_edits_paused() {
    let mut queue = RemoteQueue {
        messages: vec![
            queued_message("a", "A", 1),
            queued_message("b", "B", 2),
            queued_message("c", "C", 3),
        ],
        ..Default::default()
    };
    queue
        .edit("beginQueuedEdit", &json!({"messageId":"a","editId":"ea","originalText":"A","clientUserMessageId":"a","createdAt":1}))
        .unwrap();
    queue
        .edit("beginQueuedEdit", &json!({"messageId":"b","editId":"eb","originalText":"B","clientUserMessageId":"b","createdAt":2}))
        .unwrap();
    let edits =
        crate::queue_edit::build_queued_edits_snapshot(queue.edit_refs("thread"), "thread", false);
    assert_eq!(edits.len(), 2);
    let visible = queue.messages(&[]);
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0]["id"], "c");

    queue.pause_with_reason("轮次失败暂停");
    queue
        .edit("editQueued", &json!({"editId":"eb","prompt":"B-修改"}))
        .unwrap();
    queue
        .edit("cancelQueuedEdit", &json!({"editId":"ea"}))
        .unwrap();
    assert!(!queue.paused);
    assert_eq!(queue.messages[0].state, "paused");
    assert_eq!(queue.messages[0].reason, "轮次失败暂停");
    assert_eq!(queue.messages[1].state, "queued");
    assert_eq!(queue.messages[2].state, "paused");
    let restored = queue.messages(&[]);
    assert_eq!(restored.len(), 3);
    for (row, (id, text)) in restored
        .iter()
        .zip([("a", "A"), ("b", "B-修改"), ("c", "C")])
    {
        assert_eq!(row["id"], id);
        assert_eq!(row["text"], text);
    }
    let dismissed = queue
        .edit(
            "dismissQueuedEdit",
            &json!({"editId":"non-existent","confirmed":true}),
        )
        .unwrap();
    assert_eq!(dismissed["editState"], "missing");
}

#[tokio::test]
async fn steer_queued_timing_counts_selected_claude_message() {
    let (directory, _auth_directory, service, c, auth, _calls, _) = fixture().await;
    service
        .command("send", &payload(&c, "sibling"), &auth)
        .await
        .unwrap();
    let file = directory.path().join("timing-attachment.txt");
    std::fs::write(&file, b"fixture").unwrap();
    let data_url = solid_png_attachment("timing.png")["dataUrl"]
        .as_str()
        .unwrap()
        .to_owned();
    let input = json!({"threadId":c.id,"prompt":"引导🙂A","clientUserMessageId":"selected",
        "images":[{"dataUrl":data_url},{"dataUrl":data_url}],
        "files":[{"kind":"file","name":"fixture","path":file,"size":7}]});
    // 排队只保存输入，计时仍必须取选中的原始载荷，不能使用只带 messageId 的引导请求。
    service.command("send", &input, &auth).await.unwrap();
    let path = directory.path().join("claude-steer-timing.jsonl");
    let timing = crate::send_timing::Collector::new_with_logger(
        "claude-selected".into(),
        "steerQueued".into(),
        "test-device".into(),
        true,
        &json!({"threadId":c.id,"messageId":"selected"}),
        Instant::now(),
        crate::diagnostic_log::DiagnosticLogger::with_path(path.clone()),
    );
    crate::send_timing::scope(
        timing.clone(),
        service.command(
            "steerQueued",
            &json!({"threadId":c.id,"messageId":"selected"}),
            &auth,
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
            row["event"] == "send_timing.backend" && row["detail"]["requestId"] == "claude-selected"
        })
        .unwrap();
    assert_eq!(row["detail"]["promptChars"], 4);
    assert_eq!(row["detail"]["imageCount"], 2);
    assert_eq!(row["detail"]["fileCount"], 1);
    assert_eq!(row["detail"]["messageId"], "selected");
    assert_eq!(row["detail"]["clientUserMessageId"], "selected");
    assert!(!raw.contains("引导🙂A"));
}

#[tokio::test]
async fn remote_queue_holds_multiple_messages_and_steers_only_selected_message() {
    let (directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
    for id in ["B", "C", "D"] {
        let mut input = payload(&c, id);
        // 引用要单独成段发送，排队期间不能丢掉提问的起始位置。
        input["_quotePromptStart"] = json!(3);
        let result = service.command("send", &input, &auth).await.unwrap();
        assert_eq!(result["deliveryState"], "queued");
    }
    assert!(
        calls.lock().await.is_empty(),
        "执行中排队不能触碰原生输入或模型设置"
    );
    let restored = Claude::open_for_test(directory.path()).unwrap();
    assert_eq!(
        restored.queue(&c.id).await.unwrap()["queuedMessages"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    let result = service
        .command(
            "steerQueued",
            &json!({"threadId":c.id,"messageId":"C"}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(result["scope"], "single");
    assert_eq!(result["turnId"], "C");
    assert_eq!(result["clientId"], "C");
    assert_eq!(result["pendingSteering"], true);
    assert!(result["sentAtMs"].as_u64().is_some_and(|ms| ms > 0));
    let sent = calls.lock().await.clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["subtype"], "shared_send");
    assert_eq!(sent[0]["client_id"], "C");
    assert_eq!(sent[0]["prompt_start"], 3);
    assert_eq!(sent[0]["steer"], true);
    assert_eq!(sent[0]["idle_only"], false);
    let current = service.conversation(&c.id).await.unwrap();
    assert_eq!(current.turns[0]["status"], "inProgress");
    assert_ne!(
        current.turns[0]["_stopRequested"], true,
        "原生引导不能被解释为停止旧轮次"
    );
    assert_eq!(
        current
            .remote_queue
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        ["B", "D"]
    );
    assert_eq!(current.native_id, c.native_id);
    // 阶段 0.6（0.6-3 / P12）：已接收待生效引导进入正文末尾，不再在可见排队区重复显示。
    let queue_after = service.queue(&c.id).await.unwrap();
    let visible_ids: Vec<_> = queue_after["queuedMessages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(visible_ids, ["B", "D"]);
    let history = service.history(&json!({"threadId": c.id})).await.unwrap();
    assert_eq!(
        history["turnIds"].as_array().unwrap().last(),
        Some(&json!("C"))
    );
    let pending_turn = &history["data"][0];
    assert_eq!(pending_turn["id"], "C");
    assert_eq!(pending_turn["items"][0]["clientId"], "C");
    assert_eq!(pending_turn["items"][0]["turnId"], "C");
    assert_eq!(pending_turn["items"][0]["pendingSteering"], true);
    assert!(
        service
            .command(
                "removeQueued",
                &json!({"threadId":c.id,"messageId":"C"}),
                &auth
            )
            .await
            .is_err()
    );
}

#[tokio::test]
async fn deferred_steer_keeps_next_turn_when_the_queue_retries() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    enqueue_messages(&service, &c, &auth, &["B"]).await;
    replies.lock().await.push_back(Reply::Deferred);
    let result = steer_queued_cmd(&service, &c.id, &json!("B"), &auth)
        .await
        .unwrap();
    assert_eq!(result["deliveryState"], "queued");
    let queued = service.conversation(&c.id).await.unwrap();
    assert!(queued.remote_queue.messages[0].steer);

    set_conversation_idle(&service, &c.id).await;
    replies.lock().await.push_back(Reply::Accepted);
    service.drain_remote_queues().await;
    let sent: Vec<_> = calls
        .lock()
        .await
        .iter()
        .filter(|call| call["subtype"] == "shared_send")
        .cloned()
        .collect();
    assert_eq!(sent.last().unwrap()["steer"], true);
}

#[rstest::rstest]
#[case::plain(false)]
#[case::steered(true)]
#[tokio::test]
async fn main_reply_end_without_duration_drains_only_once_after_idle(#[case] steered: bool) {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    replies.lock().await.push_back(Reply::SyncIdle);
    for (id, expected) in [("A", "accepted"), ("B", "queued"), ("C", "queued")] {
        let result = service
            .command("send", &payload(&c, id), &auth)
            .await
            .unwrap();
        assert_eq!(result["deliveryState"], expected);
    }
    let mut started = vec!["A"];
    let mut replied = "u";
    let mut messages = vec![json!({"type":"user","uuid":"u","message":{"content":"问题"}})];
    if steered {
        // 引导并进 A 的那一轮，最终回复只记在引导名下。
        let mut steer = payload(&c, "S");
        steer["sendMode"] = json!("steer");
        let result = service.command("send", &steer, &auth).await.unwrap();
        assert_eq!(result["deliveryState"], "accepted");
        messages.push(json!({"type":"user","uuid":"s","attachment":{"type":"queued_command"},"message":{"content":"引导"}}));
        started.push("S");
        replied = "s";
    }
    messages.push(
        json!({"type":"assistant","uuid":"a","nativeReplyTo":replied,"message":{"id":"response",
        "model":"real","stop_reason":"end_turn","content":[{"type":"text","text":"完成"}]}}),
    );
    let mut frame = json!({"native_id":c.native_id,"clients":{"u":"A","s":"S"},"pending":[],"requests":{},
        "messages":messages});
    frame["native_status"] = json!({"tempo":"idle","state":"idle"});
    service
        .apply_shared_snapshot(&c.id, "native-history-test", &frame, json!({}), false)
        .await
        .unwrap();
    assert_eq!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .awaiting_turn
            .as_deref(),
        Some("A")
    );
    let released = [started.as_slice(), &["B"]].concat();
    for (status, expected) in [
        (json!({"tempo":"active","state":"working"}), &started),
        (
            json!({"tempo":"blocked","state":"blocked","needs":"permission prompt"}),
            &started,
        ),
        (
            json!({"tempo":"idle","state":"idle","needs":"input needed"}),
            &started,
        ),
        (json!({"tempo":"idle","state":"idle"}), &released),
        (json!({"tempo":"idle","state":"idle"}), &released),
    ] {
        frame["native_status"] = status;
        service
            .ingest_shared(&c.id, "queue-fixture", &frame)
            .await
            .unwrap();
        service.drain_remote_queues().await;
        let calls = calls.lock().await;
        let sent: Vec<_> = calls
            .iter()
            .filter(|r| r["subtype"] == "shared_send")
            .map(|r| r["client_id"].as_str().unwrap())
            .collect();
        assert_eq!(&sent, expected);
    }
    assert_eq!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .awaiting_turn
            .as_deref(),
        Some("B")
    );
}

#[test]
fn main_reply_end_requires_final_text_matching_the_input_and_all_tool_results() {
    let user = json!({"type":"user","uuid":"u","message":{"content":"问题"}});
    let mut reply = json!({"type":"assistant","nativeReplyTo":"u","message":{"id":"r","model":"real",
        "stop_reason":"end_turn","content":[{"type":"text","text":"完成"}]}});
    let released = |rows: Vec<Value>| {
        let frame = json!({"clients":{"u":"A","u2":"B","u3":"C"},"messages":rows,"requests":{},
            "native_status":{"tempo":"idle","state":"idle"}});
        let (turns, _, completed) = super::super::project_anchored_history(&frame, "test");
        let mut queue = RemoteQueue {
            awaiting_turn: Some("A".into()),
            ..Default::default()
        };
        queue.observe_turns(&turns, &frame["native_status"]);
        queue.observe_final_reply(&completed);
        queue.awaiting_turn.is_none() && !queue.paused
    };
    for (key, value) in [
        ("stop_reason", json!("max_tokens")),
        ("model", json!("<synthetic>")),
        (
            "content",
            json!([{"type":"thinking","thinking":"结束前的思考"}]),
        ),
    ] {
        let mut invalid = reply.clone();
        invalid["message"][key] = value;
        assert!(!released(vec![user.clone(), invalid]));
    }
    let mut other = reply.clone();
    other["nativeReplyTo"] = json!("u2");
    assert!(!released(vec![user.clone(), other.clone()]));
    assert!(!released(vec![
        user.clone(),
        json!({"type":"user","uuid":"u2","message":{"content":"另一条"}}),
        other.clone()
    ]));
    let mut failure = reply.clone();
    failure["isApiErrorMessage"] = json!(true);
    assert!(!released(vec![user.clone(), failure]));
    let calls = json!({"type":"assistant","message":{"id":"tools","stop_reason":"tool_use",
        "content":[{"type":"tool_use","id":"t1","name":"Bash"},{"type":"tool_use","id":"t2","name":"Bash"}]}});
    let result = |id: &str| json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":id}]}});
    let mut rows = vec![user.clone(), calls.clone(), result("t1"), reply.clone()];
    assert!(!released(rows.clone()));
    rows.push(result("t2"));
    assert!(!released(rows.clone()), "仅补齐工具结果不能代替最终回复");
    reply["message"]["stop_reason"] = json!("stop_sequence");
    rows.push(reply.clone());
    assert!(released(rows.clone()));
    rows.push(calls.clone());
    assert!(!released(rows), "后续工具不能沿用之前的完成证据");

    // 执行中的引导并进同一轮，最终回复只记在最后一条引导名下，等待中的那条也算完成。
    let steer = |id: &str| json!({"type":"user","uuid":id,"attachment":{"type":"queued_command"},"message":{"content":"引导"}});
    let mut rows = vec![
        user,
        calls.clone(),
        result("t1"),
        result("t2"),
        steer("u3"),
        steer("u2"),
    ];
    assert!(!released(rows.clone()), "引导还没有得到回复");
    rows.push(other);
    assert!(released(rows.clone()));
    rows.push(calls);
    assert!(!released(rows), "引导之后又调用工具，说明还没结束");

    // 引导没对上 Elves 的消息编号（例如刚发出就重启）时，同一轮里更早的那条照样算完成；另起的普通消息不算。
    reply["nativeReplyTo"] = json!("u4");
    let user = json!({"type":"user","uuid":"u","message":{"content":"问题"}});
    let next = json!({"type":"user","uuid":"u4","message":{"content":"另一条"}});
    assert!(released(vec![user.clone(), steer("u4"), reply.clone()]));
    assert!(!released(vec![user, next, reply]));
}

#[test]
fn compact_summary_completion_releases_the_real_awaiting_turn_without_pausing() {
    let frame = json!({"clients":{"native-user":"web-client"},"native_status":{"tempo":"idle"},"messages":[
        {"type":"user","uuid":"native-user","message":{"content":"真实消息"}},
        {"type":"user","uuid":"compact","isCompactSummary":true,"isVisibleInTranscriptOnly":true,
            "message":{"content":"内部摘要"}},
        {"type":"assistant","message":{"id":"reply","content":[{"type":"text","text":"完成回复"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":100}
    ]});
    let turns = super::super::project_shared_history(&frame, "reconnected");
    let mut queue = RemoteQueue {
        awaiting_turn: Some("web-client".into()),
        awaiting_started: true,
        ..Default::default()
    };
    queue.observe_turns(&turns, &frame["native_status"]);
    assert!(queue.awaiting_turn.is_none());
    assert!(!queue.paused, "真实完成后现有队列可自然续发，不误判为中断");
}

#[test]
fn failed_latest_turn_pauses_queue_even_without_awaiting_turn_and_blocks_auto_send() {
    let mut queue = RemoteQueue::default();
    let mut first_msg = queued_message("queued-1", "下一条排队消息", 100);
    first_msg.device_id = "dev".into();
    queue.messages.push(first_msg);
    let failed_turns = vec![json!({
        "id": "turn-err",
        "status": "failed",
        "_nativeDone": true,
        "error": {"source": "claude", "message": "API Error: 429 rate limit", "statusCode": 429},
        "items": [{"id": "u1", "type": "userMessage"}]
    })];
    // 即使 awaiting_turn 为空（例如非本队列启动的轮次），最新轮次报错也必须立即暂停队列。
    queue.observe_turns(&failed_turns, &json!({"tempo": "idle"}));
    assert!(queue.paused, "会话返回错误时队列必须立即暂停");
    assert_eq!(queue.messages[0].state, "paused");
    assert_eq!(queue.paused_error_turn_id.as_deref(), Some("turn-err"));

    // 队列仅有一条正在 editing 的消息时遇到失败轮次：应锚定 paused_error_turn_id，
    // 取消编辑时保持 paused，确认提交时解除暂停且不触发 can_auto_send 死锁。
    let mut editing_queue = RemoteQueue::default();
    let mut original_msg = queued_message("queued-edit", "原编辑草稿", 200);
    original_msg.device_id = "dev".into();
    editing_queue.messages.push(original_msg.clone());
    editing_queue
        .edit(
            "beginQueuedEdit",
            &json!({
                "messageId": "queued-edit",
                "editId": "edit-1",
                "originalText": "原编辑草稿",
                "clientUserMessageId": "queued-edit",
                "createdAt": 200
            }),
        )
        .unwrap();
    editing_queue.observe_turns(&failed_turns, &json!({"tempo": "idle"}));
    assert!(editing_queue.paused);
    assert_eq!(
        editing_queue.paused_error_turn_id.as_deref(),
        Some("turn-err")
    );
    editing_queue
        .edit("cancelQueuedEdit", &json!({"editId": "edit-1"}))
        .unwrap();
    assert_eq!(
        editing_queue.messages[0].state, "paused",
        "编辑期间发生错误暂停后，取消编辑必须恢复为 paused 而非 queued"
    );
}

#[test]
fn remote_queue_has_active_queue_covers_native_sending_and_fifo_pause_boundaries() {
    let make = |id: &str, state: &str, direct: bool| {
        let mut msg = queued_message(id, id, 100);
        msg.device_id = "dev".into();
        msg.state = state.into();
        msg.direct = direct;
        msg.manual_paused = state == "paused";
        msg
    };
    let mut q = RemoteQueue::default();
    assert!(!q.has_active_queue(&[]));
    // 原生队列有待执行项 -> true
    assert!(q.has_active_queue(&[json!({"id": "native-1"})]));

    // 仅直发或编辑草稿不算活跃队列
    q.messages.push(make("d1", "sending", true));
    q.messages.push(make("e1", "editing", false));
    assert!(!q.has_active_queue(&[]));

    // 队头 queued -> true；整队暂停 -> false；非直发 sending 优先返回 true
    q.messages.push(make("q1", "queued", false));
    assert!(q.has_active_queue(&[]));
    q.paused = true;
    assert!(!q.has_active_queue(&[]));
    q.messages.push(make("s1", "sending", false));
    assert!(q.has_active_queue(&[]));

    // 队头 paused 或 unknown 阻塞后续 queued -> false
    let mut blocked = RemoteQueue::default();
    blocked.messages.push(make("p1", "paused", false));
    blocked.messages.push(make("q2", "queued", false));
    assert!(!blocked.has_active_queue(&[]));
    blocked.messages[0].state = "unknown".into();
    assert!(!blocked.has_active_queue(&[]));
}

#[test]
fn native_empty_end_clears_waiting_but_does_not_auto_send_the_next_message() {
    let mut queue = RemoteQueue {
        awaiting_turn: Some("web-client".into()),
        awaiting_started: false,
        ..Default::default()
    };
    queue.observe_turns(
        &[json!({"id":"web-client","status":"completed",
        "_nativeDone":true,"_nativeEndedWithoutReply":true})],
        &json!({"tempo":"idle"}),
    );
    assert!(queue.awaiting_turn.is_none());
    assert!(queue.paused, "无回复的原生结束不能当作正常回复后自动续发");
}

#[test]
fn later_native_completion_releases_prior_request_without_resuming_paused_queue() {
    let mut turns = vec![
        json!({"id":"older","status":"completed","_nativeDone":true}),
        json!({"id":"web-client","status":"completed"}),
        json!({"id":"native-notice","status":"completed"}),
    ];
    let idle = json!({"tempo":"idle"});
    let mut queue = RemoteQueue {
        awaiting_turn: Some("web-client".into()),
        awaiting_started: true,
        ..Default::default()
    };
    queue.observe_turns(&turns, &idle);
    assert_eq!(
        queue.awaiting_turn.as_deref(),
        Some("web-client"),
        "更早的完成回执不能释放当前请求"
    );
    turns[2]["_nativeDone"] = json!(true);
    queue.observe_turns(&turns, &idle);
    assert!(
        queue.awaiting_turn.is_none(),
        "后续原生提示轮次的真实完成回执也应释放此前受理请求"
    );
    assert!(!queue.paused);

    queue.awaiting_turn = Some("web-client".into());
    queue.paused = true;
    queue.observe_turns(&turns, &idle);
    assert!(queue.awaiting_turn.is_none());
    assert!(queue.paused, "完成确认不能解除用户已暂停的队列");

    queue.awaiting_turn = Some("web-client".into());
    queue.paused = false;
    turns[2].as_object_mut().unwrap().remove("_nativeDone");
    turns[1]["status"] = json!("interrupted");
    queue.observe_turns(&turns, &idle);
    assert!(queue.awaiting_turn.is_none());
    assert!(queue.paused, "没有后续完成回执的原生中断仍须暂停");
}

#[tokio::test]
async fn remote_queue_unknown_survives_restart_and_never_becomes_retryable() {
    let (directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    enqueue_messages(&service, &c, &auth, &["B"]).await;
    replies.lock().await.push_back(Reply::Unknown);
    assert!(
        steer_queued_cmd(&service, &c.id, &json!("B"), &auth)
            .await
            .is_err()
    );
    let restored = Claude::open_for_test(directory.path()).unwrap();
    let message = restored.queue(&c.id).await.unwrap()["queuedMessages"][0].clone();
    assert_eq!(message["submission"]["status"], "outcome-unknown");
    assert_eq!(message["canSendNow"], false);
    assert!(
        steer_queued_cmd(&service, &c.id, &json!("B"), &auth)
            .await
            .is_err()
    );
    assert_eq!(calls.lock().await.len(), 1);
    mutate_conversation(&service, &c.id, |c| {
        c.native_clients.insert("native-B".into(), "B".into());
        c.remote_queue
            .reconcile(&mut [], &c.native_clients, &[], None);
    })
    .await;
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .messages
            .is_empty()
    );
}

#[test]
fn native_interruption_completion_marker_does_not_resume_the_queue() {
    let mut queue = RemoteQueue {
        awaiting_turn: Some("client".into()),
        awaiting_started: true,
        ..Default::default()
    };
    queue.observe_turns(
        &[
            json!({"id":"client","status":"interrupted","_nativeDone":true,
            "nativeInterruption":{"source":"claude"}}),
        ],
        &json!({"tempo":"idle"}),
    );
    assert!(queue.awaiting_turn.is_none());
    assert!(queue.paused, "已结束的中断轮次不能被当成正常完成后自动续发");
}

#[tokio::test]
async fn only_confirmed_running_enqueues_new_messages() {
    for state in [
        "idle",
        "unknown",
        "unknown-stale-history",
        "old-queue",
        "stale-history",
        "blocked",
    ] {
        let (_directory, _auth_directory, service, c, auth, calls, _replies) = fixture().await;
        if state == "old-queue" {
            enqueue_messages(&service, &c, &auth, &["old"]).await;
            assert!(calls.lock().await.is_empty(), "明确执行中应入队");
        }
        mutate_conversation(&service, &c.id, |current| {
            current.native_status = match state {
                "unknown" | "unknown-stale-history" => json!({}),
                "blocked" => json!({"tempo":"blocked","needs":{"kind":"clarification"}}),
                _ => json!({"tempo":"idle"}),
            };
            if !matches!(state, "stale-history" | "unknown-stale-history") {
                current.turns.last_mut().unwrap()["status"] = json!("completed");
            }
            if state == "old-queue" {
                current.queued_messages.push(json!({"id":"native-old"}));
                current.remote_queue.awaiting_turn = Some("old".into());
            }
        })
        .await;
        let result = service
            .command("send", &payload(&c, "new"), &auth)
            .await
            .unwrap();
        assert_eq!(result["deliveryState"], "accepted", "{state}: {result}");
        assert_eq!(calls.lock().await.len(), 1, "{state} 应直接投递一次");
        let current = service.conversation(&c.id).await.unwrap();
        assert!(current.remote_queue.accepted.contains_key("new"));
        assert_eq!(
            current.remote_queue.messages.len(),
            usize::from(state == "old-queue")
        );
        if state == "old-queue" {
            assert_eq!(current.remote_queue.messages[0].id, "old");
        }
    }
}

#[tokio::test]
async fn new_send_refreshes_activity_before_admission_and_query_failure_stays_unsent() {
    for (reply, cached_active, expected) in [
        (Reply::SyncIdle, true, "accepted"),
        (Reply::SyncActive, false, "queued"),
        (Reply::SyncRejected, true, "failed"),
    ] {
        let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        mutate_conversation(&service, &c.id, |c| {
            c.native_status = json!({"tempo":if cached_active {"active"} else {"idle"}});
            c.turns.last_mut().unwrap()["status"] = json!(if cached_active {
                "inProgress"
            } else {
                "completed"
            });
        })
        .await;
        replies.lock().await.push_back(reply);
        let input = payload(&c, "fresh-status");
        let result = service.command("send", &input, &auth).await;
        if expected == "failed" {
            let failure = result.unwrap_err();
            assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
            assert_eq!(
                failure.to_string(),
                "暂时无法核对 Claude 当前执行状态，本次消息尚未投递（状态查询失败）"
            );
            assert!(
                service.queue(&c.id).await.unwrap()["queuedMessages"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
        } else {
            assert_eq!(result.unwrap()["deliveryState"], expected);
        }
        assert_eq!(
            calls.lock().await.len(),
            usize::from(expected == "accepted")
        );
    }
}

#[tokio::test]
async fn idle_unknown_receipt_does_not_admit_another_waiting_message() {
    let (_directory, _auth_directory, service, c, auth, calls, _replies) = fixture().await;
    enqueue_messages(&service, &c, &auth, &["old"]).await;
    mutate_conversation(&service, &c.id, |current| {
        current.native_status = json!({"tempo":"idle"});
        current.remote_queue.messages[0].state = "unknown".into();
    })
    .await;
    assert!(
        service
            .command("send", &payload(&c, "new"), &auth)
            .await
            .is_err()
    );
    let current = service.conversation(&c.id).await.unwrap();
    assert_eq!(current.remote_queue.messages.len(), 1);
    assert_eq!(current.remote_queue.messages[0].id, "old");
    assert_eq!(current.remote_queue.messages[0].state, "unknown");
    assert!(
        calls.lock().await.is_empty(),
        "未知回执不能触发重发或另建等待项"
    );
}

#[tokio::test]
async fn new_direct_send_rejection_drops_queue_entry_but_preserves_deferred_and_unknown() {
    for reply in [Reply::ControlRejected, Reply::Deferred, Reply::Unknown] {
        let (directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
        set_conversation_idle(&service, &c.id).await;
        let mut input = payload(&c, "first-direct");
        input["images"] = json!([solid_png_attachment("fixture.png")]);
        let original = input.clone();
        replies.lock().await.push_back(reply.clone());
        let result = service.command("send", &input, &auth).await;
        assert_eq!(input, original, "失败不能改写原文字或图片");
        assert_eq!(calls.lock().await.len(), 1, "每次提交只投递一次");
        let restored = Claude::open_for_test(directory.path()).unwrap();
        let queue = restored.queue(&c.id).await.unwrap();
        let state = restored.queue_send_state(&input).await.unwrap();
        if matches!(reply, Reply::ControlRejected) {
            let failure = result.unwrap_err();
            assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
            assert!(queue["queuedMessages"].as_array().unwrap().is_empty());
            let restored = restored.conversation(&c.id).await.unwrap();
            assert!(restored.remote_queue.awaiting_turn.is_none());
            assert!(restored.remote_queue.accepted.is_empty());
            assert_eq!(state["confirmed"], false, "明确拒绝不能被回读误认为已排队");
            service.drain_remote_queues().await;
            assert_eq!(calls.lock().await.len(), 1, "明确拒绝不能随后自动投递");
        } else if matches!(reply, Reply::Deferred) {
            assert_eq!(result.unwrap()["deliveryState"], "queued");
            assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
            assert_eq!(state["confirmed"], true, "原生忙碌时仍支持正常排队");
        } else {
            assert!(
                result
                    .unwrap_err()
                    .downcast_ref::<ApiError>()
                    .unwrap()
                    .outcome_unknown
            );
            assert!(
                queue["queuedMessages"].as_array().unwrap().is_empty(),
                "直接发送的未知意图不能显示为待发送队列"
            );
            let current = restored.conversation(&c.id).await.unwrap();
            assert_eq!(current.remote_queue.messages[0].state, "unknown");
            assert!(current.remote_queue.messages[0].direct);
            assert_eq!(
                state["confirmed"], false,
                "送达未知不能误报已排队或允许重发"
            );
            let repeated = service.command("send", &input, &auth).await.unwrap_err();
            assert!(
                repeated.downcast_ref::<ApiError>().unwrap().outcome_unknown,
                "相同未知消息身份仍保留待核对，不能改报入队成功"
            );
            assert_eq!(calls.lock().await.len(), 1);
        }
    }
}

#[tokio::test]
async fn remote_queue_known_rejection_can_retry_but_native_busy_stays_queued() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    enqueue_messages(&service, &c, &auth, &["B"]).await;
    replies.lock().await.push_back(Reply::Deferred);
    let process = service.processes.lock().await[&c.id].clone();
    let result = service
        .dispatch_remote(&c.id, "B", &process, false, &auth, false)
        .await
        .unwrap();
    assert_eq!(result["deliveryState"], "queued");
    assert_eq!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .messages[0]
            .state,
        "queued"
    );
    replies.lock().await.push_back(Reply::Rejected);
    assert!(
        service
            .dispatch_remote(&c.id, "B", &process, true, &auth, false)
            .await
            .is_err()
    );
    assert_eq!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .messages[0]
            .state,
        "paused"
    );
    service
        .dispatch_remote(&c.id, "B", &process, true, &auth, false)
        .await
        .unwrap();
    assert_eq!(calls.lock().await.len(), 3);
}

#[tokio::test]
async fn version_recovery_draft_pauses_queue_and_blocks_auto_retry() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    set_conversation_idle(&service, &c.id).await;
    replies.lock().await.push_back(Reply::DeferredNativeDraft);
    let result = service
        .command("send", &payload(&c, "draft-blocked"), &auth)
        .await
        .unwrap();
    assert_eq!(result["deliveryState"], "queued");
    let current = service.conversation(&c.id).await.unwrap();
    assert!(current.remote_queue.paused);
    assert_eq!(current.remote_queue.messages[0].state, "paused");
    assert_eq!(
        current.remote_queue.messages[0].reason,
        "Claude 终端有未发送草稿，请先处理后重试"
    );
    assert!(current.remote_queue.awaiting_turn.is_none());

    mutate_conversation(&service, &c.id, |current| {
        current.remote_queue.paused = false;
        current.remote_queue.messages[0].state = "queued".into();
        current.remote_queue.messages[0].reason.clear();
        current.native_control = json!({
            "versionRecovery":{"state":"pending","reason":"native_draft"}
        });
    })
    .await;
    let mut restored = service.conversation(&c.id).await.unwrap();
    restored
        .remote_queue
        .pause_for_version_recovery("native_draft");
    assert_eq!(restored.remote_queue.messages[0].state, "paused");
    assert!(restored.remote_queue.paused);
    service.drain_remote_queues().await;
    assert_eq!(
        calls.lock().await.len(),
        1,
        "旧持久化状态也不能在原生草稿存在时循环重试"
    );
}

#[tokio::test]
async fn remote_queue_auto_sends_one_in_order_and_respects_stop_and_revocation() {
    let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
    enqueue_messages(&service, &c, &auth, &["B", "C", "D"]).await;
    set_conversation_idle_cleared(&service, &c.id).await;
    service.drain_remote_queues().await;
    service.drain_remote_queues().await;
    assert_eq!(calls.lock().await.len(), 1);
    assert_eq!(calls.lock().await[0]["client_id"], "B");
    assert_eq!(calls.lock().await[0]["idle_only"], true);
    set_conversation_idle_cleared(&service, &c.id).await;
    service.drain_remote_queues().await;
    assert_eq!(
        calls.lock().await.len(),
        1,
        "接收后短暂 idle 还不是本轮完成，不能提前续发"
    );
    complete_turn_and_observe(&service, &c.id, "B").await;
    service.drain_remote_queues().await;
    assert_eq!(calls.lock().await[1]["client_id"], "C");
    service
        .command("stop", &json!({"threadId":c.id}), &auth)
        .await
        .unwrap();
    set_conversation_idle_cleared(&service, &c.id).await;
    service.drain_remote_queues().await;
    assert_eq!(
        calls.lock().await.len(),
        3,
        "停止后只增加停止请求，剩余队列保持暂停"
    );
    assert_eq!(calls.lock().await[2]["subtype"], "interrupt");
    mutate_conversation(&service, &c.id, |c| {
        c.remote_queue.paused = false;
        c.remote_queue.awaiting_turn = None;
    })
    .await;
    auth.controller
        .auth
        .lock_state()
        .await
        .devices
        .retain(|d| d.id != auth.device.id);
    service.drain_remote_queues().await;
    assert_eq!(calls.lock().await.len(), 3, "撤销授权后不能自动续发");
    assert_eq!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .messages
            .len(),
        1
    );
}

#[tokio::test]
async fn desktop_queue_auto_sends_without_remote_access_and_stops_with_desktop() {
    let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
    let auth = crate::tests::desktop_authorization(auth).await;
    enqueue_messages(&service, &c, &auth, &["B", "C"]).await;
    set_conversation_idle_cleared(&service, &c.id).await;
    service.drain_remote_queues().await;
    assert_eq!(calls.lock().await.len(), 1);
    assert_eq!(calls.lock().await[0]["client_id"], "B");
    set_conversation_idle_cleared(&service, &c.id).await;
    complete_turn_and_observe(&service, &c.id, "B").await;
    auth.controller.auth.set_desktop_running_for_test(false);
    service.drain_remote_queues().await;
    assert_eq!(calls.lock().await.len(), 1, "本机入口停止后不能继续派发");
}

#[tokio::test]
async fn remote_queue_edit_draft_does_not_block_and_resend_preserves_position() {
    for resend in [false, true] {
        let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
        enqueue_messages(&service, &c, &auth, &["B", "C", "D"]).await;
        let original = service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .messages[0]
            .clone();
        service
            .command(
                "beginQueuedEdit",
                &json!({"threadId":c.id,"messageId":"B","editId":"draft-B",
                    "originalText":"正文-B","clientUserMessageId":"B","createdAt":original.created_at}),
                &auth,
            )
            .await
            .unwrap();
        finish_current_turn_idle(&service, &c.id).await;
        for state in ["paused", "unknown", "sending"] {
            mutate_conversation(&service, &c.id, |current| {
                current.remote_queue.messages[1].state = state.into();
            })
            .await;
            service.drain_remote_queues().await;
            assert!(
                calls.lock().await.is_empty(),
                "跳过编辑草稿不能跳过暂停、发送中或未知结果"
            );
        }
        mutate_conversation(&service, &c.id, |current| {
            current.remote_queue.messages[1].state = "queued".into();
        })
        .await;
        service.drain_remote_queues().await;
        assert_eq!(calls.lock().await[0]["client_id"], "C");
        assert_eq!(
            service
                .conversation(&c.id)
                .await
                .unwrap()
                .remote_queue
                .edits["draft-B"]
                .state,
            "editing",
            "原消息仍是未发送草稿"
        );
        if resend {
            service
                .command(
                    "editQueued",
                    &json!({"threadId":c.id,"editId":"draft-B","prompt":"编辑后-B"}),
                    &auth,
                )
                .await
                .unwrap();
            assert_eq!(
                service
                    .conversation(&c.id)
                    .await
                    .unwrap()
                    .remote_queue
                    .messages
                    .iter()
                    .map(|message| message.id.as_str())
                    .collect::<Vec<_>>(),
                ["B", "D"]
            );
            finish_current_turn_idle(&service, &c.id).await;
            service.drain_remote_queues().await;
        }
        finish_current_turn_idle(&service, &c.id).await;
        service.drain_remote_queues().await;
        assert_eq!(
            calls
                .lock()
                .await
                .iter()
                .map(|request| request["client_id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            if resend {
                vec!["C", "B", "D"]
            } else {
                vec!["C", "D"]
            }
        );
    }
}

#[tokio::test]
async fn remote_queue_edit_reorder_delete_and_recovery_preserve_position_and_images() {
    let (directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
    let image = solid_png_attachment("test.png");
    let source = crate::queue_input::image_source(&image);
    for id in ["B", "C", "D"] {
        let mut input = payload(&c, id);
        if id == "B" {
            input["images"] = json!([image]);
        }
        service.command("send", &input, &auth).await.unwrap();
    }
    service
        .command(
            "reorderQueued",
            &json!({"threadId":c.id,
        "expectedMessageIds":["B","C","D"],"messageIds":["D","B","C"]}),
            &auth,
        )
        .await
        .unwrap();
    assert!(
        service
            .command(
                "reorderQueued",
                &json!({"threadId":c.id,
        "expectedMessageIds":["B","C","D"],"messageIds":["C","B","D"]}),
                &auth
            )
            .await
            .is_err()
    );
    let message = service
        .conversation(&c.id)
        .await
        .unwrap()
        .remote_queue
        .messages[1]
        .clone();
    let begin = json!({"threadId":c.id,"messageId":"B","editId":"edit-B","originalText":"正文-B",
        "clientUserMessageId":"B","createdAt":message.created_at,"expectedImageSources":[source]});
    service
        .command("beginQueuedEdit", &begin, &auth)
        .await
        .unwrap();
    let restored = Claude::open_for_test(directory.path()).unwrap();
    // 2026-12-09 重启恢复契约：不再保留旧版服务端 editing 事务，编辑态转为 canceled，
    // 编辑中消息恢复为系统 paused（manual_paused == false）并保留原位顺序与图片附件。
    let restored_edit = restored
        .queue_edit_state(&json!({"threadId":c.id,"editId":"edit-B"}))
        .await
        .unwrap();
    assert_eq!(restored_edit["editState"], "canceled");
    assert_eq!(restored_edit["canResume"], false);
    assert_eq!(restored_edit["canDismiss"], true);
    let restored_conversation = restored.conversation(&c.id).await.unwrap();
    assert_eq!(
        restored_conversation
            .remote_queue
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        ["D", "B", "C"]
    );
    let restored_b = &restored_conversation.remote_queue.messages[1];
    assert_eq!(restored_b.state, "paused");
    assert!(!restored_b.manual_paused);
    assert_eq!(restored_b.payload["images"], json!([image]));
    let edit = json!({"threadId":c.id,"editId":"edit-B","prompt":"编辑后-B","retainedImageSources":[source]});
    assert_eq!(
        service.command("editQueued", &edit, &auth).await.unwrap()["editState"],
        "committed"
    );
    assert_eq!(
        service.command("editQueued", &edit, &auth).await.unwrap()["editState"],
        "committed"
    );
    assert!(
        service
            .command(
                "editQueued",
                &json!({"threadId":c.id,"editId":"edit-B","prompt":"冲突"}),
                &auth
            )
            .await
            .is_err()
    );
    service
        .command(
            "removeQueued",
            &json!({"threadId":c.id,"messageId":"C"}),
            &auth,
        )
        .await
        .unwrap();
    let current = service.conversation(&c.id).await.unwrap();
    assert_eq!(
        current
            .remote_queue
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        ["D", "B"]
    );
    assert_eq!(
        current.remote_queue.messages[1].payload["prompt"],
        "编辑后-B"
    );
    assert_eq!(
        current.remote_queue.messages[1].payload["images"],
        json!([image])
    );
    let mut second_begin = begin.clone();
    second_begin["editId"] = json!("edit-B2");
    second_begin["originalText"] = json!("编辑后-B");
    service
        .command("beginQueuedEdit", &second_begin, &auth)
        .await
        .unwrap();
    service
        .command(
            "cancelQueuedEdit",
            &json!({"threadId":c.id,"editId":"edit-B2"}),
            &auth,
        )
        .await
        .unwrap();
    let restored = service.conversation(&c.id).await.unwrap();
    assert_eq!(
        restored.remote_queue.messages[1].payload,
        current.remote_queue.messages[1].payload
    );
    assert_eq!(
        read_send_state(&service, &c.id, "B").await["deliveryState"],
        "queued"
    );
    assert!(calls.lock().await.is_empty());
}

#[test]
fn unconfirmed_intent_is_not_native_acceptance_and_dispatching_restarts_as_unknown() {
    let mut message = queued_message("C", "C", 1);
    message.state = "sending".into();
    message.native_intent = Some(json!({"clientUserMessageId":"C","deliveryConfirmed":false}));
    let mut queue = RemoteQueue {
        messages: vec![message],
        ..Default::default()
    };
    recover_claude_queue(&mut queue);
    queue.reconcile(
        &mut [],
        &BTreeMap::new(),
        &[json!({"clientUserMessageId":"C","deliveryConfirmed":false})],
        None,
    );
    assert_eq!(queue.messages[0].state, "unknown");
    assert_eq!(queue.messages(&[])[0]["canSendNow"], false);
    queue.reconcile(
        &mut [],
        &BTreeMap::new(),
        &[json!({"clientUserMessageId":"C","deliveryConfirmed":true})],
        None,
    );
    assert!(queue.messages.is_empty());
    assert!(queue.accepted.contains_key("C"));
}

#[tokio::test]
async fn pausing_an_idle_remote_queue_does_not_interrupt_a_completed_reply_or_touch_cli() {
    let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
    enqueue_messages(&service, &c, &auth, &["B"]).await;
    set_conversation_idle(&service, &c.id).await;
    let result = service
        .command("stop", &json!({"threadId":c.id}), &auth)
        .await
        .unwrap();
    assert_eq!(result["queuePaused"], true);
    let c = service.conversation(&c.id).await.unwrap();
    assert_eq!(c.turns[0]["status"], "completed");
    assert_ne!(c.turns[0]["_stopRequested"], true);
    assert!(calls.lock().await.is_empty());
}

fn recover_claude_queue(queue: &mut RemoteQueue) {
    crate::queue_input::recover_queue_after_restart(
        &mut queue.messages,
        queue.edits.values_mut(),
        &mut queue.paused,
        &mut queue.revision,
        "消息送达结果待核对，未自动重发",
        false,
    );
}

fn tracked(id: &str, state: &str, since: u64, compact: bool) -> Message {
    let mut message = queued_message(id, id, since);
    message.compact = compact;
    message.state = state.into();
    message.direct = true;
    message.since = since;
    message
}

#[test]
fn receipt_recovery_preserves_unknown_messages_regardless_of_age() {
    let mut queue = RemoteQueue {
        messages: vec![
            tracked("old-unknown", "unknown", 1, false),
            tracked("old-sending", "sending", 1, false),
            tracked("old-queued", "queued", 1, false),
            tracked("old-compact", "unknown", 1, true),
        ],
        awaiting_turn: Some("old-sending".into()),
        awaiting_started: true,
        ..Default::default()
    };
    recover_claude_queue(&mut queue);
    let restored: RemoteQueue =
        serde_json::from_value(serde_json::to_value(&queue).unwrap()).unwrap();
    assert_eq!(restored.messages.len(), 4);
    assert_eq!(restored.messages[0].state, "unknown");
    assert_eq!(restored.messages[1].state, "unknown");
    assert_eq!(restored.messages[2].state, "queued");
    assert_eq!(restored.messages[3].state, "unknown");
    assert!(restored.abandoned.is_empty());
    assert_eq!(restored.awaiting_turn.as_deref(), Some("old-sending"));
}

#[tokio::test]
async fn receipt_from_legacy_timeout_is_not_proof_of_non_delivery() {
    let (_directory, _auth_directory, service, c, _auth, _calls, _replies) = fixture().await;
    mutate_conversation(&service, &c.id, |current| {
        current.remote_queue.abandoned.insert("old".into(), 1);
    })
    .await;
    let state = read_send_state(&service, &c.id, "old").await;
    assert_eq!(state["deliveryState"], "unknown");
    assert_eq!(state["confirmed"], false);
}

#[tokio::test]
async fn an_idle_unknown_message_keeps_its_receipt_and_does_not_allow_resend() {
    let (_directory, _auth_directory, service, c, auth, calls, _replies) = fixture().await;
    enqueue_messages(&service, &c, &auth, &["old"]).await;
    // 原生已经空闲且长期没有接收记录，仍不足以证明此消息未送达。
    set_idle_unknown_message(&service, &c.id, 1_000, false).await;
    let state = read_send_state(&service, &c.id, "old").await;
    assert_eq!(state["deliveryState"], "unknown");
    assert!(
        service
            .command("send", &payload(&c, "blocked"), &auth)
            .await
            .is_err(),
        "不能越过未知消息"
    );

    mutate_conversation(&service, &c.id, |current| {
        // 年龄取 since 与创建时间中较晚者，两者都要调早。
        let message = &mut current.remote_queue.messages[0];
        message.since = now_ms() - 600_000;
        message.created_at = message.since;
    })
    .await;
    let state = read_send_state(&service, &c.id, "old").await;
    assert_eq!(state["deliveryState"], "unknown");
    assert_eq!(state["confirmed"], false);
    let current = service.conversation(&c.id).await.unwrap();
    assert_eq!(current.remote_queue.messages.len(), 1);
    assert!(current.remote_queue.abandoned.is_empty());
    assert!(calls.lock().await.is_empty(), "读取不能重发旧消息");

    assert!(
        service
            .command("send", &payload(&c, "new"), &auth)
            .await
            .is_err()
    );
    assert!(calls.lock().await.is_empty());
}

/// 迟到的原生记录只确认原消息；等待期间不曾把消息宣告为失败。
#[tokio::test]
async fn a_late_native_receipt_resolves_the_original_unknown_message() {
    let (_directory, _auth_directory, service, c, auth, _calls, _replies) = fixture().await;
    enqueue_messages(&service, &c, &auth, &["late"]).await;
    set_idle_unknown_message(&service, &c.id, 600_000, true).await;
    let closed = read_send_state(&service, &c.id, "late").await;
    assert_eq!(closed["deliveryState"], "unknown");
    mutate_conversation(&service, &c.id, |current| {
        current
            .native_clients
            .insert("native-late".into(), "late".into());
    })
    .await;
    let state = read_send_state(&service, &c.id, "late").await;
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["confirmed"], true);
}

/// 停止的结果必须明确：CLI 不响应时对端会强制结束进程，页面要能区分“已停止”和“已强制停止”。
#[tokio::test]
async fn a_forced_stop_is_reported_while_a_normal_stop_is_not() {
    let (_directory, _auth_directory, service, c, auth, calls, replies) = fixture().await;
    replies.lock().await.push_back(Reply::Forced);
    let forced = service
        .command("stop", &json!({"threadId":c.id}), &auth)
        .await
        .unwrap();
    assert_eq!(forced["forced"], true);
    assert_eq!(calls.lock().await[0]["subtype"], "interrupt");
    let normal = service
        .command("stop", &json!({"threadId":c.id}), &auth)
        .await
        .unwrap();
    assert_eq!(normal["forced"], false);
    assert_eq!(normal["ok"], true);
}

#[test]
fn claude_single_message_pause_and_resume_keeps_siblings_normal_and_respects_fifo() {
    let make = |id: &str, prompt: &str, created_at: u64, compact: bool, direct: bool| {
        let mut message = queued_message(id, prompt, created_at);
        message.compact = compact;
        message.direct = direct;
        message
    };
    let mut queue = RemoteQueue {
        messages: vec![
            make("m1", "第一条", 1, false, false),
            make("m2", "第二条", 2, false, false),
            make("c1", "压缩上下文", 3, true, false),
            make("d1", "直接发送占位", 4, false, true),
        ],
        ..Default::default()
    };

    // 1) 仅暂停第 2 条：第 1 条不受影响，整队级 paused 仍为 false，且响应返回 messageId。
    let (pause_res, changed) = queue
        .edit_with_auth("pauseQueued", &json!({"messageId": "m2"}), None)
        .unwrap();
    assert!(changed);
    assert_eq!(pause_res["messageId"], "m2");
    assert!(!queue.paused, "单条暂停不得置位整队 paused");
    let views = queue.messages(&[]);
    assert_eq!(views[0]["paused"], false);
    assert_eq!(views[0]["manualPaused"], false);
    assert!(views[0]["pausedReason"].is_null());
    assert_eq!(views[1]["paused"], true);
    assert_eq!(views[1]["manualPaused"], true);
    assert_eq!(views[1]["pausedReason"], "已暂停自动发送，点击重试恢复");

    // 重复 pauseQueued 幂等返回 changed == false，带 messageId。
    let (dup_pause, dup_changed) = queue
        .edit_with_auth("pauseQueued", &json!({"messageId": "m2"}), None)
        .unwrap();
    assert!(!dup_changed);
    assert_eq!(dup_pause["messageId"], "m2");

    // 2) 排队压缩项同样支持单条暂停与恢复；direct 占位项不得被命中。
    let (_, compact_paused) = queue
        .edit_with_auth("pauseQueued", &json!({"messageId": "c1"}), None)
        .unwrap();
    assert!(compact_paused);
    assert!(queue.messages[2].manual_paused);
    let (compact_resumed, changed_c) = queue
        .edit_with_auth("resumeQueued", &json!({"messageId": "c1"}), None)
        .unwrap();
    assert!(changed_c);
    assert_eq!(compact_resumed["messageId"], "c1");
    assert_eq!(queue.messages[2].state, "queued");
    assert!(!queue.messages[2].manual_paused);
    assert!(
        queue
            .edit_with_auth("pauseQueued", &json!({"messageId": "d1"}), None)
            .is_err()
    );

    // 3) 恢复单条手动暂停项仅恢复本条，绝不清除整队 paused 或冻结其他项；对已 queued 项重复恢复幂等。
    let (_, m1_paused) = queue
        .edit_with_auth("pauseQueued", &json!({"messageId": "m1"}), None)
        .unwrap();
    assert!(m1_paused);
    queue.paused = true;
    let (resume_res, resumed_changed) = queue
        .edit_with_auth("resumeQueued", &json!({"messageId": "m1"}), None)
        .unwrap();
    assert!(resumed_changed);
    assert_eq!(resume_res["messageId"], "m1");
    assert!(
        queue.paused,
        "单条 resumeQueued 绝不得越权清除整队系统 paused"
    );
    assert_eq!(queue.messages[0].state, "queued");
    assert!(!queue.messages[0].manual_paused);
    assert_eq!(queue.messages[1].state, "paused");
    assert!(queue.messages[1].manual_paused);
    let (_, dup_resume_changed) = queue
        .edit_with_auth("resumeQueued", &json!({"messageId": "m1"}), None)
        .unwrap();
    assert!(!dup_resume_changed);

    // 4) 发生系统整队暂停时，原手动暂停项 m2 同步升级为系统暂停并覆写原因，之后直接调用 resumeQueued 返回 409。
    queue.pause_with_reason("上一轮执行中断，队列已暂停");
    assert!(!queue.messages[1].manual_paused);
    assert_eq!(queue.messages[1].reason, "上一轮执行中断，队列已暂停");
    let sys_err = queue
        .edit_with_auth("resumeQueued", &json!({"messageId": "m2"}), None)
        .unwrap_err();
    assert_eq!(
        sys_err.downcast_ref::<ApiError>().map(|e| e.status_code()),
        Some(409)
    );
    // removeQueued 响应同样返回 messageId，保障回执校验不死锁。
    let (remove_res, removed) = queue
        .edit_with_auth("removeQueued", &json!({"messageId": "m2"}), None)
        .unwrap();
    assert!(removed);
    assert_eq!(remove_res["messageId"], "m2");

    // 5) 手动暂停项进入编辑后若触发 pause_for_version_recovery，编辑原件也必须同步升级为系统暂停，
    // 撤销编辑后不得残留 manual_paused 掩盖版本恢复原因。
    let mut vq = RemoteQueue {
        messages: vec![make("v1", "待编辑", 10, false, false)],
        ..Default::default()
    };
    vq.edit_with_auth("pauseQueued", &json!({"messageId": "v1"}), None)
        .unwrap();
    vq.edit_with_auth(
        "beginQueuedEdit",
        &json!({"messageId":"v1","editId":"ev1","originalText":"待编辑","clientUserMessageId":"v1","createdAt":10}),
        None,
    )
    .unwrap();
    vq.pause_for_version_recovery("native_draft");
    assert!(vq.paused);
    assert!(!vq.edits["ev1"].original.manual_paused);
    assert_eq!(
        vq.edits["ev1"].original.reason,
        "Claude 终端有未发送草稿，请先处理后重试"
    );
    vq.edit_with_auth("cancelQueuedEdit", &json!({"editId": "ev1"}), None)
        .unwrap();
    assert_eq!(vq.messages[0].state, "paused");
    assert!(!vq.messages[0].manual_paused);
    assert_eq!(
        vq.messages[0].reason,
        "Claude 终端有未发送草稿，请先处理后重试"
    );

    // 6) 整队 self.paused == true 下：view 显式 paused:true、pauseQueued 不降级为 manual_paused、
    // freeze_other_queued_if_paused 与 recover() 同步归一化剩余 queued 与 manual_paused 为系统暂停。
    let mut pq = RemoteQueue {
        paused: true,
        messages: vec![
            make("p1", "整队暂停下的新消息", 20, false, false),
            {
                let mut m = make("p2", "手动暂停遗留", 21, false, false);
                m.state = "paused".into();
                m.manual_paused = true;
                m.reason = "已暂停自动发送，点击重试恢复".into();
                m
            },
        ],
        ..Default::default()
    };
    assert_eq!(pq.messages(&[])[0]["paused"], true);
    let (_, downgraded) = pq
        .edit_with_auth("pauseQueued", &json!({"messageId": "p1"}), None)
        .unwrap();
    assert!(
        !downgraded,
        "整队系统暂停期不得把 queued 项降级为 manual_paused"
    );
    assert!(!pq.messages[0].manual_paused);
    pq.freeze_other_queued_if_paused("other");
    assert!(!pq.messages[1].manual_paused);
    assert_eq!(pq.messages[1].reason, "原队列已暂停，请手动重试");

    let mut rq = RemoteQueue {
        paused: true,
        messages: vec![make("r1", "重启前整队暂停项", 30, false, false)],
        ..Default::default()
    };
    recover_claude_queue(&mut rq);
    assert_eq!(rq.messages[0].state, "paused");
    assert!(!rq.messages[0].manual_paused);
    assert_eq!(
        rq.messages[0].reason,
        "服务曾重启，队列已暂停，请核对后手动重试"
    );
}

#[tokio::test]
async fn send_mode_steer_dispatches_directly_skips_model_change_and_falls_back_when_compacting() {
    let (_directory, _auth_directory, service, c, auth, calls, _) = fixture().await;
    // 1) 先放入一条普通排队消息并设原队列处于 paused + awaiting_turn，核对直发引导绝不篡改原队列状态
    let queued = service
        .command("send", &payload(&c, "Q1"), &auth)
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(&c.id).unwrap();
        conv.remote_queue.paused = true;
        conv.remote_queue.awaiting_turn = Some("prev-turn-anchor".into());
    }

    // 2) 执行中带 sendMode: "steer" 与不同思考深度：直接发 shared_send(steer: true)，跳过 set_model，保留 Q1 与原队列门禁
    let steer_payload = json!({
        "threadId": c.id,
        "prompt": "立即引导 Claude",
        "clientUserMessageId": "S1",
        "sendMode": "steer",
        "model": "test-model",
        "reasoningEffort": "max"
    });
    let steered = service
        .command("send", &steer_payload, &auth)
        .await
        .unwrap();
    assert_eq!(steered["deliveryState"], "accepted");
    assert_eq!(steered["steered"], true);
    assert_eq!(steered["turnId"], "S1");
    assert_eq!(steered["clientId"], "S1");
    assert_eq!(steered["pendingSteering"], true);
    assert!(steered["sentAtMs"].as_u64().is_some_and(|ms| ms > 0));
    let sent = calls.lock().await.clone();
    assert_eq!(
        sent.len(),
        1,
        "执行中引导只发 shared_send，不得额外调用 set_model/set_permission_mode"
    );
    assert_eq!(sent[0]["subtype"], "shared_send");
    assert_eq!(sent[0]["client_id"], "S1");
    assert_eq!(sent[0]["steer"], true);
    let current = service.conversation(&c.id).await.unwrap();
    assert!(
        current.remote_queue.paused,
        "执行中直发引导不得清零原队列 paused"
    );
    assert_eq!(
        current.remote_queue.awaiting_turn.as_deref(),
        Some("prev-turn-anchor"),
        "执行中直发引导不得覆写或销毁原队列 awaiting_turn"
    );
    assert_eq!(
        current.remote_queue.messages[0].state, "queued",
        "不得篡改原排队项状态"
    );
    assert_eq!(
        current
            .remote_queue
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        ["Q1"],
        "直发引导成功后应仅保留原远程排队项 Q1"
    );
    // 阶段 0.6（0.6-3 / P12）：直发引导已作为待生效轮次进入正文，不再重复出现在可见排队区。
    let queue_after = service.queue(&c.id).await.unwrap();
    let items = queue_after["queuedMessages"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "Q1");
    assert_eq!(items[0]["remoteQueueSource"], "remote");
    let history = service.history(&json!({"threadId": c.id})).await.unwrap();
    assert_eq!(history["data"][0]["id"], "S1");
    assert_eq!(history["data"][0]["items"][0]["pendingSteering"], true);

    // 3) 压缩态下带 sendMode: "steer" 静默降级入队并附 steeringFallback
    {
        let mut saved = service.saved.lock().await;
        saved.conversations.get_mut(&c.id).unwrap().native_control["compaction"] =
            json!({"state": "running"});
    }
    let fallback = service
        .command(
            "send",
            &json!({
                "threadId": c.id,
                "prompt": "压缩期间引导降级",
                "clientUserMessageId": "S2",
                "sendMode": "steer"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(fallback["deliveryState"], "queued");
    assert_eq!(fallback["steeringFallback"], true);
    assert!(
        fallback["steeringFallbackReason"]
            .as_str()
            .unwrap_or("")
            .contains("压缩")
    );
    assert_eq!(
        calls.lock().await.len(),
        1,
        "压缩期降级入队不得立即调用 shared_send"
    );

    // 4) R3-1 回归：tempo != "blocked" 但 native_status["needs"] 为字符串（"input needed"）时，
    // steerQueued 预检必须识别等待交互并返回 409，不进入 mark_steer / dispatch_remote。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(&c.id).unwrap();
        conv.native_control["compaction"] = json!({"state": "idle"});
        conv.native_status = json!({"tempo": "active", "state": "active", "needs": "input needed"});
        assert!(
            conv.is_waiting_interaction(),
            "字符串 needs='input needed' 必须判定为等待交互"
        );
    }
    let steer_err = steer_queued_cmd(&service, &c.id, &json!("Q1"), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        steer_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409),
        "needs 为字符串时 steerQueued 必须直接返回 409 拒绝"
    );
    assert_eq!(
        calls.lock().await.len(),
        1,
        "409 预检拒绝不得发起 shared_send"
    );
}

#[test]
fn restricted_steer_rollback_restores_siblings_reason_and_editing_originals() {
    let mut queue = RemoteQueue {
        paused: true,
        awaiting_turn: Some("anchor-turn".into()),
        awaiting_started: true,
        ..Default::default()
    };
    let make_msg = |id: &str, state: &str, manual: bool, reason: &str| {
        let mut message = queued_message(id, id, 1);
        message.payload = json!({"prompt": id});
        message.device_id = "dev-a".into();
        message.key_id = "key-a".into();
        message.state = state.into();
        message.manual_paused = manual;
        message.reason = reason.into();
        message.since = 10;
        message
    };
    queue
        .messages
        .push(make_msg("M-target", "queued", false, ""));
    queue
        .messages
        .push(make_msg("M-manual", "paused", true, ""));
    queue
        .messages
        .push(make_msg("M-queued", "queued", false, ""));
    queue.edits.insert(
        "edit-1".into(),
        Edit {
            state: "editing".into(),
            original: make_msg("M-edit", "paused", true, ""),
            result: Value::Null,
            fingerprint: None,
        },
    );
    let mut rollback = queue
        .snapshot_for_steer_rollback("M-target", Some(false))
        .unwrap();
    // 模拟 dispatch_remote 准入修改 + freeze_other_queued_if_paused 冻结兄弟项与编辑草稿
    queue.messages[0].state = "sending".into();
    queue.messages[0].steer = true;
    let (frozen_siblings, frozen_edits) = queue.freeze_other_queued_if_paused("M-target");
    rollback.frozen_siblings = frozen_siblings;
    rollback.frozen_edits = frozen_edits;
    queue.paused = false;
    queue.awaiting_turn = Some("M-target".into());
    queue.awaiting_started = false;
    assert_eq!(queue.messages[1].reason, "原队列已暂停，请手动重试");
    assert_eq!(
        queue.edits["edit-1"].original.reason,
        "原队列已暂停，请手动重试"
    );
    assert!(!queue.edits["edit-1"].original.manual_paused);

    // 1) 正常 409 受限拒发：完整无损事务回滚
    queue.rollback_restricted_steer(&rollback);
    assert!(queue.paused);
    assert_eq!(queue.awaiting_turn.as_deref(), Some("anchor-turn"));
    assert!(queue.awaiting_started);
    assert_eq!(queue.messages[0].state, "queued");
    assert!(!queue.messages[0].steer);
    assert_eq!(queue.messages[1].state, "paused");
    assert!(queue.messages[1].manual_paused);
    assert_eq!(
        queue.messages[1].reason, "",
        "兄弟项 reason 不得残留系统冻结脏文案"
    );
    assert_eq!(queue.messages[2].state, "queued");
    assert_eq!(queue.messages[2].reason, "");
    assert_eq!(queue.edits["edit-1"].original.state, "paused");
    assert!(
        queue.edits["edit-1"].original.manual_paused,
        "编辑中草稿 original 必须恢复手动暂停标记"
    );
    assert_eq!(
        queue.edits["edit-1"].original.reason, "",
        "编辑中草稿 original.reason 必须清零恢复"
    );

    // 2) 并发边界：.await 期间后台快照已结算清空 awaiting_turn 且触发真实轮次报错暂停时，
    // rollback 不得解封新系统暂停、不得清空新错误原因、也不得复活旧 awaiting_turn。
    queue.paused = false;
    queue.awaiting_turn = Some("turn-0".into());
    queue.awaiting_started = true;
    queue.messages[0].steer = true; // 模拟此前 deferred 保留的 nextTurn 标记
    let mut rb2 = queue.snapshot_for_steer_rollback("M-target", None).unwrap();
    queue.messages[0].state = "sending".into();
    let (fs2, fe2) = queue.freeze_other_queued_if_paused("M-target");
    rb2.frozen_siblings = fs2;
    rb2.frozen_edits = fe2;
    queue.awaiting_turn = Some("M-target".into());
    queue.awaiting_started = false;
    // 模拟 .await 期间后台收到轮次失败：整队暂停、兄弟项标错、awaiting_turn 清空
    queue.pause_with_reason("上一轮执行失败，已暂停队列");
    queue.awaiting_turn = None;
    queue.rollback_restricted_steer(&rb2);
    assert!(
        queue.paused,
        "不得把 .await 期间新触发的系统暂停覆盖回 false"
    );
    assert!(
        queue.awaiting_turn.is_none(),
        "不得复活 .await 期间已被结算清空的旧 awaiting_turn"
    );
    assert_eq!(
        queue.messages[0].state, "paused",
        "新系统暂停下未发出目标项应随队保持 paused"
    );
    assert!(
        queue.messages[0].steer,
        "原已带有 deferred steer 标记的项不得被误清零"
    );
    assert_eq!(
        queue.messages[2].state, "paused",
        "不得解冻 .await 期间因轮次失败暂停的兄弟项"
    );
    assert_eq!(queue.messages[2].reason, "上一轮执行失败，已暂停队列");

    // 3) 并发边界：.await 期间未触发暂停，但原轮次已完成结算清空 awaiting_turn，rollback 不得复活旧锚点
    let mut q3 = RemoteQueue {
        paused: false,
        awaiting_turn: Some("turn-finished".into()),
        awaiting_started: true,
        ..Default::default()
    };
    q3.messages.push(make_msg("M-only", "queued", false, ""));
    let rb3 = q3
        .snapshot_for_steer_rollback("M-only", Some(false))
        .unwrap();
    q3.messages[0].state = "sending".into();
    q3.messages[0].steer = true;
    q3.awaiting_turn = Some("M-only".into());
    q3.awaiting_started = false;
    // .await 期间后台结算清空 awaiting_turn
    q3.awaiting_turn = None;
    q3.rollback_restricted_steer(&rb3);
    assert!(
        q3.awaiting_turn.is_none(),
        "已结算清空的 awaiting_turn 不得被 rollback 复活"
    );
    assert_eq!(q3.messages[0].state, "queued");
    assert!(!q3.messages[0].steer);
}

#[tokio::test]
async fn restricted_steer_error_code_rolls_back_normal_steer_but_pauses_compact() {
    // 1) 普通手动引导收到 409/STEER_RESTRICTED：必须无损回滚为 queued，绝不暂停整队或污染兄弟项。
    {
        let (_directory, _auth_directory, service, c, auth, _calls, replies) = fixture().await;
        enqueue_messages(&service, &c, &auth, &["B", "C"]).await;
        replies.lock().await.push_back(Reply::SteerRestricted);
        let failure = steer_queued_cmd(&service, &c.id, &json!("B"), &auth)
            .await
            .unwrap_err();
        let api = failure.downcast_ref::<ApiError>().unwrap();
        assert_eq!(api.status_code(), 409);
        assert_eq!(api.error_code(), Some("STEER_RESTRICTED"));
        let current = service.conversation(&c.id).await.unwrap();
        assert!(
            !current.remote_queue.paused,
            "普通手动引导遇 STEER_RESTRICTED 应无损回滚，不得暂停整队"
        );
        assert_eq!(current.remote_queue.messages[0].id, "B");
        assert_eq!(current.remote_queue.messages[0].state, "queued");
        assert!(!current.remote_queue.messages[0].steer);
        assert!(current.remote_queue.messages[0].reason.is_empty());
        assert_eq!(current.remote_queue.messages[1].id, "C");
        assert_eq!(current.remote_queue.messages[1].state, "queued");
    }

    // 2) compact 即使携带 STEER_RESTRICTED 或普通 409 拒绝，都必须暂停队列保护后续消息不越过压缩边界。
    for reply in [Reply::SteerRestricted, Reply::Rejected] {
        let (_directory, _auth_directory, service, c, auth, _calls, replies) = fixture().await;
        let compact = enqueue_compact(&service, &c.id, &auth).await;
        enqueue_messages(&service, &c, &auth, &["follower"]).await;
        set_conversation_idle(&service, &c.id).await;
        replies.lock().await.push_back(reply);
        let failure = steer_queued_cmd(&service, &c.id, &compact["messageId"], &auth)
            .await
            .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<ApiError>().unwrap().status_code(),
            409
        );
        let current = service.conversation(&c.id).await.unwrap();
        assert!(
            current.remote_queue.paused,
            "compact 遇 409 拒绝（含 STEER_RESTRICTED）必须暂停整队"
        );
        assert_eq!(current.remote_queue.messages[0].state, "paused");
        assert_eq!(current.remote_queue.messages[1].state, "paused");
    }
}

#[tokio::test]
async fn remove_queued_return_draft_preflight_unified_r33_q32() {
    let (_directory, _auth_directory, service, c, auth, _calls, _replies) = fixture().await;
    mutate_conversation(&service, &c.id, |conv| {
        let mut legacy = queued_message("rd-empty", "旧空状态草稿", 100);
        legacy.state.clear();
        let tail = queued_message("rd-tail", "后续排队项", 200);
        let mut sending = queued_message("rd-sending", "发送中项", 300);
        sending.state = "sending".into();
        let mut compact = queued_message("rd-compact", "", 400);
        compact.compact = true;
        let mut direct = queued_message("rd-direct", "直发保护项", 500);
        direct.direct = true;
        conv.remote_queue.messages = vec![legacy, tail, sending, compact, direct];
    })
    .await;

    crate::queue_input::assert_remove_queued_return_draft_preflight(
        &c.id,
        "rd-compact",
        |payload| {
            let service = &service;
            let auth = &auth;
            async move { service.command("removeQueued", &payload, auth).await }
        },
    )
    .await;
}

#[tokio::test]
async fn active_shared_enqueue_degrades_stalled_sync_and_queue_edit_bypasses_session_lock() {
    let (_directory, _auth_directory, service, c, auth, _calls, replies) = fixture().await;
    mutate_conversation(&service, &c.id, |conv| {
        conv.resumed = true;
    })
    .await;
    // 用 Notify 门控模拟 WSL 高负载下 `shared_sync` 持续挂起（未放行前绝不回包）。
    let release_sync = Arc::new(tokio::sync::Notify::new());
    replies
        .lock()
        .await
        .push_back(Reply::SyncStalled(release_sync.clone()));

    // 1) 执行中普通发送：在 shared_sync 仍挂起未放行时，必须在 1.5s 预算后安全降级落盘入队返回 `queued`。
    let queued = tokio::time::timeout(
        Duration::from_secs(5),
        service.command(
            "send",
            &json!({
                "threadId": c.id,
                "prompt": "WSL 压测期间追加排队消息",
                "clientUserMessageId": "cid-stalled-sync-1"
            }),
            &auth,
        ),
    )
    .await
    .expect("shared_sync 挂起未回包时，活跃会话入队应在 1.5s 预算后安全降级返回")
    .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    assert_eq!(queued["confirmed"], true);
    let process = service.processes.lock().await.get(&c.id).cloned().unwrap();
    assert!(
        !process.channel.pending.lock().await.is_empty(),
        "降级返回时挂起的 shared_sync 应仍在后台等待回包"
    );

    // 2) 单会话进程锁 `self.locks[id]` 被其他慢操作持有时，`CommandAction::Queue`（暂停/恢复）绕过该锁直接完成。
    let session_lock = crate::keyed_locks::keyed_lock(&service.locks, &c.id).await;
    let held_guard = session_lock.lock().await;
    let paused = tokio::time::timeout(
        Duration::from_secs(5),
        service.command(
            "pauseQueued",
            &json!({
                "threadId": c.id,
                "messageId": "cid-stalled-sync-1"
            }),
            &auth,
        ),
    )
    .await
    .expect("pauseQueued 不得被单会话进程锁阻塞")
    .unwrap();
    assert_eq!(paused["queuedMessages"][0]["manualPaused"], true);
    drop(held_guard);

    // 3) 放行挂起的 shared_sync 回包，条件轮询确认 `channel.pending` 彻底清空无泄漏残留。
    release_sync.notify_one();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !process.channel.pending.lock().await.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("后台脱离运行的 shared_sync 收尾后必须清空 channel.pending");
}

#[tokio::test]
async fn opt046_1b4_verify_pending_steerings_background_never_wakes_stopped_wsl() {
    let (_dir, service, mut c) = crate::claude::tests::fixture();
    let stopped_distro = "opt046-stopped-steering-verify";
    let _override_guard =
        crate::wsl_gateway::wake_policy::override_wsl_running_for_test(stopped_distro, false);
    service
        .steering_recheck_interval_ms
        .store(25, Ordering::Release);
    c.shared = true;
    c.resumed = true;
    c.config = WslConfig {
        distribution: stopped_distro.into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/claude".into(),
    };
    c.remote_queue.upsert_pending_steering(PendingSteering {
        id: "steer-stopped-1".into(),
        native_uuid: "11111111-1111-4111-8111-111111111111".into(),
        payload: json!({"prompt": "停机 WSL 下的待生效引导"}),
        display_content: json!([{"type":"text","text":"停机 WSL 下的待生效引导"}]),
        device_id: "local".into(),
        key_id: String::new(),
        created_at: 1000,
        sent_at_ms: 1000,
        restore_before_ids: Vec::new(),
        released: false,
        verifying_cancel: false,
        cancel_requested: false,
    });
    crate::claude::tests::insert_conversation(&service, &c).await;

    let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(stopped_distro);
    let b0 =
        crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(stopped_distro);
    service.spawn_verify_pending_steerings(c.id.clone());
    tokio::time::sleep(Duration::from_millis(150)).await;
    service.set_reconnect_enabled(false);
    tokio::time::sleep(Duration::from_millis(50)).await;

    crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(stopped_distro, w0, b0, 1);
    assert!(
        service.processes.lock().await.is_empty(),
        "Stopped WSL 拦截后不得拉起任何会话进程"
    );
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .pending_steering("steer-stopped-1")
            .is_some(),
        "未拿到退出证据前必须保留待生效引导，不误退回"
    );
}
