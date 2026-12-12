//! Antigravity 被动唤醒主流程及 Round 1–6 回归测试。

use super::super::*;
use super::helpers::*;

#[tokio::test]
async fn passive_wakeup_enters_active_guards_send_and_steer_and_settles_on_yielded_transcript() {
    let (dir, ag, auth, _rt) = audit_fixture("", false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-passive");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

    // 初始化一个已完成的托管末轮（模拟 400 错误后 session/prompt 提前返回，active_turn_id = None）。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-completed",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] },
                { "id": "agy-msg-1", "type": "agentMessage", "status": "completed", "text": "⚠ FAILED_PRECONDITION" }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.clear_active();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.published_events.lock().unwrap().clear();

    // 1) 空闲态下单独收到 usage_update 或已终态 tool_call_update 不得误进入被动活跃态。
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 1000, "size": 1000000 }),
    )
    .await;
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "late-done",
            "status": "completed",
            "title": "read_file"
        }),
    )
    .await;
    assert!(!ag.conversation(tid).await.unwrap().active());

    // 2) 收到真实执行流（agent_message_chunk）立即进入被动活跃态并广播 thread/status/changed(active)。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "后台任务完成，自动继续执行。" }
        }),
    )
    .await;
    let active_conv = ag.conversation(tid).await.unwrap();
    assert!(active_conv.active());
    assert_eq!(
        active_conv.passive_wakeup.turn_id(),
        Some("agy-turn-completed")
    );
    assert!(active_conv.passive_wakeup.started_at_ms.is_some());
    assert!(active_conv.editable_last_message().is_none());
    let view = active_conv.view(false, "ep", None, Some(false));
    assert_eq!(view["status"]["type"], "active");
    assert_eq!(view["priority"]["active"], true);
    assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
        ev["method"] == "thread/status/changed"
            && ev["params"]["threadId"] == tid
            && ev["params"]["status"]["type"] == "active"
    }));

    // 3) 被动活跃态下发送新消息必须走入队，且 steerQueued 返回 409 并保留队列。
    let queued_resp = ag
        .command(
            "send",
            &json!({ "threadId": tid, "prompt": "稍后检查" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(queued_resp["queued"], true);
    let msg_id = queued_resp["queuedMessage"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let steer_err = ag
        .command(
            "steerQueued",
            &json!({ "threadId": tid, "messageId": msg_id }),
            &auth,
        )
        .await
        .unwrap_err();
    assert!(steer_err.to_string().contains("原生异步续跑中"));
    let after_steer_409 = ag.conversation(tid).await.unwrap();
    assert_eq!(after_steer_409.remote_queue.messages.len(), 1);
    assert!(
        !after_steer_409.remote_queue.paused,
        "被动活跃态拒绝 steerQueued(409) 不得误暂停整条队列"
    );
    assert_eq!(
        after_steer_409.remote_queue.messages[0].state, "queued",
        "被动活跃态拒绝 steerQueued(409) 后消息必须保持 queued"
    );

    // 4) 若转录尾行处于 ERROR_MESSAGE（如 4s EOF 重试），usage_update 后必须保持活跃、不闪退空闲。
    std::fs::write(
        &transcript_path,
        concat!(
            r#"{"step_index":10,"type":"PLANNER_RESPONSE","status":"ERROR"}"#,
            "\n",
            r#"{"step_index":11,"type":"ERROR_MESSAGE","status":"DONE","error":"EOF"}"#,
            "\n"
        ),
    )
    .unwrap();
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 2000, "size": 1000000 }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(160)).await;
    assert!(
        ag.conversation(tid).await.unwrap().active(),
        "ERROR_MESSAGE 重试期不得误判已结束"
    );

    // 5) 转录尾行落盘 PLANNER_RESPONSE(DONE, tool_calls=[]) 后收到 usage_update，快速收敛回 idle 并收尾 inProgress 文本。
    ag.published_events.lock().unwrap().clear();
    std::fs::write(
        &transcript_path,
        r#"{"step_index":12,"type":"PLANNER_RESPONSE","status":"DONE","content":"后台任务完成，自动继续执行。"}"#,
    )
    .unwrap();
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 3000, "size": 1000000 }),
    )
    .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("被动唤醒应在转录确认 DONE 后收敛回 idle");

    let settled = ag.conversation(tid).await.unwrap();
    assert_eq!(settled.passive_wakeup.turn_id, None);
    assert_eq!(settled.turns[0]["status"], "completed");
    let last_msg = settled.turns[0]["items"]
        .as_array()
        .unwrap()
        .last()
        .unwrap();
    assert_eq!(last_msg["type"], "agentMessage");
    assert_eq!(last_msg["status"], "completed");
    assert!(last_msg["sentAtMs"].as_u64().is_some());
    assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
        ev["method"] == "thread/status/changed"
            && ev["params"]["threadId"] == tid
            && ev["params"]["status"]["type"] == "idle"
    }));
}

