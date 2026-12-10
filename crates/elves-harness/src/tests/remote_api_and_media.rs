//! 远程 API 路由与载荷校验：关联线程、工作区标识、上下文用量、删除/Fast/目标编排路由、图片预览缓存与响应压缩。

use super::helpers::*;
use crate::http_api::*;
use crate::*;

#[test]
fn related_threads_payload_rejects_extra_fields_and_parent_self_close() {
    for action in ["relatedThreads", "createSideThread"] {
        assert!(validate_related_threads_payload(action, &json!({"threadId":"parent-1"})).is_ok());
        for payload in [
            Value::Null,
            json!([]),
            json!({}),
            json!({"threadId":null}),
            json!({"threadId":"../private"}),
            json!({"threadId":"parent-1","cwd":"C:\\private"}),
            json!({"threadId":"parent-1","parentThreadId":"other"}),
            json!({"threadId":"parent-1","prompt":"不要注入额外消息"}),
        ] {
            assert_eq!(
                validate_related_threads_payload(action, &payload)
                    .unwrap_err()
                    .status_code(),
                400
            );
        }
    }
    for effort in [json!("xhigh"), Value::Null] {
        assert!(
            validate_related_threads_payload(
                "createSideThread",
                &json!({"threadId":"parent-1","model":"selected-model","reasoningEffort":effort})
            )
            .is_ok()
        );
    }
    for payload in [
        json!({"threadId":"parent-1","model":""}),
        json!({"threadId":"parent-1","model":"bad\nmodel"}),
        json!({"threadId":"parent-1","model":42}),
        json!({"threadId":"parent-1","reasoningEffort":"unbounded"}),
        json!({"threadId":"parent-1","permissionMode":"full-access"}),
        json!({"threadId":"parent-1","permissionConfig":{"approvalPolicy":"never"}}),
        json!({"threadId":"parent-1","permissions":":danger-full-access"}),
    ] {
        assert_eq!(
            validate_related_threads_payload("createSideThread", &payload)
                .unwrap_err()
                .status_code(),
            400
        );
    }
    assert!(
        validate_related_threads_payload(
            "relatedThreads",
            &json!({"threadId":"parent-1","model":"selected-model"})
        )
        .is_err()
    );
    assert!(
        validate_related_threads_payload(
            "closeSideThread",
            &json!({"threadId":"side-1","parentThreadId":"parent-1"})
        )
        .is_ok()
    );
    for payload in [
        json!({"threadId":"side-1"}),
        json!({"threadId":"side-1","parentThreadId":null}),
        json!({"threadId":"parent-1","parentThreadId":"parent-1"}),
        json!({"threadId":"side-1","parentThreadId":"parent-1","delete":true}),
    ] {
        assert_eq!(
            validate_related_threads_payload("closeSideThread", &payload)
                .unwrap_err()
                .status_code(),
            400
        );
    }
}

