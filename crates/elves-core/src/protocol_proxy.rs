//! 本地协议代理的共享常量、路由匹配、模型思考深度能力表与限流正文辅助函数。
//!
//! 实际的多协议路由、翻译与双向 WebSocket 实现已收敛到 `crate::gateway`。

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_PROTOCOL_PROXY_PORT: u16 = 45221;
pub const CONVERSATION_NAMING_CLIENT: &str = "elves-naming";
pub const CONVERSATION_NAMING_INSTRUCTIONS_PREFIX: &str =
    "Conversation naming instructions (metadata only):\n";
pub const CONVERSATION_NAMING_INPUT_PREFIX: &str = "Conversation naming input (JSON):\n";

pub const PROMPT_OPTIMIZE_CLIENT: &str = "elves-prompt-optimize";
pub const PROMPT_OPTIMIZE_THREAD_SOURCE: &str = "prompt_optimize";
pub const PROMPT_OPTIMIZE_INSTRUCTIONS_PREFIX: &str =
    "Prompt optimization instructions (rewrite only):\n";
pub const PROMPT_OPTIMIZE_INPUT_PREFIX: &str = "Prompt optimization input:\n";

const STREAM_IDLE_TIMEOUT_HIGH_OR_LOWER: Duration = Duration::from_secs(900);
const STREAM_IDLE_TIMEOUT_XHIGH: Duration = Duration::from_secs(1500);
const STREAM_IDLE_TIMEOUT_MAX: Duration = Duration::from_secs(1800);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpstreamResponseProtocol {
    Responses,
    ChatCompletions,
    Anthropic,
    Gemini,
}

impl UpstreamResponseProtocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::ChatCompletions => "chatCompletions",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
        }
    }
}

/// 供 `elves-harness` 查询当前会话缓存租约倒计时；优先读取进程内记录，
/// 独立 `--proxy-service` 跨进程场景自动从状态目录原子快照文件兜底读取。
pub fn session_cache_expiry(
    session_identity: &str,
) -> Option<crate::cache_expiry::SessionCacheExpiry> {
    crate::compaction_cache::session_expiry(session_identity)
}

pub(crate) fn response_message_item_id(response_id: &str) -> String {
    let source_id = response_id.strip_prefix("resp_").unwrap_or(response_id);
    if source_id.starts_with("msg") {
        source_id.to_string()
    } else {
        format!("msg_{source_id}")
    }
}

/// 兼容旧版本生成的 `{response_id}_msg`，例如
/// `resp_msg_xxx_msg -> msg_xxx`。未知格式返回 None，由调用方移除非法 ID。
pub(crate) fn normalize_responses_message_item_id(id: &str) -> Option<String> {
    if id.starts_with("msg") {
        return Some(id.to_string());
    }
    id.strip_suffix("_msg")
        .filter(|response_id| response_id.starts_with("resp_"))
        .map(response_message_item_id)
}

/// 从 Responses SSE 文本中提取最后一个终态事件（`completed` / `incomplete` / `failed`）的 `response` 对象。
pub fn extract_terminal_response_object(sse_text: &str) -> Option<Value> {
    let mut result = None;
    for block in sse_text.split("\n\n") {
        for line in block.lines() {
            let line = line.trim();
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(
                event_type,
                "response.completed" | "response.incomplete" | "response.failed"
            ) {
                if let Some(response) = event.get("response") {
                    result = Some(response.clone());
                }
            }
        }
    }
    result
}

pub fn stream_idle_timeout_for_reasoning_effort(reasoning_effort: Option<&str>) -> Duration {
    match reasoning_effort
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("xhigh") => STREAM_IDLE_TIMEOUT_XHIGH,
        Some("max" | "ultra") => STREAM_IDLE_TIMEOUT_MAX,
        _ => STREAM_IDLE_TIMEOUT_HIGH_OR_LOWER,
    }
}

pub fn is_responses_proxy_path(path: &str) -> bool {
    let path = path.split_once('?').map_or(path, |(path, _)| path);
    matches!(
        path,
        "/responses"
            | "/v1/responses"
            | "/v1/v1/responses"
            | "/codex/v1/responses"
            | "/responses/compact"
            | "/v1/responses/compact"
            | "/v1/v1/responses/compact"
            | "/codex/v1/responses/compact"
    )
}

pub fn is_chat_completions_proxy_path(path: &str) -> bool {
    let path = path.split_once('?').map_or(path, |(path, _)| path);
    matches!(
        path,
        "/chat/completions"
            | "/v1/chat/completions"
            | "/v1/v1/chat/completions"
            | "/codex/v1/chat/completions"
    )
}