#[tokio::test]
async fn passive_wakeup_stop_sends_session_cancel_and_disconnect_finalizes_non_subagent_tools() {
    let dir = tempfile::tempdir().unwrap();
    let cancel_marker = dir.path().join("cancel-called.txt");
    let marker_js = serde_json::to_string(&cancel_marker.to_string_lossy().into_owned()).unwrap();
    let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args([
            "-e",
            &format!(
                "const fs=require('fs');require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);if(q.method==='session/cancel'){{fs.writeFileSync({marker_js},q.params?.sessionId||'ok');return;}}if(q.id===undefined)return;if(q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}}});"
            ),
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
    client
        .request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10)))
        .await
        .unwrap();
    let tid = "antigravity-passive-stop";
    let rt = Arc::new(ActiveRuntime::standalone(
        client,
        "passive-stop-native".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    let c: Conversation = serde_json::from_value(json!({
        "id": tid, "nativeId": "passive-stop-native", "projectId": null,
        "cwd": dir.path(), "linuxCwd": "",
        "config": { "executable": dir.path().join("missing-agy.exe") },
        "title": "被动唤醒停止测试", "model": "test-model", "effort": "high",
        "permissionMode": "default", "createdAt": 1, "updatedAt": 1,
        "pinned": false, "unread": false, "deleted": false, "historyLoaded": true,
        "activeTurnId": null,
        "turns": [{
            "id": "agy-turn-1", "status": "completed", "turnStartedAtMs": 1000, "completedAt": 2000,
            "items": [{
                "id": "agy-tool-sub-1", "type": "collabAgentToolCall", "source": "antigravity",
                "status": "inProgress", "_agySpawnAccepted": true
            }]
        }]
    }))
    .unwrap();
    ag.saved.lock().await.conversations.insert(c.id.clone(), c);
    {
        let mut saved = ag.saved.lock().await;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.runtimes.lock().await.insert(tid.into(), rt.clone());
    ag.spawn_runtime_pumps(tid.into(), rt.clone(), channels);

    // 收到进行中的非子代理工具调用，进入被动活跃态。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-1",
            "kind": "execute",
            "title": "cargo test",
            "status": "in_progress"
        }),
    )
    .await;
    assert!(ag.conversation(tid).await.unwrap().active());

    // 点击停止必须向存活 ACP 连接下发真实 session/cancel，并在短静默后收敛回 idle。
    let stop_res = ag
        .command("stop", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(stop_res["stopRequested"], true);
    tokio::time::timeout(Duration::from_secs(2), async {
        while !cancel_marker.exists() || ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("被动活跃态点击停止应发送 session/cancel 并收敛回 idle");
    assert_eq!(
        std::fs::read_to_string(&cancel_marker).unwrap(),
        "passive-stop-native"
    );

    // 核实残留命令工具被标为 interrupted，独立生命周期的 collabAgentToolCall 不被误改。
    let settled = ag.conversation(tid).await.unwrap();
    let items = settled.turns[0]["items"].as_array().unwrap();
    let sub = items
        .iter()
        .find(|it| it["id"] == "agy-tool-sub-1")
        .unwrap();
    let cmd = items
        .iter()
        .find(|it| it["id"] == "agy-tool-cmd-1")
        .unwrap();
    assert_eq!(sub["status"], "inProgress");
    assert_eq!(cmd["status"], "interrupted");

    // 无本地转录可读时，看门狗也必须能自动收敛回 idle，绝不永久卡死（先清除停止后冷却模拟冷却期结束后的二次唤醒）。
    ag.saved
        .lock()
        .await
        .conversations
        .get_mut(tid)
        .unwrap()
        .passive_wakeup
        .recent_stopped_at_ms = None;
    *ag.test_passive_watchdog_override.lock().unwrap() = Some(Duration::from_millis(120));
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": "二次唤醒思考" }
        }),
    )
    .await;
    assert!(ag.conversation(tid).await.unwrap().active());
    tokio::time::timeout(Duration::from_secs(3), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("无转录时看门狗必须自动收敛回 idle");
}

