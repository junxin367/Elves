//! Magpie 风格的上游 Responses WebSocket 连接池与自愈传输层（参考 `codex_socket.go` / `codex_socket_keep.go` / `codex_socket_alive.go`）。
//!
//! 用户要求：GPT 模型在上游支持 WebSocket 时响应明显快于 HTTP，因此必须保留上游 WS 加速能力，
//! 并自动处理增量 `previous_response_id` 续传、握手拒绝冷却回退 HTTP、1009 报文过大阈值回退、
//! 空闲池保活、HTTP 代理 CONNECT 隧道与心跳探活。

use std::collections::{BTreeMap, HashMap};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use base64::Engine as _;
use futures_util::{SinkExt, Stream, StreamExt};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{
    AUTHORIZATION, HeaderMap, HeaderName, HeaderValue, USER_AGENT,
};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as WsError, Message as WsMessage};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::gateway::detect::is_official_openai_host;
use crate::gateway::ir::format_sse_frame;

pub const CODEX_WS_BETA_HEADER: &str = "responses_websockets=2026-02-06";
pub const MAX_WS_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
const DEFAULT_KEEP_MAX: usize = 32;
const DEFAULT_KEEP_IDLE: Duration = Duration::from_secs(10 * 60);
const DEFAULT_KEEP_AGE: Duration = Duration::from_secs(55 * 60);
const DEFAULT_SHUN_RELAY: Duration = Duration::from_secs(6 * 60 * 60);
const DEFAULT_SHUN_TRANSIENT: Duration = Duration::from_secs(10 * 60);
const DEFAULT_NO_DELTA_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const DEFAULT_TOO_BIG_TTL: Duration = Duration::from_secs(10 * 60);
const DEFAULT_DIAL_TIMEOUT: Duration = Duration::from_secs(25);
const DEFAULT_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_PING_QUIET: Duration = Duration::from_secs(30);
const DEFAULT_PONG_WAIT: Duration = Duration::from_secs(20);

type UpstreamSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpstreamTransportKind {
    Http,
    Ws,
    WsDelta,
}

impl UpstreamTransportKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Ws => "ws",
            Self::WsDelta => "ws_delta",
        }
    }
}

pub enum UpstreamWsOutcome {
    /// 已建立上游 WS 并拿到首个非错误响应事件（且若为增量发送已确认服务端回显 `previous_response_id`）。
    Stream {
        transport: UpstreamTransportKind,
        stream: Pin<Box<dyn Stream<Item = Result<Bytes, anyhow::Error>> + Send>>,
    },
    /// 在向客户端发送任何首字节前 WS 不可用/被拒/超时/1009，静默回退到 HTTP POST。
    /// 若 `shun_relay_host` 为 `Some(host)`，表示第三方中转新 WS 握手后首帧报业务错，HTTP 成功后应将该宿主记入 6h 冷却。
    FallbackToHttp {
        reason: String,
        shun_relay_host: Option<String>,
    },
    /// 上游在 WS 帧内返回了明确的业务错误（400/401/403/404/429/5xx 等），交由网关错误分类处理。
    UpstreamError {
        status: u16,
        body: Vec<u8>,
        headers: Vec<(String, String)>,
    },
}

#[derive(Debug, Clone)]
pub struct UpstreamWsConfig {
    pub keep_max: usize,
    pub keep_idle: Duration,
    pub keep_age: Duration,
    pub shun_relay: Duration,
    pub shun_transient: Duration,
    pub no_delta_ttl: Duration,
    pub too_big_ttl: Duration,
    pub dial_timeout: Duration,
    pub ping_quiet: Duration,
    pub pong_wait: Duration,
}

impl Default for UpstreamWsConfig {
    fn default() -> Self {
        Self {
            keep_max: DEFAULT_KEEP_MAX,
            keep_idle: DEFAULT_KEEP_IDLE,
            keep_age: DEFAULT_KEEP_AGE,
            shun_relay: DEFAULT_SHUN_RELAY,
            shun_transient: DEFAULT_SHUN_TRANSIENT,
            no_delta_ttl: DEFAULT_NO_DELTA_TTL,
            too_big_ttl: DEFAULT_TOO_BIG_TTL,
            dial_timeout: DEFAULT_DIAL_TIMEOUT,
            ping_quiet: DEFAULT_PING_QUIET,
            pong_wait: DEFAULT_PONG_WAIT,
        }
    }
}

struct PooledEntry {
    takeover: oneshot::Sender<oneshot::Sender<Option<UpstreamSocket>>>,
    opened: Instant,
    last_used: Instant,
    reply_id: String,
    non_input_fields: BTreeMap<String, String>,
    input_digests: Vec<String>,
    output_digests: Vec<String>,
}

struct KeptSocket {
    socket: UpstreamSocket,
    opened: Instant,
    reply_id: String,
    non_input_fields: BTreeMap<String, String>,
    input_digests: Vec<String>,
    output_digests: Vec<String>,
}

struct TooBigRecord {
    threshold_bytes: usize,
    until: Instant,
}

/// 上游 Responses WebSocket 进程内连接池与自愈状态表（按宿主记录 shun / no_delta / too_big）。
pub struct UpstreamWsPool {
    config: UpstreamWsConfig,
    pool: Mutex<HashMap<String, PooledEntry>>,
    shun: Mutex<HashMap<String, Instant>>,
    no_delta: Mutex<HashMap<String, Instant>>,
    too_big: Mutex<HashMap<String, TooBigRecord>>,
}

impl Default for UpstreamWsPool {
    fn default() -> Self {
        Self::new(UpstreamWsConfig::default())
    }
}

impl UpstreamWsPool {
    pub fn new(config: UpstreamWsConfig) -> Self {
        Self {
            config,
            pool: Mutex::new(HashMap::new()),
            shun: Mutex::new(HashMap::new()),
            no_delta: Mutex::new(HashMap::new()),
            too_big: Mutex::new(HashMap::new()),
        }
    }

    pub fn is_shunned(&self, host: &str) -> bool {
        let mut guard = self.shun.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(host).copied() {
            Some(until) if Instant::now() < until => true,
            Some(_) => {
                guard.remove(host);
                false
            }
            None => false,
        }
    }

    pub fn mark_shunned(&self, host: &str, duration: Duration) {
        let mut guard = self.shun.lock().unwrap_or_else(|e| e.into_inner());
        let deadline = Instant::now() + duration;
        guard
            .entry(host.to_string())
            .and_modify(|existing| {
                if deadline > *existing {
                    *existing = deadline;
                }
            })
            .or_insert(deadline);
    }

    pub fn mark_relay_shunned(&self, host: &str) {
        self.mark_shunned(host, self.config.shun_relay);
    }

