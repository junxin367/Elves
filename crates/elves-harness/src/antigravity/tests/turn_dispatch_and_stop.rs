//! Antigravity 轮次派发、发送回执、顺序屏障、停止、审批、Steering 与宿主分离守卫测试。

use super::super::*;
use super::helpers::*;

/// 引用提到 `/goal` 时，AGY 收到的命令必须带反引号，否则会进入目标模式；存档和它收到的一致，界面拿到的仍是原文。
#[tokio::test]
async fn quoted_commands_reach_agy_escaped_and_keep_original_text_for_display() {
    let (_dir, ag, auth, rt) = audit_fixture(
        r#"if(q.method==="session/prompt")globalThis.sent=q.params.prompt;
        console.log(JSON.stringify({id:q.id,result:q.method==="fixture/state"?{sent:globalThis.sent}:{stopReason:"end_turn"}}));"#,
        false,
        false,
    )
    .await;
    let controller = &auth.controller;
    // AGY 更新后新增的命令来自它公布的清单，不用改代码。
    controller
        .engines
        .antigravity()
        .command_catalogs
        .lock()
        .await
        .insert(
            ("antigravity:local".into(), "cwd".into()),
            CachedCommands {
                at: Instant::now(),
                commands: vec![json!({ "name": "review" })],
                supports_native_goal: Some(true),
            },
        );
    let quoted = "可以用 /goal 开始一个目标，\n再用 /review 检查";
    let request = json!({
        "clientUserMessageId": "m1",
        "prompt": "先 /plan 再说",
        "quotes": [{ "id": "q1", "kind": "message", "role": "assistant", "text": quoted }],
    });

    let mut payload = request.clone();
    payload["threadId"] = json!(AUDIT_THREAD_ID);
    let (_, _, entry) = controller
        .prepare_quote_submission("send", &mut payload, false, &auth)
        .await
        .unwrap()
        .unwrap();
    ag.command("send", &payload, &auth).await.unwrap();
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    let sent = elicitation_state(&rt).await["sent"][0]["text"].clone();
    assert_eq!(
        sent,
        "> [AI] 可以用 `/goal` 开始一个目标，\n> 再用 `/review` 检查\n\n先 /plan 再说"
    );

    let mut item = ag.conversation(AUDIT_THREAD_ID).await.unwrap().turns[0]["items"][0].clone();
    assert_eq!(item["content"][0]["text"], sent);
    let quotes = controller.engines.quote_refs();
    quotes.register(AUDIT_THREAD_ID, entry);
    quotes.attach_item(Some(AUDIT_THREAD_ID), &mut item);
    assert_eq!(item["quotePromptText"], "先 /plan 再说");
    assert_eq!(item["quotedReferences"][0]["text"], quoted);

    // 新建 AGY 会话同样处理；发给 Claude 的不变。
    for (backend, escaped) in [("antigravity", true), ("claude", false)] {
        let mut payload = request.clone();
        payload["backend"] = json!(backend);
        controller
            .prepare_quote_submission("create", &mut payload, false, &auth)
            .await
            .unwrap();
        let prompt = payload["prompt"].as_str().unwrap();
        assert_eq!(prompt.contains("`/goal`"), escaped, "{backend}: {prompt}");
    }
    rt.client.close().await;
}

async fn enqueue_and_steer_default(
    ag: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
) -> anyhow::Result<Value> {
    enqueue_audit_message(
        ag,
        AUDIT_THREAD_ID,
        json!({"clientUserMessageId": "queued-1", "prompt": "queued"}),
        1,
    )
    .await;
    ag.command(
        "steerQueued",
        &json!({"threadId": AUDIT_THREAD_ID, "messageId": "queued-1"}),
        auth,
    )
    .await
}

async fn seed_audit_transcript_path(dir: &Path, rt: &ActiveRuntime) {
    let path = transcript_logs_dir(dir, "audit").join("transcript_full.jsonl");
    std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
    rt.client
        .request_with_timeout(
            "fixture/path",
            json!({ "path": path }),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
}

fn collect_agent_text(conv: &Conversation) -> String {
    conv.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] == "agentMessage")
        .map(|item| item["text"].as_str().unwrap_or(""))
        .collect()
}

async fn seed_queued_and_active_goal(ag: &Antigravity) {
    let mut saved = ag.saved.lock().await;
    let c = saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap();
    c.remote_queue.enqueue(
        json!({"clientUserMessageId": "queued-1", "prompt": "queued"}),
        1,
    );
    c.goal = json!({"status": "active", "objective": "continue"});
}

fn prompt_chunks_script(chunks_js: &str) -> String {
    format!(
        r#"if(q.method==="session/prompt"){{
            for(const text of {chunks_js})
                console.log(JSON.stringify({{method:"session/update",params:{{sessionId:"audit",update:{{
                    sessionUpdate:"agent_message_chunk",content:{{type:"text",text}}}}}}}}));
            console.log(JSON.stringify({{id:q.id,result:{{stopReason:"end_turn"}}}}));
        }} else {{console.log(JSON.stringify({{id:q.id,result:{{}}}}));}}"#
    )
}

async fn dispatch_expect_accepted(
    ag: &Arc<Antigravity>,
    rt: &Arc<ActiveRuntime>,
    payload: &Value,
    expect_msg: &str,
) -> (Value, Value) {
    let result = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        ag.dispatch_turn(AUDIT_THREAD_ID, rt, payload),
    )
    .await
    .expect(expect_msg)
    .unwrap();
    let state = ag.queue_send_state(payload).await.unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["confirmed"], true);
    assert_eq!(state["turnId"], result["turnId"]);
    (result, state)
}

#[tokio::test]
async fn audit_rejected_options_do_not_claim_applied() {
    let script = r#"const reject=q.method==="session/set_mode"||q.params.value==="max";
            console.log(JSON.stringify({id:q.id,...(reject?{error:{code:-32602,message:"rejected"}}:{result:{}})}));"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
    let mut c = ag.conversation("antigravity-audit").await.unwrap();
    let mode = Antigravity::apply_acp_options(&rt, &mut c, &json!({"permissionMode":"auto"})).await;
    let effort =
        Antigravity::apply_acp_options(&rt, &mut c, &json!({"reasoningEffort":"max"})).await;
    rt.client.close().await;
    assert!(mode.is_err(), "原生权限拒绝必须传回调用者");
    assert!(effort.is_err(), "原生思考深度拒绝必须传回调用者");
    assert_eq!(c.permission_mode.as_deref(), Some("default"));
    assert_eq!(c.effort, "high");
}

#[tokio::test]
async fn audit_rejected_permission_command_preserves_previous_mode() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_REJECT, false, true).await;
    let result = ag
        .command(
            "setPermissions",
            &json!({
                "threadId":"antigravity-audit","permissionMode":"auto"
            }),
            &auth,
        )
        .await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert!(result.is_err(), "不能把原生拒绝伪装成下一轮生效");
    assert_eq!(c.permission_mode.as_deref(), Some("default"));
}

