//! Antigravity Elicitation 问答表单、队列编排与命令入口特征测试。

use super::super::*;
use super::helpers::*;

fn form_elicitation_frame(id: &str, message: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "elicitation/create",
        "params": {
            "sessionId": "audit",
            "mode": "form",
            "message": message,
            "requestedSchema": { "type": "object", "properties": properties, "required": required }
        }
    })
}

async fn emit_and_first_request(ag: &Antigravity, rt: &Arc<ActiveRuntime>, frame: Value) -> Value {
    emit_elicitation(rt, vec![frame]).await;
    wait_elicitations(ag, 1).await;
    ag.requests.lock().await[AUDIT_THREAD_ID]
        .values()
        .next()
        .unwrap()
        .view()
        .clone()
}

async fn wait_elicitation_replies(rt: &ActiveRuntime, expected: usize) -> Value {
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let state = elicitation_state(rt).await;
            if state["replies"].as_array().unwrap().len() == expected {
                break state;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

async fn assert_only_request_rpc_id(ag: &Antigravity, expected: &str) {
    let reqs = ag.requests.lock().await;
    let map = &reqs[AUDIT_THREAD_ID];
    assert_eq!(map.len(), 1);
    assert_eq!(map.values().next().unwrap().rpc_id, expected);
}

fn collect_ask_items(conv: &Conversation) -> Vec<&Value> {
    conv.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["tool"] == "ask_question" || item.get("questionAnswers").is_some())
        .collect()
}

async fn seed_queued_entries(ag: &Antigravity, tid: &str, entries: &[(&str, &str, u64)]) {
    let mut saved = ag.saved.lock().await;
    let conv = saved.conversations.get_mut(tid).unwrap();
    for (msg_id, prompt, created_at) in entries {
        conv.remote_queue.enqueue(
            json!({"threadId": tid, "prompt": prompt, "clientUserMessageId": msg_id}),
            *created_at,
        );
    }
    ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
}

async fn assert_idempotent_queue_toggle(
    ag: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    tid: &str,
    action: &str,
    msg_id: &str,
) {
    ag.published_events.lock().unwrap().clear();
    let first = ag
        .command(action, &json!({"threadId": tid, "messageId": msg_id}), auth)
        .await
        .unwrap();
    assert_eq!(first["messageId"], msg_id);
    assert!(has_published_event(ag, "thread/queue/changed"));
    ag.published_events.lock().unwrap().clear();
    let second = ag
        .command(action, &json!({"threadId": tid, "messageId": msg_id}), auth)
        .await
        .unwrap();
    assert_eq!(second["messageId"], msg_id);
    assert!(
        ag.published_events.lock().unwrap().is_empty(),
        "重复 {action} 必须幂等跳过广播"
    );
}

#[tokio::test]
async fn agy_elicitation_roundtrip_uses_original_rpc_and_typed_answers() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    rt.client.initialize().await.unwrap();
    let request =
        emit_and_first_request(&ag, &rt, elicitation_frame(json!("native-question"))).await;
    assert_eq!(request["method"], "item/tool/requestUserInput");
    assert_eq!(request["params"]["nativeForm"], true);
    emit_elicitation(&rt, vec![elicitation_frame(json!("native-question"))]).await;
    let payload = json!({"threadId":"antigravity-audit","requestId":request["id"],
        "response":{"action":"accept","content":{"branch":"开发分支","checks":"1, 2"}}});
    assert!(ag.command("answer", &payload, &auth).await.is_err());
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    let payload = json!({"threadId":"antigravity-audit","requestId":request["id"],
        "response":{"action":"accept","content":{"branch":"b","checks":["1","2"],"other":"保留配置"}}});
    ag.command("answer", &payload, &auth).await.unwrap();
    assert!(ag.command("answer", &payload, &auth).await.is_err());
    let state = elicitation_state(&rt).await;
    rt.client.close().await;
    assert_eq!(state["capabilities"]["elicitation"], json!({"form":{}}));
    assert_eq!(state["replies"].as_array().unwrap().len(), 1);
    assert_eq!(state["replies"][0]["id"], "native-question");
    assert_eq!(state["replies"][0]["result"], payload["response"]);
    assert_eq!(state["prompts"], 0);
}