#[tokio::test]
async fn related_threads_routes_preserve_auth_read_only_and_idempotency() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let state_dir = tempfile::Builder::new()
        .prefix("related-route-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(state_dir.path(), "related-test-key").unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(json!({"ok":true,"threadId":"side-1","parentThreadId":"parent-1"})),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), state_dir.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.tunnel.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "related-device".into(),
            name: "关联会话隔离验证".into(),
            token_hash: hash("related-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=related-cookie"),
    );
    let invoke = |name: &str, state, headers, payload| {
        action(State(state), Path(name.to_string()), headers, Json(payload))
    };
    for (index, (name, payload)) in [
        ("createSideThread", json!({"threadId":"parent-1"})),
        (
            "closeSideThread",
            json!({"threadId":"side-1","parentThreadId":"parent-1"}),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("related-{index}");
        headers.insert("idempotency-key", HeaderValue::from_str(&id).unwrap());
        assert_eq!(
            invoke(name, state.clone(), HeaderMap::new(), payload.clone())
                .await
                .unwrap_err()
                .status_code(),
            401
        );
        let mut read_only = state.clone();
        read_only.settings.read_only = true;
        assert_eq!(
            invoke(name, read_only, headers.clone(), payload.clone())
                .await
                .unwrap_err()
                .status_code(),
            403
        );
        let mut no_id = headers.clone();
        no_id.remove("idempotency-key");
        assert_eq!(
            invoke(name, state.clone(), no_id, payload.clone())
                .await
                .unwrap_err()
                .status_code(),
            400
        );
        assert_eq!(native.calls.lock().await.len(), index);
        let first = invoke(name, state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap()
            .0;
        assert_eq!(first["state"], "completed");
        assert_eq!(
            invoke(name, state.clone(), headers.clone(), payload)
                .await
                .unwrap()
                .0,
            first
        );
        assert_eq!(native.calls.lock().await.len(), index + 1);
    }
    let list_payload = json!({"threadId":"parent-1"});
    assert_eq!(
        read(
            State(state.clone()),
            Path("relatedThreads".into()),
            HeaderMap::new(),
            Json(list_payload.clone())
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
    let mut read_only = state.clone();
    read_only.settings.read_only = true;
    *native.result.lock().await = json!({"ok":true,"threadId":"parent-1","subagents":[],
        "completedSubagentCount":0,"sideThreads":[]});
    assert_eq!(
        read(
            State(read_only),
            Path("relatedThreads".into()),
            headers.clone(),
            Json(list_payload)
        )
        .await
        .unwrap()
        .status(),
        StatusCode::OK
    );
    assert_eq!(native.calls.lock().await.len(), 3);
    controller.auth.state.lock().await.devices.clear();
    assert_eq!(
        invoke(
            "createSideThread",
            state,
            headers,
            json!({"threadId":"parent-1"})
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
    assert_eq!(native.calls.lock().await.len(), 3);
}

#[test]
fn workspace_identity_requires_one_native_owner_and_never_accepts_a_cwd() {
    assert_eq!(
        workspace_identity(&json!({"threadId":"thread-1","path":"a.txt","section":"staged"}))
            .unwrap(),
        json!({"threadId":"thread-1"})
    );
    assert_eq!(
        workspace_identity(&json!({"projectId":"project-1"})).unwrap(),
        json!({"projectId":"project-1"})
    );
    assert_eq!(
        workspace_identity(&json!({"threadId":"thread-1","ifRevision":"a".repeat(64)})).unwrap(),
        json!({"threadId":"thread-1"})
    );
    for payload in [
        json!({}),
        json!({"threadId":"thread-1","projectId":"project-1"}),
        json!({"threadId":"thread-1","cwd":"C:\\private"}),
        json!({"threadId":"thread-1","root":"C:\\private"}),
        json!({"threadId":"../../private"}),
        json!({"projectId":null}),
        json!({"projectId":""}),
        json!({"threadId":"thread-1","ifRevision":null}),
        json!({"threadId":"thread-1","ifRevision":"a".repeat(63)}),
        json!({"threadId":"thread-1","ifRevision":"A".repeat(64)}),
        json!([]),
    ] {
        assert_eq!(workspace_identity(&payload).unwrap_err().status_code(), 400);
    }
}

fn context_usage_fixture() -> (tempfile::TempDir, PathBuf) {
    let directory = tempfile::Builder::new()
        .prefix("remote-context-")
        .tempdir_in(FsPath::new(env!("CARGO_MANIFEST_DIR")).join("../../temp"))
        .unwrap();
    let path = directory.path().join("thread.jsonl");
    let db = rusqlite::Connection::open(directory.path().join("state_5.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)")
        .unwrap();
    db.execute(
        "INSERT INTO threads VALUES (?1, ?2)",
        ["thread-1", "thread.jsonl"],
    )
    .unwrap();
    std::fs::write(&path, context_usage_event(175_828, 570_000)).unwrap();
    (directory, path)
}

fn context_usage_event(used: u64, capacity: u64) -> String {
    format!(
        "{}\n",
        json!({"type":"event_msg","payload":{"type":"token_count","info":{
            "last_token_usage":{"total_tokens":used},
            "total_token_usage":{"total_tokens":6_803_996},
            "model_context_window":capacity
        }}})
    )
}

#[test]
fn context_usage_reads_last_request_by_exact_id_and_preserves_native_values() {
    let (directory, _) = context_usage_fixture();
    let missing = json!({"ok":true,"thread":{"id":"thread-1","status":"idle","tokenUsage":null}});
    let result = context_usage::fill_missing(directory.path(), "thread-1", missing.clone());
    assert_eq!(
        result["thread"]["tokenUsage"]["last"]["totalTokens"],
        175_828
    );
    assert_eq!(
        result["thread"]["tokenUsage"]["modelContextWindow"],
        570_000
    );
    assert_eq!(result["thread"]["status"], "idle");
    assert!(result["thread"].get("rollout_path").is_none());
    let mut native = missing.clone();
    native["thread"]["tokenUsage"] = json!({"last":{"totalTokens":0},"modelContextWindow":123});
    assert_eq!(
        context_usage::fill_missing(directory.path(), "thread-1", native.clone()),
        native
    );
    assert_eq!(
        context_usage::fill_missing(directory.path(), "other-thread", missing.clone()),
        missing
    );
    let failure = json!({"ok":false,"thread":{"id":"thread-1"}});
    assert_eq!(
        context_usage::fill_missing(directory.path(), "thread-1", failure.clone()),
        failure
    );
}

#[test]
fn context_usage_cache_refreshes_after_append_and_truncate() {
    let (directory, path) = context_usage_fixture();
    let snapshot = || {
        context_usage::fill_missing(
            directory.path(),
            "thread-1",
            json!({"ok":true,"thread":{"id":"thread-1"}}),
        )["thread"]["tokenUsage"]
            .clone()
    };
    assert_eq!(snapshot()["last"]["totalTokens"], 175_828);
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    file.write_all(context_usage_event(42, 1000).as_bytes())
        .unwrap();
    file.write_all(
        b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":null}}\n",
    )
    .unwrap();
    file.write_all(b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":")
        .unwrap();
    file.flush().unwrap();
    assert_eq!(snapshot()["last"]["totalTokens"], 42);
    drop(file);
    std::fs::write(path, context_usage_event(0, 2000)).unwrap();
    assert_eq!(
        snapshot(),
        json!({"last":{"totalTokens":0},"modelContextWindow":2000})
    );
}

#[test]
fn context_usage_skips_fake_events_and_missing_measurements() {
    let (directory, path) = context_usage_fixture();
    let snapshot = || {
        context_usage::fill_missing(
            directory.path(),
            "thread-1",
            json!({"ok":true,"thread":{"id":"thread-1","tokenUsage":null}}),
        )
    };
    std::fs::write(
        &path,
        format!(
            "{}\n{}\n{}\n",
            json!({"type":"response_item","payload":{"type":"token_count","info":{
            "last_token_usage":{"total_tokens":50},"model_context_window":100}}}),
            json!({"type":"event_msg","payload":{"type":"token_count","info":{
            "total_token_usage":{"total_tokens":50},"model_context_window":100}}}),
            context_usage_event(100, 0)
        ),
    )
    .unwrap();
    assert!(snapshot()["thread"]["tokenUsage"].is_null());
    std::fs::remove_file(path).unwrap();
    assert!(snapshot()["thread"]["tokenUsage"].is_null());
    let empty = directory.path().join("missing-home");
    context_usage::fill_missing(
        &empty,
        "thread-1",
        json!({"ok":true,"thread":{"id":"thread-1"}}),
    );
    assert!(!empty.exists());
}

#[test]
fn context_usage_tail_expands_past_large_trailing_records() {
    let (directory, path) = context_usage_fixture();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    writeln!(
        file,
        "{}",
        json!({"type":"response_item","payload":{"text":"x".repeat(300_000)}})
    )
    .unwrap();
    file.flush().unwrap();
    let result = context_usage::fill_missing(
        directory.path(),
        "thread-1",
        json!({"ok":true,"thread":{"id":"thread-1"}}),
    );
    assert_eq!(
        result["thread"]["tokenUsage"]["last"]["totalTokens"],
        175_828
    );
}

#[tokio::test]
async fn context_usage_route_keeps_authorization_and_works_in_read_only_mode() {
    let (directory, _) = context_usage_fixture();
    configure_access_key(directory.path(), "context-test-key").unwrap();
    SettingsStore::new(directory.path().join("settings.json"))
        .save(&crate::settings::BackendSettings {
            codex_home_path: directory.path().to_string_lossy().into_owned(),
            ..Default::default()
        })
        .unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(json!({"ok":true,"thread":{"id":"thread-1","tokenUsage":null}})),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), directory.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..Default::default()
    });
    controller.tunnel.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "context-device".into(),
            name: "上下文验证".into(),
            token_hash: hash("context-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: Default::default(),
    };
    let invoke = |headers| {
        read(
            State(state.clone()),
            Path("thread".into()),
            headers,
            Json(json!({"threadId":"thread-1"})),
        )
    };
    assert_eq!(
        invoke(HeaderMap::new()).await.unwrap_err().status_code(),
        401
    );
    assert!(native.calls.lock().await.is_empty());
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        "elves_device=context-cookie".parse().unwrap(),
    );
    let response = invoke(headers.clone()).await.unwrap();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        value["thread"]["tokenUsage"]["last"]["totalTokens"],
        175_828
    );
    controller.auth.state.lock().await.devices.clear();
    assert_eq!(invoke(headers).await.unwrap_err().status_code(), 401);
    assert_eq!(native.calls.lock().await.len(), 1);
}

#[test]
fn delete_thread_payload_requires_a_single_real_thread_uuid() {
    for backend in ["claude", "antigravity"] {
        assert!(
            validate_delete_thread_payload(&json!({
                "threadId":format!("{backend}-01234567-89ab-4cde-8123-456789abcdef"),
                "permanent":true
            }))
            .is_ok()
        );
    }
    assert!(
        validate_delete_thread_payload(&json!({"threadId":"01234567-89ab-4cde-8123-456789abcdef"}))
            .is_ok()
    );
    for payload in [
        Value::Null,
        json!([]),
        json!({}),
        json!({"threadId":42}),
        json!({"threadId":"client-new-thread-1"}),
        json!({"threadId":"local:01234567-89ab-4cde-8123-456789abcdef"}),
        json!({"threadId":"cloud:01234567-89ab-4cde-8123-456789abcdef"}),
        json!({"threadId":"0123456789ab4cde8123456789abcdef"}),
        json!({"threadId":"01234567-89ab-4cde-8123-456789abcdef","hostId":"local"}),
        json!({"threadId":"01234567-89ab-4cde-8123-456789abcdef","force":true}),
        json!({"threadId":"01234567-89ab-4cde-8123-456789abcdef","permanent":true}),
        json!({"threadId":"claude-01234567-89ab-4cde-8123-456789abcdef","permanent":false}),
    ] {
        assert_eq!(
            validate_delete_thread_payload(&payload)
                .unwrap_err()
                .status_code(),
            400
        );
    }
}

struct RecordingActionBridge {
    calls: Mutex<Vec<(String, Value)>>,
    result: Mutex<Value>,
}

#[async_trait::async_trait]
impl TestRemoteBackend for RecordingActionBridge {
    async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
        self.calls.lock().await.push((action.to_string(), payload));
        Ok(self.result.lock().await.clone())
    }
}