#[tokio::test]
async fn audit_idle_bypass_transition_releases_runtime_without_deadlock() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let result = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        ag.command(
            "setPermissions",
            &json!({
                "threadId":"antigravity-audit","permissionMode":"bypassPermissions"
            }),
            &auth,
        ),
    )
    .await;
    let payload = result
        .expect("切换无限制模式不能重复持有 runtimes 锁")
        .unwrap();
    // P1 方案 A：空闲会话切入无限制时立即分离旧宿主，不标 pending，直接返回 immediate。
    assert_eq!(payload["appliesTo"], "immediate");
    assert_eq!(payload["permissionPending"], false);
    assert_eq!(
        payload["nativeSettings"]["permissionMode"],
        "bypassPermissions"
    );
    assert!(payload["nativeSettings"]["changes"]["permissionMode"].is_null());
    assert!(
        !ag.runtimes.lock().await.contains_key("antigravity-audit"),
        "空闲切入无限制后应立即摘除旧权限组运行时"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn audit_rejected_steering_does_not_claim_success() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_REJECT, true, true).await;
    let result = enqueue_and_steer_default(&ag, &auth).await;
    rt.client.close().await;
    assert!(
        result.is_err(),
        "引导 RPC 被拒绝时不得立即返回 steered=true"
    );
    assert_eq!(
        ag.conversation(AUDIT_THREAD_ID)
            .await
            .unwrap()
            .remote_queue
            .messages
            .len(),
        1
    );
}

#[tokio::test]
async fn audit_unsupported_steering_preserves_running_turn() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let result = enqueue_and_steer_default(&ag, &auth).await;
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    rt.client.close().await;
    assert!(result.is_err(), "不支持引导时不能取消原任务另开一轮");
    assert_eq!(c.active_turn_id.as_deref(), Some("turn-1"));
    assert_eq!(c.remote_queue.messages.len(), 1);
}

const EARLY_USAGE: &str = r#"if(q.method==="session/prompt") console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
    sessionUpdate:"usage_update",used:23,size:1000,_meta:{antigravity:{
        turnUsage:{inputTokens:20,cachedReadTokens:0,outputTokens:3,totalTokens:23}}}}}}));"#;

#[tokio::test]
async fn audit_rejected_send_does_not_insert_user_message() {
    let script = format!("{EARLY_USAGE}{AUDIT_REJECT}");
    let (_dir, ag, _auth, rt) = audit_fixture(&script, false, true).await;
    let result = ag
        .dispatch_turn(
            AUDIT_THREAD_ID,
            &rt,
            &json!({
                "prompt":"direct","clientUserMessageId":"direct-1"
            }),
        )
        .await;
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert!(result.is_err());
    assert!(
        c.turns[0]["_acpUsage"].is_null(),
        "用量先到不能替代发送回执"
    );
    assert!(
        c.turns
            .iter()
            .all(|t| t["items"].as_array().unwrap().is_empty())
    );
    assert!(
        c.turns
            .iter()
            .all(|t| c.displayed_turn(t).get("_pendingUserItem").is_none())
    );
    let restored = Antigravity::open_for_test(_dir.path()).unwrap();
    let state = restored
        .queue_send_state(&json!({"threadId":"antigravity-audit",
        "clientUserMessageId":"direct-1"}))
        .await
        .unwrap();
    assert_eq!(
        state["deliveryState"], "failed",
        "迟到或重连后的明确拒绝也要结束核对"
    );
    assert_eq!(state["confirmed"], false);
    assert_eq!(state["message"], "rejected for regression");
}

#[tokio::test]
async fn audit_send_confirms_on_native_activity_before_completion() {
    let script = r#"if(q.method==="session/prompt"){
            console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                sessionUpdate:"agent_message_chunk",content:{type:"text",text:"native"}}}}));
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
    let (_dir, ag, _auth, rt) = audit_fixture(&format!("{EARLY_USAGE}{script}"), false, true).await;
    let result = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        ag.dispatch_turn(
            "antigravity-audit",
            &rt,
            &json!({"prompt":"direct","clientUserMessageId":"direct-1"}),
        ),
    )
    .await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert!(result.unwrap().is_ok());
    assert!(c.active());
    assert_eq!(c.turns[0]["items"][0]["clientId"], "direct-1");
    assert!(c.turns[0]["items"][0].get("turnUsage").is_none());
    assert_eq!(c.turns[0]["_acpUsage"]["totalTokens"], 23);
}

// 用户要求（AGY-009）：同一条原生回复不得因轮次先收尾而被拆成两条助手消息，否则 Markdown 链接会被切成两段。
// 复现方式：占住 saved 锁让通知泵停在第一帧，模拟会话很大时通知处理慢于结束回执；
// 修复前结束回执会先拿到锁并收尾，第二帧随后落成新的 agentMessage。
#[tokio::test]
async fn audit_reply_tail_chunks_are_processed_before_turn_finishes() {
    let script = prompt_chunks_script(
        r#"["前半段 [构建信息](file:///E:/dist/Elves-1.0.0-windows","-x64-build-info.json)"]"#,
    );
    let (_dir, ag, _auth, rt) = audit_fixture(&script, true, false).await;
    let held = ag.saved.lock().await;
    let service = ag.clone();
    let runtime = rt.clone();
    let finished = tokio::spawn(async move {
        let result = runtime
            .client
            .session_prompt("audit", vec![json!({"type":"text","text":"go"})])
            .await;
        service
            .finish_turn("antigravity-audit", "turn-1", result)
            .await;
    });
    // 给模拟进程足够时间写出两帧通知和回执；此时通知泵被 saved 锁挡在第一帧。
    tokio::time::sleep(Duration::from_millis(600)).await;
    drop(held);
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, finished)
        .await
        .unwrap()
        .unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    let messages: Vec<&Value> = c.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] == "agentMessage")
        .collect();
    assert_eq!(
        messages.len(),
        1,
        "回执前到达的通知必须先于轮次收尾处理，不能另起第二条消息"
    );
    assert_eq!(
        messages[0]["text"],
        "前半段 [构建信息](file:///E:/dist/Elves-1.0.0-windows-x64-build-info.json)"
    );
    assert_eq!(c.turns[0]["status"], "completed");
    assert!(
        !c.passive_wakeup.is_active(),
        "尾帧不应被当成被动唤醒而让会话重新显示执行中"
    );
}

