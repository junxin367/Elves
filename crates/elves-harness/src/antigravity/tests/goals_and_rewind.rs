//! Antigravity 原生 Goal、末消息编辑与外部 Rewind 回退同步测试。

use super::super::*;
use super::helpers::*;

#[tokio::test]
async fn antigravity_native_goal_plan_a_passthrough_lifecycle_and_guardrails() {
    let script = r#"
            if(q.method==="session/prompt"){
                (globalThis.prompts??=[]).push(q.params.prompt);
                if(globalThis.holdPrompt){
                    globalThis.heldId=q.id;
                    return;
                }
                console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));
                return;
            }
            if(q.method==="fixture/release"&&globalThis.heldId){
                console.log(JSON.stringify({id:globalThis.heldId,result:{stopReason:"end_turn"}}));
                globalThis.heldId=null;
                console.log(JSON.stringify({id:q.id,result:{ok:true}}));
                return;
            }
            if(q.method==="fixture/hold"){
                globalThis.holdPrompt=!!q.params.hold;
                console.log(JSON.stringify({id:q.id,result:{ok:true}}));
                return;
            }
            console.log(JSON.stringify({id:q.id,result:{prompts:globalThis.prompts??[]}}));
        "#;
    let (dir, ag, auth, rt) = audit_fixture(script, false, true).await;

    // 1. 能力探测：ACP 未宣告原生 /goal 时关闭能力并拒绝 setGoal。
    ag.handle_session_update(
        "antigravity-audit",
        &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                { "name": "compact", "description": "Compact the conversation now." }
            ]
        }),
    )
    .await;
    let initial_view = ag
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .view(false, "audit", None, None);
    assert_eq!(initial_view["capabilities"]["goalComposer"], false);
    assert_eq!(initial_view["capabilities"]["goalPause"], false);
    assert_eq!(initial_view["capabilities"]["goalResume"], false);
    assert_eq!(initial_view["capabilities"]["goalClear"], false);
    assert_eq!(initial_view["capabilities"]["goalEdit"], false);
    let rejected = ag
        .command(
            "setGoal",
            &json!({
                "threadId": "antigravity-audit",
                "goalMode": true,
                "prompt": "修好所有单测",
            }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        rejected.downcast_ref::<ApiError>().unwrap().status_code(),
        409
    );

    // 2. 重名冲突校验：存在 2 条同名 goal 时不启用原生 goal；唯一原生 goal 才启用。
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [
            { "name": "goal", "description": "Run until the specified goal is completely finished." },
            { "name": "goal", "description": "User custom goal skill" }
        ]
    })).await;
    assert_eq!(
        ag.conversation("antigravity-audit")
            .await
            .unwrap()
            .view(false, "audit", None, None)["capabilities"]["goalComposer"],
        false,
        "存在同名自定义 goal 命令时应关闭原生目标以避免冲突"
    );
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [
            { "name": "goal", "description": "Run until the specified goal is completely finished." },
            { "name": "compact", "description": "Compact the conversation now." }
        ]
    })).await;
    let enabled_view = ag
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .view(false, "audit", None, None);
    assert_eq!(enabled_view["capabilities"]["goalComposer"], true);
    assert_eq!(enabled_view["capabilities"]["goalPause"], false);
    assert_eq!(enabled_view["capabilities"]["goalResume"], false);
    assert_eq!(enabled_view["capabilities"]["goalClear"], false);
    assert_eq!(enabled_view["capabilities"]["goalEdit"], false);

    // 3. 非法 /goal 控制子命令防呆拦截（send / setGoal 均拦截，且不误伤 /goals）。
    for bad in [
        "/goal",
        "/goal clear",
        "/goal PAUSE",
        "/goal resume",
        "/goal edit",
    ] {
        let err = ag
            .command(
                "send",
                &json!({
                    "threadId": "antigravity-audit",
                    "prompt": bad,
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<ApiError>().unwrap().status_code(),
            400,
            "send 应拦截 {bad}"
        );
    }
    for bad_arg in ["", "clear", "pause", "resume", "edit", "/goal clear"] {
        let err = ag
            .command(
                "setGoal",
                &json!({
                    "threadId": "antigravity-audit",
                    "goalMode": true,
                    "prompt": bad_arg,
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<ApiError>().unwrap().status_code(),
            400,
            "setGoal 应拦截 {bad_arg}"
        );
    }
    // updateGoal 一律返回 409 拒绝。
    for op in ["edit", "pause", "resume", "delete"] {
        let err = ag
            .command(
                "updateGoal",
                &json!({
                    "threadId": "antigravity-audit",
                    "objective": "修好所有单测",
                    "expectedCreatedAt": 1,
                    "expectedObjective": "修好所有单测",
                    "expectedStatus": "active",
                    "operation": op,
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<ApiError>().unwrap().status_code(),
            409,
            "updateGoal({op}) 应拒绝"
        );
    }

    // 4. 合法 setGoal：原文透传 `/goal <objective>`，运行中挂单轮只读目标，本轮结束后自动清空且不自动续跑。
    rt.client
        .request_with_timeout(
            "fixture/hold",
            json!({"hold":true}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    let ag_set = ag.clone();
    let auth_set = auth.clone();
    let set_task = tokio::spawn(async move {
        ag_set
            .command(
                "setGoal",
                &json!({
                    "threadId": "antigravity-audit",
                    "goalMode": true,
                    "prompt": "修好所有单测",
                }),
                &auth_set,
            )
            .await
    });
    wait_until_active(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    ag.confirm_active_turn_message("antigravity-audit", "first_event")
        .await;
    let set_res = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, set_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(set_res["goal"]["objective"], "修好所有单测");
    assert_eq!(set_res["goal"]["status"], "active");
    assert_eq!(set_res["goal"]["source"], "antigravity");
    assert!(
        set_res["goal"].get("iterations").is_none(),
        "不得编造宿主 iterations"
    );
    assert_eq!(set_res["goalSubmission"]["action"], "setGoal");
    assert_eq!(set_res["goalSubmission"]["goalSet"], "succeeded");

    let running = ag.conversation("antigravity-audit").await.unwrap();
    let running_view = running.view(false, "audit", None, None);
    assert_eq!(running_view["goal"]["objective"], "修好所有单测");
    assert_eq!(running_view["goal"]["status"], "active");

    rt.client
        .request_with_timeout("fixture/release", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    let ended = ag.conversation("antigravity-audit").await.unwrap();
    assert!(ended.goal.is_null(), "本轮结束后单轮目标必须自动清除");
    assert!(ended.view(false, "audit", None, None)["goal"].is_null());

    // 5. drain_queues 绝不自动续跑 goal；确认发给 ACP 的是原生 `/goal 修好所有单测` 而非 [GOAL_COMPLETE]。
    ag.drain_queues().await;
    let recorded = rt
        .client
        .request_with_timeout("fixture/prompts", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    let prompts = recorded["prompts"].as_array().unwrap();
    assert_eq!(prompts.len(), 1, "不得触发宿主多轮自动续跑");
    assert_eq!(prompts[0][0]["text"], "/goal 修好所有单测");

    // 6. 普通斜杠技能 `/goals` 不应被误拦。
    rt.client
        .request_with_timeout(
            "fixture/hold",
            json!({"hold":false}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    let slash_ok = ag
        .command(
            "send",
            &json!({
                "threadId": "antigravity-audit",
                "prompt": "/goals 列出目标清单",
            }),
            &auth,
        )
        .await;
    assert!(slash_ok.is_ok(), "/goals 自定义技能不应被 /goal 护栏误拦");
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;

    // 7. 服务重启恢复时清空历史残留 goal（不恢复为假 paused）。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.goal = json!({"status":"active","objective":"legacy"});
        ag.persist_locked(&mut saved, None).await.unwrap();
    }
    rt.client.close().await;
    let reopened = Antigravity::open_for_test(dir.path()).unwrap();
    assert!(
        reopened
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .goal
            .is_null()
    );
}

#[tokio::test]
async fn antigravity_native_goal_edge_cases_race_cwd_isolation_and_attachments() {
    let script = r#"
            const prompts = (globalThis.prompts ??= []);
            if (q.method === "fixture/prompts") {
                console.log(JSON.stringify({ id: q.id, result: { prompts } }));
                return;
            }
            if (q.method === "session/prompt") {
                prompts.push(q.params?.prompt ?? []);
                // 立即返回 end_turn，复现“极快完成轮次”场景。
                console.log(JSON.stringify({ id: q.id, result: { stopReason: "end_turn" } }));
                return;
            }
            console.log(JSON.stringify({ id: q.id, result: {} }));
        "#;
    let (_dir, ag, auth, rt) = audit_fixture(script, false, true).await;

    // 1. 静态模型归一化不再硬编码 goal: true；has_native_goal_command 兼容前导 `/` 且识别重名冲突。
    assert_eq!(
        projection::normalize_models_from_setup(&json!({}))["nativeCapabilities"]["goal"],
        false
    );
    assert!(projection::has_native_goal_command(&[
        json!({ "name": "/goal", "description": "Native goal" }),
        json!({ "name": "/compact", "description": "Compact" }),
    ]));
    assert!(!projection::has_native_goal_command(&[
        json!({ "name": "/goal", "description": "Native goal" }),
        json!({ "name": "goal", "description": "Custom skill" }),
    ]));
    let normalized_cmds = projection::normalize_available_commands(&[
        json!({ "name": "/goal" }),
        json!({ "name": "/compact" }),
        json!({ "name": "/review", "description": "Code review" }),
    ]);
    assert_eq!(normalized_cmds.len(), 1);
    assert_eq!(normalized_cmds[0]["name"], "review");

    // 2. 按 (instance_id, cwd) 隔离命令缓存；空命令列表清旧缓存；未收到能力帧仅短退避不固化 300s。
    let cfg = ag.conversation("antigravity-audit").await.unwrap().config;
    let inst = cfg.instance_id();
    {
        let mut map = ag.command_catalogs.lock().await;
        map.insert(
            (
                inst.clone(),
                Antigravity::command_catalog_cwd_key(&cfg, r"E:\proj-a"),
            ),
            CachedCommands {
                at: Instant::now(),
                commands: vec![json!({"name": "lint"})],
                supports_native_goal: Some(true),
            },
        );
        map.insert(
            (
                inst.clone(),
                Antigravity::command_catalog_cwd_key(&cfg, r"E:\proj-b"),
            ),
            CachedCommands {
                at: Instant::now(),
                commands: vec![],
                supports_native_goal: Some(false),
            },
        );
    }
    assert_eq!(ag.cached_goal_support(&cfg, r"E:\proj-a").await, Some(true));
    assert_eq!(
        ag.cached_goal_support(&cfg, r"E:\proj-b").await,
        Some(false)
    );
    assert_eq!(ag.cached_goal_support(&cfg, r"E:\proj-c").await, None);
    let timed_out_old = CachedCommands {
        at: Instant::now() - Duration::from_secs(20),
        commands: vec![],
        supports_native_goal: None,
    };
    assert!(
        !timed_out_old.is_fresh(),
        "超时未收到能力帧不得固化 300s 假阴性"
    );
    let confirmed_old = CachedCommands {
        at: Instant::now() - Duration::from_secs(20),
        commands: vec![],
        supports_native_goal: Some(false),
    };
    assert!(
        confirmed_old.is_fresh(),
        "明确观测到的 false 在 CATALOG_TTL 内有效"
    );

    // 实时 available_commands_update 触发能力变化通知，且空列表覆盖旧命令缓存。
    ag.published_events.lock().unwrap().clear();
    ag.handle_session_update(
        "antigravity-audit",
        &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                { "name": "/goal", "description": "Native goal" },
                { "name": "deploy", "description": "Deploy" }
            ]
        }),
    )
    .await;
    {
        let events = ag.published_events.lock().unwrap();
        assert!(
            events
                .iter()
                .any(|ev| ev["method"] == "thread/settings/updated"
                    && ev["params"]["nativeCapabilities"]["goal"] == true),
            "能力首次确认应通知前端刷新"
        );
    }
    let conv_cwd = ag.conversation("antigravity-audit").await.unwrap().cwd;
    let conv_key = (
        inst.clone(),
        Antigravity::command_catalog_cwd_key(&cfg, &conv_cwd),
    );
    assert_eq!(
        ag.command_catalogs
            .lock()
            .await
            .get(&conv_key)
            .unwrap()
            .commands
            .len(),
        1
    );
    ag.handle_session_update(
        "antigravity-audit",
        &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": []
        }),
    )
    .await;
    assert!(
        ag.command_catalogs
            .lock()
            .await
            .get(&conv_key)
            .unwrap()
            .commands
            .is_empty(),
        "空命令列表必须清空旧缓存命令"
    );
    // 恢复支持原生 goal 供后续测试使用。
    ag.handle_session_update(
        "antigravity-audit",
        &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [{ "name": "goal", "description": "Native goal" }]
        }),
    )
    .await;

    // 3. 带图片/文件附件的非法 /goal 控制子命令不得穿透（send / setGoal / editQueued / deliver_queued）。
    let tiny_png_owned = test_png_data_url();
    let tiny_png = tiny_png_owned.as_str();
    for (label, action, body) in [
        (
            "send 带图 /goal clear",
            "send",
            json!({
                "threadId": AUDIT_THREAD_ID,
                "prompt": "/goal clear",
                "images": [{ "dataUrl": tiny_png }]
            }),
        ),
        (
            "setGoal 带图 /goal pause",
            "setGoal",
            json!({
                "threadId": AUDIT_THREAD_ID,
                "goalMode": true,
                "prompt": "/goal pause",
                "images": [{ "dataUrl": tiny_png }]
            }),
        ),
        (
            "editQueued 带图 /goal resume",
            "editQueued",
            json!({
                "threadId": AUDIT_THREAD_ID,
                "editId": "edit-1",
                "prompt": "/goal resume",
                "images": [{ "dataUrl": tiny_png }]
            }),
        ),
    ] {
        let err = ag.command(action, &body, &auth).await.unwrap_err();
        assert_api_status(&err, 400, label);
    }

    // 带图片发送合法 `/goal <objective>` 仍能正确识别为 Set。
    assert_eq!(
        parse_antigravity_goal_prompt(&json!({
            "prompt": "/goal 修好样式",
            "images": [{ "dataUrl": tiny_png }]
        })),
        Some(AgyGoalCommand::Set("修好样式".into()))
    );
    // 模拟遗留队列中存在 `/goal clear`：deliver_queued 无论空闲或引导均须拦截。
    let legacy_msg = {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.remote_queue.enqueue(
            json!({
                "prompt": "/goal clear",
                "images": [{ "dataUrl": tiny_png }]
            }),
            now_ms(),
        )
    };
    let lifecycle = ag.lifecycle_gate.read().await;
    let lock = ag.lock("antigravity-audit").await.lock_owned().await;
    let queued_err = ag
        .deliver_queued("antigravity-audit", legacy_msg, true, lock, lifecycle)
        .await
        .unwrap_err();
    assert_eq!(
        queued_err.downcast_ref::<ApiError>().unwrap().status_code(),
        400
    );

    // 4. 极快完成轮次竞态回归：thread/goal/updated 必须严格早于 thread/goal/cleared，且不会复活已结束的目标条。
    ag.published_events.lock().unwrap().clear();
    let set_res = ag
        .command(
            "setGoal",
            &json!({
                "threadId": "antigravity-audit",
                "goalMode": true,
                "prompt": "快速完成目标",
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(set_res["goalSubmission"]["goalSet"], "succeeded");
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    assert!(
        ag.conversation("antigravity-audit")
            .await
            .unwrap()
            .goal
            .is_null()
    );
    {
        let events = ag.published_events.lock().unwrap();
        let updated_idx = events
            .iter()
            .position(|e| e["method"] == "thread/goal/updated")
            .expect("应发布 thread/goal/updated");
        let cleared_idx = events
            .iter()
            .position(|e| e["method"] == "thread/goal/cleared")
            .expect("应发布 thread/goal/cleared");
        assert!(
            updated_idx < cleared_idx,
            "thread/goal/updated ({updated_idx}) 必须严格早于 thread/goal/cleared ({cleared_idx})"
        );
        assert!(
            !events[cleared_idx + 1..]
                .iter()
                .any(|e| e["method"] == "thread/goal/updated"),
            "cleared 之后不得再补发 thread/goal/updated 复活目标条"
        );
    }

    // 5. 前导空白手打 `/goal` 派发给 ACP 时必须剥离前导空白，且定时消息前置校验一致拦截非法控制子命令。
    let leading_ws_res = ag
        .command(
            "send",
            &json!({
                "threadId": "antigravity-audit",
                "prompt": "   /goal 清理前导空格目标",
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(leading_ws_res["confirmed"], true);
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    let recorded = rt
        .client
        .request_with_timeout("fixture/prompts", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    let last_prompt = recorded["prompts"].as_array().unwrap().last().unwrap()[0]["text"]
        .as_str()
        .unwrap();
    assert_eq!(last_prompt, "/goal 清理前导空格目标");

    for bad in [
        "/goal",
        "  /goal clear",
        "/goal PAUSE",
        "/goal resume",
        "/goal edit",
    ] {
        assert_eq!(
            validate_goal_control_payload(
                &json!({ "prompt": bad, "images": [{ "dataUrl": tiny_png }] })
            )
            .unwrap_err()
            .status_code(),
            400
        );
    }
    assert!(validate_goal_control_payload(&json!({ "prompt": "/goal 修好测试" })).is_ok());
    assert!(validate_goal_control_payload(&json!({ "prompt": "/goals 列出清单" })).is_ok());
    rt.client.close().await;
}

#[tokio::test]
async fn antigravity_last_message_edit_via_rewind_enforces_gates_and_handles_both_outcomes() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    // 构造真实可启动的伪 ACP CLI 垫片，验证 editMessage 关闭旧连接后重新起进程执行 session/resume 与 session/new。
    let fake_exe = write_fake_node_wrapper(
        fake_gemini.path(),
        "fake-agy",
        r#"const readline=require('readline');
let n=0;
const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
rl.on('line',line=>{
  if(!line.trim())return;
  const q=JSON.parse(line);
  if(q.method==='initialize'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{
      protocolVersion:1,
      agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}},promptCapabilities:{image:true}}
    }}));
  }else if(q.method==='session/resume'||q.method==='session/load'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{sessionId:q.params.sessionId}}));
  }else if(q.method==='session/new'){
    n+=1;
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{sessionId:'native-new-after-rewind-'+n}}));
  }else if(q.method==='session/prompt'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
  }else if(q.id!==undefined){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{}}));
  }
});
"#,
    );
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .config
            .executable = fake_exe.to_string_lossy().into_owned();
    }
    let old_native_id = ag
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .native_id;
    let tiny_png_owned = test_png_data_url();
    let tiny_png = tiny_png_owned.as_str();
    let logs_dir = transcript_logs_dir(fake_gemini.path(), &old_native_id);
    write_jsonl_rows(
        &logs_dir.join("transcript_full.jsonl"),
        &[
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T00:50:00Z", "content": "<USER_REQUEST>\nturn1\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T00:50:02Z", "content": "ok1"
            }),
            json!({
                "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T00:51:00Z", "content": "<USER_REQUEST>\nturn2\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T00:51:02Z", "content": "ok2"
            }),
        ],
    );

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.turns = vec![
            json!({
                "id": "turn-1", "status": "completed",
                "items": [{"id": "user-1", "type": "userMessage", "content": [{"type": "text", "text": "turn1"}]}]
            }),
            json!({
                "id": "turn-2", "status": "completed",
                "items": [{"id": "user-2", "type": "userMessage", "content": [
                    {"type": "text", "text": "turn2"},
                    {"type": "image", "url": tiny_png}
                ]}]
            }),
        ].into();
        c.edit_history_head = "agy-head-2".into();
    }

    // 1. 仅最后一条已正常完成消息标记 editable: true，较早轮次与异常/未落盘/继承轮次均不可编辑。
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let view = c.view(false, "audit", None, None);
    assert_eq!(view["capabilities"]["messageEdit"], true);
    assert_eq!(view["capabilities"]["messageEditHistory"], true);
    assert_eq!(view["capabilities"]["messageEditRevertsFiles"], true);
    assert_eq!(view["capabilities"]["messageEditModelSettings"], true);
    assert_eq!(view["messageEditReady"], true);
    assert_eq!(view["editableMessage"]["turnId"], "turn-2");
    assert_eq!(view["editableMessage"]["messageId"], "user-2");
    assert_eq!(
        c.displayed_turn(&c.turns[0])["items"][0]["messageMetadata"]["editable"],
        true,
        "2 轮会话在 ROWS=40 末页 7 轮窗口内，首轮同样可编辑"
    );
    assert_eq!(
        c.displayed_turn(&c.turns[1])["items"][0]["messageMetadata"]["editable"],
        true
    );
    assert_eq!(
        c.displayed_turn_with_edit(&c.turns[1], false)["items"][0]["messageMetadata"]["editable"],
        false
    );
    // 存在等待审批时 messageEditReady 必须为 false。
    assert_eq!(c.view(true, "audit", None, None)["messageEditReady"], false);
    // 失败/服务重启补记的中断/未落盘/历史继承轮次一律禁止进入 /rewind 编辑，防止误回退上一轮。
    // 用户点“停止”后原生确认取消、无 error 的 interrupted 末轮可编辑（AGY-003），见 `editable_last_message_allows_native_cancelled_last_turn`。
    for bad_turn in [
        json!({"id":"t-fail","status":"failed","items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-int","status":"interrupted","error":{"source":"antigravity","statusCodeSource":"localFallback","message":"服务曾重启，请核对上下文后继续；未自动重发消息"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-err","status":"completed","error":{"message":"boom"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-pend","status":"completed","_pendingUserItem":{"id":"u"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-cnt","status":"completed","_pendingPrompts":1,"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-inh","status":"completed","_agyInheritedHistory":true,"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
    ] {
        let mut probe = c.clone();
        probe.turns = vec![bad_turn].into();
        assert!(probe.editable_last_message().is_none());
    }

    // 2. 缺省/过期 historyHead 及尝试编辑第一条（非最后一条）消息必须在触发 /rewind 前直接被拒，且不关闭现有 ACP 连接。
    let rewind_calls = Arc::new(AtomicU64::new(0));
    let seen_expected_texts = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let calls_for_hook = rewind_calls.clone();
    let texts_for_hook = seen_expected_texts.clone();
    *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, expected_text| {
        calls_for_hook.fetch_add(1, Ordering::SeqCst);
        texts_for_hook
            .lock()
            .unwrap()
            .push(expected_text.to_owned());
        Ok(rewind_tui::RewindOutcome::RewoundInPlace)
    }));
    let err_missing_head = ag.command("editMessage", &json!({
        "threadId": "antigravity-audit", "turnId": "turn-2", "messageId": "user-2", "prompt": "edited-no-head"
    }), &auth).await.unwrap_err();
    assert!(err_missing_head.to_string().contains("会话历史已变化"));
    // 构造超出 MAX_EDITABLE_TURNS（7）窗口的 8 轮临时检查：第 0 轮须标 editable=false，第 1..=7 轮均须可编辑；
    // 且 8 轮会话直接对第 0 轮发起 editMessage 必须在触发 /rewind 前返回 409 且不关闭现有 ACP 连接。
    {
        let mut probe8 = c.clone();
        let eight_turns: Vec<Value> = (1..=8)
            .map(|n| {
                json!({
                    "id": format!("t-{n}"),
                    "status": "completed",
                    "items": [{ "id": format!("u-{n}"), "type": "userMessage", "content": [{ "type": "text", "text": format!("msg {n}") }] }]
                })
            })
            .collect();
        probe8.turns = eight_turns.into();
        assert_eq!(
            probe8.displayed_turn(&probe8.turns[0])["items"][0]["messageMetadata"]["editable"],
            false,
            "超出最近 7 轮窗口的历史轮次必须保持不可编辑"
        );
        for idx in 1..8 {
            assert_eq!(
                probe8.displayed_turn(&probe8.turns[idx])["items"][0]["messageMetadata"]["editable"],
                true,
                "第 {} 轮处于最近 7 轮窗口内，必须允许编辑",
                idx + 1
            );
        }
        // 验证纯压缩轮次不计入 expected_offset，且前后邻域指纹正确跳过压缩轮。
        let mut with_compact = probe8.clone();
        with_compact.turns = vec![
            json!({ "id": "t-1", "status": "completed", "items": [{ "id": "u-1", "type": "userMessage", "content": [{ "type": "text", "text": "alpha" }] }] }),
            json!({ "id": "agy-compact-turn-1", "status": "completed", "items": [{ "id": "c-1", "type": "contextCompaction" }] }),
            json!({ "id": "t-2", "status": "completed", "items": [{ "id": "u-2", "type": "userMessage", "content": [{ "type": "text", "text": "beta" }] }] }),
        ]
        .into();
        let spec = with_compact.build_rewind_target_spec(0, "alpha");
        assert_eq!(
            spec.expected_offset, 2,
            "预期偏移量不得把纯压缩轮计入用户消息数"
        );
        assert!(spec.older_neighbor.is_none());
        assert!(spec.newer_neighbor.is_some());
    }
    let orig_turns_snapshot = ag
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .turns
        .clone();
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        let mut extra = vec![
            json!({ "id": "turn-old", "status": "completed", "items": [{ "id": "user-old", "type": "userMessage", "content": [{ "type": "text", "text": "old" }] }] }),
        ];
        for n in 2..=7 {
            extra.push(json!({
                "id": format!("turn-pad-{n}"),
                "status": "completed",
                "items": [{ "id": format!("user-pad-{n}"), "type": "userMessage", "content": [{ "type": "text", "text": format!("pad-{n}") }] }]
            }));
        }
        extra.extend(orig_turns_snapshot.iter().cloned());
        conv.turns = extra.into();
    }
    let err_too_old = ag
        .command(
            "editMessage",
            &json!({
                "threadId": "antigravity-audit", "turnId": "turn-old", "messageId": "user-old",
                "historyHead": "agy-head-2", "prompt": "edited-old"
            }),
            &auth,
        )
        .await
        .unwrap_err();
    assert!(err_too_old.to_string().contains("仅支持编辑最近 7 条消息"));
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .turns = orig_turns_snapshot;
    }
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);
    assert!(
        ag.runtimes
            .lock()
            .await
            .get("antigravity-audit")
            .is_some_and(|cur| Arc::ptr_eq(cur, &rt))
    );

    // 2.5 实例运行态 supports_image == false 时，带图末条消息必须在触发 `/rewind` 前被预检拦截。
    let err_no_image = ag
        .command(
            "editMessage",
            &json!({
                "threadId": "antigravity-audit",
                "turnId": "turn-2",
                "messageId": "user-2",
                "historyHead": "agy-head-2",
                "prompt": "edited-2-no-image-cap"
            }),
            &auth,
        )
        .await
        .unwrap_err();
    assert!(err_no_image.to_string().contains("图片"));
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);
    // 替换为支持图片输入的空闲运行态继续验证多轮原位回退。
    ag.runtimes.lock().await.insert(
        "antigravity-audit".into(),
        Arc::new(ActiveRuntime::standalone(
            rt.client.clone(),
            rt.native_session_id.clone(),
            rt.receipt_source.clone(),
            rt.initialize_result.clone(),
            true,
            rt.supports_steering,
            rt.dangerously_skip_permissions,
        )),
    );

    // 3. 多轮原位回退（RewoundInPlace）：同时验证存在已暂停排队消息时仍可编辑，回退后保留旧暂停项不被自动续发且解除整队 paused，
    //    并同步清理被截断轮次（turn-2）的 confirmed_input_steps 与 pending_steering_records，保留仍在 turns 中的记录（T3）。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.confirmed_input_steps.insert("user-1".into(), 2);
        conv.confirmed_input_steps.insert("user-2".into(), 6);
        conv.pending_steering_records.insert(
            "turn-2-steer-dropped".into(),
            PendingSteeringRecord {
                item_id: "turn-2-steer-dropped".into(),
                turn_id: "turn-2".into(),
                message_id: "dropped".into(),
                payload: json!({"prompt": "dropped"}),
                compact: false,
                queued_created_at: 1000,
                dispatched_at_ms: 1000,
                before_ids: Vec::new(),
                after_ids: Vec::new(),
                direct: false,
                expected_text: Some("dropped".into()),
                media_count: 0,
                injected_side_boundary: false,
            },
        );
        conv.remote_queue.enqueue(
            json!({ "prompt": "queued-after-stop", "clientUserMessageId": "agy-paused-keep" }),
            1000,
        );
        conv.remote_queue.pause("收到停止请求，队列已暂停");
    }
    let view_with_paused = ag
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .view(false, "audit", None, None);
    assert_eq!(
        view_with_paused["messageEditReady"], true,
        "存在已暂停排队消息时仍须开放末条编辑（与 Claude 一致）"
    );
    assert_eq!(view_with_paused["editableMessage"]["turnId"], "turn-2");
    ag.published_events.lock().unwrap().clear();
    let res_in_place = ag
        .command(
            "editMessage",
            &json!({
                "threadId": "antigravity-audit",
                "turnId": "turn-2",
                "messageId": "user-2",
                "historyHead": "agy-head-2",
                "prompt": "edited-2"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(res_in_place["edited"], true);
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 1);
    assert_eq!(seen_expected_texts.lock().unwrap().as_slice(), ["turn2"]);
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    let after_in_place = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(
        after_in_place.native_id, old_native_id,
        "多轮原位回退应继续复用原 native_id"
    );
    assert_ne!(
        after_in_place.edit_history_head, "agy-head-2",
        "重发后 historyHead 必须更新为唯一标识"
    );
    assert!(
        after_in_place.rewound_transcript_len.is_some(),
        "转录文件未增长前 finish_turn 不得提前清除 rewound_transcript_len"
    );
    assert_eq!(
        after_in_place.turns.len(),
        2,
        "原 turn-1 保留 + 编辑后新 turn-2"
    );
    assert_eq!(after_in_place.turns[0]["id"], "turn-1");
    assert_ne!(after_in_place.turns[1]["id"], "turn-2");
    assert_eq!(
        after_in_place.confirmed_input_steps.get("user-1"),
        Some(&2),
        "T3：原位回退必须保留仍在 turns 中的 user-1 步号"
    );
    assert!(
        !after_in_place.confirmed_input_steps.contains_key("user-2"),
        "T3：原位回退必须清理被截断轮次的 confirmed_input_steps"
    );
    assert!(
        !after_in_place
            .pending_steering_records
            .contains_key("turn-2-steer-dropped"),
        "T3：原位回退必须清理被截断轮次的 pending_steering_records"
    );
    assert!(
        !after_in_place.remote_queue.paused,
        "编辑重发启动新轮次后须解除整队 paused，同时保持原暂停消息固化为 paused"
    );
    assert_eq!(after_in_place.remote_queue.messages.len(), 1);
    assert_eq!(
        after_in_place.remote_queue.messages[0].id,
        "agy-paused-keep"
    );
    assert_eq!(after_in_place.remote_queue.messages[0].state, "paused");
    assert!(
        after_in_place.remote_queue.next_ready().is_none(),
        "旧暂停排队消息在编辑重发完成后不得被自动续发"
    );
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .remote_queue
            .messages
            .clear();
    }
    let new_user_content = after_in_place.turns[1]["items"][0]["content"]
        .as_array()
        .unwrap();
    assert!(
        new_user_content
            .iter()
            .any(|p| p["type"] == "text" && p["text"] == "edited-2")
    );
    assert!(
        new_user_content
            .iter()
            .any(|p| p["type"] == "image" && p["url"] == tiny_png),
        "编辑必须保留原消息附带图片"
    );
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "remote/threadReverted"),
        "回退后必须广播 remote/threadReverted"
    );
    // 验证 rewound_transcript_len 保护：在文件未增长时，sync_local_transcript_if_available 与 session_metrics 均不得把旧磁盘尾部补回。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.turns.truncate(1);
        conv.rewound_transcript_len = Some(
            std::fs::metadata(logs_dir.join("transcript_full.jsonl"))
                .unwrap()
                .len(),
        );
        conv.local_transcript_len = 0;
    }
    assert!(
        !ag.sync_local_transcript_if_available("antigravity-audit")
            .await
    );
    assert_eq!(
        ag.conversation("antigravity-audit")
            .await
            .unwrap()
            .turns
            .len(),
        1
    );
    let metrics_while_rewound = ag.session_metrics("antigravity-audit").await.unwrap();
    assert!(
        metrics_while_rewound["totalTokens"].is_null(),
        "rewound 水位未突破前轮询指标不得读回旧尾部用量"
    );

    // 4. 单轮清空回退（ClearedToNewSession）：先落盘旧 native_id 到 superseded_native_ids 并清空状态，再新建原生会话接续。
    let sole_conv = ag.conversation("antigravity-audit").await.unwrap();
    let sole_turn_id = sole_conv.turns[0]["id"].as_str().unwrap().to_owned();
    let sole_msg_id = sole_conv.turns[0]["items"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let sole_head = sole_conv.edit_history_head.clone();
    let calls_for_single = rewind_calls.clone();
    let texts_for_single = seen_expected_texts.clone();
    *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, expected_text| {
        calls_for_single.fetch_add(1, Ordering::SeqCst);
        texts_for_single
            .lock()
            .unwrap()
            .push(expected_text.to_owned());
        Ok(rewind_tui::RewindOutcome::ClearedToNewSession)
    }));
    let res_single = ag
        .command(
            "editMessage",
            &json!({
                "threadId": "antigravity-audit",
                "turnId": sole_turn_id,
                "messageId": sole_msg_id,
                "historyHead": sole_head,
                "prompt": "edited-sole"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(res_single["edited"], true);
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        seen_expected_texts.lock().unwrap().as_slice(),
        ["turn2", "turn1"]
    );
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    let after_single = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(after_single.id, "antigravity-audit");
    assert_eq!(after_single.native_id, "native-new-after-rewind-1");
    assert!(
        !after_single.confirmed_input_steps.contains_key("user-1"),
        "T3：单轮清空重建新会话必须清空旧 confirmed_input_steps"
    );
    assert!(
        after_single.pending_steering_records.is_empty(),
        "T3：单轮清空重建新会话必须清空旧 pending_steering_records"
    );
    assert!(
        after_single
            .superseded_native_ids
            .iter()
            .any(|s| s == &old_native_id)
    );
    assert_eq!(after_single.turns.len(), 1);
    assert_eq!(
        after_single.turns[0]["items"][0]["content"][0]["text"],
        "edited-sole"
    );
    // superseded_native_ids 中的旧原生 ID 不得被历史发现重新导入。
    {
        let mut saved = ag.saved.lock().await;
        let (cfg_clone, cwd_clone) = {
            let conv = saved.conversations.get("antigravity-audit").unwrap();
            (conv.config.clone(), conv.cwd.clone())
        };
        let imported = Antigravity::merge_discovered_session(
            &mut saved,
            &cfg_clone,
            &json!({"sessionId": old_native_id, "cwd": cwd_clone}),
            &json!({"projects": []}),
        );
        assert!(
            !imported,
            "superseded_native_ids 中的旧原生 ID 不得被历史发现重新导入"
        );
    }

    // 5. 外部带图用户消息编辑时须安全还原 .user_uploaded 图片；若图片缺失则 Fail-Closed 拒绝避免静默丢图。
    let ext_native = "11111111-2222-4333-8444-555555555555";
    let ext_upload_dir = fake_gemini
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join(ext_native)
        .join(".user_uploaded");
    std::fs::create_dir_all(&ext_upload_dir).unwrap();
    std::fs::write(ext_upload_dir.join("pic.png"), crate::tests::TEST_PNG_1X1).unwrap();
    let ext_row = json!({
        "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
        "created_at": "2026-12-02T01:00:00Z", "content": "<USER_REQUEST>\n带图外部消息\n</USER_REQUEST>",
        "media": [{"mime_type": "image/png", "uri": format!("file:///C:/Users/demo/.gemini/antigravity-cli/brain/{ext_native}/.user_uploaded/pic.png")}]
    });
    let ext_parsed = local_store::parse_transcript_jsonl(&format!("{ext_row}\n"), ext_native);
    let ext_user_item = &ext_parsed.turns[0]["items"][0];
    let mut ext_conv = ag.conversation("antigravity-audit").await.unwrap();
    ext_conv.native_id = ext_native.into();
    let restored = ag
        .resolve_external_media_images(&ext_conv, ext_user_item)
        .await
        .unwrap();
    assert_eq!(restored.len(), 1);
    assert!(
        restored[0]["dataUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
    std::fs::remove_file(ext_upload_dir.join("pic.png")).unwrap();
    assert!(
        ag.resolve_external_media_images(&ext_conv, ext_user_item)
            .await
            .is_err(),
        "外部图片缺失时必须 Fail-Closed 拒绝编辑"
    );

    // 6. 永久删除计划（session_deletion::agy::call）同步纳入 extraNativeIds（superseded_native_ids）一并清理。
    let del_root = tempfile::tempdir().unwrap();
    let prod_dir = del_root.path().join("antigravity-cli");
    let conv_dir = prod_dir.join("conversations");
    let brain_dir = prod_dir.join("brain");
    std::fs::create_dir_all(&conv_dir).unwrap();
    let cur_uuid = "22222222-2222-4222-8222-222222222222";
    let old_uuid = "33333333-3333-4333-8333-333333333333";
    let gone_uuid = "44444444-4444-4444-8444-444444444444";
    std::fs::write(conv_dir.join(format!("{cur_uuid}.pb")), b"cur").unwrap();
    std::fs::write(conv_dir.join(format!("{old_uuid}.pb")), b"old").unwrap();
    std::fs::create_dir_all(brain_dir.join(old_uuid)).unwrap();
    let summary_db = crate::tests::open_agy_deletion_summaries_db(&prod_dir);
    for nid in [cur_uuid, old_uuid] {
        summary_db
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 'antigravity-cli')",
                [nid],
            )
            .unwrap();
    }
    drop(summary_db);
    let prepared = crate::session_deletion::agy::call(
        del_root.path(),
        json!({
            "backend": "antigravity", "action": "prepare", "nativeId": cur_uuid,
            "extraNativeIds": [old_uuid, gone_uuid]
        }),
    );
    assert_eq!(
        prepared["ok"], true,
        "应兼容已不在磁盘的旧 ID 并纳入尚存的 superseded ID：{prepared}"
    );
    let plan_ids: Vec<&str> = prepared["plan"]["ids"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        plan_ids.contains(&cur_uuid)
            && plan_ids.contains(&old_uuid)
            && !plan_ids.contains(&gone_uuid)
    );
    let deleted = crate::session_deletion::agy::call(
        del_root.path(),
        json!({
            "backend": "antigravity", "action": "delete", "plan": prepared["plan"]
        }),
    );
    assert_eq!(deleted["ok"], true);
    assert_eq!(deleted["deleted"], true);
    assert!(!conv_dir.join(format!("{cur_uuid}.pb")).exists());
    assert!(!conv_dir.join(format!("{old_uuid}.pb")).exists());
    assert!(!brain_dir.join(old_uuid).exists());

    if let Some(live_rt) = ag.runtimes.lock().await.remove("antigravity-audit") {
        live_rt.client.close().await;
    }
    rt.client.close().await;
}

#[tokio::test]
async fn external_rewind_on_disk_removes_displayed_turn_and_publishes_thread_reverted() {
    // AGY-008：外部 CLI `/rewind` 后重新发送，读取路径必须移除 Elves 已展示的旧轮次，
    // 并按“先 threadReverted、再由调用方 resync”的顺序通知前端（threadReverted 才会清掉前端缓存与已发送展示）。
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let id = AUDIT_THREAD_ID;
    let rows = [
        json!({"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:00:00Z","content":"<USER_REQUEST>\n第一轮保留\n</USER_REQUEST>"}),
        json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:00:03Z","model":"gemini-4-neon","content":"回答一"}),
        json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:01:00Z","content":"<USER_REQUEST>\n被回退的旧第二轮\n</USER_REQUEST>"}),
        json!({"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:01:03Z","model":"gemini-4-neon","content":"旧回答"}),
        json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:10:00Z","content":"<USER_REQUEST>\n回退后的新第二轮\n</USER_REQUEST>"}),
        json!({"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:10:03Z","model":"gemini-4-neon","content":"新回答"}),
    ];
    write_transcript_rows(dir.path(), "audit", "transcript_full.jsonl", &rows);
    let ts = rfc3339_ms;
    let old_head;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.discovered = false;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.turns = vec![
            managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            ),
            managed_saved_turn(
                "agy-turn-2",
                "被回退的旧第二轮",
                "2026-12-02T00:01:00Z",
                "2026-12-02T00:01:05Z",
            ),
        ]
        .into();
        c.updated_at = ts("2026-12-02T00:01:05Z");
        old_head = c.edit_history_head.clone();
    }
    ag.published_events.lock().unwrap().clear();
    let c0 = ag.conversation(id).await.unwrap();
    assert!(
        ag.sync_local_transcript_from_root(id, c0, dir.path().to_path_buf())
            .await
    );
    let c1 = ag.conversation(id).await.unwrap();
    assert_eq!(turn_user_texts(&c1), ["第一轮保留", "回退后的新第二轮"]);
    assert_eq!(c1.turns[0]["id"], "agy-turn-1");
    assert_ne!(c1.edit_history_head, old_head);
    let reverted_events = ag
        .published_events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e["method"] == "remote/threadReverted" && e["params"]["threadId"] == id)
        .count();
    assert_eq!(reverted_events, 1, "回退只通知一次，且必须在落盘之后发出");

    // 同一份转录再读一遍：不再重复通知。
    ag.published_events.lock().unwrap().clear();
    let c2 = ag.conversation(id).await.unwrap();
    ag.sync_local_transcript_from_root(id, c2, dir.path().to_path_buf())
        .await;
    assert!(
        !ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "remote/threadReverted"),
        "已稳定的会话不得重复发 threadReverted"
    );
    rt.client.close().await;
}