    pub fn is_no_delta(&self, host: &str) -> bool {
        let mut guard = self.no_delta.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(host).copied() {
            Some(until) if Instant::now() < until => true,
            Some(_) => {
                guard.remove(host);
                false
            }
            None => false,
        }
    }

    pub fn mark_no_delta(&self, host: &str) {
        let mut guard = self.no_delta.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(host.to_string(), Instant::now() + self.config.no_delta_ttl);
    }

    pub fn is_too_big(&self, host: &str, size: usize) -> bool {
        let mut guard = self.too_big.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(host) {
            Some(rec) if Instant::now() < rec.until => size >= rec.threshold_bytes,
            Some(_) => {
                guard.remove(host);
                false
            }
            None => false,
        }
    }

    pub fn mark_too_big(&self, host: &str, size: usize) {
        let mut guard = self.too_big.lock().unwrap_or_else(|e| e.into_inner());
        let until = Instant::now() + self.config.too_big_ttl;
        guard
            .entry(host.to_string())
            .and_modify(|rec| {
                if Instant::now() >= rec.until || size < rec.threshold_bytes {
                    rec.threshold_bytes = size;
                }
                rec.until = until;
            })
            .or_insert(TooBigRecord {
                threshold_bytes: size,
                until,
            });
    }

    pub fn clear(&self) {
        self.pool.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.shun.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.no_delta
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.too_big
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    pub fn pooled_count(&self) -> usize {
        self.pool.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    fn prune_expired_locked(&self, guard: &mut HashMap<String, PooledEntry>, now: Instant) {
        guard.retain(|_, v| {
            now.duration_since(v.last_used) < self.config.keep_idle
                && now.duration_since(v.opened) < self.config.keep_age
        });
    }

    async fn take_kept(&self, key: &str) -> Option<KeptSocket> {
        if key.is_empty() {
            return None;
        }
        let entry = {
            let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            self.prune_expired_locked(&mut guard, now);
            guard.remove(key)?
        };
        let (reply_tx, reply_rx) = oneshot::channel();
        if entry.takeover.send(reply_tx).is_err() {
            return None;
        }
        let socket = reply_rx.await.ok()??;
        Some(KeptSocket {
            socket,
            opened: entry.opened,
            reply_id: entry.reply_id,
            non_input_fields: entry.non_input_fields,
            input_digests: entry.input_digests,
            output_digests: entry.output_digests,
        })
    }

    /// 将健康长连接放回池中，并启动轻量后台保活泵：空闲期间自动回复服务端 Ping、遇到 Close/超时立即回收并移出池。
    fn put_kept(self: &Arc<Self>, key: String, kept: KeptSocket) {
        if key.is_empty() {
            return;
        }
        let now = Instant::now();
        let Some(age_rem) = self
            .config
            .keep_age
            .checked_sub(now.duration_since(kept.opened))
        else {
            return;
        };
        let idle_wait = self.config.keep_idle.min(age_rem);
        let (takeover_tx, mut takeover_rx) =
            oneshot::channel::<oneshot::Sender<Option<UpstreamSocket>>>();

        let entry = PooledEntry {
            takeover: takeover_tx,
            opened: kept.opened,
            last_used: now,
            reply_id: kept.reply_id,
            non_input_fields: kept.non_input_fields,
            input_digests: kept.input_digests,
            output_digests: kept.output_digests,
        };

        {
            let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
            self.prune_expired_locked(&mut guard, now);
            while guard.len() >= self.config.keep_max {
                if let Some(oldest_key) = guard
                    .iter()
                    .min_by_key(|(_, v)| v.last_used)
                    .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest_key);
                } else {
                    break;
                }
            }
            guard.insert(key.clone(), entry);
        }

        let pool_weak = Arc::downgrade(self);
        let mut socket = kept.socket;
        tokio::spawn(async move {
            let deadline = tokio::time::Instant::now() + idle_wait;
            loop {
                tokio::select! {
                    biased;
                    req = &mut takeover_rx => {
                        if let Ok(reply) = req {
                            let _ = reply.send(Some(socket));
                        } else {
                            let _ = socket.close(None).await;
                        }
                        return;
                    }
                    _ = tokio::time::sleep_until(deadline) => {
                        let _ = socket.close(None).await;
                        break;
                    }
                    msg = socket.next() => {
                        match msg {
                            Some(Ok(WsMessage::Ping(payload))) => {
                                if socket.send(WsMessage::Pong(payload)).await.is_err() {
                                    break;
                                }
                            }
                            Some(Ok(WsMessage::Pong(_))) | Some(Ok(WsMessage::Frame(_))) => {}
                            Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => {
                                break;
                            }
                            Some(Ok(_)) => {
                                // 空闲期意外收到数据帧说明协议不同步，主动淘汰该连接。
                                let _ = socket.close(None).await;
                                break;
                            }
                        }
                    }
                }
            }
            if let Some(pool) = pool_weak.upgrade() {
                let mut guard = pool.pool.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(existing) = guard.get(&key) {
                    if existing.opened == kept.opened {
                        guard.remove(&key);
                    }
                }
            }
        });
    }