#[test]
fn remote_fast_payload_requires_model_identity_and_explicit_boolean() {
    for payload in [
        json!({"model":"gpt-fixture"}),
        json!({"model":"gpt-fixture","threadId":"thread-1"}),
        json!({"model":"x".repeat(256),"threadId":"x".repeat(120)}),
    ] {
        assert!(validate_fast_payload("fast", &payload).is_ok());
    }
    for payload in [
        Value::Null,
        json!([]),
        json!({}),
        json!({"model":null}),
        json!({"model":true}),
        json!({"model":""}),
        json!({"model":" "}),
        json!({"model":"x".repeat(257)}),
        json!({"model":"gpt-fixture","threadId":null}),
        json!({"model":"gpt-fixture","threadId":false}),
        json!({"model":"gpt-fixture","threadId":""}),
        json!({"model":"gpt-fixture","threadId":"../other"}),
        json!({"model":"gpt-fixture","threadId":"local:thread-1"}),
        json!({"model":"gpt-fixture","threadId":"x".repeat(121)}),
    ] {
        assert_eq!(
            validate_fast_payload("fast", &payload)
                .unwrap_err()
                .status_code(),
            400,
            "payload: {payload}"
        );
    }
    for enabled in [false, true] {
        assert!(
            validate_fast_payload(
                "setFast",
                &json!({"model":"gpt-fixture","threadId":"thread-1","enabled":enabled})
            )
            .is_ok()
        );
    }
    for payload in [
        json!({"model":"gpt-fixture","enabled":true}),
        json!({"model":"gpt-fixture","threadId":"thread-1"}),
        json!({"model":"gpt-fixture","threadId":"thread-1","enabled":null}),
        json!({"model":"gpt-fixture","threadId":"thread-1","enabled":"true"}),
        json!({"model":"gpt-fixture","threadId":"thread-1","enabled":1}),
    ] {
        assert_eq!(
            validate_fast_payload("setFast", &payload)
                .unwrap_err()
                .status_code(),
            400
        );
    }
    for action in ["send", "create"] {
        assert!(validate_fast_payload(action, &json!({})).is_ok());
        for enabled in [false, true] {
            assert!(validate_fast_payload(action, &json!({"fastMode":enabled})).is_ok());
        }
        for enabled in [Value::Null, json!("false"), json!(1), json!({})] {
            assert_eq!(
                validate_fast_payload(action, &json!({"fastMode":enabled}))
                    .unwrap_err()
                    .status_code(),
                400
            );
        }
    }
    let goal = json!({"projectId":null,"prompt":"新目标","goalMode":true,"fastMode":true});
    assert!(validate_fast_payload("create", &goal).is_ok());
    assert!(validate_goal_composer_payload("create", &goal).is_ok());
}

