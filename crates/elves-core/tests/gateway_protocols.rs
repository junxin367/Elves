//! 多协议聚合网关集成测试：覆盖四协议并发探测、同协议透传、跨协议流式/非流式翻译、
//! Claude `MessagesFirst`、`unfit` 单请求内自动降级、聚合故障转移、429 原样透传与 `/v1/models` 聚合。

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use elves_core::gateway::Gateway;
use elves_core::gateway::detect::probe_upstream_protocols;
use elves_core::gateway::upstream_ws::UpstreamWsConfig;
use elves_core::protocol_server::{LocalProxyRuntime, start_with_gateway_on_port};
use elves_core::settings::{
    AggregateRelayMember, AggregateRelayProfile, AggregateRelayStrategy, BackendSettings,
    DetectedProtocolEndpoint, RelayProfile, RelayProtocol, SettingsStore,
};
use serde_json::{Value, json};
use tokio::sync::Mutex;

fn local_test_client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

async fn spawn_mock_upstream(router: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (format!("http://{addr}"), handle)
}

async fn spawn_test_gateway(
    settings: BackendSettings,
) -> (tempfile::TempDir, String, Arc<Gateway>, LocalProxyRuntime) {
    let dir = tempfile::tempdir().unwrap();
    let store = SettingsStore::new(dir.path().join("settings.json"));
    store.save(&settings).unwrap();
    let gateway = Gateway::with_config(store, UpstreamWsConfig::default(), false);
    let runtime = start_with_gateway_on_port(&settings, 0, Arc::clone(&gateway))
        .await
        .unwrap();
    let proxy_base = format!("http://{}", runtime.bound_addr());
    (dir, proxy_base, gateway, runtime)
}

#[tokio::test]
async fn concurrent_four_protocol_probe_normalizes_paths_retries_v1_and_rejects_html() {
    let router = Router::new()
        .route(
            "/proxy/v1/models",
            get(|| async {
                axum::Json(json!({
                    "object": "list",
                    "data": [
                        {"id": "gpt-5.4-mini"},
                        {"id": "claude-haiku-4-5"},
                        {"id": "gemini-2.5-flash"}
                    ]
                }))
            }),
        )
        // 用户未写 /v1：Responses / Chat 在 /proxy/responses 返回 404，自动补 /v1 后命中成功。
        .route(
            "/proxy/v1/responses",
            post(|| async {
                axum::Json(json!({
                    "id": "resp_probe",
                    "object": "response",
                    "status": "completed",
                    "output": []
                }))
            }),
        )
        .route(
            "/proxy/v1/chat/completions",
            post(|| async {
                axum::Json(json!({
                    "id": "chatcmpl_probe",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]
                }))
            }),
        )
        // Anthropic 直接命中 /proxy/v1/messages。
        .route(
            "/proxy/v1/messages",
            post(|| async {
                axum::Json(json!({
                    "id": "msg_probe",
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "ok"}],
                    "stop_reason": "end_turn"
                }))
            }),
        )
        // Gemini 返回 HTML 200 假成功页面，应被判定为不可用。
        .route(
            "/proxy/models/{*rest}",
            post(|| async {
                (
                    StatusCode::OK,
                    [("content-type", "text/html; charset=utf-8")],
                    "<!DOCTYPE html><html><body>Not an API</body></html>",
                )
            }),
        );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let profile = RelayProfile {
        id: "probe-relay".into(),
        name: "探测测试".into(),
        base_url: format!("{origin}/proxy"),
        api_key: "sk-probe".into(),
        enabled: true,
        weight: 1,
        ..RelayProfile::default()
    };

    let results = probe_upstream_protocols(&profile, None).await.unwrap();
    assert_eq!(results.len(), 4);

    let by_proto = |p: RelayProtocol| results.iter().find(|r| r.protocol == p).unwrap();
    assert!(by_proto(RelayProtocol::Responses).supported);
    assert!(
        by_proto(RelayProtocol::Responses)
            .base_url
            .ends_with("/proxy/v1")
    );
    assert!(by_proto(RelayProtocol::ChatCompletions).supported);
    assert!(
        by_proto(RelayProtocol::ChatCompletions)
            .base_url
            .ends_with("/proxy/v1")
    );
    assert!(by_proto(RelayProtocol::Anthropic).supported);
    assert!(!by_proto(RelayProtocol::Gemini).supported);
}