/// AGY-008：用真实解析器处理含 `/rewind` 的转录，再按真实调用口径合并到已保存会话。
fn rewind_sync_conversation(turns: Vec<Value>, discovered: bool) -> Conversation {
    sync_test_conversation("antigravity-rewind", "rewind", turns, discovered)
}

fn rewind_transcript(rows: &[(u64, &str, &str, &str)]) -> local_store::LocalTranscript {
    let text = rows
        .iter()
        .map(|(step, ty, ts, content)| {
            let user = *ty == "USER_INPUT";
            serde_json::to_string(&json!({
                "step_index": step,
                "source": if user { "USER_EXPLICIT" } else { "MODEL" },
                "type": ty, "status": "DONE", "created_at": ts,
                "content": if user {
                    format!("<USER_REQUEST>\n{content}\n</USER_REQUEST>")
                } else {
                    (*content).to_owned()
                },
            }))
            .unwrap()
        })
        .collect::<Vec<_>>()
        .join("\n");
    local_store::parse_transcript_jsonl(&text, "rewind")
}

fn managed_saved_turn(id: &str, text: &str, started: &str, completed: &str) -> Value {
    json!({
        "id": id, "status": "completed",
        "turnStartedAtMs": rfc3339_ms(started), "turnCompletedAtMs": rfc3339_ms(completed),
        "items": [{
            "id": format!("{id}-user"), "type": "userMessage", "sentAtMs": rfc3339_ms(started),
            "content": [{"type": "text", "text": text}]
        }]
    })
}

