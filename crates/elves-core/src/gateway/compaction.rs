//! 多协议代理网关的本地自定义上下文压缩执行器。
//!
//! 职责边界与用户约束：
//! - 非 GPT / 跨协议 Remote Compaction V2 无论 `layeredCompactionEnabled` 是否开启，均执行桥接摘要并封装
//!   `{"type":"compaction",...}`，防止 `compaction_trigger` 静默丢失；
//! - 原生 GPT Remote Compaction V2（出站为 Responses）保持直通，不使用独立压缩模型；仅当直通失败降级或故障转移到
//!   异协议时自动切入桥接摘要；
//! - 仅在 `layeredCompactionEnabled` 开启时拦截传统 Codex 压缩，并启用自定义提示词覆盖（留空回落内置默认提示词）、
//!   按模型家族选择独立压缩模型（`cacheMiss` / `default`）及 `20,000–64,000 token` 的 v3 尾部保留；
//! - 上游返回 HTTP 429 时立即终止并原样透传状态码、响应头（含 `Retry-After`）与正文，绝不回退重发；其他明确非 2xx
//!   上游错误在无可用回退时原样透传，不伪装成 `status: 200`；
//! - 流式入站（含下游 WebSocket）返回 `GatewayResponse::Stream`（含无缓存 SSE 头），始终还原客户端响应模型名，
//!   并在还原前向 `proxy_log` 采集真实上游响应模型、思考 token 与真实命中渠道/端点/failover 统计。

use std::sync::Arc;
use std::time::Instant;

use axum::body::Bytes;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::http::HeaderMap;

use crate::compaction_cache::{self, CacheProtocol};
use crate::gateway::detect::summarize_error_body;
use crate::gateway::upstream_ws::UpstreamTransportKind;
use crate::gateway::{
    DispatchTrack, Gateway, GatewayResponse, InboundGatewayRequest, RequestDispatchMode,
    json_error_response, outbound_endpoint_url, single_sse_stream_response,
};
use crate::layered_compaction::{
    self, CompactionAttempt, CompactionKind, CompactionOptions, CompactionRoute,
    CompactionValidationFailure,
};
use crate::model_capabilities::model_family;
use crate::protocol_proxy::UpstreamResponseProtocol;
use crate::proxy_log::{
    ProxyRequestAudit, ProxyRequestOutcome, RequestMetadata, UpstreamResponseModelObserver,
    extract_reasoning_tokens_from_response_body,
};
use crate::request_headers::{RequestContext, ResponsesRequestOperation};
use crate::settings::{BackendSettings, LayeredCompactionModelUsage, RelayProfile, RelayProtocol};

/// 写入 `ProxyRequestRecord` 的分层压缩与独立压缩模型审计字段。
#[derive(Debug, Clone, Default)]
pub(crate) struct CompactionLogMeta {
    pub independent_compaction_model: Option<String>,
    pub independent_compaction_usage: Option<LayeredCompactionModelUsage>,
    pub layered_compaction_triggered: bool,
    pub layered_compaction_retain_tokens: Option<u32>,
    pub layered_compaction_retained_items: Option<u32>,
    pub layered_compaction_retained_chars: Option<u32>,
    pub layered_compaction_before_response_body: Option<String>,
    /// 在 `restore_response_model` 之前采集的真实上游响应模型，避免日志被还原后的客户端模型覆盖。
    pub observed_upstream_response_model: Option<String>,
    pub observed_confirmed_response_model: Option<(String, String)>,
    pub observed_reasoning_tokens: Option<u64>,
    /// 压缩链路已预先采集真实上游观测值时置 true，禁止日志层对还原后的响应体二次观测。
    pub skip_response_model_reobserve: bool,
}