#[tokio::test]
async fn anthropic_inbound_passthrough_and_count_tokens_work_end_to_end() {
    let seen_headers = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let seen_clone = seen_headers.clone();

    let router = Router::new()
        .route(
            "/v1/messages",
            post(
                move |headers: HeaderMap, axum::Json(body): axum::Json<Value>| {
                    let seen_clone = seen_clone.clone();
                    async move {
                        let mut guard = seen_clone.lock().await;
                        if let Some(v) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
                            guard.push(("x-api-key".into(), v.into()));
                        }
                        if let Some(v) = headers.get("anthropic-beta").and_then(|v| v.to_str().ok())
                        {
                            guard.push(("anthropic-beta".into(), v.into()));
                        }
                        axum::Json(json!({
                            "id": "msg_pass_1",
                            "type": "message",
                            "role": "assistant",
                            "model": body["model"],
                            "content": [{"type": "text", "text": "hello from anthropic"}],
                            "stop_reason": "end_turn",
                            "usage": {"input_tokens": 12, "output_tokens": 5}
                        }))
                    }
                },
            ),
        )
        .route(
            "/v1/messages/count_tokens",
            post(|| async { axum::Json(json!({"input_tokens": 42})) }),
        );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "ant".into(),
            name: "Anthropic 渠道".into(),
            base_url: format!("{origin}/v1"),
            api_key: "sk-ant-secret".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "ant".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let client = local_test_client();

    let resp = client
        .post(format!("{proxy_base}/v1/messages"))
        .header("anthropic-version", "2023-06-01")
        .header("anthropic-beta", "prompt-caching-2024-07-31")
        .json(&json!({
            "model": "claude-sonnet-4-6",
            "max_tokens": 128,
            "messages": [{"role": "user", "content": "hi"}]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["content"][0]["text"], "hello from anthropic");

    let count_resp = client
        .post(format!("{proxy_base}/v1/messages/count_tokens"))
        .json(&json!({
            "model": "claude-sonnet-4-6",
            "messages": [{"role": "user", "content": "hi"}]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(count_resp.status().as_u16(), 200);
    assert_eq!(
        count_resp.json::<Value>().await.unwrap()["input_tokens"],
        42
    );

    let captured = seen_headers.lock().await;
    assert!(captured.contains(&("x-api-key".into(), "sk-ant-secret".into())));
    assert!(captured.contains(&("anthropic-beta".into(), "prompt-caching-2024-07-31".into())));

    runtime.shutdown().await;
}

#[tokio::test]
async fn claude_on_responses_inbound_auto_routes_to_anthropic_and_translates_sse() {
    let anthropic_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = anthropic_hits.clone();

    let router = Router::new().route(
        "/v1/messages",
        post(move |axum::Json(body): axum::Json<Value>| {
            let hits_clone = hits_clone.clone();
            async move {
                hits_clone.fetch_add(1, Ordering::SeqCst);
                assert_eq!(body["model"], "claude-opus-4-6");
                // Claude 4.6/4.7/5+ 使用 adaptive 思考 + output_config.effort（而非旧版 enabled + budget_tokens）
                assert_eq!(body["thinking"]["type"], "adaptive");
                assert_eq!(body["output_config"]["effort"], "high");
                let sse = concat!(
                    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"claude-opus-4-6\",\"usage\":{\"input_tokens\":100,\"cache_read_input_tokens\":50}}}\n\n",
                    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"pondering\"}}\n\n",
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig_abc\"}}\n\n",
                    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello Claude!\"}}\n\n",
                    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
                    "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":25}}\n\n",
                    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }
        }),
    );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "multi".into(),
            name: "多协议渠道".into(),
            base_url: origin,
            api_key: "sk-multi".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "multi".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let resp = local_test_client()
        .post(format!("{proxy_base}/v1/responses"))
        .json(&json!({
            "model": "claude-opus-4-6",
            "instructions": "Be concise.",
            "input": [{"role": "user", "content": [{"type": "input_text", "text": "Say hi"}]}],
            "reasoning": {"effort": "high"},
            "stream": true
        }))
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status().as_u16(), 200);
    let sse_text = resp.text().await.unwrap();
    assert_eq!(anthropic_hits.load(Ordering::SeqCst), 1);
    assert!(sse_text.contains("response.created"));
    assert!(sse_text.contains("response.reasoning_summary_text.delta"));
    assert!(sse_text.contains("pondering"));
    assert!(sse_text.contains("sig_abc"));
    assert!(sse_text.contains("response.output_text.delta"));
    assert!(sse_text.contains("Hello Claude!"));
    assert!(sse_text.contains("response.completed"));

    runtime.shutdown().await;
}

#[tokio::test]
async fn responses_to_gemini_4_neon_maps_xhigh_thinking_level_and_streams_sse() {
    let seen_body = Arc::new(Mutex::new(Value::Null));
    let seen_clone = seen_body.clone();

    let router = Router::new().route(
        "/v1beta/models/gemini-4-neon:streamGenerateContent",
        post(move |axum::Json(body): axum::Json<Value>| {
            let seen_clone = seen_clone.clone();
            async move {
                *seen_clone.lock().await = body;
                let sse = concat!(
                    "data: {\"responseId\":\"gem_1\",\"modelVersion\":\"gemini-4-neon\",\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"thought\":true,\"text\":\"deep thought\"},{\"text\":\"neon answer\"}]}}]}\n\n",
                    "data: {\"candidates\":[{\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":20,\"candidatesTokenCount\":10,\"thoughtsTokenCount\":5}}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream")],
                    sse,
                )
            }
        }),
    );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "gem".into(),
            name: "Gemini 渠道".into(),
            base_url: origin,
            api_key: "sk-gem".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "gem".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let resp = local_test_client()
        .post(format!("{proxy_base}/v1/responses"))
        .json(&json!({
            "model": "gemini-4-neon",
            "input": "hello",
            "reasoning": {"effort": "xhigh"},
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let text = resp.text().await.unwrap();
    assert!(text.contains("deep thought"));
    assert!(text.contains("neon answer"));
    assert!(text.contains("response.completed"));

    let req_body = seen_body.lock().await;
    assert_eq!(
        req_body["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        "XHIGH"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn wrong_endpoint_marks_unfit_and_switches_protocol_within_same_request() {
    let chat_hits = Arc::new(AtomicUsize::new(0));
    let responses_hits = Arc::new(AtomicUsize::new(0));
    let chat_c = chat_hits.clone();
    let resp_c = responses_hits.clone();

    let router = Router::new()
        .route(
            "/v1/chat/completions",
            post(move || {
                let chat_c = chat_c.clone();
                async move {
                    chat_c.fetch_add(1, Ordering::SeqCst);
                    (
                        StatusCode::BAD_REQUEST,
                        axum::Json(json!({
                            "error": {
                                "code": "unsupported_api_for_model",
                                "message": "This model is only supported in /v1/responses"
                            }
                        })),
                    )
                }
            }),
        )
        .route(
            "/v1/responses",
            post(move || {
                let resp_c = resp_c.clone();
                async move {
                    resp_c.fetch_add(1, Ordering::SeqCst);
                    axum::Json(json!({
                        "id": "resp_fallback",
                        "object": "response",
                        "status": "completed",
                        "model": "custom-model",
                        "output": [{
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "saved by responses"}]
                        }],
                        "usage": {"input_tokens": 5, "output_tokens": 3}
                    }))
                }
            }),
        );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "relay-1".into(),
            name: "自动降级测试".into(),
            base_url: format!("{origin}/v1"),
            api_key: "sk-1".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "relay-1".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let client = local_test_client();

    // 第一次请求：Chat 入站 -> Chat 上游返回 WrongEndpoint -> 单次请求内自动切 Responses 并翻译回 Chat JSON！
    let first = client
        .post(format!("{proxy_base}/v1/chat/completions"))
        .json(&json!({
            "model": "custom-model",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(first.status().as_u16(), 200);
    let first_json: Value = first.json().await.unwrap();
    assert_eq!(
        first_json["choices"][0]["message"]["content"],
        "saved by responses"
    );
    assert_eq!(chat_hits.load(Ordering::SeqCst), 1);
    assert_eq!(responses_hits.load(Ordering::SeqCst), 1);

    // 第二次请求：Chat 已在 unfit 表中，应直接跳过 Chat，直奔 Responses！
    let second = client
        .post(format!("{proxy_base}/v1/chat/completions"))
        .json(&json!({
            "model": "custom-model",
            "messages": [{"role": "user", "content": "hi again"}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(second.status().as_u16(), 200);
    assert_eq!(chat_hits.load(Ordering::SeqCst), 1);
    assert_eq!(responses_hits.load(Ordering::SeqCst), 2);

    runtime.shutdown().await;
}

#[tokio::test]
async fn aggregate_fails_over_on_503_but_passes_through_429_untouched_and_merges_models() {
    let primary_mode = Arc::new(Mutex::new("fail_503"));
    let primary_hits = Arc::new(AtomicUsize::new(0));
    let backup_hits = Arc::new(AtomicUsize::new(0));

    let pm = primary_mode.clone();
    let ph = primary_hits.clone();
    let primary_router = Router::new()
        .route(
            "/v1/models",
            get(|| async {
                axum::Json(json!({
                    "object": "list",
                    "data": [{"id": "gpt-5.4"}, {"id": "shared-model"}]
                }))
            }),
        )
        .route(
            "/v1/responses",
            post(move || {
                let pm = pm.clone();
                let ph = ph.clone();
                async move {
                    ph.fetch_add(1, Ordering::SeqCst);
                    let mode = *pm.lock().await;
                    if mode == "fail_503" {
                        (
                            StatusCode::SERVICE_UNAVAILABLE,
                            axum::Json(json!({"error": {"message": "无可用渠道"}})),
                        )
                            .into_response()
                    } else {
                        let mut resp: Response = (
                            StatusCode::TOO_MANY_REQUESTS,
                            axum::Json(json!({
                                "error": {"type": "rate_limit_error", "message": "slow down"}
                            })),
                        )
                            .into_response();
                        resp.headers_mut()
                            .insert("retry-after", "17".parse().unwrap());
                        resp
                    }
                }
            }),
        );

    let bh = backup_hits.clone();
    let backup_router = Router::new()
        .route(
            "/v1/models",
            get(|| async {
                axum::Json(json!({
                    "object": "list",
                    "data": [{"id": "shared-model"}, {"id": "claude-opus-4-6"}]
                }))
            }),
        )
        .route(
            "/v1/responses",
            post(move || {
                let bh = bh.clone();
                async move {
                    bh.fetch_add(1, Ordering::SeqCst);
                    axum::Json(json!({
                        "id": "resp_backup",
                        "object": "response",
                        "status": "completed",
                        "model": "gpt-5.4",
                        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "from backup"}]}]
                    }))
                }
            }),
        );

    let (p_origin, _p_task) = spawn_mock_upstream(primary_router).await;
    let (b_origin, _b_task) = spawn_mock_upstream(backup_router).await;

    let settings = BackendSettings {
        relay_profiles: vec![
            RelayProfile {
                id: "p1".into(),
                name: "主渠道".into(),
                base_url: format!("{p_origin}/v1"),
                api_key: "sk-1".into(),
                enabled: true,
                detected_protocols: vec![DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Responses,
                    base_url: format!("{p_origin}/v1"),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(10),
                    message: String::new(),
                }],
                ..RelayProfile::default()
            },
            RelayProfile {
                id: "p2".into(),
                name: "备渠道".into(),
                base_url: format!("{b_origin}/v1"),
                api_key: "sk-2".into(),
                enabled: true,
                detected_protocols: vec![DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Responses,
                    base_url: format!("{b_origin}/v1"),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(10),
                    message: String::new(),
                }],
                ..RelayProfile::default()
            },
        ],
        aggregate_relay_profiles: vec![AggregateRelayProfile {
            id: "agg-1".into(),
            name: "主备聚合".into(),
            strategy: AggregateRelayStrategy::Failover,
            members: vec![
                AggregateRelayMember {
                    relay_id: "p1".into(),
                    weight: 1,
                },
                AggregateRelayMember {
                    relay_id: "p2".into(),
                    weight: 1,
                },
            ],
        }],
        active_aggregate_relay_id: "agg-1".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, gw, runtime) = spawn_test_gateway(settings).await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    // 1) `/v1/models` 合并去重两个成员的模型目录。
    let models_resp: Value = client
        .get(format!("{proxy_base}/v1/models"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ids = models_resp["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, vec!["gpt-5.4", "shared-model", "claude-opus-4-6"]);

    // 2) 主渠道返回 503 无可用渠道 -> 自动故障转移到备渠道成功。
    let failover_resp = client
        .post(format!("{proxy_base}/v1/responses"))
        .json(&json!({"model": "gpt-5.4", "input": "test", "stream": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(failover_resp.status().as_u16(), 200);
    let failover_json: Value = failover_resp.json().await.unwrap();
    assert_eq!(
        failover_json["output"][0]["content"][0]["text"],
        "from backup"
    );
    assert_eq!(backup_hits.load(Ordering::SeqCst), 1);

    // 3) 切回单渠道 p1 并模拟返回 429：必须原样透传 429 与 Retry-After，且后续请求不被本地冷却拦截！
    *primary_mode.lock().await = "rate_429";
    let mut single_settings = gw.settings_store().load().unwrap();
    single_settings.active_aggregate_relay_id.clear();
    single_settings.active_relay_id = "p1".into();
    gw.settings_store().save(&single_settings).unwrap();
    gw.clear_runtime_caches();

    for expected_hits in 2..=3 {
        let rate_resp = client
            .post(format!("{proxy_base}/v1/responses"))
            .json(&json!({"model": "gpt-5.4", "input": "test", "stream": false}))
            .send()
            .await
            .unwrap();
        assert_eq!(rate_resp.status().as_u16(), 429);
        assert_eq!(
            rate_resp
                .headers()
                .get("retry-after")
                .unwrap()
                .to_str()
                .unwrap(),
            "17"
        );
        assert_eq!(primary_hits.load(Ordering::SeqCst), expected_hits);
    }

    runtime.shutdown().await;
}

#[tokio::test]
async fn stale_detected_protocols_are_ignored_after_base_url_change() {
    let old_hits = Arc::new(AtomicUsize::new(0));
    let new_hits = Arc::new(AtomicUsize::new(0));
    let oh = old_hits.clone();
    let nh = new_hits.clone();

    let old_router = Router::new().route(
        "/v1/responses",
        post(move || {
            let oh = oh.clone();
            async move {
                oh.fetch_add(1, Ordering::SeqCst);
                axum::Json(json!({
                    "id": "resp_old",
                    "object": "response",
                    "status": "completed",
                    "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "OLD"}]}]
                }))
            }
        }),
    );
    let new_router = Router::new().route(
        "/v1/responses",
        post(move || {
            let nh = nh.clone();
            async move {
                nh.fetch_add(1, Ordering::SeqCst);
                axum::Json(json!({
                    "id": "resp_new",
                    "object": "response",
                    "status": "completed",
                    "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "NEW"}]}]
                }))
            }
        }),
    );

    let (old_origin, _t1) = spawn_mock_upstream(old_router).await;
    let (new_origin, _t2) = spawn_mock_upstream(new_router).await;

    // 模拟用户改了 base_url 到 new_origin，但配置文件里残留了指向 old_origin 的旧 detected_protocols。
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "edited".into(),
            name: "已改地址渠道".into(),
            base_url: format!("{new_origin}/v1"),
            api_key: "sk-new-secret".into(),
            enabled: true,
            detected_protocols: vec![DetectedProtocolEndpoint {
                protocol: RelayProtocol::Responses,
                base_url: format!("{old_origin}/v1"),
                supported: true,
                status_code: Some(200),
                latency_ms: Some(10),
                message: String::new(),
            }],
            ..RelayProfile::default()
        }],
        active_relay_id: "edited".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let resp = local_test_client()
        .post(format!("{proxy_base}/v1/responses"))
        .json(&json!({"model": "gpt-5.4", "input": "ping", "stream": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["output"][0]["content"][0]["text"], "NEW");
    assert_eq!(old_hits.load(Ordering::SeqCst), 0);
    assert_eq!(new_hits.load(Ordering::SeqCst), 1);

    runtime.shutdown().await;
}

#[tokio::test]
async fn unprobed_chat_only_relay_recovers_from_404_and_gemini_never_sends_authorization() {
    let chat_hits = Arc::new(AtomicUsize::new(0));
    let ch = chat_hits.clone();
    let chat_only_router = Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let ch = ch.clone();
            async move {
                ch.fetch_add(1, Ordering::SeqCst);
                axum::Json(json!({
                    "id": "chat_fb",
                    "model": "gpt-5.4",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok-from-chat"}, "finish_reason": "stop"}]
                }))
            }
        }),
    );
    let (chat_origin, _t1) = spawn_mock_upstream(chat_only_router).await;
    let settings_chat = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "unprobed-chat".into(),
            name: "未探测纯 Chat 中转".into(),
            base_url: format!("{chat_origin}/v1"),
            api_key: "sk-chat".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "unprobed-chat".into(),
        ..BackendSettings::default()
    };
    let (_d1, proxy_chat, _gw1, rt1) = spawn_test_gateway(settings_chat).await;
    let r = local_test_client()
        .post(format!("{proxy_chat}/v1/responses"))
        .json(&json!({"model": "gpt-5.4", "input": "hi", "stream": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 200);
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["output"][0]["content"][0]["text"], "ok-from-chat");
    assert_eq!(chat_hits.load(Ordering::SeqCst), 1);
    rt1.shutdown().await;

    // Gemini 出站只发 `x-goog-api-key`，绝不携带 `Authorization: Bearer`。
    let saw_auth_header = Arc::new(AtomicUsize::new(0));
    let saw_goog_key = Arc::new(AtomicUsize::new(0));
    let sa = saw_auth_header.clone();
    let sg = saw_goog_key.clone();
    let gemini_router = Router::new().route(
        "/v1beta/models/gemini-2.5-flash:generateContent",
        post(move |headers: HeaderMap| {
            let sa = sa.clone();
            let sg = sg.clone();
            async move {
                if headers.contains_key("authorization") {
                    sa.fetch_add(1, Ordering::SeqCst);
                }
                if headers.get("x-goog-api-key").and_then(|v| v.to_str().ok()) == Some("AIza-test")
                {
                    sg.fetch_add(1, Ordering::SeqCst);
                }
                axum::Json(json!({
                    "responseId": "gem_auth_1",
                    "candidates": [{"content": {"role": "model", "parts": [{"text": "gem-ok"}]}, "finishReason": "STOP"}]
                }))
            }
        }),
    );
    let (gem_origin, _t2) = spawn_mock_upstream(gemini_router).await;
    let settings_gem = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "gem-auth".into(),
            name: "Gemini 认证".into(),
            base_url: gem_origin,
            api_key: "AIza-test".into(),
            enabled: true,
            detected_protocols: vec![DetectedProtocolEndpoint {
                protocol: RelayProtocol::Gemini,
                base_url: String::new(),
                supported: true,
                status_code: Some(200),
                latency_ms: Some(5),
                message: String::new(),
            }],
            ..RelayProfile::default()
        }],
        active_relay_id: "gem-auth".into(),
        ..BackendSettings::default()
    };
    let (_d2, proxy_gem, _gw2, rt2) = spawn_test_gateway(settings_gem).await;
    let gr = local_test_client()
        .post(format!("{proxy_gem}/v1/chat/completions"))
        .json(&json!({"model": "gemini-2.5-flash", "messages": [{"role": "user", "content": "hi"}], "stream": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(gr.status().as_u16(), 200);
    assert_eq!(saw_auth_header.load(Ordering::SeqCst), 0);
    assert_eq!(saw_goog_key.load(Ordering::SeqCst), 1);
    rt2.shutdown().await;
}

#[tokio::test]
async fn anthropic_both_auth_refused_auto_falls_back_to_api_key_only_and_caches() {
    let seen_attempts = Arc::new(Mutex::new(Vec::<(bool, bool)>::new()));
    let sa = seen_attempts.clone();

    let router = Router::new().route(
        "/v1/messages",
        post(move |headers: HeaderMap| {
            let sa = sa.clone();
            async move {
                let has_key = headers.contains_key("x-api-key");
                let has_auth = headers.contains_key("authorization");
                sa.lock().await.push((has_key, has_auth));
                if has_key && has_auth {
                    return (
                        StatusCode::UNAUTHORIZED,
                        axum::Json(json!({
                            "type": "error",
                            "error": {
                                "type": "authentication_error",
                                "message": "Cannot use both Authorization header and x-api-key"
                            }
                        })),
                    )
                        .into_response();
                }
                axum::Json(json!({
                    "id": "msg_single_auth",
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "auth-ok"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 5, "output_tokens": 3}
                }))
                .into_response()
            }
        }),
    );

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "strict-ant".into(),
            name: "严格认证 Anthropic 中转".into(),
            base_url: origin,
            api_key: "sk-ant-only".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "strict-ant".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let client = local_test_client();

    // 第 1 次请求：双头被拒 401 -> 自动切换为仅 `x-api-key` 重试成功并缓存。
    let r1 = client
        .post(format!("{proxy_base}/v1/messages"))
        .json(&json!({"model": "claude-sonnet-4-6", "max_tokens": 64, "messages": [{"role": "user", "content": "hi"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 200);

    // 第 2 次请求：命中缓存，首跳即仅发 `x-api-key`，不再触发 401！
    let r2 = client
        .post(format!("{proxy_base}/v1/messages"))
        .json(&json!({"model": "claude-sonnet-4-6", "max_tokens": 64, "messages": [{"role": "user", "content": "again"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 200);

    let attempts = seen_attempts.lock().await;
    assert_eq!(*attempts, vec![(true, true), (true, false), (true, false)]);
    runtime.shutdown().await;
}

#[tokio::test]
async fn inbound_gzip_zstd_double_v1_count_tokens_fallback_and_stream_required_self_heal() {
    use std::io::Write as _;

    let router = Router::new()
        .route(
            "/v1/responses",
            post(|axum::Json(body): axum::Json<Value>| async move {
                // 模拟强制要求 stream=true 的上游（如部分 Codex 中转站）
                if body.get("stream").and_then(Value::as_bool) != Some(true) {
                    return (
                        StatusCode::BAD_REQUEST,
                        axum::Json(json!({
                            "error": {
                                "type": "invalid_request_error",
                                "message": "Stream must be set to true"
                            }
                        })),
                    )
                        .into_response();
                }
                let sse = concat!(
                    "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_sr\",\"status\":\"in_progress\",\"model\":\"gpt-5.4\",\"output\":[]}}\n\n",
                    "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"collected-from-sse\"}\n\n",
                    "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_sr\",\"status\":\"completed\",\"model\":\"gpt-5.4\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"collected-from-sse\"}]}],\"usage\":{\"input_tokens\":10,\"output_tokens\":4}}}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
                    .into_response()
            }),
        )
        .route(
            "/v1/messages",
            post(|| async {
                axum::Json(json!({
                    "id": "msg_double_v1",
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "double-v1-ok"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 3, "output_tokens": 2}
                }))
            }),
        );
    // 故意不注册 `/v1/messages/count_tokens`（返回 404），验证本地估算兜底。

    let (origin, _up) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "combo".into(),
            name: "组合边界测试".into(),
            base_url: format!("{origin}/v1"),
            api_key: "sk-combo".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "combo".into(),
        ..BackendSettings::default()
    };
    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let client = local_test_client();

    // 1) gzip 压缩请求体 + 上游返回 StreamRequired -> 网关解压请求、自动改 stream:true 收集 SSE 后还原 JSON！
    let raw_payload = serde_json::to_vec(&json!({
        "model": "gpt-5.4",
        "input": "hello gzip",
        "stream": false
    }))
    .unwrap();
    let mut gz_encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gz_encoder.write_all(&raw_payload).unwrap();
    let gz_bytes = gz_encoder.finish().unwrap();

    let gz_resp = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("content-type", "application/json")
        .header("content-encoding", "gzip")
        .body(gz_bytes)
        .send()
        .await
        .unwrap();
    assert_eq!(gz_resp.status().as_u16(), 200);
    let gz_json: Value = gz_resp.json().await.unwrap();
    assert_eq!(
        gz_json["output"][0]["content"][0]["text"],
        "collected-from-sse"
    );

    // 2) 非法 zstd 请求体明确返回 JSON 400（不报 500）。
    let bad_zstd = client
        .post(format!("{proxy_base}/v1/responses"))
        .header("content-type", "application/json")
        .header("content-encoding", "zstd")
        .body(vec![0x00, 0x01, 0x02, 0x03])
        .send()
        .await
        .unwrap();
    assert_eq!(bad_zstd.status().as_u16(), 400);

    // 3) `/v1/v1/messages` 双 /v1 容错正常工作。
    let dv1 = client
        .post(format!("{proxy_base}/v1/v1/messages"))
        .json(&json!({"model": "claude-sonnet-4-6", "max_tokens": 32, "messages": [{"role": "user", "content": "hi"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(dv1.status().as_u16(), 200);
    assert_eq!(
        dv1.json::<Value>().await.unwrap()["content"][0]["text"],
        "double-v1-ok"
    );

    // 4) `/v1/messages/count_tokens` 在上游 404 时本地估算返回 200 `{input_tokens}`！
    let ct = client
        .post(format!("{proxy_base}/v1/messages/count_tokens"))
        .json(&json!({
            "model": "claude-sonnet-4-6",
            "system": "You are helpful.",
            "messages": [{"role": "user", "content": "Hello world from Claude Code!"}]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ct.status().as_u16(), 200);
    let ct_json: Value = ct.json().await.unwrap();
    assert!(ct_json["input_tokens"].as_u64().unwrap_or(0) > 0);

    runtime.shutdown().await;
}

#[tokio::test]
async fn aggregate_fails_over_on_401_and_preserves_429_ratelimit_headers() {
    let p1_router = Router::new().route(
        "/v1/messages",
        post(|| async {
            (
                StatusCode::UNAUTHORIZED,
                axum::Json(json!({"error": {"type": "authentication_error", "message": "invalid api key"}})),
            )
        }),
    );
    let p2_router = Router::new().route(
        "/v1/messages",
        post(|| async {
            let mut resp: Response = (
                StatusCode::TOO_MANY_REQUESTS,
                axum::Json(
                    json!({"error": {"type": "rate_limit_error", "message": "too many requests"}}),
                ),
            )
                .into_response();
            resp.headers_mut()
                .insert("retry-after", "23".parse().unwrap());
            resp.headers_mut().insert(
                "anthropic-ratelimit-requests-remaining",
                "0".parse().unwrap(),
            );
            resp
        }),
    );

    let (o1, _t1) = spawn_mock_upstream(p1_router).await;
    let (o2, _t2) = spawn_mock_upstream(p2_router).await;
    let settings = BackendSettings {
        relay_profiles: vec![
            RelayProfile {
                id: "bad-key".into(),
                name: "失效 Key".into(),
                base_url: o1,
                api_key: "sk-dead".into(),
                enabled: true,
                detected_protocols: vec![DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Anthropic,
                    base_url: String::new(),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(5),
                    message: String::new(),
                }],
                ..RelayProfile::default()
            },
            RelayProfile {
                id: "rate-limited".into(),
                name: "限流备渠道".into(),
                base_url: o2,
                api_key: "sk-ok".into(),
                enabled: true,
                detected_protocols: vec![DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Anthropic,
                    base_url: String::new(),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(5),
                    message: String::new(),
                }],
                ..RelayProfile::default()
            },
        ],
        aggregate_relay_profiles: vec![AggregateRelayProfile {
            id: "agg-401".into(),
            name: "401 容灾".into(),
            strategy: AggregateRelayStrategy::Failover,
            members: vec![
                AggregateRelayMember {
                    relay_id: "bad-key".into(),
                    weight: 1,
                },
                AggregateRelayMember {
                    relay_id: "rate-limited".into(),
                    weight: 1,
                },
            ],
        }],
        active_aggregate_relay_id: "agg-401".into(),
        ..BackendSettings::default()
    };

    let (_dir, proxy_base, _gw, runtime) = spawn_test_gateway(settings).await;
    let resp = local_test_client()
        .post(format!("{proxy_base}/v1/messages"))
        .json(&json!({"model": "claude-sonnet-4-6", "max_tokens": 64, "messages": [{"role": "user", "content": "hi"}]}))
        .send()
        .await
        .unwrap();
    // p1 返回 401 -> 聚合自动容灾到 p2 -> p2 返回 429 原样透传并保留 retry-after 与 anthropic-ratelimit-*！
    assert_eq!(resp.status().as_u16(), 429);
    assert_eq!(resp.headers().get("retry-after").unwrap(), "23");
    assert_eq!(
        resp.headers()
            .get("anthropic-ratelimit-requests-remaining")
            .unwrap(),
        "0"
    );
    runtime.shutdown().await;
}

#[test]
fn four_protocol_codec_edge_cases_custom_tools_gemini_schema_anthropic_stream_and_sig_isolation() {
    use elves_core::gateway::anthropic::{
        AnthropicStreamEncoder, encode_request as encode_anthropic_request,
    };
    use elves_core::gateway::chat::ChatStreamDecoder;
    use elves_core::gateway::gemini::encode_request as encode_gemini_request;
    use elves_core::gateway::ir::{
        IrEvent, IrMessage, IrPart, IrRequest, IrRole, IrStopReason, IrSystemBlock, IrTool,
        IrToolResultContent, IrUsage, remember_gemini_thought_signature,
    };
    use elves_core::gateway::responses::{
        ResponsesStreamEncoder, decode_request as decode_responses_request,
        encode_request as encode_responses_request,
    };

    // 1) Codex `custom` (`apply_patch`) 工具跨协议包装与流式还原为 `custom_tool_call` + `response.custom_tool_call_input.done`。
    let custom_req_json = json!({
        "model": "claude-sonnet-4-5",
        "tools": [{"type": "custom", "name": "apply_patch", "description": "Apply a patch"}],
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "edit file"}]},
            {"type": "custom_tool_call", "call_id": "call_p1", "name": "apply_patch", "input": "*** Begin Patch\n*** End Patch"},
            {"type": "custom_tool_call_output", "call_id": "call_p1", "output": "ok"}
        ],
        "reasoning": {"effort": "high"},
        "stream": true
    });
    let ir_custom = decode_responses_request(&custom_req_json).unwrap();
    let custom_names = ir_custom.custom_tool_names();
    assert!(custom_names.contains("apply_patch"));

    let ant_custom = encode_anthropic_request(&ir_custom).unwrap();
    // Claude 4.5 使用 enabled + budget_tokens；apply_patch 展开为 5 个结构化动作工具。
    assert_eq!(ant_custom["thinking"]["type"], "enabled");
    assert!(
        ant_custom["thinking"]["budget_tokens"]
            .as_u64()
            .unwrap_or(0)
            >= 1024
    );
    let ant_tool_names: Vec<&str> = ant_custom["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        ant_tool_names,
        vec![
            "apply_patch_add_file",
            "apply_patch_delete_file",
            "apply_patch_update_file",
            "apply_patch_replace_file",
            "apply_patch_batch"
        ]
    );
    assert_eq!(
        ant_custom["tools"][0]["input_schema"]["required"],
        json!(["path", "content"])
    );

    // 模拟下游回传流式工具调用：ResponsesStreamEncoder 应还原为 custom_tool_call 与 custom_tool_call_input.done
    let mut resp_enc =
        ResponsesStreamEncoder::with_custom_tools("claude-sonnet-4-5".into(), custom_names);
    let mut frames: Vec<Vec<u8>> = Vec::new();
    frames.extend(resp_enc.encode_event(IrEvent::Start {
        id: "msg_1".into(),
        model: "claude-sonnet-4-5".into(),
        usage: None,
    }));
    frames.extend(resp_enc.encode_event(IrEvent::ToolCallStart {
        index: 0,
        id: "call_p2".into(),
        name: "apply_patch".into(),
        thought_signature: None,
    }));
    frames.extend(resp_enc.encode_event(IrEvent::ToolCallArgsDelta {
        index: 0,
        delta: "{\"input\":\"*** Begin Patch\"}".into(),
    }));
    frames.extend(resp_enc.encode_event(IrEvent::Done {
        stop_reason: IrStopReason::ToolUse,
        usage: Some(IrUsage {
            input_tokens: 10,
            output_tokens: 5,
            ..Default::default()
        }),
    }));
    let joined: String = frames
        .iter()
        .map(|b| String::from_utf8_lossy(b).into_owned())
        .collect();
    assert!(joined.contains("response.custom_tool_call_input.done"));
    assert!(joined.contains("\"type\":\"custom_tool_call\""));
    assert!(joined.contains("*** Begin Patch"));

    // 2) `responses::encode_request` 绝不把下游 `elves-sig-v1:` 伪密文发往上游 OpenAI，且仅透传原生 `sealed_responses_content`。
    let sig_req = IrRequest {
        model: "gpt-5.4".into(),
        messages: vec![IrMessage {
            role: IrRole::Assistant,
            parts: vec![
                IrPart::Thinking {
                    text: "local thought".into(),
                    signature: Some("elves-sig-v1:fake_anthropic_blob".into()),
                    redacted_data: None,
                    sealed_responses_content: None,
                },
                IrPart::Thinking {
                    text: "openai summary".into(),
                    signature: None,
                    redacted_data: None,
                    sealed_responses_content: Some("gAAAA_real_openai_encrypted".into()),
                },
                IrPart::Text {
                    text: "answer".into(),
                    cache_control: None,
                },
            ],
        }],
        ..Default::default()
    };
    let encoded_resp = encode_responses_request(&sig_req);
    let encoded_str = encoded_resp.to_string();
    assert!(!encoded_str.contains("elves-sig-v1:"));
    assert!(encoded_str.contains("gAAAA_real_openai_encrypted"));

    // 3) Gemini `$defs`/`$ref` 内联、保留 `properties.default`、`type: ["string","null"]` -> `nullable` 以及 `thoughtSignature` 缓存/兜底！
    remember_gemini_thought_signature("call_cached_1", "sig_from_cache_xyz");
    let gem_ir = IrRequest {
        model: "gemini-3-pro".into(),
        reasoning_effort: Some("medium".into()),
        tools: vec![IrTool {
            tool_type: "function".into(),
            name: "edit_cfg".into(),
            namespace: None,
            description: Some("Edit config".into()),
            parameters: json!({
                "$defs": {
                    "Mode": {"type": "string", "const": "fast"}
                },
                "type": "object",
                "properties": {
                    "default": {"type": ["string", "null"]},
                    "mode": {"$ref": "#/$defs/Mode"}
                },
                "required": ["default", "mode", "nonexistent_field"]
            }),
            strict: None,
            raw: None,
            cache_control: None,
        }],
        messages: vec![
            IrMessage {
                role: IrRole::User,
                parts: vec![IrPart::Text {
                    text: "run tools".into(),
                    cache_control: None,
                }],
            },
            IrMessage {
                role: IrRole::Assistant,
                parts: vec![IrPart::ToolCall {
                    id: "call_cached_1".into(),
                    name: "edit_cfg".into(),
                    arguments: "{\"default\":\"x\",\"mode\":\"fast\"}".into(),
                    thought_signature: None,
                }],
            },
            IrMessage {
                role: IrRole::User,
                parts: vec![IrPart::ToolResult {
                    tool_call_id: "call_cached_1".into(),
                    name: Some("edit_cfg".into()),
                    content: vec![IrToolResultContent::Text("done1".into())],
                    is_error: false,
                    cache_control: None,
                }],
            },
            IrMessage {
                role: IrRole::Assistant,
                parts: vec![IrPart::ToolCall {
                    id: "call_uncached_2".into(),
                    name: "edit_cfg".into(),
                    arguments: "{\"default\":\"y\",\"mode\":\"fast\"}".into(),
                    thought_signature: None,
                }],
            },
            IrMessage {
                role: IrRole::User,
                parts: vec![IrPart::ToolResult {
                    tool_call_id: "call_uncached_2".into(),
                    name: Some("edit_cfg".into()),
                    content: vec![IrToolResultContent::Text("done2".into())],
                    is_error: false,
                    cache_control: None,
                }],
            },
        ],
        ..Default::default()
    };
    let gem_body = encode_gemini_request(&gem_ir);
    // gemini-3-pro 不支持 MEDIUM，应映射为 HIGH
    assert_eq!(
        gem_body["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        "HIGH"
    );
    let params = &gem_body["tools"][0]["functionDeclarations"][0]["parameters"];
    // `properties.default` 键名保留、`type` 大写化为 `STRING`、`nullable: true`、`$ref` 已内联、`required` 剔除不存在键
    assert_eq!(params["properties"]["default"]["type"], "STRING");
    assert_eq!(params["properties"]["default"]["nullable"], true);
    assert_eq!(params["properties"]["mode"]["enum"], json!(["fast"]));
    assert_eq!(params["required"], json!(["default", "mode"]));
    // 第 1 轮 functionCall 命中缓存 thoughtSignature，第 2 轮无缓存回退为 skip_thought_signature_validator
    assert_eq!(
        gem_body["contents"][1]["parts"][0]["thoughtSignature"],
        "sig_from_cache_xyz"
    );
    assert_eq!(
        gem_body["contents"][3]["parts"][0]["thoughtSignature"],
        "skip_thought_signature_validator"
    );

    // 4) Chat 并行交错 tool_calls 经 ChatStreamDecoder + AnthropicStreamEncoder 转 Anthropic SSE：
    //    同一时刻只打开一个 content_block，且 message_delta.usage 携带完整 input_tokens/cache tokens！
    let mut chat_dec = ChatStreamDecoder::default();
    let mut ant_enc = AnthropicStreamEncoder::new("claude-sonnet-4-6".into());
    let chat_chunks = [
        r#"{"id":"c1","model":"gpt-5.4","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"t0","type":"function","function":{"name":"read","arguments":"{\"a\":"}},{"index":1,"id":"t1","type":"function","function":{"name":"write","arguments":"{\"b\":"}}]},"finish_reason":null}]}"#,
        r#"{"id":"c1","model":"gpt-5.4","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"2}"}},{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":null}]}"#,
        r#"{"id":"c1","model":"gpt-5.4","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":120,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":40}}}"#,
    ];
    let mut sse_out: Vec<Vec<u8>> = Vec::new();
    for chunk in chat_chunks {
        let evs = chat_dec.decode_frame(chunk);
        for ev in evs {
            sse_out.extend(ant_enc.encode_event(ev));
        }
    }
    for ev in chat_dec.finish() {
        sse_out.extend(ant_enc.encode_event(ev));
    }
    // 严格校验 Anthropic content_block_start / content_block_stop 交替闭合，无两个块同时处于打开状态！
    let mut open_blocks = 0i32;
    let mut saw_full_delta_usage = false;
    for raw_bytes in &sse_out {
        let raw = String::from_utf8_lossy(raw_bytes);
        for line in raw.lines() {
            let Some(data) = line.strip_prefix("data: ") else {
                continue;
            };
            let Ok(v) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            match v["type"].as_str() {
                Some("content_block_start") => {
                    assert_eq!(open_blocks, 0, "Anthropic SSE 不允许并发打开多个块");
                    open_blocks += 1;
                }
                Some("content_block_stop") => {
                    open_blocks -= 1;
                    assert_eq!(open_blocks, 0);
                }
                Some("message_delta") => {
                    if v["usage"]["input_tokens"] == 80
                        && v["usage"]["cache_read_input_tokens"] == 40
                        && v["usage"]["output_tokens"] == 30
                    {
                        saw_full_delta_usage = true;
                    }
                }
                _ => {}
            }
        }
    }
    assert_eq!(open_blocks, 0);
    assert!(saw_full_delta_usage);

    // 5) Anthropic cache_control 总数上限 <= 4（即使 tools + system + 多条 messages 都带 cache_control）
    let mut cache_ir = IrRequest {
        model: "claude-sonnet-4-6".into(),
        system_blocks: vec![IrSystemBlock {
            text: "sys".into(),
            cache_control: Some(json!({"type": "ephemeral"})),
        }],
        tools: (0..3)
            .map(|i| IrTool {
                tool_type: "function".into(),
                name: format!("tool_{i}"),
                namespace: None,
                description: None,
                parameters: json!({"type": "object", "properties": {}}),
                strict: None,
                raw: None,
                cache_control: Some(json!({"type": "ephemeral"})),
            })
            .collect(),
        messages: (0..4)
            .map(|i| IrMessage {
                role: if i % 2 == 0 {
                    IrRole::User
                } else {
                    IrRole::Assistant
                },
                parts: vec![IrPart::Text {
                    text: format!("msg {i}"),
                    cache_control: Some(json!({"type": "ephemeral"})),
                }],
            })
            .collect(),
        ..Default::default()
    };
    cache_ir.messages.push(IrMessage {
        role: IrRole::User,
        parts: vec![IrPart::Text {
            text: "final".into(),
            cache_control: Some(json!({"type": "ephemeral"})),
        }],
    });
    let cache_body = encode_anthropic_request(&cache_ir).unwrap();
    let cc_count = cache_body.to_string().matches("\"cache_control\"").count();
    assert!(
        cc_count <= 4,
        "Anthropic cache_control 总数不得超过 4，实际={cc_count}"
    );
}

#[test]
fn codex_namespace_collaboration_long_names_tool_search_and_allowed_tools_roundtrip() {
    use elves_core::gateway::anthropic::encode_request as encode_anthropic_request;
    use elves_core::gateway::chat::encode_request as encode_chat_request;
    use elves_core::gateway::gemini::encode_request as encode_gemini_request;
    use elves_core::gateway::ir::{
        IrPart, IrResponse, IrStopReason, IrUsage, ProtocolCodecContext,
    };
    use elves_core::gateway::responses::{
        decode_request as decode_responses_request, encode_response_with_context,
    };

    let long_name = format!("mcp_super_long_tool_name_{}", "x".repeat(55));
    let req_json = json!({
        "model": "claude-sonnet-4-6",
        "tools": [
            {
                "type": "namespace",
                "name": "mcp__alpha",
                "tools": [{"type": "function", "name": "search", "parameters": {"type": "object", "properties": {}}}]
            },
            {
                "type": "namespace",
                "name": "mcp__beta",
                "tools": [{"type": "function", "name": "search", "parameters": {"type": "object", "properties": {}}}]
            },
            {
                "type": "namespace",
                "name": "mcp__editor",
                "tools": [{"type": "custom", "name": "apply_patch", "description": "Edit patch"}]
            },
            {
                "type": "namespace",
                "name": "collaboration",
                "tools": [{
                    "type": "function",
                    "name": "spawn_agent",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "message": {
                                "type": "object",
                                "properties": {"text": {"type": "string"}, "encrypted": {"type": "string"}},
                                "required": ["text", "encrypted"]
                            }
                        }
                    }
                }]
            },
            {"type": "function", "name": long_name, "parameters": {"type": "object", "properties": {}}},
            {"type": "tool_search"}
        ],
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "find and run"}]},
            {"type": "tool_search_call", "call_id": "ts_1", "execution": "client", "arguments": {"query": "extra"}},
            {"type": "tool_search_output", "call_id": "ts_1", "tools": [
                {"type": "function", "name": "dynamic_loaded_tool", "parameters": {"type": "object", "properties": {}}}
            ]}
        ],
        "tool_choice": {
            "type": "allowed_tools",
            "mode": "required",
            "tools": [
                {"type": "function", "namespace": "mcp__beta", "name": "search"},
                {"type": "function", "name": "dynamic_loaded_tool"}
            ]
        },
        "stream": false
    });

    let ir = decode_responses_request(&req_json).unwrap();
    // 1) 校验 collaboration 已剔除 encrypted 属性，长名 <= 64 且无冲突。
    let collab_tool = ir
        .tools
        .iter()
        .find(|t| t.name == "collaboration__spawn_agent")
        .unwrap();
    assert!(
        collab_tool
            .parameters
            .pointer("/properties/message/properties/encrypted")
            .is_none()
    );
    assert!(ir.tools.iter().all(|t| t.name.len() <= 64));

    // 2) `allowed_tools` 在三协议下均严格约束在子集内，不放开全量工具！
    let ant = encode_anthropic_request(&ir).unwrap();
    let ant_tools = ant["tools"].as_array().unwrap();
    assert_eq!(ant_tools.len(), 2);
    assert_eq!(ant["tool_choice"]["type"], "any");
    let chat_val = encode_chat_request(&ir);
    assert_eq!(chat_val["tool_choice"]["type"], "allowed_tools");
    assert_eq!(chat_val["tool_choice"]["allowed_tools"]["mode"], "required");
    let gem_val = encode_gemini_request(&ir);
    assert_eq!(
        gem_val["toolConfig"]["functionCallingConfig"]["mode"],
        "ANY"
    );
    assert_eq!(
        gem_val["toolConfig"]["functionCallingConfig"]["allowedFunctionNames"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // 3) 非法/空 `allowed_tools` 必须拒绝，不能回退到无限制工具集！
    let bad_allowed = json!({
        "model": "claude-sonnet-4-6",
        "tools": [{"type": "function", "name": "read", "parameters": {"type": "object"}}],
        "input": "hi",
        "tool_choice": {"type": "allowed_tools", "mode": "required", "tools": [{"type": "function", "name": "undeclared_tool"}]}
    });
    assert!(decode_responses_request(&bad_allowed).is_err());

    // 4) 响应还原：精确恢复 namespace、长名原名、custom_tool_call、collaboration encrypted_function_args 与 tool_search_call！
    let long_alias = ir
        .tool_catalog
        .resolve_alias(None, &long_name)
        .unwrap()
        .to_string();
    let ctx = ProtocolCodecContext::from_request(&ir, None);
    let resp = IrResponse {
        id: "msg_ns".into(),
        model: "claude-sonnet-4-6".into(),
        parts: vec![
            IrPart::ToolCall {
                id: "c1".into(),
                name: "mcp__beta__search".into(),
                arguments: "{}".into(),
                thought_signature: None,
            },
            IrPart::ToolCall {
                id: "c2".into(),
                name: "mcp__editor__apply_patch".into(),
                arguments: "{\"input\":\"*** Begin Patch\"}".into(),
                thought_signature: None,
            },
            IrPart::ToolCall {
                id: "c3".into(),
                name: "collaboration__spawn_agent".into(),
                arguments: "{\"message\":{\"text\":\"go\"}}".into(),
                thought_signature: None,
            },
            IrPart::ToolCall {
                id: "c4".into(),
                name: long_alias,
                arguments: "{}".into(),
                thought_signature: None,
            },
            IrPart::ToolCall {
                id: "c5".into(),
                name: "tool_search".into(),
                arguments: "{\"query\":\"db\"}".into(),
                thought_signature: None,
            },
        ],
        stop_reason: IrStopReason::ToolUse,
        usage: IrUsage::default(),
    };
    let encoded = encode_response_with_context(&resp, &ctx);
    let out = encoded["output"].as_array().unwrap();
    assert_eq!(out[0]["type"], "function_call");
    assert_eq!(out[0]["namespace"], "mcp__beta");
    assert_eq!(out[0]["name"], "search");

    assert_eq!(out[1]["type"], "custom_tool_call");
    assert_eq!(out[1]["namespace"], "mcp__editor");
    assert_eq!(out[1]["name"], "apply_patch");
    assert_eq!(out[1]["input"], "*** Begin Patch");

    assert_eq!(out[2]["type"], "function_call");
    assert_eq!(out[2]["namespace"], "collaboration");
    assert_eq!(out[2]["name"], "spawn_agent");
    assert_eq!(out[2]["encrypted_function_args"], json!([]));

    assert_eq!(out[3]["name"], long_name);

    assert_eq!(out[4]["type"], "tool_search_call");
    assert_eq!(out[4]["execution"], "client");
    assert_eq!(out[4]["arguments"]["query"], "db");
}

#[test]
fn web_search_all_directions_codex_to_anthropic_chat_and_claude_to_responses() {
    use elves_core::gateway::anthropic::{
        decode_request as decode_anthropic_request, encode_request as encode_anthropic_request,
    };
    use elves_core::gateway::chat::encode_request as encode_chat_request;
    use elves_core::gateway::ir::{
        IrPart, IrResponse, IrStopReason, IrUsage, ProtocolCodecContext,
    };
    use elves_core::gateway::responses::{
        decode_request as decode_responses_request, encode_request as encode_responses_request,
        encode_response_with_context,
    };

    // 1) Codex -> Claude（无 MCP fallback）：映射为原生 `web_search_20250305`，且强制 `tool_choice: web_search` 降级为 `auto`。
    let codex_no_mcp = json!({
        "model": "claude-sonnet-4-6",
        "tools": [{"type": "web_search"}],
        "tool_choice": {"type": "web_search"},
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "latest rust"}]},
            {"type": "web_search_call", "id": "ws_1", "status": "completed"}
        ]
    });
    let ir_no_mcp = decode_responses_request(&codex_no_mcp).unwrap();
    let ant_no_mcp = encode_anthropic_request(&ir_no_mcp).unwrap();
    assert_eq!(ant_no_mcp["tools"][0]["type"], "web_search_20250305");
    assert_eq!(ant_no_mcp["tool_choice"]["type"], "auto");

    // 同一请求发往 Chat（无 MCP fallback）：彻底剥离 `web_search` 与悬空 `tool_choice`，绝不 400！
    let chat_no_mcp = encode_chat_request(&ir_no_mcp);
    assert!(chat_no_mcp.get("tools").is_none());
    assert!(chat_no_mcp.get("tool_choice").is_none());

    // 2) Codex -> Chat（有 Tavily MCP fallback）：保留客户端 `web_search`，响应侧自动改写为 Tavily 调用！
    let codex_with_tavily = json!({
        "model": "gpt-5.4",
        "tools": [
            {"type": "web_search"},
            {
                "type": "namespace",
                "name": "mcp__tavily",
                "tools": [{
                    "type": "function",
                    "name": "tavily_search",
                    "parameters": {"type": "object", "properties": {"query": {"type": "string"}}}
                }]
            }
        ],
        "input": "search rust"
    });
    let ir_tavily = decode_responses_request(&codex_with_tavily).unwrap();
    let chat_tavily = encode_chat_request(&ir_tavily);
    assert!(
        chat_tavily["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["function"]["name"] == "web_search")
    );
    let ctx = ProtocolCodecContext::from_request(&ir_tavily, None);
    let rewritten = encode_response_with_context(
        &IrResponse {
            id: "chat_ws".into(),
            model: "gpt-5.4".into(),
            parts: vec![IrPart::ToolCall {
                id: "call_ws".into(),
                name: "web_search".into(),
                arguments: "{\"query\":\"rust 1.90\"}".into(),
                thought_signature: None,
            }],
            stop_reason: IrStopReason::ToolUse,
            usage: IrUsage::default(),
        },
        &ctx,
    );
    assert_eq!(rewritten["output"][0]["type"], "function_call");
    assert_eq!(rewritten["output"][0]["namespace"], "mcp__tavily");
    assert_eq!(rewritten["output"][0]["name"], "tavily_search");
    assert!(
        rewritten["output"][0]["arguments"]
            .as_str()
            .unwrap()
            .contains("rust 1.90")
    );

    // 3) Claude Code (`web_search_20250305`) -> OpenAI Responses：原生映射为 `{"type": "web_search"}`！
    let claude_in = json!({
        "model": "gpt-5.4",
        "max_tokens": 1024,
        "tools": [{"type": "web_search_20250305", "name": "web_search", "max_uses": 5}],
        "messages": [{"role": "user", "content": "search news"}]
    });
    let ir_claude = decode_anthropic_request(&claude_in).unwrap();
    let resp_out = encode_responses_request(&ir_claude);
    assert_eq!(resp_out["tools"][0]["type"], "web_search");
}

#[test]
fn pdf_documents_all_directions_and_strict_file_id_and_server_state_guards() {
    use elves_core::gateway::anthropic::{
        decode_request as decode_anthropic_request, encode_request as encode_anthropic_request,
    };
    use elves_core::gateway::chat::encode_request as encode_chat_request;
    use elves_core::gateway::gemini::encode_request as encode_gemini_request;
    use elves_core::gateway::responses::{
        decode_request as decode_responses_request, encode_request as encode_responses_request,
    };

    // 1) Codex `input_file` PDF（消息 + 工具结果）-> Anthropic `document` + Gemini `inlineData` + Chat `file`
    let pdf_req = json!({
        "model": "claude-sonnet-4-6",
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "summarize"},
                    {"type": "input_file", "filename": "report.pdf", "file_data": "data:application/pdf;base64,JVBERi0xLjQ="}
                ]
            },
            {"type": "function_call", "call_id": "fc_pdf", "name": "fetch_pdf", "arguments": "{}"},
            {
                "type": "function_call_output",
                "call_id": "fc_pdf",
                "output": [
                    {"type": "input_file", "filename": "tool.pdf", "file_data": "data:application/pdf;base64,JVBERi0xLjU="}
                ]
            }
        ],
        "tools": [{"type": "function", "name": "fetch_pdf", "parameters": {"type": "object"}}]
    });
    let ir = decode_responses_request(&pdf_req).unwrap();
    let ant = encode_anthropic_request(&ir).unwrap();
    assert_eq!(ant["messages"][0]["content"][1]["type"], "document");
    assert_eq!(
        ant["messages"][0]["content"][1]["source"]["media_type"],
        "application/pdf"
    );
    assert_eq!(
        ant["messages"][2]["content"][0]["content"][0]["type"],
        "document"
    );

    let gem = encode_gemini_request(&ir);
    assert_eq!(
        gem["contents"][0]["parts"][1]["inlineData"]["mimeType"],
        "application/pdf"
    );

    let chat_v = encode_chat_request(&ir);
    assert_eq!(chat_v["messages"][0]["content"][1]["type"], "file");

    // 2) Claude Code `document` PDF -> OpenAI Responses `input_file`
    let claude_pdf = json!({
        "model": "gpt-5.4",
        "max_tokens": 512,
        "messages": [{
            "role": "user",
            "content": [{
                "type": "document",
                "title": "spec.pdf",
                "source": {"type": "base64", "media_type": "application/pdf", "data": "JVBERi0xLjQ="}
            }]
        }]
    });
    let ir_c = decode_anthropic_request(&claude_pdf).unwrap();
    let resp_v = encode_responses_request(&ir_c);
    assert_eq!(resp_v["input"][0]["content"][0]["type"], "input_file");
    assert_eq!(resp_v["input"][0]["content"][0]["filename"], "spec.pdf");

    // 3) 跨协议拒绝 `file_id` 图片及未解析 `previous_response_id` / `item_reference`
    assert!(
        decode_responses_request(&json!({
            "model": "claude-sonnet-4-6",
            "input": [{"role": "user", "content": [{"type": "input_image", "file_id": "file-123"}]}]
        }))
        .is_err()
    );
    assert!(
        decode_responses_request(&json!({
            "model": "claude-sonnet-4-6",
            "previous_response_id": "resp_old_1",
            "input": "continue"
        }))
        .is_err()
    );
    assert!(
        decode_responses_request(&json!({
            "model": "claude-sonnet-4-6",
            "input": [{"type": "item_reference", "id": "item_1"}]
        }))
        .is_err()
    );
}

#[test]
fn stream_truncation_pause_turn_premature_eof_chat_split_tool_dialects_and_usage_ttl() {
    use elves_core::gateway::anthropic::{
        AnthropicStreamDecoder, decode_anthropic_usage, encode_request as encode_anthropic_request,
    };
    use elves_core::gateway::chat::{ChatStreamDecoder, encode_request as encode_chat_request};
    use elves_core::gateway::gemini::{
        GeminiStreamDecoder, decode_response as decode_gemini_response,
        encode_request as encode_gemini_request,
    };
    use elves_core::gateway::ir::{IrEvent, IrMessage, IrPart, IrRequest, IrRole, IrStopReason};
    use elves_core::gateway::responses::{
        ResponsesStreamDecoder, ResponsesStreamEncoder, encode_responses_usage,
    };

    // 1) 四协议异常断流（无终态标志提前 EOF）必须返回 IrEvent::Error，绝不伪造 Done！
    let mut ant_eof = AnthropicStreamDecoder::default();
    ant_eof.decode_frame(
        Some("message_start"),
        r#"{"type":"message_start","message":{"id":"m1","model":"claude-sonnet-4-6"}}"#,
    );
    assert!(matches!(
        ant_eof.finish().first(),
        Some(IrEvent::Error { .. })
    ));

    let mut chat_eof = ChatStreamDecoder::default();
    chat_eof.decode_frame(r#"{"id":"c1","model":"m","choices":[{"index":0,"delta":{"content":"half"},"finish_reason":null}]}"#);
    assert!(matches!(
        chat_eof.finish().first(),
        Some(IrEvent::Error { .. })
    ));

    let mut resp_eof = ResponsesStreamDecoder::default();
    resp_eof.decode_frame(
        Some("response.created"),
        r#"{"type":"response.created","response":{"id":"r1","model":"gpt-5.4"}}"#,
    );
    assert!(matches!(
        resp_eof.finish().first(),
        Some(IrEvent::Error { .. })
    ));

    let mut gem_eof = GeminiStreamDecoder::new("gemini-3-pro".into());
    gem_eof
        .decode_frame(r#"{"candidates":[{"content":{"role":"model","parts":[{"text":"half"}]}}]}"#);
    assert!(matches!(
        gem_eof.finish().first(),
        Some(IrEvent::Error { .. })
    ));

    // 2) Anthropic 未闭合工具块遇 `message_stop` 必须报错；`pause_turn` 必须报错！
    let mut ant_unclosed = AnthropicStreamDecoder::default();
    ant_unclosed.decode_frame(Some("content_block_start"), r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"run"}}"#);
    let stop_evs = ant_unclosed.decode_frame(Some("message_stop"), r#"{"type":"message_stop"}"#);
    assert!(matches!(stop_evs.first(), Some(IrEvent::Error { .. })));

    let mut ant_pause = AnthropicStreamDecoder::default();
    ant_pause.decode_frame(
        Some("message_delta"),
        r#"{"type":"message_delta","delta":{"stop_reason":"pause_turn"}}"#,
    );
    let pause_evs = ant_pause.decode_frame(Some("message_stop"), r#"{"type":"message_stop"}"#);
    assert!(
        matches!(pause_evs.first(), Some(IrEvent::Error { code: Some(c), .. }) if c == "pause_turn")
    );

    // 3) Anthropic 多思考块分别在 `content_block_stop` 发 `ThinkingDone`，Responses 编成两个独立 `rs_` item 不拼串！
    let mut ant_multi_think = AnthropicStreamDecoder::default();
    let mut resp_enc = ResponsesStreamEncoder::new("claude-opus-4-6".into());
    let mut sse_all = String::new();
    for (ev, data) in [
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"m2","model":"claude-opus-4-6"}}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"first"}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_ONE"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":0}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"thinking","thinking":""}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"second"}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"signature_delta","signature":"sig_TWO"}}"#,
        ),
        (
            "content_block_stop",
            r#"{"type":"content_block_stop","index":1}"#,
        ),
        (
            "message_delta",
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"}}"#,
        ),
        ("message_stop", r#"{"type":"message_stop"}"#),
    ] {
        for ir_ev in ant_multi_think.decode_frame(Some(ev), data) {
            for b in resp_enc.encode_event(ir_ev) {
                sse_all.push_str(&String::from_utf8_lossy(&b));
            }
        }
    }
    assert!(sse_all.contains("sig_ONE"));
    assert!(sse_all.contains("sig_TWO"));
    assert!(!sse_all.contains("sig_ONEsig_TWO"));

    // 4) Chat 分片工具名（chunk1 只有 id，chunk2 才有 name）+ `<think>` 内联拆分 + 截断 MaxTokens 不发布工具！
    let mut chat_dec = ChatStreamDecoder::default();
    let mut c_evs = Vec::new();
    for chunk in [
        r#"{"id":"c2","model":"deepseek-r1","choices":[{"index":0,"delta":{"content":"<think>hmm</think>hi"},"finish_reason":null}]}"#,
        r#"{"id":"c2","model":"deepseek-r1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_split","type":"function","function":{"name":""}}]},"finish_reason":null}]}"#,
        r#"{"id":"c2","model":"deepseek-r1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"read_file","arguments":"{\"p\":\"a\"}"}}]},"finish_reason":null}]}"#,
        r#"{"id":"c2","model":"deepseek-r1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}"#,
    ] {
        c_evs.extend(chat_dec.decode_frame(chunk));
    }
    c_evs.extend(chat_dec.finish());
    assert!(
        c_evs
            .iter()
            .any(|e| matches!(e, IrEvent::ThinkingDelta(t) if t == "hmm"))
    );
    assert!(
        c_evs
            .iter()
            .any(|e| matches!(e, IrEvent::ToolCallStart { name, .. } if name == "read_file"))
    );

    // 截断 `MaxTokens`：ResponsesStreamEncoder 丢弃工具并将消息状态标为 `incomplete`
    let mut trunc_enc = ResponsesStreamEncoder::new("claude-sonnet-4-6".into());
    let mut trunc_out = String::new();
    for ev in [
        IrEvent::TextDelta("partial".into()),
        IrEvent::ToolCallStart {
            index: 0,
            id: "c_trunc".into(),
            name: "run".into(),
            thought_signature: None,
        },
        IrEvent::ToolCallArgsDelta {
            index: 0,
            delta: "{\"broken".into(),
        },
        IrEvent::Done {
            stop_reason: IrStopReason::MaxTokens,
            usage: None,
        },
    ] {
        for b in trunc_enc.encode_event(ev) {
            trunc_out.push_str(&String::from_utf8_lossy(&b));
        }
    }
    assert!(trunc_out.contains("response.incomplete"));
    assert!(trunc_out.contains("\"status\":\"incomplete\""));

    // 5) Gemini 非流式 `thoughtSignature` 不污染 Anthropic `signature`，且 `gemini-4-carbon` / `gemini-3.1-pro` / `glm-5.2` 参数精准！
    let gem_resp = decode_gemini_response(
        &json!({
            "candidates": [{
                "content": {
                    "role": "model",
                    "parts": [{"thought": true, "text": "t", "thoughtSignature": "gem_sig_only"}]
                },
                "finishReason": "STOP"
            }]
        }),
        "gemini-3-pro",
    )
    .unwrap();
    assert!(matches!(
        &gem_resp.parts[0],
        IrPart::Thinking {
            signature: None,
            ..
        }
    ));

    let carbon_body = encode_gemini_request(&IrRequest {
        model: "gemini-4-carbon".into(),
        reasoning_effort: Some("xhigh".into()),
        messages: vec![IrMessage {
            role: IrRole::User,
            parts: vec![IrPart::Text {
                text: "hi".into(),
                cache_control: None,
            }],
        }],
        ..Default::default()
    });
    assert_eq!(
        carbon_body["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        "HIGH"
    );

    let pro31_body = encode_gemini_request(&IrRequest {
        model: "gemini-3.1-pro".into(),
        reasoning_effort: Some("medium".into()),
        messages: vec![IrMessage {
            role: IrRole::User,
            parts: vec![IrPart::Text {
                text: "hi".into(),
                cache_control: None,
            }],
        }],
        ..Default::default()
    });
    assert_eq!(
        pro31_body["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        "MEDIUM"
    );

    // GLM-5.2 发往 Anthropic 端点按兼容规则发送纯 adaptive（不带 Claude 4.6+ 专属 display）且 xhigh -> max；
    // 发往 Chat 带 thinking.enabled + reasoning_effort: max，且中途 system 转 user！
    let glm_ir = IrRequest {
        model: "glm-5.2".into(),
        reasoning_effort: Some("xhigh".into()),
        messages: vec![
            IrMessage {
                role: IrRole::User,
                parts: vec![IrPart::Text {
                    text: "hi".into(),
                    cache_control: None,
                }],
            },
            IrMessage {
                role: IrRole::System,
                parts: vec![IrPart::Text {
                    text: "mid rule".into(),
                    cache_control: None,
                }],
            },
        ],
        ..Default::default()
    };
    let glm_ant = encode_anthropic_request(&glm_ir).unwrap();
    assert_eq!(glm_ant["thinking"], json!({"type": "adaptive"}));
    assert_eq!(glm_ant["output_config"]["effort"], "max");
    let glm_chat = encode_chat_request(&glm_ir);
    assert_eq!(glm_chat["thinking"]["type"], "enabled");
    assert_eq!(glm_chat["reasoning_effort"], "max");
    assert_eq!(glm_chat["messages"][1]["role"], "user");

    // 6) Anthropic 5m/1h cache + server_tool_use 完整透传至 Responses usage
    let u = decode_anthropic_usage(Some(&json!({
        "input_tokens": 100,
        "output_tokens": 20,
        "cache_read_input_tokens": 50,
        "cache_creation": {
            "ephemeral_5m_input_tokens": 30,
            "ephemeral_1h_input_tokens": 40
        },
        "server_tool_use": {"web_search_requests": 1}
    })));
    let resp_u = encode_responses_usage(&u);
    assert_eq!(resp_u["input_tokens_details"]["cache_write_tokens"], 70);
    assert_eq!(resp_u["cache_ttl"], "mixed");
    assert_eq!(resp_u["server_tool_use"]["web_search_requests"], 1);
}

#[tokio::test]
async fn passthrough_strips_local_signatures_and_anthropic_400_self_heals_signature_and_effort() {
    let seen_openai_bodies = Arc::new(Mutex::new(Vec::<Value>::new()));
    let so = seen_openai_bodies.clone();
    let openai_router = Router::new().route(
        "/v1/responses",
        post(move |axum::Json(body): axum::Json<Value>| {
            let so = so.clone();
            async move {
                so.lock().await.push(body);
                axum::Json(json!({
                    "id": "resp_gpt_clean",
                    "object": "response",
                    "status": "completed",
                    "model": "gpt-5.4",
                    "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "clean"}]}]
                }))
            }
        }),
    );

    let ant_attempts = Arc::new(Mutex::new(Vec::<Value>::new()));
    let aa = ant_attempts.clone();
    let anthropic_router = Router::new().route(
        "/v1/messages",
        post(move |axum::Json(body): axum::Json<Value>| {
            let aa = aa.clone();
            async move {
                aa.lock().await.push(body.clone());
                let has_thinking_block = body["messages"].as_array().is_some_and(|msgs| {
                    msgs.iter().any(|m| {
                        m["content"]
                            .as_array()
                            .is_some_and(|bs| bs.iter().any(|b| b["type"] == "thinking"))
                    })
                });
                if has_thinking_block {
                    return (
                        StatusCode::BAD_REQUEST,
                        axum::Json(json!({
                            "type": "error",
                            "error": {
                                "type": "invalid_request_error",
                                "message": "Invalid signature in thinking block"
                            }
                        })),
                    )
                        .into_response();
                }
                if body
                    .pointer("/output_config/effort")
                    .and_then(Value::as_str)
                    == Some("xhigh")
                {
                    return (
                        StatusCode::BAD_REQUEST,
                        axum::Json(json!({
                            "type": "error",
                            "error": {
                                "type": "invalid_request_error",
                                "message": "Invalid output_config.effort: xhigh is not supported"
                            }
                        })),
                    )
                        .into_response();
                }
                axum::Json(json!({
                    "id": "msg_healed",
                    "type": "message",
                    "role": "assistant",
                    "model": body["model"],
                    "content": [{"type": "text", "text": "healed-ok"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 10, "output_tokens": 5}
                }))
                .into_response()
            }
        }),
    );

    let (o_origin, _t1) = spawn_mock_upstream(openai_router).await;
    let (a_origin, _t2) = spawn_mock_upstream(anthropic_router).await;

    // 1) Responses 透传自动剥离 `elves-sig-v1:` 思考项并将 `gpt-5.4` 越界 `ultra` 钳位回 `xhigh`！
    let settings_o = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "o1".into(),
            name: "OpenAI 透传".into(),
            base_url: format!("{o_origin}/v1"),
            api_key: "sk-o".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "o1".into(),
        ..BackendSettings::default()
    };
    let (_d1, proxy_o, _gw1, rt1) = spawn_test_gateway(settings_o).await;
    let r_o = local_test_client()
        .post(format!("{proxy_o}/v1/responses"))
        .json(&json!({
            "model": "gpt-5.4",
            "reasoning": {"effort": "ultra"},
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
                {"type": "reasoning", "summary": [], "encrypted_content": "elves-sig-v1:{\"signature\":\"stale\"}"},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "prev"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "next"}]}
            ],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_o.status().as_u16(), 200);
    let sent_o = seen_openai_bodies.lock().await;
    assert!(!sent_o[0].to_string().contains("elves-sig-v1:"));
    assert_eq!(sent_o[0]["reasoning"]["effort"], "xhigh");
    rt1.shutdown().await;

    // 2) Anthropic 400 无效签名自动剥离思考重试 + 400 拒绝 `xhigh` 自动降档 `high` 重试并缓存！
    let settings_a = BackendSettings {
        relay_profiles: vec![RelayProfile {
            id: "a1".into(),
            name: "Anthropic 自愈".into(),
            base_url: a_origin,
            api_key: "sk-a".into(),
            enabled: true,
            ..RelayProfile::default()
        }],
        active_relay_id: "a1".into(),
        ..BackendSettings::default()
    };
    let (_d2, proxy_a, _gw2, rt2) = spawn_test_gateway(settings_a).await;
    let client = local_test_client();
    let r_a1 = client
        .post(format!("{proxy_a}/v1/responses"))
        .json(&json!({
            "model": "claude-opus-4-7",
            "reasoning": {"effort": "xhigh"},
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "q1"}]},
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "old"}], "encrypted_content": "elves-sig-v1:{\"text\":\"old\",\"signature\":\"bad_sig\"}"},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "a1"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "q2"}]}
            ],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_a1.status().as_u16(), 200);
    let r_a1_json: Value = r_a1.json().await.unwrap();
    assert_eq!(r_a1_json["output"][0]["content"][0]["text"], "healed-ok");

    // 第 2 次同模型请求应命中缓存直接发 `high`，1 次即成功！
    let r_a2 = client
        .post(format!("{proxy_a}/v1/responses"))
        .json(&json!({
            "model": "claude-opus-4-7",
            "reasoning": {"effort": "xhigh"},
            "input": "q3",
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_a2.status().as_u16(), 200);
    let attempts = ant_attempts.lock().await;
    assert_eq!(attempts.len(), 4); // 第 1 次：坏签名400 -> 剥离后 xhigh 400 -> 降档 high 200；第 2 次：直接 high 200！
    assert_eq!(attempts[3]["output_config"]["effort"], "high");
    rt2.shutdown().await;
}

#[test]
fn apply_patch_five_actions_builtin_tools_and_raw_custom_isolation_across_all_protocols() {
    use elves_core::gateway::anthropic::encode_request as encode_anthropic_request;
    use elves_core::gateway::chat::encode_request as encode_chat_request;
    use elves_core::gateway::gemini::encode_request as encode_gemini_request;
    use elves_core::gateway::ir::{
        IrEvent, IrPart, IrResponse, IrStopReason, IrUsage, ProtocolCodecContext,
    };
    use elves_core::gateway::responses::{
        ResponsesStreamEncoder, decode_request as decode_responses_request,
        encode_response_with_context,
    };

    // 1) 命名空间内 `apply_patch` + 普通 `custom` + 内置代理 `local_shell` + `allowed_tools` 展开
    let req_json = json!({
        "model": "claude-sonnet-4-6",
        "tools": [
            {
                "type": "namespace",
                "name": "codex",
                "description": "Workspace tools",
                "tools": [
                    {"type": "custom", "name": "apply_patch", "description": "Apply structured file patches"},
                    {"type": "custom", "name": "raw_script", "description": "Run raw text"}
                ]
            },
            {"type": "local_shell", "description": "Execute shell"}
        ],
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "edit files"}]},
            {
                "type": "custom_tool_call",
                "id": "ctc_patch_replace_file_call_h1",
                "call_id": "call_h1",
                "namespace": "codex",
                "name": "apply_patch",
                "input": "*** Begin Patch\n*** Add File: src/a.rs\n+fn a() {}\n*** End Patch"
            },
            {"type": "custom_tool_call_output", "call_id": "call_h1", "output": "applied"},
            {
                "type": "custom_tool_call",
                "call_id": "call_h2",
                "namespace": "codex",
                "name": "raw_script",
                "input": "  *** Begin Patch\nnot a patch  "
            },
            {"type": "custom_tool_call_output", "call_id": "call_h2", "output": "ok"}
        ],
        "tool_choice": {
            "type": "allowed_tools",
            "mode": "required",
            "tools": [{"type": "custom", "namespace": "codex", "name": "apply_patch"}]
        },
        "stream": false
    });

    let ir = decode_responses_request(&req_json).unwrap();
    let ant = encode_anthropic_request(&ir).unwrap();
    let ant_tools: Vec<&str> = ant["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        ant_tools,
        vec![
            "codex__apply_patch_add_file",
            "codex__apply_patch_delete_file",
            "codex__apply_patch_update_file",
            "codex__apply_patch_replace_file",
            "codex__apply_patch_batch"
        ]
    );
    assert_eq!(ant["tool_choice"]["type"], "any");
    // 历史 `ctc_patch_replace_file_call_h1` 应精准回放为 `codex__apply_patch_replace_file`，
    // 而普通 `raw_script` 即使输入长得像补丁也绝不被误当成 apply_patch，前后空白完整保留！
    let assistant_uses: Vec<&Value> = ant["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "assistant")
        .flat_map(|m| m["content"].as_array().unwrap().iter())
        .filter(|b| b["type"] == "tool_use")
        .collect();
    assert_eq!(assistant_uses[0]["name"], "codex__apply_patch_replace_file");
    assert_eq!(assistant_uses[0]["input"]["path"], "src/a.rs");
    assert_eq!(assistant_uses[0]["input"]["content"], "fn a() {}");
    assert_eq!(assistant_uses[1]["name"], "codex__raw_script");
    assert_eq!(
        assistant_uses[1]["input"]["input"],
        "  *** Begin Patch\nnot a patch  "
    );

    // Chat 与 Gemini 同步展开 5 个补丁动作、`local_shell` 代理与 `allowed_tools` / `allowedFunctionNames`
    let chat = encode_chat_request(&ir);
    let chat_names: Vec<&str> = chat["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t.pointer("/function/name").and_then(Value::as_str))
        .collect();
    assert!(chat_names.contains(&"codex__apply_patch_update_file"));
    assert!(chat_names.contains(&"local_shell"));
    assert_eq!(
        chat["tool_choice"]["allowed_tools"]["tools"]
            .as_array()
            .unwrap()
            .len(),
        5
    );

    let gem = encode_gemini_request(&ir);
    assert_eq!(
        gem["toolConfig"]["functionCallingConfig"]["allowedFunctionNames"]
            .as_array()
            .unwrap()
            .len(),
        5
    );

    // 显式 `tool_choice: {"type": "custom", "name": "apply_patch"}` 映射到 `_batch`
    let mut forced_req = req_json.clone();
    forced_req["tool_choice"] =
        json!({"type": "custom", "namespace": "codex", "name": "apply_patch"});
    let forced_ir = decode_responses_request(&forced_req).unwrap();
    let forced_ant = encode_anthropic_request(&forced_ir).unwrap();
    assert_eq!(
        forced_ant["tool_choice"]["name"],
        "codex__apply_patch_batch"
    );
    let forced_chat = encode_chat_request(&forced_ir);
    assert_eq!(
        forced_chat["tool_choice"]["function"]["name"],
        "codex__apply_patch_batch"
    );

    // 2) 非流式 + 流式回包重建：update_file（含 move_to & end_of_file）还原为 `custom_tool_call` 与持久化 item_id
    let ctx = ProtocolCodecContext::from_request(&ir, None);
    let update_args = json!({
        "path": "old.rs",
        "move_to": "new.rs",
        "hunks": [{
            "context": "fn demo()",
            "end_of_file": true,
            "lines": [
                {"op": "context", "text": "let a = 1;"},
                {"op": "remove", "text": "old();"},
                {"op": "add", "text": "new();"}
            ]
        }]
    })
    .to_string();
    let resp = IrResponse {
        id: "msg_patch".into(),
        model: "claude-sonnet-4-6".into(),
        parts: vec![IrPart::ToolCall {
            id: "call_u1".into(),
            name: "codex__apply_patch_update_file".into(),
            arguments: update_args.clone(),
            thought_signature: None,
        }],
        stop_reason: IrStopReason::ToolUse,
        usage: IrUsage::default(),
    };
    let encoded = encode_response_with_context(&resp, &ctx);
    let item = &encoded["output"][0];
    assert_eq!(item["type"], "custom_tool_call");
    assert_eq!(item["id"], "ctc_patch_update_file_call_u1");
    assert_eq!(item["namespace"], "codex");
    assert_eq!(item["name"], "apply_patch");
    assert_eq!(
        item["input"],
        "*** Begin Patch\n*** Update File: old.rs\n*** Move to: new.rs\n@@ fn demo()\n let a = 1;\n-old();\n+new();\n*** End of File\n*** End Patch"
    );

    let mut enc = ResponsesStreamEncoder::with_context("claude-sonnet-4-6".into(), ctx);
    let mut sse_bytes = Vec::new();
    for ev in [
        IrEvent::Start {
            id: "msg_p_sse".into(),
            model: "claude-sonnet-4-6".into(),
            usage: None,
        },
        IrEvent::ToolCallStart {
            index: 0,
            id: "call_u2".into(),
            name: "codex__apply_patch_update_file".into(),
            thought_signature: None,
        },
        IrEvent::ToolCallArgsDelta {
            index: 0,
            delta: update_args,
        },
        IrEvent::ToolCallDone { index: 0 },
        IrEvent::Done {
            stop_reason: IrStopReason::ToolUse,
            usage: None,
        },
    ] {
        for chunk in enc.encode_event(ev) {
            sse_bytes.extend_from_slice(&chunk);
        }
    }
    let sse_text = String::from_utf8_lossy(&sse_bytes);
    assert!(sse_text.contains("\"id\":\"ctc_patch_update_file_call_u2\""));
    assert!(sse_text.contains("*** Move to: new.rs"));
    assert!(sse_text.contains("*** End of File"));
}

#[test]
fn special_models_kimi_deepseek_glm_swe_qwen_minimax_stepfun_openrouter_all_directions() {
    use elves_core::gateway::anthropic::encode_request as encode_anthropic_request;
    use elves_core::gateway::chat::{
        decode_request as decode_chat_request, encode_request as encode_chat_request,
    };
    use elves_core::gateway::ir::{
        IrEvent, IrPart, IrResponse, IrStopReason, IrUsage, ProtocolCodecContext,
    };
    use elves_core::gateway::responses::{
        ResponsesStreamEncoder, decode_request as decode_responses_request,
        encode_request as encode_responses_request, encode_response_with_context,
    };

    // 1) Kimi：Chat 保留 xhigh/max 且带 thinking.enabled；显式 none 发 thinking.disabled；
    //    Anthropic 走纯 adaptive + output_config.effort、声明客户端 web_search（绝不发 web_search_20250305）、
    //    仅在当前工具轮次保留无签名 thinking 块！
    for effort in ["xhigh", "max"] {
        let kimi_req = json!({
            "model": "moonshotai/Kimi-K3",
            "reasoning": {"effort": effort},
            "tools": [{"type": "web_search"}, {"type": "tool_search"}],
            "tool_choice": {"type": "web_search"},
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "turn 1"}]},
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "past completed thought"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "done 1"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "turn 2"}]},
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "active tool thought"}]},
                {"type": "function_call", "call_id": "call_ts", "name": "tool_search", "arguments": "{\"query\":\"docs\"}"},
                {"type": "tool_search_output", "call_id": "call_ts", "tools": []}
            ]
        });
        let ir = decode_responses_request(&kimi_req).unwrap();
        let chat = encode_chat_request(&ir);
        assert_eq!(chat["thinking"], json!({"type": "enabled"}));
        assert_eq!(chat["reasoning_effort"], effort);

        let ant = encode_anthropic_request(&ir).unwrap();
        assert_eq!(ant["thinking"], json!({"type": "adaptive"}));
        assert_eq!(ant["output_config"]["effort"], effort);
        assert!(
            ant["tools"]
                .as_array()
                .unwrap()
                .iter()
                .all(|t| t.get("type").and_then(Value::as_str) != Some("web_search_20250305"))
        );
        let ws_tool = ant["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "web_search")
            .expect("Kimi declares client web_search");
        assert_eq!(ws_tool["input_schema"]["required"], json!(["query"]));
        assert_eq!(
            ant["tool_choice"],
            json!({"type": "tool", "name": "web_search"})
        );

        // 已完成轮次的外来无签名思考不回放，当前工具轮次的无签名思考必须保留！
        let ant_str = ant["messages"].to_string();
        assert!(!ant_str.contains("past completed thought"));
        assert!(ant_str.contains("active tool thought"));
    }

    // Kimi 无 MCP 也无 tool_search 时调用客户端 web_search -> 非流式与流式均明确报 `web_search_unavailable`
    let kimi_no_exec = decode_responses_request(&json!({
        "model": "kimi-k3",
        "tools": [{"type": "web_search"}],
        "input": "search rust"
    }))
    .unwrap();
    let kimi_ant_no_exec = encode_anthropic_request(&kimi_no_exec).unwrap();
    assert!(
        kimi_ant_no_exec["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "web_search" && t.get("type").is_none())
    );
    let kimi_ctx = ProtocolCodecContext::from_request(&kimi_no_exec, None);
    let web_call_resp = IrResponse {
        id: "msg_ws_fail".into(),
        model: "kimi-k3".into(),
        parts: vec![IrPart::ToolCall {
            id: "call_ws".into(),
            name: "web_search".into(),
            arguments: "{\"query\":\"rust\"}".into(),
            thought_signature: None,
        }],
        stop_reason: IrStopReason::ToolUse,
        usage: IrUsage::default(),
    };
    let encoded_fail = encode_response_with_context(&web_call_resp, &kimi_ctx);
    assert_eq!(encoded_fail["status"], "failed");
    assert_eq!(encoded_fail["error"]["code"], "web_search_unavailable");

    let mut sse_fail_enc = ResponsesStreamEncoder::with_context("kimi-k3".into(), kimi_ctx);
    let mut sse_fail = String::new();
    for ev in [
        IrEvent::Start {
            id: "msg_ws_sse".into(),
            model: "kimi-k3".into(),
            usage: None,
        },
        IrEvent::ToolCallStart {
            index: 0,
            id: "call_ws2".into(),
            name: "web_search".into(),
            thought_signature: None,
        },
    ] {
        for chunk in sse_fail_enc.encode_event(ev) {
            sse_fail.push_str(&String::from_utf8_lossy(&chunk));
        }
    }
    assert!(sse_fail.contains("response.failed"));
    assert!(sse_fail.contains("web_search_unavailable"));

    // 2) DeepSeek / GLM / SWE 默认档位与钳位
    let ds_default =
        decode_responses_request(&json!({"model": "deepseek-v4-pro", "input": "hi"})).unwrap();
    let ds_ant = encode_anthropic_request(&ds_default).unwrap();
    assert_eq!(ds_ant["thinking"], json!({"type": "adaptive"}));
    assert_eq!(ds_ant["output_config"]["effort"], "max");
    assert_eq!(ds_ant["max_tokens"], 384_000);

    let swe17_default =
        decode_responses_request(&json!({"model": "swe-1.7", "input": "hi"})).unwrap();
    let swe17_ant = encode_anthropic_request(&swe17_default).unwrap();
    assert_eq!(swe17_ant["thinking"], json!({"type": "adaptive"}));
    assert_eq!(swe17_ant["output_config"]["effort"], "medium");

    let swe17_low = decode_responses_request(&json!({
        "model": "swe-1.7",
        "reasoning": {"effort": "low"},
        "input": "hi"
    }))
    .unwrap();
    assert_eq!(
        encode_chat_request(&swe17_low)["reasoning_effort"],
        "medium"
    );
    assert_eq!(
        encode_anthropic_request(&swe17_low).unwrap()["output_config"]["effort"],
        "medium"
    );

    // 3) 全家族 Chat 思考方言与显式关闭 + Chat 入站反向识别
    let kimi_off = encode_chat_request(
        &decode_responses_request(
            &json!({"model": "kimi-k2.5", "reasoning": {"effort": "none"}, "input": "hi"}),
        )
        .unwrap(),
    );
    assert_eq!(kimi_off["thinking"], json!({"type": "disabled"}));
    assert!(kimi_off.get("reasoning_effort").is_none());

    let qwen_on = encode_chat_request(
        &decode_responses_request(&json!({"model": "bailian/qwen3-coder", "reasoning": {"effort": "high"}, "input": "hi"})).unwrap(),
    );
    assert_eq!(qwen_on["enable_thinking"], json!(true));
    assert!(qwen_on.get("reasoning_effort").is_none());
    let qwen_off = encode_chat_request(
        &decode_responses_request(
            &json!({"model": "bailian/qwen3-coder", "reasoning": {"effort": "off"}, "input": "hi"}),
        )
        .unwrap(),
    );
    assert_eq!(qwen_off["enable_thinking"], json!(false));

    let minimax_on = encode_chat_request(
        &decode_responses_request(
            &json!({"model": "minimax-m2", "reasoning": {"effort": "high"}, "input": "hi"}),
        )
        .unwrap(),
    );
    assert_eq!(minimax_on["reasoning_split"], json!(true));
    assert!(minimax_on.get("reasoning_effort").is_none());

    let step_chat = encode_chat_request(
        &decode_responses_request(
            &json!({"model": "step-3.5-flash", "reasoning": {"effort": "high"}, "input": "hi"}),
        )
        .unwrap(),
    );
    assert_eq!(step_chat["reasoning_effort"], "high");

    let or_on = encode_chat_request(
        &decode_responses_request(&json!({"model": "openrouter/deepseek-r1", "reasoning": {"effort": "max"}, "input": "hi"})).unwrap(),
    );
    assert_eq!(or_on["reasoning"], json!({"effort": "xhigh"}));
    let or_off = encode_chat_request(
        &decode_responses_request(&json!({"model": "openrouter/deepseek-r1", "reasoning": {"effort": "none"}, "input": "hi"})).unwrap(),
    );
    assert_eq!(or_off["reasoning"], json!({"effort": "none"}));

    // Chat 入站反向识别 `thinking.disabled` 与 `enable_thinking: true`
    let chat_in_off = decode_chat_request(&json!({
        "model": "kimi-k2.5",
        "thinking": {"type": "disabled"},
        "messages": [{"role": "user", "content": "hi"}]
    }))
    .unwrap();
    assert_eq!(
        encode_anthropic_request(&chat_in_off).unwrap()["thinking"],
        json!({"type": "disabled"})
    );
    let chat_in_qwen = decode_chat_request(&json!({
        "model": "qwen3-coder",
        "enable_thinking": true,
        "messages": [{"role": "user", "content": "hi"}]
    }))
    .unwrap();
    assert_eq!(
        encode_responses_request(&chat_in_qwen)["reasoning"]["effort"],
        "high"
    );
}

