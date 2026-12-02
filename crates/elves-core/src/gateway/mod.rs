//! Elves 统一多协议代理核心网关（参考 Magpie 架构）。
//!
//! 职责：
//! - 统一处理 OpenAI `/v1/responses`（HTTP + WS）、`/v1/chat/completions`、Anthropic `/v1/messages`（含 `count_tokens`）与 `GET /v1/models`；
//! - 同协议透传（Claude 在支持 Anthropic 上游时优先走 `/v1/messages` 以保留 `cache_control` 与原生 `thinking`）；
//! - 异协议通过统一中间表示（IR）自动互转（支持 Responses ↔ Chat ↔ Anthropic 及 Gemini 出站）；
//! - 运行时 `unfit` 负缓存自动降级切换协议（首字节发出前无感重试），聚合组支持故障转移与轮询，429 原样透传不冷却；
//! - 出站流式 OpenAI Responses 默认走会话复用上游 WebSocket 连接池（首字节前失败无感回退 HTTP）；
//! - 自动处理 Anthropic 双鉴权头被拒回退、非流式 `StreamRequired` 透明流收集、Chat `max_tokens`/`max_completion_tokens` 互换及 `count_tokens` 本地估算兜底。

pub mod anthropic;
pub mod chat;
mod compaction;
pub mod detect;
pub mod downstream_ws;
pub mod gemini;
pub mod ir;
pub mod responses;
pub mod upstream_ws;