    /// 通过上游 Responses WebSocket 连接池发送流式请求；支持增量 `previous_response_id` 续传与首字节前自愈。
    pub async fn send_responses_stream(
        self: &Arc<Self>,
        endpoint_http_url: &str,
        api_key: &str,
        user_agent: &str,
        forwarded_headers: &HeaderMap,
        request_body: &Value,
    ) -> UpstreamWsOutcome {
        let Some((ws_url, host_key, path_key)) = http_to_ws_url(endpoint_http_url) else {
            return UpstreamWsOutcome::FallbackToHttp {
                reason: "invalid upstream url for websocket".to_string(),
                shun_relay_host: None,
            };
        };

        if self.is_shunned(&host_key) {
            return UpstreamWsOutcome::FallbackToHttp {
                reason: format!("host {host_key} is currently shunned for websocket"),
                shun_relay_host: None,
            };
        }

        let Some(body_obj) = request_body.as_object() else {
            return UpstreamWsOutcome::FallbackToHttp {
                reason: "request body is not a JSON object".to_string(),
                shun_relay_host: None,
            };
        };

        let is_official_openai = is_official_openai_host(endpoint_http_url);

        // 若调用方已显式携带 `previous_response_id`（例如有状态 HTTP SDK 客户端），
        // 必须原样保留该字段，且跳过会话池复用与入池（对齐 Magpie `codexShape`）。
        let caller_prev_id = body_obj
            .get("previous_response_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let session_key = if caller_prev_id.is_some() {
            String::new()
        } else {
            compute_session_key(
                &ws_url,
                &host_key,
                &path_key,
                api_key,
                forwarded_headers,
                body_obj,
            )
        };

        let full_fields = extract_non_input_fields(body_obj);
        let full_input_digests = extract_input_digests(body_obj);
        let full_frame = build_ws_create_frame(body_obj, caller_prev_id.as_deref(), None);
        let Ok(full_text) = serde_json::to_string(&full_frame) else {
            return UpstreamWsOutcome::FallbackToHttp {
                reason: "failed to serialize full websocket request".to_string(),
                shun_relay_host: None,
            };
        };

        // 先尝试复用已有会话长连接并计算增量 delta（无状态或 caller 自带 prev_id 时不复用池）。
        if let Some(kept) = self.take_kept(&session_key).await {
            let delta = if !self.is_no_delta(&host_key) {
                try_compute_delta(&kept, &full_fields, &full_input_digests, body_obj)
            } else {
                None
            };
            let (send_text, expected_prev_id, transport) =
                if let Some((prev_id, delta_items)) = delta {
                    let delta_frame =
                        build_ws_create_frame(body_obj, Some(&prev_id), Some(delta_items));
                    match serde_json::to_string(&delta_frame) {
                        Ok(txt) => (txt, Some(prev_id), UpstreamTransportKind::WsDelta),
                        Err(_) => (full_text.clone(), None, UpstreamTransportKind::Ws),
                    }
                } else {
                    (full_text.clone(), None, UpstreamTransportKind::Ws)
                };

            if self.is_too_big(&host_key, send_text.len()) {
                let mut sock = kept.socket;
                let _ = sock.close(None).await;
                return UpstreamWsOutcome::FallbackToHttp {
                    reason: format!(
                        "payload {} bytes exceeds host ws-frame-size threshold",
                        send_text.len()
                    ),
                    shun_relay_host: None,
                };
            }

            match self
                .run_turn_on_socket(
                    kept.socket,
                    kept.opened,
                    &host_key,
                    &session_key,
                    send_text,
                    expected_prev_id.as_deref(),
                    transport,
                    full_fields.clone(),
                    full_input_digests.clone(),
                    true,
                    is_official_openai,
                )
                .await
            {
                TurnAttempt::Ready(outcome) => return outcome,
                TurnAttempt::DeltaIgnored => {
                    // 服务端忽略 previous_response_id：24h 内对该宿主改发全量，首字节前丢弃旧连接并新建 WS 重发。
                    self.mark_no_delta(&host_key);
                }
                TurnAttempt::TooBig(size) => {
                    self.mark_too_big(&host_key, size);
                    return UpstreamWsOutcome::FallbackToHttp {
                        reason: format!("upstream closed due to frame size limit ({size} bytes)"),
                        shun_relay_host: None,
                    };
                }
                TurnAttempt::RetryFresh(_) => {
                    // 复用连接失效（服务端断开/任意首帧业务错误/心跳超时），改用全新 WS 整包重试一次。
                }
                TurnAttempt::FallbackHttp {
                    reason,
                    shun_relay_host,
                } => {
                    return UpstreamWsOutcome::FallbackToHttp {
                        reason,
                        shun_relay_host,
                    };
                }
            }
        }

        // 无可用复用连接或复用连接首字节前失败：新建上游 WS 发送完整请求。
        if self.is_too_big(&host_key, full_text.len()) {
            return UpstreamWsOutcome::FallbackToHttp {
                reason: format!(
                    "payload {} bytes exceeds host ws-frame-size threshold",
                    full_text.len()
                ),
                shun_relay_host: None,
            };
        }

        let socket = match self
            .dial_upstream_ws(
                &ws_url,
                &host_key,
                api_key,
                user_agent,
                forwarded_headers,
                is_official_openai,
            )
            .await
        {
            Ok(sock) => sock,
            Err(reason) => {
                return UpstreamWsOutcome::FallbackToHttp {
                    reason,
                    shun_relay_host: None,
                };
            }
        };

        match self
            .run_turn_on_socket(
                socket,
                Instant::now(),
                &host_key,
                &session_key,
                full_text,
                None,
                UpstreamTransportKind::Ws,
                full_fields,
                full_input_digests,
                false,
                is_official_openai,
            )
            .await
        {
            TurnAttempt::Ready(outcome) => outcome,
            TurnAttempt::TooBig(size) => {
                self.mark_too_big(&host_key, size);
                UpstreamWsOutcome::FallbackToHttp {
                    reason: format!("upstream closed due to frame size limit ({size} bytes)"),
                    shun_relay_host: None,
                }
            }
            TurnAttempt::DeltaIgnored => UpstreamWsOutcome::FallbackToHttp {
                reason: "fresh upstream websocket ignored delta".to_string(),
                shun_relay_host: None,
            },
            TurnAttempt::RetryFresh(reason) => UpstreamWsOutcome::FallbackToHttp {
                reason,
                shun_relay_host: None,
            },
            TurnAttempt::FallbackHttp {
                reason,
                shun_relay_host,
            } => UpstreamWsOutcome::FallbackToHttp {
                reason,
                shun_relay_host,
            },
        }
    }

    async fn dial_upstream_ws(
        &self,
        ws_url: &str,
        host_key: &str,
        api_key: &str,
        user_agent: &str,
        forwarded_headers: &HeaderMap,
        is_official_openai: bool,
    ) -> Result<UpstreamSocket, String> {
        let mut req = ws_url
            .into_client_request()
            .map_err(|e| format!("failed to build ws request: {e}"))?;
        let headers = req.headers_mut();
        headers.insert(
            HeaderName::from_static("openai-beta"),
            HeaderValue::from_static(CODEX_WS_BETA_HEADER),
        );
        let key = api_key.trim();
        if !key.is_empty() {
            if let Ok(val) = HeaderValue::from_str(&format!("Bearer {key}")) {
                headers.insert(AUTHORIZATION, val);
            }
        }
        let ua = if user_agent.trim().is_empty() {
            format!("Elves/{}", env!("CARGO_PKG_VERSION"))
        } else {
            user_agent.trim().to_string()
        };
        if let Ok(val) = HeaderValue::from_str(&ua) {
            headers.insert(USER_AGENT, val);
        }
        for (name, value) in forwarded_headers {
            let lower = name.as_str().to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "session-id"
                    | "session_id"
                    | "thread-id"
                    | "thread_id"
                    | "originator"
                    | "x-openai-subagent"
                    | "x-codex-parent-thread-id"
                    | "x-codex-turn-metadata"
                    | "x-client-request-id"
            ) {
                headers.insert(name.clone(), value.clone());
            }
        }