// 通知泵已退出（例如连接已被新连接替换）时，屏障必须立即放行，不能让发送任务白等 5 秒上限。
#[tokio::test]
async fn audit_prompt_barrier_is_released_when_update_pump_exits() {
    let script = r#"console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, true, false).await;
    // 摘掉当前连接登记：泵读到屏障帧时发现自己已不是当前连接并退出，由守卫放行等待方。
    ag.runtimes.lock().await.remove("antigravity-audit");
    let started = Instant::now();
    let result = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        rt.client
            .session_prompt("audit", vec![json!({"type":"text","text":"go"})]),
    )
    .await;
    rt.client.close().await;
    assert!(result.unwrap().is_ok());
    // 阈值必须明显小于屏障上限：守卫放行被删掉时，等待会停在上限处，3 秒这类大于上限的阈值抓不到。
    let limit = order_barrier::ORDER_BARRIER_TIMEOUT.saturating_sub(Duration::from_millis(500));
    assert!(
        started.elapsed() < limit,
        "泵退出后不应等到屏障超时，实际 {:?}",
        started.elapsed()
    );
}

// 通知泵被长时间卡住（例如落盘极慢）时，屏障等待到上限就放行并按原行为收尾，不能把整轮结束永久挡住；
// 泵恢复后积压的通知仍会被处理，不丢帧、不报错。
#[tokio::test]
async fn audit_prompt_barrier_times_out_when_update_pump_is_stalled() {
    let script = prompt_chunks_script(r#"["尾帧"]"#);
    let (_dir, ag, _auth, rt) = audit_fixture(&script, true, false).await;
    let held = ag.saved.lock().await;
    let started = Instant::now();
    // 外层 8 秒只是防止修复失效时测试挂死；正常应在约 2 秒屏障上限处放行。
    let result = tokio::time::timeout(
        Duration::from_secs(8),
        rt.client
            .session_prompt("audit", vec![json!({"type":"text","text":"go"})]),
    )
    .await;
    let waited = started.elapsed();
    assert!(result.expect("屏障必须有上限").is_ok());
    assert!(
        waited >= Duration::from_millis(1800),
        "泵被卡住时应先等屏障上限，实际 {waited:?}"
    );
    assert!(
        waited < Duration::from_secs(6),
        "放行不应远超屏障上限，实际 {waited:?}"
    );
    drop(held);
    // 泵恢复后积压的尾帧照常处理。
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let c = ag.conversation("antigravity-audit").await.unwrap();
            if c.turns[0]["items"].as_array().is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item["type"] == "agentMessage" && item["text"] == "尾帧")
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    rt.client.close().await;
}

// 同一连接上同时有两个 `session/prompt`（引导场景）时，每个回执各自等自己之前的通知，互不串扰。
#[tokio::test]
async fn audit_concurrent_prompts_each_wait_for_their_own_preceding_updates() {
    let script = r#"if(q.method==="session/prompt"){
            (globalThis.pending??=[]).push(q.id);
            if(globalThis.pending.length===2){
                const [first,second]=globalThis.pending;
                const chunk=text=>console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                    sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}}));
                chunk("甲");
                console.log(JSON.stringify({id:first,result:{stopReason:"end_turn"}}));
                chunk("乙");
                console.log(JSON.stringify({id:second,result:{stopReason:"end_turn"}}));
            }
        } else if(q.method==="fixture/state"){
            console.log(JSON.stringify({id:q.id,result:{pending:(globalThis.pending??[]).length}}));
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, true, true).await;
    let prompt = |client: Arc<AcpClient>| {
        tokio::spawn(async move {
            client
                .session_prompt("audit", vec![json!({"type":"text","text":"go"})])
                .await
        })
    };
    let first = prompt(rt.client.clone());
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while elicitation_state(&rt).await["pending"] != 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("应确认第一个 session/prompt 已写入 mock pending[0] 后再发起第二个");
    let second = prompt(rt.client.clone());
    // 第二个回执的屏障排在第一个之后，只在两个都返回后断言会掩盖“第一个根本没等”；
    // 所以第一个回执一返回就核对它之前的通知（“甲”）已经处理。
    let first = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, first)
        .await
        .unwrap();
    assert!(first.unwrap().is_ok());
    let at_first_return = collect_agent_text(&ag.conversation(AUDIT_THREAD_ID).await.unwrap());
    assert!(
        at_first_return.starts_with('甲'),
        "第一个回执返回时，它之前的通知必须已处理，实际 {at_first_return:?}"
    );
    let second = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, second)
        .await
        .unwrap();
    assert!(second.unwrap().is_ok());
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    rt.client.close().await;
    let text = collect_agent_text(&c);
    assert_eq!(text, "甲乙", "两个回执返回时，各自之前的通知都已处理");
}

// 用户要求（AGY-009 / 同源问题）：审批卡不能早于它所属的工具调用卡出现。
// 通知泵被占住的这段时间里请求已经到达；请求必须等通知泵处理完排在它之前的 tool_call 更新后才登记，
// 所以一旦审批请求出现，对应的工具卡一定已经在轮次里。
#[tokio::test]
async fn audit_permission_request_is_registered_after_its_tool_call_item() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, false).await;
    let held = ag.saved.lock().await;
    emit_elicitation(&rt, vec![
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"audit","update":{
            "sessionUpdate":"tool_call","toolCallId":"t1","kind":"execute","title":"运行命令","status":"pending"}}}),
        json!({"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{
            "sessionId":"audit","toolCall":{"toolCallId":"t1","title":"运行命令"},
            "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]}}),
    ]).await;
    // 给读取任务足够时间把两帧交付到各自队列，此时通知泵仍被 saved 锁挡着。
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(
        ag.requests
            .lock()
            .await
            .get("antigravity-audit")
            .is_none_or(|map| map.is_empty()),
        "通知泵尚未处理 tool_call 时，审批请求不能先登记"
    );
    drop(held);
    wait_elicitations(&ag, 1).await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let has_tool = c.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == "agy-tool-t1");
    rt.client.close().await;
    assert!(has_tool, "审批请求登记时，所属工具卡必须已经存在");
}