struct CompactionHttpError {
    status: u16,
    content_type: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

pub(crate) fn to_cache_protocol(proto: RelayProtocol) -> CacheProtocol {
    match proto {
        RelayProtocol::Responses => CacheProtocol::Responses,
        RelayProtocol::ChatCompletions => CacheProtocol::ChatCompletions,
        RelayProtocol::Anthropic => CacheProtocol::Anthropic,
        RelayProtocol::Gemini => CacheProtocol::Gemini,
    }
}

/// 展开 Responses 透传请求中的代理合成压缩载荷，同时将旧 v2 合成项转换为普通 assistant 消息。
pub(crate) fn normalize_responses_synthetic_compaction(body: &Value) -> Value {
    let mut expanded =
        layered_compaction::expand_synthetic_local_compaction_request_for_upstream(body);
    if let Some(input) = expanded.get_mut("input").and_then(Value::as_array_mut) {
        for item in input {
            if let Some(text) = layered_compaction::synthetic_remote_compaction_history_text(item) {
                *item = json!({
                    "type": "message",
                    "role": "assistant",
                    "content": [{
                        "type": "output_text",
                        "text": text,
                        "annotations": []
                    }]
                });
            }
        }
    }
    expanded
}

/// 判定当前 Responses 压缩请求是否应进入本地上下文压缩管线：
/// - 非 GPT 或非 Responses 首选路径的 Remote Compaction V2 无论 `layeredCompactionEnabled` 开关是否开启，
///   均必须进入桥接摘要并封装 `{"type":"compaction",...}`，防止 `compaction_trigger` 静默丢失；
/// - 仅在 `layeredCompactionEnabled` 开启时拦截传统 Legacy 压缩并启用自定义提示词、独立压缩模型与 v3 尾部保留。
pub(crate) fn resolve_local_compaction_kind(
    gateway: &Gateway,
    settings: &BackendSettings,
    candidates: &[RelayProfile],
    inbound_protocol: RelayProtocol,
    req_json: &Value,
    model: &str,
) -> Option<CompactionKind> {
    if inbound_protocol != RelayProtocol::Responses {
        return None;
    }
    if layered_compaction::is_remote_compaction_v2_request(Some(req_json)) {
        // 原生 Remote Compaction V2（GPT 模型且首候选上游首选出站为 Responses）保持官方直通，不劫持。
        let primary_proto = candidates
            .first()
            .and_then(|upstream| {
                gateway
                    .candidate_protocols(upstream, RelayProtocol::Responses, model)
                    .into_iter()
                    .next()
            })
            .unwrap_or(RelayProtocol::Responses);
        if layered_compaction::model_supports_native_remote_compaction_v2(model)
            && primary_proto == RelayProtocol::Responses
        {
            return None;
        }
        return Some(CompactionKind::RemoteV2);
    }
    if settings.layered_compaction_enabled
        && layered_compaction::is_compaction_request(Some(req_json))
    {
        return Some(CompactionKind::Legacy);
    }
    None
}

/// 按当前设置与会话缓存租约决定是否使用独立压缩模型。
fn select_independent_compaction_model(
    gateway: &Gateway,
    settings: &BackendSettings,
    candidates: &[RelayProfile],
    original_request: &Value,
    request_context: &RequestContext,
    original_model: &str,
) -> Option<(String, LayeredCompactionModelUsage)> {
    if !settings.layered_compaction_enabled || !settings.layered_compaction_model_override_enabled {
        return None;
    }
    let configured = settings
        .compaction_model_for_family(model_family(original_model))
        .trim();
    if configured.is_empty() || configured.eq_ignore_ascii_case(original_model.trim()) {
        return None;
    }
    let lease_decision = candidates.first().map(|primary| {
        let primary_proto = gateway
            .candidate_protocols(primary, RelayProtocol::Responses, original_model)
            .into_iter()
            .next()
            .unwrap_or(RelayProtocol::Responses);
        let endpoint = outbound_endpoint_url(primary, primary_proto, original_model, false);
        compaction_cache::lease_decision(
            primary,
            to_cache_protocol(primary_proto),
            &endpoint,
            original_request,
            original_request,
            request_context,
        )
    });
    let lease_valid = lease_decision
        .as_ref()
        .is_some_and(compaction_cache::CacheLeaseDecision::is_valid);
    if let Some(decision) = lease_decision.as_ref() {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "gateway.compaction_cache_decision",
            json!({
                "state": decision.state.as_str(),
                "ttl": decision.ttl,
                "remainingMs": decision.remaining_ms,
                "identity": decision.identity_sha256,
                "usage": settings.layered_compaction_model_usage.as_str(),
                "candidateModel": configured,
                "selected": settings.should_use_independent_compaction_model(lease_valid),
            }),
        );
    }
    if !settings.should_use_independent_compaction_model(lease_valid) {
        return None;
    }
    Some((
        configured.to_string(),
        settings.layered_compaction_model_usage,
    ))
}