        let mut ws_cfg = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
        ws_cfg.max_message_size = Some(MAX_WS_MESSAGE_BYTES);
        ws_cfg.max_frame_size = Some(MAX_WS_MESSAGE_BYTES);

        let connect_fut = connect_ws_with_optional_proxy(ws_url, req, ws_cfg);
        match tokio::time::timeout(self.config.dial_timeout, connect_fut).await {
            Ok(Ok((socket, _response))) => Ok(socket),
            Ok(Err(WsError::Http(resp))) => {
                let status = resp.status().as_u16();
                // 官方 api.openai.com 不因 401/403/429/5xx 拉黑 6 小时；第三方中转也不因单 Key 401/403 污染整个域名 6 小时。
                if is_official_openai {
                    if !matches!(status, 401 | 403 | 429) && status < 500 {
                        self.mark_shunned(host_key, self.config.shun_transient);
                    }
                } else if status == 429 || status >= 500 {
                    self.mark_shunned(host_key, self.config.shun_transient);
                } else if !matches!(status, 401 | 403) {
                    self.mark_shunned(host_key, self.config.shun_relay);
                }
                Err(format!(
                    "upstream websocket handshake rejected with HTTP {status}"
                ))
            }
            Ok(Err(err)) => {
                self.mark_shunned(host_key, self.config.shun_transient);
                Err(format!("upstream websocket connect error: {err}"))
            }
            Err(_) => {
                self.mark_shunned(host_key, self.config.shun_transient);
                Err("upstream websocket handshake timed out".to_string())
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_turn_on_socket(
        self: &Arc<Self>,
        mut socket: UpstreamSocket,
        opened: Instant,
        host_key: &str,
        session_key: &str,
        send_text: String,
        expected_prev_id: Option<&str>,
        transport: UpstreamTransportKind,
        full_fields: BTreeMap<String, String>,
        full_input_digests: Vec<String>,
        is_kept: bool,
        is_official_openai: bool,
    ) -> TurnAttempt {
        let payload_len = send_text.len();
        match tokio::time::timeout(
            DEFAULT_WRITE_TIMEOUT,
            socket.send(WsMessage::Text(send_text.into())),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(err)) => return classify_ws_err(err, payload_len),
            Err(_) => {
                let _ = socket.close(None).await;
                return TurnAttempt::RetryFresh("upstream websocket send timed out".to_string());
            }
        }

        // 复用连接写入后立即发一次探活 Ping（对齐 Magpie `k.probed()`），避免在半开连接上白等 ping_quiet + pong_wait。
        let mut initial_ping_in_flight = false;
        if is_kept {
            match tokio::time::timeout(
                Duration::from_secs(5),
                socket.send(WsMessage::Ping(Bytes::from_static(b"elves-probe"))),
            )
            .await
            {
                Ok(Ok(())) => initial_ping_in_flight = true,
                _ => {
                    let _ = socket.close(None).await;
                    return TurnAttempt::RetryFresh(
                        "kept socket probe ping write failed".to_string(),
                    );
                }
            }
        }

        let prelude = match self
            .read_turn_prelude(
                &mut socket,
                host_key,
                payload_len,
                expected_prev_id,
                is_kept,
                is_official_openai,
                initial_ping_in_flight,
            )
            .await
        {
            Ok(prelude) => prelude,
            Err(attempt) => return attempt,
        };

        let (tx, rx) = mpsc::channel::<Result<Bytes, anyhow::Error>>(64);
        let pool = Arc::clone(self);
        let session_key_owned = session_key.to_string();
        let host_owned = host_key.to_string();

        tokio::spawn(async move {
            pump_ws_turn_stream(
                pool,
                socket,
                opened,
                host_owned,
                session_key_owned,
                payload_len,
                full_fields,
                full_input_digests,
                prelude,
                tx,
            )
            .await;
        });

        let stream = futures_util::stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|item| (item, rx))
        });
        TurnAttempt::Ready(UpstreamWsOutcome::Stream {
            transport,
            stream: Box::pin(stream),
        })
    }

    /// 读取前导帧直至确认首条有效事件（或错误），避免在向调用方发送首字节前泄露中间态。
    #[allow(clippy::too_many_arguments)]
    async fn read_turn_prelude(
        &self,
        socket: &mut UpstreamSocket,
        host_key: &str,
        payload_len: usize,
        expected_prev_id: Option<&str>,
        is_kept: bool,
        is_official_openai: bool,
        mut initial_ping_in_flight: bool,
    ) -> Result<TurnPrelude, TurnAttempt> {
        let mut prelude = TurnPrelude::new();
        let mut delta_verified = expected_prev_id.is_none();
        let initial_pong_wait = self.config.pong_wait
            + Duration::from_secs(((payload_len / (8 * 1024)) as u64).min(60));

        loop {
            let outcome = read_next_ws_text(
                socket,
                self.config.ping_quiet,
                if initial_ping_in_flight {
                    initial_pong_wait
                } else {
                    self.config.pong_wait
                },
                initial_ping_in_flight,
            )
            .await;
            initial_ping_in_flight = false;

            match outcome {
                WsReadOutcome::Text(text) => {
                    let parsed = serde_json::from_str::<Value>(&text).ok();
                    let event_type = parsed
                        .as_ref()
                        .and_then(|v| v.get("type"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);

                    // 丢弃 WS 内部计时事件，避免作为 SSE 下发。
                    if event_type.as_deref() == Some("responsesapi.websocket_timing") {
                        continue;
                    }

                    // 错误帧处理（含 response.completed 内嵌 status == "failed" 或非空 response.error）。
                    if matches!(event_type.as_deref(), Some("error" | "response.failed"))
                        || ws_event_is_embedded_failure(parsed.as_ref())
                    {
                        let _ = socket.close(None).await;
                        return Err(classify_ws_prelude_error(
                            parsed.as_ref(),
                            &text,
                            host_key,
                            is_kept,
                            is_official_openai,
                        ));
                    }

                    // 元数据帧（不参与首帧 delta 校验，原样留待放行）。
                    let is_metadata = matches!(
                        event_type.as_deref(),
                        Some("codex.rate_limits" | "codex.response.metadata")
                    );

                    // 严格增量回显检查（Magpie codexDeltaIgnored）：
                    // 若发送了 previous_response_id，首条非元数据帧必须为 response.created 且准确回显相同 ID，
                    // 否则立即丢弃连接并切 24h 整包，绝不放行失忆回复。
                    if !delta_verified && !is_metadata {
                        let echoed = if event_type.as_deref() == Some("response.created") {
                            parsed.as_ref().and_then(|v| {
                                v.pointer("/response/previous_response_id")
                                    .or_else(|| v.get("previous_response_id"))
                                    .and_then(Value::as_str)
                            })
                        } else {
                            None
                        };
                        if echoed != expected_prev_id {
                            let _ = socket.close(None).await;
                            return Err(TurnAttempt::DeltaIgnored);
                        }
                        delta_verified = true;
                    }

                    prelude.track_event(event_type.as_deref(), parsed.as_ref());
                    let ready = delta_verified
                        && matches!(
                            event_type.as_deref(),
                            Some(
                                "response.created"
                                    | "response.in_progress"
                                    | "response.output_text.delta"
                                    | "response.completed"
                                    | "response.done"
                                    | "response.incomplete"
                                    | "response.cancelled"
                                    | "response.canceled"
                            )
                        );
                    prelude.frames.push((event_type, text));
                    if ready {
                        return Ok(prelude);
                    }
                }
                WsReadOutcome::Closed(Some(CloseCode::Size)) => {
                    return Err(TurnAttempt::TooBig(payload_len));
                }
                WsReadOutcome::Closed(_) => {
                    return Err(TurnAttempt::RetryFresh(
                        "socket closed before first frame".to_string(),
                    ));
                }
                WsReadOutcome::Error(err) => {
                    return Err(classify_ws_err(err, payload_len));
                }
                WsReadOutcome::Dead(reason) => {
                    let _ = socket.close(None).await;
                    return Err(TurnAttempt::RetryFresh(reason));
                }
            }
        }
    }
}

