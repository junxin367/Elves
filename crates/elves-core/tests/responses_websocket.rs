use elves_core::proxy_log::{ProxyRequestState, ProxyRequestTransport};
use elves_core::responses_websocket::{
    normalize_responses_websocket_capability, probe_active_relay_responses_websocket_if_needed,
    probe_responses_websocket, relay_prefers_native_responses_websocket,
    relay_supports_native_responses_websocket, relay_websocket_enabled_for_settings,
    responses_websocket_url,
};
use elves_core::responses_websocket_bridge::handle_responses_websocket_connection;
use elves_core::settings::{
    BackendSettings, RelayMode, RelayModelMapping, RelayProfile, RelayProtocol,
    ResponsesWebsocketCapabilityState, SettingsStore,
};
use futures_util::{SinkExt, StreamExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as WebSocketError, Message};
use tokio_tungstenite::{accept_hdr_async, accept_hdr_async_with_config};

fn native_responses_profile() -> RelayProfile {
    RelayProfile {
        relay_mode: RelayMode::PureApi,
        base_url: "https://relay.example.test/v1".to_string(),
        protocol: RelayProtocol::Responses,
        ..RelayProfile::default()
    }
}

#[test]
fn capability_cache_defaults_and_serializes_with_camel_case_fields() {
    let profile: RelayProfile = serde_json::from_str(
        r#"{"id":"relay-a","name":"供应商 A","baseUrl":"https://relay.example.test/v1"}"#,
    )
    .unwrap();

    assert_eq!(
        profile.responses_websocket.state,
        ResponsesWebsocketCapabilityState::Unknown
    );
    assert!(profile.responses_websocket.endpoint.is_empty());
    assert_eq!(profile.responses_websocket.checked_at_ms, None);
    assert!(profile.responses_websocket.message.is_empty());
    assert_eq!(profile.responses_websocket_enabled, None);

    let serialized = serde_json::to_value(profile).unwrap();
    assert_eq!(
        serialized["responsesWebsocket"]["state"],
        serde_json::json!("unknown")
    );
    assert_eq!(
        serialized["responsesWebsocket"]["checkedAtMs"],
        serde_json::Value::Null
    );
    assert!(serialized.get("responsesWebsocketEnabled").is_none());
}

#[test]
fn normalizes_http_and_https_base_urls_to_responses_websocket_endpoints() {
    assert_eq!(
        responses_websocket_url("https://relay.example.test"),
        Some("wss://relay.example.test/v1/responses".to_string())
    );
    assert_eq!(
        responses_websocket_url(" http://localhost:8787/v1/ "),
        Some("ws://localhost:8787/v1/responses".to_string())
    );
    assert_eq!(
        responses_websocket_url("https://relay.example.test/openai#"),
        Some("wss://relay.example.test/openai/responses".to_string())
    );
    assert_eq!(responses_websocket_url("ftp://relay.example.test"), None);
    assert_eq!(responses_websocket_url("not a url"), None);
}

#[test]
fn base_url_change_resets_cached_capability_to_unknown() {
    let mut profile = native_responses_profile();
    normalize_responses_websocket_capability(&mut profile);
    profile.responses_websocket.state = ResponsesWebsocketCapabilityState::Supported;
    profile.responses_websocket.checked_at_ms = Some(1_720_000_000_000);
    profile.responses_websocket.message = "握手成功".to_string();

    assert!(relay_supports_native_responses_websocket(&profile));

    profile.base_url = "https://next.example.test/api".to_string();
    normalize_responses_websocket_capability(&mut profile);

    assert_eq!(
        profile.responses_websocket.state,
        ResponsesWebsocketCapabilityState::Unknown
    );
    assert_eq!(
        profile.responses_websocket.endpoint,
        "wss://next.example.test/api/responses"
    );
    assert_eq!(profile.responses_websocket.checked_at_ms, None);
    assert!(profile.responses_websocket.message.is_empty());
    assert!(!relay_supports_native_responses_websocket(&profile));
}

#[test]
fn native_responses_websocket_supports_mixed_profiles_with_responses_models() {
    let mut profile = native_responses_profile();
    normalize_responses_websocket_capability(&mut profile);
    profile.responses_websocket.state = ResponsesWebsocketCapabilityState::Supported;

    assert!(relay_supports_native_responses_websocket(&profile));

    profile.system_prompt_override = "supplier prompt".to_string();
    assert!(relay_supports_native_responses_websocket(&profile));
    profile.system_prompt_override.clear();

    profile.protocol = RelayProtocol::ChatCompletions;
    profile.model_mappings = vec![
        RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: "gpt-responses".to_string(),
            alias: String::new(),
            protocol: RelayProtocol::Responses,
            context_window: String::new(),
        },
        RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: "claude-sonnet".to_string(),
            alias: String::new(),
            protocol: RelayProtocol::Anthropic,
            context_window: String::new(),
        },
    ];
    assert!(relay_supports_native_responses_websocket(&profile));

    profile.model_mappings = vec![RelayModelMapping {
        system_prompt_override: String::new(),
        request_model: "chat-model".to_string(),
        alias: String::new(),
        protocol: RelayProtocol::ChatCompletions,
        context_window: String::new(),
    }];
    assert!(!relay_supports_native_responses_websocket(&profile));

    profile.system_prompt_override = "使用自定义系统提示词".to_string();
    assert!(!relay_supports_native_responses_websocket(&profile));
    profile.system_prompt_override.clear();
    profile.model_mappings = vec![
        RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: "gpt-responses".to_string(),
            alias: String::new(),
            protocol: RelayProtocol::Responses,
            context_window: String::new(),
        },
        RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: "claude-sonnet".to_string(),
            alias: String::new(),
            protocol: RelayProtocol::Anthropic,
            context_window: String::new(),
        },
    ];

    profile.relay_mode = RelayMode::Aggregate;
    assert!(!relay_supports_native_responses_websocket(&profile));
    profile.relay_mode = RelayMode::Official;
    assert!(!relay_supports_native_responses_websocket(&profile));
    profile.official_mix_api_key = true;
    assert!(relay_supports_native_responses_websocket(&profile));

    profile.model_mappings[0].system_prompt_override = "model prompt".to_string();
    assert!(relay_supports_native_responses_websocket(&profile));
    profile.model_mappings[1].system_prompt_override = "anthropic prompt".to_string();
    assert!(relay_supports_native_responses_websocket(&profile));
    profile.model_mappings[0].system_prompt_override = " \n ".to_string();
    assert!(relay_supports_native_responses_websocket(&profile));

    profile.responses_websocket.endpoint = "wss://other.example.test/v1/responses".to_string();
    assert!(!relay_supports_native_responses_websocket(&profile));
}

#[test]
fn explicit_websocket_preference_disables_usage_without_clearing_capability() {
    let mut profile = native_responses_profile();
    normalize_responses_websocket_capability(&mut profile);
    profile.responses_websocket.state = ResponsesWebsocketCapabilityState::Supported;

    assert!(relay_supports_native_responses_websocket(&profile));
    assert!(relay_prefers_native_responses_websocket(&profile));

    profile.responses_websocket_enabled = Some(false);

    assert!(relay_supports_native_responses_websocket(&profile));
    assert!(!relay_prefers_native_responses_websocket(&profile));
    assert!(!relay_websocket_enabled_for_settings(
        &BackendSettings::default(),
        &profile
    ));
}

#[tokio::test]
async fn probe_uses_real_websocket_handshake_with_bearer_and_configured_user_agent() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let captured_headers = Arc::new(Mutex::new(None));
    let server_headers = Arc::clone(&captured_headers);
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let socket = accept_hdr_async(stream, move |request: &Request, response: Response| {
            let authorization = request
                .headers()
                .get("authorization")
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_string();
            let user_agent = request
                .headers()
                .get("user-agent")
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_string();
            *server_headers.lock().unwrap() = Some((authorization, user_agent));
            Ok(response)
        })
        .await
        .unwrap();
        drop(socket);
    });

    let profile = RelayProfile {
        relay_mode: RelayMode::PureApi,
        protocol: RelayProtocol::Responses,
        base_url: format!("http://{address}"),
        api_key: "sk-probe-secret".to_string(),
        user_agent: "Codex-Probe-Test/1.0".to_string(),
        ..RelayProfile::default()
    };
    let result = probe_responses_websocket(&profile).await;
    server.await.unwrap();

    assert_eq!(result.state, ResponsesWebsocketCapabilityState::Supported);
    assert!(result.checked_at_ms.is_some());
    assert!(!result.message.contains("sk-probe-secret"));
    assert_eq!(
        captured_headers.lock().unwrap().clone(),
        Some((
            "Bearer sk-probe-secret".to_string(),
            "Codex-Probe-Test/1.0".to_string()
        ))
    );
}

#[tokio::test]
async fn probe_caches_only_explicit_unsupported_http_statuses() {
    for status in [200, 204, 404, 405, 410, 422, 426, 501] {
        let (base_url, server) = spawn_http_status_server(status, "sensitive response body").await;
        let profile = RelayProfile {
            relay_mode: RelayMode::PureApi,
            protocol: RelayProtocol::Responses,
            base_url,
            api_key: "sk-unsupported-secret".to_string(),
            ..RelayProfile::default()
        };

        let result = probe_responses_websocket(&profile).await;
        server.await.unwrap();

        assert_eq!(
            result.state,
            ResponsesWebsocketCapabilityState::Unsupported,
            "HTTP {status} should be explicit unsupported"
        );
        assert!(result.checked_at_ms.is_some());
        assert!(!result.message.contains("sensitive response body"));
        assert!(!result.message.contains("sk-unsupported-secret"));
    }
}

#[tokio::test]
async fn authentication_and_temporary_http_failures_remain_unknown() {
    for status in [400, 401, 403, 408, 429, 500, 503] {
        let (base_url, server) = spawn_http_status_server(status, "temporary secret body").await;
        let profile = RelayProfile {
            relay_mode: RelayMode::PureApi,
            protocol: RelayProtocol::Responses,
            base_url,
            api_key: "sk-temporary-secret".to_string(),
            ..RelayProfile::default()
        };

        let result = probe_responses_websocket(&profile).await;
        server.await.unwrap();

        assert_eq!(
            result.state,
            ResponsesWebsocketCapabilityState::Unknown,
            "HTTP {status} should remain unknown"
        );
        assert_eq!(result.checked_at_ms, None);
        assert!(!result.message.contains("temporary secret body"));
        assert!(!result.message.contains("sk-temporary-secret"));
    }
}

