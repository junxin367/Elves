//! 近期优先级、连接与 Harness 诊断、存储交接、多实例只读/子代理隔离、原生置顶、Prompt 优化与 Claude Recap 测试。

use super::helpers::*;
use crate::http_api::*;
use crate::*;
use async_trait::async_trait;

#[tokio::test]
async fn receipt_http_rejection_preserves_not_sent_and_unknown_evidence() {
    for code in [409, 503, 504] {
        for unknown in [false, true] {
            let message = "  原生错误\n保留原文  ";
            let error = ApiError::new(code, message).with_outcome_unknown(unknown);
            let response = error.into_response();
            assert_eq!(response.status().as_u16(), code);
            let body = axum::body::to_bytes(response.into_body(), 8192)
                .await
                .unwrap();
            let value: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(value["message"], message);
            assert_eq!(value["notSent"] == true, !unknown);
            assert_eq!(value["outcomeUnknown"] == true, unknown);
        }
    }
}

#[tokio::test]
async fn recent_priority_is_shared_across_authorized_clients_and_preserved_when_read() {
    struct PriorityCatalog(std::sync::Mutex<Value>);
    #[async_trait]
    impl TestRemoteBackend for PriorityCatalog {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            let mut catalog = self.0.lock().unwrap();
            match action {
                "sidebar" => Ok(catalog.clone()),
                "markRead" => {
                    for row in catalog["recent"].as_array_mut().unwrap() {
                        if row["id"] == payload["threadId"] {
                            row["hasUnreadTurn"] = json!(false);
                        }
                    }
                    Ok(json!({"ok":true}))
                }
                _ => anyhow::bail!("优先事项清除不允许调用原生写操作：{action}"),
            }
        }
    }
    let (dir, remote) = harness_authorization_fixture(None).await;
    let controller = &remote.controller;
    let desktop = Device {
        id: "priority-desktop".into(),
        key_id: desktop::DEVICE_KEY_ID.into(),
        ..remote.device.clone()
    };
    controller
        .auth
        .set_desktop_device_for_test(Some(desktop.clone()))
        .await;
    controller.auth.set_desktop_running_for_test(true);
    let local = controller.authorization(desktop, None);
    let catalog = Arc::new(PriorityCatalog(std::sync::Mutex::new(json!({"ok":true,
    "nativeBridge":"harness","complete":true,"sideThreadsComplete":true,"projects":[],"pinnedThreads":[],
    "recent":[
        {"id":"unread","status":{"type":"idle"},"hasUnreadTurn":true},
        {"id":"running","status":{"type":"active"},"hasUnreadTurn":false},
        {"id":"side-owner","status":{"type":"idle"},"hasUnreadTurn":false,"sideThreadAttention":{"waiting":true}},
        {"id":"side-child","status":{"type":"active"},"parentThreadId":"side-owner"},
        {"id":"old","status":{"type":"idle"},"hasUnreadTurn":false}
    ]}))));
    assert!(controller.engines.set_test_backend(catalog.clone()).is_ok());
    let query = json!({"enabledInstanceIds":["codex:local"]});
    let local_list = controller
        .call_authorized("sidebar", query.clone(), &local)
        .await
        .unwrap();
    assert_eq!(
        local_list["recentPriorityIds"],
        json!(["side-owner", "unread", "running"])
    );
    controller
        .call_authorized("markRead", json!({"threadId":"unread"}), &remote)
        .await
        .unwrap();
    let reopened = controller
        .call_authorized("sidebar", query.clone(), &remote)
        .await
        .unwrap();
    assert_eq!(
        reopened["recentPriorityIds"],
        local_list["recentPriorityIds"]
    );
    assert_eq!(reopened["recentPriorityClearableIds"], json!(["unread"]));
    let mut events = controller.tunnel.subscribe_events();
    let clear = json!({"threadIds":["side-owner","unread","running","side-child","old"],
        "enabledInstanceIds":["codex:local"]});
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..Default::default()
    });
    let blocked = controller
        .execute(
            remote.device.clone(),
            "read-only-priority".into(),
            "clearRecentPriority".into(),
            clear.clone(),
        )
        .await
        .unwrap_err();
    assert_eq!(blocked.status_code(), 403);
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    let receipt = controller
        .execute(
            remote.device.clone(),
            "clear-priority-test".into(),
            "clearRecentPriority".into(),
            clear,
        )
        .await
        .unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["result"]["removed"], 1);
    assert_eq!(receipt["result"]["removedIds"], json!(["unread"]));
    assert_eq!(
        receipt["result"]["recentPriorityIds"],
        json!(["side-owner", "running"])
    );
    assert!(receipt["result"]["priorityRevision"].as_u64().is_some());
    assert_eq!(
        receipt["result"]["priorityEpoch"],
        local_list["priorityEpoch"]
    );
    assert_eq!(local_list["recentPriorityClearableComplete"], true);
    let event = events.try_recv().unwrap();
    assert_eq!(event["method"], "remote/sidebarChanged");
    assert_eq!(event["params"]["reason"], "priority");
    assert_eq!(
        event["params"]["priorityRevision"],
        receipt["result"]["priorityRevision"]
    );
    assert_eq!(
        event["params"]["priorityEpoch"],
        receipt["result"]["priorityEpoch"]
    );
    assert_eq!(event["params"]["originDeviceId"], remote.device.id);
    assert_eq!(event["params"]["originRequestId"], "clear-priority-test");
    let local_list = controller
        .call_authorized("sidebar", query, &local)
        .await
        .unwrap();
    assert_eq!(
        local_list["recentPriorityIds"],
        json!(["side-owner", "running"])
    );
    let restored = recent_priority::RecentPriority::new(dir.path());
    let mut idle = catalog.0.lock().unwrap().clone();
    idle["recent"][1]["status"]["type"] = json!("idle");
    idle["recent"][2]["sideThreadAttention"] = Value::Null;
    restored.annotate(&mut idle, restored.revision());
    assert_eq!(idle["recentPriorityIds"], json!(["side-owner", "running"]));
}

#[tokio::test]
async fn recent_priority_hydrates_unknown_codex_unread_state_before_clear() {
    struct HydratingCatalog(std::sync::Mutex<Value>);
    #[async_trait]
    impl TestRemoteBackend for HydratingCatalog {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            match action {
                "sidebar" => Ok(self.0.lock().unwrap().clone()),
                "thread" => Ok(json!({
                    "ok":true,
                    "thread":{
                        "id":payload["threadId"],
                        "hasUnreadTurn":false,
                        "readState":{"firstUnread":null,"revision":"r1"}
                    }
                })),
                _ => anyhow::bail!("unexpected priority hydration action: {action}"),
            }
        }
    }

    let (directory, remote) = harness_authorization_fixture(None).await;
    let log_path = directory.path().join("priority-diagnostics.jsonl");
    let controller = &remote.controller;
    controller
        .diagnostic_logger()
        .set_path(Some(log_path.clone()));
    let id = "codex-unknown-unread";
    let catalog = Arc::new(HydratingCatalog(std::sync::Mutex::new(json!({
        "ok":true,
        "nativeBridge":"harness",
        "complete":true,
        "sideThreadsComplete":true,
        "projects":[],
        "pinnedThreads":[],
        "recent":[{
            "id":id,
            "backend":"codex",
            "instanceId":"codex:local",
            "status":{"type":"notLoaded"},
            "priority":{"status":{"type":"notLoaded"},"active":false,"eligible":true,"attentionState":"idle"},
            "hasUnreadTurn":null,
            "requestsKnown":true,
            "requests":[],
            "parentThreadId":null,
            "attachedToThreadId":null,
            "ephemeral":false,
            "serviceSide":false,
            "threadSource":"user"
        }]
    }))));
    assert!(controller.engines.set_test_backend(catalog).is_ok());
    controller.engines.codex().recent_priority.promote(id);

    let receipt = controller
        .execute(
            remote.device.clone(),
            "clear-unknown-unread".into(),
            "clearRecentPriority".into(),
            json!({"threadIds":[id],"enabledInstanceIds":["codex:local"]}),
        )
        .await
        .unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["result"]["removed"], 1);
    let log = std::fs::read_to_string(log_path).unwrap();
    assert!(log.contains("\"event\":\"remote_access.priority_unread_hydration\""));
    assert!(log.contains("\"resolvedCount\":1"));
    assert!(log.contains("\"event\":\"remote_access.priority_clear\""));
    assert!(log.contains("\"removed\":1"));
    assert!(log.contains("\"usedCodexSidebar\":true"));
    assert!(log.contains("\"durationMs\":"));
}