#[tokio::test]
async fn agy_elicitation_accept_emits_question_answers_and_dedups_on_tool_completion() {
    let (dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    rt.client.initialize().await.unwrap();
    let q1 = json!({
        "type": "string",
        "title": "优先解决哪项体验问题？",
        "oneOf": [
            {"const": "1", "title": "统一弹窗样式"},
            {"const": "2", "title": "补齐回答气泡"}
        ]
    });
    let q2 = json!({
        "type": "array",
        "title": "需要覆盖哪些场景？",
        "items": {
            "anyOf": [
                {"const": "1", "title": "实时问答"},
                {"const": "2", "title": "历史记录"}
            ]
        }
    });
    let paired_frame = form_elicitation_frame(
        "native-bubble-1",
        "The agent has 2 questions.",
        json!({ "q1": q1, "q1_other": { "type": "string", "title": "Other" }, "q2": q2 }),
        &["q1", "q2"],
    );
    let request = emit_and_first_request(&ag, &rt, paired_frame).await;
    let payload = json!({
        "threadId": "antigravity-audit",
        "requestId": request["id"],
        "response": {
            "action": "accept",
            "content": { "q1": "2", "q1_other": "同时兼容手机端", "q2": ["1", "2"] }
        }
    });
    ag.command("answer", &payload, &auth).await.unwrap();

    let expected_answers = json!([
        { "question": "优先解决哪项体验问题？", "answer": "补齐回答气泡, 同时兼容手机端" },
        { "question": "需要覆盖哪些场景？", "answer": "实时问答, 历史记录" }
    ]);
    let completed_events: Vec<Value> = ag
        .published_events
        .lock()
        .unwrap()
        .iter()
        .filter(|ev| {
            ev["method"] == "item/completed" && ev["params"]["item"]["tool"] == "ask_question"
        })
        .cloned()
        .collect();
    assert_eq!(
        completed_events.len(),
        1,
        "确认提交后应立即推送 ask_question 气泡完成事件"
    );
    assert_eq!(
        completed_events[0]["params"]["item"]["source"],
        "antigravity"
    );
    assert_eq!(
        completed_events[0]["params"]["item"]["questionAnswers"],
        expected_answers
    );
    assert!(
        completed_events[0]["params"]["item"]
            .get("_acpRawInput")
            .is_none(),
        "推送项不得泄露内部 _acp* 字段"
    );

    // 重建服务读盘验证：确认答复气泡已实际落盘到 antigravity-session-turns/{id}.json，重启不丢失。
    let reloaded = Antigravity::open_for_test(dir.path()).unwrap();
    let disk_conv = reloaded.conversation("antigravity-audit").await.unwrap();
    assert!(
        disk_conv.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("agy-question-reply-"))
                && item["questionAnswers"] == expected_answers),
        "确认答复后必须落盘 turns 防止重启丢失气泡"
    );

    // 随后原生 ask_question tool_call 完成到达时，应精准原位替换临时兜底项且无重复气泡。
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "tc-ask-1",
        "name": "ask_question",
        "title": "ask_question",
        "status": "completed",
        "rawInput": {
            "questions": serde_json::to_string(&json!([
                {"question": "优先解决哪项体验问题？", "options": ["统一弹窗样式", "补齐回答气泡"]},
                {"question": "需要覆盖哪些场景？", "options": ["实时问答", "历史记录"], "is_multi_select": true}
            ])).unwrap()
        },
        "rawOutput": "A1: 补齐回答气泡, 同时兼容手机端\nA2: 1, 2"
    })).await;

    let conv_after = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    let ask_items = collect_ask_items(&conv_after);
    assert_eq!(
        ask_items.len(),
        1,
        "原生 ask_question 完成到达后不应残留临时兜底气泡"
    );
    assert_eq!(ask_items[0]["id"], "agy-tool-tc-ask-1");
    assert_eq!(ask_items[0]["questionAnswers"], expected_answers);
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_answer_race_with_native_completion_avoids_duplicate_bubble() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    rt.client.initialize().await.unwrap();
    let frame = form_elicitation_frame(
        "race-1",
        "请选择",
        json!({
            "q1": {
                "type": "string",
                "title": "竞态确认题？",
                "oneOf": [{"const": "1", "title": "保留原生"}]
            }
        }),
        &["q1"],
    );
    let request = emit_and_first_request(&ag, &rt, frame).await;

    // 模拟后台 handle_session_update 在 command("answer") 拿 saved 锁前抢先落位原生已完成 ask_question。
    ag.handle_session_update(
        AUDIT_THREAD_ID,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-race-1",
            "name": "ask_question",
            "status": "completed",
            "rawInput": { "questions": [{"question": "竞态确认题？", "options": ["保留原生"]}] },
            "rawOutput": "A1: 1"
        }),
    )
    .await;

    ag.command(
        "answer",
        &json!({
            "threadId": AUDIT_THREAD_ID,
            "requestId": request["id"],
            "response": { "action": "accept", "content": { "q1": "1" } }
        }),
        &auth,
    )
    .await
    .unwrap();

    let conv = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    let ask_items = collect_ask_items(&conv);
    assert_eq!(
        ask_items.len(),
        1,
        "后台先落位原生气泡后不得再追加 agy-question-reply-* 造成永久双气泡"
    );
    assert_eq!(ask_items[0]["id"], "agy-tool-tc-race-1");
    rt.client.close().await;
}

#[test]
fn agy_sync_local_turns_backfills_managed_history_question_answers() {
    let mut saved_turns = vec![json!({
        "id": "agy-turn-1",
        "status": "completed",
        "items": [
            { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "旧托管会话提问" }] },
            {
                "id": "agy-tool-old-1",
                "type": "dynamicToolCall",
                "source": "antigravity",
                "tool": "ask_question",
                "status": "completed",
                "arguments": { "questions": [{ "question": "升级前旧问题？", "options": ["方案一"] }] }
            }
        ]
    })];
    let parsed_turns = vec![json!({
        "id": "agy-local-turn-0",
        "status": "completed",
        "items": [
            { "id": "lu0", "type": "userMessage", "content": [{ "type": "text", "text": "旧托管会话提问" }] },
            {
                "id": "agy-local-tool-1-0",
                "type": "dynamicToolCall",
                "source": "antigravity",
                "tool": "ask_question",
                "status": "completed",
                "questionAnswers": [{ "question": "升级前旧问题？", "answer": "方案一" }]
            }
        ]
    })];
    sync_turn_question_answers_from_transcript(&mut saved_turns, &parsed_turns);
    assert_eq!(
        saved_turns[0]["items"][1]["questionAnswers"],
        json!([{ "question": "升级前旧问题？", "answer": "方案一" }]),
        "升级后应为受保护历史托管轮次只增不删地回填 questionAnswers"
    );
}

