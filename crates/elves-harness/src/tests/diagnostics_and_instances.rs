//! 近期优先级、连接与 Harness 诊断、存储交接、多实例只读/子代理隔离、原生置顶、Prompt 优化与 Claude Recap 测试。

use super::auth_and_transport::{
    cookie_headers, login_cookie_headers, register_test_device, test_web_state,
};
use super::helpers::*;
use super::service_side_lifecycle::{api_error_status, count_engine_method, stop_thread_ok};
use crate::http_api::*;
use crate::*;
use async_trait::async_trait;

async fn read_response_json(response: axum::response::Response, limit: usize) -> Value {
    let body = axum::body::to_bytes(response.into_body(), limit)
        .await
        .unwrap();
    serde_json::from_slice(&body).unwrap()
}

fn codex_sidebar_row(
    id: &str,
    status_type: &str,
    priority: Option<Value>,
    thread_source: Option<&str>,
) -> Value {
    let mut row = json!({
        "id": id,
        "backend": "codex",
        "instanceId": "codex:local",
        "status": {"type": status_type},
        "hasUnreadTurn": null,
        "requestsKnown": true,
        "requests": [],
        "parentThreadId": null,
        "attachedToThreadId": null,
        "ephemeral": false,
        "serviceSide": false
    });
    let obj = row.as_object_mut().unwrap();
    if let Some(priority) = priority {
        obj.insert("priority".into(), priority);
    }
    if let Some(source) = thread_source {
        obj.insert("threadSource".into(), json!(source));
    }
    row
}

fn sidebar_base_snapshot(recent: Vec<Value>, side_threads_complete: bool) -> Value {
    json!({
        "ok": true,
        "nativeBridge": "harness",
        "complete": true,
        "sideThreadsComplete": side_threads_complete,
        "projects": [],
        "pinnedThreads": [],
        "recent": recent
    })
}

async fn assert_subagent_actions_rejected(
    authorization: &HarnessAuthorization,
    actions: &[&str],
    payload: Value,
) {
    for action in actions {
        let failure = authorization
            .controller
            .call_backend(action, payload.clone(), authorization)
            .await
            .unwrap_err();
        assert_eq!(api_error_status(&failure), 403, "{action}");
    }
}

fn fixture_wsl_home(path: &std::path::Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let text = text.strip_prefix("//?/").unwrap_or(&text);
    if cfg!(windows) {
        format!("/mnt/{}/{}", text[..1].to_lowercase(), &text[3..])
    } else {
        text.to_owned()
    }
}

fn fixture_claude_env(
    id: &str,
    user: &str,
    home: &str,
    configured: bool,
) -> preferences::Environment {
    serde_json::from_value(json!({
        "id": id,
        "label": "fixture",
        "distribution": "fixture",
        "user": user,
        "home": home,
        "claudeExecutable": "/fixture/claude",
        "executables": {"claude": "/fixture/claude"},
        "configured": configured,
        "error": null,
        "codexHome": "",
        "claudeHome": home
    }))
    .unwrap()
}

async fn save_shared_settings_patch(
    client: &reqwest::Client,
    base: &str,
    cookie: &str,
    snapshot: &Value,
    patch: Value,
    context: &str,
) -> Value {
    let response = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": snapshot["revision"],
            "base": snapshot["settings"],
            "patch": patch
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200, "{context}");
    response.json::<Value>().await.unwrap()["snapshot"].clone()
}