use std::collections::{HashMap, HashSet};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use futures_util::{Stream, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::http::HeaderMap;

use crate::compaction_cache::CacheResponseObserver;
use crate::gateway::anthropic::{AnthropicStreamDecoder, AnthropicStreamEncoder};
use crate::gateway::chat::{ChatStreamDecoder, ChatStreamEncoder};
use crate::gateway::compaction::{
    CompactionLogMeta, normalize_responses_synthetic_compaction, resolve_local_compaction_kind,
    to_cache_protocol,
};
use crate::gateway::detect::{
    AnthropicAuthStyle, ChatTokenFieldSwap, ModelsCache, UpstreamErrorClass,
    anthropic_count_tokens_endpoint_url, anthropic_messages_endpoint_url,
    chat_completions_endpoint_url, classify_upstream_error, default_anthropic_auth_style,
    detect_chat_token_field_swap, gemini_generate_endpoint_url, is_both_auth_refused,
    is_official_gemini_host, is_official_openai_host, is_stream_required_error, looks_like_html,
    looks_like_sse, responses_endpoint_url, summarize_error_body,
};
use crate::gateway::gemini::GeminiStreamDecoder;
use crate::gateway::ir::{
    IrEvent, IrRequest, IrResponse, ProtocolCodecContext, SseParser, ToolCatalog,
    clamp_reasoning_effort_for_model, format_sse_frame, is_anthropic_preferred_on_responses_model,
    is_chat_preferred_on_responses_model, is_claude_model, is_gemini_model,
    is_openai_responses_family, normalized_model_slug, signature_issuer_id,
    strip_local_reasoning_items,
};
use crate::gateway::responses::{ResponsesStreamDecoder, ResponsesStreamEncoder};
use crate::gateway::upstream_ws::{
    UpstreamTransportKind, UpstreamWsConfig, UpstreamWsOutcome, UpstreamWsPool,
};
use crate::protocol_proxy::{
    UpstreamResponseProtocol, stream_idle_timeout_for_reasoning_effort,
};
use crate::proxy_log::{
    ProxyRequestAudit, ProxyRequestOutcome, ProxyRequestRecord, ProxyRequestState,
    ProxyRequestTransport, UpstreamResponseModelObserver, append_capture, current_timestamp_ms,
    enqueue_record_nonblocking, extract_request_metadata_with_context,
};
use crate::relay_rotation::{
    RotationContext, RotationEvent, fallback_relays_after, record_relay_request_event,
    record_relay_request_failure_for, select_relay_for_request,
};
use crate::request_headers::{RequestContext, ResponsesRequestOperation, UpstreamHeaderRoute};
use crate::settings::{BackendSettings, RelayProfile, RelayProtocol, SettingsStore};

const API_REFUSED_SENTINEL: &str = "\x01api";
const UNFIT_TTL: Duration = Duration::from_secs(30 * 60);
const ANTHROPIC_VERSION: &str = "2023-06-01";

pub struct InboundGatewayRequest {
    pub inbound_protocol: RelayProtocol,
    pub responses_operation: ResponsesRequestOperation,
    pub is_count_tokens: bool,
    pub method: String,
    pub path: String,
    pub headers: HeaderMap,
    pub body: Bytes,
    pub remote_addr: Option<String>,
    pub transport: ProxyRequestTransport,
}

#[derive(Debug, Clone)]
pub(crate) enum RequestDispatchMode {
    Normal,
    InternalCompaction {
        /// 使用独立压缩模型时为 true：失败禁止翻转全局聚合组 failover 主指针。
        uses_independent_model: bool,
        /// 原生 V2 直通失败降级进入本地桥接时指定的剩余候选渠道。
        override_candidates: Option<Vec<RelayProfile>>,
        /// 若某渠道刚在原生 Responses 路径失败降级，在桥接时跳过该渠道的 Responses 协议。
        skip_responses_for_relay_id: Option<String>,
    },
}

/// 单次网关派发的真实命中轨迹（供内部压缩执行器记录真实上游、端点、协议、故障转移次数及还原前观测值）。
#[derive(Debug, Clone, Default)]
pub(crate) struct DispatchTrack {
    pub upstream: Option<RelayProfile>,
    pub endpoint: Option<String>,
    pub outbound_proto: Option<RelayProtocol>,
    pub passthrough: Option<bool>,
    pub upstream_transport: Option<UpstreamTransportKind>,
    pub fallback_count: u32,
    pub upstream_response_model: Option<String>,
    pub confirmed_response_model: Option<(String, String)>,
    pub reasoning_tokens: Option<u64>,
}

pub enum GatewayResponse {
    Buffered {
        status: u16,
        content_type: String,
        headers: Vec<(String, String)>,
        body: Bytes,
    },
    Stream {
        status: u16,
        content_type: String,
        headers: Vec<(String, String)>,
        stream: Pin<Box<dyn Stream<Item = Result<Bytes, anyhow::Error>> + Send>>,
    },
}

/// 进程内多协议网关核心实例（聚合状态、`unfit` 负缓存、`/v1/models` 缓存、上游 WS 池、自适应鉴权/流式缓存）。
pub struct Gateway {
    settings_store: SettingsStore,
    unfit: Mutex<HashMap<(String, String, RelayProtocol), Instant>>,
    models_cache: ModelsCache,
    upstream_ws: Arc<UpstreamWsPool>,
    anthropic_auth: Mutex<HashMap<String, AnthropicAuthStyle>>,
    anthropic_max_effort: Mutex<HashMap<(String, String), String>>,
    stream_only_relays: Mutex<HashSet<String>>,
    chat_token_field: Mutex<HashMap<String, ChatTokenFieldSwap>>,
    log_requests: bool,
}

impl Gateway {
    pub fn new(settings_store: SettingsStore) -> Arc<Self> {
        Self::with_config(settings_store, UpstreamWsConfig::default(), true)
    }

    pub fn with_config(
        settings_store: SettingsStore,
        ws_config: UpstreamWsConfig,
        log_requests: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            settings_store,
            unfit: Mutex::new(HashMap::new()),
            models_cache: ModelsCache::default(),
            upstream_ws: Arc::new(UpstreamWsPool::new(ws_config)),
            anthropic_auth: Mutex::new(HashMap::new()),
            anthropic_max_effort: Mutex::new(HashMap::new()),
            stream_only_relays: Mutex::new(HashSet::new()),
            chat_token_field: Mutex::new(HashMap::new()),
            log_requests,
        })
    }

    pub fn settings_store(&self) -> &SettingsStore {
        &self.settings_store
    }

    pub fn upstream_ws_pool(&self) -> &Arc<UpstreamWsPool> {
        &self.upstream_ws
    }

    pub fn models_cache(&self) -> &ModelsCache {
        &self.models_cache
    }

    pub fn mark_unfit(&self, relay_id: &str, model_key: &str, protocol: RelayProtocol) {
        let mut guard = self.unfit.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            (relay_id.to_string(), model_key.to_string(), protocol),
            Instant::now() + UNFIT_TTL,
        );
    }

    pub fn is_unfit(&self, relay_id: &str, model_key: &str, protocol: RelayProtocol) -> bool {
        let mut guard = self.unfit.lock().unwrap_or_else(|e| e.into_inner());
        let key = (relay_id.to_string(), model_key.to_string(), protocol);
        match guard.get(&key).copied() {
            Some(until) if Instant::now() < until => true,
            Some(_) => {
                guard.remove(&key);
                false
            }
            None => false,
        }
    }

    fn effective_anthropic_auth(&self, relay_id: &str, endpoint_url: &str) -> AnthropicAuthStyle {
        let guard = self.anthropic_auth.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(style) = guard.get(relay_id).copied() {
            return style;
        }
        default_anthropic_auth_style(endpoint_url)
    }

    fn remember_anthropic_auth(&self, relay_id: &str, style: AnthropicAuthStyle) {
        let mut guard = self.anthropic_auth.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(relay_id.to_string(), style);
    }

    fn is_stream_only_relay(&self, relay_id: &str, proto: RelayProtocol) -> bool {
        let key = format!("{relay_id}:{}", proto.as_str());
        self.stream_only_relays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&key)
    }

    fn mark_stream_only_relay(&self, relay_id: &str, proto: RelayProtocol) {
        let key = format!("{relay_id}:{}", proto.as_str());
        self.stream_only_relays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key);
    }

    fn cached_chat_token_field(&self, relay_id: &str) -> Option<ChatTokenFieldSwap> {
        self.chat_token_field
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(relay_id)
            .copied()
    }

    fn remember_chat_token_field(&self, relay_id: &str, swap: ChatTokenFieldSwap) {
        self.chat_token_field
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(relay_id.to_string(), swap);
    }

    fn cached_anthropic_max_effort(&self, relay_id: &str, model: &str) -> Option<String> {
        self.anthropic_max_effort
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&(relay_id.to_string(), normalized_model_slug(model)))
            .cloned()
    }

    fn remember_anthropic_max_effort(&self, relay_id: &str, model: &str, effort: &str) {
        self.anthropic_max_effort
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                (relay_id.to_string(), normalized_model_slug(model)),
                effort.to_string(),
            );
    }

    pub fn clear_runtime_caches(&self) {
        self.unfit.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.models_cache.clear();
        self.upstream_ws.clear();
        self.anthropic_auth
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.anthropic_max_effort
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.stream_only_relays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.chat_token_field
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    /// 处理入站 `GET /v1/models`：从当前生效的单渠道或聚合组所有可用成员拉取并合并去重模型目录。
    pub async fn handle_models_list(self: &Arc<Self>) -> GatewayResponse {
        let settings = match self.settings_store.load_or_last_good() {
            Ok(s) => s,
            Err(err) => {
                return json_error_response(503, "settings_unavailable", &format!("{err:#}"));
            }
        };
        if !settings.relay_profiles_enabled {
            return json_error_response(503, "proxy_disabled", "本地代理开关已关闭");
        }
        let targets = active_upstream_targets(&settings);
        if targets.is_empty() {
            return json_error_response(503, "no_upstream", "尚未配置可用的上游渠道");
        }

        let mut seen = HashSet::new();
        let mut data = Vec::new();
        let mut last_error = None;

        for profile in &targets {
            match self.models_cache.fetch_or_cached(profile).await {
                Ok((_, items)) => {
                    for item in items {
                        if let Some(id) = item.get("id").and_then(Value::as_str) {
                            if seen.insert(id.to_string()) {
                                data.push(item);
                            }
                        }
                    }
                }
                Err(err) => {
                    last_error = Some(err.to_string());
                }
            }
        }

        if data.is_empty() {
            if let Some(err) = last_error {
                return json_error_response(502, "upstream_models_failed", &err);
            }
        }

        let body = serde_json::to_vec(&json!({
            "object": "list",
            "data": data
        }))
        .unwrap_or_else(|_| b"{\"object\":\"list\",\"data\":[]}".to_vec());

        GatewayResponse::Buffered {
            status: 200,
            content_type: "application/json; charset=utf-8".to_string(),
            headers: Vec::new(),
            body: Bytes::from(body),
        }
    }

    /// 供提示词优化（`prompt_optimize.rs`）等内部调用直接发起一次非流式 IR 模型请求，自动复用当前激活渠道与多协议路由。
    pub async fn execute_ir_non_streaming(
        self: &Arc<Self>,
        settings: &BackendSettings,
        mut ir: IrRequest,
    ) -> anyhow::Result<(IrResponse, RelayProtocol)> {
        ir.stream = false;
        let responses_body = responses::encode_request(&ir);
        let body_bytes = Bytes::from(serde_json::to_vec(&responses_body)?);
        let mut used_protocol = None;
        let response = self
            .handle_model_request_with_settings_tracked(
                settings,
                InboundGatewayRequest {
                    inbound_protocol: RelayProtocol::Responses,
                    responses_operation: ResponsesRequestOperation::Create,
                    is_count_tokens: false,
                    method: "POST".to_string(),
                    path: "/v1/responses".to_string(),
                    headers: HeaderMap::new(),
                    body: body_bytes,
                    remote_addr: None,
                    transport: ProxyRequestTransport::Http,
                },
                Some(&mut used_protocol),
            )
            .await;
        let resolved_protocol = used_protocol.unwrap_or(RelayProtocol::Responses);

        match response {
            GatewayResponse::Buffered { status, body, .. } => {
                if !(200..300).contains(&status) {
                    let preview = summarize_error_body(&body);
                    anyhow::bail!("模型请求失败（HTTP {status}）：{preview}");
                }
                let val: Value = serde_json::from_slice(&body)?;
                Ok((responses::decode_response(&val)?, resolved_protocol))
            }
            GatewayResponse::Stream { mut stream, .. } => {
                let mut sse = SseParser::default();
                let mut decoder = ResponsesStreamDecoder::default();
                let mut text = String::new();
                let mut model = ir.model.clone();
                let mut id = String::new();
                let mut usage = ir::IrUsage::default();
                while let Some(chunk) = stream.next().await {
                    let bytes = chunk?;
                    for frame in sse.push(&bytes) {
                        for ev in decoder.decode_frame(frame.event.as_deref(), &frame.data) {
                            match ev {
                                IrEvent::Start {
                                    id: s_id,
                                    model: s_m,
                                    usage: s_u,
                                } => {
                                    if !s_id.is_empty() {
                                        id = s_id;
                                    }
                                    if !s_m.is_empty() {
                                        model = s_m;
                                    }
                                    if let Some(u) = s_u {
                                        usage.merge(&u);
                                    }
                                }
                                IrEvent::TextDelta(delta) => text.push_str(&delta),
                                IrEvent::Done { usage: d_u, .. } => {
                                    if let Some(u) = d_u {
                                        usage.merge(&u);
                                    }
                                }
                                IrEvent::Error { message, .. } => anyhow::bail!("{message}"),
                                _ => {}
                            }
                        }
                    }
                }
                Ok((
                    IrResponse {
                        id,
                        model,
                        parts: vec![ir::IrPart::Text {
                            text,
                            cache_control: None,
                        }],
                        stop_reason: ir::IrStopReason::EndTurn,
                        usage,
                    },
                    resolved_protocol,
                ))
            }
        }
    }

    /// 处理任意入站模型协议请求（Responses / Chat Completions / Anthropic Messages & count_tokens）。
    pub async fn handle_model_request(
        self: &Arc<Self>,
        req: InboundGatewayRequest,
    ) -> GatewayResponse {
        let settings = match self.settings_store.load_or_last_good() {
            Ok(s) => s,
            Err(err) => {
                return json_error_response(503, "settings_unavailable", &format!("{err:#}"));
            }
        };
        self.handle_model_request_with_settings(&settings, req).await
    }

    pub async fn handle_model_request_with_settings(
        self: &Arc<Self>,
        settings: &BackendSettings,
        req: InboundGatewayRequest,
    ) -> GatewayResponse {
        self.handle_model_request_with_settings_tracked(settings, req, None)
            .await
    }

    async fn handle_model_request_with_settings_tracked(
        self: &Arc<Self>,
        settings: &BackendSettings,
        req: InboundGatewayRequest,
        used_protocol: Option<&mut Option<RelayProtocol>>,
    ) -> GatewayResponse {
        let mut track = DispatchTrack::default();
        let resp = self
            .dispatch_model_request(
                settings,
                req,
                Some(&mut track),
                RequestDispatchMode::Normal,
            )
            .await;
        if let Some(slot) = used_protocol {
            *slot = track.outbound_proto;
        }
        resp
    }

    pub(crate) async fn dispatch_model_request(
        self: &Arc<Self>,
        settings: &BackendSettings,
        req: InboundGatewayRequest,
        mut dispatch_track: Option<&mut DispatchTrack>,
        dispatch_mode: RequestDispatchMode,
    ) -> GatewayResponse {
        let (
            is_internal_compaction,
            uses_independent_compaction_model,
            override_candidates,
            skip_responses_for_relay_id,
        ) = match dispatch_mode {
            RequestDispatchMode::Normal => (false, false, None, None),
            RequestDispatchMode::InternalCompaction {
                uses_independent_model,
                override_candidates,
                skip_responses_for_relay_id,
            } => (
                true,
                uses_independent_model,
                override_candidates,
                skip_responses_for_relay_id,
            ),
        };
        // 使用独立压缩模型的内部压缩请求失败时，禁止翻转全局聚合组 failover 主指针，避免影响主会话。
        let allow_failover_advance = !uses_independent_compaction_model;
        if !settings.relay_profiles_enabled {
            return json_error_response(503, "proxy_disabled", "本地代理开关已关闭");
        }

        let started_at = Instant::now();
        let timestamp_ms = current_timestamp_ms();
        let req_id = uuid::Uuid::new_v4().to_string();
        let mut request_bytes_len = req.body.len();
        let mut request_body_text = String::from_utf8_lossy(&req.body).to_string();

        let mut req_json: Value = match serde_json::from_slice::<Value>(&req.body) {
            Ok(v) if v.is_object() => v,
            _ => {
                return json_error_response(400, "invalid_json", "请求正文必须是合法 JSON 对象");
            }
        };

        let request_context = RequestContext::from_headers(req.headers.clone())
            .with_responses_path(&req.path);
        // 用户要求命名请求经本地代理时独立于普通编码会话：HTTP 与 WS 均在此统一清洗，
        // 仅保留专用命名提示词与命名输入，剥离 Codex 原生注入的编码规则、AGENTS.md 及全部工具定义；
        // 同时跳过上游 WS 连接池（一次性临时线程零复用且避免占坑 10 分钟驱逐主会话）与缓存租约登记。
        let is_conversation_naming = req.inbound_protocol == RelayProtocol::Responses
            && req.responses_operation == ResponsesRequestOperation::Create
            && request_context.is_conversation_naming(&req_json);
        if is_conversation_naming
            && let Some(sanitized) =
                sanitize_conversation_naming_responses_request(&req_json, &request_context)
        {
            if let Ok(serialized) = serde_json::to_string(&sanitized) {
                request_bytes_len = serialized.len();
                request_body_text = serialized;
            }
            req_json = sanitized;
        }
        let metadata = extract_request_metadata_with_context(Some(&req_json), &request_context);
        let model = req_json
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let stream = !req.is_count_tokens
            && req.responses_operation == ResponsesRequestOperation::Create
            && req_json.get("stream").and_then(Value::as_bool).unwrap_or(false);

        let conversation_key = request_context
            .thread_id()
            .map(ToOwned::to_owned)
            .or_else(|| {
                req_json
                    .get("prompt_cache_key")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            });

        let candidates = match override_candidates {
            Some(list) if !list.is_empty() => list,
            _ => self.resolve_candidate_upstreams(settings, conversation_key, &model),
        };
        if candidates.is_empty() {
            return json_error_response(503, "no_upstream", "当前未配置可用的上游渠道");
        }

        // 专用辅助端点直通：Anthropic count_tokens（支持聚合容灾与本地估算兜底）或 Responses compact。
        if req.is_count_tokens {
            return self
                .forward_count_tokens(&candidates, &req, &req_json)
                .await;
        }
        if req.responses_operation == ResponsesRequestOperation::Compact {
            return self
                .forward_auxiliary_passthrough(
                    &candidates,
                    &req,
                    RelayProtocol::Responses,
                    |p| responses_endpoint_url(p, ResponsesRequestOperation::Compact),
                )
                .await;
        }

        // 本地上下文压缩拦截：
        // - 非 GPT 或非 Responses 首选路径的 Remote Compaction V2 无论开关均走摘要桥接封装；
        // - 传统 Legacy 压缩与自定义提示词/独立模型/v3 尾部保留仅在 `layeredCompactionEnabled` 开启时启用；
        // - 压缩完成后下一轮若携带本地合成压缩载荷且尾部为 assistant（非 prefill Claude），返回空 completed 结束自动续接等待用户。
        if !is_internal_compaction && req.inbound_protocol == RelayProtocol::Responses {
            if let Some(kind) = resolve_local_compaction_kind(
                self,
                settings,
                &candidates,
                req.inbound_protocol,
                &req_json,
                &model,
            ) {
                return self
                    .handle_local_compaction_request(
                        settings,
                        &candidates,
                        &req,
                        &req_json,
                        &request_context,
                        &metadata,
                        kind,
                        stream,
                        &req_id,
                        timestamp_ms,
                        started_at,
                        request_body_text,
                        dispatch_track,
                        None,
                        None,
                        0,
                        None,
                    )
                    .await;
            }
            if crate::layered_compaction::local_compaction_requires_real_user(&req_json, &model) {
                // 流式请求（含下游 WebSocket）必须返回 GatewayResponse::Stream（附 SSE 无缓存头），确保 HTTP SSE 与 WS 双向兼容。
                if stream {
                    let sse_bytes =
                        crate::layered_compaction::local_compaction_wait_for_user_sse(&req_json)
                            .into_bytes();
                    return single_sse_stream_response(Bytes::from(sse_bytes));
                }
                let body_bytes = serde_json::to_vec(
                    &crate::layered_compaction::local_compaction_wait_for_user_response(&req_json),
                )
                .unwrap_or_default();
                return GatewayResponse::Buffered {
                    status: 200,
                    content_type: "application/json; charset=utf-8".to_string(),
                    headers: Vec::new(),
                    body: Bytes::from(body_bytes),
                };
            }
        }

        let has_synthetic_compaction = req.inbound_protocol == RelayProtocol::Responses
            && crate::layered_compaction::contains_synthetic_local_compaction(&req_json);

        let mut audit = ProxyRequestAudit {
            thread_id: metadata.audit.thread_id.clone(),
            turn_id: metadata.audit.turn_id.clone(),
            ..ProxyRequestAudit::default()
        };

        let mut cached_ir: Option<IrRequest> = None;
        let mut fallback_count: u32 = 0;
        let mut last_failure: Option<LastFailureRecord> = None;
        let is_aggregate = settings.active_aggregate_relay_profile().is_some();
        let has_beta_query = req
            .path
            .split_once('?')
            .is_some_and(|(_, q)| q.split('&').any(|pair| pair.eq_ignore_ascii_case("beta=true")));

        let idle_timeout =
            stream_idle_timeout_for_reasoning_effort(metadata.reasoning_effort.as_deref());

        for (member_idx, upstream) in candidates.iter().enumerate() {
            let mut protocols = self.candidate_protocols(upstream, req.inbound_protocol, &model);
            if skip_responses_for_relay_id.as_deref() == Some(upstream.id.as_str()) {
                let filtered: Vec<RelayProtocol> = protocols
                    .iter()
                    .copied()
                    .filter(|proto| *proto != RelayProtocol::Responses)
                    .collect();
                if !filtered.is_empty() {
                    protocols = filtered;
                }
            }
            let mut try_next_member = false;

            for (proto_idx, initial_outbound_proto) in protocols.iter().copied().enumerate() {
                let mut outbound_proto = initial_outbound_proto;
                if member_idx > 0 || proto_idx > 0 {
                    fallback_count = fallback_count.saturating_add(1);
                }
                let has_more_protocols_on_member = proto_idx + 1 < protocols.len();

                // 原生 GPT Remote Compaction V2 直通失败后，一旦降级或故障转移到异协议（Chat / Anthropic / Gemini），
                // 必须切换至本地 V2 桥接摘要并封装 `{"type":"compaction",...}`，绝不能把 compaction_trigger 丢给异协议编码器。
                if !is_internal_compaction
                    && req.inbound_protocol == RelayProtocol::Responses
                    && outbound_proto != RelayProtocol::Responses
                    && crate::layered_compaction::is_remote_compaction_v2_request(Some(&req_json))
                {
                    let remaining_candidates = candidates[member_idx..].to_vec();
                    let skip_relay_id = (proto_idx > 0).then(|| upstream.id.clone());
                    return self
                        .handle_local_compaction_request(
                            settings,
                            &remaining_candidates,
                            &req,
                            &req_json,
                            &request_context,
                            &metadata,
                            crate::layered_compaction::CompactionKind::RemoteV2,
                            stream,
                            &req_id,
                            timestamp_ms,
                            started_at,
                            request_body_text,
                            dispatch_track,
                            Some(remaining_candidates.clone()),
                            skip_relay_id,
                            fallback_count,
                            Some(audit),
                        )
                        .await;
                }

                let mut is_passthrough = req.inbound_protocol == outbound_proto;

                // 若非流式请求命中已知仅支持流式的中转站，预先切流式发送并在本网关聚合成单 JSON 返回。
                let mut force_stream_collect = !stream
                    && matches!(
                        outbound_proto,
                        RelayProtocol::Responses
                            | RelayProtocol::ChatCompletions
                            | RelayProtocol::Anthropic
                    )
                    && self.is_stream_only_relay(&upstream.id, outbound_proto);
                let effective_stream = stream || force_stream_collect;
                let mut endpoint =
                    outbound_endpoint_url(upstream, outbound_proto, &model, effective_stream);
                if outbound_proto == RelayProtocol::Anthropic && is_passthrough && has_beta_query {
                    endpoint.push_str("?beta=true");
                }
                let issuer = signature_issuer_id(&endpoint, &upstream.api_key);

                let mut outbound_body = if is_passthrough {
                    let mut body = if has_synthetic_compaction && outbound_proto == RelayProtocol::Responses
                    {
                        normalize_responses_synthetic_compaction(&req_json)
                    } else {
                        req_json.clone()
                    };
                    if outbound_proto == RelayProtocol::Responses {
                        // Responses 透传前清理本地跨协议思考封包并按模型能力钳位 effort，防止切回 GPT 报 400。
                        strip_local_reasoning_items(&mut body);
                        clamp_passthrough_responses_effort(&mut body, &model);
                    } else if outbound_proto == RelayProtocol::Anthropic {
                        if let Err(err) =
                            crate::anthropic_images::enforce_image_limits(&mut body, None)
                        {
                            return json_error_response(
                                400,
                                "invalid_image",
                                &format!("Anthropic 图片合规处理失败：{err}"),
                            );
                        }
                    }
                    body
                } else {
                    if cached_ir.is_none() {
                        let expanded_for_ir;
                        let ir_source = if has_synthetic_compaction {
                            expanded_for_ir = crate::layered_compaction::expand_synthetic_local_compaction_request_as_context_for_upstream(&req_json);
                            &expanded_for_ir
                        } else {
                            &req_json
                        };
                        match decode_inbound_ir(req.inbound_protocol, ir_source) {
                            Ok(ir) => cached_ir = Some(ir),
                            Err(err) => {
                                return json_error_response(
                                    400,
                                    "invalid_request",
                                    &format!("入站请求解码失败：{err}"),
                                );
                            }
                        }
                    }
                    let ir = cached_ir.as_ref().expect("ir initialized");
                    let encode_ctx = ProtocolCodecContext::from_request(ir, Some(issuer.clone()));
                    match encode_outbound_from_ir(outbound_proto, ir, &encode_ctx) {
                        Ok(val) => val,
                        Err(err) => {
                            return json_error_response(
                                400,
                                "encode_failed",
                                &format!("跨协议请求转换失败：{err}"),
                            );
                        }
                    }
                };

                let codec_ctx = ProtocolCodecContext {
                    tool_catalog: cached_ir
                        .as_ref()
                        .map(|ir| ir.tool_catalog.clone())
                        .unwrap_or_else(ToolCatalog::default),
                    issuer: Some(issuer),
                    model: model.clone(),
                };

                // 若已记住该渠道+模型在 Anthropic 下的最高可用 effort，预先钳位省一次 400 往返。
                if outbound_proto == RelayProtocol::Anthropic {
                    if let Some(max_eff) = self.cached_anthropic_max_effort(&upstream.id, &model) {
                        clamp_anthropic_body_effort(&mut outbound_body, &max_eff);
                    }
                    // 仅对主智能体（`/root`）发往 Anthropic 的 Claude 请求启用 1 小时提示缓存，
                    // 子智能体及其他模型（DeepSeek/Kimi/GLM）绝不强设 1h cache_control。
                    if ir::is_claude_model(&model)
                        && request_context.is_primary_agent_request(&req_json)
                        && outbound_body.get("cache_control").is_none()
                    {
                        outbound_body["cache_control"] =
                            json!({"type": "ephemeral", "ttl": "1h"});
                    }
                }

                // 若已记住该渠道 Chat 端点要求 max_tokens <-> max_completion_tokens 互换，预先调整以省一次 400 往返。
                if outbound_proto == RelayProtocol::ChatCompletions {
                    if let Some(swap) = self.cached_chat_token_field(&upstream.id) {
                        apply_chat_token_field_swap(&mut outbound_body, swap);
                    }
                }

                if force_stream_collect {
                    if let Some(obj) = outbound_body.as_object_mut() {
                        obj.insert("stream".to_string(), Value::Bool(true));
                    }
                }

                let should_log = self.log_requests && !is_internal_compaction;

                // 1) 出站流式 OpenAI Responses 默认优先走上游 WebSocket 连接池加速（首字节前失败无感回退 HTTP）。
                // 一次性临时命名请求（ephemeral thread_title）仅 1 轮即销毁、永不复用，直接走 HTTP 避免污染并驱逐主会话 WS 池。
                let mut ws_shun_host_on_http_ok: Option<String> = None;
                if outbound_proto == RelayProtocol::Responses
                    && stream
                    && !is_internal_compaction
                    && !is_conversation_naming
                {
                    let forwarded = request_context.headers_for(if is_passthrough {
                        UpstreamHeaderRoute::NativeResponsesWebSocket
                    } else {
                        UpstreamHeaderRoute::ConvertedProtocol
                    });
                    let ws_outcome = self
                        .upstream_ws
                        .send_responses_stream(
                            &endpoint,
                            &upstream.api_key,
                            &effective_user_agent(upstream, request_context.user_agent()),
                            &forwarded,
                            &outbound_body,
                        )
                        .await;

                    match ws_outcome {
                        UpstreamWsOutcome::Stream {
                            transport,
                            stream: ws_sse_stream,
                        } => {
                            if is_aggregate {
                                record_relay_request_event(settings, RotationEvent::Success);
                            }
                            audit.record_attempt_with_transport(
                                &model,
                                ProxyRequestTransport::Ws,
                                Some(200),
                                None,
                            );
                            let cache_observer = CacheResponseObserver::new(
                                upstream,
                                to_cache_protocol(outbound_proto),
                                &endpoint,
                                &req_json,
                                &outbound_body,
                                &request_context,
                                true,
                                started_at,
                            );
                            let log_ctx = StreamLogContext {
                                enabled: should_log,
                                record_id: req_id,
                                timestamp_ms,
                                started_at,
                                method: req.method,
                                path: req.path,
                                remote_addr: req.remote_addr,
                                transport: req.transport,
                                model,
                                reasoning_effort: metadata.reasoning_effort,
                                reasoning_source: metadata.reasoning_source,
                                compaction_requested: metadata.compaction_requested,
                                service_tier: metadata.service_tier,
                                relay_id: upstream.id.clone(),
                                relay_name: upstream.name.clone(),
                                endpoint: endpoint.clone(),
                                inbound_protocol: req.inbound_protocol,
                                outbound_protocol: outbound_proto,
                                passthrough: is_passthrough,
                                upstream_transport: transport,
                                fallback_count,
                                request_bytes: request_bytes_len,
                                request_body: request_body_text,
                                audit,
                                cache_observer,
                            };
                            fill_dispatch_track(
                                dispatch_track.as_deref_mut(),
                                upstream,
                                &endpoint,
                                outbound_proto,
                                is_passthrough,
                                transport,
                                fallback_count,
                                None,
                            );
                            return build_streaming_gateway_response(
                                ws_sse_stream,
                                Vec::new(),
                                req.inbound_protocol,
                                outbound_proto,
                                is_passthrough,
                                codec_ctx,
                                idle_timeout,
                                log_ctx,
                            );
                        }
                        UpstreamWsOutcome::UpstreamError {
                            status,
                            body,
                            headers,
                        } => {
                            let class = classify_upstream_error(status, &body);
                            audit.record_attempt_with_transport(
                                &model,
                                ProxyRequestTransport::Ws,
                                Some(status),
                                Some(summarize_error_body(&body)),
                            );
                            match handle_error_classification(
                                self,
                                upstream,
                                &model,
                                outbound_proto,
                                class,
                                is_aggregate,
                                has_more_protocols_on_member,
                            ) {
                                ErrorAction::ReturnImmediately => {
                                    if should_log {
                                        self.log_buffered_outcome(
                                            &req_id,
                                            timestamp_ms,
                                            started_at,
                                            &req,
                                            &metadata,
                                            upstream,
                                            &endpoint,
                                            outbound_proto,
                                            is_passthrough,
                                            UpstreamTransportKind::Ws,
                                            fallback_count,
                                            status,
                                            &body,
                                            Some(summarize_error_body(&body)),
                                            audit,
                                            request_body_text,
                                        );
                                    }
                                    fill_dispatch_track(
                                        dispatch_track.as_deref_mut(),
                                        upstream,
                                        &endpoint,
                                        outbound_proto,
                                        is_passthrough,
                                        UpstreamTransportKind::Ws,
                                        fallback_count,
                                        None,
                                    );
                                    return GatewayResponse::Buffered {
                                        status,
                                        content_type: "application/json; charset=utf-8".to_string(),
                                        headers,
                                        body: Bytes::from(body),
                                    };
                                }
                                ErrorAction::TryNextProtocol => {
                                    last_failure = Some(LastFailureRecord {
                                        upstream: upstream.clone(),
                                        endpoint,
                                        outbound_proto,
                                        passthrough: is_passthrough,
                                        upstream_transport: UpstreamTransportKind::Ws,
                                        status,
                                        content_type: "application/json; charset=utf-8".to_string(),
                                        headers,
                                        body,
                                    });
                                    continue;
                                }
                                ErrorAction::TryNextMember { advance_failover } => {
                                    if is_aggregate && advance_failover && allow_failover_advance {
                                        record_relay_request_failure_for(settings, &upstream.id);
                                    }
                                    last_failure = Some(LastFailureRecord {
                                        upstream: upstream.clone(),
                                        endpoint,
                                        outbound_proto,
                                        passthrough: is_passthrough,
                                        upstream_transport: UpstreamTransportKind::Ws,
                                        status,
                                        content_type: "application/json; charset=utf-8".to_string(),
                                        headers,
                                        body,
                                    });
                                    try_next_member = true;
                                    break;
                                }
                            }
                        }
                        UpstreamWsOutcome::FallbackToHttp {
                            shun_relay_host, ..
                        } => {
                            ws_shun_host_on_http_ok = shun_relay_host;
                        }
                    }
                }

                // 2) HTTP POST 出站转发（无总时长硬杀，改为按思考深度分档的响应头+chunk 空闲超时；含鉴权/流式/字段/签名/effort 自愈）
                let ua = effective_user_agent(upstream, request_context.user_agent());

                let mut anthropic_auth = if outbound_proto == RelayProtocol::Anthropic {
                    self.effective_anthropic_auth(&upstream.id, &endpoint)
                } else {
                    AnthropicAuthStyle::Dual
                };
                let mut tried_auth_fallbacks: Vec<AnthropicAuthStyle> = Vec::new();
                let mut retried_token_swap = false;
                let mut retried_strip_thinking = false;
                let mut retried_deepseek_chat = false;
                let mut effort_downgrades = 0u8;

                let http_outcome: Result<HttpAttemptResult, String> = loop {
                    // 放在自愈循环内判定：避免 StreamRequired 自愈将 force_stream_collect 切为 true 重试时仍复用带 gzip 的 Client。
                    let outbound_stream = stream || force_stream_collect;
                    let client = match if outbound_stream {
                        crate::http_client::proxied_streaming_client(&ua)
                    } else {
                        crate::http_client::proxied_client(&ua)
                    } {
                        Ok(c) => c,
                        Err(err) => {
                            return json_error_response(500, "http_client_error", &err.to_string());
                        }
                    };
                    let payload_bytes = match serde_json::to_vec(&outbound_body) {
                        Ok(b) => b,
                        Err(err) => {
                            return json_error_response(500, "serialize_error", &err.to_string());
                        }
                    };
                    let mut builder = client
                        .post(&endpoint)
                        .header("content-type", "application/json")
                        .header("accept", "application/json, text/event-stream");
                    if outbound_stream {
                        builder = builder.header("accept-encoding", "identity");
                    }
                    builder = apply_outbound_headers(
                        builder,
                        upstream,
                        outbound_proto,
                        anthropic_auth,
                        is_passthrough,
                        &request_context,
                        &req.headers,
                    );

                    let http_resp = match tokio::time::timeout(
                        idle_timeout,
                        builder.body(payload_bytes).send(),
                    )
                    .await
                    {
                        Ok(Ok(resp)) => resp,
                        Ok(Err(err)) => break Err(err.to_string()),
                        Err(_) => {
                            break Err(format!(
                                "等待上游响应头超过空闲超时（{}s）",
                                idle_timeout.as_secs()
                            ));
                        }
                    };

                    let status = http_resp.status().as_u16();
                    if (200..300).contains(&status) {
                        break Ok(HttpAttemptResult::Success(http_resp));
                    }

                    let resp_headers = collect_forwardable_response_headers(http_resp.headers());
                    let content_type = http_resp
                        .headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("application/json; charset=utf-8")
                        .to_string();
                    let err_bytes = match tokio::time::timeout(idle_timeout, http_resp.bytes()).await
                    {
                        Ok(Ok(b)) => b.to_vec(),
                        _ => Vec::new(),
                    };

                    // 自愈 1：Anthropic 拒绝双鉴权头 -> 依次尝试单 x-api-key、单 Bearer，命中后记住。
                    if outbound_proto == RelayProtocol::Anthropic
                        && is_both_auth_refused(status, &err_bytes)
                    {
                        let next_style = [
                            AnthropicAuthStyle::ApiKeyOnly,
                            AnthropicAuthStyle::BearerOnly,
                        ]
                        .into_iter()
                        .find(|s| *s != anthropic_auth && !tried_auth_fallbacks.contains(s));
                        if let Some(style) = next_style {
                            tried_auth_fallbacks.push(anthropic_auth);
                            anthropic_auth = style;
                            continue;
                        }
                    }

                    // 自愈 2：Anthropic 400 报思考签名无效/不可修改 -> 按出错块位置单次剥离历史 thinking 块重试，保住前缀缓存。
                    if outbound_proto == RelayProtocol::Anthropic
                        && !retried_strip_thinking
                        && is_invalid_thinking_signature_error(status, &err_bytes)
                        && strip_anthropic_thinking_blocks(&mut outbound_body, &err_bytes)
                    {
                        retried_strip_thinking = true;
                        continue;
                    }

                    // 自愈 2.5：部分 Anthropic 兼容网关拒绝 DeepSeek 带工具历史的 `reasoning_content` 缺失（即使已发 thinking）；
                    // 仅当全部历史 assistant 消息均携带真实思考内容时，单次切换 Chat Completions 回放真实 `reasoning_content`，绝不伪造思考。
                    if outbound_proto == RelayProtocol::Anthropic
                        && !retried_deepseek_chat
                        && is_deepseek_thinking_tool_history_rejection(
                            status,
                            &outbound_body,
                            &err_bytes,
                        )
                    {
                        if cached_ir.is_none() {
                            if let Ok(ir) = decode_inbound_ir(req.inbound_protocol, &req_json) {
                                cached_ir = Some(ir);
                            }
                        }
                        if let Some(ir) = cached_ir.as_ref() {
                            if let Some(chat_retry) = build_deepseek_chat_reasoning_replay_request(
                                ir,
                                &outbound_body,
                                stream || force_stream_collect,
                            ) {
                                retried_deepseek_chat = true;
                                outbound_proto = RelayProtocol::ChatCompletions;
                                endpoint = outbound_endpoint_url(
                                    upstream,
                                    RelayProtocol::ChatCompletions,
                                    &model,
                                    stream || force_stream_collect,
                                );
                                is_passthrough = req.inbound_protocol
                                    == RelayProtocol::ChatCompletions
                                    && !force_stream_collect;
                                outbound_body = chat_retry;
                                continue;
                            }
                        }
                    }

                    // 自愈 3：Anthropic 400 拒绝高档 `output_config.effort` -> 优先按错误文案取最高可用档位，否则逐档降级重试并记住上限。
                    if outbound_proto == RelayProtocol::Anthropic
                        && effort_downgrades < 4
                        && is_anthropic_effort_rejected_error(status, &err_bytes)
                    {
                        if let Some(lower_eff) =
                            step_down_anthropic_body_effort(&mut outbound_body, &err_bytes)
                        {
                            effort_downgrades += 1;
                            self.remember_anthropic_max_effort(&upstream.id, &model, &lower_eff);
                            continue;
                        }
                    }

                    // 自愈 4：非流式请求被要求 `stream: true` -> 同请求内改走流式并聚合成单 JSON 返回。
                    if !stream
                        && !force_stream_collect
                        && matches!(
                            outbound_proto,
                            RelayProtocol::Responses
                                | RelayProtocol::ChatCompletions
                                | RelayProtocol::Anthropic
                        )
                        && is_stream_required_error(status, &err_bytes)
                    {
                        force_stream_collect = true;
                        self.mark_stream_only_relay(&upstream.id, outbound_proto);
                        if let Some(obj) = outbound_body.as_object_mut() {
                            obj.insert("stream".to_string(), Value::Bool(true));
                        }
                        continue;
                    }

                    // 自愈 5：Chat 400 要求互换 max_tokens / max_completion_tokens。
                    if outbound_proto == RelayProtocol::ChatCompletions && !retried_token_swap {
                        if let Some(swap) = detect_chat_token_field_swap(status, &err_bytes) {
                            retried_token_swap = true;
                            apply_chat_token_field_swap(&mut outbound_body, swap);
                            self.remember_chat_token_field(&upstream.id, swap);
                            continue;
                        }
                    }

                    break Ok(HttpAttemptResult::Error {
                        status,
                        content_type,
                        resp_headers,
                        err_bytes,
                    });
                };

                let http_resp = match http_outcome {
                    Ok(HttpAttemptResult::Success(resp)) => {
                        if outbound_proto == RelayProtocol::Anthropic && !tried_auth_fallbacks.is_empty()
                        {
                            self.remember_anthropic_auth(&upstream.id, anthropic_auth);
                        }
                        if let Some(shun_host) = ws_shun_host_on_http_ok.take() {
                            self.upstream_ws.mark_relay_shunned(&shun_host);
                        }
                        resp
                    }
                    Ok(HttpAttemptResult::Error {
                        status,
                        content_type,
                        resp_headers,
                        err_bytes,
                    }) => {
                        let class = classify_upstream_error(status, &err_bytes);
                        audit.record_attempt(
                            &model,
                            Some(status),
                            Some(summarize_error_body(&err_bytes)),
                        );

                        match handle_error_classification(
                            self,
                            upstream,
                            &model,
                            outbound_proto,
                            class,
                            is_aggregate,
                            has_more_protocols_on_member,
                        ) {
                            ErrorAction::ReturnImmediately => {
                                if should_log {
                                    self.log_buffered_outcome(
                                        &req_id,
                                        timestamp_ms,
                                        started_at,
                                        &req,
                                        &metadata,
                                        upstream,
                                        &endpoint,
                                        outbound_proto,
                                        is_passthrough,
                                        UpstreamTransportKind::Http,
                                        fallback_count,
                                        status,
                                        &err_bytes,
                                        Some(summarize_error_body(&err_bytes)),
                                        audit,
                                        request_body_text,
                                    );
                                }
                                fill_dispatch_track(
                                    dispatch_track.as_deref_mut(),
                                    upstream,
                                    &endpoint,
                                    outbound_proto,
                                    is_passthrough,
                                    UpstreamTransportKind::Http,
                                    fallback_count,
                                    None,
                                );
                                return GatewayResponse::Buffered {
                                    status,
                                    content_type,
                                    headers: resp_headers,
                                    body: Bytes::from(err_bytes),
                                };
                            }
                            ErrorAction::TryNextProtocol => {
                                last_failure = Some(LastFailureRecord {
                                    upstream: upstream.clone(),
                                    endpoint,
                                    outbound_proto,
                                    passthrough: is_passthrough,
                                    upstream_transport: UpstreamTransportKind::Http,
                                    status,
                                    content_type,
                                    headers: resp_headers,
                                    body: err_bytes,
                                });
                                continue;
                            }
                            ErrorAction::TryNextMember { advance_failover } => {
                                if is_aggregate && advance_failover && allow_failover_advance {
                                    record_relay_request_failure_for(settings, &upstream.id);
                                }
                                last_failure = Some(LastFailureRecord {
                                    upstream: upstream.clone(),
                                    endpoint,
                                    outbound_proto,
                                    passthrough: is_passthrough,
                                    upstream_transport: UpstreamTransportKind::Http,
                                    status,
                                    content_type,
                                    headers: resp_headers,
                                    body: err_bytes,
                                });
                                try_next_member = true;
                                break;
                            }
                        }
                    }
                    Err(err) => {
                        let msg = format!("连接上游失败：{err}");
                        audit.record_attempt(&model, None, Some(msg.clone()));
                        let body = serde_json::to_vec(&json!({
                            "error": {"code": "upstream_network_error", "message": msg}
                        }))
                        .unwrap_or_default();
                        last_failure = Some(LastFailureRecord {
                            upstream: upstream.clone(),
                            endpoint,
                            outbound_proto,
                            passthrough: is_passthrough,
                            upstream_transport: UpstreamTransportKind::Http,
                            status: 502,
                            content_type: "application/json; charset=utf-8".to_string(),
                            headers: Vec::new(),
                            body,
                        });
                        if is_aggregate {
                            if allow_failover_advance {
                                record_relay_request_failure_for(settings, &upstream.id);
                            }
                            try_next_member = true;
                        }
                        // 网络连接错误指向不可达主机，同主机换协议不会恢复，直接跳出当前成员循环避免重复空等。
                        break;
                    }
                };

                let status = http_resp.status().as_u16();
                let resp_headers = collect_forwardable_response_headers(http_resp.headers());
                let content_type = http_resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/json; charset=utf-8")
                    .to_string();

                // 2xx HTML 假成功页（含 Cloudflare/WAF 拦截页）：当作 502 临时故障，不污染 30 分钟 unfit！
                if content_type.to_ascii_lowercase().contains("text/html") {
                    let _ = http_resp.bytes().await;
                    let msg = "上游返回了 HTML 页面而非模型接口响应".to_string();
                    audit.record_attempt(&model, Some(status), Some(msg.clone()));
                    let body = serde_json::to_vec(&json!({
                        "error": {
                            "code": "invalid_upstream_html",
                            "message": msg
                        }
                    }))
                    .unwrap_or_default();
                    last_failure = Some(LastFailureRecord {
                        upstream: upstream.clone(),
                        endpoint,
                        outbound_proto,
                        passthrough: is_passthrough,
                        upstream_transport: UpstreamTransportKind::Http,
                        status: 502,
                        content_type: "application/json; charset=utf-8".to_string(),
                        headers: Vec::new(),
                        body,
                    });
                    if is_aggregate {
                        if allow_failover_advance {
                            record_relay_request_failure_for(settings, &upstream.id);
                        }
                        try_next_member = true;
                        break;
                    }
                    continue;
                }

                // 若是非流式调用因 StreamRequired 走透明流收集：读取全部 SSE 并拼装为目标协议的单条 JSON 响应。
                if force_stream_collect {
                    let raw_sse = match tokio::time::timeout(idle_timeout, http_resp.bytes()).await
                    {
                        Ok(Ok(b)) => b.to_vec(),
                        Ok(Err(err)) => {
                            return json_error_response(
                                502,
                                "upstream_read_error",
                                &format!("读取上游流式响应失败：{err}"),
                            );
                        }
                        Err(_) => {
                            return json_error_response(
                                504,
                                "upstream_timeout",
                                &format!(
                                    "读取上游流式响应超过空闲超时（{}s）",
                                    idle_timeout.as_secs()
                                ),
                            );
                        }
                    };
                    if raw_sse.is_empty() || looks_like_html(&raw_sse) {
                        let msg = "上游返回了空响应或 HTML 页面而非模型响应".to_string();
                        audit.record_attempt(&model, Some(status), Some(msg.clone()));
                        let body = serde_json::to_vec(&json!({
                            "error": {"code": "invalid_upstream_html", "message": msg}
                        }))
                        .unwrap_or_default();
                        last_failure = Some(LastFailureRecord {
                            upstream: upstream.clone(),
                            endpoint,
                            outbound_proto,
                            passthrough: is_passthrough,
                            upstream_transport: UpstreamTransportKind::Http,
                            status: 502,
                            content_type: "application/json; charset=utf-8".to_string(),
                            headers: Vec::new(),
                            body,
                        });
                        if is_aggregate {
                            if allow_failover_advance {
                                record_relay_request_failure_for(settings, &upstream.id);
                            }
                            try_next_member = true;
                            break;
                        }
                        continue;
                    }
                    let final_bytes = match collect_sse_or_json_to_inbound_json(
                        outbound_proto,
                        req.inbound_protocol,
                        &raw_sse,
                        &model,
                        &codec_ctx,
                    ) {
                        Ok(bytes) => bytes,
                        Err(err) => {
                            return json_error_response(
                                502,
                                "response_translate_failed",
                                &format!("流式响应聚合失败：{err}"),
                            );
                        }
                    };
                    if is_aggregate {
                        record_relay_request_event(settings, RotationEvent::Success);
                    }
                    if !is_internal_compaction {
                        if let Some(mut obs) = CacheResponseObserver::new(
                            upstream,
                            to_cache_protocol(outbound_proto),
                            &endpoint,
                            &req_json,
                            &outbound_body,
                            &request_context,
                            looks_like_sse(&raw_sse),
                            started_at,
                        ) {
                            obs.observe_bytes(&raw_sse);
                            obs.finish();
                        }
                    }
                    audit.record_attempt(&model, Some(status), None);
                    if should_log {
                        self.log_buffered_outcome(
                            &req_id,
                            timestamp_ms,
                            started_at,
                            &req,
                            &metadata,
                            upstream,
                            &endpoint,
                            outbound_proto,
                            is_passthrough,
                            UpstreamTransportKind::Http,
                            fallback_count,
                            status,
                            &final_bytes,
                            None,
                            audit,
                            request_body_text,
                        );
                    }
                    fill_dispatch_track(
                        dispatch_track.as_deref_mut(),
                        upstream,
                        &endpoint,
                        outbound_proto,
                        is_passthrough,
                        UpstreamTransportKind::Http,
                        fallback_count,
                        Some((&raw_sse, outbound_proto)),
                    );
                    return GatewayResponse::Buffered {
                        status,
                        content_type: "application/json; charset=utf-8".to_string(),
                        headers: resp_headers,
                        body: Bytes::from(final_bytes),
                    };
                }

                // 仅在客户端显式要求流式响应时走流式转发；若客户端请求非流式（含内部压缩强制 stream: false）
                // 但上游无视参数返回 `200 text/event-stream`，则落入下方非流式读取分支并聚合成目标协议单 JSON。
                if stream {
                    // 预读首块嗅探（受空闲超时保护）：拦截未标 text/html 的 HTML 假 200 / 空流，避免发出假 200 后才出错。
                    let mut raw_stream = http_resp.bytes_stream();
                    let first_chunk: Result<Option<Bytes>, String> = loop {
                        match tokio::time::timeout(idle_timeout, raw_stream.next()).await {
                            Ok(Some(Ok(chunk))) if chunk.is_empty() => continue,
                            Ok(Some(Ok(chunk))) => break Ok(Some(chunk)),
                            Ok(Some(Err(err))) => break Err(err.to_string()),
                            Ok(None) => break Ok(None),
                            Err(_) => {
                                break Err(format!(
                                    "等待上游流首包超过空闲超时（{}s）",
                                    idle_timeout.as_secs()
                                ));
                            }
                        }
                    };
                    let first_bytes = match first_chunk {
                        Ok(Some(chunk)) => chunk,
                        Ok(None) => {
                            let msg = "上游返回了空的流式响应".to_string();
                            audit.record_attempt(&model, Some(status), Some(msg.clone()));
                            let body = serde_json::to_vec(&json!({
                                "error": {"code": "empty_upstream_stream", "message": msg}
                            }))
                            .unwrap_or_default();
                            last_failure = Some(LastFailureRecord {
                                upstream: upstream.clone(),
                                endpoint,
                                outbound_proto,
                                passthrough: is_passthrough,
                                upstream_transport: UpstreamTransportKind::Http,
                                status: 502,
                                content_type: "application/json; charset=utf-8".to_string(),
                                headers: Vec::new(),
                                body,
                            });
                            if is_aggregate {
                                if allow_failover_advance {
                                    record_relay_request_failure_for(settings, &upstream.id);
                                }
                                try_next_member = true;
                                break;
                            }
                            continue;
                        }
                        Err(err) => {
                            let msg = format!("读取上游流首包失败：{err}");
                            audit.record_attempt(&model, Some(status), Some(msg.clone()));
                            let body = serde_json::to_vec(&json!({
                                "error": {"code": "upstream_read_error", "message": msg}
                            }))
                            .unwrap_or_default();
                            last_failure = Some(LastFailureRecord {
                                upstream: upstream.clone(),
                                endpoint,
                                outbound_proto,
                                passthrough: is_passthrough,
                                upstream_transport: UpstreamTransportKind::Http,
                                status: 502,
                                content_type: "application/json; charset=utf-8".to_string(),
                                headers: Vec::new(),
                                body,
                            });
                            if is_aggregate {
                                if allow_failover_advance {
                                    record_relay_request_failure_for(settings, &upstream.id);
                                }
                                try_next_member = true;
                                break;
                            }
                            continue;
                        }
                    };

                    if looks_like_html(&first_bytes) {
                        let msg = "上游返回了 HTML 页面而非 SSE 模型流".to_string();
                        audit.record_attempt(&model, Some(status), Some(msg.clone()));
                        let body = serde_json::to_vec(&json!({
                            "error": {"code": "invalid_upstream_html", "message": msg}
                        }))
                        .unwrap_or_default();
                        last_failure = Some(LastFailureRecord {
                            upstream: upstream.clone(),
                            endpoint,
                            outbound_proto,
                            passthrough: is_passthrough,
                            upstream_transport: UpstreamTransportKind::Http,
                            status: 502,
                            content_type: "application/json; charset=utf-8".to_string(),
                            headers: Vec::new(),
                            body,
                        });
                        if is_aggregate {
                            if allow_failover_advance {
                                record_relay_request_failure_for(settings, &upstream.id);
                            }
                            try_next_member = true;
                            break;
                        }
                        continue;
                    }

                    // 上游无视 stream: true 直接返回了完整 JSON（非 SSE），自动转为单响应返回。
                    let ct_is_json = content_type.to_ascii_lowercase().contains("application/json");
                    if ct_is_json && !looks_like_sse(&first_bytes) {
                        let mut full = first_bytes.to_vec();
                        while let Ok(Some(Ok(next_chunk))) =
                            tokio::time::timeout(idle_timeout, raw_stream.next()).await
                        {
                            full.extend_from_slice(&next_chunk);
                        }
                        let final_bytes = if is_passthrough {
                            full.clone()
                        } else {
                            match translate_non_streaming_response(
                                outbound_proto,
                                req.inbound_protocol,
                                &full,
                                &model,
                                &codec_ctx,
                            ) {
                                Ok(translated) => translated,
                                Err(err) => {
                                    return json_error_response(
                                        502,
                                        "response_translate_failed",
                                        &format!("跨协议响应翻译失败：{err}"),
                                    );
                                }
                            }
                        };
                        if !is_internal_compaction {
                            if let Some(mut obs) = CacheResponseObserver::new(
                                upstream,
                                to_cache_protocol(outbound_proto),
                                &endpoint,
                                &req_json,
                                &outbound_body,
                                &request_context,
                                false,
                                started_at,
                            ) {
                                obs.observe_bytes(&full);
                                obs.finish();
                            }
                        }
                        if is_aggregate {
                            record_relay_request_event(settings, RotationEvent::Success);
                        }
                        audit.record_attempt(&model, Some(status), None);
                        if should_log {
                            self.log_buffered_outcome(
                                &req_id,
                                timestamp_ms,
                                started_at,
                                &req,
                                &metadata,
                                upstream,
                                &endpoint,
                                outbound_proto,
                                is_passthrough,
                                UpstreamTransportKind::Http,
                                fallback_count,
                                status,
                                &final_bytes,
                                None,
                                audit,
                                request_body_text,
                            );
                        }
                        fill_dispatch_track(
                            dispatch_track.as_deref_mut(),
                            upstream,
                            &endpoint,
                            outbound_proto,
                            is_passthrough,
                            UpstreamTransportKind::Http,
                            fallback_count,
                            Some((&full, outbound_proto)),
                        );
                        return GatewayResponse::Buffered {
                            status,
                            content_type: "application/json; charset=utf-8".to_string(),
                            headers: resp_headers,
                            body: Bytes::from(final_bytes),
                        };
                    }

                    if is_aggregate {
                        record_relay_request_event(settings, RotationEvent::Success);
                    }
                    audit.record_attempt(&model, Some(status), None);
                    let prepended = futures_util::stream::once(async move { Ok(first_bytes) }).chain(
                        raw_stream
                            .map(|item| item.map_err(|e| anyhow::anyhow!("读取上游流失败：{e}"))),
                    );
                    let cache_observer = (!is_internal_compaction)
                        .then(|| {
                            CacheResponseObserver::new(
                                upstream,
                                to_cache_protocol(outbound_proto),
                                &endpoint,
                                &req_json,
                                &outbound_body,
                                &request_context,
                                true,
                                started_at,
                            )
                        })
                        .flatten();
                    let log_ctx = StreamLogContext {
                        enabled: should_log,
                        record_id: req_id,
                        timestamp_ms,
                        started_at,
                        method: req.method,
                        path: req.path,
                        remote_addr: req.remote_addr,
                        transport: req.transport,
                        model,
                        reasoning_effort: metadata.reasoning_effort,
                        reasoning_source: metadata.reasoning_source,
                        compaction_requested: metadata.compaction_requested,
                        service_tier: metadata.service_tier,
                        relay_id: upstream.id.clone(),
                        relay_name: upstream.name.clone(),
                        endpoint: endpoint.clone(),
                        inbound_protocol: req.inbound_protocol,
                        outbound_protocol: outbound_proto,
                        passthrough: is_passthrough,
                        upstream_transport: UpstreamTransportKind::Http,
                        fallback_count,
                        request_bytes: request_bytes_len,
                        request_body: request_body_text,
                        audit,
                        cache_observer,
                    };
                    fill_dispatch_track(
                        dispatch_track.as_deref_mut(),
                        upstream,
                        &endpoint,
                        outbound_proto,
                        is_passthrough,
                        UpstreamTransportKind::Http,
                        fallback_count,
                        None,
                    );
                    return build_streaming_gateway_response(
                        Box::pin(prepended),
                        resp_headers,
                        req.inbound_protocol,
                        outbound_proto,
                        is_passthrough,
                        codec_ctx,
                        idle_timeout,
                        log_ctx,
                    );
                }

                // 非流式 JSON 响应
                let raw_bytes = match tokio::time::timeout(idle_timeout, http_resp.bytes()).await {
                    Ok(Ok(b)) => b.to_vec(),
                    Ok(Err(err)) => {
                        return json_error_response(
                            502,
                            "upstream_read_error",
                            &format!("读取上游响应体失败：{err}"),
                        );
                    }
                    Err(_) => {
                        return json_error_response(
                            504,
                            "upstream_timeout",
                            &format!("读取上游响应体超过空闲超时（{}s）", idle_timeout.as_secs()),
                        );
                    }
                };

                if raw_bytes.is_empty() || looks_like_html(&raw_bytes) {
                    let msg = "上游返回了空响应或 HTML 页面而非 JSON 响应".to_string();
                    audit.record_attempt(&model, Some(status), Some(msg.clone()));
                    let body = serde_json::to_vec(&json!({
                        "error": {"code": "invalid_upstream_html", "message": msg}
                    }))
                    .unwrap_or_default();
                    last_failure = Some(LastFailureRecord {
                        upstream: upstream.clone(),
                        endpoint,
                        outbound_proto,
                        passthrough: is_passthrough,
                        upstream_transport: UpstreamTransportKind::Http,
                        status: 502,
                        content_type: "application/json; charset=utf-8".to_string(),
                        headers: Vec::new(),
                        body,
                    });
                    if is_aggregate {
                        if allow_failover_advance {
                            record_relay_request_failure_for(settings, &upstream.id);
                        }
                        try_next_member = true;
                        break;
                    }
                    continue;
                }

                let body_is_sse = looks_like_sse(&raw_bytes);
                let content_type_is_sse = content_type
                    .to_ascii_lowercase()
                    .contains("text/event-stream");

                if !is_internal_compaction {
                    if let Some(mut obs) = CacheResponseObserver::new(
                        upstream,
                        to_cache_protocol(outbound_proto),
                        &endpoint,
                        &req_json,
                        &outbound_body,
                        &request_context,
                        body_is_sse,
                        started_at,
                    ) {
                        obs.observe_bytes(&raw_bytes);
                        obs.finish();
                    }
                }

                let final_bytes = if is_passthrough && !body_is_sse && !content_type_is_sse {
                    raw_bytes.clone()
                } else if body_is_sse || content_type_is_sse {
                    match collect_sse_or_json_to_inbound_json(
                        outbound_proto,
                        req.inbound_protocol,
                        &raw_bytes,
                        &model,
                        &codec_ctx,
                    ) {
                        Ok(translated) => translated,
                        Err(err) => {
                            return json_error_response(
                                502,
                                "response_translate_failed",
                                &format!("流式响应聚合失败：{err}"),
                            );
                        }
                    }
                } else {
                    match translate_non_streaming_response(
                        outbound_proto,
                        req.inbound_protocol,
                        &raw_bytes,
                        &model,
                        &codec_ctx,
                    ) {
                        Ok(translated) => translated,
                        Err(err) => {
                            return json_error_response(
                                502,
                                "response_translate_failed",
                                &format!("跨协议响应翻译失败：{err}"),
                            );
                        }
                    }
                };

                if is_aggregate {
                    record_relay_request_event(settings, RotationEvent::Success);
                }
                audit.record_attempt(&model, Some(status), None);
                if should_log {
                    self.log_buffered_outcome(
                        &req_id,
                        timestamp_ms,
                        started_at,
                        &req,
                        &metadata,
                        upstream,
                        &endpoint,
                        outbound_proto,
                        is_passthrough,
                        UpstreamTransportKind::Http,
                        fallback_count,
                        status,
                        &final_bytes,
                        None,
                        audit,
                        request_body_text,
                    );
                }

                fill_dispatch_track(
                    dispatch_track.as_deref_mut(),
                    upstream,
                    &endpoint,
                    outbound_proto,
                    is_passthrough,
                    UpstreamTransportKind::Http,
                    fallback_count,
                    Some((&raw_bytes, outbound_proto)),
                );
                return GatewayResponse::Buffered {
                    status,
                    content_type: "application/json; charset=utf-8".to_string(),
                    headers: resp_headers,
                    body: Bytes::from(final_bytes),
                };
            }

            if !try_next_member && !is_aggregate {
                break;
            }
        }

        if let Some(fail) = last_failure {
            if self.log_requests && !is_internal_compaction {
                self.log_buffered_outcome(
                    &req_id,
                    timestamp_ms,
                    started_at,
                    &req,
                    &metadata,
                    &fail.upstream,
                    &fail.endpoint,
                    fail.outbound_proto,
                    fail.passthrough,
                    fail.upstream_transport,
                    fallback_count,
                    fail.status,
                    &fail.body,
                    Some(summarize_error_body(&fail.body)),
                    audit,
                    request_body_text,
                );
            }
            fill_dispatch_track(
                dispatch_track.as_deref_mut(),
                &fail.upstream,
                &fail.endpoint,
                fail.outbound_proto,
                fail.passthrough,
                fail.upstream_transport,
                fallback_count,
                None,
            );
            return GatewayResponse::Buffered {
                status: fail.status,
                content_type: fail.content_type,
                headers: fail.headers,
                body: Bytes::from(fail.body),
            };
        }
        json_error_response(503, "no_viable_route", "所有上游渠道与协议均不可用")
    }

    /// 处理 Claude Code `POST /v1/messages/count_tokens`：优先转发到支持 Anthropic 的上游，
    /// 若无支持渠道或上游返回 404/405/501/不支持该端点的 400，则本地估算返回 `200 {"input_tokens": ...}`。
    async fn forward_count_tokens(
        &self,
        candidates: &[RelayProfile],
        req: &InboundGatewayRequest,
        req_json: &Value,
    ) -> GatewayResponse {
        let anthropic_candidates: Vec<&RelayProfile> = candidates
            .iter()
            .filter(|p| {
                p.detected_supported_protocols()
                    .is_none_or(|protos| protos.contains(&RelayProtocol::Anthropic))
                    && !self.is_unfit(&p.id, API_REFUSED_SENTINEL, RelayProtocol::Anthropic)
            })
            .collect();

        let request_context = RequestContext::from_headers(req.headers.clone());
        let has_beta_query = req
            .path
            .split_once('?')
            .is_some_and(|(_, q)| q.split('&').any(|pair| pair.eq_ignore_ascii_case("beta=true")));

        for upstream in anthropic_candidates {
            let mut url = anthropic_count_tokens_endpoint_url(upstream);
            if has_beta_query {
                url.push_str("?beta=true");
            }
            let ua = effective_user_agent(upstream, request_context.user_agent());
            let Ok(client) =
                crate::http_client::proxied_client_with_timeout(&ua, Duration::from_secs(30))
            else {
                continue;
            };
            let auth_style = self.effective_anthropic_auth(&upstream.id, &url);
            let mut builder = client
                .post(&url)
                .header("content-type", "application/json")
                .header("accept", "application/json");
            builder = apply_outbound_headers(
                builder,
                upstream,
                RelayProtocol::Anthropic,
                auth_style,
                true,
                &request_context,
                &req.headers,
            );
            let Ok(resp) = builder.body(req.body.clone()).send().await else {
                continue;
            };
            let status = resp.status().as_u16();
            let headers = collect_forwardable_response_headers(resp.headers());
            let content_type = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/json; charset=utf-8")
                .to_string();
            let body = resp.bytes().await.unwrap_or_default();

            if (200..300).contains(&status)
                && !body.is_empty()
                && !looks_like_html(&body)
                && serde_json::from_slice::<Value>(&body)
                    .ok()
                    .and_then(|v| v.get("input_tokens").and_then(Value::as_u64))
                    .is_some()
            {
                return GatewayResponse::Buffered {
                    status,
                    content_type,
                    headers,
                    body,
                };
            }

            if status == 429 {
                return GatewayResponse::Buffered {
                    status,
                    content_type,
                    headers,
                    body,
                };
            }
            // 404/405/501/5xx/401/402/403 或不支持该端点的 400 继续尝试下一个候选，全部不支持则走本地估算。
        }

        let estimated = estimate_anthropic_input_tokens(req_json);
        let body = serde_json::to_vec(&json!({ "input_tokens": estimated })).unwrap_or_default();
        GatewayResponse::Buffered {
            status: 200,
            content_type: "application/json; charset=utf-8".to_string(),
            headers: Vec::new(),
            body: Bytes::from(body),
        }
    }

    async fn forward_auxiliary_passthrough(
        &self,
        candidates: &[RelayProfile],
        req: &InboundGatewayRequest,
        protocol: RelayProtocol,
        url_builder: fn(&RelayProfile) -> String,
    ) -> GatewayResponse {
        let request_context = RequestContext::from_headers(req.headers.clone());
        let is_aggregate = candidates.len() > 1;
        let mut last_resp: Option<(u16, String, Vec<(String, String)>, Bytes)> = None;

        for upstream in candidates {
            let url = url_builder(upstream);
            let ua = effective_user_agent(upstream, request_context.user_agent());
            let Ok(client) =
                crate::http_client::proxied_client_with_timeout(&ua, Duration::from_secs(60))
            else {
                continue;
            };
            let auth_style = if protocol == RelayProtocol::Anthropic {
                self.effective_anthropic_auth(&upstream.id, &url)
            } else {
                AnthropicAuthStyle::Dual
            };
            let mut builder = client
                .post(&url)
                .header("content-type", "application/json")
                .header("accept", "application/json");
            builder = apply_outbound_headers(
                builder,
                upstream,
                protocol,
                auth_style,
                true,
                &request_context,
                &req.headers,
            );
            match builder.body(req.body.clone()).send().await {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let headers = collect_forwardable_response_headers(resp.headers());
                    let content_type = resp
                        .headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("application/json; charset=utf-8")
                        .to_string();
                    let body = resp.bytes().await.unwrap_or_default();
                    if (200..300).contains(&status) || status == 429 {
                        return GatewayResponse::Buffered {
                            status,
                            content_type,
                            headers,
                            body,
                        };
                    }
                    let should_failover = is_aggregate
                        && (status >= 500 || matches!(status, 401 | 402 | 403 | 404 | 408 | 451));
                    last_resp = Some((status, content_type, headers, body));
                    if !should_failover {
                        break;
                    }
                }
                Err(_) => continue,
            }
        }
        if let Some((status, content_type, headers, body)) = last_resp {
            return GatewayResponse::Buffered {
                status,
                content_type,
                headers,
                body,
            };
        }
        json_error_response(502, "upstream_unavailable", "上游辅助接口不可用")
    }

    /// 决定本次请求按优先级尝试的上游渠道列表（单渠道直接返回；聚合组结合策略与 `/v1/models` 缓存排序并触发单飞后台刷新）。
    fn resolve_candidate_upstreams(
        self: &Arc<Self>,
        settings: &BackendSettings,
        conversation_key: Option<String>,
        model: &str,
    ) -> Vec<RelayProfile> {
        if let Some(agg) = settings.active_aggregate_relay_profile() {
            let primary = select_relay_for_request(
                settings,
                RotationContext {
                    conversation_id: conversation_key,
                },
            );
            let mut ordered = Vec::new();
            if let Ok(first) = primary {
                let fallbacks = fallback_relays_after(settings, &first.id).unwrap_or_default();
                ordered.push(first);
                for fb in fallbacks {
                    if !ordered.iter().any(|p| p.id == fb.id) {
                        ordered.push(fb);
                    }
                }
            } else {
                for (profile, _) in settings.usable_aggregate_members(&agg) {
                    ordered.push(profile);
                }
            }

            // 聚合选路辅助：若缓存缺失，在后台按单飞防重静默拉取 `/v1/models`；已有缓存时将包含该模型的成员前置。
            if !model.is_empty() && ordered.len() > 1 {
                let mut preferred = Vec::new();
                let mut deferred = Vec::new();
                for p in ordered {
                    match self.models_cache.cached_ids(&p) {
                        Some(ids) if ids.iter().any(|id| id.eq_ignore_ascii_case(model)) => {
                            preferred.push(p);
                        }
                        Some(_) => deferred.push(p),
                        None => {
                            if self.models_cache.try_begin_background_refresh(&p.id) {
                                let gw = Arc::clone(self);
                                let profile_clone = p.clone();
                                tokio::spawn(async move {
                                    let _ = gw.models_cache.fetch_or_cached(&profile_clone).await;
                                    gw.models_cache.end_background_refresh(&profile_clone.id);
                                });
                            }
                            preferred.push(p);
                        }
                    }
                }
                preferred.extend(deferred);
                return preferred;
            }
            return ordered;
        }

        settings
            .active_single_relay_profile()
            .filter(|p| p.is_usable_upstream())
            .into_iter()
            .collect()
    }

    /// 决定单个上游渠道的候选出站协议顺序（参考 Magpie `usable` + `MessagesFirst` + `ResponsesFirst`）。
    ///
    /// - 已探测渠道：严格限定在探测通过的 `allowed` 集合内；
    /// - Claude 模型：始终优先 Anthropic（保留原生 thinking 与 cache_control，不支持时自动降级）；
    /// - GPT/o/Codex：入站为 Responses、已探测支持 Responses 或官方 `api.openai.com` 时优先走 Responses（享 WS 加速）；
    /// - Gemini：入站为 Responses/Gemini、已探测支持 Gemini 或官方 `generativelanguage.googleapis.com` 时优先走 Gemini；
    /// - 非 GPT 已知编码模型（Kimi/DeepSeek/GLM/SWE/MiniMax/StepFun/MiMo 与 Qwen/Grok/OpenRouter）在 Responses 入站时：
    ///   优先经本网关转译到 Anthropic 或 Chat Completions（不支持时再降级），避免命中多协议中转站不完整的 `/v1/responses` 兼容层而丢弃 `apply_patch`/思考/`web_search` 适配；
    ///   在 Anthropic / Chat 入站时仍保持同协议零损耗透传。
    pub fn candidate_protocols(
        &self,
        upstream: &RelayProfile,
        inbound: RelayProtocol,
        model: &str,
    ) -> Vec<RelayProtocol> {
        let detected = upstream.detected_supported_protocols();
        let is_probed = detected.is_some();
        let allowed: Vec<RelayProtocol> = detected.unwrap_or_else(|| {
            vec![
                RelayProtocol::Responses,
                RelayProtocol::ChatCompletions,
                RelayProtocol::Anthropic,
                RelayProtocol::Gemini,
            ]
        });

        let priority: Vec<RelayProtocol> = if is_claude_model(model) {
            // Magpie MessagesFirst：Claude 模型优先走 Anthropic，以保留原生 thinking 与 cache_control。
            vec![
                RelayProtocol::Anthropic,
                inbound,
                RelayProtocol::ChatCompletions,
                RelayProtocol::Responses,
                RelayProtocol::Gemini,
            ]
        } else if is_openai_responses_family(model)
            && (is_probed
                || inbound == RelayProtocol::Responses
                || is_official_openai_host(upstream.effective_base_url()))
        {
            // Magpie ResponsesFirst：官方 OpenAI、入站本就是 Responses 或已探测确认支持 Responses 的渠道优先走 Responses（享 WS 加速）。
            vec![
                RelayProtocol::Responses,
                inbound,
                RelayProtocol::ChatCompletions,
                RelayProtocol::Anthropic,
                RelayProtocol::Gemini,
            ]
        } else if is_gemini_model(model)
            && (is_probed
                || inbound == RelayProtocol::Gemini
                || inbound == RelayProtocol::Responses
                || is_official_gemini_host(upstream.effective_base_url()))
        {
            vec![
                RelayProtocol::Gemini,
                inbound,
                RelayProtocol::ChatCompletions,
                RelayProtocol::Responses,
                RelayProtocol::Anthropic,
            ]
        } else if inbound == RelayProtocol::Responses && is_chat_preferred_on_responses_model(model)
        {
            // Qwen / Grok / OpenRouter 等 Chat 原生模型在 Codex Responses 入站时优先经本网关转译至 Chat。
            vec![
                RelayProtocol::ChatCompletions,
                RelayProtocol::Anthropic,
                RelayProtocol::Responses,
                RelayProtocol::Gemini,
            ]
        } else if inbound == RelayProtocol::Responses
            && is_anthropic_preferred_on_responses_model(model)
        {
            // Kimi / DeepSeek / GLM / SWE / MiniMax / StepFun / MiMo 在 Codex Responses 入站时优先经本网关转译至 Anthropic（再降级 Chat），
            // 避免多协议中转站的 `/v1/responses` 兼容层拒绝 `custom`（apply_patch）或误触发 Kimi `web_search` 幻觉。
            vec![
                RelayProtocol::Anthropic,
                RelayProtocol::ChatCompletions,
                RelayProtocol::Responses,
                RelayProtocol::Gemini,
            ]
        } else {
            // 其余场景（如 Anthropic/Chat 同协议入站或未知别名）：优先入站同协议零损耗透传，失败再依次降级。
            vec![
                inbound,
                RelayProtocol::ChatCompletions,
                RelayProtocol::Responses,
                RelayProtocol::Anthropic,
                RelayProtocol::Gemini,
            ]
        };

        let mut out = Vec::new();
        for proto in &priority {
            if !allowed.contains(proto) || out.contains(proto) {
                continue;
            }
            if self.is_unfit(&upstream.id, API_REFUSED_SENTINEL, *proto)
                || (!model.is_empty() && self.is_unfit(&upstream.id, model, *proto))
            {
                continue;
            }
            out.push(*proto);
        }

        // 若全部被标记 unfit，按优先级从 `allowed` 中取保底协议（不再强行塞入上游明确不支持的 `inbound`）。
        if out.is_empty() {
            for proto in &priority {
                if allowed.contains(proto) && !out.contains(proto) {
                    out.push(*proto);
                    break;
                }
            }
        }
        if out.is_empty() {
            out.push(inbound);
        }
        out
    }

    #[allow(clippy::too_many_arguments)]
    fn log_buffered_outcome(
        &self,
        record_id: &str,
        timestamp_ms: u64,
        started_at: Instant,
        req: &InboundGatewayRequest,
        metadata: &crate::proxy_log::RequestMetadata,
        upstream: &RelayProfile,
        endpoint: &str,
        outbound_proto: RelayProtocol,
        passthrough: bool,
        upstream_transport: UpstreamTransportKind,
        fallback_count: u32,
        status: u16,
        response_bytes: &[u8],
        error: Option<String>,
        audit: ProxyRequestAudit,
        request_body: String,
    ) {
        self.log_buffered_outcome_with_compaction(
            record_id,
            timestamp_ms,
            started_at,
            req,
            metadata,
            upstream,
            endpoint,
            outbound_proto,
            passthrough,
            upstream_transport,
            fallback_count,
            status,
            response_bytes,
            error,
            audit,
            request_body,
            CompactionLogMeta::default(),
            false,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn log_buffered_outcome_with_compaction(
        &self,
        record_id: &str,
        timestamp_ms: u64,
        started_at: Instant,
        req: &InboundGatewayRequest,
        metadata: &crate::proxy_log::RequestMetadata,
        upstream: &RelayProfile,
        endpoint: &str,
        outbound_proto: RelayProtocol,
        passthrough: bool,
        upstream_transport: UpstreamTransportKind,
        fallback_count: u32,
        status: u16,
        response_bytes: &[u8],
        error: Option<String>,
        mut audit: ProxyRequestAudit,
        request_body: String,
        compaction_meta: CompactionLogMeta,
        was_stream: bool,
    ) {
        if !self.log_requests {
            return;
        }
        let mut captured = Vec::new();
        let truncated = append_capture(&mut captured, response_bytes);
        let mut observer = UpstreamResponseModelObserver::default();
        let skip_reobserve = compaction_meta.skip_response_model_reobserve
            || compaction_meta.observed_upstream_response_model.is_some()
            || compaction_meta.observed_confirmed_response_model.is_some();
        if (200..300).contains(&status) {
            // 压缩链路在 restore_response_model 之前已观测原始上游模型；避免用还原后的 response_bytes 覆盖真实模型与确认对。
            if !skip_reobserve {
                let log_proto = to_log_protocol(req.inbound_protocol);
                if was_stream || looks_like_sse(response_bytes) {
                    observer.observe_sse_chunk(response_bytes, log_proto);
                    observer.finish_sse(log_proto);
                } else {
                    observer.observe_json(response_bytes, log_proto);
                }
                audit.observe_response(&observer);
            }
        } else {
            audit.outcome = Some(ProxyRequestOutcome::Failed);
        }
        let upstream_response_model = compaction_meta
            .observed_upstream_response_model
            .or_else(|| observer.model());
        let reasoning_tokens = compaction_meta.observed_reasoning_tokens.or_else(|| {
            crate::proxy_log::extract_reasoning_tokens_from_response_body(response_bytes)
        });
        let elapsed = started_at.elapsed().as_millis() as u64;
        let record = ProxyRequestRecord {
            id: record_id.to_string(),
            audit,
            state: ProxyRequestState::Completed,
            transport: req.transport,
            timestamp_ms,
            method: req.method.clone(),
            path: req.path.clone(),
            remote_addr: req.remote_addr.clone(),
            model: metadata.model.clone(),
            upstream_request_model: metadata
                .upstream_request_model
                .clone()
                .or_else(|| metadata.model.clone()),
            upstream_response_model,
            independent_compaction_model: compaction_meta.independent_compaction_model,
            independent_compaction_usage: compaction_meta.independent_compaction_usage,
            reasoning_tokens,
            reasoning_effort: metadata.reasoning_effort.clone(),
            reasoning_source: metadata.reasoning_source.clone(),
            compaction_requested: metadata.compaction_requested,
            layered_compaction_triggered: compaction_meta.layered_compaction_triggered,
            layered_compaction_retain_tokens: compaction_meta.layered_compaction_retain_tokens,
            layered_compaction_retained_items: compaction_meta.layered_compaction_retained_items,
            layered_compaction_retained_chars: compaction_meta.layered_compaction_retained_chars,
            layered_compaction_before_response_body: compaction_meta
                .layered_compaction_before_response_body,
            service_tier: metadata.service_tier.clone(),
            relay_id: Some(upstream.id.clone()),
            relay_name: Some(upstream.name.clone()),
            endpoint: Some(endpoint.to_string()),
            inbound_protocol: Some(req.inbound_protocol.as_str().to_string()),
            outbound_protocol: Some(outbound_proto.as_str().to_string()),
            passthrough: Some(passthrough),
            upstream_transport: Some(upstream_transport.as_str().to_string()),
            fallback_count: Some(fallback_count),
            response_protocol: Some(outbound_proto.as_str().to_string()),
            status_code: Some(status),
            first_token_ms: Some(elapsed),
            duration_ms: Some(elapsed),
            stream: was_stream,
            request_bytes: request_body.len(),
            response_bytes: Some(response_bytes.len()),
            response_captured_bytes: Some(captured.len()),
            response_truncated: truncated,
            request_body,
            response_body: String::from_utf8_lossy(&captured).to_string(),
            error,
        };
        let _ = enqueue_record_nonblocking(&record);
    }
}

pub fn global_gateway() -> &'static Arc<Gateway> {
    static GATEWAY: OnceLock<Arc<Gateway>> = OnceLock::new();
    GATEWAY.get_or_init(|| Gateway::new(SettingsStore::default()))
}