struct TurnPrelude {
    frames: Vec<(Option<String>, String)>,
    output_digests: Vec<String>,
    output_digests_valid: bool,
    completed_id: Option<String>,
}

impl TurnPrelude {
    fn new() -> Self {
        Self {
            frames: Vec::new(),
            output_digests: Vec::new(),
            output_digests_valid: true,
            completed_id: None,
        }
    }

    fn track_event(&mut self, event_type: Option<&str>, parsed: Option<&Value>) {
        if event_type == Some("response.output_item.done") {
            match parsed.and_then(|v| v.get("item")) {
                Some(item) if item.is_object() => {
                    self.output_digests.push(canonical_item_digest(item));
                }
                _ => {
                    self.output_digests_valid = false;
                }
            }
        }
        if ws_event_is_embedded_failure(parsed) {
            self.completed_id = None;
            self.output_digests_valid = false;
            return;
        }
        if matches!(event_type, Some("response.completed" | "response.done")) {
            self.completed_id = parsed
                .and_then(|v| v.pointer("/response/id").and_then(Value::as_str))
                .map(ToOwned::to_owned);
            if self.output_digests.is_empty() {
                if let Some(arr) =
                    parsed.and_then(|v| v.pointer("/response/output").and_then(Value::as_array))
                {
                    for item in arr {
                        self.output_digests.push(canonical_item_digest(item));
                    }
                }
            }
        }
    }
}

fn ws_event_is_embedded_failure(parsed: Option<&Value>) -> bool {
    let Some(val) = parsed else {
        return false;
    };
    val.pointer("/response/status").and_then(Value::as_str) == Some("failed")
        || super::stream_guard::non_null_response_error(val).is_some()
}

fn classify_ws_prelude_error(
    parsed: Option<&Value>,
    raw_text: &str,
    host_key: &str,
    is_kept: bool,
    is_official_openai: bool,
) -> TurnAttempt {
    let raw_status = parsed.and_then(extract_ws_error_status);
    let status = raw_status.unwrap_or(502);
    let code = parsed
        .and_then(super::stream_guard::extract_sse_error_code)
        .unwrap_or_default();

    // 复用连接首字节前收到任意错误帧，直接放弃旧连接并整包新建重发（对齐 Magpie `codex_socket.go`）。
    if is_kept {
        return TurnAttempt::RetryFresh(format!(
            "kept socket pre-first-byte error (status={status}, code={code})"
        ));
    }

    // 连接上限错误无论新旧连接均静默回退 HTTP POST。
    if matches!(
        code.as_str(),
        "websocket_connection_limit_reached" | "connection_limit_exceeded"
    ) {
        return TurnAttempt::FallbackHttp {
            reason: format!("upstream websocket limit reached: {code}"),
            shun_relay_host: None,
        };
    }

    // 第三方中转站新建 WS 后首帧报错（或无合法 4xx/5xx 状态码）：
    // 除 429 严格透传外，优先回退 HTTP POST 验证；若 HTTP 成功则标记该宿主 6h 冷却。
    if status != 429 && (!is_official_openai || raw_status.is_none()) {
        return TurnAttempt::FallbackHttp {
            reason: format!("relay websocket first-frame error {status}"),
            shun_relay_host: Some(host_key.to_string()),
        };
    }

    let headers = parsed.map(extract_ws_error_headers).unwrap_or_default();
    let body = unwrap_ws_error_body(parsed, raw_text);
    TurnAttempt::Ready(UpstreamWsOutcome::UpstreamError {
        status,
        body,
        headers,
    })
}