fn turn_user_texts(conv: &Conversation) -> Vec<String> {
    conv.turns
        .iter()
        .map(|turn| parsed_turn_user_text(turn).unwrap_or_default())
        .collect()
}

fn sync_parsed(
    conv: &mut Conversation,
    parsed: local_store::LocalTranscript,
) -> SyncLocalTurnsOutcome {
    conv.sync_local_turns_with_spawns(
        parsed.turns,
        &parsed.checkpoints,
        &parsed.subagent_spawns,
        &parsed.rewound_turns,
    )
}

#[test]
fn external_rewind_retires_displayed_managed_turn_and_appends_new_branch() {
    // 复现事故形态：Elves 托管会话的第二轮被外部 CLI `/rewind` 回退并改写。
    let mut conv = rewind_sync_conversation(
        vec![
            managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            ),
            managed_saved_turn(
                "agy-turn-2",
                "被回退的旧第二轮",
                "2026-12-02T00:01:00Z",
                "2026-12-02T00:01:05Z",
            ),
        ],
        false,
    );
    // 真实事故里旧托管轮次带 `_acpUsage.lastStepIndex`：旧逻辑靠它把旧轮次兜底匹配到新分支，外部新轮次因此一直追加不进来。
    conv.turns[0]["_acpUsage"] = json!({"lastStepIndex": 1});
    conv.turns[1]["_acpUsage"] = json!({"lastStepIndex": 3});
    let rows = [
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:01:00Z", "被回退的旧第二轮"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:01:03Z", "旧回答"),
        (2, "USER_INPUT", "2026-12-02T00:10:00Z", "回退后的新第二轮"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:10:03Z", "新回答"),
    ];
    let parsed = rewind_transcript(&rows);
    let old_head = conv.edit_history_head.clone();
    let outcome = sync_parsed(&mut conv, parsed);
    assert!(outcome.reverted && outcome.tail_changed);
    assert_eq!(turn_user_texts(&conv), ["第一轮保留", "回退后的新第二轮"]);
    assert_eq!(
        conv.turns[0]["id"], "agy-turn-1",
        "未被回退的托管轮次必须原样保留"
    );
    assert_ne!(
        conv.edit_history_head, old_head,
        "回退后历史头必须换成新的唯一值"
    );

    // 再次读到同一份转录：已稳定，不再重复判定为回退。
    let again = rewind_transcript(&rows);
    let head_after = conv.edit_history_head.clone();
    let outcome = sync_parsed(&mut conv, again);
    assert!(!outcome.reverted && !outcome.tail_changed);
    assert_eq!(conv.edit_history_head, head_after);
    assert_eq!(turn_user_texts(&conv), ["第一轮保留", "回退后的新第二轮"]);
}

