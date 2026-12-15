use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;
use crate::gateway::Gateway;
use crate::gateway::upstream_ws::UpstreamWsConfig;
use crate::proxy_log::ProxyRequestTransport;
use crate::settings::{
    AggregateRelayMember, AggregateRelayProfile, AggregateRelayStrategy, DetectedProtocolEndpoint,
    LayeredCompactionModels, SettingsStore,
};
use axum::extract::DefaultBodyLimit;
use axum::http::{Method, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use futures_util::StreamExt;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

struct MockHttpResponse {
    status: u16,
    content_type: &'static str,
    extra_headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockHttpResponse {
    fn json(status: u16, body: Value) -> Self {
        Self::json_with_headers(status, &[], body)
    }

    fn json_with_headers(status: u16, extra_headers: &[(&str, &str)], body: Value) -> Self {
        Self {
            status,
            content_type: "application/json",
            extra_headers: extra_headers
                .iter()
                .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                .collect(),
            body: serde_json::to_vec(&body).unwrap(),
        }
    }

    fn raw(status: u16, content_type: &'static str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            content_type,
            extra_headers: Vec::new(),
            body: body.into(),
        }
    }
}

async fn bind_local_v1_listener() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    (listener, format!("http://127.0.0.1:{}/v1", addr.port()))
}

impl IntoResponse for MockHttpResponse {
    fn into_response(self) -> Response {
        let mut response = Response::builder()
            .status(self.status)
            .header("content-type", self.content_type)
            .header("connection", "close");
        for (name, value) in self.extra_headers {
            response = response.header(name, value);
        }
        response.body(self.body.into()).unwrap()
    }
}

fn mock_router(
    reply: impl Fn(String, Value) -> Response + Clone + Send + Sync + 'static,
) -> Router {
    Router::new()
        .fallback(move |method: Method, uri: Uri, body: Bytes| async move {
            let path = uri.to_string();
            // 聚合选路后台静默拉取 `/v1/models` 时直接回复空列表，避免抢占测试预置的模型请求响应。
            if method.as_str().eq_ignore_ascii_case("GET") && path.ends_with("/models") {
                return MockHttpResponse::json(200, json!({"object":"list","data":[]}))
                    .into_response();
            }
            reply(path, serde_json::from_slice(&body).unwrap_or(Value::Null))
        })
        .layer(DefaultBodyLimit::disable())
}

async fn spawn_mock_http_upstream(
    responses: Vec<MockHttpResponse>,
) -> (String, oneshot::Receiver<Vec<(String, Value)>>) {
    let (listener, base_url) = bind_local_v1_listener().await;
    let (tx, rx) = oneshot::channel();
    if responses.is_empty() {
        let _ = tx.send(Vec::new());
        return (base_url, rx);
    }

    struct Batch {
        responses: std::vec::IntoIter<MockHttpResponse>,
        captured: Vec<(String, Value)>,
        stop: Option<oneshot::Sender<()>>,
    }
    let (stop, done) = oneshot::channel();
    let batch = Arc::new(Mutex::new(Batch {
        responses: responses.into_iter(),
        captured: Vec::new(),
        stop: Some(stop),
    }));
    let pending = batch.clone();
    let app = mock_router(move |path, body| {
        // 并发到达的请求必须按领取预置响应的顺序记录；最后一条响应发完再交付整批记录。
        let mut batch = pending.lock().unwrap();
        let response = batch.responses.next().expect("意外的额外请求");
        batch.captured.push((path, body));
        if batch.responses.len() == 0 {
            let _ = batch.stop.take().unwrap().send(());
        }
        response.into_response()
    });
    tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = done.await;
            })
            .await
            .unwrap();
        let _ = tx.send(std::mem::take(&mut batch.lock().unwrap().captured));
    });
    (base_url, rx)
}

async fn spawn_mock_responses_upstream(
    responses: Vec<(u16, Value)>,
) -> (String, oneshot::Receiver<Vec<Value>>) {
    let (base_url, raw_rx) = spawn_mock_http_upstream(
        responses
            .into_iter()
            .map(|(status, body)| MockHttpResponse::json(status, body))
            .collect(),
    )
    .await;
    let (tx, rx) = oneshot::channel();
    tokio::spawn(async move {
        if let Ok(items) = raw_rx.await {
            let _ = tx.send(items.into_iter().map(|(_, body)| body).collect());
        }
    });
    (base_url, rx)
}

