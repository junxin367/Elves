//! 服务侧边会话边界隔离、模型/权限继承、空闲回收与持久化生命周期测试。

use super::helpers::*;
use crate::*;

pub(super) async fn read_history_ok(auth: &HarnessAuthorization, thread_id: &str) -> Value {
    call_ok(auth, "history", json!({"threadId": thread_id})).await
}

pub(super) async fn related_threads_ok(auth: &HarnessAuthorization, thread_id: &str) -> Value {
    call_ok(auth, "relatedThreads", json!({"threadId": thread_id})).await
}

pub(super) async fn close_side_ok(
    auth: &HarnessAuthorization,
    thread_id: &str,
    parent_id: &str,
) -> Value {
    call_ok(
        auth,
        "closeSideThread",
        json!({"threadId": thread_id, "parentThreadId": parent_id}),
    )
    .await
}

pub(super) async fn stop_thread_ok(auth: &HarnessAuthorization, thread_id: &str) -> Value {
    call_ok(auth, "stop", json!({"threadId": thread_id})).await
}

pub(super) async fn finish_codex_turn(auth: &HarnessAuthorization, thread_id: &str) {
    auth.controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId": thread_id, "finish": true}))
        .await
        .unwrap();
}

pub(super) fn write_persistent_sides_pref(dir: &std::path::Path, enabled: bool) {
    let payload = json!({"instances": {"codex:local": {"persistentSideThreads": enabled}}});
    crate::storage::test_write(
        dir,
        crate::storage::Domain::InstancePreferences,
        payload.to_string(),
    )
    .unwrap();
}

fn write_side_policy(dir: &std::path::Path, policy: &Value) {
    std::fs::write(dir.join("side-policy.json"), policy.to_string()).unwrap();
}

pub(super) async fn age_and_release_idle_sides(
    auth: &HarnessAuthorization,
    thread_id: &str,
    secs: u64,
) {
    let codex = auth.controller.engines.codex();
    codex.age_side_for_test(thread_id, secs).await;
    codex.release_idle_sides_for_test().await;
}

