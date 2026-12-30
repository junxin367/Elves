//! Magpie 风格的上游协议地址规范化（DetectBase）、四协议并发探测、错误分类与 `/v1/models` 缓存。
//!
//! 用户要求：代理侧不再要求手工填写逐模型协议映射表；渠道只需填一个 Base URL 和 API Key，
//! 运行时和“探测协议”按钮均按本模块的统一规则拼接四协议端点、自动识别不支持的入口协议并降级。

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::gateway::ir::{
    SseParser, is_claude_model, is_deepseek_model, is_gemini_model, is_openai_responses_family,
};
use crate::request_headers::ResponsesRequestOperation;
use crate::settings::{DetectedProtocolEndpoint, RelayProfile, RelayProtocol};

const PROBE_TIMEOUT: Duration = Duration::from_secs(18);
const MODELS_FETCH_TIMEOUT: Duration = Duration::from_secs(10);
const MODELS_CACHE_TTL: Duration = Duration::from_secs(300);
const ANTHROPIC_VERSION: &str = "2023-06-01";
const MAX_PROBE_STREAM_BYTES: usize = 128 * 1024;

/// Anthropic 鉴权头发送策略（针对官方端点或拒绝双鉴权头的中转站自适应记忆）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnthropicAuthStyle {
    Dual,
    ApiKeyOnly,
    BearerOnly,
}

/// 参考 Magpie `DetectBase`：将用户填写的单个上游 Base URL 规范化为目标协议期望的根地址。
///
/// - 先剥离误贴的 `?query` / `#fragment`，再剔除完整端点尾巴（`/chat/completions`、`/responses`、
///   `/responses/compact`、`/v1/messages`、`/messages`、`/models/...`、`/interactions`）。
/// - `Anthropic`：去掉末尾 `/v1`（请求时统一拼 `/v1/messages` 与 `/v1/messages/count_tokens`）。
/// - `Gemini`：纯域名自动补 `/v1beta`，路径恰好为 `/v1` 时改写为 `/v1beta`，其余自定义路径保留。
/// - `Responses` / `ChatCompletions`：纯域名自动补 `/v1`，已有路径保留。
pub fn detect_base(raw_base: &str, protocol: RelayProtocol) -> String {
    let stripped_qf = raw_base
        .trim()
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/');
    let mut u = stripped_qf.to_string();
    if u.is_empty() {
        return String::new();
    }

    let known_tails = [
        "/chat/completions",
        "/responses/compact",
        "/responses",
        "/v1/messages/count_tokens",
        "/messages/count_tokens",
        "/v1/messages",
        "/messages",
        "/interactions",
    ];
    loop {
        let lower = u.to_ascii_lowercase();
        let mut stripped = false;
        for tail in known_tails {
            if lower.ends_with(tail) {
                let new_len = u.len() - tail.len();
                u.truncate(new_len);
                u = u.trim_end_matches('/').to_string();
                stripped = true;
                break;
            }
        }
        if !stripped {
            if let Some(idx) = find_models_suffix_start(&u) {
                u.truncate(idx);
                u = u.trim_end_matches('/').to_string();
                stripped = true;
            }
        }
        if !stripped {
            break;
        }
    }

    if u.is_empty() {
        return String::new();
    }

    match protocol {
        RelayProtocol::Anthropic => {
            if u.to_ascii_lowercase().ends_with("/v1") {
                u.truncate(u.len() - 3);
                u = u.trim_end_matches('/').to_string();
            }
            u
        }
        RelayProtocol::Gemini => {
            if let Ok(parsed) = reqwest::Url::parse(&u) {
                let path = parsed.path().trim_matches('/');
                if path.is_empty() {
                    return format!("{u}/v1beta");
                }
                if path.eq_ignore_ascii_case("v1") {
                    return format!("{u}beta");
                }
            }
            u
        }
        RelayProtocol::Responses | RelayProtocol::ChatCompletions => {
            if let Ok(parsed) = reqwest::Url::parse(&u) {
                if parsed.path().trim_matches('/').is_empty() {
                    return format!("{u}/v1");
                }
            }
            u
        }
    }
}

fn find_models_suffix_start(url: &str) -> Option<usize> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let path = parsed.path();
    let lower_path = path.to_ascii_lowercase();
    let pos = lower_path.rfind("/models")?;
    let after = &path[pos + "/models".len()..];
    if after.is_empty() || after.starts_with('/') {
        let prefix_len = url.len().saturating_sub(path.len());
        if url.ends_with(path) {
            return Some(prefix_len + pos);
        }
    }
    None
}

/// 判断地址路径是否已经包含版本段（如 `/v1`、`/v3`、`/v4`、`/v1beta`、`/v1beta/openai`），避免对智谱/火山等地址误补 `/v1`。
pub fn is_versioned_path(base: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(base) else {
        return false;
    };
    let segments: Vec<&str> = parsed.path().split('/').filter(|s| !s.is_empty()).collect();
    if let Some(last) = segments.last() {
        if is_version_segment(last) {
            return true;
        }
        if last.eq_ignore_ascii_case("openai")
            && segments
                .len()
                .checked_sub(2)
                .and_then(|idx| segments.get(idx))
                .is_some_and(|prev| is_version_segment(prev))
        {
            return true;
        }
    }
    false
}

fn is_version_segment(seg: &str) -> bool {
    let lower = seg.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix('v') else {
        return false;
    };
    let mut chars = rest.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_digit())
}

/// 获取指定渠道在指定协议下最终使用的根地址（优先采用来源匹配且探测确认后的地址）。
pub fn effective_protocol_base(profile: &RelayProfile, protocol: RelayProtocol) -> String {
    if let Some(detected) = profile.detected_base_url(protocol) {
        return detected.trim_end_matches('/').to_string();
    }
    detect_base(profile.effective_base_url(), protocol)
}

pub fn responses_endpoint_url(
    profile: &RelayProfile,
    operation: ResponsesRequestOperation,
) -> String {
    let base = effective_protocol_base(profile, RelayProtocol::Responses);
    match operation {
        ResponsesRequestOperation::Create => format!("{base}/responses"),
        ResponsesRequestOperation::Compact => format!("{base}/responses/compact"),
    }
}

pub fn chat_completions_endpoint_url(profile: &RelayProfile) -> String {
    let base = effective_protocol_base(profile, RelayProtocol::ChatCompletions);
    format!("{base}/chat/completions")
}

pub fn anthropic_messages_endpoint_url(profile: &RelayProfile) -> String {
    let base = effective_protocol_base(profile, RelayProtocol::Anthropic);
    format!("{base}/v1/messages")
}

pub fn anthropic_count_tokens_endpoint_url(profile: &RelayProfile) -> String {
    let base = effective_protocol_base(profile, RelayProtocol::Anthropic);
    format!("{base}/v1/messages/count_tokens")
}

pub fn gemini_generate_endpoint_url(profile: &RelayProfile, model: &str, stream: bool) -> String {
    let base = effective_protocol_base(profile, RelayProtocol::Gemini);
    let clean_model = encode_gemini_model_path(model);
    if stream {
        format!("{base}/models/{clean_model}:streamGenerateContent?alt=sse")
    } else {
        format!("{base}/models/{clean_model}:generateContent")
    }
}

