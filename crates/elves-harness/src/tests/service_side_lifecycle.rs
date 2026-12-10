//! 服务侧边会话边界隔离、模型/权限继承、空闲回收与持久化生命周期测试。

use super::helpers::*;
use crate::*;

#[tokio::test]
async fn harness_service_side_boundary_separates_active_parent_history_from_new_instructions() {
    let (directory, authorization) = harness_fixture().await;
    std::fs::write(
        directory.path().join("side-policy.json"),
        serde_json::to_vec(&json!({
            "developerInstructions":"Keep the configured project instruction."
        }))
        .unwrap(),
    )
    .unwrap();
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent-only active task"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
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
    assert!(boundary_text.contains(&json!({"threadId":parent}).to_string()));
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
        !requests.iter().any(|request| {
            request["params"]["threadId"] == id && request["method"] == "turn/start"
        }),
        "边界注入不能自行启动侧边任务"
    );
    assert_eq!(
        controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["data"],
        json!([]),
        "边界消息只进入模型上下文，不进入聊天正文"
    );
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait side-only new question","clientUserMessageId":"side-boundary-message"}),
            &authorization,
        )
        .await
        .unwrap();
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
        requests
            .iter()
            .filter(|request| request["method"] == "thread/inject_items")
            .count(),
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
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap()
        .to_string();
    assert!(history.contains("side-only new question"));
    assert!(!history.contains("parent-only active task"));
    assert!(!history.contains("Side conversation boundary."));
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_inherits_selected_model_effort_and_parent_permissions() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent","model":"parent-model",
                "reasoningEffort":"high","permissionMode":"guardian-approvals"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    controller
        .engines
        .harness
        .seed_test_history(json!({"threadId":parent,"contexts":[{
            "turn_id":main["turnId"],"collaboration_mode":{"mode":"plan",
                "settings":{"developer_instructions":null}}}]}))
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent,"model":"parent-selected","reasoningEffort":"xhigh"}),
            &authorization,
        )
        .await
        .unwrap();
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
    controller
        .call_authorized(
            "setPermissions",
            json!({"threadId":parent,"permissionMode":"full-access"}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .engines
        .harness
        .seed_test_history(json!({"threadId":parent,"contexts":[{
            "turn_id":main["turnId"],"collaboration_mode":{"mode":"default",
                "settings":{"developer_instructions":null}}}]}))
        .await
        .unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait first side","clientUserMessageId":"inherited-permissions",
                "permissionMode":"full-access","collaborationMode":{"mode":"default"}}),
            &authorization,
        )
        .await
        .unwrap();
    let second = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent,"model":"second-selected","reasoningEffort":"low"}),
            &authorization,
        )
        .await
        .unwrap();
    let second_id = second["threadId"].as_str().unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":second_id,"prompt":"wait second side","clientUserMessageId":"second-permissions",
                "permissionMode":"read-only"}),
            &authorization,
        )
        .await
        .unwrap();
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
    let failure = controller
        .call_authorized(
            "setPermissions",
            json!({"threadId":id,"permissionMode":"full-access"}),
            &authorization,
        )
        .await
        .unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        409
    );
    assert!(controller.engines.permissions.get(id).await.is_none());
    assert_eq!(
        controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["thread"]["permissionMode"],
        "guardian-approvals",
        "父会话后续改变权限不能覆盖已有侧边"
    );
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_mode_uses_retained_history_and_rejects_missing_context() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait mode source"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let turn_id = main["turnId"].as_str().unwrap();
    controller
        .engines
        .harness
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
    let side = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = side["threadId"].as_str().unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait inherited mode",
                "clientUserMessageId":"retained-mode","model":"changed-side-model",
                "reasoningEffort":"low"}),
            &authorization,
        )
        .await
        .unwrap();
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
            .harness
            .seed_test_history(json!({"threadId":parent,"contexts":contexts,
                "turns":[{"id":"missing-context","status":"completed","items":[]}]}))
            .await
            .unwrap();
        let failure = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent}),
                &authorization,
            )
            .await
            .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<ApiError>().unwrap().status_code(),
            503
        );
    }
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|call| call["method"] == "thread/fork")
            .count(),
        1,
        "无法确认模式时必须在创建临时分支前失败"
    );
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_mode_reports_only_the_matching_running_compaction() {
    let (directory, auth) = harness_fixture().await;
    let controller = &auth.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent"}),
            &auth,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let compact = "compact-in-progress";
    let event = |method: &str| {
        json!({"method":method,"params":{"threadId":parent,
        "turnId":compact,"item":{"type":"contextCompaction","id":"cut"}}})
    };
    let create =
        || controller.call_authorized("createSideThread", json!({"threadId":parent}), &auth);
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
            .harness
            .seed_test_history(json!({"threadId":parent,"events":events,
            "turns":[{"id":turn,"status":"inProgress","items":[]}]}))
            .await
            .unwrap();
        let failure = create().await.unwrap_err();
        let failure = failure.downcast_ref::<ApiError>().unwrap();
        assert_eq!(
            (failure.status_code(), failure.message.as_str()),
            (code, text)
        );
    }
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|c| c["method"] == "thread/fork")
    );
    for (next, mode) in [("bad-context", "unsupported"), ("ready-context", "plan")] {
        let running = json!({"method":"item/started","params":{"threadId":parent,"turnId":next,
            "item":{"type":"contextCompaction","id":next}}});
        controller
            .engines
            .harness
            .seed_test_history(json!({"threadId":parent,"events":[running],
            "turns":[{"id":next,"status":"inProgress","items":[]}],
            "contexts":[{"turn_id":next,"collaboration_mode":{"mode":mode}}]}))
            .await
            .unwrap();
        let result = create().await;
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
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_preserves_native_profiles_and_custom_permission_boundaries() {
    for named in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let sandbox = json!({"type":"workspaceWrite","writableRoots":[directory.path().join("scoped")],
            "networkAccess":false,"excludeTmpdirEnvVar":true,"excludeSlashTmp":true});
        let approval = json!({"reject":{"sandbox_approval":true,"rules":true}});
        std::fs::write(
            directory.path().join("side-policy.json"),
            serde_json::to_vec(&json!({"forkPermissions":{
                "approvalPolicy":approval,"approvalsReviewer":"user","sandbox":sandbox,
                "activePermissionProfile":named.then(|| json!({"id":"fixture-restricted-profile"})),
                "runtimeWorkspaceRoots":[directory.path().join("scoped")]
            }}))
            .unwrap(),
        )
        .unwrap();
        let controller = &authorization.controller;
        let main = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait parent"}),
                &authorization,
            )
            .await
            .unwrap();
        let created = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":main["threadId"]}),
                &authorization,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait side","clientUserMessageId":"profile-side"}),
                &authorization,
            )
            .await
            .unwrap();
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
        controller.engines.harness.release().await;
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
        std::fs::write(
            directory.path().join("side-policy.json"),
            serde_json::to_vec(&policy).unwrap(),
        )
        .unwrap();
        let controller = &authorization.controller;
        let main = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait parent-only active task"}),
                &authorization,
            )
            .await
            .unwrap();
        let parent = main["threadId"].as_str().unwrap();
        let failure = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent}),
                &authorization,
            )
            .await
            .unwrap_err();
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
            controller
                .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
                .await
                .unwrap()["sideThreads"],
            json!([])
        );
        assert!(
            controller
                .call_authorized(
                    "send",
                    json!({"threadId":id,"prompt":"must not run","clientUserMessageId":"unisolated-side"}),
                    &authorization,
                )
                .await
                .is_err(),
            "即使关闭结果未知，也不能绕过登记向未初始化侧边发送"
        );
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|request| {
                    request["params"]["threadId"] == id && request["method"] == "turn/start"
                })
        );
        assert!(
            controller
                .call_authorized("thread", json!({"threadId":parent}), &authorization)
                .await
                .is_ok(),
            "边界失败不能关闭父会话"
        );
        controller.engines.harness.release().await;
    }
}