#[test]
fn external_rewind_with_same_text_resent_still_retires_old_turn() {
    // 回退后重新发送同一句话：旧轮次靠时间窗口与新轮次区分，不能因为文本相同而被误当成同一轮保留。
    let mut conv = rewind_sync_conversation(
        vec![
            managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            ),
            managed_saved_turn(
                "agy-turn-2",
                "同一句话",
                "2026-12-02T00:01:00Z",
                "2026-12-02T00:01:05Z",
            ),
        ],
        false,
    );
    let parsed = rewind_transcript(&[
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:01:00Z", "同一句话"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:01:03Z", "旧回答"),
        (2, "USER_INPUT", "2026-12-02T00:10:00Z", "同一句话"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:10:03Z", "新回答"),
    ]);
    let outcome = sync_parsed(&mut conv, parsed);
    assert!(outcome.reverted);
    assert_eq!(conv.turns.len(), 2);
    assert_eq!(conv.turns[0]["id"], "agy-turn-1");
    assert_eq!(
        conv.turns[1]["id"], "agy-local-turn-2",
        "旧托管轮次被新的原生轮次接替"
    );
    assert_eq!(
        turn_start_ms(&conv.turns[1]),
        rfc3339_ms("2026-12-02T00:10:00Z")
    );
}

