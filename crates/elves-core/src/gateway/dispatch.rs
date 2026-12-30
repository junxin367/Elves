//! 统一多协议网关请求派发主流程。
//!
//! 将 `Gateway::dispatch_model_request` 按请求生命周期拆分为高内聚阶段：
//! 1. 入站解析、候选上游与辅助端点分流（`prepare_dispatch_context`）；
//! 2. 前置本地上下文压缩与等待用户续接拦截（`try_handle_initial_local_compaction`）；
//! 3. 单次 `(上游渠道, 出站协议)` 载荷编码与缓存策略预处理（`prepare_attempt_target`）；
//! 4. 上游 Responses WebSocket 优先派发（`try_upstream_responses_ws`）；
//! 5. HTTP 出站转发与 5 类协议自愈重试循环（`execute_http_with_self_healing` / `try_self_heal_http_error`）；
//! 6. 错误分类与 `unfit`/failover 决策（`apply_upstream_error_action`）；
//! 7. 流式收集、流式透传/转译与非流式响应收尾（`handle_http_success_response` 及子处理器）。

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use futures_util::StreamExt;
use serde_json::{Value, json};

use crate::compaction_cache::CacheResponseObserver;
use crate::gateway::compaction::{
    normalize_responses_synthetic_compaction, resolve_local_compaction_kind,
};
use crate::gateway::detect::{
    AnthropicAuthStyle, clamp_anthropic_body_effort, classify_upstream_error,
    detect_chat_token_field_swap, is_anthropic_effort_rejected_error, is_both_auth_refused,
    is_deepseek_thinking_tool_history_rejection, is_invalid_thinking_signature_error,
    is_stream_required_error, looks_like_html, looks_like_sse, responses_endpoint_url,
    step_down_anthropic_body_effort, summarize_error_body,
};
use crate::gateway::ir::{
    self, IrRequest, ProtocolCodecContext, ToolCatalog, signature_issuer_id,
    strip_local_reasoning_items,
};
use crate::gateway::upstream_ws::{UpstreamTransportKind, UpstreamWsOutcome};
use crate::protocol_proxy::stream_idle_timeout_for_reasoning_effort;
use crate::proxy_log::{
    ProxyRequestAudit, ProxyRequestTransport, RequestMetadata,
    extract_request_metadata_with_context,
};
use crate::relay_rotation::record_relay_request_failure_for;
use crate::request_headers::{RequestContext, ResponsesRequestOperation, UpstreamHeaderRoute};
use crate::settings::{BackendSettings, RelayProfile, RelayProtocol};

use super::stream_guard::{
    PreludeUpstreamError, StreamPreludeOutcome, detect_buffered_json_error,
    probe_http_stream_prelude,
};
use super::{
    DispatchTrack, ErrorAction, Gateway, GatewayResponse, InboundGatewayRequest, LastFailureRecord,
    RequestDispatchMode, StreamLogContext, StreamRotationContext, apply_chat_token_field_swap,
    apply_outbound_headers, build_deepseek_chat_reasoning_replay_request,
    build_streaming_gateway_response, clamp_passthrough_responses_effort,
    collect_forwardable_response_headers, collect_sse_or_json_to_inbound_json, decode_inbound_ir,
    effective_user_agent, encode_outbound_from_ir, fill_dispatch_track,
    handle_error_classification, json_error_response, outbound_endpoint_url, path_has_beta_query,
    single_sse_stream_response, strip_anthropic_thinking_blocks, translate_non_streaming_response,
};

struct DispatchContext<'a> {
    settings: &'a BackendSettings,
    req: InboundGatewayRequest,
    req_json: Value,
    request_context: RequestContext,
    metadata: RequestMetadata,
    model: String,
    stream: bool,
    has_synthetic_compaction: bool,
    has_beta_query: bool,
    is_aggregate: bool,
    is_internal_compaction: bool,
    allow_failover_advance: bool,
    should_log: bool,
    req_id: String,
    timestamp_ms: u64,
    started_at: Instant,
    request_bytes_len: usize,
    request_body_text: String,
    idle_timeout: Duration,
}

struct DispatchState<'a> {
    audit: ProxyRequestAudit,
    cached_ir: Option<IrRequest>,
    fallback_count: u32,
    last_failure: Option<LastFailureRecord>,
    dispatch_track: Option<&'a mut DispatchTrack>,
}

impl DispatchState<'_> {
    fn record_last_failure(
        &mut self,
        target: &AttemptTarget<'_>,
        upstream_transport: UpstreamTransportKind,
        status: u16,
        content_type: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) {
        self.last_failure = Some(LastFailureRecord {
            upstream: target.upstream.clone(),
            endpoint: target.endpoint.clone(),
            outbound_proto: target.outbound_proto,
            passthrough: target.is_passthrough,
            upstream_transport,
            status,
            content_type,
            headers,
            body,
        });
    }
}

struct SyntheticFailureSpec<'a> {
    observed_status: Option<u16>,
    synthetic_status: u16,
    error_code: &'a str,
    message: String,
    non_aggregate_disposition: AttemptDisposition,
}

enum BufferedDecodeMode {
    CollectSseOrJson,
    NonStreaming,
}

struct HttpSuccessResponse {
    resp: reqwest::Response,
    status: u16,
    content_type: String,
    headers: Vec<(String, String)>,
}

struct BufferedHttpResponseSpec {
    read_label: &'static str,
    invalid_html_message: &'static str,
    always_collect_sse_or_json: bool,
}

fn extract_http_response_meta(http_resp: &reqwest::Response) -> (Vec<(String, String)>, String) {
    let resp_headers = collect_forwardable_response_headers(http_resp.headers());
    let content_type = http_resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json; charset=utf-8")
        .to_string();
    (resp_headers, content_type)
}

async fn read_http_body_with_timeout(
    http_resp: reqwest::Response,
    idle_timeout: Duration,
    body_label: &str,
) -> Result<Vec<u8>, GatewayResponse> {
    match tokio::time::timeout(idle_timeout, http_resp.bytes()).await {
        Ok(Ok(b)) => Ok(b.to_vec()),
        Ok(Err(err)) => Err(json_error_response(
            502,
            "upstream_read_error",
            &format!("读取上游{body_label}失败：{err}"),
        )),
        Err(_) => Err(json_error_response(
            504,
            "upstream_timeout",
            &format!(
                "读取上游{body_label}超过空闲超时（{}s）",
                idle_timeout.as_secs()
            ),
        )),
    }
}

fn decode_buffered_outbound_body(
    ctx: &DispatchContext<'_>,
    target: &AttemptTarget<'_>,
    raw_bytes: &[u8],
    mode: BufferedDecodeMode,
) -> Result<Vec<u8>, GatewayResponse> {
    match mode {
        BufferedDecodeMode::CollectSseOrJson => collect_sse_or_json_to_inbound_json(
            target.outbound_proto,
            ctx.req.inbound_protocol,
            raw_bytes,
            &ctx.model,
            &target.codec_ctx,
        )
        .map_err(|err| {
            json_error_response(
                502,
                "response_translate_failed",
                &format!("流式响应聚合失败：{err}"),
            )
        }),
        BufferedDecodeMode::NonStreaming => {
            if target.is_passthrough {
                Ok(raw_bytes.to_vec())
            } else {
                translate_non_streaming_response(
                    target.outbound_proto,
                    ctx.req.inbound_protocol,
                    raw_bytes,
                    &ctx.model,
                    &target.codec_ctx,
                )
                .map_err(|err| {
                    json_error_response(
                        502,
                        "response_translate_failed",
                        &format!("跨协议响应翻译失败：{err}"),
                    )
                })
            }
        }
    }
}

struct AttemptTarget<'a> {
    upstream: &'a RelayProfile,
    outbound_proto: RelayProtocol,
    endpoint: String,
    is_passthrough: bool,
    force_stream_collect: bool,
    outbound_body: Value,
    codec_ctx: ProtocolCodecContext,
    has_more_protocols_on_member: bool,
}

enum AttemptDisposition {
    /// 已产生最终响应（成功或立即透传的 429/客户端错误），直接结束派发。
    Respond(GatewayResponse),
    /// 继续尝试当前上游成员的下一个候选协议。
    TryNextProtocol,
    /// 切往聚合组下一个上游成员。
    TryNextMember,
    /// 当前成员网络不可达，跳过本成员剩余协议（聚合时在标记后切下一成员，单渠道结束）。
    StopCurrentMember,
}

enum WsAttemptOutcome {
    Handled(AttemptDisposition),
    FallbackToHttp(Option<String>),
}

enum HttpAttemptOutcome {
    Success(reqwest::Response),
    Error {
        status: u16,
        content_type: String,
        resp_headers: Vec<(String, String)>,
        err_bytes: Vec<u8>,
    },
    NetworkError(String),
    Fatal(GatewayResponse),
}

enum SuccessResponseOutcome {
    Done(AttemptDisposition),
    RetrySelfHealed,
}

struct HttpSelfHealState {
    anthropic_auth: AnthropicAuthStyle,
    tried_auth_fallbacks: Vec<AnthropicAuthStyle>,
    retried_token_swap: bool,
    retried_strip_thinking: bool,
    retried_deepseek_chat: bool,
    effort_downgrades: u8,
}

impl HttpSelfHealState {
    fn new(gateway: &Gateway, target: &AttemptTarget<'_>) -> Self {
        let anthropic_auth = if target.outbound_proto == RelayProtocol::Anthropic {
            gateway.effective_anthropic_auth(&target.upstream.id, &target.endpoint)
        } else {
            AnthropicAuthStyle::Dual
        };
        Self {
            anthropic_auth,
            tried_auth_fallbacks: Vec::new(),
            retried_token_swap: false,
            retried_strip_thinking: false,
            retried_deepseek_chat: false,
            effort_downgrades: 0,
        }
    }
}

