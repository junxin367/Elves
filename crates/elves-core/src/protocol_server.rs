//! Elves 本地多协议代理 HTTP + WebSocket 监听服务（基于 `axum`）。
//!
//! 仅开放纯模型协议路由：
//! - `GET /v1/responses`（WebSocket 升级，含 `/responses` 别名）
//! - `POST /v1/responses` 与 `/v1/responses/compact`（含别名）
//! - `POST /v1/chat/completions`（含别名）
//! - `POST /v1/messages` 与 `/v1/messages/count_tokens`（含 `/messages*` 别名）
//! - `GET /v1/models`（含别名）

use std::io::Read;
use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Context;
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{HeaderMap as AxumHeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use serde_json::json;

use crate::gateway::downstream_ws::handle_downstream_websocket;
use crate::gateway::upstream_ws::MAX_WS_MESSAGE_BYTES;
use crate::gateway::{Gateway, GatewayResponse, InboundGatewayRequest, global_gateway};
use crate::proxy_log::ProxyRequestTransport;
use crate::request_headers::ResponsesRequestOperation;
use crate::settings::{BackendSettings, RelayProtocol};

const MAX_PROXY_HTTP_BODY_BYTES: usize = 256 * 1024 * 1024;

pub struct LocalProxyRuntime {
    bound_addr: SocketAddr,
    shutdown: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

impl LocalProxyRuntime {
    pub fn bound_addr(&self) -> SocketAddr {
        self.bound_addr
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown.send(());
        let _ = self.task.await;
    }
}

pub async fn start(settings: &BackendSettings) -> anyhow::Result<LocalProxyRuntime> {
    start_on_port(settings, crate::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT).await
}

pub async fn start_on_port(
    settings: &BackendSettings,
    port: u16,
) -> anyhow::Result<LocalProxyRuntime> {
    start_with_gateway_on_port(settings, port, Arc::clone(global_gateway())).await
}

pub async fn start_with_gateway_on_port(
    settings: &BackendSettings,
    port: u16,
    gateway: Arc<Gateway>,
) -> anyhow::Result<LocalProxyRuntime> {
    let bind_host = crate::lan_proxy::helper_bind_host(settings.lan_proxy_enabled);
    let listener = tokio::net::TcpListener::bind((bind_host, port))
        .await
        .context("Elves 本地代理端口无法监听")?;
    let bound_addr = listener.local_addr()?;

    let router = build_router(gateway);
    let (shutdown, receiver) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let server = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = receiver.await;
        });
        let _ = server.await;
    });

    Ok(LocalProxyRuntime {
        bound_addr,
        shutdown,
        task,
    })
}

pub fn build_router(gateway: Arc<Gateway>) -> Router {
    let responses_route = || {
        get(handle_responses_get_ws)
            .post(handle_responses_post)
            .options(handle_cors_preflight)
    };
    let responses_compact_route = || post(handle_responses_compact).options(handle_cors_preflight);
    let chat_route = || post(handle_chat_post).options(handle_cors_preflight);
    let messages_route = || post(handle_anthropic_messages).options(handle_cors_preflight);
    let count_tokens_route = || post(handle_anthropic_count_tokens).options(handle_cors_preflight);
    let models_route = || get(handle_models_get).options(handle_cors_preflight);

    Router::new()
        .route("/responses", responses_route())
        .route("/v1/responses", responses_route())
        .route("/v1/v1/responses", responses_route())
        .route("/codex/v1/responses", responses_route())
        .route("/responses/compact", responses_compact_route())
        .route("/v1/responses/compact", responses_compact_route())
        .route("/v1/v1/responses/compact", responses_compact_route())
        .route("/codex/v1/responses/compact", responses_compact_route())
        .route("/chat/completions", chat_route())
        .route("/v1/chat/completions", chat_route())
        .route("/v1/v1/chat/completions", chat_route())
        .route("/codex/v1/chat/completions", chat_route())
        .route("/messages", messages_route())
        .route("/v1/messages", messages_route())
        .route("/v1/v1/messages", messages_route())
        .route("/messages/count_tokens", count_tokens_route())
        .route("/v1/messages/count_tokens", count_tokens_route())
        .route("/v1/v1/messages/count_tokens", count_tokens_route())
        .route("/models", models_route())
        .route("/v1/models", models_route())
        .route("/v1/v1/models", models_route())
        .route("/codex/v1/models", models_route())
        .fallback(any(handle_unknown_route))
        .layer(middleware::from_fn(browser_cross_origin_middleware))
        .layer(DefaultBodyLimit::max(MAX_PROXY_HTTP_BODY_BYTES))
        .with_state(gateway)
}