enum HttpAttemptResult {
    Success(reqwest::Response),
    Error {
        status: u16,
        content_type: String,
        resp_headers: Vec<(String, String)>,
        err_bytes: Vec<u8>,
    },
}

struct LastFailureRecord {
    upstream: RelayProfile,
    endpoint: String,
    outbound_proto: RelayProtocol,
    passthrough: bool,
    upstream_transport: UpstreamTransportKind,
    status: u16,
    content_type: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

enum ErrorAction {
    ReturnImmediately,
    TryNextProtocol,
    TryNextMember { advance_failover: bool },
}

fn handle_error_classification(
    gateway: &Gateway,
    upstream: &RelayProfile,
    model: &str,
    outbound_proto: RelayProtocol,
    class: UpstreamErrorClass,
    is_aggregate: bool,
    has_more_protocols_on_member: bool,
) -> ErrorAction {
    match class {
        // 用户要求（2026-11-29）：429 严格原样透传，不冷却、不拦截、不静默改写。
        UpstreamErrorClass::RateLimited => ErrorAction::ReturnImmediately,
        UpstreamErrorClass::ApiRefused => {
            gateway.mark_unfit(&upstream.id, API_REFUSED_SENTINEL, outbound_proto);
            if has_more_protocols_on_member {
                ErrorAction::TryNextProtocol
            } else if is_aggregate {
                ErrorAction::TryNextMember {
                    advance_failover: false,
                }
            } else {
                ErrorAction::ReturnImmediately
            }
        }
        UpstreamErrorClass::WrongEndpoint => {
            if !model.is_empty() {
                gateway.mark_unfit(&upstream.id, model, outbound_proto);
            }
            if has_more_protocols_on_member {
                ErrorAction::TryNextProtocol
            } else if is_aggregate {
                ErrorAction::TryNextMember {
                    advance_failover: false,
                }
            } else {
                ErrorAction::ReturnImmediately
            }
        }
        UpstreamErrorClass::NoChannel => {
            // 仅当当前渠道还有其他可用协议时才记 unfit 并切协议；单协议渠道短暂无通道不得拉黑 30 分钟。
            if has_more_protocols_on_member {
                if !model.is_empty() {
                    gateway.mark_unfit(&upstream.id, model, outbound_proto);
                }
                ErrorAction::TryNextProtocol
            } else if is_aggregate {
                ErrorAction::TryNextMember {
                    advance_failover: false,
                }
            } else {
                ErrorAction::ReturnImmediately
            }
        }
        UpstreamErrorClass::ModelNotFound => {
            if is_aggregate {
                // 单模型缺失只尝试下一个成员，不翻转全局 failover 主指针影响其他模型。
                ErrorAction::TryNextMember {
                    advance_failover: false,
                }
            } else {
                ErrorAction::ReturnImmediately
            }
        }
        UpstreamErrorClass::MemberUnavailable | UpstreamErrorClass::TransientServer => {
            if is_aggregate {
                ErrorAction::TryNextMember {
                    advance_failover: true,
                }
            } else {
                ErrorAction::ReturnImmediately
            }
        }
        UpstreamErrorClass::ClientError => ErrorAction::ReturnImmediately,
    }
}

fn apply_chat_token_field_swap(body: &mut Value, swap: ChatTokenFieldSwap) {
    let Some(obj) = body.as_object_mut() else {
        return;
    };
    match swap {
        ChatTokenFieldSwap::UseMaxCompletionTokens => {
            if let Some(val) = obj.remove("max_tokens") {
                obj.entry("max_completion_tokens".to_string()).or_insert(val);
            }
        }
        ChatTokenFieldSwap::UseMaxTokens => {
            if let Some(val) = obj.remove("max_completion_tokens") {
                obj.entry("max_tokens".to_string()).or_insert(val);
            }
        }
    }
}

/// 粗略估算 Anthropic `/v1/messages/count_tokens` 输入 token 数（当上游不支持 count_tokens 时的兜底）。
fn estimate_anthropic_input_tokens(req: &Value) -> u64 {
    let mut chars: usize = 0;
    let mut image_count: usize = 0;
    accumulate_text_and_images(req.get("system"), &mut chars, &mut image_count);
    accumulate_text_and_images(req.get("messages"), &mut chars, &mut image_count);
    accumulate_text_and_images(req.get("tools"), &mut chars, &mut image_count);
    let text_tokens = (chars as u64).div_ceil(3).max(1);
    text_tokens.saturating_add((image_count as u64).saturating_mul(1600))
}

fn accumulate_text_and_images(val: Option<&Value>, chars: &mut usize, images: &mut usize) {
    let Some(val) = val else {
        return;
    };
    match val {
        Value::String(s) => *chars = chars.saturating_add(s.chars().count()),
        Value::Array(items) => {
            for item in items {
                accumulate_text_and_images(Some(item), chars, images);
            }
        }
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("image") {
                *images = images.saturating_add(1);
                return;
            }
            for (k, v) in map {
                if k == "data" && map.get("media_type").is_some() {
                    continue;
                }
                accumulate_text_and_images(Some(v), chars, images);
            }
        }
        _ => {}
    }
}