pub fn is_anthropic_messages_proxy_path(path: &str) -> bool {
    let path = path.split_once('?').map_or(path, |(path, _)| path);
    matches!(path, "/messages" | "/v1/messages" | "/v1/v1/messages")
}

pub fn is_anthropic_count_tokens_proxy_path(path: &str) -> bool {
    let path = path.split_once('?').map_or(path, |(path, _)| path);
    matches!(
        path,
        "/messages/count_tokens" | "/v1/messages/count_tokens" | "/v1/v1/messages/count_tokens"
    )
}

pub fn is_models_proxy_path(path: &str) -> bool {
    let path = path.split_once('?').map_or(path, |(path, _)| path);
    matches!(
        path,
        "/models" | "/v1/models" | "/v1/v1/models" | "/codex/v1/models"
    )
}

fn find_numeric_field(value: &Value, keys: &[&str]) -> Option<u64> {
    match value {
        Value::Object(object) => {
            for key in keys {
                if let Some(number) = object.get(*key).and_then(Value::as_u64) {
                    return Some(number);
                }
            }
            object.values().find_map(|value| find_numeric_field(value, keys))
        }
        Value::Array(values) => values.iter().find_map(|value| find_numeric_field(value, keys)),
        _ => None,
    }
}

/// 从 429 正文提取等待秒数（仅供错误说明参考；HTTP `Retry-After` 头严格透传上游原值）。
pub fn rate_limit_retry_after_seconds(body: &[u8]) -> Option<u64> {
    let now = crate::proxy_log::current_timestamp_ms();
    let value = serde_json::from_slice::<Value>(body).ok()?;
    if let Some(seconds) = find_numeric_field(&value, &["retry_after_seconds", "retryAfterSeconds"]) {
        return Some(seconds.max(1));
    }
    let raw = find_numeric_field(&value, &["resets_at", "resetsAt"])?;
    let reset_at = if raw < 100_000_000_000 {
        raw.saturating_mul(1000)
    } else {
        raw
    };
    (reset_at > now).then(|| (reset_at - now).div_ceil(1000).max(1))
}

/// 按模型家族与版本号推导支持的思考深度档位（供提示词优化、实例模型目录与协议转换共用）。
pub fn supported_reasoning_efforts_for_model(
    model: &str,
    protocol: UpstreamResponseProtocol,
) -> Vec<&'static str> {
    let model = model.trim().to_ascii_lowercase();
    if model.contains("claude") {
        return claude_reasoning_efforts(&model);
    }
    if let Some(efforts) = swe_reasoning_efforts(&model) {
        return efforts;
    }
    if model.contains("gpt-") {
        return gpt_reasoning_efforts(&model);
    }
    if is_openai_o_series(&model) {
        return levels(&["minimal", "low", "medium", "high", "xhigh"]);
    }
    if is_kimi_reasoning_model(&model) {
        return default_reasoning_efforts(protocol);
    }
    if model.contains("deepseek") {
        return levels(&["high", "max"]);
    }
    if model.contains("glm") || model.contains("zhipu") || model.contains("z.ai") {
        return levels(&["high", "max"]);
    }
    if model.contains("grok") || model.contains("xai") {
        return levels(&["low", "medium", "high"]);
    }
    if let Some(version) =
        model_family_version(&model, "gemini").filter(|version| *version >= (3, 0))
    {
        // 用户要求 Gemini 4 的 Neon/Hydrogen 开放 xhigh；Carbon/Argon 等不能跟随开放，且 4 代不再提供 minimal。
        if version >= (4, 0) {
            return if model.contains("neon") || model.contains("hydrogen") {
                levels(&["low", "medium", "high", "xhigh"])
            } else {
                levels(&["low", "medium", "high"])
            };
        }
        if model.contains("pro") {
            return if version >= (3, 1) {
                levels(&["low", "medium", "high"])
            } else {
                levels(&["low", "high"])
            };
        }
        return levels(&["minimal", "low", "medium", "high"]);
    }
    if is_stepfun_model(&model) {
        return levels(&["low", "high"]);
    }

    default_reasoning_efforts(protocol)
}

fn default_reasoning_efforts(protocol: UpstreamResponseProtocol) -> Vec<&'static str> {
    match protocol {
        UpstreamResponseProtocol::Anthropic => levels(&["low", "medium", "high", "xhigh", "max"]),
        UpstreamResponseProtocol::Gemini => levels(&["low", "medium", "high"]),
        _ => levels(&["minimal", "low", "medium", "high", "xhigh", "max"]),
    }
}