/// 阻断浏览器网页跨站盗刷与探测本地/局域网协议代理（P0-2 架构加固）：
/// 挂载于协议代理全局路由中间件，本地代理仅面向无 `Origin` / 无浏览器 Fetch Metadata 头的原生 CLI 与 SDK 开放，
/// 一律不注入 `Access-Control-Allow-*` 响应头，并对 `OPTIONS` 预检、携带 `Origin` 头或携带 `Sec-Fetch-Site` 头的
/// 所有 HTTP / WebSocket / 未知路由请求直接返回 `403`。
async fn browser_cross_origin_middleware(request: Request, next: Next) -> Response {
    let remote_addr = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| *addr);
    if let Some(rejected) = check_browser_cross_origin(
        request.headers(),
        request.method(),
        request.uri().path(),
        remote_addr,
    ) {
        return rejected;
    }
    next.run(request).await
}

fn check_browser_cross_origin(
    headers: &AxumHeaderMap,
    method: &Method,
    path: &str,
    remote_addr: Option<SocketAddr>,
) -> Option<Response> {
    let has_origin = headers.contains_key(axum::http::header::ORIGIN);
    let has_sec_fetch_site = headers.contains_key("sec-fetch-site");
    if method != Method::OPTIONS && !has_origin && !has_sec_fetch_site {
        return None;
    }
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "helper.browser_origin_rejected",
        json!({
            "method": method.as_str(),
            "path": path,
            "remote_addr": remote_addr.map(|addr| addr.to_string()).unwrap_or_default(),
            "has_origin": has_origin,
            "has_sec_fetch_site": has_sec_fetch_site,
        }),
    );
    let body = serde_json::to_vec(&json!({
        "error": {
            "code": "browser_origin_forbidden",
            "message": "Elves 本地协议代理拒绝来自浏览器网页的跨源请求"
        }
    }))
    .unwrap_or_default();
    Some(
        Response::builder()
            .status(StatusCode::FORBIDDEN)
            .header("content-type", "application/json; charset=utf-8")
            .body(Body::from(body))
            .unwrap(),
    )
}

fn check_lan_access(
    gateway: &Gateway,
    remote_addr: SocketAddr,
    method: &Method,
    path: &str,
    is_websocket_upgrade: bool,
) -> Option<Response> {
    if remote_addr.ip().is_loopback() {
        return None;
    }
    let settings = gateway
        .settings_store()
        .load_or_last_good()
        .unwrap_or_default();
    let Err(error) = crate::lan_proxy::remote_request_access_with_upgrade(
        Some(remote_addr),
        settings.lan_proxy_enabled,
        settings.active_relay_uses_protocol_proxy(),
        method.as_str(),
        path,
        is_websocket_upgrade,
    ) else {
        return None;
    };

    let (code, message) = match error {
        crate::lan_proxy::RemoteAccessError::Disabled => ("lan_proxy_disabled", "局域网代理未启用"),
        crate::lan_proxy::RemoteAccessError::ForbiddenNetwork => {
            ("lan_network_forbidden", "只允许局域网设备访问此代理")
        }
        crate::lan_proxy::RemoteAccessError::ForbiddenRoute => {
            ("lan_route_forbidden", "局域网只允许访问模型代理接口")
        }
    };
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "helper.lan_access_rejected",
        json!({
            "method": method.as_str(),
            "path": path,
            "remote_addr": remote_addr.to_string(),
            "reason": code
        }),
    );
    let body = serde_json::to_vec(&json!({
        "error": {"code": code, "message": message}
    }))
    .unwrap_or_default();
    Some(
        Response::builder()
            .status(StatusCode::FORBIDDEN)
            .header("content-type", "application/json; charset=utf-8")
            .body(Body::from(body))
            .unwrap(),
    )
}