#[tokio::test]
async fn receipt_http_rejection_preserves_not_sent_and_unknown_evidence() {
    for code in [409, 503, 504] {
        for unknown in [false, true] {
            let message = "  原生错误\n保留原文  ";
            let error = ApiError::new(code, message).with_outcome_unknown(unknown);
            let response = error.into_response();
            assert_eq!(response.status().as_u16(), code);
            let value = read_response_json(response, 8192).await;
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
    let local_list = call_ok(&local, "sidebar", query.clone()).await;
    assert_eq!(
        local_list["recentPriorityIds"],
        json!(["side-owner", "unread", "running"])
    );
    call_ok(&remote, "markRead", json!({"threadId":"unread"})).await;
    let reopened = call_ok(&remote, "sidebar", query.clone()).await;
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
    let local_list = call_ok(&local, "sidebar", query).await;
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
    let row = codex_sidebar_row(
        id,
        "notLoaded",
        Some(json!({
            "status": {"type": "notLoaded"},
            "active": false,
            "eligible": true,
            "attentionState": "idle"
        })),
        Some("user"),
    );
    let catalog = Arc::new(HydratingCatalog(std::sync::Mutex::new(
        sidebar_base_snapshot(vec![row], true),
    )));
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
async fn clear_recent_priority_allow_error_removes_failed_without_clearing_plain_unread() {
    struct ErrorCatalog(std::sync::Mutex<Value>);
    #[async_trait]
    impl TestRemoteBackend for ErrorCatalog {
        async fn call(&self, action: &str, _payload: Value) -> anyhow::Result<Value> {
            match action {
                "sidebar" => Ok(self.0.lock().unwrap().clone()),
                _ => anyhow::bail!("unexpected action: {action}"),
            }
        }
    }

    let (directory, remote) = harness_authorization_fixture(None).await;
    let log_path = directory.path().join("priority-allow-error.jsonl");
    let controller = &remote.controller;
    controller
        .diagnostic_logger()
        .set_path(Some(log_path.clone()));
    let failed_row = codex_sidebar_row(
        "codex-failed",
        "idle",
        Some(json!({
            "status": {"type": "idle"},
            "active": false,
            "eligible": true,
            "attentionState": "error",
            "error": true
        })),
        Some("user"),
    );
    let mut failed_row = failed_row;
    failed_row["hasUnreadTurn"] = json!(true);
    failed_row["lastTurnOutcome"] = json!({"status": "failed", "kind": "failed"});
    let mut unread_row = codex_sidebar_row(
        "codex-unread",
        "idle",
        Some(json!({
            "status": {"type": "idle"},
            "active": false,
            "eligible": true,
            "attentionState": "unread",
            "error": false
        })),
        Some("user"),
    );
    unread_row["hasUnreadTurn"] = json!(true);
    let catalog = Arc::new(ErrorCatalog(std::sync::Mutex::new(sidebar_base_snapshot(
        vec![failed_row, unread_row],
        true,
    ))));
    assert!(controller.engines.set_test_backend(catalog).is_ok());
    controller
        .engines
        .codex()
        .recent_priority
        .promote("codex-unread");
    controller
        .engines
        .codex()
        .recent_priority
        .promote("codex-failed");

    let batch_receipt = controller
        .execute(
            remote.device.clone(),
            "batch-clear-keeps-failed".into(),
            "clearRecentPriority".into(),
            json!({
                "threadIds": ["codex-failed", "codex-unread"],
                "enabledInstanceIds": ["codex:local"]
            }),
        )
        .await
        .unwrap();
    assert_eq!(batch_receipt["result"]["removed"], 0);
    assert_eq!(
        batch_receipt["result"]["recentPriorityIds"],
        json!(["codex-failed", "codex-unread"])
    );

    let single_receipt = controller
        .execute(
            remote.device.clone(),
            "single-remove-failed".into(),
            "clearRecentPriority".into(),
            json!({
                "threadIds": ["codex-failed", "codex-unread"],
                "enabledInstanceIds": ["codex:local"],
                "allowError": true
            }),
        )
        .await
        .unwrap();
    assert_eq!(single_receipt["result"]["removed"], 1);
    assert_eq!(
        single_receipt["result"]["removedIds"],
        json!(["codex-failed"])
    );
    assert_eq!(
        single_receipt["result"]["recentPriorityIds"],
        json!(["codex-unread"])
    );
    let log = std::fs::read_to_string(log_path).unwrap();
    assert!(log.contains("\"allowError\":true"));
}

#[tokio::test]
async fn harness_diagnostics_collects_local_runtime_priority_and_side_relationships() {
    struct DiagnosticsCatalog;
    #[async_trait]
    impl TestRemoteBackend for DiagnosticsCatalog {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            match action {
                "sidebar" => {
                    let mut snapshot = sidebar_base_snapshot(
                        vec![codex_sidebar_row("target", "idle", None, None)],
                        false,
                    );
                    let obj = snapshot.as_object_mut().unwrap();
                    obj.insert("sideThreadsError".into(), json!("持久侧边读取失败"));
                    obj.insert("sideThreadIds".into(), json!(["persistent-side"]));
                    obj.insert(
                        "unreadSideThreads".into(),
                        json!([{"id":"persistent-side","parentThreadId":"target-parent"}]),
                    );
                    Ok(snapshot)
                }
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

    let snapshot = call_ok(
        &authorization,
        "harnessDiagnostics",
        json!({"threadId":"target"}),
    )
    .await;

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
    let state = test_web_state(authorization.controller.clone());
    let headers = cookie_headers("elves_device=isolated-service-dispatch-token");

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
    assert_eq!(api_error_status(&stale), 409);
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
    assert_subagent_actions_rejected(
        &authorization,
        &[
            "sendText",
            "stop",
            "setModel",
            "setReasoningEffort",
            "respond",
            "rename",
            "delete",
        ],
        json!({"threadId": child, "text": "不能发送", "model": "test-model"}),
    )
    .await;
}

#[tokio::test]
async fn antigravity_subagent_write_actions_are_rejected_before_any_engine_dispatch() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let child = "antigravity-agent-00000000-0000-4000-8000-000000000001__00000000-0000-4000-8000-000000000002";
    assert_subagent_actions_rejected(
        &authorization,
        &[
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
        ],
        json!({
            "threadId": child,
            "text": "不能发送",
            "prompt": "不能发送",
            "model": "test-model",
            "permissionMode": "auto",
            "files": [{ "name": "a.txt", "dataBase64": "aGVsbG8=" }]
        }),
    )
    .await;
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
    assert_eq!(api_error_status(&failure), 400);
}

include!("acceptance/diagnostics_and_instances.rs");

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
    register_test_device(
        &state.controller,
        "diagnostic-fixture",
        "diagnostic-fixture",
        "private-fixture-cookie",
        120_000,
    )
    .await;
    let server = spawn_test_web_server(
        state.controller,
        RemoteAccessSettings {
            enabled: true,
            ..RemoteAccessSettings::default()
        },
        true,
    )
    .await;
    let address = server.address;
    let client = local_no_proxy_client();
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
            request = request.header("Authorization", "Bearer private-auth-token");
            request = request.header(
                "Referer",
                "http://entry.example:39399/chat?token=private-referer-token#private-frag",
            );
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

    let records = read_connection_request_details_without_secrets(
        &log_path,
        &[
            "private-fixture-cookie",
            "private-auth-token",
            "private-referer-token",
            "private-frag",
            "private-query-value",
            "private-client-close-reason",
        ],
    );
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
        // 拒绝时记下服务端说明及脱敏请求头/连接上下文；成功响应不附带请求头，避免日志膨胀。
        // 400 的握手失败由框架直接拒绝，不经过 ApiError，不要求原因。
        if status != 400 {
            assert_eq!(
                response["reason"].as_str().is_some(),
                status >= 400,
                "{response}"
            );
        }
        if status >= 400 {
            assert!(response["httpVersion"].as_str().is_some(), "{response}");
            assert!(response["host"].as_str().is_some(), "{response}");
            assert!(
                response["peerAddr"]
                    .as_str()
                    .is_some_and(|peer| peer.starts_with("127.0.0.1:")),
                "{response}"
            );
            assert!(response["headers"].is_object(), "{response}");
        } else {
            assert!(response.get("headers").is_none(), "{response}");
            assert!(response.get("peerAddr").is_none(), "{response}");
            assert!(response.get("frpCheck").is_none(), "{response}");
        }
    }
    let host_rejected = records
        .iter()
        .find(|record| {
            record["requestId"] == "http-host-rejected"
                && record["phase"] == "response_headers_ready"
        })
        .unwrap();
    assert_eq!(host_rejected["host"], "private-rejected-host.example");
    assert_eq!(
        host_rejected["headers"]["host"],
        "private-rejected-host.example"
    );
    assert_eq!(host_rejected["headers"]["cookie"], "[REDACTED]");
    assert_eq!(host_rejected["headers"]["authorization"], "[REDACTED]");
    assert_eq!(
        host_rejected["headers"]["referer"],
        "http://entry.example:39399/chat"
    );
    let closed = records
        .iter()
        .find(|record| record["phase"] == "websocket_handler_ended")
        .unwrap();
    assert_eq!(closed["requestId"], "ws-ready");
    assert_eq!(closed["closeReason"], "peer_close");
    assert_eq!(closed["closeCode"], 1000);
    assert!(closed.get("closeDetail").is_none(), "{closed}");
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
    server.shutdown().await;
}

#[tokio::test]
async fn connection_diagnostics_capture_frp_check_untracked_rejections_and_ws_receive_error() {
    use axum::Extension;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let (directory, state) = login_lock_test_state();
    let log_path = directory.path().join("frp-ws-diagnostics.jsonl");
    let logger = state.controller.diagnostic_logger();
    logger.set_path(Some(log_path.clone()));
    register_test_device(
        &state.controller,
        "frp-diag-fixture",
        "frp-diag-fixture",
        "private-frp-cookie",
        120_000,
    )
    .await;
    state
        .controller
        .tunnel
        .primary()
        .set_frp_for_test("http://frp.example:39399", "verified-frp-ingress");

    let settings = RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    };
    let frp_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let frp_addr = frp_listener.local_addr().unwrap();
    let frp_router = web_router(state.controller.clone(), settings.clone()).layer(Extension(
        frp_tunnel::Ingress("verified-frp-ingress".into()),
    ));
    let frp_task = tokio::spawn(async move {
        axum::serve(
            frp_listener,
            frp_router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap();
    });

    let direct_server = spawn_test_web_server(state.controller.clone(), settings, true).await;
    let client = local_no_proxy_client();
    let cookie = format!("{COOKIE_NAME}=private-frp-cookie");

    // 1. 经过已验证 FRP 端口但 Host 不匹配（如改写为 IP / 丢失端口）。
    assert_eq!(
        client
            .get(format!(
                "http://{frp_addr}/api/session?diag=http-frp-bad-host&secret=private-frp-query"
            ))
            .header("Host", "203.0.113.9:39399")
            .header("Cookie", &cookie)
            .header("X-Forwarded-For", "198.51.100.7")
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        403
    );
    // 2. 带公网 Host 但未经过已验证 FRP 监听端口（直连 45222 类场景）。
    assert_eq!(
        client
            .get(format!(
                "http://{}/api/session?diag=http-frp-no-ingress",
                direct_server.address
            ))
            .header("Host", "frp.example:39399")
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        403
    );
    // 3. 未带 diag 的 FRP 403 请求也记录脱敏快照，并在 10s 去重窗口内抑制重复记录。
    for _ in 0..2 {
        assert_eq!(
            client
                .get(format!(
                    "http://{frp_addr}/api/session?token=private-untracked-token"
                ))
                .header("Host", "203.0.113.10:39399")
                .header("Cookie", &cookie)
                .send()
                .await
                .unwrap()
                .status()
                .as_u16(),
            403
        );
    }

    // 4. WebSocket 超限消息触发 receive_failed，日志保留脱敏 closeDetail。
    let mut ws_req = format!("ws://{frp_addr}/api/events/ws?diag=ws-receive-fail")
        .into_client_request()
        .unwrap();
    ws_req
        .headers_mut()
        .insert("host", "frp.example:39399".parse().unwrap());
    ws_req
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (mut socket, response) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    assert_eq!(response.status().as_u16(), 101);
    let _ = socket.next().await.unwrap().unwrap();
    let _ = socket
        .send(tokio_tungstenite::tungstenite::Message::Text(
            "x".repeat(300 * 1024).into(),
        ))
        .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let text = std::fs::read_to_string(&log_path).unwrap();
            if text.contains("\"ws-receive-fail\"")
                && text.contains("\"phase\":\"websocket_handler_ended\"")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let records = read_connection_request_details_without_secrets(
        &log_path,
        &[
            "private-frp-cookie",
            "private-frp-query",
            "private-untracked-token",
        ],
    );

    let bad_host = records
        .iter()
        .find(|r| r["requestId"] == "http-frp-bad-host" && r["phase"] == "response_headers_ready")
        .unwrap();
    assert_eq!(bad_host["host"], "203.0.113.9:39399");
    assert!(
        bad_host["peerAddr"]
            .as_str()
            .is_some_and(|peer| peer.starts_with("127.0.0.1:")),
        "{bad_host}"
    );
    assert_eq!(bad_host["headers"]["cookie"], "[REDACTED]");
    assert_eq!(bad_host["headers"]["x-forwarded-for"], "198.51.100.7");
    assert_eq!(
        bad_host["frpCheck"],
        json!({
            "activeFrp": true,
            "activeHost": false,
            "hasFrpIngress": true,
            "acceptedFrpIngress": true
        })
    );

    let no_ingress = records
        .iter()
        .find(|r| r["requestId"] == "http-frp-no-ingress" && r["phase"] == "response_headers_ready")
        .unwrap();
    assert_eq!(no_ingress["host"], "frp.example:39399");
    assert!(
        no_ingress["peerAddr"]
            .as_str()
            .is_some_and(|peer| peer.starts_with("127.0.0.1:")),
        "{no_ingress}"
    );
    assert_eq!(
        no_ingress["frpCheck"],
        json!({
            "activeFrp": true,
            "activeHost": true,
            "hasFrpIngress": false,
            "acceptedFrpIngress": false
        })
    );

    let untracked: Vec<_> = records
        .iter()
        .filter(|r| r["phase"] == "frp_rejected")
        .collect();
    assert_eq!(untracked.len(), 1);
    assert!(untracked[0]["requestId"].is_null());
    assert_eq!(untracked[0]["path"], "/api/session");
    assert_eq!(untracked[0]["host"], "203.0.113.10:39399");
    assert!(
        untracked[0]["peerAddr"]
            .as_str()
            .is_some_and(|peer| peer.starts_with("127.0.0.1:")),
        "{}",
        untracked[0]
    );
    assert_eq!(untracked[0]["headers"]["cookie"], "[REDACTED]");
    assert_eq!(untracked[0]["suppressedPrevious"], 0);
    assert_eq!(untracked[0]["frpCheck"]["activeHost"], false);

    let ws_ended = records
        .iter()
        .find(|r| r["requestId"] == "ws-receive-fail" && r["phase"] == "websocket_handler_ended")
        .unwrap();
    assert_eq!(ws_ended["closeReason"], "receive_failed");
    assert!(
        ws_ended["closeDetail"]
            .as_str()
            .is_some_and(|detail| !detail.is_empty()),
        "{ws_ended}"
    );

    frp_task.abort();
    direct_server.shutdown().await;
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
        let sidebar = call_ok(&authorization, "sidebar", payload).await;
        assert!(sidebar["claudeDiscoveryError"].is_null(), "{sidebar}");
        assert_eq!(sidebar["recent"].as_array().unwrap().len(), 3);
    }
    let sidebar = call_ok(&authorization, "sidebar", json!({"includeClaude":true})).await;
    assert!(sidebar["claudeDiscoveryError"].is_string());
    authorization.controller.engines.codex().release().await;
}

#[tokio::test]
async fn sidebar_without_codex_reads_saved_projects_without_starting_the_backend() {
    #[derive(Default)]
    struct OfflineCodex(std::sync::atomic::AtomicUsize);
    #[async_trait]
    impl TestRemoteBackend for OfflineCodex {
        async fn call(&self, action: &str, _: Value) -> anyhow::Result<Value> {
            assert_eq!(action, "sidebar");
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            anyhow::bail!("Codex unavailable");
        }
    }

    let (directory, auth) = harness_authorization_fixture(None).await;
    let engines = &auth.controller.engines;
    let codex = Arc::new(OfflineCodex::default());
    assert!(engines.set_test_backend(codex.clone()).is_ok());
    let project = engines
        .codex()
        .add_local_folder(directory.path().to_str().unwrap())
        .await
        .unwrap();
    assert_lightweight_sidebar_contains_project(
        &auth,
        &project["id"],
        &[
            json!([]),
            json!(["antigravity:local"]),
            json!(["claude:local"]),
        ],
    )
    .await;
    engines.shared_settings().update(&json!({
        "operation":"save", "expectedRevision":0, "patch":{"sessionInstances":{"antigravity:local":true}}
    }), &auth).await.unwrap();
    let implicit = call_ok(&auth, "sidebar", json!({})).await;
    assert_eq!(implicit["projects"][0]["id"], project["id"]);
    assert!(implicit["projectPreferencesWarning"].is_null());
    assert_eq!(codex.0.load(std::sync::atomic::Ordering::SeqCst), 0);
    let mixed = call_ok(
        &auth,
        "sidebar",
        json!({"enabledInstanceIds":["codex:local","antigravity:local"],"lightweight":true}),
    )
    .await;
    assert_eq!(mixed["complete"], false);
    assert!(
        mixed["projectPreferencesWarning"]
            .as_str()
            .unwrap()
            .contains("Codex unavailable")
    );
    assert_eq!(mixed["projects"][0]["id"], project["id"]);
    let _ = call_err(
        &auth,
        "sidebar",
        json!({"enabledInstanceIds":["codex:local"]}),
    )
    .await;
    assert_eq!(codex.0.load(std::sync::atomic::Ordering::SeqCst), 2);
}

fn read_connection_request_details_without_secrets(
    log_path: &std::path::Path,
    secrets: &[&str],
) -> Vec<Value> {
    let text = std::fs::read_to_string(log_path).unwrap();
    for secret in secrets {
        assert!(!text.contains(secret), "diagnostics leaked {secret}");
    }
    text.lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|record| record["event"] == "remote_access.connection_request")
        .map(|record| record["detail"].clone())
        .collect()
}

