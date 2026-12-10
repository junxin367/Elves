use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, TrySendError, sync_channel};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::settings::LayeredCompactionModelUsage;

pub const MAX_CAPTURED_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_CAPTURED_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const CAPTURE_HEAD_BYTES: usize = 64 * 1024;
const FULL_CAPTURE_ENV: &str = "ELVES_FULL_PROXY_CAPTURE";
pub const RUNTIME_RETAINED_RECORDS: usize = 500;
const PROXY_INDEX_FORMAT: &str = "elves-proxy-index";
/// 历史已发版写入 `~/.elves/proxy-requests.jsonl` 的 v1 索引头；只读兼容并在下次写入时单向升级为
/// `PROXY_INDEX_FORMAT`，不重新写出旧头，避免升级后历史代理日志不可读且阻断新日志写入。
const LEGACY_PROXY_INDEX_FORMAT: &str = "codex-elves-proxy-index";
const PROXY_INDEX_HEADER: &str = r#"{"format":"elves-proxy-index","version":1}"#;
const LEGACY_PROXY_INDEX_HEADER: &str = r#"{"format":"codex-elves-proxy-index","version":1}"#;
const PROXY_INDEX_COMPACT_BYTES: u64 = 8 * 1024 * 1024;
const MAX_PROXY_INDEX_UPDATES: usize = RUNTIME_RETAINED_RECORDS * 3;
const LARGE_LOG_RECORD_SAFETY_BYTES: usize = 1024;
const MAX_RETAINED_REQUEST_BODY_BYTES: usize = 64 * 1024;
/// 用户要求（2026-11-29）：请求记录不能无限占盘（实测请求正文每条约 2 MB，500 条超过 1 GB）。
/// 最新记录在这个总量内保留完整内容，更早的只缩短请求正文；返回内容、结果和 Token 字段不动，
/// 因为读取时要从返回内容推导结果状态。
const FULL_DETAIL_BUDGET_BYTES: u64 = 200 * 1024 * 1024;
const OLD_REQUEST_BODY_BYTES: usize = 32 * 1024;
/// 每次写入最多缩短的旧记录数，避免升级后首次写入长时间占着索引锁。
const MAX_DETAILS_TRIMMED_PER_WRITE: usize = 16;
const OLD_REQUEST_BODY_MARKER: &str = "\n…[较早的请求记录只保留请求正文开头]";
const MAX_SUMMARY_ERROR_BYTES: usize = 4 * 1024;
const PROXY_LOG_QUEUE_CAPACITY: usize = 512;
const PROXY_LOG_BATCH_SIZE: usize = 64;

static PROXY_LOG_SENDER: OnceLock<SyncSender<ProxyLogCommand>> = OnceLock::new();
static PROXY_LOG_DROPPED_INTERMEDIATE: AtomicU64 = AtomicU64::new(0);
static PROXY_LOG_WORKER_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static PROXY_LOG_COMPLETED_ENQUEUE_FENCE: OnceLock<(Mutex<CompletedEnqueueFence>, Condvar)> =
    OnceLock::new();
static LEGACY_OUTPUT_TOKEN_CACHE: OnceLock<Mutex<HashMap<PathBuf, HashMap<String, Option<u64>>>>> =
    OnceLock::new();
static LEGACY_REQUEST_RESULT_CACHE: OnceLock<
    Mutex<HashMap<PathBuf, HashMap<String, ProxyRequestSummary>>>,
> = OnceLock::new();

#[derive(Default)]
struct CompletedEnqueueFence {
    pending_before_flush: usize,
    flushing: bool,
}

