use super::super::tests::{AUDIT_ACTION_TIMEOUT, audit_fixture};
use super::*;

fn diagnostic_scope() -> (
    tempfile::TempDir,
    crate::diagnostic_log::TestDiagnosticLogGuard,
) {
    let directory = tempfile::tempdir().unwrap();
    // 本组非日志断言用例同样会产生日志，全部持同一守卫，避免并发写入其他测试的全局落点。
    let guard = crate::diagnostic_log::test_log_guard(directory.path().join("steering.jsonl"));
    (directory, guard)
}

const SCRIPT: &str = r#"
        function receive(p) {
            const model={step_index:++globalThis.step,source:'MODEL',type:'GENERIC',status:'DONE'};
            const user={step_index:++globalThis.step,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
                created_at:new Date().toISOString(),content:'<USER_REQUEST>\n'+p.params.prompt[0].text+'\n</USER_REQUEST>'};
            require('fs').appendFileSync(globalThis.receiptPath,JSON.stringify(model)+'\n'+JSON.stringify(user)+'\n');
        }
        if(q.method==='fixture/path') {
            globalThis.receiptPath=q.params.path;globalThis.automatic=q.params.automatic;
            globalThis.step=5;globalThis.prompts=[];
        }
        if(q.method==='session/prompt') {
            globalThis.prompts.push(q);
            if(globalThis.finishNext) {
                globalThis.finishNext=false;
                console.log(JSON.stringify({id:q.id,result:{stopReason:'end_turn'}}));
                return;
            }
            if(globalThis.automatic)receive(q);
            return;
        }
        if(q.method==='fixture/finishNext')globalThis.finishNext=true;
        if(q.method==='fixture/accept')receive(globalThis.prompts[0]);
        if(q.method==='fixture/output')console.log(JSON.stringify({method:'session/update',params:{sessionId:'audit',
            update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'原任务输出'}}}}));
        if(q.method==='fixture/finish') {
            const p=globalThis.prompts.shift();
            console.log(JSON.stringify(q.params.failure?{id:p.id,error:{code:-32603,message:'late native failure'}}
                :{id:p.id,result:{stopReason:'end_turn'}}));
        }
        console.log(JSON.stringify({id:q.id,result:{pending:(globalThis.prompts||[]).length}}));
    "#;