#[tokio::test]
async fn harness_service_side_idle_presence_expiry_and_persistent_resume() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"父上下文"}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
    )
    .unwrap();
    let id = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"持久侧边保留历史",
        "clientUserMessageId":"idle-first"}),
            &authorization,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/unsubscribe")
    );
    // 同一设备两个页面分别租约，关闭一页不能使另一页仍在看的侧边被退订。
    for page in ["page-a", "page-b"] {
        controller
            .call_authorized(
                "sidePresence",
                json!({"threadId":id,"viewId":page,"sequence":1,"visible":true}),
                &authorization,
            )
            .await
            .unwrap();
    }
    controller
        .call_authorized(
            "sidePresence",
            json!({"threadId":id,"viewId":"page-a","sequence":2,"visible":false}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .engines
        .harness
        .age_side_for_test(&id, 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/unsubscribe")
    );
    controller
        .call_authorized(
            "sidePresence",
            json!({"threadId":id,"viewId":"page-b","sequence":2,"visible":false}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "sidePresence",
            json!({"threadId":id,"viewId":"page-b","sequence":1,"visible":true}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .engines
        .harness
        .age_side_for_test(&id, 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["ephemeral"], false);
    assert_ne!(detail["thread"]["sideThreadExpired"], true);
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(history.to_string().contains("持久侧边保留历史"));
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/resume"),
        "闲置后读取不应恢复执行"
    );
    let sent = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"退订后继续",
        "clientUserMessageId":"idle-second"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(sent["deliveryState"], "accepted");
    let requests = harness_engine_requests(directory.path());
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "thread/unsubscribe")
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "thread/resume")
            .count(),
        1
    );
    assert!(!requests.iter().any(|frame| matches!(
        frame["method"].as_str(),
        Some("thread/delete" | "turn/interrupt")
    )));
    tokio::time::sleep(Duration::from_millis(80)).await;
    controller
        .call_authorized(
            "sidePresence",
            json!({"threadId":id,"viewId":"lost-page","sequence":1,"visible":true}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .engines
        .harness
        .expire_side_views_for_test()
        .await;
    controller
        .engines
        .harness
        .age_side_for_test(&id, 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/unsubscribe")
            .count(),
        2,
        "页面直接离开且没有隐藏回执时，过期租约不能永久阻止闲置回收"
    );
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_idle_keeps_running_queue_questions_and_unknown_results() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"父上下文"}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait 执行中",
        "clientUserMessageId":"idle-active"}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .engines
        .harness
        .age_side_for_test(&id, 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"队列保留",
        "clientUserMessageId":"idle-queued"}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    controller
        .engines
        .harness
        .age_side_for_test(&id, 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/unsubscribe"),
        "暂停队列也不能被闲置回收清理"
    );
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    controller
        .call_authorized(
            "removeQueued",
            json!({"threadId":id,"messageId":queue["queuedMessages"][0]["id"]}),
            &authorization,
        )
        .await
        .unwrap();
    // 原生未知状态、待处理问答仍需保留，不能仅依赖计时器判断为空闲。
    controller
        .engines
        .harness
        .seed_test_history(json!({"threadId":id,"events":[
            {"method":"thread/status/changed","params":{"threadId":id,"status":{"type":"unknown"}}}
        ]}))
        .await
        .unwrap();
    let mut policy = json!({"readOverrides":{}});
    policy["readOverrides"][&id] = json!({"status":{"type":"unknown"}});
    std::fs::write(
        directory.path().join("side-policy.json"),
        policy.to_string(),
    )
    .unwrap();
    controller
        .engines
        .harness
        .age_side_for_test(&id, 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/unsubscribe")
    );
    std::fs::write(directory.path().join("side-policy.json"), "{}").unwrap();
    controller
        .engines
        .harness
        .seed_test_history(json!({"threadId":id,"events":[
            {"method":"thread/status/changed","params":{"threadId":id,"status":{"type":"idle"}}},
            {"id":991,"method":"item/tool/requestUserInput","params":{"threadId":id,"questions":[
                {"id":"idle-question","header":"确认","question":"保留待处理问答","options":[]}
            ]}}
        ]}))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    controller
        .engines
        .harness
        .age_side_for_test(&id, 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/unsubscribe")
    );
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_idle_persistent_overage_and_unknown_unsubscribe() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"父上下文"}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
    )
    .unwrap();
    let mut ids = Vec::new();
    for _ in 0..11 {
        ids.push(
            controller
                .call_authorized(
                    "createSideThread",
                    json!({"threadId":parent}),
                    &authorization,
                )
                .await
                .unwrap()["threadId"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    std::fs::write(
        directory.path().join("side-policy.json"),
        r#"{"idleEventBurst":true}"#,
    )
    .unwrap();
    tokio::time::timeout(
        Duration::from_secs(10),
        controller.engines.harness.release_idle_sides_for_test(),
    )
    .await
    .expect("回收不能持租约锁等待 RPC，阻断其他会话的流式事件");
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
    std::fs::write(
        directory.path().join("side-policy.json"),
        r#"{"idleUnsubscribeError":true}"#,
    )
    .unwrap();
    controller
        .engines
        .harness
        .age_side_for_test(&ids[1], 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/unsubscribe"
                && frame["params"]["threadId"] == ids[1])
            .count(),
        1,
        "退订结果未知不能自动重试或误报成功"
    );
    let detail = controller
        .call_authorized("thread", json!({"threadId":ids[1]}), &authorization)
        .await
        .unwrap();
    assert_ne!(detail["thread"]["sideThreadExpired"], true);
    assert_eq!(detail["thread"]["sideIdleReleaseUnknown"], true);
    assert!(
        controller
            .call_authorized(
                "send",
                json!({"threadId":ids[1],"prompt":"不能越过未知退订",
        "clientUserMessageId":"idle-unknown-barrier"}),
                &authorization
            )
            .await
            .is_err()
    );
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_idle_new_view_cancels_before_unsubscribe() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"父上下文"}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
    )
    .unwrap();
    let id = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    std::fs::write(
        directory.path().join("side-policy.json"),
        json!({"idleReadDelayMs":300,"idleReadId":id}).to_string(),
    )
    .unwrap();
    let previous = harness_engine_requests(directory.path()).len();
    controller
        .engines
        .harness
        .age_side_for_test(&id, 10801)
        .await;
    let harness = controller.engines.harness.clone();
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
    controller
        .call_authorized(
            "sidePresence",
            json!({"threadId":id,"viewId":"reopened-page",
        "sequence":1,"visible":true}),
            &authorization,
        )
        .await
        .unwrap();
    release.await.unwrap();
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/unsubscribe"),
        "只读预检期间重新打开侧边时，最终派发必须取消旧闲置候选"
    );
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_idle_temporary_history_and_capacity_removal() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"父上下文"}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut ids = Vec::new();
    for _ in 0..17 {
        ids.push(
            controller
                .call_authorized(
                    "createSideThread",
                    json!({"threadId":parent}),
                    &authorization,
                )
                .await
                .unwrap()["threadId"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    let id = &ids[0];
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"闲置前已取得的正文",
        "clientUserMessageId":"idle-temporary"}),
            &authorization,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    controller
        .engines
        .harness
        .age_side_for_test(id, 10801)
        .await;
    controller
        .engines
        .harness
        .release_idle_sides_for_test()
        .await;
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["sideIdleReleased"], true);
    assert_eq!(detail["thread"]["readOnly"], true);
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(history.to_string().contains("闲置前已取得的正文"));
    assert!(
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"不自动复活",
        "clientUserMessageId":"idle-expired"}),
                &authorization
            )
            .await
            .is_err()
    );
    let requests = harness_engine_requests(directory.path());
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "thread/unsubscribe")
            .count(),
        1
    );
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_initialization_holds_child_lock() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"父上下文"}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
    )
    .unwrap();
    std::fs::write(
        directory.path().join("side-policy.json"),
        r#"{"boundaryDelayMs":500}"#,
    )
    .unwrap();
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
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/delete")
    );
    let created = creating.await.unwrap().unwrap();
    assert_eq!(created["threadId"], id);
    assert_eq!(deleting.await.unwrap().unwrap()["deleted"], true);
    let saved: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert!(saved["persistentSides"].get(&id).is_none());
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_external_unknown_delete_keeps_parent_relation() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = json!({"id":"external-parent","cwd":directory.path(),"ephemeral":false,
        "status":{"type":"idle"},"turns":[]});
    controller.engines.harness.seed_test_subagents(json!({"rows":[parent,{
        "id":"external-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"external-parent",
        "status":{"type":"idle"},"turns":[]
    }]})).await.unwrap();
    std::fs::write(
        directory.path().join("delete-policy.json"),
        r#"{"error":{"code":-32000,"message":"unknown child deletion"}}"#,
    )
    .unwrap();
    assert!(
        controller
            .call_authorized(
                "deleteThread",
                json!({"threadId":"external-parent"}),
                &authorization
            )
            .await
            .is_err()
    );
    let saved: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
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
        .harness
        .seed_test_subagents(json!({"rows":[parent]}))
        .await
        .unwrap();
    let failure = controller
        .call_authorized(
            "deleteThread",
            json!({"threadId":"external-parent"}),
            &authorization,
        )
        .await
        .unwrap_err();
    assert!(failure.to_string().contains("尚未确认的删除"), "{failure}");
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/delete"
                && frame["params"]["threadId"] == "external-parent")
    );
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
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
        controller.engines.harness.seed_test_subagents(json!({"rows":[{
            "id":"snapshot-side","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"snapshot-parent",
            "status":{"type":"idle"},"turns":[]
        }]})).await.unwrap();
        let view = controller
            .call_authorized(
                "thread",
                json!({"threadId":"snapshot-side"}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(view["thread"]["readOnly"], true);
        assert!(
            controller
                .call_authorized(
                    "send",
                    json!({"threadId":"snapshot-side","prompt":"不能扩大权限",
            "clientUserMessageId":"invalid-snapshot"}),
                    &authorization
                )
                .await
                .is_err()
        );
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| matches!(
                    frame["method"].as_str(),
                    Some("turn/start" | "thread/resume")
                ))
        );
        controller
            .engines
            .harness
            .enabled
            .store(false, Ordering::Release);
        controller.engines.harness.release().await;
    }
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
        controller.engines.harness.seed_test_subagents(json!({"rows":[{
            "id":"page-parent","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},
            "attachedToThreadId":null,"turns":[]
        }]})).await.unwrap();
        std::fs::write(
            directory.path().join("side-policy.json"),
            json!({"attachedResponse":response}).to_string(),
        )
        .unwrap();
        let result = controller
            .call_authorized(
                "deleteThread",
                json!({"threadId":"page-parent"}),
                &authorization,
            )
            .await;
        assert!(
            result.is_err(),
            "不完整的原生关联分页不能作为无侧边的证据：{response}"
        );
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/delete")
        );
    }
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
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
        controller.engines.harness.seed_test_subagents(json!({"rows":[
            {"id":"relation-parent","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},"turns":[]},
            {"id":"relation-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"relation-parent",
                "status":{"type":"idle"},"turns":[]}
        ]})).await.unwrap();
        std::fs::write(
            directory.path().join("side-policy.json"),
            json!({"readOverrides":{"relation-child":changed}}).to_string(),
        )
        .unwrap();
        let result = controller
            .call_authorized(
                "deleteThread",
                json!({"threadId":"relation-parent"}),
                &authorization,
            )
            .await;
        assert!(
            result.is_err(),
            "删除前必须核对准确关联及明确安全状态：{changed}"
        );
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/delete")
        );
    }
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_read_failure_preserves_other_sessions() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"父会话"}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let temporary = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .clone();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
    )
    .unwrap();
    let persistent = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    std::fs::write(
        directory.path().join("side-policy.json"),
        json!({"readFailures":[persistent]}).to_string(),
    )
    .unwrap();
    // 让已有的 200ms 只读缓存过期，避免把故障前的成功快照当成故障验证。
    tokio::time::sleep(Duration::from_millis(250)).await;
    let related = controller
        .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
        .await
        .unwrap();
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
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert!(
        sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == parent)
    );
    assert!(sidebar["sideThreadsError"].is_string());
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_overlapping_deletes_do_not_deadlock() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    controller.engines.harness.seed_test_subagents(json!({"rows":[
        {"id":"root","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},"turns":[]},
        {"id":"z-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"root",
            "status":{"type":"idle"},"turns":[]},
        {"id":"a-grandchild","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"z-child",
            "status":{"type":"idle"},"turns":[]}
    ]})).await.unwrap();
    let blocked = controller
        .engines
        .harness
        .thread_lock("a-grandchild")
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
        while !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| {
                frame["method"] == "thread/read" && frame["params"]["threadId"] == "a-grandchild"
            })
        {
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
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
    assert!(result.is_ok(), "祖先与后代删除不能互相持锁等待");
}

