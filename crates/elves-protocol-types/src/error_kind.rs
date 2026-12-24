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
    /// Codex 线程存储尚未建立分页元数据或不支持 `list_turns`（新建会话 SQLite 落盘瞬态窗口或旧格式会话）。
    ListTurnsUnsupported,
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

/// 来源：Anthropic Messages API HTTP 400 响应体（无效或被篡改的 thinking signature / redacted_thinking 报错）。
const THINKING_SIGNATURE_CONJUNCTIONS: &[&[&str]] = &[
    &["signature", "thinking"],
    &["signature", "invalid"],
    &["thinking", "cannot be modified"],
    &["redacted_thinking", "invalid"],
];

/// 来源：Anthropic Messages API HTTP 400 响应体（`output_config.effort` 参数被上游拒绝时的限定词）。
const EFFORT_REJECTION_QUALIFIERS: &[&str] = &[
    "invalid",
    "unsupported",
    "not supported",
    "must be",
    "expected",
    "unknown field",
    "extra inputs are not permitted",
];

/// 来源：Anthropic Messages API HTTP 400 响应体（上游在报错文本中列出有效 effort 档位时的引导短语）。
const EFFORT_ALLOWED_LIST_MARKERS: &[&str] = &["valid level", "valid values", "must be one of"];

/// 来源：Codex CLI / Claude Code CLI 及对应模型上游接口（拒绝 `--effort` / `reasoning_effort` / `output_config.effort` 时的排除字段）。
const CLI_EFFORT_EXCLUDED_MARKERS: &[&str] = &["output_config.format", "json_schema"];

/// 来源：Codex CLI / Claude Code CLI 及对应模型上游接口（提及 effort 选项或参数的报错特征词）。
const CLI_EFFORT_FIELD_MARKERS: &[&str] = &[
    "--effort",
    "reasoning_effort",
    "reasoning.effort",
    "output_config.effort",
    "effort level",
    "effort parameter",
    "effort value",
    "effort option",
    "'effort'",
    "\"effort\"",
];

/// 来源：Codex CLI / Claude Code CLI 及对应模型上游接口（拒绝 effort 档位或选项的报错短语）。
const CLI_EFFORT_REJECTION_PATTERNS: &[&str] = &[
    "unknown option",
    "unrecognized",
    "unsupported",
    "not support",
    "does not support",
    "not allowed",
    "not permitted",
    "invalid",
    "must be one of",
    "expected one of",
    "allowed values",
    "only supported",
    "cannot be used",
    "unknown parameter",
    "unknown field",
];

/// 来源：Anthropic Messages API / Claude Code CLI（不支持 `output_config` 字段时的报错短语）。
const CLI_OUTPUT_CONFIG_REJECTION_PATTERNS: &[&str] = &[
    "extra inputs are not permitted",
    "unknown field",
    "unknown parameter",
    "unrecognized",
    "not permitted",
    "unsupported",
];

/// 分类外部 CLI（Codex / Claude Code）或上游模型拒绝 `effort` / `reasoning_effort` / `output_config` 的报错文本。
/// 排除 `output_config.format` / `json_schema` 结构化输出报错，避免误触发省略 `--effort` 重试。
pub fn classify_cli_effort_error(raw: &str) -> ElvesErrorKind {
    let lower = raw.to_ascii_lowercase();
    if contains_any_pattern(&lower, CLI_EFFORT_EXCLUDED_MARKERS) {
        return ElvesErrorKind::Unknown;
    }
    let mentions_effort_field = contains_any_pattern(&lower, CLI_EFFORT_FIELD_MARKERS);
    let mentions_output_config = lower.contains("output_config");
    if (mentions_effort_field && contains_any_pattern(&lower, CLI_EFFORT_REJECTION_PATTERNS))
        || (mentions_output_config
            && contains_any_pattern(&lower, CLI_OUTPUT_CONFIG_REJECTION_PATTERNS))
    {
        return ElvesErrorKind::EffortUnsupported;
    }
    ElvesErrorKind::Unknown
}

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