pub(super) async fn disable_and_release_codex(controller: &HarnessController) {
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

pub(super) fn count_engine_method(
    dir: &std::path::Path,
    method: &str,
    thread_id: Option<&str>,
) -> usize {
    harness_engine_requests(dir)
        .iter()
        .filter(|frame| {
            frame["method"] == method
                && thread_id.is_none_or(|id| frame["params"]["threadId"] == id)
        })
        .count()
}

pub(super) fn has_engine_method(
    dir: &std::path::Path,
    method: &str,
    thread_id: Option<&str>,
) -> bool {
    count_engine_method(dir, method, thread_id) > 0
}

pub(super) fn read_codex_store_text(dir: &std::path::Path) -> String {
    crate::storage::test_read(dir, crate::storage::Domain::Codex)
        .map(|bytes| String::from_utf8(bytes).unwrap())
        .unwrap()
}

pub(super) fn read_codex_store_json(dir: &std::path::Path) -> Value {
    serde_json::from_slice(&crate::storage::test_read(dir, crate::storage::Domain::Codex).unwrap())
        .unwrap()
}

pub(super) async fn recover_codex_controller(
    dir: &std::path::Path,
    device: &Device,
    action: &str,
) -> (Arc<HarnessController>, HarnessAuthorization) {
    let recovered = HarnessController::new(dir.to_owned()).unwrap();
    recovered.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    recovered.tunnel.set_running(true);
    recovered
        .auth
        .lock_state()
        .await
        .devices
        .push(device.clone());
    let auth = recovered.authorization(device.clone(), Some(action));
    (recovered, auth)
}

pub(super) async fn install_codex_process(
    controller: &HarnessController,
    command: &mut tokio::process::Command,
) {
    controller
        .engines
        .codex()
        .install_test_process(
            crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap(),
        )
        .await;
}

pub(super) fn api_error_status(err: &anyhow::Error) -> u16 {
    err.downcast_ref::<ApiError>().unwrap().status_code()
}

pub(super) async fn wait_async_user_input_request(
    auth: &HarnessAuthorization,
    thread_id: &str,
) -> Value {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let detail = read_thread_ok(auth, thread_id).await;
            if let Some(request) = detail["thread"]["requests"]
                .as_array()
                .unwrap()
                .iter()
                .find(|request| request["method"] == "remote/requestUserInputAsync")
            {
                break request.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

async fn set_side_presence(
    auth: &HarnessAuthorization,
    thread_id: &str,
    view_id: &str,
    sequence: u64,
    visible: bool,
) {
    call_ok(
        auth,
        "sidePresence",
        json!({"threadId": thread_id, "viewId": view_id, "sequence": sequence, "visible": visible}),
    )
    .await;
}

async fn setup_persistent_parent_and_side(
    parent_prompt: &str,
) -> (tempfile::TempDir, HarnessAuthorization, String, String) {
    let (directory, authorization) = harness_fixture().await;
    let parent = create_thread_ok(&authorization, "project-a", parent_prompt).await;
    write_persistent_sides_pref(directory.path(), true);
    let side = create_side_thread_ok(&authorization, &parent).await;
    (directory, authorization, parent, side)
}

#[tokio::test]
async fn harness_service_side_boundary_separates_active_parent_history_from_new_instructions() {
    let (directory, authorization) = harness_fixture().await;
    write_side_policy(
        directory.path(),
        &json!({"developerInstructions": "Keep the configured project instruction."}),
    );
    let controller = &authorization.controller;
    let (parent, id) =
        create_main_and_side_threads(&authorization, "wait parent-only active task").await;
    let requests = harness_engine_requests(directory.path());
    let fork_index = requests
        .iter()
        .position(|request| request["method"] == "thread/fork")
        .unwrap();
    let instructions = requests[fork_index]["params"]["developerInstructions"]
        .as_str()
        .unwrap();
    assert!(instructions.starts_with("Keep the configured project instruction."));
    assert!(instructions.contains("read-only reference context"));
    assert!(instructions.contains("Do not continue, execute, or complete"));
    assert!(instructions.contains("Do not interact with existing or new sub-agents"));
    assert!(
        instructions.contains(
            "unless the user explicitly requests that mutation in this side conversation"
        ),
        "持久侧边指令必须按侧边语义约束修改权限，而非写死容易在压缩后漂移的 after the boundary"
    );
    assert!(
        !instructions.contains("wait for one"),
        "持久侧边指令不得包含 wait for one，避免中途自动压缩后模型误停"
    );
    let inject_index = requests
        .iter()
        .position(|request| {
            request["method"] == "thread/inject_items" && request["params"]["threadId"] == id
        })
        .unwrap();
    assert!(fork_index < inject_index);
    let boundary = &requests[inject_index]["params"]["items"][0];
    assert_eq!(boundary["role"], "user");
    assert_eq!(boundary["content"][0]["type"], "input_text");
    let boundary_text = boundary["content"][0]["text"].as_str().unwrap();
    assert!(boundary_text.starts_with("Side conversation boundary."));
    assert!(boundary_text.contains(&json!({"threadId": parent}).to_string()));
    assert!(
        boundary_text
            .contains("unless the user explicitly requests that mutation after this boundary"),
        "一次性物理分界条必须保留 after this boundary 隔离授权范围"
    );
    assert!(
        boundary_text
            .contains("If there is no user question after this boundary yet, wait for one."),
        "一次性物理分界条应承接无新请求时等待提问的规则"
    );
    assert!(
        !has_engine_method(directory.path(), "turn/start", Some(&id)),
        "边界注入不能自行启动侧边任务"
    );
    assert_eq!(
        read_history_ok(&authorization, &id).await["data"],
        json!([]),
        "边界消息只进入模型上下文，不进入聊天正文"
    );
    send_message_ok(
        &authorization,
        &id,
        "wait side-only new question",
        Some("side-boundary-message"),
    )
    .await;
    let contexts: Vec<Value> = std::fs::read_to_string(directory.path().join("model-inputs.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let context = contexts
        .iter()
        .find(|value| value["threadId"] == id)
        .unwrap();
    assert_eq!(context["developerInstructions"], instructions);
    let texts: Vec<_> = context["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["content"][0]["text"].as_str())
        .collect();
    assert_eq!(
        texts,
        vec![
            "wait parent-only active task",
            boundary_text,
            "wait side-only new question"
        ],
        "父任务必须仍在边界前，侧边新要求必须位于边界后"
    );
    let requests = harness_engine_requests(directory.path());
    assert_eq!(
        count_engine_method(directory.path(), "thread/inject_items", None),
        1,
        "发送不会再次插入边界，避免把已有侧边要求变成历史参考"
    );
    assert!(!requests.iter().any(|request| {
        request["params"]["threadId"] == parent
            && matches!(
                request["method"].as_str(),
                Some("turn/steer" | "turn/interrupt")
            )
    }));
    let history = read_history_ok(&authorization, &id).await.to_string();
    assert!(history.contains("side-only new question"));
    assert!(!history.contains("parent-only active task"));
    assert!(!history.contains("Side conversation boundary."));
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_inherits_selected_model_effort_and_parent_permissions() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = call_ok(
        &authorization,
        "create",
        json!({"projectId":"project-a","prompt":"wait parent","model":"parent-model",
            "reasoningEffort":"high","permissionMode":"guardian-approvals"}),
    )
    .await;
    let parent = main["threadId"].as_str().unwrap();
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":parent,"contexts":[{
            "turn_id":main["turnId"],"collaboration_mode":{"mode":"plan",
                "settings":{"developer_instructions":null}}}]}))
        .await
        .unwrap();
    let created = call_ok(
        &authorization,
        "createSideThread",
        json!({"threadId":parent,"model":"parent-selected","reasoningEffort":"xhigh"}),
    )
    .await;
    let id = created["threadId"].as_str().unwrap();
    assert_eq!(created["thread"]["model"], "parent-selected");
    assert_eq!(created["thread"]["reasoningEffort"], "xhigh");
    assert_eq!(created["thread"]["permissionMode"], "guardian-approvals");
    assert_eq!(
        created["thread"]["capabilities"]["sessionPermissions"],
        false
    );
    let calls = harness_engine_requests(directory.path());
    let fork = calls
        .iter()
        .find(|call| call["method"] == "thread/fork")
        .unwrap();
    assert_eq!(fork["params"]["model"], "parent-selected");
    assert_eq!(fork["params"]["config"]["model_reasoning_effort"], "xhigh");
    assert_eq!(fork["params"]["config"]["thread_unload_delay_secs"], 0);
    assert_eq!(fork["params"]["config"]["features.goals"], false);
    assert!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/start")
            .all(|call| call["params"]["config"].get("features.goals").is_none()),
        "临时侧边的目标覆盖不能写入主会话"
    );
    assert_eq!(fork["params"]["approvalPolicy"], "on-request");
    assert_eq!(fork["params"]["approvalsReviewer"], "auto_review");
    assert_eq!(fork["params"]["sandbox"], "workspace-write");
    assert_eq!(
        fork["params"]["config"]["sandbox_workspace_write.writable_roots"],
        json!([created["thread"]["cwd"]])
    );
    call_ok(
        &authorization,
        "setPermissions",
        json!({"threadId":parent,"permissionMode":"full-access"}),
    )
    .await;
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":parent,"contexts":[{
            "turn_id":main["turnId"],"collaboration_mode":{"mode":"default",
                "settings":{"developer_instructions":null}}}]}))
        .await
        .unwrap();
    call_ok(
        &authorization,
        "send",
        json!({"threadId":id,"prompt":"wait first side","clientUserMessageId":"inherited-permissions",
            "permissionMode":"full-access","collaborationMode":{"mode":"default"}}),
    )
    .await;
    let second = call_ok(
        &authorization,
        "createSideThread",
        json!({"threadId":parent,"model":"second-selected","reasoningEffort":"low"}),
    )
    .await;
    let second_id = second["threadId"].as_str().unwrap();
    call_ok(
        &authorization,
        "send",
        json!({"threadId":second_id,"prompt":"wait second side","clientUserMessageId":"second-permissions",
            "permissionMode":"read-only"}),
    )
    .await;
    let calls = harness_engine_requests(directory.path());
    let first_turn = calls
        .iter()
        .find(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
        .unwrap();
    assert_eq!(first_turn["params"]["approvalPolicy"], "on-request");
    assert_eq!(first_turn["params"]["approvalsReviewer"], "auto_review");
    assert_eq!(
        first_turn["params"]["sandboxPolicy"]["type"],
        "workspaceWrite"
    );
    assert_eq!(
        first_turn["params"]["collaborationMode"],
        json!({"mode":"plan","settings":{"model":"parent-selected",
            "reasoning_effort":"xhigh","developer_instructions":null}}),
        "父模式后续变化及客户端覆盖不能改变已有侧边的 Plan 模式"
    );
    let second_turn = calls
        .iter()
        .find(|call| call["method"] == "turn/start" && call["params"]["threadId"] == second_id)
        .unwrap();
    assert_eq!(second["thread"]["model"], "second-selected");
    assert_eq!(second["thread"]["reasoningEffort"], "low");
    assert_eq!(second_turn["params"]["approvalPolicy"], "never");
    assert_eq!(
        second_turn["params"]["collaborationMode"],
        json!({"mode":"default","settings":{"model":"second-selected",
            "reasoning_effort":"low","developer_instructions":null}})
    );
    assert_eq!(
        second_turn["params"]["sandboxPolicy"]["type"],
        "dangerFullAccess"
    );
    let failure = call_err(
        &authorization,
        "setPermissions",
        json!({"threadId":id,"permissionMode":"full-access"}),
    )
    .await;
    assert_eq!(api_error_status(&failure), 409);
    assert!(controller.engines.permissions().get(id).await.is_none());
    assert_eq!(
        read_thread_ok(&authorization, id).await["thread"]["permissionMode"],
        "guardian-approvals",
        "父会话后续改变权限不能覆盖已有侧边"
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_mode_uses_retained_history_and_rejects_missing_context() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = call_ok(
        &authorization,
        "create",
        json!({"projectId":"project-a","prompt":"wait mode source"}),
    )
    .await;
    let parent = main["threadId"].as_str().unwrap();
    let turn_id = main["turnId"].as_str().unwrap();
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":parent,"contexts":[
            {"turn_id":turn_id,"collaboration_mode":{"mode":"plan",
                "settings":{"developer_instructions":"mode-fixture"}}},
            {"turn_id":"reverted-turn","collaboration_mode":{"mode":"default"}}
        ],"turns":[
            {"id":turn_id,"status":"completed","items":[]},
            {"id":"standalone-compaction","status":"completed",
                "items":[{"id":"compact","type":"contextCompaction"}]}
        ]}))
        .await
        .unwrap();
    let id = create_side_thread_ok(&authorization, parent).await;
    call_ok(
        &authorization,
        "send",
        json!({"threadId":id,"prompt":"wait inherited mode",
            "clientUserMessageId":"retained-mode","model":"changed-side-model",
            "reasoningEffort":"low"}),
    )
    .await;
    let calls = harness_engine_requests(directory.path());
    let start = calls
        .iter()
        .find(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
        .unwrap();
    assert_eq!(
        start["params"]["collaborationMode"],
        json!({"mode":"plan","settings":{"model":"changed-side-model",
            "reasoning_effort":"low","developer_instructions":"mode-fixture"}}),
        "跳过独立压缩和已回退轮次，保留模式指令并使用侧边当前模型"
    );
    for mode in [Value::Null, json!({"mode":"unsupported"})] {
        let contexts = if mode.is_null() {
            json!([])
        } else {
            json!([{"turn_id":"missing-context","collaboration_mode":mode}])
        };
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":parent,"contexts":contexts,
                "turns":[{"id":"missing-context","status":"completed","items":[]}]}))
            .await
            .unwrap();
        let failure = call_err(
            &authorization,
            "createSideThread",
            json!({"threadId":parent}),
        )
        .await;
        assert_eq!(api_error_status(&failure), 503);
    }
    assert_eq!(
        count_engine_method(directory.path(), "thread/fork", None),
        1,
        "无法确认模式时必须在创建临时分支前失败"
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_mode_reports_only_the_matching_running_compaction() {
    let (directory, auth) = harness_fixture().await;
    let controller = &auth.controller;
    let parent = create_thread_ok(&auth, "project-a", "wait parent").await;
    let compact = "compact-in-progress";
    let event = |method: &str| {
        json!({"method":method,"params":{"threadId":parent,
            "turnId":compact,"item":{"type":"contextCompaction","id":"cut"}}})
    };
    // 摘要列表尚无条目，turn_context 也未落盘；最近的旧轮次即使有模式也不能据此猜测。
    for (turn, events, code, text) in [
        (
            compact,
            json!([event("item/started")]),
            409,
            "主会话正在压缩上下文，请在压缩完成后再创建侧边会话。",
        ),
        (
            "different-turn",
            json!([]),
            503,
            "尚未取得主会话最近轮次的原生协作模式，请稍后重试",
        ),
        (
            compact,
            json!([event("item/completed")]),
            503,
            "尚未取得主会话最近轮次的原生协作模式，请稍后重试",
        ),
    ] {
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":parent,"events":events,
                "turns":[{"id":turn,"status":"inProgress","items":[]}]}))
            .await
            .unwrap();
        let failure = call_err(&auth, "createSideThread", json!({"threadId":parent})).await;
        let failure = failure.downcast_ref::<ApiError>().unwrap();
        assert_eq!(
            (failure.status_code(), failure.message.as_str()),
            (code, text)
        );
    }
    assert!(!has_engine_method(directory.path(), "thread/fork", None));
    for (next, mode) in [("bad-context", "unsupported"), ("ready-context", "plan")] {
        let running = json!({"method":"item/started","params":{"threadId":parent,"turnId":next,
            "item":{"type":"contextCompaction","id":next}}});
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":parent,"events":[running],
                "turns":[{"id":next,"status":"inProgress","items":[]}],
                "contexts":[{"turn_id":next,"collaboration_mode":{"mode":mode}}]}))
            .await
            .unwrap();
        let result = controller
            .call_authorized("createSideThread", json!({"threadId":parent}), &auth)
            .await;
        if mode == "unsupported" {
            assert_eq!(
                result
                    .unwrap_err()
                    .downcast_ref::<ApiError>()
                    .unwrap()
                    .message,
                "无法识别主会话的原生协作模式"
            );
        } else {
            assert!(
                result.unwrap()["threadId"].is_string(),
                "同轮模式已就绪时仍可创建"
            );
        }
    }
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_preserves_native_profiles_and_custom_permission_boundaries() {
    for named in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let sandbox = json!({"type":"workspaceWrite","writableRoots":[directory.path().join("scoped")],
            "networkAccess":false,"excludeTmpdirEnvVar":true,"excludeSlashTmp":true});
        let approval = json!({"reject":{"sandbox_approval":true,"rules":true}});
        write_side_policy(
            directory.path(),
            &json!({"forkPermissions":{
                "approvalPolicy":approval,"approvalsReviewer":"user","sandbox":sandbox,
                "activePermissionProfile":named.then(|| json!({"id":"fixture-restricted-profile"})),
                "runtimeWorkspaceRoots":[directory.path().join("scoped")]
            }}),
        );
        let controller = &authorization.controller;
        let (_parent, id) = create_main_and_side_threads(&authorization, "wait parent").await;
        send_message_ok(&authorization, &id, "wait side", Some("profile-side")).await;
        let calls = harness_engine_requests(directory.path());
        let turn = &calls
            .iter()
            .find(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
            .unwrap()["params"];
        assert_eq!(turn["approvalPolicy"], approval);
        assert_eq!(
            turn["runtimeWorkspaceRoots"],
            json!([directory.path().join("scoped")])
        );
        if named {
            assert_eq!(turn["permissions"], "fixture-restricted-profile");
            assert!(
                turn.get("sandboxPolicy").is_none(),
                "配置 ID 与沙盒覆盖不能同时发送"
            );
        } else {
            assert_eq!(
                turn["sandboxPolicy"], sandbox,
                "不能扩大目录、网络或临时目录权限"
            );
            assert!(turn.get("permissions").is_none());
        }
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_service_side_boundary_failure_never_opens_or_replays_an_unisolated_fork() {
    for (policy, outcome_unknown, inject) in [
        (json!({"boundaryError":-32601}), false, true),
        (
            json!({"boundaryError":-32603,"acceptBoundaryBeforeError":true}),
            false,
            true,
        ),
        (
            json!({"boundaryError":-32603,"acceptBoundaryBeforeError":true,"unsubscribeError":-32603}),
            true,
            true,
        ),
        (json!({"forkPermissions":{"sandbox":null}}), false, false),
    ] {
        let (directory, authorization) = harness_fixture().await;
        write_side_policy(directory.path(), &policy);
        let controller = &authorization.controller;
        let parent =
            create_thread_ok(&authorization, "project-a", "wait parent-only active task").await;
        let failure = call_err(
            &authorization,
            "createSideThread",
            json!({"threadId":parent}),
        )
        .await;
        let failure = failure.downcast_ref::<ApiError>().unwrap();
        assert_eq!(failure.status_code(), 503);
        assert_eq!(failure.outcome_unknown, outcome_unknown);
        assert!(failure.message.contains("侧边会话初始化失败"));
        let requests = harness_engine_requests(directory.path());
        let writes: Vec<_> = requests
            .iter()
            .filter(|request| {
                matches!(
                    request["method"].as_str(),
                    Some("thread/fork" | "thread/inject_items" | "thread/unsubscribe")
                )
            })
            .collect();
        assert_eq!(
            writes.len(),
            if inject { 3 } else { 2 },
            "创建、注入和释放均只能派发一次"
        );
        assert_eq!(writes[0]["method"], "thread/fork");
        assert_eq!(
            writes[1]["method"],
            if inject {
                "thread/inject_items"
            } else {
                "thread/unsubscribe"
            }
        );
        assert_eq!(writes.last().unwrap()["method"], "thread/unsubscribe");
        let id = writes[1]["params"]["threadId"].as_str().unwrap();
        assert_ne!(id, parent);
        assert_eq!(writes.last().unwrap()["params"]["threadId"], id);
        assert_eq!(
            related_threads_ok(&authorization, &parent).await["sideThreads"],
            json!([])
        );
        let _ = call_err(
            &authorization,
            "send",
            json!({"threadId":id,"prompt":"must not run","clientUserMessageId":"unisolated-side"}),
        )
        .await;
        assert!(!has_engine_method(directory.path(), "turn/start", Some(id)));
        let _ = read_thread_ok(&authorization, &parent).await;
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_service_side_idle_presence_expiry_and_persistent_resume() {
    let (directory, authorization, _parent, id) =
        setup_persistent_parent_and_side("父上下文").await;
    let controller = &authorization.controller;
    send_message_ok(&authorization, &id, "持久侧边保留历史", Some("idle-first")).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    controller
        .engines
        .codex()
        .release_idle_sides_for_test()
        .await;
    assert!(!has_engine_method(
        directory.path(),
        "thread/unsubscribe",
        None
    ));
    // 同一设备两个页面分别租约，关闭一页不能使另一页仍在看的侧边被退订。
    for page in ["page-a", "page-b"] {
        set_side_presence(&authorization, &id, page, 1, true).await;
    }
    set_side_presence(&authorization, &id, "page-a", 2, false).await;
    age_and_release_idle_sides(&authorization, &id, 10801).await;
    assert!(!has_engine_method(
        directory.path(),
        "thread/unsubscribe",
        None
    ));
    set_side_presence(&authorization, &id, "page-b", 2, false).await;
    set_side_presence(&authorization, &id, "page-b", 1, true).await;
    age_and_release_idle_sides(&authorization, &id, 10801).await;
    let detail = read_thread_ok(&authorization, &id).await;
    assert_eq!(detail["thread"]["ephemeral"], false);
    assert_ne!(detail["thread"]["sideThreadExpired"], true);
    let history = read_history_ok(&authorization, &id).await;
    assert!(history.to_string().contains("持久侧边保留历史"));
    assert!(
        !has_engine_method(directory.path(), "thread/resume", None),
        "闲置后读取不应恢复执行"
    );
    let sent = send_message_ok(&authorization, &id, "退订后继续", Some("idle-second")).await;
    assert_eq!(sent["deliveryState"], "accepted");
    let requests = harness_engine_requests(directory.path());
    assert_eq!(
        count_engine_method(directory.path(), "thread/unsubscribe", None),
        1
    );
    assert_eq!(
        count_engine_method(directory.path(), "thread/resume", None),
        1
    );
    assert!(!requests.iter().any(|frame| matches!(
        frame["method"].as_str(),
        Some("thread/delete" | "turn/interrupt")
    )));
    tokio::time::sleep(Duration::from_millis(80)).await;
    set_side_presence(&authorization, &id, "lost-page", 1, true).await;
    controller
        .engines
        .codex()
        .expire_side_views_for_test()
        .await;
    age_and_release_idle_sides(&authorization, &id, 10801).await;
    assert_eq!(
        count_engine_method(directory.path(), "thread/unsubscribe", None),
        2,
        "页面直接离开且没有隐藏回执时，过期租约不能永久阻止闲置回收"
    );
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_idle_keeps_running_queue_questions_and_unknown_results() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let (_parent, id) = create_main_and_side_threads(&authorization, "父上下文").await;
    send_message_ok(&authorization, &id, "wait 执行中", Some("idle-active")).await;
    age_and_release_idle_sides(&authorization, &id, 10801).await;
    send_message_ok(&authorization, &id, "队列保留", Some("idle-queued")).await;
    stop_thread_ok(&authorization, &id).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let detail = read_thread_ok(&authorization, &id).await;
            let queue = read_queue_ok(&authorization, &id).await;
            let inactive = detail["thread"]["priority"]["active"] == false
                && detail["thread"]["status"]["type"] == "idle";
            let paused = queue["queuedMessages"]
                .as_array()
                .and_then(|list| list.first())
                .is_some_and(|msg| !msg["pausedReason"].is_null());
            if inactive && paused {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("停止侧边任务后应在超时内进入非活跃态且队列标已暂停");
    age_and_release_idle_sides(&authorization, &id, 10801).await;
    assert!(
        !has_engine_method(directory.path(), "thread/unsubscribe", None),
        "暂停队列也不能被闲置回收清理"
    );
    let queue = read_queue_ok(&authorization, &id).await;
    call_ok(
        &authorization,
        "removeQueued",
        json!({"threadId":id,"messageId":queue["queuedMessages"][0]["id"]}),
    )
    .await;
    // 原生未知状态、待处理问答仍需保留，不能仅依赖计时器判断为空闲。
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"events":[
            {"method":"thread/status/changed","params":{"threadId":id,"status":{"type":"unknown"}}}
        ]}))
        .await
        .unwrap();
    let mut policy = json!({"readOverrides":{}});
    policy["readOverrides"][&id] = json!({"status":{"type":"unknown"}});
    write_side_policy(directory.path(), &policy);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let detail = read_thread_ok(&authorization, &id).await;
            if detail["thread"]["status"]["type"] == "unknown" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("未知状态事件应在超时内写入侧边会话视图");
    age_and_release_idle_sides(&authorization, &id, 10801).await;
    assert!(!has_engine_method(
        directory.path(),
        "thread/unsubscribe",
        None
    ));
    write_side_policy(directory.path(), &json!({}));
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"events":[
            {"method":"thread/status/changed","params":{"threadId":id,"status":{"type":"idle"}}},
            {"id":991,"method":"item/tool/requestUserInput","params":{"threadId":id,"questions":[
                {"id":"idle-question","header":"确认","question":"保留待处理问答","options":[]}
            ]}}
        ]}))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let detail = read_thread_ok(&authorization, &id).await;
            let is_idle = detail["thread"]["status"]["type"] == "idle";
            let has_idle_question = detail["thread"]["requests"].as_array().is_some_and(|reqs| {
                reqs.iter().any(|req| {
                    req["method"] == "item/tool/requestUserInput"
                        && req["params"]["questions"]
                            .as_array()
                            .is_some_and(|qs| qs.iter().any(|q| q["id"] == "idle-question"))
                })
            });
            if is_idle && has_idle_question {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("idle 态与待处理问答 idle-question 应在超时内同步到侧边会话视图");
    age_and_release_idle_sides(&authorization, &id, 10801).await;
    assert!(!has_engine_method(
        directory.path(),
        "thread/unsubscribe",
        None
    ));
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_idle_persistent_overage_and_unknown_unsubscribe() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = create_thread_ok(&authorization, "project-a", "父上下文").await;
    write_persistent_sides_pref(directory.path(), true);
    let mut ids = Vec::new();
    for _ in 0..11 {
        ids.push(create_side_thread_ok(&authorization, &parent).await);
    }
    write_side_policy(directory.path(), &json!({"idleEventBurst": true}));
    let before_burst = controller
        .engines
        .codex()
        .call("events", json!({"cursor": 0}), None)
        .await
        .unwrap();
    tokio::time::timeout(
        Duration::from_secs(10),
        controller.engines.codex().release_idle_sides_for_test(),
    )
    .await
    .expect("回收不能持租约锁等待 RPC，阻断其他会话的流式事件");
    // 1024 条突发事件经容量 512 的异步通道异步刷入投影环形缓冲（MAX_EVENTS=2048），
    // 等待异步消费任务排空全部 1024 条且无队列截断。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let (after_burst, burst_delivered) = loop {
        let after_burst = controller
            .engines
            .codex()
            .call(
                "events",
                json!({"epoch": before_burst["epoch"], "cursor": before_burst["cursor"]}),
                None,
            )
            .await
            .unwrap();
        let burst_delivered = after_burst["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|frame| {
                frame["method"] == "thread/status/changed"
                    && frame["params"]["threadId"] == "idle-background"
                    && frame["params"]["status"]["type"] == "idle"
            })
            .count();
        if burst_delivered >= 1024 || tokio::time::Instant::now() >= deadline {
            break (after_burst, burst_delivered);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert_eq!(
        after_burst["reset"], false,
        "idleEventBurst 回放期间事件队列不应被截断覆盖"
    );
    assert_eq!(
        burst_delivered, 1024,
        "idleEventBurst 的 1024 条后台状态事件应全部送达"
    );
    let requests = harness_engine_requests(directory.path());
    let unsubscribes: Vec<_> = requests
        .iter()
        .filter(|frame| frame["method"] == "thread/unsubscribe")
        .collect();
    assert_eq!(
        unsubscribes.len(),
        1,
        "超过 10 个未活动持久加载项时只回收最早的超出项"
    );
    assert_eq!(unsubscribes[0]["params"]["threadId"], ids[0]);
    write_side_policy(directory.path(), &json!({"idleUnsubscribeError": true}));
    age_and_release_idle_sides(&authorization, &ids[1], 10801).await;
    controller
        .engines
        .codex()
        .release_idle_sides_for_test()
        .await;
    assert_eq!(
        count_engine_method(directory.path(), "thread/unsubscribe", Some(&ids[1])),
        1,
        "退订结果未知不能自动重试或误报成功"
    );
    let detail = read_thread_ok(&authorization, &ids[1]).await;
    assert_ne!(detail["thread"]["sideThreadExpired"], true);
    assert_eq!(detail["thread"]["sideIdleReleaseUnknown"], true);
    let blocked = call_err(
        &authorization,
        "send",
        json!({"threadId":ids[1],"prompt":"不能越过未知退订",
            "clientUserMessageId":"idle-unknown-barrier"}),
    )
    .await;
    assert_eq!(api_error_status(&blocked), 409);
    assert!(
        blocked.to_string().contains("侧边闲置退订结果待核对"),
        "未知退订应拦截后续发送并说明原因，实际：{blocked}"
    );
    assert_eq!(
        count_engine_method(directory.path(), "turn/start", Some(&ids[1])),
        0,
        "未知退订拦截后不得发出 turn/start"
    );
    assert_eq!(
        count_engine_method(directory.path(), "thread/resume", Some(&ids[1])),
        0,
        "未知退订拦截后不得发出 thread/resume"
    );
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_idle_new_view_cancels_before_unsubscribe() {
    let (directory, authorization, _parent, id) =
        setup_persistent_parent_and_side("父上下文").await;
    let controller = &authorization.controller;
    write_side_policy(
        directory.path(),
        &json!({"idleReadDelayMs": 300, "idleReadId": id}),
    );
    let previous = harness_engine_requests(directory.path()).len();
    controller
        .engines
        .codex()
        .age_side_for_test(&id, 10801)
        .await;
    let harness = controller.engines.codex().clone();
    let release = tokio::spawn(async move {
        harness.release_idle_sides_for_test().await;
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !harness_engine_requests(directory.path())
            .iter()
            .skip(previous)
            .any(|frame| frame["method"] == "thread/read" && frame["params"]["threadId"] == id)
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    set_side_presence(&authorization, &id, "reopened-page", 1, true).await;
    release.await.unwrap();
    assert!(
        !has_engine_method(directory.path(), "thread/unsubscribe", None),
        "只读预检期间重新打开侧边时，最终派发必须取消旧闲置候选"
    );
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_idle_temporary_history_and_capacity_removal() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = create_thread_ok(&authorization, "project-a", "父上下文").await;
    let mut ids = Vec::new();
    for _ in 0..17 {
        ids.push(create_side_thread_ok(&authorization, &parent).await);
    }
    // 用户要求移除正文容量兜底：临时侧边不按数量上限提前淘汰，17 个均须保持在线且未退订。
    let related = related_threads_ok(&authorization, &parent).await;
    let listed_ids: std::collections::HashSet<&str> = related["sideThreads"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    for side_id in &ids {
        assert!(
            listed_ids.contains(side_id.as_str()),
            "临时侧边 {side_id} 不得因创建超过 16 个而被容量淘汰"
        );
    }
    assert_eq!(
        count_engine_method(directory.path(), "thread/unsubscribe", None),
        0,
        "临时侧边未达到闲置阈值前不得触发退订"
    );
    let id = &ids[0];
    send_message_ok(
        &authorization,
        id,
        "闲置前已取得的正文",
        Some("idle-temporary"),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    age_and_release_idle_sides(&authorization, id, 10801).await;
    let detail = read_thread_ok(&authorization, id).await;
    assert_eq!(detail["thread"]["sideIdleReleased"], true);
    assert_eq!(detail["thread"]["sideThreadExpired"], true);
    assert_eq!(detail["thread"]["readOnly"], true);
    let history = read_history_ok(&authorization, id).await;
    assert!(history.to_string().contains("闲置前已取得的正文"));
    let send_err = call_err(
        &authorization,
        "send",
        json!({"threadId":id,"prompt":"不自动复活","clientUserMessageId":"idle-expired"}),
    )
    .await;
    assert_eq!(api_error_status(&send_err), 410);
    assert!(
        send_err.to_string().contains("侧边会话已过期"),
        "过期临时侧边发送应返回 410，实际：{send_err}"
    );
    assert_eq!(
        count_engine_method(directory.path(), "turn/start", Some(id)),
        1,
        "过期后拒绝发送不得新增 turn/start"
    );
    assert_eq!(
        count_engine_method(directory.path(), "thread/resume", Some(id)),
        0,
        "过期后拒绝发送不得发出 thread/resume"
    );
    assert_eq!(
        count_engine_method(directory.path(), "thread/unsubscribe", None),
        1
    );
    assert_eq!(
        count_engine_method(directory.path(), "thread/unsubscribe", Some(id)),
        1
    );
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_boundary_initialization_holds_child_lock() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = create_thread_ok(&authorization, "project-a", "父上下文").await;
    write_persistent_sides_pref(directory.path(), true);
    write_side_policy(directory.path(), &json!({"boundaryDelayMs": 500}));
    let create_auth = authorization.clone();
    let creating = tokio::spawn(async move {
        create_auth
            .controller
            .call_authorized("createSideThread", json!({"threadId":parent}), &create_auth)
            .await
    });
    let id = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(frame) = harness_engine_requests(directory.path())
                .iter()
                .find(|frame| frame["method"] == "thread/inject_items")
            {
                return frame["params"]["threadId"].as_str().unwrap().to_owned();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let delete_auth = authorization.clone();
    let deleted_id = id.clone();
    let deleting = tokio::spawn(async move {
        delete_auth
            .controller
            .call_authorized("deleteThread", json!({"threadId":deleted_id}), &delete_auth)
            .await
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        !deleting.is_finished(),
        "边界注入尚未结束，删除必须等待该侧边初始化完成"
    );
    assert!(!has_engine_method(directory.path(), "thread/delete", None));
    let created = creating.await.unwrap().unwrap();
    assert_eq!(created["threadId"], id);
    assert_eq!(deleting.await.unwrap().unwrap()["deleted"], true);
    let saved = read_codex_store_json(directory.path());
    assert!(saved["persistentSides"].get(&id).is_none());
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_boundary_external_unknown_delete_keeps_parent_relation() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = json!({"id":"external-parent","cwd":directory.path(),"ephemeral":false,
        "status":{"type":"idle"},"turns":[]});
    controller.engines.codex().seed_test_subagents(json!({"rows":[parent,{
        "id":"external-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"external-parent",
        "status":{"type":"idle"},"turns":[]
    }]})).await.unwrap();
    std::fs::write(
        directory.path().join("delete-policy.json"),
        r#"{"error":{"code":-32000,"message":"unknown child deletion"}}"#,
    )
    .unwrap();
    let _ = call_err(
        &authorization,
        "deleteThread",
        json!({"threadId":"external-parent"}),
    )
    .await;
    let saved = read_codex_store_json(directory.path());
    assert_eq!(
        saved["deletions"]["external-child"]["attachedToThreadId"],
        "external-parent"
    );
    assert_eq!(saved["deletions"]["external-child"]["state"], "unknown");
    assert!(
        saved["persistentSides"].get("external-child").is_none(),
        "外部侧边不能伪造创建权限快照"
    );
    controller
        .engines
        .codex()
        .seed_test_subagents(json!({"rows":[parent]}))
        .await
        .unwrap();
    let failure = call_err(
        &authorization,
        "deleteThread",
        json!({"threadId":"external-parent"}),
    )
    .await;
    assert!(failure.to_string().contains("尚未确认的删除"), "{failure}");
    assert!(!has_engine_method(
        directory.path(),
        "thread/delete",
        Some("external-parent")
    ));
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_boundary_invalid_snapshot_stays_read_only() {
    let snapshot = json!({"parent":"snapshot-parent","permissions":{"approvalPolicy":"never",
        "approvalsReviewer":"user","sandboxPolicy":{"type":"readOnly"}},
        "collaborationMode":{"mode":"default","settings":{"developer_instructions":null}},
        "permissionMode":"read-only","initialized":true});
    for invalid in [
        json!({"permissions":{}}),
        json!({"collaborationMode":"bad"}),
        json!({"collaborationMode":{"mode":"default","settings":[]}}),
    ] {
        let mut side = snapshot.clone();
        side.as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        let (directory, authorization) =
            harness_fixture_with_store(Some(json!({"persistentSides":{"snapshot-side":side}})))
                .await;
        let controller = &authorization.controller;
        controller.engines.codex().seed_test_subagents(json!({"rows":[{
            "id":"snapshot-side","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"snapshot-parent",
            "status":{"type":"idle"},"turns":[]
        }]})).await.unwrap();
        let view = read_thread_ok(&authorization, "snapshot-side").await;
        assert_eq!(view["thread"]["readOnly"], true);
        let _ = call_err(
            &authorization,
            "send",
            json!({"threadId":"snapshot-side","prompt":"不能扩大权限",
                "clientUserMessageId":"invalid-snapshot"}),
        )
        .await;
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| matches!(
                    frame["method"].as_str(),
                    Some("turn/start" | "thread/resume")
                ))
        );
        disable_and_release_codex(controller).await;
    }
}

async fn assert_delete_rejected_without_native_call(
    directory: &std::path::Path,
    authorization: &HarnessAuthorization,
    rows: Value,
    policy: Value,
    thread_id: &str,
    msg: &str,
) {
    authorization
        .controller
        .engines
        .codex()
        .seed_test_subagents(json!({"rows": rows}))
        .await
        .unwrap();
    write_side_policy(directory, &policy);
    let result = authorization
        .controller
        .call_authorized(
            "deleteThread",
            json!({"threadId": thread_id}),
            authorization,
        )
        .await;
    assert!(result.is_err(), "{msg}");
    assert!(!has_engine_method(directory, "thread/delete", None));
}

#[tokio::test]
async fn harness_service_side_boundary_malformed_attached_pages_never_delete() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    for response in [
        json!({}),
        json!({"data":null,"nextCursor":null}),
        json!({"data":[],"nextCursor":7}),
        json!({"data":[]}),
    ] {
        assert_delete_rejected_without_native_call(
            directory.path(),
            &authorization,
            json!([{
                "id":"page-parent","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},
                "attachedToThreadId":null,"turns":[]
            }]),
            json!({"attachedResponse": &response}),
            "page-parent",
            &format!("不完整的原生关联分页不能作为无侧边的证据：{response}"),
        )
        .await;
    }
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_boundary_delete_rechecks_relation_and_unknown_status() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    for changed in [
        json!({"status":null}),
        json!({"status":{"type":"future-status"}}),
        json!({"attachedToThreadId":"different-parent"}),
        json!({"id":"different-id"}),
    ] {
        assert_delete_rejected_without_native_call(
            directory.path(),
            &authorization,
            json!([
                {"id":"relation-parent","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},"turns":[]},
                {"id":"relation-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"relation-parent",
                    "status":{"type":"idle"},"turns":[]}
            ]),
            json!({"readOverrides":{"relation-child": &changed}}),
            "relation-parent",
            &format!("删除前必须核对准确关联及明确安全状态：{changed}"),
        )
        .await;
    }
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_boundary_read_failure_preserves_other_sessions() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let (parent, temporary) = create_main_and_side_threads(&authorization, "父会话").await;
    write_persistent_sides_pref(directory.path(), true);
    let persistent = create_side_thread_ok(&authorization, &parent).await;
    write_side_policy(directory.path(), &json!({"readFailures": [persistent]}));
    // 让已有的 200ms 只读缓存过期，避免把故障前的成功快照当成故障验证。
    tokio::time::sleep(Duration::from_millis(250)).await;
    let related = related_threads_ok(&authorization, &parent).await;
    assert_eq!(related["sideThreadsComplete"], false);
    assert!(
        related["sideThreadsError"]
            .as_str()
            .is_some_and(|text| text.contains("read failure"))
    );
    assert!(
        related["sideThreads"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == temporary)
    );
    let sidebar = call_ok(&authorization, "sidebar", json!({})).await;
    assert!(
        sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == parent)
    );
    assert!(sidebar["sideThreadsError"].is_string());
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_boundary_overlapping_deletes_do_not_deadlock() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    controller.engines.codex().seed_test_subagents(json!({"rows":[
        {"id":"root","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},"turns":[]},
        {"id":"z-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"root",
            "status":{"type":"idle"},"turns":[]},
        {"id":"a-grandchild","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"z-child",
            "status":{"type":"idle"},"turns":[]}
    ]})).await.unwrap();
    let blocked = crate::keyed_locks::keyed_lock(&controller.engines.codex().locks, "a-grandchild")
        .await
        .lock_owned()
        .await;
    let root_auth = authorization.clone();
    let mut root = tokio::spawn(async move {
        root_auth
            .controller
            .call_authorized("deleteThread", json!({"threadId":"root"}), &root_auth)
            .await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !has_engine_method(directory.path(), "thread/read", Some("a-grandchild")) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let child_auth = authorization.clone();
    let mut child = tokio::spawn(async move {
        child_auth
            .controller
            .call_authorized("deleteThread", json!({"threadId":"z-child"}), &child_auth)
            .await
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(blocked);
    let result = tokio::time::timeout(Duration::from_secs(3), async {
        let root_result = (&mut root).await.unwrap();
        let child_result = (&mut child).await.unwrap();
        assert!(root_result.is_ok(), "{root_result:?}");
        assert!(child_result.is_ok(), "{child_result:?}");
    })
    .await;
    if result.is_err() {
        root.abort();
        child.abort();
    }
    disable_and_release_codex(controller).await;
    assert!(result.is_ok(), "祖先与后代删除不能互相持锁等待");
}

#[tokio::test]
async fn harness_service_side_persistent_setting_restart_queue_and_deletion() {
    let (directory, authorization) = harness_fixture().await;
    std::fs::write(directory.path().join("persistent-fixture"), "").unwrap();
    let controller = &authorization.controller;
    let main = call_ok(
        &authorization,
        "create",
        json!({"projectId":"project-a","prompt":"父会话参考历史","permissionMode":"read-only"}),
    )
    .await;
    let parent = main["threadId"].as_str().unwrap();
    let temporary = call_ok(
        &authorization,
        "createSideThread",
        json!({"threadId": parent}),
    )
    .await;
    assert_eq!(
        temporary["thread"]["ephemeral"], true,
        "缺少偏好时必须默认临时侧边"
    );
    close_side_ok(
        &authorization,
        temporary["threadId"].as_str().unwrap(),
        parent,
    )
    .await;
    write_persistent_sides_pref(directory.path(), true);
    let side = call_ok(
        &authorization,
        "createSideThread",
        json!({"threadId":parent,"permissionMode":"read-only"}),
    )
    .await;
    let id = side["threadId"].as_str().unwrap();
    assert_eq!(side["thread"]["ephemeral"], false);
    assert_eq!(side["thread"]["parentThreadId"], parent);
    assert_eq!(side["thread"]["capabilities"]["sessionPermissions"], false);
    assert_eq!(read_history_ok(&authorization, id).await["data"], json!([]));
    let sent = call_ok(
        &authorization,
        "send",
        json!({"threadId":id,"prompt":"wait 持久侧边正文","clientUserMessageId":"persistent-first",
            "permissionMode":"full-access","collaborationMode":{"mode":"plan"}}),
    )
    .await;
    assert_eq!(sent["deliveryState"], "accepted");
    let queued = send_message_ok(
        &authorization,
        id,
        "保留的持久队列",
        Some("persistent-queued"),
    )
    .await;
    assert_eq!(queued["deliveryState"], "queued");
    let closed = close_side_ok(&authorization, id, parent).await;
    assert_eq!(closed["historyRetained"], true);
    assert_eq!(
        related_threads_ok(&authorization, parent).await["sideThreads"][0]["id"],
        id
    );
    let blocked = call_err(&authorization, "deleteThread", json!({"threadId": parent})).await;
    assert!(blocked.to_string().contains("侧边会话执行中"), "{blocked}");
    stop_thread_ok(&authorization, id).await;
    write_persistent_sides_pref(directory.path(), false);
    disable_and_release_codex(controller).await;

    let (recovered, recovered_auth) =
        recover_codex_controller(directory.path(), &authorization.device, "recovered").await;
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .arg(directory.path().join("engine.cjs"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    install_codex_process(&recovered, &mut command).await;
    let related = related_threads_ok(&recovered_auth, parent).await;
    assert_eq!(
        related["sideThreads"][0]["id"], id,
        "关闭开关和重启不能隐藏已有持久侧边"
    );
    let history = read_history_ok(&recovered_auth, id).await;
    assert!(history.to_string().contains("持久侧边正文"));
    assert!(!history.to_string().contains("父会话参考历史"));
    assert!(
        read_queue_ok(&recovered_auth, id)
            .await
            .to_string()
            .contains("保留的持久队列")
    );
    let detail = read_thread_ok(&recovered_auth, id).await;
    assert_eq!(detail["thread"]["capabilities"]["forkThread"], false);
    for action in ["forkThread", "createSideThread", "pinThread", "editMessage"] {
        assert!(
            recovered
                .call_authorized(
                    action,
                    json!({"threadId":id,"pinned":true}),
                    &recovered_auth
                )
                .await
                .is_err(),
            "{action}"
        );
    }
    call_ok(
        &recovered_auth,
        "send",
        json!({"threadId":id,"prompt":"重启后继续",
            "clientUserMessageId":"persistent-recovered","model":"gpt-6.1-sol","permissionMode":"full-access"}),
    )
    .await;
    let requests = harness_engine_requests(directory.path());
    let forks: Vec<_> = requests
        .iter()
        .filter(|request| request["method"] == "thread/fork")
        .collect();
    assert_eq!(forks[1]["params"]["attachToSource"], true);
    assert!(forks[1]["params"]["config"].get("features.goals").is_none());
    let resumed = requests
        .iter()
        .find(|request| request["method"] == "thread/resume" && request["params"]["threadId"] == id)
        .unwrap();
    assert_eq!(resumed["params"]["sandbox"], "read-only");
    let last = requests
        .iter()
        .rev()
        .find(|request| request["method"] == "turn/start" && request["params"]["threadId"] == id)
        .unwrap();
    assert_eq!(last["params"]["sandboxPolicy"]["type"], "readOnly");
    assert_eq!(last["params"]["collaborationMode"]["mode"], "default");
    assert_eq!(
        last["params"]["collaborationMode"]["settings"]["model"],
        "gpt-6.1-sol"
    );
    let sidebar = call_ok(&recovered_auth, "sidebar", json!({})).await;
    assert!(
        !sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == id)
    );
    finish_codex_turn(&recovered_auth, id).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let goal = call_ok(
        &recovered_auth,
        "setGoal",
        json!({"threadId":id,"prompt":"持久侧边独立目标"}),
    )
    .await;
    assert_eq!(goal["goal"]["objective"], "持久侧边独立目标");
    call_ok(
        &recovered_auth,
        "updateGoal",
        json!({"threadId":id,"operation":"pause",
            "objective":goal["goal"]["objective"],"expectedCreatedAt":goal["goal"]["createdAt"],
            "expectedObjective":goal["goal"]["objective"],"expectedStatus":goal["goal"]["status"]}),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    recovered
        .engines
        .codex()
        .seed_test_subagents(json!({"rows":[
            {"id":"archived-side","attachedToThreadId":parent,"ephemeral":false,"archived":true,
                "cwd":directory.path(),"status":{"type":"idle"},"turns":[]},
            {"id":"nested-side","attachedToThreadId":"archived-side","ephemeral":false,
                "cwd":directory.path(),"status":{"type":"idle"},"turns":[]}
        ]}))
        .await
        .unwrap();
    call_ok(&recovered_auth, "deleteThread", json!({"threadId": parent})).await;
    let saved = read_codex_store_json(directory.path());
    assert!(saved["persistentSides"].get(id).is_none());
    assert!(saved["queues"].get(id).is_none());
    let deletions: Vec<_> = harness_engine_requests(directory.path())
        .into_iter()
        .filter(|request| request["method"] == "thread/delete")
        .map(|request| request["params"]["threadId"].clone())
        .collect();
    assert_eq!(
        deletions,
        vec![
            json!("nested-side"),
            json!("archived-side"),
            json!(id),
            json!(parent)
        ]
    );
    disable_and_release_codex(&recovered).await;
}

#[tokio::test]
async fn harness_service_side_persistent_missing_native_child_keeps_unknown_delete_barrier() {
    let saved = json!({"persistentSides":{"lost-side":{"parent":"delete-parent",
        "permissions":{},"collaborationMode":null,"permissionMode":null,"initialized":true}},
        "deletions":{"lost-side":{"state":"unknown","deviceId":"device","requestId":"original-delete"}}});
    let (directory, authorization) = harness_fixture_with_store(Some(saved)).await;
    let controller = &authorization.controller;
    controller
        .engines
        .codex()
        .seed_test_subagents(json!({"rows":[{
            "id":"delete-parent","cwd":directory.path(),"ephemeral":false,"threadSource":"user",
            "attachedToThreadId":null,"status":{"type":"idle"},"turns":[]
        }]}))
        .await
        .unwrap();
    let failure = call_err(
        &authorization,
        "deleteThread",
        json!({"threadId": "delete-parent"}),
    )
    .await;
    assert!(failure.to_string().contains("尚未确认的删除"), "{failure}");
    assert!(!has_engine_method(directory.path(), "thread/delete", None));
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_service_side_persistent_rejects_old_engine_and_uninitialized_history() {
    for policy in [
        json!({"userAgent":"codex_cli_rs/0.165.0-alpha.9"}),
        json!({"boundaryError":-32000}),
    ] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        write_side_policy(directory.path(), &policy);
        let parent = create_thread_ok(&authorization, "project-a", "父任务").await;
        write_persistent_sides_pref(directory.path(), true);
        let failure = call_err(
            &authorization,
            "createSideThread",
            json!({"threadId":parent}),
        )
        .await;
        if policy.get("userAgent").is_some() {
            assert!(failure.to_string().contains("升级"), "{failure}");
            assert!(!has_engine_method(directory.path(), "thread/fork", None));
        } else {
            assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
            let related = related_threads_ok(&authorization, &parent).await;
            let id = related["sideThreads"][0]["id"].as_str().unwrap();
            let detail = read_thread_ok(&authorization, id).await;
            assert_eq!(detail["thread"]["readOnly"], true);
            let _ = call_err(
                &authorization,
                "send",
                json!({"threadId":id,"prompt":"不能发送","clientUserMessageId":"uninitialized"}),
            )
            .await;
        }
        disable_and_release_codex(controller).await;
    }
}

#[tokio::test]
async fn harness_service_side_create_send_queue_stop_close_stays_in_memory() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = call_ok(
        &authorization,
        "create",
        json!({"projectId":"project-a","prompt":"wait parent","model":"gpt-6.1-sol"}),
    )
    .await;
    let parent = main["threadId"].as_str().unwrap();
    let created = call_ok(
        &authorization,
        "createSideThread",
        json!({"threadId": parent}),
    )
    .await;
    let id = created["threadId"].as_str().unwrap();
    assert_ne!(id, parent);
    assert_eq!(created["thread"]["viewKind"], "side");
    assert_eq!(created["thread"]["readOnly"], false);
    assert_eq!(created["thread"]["ephemeral"], true);
    let empty = read_history_ok(&authorization, id).await;
    assert_eq!(empty["data"], json!([]));
    let payload =
        json!({"threadId":id,"prompt":"wait 侧边专属内容","clientUserMessageId":"side-message-1"});
    let first = call_ok(&authorization, "send", payload.clone()).await;
    let retry = call_ok(&authorization, "send", payload).await;
    assert_eq!(first, retry);
    assert_eq!(first["deliveryState"], "accepted");
    let _ = call_err(
        &authorization,
        "send",
        json!({"threadId":id,"prompt":"执行中改模型","model":"different-model","clientUserMessageId":"side-model-change"}),
    )
    .await;
    let history = read_history_ok(&authorization, id).await;
    assert!(history.to_string().contains("侧边专属内容"));
    assert!(!history.to_string().contains("wait parent"));
    assert_eq!(history["sideHistoryVersion"], 1);
    let queued = send_message_ok(&authorization, id, "追加要求", Some("side-message-2")).await;
    assert_eq!(queued["deliveryState"], "queued");
    assert_eq!(queued["confirmed"], true);
    assert_eq!(queued["queuedMessages"].as_array().unwrap().len(), 1);
    let queued_retry =
        send_message_ok(&authorization, id, "追加要求", Some("side-message-2")).await;
    assert_eq!(queued_retry, queued, "重复提交不能产生第二条队列消息");
    let detail = read_thread_ok(&authorization, id).await;
    assert_eq!(detail["thread"]["queuedMessages"], queued["queuedMessages"]);
    let history = read_history_ok(&authorization, id).await;
    assert!(
        !history.to_string().contains("追加要求"),
        "入队确认不能提前插入正文"
    );
    for action in [
        "createSideThread",
        "deleteThread",
        "pinThread",
        "setGoal",
        "editMessage",
    ] {
        assert!(
            controller
                .call_authorized(action, json!({"threadId":id,"pinned":true}), &authorization)
                .await
                .is_err(),
            "{action}"
        );
    }
    for bad_target in [id, parent] {
        let _ = call_err(
            &authorization,
            "closeSideThread",
            json!({"threadId": bad_target, "parentThreadId": "wrong-parent"}),
        )
        .await;
    }
    stop_thread_ok(&authorization, id).await;
    let paused = read_queue_ok(&authorization, id).await;
    assert_eq!(paused["queuedMessages"][0]["pausedReason"], "消息已暂停");
    let list = related_threads_ok(&authorization, parent).await;
    assert_eq!(list["sideThreads"][0]["id"], id);
    assert_eq!(list["sideThreads"][0]["title"], "wait 侧边专属内容");
    assert!(
        list["sideThreads"][0]["priority"].is_object(),
        "侧边列表保留七种状态所需的原生投影"
    );
    assert_eq!(list["sideThreads"][0]["externalWriter"], false);
    assert!(list["sideThreads"][0]["requests"].is_array());
    assert_eq!(
        list["sideThreads"][0]["scheduledMessageSummary"]["count"],
        0
    );
    let closed = close_side_ok(&authorization, id, parent).await;
    assert_eq!(closed["closed"], true);
    let gone = call_err(&authorization, "history", json!({"threadId": id})).await;
    assert_eq!(api_error_status(&gone), 410);
    let _ = read_thread_ok(&authorization, parent).await;
    let state = read_codex_store_text(directory.path());
    assert!(!state.contains(id));
    assert!(!state.contains("侧边专属内容"));
    let calls = harness_engine_requests(directory.path());
    assert_eq!(
        count_engine_method(directory.path(), "thread/fork", None),
        1
    );
    assert_eq!(
        count_engine_method(directory.path(), "turn/start", Some(id)),
        1
    );
    assert_eq!(
        count_engine_method(directory.path(), "turn/steer", Some(id)),
        0
    );
    assert!(!calls.iter().any(|call| call["params"]["threadId"] == id
        && matches!(
            call["method"].as_str(),
            Some("thread/resume" | "thread/turns/list" | "thread/items/list")
        )));
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_newly_started_related_sides_short_circuits_zero_rpc_until_side_or_event() {
    let (directory, auth) = harness_fixture().await;
    let controller = &auth.controller;

    // 1) 新建主会话 parent1：首次 relatedThreads 须 0 次 thread/read 与 thread/list RPC 返回空关联结果。
    let parent1 = create_thread_ok(&auth, "project-a", "wait first parent").await;
    let read_before_1 = count_engine_method(directory.path(), "thread/read", None);
    let list_before_1 = count_engine_method(directory.path(), "thread/list", None);
    let short_res = related_threads_ok(&auth, &parent1).await;
    assert_eq!(short_res["ok"], true);
    assert_eq!(short_res["threadId"], parent1);
    assert_eq!(short_res["subagents"], json!([]));
    assert_eq!(short_res["completedSubagents"], json!([]));
    assert_eq!(short_res["completedSubagentCount"], 0);
    assert_eq!(short_res["sideThreads"], json!([]));
    assert_eq!(short_res["canCreateSideThread"], true);
    assert_eq!(
        count_engine_method(directory.path(), "thread/read", None),
        read_before_1,
        "新建主会话首次 relatedThreads 不得发起 thread/read RPC"
    );
    assert_eq!(
        count_engine_method(directory.path(), "thread/list", None),
        list_before_1,
        "新建主会话首次 relatedThreads 不得发起 thread/list RPC"
    );

    // 2) 收到 remote/relatedThreadsChanged（related_version > 0）后立即解除短路，发起权威 thread/read 查询。
    controller
        .engines
        .codex()
        .push_test_event(json!({
            "method": "remote/relatedThreadsChanged",
            "params": { "threadId": parent1 }
        }))
        .await;
    let after_event = related_threads_ok(&auth, &parent1).await;
    assert_eq!(after_event["ok"], true);
    assert!(
        count_engine_method(directory.path(), "thread/read", None) > read_before_1,
        "收到 remote/relatedThreadsChanged 后须解除短路并查询权威 thread/read"
    );

    // 3) 新建主会话 parent2：先验证 0 RPC 短路，再创建临时侧边会话并验证立刻返回真实侧边列表。
    let main2 = call_ok(
        &auth,
        "create",
        json!({"projectId": "project-a", "prompt": "wait second parent"}),
    )
    .await;
    let parent2 = main2["threadId"].as_str().unwrap();
    let read_before_2 = count_engine_method(directory.path(), "thread/read", None);
    let list_before_2 = count_engine_method(directory.path(), "thread/list", None);
    let short_res_2 = related_threads_ok(&auth, parent2).await;
    assert_eq!(short_res_2["sideThreads"], json!([]));
    assert_eq!(
        count_engine_method(directory.path(), "thread/read", None),
        read_before_2
    );
    assert_eq!(
        count_engine_method(directory.path(), "thread/list", None),
        list_before_2
    );

    controller
        .engines
        .codex()
        .seed_test_history(json!({
            "threadId": parent2,
            "contexts": [{
                "turn_id": main2["turnId"],
                "collaboration_mode": { "mode": "default", "settings": { "developer_instructions": null } }
            }]
        }))
        .await
        .unwrap();
    let side = call_ok(&auth, "createSideThread", json!({"threadId": parent2})).await;
    let side_id = side["threadId"].as_str().unwrap();
    let read_after_create = count_engine_method(directory.path(), "thread/read", None);
    let after_side = related_threads_ok(&auth, parent2).await;
    assert_eq!(after_side["sideThreads"].as_array().unwrap().len(), 1);
    assert_eq!(after_side["sideThreads"][0]["id"], side_id);
    assert!(
        count_engine_method(directory.path(), "thread/read", None) > read_after_create,
        "创建侧边会话后须解除短路返回权威侧边列表"
    );

    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_newly_started_thread_and_history_fallback_on_empty_rollout_and_recover() {
    let (directory, auth) = harness_fixture().await;
    let controller = &auth.controller;
    let side_policy_path = directory.path().join("side-policy.json");

    // 1) 新建 Codex 主会话并模拟 rollout 空文件（EmptyRolloutMetadata）：
    //    并发 thread / history / workspaceContext 必须单次探查即回退 200（不走 2.5s×N 串行重试失败），
    //    且保留 active 运行态与 null historyFingerprint。
    let created = call_ok(
        &auth,
        "create",
        json!({"projectId": "project-a", "prompt": "wait rollout materialize", "model": "gpt-6.1-terra", "reasoningEffort": "xhigh"}),
    )
    .await;
    let tid = created["threadId"].as_str().unwrap().to_owned();
    std::fs::write(
        &side_policy_path,
        json!({"emptyRolloutThreads": [&tid]}).to_string(),
    )
    .unwrap();

    let started = std::time::Instant::now();
    let (detail, history, ctx) = tokio::join!(
        read_thread_ok(&auth, &tid),
        call_ok(&auth, "history", json!({"threadId": &tid})),
        call_ok(&auth, "workspaceContext", json!({"threadId": &tid}))
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "未物化新建主会话并发读取不应陷入 2.5s×N 串行重试阻塞，实测 {:?}",
        started.elapsed()
    );
    let thread = &detail["thread"];
    assert_eq!(thread["id"], tid);
    assert_eq!(thread["status"]["type"], "active");
    assert_eq!(thread["priority"]["active"], true);
    assert_eq!(thread["historyFingerprint"], Value::Null);
    assert_eq!(thread["messageEditReady"], false);
    assert_eq!(thread["editableMessage"], Value::Null);
    assert_eq!(thread["model"], "gpt-6.1-terra");
    assert_eq!(thread["reasoningEffort"], "xhigh");
    assert_eq!(history["ok"], true);
    assert_eq!(history["data"], json!([]));
    assert_eq!(history["turnsComplete"], true);
    assert_eq!(ctx["ok"], true);
    assert_eq!(ctx["threadId"], tid);

    // 2) 模拟 rollout 刚写出但 SQLite 分页索引仍报 list_turns is not supported yet：
    //    首页 history 与 thread 仍安全回退，而带 cursor 翻页绝不伪造空页。
    std::fs::write(
        &side_policy_path,
        json!({"listTurnsUnsupportedThreads": [&tid]}).to_string(),
    )
    .unwrap();
    let detail_lag = read_thread_ok(&auth, &tid).await;
    let history_lag = call_ok(&auth, "history", json!({"threadId": &tid})).await;
    assert_eq!(detail_lag["thread"]["historyFingerprint"], Value::Null);
    assert_eq!(history_lag["data"], json!([]));
    let paged_err = controller
        .call_authorized(
            "history",
            json!({"threadId": &tid, "cursor": "turns:1"}),
            &auth,
        )
        .await
        .expect_err("带游标翻页不得伪造空页回退");
    assert_eq!(
        paged_err
            .downcast_ref::<ApiError>()
            .map(ApiError::status_code),
        Some(409)
    );

    // 3) rollout 与分页索引落盘后，立即自动切回权威数据，返回真实轮次与非空指纹。
    std::fs::write(&side_policy_path, "{}").unwrap();
    controller
        .engines
        .codex()
        .seed_test_history(json!({
            "threadId": &tid,
            "turns": [{
                "id": created["turnId"],
                "status": "completed",
                "startedAt": 1000,
                "items": [
                    {"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "wait rollout materialize"}]},
                    {"id": "a1", "type": "agentMessage", "text": "done"}
                ]
            }]
        }))
        .await
        .unwrap();
    let detail_mat = read_thread_ok(&auth, &tid).await;
    let history_mat = call_ok(&auth, "history", json!({"threadId": &tid})).await;
    assert!(
        detail_mat["thread"]["historyFingerprint"].is_object(),
        "落盘后须恢复非空权威指纹: {detail_mat}"
    );
    assert_eq!(history_mat["data"].as_array().map(Vec::len), Some(1));
    assert_eq!(history_mat["data"][0]["id"], created["turnId"]);

    // 3b) 已观察到物化成功后，等 200ms ReadCache TTL 过期再模拟空 rollout，
    //     即便仍在 30 秒窗口内也不得静默伪造空历史，必须如实报 503。
    tokio::time::sleep(Duration::from_millis(250)).await;
    std::fs::write(
        &side_policy_path,
        json!({"emptyRolloutThreads": [&tid]}).to_string(),
    )
    .unwrap();
    let corrupted_err = controller
        .call_authorized("history", json!({"threadId": &tid}), &auth)
        .await
        .expect_err("已物化会话后续空 rollout 不得误回退为空历史");
    assert_eq!(
        corrupted_err
            .downcast_ref::<ApiError>()
            .map(ApiError::status_code),
        Some(503)
    );
    std::fs::write(&side_policy_path, "{}").unwrap();

    // 3c) 带活跃目标新建会话时，若 thread/read 与 thread/goal/get 同遇空 rollout，不得以假 null 覆盖内存已有活跃目标。
    let goal_created = call_ok(
        &auth,
        "create",
        json!({"projectId": "project-a", "prompt": "keep active goal", "goalMode": true}),
    )
    .await;
    let goal_tid = goal_created["threadId"].as_str().unwrap().to_owned();
    std::fs::write(
        &side_policy_path,
        json!({
            "emptyRolloutThreads": [&goal_tid],
            "emptyRolloutGoalThreads": [&goal_tid]
        })
        .to_string(),
    )
    .unwrap();
    let goal_detail = read_thread_ok(&auth, &goal_tid).await;
    assert_eq!(
        goal_detail["thread"]["goal"]["status"], "active",
        "未物化期 thread/goal/get 暂不可读时必须保留 projection 活跃目标，不得写回 null"
    );
    assert_eq!(
        goal_detail["thread"]["goal"]["objective"],
        "keep active goal"
    );
    std::fs::write(&side_policy_path, "{}").unwrap();

    // 4) thread/fork 产出的分支会话自带历史，不得命中 thread/start 空历史回退，遇空 rollout 须仍返回 503。
    let forked = call_ok(&auth, "forkThread", json!({"threadId": &tid})).await;
    let forked_id = forked["threadId"].as_str().unwrap().to_owned();
    std::fs::write(
        &side_policy_path,
        json!({"emptyRolloutThreads": [&forked_id]}).to_string(),
    )
    .unwrap();
    let fork_hist_err = controller
        .call_authorized("history", json!({"threadId": &forked_id}), &auth)
        .await
        .expect_err("fork 会话自带历史，空 rollout 不得伪造空历史");
    assert_eq!(
        fork_hist_err
            .downcast_ref::<ApiError>()
            .map(ApiError::status_code),
        Some(503)
    );
    controller.engines.codex().release().await;
}
