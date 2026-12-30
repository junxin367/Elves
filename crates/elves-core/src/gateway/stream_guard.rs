//! 流式首帧错误有界探针与同协议直通（passthrough）终态守卫。
//!
//! 职责边界：
//! 1. 在 HTTP `200 text/event-stream` 进入不可逆流式下发前，对最多 `16 KiB` / `idle_timeout` 内的
//!    前导 SSE 帧进行预检：若在产出任何有效模型内容/思考/工具块前即遇到上游错误帧（含多行格式化
//!    裸 JSON 错误、Responses `response.failed` 与内嵌 `status: "failed"`），提取语义状态码、
//!    规范化错误正文与白名单透传头（如 `Retry-After`）交回自愈与聚合 failover 循环；一旦见到
//!    首个有效内容块或合法终态帧（或达到 `16 KiB` 缓冲上限），立即无损原样放行已读字节块，绝不
//!    缓冲整段流破坏 TTFT。若在首包探针期已观测到上游 EOF 且未达终态，直接判 `PrematureEof` 触发 failover。
//! 2. 为 `passthrough == true` 提供轻量单遍 SSE 终态观测器：识别各协议合法终态与流内错误帧
//!    （区分 429/客户端 4xx 不误伤健康节点，并识别裸 JSON / 截断损坏 JSON / 非本协议风格错误帧以便
//!    补发合规协议级 SSE `error` 帧）；若未见终态即遇上游 EOF（且下游未主动断开），明确判定半截断流
//!    供调用方补发协议级 SSE `error` 帧，严禁伪造 `[DONE]` / `message_stop` / `response.completed`。

use std::time::Duration;

use axum::body::Bytes;
use futures_util::{Stream, StreamExt};
use serde_json::{Value, json};

use crate::gateway::choices_has_finish_reason;
use crate::gateway::detect::{
    UpstreamErrorClass, classify_upstream_error, detect_chat_token_field_swap,
    is_anthropic_effort_rejected_error, is_both_auth_refused, is_invalid_thinking_signature_error,
};
use crate::gateway::gemini::payload_has_finish_reason;
use crate::gateway::ir::{SseFrame, SseParser};
use crate::settings::RelayProtocol;