#[tokio::test]
async fn audit_send_confirms_new_native_input_without_waiting_for_output() {
    // 隔离 CLI 只向本次临时转录追加用户输入，不发任何思考、工具或 prompt 成功回包。
    let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){globalThis.promptId=q.id;
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,content:'<USER_REQUEST>\n'+q.params.prompt[0].text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA></ADDITIONAL_METADATA>'})+'\n');}
            if(q.method==='fixture/reject'){console.log(JSON.stringify({id:globalThis.promptId,error:{code:-32603,message:'fixture native failure'}}));
                console.log(JSON.stringify({id:q.id,result:{}}));}"#;
    let (dir, ag, _auth, rt) = audit_fixture(script, false, false).await;
    seed_audit_transcript_path(dir.path(), &rt).await;
    let payload = json!({"threadId":"antigravity-audit","clientUserMessageId":"client-native","prompt":"精确核对\n第二行"});
    let (result, state) =
        dispatch_expect_accepted(&ag, &rt, &payload, "原生输入已落盘，无需等首条输出").await;
    assert_eq!(state["messageId"], result["item"]["id"]);
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert!(c.active());
    assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
    assert!(
        c.turns[0]["firstTokenAtMs"].is_null(),
        "原生输入不能算作首 Token"
    );
    rt.client
        .request_with_timeout("fixture/reject", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    assert_eq!(
        c.turns[0]["error"]["nativeMessage"],
        "fixture native failure"
    );
    assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
    rt.client.close().await;
}

#[tokio::test]
async fn audit_send_confirms_text_with_images_via_native_transcript_without_waiting_for_output() {
    let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){globalThis.promptId=q.id;
                const text=q.params.prompt.find(b=>b.type==='text').text;
                const images=q.params.prompt.filter(b=>b.type==='image');
                const media=images.map((_,i)=>({mime_type:i===0?'image/png':'image/jpeg',
                    uri:`C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/uploaded_media_${i}.jpg`}));
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,
                    content:'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded '+images.length+' image(s):\n</ADDITIONAL_METADATA>',
                    media})+'\n');}"#;
    let (dir, ag, _auth, base_rt) = audit_fixture(script, false, false).await;
    let rt = Arc::new(ActiveRuntime::standalone(
        base_rt.client.clone(),
        base_rt.native_session_id.clone(),
        base_rt.receipt_source.clone(),
        Value::Null,
        true,
        false,
        false,
    ));
    ag.runtimes
        .lock()
        .await
        .insert(AUDIT_THREAD_ID.into(), rt.clone());
    seed_audit_transcript_path(dir.path(), &rt).await;
    let tiny_png = test_png_data_url();
    let payload = json!({
        "threadId": AUDIT_THREAD_ID,
        "clientUserMessageId": "client-img-2",
        "prompt": "优化 / 菜单",
        "images": [
            {"dataUrl": &tiny_png},
            {"dataUrl": &tiny_png}
        ]
    });
    let _ = dispatch_expect_accepted(
        &ag,
        &rt,
        &payload,
        "带图片原生输入落盘后应直接确认送达，不等待首段输出",
    )
    .await;
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    rt.client.close().await;
    assert!(c.active());
    assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        c.turns[0]["items"][0]["content"].as_array().unwrap().len(),
        3
    );
    assert!(c.turns[0]["firstTokenAtMs"].is_null());
}

#[tokio::test]
async fn audit_send_confirms_repeated_text_after_completed_turn_without_waiting_for_output() {
    let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,
                    content:'<USER_REQUEST>\n'+q.params.prompt[0].text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA></ADDITIONAL_METADATA>'})+'\n');}"#;
    let (dir, ag, _auth, rt) = audit_fixture(script, false, false).await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap();
        c.turns.push(json!({
            "id": "turn-prev",
            "status": "completed",
            "_pendingPrompts": 0,
            "items": [{"id": "prev-u", "type": "userMessage", "content": [{"type": "text", "text": "提交相关代码"}]}]
        }));
    }
    seed_audit_transcript_path(dir.path(), &rt).await;
    let payload = json!({"threadId": AUDIT_THREAD_ID, "clientUserMessageId": "repeat-2", "prompt": "提交相关代码"});
    let _ = dispatch_expect_accepted(
        &ag,
        &rt,
        &payload,
        "已完成历史后的同文指令仍可通过基线后新增转录快速确认",
    )
    .await;
    rt.client.close().await;
}

#[tokio::test]
async fn audit_slow_send_without_transcript_releases_locks_for_stop_and_shutdown() {
    let spawn_hold = |cancel_replies: bool| async move {
        let on_cancel = if cancel_replies {
            "if(q.method==='session/cancel'&&globalThis.promptId!==undefined){console.log(JSON.stringify({id:globalThis.promptId,result:{stopReason:'cancelled'}}));return;}"
        } else {
            ""
        };
        let script = format!(
            "require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);{on_cancel}if(q.id===undefined)return;if(q.method==='session/prompt'){{globalThis.promptId=q.id;return;}}console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));}});"
        );
        audit_fixture_with_dir_script(
            move |_| script,
            AUDIT_THREAD_ID,
            "audit",
            "隔离协议验证",
            Vec::new(),
            None,
            false,
            false,
        )
        .await
    };

    // 1) 无快速转录且首包未到达时：不阻塞停止，停止取消原 prompt 后可干净结案。
    let (_dir1, ag1, auth1, rt1) = spawn_hold(true).await;
    let send_ag = ag1.clone();
    let send_auth = auth1.clone();
    let send = tokio::spawn(async move {
        send_ag
            .command(
                "send",
                &json!({
                    "threadId": AUDIT_THREAD_ID, "clientUserMessageId": "slow-1", "prompt": "/slow"
                }),
                &send_auth,
            )
            .await
    });
    wait_until_active(&ag1, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    let stop = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        ag1.command("stop", &json!({"threadId": AUDIT_THREAD_ID}), &auth1),
    )
    .await
    .expect("等待确认不得持有会话锁阻塞停止")
    .unwrap();
    assert_eq!(stop["stopRequested"], true);
    let send_res = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send)
        .await
        .expect("取消后原发送应结束等待")
        .unwrap();
    assert!(send_res.is_ok(), "原生取消成功返回不应标为送达未知");
    rt1.client.close().await;

    // 2) 服务释放期间：不阻塞 lifecycle_gate，连接真正断开后原发送按 outcome_unknown=true 结案。
    let (_dir2, ag2, auth2, _rt2) = spawn_hold(false).await;
    let send_ag2 = ag2.clone();
    let send_auth2 = auth2.clone();
    let send2 = tokio::spawn(async move {
        send_ag2
            .command(
                "send",
                &json!({
                    "threadId": AUDIT_THREAD_ID, "clientUserMessageId": "slow-2", "prompt": "/slow"
                }),
                &send_auth2,
            )
            .await
    });
    wait_until_active(&ag2, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag2.release())
        .await
        .expect("等待确认不得持有生命周期锁阻塞服务释放");
    let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send2)
        .await
        .expect("连接关闭后等待方应立即唤醒")
        .unwrap()
        .unwrap_err();
    assert!(
        failure
            .downcast_ref::<ApiError>()
            .is_some_and(|e| e.outcome_unknown),
        "ACP 连接真正断开时必须保留 outcome_unknown=true 防止重复发送"
    );
}