fn active_upstream_targets(settings: &BackendSettings) -> Vec<RelayProfile> {
    if let Some(agg) = settings.active_aggregate_relay_profile() {
        return settings
            .usable_aggregate_members(&agg)
            .into_iter()
            .map(|(p, _)| p)
            .collect();
    }
    settings
        .active_single_relay_profile()
        .filter(|p| p.is_usable_upstream())
        .into_iter()
        .collect()
}

fn effective_user_agent(upstream: &RelayProfile, inbound_ua: Option<&str>) -> String {
    if !upstream.user_agent.trim().is_empty() {
        return upstream.user_agent.trim().to_string();
    }
    if let Some(ua) = inbound_ua.map(str::trim).filter(|s| !s.is_empty()) {
        return ua.to_string();
    }
    format!("Elves/{}", env!("CARGO_PKG_VERSION"))
}

pub(crate) fn outbound_endpoint_url(
    upstream: &RelayProfile,
    protocol: RelayProtocol,
    model: &str,
    stream: bool,
) -> String {
    match protocol {
        RelayProtocol::Responses => {
            responses_endpoint_url(upstream, ResponsesRequestOperation::Create)
        }
        RelayProtocol::ChatCompletions => chat_completions_endpoint_url(upstream),
        RelayProtocol::Anthropic => anthropic_messages_endpoint_url(upstream),
        RelayProtocol::Gemini => gemini_generate_endpoint_url(upstream, model, stream),
    }
}