/// 有界首帧错误探针最大累计缓冲字节数（16 KiB），超过即刻放行避免拖慢 TTFT。
pub(super) const MAX_STREAM_PRELUDE_PROBE_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone)]
pub(super) struct PreludeUpstreamError {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

pub(super) enum StreamPreludeOutcome {
    /// 已见到有效模型输出/合法终态，或已达 `16 KiB` 缓冲上限：将已读原始字节块无损拼回流头部立即放行。
    Ready { buffered_chunks: Vec<Bytes> },
    /// 在产出有效内容之前即观测到上游 SSE/JSON 错误帧：交回错误自愈与聚合 failover 管线处理。
    UpstreamError(PreludeUpstreamError),
    /// 未产出完整流即遭遇上游 EOF（无任何有效终态帧）。
    PrematureEof { empty: bool },
    /// 预检期间读取上游流报错。
    ReadError(String),
    /// 预检期间超过空闲超时。
    Timeout,
}

#[derive(Debug, Clone)]
pub(super) struct ObservedStreamError {
    pub message: String,
    pub status_code: u16,
    pub error_code: Option<String>,
    /// 是否应计为上游节点故障并推进聚合降权轮换（429 限流与普通 4xx 客户端错误不扣分不推进）。
    pub count_as_upstream_failure: bool,
    /// 原帧本身是否已是当前入站协议可被标准客户端解析的合规 SSE 错误帧；
    /// 为 `false` 时（如无 `data:` 前缀裸 JSON、行中截断损坏 JSON、缺 `type` 跨风格帧）须补发合规错误帧。
    pub already_protocol_compliant: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum PreludeFrameKind {
    /// 仅心跳/元数据/空起始帧，继续等待下一帧（受 16 KiB 与 idle_timeout 双重约束）。
    Prelude,
    /// 首个含有效模型增量或内容块启动帧（未达终态），流活跃时立刻放行；若流已 EOF 则判 PrematureEof。
    ContentRelease,
    /// 合法协议成功/非错误终态帧，即便流随即 EOF 也应放行完成。
    TerminalRelease,
    /// 上游在有效内容之前返回了明确错误帧。
    Error {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    },
}

fn inspect_prelude_frames(
    frames: Vec<SseFrame>,
    outbound_proto: RelayProtocol,
    resp_headers: &[(String, String)],
    saw_any_sse_frame: &mut bool,
) -> Option<PreludeFrameKind> {
    for frame in frames {
        *saw_any_sse_frame = true;
        match classify_prelude_frame(
            outbound_proto,
            frame.event.as_deref(),
            &frame.data,
            resp_headers,
        ) {
            PreludeFrameKind::Prelude => {}
            decided => return Some(decided),
        }
    }
    None
}

fn outcome_from_decided_frame(
    decided: PreludeFrameKind,
    buffered_chunks: Vec<Bytes>,
    at_eof: bool,
) -> StreamPreludeOutcome {
    match decided {
        PreludeFrameKind::TerminalRelease => StreamPreludeOutcome::Ready { buffered_chunks },
        PreludeFrameKind::ContentRelease => {
            if at_eof {
                StreamPreludeOutcome::PrematureEof { empty: false }
            } else {
                StreamPreludeOutcome::Ready { buffered_chunks }
            }
        }
        PreludeFrameKind::Prelude => StreamPreludeOutcome::PrematureEof { empty: false },
        PreludeFrameKind::Error {
            status,
            headers,
            body,
        } => StreamPreludeOutcome::UpstreamError(PreludeUpstreamError {
            status,
            headers,
            body,
        }),
    }
}

/// 剥离前导 UTF-8 BOM、空白行及以 `:` 开头的标准 SSE 注释心跳行，返回剩余待解析正文。
fn strip_leading_sse_comments(raw: &str) -> &str {
    let mut rest = raw.trim_start_matches('\u{feff}');
    loop {
        let line_end = rest.find('\n');
        let line = match line_end {
            Some(idx) => &rest[..idx],
            None => rest,
        };
        let clean = line.trim_start_matches('\u{feff}').trim_end_matches('\r');
        if clean.trim().is_empty() || clean.starts_with(':') {
            match line_end {
                Some(idx) => rest = &rest[idx + 1..],
                None => return "",
            }
            continue;
        }
        return rest.trim_start_matches('\u{feff}').trim();
    }
}

/// 当首帧探针已消费过前导心跳/元信息 SSE 帧（如 `event: ping`）后，上游改吐多行格式化裸 JSON 错误体
/// 并直接 EOF 时，定位最后一个空行分隔符（`\r\n\r\n` 或 `\n\n`）之后的尾段供裸 JSON 错误识别。
fn trailing_segment_after_last_blank_line(raw: &[u8]) -> Option<&[u8]> {
    let text = std::str::from_utf8(raw).ok()?;
    let pos_lf = text.rfind("\n\n").map(|i| i + 2);
    let pos_crlf = text.rfind("\r\n\r\n").map(|i| i + 4);
    let start = match (pos_lf, pos_crlf) {
        (Some(a), Some(b)) => a.max(b),
        (Some(a), None) => a,
        (None, Some(b)) => b,
        (None, None) => return None,
    };
    let tail = &raw[start..];
    (!tail.is_empty()).then_some(tail)
}

/// 预检在 `stream: true` 路径下上游直接返回的完整 JSON（例如 `200 application/json` 错误体，
/// 或 `200 text/event-stream` 内前导 SSE 注释心跳后的多行格式化裸 JSON 错误体）。
pub(super) fn detect_buffered_json_error(
    outbound_proto: RelayProtocol,
    raw_bytes: &[u8],
    resp_headers: &[(String, String)],
) -> Option<PreludeUpstreamError> {
    let raw_text = String::from_utf8_lossy(raw_bytes);
    let trimmed = strip_leading_sse_comments(&raw_text);
    if !trimmed.starts_with('{') {
        return None;
    }
    let parsed = serde_json::from_str::<Value>(trimmed).ok()?;
    let err = extract_sse_error_frame(outbound_proto, None, trimmed, Some(&parsed), resp_headers)?;
    Some(PreludeUpstreamError {
        status: err.status,
        headers: err.headers,
        body: err.body,
    })
}

/// 在 `handle_streaming_http_response` 放行流之前执行有界首帧错误探针。
pub(super) async fn probe_http_stream_prelude<S, E>(
    first_bytes: Bytes,
    raw_stream: &mut S,
    outbound_proto: RelayProtocol,
    resp_headers: &[(String, String)],
    idle_timeout: Duration,
) -> StreamPreludeOutcome
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
    E: std::fmt::Display,
{
    let mut sse_parser = SseParser::default();
    let mut buffered_chunks = Vec::new();
    let mut buffered_bytes = 0usize;
    let mut saw_any_sse_frame = false;
    let mut pending_chunk = Some(first_bytes);

    while let Some(chunk) = pending_chunk.take() {
        buffered_bytes = buffered_bytes.saturating_add(chunk.len());
        let frames = sse_parser.push(&chunk);
        buffered_chunks.push(chunk);

        if let Some(decided) =
            inspect_prelude_frames(frames, outbound_proto, resp_headers, &mut saw_any_sse_frame)
        {
            return outcome_from_decided_frame(decided, buffered_chunks, false);
        }

        if buffered_bytes >= MAX_STREAM_PRELUDE_PROBE_BYTES {
            return StreamPreludeOutcome::Ready { buffered_chunks };
        }

        loop {
            match tokio::time::timeout(idle_timeout, raw_stream.next()).await {
                Ok(Some(Ok(next_chunk))) if next_chunk.is_empty() => continue,
                Ok(Some(Ok(next_chunk))) => {
                    pending_chunk = Some(next_chunk);
                    break;
                }
                Ok(Some(Err(err))) => return StreamPreludeOutcome::ReadError(err.to_string()),
                Err(_) => return StreamPreludeOutcome::Timeout,
                Ok(None) => {
                    if let Some(decided) = inspect_prelude_frames(
                        sse_parser.finish(),
                        outbound_proto,
                        resp_headers,
                        &mut saw_any_sse_frame,
                    ) {
                        return outcome_from_decided_frame(decided, buffered_chunks, true);
                    }
                    // 兜底识别上游在 200 text/event-stream 下直接返回的多行格式化裸 JSON 错误体
                    //（含无前导帧、仅前导 SSE 注释心跳，或前导 `event: ping` 等非内容帧后紧跟多行裸 JSON 错误体）。
                    let combined: Vec<u8> = buffered_chunks
                        .iter()
                        .flat_map(|c| c.iter().copied())
                        .collect();
                    let candidate = if !saw_any_sse_frame {
                        Some(combined.as_slice())
                    } else {
                        trailing_segment_after_last_blank_line(&combined)
                    };
                    if let Some(slice) = candidate
                        && let Some(err) =
                            detect_buffered_json_error(outbound_proto, slice, resp_headers)
                    {
                        return StreamPreludeOutcome::UpstreamError(err);
                    }
                    return StreamPreludeOutcome::PrematureEof {
                        empty: !saw_any_sse_frame,
                    };
                }
            }
        }
    }

    StreamPreludeOutcome::Ready { buffered_chunks }
}

/// 同协议直通（`passthrough == true`）的轻量 SSE 终态与流内错误守卫。
/// 直接消费 `SseParser` 产出的 `SseFrame`（含 `from_bare_json` 单一真源标记），不再维护平行行解析状态机。
#[derive(Debug, Default)]
pub(super) struct PassthroughSseGuard {
    pub saw_terminal: bool,
    error: Option<ObservedStreamError>,
}

impl PassthroughSseGuard {
    /// 扫描单条 SSE 帧，识别流内错误帧或合法协议终态。
    pub(super) fn observe_frame(
        &mut self,
        protocol: RelayProtocol,
        frame: &SseFrame,
    ) -> Option<ObservedStreamError> {
        let event = frame.event.as_deref();
        let trimmed = frame.data.trim();
        let parsed = serde_json::from_str::<Value>(trimmed).ok();
        if let Some(err_info) =
            extract_sse_error_frame(protocol, event, trimmed, parsed.as_ref(), &[])
        {
            let (status_code, count_as_upstream_failure) =
                classify_mid_stream_error_disposition(err_info.status, &err_info.body);
            let compliant = !frame.from_bare_json
                && is_protocol_compliant_error_frame(protocol, event, parsed.as_ref());
            let observed = ObservedStreamError {
                message: err_info.message,
                status_code,
                error_code: err_info.error_code,
                count_as_upstream_failure,
                already_protocol_compliant: compliant,
            };
            if self.error.is_none() {
                self.error = Some(observed.clone());
            }
            return Some(observed);
        }
        if is_success_terminal_frame(protocol, event, trimmed, parsed.as_ref()) {
            self.saw_terminal = true;
        }
        None
    }

