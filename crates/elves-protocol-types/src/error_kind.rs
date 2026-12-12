//! 跨 crate 统一错误种类枚举与第三方协议/CLI 纯文本集中分类适配（ARCH-001 前段 / ARCH-R05）。
//!
//! 设计边界：
//! - 内部产生的错误优先在产生处由结构化信号（HTTP 状态码、JSON-RPC 错误码、WebSocket Close Code、本地超时）
//!   直接赋予 [`ElvesErrorKind`]，业务模块按枚举分支处理，不再散落手写 `.contains(...)`；
//! - 只有第三方上游 HTTP 网关与外部 CLI（Codex / Antigravity / Claude / zrok）的纯文本错误输出，
//!   才在本模块集中按表驱动规则归类为 [`ElvesErrorKind`]，禁止在各业务模块重复拼接子串判断；
//! - 本模块已显式登记至 `scripts/arch-ratchets.json` 的 `errorTextSubstringChecks.adapterAllowlist`，
//!   是全仓唯一允许承载第三方纯文本错误分类的适配边界。

use serde::{Deserialize, Serialize};

/// 跨 crate 统一错误种类枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ElvesErrorKind {
    /// 未归类或通用错误。
    #[default]
    Unknown,
    /// Elves 设备/访问密钥/本机授权失效（唯一合法 401 域）。
    DeviceAuthRequired,
    /// 下游模型 CLI 或上游账号未登录/凭据失效（424 域）。
    BackendAuthRequired,
    /// 上游触发瞬时限流（429 / 速率限制，不含余额/配额耗尽）。
    RateLimited,
    /// 上游余额或配额耗尽（即使返回 429 也不应按限流自动重试）。
    QuotaExhausted,
    /// 会话 / 轨迹 / 线程不存在（如 ACP `-32002`）。
    SessionNotFound,
    /// 引擎不支持该 JSON-RPC 方法（如 `-32601`）。
    MethodNotSupported,
    /// Codex 临时子智能体不支持 `includeTurns`。
    EphemeralIncludeTurnsUnsupported,
    /// Codex rollout 文件为空导致读取元数据失败（瞬时落盘窗口）。
    EmptyRolloutMetadata,
    /// 本机 RPC 调用等待超时（如 ACP 本地 504）。
    LocalRpcTimeout,
    /// 隧道控制面 TLS 握手超时（zrok）。
    TlsHandshakeTimeout,
    /// 请求体或 WebSocket 帧超出大小上限（HTTP 413 / WS 1009）。
    PayloadTooLarge,
    /// 上游拒绝无效或被篡改的 thinking signature / redacted_thinking。
    InvalidThinkingSignature,
    /// 上游不支持请求的 `output_config.effort` 档位。
    EffortUnsupported,
    /// 第三方 CLI 明确报告尚未配置任何条目（如 Claude MCP 空配置）。
    NotConfigured,
    /// Antigravity 后台 TUI `statusLine` 回调执行失败。
    CliStatuslineError,
}

#[inline]
fn contains_any_pattern(haystack: &str, patterns: &[&str]) -> bool {
    patterns.iter().any(|pattern| haystack.contains(pattern))
}

#[inline]
fn contains_all_patterns(haystack: &str, patterns: &[&str]) -> bool {
    patterns.iter().all(|pattern| haystack.contains(pattern))
}

/// 按 JSON-RPC 标准错误码优先归类。
pub const fn classify_jsonrpc_code(code: i64) -> ElvesErrorKind {
    match code {
        -32601 => ElvesErrorKind::MethodNotSupported,
        -32002 => ElvesErrorKind::SessionNotFound,
        _ => ElvesErrorKind::Unknown,
    }
}

/// 按 WebSocket Close Code 优先归类。
pub const fn classify_ws_close_code(code: u16) -> ElvesErrorKind {
    match code {
        1009 => ElvesErrorKind::PayloadTooLarge,
        _ => ElvesErrorKind::Unknown,
    }
}