async fn fixture(
    automatic: bool,
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    HarnessAuthorization,
    Arc<ActiveRuntime>,
    PathBuf,
) {
    let (dir, service, auth, runtime) = audit_fixture(SCRIPT, true, true).await;
    let path = dir
        .path()
        .join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
    runtime
        .client
        .request_with_timeout(
            "fixture/path",
            json!({"path":path,"automatic":automatic}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut("antigravity-audit")
        .unwrap()
        .remote_queue
        .enqueue(
            json!({"clientUserMessageId":"queued-1","prompt":"引导内容"}),
            now_ms(),
        );
    (dir, service, auth, runtime, path)
}

async fn pending(runtime: &ActiveRuntime) {
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let result = runtime
                .client
                .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
            if result["pending"] == 1 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

fn send(
    service: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
) -> tokio::task::JoinHandle<anyhow::Result<Value>> {
    let service = service.clone();
    let auth = auth.clone();
    let timing = crate::send_timing::current();
    tokio::spawn(crate::send_timing::optional_scope(timing, async move {
        service
            .command(
                "steerQueued",
                &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
                &auth,
            )
            .await
    }))
}

async fn finish(service: &Antigravity, runtime: &ActiveRuntime, failure: bool) {
    service
        .finish_turn(
            "antigravity-audit",
            "turn-1",
            Ok(json!({"stopReason":"end_turn"})),
        )
        .await;
    assert!(
        service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .active(),
        "原 prompt 返回后，引导的执行尚未结束，不能提前清空执行状态"
    );
    runtime
        .client
        .request_with_timeout(
            "fixture/finish",
            json!({"failure":failure}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .active()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn steering_ack_returns_on_native_input_and_preserves_later_execution_outcome() {
    let (_logs, mut log_guard) = diagnostic_scope();
    for failed in [false, true] {
        let (dir, service, auth, runtime, _) = fixture(true).await;
        let log_path = dir.path().join("steering-timing.jsonl");
        log_guard.set_path(log_path.clone());
        let timing = crate::send_timing::Collector::new(
            "req-steering-timing".into(),
            "steerQueued".into(),
            "test-device".into(),
            true,
            &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
            Instant::now(),
        );
        let result = crate::send_timing::scope(timing.clone(), async {
            tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send(&service, &auth)).await
        })
        .await
        .expect("原生已接收，引导不应等整轮结束")
        .unwrap()
        .unwrap();
        timing.absorb_response("completed", Some(&result), None);
        timing.emit();
        let before_finish = std::fs::read_to_string(&log_path).unwrap();
        assert!(before_finish.contains("agy_prompt_written"));
        assert!(before_finish.contains("agy_transcript_changed"));
        assert!(before_finish.contains("agy_transcript_matched"));
        assert!(before_finish.contains("agy_confirmation_saved"));
        assert!(
            !before_finish.contains("agy_prompt_completed"),
            "收到引导不等于原 RPC 结束"
        );
        assert!(!before_finish.contains("引导内容"), "诊断不得包含消息正文");
        assert_eq!(result["deliveryState"], "accepted");
        assert_eq!(result["executionTransport"], "antigravity-acp-stdio");
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert!(current.active());
        assert_eq!(current.turns[0]["_pendingPrompts"], 2);
        assert!(current.remote_queue.messages.is_empty());
        assert_eq!(current.turns[0]["items"].as_array().unwrap().len(), 1);
        let restored = Antigravity::open_for_test(dir.path()).unwrap();
        let state = restored
            .queue_send_state(
                &json!({"threadId":"antigravity-audit","clientUserMessageId":"queued-1"}),
            )
            .await
            .unwrap();
        assert_eq!(state["deliveryState"], "accepted", "接收确认须能跨重启恢复");
        finish(&service, &runtime, failed).await;
        let after_finish = std::fs::read_to_string(&log_path).unwrap();
        let records: Vec<Value> = after_finish
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect();
        let complete = records
            .iter()
            .find(|row| {
                row["event"] == "send_timing.checkpoint"
                    && row["detail"]["phase"] == "agy_prompt_completed"
            })
            .expect("原 RPC 结束仍保留原请求关联");
        assert_eq!(complete["detail"]["requestId"], "req-steering-timing");
        assert_eq!(complete["detail"]["ok"], !failed);
        let backend = records
            .iter()
            .find(|row| row["event"] == "send_timing.backend")
            .unwrap();
        assert_eq!(backend["detail"]["confirmBy"], "transcript_receipt");
        assert_eq!(backend["detail"]["messageId"], "queued-1");
        assert!(backend["detail"]["stages"]["agyTranscriptReadMs"].is_u64());
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(
            current.turns[0]["status"],
            if failed { "failed" } else { "completed" }
        );
        if failed {
            assert_eq!(
                current.turns[0]["error"]["nativeMessage"],
                "late native failure"
            );
        }
        assert_eq!(current.turns[0]["items"].as_array().unwrap().len(), 1);
        assert!(
            current.remote_queue.messages.is_empty(),
            "执行失败不能把已接收引导重新排队"
        );
        runtime.client.close().await;
    }
}

#[tokio::test]
async fn steering_ack_does_not_use_original_output_repeated_text_or_another_user_input() {
    use std::io::Write;
    let (_logs, _log_guard) = diagnostic_scope();
    for case in ["no-record", "repeated", "other-input"] {
        let (_dir, service, auth, runtime, path) = fixture(false).await;
        if case == "repeated" {
            service
                .saved
                .lock()
                .await
                .conversations
                .get_mut("antigravity-audit")
                .unwrap()
                .turns[0]["items"] = json!([{"id":"old","clientId":"old","type":"userMessage","content":[{"type":"text","text":"引导内容"}]}]);
        }
        let mut sending = send(&service, &auth);
        pending(&runtime).await;
        runtime
            .client
            .request_with_timeout("fixture/output", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        if case == "other-input" {
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            writeln!(file, "{}", json!({"step_index":6,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
                "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n另一条输入\n</USER_REQUEST>"})).unwrap();
        }
        if case != "no-record" {
            runtime
                .client
                .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(350), &mut sending)
                .await
                .is_err(),
            "{case}"
        );
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(current.remote_queue.messages[0].state, "sending");
        assert!(
            !current.turns[0]["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["clientId"] == "queued-1")
        );
        finish(&service, &runtime, false).await;
        assert_eq!(sending.await.unwrap().unwrap()["deliveryState"], "accepted");
        runtime.client.close().await;
    }
}

#[tokio::test]
async fn steering_ack_survives_cancelled_waiter_without_repeating_the_prompt() {
    let (_logs, _log_guard) = diagnostic_scope();
    let (_dir, service, auth, runtime, _) = fixture(false).await;
    let sending = send(&service, &auth);
    pending(&runtime).await;
    sending.abort();
    let _ = sending.await;
    runtime
        .client
        .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while !service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .remote_queue
            .messages
            .is_empty()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let state = service
        .queue_send_state(&json!({"threadId":"antigravity-audit","clientUserMessageId":"queued-1"}))
        .await
        .unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(
        runtime
            .client
            .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap()["pending"],
        1
    );
    finish(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_ack_rejects_a_changed_native_session() {
    let (_logs, _log_guard) = diagnostic_scope();
    let (_dir, service, auth, runtime, _) = fixture(false).await;
    let sending = send(&service, &auth);
    pending(&runtime).await;
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut("antigravity-audit")
        .unwrap()
        .native_id = "different-native".into();
    runtime
        .client
        .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    let current = service.conversation("antigravity-audit").await.unwrap();
    assert_eq!(current.remote_queue.messages[0].state, "unknown");
    assert!(current.turns[0]["items"].as_array().unwrap().is_empty());
    finish(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_ack_idle_fallback_applies_queued_options_without_reopening_the_old_turn() {
    let (_logs, _log_guard) = diagnostic_scope();
    let (_dir, service, _auth, runtime, _) = fixture(false).await;
    let lifecycle = service.lifecycle_gate.read().await;
    let guard = service.lock("antigravity-audit").await.lock_owned().await;
    service
        .finish_turn(
            "antigravity-audit",
            "turn-1",
            Ok(json!({"stopReason":"end_turn"})),
        )
        .await;
    let message = {
        let mut saved = service.saved.lock().await;
        let message = &mut saved
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .remote_queue
            .messages[0];
        message.payload["model"] = json!("new-model");
        message.payload["reasoningEffort"] = json!("low");
        message.payload["permissionMode"] = json!("auto");
        message.clone()
    };
    runtime
        .client
        .request_with_timeout("fixture/finishNext", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    let result = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        service.deliver_queued("antigravity-audit", message, true, guard, lifecycle),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result["deliveryState"], "accepted");
    assert_ne!(result["turnId"], "turn-1");
    assert!(result["steered"].is_null());
    let current = service.conversation("antigravity-audit").await.unwrap();
    assert_eq!(current.model, "new-model");
    assert_eq!(current.effort, "low");
    assert_eq!(current.permission_mode.as_deref(), Some("auto"));
    assert_eq!(current.turns[0]["status"], "completed");
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_ack_storage_failure_keeps_the_queue_protected() {
    let (_logs, _log_guard) = diagnostic_scope();
    let (dir, service, auth, runtime, _) = fixture(false).await;
    let sending = send(&service, &auth);
    pending(&runtime).await;
    let blocked =
        crate::storage::block_domain_for_tests(dir.path(), crate::storage::Domain::Antigravity);
    runtime
        .client
        .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    assert!(service.storage_failed.load(Ordering::Acquire));
    assert_eq!(
        service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .remote_queue
            .messages[0]
            .id,
        "queued-1"
    );
    drop(blocked);
    finish(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_ack_returns_immediately_on_superseded_prompt_and_promotes_when_transcript_flushes()
 {
    use std::io::Write;
    let (_logs, mut log_guard) = diagnostic_scope();
    let (dir, service, auth, runtime, path) = fixture(false).await;
    let log_path = dir.path().join("superseded-steering.jsonl");
    log_guard.set_path(log_path.clone());

    // 预置慢步骤进行中的思考条目，还原真实慢步骤场景。
    service
        .handle_session_update(
            "antigravity-audit",
            &json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "慢步骤推理中..." }
            }),
        )
        .await;

    let timing = crate::send_timing::Collector::new(
        "req-steering-superseded".into(),
        "steerQueued".into(),
        "test-device".into(),
        true,
        &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
        Instant::now(),
    );
    let sending = crate::send_timing::scope(timing.clone(), async { send(&service, &auth) }).await;
    pending(&runtime).await;

    // 模拟官方 agy acp 的 FinishSteer：收到引导 prompt 后，前序 prompt 立即以干净 end_turn 返回，
    // 此时慢步骤尚未结束，transcript_full.jsonl 仍 0 字节增长。
    service
        .finish_turn(
            "antigravity-audit",
            "turn-1",
            Ok(json!({ "stopReason": "end_turn" })),
        )
        .await;

    let result = tokio::time::timeout(Duration::from_secs(2), sending)
        .await
        .expect("前序 prompt 正常让位后应在毫秒级返回，不等待慢步骤 15s/66s")
        .unwrap()
        .unwrap();
    timing.absorb_response("completed", Some(&result), None);
    timing.emit();

    assert_eq!(result["deliveryState"], "accepted");
    assert_eq!(result["pendingSteering"], true);
    let diag = std::fs::read_to_string(&log_path).unwrap();
    assert!(diag.contains("\"confirmBy\":\"prompt_superseded\""));

    let after_ack = service.conversation("antigravity-audit").await.unwrap();
    assert!(after_ack.active());
    assert!(
        after_ack.remote_queue.messages.is_empty(),
        "接单后队列必须立刻清空"
    );
    let items = after_ack.turns[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["type"], "reasoning");
    assert_eq!(items[1]["id"], "turn-1-steer-queued-1");
    assert_eq!(items[1]["pendingSteering"], true);

    // 慢步骤继续在引导之后流式吐出长正文与工具调用：必须全部插在 pendingSteering 之前。
    service
        .handle_session_update(
            "antigravity-audit",
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "慢步骤迟到的回复第一段" }
            }),
        )
        .await;
    service
        .handle_session_update(
            "antigravity-audit",
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "，第二段" }
            }),
        )
        .await;
    let mid = service.conversation("antigravity-audit").await.unwrap();
    let mid_items = mid.turns[0]["items"].as_array().unwrap();
    assert_eq!(mid_items.len(), 3);
    assert_eq!(mid_items[0]["type"], "reasoning");
    assert_eq!(mid_items[0]["status"], "completed");
    assert_eq!(mid_items[1]["type"], "agentMessage");
    assert_eq!(mid_items[1]["text"], "慢步骤迟到的回复第一段，第二段");
    assert_eq!(mid_items[1]["status"], "inProgress");
    assert_eq!(mid_items[2]["id"], "turn-1-steer-queued-1");
    assert_eq!(mid_items[2]["pendingSteering"], true);

    // 模拟慢步骤结束落盘（含 >256KB 大 MODEL 记录 + 引导 USER_INPUT）并推送 usage_update 立即唤醒晋升器。
    {
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        let large_model = json!({
            "step_index": 6,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": "M".repeat(300 * 1024),
        });
        let user_row = json!({
            "step_index": 7,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n引导内容\n</USER_REQUEST>",
        });
        writeln!(file, "{large_model}").unwrap();
        writeln!(file, "{user_row}").unwrap();
    }
    service
        .handle_session_update(
            "antigravity-audit",
            &json!({
                "sessionUpdate": "usage_update",
                "used": 12000,
                "size": 1000000,
                "inputTokens": 10000,
                "outputTokens": 2000
            }),
        )
        .await;

    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let c = service.conversation("antigravity-audit").await.unwrap();
            let steer = c.turns[0]["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|i| i["id"] == "turn-1-steer-queued-1")
                .unwrap();
            if steer.get("pendingSteering").is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("usage_update 唤醒后应在极短时间内原地晋升待生效引导");

    // 晋升时前序慢步骤正文已收尾，随后新步骤的回复必须新建条目并排在引导气泡下方。
    let promoted = service.conversation("antigravity-audit").await.unwrap();
    let promoted_items = promoted.turns[0]["items"].as_array().unwrap();
    assert_eq!(
        promoted_items[1]["status"], "completed",
        "晋升前必须先收口前序进行中正文"
    );
    assert_eq!(promoted_items[2]["id"], "turn-1-steer-queued-1");
    assert!(promoted_items[2].get("pendingSteering").is_none());

    service
        .handle_session_update(
            "antigravity-audit",
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "针对引导的新回答" }
            }),
        )
        .await;

    runtime
        .client
        .request_with_timeout(
            "fixture/finish",
            json!({"failure":false}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .active()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let done = service.conversation("antigravity-audit").await.unwrap();
    assert_eq!(done.turns[0]["status"], "completed");
    let final_items = done.turns[0]["items"].as_array().unwrap();
    assert_eq!(final_items.len(), 4);
    assert_eq!(final_items[0]["type"], "reasoning");
    assert_eq!(final_items[1]["text"], "慢步骤迟到的回复第一段，第二段");
    assert_eq!(final_items[2]["id"], "turn-1-steer-queued-1");
    assert!(final_items[2].get("pendingSteering").is_none());
    assert_eq!(final_items[3]["text"], "针对引导的新回答");
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_superseded_signal_ignores_cancelled_stopped_or_immediate_native_rejection() {
    let (_logs, _log_guard) = diagnostic_scope();

    // 1) 前序返回 cancelled 时不得误判为引导已接单。
    {
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        let mut sending = send(&service, &auth);
        pending(&runtime).await;
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({ "stopReason": "cancelled" })),
            )
            .await;
        assert!(
            tokio::time::timeout(Duration::from_millis(180), &mut sending)
                .await
                .is_err(),
            "前序 cancelled 不得触发 prompt_superseded 秒级确认"
        );
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(current.remote_queue.messages[0].state, "sending");
        runtime
            .client
            .request_with_timeout(
                "fixture/finish",
                json!({"failure":false}),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
        let _ = sending.await;
        runtime.client.close().await;
    }

    // 2) 本轮已标记 _stopRequested 时，即便前序返回 end_turn 也不得误判。
    {
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        let mut sending = send(&service, &auth);
        pending(&runtime).await;
        {
            let mut saved = service.saved.lock().await;
            saved
                .conversations
                .get_mut("antigravity-audit")
                .unwrap()
                .turns[0]["_stopRequested"] = json!(true);
        }
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({ "stopReason": "end_turn" })),
            )
            .await;
        assert!(
            tokio::time::timeout(Duration::from_millis(180), &mut sending)
                .await
                .is_err(),
            "已请求停止的轮次不得触发 prompt_superseded"
        );
        runtime
            .client
            .request_with_timeout(
                "fixture/finish",
                json!({"failure":false}),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
        let _ = sending.await;
        runtime.client.close().await;
    }

    // 3) 25ms 防误判微窗内本条引导被原生拒绝：必须走失败分支而非误判接单。
    {
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        let sending = send(&service, &auth);
        pending(&runtime).await;
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({ "stopReason": "end_turn" })),
            )
            .await;
        // 紧接着在 25ms 微窗内令本条引导 RPC 返回原生错误。
        runtime
            .client
            .request_with_timeout(
                "fixture/finish",
                json!({"failure":true}),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
        let outcome = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
            .await
            .unwrap()
            .unwrap();
        assert!(outcome.is_err(), "微窗内原生拒绝必须准确返回错误而非假成功");
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(
            current.remote_queue.messages.len(),
            1,
            "被拒引导须保留在队列中"
        );
        assert!(
            current.turns[0]["items"].as_array().unwrap().is_empty(),
            "被拒引导不得插入正文"
        );
        runtime.client.close().await;
    }
}

#[tokio::test]
async fn steering_consecutive_pending_steers_stay_deferred_and_promote_in_order() {
    use std::io::Write;
    let (_logs, _log_guard) = diagnostic_scope();
    let (_dir, service, auth, runtime, path) = fixture(false).await;
    // 再排队第二条引导。
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut("antigravity-audit")
        .unwrap()
        .remote_queue
        .enqueue(
            json!({"clientUserMessageId":"queued-2","prompt":"第二条引导"}),
            now_ms(),
        );

    // 第 1 条引导：主 prompt 让位返回 -> 进入 pendingSteering。
    let sending1 = send(&service, &auth);
    pending(&runtime).await;
    service
        .finish_turn(
            "antigravity-audit",
            "turn-1",
            Ok(json!({ "stopReason": "end_turn" })),
        )
        .await;
    let res1 = tokio::time::timeout(Duration::from_secs(2), sending1)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(res1["pendingSteering"], true);

    // 第 2 条引导：模拟 FinishSteer 顶替第 1 条引导的 prompt 返回 end_turn。
    let service2 = service.clone();
    let auth2 = auth.clone();
    let sending2 = tokio::spawn(async move {
        service2
            .command(
                "steerQueued",
                &json!({"threadId":"antigravity-audit","messageId":"queued-2"}),
                &auth2,
            )
            .await
    });
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let st = runtime
                .client
                .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
            if st["pending"] == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    // 让第 1 条引导的 prompt 返回 end_turn（被第 2 条顶替），第 2 条 prompt 继续在途。
    runtime
        .client
        .request_with_timeout(
            "fixture/finish",
            json!({"failure":false}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    let res2 = tokio::time::timeout(Duration::from_secs(2), sending2)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(res2["pendingSteering"], true);

    // 此时慢步骤仍未落盘：两条引导都必须保持 pendingSteering: true 且位于慢步骤输出之后。
    service
        .handle_session_update(
            "antigravity-audit",
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "旧慢步骤输出" }
            }),
        )
        .await;
    let mid = service.conversation("antigravity-audit").await.unwrap();
    let mid_items = mid.turns[0]["items"].as_array().unwrap();
    assert_eq!(mid_items.len(), 3);
    assert_eq!(mid_items[0]["text"], "旧慢步骤输出");
    assert_eq!(mid_items[1]["id"], "turn-1-steer-queued-1");
    assert_eq!(mid_items[1]["pendingSteering"], true);
    assert_eq!(mid_items[2]["id"], "turn-1-steer-queued-2");
    assert_eq!(mid_items[2]["pendingSteering"], true);

    // 慢步骤落盘两条引导，后台晋升器按序原地晋升。
    {
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(
            file,
            "{}",
            json!({
                "step_index": 6,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "<USER_REQUEST>\n引导内容\n</USER_REQUEST>",
            })
        )
        .unwrap();
        writeln!(
            file,
            "{}",
            json!({
                "step_index": 7,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "<USER_REQUEST>\n第二条引导\n</USER_REQUEST>",
            })
        )
        .unwrap();
    }
    service
        .handle_session_update(
            "antigravity-audit",
            &json!({ "sessionUpdate": "usage_update", "used": 8000, "size": 1000000 }),
        )
        .await;

    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let c = service.conversation("antigravity-audit").await.unwrap();
            let pending_count = c.turns[0]["items"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|i| i["pendingSteering"] == true)
                .count();
            if pending_count == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("连续两条引导应均在落盘后按序原地晋升");

    // 结束第 2 条 prompt 收尾整轮。
    runtime
        .client
        .request_with_timeout(
            "fixture/finish",
            json!({"failure":false}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .active()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let done = service.conversation("antigravity-audit").await.unwrap();
    let final_items = done.turns[0]["items"].as_array().unwrap();
    assert_eq!(final_items[0]["text"], "旧慢步骤输出");
    assert_eq!(final_items[1]["id"], "turn-1-steer-queued-1");
    assert_eq!(final_items[2]["id"], "turn-1-steer-queued-2");
    assert!(
        final_items
            .iter()
            .all(|i| i.get("pendingSteering").is_none())
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_unmatchable_first_steer_does_not_block_subsequent_steer_and_syncs_before_next_stream()
 {
    use std::io::Write;
    let (_logs, _log_guard) = diagnostic_scope();
    let (_dir, service, auth, runtime, path) = fixture(false).await;
    // 预置原轮次同文用户消息与慢步骤进行中正文，使第 1 条引导触发 ambiguous_input（verify_proof=None），
    // 再排队第 2 条普通引导，验证前序无严格凭据的引导不会阻断后续引导，且同步晋升屏障严格早于新步骤首帧执行。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.turns[0]["items"] = json!([
            {"id":"turn-1-user","clientId":"u0","type":"userMessage","content":[{"type":"text","text":"引导内容"}]},
            {"id":"agy-msg-2","type":"agentMessage","status":"inProgress","text":"慢步骤旧回复"}
        ]);
        conv.remote_queue.enqueue(
            json!({"clientUserMessageId":"queued-2","prompt":"第二条精准引导"}),
            now_ms(),
        );
    }

    // 第 1 条引导（与原轮次同文，verify_proof=None，靠 Fallback 晋升）
    let sending1 = send(&service, &auth);
    pending(&runtime).await;
    service
        .finish_turn(
            "antigravity-audit",
            "turn-1",
            Ok(json!({ "stopReason": "end_turn" })),
        )
        .await;
    let res1 = tokio::time::timeout(Duration::from_secs(2), sending1)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(res1["pendingSteering"], true);

    // 第 2 条引导（普通文本，verify_proof=Some）
    let service2 = service.clone();
    let auth2 = auth.clone();
    let sending2 = tokio::spawn(async move {
        service2
            .command(
                "steerQueued",
                &json!({"threadId":"antigravity-audit","messageId":"queued-2"}),
                &auth2,
            )
            .await
    });
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let st = runtime
                .client
                .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
            if st["pending"] == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    runtime
        .client
        .request_with_timeout(
            "fixture/finish",
            json!({"failure":false}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    let res2 = tokio::time::timeout(Duration::from_secs(2), sending2)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(res2["pendingSteering"], true);

    // 慢步骤落盘 q1（同文 Fallback）与 q2（Exact），不 sleep 直接连发 usage_update 与新步骤首帧正文。
    {
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(
            file,
            "{}",
            json!({
                "step_index": 6,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "<USER_REQUEST>\n引导内容\n</USER_REQUEST>",
            })
        )
        .unwrap();
        writeln!(
            file,
            "{}",
            json!({
                "step_index": 7,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "<USER_REQUEST>\n第二条精准引导\n</USER_REQUEST>",
            })
        )
        .unwrap();
    }
    // 直接紧接着发新步骤首帧正文（甚至无需等后台 350ms 轮询），验证同步晋升屏障抢先转正并收口旧正文。
    service
        .handle_session_update(
            "antigravity-audit",
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "紧随落盘的新回复" }
            }),
        )
        .await;

    let after_stream = service.conversation("antigravity-audit").await.unwrap();
    let items = after_stream.turns[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 5, "items={items:?}");
    assert_eq!(
        items[1]["text"], "慢步骤旧回复",
        "新回复不得粘连进旧慢步骤气泡"
    );
    assert_eq!(
        items[1]["status"], "completed",
        "同步晋升前应先收口旧慢步骤进行中正文"
    );
    assert_eq!(items[2]["id"], "turn-1-steer-queued-1");
    assert!(items[2].get("pendingSteering").is_none());
    assert_eq!(items[3]["id"], "turn-1-steer-queued-2");
    assert!(items[3].get("pendingSteering").is_none());
    assert_eq!(
        items[4]["text"], "紧随落盘的新回复",
        "新回复必须排在两条已转正引导下方"
    );

    runtime
        .client
        .request_with_timeout(
            "fixture/finish",
            json!({"failure":false}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .active()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_persist_failure_rolls_back_pending_prompts_and_avoids_signal_leak() {
    let (_logs, _log_guard) = diagnostic_scope();
    let (dir, service, auth, runtime, _) = fixture(false).await;
    let blocked =
        crate::storage::block_domain_for_tests(dir.path(), crate::storage::Domain::Antigravity);
    let outcome = service
        .command(
            "steerQueued",
            &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
            &auth,
        )
        .await;
    assert!(outcome.is_err(), "预提交持久化失败必须返回错误");
    let current = service.conversation("antigravity-audit").await.unwrap();
    assert_eq!(
        current.turns[0]["_pendingPrompts"], 1,
        "落盘失败必须回滚未实际派发的 _pendingPrompts，避免原轮次卡死在 inProgress"
    );
    assert!(
        service
            .turn_superseded_prompts
            .lock()
            .unwrap()
            .get("turn-1")
            .is_none(),
        "落盘失败不得向 turn_superseded_prompts 泄漏孤儿条目"
    );
    drop(blocked);
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_confirm_preserves_fifo_order_over_earlier_pending_and_dedup_dual_goal_forms() {
    let (_logs, _log_guard) = diagnostic_scope();
    let (_dir, service, _auth, runtime, _) = fixture(false).await;
    // 1) 队列同文去重兼容原串与去除前导空格的 `/goal` 双口径。
    let spaced_goal = json!({ "prompt": "  /goal 修复构建" });
    assert!(super::queue_payload_matches_expected_prompt(
        &spaced_goal,
        "  /goal 修复构建"
    ));
    assert!(super::queue_payload_matches_expected_prompt(
        &spaced_goal,
        "/goal 修复构建"
    ));
    assert!(!super::queue_payload_matches_expected_prompt(
        &json!({ "prompt": "  普通文本" }),
        "普通文本"
    ));

    // 2) `TranscriptOrigin` 单一真源校验：fork 会话在 `ClearedToNewSession`（superseded 非空）后回到 FreshNew。
    {
        let mut conv = service.conversation("antigravity-audit").await.unwrap();
        conv.turns.clear();
        conv.rewound_transcript_len = None;
        conv.forked_from = Some(json!({ "threadId": "parent-1" }));
        conv.superseded_native_ids.clear();
        assert_eq!(
            conv.transcript_origin_for_dispatch(),
            input_receipt::TranscriptOrigin::ForkedFromParent
        );
        assert_eq!(
            conv.transcript_origin_for_steering(),
            input_receipt::TranscriptOrigin::ForkedFromParent
        );
        conv.superseded_native_ids.push("old-native".into());
        assert_eq!(
            conv.transcript_origin_for_dispatch(),
            input_receipt::TranscriptOrigin::FreshNew
        );
        assert_eq!(
            conv.transcript_origin_for_steering(),
            input_receipt::TranscriptOrigin::FreshNew
        );
        conv.rewound_transcript_len = Some(128);
        assert_eq!(
            conv.transcript_origin_for_dispatch(),
            input_receipt::TranscriptOrigin::RewoundInPlace
        );
    }

    // 3) 前序引导处于 `pendingSteering: true` 时，后续引导走 Direct / 终态 PromptComplete 不得倒序插到前序之前，
    // 应先收尾前序进行中文本并按 FIFO 转正前序 pendingSteering，再把本条追加到末尾。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.turns[0]["items"] = json!([
            { "id": "msg-1", "type": "agentMessage", "status": "inProgress", "text": "旧步骤输出" },
            {
                "id": "turn-1-steer-q1",
                "clientId": "q1",
                "type": "userMessage",
                "pendingSteering": true,
                "content": [{ "type": "text", "text": "引导 1" }]
            }
        ]);
        conv.turns[0]["_pendingPrompts"] = json!(1);
        conv.remote_queue.enqueue(
            json!({ "clientUserMessageId": "q2", "prompt": "引导 2" }),
            now_ms(),
        );
    }
    let q2_msg = service
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .remote_queue
        .messages
        .iter()
        .find(|m| m.id == "q2")
        .unwrap()
        .clone();
    let res = service
        .confirm_steering_message(
            "antigravity-audit",
            "audit",
            "turn-1",
            &q2_msg,
            SteeringConfirmMode::Direct {
                require_active: true,
                confirm_by: "transcript_receipt",
            },
        )
        .await
        .unwrap();
    assert_eq!(res["deliveryState"], "accepted");
    assert!(res.get("pendingSteering").is_none());
    let after = service.conversation("antigravity-audit").await.unwrap();
    let items = after.turns[0]["items"].as_array().unwrap();
    let ids: Vec<&str> = items.iter().filter_map(|i| i["id"].as_str()).collect();
    assert_eq!(
        ids,
        vec!["msg-1", "turn-1-steer-q1", "turn-1-steer-q2"],
        "后续引导确认绝不能倒插在前序 pendingSteering 之前"
    );
    assert_eq!(items[0]["status"], "completed", "前序进行中正文应先收尾");
    assert!(
        items[1].get("pendingSteering").is_none(),
        "前序 pendingSteering 应一并转正以守住尾部不变量"
    );
    runtime.client.close().await;
}