struct CompactionRunContext<'a> {
    settings: &'a BackendSettings,
    candidates: &'a [RelayProfile],
    req: &'a InboundGatewayRequest,
    original_request: &'a Value,
    metadata: &'a RequestMetadata,
    kind: CompactionKind,
    client_stream: bool,
    req_id: &'a str,
    timestamp_ms: u64,
    started_at: Instant,
    original_model: String,
    options: CompactionOptions,
    override_candidates: Option<Vec<RelayProfile>>,
    skip_responses_for_relay_id: Option<String>,
}

struct CompactionRunState {
    active_model: String,
    used_independent: Option<(String, LayeredCompactionModelUsage)>,
    audit: ProxyRequestAudit,
    last_failure: CompactionValidationFailure,
    last_response_obj: Option<Value>,
    last_http_error: Option<CompactionHttpError>,
    last_upstream: Option<RelayProfile>,
    last_endpoint: String,
    last_outbound_proto: RelayProtocol,
    last_passthrough: bool,
    last_upstream_transport: UpstreamTransportKind,
    last_fallback_count: u32,
    last_error_detail: Option<String>,
}

struct CompactionAttemptResponse {
    status: u16,
    content_type: String,
    headers: Vec<(String, String)>,
    bytes: Vec<u8>,
    track: DispatchTrack,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Non2xxAction {
    RetryWithOriginalModel,
    Break,
}

fn compaction_transport_label(transport: crate::proxy_log::ProxyRequestTransport) -> &'static str {
    if transport == crate::proxy_log::ProxyRequestTransport::Ws {
        "ws"
    } else {
        "http"
    }
}

/// 组装单次压缩尝试的出站请求体（含首次/重试提示、独立模型覆盖与强制非流式标记）。
fn build_compaction_attempt_request_body(
    first_upstream_request: &Value,
    attempt: CompactionAttempt,
    uses_independent: bool,
    active_model: &str,
) -> Value {
    let mut attempt_body = match attempt {
        CompactionAttempt::First => first_upstream_request.clone(),
        CompactionAttempt::Retry => {
            layered_compaction::compaction_retry_request(first_upstream_request)
        }
    };
    if uses_independent && !active_model.is_empty() {
        // 切换独立压缩模型时清除不兼容采样/思考参数与历史 reasoning item，并按目标模型能力设置推理档位。
        attempt_body = layered_compaction::apply_confirmed_compaction_model_override(
            &attempt_body,
            active_model,
        );
    }
    if let Some(obj) = attempt_body.as_object_mut() {
        if !active_model.is_empty() {
            obj.insert("model".to_string(), Value::String(active_model.to_string()));
        }
        // 由网关统一按非流式发送（命中 StreamRequired 中转站时自动走透明流收集），
        // 避免不同协议流式拼接差异影响摘要标签校验与分层尾部组装。
        obj.insert("stream".to_string(), Value::Bool(false));
    }
    attempt_body
}

/// 按当前设置解析 CODEX_HOME，并经 `spawn_blocking` 扫描 rollout 引用避免阻塞 tokio 工作线程。
async fn resolve_rollout_reference_async(
    settings: &BackendSettings,
    original_request: &Value,
) -> Option<std::path::PathBuf> {
    // 仅携带 `prompt_cache_key` 构造最小探针对象，避免深拷贝整份原始对话请求体。
    let key = original_request
        .get("prompt_cache_key")
        .and_then(Value::as_str)
        .filter(|key| uuid::Uuid::parse_str(key).is_ok())
        .map(ToOwned::to_owned)?;
    let probe_request = json!({ "prompt_cache_key": key });
    let codex_home = crate::codex_home::codex_home_dir_for_settings(settings);
    tokio::task::spawn_blocking(move || {
        layered_compaction::verified_rollout_reference(&probe_request, &codex_home)
    })
    .await
    .ok()
    .flatten()
}