#[tokio::test]
async fn passive_wakeup_round1_regressions_failed_turn_permission_stale_done_afterstop_and_recovery()
 {
    let dir = tempfile::tempdir().unwrap();
    let cancel_log = dir.path().join("rpc-log.jsonl");
    let log_js = serde_json::to_string(&cancel_log.to_string_lossy().into_owned()).unwrap();
    let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("gemini-r1");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("passive-r1-native")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    // 先在磁盘预埋旧轮遗留的 PLANNER_RESPONSE(DONE, step_index=5)
    std::fs::write(
        &transcript_path,
        r#"{"step_index":5,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完成"}"#,
    )
    .unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args([
            "-e",
            &format!(
                "const fs=require('fs');require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);fs.appendFileSync({log_js},line+'\\n');if(q.id!==undefined&&q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}}});"
            ),
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
    client
        .request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10)))
        .await
        .unwrap();

    let tid = "antigravity-passive-r1";
    let rt = Arc::new(ActiveRuntime::standalone(
        client,
        "passive-r1-native".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    let baseline_snap = local_store::read_local_transcript_tail_snapshot(
        &dir.path().join("gemini-r1"),
        "passive-r1-native",
    );
    assert_eq!(baseline_snap.step_index, Some(5));

    // 构造一个因 400 失败的末轮（status = "failed"，且 last_known_tail = step 5）
    let mut c: Conversation = serde_json::from_value(json!({
        "id": tid, "nativeId": "passive-r1-native", "projectId": null,
        "cwd": dir.path(), "linuxCwd": "",
        "config": { "executable": dir.path().join("missing-agy.exe") },
        "title": "Round1回归测试", "model": "test-model", "effort": "high",
        "permissionMode": "default", "createdAt": 1, "updatedAt": 1,
        "pinned": false, "unread": false, "deleted": false, "historyLoaded": true,
        "activeTurnId": null,
        "turns": [{
            "id": "agy-turn-failed", "status": "failed",
            "error": { "source": "antigravity", "message": "HTTP 400" },
            "turnStartedAtMs": 1000, "completedAt": 2000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] },
                { "id": "agy-tool-sub-keep", "type": "collabAgentToolCall", "source": "antigravity", "status": "inProgress" }
            ]
        }]
    }))
    .unwrap();
    c.passive_wakeup.last_known_tail = Some(baseline_snap.cursor());
    ag.saved.lock().await.conversations.insert(c.id.clone(), c);
    {
        let mut saved = ag.saved.lock().await;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.runtimes.lock().await.insert(tid.into(), rt.clone());
    ag.spawn_runtime_pumps(tid.into(), rt.clone(), channels);
    ag.published_events.lock().unwrap().clear();

    // 1) 推送思考后紧跟工具调用：验证进入被动活跃态携带 passiveActiveTurnId，且前序 reasoning 同步发 item/updated(completed)（Frontend P2-5）
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "先核对结果" } }),
    )
    .await;
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-r1",
            "kind": "execute",
            "title": "cargo test",
            "status": "in_progress"
        }),
    )
    .await;
    {
        let events = ag.published_events.lock().unwrap();
        assert!(events.iter().any(|ev| {
            ev["method"] == "thread/status/changed"
                && ev["params"]["status"]["type"] == "active"
                && ev["params"]["passiveActiveTurnId"] == "agy-turn-failed"
                && ev["params"]["passiveStartedAtMs"].is_u64()
        }));
        assert!(
            events.iter().any(|ev| {
                ev["method"] == "item/updated"
                    && ev["params"]["item"]["type"] == "reasoning"
                    && ev["params"]["item"]["status"] == "completed"
            }),
            "切入 tool_call 时必须对被关闭的 reasoning 发送 item/updated(completed)"
        );
    }

    // 2) P0-1：failed 末轮的被动唤醒期间，合法 session/request_permission 不得被旧 failed 终态自动取消
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(901),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r1", "title": "cargo test" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    let pending_req_id = {
        let reqs = ag.requests.lock().await;
        let map = reqs
            .get(tid)
            .expect("failed 末轮被动唤醒的合法审批必须保留，绝不能被误取消");
        assert_eq!(map.len(), 1);
        map.keys().next().unwrap().clone()
    };

    // 3) P0-3：旧 step_index=5 的 DONE 仍在磁盘 + 有活跃工具与待审批时，usage_update 绝不能提前误判 idle
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 2500, "size": 1000000 }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(220)).await;
    assert!(
        ag.conversation(tid).await.unwrap().active(),
        "旧 DONE 与活跃工具/待审批期间绝不能闪退回 idle"
    );

    // 4) P1-3：批准后刷新看门狗且仍保持活跃（即便此时把工具结束且磁盘仍是旧 step 5 的 DONE，也不得提前误判）
    ag.command(
        "approve",
        &json!({ "threadId": tid, "requestId": pending_req_id, "decision": "accept" }),
        &auth,
    )
    .await
    .unwrap();
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "tool_call_update", "toolCallId": "cmd-r1", "status": "completed" }),
    )
    .await;
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 2600, "size": 1000000 }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(220)).await;
    assert!(
        ag.conversation(tid).await.unwrap().active(),
        "磁盘仍停留在进入被动唤醒前的旧 step 5 DONE 时，UsageBoundary 不得提前误判 idle"
    );

    // 5) P0-2：点停止后即便连续收到残余工具与 usage_update 帧，也必须在截止上限内按 AfterStop 收敛并收尾工具
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-r2",
            "kind": "execute",
            "title": "long_task",
            "status": "in_progress"
        }),
    )
    .await;
    ag.published_events.lock().unwrap().clear();
    let stop_res = ag
        .command("stop", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(stop_res["stopRequested"], true);
    // 模拟取消后原生持续吐出残余 chunk / tool / usage 帧，验证不会作废 AfterStop 退化为 60s 看门狗
    for i in 0..4 {
        tokio::time::sleep(Duration::from_millis(45)).await;
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("残余{i}") } }),
        )
        .await;
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "usage_update", "used": 2700 + i, "size": 1000000 }),
        )
        .await;
    }
    // 验证被动停止后迟到的新审批请求会被立即自动取消（P0-1 对称路径）
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(902),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r2", "title": "long_task" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    assert!(
        ag.requests
            .lock()
            .await
            .get(tid)
            .is_none_or(|m| m.is_empty()),
        "被动停止后迟到的审批必须自动取消，不能残留僵尸等待"
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("点停后即便有残余更新帧也必须在 AfterStop 截止上限内收敛回 idle");
    let settled = ag.conversation(tid).await.unwrap();
    let items = settled.turns[0]["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .find(|it| it["id"] == "agy-tool-cmd-r2")
            .unwrap()["status"],
        "interrupted"
    );
    assert_eq!(
        items
            .iter()
            .find(|it| it["id"] == "agy-tool-sub-keep")
            .unwrap()["status"],
        "inProgress"
    );
    assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
        ev["method"] == "thread/status/changed"
            && ev["params"]["status"]["type"] == "idle"
            && ev["params"]["passiveSettled"] == true
            && ev["params"]["passiveActiveTurnId"].is_null()
    }));

    // 6) P2-1：模拟崩溃重启时 completed 末轮中残留进行中非子代理工具，Antigravity::new 必须自愈收尾
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.turns[0]["status"] = json!("completed");
        conv.turns[0]["items"].as_array_mut().unwrap().push(json!({
            "id": "agy-tool-orphan",
            "type": "commandExecution",
            "command": "echo orphan",
            "status": "inProgress"
        }));
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let reloaded = Antigravity::open_for_test(dir.path()).unwrap();
    let recovered = reloaded.conversation(tid).await.unwrap();
    let rec_items = recovered.turns[0]["items"].as_array().unwrap();
    assert_eq!(
        rec_items
            .iter()
            .find(|it| it["id"] == "agy-tool-orphan")
            .unwrap()["status"],
        "interrupted",
        "重启恢复必须收尾非 inProgress 末轮中的残留非子代理进行中工具"
    );
    assert_eq!(
        rec_items
            .iter()
            .find(|it| it["id"] == "agy-tool-sub-keep")
            .unwrap()["status"],
        "inProgress",
        "重启恢复不得误改独立生命周期的 collabAgentToolCall"
    );
}