async fn assert_lightweight_sidebar_contains_project(
    auth: &HarnessAuthorization,
    project_id: &Value,
    instance_id_sets: &[Value],
) {
    for ids in instance_id_sets {
        let sidebar = call_ok(
            auth,
            "sidebar",
            json!({"enabledInstanceIds": ids, "lightweight": true}),
        )
        .await;
        assert!(sidebar["projectPreferencesWarning"].is_null(), "{sidebar}");
        assert!(
            sidebar["projects"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| &p["id"] == project_id),
            "{sidebar}"
        );
    }
}

#[tokio::test]
async fn sort_and_pin_local_project_succeed_without_codex_cli() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let directory = tempfile::Builder::new()
        .prefix("sort-pin-no-codex-")
        .tempdir_in(&temp_root)
        .unwrap();
    install_test_access_key(directory.path());
    // 不安装 OfflineTestBackend，真实走 CodexHarness::call 分派路径；sort 与本地项目 pinProject 均不得触发 start() / Codex CLI。
    let controller = HarnessController::new(directory.path().to_path_buf()).unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    controller.tunnel.set_running(true);
    let device = register_test_device(
        &controller,
        "sort-pin-device",
        "无 Codex 排序置顶测试",
        "sort-pin-token",
        3_600_000,
    )
    .await;
    let auth = controller.authorization(device, Some("send"));
    let folder = directory.path().join("pin-sort-no-codex");
    std::fs::create_dir(&folder).unwrap();
    let project = controller
        .engines
        .codex()
        .add_local_folder(folder.to_str().unwrap())
        .await
        .unwrap();
    let project_id = project["id"].as_str().unwrap();

    for payload in [
        json!({"target":"grouping","mode":"manual","grouping":"list"}),
        json!({"target":"chats","mode":"manual"}),
        json!({"target":"projects","mode":"updated_at"}),
        json!({"target":"pinned","mode":"updated_at"}),
    ] {
        let res = call_ok(&auth, "sort", payload).await;
        assert_eq!(res, json!({"ok": true}));
    }
    let pin_res = call_ok(
        &auth,
        "pinProject",
        json!({"projectId": project_id, "pinned": true}),
    )
    .await;
    assert_eq!(pin_res, json!({"ok": true}));
    let merged = controller
        .engines
        .codex()
        .merge_local_projects(vec![])
        .await;
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0]["id"], project_id);
    assert_eq!(merged[0]["pinned"], true);
    assert!(crate::codex_service::is_cli_not_found_error(
        &anyhow::anyhow!(crate::codex_service::CODEX_CLI_NOT_FOUND_MSG)
    ));
    assert!(!crate::codex_service::is_cli_not_found_error(
        &anyhow::anyhow!("Codex unavailable")
    ));
}