async fn spawn_mock_counting_upstream(
    resp_json: Value,
) -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let hits = Arc::new(AtomicUsize::new(0));
    let (listener, base_url) = bind_local_v1_listener().await;
    let counter = hits.clone();
    let app = mock_router(move |_, _| {
        counter.fetch_add(1, Ordering::SeqCst);
        ([("connection", "close")], Json(resp_json.clone())).into_response()
    });
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base_url, hits, task)
}

fn new_test_gateway(tag: &str) -> Arc<Gateway> {
    let dir = std::env::temp_dir().join(format!("elves-gw-{tag}-{}", uuid::Uuid::new_v4()));
    Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    )
}

fn test_relay_profile(
    id: &str,
    name: &str,
    base_url: String,
    api_key: &str,
    detected_responses: bool,
) -> RelayProfile {
    let detected_protocols = if detected_responses {
        vec![DetectedProtocolEndpoint {
            protocol: RelayProtocol::Responses,
            base_url: base_url.clone(),
            supported: true,
            status_code: Some(200),
            latency_ms: Some(10),
            message: String::new(),
        }]
    } else {
        Vec::new()
    };
    RelayProfile {
        id: id.to_string(),
        name: name.to_string(),
        base_url,
        api_key: api_key.to_string(),
        enabled: true,
        detected_protocols,
        ..RelayProfile::default()
    }
}

fn single_relay_settings(base_url: String, layered_enabled: bool) -> BackendSettings {
    BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: layered_enabled,
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![test_relay_profile("r1", "Test", base_url, "sk-test", false)],
        ..BackendSettings::default()
    }
}

fn enable_gpt_model_override(settings: &mut BackendSettings, gpt_model: &str) {
    settings.layered_compaction_model_override_enabled = true;
    settings.layered_compaction_model_usage = LayeredCompactionModelUsage::Default;
    settings.layered_compaction_models = LayeredCompactionModels {
        gpt: gpt_model.to_string(),
        ..Default::default()
    };
}

fn aggregate_responses_settings(
    agg_prefix: &str,
    group_name: &str,
    strategy: AggregateRelayStrategy,
    members: &[(&str, &str, String, &str)],
) -> BackendSettings {
    let agg_id = format!("{agg_prefix}-{}", uuid::Uuid::new_v4());
    BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        active_aggregate_relay_id: agg_id.clone(),
        aggregate_relay_profiles: vec![AggregateRelayProfile {
            id: agg_id,
            name: group_name.to_string(),
            strategy,
            members: members
                .iter()
                .map(|(relay_id, _, _, _)| AggregateRelayMember {
                    relay_id: (*relay_id).to_string(),
                    weight: 1,
                })
                .collect(),
        }],
        relay_profiles: members
            .iter()
            .map(|(id, name, url, api_key)| {
                test_relay_profile(id, name, url.clone(), api_key, true)
            })
            .collect(),
        ..BackendSettings::default()
    }
}

fn responses_post_request(body: Value, transport: ProxyRequestTransport) -> InboundGatewayRequest {
    InboundGatewayRequest {
        inbound_protocol: RelayProtocol::Responses,
        responses_operation: ResponsesRequestOperation::Create,
        is_count_tokens: false,
        method: "POST".to_string(),
        path: "/v1/responses".to_string(),
        headers: HeaderMap::from_iter([(
            "x-codex-turn-metadata".parse().unwrap(),
            r#"{"request_kind":"compaction"}"#.parse().unwrap(),
        )]),
        body: Bytes::from(serde_json::to_vec(&body).unwrap()),
        remote_addr: None,
        transport,
    }
}