#[tokio::test]
async fn passive_wakeup_round2_regressions_cross_channel_request_cooldown_merge_error_pause_and_isolation()
 {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-failed-r2",
            "status": "failed",
            "error": { "source": "antigravity", "message": "HTTP 400" },
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "继续检查" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.published_events.lock().unwrap().clear();

    // 1) R2-4：failed 末轮在尚未收到 updates 通道激活帧时，requests 通道抢先送来合法审批：
    //    必须放行并直接拉起被动活跃态，绝不被旧 failed 终态误取消。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(910),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-first", "title": "run_command" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    let req_id = {
        let reqs = ag.requests.lock().await;
        let map = reqs.get(tid).expect("跨通道先到的合法审批必须保留");
        assert_eq!(map.len(), 1);
        map.keys().next().unwrap().clone()
    };
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .is_active(),
        "空闲态收到合法审批必须直接进入被动活跃态"
    );
    // R2-3：被动活跃态下在线维护关闭连接必须返回 409 拦截，绝不误杀运行中 ACP 连接。
    let close_err = ag
        .close_idle_runtime_for_maintenance(tid, "audit")
        .await
        .unwrap_err();
    assert_eq!(
        close_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    assert!(ag.runtimes.lock().await.contains_key(tid));

    // 批准后入队一条新消息，再以 ACP 实时错误帧收尾并结算：验证 R2-7 自动暂停队列。
    ag.command(
        "approve",
        &json!({ "threadId": tid, "requestId": req_id, "decision": "accept" }),
        &auth,
    )
    .await
    .unwrap();
    let queued = ag
        .command(
            "send",
            &json!({ "threadId": tid, "prompt": "稍后跟进" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(queued["queued"], true);
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "\n⚠ FAILED_PRECONDITION (code 400): region blocked\n" }
        }),
    )
    .await;
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_err_settle = ag.conversation(tid).await.unwrap();
    assert!(!after_err_settle.active());
    assert!(
        after_err_settle.remote_queue.paused,
        "被动唤醒以 ACP 实时错误项收尾后必须暂停后续排队消息"
    );

    // 2) R2-6：停止冷却期内连续 3 帧流式文本必须合并到同一条 completed 消息泡且同步落盘跨重启保留。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.recent_stopped_at_ms = Some(now_ms());
    }
    for part in ["残余", "分片", "合并"] {
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": part }
            }),
        )
        .await;
    }
    let after_cooldown = ag.conversation(tid).await.unwrap();
    assert!(
        !after_cooldown.active(),
        "停止冷却期内残余文本不得复活被动活跃态"
    );
    let msg_items: Vec<&Value> = after_cooldown.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|it| it["type"] == "agentMessage")
        .collect();
    assert_eq!(
        msg_items.len(),
        1,
        "冷却期多帧流式文本不得裂变成多条碎片气泡"
    );
    assert_eq!(msg_items[0]["text"], "残余分片合并");
    assert_eq!(msg_items[0]["status"], "completed");
    let reloaded = Antigravity::open_for_test(_dir.path()).unwrap();
    let persisted_msg = reloaded.conversation(tid).await.unwrap().turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["type"] == "agentMessage")
        .cloned()
        .expect("冷却期收尾条目必须落盘并跨重启保留");
    assert_eq!(persisted_msg["text"], "残余分片合并");
}