#[tokio::test]
async fn clear_recent_priority_skips_codex_sidebar_for_non_codex_candidates() {
    struct ForbidCodexSidebar;
    #[async_trait]
    impl TestRemoteBackend for ForbidCodexSidebar {
        async fn call(&self, action: &str, _payload: Value) -> anyhow::Result<Value> {
            anyhow::bail!(
                "纯 Antigravity/Claude 优先事项清除不应触发 Codex backend 调用：{action}"
            );
        }
    }

    let (directory, remote) = harness_authorization_fixture(None).await;
    let log_path = directory.path().join("priority-skip-codex.jsonl");
    let controller = &remote.controller;
    controller
        .diagnostic_logger()
        .set_path(Some(log_path.clone()));
    assert!(
        controller
            .engines
            .set_test_backend(Arc::new(ForbidCodexSidebar))
            .is_ok()
    );

    let agy_id = "antigravity-11111111-1111-1111-1111-111111111111";
    let claude_id = "claude-22222222-2222-2222-2222-222222222222";
    let disabled_codex_id = "01a24e26-6658-7820-a1f5-e186c40d290e";
    controller.engines.codex().recent_priority.promote(agy_id);
    controller
        .engines
        .codex()
        .recent_priority
        .promote(claude_id);
    controller
        .engines
        .codex()
        .recent_priority
        .promote(disabled_codex_id);

    let receipt = controller
        .execute(
            remote.device.clone(),
            "clear-non-codex-only".into(),
            "clearRecentPriority".into(),
            json!({
                "threadIds": [agy_id, claude_id, disabled_codex_id],
                "enabledInstanceIds": ["antigravity:local", "claude:local"]
            }),
        )
        .await
        .unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["result"]["removed"], 0);
    assert_eq!(receipt["result"]["removedIds"], json!([]));
    assert_eq!(
        receipt["result"]["recentPriorityIds"],
        json!([disabled_codex_id, claude_id, agy_id])
    );
    let log = std::fs::read_to_string(log_path).unwrap();
    assert!(log.contains("\"event\":\"remote_access.priority_clear\""));
    assert!(log.contains("\"usedCodexSidebar\":false"));
    assert!(log.contains("\"durationMs\":"));
}

#[tokio::test]
async fn harness_diagnostics_collects_local_runtime_priority_and_side_relationships() {
    struct DiagnosticsCatalog;
    #[async_trait]
    impl TestRemoteBackend for DiagnosticsCatalog {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            match action {
                "sidebar" => Ok(json!({
                    "ok":true,
                    "nativeBridge":"harness",
                    "complete":true,
                    "sideThreadsComplete":false,
                    "sideThreadsError":"持久侧边读取失败",
                    "sideThreadIds":["persistent-side"],
                    "unreadSideThreads":[{"id":"persistent-side","parentThreadId":"target-parent"}],
                    "projects":[],
                    "pinnedThreads":[],
                    "recent":[{
                        "id":"target",
                        "backend":"codex",
                        "instanceId":"codex:local",
                        "status":{"type":"idle"},
                        "hasUnreadTurn":null,
                        "requestsKnown":true,
                        "requests":[],
                        "parentThreadId":null,
                        "attachedToThreadId":null,
                        "ephemeral":false,
                        "serviceSide":false
                    }]
                })),
                "thread" if payload["threadId"] == "target" => Ok(json!({
                    "ok":true,
                    "thread":{
                        "id":"target",
                        "parentThreadId":"target-parent",
                        "attachedToThreadId":"target-parent",
                        "status":{"type":"idle"},
                        "hasUnreadTurn":false
                    }
                })),
                "relatedThreads" if payload["threadId"] == "target-parent" => Ok(json!({
                    "ok":true,
                    "threadId":"target-parent",
                    "sideThreads":[{"id":"persistent-side","parentThreadId":"target-parent"}],
                    "sideThreadsComplete":false,
                    "sideThreadsError":"持久侧边读取失败"
                })),
                _ => anyhow::bail!("unexpected diagnostics action: {action}"),
            }
        }
    }

    let (_directory, authorization) = harness_fixture_with_store(None).await;
    let authorization = desktop_authorization(authorization).await;
    let controller = &authorization.controller;
    assert!(
        controller
            .engines
            .set_test_backend(Arc::new(DiagnosticsCatalog))
            .is_ok()
    );

    let snapshot = controller
        .call_authorized(
            "harnessDiagnostics",
            json!({"threadId":"target"}),
            &authorization,
        )
        .await
        .unwrap();

    assert_eq!(snapshot["ok"], true);
    assert_eq!(snapshot["runtime"]["desktop"], true);
    assert_eq!(snapshot["runtime"]["desktopRunning"], true);
    assert_eq!(snapshot["target"]["requestedId"], "target");
    assert_eq!(snapshot["target"]["foundInSidebar"], true);
    assert_eq!(snapshot["target"]["relatedForId"], "target-parent");
    assert_eq!(snapshot["target"]["threadRead"]["id"], "target");
    assert_eq!(
        snapshot["target"]["relatedThreads"]["sideThreads"][0]["id"],
        "persistent-side"
    );
    assert_eq!(snapshot["priority"]["unknownUnreadIds"], json!(["target"]));
    assert_eq!(
        snapshot["persistentSides"]["ids"],
        json!(["persistent-side"])
    );
    assert_eq!(snapshot["priority"]["sideThreadsError"], "持久侧边读取失败");
}

#[tokio::test]
async fn harness_diagnostics_is_rejected_for_remote_read_entry() {
    let (_directory, authorization) = harness_authorization_fixture(None).await;
    let controller = authorization.controller.clone();
    let state = WebState {
        desktop: false,
        controller,
        settings: RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=isolated-service-dispatch-token"),
    );

    let error = read(
        State(state),
        Path("harnessDiagnostics".into()),
        headers,
        Json(json!({})),
    )
    .await
    .unwrap_err();
    assert_eq!(error.status_code(), 403);
    assert_eq!(error.message, "Harness 诊断仅可在 Elves 独立客户端使用");
}

#[test]
fn recent_priority_keeps_unknown_or_new_work_and_rejects_late_catalog_promotions() {
    let dir = tempfile::tempdir().unwrap();
    let priority = recent_priority::RecentPriority::new(dir.path());
    priority.promote("active-again");
    priority.promote("done");
    priority.promote("unknown");
    let idle = json!({"sideThreadsComplete":true,"recent":[
        {"id":"active-again","status":{"type":"idle"},"hasUnreadTurn":false},
        {"id":"done","status":{"type":"notLoaded"},"hasUnreadTurn":false},
        {"id":"unknown","status":{"type":"unknown"},"hasUnreadTurn":false}
    ]});
    let observed = priority.revision();
    priority.promote("active-again");
    let ids = std::collections::HashSet::from(["active-again", "done", "unknown"]);
    let stale = priority.clear(&idle, &ids, observed).unwrap_err();
    assert_eq!(stale.downcast_ref::<ApiError>().unwrap().status_code(), 409);
    let mut now = idle.clone();
    now["recent"][0]["status"]["type"] = json!("active");
    let mut incomplete = now.clone();
    incomplete["sideThreadsComplete"] = json!(false);
    assert_eq!(
        priority
            .clear(&incomplete, &ids, priority.revision())
            .unwrap(),
        0
    );
    let observed = priority.revision();
    assert_eq!(priority.clear(&now, &ids, observed).unwrap(), 1);
    now["recent"][1]["hasUnreadTurn"] = json!(true);
    priority.annotate(&mut now, observed);
    assert_eq!(now["recentPriorityIds"], json!(["unknown", "active-again"]));
    priority.promote("done");
    priority.annotate(&mut now, priority.revision());
    assert_eq!(
        now["recentPriorityIds"],
        json!(["done", "unknown", "active-again"])
    );
    priority.forget("unknown");
    priority.annotate(&mut now, priority.revision());
    assert_eq!(now["recentPriorityIds"], json!(["done", "active-again"]));
}

#[tokio::test]
async fn claude_subagent_write_actions_are_rejected_before_any_engine_dispatch() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let child = "claude-agent-00000000-0000-4000-8000-000000000001-agent_fixture";
    for action in [
        "sendText",
        "stop",
        "setModel",
        "setReasoningEffort",
        "respond",
        "rename",
        "delete",
    ] {
        let failure = authorization
            .controller
            .call_backend(
                action,
                json!({"threadId":child,"text":"不能发送","model":"test-model"}),
                &authorization,
            )
            .await
            .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<ApiError>().unwrap().status_code(),
            403,
            "{action}"
        );
    }
}