/// 后台流式泵送任务：冲刷前导帧、持续转发上游 WS 事件为 SSE，并在健康完成时将连接放回粘性池。
#[allow(clippy::too_many_arguments)]
async fn pump_ws_turn_stream(
    pool: Arc<UpstreamWsPool>,
    mut socket: UpstreamSocket,
    opened: Instant,
    host_owned: String,
    session_key_owned: String,
    payload_len: usize,
    full_fields: BTreeMap<String, String>,
    full_input_digests: Vec<String>,
    mut prelude: TurnPrelude,
    tx: mpsc::Sender<Result<Bytes, anyhow::Error>>,
) {
    let ping_quiet = pool.config.ping_quiet;
    let pong_wait = pool.config.pong_wait;
    let mut already_terminal = false;

    for (ev, data) in std::mem::take(&mut prelude.frames) {
        if is_terminal_ws_event(ev.as_deref()) {
            already_terminal = true;
        }
        let sse = format_sse_frame(ev.as_deref(), &data);
        if tx.send(Ok(Bytes::from(sse))).await.is_err() {
            let _ = socket.close(None).await;
            return;
        }
    }

    if !already_terminal {
        loop {
            let next = tokio::select! {
                biased;
                _ = tx.closed() => {
                    let _ = socket.close(None).await;
                    return;
                }
                res = read_next_ws_text(&mut socket, ping_quiet, pong_wait, false) => res,
            };

            match next {
                WsReadOutcome::Text(text) => {
                    let parsed = serde_json::from_str::<Value>(&text).ok();
                    let event_type = parsed
                        .as_ref()
                        .and_then(|v| v.get("type"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);

                    if event_type.as_deref() == Some("responsesapi.websocket_timing") {
                        continue;
                    }

                    prelude.track_event(event_type.as_deref(), parsed.as_ref());
                    let is_end = is_terminal_ws_event(event_type.as_deref());
                    let sse = format_sse_frame(event_type.as_deref(), &text);
                    if tx.send(Ok(Bytes::from(sse))).await.is_err() {
                        let _ = socket.close(None).await;
                        return;
                    }
                    if is_end {
                        break;
                    }
                }
                WsReadOutcome::Closed(Some(CloseCode::Size)) => {
                    pool.mark_too_big(&host_owned, payload_len);
                    let _ = tx
                        .send(Err(anyhow::anyhow!(
                            "upstream websocket closed due to frame size limit"
                        )))
                        .await;
                    return;
                }
                WsReadOutcome::Closed(code) => {
                    // 未收到终态事件即断链必须显式报错，避免下游永久挂起或误判正常结束。
                    let _ = tx
                        .send(Err(anyhow::anyhow!(
                            "upstream websocket closed before terminal event ({code:?})"
                        )))
                        .await;
                    return;
                }
                WsReadOutcome::Error(err) => {
                    let _ = tx
                        .send(Err(anyhow::anyhow!("upstream websocket read error: {err}")))
                        .await;
                    return;
                }
                WsReadOutcome::Dead(reason) => {
                    let _ = socket.close(None).await;
                    let _ = tx
                        .send(Err(anyhow::anyhow!(
                            "upstream websocket dead socket: {reason}"
                        )))
                        .await;
                    return;
                }
            }
        }
    }

    // 仅当收到完整的 response.completed 与合法 output_digests 时将健康长连接放回会话粘性池。
    if prelude.output_digests_valid {
        if let Some(reply_id) = prelude.completed_id.filter(|id| !id.is_empty()) {
            pool.put_kept(
                session_key_owned,
                KeptSocket {
                    socket,
                    opened,
                    reply_id,
                    non_input_fields: full_fields,
                    input_digests: full_input_digests,
                    output_digests: prelude.output_digests,
                },
            );
            return;
        }
    }
    let _ = socket.close(None).await;
}

fn is_terminal_ws_event(event: Option<&str>) -> bool {
    matches!(
        event,
        Some(
            "response.completed"
                | "response.done"
                | "response.incomplete"
                | "response.failed"
                | "response.cancelled"
                | "response.canceled"
                | "error"
        )
    )
}

fn extract_ws_error_status(val: &Value) -> Option<u16> {
    super::stream_guard::extract_explicit_numeric_error_status(val).or_else(|| {
        (super::stream_guard::extract_structured_kind_error_status(val) == Some(429)).then_some(429)
    })
}

fn extract_ws_error_headers(val: &Value) -> Vec<(String, String)> {
    super::stream_guard::merge_sse_error_headers(&[], Some(val))
}

fn unwrap_ws_error_body(parsed: Option<&Value>, raw_text: &str) -> Vec<u8> {
    if let Some(v) = parsed {
        if let Some(err) = v.get("error").filter(|e| e.is_object()) {
            return serde_json::to_vec(&json!({ "error": err }))
                .unwrap_or_else(|_| raw_text.as_bytes().to_vec());
        }
        if let Some(err) = v.pointer("/response/error").filter(|e| e.is_object()) {
            return serde_json::to_vec(&json!({ "error": err }))
                .unwrap_or_else(|_| raw_text.as_bytes().to_vec());
        }
    }
    raw_text.as_bytes().to_vec()
}

/// 若配置了 `HTTPS_PROXY`/`HTTP_PROXY` 环境变量且目标不在 `NO_PROXY` 中，经 HTTP `CONNECT` 隧道建连；否则直连。
async fn connect_ws_with_optional_proxy(
    ws_url: &str,
    req: tokio_tungstenite::tungstenite::handshake::client::Request,
    ws_cfg: tokio_tungstenite::tungstenite::protocol::WebSocketConfig,
) -> Result<
    (
        UpstreamSocket,
        tokio_tungstenite::tungstenite::handshake::client::Response,
    ),
    WsError,
> {
    if let Some((proxy_url, target_host, target_port)) = resolve_env_http_proxy(ws_url) {
        if let Ok(tcp) = dial_via_http_connect(&proxy_url, &target_host, target_port).await {
            return tokio_tungstenite::client_async_tls_with_config(req, tcp, Some(ws_cfg), None)
                .await;
        }
    }
    tokio_tungstenite::connect_async_with_config(req, Some(ws_cfg), false).await
}

fn resolve_env_http_proxy(ws_url: &str) -> Option<(reqwest::Url, String, u16)> {
    let parsed = reqwest::Url::parse(ws_url).ok()?;
    let host = parsed.host_str()?;
    let lower_host = host.to_ascii_lowercase();
    if lower_host == "localhost"
        || lower_host == "127.0.0.1"
        || lower_host == "::1"
        || lower_host == "[::1]"
    {
        return None;
    }
    if is_no_proxy_match(&lower_host) {
        return None;
    }
    let is_tls = parsed.scheme().eq_ignore_ascii_case("wss");
    let raw_proxy = if is_tls {
        std::env::var("HTTPS_PROXY")
            .or_else(|_| std::env::var("https_proxy"))
            .or_else(|_| std::env::var("ALL_PROXY"))
            .or_else(|_| std::env::var("all_proxy"))
            .ok()
    } else {
        std::env::var("HTTP_PROXY")
            .or_else(|_| std::env::var("http_proxy"))
            .or_else(|_| std::env::var("ALL_PROXY"))
            .or_else(|_| std::env::var("all_proxy"))
            .ok()
    }?;
    let proxy_url = reqwest::Url::parse(raw_proxy.trim()).ok()?;
    if !matches!(proxy_url.scheme(), "http" | "https") {
        return None;
    }
    let target_port = parsed
        .port_or_known_default()
        .unwrap_or(if is_tls { 443 } else { 80 });
    Some((proxy_url, host.to_string(), target_port))
}

fn is_no_proxy_match(host_lower: &str) -> bool {
    let raw = std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .unwrap_or_default();
    for entry in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if entry == "*" {
            return true;
        }
        let pattern = entry.trim_start_matches('.').to_ascii_lowercase();
        let pattern_host = pattern.split(':').next().unwrap_or(&pattern);
        if host_lower == pattern_host || host_lower.ends_with(&format!(".{pattern_host}")) {
            return true;
        }
    }
    false
}