#[tokio::test]
async fn passive_wakeup_round3_regressions_queue_409_stale_baseline_and_request_owner_guard() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = _dir.path().join("gemini-r3");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        r#"{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
    )
    .unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r3",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "首轮" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.local_transcript_mtime_ms = 1_000;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // 1) R3-3：dirty_since_sync=true 时，旧轮遗留的 local_transcript_mtime_ms 不得被当作有效基线，
    //    防止新轮次无新转录落盘时误把旧 DONE 视为“已推进”。
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut pw = PassiveWakeupState::default();
        pw.dirty_since_sync = true;
        assert!(pw.effective_baseline(1_000, 100).is_none());
        assert!(
            !old_snap.is_advanced_past(pw.effective_baseline(1_000, 100), None),
            "dirty_since_sync 期间必须 Fail-Closed，不得拿旧 local_transcript_mtime_ms 兜底"
        );
        pw.dirty_since_sync = false;
        assert_eq!(
            pw.effective_baseline(1_000, 100).map(|c| c.mtime_ms),
            Some(1_000)
        );
    }

    // 2) R3-1：被动活跃态下，deliver_queued(allow_steering=false) 与 compact 队列项撞上 409 时，
    //    必须保留原队列 queued 且绝不误暂停整条队列。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "后台续跑中" }
        }),
    )
    .await;
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .is_active()
    );
    let normal_queued = ag
        .command(
            "send",
            &json!({ "threadId": tid, "prompt": "自动排队的普通消息" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(normal_queued["queued"], true);
    let compact_queued = ag
        .command("compact", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(compact_queued["deliveryState"], "queued");
    let (normal_msg, compact_msg) = {
        let conv = ag.conversation(tid).await.unwrap();
        (
            conv.remote_queue.messages[0].clone(),
            conv.remote_queue.messages[1].clone(),
        )
    };
    let lock = ag.lock(tid).await;
    let lc1 = ag.lifecycle_gate.read().await;
    let guard = lock.clone().lock_owned().await;
    let normal_err = ag
        .deliver_queued(tid, normal_msg, false, guard, lc1)
        .await
        .unwrap_err();
    assert_eq!(
        normal_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    let lc2 = ag.lifecycle_gate.read().await;
    let guard2 = lock.lock_owned().await;
    let compact_err = ag
        .deliver_queued(tid, compact_msg, false, guard2, lc2)
        .await
        .unwrap_err();
    assert_eq!(
        compact_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    let after_defer = ag.conversation(tid).await.unwrap();
    assert!(!after_defer.remote_queue.paused, "409 延后不得暂停整条队列");
    assert_eq!(after_defer.remote_queue.messages[0].state, "queued");
    assert_eq!(after_defer.remote_queue.messages[1].state, "queued");

    // 3) R3-2：空闲态非当前 owner 的旧 runtime 送来请求，不得误把会话拉进幽灵被动活跃态。
    ag.settle_passive_active(tid, None, true, None, false).await;
    assert!(!ag.conversation(tid).await.unwrap().active());
    // 先记录 stop 仅命中待审批请求时的冷却戳逻辑：先放入一条无活跃轮次的请求再 stop，随后尾帧不得唤醒。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(920),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r3", "title": "check" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    // 模拟会话虽无 active_turn_id 且 passive_wakeup 已清，但 requests 仍非空时执行 stop。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.clear_active();
        c.passive_wakeup.recent_stopped_at_ms = None;
    }
    let stop_res = ag
        .command("stop", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(stop_res["stopRequested"], true);
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .recent_stopped_at_ms
            .is_some(),
        "仅命中待审批请求的 stop 也必须写入停止冷却戳"
    );
    // 清除冷却戳并移除 runtime 后，脱管旧 runtime 即使直接回调 handle_incoming_request 也不得激活被动活跃态。
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut(tid)
            .unwrap()
            .passive_wakeup
            .recent_stopped_at_ms = None;
    }
    ag.runtimes.lock().await.remove(tid);
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(921),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-stale", "title": "stale" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    assert!(
        !ag.conversation(tid).await.unwrap().active(),
        "已从 runtimes 摘除的旧 runtime 回调不得把会话拉进幽灵被动活跃态"
    );
}

#[tokio::test]
async fn passive_wakeup_round4_regressions_tool_watchdog_bound_rewound_cross_file_and_stale_tail_clear()
 {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = _dir.path().join("gemini-r4");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r4",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(local_store::TranscriptTailCursor {
            mtime_ms: 1_000,
            file_len: 100,
            step_index: Some(5),
            is_compact: true,
            from_canonical_watermark: false,
        });
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // 1) R4-1：dispatch_turn_releasing 在 pre-commit 409 失败时必须保留调用方传入的 thread_lock 与 lifecycle_gate，
    //    绝不提前 drop 导致无锁回滚竞态。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-r4-bound",
            "kind": "execute",
            "title": "silent_cmd",
            "status": "in_progress"
        }),
    )
    .await;
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .is_active()
    );
    {
        let lc = ag.lifecycle_gate.read().await;
        let g = ag.lock(tid).await.lock_owned().await;
        let mut guard_slot = Some(g);
        let mut lc_slot = Some(lc);
        let err = ag
            .dispatch_turn_releasing(
                tid,
                &rt,
                &json!({ "prompt": "撞上被动活跃" }),
                None,
                &mut guard_slot,
                &mut lc_slot,
            )
            .await
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<ApiError>().map(|e| e.status_code()),
            Some(409)
        );
        assert!(
            guard_slot.is_some() && lc_slot.is_some(),
            "pre-commit 409 返回时必须保留 thread_lock 与 lifecycle_gate 供调用方原子回滚"
        );
    }

    // 2) R4-3 & R4-4：存在孤悬进行中工具且无新转录落盘时，看门狗必须有界顺延后自动收尾退出，
    //    且无新游标收敛必须清空陈旧 last_known_tail 并置 dirty_since_sync=true。
    *ag.test_passive_watchdog_override.lock().unwrap() = Some(Duration::from_millis(60));
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "cmd-r4-bound",
            "status": "in_progress"
        }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(90)).await;
    assert!(
        ag.conversation(tid).await.unwrap().active(),
        "第 1 次看门狗周期内仍在进行中的工具应允许顺延一次"
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("孤悬工具超过最大顺延次数后必须自动收敛回 idle，绝不永久卡死");
    let settled = ag.conversation(tid).await.unwrap();
    assert!(
        settled.passive_wakeup.last_known_tail.is_none() && settled.passive_wakeup.dirty_since_sync,
        "无新游标收敛必须清理旧轮 last_known_tail 并标脏，避免污染下一次被动唤醒"
    );
    let cmd_item = settled.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["id"] == "agy-tool-cmd-r4-bound")
        .unwrap();
    assert_eq!(cmd_item["status"], "interrupted");

    // 3) R4-6：/rewind 按完整版 transcript_full.jsonl 记录水位后，即使紧凑版 transcript.jsonl 更小且同 mtime，
    //    probe_passive_transcript_tail 必须按同源完整文件校验水位而不误判 Unknown。
    let compact_path = logs_dir.join("transcript.jsonl");
    let full_path = logs_dir.join("transcript_full.jsonl");
    let compact_line =
        r#"{"step_index":9,"type":"PLANNER_RESPONSE","status":"DONE","content":"ok"}"#;
    let full_line = format!(
        r#"{{"step_index":9,"type":"PLANNER_RESPONSE","status":"DONE","content":"{}"}}"#,
        "x".repeat(480)
    );
    std::fs::write(&full_path, &full_line).unwrap();
    std::fs::write(&compact_path, compact_line).unwrap();
    assert!(compact_line.len() < 400 && full_line.len() > 400);
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.rewound_transcript_len = Some(400);
    }
    let tail = ag.probe_passive_transcript_tail(tid).await;
    assert_eq!(
        tail.state,
        local_store::TranscriptTailState::IdleYielded,
        "同源 transcript_full.jsonl 已超过 rewound_transcript_len 时，不得被紧凑版更小长度误拦"
    );
    assert_eq!(tail.step_index, Some(9));
}

