use super::super::tests::{AUDIT_ACTION_TIMEOUT, audit_fixture};
use super::*;
use std::io::Write;

const THREAD_ID: &str = "antigravity-audit";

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

fn audit_transcript_full_path(root: &std::path::Path) -> PathBuf {
    let path = root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs")
        .join("transcript_full.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    path
}

async fn fixture_call(runtime: &ActiveRuntime, method: &str, params: Value) -> Value {
    runtime
        .client
        .request_with_timeout(method, params, Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap()
}

async fn fixture_accept(runtime: &ActiveRuntime) {
    fixture_call(runtime, "fixture/accept", json!({})).await;
}

async fn fixture_finish(runtime: &ActiveRuntime, failure: bool) {
    fixture_call(runtime, "fixture/finish", json!({"failure": failure})).await;
}

async fn wait_conversation_idle(service: &Antigravity) {
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while service.conversation(THREAD_ID).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

async fn finish_and_wait_idle(service: &Antigravity, runtime: &ActiveRuntime, failure: bool) {
    fixture_finish(runtime, failure).await;
    wait_conversation_idle(service).await;
}

fn append_transcript_lines(path: &std::path::Path, rows: &[Value]) {
    let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    for row in rows {
        writeln!(file, "{row}").unwrap();
    }
}

fn user_input_row(step_index: usize, text: &str) -> Value {
    json!({
        "step_index": step_index,
        "source": "USER_EXPLICIT",
        "type": "USER_INPUT",
        "status": "DONE",
        "created_at": chrono::Utc::now().to_rfc3339(),
        "content": format!("<USER_REQUEST>\n{text}\n</USER_REQUEST>"),
    })
}

async fn push_text_chunk(service: &Antigravity, update_kind: &str, text: &str) {
    service
        .handle_session_update(
            THREAD_ID,
            &json!({
                "sessionUpdate": update_kind,
                "content": { "type": "text", "text": text }
            }),
        )
        .await;
}

fn new_steering_timing(request_id: &str, log_path: PathBuf) -> Arc<crate::send_timing::Collector> {
    crate::send_timing::Collector::new_with_logger(
        request_id.into(),
        "steerQueued".into(),
        "test-device".into(),
        true,
        &json!({"threadId": THREAD_ID, "messageId": "queued-1"}),
        Instant::now(),
        crate::diagnostic_log::DiagnosticLogger::with_path(log_path),
    )
}

async fn finish_turn_with_reason(service: &Antigravity, stop_reason: &str) {
    service
        .finish_turn(
            THREAD_ID,
            "turn-1",
            Ok(json!({ "stopReason": stop_reason })),
        )
        .await;
}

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
    let path = audit_transcript_full_path(dir.path());
    std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
    fixture_call(
        &runtime,
        "fixture/path",
        json!({"path": path, "automatic": automatic}),
    )
    .await;
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut(THREAD_ID)
        .unwrap()
        .remote_queue
        .enqueue(
            json!({"clientUserMessageId":"queued-1","prompt":"引导内容"}),
            now_ms(),
        );
    (dir, service, auth, runtime, path)
}

async fn wait_pending(runtime: &ActiveRuntime, count: usize) {
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let result = fixture_call(runtime, "fixture/status", json!({})).await;
            if result["pending"] == count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

async fn pending(runtime: &ActiveRuntime) {
    wait_pending(runtime, 1).await;
}

fn steer_queued_command(
    service: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    message_id: &str,
) -> tokio::task::JoinHandle<anyhow::Result<Value>> {
    let service = service.clone();
    let auth = auth.clone();
    let message_id = message_id.to_owned();
    let timing = crate::send_timing::current();
    tokio::spawn(crate::send_timing::optional_scope(timing, async move {
        service
            .command(
                "steerQueued",
                &json!({"threadId": THREAD_ID, "messageId": message_id}),
                &auth,
            )
            .await
    }))
}

fn send(
    service: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
) -> tokio::task::JoinHandle<anyhow::Result<Value>> {
    steer_queued_command(service, auth, "queued-1")
}

async fn finish(service: &Antigravity, runtime: &ActiveRuntime, failure: bool) {
    finish_turn_with_reason(service, "end_turn").await;
    assert!(
        service.conversation(THREAD_ID).await.unwrap().active(),
        "原 prompt 返回后，引导的执行尚未结束，不能提前清空执行状态"
    );
    finish_and_wait_idle(service, runtime, failure).await;
}

async fn assert_accept_fails_unknown(
    runtime: &ActiveRuntime,
    sending: tokio::task::JoinHandle<anyhow::Result<Value>>,
) {
    fixture_accept(runtime).await;
    let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
}

async fn accept_consecutive_pending_steers(
    service: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    runtime: &ActiveRuntime,
) {
    // 第 1 条引导：主 prompt 让位返回 -> 进入 pendingSteering。
    let sending1 = send(service, auth);
    pending(runtime).await;
    finish_turn_with_reason(service, "end_turn").await;
    let res1 = tokio::time::timeout(Duration::from_secs(2), sending1)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(res1["pendingSteering"], true);

    // 第 2 条引导：模拟 FinishSteer 顶替第 1 条引导的 prompt 返回 end_turn。
    let sending2 = steer_queued_command(service, auth, "queued-2");
    wait_pending(runtime, 2).await;
    // 让第 1 条引导的 prompt 返回 end_turn（被第 2 条顶替），第 2 条 prompt 继续在途。
    fixture_finish(runtime, false).await;
    let res2 = tokio::time::timeout(Duration::from_secs(2), sending2)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(res2["pendingSteering"], true);
}

#[tokio::test]
async fn steering_ack_returns_on_native_input_and_preserves_later_execution_outcome() {
    for failed in [false, true] {
        let (dir, service, auth, runtime, _) = fixture(true).await;
        let log_path = dir.path().join("steering-timing.jsonl");
        let timing = new_steering_timing("req-steering-timing", log_path.clone());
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
        let current = service.conversation(THREAD_ID).await.unwrap();
        assert!(current.active());
        assert_eq!(current.turns[0]["_pendingPrompts"], 2);
        assert!(current.remote_queue.messages.is_empty());
        assert_eq!(current.turns[0]["items"].as_array().unwrap().len(), 1);
        let restored = Antigravity::open_for_test(dir.path()).unwrap();
        let state = restored
            .queue_send_state(&json!({"threadId": THREAD_ID, "clientUserMessageId": "queued-1"}))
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
        let current = service.conversation(THREAD_ID).await.unwrap();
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
    for case in ["no-record", "repeated", "other-input"] {
        let (_dir, service, auth, runtime, path) = fixture(false).await;
        if case == "repeated" {
            service
                .saved
                .lock()
                .await
                .conversations
                .get_mut(THREAD_ID)
                .unwrap()
                .turns[0]["items"] = json!([{"id":"old","clientId":"old","type":"userMessage","content":[{"type":"text","text":"引导内容"}]}]);
        }
        let mut sending = send(&service, &auth);
        pending(&runtime).await;
        fixture_call(&runtime, "fixture/output", json!({})).await;
        if case == "other-input" {
            append_transcript_lines(&path, &[user_input_row(6, "另一条输入")]);
        }
        if case != "no-record" {
            fixture_accept(&runtime).await;
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(350), &mut sending)
                .await
                .is_err(),
            "{case}"
        );
        let current = service.conversation(THREAD_ID).await.unwrap();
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
    let (_dir, service, auth, runtime, _) = fixture(false).await;
    let sending = send(&service, &auth);
    pending(&runtime).await;
    sending.abort();
    let _ = sending.await;
    fixture_accept(&runtime).await;
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while !service
            .conversation(THREAD_ID)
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
        .queue_send_state(&json!({"threadId": THREAD_ID, "clientUserMessageId": "queued-1"}))
        .await
        .unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(
        fixture_call(&runtime, "fixture/status", json!({})).await["pending"],
        1
    );
    finish(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_ack_rejects_a_changed_native_session() {
    let (_dir, service, auth, runtime, _) = fixture(false).await;
    let sending = send(&service, &auth);
    pending(&runtime).await;
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut(THREAD_ID)
        .unwrap()
        .native_id = "different-native".into();
    assert_accept_fails_unknown(&runtime, sending).await;
    let current = service.conversation(THREAD_ID).await.unwrap();
    assert_eq!(current.remote_queue.messages[0].state, "unknown");
    assert!(current.turns[0]["items"].as_array().unwrap().is_empty());
    finish(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_ack_idle_fallback_applies_queued_options_without_reopening_the_old_turn() {
    let (_dir, service, _auth, runtime, _) = fixture(false).await;
    let lifecycle = service.lifecycle_gate.read().await;
    let guard = service.lock(THREAD_ID).await.lock_owned().await;
    finish_turn_with_reason(&service, "end_turn").await;
    let message = {
        let mut saved = service.saved.lock().await;
        let message = &mut saved
            .conversations
            .get_mut(THREAD_ID)
            .unwrap()
            .remote_queue
            .messages[0];
        message.payload["model"] = json!("new-model");
        message.payload["reasoningEffort"] = json!("low");
        message.payload["permissionMode"] = json!("auto");
        message.clone()
    };
    fixture_call(&runtime, "fixture/finishNext", json!({})).await;
    let result = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        service.deliver_queued(THREAD_ID, message, true, guard, lifecycle),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result["deliveryState"], "accepted");
    assert_ne!(result["turnId"], "turn-1");
    assert!(result["steered"].is_null());
    let current = service.conversation(THREAD_ID).await.unwrap();
    assert_eq!(current.model, "new-model");
    assert_eq!(current.effort, "low");
    assert_eq!(current.permission_mode.as_deref(), Some("auto"));
    assert_eq!(current.turns[0]["status"], "completed");
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_ack_storage_failure_keeps_the_queue_protected() {
    let (dir, service, auth, runtime, _) = fixture(false).await;
    let sending = send(&service, &auth);
    pending(&runtime).await;
    let blocked =
        crate::storage::block_domain_for_tests(dir.path(), crate::storage::Domain::Antigravity);
    assert_accept_fails_unknown(&runtime, sending).await;
    assert!(service.storage_failed.load(Ordering::Acquire));
    assert_eq!(
        service
            .conversation(THREAD_ID)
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
    let (dir, service, auth, runtime, path) = fixture(false).await;
    let log_path = dir.path().join("superseded-steering.jsonl");

    // 预置慢步骤进行中的思考条目，还原真实慢步骤场景。
    push_text_chunk(&service, "agent_thought_chunk", "慢步骤推理中...").await;

    let timing = new_steering_timing("req-steering-superseded", log_path.clone());
    let sending = crate::send_timing::scope(timing.clone(), async { send(&service, &auth) }).await;
    pending(&runtime).await;

    // 模拟官方 agy acp 的 FinishSteer：收到引导 prompt 后，前序 prompt 立即以干净 end_turn 返回，
    // 此时慢步骤尚未结束，transcript_full.jsonl 仍 0 字节增长。
    finish_turn_with_reason(&service, "end_turn").await;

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

    let after_ack = service.conversation(THREAD_ID).await.unwrap();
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
    push_text_chunk(&service, "agent_message_chunk", "慢步骤迟到的回复第一段").await;
    push_text_chunk(&service, "agent_message_chunk", "，第二段").await;
    let mid = service.conversation(THREAD_ID).await.unwrap();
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
    let large_model = json!({
        "step_index": 6,
        "source": "MODEL",
        "type": "PLANNER_RESPONSE",
        "status": "DONE",
        "content": "M".repeat(300 * 1024),
    });
    append_transcript_lines(&path, &[large_model, user_input_row(7, "引导内容")]);
    service
        .handle_session_update(
            THREAD_ID,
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
            let c = service.conversation(THREAD_ID).await.unwrap();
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
    let promoted = service.conversation(THREAD_ID).await.unwrap();
    let promoted_items = promoted.turns[0]["items"].as_array().unwrap();
    assert_eq!(
        promoted_items[1]["status"], "completed",
        "晋升前必须先收口前序进行中正文"
    );
    assert_eq!(promoted_items[2]["id"], "turn-1-steer-queued-1");
    assert!(promoted_items[2].get("pendingSteering").is_none());

    push_text_chunk(&service, "agent_message_chunk", "针对引导的新回答").await;
    finish_and_wait_idle(&service, &runtime, false).await;

    let done = service.conversation(THREAD_ID).await.unwrap();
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
    // 1) 前序返回 cancelled、2) 本轮已标记 _stopRequested 时，均不得误判为引导已接单。
    for (case, mark_stop, stop_reason, check_sending_state, err_msg) in [
        (
            "cancelled-predecessor",
            false,
            "cancelled",
            true,
            "前序 cancelled 不得触发 prompt_superseded 秒级确认",
        ),
        (
            "stop-requested-turn",
            true,
            "end_turn",
            false,
            "已请求停止的轮次不得触发 prompt_superseded",
        ),
    ] {
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        let mut sending = send(&service, &auth);
        pending(&runtime).await;
        if mark_stop {
            let mut saved = service.saved.lock().await;
            saved.conversations.get_mut(THREAD_ID).unwrap().turns[0]["_stopRequested"] =
                json!(true);
        }
        finish_turn_with_reason(&service, stop_reason).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(180), &mut sending)
                .await
                .is_err(),
            "{case}: {err_msg}"
        );
        if check_sending_state {
            let current = service.conversation(THREAD_ID).await.unwrap();
            assert_eq!(
                current.remote_queue.messages[0].state, "sending",
                "{case}: 未被 superseded 确认前引导消息应仍保持 sending 状态"
            );
        }
        fixture_finish(&runtime, false).await;
        let _ = sending.await;
        runtime.client.close().await;
    }

    // 3) 防误判微窗内本条引导被原生拒绝：必须走失败分支而非误判接单。
    //    端到端用例需跨 Node 子进程 stdio 往返，负载下会超过 25ms 墙钟，因此为该测试实例参数化微窗时长；
    //    真实 25ms 边界由下方 tokio 暂停时钟单测精确验证。
    {
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        service.set_steering_superseded_settle_delay(AUDIT_ACTION_TIMEOUT);
        let sending = send(&service, &auth);
        pending(&runtime).await;
        finish_turn_with_reason(&service, "end_turn").await;
        // 紧接着在微窗内令本条引导 RPC 返回原生错误。
        fixture_finish(&runtime, true).await;
        let outcome = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
            .await
            .unwrap()
            .unwrap();
        assert!(outcome.is_err(), "微窗内原生拒绝必须准确返回错误而非假成功");
        let current = service.conversation(THREAD_ID).await.unwrap();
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
async fn steering_superseded_settle_window_respects_25ms_budget_with_paused_clock() {
    tokio::time::pause();

    async fn run_paused_settle_race<F>(prompt: F) -> SteeringSettleRace<(), &'static str>
    where
        F: std::future::Future<Output = Result<(), &'static str>>,
    {
        let (tx, mut rx) = tokio::sync::watch::channel(0u64);
        let _ = tx.send(1);
        let early_ack = async {
            if wait_superseded_after_settle(
                &mut rx,
                0,
                STEERING_SUPERSEDED_SETTLE_DELAY,
                || async { true },
            )
            .await
            {
                EarlySteeringAck::Superseded
            } else {
                EarlySteeringAck::None
            }
        };
        tokio::pin!(prompt);
        tokio::pin!(early_ack);
        race_prompt_against_early_ack(&mut prompt, &mut early_ack).await
    }

    // 1) 24ms（微窗未满）到达原生拒绝：biased select 必须优先返回拒绝错误而非假接单。
    let rejected = run_paused_settle_race(async {
        tokio::time::sleep(STEERING_SUPERSEDED_SETTLE_DELAY - Duration::from_millis(1)).await;
        Err("immediate-native-rejection")
    })
    .await;
    assert_eq!(
        rejected,
        SteeringSettleRace::PromptFinished(Err("immediate-native-rejection"))
    );

    // 2) 挂起超过完整 25ms 微窗且无拒绝：必须命中 EarlySteeringAck::Superseded 触发秒级接单。
    let accepted = run_paused_settle_race(std::future::pending()).await;
    assert_eq!(
        accepted,
        SteeringSettleRace::EarlyAck(EarlySteeringAck::Superseded)
    );
}

#[tokio::test]
async fn steering_consecutive_pending_steers_stay_deferred_and_promote_in_order() {
    let (_dir, service, auth, runtime, path) = fixture(false).await;
    // 再排队第二条引导。
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut(THREAD_ID)
        .unwrap()
        .remote_queue
        .enqueue(
            json!({"clientUserMessageId":"queued-2","prompt":"第二条引导"}),
            now_ms(),
        );

    accept_consecutive_pending_steers(&service, &auth, &runtime).await;

    // 此时慢步骤仍未落盘：两条引导都必须保持 pendingSteering: true 且位于慢步骤输出之后。
    push_text_chunk(&service, "agent_message_chunk", "旧慢步骤输出").await;
    let mid = service.conversation(THREAD_ID).await.unwrap();
    let mid_items = mid.turns[0]["items"].as_array().unwrap();
    assert_eq!(mid_items.len(), 3);
    assert_eq!(mid_items[0]["text"], "旧慢步骤输出");
    assert_eq!(mid_items[1]["id"], "turn-1-steer-queued-1");
    assert_eq!(mid_items[1]["pendingSteering"], true);
    assert_eq!(mid_items[2]["id"], "turn-1-steer-queued-2");
    assert_eq!(mid_items[2]["pendingSteering"], true);

    // 慢步骤落盘两条引导，后台晋升器按序原地晋升。
    append_transcript_lines(
        &path,
        &[
            user_input_row(6, "引导内容"),
            user_input_row(7, "第二条引导"),
        ],
    );
    service
        .handle_session_update(
            THREAD_ID,
            &json!({ "sessionUpdate": "usage_update", "used": 8000, "size": 1000000 }),
        )
        .await;

    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let c = service.conversation(THREAD_ID).await.unwrap();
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
    finish_and_wait_idle(&service, &runtime, false).await;
    let done = service.conversation(THREAD_ID).await.unwrap();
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
    let (_dir, service, auth, runtime, path) = fixture(false).await;
    // 预置原轮次同文用户消息与慢步骤进行中正文，使第 1 条引导触发 ambiguous_input（verify_proof=None），
    // 再排队第 2 条普通引导，验证前序无严格凭据的引导不会阻断后续引导，且同步晋升屏障严格早于新步骤首帧执行。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(THREAD_ID).unwrap();
        conv.turns[0]["items"] = json!([
            {"id":"turn-1-user","clientId":"u0","type":"userMessage","content":[{"type":"text","text":"引导内容"}]},
            {"id":"agy-msg-2","type":"agentMessage","status":"inProgress","text":"慢步骤旧回复"}
        ]);
        conv.remote_queue.enqueue(
            json!({"clientUserMessageId":"queued-2","prompt":"第二条精准引导"}),
            now_ms(),
        );
    }

    // 第 1 条引导（与原轮次同文，verify_proof=None，靠 Fallback 晋升）+ 第 2 条引导（普通文本，verify_proof=Some）
    accept_consecutive_pending_steers(&service, &auth, &runtime).await;

    // 慢步骤落盘 q1（同文 Fallback）与 q2（Exact），不 sleep 直接连发 usage_update 与新步骤首帧正文。
    append_transcript_lines(
        &path,
        &[
            user_input_row(6, "引导内容"),
            user_input_row(7, "第二条精准引导"),
        ],
    );
    // 直接紧接着发新步骤首帧正文（甚至无需等后台 350ms 轮询），验证同步晋升屏障抢先转正并收口旧正文。
    push_text_chunk(&service, "agent_message_chunk", "紧随落盘的新回复").await;

    let after_stream = service.conversation(THREAD_ID).await.unwrap();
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

    finish_and_wait_idle(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_persist_failure_rolls_back_pending_prompts_and_avoids_signal_leak() {
    let (dir, service, auth, runtime, _) = fixture(false).await;
    let blocked =
        crate::storage::block_domain_for_tests(dir.path(), crate::storage::Domain::Antigravity);
    let outcome = service
        .command(
            "steerQueued",
            &json!({"threadId": THREAD_ID, "messageId": "queued-1"}),
            &auth,
        )
        .await;
    assert!(outcome.is_err(), "预提交持久化失败必须返回错误");
    let current = service.conversation(THREAD_ID).await.unwrap();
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
        let mut conv = service.conversation(THREAD_ID).await.unwrap();
        conv.turns.clear();
        conv.rewound_transcript_len = None;
        conv.forked_from = Some(json!({ "threadId": "parent-1" }));
        conv.superseded_native_ids.clear();
        assert_eq!(
            conv.transcript_origin(true, 0),
            input_receipt::TranscriptOrigin::ForkedFromParent
        );
        assert_eq!(
            conv.transcript_origin(false, 1),
            input_receipt::TranscriptOrigin::ForkedFromParent
        );
        conv.superseded_native_ids.push("old-native".into());
        assert_eq!(
            conv.transcript_origin(true, 0),
            input_receipt::TranscriptOrigin::FreshNew
        );
        assert_eq!(
            conv.transcript_origin(false, 1),
            input_receipt::TranscriptOrigin::FreshNew
        );
        conv.rewound_transcript_len = Some(128);
        assert_eq!(
            conv.transcript_origin(true, 0),
            input_receipt::TranscriptOrigin::RewoundInPlace
        );
        assert_eq!(
            conv.transcript_origin(false, 1),
            input_receipt::TranscriptOrigin::FreshNew
        );
        // 派发要求非继承轮次 == 0 才判首轮；引导允许 <= 1（首轮尚未建盘），>= 2 时均为 Existing。
        conv.rewound_transcript_len = None;
        conv.turns = vec![json!({"id": "inherited-1", "_agyInheritedHistory": true})].into();
        conv.superseded_native_ids.clear();
        assert_eq!(
            conv.transcript_origin(true, 0),
            input_receipt::TranscriptOrigin::ForkedFromParent
        );
        assert_eq!(
            conv.transcript_origin(false, 1),
            input_receipt::TranscriptOrigin::ForkedFromParent
        );
        conv.turns = vec![json!({"id": "own-1"})].into();
        assert_eq!(
            conv.transcript_origin(true, 0),
            input_receipt::TranscriptOrigin::Existing
        );
        assert_eq!(
            conv.transcript_origin(false, 1),
            input_receipt::TranscriptOrigin::ForkedFromParent
        );
        conv.turns = vec![json!({"id": "own-1"}), json!({"id": "own-2"})].into();
        assert_eq!(
            conv.transcript_origin(true, 0),
            input_receipt::TranscriptOrigin::Existing
        );
        assert_eq!(
            conv.transcript_origin(false, 1),
            input_receipt::TranscriptOrigin::Existing
        );
    }

    // 3) 前序引导处于 `pendingSteering: true` 时，后续引导走 Direct / 终态 PromptComplete 不得倒序插到前序之前，
    // 应先收尾前序进行中文本并按 FIFO 转正前序 pendingSteering，再把本条追加到末尾。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(THREAD_ID).unwrap();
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
        .conversation(THREAD_ID)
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
            THREAD_ID,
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
    let after = service.conversation(THREAD_ID).await.unwrap();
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

#[test]
fn matches_writable_active_runtime_filters_write_native_and_active_turn() {
    let mut conv = Conversation {
        backend: antigravity_backend(),
        id: THREAD_ID.into(),
        native_id: "audit".into(),
        active_turn_id: Some("turn-1".into()),
        ..Default::default()
    };
    assert!(super::matches_writable_active_runtime(
        &conv, "audit", "turn-1"
    ));
    assert!(!super::matches_writable_active_runtime(
        &conv, "other", "turn-1"
    ));
    assert!(!super::matches_writable_active_runtime(
        &conv, "audit", "turn-2"
    ));
    conv.active_turn_id = None;
    assert!(!super::matches_writable_active_runtime(
        &conv, "audit", "turn-1"
    ));
    conv.active_turn_id = Some("turn-1".into());
    conv.deleted = true;
    assert!(!super::matches_writable_active_runtime(
        &conv, "audit", "turn-1"
    ));
}

#[tokio::test]
async fn verify_if_runtime_alive_checks_receipt_and_runtime_identity() {
    let (dir, service, _auth, runtime) = audit_fixture(SCRIPT, true, true).await;
    let path = audit_transcript_full_path(dir.path());
    let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n";
    std::fs::write(&path, base).unwrap();
    let source =
        input_receipt::Source::new(dir.path().to_owned(), "antigravity-cli", "audit", false)
            .unwrap();

    // 1) written = None + steering = true 且 runtime 存活并仍在表内 -> true
    let cursor_steer = source
        .clone()
        .baseline(input_receipt::TranscriptOrigin::Existing)
        .await
        .unwrap();
    let since_steer = now_ms();
    let steer_line = json!({
        "step_index": 6,
        "source": "USER_EXPLICIT",
        "type": "USER_INPUT",
        "status": "DONE",
        "created_at": chrono::Utc::now().to_rfc3339(),
        "content": "<USER_REQUEST>\n实时引导核验\n</USER_REQUEST>"
    });
    std::fs::write(&path, format!("{base}{steer_line}\n")).unwrap();
    assert!(
        input_receipt::verify_if_runtime_alive(
            Some((
                cursor_steer,
                input_receipt::ExpectedInput {
                    text: "实时引导核验".into(),
                    media_count: 0,
                }
            )),
            None,
            since_steer,
            true,
            &service.runtimes,
            THREAD_ID,
            &runtime,
        )
        .await
    );

    // 2) written = Some(ok) + steering = false 且 runtime 已从表内移除 -> false
    let cursor_dispatch = source
        .baseline(input_receipt::TranscriptOrigin::Existing)
        .await
        .unwrap();
    let since_dispatch = now_ms();
    let dispatch_line = json!({
        "step_index": 7,
        "source": "USER_EXPLICIT",
        "type": "USER_INPUT",
        "status": "DONE",
        "created_at": chrono::Utc::now().to_rfc3339(),
        "content": "<USER_REQUEST>\n派发核验\n</USER_REQUEST>"
    });
    {
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(f, "{dispatch_line}").unwrap();
    }
    service.runtimes.lock().await.remove(THREAD_ID);
    let (tx, rx) = oneshot::channel();
    let _ = tx.send(());
    assert!(
        !input_receipt::verify_if_runtime_alive(
            Some((
                cursor_dispatch,
                input_receipt::ExpectedInput {
                    text: "派发核验".into(),
                    media_count: 0,
                }
            )),
            Some(rx),
            since_dispatch,
            false,
            &service.runtimes,
            THREAD_ID,
            &runtime,
        )
        .await
    );
    runtime.client.close().await;
}