fn encode_gemini_model_path(model: &str) -> String {
    let trimmed = model.trim();
    let clean = trimmed.strip_prefix("models/").unwrap_or(trimmed);
    clean
        .split('/')
        .map(percent_encode_path_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn percent_encode_path_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for byte in seg.bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub fn models_endpoint_url(profile: &RelayProfile) -> String {
    let base = profile
        .detected_base_url(RelayProtocol::Responses)
        .or_else(|| profile.detected_base_url(RelayProtocol::ChatCompletions))
        .map(|s| s.trim_end_matches('/').to_string())
        .unwrap_or_else(|| {
            detect_base(profile.effective_base_url(), RelayProtocol::ChatCompletions)
        });
    format!("{base}/models")
}

/// 判断目标 URL 是否属于官方 OpenAI 接口宿主。
pub fn is_official_openai_host(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    host.eq_ignore_ascii_case("api.openai.com")
}

/// 判断目标 URL 是否属于官方 Google Gemini 接口宿主。
pub fn is_official_gemini_host(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    host.eq_ignore_ascii_case("generativelanguage.googleapis.com")
}

/// 判断目标 URL 是否要求 Anthropic 仅发 `x-api-key`（官方 Anthropic / Bedrock 等拒绝同时附带 Bearer）。
pub fn anthropic_prefers_api_key_only(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    lower == "api.anthropic.com"
        || lower.ends_with(".anthropic.com")
        || lower.contains("bedrock-runtime")
}

/// 默认的 Anthropic 鉴权头策略。
pub fn default_anthropic_auth_style(url: &str) -> AnthropicAuthStyle {
    if anthropic_prefers_api_key_only(url) {
        AnthropicAuthStyle::ApiKeyOnly
    } else {
        AnthropicAuthStyle::Dual
    }
}

/// 参考 Magpie `BothAuthRefused`：检测 401/400 是否因同时发送 `x-api-key` 与 `Authorization: Bearer` 被拒绝。
pub fn is_both_auth_refused(status: u16, body: &[u8]) -> bool {
    if status != 401 && status != 400 && status != 403 {
        return false;
    }
    let words = extract_searchable_words(body);
    const PHRASES: &[&str] = &[
        "x-api-key 和 authorization 不可以同时存在",
        "cannot specify both",
        "both x-api-key and authorization",
        "only one authentication",
        "multiple authentication",
        "同时存在",
    ];
    if PHRASES.iter().any(|p| words.contains(p)) {
        return true;
    }
    words.contains("x-api-key")
        && words.contains("authorization")
        && (words.contains("both") || words.contains("同时") || words.contains("conflict"))
}

/// 参考 Magpie `StreamRequired`：检测上游是否要求强制设置 `"stream": true`。
pub fn is_stream_required_error(status: u16, body: &[u8]) -> bool {
    if status != 400 && status != 422 {
        return false;
    }
    let words = extract_searchable_words(body);
    const PHRASES: &[&str] = &[
        "stream must be set to true",
        "stream must be true",
        "requires stream",
        "only supports stream",
        "streaming is required",
        "must set stream to true",
        "stream=true is required",
        "仅支持流式",
        "必须开启流式",
    ];
    PHRASES.iter().any(|p| words.contains(p))
        || (words.contains("stream") && words.contains("must be") && words.contains("true"))
}

/// 检测 Chat 400 是否要求在 `max_tokens` 与 `max_completion_tokens` 之间互换。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatTokenFieldSwap {
    UseMaxCompletionTokens,
    UseMaxTokens,
}

pub fn detect_chat_token_field_swap(status: u16, body: &[u8]) -> Option<ChatTokenFieldSwap> {
    if status != 400 && status != 422 {
        return None;
    }
    let words = extract_searchable_words(body);
    if words.contains("max_completion_tokens")
        && (words.contains("max_tokens")
            || words.contains("use 'max_completion_tokens'")
            || words.contains("use `max_completion_tokens`")
            || words.contains("unsupported parameter"))
    {
        if words.contains("max_completion_tokens")
            && (words.contains("unknown parameter: 'max_completion_tokens'")
                || words.contains("unrecognized request argument supplied: max_completion_tokens")
                || words.contains("use 'max_tokens'"))
        {
            return Some(ChatTokenFieldSwap::UseMaxTokens);
        }
        return Some(ChatTokenFieldSwap::UseMaxCompletionTokens);
    }
    None
}

/// Anthropic `output_config.effort` 档位从低到高排序（复用协议层单一真源，供降级与上限钳位共用）。
use elves_protocol_types::ANTHROPIC_EFFORT_ORDER;

/// 检测 Anthropic 400 是否因思考签名无效、不可修改或 `redacted_thinking` 无效被拒绝。
pub fn is_invalid_thinking_signature_error(status: u16, body: &[u8]) -> bool {
    elves_protocol_types::classify_anthropic_http_error(status, body)
        == elves_protocol_types::ElvesErrorKind::InvalidThinkingSignature
}

/// 检测 Anthropic 兼容网关是否因 DeepSeek 带工具历史缺失 `reasoning_content` 而返回 400 拒绝。
pub fn is_deepseek_thinking_tool_history_rejection(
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
        .is_some_and(is_deepseek_model);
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
        .is_some_and(|msgs| msgs.iter().any(super::is_assistant_role_message));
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

/// 检测 Anthropic 400 是否因拒绝高档 `output_config.effort` 触发参数错误。
pub fn is_anthropic_effort_rejected_error(status: u16, body: &[u8]) -> bool {
    elves_protocol_types::classify_anthropic_http_error(status, body)
        == elves_protocol_types::ElvesErrorKind::EffortUnsupported
}

/// 将 Anthropic 请求体中的 `output_config.effort` 降档：若错误文案列出了有效档位则按完整词边界直降到最高有效档，否则逐档下调。
pub fn step_down_anthropic_body_effort(body: &mut Value, err_bytes: &[u8]) -> Option<String> {
    let cur = body
        .pointer("/output_config/effort")
        .and_then(Value::as_str)?;
    let next = elves_protocol_types::step_down_anthropic_effort_from_error(cur, err_bytes)?;
    if let Some(cfg) = body.get_mut("output_config").and_then(Value::as_object_mut) {
        cfg.insert("effort".to_string(), Value::String(next.to_string()));
        return Some(next.to_string());
    }
    None
}

/// 按已记住的渠道最高可用档位预先钳位 Anthropic 请求体中的 `output_config.effort`。
pub fn clamp_anthropic_body_effort(body: &mut Value, max_effort: &str) {
    let Some(cur) = body
        .pointer("/output_config/effort")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
    else {
        return;
    };
    let cur_rank = ANTHROPIC_EFFORT_ORDER.iter().position(|&e| e == cur);
    let max_rank = ANTHROPIC_EFFORT_ORDER
        .iter()
        .position(|&e| e.eq_ignore_ascii_case(max_effort));
    if let (Some(c), Some(m)) = (cur_rank, max_rank) {
        if c > m {
            if let Some(cfg) = body.get_mut("output_config").and_then(Value::as_object_mut) {
                cfg.insert(
                    "effort".to_string(),
                    Value::String(ANTHROPIC_EFFORT_ORDER[m].to_string()),
                );
            }
        }
    }
}

/// 参考 Magpie `catalog.go` 的上游失败分类，决定在发首字节前是切协议、切聚合渠道还是原样返回。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpstreamErrorClass {
    /// 上游在协议级别明确拒绝某端点（如 405/501 或不支持 `/v1/messages` 转发），按 `(provider, \x01api, protocol)` 标记 unfit。
    ApiRefused,
    /// 模型与当前入口协议不匹配（或端点路径返回路由 404），按 `(provider, model, protocol)` 标记 unfit 并立即换下一协议重试。
    WrongEndpoint,
    /// 上游中转汇报当前渠道/分组无可用通道（503/404），可先试同上游下一协议或故障转移到聚合组下一成员。
    NoChannel,
    /// 上游汇报模型不存在或无权访问，聚合模式下可切下一成员重试。
    ModelNotFound,
    /// 聚合模式下应切下一成员的账号/权限/余额/超时类错误（401/402/403/408/451 或余额不足 400）。
    MemberUnavailable,
    /// 5xx 服务端异常，聚合模式下可切下一成员重试。
    TransientServer,
    /// 429 限流：遵循用户规则原样透传给客户端（含 `Retry-After`），不冷却不吞错。
    RateLimited,
    /// 其他客户端请求参数错误（400 等），直接返回给调用方。
    ClientError,
}

/// 提取响应体中的可检索文本（先尝试解析 JSON 叶子字符串，自动反转义 `\uXXXX`，避免中文错误被 Unicode 转义绕过匹配）。
pub fn extract_searchable_words(body: &[u8]) -> String {
    let mut parts = Vec::new();
    if let Ok(value) = serde_json::from_slice::<Value>(body) {
        collect_json_strings(&value, &mut parts);
    }
    if parts.is_empty() {
        return String::from_utf8_lossy(body).to_lowercase();
    }
    parts.join(" ").to_lowercase()
}

fn collect_json_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s) => {
            if !s.trim().is_empty() {
                out.push(s.clone());
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_json_strings(item, out);
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_json_strings(v, out);
            }
        }
        _ => {}
    }
}

fn extract_error_codes(parsed: Option<&Value>) -> Vec<String> {
    let Some(v) = parsed else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for candidate in [
        v.pointer("/error/code"),
        v.pointer("/error/type"),
        v.get("code"),
        v.get("type"),
    ] {
        if let Some(s) = candidate
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let lower = s.to_ascii_lowercase();
            if !out.contains(&lower) {
                out.push(lower);
            }
        }
    }
    out
}

pub fn classify_upstream_error(status: u16, body: &[u8]) -> UpstreamErrorClass {
    if status == 429 {
        return UpstreamErrorClass::RateLimited;
    }

    let words = extract_searchable_words(body);
    let parsed_json = serde_json::from_slice::<Value>(body).ok();
    let error_codes = extract_error_codes(parsed_json.as_ref());

    if status == 405 || status == 501 {
        return UpstreamErrorClass::ApiRefused;
    }

    if (400..500).contains(&status) && is_api_refused_words(&words) {
        return UpstreamErrorClass::ApiRefused;
    }

    if (400..500).contains(&status) && is_wrong_endpoint_words(&words, &error_codes) {
        return UpstreamErrorClass::WrongEndpoint;
    }

    if is_no_channel_error(status, &words, &error_codes) {
        return UpstreamErrorClass::NoChannel;
    }

    if (status == 404 || status == 400 || status == 403)
        && is_model_not_found_error(&words, &error_codes)
    {
        return UpstreamErrorClass::ModelNotFound;
    }

    // 常规 404（非模型不存在、非无可用渠道）通常是该中转站未实现此协议端点路径（如未开 /v1/responses 或 /v1/messages）。
    if status == 404 {
        return UpstreamErrorClass::WrongEndpoint;
    }

    // 聚合模式下账号鉴权失败、欠费、封禁、地区受限或请求超时可故障转移到下一成员（单渠道仍原样返回）。
    if matches!(status, 401 | 402 | 403 | 408 | 451) || is_balance_or_quota_error(status, &words) {
        return UpstreamErrorClass::MemberUnavailable;
    }

    if status >= 500 {
        return UpstreamErrorClass::TransientServer;
    }

    UpstreamErrorClass::ClientError
}