fn levels(values: &[&'static str]) -> Vec<&'static str> {
    values.to_vec()
}

fn swe_reasoning_efforts(model: &str) -> Option<Vec<&'static str>> {
    let normalized = model.trim().to_ascii_lowercase();
    let slug = normalized.rsplit('/').next().unwrap_or(&normalized);
    if slug == "swe" {
        return Some(levels(&["medium", "high", "max"]));
    }
    if !slug.starts_with("swe-") {
        return None;
    }
    match model_family_version(slug, "swe") {
        Some((major, _)) if major >= 2 => Some(levels(&["medium", "high", "max"])),
        Some((1, 7)) => Some(levels(&["medium", "max"])),
        _ => None,
    }
}

fn claude_reasoning_efforts(model: &str) -> Vec<&'static str> {
    let Some((family, version)) = claude_family_version(model) else {
        return levels(&["low", "medium", "high"]);
    };
    if version >= (5, 0) {
        return levels(&["low", "medium", "high", "xhigh", "max"]);
    }
    if family == "opus" {
        if version >= (4, 7) {
            return levels(&["low", "medium", "high", "xhigh", "max"]);
        }
        if version >= (4, 6) {
            return levels(&["low", "medium", "high", "max"]);
        }
    }
    if family == "sonnet" && version >= (4, 6) {
        return levels(&["low", "medium", "high", "max"]);
    }
    levels(&["low", "medium", "high"])
}

fn gpt_reasoning_efforts(model: &str) -> Vec<&'static str> {
    if is_gpt_sol_model(model) {
        return levels(&["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
    }
    if gpt_version_at_least(model, (5, 6)) {
        return levels(&["minimal", "low", "medium", "high", "xhigh", "max"]);
    }
    levels(&["minimal", "low", "medium", "high", "xhigh"])
}

fn claude_family_version(model: &str) -> Option<(&'static str, (u32, u32))> {
    for family in ["opus", "sonnet", "haiku", "fable"] {
        if let Some(version) = model_family_version(model, family) {
            return Some((family, version));
        }
    }
    let normalized = model.trim().to_ascii_lowercase();
    let slug = normalized
        .rsplit('/')
        .next()
        .filter(|value| !value.is_empty())
        .unwrap_or(normalized.as_str());
    let parts = slug
        .split(['-', '.', '_'])
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    let claude_index = parts.iter().position(|part| *part == "claude")?;
    let major = parts.get(claude_index + 1)?.parse::<u32>().ok()?;
    let mut cursor = claude_index + 2;
    let minor = parts
        .get(cursor)
        .filter(|part| part.len() <= 2)
        .and_then(|part| part.parse::<u32>().ok())
        .inspect(|_| cursor += 1)
        .unwrap_or(0);
    let family = parts.get(cursor).and_then(|candidate| {
        ["opus", "sonnet", "haiku", "fable"]
            .into_iter()
            .find(|family| candidate == family)
    })?;
    Some((family, (major, minor)))
}

fn model_family_version(model: &str, family: &str) -> Option<(u32, u32)> {
    let rest = model.split_once(family).map(|(_, rest)| rest)?;
    let rest = rest.trim_start_matches(['-', '.', '_']);
    let mut parts = rest.split(['-', '.', '_']).filter(|part| !part.is_empty());
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts
        .next()
        .filter(|part| part.len() <= 2)
        .and_then(|part| part.parse::<u32>().ok())
        .unwrap_or(0);
    Some((major, minor))
}

pub(crate) fn gpt_version_at_least(model: &str, baseline: (u32, u32)) -> bool {
    model_family_version(&model.trim().to_ascii_lowercase(), "gpt")
        .is_some_and(|version| version >= baseline)
}

fn is_gpt_sol_model(model: &str) -> bool {
    let normalized = model.trim().to_ascii_lowercase();
    let slug = normalized
        .rsplit('/')
        .next()
        .filter(|value| !value.is_empty())
        .unwrap_or(normalized.as_str());
    if !gpt_version_at_least(slug, (5, 6)) {
        return false;
    }
    slug.split(['-', '.', '_']).any(|part| part == "sol")
}

fn is_openai_o_series(model: &str) -> bool {
    let slug = model.rsplit('/').next().unwrap_or(model);
    slug.strip_prefix('o')
        .and_then(|rest| rest.chars().next())
        .is_some_and(|ch| ch.is_ascii_digit())
}

fn is_kimi_reasoning_model(model: &str) -> bool {
    model.contains("kimi") && (model.contains("k2") || model.contains("thinking"))
}

fn is_stepfun_model(model: &str) -> bool {
    let slug = model.rsplit('/').next().unwrap_or(model);
    slug.starts_with("step-") || model.contains("stepfun")
}