#[tokio::test]
async fn audit_send_state_does_not_confirm_placeholders_or_uncertain_queue() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let id = "antigravity-audit";
    let query = |client| json!({"threadId":id,"clientUserMessageId":client});
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.turns[0]["_pendingUserItem"] = json!({"type":"userMessage","clientId":"unwritten"});
        c.turns[0]["items"] = json!([{"type":"reasoning","clientId":"tool"},
            {"type":"userMessage","clientId":"placeholder","remotePendingInput":true}]);
        for key in ["waiting", "inflight", "uncertain"] {
            c.remote_queue.enqueue(query(key), now_ms());
        }
        c.remote_queue.mark_sending("inflight").unwrap();
        c.remote_queue.delivery_failed("uncertain", true, "unknown");
    }
    for key in [
        "turn-1",
        "unwritten",
        "tool",
        "placeholder",
        "inflight",
        "uncertain",
    ] {
        let r = ag.queue_send_state(&query(key)).await.unwrap();
        assert_eq!(r["deliveryState"], "unknown", "{key}");
        assert_eq!(r["confirmed"], false, "{key}");
    }
    let queued = ag.queue_send_state(&query("waiting")).await.unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    assert_eq!(queued["confirmed"], true);
    assert!(queued["queuedMessages"].is_array());
    ag.handle_session_update(id, &json!({"sessionUpdate":"usage_update",
        "_meta":{"antigravity":{"turnUsage":{"inputTokens":20,"cachedReadTokens":0,"outputTokens":3,"totalTokens":23}}}})).await;
    let c = ag.conversation(id).await.unwrap();
    let metrics =
        projection::compute_session_metrics(c.turns.as_arcs(), &Value::Null, "", now_ms());
    assert!(metrics["turnTokens"].is_null());
    assert_eq!(
        ag.queue_send_state(&query("unwritten")).await.unwrap()["confirmed"],
        false
    );
    rt.client.close().await;
}

#[tokio::test]
async fn audit_steering_disconnect_is_unknown_and_not_retryable() {
    // 阶段 0.6 第 2.1 节 / 返工 T12：AGY 会话进程退出（process.exit(0)）即算 CLI 不再拿着本条引导，
    // 且新会话尚未确认过输入也没有模型输出，经两次完整原生核对确认未生效后，退回排队区原位并标“已暂停”
    // （不再自动续发，也不残留在正文中），而非停留在 unknown。
    let (_dir, ag, auth, rt) = audit_fixture("process.exit(0);", true, true).await;
    let result = enqueue_and_steer_default(&ag, &auth).await;
    rt.client.close().await;
    let api_err = result.unwrap_err();
    let api_err = api_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(api_err.status_code(), 409);
    assert!(!api_err.outcome_unknown);
    assert!(api_err.to_string().contains("已暂停"));
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    assert!(c.remote_queue.paused, "未生效引导退回后队列应处于暂停态");
    assert_eq!(c.remote_queue.messages.len(), 1);
    assert_eq!(c.remote_queue.messages[0].id, "queued-1");
    assert_eq!(c.remote_queue.messages[0].state, "paused");
    assert!(c.remote_queue.messages[0].reason.contains("已暂停"));
    assert!(
        c.remote_queue.next_ready().is_none(),
        "退回并标已暂停的引导不得被自动续发"
    );
    assert!(
        c.turns[0]["items"].as_array().unwrap().is_empty(),
        "核实未生效的引导不得残留在正文"
    );
}

#[tokio::test]
async fn audit_pending_steering_does_not_block_stop_or_finish_original_early() {
    let (_dir, ag, auth, rt) = audit_fixture(
        "if(q.method!=='session/prompt')console.log(JSON.stringify({id:q.id,result:{}}));",
        true,
        true,
    )
    .await;
    enqueue_audit_message(
        &ag,
        AUDIT_THREAD_ID,
        json!({"clientUserMessageId": "queued-1", "prompt": "queued"}),
        1,
    )
    .await;
    let service = ag.clone();
    let steering_auth = auth.clone();
    let send = tokio::spawn(async move {
        service
            .command(
                "steerQueued",
                &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
                &steering_auth,
            )
            .await
    });
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            if ag
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .remote_queue
                .messages[0]
                .state
                == "sending"
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    ag.finish_turn(
        "antigravity-audit",
        "turn-1",
        Ok(json!({"stopReason":"end_turn"})),
    )
    .await;
    let active_before_stop = ag.conversation("antigravity-audit").await.unwrap().active();
    let stop = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth),
    )
    .await;
    let released = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.release()).await;
    rt.client.close().await;
    let _ = send.await;
    assert!(
        active_before_stop,
        "原 prompt 返回时引导尚未结束，不能显示空闲"
    );
    assert!(stop.unwrap().is_ok(), "等待引导回执不应占用停止所需会话锁");
    assert!(released.is_ok(), "等待引导回执不应阻塞服务释放");
}

#[tokio::test]
async fn audit_stop_disconnected_or_missing_runtime_preserves_native_state() {
    for remove_runtime in [false, true] {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        seed_queued_and_active_goal(&ag).await;
        rt.client.close().await;
        if remove_runtime {
            ag.runtimes.lock().await.remove("antigravity-audit");
        }
        let result = ag
            .command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
            .await;
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("无法确认任务已停止")
        );
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert!(c.active());
        assert!(!c.stop_requested());
        assert_eq!(c.turns[0]["status"], "inProgress");
        assert!(c.remote_queue.paused);
        assert_eq!(c.remote_queue.messages.len(), 1);
        assert!(!c.remote_queue.messages[0].reason.contains("已停止"));
        assert_eq!(
            c.goal["status"], "active",
            "执行中停止失败不应提前将单轮目标改写为 paused"
        );
        ag.finish_turn(
            "antigravity-audit",
            "turn-1",
            Ok(json!({"stopReason":"end_turn"})),
        )
        .await;
        let ended = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(ended.turns[0]["status"], "completed");
        assert!(ended.goal.is_null(), "本轮结束后自动清空单轮运行态目标");
    }
}