fn is_api_refused_words(words: &str) -> bool {
    const PHRASES: &[&str] = &[
        "does not allow /v1/messages dispatch",
        "messages dispatch is not allowed",
        "messages endpoint is disabled",
        "does not support /v1/messages",
        "method not allowed",
    ];
    PHRASES.iter().any(|p| words.contains(p))
}

fn is_wrong_endpoint_words(words: &str, error_codes: &[String]) -> bool {
    if error_codes
        .iter()
        .any(|c| c == "unsupported_api_for_model" || c == "unsupported_endpoint")
    {
        return true;
    }
    const PHRASES: &[&str] = &[
        "not a chat model",
        "not supported in /v1/chat/completions",
        "not supported in the v1/chat/completions",
        "not supported in /v1/responses",
        "not supported in the v1/responses",
        "only supported in v1/responses",
        "only supported in /v1/responses",
        "use /v1/responses",
        "use v1/responses",
        "use /v1/chat/completions",
        "use v1/chat/completions",
        "use the responses api",
        "not accessible via the",
        "no model endpoints available given user constraints",
        "unsupported_api_for_model",
        "is not supported for format",
        "does not support this protocol",
        "does not support responses api",
        "requires responses",
        "endpoint is not supported",
        "unsupported protocol",
        "protocol not supported",
        "invalid url (post",
        "不支持 /v1/chat/completions",
        "不支持 /v1/responses",
        "不支持该协议",
        "改用 /v1/responses",
        "改用 /v1/chat/completions",
        "入口协议",
    ];
    PHRASES.iter().any(|p| words.contains(p))
}

fn is_no_channel_error(status: u16, words: &str, error_codes: &[String]) -> bool {
    if status == 503 || status == 404 {
        const PHRASES: &[&str] = &["no available channel", "无可用渠道", "没有可用渠道"];
        if PHRASES.iter().any(|p| words.contains(p)) {
            return true;
        }
    }
    if status == 404
        && error_codes.iter().any(|c| c == "model_not_found")
        && ["channel", "渠道", "分组", "under group"]
            .iter()
            .any(|p| words.contains(p))
    {
        return true;
    }
    false
}

fn is_model_not_found_error(words: &str, error_codes: &[String]) -> bool {
    if error_codes.iter().any(|c| c == "model_not_found") {
        return true;
    }
    const PHRASES: &[&str] = &[
        "model_not_found",
        "model not found",
        "does not exist",
        "模型不存在",
        "无权访问该模型",
    ];
    PHRASES.iter().any(|p| words.contains(p))
}

fn is_balance_or_quota_error(status: u16, words: &str) -> bool {
    if status != 400 && status != 422 {
        return false;
    }
    const PHRASES: &[&str] = &[
        "insufficient_quota",
        "insufficient balance",
        "credit balance is too low",
        "余额不足",
        "额度不足",
        "已用完",
    ];
    PHRASES.iter().any(|p| words.contains(p))
}

/// 并发探测上游渠道支持的 4 种协议（Responses / Chat Completions / Anthropic / Gemini）。
pub async fn probe_upstream_protocols(
    profile: &RelayProfile,
    explicit_model: Option<&str>,
) -> anyhow::Result<Vec<DetectedProtocolEndpoint>> {
    let raw_base = profile.effective_base_url();
    anyhow::ensure!(!raw_base.is_empty(), "请先填写上游 Base URL");
    let parsed = reqwest::Url::parse(raw_base)
        .map_err(|_| anyhow::anyhow!("上游 Base URL 必须以 http:// 或 https:// 开头"))?;
    anyhow::ensure!(
        matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some(),
        "上游 Base URL 必须以 http:// 或 https:// 开头"
    );

    let client = crate::http_client::proxied_client_for_url_with_timeout(
        raw_base,
        &profile.user_agent,
        PROBE_TIMEOUT,
    )?;
    let custom_model = explicit_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let catalog_ids = if custom_model.is_none() {
        fetch_upstream_model_ids(&client, profile)
            .await
            .unwrap_or_default()
            .0
    } else {
        Vec::new()
    };

    let responses_model = custom_model
        .clone()
        .unwrap_or_else(|| pick_probe_model(&catalog_ids, RelayProtocol::Responses));
    let chat_model = custom_model
        .clone()
        .unwrap_or_else(|| pick_probe_model(&catalog_ids, RelayProtocol::ChatCompletions));
    let anthropic_model = custom_model
        .clone()
        .unwrap_or_else(|| pick_probe_model(&catalog_ids, RelayProtocol::Anthropic));
    let gemini_model = custom_model
        .clone()
        .unwrap_or_else(|| pick_probe_model(&catalog_ids, RelayProtocol::Gemini));

    let (responses, chat, anthropic, gemini) = tokio::join!(
        probe_single_protocol(&client, profile, RelayProtocol::Responses, &responses_model),
        probe_single_protocol(
            &client,
            profile,
            RelayProtocol::ChatCompletions,
            &chat_model
        ),
        probe_single_protocol(&client, profile, RelayProtocol::Anthropic, &anthropic_model),
        probe_single_protocol(&client, profile, RelayProtocol::Gemini, &gemini_model),
    );

    Ok(vec![responses, chat, anthropic, gemini])
}

/// 排除生图、语音、向量、重排、视频、审核等非对话模型，避免探测误挑 `gpt-image-1-mini` / `gpt-4o-mini-tts`。
pub fn is_non_chat_model(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    const NON_CHAT_TOKENS: &[&str] = &[
        "image",
        "dall-e",
        "imagen",
        "midjourney",
        "flux",
        "-tts",
        "tts-",
        "transcribe",
        "whisper",
        "realtime",
        "audio",
        "speech",
        "embedding",
        "embed-",
        "bge-",
        "rerank",
        "moderation",
        "sora",
        "veo",
        "video",
        "aqa",
    ];
    NON_CHAT_TOKENS.iter().any(|t| lower.contains(t))
}

fn pick_probe_model(catalog_ids: &[String], protocol: RelayProtocol) -> String {
    let chat_candidates: Vec<&String> = catalog_ids
        .iter()
        .filter(|id| !is_non_chat_model(id))
        .collect();
    let matches_family = |id: &str| match protocol {
        RelayProtocol::Responses => is_openai_responses_family(id),
        RelayProtocol::ChatCompletions => {
            is_openai_responses_family(id) || (!is_claude_model(id) && !is_gemini_model(id))
        }
        RelayProtocol::Anthropic => is_claude_model(id),
        RelayProtocol::Gemini => is_gemini_model(id),
    };

    let cheap_hints = ["mini", "nano", "haiku", "flash", "lite"];
    if let Some(found) = chat_candidates.iter().find(|id| {
        let lower = id.to_ascii_lowercase();
        matches_family(id) && cheap_hints.iter().any(|h| lower.contains(h))
    }) {
        return (*found).clone();
    }
    if let Some(found) = chat_candidates.iter().find(|id| matches_family(id)) {
        return (*found).clone();
    }
    if let Some(first) = chat_candidates.first() {
        return (*first).clone();
    }

    match protocol {
        RelayProtocol::Responses => "gpt-5.4-mini".to_string(),
        RelayProtocol::ChatCompletions => "gpt-4o-mini".to_string(),
        RelayProtocol::Anthropic => "claude-haiku-4-5".to_string(),
        RelayProtocol::Gemini => "gemini-2.5-flash".to_string(),
    }
}

async fn probe_single_protocol(
    client: &reqwest::Client,
    profile: &RelayProfile,
    protocol: RelayProtocol,
    model: &str,
) -> DetectedProtocolEndpoint {
    let base = detect_base(profile.effective_base_url(), protocol);
    let started = Instant::now();
    let result = send_protocol_probe(client, &base, &profile.api_key, protocol, model).await;

    // Magpie 自动补 `/v1` 重试：当用户填了带自定义前缀但未含版本段（如 `/v1`/`/v4`）的地址，
    // 返回 404 或 HTML 假 200/502 时自动补 `/v1` 再试一次。
    if matches!(
        protocol,
        RelayProtocol::Responses | RelayProtocol::ChatCompletions
    ) && !is_versioned_path(&base)
        && result.should_retry_with_v1
    {
        let v1_base = format!("{}/v1", base.trim_end_matches('/'));
        let retry = send_protocol_probe(client, &v1_base, &profile.api_key, protocol, model).await;
        if retry.supported {
            return DetectedProtocolEndpoint {
                protocol,
                base_url: v1_base,
                supported: true,
                status_code: retry.status_code,
                latency_ms: Some(started.elapsed().as_millis() as u64),
                message: retry.message,
            };
        }
        // 原路径返回了 HTML 页面，而补 `/v1` 后返回了真实的 API 鉴权/参数错误（说明有效基址实为 `/v1`）。
        if result.was_html && !retry.was_html && retry.status_code.is_some_and(|s| s != 404) {
            return DetectedProtocolEndpoint {
                protocol,
                base_url: v1_base,
                supported: false,
                status_code: retry.status_code,
                latency_ms: Some(started.elapsed().as_millis() as u64),
                message: format!("{}（已自动尝试 /v1）", retry.message),
            };
        }
    }

    DetectedProtocolEndpoint {
        protocol,
        base_url: base,
        supported: result.supported,
        status_code: result.status_code,
        latency_ms: Some(started.elapsed().as_millis() as u64),
        message: result.message,
    }
}