enum ProxyLogCommand {
    Record {
        path: PathBuf,
        record: ProxyRequestRecord,
    },
    Flush(std::sync::mpsc::Sender<std::io::Result<()>>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProxyRequestOutcome {
    Succeeded,
    Failed,
    Incomplete,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRequestAudit {
    #[serde(default)]
    pub upstream_status_code: Option<u16>,
    #[serde(default)]
    pub outcome: Option<ProxyRequestOutcome>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub upstream_attempts: Vec<ProxyRequestAttempt>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// 只记录同一个成功 Responses 终态里同时出现的响应 ID 和型号；不能把失败尝试配给回退后的请求。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_response_model: Option<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRequestAttempt {
    pub attempt: u32,
    pub model: String,
    #[serde(default)]
    pub transport: Option<ProxyRequestTransport>,
    #[serde(default)]
    pub upstream_response_model: Option<String>,
    pub status_code: Option<u16>,
    pub outcome: Option<ProxyRequestOutcome>,
    pub error_code: Option<String>,
    pub error: Option<String>,
}

impl ProxyRequestAudit {
    pub(crate) fn record_attempt(
        &mut self,
        model: &str,
        status_code: Option<u16>,
        error: Option<String>,
    ) {
        self.record_attempt_with_transport(model, ProxyRequestTransport::Http, status_code, error);
    }

    pub(crate) fn record_attempt_with_transport(
        &mut self,
        model: &str,
        transport: ProxyRequestTransport,
        status_code: Option<u16>,
        error: Option<String>,
    ) {
        self.upstream_status_code = status_code;
        self.confirmed_response_model = None;
        self.upstream_attempts.push(ProxyRequestAttempt {
            attempt: self.upstream_attempts.len() as u32 + 1,
            model: model.to_string(),
            transport: Some(transport),
            upstream_response_model: None,
            status_code,
            outcome: (error.is_some()
                || status_code.is_some_and(|status| !(200..300).contains(&status)))
            .then_some(ProxyRequestOutcome::Failed),
            error_code: status_code
                .filter(|status| !(200..300).contains(status))
                .map(|status| format!("upstream_http_{status}")),
            error,
        });
    }

    pub(crate) fn observe_response(&mut self, observer: &UpstreamResponseModelObserver) {
        if let Some(outcome) = observer.outcome {
            self.confirmed_response_model = (outcome == ProxyRequestOutcome::Succeeded)
                .then(|| observer.confirmed_response_model.clone())
                .flatten();
        }
        self.outcome = self.outcome.or(observer.outcome);
        self.error_code = self
            .error_code
            .clone()
            .or_else(|| observer.error_code.clone());
        if let Some(attempt) = self.upstream_attempts.last_mut() {
            if attempt.outcome.is_none() {
                attempt.upstream_response_model = attempt
                    .upstream_response_model
                    .clone()
                    .or_else(|| observer.model());
                attempt.outcome = observer.outcome;
                attempt.error_code = observer.error_code.clone();
                attempt.error = observer.error.clone();
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRequestRecord {
    pub id: String,
    #[serde(flatten, default)]
    pub audit: ProxyRequestAudit,
    #[serde(default = "default_proxy_request_state")]
    pub state: ProxyRequestState,
    #[serde(default = "default_proxy_request_transport")]
    pub transport: ProxyRequestTransport,
    pub timestamp_ms: u64,
    pub method: String,
    pub path: String,
    pub remote_addr: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub upstream_request_model: Option<String>,
    #[serde(default)]
    pub upstream_response_model: Option<String>,
    #[serde(default, alias = "cacheMissCompactionModel")]
    pub independent_compaction_model: Option<String>,
    #[serde(default)]
    pub independent_compaction_usage: Option<LayeredCompactionModelUsage>,
    #[serde(default)]
    pub reasoning_tokens: Option<u64>,
    pub reasoning_effort: Option<String>,
    pub reasoning_source: Option<String>,
    #[serde(default)]
    pub compaction_requested: bool,
    #[serde(default)]
    pub layered_compaction_triggered: bool,
    #[serde(default)]
    pub layered_compaction_retain_tokens: Option<u32>,
    #[serde(default)]
    pub layered_compaction_retained_items: Option<u32>,
    #[serde(default)]
    pub layered_compaction_retained_chars: Option<u32>,
    #[serde(default)]
    pub layered_compaction_before_response_body: Option<String>,
    pub service_tier: Option<String>,
    pub relay_id: Option<String>,
    pub relay_name: Option<String>,
    pub endpoint: Option<String>,
    #[serde(default)]
    pub inbound_protocol: Option<String>,
    #[serde(default)]
    pub outbound_protocol: Option<String>,
    #[serde(default)]
    pub passthrough: Option<bool>,
    #[serde(default)]
    pub upstream_transport: Option<String>,
    #[serde(default)]
    pub fallback_count: Option<u32>,
    pub response_protocol: Option<String>,
    #[serde(default)]
    pub status_code: Option<u16>,
    #[serde(default)]
    pub first_token_ms: Option<u64>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    pub stream: bool,
    pub request_bytes: usize,
    #[serde(default)]
    pub response_bytes: Option<usize>,
    #[serde(default)]
    pub response_captured_bytes: Option<usize>,
    #[serde(default)]
    pub response_truncated: bool,
    pub request_body: String,
    pub response_body: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRequestSummary {
    pub id: String,
    #[serde(flatten, default)]
    pub audit: ProxyRequestAudit,
    #[serde(default = "default_proxy_request_state")]
    pub state: ProxyRequestState,
    #[serde(default = "default_proxy_request_transport")]
    pub transport: ProxyRequestTransport,
    pub timestamp_ms: u64,
    pub method: String,
    pub path: String,
    pub remote_addr: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub upstream_request_model: Option<String>,
    #[serde(default)]
    pub upstream_response_model: Option<String>,
    #[serde(default, alias = "cacheMissCompactionModel")]
    pub independent_compaction_model: Option<String>,
    #[serde(default)]
    pub independent_compaction_usage: Option<LayeredCompactionModelUsage>,
    #[serde(default)]
    pub reasoning_tokens: Option<u64>,
    #[serde(default)]
    pub output_tokens: Option<u64>,
    pub reasoning_effort: Option<String>,
    pub reasoning_source: Option<String>,
    // None identifies indexes written before request-level compaction tracking.
    #[serde(default)]
    pub compaction_requested: Option<bool>,
    #[serde(default)]
    pub layered_compaction_triggered: bool,
    #[serde(default)]
    pub layered_compaction_retain_tokens: Option<u32>,
    #[serde(default)]
    pub layered_compaction_retained_items: Option<u32>,
    #[serde(default)]
    pub layered_compaction_retained_chars: Option<u32>,
    pub service_tier: Option<String>,
    pub relay_id: Option<String>,
    pub relay_name: Option<String>,
    pub endpoint: Option<String>,
    #[serde(default)]
    pub inbound_protocol: Option<String>,
    #[serde(default)]
    pub outbound_protocol: Option<String>,
    #[serde(default)]
    pub passthrough: Option<bool>,
    #[serde(default)]
    pub upstream_transport: Option<String>,
    #[serde(default)]
    pub fallback_count: Option<u32>,
    pub response_protocol: Option<String>,
    #[serde(default)]
    pub status_code: Option<u16>,
    #[serde(default)]
    pub first_token_ms: Option<u64>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    pub stream: bool,
    pub request_bytes: usize,
    #[serde(default)]
    pub response_bytes: Option<usize>,
    #[serde(default)]
    pub response_captured_bytes: Option<usize>,
    #[serde(default)]
    pub response_truncated: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProxyRequestState {
    Pending,
    Completed,
}

fn default_proxy_request_state() -> ProxyRequestState {
    ProxyRequestState::Completed
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyRequestTransport {
    Http,
    Ws,
}

fn default_proxy_request_transport() -> ProxyRequestTransport {
    ProxyRequestTransport::Http
}

#[derive(Debug, Clone)]
pub struct RequestMetadata {
    pub audit: ProxyRequestAudit,
    pub compaction_requested: bool,
    pub model: Option<String>,
    pub upstream_request_model: Option<String>,
    pub upstream_response_model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub reasoning_source: Option<String>,
    pub service_tier: Option<String>,
}

impl From<&ProxyRequestRecord> for ProxyRequestSummary {
    fn from(record: &ProxyRequestRecord) -> Self {
        let (audit, error) = request_result(record);
        Self {
            id: record.id.clone(),
            audit,
            state: record.state,
            transport: record.transport,
            timestamp_ms: record.timestamp_ms,
            method: record.method.clone(),
            path: record.path.clone(),
            remote_addr: record.remote_addr.clone(),
            model: record.model.clone(),
            upstream_request_model: record.upstream_request_model.clone(),
            upstream_response_model: record.upstream_response_model.clone(),
            independent_compaction_model: record.independent_compaction_model.clone(),
            independent_compaction_usage: record.independent_compaction_usage,
            reasoning_tokens: record
                .reasoning_tokens
                .or_else(|| infer_reasoning_tokens_for_summary(record)),
            output_tokens: (record.state == ProxyRequestState::Completed)
                .then(|| extract_output_tokens_from_response_body(record.response_body.as_bytes()))
                .flatten(),
            reasoning_effort: record.reasoning_effort.clone(),
            reasoning_source: record.reasoning_source.clone(),
            compaction_requested: Some(
                record.compaction_requested
                    || record.layered_compaction_triggered
                    || request_body_uses_compaction(&record.request_body),
            ),
            layered_compaction_triggered: record.layered_compaction_triggered,
            layered_compaction_retain_tokens: record.layered_compaction_retain_tokens,
            layered_compaction_retained_items: record.layered_compaction_retained_items,
            layered_compaction_retained_chars: record.layered_compaction_retained_chars,
            service_tier: record.service_tier.clone(),
            relay_id: record.relay_id.clone(),
            relay_name: record.relay_name.clone(),
            endpoint: record.endpoint.clone(),
            inbound_protocol: record.inbound_protocol.clone(),
            outbound_protocol: record
                .outbound_protocol
                .clone()
                .or_else(|| record.response_protocol.clone()),
            passthrough: record.passthrough,
            upstream_transport: record.upstream_transport.clone(),
            fallback_count: record.fallback_count,
            response_protocol: record.response_protocol.clone(),
            status_code: record.status_code,
            first_token_ms: record.first_token_ms,
            duration_ms: record.duration_ms,
            stream: record.stream,
            request_bytes: record.request_bytes,
            response_bytes: record.response_bytes,
            response_captured_bytes: record.response_captured_bytes,
            response_truncated: record.response_truncated,
            error: error
                .as_deref()
                .map(|error| truncate_to_utf8_byte_limit(error, MAX_SUMMARY_ERROR_BYTES)),
        }
    }
}

fn request_uses_compaction(request: &Value) -> bool {
    if crate::layered_compaction::is_any_compaction_request(request) {
        return true;
    }
    let Some(last) = request
        .get("input")
        .or_else(|| request.get("messages"))
        .and_then(Value::as_array)
        .and_then(|items| items.last())
    else {
        return false;
    };
    if last.get("role").and_then(Value::as_str) != Some("user") {
        return false;
    }
    let content = &last["content"];
    let text = content.as_str().map(str::to_owned).unwrap_or_else(|| {
        content
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n")
    });
    let text = text.trim_start();
    text.starts_with(crate::layered_compaction::COMPACTION_PROMPT_PREFIX)
        || (text.starts_with(crate::layered_compaction::COMPACTION_INSTRUCTION_PREFIX)
            && text.contains(crate::layered_compaction::COMPACTION_INSTRUCTION_SUFFIX))
}

fn request_body_uses_compaction(body: &str) -> bool {
    if !body.contains("compaction_trigger")
        && !body.contains(crate::layered_compaction::COMPACTION_PROMPT_PREFIX)
        && !body.contains("[Handoff checkpoint]")
    {
        return false;
    }
    serde_json::from_str::<Value>(body)
        .ok()
        .as_ref()
        .is_some_and(request_uses_compaction)
}

fn infer_reasoning_tokens_for_summary(record: &ProxyRequestRecord) -> Option<u64> {
    if record.response_body.is_empty()
        || !response_body_may_contain_reasoning(&record.response_body)
    {
        return None;
    }
    extract_reasoning_tokens_from_response_body(record.response_body.as_bytes())
}

fn response_body_may_contain_reasoning(response_body: &str) -> bool {
    response_body.contains("reasoning_tokens")
        || response_body.contains("thinking_tokens")
        || response_body.contains("thoughtsTokenCount")
        || response_body.contains("reasoning_content")
        || response_body.contains("reasoning_summary")
        || response_body.contains("\"thinking\"")
}

pub fn current_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub fn extract_request_metadata(request_json: Option<&Value>) -> RequestMetadata {
    let model = request_json
        .and_then(|value| value.get("model"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(ToString::to_string);
    let service_tier = request_json
        .and_then(|value| value.get("service_tier"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(ToString::to_string);
    let reasoning = request_json.and_then(|value| value.get("reasoning"));
    let reasoning_effort = reasoning
        .and_then(|value| value.get("effort"))
        .and_then(Value::as_str)
        .or_else(|| {
            request_json
                .and_then(|value| value.get("reasoning_effort"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            request_json
                .and_then(|value| value.pointer("/output_config/effort"))
                .and_then(Value::as_str)
        })
        .filter(|value| !value.trim().is_empty())
        .map(ToString::to_string);
    let reasoning_source = if reasoning
        .and_then(|value| value.get("effort"))
        .and_then(Value::as_str)
        .is_some()
    {
        Some("reasoning.effort".to_string())
    } else if request_json
        .and_then(|value| value.get("reasoning_effort"))
        .and_then(Value::as_str)
        .is_some()
    {
        Some("reasoning_effort".to_string())
    } else if request_json
        .and_then(|value| value.pointer("/output_config/effort"))
        .and_then(Value::as_str)
        .is_some()
    {
        Some("output_config.effort".to_string())
    } else {
        None
    };

    RequestMetadata {
        audit: ProxyRequestAudit {
            thread_id: request_json
                .and_then(|request| {
                    request
                        .pointer("/metadata/thread_id")
                        .or_else(|| request.pointer("/metadata/session_id"))
                })
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string),
            turn_id: request_json
                .and_then(|request| request.pointer("/metadata/turn_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string),
            ..Default::default()
        },
        compaction_requested: request_json.is_some_and(request_uses_compaction),
        model,
        upstream_request_model: None,
        upstream_response_model: None,
        reasoning_effort,
        reasoning_source,
        service_tier,
    }
}

pub(crate) fn extract_request_metadata_with_context(
    request_json: Option<&Value>,
    context: &crate::request_headers::RequestContext,
) -> RequestMetadata {
    let mut metadata = extract_request_metadata(request_json);
    if let Some(thread_id) = context.log_thread_id() {
        metadata.audit.thread_id = Some(thread_id.to_string());
    }
    metadata.audit.turn_id = metadata.audit.turn_id.or_else(|| context.turn_id());
    metadata
}

fn request_result(record: &ProxyRequestRecord) -> (ProxyRequestAudit, Option<String>) {
    let mut audit = record.audit.clone();
    if record.state == ProxyRequestState::Pending {
        audit.outcome = None;
        audit.confirmed_response_model = None;
        audit.error_code = None;
        return (audit, record.error.clone());
    }
    let mut observer = UpstreamResponseModelObserver::default();
    let protocol = match record.response_protocol.as_deref() {
        Some("chatCompletions" | "chat_completions") => {
            crate::protocol_proxy::UpstreamResponseProtocol::ChatCompletions
        }
        Some("anthropic") => crate::protocol_proxy::UpstreamResponseProtocol::Anthropic,
        Some("gemini") => crate::protocol_proxy::UpstreamResponseProtocol::Gemini,
        _ => crate::protocol_proxy::UpstreamResponseProtocol::Responses,
    };
    observer.observe_json(record.response_body.as_bytes(), protocol);
    observer.observe_sse_chunk(record.response_body.as_bytes(), protocol);
    observer.finish_sse(protocol);
    if record.transport == ProxyRequestTransport::Ws {
        for line in record.response_body.lines() {
            observer.observe_json(line.as_bytes(), protocol);
        }
    }
    audit.observe_response(&observer);
    // response_body 可能已为客户端改写型号。历史摘要只保留传输层亲自观察到的同帧证据。
    audit.confirmed_response_model = record.audit.confirmed_response_model.clone();
    audit.outcome = observer.outcome.or(audit.outcome);
    audit.error_code = observer.error_code.clone().or(audit.error_code);
    let error = record.error.clone().or(observer.error).or_else(|| {
        (audit.outcome == Some(ProxyRequestOutcome::Failed))
            .then(|| {
                audit
                    .upstream_attempts
                    .last()
                    .and_then(|attempt| attempt.error.clone())
            })
            .flatten()
    });
    audit.outcome = if record.status_code == Some(499) {
        Some(ProxyRequestOutcome::Incomplete)
    } else if error.is_some()
        || record
            .status_code
            .is_some_and(|status| !(200..300).contains(&status))
    {
        Some(ProxyRequestOutcome::Failed)
    } else {
        audit.outcome.or_else(|| {
            (record.stream && !audit.upstream_attempts.is_empty())
                .then_some(ProxyRequestOutcome::Incomplete)
        })
    };
    if let Some(attempt) = audit.upstream_attempts.last_mut()
        && attempt.outcome.is_none()
    {
        attempt.outcome = audit.outcome;
        attempt.error_code = audit.error_code.clone();
        attempt.error = error.clone();
    }
    (audit, error)
}

const MAX_OBSERVED_MODEL_CHARS: usize = 200;
const MAX_SSE_MODEL_LINE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct UpstreamResponseModelObserver {
    confirmed_response_model: Option<(String, String)>,
    first: Option<String>,
    terminal: Option<String>,
    pub(crate) outcome: Option<ProxyRequestOutcome>,
    pub(crate) error_code: Option<String>,
    pub(crate) error: Option<String>,
    pending_line: Vec<u8>,
    event_type: String,
    data: String,
    skipping_line: bool,
    skipping_frame: bool,
}

impl UpstreamResponseModelObserver {
    pub(crate) fn model(&self) -> Option<String> {
        self.terminal.clone().or_else(|| self.first.clone())
    }

    pub(crate) fn confirmed_response_model(&self) -> Option<(String, String)> {
        self.confirmed_response_model.clone()
    }

    pub(crate) fn observe_json(
        &mut self,
        body: &[u8],
        protocol: crate::protocol_proxy::UpstreamResponseProtocol,
    ) {
        if let Ok(value) = serde_json::from_slice::<Value>(body) {
            self.observe_value(&value, protocol, None);
        }
    }

    pub(crate) fn observe_value(
        &mut self,
        value: &Value,
        protocol: crate::protocol_proxy::UpstreamResponseProtocol,
        event_type: Option<&str>,
    ) {
        use crate::protocol_proxy::UpstreamResponseProtocol;
        let event_type = event_type
            .filter(|event| !event.is_empty())
            .or_else(|| value.get("type").and_then(Value::as_str))
            .unwrap_or_default();
        let response = value
            .get("response")
            .filter(|value| value.is_object())
            .unwrap_or(value);
        let error = response.get("error").filter(|error| !error.is_null());
        let status = response.get("status").and_then(Value::as_str);
        if error.is_some()
            || matches!(event_type, "response.failed" | "error")
            || status == Some("failed")
        {
            self.outcome = Some(ProxyRequestOutcome::Failed);
            self.error_code = error
                .and_then(|error| error.get("code").or_else(|| error.get("type")))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            self.error = error
                .and_then(|error| error.get("message"))
                .or_else(|| response.get("message"))
                .and_then(Value::as_str)
                .map(|message| truncate_to_utf8_byte_limit(message, MAX_SUMMARY_ERROR_BYTES))
                .or_else(|| Some("上游返回失败".to_string()));
        } else if matches!(
            event_type,
            "response.incomplete" | "response.cancelled" | "response.canceled"
        ) || matches!(status, Some("incomplete" | "cancelled" | "canceled"))
        {
            self.outcome = Some(ProxyRequestOutcome::Incomplete);
            self.error_code = response
                .pointer("/incomplete_details/reason")
                .and_then(Value::as_str)
                .map(ToString::to_string);
        } else if !matches!(
            self.outcome,
            Some(ProxyRequestOutcome::Failed | ProxyRequestOutcome::Incomplete)
        ) && (status == Some("completed")
            || matches!(
                event_type,
                "response.completed" | "message_stop" | "interaction.completed"
            )
            || value.get("object").and_then(Value::as_str) == Some("chat.completion")
            || value.get("object").and_then(Value::as_str) == Some("response.compaction")
            || (matches!(protocol, UpstreamResponseProtocol::ChatCompletions)
                && value
                    .get("choices")
                    .and_then(Value::as_array)
                    .is_some_and(|choices| {
                        choices.iter().any(|choice| {
                            choice
                                .get("finish_reason")
                                .is_some_and(|reason| !reason.is_null())
                        })
                    }))
            || (matches!(protocol, UpstreamResponseProtocol::Anthropic)
                && value.get("type").and_then(Value::as_str) == Some("message"))
            || (matches!(protocol, UpstreamResponseProtocol::Gemini)
                && value
                    .get("candidates")
                    .and_then(Value::as_array)
                    .is_some_and(|candidates| {
                        candidates.iter().any(|candidate| {
                            candidate
                                .get("finishReason")
                                .and_then(Value::as_str)
                                .is_some_and(|reason| !reason.trim().is_empty())
                        })
                    })))
        {
            self.outcome = Some(ProxyRequestOutcome::Succeeded);
        }
        if matches!(protocol, UpstreamResponseProtocol::Responses)
            && self.outcome == Some(ProxyRequestOutcome::Succeeded)
            && (event_type == "response.completed"
                || status == Some("completed")
                || response["object"] == "response.compaction")
        {
            let bounded = |key: &str| {
                response[key]
                    .as_str()
                    .filter(|s| {
                        !s.trim().is_empty() && s.len() <= 200 && !s.chars().any(char::is_control)
                    })
                    .map(str::to_owned)
            };
            self.confirmed_response_model = bounded("id").zip(bounded("model"));
        }
        let candidates = match protocol {
            UpstreamResponseProtocol::Responses => {
                [value.pointer("/response/model"), value.get("model"), None]
            }
            UpstreamResponseProtocol::ChatCompletions => {
                [value.get("model"), value.pointer("/response/model"), None]
            }
            UpstreamResponseProtocol::Anthropic => {
                [value.pointer("/message/model"), value.get("model"), None]
            }
            UpstreamResponseProtocol::Gemini => [
                value.get("modelVersion"),
                value.pointer("/interaction/model"),
                value.get("model"),
            ],
        };
        let model = candidates
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .find(|model| !model.is_empty());
        let Some(model) = model else {
            return;
        };
        let model = model.chars().take(MAX_OBSERVED_MODEL_CHARS).collect();
        if matches!(
            event_type,
            "response.completed"
                | "response.done"
                | "response.failed"
                | "response.incomplete"
                | "response.cancelled"
                | "response.canceled"
                | "interaction.completed"
        ) {
            self.terminal = Some(model);
        } else if self.first.is_none() {
            self.first = Some(model);
        }
    }

    pub(crate) fn observe_sse_chunk(
        &mut self,
        chunk: &[u8],
        protocol: crate::protocol_proxy::UpstreamResponseProtocol,
    ) {
        for segment in chunk.split_inclusive(|byte| *byte == b'\n') {
            if self.skipping_line {
                if segment.ends_with(b"\n") {
                    self.skipping_line = false;
                }
                continue;
            }
            if self.pending_line.len() + segment.len() > MAX_SSE_MODEL_LINE_BYTES {
                self.pending_line.clear();
                self.skipping_line = !segment.ends_with(b"\n");
                self.skipping_frame = true;
                continue;
            }
            self.pending_line.extend_from_slice(segment);
            if self.pending_line.ends_with(b"\n") {
                let line = self.pending_line[..self.pending_line.len() - 1].to_vec();
                self.pending_line.clear();
                self.observe_sse_line(&line, protocol);
            }
        }
    }

    pub(crate) fn finish_sse(&mut self, protocol: crate::protocol_proxy::UpstreamResponseProtocol) {
        if !self.pending_line.is_empty() && !self.skipping_line {
            let line = std::mem::take(&mut self.pending_line);
            self.observe_sse_line(&line, protocol);
        }
        self.flush_sse_frame(protocol);
    }

    fn observe_sse_line(
        &mut self,
        line: &[u8],
        protocol: crate::protocol_proxy::UpstreamResponseProtocol,
    ) {
        let line = String::from_utf8_lossy(line);
        let line = line.trim_end_matches('\r');
        if self.skipping_frame {
            if line.is_empty() {
                self.skipping_frame = false;
                self.data.clear();
                self.event_type.clear();
            }
            return;
        }
        if line.is_empty() {
            self.flush_sse_frame(protocol);
        } else if let Some(event) = line.strip_prefix("event:") {
            self.event_type = event.trim().to_string();
        } else if let Some(data) = line.strip_prefix("data:") {
            if self.data.len() + data.len() > MAX_SSE_MODEL_LINE_BYTES {
                self.skipping_frame = true;
                self.data.clear();
                return;
            }
            if !self.data.is_empty() {
                self.data.push('\n');
            }
            self.data.push_str(data.trim_start());
        }
    }

    fn flush_sse_frame(&mut self, protocol: crate::protocol_proxy::UpstreamResponseProtocol) {
        if self.data.trim() == "[DONE]"
            && protocol == crate::protocol_proxy::UpstreamResponseProtocol::ChatCompletions
            && self.outcome.is_none()
        {
            self.outcome = Some(ProxyRequestOutcome::Succeeded);
        }
        if let Ok(value) = serde_json::from_str::<Value>(&self.data) {
            let event_type = self.event_type.clone();
            self.observe_value(&value, protocol, Some(&event_type));
        }
        self.data.clear();
        self.event_type.clear();
    }
}

pub fn append_capture(buffer: &mut Vec<u8>, bytes: &[u8]) -> bool {
    append_capture_with_limit(buffer, bytes, captured_response_limit())
}

fn captured_response_limit() -> usize {
    static CAPTURE_LIMIT: OnceLock<usize> = OnceLock::new();
    *CAPTURE_LIMIT.get_or_init(|| {
        std::env::var(FULL_CAPTURE_ENV)
            .ok()
            .filter(|value| {
                matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes" | "on"
                )
            })
            .map(|_| MAX_CAPTURED_RESPONSE_BYTES)
            .unwrap_or(DEFAULT_CAPTURED_RESPONSE_BYTES)
    })
}

fn append_capture_with_limit(buffer: &mut Vec<u8>, bytes: &[u8], limit: usize) -> bool {
    if bytes.is_empty() {
        return false;
    }
    if limit == 0 {
        return true;
    }
    if buffer.len().saturating_add(bytes.len()) <= limit {
        buffer.extend_from_slice(bytes);
        return false;
    }

    let head_limit = CAPTURE_HEAD_BYTES.min(limit / 2);
    let mut remaining_bytes = bytes;
    if buffer.len() < head_limit {
        let head_take = (head_limit - buffer.len()).min(remaining_bytes.len());
        buffer.extend_from_slice(&remaining_bytes[..head_take]);
        remaining_bytes = &remaining_bytes[head_take..];
    }

    let tail_limit = limit.saturating_sub(head_limit);
    if tail_limit == 0 {
        buffer.truncate(head_limit);
        return true;
    }
    if remaining_bytes.len() >= tail_limit {
        buffer.truncate(head_limit);
        buffer.extend_from_slice(&remaining_bytes[remaining_bytes.len() - tail_limit..]);
        return true;
    }

    let retained_old_tail = tail_limit.saturating_sub(remaining_bytes.len());
    let old_tail_start = buffer
        .len()
        .saturating_sub(retained_old_tail)
        .max(head_limit);
    let old_tail = buffer[old_tail_start..].to_vec();
    buffer.truncate(head_limit);
    buffer.extend_from_slice(&old_tail);
    buffer.extend_from_slice(remaining_bytes);
    true
}

pub fn extract_reasoning_tokens_from_response_body(body: &[u8]) -> Option<u64> {
    let text = String::from_utf8_lossy(body);
    if let Ok(value) = serde_json::from_str::<Value>(&text) {
        return find_reasoning_tokens(&value)
            .filter(|tokens| *tokens > 0)
            .or_else(|| estimate_reasoning_tokens_from_value(&value))
            .or_else(|| find_reasoning_tokens(&value));
    }

    let mut exact_tokens = None;
    let mut terminal_texts = Vec::new();
    let mut done_texts = BTreeMap::new();
    let mut delta_texts = BTreeMap::new();
    let mut fallback_texts = Vec::new();

    for value in text.lines().filter_map(parse_sse_data_line) {
        if let Some(tokens) = find_reasoning_tokens(&value) {
            exact_tokens = Some(exact_tokens.unwrap_or(0).max(tokens));
        }
        collect_sse_reasoning_texts(
            &value,
            &mut terminal_texts,
            &mut done_texts,
            &mut delta_texts,
            &mut fallback_texts,
        );
    }

    exact_tokens
        .filter(|tokens| *tokens > 0)
        .or_else(|| estimate_reasoning_tokens_from_texts(&terminal_texts))
        .or_else(|| estimate_reasoning_tokens_from_texts(done_texts.values()))
        .or_else(|| estimate_reasoning_tokens_from_texts(delta_texts.values()))
        .or_else(|| estimate_reasoning_tokens_from_texts(&fallback_texts))
        .or(exact_tokens)
}

pub(crate) fn extract_output_tokens_from_response_body(body: &[u8]) -> Option<u64> {
    let text = String::from_utf8_lossy(body);
    if let Ok(value) = serde_json::from_str::<Value>(&text) {
        return output_tokens_from_usage(&value);
    }
    text.lines()
        .filter_map(|line| {
            parse_sse_data_line(line).or_else(|| serde_json::from_str::<Value>(line.trim()).ok())
        })
        .filter_map(|event| output_tokens_from_usage(&event))
        .max()
}

fn output_tokens_from_usage(value: &Value) -> Option<u64> {
    value
        .get("usage")
        .and_then(|usage| {
            usage
                .get("output_tokens")
                .or_else(|| usage.get("completion_tokens"))
        })
        .and_then(value_to_u64)
        .or_else(|| value.get("response").and_then(output_tokens_from_usage))
        .or_else(|| value.get("message").and_then(output_tokens_from_usage))
}

pub fn append_record(record: &ProxyRequestRecord) -> std::io::Result<()> {
    let path = default_log_path();
    append_record_at_path(&path, record)
}

pub fn enqueue_record(record: &ProxyRequestRecord) -> std::io::Result<()> {
    if crate::paths::proxy_log_path_for_tests().is_some() {
        return append_record(record);
    }
    let command = ProxyLogCommand::Record {
        path: default_log_path(),
        record: record.clone(),
    };
    let sender = proxy_log_sender();
    if record.state == ProxyRequestState::Completed {
        sender
            .send(command)
            .map_err(|_| std::io::Error::other("proxy log worker stopped"))
    } else {
        match sender.try_send(command) {
            Ok(()) => Ok(()),
            Err(TrySendError::Full(_)) => {
                let dropped = PROXY_LOG_DROPPED_INTERMEDIATE.fetch_add(1, Ordering::Relaxed) + 1;
                if dropped.is_power_of_two() {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "helper.local_proxy_log_intermediate_dropped",
                        serde_json::json!({
                            "dropped_intermediate": dropped,
                            "queue_capacity": PROXY_LOG_QUEUE_CAPACITY
                        }),
                    );
                }
                Ok(())
            }
            Err(TrySendError::Disconnected(_)) => {
                Err(std::io::Error::other("proxy log worker stopped"))
            }
        }
    }
}

pub fn enqueue_record_nonblocking(record: &ProxyRequestRecord) -> std::io::Result<()> {
    if let Some(path) = crate::paths::proxy_log_path_for_tests() {
        return append_record_at_path(&path, record);
    }
    enqueue_record_nonblocking_at_path(record, default_log_path())
}

fn enqueue_record_nonblocking_at_path(
    record: &ProxyRequestRecord,
    path: PathBuf,
) -> std::io::Result<()> {
    if record.state != ProxyRequestState::Completed {
        return enqueue_record(record);
    }
    let record = record.clone();
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return enqueue_record(&record);
    };
    let sender = proxy_log_sender();
    let tracked_before_flush = {
        let (lock, _) = completed_enqueue_fence();
        let mut fence = lock.lock().unwrap();
        if fence.flushing {
            false
        } else {
            fence.pending_before_flush += 1;
            true
        }
    };
    runtime.spawn_blocking(move || {
        let result = sender
            .send(ProxyLogCommand::Record {
                path,
                record: record.clone(),
            })
            .map_err(|_| std::io::Error::other("proxy log worker stopped"));
        if tracked_before_flush {
            complete_completed_enqueue_fence();
        }
        if let Err(error) = result {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "helper.local_proxy_log_background_enqueue_failed",
                serde_json::json!({
                    "id": record.id,
                    "error": error.to_string()
                }),
            );
        }
    });
    Ok(())
}

pub fn dropped_intermediate_record_count() -> u64 {
    PROXY_LOG_DROPPED_INTERMEDIATE.load(Ordering::Relaxed)
}

pub fn flush_pending_records() -> std::io::Result<()> {
    let Some(sender) = PROXY_LOG_SENDER.get() else {
        return Ok(());
    };
    wait_for_completed_enqueue_fence();
    let (reply_tx, reply_rx) = std::sync::mpsc::channel();
    let send_result = sender
        .send(ProxyLogCommand::Flush(reply_tx))
        .map_err(|_| std::io::Error::other("proxy log worker stopped"));
    release_completed_enqueue_fence();
    send_result?;
    reply_rx
        .recv()
        .map_err(|_| std::io::Error::other("proxy log worker stopped"))?
}

fn completed_enqueue_fence() -> &'static (Mutex<CompletedEnqueueFence>, Condvar) {
    PROXY_LOG_COMPLETED_ENQUEUE_FENCE
        .get_or_init(|| (Mutex::new(CompletedEnqueueFence::default()), Condvar::new()))
}

fn complete_completed_enqueue_fence() {
    let (lock, ready) = completed_enqueue_fence();
    let mut fence = lock.lock().unwrap();
    fence.pending_before_flush = fence.pending_before_flush.saturating_sub(1);
    ready.notify_all();
}

fn wait_for_completed_enqueue_fence() {
    let (lock, ready) = completed_enqueue_fence();
    let mut fence = lock.lock().unwrap();
    while fence.flushing || fence.pending_before_flush > 0 {
        fence = ready.wait(fence).unwrap();
    }
    fence.flushing = true;
}

fn release_completed_enqueue_fence() {
    let (lock, ready) = completed_enqueue_fence();
    let mut fence = lock.lock().unwrap();
    fence.flushing = false;
    ready.notify_all();
}

fn append_record_at_path(path: &Path, record: &ProxyRequestRecord) -> std::io::Result<()> {
    append_records_at_path(path, std::slice::from_ref(record))
}

fn append_records_at_path(path: &Path, records: &[ProxyRequestRecord]) -> std::io::Result<()> {
    if records.is_empty() {
        return Ok(());
    }
    let lock = open_index_lock(path)?;
    lock.lock_exclusive()?;
    let result: std::io::Result<()> = (|| {
        let index = read_proxy_index(path)?;
        let recovered_index =
            index.needs_repair && (index.size_bytes > 0 || !index.updates.is_empty());
        for record in index.legacy_records.iter().rev() {
            if !detail_record_path(path, &record.id).exists() {
                write_detail_record(path, record)?;
            }
        }
        let mut updates = index.updates;
        let mut appended = Vec::new();
        for record in records {
            write_detail_record(path, record)?;
            let summary = ProxyRequestSummary::from(record);
            serde_json::to_writer(&mut appended, &summary).map_err(std::io::Error::other)?;
            appended.push(b'\n');
            updates.push(summary);
        }
        let update_count = updates.len();
        let mut summaries = dedupe_summaries(updates);
        sort_summaries(&mut summaries);
        let before_count = summaries.len();
        let mut completed_count = 0;
        let mut removed = Vec::new();
        summaries.retain(|summary| {
            if summary.state == ProxyRequestState::Completed {
                completed_count += 1;
                if completed_count > RUNTIME_RETAINED_RECORDS {
                    removed.push(summary.clone());
                    return false;
                }
            }
            true
        });
        let size_triggered =
            index.size_bytes.saturating_add(appended.len() as u64) > PROXY_INDEX_COMPACT_BYTES;
        let updates_triggered = update_count > MAX_PROXY_INDEX_UPDATES;
        let after_bytes = if index.needs_repair
            || index.needs_header_upgrade
            || !removed.is_empty()
            || size_triggered
            || updates_triggered
            || records.len() > 1
        {
            write_summaries_to_index(path, &summaries)?
        } else {
            let mut file = OpenOptions::new().append(true).open(path)?;
            file.write_all(&appended)?;
            file.flush()?;
            index.size_bytes + appended.len() as u64
        };
        if !removed.is_empty() || size_triggered || updates_triggered || recovered_index {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "helper.local_proxy_log_maintenance",
                serde_json::json!({
                    "recovered_index": recovered_index,
                    "size_triggered": size_triggered,
                    "updates_triggered": updates_triggered,
                    "before_count": before_count,
                    "after_count": summaries.len(),
                    "removed_count": removed.len(),
                    "before_bytes": index.size_bytes,
                    "after_bytes": after_bytes,
                    "over_compaction_threshold": after_bytes > PROXY_INDEX_COMPACT_BYTES
                }),
            );
        }
        remove_detail_records(path, &removed)?;
        if records
            .iter()
            .any(|record| record.state == ProxyRequestState::Completed)
        {
            trim_old_request_bodies(path, &summaries, FULL_DETAIL_BUDGET_BYTES);
        }
        Ok(())
    })();
    let unlock_result = lock.unlock();
    result?;
    unlock_result
}

pub fn read_summaries(limit: usize) -> std::io::Result<Vec<ProxyRequestSummary>> {
    flush_pending_records()?;
    let path = default_log_path();
    read_summaries_at_path(&path, limit)
}

/// Harness 只能用已确认压缩的 (thread, turn, response) 取回实际型号，不开放代理日志或正文。
pub fn confirmed_response_models(thread: &str) -> BTreeMap<(String, String), Option<String>> {
    confirmed_response_models_at(&default_log_path(), thread)
}

fn confirmed_index_rows(path: &Path) -> Option<Vec<ProxyRequestSummary>> {
    // 只读有界摘要，不取正文、不回填旧日志、不刷写队列。
    if !fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() <= PROXY_INDEX_COMPACT_BYTES * 2) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    use std::io::{BufRead, BufReader};
    let mut lines = BufReader::new(file.take(PROXY_INDEX_COMPACT_BYTES * 2)).lines();
    if !lines
        .next()
        .is_some_and(|l| l.is_ok_and(|s| is_supported_index_header_line(&s)))
    {
        return None;
    }
    let mut rows = Vec::new();
    for line in lines {
        // 先以请求 ID 去重，再检查成功；后续没有型号或失败的记录也能否决旧证据。
        let line = line.ok()?;
        let s = serde_json::from_str::<ProxyRequestSummary>(&line).ok()?;
        rows.push(s);
    }
    Some(dedupe_summaries(rows))
}

fn confirmed_response_models_at(
    path: &Path,
    thread: &str,
) -> BTreeMap<(String, String), Option<String>> {
    let mut out = BTreeMap::new();
    for s in confirmed_index_rows(path).unwrap_or_default() {
        if s.audit.thread_id.as_deref() != Some(thread)
            || s.audit.outcome != Some(ProxyRequestOutcome::Succeeded)
            || s.state != ProxyRequestState::Completed
        {
            continue;
        }
        if let (Some(turn), Some((id, model))) = (s.audit.turn_id, s.audit.confirmed_response_model)
        {
            out.entry((turn, id))
                .and_modify(|old: &mut Option<String>| {
                    if old.as_ref() != Some(&model) {
                        *old = None;
                    }
                })
                .or_insert(Some(model));
        }
    }
    out
}

type RequestTimingIndex =
    BTreeMap<(String, String), Option<(Option<String>, u64, u64, Option<u64>)>>;

fn load_request_timing_index(path: &Path) -> Option<std::sync::Arc<RequestTimingIndex>> {
    type Cached = (
        PathBuf,
        u64,
        std::time::SystemTime,
        std::sync::Arc<RequestTimingIndex>,
    );
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<Cached>>> =
        std::sync::OnceLock::new();
    let path = path.to_path_buf();
    let meta = fs::metadata(&path).ok()?;
    let stamp = meta.modified().ok()?;
    let cache = CACHE.get_or_init(Default::default);
    let cached = cache
        .lock()
        .ok()?
        .as_ref()
        .filter(|(p, n, t, _)| p == &path && *n == meta.len() && *t == stamp)
        .map(|e| e.3.clone());
    if let Some(map) = cached {
        return Some(map);
    }
    let mut map = RequestTimingIndex::new();
    for s in confirmed_index_rows(&path)? {
        if s.state != ProxyRequestState::Completed
            || s.audit.outcome != Some(ProxyRequestOutcome::Succeeded)
            || !s.status_code.is_some_and(|c| (200..300).contains(&c))
            || s.fallback_count != Some(0)
            || s.compaction_requested != Some(false)
            || s.layered_compaction_triggered
            || s.error.is_some()
        {
            continue;
        }
        if let (Some(thread), Some((resp, _)), Some(output), Some(ms)) = (
            s.audit.thread_id,
            s.audit.confirmed_response_model,
            s.output_tokens,
            s.duration_ms.filter(|n| *n > 0),
        ) {
            let first_token_ms = s.first_token_ms.filter(|&ft| ft <= ms);
            map.entry((thread, resp))
                .and_modify(|v| *v = None)
                .or_insert(Some((s.audit.turn_id, output, ms, first_token_ms)));
        }
    }
    let after = fs::metadata(&path).ok()?;
    if after.len() != meta.len() || after.modified().ok()? != stamp {
        return None;
    }
    let index = std::sync::Arc::new(map);
    *cache.lock().ok()? = Some((path, meta.len(), stamp, index.clone()));
    Some(index)
}

fn match_timing_rows_in_index(
    index: &RequestTimingIndex,
    thread: &str,
    turn: &str,
    outputs: &BTreeMap<String, Option<u64>>,
) -> BTreeMap<String, (u64, u64, Option<u64>)> {
    let mut matched = BTreeMap::new();
    for (id, expected) in outputs {
        let Some(Some((owner, out, duration, first_token_ms))) =
            index.get(&(thread.to_owned(), id.clone()))
        else {
            continue;
        };
        if expected != &Some(*out) || owner.as_deref().is_some_and(|o| o != turn) {
            continue;
        }
        matched.insert(id.to_owned(), (*out, *duration, *first_token_ms));
    }
    matched
}

/// 只返回同线程、同一响应 ID 与输出量严格匹配的成功代理摘要（output、duration_ms、first_token_ms）。不取正文，不按时间近似匹配。
pub fn matched_request_timing_rows(
    path: &Path,
    thread: &str,
    turn: &str,
    outputs: &BTreeMap<String, Option<u64>>,
) -> Option<BTreeMap<String, (u64, u64, Option<u64>)>> {
    if outputs.is_empty() {
        return None;
    }
    let index = load_request_timing_index(path)?;
    let matched = match_timing_rows_in_index(&index, thread, turn, outputs);
    (!matched.is_empty()).then_some(matched)
}

/// 批量按轮次返回同线程内严格匹配的成功代理摘要，单次读取/核验索引缓存供多轮平均速度汇总复用。
pub fn matched_thread_request_timing_rows(
    path: &Path,
    thread: &str,
    turn_outputs: &BTreeMap<String, BTreeMap<String, Option<u64>>>,
) -> Option<BTreeMap<String, BTreeMap<String, (u64, u64, Option<u64>)>>> {
    if turn_outputs.is_empty() || turn_outputs.values().all(BTreeMap::is_empty) {
        return None;
    }
    let index = load_request_timing_index(path)?;
    let mut by_turn = BTreeMap::new();
    for (turn, outputs) in turn_outputs {
        if outputs.is_empty() {
            continue;
        }
        let matched = match_timing_rows_in_index(&index, thread, turn, outputs);
        if !matched.is_empty() {
            by_turn.insert(turn.clone(), matched);
        }
    }
    (!by_turn.is_empty()).then_some(by_turn)
}

pub fn find_record(id: &str) -> std::io::Result<Option<ProxyRequestRecord>> {
    flush_pending_records()?;
    let path = default_log_path();
    find_record_at_path(&path, id)
}

pub fn clear_records() -> std::io::Result<()> {
    flush_pending_records()?;
    let path = default_log_path();
    clear_records_at_path(&path)
}

fn clear_records_at_path(path: &Path) -> std::io::Result<()> {
    let lock = open_index_lock(path)?;
    lock.lock_exclusive()?;
    let result = (|| {
        write_summaries_to_index(path, &[])?;
        clear_detail_directory(path)
    })();
    let unlock_result = lock.unlock();
    result?;
    unlock_result
}

fn proxy_log_sender() -> &'static SyncSender<ProxyLogCommand> {
    PROXY_LOG_SENDER.get_or_init(|| {
        let (sender, receiver) = sync_channel(PROXY_LOG_QUEUE_CAPACITY);
        std::thread::Builder::new()
            .name("elves-proxy-log".to_string())
            .spawn(move || run_proxy_log_worker(receiver))
            .expect("proxy log worker should start");
        sender
    })
}

fn run_proxy_log_worker(receiver: Receiver<ProxyLogCommand>) {
    while let Ok(command) = receiver.recv() {
        match command {
            ProxyLogCommand::Record { path, record } => {
                let mut batch = vec![(path, record)];
                let mut flush_replies = Vec::new();
                while batch.len() < PROXY_LOG_BATCH_SIZE {
                    match receiver.try_recv() {
                        Ok(ProxyLogCommand::Record { path, record }) => {
                            batch.push((path, record));
                        }
                        Ok(ProxyLogCommand::Flush(reply)) => flush_replies.push(reply),
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => break,
                    }
                }
                let result = write_proxy_log_batch(batch);
                if let Err(error) = &result {
                    *proxy_log_worker_error().lock().unwrap() = Some(error.to_string());
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "helper.local_proxy_log_worker_failed",
                        serde_json::json!({ "error": error.to_string() }),
                    );
                }
                for reply in flush_replies {
                    let _ = reply.send(clone_io_result(&result));
                }
            }
            ProxyLogCommand::Flush(reply) => {
                let result = proxy_log_worker_error()
                    .lock()
                    .unwrap()
                    .take()
                    .map_or(Ok(()), |error| Err(std::io::Error::other(error)));
                let _ = reply.send(result);
            }
        }
    }
}

fn write_proxy_log_batch(batch: Vec<(PathBuf, ProxyRequestRecord)>) -> std::io::Result<()> {
    let mut grouped = BTreeMap::<PathBuf, HashMap<String, ProxyRequestRecord>>::new();
    for (path, record) in batch {
        grouped
            .entry(path)
            .or_default()
            .insert(record.id.clone(), record);
    }
    for (path, records) in grouped {
        append_records_at_path(&path, &records.into_values().collect::<Vec<_>>())?;
    }
    Ok(())
}

fn proxy_log_worker_error() -> &'static Mutex<Option<String>> {
    PROXY_LOG_WORKER_ERROR.get_or_init(|| Mutex::new(None))
}

fn clone_io_result(result: &std::io::Result<()>) -> std::io::Result<()> {
    result
        .as_ref()
        .map(|_| ())
        .map_err(|error| std::io::Error::new(error.kind(), error.to_string()))
}

pub fn default_log_path() -> PathBuf {
    crate::paths::default_proxy_log_path()
}

fn read_summaries_at_path(path: &Path, limit: usize) -> std::io::Result<Vec<ProxyRequestSummary>> {
    let lock = open_index_lock(path)?;
    lock.lock_shared()?;
    let result: std::io::Result<Vec<ProxyRequestSummary>> = (|| {
        let mut summaries = dedupe_summaries(read_proxy_index(path)?.updates);
        sort_summaries(&mut summaries);
        summaries.truncate(limit);
        Ok(summaries)
    })();
    let unlock_result = lock.unlock();
    let mut summaries = result?;
    unlock_result?;
    backfill_legacy_output_tokens(path, &mut summaries);
    backfill_legacy_request_result(path, &mut summaries);
    Ok(summaries)
}

fn backfill_legacy_request_result(path: &Path, summaries: &mut [ProxyRequestSummary]) {
    if !summaries.iter().any(needs_legacy_request_result) {
        return;
    }
    let cache = LEGACY_REQUEST_RESULT_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut cache = cache.lock().unwrap();
    if cache.len() > 4 && !cache.contains_key(path) {
        cache.clear();
    }
    let path_cache = cache.entry(path.to_path_buf()).or_default();
    let completed_ids: HashSet<_> = summaries
        .iter()
        .filter(|summary| summary.state == ProxyRequestState::Completed)
        .map(|summary| summary.id.as_str())
        .collect();
    path_cache.retain(|id, _| completed_ids.contains(id.as_str()));
    for summary in summaries
        .iter_mut()
        .filter(|summary| needs_legacy_request_result(summary))
    {
        let result = if let Some(cached) = path_cache.get(&summary.id) {
            cached.clone()
        } else {
            let Ok(Some(record)) = read_detail_record_at_path(path, &summary.id) else {
                continue;
            };
            let result = ProxyRequestSummary::from(&record);
            if summary.state == ProxyRequestState::Completed {
                path_cache.insert(summary.id.clone(), result.clone());
            }
            result
        };
        summary.compaction_requested = result.compaction_requested;
        summary.audit = result.audit;
        summary.error = result.error;
    }
}

fn needs_legacy_request_result(summary: &ProxyRequestSummary) -> bool {
    summary.compaction_requested.is_none()
        || (summary.state == ProxyRequestState::Completed && summary.audit.outcome.is_none())
}

fn backfill_legacy_output_tokens(path: &Path, summaries: &mut [ProxyRequestSummary]) {
    if !summaries.iter().any(needs_legacy_output_tokens) {
        return;
    }
    let cache = LEGACY_OUTPUT_TOKEN_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut cache = cache.lock().unwrap();
    if cache.len() > 4 && !cache.contains_key(path) {
        cache.clear();
    }
    let path_cache = cache.entry(path.to_path_buf()).or_default();
    let visible_ids: HashSet<_> = summaries
        .iter()
        .map(|summary| summary.id.as_str())
        .collect();
    path_cache.retain(|id, _| visible_ids.contains(id.as_str()));

    for summary in summaries
        .iter_mut()
        .filter(|summary| needs_legacy_output_tokens(summary))
    {
        if let Some(tokens) = path_cache.get(&summary.id) {
            summary.output_tokens = *tokens;
            continue;
        }
        if let Ok(record) = read_detail_record_at_path(path, &summary.id) {
            let tokens = record.and_then(|record| {
                (record.state == ProxyRequestState::Completed)
                    .then(|| {
                        extract_output_tokens_from_response_body(record.response_body.as_bytes())
                    })
                    .flatten()
            });
            path_cache.insert(summary.id.clone(), tokens);
            summary.output_tokens = tokens;
        }
    }
}

fn needs_legacy_output_tokens(summary: &ProxyRequestSummary) -> bool {
    summary.state == ProxyRequestState::Completed
        && summary.output_tokens.is_none()
        && summary.duration_ms.is_some()
        && summary
            .status_code
            .is_some_and(|status| (200..300).contains(&status))
}

fn find_record_at_path(path: &Path, id: &str) -> std::io::Result<Option<ProxyRequestRecord>> {
    let lock = open_index_lock(path)?;
    lock.lock_shared()?;
    let result = (|| {
        let index = read_proxy_index(path)?;
        Ok::<_, std::io::Error>(read_detail_record_at_path(path, id)?.or_else(|| {
            index
                .legacy_records
                .into_iter()
                .rev()
                .find(|record| record.id == id)
        }))
    })();
    let unlock_result = lock.unlock();
    let mut record = result?;
    unlock_result?;

    if let Some(record) = record.as_mut() {
        record.compaction_requested |= request_body_uses_compaction(&record.request_body);
        let (audit, error) = request_result(record);
        record.audit = audit;
        record.error = error;
    }
    Ok(record)
}

fn read_detail_record_at_path(
    path: &Path,
    id: &str,
) -> std::io::Result<Option<ProxyRequestRecord>> {
    let detail_path = detail_record_path(path, id);
    let mut detail_file = match fs::File::open(detail_path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    detail_file.lock_shared()?;
    let mut text = String::new();
    let read_result = detail_file.read_to_string(&mut text);
    let unlock_result = detail_file.unlock();
    read_result?;
    unlock_result?;
    serde_json::from_str::<ProxyRequestRecord>(&text)
        .map(Some)
        .map_err(std::io::Error::other)
}

fn open_index_lock(path: &Path) -> std::io::Result<fs::File> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        // The lock must survive atomic replacement of the index.
        .open(path.with_extension("lock"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProxyIndexHeaderKind {
    Current,
    LegacyV1,
}

fn parse_proxy_index_header(header: &Value) -> Option<ProxyIndexHeaderKind> {
    if header.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    match header.get("format").and_then(Value::as_str) {
        Some(PROXY_INDEX_FORMAT) => Some(ProxyIndexHeaderKind::Current),
        Some(LEGACY_PROXY_INDEX_FORMAT) => Some(ProxyIndexHeaderKind::LegacyV1),
        _ => None,
    }
}

fn is_supported_index_header_line(line: &str) -> bool {
    let trimmed = line.trim().trim_start_matches('\u{feff}');
    if trimmed == PROXY_INDEX_HEADER || trimmed == LEGACY_PROXY_INDEX_HEADER {
        return true;
    }
    serde_json::from_str::<Value>(trimmed)
        .ok()
        .as_ref()
        .and_then(parse_proxy_index_header)
        .is_some()
}

struct ProxyIndex {
    updates: Vec<ProxyRequestSummary>,
    legacy_records: Vec<ProxyRequestRecord>,
    needs_repair: bool,
    /// 索引记录完整但仍使用改名前的 v1 头；读取时不触发全量详情目录扫描，下次写入时原子重写为新版头。
    needs_header_upgrade: bool,
    size_bytes: u64,
}

fn read_proxy_index(path: &Path) -> std::io::Result<ProxyIndex> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error),
    };
    let mut index = ProxyIndex {
        updates: Vec::new(),
        legacy_records: Vec::new(),
        needs_repair: bytes.is_empty(),
        needs_header_upgrade: false,
        size_bytes: bytes.len() as u64,
    };
    let mut has_header = false;
    for line in bytes.split(|byte| *byte == b'\n') {
        let Ok(line) = std::str::from_utf8(line) else {
            index.needs_repair = true;
            continue;
        };
        let line = line.trim().trim_start_matches('\u{feff}');
        if line.is_empty() {
            continue;
        }
        if !has_header {
            if let Ok(header) = serde_json::from_str::<Value>(line) {
                if header.get("format").is_some() || header.get("version").is_some() {
                    match parse_proxy_index_header(&header) {
                        Some(ProxyIndexHeaderKind::Current) => {
                            has_header = true;
                            continue;
                        }
                        Some(ProxyIndexHeaderKind::LegacyV1) => {
                            has_header = true;
                            index.needs_header_upgrade = true;
                            continue;
                        }
                        None => {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "代理日志索引格式或版本不受支持，原文件已保留",
                            ));
                        }
                    }
                }
            }
        }
        if !has_header {
            if let Ok(record) = serde_json::from_str::<ProxyRequestRecord>(line) {
                index.updates.push(ProxyRequestSummary::from(&record));
                index.legacy_records.push(record);
                continue;
            }
        }
        match serde_json::from_str::<ProxyRequestSummary>(line) {
            Ok(summary) => index.updates.push(summary),
            Err(_) => index.needs_repair = true,
        }
    }
    index.needs_repair |= !has_header;

    if index.needs_repair {
        let entries = match fs::read_dir(detail_directory(path)) {
            Ok(entries) => Some(entries),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error),
        };
        let mut found_details = false;
        if let Some(entries) = entries {
            for entry in entries {
                let entry = entry?;
                if !entry.file_type()?.is_file()
                    || entry.path().extension().and_then(|value| value.to_str()) != Some("json")
                {
                    continue;
                }
                found_details = true;
                if let Ok(record) =
                    serde_json::from_slice::<ProxyRequestRecord>(&fs::read(entry.path())?)
                {
                    index.updates.push(ProxyRequestSummary::from(&record));
                }
            }
        }
        if index.updates.is_empty() && (!bytes.is_empty() || found_details) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "代理日志索引无法恢复，原索引和详情已保留",
            ));
        }
    }
    Ok(index)
}

fn write_summaries_to_index(
    path: &Path,
    summaries: &[ProxyRequestSummary],
) -> std::io::Result<u64> {
    let mut bytes = format!("{PROXY_INDEX_HEADER}\n").into_bytes();
    for summary in summaries {
        serde_json::to_writer(&mut bytes, summary).map_err(std::io::Error::other)?;
        bytes.push(b'\n');
    }
    crate::settings::atomic_write(path, &bytes).map_err(std::io::Error::other)?;
    Ok(bytes.len() as u64)
}

fn dedupe_summaries(updates: Vec<ProxyRequestSummary>) -> Vec<ProxyRequestSummary> {
    let mut seen_ids = HashSet::new();
    let mut summaries = Vec::new();
    for summary in updates.into_iter().rev() {
        if seen_ids.insert(summary.id.clone()) {
            summaries.push(summary);
        }
    }
    summaries
}

fn sort_summaries(summaries: &mut [ProxyRequestSummary]) {
    summaries.sort_by(|left, right| {
        right
            .timestamp_ms
            .cmp(&left.timestamp_ms)
            .then_with(|| right.id.cmp(&left.id))
    });
}

fn detail_directory(path: &Path) -> PathBuf {
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("proxy-requests");
    path.parent()
        .unwrap_or_else(|| Path::new(""))
        .join(format!("{stem}-details"))
}

fn detail_record_path(path: &Path, id: &str) -> PathBuf {
    let digest = Sha256::digest(id.as_bytes());
    let mut name = String::with_capacity(digest.len() * 2 + 5);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(name, "{byte:02x}");
    }
    name.push_str(".json");
    detail_directory(path).join(name)
}