#[tokio::test]
async fn agy_elicitation_decline_and_cancel_do_not_create_question_reply_item() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    rt.client.initialize().await.unwrap();
    for (idx, action) in ["decline", "cancel"].iter().enumerate() {
        let request =
            emit_and_first_request(&ag, &rt, elicitation_frame(json!(format!("skip-{idx}")))).await;
        ag.command(
            "answer",
            &json!({
                "threadId": AUDIT_THREAD_ID,
                "requestId": request["id"],
                "response": { "action": action }
            }),
            &auth,
        )
        .await
        .unwrap();
    }
    let conv = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    assert!(
        collect_ask_items(&conv).is_empty(),
        "拒绝或取消问答时不得伪造用户回答气泡"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_blocks_transport_before_business_registration() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    let saved = ag.saved.lock().await;
    emit_elicitation(&rt, vec![elicitation_frame(json!(7))]).await;
    assert!(ag.has_pending_form("antigravity-audit").await);
    let failure = rt.client.session_prompt("audit", vec![]).await.unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        409
    );
    assert_eq!(elicitation_state(&rt).await["prompts"], 0);
    drop(saved);
    wait_elicitations(&ag, 1).await;
    emit_elicitation(
        &rt,
        vec![json!({"method":"$/cancel_request","params":{"requestId":7}})],
    )
    .await;
    wait_elicitations(&ag, 0).await;
    rt.client.session_prompt("audit", vec![]).await.unwrap();
    let state = elicitation_state(&rt).await;
    rt.client.close().await;
    assert_eq!(
        state["replies"][0],
        json!({"jsonrpc":"2.0","id":7,"result":{"action":"cancel"}})
    );
    assert_eq!(state["prompts"], 1);
}

#[tokio::test]
async fn agy_elicitation_ordered_cancel_and_invalid_schema_release_waiting_gate() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    let mut invalid = elicitation_frame(json!("foreign"));
    invalid["params"]["sessionId"] = json!("foreign-session");
    emit_elicitation(
        &rt,
        vec![
            elicitation_frame(json!("immediate")),
            json!({"method":"$/cancel_request","params":{"requestId":"immediate"}}),
            invalid,
        ],
    )
    .await;
    let state = wait_elicitation_replies(&rt, 2).await;
    assert_eq!(state["replies"][0]["result"]["action"], "cancel");
    assert_eq!(state["replies"][1]["error"]["code"], -32602);
    wait_elicitations(&ag, 0).await;
    rt.client.session_prompt("audit", vec![]).await.unwrap();
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_queue_waits_without_consuming_messages() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("waiting"))]).await;
    wait_elicitations(&ag, 1).await;
    let sent = ag
        .command(
            "send",
            &json!({"threadId":"antigravity-audit",
        "clientUserMessageId":"queued-form","prompt":"下一步"}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(sent["queued"], true);
    let before = ag
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .remote_queue;
    let failure = ag
        .command(
            "steerQueued",
            &json!({"threadId":"antigravity-audit","messageId":"queued-form"}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        409
    );
    let after = ag
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .remote_queue;
    assert_eq!(
        serde_json::to_value(before).unwrap(),
        serde_json::to_value(after).unwrap()
    );
    assert_eq!(elicitation_state(&rt).await["prompts"], 0);
    ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
        .await
        .unwrap();
    wait_elicitations(&ag, 0).await;
    assert_eq!(
        elicitation_state(&rt).await["replies"][0]["result"]["action"],
        "cancel"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_turn_completion_keeps_forms_and_isolates_new_turn() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("first"))]).await;
    wait_elicitations(&ag, 1).await;
    ag.finish_turn(
        "antigravity-audit",
        "turn-1",
        Ok(json!({"stopReason":"end_turn"})),
    )
    .await;
    assert!(ag.has_pending_form(AUDIT_THREAD_ID).await);
    start_audit_turn(&ag, AUDIT_THREAD_ID, "turn-2").await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("second"))]).await;
    wait_elicitations(&ag, 2).await;
    ag.finish_turn(
        AUDIT_THREAD_ID,
        "turn-1",
        Err(anyhow::anyhow!("late failure")),
    )
    .await;
    assert_only_request_rpc_id(&ag, "second").await;
    ag.finish_turn(
        "antigravity-audit",
        "turn-2",
        Ok(json!({"stopReason":"cancelled"})),
    )
    .await;
    wait_elicitations(&ag, 0).await;
    let state = elicitation_state(&rt).await;
    rt.client.close().await;
    assert_eq!(state["replies"].as_array().unwrap().len(), 2);
    assert!(
        state["replies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|reply| reply["result"]["action"] == "cancel")
    );
}