#[tokio::test]
async fn local_websocket_handshake_429_is_passed_through_without_a_local_cooldown() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream_connections = Arc::new(AtomicUsize::new(0));
    let upstream_count = Arc::clone(&upstream_connections);
    let upstream = tokio::spawn(async move {
        // 连续两次建连都要打到上游：上游给出再长的等待时间，代理也不能替它拦截。
        for _ in 0..2 {
            let (mut stream, _) = upstream_listener.accept().await.unwrap();
            upstream_count.fetch_add(1, Ordering::SeqCst);
            let mut request = vec![0_u8; 4096];
            let _ = stream.read(&mut request).await.unwrap();
            let body =
                br#"{"error":{"type":"usage_limit_reached","message":"usage limit reached"}}"#;
            let mut response = format!(
                "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 86400\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .into_bytes();
            response.extend_from_slice(body);
            stream.write_all(&response).await.unwrap();
            stream.shutdown().await.unwrap();
        }
    });

    save_supported_websocket_settings(upstream_address, "gpt-websocket-429");
    let mut settings = SettingsStore::default().load().unwrap();
    settings.relay_profiles[0].id = "relay-websocket-429".to_string();
    settings.active_relay_id = "relay-websocket-429".to_string();
    SettingsStore::default().save(&settings).unwrap();

    for _ in 0..2 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, remote_addr) = listener.accept().await.unwrap();
            let request_bytes = read_upgrade_request(&mut stream).await;
            handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
                .await
                .unwrap();
        });
        let result = connect_async(format!("ws://{address}/v1/responses")).await;
        let Err(WebSocketError::Http(response)) = result else {
            panic!("the upstream 429 must be returned to the client as HTTP 429");
        };
        assert_eq!(response.status().as_u16(), 429);
        assert_eq!(
            response
                .headers()
                .get("retry-after")
                .and_then(|value| value.to_str().ok()),
            Some("86400")
        );
        let body: serde_json::Value =
            serde_json::from_slice(response.body().as_deref().unwrap_or_default()).unwrap();
        assert_eq!(body["error"]["type"], "usage_limit_reached");
        server.await.unwrap();
    }

    assert_eq!(upstream_connections.load(Ordering::SeqCst), 2);
    upstream.await.unwrap();
    // 握手阶段的限流也要出现在请求记录里，界面上才看得到原因。
    elves_core::proxy_log::flush_pending_records().unwrap();
    let records = elves_core::proxy_log::read_summaries(10).unwrap();
    assert_eq!(records.len(), 2);
    assert!(records.iter().all(|record| record.status_code == Some(429)
        && record.relay_id.as_deref() == Some("relay-websocket-429")));
}

#[tokio::test]
async fn http_429_is_passed_through_and_the_next_request_still_reaches_upstream() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        // 第一次限流并要求等一天，第二次额度已恢复：代理不能替上游继续拦截。
        for (status, body) in [
            (
                "429 Too Many Requests",
                r#"{"error":{"type":"usage_limit_reached","message":"usage limit reached"}}"#,
            ),
            (
                "200 OK",
                r#"{"id":"resp_ok","status":"completed","output":[]}"#,
            ),
        ] {
            let (mut stream, _) = upstream_listener.accept().await.unwrap();
            let _ = read_upgrade_request(&mut stream).await;
            let retry_after = if status.starts_with("429") {
                "Retry-After: 86400\r\n"
            } else {
                ""
            };
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{retry_after}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
        }
    });

    save_supported_websocket_settings(upstream_address, "gpt-http-429");
    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = local_listener.local_addr().unwrap().port();
    drop(local_listener);
    let _proxy =
        elves_core::protocol_server::start_on_port(&SettingsStore::default().load().unwrap(), port)
            .await
            .unwrap();
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let send = || async {
        tokio::time::timeout(
            Duration::from_secs(10),
            http.post(format!("http://127.0.0.1:{port}/v1/responses"))
                .json(&serde_json::json!({"model": "gpt-http-429", "input": "hi"}))
                .send(),
        )
        .await
        .expect("the proxy must answer")
        .unwrap()
    };

    let limited = send().await;
    assert_eq!(limited.status().as_u16(), 429);
    assert_eq!(
        limited
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok()),
        Some("86400")
    );
    let limited: serde_json::Value = limited.json().await.unwrap();
    assert_eq!(limited["error"]["type"], "usage_limit_reached");

    assert_eq!(send().await.status().as_u16(), 200);
    upstream.await.unwrap();
}

#[tokio::test]
async fn local_websocket_terminal_429_does_not_block_the_next_request() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let first = socket.next().await.unwrap().unwrap();
        assert!(matches!(first, Message::Text(_)));
        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.failed",
                    "response": {
                        "id": "resp-terminal-rate-limit",
                        "status": "failed",
                        "error": {
                            "type": "rate_limit_error",
                            "code": "rate_limit_exceeded",
                            "status_code": 429,
                            "message": "rate limit reached"
                        }
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let second = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .expect("the next request must reach the upstream")
            .unwrap()
            .unwrap();
        assert!(second.to_text().unwrap().contains("second"));
        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp-after-rate-limit", "status": "completed", "output": []}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(5), socket.next()).await;
    });

    save_supported_websocket_settings(upstream_address, "gpt-websocket-terminal-429");
    let mut settings = SettingsStore::default().load().unwrap();
    settings.relay_profiles[0].id = "relay-websocket-terminal-429".to_string();
    settings.active_relay_id = "relay-websocket-terminal-429".to_string();
    SettingsStore::default().save(&settings).unwrap();

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
            .await
            .unwrap();
    });

    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    let request = serde_json::json!({
        "type": "response.create",
        "model": "gpt-websocket-terminal-429",
        "input": [{"role": "user", "content": "first"}],
        "stream": true
    });
    client
        .send(Message::Text(request.to_string().into()))
        .await
        .unwrap();
    let first = client.next().await.unwrap().unwrap();
    let Message::Text(first) = first else {
        panic!("expected upstream response.failed");
    };
    let first: serde_json::Value = serde_json::from_str(first.as_str()).unwrap();
    assert_eq!(first["type"], "response.failed");
    assert_eq!(first["response"]["error"]["status_code"], 429);

    let mut second_request = request;
    second_request["input"][0]["content"] = serde_json::json!("second");
    client
        .send(Message::Text(second_request.to_string().into()))
        .await
        .unwrap();
    let second = client.next().await.unwrap().unwrap();
    let Message::Text(second) = second else {
        panic!("expected the upstream completion for the second request");
    };
    let second: serde_json::Value = serde_json::from_str(second.as_str()).unwrap();
    assert_eq!(second["type"], "response.completed");
    assert_eq!(second["response"]["id"], "resp-after-rate-limit");

    client.close(None).await.unwrap();
    local_server.await.unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn matching_explicit_cache_skips_network_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let connections = Arc::new(AtomicUsize::new(0));
    let server_connections = Arc::clone(&connections);
    let server = tokio::spawn(async move {
        if tokio::time::timeout(Duration::from_millis(200), listener.accept())
            .await
            .is_ok()
        {
            server_connections.fetch_add(1, Ordering::SeqCst);
        }
    });

    let mut profile = RelayProfile {
        id: "cached-relay".to_string(),
        relay_mode: RelayMode::PureApi,
        protocol: RelayProtocol::Responses,
        base_url: format!("http://{address}"),
        ..RelayProfile::default()
    };
    normalize_responses_websocket_capability(&mut profile);
    profile.responses_websocket.state = ResponsesWebsocketCapabilityState::Supported;
    profile.responses_websocket.checked_at_ms = Some(1_720_000_000_000);
    profile.responses_websocket.message = "已有缓存".to_string();
    let mut settings = BackendSettings {
        active_relay_id: profile.id.clone(),
        relay_profiles: vec![profile],
        ..BackendSettings::default()
    };

    probe_active_relay_responses_websocket_if_needed(&mut settings).await;
    server.await.unwrap();

    assert_eq!(connections.load(Ordering::SeqCst), 0);
    assert_eq!(
        settings.relay_profiles[0].responses_websocket.state,
        ResponsesWebsocketCapabilityState::Supported
    );
    assert_eq!(
        settings.relay_profiles[0].responses_websocket.message,
        "已有缓存"
    );
}

#[tokio::test]
async fn local_proxy_bridges_responses_websocket_messages_and_authentication() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |request: &Request, response: Response| {
            assert_eq!(
                request
                    .headers()
                    .get("authorization")
                    .and_then(|value| value.to_str().ok()),
                Some("Bearer sk-bridge-secret")
            );
            assert_eq!(
                request
                    .headers()
                    .get("x-codex-beta-features")
                    .and_then(|value| value.to_str().ok()),
                Some("remote_compaction_v2")
            );
            assert_eq!(
                request
                    .headers()
                    .get("x-codex-turn-state")
                    .and_then(|value| value.to_str().ok()),
                Some("turn-state-from-client")
            );
            assert_eq!(
                request
                    .headers()
                    .get("openai-beta")
                    .and_then(|value| value.to_str().ok()),
                Some("responses_websockets=2026-02-06")
            );
            assert!(request.headers().get("x-forwarded-for").is_none());
            Ok(response)
        })
        .await
        .unwrap();
        let message = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = message else {
            panic!("expected response.create text message");
        };
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(payload["type"], "response.create");
        assert_eq!(payload["model"], "gpt-bridge");
        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_bridge"}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = socket.close(None).await;
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let mut profile = RelayProfile {
        id: "relay-bridge".to_string(),
        name: "Bridge".to_string(),
        relay_mode: RelayMode::PureApi,
        protocol: RelayProtocol::Responses,
        local_proxy_enabled: Some(true),
        base_url: format!("http://{upstream_address}"),
        upstream_base_url: format!("http://{upstream_address}"),
        api_key: "sk-bridge-secret".to_string(),
        auth_contents: r#"{"OPENAI_API_KEY":"sk-bridge-secret"}"#.to_string(),
        model_mappings: vec![RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: "gpt-bridge".to_string(),
            alias: String::new(),
            protocol: RelayProtocol::Responses,
            context_window: String::new(),
        }],
        config_contents: format!(
            "model_provider = \"custom\"\n\n[model_providers.custom]\nname = \"custom\"\nwire_api = \"responses\"\nrequires_openai_auth = true\nbase_url = \"http://127.0.0.1:45221/v1\"\n"
        ),
        ..RelayProfile::default()
    };
    normalize_responses_websocket_capability(&mut profile);
    profile.responses_websocket.state = ResponsesWebsocketCapabilityState::Supported;
    SettingsStore::default()
        .save(&BackendSettings {
            relay_profiles: vec![profile],
            active_relay_id: "relay-bridge".to_string(),
            ..BackendSettings::default()
        })
        .unwrap();

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
            .await
            .unwrap();
    });

    let mut client_request = format!("ws://{local_address}/v1/responses")
        .into_client_request()
        .unwrap();
    client_request.headers_mut().insert(
        "x-codex-beta-features",
        HeaderValue::from_static("remote_compaction_v2"),
    );
    client_request.headers_mut().insert(
        "x-codex-turn-state",
        HeaderValue::from_static("turn-state-from-client"),
    );
    client_request.headers_mut().insert(
        "openai-beta",
        HeaderValue::from_static("responses_websockets=2026-02-06"),
    );
    client_request.headers_mut().insert(
        "authorization",
        HeaderValue::from_static("Bearer local-client-token"),
    );
    client_request
        .headers_mut()
        .insert("x-forwarded-for", HeaderValue::from_static("203.0.113.42"));
    let (mut client, handshake) = connect_async(client_request).await.unwrap();
    assert_eq!(
        handshake
            .headers()
            .get("x-reasoning-included")
            .and_then(|value| value.to_str().ok()),
        Some("true")
    );
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-bridge",
                "input": [{"role": "user", "content": "hi"}],
                "stream": true
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let response = client.next().await.unwrap().unwrap();
    let Message::Text(text) = response else {
        panic!("expected response.completed text message");
    };
    let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
    assert_eq!(payload["type"], "response.completed");
    let _ = client.close(None).await;

    local_server.await.unwrap();
    upstream.await.unwrap();

    let summaries = elves_core::proxy_log::read_summaries(10).unwrap();
    let summary = summaries
        .iter()
        .find(|entry| entry.model.as_deref() == Some("gpt-bridge"))
        .expect("websocket request should be recorded");
    assert_eq!(summary.state, ProxyRequestState::Completed);
    assert_eq!(summary.transport, ProxyRequestTransport::Ws);
    assert_eq!(summary.response_protocol.as_deref(), Some("responses"));
    assert_eq!(summary.status_code, Some(200));
    assert!(summary.first_token_ms.is_some());
    assert!(summary.duration_ms.is_some());

    let detail = elves_core::proxy_log::find_record(&summary.id)
        .unwrap()
        .expect("websocket request detail should exist");
    assert!(detail.request_body.contains("\"type\":\"response.create\""));
    assert!(
        detail
            .response_body
            .contains("\"type\":\"response.completed\"")
    );
}