fn write_detail_record(path: &Path, record: &ProxyRequestRecord) -> std::io::Result<()> {
    let line = serialize_record_for_log(record).map_err(std::io::Error::other)?;
    crate::settings::atomic_write(&detail_record_path(path, &record.id), line.as_bytes())
        .map_err(std::io::Error::other)
}

/// `summaries` 按新到旧排列。单条读写失败只记日志，不能让本次请求记录写入失败。
fn trim_old_request_bodies(path: &Path, summaries: &[ProxyRequestSummary], budget_bytes: u64) {
    let mut total = 0_u64;
    let mut trimmed = 0;
    for summary in summaries {
        let Ok(metadata) = fs::metadata(detail_record_path(path, &summary.id)) else {
            continue;
        };
        total = total.saturating_add(metadata.len());
        // 已经缩短或本来就小的记录不再读取。
        if total <= budget_bytes
            || summary.state != ProxyRequestState::Completed
            || metadata.len() <= (OLD_REQUEST_BODY_BYTES * 4) as u64
        {
            continue;
        }
        let result = (|| -> std::io::Result<bool> {
            let Some(mut record) = read_detail_record_at_path(path, &summary.id)? else {
                return Ok(false);
            };
            if record.request_body.len() <= OLD_REQUEST_BODY_BYTES + OLD_REQUEST_BODY_MARKER.len() {
                return Ok(false);
            }
            record.request_body =
                truncate_to_utf8_byte_limit(&record.request_body, OLD_REQUEST_BODY_BYTES)
                    + OLD_REQUEST_BODY_MARKER;
            let line = serde_json::to_string(&record).map_err(std::io::Error::other)?;
            crate::settings::atomic_write(&detail_record_path(path, &record.id), line.as_bytes())
                .map_err(std::io::Error::other)?;
            Ok(true)
        })();
        match result {
            Ok(true) => trimmed += 1,
            Ok(false) => {}
            Err(error) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "helper.local_proxy_log_trim_failed",
                    serde_json::json!({ "id": summary.id, "error": error.to_string() }),
                );
            }
        }
        if trimmed >= MAX_DETAILS_TRIMMED_PER_WRITE {
            break;
        }
    }
}

