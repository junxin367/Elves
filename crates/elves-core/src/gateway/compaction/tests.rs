use super::*;
use crate::gateway::Gateway;
use crate::gateway::upstream_ws::UpstreamWsConfig;
use crate::proxy_log::ProxyRequestTransport;
use crate::settings::{
    AggregateRelayMember, AggregateRelayProfile, AggregateRelayStrategy, DetectedProtocolEndpoint,
    LayeredCompactionModels, SettingsStore,
};
use futures_util::StreamExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

async fn spawn_mock_http_upstream(
    responses: Vec<(u16, Vec<(String, String)>, Value)>,
) -> (String, oneshot::Receiver<Vec<(String, Value)>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = oneshot::channel();
    tokio::spawn(async move {
        let mut captured = Vec::new();
        for (status, extra_headers, resp_json) in responses {
            let (mut stream, request_path, body) = loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end = loop {
                    let n = stream.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break buf.len();
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..header_end]);
                let mut first_line_parts =
                    head.lines().next().unwrap_or_default().split_whitespace();
                let method = first_line_parts.next().unwrap_or_default().to_string();
                let request_path = first_line_parts.next().unwrap_or_default().to_string();
                let content_len = head
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while buf.len().saturating_sub(header_end) < content_len {
                    let n = stream.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                }
                // 聚合选路后台静默拉取 `/v1/models` 时直接回复空列表，避免抢占测试预置的模型请求响应。
                if method.eq_ignore_ascii_case("GET") && request_path.ends_with("/models") {
                    let empty_models = br#"{"object":"list","data":[]}"#;
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        empty_models.len()
                    );
                    let _ = stream.write_all(reply.as_bytes()).await;
                    let _ = stream.write_all(empty_models).await;
                    let _ = stream.shutdown().await;
                    continue;
                }
                let body = buf[header_end..buf.len().min(header_end + content_len)].to_vec();
                break (stream, request_path, body);
            };
            captured.push((
                request_path,
                serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null),
            ));

            let resp_body = serde_json::to_vec(&resp_json).unwrap();
            let reason = match status {
                200 => "OK",
                400 => "Bad Request",
                401 => "Unauthorized",
                404 => "Not Found",
                429 => "Too Many Requests",
                500 => "Internal Server Error",
                _ => "Error",
            };
            let mut reply = format!(
                "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n",
                resp_body.len()
            );
            for (name, val) in extra_headers {
                reply.push_str(&format!("{name}: {val}\r\n"));
            }
            reply.push_str("\r\n");
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.write_all(&resp_body).await;
            let _ = stream.shutdown().await;
        }
        let _ = tx.send(captured);
    });
    (format!("http://127.0.0.1:{}/v1", addr.port()), rx)
}

async fn spawn_mock_responses_upstream(
    responses: Vec<(u16, Value)>,
) -> (String, oneshot::Receiver<Vec<Value>>) {
    let (base_url, raw_rx) = spawn_mock_http_upstream(
        responses
            .into_iter()
            .map(|(status, body)| (status, Vec::new(), body))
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

fn legacy_compaction_body(model: &str) -> Value {
    json!({
        "model": model,
        "stream": false,
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "旧任务背景"}]},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已确认旧背景"}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "最新一轮问题"}]},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "最新一轮答复"}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": format!("{}. Please summarize.", layered_compaction::COMPACTION_PROMPT_PREFIX)}]}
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
            "id": "resp_cmp_1",
            "object": "response",
            "status": "completed",
            "model": "gpt-5.4-mini",
            "output": [{
                "id": "msg_cmp_1",
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "<analysis>check</analysis><summary>精简交接摘要</summary>"}]
            }]
        }),
    )])
    .await;

    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        layered_compaction_retain_recent_round_enabled: true,
        layered_compaction_retain_tokens: 24_000,
        layered_compaction_prompt_override: "CUSTOM_HANDOFF_RULES".to_string(),
        layered_compaction_model_override_enabled: true,
        layered_compaction_model_usage: LayeredCompactionModelUsage::Default,
        layered_compaction_models: LayeredCompactionModels {
            gpt: "gpt-5.4-mini".to_string(),
            ..Default::default()
        },
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-test".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap()),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
        )
        .await;

    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    assert_eq!(status, 200);
    let out: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(out["model"], "gpt-5.6");
    assert_eq!(out["status"], "completed");
    let output_text = out["output"][0]["content"][0]["text"].as_str().unwrap();
    assert!(output_text.contains("elves-compaction-v3:"));

    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["model"], "gpt-5.4-mini");
    assert!(sent[0].to_string().contains("CUSTOM_HANDOFF_RULES"));
}