impl Gateway {
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_local_compaction_request(
        self: &Arc<Self>,
        settings: &BackendSettings,
        candidates: &[RelayProfile],
        req: &InboundGatewayRequest,
        original_request: &Value,
        request_context: &RequestContext,
        metadata: &RequestMetadata,
        kind: CompactionKind,
        client_stream: bool,
        req_id: &str,
        timestamp_ms: u64,
        started_at: Instant,
        request_body_text: String,
        mut dispatch_track: Option<&mut DispatchTrack>,
        override_candidates: Option<Vec<RelayProfile>>,
        skip_responses_for_relay_id: Option<String>,
        initial_fallback_count: u32,
        initial_audit: Option<ProxyRequestAudit>,
    ) -> GatewayResponse {
        let original_model = original_request
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let options = CompactionOptions::from_settings(settings);
        let independent = select_independent_compaction_model(
            self,
            settings,
            candidates,
            original_request,
            request_context,
            &original_model,
        );

        let ctx = CompactionRunContext {
            settings,
            candidates,
            req,
            original_request,
            metadata,
            kind,
            client_stream,
            req_id,
            timestamp_ms,
            started_at,
            original_model: original_model.clone(),
            options,
            override_candidates,
            skip_responses_for_relay_id,
        };
        let mut state = CompactionRunState {
            active_model: independent
                .as_ref()
                .map(|(m, _)| m.clone())
                .unwrap_or(original_model),
            used_independent: independent,
            audit: initial_audit.unwrap_or_else(|| ProxyRequestAudit {
                thread_id: metadata.audit.thread_id.clone(),
                turn_id: metadata.audit.turn_id.clone(),
                ..ProxyRequestAudit::default()
            }),
            last_failure: CompactionValidationFailure::NoTerminalResponse,
            last_response_obj: None,
            last_http_error: None,
            last_upstream: candidates.first().cloned(),
            last_endpoint: String::new(),
            last_outbound_proto: RelayProtocol::Responses,
            last_passthrough: true,
            last_upstream_transport: UpstreamTransportKind::Http,
            last_fallback_count: initial_fallback_count,
            last_error_detail: None,
        };

        let first_upstream_request = layered_compaction::prepare_compaction_attempt_request(
            ctx.original_request,
            ctx.kind,
            CompactionRoute::CacheReuse,
            &ctx.options,
            CompactionAttempt::First,
        );

        // 拆分“独立压缩模型上游故障回退原模型”与“同模型 D 校验失败单次重试”：
        // - 独立模型遇非 429 上游报错回退原模型时，重置为 CompactionAttempt::First（不注入 retry 提示词），
        //   保留原模型自身 1 次 D 校验重试机会；
        // - 遇 429 限流立即终止并原样透传，绝不回退重发。
        let mut attempt = CompactionAttempt::First;
        let mut fell_back_from_independent = false;

        loop {
            let attempt_body = build_compaction_attempt_request_body(
                &first_upstream_request,
                attempt,
                state.used_independent.is_some(),
                &state.active_model,
            );
            let attempt_resp = match self
                .dispatch_compaction_attempt(&ctx, &mut state, &attempt_body)
                .await
            {
                Ok(resp) => resp,
                Err(err_resp) => return err_resp,
            };

            if !(200..300).contains(&attempt_resp.status) {
                match handle_compaction_non_2xx(
                    &ctx,
                    &mut state,
                    attempt,
                    &mut fell_back_from_independent,
                    attempt_resp,
                ) {
                    Non2xxAction::RetryWithOriginalModel => {
                        attempt = CompactionAttempt::First;
                        continue;
                    }
                    Non2xxAction::Break => break,
                }
            }

            let parsed_response = serde_json::from_slice::<Value>(&attempt_resp.bytes).ok();
            let verdict = match parsed_response.as_ref() {
                Some(resp_obj) => layered_compaction::validate_compaction_response(resp_obj),
                None => Err(CompactionValidationFailure::NoTerminalResponse),
            };
            layered_compaction::log_compaction_attempt(
                compaction_transport_label(ctx.req.transport),
                ctx.kind,
                CompactionRoute::CacheReuse,
                attempt,
                &state.active_model,
                parsed_response.as_ref(),
                &verdict,
                None,
            );

            match (parsed_response, verdict) {
                (Some(resp_obj), Ok(_)) => {
                    return self
                        .finalize_compaction_success(
                            &ctx,
                            state,
                            resp_obj,
                            &attempt_resp,
                            request_body_text,
                            dispatch_track,
                        )
                        .await;
                }
                (resp_opt, Err(failure)) => {
                    state.audit.record_attempt(
                        &state.active_model,
                        Some(attempt_resp.status),
                        Some(failure.as_str().to_string()),
                    );
                    state.last_failure = failure;
                    state.last_response_obj = resp_opt;
                    if attempt == CompactionAttempt::First {
                        attempt = CompactionAttempt::Retry;
                        continue;
                    }
                    break;
                }
                (None, Ok(_)) => {
                    state.last_failure = CompactionValidationFailure::NoTerminalResponse;
                    if attempt == CompactionAttempt::First {
                        attempt = CompactionAttempt::Retry;
                        continue;
                    }
                    break;
                }
            }
        }

        // 上游明确返回非 2xx 错误（429 / 401 / 403 / 400 / 5xx 等且无成功回退）时，
        // 原样透传真实状态码、响应头（含 Retry-After）与正文，不伪装为 status 200 + NoTerminalResponse。
        if let Some(http_err) = state.last_http_error.take() {
            return self.finalize_compaction_http_error(
                &ctx,
                state,
                http_err,
                request_body_text,
                dispatch_track.as_deref_mut(),
            );
        }

        self.finalize_compaction_validation_failure(
            &ctx,
            state,
            request_body_text,
            dispatch_track.as_deref_mut(),
        )
    }