fn remove_detail_records(path: &Path, summaries: &[ProxyRequestSummary]) -> std::io::Result<()> {
    for summary in summaries {
        let detail_path = detail_record_path(path, &summary.id);
        match fs::remove_file(detail_path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn clear_detail_directory(path: &Path) -> std::io::Result<()> {
    let directory = detail_directory(path);
    match fs::remove_dir_all(directory) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn serialize_record_for_log(record: &ProxyRequestRecord) -> serde_json::Result<String> {
    let (audit, error) = request_result(record);
    let record = &ProxyRequestRecord {
        audit,
        error,
        ..record.clone()
    };
    let line = serde_json::to_string(record)?;
    if line.len() as u64 + 1 <= crate::log_limits::MAX_LOG_FILE_BYTES {
        return Ok(line);
    }

    let mut trimmed = record.clone();
    trimmed.request_body.clear();
    trimmed.response_body.clear();
    trimmed.layered_compaction_before_response_body = None;
    trimmed.response_truncated = true;
    trimmed.response_captured_bytes = Some(0);

    let empty_line = serde_json::to_string(&trimmed)?;
    let max_bytes = crate::log_limits::MAX_LOG_FILE_BYTES as usize;
    if empty_line.len() + 1 >= max_bytes {
        return Ok(empty_line);
    }

    let available_body_bytes = max_bytes
        .saturating_sub(empty_line.len() + 1)
        .saturating_sub(LARGE_LOG_RECORD_SAFETY_BYTES);
    let mut request_budget = available_body_bytes
        .min(MAX_RETAINED_REQUEST_BODY_BYTES)
        .min(record.request_body.len());
    let mut response_budget = available_body_bytes
        .saturating_sub(request_budget)
        .min(record.response_body.len());

    loop {
        trimmed.request_body = truncate_to_utf8_byte_limit(&record.request_body, request_budget);
        trimmed.response_body = truncate_to_utf8_byte_limit(&record.response_body, response_budget);
        trimmed.response_truncated = true;
        trimmed.response_captured_bytes = Some(trimmed.response_body.len());

        let line = serde_json::to_string(&trimmed)?;
        if line.len() as u64 + 1 <= crate::log_limits::MAX_LOG_FILE_BYTES {
            return Ok(line);
        }

        if response_budget > 0 {
            response_budget /= 2;
        } else if request_budget > 0 {
            request_budget /= 2;
        } else {
            return Ok(line);
        }
    }
}

fn truncate_to_utf8_byte_limit(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }

    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

fn find_reasoning_tokens(value: &Value) -> Option<u64> {
    match value {
        Value::Object(map) => {
            if let Some(tokens) = map.get("reasoning_tokens").and_then(value_to_u64) {
                return Some(tokens);
            }
            if let Some(tokens) = map.get("thinking_tokens").and_then(value_to_u64) {
                return Some(tokens);
            }
            if let Some(tokens) = map.get("thoughtsTokenCount").and_then(value_to_u64) {
                return Some(tokens);
            }
            for child in map.values() {
                if let Some(tokens) = find_reasoning_tokens(child) {
                    return Some(tokens);
                }
            }
            None
        }
        Value::Array(items) => items.iter().filter_map(find_reasoning_tokens).max(),
        _ => None,
    }
}

fn parse_sse_data_line(line: &str) -> Option<Value> {
    let data = line.trim().strip_prefix("data:")?.trim();
    if data.is_empty() || data == "[DONE]" {
        return None;
    }
    serde_json::from_str::<Value>(data).ok()
}

fn collect_sse_reasoning_texts(
    value: &Value,
    terminal_texts: &mut Vec<String>,
    done_texts: &mut BTreeMap<String, String>,
    delta_texts: &mut BTreeMap<String, String>,
    fallback_texts: &mut Vec<String>,
) {
    match value.get("type").and_then(Value::as_str) {
        Some("response.completed" | "response.incomplete" | "response.failed") => {
            if let Some(response) = value.get("response") {
                let texts = response_output_reasoning_texts(response);
                if !texts.is_empty() {
                    *terminal_texts = texts;
                    return;
                }
            }
        }
        Some("response.output_item.done") => {
            if let Some(item) = value.get("item") {
                if let Some(text) = reasoning_item_text(item) {
                    done_texts.insert(reasoning_event_key(value), text);
                    return;
                }
            }
        }
        Some("response.reasoning_summary_text.done") => {
            if let Some(text) = value.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    done_texts.insert(reasoning_event_key(value), text.to_string());
                    return;
                }
            }
        }
        Some("response.reasoning_summary_part.done") => {
            if let Some(text) = value
                .get("part")
                .and_then(|part| part.get("text"))
                .and_then(Value::as_str)
            {
                if !text.is_empty() {
                    done_texts.insert(reasoning_event_key(value), text.to_string());
                    return;
                }
            }
        }
        Some("response.reasoning_summary_text.delta") => {
            if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                if !delta.is_empty() {
                    delta_texts
                        .entry(reasoning_event_key(value))
                        .or_default()
                        .push_str(delta);
                    return;
                }
            }
        }
        Some("content_block_start") => {
            if let Some(text) = value
                .get("content_block")
                .and_then(|block| block.get("thinking"))
                .and_then(Value::as_str)
            {
                if !text.is_empty() {
                    delta_texts
                        .entry(reasoning_event_key(value))
                        .or_default()
                        .push_str(text);
                    return;
                }
            }
        }
        Some("content_block_delta") => {
            if let Some(text) = value
                .get("delta")
                .and_then(|delta| delta.get("thinking"))
                .and_then(Value::as_str)
            {
                if !text.is_empty() {
                    delta_texts
                        .entry(reasoning_event_key(value))
                        .or_default()
                        .push_str(text);
                    return;
                }
            }
        }
        _ => {}
    }

    collect_chat_delta_reasoning_texts(value, delta_texts);
    if fallback_texts.is_empty() {
        fallback_texts.extend(reasoning_texts_from_value(value));
    }
}

fn reasoning_event_key(value: &Value) -> String {
    let item = value
        .get("item_id")
        .or_else(|| value.get("index"))
        .and_then(|value| {
            value
                .as_str()
                .map(ToString::to_string)
                .or_else(|| value.as_u64().map(|number| number.to_string()))
        })
        .unwrap_or_else(|| "reasoning".to_string());
    let output_index = value
        .get("output_index")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let summary_index = value
        .get("summary_index")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    format!("{item}:{output_index}:{summary_index}")
}

fn estimate_reasoning_tokens_from_value(value: &Value) -> Option<u64> {
    estimate_reasoning_tokens_from_texts(reasoning_texts_from_value(value))
}

fn reasoning_texts_from_value(value: &Value) -> Vec<String> {
    let mut texts = response_output_reasoning_texts(value);
    if !texts.is_empty() {
        return texts;
    }

    if let Some(response) = value.get("response") {
        texts = response_output_reasoning_texts(response);
        if !texts.is_empty() {
            return texts;
        }
    }

    collect_chat_message_reasoning_texts(value, &mut texts);
    if !texts.is_empty() {
        return texts;
    }

    collect_anthropic_reasoning_texts(value, &mut texts);
    if !texts.is_empty() {
        return texts;
    }

    collect_generic_reasoning_texts(value, &mut texts);
    texts
}

fn response_output_reasoning_texts(value: &Value) -> Vec<String> {
    value
        .get("output")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(reasoning_item_text)
                .filter(|text| !text.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn reasoning_item_text(item: &Value) -> Option<String> {
    let is_reasoning_item = item.get("type").and_then(Value::as_str) == Some("reasoning")
        || item.get("reasoning_content").is_some();
    if !is_reasoning_item {
        return None;
    }

    item.get("reasoning_content")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(ToString::to_string)
        .or_else(|| summary_text(item.get("summary")))
        .or_else(|| {
            item.get("content")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(ToString::to_string)
        })
        .or_else(|| {
            item.get("text")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(ToString::to_string)
        })
}

fn summary_text(value: Option<&Value>) -> Option<String> {
    let value = value?;
    match value {
        Value::String(text) => (!text.is_empty()).then(|| text.to_string()),
        Value::Array(parts) => {
            let text = parts
                .iter()
                .filter_map(|part| {
                    part.get("text")
                        .and_then(Value::as_str)
                        .or_else(|| part.get("content").and_then(Value::as_str))
                        .or_else(|| part.as_str())
                })
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            (!text.is_empty()).then_some(text)
        }
        Value::Object(_) => value
            .get("text")
            .and_then(Value::as_str)
            .or_else(|| value.get("content").and_then(Value::as_str))
            .filter(|text| !text.is_empty())
            .map(ToString::to_string),
        _ => None,
    }
}

fn collect_chat_delta_reasoning_texts(value: &Value, texts: &mut BTreeMap<String, String>) {
    let Some(choices) = value.get("choices").and_then(Value::as_array) else {
        return;
    };
    for (index, choice) in choices.iter().enumerate() {
        let Some(text) = choice
            .get("delta")
            .and_then(reasoning_text_from_object)
            .filter(|text| !text.is_empty())
        else {
            continue;
        };
        texts
            .entry(format!("chat-choice-{index}"))
            .or_default()
            .push_str(&text);
    }
}

fn collect_chat_message_reasoning_texts(value: &Value, texts: &mut Vec<String>) {
    let Some(choices) = value.get("choices").and_then(Value::as_array) else {
        return;
    };
    for choice in choices {
        if let Some(text) = choice
            .get("message")
            .and_then(reasoning_text_from_object)
            .filter(|text| !text.is_empty())
        {
            texts.push(text);
        }
    }
}

fn collect_anthropic_reasoning_texts(value: &Value, texts: &mut Vec<String>) {
    let Some(content) = value.get("content").and_then(Value::as_array) else {
        return;
    };
    for block in content {
        if block.get("type").and_then(Value::as_str) == Some("thinking") {
            if let Some(text) = block
                .get("thinking")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                texts.push(text.to_string());
            }
        }
    }
}

fn collect_generic_reasoning_texts(value: &Value, texts: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            if let Some(text) = reasoning_text_from_object(value) {
                texts.push(text);
                return;
            }
            if let Some(text) = summary_text(map.get("summary")) {
                texts.push(text);
                return;
            }
            for child in map.values() {
                collect_generic_reasoning_texts(child, texts);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_generic_reasoning_texts(item, texts);
            }
        }
        _ => {}
    }
}