fn apply_outbound_headers(
    mut builder: reqwest::RequestBuilder,
    upstream: &RelayProfile,
    outbound_proto: RelayProtocol,
    anthropic_auth: AnthropicAuthStyle,
    is_passthrough: bool,
    request_context: &RequestContext,
    inbound_headers: &HeaderMap,
) -> reqwest::RequestBuilder {
    let key = upstream.api_key.trim();
    match outbound_proto {
        RelayProtocol::Anthropic => {
            let version = inbound_headers
                .get("anthropic-version")
                .and_then(|v| v.to_str().ok())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(ANTHROPIC_VERSION);
            builder = builder.header("anthropic-version", version);
            if is_passthrough {
                // 合并全部 `anthropic-beta` 头并过滤 API Key 渠道拒绝的 `oauth-*` beta 标记。
                let mut betas = Vec::new();
                for val in inbound_headers.get_all("anthropic-beta") {
                    if let Ok(text) = val.to_str() {
                        for token in text.split(',').map(str::trim) {
                            if !token.is_empty()
                                && !token.to_ascii_lowercase().starts_with("oauth-")
                                && !betas.iter().any(|existing: &String| existing.eq_ignore_ascii_case(token))
                            {
                                betas.push(token.to_string());
                            }
                        }
                    }
                }
                if !betas.is_empty() {
                    builder = builder.header("anthropic-beta", betas.join(","));
                }
                // Claude Code 指纹头透传（部分仅限 Claude CLI 访问的中转站会校验这些头）。
                if request_context
                    .user_agent()
                    .is_some_and(|ua| ua.to_ascii_lowercase().starts_with("claude-cli/"))
                {
                    for (name, val) in inbound_headers {
                        let lower = name.as_str().to_ascii_lowercase();
                        if lower == "x-app"
                            || lower.starts_with("x-stainless-")
                            || lower.starts_with("x-claude-code-")
                        {
                            if let Ok(val_str) = val.to_str() {
                                builder = builder.header(name.as_str(), val_str);
                            }
                        }
                    }
                }
            }
            if !key.is_empty() {
                match anthropic_auth {
                    AnthropicAuthStyle::Dual => {
                        builder = builder
                            .header("x-api-key", key)
                            .header("authorization", format!("Bearer {key}"));
                    }
                    AnthropicAuthStyle::ApiKeyOnly => {
                        builder = builder.header("x-api-key", key);
                    }
                    AnthropicAuthStyle::BearerOnly => {
                        builder = builder.header("authorization", format!("Bearer {key}"));
                    }
                }
            }
        }
        RelayProtocol::Gemini => {
            // Google Gemini API 要求 API Key 仅通过 `x-goog-api-key` 发送，附带 Bearer 会触发 401。
            if !key.is_empty() {
                builder = builder.header("x-goog-api-key", key);
            }
        }
        RelayProtocol::Responses => {
            if !key.is_empty() {
                builder = builder.header("authorization", format!("Bearer {key}"));
            }
            if is_passthrough {
                let forwarded =
                    request_context.headers_for(UpstreamHeaderRoute::NativeResponsesHttp);
                for (name, val) in &forwarded {
                    if let Ok(val_str) = val.to_str() {
                        builder = builder.header(name.as_str(), val_str);
                    }
                }
            }
        }
        RelayProtocol::ChatCompletions => {
            if !key.is_empty() {
                builder = builder.header("authorization", format!("Bearer {key}"));
            }
        }
    }
    builder
}