    /// 发起单次内部压缩请求派发，并同步最新命中的上游渠道、端点、协议及 failover 统计。
    async fn dispatch_compaction_attempt(
        self: &Arc<Self>,
        ctx: &CompactionRunContext<'_>,
        state: &mut CompactionRunState,
        attempt_body: &Value,
    ) -> Result<CompactionAttemptResponse, GatewayResponse> {
        let attempt_bytes = match serde_json::to_vec(attempt_body) {
            Ok(bytes) => Bytes::from(bytes),
            Err(err) => {
                return Err(json_error_response(
                    500,
                    "compaction_serialize_error",
                    &format!("序列化压缩请求失败：{err}"),
                ));
            }
        };

        let internal_req = InboundGatewayRequest {
            inbound_protocol: RelayProtocol::Responses,
            responses_operation: ResponsesRequestOperation::Create,
            is_count_tokens: false,
            method: "POST".to_string(),
            path: "/v1/responses".to_string(),
            headers: sanitized_compaction_headers(&ctx.req.headers),
            body: attempt_bytes,
            remote_addr: ctx.req.remote_addr.clone(),
            transport: ctx.req.transport,
        };

        let mut attempt_track = DispatchTrack::default();
        let (attempt_override_candidates, attempt_skip_responses_relay) =
            if state.used_independent.is_some() {
                (None, None)
            } else {
                (
                    ctx.override_candidates
                        .clone()
                        .or_else(|| (!ctx.candidates.is_empty()).then(|| ctx.candidates.to_vec())),
                    ctx.skip_responses_for_relay_id.clone(),
                )
            };
        let outcome = Box::pin(self.dispatch_model_request(
            ctx.settings,
            internal_req,
            Some(&mut attempt_track),
            RequestDispatchMode::InternalCompaction {
                uses_independent_model: state.used_independent.is_some(),
                override_candidates: attempt_override_candidates,
                skip_responses_for_relay_id: attempt_skip_responses_relay,
            },
        ))
        .await;

        if let Some(upstream) = attempt_track.upstream.clone() {
            state.last_upstream = Some(upstream);
        }
        if let Some(endpoint) = attempt_track.endpoint.clone() {
            state.last_endpoint = endpoint;
        }
        if let Some(proto) = attempt_track.outbound_proto {
            state.last_outbound_proto = proto;
            state.last_passthrough = attempt_track
                .passthrough
                .unwrap_or(proto == RelayProtocol::Responses);
        }
        if let Some(transport) = attempt_track.upstream_transport {
            state.last_upstream_transport = transport;
        }
        state.last_fallback_count = state
            .last_fallback_count
            .saturating_add(attempt_track.fallback_count);
        if state.last_endpoint.is_empty() {
            if let Some(upstream) = state.last_upstream.as_ref() {
                state.last_endpoint = outbound_endpoint_url(
                    upstream,
                    state.last_outbound_proto,
                    &state.active_model,
                    false,
                );
            }
        }

        let (status, content_type, headers, bytes) = match outcome {
            GatewayResponse::Buffered {
                status,
                content_type,
                headers,
                body,
            } => (status, content_type, headers, body.to_vec()),
            GatewayResponse::Stream { .. } => {
                // InternalCompaction 强制 stream:false，不会返回 Stream，兜底防卫。
                (
                    502,
                    "application/json; charset=utf-8".to_string(),
                    Vec::new(),
                    Vec::new(),
                )
            }
        };

        Ok(CompactionAttemptResponse {
            status,
            content_type,
            headers,
            bytes,
            track: attempt_track,
        })
    }