struct ProbeOutcome {
    supported: bool,
    status_code: Option<u16>,
    message: String,
    should_retry_with_v1: bool,
    was_html: bool,
    raw_body: Vec<u8>,
}

fn responses_probe_body(model: &str, stream: bool) -> Value {
    // 使用标准 message item 数组而非裸字符串，兼容 CRS / sub2api / Codex 严格校验列表的后端。
    json!({
        "model": model,
        "input": [{
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "ping"}]
        }],
        "max_output_tokens": 16,
        "stream": stream
    })
}

async fn send_protocol_probe(
    client: &reqwest::Client,
    base: &str,
    api_key: &str,
    protocol: RelayProtocol,
    model: &str,
) -> ProbeOutcome {
    let (url, body) = match protocol {
        RelayProtocol::Responses => (
            format!("{}/responses", base.trim_end_matches('/')),
            responses_probe_body(model, false),
        ),
        RelayProtocol::ChatCompletions => (
            format!("{}/chat/completions", base.trim_end_matches('/')),
            json!({
                "model": model,
                "messages": [{"role": "user", "content": "ping"}],
                "max_tokens": 16,
                "stream": false
            }),
        ),
        RelayProtocol::Anthropic => (
            format!("{}/v1/messages", base.trim_end_matches('/')),
            json!({
                "model": model,
                "max_tokens": 16,
                "messages": [{"role": "user", "content": "ping"}]
            }),
        ),
        RelayProtocol::Gemini => (
            format!(
                "{}/models/{}:generateContent",
                base.trim_end_matches('/'),
                encode_gemini_model_path(model)
            ),
            json!({
                "contents": [{"role": "user", "parts": [{"text": "ping"}]}],
                "generationConfig": {"maxOutputTokens": 16}
            }),
        ),
    };

    let mut auth_style = default_anthropic_auth_style(&url);
    let mut outcome =
        execute_probe_http(client, &url, api_key, protocol, auth_style, &body, false).await;

    // Anthropic 双鉴权头被拒时，依次自动回退单 `x-api-key` 与单 `Authorization: Bearer`。
    if !outcome.supported
        && protocol == RelayProtocol::Anthropic
        && auth_style == AnthropicAuthStyle::Dual
        && outcome
            .status_code
            .is_some_and(|s| is_both_auth_refused(s, &outcome.raw_body))
    {
        for fallback_style in [
            AnthropicAuthStyle::ApiKeyOnly,
            AnthropicAuthStyle::BearerOnly,
        ] {
            let retry = execute_probe_http(
                client,
                &url,
                api_key,
                protocol,
                fallback_style,
                &body,
                false,
            )
            .await;
            if retry.supported {
                auth_style = fallback_style;
                outcome = retry;
                break;
            }
            outcome = retry;
        }
    }

    // Chat 兼容处理：较新 OpenAI 模型要求 max_completion_tokens，或仅支持流式。
    if !outcome.supported && protocol == RelayProtocol::ChatCompletions {
        let status = outcome.status_code.unwrap_or(0);
        if matches!(
            detect_chat_token_field_swap(status, &outcome.raw_body),
            Some(ChatTokenFieldSwap::UseMaxCompletionTokens)
        ) {
            let retry_body = json!({
                "model": model,
                "messages": [{"role": "user", "content": "ping"}],
                "max_completion_tokens": 16,
                "stream": false
            });
            outcome = execute_probe_http(
                client,
                &url,
                api_key,
                protocol,
                auth_style,
                &retry_body,
                false,
            )
            .await;
        }
        if !outcome.supported
            && outcome
                .status_code
                .is_some_and(|s| is_stream_required_error(s, &outcome.raw_body))
        {
            let retry_body = json!({
                "model": model,
                "messages": [{"role": "user", "content": "ping"}],
                "max_tokens": 16,
                "stream": true
            });
            outcome = execute_probe_http(
                client,
                &url,
                api_key,
                protocol,
                auth_style,
                &retry_body,
                true,
            )
            .await;
        }
    }

    // Responses 兼容处理：部分上游强制要求 stream: true。
    if !outcome.supported
        && protocol == RelayProtocol::Responses
        && outcome
            .status_code
            .is_some_and(|s| is_stream_required_error(s, &outcome.raw_body))
    {
        let retry_body = responses_probe_body(model, true);
        outcome = execute_probe_http(
            client,
            &url,
            api_key,
            protocol,
            auth_style,
            &retry_body,
            true,
        )
        .await;
    }

    outcome
}

async fn execute_probe_http(
    client: &reqwest::Client,
    url: &str,
    api_key: &str,
    protocol: RelayProtocol,
    anthropic_auth: AnthropicAuthStyle,
    body: &Value,
    expect_stream: bool,
) -> ProbeOutcome {
    let mut req = client
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream");
    let key = api_key.trim();
    match protocol {
        RelayProtocol::Anthropic => {
            req = req.header("anthropic-version", ANTHROPIC_VERSION);
            req = super::apply_anthropic_auth_headers(req, key, anthropic_auth);
        }
        RelayProtocol::Gemini => {
            // Google Gemini 官方接口拒绝在 API Key 场景附带 `Authorization: Bearer`，必须仅发 `x-goog-api-key`。
            if !key.is_empty() {
                req = req.header("x-goog-api-key", key);
            }
        }
        RelayProtocol::Responses | RelayProtocol::ChatCompletions => {
            if !key.is_empty() {
                req = req.header("authorization", format!("Bearer {key}"));
            }
        }
    }

    let response = match req.json(body).send().await {
        Ok(resp) => resp,
        Err(error) => {
            return ProbeOutcome {
                supported: false,
                status_code: None,
                message: format!("网络请求失败：{error}"),
                should_retry_with_v1: false,
                was_html: false,
                raw_body: Vec::new(),
            };
        }
    };

    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();

    // 流式探测：增量读取至首个有效内容事件或错误帧即提前返回，避免等待整段回复吐完，同时识别 200 SSE 里的错误帧。
    if (200..300).contains(&status) && (expect_stream || content_type.contains("text/event-stream"))
    {
        let mut stream = response.bytes_stream();
        let mut sse = SseParser::default();
        let mut collected = Vec::new();
        while let Some(item) = stream.next().await {
            let Ok(chunk) = item else {
                break;
            };
            collected.extend_from_slice(&chunk);
            if looks_like_html(&collected) {
                return ProbeOutcome {
                    supported: false,
                    status_code: Some(status),
                    message: "上游返回了 HTML 页面，不是有效的模型协议接口".to_string(),
                    should_retry_with_v1: true,
                    was_html: true,
                    raw_body: collected,
                };
            }
            for frame in sse.push(&chunk) {
                if let Some(outcome) =
                    evaluate_probe_sse_frame(status, frame.event.as_deref(), &frame.data)
                {
                    return outcome;
                }
            }
            if collected.len() >= MAX_PROBE_STREAM_BYTES {
                break;
            }
        }
        for frame in sse.finish() {
            if let Some(outcome) =
                evaluate_probe_sse_frame(status, frame.event.as_deref(), &frame.data)
            {
                return outcome;
            }
        }
        if collected.is_empty() || looks_like_html(&collected) {
            let is_html = looks_like_html(&collected);
            return ProbeOutcome {
                supported: false,
                status_code: Some(status),
                message: "上游流式探测未返回有效事件".to_string(),
                should_retry_with_v1: is_html,
                was_html: is_html,
                raw_body: collected,
            };
        }
        // 非 SSE 但 2xx JSON 响应（部分中转无视 stream: true 返回完整 JSON）。
        if let Ok(val) = serde_json::from_slice::<Value>(&collected) {
            if let Some(err_msg) = extract_embedded_error(&val) {
                return ProbeOutcome {
                    supported: false,
                    status_code: Some(status),
                    message: format!("HTTP {status}: {err_msg}"),
                    should_retry_with_v1: false,
                    was_html: false,
                    raw_body: collected,
                };
            }
            if val.is_object() {
                return ProbeOutcome {
                    supported: true,
                    status_code: Some(status),
                    message: "协议可用".to_string(),
                    should_retry_with_v1: false,
                    was_html: false,
                    raw_body: collected,
                };
            }
        }
        return ProbeOutcome {
            supported: false,
            status_code: Some(status),
            message: "上游流式探测未识别到有效模型事件".to_string(),
            should_retry_with_v1: false,
            was_html: false,
            raw_body: collected,
        };
    }

    let raw_bytes = match response.bytes().await {
        Ok(bytes) => bytes.to_vec(),
        Err(error) => {
            return ProbeOutcome {
                supported: false,
                status_code: Some(status),
                message: format!("读取响应失败：{error}"),
                should_retry_with_v1: false,
                was_html: false,
                raw_body: Vec::new(),
            };
        }
    };

    let is_html = content_type.contains("text/html") || looks_like_html(&raw_bytes);
    if (200..300).contains(&status) {
        if raw_bytes.is_empty() || is_html {
            return ProbeOutcome {
                supported: false,
                status_code: Some(status),
                message: "上游返回了空响应或 HTML 页面，不是有效的模型协议接口".to_string(),
                should_retry_with_v1: is_html,
                was_html: is_html,
                raw_body: raw_bytes,
            };
        }
        if let Ok(val) = serde_json::from_slice::<Value>(&raw_bytes) {
            if let Some(err_msg) = extract_embedded_error(&val) {
                return ProbeOutcome {
                    supported: false,
                    status_code: Some(status),
                    message: format!("HTTP {status}: {err_msg}"),
                    should_retry_with_v1: false,
                    was_html: false,
                    raw_body: raw_bytes,
                };
            }
        }
        return ProbeOutcome {
            supported: true,
            status_code: Some(status),
            message: "协议可用".to_string(),
            should_retry_with_v1: false,
            was_html: false,
            raw_body: raw_bytes,
        };
    }

    let preview = summarize_error_body(&raw_bytes);
    let should_retry_with_v1 = status == 404 || (status == 502 && is_html);
    ProbeOutcome {
        supported: false,
        status_code: Some(status),
        message: if preview.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {preview}")
        },
        should_retry_with_v1,
        was_html: is_html,
        raw_body: raw_bytes,
    }
}