#[tokio::test]
async fn local_proxy_rewrites_websocket_alias_slug_and_prompt_identity_to_request_model() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let message = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = message else {
            panic!("expected response.create text message");
        };
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(payload["model"], "gpt-5.6-sol");
        assert_eq!(
            payload["instructions"],
            "You are Codex, an agent based on the gpt-5.6-sol model."
        );
        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_alias"}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = socket.close(None).await;
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let mut profile = RelayProfile {
        id: "relay-websocket-alias".to_string(),
        name: "WebSocket Alias".to_string(),
        relay_mode: RelayMode::PureApi,
        protocol: RelayProtocol::Responses,
        local_proxy_enabled: Some(true),
        base_url: format!("http://{upstream_address}"),
        upstream_base_url: format!("http://{upstream_address}"),
        api_key: "sk-websocket-alias".to_string(),
        auth_contents: r#"{"OPENAI_API_KEY":"sk-websocket-alias"}"#.to_string(),
        model_mappings: vec![RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: "gpt-5.6-sol".to_string(),
            alias: "gpt-5.6-sol [500K]".to_string(),
            protocol: RelayProtocol::Responses,
            context_window: "500000".to_string(),
        }],
        config_contents: "model_provider = \"custom\"\n".to_string(),
        ..RelayProfile::default()
    };
    normalize_responses_websocket_capability(&mut profile);
    profile.responses_websocket.state = ResponsesWebsocketCapabilityState::Supported;
    SettingsStore::default()
        .save(&BackendSettings {
            relay_profiles: vec![profile],
            active_relay_id: "relay-websocket-alias".to_string(),
            ..BackendSettings::default()
        })
        .unwrap();

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
            .await
            .unwrap();
    });

    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-5.6-sol [500K]",
                "instructions": "You are Codex, an agent based on the gpt-5.6-sol [500K] model.",
                "input": [{"role": "user", "content": "hi"}],
                "stream": true
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let response = client.next().await.unwrap().unwrap();
    let Message::Text(text) = response else {
        panic!("expected response.completed text message");
    };
    let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
    assert_eq!(payload["type"], "response.completed");
    let _ = client.close(None).await;

    local_server.await.unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn local_proxy_applies_system_prompt_overrides_to_each_websocket_request() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let cases = [
        (
            "custom",
            "supplier prompt",
            "custom prompt: GPT-5.6 Sol",
            "custom prompt: GPT-5.6 Sol",
        ),
        (
            "inherit",
            "supplier prompt",
            "custom prompt: GPT-5.6 Sol",
            "supplier prompt",
        ),
        (
            "custom",
            "updated supplier",
            "updated model prompt",
            "updated model prompt",
        ),
        ("custom", "updated supplier", " \n ", "updated supplier"),
        ("inherit", " \n ", "", "native default prompt"),
        ("custom", "restored supplier", "", "restored supplier"),
    ];
    let input = serde_json::json!([
        {
            "type": "message",
            "id": "msg_540c0b9f-4f6a-5acd-bccf-66d5a88cc494",
            "role": "developer",
            "content": [{"type": "input_text", "text": "original instructions"}]
        },
        {"role": "developer", "content": "old developer"},
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "previous answer"},
        {"type": "function_call_output", "call_id": "call_previous", "output": "tool result"}
    ]);
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream_input = input.clone();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let mut index = 0;
        for (_, _, _, expected_prompt) in &cases {
            for prompt_mode in ["incremental", "input", "instructions"] {
                let message = socket.next().await.unwrap().unwrap();
                let Message::Text(text) = message else {
                    panic!("expected response.create text message");
                };
                let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
                assert_eq!(payload["type"], "response.create");
                assert_eq!(payload["model"], "gpt-prompt");
                let expected_input = serde_json::json!(&upstream_input.as_array().unwrap()[1..]);
                assert_eq!(payload["instructions"], *expected_prompt, "{prompt_mode}");
                assert_eq!(payload["store"], false);
                assert_eq!(payload["reasoning"]["effort"], "high");
                assert_eq!(payload["input"], expected_input);
                if index == 0 {
                    assert_eq!(payload["generate"], false);
                }
                if index > 0 {
                    assert_eq!(
                        payload["previous_response_id"],
                        format!("resp_prompt_{}", index - 1)
                    );
                }
                socket
                .send(Message::Text(
                    serde_json::json!({
                        "type": "response.completed",
                        "response": {"id": format!("resp_prompt_{index}"), "status": "completed"}
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
                index += 1;
            }
        }
        let message = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = message else {
            panic!("expected incremental response.create text message");
        };
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(payload["instructions"], "native default prompt");
        assert_eq!(
            payload["previous_response_id"],
            format!("resp_prompt_{}", index - 1)
        );
        assert_eq!(
            payload["input"],
            serde_json::json!([
                {"role": "developer", "content": "<app-context>keep</app-context>"},
                {"role": "user", "content": "next message"}
            ])
        );
        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_incremental", "status": "completed"}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = socket.close(None).await;
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path()
            .join("codex-elves-codex-bundled-model-catalog-cache.json"),
        serde_json::json!({
            "schemaVersion": 1,
            "checkedAtMs": 1,
            "refreshedAtMs": 1,
            "lastError": null,
            "catalog": {"models": [{
                "slug": "gpt-prompt",
                "base_instructions": "native default prompt"
            }]}
        })
        .to_string(),
    )
    .unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    save_supported_websocket_settings(upstream_address, "gpt-prompt");
    let mut settings = SettingsStore::default().load().unwrap();
    settings.codex_home_path = temp.path().to_string_lossy().to_string();
    let mut mapping = settings.relay_profiles[0].model_mappings[0].clone();
    mapping.alias = "custom".to_string();
    mapping.context_window = "500000".to_string();
    mapping.system_prompt_override = cases[0].2.to_string();
    let mut inherited = mapping.clone();
    inherited.alias = "inherit".to_string();
    inherited.context_window = "1000000".to_string();
    inherited.system_prompt_override = " \n ".to_string();
    settings.relay_profiles[0].model_mappings = vec![mapping, inherited];
    settings.relay_profiles[0].system_prompt_override = cases[0].1.to_string();
    SettingsStore::default().save(&settings).unwrap();

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
            .await
            .unwrap();
    });
    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    let mut index = 0;
    for (model, supplier_prompt, model_prompt, _) in &cases {
        settings.relay_profiles[0].system_prompt_override = supplier_prompt.to_string();
        settings.relay_profiles[0].model_mappings[0].system_prompt_override =
            model_prompt.to_string();
        SettingsStore::default().save(&settings).unwrap();
        for prompt_mode in ["incremental", "input", "instructions"] {
            let mut request = serde_json::json!({
                "type": "response.create",
                "model": model,
                "prompt_cache_key": "01a14406-e520-7391-89a4-a7e998f862c4",
                "input": if prompt_mode == "input" {
                    input.clone()
                } else {
                    serde_json::json!(&input.as_array().unwrap()[1..])
                },
                "store": false,
                "reasoning": {"effort": "high"}
            });
            if prompt_mode == "instructions" {
                request["instructions"] = serde_json::json!("original instructions");
            }
            if index == 0 {
                request["generate"] = serde_json::json!(false);
            }
            if index > 0 {
                request["previous_response_id"] =
                    serde_json::json!(format!("resp_prompt_{}", index - 1));
            }
            client
                .send(Message::Text(request.to_string().into()))
                .await
                .unwrap();
            let response = tokio::time::timeout(Duration::from_secs(5), client.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let Message::Text(text) = response else {
                panic!("expected response.completed text message");
            };
            let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
            assert_eq!(payload["response"]["id"], format!("resp_prompt_{index}"));
            index += 1;
        }
    }
    settings.relay_profiles[0].system_prompt_override.clear();
    SettingsStore::default().save(&settings).unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "custom",
                "prompt_cache_key": "01a14406-e520-7391-89a4-a7e998f862c4",
                "previous_response_id": format!("resp_prompt_{}", index - 1),
                "input": [
                    {"role": "developer", "content": "<app-context>keep</app-context>"},
                    {"role": "user", "content": "next message"}
                ]
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let response = tokio::time::timeout(Duration::from_secs(5), client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Text(text) = response else {
        panic!("expected incremental response.completed");
    };
    let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
    assert_eq!(payload["response"]["id"], "resp_incremental");
    let _ = client.close(None).await;
    tokio::time::timeout(Duration::from_secs(5), local_server)
        .await
        .unwrap()
        .unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn local_proxy_accepts_legacy_hidden_alias_slug_without_forwarding_it() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let message = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = message else {
            panic!("expected response.create text message");
        };
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(payload["model"], "gpt-5.6-sol");
        assert_eq!(
            payload["instructions"],
            "You are Codex, an agent based on the gpt-5.6-sol model."
        );
        assert_eq!(
            payload["input"][0]["content"][0]["text"],
            "Use the gpt-5.6-sol--codex-elves-alias-2 model."
        );
        assert!(
            !payload["instructions"]
                .as_str()
                .unwrap()
                .contains("--codex-elves-alias-2")
        );
        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_legacy_hidden_alias"}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = socket.close(None).await;
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let mut profile = RelayProfile {
        id: "relay-websocket-legacy-hidden-alias".to_string(),
        name: "WebSocket Legacy Hidden Alias".to_string(),
        relay_mode: RelayMode::PureApi,
        protocol: RelayProtocol::Responses,
        local_proxy_enabled: Some(true),
        base_url: format!("http://{upstream_address}"),
        upstream_base_url: format!("http://{upstream_address}"),
        api_key: "sk-websocket-legacy-hidden-alias".to_string(),
        auth_contents: r#"{"OPENAI_API_KEY":"sk-websocket-legacy-hidden-alias"}"#.to_string(),
        model_mappings: vec![
            RelayModelMapping {
                system_prompt_override: String::new(),
                request_model: "gpt-5.6-sol".to_string(),
                alias: String::new(),
                protocol: RelayProtocol::Responses,
                context_window: "372000".to_string(),
            },
            RelayModelMapping {
                system_prompt_override: String::new(),
                request_model: "gpt-5.6-sol".to_string(),
                alias: "gpt-5.6-sol [500K]".to_string(),
                protocol: RelayProtocol::Responses,
                context_window: "500000".to_string(),
            },
        ],
        config_contents: "model_provider = \"custom\"\n".to_string(),
        ..RelayProfile::default()
    };
    normalize_responses_websocket_capability(&mut profile);
    profile.responses_websocket.state = ResponsesWebsocketCapabilityState::Supported;
    SettingsStore::default()
        .save(&BackendSettings {
            relay_profiles: vec![profile],
            active_relay_id: "relay-websocket-legacy-hidden-alias".to_string(),
            ..BackendSettings::default()
        })
        .unwrap();

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
            .await
            .unwrap();
    });

    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-5.6-sol--codex-elves-alias-2",
                "instructions": "You are Codex, an agent based on the gpt-5.6-sol--codex-elves-alias-2 model.",
                "input": [
                    {
                        "type": "message",
                        "role": "developer",
                        "content": [{
                            "type": "input_text",
                            "text": "Use the gpt-5.6-sol--codex-elves-alias-2 model."
                        }]
                    },
                    {
                        "type": "message",
                        "role": "user",
                        "content": [{
                            "type": "input_text",
                            "text": "hi"
                        }]
                    }
                ],
                "stream": true
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let response = client.next().await.unwrap().unwrap();
    let Message::Text(text) = response else {
        panic!("expected response.completed text message");
    };
    let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
    assert_eq!(payload["type"], "response.completed");
    let _ = client.close(None).await;

    local_server.await.unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn local_proxy_does_not_turn_upstream_pong_into_application_event() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let request = socket.next().await.unwrap().unwrap();
        assert!(matches!(request, Message::Text(_)));
        socket
            .send(Message::Pong(b"alive".to_vec().into()))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_keepalive"}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = socket.close(None).await;
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    save_supported_websocket_settings(upstream_address, "gpt-keepalive");

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
            .await
            .unwrap();
    });

    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-keepalive",
                "input": [{"role": "user", "content": "hi"}],
                "stream": true
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let mut saw_synthetic_event = false;
    loop {
        let message = tokio::time::timeout(Duration::from_secs(1), client.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let Message::Text(text) = message else {
            continue;
        };
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        match payload["type"].as_str() {
            Some("codex_elves.keepalive") => saw_synthetic_event = true,
            Some("response.completed") => break,
            _ => {}
        }
    }
    assert!(!saw_synthetic_event);

    let _ = client.close(None).await;
    local_server.await.unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn local_proxy_closes_downstream_promptly_when_upstream_ends_without_close_frame() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        for _ in 0..3 {
            let (stream, _) = upstream_listener.accept().await.unwrap();
            let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
                Ok(response)
            })
            .await
            .unwrap();
            let request = socket.next().await.unwrap().unwrap();
            assert!(matches!(request, Message::Text(_)));
            drop(socket);
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    save_supported_websocket_settings(upstream_address, "gpt-upstream-eof");

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });

    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-upstream-eof",
                "input": [{"role": "user", "content": "hi"}],
                "stream": true
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let downstream = tokio::time::timeout(Duration::from_secs(3), client.next())
        .await
        .expect("upstream EOF should end the downstream websocket promptly");
    match downstream {
        Some(Ok(Message::Close(frame))) => {
            panic!("proxy must not expose an internal transport failure close frame: {frame:?}");
        }
        Some(Ok(message)) => {
            panic!("unexpected downstream message after upstream EOF: {message:?}")
        }
        Some(Err(error)) => {
            assert!(
                !error
                    .to_string()
                    .contains("upstream websocket reconnect required"),
                "proxy must not expose its internal reconnect reason: {error}"
            );
        }
        None => {}
    }

    upstream.await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(3), local_server)
            .await
            .is_ok(),
        "local websocket bridge should not wait for the application idle timeout"
    );
}