async fn handle_responses_get_ws(
    State(gateway): State<Arc<Gateway>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    uri: Uri,
    headers: AxumHeaderMap,
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> Response {
    let path = uri.path().to_string();
    let is_upgrade = ws.is_ok();
    if let Some(rejected) = check_lan_access(&gateway, remote_addr, &Method::GET, &path, is_upgrade)
    {
        return rejected;
    }
    let Ok(ws) = ws else {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [("content-type", "application/json; charset=utf-8")],
            r#"{"error":{"code":"method_not_allowed","message":"Use POST for HTTP or Upgrade: websocket for WebSocket."}}"#,
        )
            .into_response();
    };

    let converted_headers = convert_headers(&headers);
    let remote_text = Some(remote_addr.to_string());
    ws.max_message_size(MAX_WS_MESSAGE_BYTES)
        .max_frame_size(MAX_WS_MESSAGE_BYTES)
        .on_upgrade(move |socket| {
            handle_downstream_websocket(socket, gateway, path, converted_headers, remote_text)
        })
}

async fn handle_responses_post(
    State(gateway): State<Arc<Gateway>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    uri: Uri,
    headers: AxumHeaderMap,
    body: Bytes,
) -> Response {
    dispatch_model_post(
        gateway,
        remote_addr,
        uri,
        headers,
        body,
        RelayProtocol::Responses,
        ResponsesRequestOperation::Create,
        false,
    )
    .await
}

async fn handle_responses_compact(
    State(gateway): State<Arc<Gateway>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    uri: Uri,
    headers: AxumHeaderMap,
    body: Bytes,
) -> Response {
    dispatch_model_post(
        gateway,
        remote_addr,
        uri,
        headers,
        body,
        RelayProtocol::Responses,
        ResponsesRequestOperation::Compact,
        false,
    )
    .await
}

async fn handle_chat_post(
    State(gateway): State<Arc<Gateway>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    uri: Uri,
    headers: AxumHeaderMap,
    body: Bytes,
) -> Response {
    dispatch_model_post(
        gateway,
        remote_addr,
        uri,
        headers,
        body,
        RelayProtocol::ChatCompletions,
        ResponsesRequestOperation::Create,
        false,
    )
    .await
}

async fn handle_anthropic_messages(
    State(gateway): State<Arc<Gateway>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    uri: Uri,
    headers: AxumHeaderMap,
    body: Bytes,
) -> Response {
    dispatch_model_post(
        gateway,
        remote_addr,
        uri,
        headers,
        body,
        RelayProtocol::Anthropic,
        ResponsesRequestOperation::Create,
        false,
    )
    .await
}