#[tokio::test]
async fn agy_elicitation_disconnect_expires_only_the_owning_runtime() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("old"))]).await;
    wait_elicitations(&ag, 1).await;
    let old = ag.requests.lock().await["antigravity-audit"]
        .keys()
        .next()
        .unwrap()
        .clone();
    let replacement = Arc::new(ActiveRuntime::standalone(
        rt.client.clone(),
        "audit".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    ag.runtimes
        .lock()
        .await
        .insert("antigravity-audit".into(), replacement.clone());
    assert!(
        ag.command(
            "answer",
            &json!({"threadId":"antigravity-audit","requestId":old,
        "response":{"action":"cancel"}}),
            &auth
        )
        .await
        .is_err()
    );
    let next = elicitation_frame(json!("new"));
    ag.handle_incoming_request(
        "antigravity-audit",
        &replacement,
        AcpIncomingRequest {
            id: next["id"].clone(),
            method: "elicitation/create".into(),
            params: next["params"].clone(),
        },
    )
    .await;
    ag.expire_runtime_requests(AUDIT_THREAD_ID, &rt).await;
    assert_only_request_rpc_id(&ag, "new").await;
    ag.expire_runtime_requests("antigravity-audit", &replacement)
        .await;
    rt.client.close().await;
    wait_elicitations(&ag, 0).await;
}

#[tokio::test]
async fn agy_elicitation_closed_connection_does_not_keep_queue_blocked() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("disconnected"))]).await;
    wait_elicitations(&ag, 1).await;
    rt.client.close().await;
    wait_elicitations(&ag, 0).await;
    assert!(!ag.has_pending_form("antigravity-audit").await);
}

#[tokio::test]
async fn agy_elicitation_after_cancelled_turn_is_cancelled_without_reopening_question() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
        .await
        .unwrap();
    ag.finish_turn(
        "antigravity-audit",
        "turn-1",
        Ok(json!({"stopReason":"cancelled"})),
    )
    .await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("late"))]).await;
    let state = wait_elicitation_replies(&rt, 1).await;
    assert_eq!(state["replies"][0]["result"]["action"], "cancel");
    wait_elicitations(&ag, 0).await;
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_write_failure_preserves_request_and_does_not_confirm_answer() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("pending"))]).await;
    wait_elicitations(&ag, 1).await;
    let unavailable = Arc::new(ActiveRuntime::standalone(
        AcpClient::test_closed_writer(),
        "audit".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    ag.runtimes
        .lock()
        .await
        .insert("antigravity-audit".into(), unavailable.clone());
    let id = {
        let mut requests = ag.requests.lock().await;
        let (id, request) = requests
            .get_mut("antigravity-audit")
            .unwrap()
            .iter_mut()
            .next()
            .unwrap();
        request.runtime = unavailable;
        id.clone()
    };
    let failure = ag
        .command(
            "answer",
            &json!({"threadId":"antigravity-audit","requestId":id,
        "response":{"action":"accept","content":{"branch":"b"}}}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        503
    );
    assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    assert_eq!(elicitation_state(&rt).await["replies"], json!([]));
    rt.client.close().await;
}

#[tokio::test]
async fn failed_business_commit_restores_queue_and_pauses_further_dispatch() {
    let (directory, service, auth, runtime) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let before = service
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .remote_queue
        .messages
        .len();
    let blocked = crate::storage::block_writes_for_tests(directory.path());
    let result = service.command("send",
        &json!({"threadId":"antigravity-audit","prompt":"不能保存的队列","clientUserMessageId":"not-committed"}), &auth).await;
    assert!(result.is_err());
    assert!(service.storage_failed.load(Ordering::Acquire));
    assert_eq!(
        service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .remote_queue
            .messages
            .len(),
        before
    );
    drop(blocked);
    assert!(
        service
            .command(
                "send",
                &json!({"threadId":"antigravity-audit","prompt":"不得自动重试"}),
                &auth
            )
            .await
            .is_err()
    );
    let persisted =
        crate::storage::read_only(directory.path(), crate::storage::Domain::Antigravity)
            .unwrap()
            .unwrap();
    assert!(!persisted.to_string().contains("not-committed"));
    let failure = service
        .command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
        .await
        .unwrap_err();
    let api = failure.downcast_ref::<ApiError>().unwrap();
    assert!(api.message.contains("停止请求已发送，但状态保存失败"));
    assert!(api.outcome_unknown);
    let current = service.conversation("antigravity-audit").await.unwrap();
    assert!(current.active(), "没有原生终态时不能伪造已经停止");
    assert!(current.stop_requested(), "存储保护不能阻止向原生发送取消");
    assert!(current.remote_queue.paused);
    let queue_event = service
        .published_events
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|event| event["method"] == "thread/queue/changed")
        .cloned()
        .expect("stop 应广播 thread/queue/changed");
    assert_eq!(
        queue_event["params"]["queuePaused"], true,
        "storage_failed 下 stop 广播的队列快照必须同步反映 queuePaused=true"
    );
    // 空闲态带 goal 在 storage_failed 下执行 stop：必须保持未落盘的 goal 不被污染且不误广播 goal/cleared，同时保留 paused=true。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.active_turn_id = None;
        if let Some(last) = conv.turns.last_mut() {
            last["status"] = json!("completed");
        }
        conv.remote_queue.paused = false;
        conv.goal = json!({"status":"active","objective":"keep-on-storage-fail"});
    }
    service.published_events.lock().unwrap().clear();
    let idle_stop = service
        .command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
        .await
        .unwrap_err();
    assert!(idle_stop.to_string().contains("队列暂停状态保存失败"));
    let after_idle_stop = service.conversation("antigravity-audit").await.unwrap();
    assert!(
        after_idle_stop.remote_queue.paused,
        "空闲态 stop 落盘失败仍须在 published 保留 paused=true"
    );
    assert_eq!(
        after_idle_stop.goal["objective"], "keep-on-storage-fail",
        "storage_failed 下空闲态 stop 不得把未落盘的 goal=null 泄露到 published"
    );
    assert!(
        !service
            .published_events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["method"] == "thread/goal/cleared"),
        "goal 未落盘时不得误广播 thread/goal/cleared"
    );
    assert_eq!(
        crate::storage::read_only(directory.path(), crate::storage::Domain::Antigravity)
            .unwrap()
            .unwrap(),
        persisted
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn audit_queued_preparation_failure_preserves_message() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    enqueue_audit_message(
        &ag,
        AUDIT_THREAD_ID,
        json!({"clientUserMessageId": "queued-1", "prompt": "image",
            "images": [{"dataUrl": "data:image/png;base64,AQ=="}]}),
        1,
    )
    .await;
    let result = ag
        .command(
            "steerQueued",
            &json!({"threadId": AUDIT_THREAD_ID, "messageId": "queued-1"}),
            &auth,
        )
        .await;
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    rt.client.close().await;
    assert!(result.is_err());
    assert_eq!(c.remote_queue.messages.len(), 1, "图片预检失败不能丢失队列");
    assert_eq!(c.active_turn_id.as_deref(), Some("turn-1"));
}