#[tokio::test]
async fn passive_wakeup_round5_regressions_abnormal_settle_pause_approve_gen_and_compaction_stop() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r5",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // 1) R5-3c：正常静默仅将 agentMessage 收尾为 completed 时，不得误暂停后续排队消息。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "正常续跑完成" }
        }),
    )
    .await;
    ag.command(
        "send",
        &json!({ "threadId": tid, "prompt": "M-clean" }),
        &auth,
    )
    .await
    .unwrap();
    ag.settle_passive_active(tid, None, true, None, false).await;
    assert!(
        !ag.conversation(tid).await.unwrap().remote_queue.paused,
        "正常静默仅收尾文本完成不应暂停队列"
    );

    // 2) R5-3a：被动唤醒期间 ACP 意外断连（abnormal_disconnect=true）必须暂停队列防止自动续发。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "续跑中断前" }
        }),
    )
    .await;
    ag.settle_passive_active(tid, None, true, None, true).await;
    assert!(
        ag.conversation(tid).await.unwrap().remote_queue.paused,
        "被动唤醒意外断连收尾必须暂停已有排队消息"
    );

    // 3) R5-3b：被动唤醒看门狗强制将进行中非子代理工具标为 interrupted 时，必须暂停队列。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.remote_queue.paused = false;
        for m in &mut c.remote_queue.messages {
            m.state = "queued".into();
        }
    }
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-r5-stuck",
            "kind": "execute",
            "title": "stuck_cmd",
            "status": "in_progress"
        }),
    )
    .await;
    ag.settle_passive_active(tid, None, true, None, false).await;
    assert!(
        ag.conversation(tid).await.unwrap().remote_queue.paused,
        "被看门狗强制中断运行中非子代理工具后必须暂停队列"
    );

    // 4) R5-2：approve 必须在移除请求前先递增 passive_settle_gen，防止旧看门狗抢先结算。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(950),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r5-approve", "title": "run" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    let gen_before_approve = ag
        .passive_settle_gen
        .lock()
        .unwrap()
        .get(tid)
        .copied()
        .unwrap_or(0);
    let req_id = ag
        .requests
        .lock()
        .await
        .get(tid)
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();
    ag.command(
        "approve",
        &json!({ "threadId": tid, "requestId": req_id, "decision": "accept" }),
        &auth,
    )
    .await
    .unwrap();
    let gen_after_approve = ag
        .passive_settle_gen
        .lock()
        .unwrap()
        .get(tid)
        .copied()
        .unwrap_or(0);
    assert!(
        gen_after_approve > gen_before_approve,
        "approve 必须刷新 passive_settle_gen 使旧看门狗失效"
    );
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .is_active()
    );
    ag.settle_passive_active(tid, None, true, None, false).await;

    // 5) R5-1：压缩轮带 _stopRequested=true 但以 end_turn 返回时，finish_compaction 仍须写入冷却戳。
    let compact_turn_id = "agy-compact-turn-r5";
    let compact_item_id = "agy-compact-item-r5";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.recent_stopped_at_ms = None;
        c.active_turn_id = Some(compact_turn_id.into());
        c.compaction =
            json!({ "state": "running", "turnId": compact_turn_id, "itemId": compact_item_id });
        c.turns.push(json!({
            "id": compact_turn_id,
            "status": "inProgress",
            "_stopRequested": true,
            "items": [{ "id": compact_item_id, "type": "contextCompaction", "status": "inProgress" }]
        }));
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.finish_compaction(
        tid,
        compact_turn_id,
        compact_item_id,
        &rt,
        None,
        now_ms(),
        10,
        Ok(json!({ "stopReason": "end_turn" })),
    )
    .await;
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .recent_stopped_at_ms
            .is_some(),
        "带 _stopRequested 的压缩轮即使以 end_turn 返回也必须写入停止冷却戳"
    );

    // 6) R5-3d：服务重启自愈收尾 completed 末轮中的进行中非子代理工具时，同样必须暂停已有排队消息。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.remote_queue.paused = false;
        for m in &mut c.remote_queue.messages {
            m.state = "queued".into();
        }
        c.turns.last_mut().unwrap()["status"] = json!("completed");
        c.turns.last_mut().unwrap()["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "agy-tool-r5-restart",
                "type": "commandExecution",
                "command": "echo restart",
                "status": "inProgress"
            }));
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let reloaded = Antigravity::open_for_test(_dir.path()).unwrap();
    let rec = reloaded.conversation(tid).await.unwrap();
    assert!(
        rec.remote_queue.paused,
        "重启自愈强行中断被动续跑工具时必须暂停已有排队消息"
    );
}