fn evaluate_probe_sse_frame(status: u16, event: Option<&str>, data: &str) -> Option<ProbeOutcome> {
    let trimmed = data.trim();
    if trimmed.is_empty() || trimmed == "[DONE]" {
        return None;
    }
    let val = serde_json::from_str::<Value>(trimmed).ok()?;
    let ev_type = val
        .get("type")
        .and_then(Value::as_str)
        .or(event)
        .unwrap_or_default();
    if ev_type == "error" || ev_type == "response.failed" {
        let msg = extract_embedded_error(&val)
            .unwrap_or_else(|| summarize_error_body(trimmed.as_bytes()));
        return Some(ProbeOutcome {
            supported: false,
            status_code: Some(status),
            message: format!("HTTP {status}: {msg}"),
            should_retry_with_v1: false,
            was_html: false,
            raw_body: trimmed.as_bytes().to_vec(),
        });
    }
    if let Some(err_msg) = extract_embedded_error(&val) {
        return Some(ProbeOutcome {
            supported: false,
            status_code: Some(status),
            message: format!("HTTP {status}: {err_msg}"),
            should_retry_with_v1: false,
            was_html: false,
            raw_body: trimmed.as_bytes().to_vec(),
        });
    }
    if val.is_object() {
        return Some(ProbeOutcome {
            supported: true,
            status_code: Some(status),
            message: "协议可用".to_string(),
            should_retry_with_v1: false,
            was_html: false,
            raw_body: trimmed.as_bytes().to_vec(),
        });
    }
    None
}

fn extract_embedded_error(val: &Value) -> Option<String> {
    if let Some(err) = val.get("error").filter(|v| !v.is_null()) {
        if let Some(msg) = err
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(truncate_chars(msg, 200));
        }
        if let Some(msg) = err.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(truncate_chars(msg, 200));
        }
    }
    if let Some(err) = val.pointer("/response/error").filter(|v| !v.is_null()) {
        if let Some(msg) = err
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(truncate_chars(msg, 200));
        }
    }
    None
}

pub fn looks_like_html(bytes: &[u8]) -> bool {
    let raw = String::from_utf8_lossy(&bytes[..bytes.len().min(512)]);
    let sample = raw
        .trim_start_matches('\u{feff}')
        .trim_start()
        .to_ascii_lowercase();
    sample.starts_with("<!doctype html")
        || sample.starts_with("<html")
        || sample.starts_with("<head")
        || sample.starts_with("<body")
}

/// 嗅探响应体是否疑似 SSE（用于上游漏发 `content-type: text/event-stream` 时识别流式内容）。
pub fn looks_like_sse(bytes: &[u8]) -> bool {
    let raw = String::from_utf8_lossy(&bytes[..bytes.len().min(256)]);
    let trimmed = raw.trim_start_matches('\u{feff}').trim_start();
    trimmed.starts_with("data:") || trimmed.starts_with("event:") || trimmed.starts_with(':')
}

pub fn summarize_error_body(bytes: &[u8]) -> String {
    if let Ok(value) = serde_json::from_slice::<Value>(bytes) {
        if let Some(msg) = value
            .pointer("/error/message")
            .or_else(|| value.get("message"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return truncate_chars(msg, 200);
        }
    }
    let text = String::from_utf8_lossy(bytes);
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, 200)
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in input.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// 进程内静默 `/v1/models` 目录缓存：供入站 `GET /v1/models` 合并返回，并在聚合路由时辅助优先命中包含该模型的成员。
#[derive(Debug, Default)]
pub struct ModelsCache {
    entries: Mutex<HashMap<String, CachedModels>>,
    inflight: Mutex<HashSet<String>>,
}

#[derive(Debug, Clone)]
struct CachedModels {
    cache_fingerprint: String,
    ids: Vec<String>,
    raw_items: Vec<Value>,
    fetched_at: Instant,
}

impl ModelsCache {
    pub fn cached_ids(&self, profile: &RelayProfile) -> Option<Vec<String>> {
        let fp = profile_fingerprint(profile);
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(&profile.id)?;
        if entry.cache_fingerprint == fp && entry.fetched_at.elapsed() < MODELS_CACHE_TTL {
            return Some(entry.ids.clone());
        }
        None
    }

    /// 尝试标记某渠道进入后台刷新（单飞防重）。
    pub fn try_begin_background_refresh(&self, profile_id: &str) -> bool {
        let mut guard = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(profile_id.to_string())
    }

    pub fn end_background_refresh(&self, profile_id: &str) {
        let mut guard = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(profile_id);
    }

    pub async fn fetch_or_cached(
        &self,
        profile: &RelayProfile,
    ) -> anyhow::Result<(Vec<String>, Vec<Value>)> {
        let fp = profile_fingerprint(profile);
        {
            let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = guard.get(&profile.id) {
                if entry.cache_fingerprint == fp && entry.fetched_at.elapsed() < MODELS_CACHE_TTL {
                    return Ok((entry.ids.clone(), entry.raw_items.clone()));
                }
            }
        }

        let client = crate::http_client::proxied_client_for_url_with_timeout(
            profile.effective_base_url(),
            &profile.user_agent,
            MODELS_FETCH_TIMEOUT,
        )?;
        let (ids, raw_items) = fetch_upstream_model_ids(&client, profile).await?;
        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                profile.id.clone(),
                CachedModels {
                    cache_fingerprint: fp,
                    ids: ids.clone(),
                    raw_items: raw_items.clone(),
                    fetched_at: Instant::now(),
                },
            );
        }
        Ok((ids, raw_items))
    }

    pub fn clear(&self) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

fn profile_fingerprint(profile: &RelayProfile) -> String {
    let mut hasher = Sha256::new();
    hasher.update(profile.effective_base_url().as_bytes());
    hasher.update(b"|");
    hasher.update(profile.api_key.trim().as_bytes());
    hasher.update(b"|");
    for d in &profile.detected_protocols {
        hasher.update(d.protocol.as_str().as_bytes());
        hasher.update(if d.supported { b":1:" } else { b":0:" });
        hasher.update(d.base_url.trim().as_bytes());
        hasher.update(b";");
    }
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

pub async fn fetch_upstream_model_ids(
    client: &reqwest::Client,
    profile: &RelayProfile,
) -> anyhow::Result<(Vec<String>, Vec<Value>)> {
    let supported = profile.detected_supported_protocols();
    let only_gemini = supported
        .as_ref()
        .is_some_and(|s| s.len() == 1 && s[0] == RelayProtocol::Gemini)
        || is_official_gemini_host(profile.effective_base_url());
    let only_anthropic = supported
        .as_ref()
        .is_some_and(|s| s.len() == 1 && s[0] == RelayProtocol::Anthropic)
        || anthropic_prefers_api_key_only(profile.effective_base_url());

    if only_gemini {
        return fetch_models_from_endpoint(
            client,
            &format!(
                "{}/models",
                effective_protocol_base(profile, RelayProtocol::Gemini)
            ),
            profile.api_key.trim(),
            RelayProtocol::Gemini,
        )
        .await;
    }

    if only_anthropic {
        return fetch_models_from_endpoint(
            client,
            &format!(
                "{}/v1/models",
                effective_protocol_base(profile, RelayProtocol::Anthropic)
            ),
            profile.api_key.trim(),
            RelayProtocol::Anthropic,
        )
        .await;
    }

    let url = models_endpoint_url(profile);
    match fetch_models_from_endpoint(
        client,
        &url,
        profile.api_key.trim(),
        RelayProtocol::ChatCompletions,
    )
    .await
    {
        Ok(res) => Ok(res),
        Err(first_err) => {
            // 若 OpenAI 路径失败，且渠道探测支持 Gemini，再试一次 Gemini `/v1beta/models`。
            if supported
                .as_ref()
                .is_some_and(|s| s.contains(&RelayProtocol::Gemini))
            {
                let gemini_url = format!(
                    "{}/models",
                    effective_protocol_base(profile, RelayProtocol::Gemini)
                );
                if let Ok(res) = fetch_models_from_endpoint(
                    client,
                    &gemini_url,
                    profile.api_key.trim(),
                    RelayProtocol::Gemini,
                )
                .await
                {
                    return Ok(res);
                }
            }
            Err(first_err)
        }
    }
}

async fn fetch_models_from_endpoint(
    client: &reqwest::Client,
    url: &str,
    key: &str,
    protocol: RelayProtocol,
) -> anyhow::Result<(Vec<String>, Vec<Value>)> {
    let mut req = client.get(url).header("accept", "application/json");
    match protocol {
        RelayProtocol::Gemini => {
            if !key.is_empty() {
                req = req.header("x-goog-api-key", key);
            }
        }
        RelayProtocol::Anthropic => {
            req = req.header("anthropic-version", ANTHROPIC_VERSION);
            if !key.is_empty() {
                if anthropic_prefers_api_key_only(url) {
                    req = req.header("x-api-key", key);
                } else {
                    req = req
                        .header("x-api-key", key)
                        .header("authorization", format!("Bearer {key}"));
                }
            }
        }
        RelayProtocol::Responses | RelayProtocol::ChatCompletions => {
            if !key.is_empty() {
                req = req.header("authorization", format!("Bearer {key}"));
            }
        }
    }

    let resp = req.send().await?;
    anyhow::ensure!(
        resp.status().is_success(),
        "上游模型列表返回 HTTP {}",
        resp.status().as_u16()
    );
    let value: Value = resp.json().await?;
    Ok(parse_models_response_items(&value).unwrap_or_default())
}

const MAX_API_MODEL_CONTEXT_WINDOW: u64 = 10_000_000;
const MAX_ANTHROPIC_MODELS_PAGES: usize = 5;

/// 从上游 API 地址拉取到的单条模型候选项（含按上游声明或已知模型表推导的上下文窗口）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedApiModel {
    pub model: String,
    pub context_window: Option<u64>,
}