#[tokio::test]
async fn remote_fast_routes_preserve_authorization_read_only_and_idempotency() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let state_dir = tempfile::Builder::new()
        .prefix("fast-route-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(state_dir.path(), "fast-test-key").unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(json!({"ok":true,"threadId":"thread-1",
            "model":"gpt-fixture","supported":true,"enabled":true})),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), state_dir.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.tunnel.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "fast-device".into(),
            name: "Fast 隔离验证".into(),
            token_hash: hash("fast-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=fast-cookie"),
    );
    headers.insert("idempotency-key", HeaderValue::from_static("fast-1"));
    let payload = json!({"threadId":"thread-1","model":"gpt-fixture","enabled":true});
    let invoke = |state, headers, payload| {
        action(State(state), Path("setFast".into()), headers, Json(payload))
    };
    assert_eq!(
        invoke(state.clone(), HeaderMap::new(), payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        401
    );
    assert_eq!(
        read(
            State(state.clone()),
            Path("fast".into()),
            HeaderMap::new(),
            Json(json!({"model":"gpt-fixture"}))
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
    let mut read_only = state.clone();
    read_only.settings.read_only = true;
    assert_eq!(
        invoke(read_only.clone(), headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        403
    );
    let mut no_id = headers.clone();
    no_id.remove("idempotency-key");
    assert_eq!(
        invoke(state.clone(), no_id, payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        400
    );
    assert_eq!(
        invoke(
            state.clone(),
            headers.clone(),
            json!({"threadId":"thread-1","model":"gpt-fixture","enabled":"true"})
        )
        .await
        .unwrap_err()
        .status_code(),
        400
    );
    assert_eq!(
        read(
            State(state.clone()),
            Path("fast".into()),
            headers.clone(),
            Json(json!({"model":"gpt-fixture","threadId":"../other"}))
        )
        .await
        .unwrap_err()
        .status_code(),
        400
    );
    assert!(native.calls.lock().await.is_empty());
    assert_eq!(
        read(
            State(read_only),
            Path("fast".into()),
            headers.clone(),
            Json(json!({"model":"gpt-fixture"}))
        )
        .await
        .unwrap()
        .status(),
        StatusCode::OK
    );
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..RemoteAccessSettings::default()
    });
    assert_eq!(
        invoke(state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        403,
        "运行时只读策略也必须阻止 Fast 写入"
    );
    assert_eq!(native.calls.lock().await.len(), 1);
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    let first = invoke(state.clone(), headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(first["state"], "completed");
    assert_eq!(
        invoke(state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap()
            .0,
        first
    );
    assert_eq!(
        invoke(
            state.clone(),
            headers.clone(),
            json!({"threadId":"thread-1","model":"gpt-fixture","enabled":false})
        )
        .await
        .unwrap_err()
        .status_code(),
        409
    );
    let calls = native.calls.lock().await.clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "fast");
    assert_eq!(calls[1], ("setFast".into(), payload.clone()));
    controller.auth.state.lock().await.devices.clear();
    assert_eq!(
        invoke(state, headers, payload)
            .await
            .unwrap_err()
            .status_code(),
        401
    );
    assert_eq!(native.calls.lock().await.len(), 2);
}

#[test]
fn image_preview_preserves_alpha_and_bounded_cache() {
    use image::GenericImageView;
    let original = image::RgbaImage::from_fn(1200, 800, |x, y| {
        image::Rgba([(x % 256) as u8, (y % 256) as u8, (x * y % 256) as u8, 96])
    });
    let mut encoded = Cursor::new(Vec::new());
    original.write_to(&mut encoded, ImageFormat::Png).unwrap();
    let source = LoadedImage {
        bytes: encoded.into_inner(),
        mime: "image/png",
    };
    let preview = image_preview::thumbnail(&source).unwrap();
    assert!(preview.bytes.len() < source.bytes.len());
    assert_eq!(preview.mime, "image/webp");
    let decoded = image::load_from_memory(&preview.bytes).unwrap();
    assert_eq!(decoded.dimensions(), (256, 171));
    assert_eq!(decoded.to_rgba8().get_pixel(100, 80)[3], 96);
    let mut small = Cursor::new(Vec::new());
    image::RgbaImage::new(50, 50)
        .write_to(&mut small, ImageFormat::Png)
        .unwrap();
    assert!(
        image_preview::thumbnail(&LoadedImage {
            bytes: small.into_inner(),
            mime: "image/png",
        })
        .is_none()
    );
    let mut cache = image_preview::PreviewCache::default();
    cache.insert([1; 32], Some(preview));
    cache.insert([2; 32], None);
    assert!(cache.get(&[1; 32]).unwrap().is_some());
    assert!(cache.get(&[2; 32]).unwrap().is_none());
    for value in 3..=131 {
        cache.insert([value; 32], None);
    }
    assert!(cache.get(&[1; 32]).is_none());
    assert!(cache.get(&[131; 32]).is_some());
}

#[tokio::test]
async fn image_http_cache_revalidates_content_and_authorization() {
    let directory = tempfile::tempdir().unwrap();
    configure_access_key(directory.path(), "image-cache-test-key").unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.path().to_path_buf(),
    )
    .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.tunnel.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "image-cache-device".into(),
            name: "图片缓存回归".into(),
            token_hash: hash("image-cache-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let source_path = directory.path().join("image.png");
    let write_source = |seed: u32| {
        image::RgbaImage::from_fn(1200, 800, |x, y| {
            image::Rgba([
                ((x + seed) % 256) as u8,
                (y % 256) as u8,
                (x * y % 256) as u8,
                255,
            ])
        })
        .save(&source_path)
        .unwrap();
    };
    write_source(0);
    let image_id = controller
        .workspace
        .images
        .write()
        .unwrap()
        .register(source_path.clone());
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
    let base = format!("http://127.0.0.1:{port}/api/images/{image_id}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |url: String| {
        client
            .get(url)
            .header(reqwest::header::COOKIE, "elves_device=image-cache-cookie")
    };
    let unauthorized = client.get(&base).send().await.unwrap();
    assert_eq!(unauthorized.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert_eq!(
        unauthorized.headers()[reqwest::header::CACHE_CONTROL],
        "no-store"
    );
    let mut etags = Vec::new();
    for (url, expected_mime) in [
        (base.clone(), "image/png"),
        (format!("{base}/thumbnail"), "image/webp"),
    ] {
        let response = request(url.clone()).send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_TYPE],
            expected_mime
        );
        assert_eq!(
            response.headers()[reqwest::header::CACHE_CONTROL],
            "private, no-cache"
        );
        assert_eq!(response.headers()[reqwest::header::VARY], "Cookie");
        let etag = response.headers()[reqwest::header::ETAG].clone();
        let bytes = response.bytes().await.unwrap();
        if expected_mime == "image/png" {
            assert_eq!(bytes.as_ref(), std::fs::read(&source_path).unwrap());
        }
        let unchanged = request(url)
            .header(reqwest::header::IF_NONE_MATCH, &etag)
            .send()
            .await
            .unwrap();
        assert_eq!(unchanged.status(), reqwest::StatusCode::NOT_MODIFIED);
        assert_eq!(unchanged.headers()[reqwest::header::VARY], "Cookie");
        assert!(unchanged.bytes().await.unwrap().is_empty());
        etags.push(etag);
    }
    write_source(40);
    for (index, url) in [base.clone(), format!("{base}/thumbnail")]
        .into_iter()
        .enumerate()
    {
        let changed = request(url)
            .header(reqwest::header::IF_NONE_MATCH, &etags[index])
            .send()
            .await
            .unwrap();
        assert_eq!(changed.status(), reqwest::StatusCode::OK);
        assert_ne!(changed.headers()[reqwest::header::ETAG], etags[index]);
    }
    // 服务重启会丢失内存媒体 ID；原图存在时，旧 URL 的重试也不能代替按消息重新注册。
    *controller.workspace.images.write().unwrap() = ImageRegistry::default();
    assert!(source_path.is_file());
    for url in [base.clone(), format!("{base}/thumbnail")] {
        let expired = request(url).send().await.unwrap();
        assert_eq!(expired.status(), reqwest::StatusCode::NOT_FOUND);
    }
    let mut reread = json!({"scope":"items","data":[{
        "type":"agentMessage","id":"preview-message",
        "text":format!("![预览](<{}>)", source_path.display())
    }]});
    controller.attach_history_images(&mut reread);
    let fresh_path = reread["data"][0]["remoteImages"][0]["url"]
        .as_str()
        .expect("重读原消息应登记新的受鉴权图片地址");
    let base = format!("http://127.0.0.1:{port}{fresh_path}");
    let image_id = fresh_path.rsplit('/').next().unwrap().to_owned();
    let restored = request(base.clone()).send().await.unwrap();
    assert_eq!(restored.status(), reqwest::StatusCode::OK);
    assert_eq!(
        restored.bytes().await.unwrap().as_ref(),
        std::fs::read(&source_path).unwrap()
    );
    std::fs::remove_file(&source_path).unwrap();
    let missing = request(base.clone()).send().await.unwrap();
    assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);
    assert_eq!(
        missing.headers()[reqwest::header::CACHE_CONTROL],
        "no-store"
    );
    controller.auth.state.lock().await.devices.clear();
    for (index, url) in [
        base,
        format!("http://127.0.0.1:{port}/api/images/{image_id}/thumbnail"),
    ]
    .into_iter()
    .enumerate()
    {
        let revoked = request(url)
            .header(reqwest::header::IF_NONE_MATCH, &etags[index])
            .send()
            .await
            .unwrap();
        assert_eq!(revoked.status(), reqwest::StatusCode::UNAUTHORIZED);
        assert_eq!(
            revoked.headers()[reqwest::header::CACHE_CONTROL],
            "no-store"
        );
        assert!(!revoked.headers().contains_key(reqwest::header::ETAG));
    }
    assert_eq!(
        controller.workspace.image_preview_slots.available_permits(),
        2
    );
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn read_response_compression_preserves_auth_and_private_payloads() {
    let state_dir = tempfile::tempdir().unwrap();
    configure_access_key(state_dir.path(), "compression-test-key").unwrap();
    let expected = json!({
        "ok": true,
        "data": [{
            "id": "isolated-turn",
            "items": [{
                "id": "isolated-message",
                "type": "agentMessage",
                "text": "这是用于弱网传输验证的合成会话内容，不涉及真实会话。".repeat(1000)
            }]
        }]
    });
    let original_bytes = serde_json::to_vec(&expected).unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(expected.clone()),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), state_dir.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.tunnel.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "compression-device".into(),
            name: "隔离传输验证".into(),
            token_hash: hash("compression-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let router = web_router(
        controller,
        RemoteAccessSettings {
            enabled: true,
            port,
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |encoding: &str| {
        client
            .post(format!("{base_url}/api/read/history"))
            .header(reqwest::header::ORIGIN, &base_url)
            .header(reqwest::header::ACCEPT_ENCODING, encoding)
            .header(reqwest::header::IF_NONE_MATCH, "*")
            .json(&json!({"threadId":"isolated-thread"}))
    };
    let denied = request("gzip").send().await.unwrap();
    assert_eq!(denied.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert!(native.calls.lock().await.is_empty());
    for (encoding, compressed) in [
        ("gzip", true),
        ("identity", false),
        ("gzip;q=0, *;q=1", false),
    ] {
        let response = request(encoding)
            .header(reqwest::header::COOKIE, "elves_device=compression-cookie")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            response.headers()[reqwest::header::CACHE_CONTROL],
            "no-store"
        );
        assert_eq!(response.headers()[reqwest::header::VARY], "Accept-Encoding");
        assert!(!response.headers().contains_key(reqwest::header::ETAG));
        assert_eq!(
            response.headers().get(reqwest::header::CONTENT_ENCODING),
            compressed.then_some(&HeaderValue::from_static("gzip"))
        );
        let body = response.bytes().await.unwrap();
        let decoded = if compressed {
            assert!(body.len() < original_bytes.len() / 4);
            println!(
                "合成历史正文：identity={} bytes，gzip={} bytes",
                original_bytes.len(),
                body.len()
            );
            let mut decoded = Vec::new();
            flate2::read::GzDecoder::new(&body[..])
                .read_to_end(&mut decoded)
                .unwrap();
            decoded
        } else {
            body.to_vec()
        };
        // 历史读取统一补定时消息存储状态（d6b5df6a），压缩与否都必须带同一个字段。
        let mut expected_response = expected.clone();
        expected_response["scheduledMessagesError"] = Value::Null;
        assert!(
            serde_json::from_slice::<Value>(&decoded).unwrap() == expected_response,
            "压缩与未压缩响应必须保留完整相同的 JSON 正文"
        );
    }
    *native.result.lock().await = json!({"ok":true,"data":[]});
    let small = request("gzip")
        .header(reqwest::header::COOKIE, "elves_device=compression-cookie")
        .send()
        .await
        .unwrap();
    assert_eq!(small.status(), reqwest::StatusCode::OK);
    assert!(
        !small
            .headers()
            .contains_key(reqwest::header::CONTENT_ENCODING)
    );
    assert_eq!(
        small.json::<Value>().await.unwrap(),
        json!({"ok":true,"data":[],"scheduledMessagesError":null})
    );
    assert_eq!(native.calls.lock().await.len(), 4);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn delete_thread_action_preserves_auth_read_only_and_idempotency() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let state_dir = tempfile::Builder::new()
        .prefix("delete-route-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(state_dir.path(), "delete-test-key").unwrap();
    let thread_id = "01234567-89ab-4cde-8123-456789abcdef";
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(
            json!({"ok":true,"threadId":thread_id,"deleted":true,"status":"local_deleted"}),
        ),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), state_dir.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.tunnel.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "test-device".into(),
            name: "隔离删除测试".into(),
            token_hash: hash("test-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let payload = json!({"threadId":thread_id});
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=test-cookie"),
    );
    headers.insert("idempotency-key", HeaderValue::from_static("delete-1"));
    let invoke = |state, headers, payload| {
        action(
            State(state),
            Path("deleteThread".to_string()),
            headers,
            Json(payload),
        )
    };
    assert_eq!(
        invoke(state.clone(), HeaderMap::new(), payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        401
    );
    let mut read_only = state.clone();
    read_only.settings.read_only = true;
    assert_eq!(
        invoke(read_only, headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        403
    );
    assert_eq!(
        invoke(
            state.clone(),
            headers.clone(),
            json!({"threadId":"client-new-thread-1"})
        )
        .await
        .unwrap_err()
        .status_code(),
        400
    );
    let mut no_id = headers.clone();
    no_id.remove("idempotency-key");
    assert_eq!(
        invoke(state.clone(), no_id, payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        400
    );
    assert!(native.calls.lock().await.is_empty());
    assert_eq!(
        action(
            State(state.clone()),
            Path("deleteLocalThread".to_string()),
            headers.clone(),
            Json(payload.clone()),
        )
        .await
        .unwrap_err()
        .status_code(),
        404,
        "本机管理器的删除入口不能通过远程 HTTP 调用"
    );
    assert!(native.calls.lock().await.is_empty());
    let first = invoke(state.clone(), headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(first["state"], "completed");
    assert_eq!(first["result"]["deleted"], true);
    assert_eq!(
        invoke(state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap()
            .0,
        first
    );
    assert_eq!(
        invoke(
            state.clone(),
            headers.clone(),
            json!({"threadId":"fedcba98-7654-4321-8abc-0123456789ab"})
        )
        .await
        .unwrap_err()
        .status_code(),
        409
    );
    assert_eq!(
        *native.calls.lock().await,
        vec![("deleteThread".to_string(), payload.clone())]
    );
    *native.result.lock().await = json!({"ok":false,"threadId":thread_id,"outcomeUnknown":true});
    headers.insert("idempotency-key", HeaderValue::from_static("delete-2"));
    let unknown = invoke(state.clone(), headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(unknown["state"], "unknown");
    assert_eq!(
        invoke(state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap()
            .0,
        unknown
    );
    assert_eq!(native.calls.lock().await.len(), 2);
    *native.result.lock().await = json!({"ok":true,"threadId":thread_id,"deleted":true,"status":"partial","message":"mock 最近列表更新失败"});
    headers.insert("idempotency-key", HeaderValue::from_static("delete-3"));
    let partial = invoke(state.clone(), headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(partial["state"], "completed");
    assert_eq!(partial["result"]["status"], "partial");
    controller.auth.state.lock().await.devices.clear();
    assert_eq!(
        invoke(state, headers, payload)
            .await
            .unwrap_err()
            .status_code(),
        401
    );
    assert_eq!(native.calls.lock().await.len(), 3);
}

#[test]
fn claude_question_answer_images_use_authorized_image_urls() {
    let directory = tempfile::tempdir().unwrap();
    let controller = HarnessController::new(directory.path().to_owned()).unwrap();
    let mut encoded = Cursor::new(Vec::new());
    image::RgbaImage::new(1, 1)
        .write_to(&mut encoded, ImageFormat::Png)
        .unwrap();
    let data_url = format!(
        "data:image/png;base64,{}",
        STANDARD.encode(encoded.get_ref())
    );
    let question = |tool: &str| {
        json!({"scope":"items","data":[{"id":"q1","type":"dynamicToolCall","source":"claude",
            "tool":tool,"status":"completed","questionAnswers":[
                {"question":"第一题？","answer":"按截图处理","images":[{"url":data_url}]},
                {"question":"第二题？","answer":null,"images":[]}]}]})
    };
    let mut history = question("AskUserQuestion");
    controller.attach_history_images(&mut history);
    let item = &history["data"][0];
    let source = item["questionAnswers"][0]["images"][0]["url"]
        .as_str()
        .unwrap();
    assert!(source.starts_with("inline:"), "原图 data URL 不随条目下发");
    assert_eq!(item["remoteImages"][0]["source"], source);
    assert!(
        item["remoteImages"][0]["url"]
            .as_str()
            .unwrap()
            .starts_with("/api/images/")
    );
    // 只有 Claude 提问条目登记回答截图；其他工具的同名字段保持原样。
    let mut other = question("Read");
    controller.attach_history_images(&mut other);
    assert!(other["data"][0]["remoteImages"].is_null());
    assert_eq!(
        other["data"][0]["questionAnswers"][0]["images"][0]["url"],
        data_url
    );
}

#[test]
fn goal_composer_payload_requires_explicit_mode_and_validated_inputs() {
    let payload = json!({
        "threadId":"existing-thread","prompt":"前文 [$example](C:/skills/example/SKILL.md) 后文",
        "goalMode":true,"model":"test-model","reasoningEffort":"xhigh",
        "skills":[{"name":"example","path":"C:/skills/example/SKILL.md"}]
    });
    assert!(validate_goal_composer_payload("setGoal", &payload).is_ok());
    assert!(
        validate_goal_composer_payload(
            "create",
            &json!({"projectId":null,"prompt":"新目标","goalMode":true})
        )
        .is_ok()
    );
    assert!(
        validate_goal_composer_payload("create", &json!({"prompt":"普通消息","goalMode":false}))
            .is_ok()
    );
    assert_eq!(
        validate_goal_composer_payload("send", &payload)
            .unwrap_err()
            .status_code(),
        400
    );
    for (field, value) in [
        ("goalMode", json!("true")),
        ("goalMode", Value::Null),
        ("goalMode", json!(false)),
        ("threadId", json!("local:other-thread")),
        ("prompt", json!(" ")),
        ("status", json!("active")),
        ("tokenBudget", json!(600_000)),
        ("directoryPath", json!("C:/private")),
        ("model", json!(12)),
        ("reasoningEffort", json!("")),
        (
            "skills",
            json!([{"name":"example","path":"C:/skill.md","content":"unsafe"}]),
        ),
        (
            "images",
            json!([{"name":"sample.png","localPath":"C:/private.png"}]),
        ),
    ] {
        let mut invalid = payload.clone();
        invalid[field] = value;
        assert_eq!(
            validate_goal_composer_payload("setGoal", &invalid)
                .unwrap_err()
                .status_code(),
            400,
            "field: {field}"
        );
    }
    let mut image_bytes = Cursor::new(Vec::new());
    image::RgbaImage::new(1, 1)
        .write_to(&mut image_bytes, ImageFormat::Png)
        .unwrap();
    let bytes = image_bytes.into_inner();
    let image = json!({"name":"sample.png","mime":"image/png","size":bytes.len(),
        "dataUrl":format!("data:image/png;base64,{}",STANDARD.encode(bytes))});
    let mut images_only =
        json!({"threadId":"existing-thread","goalMode":true,"prompt":"","images":[image]});
    assert!(validate_goal_composer_payload("setGoal", &images_only).is_ok());
    images_only["images"][0]["size"] = json!(1);
    assert_eq!(
        validate_goal_composer_payload("setGoal", &images_only)
            .unwrap_err()
            .status_code(),
        400
    );
}

#[tokio::test]
async fn goal_composer_actions_preserve_auth_read_only_and_idempotent_phase_receipts() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let directory = tempfile::Builder::new()
        .prefix("goal-composer-route-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(directory.path(), "isolated-goal-key").unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(json!({
            "ok":true,"threadId":"existing-thread",
            "goalSubmission":{"action":"setGoal","phase":"complete","threadId":"existing-thread",
                "firstTurnAccepted":false,"goalSet":"succeeded"}
        })),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), directory.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.tunnel.running.store(true, Ordering::SeqCst);
    controller
        .engines
        .harness_connected
        .store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "goal-test-device".into(),
            name: "隔离目标测试".into(),
            token_hash: hash("goal-test-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=goal-test-cookie"),
    );
    headers.insert("idempotency-key", HeaderValue::from_static("goal-1"));
    let payload = json!({"threadId":"existing-thread","prompt":"完成目标","goalMode":true});
    let invoke = |state, action_name: &str, headers, payload| {
        action(
            State(state),
            Path(action_name.to_string()),
            headers,
            Json(payload),
        )
    };
    assert_eq!(
        invoke(state.clone(), "setGoal", HeaderMap::new(), payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        401
    );
    let mut read_only = state.clone();
    read_only.settings.read_only = true;
    assert_eq!(
        invoke(read_only, "setGoal", headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        403
    );
    assert_eq!(
        invoke(state.clone(), "send", headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        400
    );
    let mut no_id = headers.clone();
    no_id.remove("idempotency-key");
    assert_eq!(
        invoke(state.clone(), "setGoal", no_id, payload.clone())
            .await
            .unwrap_err()
            .status_code(),
        400
    );
    assert!(native.calls.lock().await.is_empty());
    let capabilities = session(State(state.clone()), headers.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(capabilities["capabilities"]["goalComposer"], true);
    assert!(capabilities["toolRuntime"]["source"].is_string());
    assert!(capabilities["toolRuntime"]["verification"].is_string());
    assert!(capabilities["toolRuntime"]["paths"].is_object());
    assert_eq!(capabilities["toolRuntime"]["available"]["nodeRepl"], true);
    let completed = invoke(state.clone(), "setGoal", headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(completed["state"], "completed");
    assert_eq!(
        invoke(state.clone(), "setGoal", headers.clone(), payload.clone())
            .await
            .unwrap()
            .0,
        completed
    );
    let mut changed = payload.clone();
    changed["prompt"] = json!("另一个目标");
    assert_eq!(
        invoke(state.clone(), "setGoal", headers.clone(), changed)
            .await
            .unwrap_err()
            .status_code(),
        409
    );
    assert_eq!(native.calls.lock().await.len(), 1);
    let unknown = json!({
        "ok":false,"outcomeUnknown":true,"threadId":"new-thread",
        "goalSubmission":{"action":"create","phase":"goalSet","threadId":"new-thread",
            "firstTurnAccepted":true,"goalSet":"unknown"}
    });
    *native.result.lock().await = unknown.clone();
    headers.insert("idempotency-key", HeaderValue::from_static("goal-2"));
    let creating = json!({"projectId":"project1","prompt":"新目标","goalMode":true});
    let first = invoke(state.clone(), "create", headers.clone(), creating.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(first["state"], "unknown");
    assert_eq!(first["result"], unknown);
    assert_eq!(
        invoke(state.clone(), "create", headers.clone(), creating)
            .await
            .unwrap()
            .0,
        first
    );
    let reread = receipt(
        State(state.clone()),
        Path("goal-2".to_owned()),
        headers.clone(),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(reread, first);
    assert_eq!(native.calls.lock().await.len(), 2);
    let control = json!({"threadId":"existing-thread","objective":"完成目标",
        "expectedCreatedAt":123,"expectedObjective":"完成目标","expectedStatus":"active",
        "operation":"pause"});
    for (field, value) in [
        ("operation", json!("complete")),
        ("operation", Value::Null),
        ("objective", json!("偷偷修改目标")),
        ("expectedStatus", json!("budgetLimited")),
        ("expectedCreatedAt", json!(9_007_199_254_740_992_u64)),
        ("expectedObjective", json!("")),
        ("tokenBudget", json!(900_000)),
    ] {
        let mut invalid = control.clone();
        invalid[field] = value;
        assert_eq!(
            invoke(state.clone(), "updateGoal", headers.clone(), invalid)
                .await
                .unwrap_err()
                .status_code(),
            400,
            "invalid goal control: {field}"
        );
    }
    assert_eq!(native.calls.lock().await.len(), 2);
    for (index, (operation, status)) in [
        ("edit", "active"),
        ("pause", "active"),
        ("resume", "paused"),
        ("resume", "blocked"),
        ("delete", "usageLimited"),
    ]
    .into_iter()
    .enumerate()
    {
        let mut payload = control.clone();
        payload["operation"] = json!(operation);
        payload["expectedStatus"] = json!(status);
        *native.result.lock().await = json!({"ok":true,"threadId":"existing-thread",
            "goal":if operation == "delete" { Value::Null } else { json!({"status":status}) }});
        headers.insert(
            "idempotency-key",
            HeaderValue::from_str(&format!("goal-control-{index}")).unwrap(),
        );
        let completed = invoke(
            state.clone(),
            "updateGoal",
            headers.clone(),
            payload.clone(),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(completed["state"], "completed", "{operation}");
        assert_eq!(
            invoke(
                state.clone(),
                "updateGoal",
                headers.clone(),
                payload.clone()
            )
            .await
            .unwrap()
            .0,
            completed
        );
        let calls = native.calls.lock().await;
        assert_eq!(calls.len(), index + 3);
        assert_eq!(calls.last().unwrap(), &("updateGoal".to_string(), payload));
    }
}