/// 按标准 HTTP 状态码优先归类（不含第三方 400 细粒度语义）。
pub const fn classify_http_status(status: u16) -> ElvesErrorKind {
    match status {
        401 => ElvesErrorKind::DeviceAuthRequired,
        413 => ElvesErrorKind::PayloadTooLarge,
        424 => ElvesErrorKind::BackendAuthRequired,
        429 => ElvesErrorKind::RateLimited,
        504 => ElvesErrorKind::LocalRpcTimeout,
        _ => ElvesErrorKind::Unknown,
    }
}

const THINKING_SIGNATURE_CONJUNCTIONS: &[&[&str]] = &[
    &["signature", "thinking"],
    &["signature", "invalid"],
    &["thinking", "cannot be modified"],
    &["redacted_thinking", "invalid"],
];

const EFFORT_REJECTION_QUALIFIERS: &[&str] = &[
    "output_config",
    "invalid",
    "unsupported",
    "not supported",
    "must be",
    "expected",
];

const EFFORT_ALLOWED_LIST_MARKERS: &[&str] = &["valid level", "valid values", "must be one of"];

/// Anthropic `output_config.effort` 档位序（由低到高，用于降档）。
pub const ANTHROPIC_EFFORT_ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];

/// 分类 Anthropic 上游 400 错误体：识别思考签名无效或 `output_config.effort` 档位被拒。
pub fn classify_anthropic_http_error(status: u16, body: &[u8]) -> ElvesErrorKind {
    if status != 400 {
        return classify_http_status(status);
    }
    let lowered = String::from_utf8_lossy(body).to_ascii_lowercase();
    if THINKING_SIGNATURE_CONJUNCTIONS
        .iter()
        .any(|group| contains_all_patterns(&lowered, group))
    {
        return ElvesErrorKind::InvalidThinkingSignature;
    }
    if lowered.contains("effort") && contains_any_pattern(&lowered, EFFORT_REJECTION_QUALIFIERS) {
        return ElvesErrorKind::EffortUnsupported;
    }
    ElvesErrorKind::Unknown
}

/// 从 Anthropic 400 `effort` 拒绝文案中计算降档目标：若错误体列出有效档位则按完整词边界取最高有效档，否则逐档下调。
pub fn step_down_anthropic_effort_from_error(
    current_effort: &str,
    err_bytes: &[u8],
) -> Option<&'static str> {
    let normalized = current_effort.trim().to_ascii_lowercase();
    let cur_idx = ANTHROPIC_EFFORT_ORDER
        .iter()
        .position(|&level| level == normalized)?;
    if cur_idx == 0 {
        return None;
    }
    let lowered = String::from_utf8_lossy(err_bytes).to_ascii_lowercase();
    if contains_any_pattern(&lowered, EFFORT_ALLOWED_LIST_MARKERS) {
        let tokens: Vec<&str> = lowered
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|token| !token.is_empty())
            .collect();
        if let Some(matched) = ANTHROPIC_EFFORT_ORDER[..cur_idx]
            .iter()
            .rev()
            .copied()
            .find(|candidate| tokens.contains(candidate))
        {
            return Some(matched);
        }
    }
    Some(ANTHROPIC_EFFORT_ORDER[cur_idx - 1])
}

const WS_PAYLOAD_TOO_LARGE_PATTERNS: &[&str] = &["1009", "too big"];

/// 分类 WebSocket 传输/协议错误文本（当库错误未保留结构化 `CloseCode` 时兜底识别 1009 帧过大）。
pub fn classify_websocket_error_text(raw: &str) -> ElvesErrorKind {
    let lowered = raw.to_ascii_lowercase();
    if contains_any_pattern(&lowered, WS_PAYLOAD_TOO_LARGE_PATTERNS) {
        return ElvesErrorKind::PayloadTooLarge;
    }
    ElvesErrorKind::Unknown
}