#[tokio::test]
async fn independent_model_http_error_falls_back_to_original_session_model() {
    let (base_url, rx) = spawn_mock_responses_upstream(vec![
        (404, json!({"error": {"message": "model not found"}})),
        (
            200,
            json!({
                "id": "resp_cmp_2",
                "object": "response",
                "status": "completed",
                "model": "gpt-5.6",
                "output": [{
                    "id": "msg_cmp_2",
                    "type": "message",
                    "status": "completed",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "<summary>回退原模型生成的摘要</summary>"}]
                }]
            }),
        ),
    ])
    .await;

    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-fb-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        layered_compaction_model_override_enabled: true,
        layered_compaction_model_usage: LayeredCompactionModelUsage::Default,
        layered_compaction_models: LayeredCompactionModels {
            gpt: "non-existent-compact-model".to_string(),
            ..Default::default()
        },
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-test".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap()),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
        )
        .await;

    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    assert_eq!(status, 200);
    let out: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(out["model"], "gpt-5.6");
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
    let (base_url, rx) = spawn_mock_http_upstream(vec![(
        429,
        vec![
            ("retry-after".to_string(), "12".to_string()),
            ("x-request-id".to_string(), "req_rl_429".to_string()),
        ],
        json!({"error": {"type": "rate_limit_error", "message": "too many requests"}}),
    )])
    .await;

    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-429-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        layered_compaction_model_override_enabled: true,
        layered_compaction_model_usage: LayeredCompactionModelUsage::Default,
        layered_compaction_models: LayeredCompactionModels {
            gpt: "gpt-5.4-mini".to_string(),
            ..Default::default()
        },
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-test".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap()),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
        )
        .await;

    let GatewayResponse::Buffered {
        status,
        headers,
        body,
        ..
    } = resp
    else {
        panic!("expected buffered 429 passthrough");
    };
    assert_eq!(status, 429);
    assert!(
        headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("retry-after") && v == "12")
    );
    assert!(
        headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-request-id") && v == "req_rl_429")
    );
    let err_json: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(err_json["error"]["message"], "too many requests");

    // 429 必须立即终止，绝不能回退原模型重发第二次请求。
    let sent = rx.await.unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].1["model"], "gpt-5.4-mini");
}

#[tokio::test]
async fn upstream_non_2xx_error_passes_through_original_status_instead_of_200() {
    let (base_url, rx) = spawn_mock_http_upstream(vec![(
        401,
        vec![("x-request-id".to_string(), "req_auth_401".to_string())],
        json!({"error": {"code": "invalid_api_key", "message": "bad key"}}),
    )])
    .await;

    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-401-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-bad".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap()),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
        )
        .await;

    let GatewayResponse::Buffered {
        status,
        headers,
        body,
        ..
    } = resp
    else {
        panic!("expected buffered 401 passthrough");
    };
    assert_eq!(status, 401);
    assert!(
        headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-request-id") && v == "req_auth_401")
    );
    let err_json: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(err_json["error"]["code"], "invalid_api_key");
    assert_eq!(rx.await.unwrap().len(), 1);
}