async fn dial_via_http_connect(
    proxy_url: &reqwest::Url,
    target_host: &str,
    target_port: u16,
) -> std::io::Result<TcpStream> {
    let proxy_host = proxy_url.host_str().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing proxy host")
    })?;
    let proxy_port = proxy_url.port_or_known_default().unwrap_or(8080);
    let mut stream = TcpStream::connect((proxy_host, proxy_port)).await?;
    let mut connect_req = format!(
        "CONNECT {target_host}:{target_port} HTTP/1.1\r\nHost: {target_host}:{target_port}\r\nProxy-Connection: Keep-Alive\r\n"
    );
    if !proxy_url.username().is_empty() || proxy_url.password().is_some() {
        let creds = format!(
            "{}:{}",
            proxy_url.username(),
            proxy_url.password().unwrap_or_default()
        );
        let encoded = base64::engine::general_purpose::STANDARD.encode(creds.as_bytes());
        connect_req.push_str(&format!("Proxy-Authorization: Basic {encoded}\r\n"));
    }
    connect_req.push_str("\r\n");
    stream.write_all(connect_req.as_bytes()).await?;

    let mut resp_buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 256];
    loop {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "proxy closed during CONNECT",
            ));
        }
        resp_buf.extend_from_slice(&chunk[..n]);
        if resp_buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if resp_buf.len() > 16 * 1024 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "proxy CONNECT header too large",
            ));
        }
    }
    let header_str = String::from_utf8_lossy(&resp_buf);
    let first_line = header_str.lines().next().unwrap_or_default();
    let status_ok = first_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .is_some_and(|code| (200..300).contains(&code));
    if !status_ok {
        return Err(std::io::Error::other(format!(
            "proxy CONNECT rejected: {first_line}"
        )));
    }
    Ok(stream)
}

enum TurnAttempt {
    Ready(UpstreamWsOutcome),
    DeltaIgnored,
    TooBig(usize),
    RetryFresh(String),
    FallbackHttp {
        reason: String,
        shun_relay_host: Option<String>,
    },
}

enum WsReadOutcome {
    Text(String),
    Closed(Option<CloseCode>),
    Error(WsError),
    Dead(String),
}

/// 带应用层 Ping/Pong 死连接探活的 WS 帧读取器（Magpie `codex_socket_alive.go`）：
/// 静默超过 `ping_quiet`（默认 30s）后发 Ping，再等待 `pong_wait`（默认 20s）；
/// 复用连接刚发完首帧时 `initial_ping_in_flight = true`，直接按 `pong_wait` 探活。
async fn read_next_ws_text(
    socket: &mut UpstreamSocket,
    ping_quiet: Duration,
    pong_wait: Duration,
    initial_ping_in_flight: bool,
) -> WsReadOutcome {
    let mut ping_in_flight = initial_ping_in_flight;
    loop {
        let wait = if ping_in_flight {
            pong_wait
        } else {
            ping_quiet
        };
        match tokio::time::timeout(wait, socket.next()).await {
            Ok(Some(Ok(WsMessage::Text(text)))) => {
                return WsReadOutcome::Text(text.to_string());
            }
            Ok(Some(Ok(WsMessage::Binary(bin)))) => {
                if let Ok(text) = String::from_utf8(bin.to_vec()) {
                    return WsReadOutcome::Text(text);
                }
            }
            Ok(Some(Ok(WsMessage::Ping(payload)))) => {
                ping_in_flight = false;
                let _ = socket.send(WsMessage::Pong(payload)).await;
            }
            Ok(Some(Ok(WsMessage::Pong(_)))) => {
                ping_in_flight = false;
            }
            Ok(Some(Ok(WsMessage::Close(frame)))) => {
                return WsReadOutcome::Closed(frame.map(|f| f.code));
            }
            Ok(Some(Ok(WsMessage::Frame(_)))) => {}
            Ok(Some(Err(err))) => return WsReadOutcome::Error(err),
            Ok(None) => return WsReadOutcome::Closed(None),
            Err(_) => {
                if ping_in_flight {
                    return WsReadOutcome::Dead(format!(
                        "no pong or frame within {}s after ping",
                        pong_wait.as_secs()
                    ));
                }
                if let Err(err) = socket
                    .send(WsMessage::Ping(Bytes::from_static(b"elves")))
                    .await
                {
                    return WsReadOutcome::Error(err);
                }
                ping_in_flight = true;
            }
        }
    }
}

fn classify_ws_err(err: WsError, payload_len: usize) -> TurnAttempt {
    if let WsError::Capacity(_) = err {
        return TurnAttempt::TooBig(payload_len);
    }
    let msg = err.to_string();
    if elves_protocol_types::classify_websocket_error_text(&msg)
        == elves_protocol_types::ElvesErrorKind::PayloadTooLarge
    {
        return TurnAttempt::TooBig(payload_len);
    }
    TurnAttempt::RetryFresh(msg)
}

fn http_to_ws_url(http_url: &str) -> Option<(String, String, String)> {
    let mut parsed = reqwest::Url::parse(http_url).ok()?;
    match parsed.scheme() {
        "https" => parsed.set_scheme("wss").ok()?,
        "http" => parsed.set_scheme("ws").ok()?,
        "wss" | "ws" => {}
        _ => return None,
    }
    let host = parsed.host_str()?.to_string();
    let host_key = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    };
    let path_key = parsed.path().to_string();
    Some((parsed.to_string(), host_key, path_key))
}

fn compute_session_key(
    ws_url: &str,
    host_key: &str,
    path_key: &str,
    api_key: &str,
    headers: &HeaderMap,
    body_obj: &Map<String, Value>,
) -> String {
    let sid = header_str(headers, "session-id").or_else(|| header_str(headers, "session_id"));
    let tid = header_str(headers, "thread-id").or_else(|| header_str(headers, "thread_id"));
    let pck = body_obj
        .get("prompt_cache_key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if sid.is_none() && tid.is_none() && pck.is_none() {
        return String::new();
    }

    let mut hasher = Sha256::new();
    for piece in [
        ws_url.split("://").next().unwrap_or_default(),
        host_key,
        path_key,
        api_key.trim(),
        sid.unwrap_or_default(),
        tid.unwrap_or_default(),
        pck.unwrap_or_default(),
        header_str(headers, "x-openai-subagent").unwrap_or_default(),
        header_str(headers, "x-codex-parent-thread-id").unwrap_or_default(),
    ] {
        hasher.update(piece.as_bytes());
        hasher.update([0u8]);
    }
    format!("{:x}", hasher.finalize())
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn build_ws_create_frame(
    body_obj: &Map<String, Value>,
    previous_response_id: Option<&str>,
    override_input: Option<Vec<Value>>,
) -> Value {
    let mut map = body_obj.clone();
    map.remove("stream");
    map.remove("stream_options");
    map.insert("type".into(), json!("response.create"));
    if let Some(prev) = previous_response_id {
        map.insert("previous_response_id".into(), json!(prev));
    } else {
        map.remove("previous_response_id");
    }
    if let Some(items) = override_input {
        map.insert("input".into(), Value::Array(items));
    }
    Value::Object(map)
}

fn extract_non_input_fields(body_obj: &Map<String, Value>) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (k, v) in body_obj {
        if matches!(
            k.as_str(),
            "input"
                | "client_metadata"
                | "stream"
                | "stream_options"
                | "previous_response_id"
                | "type"
        ) {
            continue;
        }
        map.insert(k.clone(), canonical_json(v));
    }
    map
}