async fn send_buffered_compaction(
    gateway: &Arc<Gateway>,
    settings: &BackendSettings,
    body: Value,
) -> (u16, Vec<(String, String)>, Value) {
    let resp = gateway
        .handle_model_request_with_settings(
            settings,
            responses_post_request(body, ProxyRequestTransport::Http),
        )
        .await;
    let GatewayResponse::Buffered {
        status,
        headers,
        body,
        ..
    } = resp
    else {
        panic!("expected buffered compaction response");
    };
    (status, headers, serde_json::from_slice(&body).unwrap())
}

async fn dispatch_buffered_compaction(
    gateway: &Arc<Gateway>,
    settings: &BackendSettings,
    body: Value,
) -> (u16, Value, DispatchTrack) {
    let mut track = DispatchTrack::default();
    let resp = gateway
        .dispatch_model_request(
            settings,
            responses_post_request(body, ProxyRequestTransport::Http),
            Some(&mut track),
            RequestDispatchMode::Normal,
        )
        .await;
    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    (status, serde_json::from_slice(&body).unwrap(), track)
}

async fn run_gpt_override_legacy_compaction(tag: &str, base_url: String, gpt_model: &str) -> Value {
    let gateway = new_test_gateway(tag);
    let mut settings = single_relay_settings(base_url, true);
    enable_gpt_model_override(&mut settings, gpt_model);
    let (status, _, out) =
        send_buffered_compaction(&gateway, &settings, legacy_compaction_body("gpt-5.6")).await;
    assert_eq!(status, 200);
    assert_eq!(out["model"], "gpt-5.6");
    out
}

fn responses_completed_message(id: &str, msg_id: &str, model: &str, text: &str) -> Value {
    json!({
        "id": id,
        "object": "response",
        "status": "completed",
        "model": model,
        "output": [{
            "id": msg_id,
            "type": "message",
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "text": text}]
        }]
    })
}

fn has_header(headers: &[(String, String)], name: &str, expected: &str) -> bool {
    headers
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case(name) && v == expected)
}

fn legacy_compaction_body(model: &str) -> Value {
    json!({
        "model": model,
        "stream": false,
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "旧任务背景"}]},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已确认旧背景"}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "最新一轮问题"}]},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "最新一轮答复"}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "You are writing a continuation checkpoint."}]}
        ]
    })
}

fn remote_compaction_v2_body(model: &str, stream: bool) -> Value {
    json!({
        "model": model,
        "stream": stream,
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "请检查压缩协议"}]},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已确认上下文"}]},
            {"type": "compaction_trigger"}
        ]
    })
}

#[tokio::test]
async fn custom_prompt_and_independent_model_override_restore_original_model() {
    let (base_url, rx) = spawn_mock_responses_upstream(vec![(
        200,
        json!({
            "id": "msg_cmp_1",
            "type": "message",
            "role": "assistant",
            "model": "deepseek-v4.1-flash",
            "stop_reason": "end_turn",
            "content": [{"type": "text", "text": "<analysis>check</analysis><summary>精简交接摘要</summary>"}]
        }),
    )])
    .await;

    let gateway = new_test_gateway("cmp");
    let mut settings = single_relay_settings(base_url, true);
    settings.layered_compaction_retain_recent_round_enabled = true;
    settings.layered_compaction_retain_tokens = 24_000;
    settings.layered_compaction_prompt_override = "CUSTOM_HANDOFF_RULES".to_string();
    enable_gpt_model_override(&mut settings, "deepseek-v4.1-flash");

    let (status, _, out) =
        send_buffered_compaction(&gateway, &settings, legacy_compaction_body("gpt-5.6")).await;
    assert_eq!(status, 200);
    assert_eq!(out["model"], "gpt-5.6");
    assert_eq!(out["status"], "completed");
    let output_text = out["output"][0]["content"][0]["text"].as_str().unwrap();
    assert!(output_text.contains("elves-compaction-v3:"));

    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["model"], "deepseek-v4.1-flash");
    assert!(sent[0].to_string().contains("CUSTOM_HANDOFF_RULES"));
}