#[tokio::test]
async fn audit_stop_closed_writer_returns_failure_without_marking_cancelled() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let unavailable = Arc::new(ActiveRuntime::standalone(
        AcpClient::test_closed_writer(),
        rt.native_session_id.clone(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    ag.runtimes
        .lock()
        .await
        .insert("antigravity-audit".into(), unavailable);
    rt.client.close().await;
    let failure = ag
        .command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
        .await
        .unwrap_err();
    let api = failure.downcast_ref::<ApiError>().unwrap();
    assert_eq!(api.status_code(), 503);
    assert!(api.message.contains("停止请求发送失败"));
    assert!(
        !api.outcome_unknown,
        "写入队列未接收取消请求时仍可明确返回发送失败"
    );
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert!(c.active());
    assert!(!c.stop_requested());
    assert!(c.turns[0]["completedAt"].is_null());
}

#[tokio::test]
async fn audit_stop_acceptance_waits_for_native_terminal_result() {
    for (stop_reason, expected_status) in [("cancelled", "interrupted"), ("end_turn", "completed")]
    {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let response = ag
            .command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
            .await
            .unwrap();
        assert_eq!(response["stopRequested"], true);
        assert_ne!(response["stopped"], true);
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert!(c.active());
        assert!(c.stop_requested());
        assert_eq!(c.turns[0]["status"], "inProgress");
        ag.finish_turn(
            "antigravity-audit",
            "turn-1",
            Ok(json!({"stopReason":stop_reason})),
        )
        .await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert!(!c.active());
        assert_eq!(c.turns[0]["status"], expected_status);
    }
}

#[tokio::test]
async fn audit_stop_cancels_pending_and_late_permissions_without_touching_next_turn() {
    let script = r#"
            if(!q.method){(globalThis.replies??=[]).push(q);return;}
            console.log(JSON.stringify({id:q.id,result:q.method==="fixture/replies"?(globalThis.replies??[]):{}}));
        "#;
    let (_dir, ag, auth, rt) = audit_fixture(script, true, true).await;
    let perm = |id: &str| permission_request(json!(id), id, "执行命令", "allow", "允许");
    ag.handle_incoming_request(AUDIT_THREAD_ID, &rt, perm("before-stop"))
        .await;
    ag.command("stop", &json!({"threadId": AUDIT_THREAD_ID}), &auth)
        .await
        .unwrap();
    ag.handle_incoming_request(AUDIT_THREAD_ID, &rt, perm("after-stop"))
        .await;
    assert!(ag.requests.lock().await[AUDIT_THREAD_ID].is_empty());
    assert!(ag.conversation(AUDIT_THREAD_ID).await.unwrap().active());
    let replies = rt
        .client
        .request_with_timeout("fixture/replies", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    assert_eq!(replies.as_array().unwrap().len(), 2);
    assert_eq!(replies[0]["id"], "before-stop");
    assert_eq!(replies[1]["id"], "after-stop");
    assert!(
        replies
            .as_array()
            .unwrap()
            .iter()
            .all(|reply| reply["result"]["outcome"]["outcome"] == "cancelled")
    );
    ag.finish_turn(
        AUDIT_THREAD_ID,
        "turn-1",
        Ok(json!({"stopReason":"cancelled"})),
    )
    .await;
    start_audit_turn(&ag, AUDIT_THREAD_ID, "turn-2").await;
    ag.handle_incoming_request(AUDIT_THREAD_ID, &rt, perm("next-turn"))
        .await;
    assert_eq!(ag.requests.lock().await[AUDIT_THREAD_ID].len(), 1);
    rt.client.close().await;
}

#[tokio::test]
async fn audit_stop_failed_permission_reply_keeps_pending_request() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    ag.handle_incoming_request(
        AUDIT_THREAD_ID,
        &rt,
        permission_request(json!("pending"), "pending", "确认", "allow", "允许"),
    )
    .await;
    let unavailable = Arc::new(ActiveRuntime::standalone(
        AcpClient::test_closed_writer(),
        "audit".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    // 写入失败必须属于原问题的连接；不能借另一个 runtime 取消它。
    for pending in ag
        .requests
        .lock()
        .await
        .get_mut("antigravity-audit")
        .unwrap()
        .values_mut()
    {
        pending.runtime = unavailable.clone();
    }
    let lock = ag.lock("antigravity-audit").await;
    let _guard = lock.lock().await;
    let failure = ag
        .cancel_pending_permissions("antigravity-audit", &unavailable)
        .await
        .unwrap_err();
    assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    assert!(ag.conversation("antigravity-audit").await.unwrap().active());
    rt.client.close().await;
}

#[tokio::test]
async fn audit_stop_idle_session_only_pauses_future_dispatch() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    seed_queued_and_active_goal(&ag).await;
    ag.runtimes.lock().await.remove(AUDIT_THREAD_ID);
    rt.client.close().await;
    let response = ag
        .command("stop", &json!({"threadId": AUDIT_THREAD_ID}), &auth)
        .await
        .unwrap();
    assert_eq!(response["stopped"], true);
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    assert!(c.remote_queue.paused);
    assert!(
        c.goal.is_null(),
        "空闲会话停止时应清理残留单轮目标，不伪造 paused"
    );
    assert!(c.turns.is_empty());
}

#[tokio::test]
async fn audit_failed_answer_keeps_request() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    ag.handle_incoming_request(
        AUDIT_THREAD_ID,
        &rt,
        permission_request(json!("rpc-1"), "interaction_1", "选择", "one", "第一项"),
    )
    .await;
    let request_id = ag.requests.lock().await[AUDIT_THREAD_ID]
        .keys()
        .next()
        .unwrap()
        .clone();
    let invalid = ag
        .command(
            "answer",
            &json!({"threadId": AUDIT_THREAD_ID,
            "requestId": request_id, "response": {"answers": {"interaction_1": {"answers": ["not-an-option"]}}}}),
            &auth,
        )
        .await;
    let retained = ag.requests.lock().await[AUDIT_THREAD_ID].contains_key(&request_id);
    rt.client.close().await;
    assert!(invalid.is_err());
    assert!(retained);
}

#[tokio::test]
async fn audit_completion_clears_pending_approval_without_deadlock() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    ag.handle_incoming_request(
        AUDIT_THREAD_ID,
        &rt,
        permission_request(json!("rpc-1"), "tool", "审批", "allow", "允许"),
    )
    .await;
    let finished = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        ag.finish_turn(
            "antigravity-audit",
            "turn-1",
            Ok(json!({"stopReason":"cancelled"})),
        ),
    )
    .await;
    rt.client.close().await;
    assert!(finished.is_ok());
    assert!(ag.requests.lock().await.get("antigravity-audit").is_none());
    assert!(!ag.conversation("antigravity-audit").await.unwrap().active());
}

#[tokio::test]
async fn audit_model_without_thought_option_does_not_inherit_previous_effort() {
    let script = r#"if(q.params.configId==="thought_level"){
            console.log(JSON.stringify({id:q.id,error:{code:-32602,message:"unexpected effort"}}));
        }else{console.log(JSON.stringify({id:q.id,result:{configOptions:[]}}));}"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
    let mut c = ag.conversation("antigravity-audit").await.unwrap();
    let result = Antigravity::apply_acp_options(&rt, &mut c, &json!({"model":"no-thinking"})).await;
    rt.client.close().await;
    assert!(result.is_ok());
    assert_eq!(c.model, "no-thinking");
    assert!(c.effort.is_empty());
}