/// 从上游 API 地址拉取模型列表的成功结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiModelsFetchOutcome {
    pub endpoint: String,
    pub models: Vec<FetchedApiModel>,
}

/// 从上游 API 地址拉取模型列表的失败原因（绝不包含 API Key 明文）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiModelsFetchError {
    pub message: String,
    pub is_timeout: bool,
}

impl std::fmt::Display for ApiModelsFetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ApiModelsFetchError {}

/// 解析 OpenAI / Anthropic / Gemini / 数组结构的模型列表 JSON；非模型列表结构返回 `None`。
fn parse_models_response_items(value: &Value) -> Option<(Vec<String>, Vec<Value>)> {
    let items = value
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| value.get("models").and_then(Value::as_array))
        .or_else(|| value.as_array())?;

    let mut ids = Vec::new();
    let mut normalized_items = Vec::new();
    for item in items {
        let id = item
            .as_str()
            .or_else(|| {
                item.get("id")
                    .or_else(|| item.get("model"))
                    .or_else(|| item.get("name"))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.strip_prefix("models/").unwrap_or(s).to_string());
        if let Some(id) = id {
            if !ids.contains(&id) {
                ids.push(id.clone());
                let mut obj = if item.is_object() {
                    item.clone()
                } else {
                    json!({ "id": id, "object": "model" })
                };
                if let Some(map) = obj.as_object_mut() {
                    map.insert("id".to_string(), Value::String(id));
                    map.entry("object".to_string())
                        .or_insert_with(|| Value::String("model".to_string()));
                }
                normalized_items.push(obj);
            }
        }
    }
    Some((ids, normalized_items))
}

fn extract_fetched_model_context_window(id: &str, item: &Value) -> Option<u64> {
    for key in [
        "context_window",
        "context_length",
        "max_context_length",
        "input_token_limit",
        "max_input_tokens",
    ] {
        if let Some(val) = item.get(key).and_then(Value::as_u64) {
            if (1..=MAX_API_MODEL_CONTEXT_WINDOW).contains(&val) {
                return Some(val);
            }
        }
    }
    crate::model_capabilities::known_model_context_window(id)
}