#[tokio::test]
async fn independent_model_http_error_falls_back_to_original_session_model() {
    let (base_url, rx) = spawn_mock_responses_upstream(vec![
        (404, json!({"error": {"message": "model not found"}})),
        (
            200,
            responses_completed_message(
                "resp_cmp_2",
                "msg_cmp_2",
                "gpt-5.6",
                "<summary>回退原模型生成的摘要</summary>",
            ),
        ),
    ])
    .await;

    let out =
        run_gpt_override_legacy_compaction("cmp-fb", base_url, "non-existent-compact-model").await;
    assert_eq!(
        out["output"][0]["content"][0]["text"],
        "回退原模型生成的摘要"
    );

    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0]["model"], "non-existent-compact-model");
    assert_eq!(sent[1]["model"], "gpt-5.6");
    assert!(
        !sent[1]
            .to_string()
            .contains(layered_compaction::COMPACTION_RETRY_INSTRUCTION)
    );
}

#[tokio::test]
async fn independent_model_429_passes_through_verbatim_with_retry_after_and_does_not_fallback() {
    let (base_url, rx) = spawn_mock_http_upstream(vec![MockHttpResponse::json_with_headers(
        429,
        &[("retry-after", "12"), ("x-request-id", "req_rl_429")],
        json!({"error": {"type": "rate_limit_error", "message": "too many requests"}}),
    )])
    .await;

    let gateway = new_test_gateway("cmp-429");
    let mut settings = single_relay_settings(base_url, true);
    enable_gpt_model_override(&mut settings, "gpt-5.4-mini");

    let (status, headers, err_json) =
        send_buffered_compaction(&gateway, &settings, legacy_compaction_body("gpt-5.6")).await;
    assert_eq!(status, 429);
    assert!(has_header(&headers, "retry-after", "12"));
    assert!(has_header(&headers, "x-request-id", "req_rl_429"));
    assert_eq!(err_json["error"]["message"], "too many requests");

    // 429 必须立即终止，绝不能回退原模型重发第二次请求。
    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].1["model"], "gpt-5.4-mini");
}

#[tokio::test]
async fn upstream_non_2xx_error_passes_through_original_status_instead_of_200() {
    let (base_url, rx) = spawn_mock_http_upstream(vec![MockHttpResponse::json_with_headers(
        401,
        &[("x-request-id", "req_auth_401")],
        json!({"error": {"code": "invalid_api_key", "message": "bad key"}}),
    )])
    .await;

    let gateway = new_test_gateway("cmp-401");
    let mut settings = single_relay_settings(base_url, true);
    settings.relay_profiles[0].api_key = "sk-bad".to_string();

    let (status, headers, err_json) =
        send_buffered_compaction(&gateway, &settings, legacy_compaction_body("gpt-5.6")).await;
    assert_eq!(status, 401);
    assert!(has_header(&headers, "x-request-id", "req_auth_401"));
    assert_eq!(err_json["error"]["code"], "invalid_api_key");
    assert_eq!(rx.await.unwrap().len(), 1);
}

#[tokio::test]
async fn independent_model_fallback_uses_first_attempt_and_preserves_original_model_retry() {
    let (base_url, rx) = spawn_mock_responses_upstream(vec![
        (404, json!({"error": {"message": "model not found"}})),
        (
            200,
            responses_completed_message(
                "resp_cmp_missing_tag",
                "msg_cmp_missing_tag",
                "gpt-5.6",
                "忘记加 summary 标签的草稿",
            ),
        ),
        (
            200,
            responses_completed_message(
                "resp_cmp_retry_ok",
                "msg_cmp_retry_ok",
                "gpt-5.6",
                "<summary>原模型重试后成功摘要</summary>",
            ),
        ),
    ])
    .await;

    let out =
        run_gpt_override_legacy_compaction("cmp-fb-retry", base_url, "non-existent-compact-model")
            .await;
    assert_eq!(
        out["output"][0]["content"][0]["text"],
        "原模型重试后成功摘要"
    );

    let sent = rx.await.unwrap();
    let has_retry_instruction = |req_body: &Value| {
        req_body["input"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| {
                item["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|part| {
                        part["text"].as_str().is_some_and(|text| {
                            text.contains(layered_compaction::COMPACTION_RETRY_INSTRUCTION)
                        })
                    })
            })
    };
    assert_eq!(sent.len(), 3);
    assert_eq!(sent[0]["model"], "non-existent-compact-model");
    assert_eq!(sent[1]["model"], "gpt-5.6");
    assert!(!has_retry_instruction(&sent[1]));
    assert_eq!(sent[2]["model"], "gpt-5.6");
    assert!(has_retry_instruction(&sent[2]));
}