/// 来源：`tokio-tungstenite` 库 / RFC 6455 WebSocket Close Code 1009（报文过大但未暴露结构化 CloseCode 时的文本兜底）。
const WS_PAYLOAD_TOO_LARGE_PATTERNS: &[&str] = &["1009", "too big"];

/// 分类 WebSocket 传输/协议错误文本（当库错误未保留结构化 `CloseCode` 时兜底识别 1009 帧过大）。
pub fn classify_websocket_error_text(raw: &str) -> ElvesErrorKind {
    let lowered = raw.to_ascii_lowercase();
    if contains_any_pattern(&lowered, WS_PAYLOAD_TOO_LARGE_PATTERNS) {
        return ElvesErrorKind::PayloadTooLarge;
    }
    ElvesErrorKind::Unknown
}

/// 来源：OpenAI Codex CLI `app-server` JSON-RPC 2.0 错误输出（标准 `-32601` / `Method not found`）。
const CODEX_METHOD_NOT_FOUND_PATTERNS: &[&str] = &["-32601", "method not found"];
/// 来源：OpenAI Codex CLI `app-server` `LocalThreadStore::validate_thread_for_paginated_reads`（`-32601` / 409，新建会话 SQLite 元数据未落库或旧格式会话拒绝 `list_turns`）。
const CODEX_LIST_TURNS_UNSUPPORTED_PATTERNS: &[&str] = &["list_turns is not supported yet"];
/// 来源：OpenAI Codex CLI `app-server` 409 错误输出（临时子智能体拒绝 `includeTurns`）。
const CODEX_EPHEMERAL_INCLUDE_TURNS_PATTERNS: &[&str] =
    &["ephemeral threads do not support includeturns"];
/// 来源：OpenAI Codex CLI `app-server` 503 错误输出（新建 rollout 文件尚未落盘为空时的瞬态报错）。
const CODEX_EMPTY_ROLLOUT_PATTERNS: &[&str] = &["failed to read session metadata", "rollout at "];