#[tokio::test]
async fn local_proxy_preserves_a_websocket_frame_read_with_the_upgrade_request() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let message = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = message else {
            panic!("expected response.create text message");
        };
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        let _ = socket.close(None).await;
        payload
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    save_supported_websocket_settings(upstream_address, "gpt-trailing-frame");

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });

    let payload = serde_json::json!({
        "type": "response.create",
        "model": "gpt-trailing-frame",
        "input": [{"role": "user", "content": "hi"}]
    })
    .to_string();
    let mut request = format!(
        "GET /v1/responses HTTP/1.1\r\nHost: {local_address}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    )
    .into_bytes();
    request.extend_from_slice(&masked_text_frame(payload.as_bytes()));

    let mut client = tokio::net::TcpStream::connect(local_address).await.unwrap();
    client.write_all(&request).await.unwrap();
    let response = read_upgrade_request(&mut client).await;
    assert!(
        response.starts_with(b"HTTP/1.1 101"),
        "expected websocket upgrade, got {}",
        String::from_utf8_lossy(&response)
    );
    client.write_all(&masked_close_frame()).await.unwrap();

    let upstream_payload = upstream.await.unwrap();
    assert_eq!(upstream_payload["type"], "response.create");
    assert_eq!(upstream_payload["model"], "gpt-trailing-frame");
    local_server.await.unwrap().unwrap();
    drop(client);
}

#[tokio::test]
async fn local_proxy_prunes_compacted_image_history_before_websocket_size_check() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let message = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = message else {
            panic!("expected response.create text message");
        };
        assert!(text.len() < 16 * 1024 * 1024);
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        let input = payload["input"].as_array().unwrap();
        assert_eq!(input.len(), 3);
        assert_eq!(payload["instructions"], "compacted custom prompt");
        assert_eq!(input[0]["role"], "developer");
        assert_eq!(
            input[0]["content"],
            "<permissions instructions>keep</permissions instructions>"
        );
        assert_eq!(input[1]["type"], "compaction");
        assert_eq!(input[2]["content"][0]["text"], "继续");
        assert!(!text.contains("data:image/png;base64"));

        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_compacted_image_history"}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = socket.close(None).await;
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    save_supported_websocket_settings(upstream_address, "gpt-compacted-images");
    let mut settings = SettingsStore::default().load().unwrap();
    settings.relay_profiles[0].system_prompt_override = "compacted custom prompt".to_string();
    SettingsStore::default().save(&settings).unwrap();

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
            .await
            .unwrap();
    });

    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-compacted-images",
                "store": false,
                "stream": true,
                "input": [
                    {
                        "type": "message",
                        "id": "msg_540c0b9f-4f6a-5acd-bccf-66d5a88cc494",
                        "role": "developer",
                        "content": [{"type": "input_text", "text": "You are Codex, a coding agent."}]
                    },
                    {"role": "developer", "content": "<permissions instructions>keep</permissions instructions>"},
                    {
                        "type": "message",
                        "role": "user",
                        "content": [{
                            "type": "input_image",
                            "image_url": format!(
                                "data:image/png;base64,{}",
                                "A".repeat(17 * 1024 * 1024)
                            )
                        }]
                    },
                    {
                        "type": "compaction",
                        "id": "cmp_latest",
                        "encrypted_content": "opaque"
                    },
                    {
                        "type": "message",
                        "role": "user",
                        "content": [{
                            "type": "input_text",
                            "text": "继续"
                        }]
                    }
                ]
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let response = client.next().await.unwrap().unwrap();
    let Message::Text(text) = response else {
        panic!("expected response.completed text message");
    };
    let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
    assert_eq!(payload["type"], "response.completed");

    let _ = client.close(None).await;
    local_server.await.unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn local_proxy_restores_resumed_compaction_checkpoint_before_websocket_size_check() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let message = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = message else {
            panic!("expected response.create text message");
        };
        assert!(text.len() < 16 * 1024 * 1024);
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        let input = payload["input"].as_array().unwrap();
        assert_eq!(input.len(), 2);
        assert_eq!(input[0]["type"], "compaction");
        assert_eq!(input[0]["id"], "cmp_window_75");
        assert_eq!(input[1]["content"][0]["text"], "继续");
        assert!(!text.contains("data:image/png;base64"));

        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_resumed_compaction_checkpoint"}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = socket.close(None).await;
    });

    let temp = tempfile::tempdir().unwrap();
    let codex_home = temp.path().join("codex-home");
    let thread_id = uuid::Uuid::new_v4().to_string();
    let rollout_path = codex_home
        .join("sessions")
        .join("2026")
        .join("08")
        .join("12")
        .join(format!("rollout-2026-08-12T00-00-00-{thread_id}.jsonl"));
    std::fs::create_dir_all(rollout_path.parent().unwrap()).unwrap();
    let historical_message = serde_json::json!({
        "type": "message",
        "id": "msg_historical_image",
        "role": "user",
        "content": [{
            "type": "input_image",
            "image_url": format!(
                "data:image/png;base64,{}",
                "A".repeat(17 * 1024 * 1024)
            )
        }]
    });
    let checkpoint = serde_json::json!({
        "timestamp": "2026-08-12T00:00:00Z",
        "type": "compacted",
        "payload": {
            "message": "",
            "replacement_history": [
                historical_message.clone(),
                {
                    "type": "compaction",
                    "id": "cmp_window_75",
                    "encrypted_content": "opaque"
                }
            ],
            "window_number": 75,
            "window_id": "window-75"
        }
    });
    std::fs::write(&rollout_path, format!("{checkpoint}\n")).unwrap();
    let state_db = rusqlite::Connection::open(codex_home.join("state_5.sqlite")).unwrap();
    state_db
        .execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                rollout_path TEXT NOT NULL
            );",
        )
        .unwrap();
    state_db
        .execute(
            "INSERT INTO threads (id, rollout_path) VALUES (?1, ?2)",
            (&thread_id, rollout_path.to_string_lossy().as_ref()),
        )
        .unwrap();
    drop(state_db);

    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    save_supported_websocket_settings(upstream_address, "gpt-resumed-compacted-images");
    let mut settings = SettingsStore::default().load().unwrap();
    settings.codex_home_path = codex_home.to_string_lossy().to_string();
    SettingsStore::default().save(&settings).unwrap();

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
            .await
            .unwrap();
    });

    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-resumed-compacted-images",
                "store": false,
                "stream": true,
                "input": [
                    historical_message,
                    {
                        "type": "message",
                        "id": "msg_current",
                        "role": "user",
                        "content": [{
                            "type": "input_text",
                            "text": "继续"
                        }]
                    }
                ],
                "client_metadata": {
                    "thread_id": thread_id,
                    "session_id": thread_id,
                    "x-codex-window-id": format!("{thread_id}:75")
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let response = client.next().await.unwrap().unwrap();
    let Message::Text(text) = response else {
        panic!("expected response.completed text message");
    };
    let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
    assert_eq!(payload["type"], "response.completed");

    let _ = client.close(None).await;
    local_server.await.unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn local_proxy_falls_back_same_turn_when_websocket_request_exceeds_16_mib() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let config = WebSocketConfig::default()
            .max_frame_size(Some(64 * 1024 * 1024))
            .max_message_size(Some(64 * 1024 * 1024));
        let mut socket = accept_hdr_async_with_config(
            stream,
            |_request: &Request, response: Response| Ok(response),
            Some(config),
        )
        .await
        .unwrap();
        let message = socket.next().await.unwrap().unwrap();
        assert!(
            matches!(message, Message::Close(_)),
            "oversized response.create must not reach the upstream websocket"
        );
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    save_supported_websocket_settings(upstream_address, "gpt-large-frame");

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
            let request_bytes = read_upgrade_request(&mut stream).await;
            let _ = handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
                .await;
        }
    });

    let websocket_request = || {
        let mut request = format!("ws://{local_address}/v1/responses")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("session-id", HeaderValue::from_static("large-session"));
        request
            .headers_mut()
            .insert("thread-id", HeaderValue::from_static("large-thread"));
        request.headers_mut().insert(
            "x-codex-turn-metadata",
            HeaderValue::from_static(
                r#"{"turn_id":"large-turn","request_kind":"turn","window_id":"large-window"}"#,
            ),
        );
        request
    };
    let (mut client, _) = connect_async(websocket_request()).await.unwrap();
    let content = "x".repeat(17 * 1024 * 1024);
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-large-frame",
                "input": [{"role": "user", "content": content}]
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let message = tokio::time::timeout(Duration::from_secs(10), client.next())
        .await
        .unwrap()
        .unwrap();
    let Message::Close(Some(close)) = message.unwrap() else {
        panic!("oversized response.create should receive a websocket close");
    };
    assert_eq!(close.code, CloseCode::Size);

    let error = connect_async(websocket_request()).await.unwrap_err();
    let WebSocketError::Http(response) = error else {
        panic!("same turn should be rejected before websocket upgrade");
    };
    assert_eq!(response.status().as_u16(), 426);

    upstream.await.unwrap();
    local_server.await.unwrap();
}