#[tokio::test]
async fn remote_compaction_v2_non_gpt_bridges_when_layered_disabled_and_streams_sse() {
    let (base_url, rx) = spawn_mock_http_upstream(vec![MockHttpResponse::json(
        200,
        json!({
            "id": "msg_anthropic_cmp_1",
            "type": "message",
            "role": "assistant",
            "model": "claude-sonnet-4-6-20260201",
            "stop_reason": "end_turn",
            "content": [{
                "type": "text",
                "text": "<summary>Claude V2 桥接摘要</summary>"
            }],
            "usage": {"input_tokens": 100, "output_tokens": 20}
        }),
    )])
    .await;

    let gateway = new_test_gateway("v2-off");
    // 显式关闭自定义压缩开关，验证非 GPT Remote Compaction V2 仍必须执行桥接摘要且不启用自定义提示词/独立模型/v3 尾部保留。
    let mut settings = single_relay_settings(base_url, false);
    settings.layered_compaction_retain_recent_round_enabled = true;
    settings.layered_compaction_prompt_override = "SHOULD_NOT_BE_USED".to_string();
    settings.layered_compaction_model_override_enabled = true;
    settings.layered_compaction_model_usage = LayeredCompactionModelUsage::Default;
    settings.layered_compaction_models = LayeredCompactionModels {
        claude: "claude-haiku-4-5".to_string(),
        ..Default::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            responses_post_request(
                remote_compaction_v2_body("claude-sonnet-4-6", true),
                ProxyRequestTransport::Ws,
            ),
        )
        .await;

    let GatewayResponse::Stream {
        status,
        content_type,
        headers,
        mut stream,
    } = resp
    else {
        panic!("expected GatewayResponse::Stream for streaming compaction request");
    };
    assert_eq!(status, 200);
    assert!(content_type.contains("text/event-stream"));
    assert!(has_header(&headers, "cache-control", "no-cache"));
    assert!(has_header(&headers, "x-accel-buffering", "no"));

    let mut sse_bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        sse_bytes.extend_from_slice(&chunk.unwrap());
    }
    let sse_text = String::from_utf8_lossy(&sse_bytes);
    assert!(sse_text.contains("response.completed"));
    assert!(sse_text.contains("\"type\":\"compaction\""));
    assert!(sse_text.contains("elves-compaction-v2:Claude V2 桥接摘要"));
    assert!(!sse_text.contains("elves-compaction-v3:"));

    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "/v1/messages");
    assert_eq!(sent[0].1["model"], "claude-sonnet-4-6");
    assert!(!sent[0].1.to_string().contains("SHOULD_NOT_BE_USED"));
}

#[tokio::test]
async fn native_gpt_remote_compaction_v2_degrades_to_bridge_when_responses_fails_to_chat() {
    let (base_url, rx) = spawn_mock_http_upstream(vec![
        MockHttpResponse::json(
            404,
            json!({"error": {"message": "unknown endpoint /v1/responses"}}),
        ),
        MockHttpResponse::json(
            200,
            json!({
                "id": "chatcmpl_v2_deg_1",
                "object": "chat.completion",
                "model": "gpt-5.4-chat-real",
                "choices": [{
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {
                        "role": "assistant",
                        "content": "<summary>降级 Chat 桥接摘要</summary>"
                    }
                }],
                "usage": {"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150}
            }),
        ),
    ])
    .await;

    let gateway = new_test_gateway("v2-deg");
    let settings = single_relay_settings(base_url, false);

    let (status, _, out) = send_buffered_compaction(
        &gateway,
        &settings,
        remote_compaction_v2_body("openai/gpt-5.4", false),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(out["model"], "openai/gpt-5.4");
    assert_eq!(out["output"][0]["type"], "compaction");
    assert!(
        out["output"][0]["encrypted_content"]
            .as_str()
            .unwrap()
            .contains("降级 Chat 桥接摘要")
    );

    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].0, "/v1/responses");
    assert_eq!(sent[1].0, "/v1/chat/completions");
    assert!(!sent[1].1.to_string().contains("compaction_trigger"));
}