fn extract_input_digests(body_obj: &Map<String, Value>) -> Vec<String> {
    match body_obj.get("input") {
        Some(Value::Array(items)) => items.iter().map(canonical_item_digest).collect(),
        Some(Value::String(s)) => vec![canonical_item_digest(&json!({
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": s}]
        }))],
        _ => Vec::new(),
    }
}

/// 对比上次发送在该长连接上的非 input 字段与 (input + output) 前缀，匹配时返回 `(previous_response_id, 仅新增 input 项)`。
fn try_compute_delta(
    kept: &KeptSocket,
    current_fields: &BTreeMap<String, String>,
    current_input_digests: &[String],
    body_obj: &Map<String, Value>,
) -> Option<(String, Vec<Value>)> {
    if kept.reply_id.is_empty() || &kept.non_input_fields != current_fields {
        return None;
    }
    let items = body_obj.get("input")?.as_array()?;
    let expected_prefix_len = kept.input_digests.len() + kept.output_digests.len();
    if expected_prefix_len == 0 || current_input_digests.len() < expected_prefix_len {
        return None;
    }
    for (idx, digest) in kept.input_digests.iter().enumerate() {
        if &current_input_digests[idx] != digest {
            return None;
        }
    }
    let offset = kept.input_digests.len();
    for (idx, digest) in kept.output_digests.iter().enumerate() {
        if &current_input_digests[offset + idx] != digest {
            return None;
        }
    }
    let delta_items = items[expected_prefix_len..].to_vec();
    Some((kept.reply_id.clone(), delta_items))
}

fn canonical_item_digest(item: &Value) -> String {
    let normalized = strip_volatile_item_fields(item, 0);
    let canon = canonical_json(&normalized);
    format!("{:x}", Sha256::digest(canon.as_bytes()))
}

/// 对齐 Magpie `codexSocketItem` / `codexSocketItemBare`：
/// 顶层剥离 `id` 与 `status`，任意深度剥离 `annotations` / `logprobs` / `null` / 空数组 `[]`，
/// 确保真实 Codex CLI 回传精简历史项时能够稳定命中增量 delta。
fn strip_volatile_item_fields(value: &Value, depth: usize) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if depth == 0 && matches!(k.as_str(), "id" | "status") {
                    continue;
                }
                if matches!(k.as_str(), "annotations" | "logprobs") {
                    continue;
                }
                if v.is_null() {
                    continue;
                }
                let cleaned = strip_volatile_item_fields(v, depth + 1);
                if matches!(&cleaned, Value::Array(arr) if arr.is_empty()) {
                    continue;
                }
                out.insert(k.clone(), cleaned);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|v| strip_volatile_item_fields(v, depth + 1))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys = map.keys().collect::<Vec<_>>();
            keys.sort();
            let mut out = String::from("{");
            for (idx, k) in keys.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_default());
                out.push(':');
                out.push_str(&canonical_json(&map[k]));
            }
            out.push('}');
            out
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (idx, v) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(v));
            }
            out.push(']');
            out
        }
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_embedded_failure_handles_null_top_level_error_and_american_canceled_terminal() {
        let payload = json!({
            "type": "response.completed",
            "error": null,
            "response": {
                "id": "resp_bad_inner",
                "status": "completed",
                "error": {
                    "code": "server_error",
                    "message": "inner ws boom"
                }
            }
        });
        assert!(
            ws_event_is_embedded_failure(Some(&payload)),
            "顶层 error: null 绝不能短路漏检内层 /response/error"
        );

        let mut prelude = TurnPrelude::new();
        prelude.track_event(Some("response.completed"), Some(&payload));
        assert!(
            prelude.completed_id.is_none(),
            "包含内层 /response/error 的连接绝不能保留 completed_id 放回 UpstreamWsPool"
        );

        assert!(
            is_terminal_ws_event(Some("response.canceled")),
            "必须支持 OpenAI Responses 美式拼写 response.canceled 终态"
        );
        assert!(is_terminal_ws_event(Some("response.cancelled")));
    }

    #[test]
    fn ws_prelude_error_classifier_preserves_nested_429_headers_and_non_null_code() {
        let rl_payload = json!({
            "type": "response.failed",
            "status": null,
            "error": null,
            "response": {
                "status": "failed",
                "error": {
                    "code": "rate_limit_exceeded",
                    "message": "ws nested 429",
                    "retry-after": 19,
                    "headers": {
                        "x-ratelimit-remaining": "0",
                        "set-cookie": "bad=1"
                    }
                }
            }
        });
        let raw = serde_json::to_string(&rl_payload).unwrap();
        match classify_ws_prelude_error(Some(&rl_payload), &raw, "relay.example", false, false) {
            TurnAttempt::Ready(UpstreamWsOutcome::UpstreamError {
                status,
                headers,
                body,
            }) => {
                assert_eq!(status, 429);
                assert!(
                    headers.iter().any(|(k, v)| k == "retry-after" && v == "19"),
                    "必须保留 /response/error/retry-after，实际：{headers:?}"
                );
                assert!(
                    headers
                        .iter()
                        .any(|(k, v)| k == "x-ratelimit-remaining" && v == "0")
                );
                assert!(!headers.iter().any(|(k, _)| k == "set-cookie"));
                assert!(String::from_utf8_lossy(&body).contains("ws nested 429"));
            }
            _ => panic!("WS 首帧内嵌 429 必须原样透传 429，绝不能回退 HTTP 或冷却宿主"),
        }

        let limit_payload = json!({
            "type": "error",
            "error": { "code": null },
            "response": {
                "error": { "code": "websocket_connection_limit_reached" }
            }
        });
        match classify_ws_prelude_error(Some(&limit_payload), "{}", "relay.example", false, false) {
            TurnAttempt::FallbackHttp {
                shun_relay_host: None,
                ..
            } => {}
            _ => panic!(
                "error.code 为 null 时必须穿透 /response/error/code 识别连接上限且不冷却宿主"
            ),
        }
    }
}