#[tokio::test]
async fn harness_service_side_persistent_setting_restart_queue_and_deletion() {
    let (directory, authorization) = harness_fixture().await;
    std::fs::write(directory.path().join("persistent-fixture"), "").unwrap();
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"父会话参考历史","permissionMode":"read-only"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let temporary = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(
        temporary["thread"]["ephemeral"], true,
        "缺少偏好时必须默认临时侧边"
    );
    controller
        .call_authorized(
            "closeSideThread",
            json!({"threadId":temporary["threadId"],"parentThreadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
    )
    .unwrap();
    let side = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent,"permissionMode":"read-only"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = side["threadId"].as_str().unwrap();
    assert_eq!(side["thread"]["ephemeral"], false);
    assert_eq!(side["thread"]["parentThreadId"], parent);
    assert_eq!(side["thread"]["capabilities"]["sessionPermissions"], false);
    assert_eq!(
        controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["data"],
        json!([])
    );
    let sent = controller.call_authorized("send",
        json!({"threadId":id,"prompt":"wait 持久侧边正文","clientUserMessageId":"persistent-first",
            "permissionMode":"full-access","collaborationMode":{"mode":"plan"}}), &authorization).await.unwrap();
    assert_eq!(sent["deliveryState"], "accepted");
    let queued = controller.call_authorized("send",
        json!({"threadId":id,"prompt":"保留的持久队列","clientUserMessageId":"persistent-queued"}), &authorization).await.unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    let closed = controller
        .call_authorized(
            "closeSideThread",
            json!({"threadId":id,"parentThreadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(closed["historyRetained"], true);
    assert_eq!(
        controller
            .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
            .await
            .unwrap()["sideThreads"][0]["id"],
        id
    );
    let blocked = controller
        .call_authorized("deleteThread", json!({"threadId":parent}), &authorization)
        .await
        .unwrap_err();
    assert!(blocked.to_string().contains("侧边会话执行中"), "{blocked}");
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":false}}}"#,
    )
    .unwrap();
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;

    let recovered = HarnessController::new(directory.path().to_owned()).unwrap();
    recovered.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    recovered.tunnel.running.store(true, Ordering::SeqCst);
    recovered
        .auth
        .state
        .lock()
        .await
        .devices
        .push(authorization.device.clone());
    let recovered_auth = recovered.authorization(authorization.device.clone(), Some("recovered"));
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .arg(directory.path().join("engine.cjs"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    recovered
        .engines
        .harness
        .install_test_process(
            crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap(),
        )
        .await;
    let related = recovered
        .call_authorized(
            "relatedThreads",
            json!({"threadId":parent}),
            &recovered_auth,
        )
        .await
        .unwrap();
    assert_eq!(
        related["sideThreads"][0]["id"], id,
        "关闭开关和重启不能隐藏已有持久侧边"
    );
    let history = recovered
        .call_authorized("history", json!({"threadId":id}), &recovered_auth)
        .await
        .unwrap();
    assert!(history.to_string().contains("持久侧边正文"));
    assert!(!history.to_string().contains("父会话参考历史"));
    assert!(
        recovered
            .call_authorized("queue", json!({"threadId":id}), &recovered_auth)
            .await
            .unwrap()
            .to_string()
            .contains("保留的持久队列")
    );
    let detail = recovered
        .call_authorized("thread", json!({"threadId":id}), &recovered_auth)
        .await
        .unwrap();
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
    recovered.call_authorized("send", json!({"threadId":id,"prompt":"重启后继续",
        "clientUserMessageId":"persistent-recovered","model":"gpt-6.1-sol","permissionMode":"full-access"}), &recovered_auth).await.unwrap();
    let requests: Vec<Value> = std::fs::read_to_string(directory.path().join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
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
    let sidebar = recovered
        .call_authorized("sidebar", json!({}), &recovered_auth)
        .await
        .unwrap();
    assert!(
        !sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == id)
    );
    recovered
        .engines
        .harness
        .seed_test_history(json!({"threadId":id,"finish":true}))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let goal = recovered
        .call_authorized(
            "setGoal",
            json!({"threadId":id,"prompt":"持久侧边独立目标"}),
            &recovered_auth,
        )
        .await
        .unwrap();
    assert_eq!(goal["goal"]["objective"], "持久侧边独立目标");
    recovered
        .call_authorized(
            "updateGoal",
            json!({"threadId":id,"operation":"pause",
        "objective":goal["goal"]["objective"],"expectedCreatedAt":goal["goal"]["createdAt"],
        "expectedObjective":goal["goal"]["objective"],"expectedStatus":goal["goal"]["status"]}),
            &recovered_auth,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    recovered
        .engines
        .harness
        .seed_test_subagents(json!({"rows":[
            {"id":"archived-side","attachedToThreadId":parent,"ephemeral":false,"archived":true,
                "cwd":directory.path(),"status":{"type":"idle"},"turns":[]},
            {"id":"nested-side","attachedToThreadId":"archived-side","ephemeral":false,
                "cwd":directory.path(),"status":{"type":"idle"},"turns":[]}
        ]}))
        .await
        .unwrap();
    recovered
        .call_authorized("deleteThread", json!({"threadId":parent}), &recovered_auth)
        .await
        .unwrap();
    let saved: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert!(saved["persistentSides"].get(id).is_none());
    assert!(saved["queues"].get(id).is_none());
    let requests: Vec<Value> = std::fs::read_to_string(directory.path().join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let deletions: Vec<_> = requests
        .iter()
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
    recovered
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    recovered.engines.harness.release().await;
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
        .harness
        .seed_test_subagents(json!({"rows":[{
            "id":"delete-parent","cwd":directory.path(),"ephemeral":false,"threadSource":"user",
            "attachedToThreadId":null,"status":{"type":"idle"},"turns":[]
        }]}))
        .await
        .unwrap();
    let failure = controller
        .call_authorized(
            "deleteThread",
            json!({"threadId":"delete-parent"}),
            &authorization,
        )
        .await
        .unwrap_err();
    assert!(failure.to_string().contains("尚未确认的删除"), "{failure}");
    assert!(
        !std::fs::read_to_string(directory.path().join("requests.jsonl"))
            .unwrap()
            .contains("\"thread/delete\"")
    );
    controller
        .engines
        .harness
        .enabled
        .store(false, Ordering::Release);
    controller.engines.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_persistent_rejects_old_engine_and_uninitialized_history() {
    for policy in [
        json!({"userAgent":"codex_cli_rs/0.165.0-alpha.9"}),
        json!({"boundaryError":-32000}),
    ] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        std::fs::write(
            directory.path().join("side-policy.json"),
            policy.to_string(),
        )
        .unwrap();
        let parent = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"父任务"}),
                &authorization,
            )
            .await
            .unwrap()["threadId"]
            .as_str()
            .unwrap()
            .to_owned();
        crate::storage::test_write(
            directory.path(),
            crate::storage::Domain::InstancePreferences,
            r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
        )
        .unwrap();
        let failure = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent}),
                &authorization,
            )
            .await
            .unwrap_err();
        if policy.get("userAgent").is_some() {
            assert!(failure.to_string().contains("升级"), "{failure}");
            assert!(
                !std::fs::read_to_string(directory.path().join("requests.jsonl"))
                    .unwrap()
                    .contains("\"thread/fork\"")
            );
        } else {
            assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
            let related = controller
                .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
                .await
                .unwrap();
            let id = related["sideThreads"][0]["id"].as_str().unwrap();
            let detail = controller
                .call_authorized("thread", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            assert_eq!(detail["thread"]["readOnly"], true);
            assert!(controller.call_authorized("send", json!({"threadId":id,"prompt":"不能发送","clientUserMessageId":"uninitialized"}),
                &authorization).await.is_err());
        }
        controller
            .engines
            .harness
            .enabled
            .store(false, Ordering::Release);
        controller.engines.harness.release().await;
    }
}

#[tokio::test]
async fn harness_service_side_create_send_queue_stop_close_stays_in_memory() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({
                "projectId":"project-a","prompt":"wait parent","model":"gpt-6.1-sol"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    assert_ne!(id, parent);
    assert_eq!(created["thread"]["viewKind"], "side");
    assert_eq!(created["thread"]["readOnly"], false);
    assert_eq!(created["thread"]["ephemeral"], true);
    let empty = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(empty["data"], json!([]));
    let payload =
        json!({"threadId":id,"prompt":"wait 侧边专属内容","clientUserMessageId":"side-message-1"});
    let first = controller
        .call_authorized("send", payload.clone(), &authorization)
        .await
        .unwrap();
    let retry = controller
        .call_authorized("send", payload.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(first, retry);
    assert_eq!(first["deliveryState"], "accepted");
    assert!(controller.call_authorized("send",json!({
        "threadId":id,"prompt":"执行中改模型","model":"different-model","clientUserMessageId":"side-model-change"
    }),&authorization).await.is_err());
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(history.to_string().contains("侧边专属内容"));
    assert!(!history.to_string().contains("wait parent"));
    assert_eq!(history["sideHistoryVersion"], 1);
    let queued = controller
        .call_authorized(
            "send",
            json!({
                "threadId":id,"prompt":"追加要求","clientUserMessageId":"side-message-2"
            }),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    assert_eq!(queued["confirmed"], true);
    assert_eq!(queued["queuedMessages"].as_array().unwrap().len(), 1);
    let queued_retry = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"追加要求","clientUserMessageId":"side-message-2"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(queued_retry, queued, "重复提交不能产生第二条队列消息");
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["queuedMessages"], queued["queuedMessages"]);
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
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
    assert!(
        controller
            .call_authorized(
                "closeSideThread",
                json!({
                    "threadId":id,"parentThreadId":"wrong-parent"
                }),
                &authorization
            )
            .await
            .is_err()
    );
    assert!(
        controller
            .call_authorized(
                "closeSideThread",
                json!({
                    "threadId":parent,"parentThreadId":"wrong-parent"
                }),
                &authorization
            )
            .await
            .is_err()
    );
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let paused = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(paused["queuedMessages"][0]["pausedReason"], "消息已暂停");
    let list = controller
        .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
        .await
        .unwrap();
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
    let closed = controller
        .call_authorized(
            "closeSideThread",
            json!({
                "threadId":id,"parentThreadId":parent
            }),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(closed["closed"], true);
    assert_eq!(
        controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        410
    );
    assert!(
        controller
            .call_authorized("thread", json!({"threadId":parent}), &authorization)
            .await
            .is_ok()
    );
    let state = crate::storage::test_read(directory.path(), crate::storage::Domain::Codex)
        .map(|bytes| String::from_utf8(bytes).unwrap())
        .unwrap();
    assert!(!state.contains(id));
    assert!(!state.contains("侧边专属内容"));
    let calls: Vec<Value> = std::fs::read_to_string(directory.path().join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/fork")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/steer" && call["params"]["threadId"] == id)
            .count(),
        0
    );
    assert!(!calls.iter().any(|call| call["params"]["threadId"] == id
        && matches!(
            call["method"].as_str(),
            Some("thread/resume" | "thread/turns/list" | "thread/items/list")
        )));
    controller.engines.harness.release().await;
}