    /// 摘要校验通过后的组装收尾：采集真实上游观测值、扫描 rollout 引用、拼接分层尾部、还原模型名并写日志。
    async fn finalize_compaction_success(
        &self,
        ctx: &CompactionRunContext<'_>,
        mut state: CompactionRunState,
        resp_obj: Value,
        attempt_resp: &CompactionAttemptResponse,
        request_body_text: String,
        mut dispatch_track: Option<&mut DispatchTrack>,
    ) -> GatewayResponse {
        // 在 restore_response_model 之前采集真实上游响应模型与思考 token，确保压缩日志准确。
        let mut raw_observer = UpstreamResponseModelObserver::default();
        raw_observer.observe_json(&attempt_resp.bytes, UpstreamResponseProtocol::Responses);
        let observed_model = attempt_resp
            .track
            .upstream_response_model
            .clone()
            .or_else(|| raw_observer.model());
        let observed_confirmed = attempt_resp
            .track
            .confirmed_response_model
            .clone()
            .or_else(|| raw_observer.confirmed_response_model());
        let observed_reasoning_tokens = attempt_resp
            .track
            .reasoning_tokens
            .or_else(|| extract_reasoning_tokens_from_response_body(&attempt_resp.bytes));

        state
            .audit
            .record_attempt(&state.active_model, Some(attempt_resp.status), None);
        state.audit.observe_response(&raw_observer);
        if let Some(last_attempt) = state.audit.upstream_attempts.last_mut() {
            if observed_model.is_some() {
                last_attempt.upstream_response_model = observed_model.clone();
            }
            if last_attempt.outcome.is_none() {
                last_attempt.outcome = Some(ProxyRequestOutcome::Succeeded);
            }
        }
        if observed_confirmed.is_some() {
            state.audit.confirmed_response_model = observed_confirmed.clone();
        }
        state.audit.outcome = Some(ProxyRequestOutcome::Succeeded);

        let rollout_reference =
            resolve_rollout_reference_async(ctx.settings, ctx.original_request).await;

        let before_response_body = serde_json::to_string(&resp_obj).ok();
        let mut built = layered_compaction::build_compaction_success_response_with_rollout(
            ctx.original_request,
            ctx.kind,
            &resp_obj,
            &ctx.options,
            rollout_reference.as_deref(),
        );
        if !ctx.original_model.is_empty() {
            layered_compaction::restore_response_model(&mut built.response, &ctx.original_model);
        }

        let final_bytes = if ctx.client_stream {
            layered_compaction::compaction_payload_sse(ctx.kind, &built.response).into_bytes()
        } else {
            serde_json::to_vec(&built.response).unwrap_or_default()
        };

        let compaction_meta = CompactionLogMeta {
            independent_compaction_model: state.used_independent.as_ref().map(|(m, _)| m.clone()),
            independent_compaction_usage: state.used_independent.as_ref().map(|(_, u)| *u),
            layered_compaction_triggered: built.layered.triggered,
            layered_compaction_retain_tokens: built
                .layered
                .triggered
                .then_some(ctx.options.retain_tokens),
            layered_compaction_retained_items: built
                .layered
                .triggered
                .then_some(built.layered.retained_items),
            layered_compaction_retained_chars: built
                .layered
                .triggered
                .then_some(built.layered.retained_chars),
            layered_compaction_before_response_body: built
                .layered
                .triggered
                .then_some(before_response_body)
                .flatten(),
            observed_upstream_response_model: observed_model.clone(),
            observed_confirmed_response_model: observed_confirmed.clone(),
            observed_reasoning_tokens,
            skip_response_model_reobserve: true,
        };

        self.record_compaction_outcome_and_track(
            ctx,
            state,
            200,
            &final_bytes,
            None,
            compaction_meta,
            ctx.client_stream,
            request_body_text,
            dispatch_track.as_deref_mut(),
            Some((
                observed_model,
                observed_confirmed,
                observed_reasoning_tokens,
            )),
        );

        if ctx.client_stream {
            // 流式请求（含下游 WebSocket）必须返回 GatewayResponse::Stream（附无缓存 SSE 头），
            // 确保 HTTP SSE 与下游 WS 均按流式逐帧消费而不触发 502。
            return single_sse_stream_response(Bytes::from(final_bytes));
        }
        GatewayResponse::Buffered {
            status: 200,
            content_type: "application/json; charset=utf-8".to_string(),
            headers: Vec::new(),
            body: Bytes::from(final_bytes),
        }
    }