#[tokio::test]
async fn independent_model_failure_does_not_advance_failover_and_track_keeps_real_model() {
    let (primary_url, primary_rx) = spawn_mock_http_upstream(vec![MockHttpResponse::json(
        500,
        json!({"error": {"message": "independent model failed on primary"}}),
    )])
    .await;
    let mut backup_resp = responses_completed_message(
        "resp_real_backup",
        "msg_real_backup",
        "gpt-5.4-mini-backup-real",
        "<summary>备用渠道独立模型摘要</summary>",
    );
    backup_resp["usage"] = json!({
        "input_tokens": 200,
        "output_tokens": 50,
        "output_tokens_details": {"reasoning_tokens": 321}
    });
    let (backup_url, backup_rx) =
        spawn_mock_http_upstream(vec![MockHttpResponse::json(200, backup_resp)]).await;

    let gateway = new_test_gateway("cmp-agg");
    let mut settings = aggregate_responses_settings(
        "agg",
        "Failover Group",
        AggregateRelayStrategy::Failover,
        &[
            ("r_primary", "Primary", primary_url, "sk-primary"),
            ("r_backup", "Backup", backup_url.clone(), "sk-backup"),
        ],
    );
    enable_gpt_model_override(&mut settings, "gpt-5.4-mini");

    let (status, out, track) =
        dispatch_buffered_compaction(&gateway, &settings, legacy_compaction_body("gpt-5.6")).await;
    assert_eq!(status, 200);
    // 客户端响应模型名必须还原为会话原模型。
    assert_eq!(out["model"], "gpt-5.6");
    // 观测轨迹记录真实命中的备用渠道、端点、failover 次数以及还原前的真实上游响应模型与思考 token。
    assert_eq!(
        track.upstream.as_ref().map(|u| u.id.as_str()),
        Some("r_backup")
    );
    assert!(
        track
            .endpoint
            .as_deref()
            .is_some_and(|ep| ep.starts_with(&backup_url))
    );
    assert_eq!(
        track.upstream_response_model.as_deref(),
        Some("gpt-5.4-mini-backup-real")
    );
    assert_eq!(track.reasoning_tokens, Some(321));
    assert!(track.fallback_count >= 1);
    // 主渠道仅在独立压缩模型尝试时返回 500，全局聚合组 failover 主指针绝不能因此翻向 r_backup。
    assert_eq!(
        crate::relay_rotation::select_relay_for_probe(&settings)
            .unwrap()
            .id,
        "r_primary"
    );

    let primary_sent = primary_rx.await.unwrap();
    let backup_sent = backup_rx.await.unwrap();
    assert_eq!(primary_sent.len(), 1);
    assert_eq!(primary_sent[0].1["model"], "gpt-5.4-mini");
    assert_eq!(backup_sent.len(), 1);
    assert_eq!(backup_sent[0].1["model"], "gpt-5.4-mini");
}

#[tokio::test]
async fn compaction_collects_unexpected_200_sse_response_without_502() {
    let sse_body = concat!(
        "event: response.created\n",
        "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_sse_ignore_1\",\"model\":\"gpt-5.6-sse-real\"}}\n\n",
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"<summary>忽略非流式参数的 SSE 摘要</summary>\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_sse_ignore_1\",\"status\":\"completed\",\"model\":\"gpt-5.6-sse-real\",\"usage\":{\"input_tokens\":120,\"output_tokens\":30,\"output_tokens_details\":{\"reasoning_tokens\":45}}}}\n\n",
    );
    let (base_url, rx) = spawn_mock_http_upstream(vec![MockHttpResponse::raw(
        200,
        "text/event-stream; charset=utf-8",
        sse_body.as_bytes(),
    )])
    .await;

    let gateway = new_test_gateway("cmp-sse-200");
    let settings = single_relay_settings(base_url, true);

    let (status, out, track) =
        dispatch_buffered_compaction(&gateway, &settings, legacy_compaction_body("gpt-5.6")).await;
    assert_eq!(status, 200);
    assert_eq!(out["model"], "gpt-5.6");
    assert_eq!(out["status"], "completed");
    assert_eq!(
        out["output"][0]["content"][0]["text"],
        "忽略非流式参数的 SSE 摘要"
    );
    assert_eq!(
        track.upstream_response_model.as_deref(),
        Some("gpt-5.6-sse-real")
    );
    assert_eq!(track.reasoning_tokens, Some(45));

    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].1["stream"], json!(false));
}