impl Gateway {
    pub(crate) async fn dispatch_model_request(
        self: &Arc<Self>,
        settings: &BackendSettings,
        req: InboundGatewayRequest,
        dispatch_track: Option<&mut DispatchTrack>,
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
        if !settings.relay_profiles_enabled {
            return json_error_response(503, "proxy_disabled", "本地代理开关已关闭");
        }

        let (mut ctx, candidates) = match self.prepare_dispatch_context(
            settings,
            req,
            is_internal_compaction,
            uses_independent_compaction_model,
            override_candidates,
        ) {
            Ok(pair) => pair,
            Err(resp) => return resp,
        };

        // 专用辅助端点直通：Anthropic count_tokens（支持聚合容灾与本地估算兜底）或 Responses compact。
        if ctx.req.is_count_tokens {
            return self
                .forward_count_tokens(&candidates, &ctx.req, &ctx.req_json)
                .await;
        }
        if ctx.req.responses_operation == ResponsesRequestOperation::Compact {
            return self
                .forward_auxiliary_passthrough(
                    &candidates,
                    &ctx.req,
                    RelayProtocol::Responses,
                    |p| responses_endpoint_url(p, ResponsesRequestOperation::Compact),
                )
                .await;
        }

        let mut state = DispatchState {
            audit: ProxyRequestAudit {
                thread_id: ctx.metadata.audit.thread_id.clone(),
                turn_id: ctx.metadata.audit.turn_id.clone(),
                ..ProxyRequestAudit::default()
            },
            cached_ir: None,
            fallback_count: 0,
            last_failure: None,
            dispatch_track,
        };

        if let Some(resp) = self
            .try_handle_initial_local_compaction(&mut ctx, &candidates, &mut state)
            .await
        {
            return resp;
        }

        for (member_idx, upstream) in candidates.iter().enumerate() {
            let protocols = self.candidate_protocols_for_member(
                upstream,
                ctx.req.inbound_protocol,
                &ctx.model,
                skip_responses_for_relay_id.as_deref(),
            );
            let mut try_next_member = false;

            for (proto_idx, initial_outbound_proto) in protocols.iter().copied().enumerate() {
                if member_idx > 0 || proto_idx > 0 {
                    state.fallback_count = state.fallback_count.saturating_add(1);
                }
                let has_more_protocols_on_member = proto_idx + 1 < protocols.len();

                // 原生 GPT Remote Compaction V2 直通失败后，一旦降级或故障转移到异协议（Chat / Anthropic / Gemini），
                // 必须切换至本地 V2 桥接摘要并封装 `{"type":"compaction",...}`，绝不能把 compaction_trigger 丢给异协议编码器。
                if !ctx.is_internal_compaction
                    && ctx.req.inbound_protocol == RelayProtocol::Responses
                    && initial_outbound_proto != RelayProtocol::Responses
                    && ctx.metadata.compaction_kind
                        == Some(crate::layered_compaction::CompactionKind::RemoteV2)
                {
                    return self
                        .handoff_remote_v2_compaction_fallback(
                            &mut ctx,
                            &candidates[member_idx..],
                            (proto_idx > 0).then(|| upstream.id.clone()),
                            &mut state,
                        )
                        .await;
                }

                let mut target = match self.prepare_attempt_target(
                    &ctx,
                    upstream,
                    initial_outbound_proto,
                    has_more_protocols_on_member,
                    &mut state.cached_ir,
                ) {
                    Ok(target) => target,
                    Err(resp) => return resp,
                };

                match self
                    .execute_protocol_attempt(&mut ctx, &mut target, &mut state)
                    .await
                {
                    AttemptDisposition::Respond(resp) => return resp,
                    AttemptDisposition::TryNextProtocol => continue,
                    AttemptDisposition::TryNextMember => {
                        try_next_member = true;
                        break;
                    }
                    AttemptDisposition::StopCurrentMember => break,
                }
            }

            if !try_next_member && !ctx.is_aggregate {
                break;
            }
        }

        self.finalize_all_attempts_failed(&mut ctx, &mut state)
    }