fn strip_anthropic_compat_tail(base: &str) -> Option<String> {
    let mut parsed = reqwest::Url::parse(base).ok()?;
    let segments: Vec<String> = parsed
        .path_segments()
        .map(|s| {
            s.filter(|seg| !seg.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let last = segments.last()?;
    if !last.eq_ignore_ascii_case("anthropic") && !last.eq_ignore_ascii_case("claude") {
        return None;
    }
    let parent_path = if segments.len() <= 1 {
        String::new()
    } else {
        format!("/{}", segments[..segments.len() - 1].join("/"))
    };
    parsed.set_path(&parent_path);
    parsed.set_query(None);
    parsed.set_fragment(None);
    Some(parsed.as_str().trim_end_matches('/').to_string())
}

fn push_unique_candidate(out: &mut Vec<String>, candidate: String) {
    if !candidate.is_empty() && !out.iter().any(|existing| existing == &candidate) {
        out.push(candidate);
    }
}

/// 按实例后端与用户填写的 API 请求地址生成有序的模型列表探测端点（同域安全回退）。
/// 用户要求（2026-12-30）：本机实例 API 设置的模型下拉必须从用户填写的 API 请求地址拉取，不使用内置静态候选。
pub fn api_models_candidate_urls(backend: &str, raw_base_url: &str) -> Vec<String> {
    let mut out = Vec::new();
    if backend == "claude" {
        let base = detect_base(raw_base_url, RelayProtocol::Anthropic);
        if base.is_empty() {
            return out;
        }
        push_unique_candidate(&mut out, format!("{base}/v1/models"));
        push_unique_candidate(&mut out, format!("{base}/models"));
        if let Some(parent) = strip_anthropic_compat_tail(&base) {
            if !is_versioned_path(&parent) {
                push_unique_candidate(&mut out, format!("{parent}/v1/models"));
            }
            push_unique_candidate(&mut out, format!("{parent}/models"));
        }
    } else {
        let base = detect_base(raw_base_url, RelayProtocol::Responses);
        if base.is_empty() {
            return out;
        }
        push_unique_candidate(&mut out, format!("{base}/models"));
        if base.to_ascii_lowercase().ends_with("/v1") {
            let parent = base[..base.len() - 3].trim_end_matches('/');
            if reqwest::Url::parse(parent)
                .ok()
                .and_then(|u| u.host_str().map(|_| ()))
                .is_some()
            {
                push_unique_candidate(&mut out, format!("{parent}/models"));
            }
        }
        if !is_versioned_path(&base) {
            push_unique_candidate(&mut out, format!("{base}/v1/models"));
        }
    }
    out
}

enum SingleEndpointFetch {
    Ok {
        models: Vec<FetchedApiModel>,
        next_after_id: Option<String>,
    },
    AuthFailed(u16),
    Fallback(String),
    Fatal(ApiModelsFetchError),
}

fn build_api_models_request(
    client: &reqwest::Client,
    url: &str,
    backend: &str,
    key: &str,
    claude_style: AnthropicAuthStyle,
) -> reqwest::RequestBuilder {
    let req = client.get(url).header("accept", "application/json");
    if backend == "claude" {
        let req = req.header("anthropic-version", ANTHROPIC_VERSION);
        super::apply_anthropic_auth_headers(req, key, claude_style)
    } else if !key.is_empty() {
        req.header("authorization", format!("Bearer {key}"))
    } else {
        req
    }
}

async fn request_single_models_page(
    client: &reqwest::Client,
    url: &str,
    backend: &str,
    key: &str,
    claude_style: AnthropicAuthStyle,
) -> SingleEndpointFetch {
    let resp = match build_api_models_request(client, url, backend, key, claude_style)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            let is_timeout = err.is_timeout();
            let message = if is_timeout {
                "请求 API 模型列表超时，请检查网络或 API 地址".to_string()
            } else if err.is_connect() {
                "无法连接到该 API 请求地址，请检查地址与网络设置".to_string()
            } else {
                "请求 API 模型列表失败，请检查地址与网络设置".to_string()
            };
            return SingleEndpointFetch::Fatal(ApiModelsFetchError {
                message,
                is_timeout,
            });
        }
    };

    let status = resp.status().as_u16();
    if matches!(status, 401 | 403) {
        return SingleEndpointFetch::AuthFailed(status);
    }
    if matches!(status, 404 | 405 | 501) {
        return SingleEndpointFetch::Fallback(format!("上游接口返回 HTTP {status}"));
    }
    if !resp.status().is_success() {
        return SingleEndpointFetch::Fatal(ApiModelsFetchError {
            message: format!("上游接口返回 HTTP {status}"),
            is_timeout: false,
        });
    }

    let Ok(value) = resp.json::<Value>().await else {
        return SingleEndpointFetch::Fallback("上游返回非 JSON 模型列表响应".to_string());
    };
    let Some((ids, items)) = parse_models_response_items(&value) else {
        return SingleEndpointFetch::Fallback("上游响应未包含标准模型列表字段".to_string());
    };

    let models = ids
        .into_iter()
        .zip(items)
        .map(|(model, item)| {
            let context_window = extract_fetched_model_context_window(&model, &item);
            FetchedApiModel {
                model,
                context_window,
            }
        })
        .collect();
    let has_more = value
        .get("has_more")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let next_after_id = if backend == "claude" && has_more {
        value
            .get("last_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        None
    };

    SingleEndpointFetch::Ok {
        models,
        next_after_id,
    }
}

/// 从用户填写的 API 请求地址实时拉取上游模型列表（供本机实例 API 设置页使用）。
pub async fn fetch_api_models_for_endpoint(
    backend: &str,
    raw_base_url: &str,
    api_key: &str,
    claude_auth_mode: Option<&str>,
) -> Result<ApiModelsFetchOutcome, ApiModelsFetchError> {
    let client = crate::http_client::proxied_client_for_url_with_timeout(
        raw_base_url,
        "",
        MODELS_FETCH_TIMEOUT,
    )
    .map_err(|_| ApiModelsFetchError {
        message: "初始化 HTTP 客户端失败".to_string(),
        is_timeout: false,
    })?;
    fetch_api_models_for_endpoint_with_client(
        &client,
        backend,
        raw_base_url,
        api_key,
        claude_auth_mode,
    )
    .await
}

/// 使用调用方提供的 `reqwest::Client` 拉取上游模型列表（便于隔离单测复用）。
pub async fn fetch_api_models_for_endpoint_with_client(
    client: &reqwest::Client,
    backend: &str,
    raw_base_url: &str,
    api_key: &str,
    claude_auth_mode: Option<&str>,
) -> Result<ApiModelsFetchOutcome, ApiModelsFetchError> {
    let candidates = api_models_candidate_urls(backend, raw_base_url);
    if candidates.is_empty() {
        return Err(ApiModelsFetchError {
            message: "请输入有效的 API 请求地址".to_string(),
            is_timeout: false,
        });
    }

    let key = api_key.trim();
    let preferred_claude_style = match claude_auth_mode {
        Some("api_key") => AnthropicAuthStyle::ApiKeyOnly,
        _ => AnthropicAuthStyle::BearerOnly,
    };
    let mut last_fallback: Option<String> = None;

    for endpoint in candidates {
        let mut active_style = if backend == "claude" && anthropic_prefers_api_key_only(&endpoint) {
            AnthropicAuthStyle::ApiKeyOnly
        } else {
            preferred_claude_style
        };
        let mut first =
            request_single_models_page(client, &endpoint, backend, key, active_style).await;

        // Claude 兼容网关（如 DeepSeek/中转站）常见消息接口用 x-api-key 而 /models 仅认 Bearer（或反之）；
        // 仅在非官方 Anthropic 宿主且首次 401/403 时切换另一种单头重试一次，避免触发双头拒绝。
        if matches!(first, SingleEndpointFetch::AuthFailed(_))
            && backend == "claude"
            && !key.is_empty()
            && !anthropic_prefers_api_key_only(&endpoint)
        {
            let alt_style = match active_style {
                AnthropicAuthStyle::ApiKeyOnly => AnthropicAuthStyle::BearerOnly,
                AnthropicAuthStyle::BearerOnly | AnthropicAuthStyle::Dual => {
                    AnthropicAuthStyle::ApiKeyOnly
                }
            };
            active_style = alt_style;
            first = request_single_models_page(client, &endpoint, backend, key, active_style).await;
        }

        match first {
            SingleEndpointFetch::Ok {
                mut models,
                mut next_after_id,
            } => {
                let mut seen: HashSet<String> = models
                    .iter()
                    .map(|item| item.model.to_ascii_lowercase())
                    .collect();
                let mut pages = 1usize;
                while let Some(after_id) = next_after_id.take() {
                    if pages >= MAX_ANTHROPIC_MODELS_PAGES {
                        break;
                    }
                    pages += 1;
                    let Ok(mut page_url) = reqwest::Url::parse(&endpoint) else {
                        break;
                    };
                    page_url
                        .query_pairs_mut()
                        .append_pair("after_id", &after_id);
                    match request_single_models_page(
                        client,
                        page_url.as_str(),
                        backend,
                        key,
                        active_style,
                    )
                    .await
                    {
                        SingleEndpointFetch::Ok {
                            models: page_models,
                            next_after_id: next_cursor,
                        } => {
                            let mut added = 0usize;
                            for entry in page_models {
                                if seen.insert(entry.model.to_ascii_lowercase()) {
                                    models.push(entry);
                                    added += 1;
                                }
                            }
                            if added == 0 {
                                break;
                            }
                            next_after_id = next_cursor;
                        }
                        _ => break,
                    }
                }
                return Ok(ApiModelsFetchOutcome { endpoint, models });
            }
            SingleEndpointFetch::AuthFailed(status) => {
                return Err(ApiModelsFetchError {
                    message: format!(
                        "上游接口鉴权失败（HTTP {status}），请检查 API Key 或鉴权方式"
                    ),
                    is_timeout: false,
                });
            }
            SingleEndpointFetch::Fallback(reason) => {
                last_fallback = Some(reason);
            }
            SingleEndpointFetch::Fatal(err) => {
                return Err(err);
            }
        }
    }

    Err(ApiModelsFetchError {
        message: last_fallback
            .map(|reason| format!("{reason}（未找到可用的模型列表接口）"))
            .unwrap_or_else(|| "未能从该 API 地址获取模型列表".to_string()),
        is_timeout: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_base_normalizes_all_four_protocols_and_strips_query() {
        assert_eq!(
            detect_base("https://relay.example.com", RelayProtocol::Responses),
            "https://relay.example.com/v1"
        );
        assert_eq!(
            detect_base(
                "https://relay.example.com/v1/chat/completions",
                RelayProtocol::Responses
            ),
            "https://relay.example.com/v1"
        );
        assert_eq!(
            detect_base("https://relay.example.com/v1", RelayProtocol::Anthropic),
            "https://relay.example.com"
        );
        assert_eq!(
            detect_base(
                "https://relay.example.com/v1/messages?beta=true",
                RelayProtocol::Anthropic
            ),
            "https://relay.example.com"
        );
        assert_eq!(
            detect_base("https://relay.example.com/v1", RelayProtocol::Gemini),
            "https://relay.example.com/v1beta"
        );
        assert_eq!(
            detect_base(
                "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
                RelayProtocol::Gemini
            ),
            "https://generativelanguage.googleapis.com/v1beta"
        );
        assert!(is_versioned_path("https://open.bigmodel.cn/api/paas/v4"));
        assert!(is_versioned_path(
            "https://generativelanguage.googleapis.com/v1beta/openai"
        ));
        assert!(!is_versioned_path(
            "https://relay.example.com/custom-prefix"
        ));
    }

    #[test]
    fn classifies_unicode_escaped_wrong_endpoint_and_no_channel_and_rate_limit() {
        let unicode_body =
            br#"{"error":{"message":"\u65e0\u53ef\u7528\u6e20\u9053","code":"503"}}"#;
        assert_eq!(
            classify_upstream_error(503, unicode_body),
            UpstreamErrorClass::NoChannel
        );

        // 数字 error.code 不得遮蔽字符串 error.type。
        let numeric_code_body =
            br#"{"error":{"code":404,"type":"model_not_found","message":"missing"}}"#;
        assert_eq!(
            classify_upstream_error(404, numeric_code_body),
            UpstreamErrorClass::ModelNotFound
        );

        let wrong_ep =
            br#"{"error":{"message":"This model is not supported in the v1/responses endpoint"}}"#;
        assert_eq!(
            classify_upstream_error(400, wrong_ep),
            UpstreamErrorClass::WrongEndpoint
        );

        // 普通路由 404 / 405 识别为端点不支持以触发切协议重试。
        assert_eq!(
            classify_upstream_error(404, b"404 page not found"),
            UpstreamErrorClass::WrongEndpoint
        );
        assert_eq!(
            classify_upstream_error(405, b"Method Not Allowed"),
            UpstreamErrorClass::ApiRefused
        );

        assert_eq!(
            classify_upstream_error(429, br#"{"error":{"message":"rate limit"}}"#),
            UpstreamErrorClass::RateLimited
        );

        assert!(is_non_chat_model("gpt-image-1-mini"));
        assert!(is_non_chat_model("gpt-4o-mini-tts"));
        assert!(!is_non_chat_model("gpt-5.4-mini"));
    }

    #[test]
    fn steps_down_and_clamps_anthropic_body_effort_json_node() {
        let mut body = json!({ "output_config": { "effort": "max" } });
        let stepped = step_down_anthropic_body_effort(
            &mut body,
            br#"{"error":{"message":"effort invalid; valid values: low, medium, xhigh"}}"#,
        );
        assert_eq!(stepped.as_deref(), Some("xhigh"));
        assert_eq!(body["output_config"]["effort"], "xhigh");

        let mut body_missing = json!({ "model": "claude-opus-4-6" });
        assert_eq!(
            step_down_anthropic_body_effort(&mut body_missing, b""),
            None
        );

        let mut body_clamp = json!({ "output_config": { "effort": "max" } });
        clamp_anthropic_body_effort(&mut body_clamp, "high");
        assert_eq!(body_clamp["output_config"]["effort"], "high");
        clamp_anthropic_body_effort(&mut body_clamp, "xhigh");
        assert_eq!(body_clamp["output_config"]["effort"], "high");
    }

    #[test]
    fn classifies_deepseek_thinking_tool_history_rejection() {
        let valid_req = json!({
            "model": "deepseek-reasoner",
            "thinking": { "type": "enabled", "budget_tokens": 4096 },
            "tools": [{ "name": "read_file", "input_schema": { "type": "object" } }],
            "messages": [
                { "role": "user", "content": "hi" },
                { "role": "assistant", "content": [{ "type": "tool_use", "id": "t1", "name": "read_file", "input": {} }] }
            ]
        });
        let err_body = br#"{"error":{"message":"Missing `reasoning_content` field in the assistant message while thinking mode is enabled; reasoning_content must be passed back."}}"#;
        assert!(is_deepseek_thinking_tool_history_rejection(
            400, &valid_req, err_body
        ));

        // adaptive thinking 同样命中
        let mut adaptive_req = valid_req.clone();
        adaptive_req["thinking"] = json!({ "type": "adaptive" });
        assert!(is_deepseek_thinking_tool_history_rejection(
            400,
            &adaptive_req,
            err_body
        ));

        // 反例：非 400
        assert!(!is_deepseek_thinking_tool_history_rejection(
            500, &valid_req, err_body
        ));
        // 反例：非 DeepSeek 模型
        let mut claude_req = valid_req.clone();
        claude_req["model"] = json!("claude-sonnet-4-6");
        assert!(!is_deepseek_thinking_tool_history_rejection(
            400,
            &claude_req,
            err_body
        ));
        // 反例：thinking 关闭
        let mut no_thinking = valid_req.clone();
        no_thinking["thinking"] = json!({ "type": "disabled" });
        assert!(!is_deepseek_thinking_tool_history_rejection(
            400,
            &no_thinking,
            err_body
        ));
        // 反例：无 tools
        let mut no_tools = valid_req.clone();
        no_tools["tools"] = json!([]);
        assert!(!is_deepseek_thinking_tool_history_rejection(
            400, &no_tools, err_body
        ));
        // 反例：无 assistant 历史消息
        let mut no_assistant = valid_req.clone();
        no_assistant["messages"] = json!([{ "role": "user", "content": "hi" }]);
        assert!(!is_deepseek_thinking_tool_history_rejection(
            400,
            &no_assistant,
            err_body
        ));
        // 反例：错误信息不匹配
        assert!(!is_deepseek_thinking_tool_history_rejection(
            400,
            &valid_req,
            br#"{"error":{"message":"invalid tool schema"}}"#
        ));
    }

    #[test]
    fn apply_anthropic_auth_headers_sets_expected_headers_by_style() {
        let client = reqwest::Client::new();
        let cases = [
            ("", AnthropicAuthStyle::Dual, None, None),
            (
                "sk-ant-test",
                AnthropicAuthStyle::Dual,
                Some("sk-ant-test"),
                Some("Bearer sk-ant-test"),
            ),
            (
                "sk-ant-test",
                AnthropicAuthStyle::ApiKeyOnly,
                Some("sk-ant-test"),
                None,
            ),
            (
                "sk-ant-test",
                AnthropicAuthStyle::BearerOnly,
                None,
                Some("Bearer sk-ant-test"),
            ),
        ];

        for (key, style, expected_api_key, expected_auth) in cases {
            let req = super::super::apply_anthropic_auth_headers(
                client.post("http://127.0.0.1/v1/messages"),
                key,
                style,
            )
            .build()
            .expect("request builds");
            let actual_api_key = req.headers().get("x-api-key").and_then(|v| v.to_str().ok());
            let actual_auth = req
                .headers()
                .get("authorization")
                .and_then(|v| v.to_str().ok());
            assert_eq!(
                actual_api_key, expected_api_key,
                "style={style:?} key={key}"
            );
            assert_eq!(actual_auth, expected_auth, "style={style:?} key={key}");
        }
    }

    #[test]
    fn api_models_candidate_urls_cover_codex_and_claude_compat_paths() {
        assert_eq!(
            api_models_candidate_urls("codex", "https://api.openai.com/v1"),
            vec![
                "https://api.openai.com/v1/models",
                "https://api.openai.com/models",
            ]
        );
        assert_eq!(
            api_models_candidate_urls("codex", "https://open.bigmodel.cn/api/paas/v4"),
            vec!["https://open.bigmodel.cn/api/paas/v4/models"]
        );
        assert_eq!(
            api_models_candidate_urls("codex", "https://gateway.example.com/openai"),
            vec![
                "https://gateway.example.com/openai/models",
                "https://gateway.example.com/openai/v1/models",
            ]
        );
        assert_eq!(
            api_models_candidate_urls("claude", "https://api.deepseek.com/anthropic"),
            vec![
                "https://api.deepseek.com/anthropic/v1/models",
                "https://api.deepseek.com/anthropic/models",
                "https://api.deepseek.com/v1/models",
                "https://api.deepseek.com/models",
            ]
        );
        assert_eq!(
            api_models_candidate_urls("claude", "https://api.anthropic.com/v1/messages"),
            vec![
                "https://api.anthropic.com/v1/models",
                "https://api.anthropic.com/models",
            ]
        );
    }

    #[tokio::test]
    async fn fetch_api_models_supports_deepseek_anthropic_fallback_auth_switch_and_context() {
        use axum::Router;
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::get;

        let app = Router::new()
            .route(
                "/models",
                get(|headers: HeaderMap| async move {
                    // 仅接受 Bearer，模拟 DeepSeek /models 端点对 x-api-key 返回 401
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default();
                    if auth != "Bearer sk-deepseek-secret" {
                        return (
                            StatusCode::UNAUTHORIZED,
                            axum::Json(json!({"error": "bad key"})),
                        );
                    }
                    (
                        StatusCode::OK,
                        axum::Json(json!({
                            "data": [
                                { "id": "deepseek-v4-pro" },
                                { "id": "custom-upstream-model", "context_length": 65536 }
                            ]
                        })),
                    )
                }),
            )
            .route(
                "/anthropic/v1/models",
                get(|| async { StatusCode::NOT_FOUND }),
            )
            .route("/anthropic/models", get(|| async { StatusCode::NOT_FOUND }))
            .route("/v1/models", get(|| async { StatusCode::NOT_FOUND }));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let outcome = fetch_api_models_for_endpoint_with_client(
            &client,
            "claude",
            &format!("http://{addr}/anthropic"),
            "sk-deepseek-secret",
            Some("api_key"),
        )
        .await
        .expect("应自动从 /anthropic 回退到 /models 并切换 Bearer 鉴权");

        assert_eq!(outcome.endpoint, format!("http://{addr}/models"));
        assert_eq!(
            outcome.models,
            vec![
                FetchedApiModel {
                    model: "deepseek-v4-pro".to_string(),
                    context_window: Some(1_000_000),
                },
                FetchedApiModel {
                    model: "custom-upstream-model".to_string(),
                    context_window: Some(65_536),
                },
            ]
        );
        server.abort();
    }

    #[tokio::test]
    async fn fetch_api_models_supports_anthropic_cursor_pagination_and_never_leaks_key() {
        use axum::Router;
        use axum::http::{HeaderMap, StatusCode, Uri};
        use axum::routing::get;

        let app = Router::new().route(
            "/v1/models",
            get(|headers: HeaderMap, uri: Uri| async move {
                let key = headers
                    .get("x-api-key")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default();
                if key != "sk-secret-value-never-leak" {
                    return (
                        StatusCode::UNAUTHORIZED,
                        axum::Json(json!({"error": "invalid"})),
                    );
                }
                if uri.query().unwrap_or_default().contains("after_id=model-a") {
                    return (
                        StatusCode::OK,
                        axum::Json(json!({
                            "data": [
                                { "id": "model-b", "context_window": 200000 }
                            ],
                            "has_more": false,
                            "last_id": "model-b"
                        })),
                    );
                }
                (
                    StatusCode::OK,
                    axum::Json(json!({
                        "data": [{ "id": "model-a" }],
                        "has_more": true,
                        "last_id": "model-a"
                    })),
                )
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let ok_res = fetch_api_models_for_endpoint_with_client(
            &client,
            "claude",
            &format!("http://{addr}"),
            "sk-secret-value-never-leak",
            Some("api_key"),
        )
        .await
        .expect("分页拉取应成功");
        assert_eq!(
            ok_res.models,
            vec![
                FetchedApiModel {
                    model: "model-a".to_string(),
                    context_window: None,
                },
                FetchedApiModel {
                    model: "model-b".to_string(),
                    context_window: Some(200_000),
                },
            ]
        );

        let bad_key = "sk-wrong-secret-token-xyz";
        let err = fetch_api_models_for_endpoint_with_client(
            &client,
            "codex",
            &format!("http://{addr}/v1"),
            bad_key,
            None,
        )
        .await
        .expect_err("错误密钥应返回鉴权失败");
        assert!(err.message.contains("401"), "err={}", err.message);
        assert!(!err.message.contains(bad_key), "错误消息绝不能包含 API Key");

        server.abort();
    }
}