fn reasoning_text_from_object(value: &Value) -> Option<String> {
    for key in ["reasoning_content", "reasoning"] {
        if let Some(text) = value.get(key).and_then(Value::as_str) {
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }

    value
        .get("reasoning")
        .and_then(|reasoning| {
            reasoning
                .get("content")
                .and_then(Value::as_str)
                .or_else(|| reasoning.get("text").and_then(Value::as_str))
                .or_else(|| reasoning.get("summary").and_then(Value::as_str))
        })
        .filter(|text| !text.is_empty())
        .map(ToString::to_string)
}

fn estimate_reasoning_tokens_from_texts(
    texts: impl IntoIterator<Item = impl AsRef<str>>,
) -> Option<u64> {
    let mut total = 0_u64;
    for text in texts {
        total = total.saturating_add(estimate_reasoning_tokens_from_text(text.as_ref()));
    }
    (total > 0).then_some(total)
}

fn estimate_reasoning_tokens_from_text(text: &str) -> u64 {
    let mut tokens = 0_u64;
    let mut ascii_word_len = 0_u64;

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            ascii_word_len += 1;
            continue;
        }

        tokens = tokens.saturating_add(ascii_word_tokens(ascii_word_len));
        ascii_word_len = 0;

        if ch.is_whitespace() {
            continue;
        }
        if is_cjk_or_kana_or_hangul(ch) {
            tokens += 1;
        } else if ch.is_ascii_punctuation() {
            tokens += 1;
        } else {
            tokens += 1;
        }
    }

    tokens.saturating_add(ascii_word_tokens(ascii_word_len))
}

fn ascii_word_tokens(len: u64) -> u64 {
    if len == 0 { 0 } else { len.div_ceil(4) }
}

fn is_cjk_or_kana_or_hangul(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30ff
            | 0x3400..=0x4dbf
            | 0x4e00..=0x9fff
            | 0xac00..=0xd7af
            | 0xf900..=0xfaff
            | 0x20000..=0x2a6df
            | 0x2a700..=0x2b73f
            | 0x2b740..=0x2b81f
            | 0x2b820..=0x2ceaf
    )
}

fn value_to_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|text| text.parse::<u64>().ok()))
}

#[cfg(test)]
mod tests;