#[tokio::test]
async fn session_bootstrap_and_sidebar_without_codex_do_not_leak_wsl_elves_us() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let dir_claude = tempfile::Builder::new()
        .prefix("session-only-claude-")
        .tempdir_in(&temp_root)
        .unwrap();
    install_test_access_key(dir_claude.path());
    // 不注入 test_backend，真实走 catalog.installed 判定；仅本机 claude:local 就绪且未安装 codex。
    let ctrl_claude = HarnessController::new(dir_claude.path().to_path_buf()).unwrap();
    ctrl_claude.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    ctrl_claude.tunnel.set_running(true);
    let fake_claude = dir_claude
        .path()
        .join("fake-claude")
        .to_string_lossy()
        .into_owned();
    let claude_only_env: preferences::Environment = serde_json::from_value(json!({
        "id": "local",
        "label": "本机",
        "distribution": "",
        "user": "",
        "home": dir_claude.path().to_string_lossy(),
        "claudeExecutable": fake_claude,
        "executables": { "claude": fake_claude },
        "configured": false,
        "error": null,
        "codexHome": dir_claude.path().join("isolated-codex").to_string_lossy(),
        "claudeHome": dir_claude.path().join("isolated-claude").to_string_lossy()
    }))
    .unwrap();
    preferences::fixture_environments(dir_claude.path(), vec![claude_only_env]).await;
    let state_claude = test_web_state(ctrl_claude.clone());
    let (_, headers_claude) = login_cookie_headers(&state_claude).await;
    let session_claude = http_api::session(axum::extract::State(state_claude), headers_claude)
        .await
        .unwrap()
        .0;
    assert_eq!(session_claude["codexInstalled"], false, "{session_claude}");
    assert_eq!(
        session_claude["claudeInstanceId"], "claude:local",
        "{session_claude}"
    );
    assert!(
        session_claude["claudeWslDistribution"].is_null(),
        "{session_claude}"
    );

    let dir_agy = tempfile::Builder::new()
        .prefix("session-only-agy-")
        .tempdir_in(&temp_root)
        .unwrap();
    install_test_access_key(dir_agy.path());
    let ctrl_agy = HarnessController::new(dir_agy.path().to_path_buf()).unwrap();
    ctrl_agy.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    ctrl_agy.tunnel.set_running(true);
    let fake_agy = dir_agy
        .path()
        .join("fake-agy")
        .to_string_lossy()
        .into_owned();
    let agy_only_env: preferences::Environment = serde_json::from_value(json!({
        "id": "local",
        "label": "本机",
        "distribution": "",
        "user": "",
        "home": dir_agy.path().to_string_lossy(),
        "claudeExecutable": "",
        "executables": { "antigravity": fake_agy },
        "configured": false,
        "error": null,
        "codexHome": dir_agy.path().join("isolated-codex").to_string_lossy(),
        "claudeHome": dir_agy.path().join("isolated-claude").to_string_lossy()
    }))
    .unwrap();
    preferences::fixture_environments(dir_agy.path(), vec![agy_only_env]).await;
    let state_agy = test_web_state(ctrl_agy.clone());
    let (_, headers_agy) = login_cookie_headers(&state_agy).await;
    let session_agy = http_api::session(axum::extract::State(state_agy), headers_agy)
        .await
        .unwrap()
        .0;
    assert_eq!(session_agy["codexInstalled"], false, "{session_agy}");
    assert!(session_agy["claudeInstanceId"].is_null(), "{session_agy}");
    assert!(
        session_agy["claudeWslDistribution"].is_null(),
        "{session_agy}"
    );

    // 验证当 Codex 返回 CODEX_CLI_NOT_FOUND_MSG 时，sidebar 静默回退本地文件夹列表且无虚假告警。
    struct MissingCodexCli;
    #[async_trait]
    impl TestRemoteBackend for MissingCodexCli {
        async fn call(&self, action: &str, _: Value) -> anyhow::Result<Value> {
            assert_eq!(action, "sidebar");
            anyhow::bail!("{}", crate::codex_service::CODEX_CLI_NOT_FOUND_MSG);
        }
    }
    let (sidebar_dir, sidebar_auth) = harness_authorization_fixture(None).await;
    let engines = &sidebar_auth.controller.engines;
    assert!(engines.set_test_backend(Arc::new(MissingCodexCli)).is_ok());
    let folder = sidebar_dir.path().join("local-only-project");
    std::fs::create_dir(&folder).unwrap();
    let project = engines
        .codex()
        .add_local_folder(folder.to_str().unwrap())
        .await
        .unwrap();
    assert_lightweight_sidebar_contains_project(
        &sidebar_auth,
        &project["id"],
        &[
            json!(["codex:local"]),
            json!(["codex:local", "claude:local"]),
            json!(["codex:local", "antigravity:local"]),
            json!(["claude:local"]),
        ],
    )
    .await;
}

