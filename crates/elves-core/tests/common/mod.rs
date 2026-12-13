#![allow(dead_code)]

use std::sync::Arc;

use axum::Router;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use elves_core::gateway::Gateway;
use elves_core::gateway::upstream_ws::UpstreamWsConfig;
use elves_core::protocol_server::{LocalProxyRuntime, start_with_gateway_on_port};
use elves_core::settings::{
    AggregateRelayMember, AggregateRelayProfile, AggregateRelayStrategy, BackendSettings,
    DetectedProtocolEndpoint, RelayProfile, RelayProtocol, SettingsStore,
};
use serde_json::{Value, json};

pub fn local_test_client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

pub async fn spawn_mock_upstream(router: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (format!("http://{addr}"), handle)
}

pub async fn spawn_test_gateway(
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

pub fn detected_endpoint(
    protocol: RelayProtocol,
    base_url: impl AsRef<str>,
    latency_ms: Option<u64>,
) -> DetectedProtocolEndpoint {
    DetectedProtocolEndpoint {
        protocol,
        base_url: base_url.as_ref().to_string(),
        supported: true,
        status_code: Some(200),
        latency_ms,
        message: String::new(),
    }
}

pub fn relay_profile(
    id: &str,
    name: &str,
    base_url: impl AsRef<str>,
    api_key: &str,
    detected_protocols: Vec<DetectedProtocolEndpoint>,
) -> RelayProfile {
    RelayProfile {
        id: id.into(),
        name: name.into(),
        base_url: base_url.as_ref().to_string(),
        api_key: api_key.into(),
        enabled: true,
        detected_protocols,
        ..RelayProfile::default()
    }
}

pub fn single_relay_settings(
    id: &str,
    name: &str,
    base_url: impl AsRef<str>,
    api_key: &str,
    detected_protocols: Vec<DetectedProtocolEndpoint>,
) -> BackendSettings {
    BackendSettings {
        relay_profiles: vec![relay_profile(
            id,
            name,
            base_url,
            api_key,
            detected_protocols,
        )],
        active_relay_id: id.into(),
        ..BackendSettings::default()
    }
}

pub fn failover_aggregate_settings(
    agg_id: &str,
    agg_name: &str,
    relay_profiles: Vec<RelayProfile>,
) -> BackendSettings {
    let members = relay_profiles
        .iter()
        .map(|profile| AggregateRelayMember {
            relay_id: profile.id.clone(),
            weight: 1,
        })
        .collect();
    BackendSettings {
        relay_profiles,
        aggregate_relay_profiles: vec![AggregateRelayProfile {
            id: agg_id.into(),
            name: agg_name.into(),
            strategy: AggregateRelayStrategy::Failover,
            members,
        }],
        active_aggregate_relay_id: agg_id.into(),
        ..BackendSettings::default()
    }
}

pub fn responses_user_msg(text: &str) -> Value {
    json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]})
}

pub fn responses_assistant_msg(text: &str) -> Value {
    json!({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]})
}

pub fn responses_completed_json(id: &str, model: Option<Value>, text: &str) -> Value {
    let mut obj = json!({
        "id": id,
        "object": "response",
        "status": "completed",
        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}]
    });
    if let Some(model) = model {
        obj["model"] = model;
    }
    obj
}

pub fn anthropic_message_json(
    id: &str,
    model: Option<Value>,
    text: &str,
    input_tokens: u64,
    output_tokens: u64,
) -> Value {
    let mut obj = json!({
        "id": id,
        "type": "message",
        "role": "assistant",
        "content": [{"type": "text", "text": text}],
        "stop_reason": "end_turn",
        "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens}
    });
    if let Some(model) = model {
        obj["model"] = model;
    }
    obj
}

pub fn anthropic_error_response(status: StatusCode, err_type: &str, message: &str) -> Response {
    (
        status,
        axum::Json(json!({
            "type": "error",
            "error": {
                "type": err_type,
                "message": message
            }
        })),
    )
        .into_response()
}

pub fn chat_completion_json(id: &str, model: Option<Value>, text: &str) -> Value {
    let mut obj = json!({
        "id": id,
        "object": "chat.completion",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": text},
            "finish_reason": "stop"
        }]
    });
    if let Some(model) = model {
        obj["model"] = model;
    }
    obj
}

pub fn sse_stream_response(
    rx: tokio::sync::mpsc::Receiver<Result<String, std::convert::Infallible>>,
) -> Response {
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    (
        StatusCode::OK,
        [("content-type", "text/event-stream; charset=utf-8")],
        axum::body::Body::from_stream(stream),
    )
        .into_response()
}

pub async fn post_json(client: &reqwest::Client, url: &str, body: &Value) -> reqwest::Response {
    client.post(url).json(body).send().await.unwrap()
}