async fn handle_anthropic_count_tokens(
    State(gateway): State<Arc<Gateway>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    uri: Uri,
    headers: AxumHeaderMap,
    body: Bytes,
) -> Response {
    dispatch_model_post(
        gateway,
        remote_addr,
        uri,
        headers,
        body,
        RelayProtocol::Anthropic,
        ResponsesRequestOperation::Create,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_model_post(
    gateway: Arc<Gateway>,
    remote_addr: SocketAddr,
    uri: Uri,
    headers: AxumHeaderMap,
    body: Bytes,
    inbound_protocol: RelayProtocol,
    responses_operation: ResponsesRequestOperation,
    is_count_tokens: bool,
) -> Response {
    let raw_path = uri.path();
    if let Some(rejected) = check_lan_access(&gateway, remote_addr, &Method::POST, raw_path, false)
    {
        return rejected;
    }
    let body = match decompress_inbound_body(&headers, body) {
        Ok(decoded) => decoded,
        Err((status, code, message)) => {
            let payload = serde_json::to_vec(&json!({
                "error": {"code": code, "message": message}
            }))
            .unwrap_or_default();
            return Response::builder()
                .status(status)
                .header("content-type", "application/json; charset=utf-8")
                .body(Body::from(payload))
                .unwrap();
        }
    };
    let path = match uri.query() {
        Some(q) if !q.is_empty() => format!("{raw_path}?{q}"),
        _ => raw_path.to_string(),
    };
    let gw_resp = gateway
        .handle_model_request(InboundGatewayRequest {
            inbound_protocol,
            responses_operation,
            is_count_tokens,
            method: "POST".to_string(),
            path,
            headers: convert_headers(&headers),
            body,
            remote_addr: Some(remote_addr.to_string()),
            transport: ProxyRequestTransport::Http,
        })
        .await;
    into_axum_response(gw_resp)
}

/// 透明解压入站请求体中的 `Content-Encoding: zstd`（Codex CLI HTTP 常用）与 `gzip`/`x-gzip`，防止解压炸弹超限。
fn decompress_inbound_body(
    headers: &AxumHeaderMap,
    body: Bytes,
) -> Result<Bytes, (StatusCode, &'static str, String)> {
    let encoding = headers
        .get("content-encoding")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if encoding.is_empty() || encoding == "identity" {
        return Ok(body);
    }
    if encoding == "gzip" || encoding == "x-gzip" {
        let mut decoder = flate2::read::GzDecoder::new(body.as_ref());
        return read_bounded(&mut decoder, "gzip");
    }
    if encoding == "zstd" {
        let mut decoder = ruzstd::StreamingDecoder::new(body.as_ref()).map_err(|err| {
            (
                StatusCode::BAD_REQUEST,
                "invalid_content_encoding",
                format!("无法解压 zstd 请求正文：{err}"),
            )
        })?;
        return read_bounded(&mut decoder, "zstd");
    }
    Err((
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "unsupported_content_encoding",
        format!("不支持的 Content-Encoding：{encoding}"),
    ))
}

fn read_bounded<R: Read>(
    reader: &mut R,
    label: &str,
) -> Result<Bytes, (StatusCode, &'static str, String)> {
    let limit = (MAX_PROXY_HTTP_BODY_BYTES as u64).saturating_add(1);
    let mut out = Vec::new();
    reader.take(limit).read_to_end(&mut out).map_err(|err| {
        (
            StatusCode::BAD_REQUEST,
            "invalid_content_encoding",
            format!("解压 {label} 请求正文失败：{err}"),
        )
    })?;
    if out.len() > MAX_PROXY_HTTP_BODY_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            format!(
                "解压后的请求正文超过上限（{} MiB）",
                MAX_PROXY_HTTP_BODY_BYTES / (1024 * 1024)
            ),
        ));
    }
    Ok(Bytes::from(out))
}

async fn handle_models_get(
    State(gateway): State<Arc<Gateway>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    uri: Uri,
) -> Response {
    let path = uri.path().to_string();
    if let Some(rejected) = check_lan_access(&gateway, remote_addr, &Method::GET, &path, false) {
        return rejected;
    }
    let gw_resp = gateway.handle_models_list().await;
    into_axum_response(gw_resp)
}

async fn handle_cors_preflight() -> Response {
    StatusCode::FORBIDDEN.into_response()
}

async fn handle_unknown_route() -> Response {
    (
        StatusCode::NOT_FOUND,
        [("content-type", "application/json; charset=utf-8")],
        r#"{"error":{"message":"Unknown proxy endpoint"}}"#,
    )
        .into_response()
}