    fn finalize_compaction_http_error(
        &self,
        ctx: &CompactionRunContext<'_>,
        mut state: CompactionRunState,
        http_err: CompactionHttpError,
        request_body_text: String,
        dispatch_track: Option<&mut DispatchTrack>,
    ) -> GatewayResponse {
        let err_summary = summarize_error_body(&http_err.body);
        state.audit.outcome = Some(ProxyRequestOutcome::Failed);
        state.audit.error_code = Some(format!("upstream_http_{}", http_err.status));
        let compaction_meta = CompactionLogMeta {
            independent_compaction_model: state.used_independent.as_ref().map(|(m, _)| m.clone()),
            independent_compaction_usage: state.used_independent.as_ref().map(|(_, u)| *u),
            skip_response_model_reobserve: true,
            ..CompactionLogMeta::default()
        };
        self.record_compaction_outcome_and_track(
            ctx,
            state,
            http_err.status,
            &http_err.body,
            Some(err_summary),
            compaction_meta,
            false,
            request_body_text,
            dispatch_track,
            None,
        );
        GatewayResponse::Buffered {
            status: http_err.status,
            content_type: http_err.content_type,
            headers: http_err.headers,
            body: Bytes::from(http_err.body),
        }
    }

    fn finalize_compaction_validation_failure(
        &self,
        ctx: &CompactionRunContext<'_>,
        mut state: CompactionRunState,
        request_body_text: String,
        dispatch_track: Option<&mut DispatchTrack>,
    ) -> GatewayResponse {
        let mut failed_response = layered_compaction::compaction_validation_failure_response(
            ctx.original_request,
            ctx.kind,
            state.last_response_obj.as_ref(),
            state.last_failure,
        );
        if !ctx.original_model.is_empty() {
            layered_compaction::restore_response_model(&mut failed_response, &ctx.original_model);
        }
        let error_code = failed_response
            .pointer("/error/code")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let error_message = failed_response
            .pointer("/error/message")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| state.last_error_detail.take());
        state.audit.outcome = Some(ProxyRequestOutcome::Failed);
        state.audit.error_code = error_code;

        let final_bytes = if ctx.client_stream {
            layered_compaction::compaction_payload_sse(ctx.kind, &failed_response).into_bytes()
        } else {
            serde_json::to_vec(&failed_response).unwrap_or_default()
        };
        let compaction_meta = CompactionLogMeta {
            independent_compaction_model: state.used_independent.as_ref().map(|(m, _)| m.clone()),
            independent_compaction_usage: state.used_independent.as_ref().map(|(_, u)| *u),
            skip_response_model_reobserve: true,
            ..CompactionLogMeta::default()
        };