#[tokio::test]
async fn audit_automatic_queue_runtime_failure_preserves_message() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    rt.client.close().await;
    ag.runtimes.lock().await.clear();
    enqueue_audit_message(
        &ag,
        AUDIT_THREAD_ID,
        json!({"clientUserMessageId": "queued-1", "prompt": "queued"}),
        1,
    )
    .await;
    ag.drain_queues().await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(
        c.remote_queue.messages.len(),
        1,
        "运行时启动失败不能吞掉待发消息"
    );
    assert!(c.remote_queue.paused);
}

#[tokio::test]
async fn audit_idle_queue_only_does_not_enqueue() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let result = ag
        .command(
            "send",
            &json!({
                "threadId":"antigravity-audit","prompt":"direct","queueOnly":true
            }),
            &auth,
        )
        .await;
    rt.client.close().await;
    assert_ne!(
        result.unwrap()["queued"],
        true,
        "空闲会话不因旧 queueOnly 入队"
    );
    assert!(
        ag.conversation("antigravity-audit")
            .await
            .unwrap()
            .remote_queue
            .messages
            .is_empty()
    );
}

#[test]
fn audit_invalid_reorder_does_not_change_queue() {
    let mut q = AntigravityQueue::default();
    for id in ["c", "a", "b"] {
        q.enqueue(json!({"clientUserMessageId":id,"prompt":id}), 1);
    }
    let err = q
        .reorder(&["a".into(), "a".into(), "b".into()])
        .unwrap_err();
    assert_eq!(err.status_code(), 409);
    assert_eq!(
        q.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        ["c", "a", "b"]
    );
}

#[test]
fn audit_question_accepts_shared_frontend_response_shape() {
    let mapped = projection::map_permission_request(
        "thread",
        "request",
        &json!({
            "toolCall":{"toolCallId":"interaction_1","title":"选择"},
            "options":[{"optionId":"one","kind":"allow_once","name":"第一项"}]
        }),
    );
    let response = projection::build_permission_response(
        &mapped,
        "answer",
        &json!({
            "response":{"answers":{"interaction_1":{"answers":["one"]}}}
        }),
    );
    assert_eq!(response["outcome"]["optionId"], "one");
    assert_eq!(
        mapped.elves_request["params"]["questions"][0]["optionsOnly"],
        true
    );
}

#[test]
fn compact_queue_item_view_uses_compact_action() {
    let mut queue = AntigravityQueue::default();
    let compact_item = queue.enqueue_compact(json!({ "command": "compact" }), 30);
    let view = compact_item.view(false);
    assert_eq!(view["action"], "compact");
    assert_eq!(view["text"], "压缩上下文");
    let edit_error = crate::queue_edit::begin_edit(
        &mut queue,
        "thread",
        &compact_item.id,
        "compact-edit",
        &json!({"originalText":"压缩上下文","createdAt":30}),
    )
    .unwrap_err();
    assert_eq!(edit_error.status_code(), 400);
    assert_eq!(queue.messages[0].state, "queued");
}