#[tokio::test]
async fn host_acquire_intent_and_idle_detach_gate_enforce_invariants() {
    // 1) HostAcquireIntent 类型不变量：
    //    - 空闲无后台任务源会话分叉（for_fork(false)）继续复用匹配 HostKey 的共享 Active 宿主；
    //    - 活跃或持挂起后台任务源会话分叉（for_fork(true)）必须走独立附属分叉宿主，
    //      绝不在父会话原宿主中执行 session/fork，且绝不降级原 Active 宿主。
    let fork_idle = HostAcquireIntent::for_fork(false);
    assert!(!fork_idle.create_new());
    assert!(!fork_idle.isolated_auxiliary_host());
    assert_eq!(fork_idle.exclude_native_dirty(), None);
    assert_eq!(fork_idle.avoid_attached_native(), None);

    let fork_busy = HostAcquireIntent::for_fork(true);
    assert!(!fork_busy.create_new());
    assert!(fork_busy.isolated_auxiliary_host());
    assert_eq!(fork_busy.exclude_native_dirty(), None);
    assert_eq!(fork_busy.avoid_attached_native(), None);

    let new_sess = HostAcquireIntent::NewSession;
    assert!(new_sess.create_new());
    assert!(!new_sess.isolated_auxiliary_host());
    assert_eq!(new_sess.exclude_native_dirty(), None);
    assert_eq!(new_sess.avoid_attached_native(), None);

    let resume = HostAcquireIntent::ResumeSession {
        native_id: "nid-1",
        force_fresh: false,
    };
    assert!(!resume.create_new());
    assert!(!resume.isolated_auxiliary_host());
    assert_eq!(resume.exclude_native_dirty(), None);
    assert_eq!(resume.avoid_attached_native(), Some("nid-1"));

    let resume_fresh = HostAcquireIntent::ResumeSession {
        native_id: "nid-1",
        force_fresh: true,
    };
    assert!(!resume_fresh.create_new());
    assert!(!resume_fresh.isolated_auxiliary_host());
    assert_eq!(resume_fresh.exclude_native_dirty(), Some("nid-1"));
    assert_eq!(resume_fresh.avoid_attached_native(), Some("nid-1"));

    // 2) try_detach_idle_runtime 单一门禁：活跃 / 未落定后台命令 / 谓词不匹配均不得摘除，空闲时原子带租约摘除。
    let (_dir, ag, _auth, rt) = audit_fixture(
        r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#,
        false,
        false,
    )
    .await;
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-busy".into());
    }
    assert!(matches!(
        ag.try_detach_idle_runtime(
            tid,
            IdleDetachSpec {
                expected_runtime: Some(&rt),
                protect_unsettled_command: true,
                lease_reason: "test_busy",
            },
            |_| true,
            |_| true,
        )
        .await,
        IdleDetachOutcome::Busy
    ));
    assert!(ag.runtimes.lock().await.contains_key(tid));

    // 恢复为空闲但 runtime_predicate 返回 false 时返回 NotMatched 且不摘除。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = None;
    }
    assert!(matches!(
        ag.try_detach_idle_runtime(
            tid,
            IdleDetachSpec {
                expected_runtime: Some(&rt),
                protect_unsettled_command: true,
                lease_reason: "test_pred_false",
            },
            |_| true,
            |_| false,
        )
        .await,
        IdleDetachOutcome::NotMatched
    ));
    assert!(ag.runtimes.lock().await.contains_key(tid));

    // 空闲且谓词通过时，原子摘除并签发关闭租约。
    let detached = ag
        .try_detach_idle_runtime(
            tid,
            IdleDetachSpec {
                expected_runtime: Some(&rt),
                protect_unsettled_command: true,
                lease_reason: "test_idle_detach",
            },
            |_| true,
            |_| true,
        )
        .await;
    match detached {
        IdleDetachOutcome::Detached {
            runtime,
            closing_lease,
            ..
        } => {
            assert!(Arc::ptr_eq(&runtime, &rt));
            assert!(!ag.runtimes.lock().await.contains_key(tid));
            drop(closing_lease);
            runtime.client.close().await;
        }
        _ => panic!("空闲会话通过门禁后必须返回 Detached"),
    }
}

#[tokio::test]
async fn send_mode_steer_falls_back_silently_on_restricted_states() {
    let (_dir, ag, auth, rt) = audit_fixture(
        r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#,
        false,
        false,
    )
    .await;
    let tid = "antigravity-audit";
    let detail_before = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    assert_eq!(
        detail_before["thread"]["capabilities"]["supportsSteering"],
        json!(rt.supports_steering),
        "detail_authorized() 应透出存活运行时的 supportsSteering 能力"
    );

    // 1) 已知低版本（supports_steering == false）执行中带 sendMode: "steer" 降级入队并附 steeringFallback
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-busy-1".into());
    }
    let mut guard_slot = None;
    let mut lifecycle_slot = None;
    let fallback_old = ag
        .handle_active_send_if_needed(
            tid,
            &json!({"threadId": tid, "prompt": "低版本引导降级", "clientUserMessageId": "agy-fb-1", "sendMode": "steer"}),
            true,
            &mut guard_slot,
            &mut lifecycle_slot,
        )
        .await
        .unwrap()
        .expect("活跃会话应被 handle_active_send_if_needed 接管");
    assert_eq!(fallback_old["queued"], true);
    assert_eq!(fallback_old["steeringFallback"], true);
    assert!(
        fallback_old["steeringFallbackReason"]
            .as_str()
            .unwrap_or("")
            .contains("版本")
    );

    // 2) 压缩进行中：降级入队并附压缩原因
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.compaction = json!({ "state": "running" });
    }
    let fallback_cmp = ag
        .handle_active_send_if_needed(
            tid,
            &json!({"threadId": tid, "prompt": "压缩期引导降级", "clientUserMessageId": "agy-fb-2", "sendMode": "steer"}),
            true,
            &mut guard_slot,
            &mut lifecycle_slot,
        )
        .await
        .unwrap()
        .expect("压缩活跃态应降级入队");
    assert_eq!(fallback_cmp["queued"], true);
    assert_eq!(fallback_cmp["steeringFallback"], true);
    assert!(
        fallback_cmp["steeringFallbackReason"]
            .as_str()
            .unwrap_or("")
            .contains("压缩")
    );

    // 3) 默认 queue 方式不附 steeringFallback
    let normal_queue = ag
        .handle_active_send_if_needed(
            tid,
            &json!({"threadId": tid, "prompt": "普通排队", "clientUserMessageId": "agy-q-1", "sendMode": "queue"}),
            false,
            &mut guard_slot,
            &mut lifecycle_slot,
        )
        .await
        .unwrap()
        .expect("活跃会话普通队列应入队");
    assert_eq!(normal_queue["queued"], true);
    assert!(normal_queue.get("steeringFallback").is_none());

    // 4) P0 回归：unknown 项在原生 turns 查到匹配 clientId 后由 queue_send_state 自动核销防死锁
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        let u = conv
            .remote_queue
            .enqueue_direct(
                json!({"prompt": "核销测试", "clientUserMessageId": "agy-unk-1"}),
                now_ms(),
            )
            .unwrap();
        conv.remote_queue.mark_sending(&u.id).unwrap();
        conv.remote_queue.delivery_failed(&u.id, true, "连接断开");
        conv.turns.push(json!({
            "id": "turn-native-1",
            "status": "completed",
            "items": [{ "id": "u-native-1", "type": "userMessage", "clientId": "agy-unk-1", "text": "核销测试" }]
        }));
    }
    let state = ag
        .queue_send_state(&json!({"threadId": tid, "clientUserMessageId": "agy-unk-1"}))
        .await
        .unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    let after_reconcile = ag.conversation(tid).await.unwrap();
    assert!(
        !after_reconcile
            .remote_queue
            .messages
            .iter()
            .any(|m| m.id == "agy-unk-1"),
        "queue_send_state 查到原生送达证据后必须自动核销残留 unknown 项"
    );

    rt.client.close().await;
}

