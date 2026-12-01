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
use crate::settings::{
    BackendSettings, LayeredCompactionModelUsage, RelayProfile, RelayProtocol,
};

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
    let mut expanded = layered_compaction::expand_synthetic_local_compaction_request_for_upstream(body);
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
    Some((configured.to_string(), settings.layered_compaction_model_usage))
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

        let mut active_model = independent
            .as_ref()
            .map(|(m, _)| m.clone())
            .unwrap_or_else(|| original_model.clone());
        let mut used_independent = independent.clone();

        let mut audit = initial_audit.unwrap_or_else(|| ProxyRequestAudit {
            thread_id: metadata.audit.thread_id.clone(),
            turn_id: metadata.audit.turn_id.clone(),
            ..ProxyRequestAudit::default()
        });

        let first_upstream_request = layered_compaction::prepare_compaction_attempt_request(
            original_request,
            kind,
            CompactionRoute::CacheReuse,
            &options,
            CompactionAttempt::First,
        );

        let mut last_failure;
        let mut last_response_obj: Option<Value> = None;
        let mut last_http_error: Option<CompactionHttpError> = None;
        let mut last_upstream: Option<RelayProfile> = candidates.first().cloned();
        let mut last_endpoint = String::new();
        let mut last_outbound_proto = RelayProtocol::Responses;
        let mut last_passthrough = true;
        let mut last_upstream_transport = UpstreamTransportKind::Http;
        let mut last_fallback_count = initial_fallback_count;
        let mut last_error_detail: Option<String> = None;

        // 拆分“独立压缩模型上游故障回退原模型”与“同模型 D 校验失败单次重试”：
        // - 独立模型遇非 429 上游报错回退原模型时，重置为 CompactionAttempt::First（不注入 retry 提示词），
        //   保留原模型自身 1 次 D 校验重试机会；
        // - 遇 429 限流立即终止并原样透传，绝不回退重发。
        let mut attempt = CompactionAttempt::First;
        let mut fell_back_from_independent = false;

        loop {
            let mut attempt_body = match attempt {
                CompactionAttempt::First => first_upstream_request.clone(),
                CompactionAttempt::Retry => {
                    layered_compaction::compaction_retry_request(&first_upstream_request)
                }
            };
            if used_independent.is_some() && !active_model.is_empty() {
                // 切换独立压缩模型时清除不兼容采样/思考参数与历史 reasoning item，并按目标模型能力设置推理档位。
                attempt_body = layered_compaction::apply_confirmed_compaction_model_override(
                    &attempt_body,
                    &active_model,
                );
            }
            if let Some(obj) = attempt_body.as_object_mut() {
                if !active_model.is_empty() {
                    obj.insert("model".to_string(), Value::String(active_model.clone()));
                }
                // 由网关统一按非流式发送（命中 StreamRequired 中转站时自动走透明流收集），
                // 避免不同协议流式拼接差异影响摘要标签校验与分层尾部组装。
                obj.insert("stream".to_string(), Value::Bool(false));
            }

            let attempt_bytes = match serde_json::to_vec(&attempt_body) {
                Ok(bytes) => Bytes::from(bytes),
                Err(err) => {
                    return json_error_response(
                        500,
                        "compaction_serialize_error",
                        &format!("序列化压缩请求失败：{err}"),
                    );
                }
            };

            let internal_req = InboundGatewayRequest {
                inbound_protocol: RelayProtocol::Responses,
                responses_operation: ResponsesRequestOperation::Create,
                is_count_tokens: false,
                method: "POST".to_string(),
                path: "/v1/responses".to_string(),
                headers: sanitized_compaction_headers(&req.headers),
                body: attempt_bytes,
                remote_addr: req.remote_addr.clone(),
                transport: req.transport,
            };

            let mut attempt_track = DispatchTrack::default();
            let (attempt_override_candidates, attempt_skip_responses_relay) =
                if used_independent.is_some() {
                    (None, None)
                } else {
                    (
                        override_candidates
                            .clone()
                            .or_else(|| (!candidates.is_empty()).then(|| candidates.to_vec())),
                        skip_responses_for_relay_id.clone(),
                    )
                };
            let outcome = Box::pin(self.dispatch_model_request(
                settings,
                internal_req,
                Some(&mut attempt_track),
                RequestDispatchMode::InternalCompaction {
                    uses_independent_model: used_independent.is_some(),
                    override_candidates: attempt_override_candidates,
                    skip_responses_for_relay_id: attempt_skip_responses_relay,
                },
            ))
            .await;

            if let Some(upstream) = attempt_track.upstream.clone() {
                last_upstream = Some(upstream);
            }
            if let Some(endpoint) = attempt_track.endpoint.clone() {
                last_endpoint = endpoint;
            }
            if let Some(proto) = attempt_track.outbound_proto {
                last_outbound_proto = proto;
                last_passthrough = attempt_track
                    .passthrough
                    .unwrap_or(proto == RelayProtocol::Responses);
            }
            if let Some(transport) = attempt_track.upstream_transport {
                last_upstream_transport = transport;
            }
            last_fallback_count = last_fallback_count.saturating_add(attempt_track.fallback_count);
            if last_endpoint.is_empty() {
                if let Some(upstream) = last_upstream.as_ref() {
                    last_endpoint =
                        outbound_endpoint_url(upstream, last_outbound_proto, &active_model, false);
                }
            }

            let (status, resp_content_type, resp_headers, resp_bytes) = match outcome {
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

            if !(200..300).contains(&status) {
                let err_summary = summarize_error_body(&resp_bytes);
                audit.record_attempt(&active_model, Some(status), Some(err_summary.clone()));
                last_error_detail = Some(format!("HTTP {status}: {err_summary}"));
                last_failure = CompactionValidationFailure::NoTerminalResponse;
                layered_compaction::log_compaction_attempt(
                    if req.transport == crate::proxy_log::ProxyRequestTransport::Ws {
                        "ws"
                    } else {
                        "http"
                    },
                    kind,
                    CompactionRoute::CacheReuse,
                    attempt,
                    &active_model,
                    None,
                    &Err(last_failure),
                    last_error_detail.as_deref(),
                );
                // 强制约束：429 限流错误原样透传（保留 Retry-After 等头），绝不私自回退重发。
                if status == 429 {
                    last_http_error = Some(CompactionHttpError {
                        status,
                        content_type: resp_content_type,
                        headers: resp_headers,
                        body: resp_bytes,
                    });
                    break;
                }
                // 独立压缩模型遇到非 429 上游报错时，回退会话原模型并按首次尝试重新开始（不注入重试提示词）。
                if used_independent.is_some()
                    && !fell_back_from_independent
                    && !original_model.is_empty()
                {
                    fell_back_from_independent = true;
                    active_model = original_model.clone();
                    used_independent = None;
                    attempt = CompactionAttempt::First;
                    last_fallback_count = last_fallback_count.saturating_add(1);
                    continue;
                }
                last_http_error = Some(CompactionHttpError {
                    status,
                    content_type: resp_content_type,
                    headers: resp_headers,
                    body: resp_bytes,
                });
                break;
            }

            let parsed_response = serde_json::from_slice::<Value>(&resp_bytes).ok();
            let verdict = match parsed_response.as_ref() {
                Some(resp_obj) => layered_compaction::validate_compaction_response(resp_obj),
                None => Err(CompactionValidationFailure::NoTerminalResponse),
            };
            layered_compaction::log_compaction_attempt(
                if req.transport == crate::proxy_log::ProxyRequestTransport::Ws {
                    "ws"
                } else {
                    "http"
                },
                kind,
                CompactionRoute::CacheReuse,
                attempt,
                &active_model,
                parsed_response.as_ref(),
                &verdict,
                None,
            );

            match (parsed_response, verdict) {
                (Some(resp_obj), Ok(_)) => {
                    // 在 restore_response_model 之前采集真实上游响应模型与思考 token，确保压缩日志准确。
                    let mut raw_observer = UpstreamResponseModelObserver::default();
                    raw_observer.observe_json(&resp_bytes, UpstreamResponseProtocol::Responses);
                    let observed_model = attempt_track
                        .upstream_response_model
                        .clone()
                        .or_else(|| raw_observer.model());
                    let observed_confirmed = attempt_track
                        .confirmed_response_model
                        .clone()
                        .or_else(|| raw_observer.confirmed_response_model());
                    let observed_reasoning_tokens = attempt_track
                        .reasoning_tokens
                        .or_else(|| extract_reasoning_tokens_from_response_body(&resp_bytes));

                    audit.record_attempt(&active_model, Some(status), None);
                    audit.observe_response(&raw_observer);
                    if let Some(last_attempt) = audit.upstream_attempts.last_mut() {
                        if observed_model.is_some() {
                            last_attempt.upstream_response_model = observed_model.clone();
                        }
                        if last_attempt.outcome.is_none() {
                            last_attempt.outcome = Some(ProxyRequestOutcome::Succeeded);
                        }
                    }
                    if observed_confirmed.is_some() {
                        audit.confirmed_response_model = observed_confirmed.clone();
                    }
                    audit.outcome = Some(ProxyRequestOutcome::Succeeded);

                    // 按当前设置解析 CODEX_HOME，并经 spawn_blocking 扫描 rollout 引用避免阻塞 tokio 工作线程；
                    // 仅携带 `prompt_cache_key` 构造最小探针对象，避免深拷贝整份原始对话请求体。
                    let rollout_reference = if let Some(key) = original_request
                        .get("prompt_cache_key")
                        .and_then(Value::as_str)
                        .filter(|key| uuid::Uuid::parse_str(key).is_ok())
                        .map(ToOwned::to_owned)
                    {
                        let probe_request = json!({ "prompt_cache_key": key });
                        let codex_home = crate::codex_home::codex_home_dir_for_settings(settings);
                        tokio::task::spawn_blocking(move || {
                            layered_compaction::verified_rollout_reference(
                                &probe_request,
                                &codex_home,
                            )
                        })
                        .await
                        .ok()
                        .flatten()
                    } else {
                        None
                    };

                    let before_response_body = serde_json::to_string(&resp_obj).ok();
                    let mut built = layered_compaction::build_compaction_success_response_with_rollout(
                        original_request,
                        kind,
                        &resp_obj,
                        &options,
                        rollout_reference.as_deref(),
                    );
                    if !original_model.is_empty() {
                        layered_compaction::restore_response_model(
                            &mut built.response,
                            &original_model,
                        );
                    }

                    let final_bytes = if client_stream {
                        layered_compaction::compaction_payload_sse(kind, &built.response)
                            .into_bytes()
                    } else {
                        serde_json::to_vec(&built.response).unwrap_or_default()
                    };

                    let compaction_meta = CompactionLogMeta {
                        independent_compaction_model: used_independent
                            .as_ref()
                            .map(|(m, _)| m.clone()),
                        independent_compaction_usage: used_independent
                            .as_ref()
                            .map(|(_, u)| *u),
                        layered_compaction_triggered: built.layered.triggered,
                        layered_compaction_retain_tokens: built
                            .layered
                            .triggered
                            .then_some(options.retain_tokens),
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

                    if let Some(upstream) = last_upstream.as_ref() {
                        let mut logged_metadata = metadata.clone();
                        logged_metadata.compaction_requested = true;
                        logged_metadata.upstream_request_model = Some(active_model.clone());
                        self.log_buffered_outcome_with_compaction(
                            req_id,
                            timestamp_ms,
                            started_at,
                            req,
                            &logged_metadata,
                            upstream,
                            &last_endpoint,
                            last_outbound_proto,
                            last_passthrough,
                            last_upstream_transport,
                            last_fallback_count,
                            200,
                            &final_bytes,
                            None,
                            audit,
                            request_body_text,
                            compaction_meta,
                            client_stream,
                        );
                    }
                    if let Some(track) = dispatch_track.as_deref_mut() {
                        track.upstream = last_upstream;
                        track.endpoint = (!last_endpoint.is_empty()).then_some(last_endpoint);
                        track.outbound_proto = Some(last_outbound_proto);
                        track.passthrough = Some(last_passthrough);
                        track.upstream_transport = Some(last_upstream_transport);
                        track.fallback_count = last_fallback_count;
                        track.upstream_response_model = observed_model;
                        track.confirmed_response_model = observed_confirmed;
                        track.reasoning_tokens = observed_reasoning_tokens;
                    }
                    if client_stream {
                        // 流式请求（含下游 WebSocket）必须返回 GatewayResponse::Stream（附无缓存 SSE 头），
                        // 确保 HTTP SSE 与下游 WS 均按流式逐帧消费而不触发 502。
                        return single_sse_stream_response(Bytes::from(final_bytes));
                    }
                    return GatewayResponse::Buffered {
                        status: 200,
                        content_type: "application/json; charset=utf-8".to_string(),
                        headers: Vec::new(),
                        body: Bytes::from(final_bytes),
                    };
                }
                (resp_opt, Err(failure)) => {
                    audit.record_attempt(
                        &active_model,
                        Some(status),
                        Some(failure.as_str().to_string()),
                    );
                    last_failure = failure;
                    last_response_obj = resp_opt;
                    if attempt == CompactionAttempt::First {
                        attempt = CompactionAttempt::Retry;
                        continue;
                    }
                    break;
                }
                (None, Ok(_)) => {
                    last_failure = CompactionValidationFailure::NoTerminalResponse;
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
        if let Some(http_err) = last_http_error {
            let err_summary = summarize_error_body(&http_err.body);
            audit.outcome = Some(ProxyRequestOutcome::Failed);
            audit.error_code = Some(format!("upstream_http_{}", http_err.status));
            let compaction_meta = CompactionLogMeta {
                independent_compaction_model: used_independent.as_ref().map(|(m, _)| m.clone()),
                independent_compaction_usage: used_independent.as_ref().map(|(_, u)| *u),
                skip_response_model_reobserve: true,
                ..CompactionLogMeta::default()
            };
            if let Some(upstream) = last_upstream.as_ref() {
                let mut logged_metadata = metadata.clone();
                logged_metadata.compaction_requested = true;
                logged_metadata.upstream_request_model = Some(active_model);
                self.log_buffered_outcome_with_compaction(
                    req_id,
                    timestamp_ms,
                    started_at,
                    req,
                    &logged_metadata,
                    upstream,
                    &last_endpoint,
                    last_outbound_proto,
                    last_passthrough,
                    last_upstream_transport,
                    last_fallback_count,
                    http_err.status,
                    &http_err.body,
                    Some(err_summary),
                    audit,
                    request_body_text,
                    compaction_meta,
                    false,
                );
            }
            if let Some(track) = dispatch_track.as_deref_mut() {
                track.upstream = last_upstream;
                track.endpoint = (!last_endpoint.is_empty()).then_some(last_endpoint);
                track.outbound_proto = Some(last_outbound_proto);
                track.passthrough = Some(last_passthrough);
                track.upstream_transport = Some(last_upstream_transport);
                track.fallback_count = last_fallback_count;
            }
            return GatewayResponse::Buffered {
                status: http_err.status,
                content_type: http_err.content_type,
                headers: http_err.headers,
                body: Bytes::from(http_err.body),
            };
        }

        let mut failed_response = layered_compaction::compaction_validation_failure_response(
            original_request,
            kind,
            last_response_obj.as_ref(),
            last_failure,
        );
        if !original_model.is_empty() {
            layered_compaction::restore_response_model(&mut failed_response, &original_model);
        }
        let error_code = failed_response
            .pointer("/error/code")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let error_message = failed_response
            .pointer("/error/message")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or(last_error_detail);
        audit.outcome = Some(ProxyRequestOutcome::Failed);
        audit.error_code = error_code;

        let final_bytes = if client_stream {
            layered_compaction::compaction_payload_sse(kind, &failed_response).into_bytes()
        } else {
            serde_json::to_vec(&failed_response).unwrap_or_default()
        };

        let compaction_meta = CompactionLogMeta {
            independent_compaction_model: used_independent.as_ref().map(|(m, _)| m.clone()),
            independent_compaction_usage: used_independent.as_ref().map(|(_, u)| *u),
            skip_response_model_reobserve: true,
            ..CompactionLogMeta::default()
        };

        if let Some(upstream) = last_upstream.as_ref() {
            let mut logged_metadata = metadata.clone();
            logged_metadata.compaction_requested = true;
            logged_metadata.upstream_request_model = Some(active_model);
            self.log_buffered_outcome_with_compaction(
                req_id,
                timestamp_ms,
                started_at,
                req,
                &logged_metadata,
                upstream,
                &last_endpoint,
                last_outbound_proto,
                last_passthrough,
                last_upstream_transport,
                last_fallback_count,
                200,
                &final_bytes,
                error_message,
                audit,
                request_body_text,
                compaction_meta,
                client_stream,
            );
        }
        if let Some(track) = dispatch_track.as_deref_mut() {
            track.upstream = last_upstream;
            track.endpoint = (!last_endpoint.is_empty()).then_some(last_endpoint);
            track.outbound_proto = Some(last_outbound_proto);
            track.passthrough = Some(last_passthrough);
            track.upstream_transport = Some(last_upstream_transport);
            track.fallback_count = last_fallback_count;
        }
        if client_stream {
            return single_sse_stream_response(Bytes::from(final_bytes));
        }
        GatewayResponse::Buffered {
            status: 200,
            content_type: "application/json; charset=utf-8".to_string(),
            headers: Vec::new(),
            body: Bytes::from(final_bytes),
        }
    }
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
mod tests {
    use super::*;
    use crate::gateway::Gateway;
    use crate::gateway::upstream_ws::UpstreamWsConfig;
    use crate::proxy_log::ProxyRequestTransport;
    use crate::settings::{
        AggregateRelayMember, AggregateRelayProfile, AggregateRelayStrategy,
        DetectedProtocolEndpoint, LayeredCompactionModels, SettingsStore,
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
                    let mut first_line_parts = head.lines().next().unwrap_or_default().split_whitespace();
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
        assert!(output_text.contains("codex-elves-compaction-v3:"));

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
        assert_eq!(out["output"][0]["content"][0]["text"], "回退原模型生成的摘要");

        let sent = rx.await.unwrap();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0]["model"], "non-existent-compact-model");
        assert_eq!(sent[1]["model"], "gpt-5.6");
        assert!(!sent[1].to_string().contains(layered_compaction::COMPACTION_RETRY_INSTRUCTION));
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
        assert!(headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("retry-after") && v == "12"));
        assert!(headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-request-id") && v == "req_rl_429"));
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
        assert!(headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-request-id") && v == "req_auth_401"));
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
        assert_eq!(out["output"][0]["content"][0]["text"], "原模型重试后成功摘要");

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
                            part["text"]
                                .as_str()
                                .is_some_and(|text| text.contains(layered_compaction::COMPACTION_RETRY_INSTRUCTION))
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
        assert!(headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v == "no-cache"));
        assert!(headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-accel-buffering") && v == "no"));

        let mut sse_bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            sse_bytes.extend_from_slice(&chunk.unwrap());
        }
        let sse_text = String::from_utf8_lossy(&sse_bytes);
        assert!(sse_text.contains("response.completed"));
        assert!(sse_text.contains("\"type\":\"compaction\""));
        assert!(sse_text.contains("codex-elves-compaction-v2:Claude V2 桥接摘要"));
        assert!(!sse_text.contains("codex-elves-compaction-v3:"));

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
        assert!(out["output"][0]["encrypted_content"]
            .as_str()
            .unwrap()
            .contains("降级 Chat 桥接摘要"));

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
        assert_eq!(track.upstream.as_ref().map(|u| u.id.as_str()), Some("r_backup"));
        assert!(track
            .endpoint
            .as_deref()
            .is_some_and(|ep| ep.starts_with(&backup_url)));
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

        let dir =
            std::env::temp_dir().join(format!("elves-gw-cmp-sse-200-{}", uuid::Uuid::new_v4()));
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
                    body: Bytes::from(
                        serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap(),
                    ),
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

        let dir =
            std::env::temp_dir().join(format!("elves-gw-cmp-ant-sr-{}", uuid::Uuid::new_v4()));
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
        assert!(out["output"][0]["encrypted_content"]
            .as_str()
            .unwrap()
            .contains("Anthropic 流式自愈摘要"));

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
                    body: Bytes::from(
                        serde_json::to_vec(&legacy_compaction_body("gpt-5.6")).unwrap(),
                    ),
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
        assert_eq!(track.upstream.as_ref().map(|u| u.id.as_str()), Some("r_first"));
        assert_eq!(second_hits.load(Ordering::SeqCst), 0);

        let first_sent = first_rx.await.unwrap();
        assert_eq!(first_sent.len(), 2);
    }
}