#[tokio::test]
async fn passive_wakeup_round6_regressions_stale_tail_capture_old_error_disconnect_cancel_req_and_requests_guard()
 {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = _dir.path().join("gemini-r6");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮1完成"}"#,
    )
    .unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    assert_eq!(old_snap.step_index, Some(2));

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![
            json!({
                "id": "agy-turn-r6-1",
                "status": "completed",
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "旧轮1" }] },
                    { "id": "agy-error-1", "type": "error", "source": "antigravity", "message": "HTTP 400" }
                ]
            }),
            json!({
                "id": "agy-turn-r6-2",
                "status": "completed",
                "turnStartedAtMs": 3_000,
                "completedAt": 4_000,
                "items": [
                    { "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "新轮2" }] },
                    { "id": "agy-error-old", "type": "error", "source": "antigravity", "message": "旧错" }
                ]
            }),
        ]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = old_snap.mtime_ms;
        c.local_transcript_len = old_snap.file_len;
        c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
        // 模拟新轮2启动并标脏，但磁盘仍停留在旧轮1的 step_index=2 DONE。
        c.passive_wakeup
            .mark_dirty_for_new_work(old_snap.mtime_ms, old_snap.file_len);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // 1) R6-2a：磁盘未推进于 pre_dirty_baseline(step=2) 时，spawn_capture_idle_transcript_tail 不得回填旧 DONE 清脏。
    ag.spawn_capture_idle_transcript_tail(tid);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let still_dirty = ag.conversation(tid).await.unwrap();
    assert!(
        still_dirty.passive_wakeup.last_known_tail.is_none()
            && still_dirty.passive_wakeup.dirty_since_sync,
        "新轮次尚未刷盘时不得误采旧轮 DONE 覆盖 dirty_since_sync"
    );

    // 2) R6-2b：sync_local_transcript_from_root 在 !needs_read 且 dirty_since_sync=true 时同样不得回填旧 DONE。
    let synced = ag
        .sync_local_transcript_from_root(tid, still_dirty, gemini_root.clone())
        .await;
    assert!(!synced);
    let still_dirty2 = ag.conversation(tid).await.unwrap();
    assert!(
        still_dirty2.passive_wakeup.last_known_tail.is_none()
            && still_dirty2.passive_wakeup.dirty_since_sync
    );

    // 磁盘刷盘推进到 step_index=4 后，spawn_capture_idle_transcript_tail 正确捕获并清脏。
    std::fs::write(
        &transcript_path,
        r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新轮2完成"}"#,
    )
    .unwrap();
    ag.spawn_capture_idle_transcript_tail(tid);
    tokio::time::timeout(Duration::from_secs(2), async {
        while ag
            .conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .dirty_since_sync
        {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("磁盘推进到 step 4 后应成功捕获最新 IdleYielded 并清脏");
    assert_eq!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .last_known_tail
            .and_then(|c| c.step_index),
        Some(4)
    );

    // 3) R6-3：末轮尾部仍是旧去重错误键（pause_for_error 返回 false）时，本波新发生的意外断连仍须暂停队列。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.remote_queue
            .pause_for_error("agy-turn-r6-2:agy-error-old", "旧错已暂停");
        c.remote_queue.paused = false;
        c.remote_queue
            .enqueue(json!({ "prompt": "M-r6" }), now_ms());
        c.passive_wakeup.turn_id = Some("agy-turn-r6-2".into());
        c.passive_wakeup.started_at_ms = Some(now_ms());
    }
    ag.settle_passive_active(tid, None, true, None, true).await;
    assert!(
        ag.conversation(tid).await.unwrap().remote_queue.paused,
        "旧错误键去重返回 false 时不得吞掉本波意外断连的队列暂停"
    );

    // 4) R6-5：Agent 经 $/cancel_request 主动取消被动唤醒中的待处理请求时，必须先递增 passive_settle_gen。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(960),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r6-cancel", "title": "check" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    let gen_before_cancel = ag
        .passive_settle_gen
        .lock()
        .unwrap()
        .get(tid)
        .copied()
        .unwrap_or(0);
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(960),
            method: "$/cancel_request".into(),
            params: json!({}),
        },
    )
    .await;
    let gen_after_cancel = ag
        .passive_settle_gen
        .lock()
        .unwrap()
        .get(tid)
        .copied()
        .unwrap_or(0);
    assert!(
        gen_after_cancel > gen_before_cancel,
        "$/cancel_request 移除被动唤醒挂起请求前必须递增 passive_settle_gen 防止旧看门狗误结算"
    );
    assert!(
        ag.requests
            .lock()
            .await
            .get(tid)
            .is_none_or(|m| m.is_empty())
    );
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .is_active()
    );
    ag.settle_passive_active(tid, None, true, None, false).await;

    // 5) R6-6：空闲会话仍存在挂起请求时，setPermissions 切换 bypassPermissions 不得误杀承载该请求的存活连接。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(961),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r6-perm", "title": "perm" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut(tid)
            .unwrap()
            .passive_wakeup
            .clear_active();
    }
    assert!(!ag.conversation(tid).await.unwrap().active());
    assert!(
        ag.requests
            .lock()
            .await
            .get(tid)
            .is_some_and(|m| !m.is_empty())
    );
    let perm_res = ag
        .command(
            "setPermissions",
            &json!({ "threadId": tid, "permissionMode": "bypassPermissions" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(perm_res["appliesTo"], "nextTurn");
    assert!(
        ag.runtimes.lock().await.contains_key(tid) && rt.client.is_live(),
        "存在挂起审批/表单时切换 bypassPermissions 绝不得关闭承载该请求的存活 ACP 连接"
    );
}