const CODEX_METHOD_NOT_FOUND_PATTERNS: &[&str] = &["-32601", "method not found", "不支持此方法"];
const CODEX_EPHEMERAL_INCLUDE_TURNS_PATTERNS: &[&str] =
    &["ephemeral threads do not support includeturns"];
const CODEX_EMPTY_ROLLOUT_PATTERNS: &[&str] = &["failed to read session metadata", "rollout at "];

/// 分类 Codex `app-server` JSON-RPC 与包装错误（优先按结构化错误码，其次按集中适配器表归类纯文本）。
pub fn classify_codex_rpc_error(
    rpc_code: Option<i64>,
    http_status: Option<u16>,
    raw: &str,
) -> ElvesErrorKind {
    if let Some(code) = rpc_code {
        let by_code = classify_jsonrpc_code(code);
        if by_code != ElvesErrorKind::Unknown {
            return by_code;
        }
    }
    let lowered = raw.to_ascii_lowercase();
    if contains_any_pattern(&lowered, CODEX_METHOD_NOT_FOUND_PATTERNS) {
        return ElvesErrorKind::MethodNotSupported;
    }
    if http_status.is_none_or(|status| status == 409)
        && contains_any_pattern(&lowered, CODEX_EPHEMERAL_INCLUDE_TURNS_PATTERNS)
    {
        return ElvesErrorKind::EphemeralIncludeTurnsUnsupported;
    }
    if http_status.is_none_or(|status| status == 503)
        && contains_all_patterns(&lowered, CODEX_EMPTY_ROLLOUT_PATTERNS)
        && lowered.trim_end().ends_with(" is empty")
    {
        return ElvesErrorKind::EmptyRolloutMetadata;
    }
    ElvesErrorKind::Unknown
}

const AGY_SESSION_NOT_FOUND_PATTERNS: &[&str] = &["session not found", "trajectory not found"];

/// 精确匹配独立子句形式的 `conversation not found` / `conversation "<id>" not found` / `conversation '<id>' not found`：
/// 要求 `conversation` 位于行首或标点分隔符（`:` / `;` / `,` / `(` / `[` / `-`）之后，
/// 避免把 `model for conversation not found` 等普通资源 404 误判为会话不存在。
pub fn matches_conversation_not_found_phrase(lower: &str) -> bool {
    const NEEDLE: &str = "conversation ";
    let mut search_from = 0;
    while let Some(rel) = lower[search_from..].find(NEEDLE) {
        let pos = search_from + rel;
        let before = lower[..pos].trim_end();
        let at_clause_start = before.is_empty()
            || matches!(
                before.as_bytes().last(),
                Some(b':' | b';' | b',' | b'(' | b'[' | b'-' | b'\n')
            );
        let after = &lower[pos + NEEDLE.len()..];
        if at_clause_start {
            if after.starts_with("not found") {
                return true;
            }
            for quote in ['"', '\''] {
                if let Some(quoted) = after.strip_prefix(quote)
                    && let Some(end) = quoted.find(quote)
                {
                    let id = &quoted[..end];
                    if !id.is_empty()
                        && !id.chars().any(char::is_whitespace)
                        && quoted[end + 1..].starts_with(" not found")
                    {
                        return true;
                    }
                }
            }
        }
        search_from = pos + NEEDLE.len();
    }
    false
}

const AGY_LOCAL_RPC_TIMEOUT_PREFIX: &str = "Antigravity ACP 请求 ";
const AGY_LOCAL_RPC_TIMEOUT_PATTERNS: &[&str] = &[" 超时"];

/// 识别本机 ACP RPC 超时文案（仅作兼容兜底；新代码在产生处直接标注 `ElvesErrorKind::LocalRpcTimeout`）。
pub fn classify_antigravity_local_timeout(http_status: u16, raw: &str) -> ElvesErrorKind {
    if http_status == 504
        && raw.starts_with(AGY_LOCAL_RPC_TIMEOUT_PREFIX)
        && contains_any_pattern(raw, AGY_LOCAL_RPC_TIMEOUT_PATTERNS)
    {
        return ElvesErrorKind::LocalRpcTimeout;
    }
    ElvesErrorKind::Unknown
}