#[tokio::test]
async fn deepseek_anthropic_400_replays_on_chat_and_primary_claude_1h_cache_and_positional_sig_strip()
 {
    let seen_paths = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let sp = seen_paths.clone();

    let router = Router::new()
        .route(
            "/v1/messages",
            post({
                let sp = sp.clone();
                move |axum::Json(body): axum::Json<Value>| {
                    let sp = sp.clone();
                    async move {
                        sp.lock().await.push(("/v1/messages".to_string(), body.clone()));
                        let model = body["model"].as_str().unwrap_or_default();
                        if model.contains("deepseek") {
                            return (
                                StatusCode::BAD_REQUEST,
                                axum::Json(json!({
                                    "type": "error",
                                    "error": {
                                        "type": "invalid_request_error",
                                        "message": "The `reasoning_content` in the thinking mode must be passed back to the API."
                                    }
                                })),
                            )
                                .into_response();
                        }
                        let msg2_has_thinking = body["messages"]
                            .as_array()
                            .and_then(|m| m.get(2))
                            .and_then(|m| m["content"].as_array())
                            .is_some_and(|bs| bs.iter().any(|b| b["type"] == "thinking"));
                        if msg2_has_thinking {
                            return (
                                StatusCode::BAD_REQUEST,
                                axum::Json(json!({
                                    "type": "error",
                                    "error": {
                                        "type": "invalid_request_error",
                                        "message": "messages.2.content.0: Invalid signature in thinking block"
                                    }
                                })),
                            )
                                .into_response();
                        }
                        if body.pointer("/output_config/effort").and_then(Value::as_str)
                            == Some("xhigh")
                        {
                            return (
                                StatusCode::BAD_REQUEST,
                                axum::Json(json!({
                                    "type": "error",
                                    "error": {
                                        "type": "invalid_request_error",
                                        "message": "effort 'xhigh' is not supported; valid levels are low, medium"
                                    }
                                })),
                            )
                                .into_response();
                        }
                        (
                            StatusCode::OK,
                            axum::Json(json!({
                                "id": "msg_ok",
                                "type": "message",
                                "role": "assistant",
                                "model": model,
                                "content": [{"type": "text", "text": "claude ok"}],
                                "stop_reason": "end_turn",
                                "usage": {"input_tokens": 10, "output_tokens": 4}
                            })),
                        )
                            .into_response()
                    }
                }
            }),
        )
        .route(
            "/v1/chat/completions",
            post({
                let sp = sp.clone();
                move |axum::Json(body): axum::Json<Value>| {
                    let sp = sp.clone();
                    async move {
                        sp.lock()
                            .await
                            .push(("/v1/chat/completions".to_string(), body.clone()));
                        (
                            StatusCode::OK,
                            axum::Json(json!({
                                "id": "chatcmpl_ds",
                                "object": "chat.completion",
                                "model": body["model"],
                                "choices": [{
                                    "index": 0,
                                    "message": {"role": "assistant", "content": "deepseek chat ok"},
                                    "finish_reason": "stop"
                                }],
                                "usage": {"prompt_tokens": 20, "completion_tokens": 6}
                            })),
                        )
                            .into_response()
                    }
                }
            }),
        );

    let (upstream_base, _handle) = spawn_mock_upstream(router).await;
    let settings = BackendSettings {
        active_relay_id: "relay-mixed".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "relay-mixed".to_string(),
            name: "Mixed Relay".to_string(),
            base_url: upstream_base.clone(),
            api_key: "sk-mixed".to_string(),
            enabled: true,
            detected_protocols: vec![DetectedProtocolEndpoint {
                protocol: RelayProtocol::Anthropic,
                base_url: upstream_base.clone(),
                supported: true,
                status_code: Some(200),
                latency_ms: Some(10),
                message: String::new(),
            }],
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };
    let (_dir, proxy, _gw, rt) = spawn_test_gateway(settings).await;
    let client = local_test_client();

    // 1) DeepSeek 带工具历史经 Anthropic 被拒 `reasoning_content` -> 自动切一次 Chat 回放真实 reasoning_content 并保留 effort
    let ds_resp = client
        .post(format!("{proxy}/v1/responses"))
        .json(&json!({
            "model": "deepseek-reasoner",
            "reasoning": {"effort": "high"},
            "tools": [{"type": "function", "name": "read_file", "parameters": {"type": "object"}}],
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "check"}]},
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "real deepseek thought"}]},
                {"type": "function_call", "call_id": "call_1", "name": "read_file", "arguments": "{}"},
                {"type": "function_call_output", "call_id": "call_1", "output": "content"}
            ],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ds_resp.status().as_u16(), 200);
    let ds_json: Value = ds_resp.json().await.unwrap();
    assert_eq!(
        ds_json["output"][0]["content"][0]["text"],
        "deepseek chat ok"
    );

    // 2) 主智能体 Claude `/root` 设置 1h 缓存，且 `messages.2.content.0` 签名错误仅从 index 2 剥离（保留 messages[0] 前缀思考），
    //    随后 valid levels 报错直接跳至 `medium`！
    let claude_root = client
        .post(format!("{proxy}/v1/messages"))
        .header(
            "x-codex-turn-metadata",
            json!({"agent_name": "/root", "thread_source": "user"}).to_string(),
        )
        .json(&json!({
            "model": "claude-opus-4-7",
            "max_tokens": 1024,
            "thinking": {"type": "adaptive"},
            "output_config": {"effort": "xhigh"},
            "messages": [
                {"role": "assistant", "content": [{"type": "thinking", "thinking": "early valid", "signature": "sig_good"}, {"type": "text", "text": "a1"}]},
                {"role": "user", "content": "u1"},
                {"role": "assistant", "content": [{"type": "thinking", "thinking": "stale", "signature": "sig_bad"}, {"type": "text", "text": "a2"}]},
                {"role": "user", "content": "u2"}
            ],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(claude_root.status().as_u16(), 200);

    // 3) 子智能体 `/root/worker` 不得注入 1h cache_control
    let worker_resp = client
        .post(format!("{proxy}/v1/messages"))
        .header(
            "x-codex-turn-metadata",
            json!({"agent_name": "/root/worker", "thread_source": "user"}).to_string(),
        )
        .json(&json!({
            "model": "claude-opus-4-7",
            "max_tokens": 1024,
            "messages": [{"role": "user", "content": "subtask"}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(worker_resp.status().as_u16(), 200);

    let log = seen_paths.lock().await;
    // 0: DeepSeek Anthropic (400), 1: DeepSeek Chat retry (200),
    // 2: Claude root 1st (sig err), 3: Claude root 2nd (effort err), 4: Claude root 3rd (200),
    // 5: Claude worker (200)
    assert_eq!(log.len(), 6, "log={log:?}");
    assert_eq!(log[0].0, "/v1/messages");
    assert!(
        log[0].1.get("cache_control").is_none(),
        "DeepSeek 不得设 1h cache"
    );
    assert_eq!(log[1].0, "/v1/chat/completions");
    assert_eq!(log[1].1["thinking"], json!({"type": "enabled"}));
    assert_eq!(log[1].1["reasoning_effort"], "high");
    assert_eq!(
        log[1].1["messages"][1]["reasoning_content"],
        "real deepseek thought"
    );

    assert_eq!(
        log[2].1["cache_control"],
        json!({"type": "ephemeral", "ttl": "1h"})
    );
    assert_eq!(log[3].1["messages"][0]["content"][0]["type"], "thinking");
    assert_eq!(
        log[3].1["messages"][0]["content"][0]["signature"],
        "sig_good"
    );
    assert!(
        log[3].1["messages"][2]["content"]
            .as_array()
            .unwrap()
            .iter()
            .all(|b| b["type"] != "thinking")
    );
    assert_eq!(log[4].1["output_config"]["effort"], "medium");
    assert!(log[5].1.get("cache_control").is_none());

    rt.shutdown().await;
}

#[tokio::test]
async fn non_gpt_models_on_responses_inbound_prefer_native_translation_over_relay_responses_shim() {
    let seen = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let s1 = seen.clone();
    let s2 = seen.clone();
    let s3 = seen.clone();

    let router = Router::new()
        .route(
            "/v1/responses",
            post(move |axum::Json(body): axum::Json<Value>| {
                let s1 = s1.clone();
                async move {
                    s1.lock().await.push(("/v1/responses".into(), body.clone()));
                    axum::Json(json!({
                        "id": "resp_gpt",
                        "object": "response",
                        "status": "completed",
                        "model": body["model"],
                        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "from-responses"}]}]
                    }))
                }
            }),
        )
        .route(
            "/v1/messages",
            post(move |axum::Json(body): axum::Json<Value>| {
                let s2 = s2.clone();
                async move {
                    s2.lock().await.push(("/v1/messages".into(), body.clone()));
                    axum::Json(json!({
                        "id": "msg_ant",
                        "type": "message",
                        "role": "assistant",
                        "model": body["model"],
                        "content": [{"type": "text", "text": "from-anthropic"}],
                        "stop_reason": "end_turn",
                        "usage": {"input_tokens": 10, "output_tokens": 5}
                    }))
                }
            }),
        )
        .route(
            "/v1/chat/completions",
            post(move |axum::Json(body): axum::Json<Value>| {
                let s3 = s3.clone();
                async move {
                    s3.lock()
                        .await
                        .push(("/v1/chat/completions".into(), body.clone()));
                    axum::Json(json!({
                        "id": "chat_ok",
                        "object": "chat.completion",
                        "model": body["model"],
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": "from-chat"}, "finish_reason": "stop"}]
                    }))
                }
            }),
        );

    let (origin, _up) = spawn_mock_upstream(router).await;
    // 模拟已通过四协议全探测的多协议中转站（如 CPA）
    let detected = vec![
        DetectedProtocolEndpoint {
            protocol: RelayProtocol::Responses,
            base_url: format!("{origin}/v1"),
            supported: true,
            status_code: Some(200),
            latency_ms: Some(10),
            message: String::new(),
        },
        DetectedProtocolEndpoint {
            protocol: RelayProtocol::ChatCompletions,
            base_url: format!("{origin}/v1"),
            supported: true,
            status_code: Some(200),
            latency_ms: Some(10),
            message: String::new(),
        },
        DetectedProtocolEndpoint {
            protocol: RelayProtocol::Anthropic,
            base_url: origin.clone(),
            supported: true,
            status_code: Some(200),
            latency_ms: Some(10),
            message: String::new(),
        },
        DetectedProtocolEndpoint {
            protocol: RelayProtocol::Gemini,
            base_url: format!("{origin}/v1beta"),
            supported: true,
            status_code: Some(200),
            latency_ms: Some(10),
            message: String::new(),
        },
    ];
    let settings = BackendSettings {
        active_relay_id: "cpa-all4".into(),
        relay_profiles: vec![RelayProfile {
            id: "cpa-all4".into(),
            name: "四协议多模型中转".into(),
            base_url: format!("{origin}/v1"),
            api_key: "sk-all4".into(),
            enabled: true,
            detected_protocols: detected,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };
    let (_dir, proxy, _gw, rt) = spawn_test_gateway(settings).await;
    let client = local_test_client();

    // 1) Kimi on Responses inbound -> 优先走 Anthropic，抑制 web_search 并展开 apply_patch 五动作
    let r_kimi = client
        .post(format!("{proxy}/v1/responses"))
        .json(&json!({
            "model": "kimi-k3.1-pro",
            "reasoning": {"effort": "xhigh"},
            "tools": [
                {"type": "web_search"},
                {"type": "custom", "name": "apply_patch", "description": "patch"}
            ],
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_kimi.status().as_u16(), 200);

    // 2) DeepSeek on Responses inbound -> 优先走 Anthropic，xhigh -> max
    let r_ds = client
        .post(format!("{proxy}/v1/responses"))
        .json(&json!({
            "model": "deepseek-v4.1-flash",
            "reasoning": {"effort": "xhigh"},
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_ds.status().as_u16(), 200);

    // 3) Qwen / OpenRouter on Responses inbound -> 优先走 ChatCompletions
    let r_qwen = client
        .post(format!("{proxy}/v1/responses"))
        .json(&json!({
            "model": "qwen3-coder",
            "reasoning": {"effort": "high"},
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_qwen.status().as_u16(), 200);

    let r_or = client
        .post(format!("{proxy}/v1/responses"))
        .json(&json!({
            "model": "openrouter/deepseek-r1",
            "reasoning": {"effort": "high"},
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_or.status().as_u16(), 200);

    // 4) GPT on Responses inbound -> 保持 Responses 透传
    let r_gpt = client
        .post(format!("{proxy}/v1/responses"))
        .json(&json!({
            "model": "gpt-6.1-sol",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_gpt.status().as_u16(), 200);

    // 5) Kimi on Chat inbound -> 保持 Chat 同协议零损耗透传
    let r_kimi_chat = client
        .post(format!("{proxy}/v1/chat/completions"))
        .json(&json!({
            "model": "kimi-k3.1-pro",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_kimi_chat.status().as_u16(), 200);

    let log = seen.lock().await;
    assert_eq!(log.len(), 6);
    assert_eq!(log[0].0, "/v1/messages");
    assert_eq!(log[0].1["output_config"]["effort"], "xhigh");
    let kimi_tools = log[0].1["tools"].as_array().unwrap();
    assert_eq!(
        kimi_tools.len(),
        6,
        "Kimi 将 web_search 降级为客户端函数工具（非服务端 web_search_20250305）且 apply_patch 展开为 5 个动作工具"
    );
    assert!(
        kimi_tools
            .iter()
            .all(|t| t.get("type").and_then(Value::as_str) != Some("web_search_20250305"))
    );
    assert!(
        kimi_tools
            .iter()
            .any(|t| t["name"] == "apply_patch_add_file")
    );

    assert_eq!(log[1].0, "/v1/messages");
    assert_eq!(log[1].1["output_config"]["effort"], "max");

    assert_eq!(log[2].0, "/v1/chat/completions");
    assert_eq!(log[2].1["enable_thinking"], json!(true));

    assert_eq!(log[3].0, "/v1/chat/completions");
    assert_eq!(log[3].1["reasoning"]["effort"], "high");

    assert_eq!(log[4].0, "/v1/responses");
    assert_eq!(log[5].0, "/v1/chat/completions");

    rt.shutdown().await;
}