#[test]
fn external_rewind_keeps_running_and_inherited_turns_and_plain_appends() {
    // 正在执行的轮次即使内容出现在失效分支中也不移除；继承历史轮次不属于当前转录，永不移除。
    let mut conv = rewind_sync_conversation(
        vec![
            json!({"id":"agy-turn-old","status":"completed","_agyInheritedHistory":true,"turnStartedAtMs":rfc3339_ms("2026-11-30T00:00:00Z"),"items":[{"id":"uo","type":"userMessage","sentAtMs":rfc3339_ms("2026-11-30T00:00:00Z"),"content":[{"type":"text","text":"旧历史"}]}]}),
            managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            ),
            managed_saved_turn(
                "agy-turn-2",
                "执行中的轮次",
                "2026-12-02T00:01:00Z",
                "2026-12-02T00:01:05Z",
            ),
        ],
        false,
    );
    conv.active_turn_id = Some("agy-turn-2".into());
    let parsed = rewind_transcript(&[
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:01:00Z", "执行中的轮次"),
        (2, "USER_INPUT", "2026-12-02T00:10:00Z", "另一边的新输入"),
    ]);
    let outcome = sync_parsed(&mut conv, parsed);
    assert!(!outcome.reverted, "正在执行的轮次不得被移除");
    assert!(conv.turns.iter().any(|t| t["id"] == "agy-turn-old"));
    assert!(conv.turns.iter().any(|t| t["id"] == "agy-turn-2"));

    // 没有 `/rewind` 的普通外部续聊：已保存轮次一个不少，只追加新轮。
    let mut plain = rewind_sync_conversation(
        vec![managed_saved_turn(
            "agy-turn-1",
            "第一轮保留",
            "2026-12-02T00:00:00Z",
            "2026-12-02T00:00:05Z",
        )],
        false,
    );
    let outcome = sync_parsed(
        &mut plain,
        rewind_transcript(&[
            (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
            (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
            (2, "USER_INPUT", "2026-12-02T00:10:00Z", "外部续聊"),
        ]),
    );
    assert!(!outcome.reverted && outcome.tail_changed);
    assert_eq!(turn_user_texts(&plain), ["第一轮保留", "外部续聊"]);
}

#[test]
fn external_rewind_replaces_longer_external_tail_without_shrink_guard() {
    // 已展示的尾部含多个外部轮次：回退后新分支更短，也必须以新分支为准，而不是被“不得缩短”保护拦下。
    let mut conv = rewind_sync_conversation(
        vec![managed_saved_turn(
            "agy-turn-1",
            "第一轮保留",
            "2026-12-02T00:00:00Z",
            "2026-12-02T00:00:05Z",
        )],
        false,
    );
    let base_rows = [
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:05:00Z", "外部旧二"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:05:03Z", "答二"),
        (4, "USER_INPUT", "2026-12-02T00:06:00Z", "外部旧三"),
        (5, "PLANNER_RESPONSE", "2026-12-02T00:06:03Z", "答三"),
    ];
    let before = rewind_transcript(&base_rows);
    assert!(sync_parsed(&mut conv, before).tail_changed);
    assert_eq!(
        turn_user_texts(&conv),
        ["第一轮保留", "外部旧二", "外部旧三"]
    );

    let mut after_rows = base_rows.to_vec();
    after_rows.push((
        2,
        "USER_INPUT",
        "2026-12-02T00:20:00Z",
        "回退到第二轮后的新输入",
    ));
    let after = rewind_transcript(&after_rows);
    let outcome = sync_parsed(&mut conv, after);
    assert!(outcome.reverted);
    assert_eq!(
        turn_user_texts(&conv),
        ["第一轮保留", "回退到第二轮后的新输入"]
    );
}