/// 分类官方 `agy acp` RPC 失败：优先使用 JSON-RPC `-32002`，旧版回退集中匹配会话/轨迹不存在文案。
/// 绝不将上游模型/资源 HTTP 404（如 `-32603` + 非会话缺失文案）或 401 误判为 `SessionNotFound`。
pub fn classify_antigravity_acp_error(
    http_status: u16,
    rpc_code: Option<i64>,
    raw: &str,
) -> ElvesErrorKind {
    if http_status != 404 {
        return classify_http_status(http_status);
    }
    if rpc_code == Some(-32002) {
        return ElvesErrorKind::SessionNotFound;
    }
    let lowered = raw.to_ascii_lowercase();
    if rpc_code.is_some() {
        // 带结构化 JSON-RPC 码（非 -32002）时仅兼容旧版 `trajectory not found`，绝不误伤普通资源 404。
        if lowered.contains("trajectory not found") {
            return ElvesErrorKind::SessionNotFound;
        }
        return ElvesErrorKind::Unknown;
    }
    if contains_any_pattern(&lowered, AGY_SESSION_NOT_FOUND_PATTERNS)
        || matches_conversation_not_found_phrase(&lowered)
    {
        return ElvesErrorKind::SessionNotFound;
    }
    ElvesErrorKind::Unknown
}

const AGY_STATUSLINE_ERROR_PATTERNS: &[&str] = &["Statusline Error", "Statusline error:"];

/// 分类 Antigravity 后台 TUI `statusLine` 输出异常。
pub fn classify_antigravity_tui_output(raw: &str) -> ElvesErrorKind {
    if contains_any_pattern(raw, AGY_STATUSLINE_ERROR_PATTERNS) {
        return ElvesErrorKind::CliStatuslineError;
    }
    ElvesErrorKind::Unknown
}

const CLAUDE_NO_MCP_PATTERNS: &[&str] = &["no mcp servers"];

/// 分类 Claude CLI `mcp list` 空配置纯文本响应。
pub fn classify_claude_mcp_list_output(raw: &str) -> ElvesErrorKind {
    let lowered = raw.to_ascii_lowercase();
    if contains_any_pattern(&lowered, CLAUDE_NO_MCP_PATTERNS) {
        return ElvesErrorKind::NotConfigured;
    }
    ElvesErrorKind::Unknown
}

const ZROK_TLS_TIMEOUT_PATTERNS: &[&str] = &["tls handshake timeout"];

