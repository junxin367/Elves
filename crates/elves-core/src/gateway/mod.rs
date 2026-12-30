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
mod dispatch;
pub mod downstream_ws;
pub mod gemini;
pub mod ir;
pub mod responses;
mod stream_guard;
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
use crate::gateway::compaction::CompactionLogMeta;
use crate::gateway::detect::{
    AnthropicAuthStyle, ChatTokenFieldSwap, ModelsCache, UpstreamErrorClass,
    anthropic_count_tokens_endpoint_url, anthropic_messages_endpoint_url,
    chat_completions_endpoint_url, default_anthropic_auth_style, gemini_generate_endpoint_url,
    is_official_gemini_host, is_official_openai_host, looks_like_html, looks_like_sse,
    responses_endpoint_url,
};
use crate::gateway::gemini::GeminiStreamDecoder;
use crate::gateway::ir::{
    IrEvent, IrRequest, IrResponse, ProtocolCodecContext, SseParser,
    clamp_reasoning_effort_for_model, format_sse_frame, is_anthropic_preferred_on_responses_model,
    is_chat_preferred_on_responses_model, is_claude_model, is_gemini_model,
    is_openai_responses_family, normalized_model_slug,
};
use crate::gateway::responses::{ResponsesStreamDecoder, ResponsesStreamEncoder};
use crate::gateway::upstream_ws::{UpstreamTransportKind, UpstreamWsConfig, UpstreamWsPool};
use crate::proxy_log::{
    ProxyRequestAudit, ProxyRequestOutcome, ProxyRequestRecord, ProxyRequestState,
    ProxyRequestTransport, UpstreamResponseModelObserver, append_capture,
    enqueue_record_nonblocking,
};
use crate::relay_rotation::{
    RotationContext, RotationEvent, fallback_relays_after,
    record_relay_request_event_by_aggregate_id, record_relay_request_event_for,
    select_relay_for_request,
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
        let guard = self
            .anthropic_auth
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(style) = guard.get(relay_id).copied() {
            return style;
        }
        default_anthropic_auth_style(endpoint_url)
    }

    fn remember_anthropic_auth(&self, relay_id: &str, style: AnthropicAuthStyle) {
        let mut guard = self
            .anthropic_auth
            .lock()
            .unwrap_or_else(|e| e.into_inner());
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
        self.handle_model_request_with_settings(&settings, req)
            .await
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
            .dispatch_model_request(settings, req, Some(&mut track), RequestDispatchMode::Normal)
            .await;
        if let Some(slot) = used_protocol {
            *slot = track.outbound_proto;
        }
        resp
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
        let has_beta_query = path_has_beta_query(&req.path);

        for upstream in anthropic_candidates {
            let mut url = anthropic_count_tokens_endpoint_url(upstream);
            if has_beta_query {
                url.push_str("?beta=true");
            }
            let ua = effective_user_agent(upstream, request_context.user_agent());
            let Ok(client) = crate::http_client::proxied_client_for_url_with_timeout(
                &url,
                &ua,
                Duration::from_secs(30),
            ) else {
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
            let Ok(client) = crate::http_client::proxied_client_for_url_with_timeout(
                &url,
                &ua,
                Duration::from_secs(60),
            ) else {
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
    fn finish_buffered_success(
        &self,
        settings: &BackendSettings,
        is_aggregate: bool,
        should_log: bool,
        req_id: &str,
        timestamp_ms: u64,
        started_at: Instant,
        req: &InboundGatewayRequest,
        metadata: &crate::proxy_log::RequestMetadata,
        model: &str,
        upstream: &RelayProfile,
        endpoint: &str,
        outbound_proto: RelayProtocol,
        is_passthrough: bool,
        fallback_count: u32,
        status: u16,
        resp_headers: Vec<(String, String)>,
        final_bytes: Vec<u8>,
        track_raw_bytes: &[u8],
        mut audit: ProxyRequestAudit,
        request_body_text: String,
        mut dispatch_track: Option<&mut DispatchTrack>,
    ) -> GatewayResponse {
        if is_aggregate {
            record_relay_request_event_for(settings, Some(&upstream.id), RotationEvent::Success);
        }
        audit.record_attempt(model, Some(status), None);
        if should_log {
            self.log_buffered_outcome(
                req_id,
                timestamp_ms,
                started_at,
                req,
                metadata,
                upstream,
                endpoint,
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
            endpoint,
            outbound_proto,
            is_passthrough,
            UpstreamTransportKind::Http,
            fallback_count,
            Some((track_raw_bytes, outbound_proto)),
        );
        GatewayResponse::Buffered {
            status,
            content_type: "application/json; charset=utf-8".to_string(),
            headers: resp_headers,
            body: Bytes::from(final_bytes),
        }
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
                if was_stream || looks_like_sse(response_bytes) {
                    observer.observe_sse_chunk(response_bytes, req.inbound_protocol);
                    observer.finish_sse(req.inbound_protocol);
                } else {
                    observer.observe_json(response_bytes, req.inbound_protocol);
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
            compaction_requested: Some(metadata.compaction_requested),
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
                obj.entry("max_completion_tokens".to_string())
                    .or_insert(val);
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
                                && !betas
                                    .iter()
                                    .any(|existing: &String| existing.eq_ignore_ascii_case(token))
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
            builder = apply_anthropic_auth_headers(builder, key, anthropic_auth);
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

    let flush_thinking =
        |thinking: &mut String, sig: &mut Option<String>, parts: &mut Vec<ir::IrPart>| {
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
    let clamped = clamp_reasoning_effort_for_model(model, &effort, RelayProtocol::Responses);
    if clamped != effort && !clamped.is_empty() {
        if let Some(reasoning) = body.get_mut("reasoning").and_then(Value::as_object_mut) {
            reasoning.insert("effort".to_string(), Value::String(clamped));
        }
    }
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
    let has_assistant = messages.iter().any(is_assistant_role_message);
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

    fn protocol(&self) -> RelayProtocol {
        match self {
            Self::Responses(_) => RelayProtocol::Responses,
            Self::Chat(_) => RelayProtocol::ChatCompletions,
            Self::Anthropic(_) => RelayProtocol::Anthropic,
            Self::Gemini(_) => RelayProtocol::Gemini,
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
            RelayProtocol::Responses => Self::Responses(ResponsesStreamEncoder::with_context(
                default_model,
                codec_ctx,
            )),
            RelayProtocol::ChatCompletions => Self::Chat(ChatStreamEncoder::with_catalog(
                default_model,
                codec_ctx.tool_catalog,
            )),
            RelayProtocol::Anthropic => Self::Anthropic(AnthropicStreamEncoder::with_catalog(
                default_model,
                codec_ctx.tool_catalog,
            )),
            RelayProtocol::Gemini => Self::Responses(ResponsesStreamEncoder::with_context(
                default_model,
                codec_ctx,
            )),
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
                // 用户要求断流后 Codex 必须结束等待；原生 WS 客户端需要顶层非 2xx 状态码，
                // 只有 error.code 会被忽略。这里仅补本地传输错误，不改写上游 429 或 Retry-After。
                "status": 502,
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

pub(super) struct StreamRotationContext {
    pub(super) aggregate_id: String,
    pub(super) relay_id: String,
    pub(super) allow_failover_advance: bool,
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
    rotation: Option<StreamRotationContext>,
}

impl StreamLogContext {
    #[allow(clippy::too_many_arguments)]
    fn from_dispatch(
        enabled: bool,
        record_id: String,
        timestamp_ms: u64,
        started_at: Instant,
        req: &InboundGatewayRequest,
        metadata: crate::proxy_log::RequestMetadata,
        model: String,
        upstream: &RelayProfile,
        endpoint: &str,
        outbound_protocol: RelayProtocol,
        passthrough: bool,
        upstream_transport: UpstreamTransportKind,
        fallback_count: u32,
        request_bytes: usize,
        request_body: String,
        audit: ProxyRequestAudit,
        cache_observer: Option<CacheResponseObserver>,
        rotation: Option<StreamRotationContext>,
    ) -> Self {
        Self {
            enabled,
            record_id,
            timestamp_ms,
            started_at,
            method: req.method.clone(),
            path: req.path.clone(),
            remote_addr: req.remote_addr.clone(),
            transport: req.transport,
            model,
            reasoning_effort: metadata.reasoning_effort,
            reasoning_source: metadata.reasoning_source,
            compaction_requested: metadata.compaction_requested,
            service_tier: metadata.service_tier,
            relay_id: upstream.id.clone(),
            relay_name: upstream.name.clone(),
            endpoint: endpoint.to_owned(),
            inbound_protocol: req.inbound_protocol,
            outbound_protocol,
            passthrough,
            upstream_transport,
            fallback_count,
            request_bytes,
            request_body,
            audit,
            cache_observer,
            rotation,
        }
    }
}

struct SseRelayState {
    captured: Vec<u8>,
    total_bytes: usize,
    truncated: bool,
    observer: UpstreamResponseModelObserver,
    log_proto: RelayProtocol,
    tail_newline: stream_guard::TailNewlineTracker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IrForwardStatus {
    Continue,
    Terminal,
    ClientDisconnected,
}

fn apply_ir_forward_status(
    status: IrForwardStatus,
    done_emitted: &mut bool,
    client_disconnected: &mut bool,
) -> bool {
    match status {
        IrForwardStatus::Continue => false,
        IrForwardStatus::Terminal => {
            *done_emitted = true;
            true
        }
        IrForwardStatus::ClientDisconnected => {
            *client_disconnected = true;
            true
        }
    }
}

async fn emit_sse_relay_chunk(
    tx: &mpsc::Sender<Result<Bytes, anyhow::Error>>,
    state: &mut SseRelayState,
    chunk: Bytes,
) -> bool {
    state.total_bytes = state.total_bytes.saturating_add(chunk.len());
    if append_capture(&mut state.captured, &chunk) {
        state.truncated = true;
    }
    state.observer.observe_sse_chunk(&chunk, state.log_proto);
    state.tail_newline.observe(&chunk);
    tx.send(Ok(chunk)).await.is_ok()
}

async fn emit_synthetic_sse_error_frame(
    tx: &mpsc::Sender<Result<Bytes, anyhow::Error>>,
    state: &mut SseRelayState,
    inbound_protocol: RelayProtocol,
    message: &str,
) {
    let prefix = state.tail_newline.separator_before_error_frame();
    let err_frame = format_inbound_sse_error(inbound_protocol, message);
    let payload = if prefix.is_empty() {
        err_frame
    } else {
        let mut combined = Vec::with_capacity(prefix.len() + err_frame.len());
        combined.extend_from_slice(prefix);
        combined.extend_from_slice(&err_frame);
        combined
    };
    let chunk = Bytes::from(payload);
    // 本地合成错误帧不喂给 UpstreamResponseModelObserver，避免合成字段覆盖真实 error_code（如 upstream_timeout）。
    state.total_bytes = state.total_bytes.saturating_add(chunk.len());
    if append_capture(&mut state.captured, &chunk) {
        state.truncated = true;
    }
    state.tail_newline.observe(&chunk);
    let _ = tx.send(Ok(chunk)).await;
}

fn finalize_stream_rotation(
    rotation: Option<StreamRotationContext>,
    stream_error: Option<&stream_guard::ObservedStreamError>,
    saw_success_terminal: bool,
) {
    let Some(rotation) = rotation else {
        return;
    };
    if let Some(err) = stream_error {
        if err.count_as_upstream_failure && rotation.allow_failover_advance {
            record_relay_request_event_by_aggregate_id(
                &rotation.aggregate_id,
                &rotation.relay_id,
                RotationEvent::Failure,
            );
        }
    } else if saw_success_terminal && rotation.allow_failover_advance {
        record_relay_request_event_by_aggregate_id(
            &rotation.aggregate_id,
            &rotation.relay_id,
            RotationEvent::Success,
        );
    }
}

fn finalize_stream_log_record(
    mut log_ctx: StreamLogContext,
    mut relay: SseRelayState,
    first_token_ms: Option<u64>,
    stream_error: Option<stream_guard::ObservedStreamError>,
    stream_timed_out: bool,
) {
    if !log_ctx.enabled {
        return;
    }
    relay.observer.finish_sse(relay.log_proto);
    log_ctx.audit.observe_response(&relay.observer);
    let status_code = if let Some(err) = stream_error.as_ref() {
        log_ctx.audit.outcome = Some(ProxyRequestOutcome::Failed);
        log_ctx.audit.confirmed_response_model = None;
        if stream_timed_out {
            log_ctx.audit.error_code = Some("upstream_timeout".to_string());
        } else if log_ctx.audit.error_code.is_none() {
            log_ctx.audit.error_code = err
                .error_code
                .clone()
                .or_else(|| Some("upstream_stream_error".to_string()));
        }
        if let Some(attempt) = log_ctx.audit.upstream_attempts.last_mut() {
            attempt.outcome = Some(ProxyRequestOutcome::Failed);
            if stream_timed_out || attempt.error_code.is_none() {
                attempt.error_code = log_ctx.audit.error_code.clone();
            }
            if attempt.error.is_none() {
                attempt.error = Some(err.message.clone());
            }
        }
        if stream_timed_out {
            504
        } else {
            err.status_code
        }
    } else {
        200
    };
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
        upstream_response_model: relay.observer.model(),
        independent_compaction_model: None,
        independent_compaction_usage: None,
        reasoning_tokens: crate::proxy_log::extract_reasoning_tokens_from_response_body(
            &relay.captured,
        ),
        reasoning_effort: log_ctx.reasoning_effort,
        reasoning_source: log_ctx.reasoning_source,
        compaction_requested: Some(log_ctx.compaction_requested),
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
        status_code: Some(status_code),
        first_token_ms,
        duration_ms: Some(log_ctx.started_at.elapsed().as_millis() as u64),
        stream: true,
        request_bytes: log_ctx.request_bytes,
        response_bytes: Some(relay.total_bytes),
        response_captured_bytes: Some(relay.captured.len()),
        response_truncated: relay.truncated,
        request_body: log_ctx.request_body,
        response_body: String::from_utf8_lossy(&relay.captured).to_string(),
        error: stream_error.map(|err| err.message),
    };
    let _ = enqueue_record_nonblocking(&record);
}

async fn forward_decoded_ir_events(
    events: impl IntoIterator<Item = IrEvent>,
    encoder: &mut InboundEncoder,
    tx: &mpsc::Sender<Result<Bytes, anyhow::Error>>,
    state: &mut SseRelayState,
    stream_error: Option<&mut Option<stream_guard::ObservedStreamError>>,
) -> IrForwardStatus {
    forward_decoded_ir_events_with_raw_hint(events, encoder, tx, state, stream_error, None).await
}

async fn decode_and_forward_sse_frame(
    frame: &ir::SseFrame,
    dec: &mut OutboundDecoder,
    enc: &mut InboundEncoder,
    tx: &mpsc::Sender<Result<Bytes, anyhow::Error>>,
    relay: &mut SseRelayState,
    stream_error: &mut Option<stream_guard::ObservedStreamError>,
) -> IrForwardStatus {
    let outbound_protocol = dec.protocol();
    let events = dec.decode_frame(frame.event.as_deref(), &frame.data);
    let raw_hint = events
        .iter()
        .any(|ev| matches!(ev, IrEvent::Error { .. }))
        .then(|| {
            stream_guard::classify_raw_frame_stream_error(
                outbound_protocol,
                frame.event.as_deref(),
                &frame.data,
            )
        })
        .flatten();
    forward_decoded_ir_events_with_raw_hint(events, enc, tx, relay, Some(stream_error), raw_hint)
        .await
}

async fn forward_decoded_ir_events_with_raw_hint(
    events: impl IntoIterator<Item = IrEvent>,
    encoder: &mut InboundEncoder,
    tx: &mpsc::Sender<Result<Bytes, anyhow::Error>>,
    state: &mut SseRelayState,
    mut stream_error: Option<&mut Option<stream_guard::ObservedStreamError>>,
    raw_frame_error: Option<stream_guard::ObservedStreamError>,
) -> IrForwardStatus {
    let mut raw_hint = raw_frame_error;
    for ev in events {
        let is_terminal = if let Some(err_slot) = stream_error.as_deref_mut() {
            if let IrEvent::Error {
                ref code,
                ref message,
            } = ev
            {
                *err_slot = Some(raw_hint.take().unwrap_or_else(|| {
                    stream_guard::classify_ir_stream_error(code.as_deref(), message)
                }));
            }
            matches!(ev, IrEvent::Done { .. } | IrEvent::Error { .. })
        } else {
            false
        };
        for out_bytes in encoder.encode_event(ev) {
            if !emit_sse_relay_chunk(tx, state, Bytes::from(out_bytes)).await {
                return IrForwardStatus::ClientDisconnected;
            }
        }
        if is_terminal {
            return IrForwardStatus::Terminal;
        }
    }
    IrForwardStatus::Continue
}

fn observe_passthrough_frames(
    guard: &mut stream_guard::PassthroughSseGuard,
    inbound_protocol: RelayProtocol,
    frames: Vec<ir::SseFrame>,
    stream_error: &mut Option<stream_guard::ObservedStreamError>,
) {
    for frame in frames {
        if let Some(err_info) = guard.observe_frame(inbound_protocol, &frame)
            && stream_error.is_none()
        {
            *stream_error = Some(err_info);
        }
    }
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
        let rotation = log_ctx.rotation.take();
        let mut sse_parser = SseParser::default();
        let mut passthrough_guard = stream_guard::PassthroughSseGuard::default();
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

        let mut relay = SseRelayState {
            captured: Vec::new(),
            total_bytes: 0,
            truncated: false,
            observer: UpstreamResponseModelObserver::default(),
            log_proto: inbound_protocol,
            tail_newline: stream_guard::TailNewlineTracker::default(),
        };
        let mut first_token_ms: Option<u64> = None;
        let mut stream_error: Option<stream_guard::ObservedStreamError> = None;
        let mut stream_timed_out = false;
        let mut client_disconnected = false;
        let mut done_emitted = false;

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
                        Err(_) => {
                            stream_timed_out = true;
                            Some(Err(anyhow::anyhow!(
                                "上游流超过空闲超时（{}s）无新数据",
                                idle_timeout.as_secs()
                            )))
                        }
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
                        // 在向 tx 转发前单遍观测直通 SSE 终态与流内错误帧，确保错误发生早于下游断链时
                        // 仍能准确触发聚合降权，且正常终态后下游 WS 立即关闭 rx 时仍能记为成功。
                        observe_passthrough_frames(
                            &mut passthrough_guard,
                            inbound_protocol,
                            sse_parser.push(&chunk),
                            &mut stream_error,
                        );
                        if !emit_sse_relay_chunk(&tx, &mut relay, chunk).await {
                            client_disconnected = true;
                            break 'stream_loop;
                        }
                        if let Some(err_info) = stream_error.as_ref() {
                            if !err_info.already_protocol_compliant {
                                emit_synthetic_sse_error_frame(
                                    &tx,
                                    &mut relay,
                                    inbound_protocol,
                                    &err_info.message,
                                )
                                .await;
                            }
                            break 'stream_loop;
                        }
                    } else {
                        let dec = decoder.as_mut().expect("decoder");
                        let enc = encoder.as_mut().expect("encoder");
                        for frame in sse_parser.push(&chunk) {
                            let status = decode_and_forward_sse_frame(
                                &frame,
                                dec,
                                enc,
                                &tx,
                                &mut relay,
                                &mut stream_error,
                            )
                            .await;
                            if apply_ir_forward_status(
                                status,
                                &mut done_emitted,
                                &mut client_disconnected,
                            ) {
                                break 'stream_loop;
                            }
                        }
                    }
                }
                Err(err) => {
                    let msg = err.to_string();
                    stream_error = Some(stream_guard::ObservedStreamError {
                        message: msg.clone(),
                        status_code: if stream_timed_out { 504 } else { 502 },
                        error_code: Some(if stream_timed_out {
                            "upstream_timeout".to_string()
                        } else {
                            "upstream_stream_error".to_string()
                        }),
                        count_as_upstream_failure: true,
                        already_protocol_compliant: true,
                    });
                    emit_synthetic_sse_error_frame(&tx, &mut relay, inbound_protocol, &msg).await;
                    break 'stream_loop;
                }
            }
        }

        if passthrough && !client_disconnected && stream_error.is_none() {
            observe_passthrough_frames(
                &mut passthrough_guard,
                inbound_protocol,
                sse_parser.finish(),
                &mut stream_error,
            );
            if stream_error.is_none() {
                stream_error = passthrough_guard.take_error();
            }
            if let Some(err_info) = stream_error.as_ref() {
                if !err_info.already_protocol_compliant {
                    emit_synthetic_sse_error_frame(
                        &tx,
                        &mut relay,
                        inbound_protocol,
                        &err_info.message,
                    )
                    .await;
                }
            } else if !passthrough_guard.saw_terminal {
                let msg = "上游直通流在收到终态事件前意外中断".to_string();
                stream_error = Some(stream_guard::ObservedStreamError {
                    message: msg.clone(),
                    status_code: 502,
                    error_code: Some("incomplete_upstream_stream".to_string()),
                    count_as_upstream_failure: true,
                    already_protocol_compliant: true,
                });
                emit_synthetic_sse_error_frame(&tx, &mut relay, inbound_protocol, &msg).await;
            }
        } else if !passthrough && !client_disconnected && !done_emitted && stream_error.is_none() {
            let dec = decoder.as_mut().expect("decoder");
            let enc = encoder.as_mut().expect("encoder");
            for frame in sse_parser.finish() {
                let status = decode_and_forward_sse_frame(
                    &frame,
                    dec,
                    enc,
                    &tx,
                    &mut relay,
                    &mut stream_error,
                )
                .await;
                if apply_ir_forward_status(status, &mut done_emitted, &mut client_disconnected) {
                    break;
                }
            }
            if !client_disconnected && !done_emitted && stream_error.is_none() {
                let status = forward_decoded_ir_events(
                    dec.finish(),
                    enc,
                    &tx,
                    &mut relay,
                    Some(&mut stream_error),
                )
                .await;
                if status == IrForwardStatus::Terminal {
                    done_emitted = true;
                }
            }
        }

        let saw_success_terminal = if passthrough {
            passthrough_guard.saw_terminal
        } else {
            done_emitted
        } && stream_error.is_none();
        finalize_stream_rotation(rotation, stream_error.as_ref(), saw_success_terminal);

        if let Some(obs) = cache_observer.take() {
            // 下游 WS 收到 response.completed 后会立即关闭 rx 触发 biased select 置 client_disconnected = true；
            // 是否提交缓存租约与倒计时完全交由 CacheResponseObserver::finish 内部的 terminal_success && !terminal_failure 判定。
            if stream_error.is_none() {
                obs.finish();
            }
        }

        finalize_stream_log_record(
            log_ctx,
            relay,
            first_token_ms,
            stream_error,
            stream_timed_out,
        );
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
        if looks_like_sse(raw_bytes) {
            observer.observe_sse_chunk(raw_bytes, raw_proto);
            observer.finish_sse(raw_proto);
        } else {
            observer.observe_json(raw_bytes, raw_proto);
        }
        track.upstream_response_model = observer.model();
        track.confirmed_response_model = observer.confirmed_response_model();
        track.reasoning_tokens =
            crate::proxy_log::extract_reasoning_tokens_from_response_body(raw_bytes);
    }
}

pub(super) fn apply_anthropic_auth_headers(
    builder: reqwest::RequestBuilder,
    key: &str,
    anthropic_auth: AnthropicAuthStyle,
) -> reqwest::RequestBuilder {
    if key.is_empty() {
        return builder;
    }
    match anthropic_auth {
        AnthropicAuthStyle::Dual => builder
            .header("x-api-key", key)
            .header("authorization", format!("Bearer {key}")),
        AnthropicAuthStyle::ApiKeyOnly => builder.header("x-api-key", key),
        AnthropicAuthStyle::BearerOnly => builder.header("authorization", format!("Bearer {key}")),
    }
}

pub(super) fn path_has_beta_query(path: &str) -> bool {
    path.split_once('?').is_some_and(|(_, q)| {
        q.split('&')
            .any(|pair| pair.eq_ignore_ascii_case("beta=true"))
    })
}

pub(super) fn is_assistant_role_message(message: &Value) -> bool {
    message.get("role").and_then(Value::as_str) == Some("assistant")
}

pub(crate) fn choices_has_finish_reason(payload: &Value) -> bool {
    payload
        .get("choices")
        .and_then(Value::as_array)
        .is_some_and(|choices| {
            choices.iter().any(|choice| {
                choice
                    .get("finish_reason")
                    .and_then(Value::as_str)
                    .is_some_and(|reason| !reason.trim().is_empty())
            })
        })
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

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::proxy_log::find_record;
    use crate::relay_rotation::{
        RotationContext, select_relay_for_probe, select_relay_for_request,
    };
    use crate::settings::{AggregateRelayMember, AggregateRelayProfile, AggregateRelayStrategy};

    pub(super) async fn lock_gateway_global_test_state() -> tokio::sync::MutexGuard<'static, ()> {
        static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await
    }

    struct ScopedTestProxyLogPath {
        prev: Option<std::path::PathBuf>,
    }

    impl ScopedTestProxyLogPath {
        fn new(path: std::path::PathBuf) -> Self {
            let prev = crate::paths::set_proxy_log_path_for_tests(Some(path));
            Self { prev }
        }
    }

    impl Drop for ScopedTestProxyLogPath {
        fn drop(&mut self) {
            let _ = crate::paths::set_proxy_log_path_for_tests(self.prev.take());
        }
    }

    pub(super) fn test_failover_settings_with_origins(
        agg_id: &str,
        primary_origin: &str,
        backup_origin: &str,
        detected_proto: Option<RelayProtocol>,
    ) -> BackendSettings {
        use crate::settings::DetectedProtocolEndpoint;
        let make_relay = |id: &str, origin: &str| {
            let detected_protocols = detected_proto
                .map(|proto| {
                    let base = match proto {
                        RelayProtocol::Anthropic => origin.to_string(),
                        RelayProtocol::Gemini => format!("{origin}/v1beta"),
                        RelayProtocol::Responses | RelayProtocol::ChatCompletions => {
                            format!("{origin}/v1")
                        }
                    };
                    vec![DetectedProtocolEndpoint {
                        protocol: proto,
                        supported: true,
                        base_url: base,
                        status_code: Some(200),
                        latency_ms: Some(5),
                        message: String::new(),
                    }]
                })
                .unwrap_or_default();
            RelayProfile {
                id: id.to_string(),
                name: id.to_string(),
                base_url: origin.to_string(),
                api_key: format!("sk-{id}"),
                enabled: true,
                weight: 1,
                detected_protocols,
                ..RelayProfile::default()
            }
        };
        BackendSettings {
            relay_profiles_enabled: true,
            relay_profiles: vec![
                make_relay("relay-a", primary_origin),
                make_relay("relay-b", backup_origin),
            ],
            aggregate_relay_profiles: vec![AggregateRelayProfile {
                id: agg_id.to_string(),
                name: "test-agg".to_string(),
                strategy: AggregateRelayStrategy::Failover,
                members: vec![
                    AggregateRelayMember {
                        relay_id: "relay-a".to_string(),
                        weight: 1,
                    },
                    AggregateRelayMember {
                        relay_id: "relay-b".to_string(),
                        weight: 1,
                    },
                ],
            }],
            active_relay_id: String::new(),
            active_aggregate_relay_id: agg_id.to_string(),
            ..BackendSettings::default()
        }
    }

    fn test_failover_settings(agg_id: &str) -> BackendSettings {
        test_failover_settings_with_origins(
            agg_id,
            "http://127.0.0.1:9/relay-a",
            "http://127.0.0.1:9/relay-b",
            None,
        )
    }

    fn test_stream_log_ctx_with_rotation(
        record_id: &str,
        inbound: RelayProtocol,
        outbound: RelayProtocol,
        passthrough: bool,
        rotation: Option<StreamRotationContext>,
    ) -> StreamLogContext {
        let req = InboundGatewayRequest {
            inbound_protocol: inbound,
            responses_operation: ResponsesRequestOperation::Create,
            is_count_tokens: false,
            method: "POST".into(),
            path: "/v1/messages".into(),
            headers: HeaderMap::new(),
            body: Bytes::from_static(b"{}"),
            remote_addr: None,
            transport: ProxyRequestTransport::Http,
        };
        let upstream = RelayProfile {
            id: "relay-a".into(),
            name: "relay-a".into(),
            base_url: "http://127.0.0.1:9".into(),
            api_key: "sk-a".into(),
            enabled: true,
            ..RelayProfile::default()
        };
        let mut audit = ProxyRequestAudit::default();
        audit.record_attempt("claude-sonnet-4-6", Some(200), None);
        StreamLogContext::from_dispatch(
            true,
            record_id.to_string(),
            crate::now_ms(),
            Instant::now(),
            &req,
            crate::proxy_log::extract_request_metadata_with_context(
                None,
                &RequestContext::from_headers(HeaderMap::new()),
            ),
            "claude-sonnet-4-6".into(),
            &upstream,
            "http://127.0.0.1:9/v1/messages",
            outbound,
            passthrough,
            UpstreamTransportKind::Http,
            0,
            2,
            "{}".into(),
            audit,
            None,
            rotation,
        )
    }

    async fn drain_stream_response(resp: GatewayResponse) -> String {
        let GatewayResponse::Stream { mut stream, .. } = resp else {
            panic!("expected GatewayResponse::Stream");
        };
        let mut out = Vec::new();
        while let Some(item) = stream.next().await {
            out.extend_from_slice(&item.unwrap());
        }
        String::from_utf8_lossy(&out).to_string()
    }

    async fn wait_for_logged_record(record_id: &str) -> ProxyRequestRecord {
        for _ in 0..100 {
            if let Ok(Some(rec)) = find_record(record_id) {
                return rec;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for logged record {record_id}");
    }

    #[tokio::test]
    async fn passthrough_premature_eof_emits_sse_error_and_logs_502_failed() {
        let _guard = lock_gateway_global_test_state().await;
        let dir = tempfile::tempdir().unwrap();
        let _log_guard = ScopedTestProxyLogPath::new(dir.path().join("proxy-requests.jsonl"));

        let cases = [
            (
                "anthropic",
                RelayProtocol::Anthropic,
                concat!(
                    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m1\",\"model\":\"claude-sonnet-4-6\",\"content\":[]}}\n\n",
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"halfway\"}}"
                ),
                "event: error",
                "message_stop",
            ),
            (
                "responses",
                RelayProtocol::Responses,
                concat!(
                    "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
                    "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"halfway\"}\n\n"
                ),
                "event: error",
                "response.completed",
            ),
            (
                "chat",
                RelayProtocol::ChatCompletions,
                "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"halfway\"},\"finish_reason\":\"\"}]}\n\n",
                "\"error\"",
                "\"finish_reason\":\"stop\"",
            ),
            (
                "gemini",
                RelayProtocol::Gemini,
                "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"halfway\"}]}}]}\n\n",
                "\"error\"",
                "finishReason",
            ),
        ];

        for (label, proto, partial, expected_err_marker, forbidden_terminal) in cases {
            let agg_id = format!("agg-pass-eof-{label}");
            let record_id = format!("rec-pass-eof-{label}");
            let settings = test_failover_settings(&agg_id);
            assert_eq!(
                select_relay_for_request(&settings, RotationContext::default())
                    .unwrap()
                    .id,
                "relay-a"
            );

            let upstream = futures_util::stream::iter(vec![Ok::<Bytes, anyhow::Error>(
                Bytes::from_static(partial.as_bytes()),
            )]);
            let rotation = Some(StreamRotationContext {
                aggregate_id: agg_id.clone(),
                relay_id: "relay-a".to_string(),
                allow_failover_advance: true,
            });
            let resp = build_streaming_gateway_response(
                Box::pin(upstream),
                Vec::new(),
                proto,
                proto,
                true,
                ProtocolCodecContext::default(),
                Duration::from_secs(2),
                test_stream_log_ctx_with_rotation(&record_id, proto, proto, true, rotation),
            );

            let text = drain_stream_response(resp).await;
            assert!(text.contains("halfway"), "{label}: {text}");
            assert!(
                text.contains(expected_err_marker),
                "{label}: 直通流提前 EOF 必须补发协议级 SSE error，实际：{text}"
            );
            assert!(
                !text.contains(forbidden_terminal),
                "{label}: 绝不能在半截断流时伪造正常终态 {forbidden_terminal}，实际：{text}"
            );
            // 验证补发的 error 帧可被标准 SseParser 干净解析（即使上游在行中无换行截断）。
            let mut parser = SseParser::default();
            let mut parsed_frames = parser.push(text.as_bytes());
            parsed_frames.extend(parser.finish());
            assert!(
                parsed_frames.iter().any(|f| {
                    f.event.as_deref() == Some("error")
                        || serde_json::from_str::<Value>(&f.data)
                            .ok()
                            .and_then(|v| v.get("error").cloned())
                            .is_some()
                }),
                "{label}: 补发的错误帧必须能被 SSE 解析器独立解析，frames={parsed_frames:?}"
            );

            let record = wait_for_logged_record(&record_id).await;
            assert_eq!(record.status_code, Some(502), "{label}");
            assert_eq!(
                record.audit.outcome,
                Some(ProxyRequestOutcome::Failed),
                "{label}"
            );
            assert!(record.error.is_some(), "{label}");
            assert_eq!(
                crate::relay_rotation::relay_member_failure_count(&settings, "relay-a"),
                1,
                "{label}: 直通半截 EOF 必须记该上游失败 1 次"
            );
            assert_eq!(
                select_relay_for_probe(&settings).unwrap().id,
                "relay-b",
                "{label}: 失败后聚合 failover 指针应切往 relay-b"
            );
        }
    }

    #[tokio::test]
    async fn translated_chat_to_anthropic_premature_eof_logs_502_and_failed_audit() {
        let _guard = lock_gateway_global_test_state().await;
        let dir = tempfile::tempdir().unwrap();
        let _log_guard = ScopedTestProxyLogPath::new(dir.path().join("proxy-requests.jsonl"));

        // 1) 跨协议半截 EOF -> dec.finish() 捕获 incomplete_upstream_stream -> 502 + Failed + 失败计数 +1
        let settings_eof = test_failover_settings("agg-trans-eof");
        assert_eq!(
            select_relay_for_request(&settings_eof, RotationContext::default())
                .unwrap()
                .id,
            "relay-a"
        );
        let partial = "data: {\"id\":\"chat_1\",\"model\":\"claude-sonnet-4-6\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"half\"},\"finish_reason\":null}]}\n\n";
        let upstream = futures_util::stream::iter(vec![Ok::<Bytes, anyhow::Error>(
            Bytes::from_static(partial.as_bytes()),
        )]);
        let resp = build_streaming_gateway_response(
            Box::pin(upstream),
            Vec::new(),
            RelayProtocol::Anthropic,
            RelayProtocol::ChatCompletions,
            false,
            ProtocolCodecContext::default(),
            Duration::from_secs(2),
            test_stream_log_ctx_with_rotation(
                "rec-trans-eof",
                RelayProtocol::Anthropic,
                RelayProtocol::ChatCompletions,
                false,
                Some(StreamRotationContext {
                    aggregate_id: "agg-trans-eof".to_string(),
                    relay_id: "relay-a".to_string(),
                    allow_failover_advance: true,
                }),
            ),
        );

        let text = drain_stream_response(resp).await;
        assert!(text.contains("event: error"), "实际：{text}");
        let record = wait_for_logged_record("rec-trans-eof").await;
        assert_eq!(
            record.status_code,
            Some(502),
            "跨协议 dec.finish() 检出半截断流后状态码应为 502"
        );
        assert_eq!(record.audit.outcome, Some(ProxyRequestOutcome::Failed));
        assert!(
            record.error.is_some(),
            "跨协议半截断流必须记录 stream_error"
        );
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_eof, "relay-a"),
            1
        );
        assert_eq!(select_relay_for_probe(&settings_eof).unwrap().id, "relay-b");

        // 2) 跨协议流空闲超时 -> 504 + Failed + 失败计数 +1
        let settings_timeout = test_failover_settings("agg-trans-timeout");
        assert_eq!(
            select_relay_for_request(&settings_timeout, RotationContext::default())
                .unwrap()
                .id,
            "relay-a"
        );
        let stalled = futures_util::stream::once(async {
            Ok::<Bytes, anyhow::Error>(Bytes::from_static(partial.as_bytes()))
        })
        .chain(futures_util::stream::pending::<Result<Bytes, anyhow::Error>>());
        let resp_timeout = build_streaming_gateway_response(
            Box::pin(stalled),
            Vec::new(),
            RelayProtocol::Anthropic,
            RelayProtocol::ChatCompletions,
            false,
            ProtocolCodecContext::default(),
            Duration::from_millis(40),
            test_stream_log_ctx_with_rotation(
                "rec-trans-timeout",
                RelayProtocol::Anthropic,
                RelayProtocol::ChatCompletions,
                false,
                Some(StreamRotationContext {
                    aggregate_id: "agg-trans-timeout".to_string(),
                    relay_id: "relay-a".to_string(),
                    allow_failover_advance: true,
                }),
            ),
        );

        let timeout_text = drain_stream_response(resp_timeout).await;
        assert!(
            timeout_text.contains("event: error"),
            "实际：{timeout_text}"
        );
        let rec_timeout = wait_for_logged_record("rec-trans-timeout").await;
        assert_eq!(
            rec_timeout.status_code,
            Some(504),
            "流式空闲超时后状态码应为 504"
        );
        assert_eq!(rec_timeout.audit.outcome, Some(ProxyRequestOutcome::Failed));
        assert_eq!(
            rec_timeout.audit.error_code.as_deref(),
            Some("upstream_timeout"),
            "流式空闲超时必须准确写入 error_code=upstream_timeout，不可被合成错误帧覆盖"
        );
        assert!(rec_timeout.error.is_some());
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_timeout, "relay-a"),
            1
        );
        assert_eq!(
            select_relay_for_probe(&settings_timeout).unwrap().id,
            "relay-b"
        );
    }

    #[tokio::test]
    async fn streaming_client_disconnect_does_not_penalize_upstream_but_mid_stream_error_does() {
        let _guard = lock_gateway_global_test_state().await;
        let dir = tempfile::tempdir().unwrap();
        let _log_guard = ScopedTestProxyLogPath::new(dir.path().join("proxy-requests.jsonl"));

        // 1) 下游主动断开 rx（用户点击停止）-> 绝不误记上游渠道失败。
        let settings_cancel = test_failover_settings("agg-client-cancel");
        assert_eq!(
            select_relay_for_request(&settings_cancel, RotationContext::default())
                .unwrap()
                .id,
            "relay-a"
        );
        let first_delta = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\n";
        let slow_stream = futures_util::stream::once(async {
            Ok::<Bytes, anyhow::Error>(Bytes::from_static(first_delta.as_bytes()))
        })
        .chain(futures_util::stream::pending::<Result<Bytes, anyhow::Error>>());
        let resp = build_streaming_gateway_response(
            Box::pin(slow_stream),
            Vec::new(),
            RelayProtocol::Anthropic,
            RelayProtocol::Anthropic,
            true,
            ProtocolCodecContext::default(),
            Duration::from_secs(5),
            test_stream_log_ctx_with_rotation(
                "rec-client-cancel",
                RelayProtocol::Anthropic,
                RelayProtocol::Anthropic,
                true,
                Some(StreamRotationContext {
                    aggregate_id: "agg-client-cancel".to_string(),
                    relay_id: "relay-a".to_string(),
                    allow_failover_advance: true,
                }),
            ),
        );
        let GatewayResponse::Stream { mut stream, .. } = resp else {
            panic!("expected stream");
        };
        let chunk = stream.next().await.unwrap().unwrap();
        assert!(String::from_utf8_lossy(&chunk).contains("hi"));
        // 模拟客户端主动断开连接。
        drop(stream);
        let _ = wait_for_logged_record("rec-client-cancel").await;
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_cancel, "relay-a"),
            0,
            "下游主动断开连接绝不能误记上游渠道失败"
        );
        assert_eq!(
            select_relay_for_probe(&settings_cancel).unwrap().id,
            "relay-a"
        );

        // 2) 上游流内发出 error 帧后下游立刻关闭 rx（错误早于下游断开）-> 仍须记上游失败 + 502 Failed。
        let settings_err = test_failover_settings("agg-mid-err");
        assert_eq!(
            select_relay_for_request(&settings_err, RotationContext::default())
                .unwrap()
                .id,
            "relay-a"
        );
        let mid_err_chunks = vec![
            Ok::<Bytes, anyhow::Error>(Bytes::from_static(first_delta.as_bytes())),
            Ok(Bytes::from_static(
                b"event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"mid-stream boom\"}}\n\n",
            )),
        ];
        let resp_err = build_streaming_gateway_response(
            Box::pin(futures_util::stream::iter(mid_err_chunks)),
            Vec::new(),
            RelayProtocol::Anthropic,
            RelayProtocol::Anthropic,
            true,
            ProtocolCodecContext::default(),
            Duration::from_secs(2),
            test_stream_log_ctx_with_rotation(
                "rec-mid-err",
                RelayProtocol::Anthropic,
                RelayProtocol::Anthropic,
                true,
                Some(StreamRotationContext {
                    aggregate_id: "agg-mid-err".to_string(),
                    relay_id: "relay-a".to_string(),
                    allow_failover_advance: true,
                }),
            ),
        );
        let GatewayResponse::Stream {
            stream: mut err_stream,
            ..
        } = resp_err
        else {
            panic!("expected stream");
        };
        let mut seen_err_frames = 0usize;
        while let Some(chunk) = err_stream.next().await {
            let chunk = chunk.unwrap();
            if String::from_utf8_lossy(&chunk).contains("event: error") {
                seen_err_frames += 1;
                break;
            }
        }
        drop(err_stream);
        assert_eq!(seen_err_frames, 1);
        let rec_err = wait_for_logged_record("rec-mid-err").await;
        assert_eq!(rec_err.status_code, Some(502));
        assert_eq!(rec_err.audit.outcome, Some(ProxyRequestOutcome::Failed));
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_err, "relay-a"),
            1
        );
        assert_eq!(select_relay_for_probe(&settings_err).unwrap().id, "relay-b");

        // 3) 直通流收到合法终态后下游 WS 立即断开 rx -> 仍准确记录 Success。
        let settings_ok = test_failover_settings("agg-ws-close-after-terminal");
        assert_eq!(
            select_relay_for_request(&settings_ok, RotationContext::default())
                .unwrap()
                .id,
            "relay-a"
        );
        let completed_chunk = concat!(
            "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r_ok\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r_ok\",\"status\":\"completed\",\"output\":[]}}\n\n"
        );
        let ok_stream = futures_util::stream::once(async {
            Ok::<Bytes, anyhow::Error>(Bytes::from_static(completed_chunk.as_bytes()))
        })
        .chain(futures_util::stream::pending::<Result<Bytes, anyhow::Error>>());
        let resp_ok = build_streaming_gateway_response(
            Box::pin(ok_stream),
            Vec::new(),
            RelayProtocol::Responses,
            RelayProtocol::Responses,
            true,
            ProtocolCodecContext::default(),
            Duration::from_secs(2),
            test_stream_log_ctx_with_rotation(
                "rec-ws-close-after-terminal",
                RelayProtocol::Responses,
                RelayProtocol::Responses,
                true,
                Some(StreamRotationContext {
                    aggregate_id: "agg-ws-close-after-terminal".to_string(),
                    relay_id: "relay-a".to_string(),
                    allow_failover_advance: true,
                }),
            ),
        );
        let GatewayResponse::Stream {
            stream: mut ok_rx, ..
        } = resp_ok
        else {
            panic!("expected stream");
        };
        let got = ok_rx.next().await.unwrap().unwrap();
        assert!(String::from_utf8_lossy(&got).contains("response.completed"));
        drop(ok_rx);
        let rec_ok = wait_for_logged_record("rec-ws-close-after-terminal").await;
        assert_eq!(rec_ok.status_code, Some(200));
        assert_eq!(
            crate::relay_rotation::relay_member_success_count(&settings_ok, "relay-a"),
            1
        );
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_ok, "relay-a"),
            0
        );

        // 4) 流中途收到 429 限流错误帧：遵循 2026-11-29 规则绝不扣分不推进 failover，且审计保留 429。
        let settings_429 = test_failover_settings("agg-mid-429");
        assert_eq!(
            select_relay_for_request(&settings_429, RotationContext::default())
                .unwrap()
                .id,
            "relay-a"
        );
        let mid_429 = vec![
            Ok::<Bytes, anyhow::Error>(Bytes::from_static(first_delta.as_bytes())),
            Ok(Bytes::from_static(
                b"event: error\ndata: {\"type\":\"error\",\"status\":429,\"error\":{\"type\":\"rate_limit_error\",\"message\":\"slow\"}}\n\n",
            )),
        ];
        let resp_429 = build_streaming_gateway_response(
            Box::pin(futures_util::stream::iter(mid_429)),
            Vec::new(),
            RelayProtocol::Anthropic,
            RelayProtocol::Anthropic,
            true,
            ProtocolCodecContext::default(),
            Duration::from_secs(2),
            test_stream_log_ctx_with_rotation(
                "rec-mid-429",
                RelayProtocol::Anthropic,
                RelayProtocol::Anthropic,
                true,
                Some(StreamRotationContext {
                    aggregate_id: "agg-mid-429".to_string(),
                    relay_id: "relay-a".to_string(),
                    allow_failover_advance: true,
                }),
            ),
        );
        let _ = drain_stream_response(resp_429).await;
        let rec_429 = wait_for_logged_record("rec-mid-429").await;
        assert_eq!(rec_429.status_code, Some(429));
        assert_eq!(rec_429.audit.outcome, Some(ProxyRequestOutcome::Failed));
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_429, "relay-a"),
            0,
            "流中途 429 限流绝不能扣分或推进 failover"
        );
        assert_eq!(select_relay_for_probe(&settings_429).unwrap().id, "relay-a");

        // 5) 跨协议 Chat -> Anthropic 流中途数字 code=429：仍须保留 429 且绝不扣分不推进 failover。
        let settings_x429 = test_failover_settings("agg-xproto-429");
        assert_eq!(
            select_relay_for_request(&settings_x429, RotationContext::default())
                .unwrap()
                .id,
            "relay-a"
        );
        let x429_chunks = vec![
            Ok::<Bytes, anyhow::Error>(Bytes::from_static(
                b"data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n",
            )),
            Ok(Bytes::from_static(
                b"data: {\"error\":{\"code\":429,\"type\":\"rate_limit_error\",\"message\":\"xproto rl\"}}\n\n",
            )),
        ];
        let resp_x429 = build_streaming_gateway_response(
            Box::pin(futures_util::stream::iter(x429_chunks)),
            Vec::new(),
            RelayProtocol::Anthropic,
            RelayProtocol::ChatCompletions,
            false,
            ProtocolCodecContext::default(),
            Duration::from_secs(2),
            test_stream_log_ctx_with_rotation(
                "rec-xproto-429",
                RelayProtocol::Anthropic,
                RelayProtocol::ChatCompletions,
                false,
                Some(StreamRotationContext {
                    aggregate_id: "agg-xproto-429".to_string(),
                    relay_id: "relay-a".to_string(),
                    allow_failover_advance: true,
                }),
            ),
        );
        let _ = drain_stream_response(resp_x429).await;
        let rec_x429 = wait_for_logged_record("rec-xproto-429").await;
        assert_eq!(rec_x429.status_code, Some(429));
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_x429, "relay-a"),
            0,
            "跨协议 Chat 流中途数字 code=429 绝不能误扣分或推进 failover"
        );
        assert_eq!(
            select_relay_for_probe(&settings_x429).unwrap().id,
            "relay-a"
        );

        // 6) Chat 直通同 chunk 多帧（正常 data: 帧 + 紧跟无 data: 裸 JSON 错误行）必补发合规带 data: 的 SSE error 帧。
        let same_chunk_bare = concat!(
            "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n",
            "{\"error\":{\"type\":\"api_error\",\"message\":\"same chunk bare\"}}\n"
        );
        let resp_bare = build_streaming_gateway_response(
            Box::pin(futures_util::stream::iter(vec![
                Ok::<Bytes, anyhow::Error>(Bytes::from_static(same_chunk_bare.as_bytes())),
            ])),
            Vec::new(),
            RelayProtocol::ChatCompletions,
            RelayProtocol::ChatCompletions,
            true,
            ProtocolCodecContext::default(),
            Duration::from_secs(2),
            test_stream_log_ctx_with_rotation(
                "rec-same-chunk-bare",
                RelayProtocol::ChatCompletions,
                RelayProtocol::ChatCompletions,
                true,
                None,
            ),
        );
        let bare_text = drain_stream_response(resp_bare).await;
        assert!(
            bare_text.contains("data: {\"error\":") && bare_text.contains("data: [DONE]"),
            "同 chunk 裸 JSON 错误行必须补发带 data: 前缀的标准 SSE 错误帧，实际：{bare_text}"
        );
    }

    #[tokio::test]
    async fn passthrough_oversized_bare_json_error_and_disabled_failover_advance_guard() {
        let _guard = lock_gateway_global_test_state().await;
        let big_msg = "m".repeat(70 * 1024);

        // 1) Anthropic / Responses / Chat 直通流中出现 >64 KiB 无 data: 裸 JSON 错误行时，下游必收到合规 SSE error 帧。
        let cases = [
            (
                RelayProtocol::Anthropic,
                "rec-oversized-anthropic",
                format!(
                    "{{\"type\":\"error\",\"error\":{{\"type\":\"api_error\",\"message\":\"{big_msg}\"}}}}\n"
                ),
                "event: error\ndata: {\"type\":\"error\",",
            ),
            (
                RelayProtocol::Responses,
                "rec-oversized-responses",
                format!(
                    "{{\"type\":\"error\",\"error\":{{\"type\":\"server_error\",\"message\":\"{big_msg}\"}}}}\n"
                ),
                "event: error\ndata: {\"type\":\"error\",",
            ),
            (
                RelayProtocol::ChatCompletions,
                "rec-oversized-chat",
                format!("{{\"error\":{{\"type\":\"api_error\",\"message\":\"{big_msg}\"}}}}\n"),
                "data: {\"error\":",
            ),
        ];
        for (proto, rec_id, bare_line, expected_marker) in cases {
            let resp = build_streaming_gateway_response(
                Box::pin(futures_util::stream::iter(vec![
                    Ok::<Bytes, anyhow::Error>(Bytes::from(bare_line)),
                ])),
                Vec::new(),
                proto,
                proto,
                true,
                ProtocolCodecContext::default(),
                Duration::from_secs(2),
                test_stream_log_ctx_with_rotation(rec_id, proto, proto, true, None),
            );
            let body = drain_stream_response(resp).await;
            assert!(
                body.contains(expected_marker),
                "{proto:?}: 超 64 KiB 裸 JSON 错误行直通后下游必须收到合规 SSE 错误帧"
            );
        }

        // 2) allow_failover_advance == false（如独立压缩模型）成功终态绝不误清零主聚合组节点失败计数。
        let settings = test_failover_settings("agg-no-advance-success");
        assert_eq!(
            select_relay_for_request(&settings, RotationContext::default())
                .unwrap()
                .id,
            "relay-a"
        );
        crate::relay_rotation::record_relay_request_failure_for(&settings, "relay-a");
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings, "relay-a"),
            1
        );
        finalize_stream_rotation(
            Some(StreamRotationContext {
                aggregate_id: "agg-no-advance-success".to_string(),
                relay_id: "relay-a".to_string(),
                allow_failover_advance: false,
            }),
            None,
            true,
        );
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings, "relay-a"),
            1,
            "allow_failover_advance == false 的流式成功绝不能清零主聚合组 member_failures"
        );
        assert_eq!(
            crate::relay_rotation::relay_member_success_count(&settings, "relay-a"),
            0,
            "allow_failover_advance == false 的流式成功绝不能计入主聚合组 member_successes"
        );
    }

    #[tokio::test]
    async fn forward_decoded_ir_events_handles_terminal_tracking_and_disconnect() {
        let cases = [
            (
                "track_done_stops_after_terminal",
                vec![
                    IrEvent::TextDelta("hi".to_string()),
                    IrEvent::Done {
                        stop_reason: ir::IrStopReason::EndTurn,
                        usage: None,
                    },
                    IrEvent::TextDelta("ignored".to_string()),
                ],
                true,
                false,
                IrForwardStatus::Terminal,
                None,
            ),
            (
                "track_error_records_stream_error_and_stops",
                vec![
                    IrEvent::Error {
                        code: Some("502".to_string()),
                        message: "upstream boom".to_string(),
                    },
                    IrEvent::TextDelta("ignored".to_string()),
                ],
                true,
                false,
                IrForwardStatus::Terminal,
                Some("upstream boom"),
            ),
            (
                "finish_mode_does_not_track_error_or_short_circuit",
                vec![
                    IrEvent::Error {
                        code: Some("502".to_string()),
                        message: "late err".to_string(),
                    },
                    IrEvent::Done {
                        stop_reason: ir::IrStopReason::EndTurn,
                        usage: None,
                    },
                ],
                false,
                false,
                IrForwardStatus::Continue,
                None,
            ),
            (
                "closed_receiver_returns_client_disconnected",
                vec![IrEvent::TextDelta("hi".to_string())],
                true,
                true,
                IrForwardStatus::ClientDisconnected,
                None,
            ),
        ];

        for (label, events, track_terminal, drop_rx, expected_status, expected_error) in cases {
            let (tx, mut rx) = mpsc::channel::<Result<Bytes, anyhow::Error>>(16);
            if drop_rx {
                drop(rx);
            } else {
                tokio::spawn(async move { while rx.recv().await.is_some() {} });
            }
            let mut encoder = InboundEncoder::new(
                RelayProtocol::ChatCompletions,
                "gpt-5.4".to_string(),
                ProtocolCodecContext::default(),
            );
            let mut state = SseRelayState {
                captured: Vec::new(),
                total_bytes: 0,
                truncated: false,
                observer: UpstreamResponseModelObserver::default(),
                log_proto: RelayProtocol::ChatCompletions,
                tail_newline: stream_guard::TailNewlineTracker::default(),
            };
            let mut stream_error: Option<stream_guard::ObservedStreamError> = None;
            let status = forward_decoded_ir_events(
                events,
                &mut encoder,
                &tx,
                &mut state,
                track_terminal.then_some(&mut stream_error),
            )
            .await;
            assert_eq!(status, expected_status, "{label}");
            assert_eq!(
                stream_error.as_ref().map(|e| e.message.as_str()),
                expected_error,
                "{label}"
            );
            assert!(state.total_bytes > 0, "{label}");
            assert!(!state.captured.is_empty(), "{label}");
        }
    }
}