async fn setup_single_turn_transcript_watermark(
    ag: &Antigravity,
    tid: &str,
    created_at: &str,
    prompt: &str,
) -> (tempfile::TempDir, u64, u64) {
    let fake_gemini = tempfile::tempdir().unwrap();
    let native_id = ag.conversation(tid).await.unwrap().native_id;
    let path = write_transcript_rows(
        fake_gemini.path(),
        &native_id,
        "transcript_full.jsonl",
        &[json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": created_at,
            "content": format!("<USER_REQUEST>\n{prompt}\n</USER_REQUEST>")
        })],
    );
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let meta = std::fs::metadata(&path).unwrap();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    (fake_gemini, mtime_ms, meta.len())
}

fn install_counting_rewind_override(ag: &Antigravity) -> Arc<AtomicU64> {
    let rewind_calls = Arc::new(AtomicU64::new(0));
    let calls_hook = rewind_calls.clone();
    *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, _| {
        calls_hook.fetch_add(1, Ordering::SeqCst);
        Ok(rewind_tui::RewindOutcome::RewoundInPlace)
    }));
    rewind_calls
}

async fn assert_edit_rejected_409(
    ag: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    tid: &str,
    turn_id: &str,
    message_id: &str,
    head: &str,
    prompt: &str,
    label: &str,
) {
    let err = ag
        .command(
            "editMessage",
            &json!({
                "threadId": tid,
                "turnId": turn_id,
                "messageId": message_id,
                "historyHead": head,
                "prompt": prompt
            }),
            auth,
        )
        .await
        .unwrap_err();
    assert_api_status(&err, 409, &format!("{label}应返回 409"));
}

#[tokio::test]
async fn editable_last_message_blocks_acp_trailing_error_and_allows_mid_turn_error() {
    let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = AUDIT_THREAD_ID;
    let (_fake_gemini, mtime_ms, transcript_len) =
        setup_single_turn_transcript_watermark(&ag, tid, "2026-12-04T00:00:00Z", "test prompt")
            .await;

    // 1) 末轮 status=completed、error=null，但尾项为 ACP 拆出的 error 项：禁止编辑、视图 editableMessage 为 null、editMessage 返回 409。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "turn-acp-err",
            "status": "completed",
            "items": [
                { "id": "user-err", "type": "userMessage", "content": [{ "type": "text", "text": "test prompt" }] },
                { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "HTTP 400" }
            ]
        })]
        .into();
        c.edit_history_head = "agy-head-err".into();
        c.local_transcript_mtime_ms = mtime_ms;
        c.local_transcript_len = transcript_len;
        c.history_loaded = true;
    }
    let rewind_calls = install_counting_rewind_override(&ag);
    let err_conv = ag.conversation(tid).await.unwrap();
    assert!(
        err_conv.editable_last_message().is_none(),
        "尾项为 ACP error 的已完成末轮必须禁止编辑"
    );
    let err_view = err_conv.view(false, "audit", None, None);
    assert!(err_view["editableMessage"].is_null());
    assert_eq!(err_view["messageEditReady"], false);
    assert_eq!(err_view["lastTurnOutcome"]["status"], "failed");
    assert_eq!(err_view["lastTurnOutcome"]["kind"], "failed");
    assert_eq!(err_view["priority"]["attentionState"], "error");
    assert_eq!(err_view["priority"]["error"], true);
    assert_eq!(
        err_conv.displayed_turn(&err_conv.turns[0])["items"][0]["messageMetadata"]["editable"],
        false
    );
    assert_edit_rejected_409(
        &ag,
        &auth,
        tid,
        "turn-acp-err",
        "user-err",
        "agy-head-err",
        "retry prompt",
        "报错末轮调用 editMessage",
    )
    .await;
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);

    // 2) 中途出现 ACP error 项但尾项为正常助手回复的已完成末轮：仍允许编辑。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "turn-mid-err",
            "status": "completed",
            "items": [
                { "id": "user-mid", "type": "userMessage", "content": [{ "type": "text", "text": "test prompt" }] },
                { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "transient error" },
                { "id": "agy-msg-3", "type": "agentMessage", "status": "completed", "text": "final ok" }
            ]
        })]
        .into();
    }
    let ok_conv = ag.conversation(tid).await.unwrap();
    assert_eq!(
        ok_conv.editable_last_message(),
        Some(("turn-mid-err".into(), "user-mid".into())),
        "中途出现 error 项但尾项正常收尾的末轮仍应允许编辑"
    );
    let ok_view = ok_conv.view(false, "audit", None, None);
    assert_eq!(ok_view["editableMessage"]["turnId"], "turn-mid-err");
    assert_eq!(ok_view["editableMessage"]["messageId"], "user-mid");
    assert_eq!(ok_view["messageEditReady"], true);
    assert_eq!(ok_view["lastTurnOutcome"]["status"], "completed");
    assert_eq!(ok_view["lastTurnOutcome"]["kind"], "completed");
    assert_eq!(ok_view["priority"]["error"], false);
}