#[tokio::test]
async fn unassigned_gpt_model_uses_inferred_responses_websocket_protocol() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        let message = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = message else {
            panic!("expected response.create text message");
        };
        let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(payload["model"], "gpt-5.3-codex-spark");
        socket
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_inferred_protocol"}
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let _ = socket.close(None).await;
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    save_supported_websocket_settings(upstream_address, "gpt-assigned");

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });

    let (mut client, _) = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-5.3-codex-spark",
                "input": [{"role": "user", "content": "hi"}]
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let response = client.next().await.unwrap().unwrap();
    let Message::Text(text) = response else {
        panic!("expected response.completed text message");
    };
    let payload: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
    assert_eq!(payload["type"], "response.completed");
    let _ = client.close(None).await;

    local_server.await.unwrap().unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn upstream_connection_failure_rejects_upgrade_before_sending_101() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let unused_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let unused_address = unused_listener.local_addr().unwrap();
    drop(unused_listener);

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    save_supported_websocket_settings(unused_address, "gpt-websocket-test");

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });

    let error = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap_err();
    let WebSocketError::Http(response) = error else {
        panic!("expected HTTP rejection before websocket upgrade");
    };
    assert_eq!(response.status().as_u16(), 502);
    local_server.await.unwrap().unwrap();
}

#[tokio::test]
async fn explicitly_disabled_websocket_rejects_upgrade_before_connecting_upstream() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let unused_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let unused_address = unused_listener.local_addr().unwrap();
    drop(unused_listener);

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    save_supported_websocket_settings(unused_address, "gpt-websocket-test");
    let mut settings = SettingsStore::default().load().unwrap();
    settings.relay_profiles[0].responses_websocket_enabled = Some(false);
    SettingsStore::default().save(&settings).unwrap();

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });

    let error = connect_async(format!("ws://{local_address}/v1/responses"))
        .await
        .unwrap_err();
    let WebSocketError::Http(response) = error else {
        panic!("expected HTTP rejection before websocket upgrade");
    };
    assert_eq!(response.status().as_u16(), 426);
    local_server.await.unwrap().unwrap();
}