    /// 阶段 1：解析入站请求、提取上下文与路由候选渠道列表。
    fn prepare_dispatch_context<'a>(
        self: &Arc<Self>,
        settings: &'a BackendSettings,
        req: InboundGatewayRequest,
        is_internal_compaction: bool,
        uses_independent_compaction_model: bool,
        override_candidates: Option<Vec<RelayProfile>>,
    ) -> Result<(DispatchContext<'a>, Vec<RelayProfile>), GatewayResponse> {
        let started_at = Instant::now();
        let timestamp_ms = crate::now_ms();
        let req_id = uuid::Uuid::new_v4().to_string();
        let request_bytes_len = req.body.len();
        let request_body_text = String::from_utf8_lossy(&req.body).to_string();

        let req_json: Value = match serde_json::from_slice::<Value>(&req.body) {
            Ok(v) if v.is_object() => v,
            _ => {
                return Err(json_error_response(
                    400,
                    "invalid_json",
                    "请求正文必须是合法 JSON 对象",
                ));
            }
        };

        let request_context = RequestContext::from_headers(req.headers.clone())
            .with_responses_path(&req.path)
            .with_websocket(req.transport == ProxyRequestTransport::Ws);
        // 用户要求：本地协议代理保持纯协议网关定位，不对提示词优化或会话命名做任何魔术前缀识别或请求清洗；
        // 隔离（无工具、无 AGENTS.md / Skills / MCP、短生命周期 HTTP）由 elves-harness 的 CLI 启动层独立保证。
        let metadata = extract_request_metadata_with_context(Some(&req_json), &request_context);
        let model = req_json
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let stream = !req.is_count_tokens
            && req.responses_operation == ResponsesRequestOperation::Create
            && req_json
                .get("stream")
                .and_then(Value::as_bool)
                .unwrap_or(false);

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
            return Err(json_error_response(
                503,
                "no_upstream",
                "当前未配置可用的上游渠道",
            ));
        }

        let has_synthetic_compaction = req.inbound_protocol == RelayProtocol::Responses
            && crate::layered_compaction::contains_synthetic_local_compaction(&req_json);
        let is_aggregate = settings.active_aggregate_relay_profile().is_some();
        let has_beta_query = path_has_beta_query(&req.path);
        let idle_timeout =
            stream_idle_timeout_for_reasoning_effort(metadata.reasoning_effort.as_deref());
        // 使用独立压缩模型的内部压缩请求失败时，禁止翻转全局聚合组 failover 主指针，避免影响主会话。
        let allow_failover_advance = !uses_independent_compaction_model;
        let should_log = self.log_requests && !is_internal_compaction;

        Ok((
            DispatchContext {
                settings,
                req,
                req_json,
                request_context,
                metadata,
                model,
                stream,
                has_synthetic_compaction,
                has_beta_query,
                is_aggregate,
                is_internal_compaction,
                allow_failover_advance,
                should_log,
                req_id,
                timestamp_ms,
                started_at,
                request_bytes_len,
                request_body_text,
                idle_timeout,
            },
            candidates,
        ))
    }

    /// 阶段 2：前置本地上下文压缩拦截与等待用户续接快速应答。
    async fn try_handle_initial_local_compaction(
        self: &Arc<Self>,
        ctx: &mut DispatchContext<'_>,
        candidates: &[RelayProfile],
        state: &mut DispatchState<'_>,
    ) -> Option<GatewayResponse> {
        // 本地上下文压缩拦截：
        // - 非 GPT 或非 Responses 首选路径的 Remote Compaction V2 无论开关均走摘要桥接封装；
        // - 传统 Legacy 压缩与自定义提示词/独立模型/v3 尾部保留仅在 `layeredCompactionEnabled` 开启时启用；
        // - 压缩完成后下一轮若携带本地合成压缩载荷且尾部为 assistant（非 prefill Claude），返回空 completed 结束自动续接等待用户。
        if ctx.is_internal_compaction || ctx.req.inbound_protocol != RelayProtocol::Responses {
            return None;
        }
        if let Some(kind) = resolve_local_compaction_kind(
            self,
            ctx.settings,
            candidates,
            ctx.req.inbound_protocol,
            ctx.metadata.compaction_kind,
            &ctx.model,
        ) {
            let req_body_text = std::mem::take(&mut ctx.request_body_text);
            return Some(
                self.handle_local_compaction_request(
                    ctx.settings,
                    candidates,
                    &ctx.req,
                    &ctx.req_json,
                    &ctx.request_context,
                    &ctx.metadata,
                    kind,
                    ctx.stream,
                    &ctx.req_id,
                    ctx.timestamp_ms,
                    ctx.started_at,
                    req_body_text,
                    state.dispatch_track.take(),
                    None,
                    None,
                    0,
                    None,
                )
                .await,
            );
        }
        if crate::layered_compaction::local_compaction_requires_real_user(&ctx.req_json, &ctx.model)
        {
            // 流式请求（含下游 WebSocket）必须返回 GatewayResponse::Stream（附 SSE 无缓存头），确保 HTTP SSE 与 WS 双向兼容。
            if ctx.stream {
                let sse_bytes =
                    crate::layered_compaction::local_compaction_wait_for_user_sse(&ctx.req_json)
                        .into_bytes();
                return Some(single_sse_stream_response(Bytes::from(sse_bytes)));
            }
            let body_bytes = serde_json::to_vec(
                &crate::layered_compaction::local_compaction_wait_for_user_response(&ctx.req_json),
            )
            .unwrap_or_default();
            return Some(GatewayResponse::Buffered {
                status: 200,
                content_type: "application/json; charset=utf-8".to_string(),
                headers: Vec::new(),
                body: Bytes::from(body_bytes),
            });
        }
        None
    }

    async fn handoff_remote_v2_compaction_fallback(
        self: &Arc<Self>,
        ctx: &mut DispatchContext<'_>,
        remaining_candidates: &[RelayProfile],
        skip_relay_id: Option<String>,
        state: &mut DispatchState<'_>,
    ) -> GatewayResponse {
        let remaining_vec = remaining_candidates.to_vec();
        let req_body_text = std::mem::take(&mut ctx.request_body_text);
        let audit = std::mem::take(&mut state.audit);
        self.handle_local_compaction_request(
            ctx.settings,
            &remaining_vec,
            &ctx.req,
            &ctx.req_json,
            &ctx.request_context,
            &ctx.metadata,
            crate::layered_compaction::CompactionKind::RemoteV2,
            ctx.stream,
            &ctx.req_id,
            ctx.timestamp_ms,
            ctx.started_at,
            req_body_text,
            state.dispatch_track.take(),
            Some(remaining_vec.clone()),
            skip_relay_id,
            state.fallback_count,
            Some(audit),
        )
        .await
    }

    fn candidate_protocols_for_member(
        &self,
        upstream: &RelayProfile,
        inbound: RelayProtocol,
        model: &str,
        skip_responses_for_relay_id: Option<&str>,
    ) -> Vec<RelayProtocol> {
        let mut protocols = self.candidate_protocols(upstream, inbound, model);
        if skip_responses_for_relay_id == Some(upstream.id.as_str()) {
            let filtered: Vec<RelayProtocol> = protocols
                .iter()
                .copied()
                .filter(|proto| *proto != RelayProtocol::Responses)
                .collect();
            if !filtered.is_empty() {
                protocols = filtered;
            }
        }
        protocols
    }

    /// 阶段 3：为单次 `(上游渠道, 出站协议)` 尝试构建端点、请求体、编解码上下文及已记忆的自适应参数。
    fn prepare_attempt_target<'a>(
        &self,
        ctx: &DispatchContext<'_>,
        upstream: &'a RelayProfile,
        outbound_proto: RelayProtocol,
        has_more_protocols_on_member: bool,
        cached_ir: &mut Option<IrRequest>,
    ) -> Result<AttemptTarget<'a>, GatewayResponse> {
        let is_passthrough = ctx.req.inbound_protocol == outbound_proto;

        // 若非流式请求命中已知仅支持流式的中转站，预先切流式发送并在本网关聚合成单 JSON 返回。
        let force_stream_collect = !ctx.stream
            && matches!(
                outbound_proto,
                RelayProtocol::Responses
                    | RelayProtocol::ChatCompletions
                    | RelayProtocol::Anthropic
            )
            && self.is_stream_only_relay(&upstream.id, outbound_proto);
        let effective_stream = ctx.stream || force_stream_collect;
        let mut endpoint =
            outbound_endpoint_url(upstream, outbound_proto, &ctx.model, effective_stream);
        if outbound_proto == RelayProtocol::Anthropic && is_passthrough && ctx.has_beta_query {
            endpoint.push_str("?beta=true");
        }
        let issuer = signature_issuer_id(&endpoint, &upstream.api_key);

        let mut outbound_body = if is_passthrough {
            self.prepare_passthrough_outbound_body(ctx, outbound_proto)?
        } else {
            self.prepare_translated_outbound_body(ctx, outbound_proto, &issuer, cached_ir)?
        };

        let codec_ctx = ProtocolCodecContext {
            tool_catalog: cached_ir
                .as_ref()
                .map(|ir| ir.tool_catalog.clone())
                .unwrap_or_else(ToolCatalog::default),
            issuer: Some(issuer),
            model: ctx.model.clone(),
        };

        // 若已记住该渠道+模型在 Anthropic 下的最高可用 effort，预先钳位省一次 400 往返。
        if outbound_proto == RelayProtocol::Anthropic {
            if let Some(max_eff) = self.cached_anthropic_max_effort(&upstream.id, &ctx.model) {
                clamp_anthropic_body_effort(&mut outbound_body, &max_eff);
            }
            // 仅对主智能体（`/root`）发往 Anthropic 的 Claude 请求启用 1 小时提示缓存，
            // 子智能体及其他模型（DeepSeek/Kimi/GLM）绝不强设 1h cache_control。
            if ir::is_claude_model(&ctx.model)
                && ctx.request_context.is_primary_agent_request(&ctx.req_json)
                && outbound_body.get("cache_control").is_none()
            {
                outbound_body["cache_control"] = json!({"type": "ephemeral", "ttl": "1h"});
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

        Ok(AttemptTarget {
            upstream,
            outbound_proto,
            endpoint,
            is_passthrough,
            force_stream_collect,
            outbound_body,
            codec_ctx,
            has_more_protocols_on_member,
        })
    }

    fn prepare_passthrough_outbound_body(
        &self,
        ctx: &DispatchContext<'_>,
        outbound_proto: RelayProtocol,
    ) -> Result<Value, GatewayResponse> {
        let mut body = if ctx.has_synthetic_compaction && outbound_proto == RelayProtocol::Responses
        {
            normalize_responses_synthetic_compaction(&ctx.req_json)
        } else {
            ctx.req_json.clone()
        };
        if outbound_proto == RelayProtocol::Responses {
            // Responses 透传前清理本地跨协议思考封包并按模型能力钳位 effort，防止切回 GPT 报 400。
            strip_local_reasoning_items(&mut body);
            clamp_passthrough_responses_effort(&mut body, &ctx.model);
        } else if outbound_proto == RelayProtocol::Anthropic {
            if let Err(err) = crate::anthropic_images::enforce_image_limits(&mut body, None) {
                return Err(json_error_response(
                    400,
                    "invalid_image",
                    &format!("Anthropic 图片合规处理失败：{err}"),
                ));
            }
        }
        Ok(body)
    }

    fn prepare_translated_outbound_body(
        &self,
        ctx: &DispatchContext<'_>,
        outbound_proto: RelayProtocol,
        issuer: &str,
        cached_ir: &mut Option<IrRequest>,
    ) -> Result<Value, GatewayResponse> {
        if cached_ir.is_none() {
            let expanded_for_ir;
            let ir_source = if ctx.has_synthetic_compaction {
                expanded_for_ir = crate::layered_compaction::expand_synthetic_local_compaction_request_as_context_for_upstream(&ctx.req_json);
                &expanded_for_ir
            } else {
                &ctx.req_json
            };
            match decode_inbound_ir(ctx.req.inbound_protocol, ir_source) {
                Ok(ir) => *cached_ir = Some(ir),
                Err(err) => {
                    return Err(json_error_response(
                        400,
                        "invalid_request",
                        &format!("入站请求解码失败：{err}"),
                    ));
                }
            }
        }
        let ir = cached_ir.as_ref().expect("ir initialized");
        let encode_ctx = ProtocolCodecContext::from_request(ir, Some(issuer.to_string()));
        encode_outbound_from_ir(outbound_proto, ir, &encode_ctx).map_err(|err| {
            json_error_response(400, "encode_failed", &format!("跨协议请求转换失败：{err}"))
        })
    }

    /// 阶段 4+5+6：执行单次 `(upstream, protocol)` 尝试（WS 加速优先 -> HTTP 自愈转发 -> 响应与错误裁决）。
    async fn execute_protocol_attempt(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &mut AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
    ) -> AttemptDisposition {
        // 1) 出站流式 OpenAI Responses 默认优先走上游 WebSocket 连接池加速（首字节前失败无感回退 HTTP）。
        let mut ws_shun_host_on_http_ok: Option<String> = None;
        if target.outbound_proto == RelayProtocol::Responses
            && ctx.stream
            && !ctx.is_internal_compaction
        {
            match self.try_upstream_responses_ws(ctx, target, state).await {
                WsAttemptOutcome::Handled(disposition) => return disposition,
                WsAttemptOutcome::FallbackToHttp(shun_host) => {
                    ws_shun_host_on_http_ok = shun_host;
                }
            }
        }

        // 2) HTTP POST 出站转发（无总时长硬杀，改为按思考深度分档的响应头+chunk 空闲超时；含鉴权/流式/字段/签名/effort 自愈）。
        let mut heal_state = HttpSelfHealState::new(self, target);
        loop {
            let http_resp = match self
                .execute_http_with_self_healing(ctx, target, state, &mut heal_state)
                .await
            {
                HttpAttemptOutcome::Success(resp) => resp,
                HttpAttemptOutcome::Error {
                    status,
                    content_type,
                    resp_headers,
                    err_bytes,
                } => {
                    state.audit.record_attempt(
                        &ctx.model,
                        Some(status),
                        Some(summarize_error_body(&err_bytes)),
                    );
                    return self.apply_upstream_error_action(
                        ctx,
                        target,
                        state,
                        UpstreamTransportKind::Http,
                        status,
                        content_type,
                        resp_headers,
                        err_bytes,
                    );
                }
                HttpAttemptOutcome::NetworkError(err) => {
                    return self.handle_http_network_failure(ctx, target, state, &err);
                }
                HttpAttemptOutcome::Fatal(resp) => return AttemptDisposition::Respond(resp),
            };

            match self
                .handle_http_success_response(
                    ctx,
                    target,
                    state,
                    &mut heal_state,
                    &mut ws_shun_host_on_http_ok,
                    http_resp,
                )
                .await
            {
                SuccessResponseOutcome::Done(disposition) => return disposition,
                SuccessResponseOutcome::RetrySelfHealed => continue,
            }
        }
    }

    /// 尝试经上游 WebSocket 连接池发送流式 Responses 请求。
    async fn try_upstream_responses_ws(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
    ) -> WsAttemptOutcome {
        let forwarded = ctx.request_context.headers_for(if target.is_passthrough {
            UpstreamHeaderRoute::NativeResponsesWebSocket
        } else {
            UpstreamHeaderRoute::ConvertedProtocol
        });
        let ws_outcome = self
            .upstream_ws
            .send_responses_stream(
                &target.endpoint,
                &target.upstream.api_key,
                &effective_user_agent(target.upstream, ctx.request_context.user_agent()),
                &forwarded,
                &target.outbound_body,
            )
            .await;

        match ws_outcome {
            UpstreamWsOutcome::Stream {
                transport,
                stream: ws_sse_stream,
            } => {
                // 流式路径不在首包到达时提前提交 RotationEvent::Success，由流终态观测统一提交成功或失败降权。
                state.audit.record_attempt_with_transport(
                    &ctx.model,
                    ProxyRequestTransport::Ws,
                    Some(200),
                    None,
                );
                WsAttemptOutcome::Handled(self.finalize_streaming_success(
                    ctx,
                    target,
                    state,
                    transport,
                    ws_sse_stream,
                    Vec::new(),
                ))
            }
            UpstreamWsOutcome::UpstreamError {
                status,
                body,
                headers,
            } => {
                state.audit.record_attempt_with_transport(
                    &ctx.model,
                    ProxyRequestTransport::Ws,
                    Some(status),
                    Some(summarize_error_body(&body)),
                );
                let disposition = self.apply_upstream_error_action(
                    ctx,
                    target,
                    state,
                    UpstreamTransportKind::Ws,
                    status,
                    "application/json; charset=utf-8".to_string(),
                    headers,
                    body,
                );
                WsAttemptOutcome::Handled(disposition)
            }
            UpstreamWsOutcome::FallbackToHttp {
                shun_relay_host, ..
            } => WsAttemptOutcome::FallbackToHttp(shun_relay_host),
        }
    }

    /// 执行单次 HTTP POST 转发及 5 类透明自愈重试循环。
    async fn execute_http_with_self_healing(
        &self,
        ctx: &DispatchContext<'_>,
        target: &mut AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        heal: &mut HttpSelfHealState,
    ) -> HttpAttemptOutcome {
        let ua = effective_user_agent(target.upstream, ctx.request_context.user_agent());

        loop {
            // 放在自愈循环内判定：避免 StreamRequired 自愈将 force_stream_collect 切为 true 重试时仍复用带 gzip 的 Client。
            let outbound_stream = ctx.stream || target.force_stream_collect;
            let client = match if outbound_stream {
                crate::http_client::proxied_streaming_client_for_url(&target.endpoint, &ua)
            } else {
                crate::http_client::proxied_client_for_url(&target.endpoint, &ua)
            } {
                Ok(c) => c,
                Err(err) => {
                    return HttpAttemptOutcome::Fatal(json_error_response(
                        500,
                        "http_client_error",
                        &err.to_string(),
                    ));
                }
            };
            let payload_bytes = match serde_json::to_vec(&target.outbound_body) {
                Ok(b) => b,
                Err(err) => {
                    return HttpAttemptOutcome::Fatal(json_error_response(
                        500,
                        "serialize_error",
                        &err.to_string(),
                    ));
                }
            };
            let mut builder = client
                .post(&target.endpoint)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream");
            if outbound_stream {
                builder = builder.header("accept-encoding", "identity");
            }
            builder = apply_outbound_headers(
                builder,
                target.upstream,
                target.outbound_proto,
                heal.anthropic_auth,
                target.is_passthrough,
                &ctx.request_context,
                &ctx.req.headers,
            );

            let http_resp =
                match tokio::time::timeout(ctx.idle_timeout, builder.body(payload_bytes).send())
                    .await
                {
                    Ok(Ok(resp)) => resp,
                    Ok(Err(err)) => return HttpAttemptOutcome::NetworkError(err.to_string()),
                    Err(_) => {
                        return HttpAttemptOutcome::NetworkError(format!(
                            "等待上游响应头超过空闲超时（{}s）",
                            ctx.idle_timeout.as_secs()
                        ));
                    }
                };

            let status = http_resp.status().as_u16();
            if (200..300).contains(&status) {
                return HttpAttemptOutcome::Success(http_resp);
            }

            let (resp_headers, content_type) = extract_http_response_meta(&http_resp);
            let err_bytes = match tokio::time::timeout(ctx.idle_timeout, http_resp.bytes()).await {
                Ok(Ok(b)) => b.to_vec(),
                _ => Vec::new(),
            };

            if self.try_self_heal_http_error(ctx, target, state, heal, status, &err_bytes) {
                continue;
            }

            return HttpAttemptOutcome::Error {
                status,
                content_type,
                resp_headers,
                err_bytes,
            };
        }
    }

    /// 命中已知可自愈的协议兼容错误时就地改写请求/鉴权策略并返回 `true` 触发同请求重试。
    fn try_self_heal_http_error(
        &self,
        ctx: &DispatchContext<'_>,
        target: &mut AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        heal: &mut HttpSelfHealState,
        status: u16,
        err_bytes: &[u8],
    ) -> bool {
        // 自愈 1：Anthropic 拒绝双鉴权头 -> 依次尝试单 x-api-key、单 Bearer，命中后记住。
        if target.outbound_proto == RelayProtocol::Anthropic
            && is_both_auth_refused(status, err_bytes)
        {
            let next_style = [
                AnthropicAuthStyle::ApiKeyOnly,
                AnthropicAuthStyle::BearerOnly,
            ]
            .into_iter()
            .find(|s| *s != heal.anthropic_auth && !heal.tried_auth_fallbacks.contains(s));
            if let Some(style) = next_style {
                heal.tried_auth_fallbacks.push(heal.anthropic_auth);
                heal.anthropic_auth = style;
                return true;
            }
        }

        // 自愈 2：Anthropic 400 报思考签名无效/不可修改 -> 按出错块位置单次剥离历史 thinking 块重试，保住前缀缓存。
        if target.outbound_proto == RelayProtocol::Anthropic
            && !heal.retried_strip_thinking
            && is_invalid_thinking_signature_error(status, err_bytes)
            && strip_anthropic_thinking_blocks(&mut target.outbound_body, err_bytes)
        {
            heal.retried_strip_thinking = true;
            return true;
        }

        // 自愈 2.5：部分 Anthropic 兼容网关拒绝 DeepSeek 带工具历史的 `reasoning_content` 缺失（即使已发 thinking）；
        // 仅当全部历史 assistant 消息均携带真实思考内容时，单次切换 Chat Completions 回放真实 `reasoning_content`，绝不伪造思考。
        if target.outbound_proto == RelayProtocol::Anthropic
            && !heal.retried_deepseek_chat
            && is_deepseek_thinking_tool_history_rejection(status, &target.outbound_body, err_bytes)
        {
            if state.cached_ir.is_none() {
                if let Ok(ir) = decode_inbound_ir(ctx.req.inbound_protocol, &ctx.req_json) {
                    state.cached_ir = Some(ir);
                }
            }
            if let Some(ir) = state.cached_ir.as_ref() {
                if let Some(chat_retry) = build_deepseek_chat_reasoning_replay_request(
                    ir,
                    &target.outbound_body,
                    ctx.stream || target.force_stream_collect,
                ) {
                    heal.retried_deepseek_chat = true;
                    target.outbound_proto = RelayProtocol::ChatCompletions;
                    target.endpoint = outbound_endpoint_url(
                        target.upstream,
                        RelayProtocol::ChatCompletions,
                        &ctx.model,
                        ctx.stream || target.force_stream_collect,
                    );
                    target.is_passthrough = ctx.req.inbound_protocol
                        == RelayProtocol::ChatCompletions
                        && !target.force_stream_collect;
                    target.outbound_body = chat_retry;
                    return true;
                }
            }
        }

        // 自愈 3：Anthropic 400 拒绝高档 `output_config.effort` -> 优先按错误文案取最高可用档位，否则逐档降级重试并记住上限。
        if target.outbound_proto == RelayProtocol::Anthropic
            && heal.effort_downgrades < 4
            && is_anthropic_effort_rejected_error(status, err_bytes)
        {
            if let Some(lower_eff) =
                step_down_anthropic_body_effort(&mut target.outbound_body, err_bytes)
            {
                heal.effort_downgrades += 1;
                self.remember_anthropic_max_effort(&target.upstream.id, &ctx.model, &lower_eff);
                return true;
            }
        }

        // 自愈 4：非流式请求被要求 `stream: true` -> 同请求内改走流式并聚合成单 JSON 返回。
        if !ctx.stream
            && !target.force_stream_collect
            && matches!(
                target.outbound_proto,
                RelayProtocol::Responses
                    | RelayProtocol::ChatCompletions
                    | RelayProtocol::Anthropic
            )
            && is_stream_required_error(status, err_bytes)
        {
            target.force_stream_collect = true;
            self.mark_stream_only_relay(&target.upstream.id, target.outbound_proto);
            if let Some(obj) = target.outbound_body.as_object_mut() {
                obj.insert("stream".to_string(), Value::Bool(true));
            }
            return true;
        }

        // 自愈 5：Chat 400 要求互换 max_tokens / max_completion_tokens。
        if target.outbound_proto == RelayProtocol::ChatCompletions && !heal.retried_token_swap {
            if let Some(swap) = detect_chat_token_field_swap(status, err_bytes) {
                heal.retried_token_swap = true;
                apply_chat_token_field_swap(&mut target.outbound_body, swap);
                self.remember_chat_token_field(&target.upstream.id, swap);
                return true;
            }
        }

        false
    }

    /// 统一处理 WS 与 HTTP 上游非 2xx 错误分类、`unfit` 标记、failover 推进与日志回写。
    #[allow(clippy::too_many_arguments)]
    fn apply_upstream_error_action(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        transport: UpstreamTransportKind,
        status: u16,
        content_type: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> AttemptDisposition {
        let class = classify_upstream_error(status, &body);
        match handle_error_classification(
            self,
            target.upstream,
            &ctx.model,
            target.outbound_proto,
            class,
            ctx.is_aggregate,
            target.has_more_protocols_on_member,
        ) {
            ErrorAction::ReturnImmediately => {
                self.log_buffered_error_outcome(
                    ctx,
                    state,
                    target.upstream,
                    &target.endpoint,
                    target.outbound_proto,
                    target.is_passthrough,
                    transport,
                    status,
                    &body,
                );
                fill_dispatch_track(
                    state.dispatch_track.as_deref_mut(),
                    target.upstream,
                    &target.endpoint,
                    target.outbound_proto,
                    target.is_passthrough,
                    transport,
                    state.fallback_count,
                    None,
                );
                AttemptDisposition::Respond(GatewayResponse::Buffered {
                    status,
                    content_type,
                    headers,
                    body: Bytes::from(body),
                })
            }
            ErrorAction::TryNextProtocol => {
                state.record_last_failure(target, transport, status, content_type, headers, body);
                AttemptDisposition::TryNextProtocol
            }
            ErrorAction::TryNextMember { advance_failover } => {
                if ctx.is_aggregate && advance_failover && ctx.allow_failover_advance {
                    record_relay_request_failure_for(ctx.settings, &target.upstream.id);
                }
                state.record_last_failure(target, transport, status, content_type, headers, body);
                AttemptDisposition::TryNextMember
            }
        }
    }

    fn handle_http_network_failure(
        &self,
        ctx: &DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        err: &str,
    ) -> AttemptDisposition {
        // 单渠道网络不可达时直接跳出当前成员循环避免重复空等；聚合渠道切往下一成员。
        self.record_synthetic_status_failure(
            ctx,
            target,
            state,
            SyntheticFailureSpec {
                observed_status: None,
                synthetic_status: 502,
                error_code: "upstream_network_error",
                message: format!("连接上游失败：{err}"),
                non_aggregate_disposition: AttemptDisposition::StopCurrentMember,
            },
        )
    }

    /// 仅在 HTTP 响应真实通过 HTML/空流/首帧错误预检确认可用后再提交鉴权记忆与 WS 宿主冷却，
    /// 避免假 `200` 错误响应污染后续鉴权头缓存或误封健康 WS 宿主 6 小时。
    fn commit_http_transport_learning(
        &self,
        target: &AttemptTarget<'_>,
        heal: &HttpSelfHealState,
        ws_shun_host_on_http_ok: &mut Option<String>,
    ) {
        if target.outbound_proto == RelayProtocol::Anthropic
            && !heal.tried_auth_fallbacks.is_empty()
        {
            self.remember_anthropic_auth(&target.upstream.id, heal.anthropic_auth);
        }
        if let Some(shun_host) = ws_shun_host_on_http_ok.take() {
            self.upstream_ws.mark_relay_shunned(&shun_host);
        }
    }

    fn handle_prelude_upstream_error(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &mut AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        heal: &mut HttpSelfHealState,
        err: PreludeUpstreamError,
    ) -> SuccessResponseOutcome {
        if self.try_self_heal_http_error(ctx, target, state, heal, err.status, &err.body) {
            return SuccessResponseOutcome::RetrySelfHealed;
        }
        state.audit.record_attempt(
            &ctx.model,
            Some(err.status),
            Some(summarize_error_body(&err.body)),
        );
        SuccessResponseOutcome::Done(self.apply_upstream_error_action(
            ctx,
            target,
            state,
            UpstreamTransportKind::Http,
            err.status,
            "application/json; charset=utf-8".to_string(),
            err.headers,
            err.body,
        ))
    }

    /// 阶段 7：分流处理 HTTP 2xx 响应（HTML 假成功拦截、透明流收集、流式首帧预检转发、非流式 JSON）。
    async fn handle_http_success_response(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &mut AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        heal: &mut HttpSelfHealState,
        ws_shun_host_on_http_ok: &mut Option<String>,
        http_resp: reqwest::Response,
    ) -> SuccessResponseOutcome {
        let status = http_resp.status().as_u16();
        let (resp_headers, content_type) = extract_http_response_meta(&http_resp);

        // 2xx HTML 假成功页（含 Cloudflare/WAF 拦截页）：当作 502 临时故障，不污染 30 分钟 unfit！
        if content_type.to_ascii_lowercase().contains("text/html") {
            let _ = http_resp.bytes().await;
            return SuccessResponseOutcome::Done(self.record_synthetic_bad_gateway_failure(
                ctx,
                target,
                state,
                status,
                "invalid_upstream_html",
                "上游返回了 HTML 页面而非模型接口响应".to_string(),
            ));
        }

        let http = HttpSuccessResponse {
            resp: http_resp,
            status,
            content_type,
            headers: resp_headers,
        };

        // 若是非流式调用因 StreamRequired 走透明流收集：读取全部 SSE 并拼装为目标协议的单条 JSON 响应。
        if target.force_stream_collect {
            let disp = self
                .handle_buffered_http_response(
                    ctx,
                    target,
                    state,
                    http,
                    BufferedHttpResponseSpec {
                        read_label: "流式响应",
                        invalid_html_message: "上游返回了空响应或 HTML 页面而非模型响应",
                        always_collect_sse_or_json: true,
                    },
                )
                .await;
            if matches!(
                disp,
                AttemptDisposition::Respond(GatewayResponse::Buffered {
                    status: 200..300,
                    ..
                })
            ) {
                self.commit_http_transport_learning(target, heal, ws_shun_host_on_http_ok);
            }
            return SuccessResponseOutcome::Done(disp);
        }

        // 仅在客户端显式要求流式响应时走流式转发；若客户端请求非流式（含内部压缩强制 stream: false）
        // 但上游无视参数返回 `200 text/event-stream`，则落入下方非流式读取分支并聚合成目标协议单 JSON。
        if ctx.stream {
            return self
                .handle_streaming_http_response(
                    ctx,
                    target,
                    state,
                    heal,
                    ws_shun_host_on_http_ok,
                    http,
                )
                .await;
        }

        let disp = self
            .handle_buffered_http_response(
                ctx,
                target,
                state,
                http,
                BufferedHttpResponseSpec {
                    read_label: "响应体",
                    invalid_html_message: "上游返回了空响应或 HTML 页面而非 JSON 响应",
                    always_collect_sse_or_json: false,
                },
            )
            .await;
        if matches!(
            disp,
            AttemptDisposition::Respond(GatewayResponse::Buffered {
                status: 200..300,
                ..
            })
        ) {
            self.commit_http_transport_learning(target, heal, ws_shun_host_on_http_ok);
        }
        SuccessResponseOutcome::Done(disp)
    }

    async fn handle_buffered_http_response(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        http: HttpSuccessResponse,
        spec: BufferedHttpResponseSpec,
    ) -> AttemptDisposition {
        let raw_bytes =
            match read_http_body_with_timeout(http.resp, ctx.idle_timeout, spec.read_label).await {
                Ok(bytes) => bytes,
                Err(resp) => return AttemptDisposition::Respond(resp),
            };
        if raw_bytes.is_empty() || looks_like_html(&raw_bytes) {
            return self.record_synthetic_bad_gateway_failure(
                ctx,
                target,
                state,
                http.status,
                "invalid_upstream_html",
                spec.invalid_html_message.to_string(),
            );
        }
        let body_is_sse = looks_like_sse(&raw_bytes);
        let decode_mode = if spec.always_collect_sse_or_json
            || body_is_sse
            || http
                .content_type
                .to_ascii_lowercase()
                .contains("text/event-stream")
        {
            BufferedDecodeMode::CollectSseOrJson
        } else {
            BufferedDecodeMode::NonStreaming
        };
        let final_bytes = match decode_buffered_outbound_body(ctx, target, &raw_bytes, decode_mode)
        {
            Ok(bytes) => bytes,
            Err(resp) => return AttemptDisposition::Respond(resp),
        };
        // R27-Q2a 统一口径：所有非流式/聚合缓冲分支均在响应翻译成功后再记录 CacheResponseObserver，避免 502 污染缓存观测。
        self.finish_buffered_attempt(
            ctx,
            target,
            state,
            http.status,
            http.headers,
            final_bytes,
            &raw_bytes,
            body_is_sse,
        )
    }

    async fn handle_streaming_http_response(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &mut AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        heal: &mut HttpSelfHealState,
        ws_shun_host_on_http_ok: &mut Option<String>,
        http: HttpSuccessResponse,
    ) -> SuccessResponseOutcome {
        let HttpSuccessResponse {
            resp: http_resp,
            status,
            content_type,
            headers: resp_headers,
        } = http;
        // 预读首块嗅探（受空闲超时保护）：拦截未标 text/html 的 HTML 假 200 / 空流，避免发出假 200 后才出错。
        let mut raw_stream = http_resp.bytes_stream();
        let first_chunk: Result<Option<Bytes>, StreamCollectError> = loop {
            match tokio::time::timeout(ctx.idle_timeout, raw_stream.next()).await {
                Ok(Some(Ok(chunk))) if chunk.is_empty() => continue,
                Ok(Some(Ok(chunk))) => break Ok(Some(chunk)),
                Ok(Some(Err(err))) => break Err(StreamCollectError::Read(err.to_string())),
                Ok(None) => break Ok(None),
                Err(_) => break Err(StreamCollectError::Timeout(ctx.idle_timeout)),
            }
        };
        let first_bytes = match first_chunk {
            Ok(Some(chunk)) => chunk,
            Ok(None) => {
                return SuccessResponseOutcome::Done(self.record_synthetic_bad_gateway_failure(
                    ctx,
                    target,
                    state,
                    status,
                    "empty_upstream_stream",
                    "上游返回了空的流式响应".to_string(),
                ));
            }
            Err(StreamCollectError::Read(err)) => {
                return SuccessResponseOutcome::Done(self.record_synthetic_bad_gateway_failure(
                    ctx,
                    target,
                    state,
                    status,
                    "upstream_read_error",
                    format!("读取上游流首包失败：{err}"),
                ));
            }
            Err(StreamCollectError::Timeout(timeout)) => {
                return SuccessResponseOutcome::Done(self.record_synthetic_timeout_failure(
                    ctx,
                    target,
                    state,
                    status,
                    format!("等待上游流首包超过空闲超时（{}s）", timeout.as_secs()),
                ));
            }
        };

        if looks_like_html(&first_bytes) {
            return SuccessResponseOutcome::Done(self.record_synthetic_bad_gateway_failure(
                ctx,
                target,
                state,
                status,
                "invalid_upstream_html",
                "上游返回了 HTML 页面而非 SSE 模型流".to_string(),
            ));
        }

        // 上游无视 stream: true 直接返回了完整 JSON（非 SSE）：
        // 先检查是否为 200 application/json 假成功错误体并转入自愈/failover，确认正常再转为单响应返回。
        let ct_is_json = content_type
            .to_ascii_lowercase()
            .contains("application/json");
        if ct_is_json && !looks_like_sse(&first_bytes) {
            let full =
                match collect_stream_body_with_timeout(first_bytes, raw_stream, ctx.idle_timeout)
                    .await
                {
                    Ok(bytes) => bytes,
                    Err(StreamCollectError::Read(err)) => {
                        return SuccessResponseOutcome::Done(
                            self.record_synthetic_bad_gateway_failure(
                                ctx,
                                target,
                                state,
                                status,
                                "upstream_read_error",
                                format!("读取上游响应体失败：{err}"),
                            ),
                        );
                    }
                    Err(StreamCollectError::Timeout(timeout)) => {
                        return SuccessResponseOutcome::Done(
                            self.record_synthetic_timeout_failure(
                                ctx,
                                target,
                                state,
                                status,
                                format!("读取上游响应体超过空闲超时（{}s）", timeout.as_secs()),
                            ),
                        );
                    }
                };
            if let Some(json_err) =
                detect_buffered_json_error(target.outbound_proto, &full, &resp_headers)
            {
                return self.handle_prelude_upstream_error(ctx, target, state, heal, json_err);
            }
            let final_bytes = match decode_buffered_outbound_body(
                ctx,
                target,
                &full,
                BufferedDecodeMode::NonStreaming,
            ) {
                Ok(bytes) => bytes,
                Err(resp) => {
                    return SuccessResponseOutcome::Done(AttemptDisposition::Respond(resp));
                }
            };
            self.commit_http_transport_learning(target, heal, ws_shun_host_on_http_ok);
            return SuccessResponseOutcome::Done(self.finish_buffered_attempt(
                ctx,
                target,
                state,
                status,
                resp_headers,
                final_bytes,
                &full,
                false,
            ));
        }

        // 有界首帧 SSE 错误探针（最多累计读取 16 KiB，遇首个有效内容/终态立即无损放行）：
        // 在产出任何模型内容前拦截 HTTP 200 SSE 错误帧并转入既有自愈与聚合 failover 管线。
        let buffered_chunks = match probe_http_stream_prelude(
            first_bytes,
            &mut raw_stream,
            target.outbound_proto,
            &resp_headers,
            ctx.idle_timeout,
        )
        .await
        {
            StreamPreludeOutcome::Ready { buffered_chunks } => buffered_chunks,
            StreamPreludeOutcome::UpstreamError(err) => {
                return self.handle_prelude_upstream_error(ctx, target, state, heal, err);
            }
            StreamPreludeOutcome::PrematureEof { empty } => {
                let (code, message) = if empty {
                    ("empty_upstream_stream", "上游返回了空的流式响应")
                } else {
                    (
                        "incomplete_upstream_stream",
                        "上游流在产出有效内容前意外中断",
                    )
                };
                return SuccessResponseOutcome::Done(self.record_synthetic_bad_gateway_failure(
                    ctx,
                    target,
                    state,
                    status,
                    code,
                    message.to_string(),
                ));
            }
            StreamPreludeOutcome::ReadError(err) => {
                return SuccessResponseOutcome::Done(self.record_synthetic_bad_gateway_failure(
                    ctx,
                    target,
                    state,
                    status,
                    "upstream_read_error",
                    format!("读取上游流首包失败：{err}"),
                ));
            }
            StreamPreludeOutcome::Timeout => {
                return SuccessResponseOutcome::Done(self.record_synthetic_timeout_failure(
                    ctx,
                    target,
                    state,
                    status,
                    format!(
                        "等待上游流首包超过空闲超时（{}s）",
                        ctx.idle_timeout.as_secs()
                    ),
                ));
            }
        };

        self.commit_http_transport_learning(target, heal, ws_shun_host_on_http_ok);
        // 不在首包到达时提前记录 RotationEvent::Success，延后至流观测到合法协议终态且无错误后再提交。
        state.audit.record_attempt(&ctx.model, Some(status), None);
        let prepended = futures_util::stream::iter(buffered_chunks.into_iter().map(Ok))
            .chain(raw_stream.map(|item| item.map_err(|e| anyhow::anyhow!("读取上游流失败：{e}"))));
        SuccessResponseOutcome::Done(self.finalize_streaming_success(
            ctx,
            target,
            state,
            UpstreamTransportKind::Http,
            Box::pin(prepended),
            resp_headers,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_buffered_attempt(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        status: u16,
        resp_headers: Vec<(String, String)>,
        final_bytes: Vec<u8>,
        raw_bytes: &[u8],
        is_sse: bool,
    ) -> AttemptDisposition {
        if !ctx.is_internal_compaction {
            if let Some(mut obs) = CacheResponseObserver::new(
                target.upstream,
                target.outbound_proto,
                &target.endpoint,
                &ctx.req_json,
                &target.outbound_body,
                &ctx.request_context,
                is_sse,
                ctx.started_at,
            ) {
                obs.observe_bytes(raw_bytes);
                obs.finish();
            }
        }
        AttemptDisposition::Respond(self.finish_buffered_success(
            ctx.settings,
            ctx.is_aggregate && ctx.allow_failover_advance,
            ctx.should_log,
            &ctx.req_id,
            ctx.timestamp_ms,
            ctx.started_at,
            &ctx.req,
            &ctx.metadata,
            &ctx.model,
            target.upstream,
            &target.endpoint,
            target.outbound_proto,
            target.is_passthrough,
            state.fallback_count,
            status,
            resp_headers,
            final_bytes,
            raw_bytes,
            std::mem::take(&mut state.audit),
            std::mem::take(&mut ctx.request_body_text),
            state.dispatch_track.take(),
        ))
    }

    fn finalize_streaming_success(
        &self,
        ctx: &mut DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        transport: UpstreamTransportKind,
        byte_stream: std::pin::Pin<
            Box<dyn futures_util::Stream<Item = Result<Bytes, anyhow::Error>> + Send>,
        >,
        resp_headers: Vec<(String, String)>,
    ) -> AttemptDisposition {
        let cache_observer = (!ctx.is_internal_compaction)
            .then(|| {
                CacheResponseObserver::new(
                    target.upstream,
                    target.outbound_proto,
                    &target.endpoint,
                    &ctx.req_json,
                    &target.outbound_body,
                    &ctx.request_context,
                    true,
                    ctx.started_at,
                )
            })
            .flatten();
        let rotation =
            ctx.settings
                .active_aggregate_relay_profile()
                .map(|agg| StreamRotationContext {
                    aggregate_id: agg.id,
                    relay_id: target.upstream.id.clone(),
                    allow_failover_advance: ctx.allow_failover_advance,
                });
        let log_ctx = StreamLogContext::from_dispatch(
            ctx.should_log,
            ctx.req_id.clone(),
            ctx.timestamp_ms,
            ctx.started_at,
            &ctx.req,
            ctx.metadata.clone(),
            ctx.model.clone(),
            target.upstream,
            &target.endpoint,
            target.outbound_proto,
            target.is_passthrough,
            transport,
            state.fallback_count,
            ctx.request_bytes_len,
            std::mem::take(&mut ctx.request_body_text),
            std::mem::take(&mut state.audit),
            cache_observer,
            rotation,
        );
        fill_dispatch_track(
            state.dispatch_track.as_deref_mut(),
            target.upstream,
            &target.endpoint,
            target.outbound_proto,
            target.is_passthrough,
            transport,
            state.fallback_count,
            None,
        );
        AttemptDisposition::Respond(build_streaming_gateway_response(
            byte_stream,
            resp_headers,
            ctx.req.inbound_protocol,
            target.outbound_proto,
            target.is_passthrough,
            target.codec_ctx.clone(),
            ctx.idle_timeout,
            log_ctx,
        ))
    }

    /// 统一记录 2xx 假成功 HTML / 空流 / 首包读取异常对应的 502 临时故障（不污染 30 分钟 `unfit`）。
    fn record_synthetic_bad_gateway_failure(
        &self,
        ctx: &DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        observed_status: u16,
        error_code: &str,
        message: String,
    ) -> AttemptDisposition {
        self.record_synthetic_status_failure(
            ctx,
            target,
            state,
            SyntheticFailureSpec {
                observed_status: Some(observed_status),
                synthetic_status: 502,
                error_code,
                message,
                non_aggregate_disposition: AttemptDisposition::TryNextProtocol,
            },
        )
    }

    /// 统一记录流式首包/响应体读取空闲超时对应的 504 临时故障。
    fn record_synthetic_timeout_failure(
        &self,
        ctx: &DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        observed_status: u16,
        message: String,
    ) -> AttemptDisposition {
        self.record_synthetic_status_failure(
            ctx,
            target,
            state,
            SyntheticFailureSpec {
                observed_status: Some(observed_status),
                synthetic_status: 504,
                error_code: "upstream_timeout",
                message,
                non_aggregate_disposition: AttemptDisposition::TryNextProtocol,
            },
        )
    }

    fn record_synthetic_status_failure(
        &self,
        ctx: &DispatchContext<'_>,
        target: &AttemptTarget<'_>,
        state: &mut DispatchState<'_>,
        spec: SyntheticFailureSpec<'_>,
    ) -> AttemptDisposition {
        state
            .audit
            .record_attempt(&ctx.model, spec.observed_status, Some(spec.message.clone()));
        let body = serde_json::to_vec(&json!({
            "error": {"code": spec.error_code, "message": spec.message}
        }))
        .unwrap_or_default();
        state.record_last_failure(
            target,
            UpstreamTransportKind::Http,
            spec.synthetic_status,
            "application/json; charset=utf-8".to_string(),
            Vec::new(),
            body,
        );
        if ctx.is_aggregate {
            if ctx.allow_failover_advance {
                record_relay_request_failure_for(ctx.settings, &target.upstream.id);
            }
            return AttemptDisposition::TryNextMember;
        }
        spec.non_aggregate_disposition
    }

    #[allow(clippy::too_many_arguments)]
    fn log_buffered_error_outcome(
        &self,
        ctx: &mut DispatchContext<'_>,
        state: &mut DispatchState<'_>,
        upstream: &RelayProfile,
        endpoint: &str,
        outbound_proto: RelayProtocol,
        passthrough: bool,
        upstream_transport: UpstreamTransportKind,
        status: u16,
        body: &[u8],
    ) {
        if !ctx.should_log {
            return;
        }
        self.log_buffered_outcome(
            &ctx.req_id,
            ctx.timestamp_ms,
            ctx.started_at,
            &ctx.req,
            &ctx.metadata,
            upstream,
            endpoint,
            outbound_proto,
            passthrough,
            upstream_transport,
            state.fallback_count,
            status,
            body,
            Some(summarize_error_body(body)),
            std::mem::take(&mut state.audit),
            std::mem::take(&mut ctx.request_body_text),
        );
    }

    fn finalize_all_attempts_failed(
        &self,
        ctx: &mut DispatchContext<'_>,
        state: &mut DispatchState<'_>,
    ) -> GatewayResponse {
        if let Some(fail) = state.last_failure.take() {
            self.log_buffered_error_outcome(
                ctx,
                state,
                &fail.upstream,
                &fail.endpoint,
                fail.outbound_proto,
                fail.passthrough,
                fail.upstream_transport,
                fail.status,
                &fail.body,
            );
            fill_dispatch_track(
                state.dispatch_track.as_deref_mut(),
                &fail.upstream,
                &fail.endpoint,
                fail.outbound_proto,
                fail.passthrough,
                fail.upstream_transport,
                state.fallback_count,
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
}

#[derive(Debug, PartialEq, Eq)]
enum StreamCollectError {
    Read(String),
    Timeout(Duration),
}

/// 将已读取首块的非流式 JSON 响应流完整收集至 EOF：
/// 严禁吞掉中途读流 `Err` 或空闲 `timeout` 后返回截断 200 响应，必须显式返回错误供上层映射 502 / 504。
async fn collect_stream_body_with_timeout<S, E>(
    first_bytes: Bytes,
    raw_stream: S,
    idle_timeout: Duration,
) -> Result<Vec<u8>, StreamCollectError>
where
    S: futures_util::Stream<Item = Result<Bytes, E>>,
    E: std::fmt::Display,
{
    let mut raw_stream = std::pin::pin!(raw_stream);
    let mut full = first_bytes.to_vec();
    loop {
        match tokio::time::timeout(idle_timeout, raw_stream.next()).await {
            Ok(Some(Ok(next_chunk))) => {
                full.extend_from_slice(&next_chunk);
            }
            Ok(Some(Err(err))) => {
                return Err(StreamCollectError::Read(err.to_string()));
            }
            Ok(None) => return Ok(full),
            Err(_) => return Err(StreamCollectError::Timeout(idle_timeout)),
        }
    }
}

#[cfg(test)]
mod collect_stream_tests {
    use super::*;

    #[tokio::test]
    async fn collect_stream_body_returns_full_bytes_on_clean_eof() {
        let stream = futures_util::stream::iter(vec![
            Ok::<Bytes, &'static str>(Bytes::from_static(b"\"ok\":")),
            Ok(Bytes::from_static(b"true}")),
        ]);
        let collected = collect_stream_body_with_timeout(
            Bytes::from_static(b"{"),
            stream,
            Duration::from_secs(1),
        )
        .await
        .expect("clean EOF should succeed");
        assert_eq!(collected, br#"{"ok":true}"#);
    }

    #[tokio::test]
    async fn collect_stream_body_surfaces_mid_stream_read_error() {
        let stream = futures_util::stream::iter(vec![
            Ok::<Bytes, &'static str>(Bytes::from_static(b"\"part\":1")),
            Err("connection reset"),
        ]);
        let err = collect_stream_body_with_timeout(
            Bytes::from_static(b"{"),
            stream,
            Duration::from_secs(1),
        )
        .await
        .expect_err("mid-stream error must not return truncated 200 body");
        assert_eq!(
            err,
            StreamCollectError::Read("connection reset".to_string())
        );
    }

    #[tokio::test]
    async fn collect_stream_body_surfaces_idle_timeout() {
        let stream = futures_util::stream::pending::<Result<Bytes, &'static str>>();
        let timeout = Duration::from_millis(30);
        let err = collect_stream_body_with_timeout(Bytes::from_static(b"{"), stream, timeout)
            .await
            .expect_err("idle timeout must return 504 error instead of truncated body");
        assert_eq!(err, StreamCollectError::Timeout(timeout));
    }

    #[tokio::test]
    async fn handle_buffered_http_response_preserves_labels_html_errors_and_decode_modes() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::settings::SettingsStore::new(dir.path().join("settings.json"));
        let gateway = Gateway::with_config(
            store,
            crate::gateway::upstream_ws::UpstreamWsConfig::default(),
            false,
        );
        let settings = BackendSettings::default();
        let upstream = RelayProfile::default();
        let make_ctx = |idle_timeout: Duration| DispatchContext {
            settings: &settings,
            req: InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".into(),
                path: "/v1/responses".into(),
                headers: axum::http::HeaderMap::new(),
                body: Bytes::new(),
                remote_addr: None,
                transport: ProxyRequestTransport::Http,
            },
            req_json: json!({}),
            request_context: RequestContext::from_headers(axum::http::HeaderMap::new()),
            metadata: extract_request_metadata_with_context(
                None,
                &RequestContext::from_headers(axum::http::HeaderMap::new()),
            ),
            model: "gpt-5.4".into(),
            stream: false,
            has_synthetic_compaction: false,
            has_beta_query: false,
            is_aggregate: false,
            is_internal_compaction: true,
            allow_failover_advance: true,
            should_log: false,
            req_id: "req_buf".into(),
            timestamp_ms: 0,
            started_at: Instant::now(),
            request_bytes_len: 2,
            request_body_text: String::new(),
            idle_timeout,
        };
        let target = AttemptTarget {
            upstream: &upstream,
            outbound_proto: RelayProtocol::Responses,
            endpoint: "https://relay.example/v1/responses".into(),
            is_passthrough: true,
            force_stream_collect: false,
            outbound_body: json!({}),
            codec_ctx: ProtocolCodecContext::default(),
            has_more_protocols_on_member: false,
        };
        let make_state = || DispatchState {
            audit: ProxyRequestAudit::default(),
            cached_ir: None,
            fallback_count: 0,
            last_failure: None,
            dispatch_track: None,
        };
        let make_response = |body: &'static str, content_type: &str| HttpSuccessResponse {
            resp: reqwest::Response::from(
                axum::http::Response::builder()
                    .status(200)
                    .body(body)
                    .unwrap(),
            ),
            status: 200,
            content_type: content_type.into(),
            headers: Vec::new(),
        };

        // 1. 空响应/HTML 拦截文案差异
        for (always_collect, label, html_msg, body) in [
            (
                true,
                "流式响应",
                "上游返回了空响应或 HTML 页面而非模型响应",
                "<html>blocked</html>",
            ),
            (
                false,
                "响应体",
                "上游返回了空响应或 HTML 页面而非 JSON 响应",
                "",
            ),
        ] {
            let mut ctx = make_ctx(Duration::from_secs(1));
            let mut state = make_state();
            let disp = gateway
                .handle_buffered_http_response(
                    &mut ctx,
                    &target,
                    &mut state,
                    make_response(body, "application/json"),
                    BufferedHttpResponseSpec {
                        read_label: label,
                        invalid_html_message: html_msg,
                        always_collect_sse_or_json: always_collect,
                    },
                )
                .await;
            assert!(matches!(disp, AttemptDisposition::TryNextProtocol));
            let failure_json: Value =
                serde_json::from_slice(&state.last_failure.expect("last_failure").body).unwrap();
            assert_eq!(failure_json["error"]["code"], "invalid_upstream_html");
            assert_eq!(failure_json["error"]["message"], html_msg);
        }

        // 2. always_collect_sse_or_json=false 时 passthrough JSON 直通，true 时走 CollectSseOrJson（对非 JSON 报流式响应聚合失败）
        for (always_collect, content_type, body, expected_status, expected_substr) in [
            (
                false,
                "application/json",
                r#"{"ok":true}"#,
                200,
                r#"{"ok":true}"#,
            ),
            (
                true,
                "application/json",
                "not-json-or-sse",
                502,
                "流式响应聚合失败",
            ),
            (
                false,
                "text/event-stream; charset=utf-8",
                "not-json-or-sse",
                502,
                "流式响应聚合失败",
            ),
        ] {
            let mut ctx = make_ctx(Duration::from_secs(1));
            let mut state = make_state();
            let disp = gateway
                .handle_buffered_http_response(
                    &mut ctx,
                    &target,
                    &mut state,
                    make_response(body, content_type),
                    BufferedHttpResponseSpec {
                        read_label: if always_collect {
                            "流式响应"
                        } else {
                            "响应体"
                        },
                        invalid_html_message: "unused",
                        always_collect_sse_or_json: always_collect,
                    },
                )
                .await;
            match disp {
                AttemptDisposition::Respond(GatewayResponse::Buffered { status, body, .. }) => {
                    assert_eq!(status, expected_status);
                    let text = String::from_utf8_lossy(&body);
                    assert!(
                        text.contains(expected_substr),
                        "expected {expected_substr} in {text}"
                    );
                }
                _ => panic!("expected Buffered response"),
            }
        }
    }

    async fn spawn_local_mock_http_server(
        router: axum::Router,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), handle)
    }

    fn make_failover_settings(
        agg_id: &str,
        primary_origin: &str,
        backup_origin: &str,
        proto: RelayProtocol,
    ) -> BackendSettings {
        super::super::tests::test_failover_settings_with_origins(
            agg_id,
            primary_origin,
            backup_origin,
            Some(proto),
        )
    }

    fn make_test_gateway() -> (tempfile::TempDir, Arc<Gateway>) {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::settings::SettingsStore::new(dir.path().join("settings.json"));
        let gateway = Gateway::with_config(
            store,
            crate::gateway::upstream_ws::UpstreamWsConfig::default(),
            false,
        );
        (dir, gateway)
    }

    fn make_stream_request(
        inbound_protocol: RelayProtocol,
        path: &str,
        payload: Value,
    ) -> InboundGatewayRequest {
        InboundGatewayRequest {
            inbound_protocol,
            responses_operation: ResponsesRequestOperation::Create,
            is_count_tokens: false,
            method: "POST".into(),
            path: path.into(),
            headers: axum::http::HeaderMap::new(),
            body: Bytes::from(serde_json::to_vec(&payload).unwrap()),
            remote_addr: None,
            transport: ProxyRequestTransport::Http,
        }
    }

    fn make_anthropic_stream_request() -> InboundGatewayRequest {
        make_stream_request(
            RelayProtocol::Anthropic,
            "/v1/messages",
            json!({
                "model": "claude-sonnet-4-6",
                "max_tokens": 64,
                "stream": true,
                "messages": [{"role": "user", "content": "hi"}]
            }),
        )
    }

    fn assert_buffered_retry_after_error(
        resp: GatewayResponse,
        expected_status: u16,
        expected_retry_after: &str,
        expected_body_substr: &str,
    ) {
        let GatewayResponse::Buffered {
            status,
            headers,
            body,
            ..
        } = resp
        else {
            panic!("expected Buffered error response with status {expected_status}");
        };
        assert_eq!(status, expected_status);
        assert!(
            headers.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("retry-after") && v == expected_retry_after
            }),
            "期望保留 Retry-After={expected_retry_after}，实际 headers={headers:?}"
        );
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains(expected_body_substr),
            "期望 body 包含 {expected_body_substr}，实际 body={text}"
        );
    }

    async fn collect_gateway_stream_text(resp: GatewayResponse) -> (u16, String) {
        match resp {
            GatewayResponse::Stream {
                status, mut stream, ..
            } => {
                let mut buf = Vec::new();
                while let Some(chunk) = stream.next().await {
                    buf.extend_from_slice(&chunk.unwrap());
                }
                (status, String::from_utf8_lossy(&buf).to_string())
            }
            GatewayResponse::Buffered { status, body, .. } => {
                (status, String::from_utf8_lossy(&body).to_string())
            }
        }
    }

    #[tokio::test]
    async fn streaming_http_200_prelude_sse_error_fails_over_to_backup_member() {
        let _guard = super::super::tests::lock_gateway_global_test_state().await;
        use axum::http::StatusCode;
        use axum::routing::post;

        let release_tail = Arc::new(tokio::sync::Notify::new());
        let release_tail_srv = Arc::clone(&release_tail);

        let primary_router = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                let sse = concat!(
                    ": keep-alive\n\n",
                    "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let backup_router = axum::Router::new().route(
            "/v1/messages",
            post(move || {
                let release_tail_srv = Arc::clone(&release_tail_srv);
                async move {
                    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(8);
                    tokio::spawn(async move {
                        let head = concat!(
                            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_b\",\"model\":\"claude-sonnet-4-6\",\"content\":[]}}\n\n",
                            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hello from B\"}}\n\n"
                        );
                        let _ = tx.send(Ok(Bytes::from_static(head.as_bytes()))).await;
                        release_tail_srv.notified().await;
                        let tail = concat!(
                            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n",
                            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                        );
                        let _ = tx.send(Ok(Bytes::from_static(tail.as_bytes()))).await;
                    });
                    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
                        rx.recv().await.map(|item| (item, rx))
                    });
                    axum::http::Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "text/event-stream; charset=utf-8")
                        .body(axum::body::Body::from_stream(stream))
                        .unwrap()
                }
            }),
        );

        let (p_origin, p_task) = spawn_local_mock_http_server(primary_router).await;
        let (b_origin, b_task) = spawn_local_mock_http_server(backup_router).await;
        let settings = make_failover_settings(
            "agg-prelude-failover",
            &p_origin,
            &b_origin,
            RelayProtocol::Anthropic,
        );

        let (_dir, gateway) = make_test_gateway();
        let resp = gateway
            .dispatch_model_request(
                &settings,
                make_anthropic_stream_request(),
                None,
                RequestDispatchMode::Normal,
            )
            .await;
        let GatewayResponse::Stream {
            status, mut stream, ..
        } = resp
        else {
            panic!("主节点首帧报错 failover 到备节点 B 后应返回流式响应");
        };
        assert_eq!(status, 200);

        // 备节点首段有效内容必须零延迟推流到达（严禁缓冲整段流），且在终态到达前绝不能提前记 Success！
        let mut received = Vec::new();
        let first_piece = tokio::time::timeout(Duration::from_secs(3), stream.next())
            .await
            .expect("等待备节点首段流式数据超时（疑似过度缓冲）")
            .expect("流意外提前结束")
            .unwrap();
        received.extend_from_slice(&first_piece);
        let head_text = String::from_utf8_lossy(&received);
        assert!(
            head_text.contains("hello from B"),
            "备节点首段流应立即放行，实际：{head_text}"
        );
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings, "relay-a"),
            1,
            "主节点首帧错误必须记失败 +1"
        );
        assert_eq!(
            crate::relay_rotation::relay_member_success_count(&settings, "relay-b"),
            0,
            "备节点尚未发出 message_stop 终态，绝不能提前记录 RotationEvent::Success"
        );

        // 放行备节点终态帧并消费完毕：此时才提交 relay-b Success，且 relay-a 失败计数保持 1 不被清零。
        release_tail.notify_one();
        while let Some(chunk) = stream.next().await {
            received.extend_from_slice(&chunk.unwrap());
        }
        let full_text = String::from_utf8_lossy(&received);
        assert!(full_text.contains("message_stop"), "实际收到：{full_text}");

        for _ in 0..50 {
            if crate::relay_rotation::relay_member_success_count(&settings, "relay-b") == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            crate::relay_rotation::relay_member_success_count(&settings, "relay-b"),
            1,
            "备节点终态完成后必须提交 RotationEvent::Success"
        );
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings, "relay-a"),
            1,
            "备节点成功绝不能误清零主节点 relay-a 的失败计数"
        );
        assert_eq!(
            crate::relay_rotation::select_relay_for_probe(&settings)
                .unwrap()
                .id,
            "relay-b",
            "主节点首帧错误后聚合 failover 指针应切往 relay-b"
        );

        p_task.abort();
        b_task.abort();
    }

    #[tokio::test]
    async fn streaming_http_200_prelude_rate_limit_and_all_failed_preserve_retry_after() {
        let _guard = super::super::tests::lock_gateway_global_test_state().await;
        use axum::http::StatusCode;
        use axum::routing::post;

        // 1) 首帧 SSE 报 429 限流：按用户规则原样透传 429 与 Retry-After，不吞提示也不误切节点。
        let rate_limited_router = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                let sse = concat!(
                    ": ping\n\n",
                    "event: error\ndata: {\"type\":\"error\",\"status\":429,\"headers\":{\"retry-after\":\"17\"},\"error\":{\"type\":\"rate_limit_error\",\"message\":\"rate limited\"}}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let unused_backup = axum::Router::new().route(
            "/v1/messages",
            post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "should not be called") }),
        );
        let (p1, t1) = spawn_local_mock_http_server(rate_limited_router).await;
        let (b1, t2) = spawn_local_mock_http_server(unused_backup).await;
        let settings_429 =
            make_failover_settings("agg-prelude-429", &p1, &b1, RelayProtocol::Anthropic);

        let (_dir, gateway) = make_test_gateway();
        let resp_429 = gateway
            .dispatch_model_request(
                &settings_429,
                make_anthropic_stream_request(),
                None,
                RequestDispatchMode::Normal,
            )
            .await;
        assert_buffered_retry_after_error(resp_429, 429, "17", "rate limited");
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_429, "relay-a"),
            0
        );
        t1.abort();
        t2.abort();

        // 2) 全部候选渠道均在 200 SSE 首帧报 503：按 last_failure 返回最终 503 与 Retry-After，绝不返回假 200。
        let fail_a = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                let sse = "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"A overloaded\"}}\n\n";
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let fail_b = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                let sse = "event: error\ndata: {\"type\":\"error\",\"status\":503,\"error\":{\"type\":\"api_error\",\"message\":\"B unavailable\"}}\n\n";
                (
                    StatusCode::OK,
                    [
                        ("content-type", "text/event-stream; charset=utf-8"),
                        ("retry-after", "9"),
                    ],
                    sse,
                )
            }),
        );
        let (p2, t3) = spawn_local_mock_http_server(fail_a).await;
        let (b2, t4) = spawn_local_mock_http_server(fail_b).await;
        let settings_all =
            make_failover_settings("agg-prelude-all-fail", &p2, &b2, RelayProtocol::Anthropic);
        let resp_all = gateway
            .dispatch_model_request(
                &settings_all,
                make_anthropic_stream_request(),
                None,
                RequestDispatchMode::Normal,
            )
            .await;
        assert_buffered_retry_after_error(resp_all, 503, "9", "B unavailable");
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_all, "relay-a"),
            1
        );
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_all, "relay-b"),
            1
        );
        t3.abort();
        t4.abort();
    }

    #[tokio::test]
    async fn streaming_http_200_prelude_error_failover_covers_responses_and_chat_protocols() {
        let _guard = super::super::tests::lock_gateway_global_test_state().await;
        use axum::http::StatusCode;
        use axum::routing::post;

        let (_dir, gateway) = make_test_gateway();

        async fn assert_prelude_failover_case(
            gateway: &Arc<Gateway>,
            agg_id: &str,
            outbound_proto: RelayProtocol,
            primary: axum::Router,
            backup: axum::Router,
            req: InboundGatewayRequest,
            expected_substr: &str,
        ) -> BackendSettings {
            let (p_origin, p_task) = spawn_local_mock_http_server(primary).await;
            let (b_origin, b_task) = spawn_local_mock_http_server(backup).await;
            let settings = make_failover_settings(agg_id, &p_origin, &b_origin, outbound_proto);
            let resp = gateway
                .dispatch_model_request(&settings, req, None, RequestDispatchMode::Normal)
                .await;
            let (status, text) = collect_gateway_stream_text(resp).await;
            p_task.abort();
            b_task.abort();
            assert_eq!(status, 200, "{agg_id}: {text}");
            assert!(text.contains(expected_substr), "{agg_id}: 实际：{text}");
            assert_eq!(
                crate::relay_rotation::relay_member_failure_count(&settings, "relay-a"),
                1,
                "{agg_id}: 主节点失败计数应为 1"
            );
            settings
        }

        // 1) Responses 协议：节点 A 先发 response.created 再发 response.failed -> failover 到节点 B。
        let resp_a = axum::Router::new().route(
            "/v1/responses",
            post(|| async {
                let sse = concat!(
                    "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r_a\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
                    "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"id\":\"r_a\",\"status\":\"failed\",\"error\":{\"code\":\"server_error\",\"message\":\"upstream boom\"}}}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let resp_b = axum::Router::new().route(
            "/v1/responses",
            post(|| async {
                let sse = concat!(
                    "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r_b\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
                    "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"resp-ok\"}\n\n",
                    "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r_b\",\"status\":\"completed\",\"output\":[]}}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let _ = assert_prelude_failover_case(
            &gateway,
            "agg-resp-prelude",
            RelayProtocol::Responses,
            resp_a,
            resp_b,
            make_stream_request(
                RelayProtocol::Responses,
                "/v1/responses",
                json!({ "model": "gpt-5.4", "stream": true, "input": "hi" }),
            ),
            "resp-ok",
        )
        .await;

        // 2) Chat Completions 协议：节点 A 先发空 role delta 再发顶层 error -> failover 到节点 B。
        let chat_a = axum::Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                let sse = concat!(
                    "data: {\"id\":\"c_a\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n",
                    "data: {\"error\":{\"code\":503,\"message\":\"channel busy\"}}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let chat_b = axum::Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                let sse = concat!(
                    "data: {\"id\":\"c_b\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"chat-ok\"},\"finish_reason\":null}]}\n\n",
                    "data: {\"id\":\"c_b\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                    "data: [DONE]\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let _ = assert_prelude_failover_case(
            &gateway,
            "agg-chat-prelude",
            RelayProtocol::ChatCompletions,
            chat_a,
            chat_b,
            make_stream_request(
                RelayProtocol::ChatCompletions,
                "/v1/chat/completions",
                json!({
                    "model": "qwen-coder",
                    "stream": true,
                    "messages": [{"role": "user", "content": "hi"}]
                }),
            ),
            "chat-ok",
        )
        .await;

        // 3) Gemini 协议：节点 A 首帧顶层 error (503 UNAVAILABLE) -> failover 到节点 B（经跨协议 Chat 入站转 Gemini 出站）。
        let gem_a = axum::Router::new().route(
            "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
            post(|| async {
                let sse = "data: {\"error\":{\"code\":503,\"status\":\"UNAVAILABLE\",\"message\":\"gemini overloaded\"}}\n\n";
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let gem_b = axum::Router::new().route(
            "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
            post(|| async {
                let sse = concat!(
                    "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"gem-ok\"}]}}]}\n\n",
                    "data: {\"candidates\":[{\"finishReason\":\"STOP\"}]}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let _ = assert_prelude_failover_case(
            &gateway,
            "agg-gem-prelude",
            RelayProtocol::Gemini,
            gem_a,
            gem_b,
            make_stream_request(
                RelayProtocol::ChatCompletions,
                "/v1/chat/completions",
                json!({
                    "model": "gemini-2.5-flash",
                    "stream": true,
                    "messages": [{"role": "user", "content": "hi"}]
                }),
            ),
            "gem-ok",
        )
        .await;

        // 4) 流式请求收到 HTTP 200 + Content-Type: application/json 错误体 -> 拦截 failover，不误记主节点 Success！
        let json_err_a = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                (
                    StatusCode::OK,
                    [("content-type", "application/json; charset=utf-8")],
                    r#"{"type":"error","error":{"type":"overloaded_error","message":"json overloaded"}}"#,
                )
            }),
        );
        let ok_b = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                let sse = concat!(
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"json-err-backup-ok\"}}\n\n",
                    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let settings_json_err = assert_prelude_failover_case(
            &gateway,
            "agg-json-200-err",
            RelayProtocol::Anthropic,
            json_err_a,
            ok_b,
            make_anthropic_stream_request(),
            "json-err-backup-ok",
        )
        .await;
        assert_eq!(
            crate::relay_rotation::relay_member_success_count(&settings_json_err, "relay-a"),
            0
        );
    }

    #[tokio::test]
    async fn streaming_http_200_leading_sse_comments_before_multiline_bare_json_errors() {
        let _guard = super::super::tests::lock_gateway_global_test_state().await;
        use axum::http::StatusCode;
        use axum::routing::post;

        let (_dir, gateway) = make_test_gateway();

        // 1) 前导多条 SSE 注释心跳 + CRLF 空行 + 多行缩进裸 JSON 429 + Retry-After: 30 -> 透传 429 与 Retry-After，零扣分。
        let rl_primary = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                let body = concat!(
                    ": keep-alive\r\n\r\n",
                    ": ping\n\n",
                    "{\n  \"error\": {\n    \"type\": \"rate_limit_error\",\n    \"message\": \"comment bare 429\"\n  }\n}\n"
                );
                (
                    StatusCode::OK,
                    [
                        ("content-type", "text/event-stream; charset=utf-8"),
                        ("retry-after", "30"),
                    ],
                    body,
                )
            }),
        );
        let untouched_backup = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "must not failover on 429",
                )
            }),
        );
        let (p1, t1) = spawn_local_mock_http_server(rl_primary).await;
        let (b1, t2) = spawn_local_mock_http_server(untouched_backup).await;
        let settings_429 =
            make_failover_settings("agg-comment-bare-429", &p1, &b1, RelayProtocol::Anthropic);
        let resp_429 = gateway
            .dispatch_model_request(
                &settings_429,
                make_anthropic_stream_request(),
                None,
                RequestDispatchMode::Normal,
            )
            .await;
        assert_buffered_retry_after_error(resp_429, 429, "30", "comment bare 429");
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_429, "relay-a"),
            0,
            "前导注释后多行裸 JSON 429 绝不能扣分或推进 failover"
        );
        t1.abort();
        t2.abort();

        // 2) 前导 : keep-alive + 多行缩进裸 JSON 503 -> 主节点失败 +1 并无缝 failover 到备节点 B。
        let fail_primary = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                let body = concat!(
                    ": keep-alive\n\n",
                    "{\n  \"error\": {\n    \"type\": \"service_unavailable\",\n    \"message\": \"comment bare 503\"\n  }\n}\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    body,
                )
            }),
        );
        let ok_backup = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                let sse = concat!(
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"comment-503-backup-ok\"}}\n\n",
                    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream; charset=utf-8")],
                    sse,
                )
            }),
        );
        let (p2, t3) = spawn_local_mock_http_server(fail_primary).await;
        let (b2, t4) = spawn_local_mock_http_server(ok_backup).await;
        let settings_503 =
            make_failover_settings("agg-comment-bare-503", &p2, &b2, RelayProtocol::Anthropic);
        let resp_503 = gateway
            .dispatch_model_request(
                &settings_503,
                make_anthropic_stream_request(),
                None,
                RequestDispatchMode::Normal,
            )
            .await;
        let (status, text) = collect_gateway_stream_text(resp_503).await;
        t3.abort();
        t4.abort();
        assert_eq!(
            status, 200,
            "前导注释后多行裸 JSON 503 应 failover 到备节点：{text}"
        );
        assert!(text.contains("comment-503-backup-ok"), "实际：{text}");
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings_503, "relay-a"),
            1
        );
    }

    #[tokio::test]
    async fn independent_compaction_buffered_success_does_not_reset_primary_member_failures() {
        let _guard = super::super::tests::lock_gateway_global_test_state().await;
        use axum::http::StatusCode;
        use axum::routing::post;

        let ok_primary = axum::Router::new().route(
            "/v1/messages",
            post(|| async {
                (
                    StatusCode::OK,
                    [("content-type", "application/json; charset=utf-8")],
                    r#"{"id":"msg_compact","type":"message","role":"assistant","model":"claude-haiku-4-5","content":[{"type":"text","text":"summary"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}"#,
                )
            }),
        );
        let unused_backup = axum::Router::new().route(
            "/v1/messages",
            post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "unused backup") }),
        );
        let (p_origin, p_task) = spawn_local_mock_http_server(ok_primary).await;
        let (b_origin, b_task) = spawn_local_mock_http_server(unused_backup).await;
        let settings = make_failover_settings(
            "agg-compact-buffered-no-reset",
            &p_origin,
            &b_origin,
            RelayProtocol::Anthropic,
        );
        assert_eq!(
            crate::relay_rotation::select_relay_for_request(
                &settings,
                crate::relay_rotation::RotationContext::default(),
            )
            .unwrap()
            .id,
            "relay-a"
        );
        // 轮流各记 1 次失败使主指针回落到 relay-a 且 relay-a 保持 failure_count == 1。
        crate::relay_rotation::record_relay_request_failure_for(&settings, "relay-a");
        crate::relay_rotation::record_relay_request_failure_for(&settings, "relay-b");
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings, "relay-a"),
            1
        );

        let (_dir, gateway) = make_test_gateway();
        let req = make_stream_request(
            RelayProtocol::Anthropic,
            "/v1/messages",
            json!({
                "model": "claude-haiku-4-5",
                "max_tokens": 64,
                "stream": false,
                "messages": [{"role": "user", "content": "summarize"}]
            }),
        );
        let resp = gateway
            .dispatch_model_request(
                &settings,
                req,
                None,
                RequestDispatchMode::InternalCompaction {
                    uses_independent_model: true,
                    override_candidates: None,
                    skip_responses_for_relay_id: None,
                },
            )
            .await;
        p_task.abort();
        b_task.abort();
        let GatewayResponse::Buffered { status, .. } = resp else {
            panic!("非流式独立压缩请求应返回 Buffered 200");
        };
        assert_eq!(status, 200);
        assert_eq!(
            crate::relay_rotation::relay_member_failure_count(&settings, "relay-a"),
            1,
            "独立压缩模型非流式成功绝不能清零主聚合组节点失败计数"
        );
        assert_eq!(
            crate::relay_rotation::relay_member_success_count(&settings, "relay-a"),
            0,
            "独立压缩模型非流式成功绝不能递增主聚合组节点成功计数"
        );
    }
}