/// 方案 B 回归：已结算轮次含已确认引导 `userMessage`（类似 `d5d899c6`）时须按原生 `USER_INPUT` 边界
/// 幂等拆分为独立轮次，保证两轮均可独立编辑；仍处 `pendingSteering: true` 或 `inProgress` 的轮次严禁提前拆分。
#[tokio::test]
async fn steered_settled_turn_splits_into_editable_independent_turns_and_preserves_pending() {
    let (_dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = AUDIT_THREAD_ID;
    let legacy_turn = json!({
        "id": "agy-turn-orig",
        "status": "interrupted",
        "startedAtMs": 1000,
        "turnStartedAtMs": 1000,
        "completedAt": 9000,
        "turnCompletedAtMs": 9000,
        "_stopRequested": true,
        "_promptStop": "cancelled",
        "_pendingPrompts": 0,
        "plan": [{ "step": "检查", "status": "inProgress" }],
        "items": [
            { "id": "agy-turn-orig-user", "type": "userMessage", "content": [{ "type": "text", "text": "原问题" }], "sentAtMs": 1000, "messageMetadata": { "editable": false } },
            { "id": "agy-msg-1", "type": "agentMessage", "status": "completed", "text": "前段回复" },
            { "id": "agy-turn-orig-steer-m2", "clientId": "m2", "type": "userMessage", "content": [{ "type": "text", "text": "引导问题" }], "sentAtMs": 5000, "messageMetadata": { "editable": false } },
            { "id": "agy-thought-2", "type": "reasoning", "status": "completed" }
        ]
    });
    let parts =
        Conversation::split_settled_turn_at_steered_users(&legacy_turn).expect("必须拆出 2 轮");
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0]["id"], "agy-turn-orig");
    assert_eq!(parts[0]["status"], "completed");
    assert_eq!(parts[0]["turnCompletedAtMs"], 5000);
    assert!(parts[0].get("_stopRequested").is_none());
    assert!(parts[0].get("plan").is_none());
    assert_eq!(parts[0]["items"].as_array().unwrap().len(), 2);
    assert_eq!(parts[1]["id"], "agy-turn-orig-steer-turn-m2");
    assert_eq!(parts[1]["status"], "interrupted");
    assert_eq!(parts[1]["turnStartedAtMs"], 5000);
    assert_eq!(parts[1]["_stopRequested"], true);
    assert_eq!(parts[1]["plan"][0]["step"], "检查");
    assert_eq!(parts[1]["items"].as_array().unwrap().len(), 2);
    // 幂等性：再次对拆分后各轮执行不得继续拆分。
    assert!(Conversation::split_settled_turn_at_steered_users(&parts[0]).is_none());
    assert!(Conversation::split_settled_turn_at_steered_users(&parts[1]).is_none());

    // 未确认落盘的 `pendingSteering: true` 与运行中轮次一律不拆。
    let mut running = legacy_turn.clone();
    running["status"] = json!("inProgress");
    assert!(Conversation::split_settled_turn_at_steered_users(&running).is_none());
    let mut pending = legacy_turn.clone();
    pending["items"][2]["pendingSteering"] = json!(true);
    assert!(Conversation::split_settled_turn_at_steered_users(&pending).is_none());

    // 服务级幂等拆分并落盘：两条拆分轮次都应投影为 editable=true，二次调用返回 Ok(false)。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![legacy_turn].into();
        c.history_loaded = true;
    }
    assert!(ag.split_legacy_steered_turns_if_needed(tid).await.unwrap());
    assert!(!ag.split_legacy_steered_turns_if_needed(tid).await.unwrap());
    let conv = ag.conversation(tid).await.unwrap();
    assert_eq!(conv.turns.len(), 2);
    assert_eq!(
        conv.displayed_turn(&conv.turns[0])["items"][0]["messageMetadata"]["editable"],
        true
    );
    assert_eq!(
        conv.displayed_turn(&conv.turns[1])["items"][0]["messageMetadata"]["editable"],
        true
    );
}

/// 用户要求（AGY-003，2026-12-06）：点击“停止”后原生确认取消的最后一条消息仍可编辑。
/// 真实 agy 1.5.24 隔离验证过停止后的末轮能被官方 `/rewind` 原位回退（见 `editable_last_message` 注释），
/// 这里锁定 Elves 侧的边界：只放行无错误的 `interrupted`；服务重启补记的中断（带 error）与 `failed` 继续拒绝。
#[tokio::test]
async fn editable_last_message_allows_native_cancelled_last_turn() {
    let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = AUDIT_THREAD_ID;
    // editMessage 在门禁前会先同步本地转录，必须有与已保存水位一致的转录文件，否则返回的是“找不到转录”而不是门禁错误。
    let (_fake_gemini, mtime_ms, transcript_len) =
        setup_single_turn_transcript_watermark(&ag, tid, "2026-12-06T00:00:00Z", "写一篇长文")
            .await;
    let user = |id: &str| json!({ "id": id, "type": "userMessage", "content": [{ "type": "text", "text": "写一篇长文" }] });
    let set_last_turn = |turn: Value| {
        let ag = ag.clone();
        async move {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![turn].into();
            c.edit_history_head = "agy-head-stop".into();
            c.local_transcript_mtime_ms = mtime_ms;
            c.local_transcript_len = transcript_len;
            c.history_loaded = true;
        }
    };

    // 1) 用户点“停止”：原生 stopReason=cancelled → 末轮 interrupted、无 error，且保留 _stopRequested 标记。
    set_last_turn(json!({
        "id": "turn-stopped", "status": "interrupted", "_stopRequested": true,
        "items": [user("user-stopped"), { "id": "agy-msg-1", "type": "agentMessage", "status": "interrupted", "text": "第一小节……" }]
    })).await;
    let stopped = ag.conversation(tid).await.unwrap();
    assert_eq!(
        stopped.editable_last_message(),
        Some(("turn-stopped".into(), "user-stopped".into())),
        "原生确认取消的末轮必须开放编辑"
    );
    let view = stopped.view(false, "audit", None, None);
    assert_eq!(view["messageEditReady"], true);
    assert_eq!(view["editableMessage"]["turnId"], "turn-stopped");
    assert_eq!(view["editableMessage"]["messageId"], "user-stopped");
    assert_eq!(
        stopped.displayed_turn(&stopped.turns[0])["items"][0]["messageMetadata"]["editable"],
        true
    );
    // 等待审批时仍不可编辑，与已完成末轮一致。
    assert_eq!(
        stopped.view(true, "audit", None, None)["messageEditReady"],
        false
    );

    // 2) 停止时模型还没输出任何内容（只有用户消息）也可编辑。
    set_last_turn(json!({ "id": "turn-stopped-early", "status": "interrupted", "_stopRequested": true, "items": [user("user-early")] })).await;
    assert_eq!(
        ag.conversation(tid).await.unwrap().editable_last_message(),
        Some(("turn-stopped-early".into(), "user-early".into()))
    );

    // 3) 其余中断/失败来源继续拒绝，并且 editMessage 在触发 /rewind 前返回 409。
    let rewind_calls = install_counting_rewind_override(&ag);
    for (label, turn) in [
        (
            "服务重启补记的中断（带 error）",
            json!({
                "id": "turn-restart", "status": "interrupted",
                "error": { "source": "antigravity", "statusCodeSource": "localFallback", "message": "服务曾重启，请核对上下文后继续；未自动重发消息" },
                "items": [user("user-restart")]
            }),
        ),
        (
            "失败轮次",
            json!({ "id": "turn-failed", "status": "failed", "error": { "message": "boom" }, "items": [user("user-failed")] }),
        ),
        (
            "仍在进行中",
            json!({ "id": "turn-running", "status": "inProgress", "items": [user("user-running")] }),
        ),
    ] {
        let message_id = turn["items"][0]["id"].as_str().unwrap().to_owned();
        let turn_id = turn["id"].as_str().unwrap().to_owned();
        set_last_turn(turn).await;
        let conv = ag.conversation(tid).await.unwrap();
        assert!(
            conv.editable_last_message().is_none(),
            "{label}必须继续禁止编辑"
        );
        assert_eq!(
            conv.view(false, "audit", None, None)["messageEditReady"],
            false,
            "{label}"
        );
        assert_edit_rejected_409(
            &ag,
            &auth,
            tid,
            &turn_id,
            &message_id,
            "agy-head-stop",
            "改一下",
            label,
        )
        .await;
    }
    assert_eq!(
        rewind_calls.load(Ordering::SeqCst),
        0,
        "被拒绝的编辑不得触发 /rewind"
    );

    // 4) 队列门控对齐 Claude（2026-12-09）：点击停止后存在已暂停、单条手动暂停、普通排队或取回草稿时仍须开放编辑；
    // 仅在存在 sending / unknown 未确认消息时阻止编辑并在触发 /rewind 前返回 409。
    set_last_turn(json!({
        "id": "turn-stopped-with-queue", "status": "interrupted", "_stopRequested": true,
        "items": [user("user-stopped-q")]
    }))
    .await;
    let base_stopped = ag.conversation(tid).await.unwrap();
    let mut paused_queue_conv = base_stopped.clone();
    paused_queue_conv.remote_queue.enqueue(
        json!({ "prompt": "排队消息", "clientUserMessageId": "q-1" }),
        1000,
    );
    paused_queue_conv
        .remote_queue
        .pause("收到停止请求，队列已暂停");
    assert_eq!(
        paused_queue_conv.editable_last_message(),
        Some(("turn-stopped-with-queue".into(), "user-stopped-q".into())),
        "停止后保留已暂停排队消息仍须允许编辑最后一条消息"
    );
    assert_eq!(
        paused_queue_conv.view(false, "audit", None, None)["messageEditReady"],
        true
    );

    let mut manual_paused_conv = base_stopped.clone();
    manual_paused_conv.remote_queue.enqueue(
        json!({ "prompt": "手动暂停", "clientUserMessageId": "q-manual" }),
        1000,
    );
    manual_paused_conv
        .remote_queue
        .pause_item("q-manual")
        .unwrap();
    manual_paused_conv.remote_queue.enqueue(
        json!({ "prompt": "后续排队", "clientUserMessageId": "q-next" }),
        1001,
    );
    assert_eq!(
        manual_paused_conv.view(false, "audit", None, None)["messageEditReady"],
        true
    );

    let mut editing_draft_conv = base_stopped.clone();
    editing_draft_conv.remote_queue.enqueue(
        json!({ "prompt": "待取回", "clientUserMessageId": "q-edit" }),
        1000,
    );
    crate::queue_edit::begin_edit(
        &mut editing_draft_conv.remote_queue,
        "",
        "q-edit",
        "edit-1",
        &json!({ "originalText": "待取回", "clientUserMessageId": "q-edit", "createdAt": 1000 }),
    )
    .unwrap();
    assert_eq!(
        editing_draft_conv.view(false, "audit", None, None)["messageEditReady"],
        true
    );

    for (label, state) in [("发送中消息", "sending"), ("送达未知消息", "unknown")] {
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.remote_queue.messages.clear();
            c.remote_queue.enqueue(
                json!({ "prompt": label, "clientUserMessageId": format!("q-{state}") }),
                1000,
            );
            c.remote_queue.messages[0].state = state.into();
        }
        let conv = ag.conversation(tid).await.unwrap();
        assert!(
            conv.editable_last_message().is_none(),
            "{label}必须阻断末条编辑"
        );
        assert_eq!(
            conv.view(false, "audit", None, None)["messageEditReady"],
            false,
            "{label}"
        );
        assert_edit_rejected_409(
            &ag,
            &auth,
            tid,
            "turn-stopped-with-queue",
            "user-stopped-q",
            "agy-head-stop",
            "改一下",
            label,
        )
        .await;
    }
    assert_eq!(
        rewind_calls.load(Ordering::SeqCst),
        0,
        "未确认消息拦截时不得触发 /rewind"
    );
}