#[tokio::test]
async fn audit_repeated_stop_force_closes_unresponsive_single_session_turn() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let first = ag
        .command("stop", &json!({"threadId": AUDIT_THREAD_ID}), &auth)
        .await
        .unwrap();
    assert_eq!(first["stopRequested"], true);
    assert_ne!(first["forced"], true);
    assert!(
        rt.client.is_live(),
        "首次停止仅发送取消通知，不提前强关存活 ACP 进程"
    );

    let second = ag
        .command("stop", &json!({"threadId": AUDIT_THREAD_ID}), &auth)
        .await
        .unwrap();
    assert_eq!(second["stopRequested"], true);
    assert_eq!(
        second["forced"], true,
        "同一 inProgress 轮次重复点击停止且原生迟迟不结束时，单会话宿主应在宽限后优雅强关并返回 forced=true"
    );
    assert!(
        !rt.client.is_live(),
        "强制回收后卡死的单会话 ACP 客户端应已关闭"
    );
}

#[tokio::test]
async fn linux_cwd_strips_extended_prefix_and_projectless_create_cleans_up_workspace_on_failure() {
    let wsl_cfg = EnvConfig {
        distribution: "wsl-elves-us".into(),
        user: "elves-test".into(),
        executable: "agy".into(),
    };
    assert_eq!(
        Antigravity::linux_cwd(&wsl_cfg, r"\\?\E:\code\repo")
            .await
            .unwrap(),
        "/mnt/e/code/repo"
    );
    assert_eq!(
        Antigravity::linux_cwd(&wsl_cfg, "//?/D:/work/app")
            .await
            .unwrap(),
        "/mnt/d/work/app"
    );
    assert_eq!(
        Antigravity::linux_cwd(&wsl_cfg, r"\\?\E:\").await.unwrap(),
        "/mnt/e"
    );
    assert_eq!(Antigravity::linux_cwd(&wsl_cfg, "").await.unwrap(), "~");

    let local_cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: if cfg!(windows) {
            r"C:\tools\agy.exe".into()
        } else {
            "/usr/local/bin/agy".into()
        },
    };
    assert_eq!(
        Antigravity::linux_cwd(&local_cfg, r"\\?\E:\code\repo")
            .await
            .unwrap(),
        ""
    );

    // 无项目会话创建在分配 antigravity-workspaces/<uuid> 后若提前失败（/goal pause 返回 400），
    // StandaloneWorkspaceGuard 须自动清理空目录，不遗留孤立占位目录。
    let (dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let err = ag
        .create_in(local_cfg, &json!({"prompt": "/goal pause"}), "", &auth)
        .await
        .unwrap_err();
    rt.client.close().await;
    assert_eq!(
        err.downcast_ref::<ApiError>().unwrap().status_code(),
        400,
        "非法 /goal 控制词应返回 400：{err:#}"
    );
    let ws_root = dir.path().join("antigravity-workspaces");
    let remaining: Vec<_> = if ws_root.exists() {
        std::fs::read_dir(&ws_root)
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    } else {
        Vec::new()
    };
    assert!(
        remaining.is_empty(),
        "无项目会话创建失败后不应残留空隔离目录：{remaining:?}"
    );
}

#[tokio::test]
async fn agy_streaming_push_contract_preserves_ids_isolates_item_and_grows_monotonically() {
    let (_dir, ag, auth, rt) = audit_fixture(
        r#"if(q.method==="session/prompt"){
            const emit = update => console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update}}));
            emit({sessionUpdate:"tool_call",toolCallId:"step-1",kind:"execute",title:"rg",status:"in_progress"});
            emit({sessionUpdate:"tool_call_update",toolCallId:"step-1",status:"completed",rawOutput:"step-1-tool-output"});
            emit({sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"先分析步骤输出"}});
            emit({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"第一段"}});
            emit({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"完整正文"}});
            emit({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"，结束"}});
            console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));
        } else {
            console.log(JSON.stringify({id:q.id,result:{}}));
        }"#,
        false,
        false,
    )
    .await;
    ag.published_events.lock().unwrap().clear();

    ag.command(
        "send",
        &json!({
            "threadId": AUDIT_THREAD_ID,
            "clientUserMessageId": "agy-contract-u1",
            "prompt": "跑一步命令并作答"
        }),
        &auth,
    )
    .await
    .unwrap();
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    rt.client.close().await;

    let events = ag.published_events.lock().unwrap().clone();
    let text_updates: Vec<_> = events
        .iter()
        .filter(|ev| {
            ev["method"] == "item/updated"
                && ev["params"]["item"]["type"] == "agentMessage"
                && ev["params"]["item"]["status"] == "inProgress"
        })
        .collect();
    assert_eq!(
        text_updates.len(),
        3,
        "AGY 应推送 3 次流式 agentMessage item/updated：{events:?}"
    );

    // 断言 ②：每次出字只包含这一条 agentMessage，不含其他步骤与整轮数组。
    for ev in &text_updates {
        let params = &ev["params"];
        assert_eq!(params["threadId"], AUDIT_THREAD_ID);
        assert!(params.get("turns").is_none());
        assert!(params.get("items").is_none());
        assert!(
            !ev.to_string().contains("step-1"),
            "出字事件不得携带过程步骤 step-1：{ev}"
        );
    }

    // 断言 ①：同一段正文从第一个字到 turn/completed 编号不变。
    let streamed_ids: Vec<&str> = text_updates
        .iter()
        .map(|ev| ev["params"]["item"]["id"].as_str().unwrap())
        .collect();
    let first_id = streamed_ids[0];
    assert!(
        streamed_ids.iter().all(|id| *id == first_id),
        "AGY 流式出字编号不得中途变化：{streamed_ids:?}"
    );
    let completed = events
        .iter()
        .find(|ev| ev["method"] == "turn/completed")
        .expect("应推送 turn/completed");
    let final_agent = completed["params"]["turn"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "agentMessage")
        .expect("turn/completed 应包含最终 agentMessage");
    assert_eq!(
        final_agent["id"].as_str(),
        Some(first_id),
        "AGY 流式编号必须与写完后的正式编号一致"
    );

    // 断言 ③：文字只增不减，并与写完后的正文一致。
    let streamed_texts: Vec<&str> = text_updates
        .iter()
        .map(|ev| ev["params"]["item"]["text"].as_str().unwrap())
        .collect();
    assert_eq!(
        streamed_texts,
        vec!["第一段", "第一段完整正文", "第一段完整正文，结束"]
    );
    for pair in streamed_texts.windows(2) {
        assert!(pair[1].starts_with(pair[0]) && pair[1].len() > pair[0].len());
    }
    assert_eq!(final_agent["text"], "第一段完整正文，结束");
}