    pub(super) fn take_error(&mut self) -> Option<ObservedStreamError> {
        self.error.take()
    }
}

/// 在跨协议流解码出 `IrEvent::Error` 时，优先从原始出站 SSE 帧提取真实数字状态码（如 Chat 的 `code: 429/400`）
/// 与结构化错误类型，避免各协议解码器仅透传字符串 `code` 时漏判 429 限流或客户端 4xx。
pub(super) fn classify_raw_frame_stream_error(
    outbound_proto: RelayProtocol,
    event: Option<&str>,
    data: &str,
) -> Option<ObservedStreamError> {
    let trimmed = data.trim();
    let parsed = serde_json::from_str::<Value>(trimmed).ok();
    let err_info = extract_sse_error_frame(outbound_proto, event, trimmed, parsed.as_ref(), &[])?;
    let (status_code, count_as_upstream_failure) =
        classify_mid_stream_error_disposition(err_info.status, &err_info.body);
    Some(ObservedStreamError {
        message: err_info.message,
        status_code,
        error_code: err_info.error_code,
        count_as_upstream_failure,
        already_protocol_compliant: true,
    })
}

/// 根据错误状态码与正文判定流中途错误应落盘的状态码及是否计为上游渠道失败：
/// - 用户要求（2026-11-29）：429 限流不冷却、不推进 failover，日志保留 429；
/// - 非账号/余额类的客户端参数错误（400/413/422 ClientError）不惩罚健康上游，日志保留真实 4xx；
/// - 其余上游流内错误统一记 502 并计为上游失败以触发聚合降权轮换。
pub(super) fn classify_mid_stream_error_disposition(status: u16, body: &[u8]) -> (u16, bool) {
    match classify_upstream_error(status, body) {
        UpstreamErrorClass::RateLimited => (429, false),
        UpstreamErrorClass::ClientError => (status, false),
        _ => (502, true),
    }
}

/// 根据跨协议 `IrEvent::Error { code, message }` 推导流中途错误状态码与是否计为上游失败。
pub(super) fn classify_ir_stream_error(code: Option<&str>, message: &str) -> ObservedStreamError {
    let inferred_status = code
        .and_then(|c| {
            c.trim()
                .parse::<u16>()
                .ok()
                .filter(|s| (400..600).contains(s))
        })
        .or_else(|| code.and_then(status_from_structured_kind))
        .unwrap_or(502);
    let synthetic_body = serde_json::to_vec(&json!({
        "error": {
            "code": code.unwrap_or("upstream_stream_error"),
            "message": message,
        }
    }))
    .unwrap_or_default();
    let (status_code, count_as_upstream_failure) =
        classify_mid_stream_error_disposition(inferred_status, &synthetic_body);
    ObservedStreamError {
        message: message.to_string(),
        status_code,
        error_code: code.map(ToOwned::to_owned),
        count_as_upstream_failure,
        already_protocol_compliant: true,
    }
}

/// 跟踪已发往 HTTP 下游的末尾两字节：若上游在行中截断（未以 `\n\n` 结尾），
/// 补发协议级 SSE `error` 帧前先补齐空行分隔，避免错误帧粘连在残缺 `data:` 行尾。
#[derive(Debug, Default, Clone, Copy)]
pub(super) struct TailNewlineTracker {
    emitted_any: bool,
    prev: u8,
    last: u8,
}

impl TailNewlineTracker {
    pub(super) fn observe(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.emitted_any = true;
        if bytes.len() >= 2 {
            self.prev = bytes[bytes.len() - 2];
            self.last = bytes[bytes.len() - 1];
        } else {
            self.prev = self.last;
            self.last = bytes[0];
        }
    }