fn into_axum_response(gw_resp: GatewayResponse) -> Response {
    match gw_resp {
        GatewayResponse::Buffered {
            status,
            content_type,
            headers,
            body,
        } => {
            let status_code = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut builder = Response::builder()
                .status(status_code)
                .header("content-type", content_type);
            for (k, v) in headers {
                if let (Ok(name), Ok(val)) = (
                    HeaderName::from_bytes(k.as_bytes()),
                    HeaderValue::from_str(&v),
                ) {
                    builder = builder.header(name, val);
                }
            }
            builder
                .body(Body::from(body))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
        GatewayResponse::Stream {
            status,
            content_type,
            headers,
            stream,
        } => {
            let status_code = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
            let mut builder = Response::builder()
                .status(status_code)
                .header("content-type", content_type)
                .header("cache-control", "no-cache")
                .header("x-accel-buffering", "no");
            for (k, v) in headers {
                if k.eq_ignore_ascii_case("content-type")
                    || k.eq_ignore_ascii_case("cache-control")
                    || k.eq_ignore_ascii_case("x-accel-buffering")
                {
                    continue;
                }
                if let (Ok(name), Ok(val)) = (
                    HeaderName::from_bytes(k.as_bytes()),
                    HeaderValue::from_str(&v),
                ) {
                    builder = builder.header(name, val);
                }
            }
            builder
                .body(Body::from_stream(stream))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
    }
}

fn convert_headers(headers: &AxumHeaderMap) -> tokio_tungstenite::tungstenite::http::HeaderMap {
    let mut out = tokio_tungstenite::tungstenite::http::HeaderMap::new();
    for (name, value) in headers {
        if let (Ok(n), Ok(v)) = (
            tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(name.as_str().as_bytes()),
            tokio_tungstenite::tungstenite::http::HeaderValue::from_bytes(value.as_bytes()),
        ) {
            out.append(n, v);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_response_skips_duplicate_preset_headers() {
        let single_sse = into_axum_response(crate::gateway::single_sse_stream_response(
            Bytes::from_static(b"data: [DONE]\n\n"),
        ));
        assert_eq!(
            single_sse.headers().get_all("content-type").iter().count(),
            1
        );
        assert_eq!(
            single_sse.headers().get_all("cache-control").iter().count(),
            1
        );
        assert_eq!(
            single_sse
                .headers()
                .get_all("x-accel-buffering")
                .iter()
                .count(),
            1
        );

        let mixed_case = into_axum_response(GatewayResponse::Stream {
            status: 200,
            content_type: "text/event-stream; charset=utf-8".to_string(),
            headers: vec![
                ("Content-Type".to_string(), "text/plain".to_string()),
                ("Cache-Control".to_string(), "no-store".to_string()),
                ("X-Accel-Buffering".to_string(), "yes".to_string()),
                ("x-request-id".to_string(), "req_stream_1".to_string()),
            ],
            stream: Box::pin(futures_util::stream::empty::<Result<Bytes, anyhow::Error>>()),
        });
        assert_eq!(
            mixed_case.headers().get_all("content-type").iter().count(),
            1
        );
        assert_eq!(
            mixed_case.headers().get("content-type").unwrap(),
            "text/event-stream; charset=utf-8"
        );
        assert_eq!(
            mixed_case.headers().get_all("cache-control").iter().count(),
            1
        );
        assert_eq!(
            mixed_case.headers().get("cache-control").unwrap(),
            "no-cache"
        );
        assert_eq!(
            mixed_case
                .headers()
                .get_all("x-accel-buffering")
                .iter()
                .count(),
            1
        );
        assert_eq!(mixed_case.headers().get("x-accel-buffering").unwrap(), "no");
        assert_eq!(
            mixed_case.headers().get("x-request-id").unwrap(),
            "req_stream_1"
        );
    }

    #[tokio::test]
    async fn local_proxy_blocks_browser_cross_origin_and_preflight_but_allows_cli() {
        let runtime = start_on_port(&BackendSettings::default(), 0).await.unwrap();
        let addr = runtime.bound_addr();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. OPTIONS 浏览器 CORS 预检请求一律 403 且不返回任何 Access-Control-Allow-Origin 头。
        let preflight = client
            .request(
                reqwest::Method::OPTIONS,
                format!("http://{addr}/v1/chat/completions"),
            )
            .header("Origin", "https://evil.example")
            .header("Access-Control-Request-Method", "POST")
            .send()
            .await
            .unwrap();
        assert_eq!(preflight.status(), reqwest::StatusCode::FORBIDDEN);
        assert!(
            preflight
                .headers()
                .get("access-control-allow-origin")
                .is_none()
        );

        // 2. 携带浏览器 Origin 头的 HTTP / WebSocket 请求（含 Origin: null 沙箱 iframe）均被 403 拦截。
        for origin in ["https://evil.example", "http://localhost:3000", "null"] {
            let get_models = client
                .get(format!("http://{addr}/v1/models"))
                .header("Origin", origin)
                .send()
                .await
                .unwrap();
            assert_eq!(
                get_models.status(),
                reqwest::StatusCode::FORBIDDEN,
                "origin={origin}"
            );
            assert!(
                get_models
                    .headers()
                    .get("access-control-allow-origin")
                    .is_none()
            );

            let post_chat = client
                .post(format!("http://{addr}/v1/chat/completions"))
                .header("Origin", origin)
                .json(&json!({"model": "gpt-test", "messages": []}))
                .send()
                .await
                .unwrap();
            assert_eq!(
                post_chat.status(),
                reqwest::StatusCode::FORBIDDEN,
                "origin={origin}"
            );

            use tokio_tungstenite::tungstenite::client::IntoClientRequest;
            let mut ws_req = format!("ws://{addr}/v1/responses")
                .into_client_request()
                .unwrap();
            ws_req
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
            let ws_err = tokio_tungstenite::connect_async(ws_req).await.unwrap_err();
            match ws_err {
                tokio_tungstenite::tungstenite::Error::Http(resp) => {
                    assert_eq!(resp.status().as_u16(), 403, "ws origin={origin}");
                }
                other => panic!("expected HTTP 403 on WS upgrade, got {other:?}"),
            }
        }

        // 2b. 不带 Origin 头但携带浏览器 Fetch Metadata（Sec-Fetch-Site）的跨站探测/表单请求同样 403 拦截。
        for site in ["cross-site", "same-site"] {
            let get_probe = client
                .get(format!("http://{addr}/v1/models"))
                .header("Sec-Fetch-Site", site)
                .send()
                .await
                .unwrap();
            assert_eq!(
                get_probe.status(),
                reqwest::StatusCode::FORBIDDEN,
                "sec-fetch-site={site}"
            );
            let post_probe = client
                .post(format!("http://{addr}/v1/chat/completions"))
                .header("Sec-Fetch-Site", site)
                .json(&json!({"model": "gpt-test", "messages": []}))
                .send()
                .await
                .unwrap();
            assert_eq!(
                post_probe.status(),
                reqwest::StatusCode::FORBIDDEN,
                "post sec-fetch-site={site}"
            );
        }

        // 3. 不携带 Origin 与 Sec-Fetch-Site 头的原生 CLI 请求不被跨源门禁误杀（未配置渠道时按网关正常返回非 403 或模型列表 200）。
        let cli_models = client
            .get(format!("http://{addr}/v1/models"))
            .send()
            .await
            .unwrap();
        assert_ne!(cli_models.status(), reqwest::StatusCode::FORBIDDEN);
        assert!(
            cli_models
                .headers()
                .get("access-control-allow-origin")
                .is_none()
        );

        runtime.shutdown().await;
    }
}