#[tokio::test]
async fn antigravity_subagent_write_actions_are_rejected_before_any_engine_dispatch() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let child = "antigravity-agent-00000000-0000-4000-8000-000000000001__00000000-0000-4000-8000-000000000002";
    for action in [
        "send",
        "sendText",
        "editQueued",
        "stop",
        "setModel",
        "setReasoningEffort",
        "setPermissions",
        "respond",
        "rename",
        "delete",
    ] {
        let failure = authorization
            .controller
            .call_backend(
                action,
                json!({
                    "threadId": child,
                    "text": "不能发送",
                    "prompt": "不能发送",
                    "model": "test-model",
                    "permissionMode": "auto",
                    "files": [{ "name": "a.txt", "dataBase64": "aGVsbG8=" }]
                }),
                &authorization,
            )
            .await
            .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<ApiError>().unwrap().status_code(),
            403,
            "{action}"
        );
    }
}

#[tokio::test]
async fn claude_read_only_model_metadata_does_not_start_wsl_or_codex() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let controller = &authorization.controller;
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..Default::default()
    });
    // 故意使用不存在的项目；只读能力查询必须先返回，不得解析项目或启动任何执行引擎。
    for include_available in [false, true] {
        let response = controller
            .call_backend(
                "models",
                json!({"backend":"claude","projectId":"does-not-exist",
                    "includeAvailable":include_available,"forceReload":true}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(response["data"], json!([]));
        assert_eq!(response["readOnly"], true);
    }
}

#[tokio::test]
async fn claude_read_only_usage_does_not_resolve_projects_or_start_cli() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let controller = &authorization.controller;
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..Default::default()
    });
    let response = controller
        .call_backend(
            "claudeUsage",
            json!({"backend":"claude","projectId":"does-not-exist"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(response["ok"], true);
    assert_eq!(response["backend"], "claude");
    assert!(response["usage"].is_null());
    let failure = controller
        .call_backend("claudeUsage", json!({"backend":"codex"}), &authorization)
        .await
        .unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        400
    );
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "显式运行：需要项目指定的独立 Claude 测试发行版已配置测试 API"]
async fn claude_wsl_api_end_to_end() {
    struct SharedProjects {
        cwd: String,
    }
    #[async_trait]
    impl TestRemoteBackend for SharedProjects {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            match action {
                "workspaceContext" => Ok(json!({"ok":true,"hostId":"local",
                    "projectId":payload["projectId"],"cwd":self.cwd})),
                "sidebar" => Ok(json!({"ok":true,"nativeBridge":"harness","complete":true,
                    "recent":[],"pinnedThreads":[],"sideThreadIds":[],
                    "projects":[{"id":"shared-project","name":"Claude 隔离测试项目","cwd":self.cwd,
                        "roots":[self.cwd],"threads":[]}],
                    "preferences":{"mode":"project","chats":"updated_at","projects":"updated_at","pinned":"manual"}})),
                "models" => Ok(json!({"ok":true,"data":[{"model":"codex-fixture",
                    "displayName":"Codex 隔离样例","supportedReasoningEfforts":[]}]})),
                "skills" => Ok(json!({"ok":true,"data":[],"errors":[]})),
                "events" => Ok(json!({"ok":true,"events":[],"writeAvailable":true})),
                _ => anyhow::bail!("Claude 测试不允许进入 Codex 执行入口：{action}"),
            }
        }
    }
    async fn idle(controller: &HarnessController, id: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(150), async {
            loop {
                let detail = controller.engines.claude().detail(id).await.unwrap();
                if detail["thread"]["status"]["type"] == "idle" {
                    return controller
                        .engines
                        .claude()
                        .history(&json!({"threadId":id}))
                        .await
                        .unwrap();
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .expect("Claude 测试轮次超时")
    }
    async fn pending(controller: &HarnessController, id: &str, method: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(100), async {
            loop {
                let detail = controller.engines.claude().detail(id).await.unwrap();
                if let Some(request) = detail["thread"]["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|r| r["method"] == method)
                {
                    return request.clone();
                }
                assert_ne!(
                    detail["thread"]["status"]["type"],
                    "idle",
                    "Claude 没有发出预期请求 {method}：{}",
                    controller
                        .engines
                        .claude()
                        .history(&json!({"threadId":id}))
                        .await
                        .unwrap()
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .expect("等待 Claude 原生交互请求超时")
    }
    let (directory, old_state) = login_lock_test_state();
    drop(old_state);
    let fixture = directory.path().join("shared-project");
    std::fs::create_dir_all(fixture.join(".claude")).unwrap();
    std::fs::write(
        fixture.join(".claude/settings.local.json"),
        br#"{"permissions":{"ask":["Bash","Write","Edit"]}}"#,
    )
    .unwrap();
    let native = Arc::new(SharedProjects {
        cwd: fixture.to_string_lossy().into_owned(),
    });
    let controller =
        HarnessController::with_test_backend(native, directory.path().to_path_buf()).unwrap();
    let settings = RemoteAccessSettings {
        enabled: true,
        allow_approvals: true,
        ..RemoteAccessSettings::default()
    };
    controller.publish_access_policy(&settings);
    controller.tunnel.set_running(true);
    let device = {
        let mut auth = controller.auth.lock_state().await;
        let device = Device {
            id: "claude-fixture-device".into(),
            name: "Claude 隔离联调".into(),
            token_hash: sha256_hex("claude-fixture-cookie"),
            client_id_hash: String::new(),
            key_id: auth.access_key.as_ref().unwrap().id.clone(),
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 3_600_000,
            public_origin: None,
        };
        auth.devices.push(device.clone());
        device
    };
    let authorization = controller.authorization(device.clone(), Some("create"));
    let catalog = controller
        .call_backend(
            "models",
            json!({"backend":"claude","projectId":"shared-project"}),
            &authorization,
        )
        .await
        .unwrap();
    let models = catalog["data"].as_array().unwrap();
    assert!(!models.is_empty());
    // 用户已添加 GPT 供手动验收；自动工具联调仍显式选择 Haiku，不能依赖选项顺序。
    let model = models
        .iter()
        .find(|m| m["model"] == "claude-haiku-5-5")
        .expect("测试环境必须提供 Haiku")["model"]
        .clone();
    let phrase = format!("elves-{}", uuid::Uuid::new_v4().simple());
    let payload = json!({"backend":"claude","projectId":"shared-project","model":model,
        "reasoningEffort":"low","prompt":format!("记住测试短语 {phrase}，只回复已记住，不使用工具。")});
    let receipt = "claude-fixture-create".to_owned();
    let created = controller
        .execute(
            device.clone(),
            receipt.clone(),
            "create".into(),
            payload.clone(),
        )
        .await
        .unwrap();
    assert_eq!(created["result"]["ok"], true, "{created}");
    let result = created["result"].clone();
    let id = result["threadId"].as_str().unwrap().to_owned();
    let repeated = controller
        .execute(device.clone(), receipt, "create".into(), payload)
        .await
        .unwrap();
    assert_eq!(
        repeated["result"]["threadId"], id,
        "同一回执不能重复创建会话"
    );
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    let sidebar = controller
        .call_backend("sidebar", json!({"includeClaude":true}), &authorization)
        .await
        .unwrap();
    assert!(
        sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == id && t["backend"] == "claude")
    );
    assert_eq!(sidebar["projects"][0]["id"], "shared-project");
    assert_eq!(sidebar["projects"][0]["threads"][0]["id"], id);
    assert!(
        controller
            .call_backend(
                "send",
                json!({"threadId":id,"backend":"codex","prompt":"禁止切换"}),
                &authorization
            )
            .await
            .is_err()
    );
    println!("真实 CLI 创建、共享项目、两种列表、类型锁定和幂等创建通过");

    controller.execute(device.clone(), "claude-fixture-write".into(), "send".into(),
        json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请只使用 Write 工具在当前项目目录创建 approval.txt，内容严格为 ELVES_APPROVAL_OK，不运行其他工具，完成后简短回复。"}))
        .await.unwrap();
    let request = pending(&controller, &id, "item/commandExecution/requestApproval").await;
    // OPT-007 WP-A：对外公开请求必须剥离原始控制请求体 `_claude`，断言改为校验公开命令字段。
    assert!(
        request.get("_claude").is_none(),
        "公开审批请求不得泄露内部 _claude 字段: {request}"
    );
    let command = request["params"]["command"]
        .as_str()
        .expect("公开审批请求应包含 params.command");
    assert!(
        command.contains("Write"),
        "命令应含 Write 工具名: {command}"
    );
    assert!(
        command.contains("/approval.txt"),
        "命令应含目标文件路径: {command}"
    );
    assert!(
        command.contains("ELVES_APPROVAL_OK"),
        "命令应含写入内容: {command}"
    );
    let approved = controller
        .execute(
            device.clone(),
            "claude-fixture-approve".into(),
            "approve".into(),
            json!({"threadId":id,"requestId":request["id"],"decision":"accept"}),
        )
        .await
        .unwrap();
    assert_eq!(approved["result"]["ok"], true);
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    assert_eq!(
        std::fs::read_to_string(fixture.join("approval.txt"))
            .unwrap()
            .trim(),
        "ELVES_APPROVAL_OK"
    );
    println!("真实 CLI 工具请求经远程批准后写入隔离文件通过");

    controller.execute(device.clone(), "claude-fixture-question".into(), "send".into(),
        json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请立即调用 AskUserQuestion 工具询问我选择方案一还是方案二，收到我的选择后复述选择。不使用文字代替工具询问。"}))
        .await.unwrap();
    let request = pending(&controller, &id, "item/tool/requestUserInput").await;
    let question = &request["params"]["questions"][0];
    let choice = question["options"][0]["label"].as_str().unwrap();
    let answered = controller
        .execute(
            device.clone(),
            "claude-fixture-answer".into(),
            "answer".into(),
            json!({"threadId":id,"requestId":request["id"],"response":{"answers":{
                question["id"].as_str().unwrap():{"answers":[choice]}
            }}}),
        )
        .await
        .unwrap();
    assert_eq!(answered["result"]["ok"], true);
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    println!("真实 AskUserQuestion 经远程回答后继续执行通过");

    controller
        .execute(
            device.clone(),
            "claude-fixture-stream".into(),
            "send".into(),
            json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请逐行输出从 1 到 2000 的全部整数，每行一个数字，不省略，不使用工具。"}),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(100), async {
        loop {
            let history = controller
                .engines
                .claude()
                .history(&json!({"threadId":id}))
                .await
                .unwrap();
            if history["data"][0]["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| {
                    item["type"] == "agentMessage"
                        && item["text"].as_str().is_some_and(|s| !s.is_empty())
                })
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("等待首个真实流式输出超时");
    let stopped = controller
        .execute(
            device.clone(),
            "claude-fixture-stop".into(),
            "stop".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(stopped["result"]["ok"], true);
    let history = tokio::time::timeout(Duration::from_secs(20), idle(&controller, &id))
        .await
        .unwrap();
    assert_eq!(history["data"][0]["status"], "interrupted", "{history}");
    println!("真实流式生成被远程停止通过");

    // 关闭本后端启动的进程，重新加载持久记录；下一轮必须由 Claude --resume 恢复上下文。
    controller.engines.claude().release().await;
    let restored = claude::Claude::open_for_test(directory.path()).unwrap();
    let sent = restored
        .command(
            "send",
            &json!({"threadId":id,"model":model,"reasoningEffort":"low",
        "prompt":"刚才让你记住的测试短语是什么？只回复该短语，不使用工具。"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(sent["ok"], true);
    tokio::time::timeout(Duration::from_secs(150), async {
        while restored.detail(&id).await.unwrap()["thread"]["status"]["type"] != "idle" {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .unwrap();
    let history = restored.history(&json!({"threadId":id})).await.unwrap();
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    assert!(
        history["data"][0]["items"].to_string().contains(&phrase),
        "必须恢复 Claude 原生上下文：{history}"
    );
    restored.release().await;
    println!("重建后端后由原版 Claude --resume 恢复真实上下文通过");

    // 可选本机 UI 验收入口，使用隔离项目和测试访问密钥，不连接当前桌面会话。
    if let Ok(port) = std::env::var("ELVES_CLAUDE_UI_PORT") {
        let port = port.parse::<u16>().unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .unwrap();
        let router = web_router(
            controller.clone(),
            RemoteAccessSettings { port, ..settings },
        );
        println!("Claude 隔离 UI：http://127.0.0.1:{port}；测试访问密钥：{LOGIN_TEST_KEY}");
        println!(
            "关闭验收：创建 {}",
            directory.path().join("finish-ui").display()
        );
        let service = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let stop = directory.path().join("finish-ui");
        while !stop.is_file() {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        service.abort();
    }
    controller.engines.claude().release().await;
}

#[test]
fn connection_diagnostics_accept_only_scoped_get_requests_and_bounded_ids() {
    let logger = crate::diagnostic_log::DiagnosticLogger::default();
    let accepted = format!("/api/session?diag={}&ignored=secret", "a".repeat(80));
    let context = ConnectionDiagnosticContext::from_request(
        &axum::http::Method::GET,
        &accepted.parse().unwrap(),
        logger.clone(),
    )
    .unwrap();
    assert_eq!(context.request_id.len(), 80);
    assert_eq!(context.path, "/api/session");
    for path in ["/api/session", "/api/channels", "/api/events/ws"] {
        let uri = format!("{path}?diag=http-Ab_12").parse().unwrap();
        assert!(
            ConnectionDiagnosticContext::from_request(
                &axum::http::Method::GET,
                &uri,
                logger.clone(),
            )
            .is_some()
        );
        assert!(
            ConnectionDiagnosticContext::from_request(
                &axum::http::Method::HEAD,
                &uri,
                logger.clone(),
            )
            .is_none()
        );
        assert!(
            ConnectionDiagnosticContext::from_request(
                &axum::http::Method::POST,
                &uri,
                logger.clone(),
            )
            .is_none()
        );
    }
    for uri in [
        "/api/session".to_owned(),
        "/api/session?diag=".to_owned(),
        "/api/session?diag".to_owned(),
        "/api/session?diag=http-ok&diag=http-duplicate".to_owned(),
        "/api/session?diag=http-ok&diag".to_owned(),
        "/api/session?diag=bad%0Aid".to_owned(),
        "/api/session?diag=bad/id".to_owned(),
        "/api/login-status?diag=http-unscoped".to_owned(),
        format!("/api/session?diag={}", "a".repeat(81)),
    ] {
        assert!(
            ConnectionDiagnosticContext::from_request(
                &axum::http::Method::GET,
                &uri.parse().unwrap(),
                logger.clone(),
            )
            .is_none(),
            "{uri}"
        );
    }
}

#[tokio::test]
async fn connection_diagnostics_cover_http_boundaries_websocket_and_cancellation() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let (directory, state) = login_lock_test_state();
    let log_path = directory.path().join("connection-diagnostics.jsonl");
    let logger = state.controller.diagnostic_logger();
    logger.set_path(Some(log_path.clone()));
    {
        let mut auth = state.controller.auth.lock_state().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "diagnostic-fixture".into(),
            name: "diagnostic-fixture".into(),
            token_hash: sha256_hex("private-fixture-cookie"),
            client_id_hash: String::new(),
            key_id,
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            public_origin: None,
        });
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        state.controller,
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let cookie = format!("{COOKIE_NAME}=private-fixture-cookie");
    for (path, authenticated, host, expected) in [
        (
            "/api/session?diag=http-ready&ignored=private-query-value",
            true,
            None,
            200,
        ),
        ("/api/channels?diag=http-unauthorized", false, None, 401),
        (
            "/api/session?diag=http-host-rejected",
            true,
            Some("private-rejected-host.example"),
            403,
        ),
        ("/api/events/ws?diag=ws-bad-handshake", true, None, 400),
        ("/api/session", true, None, 200),
        ("/api/session?diag=bad%0Aid", true, None, 200),
        ("/api/login-status?diag=http-unscoped", false, None, 200),
    ] {
        let mut request = client.get(format!("http://{address}{path}"));
        if authenticated {
            request = request.header("Cookie", &cookie);
        }
        if let Some(host) = host {
            request = request.header("Host", host);
        }
        assert_eq!(request.send().await.unwrap().status().as_u16(), expected);
    }
    let mut request = format!("ws://{address}/api/events/ws?diag=ws-ready")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert_eq!(response.status().as_u16(), 101);
    let ready: Value =
        serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["method"], "remote/streamReady");
    socket
        .close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Normal,
            reason: "private-client-close-reason".into(),
        }))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let text = std::fs::read_to_string(&log_path).unwrap();
            if text.contains("\"phase\":\"websocket_handler_ended\"") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let entered = Arc::new(tokio::sync::Notify::new());
    let task_entered = entered.clone();
    let task_logger = logger.clone();
    let task = tokio::spawn(async move {
        let _diagnostic = ConnectionRequestDiagnostic::start_with_logger(
            &axum::http::Method::GET,
            &"/api/session?diag=http-cancelled".parse().unwrap(),
            task_logger,
        );
        task_entered.notify_one();
        std::future::pending::<()>().await;
    });
    entered.notified().await;
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());

    let text = std::fs::read_to_string(&log_path).unwrap();
    for secret in [
        "private-fixture-cookie",
        "private-query-value",
        "private-rejected-host",
        "private-client-close-reason",
        "127.0.0.1",
    ] {
        assert!(!text.contains(secret), "diagnostics leaked {secret}");
    }
    let records: Vec<Value> = text
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|record| record["event"] == "remote_access.connection_request")
        .map(|record| record["detail"].clone())
        .collect();
    assert_eq!(records.len(), 14);
    for (request_id, status) in [
        ("http-ready", 200),
        ("http-unauthorized", 401),
        ("http-host-rejected", 403),
        ("ws-bad-handshake", 400),
        ("ws-ready", 101),
    ] {
        let phases: Vec<_> = records
            .iter()
            .filter(|record| record["requestId"] == request_id)
            .collect();
        assert_eq!(phases[0]["phase"], "received");
        let response = phases
            .iter()
            .find(|record| record["phase"] == "response_headers_ready")
            .unwrap();
        assert_eq!(response["status"], status);
        assert_eq!(response["method"], "GET");
        assert!(response["durationMs"].as_u64().is_some());
        // 拒绝时记下服务端自己的说明，便于区分地址、来源和凭证问题；成功响应不带原因。
        // 400 的握手失败由框架直接拒绝，不经过 ApiError，不要求原因。
        if status != 400 {
            assert_eq!(
                response["reason"].as_str().is_some(),
                status >= 400,
                "{response}"
            );
        }
    }
    let closed = records
        .iter()
        .find(|record| record["phase"] == "websocket_handler_ended")
        .unwrap();
    assert_eq!(closed["requestId"], "ws-ready");
    assert_eq!(closed["closeReason"], "peer_close");
    assert_eq!(closed["closeCode"], 1000);
    let cancelled = records
        .iter()
        .find(|record| record["phase"] == "request_cancelled")
        .unwrap();
    assert_eq!(cancelled["requestId"], "http-cancelled");
    assert!(cancelled["status"].is_null());

    // An unusable log destination must not change the HTTP response.
    logger.set_path(Some(directory.path().into()));
    assert_eq!(
        client
            .get(format!("http://{address}/api/session?diag=http-log-failed"))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        200
    );
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn storage_handoff_cancelled_admission_still_finishes_or_cleans_up_its_receipt() {
    for write_fails in [false, true] {
        let (directory, authorization) = service_dispatch_fixture().await;
        let controller = authorization.controller.clone();
        let blocked = write_fails.then(|| crate::storage::block_writes_for_tests(directory.path()));
        let paused = crate::storage::pause_writes_for_tests(directory.path());
        let request_id = "cancelled-during-receipt-write";
        let key = format!("{}:{request_id}", authorization.device.id);
        let task = {
            let controller = controller.clone();
            let device = authorization.device.clone();
            tokio::spawn(async move {
                // 这是允许的写操作；非法参数在业务层返回错误，不启动任何原生进程。
                controller
                    .execute(
                        device,
                        request_id.into(),
                        "clearRecentPriority".into(),
                        json!({}),
                    )
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if controller
                    .auth
                    .lock_state()
                    .await
                    .receipts
                    .contains_key(&key)
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        task.abort();
        let _ = task.await;
        drop(paused);
        let finished = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let receipts = controller.auth.lock_state().await;
                let settled = if write_fails {
                    !receipts.receipts.contains_key(&key)
                } else {
                    receipts
                        .receipts
                        .get(&key)
                        .is_some_and(|receipt| receipt.state == "failed")
                };
                drop(receipts);
                if settled {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        drop(blocked);
        assert!(
            finished.is_ok(),
            "断开等待不能遗留永久 pending；写失败也必须撤销受理记录"
        );
        let replay = controller
            .execute(
                authorization.device.clone(),
                request_id.into(),
                "clearRecentPriority".into(),
                json!({}),
            )
            .await
            .unwrap();
        assert_eq!(replay["state"], "failed");
        assert_eq!(replay["result"]["notSent"], true);
        let persisted = receipts::persisted(directory.path());
        assert_eq!(persisted[&key]["state"], "failed");
    }
}

async fn native_pin_fixture(options: Value) -> (tempfile::TempDir, HarnessAuthorization) {
    let (directory, authorization) =
        harness_fixture_with_store(Some(json!({"threadPins":["custom"]}))).await;
    // 先保留旧服务自己的置顶，再提供与它不同的原生分区，验证升级不能复活旧记录。
    let rows: Vec<_> = ["old-a", "old-b", "custom"]
        .into_iter()
        .map(|id| {
            json!({
                "id":id,"cwd":directory.path(),"name":id,"ephemeral":false,
                "threadSource":"user","source":"appServer","projectId":"project-a",
                "status":{"type":"idle"},"turns":[],"createdAt":1,"updatedAt":1
            })
        })
        .collect();
    let mut config = json!({"rows":rows,"ids":["old-b","old-a"],"pageSize":1,
        "recentIds":["custom"],"sections":{"custom":"custom-section"}});
    config
        .as_object_mut()
        .unwrap()
        .extend(options.as_object().unwrap().clone());
    std::fs::write(
        directory.path().join("native-pins.json"),
        serde_json::to_vec(&config).unwrap(),
    )
    .unwrap();
    (directory, authorization)
}

#[tokio::test]
async fn sidebar_requires_explicit_claude_opt_in_before_wsl_detection() {
    let (directory, authorization) = native_pin_fixture(json!({})).await;
    // 故意放入无效配置；未启用时不得尝试检测，显式启用仅报告配置错误，不连接真实 WSL。
    std::fs::write(directory.path().join("remote-claude-wsl.json"), b"{invalid").unwrap();
    for payload in [
        json!({}),
        json!({"includeClaude":false}),
        json!({"includeClaude":"true"}),
    ] {
        let sidebar = authorization
            .controller
            .call_authorized("sidebar", payload, &authorization)
            .await
            .unwrap();
        assert!(sidebar["claudeDiscoveryError"].is_null(), "{sidebar}");
        assert_eq!(sidebar["recent"].as_array().unwrap().len(), 3);
    }
    let sidebar = authorization
        .controller
        .call_authorized("sidebar", json!({"includeClaude":true}), &authorization)
        .await
        .unwrap();
    assert!(sidebar["claudeDiscoveryError"].is_string());
    authorization.controller.engines.codex().release().await;
}

#[tokio::test]
async fn session_instances_route_rejects_cross_instance_writes_and_filters_disabled_rows() {
    let (directory, authorization) = native_pin_fixture(json!({})).await;
    let controller = &authorization.controller;
    // 注入隔离的本机环境与空 Claude 发现目录，确保测试不扫描宿主机真实 ~/.claude 也不依赖真实 CLI 安装。
    let isolated_claude_root = directory.path().join("isolated-claude");
    let local_home = directory.path().to_string_lossy().into_owned();
    let fake_codex = directory
        .path()
        .join("fake-codex")
        .to_string_lossy()
        .into_owned();
    let fake_claude = directory
        .path()
        .join("fake-claude")
        .to_string_lossy()
        .into_owned();
    let local_environment: preferences::Environment = serde_json::from_value(json!({
        "id": "local",
        "label": "本机",
        "distribution": "",
        "user": "",
        "home": local_home,
        "claudeExecutable": fake_claude,
        "executables": {
            "codex": fake_codex,
            "claude": fake_claude
        },
        "configured": false,
        "error": null,
        "codexHome": directory.path().join("isolated-codex").to_string_lossy(),
        "claudeHome": isolated_claude_root.to_string_lossy()
    }))
    .unwrap();
    preferences::fixture_environments(directory.path(), vec![local_environment]).await;
    validate_goal_composer_payload(
        "create",
        &json!({"projectId":"project-a","prompt":"goal",
        "goalMode":true,"backend":"codex","instanceId":"codex:local"}),
    )
    .unwrap();
    for payload in [
        json!({"threadId":"old-a","instanceId":"codex:wsl:other","prompt":"must not dispatch"}),
        json!({"threadId":"old-a","instanceId":"claude:local","prompt":"must not dispatch"}),
        json!({"instanceId":"codex:wsl:other","prompt":"must not dispatch"}),
        json!({"instanceId":"future:local","prompt":"must not dispatch"}),
    ] {
        assert!(
            controller
                .call_authorized("send", payload, &authorization)
                .await
                .is_err()
        );
    }
    let none = controller
        .call_authorized("sidebar", json!({"enabledInstanceIds":[]}), &authorization)
        .await
        .unwrap();
    assert!(none["recent"].as_array().unwrap().is_empty());
    assert!(none["pinnedThreads"].as_array().unwrap().is_empty());
    assert!(none["claudeDiscoveryError"].is_null());
    let local = controller
        .call_authorized(
            "sidebar",
            json!({"enabledInstanceIds":["codex:local","claude:local"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(local["recent"].as_array().unwrap().len(), 3);
    assert!(local["claudeDiscoveryError"].is_null());
    assert!(
        local["recent"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["instanceId"] == "codex:local")
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_native_pins_restore_all_pages_and_share_desktop_mutations() {
    let (directory, authorization) = native_pin_fixture(json!({})).await;
    let controller = &authorization.controller;
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    let ids = |sidebar: &Value| {
        sidebar["pinnedThreads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|thread| thread["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        ids(&sidebar),
        ["old-b", "old-a"],
        "保留原生顺序并补齐最近目录之外的全部置顶页"
    );
    assert_eq!(sidebar["recent"].as_array().unwrap().len(), 3);
    assert_eq!(
        sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == "custom")
            .unwrap()["pinned"],
        false
    );
    let initial_moves = || {
        std::fs::read_to_string(directory.path().join("requests.jsonl"))
            .unwrap()
            .lines()
            .filter(|line| {
                serde_json::from_str::<Value>(line).unwrap()["method"] == "thread/section/move"
            })
            .count()
    };
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"old-a","pinned":true}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"custom","pinned":false}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(
        initial_moves(),
        0,
        "重复置顶不重排；取消未置顶项不清除自定义分区"
    );
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"old-b","pinned":false}),
            &authorization,
        )
        .await
        .unwrap();
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(ids(&sidebar), ["old-a"], "取消后不能返回写入前的置顶缓存");
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"old-b","pinned":true}),
            &authorization,
        )
        .await
        .unwrap();
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(ids(&sidebar), ["old-a", "old-b"]);
    let canonical: Value =
        read_json_or_default(&directory.path().join("native-pins.json")).unwrap();
    assert_eq!(canonical["ids"], json!(["old-a", "old-b"]));
    assert_eq!(canonical["sections"]["custom"], "custom-section");
    assert_eq!(initial_moves(), 2);
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert!(!requests.contains("\"thread/resume\"") && !requests.contains("\"turn/start\""));
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_native_pins_never_hide_lookup_errors_or_invalid_pages() {
    for options in [
        json!({"sectionError":-32000}),
        json!({"sectionError":-32602}),
        json!({"missingSection":true}),
        json!({"cursorLoop":true}),
        json!({"wrongSection":true}),
        json!({"ids":["old-a","old-a"]}),
    ] {
        let (_directory, authorization) = native_pin_fixture(options.clone()).await;
        assert!(
            authorization
                .controller
                .call_authorized("sidebar", json!({}), &authorization)
                .await
                .is_err(),
            "原生异常不能退回私有置顶或伪造空列表：{options}"
        );
        authorization.controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_native_pin_confirmation_failure_preserves_unknown_outcome() {
    let (directory, authorization) = native_pin_fixture(json!({"confirmFailure":true})).await;
    let error = authorization
        .controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"old-b","pinned":false}),
            &authorization,
        )
        .await
        .unwrap_err();
    assert!(error.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    let canonical: Value =
        read_json_or_default(&directory.path().join("native-pins.json")).unwrap();
    assert_eq!(
        canonical["ids"],
        json!(["old-a"]),
        "失败发生在写入后的确认，不能重放操作"
    );
    authorization.controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_goals_controls_and_workspace_preview_work() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait goal",
        "goalMode":true,"model":"gpt-6.1-sol","reasoningEffort":"high"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    assert_eq!(created["goalSubmission"]["goalSet"], "succeeded");
    for (operation, before, after) in [
        ("pause", "active", "paused"),
        ("resume", "paused", "active"),
    ] {
        let response=controller.call_authorized("updateGoal",json!({"threadId":id,"objective":"wait goal",
            "expectedCreatedAt":1,"expectedObjective":"wait goal","expectedStatus":before,"operation":operation}),&authorization).await.unwrap();
        assert_eq!(response["goal"]["status"], after);
    }
    assert_eq!(
        controller
            .call_authorized("stop", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["ok"],
        true
    );
    assert_eq!(
        controller
            .call_authorized("compact", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["ok"],
        true
    );
    controller
        .call_authorized(
            "rename",
            json!({"threadId":id,"title":"服务模式重命名"}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":id,"pinned":true}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "pinProject",
            json!({"projectId":"project-a","pinned":true}),
            &authorization,
        )
        .await
        .unwrap();
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(sidebar["pinnedThreads"][0]["title"], "服务模式重命名");
    assert_eq!(sidebar["projects"][0]["pinned"], true);
    let models = controller
        .call_authorized("models", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(models["defaultModel"], "gpt-6.1-sol");
    assert_eq!(
        controller
            .call_authorized("skills", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["data"],
        json!([])
    );
    std::fs::write(directory.path().join("preview.txt"), "远程预览正文").unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=isolated-service-dispatch-token"),
    );
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let response = workspace::file(
        State(state),
        headers,
        Json(json!({"threadId":id,"path":"preview.txt"})),
    )
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&body).contains("远程预览正文"));
    let deleted=controller.call_authorized("updateGoal",json!({"threadId":id,"objective":"wait goal",
        "expectedCreatedAt":1,"expectedObjective":"wait goal","expectedStatus":"active","operation":"delete"}),&authorization).await.unwrap();
    assert!(deleted["goal"].is_null());
}

#[tokio::test]
async fn prompt_optimization_uses_selected_instance_requires_model_and_is_device_scoped() {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller.clone();
    let captured = Arc::new(Mutex::new(Vec::<Value>::new()));
    {
        let captured = captured.clone();
        controller
            .engines
            .prompt_optimization()
            .set_test_runner(Arc::new(move |req| {
                let captured = captured.clone();
                Box::pin(async move {
                    captured.lock().await.push(json!({
                        "instanceId": req.instance_id,
                        "model": req.model,
                        "reasoningEffort": req.reasoning_effort,
                        "instructions": req.instructions,
                        "userInput": req.user_input,
                    }));
                    if req.user_input.contains("cancel-after-start") {
                        tokio::time::sleep(Duration::from_millis(400)).await;
                    }
                    Ok(prompt_optimization::OptimizeOutcome {
                        text: "优化结果".into(),
                        total_tokens: Some(23),
                        isolation_mode: Some("codex_isolated_home"),
                    })
                })
            }));
    }
    {
        let mut auth = controller.auth.lock_state().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        for (id, token) in [
            ("optimizer-a", "optimizer-cookie-a"),
            ("optimizer-b", "optimizer-cookie-b"),
        ] {
            auth.devices.push(Device {
                id: id.into(),
                name: id.into(),
                token_hash: sha256_hex(token),
                client_id_hash: String::new(),
                key_id: key_id.clone(),
                created_at_ms: now_ms(),
                last_seen_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                public_origin: None,
            });
        }
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port,
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let post = |path: &str, request_id: &str, payload: Value, cookie: &str| {
        client
            .post(format!("{base}{path}"))
            .header("Origin", &base)
            .header("Cookie", cookie)
            .header("Idempotency-Key", request_id)
            .json(&payload)
    };
    let cookie = "elves_device=optimizer-cookie-a";
    let other_cookie = "elves_device=optimizer-cookie-b";
    let start = "/api/action/optimizePrompt";
    let cancel = "/api/action/cancelPromptOptimize";
    let status = "/api/read/promptOptimization";
    let payload = json!({
        "input": "待优化文本",
        "recentContext": {"user": "背景输入", "assistant": "背景回复"}
    });

    // 首次未手动选择模型时必须返回 model_required，通知前端直接弹出设置框，不发起推理
    let missing_model = post(start, "need-model", payload.clone(), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(missing_model["state"], "failed");
    assert_eq!(
        missing_model["result"]["errorCode"],
        prompt_optimization::ERROR_CODE_MODEL_REQUIRED
    );
    assert_eq!(captured.lock().await.len(), 0);

    // 拒绝旧版前端透传 model 或任意系统提示词字段
    assert_eq!(
        post(
            start,
            "legacy-model-field",
            json!({"input": "x", "model": "gpt-6"}),
            cookie
        )
        .send()
        .await
        .unwrap()
        .status(),
        400
    );
    assert_eq!(
        post(
            start,
            "invalid",
            json!({"input": "x", "systemPrompt": "not allowed"}),
            cookie
        )
        .send()
        .await
        .unwrap()
        .status(),
        400
    );

    // 保存选定的 Codex 实例与模型（经统一 /api/settings/shared 写入 promptOptimization）
    let shared_before = client
        .get(format!("{base}/api/settings/shared"))
        .header("Cookie", cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        shared_before["snapshot"]["settings"]["promptOptimization"]["instanceId"],
        "codex:local"
    );
    let save_resp = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", &base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": shared_before["snapshot"]["revision"],
            "base": shared_before["snapshot"]["settings"],
            "patch": {
                "promptOptimization": {
                    "instanceId": "codex:local",
                    "model": "gpt-optimizer-fixture",
                    "reasoningEffort": "high",
                    "includeRecentContext": true
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save_resp.status(), 200);
    // 回归验证：大提示词模板（~141 KiB）二次修改时 POST /api/settings/shared 同时携带 base + patch（> 280 KiB），
    // 不得被 Axum 默认 256 KiB DefaultBodyLimit 413 拒收。
    let large_a = "优".repeat(16_000);
    let large_b = "化".repeat(16_000);
    let snap1 = save_resp.json::<Value>().await.unwrap()["snapshot"].clone();
    let save_large_1 = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", &base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": snap1["revision"],
            "base": snap1["settings"],
            "patch": {
                "promptOptimization": {
                    "prompts": {
                        "concise": large_a,
                        "structured": large_a,
                        "coding": large_a
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save_large_1.status(), 200);
    let snap2 = save_large_1.json::<Value>().await.unwrap()["snapshot"].clone();
    let save_large_2 = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", &base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": snap2["revision"],
            "base": snap2["settings"],
            "patch": {
                "promptOptimization": {
                    "prompts": {
                        "concise": large_b,
                        "structured": large_b,
                        "coding": large_b
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        save_large_2.status(),
        200,
        "大提示词二次修改（base+patch > 256 KiB）不得触发 HTTP 413"
    );
    // 恢复默认模板供后续优化推理断言使用
    let snap3 = save_large_2.json::<Value>().await.unwrap()["snapshot"].clone();
    let restore_resp = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", &base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": snap3["revision"],
            "base": snap3["settings"],
            "patch": {
                "promptOptimization": {
                    "prompts": shared_before["snapshot"]["settings"]["promptOptimization"]["prompts"]
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(restore_resp.status(), 200);
    let _ = &directory;

    assert_eq!(
        post(start, "request-1", payload.clone(), "")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..RemoteAccessSettings::default()
    });
    assert_eq!(
        post(start, "readonly", payload.clone(), cookie)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });

    let accepted = post(start, "request-1", payload.clone(), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(accepted["state"], "completed");
    let completed = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let result = post(status, "read", json!({"requestId": "request-1"}), cookie)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            if result["state"] != "pending" {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(completed["state"], "completed", "{completed}");
    assert_eq!(completed["text"], "优化结果");
    assert_eq!(completed["totalTokens"], 23);
    assert_eq!(
        post(start, "request-1", payload, cookie)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        accepted
    );
    assert_eq!(captured.lock().await.len(), 1);
    let sent = captured.lock().await[0].clone();
    assert_eq!(sent["instanceId"], "codex:local");
    assert_eq!(sent["model"], "gpt-optimizer-fixture");
    assert_eq!(sent["reasoningEffort"], "high");
    assert!(
        sent["instructions"].as_str().unwrap().starts_with(
            shared_before["snapshot"]["settings"]["promptOptimization"]["prompts"]["concise"]
                .as_str()
                .unwrap()
        )
    );
    assert!(sent["userInput"].as_str().unwrap().contains("背景输入"));
    assert_eq!(
        post(
            status,
            "read",
            json!({"requestId": "request-1"}),
            other_cookie
        )
        .send()
        .await
        .unwrap()
        .status(),
        404
    );

    post(
        cancel,
        "cancel-first",
        json!({"requestId": "cancel-before-start"}),
        cookie,
    )
    .send()
    .await
    .unwrap();
    let cancelled = post(
        start,
        "cancel-before-start",
        json!({"input": "不得发送"}),
        cookie,
    )
    .send()
    .await
    .unwrap()
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(cancelled["result"]["state"], "cancelled");
    assert_eq!(captured.lock().await.len(), 1);

    post(
        start,
        "slow",
        json!({"input": "cancel-after-start"}),
        cookie,
    )
    .send()
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while captured.lock().await.len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    post(
        cancel,
        "cancel-slow",
        json!({"requestId": "slow"}),
        other_cookie,
    )
    .send()
    .await
    .unwrap();
    let still_running = post(status, "read", json!({"requestId": "slow"}), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(still_running["state"], "pending");
    let cancelled = post(cancel, "cancel-slow", json!({"requestId": "slow"}), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(cancelled["result"]["state"], "cancelled");
    tokio::time::sleep(Duration::from_millis(500)).await;
    let cancelled = post(status, "read", json!({"requestId": "slow"}), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(cancelled["state"], "cancelled");
    controller.auth.lock_state().await.devices.clear();
    assert_eq!(
        post(status, "read", json!({"requestId": "request-1"}), cookie)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    server.abort();
}

#[tokio::test]
async fn claude_recap_settings_reject_unauthorized_read_only_and_invalid_writes() {
    let (_directory, mut state) = login_lock_test_state();
    let payload = json!({"instanceId":"claude:fixture","operation":"save","enabled":false});
    assert_eq!(
        permissions::claude_recap_settings(
            State(state.clone()),
            HeaderMap::new(),
            Json(payload.clone()),
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    state.settings.read_only = true;
    assert_eq!(
        permissions::claude_recap_settings(
            State(state.clone()),
            headers.clone(),
            Json(payload.clone()),
        )
        .await
        .unwrap_err()
        .status_code(),
        403
    );
    state.settings.read_only = false;
    for invalid in [
        json!({"instanceId":"claude:fixture","operation":"save","enabled":"false"}),
        json!({"instanceId":"claude:fixture","operation":"delete"}),
        json!({"operation":"save","enabled":false}),
    ] {
        assert_eq!(
            permissions::claude_recap_settings(
                State(state.clone()),
                headers.clone(),
                Json(invalid),
            )
            .await
            .unwrap_err()
            .status_code(),
            400
        );
    }
    state.controller.auth.lock_state().await.devices.clear();
    assert_eq!(
        permissions::claude_recap_settings(State(state), headers, Json(payload))
            .await
            .unwrap_err()
            .status_code(),
        401
    );
}

#[tokio::test]
async fn claude_recap_detected_defaults_preserve_choices_and_require_write_authorization() {
    let (directory, state) = login_lock_test_state();
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: false,
            ..RemoteAccessSettings::default()
        });
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    let device = authorized(&state, &headers).await.unwrap();
    let authorization = state
        .controller
        .authorization(device, Some("initializeClaudeRecap"));
    let fixture_root = std::fs::canonicalize(directory.path()).unwrap();
    let environment = |index| {
        let path = fixture_root.join(format!("claude-{index}"));
        let path_text = path.to_string_lossy().replace('\\', "/");
        let path_text = path_text.strip_prefix("//?/").unwrap_or(&path_text);
        let home = if cfg!(windows) {
            format!("/mnt/{}/{}", path_text[..1].to_lowercase(), &path_text[3..])
        } else {
            path_text.to_owned()
        };
        serde_json::from_value::<preferences::Environment>(json!({
            "id":format!("fixture-{index}"), "label":"fixture", "distribution":"fixture",
            "user":format!("fixture-{index}"), "home":home, "claudeExecutable":"/fixture/claude",
            "executables":{"claude":"/fixture/claude"}, "configured":false, "error":null,
            "codexHome":"", "claudeHome":home
        }))
        .unwrap()
    };
    let environments: Vec<_> = (0..4).map(environment).collect();
    let settings = |index| {
        directory
            .path()
            .join(format!("claude-{index}/settings.json"))
    };
    for (index, text) in [
        (0, r#"{"model":"preserved"}"#),
        (1, r#"{"awaySummaryEnabled":true,"model":"preserved"}"#),
        (2, r#"{"awaySummaryEnabled":false}"#),
        (3, "{broken"),
    ] {
        std::fs::create_dir_all(settings(index).parent().unwrap()).unwrap();
        std::fs::write(settings(index), text).unwrap();
    }
    let original_true = std::fs::read(settings(1)).unwrap();
    let results = permissions::initialize_claude_recaps(&environments, &authorization, false).await;
    assert_eq!(results.len(), 4);
    assert_eq!(results[0]["initialized"], true, "{results:?}");
    assert_eq!(results[1]["initialized"], false);
    assert_eq!(results[2]["initialized"], false);
    assert_eq!(results[3]["code"], 422);
    let saved: Value = serde_json::from_slice(&std::fs::read(settings(0)).unwrap()).unwrap();
    assert_eq!(
        saved,
        json!({"model":"preserved","awaySummaryEnabled":false})
    );
    assert_eq!(std::fs::read(settings(1)).unwrap(), original_true);
    assert_eq!(std::fs::read_to_string(settings(3)).unwrap(), "{broken");
    // 用户手动开启后再检测，默认初始化不得覆盖，且已有显式配置不能产生无意义重写。
    std::fs::write(settings(0), r#"{"awaySummaryEnabled":true}"#).unwrap();
    let repeated =
        permissions::initialize_claude_recaps(&environments[..3], &authorization, false).await;
    assert!(
        repeated
            .iter()
            .all(|value| value["initialized"] == false && value.get("error").is_none())
    );
    assert_eq!(
        std::fs::read_to_string(settings(0)).unwrap(),
        r#"{"awaySummaryEnabled":true}"#
    );
    let missing = [environment(4)];
    let read_only = permissions::initialize_claude_recaps(&missing, &authorization, true).await;
    assert_eq!(read_only[0]["code"], 403);
    assert!(!settings(4).exists());
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: true,
            ..RemoteAccessSettings::default()
        });
    let denied = permissions::initialize_claude_recaps(&missing, &authorization, false).await;
    assert_eq!(denied[0]["code"], 403);
    assert!(!settings(4).exists());
    state.controller.auth.lock_state().await.devices.clear();
    let revoked = permissions::initialize_claude_recaps(&missing, &authorization, false).await;
    assert_eq!(revoked[0]["code"], 401);
    assert!(!settings(4).exists());
}

#[tokio::test]
async fn claude_recap_http_detection_toggle_conflict_and_revocation_roundtrip() {
    let (directory, state) = login_lock_test_state();
    let root = std::fs::canonicalize(directory.path()).unwrap();
    let config_root = root.join("isolated-claude");
    std::fs::create_dir_all(&config_root).unwrap();
    let text = config_root.to_string_lossy().replace('\\', "/");
    let text = text.strip_prefix("//?/").unwrap_or(&text);
    let home = if cfg!(windows) {
        format!("/mnt/{}/{}", text[..1].to_lowercase(), &text[3..])
    } else {
        text.to_owned()
    };
    let config_path = config_root.join("settings.json");
    std::fs::write(
        &config_path,
        r#"{"model":"gpt-6.1-sol","env":{"FIXTURE_SECRET":"must-not-be-returned"}}"#,
    )
    .unwrap();
    let environment: preferences::Environment = serde_json::from_value(json!({
        "id":"fixture", "label":"fixture", "distribution":"fixture", "user":"fixture",
        "home":home, "claudeExecutable":"/fixture/claude",
        "executables":{"claude":"/fixture/claude"}, "configured":true, "error":null,
        "codexHome":"", "claudeHome":home
    }))
    .unwrap();
    let instance = instances::id("claude", "fixture", "fixture");
    preferences::fixture_environments(directory.path(), vec![environment]).await;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let settings = RemoteAccessSettings {
        enabled: true,
        read_only: false,
        port: listener.local_addr().unwrap().port(),
        ..RemoteAccessSettings::default()
    };
    state.controller.publish_access_policy(&settings);
    let router = web_router(state.controller.clone(), settings.clone());
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let base = format!("http://127.0.0.1:{}", settings.port);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |path: &str, payload: Value, cookie: &str| {
        client
            .post(format!("{base}{path}"))
            .header("Origin", &base)
            .header("Cookie", cookie)
            .json(&payload)
    };
    let endpoint = "/api/settings/claude-recap";
    let original = std::fs::read(&config_path).unwrap();
    assert_eq!(
        request("/api/settings/environments", json!({}), "")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(std::fs::read(&config_path).unwrap(), original);
    let connected = request("/api/connect", json!({"key":LOGIN_TEST_KEY}), "")
        .send()
        .await
        .unwrap();
    assert_eq!(connected.status(), StatusCode::OK);
    let cookie = connected.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    // 同时识别同一个未配置实例时只允许一次初始化，不能创建重复写入或覆盖其他字段。
    let first = request("/api/settings/environments", json!({"force":true}), &cookie).send();
    let second = request("/api/settings/environments", json!({"force":true}), &cookie).send();
    let (first, second) = tokio::join!(first, second);
    let first = first.unwrap().json::<Value>().await.unwrap();
    let second = second.unwrap().json::<Value>().await.unwrap();
    assert_ne!(
        first["claudeRecapDefaults"][0]["initialized"],
        second["claudeRecapDefaults"][0]["initialized"]
    );
    let read = request(endpoint, json!({"instanceId":instance}), &cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(read["enabled"], false);
    assert_eq!(read["explicit"], true);
    assert!(!read.to_string().contains("must-not-be-returned"));
    let saved = request(endpoint, json!({"instanceId":instance,"operation":"save","enabled":true,"expectedRevision":read["revision"]}), &cookie)
        .send().await.unwrap().json::<Value>().await.unwrap();
    assert_eq!(saved["enabled"], true);
    let chosen = std::fs::read(&config_path).unwrap();
    let detected = request("/api/settings/environments", json!({"force":true}), &cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(detected["claudeRecapDefaults"][0]["initialized"], false);
    assert_eq!(std::fs::read(&config_path).unwrap(), chosen);
    assert_eq!(request(endpoint, json!({"instanceId":instance,"operation":"save","enabled":false,"expectedRevision":read["revision"]}), &cookie)
        .send().await.unwrap().status(), StatusCode::CONFLICT);
    assert_eq!(std::fs::read(&config_path).unwrap(), chosen);
    assert_eq!(
        request(
            endpoint,
            json!({"instanceId":"claude:wsl:unknown"}),
            &cookie
        )
        .send()
        .await
        .unwrap()
        .status(),
        StatusCode::NOT_FOUND
    );
    std::fs::write(&config_path, "{broken").unwrap();
    let invalid = request("/api/settings/environments", json!({"force":true}), &cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(invalid["claudeRecapDefaults"][0]["code"], 422);
    assert_eq!(std::fs::read_to_string(&config_path).unwrap(), "{broken");
    std::fs::write(&config_path, r#"{"model":"gpt-6.1-sol"}"#).unwrap();
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            read_only: true,
            ..settings
        });
    let denied = request("/api/settings/environments", json!({"force":true}), &cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(denied["claudeRecapDefaults"][0]["code"], 403);
    assert_eq!(
        std::fs::read_to_string(&config_path).unwrap(),
        r#"{"model":"gpt-6.1-sol"}"#
    );
    state.controller.auth.lock_state().await.devices.clear();
    assert_eq!(
        request(endpoint, json!({"instanceId":instance}), &cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    server.abort();
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "需要指定测试实例中事先创建的隔离配置；不访问真实用户配置"]
async fn claude_recap_native_wsl_file_preserves_linux_permissions() {
    let root = std::env::var("ELVES_RECAP_TEST_ROOT")
        .expect("请设置 ELVES_RECAP_TEST_ROOT 指向测试实例的隔离配置目录");
    assert!(root.starts_with("/home/elves-test/workspaces/temp/elves-recap-"));
    assert!(!root.split('/').any(|part| part == ".."));
    let inspect = || {
        let output = crate::process::hidden_command("wsl.exe")
            .args([
                "-d", claude::TEST_WSL_DISTRIBUTION, "-u", "elves-test", "--", "python3", "-c",
                "import json,sys;from pathlib import Path;p=Path(sys.argv[1]);s=p.stat();print(json.dumps({'mode':s.st_mode&0o777,'uid':s.st_uid,'gid':s.st_gid}))",
                &format!("{root}/settings.json"),
            ])
            .output()
            .unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let before = inspect();
    assert_eq!(
        before["mode"], 0o600,
        "原生夹具必须从仅本人可读写的权限开始"
    );
    let (directory, mut state) = login_lock_test_state();
    state.settings.read_only = false;
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: false,
            ..RemoteAccessSettings::default()
        });
    let environment: preferences::Environment = serde_json::from_value(json!({
        "id":"native-recap-test", "label":"test", "distribution":claude::TEST_WSL_DISTRIBUTION, "user":"elves-test",
        "home":"/home/elves-test", "claudeExecutable":"/home/elves-test/.local/bin/claude",
        "executables":{"claude":"/home/elves-test/.local/bin/claude"}, "configured":true, "error":null,
        "codexHome":"", "claudeHome":root
    })).unwrap();
    preferences::fixture_environments(directory.path(), vec![environment]).await;
    let instance = instances::id("claude", claude::TEST_WSL_DISTRIBUTION, "elves-test");
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    let detected = preferences::environments(
        State(state.clone()),
        headers.clone(),
        Json(json!({"force":true})),
    )
    .await
    .unwrap();
    let detected: Value = serde_json::from_slice(
        &axum::body::to_bytes(detected.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        detected["claudeRecapDefaults"][0].get("error").is_none(),
        "{detected}"
    );
    assert_eq!(inspect(), before);
    for enabled in [true, false] {
        let read = permissions::claude_recap_settings(
            State(state.clone()),
            headers.clone(),
            Json(json!({"instanceId":instance})),
        )
        .await
        .unwrap();
        let read: Value = serde_json::from_slice(
            &axum::body::to_bytes(read.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let saved = permissions::claude_recap_settings(State(state.clone()), headers.clone(), Json(json!({
            "instanceId":instance,"operation":"save","enabled":enabled,"expectedRevision":read["revision"]
        }))).await.unwrap();
        let saved: Value = serde_json::from_slice(
            &axum::body::to_bytes(saved.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(saved["enabled"], enabled);
        assert_eq!(inspect(), before, "原生 Linux 文件的权限和所有者必须保留");
    }
}