/// 分类 zrok CLI 诊断输出。
pub fn classify_zrok_diagnostic_output(raw: &str) -> ElvesErrorKind {
    let lowered = raw.to_ascii_lowercase();
    if contains_any_pattern(&lowered, ZROK_TLS_TIMEOUT_PATTERNS) {
        return ElvesErrorKind::TlsHandshakeTimeout;
    }
    ElvesErrorKind::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structured_codes_classify_without_text_inspection() {
        assert_eq!(
            classify_jsonrpc_code(-32601),
            ElvesErrorKind::MethodNotSupported
        );
        assert_eq!(
            classify_jsonrpc_code(-32002),
            ElvesErrorKind::SessionNotFound
        );
        assert_eq!(
            classify_ws_close_code(1009),
            ElvesErrorKind::PayloadTooLarge
        );
        assert_eq!(
            classify_http_status(401),
            ElvesErrorKind::DeviceAuthRequired
        );
        assert_eq!(
            classify_http_status(424),
            ElvesErrorKind::BackendAuthRequired
        );
        assert_eq!(classify_http_status(413), ElvesErrorKind::PayloadTooLarge);
        assert_eq!(classify_http_status(429), ElvesErrorKind::RateLimited);
        assert_eq!(classify_http_status(504), ElvesErrorKind::LocalRpcTimeout);
    }

    #[test]
    fn anthropic_http_error_and_effort_step_down_cover_exact_boundaries() {
        assert_eq!(
            classify_anthropic_http_error(
                400,
                br#"{"error":{"message":"Invalid signature in thinking block"}}"#
            ),
            ElvesErrorKind::InvalidThinkingSignature
        );
        assert_eq!(
            classify_anthropic_http_error(
                400,
                br#"{"error":{"message":"thinking blocks cannot be modified"}}"#
            ),
            ElvesErrorKind::InvalidThinkingSignature
        );
        assert_eq!(
            classify_anthropic_http_error(
                400,
                br#"{"error":{"message":"redacted_thinking block is invalid"}}"#
            ),
            ElvesErrorKind::InvalidThinkingSignature
        );
        assert_eq!(
            classify_anthropic_http_error(
                400,
                br#"{"error":{"message":"output_config.effort value 'max' is not supported"}}"#
            ),
            ElvesErrorKind::EffortUnsupported
        );
        assert_eq!(
            classify_anthropic_http_error(500, b"invalid thinking signature"),
            ElvesErrorKind::Unknown
        );
        // 完整词边界：`xhigh` 不得误命中 `high`
        assert_eq!(
            step_down_anthropic_effort_from_error("max", b"valid values: low, medium, xhigh"),
            Some("xhigh")
        );
        assert_eq!(
            step_down_anthropic_effort_from_error("xhigh", b"valid values: low, medium, xhigh"),
            Some("medium")
        );
        assert_eq!(
            step_down_anthropic_effort_from_error("high", b"unsupported effort"),
            Some("medium")
        );
        assert_eq!(
            step_down_anthropic_effort_from_error("low", b"unsupported effort"),
            None
        );
    }

    #[test]
    fn codex_and_antigravity_classifiers_preserve_precision() {
        assert_eq!(
            classify_codex_rpc_error(Some(-32601), Some(409), "anything"),
            ElvesErrorKind::MethodNotSupported
        );
        assert_eq!(
            classify_codex_rpc_error(None, Some(409), "Method not found"),
            ElvesErrorKind::MethodNotSupported
        );
        assert_eq!(
            classify_codex_rpc_error(
                None,
                Some(409),
                "Codex 操作失败：ephemeral threads do not support includeTurns"
            ),
            ElvesErrorKind::EphemeralIncludeTurnsUnsupported
        );
        assert_eq!(
            classify_codex_rpc_error(
                None,
                Some(503),
                "Codex 操作失败：failed to read session metadata: rollout at /tmp/a.jsonl is empty"
            ),
            ElvesErrorKind::EmptyRolloutMetadata
        );
        assert_eq!(
            classify_antigravity_acp_error(404, Some(-32002), "not found"),
            ElvesErrorKind::SessionNotFound
        );
        assert_eq!(
            classify_antigravity_acp_error(404, Some(-32603), "trajectory not found"),
            ElvesErrorKind::SessionNotFound
        );
        assert_eq!(
            classify_antigravity_acp_error(
                404,
                Some(-32603),
                "upstream model for conversation not found"
            ),
            ElvesErrorKind::Unknown
        );
        assert_eq!(
            classify_antigravity_acp_error(404, None, "conversation \"abc-123\" not found"),
            ElvesErrorKind::SessionNotFound
        );
        assert_eq!(
            classify_antigravity_acp_error(404, None, "attachment in conversation file not found"),
            ElvesErrorKind::Unknown
        );
        assert_eq!(
            classify_websocket_error_text("close code 1009 message too big"),
            ElvesErrorKind::PayloadTooLarge
        );
        assert_eq!(
            classify_antigravity_tui_output("Statusline error: failed"),
            ElvesErrorKind::CliStatuslineError
        );
        assert_eq!(
            classify_claude_mcp_list_output("No MCP servers configured."),
            ElvesErrorKind::NotConfigured
        );
        assert_eq!(
            classify_zrok_diagnostic_output("Post https://api: net/http: TLS handshake timeout"),
            ElvesErrorKind::TlsHandshakeTimeout
        );
    }
}