fn collect_forwardable_response_headers(
    headers: &reqwest::header::HeaderMap,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (name, val) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        let allow = matches!(
            lower.as_str(),
            "retry-after"
                | "retry-after-ms"
                | "request-id"
                | "x-request-id"
                | "x-oneapi-request-id"
        ) || lower.contains("ratelimit")
            || lower.starts_with("x-codex-")
            || lower.starts_with("openai-");
        if allow {
            if let Ok(val_str) = val.to_str() {
                out.push((lower, val_str.to_string()));
            }
        }
    }
    out
}

fn decode_inbound_ir(protocol: RelayProtocol, body: &Value) -> anyhow::Result<IrRequest> {
    match protocol {
        RelayProtocol::Responses => responses::decode_request(body),
        RelayProtocol::ChatCompletions => chat::decode_request(body),
        RelayProtocol::Anthropic => anthropic::decode_request(body),
        RelayProtocol::Gemini => anyhow::bail!("不支持 Gemini 作为入站协议"),
    }
}

fn encode_outbound_from_ir(
    protocol: RelayProtocol,
    ir: &IrRequest,
    ctx: &ProtocolCodecContext,
) -> anyhow::Result<Value> {
    match protocol {
        RelayProtocol::Responses => Ok(responses::encode_request(ir)),
        RelayProtocol::ChatCompletions => Ok(chat::encode_request(ir)),
        RelayProtocol::Anthropic => anthropic::encode_request_with_context(ir, ctx),
        RelayProtocol::Gemini => Ok(gemini::encode_request(ir)),
    }
}

fn translate_non_streaming_response(
    outbound_proto: RelayProtocol,
    inbound_proto: RelayProtocol,
    raw_bytes: &[u8],
    model: &str,
    ctx: &ProtocolCodecContext,
) -> anyhow::Result<Vec<u8>> {
    let parsed: Value = serde_json::from_slice(raw_bytes)?;
    let ir_resp = match outbound_proto {
        RelayProtocol::Responses => responses::decode_response(&parsed)?,
        RelayProtocol::ChatCompletions => chat::decode_response(&parsed)?,
        RelayProtocol::Anthropic => anthropic::decode_response(&parsed)?,
        RelayProtocol::Gemini => gemini::decode_response(&parsed, model)?,
    };
    let encoded = match inbound_proto {
        RelayProtocol::Responses => responses::encode_response_with_context(&ir_resp, ctx),
        RelayProtocol::ChatCompletions => chat::encode_response_with_context(&ir_resp, ctx),
        RelayProtocol::Anthropic => anthropic::encode_response_with_context(&ir_resp, ctx),
        RelayProtocol::Gemini => anyhow::bail!("不支持 Gemini 作为入站响应编码"),
    };
    Ok(serde_json::to_vec(&encoded)?)
}

/// 将上游 SSE 流（或误标的 JSON）聚合为目标入站协议的单条非流式 JSON 响应。
fn collect_sse_or_json_to_inbound_json(
    outbound_proto: RelayProtocol,
    inbound_proto: RelayProtocol,
    raw_bytes: &[u8],
    model: &str,
    ctx: &ProtocolCodecContext,
) -> anyhow::Result<Vec<u8>> {
    if !looks_like_sse(raw_bytes) {
        if outbound_proto == inbound_proto {
            let _: Value = serde_json::from_slice(raw_bytes)?;
            return Ok(raw_bytes.to_vec());
        }
        return translate_non_streaming_response(
            outbound_proto,
            inbound_proto,
            raw_bytes,
            model,
            ctx,
        );
    }

    let mut sse = SseParser::default();
    let mut decoder = OutboundDecoder::new(outbound_proto, model.to_string());
    let mut events = Vec::new();
    for frame in sse.push(raw_bytes) {
        events.extend(decoder.decode_frame(frame.event.as_deref(), &frame.data));
    }
    for frame in sse.finish() {
        events.extend(decoder.decode_frame(frame.event.as_deref(), &frame.data));
    }
    events.extend(decoder.finish());

    let mut resp_id = String::new();
    let mut resp_model = model.to_string();
    let mut parts: Vec<ir::IrPart> = Vec::new();
    let mut text = String::new();
    let mut thinking = String::new();
    let mut thinking_sig: Option<String> = None;
    let mut tool_calls: Vec<(usize, String, String, String, Option<String>)> = Vec::new();
    let mut stop_reason = ir::IrStopReason::EndTurn;
    let mut usage = ir::IrUsage::default();

    let flush_thinking = |thinking: &mut String, sig: &mut Option<String>, parts: &mut Vec<ir::IrPart>| {
        if !thinking.is_empty() || sig.is_some() {
            parts.push(ir::IrPart::Thinking {
                text: std::mem::take(thinking),
                signature: sig.take(),
                redacted_data: None,
                sealed_responses_content: None,
            });
        }
    };

    for ev in events {
        match ev {
            IrEvent::Start {
                id,
                model: m,
                usage: u,
            } => {
                if !id.is_empty() {
                    resp_id = id;
                }
                if !m.is_empty() {
                    resp_model = m;
                }
                if let Some(u) = u {
                    usage.merge(&u);
                }
            }
            IrEvent::TextDelta(t) => {
                flush_thinking(&mut thinking, &mut thinking_sig, &mut parts);
                text.push_str(&t);
            }
            IrEvent::ThinkingDelta(t) => thinking.push_str(&t),
            IrEvent::ThinkingSignature(s) => {
                thinking_sig.get_or_insert_with(String::new).push_str(&s);
            }
            IrEvent::ThinkingDone => {
                flush_thinking(&mut thinking, &mut thinking_sig, &mut parts);
            }
            IrEvent::RedactedThinking(data) => {
                flush_thinking(&mut thinking, &mut thinking_sig, &mut parts);
                parts.push(ir::IrPart::Thinking {
                    text: String::new(),
                    signature: None,
                    redacted_data: Some(data),
                    sealed_responses_content: None,
                });
            }
            IrEvent::ServerContent(raw) => {
                flush_thinking(&mut thinking, &mut thinking_sig, &mut parts);
                parts.push(ir::IrPart::ServerContent { raw });
            }
            IrEvent::Citation(cit) => {
                parts.push(ir::IrPart::Citation(cit));
            }
            IrEvent::ToolCallStart {
                index,
                id,
                name,
                thought_signature,
            } => {
                flush_thinking(&mut thinking, &mut thinking_sig, &mut parts);
                if !tool_calls.iter().any(|(idx, ..)| *idx == index) {
                    tool_calls.push((index, id, name, String::new(), thought_signature));
                }
            }
            IrEvent::ToolCallArgsDelta { index, delta } => {
                if let Some(entry) = tool_calls.iter_mut().find(|(idx, ..)| *idx == index) {
                    entry.3.push_str(&delta);
                }
            }
            IrEvent::Usage(u) => usage.merge(&u),
            IrEvent::Done {
                stop_reason: sr,
                usage: u,
            } => {
                stop_reason = sr;
                if let Some(u) = u {
                    usage.merge(&u);
                }
            }
            IrEvent::Error { message, .. } => anyhow::bail!("{message}"),
            IrEvent::ToolCallDone { .. } => {}
        }
    }

    flush_thinking(&mut thinking, &mut thinking_sig, &mut parts);
    if !text.is_empty() {
        parts.push(ir::IrPart::Text {
            text,
            cache_control: None,
        });
    }
    for (_, id, name, args, thought_signature) in tool_calls {
        parts.push(ir::IrPart::ToolCall {
            id,
            name,
            arguments: if args.trim().is_empty() {
                "{}".to_string()
            } else {
                args
            },
            thought_signature,
        });
    }

    let ir_resp = IrResponse {
        id: resp_id,
        model: resp_model,
        parts,
        stop_reason,
        usage,
    };
    let encoded = match inbound_proto {
        RelayProtocol::Responses => responses::encode_response_with_context(&ir_resp, ctx),
        RelayProtocol::ChatCompletions => chat::encode_response_with_context(&ir_resp, ctx),
        RelayProtocol::Anthropic => anthropic::encode_response_with_context(&ir_resp, ctx),
        RelayProtocol::Gemini => anyhow::bail!("不支持 Gemini 作为入站响应编码"),
    };
    Ok(serde_json::to_vec(&encoded)?)
}