#[tokio::test]
async fn command_queue_actions_characterization_via_entry() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let tid = AUDIT_THREAD_ID;
    seed_queued_entries(&ag, tid, &[("q-1", "第一条", 100), ("q-2", "第二条", 200)]).await;

    // pauseQueued / resumeQueued：首次写盘并广播；重复调用幂等跳过广播。
    assert_idempotent_queue_toggle(&ag, &auth, tid, "pauseQueued", "q-1").await;
    assert_idempotent_queue_toggle(&ag, &auth, tid, "resumeQueued", "q-1").await;

    // reorderQueued：缺 messageIds 返回 400；expectedMessageIds 冲突返回 409；匹配时成功重排。
    let missing_err = ag
        .command("reorderQueued", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        missing_err
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        400
    );
    let conflict_err = ag
        .command(
            "reorderQueued",
            &json!({"threadId": tid, "expectedMessageIds": ["q-2", "q-1"], "messageIds": ["q-2", "q-1"]}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        conflict_err
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    let reordered = ag
        .command(
            "reorderQueued",
            &json!({"threadId": tid, "expectedMessageIds": ["q-1", "q-2"], "messageIds": ["q-2", "q-1"]}),
            &auth,
        )
        .await
        .unwrap();
    let ids: Vec<&str> = reordered["queuedMessages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["q-2", "q-1"]);

    // removeQueued：成功删除、重复删除报错，以及 confirmed=true 清理 unknown 项。
    let removed = ag
        .command(
            "removeQueued",
            &json!({"threadId": tid, "messageId": "q-2"}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(removed["messageId"], "q-2");
    assert!(
        ag.command(
            "removeQueued",
            &json!({"threadId": tid, "messageId": "q-2"}),
            &auth
        )
        .await
        .is_err()
    );
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.remote_queue.mark_sending("q-1").unwrap();
        conv.remote_queue.delivery_failed("q-1", true, "网络中断");
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let sys_resume_err = ag
        .command(
            "resumeQueued",
            &json!({"threadId": tid, "messageId": "q-1"}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        sys_resume_err
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    let removed_unknown = ag
        .command(
            "removeQueued",
            &json!({"threadId": tid, "messageId": "q-1", "confirmed": true}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(removed_unknown["messageId"], "q-1");
    assert!(
        removed_unknown["queuedMessages"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    rt.client.close().await;
}

#[tokio::test]
async fn command_queue_edit_actions_characterization_via_entry() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let tid = AUDIT_THREAD_ID;
    seed_queued_entries(
        &ag,
        tid,
        &[("qe-1", "原始草稿", 100), ("qe-2", "待取消草稿", 200)],
    )
    .await;

    // beginQueuedEdit：合并 editId/editState 并附带 messageId，同 editId+messageId 幂等。
    let begin_1 = json!({
        "threadId": tid,
        "messageId": "qe-1",
        "editId": "edit-1",
        "originalText": "原始草稿",
        "clientUserMessageId": "qe-1",
        "createdAt": 100
    });
    let begun = ag
        .command("beginQueuedEdit", &begin_1, &auth)
        .await
        .unwrap();
    assert_eq!(begun["ok"], true);
    assert_eq!(begun["editId"], "edit-1");
    assert_eq!(begun["messageId"], "qe-1");
    assert_eq!(begun["editState"], "editing");
    let begun_again = ag
        .command("beginQueuedEdit", &begin_1, &auth)
        .await
        .unwrap();
    assert_eq!(begun_again["editId"], "edit-1");
    assert_eq!(begun_again["messageId"], "qe-1");

    // dismissQueuedEdit：confirmed != true 必须返回 409；confirmed == true 返回 editState="missing"。
    let dismiss_guard = ag
        .command(
            "dismissQueuedEdit",
            &json!({"threadId": tid, "editId": "edit-1"}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        dismiss_guard
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );

    let begun_2 = ag
        .command(
            "beginQueuedEdit",
            &json!({
                "threadId": tid,
                "messageId": "qe-2",
                "editId": "edit-2",
                "originalText": "待取消草稿",
                "clientUserMessageId": "qe-2",
                "createdAt": 200
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(begun_2["editState"], "editing");

    // editQueued：正常提交合并 editState="committed" 与 message 并广播队列变更。
    ag.published_events.lock().unwrap().clear();
    let committed = ag
        .command(
            "editQueued",
            &json!({"threadId": tid, "editId": "edit-1", "prompt": "修改后正文"}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(committed["ok"], true);
    assert_eq!(committed["editId"], "edit-1");
    assert_eq!(committed["editState"], "committed");
    assert_eq!(committed["message"]["text"], "修改后正文");
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "thread/queue/changed")
    );
    let snapshot = ag
        .conversation(tid)
        .await
        .unwrap()
        .remote_queue
        .snapshot(tid, "epoch");
    assert_eq!(snapshot["queuedEdits"][0]["editId"], "edit-2");
    assert_eq!(snapshot["queuedMessages"][0]["id"], "qe-1");

    // cancelQueuedEdit + dismissQueuedEdit(confirmed=true)
    let canceled = ag
        .command(
            "cancelQueuedEdit",
            &json!({"threadId": tid, "editId": "edit-2"}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(canceled["ok"], true);
    assert_eq!(canceled["editState"], "canceled");
    let queue = ag.conversation(tid).await.unwrap().remote_queue;
    assert_eq!(queue.messages[0].payload["prompt"], "修改后正文");
    assert_eq!(queue.messages[1].payload["prompt"], "待取消草稿");
    assert!(
        queue
            .messages
            .iter()
            .all(|message| message.state == "queued")
    );

    // cancelQueuedEdit 后：缺 confirmed=true 仍报 409；带 confirmed=true 清除返回 editState="missing"。
    let dismiss_unconfirmed = ag
        .command(
            "dismissQueuedEdit",
            &json!({"threadId": tid, "editId": "edit-2"}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        dismiss_unconfirmed
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    let dismissed = ag
        .command(
            "dismissQueuedEdit",
            &json!({"threadId": tid, "editId": "edit-2", "confirmed": true}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(dismissed["ok"], true);
    assert_eq!(dismissed["editId"], "edit-2");
    assert_eq!(dismissed["editState"], "missing");

    // 仍在 editing 状态的会话，即便 confirmed=true 也必须由 dismiss_edit 拦截返回 409。
    let _ = ag
        .command(
            "beginQueuedEdit",
            &json!({
                "threadId": tid,
                "messageId": "qe-2",
                "editId": "edit-3",
                "originalText": "待取消草稿",
                "clientUserMessageId": "qe-2",
                "createdAt": 200
            }),
            &auth,
        )
        .await
        .unwrap();
    let dismiss_active = ag
        .command(
            "dismissQueuedEdit",
            &json!({"threadId": tid, "editId": "edit-3", "confirmed": true}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        dismiss_active
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );

    rt.client.close().await;
}

#[tokio::test]
async fn command_metadata_guards_warm_and_unknown_characterization() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, false).await;
    let tid = "antigravity-audit";

    // pinThread 与 rename：走前置短路，落盘并广播。
    ag.published_events.lock().unwrap().clear();
    let pinned = ag
        .command(
            "pinThread",
            &json!({"threadId": tid, "pinned": true}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(pinned["ok"], true);
    assert!(ag.conversation(tid).await.unwrap().pinned);
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "remote/sidebarChanged")
    );

    ag.published_events.lock().unwrap().clear();
    let renamed = ag
        .command(
            "rename",
            &json!({"threadId": tid, "title": "新标题"}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(renamed["ok"], true);
    assert_eq!(ag.conversation(tid).await.unwrap().title, "新标题");
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "thread/name/updated")
    );

    // warmSession 与未知动作（audit_fixture 已持有存活 runtime，遵循统一契约返回 already-warm；活跃态返回 not-idle）。
    let warm = ag
        .command("warmSession", &json!({"threadId": tid}), &auth)
        .await
        .unwrap();
    assert_eq!(
        warm,
        json!({
            "ok": true,
            "threadId": tid,
            "instanceId": "antigravity:local",
            "warm": false,
            "reason": "already-warm"
        })
    );
    ag.saved
        .lock()
        .await
        .conversations
        .get_mut(tid)
        .unwrap()
        .active_turn_id = Some("turn-running".into());
    let warm_busy = ag
        .command("warmSession", &json!({"threadId": tid}), &auth)
        .await
        .unwrap();
    assert_eq!(warm_busy["warm"], false);
    assert_eq!(warm_busy["reason"], "not-idle");
    ag.saved
        .lock()
        .await
        .conversations
        .get_mut(tid)
        .unwrap()
        .active_turn_id = None;
    let unknown_err = ag
        .command("nonExistentAction", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    let api = unknown_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(api.status_code(), 409);
    assert_eq!(api.message, "此操作暂不支持 Antigravity 会话");

    // storage_failed=true 时非 stop 在入口即被 503 拦截；stop 豁免入口门禁进入 cmd_stop 保留内存暂停意图。
    ag.storage_failed.store(true, Ordering::Release);
    let blocked = ag
        .command("warmSession", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    let blocked_api = blocked.downcast_ref::<ApiError>().unwrap();
    assert_eq!(blocked_api.status_code(), 503);
    assert!(blocked_api.message.contains("已暂停新操作"));
    let stop_err = ag
        .command("stop", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    let stop_api = stop_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(stop_api.status_code(), 503);
    assert!(
        stop_api.message.contains("队列暂停状态保存失败"),
        "stop 必须绕过入口门禁进入 cmd_stop 并执行内存暂停，实际: {}",
        stop_api.message
    );
    assert!(
        ag.conversation(tid).await.unwrap().remote_queue.paused,
        "即使存储故障，cmd_stop 仍须在进程内暂停队列"
    );

    rt.client.close().await;
}

#[tokio::test]
async fn command_delete_thread_guards_and_idle_compact_characterization() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, false).await;
    let tid = "antigravity-audit";

    // deleteThread：缺少 permanent=true 返回 409。
    let non_perm = ag
        .command("deleteThread", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        non_perm.downcast_ref::<ApiError>().unwrap().status_code(),
        409
    );

    // compact：空闲会话直接进入 start_compaction，返回 backend/compaction 字段并广播 turn/started + item/started。
    ag.published_events.lock().unwrap().clear();
    let compacted = ag
        .command("compact", &json!({"threadId": tid}), &auth)
        .await
        .unwrap();
    assert_eq!(compacted["ok"], true);
    assert_eq!(compacted["backend"], "antigravity");
    assert!(compacted.get("compaction").is_some());
    {
        let events = ag.published_events.lock().unwrap();
        assert!(events.iter().any(|e| e["method"] == "turn/started"));
        assert!(events.iter().any(|e| e["method"] == "item/started"));
    }

    rt.client.close().await;
}

#[tokio::test]
async fn warm_target_in_skips_missing_project_and_reuses_live_pool_host() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, false).await;
    let config = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: if cfg!(windows) {
            r"C:\tools\agy.exe".into()
        } else {
            "/usr/local/bin/agy".into()
        },
    };
    let inst_id = config.instance_id();

    // 1) 无项目目录或本机目录不存在：静默返回 missing-project，不启动进程。
    let missing = ag
        .warm_target_in(config.clone(), "", &json!({}), &auth)
        .await
        .unwrap();
    assert_eq!(
        missing,
        json!({
            "ok": true,
            "instanceId": inst_id,
            "warm": false,
            "reason": "missing-project"
        })
    );
    let nonexistent = _dir
        .path()
        .join("missing-warm-dir")
        .to_string_lossy()
        .into_owned();
    let missing_dir = ag
        .warm_target_in(config.clone(), &nonexistent, &json!({}), &auth)
        .await
        .unwrap();
    assert_eq!(missing_dir["warm"], false);
    assert_eq!(missing_dir["reason"], "missing-project");

    // 2) 同项目目录 + 权限组在 AcpPool 已有健康宿主时：新建目标预热直接命中返回 already-warm。
    let project_dir = _dir.path().join("warm-proj");
    std::fs::create_dir_all(&project_dir).unwrap();
    let project_cwd = project_dir.to_string_lossy().into_owned();
    let host_key = crate::antigravity::acp_pool::HostKey::new(
        &config,
        &project_cwd,
        true,
        None,
        crate::instance_settings::antigravity_auto_compact_override(&ag.directory, &inst_id)
            .unwrap(),
    );
    let make_dummy_bundle =
        |k: crate::antigravity::acp_pool::HostKey| crate::antigravity::acp_pool::ReadyHostBundle {
            key: k,
            client: crate::antigravity::acp::AcpClient::test_closed_writer(),
            init: json!(null),
            auth: json!(null),
            gemini_root: None,
            account: None,
        };
    let pre = ag
        .acp_pool
        .warm_host_if_absent(host_key.clone(), "", None, || async {
            Ok(make_dummy_bundle(host_key.clone()))
        })
        .await
        .unwrap();
    assert_eq!(pre, crate::antigravity::acp_pool::WarmHostResult::Warmed);

    let reused = ag
        .warm_target_in(
            config.clone(),
            &project_cwd,
            &json!({ "permissionMode": "bypassPermissions" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(
        reused,
        json!({
            "ok": true,
            "instanceId": inst_id,
            "warm": false,
            "reason": "already-warm"
        })
    );

    // 3) 行内编辑预热（intent="edit"）：已有空闲主会话尚无干净宿主时 has_clean_host_for_edit 为 false；
    //    当池中备好干净 warm_only 宿主后，has_clean_host_for_edit 与 warm_session_for_thread(intent="edit") 均直接命中。
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.cwd = project_cwd.clone();
        conv.linux_cwd = project_cwd.clone();
    }
    let edit_conv = ag.conversation(tid).await.unwrap();
    assert!(
        !ag.has_clean_host_for_edit(&edit_conv, false).await,
        "无干净同组宿主时 has_clean_host_for_edit 应返回 false"
    );
    let clean_edit_key = ag
        .resolve_host_launch_spec(&edit_conv, false)
        .await
        .unwrap()
        .key;
    ag.acp_pool
        .warm_host_if_absent(clean_edit_key.clone(), "", None, || async {
            Ok(make_dummy_bundle(clean_edit_key.clone()))
        })
        .await
        .unwrap();
    assert!(
        ag.has_clean_host_for_edit(&edit_conv, false).await,
        "池中存在未加载过本 native_id 的干净宿主时 has_clean_host_for_edit 应返回 true"
    );
    // 边界：多轮会话存在未确认队列消息时，编辑预热必须与 ensure_idle_for_edit 对齐返回 not-idle。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.turns.push(json!({"id": "turn-1", "items": []}));
        conv.turns.push(json!({"id": "turn-2", "items": []}));
        conv.remote_queue
            .messages
            .push(crate::antigravity::queue::QueuedMessage {
                id: "q-unconfirmed".into(),
                payload: json!({"prompt": "待确认"}),
                compact: false,
                created_at: 1,
                state: "unknown".into(),
                reason: String::new(),
                manual_paused: false,
                direct: false,
            });
    }
    let edit_warm_unconfirmed = ag
        .warm_session_for_thread(tid, &json!({ "intent": "edit" }), &auth)
        .await
        .unwrap();
    assert_eq!(edit_warm_unconfirmed["reason"], json!("not-idle"));
    ag.saved
        .lock()
        .await
        .conversations
        .get_mut(tid)
        .unwrap()
        .remote_queue
        .messages
        .clear();

    let edit_warm_res = ag
        .warm_session_for_thread(tid, &json!({ "intent": "edit" }), &auth)
        .await
        .unwrap();
    assert_eq!(edit_warm_res["reason"], json!("already-warm"));

    // 4) storage_failed 时与其他入口一致返回 503。
    ag.storage_failed.store(true, Ordering::Release);
    let blocked = ag
        .warm_target_in(config, &project_cwd, &json!({}), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        blocked.downcast_ref::<ApiError>().unwrap().status_code(),
        503
    );

    ag.acp_pool.shutdown_all(Duration::from_secs(2)).await;
    rt.client.close().await;
}