#[tokio::test]
async fn workspace_context_for_saved_app_project_falls_back_when_codex_cli_missing() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let dir = tempfile::Builder::new()
        .prefix("saved-app-ctx-")
        .tempdir_in(&temp_root)
        .unwrap();
    install_test_access_key(dir.path());
    let project_dir = dir.path().join("legacy-app-workspace");
    std::fs::create_dir(&project_dir).unwrap();
    let cwd = project_dir.to_string_lossy().into_owned();
    std::fs::write(
        dir.path().join(".codex-global-state.json"),
        serde_json::to_vec(&json!({
            "local-projects": {
                "legacy-app-proj": {
                    "name": "历史 App 项目",
                    "rootPaths": [cwd]
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
    controller.engines.set_harness_connected(true);
    assert!(controller.engines.is_harness_connected());
    let codex = controller.engines.codex();
    // 校验 codex/mod.rs saved_project_action 条件与 codex/reads.rs 无连接回退逻辑均命中该历史项目。
    let saved_ctx = codex.saved_workspace_context("legacy-app-proj").await;
    if let Some(saved) = saved_ctx {
        assert_eq!(saved["cwd"], cwd);
        assert_eq!(saved["projectId"], "legacy-app-proj");
    }
    let resolved = codex
        .workspace_context(&json!({"projectId": "legacy-app-proj"}))
        .await
        .unwrap();
    assert_eq!(resolved["ok"], true, "{resolved}");
    assert_eq!(resolved["cwd"], cwd, "{resolved}");
    assert_eq!(resolved["projectId"], "legacy-app-proj", "{resolved}");
    assert!(crate::codex_service::is_cli_not_found_error(
        &anyhow::anyhow!(crate::codex_service::CODEX_CLI_NOT_FOUND_MSG)
    ));
}

#[tokio::test]
async fn harness_diagnostics_respects_disabled_codex_and_enabled_claude_only() {
    struct ForbidCodexDiagSidebar(std::sync::atomic::AtomicUsize);
    #[async_trait]
    impl TestRemoteBackend for ForbidCodexDiagSidebar {
        async fn call(&self, action: &str, _: Value) -> anyhow::Result<Value> {
            if action == "sidebar" {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                anyhow::bail!("codex:local 已禁用，diagnostics 不应请求 Codex sidebar");
            }
            anyhow::bail!("unexpected action: {action}");
        }
    }

    let (dir, auth) = harness_fixture_with_store(None).await;
    let auth = desktop_authorization(auth).await;
    let controller = &auth.controller;
    let backend = Arc::new(ForbidCodexDiagSidebar(Default::default()));
    assert!(controller.engines.set_test_backend(backend.clone()).is_ok());
    let local_env: preferences::Environment = serde_json::from_value(json!({
        "id": "local",
        "label": "本机",
        "distribution": "",
        "user": "",
        "home": dir.path().to_string_lossy(),
        "claudeExecutable": dir.path().join("fake-claude").to_string_lossy(),
        "executables": {"claude": dir.path().join("fake-claude").to_string_lossy()},
        "configured": false,
        "error": null,
        "codexHome": dir.path().join("isolated-codex").to_string_lossy(),
        "claudeHome": dir.path().join("isolated-claude").to_string_lossy()
    }))
    .unwrap();
    preferences::fixture_environments(dir.path(), vec![local_env]).await;
    controller
        .engines
        .shared_settings()
        .update(
            &json!({
                "operation": "save",
                "expectedRevision": 0,
                "patch": {
                    "sessionInstances": {
                        "codex:local": false,
                        "claude:local": true
                    }
                }
            }),
            &auth,
        )
        .await
        .unwrap();

    assert_eq!(
        controller.diagnostic_enabled_instance_ids().await,
        vec!["claude:local".to_owned()]
    );
    let snapshot = call_ok(&auth, "harnessDiagnostics", json!({})).await;
    assert_eq!(snapshot["ok"], true, "{snapshot}");
    assert_eq!(
        backend.0.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "禁用 codex:local 且仅启用 claude:local 时，harnessDiagnostics 不得强拉 codex sidebar"
    );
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
        let _ = call_err(&authorization, "send", payload).await;
    }
    let none = call_ok(&authorization, "sidebar", json!({"enabledInstanceIds":[]})).await;
    assert!(none["recent"].as_array().unwrap().is_empty());
    assert!(none["pinnedThreads"].as_array().unwrap().is_empty());
    assert!(none["claudeDiscoveryError"].is_null());
    let local = call_ok(
        &authorization,
        "sidebar",
        json!({"enabledInstanceIds":["codex:local","claude:local"]}),
    )
    .await;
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
    let sidebar = call_ok(&authorization, "sidebar", json!({})).await;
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
    let initial_moves = || count_engine_method(directory.path(), "thread/section/move", None);
    call_ok(
        &authorization,
        "pinThread",
        json!({"threadId":"old-a","pinned":true}),
    )
    .await;
    call_ok(
        &authorization,
        "pinThread",
        json!({"threadId":"custom","pinned":false}),
    )
    .await;
    assert_eq!(
        initial_moves(),
        0,
        "重复置顶不重排；取消未置顶项不清除自定义分区"
    );
    call_ok(
        &authorization,
        "pinThread",
        json!({"threadId":"old-b","pinned":false}),
    )
    .await;
    let sidebar = call_ok(&authorization, "sidebar", json!({})).await;
    assert_eq!(ids(&sidebar), ["old-a"], "取消后不能返回写入前的置顶缓存");
    call_ok(
        &authorization,
        "pinThread",
        json!({"threadId":"old-b","pinned":true}),
    )
    .await;
    let sidebar = call_ok(&authorization, "sidebar", json!({})).await;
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
    let error = call_err(
        &authorization,
        "pinThread",
        json!({"threadId":"old-b","pinned":false}),
    )
    .await;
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
async fn remove_project_hides_sessions_without_deleting_history_or_pins() {
    let (directory, auth) = harness_fixture().await;
    let created = call_ok(
        &auth,
        "create",
        json!({"projectId":"project-a","prompt":"wait keep history"}),
    )
    .await;
    let id = created["threadId"].as_str().unwrap();
    let thread = json!({"threadId":id});
    call_ok(&auth, "pinThread", json!({"threadId":id,"pinned":true})).await;
    let before = call_ok(&auth, "history", thread.clone()).await;
    assert!(!before["data"].as_array().unwrap().is_empty());
    let payload = json!({"projectId":"project-a"});
    let controller = &auth.controller;
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..Default::default()
    });
    let blocked = controller
        .execute(
            auth.device.clone(),
            "readonly-remove-project".into(),
            "removeProject".into(),
            payload.clone(),
        )
        .await
        .unwrap_err();
    assert_eq!(blocked.status_code(), 403);
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    let file = directory.path().join("keep.txt");
    std::fs::write(&file, "preserved").unwrap();
    let mut headers = cookie_headers("elves_device=isolated-service-dispatch-token");
    headers.insert("idempotency-key", "remove-project-once".parse().unwrap());
    for _ in 0..2 {
        let Json(receipt) = action(
            State(test_web_state(controller.clone())),
            axum::extract::Path("removeProject".into()),
            headers.clone(),
            Json(payload.clone()),
        )
        .await
        .unwrap();
        assert_eq!(receipt["state"], "completed", "{receipt}");
        assert_eq!(
            receipt["result"],
            json!({"ok":true,"projectId":"project-a"})
        );
    }
    let mut aliases = json!({"projects":[
        {"id":"renamed","serverProjectId":"project-a","roots":["D:/moved"]},
        {"id":"other","roots":[directory.path()]}
    ]});
    controller
        .engines
        .codex()
        .apply_project_visibility(&mut aliases);
    assert_eq!(
        aliases["projects"],
        json!([{"id":"other","roots":[directory.path()]}])
    );
    for lightweight in [false, true] {
        let sidebar = call_ok(&auth, "sidebar", json!({"lightweight":lightweight})).await;
        assert!(
            !sidebar["projects"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["id"] == "project-a")
        );
        for kind in ["recent", "pinnedThreads"] {
            assert!(
                !sidebar[kind]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["id"] == id),
                "{kind}: {sidebar}"
            );
        }
        assert!(
            !sidebar["recentPriorityIds"]
                .as_array()
                .unwrap()
                .contains(&json!(id))
        );
    }
    assert_eq!(
        call_ok(&auth, "history", thread).await["data"],
        before["data"]
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "preserved");
    let added = controller
        .engines
        .codex()
        .add_local_folder(directory.path().to_str().unwrap())
        .await
        .unwrap();
    let restored = call_ok(&auth, "sidebar", json!({})).await;
    for kind in ["recent", "pinnedThreads"] {
        let row = restored[kind]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id)
            .unwrap();
        assert_eq!(row["projectId"], added["id"]);
    }
    assert!(
        restored["recentPriorityIds"]
            .as_array()
            .unwrap()
            .contains(&json!(id))
    );
    assert_eq!(stop_thread_ok(&auth, id).await["ok"], true);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_goals_controls_and_workspace_preview_work() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = call_ok(
        &authorization,
        "create",
        json!({"projectId":"project-a","prompt":"wait goal",
            "goalMode":true,"model":"gpt-6.1-sol","reasoningEffort":"high"}),
    )
    .await;
    let id = created["threadId"].as_str().unwrap();
    assert_eq!(created["goalSubmission"]["goalSet"], "succeeded");
    for (operation, before, after) in [
        ("pause", "active", "paused"),
        ("resume", "paused", "active"),
    ] {
        let response = call_ok(
            &authorization,
            "updateGoal",
            json!({
                "threadId": id,
                "objective": "wait goal",
                "expectedCreatedAt": 1,
                "expectedObjective": "wait goal",
                "expectedStatus": before,
                "operation": operation
            }),
        )
        .await;
        assert_eq!(response["goal"]["status"], after);
    }
    assert_eq!(stop_thread_ok(&authorization, id).await["ok"], true);
    assert_eq!(
        call_ok(&authorization, "compact", json!({"threadId":id})).await["ok"],
        true
    );
    call_ok(
        &authorization,
        "rename",
        json!({"threadId":id,"title":"服务模式重命名"}),
    )
    .await;
    call_ok(
        &authorization,
        "pinThread",
        json!({"threadId":id,"pinned":true}),
    )
    .await;
    call_ok(
        &authorization,
        "pinProject",
        json!({"projectId":"project-a","pinned":true}),
    )
    .await;
    let sidebar = call_ok(&authorization, "sidebar", json!({})).await;
    assert_eq!(sidebar["pinnedThreads"][0]["title"], "服务模式重命名");
    assert_eq!(sidebar["projects"][0]["pinned"], true);
    let models = call_ok(&authorization, "models", json!({})).await;
    assert_eq!(models["defaultModel"], "gpt-6.1-sol");
    assert_eq!(
        call_ok(&authorization, "skills", json!({"threadId":id})).await["data"],
        json!([])
    );
    std::fs::write(directory.path().join("preview.txt"), "远程预览正文").unwrap();
    let headers = cookie_headers("elves_device=isolated-service-dispatch-token");
    let state = test_web_state(controller.clone());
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
    let deleted = call_ok(
        &authorization,
        "updateGoal",
        json!({
            "threadId": id,
            "objective": "wait goal",
            "expectedCreatedAt": 1,
            "expectedObjective": "wait goal",
            "expectedStatus": "active",
            "operation": "delete"
        }),
    )
    .await;
    assert!(deleted["goal"].is_null());
}

#[tokio::test]
async fn prompt_optimization_uses_selected_instance_requires_model_and_is_device_scoped() {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller.clone();
    let captured = Arc::new(Mutex::new(Vec::<Value>::new()));
    let release_slow = Arc::new(tokio::sync::Notify::new());
    let (slow_done_tx, slow_done_rx) = tokio::sync::oneshot::channel::<()>();
    let slow_done_tx = Arc::new(Mutex::new(Some(slow_done_tx)));
    {
        let captured = captured.clone();
        let release_slow = release_slow.clone();
        let slow_done_tx = slow_done_tx.clone();
        controller
            .engines
            .prompt_optimization()
            .set_test_runner(Arc::new(move |req| {
                let captured = captured.clone();
                let release_slow = release_slow.clone();
                let slow_done_tx = slow_done_tx.clone();
                Box::pin(async move {
                    struct DoneOnDrop(Option<tokio::sync::oneshot::Sender<()>>);
                    impl Drop for DoneOnDrop {
                        fn drop(&mut self) {
                            if let Some(tx) = self.0.take() {
                                let _ = tx.send(());
                            }
                        }
                    }
                    let _done_guard = if req.user_input.contains("cancel-after-start") {
                        Some(DoneOnDrop(slow_done_tx.lock().await.take()))
                    } else {
                        None
                    };
                    captured.lock().await.push(json!({
                        "instanceId": req.instance_id,
                        "model": req.model,
                        "reasoningEffort": req.reasoning_effort,
                        "instructions": req.instructions,
                        "userInput": req.user_input,
                    }));
                    if _done_guard.is_some() {
                        release_slow.notified().await;
                    }
                    Ok(prompt_optimization::OptimizeOutcome {
                        text: "优化结果".into(),
                        total_tokens: Some(23),
                        isolation_mode: Some("codex_isolated_home"),
                    })
                })
            }));
    }
    for (id, token) in [
        ("optimizer-a", "optimizer-cookie-a"),
        ("optimizer-b", "optimizer-cookie-b"),
    ] {
        register_test_device(&controller, id, id, token, 120_000).await;
    }
    let server = spawn_test_web_server(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            ..RemoteAccessSettings::default()
        },
        false,
    )
    .await;
    let base = server.origin.clone();
    let client = local_no_proxy_client();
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
    let snap1 = save_shared_settings_patch(
        &client,
        &base,
        cookie,
        &shared_before["snapshot"],
        json!({
            "promptOptimization": {
                "instanceId": "codex:local",
                "model": "gpt-optimizer-fixture",
                "reasoningEffort": "high",
                "includeRecentContext": true
            }
        }),
        "保存选定的提示词优化模型配置",
    )
    .await;
    // 回归验证：大提示词模板（~141 KiB）二次修改时 POST /api/settings/shared 同时携带 base + patch（> 280 KiB），
    // 不得被 Axum 默认 256 KiB DefaultBodyLimit 413 拒收。
    let large_a = "优".repeat(16_000);
    let large_b = "化".repeat(16_000);
    let snap2 = save_shared_settings_patch(
        &client,
        &base,
        cookie,
        &snap1,
        json!({
            "promptOptimization": {
                "prompts": {
                    "concise": large_a,
                    "structured": large_a,
                    "coding": large_a
                }
            }
        }),
        "首次写入大提示词模板",
    )
    .await;
    let snap3 = save_shared_settings_patch(
        &client,
        &base,
        cookie,
        &snap2,
        json!({
            "promptOptimization": {
                "prompts": {
                    "concise": large_b,
                    "structured": large_b,
                    "coding": large_b
                }
            }
        }),
        "大提示词二次修改（base+patch > 256 KiB）不得触发 HTTP 413",
    )
    .await;
    // 恢复默认模板供后续优化推理断言使用
    let _ = save_shared_settings_patch(
        &client,
        &base,
        cookie,
        &snap3,
        json!({
            "promptOptimization": {
                "prompts": shared_before["snapshot"]["settings"]["promptOptimization"]["prompts"]
            }
        }),
        "恢复默认提示词模板",
    )
    .await;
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
    release_slow.notify_one();
    tokio::time::timeout(Duration::from_secs(5), slow_done_rx)
        .await
        .expect("已取消的优化任务应在放行后完成退出")
        .unwrap();
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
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
    server.shutdown().await;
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
    let (_cookie, headers) = login_cookie_headers(&state).await;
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
    let (_cookie, headers) = login_cookie_headers(&state).await;
    let device = authorized(&state, &headers).await.unwrap();
    let authorization = state
        .controller
        .authorization(device, Some("initializeClaudeRecap"));
    let fixture_root = std::fs::canonicalize(directory.path()).unwrap();
    let environment = |index| {
        let home = fixture_wsl_home(&fixture_root.join(format!("claude-{index}")));
        let name = format!("fixture-{index}");
        fixture_claude_env(&name, &name, &home, false)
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
    let home = fixture_wsl_home(&config_root);
    let config_path = config_root.join("settings.json");
    std::fs::write(
        &config_path,
        r#"{"model":"gpt-6.1-sol","env":{"FIXTURE_SECRET":"must-not-be-returned"}}"#,
    )
    .unwrap();
    let environment = fixture_claude_env("fixture", "fixture", &home, true);
    let instance = instances::id("claude", "fixture", "fixture");
    preferences::fixture_environments(directory.path(), vec![environment]).await;
    let mut settings = RemoteAccessSettings {
        enabled: true,
        read_only: false,
        ..RemoteAccessSettings::default()
    };
    let server = spawn_test_web_server(state.controller.clone(), settings.clone(), true).await;
    settings.port = server.address.port();
    state.controller.publish_access_policy(&settings);
    let base = server.origin.clone();
    let client = local_no_proxy_client();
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
    server.shutdown().await;
}