        self.record_compaction_outcome_and_track(
            ctx,
            state,
            200,
            &final_bytes,
            error_message,
            compaction_meta,
            ctx.client_stream,
            request_body_text,
            dispatch_track,
            None,
        );
        if ctx.client_stream {
            return single_sse_stream_response(Bytes::from(final_bytes));
        }
        GatewayResponse::Buffered {
            status: 200,
            content_type: "application/json; charset=utf-8".to_string(),
            headers: Vec::new(),
            body: Bytes::from(final_bytes),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn record_compaction_outcome_and_track(
        &self,
        ctx: &CompactionRunContext<'_>,
        state: CompactionRunState,
        status: u16,
        response_bytes: &[u8],
        error: Option<String>,
        compaction_meta: CompactionLogMeta,
        was_stream: bool,
        request_body_text: String,
        dispatch_track: Option<&mut DispatchTrack>,
        observed_success: Option<(Option<String>, Option<(String, String)>, Option<u64>)>,
    ) {
        if let Some(upstream) = state.last_upstream.as_ref() {
            let mut logged_metadata = ctx.metadata.clone();
            logged_metadata.compaction_requested = true;
            logged_metadata.upstream_request_model = Some(state.active_model);
            self.log_buffered_outcome_with_compaction(
                ctx.req_id,
                ctx.timestamp_ms,
                ctx.started_at,
                ctx.req,
                &logged_metadata,
                upstream,
                &state.last_endpoint,
                state.last_outbound_proto,
                state.last_passthrough,
                state.last_upstream_transport,
                state.last_fallback_count,
                status,
                response_bytes,
                error,
                state.audit,
                request_body_text,
                compaction_meta,
                was_stream,
            );
        }
        if let Some(track) = dispatch_track {
            track.upstream = state.last_upstream;
            track.endpoint = (!state.last_endpoint.is_empty()).then_some(state.last_endpoint);
            track.outbound_proto = Some(state.last_outbound_proto);
            track.passthrough = Some(state.last_passthrough);
            track.upstream_transport = Some(state.last_upstream_transport);
            track.fallback_count = state.last_fallback_count;
            if let Some((observed_model, observed_confirmed, observed_reasoning_tokens)) =
                observed_success
            {
                track.upstream_response_model = observed_model;
                track.confirmed_response_model = observed_confirmed;
                track.reasoning_tokens = observed_reasoning_tokens;
            }
        }
    }
}

/// 处理压缩内部请求收到的非 2xx 上游错误：429 立即终止透传，独立模型非 429 回退会话原模型。
fn handle_compaction_non_2xx(
    ctx: &CompactionRunContext<'_>,
    state: &mut CompactionRunState,
    attempt: CompactionAttempt,
    fell_back_from_independent: &mut bool,
    attempt_resp: CompactionAttemptResponse,
) -> Non2xxAction {
    let err_summary = summarize_error_body(&attempt_resp.bytes);
    state.audit.record_attempt(
        &state.active_model,
        Some(attempt_resp.status),
        Some(err_summary.clone()),
    );
    state.last_error_detail = Some(format!("HTTP {}: {err_summary}", attempt_resp.status));
    state.last_failure = CompactionValidationFailure::NoTerminalResponse;
    layered_compaction::log_compaction_attempt(
        compaction_transport_label(ctx.req.transport),
        ctx.kind,
        CompactionRoute::CacheReuse,
        attempt,
        &state.active_model,
        None,
        &Err(state.last_failure),
        state.last_error_detail.as_deref(),
    );
    // 强制约束：429 限流错误原样透传（保留 Retry-After 等头），绝不私自回退重发。
    if attempt_resp.status == 429 {
        state.last_http_error = Some(CompactionHttpError {
            status: attempt_resp.status,
            content_type: attempt_resp.content_type,
            headers: attempt_resp.headers,
            body: attempt_resp.bytes,
        });
        return Non2xxAction::Break;
    }
    // 独立压缩模型遇到非 429 上游报错时，回退会话原模型并按首次尝试重新开始（不注入重试提示词）。
    if state.used_independent.is_some()
        && !*fell_back_from_independent
        && !ctx.original_model.is_empty()
    {
        *fell_back_from_independent = true;
        state.active_model = ctx.original_model.clone();
        state.used_independent = None;
        state.last_fallback_count = state.last_fallback_count.saturating_add(1);
        return Non2xxAction::RetryWithOriginalModel;
    }
    state.last_http_error = Some(CompactionHttpError {
        status: attempt_resp.status,
        content_type: attempt_resp.content_type,
        headers: attempt_resp.headers,
        body: attempt_resp.bytes,
    });
    Non2xxAction::Break
}

fn sanitized_compaction_headers(headers: &HeaderMap) -> HeaderMap {
    let mut cleaned = HeaderMap::new();
    for (name, value) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "content-length" | "transfer-encoding" | "connection" | "upgrade"
        ) {
            continue;
        }
        cleaned.append(name.clone(), value.clone());
    }
    cleaned
}

#[cfg(test)]
mod tests;