#[tokio::test]
async fn compaction_anthropic_stream_required_auto_collects_sse_response() {
    let anthropic_sse = concat!(
        "event: message_start\n",
        "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_ant_sse_1\",\"model\":\"claude-sonnet-4-6-20260201\",\"usage\":{\"input_tokens\":80,\"output_tokens\":1}}}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"<summary>Anthropic 流式自愈摘要</summary>\"}}\n\n",
        "event: content_block_stop\n",
        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
        "event: message_delta\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":20}}\n\n",
        "event: message_stop\n",
        "data: {\"type\":\"message_stop\"}\n\n",
    );
    let (base_url, rx) = spawn_mock_http_upstream(vec![
        MockHttpResponse::json(
            400,
            json!({
                "error": {
                    "type": "invalid_request_error",
                    "message": "stream must be set to true"
                }
            }),
        ),
        MockHttpResponse::raw(
            200,
            "text/event-stream; charset=utf-8",
            anthropic_sse.as_bytes(),
        ),
    ])
    .await;

    let gateway = new_test_gateway("cmp-ant-sr");
    let settings = single_relay_settings(base_url, false);

    let (status, _, out) = send_buffered_compaction(
        &gateway,
        &settings,
        remote_compaction_v2_body("claude-sonnet-4-6", false),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(out["model"], "claude-sonnet-4-6");
    assert_eq!(out["output"][0]["type"], "compaction");
    assert!(
        out["output"][0]["encrypted_content"]
            .as_str()
            .unwrap()
            .contains("Anthropic 流式自愈摘要")
    );

    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].0, "/v1/messages");
    assert_eq!(sent[0].1["stream"], json!(false));
    assert_eq!(sent[1].0, "/v1/messages");
    assert_eq!(sent[1].1["stream"], json!(true));
}

#[tokio::test]
async fn round_robin_original_model_compaction_reuses_outer_selected_candidate() {
    let (first_url, first_rx) = spawn_mock_http_upstream(vec![
        MockHttpResponse::json(
            200,
            responses_completed_message(
                "resp_rr_first_1",
                "msg_rr_first_1",
                "gpt-5.6",
                "缺少标签触发原模型同渠道重试",
            ),
        ),
        MockHttpResponse::json(
            200,
            responses_completed_message(
                "resp_rr_first_2",
                "msg_rr_first_2",
                "gpt-5.6",
                "<summary>首渠道复用摘要</summary>",
            ),
        ),
    ])
    .await;
    let (second_url, second_hits, second_task) =
        spawn_mock_counting_upstream(responses_completed_message(
            "resp_rr_second",
            "msg_rr_second",
            "gpt-5.6",
            "<summary>次渠道摘要</summary>",
        ))
        .await;

    let gateway = new_test_gateway("cmp-rr");
    let mut settings = aggregate_responses_settings(
        "agg-rr",
        "RoundRobin Group",
        AggregateRelayStrategy::RequestRoundRobin,
        &[
            ("r_first", "First", first_url, "sk-first"),
            ("r_second", "Second", second_url, "sk-second"),
        ],
    );
    settings.layered_compaction_model_override_enabled = false;

    let (status, out, track) =
        dispatch_buffered_compaction(&gateway, &settings, legacy_compaction_body("gpt-5.6")).await;
    second_task.abort();

    assert_eq!(status, 200);
    assert_eq!(out["output"][0]["content"][0]["text"], "首渠道复用摘要");
    assert_eq!(
        track.upstream.as_ref().map(|u| u.id.as_str()),
        Some("r_first")
    );
    assert_eq!(second_hits.load(Ordering::SeqCst), 0);

    let first_sent = first_rx.await.unwrap();
    assert_eq!(first_sent.len(), 2);
}