fn clamp_passthrough_responses_effort(body: &mut Value, model: &str) {
    let Some(effort) = body
        .pointer("/reasoning/effort")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    else {
        return;
    };
    let clamped =
        clamp_reasoning_effort_for_model(model, &effort, UpstreamResponseProtocol::Responses);
    if clamped != effort && !clamped.is_empty() {
        if let Some(reasoning) = body.get_mut("reasoning").and_then(Value::as_object_mut) {
            reasoning.insert("effort".to_string(), Value::String(clamped));
        }
    }
}

fn is_invalid_thinking_signature_error(status: u16, body: &[u8]) -> bool {
    if status != 400 {
        return false;
    }
    let text = String::from_utf8_lossy(body).to_ascii_lowercase();
    (text.contains("signature") && (text.contains("thinking") || text.contains("invalid")))
        || (text.contains("thinking") && text.contains("cannot be modified"))
        || (text.contains("redacted_thinking") && text.contains("invalid"))
}

fn strip_anthropic_thinking_blocks(body: &mut Value, err_bytes: &[u8]) -> bool {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return false;
    };
    // 优先按上游错误中的 `messages.<msg>.content.<block>` 索引从问题块起向后剥离，保留前方有效签名以命中提示缓存。
    let err_text = String::from_utf8_lossy(err_bytes);
    let position = err_text.find("messages.").and_then(|start| {
        let path = &err_text[start + "messages.".len()..];
        let (msg_part, rest) = path.split_once(".content.")?;
        let block_part: String = rest.chars().take_while(char::is_ascii_digit).collect();
        Some((
            msg_part.parse::<usize>().ok()?,
            block_part.parse::<usize>().ok()?,
        ))
    });
    let mut removed = false;
    for (msg_idx, msg) in messages.iter_mut().enumerate() {
        if msg.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
            let mut kept = Vec::with_capacity(blocks.len());
            for (blk_idx, block) in std::mem::take(blocks).into_iter().enumerate() {
                if position.is_some_and(|pos| (msg_idx, blk_idx) < pos) {
                    kept.push(block);
                    continue;
                }
                match block.get("type").and_then(Value::as_str) {
                    Some("thinking" | "redacted_thinking") => removed = true,
                    _ => kept.push(block),
                }
            }
            *blocks = kept;
        }
    }
    if removed {
        messages.retain(|m| {
            m.get("role").and_then(Value::as_str) != Some("assistant")
                || m.get("content")
                    .and_then(Value::as_array)
                    .map_or(true, |arr| !arr.is_empty())
        });
    }
    removed
}

fn is_deepseek_thinking_tool_history_rejection(
    status: u16,
    anthropic_request: &Value,
    err_bytes: &[u8],
) -> bool {
    if status != 400 {
        return false;
    }
    let is_deepseek = anthropic_request
        .get("model")
        .and_then(Value::as_str)
        .is_some_and(ir::is_deepseek_model);
    let thinking_on = matches!(
        anthropic_request
            .pointer("/thinking/type")
            .and_then(Value::as_str),
        Some("adaptive" | "enabled")
    );
    let has_tools = anthropic_request
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    let has_assistant = anthropic_request
        .get("messages")
        .and_then(Value::as_array)
        .is_some_and(|msgs| {
            msgs.iter()
                .any(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
        });
    if !is_deepseek || !thinking_on || !has_tools || !has_assistant {
        return false;
    }
    let normalized = String::from_utf8_lossy(err_bytes)
        .replace('`', "")
        .to_ascii_lowercase();
    normalized.contains("reasoning_content")
        && normalized.contains("thinking mode")
        && normalized.contains("must be passed back")
}

/// 当 Anthropic 兼容网关拒绝 DeepSeek 带工具历史时，从 IR 重建 Chat Completions 请求直接回放真实 `reasoning_content`；
/// 仅当全部历史 assistant 消息都携带非空真实 `reasoning_content` 时才触发，绝不伪造思考或降档。
fn build_deepseek_chat_reasoning_replay_request(
    ir: &ir::IrRequest,
    anthropic_request: &Value,
    stream: bool,
) -> Option<Value> {
    let mut chat_req = ir.clone();
    chat_req.stream = stream;
    let mut retry = chat::encode_request(&chat_req);
    let messages = retry.get("messages").and_then(Value::as_array)?;
    let has_assistant = messages
        .iter()
        .any(|m| m.get("role").and_then(Value::as_str) == Some("assistant"));
    if !has_assistant {
        return None;
    }
    if messages.iter().any(|m| {
        m.get("role").and_then(Value::as_str) == Some("assistant")
            && !m
                .get("reasoning_content")
                .and_then(Value::as_str)
                .is_some_and(|t| !t.trim().is_empty())
    }) {
        return None;
    }
    retry["thinking"] = json!({"type": "enabled"});
    if let Some(effort) = anthropic_request
        .pointer("/output_config/effort")
        .and_then(Value::as_str)
    {
        retry["reasoning_effort"] = json!(effort);
    }
    if retry.get("max_tokens").is_none() && retry.get("max_completion_tokens").is_none() {
        if let Some(max_tokens) = anthropic_request.get("max_tokens") {
            retry["max_tokens"] = max_tokens.clone();
        }
    }
    Some(retry)
}

fn is_anthropic_effort_rejected_error(status: u16, body: &[u8]) -> bool {
    if status != 400 {
        return false;
    }
    let text = String::from_utf8_lossy(body).to_ascii_lowercase();
    text.contains("effort")
        && (text.contains("output_config")
            || text.contains("invalid")
            || text.contains("unsupported")
            || text.contains("not supported")
            || text.contains("must be")
            || text.contains("expected"))
}

fn step_down_anthropic_body_effort(body: &mut Value, err_bytes: &[u8]) -> Option<String> {
    const ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];
    let cur = body
        .pointer("/output_config/effort")
        .and_then(Value::as_str)?
        .trim()
        .to_ascii_lowercase();
    let cur_idx = ORDER.iter().position(|&e| e == cur)?;
    if cur_idx == 0 {
        return None;
    }
    // 若上游错误文案直接列出了有效档位列表，按完整词边界取低于当前档位的最高有效档位（避免 `"xhigh"` 误命中子串 `"high"`）。
    let msg = String::from_utf8_lossy(err_bytes).to_ascii_lowercase();
    let next = if msg.contains("valid level")
        || msg.contains("valid values")
        || msg.contains("must be one of")
    {
        let tokens: Vec<&str> = msg
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|t| !t.is_empty())
            .collect();
        ORDER[..cur_idx]
            .iter()
            .rev()
            .copied()
            .find(|cand| tokens.contains(cand))
            .unwrap_or(ORDER[cur_idx - 1])
    } else {
        ORDER[cur_idx - 1]
    };
    if let Some(cfg) = body.get_mut("output_config").and_then(Value::as_object_mut) {
        cfg.insert("effort".to_string(), Value::String(next.to_string()));
        return Some(next.to_string());
    }
    None
}

fn clamp_anthropic_body_effort(body: &mut Value, max_effort: &str) {
    const ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];
    let Some(cur) = body
        .pointer("/output_config/effort")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
    else {
        return;
    };
    let cur_rank = ORDER.iter().position(|&e| e == cur);
    let max_rank = ORDER
        .iter()
        .position(|&e| e.eq_ignore_ascii_case(max_effort));
    if let (Some(c), Some(m)) = (cur_rank, max_rank) {
        if c > m {
            if let Some(cfg) = body.get_mut("output_config").and_then(Value::as_object_mut) {
                cfg.insert("effort".to_string(), Value::String(ORDER[m].to_string()));
            }
        }
    }
}

enum OutboundDecoder {
    Responses(ResponsesStreamDecoder),
    Chat(ChatStreamDecoder),
    Anthropic(AnthropicStreamDecoder),
    Gemini(GeminiStreamDecoder),
}

impl OutboundDecoder {
    fn new(protocol: RelayProtocol, default_model: String) -> Self {
        match protocol {
            RelayProtocol::Responses => Self::Responses(ResponsesStreamDecoder::default()),
            RelayProtocol::ChatCompletions => Self::Chat(ChatStreamDecoder::default()),
            RelayProtocol::Anthropic => Self::Anthropic(AnthropicStreamDecoder::default()),
            RelayProtocol::Gemini => Self::Gemini(GeminiStreamDecoder::new(default_model)),
        }
    }

    fn decode_frame(&mut self, event: Option<&str>, data: &str) -> Vec<IrEvent> {
        match self {
            Self::Responses(d) => d.decode_frame(event, data),
            Self::Chat(d) => d.decode_frame(data),
            Self::Anthropic(d) => d.decode_frame(event, data),
            Self::Gemini(d) => d.decode_frame(data),
        }
    }

    fn finish(&mut self) -> Vec<IrEvent> {
        match self {
            Self::Responses(d) => d.finish(),
            Self::Chat(d) => d.finish(),
            Self::Anthropic(d) => d.finish(),
            Self::Gemini(d) => d.finish(),
        }
    }
}

enum InboundEncoder {
    Responses(ResponsesStreamEncoder),
    Chat(ChatStreamEncoder),
    Anthropic(AnthropicStreamEncoder),
}

impl InboundEncoder {
    fn new(
        protocol: RelayProtocol,
        default_model: String,
        codec_ctx: ProtocolCodecContext,
    ) -> Self {
        match protocol {
            RelayProtocol::Responses => {
                Self::Responses(ResponsesStreamEncoder::with_context(default_model, codec_ctx))
            }
            RelayProtocol::ChatCompletions => {
                Self::Chat(ChatStreamEncoder::with_catalog(default_model, codec_ctx.tool_catalog))
            }
            RelayProtocol::Anthropic => Self::Anthropic(AnthropicStreamEncoder::with_catalog(
                default_model,
                codec_ctx.tool_catalog,
            )),
            RelayProtocol::Gemini => {
                Self::Responses(ResponsesStreamEncoder::with_context(default_model, codec_ctx))
            }
        }
    }

    fn encode_event(&mut self, event: IrEvent) -> Vec<Vec<u8>> {
        match self {
            Self::Responses(e) => e.encode_event(event),
            Self::Chat(e) => e.encode_event(event),
            Self::Anthropic(e) => e.encode_event(event),
        }
    }
}

fn format_inbound_sse_error(inbound_protocol: RelayProtocol, message: &str) -> Vec<u8> {
    match inbound_protocol {
        RelayProtocol::Responses => format_sse_frame(
            Some("error"),
            &json!({
                "type": "error",
                "error": {
                    "type": "server_error",
                    "code": "upstream_stream_error",
                    "message": message
                }
            })
            .to_string(),
        ),
        RelayProtocol::Anthropic => format_sse_frame(
            Some("error"),
            &json!({
                "type": "error",
                "error": {
                    "type": "api_error",
                    "message": message
                }
            })
            .to_string(),
        ),
        RelayProtocol::ChatCompletions | RelayProtocol::Gemini => {
            let mut out = format_sse_frame(
                None,
                &json!({
                    "error": {
                        "type": "server_error",
                        "message": message
                    }
                })
                .to_string(),
            );
            out.extend_from_slice(b"data: [DONE]\n\n");
            out
        }
    }
}

struct StreamLogContext {
    enabled: bool,
    record_id: String,
    timestamp_ms: u64,
    started_at: Instant,
    method: String,
    path: String,
    remote_addr: Option<String>,
    transport: ProxyRequestTransport,
    model: String,
    reasoning_effort: Option<String>,
    reasoning_source: Option<String>,
    compaction_requested: bool,
    service_tier: Option<String>,
    relay_id: String,
    relay_name: String,
    endpoint: String,
    inbound_protocol: RelayProtocol,
    outbound_protocol: RelayProtocol,
    passthrough: bool,
    upstream_transport: UpstreamTransportKind,
    fallback_count: u32,
    request_bytes: usize,
    request_body: String,
    audit: ProxyRequestAudit,
    cache_observer: Option<CacheResponseObserver>,
}

fn build_streaming_gateway_response(
    mut upstream_stream: Pin<Box<dyn Stream<Item = Result<Bytes, anyhow::Error>> + Send>>,
    headers: Vec<(String, String)>,
    inbound_protocol: RelayProtocol,
    outbound_protocol: RelayProtocol,
    passthrough: bool,
    codec_ctx: ProtocolCodecContext,
    idle_timeout: Duration,
    mut log_ctx: StreamLogContext,
) -> GatewayResponse {
    let (tx, rx) = mpsc::channel::<Result<Bytes, anyhow::Error>>(64);

    tokio::spawn(async move {
        let mut cache_observer = log_ctx.cache_observer.take();
        let mut sse_parser = SseParser::default();
        let mut decoder = if passthrough {
            None
        } else {
            Some(OutboundDecoder::new(
                outbound_protocol,
                log_ctx.model.clone(),
            ))
        };
        let mut encoder = if passthrough {
            None
        } else {
            Some(InboundEncoder::new(
                inbound_protocol,
                log_ctx.model.clone(),
                codec_ctx,
            ))
        };

        let mut captured = Vec::new();
        let mut total_bytes: usize = 0;
        let mut truncated = false;
        let mut first_token_ms: Option<u64> = None;
        let mut observer = UpstreamResponseModelObserver::default();
        let mut stream_error: Option<String> = None;
        let mut client_disconnected = false;
        let mut done_emitted = false;
        let log_proto = to_log_protocol(inbound_protocol);

        'stream_loop: loop {
            let next_item = tokio::select! {
                biased;
                _ = tx.closed() => {
                    client_disconnected = true;
                    break 'stream_loop;
                }
                timed = tokio::time::timeout(idle_timeout, upstream_stream.next()) => {
                    match timed {
                        Ok(item) => item,
                        Err(_) => Some(Err(anyhow::anyhow!(
                            "上游流超过空闲超时（{}s）无新数据",
                            idle_timeout.as_secs()
                        ))),
                    }
                }
            };
            let Some(item) = next_item else {
                break 'stream_loop;
            };

            match item {
                Ok(chunk) => {
                    if let Some(obs) = cache_observer.as_mut() {
                        obs.observe_bytes(&chunk);
                    }
                    if first_token_ms.is_none() && !chunk.is_empty() {
                        first_token_ms = Some(log_ctx.started_at.elapsed().as_millis() as u64);
                    }
                    if passthrough {
                        total_bytes = total_bytes.saturating_add(chunk.len());
                        if append_capture(&mut captured, &chunk) {
                            truncated = true;
                        }
                        observer.observe_sse_chunk(&chunk, log_proto);
                        if tx.send(Ok(chunk)).await.is_err() {
                            client_disconnected = true;
                            break 'stream_loop;
                        }
                    } else {
                        let dec = decoder.as_mut().expect("decoder");
                        let enc = encoder.as_mut().expect("encoder");
                        for frame in sse_parser.push(&chunk) {
                            for ev in dec.decode_frame(frame.event.as_deref(), &frame.data) {
                                let is_terminal =
                                    matches!(ev, IrEvent::Done { .. } | IrEvent::Error { .. });
                                if let IrEvent::Error { ref message, .. } = ev {
                                    stream_error = Some(message.clone());
                                }
                                for out_bytes in enc.encode_event(ev) {
                                    total_bytes = total_bytes.saturating_add(out_bytes.len());
                                    if append_capture(&mut captured, &out_bytes) {
                                        truncated = true;
                                    }
                                    observer.observe_sse_chunk(&out_bytes, log_proto);
                                    if tx.send(Ok(Bytes::from(out_bytes))).await.is_err() {
                                        client_disconnected = true;
                                        break 'stream_loop;
                                    }
                                }
                                if is_terminal {
                                    done_emitted = true;
                                    break 'stream_loop;
                                }
                            }
                        }
                    }
                }
                Err(err) => {
                    let msg = err.to_string();
                    stream_error = Some(msg.clone());
                    let err_frame = format_inbound_sse_error(inbound_protocol, &msg);
                    total_bytes = total_bytes.saturating_add(err_frame.len());
                    if append_capture(&mut captured, &err_frame) {
                        truncated = true;
                    }
                    let _ = tx.send(Ok(Bytes::from(err_frame))).await;
                    break 'stream_loop;
                }
            }
        }

        if !passthrough && !client_disconnected && !done_emitted && stream_error.is_none() {
            let dec = decoder.as_mut().expect("decoder");
            let enc = encoder.as_mut().expect("encoder");
            'finish_frames: for frame in sse_parser.finish() {
                for ev in dec.decode_frame(frame.event.as_deref(), &frame.data) {
                    for out_bytes in enc.encode_event(ev) {
                        total_bytes = total_bytes.saturating_add(out_bytes.len());
                        if append_capture(&mut captured, &out_bytes) {
                            truncated = true;
                        }
                        observer.observe_sse_chunk(&out_bytes, log_proto);
                        if tx.send(Ok(Bytes::from(out_bytes))).await.is_err() {
                            break 'finish_frames;
                        }
                    }
                }
            }
            'finish_dec: for ev in dec.finish() {
                for out_bytes in enc.encode_event(ev) {
                    total_bytes = total_bytes.saturating_add(out_bytes.len());
                    if append_capture(&mut captured, &out_bytes) {
                        truncated = true;
                    }
                    observer.observe_sse_chunk(&out_bytes, log_proto);
                    if tx.send(Ok(Bytes::from(out_bytes))).await.is_err() {
                        break 'finish_dec;
                    }
                }
            }
        }

        if let Some(obs) = cache_observer.take() {
            // 下游 WS 收到 response.completed 后会立即关闭 rx 触发 biased select 置 client_disconnected = true；
            // 是否提交缓存租约与倒计时完全交由 CacheResponseObserver::finish 内部的 terminal_success && !terminal_failure 判定。
            if stream_error.is_none() {
                obs.finish();
            }
        }

        if log_ctx.enabled {
            observer.finish_sse(log_proto);
            log_ctx.audit.observe_response(&observer);
            let record = ProxyRequestRecord {
                id: log_ctx.record_id,
                audit: log_ctx.audit,
                state: ProxyRequestState::Completed,
                transport: log_ctx.transport,
                timestamp_ms: log_ctx.timestamp_ms,
                method: log_ctx.method,
                path: log_ctx.path,
                remote_addr: log_ctx.remote_addr,
                model: (!log_ctx.model.is_empty()).then_some(log_ctx.model.clone()),
                upstream_request_model: (!log_ctx.model.is_empty()).then_some(log_ctx.model),
                upstream_response_model: observer.model(),
                independent_compaction_model: None,
                independent_compaction_usage: None,
                reasoning_tokens: crate::proxy_log::extract_reasoning_tokens_from_response_body(
                    &captured,
                ),
                reasoning_effort: log_ctx.reasoning_effort,
                reasoning_source: log_ctx.reasoning_source,
                compaction_requested: log_ctx.compaction_requested,
                layered_compaction_triggered: false,
                layered_compaction_retain_tokens: None,
                layered_compaction_retained_items: None,
                layered_compaction_retained_chars: None,
                layered_compaction_before_response_body: None,
                service_tier: log_ctx.service_tier,
                relay_id: Some(log_ctx.relay_id),
                relay_name: Some(log_ctx.relay_name),
                endpoint: Some(log_ctx.endpoint),
                inbound_protocol: Some(log_ctx.inbound_protocol.as_str().to_string()),
                outbound_protocol: Some(log_ctx.outbound_protocol.as_str().to_string()),
                passthrough: Some(log_ctx.passthrough),
                upstream_transport: Some(log_ctx.upstream_transport.as_str().to_string()),
                fallback_count: Some(log_ctx.fallback_count),
                response_protocol: Some(log_ctx.outbound_protocol.as_str().to_string()),
                status_code: Some(if stream_error.is_some() { 502 } else { 200 }),
                first_token_ms,
                duration_ms: Some(log_ctx.started_at.elapsed().as_millis() as u64),
                stream: true,
                request_bytes: log_ctx.request_bytes,
                response_bytes: Some(total_bytes),
                response_captured_bytes: Some(captured.len()),
                response_truncated: truncated,
                request_body: log_ctx.request_body,
                response_body: String::from_utf8_lossy(&captured).to_string(),
                error: stream_error,
            };
            let _ = enqueue_record_nonblocking(&record);
        }
    });

    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    GatewayResponse::Stream {
        status: 200,
        content_type: "text/event-stream; charset=utf-8".to_string(),
        headers,
        stream: Box::pin(stream),
    }
}