#[test]
fn ui027_14_antigravity_goal_input_falls_back_to_objective() {
    let (objective, dispatch_prompt) =
        turn_sync::extract_antigravity_goal_input(&json!({"objective": "整理回归测试"})).unwrap();
    assert_eq!(objective, "整理回归测试");
    assert!(
        dispatch_prompt.contains("整理回归测试"),
        "dispatch_prompt 应保留 objective 内容，实际：{dispatch_prompt}"
    );
}

/// AGY-017 时机 B：`/rewind` 原位回退完成后、启动新宿主派发新消息前，
/// 必须清理该 `native_id` `.system_generated/messages/` 中尚未进入有效转录的用户侧未投递消息，
/// 同时完整保留已投递用户消息、系统重启通知、子智能体与后台任务通知及无关文件。
#[tokio::test]
async fn antigravity_last_message_edit_cleans_undelivered_user_mailbox_before_resending() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let old_native_id = ag.conversation(AUDIT_THREAD_ID).await.unwrap().native_id;
    let messages_dir = fake_gemini
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join(&old_native_id)
        .join(".system_generated")
        .join("messages");
    let undelivered_dir = messages_dir.join("undelivered");
    std::fs::create_dir_all(&undelivered_dir).unwrap();

    // 写入有效转录（仅包含 turn1 与 turn2，不包含误发引导）
    let logs_dir = transcript_logs_dir(fake_gemini.path(), &old_native_id);
    write_jsonl_rows(
        &logs_dir.join("transcript_full.jsonl"),
        &[
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-25T12:30:00Z", "content": "<USER_REQUEST>\n第一轮消息\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-25T12:30:02Z", "content": "回复1"
            }),
            json!({
                "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-25T12:31:24Z", "content": "<USER_REQUEST>\n增加规则\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-25T12:31:26Z", "content": "回复2"
            }),
        ],
    );

    // 构造 AGY-017 现场信箱：已读用户消息 + 误发未投递用户消息 + 系统重启通知 + 子智能体消息 + 无关文件
    std::fs::write(
        messages_dir.join("delivered-u1.json"),
        serde_json::to_string(&json!({
            "id": "delivered-u1", "sender": "user", "recipient": old_native_id,
            "timestamp": "2026-12-25T12:31:24.000Z", "content": "增加规则"
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        messages_dir.join("stale-steer.json"),
        serde_json::to_string(&json!({
            "id": "stale-steer", "sender": "user", "recipient": old_native_id,
            "timestamp": "2026-12-25T12:32:11.931Z", "content": "另外，深度检查一下 0.2.0~0.2.1"
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(undelivered_dir.join("stale-steer.json"), b"").unwrap();
    std::fs::write(
        messages_dir.join("sys-restart.json"),
        serde_json::to_string(&json!({
            "id": "sys-restart", "sender": "system", "recipient": old_native_id,
            "timestamp": "2026-12-25T12:32:33.262Z", "content": "Session restarted"
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(undelivered_dir.join("sys-restart.json"), b"").unwrap();
    std::fs::write(
        messages_dir.join("subagent-msg.json"),
        serde_json::to_string(&json!({
            "id": "subagent-msg", "sender": "child-subagent-id", "recipient": old_native_id,
            "timestamp": "2026-12-25T12:32:34.000Z", "content": "子智能体回报"
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(undelivered_dir.join("subagent-msg.json"), b"").unwrap();
    std::fs::write(messages_dir.join("read.json"), r#"{"delivered-u1":true}"#).unwrap();
    std::fs::write(messages_dir.join("notes.txt"), "keep-me").unwrap();

    // 在新宿主 `session/resume` 时即刻记录信箱中 stale-steer.json 是否已先于启动新宿主被清理。
    let probe_out = fake_gemini.path().join("resume-mailbox-state.json");
    let fake_exe = write_fake_node_wrapper(
        fake_gemini.path(),
        "fake-agy-mailbox",
        &format!(
            r#"const fs=require('fs'), readline=require('readline');
const rl=readline.createInterface({{input:process.stdin,crlfDelay:Infinity}});
rl.on('line',line=>{{
  if(!line.trim())return;
  const q=JSON.parse(line);
  if(q.method==='initialize'){{
    console.log(JSON.stringify({{jsonrpc:'2.0',id:q.id,result:{{
      protocolVersion:1,
      agentCapabilities:{{loadSession:true,sessionCapabilities:{{resume:{{}}}},promptCapabilities:{{image:true}}}}
    }}}}));
  }}else if(q.method==='session/resume'||q.method==='session/load'){{
    fs.writeFileSync({probe}, JSON.stringify({{
      staleBodyExists: fs.existsSync({stale_body}),
      staleMarkerExists: fs.existsSync({stale_marker}),
      sysExists: fs.existsSync({sys_body}),
      subagentExists: fs.existsSync({sub_body}),
    }}));
    console.log(JSON.stringify({{jsonrpc:'2.0',id:q.id,result:{{sessionId:q.params.sessionId}}}}));
  }}else if(q.method==='session/prompt'){{
    console.log(JSON.stringify({{jsonrpc:'2.0',id:q.id,result:{{stopReason:'end_turn'}}}}));
  }}else if(q.id!==undefined){{
    console.log(JSON.stringify({{jsonrpc:'2.0',id:q.id,result:{{}}}}));
  }}
}});
"#,
            probe = serde_json::to_string(&probe_out.to_string_lossy().into_owned()).unwrap(),
            stale_body = serde_json::to_string(
                &messages_dir
                    .join("stale-steer.json")
                    .to_string_lossy()
                    .into_owned()
            )
            .unwrap(),
            stale_marker = serde_json::to_string(
                &undelivered_dir
                    .join("stale-steer.json")
                    .to_string_lossy()
                    .into_owned()
            )
            .unwrap(),
            sys_body = serde_json::to_string(
                &messages_dir
                    .join("sys-restart.json")
                    .to_string_lossy()
                    .into_owned()
            )
            .unwrap(),
            sub_body = serde_json::to_string(
                &messages_dir
                    .join("subagent-msg.json")
                    .to_string_lossy()
                    .into_owned()
            )
            .unwrap(),
        ),
    );
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap();
        c.config.executable = fake_exe.to_string_lossy().into_owned();
        c.turns = vec![
            json!({"id":"t-1","status":"completed","items":[{"id":"u-1","type":"userMessage","content":[{"type":"text","text":"第一轮消息"}]}]}),
            json!({"id":"t-2","status":"completed","items":[{"id":"u-2","type":"userMessage","content":[{"type":"text","text":"增加规则"}]}]}),
        ]
        .into();
        c.edit_history_head = "agy-head-mailbox".into();
    }
    *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(|_, _| {
        Ok(rewind_tui::RewindOutcome::RewoundInPlace)
    }));

    let res = ag
        .command(
            "editMessage",
            &json!({
                "threadId": AUDIT_THREAD_ID,
                "turnId": "t-2",
                "messageId": "u-2",
                "historyHead": "agy-head-mailbox",
                "prompt": "增加规则（已改）"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(res["edited"], true);
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;

    let observed: Value =
        serde_json::from_str(&std::fs::read_to_string(&probe_out).unwrap()).unwrap();
    assert_eq!(
        observed["staleBodyExists"], false,
        "AGY-017：新宿主恢复前必须已清除未投递用户消息正文"
    );
    assert_eq!(
        observed["staleMarkerExists"], false,
        "AGY-017：新宿主恢复前必须已清除 undelivered 标记"
    );
    assert_eq!(observed["sysExists"], true, "系统重启通知必须完整保留");
    assert_eq!(observed["subagentExists"], true, "子智能体消息必须完整保留");
    assert!(
        messages_dir.join("delivered-u1.json").exists(),
        "已投递用户消息必须保留"
    );
    assert!(
        undelivered_dir.join("sys-restart.json").exists(),
        "系统通知 undelivered 标记必须保留"
    );
    assert!(
        undelivered_dir.join("subagent-msg.json").exists(),
        "子智能体 undelivered 标记必须保留"
    );
    assert!(messages_dir.join("notes.txt").exists(), "无关文件必须保留");

    if let Some(live_rt) = ag.runtimes.lock().await.remove(AUDIT_THREAD_ID) {
        live_rt.client.close().await;
    }
    rt.client.close().await;
}