#[tokio::test]
async fn local_proxy_only_downgrades_repeated_interruptions_and_completed_requests_reset_failures()
{
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    save_supported_websocket_settings(upstream_address, "gpt-streak");
    let upstream =
        tokio::spawn(async move {
            // 两次断流后完成一次，再连续断流三次；已完成后的 EOF 也不能破坏成功结果。
            for completed in [false, false, true, false, false, false] {
                let (stream, _) = upstream_listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                assert!(matches!(socket.next().await, Some(Ok(Message::Text(_)))));
                socket
                    .send(Message::Text(
                        serde_json::json!({
                            "type": "response.created",
                            "response": {"id": "resp_streak", "status": "in_progress", "output": []}
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
                if completed {
                    socket.send(Message::Text(serde_json::json!({
                    "type": "response.completed",
                    "response": {"id": "resp_streak", "status": "completed", "output": []}
                }).to_string().into())).await.unwrap();
                }
                // 模拟没有 Close 帧的传输中断；收到应用事件后禁止透明重放。
                drop(socket);
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(100), upstream_listener.accept(),)
                    .await
                    .is_err(),
                "the rejected upgrade must not reach the provider"
            );
        });
    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        for index in 0..7 {
            let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
            let request_bytes = read_upgrade_request(&mut stream).await;
            let result =
                handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
                    .await;
            assert_eq!(result.is_ok(), matches!(index, 2 | 6));
        }
    });
    let thread_id = format!("streak-{}", uuid::Uuid::new_v4());
    for index in 0..6 {
        let (mut client, _) = connect_async(websocket_turn_request(
            local_address,
            &thread_id,
            "same-turn",
        ))
        .await
        .expect("an isolated interruption must allow the next WS connection");
        client
            .send(Message::Text(
                serde_json::json!({
                    "type": "response.create", "model": "gpt-streak", "input": "hello",
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(3), async {
            let mut completed = false;
            while let Some(message) = client.next().await {
                match message.unwrap() {
                    Message::Text(text) => {
                        let event: serde_json::Value = serde_json::from_str(&text).unwrap();
                        completed |= event["type"] == "response.completed";
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            completed
        })
        .await
        .unwrap();
        assert_eq!(completed, index == 2);
    }
    let error = connect_async(websocket_turn_request(
        local_address,
        &thread_id,
        "same-turn",
    ))
    .await
    .unwrap_err();
    let WebSocketError::Http(response) = error else {
        panic!("expected HTTP fallback after three interrupted requests");
    };
    assert_eq!(response.status().as_u16(), 426);
    local_server.await.unwrap();
    upstream.await.unwrap();
}

#[tokio::test]
async fn local_proxy_keeps_websocket_after_client_disconnect_before_first_request() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream_connection_count = Arc::new(AtomicUsize::new(0));
    let upstream_count = upstream_connection_count.clone();
    let upstream = tokio::spawn(async move {
        loop {
            let accepted =
                tokio::time::timeout(Duration::from_secs(1), upstream_listener.accept()).await;
            let Ok(Ok((stream, _))) = accepted else {
                break;
            };
            upstream_count.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                let Ok(mut socket) =
                    accept_hdr_async(stream, |_request: &Request, response: Response| {
                        Ok(response)
                    })
                    .await
                else {
                    return;
                };
                while let Some(message) = socket.next().await {
                    if matches!(message, Ok(Message::Close(_)) | Err(_)) {
                        break;
                    }
                }
            });
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    save_supported_websocket_settings(upstream_address, "gpt-side-turn");

    let local_listener = Arc::new(TcpListener::bind("127.0.0.1:0").await.unwrap());
    let local_address = local_listener.local_addr().unwrap();
    let first_listener = local_listener.clone();
    let first_local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = first_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });

    let mut first_client = tokio::net::TcpStream::connect(local_address).await.unwrap();
    let upgrade_request = format!(
        "GET /v1/responses HTTP/1.1\r\n\
         Host: {local_address}\r\n\
         Connection: Upgrade\r\n\
         Upgrade: websocket\r\n\
         Sec-WebSocket-Version: 13\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         session-id: side-session\r\n\
         thread-id: side-thread\r\n\
         x-codex-window-id: side-window\r\n\
         x-codex-turn-metadata: {{\"turn_id\":\"side-turn\",\"request_kind\":\"turn\",\"window_id\":\"side-window\"}}\r\n\
         \r\n"
    );
    first_client
        .write_all(upgrade_request.as_bytes())
        .await
        .unwrap();
    let first_response = read_upgrade_request(&mut first_client).await;
    assert!(
        first_response.starts_with(b"HTTP/1.1 101"),
        "{}",
        String::from_utf8_lossy(&first_response)
    );
    first_client.shutdown().await.unwrap();
    drop(first_client);
    let first_result = tokio::time::timeout(Duration::from_secs(2), first_local_server)
        .await
        .unwrap()
        .unwrap();
    assert!(
        first_result
            .unwrap_err()
            .to_string()
            .contains("读取本地 Responses WebSocket 消息失败")
    );

    let second_listener = local_listener.clone();
    let second_local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = second_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });
    let mut second_client = tokio::net::TcpStream::connect(local_address).await.unwrap();
    second_client
        .write_all(upgrade_request.as_bytes())
        .await
        .unwrap();
    let second_response = read_upgrade_request(&mut second_client).await;
    assert!(
        second_response.starts_with(b"HTTP/1.1 101"),
        "{}",
        String::from_utf8_lossy(&second_response)
    );
    second_client.shutdown().await.unwrap();
    drop(second_client);
    let second_result = tokio::time::timeout(Duration::from_secs(2), second_local_server)
        .await
        .unwrap()
        .unwrap();
    assert!(second_result.is_err());

    let third_listener = local_listener.clone();
    let third_local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = third_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });
    let mut third_client = tokio::net::TcpStream::connect(local_address).await.unwrap();
    let different_turn_request =
        upgrade_request.replace("\"side-turn\"", "\"different-side-turn\"");
    third_client
        .write_all(different_turn_request.as_bytes())
        .await
        .unwrap();
    let third_response = read_upgrade_request(&mut third_client).await;
    assert!(
        third_response.starts_with(b"HTTP/1.1 101"),
        "{}",
        String::from_utf8_lossy(&third_response)
    );
    third_client.shutdown().await.unwrap();
    drop(third_client);
    let third_result = tokio::time::timeout(Duration::from_secs(2), third_local_server)
        .await
        .unwrap()
        .unwrap();
    assert!(
        third_result
            .unwrap_err()
            .to_string()
            .contains("读取本地 Responses WebSocket 消息失败")
    );

    upstream.await.unwrap();
    assert_eq!(upstream_connection_count.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn local_proxy_does_not_treat_client_cancellation_as_upstream_failure() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream_connection_count = Arc::new(AtomicUsize::new(0));
    let upstream_count = upstream_connection_count.clone();
    let upstream = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((stream, _)) = upstream_listener.accept().await else {
                return;
            };
            upstream_count.fetch_add(1, Ordering::SeqCst);
            let Ok(mut socket) =
                accept_hdr_async(stream, |_request: &Request, response: Response| {
                    Ok(response)
                })
                .await
            else {
                return;
            };
            while let Some(message) = socket.next().await {
                if matches!(message, Ok(Message::Close(_)) | Err(_)) {
                    break;
                }
            }
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    save_supported_websocket_settings(upstream_address, "gpt-side-turn-fallback");

    let local_listener = Arc::new(TcpListener::bind("127.0.0.1:0").await.unwrap());
    let local_address = local_listener.local_addr().unwrap();
    let upgrade_request = format!(
        "GET /v1/responses HTTP/1.1\r\n\
         Host: {local_address}\r\n\
         Connection: Upgrade\r\n\
         Upgrade: websocket\r\n\
         Sec-WebSocket-Version: 13\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         session-id: side-session-fallback\r\n\
         thread-id: side-thread-fallback\r\n\
         x-codex-window-id: side-window-fallback\r\n\
         x-codex-turn-metadata: {{\"turn_id\":\"side-turn-fallback\",\"request_kind\":\"turn\",\"window_id\":\"side-window-fallback\"}}\r\n\
         \r\n"
    );

    let first_listener = local_listener.clone();
    let first_local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = first_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });
    let mut first_client = tokio::net::TcpStream::connect(local_address).await.unwrap();
    first_client
        .write_all(upgrade_request.as_bytes())
        .await
        .unwrap();
    let first_response = read_upgrade_request(&mut first_client).await;
    assert!(first_response.starts_with(b"HTTP/1.1 101"));
    first_client.shutdown().await.unwrap();
    drop(first_client);
    let first_result = tokio::time::timeout(Duration::from_secs(2), first_local_server)
        .await
        .unwrap()
        .unwrap();
    assert!(first_result.is_err());

    let second_listener = local_listener.clone();
    let second_local_server = tokio::spawn(async move {
        let (mut stream, remote_addr) = second_listener.accept().await.unwrap();
        let request_bytes = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr)).await
    });
    let mut second_client = tokio::net::TcpStream::connect(local_address).await.unwrap();
    second_client
        .write_all(upgrade_request.as_bytes())
        .await
        .unwrap();
    let second_response = read_upgrade_request(&mut second_client).await;
    assert!(second_response.starts_with(b"HTTP/1.1 101"));
    second_client.shutdown().await.unwrap();
    drop(second_client);
    assert!(second_local_server.await.unwrap().is_err());

    upstream.await.unwrap();
    assert_eq!(upstream_connection_count.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn resumed_anthropic_compaction_retries_over_http_after_protocol_rejection() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy.jsonl"));
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    save_supported_websocket_settings(upstream_address, "gpt-resume-test");
    let mut settings = SettingsStore::default().load().unwrap();
    settings.layered_compaction_enabled = true;
    settings.relay_profiles[0]
        .model_mappings
        .push(RelayModelMapping {
            request_model: "claude-haiku-5-5".to_string(),
            protocol: RelayProtocol::Anthropic,
            alias: String::new(),
            system_prompt_override: String::new(),
            context_window: "600000".to_string(),
        });
    SettingsStore::default().save(&settings).unwrap();

    let upstream_requests = Arc::new(AtomicUsize::new(0));
    let upstream_count = upstream_requests.clone();
    let upstream = tokio::spawn(async move {
        let (stream, _) = upstream_listener.accept().await.unwrap();
        upstream_count.fetch_add(1, Ordering::SeqCst);
        let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
            Ok(response)
        })
        .await
        .unwrap();
        while let Some(message) = socket.next().await {
            match message {
                Ok(Message::Text(_)) => {
                    panic!("Anthropic compaction must not be sent to a Responses upstream")
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
        for reply in [
            "<summary>Saved continuation checkpoint.</summary>",
            "Resumed successfully.",
        ] {
            let (mut stream, _) = upstream_listener.accept().await.unwrap();
            upstream_count.fetch_add(1, Ordering::SeqCst);
            let mut request = read_upgrade_request(&mut stream).await;
            assert!(request.starts_with(b"POST /v1/messages HTTP/1.1"));
            let header_end = request.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
            let content_length = String::from_utf8_lossy(&request[..header_end])
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().unwrap())
                })
                .unwrap();
            while request.len() < header_end + content_length {
                let mut chunk = [0; 4096];
                let read = stream.read(&mut chunk).await.unwrap();
                assert!(read > 0);
                request.extend_from_slice(&chunk[..read]);
            }
            let body: serde_json::Value = serde_json::from_slice(&request[header_end..]).unwrap();
            assert_eq!(body["model"], "claude-haiku-5-5");
            assert!(!body.to_string().contains("compaction_trigger"));
            if reply == "Resumed successfully." {
                assert!(body.to_string().contains("Saved continuation checkpoint."));
            }
            let events = [
                serde_json::json!({"type":"message_start","message":{"id":"msg_resume","type":"message","role":"assistant","model":"claude-haiku-5-5","content":[],"usage":{"input_tokens":100,"output_tokens":0}}}),
                serde_json::json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                serde_json::json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":reply}}),
                serde_json::json!({"type":"content_block_stop","index":0}),
                serde_json::json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}),
                serde_json::json!({"type":"message_stop"}),
            ].iter().map(|event| format!("data: {event}\n\n")).collect::<String>();
            stream.write_all(format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{events}",
                events.len(),
            ).as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
        }
    });
    let local_listener = Arc::new(TcpListener::bind("127.0.0.1:0").await.unwrap());
    let local_address = local_listener.local_addr().unwrap();
    let thread_id = uuid::Uuid::new_v4().to_string();
    let mut upgrade = format!("ws://{local_address}/v1/responses")
        .into_client_request()
        .unwrap();
    upgrade
        .headers_mut()
        .insert("thread-id", HeaderValue::from_str(&thread_id).unwrap());
    upgrade.headers_mut().insert(
        "x-codex-turn-metadata",
        HeaderValue::from_static(r#"{"turn_id":"resume-turn","request_kind":"compaction"}"#),
    );
    let request = serde_json::json!({
        "type": "response.create",
        "model": "claude-haiku-5-5",
        "input": [
            {"type":"message","role":"user","content":"Continue the saved task."},
            {"type":"compaction_trigger"}
        ],
        "stream": true
    });
    let first_listener = local_listener.clone();
    let first_server = tokio::spawn(async move {
        let (mut stream, remote) = first_listener.accept().await.unwrap();
        let head = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, head, Some(remote)).await
    });
    let (mut client, _) = connect_async(upgrade.clone()).await.unwrap();
    client
        .send(Message::Text(request.to_string().into()))
        .await
        .unwrap();
    let close = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Close(Some(close)) = close else {
        panic!("expected a protocol rejection");
    };
    assert_eq!(close.code, CloseCode::Policy);
    assert_eq!(close.reason, "当前模型不是原生 Responses 协议");
    let _ = client.close(None).await;
    first_server.await.unwrap().unwrap();

    let second_server = tokio::spawn(async move {
        let (mut stream, remote) = local_listener.accept().await.unwrap();
        let head = read_upgrade_request(&mut stream).await;
        handle_responses_websocket_connection(stream, head, Some(remote)).await
    });
    let retry = tokio::time::timeout(Duration::from_secs(3), connect_async(upgrade))
        .await
        .unwrap();
    let Err(WebSocketError::Http(response)) = retry else {
        panic!("compaction retry must select HTTP instead of reopening the rejected WebSocket");
    };
    assert_eq!(response.status().as_u16(), 426);
    second_server.await.unwrap().unwrap();
    let mut http_request = request;
    http_request.as_object_mut().unwrap().remove("type");
    for expected_type in ["compaction", "message"] {
        let response = tokio::time::timeout(
            Duration::from_secs(5),
            elves_core::protocol_proxy::handle_responses_proxy_request(&http_request.to_string()),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(response.status, "200 OK");
        let events = String::from_utf8(response.body).unwrap();
        let completed = events
            .lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .filter_map(|data| serde_json::from_str::<serde_json::Value>(data).ok())
            .find(|event| event["type"] == "response.completed")
            .expect("HTTP fallback must finish compaction and the following response");
        assert_eq!(completed["response"]["status"], "completed");
        assert_eq!(completed["response"]["output"][0]["type"], expected_type);
        if expected_type == "compaction" {
            http_request["input"] = completed["response"]["output"].clone();
            http_request["input"]
                .as_array_mut()
                .unwrap()
                .push(serde_json::json!({
                    "type":"message","role":"user","content":"Continue."
                }));
        } else {
            assert!(events.contains("Resumed successfully."));
        }
    }
    tokio::time::timeout(Duration::from_secs(2), upstream)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(upstream_requests.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn local_proxy_keeps_websocket_for_same_turn_after_application_request() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = upstream_listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        for connection_index in 0..2 {
            let (stream, _) = upstream_listener.accept().await.unwrap();
            let mut socket = accept_hdr_async(stream, |_request: &Request, response: Response| {
                Ok(response)
            })
            .await
            .unwrap();
            if connection_index == 0 {
                let request = socket.next().await.unwrap().unwrap();
                let Message::Text(request) = request else {
                    panic!("expected response.create");
                };
                let request: serde_json::Value = serde_json::from_str(request.as_str()).unwrap();
                assert_eq!(request["type"], "response.create");
                socket
                    .send(Message::Text(
                        serde_json::json!({
                            "type": "response.completed",
                            "response": {"id": "resp_side_turn"}
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
            }
            while let Some(message) = socket.next().await {
                if matches!(message, Ok(Message::Close(_)) | Err(_)) {
                    break;
                }
            }
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    save_supported_websocket_settings(upstream_address, "gpt-side-turn-requested");

    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_address = local_listener.local_addr().unwrap();
    let local_server = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut stream, remote_addr) = local_listener.accept().await.unwrap();
            let request_bytes = read_upgrade_request(&mut stream).await;
            let _ = handle_responses_websocket_connection(stream, request_bytes, Some(remote_addr))
                .await;
        }
    });

    let request = websocket_turn_request(
        local_address,
        "requested-side-thread",
        "requested-side-turn",
    );
    let (mut first_client, _) = connect_async(request).await.unwrap();
    first_client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-side-turn-requested",
                "input": [{"role": "user", "content": "hi"}],
                "stream": true
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let response = first_client.next().await.unwrap().unwrap();
    let Message::Text(response) = response else {
        panic!("expected response.completed");
    };
    let response: serde_json::Value = serde_json::from_str(response.as_str()).unwrap();
    assert_eq!(response["type"], "response.completed");
    first_client.close(None).await.unwrap();
    drop(first_client);

    let request = websocket_turn_request(
        local_address,
        "requested-side-thread",
        "requested-side-turn",
    );
    let (mut second_client, response) = connect_async(request).await.unwrap();
    assert_eq!(response.status().as_u16(), 101);
    second_client.close(None).await.unwrap();
    drop(second_client);

    local_server.await.unwrap();
    upstream.await.unwrap();
}

async fn spawn_http_status_server(
    status: u16,
    body: &'static str,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = vec![0_u8; 4096];
        let _ = stream.read(&mut request).await.unwrap();
        let response = format!(
            "HTTP/1.1 {status} Test\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
        stream.shutdown().await.unwrap();
    });
    (format!("http://{address}"), server)
}

async fn read_upgrade_request(stream: &mut tokio::net::TcpStream) -> Vec<u8> {
    let mut request = Vec::new();
    let mut chunk = [0_u8; 2048];
    loop {
        let read = stream.read(&mut chunk).await.unwrap();
        assert!(read > 0, "client closed before websocket upgrade completed");
        request.extend_from_slice(&chunk[..read]);
        if request.windows(4).any(|window| window == b"\r\n\r\n") {
            return request;
        }
    }
}

fn websocket_turn_request(
    local_address: std::net::SocketAddr,
    thread_id: &str,
    turn_id: &str,
) -> tokio_tungstenite::tungstenite::http::Request<()> {
    let mut request = format!("ws://{local_address}/v1/responses")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("session-id", HeaderValue::from_static("side-session"));
    request
        .headers_mut()
        .insert("thread-id", HeaderValue::from_str(thread_id).unwrap());
    request
        .headers_mut()
        .insert("x-codex-window-id", HeaderValue::from_static("side-window"));
    let turn_metadata = serde_json::json!({
        "turn_id": turn_id,
        "request_kind": "turn",
        "window_id": "side-window"
    })
    .to_string();
    request.headers_mut().insert(
        "x-codex-turn-metadata",
        HeaderValue::from_str(&turn_metadata).unwrap(),
    );
    request
}

fn websocket_settings_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn live_response_event(kind: &str, payload: serde_json::Value) -> String {
    format!("event: {kind}\ndata: {payload}\n\n")
}

async fn responses_live_stream_case(retry_failures: usize, fail_after_output: bool) {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (release, waiting) = tokio::sync::oneshot::channel();
    let upstream = tokio::spawn(async move {
        let failure = live_response_event("response.failed", serde_json::json!({
            "type":"response.failed","response":{"id":"resp_capacity","status":"failed","output":[],
            "error":{"code":"server_is_overloaded","message":"Selected model is at capacity. Please try a different model."}}
        }));
        for attempt in 0..retry_failures {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_upgrade_request(&mut socket).await;
            let (status, content_type, body) = if attempt == 0 {
                ("200 OK", "text/event-stream", live_response_event("response.created", serde_json::json!({
                    "type":"response.created","response":{"id":"resp_capacity","status":"in_progress","output":[]}
                })) + &failure)
            } else {
                // 模拟管理器在同一请求的重试间隙更换账号，后续尝试仍必须使用已冻结的配置。
                let mut settings = SettingsStore::default().load().unwrap();
                settings.relay_profiles[0].api_key = "sk-replacement-fixture".into();
                settings.relay_profiles[0].auth_contents = r#"{"OPENAI_API_KEY":"sk-replacement-fixture"}"#.into();
                SettingsStore::default().save(&settings).unwrap();
                ("503 Service Unavailable", "application/json",
                    r#"{"error":{"code":"server_is_overloaded","message":"Selected model is at capacity. Please try a different model."}}"#.into())
            };
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            socket.shutdown().await.unwrap();
        }
        let (mut socket, _) = listener.accept().await.unwrap();
        let incoming = read_upgrade_request(&mut socket).await;
        assert!(String::from_utf8_lossy(&incoming).to_ascii_lowercase()
            .contains("authorization: bearer sk-websocket-test"),
            "同次重试不能借用中途切换的账号");
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await.unwrap();
        let prefix = live_response_event("response.created", serde_json::json!({
            "type":"response.created","response":{"id":"resp_live","status":"in_progress","output":[]}
        })) + &live_response_event("response.output_text.delta", serde_json::json!({
            "type":"response.output_text.delta","item_id":"msg_live","output_index":0,"content_index":0,"delta":"first-live"
        }));
        // 上游必须等客户端实际收到第一段再结束，证明代理没有等 EOF 才集中下发。
        for chunk in prefix.as_bytes().chunks(7) {
            socket.write_all(chunk).await.unwrap();
        }
        let _ = waiting.await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        let tail = if fail_after_output { failure } else {
            live_response_event("response.output_text.delta", serde_json::json!({
                "type":"response.output_text.delta","item_id":"msg_live","output_index":0,"content_index":0,"delta":"second-live"
            })) + &live_response_event("response.completed", serde_json::json!({
                "type":"response.completed","response":{"id":"resp_live","status":"completed","model":"gpt-live-stream","output":[]}
            }))
        };
        socket.write_all(tail.as_bytes()).await.unwrap();
        socket.shutdown().await.unwrap();
        // 部分输出后不再重发；留出一次原有重试间隔检查多余请求。
        if fail_after_output {
            assert!(tokio::time::timeout(Duration::from_millis(1500), listener.accept()).await.is_err(),
                "已经下发输出的请求不能因模型繁忙重试");
        }
    });
    save_supported_websocket_settings(address, "gpt-live-stream");
    let bound = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = bound.local_addr().unwrap().port();
    drop(bound);
    let proxy = elves_core::protocol_server::start_on_port(&SettingsStore::default().load().unwrap(), port).await.unwrap();
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = http.post(format!("http://127.0.0.1:{port}/v1/responses"))
        .json(&serde_json::json!({"model":"gpt-live-stream","input":"fixture","stream":true}))
        .send().await.unwrap();
    let mut chunks = response.bytes_stream();
    let mut bytes = Vec::new();
    let early = tokio::time::timeout(Duration::from_secs(if retry_failures > 1 { 6 } else { 3 }), async {
        while let Some(chunk) = chunks.next().await {
            bytes.extend_from_slice(&chunk.unwrap());
            if String::from_utf8_lossy(&bytes).contains("first-live") { return true; }
        }
        false
    }).await;
    let first_received = std::time::Instant::now();
    let _ = release.send(());
    let tail = tokio::time::timeout(Duration::from_secs(4), async {
        while let Some(chunk) = chunks.next().await { bytes.extend_from_slice(&chunk.unwrap()); }
    }).await;
    upstream.await.unwrap();
    proxy.shutdown().await;
    assert!(matches!(early, Ok(true)), "模型第一段必须在上游结束前送达，不能缓冲整次请求");
    assert!(tail.is_ok(), "尾部或错误事件必须及时结束");
    assert!(first_received.elapsed() >= Duration::from_millis(80),
        "输出区间必须保留上游片段之间的真实间隔");
    let body = String::from_utf8(bytes).unwrap();
    if retry_failures > 0 { assert!(!body.contains("resp_capacity"), "未派发的失败尝试不能混入成功响应"); }
    assert!(body.contains(if fail_after_output { "response.failed" } else { "second-live" }));
    elves_core::proxy_log::flush_pending_records().unwrap();
    let records = elves_core::proxy_log::read_summaries(10).unwrap();
    let final_record = records.iter().find(|r| r.state == ProxyRequestState::Completed).unwrap();
    assert_eq!(final_record.audit.upstream_attempts.len(), retry_failures + 1);
    assert_eq!(final_record.audit.outcome,
        Some(if fail_after_output { elves_core::proxy_log::ProxyRequestOutcome::Failed }
            else { elves_core::proxy_log::ProxyRequestOutcome::Succeeded }));
}

#[tokio::test]
async fn http_responses_live_first_delta_arrives_before_upstream_finishes() {
    responses_live_stream_case(0, false).await;
}

#[tokio::test]
async fn http_responses_live_capacity_retry_also_streams_its_successful_attempt() {
    responses_live_stream_case(1, false).await;
}

#[tokio::test]
async fn http_responses_live_does_not_retry_after_output_was_sent() {
    responses_live_stream_case(0, true).await;
}

#[tokio::test]
async fn http_responses_live_capacity_503_retry_preserves_attempts_and_streaming() {
    responses_live_stream_case(2, false).await;
}

#[tokio::test]
async fn http_responses_live_client_disconnect_cancels_the_open_upstream() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (closed, observed) = tokio::sync::oneshot::channel();
    let upstream = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = read_upgrade_request(&mut socket).await;
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await.unwrap();
        let event = live_response_event("response.output_text.delta", serde_json::json!({
            "type":"response.output_text.delta","delta":"cancel-live"
        }));
        socket.write_all(event.as_bytes()).await.unwrap();
        let mut buffer = [0; 1024];
        loop {
            match socket.read(&mut buffer).await {
                Ok(0) | Err(_) => { let _ = closed.send(()); break; }
                _ => {}
            }
        }
    });
    save_supported_websocket_settings(address, "gpt-live-stream");
    let bound = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = bound.local_addr().unwrap().port();
    drop(bound);
    let proxy = elves_core::protocol_server::start_on_port(&SettingsStore::default().load().unwrap(), port).await.unwrap();
    let mut client = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let body = r#"{"model":"gpt-live-stream","input":"fixture","stream":true}"#;
    client.write_all(format!("POST /v1/responses HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut bytes = Vec::new();
        let mut buffer = [0; 1024];
        while !String::from_utf8_lossy(&bytes).contains("cancel-live") {
            let n = client.read(&mut buffer).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buffer[..n]);
        }
    }).await.unwrap();
    client.shutdown().await.unwrap();
    drop(client);
    tokio::time::timeout(Duration::from_secs(3), observed).await.unwrap().unwrap();
    upstream.await.unwrap();
    proxy.shutdown().await;
}