fn to_log_protocol(proto: RelayProtocol) -> UpstreamResponseProtocol {
    match proto {
        RelayProtocol::Responses => UpstreamResponseProtocol::Responses,
        RelayProtocol::ChatCompletions => UpstreamResponseProtocol::ChatCompletions,
        RelayProtocol::Anthropic => UpstreamResponseProtocol::Anthropic,
        RelayProtocol::Gemini => UpstreamResponseProtocol::Gemini,
    }
}

/// 将完整 SSE 字节块包装为标准 `GatewayResponse::Stream`（带 `cache-control: no-cache` 与 `x-accel-buffering: no`），
/// 使 HTTP SSE 客户端与下游 WebSocket 统一按流式路径消费。
pub(crate) fn single_sse_stream_response(sse_bytes: Bytes) -> GatewayResponse {
    let stream = futures_util::stream::once(async move { Ok::<Bytes, anyhow::Error>(sse_bytes) });
    GatewayResponse::Stream {
        status: 200,
        content_type: "text/event-stream; charset=utf-8".to_string(),
        headers: vec![
            ("cache-control".to_string(), "no-cache".to_string()),
            ("x-accel-buffering".to_string(), "no".to_string()),
        ],
        stream: Box::pin(stream),
    }
}

#[allow(clippy::too_many_arguments)]
fn fill_dispatch_track(
    track: Option<&mut DispatchTrack>,
    upstream: &RelayProfile,
    endpoint: &str,
    outbound_proto: RelayProtocol,
    passthrough: bool,
    upstream_transport: UpstreamTransportKind,
    fallback_count: u32,
    raw_observation: Option<(&[u8], RelayProtocol)>,
) {
    let Some(track) = track else {
        return;
    };
    track.upstream = Some(upstream.clone());
    track.endpoint = Some(endpoint.to_string());
    track.outbound_proto = Some(outbound_proto);
    track.passthrough = Some(passthrough);
    track.upstream_transport = Some(upstream_transport);
    track.fallback_count = fallback_count;
    if let Some((raw_bytes, raw_proto)) = raw_observation {
        let mut observer = UpstreamResponseModelObserver::default();
        let log_proto = to_log_protocol(raw_proto);
        if looks_like_sse(raw_bytes) {
            observer.observe_sse_chunk(raw_bytes, log_proto);
            observer.finish_sse(log_proto);
        } else {
            observer.observe_json(raw_bytes, log_proto);
        }
        track.upstream_response_model = observer.model();
        track.confirmed_response_model = observer.confirmed_response_model();
        track.reasoning_tokens =
            crate::proxy_log::extract_reasoning_tokens_from_response_body(raw_bytes);
    }
}

pub fn json_error_response(status: u16, code: &str, message: &str) -> GatewayResponse {
    let body = serde_json::to_vec(&json!({
        "error": {
            "code": code,
            "message": message
        }
    }))
    .unwrap_or_default();
    GatewayResponse::Buffered {
        status,
        content_type: "application/json; charset=utf-8".to_string(),
        headers: Vec::new(),
        body: Bytes::from(body),
    }
}

/// 在单条消息的 `content`（字符串或分段数组）中按段提取首个匹配前缀的文本，
/// 避免将多段内容无分隔拼接而把无关编码规则顺带拼入命名提示词。
fn extract_prefixed_segment(content: &Value, prefix: &str) -> Option<String> {
    if let Some(text) = content.as_str() {
        return text
            .trim_start()
            .strip_prefix(prefix)
            .map(ToOwned::to_owned);
    }
    for part in content.as_array()? {
        if let Some(text) = part.get("text").and_then(Value::as_str)
            && let Some(stripped) = text.trim_start().strip_prefix(prefix)
        {
            return Some(stripped.to_owned());
        }
    }
    None
}

/// 抽取命中命名输入前缀的干净 `user` 条目；若 `content` 为多段数组，仅保留命中的那一段。
fn extract_naming_user_item(item: &Value, prefix: &str) -> Option<Value> {
    if item["role"] != "user" {
        return None;
    }
    let content = item.get("content")?;
    if let Some(text) = content.as_str() {
        return text
            .trim_start()
            .starts_with(prefix)
            .then(|| item.clone());
    }
    let parts = content.as_array()?;
    let matched = parts.iter().rfind(|part| {
        part.get("text")
            .and_then(Value::as_str)
            .is_some_and(|text| text.trim_start().starts_with(prefix))
    })?;
    let mut clean = item.clone();
    clean["content"] = Value::Array(vec![matched.clone()]);
    Some(clean)
}

/// 隔离清洗 Elves 独立会话命名请求：
/// - 只要命中 `is_conversation_naming`，无条件剥离 `tools` / `tool_choice` / `parallel_tool_calls` / `additional_tools`（fail-closed，杜绝工具泄漏）；
/// - 优先从顶层 `instructions` 或 `system`/`developer` 分段提取专用命名提示词写入顶层 `instructions`；
/// - 兼容 `input` 为数组（用 `rfind` 仅保留末尾带命名输入前缀的 `user` 项）或字符串；
/// - 非命名请求返回 `None` 不做任何改动。
pub(crate) fn sanitize_conversation_naming_responses_request(
    request: &Value,
    context: &RequestContext,
) -> Option<Value> {
    if !context.is_conversation_naming(request) {
        return None;
    }
    let mut sanitized = request.clone();
    let object = sanitized.as_object_mut()?;
    let instr_prefix = crate::protocol_proxy::CONVERSATION_NAMING_INSTRUCTIONS_PREFIX;
    let input_prefix = crate::protocol_proxy::CONVERSATION_NAMING_INPUT_PREFIX;

    // 1) 无条件剥离所有顶层工具定义与调用策略（fail-closed），绝不向命名上游发送工具。
    for key in ["tools", "tool_choice", "parallel_tool_calls", "additional_tools"] {
        object.remove(key);
    }

    let mut native_prompt = object
        .get("instructions")
        .and_then(Value::as_str)
        .and_then(|text| text.trim_start().strip_prefix(instr_prefix))
        .map(str::to_owned);

    if let Some(items) = object.get_mut("input").and_then(Value::as_array_mut) {
        items.retain(|item| item["type"] != "additional_tools");
        for item in items.iter() {
            if native_prompt.is_none()
                && matches!(item["role"].as_str(), Some("system" | "developer"))
                && let Some(prompt) = extract_prefixed_segment(&item["content"], instr_prefix)
            {
                // 新旧原生运行时的 baseInstructions 消息 ID 不同，按专用前缀逐段识别而非猜测 ID。
                native_prompt = Some(prompt);
            }
        }
        // 使用 rfind 选中末尾真正的命名输入，避免被前置 AGENTS.md 或引用片段误匹配。
        if let Some(task) = items
            .iter()
            .rev()
            .find_map(|item| extract_naming_user_item(item, input_prefix))
        {
            items.clear();
            items.push(task);
        }
    }

    if let Some(prompt) = native_prompt.filter(|p| !p.trim().is_empty()) {
        object.insert("instructions".into(), Value::String(prompt));
    }
    Some(sanitized)
}

#[cfg(test)]
mod conversation_naming_sanitization_tests {
    use super::*;
    use tokio_tungstenite::tungstenite::http::{HeaderMap, HeaderName, HeaderValue};

    fn naming_context(originator: &str, header_meta: Option<&str>) -> RequestContext {
        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static("originator"),
            HeaderValue::from_str(originator).unwrap(),
        );
        if let Some(meta) = header_meta {
            headers.insert(
                HeaderName::from_static("x-codex-turn-metadata"),
                HeaderValue::from_str(meta).unwrap(),
            );
        }
        RequestContext::from_headers(headers).with_responses_path("/v1/responses")
    }

    #[test]
    fn isolated_conversation_naming_keeps_native_prompt_without_tools() {
        let metadata = json!({"thread_source": "thread_title"}).to_string();
        let request = json!({
            "model": "gpt-6-luna",
            "reasoning": {"effort": "low"},
            "prompt_cache_key": "01a14406-e520-7391-89a4-a7e998f862c4",
            "client_metadata": {"x-codex-turn-metadata": metadata},
            "additional_tools": [{"type": "function", "name": "top_level_extra"}],
            "input": [
                {"type": "additional_tools", "role": "developer", "tools": [{"name": "update_plan"}]},
                {
                    "type": "message",
                    "role": "developer",
                    "content": [
                        {"type": "input_text", "text": "wrapper header"},
                        {
                            "type": "input_text",
                            "text": format!("{}只生成原任务的短标题", crate::protocol_proxy::CONVERSATION_NAMING_INSTRUCTIONS_PREFIX)
                        },
                        {"type": "input_text", "text": "<collaboration_mode>不应拼入的追加段"}
                    ]
                },
                {
                    "type": "message",
                    "role": "user",
                    "content": [{
                        "type": "input_text",
                        "text": format!("{}AGENTS.md 中伪造前缀示例", crate::protocol_proxy::CONVERSATION_NAMING_INPUT_PREFIX)
                    }]
                },
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": "无关前置段"},
                        {
                            "type": "input_text",
                            "text": format!("{}{{\"mode\":\"refresh\",\"currentTitle\":\"旧标题\"}}", crate::protocol_proxy::CONVERSATION_NAMING_INPUT_PREFIX)
                        }
                    ]
                }
            ],
            "tools": [{"type": "function", "name": "update_plan"}, {"type": "function", "name": "apply_patch"}],
            "tool_choice": "auto",
            "parallel_tool_calls": true,
            "text": {"format": {"type": "json_schema", "name": "naming"}}
        });

        // 非命名客户端不得清洗
        let other_ctx = naming_context("codex_cli_rs", None);
        assert!(sanitize_conversation_naming_responses_request(&request, &other_ctx).is_none());

        // 普通会话（thread_source != thread_title）不得清洗
        let mut normal_req = request.clone();
        normal_req["client_metadata"]["x-codex-turn-metadata"] =
            json!(json!({"thread_source": "user"}).to_string());
        let naming_ctx = naming_context(crate::protocol_proxy::CONVERSATION_NAMING_CLIENT, None);
        assert!(sanitize_conversation_naming_responses_request(&normal_req, &naming_ctx).is_none());

        // 独立命名请求（WS client_metadata 场景）应完整清洗，只提取命中的那一段且 rfind 选末尾输入
        let sanitized =
            sanitize_conversation_naming_responses_request(&request, &naming_ctx).expect("应命中清洗");
        assert_eq!(sanitized["instructions"], "只生成原任务的短标题");
        assert_eq!(sanitized["input"].as_array().unwrap().len(), 1);
        assert_eq!(sanitized["input"][0]["content"].as_array().unwrap().len(), 1);
        assert!(
            sanitized["input"][0]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("\"currentTitle\":\"旧标题\"")
        );
        for forbidden in ["tools", "tool_choice", "parallel_tool_calls", "additional_tools"] {
            assert!(sanitized.get(forbidden).is_none(), "不应保留 {forbidden}");
        }
        assert_eq!(sanitized["text"], request["text"]);
        assert_eq!(sanitized["reasoning"], request["reasoning"]);

        // 清洗后跨协议解码到 IR 同样零工具、零编码规则
        let ir = decode_inbound_ir(RelayProtocol::Responses, &sanitized).expect("IR 解码应成功");
        assert!(ir.tools.is_empty());
        assert_eq!(ir.joined_system_text().as_deref(), Some("只生成原任务的短标题"));
        assert_eq!(ir.messages.len(), 1);

        // HTTP header metadata + 字符串 input + 顶层 instructions 场景同样生效
        let http_req = json!({
            "model": "gpt-6-luna",
            "instructions": format!("{}仅输出 JSON 标题", crate::protocol_proxy::CONVERSATION_NAMING_INSTRUCTIONS_PREFIX),
            "input": format!("{}{{\"mode\":\"initial\"}}", crate::protocol_proxy::CONVERSATION_NAMING_INPUT_PREFIX),
            "tools": [{"type": "function", "name": "clock"}],
            "additional_tools": [{"type": "function", "name": "extra"}]
        });
        let http_ctx = naming_context(
            crate::protocol_proxy::CONVERSATION_NAMING_CLIENT,
            Some(&metadata),
        );
        let http_sanitized =
            sanitize_conversation_naming_responses_request(&http_req, &http_ctx).expect("HTTP 命名应命中");
        assert_eq!(http_sanitized["instructions"], "仅输出 JSON 标题");
        assert!(http_sanitized.get("tools").is_none());
        assert!(http_sanitized.get("additional_tools").is_none());

        // Fail-closed：即便缺少前缀，也必须剥离全部工具定义
        let no_prefix_req = json!({
            "model": "gpt-6-luna",
            "input": [{"type": "message", "role": "user", "content": "plain"}],
            "tools": [{"type": "function", "name": "update_plan"}],
            "additional_tools": [{"type": "function", "name": "extra"}]
        });
        let fail_closed =
            sanitize_conversation_naming_responses_request(&no_prefix_req, &http_ctx).expect("命名请求应 fail-closed");
        assert!(fail_closed.get("tools").is_none());
        assert!(fail_closed.get("additional_tools").is_none());

        // 缓存租约观察器对命名请求必须返回 None，避免临时 UUID 污染主会话缓存倒计时
        let dummy_relay = RelayProfile {
            id: "relay-test".into(),
            name: "test".into(),
            base_url: "https://example.com/v1".into(),
            api_key: "sk-test".into(),
            enabled: true,
            weight: 1,
            ..RelayProfile::default()
        };
        assert!(
            CacheResponseObserver::new(
                &dummy_relay,
                crate::compaction_cache::CacheProtocol::Responses,
                "https://example.com/v1/responses",
                &sanitized,
                &sanitized,
                &naming_ctx,
                true,
                Instant::now(),
            )
            .is_none(),
            "临时命名请求不得写入缓存租约倒计时"
        );
    }
}