#[tokio::test]
async fn independent_model_fallback_uses_first_attempt_and_preserves_original_model_retry() {
    let (base_url, rx) = spawn_mock_responses_upstream(vec![
        (404, json!({"error": {"message": "model not found"}})),
        (
            200,
            json!({
                "id": "resp_cmp_missing_tag",
                "object": "response",
                "status": "completed",
                "model": "gpt-5.6",
                "output": [{
                    "id": "msg_cmp_missing_tag",
                    "type": "message",
                    "status": "completed",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "忘记加 summary 标签的草稿"}]
                }]
            }),
        ),
        (
            200,
            json!({
                "id": "resp_cmp_retry_ok",
                "object": "response",
                "status": "completed",
                "model": "gpt-5.6",
                "output": [{
                    "id": "msg_cmp_retry_ok",
                    "type": "message",
                    "status": "completed",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "<summary>原模型重试后成功摘要</summary>"}]
                }]
            }),
        ),
    ])
    .await;

    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-fb-retry-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        layered_compaction_model_override_enabled: true,
        layered_compaction_model_usage: LayeredCompactionModelUsage::Default,
        layered_compaction_models: LayeredCompactionModels {
            gpt: "non-existent-compact-model".to_string(),
            ..Default::default()
        },
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-test".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap()),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
        )
        .await;

    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    assert_eq!(status, 200);
    let out: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(out["model"], "gpt-5.6");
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
    let (base_url, rx) = spawn_mock_http_upstream(vec![(
        200,
        Vec::new(),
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

    let dir = std::env::temp_dir().join(format!("elves-gw-v2-off-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        // 显式关闭自定义压缩开关，验证非 GPT Remote Compaction V2 仍必须执行桥接摘要且不启用自定义提示词/独立模型/v3 尾部保留。
        layered_compaction_enabled: false,
        layered_compaction_retain_recent_round_enabled: true,
        layered_compaction_prompt_override: "SHOULD_NOT_BE_USED".to_string(),
        layered_compaction_model_override_enabled: true,
        layered_compaction_model_usage: LayeredCompactionModelUsage::Default,
        layered_compaction_models: LayeredCompactionModels {
            claude: "claude-haiku-4-5".to_string(),
            ..Default::default()
        },
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-test".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(
                    serde_json::to_vec(&remote_compaction_v2_body("claude-sonnet-4-6", true))
                        .unwrap(),
                ),
                remote_addr: None,
                transport: ProxyRequestTransport::Ws,
            },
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
    assert!(
        headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v == "no-cache")
    );
    assert!(
        headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-accel-buffering") && v == "no")
    );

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
        (
            404,
            Vec::new(),
            json!({"error": {"message": "unknown endpoint /v1/responses"}}),
        ),
        (
            200,
            Vec::new(),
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

    let dir = std::env::temp_dir().join(format!("elves-gw-v2-deg-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: false,
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-test".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(
                    serde_json::to_vec(&remote_compaction_v2_body("openai/gpt-5.4", false))
                        .unwrap(),
                ),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
        )
        .await;

    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    assert_eq!(status, 200);
    let out: Value = serde_json::from_slice(&body).unwrap();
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
    let (primary_url, primary_rx) = spawn_mock_http_upstream(vec![(
        500,
        Vec::new(),
        json!({"error": {"message": "independent model failed on primary"}}),
    )])
    .await;
    let (backup_url, backup_rx) = spawn_mock_http_upstream(vec![(
        200,
        Vec::new(),
        json!({
            "id": "resp_real_backup",
            "object": "response",
            "status": "completed",
            "model": "gpt-5.4-mini-backup-real",
            "usage": {
                "input_tokens": 200,
                "output_tokens": 50,
                "output_tokens_details": {"reasoning_tokens": 321}
            },
            "output": [{
                "id": "msg_real_backup",
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "<summary>备用渠道独立模型摘要</summary>"}]
            }]
        }),
    )])
    .await;

    let agg_id = format!("agg-{}", uuid::Uuid::new_v4());
    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-agg-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        layered_compaction_model_override_enabled: true,
        layered_compaction_model_usage: LayeredCompactionModelUsage::Default,
        layered_compaction_models: LayeredCompactionModels {
            gpt: "gpt-5.4-mini".to_string(),
            ..Default::default()
        },
        active_aggregate_relay_id: agg_id.clone(),
        aggregate_relay_profiles: vec![AggregateRelayProfile {
            id: agg_id,
            name: "Failover Group".to_string(),
            strategy: AggregateRelayStrategy::Failover,
            members: vec![
                AggregateRelayMember {
                    relay_id: "r_primary".to_string(),
                    weight: 1,
                },
                AggregateRelayMember {
                    relay_id: "r_backup".to_string(),
                    weight: 1,
                },
            ],
        }],
        relay_profiles: vec![
            RelayProfile {
                id: "r_primary".to_string(),
                name: "Primary".to_string(),
                base_url: primary_url.clone(),
                api_key: "sk-primary".to_string(),
                enabled: true,
                detected_protocols: vec![DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Responses,
                    base_url: primary_url.clone(),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(10),
                    message: String::new(),
                }],
                ..RelayProfile::default()
            },
            RelayProfile {
                id: "r_backup".to_string(),
                name: "Backup".to_string(),
                base_url: backup_url.clone(),
                api_key: "sk-backup".to_string(),
                enabled: true,
                detected_protocols: vec![DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Responses,
                    base_url: backup_url.clone(),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(10),
                    message: String::new(),
                }],
                ..RelayProfile::default()
            },
        ],
        ..BackendSettings::default()
    };

    let mut track = DispatchTrack::default();
    let resp = gateway
        .dispatch_model_request(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap()),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
            Some(&mut track),
            RequestDispatchMode::Normal,
        )
        .await;

    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    assert_eq!(status, 200);
    let out: Value = serde_json::from_slice(&body).unwrap();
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