#[tokio::test]
async fn http_responses_live_retry_http_error_keeps_a_valid_native_failure() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let mut expected = serde_json::json!({"code":"usage_limit_reached","type":"usage_limit_reached",
        "message":"fixture limit","resetAt":123});
    let error = expected.clone();
    expected["statusCode"] = serde_json::json!(429);
    let upstream = tokio::spawn(async move {
        let busy = live_response_event("response.failed", serde_json::json!({
            "type":"response.failed","response":{"id":"resp_busy","status":"failed","output":[],
            "error":{"code":"server_is_overloaded","message":"Selected model is at capacity."}}
        }));
        for (status, kind, body) in [
            ("200 OK","text/event-stream",busy),
            ("429 Too Many Requests","application/json",serde_json::json!({"error":error}).to_string()),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_upgrade_request(&mut socket).await;
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            socket.shutdown().await.unwrap();
        }
        assert!(tokio::time::timeout(Duration::from_millis(1500), listener.accept()).await.is_err(),
            "重试收到限流后不能再次重试");
    });
    save_supported_websocket_settings(address, "gpt-live-stream");
    let bound = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = bound.local_addr().unwrap().port();
    drop(bound);
    let proxy = elves_core::protocol_server::start_on_port(&SettingsStore::default().load().unwrap(), port).await.unwrap();
    let body = tokio::time::timeout(Duration::from_secs(5), async {
        reqwest::Client::builder().no_proxy().build().unwrap()
            .post(format!("http://127.0.0.1:{port}/v1/responses"))
            .json(&serde_json::json!({"model":"gpt-live-stream","input":"fixture","stream":true}))
            .send().await.unwrap().text().await.unwrap()
    }).await.unwrap();
    upstream.await.unwrap();
    proxy.shutdown().await;
    let failure = body.lines().filter_map(|line| line.strip_prefix("data:"))
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|value| value["type"] == "response.failed").unwrap();
    assert!(failure["response"]["id"].as_str().is_some_and(|id| !id.is_empty()),
        "已经发送 SSE 响应头后，HTTP 错误仍需封装成原生可识别的失败响应");
    assert_eq!(failure["response"]["status"], "failed");
    assert_eq!(failure["response"]["error"], expected);
}
#[tokio::test]
async fn helper_allows_client_http_retries_and_ignores_legacy_disabled_setting() {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = listener.local_addr().unwrap();
    let ws_requests = Arc::new(AtomicUsize::new(0));
    let http_requests = Arc::new(AtomicUsize::new(0));
    let ws_count = ws_requests.clone();
    let http_count = http_requests.clone();
    let upstream = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut first_byte = [0_u8; 1];
            if stream.peek(&mut first_byte).await.unwrap() == 0 {
                continue;
            }
            if first_byte[0] == b'G' {
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                if matches!(socket.next().await, Some(Ok(Message::Text(_)))) {
                    ws_count.fetch_add(1, Ordering::SeqCst);
                }
                // Simulate a provider losing the connection before its first response,
                // including the bridge's internal WS reconnect attempts.
                drop(socket);
            } else {
                let _ = read_upgrade_request(&mut stream).await;
                http_count.fetch_add(1, Ordering::SeqCst);
                let body = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_http\",\"object\":\"response\",\"status\":\"completed\",\"output\":[]}}\n\n";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(response.as_bytes()).await.unwrap();
                stream.shutdown().await.unwrap();
            }
        }
    });

    save_supported_websocket_settings(upstream_address, "gpt-fallback-policy");
    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = local_listener.local_addr().unwrap().port();
    drop(local_listener);
    let proxy =
        elves_core::protocol_server::start_on_port(&SettingsStore::default().load().unwrap(), port)
            .await
            .unwrap();
    let (mut client, _) = connect_async(format!("ws://127.0.0.1:{port}/v1/responses"))
        .await
        .unwrap();

    // A persisted value from an older version must no longer disable fallback.
    SettingsStore::default()
        .update(serde_json::json!({"wsFailureFallbackToHttp": false}))
        .unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type": "response.create",
                "model": "gpt-fallback-policy",
                "input": "hi",
                "stream": true
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(Ok(message)) = client.next().await {
            if matches!(message, Message::Close(_)) {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(ws_requests.load(Ordering::SeqCst), 3);
    drop(client);

    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    // Exercise the real helper HTTP route, not just WS close/event semantics.
    for (index, turn) in [Some("failed-turn"), Some("next-turn"), None]
        .into_iter()
        .enumerate()
    {
        let mut request = serde_json::json!({
            "model": "gpt-fallback-policy", "input": "hi", "stream": true
        });
        if let Some(turn) = turn {
            request["client_metadata"] = serde_json::json!({
                "thread_id": "persistent-http-session", "turn_id": turn
            });
        }
        let response = http
            .post(format!("http://127.0.0.1:{port}/v1/responses"))
            .json(&request)
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(
            http_requests.load(Ordering::SeqCst),
            index + 1,
            "HTTP fallback must reach the provider; local status={status}, body={body}"
        );
        assert_eq!(status.as_u16(), 200);
        assert!(body.contains("response.completed"));
    }

    // Both legacy values are ignored without restarting the helper.
    for (enabled, expected_status, expected_http_count) in [(true, 200, 4), (false, 200, 5)] {
        SettingsStore::default()
            .update(serde_json::json!({"wsFailureFallbackToHttp": enabled}))
            .unwrap();
        let response = http
            .post(format!("http://127.0.0.1:{port}/v1/responses"))
            .json(&serde_json::json!({
                "model": "gpt-fallback-policy", "input": "hi", "stream": true
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), expected_status);
        let _ = response.bytes().await.unwrap();
        assert_eq!(http_requests.load(Ordering::SeqCst), expected_http_count);
    }
    proxy.shutdown().await;
    upstream.abort();
}

#[tokio::test]
async fn helper_disconnect_cancels_a_recovered_ws_request_waiting_for_more_output() {
    assert_helper_ws_disconnect_cancels(true).await;
}

#[tokio::test]
async fn helper_disconnect_cancels_a_recovered_ws_request_before_its_first_event() {
    assert_helper_ws_disconnect_cancels(false).await;
}

async fn assert_helper_ws_disconnect_cancels(send_created: bool) {
    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let _proxy_log_path = ProxyLogPathGuard::new(temp.path().join("proxy-requests.jsonl"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = listener.local_addr().unwrap();
    save_supported_websocket_settings(upstream_address, "gpt-disconnect");
    let (cancelled_tx, cancelled_rx) = tokio::sync::oneshot::channel();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let provider = tokio::spawn(async move {
        // Establish known WS state through the real native helper route.
        let (stream, _) = listener.accept().await.unwrap();
        let mut native = tokio_tungstenite::accept_async(stream).await.unwrap();
        assert!(matches!(native.next().await, Some(Ok(Message::Text(_)))));
        native.send(Message::Text(serde_json::json!({
            "type":"response.completed","response":{"id":"resp_warm","status":"completed","output":[]}
        }).to_string().into())).await.unwrap();
        let _ = native.next().await;
        let (stream, _) = listener.accept().await.unwrap();
        let mut recovered = tokio_tungstenite::accept_async(stream).await.unwrap();
        assert!(matches!(recovered.next().await, Some(Ok(Message::Text(_)))));
        if send_created {
            recovered.send(Message::Text(serde_json::json!({
                "type":"response.created","response":{"id":"resp_waiting","status":"in_progress","output":[]}
            }).to_string().into())).await.unwrap();
        }
        recovered
            .send(Message::Ping(b"waiting-for-output".to_vec().into()))
            .await
            .unwrap();
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), recovered.next())
                .await
                .unwrap(),
            Some(Ok(Message::Pong(_)))
        ));
        started_tx.send(()).unwrap();
        let end = tokio::time::timeout(Duration::from_secs(3), recovered.next()).await;
        let cancelled = matches!(end, Ok(None | Some(Err(_)) | Some(Ok(Message::Close(_)))));
        let _ = cancelled_tx.send(cancelled);
    });
    let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = local.local_addr().unwrap().port();
    drop(local);
    let proxy =
        elves_core::protocol_server::start_on_port(&SettingsStore::default().load().unwrap(), port)
            .await
            .unwrap();
    let thread = uuid::Uuid::new_v4().to_string();
    let mut upgrade = format!("ws://127.0.0.1:{port}/v1/responses")
        .into_client_request()
        .unwrap();
    upgrade
        .headers_mut()
        .insert("thread-id", HeaderValue::from_str(&thread).unwrap());
    let (mut client, _) = connect_async(upgrade).await.unwrap();
    client
        .send(Message::Text(
            serde_json::json!({
                "type":"response.create","model":"gpt-disconnect","input":"warm","stream":true
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    assert!(matches!(client.next().await, Some(Ok(Message::Text(_)))));
    client.close(None).await.unwrap();
    drop(client);
    let mut http = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let body =
        serde_json::json!({"model":"gpt-disconnect","input":"wait","stream":true}).to_string();
    http.write_all(format!(
        "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\nthread-id: {thread}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len(),
    ).as_bytes()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), started_rx)
        .await
        .unwrap()
        .unwrap();
    http.shutdown().await.unwrap();
    drop(http);
    let cancelled = cancelled_rx.await.unwrap();
    let record = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(record) = elves_core::proxy_log::read_summaries(20)
                .unwrap()
                .into_iter()
                .find(|record| record.status_code == Some(499))
            {
                break record;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(record.state, ProxyRequestState::Completed);
    assert!(
        elves_core::proxy_log::find_record(&record.id)
            .unwrap()
            .unwrap()
            .response_bytes
            .is_none()
    );
    if send_created {
        assert_eq!(record.transport, ProxyRequestTransport::Ws);
    }
    // Elves 代理只开放模型协议；从只读原生快照核对传输，不恢复旧桌面管理 HTTP 路由。
    let status = elves_core::session_transport::status(&[thread]);
    assert_eq!(
        status["sessions"][0]["mode"], "ws",
        "client cancellation must not trigger HTTP fallback"
    );
    proxy.shutdown().await;
    provider.await.unwrap();
    assert!(
        cancelled,
        "closing the actual HTTP client must release the upstream WS promptly"
    );
}

#[tokio::test]
async fn websocket_http_policy_preserves_http_models_and_compaction() {
    use elves_core::protocol_proxy::open_responses_proxy_request_with_settings;

    let _settings_lock = websocket_settings_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let _settings_path = SettingsPathGuard::new(temp.path().join("settings.json"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_address = listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let mut paths = Vec::new();
        for _ in 0..9 {
            let (mut stream, _) = listener.accept().await.unwrap();
            let head = read_upgrade_request(&mut stream).await;
            let request = String::from_utf8_lossy(&head);
            paths.push(request.split_whitespace().nth(1).unwrap().to_string());
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await
                .unwrap();
            stream.shutdown().await.unwrap();
        }
        paths
    });
    save_supported_websocket_settings(upstream_address, "gpt-http-policy");
    let mut settings = SettingsStore::default().load().unwrap();
    settings.relay_profiles[0].model_mappings.extend([
        RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: "claude-http".to_string(),
            protocol: RelayProtocol::Anthropic,
            alias: String::new(),
            context_window: String::new(),
        },
        RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: "chat-http".to_string(),
            protocol: RelayProtocol::ChatCompletions,
            alias: String::new(),
            context_window: String::new(),
        },
    ]);
    let normal = serde_json::json!({
        "model": "gpt-http-policy", "input": "hi", "stream": true
    });
    let mut expected_paths = Vec::new();
    for case in 0..9 {
        let mut settings = settings.clone();
        let mut request = normal.clone();
        let expected_path = match case {
            0 => "/v1/responses",
            1 => {
                settings.relay_profiles[0].responses_websocket_enabled = Some(false);
                "/v1/responses"
            }
            2 => {
                settings.relay_profiles[0].responses_websocket.state =
                    ResponsesWebsocketCapabilityState::Unsupported;
                "/v1/responses"
            }
            3 => {
                request["stream"] = serde_json::json!(false);
                "/v1/responses"
            }
            4 => {
                request["input"] = serde_json::json!([{
                    "type": "message", "role": "user",
                    "content": "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize."
                }]);
                "/v1/responses"
            }
            5 => {
                request["input"] = serde_json::json!([{"type": "compaction_trigger"}]);
                "/v1/responses"
            }
            6 => {
                request["model"] = serde_json::json!("claude-http");
                "/v1/messages"
            }
            7 => {
                request["model"] = serde_json::json!("chat-http");
                "/v1/chat/completions"
            }
            _ => {
                // An aggregate uses HTTP even when an individual member also
                // supports WS when selected on its own.
                settings.relay_profiles.push(RelayProfile {
                    id: "http-aggregate".to_string(),
                    relay_mode: RelayMode::Aggregate,
                    ..RelayProfile::default()
                });
                settings.active_relay_id = "http-aggregate".to_string();
                settings.aggregate_relay_profiles =
                    vec![elves_core::settings::AggregateRelayProfile {
                        id: "http-aggregate".to_string(),
                        name: "HTTP aggregate".to_string(),
                        strategy: elves_core::settings::AggregateRelayStrategy::Failover,
                        members: vec![elves_core::settings::AggregateRelayMember {
                            relay_id: settings.relay_profiles[0].id.clone(),
                            weight: 1,
                        }],
                    }];
                "/v1/responses"
            }
        };
        let response = tokio::time::timeout(
            Duration::from_secs(3),
            open_responses_proxy_request_with_settings(&request.to_string(), settings),
        )
        .await
        .unwrap()
        .unwrap_or_else(|error| panic!("HTTP compatibility case {case}: {error:#}"));
        assert_eq!(response.status_code, 200, "HTTP compatibility case {case}");
        response.response.unwrap().bytes().await.unwrap();
        expected_paths.push(expected_path);
    }
    assert_eq!(upstream.await.unwrap(), expected_paths);
}

struct SettingsPathGuard {
    previous: Option<PathBuf>,
}

impl SettingsPathGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            previous: elves_core::paths::set_settings_path_for_tests(Some(path)),
        }
    }
}