/// 分类 Codex `app-server` JSON-RPC 与包装错误（优先按精确协议能力缺口与结构化错误码，其次按集中适配器表归类纯文本）。
pub fn classify_codex_rpc_error(
    rpc_code: Option<i64>,
    http_status: Option<u16>,
    raw: &str,
) -> ElvesErrorKind {
    let lowered = raw.to_ascii_lowercase();
    if rpc_code.is_none_or(|code| code == -32601)
        && http_status.is_none_or(|status| status == 409)
        && contains_any_pattern(&lowered, CODEX_LIST_TURNS_UNSUPPORTED_PATTERNS)
    {
        return ElvesErrorKind::ListTurnsUnsupported;
    }
    if let Some(code) = rpc_code {
        let by_code = classify_jsonrpc_code(code);
        if by_code != ElvesErrorKind::Unknown {
            return by_code;
        }
    }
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

/// 来源：Google Antigravity `agy acp` CLI（旧版或未带标准 JSON-RPC `-32002` 时的会话/轨迹缺失报错）。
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

/// 来源：Google Antigravity `agy` CLI 后台 TUI `statusLine` 回调错误输出。
const AGY_STATUSLINE_ERROR_PATTERNS: &[&str] = &["Statusline Error", "Statusline error:"];

/// 分类 Antigravity 后台 TUI `statusLine` 输出异常。
pub fn classify_antigravity_tui_output(raw: &str) -> ElvesErrorKind {
    if contains_any_pattern(raw, AGY_STATUSLINE_ERROR_PATTERNS) {
        return ElvesErrorKind::CliStatuslineError;
    }
    ElvesErrorKind::Unknown
}

/// 来源：Anthropic Claude Code CLI `claude mcp list` 空配置纯文本标准输出。
const CLAUDE_NO_MCP_PATTERNS: &[&str] = &["no mcp servers"];

/// 分类 Claude CLI `mcp list` 空配置纯文本响应。
pub fn classify_claude_mcp_list_output(raw: &str) -> ElvesErrorKind {
    let lowered = raw.to_ascii_lowercase();
    if contains_any_pattern(&lowered, CLAUDE_NO_MCP_PATTERNS) {
        return ElvesErrorKind::NotConfigured;
    }
    ElvesErrorKind::Unknown
}

/// 来源：OpenZiti `zrok` Go CLI `net/http` 控制面 TLS 握手超时 stderr 输出。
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
            classify_codex_rpc_error(Some(-32601), Some(409), "list_turns is not supported yet"),
            ElvesErrorKind::ListTurnsUnsupported
        );
        assert_eq!(
            classify_codex_rpc_error(
                None,
                Some(409),
                "Codex 操作失败：list_turns is not supported yet"
            ),
            ElvesErrorKind::ListTurnsUnsupported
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
        // 删除自家文案匹配后，“不支持此方法”不得再被纯文本分类器误认
        assert_eq!(
            classify_codex_rpc_error(None, Some(409), "执行引擎不支持此方法"),
            ElvesErrorKind::Unknown
        );
        assert_eq!(
            classify_cli_effort_error("unknown option '--effort'"),
            ElvesErrorKind::EffortUnsupported
        );
        assert_eq!(
            classify_cli_effort_error("output_config.format json_schema invalid"),
            ElvesErrorKind::Unknown
        );
    }

    /// 剥离 Rust 注释与 `#[cfg(test)]` 块，提取生产代码中的所有字符串字面量，供防自家文案碰撞门禁单测使用。
    fn extract_production_rust_string_literals(src: &str) -> Vec<(usize, String)> {
        let bytes = src.as_bytes();
        let n = bytes.len();
        let mut i = 0;
        let mut line = 1usize;
        let mut out = Vec::new();
        let mut pending_cfg_test = false;
        let mut skip_brace_depth: Option<usize> = None;
        let mut brace_depth = 0usize;

        while i < n {
            let b = bytes[i];
            if b == b'\n' {
                line += 1;
                i += 1;
                continue;
            }
            // 行注释
            if b == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
                while i < n && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            // 块注释（支持嵌套）
            if b == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
                let mut depth = 1usize;
                i += 2;
                while i < n && depth > 0 {
                    if bytes[i] == b'\n' {
                        line += 1;
                        i += 1;
                    } else if bytes[i] == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if bytes[i] == b'*' && i + 1 < n && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            // 识别 #[cfg(test)] 属性
            if skip_brace_depth.is_none() && b == b'#' && i + 1 < n && bytes[i + 1] == b'[' {
                let start = i;
                let mut bracket_depth = 0usize;
                while i < n {
                    if bytes[i] == b'\n' {
                        line += 1;
                    } else if bytes[i] == b'[' {
                        bracket_depth += 1;
                    } else if bytes[i] == b']' {
                        bracket_depth = bracket_depth.saturating_sub(1);
                        i += 1;
                        if bracket_depth == 0 {
                            break;
                        }
                        continue;
                    }
                    i += 1;
                }
                let attr: String = src[start..i]
                    .chars()
                    .filter(|c| !c.is_whitespace())
                    .collect();
                if attr == "#[cfg(test)]" {
                    pending_cfg_test = true;
                }
                continue;
            }
            // 原始字符串 r#"..."# / br#"..."#
            if (b == b'r' && i + 1 < n && (bytes[i + 1] == b'"' || bytes[i + 1] == b'#'))
                || ((b == b'b' || b == b'c')
                    && i + 2 < n
                    && bytes[i + 1] == b'r'
                    && (bytes[i + 2] == b'"' || bytes[i + 2] == b'#'))
            {
                let start_line = line;
                let prefix_len = if b == b'r' { 1 } else { 2 };
                let mut j = i + prefix_len;
                let mut hashes = 0usize;
                while j < n && bytes[j] == b'#' {
                    hashes += 1;
                    j += 1;
                }
                if j < n && bytes[j] == b'"' {
                    j += 1;
                    let content_start = j;
                    while j < n {
                        if bytes[j] == b'\n' {
                            line += 1;
                            j += 1;
                        } else if bytes[j] == b'"' {
                            let mut matched = 0usize;
                            while matched < hashes
                                && j + 1 + matched < n
                                && bytes[j + 1 + matched] == b'#'
                            {
                                matched += 1;
                            }
                            if matched == hashes {
                                if skip_brace_depth.is_none() {
                                    out.push((start_line, src[content_start..j].to_string()));
                                }
                                j += 1 + hashes;
                                break;
                            }
                            j += 1;
                        } else {
                            j += 1;
                        }
                    }
                    i = j;
                    continue;
                }
            }
            // 普通字符串 "..." / b"..."
            if b == b'"' || ((b == b'b' || b == b'c') && i + 1 < n && bytes[i + 1] == b'"') {
                let start_line = line;
                i += if b == b'"' { 1 } else { 2 };
                let mut lit = String::new();
                while i < n {
                    if bytes[i] == b'\\' && i + 1 < n {
                        let esc = bytes[i + 1];
                        match esc {
                            b'n' => lit.push('\n'),
                            b'r' => lit.push('\r'),
                            b't' => lit.push('\t'),
                            b'"' => lit.push('"'),
                            b'\\' => lit.push('\\'),
                            _ => {
                                lit.push('\\');
                                lit.push(esc as char);
                            }
                        }
                        if esc == b'\n' {
                            line += 1;
                        }
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        i += 1;
                        break;
                    }
                    if bytes[i] == b'\n' {
                        line += 1;
                    }
                    let ch = src[i..].chars().next().unwrap();
                    lit.push(ch);
                    i += ch.len_utf8();
                }
                if skip_brace_depth.is_none() {
                    out.push((start_line, lit));
                }
                continue;
            }
            // 字符字面量 'x'（避免与生命周期 'a 混淆）
            if b == b'\'' {
                if i + 2 < n && bytes[i + 1] == b'\\' {
                    i += 3;
                    while i < n && bytes[i] != b'\'' && bytes[i] != b'\n' {
                        i += 1;
                    }
                    if i < n && bytes[i] == b'\'' {
                        i += 1;
                    }
                    continue;
                } else if i + 2 < n && bytes[i + 2] == b'\'' {
                    i += 3;
                    continue;
                }
            }
            if b == b'{' {
                brace_depth += 1;
                if pending_cfg_test && skip_brace_depth.is_none() {
                    skip_brace_depth = Some(brace_depth - 1);
                    pending_cfg_test = false;
                }
            } else if b == b'}' {
                brace_depth = brace_depth.saturating_sub(1);
                if let Some(target) = skip_brace_depth
                    && brace_depth <= target
                {
                    skip_brace_depth = None;
                }
            } else if b == b';' && pending_cfg_test && skip_brace_depth.is_none() {
                // `#[cfg(test)] mod tests;` 外部测试模块声明
                pending_cfg_test = false;
            }
            i += 1;
        }
        out
    }

    fn collect_workspace_production_rust_files(
        dir: &std::path::Path,
        out: &mut Vec<std::path::PathBuf>,
    ) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if path.is_dir() {
                if matches!(
                    name_str.as_ref(),
                    "target" | "tests" | "benches" | "examples" | ".git" | "node_modules"
                ) {
                    continue;
                }
                collect_workspace_production_rust_files(&path, out);
            } else if name_str.ends_with(".rs") {
                if name_str == "tests.rs"
                    || name_str.ends_with("_tests.rs")
                    || name_str.ends_with("_test.rs")
                {
                    continue;
                }
                let normalized = path.to_string_lossy().replace('\\', "/");
                if normalized.contains("/tests/")
                    || normalized.ends_with("crates/elves-protocol-types/src/error_kind.rs")
                {
                    continue;
                }
                out.push(path);
            }
        }
    }

    /// ARCH-R05 门禁单测：`error_kind.rs` 中的每个第三方错误文本模式在工作区其他生产源码中必须出现 0 次，
    /// 防止再次将 Elves 自己构造的报错文案塞入文本模式表。
    #[test]
    fn every_error_kind_text_pattern_appears_zero_times_in_other_production_sources() {
        let workspace_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(std::path::Path::parent)
            .expect("elves-protocol-types 位于 <workspace>/crates/elves-protocol-types");
        let mut files = Vec::new();
        collect_workspace_production_rust_files(&workspace_root.join("crates"), &mut files);
        assert!(
            files.len() >= 50,
            "应扫描到完整工作区生产 Rust 源码，实际仅 {} 个文件",
            files.len()
        );

        // 1) 所有独立第三方错误短语模式（必须逐条在其他生产源码字符串字面量中出现 0 次）
        let standalone_patterns: Vec<(&str, &str)> = WS_PAYLOAD_TOO_LARGE_PATTERNS
            .iter()
            .map(|p| ("WS_PAYLOAD_TOO_LARGE_PATTERNS", *p))
            .chain(
                CODEX_METHOD_NOT_FOUND_PATTERNS
                    .iter()
                    .map(|p| ("CODEX_METHOD_NOT_FOUND_PATTERNS", *p)),
            )
            .chain(
                CODEX_EPHEMERAL_INCLUDE_TURNS_PATTERNS
                    .iter()
                    .map(|p| ("CODEX_EPHEMERAL_INCLUDE_TURNS_PATTERNS", *p)),
            )
            .chain(
                CODEX_EMPTY_ROLLOUT_PATTERNS
                    .iter()
                    .map(|p| ("CODEX_EMPTY_ROLLOUT_PATTERNS", *p)),
            )
            .chain(
                AGY_SESSION_NOT_FOUND_PATTERNS
                    .iter()
                    .map(|p| ("AGY_SESSION_NOT_FOUND_PATTERNS", *p)),
            )
            .chain(
                AGY_STATUSLINE_ERROR_PATTERNS
                    .iter()
                    .map(|p| ("AGY_STATUSLINE_ERROR_PATTERNS", *p)),
            )
            .chain(
                CLAUDE_NO_MCP_PATTERNS
                    .iter()
                    .map(|p| ("CLAUDE_NO_MCP_PATTERNS", *p)),
            )
            .chain(
                ZROK_TLS_TIMEOUT_PATTERNS
                    .iter()
                    .map(|p| ("ZROK_TLS_TIMEOUT_PATTERNS", *p)),
            )
            .chain(
                EFFORT_ALLOWED_LIST_MARKERS
                    .iter()
                    .map(|p| ("EFFORT_ALLOWED_LIST_MARKERS", *p)),
            )
            .collect();

        let mut violations = Vec::new();
        for path in &files {
            let Ok(src) = std::fs::read_to_string(path) else {
                continue;
            };
            let rel = path
                .strip_prefix(workspace_root)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");
            for (line, lit) in extract_production_rust_string_literals(&src) {
                let lower = lit.to_ascii_lowercase();
                for (group, pat) in &standalone_patterns {
                    if lower.contains(&pat.to_ascii_lowercase()) {
                        violations.push(format!("{rel}:{line} 命中 {group}[{pat:?}] -> {lit:?}"));
                    }
                }
                // 2) 合取模式组（thinking signature / anthropic effort / cli effort / conversation not found）
                for conj in THINKING_SIGNATURE_CONJUNCTIONS {
                    if contains_all_patterns(&lower, conj) {
                        violations.push(format!(
                            "{rel}:{line} 命中 THINKING_SIGNATURE_CONJUNCTIONS{conj:?} -> {lit:?}"
                        ));
                    }
                }
                if lower.contains("effort")
                    && contains_any_pattern(&lower, EFFORT_REJECTION_QUALIFIERS)
                {
                    violations.push(format!(
                        "{rel}:{line} 命中 effort+EFFORT_REJECTION_QUALIFIERS -> {lit:?}"
                    ));
                }
                if classify_cli_effort_error(&lit) == ElvesErrorKind::EffortUnsupported {
                    violations.push(format!(
                        "{rel}:{line} 命中 classify_cli_effort_error -> {lit:?}"
                    ));
                }
                if matches_conversation_not_found_phrase(&lower) {
                    violations.push(format!(
                        "{rel}:{line} 命中 matches_conversation_not_found_phrase -> {lit:?}"
                    ));
                }
            }
        }
        assert!(
            violations.is_empty(),
            "发现 error_kind.rs 错误文本模式出现在工作区其他生产源码中（共 {} 处）：\n{}",
            violations.len(),
            violations.join("\n")
        );
    }
}