    pub(super) fn separator_before_error_frame(&self) -> &'static [u8] {
        if !self.emitted_any {
            return b"";
        }
        if self.last == b'\n' {
            if self.prev == b'\n' {
                return b"";
            }
            return b"\n";
        }
        b"\n\n"
    }
}

struct ParsedSseError {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    message: String,
    error_code: Option<String>,
}

/// 解析 SSE 帧语义事件名：与 `AnthropicStreamDecoder` / `ResponsesStreamDecoder` 保持一致，
/// 优先取 JSON 内的 `type`（避免上游使用通用 `event: message` 遮蔽 `message_stop`/`response.completed`），
/// 缺省再回退到 SSE `event:` 头。
fn resolve_event_kind<'a>(event: Option<&'a str>, parsed: Option<&'a Value>) -> Option<&'a str> {
    parsed
        .and_then(|v| v.get("type").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| event.map(str::trim).filter(|s| !s.is_empty()))
}

fn is_present_error_value(v: &Value) -> bool {
    !v.is_null() && !matches!(v, Value::String(s) if s.trim().is_empty())
}

pub(super) fn non_null_response_error(val: &Value) -> Option<&Value> {
    val.get("error")
        .filter(|v| is_present_error_value(v))
        .or_else(|| {
            val.pointer("/response/error")
                .filter(|v| is_present_error_value(v))
        })
}

fn is_protocol_compliant_error_frame(
    protocol: RelayProtocol,
    event: Option<&str>,
    parsed: Option<&Value>,
) -> bool {
    let Some(val) = parsed else {
        return false;
    };
    let json_type = val.get("type").and_then(Value::as_str);
    let sse_event = event.map(str::trim);
    match protocol {
        RelayProtocol::Anthropic => sse_event == Some("error") && json_type == Some("error"),
        RelayProtocol::Responses => {
            let has_explicit_empty_error =
                val.get("error").is_some_and(|v| !is_present_error_value(v))
                    && non_null_response_error(val).is_none();
            if has_explicit_empty_error {
                false
            } else {
                matches!(json_type, Some("error" | "response.failed"))
                    || matches!(sse_event, Some("error" | "response.failed"))
                        && non_null_response_error(val).is_some()
            }
        }
        RelayProtocol::ChatCompletions | RelayProtocol::Gemini => {
            val.get("error").is_some_and(is_present_error_value)
        }
    }
}

fn classify_prelude_frame(
    protocol: RelayProtocol,
    event: Option<&str>,
    data: &str,
    resp_headers: &[(String, String)],
) -> PreludeFrameKind {
    let trimmed = data.trim();
    let parsed = serde_json::from_str::<Value>(trimmed).ok();

    if let Some(err) =
        extract_sse_error_frame(protocol, event, trimmed, parsed.as_ref(), resp_headers)
    {
        return PreludeFrameKind::Error {
            status: err.status,
            headers: err.headers,
            body: err.body,
        };
    }

    if is_success_terminal_frame(protocol, event, trimmed, parsed.as_ref()) {
        return PreludeFrameKind::TerminalRelease;
    }

    if is_content_release_frame(protocol, event, parsed.as_ref()) {
        return PreludeFrameKind::ContentRelease;
    }

    PreludeFrameKind::Prelude
}

fn normalize_error_body(parsed: Option<&Value>, trimmed_data: &str, message: &str) -> Vec<u8> {
    if let Some(val) = parsed {
        // 对齐 upstream_ws::unwrap_ws_error_body：将 Responses `response.failed` 中的 `/response/error`
        // 拆包为顶层 `{"error": ...}`，确保错误分类器、下游 WS 与日志摘要读取到真实结构化错误字段；
        // 若显式携带 `error: null`/空串且无有效 `/response/error`，改走下方规范化错误体，绝不原样吐出畸形体。
        if val.get("error").is_some_and(is_present_error_value) {
            return trimmed_data.as_bytes().to_vec();
        }
        if let Some(resp_err) = val
            .pointer("/response/error")
            .filter(|v| is_present_error_value(v))
        {
            return serde_json::to_vec(&json!({ "error": resp_err }))
                .unwrap_or_else(|_| trimmed_data.as_bytes().to_vec());
        }
        if val.get("error").is_none() {
            return trimmed_data.as_bytes().to_vec();
        }
    }
    serde_json::to_vec(&json!({
        "error": {
            "code": "upstream_stream_error",
            "message": message,
        }
    }))
    .unwrap_or_default()
}

fn extract_sse_error_frame(
    protocol: RelayProtocol,
    event: Option<&str>,
    trimmed_data: &str,
    parsed: Option<&Value>,
    base_headers: &[(String, String)],
) -> Option<ParsedSseError> {
    let event_kind = resolve_event_kind(event, parsed);
    let raw_event = event.map(str::trim);

    let is_error = match protocol {
        RelayProtocol::Anthropic => {
            event_kind == Some("error")
                || raw_event == Some("error")
                || parsed
                    .and_then(|v| v.get("error"))
                    .is_some_and(|e| !e.is_null())
        }
        RelayProtocol::Responses => {
            matches!(event_kind, Some("error" | "response.failed"))
                || matches!(raw_event, Some("error" | "response.failed"))
                || parsed.and_then(|v| v.pointer("/response/status").and_then(Value::as_str))
                    == Some("failed")
                || parsed.and_then(non_null_response_error).is_some()
        }
        RelayProtocol::ChatCompletions | RelayProtocol::Gemini => {
            event_kind == Some("error")
                || raw_event == Some("error")
                || parsed
                    .and_then(|v| v.get("error"))
                    .is_some_and(|e| !e.is_null())
        }
    };

    if !is_error {
        return None;
    }

    let message = parsed
        .and_then(extract_sse_error_message)
        .or_else(|| (!trimmed_data.is_empty()).then(|| trimmed_data.to_string()))
        .unwrap_or_else(|| "上游流返回错误".to_string());
    let error_code = parsed.and_then(extract_sse_error_code);
    let body = normalize_error_body(parsed, trimmed_data, &message);
    let explicit_numeric = parsed.and_then(extract_explicit_numeric_error_status);
    let structured_status = parsed.and_then(extract_structured_kind_error_status);
    let status = explicit_numeric
        .or_else(|| match structured_status {
            // 宽泛 api_error / server_error 允许结合 detect.rs 细化为更具体的可自愈/切协议状态码。
            Some(502) | None => infer_semantic_http_status_from_body(&body).or(structured_status),
            Some(specific) => Some(specific),
        })
        .unwrap_or(502);
    let headers = merge_sse_error_headers(base_headers, parsed);

    Some(ParsedSseError {
        status,
        headers,
        body,
        message,
        error_code,
    })
}

fn is_success_terminal_frame(
    protocol: RelayProtocol,
    event: Option<&str>,
    trimmed_data: &str,
    parsed: Option<&Value>,
) -> bool {
    let event_kind = resolve_event_kind(event, parsed);

    match protocol {
        RelayProtocol::Anthropic => event_kind == Some("message_stop"),
        RelayProtocol::Responses => matches!(
            event_kind,
            Some(
                "response.completed"
                    | "response.done"
                    | "response.incomplete"
                    | "response.cancelled"
                    | "response.canceled"
            )
        ),
        RelayProtocol::ChatCompletions => {
            trimmed_data == "[DONE]" || parsed.is_some_and(choices_has_finish_reason)
        }
        RelayProtocol::Gemini => {
            trimmed_data == "[DONE]" || parsed.is_some_and(payload_has_finish_reason)
        }
    }
}

fn is_content_release_frame(
    protocol: RelayProtocol,
    event: Option<&str>,
    parsed: Option<&Value>,
) -> bool {
    let event_kind = resolve_event_kind(event, parsed);

    match protocol {
        RelayProtocol::Anthropic => match event_kind {
            Some(
                "content_block_start"
                | "content_block_delta"
                | "content_block_stop"
                | "message_delta",
            ) => true,
            Some("message_start") => parsed
                .and_then(|v| v.pointer("/message/content").and_then(Value::as_array))
                .is_some_and(|arr| !arr.is_empty()),
            _ => false,
        },
        RelayProtocol::Responses => match event_kind {
            Some(
                "response.output_item.added"
                | "response.output_item.done"
                | "response.content_part.added"
                | "response.content_part.done"
                | "response.output_text.delta"
                | "response.output_text.done"
                | "response.output_text.annotation.added"
                | "response.refusal.delta"
                | "response.refusal.done"
                | "response.reasoning_summary_part.added"
                | "response.reasoning_summary_part.done"
                | "response.reasoning_summary_text.delta"
                | "response.reasoning_summary_text.done"
                | "response.reasoning_text.delta"
                | "response.reasoning_text.done"
                | "response.function_call_arguments.delta"
                | "response.function_call_arguments.done"
                | "response.custom_tool_call_input.delta"
                | "response.custom_tool_call_input.done",
            ) => true,
            Some("response.created" | "response.in_progress") => parsed
                .and_then(|v| v.pointer("/response/output").and_then(Value::as_array))
                .is_some_and(|arr| !arr.is_empty()),
            _ => false,
        },
        RelayProtocol::ChatCompletions => parsed.is_some_and(chat_payload_has_content_or_tool),
        RelayProtocol::Gemini => parsed.is_some_and(gemini_payload_has_content_or_tool),
    }
}

fn chat_payload_has_content_or_tool(val: &Value) -> bool {
    let Some(choices) = val.get("choices").and_then(Value::as_array) else {
        return false;
    };
    choices.iter().any(|choice| {
        let holder = choice.get("delta").or_else(|| choice.get("message"));
        let Some(obj) = holder.and_then(Value::as_object) else {
            return false;
        };
        let has_non_empty_str = |key: &str| {
            obj.get(key)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        };
        has_non_empty_str("content")
            || has_non_empty_str("refusal")
            || has_non_empty_str("reasoning")
            || has_non_empty_str("reasoning_content")
            || obj
                .get("reasoning_details")
                .and_then(Value::as_array)
                .is_some_and(|arr| !arr.is_empty())
            || obj
                .get("tool_calls")
                .and_then(Value::as_array)
                .is_some_and(|arr| !arr.is_empty())
            || obj.get("function_call").is_some_and(|v| !v.is_null())
    })
}

fn gemini_payload_has_content_or_tool(val: &Value) -> bool {
    let Some(candidates) = val.get("candidates").and_then(Value::as_array) else {
        return false;
    };
    candidates.iter().any(|cand| {
        cand.pointer("/content/parts")
            .and_then(Value::as_array)
            .is_some_and(|parts| {
                parts.iter().any(|part| {
                    part.get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                        || part.get("functionCall").is_some_and(|v| !v.is_null())
                        || part.get("inlineData").is_some_and(|v| !v.is_null())
                        || part.get("fileData").is_some_and(|v| !v.is_null())
                        || part.get("executableCode").is_some_and(|v| !v.is_null())
                        || part
                            .get("codeExecutionResult")
                            .is_some_and(|v| !v.is_null())
                })
            })
    })
}

fn status_from_structured_kind(kind: &str) -> Option<u16> {
    match kind.trim().to_ascii_lowercase().as_str() {
        "rate_limit_error" | "rate_limit_exceeded" | "resource_exhausted" | "too_many_requests" => {
            Some(429)
        }
        "overloaded_error" | "overloaded" | "server_is_overloaded" => Some(529),
        "service_unavailable" | "unavailable" | "no_available_channel" => Some(503),
        "deadline_exceeded" | "timeout" | "gateway_timeout" => Some(504),
        "authentication_error" | "invalid_api_key" | "unauthenticated" => Some(401),
        "billing_error" | "insufficient_quota" => Some(402),
        "permission_error" | "permission_denied" | "forbidden" => Some(403),
        "not_found_error" | "not_found" | "model_not_found" => Some(404),
        "request_too_large" => Some(413),
        "invalid_request_error"
        | "invalid_request"
        | "invalid_argument"
        | "bad_request"
        | "unsupported_api_for_model"
        | "unsupported_endpoint"
        | "unsupported_parameter" => Some(400),
        "internal" | "internal_error" | "internal_server_error" => Some(500),
        "api_error" | "server_error" | "bad_gateway" => Some(502),
        _ => None,
    }
}

/// 当上游在 200 SSE 错误帧内未附带显式 HTTP 状态码且错误类型不在结构化枚举内（如 `one_api_error`）时，
/// 复用 `detect.rs` 既有单一真源分类器反推语义 HTTP 状态码，确保 5 类同请求自愈与协议降级正常触发。
fn infer_semantic_http_status_from_body(body: &[u8]) -> Option<u16> {
    if is_both_auth_refused(401, body) {
        return Some(401);
    }
    if is_invalid_thinking_signature_error(400, body)
        || is_anthropic_effort_rejected_error(400, body)
        || detect_chat_token_field_swap(400, body).is_some()
    {
        return Some(400);
    }
    if matches!(
        classify_upstream_error(400, body),
        UpstreamErrorClass::ApiRefused
            | UpstreamErrorClass::WrongEndpoint
            | UpstreamErrorClass::ModelNotFound
            | UpstreamErrorClass::MemberUnavailable
    ) {
        return Some(400);
    }
    if classify_upstream_error(503, body) == UpstreamErrorClass::NoChannel {
        return Some(503);
    }
    None
}

pub(super) fn extract_explicit_numeric_error_status(val: &Value) -> Option<u16> {
    for candidate in [
        val.get("status"),
        val.get("status_code"),
        val.pointer("/error/status"),
        val.pointer("/error/status_code"),
        val.pointer("/error/code"),
        val.pointer("/response/error/status"),
        val.pointer("/response/error/status_code"),
        val.pointer("/response/error/code"),
    ] {
        let numeric = match candidate {
            Some(Value::Number(n)) => n.as_u64().and_then(|v| u16::try_from(v).ok()),
            Some(Value::String(s)) => s.trim().parse::<u16>().ok(),
            _ => None,
        };
        if let Some(status) = numeric.filter(|code| (400..600).contains(code)) {
            return Some(status);
        }
    }
    None
}

pub(super) fn extract_structured_kind_error_status(val: &Value) -> Option<u16> {
    for kind_candidate in [
        val.pointer("/error/type"),
        val.pointer("/error/code"),
        val.pointer("/error/status"),
        val.pointer("/response/error/type"),
        val.pointer("/response/error/code"),
        val.pointer("/response/error/status"),
        val.get("code"),
    ] {
        if let Some(status) = kind_candidate
            .and_then(Value::as_str)
            .and_then(status_from_structured_kind)
        {
            return Some(status);
        }
    }
    None
}

pub(super) fn extract_sse_error_code(val: &Value) -> Option<String> {
    for candidate in [
        val.pointer("/error/code"),
        val.pointer("/error/type"),
        val.pointer("/response/error/code"),
        val.pointer("/response/error/type"),
        val.get("code"),
    ] {
        if let Some(s) = candidate
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn extract_sse_error_message(val: &Value) -> Option<String> {
    for candidate in [
        val.pointer("/error/message"),
        val.pointer("/response/error/message"),
        val.get("message"),
    ] {
        if let Some(s) = candidate
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn json_scalar_header_value(val: &Value) -> Option<String> {
    let text = match val {
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    (!text.is_empty()).then_some(text)
}

/// 仅白名单透传安全错误元信息头（限流/追踪），杜绝 `content-length`、`set-cookie`、`location` 等污染响应。
fn is_safe_forwardable_error_header(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "retry-after" | "x-request-id" | "request-id" | "openai-processing-ms" | "traceparent"
    ) || lower.starts_with("x-ratelimit-")
        || lower.starts_with("anthropic-ratelimit-")
        || lower.starts_with("ratelimit-")
        || lower.starts_with("x-trace")
}

fn push_header_if_absent(out: &mut Vec<(String, String)>, name: &str, value: String) {
    if !is_safe_forwardable_error_header(name) {
        return;
    }
    if !out.iter().any(|(ek, _)| ek.eq_ignore_ascii_case(name)) {
        out.push((name.to_ascii_lowercase(), value));
    }
}

pub(super) fn merge_sse_error_headers(
    base_headers: &[(String, String)],
    parsed: Option<&Value>,
) -> Vec<(String, String)> {
    let mut out = base_headers.to_vec();
    let Some(val) = parsed else {
        return out;
    };
    for source in [
        val.get("headers"),
        val.pointer("/error/headers"),
        val.pointer("/response/error/headers"),
    ] {
        if let Some(map) = source.and_then(Value::as_object) {
            for (k, v) in map {
                if let Some(val_str) = json_scalar_header_value(v) {
                    push_header_if_absent(&mut out, k, val_str);
                }
            }
        }
    }
    for retry_val in [
        val.get("retry_after"),
        val.get("retry-after"),
        val.pointer("/error/retry_after"),
        val.pointer("/error/retry-after"),
        val.pointer("/response/error/retry_after"),
        val.pointer("/response/error/retry-after"),
    ] {
        if let Some(val_str) = retry_val.and_then(json_scalar_header_value) {
            push_header_if_absent(&mut out, "retry-after", val_str);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prelude_probe_releases_immediately_at_16kib_cap_without_buffering_whole_stream() {
        let padding = format!(":{}\n\n", "x".repeat(MAX_STREAM_PRELUDE_PROBE_BYTES + 128));
        let mut rest = futures_util::stream::pending::<Result<Bytes, &'static str>>();
        let outcome = probe_http_stream_prelude(
            Bytes::from(padding.clone()),
            &mut rest,
            RelayProtocol::Anthropic,
            &[],
            Duration::from_millis(50),
        )
        .await;
        match outcome {
            StreamPreludeOutcome::Ready { buffered_chunks } => {
                let total: usize = buffered_chunks.iter().map(Bytes::len).sum();
                assert_eq!(total, padding.len());
            }
            _ => panic!("exceeding 16 KiB prelude cap must release immediately"),
        }
    }

    async fn probe_single_eof_chunk(
        payload: &'static str,
        proto: RelayProtocol,
        headers: &[(String, String)],
    ) -> StreamPreludeOutcome {
        let mut empty_rest = futures_util::stream::empty::<Result<Bytes, &'static str>>();
        probe_http_stream_prelude(
            Bytes::from_static(payload.as_bytes()),
            &mut empty_rest,
            proto,
            headers,
            Duration::from_secs(1),
        )
        .await
    }

    #[tokio::test]
    async fn prelude_probe_handles_truncated_eof_multiline_bare_json_and_unwraps_response_failed() {
        // 1) 首包内含半截无换行 content_block_delta 直接 EOF -> 判 PrematureEof 以触发 failover（不放行坏节点）。
        let truncated = concat!(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m1\",\"content\":[]}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"hel"
        );
        let out_eof = probe_single_eof_chunk(truncated, RelayProtocol::Anthropic, &[]).await;
        assert!(
            matches!(out_eof, StreamPreludeOutcome::PrematureEof { empty: false }),
            "首包截断无终态直接 EOF 必须返回 PrematureEof 以便 failover"
        );

        // 2) 多行格式化裸 JSON 429 错误体 -> 识别为 UpstreamError(429) 并保留 retry-after。
        let pretty_429 = "{\n  \"error\": {\n    \"type\": \"rate_limit_error\",\n    \"message\": \"slow down\"\n  }\n}";
        let out_429 = probe_single_eof_chunk(
            pretty_429,
            RelayProtocol::Anthropic,
            &[("retry-after".to_string(), "33".to_string())],
        )
        .await;
        match out_429 {
            StreamPreludeOutcome::UpstreamError(err) => {
                assert_eq!(err.status, 429);
                assert!(
                    err.headers
                        .iter()
                        .any(|(k, v)| k == "retry-after" && v == "33")
                );
            }
            _ => panic!("多行裸 JSON 429 必须被识别为 UpstreamError(429)"),
        }

        // 3) Responses response.failed 拆包顶层 error，并白名单过滤不安全头且支持 /response/error/retry-after。
        let failed = concat!(
            "event: response.failed\n",
            "data: {\"type\":\"response.failed\",\"headers\":{\"content-length\":\"999\",\"set-cookie\":\"a=1\",\"x-trace\":\"ok\"},\"response\":{\"status\":\"failed\",\"error\":{\"code\":\"unsupported_api_for_model\",\"message\":\"use chat\",\"retry-after\":12}}}\n\n"
        );
        let out_failed = probe_single_eof_chunk(failed, RelayProtocol::Responses, &[]).await;
        match out_failed {
            StreamPreludeOutcome::UpstreamError(err) => {
                assert_eq!(err.status, 400);
                let parsed: Value = serde_json::from_slice(&err.body).unwrap();
                assert_eq!(parsed["error"]["code"], "unsupported_api_for_model");
                assert!(
                    !err.headers
                        .iter()
                        .any(|(k, _)| k == "content-length" || k == "set-cookie")
                );
                assert!(
                    err.headers
                        .iter()
                        .any(|(k, v)| k == "retry-after" && v == "12")
                );
                assert!(err.headers.iter().any(|(k, v)| k == "x-trace" && v == "ok"));
            }
            _ => panic!("response.failed 必须被拦截并拆包为顶层 error"),
        }

        // 4) billing_error 无数字状态码映射 402（走 MemberUnavailable failover，而非 ClientError 400）。
        let billing = "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"billing_error\",\"message\":\"account paused\"}}\n\n";
        let out_billing = probe_single_eof_chunk(billing, RelayProtocol::Anthropic, &[]).await;
        match out_billing {
            StreamPreludeOutcome::UpstreamError(err) => assert_eq!(err.status, 402),
            _ => panic!("billing_error 必须映射为 402"),
        }
    }

    #[test]
    fn passthrough_guard_prefers_json_type_over_generic_sse_event_and_flags_non_compliant_errors() {
        let mut guard = PassthroughSseGuard::default();
        let generic_stop = SseFrame {
            event: Some("message".to_string()),
            data: r#"{"type":"message_stop"}"#.to_string(),
            from_bare_json: false,
        };
        assert!(
            guard
                .observe_frame(RelayProtocol::Anthropic, &generic_stop)
                .is_none()
        );
        assert!(
            guard.saw_terminal,
            "通用 event: message + JSON type=message_stop 必须识别为终态"
        );

        // 同一 chunk 内包含“空 data:/event 置空心跳 + 多行空 data: + 合规 data: 帧 + 裸 JSON 错误行”直接复用 SseFrame::from_bare_json 单一真源。
        let mixed_chunk = concat!(
            "data:\n\n",
            "data: \n\n",
            "event: ping\nevent:\n\n",
            "data:\ndata:\n\n",
            "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n",
            "{\"error\":{\"type\":\"api_error\",\"message\":\"same chunk bare\"}}\n"
        );
        let mut parser = SseParser::default();
        let mut mixed_guard = PassthroughSseGuard::default();
        let frames = parser.push(mixed_chunk.as_bytes());
        assert_eq!(frames.len(), 3);
        assert!(!frames[0].from_bare_json);
        assert!(!frames[1].from_bare_json);
        assert!(frames[2].from_bare_json);
        assert!(
            mixed_guard
                .observe_frame(RelayProtocol::ChatCompletions, &frames[0])
                .is_none()
        );
        assert!(
            mixed_guard
                .observe_frame(RelayProtocol::ChatCompletions, &frames[1])
                .is_none()
        );
        let err = mixed_guard
            .observe_frame(RelayProtocol::ChatCompletions, &frames[2])
            .expect("前置空心跳后紧跟的裸 JSON 错误必须被捕获");
        assert!(
            !err.already_protocol_compliant,
            "前置空心跳与多帧同 chunk 下裸 JSON 错误行仍必须标记为非合规以补发标准 SSE error 帧"
        );
    }

    #[test]
    fn tail_newline_tracker_adds_exact_frame_separator_before_error() {
        let mut tracker = TailNewlineTracker::default();
        assert_eq!(tracker.separator_before_error_frame(), b"");

        tracker.observe(b"data: {\"partial\"");
        assert_eq!(tracker.separator_before_error_frame(), b"\n\n");

        tracker.observe(b"\n");
        assert_eq!(tracker.separator_before_error_frame(), b"\n");

        tracker.observe(b"\n");
        assert_eq!(tracker.separator_before_error_frame(), b"");
    }

    #[tokio::test]
    async fn prelude_probe_strips_leading_sse_comments_before_multiline_bare_json_error() {
        let comment_then_429 = concat!(
            ": keep-alive\r\n\r\n",
            ": ping\n\n",
            "{\n  \"error\": {\n    \"type\": \"rate_limit_error\",\n    \"message\": \"slow down after ping\"\n  }\n}\n"
        );
        let out_429 = probe_single_eof_chunk(
            comment_then_429,
            RelayProtocol::Anthropic,
            &[("retry-after".to_string(), "30".to_string())],
        )
        .await;
        match out_429 {
            StreamPreludeOutcome::UpstreamError(err) => {
                assert_eq!(err.status, 429);
                assert!(
                    err.headers
                        .iter()
                        .any(|(k, v)| k == "retry-after" && v == "30")
                );
                assert!(String::from_utf8_lossy(&err.body).contains("slow down after ping"));
            }
            _ => panic!("前导 SSE 注释心跳后的多行裸 JSON 429 必须识别为 UpstreamError(429)"),
        }

        let only_comments = ": keep-alive\r\n\r\n: ping\n\n";
        let out_empty = probe_single_eof_chunk(only_comments, RelayProtocol::Anthropic, &[]).await;
        assert!(matches!(
            out_empty,
            StreamPreludeOutcome::PrematureEof { empty: true }
        ));
    }

    #[test]
    fn passthrough_guard_flags_oversized_bare_json_error_without_queue_desync() {
        let big_msg = "x".repeat(70 * 1024);
        let cases = [
            (
                RelayProtocol::Anthropic,
                format!(
                    "{{\"type\":\"error\",\"error\":{{\"type\":\"api_error\",\"message\":\"{big_msg}\"}}}}\n"
                ),
            ),
            (
                RelayProtocol::Responses,
                format!(
                    "{{\"type\":\"error\",\"error\":{{\"type\":\"server_error\",\"message\":\"{big_msg}\"}}}}\n"
                ),
            ),
            (
                RelayProtocol::ChatCompletions,
                format!("{{\"error\":{{\"type\":\"api_error\",\"message\":\"{big_msg}\"}}}}\n"),
            ),
        ];

        for (proto, bare_line) in cases {
            let chunk = format!(
                "{bare_line}data: {{\"type\":\"content_block_delta\",\"delta\":{{\"text\":\"after\"}}}}\n\n"
            );
            let mut parser = SseParser::default();
            let mut guard = PassthroughSseGuard::default();
            let frames = parser.push(chunk.as_bytes());
            assert_eq!(frames.len(), 2, "{proto:?}: 应解析出裸 JSON 与后续正常帧");
            assert!(frames[0].from_bare_json);
            assert!(!frames[1].from_bare_json);
            let err = guard
                .observe_frame(proto, &frames[0])
                .expect("超 64 KiB 裸 JSON 错误行必须被捕获");
            assert!(
                !err.already_protocol_compliant,
                "{proto:?}: 超 64 KiB 无 data: 裸 JSON 错误行绝不能误判为已合规"
            );
            assert!(
                guard.observe_frame(proto, &frames[1]).is_none(),
                "{proto:?}: 后续正常帧不应受队列错位污染"
            );
        }
    }

    #[tokio::test]
    async fn null_top_level_error_falls_back_to_nested_response_error_and_rejects_null_compliant() {
        let nested_err = "event: message\ndata: {\"error\":null,\"response\":{\"error\":{\"code\":\"server_error\",\"message\":\"inner boom\"}}}\n\n";
        let out = probe_single_eof_chunk(nested_err, RelayProtocol::Responses, &[]).await;
        match out {
            StreamPreludeOutcome::UpstreamError(err) => {
                let body = String::from_utf8_lossy(&err.body);
                assert!(
                    body.contains("inner boom"),
                    "顶层 error: null 绝不能短路漏检内层 /response/error，实际：{body}"
                );
            }
            _ => panic!("顶层 error: null + 内层 /response/error 必须被首帧探针拦截"),
        }

        let mut parser = SseParser::default();
        let mut guard = PassthroughSseGuard::default();
        let frames = parser.push(nested_err.as_bytes());
        let observed = guard
            .observe_frame(RelayProtocol::Responses, &frames[0])
            .expect("PassthroughSseGuard 必须穿透顶层 error: null 捕获内层 /response/error");
        assert_eq!(observed.message, "inner boom");

        let null_failed = "event: response.failed\ndata: {\"error\":null}\n\n";
        let mut parser2 = SseParser::default();
        let mut guard2 = PassthroughSseGuard::default();
        let frames2 = parser2.push(null_failed.as_bytes());
        let observed_null = guard2
            .observe_frame(RelayProtocol::Responses, &frames2[0])
            .expect("event: response.failed 应被识别为错误帧");
        assert!(
            !observed_null.already_protocol_compliant,
            "event: response.failed 仅带 error: null 时绝不能判为已合规错误帧"
        );

        // 2) 带 type: response.failed + error: null 同样不可误判合规；首帧规范化正文不可原样吐出 error: null。
        let typed_null =
            "event: response.failed\ndata: {\"type\":\"response.failed\",\"error\":null}\n\n";
        let mut p3 = SseParser::default();
        let mut g3 = PassthroughSseGuard::default();
        let f3 = p3.push(typed_null.as_bytes());
        assert!(
            !g3.observe_frame(RelayProtocol::Responses, &f3[0])
                .unwrap()
                .already_protocol_compliant
        );
        match probe_single_eof_chunk(typed_null, RelayProtocol::Responses, &[]).await {
            StreamPreludeOutcome::UpstreamError(err) => {
                let v: Value = serde_json::from_slice(&err.body).unwrap();
                assert!(v.get("error").is_some_and(|e| !e.is_null()));
            }
            _ => panic!("typed null response.failed 必须被拦截并规范化为非 null error"),
        }

        // 3) 顶层空串 error: "" 穿透至内层 /response/error；前导 ping 帧 + 多行裸 JSON 429 仍可精准拦截。
        let empty_str_nested = "event: message\ndata: {\"error\":\"\",\"response\":{\"error\":{\"code\":\"model_not_found\",\"message\":\"nested empty\"}}}\n\n";
        match probe_single_eof_chunk(empty_str_nested, RelayProtocol::Responses, &[]).await {
            StreamPreludeOutcome::UpstreamError(err) => {
                let v: Value = serde_json::from_slice(&err.body).unwrap();
                assert_eq!(
                    v.pointer("/error/code").and_then(Value::as_str),
                    Some("model_not_found")
                );
            }
            _ => panic!("顶层空串 error 必须穿透并拆包内层 /response/error"),
        }

        let ping_then_multiline_429 = concat!(
            "event: ping\ndata: {\"type\":\"ping\"}\n\n",
            "\u{feff}: keep-alive\r\n\r\n",
            "{\n  \"error\": {\n    \"type\": \"rate_limit_error\",\n    \"message\": \"after ping 429\"\n  }\n}\n"
        );
        match probe_single_eof_chunk(
            ping_then_multiline_429,
            RelayProtocol::Anthropic,
            &[("retry-after".to_string(), "15".to_string())],
        )
        .await
        {
            StreamPreludeOutcome::UpstreamError(err) => {
                assert_eq!(err.status, 429);
                assert!(
                    err.headers
                        .iter()
                        .any(|(k, v)| k == "retry-after" && v == "15")
                );
            }
            _ => panic!("前导 ping 帧后的多行裸 JSON 429 必须识别为 UpstreamError(429)"),
        }
    }
}