async fn spawn_mock_raw_http_upstream(
    responses: Vec<(u16, &'static str, Vec<u8>)>,
) -> (String, oneshot::Receiver<Vec<(String, Value)>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = oneshot::channel();
    tokio::spawn(async move {
        let mut captured = Vec::new();
        for (status, content_type, resp_body) in responses {
            let (mut stream, request_path, body) = loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end = loop {
                    let n = stream.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break buf.len();
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..header_end]);
                let mut first_line_parts =
                    head.lines().next().unwrap_or_default().split_whitespace();
                let method = first_line_parts.next().unwrap_or_default().to_string();
                let request_path = first_line_parts.next().unwrap_or_default().to_string();
                let content_len = head
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while buf.len().saturating_sub(header_end) < content_len {
                    let n = stream.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                }
                if method.eq_ignore_ascii_case("GET") && request_path.ends_with("/models") {
                    let empty_models = br#"{"object":"list","data":[]}"#;
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        empty_models.len()
                    );
                    let _ = stream.write_all(reply.as_bytes()).await;
                    let _ = stream.write_all(empty_models).await;
                    let _ = stream.shutdown().await;
                    continue;
                }
                let body = buf[header_end..buf.len().min(header_end + content_len)].to_vec();
                break (stream, request_path, body);
            };
            captured.push((
                request_path,
                serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null),
            ));

            let reason = match status {
                200 => "OK",
                400 => "Bad Request",
                _ => "Error",
            };
            let reply = format!(
                "HTTP/1.1 {status} {reason}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                resp_body.len()
            );
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.write_all(&resp_body).await;
            let _ = stream.shutdown().await;
        }
        let _ = tx.send(captured);
    });
    (format!("http://127.0.0.1:{}/v1", addr.port()), rx)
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
    let (base_url, rx) = spawn_mock_raw_http_upstream(vec![(
        200,
        "text/event-stream; charset=utf-8",
        sse_body.as_bytes().to_vec(),
    )])
    .await;

    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-sse-200-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-test".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let mut track = DispatchTrack::default();
    let resp = gateway
        .dispatch_model_request(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap()),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
            Some(&mut track),
            RequestDispatchMode::Normal,
        )
        .await;

    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    assert_eq!(status, 200);
    let out: Value = serde_json::from_slice(&body).unwrap();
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
    let err_400 = serde_json::to_vec(&json!({
        "error": {
            "type": "invalid_request_error",
            "message": "stream must be set to true"
        }
    }))
    .unwrap();
    let (base_url, rx) = spawn_mock_raw_http_upstream(vec![
        (400, "application/json", err_400),
        (
            200,
            "text/event-stream; charset=utf-8",
            anthropic_sse.as_bytes().to_vec(),
        ),
    ])
    .await;

    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-ant-sr-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: false,
        active_relay_id: "r1".to_string(),
        relay_profiles: vec![RelayProfile {
            id: "r1".to_string(),
            name: "Test".to_string(),
            base_url,
            api_key: "sk-test".to_string(),
            enabled: true,
            ..RelayProfile::default()
        }],
        ..BackendSettings::default()
    };

    let resp = gateway
        .handle_model_request_with_settings(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(
                    serde_json::to_vec(&remote_compaction_v2_body("claude-sonnet-4-6", false))
                        .unwrap(),
                ),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
        )
        .await;

    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    assert_eq!(status, 200);
    let out: Value = serde_json::from_slice(&body).unwrap();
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
    use std::sync::atomic::{AtomicUsize, Ordering};

    let (first_url, first_rx) = spawn_mock_http_upstream(vec![
        (
            200,
            Vec::new(),
            json!({
                "id": "resp_rr_first_1",
                "object": "response",
                "status": "completed",
                "model": "gpt-5.6",
                "output": [{
                    "id": "msg_rr_first_1",
                    "type": "message",
                    "status": "completed",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "缺少标签触发原模型同渠道重试"}]
                }]
            }),
        ),
        (
            200,
            Vec::new(),
            json!({
                "id": "resp_rr_first_2",
                "object": "response",
                "status": "completed",
                "model": "gpt-5.6",
                "output": [{
                    "id": "msg_rr_first_2",
                    "type": "message",
                    "status": "completed",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "<summary>首渠道复用摘要</summary>"}]
                }]
            }),
        ),
    ])
    .await;

    let second_hits = Arc::new(AtomicUsize::new(0));
    let second_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let second_addr = second_listener.local_addr().unwrap();
    let second_url = format!("http://127.0.0.1:{}/v1", second_addr.port());
    let second_task = tokio::spawn({
        let second_hits = Arc::clone(&second_hits);
        async move {
            loop {
                let Ok((mut stream, _)) = second_listener.accept().await else {
                    break;
                };
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end = loop {
                    let n = stream.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break buf.len();
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..header_end]);
                let mut first_line_parts =
                    head.lines().next().unwrap_or_default().split_whitespace();
                let method = first_line_parts.next().unwrap_or_default().to_string();
                let request_path = first_line_parts.next().unwrap_or_default().to_string();
                if method.eq_ignore_ascii_case("GET") && request_path.ends_with("/models") {
                    let empty_models = br#"{"object":"list","data":[]}"#;
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        empty_models.len()
                    );
                    let _ = stream.write_all(reply.as_bytes()).await;
                    let _ = stream.write_all(empty_models).await;
                    let _ = stream.shutdown().await;
                    continue;
                }
                second_hits.fetch_add(1, Ordering::SeqCst);
                let resp_body = serde_json::to_vec(&json!({
                    "id": "resp_rr_second",
                    "object": "response",
                    "status": "completed",
                    "model": "gpt-5.6",
                    "output": [{
                        "id": "msg_rr_second",
                        "type": "message",
                        "status": "completed",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "<summary>次渠道摘要</summary>"}]
                    }]
                }))
                .unwrap();
                let reply = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    resp_body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.write_all(&resp_body).await;
                let _ = stream.shutdown().await;
            }
        }
    });

    let agg_id = format!("agg-rr-{}", uuid::Uuid::new_v4());
    let dir = std::env::temp_dir().join(format!("elves-gw-cmp-rr-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::with_config(
        SettingsStore::new(dir.join("settings.json")),
        UpstreamWsConfig::default(),
        false,
    );
    let settings = BackendSettings {
        relay_profiles_enabled: true,
        layered_compaction_enabled: true,
        layered_compaction_model_override_enabled: false,
        active_aggregate_relay_id: agg_id.clone(),
        aggregate_relay_profiles: vec![AggregateRelayProfile {
            id: agg_id,
            name: "RoundRobin Group".to_string(),
            strategy: AggregateRelayStrategy::RequestRoundRobin,
            members: vec![
                AggregateRelayMember {
                    relay_id: "r_first".to_string(),
                    weight: 1,
                },
                AggregateRelayMember {
                    relay_id: "r_second".to_string(),
                    weight: 1,
                },
            ],
        }],
        relay_profiles: vec![
            RelayProfile {
                id: "r_first".to_string(),
                name: "First".to_string(),
                base_url: first_url.clone(),
                api_key: "sk-first".to_string(),
                enabled: true,
                detected_protocols: vec![DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Responses,
                    base_url: first_url.clone(),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(10),
                    message: String::new(),
                }],
                ..RelayProfile::default()
            },
            RelayProfile {
                id: "r_second".to_string(),
                name: "Second".to_string(),
                base_url: second_url.clone(),
                api_key: "sk-second".to_string(),
                enabled: true,
                detected_protocols: vec![DetectedProtocolEndpoint {
                    protocol: RelayProtocol::Responses,
                    base_url: second_url.clone(),
                    supported: true,
                    status_code: Some(200),
                    latency_ms: Some(10),
                    message: String::new(),
                }],
                ..RelayProfile::default()
            },
        ],
        ..BackendSettings::default()
    };

    let mut track = DispatchTrack::default();
    let resp = gateway
        .dispatch_model_request(
            &settings,
            InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: HeaderMap::new(),
                body: Bytes::from(serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap()),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
            Some(&mut track),
            RequestDispatchMode::Normal,
        )
        .await;

    second_task.abort();

    let GatewayResponse::Buffered { status, body, .. } = resp else {
        panic!("expected buffered compaction response");
    };
    assert_eq!(status, 200);
    let out: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(out["output"][0]["content"][0]["text"], "首渠道复用摘要");
    assert_eq!(
        track.upstream.as_ref().map(|u| u.id.as_str()),
        Some("r_first")
    );
    assert_eq!(second_hits.load(Ordering::SeqCst), 0);

    let first_sent = first_rx.await.unwrap();
    assert_eq!(first_sent.len(), 2);
}