impl Drop for SettingsPathGuard {
    fn drop(&mut self) {
        elves_core::paths::set_settings_path_for_tests(self.previous.take());
    }
}

struct ProxyLogPathGuard {
    previous: Option<PathBuf>,
}

impl ProxyLogPathGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            previous: elves_core::paths::set_proxy_log_path_for_tests(Some(path)),
        }
    }
}

impl Drop for ProxyLogPathGuard {
    fn drop(&mut self) {
        elves_core::paths::set_proxy_log_path_for_tests(self.previous.take());
    }
}

fn save_supported_websocket_settings(
    upstream_address: std::net::SocketAddr,
    request_model: &str,
) {
    let mut profile = RelayProfile {
        id: "relay-websocket-test".to_string(),
        name: "WebSocket Test".to_string(),
        relay_mode: RelayMode::PureApi,
        protocol: RelayProtocol::Responses,
        local_proxy_enabled: Some(true),
        base_url: format!("http://{upstream_address}"),
        upstream_base_url: format!("http://{upstream_address}"),
        api_key: "sk-websocket-test".to_string(),
        auth_contents: r#"{"OPENAI_API_KEY":"sk-websocket-test"}"#.to_string(),
        model_mappings: vec![RelayModelMapping {
            system_prompt_override: String::new(),
            request_model: request_model.to_string(),
            alias: String::new(),
            protocol: RelayProtocol::Responses,
            context_window: String::new(),
        }],
        config_contents: "model_provider = \"custom\"\n".to_string(),
        ..RelayProfile::default()
    };
    normalize_responses_websocket_capability(&mut profile);
    profile.responses_websocket.state = ResponsesWebsocketCapabilityState::Supported;
    SettingsStore::default()
        .save(&BackendSettings {
            relay_profiles: vec![profile],
            active_relay_id: "relay-websocket-test".to_string(),
            ..BackendSettings::default()
        })
        .unwrap();
}

fn masked_text_frame(payload: &[u8]) -> Vec<u8> {
    assert!(payload.len() <= u16::MAX as usize);
    let mask = [0x12_u8, 0x34, 0x56, 0x78];
    let mut frame = Vec::with_capacity(payload.len() + 8);
    frame.push(0x81);
    if payload.len() < 126 {
        frame.push(0x80 | payload.len() as u8);
    } else {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    frame.extend(
        payload
            .iter()
            .enumerate()
            .map(|(index, byte)| byte ^ mask[index % mask.len()]),
    );
    frame
}

fn masked_close_frame() -> [u8; 6] {
    [0x88, 0x80, 0x12, 0x34, 0x56, 0x78]
}
