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
            const reason=q.params.stopReason||'end_turn';
            console.log(JSON.stringify(q.params.failure?{id:p.id,error:{code:-32603,message:'late native failure'}}
                :{id:p.id,result:{stopReason:reason}}));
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
    *service.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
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
async fn steering_ack_does_not_use_original_output_or_repeated_text_and_skips_other_user_input() {
    for case in ["no-record", "repeated"] {
        let (_dir, service, auth, runtime, _path) = fixture(false).await;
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

    // 阶段 0.6-1（2.1）：原生记录里先混入另一条无关用户输入，再出现本条引导时，
    // 必须跳过无关输入并凭原生落盘立即确认本条引导。
    {
        let (_dir, service, auth, runtime, path) = fixture(false).await;
        let sending = send(&service, &auth);
        pending(&runtime).await;
        append_transcript_lines(&path, &[user_input_row(6, "另一条输入")]);
        fixture_accept(&runtime).await;
        let receipt = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
            .await
            .expect("混入另一条无关输入后必须跳过并确认本条引导")
            .unwrap()
            .unwrap();
        assert_eq!(receipt["deliveryState"], "accepted");
        assert_eq!(receipt["pendingSteering"], false);
        finish(&service, &runtime, false).await;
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
        let conv = saved.conversations.get_mut(THREAD_ID).unwrap();
        conv.permission_mode = Some("default".into());
        let message = &mut conv.remote_queue.messages[0];
        message.payload["model"] = json!("new-model");
        message.payload["reasoningEffort"] = json!("low");
        // 升级前残留或外部请求夹带的 permissionMode 在已有会话出队时必须被忽略，不得覆盖会话既有权限。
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
    assert_eq!(
        current.permission_mode.as_deref(),
        Some("default"),
        "已有会话出队不得被消息载荷中的旧 permissionMode 覆写"
    );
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
    let sending = crate::send_timing::scope(
        timing.clone(),
        std::future::poll_fn(|_| std::task::Poll::Ready(send(&service, &auth))),
    )
    .await;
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

    // 结束第 2 条 prompt 收尾整轮（方案 B：已确认引导按 USER_INPUT 边界拆分为独立轮次）。
    finish_and_wait_idle(&service, &runtime, false).await;
    let done = service.conversation(THREAD_ID).await.unwrap();
    let turns = done.turns.to_vec();
    assert_eq!(turns.len(), 2, "两条已确认引导收尾后应拆分为 2 个轮次");
    let all_items: Vec<&Value> = turns
        .iter()
        .flat_map(|t| t["items"].as_array().into_iter().flatten())
        .collect();
    assert_eq!(all_items[0]["text"], "旧慢步骤输出");
    assert_eq!(all_items[1]["id"], "turn-1-steer-queued-1");
    assert_eq!(all_items[2]["id"], "turn-1-steer-queued-2");
    assert!(all_items.iter().all(|i| i.get("pendingSteering").is_none()));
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

    // 2) `TranscriptOrigin` 单一真源校验：fork 会话在 `ClearedToNewSession`（superseded 非空）后回到 FreshNew；
    // 派发要求非继承轮次 == 0 才判首轮；引导允许 <= 1（首轮尚未建盘），>= 2 时均为 Existing。
    {
        use input_receipt::TranscriptOrigin::{
            Existing, ForkedFromParent, FreshNew, RewoundInPlace,
        };
        let mut conv = service.conversation(THREAD_ID).await.unwrap();
        conv.forked_from = Some(json!({ "threadId": "parent-1" }));
        let cases = [
            (vec![], None, vec![], ForkedFromParent, ForkedFromParent),
            (vec![], None, vec!["old-native"], FreshNew, FreshNew),
            (
                vec![],
                Some(128),
                vec!["old-native"],
                RewoundInPlace,
                FreshNew,
            ),
            (
                vec![json!({"id": "inherited-1", "_agyInheritedHistory": true})],
                None,
                vec![],
                ForkedFromParent,
                ForkedFromParent,
            ),
            (
                vec![json!({"id": "own-1"})],
                None,
                vec![],
                Existing,
                ForkedFromParent,
            ),
            (
                vec![json!({"id": "own-1"}), json!({"id": "own-2"})],
                None,
                vec![],
                Existing,
                Existing,
            ),
        ];
        for (turns, rewound_len, superseded, dispatch_expected, steer_expected) in cases {
            conv.turns = turns.into();
            conv.rewound_transcript_len = rewound_len;
            conv.superseded_native_ids = superseded.into_iter().map(str::to_owned).collect();
            assert_eq!(conv.transcript_origin(true, 0), dispatch_expected);
            assert_eq!(conv.transcript_origin(false, 1), steer_expected);
        }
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
    let q2_blocks = vec![json!({"type": "text", "text": "引导 2"})];
    let res = service
        .confirm_steering_message_with_boundary(ConfirmSteeringRequest {
            id: THREAD_ID,
            native_id: "audit",
            turn_id: "turn-1",
            message: &q2_msg,
            acp_text: Some("引导 2"),
            inline_files: &[],
            dispatched_blocks: &q2_blocks,
            dispatched_at: now_ms(),
            matched_step: None,
            mode: SteeringConfirmMode::Direct {
                require_active: true,
                confirm_by: "transcript_receipt",
            },
            injected_side_boundary: false,
        })
        .await
        .unwrap();
    assert_eq!(res["deliveryState"], "accepted");
    assert_eq!(res["pendingSteering"], true);
    assert_eq!(res["clientId"], "q2");
    assert_eq!(res["turnId"], "turn-1");
    assert!(res["sentAtMs"].as_u64().is_some_and(|v| v > 0));
    let after = service.conversation(THREAD_ID).await.unwrap();
    let items = after.turns[0]["items"].as_array().unwrap();
    let ids: Vec<&str> = items.iter().filter_map(|i| i["id"].as_str()).collect();
    assert_eq!(
        ids,
        vec!["msg-1", "turn-1-steer-q1", "turn-1-steer-q2"],
        "后续引导确认绝不能倒插在前序 pendingSteering 之前"
    );
    assert_eq!(items[0]["status"], "completed", "前序进行中正文应先收尾");
    assert_eq!(
        items[1]["pendingSteering"], true,
        "阶段 0.6（C3）：未经原生核对绝不能把前序 pendingSteering 强行转正"
    );
    assert_eq!(
        items[2]["pendingSteering"], true,
        "阶段 0.6（C3）：无原生 step_index 且前有未确认引导时留在尾部待生效层等待统一核对"
    );
    runtime.client.close().await;
}

// ===== 引导确认到底：任何一步读取失败一次，用户什么都不做，也要自己恢复 =====
//
// 用户要求（2026-12-26）：引导失败一次之后不能一直不成功。真实案例：12-26 19:21 的引导，CLI 2 秒内就照做了，
// 但 Elves 发出前读原生记录超过 350 毫秒，放弃后再没确认，这条一直停在最底部，排到了后面三条引导的下面。

fn steer_order(turns: &[Value]) -> Vec<String> {
    turns
        .iter()
        .flat_map(|turn| turn["items"].as_array().cloned().unwrap_or_default())
        .map(|item| {
            if item["type"] != "userMessage" {
                return item["text"].as_str().unwrap_or("?").to_owned();
            }
            let text = item["content"][0]["text"].as_str().unwrap_or("?");
            let state = if item["pendingSteering"] == true {
                "·待生效"
            } else {
                ""
            };
            format!("[{text}{state}]")
        })
        .collect()
}

async fn wait_steer_effective(service: &Antigravity, text: &str) -> Vec<String> {
    let expected = format!("[{text}]");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let turns = service
            .conversation(THREAD_ID)
            .await
            .unwrap()
            .turns
            .to_vec();
        let order = steer_order(&turns);
        if order.contains(&expected) || Instant::now() > deadline {
            return order;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn notify_native_progress(service: &Antigravity) {
    service
        .handle_session_update(
            THREAD_ID,
            &json!({ "sessionUpdate": "usage_update", "used": 8000, "size": 1000000 }),
        )
        .await;
}

fn finish_partial_line(path: &std::path::Path) {
    let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    writeln!(file).unwrap();
}

async fn accept_pending_steer(
    service: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    runtime: &ActiveRuntime,
) -> Value {
    let sending = send(service, auth);
    pending(runtime).await;
    finish_turn_with_reason(service, "end_turn").await;
    let receipt = tokio::time::timeout(Duration::from_secs(2), sending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(receipt["pendingSteering"], true);
    receipt
}

async fn stop_and_cancel_turn(
    service: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    runtime: &ActiveRuntime,
) {
    service
        .command("stop", &json!({"threadId": THREAD_ID}), auth)
        .await
        .unwrap();
    fixture_call(
        runtime,
        "fixture/finish",
        json!({"failure": false, "stopReason": "cancelled"}),
    )
    .await;
    wait_conversation_idle(service).await;
}

async fn find_history_user_item(
    service: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    client_id: &str,
) -> Value {
    let history = service
        .history_authorized(&json!({"threadId": THREAD_ID}), Some(auth))
        .await
        .unwrap();
    history["data"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|t| t["items"].as_array().into_iter().flatten())
        .find(|i| i["clientId"] == client_id)
        .cloned()
        .unwrap_or_else(|| panic!("读历史接口缺少 clientId={client_id}"))
}

/// 第一条引导已被接收、还没生效时返回；`before_send` 用来制造发出前的那次读取失败。
async fn accepted_first_steer(
    before_send: impl FnOnce(&std::path::Path),
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    HarnessAuthorization,
    Arc<ActiveRuntime>,
    PathBuf,
) {
    let (dir, service, auth, runtime, path) = fixture(false).await;
    push_text_chunk(&service, "agent_message_chunk", "引导前的过程").await;
    before_send(&path);
    let _ = accept_pending_steer(&service, &auth, &runtime).await;
    (dir, service, auth, runtime, path)
}

#[tokio::test]
async fn steering_is_confirmed_even_if_the_read_before_sending_failed() {
    // F1：末行没写完，发出前读不到起点，结果和超过时限放弃相同。
    let (_dir, service, auth, runtime, path) = accepted_first_steer(|path| {
        std::fs::write(path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}").unwrap();
    })
    .await;
    finish_partial_line(&path);
    append_transcript_lines(&path, &[user_input_row(6, "引导内容")]);
    notify_native_progress(&service).await;
    assert_eq!(
        wait_steer_effective(&service, "引导内容").await,
        ["引导前的过程", "[引导内容]"],
        "CLI 已经读到这条引导，5 秒内必须自己确认"
    );
    push_text_chunk(&service, "agent_message_chunk", "第一条的回答").await;

    // 后面再引导一条，次序仍和原生记录一致。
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
    let sending = steer_queued_command(&service, &auth, "queued-2");
    wait_pending(&runtime, 2).await;
    fixture_finish(&runtime, false).await;
    tokio::time::timeout(Duration::from_secs(2), sending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    append_transcript_lines(&path, &[user_input_row(7, "第二条引导")]);
    notify_native_progress(&service).await;
    wait_steer_effective(&service, "第二条引导").await;
    push_text_chunk(&service, "agent_message_chunk", "第二条的回答").await;
    finish_and_wait_idle(&service, &runtime, false).await;
    let turns = service
        .conversation(THREAD_ID)
        .await
        .unwrap()
        .turns
        .to_vec();
    assert_eq!(
        steer_order(&turns),
        [
            "引导前的过程",
            "[引导内容]",
            "第一条的回答",
            "[第二条引导]",
            "第二条的回答"
        ]
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_keeps_looking_after_the_record_was_unreadable_once() {
    // F2：读取原生记录失败 1 秒，再恢复；期间 CLI 已经读到这条引导。
    let (_dir, service, _auth, runtime, path) = accepted_first_steer(|_| {}).await;
    let hidden = path.with_extension("hidden");
    std::fs::rename(&path, &hidden).unwrap();
    notify_native_progress(&service).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    append_transcript_lines(&hidden, &[user_input_row(6, "引导内容")]);
    std::fs::rename(&hidden, &path).unwrap();
    notify_native_progress(&service).await;
    assert_eq!(
        wait_steer_effective(&service, "引导内容").await,
        ["引导前的过程", "[引导内容]"],
        "读取失败一次之后，5 秒内必须自己恢复确认"
    );
    finish_and_wait_idle(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_skips_user_input_that_is_not_ours() {
    // F3：记录里先出现一条不是 Elves 发的用户输入，再出现这条引导。
    let (_dir, service, _auth, runtime, path) = accepted_first_steer(|_| {}).await;
    append_transcript_lines(
        &path,
        &[
            user_input_row(6, "别处发来的输入"),
            user_input_row(7, "引导内容"),
        ],
    );
    notify_native_progress(&service).await;
    assert_eq!(
        wait_steer_effective(&service, "引导内容").await,
        ["引导前的过程", "[引导内容]"],
        "碰到不是自己的输入要跳过，不能停止查找"
    );
    finish_and_wait_idle(&service, &runtime, false).await;
    runtime.client.close().await;
}

async fn setup_direct_send_prompt_seen_fixture(
    delayed_output_ms: Option<u64>,
    initial_transcript: &str,
    flag_name: &str,
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    Arc<ActiveRuntime>,
    PathBuf,
    PathBuf,
) {
    let delayed_block = match delayed_output_ms {
        Some(ms) => format!(
            "setTimeout(()=>{{if(globalThis.promptId===q.id){{\
                console.log(JSON.stringify({{method:'session/update',params:{{sessionId:'audit',\
                    update:{{sessionUpdate:'agent_message_chunk',content:{{type:'text',text:'迟到十秒的输出'}}}}}}}}));\
                console.log(JSON.stringify({{id:q.id,result:{{stopReason:'end_turn'}}}}));\
            }}}}, {ms});"
        ),
        None => String::new(),
    };
    let script = format!(
        r#"
        if(q.method==='fixture/path') {{
            globalThis.receiptPath=q.params.path;
            globalThis.promptSeenPath=q.params.promptSeenPath;
            console.log(JSON.stringify({{id:q.id,result:{{}}}}));
            return;
        }}
        if(q.method==='session/prompt') {{
            globalThis.promptId=q.id;
            if(globalThis.promptSeenPath) require('fs').writeFileSync(globalThis.promptSeenPath, '1');
            {delayed_block}
            return;
        }}
        console.log(JSON.stringify({{id:q.id,result:{{}}}}));
    "#
    );
    let (dir, service, _auth, runtime) = audit_fixture(&script, false, true).await;
    let path = audit_transcript_full_path(dir.path());
    let prompt_seen = dir.path().join(flag_name);
    std::fs::write(&path, initial_transcript).unwrap();
    fixture_call(
        &runtime,
        "fixture/path",
        json!({"path": path, "promptSeenPath": prompt_seen}),
    )
    .await;
    (dir, service, runtime, path, prompt_seen)
}

async fn wait_prompt_seen_flag(flag_path: &std::path::Path, msg: &str) {
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while !flag_path.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect(msg);
}

fn format_remote_queue_entries(conv: &Conversation) -> Vec<String> {
    conv.remote_queue
        .messages
        .iter()
        .map(|m| format!("{}:{}", m.id, m.state))
        .collect()
}

async fn fixture_with_fast_recheck() -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    HarnessAuthorization,
    Arc<ActiveRuntime>,
    PathBuf,
) {
    let (dir, service, auth, runtime, path) = fixture(false).await;
    service.set_steering_recheck_interval(Duration::from_millis(20));
    (dir, service, auth, runtime, path)
}

#[tokio::test]
async fn direct_send_is_confirmed_within_2s_even_if_baseline_read_failed() {
    // F4：AGY 直接发送发出前读取失败，模型 10 秒后才有输出 -> 原生记录写入后 2 秒内显示已发送。
    // 末行没写完，制造发出前读起点失败（baseline 返回 None）。
    let (_dir, service, runtime, path, prompt_seen) = setup_direct_send_prompt_seen_fixture(
        Some(10_000),
        "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}",
        "f4-prompt-seen.flag",
    )
    .await;

    let payload = json!({
        "threadId": THREAD_ID,
        "clientUserMessageId": "direct-f4-1",
        "prompt": "直接发送恢复测试"
    });
    let dispatch_service = service.clone();
    let dispatch_runtime = runtime.clone();
    let dispatch_payload = payload.clone();
    let sending = tokio::spawn(async move {
        dispatch_service
            .dispatch_turn(THREAD_ID, &dispatch_runtime, &dispatch_payload)
            .await
    });

    // 等 mock 收到 session/prompt（此时发出前起点读取已完成失败并已派发）再补写原生记录行。
    wait_prompt_seen_flag(
        &prompt_seen,
        "F4：mock 应在超时前收到 session/prompt 并写回就绪标记",
    )
    .await;
    finish_partial_line(&path);
    append_transcript_lines(&path, &[user_input_row(6, "直接发送恢复测试")]);

    // 恢复阶段 0.6 F4 原 2 秒 SLA 硬约束：原生记录写入后必须在 2 秒内确认，且早于 10 秒模型输出。
    let receipt = tokio::time::timeout(Duration::from_secs(2), sending)
        .await
        .expect("F4：发出前读起点失败后，原生记录写入后必须在 2 秒内确认已发送")
        .unwrap()
        .unwrap();
    assert_eq!(receipt["deliveryState"], "accepted");
    assert_eq!(receipt["pendingSteering"], false);
    assert_eq!(receipt["clientId"], "direct-f4-1");
    assert!(receipt["sentAtMs"].as_u64().is_some_and(|v| v > 0));
    let conv = service.conversation(THREAD_ID).await.unwrap();
    assert!(
        conv.active(),
        "F4：确认应来自原生记录恢复，早于 10 秒延迟的模型输出与轮次结束"
    );
    assert_eq!(
        steer_order(&conv.turns.to_vec()),
        ["[直接发送恢复测试]"],
        "直接发送经原生记录确认后正文应已落位"
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_stop_returns_uneffective_to_paused_queue_and_keeps_late_written_effective() {
    // F5a：停止时引导还没被 CLI 读到 -> 核对两遍后从正文移除，退回排队区原位标“已暂停”。
    {
        let (_dir, service, auth, runtime, _path) = fixture(false).await;
        // 再排一条在后面的消息，验证退回原位（插在 queued-after 前面）。
        service
            .saved
            .lock()
            .await
            .conversations
            .get_mut(THREAD_ID)
            .unwrap()
            .remote_queue
            .enqueue(
                json!({"clientUserMessageId": "queued-after", "prompt": "排在后面的消息"}),
                now_ms() + 10,
            );
        push_text_chunk(&service, "agent_message_chunk", "停止前的输出").await;
        let _ = accept_pending_steer(&service, &auth, &runtime).await;

        // 点击停止，原引导 prompt 返回 cancelled，原生记录始终没有写入这条引导。
        stop_and_cancel_turn(&service, &auth, &runtime).await;

        let conv = service.conversation(THREAD_ID).await.unwrap();
        assert_eq!(
            steer_order(&conv.turns.to_vec()),
            ["停止前的输出"],
            "F5a：停止时没生效的引导不能留在正文中"
        );
        let queue_ids: Vec<&str> = conv
            .remote_queue
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect();
        assert_eq!(
            queue_ids,
            vec!["queued-1", "queued-after"],
            "F5a：没生效的引导必须退回排队区原位（位于 queued-after 前面）"
        );
        assert_eq!(conv.remote_queue.messages[0].state, "paused");
        let snap = service.queue(THREAD_ID).await.unwrap();
        assert_eq!(snap["queuedMessages"][0]["id"], "queued-1");
        assert_eq!(snap["queuedMessages"][0]["paused"], true);
        runtime.client.close().await;
    }

    // F5b：停止的同时 CLI 正好读到，原生记录晚于停止返回才写入（1 秒复核窗口内）-> 已生效，不退回。
    {
        let (_dir, service, auth, runtime, path) = accepted_first_steer(|_| {}).await;
        service
            .command("stop", &json!({"threadId": THREAD_ID}), &auth)
            .await
            .unwrap();
        let late_path = path.clone();
        let writer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            append_transcript_lines(&late_path, &[user_input_row(6, "引导内容")]);
        });
        fixture_call(
            &runtime,
            "fixture/finish",
            json!({"failure": false, "stopReason": "cancelled"}),
        )
        .await;
        wait_conversation_idle(&service).await;
        writer.await.unwrap();

        let conv = service.conversation(THREAD_ID).await.unwrap();
        assert_eq!(
            steer_order(&conv.turns.to_vec()),
            ["引导前的过程", "[引导内容]"],
            "F5b：停止时已读到但晚写入的引导，二次核对必须判已生效并留在正文"
        );
        assert!(
            conv.remote_queue.messages.is_empty(),
            "F5b：已生效的引导不得退回排队区"
        );
        runtime.client.close().await;
    }
}

#[tokio::test]
async fn steering_duplicate_text_stop_keeps_first_effective_and_returns_second_to_queue() {
    // F6：连着引导两条一样的文字，CLI 只读到第一条就点停止 -> 第一条已生效，第二条退回排队区标“已暂停”。
    let (_dir, service, auth, runtime, path) = fixture(false).await;
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut(THREAD_ID)
        .unwrap()
        .remote_queue
        .enqueue(
            json!({"clientUserMessageId": "queued-2", "prompt": "引导内容"}),
            now_ms() + 10,
        );
    push_text_chunk(&service, "agent_message_chunk", "原有输出").await;
    accept_consecutive_pending_steers(&service, &auth, &runtime).await;

    // CLI 只读到第一条（仅写入一条 "引导内容"），随即用户点停止。
    append_transcript_lines(&path, &[user_input_row(6, "引导内容")]);
    stop_and_cancel_turn(&service, &auth, &runtime).await;

    let conv = service.conversation(THREAD_ID).await.unwrap();
    assert_eq!(
        steer_order(&conv.turns.to_vec()),
        ["原有输出", "[引导内容]"],
        "F6：同文两条引导只落盘一条时，只有第一条已生效留在正文"
    );
    let retained_ids: Vec<&str> = conv
        .turns
        .iter()
        .flat_map(|t| t["items"].as_array().into_iter().flatten())
        .filter(|i| i["type"] == "userMessage")
        .filter_map(|i| i["clientId"].as_str())
        .collect();
    assert_eq!(retained_ids, vec!["queued-1"]);
    assert_eq!(conv.remote_queue.messages.len(), 1);
    assert_eq!(conv.remote_queue.messages[0].id, "queued-2");
    assert_eq!(conv.remote_queue.messages[0].state, "paused");
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_accepted_pending_pushes_before_receipt_and_is_visible_in_history_and_uses_dispatch_sent_at()
 {
    // 0.6-3 + 0.6-6：引导接收后、生效前，推送先发且与排队移除紧邻、读历史可见、sentAtMs 为交给 CLI 时刻（非排队时刻）。
    let (_dir, service, auth, runtime, path) = fixture(false).await;
    let queued_long_ago = now_ms().saturating_sub(300_000);
    {
        let mut saved = service.saved.lock().await;
        saved
            .conversations
            .get_mut(THREAD_ID)
            .unwrap()
            .remote_queue
            .messages[0]
            .created_at = queued_long_ago;
    }
    push_text_chunk(&service, "agent_message_chunk", "前段输出").await;
    service.published_events.lock().unwrap().clear();

    let before_dispatch = now_ms();
    let receipt = accept_pending_steer(&service, &auth, &runtime).await;

    // 1) 回执字段完整且 sentAtMs 为交给 CLI 的时刻（远晚于 5 分钟前的排队时刻）。
    assert_eq!(receipt["clientId"], "queued-1");
    assert_eq!(receipt["clientUserMessageId"], "queued-1");
    assert_eq!(receipt["turnId"], "turn-1");
    let sent_at = receipt["sentAtMs"].as_u64().expect("回执必须包含 sentAtMs");
    assert!(
        sent_at >= before_dispatch && sent_at > queued_long_ago + 60_000,
        "0.6-6：sentAtMs({sent_at}) 必须是交给 CLI 的时刻而非排队时刻({queued_long_ago})"
    );

    // 2) 推送先于回执返回，且同时包含待生效 item/updated 与移除该项的 thread/queue/changed。
    let events = service.published_events.lock().unwrap().clone();
    let pushed_item = events
        .iter()
        .find(|ev| {
            ev["method"] == "item/updated"
                && ev["params"]["item"]["clientId"] == "queued-1"
                && ev["params"]["item"]["pendingSteering"] == true
        })
        .expect("接收后回执前必须已推送 pendingSteering: true 的 item/updated");
    assert_eq!(pushed_item["params"]["item"]["turnId"], "turn-1");
    assert_eq!(pushed_item["params"]["item"]["sentAtMs"], sent_at);
    let pushed_queue = events
        .iter()
        .rev()
        .find(|ev| ev["method"] == "thread/queue/changed")
        .expect("接收后回执前必须已推送 thread/queue/changed 移除排队行");
    assert!(
        pushed_queue["params"]["queuedMessages"]
            .as_array()
            .unwrap()
            .is_empty(),
        "排队区推送中该消息必须已消失"
    );

    // 3) 生效前立刻读历史接口：同样能看到这条待生效引导。
    let hist_steer = find_history_user_item(&service, &auth, "queued-1").await;
    assert_eq!(hist_steer["pendingSteering"], true);
    assert_eq!(hist_steer["turnId"], "turn-1");
    assert_eq!(hist_steer["sentAtMs"], sent_at);

    // 4) 原生记录落盘生效后，位置不变且不再标待生效。
    append_transcript_lines(&path, &[user_input_row(6, "引导内容")]);
    notify_native_progress(&service).await;
    assert_eq!(
        wait_steer_effective(&service, "引导内容").await,
        ["前段输出", "[引导内容]"]
    );
    let hist_steer_after = find_history_user_item(&service, &auth, "queued-1").await;
    assert!(hist_steer_after.get("pendingSteering").is_none());
    assert_eq!(hist_steer_after["sentAtMs"], sent_at);

    finish_and_wait_idle(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_split_turns_emit_turn_completed_for_every_split_turn() {
    // 0.6-7：执行中引导并生效后自然结束拆成多轮 -> 拆出的每一轮都必须发送 turn/completed 通知。
    let (_dir, service, _auth, runtime, path) = accepted_first_steer(|_| {}).await;
    // 在原轮前面补一条初始用户消息，确保自然结束后拆为原轮 turn-1 + 引导轮 turn-1-steer-turn-queued-1。
    {
        let mut saved = service.saved.lock().await;
        let items = saved.conversations.get_mut(THREAD_ID).unwrap().turns[0]["items"]
            .as_array_mut()
            .unwrap();
        items.insert(
            0,
            json!({
                "id": "turn-1-user",
                "clientId": "u0",
                "type": "userMessage",
                "sentAtMs": now_ms().saturating_sub(5000),
                "content": [{ "type": "text", "text": "初始提问" }]
            }),
        );
    }
    append_transcript_lines(&path, &[user_input_row(6, "引导内容")]);
    notify_native_progress(&service).await;
    assert_eq!(
        wait_steer_effective(&service, "引导内容").await,
        ["[初始提问]", "引导前的过程", "[引导内容]"]
    );
    push_text_chunk(&service, "agent_message_chunk", "针对引导的最终回答").await;
    service.published_events.lock().unwrap().clear();

    finish_and_wait_idle(&service, &runtime, false).await;

    let events = service.published_events.lock().unwrap().clone();
    let completed_turn_ids: Vec<&str> = events
        .iter()
        .filter(|ev| ev["method"] == "turn/completed")
        .filter_map(|ev| ev["params"]["turnId"].as_str())
        .collect();
    assert_eq!(
        completed_turn_ids,
        vec!["turn-1", "turn-1-steer-turn-queued-1"],
        "0.6-7：拆出的每一轮（含原轮 turn-1 与引导轮）都必须发送 turn/completed 通知"
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_aligned_promotion_inserts_before_newer_model_output_and_persists_step_index() {
    // 0.6-1：归位时如果后面已经有针对引导的新回复，按原生记录对齐插在旧回复之后、新回复之前，并持久化 step_index。
    let (_dir, service, _auth, runtime, path) = accepted_first_steer(|path| {
        std::fs::write(
            path,
            "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\",\"content\":\"引导前的过程\"}",
        )
        .unwrap();
    })
    .await;
    // 模拟旧步骤回复已完成，且在待生效期间新步骤已经通过流式推到正文（成为位于 pendingSteering 之前的独立条目）。
    {
        let mut saved = service.saved.lock().await;
        let items = saved.conversations.get_mut(THREAD_ID).unwrap().turns[0]["items"]
            .as_array_mut()
            .unwrap();
        items[0]["status"] = json!("completed");
    }
    push_text_chunk(&service, "agent_message_chunk", "针对引导的新回复").await;
    finish_partial_line(&path);
    append_transcript_lines(
        &path,
        &[
            user_input_row(6, "引导内容"),
            json!({
                "step_index": 7,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "针对引导的新回复",
            }),
        ],
    );
    notify_native_progress(&service).await;
    assert_eq!(
        wait_steer_effective(&service, "引导内容").await,
        ["引导前的过程", "[引导内容]", "针对引导的新回复"],
        "归位时必须按原生记录对齐插到新回复之前，不能放到当前末尾"
    );
    let conv = service.conversation(THREAD_ID).await.unwrap();
    assert_eq!(
        conv.confirmed_input_steps.get("turn-1-steer-queued-1"),
        Some(&6),
        "确认后必须记录并保存原生 step_index"
    );
    finish_and_wait_idle(&service, &runtime, false).await;
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_normal_end_returns_uneffective_to_queue_head_for_auto_dispatch() {
    // 0.6-2：轮次正常结束时核实没生效的引导，退回排队区最前面保持 queued 自动续发，不暂停队列。
    let (_dir, service, auth, runtime, _path) = fixture(false).await;
    service.set_steering_recheck_interval(Duration::from_millis(20));
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut(THREAD_ID)
        .unwrap()
        .remote_queue
        .enqueue(
            json!({"clientUserMessageId": "queued-later", "prompt": "后面排队的普通消息"}),
            now_ms() + 10,
        );
    push_text_chunk(&service, "agent_message_chunk", "正常回答").await;
    let _ = accept_pending_steer(&service, &auth, &runtime).await;

    // 轮次正常 end_turn 结束，但原生转录里始终没有写入 queued-1。
    finish_and_wait_idle(&service, &runtime, false).await;
    let conv = service.conversation(THREAD_ID).await.unwrap();
    assert_eq!(steer_order(&conv.turns.to_vec()), ["正常回答"]);
    assert!(!conv.remote_queue.paused, "正常结束退回队头不得暂停队列");
    let queue_ids: Vec<&str> = conv
        .remote_queue
        .messages
        .iter()
        .map(|m| m.id.as_str())
        .collect();
    assert_eq!(
        queue_ids,
        vec!["queued-1", "queued-later"],
        "正常结束没生效的引导必须退回队头排在 queued-later 前面"
    );
    assert_eq!(conv.remote_queue.messages[0].state, "queued");
    assert_eq!(
        conv.remote_queue.next_ready().map(|m| m.id),
        Some("queued-1".to_owned()),
        "退回队头后必须可被队列循环自动续发"
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_suspected_match_returns_to_needs_check_without_auto_resend() {
    // 0.6-2：原生记录出现包含前 20 字但全文不同的“疑似是它”输入 -> 留在排队区原位标“待核对”，绝不自动重发。
    let long_prompt = "请帮我把这里的轮询超时改成一百八十秒并检查全部日志";
    let (_dir, service, auth, runtime, path) = fixture(false).await;
    service.set_steering_recheck_interval(Duration::from_millis(20));
    {
        let mut saved = service.saved.lock().await;
        let q = &mut saved.conversations.get_mut(THREAD_ID).unwrap().remote_queue;
        q.messages[0].payload["prompt"] = json!(long_prompt);
        q.enqueue(
            json!({"clientUserMessageId": "queued-after", "prompt": "后面的排队消息"}),
            now_ms() + 10,
        );
    }
    let _ = accept_pending_steer(&service, &auth, &runtime).await;

    let suspected_text = format!(
        "{}（被改写后的截断文本）",
        long_prompt.chars().take(20).collect::<String>()
    );
    append_transcript_lines(&path, &[user_input_row(6, &suspected_text)]);
    finish_and_wait_idle(&service, &runtime, false).await;

    let conv = service.conversation(THREAD_ID).await.unwrap();
    assert!(
        steer_order(&conv.turns.to_vec()).is_empty(),
        "认不出的疑似引导不能留在正文里冒充已生效"
    );
    let queue_ids: Vec<&str> = conv
        .remote_queue
        .messages
        .iter()
        .map(|m| m.id.as_str())
        .collect();
    assert_eq!(queue_ids, vec!["queued-1", "queued-after"]);
    assert_eq!(conv.remote_queue.messages[0].state, "unknown");
    assert!(
        conv.remote_queue.next_ready().is_none(),
        "存在待核对项时后面的消息不得自动续发"
    );
    let snap = service.queue(THREAD_ID).await.unwrap();
    assert_eq!(
        snap["queuedMessages"][0]["remoteDeliveryState"],
        "outcome-unknown"
    );
    assert_eq!(snap["queuedMessages"][0]["canSendNow"], false);
    runtime.client.close().await;
}

#[tokio::test]
async fn steering_restart_reconciles_effective_and_returns_uneffective_to_paused() {
    // 0.6-1 / 0.6-2（R5）：重启恢复时先核对原生记录再决定归位或退回排队区，绝不盲目抹掉 pendingSteering。
    let (dir, service, _auth, runtime, path) = accepted_first_steer(|_| {}).await;
    // 1) 原生记录未落盘时重启：第 1 遍未命中，保持待核对并在第 2 遍复核后退回排队区标“已暂停”。
    let mut conv_unwritten = service.conversation(THREAD_ID).await.unwrap();
    let pass1_unwritten =
        reconcile_pending_steerings_on_startup_pass1(&mut conv_unwritten, Some(dir.path()));
    assert!(
        pass1_unwritten.needs_recheck && pass1_unwritten.pass1_completed,
        "未落盘的待生效引导在重启第 1 遍后应保持待复核"
    );
    let keep_ids: HashSet<String> = conv_unwritten
        .pending_steering_records
        .keys()
        .cloned()
        .collect();
    let _ = normalize_loaded_turns_preserving_pending(
        conv_unwritten.turns.untracked_arcs_mut(),
        "audit",
        Some(&keep_ids),
    );
    assert_eq!(
        steer_order(&conv_unwritten.turns.to_vec()),
        ["引导前的过程", "[引导内容·待生效]"],
        "R5：重启归一化绝不能不核对就抹掉 pendingSteering 标记"
    );

    // 持久化该状态并重启服务（注入测试 gemini_root 与短复核间隔），验证二次复核退回排队区标“已暂停”。
    let restored = Antigravity::open_for_test(dir.path()).unwrap();
    *restored.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
    restored.set_steering_recheck_interval(Duration::from_millis(20));
    restored
        .run_reconcile_until_settled(THREAD_ID.to_owned(), None, true, true, true)
        .await;
    let after_recheck = restored.conversation(THREAD_ID).await.unwrap();
    assert_eq!(
        steer_order(&after_recheck.turns.to_vec()),
        ["引导前的过程"],
        "重启核对确认未生效后必须从正文移走"
    );
    assert_eq!(after_recheck.remote_queue.messages.len(), 1);
    assert_eq!(after_recheck.remote_queue.messages[0].id, "queued-1");
    assert_eq!(after_recheck.remote_queue.messages[0].state, "paused");

    // 2) 原生记录已落盘时重启：第 1 遍直接核对命中，归位并记下 step_index。
    append_transcript_lines(&path, &[user_input_row(6, "引导内容")]);
    let mut conv_written = service.conversation(THREAD_ID).await.unwrap();
    let pass1_written =
        reconcile_pending_steerings_on_startup_pass1(&mut conv_written, Some(dir.path()));
    assert!(
        !pass1_written.needs_recheck && pass1_written.pass1_completed,
        "已落盘的待生效引导在重启第 1 遍即应核对完毕"
    );
    assert_eq!(
        steer_order(&conv_written.turns.to_vec()),
        ["引导前的过程", "[引导内容]"]
    );
    assert_eq!(
        conv_written
            .confirmed_input_steps
            .get("turn-1-steer-queued-1"),
        Some(&6)
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn legacy_confirmed_user_messages_backfill_step_index_in_background() {
    // 0.6-1：旧版本留下的历史用户消息缺少 confirmed_input_steps 时，后台使用唯一查找函数静默补记并落盘。
    let (dir, service, _auth, runtime, path) = fixture(false).await;
    let sent_1 = now_ms().saturating_sub(20_000);
    let sent_2 = now_ms().saturating_sub(10_000);
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(THREAD_ID).unwrap();
        conv.turns = vec![
            json!({
                "id": "legacy-turn-1",
                "status": "completed",
                "turnStartedAtMs": sent_1,
                "items": [
                    {
                        "id": "legacy-turn-1-user",
                        "clientId": "legacy-u1",
                        "type": "userMessage",
                        "sentAtMs": sent_1,
                        "content": [{ "type": "text", "text": "旧版本第一条消息" }]
                    }
                ]
            }),
            json!({
                "id": "legacy-turn-2",
                "status": "completed",
                "turnStartedAtMs": sent_2,
                "items": [
                    {
                        "id": "legacy-turn-2-user",
                        "clientId": "legacy-u2",
                        "type": "userMessage",
                        "sentAtMs": sent_2,
                        "content": [{ "type": "text", "text": "旧版本第二条消息" }]
                    }
                ]
            }),
        ]
        .into();
        conv.active_turn_id = None;
        conv.confirmed_input_steps.clear();
        service
            .persist_locked(&mut saved, Some(THREAD_ID))
            .await
            .unwrap();
    }
    append_transcript_lines(
        &path,
        &[
            user_input_row(6, "旧版本第一条消息"),
            user_input_row(8, "旧版本第二条消息"),
        ],
    );
    let source =
        input_receipt::Source::new(dir.path().to_owned(), "antigravity-cli", "audit", true);
    service.maybe_spawn_backfill_legacy_input_steps(THREAD_ID, source);

    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let conv = service.conversation(THREAD_ID).await.unwrap();
            if conv.confirmed_input_steps.get("legacy-turn-1-user") == Some(&6)
                && conv.confirmed_input_steps.get("legacy-turn-2-user") == Some(&8)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("旧版本留下的用户消息必须在后台补记并保存原生 step_index");

    let restored = Antigravity::open_for_test(dir.path()).unwrap();
    let persisted = restored.conversation(THREAD_ID).await.unwrap();
    assert_eq!(
        persisted.confirmed_input_steps.get("legacy-turn-1-user"),
        Some(&6)
    );
    assert_eq!(
        persisted.confirmed_input_steps.get("legacy-turn-2-user"),
        Some(&8)
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn c3_direct_confirm_preserves_earlier_pending_and_aligns_before_later_model_steps() {
    // C3：Direct 确认一条引导时，① 绝不未经原生核对就把前序其他待生效引导擅自转正；
    // ② 若 turn["items"] 后方已到达属于 step > matched_step 的新模型文本，必须按原生记录对齐插入其前。
    let (_dir, service, auth, runtime, path) = accepted_first_steer(|_| {}).await;
    let q2 = {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(THREAD_ID).unwrap();
        let turn = conv.turns.find_mut(|t| t["id"] == "turn-1").unwrap();
        // 插入一个已属于 step 8 的模型文本项到 timeline 末尾（位于待生效引导之前）
        let items = turn["items"].as_array_mut().unwrap();
        let pos = projection::timeline_end(items);
        items.insert(
            pos,
            json!({
                "id": "turn-1-agent-after-q2",
                "type": "agentMessage",
                "text": "后到达的模型新回复"
            }),
        );
        conv.remote_queue.enqueue(
            json!({"clientUserMessageId": "queued-2", "prompt": "第二条直认引导"}),
            now_ms() + 20,
        )
    };
    append_transcript_lines(
        &path,
        &[
            user_input_row(7, "第二条直认引导"),
            json!({
                "step_index": 8,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "content": "后到达的模型新回复"
            }),
        ],
    );
    let dispatched_blocks = vec![json!({"type": "text", "text": "第二条直认引导"})];
    let _ = service
        .confirm_steering_message_with_boundary(ConfirmSteeringRequest {
            id: THREAD_ID,
            native_id: &runtime.native_session_id,
            turn_id: "turn-1",
            message: &q2,
            acp_text: Some("第二条直认引导"),
            inline_files: &[],
            dispatched_blocks: &dispatched_blocks,
            dispatched_at: now_ms(),
            matched_step: Some(7),
            mode: SteeringConfirmMode::Direct {
                require_active: true,
                confirm_by: "transcript_receipt",
            },
            injected_side_boundary: false,
        })
        .await
        .unwrap();

    let conv = service.conversation(THREAD_ID).await.unwrap();
    let order = steer_order(&conv.turns.to_vec());
    assert_eq!(
        order,
        [
            "引导前的过程",
            "[第二条直认引导]",
            "后到达的模型新回复",
            "[引导内容·待生效]"
        ],
        "C3：第二条直认引导必须对齐在后到达模型回复之前，且绝不擅自转正前序未核对的待生效引导"
    );
    assert!(
        conv.pending_steering_records
            .contains_key("turn-1-steer-queued-1"),
        "C3：前序待生效引导记录必须保留"
    );
    let _ = auth;
    runtime.client.close().await;
}

#[tokio::test]
async fn c4_m5_startup_without_root_preserves_legacy_pending_and_reconcile_retries_io_error() {
    // C4 + M5：
    // 1) 无 startup_root（如 WSL）且旧存档缺少 pending_steering_records 时，启动期补齐记录并返回 pass1_completed = false；
    // 2) 终态核对遇临时读盘失败（目录占位/半行截断）后恢复时，绝不谎报 Suspected，后台退避重读后得出真实结局。
    let (_dir, service, _auth, runtime, path) = accepted_first_steer(|_| {}).await;
    service.set_steering_recheck_interval(Duration::from_millis(30));
    let mut legacy_conv = service.conversation(THREAD_ID).await.unwrap();
    legacy_conv.pending_steering_records.clear();
    let p1 = reconcile_pending_steerings_on_startup_pass1(&mut legacy_conv, None);
    assert!(
        p1.needs_recheck && !p1.pass1_completed,
        "C4/M5：无 startup_root 时必须标记需要完整两遍核对（pass1_completed=false）"
    );
    assert!(
        legacy_conv
            .pending_steering_records
            .contains_key("turn-1-steer-queued-1"),
        "C4/M5：旧存档缺失 pending_steering_records 时必须先补齐记录防归一化抹除"
    );

    // 制造临时不可读（将转录文件移走并用同名目录占位导致 io_error），再在 120ms 后恢复并写入原生命中记录。
    let backup = path.with_extension("jsonl.bak");
    std::fs::rename(&path, &backup).unwrap();
    std::fs::create_dir(&path).unwrap();
    let restore_path = path.clone();
    let restore_backup = backup.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        std::fs::remove_dir(&restore_path).unwrap();
        std::fs::rename(&restore_backup, &restore_path).unwrap();
        append_transcript_lines(&restore_path, &[user_input_row(6, "引导内容")]);
    });

    service
        .reconcile_pending_steerings_at_turn_end(THREAD_ID, "turn-1", true)
        .await;
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let conv = service.conversation(THREAD_ID).await.unwrap();
            if conv.pending_steering_records.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("M5：临时读盘故障恢复后后台退避核对必须收敛");

    let settled = service.conversation(THREAD_ID).await.unwrap();
    assert_eq!(
        steer_order(&settled.turns.to_vec()),
        ["引导前的过程", "[引导内容]"],
        "M5：读盘临时失败恢复后应正确归位而非谎报疑似输入退回排队区"
    );
    assert!(
        settled.remote_queue.messages.is_empty(),
        "M5：已生效引导绝不能被误退回排队区标待核对"
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn edit_resend_reuses_step_then_stop_must_not_requeue_effective_steer() {
    // 阶段 0.6 返工 T3 回归测试：防止官方 /rewind 编辑重发复用旧 step_index 时，
    // 已删旧消息残留在 confirmed_input_steps 的步号导致已生效引导被跳过、停止后被误退回排队区。
    let (_dir, service, auth, runtime, path) = accepted_first_steer(|_| {}).await;
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut(THREAD_ID)
        .unwrap()
        .confirmed_input_steps
        .insert("被编辑掉的旧消息".into(), 6);
    append_transcript_lines(&path, &[user_input_row(6, "引导内容")]);
    stop_and_cancel_turn(&service, &auth, &runtime).await;
    let conv = service.conversation(THREAD_ID).await.unwrap();
    let queue = format_remote_queue_entries(&conv);
    runtime.client.close().await;
    assert!(
        queue.is_empty(),
        "CLI 已经读到的引导被退回排队区：{queue:?}"
    );
    assert_eq!(
        steer_order(&conv.turns.to_vec()),
        ["引导前的过程", "[引导内容]"],
        "已生效引导必须归位留在正文"
    );
}

#[tokio::test]
async fn edit_resend_reuses_step_direct_send_confirms_from_record() {
    // 阶段 0.6 返工 T3 回归测试：防止编辑重发复用旧 step_index 后，
    // 残留步号跳过新消息的原生记录，导致直接发送干等 6 秒直到模型输出才显示已发送。
    // mock 收到 session/prompt 后写出就绪标记并挂起模型输出与结束回执，确定性证明确认只依赖原生记录。
    let (_dir, service, runtime, path, prompt_seen) = setup_direct_send_prompt_seen_fixture(
        None,
        "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n",
        "edit-resend-prompt-seen.flag",
    )
    .await;
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut(THREAD_ID)
        .unwrap()
        .confirmed_input_steps
        .insert("被编辑掉的旧消息".into(), 6);
    let payload = json!({"threadId": THREAD_ID, "clientUserMessageId": "edit-resend", "prompt": "改过以后重发"});
    let (s, r, p) = (service.clone(), runtime.clone(), payload.clone());
    let sending = tokio::spawn(async move { s.dispatch_turn(THREAD_ID, &r, &p).await });
    wait_prompt_seen_flag(
        &prompt_seen,
        "mock 应在超时前收到 session/prompt 并写回就绪标记",
    )
    .await;
    let started = std::time::Instant::now();
    append_transcript_lines(&path, &[user_input_row(6, "改过以后重发")]);
    // 恢复阶段 0.6 返工 T3 原 < 2500ms SLA 硬约束。
    let receipt = tokio::time::timeout(Duration::from_millis(2500), sending)
        .await
        .expect("编辑重发复用步号后必须在 2500ms 内从原生记录直接确认，不能等待模型输出")
        .unwrap()
        .unwrap();
    let ms = started.elapsed().as_millis();
    let conv = service.conversation(THREAD_ID).await.unwrap();
    runtime.client.close().await;
    assert_eq!(receipt["deliveryState"], json!("accepted"));
    assert!(ms < 2500, "编辑重发后要等 {ms} 毫秒才确认");
    assert!(
        conv.active(),
        "确认应直接来自原生记录而非等待模型输出或轮次结束"
    );
    assert_eq!(steer_order(&conv.turns.to_vec()), ["[改过以后重发]"]);
}

/// 阶段 0.6 返工 T4 回归辅助：模拟新会话首轮已有输出（或同时已有已确认引导）时，
/// 轮次收尾瞬间原生记录文件暂时被占用或暂时找不到，验证后台持续退避重试并在文件恢复后自行核对归位，
/// 绝不因临时 NotFound / 占锁误判未生效而自动重发第二遍。
async fn turn_end_unreadable_recovers_after_transcript_returns(
    missing: bool,
    first_effective: bool,
) -> Vec<String> {
    let (_dir, service, auth, runtime, path) = fixture_with_fast_recheck().await;
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(THREAD_ID).unwrap();
        conv.remote_queue.enqueue(
            json!({"clientUserMessageId": "queued-2", "prompt": "第二条引导"}),
            now_ms(),
        );
    }
    accept_consecutive_pending_steers(&service, &auth, &runtime).await;
    push_text_chunk(&service, "agent_message_chunk", "引导前的过程").await;
    if first_effective {
        append_transcript_lines(&path, &[user_input_row(6, "引导内容")]);
        notify_native_progress(&service).await;
        let _ = wait_steer_effective(&service, "引导内容").await;
    }
    let hidden = path.with_extension("hidden");
    let hold: Option<std::fs::File> = if missing {
        std::fs::rename(&path, &hidden).unwrap();
        None
    } else {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&path)
                .unwrap();
            assert!(
                std::fs::File::open(&path).is_err(),
                "先决确认：独占 share_mode(0) 占锁期间必须阻止常规 File::open 读取"
            );
            Some(file)
        }
        #[cfg(not(windows))]
        {
            unreachable!("非 Windows 平台无强制共享排他锁，占锁用例已限定 #[cfg(windows)]");
        }
    };
    let (s2, r2) = (service.clone(), runtime.clone());
    let finishing = tokio::spawn(async move { finish_and_wait_idle(&s2, &r2, false).await });
    // 不可读期间轮次收尾遇临时读盘失败会交由后台退避重试并收敛会话空闲；等待 finishing 完成即可确定已进入重试阶段。
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, finishing)
        .await
        .expect("轮次收尾遇临时不可读时必须转交后台退避重试并正常收敛会话空闲")
        .unwrap();
    let mid = service.conversation(THREAD_ID).await.unwrap();
    assert!(!mid.active(), "轮次收尾后会话应已进入空闲态");
    assert!(
        mid.pending_steering_records
            .contains_key("turn-1-steer-queued-2"),
        "临时不可读期间不得误清待生效引导记录"
    );
    assert!(
        mid.remote_queue.messages.is_empty(),
        "临时不可读期间不得误把引导退回排队区"
    );
    let rows = if first_effective {
        vec![
            json!({"step_index":7,"type":"PLANNER_RESPONSE"}),
            user_input_row(8, "第二条引导"),
        ]
    } else {
        vec![
            user_input_row(6, "引导内容"),
            user_input_row(7, "第二条引导"),
        ]
    };
    // 在解除占锁 / 恢复文件前先写入全部新增记录，确保文件重新可读瞬间即含完整数据，消除释放锁与追加写入之间的竞态窗口。
    if let Some(mut file) = hold {
        use std::io::Seek;
        file.seek(std::io::SeekFrom::End(0)).unwrap();
        for row in &rows {
            writeln!(file, "{row}").unwrap();
        }
        file.flush().unwrap();
        drop(file);
    } else {
        append_transcript_lines(&hidden, &rows);
        std::fs::rename(&hidden, &path).unwrap();
    }
    let order = wait_steer_effective(&service, "第二条引导").await;
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while !service
            .conversation(THREAD_ID)
            .await
            .unwrap()
            .pending_steering_records
            .is_empty()
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("文件恢复核对生效后全部待生效引导记录应收敛清空");
    let conv = service.conversation(THREAD_ID).await.unwrap();
    let queue = format_remote_queue_entries(&conv);
    assert!(
        queue.is_empty(),
        "文件恢复核对生效后引导不得残留在排队区：{queue:?}"
    );
    runtime.client.close().await;
    order
}

// Unix 建议锁不阻止常规 File::open 读取，强制共享排他占锁恢复用例仅在 Windows 运行；
// 跨平台不可读恢复边界由下方 turn_end_unreadable_missing_{split,whole} 覆盖。
#[cfg(windows)]
#[tokio::test]
async fn turn_end_unreadable_locked_split() {
    // 防止首轮第一条引导已生效、收尾时记录文件被独占占锁导致第二条引导无法自行恢复。
    let o = turn_end_unreadable_recovers_after_transcript_returns(false, true).await;
    assert!(
        o.contains(&"[第二条引导]".to_owned()),
        "没有自己恢复：{o:?}"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn turn_end_unreadable_locked_whole() {
    // 防止首轮两条待生效引导在收尾时记录文件被独占占锁导致无法自行恢复。
    let o = turn_end_unreadable_recovers_after_transcript_returns(false, false).await;
    assert!(
        o.contains(&"[第二条引导]".to_owned()),
        "没有自己恢复：{o:?}"
    );
}

#[tokio::test]
async fn turn_end_unreadable_missing_split() {
    // 阶段 0.6 返工 T4：防止新会话首轮已有已确认输入和模型输出，收尾时记录文件暂时找不到被误判为“完整读完且无此条”而自动重发。
    let o = turn_end_unreadable_recovers_after_transcript_returns(true, true).await;
    assert!(
        o.contains(&"[第二条引导]".to_owned()),
        "没有自己恢复：{o:?}"
    );
}

#[tokio::test]
async fn turn_end_unreadable_missing_whole() {
    // 阶段 0.6 返工 T4：防止新会话首轮虽无已确认步号但已有模型输出，收尾时记录文件暂时找不到被误判为“无此条”而自动重发。
    let o = turn_end_unreadable_recovers_after_transcript_returns(true, false).await;
    assert!(
        o.contains(&"[第二条引导]".to_owned()),
        "没有自己恢复：{o:?}"
    );
}

#[tokio::test]
async fn fresh_turn_without_confirmed_input_or_output_treats_missing_transcript_as_ineffective() {
    // 阶段 0.6 返工 T4 边界保护：新会话首轮既未确认过任何输入，也没有任何非 userMessage 输出（CLI 什么都没来得及做），
    // 记录文件不存在时仍按未生效收敛并退回排队区标已暂停，避免永远卡在待生效重试。
    let (_dir, service, auth, runtime, path) = fixture(false).await;
    service.set_steering_recheck_interval(Duration::from_millis(20));
    let sending = send(&service, &auth);
    pending(&runtime).await;
    finish_turn_with_reason(&service, "end_turn").await;
    let res = tokio::time::timeout(Duration::from_secs(2), sending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(res["pendingSteering"], true);
    // 删除初始测试文件，且该轮只有 pendingSteering userMessage、无任何模型输出、confirmed_input_steps 为空。
    std::fs::remove_file(&path).unwrap();
    service
        .reconcile_pending_steerings_at_turn_end(THREAD_ID, "turn-1", true)
        .await;
    let conv = service.conversation(THREAD_ID).await.unwrap();
    assert!(
        conv.pending_steering_records.is_empty(),
        "两条条件都不成立时缺文件应按未生效立刻收敛"
    );
    assert_eq!(conv.remote_queue.messages.len(), 1);
    assert_eq!(conv.remote_queue.messages[0].id, "queued-1");
    assert_eq!(conv.remote_queue.messages[0].state, "paused");
    runtime.client.close().await;
}

/// R5（只读 #5，防早认窗口内引导收到 cancelled 时因记录文件暂缺/占锁直接落成 Suspected 锁死队列）：
/// 新会话首轮已有已确认输入和模型输出，早认窗口内引导收到 cancelled 时记录文件暂时移走 ->
/// 不得立刻标成队列 `unknown`（待核对）结束确认，而应转交后台持续重试；文件恢复后自动核对并退回排队区标已暂停。
#[tokio::test]
async fn r5_unaccepted_steering_missing_transcript_retries_in_background_instead_of_suspected() {
    let (_dir, service, auth, runtime, path) = fixture_with_fast_recheck().await;
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(THREAD_ID).unwrap();
        conv.confirmed_input_steps.insert("u0".into(), 1);
        conv.turns.get_mut(0).unwrap()["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id": "m0", "type": "agentMessage", "text": "已有输出"}));
    }
    let hidden = path.with_extension("r5-hidden");
    std::fs::rename(&path, &hidden).unwrap();

    // 早认窗口内（未收到 superseded 前），令引导 RPC 返回 cancelled。
    let sending = send(&service, &auth);
    pending(&runtime).await;
    fixture_call(
        &runtime,
        "fixture/finish",
        json!({"stopReason": "cancelled"}),
    )
    .await;

    let res = tokio::time::timeout(Duration::from_secs(3), sending)
        .await
        .expect("早认窗口 cancelled 遇缺文件转交后台重试后应及时返回，不阻塞调用方");
    let conv_mid = service.conversation(THREAD_ID).await.unwrap();
    let queue_states: Vec<(&str, &str)> = conv_mid
        .remote_queue
        .messages
        .iter()
        .map(|m| (m.id.as_str(), m.state.as_str()))
        .collect();
    assert!(
        !conv_mid
            .remote_queue
            .messages
            .iter()
            .any(|m| m.id == "queued-1" && m.state == "unknown"),
        "R5：记录文件暂缺触发 NeedsRetry 时绝不能直接标成队列 unknown（待核对）结束确认；res={res:?}, queue={queue_states:?}"
    );
    assert!(
        conv_mid
            .pending_steering_records
            .contains_key("turn-1-steer-queued-1"),
        "R5：NeedsRetry 必须保留待生效记录交后台持续核对"
    );

    // 恢复不含该引导的记录文件后，后台持续重试应得出 Ineffective 结局并退回排队区标 paused。
    std::fs::rename(&hidden, &path).unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let conv = service.conversation(THREAD_ID).await.unwrap();
            if conv.pending_steering_records.is_empty()
                && conv
                    .remote_queue
                    .messages
                    .iter()
                    .any(|m| m.id == "queued-1" && m.state == "paused")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("R5：记录文件恢复后后台必须自动完成两遍核对并退回排队区标 paused");
    runtime.client.close().await;
}

/// 实测建议 #3 防回归：`ObserveInputRequest.written` 发送端被丢弃（ACP 未实际落写）时必须立刻返回 None。
#[tokio::test]
async fn observe_input_returns_none_when_written_channel_drops() {
    let (dir, service, _auth, runtime, path) = fixture(false).await;
    let now = now_ms();
    append_transcript_lines(
        &path,
        &[json!({
            "step_index": 9,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n未落写不应命中\n</USER_REQUEST>"
        })],
    );
    let source =
        input_receipt::Source::new(dir.path().into(), "antigravity-cli", "audit", false).unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    drop(tx);
    let hit = input_receipt::observe_input_if_runtime_alive(
        input_receipt::ObserveInputRequest {
            source: Some(source),
            cursor: None,
            target: Some(input_receipt::InputLookupTarget {
                item_id: "item-drop".into(),
                matcher: input_receipt::InputMatcher::Exact(input_receipt::ExpectedInput {
                    text: "未落写不应命中".into(),
                    media_count: 0,
                }),
                dispatched_at: now,
            }),
            claimed_steps: HashSet::new(),
            origin: input_receipt::TranscriptOrigin::Existing,
            initial_skip: None,
            written: Some(rx),
        },
        &service.runtimes,
        THREAD_ID,
        &runtime,
    )
    .await;
    assert!(hit.is_none(), "written 通道未写入即丢弃时必须返回 None");
    runtime.client.close().await;
}

/// AGY-017 时机 A：停止后经两遍转录核对确认受管引导为 `Ineffective` 退回排队区时，
/// 必须按归一化正文与派发时间窗口精准摘除 `.system_generated/messages/` 中对应的未投递用户消息及 `undelivered/` 标记，
/// 完整保留已投递用户消息、系统/子智能体/后台任务消息、时间窗外无关消息与无关文件。
#[tokio::test]
async fn steering_stop_returns_uneffective_cleans_undelivered_user_mailbox_and_preserves_other_entries()
 {
    let (dir, service, auth, runtime, _path) = fixture(false).await;
    service.set_steering_recheck_interval(Duration::from_millis(20));
    push_text_chunk(&service, "agent_message_chunk", "停止前的输出").await;
    let _ = accept_pending_steer(&service, &auth, &runtime).await;

    let messages_dir = dir
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("messages");
    let undelivered_dir = messages_dir.join("undelivered");
    std::fs::create_dir_all(&undelivered_dir).unwrap();
    let now_rfc3339 = chrono::Utc::now().to_rfc3339();
    let old_rfc3339 = (chrono::Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
    for (name, body, mark_undelivered) in [
        (
            "steer-pending.json",
            json!({
                "id": "steer-pending",
                "sender": "user",
                "recipient": "audit",
                "timestamp": now_rfc3339,
                "content": "  引导内容\n"
            }),
            true,
        ),
        (
            "other-user-old.json",
            json!({
                "id": "other-user-old",
                "sender": "user",
                "recipient": "audit",
                "timestamp": old_rfc3339,
                "content": "引导内容"
            }),
            true,
        ),
        (
            "sys-notice.json",
            json!({
                "id": "sys-notice",
                "sender": "system",
                "recipient": "audit",
                "timestamp": now_rfc3339,
                "content": "引导内容"
            }),
            true,
        ),
        (
            "task-notice.json",
            json!({
                "id": "task-notice",
                "sender": "audit/task-1",
                "recipient": "audit",
                "timestamp": now_rfc3339,
                "content": "Task finished"
            }),
            true,
        ),
        (
            "read-user.json",
            json!({
                "id": "read-user",
                "sender": "user",
                "recipient": "audit",
                "timestamp": now_rfc3339,
                "content": "历史已读消息"
            }),
            false,
        ),
    ] {
        std::fs::write(
            messages_dir.join(name),
            serde_json::to_string(&body).unwrap(),
        )
        .unwrap();
        if mark_undelivered {
            std::fs::write(undelivered_dir.join(name), b"").unwrap();
        }
    }
    std::fs::write(messages_dir.join("read.json"), r#"{"read-user":true}"#).unwrap();

    stop_and_cancel_turn(&service, &auth, &runtime).await;

    assert!(
        !messages_dir.join("steer-pending.json").exists(),
        "AGY-017 时机 A：未生效引导退回排队区后必须移除对应未投递用户信箱文件"
    );
    assert!(
        !undelivered_dir.join("steer-pending.json").exists(),
        "AGY-017 时机 A：必须同步移除对应 undelivered 标记"
    );
    assert!(
        messages_dir.join("other-user-old.json").exists(),
        "超出派发时间窗口的旧未投递消息不得被时机 A 误删"
    );
    assert!(
        messages_dir.join("sys-notice.json").exists()
            && undelivered_dir.join("sys-notice.json").exists(),
        "系统通知绝不能被误删"
    );
    assert!(
        messages_dir.join("task-notice.json").exists()
            && undelivered_dir.join("task-notice.json").exists(),
        "后台任务通知绝不能被误删"
    );
    assert!(
        messages_dir.join("read-user.json").exists(),
        "已读历史用户消息绝不能被误删"
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn opt046_1c4_steering_pass1_and_recheck_block_stopped_wsl_without_9p_touch() {
    let distro = "opt046-1c4-steer-stopped";
    let _stopped = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
    let wsl_cfg = EnvConfig {
        distribution: distro.into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/agy".into(),
    };
    let unc_root = PathBuf::from(format!(r"\\wsl.localhost\{distro}\home\elves-test\.gemini"));

    let mut conv = Conversation {
        id: "agy-steer-stopped".into(),
        native_id: "22222222-2222-4222-8222-222222222222".into(),
        config: wsl_cfg.clone(),
        turns: crate::turn_list::TurnList::from(vec![json!({
            "id": "turn-1",
            "status": "interrupted",
            "items": [{
                "id": "turn-1-steer-q1",
                "type": "userMessage",
                "pendingSteering": true,
                "sentAtMs": now_ms(),
                "content": [{ "type": "text", "text": "待核对引导" }]
            }]
        })]),
        ..Conversation::default()
    };

    let before = crate::wsl_gateway::metrics_snapshot();
    let pass1 = reconcile_pending_steerings_on_startup_pass1(&mut conv, Some(&unc_root));
    assert!(pass1.needs_recheck);
    assert!(
        !pass1.pass1_completed,
        "Stopped WSL UNC 路径下启动 pass1 必须直接返回未完成且不触碰 9P"
    );
    let after_pass1 = crate::wsl_gateway::metrics_snapshot();
    assert!(
        after_pass1.blocked_stopped_count > before.blocked_stopped_count,
        "启动 pass1 必须命中 guard_wsl_unc_path_sync RequireRunning 计数"
    );

    let dir = tempfile::tempdir().unwrap();
    let service = Antigravity::open_for_test(dir.path()).unwrap();
    {
        let mut saved = service.saved.lock().await;
        saved.conversations.insert(conv.id.clone(), conv.clone());
        saved.publish_now();
    }
    let status = service
        .reconcile_pending_steerings_once(&conv.id, None, true, true, false, 2)
        .await;
    let after_once = crate::wsl_gateway::metrics_snapshot();
    assert!(
        matches!(status, ReconcileOnceStatus::RetryLater),
        "Stopped WSL 后台复核必须延迟等待而非误判结算"
    );
    assert!(
        after_once.blocked_stopped_count > after_pass1.blocked_stopped_count,
        "后台复核必须命中 wsl_gateway RequireRunning 计数"
    );
    let still_pending = service.conversation(&conv.id).await.unwrap();
    assert!(
        still_pending
            .pending_steering_records
            .contains_key("turn-1-steer-q1"),
        "Stopped WSL 跳过期间必须保留待核对记录"
    );
    service.release().await;
}
