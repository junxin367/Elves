//! Anthropic Messages API（`/v1/messages` 与 `/v1/messages/count_tokens`）与统一 IR 的双向编解码。
//!
//! 关键边界保证：
//! - Claude 4.6/4.7/5+ 使用 `thinking: {"type": "adaptive", "display": "summarized"}` + `output_config.effort`；非 Claude 模型（GLM/DeepSeek/SWE）绝不误判为 Claude；
//! - 严格遵守模型 `max_tokens` 硬上限与旧版 32k/64k/128k/384k 预算，4.7+/5+ 剥离废弃 sampling 参数，旧模型 `temperature`/`top_p` 二选一；
//! - 完整支持 `document`（PDF）双向互转、`web_search_20250305` 原生服务端搜索映射与 `tool_choice` 降级、`allowed_tools` 子集过滤、工具 `strict` 与 `allOf`/`required` 交集保留；
//! - `cache_control` 全请求总计严格 ≤ 4（覆盖 `tools` + `system` + `messages`），空白文本块自动过滤；
//! - 思考签名严格校验 `(issuer, model)`，多思考块在 `content_block_stop` 发射 `ThinkingDone` 防止签名拼串；
//! - 严禁把未收到 `message_stop` 的断流、未闭合工具块或 `pause_turn` 错报为正常完成；完整解析 5m/1h 缓存明细与 `server_tool_use`。

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};

use crate::gateway::ir::{
    DocumentSource, ImageSource, IrCitation, IrEvent, IrMessage, IrPart, IrRequest, IrResponse,
    IrResponseFormat, IrRole, IrStopReason, IrSystemBlock, IrTool, IrToolChoice,
    IrToolResultContent, IrUsage, ProtocolCodecContext, ToolCatalog,
    anthropic_model_max_tokens_cap, clamp_reasoning_effort_for_model, claude_major_minor,
    default_anthropic_max_tokens, default_anthropic_reasoning_effort,
    default_thinking_budget_for_effort, format_sse_frame, generate_id,
    is_claude_adaptive_thinking_model, is_claude_model, is_claude_no_sampling_model, is_kimi_model,
    is_swe_model, is_web_search_tool_type, join_non_empty_text_parts, join_tool_result_text,
    parse_tool_args_object, resolve_replayable_anthropic_signature, restore_anthropic_call_id,
    safe_anthropic_call_id, supports_anthropic_adaptive_thinking,
    supports_anthropic_reasoning_effort,
};
use crate::protocol_proxy::UpstreamResponseProtocol;

/// 解码 Anthropic `/v1/messages` 请求 JSON 到统一 IR。
pub fn decode_request(body: &Value) -> anyhow::Result<IrRequest> {
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let mut system_blocks = Vec::new();
    match body.get("system") {
        Some(Value::String(text)) => {
            if !text.trim().is_empty() {
                system_blocks.push(IrSystemBlock {
                    text: text.clone(),
                    cache_control: None,
                });
            }
        }
        Some(Value::Array(items)) => {
            for item in items {
                if let Some(text) = item.get("text").and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        system_blocks.push(IrSystemBlock {
                            text: text.to_string(),
                            cache_control: item.get("cache_control").cloned(),
                        });
                    }
                }
            }
        }
        _ => {}
    }

    let mut messages = Vec::new();
    if let Some(raw_messages) = body.get("messages").and_then(Value::as_array) {
        for raw in raw_messages {
            let role = match raw.get("role").and_then(Value::as_str) {
                Some("assistant") => IrRole::Assistant,
                _ => IrRole::User,
            };
            let parts = decode_anthropic_content(raw.get("content"));
            if !parts.is_empty() {
                messages.push(IrMessage { role, parts });
            }
        }
    }

    let mut tools = Vec::new();
    if let Some(raw_tools) = body.get("tools").and_then(Value::as_array) {
        for raw in raw_tools {
            let tool_type = raw
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            // 保留 Anthropic `web_search_*` 以便跨协议转发到 OpenAI Responses 原生 `web_search` 或 MCP fallback；
            // 跳过其他无 `input_schema` 的服务端内置工具（如 `advisor_20260301`）防止跨协议伪造客户端函数。
            if is_web_search_tool_type(tool_type) {
                tools.push(IrTool {
                    name: raw
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or("web_search")
                        .to_string(),
                    namespace: None,
                    description: Some("Search the web for up-to-date information.".to_string()),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "query": {"type": "string", "description": "Web search query."}
                        },
                        "required": ["query"]
                    }),
                    strict: None,
                    tool_type: tool_type.to_string(),
                    raw: Some(raw.clone()),
                    cache_control: raw.get("cache_control").cloned(),
                });
                continue;
            }
            let has_schema = raw.get("input_schema").is_some_and(Value::is_object);
            if !tool_type.is_empty() && tool_type != "custom" && !has_schema {
                continue;
            }
            let name = raw
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            if name.is_empty() {
                continue;
            }
            tools.push(IrTool {
                name,
                namespace: None,
                description: raw
                    .get("description")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                parameters: raw
                    .get("input_schema")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                strict: raw.get("strict").and_then(Value::as_bool),
                tool_type: "function".to_string(),
                raw: None,
                cache_control: raw.get("cache_control").cloned(),
            });
        }
    }

    let tool_choice = body.get("tool_choice").and_then(|tc| {
        let kind = tc.get("type").and_then(Value::as_str)?;
        match kind {
            "auto" => Some(IrToolChoice::Auto),
            "any" => Some(IrToolChoice::Required),
            "none" => Some(IrToolChoice::None),
            "tool" => tc
                .get("name")
                .and_then(Value::as_str)
                .map(|n| IrToolChoice::Tool(n.to_string())),
            _ => None,
        }
    });

    let parallel_tool_calls = body
        .pointer("/tool_choice/disable_parallel_tool_use")
        .and_then(Value::as_bool)
        .map(|disabled| !disabled);

    // 优先检查 `thinking.type`：显式 `disabled`/`between_tools` 视为 `none`；未传 `thinking` 时不得被孤立的 `output_config.effort` 误开思考。
    let thinking_type = body
        .pointer("/thinking/type")
        .and_then(Value::as_str)
        .map(str::trim);
    let thinking_budget_tokens = if thinking_type == Some("enabled") {
        body.pointer("/thinking/budget_tokens")
            .and_then(Value::as_u64)
    } else {
        None
    };

    let output_effort = body
        .pointer("/output_config/effort")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let reasoning_effort = match thinking_type {
        Some("disabled" | "between_tools") => Some("none".to_string()),
        Some("enabled") => output_effort.or_else(|| {
            thinking_budget_tokens.map(|b| {
                if b <= 2_048 {
                    "low".to_string()
                } else if b <= 12_000 {
                    "medium".to_string()
                } else if b <= 26_000 {
                    "high".to_string()
                } else {
                    "max".to_string()
                }
            })
        }),
        Some("adaptive") => output_effort.or_else(|| Some("high".to_string())),
        _ => None,
    };

    let stop_sequences = body
        .get("stop_sequences")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let response_format = body
        .pointer("/output_config/format")
        .and_then(decode_anthropic_output_format);

    let mut req = IrRequest {
        model,
        system_blocks,
        messages,
        tools,
        tool_choice,
        parallel_tool_calls,
        max_output_tokens: body.get("max_tokens").and_then(Value::as_u64),
        temperature: body.get("temperature").and_then(Value::as_f64),
        top_p: body.get("top_p").and_then(Value::as_f64),
        stop_sequences,
        reasoning_effort,
        thinking_budget_tokens,
        default_thinking_when_unspecified: false,
        stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
        service_tier: None,
        prompt_cache_key: None,
        response_format,
        web_search_discovery_attempted: false,
        custom_call_item_ids: HashMap::new(),
        tool_catalog: ToolCatalog::default(),
    };
    req.finalize_tool_catalog();
    Ok(req)
}

fn decode_anthropic_output_format(val: &Value) -> Option<IrResponseFormat> {
    match val.get("type").and_then(Value::as_str)? {
        "json_schema" => {
            let schema = val
                .get("schema")
                .cloned()
                .unwrap_or_else(|| json!({"type": "object"}));
            Some(IrResponseFormat::JsonSchema {
                name: val
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("response")
                    .to_string(),
                description: None,
                schema,
                strict: Some(true),
            })
        }
        _ => None,
    }
}

fn decode_anthropic_document(block: &Value) -> Option<(DocumentSource, Option<String>)> {
    let source = block.get("source")?;
    let filename = block
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    match source.get("type").and_then(Value::as_str) {
        Some("base64") => {
            let media_type = source
                .get("media_type")
                .and_then(Value::as_str)
                .unwrap_or("application/pdf")
                .to_string();
            let data = source
                .get("data")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            (!data.is_empty()).then_some((DocumentSource::Base64 { media_type, data }, filename))
        }
        Some("url") => source
            .get("url")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(|u| (DocumentSource::Url(u.to_string()), filename)),
        Some("text") => {
            let text_data = source.get("data").and_then(Value::as_str)?;
            use base64::Engine as _;
            let encoded = base64::engine::general_purpose::STANDARD.encode(text_data.as_bytes());
            Some((
                DocumentSource::Base64 {
                    media_type: "text/plain".to_string(),
                    data: encoded,
                },
                filename,
            ))
        }
        _ => None,
    }
}

fn decode_anthropic_content(content: Option<&Value>) -> Vec<IrPart> {
    let mut parts = Vec::new();
    match content {
        Some(Value::String(text)) => {
            if !text.is_empty() {
                parts.push(IrPart::Text {
                    text: text.clone(),
                    cache_control: None,
                });
            }
        }
        Some(Value::Array(blocks)) => {
            for block in blocks {
                let kind = block
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let cache_control = block.get("cache_control").cloned();
                match kind {
                    "text" => {
                        if let Some(text) = block.get("text").and_then(Value::as_str) {
                            parts.push(IrPart::Text {
                                text: text.to_string(),
                                cache_control,
                            });
                        }
                    }
                    "image" => {
                        if let Some(source) = block.get("source") {
                            match source.get("type").and_then(Value::as_str) {
                                Some("base64") => {
                                    let media_type = source
                                        .get("media_type")
                                        .and_then(Value::as_str)
                                        .unwrap_or("image/png")
                                        .to_string();
                                    let data = source
                                        .get("data")
                                        .and_then(Value::as_str)
                                        .unwrap_or_default()
                                        .to_string();
                                    if !data.is_empty() {
                                        parts.push(IrPart::Image {
                                            source: ImageSource::Base64 { media_type, data },
                                            cache_control,
                                        });
                                    }
                                }
                                Some("url") => {
                                    if let Some(url) = source.get("url").and_then(Value::as_str) {
                                        parts.push(IrPart::Image {
                                            source: ImageSource::Url(url.to_string()),
                                            cache_control,
                                        });
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "document" => {
                        if let Some((source, filename)) = decode_anthropic_document(block) {
                            parts.push(IrPart::Document {
                                source,
                                filename,
                                cache_control,
                            });
                        }
                    }
                    "thinking" => {
                        parts.push(decode_anthropic_thinking_block(block));
                    }
                    "redacted_thinking" => {
                        let data = block
                            .get("data")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        parts.push(IrPart::Thinking {
                            text: String::new(),
                            signature: None,
                            redacted_data: data,
                            sealed_responses_content: None,
                        });
                    }
                    "tool_use" => {
                        parts.push(decode_anthropic_tool_use_block(block));
                    }
                    "tool_result" => {
                        let raw_id = block
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let tool_call_id = restore_anthropic_call_id(raw_id);
                        let is_error = block
                            .get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let content = decode_tool_result_blocks(block.get("content"));
                        parts.push(IrPart::ToolResult {
                            tool_call_id,
                            name: None,
                            content,
                            is_error,
                            cache_control,
                        });
                    }
                    other if other == "server_tool_use" || other.ends_with("_tool_result") => {
                        parts.push(IrPart::ServerContent { raw: block.clone() });
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    parts
}

/// 将 Anthropic `thinking` 内容块解码为 `IrPart::Thinking`（请求历史与非流式响应共用）。
pub fn decode_anthropic_thinking_block(block: &Value) -> IrPart {
    let text = block
        .get("thinking")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let signature = block
        .get("signature")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    IrPart::Thinking {
        text,
        signature,
        redacted_data: None,
        sealed_responses_content: None,
    }
}

/// 将 Anthropic `tool_use` 内容块解码为 `IrPart::ToolCall`（请求历史与非流式响应共用）。
pub fn decode_anthropic_tool_use_block(block: &Value) -> IrPart {
    let raw_id = block.get("id").and_then(Value::as_str).unwrap_or_default();
    let id = restore_anthropic_call_id(raw_id);
    let name = block
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let arguments = block
        .get("input")
        .map(|v| v.to_string())
        .unwrap_or_else(|| "{}".to_string());
    IrPart::ToolCall {
        id,
        name,
        arguments,
        thought_signature: None,
    }
}

/// 判断 Anthropic 内容块是否为 `tool_use` 块。
pub fn is_anthropic_tool_use_block(block: &Value) -> bool {
    block.get("type").and_then(Value::as_str) == Some("tool_use")
}

fn decode_tool_result_blocks(content: Option<&Value>) -> Vec<IrToolResultContent> {
    match content {
        Some(Value::String(s)) => vec![IrToolResultContent::Text(s.clone())],
        Some(Value::Array(items)) => {
            let mut out = Vec::new();
            for item in items {
                match item.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            out.push(IrToolResultContent::Text(t.to_string()));
                        }
                    }
                    Some("tool_reference") => {
                        // Claude Code ToolSearch 结果返回 `tool_reference` 块，转为可读文本避免变空串。
                        if let Some(name) = item
                            .get("tool_name")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            out.push(IrToolResultContent::Text(format!(
                                "Tool {name} is now available."
                            )));
                        }
                    }
                    Some("image") => {
                        if let Some(source) = item.get("source") {
                            if source.get("type").and_then(Value::as_str) == Some("base64") {
                                let media_type = source
                                    .get("media_type")
                                    .and_then(Value::as_str)
                                    .unwrap_or("image/png")
                                    .to_string();
                                let data = source
                                    .get("data")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_string();
                                if !data.is_empty() {
                                    out.push(IrToolResultContent::Image(ImageSource::Base64 {
                                        media_type,
                                        data,
                                    }));
                                }
                            } else if let Some(url) = source.get("url").and_then(Value::as_str) {
                                out.push(IrToolResultContent::Image(ImageSource::Url(
                                    url.to_string(),
                                )));
                            }
                        }
                    }
                    Some("document") => {
                        if let Some((source, filename)) = decode_anthropic_document(item) {
                            out.push(IrToolResultContent::Document { source, filename });
                        }
                    }
                    _ => {}
                }
            }
            if out.is_empty() {
                out.push(IrToolResultContent::Text(String::new()));
            }
            out
        }
        _ => vec![IrToolResultContent::Text(String::new())],
    }
}

/// 将统一 IR 编码为 Anthropic `/v1/messages` 请求 JSON，并自动执行图片 5MB/像素合规与 4 缓存断点上限检查。
pub fn encode_request(req: &IrRequest) -> anyhow::Result<Value> {
    encode_request_with_context(req, &ProtocolCodecContext::from_request(req, None))
}

pub fn encode_request_with_context(
    req: &IrRequest,
    ctx: &ProtocolCodecContext,
) -> anyhow::Result<Value> {
    let mut obj = Map::new();
    obj.insert("model".into(), json!(req.model));
    obj.insert("stream".into(), json!(req.stream));

    let mut system_blocks = encode_anthropic_system_blocks(req);
    let (mut encoded_messages, history_tool_names) = encode_anthropic_messages(req, ctx)?;
    let mut encoded_tools = encode_anthropic_tools(req, history_tool_names)?;

    // 统一管理全请求 `cache_control` 断点（tools + system + messages），总数严格 ≤ 4。
    apply_and_cap_cache_control(
        &mut encoded_tools.fn_tools,
        &mut system_blocks,
        &mut encoded_messages,
    );

    if !system_blocks.is_empty() {
        obj.insert("system".into(), Value::Array(system_blocks));
    }

    let messages_json = encoded_messages
        .into_iter()
        .map(|(role, content)| json!({"role": role, "content": content}))
        .collect::<Vec<_>>();
    obj.insert("messages".into(), Value::Array(messages_json));

    if !encoded_tools.fn_tools.is_empty() {
        let tool_choice = encode_anthropic_tool_choice(req, &encoded_tools);
        obj.insert("tools".into(), Value::Array(encoded_tools.fn_tools));
        if let Some(tc) = tool_choice {
            obj.insert("tool_choice".into(), tc);
        }
    }

    apply_anthropic_thinking_and_sampling(&mut obj, req);

    let mut request_val = Value::Object(obj);
    crate::anthropic_images::enforce_image_limits(&mut request_val, None)?;
    Ok(request_val)
}

fn encode_anthropic_system_blocks(req: &IrRequest) -> Vec<Value> {
    req.system_blocks
        .iter()
        .filter(|b| !b.text.trim().is_empty())
        .map(|b| {
            let mut m = Map::new();
            m.insert("type".into(), json!("text"));
            m.insert("text".into(), json!(b.text));
            if let Some(cc) = &b.cache_control {
                m.insert("cache_control".into(), cc.clone());
            }
            Value::Object(m)
        })
        .collect()
}

/// 编码消息内容块、合并相邻同角色消息、规范块序与 tool_use/tool_result 配对并保障首尾角色合法。
fn encode_anthropic_messages(
    req: &IrRequest,
    ctx: &ProtocolCodecContext,
) -> anyhow::Result<(Vec<(String, Vec<Value>)>, HashSet<String>)> {
    // Anthropic 要求 messages 严格按 user / assistant 交替；中途 system/developer 转为 `<system-reminder>` 的 user 块。
    let mut encoded_messages: Vec<(String, Vec<Value>)> = Vec::new();
    let mut history_tool_names: HashSet<String> = HashSet::new();
    let is_claude_target = is_claude_model(&req.model);
    let current_tool_turn_start = req.current_tool_turn_start();

    for (msg_idx, msg) in req.messages.iter().enumerate() {
        let in_current_tool_turn = current_tool_turn_start.is_some_and(|start| msg_idx >= start);
        let (role, is_mid_system) = match msg.role {
            IrRole::Assistant => ("assistant", false),
            IrRole::System | IrRole::Developer => ("user", true),
            IrRole::User | IrRole::Tool => ("user", false),
        };
        let mut blocks = Vec::new();

        if is_mid_system {
            let text = join_non_empty_text_parts(&msg.parts);
            if !text.is_empty() {
                blocks.push(json!({
                    "type": "text",
                    "text": format!("<system-reminder>\n{text}\n</system-reminder>")
                }));
            }
        } else {
            for part in &msg.parts {
                if let Some(block) = encode_anthropic_message_part(
                    req,
                    ctx,
                    part,
                    is_claude_target,
                    in_current_tool_turn,
                    &mut history_tool_names,
                )? {
                    blocks.push(block);
                }
            }
        }
        if blocks.is_empty() {
            continue;
        }
        if let Some((last_role, last_blocks)) = encoded_messages.last_mut() {
            if last_role == role {
                last_blocks.extend(blocks);
                continue;
            }
        }
        encoded_messages.push((role.to_string(), blocks));
    }

    Ok((
        normalize_anthropic_messages(encoded_messages),
        history_tool_names,
    ))
}

fn encode_anthropic_message_part(
    req: &IrRequest,
    ctx: &ProtocolCodecContext,
    part: &IrPart,
    is_claude_target: bool,
    in_current_tool_turn: bool,
    history_tool_names: &mut HashSet<String>,
) -> anyhow::Result<Option<Value>> {
    match part {
        IrPart::Text {
            text,
            cache_control,
        } => {
            if text.trim().is_empty() {
                return Ok(None);
            }
            let mut b = Map::new();
            b.insert("type".into(), json!("text"));
            b.insert("text".into(), json!(text));
            if let Some(cc) = cache_control {
                b.insert("cache_control".into(), cc.clone());
            }
            Ok(Some(Value::Object(b)))
        }
        IrPart::Image {
            source,
            cache_control,
        } => {
            let mut b = Map::new();
            b.insert("type".into(), json!("image"));
            b.insert("source".into(), encode_image_source(source));
            if let Some(cc) = cache_control {
                b.insert("cache_control".into(), cc.clone());
            }
            Ok(Some(Value::Object(b)))
        }
        IrPart::Document {
            source,
            filename,
            cache_control,
        } => Ok(Some(encode_anthropic_document(
            source,
            filename.as_deref(),
            cache_control.as_ref(),
        )?)),
        IrPart::Thinking {
            text,
            signature,
            redacted_data,
            ..
        } => {
            // 思考回放规则（对齐旧版 protocol_proxy.rs）：
            // - Claude 目标：严格校验签发源 `(issuer, model)`，不匹配或无签名绝不回放；
            // - 非 Claude 兼容目标（Kimi / DeepSeek / GLM / SWE 等）：同源签名正常回放，
            //   且在当前工具轮次内保留必要的无签名 thinking 块，避免多轮工具调用被上游拒收。
            if let Some(data) = redacted_data.as_deref().filter(|s| !s.is_empty()) {
                let sig_ok = signature.as_deref().is_none_or(|raw_sig| {
                    resolve_replayable_anthropic_signature(
                        raw_sig,
                        ctx.issuer.as_deref(),
                        &req.model,
                    )
                    .is_some()
                });
                if sig_ok {
                    return Ok(Some(json!({"type": "redacted_thinking", "data": data})));
                }
            } else if let Some(bare_sig) =
                signature
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .and_then(|raw_sig| {
                        resolve_replayable_anthropic_signature(
                            raw_sig,
                            ctx.issuer.as_deref(),
                            &req.model,
                        )
                    })
            {
                return Ok(Some(json!({
                    "type": "thinking",
                    "thinking": text,
                    "signature": bare_sig
                })));
            } else if !is_claude_target && in_current_tool_turn && !text.is_empty() {
                return Ok(Some(json!({
                    "type": "thinking",
                    "thinking": text
                })));
            }
            Ok(None)
        }
        IrPart::ServerContent { raw } => Ok(Some(raw.clone())),
        IrPart::ToolCall {
            id,
            name,
            arguments,
            ..
        } => {
            let (rewritten_name, rewritten_args) = req
                .tool_catalog
                .rewrite_history_tool_call_for_function_protocol(
                    id,
                    name,
                    arguments,
                    req.custom_call_item_ids.get(id).map(String::as_str),
                );
            if !rewritten_name.is_empty() {
                history_tool_names.insert(rewritten_name.clone());
            }
            let input = parse_tool_args_object(&rewritten_args);
            Ok(Some(json!({
                "type": "tool_use",
                "id": safe_anthropic_call_id(id),
                "name": rewritten_name,
                "input": input
            })))
        }
        IrPart::ToolResult {
            tool_call_id,
            content,
            is_error,
            cache_control,
            ..
        } => {
            let mut b = Map::new();
            b.insert("type".into(), json!("tool_result"));
            b.insert(
                "tool_use_id".into(),
                json!(safe_anthropic_call_id(tool_call_id)),
            );
            if *is_error {
                b.insert("is_error".into(), json!(true));
            }
            b.insert("content".into(), encode_tool_result_content(content)?);
            if let Some(cc) = cache_control {
                b.insert("cache_control".into(), cc.clone());
            }
            Ok(Some(Value::Object(b)))
        }
        IrPart::Citation(_) => Ok(None),
    }
}

fn normalize_anthropic_messages(
    mut encoded_messages: Vec<(String, Vec<Value>)>,
) -> Vec<(String, Vec<Value>)> {
    // 规范每条消息内部块顺序：user 内 `tool_result` 必须置顶；assistant 内 `thinking` 置顶、`tool_use` 置底。
    for (role, blocks) in &mut encoded_messages {
        if role == "user" {
            blocks.sort_by_key(|b| {
                if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                    0u8
                } else {
                    1u8
                }
            });
        } else if role == "assistant" {
            blocks.sort_by_key(|b| match b.get("type").and_then(Value::as_str) {
                Some("thinking" | "redacted_thinking") => 0u8,
                Some("tool_use") => 2u8,
                _ => 1u8,
            });
        }
    }

    let mut encoded_messages = pair_anthropic_tool_blocks(encoded_messages);

    if encoded_messages.is_empty() {
        encoded_messages.push((
            "user".to_string(),
            vec![json!({"type": "text", "text": "Continue."})],
        ));
    } else if encoded_messages[0].0 != "user" {
        encoded_messages.insert(
            0,
            (
                "user".to_string(),
                vec![json!({"type": "text", "text": "Continue."})],
            ),
        );
    }

    // Claude 4.6/4.7/5+ 拒绝末尾纯文本 assistant prefill（返回 400）：若末尾是无 tool_use 的 assistant，补 user Continue。
    if let Some((last_role, last_blocks)) = encoded_messages.last() {
        let has_tool_use = last_blocks.iter().any(is_anthropic_tool_use_block);
        if last_role == "assistant" && !has_tool_use {
            encoded_messages.push((
                "user".to_string(),
                vec![json!({"type": "text", "text": "Continue."})],
            ));
        }
    }
    encoded_messages
}

struct EncodedAnthropicTools {
    fn_tools: Vec<Value>,
    emitted_tool_names: HashSet<String>,
    emitted_server_web_search: bool,
    forced_tool_choice_none: bool,
}

/// 编码 Anthropic 工具声明：分层处理 `web_search`、展开 `apply_patch`/custom 工具、过滤 `allowed_tools` 及历史占位补齐。
fn encode_anthropic_tools(
    req: &IrRequest,
    history_tool_names: HashSet<String>,
) -> anyhow::Result<EncodedAnthropicTools> {
    // 分层处理 `web_search`：无 MCP 搜索兜底且非 Kimi/SWE 时映射为 Anthropic 原生 `web_search_20250305`；
    // Kimi / SWE 或存在 MCP 搜索兜底时保留客户端函数声明（避免 Kimi/CPA 在日常对话中误吐空搜索标记）。
    let has_web_search = req.tools.iter().any(IrTool::is_web_search);
    let wants_server_web_search = has_web_search
        && req.tool_catalog.web_search_fallback.is_none()
        && !is_swe_model(&req.model)
        && !is_kimi_model(&req.model);
    let wants_client_web_search = has_web_search && !wants_server_web_search;

    let allowed_subset: Option<HashSet<String>> = match &req.tool_choice {
        Some(IrToolChoice::AllowedTools { tools, .. }) => Some(
            req.tool_catalog
                .expand_allowed_tools_for_function_protocol(tools)
                .into_iter()
                .collect(),
        ),
        _ => None,
    };

    let mut fn_tools = Vec::new();
    let mut emitted_tool_names: HashSet<String> = HashSet::new();
    let mut emitted_server_web_search = false;

    for t in &req.tools {
        if t.is_web_search() {
            if let Some(allowed) = &allowed_subset {
                if !allowed.contains(&t.name) && !allowed.contains("web_search") {
                    continue;
                }
            }
            if wants_server_web_search && !emitted_server_web_search {
                emitted_server_web_search = true;
                fn_tools.push(json!({
                    "type": "web_search_20250305",
                    "name": "web_search",
                    "max_uses": 5
                }));
            } else if wants_client_web_search && emitted_tool_names.insert(t.name.clone()) {
                let mut m = Map::new();
                m.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    m.insert("description".into(), json!(desc));
                }
                m.insert(
                    "input_schema".into(),
                    ensure_anthropic_object_schema(&t.parameters),
                );
                fn_tools.push(Value::Object(m));
            }
            continue;
        }
        if !t.is_callable_function() {
            continue;
        }
        // `apply_patch` 自动展开为 5 个结构化动作工具，其余 custom 工具自动包装单参数 `input` schema。
        for expanded in req.tool_catalog.expand_tool_for_function_protocol(t) {
            if let Some(allowed) = &allowed_subset {
                if !allowed.contains(&expanded.name) {
                    continue;
                }
            }
            if !emitted_tool_names.insert(expanded.name.clone()) {
                continue;
            }
            let mut m = Map::new();
            m.insert("name".into(), json!(expanded.name));
            if let Some(desc) = &expanded.description {
                m.insert("description".into(), json!(desc));
            }
            m.insert(
                "input_schema".into(),
                ensure_anthropic_object_schema(&expanded.parameters),
            );
            if let Some(strict) = expanded.strict {
                m.insert("strict".into(), json!(strict));
            }
            if let Some(cc) = &expanded.cache_control {
                m.insert("cache_control".into(), cc.clone());
            }
            fn_tools.push(Value::Object(m));
        }
    }

    if allowed_subset.is_some() && fn_tools.is_empty() {
        anyhow::bail!("allowed_tools 过滤后无可用工具，拒绝回退为无限制工具集");
    }

    // 若历史消息中存在 `tool_use` 但本次请求未声明工具，补齐占位声明并设 `tool_choice: none`，避免 Anthropic 400。
    let mut forced_tool_choice_none = false;
    if fn_tools.is_empty() && !history_tool_names.is_empty() {
        forced_tool_choice_none = true;
        let mut sorted: Vec<String> = history_tool_names.into_iter().collect();
        sorted.sort();
        for name in sorted {
            emitted_tool_names.insert(name.clone());
            fn_tools.push(json!({
                "name": name,
                "input_schema": {"type": "object", "properties": {}}
            }));
        }
    }

    Ok(EncodedAnthropicTools {
        fn_tools,
        emitted_tool_names,
        emitted_server_web_search,
        forced_tool_choice_none,
    })
}

fn encode_anthropic_tool_choice(req: &IrRequest, tools: &EncodedAnthropicTools) -> Option<Value> {
    if tools.forced_tool_choice_none {
        return Some(json!({"type": "none"}));
    }
    if let Some(choice) = &req.tool_choice {
        let maybe_tc = match choice {
            IrToolChoice::Auto => Some(json!({"type": "auto"})),
            IrToolChoice::Required => Some(json!({"type": "any"})),
            IrToolChoice::None => Some(json!({"type": "none"})),
            IrToolChoice::AllowedTools { required, .. } => {
                Some(json!({"type": if *required { "any" } else { "auto" }}))
            }
            IrToolChoice::Tool(name) => {
                let target_name = req
                    .tool_catalog
                    .resolve_tool_choice_name_for_function_protocol(name);
                // Anthropic 禁止用 `tool_choice: tool` 强制服务端工具（`web_search_20250305`），命中时降级为 `auto`；
                // 若目标工具已被剥离则不发悬空 tool_choice 避免 400。
                if tools.emitted_server_web_search && req.tool_catalog.is_web_search_alias(name) {
                    Some(json!({"type": "auto"}))
                } else if tools.emitted_tool_names.contains(&target_name) {
                    Some(json!({"type": "tool", "name": target_name}))
                } else {
                    None
                }
            }
        };
        if let Some(mut tc) = maybe_tc {
            if let Some(parallel) = req.parallel_tool_calls {
                if !matches!(choice, IrToolChoice::None) {
                    if let Some(map) = tc.as_object_mut() {
                        map.insert("disable_parallel_tool_use".into(), json!(!parallel));
                    }
                }
            }
            return Some(tc);
        }
        return None;
    }
    req.parallel_tool_calls
        .map(|parallel| json!({"type": "auto", "disable_parallel_tool_use": !parallel}))
}

/// 编码 `max_tokens`、`thinking`（adaptive / budget_tokens）、`output_config` 及采样与停止词参数。
fn apply_anthropic_thinking_and_sampling(obj: &mut Map<String, Value>, req: &IrRequest) {
    let model_cap = anthropic_model_max_tokens_cap(&req.model);
    let explicit_disabled = req.reasoning_effort.as_deref().is_some_and(|e| {
        let lower = e.trim().to_ascii_lowercase();
        matches!(lower.as_str(), "none" | "off" | "disabled")
    });
    let supports_adaptive = supports_anthropic_adaptive_thinking(&req.model);
    let is_claude_adaptive = is_claude_adaptive_thinking_model(&req.model);
    let effective_effort = if explicit_disabled {
        None
    } else if let Some(raw_e) = req
        .reasoning_effort
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(clamp_reasoning_effort_for_model(
            &req.model,
            raw_e,
            UpstreamResponseProtocol::Anthropic,
        ))
    } else if req.default_thinking_when_unspecified
        && req.thinking_budget_tokens.is_none()
        && supports_anthropic_reasoning_effort(&req.model)
        && supports_adaptive
    {
        Some(default_anthropic_reasoning_effort(&req.model).to_string())
    } else {
        None
    };
    let thinking_budget = if explicit_disabled {
        None
    } else {
        req.thinking_budget_tokens.or_else(|| {
            effective_effort
                .as_deref()
                .and_then(default_thinking_budget_for_effort)
        })
    };
    let wants_thinking = !explicit_disabled
        && (thinking_budget.is_some()
            || effective_effort
                .as_deref()
                .is_some_and(|e| !e.trim().is_empty()));

    let max_tokens = req
        .max_output_tokens
        .map(|m| m.clamp(1, model_cap))
        .unwrap_or_else(|| {
            default_anthropic_max_tokens(&req.model, effective_effort.as_deref(), thinking_budget)
        });
    obj.insert("max_tokens".into(), json!(max_tokens));

    let mut thinking_enabled = false;
    let mut output_config = Map::new();

    if explicit_disabled {
        obj.insert("thinking".into(), json!({"type": "disabled"}));
    } else if wants_thinking {
        if supports_adaptive {
            thinking_enabled = true;
            if is_claude_adaptive {
                // Claude 4.6 / 4.7 / 5+ 使用 adaptive + display: summarized + output_config.effort。
                obj.insert(
                    "thinking".into(),
                    json!({"type": "adaptive", "display": "summarized"}),
                );
            } else {
                // Kimi / DeepSeek / GLM / SWE 等 Anthropic 兼容模型使用纯 adaptive，不附带 Claude 专属 display 字段。
                obj.insert("thinking".into(), json!({"type": "adaptive"}));
            }
            let raw_effort = effective_effort
                .as_deref()
                .unwrap_or_else(|| default_anthropic_reasoning_effort(&req.model));
            let is_claude_4_6 = claude_major_minor(&req.model) == Some((4, 6));
            let mapped_effort = match raw_effort {
                "minimal" | "low" => "low",
                "medium" => "medium",
                "high" => "high",
                "xhigh" => {
                    if is_claude_4_6 {
                        "max"
                    } else {
                        "xhigh"
                    }
                }
                "max" | "ultra" => "max",
                _ => "high",
            };
            output_config.insert("effort".into(), json!(mapped_effort));
        } else if let Some(budget) = thinking_budget {
            // 旧代 Claude（3.7/4.0/4.1/4.5）及其他显式预算模型：向下 clamp budget_tokens < max_tokens。
            if max_tokens > 2_048 {
                let clamped = budget.min(max_tokens.saturating_sub(1_024)).max(1_024);
                if clamped < max_tokens {
                    thinking_enabled = true;
                    obj.insert(
                        "thinking".into(),
                        json!({"type": "enabled", "budget_tokens": clamped}),
                    );
                }
            }
        }
    }

    if let Some(IrResponseFormat::JsonSchema { schema, .. }) = &req.response_format {
        output_config.insert(
            "format".into(),
            json!({"type": "json_schema", "schema": schema}),
        );
    }
    if !output_config.is_empty() {
        obj.insert("output_config".into(), Value::Object(output_config));
    }

    // 开启 thinking 或 Claude 4.7+/5+ 均不允许发送 sampling 参数；旧模型未开 thinking 时 temperature 与 top_p 二选一。
    if !thinking_enabled && !is_claude_no_sampling_model(&req.model) {
        if let Some(temp) = req.temperature {
            obj.insert("temperature".into(), json!(temp));
        } else if let Some(top_p) = req.top_p {
            obj.insert("top_p".into(), json!(top_p));
        }
    }
    if !req.stop_sequences.is_empty() {
        obj.insert("stop_sequences".into(), json!(req.stop_sequences));
    }
}

fn encode_anthropic_document(
    source: &DocumentSource,
    filename: Option<&str>,
    cache_control: Option<&Value>,
) -> anyhow::Result<Value> {
    let mut b = Map::new();
    b.insert("type".into(), json!("document"));
    if let Some(name) = filename.filter(|s| !s.is_empty()) {
        b.insert("title".into(), json!(name));
    }
    match source {
        DocumentSource::Base64 { media_type, data } => {
            let lower = media_type.to_ascii_lowercase();
            if lower == "application/pdf" {
                b.insert(
                    "source".into(),
                    json!({
                        "type": "base64",
                        "media_type": "application/pdf",
                        "data": data
                    }),
                );
            } else if lower.starts_with("text/") {
                use base64::Engine as _;
                let text = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .ok()
                    .and_then(|bytes| String::from_utf8(bytes).ok())
                    .unwrap_or_default();
                b.insert(
                    "source".into(),
                    json!({
                        "type": "text",
                        "media_type": "text/plain",
                        "data": text
                    }),
                );
            } else {
                anyhow::bail!(
                    "Anthropic document 仅支持 application/pdf 与纯文本，不支持 {media_type}"
                );
            }
        }
        DocumentSource::Url(url) => {
            b.insert("source".into(), json!({"type": "url", "url": url}));
        }
    }
    if let Some(cc) = cache_control {
        b.insert("cache_control".into(), cc.clone());
    }
    Ok(Value::Object(b))
}

/// 保证 Anthropic 历史中每个 assistant `tool_use` 紧跟对应的 user `tool_result`，并清理孤立 `tool_result`。
fn pair_anthropic_tool_blocks(messages: Vec<(String, Vec<Value>)>) -> Vec<(String, Vec<Value>)> {
    let mut out: Vec<(String, Vec<Value>)> = Vec::with_capacity(messages.len());
    let mut idx = 0;

    while idx < messages.len() {
        let (role, blocks) = &messages[idx];
        if role == "assistant" {
            let expected_ids: Vec<String> = blocks
                .iter()
                .filter(|b| is_anthropic_tool_use_block(b))
                .filter_map(|b| b.get("id").and_then(Value::as_str).map(ToOwned::to_owned))
                .collect();
            out.push((role.clone(), blocks.clone()));
            idx += 1;

            if !expected_ids.is_empty() {
                if idx < messages.len() && messages[idx].0 == "user" {
                    let (_, user_blocks) = &messages[idx];
                    let mut result_by_id: HashMap<String, Value> = HashMap::new();
                    let mut other_blocks: Vec<Value> = Vec::new();
                    for b in user_blocks {
                        if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                            let tid = b
                                .get("tool_use_id")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            if expected_ids.iter().any(|e| e == &tid) {
                                result_by_id.entry(tid).or_insert_with(|| b.clone());
                            } else {
                                let txt =
                                    b.get("content").and_then(Value::as_str).unwrap_or_default();
                                if !txt.trim().is_empty() {
                                    other_blocks.push(json!({"type": "text", "text": txt}));
                                }
                            }
                        } else {
                            other_blocks.push(b.clone());
                        }
                    }
                    let mut merged = Vec::with_capacity(expected_ids.len() + other_blocks.len());
                    for id in expected_ids {
                        if let Some(found) = result_by_id.remove(&id) {
                            merged.push(found);
                        } else {
                            merged.push(json!({
                                "type": "tool_result",
                                "tool_use_id": id,
                                "is_error": true,
                                "content": "Tool call was interrupted."
                            }));
                        }
                    }
                    merged.extend(other_blocks);
                    out.push(("user".to_string(), merged));
                    idx += 1;
                } else {
                    let stubs = expected_ids
                        .into_iter()
                        .map(|id| {
                            json!({
                                "type": "tool_result",
                                "tool_use_id": id,
                                "is_error": true,
                                "content": "Tool call was interrupted."
                            })
                        })
                        .collect::<Vec<_>>();
                    out.push(("user".to_string(), stubs));
                }
            }
            continue;
        }

        let mut cleaned = Vec::with_capacity(blocks.len());
        for b in blocks {
            if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                let call_id = b
                    .get("tool_use_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let prefix = if call_id.is_empty() {
                    "Function call output: ".to_string()
                } else {
                    format!("Function call output ({call_id}): ")
                };
                match b.get("content") {
                    // 降级为普通 user 消息时保留原生 image/document 块，避免图片丢失或被展开为 base64 文本。
                    Some(Value::Array(inner_blocks)) => {
                        cleaned.push(json!({"type": "text", "text": prefix.trim_end()}));
                        cleaned.extend(inner_blocks.iter().cloned());
                    }
                    Some(Value::String(txt)) if !txt.trim().is_empty() => {
                        cleaned.push(json!({"type": "text", "text": format!("{prefix}{txt}")}));
                    }
                    _ => {}
                }
            } else {
                cleaned.push(b.clone());
            }
        }
        if !cleaned.is_empty() {
            if let Some((last_role, last_blocks)) = out.last_mut() {
                if last_role == role {
                    last_blocks.extend(cleaned);
                    idx += 1;
                    continue;
                }
            }
            out.push((role.clone(), cleaned));
        }
        idx += 1;
    }

    out
}

/// Anthropic 要求工具 `input_schema` 顶层必为 `type: "object"`：
/// - 若任意层级含 `allOf`（合取约束）则原样保留，避免被错误放宽为 `anyOf`；
/// - 顶层 `oneOf`/`anyOf` 合并所有分支的 `properties`（同名枚举合并、异构字段合成 `anyOf`）并取 `required` 交集。
fn ensure_anthropic_object_schema(schema: &Value) -> Value {
    let Some(map) = schema.as_object() else {
        return json!({"type": "object", "properties": {}});
    };
    let mut clean = map.clone();
    clean.remove("$schema");
    clean
        .entry("type".to_string())
        .or_insert_with(|| json!("object"));
    clean
        .entry("properties".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let candidate = Value::Object(clean);
    if schema_contains_keyword(&candidate, "allOf")
        || !candidate
            .as_object()
            .is_some_and(|o| o.contains_key("oneOf") || o.contains_key("anyOf"))
    {
        return candidate;
    }
    let (merged_props, merged_req) = summarize_anthropic_schema_composition(&candidate);
    let mut out = candidate.as_object().cloned().unwrap_or_default();
    out.remove("oneOf");
    out.remove("anyOf");
    out.insert("type".into(), json!("object"));
    out.insert("properties".into(), Value::Object(merged_props));
    if !merged_req.is_empty() {
        out.insert(
            "required".into(),
            Value::Array(merged_req.into_iter().map(Value::String).collect()),
        );
    } else {
        out.remove("required");
    }
    Value::Object(out)
}

fn schema_contains_keyword(schema: &Value, keyword: &str) -> bool {
    match schema {
        Value::Object(map) => {
            map.contains_key(keyword) || map.values().any(|v| schema_contains_keyword(v, keyword))
        }
        Value::Array(items) => items.iter().any(|v| schema_contains_keyword(v, keyword)),
        _ => false,
    }
}

fn summarize_anthropic_schema_composition(schema: &Value) -> (Map<String, Value>, Vec<String>) {
    let Some(obj) = schema.as_object() else {
        return (Map::new(), Vec::new());
    };
    let mut merged_props = obj
        .get("properties")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut merged_req: Vec<String> = obj
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    for key in ["oneOf", "anyOf"] {
        if let Some(items) = obj.get(key).and_then(Value::as_array) {
            let mut common_req: Option<HashSet<String>> = None;
            for item in items {
                let (props, reqs) = summarize_anthropic_schema_composition(item);
                for (name, prop_schema) in props {
                    match merged_props.get_mut(&name) {
                        Some(existing) => merge_anthropic_schema_property(existing, &prop_schema),
                        None => {
                            merged_props.insert(name, prop_schema);
                        }
                    }
                }
                let req_set: HashSet<String> = reqs.into_iter().collect();
                common_req = Some(match common_req {
                    Some(cur) => cur.intersection(&req_set).cloned().collect(),
                    None => req_set,
                });
            }
            if let Some(common) = common_req {
                let mut sorted: Vec<String> = common.into_iter().collect();
                sorted.sort();
                for r in sorted {
                    if !merged_req.contains(&r) {
                        merged_req.push(r);
                    }
                }
            }
        }
    }
    (merged_props, merged_req)
}

fn merge_anthropic_schema_property(existing: &mut Value, incoming: &Value) {
    if existing == incoming {
        return;
    }
    if let (Some(ex_obj), Some(in_obj)) = (existing.as_object_mut(), incoming.as_object()) {
        let same_type = match (ex_obj.get("type"), in_obj.get("type")) {
            (Some(a), Some(b)) => a == b,
            _ => true,
        };
        if same_type {
            if let (Some(ex_enum), Some(in_enum)) = (
                ex_obj.get("enum").and_then(Value::as_array).cloned(),
                in_obj.get("enum").and_then(Value::as_array),
            ) {
                let mut merged = ex_enum;
                for v in in_enum {
                    if !merged.contains(v) {
                        merged.push(v.clone());
                    }
                }
                ex_obj.insert("enum".into(), Value::Array(merged));
                if ex_obj.get("type").is_none() {
                    if let Some(t) = in_obj.get("type") {
                        ex_obj.insert("type".into(), t.clone());
                    }
                }
                return;
            }
        }
    }
    let mut variants = Vec::new();
    for item in [existing.clone(), incoming.clone()] {
        if let Some(arr) = item.get("anyOf").and_then(Value::as_array) {
            for v in arr {
                if !variants.contains(v) {
                    variants.push(v.clone());
                }
            }
        } else if !variants.contains(&item) {
            variants.push(item);
        }
    }
    *existing = json!({"anyOf": variants});
}

/// 统计并控制全请求 `cache_control` 断点总数 ≤ 4（覆盖 tools + system + messages）。
fn apply_and_cap_cache_control(
    tools: &mut [Value],
    system_blocks: &mut [Value],
    messages: &mut [(String, Vec<Value>)],
) {
    let mut existing = 0usize;
    for t in tools.iter() {
        if t.get("cache_control").is_some() {
            existing += 1;
        }
    }
    for s in system_blocks.iter() {
        if s.get("cache_control").is_some() {
            existing += 1;
        }
    }
    for (_, blocks) in messages.iter() {
        for b in blocks {
            if b.get("cache_control").is_some() {
                existing += 1;
            }
        }
    }

    if existing == 0 {
        let mut added = 0usize;
        let system_len: usize = system_blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .map(str::len)
            .sum();
        if system_len >= 1024 {
            if let Some(last_sys) = system_blocks.last_mut().and_then(Value::as_object_mut) {
                last_sys.insert("cache_control".into(), json!({"type": "ephemeral"}));
                added += 1;
            }
        } else if !tools.is_empty() {
            if let Some(last_tool) = tools.last_mut().and_then(Value::as_object_mut) {
                last_tool.insert("cache_control".into(), json!({"type": "ephemeral"}));
                added += 1;
            }
        }
        if added < 4 {
            'tail: for (_, blocks) in messages.iter_mut().rev() {
                for b in blocks.iter_mut().rev() {
                    let kind = b.get("type").and_then(Value::as_str).unwrap_or_default();
                    if !matches!(kind, "thinking" | "redacted_thinking") {
                        if let Some(map) = b.as_object_mut() {
                            map.insert("cache_control".into(), json!({"type": "ephemeral"}));
                            break 'tail;
                        }
                    }
                }
            }
        }
        return;
    }

    if existing <= 4 {
        return;
    }

    let mut to_remove = existing - 4;
    for (_, blocks) in messages.iter_mut() {
        for b in blocks.iter_mut() {
            if to_remove == 0 {
                return;
            }
            if let Some(map) = b.as_object_mut() {
                if map.remove("cache_control").is_some() {
                    to_remove -= 1;
                }
            }
        }
    }
    for s in system_blocks.iter_mut() {
        if to_remove == 0 {
            return;
        }
        if let Some(map) = s.as_object_mut() {
            if map.remove("cache_control").is_some() {
                to_remove -= 1;
            }
        }
    }
    for t in tools.iter_mut() {
        if to_remove == 0 {
            return;
        }
        if let Some(map) = t.as_object_mut() {
            if map.remove("cache_control").is_some() {
                to_remove -= 1;
            }
        }
    }
}

fn encode_image_source(source: &ImageSource) -> Value {
    match source {
        ImageSource::Base64 { media_type, data } => json!({
            "type": "base64",
            "media_type": media_type,
            "data": data
        }),
        ImageSource::Url(url) => json!({
            "type": "url",
            "url": url
        }),
    }
}

fn encode_tool_result_content(content: &[IrToolResultContent]) -> anyhow::Result<Value> {
    let has_rich = content.iter().any(|c| {
        matches!(
            c,
            IrToolResultContent::Image(_) | IrToolResultContent::Document { .. }
        )
    });
    if !has_rich {
        return Ok(Value::String(join_tool_result_text(content)));
    }
    let mut blocks = Vec::new();
    for c in content {
        match c {
            IrToolResultContent::Text(t) => {
                if !t.trim().is_empty() {
                    blocks.push(json!({"type": "text", "text": t}));
                }
            }
            IrToolResultContent::Image(src) => blocks.push(json!({
                "type": "image",
                "source": encode_image_source(src)
            })),
            IrToolResultContent::Document { source, filename } => {
                blocks.push(encode_anthropic_document(
                    source,
                    filename.as_deref(),
                    None,
                )?);
            }
        }
    }
    Ok(Value::Array(blocks))
}

/// 解码非流式 Anthropic `/v1/messages` JSON 响应到统一 IR。
pub fn decode_response(value: &Value) -> anyhow::Result<IrResponse> {
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| generate_id("msg"));
    let model = value
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let mut parts = Vec::new();
    let mut has_tool_use = false;
    if let Some(content) = value.get("content").and_then(Value::as_array) {
        for block in content {
            match block.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(t) = block.get("text").and_then(Value::as_str) {
                        parts.push(IrPart::Text {
                            text: t.to_string(),
                            cache_control: None,
                        });
                    }
                    if let Some(cits) = block.get("citations").and_then(Value::as_array) {
                        for cit in cits {
                            if let Some(parsed) = decode_anthropic_citation(cit) {
                                parts.push(IrPart::Citation(parsed));
                            }
                        }
                    }
                }
                Some("thinking") => {
                    parts.push(decode_anthropic_thinking_block(block));
                }
                Some("redacted_thinking") => {
                    if let Some(data) = block.get("data").and_then(Value::as_str) {
                        parts.push(IrPart::Thinking {
                            text: String::new(),
                            signature: None,
                            redacted_data: Some(data.to_string()),
                            sealed_responses_content: None,
                        });
                    }
                }
                Some("tool_use") => {
                    has_tool_use = true;
                    parts.push(decode_anthropic_tool_use_block(block));
                }
                Some(other) if other == "server_tool_use" || other.ends_with("_tool_result") => {
                    parts.push(IrPart::ServerContent { raw: block.clone() });
                }
                _ => {}
            }
        }
    }

    let mut stop_reason = decode_stop_reason(value.get("stop_reason").and_then(Value::as_str));
    if has_tool_use && stop_reason == IrStopReason::EndTurn {
        stop_reason = IrStopReason::ToolUse;
    }
    let usage = decode_anthropic_usage(value.get("usage"));

    Ok(IrResponse {
        id,
        model,
        parts,
        stop_reason,
        usage,
    })
}

fn decode_anthropic_citation(cit: &Value) -> Option<IrCitation> {
    let url = cit
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(IrCitation {
        url: url.to_string(),
        title: cit
            .get("title")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        cited_text: cit
            .get("cited_text")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
    })
}

/// 将统一 IR 响应编码为非流式 Anthropic `/v1/messages` JSON。
pub fn encode_response(resp: &IrResponse) -> Value {
    encode_response_with_context(resp, &ProtocolCodecContext::default())
}

pub fn encode_response_with_context(resp: &IrResponse, ctx: &ProtocolCodecContext) -> Value {
    let mut content = Vec::new();
    for part in &resp.parts {
        match part {
            IrPart::Thinking {
                text,
                signature,
                redacted_data,
                ..
            } => {
                if let Some(data) = redacted_data.as_deref().filter(|s| !s.is_empty()) {
                    content.push(json!({"type": "redacted_thinking", "data": data}));
                } else {
                    content.push(json!({
                        "type": "thinking",
                        "thinking": text,
                        "signature": signature.as_deref().unwrap_or("")
                    }));
                }
            }
            IrPart::Text { text, .. } => {
                content.push(json!({"type": "text", "text": text}));
            }
            IrPart::ToolCall {
                id,
                name,
                arguments,
                ..
            } => {
                content.push(json!({
                    "type": "tool_use",
                    "id": safe_anthropic_call_id(id),
                    "name": ctx.tool_catalog.restore_name(name),
                    "input": parse_tool_args_object(arguments)
                }));
            }
            _ => {}
        }
    }

    json!({
        "id": if resp.id.is_empty() { generate_id("msg") } else { resp.id.clone() },
        "type": "message",
        "role": "assistant",
        "model": resp.model,
        "content": content,
        "stop_reason": encode_stop_reason(&resp.stop_reason),
        "stop_sequence": Value::Null,
        "usage": encode_anthropic_usage(&resp.usage)
    })
}

fn decode_stop_reason(reason: Option<&str>) -> IrStopReason {
    match reason {
        Some("max_tokens" | "model_context_window_exceeded") => IrStopReason::MaxTokens,
        Some("tool_use" | "tool_calls" | "function_call") => IrStopReason::ToolUse,
        Some("refusal") => IrStopReason::ContentFilter,
        Some("stop_sequence") => IrStopReason::StopSequence,
        Some("end_turn") | None | Some("") => IrStopReason::EndTurn,
        Some(other) => IrStopReason::Other(other.to_string()),
    }
}

fn encode_stop_reason(reason: &IrStopReason) -> &'static str {
    match reason {
        IrStopReason::MaxTokens => "max_tokens",
        IrStopReason::ToolUse => "tool_use",
        IrStopReason::StopSequence => "stop_sequence",
        IrStopReason::ContentFilter => "refusal",
        IrStopReason::EndTurn | IrStopReason::Other(_) => "end_turn",
    }
}

pub fn decode_anthropic_usage(usage: Option<&Value>) -> IrUsage {
    let Some(u) = usage else {
        return IrUsage::default();
    };
    let base_input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
    let cache_read = u
        .get("cache_read_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let c5 = u
        .pointer("/cache_creation/ephemeral_5m_input_tokens")
        .or_else(|| u.get("cache_creation_5m_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let c1h = u
        .pointer("/cache_creation/ephemeral_1h_input_tokens")
        .or_else(|| u.get("cache_creation_1h_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_creation = u
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| c5.saturating_add(c1h));
    let total_input = if base_input > 0 || cache_read > 0 || cache_creation > 0 {
        base_input
            .saturating_add(cache_read)
            .saturating_add(cache_creation)
    } else {
        0
    };
    IrUsage {
        input_tokens: total_input,
        output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
        cached_input_tokens: cache_read,
        cache_creation_input_tokens: cache_creation,
        cache_creation_5m_input_tokens: c5,
        cache_creation_1h_input_tokens: c1h,
        reasoning_tokens: u
            .get("thinking_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        server_tool_use: u.get("server_tool_use").cloned(),
    }
}

pub fn encode_anthropic_usage(usage: &IrUsage) -> Value {
    let cache_creation = usage.effective_cache_creation_tokens();
    let uncached = usage
        .input_tokens
        .saturating_sub(usage.cached_input_tokens)
        .saturating_sub(cache_creation);
    let mut obj = Map::new();
    obj.insert("input_tokens".into(), json!(uncached));
    obj.insert("output_tokens".into(), json!(usage.output_tokens));
    if usage.cached_input_tokens > 0 {
        obj.insert(
            "cache_read_input_tokens".into(),
            json!(usage.cached_input_tokens),
        );
    }
    if cache_creation > 0 {
        obj.insert("cache_creation_input_tokens".into(), json!(cache_creation));
    }
    if usage.cache_creation_5m_input_tokens > 0 || usage.cache_creation_1h_input_tokens > 0 {
        obj.insert(
            "cache_creation".into(),
            json!({
                "ephemeral_5m_input_tokens": usage.cache_creation_5m_input_tokens,
                "ephemeral_1h_input_tokens": usage.cache_creation_1h_input_tokens
            }),
        );
    }
    if let Some(stu) = &usage.server_tool_use {
        obj.insert("server_tool_use".into(), stu.clone());
    }
    Value::Object(obj)
}

#[derive(Debug)]
struct ActiveServerBlock {
    block: Value,
    partial_json: String,
}

/// 将上游 Anthropic SSE 流解码为统一 IR 事件。
#[derive(Debug, Default)]
pub struct AnthropicStreamDecoder {
    block_to_tool_index: HashMap<usize, usize>,
    thinking_blocks: HashSet<usize>,
    open_blocks: HashSet<usize>,
    server_blocks: HashMap<usize, ActiveServerBlock>,
    tool_had_initial_input: HashSet<usize>,
    next_tool_index: usize,
    has_tool_calls: bool,
    stop_reason: Option<IrStopReason>,
    usage: IrUsage,
    saw_message_stop: bool,
    emitted_done: bool,
}

impl AnthropicStreamDecoder {
    pub fn decode_frame(&mut self, event: Option<&str>, data: &str) -> Vec<IrEvent> {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            return Vec::new();
        };
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .or(event)
            .unwrap_or_default();

        match kind {
            "message_start" => {
                let id = value
                    .pointer("/message/id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let model = value
                    .pointer("/message/model")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let u = decode_anthropic_usage(value.pointer("/message/usage"));
                self.usage.merge(&u);
                vec![IrEvent::Start {
                    id,
                    model,
                    usage: (!u.is_empty()).then_some(u),
                }]
            }
            "content_block_start" => {
                let block_idx = value.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let Some(block) = value.get("content_block") else {
                    return Vec::new();
                };
                match block.get("type").and_then(Value::as_str) {
                    Some("tool_use") => {
                        self.open_blocks.insert(block_idx);
                        let tool_idx = self.next_tool_index;
                        self.next_tool_index += 1;
                        self.has_tool_calls = true;
                        self.block_to_tool_index.insert(block_idx, tool_idx);
                        let raw_id = block
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty());
                        let id = raw_id
                            .map(restore_anthropic_call_id)
                            .unwrap_or_else(|| generate_id("toolu"));
                        let name = block
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let mut events = vec![IrEvent::ToolCallStart {
                            index: tool_idx,
                            id,
                            name,
                            thought_signature: None,
                        }];
                        if let Some(input_obj) = block
                            .get("input")
                            .and_then(Value::as_object)
                            .filter(|m| !m.is_empty())
                        {
                            self.tool_had_initial_input.insert(tool_idx);
                            events.push(IrEvent::ToolCallArgsDelta {
                                index: tool_idx,
                                delta: Value::Object(input_obj.clone()).to_string(),
                            });
                        }
                        events
                    }
                    Some("text") => {
                        self.open_blocks.insert(block_idx);
                        block
                            .get("text")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(|t| vec![IrEvent::TextDelta(t.to_string())])
                            .unwrap_or_default()
                    }
                    Some("thinking") => {
                        self.open_blocks.insert(block_idx);
                        self.thinking_blocks.insert(block_idx);
                        let mut events = Vec::new();
                        if let Some(t) = block
                            .get("thinking")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            events.push(IrEvent::ThinkingDelta(t.to_string()));
                        }
                        if let Some(sig) = block
                            .get("signature")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            events.push(IrEvent::ThinkingSignature(sig.to_string()));
                        }
                        events
                    }
                    Some("redacted_thinking") => {
                        self.open_blocks.insert(block_idx);
                        block
                            .get("data")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(|d| vec![IrEvent::RedactedThinking(d.to_string())])
                            .unwrap_or_default()
                    }
                    Some(other) => {
                        // 隔离 `server_tool_use` / `web_search_tool_result` 等服务端块并记录其快照以便不透明回放。
                        if other == "server_tool_use" || other.ends_with("_tool_result") {
                            self.server_blocks.insert(
                                block_idx,
                                ActiveServerBlock {
                                    block: block.clone(),
                                    partial_json: String::new(),
                                },
                            );
                        } else {
                            self.server_blocks.insert(
                                block_idx,
                                ActiveServerBlock {
                                    block: Value::Null,
                                    partial_json: String::new(),
                                },
                            );
                        }
                        Vec::new()
                    }
                    None => Vec::new(),
                }
            }
            "content_block_delta" => {
                let block_idx = value.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(sb) = self.server_blocks.get_mut(&block_idx) {
                    if let Some(partial) =
                        value.pointer("/delta/partial_json").and_then(Value::as_str)
                    {
                        sb.partial_json.push_str(partial);
                    }
                    return Vec::new();
                }
                let Some(delta) = value.get("delta") else {
                    return Vec::new();
                };
                match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => delta
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|s| vec![IrEvent::TextDelta(s.to_string())])
                        .unwrap_or_default(),
                    Some("citations_delta") => delta
                        .get("citation")
                        .and_then(decode_anthropic_citation)
                        .map(|c| vec![IrEvent::Citation(c)])
                        .unwrap_or_default(),
                    Some("thinking_delta") => delta
                        .get("thinking")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|s| vec![IrEvent::ThinkingDelta(s.to_string())])
                        .unwrap_or_default(),
                    Some("signature_delta") => delta
                        .get("signature")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|s| vec![IrEvent::ThinkingSignature(s.to_string())])
                        .unwrap_or_default(),
                    Some("input_json_delta") => {
                        let Some(&tool_idx) = self.block_to_tool_index.get(&block_idx) else {
                            return Vec::new();
                        };
                        if self.tool_had_initial_input.contains(&tool_idx) {
                            return Vec::new();
                        }
                        delta
                            .get("partial_json")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(|s| {
                                vec![IrEvent::ToolCallArgsDelta {
                                    index: tool_idx,
                                    delta: s.to_string(),
                                }]
                            })
                            .unwrap_or_default()
                    }
                    _ => Vec::new(),
                }
            }
            "content_block_stop" => {
                let block_idx = value.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                self.open_blocks.remove(&block_idx);
                if let Some(mut sb) = self.server_blocks.remove(&block_idx) {
                    if sb.block.is_object() {
                        if !sb.partial_json.trim().is_empty() {
                            if let Ok(parsed) = serde_json::from_str::<Value>(&sb.partial_json) {
                                if parsed.is_object() {
                                    sb.block["input"] = parsed;
                                }
                            }
                        }
                        return vec![IrEvent::ServerContent(sb.block)];
                    }
                    return Vec::new();
                }
                if self.thinking_blocks.remove(&block_idx) {
                    return vec![IrEvent::ThinkingDone];
                }
                if let Some(&tool_idx) = self.block_to_tool_index.get(&block_idx) {
                    return vec![IrEvent::ToolCallDone { index: tool_idx }];
                }
                Vec::new()
            }
            "message_delta" => {
                if let Some(reason) = value.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop_reason = Some(decode_stop_reason(Some(reason)));
                }
                if let Some(u) = value.get("usage") {
                    let parsed = decode_anthropic_usage(Some(u));
                    self.usage.merge(&parsed);
                    return vec![IrEvent::Usage(self.usage.clone())];
                }
                Vec::new()
            }
            "message_stop" => {
                self.saw_message_stop = true;
                self.finish()
            }
            "error" => {
                self.saw_message_stop = true;
                self.emitted_done = true;
                let code = value
                    .pointer("/error/type")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let message = value
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("upstream anthropic error")
                    .to_string();
                vec![IrEvent::Error { code, message }]
            }
            _ => Vec::new(),
        }
    }

    pub fn finish(&mut self) -> Vec<IrEvent> {
        if self.emitted_done {
            return Vec::new();
        }
        self.emitted_done = true;

        if !self.saw_message_stop {
            return vec![IrEvent::Error {
                code: Some("incomplete_upstream_stream".to_string()),
                message: "上游 Anthropic 流在收到 message_stop 前意外中断".to_string(),
            }];
        }
        if !self.open_blocks.is_empty() {
            return vec![IrEvent::Error {
                code: Some("incomplete_message_stop".to_string()),
                message: "上游 Anthropic 流在内容块尚未闭合时发出 message_stop".to_string(),
            }];
        }
        let mut stop_reason = self.stop_reason.clone().unwrap_or(IrStopReason::EndTurn);
        if matches!(&stop_reason, IrStopReason::Other(s) if s == "pause_turn") {
            return vec![IrEvent::Error {
                code: Some("pause_turn".to_string()),
                message: "Anthropic pause_turn requires upstream continuation.".to_string(),
            }];
        }
        if self.has_tool_calls && stop_reason == IrStopReason::EndTurn {
            stop_reason = IrStopReason::ToolUse;
        }
        vec![IrEvent::Done {
            stop_reason,
            usage: (!self.usage.is_empty()).then(|| self.usage.clone()),
        }]
    }
}

/// 将统一 IR 事件编码为标准 Anthropic `/v1/messages` SSE 流。
/// 严格保证同一时刻最多打开 1 个 content block，不交错、不遗漏 `input_tokens` 与无参工具 `"{}"`，并按目录还原原始工具名。
pub struct AnthropicStreamEncoder {
    id: String,
    model: String,
    tool_catalog: ToolCatalog,
    started: bool,
    finished: bool,
    next_block_index: usize,
    active_thinking_block: Option<usize>,
    active_text_block: Option<usize>,
    active_tool: Option<(usize, usize)>,
    tool_blocks: HashMap<usize, usize>,
    closed_tool_blocks: HashSet<usize>,
    tool_sent_delta: HashSet<usize>,
    usage: IrUsage,
}

impl AnthropicStreamEncoder {
    pub fn new(default_model: String) -> Self {
        Self::with_catalog(default_model, ToolCatalog::default())
    }

    pub fn with_catalog(default_model: String, tool_catalog: ToolCatalog) -> Self {
        Self {
            id: generate_id("msg"),
            model: default_model,
            tool_catalog,
            started: false,
            finished: false,
            next_block_index: 0,
            active_thinking_block: None,
            active_text_block: None,
            active_tool: None,
            tool_blocks: HashMap::new(),
            closed_tool_blocks: HashSet::new(),
            tool_sent_delta: HashSet::new(),
            usage: IrUsage::default(),
        }
    }

    fn emit(event: &str, payload: Value) -> Vec<u8> {
        format_sse_frame(Some(event), &payload.to_string())
    }

    fn ensure_started(&mut self, out: &mut Vec<Vec<u8>>) {
        if self.started {
            return;
        }
        self.started = true;
        out.push(Self::emit(
            "message_start",
            json!({
                "type": "message_start",
                "message": {
                    "id": self.id,
                    "type": "message",
                    "role": "assistant",
                    "content": [],
                    "model": self.model,
                    "stop_reason": Value::Null,
                    "stop_sequence": Value::Null,
                    "usage": encode_anthropic_usage(&self.usage)
                }
            }),
        ));
    }

    fn close_thinking(&mut self, out: &mut Vec<Vec<u8>>) {
        if let Some(idx) = self.active_thinking_block.take() {
            out.push(Self::emit(
                "content_block_stop",
                json!({"type": "content_block_stop", "index": idx}),
            ));
        }
    }

    fn close_text(&mut self, out: &mut Vec<Vec<u8>>) {
        if let Some(idx) = self.active_text_block.take() {
            out.push(Self::emit(
                "content_block_stop",
                json!({"type": "content_block_stop", "index": idx}),
            ));
        }
    }

    fn close_tool(&mut self, ir_index: usize, out: &mut Vec<Vec<u8>>) {
        if let Some(&block_idx) = self.tool_blocks.get(&ir_index) {
            if self.closed_tool_blocks.insert(ir_index) {
                if !self.tool_sent_delta.contains(&ir_index) {
                    out.push(Self::emit(
                        "content_block_delta",
                        json!({
                            "type": "content_block_delta",
                            "index": block_idx,
                            "delta": {"type": "input_json_delta", "partial_json": "{}"}
                        }),
                    ));
                }
                out.push(Self::emit(
                    "content_block_stop",
                    json!({"type": "content_block_stop", "index": block_idx}),
                ));
            }
            if self.active_tool.is_some_and(|(ir, _)| ir == ir_index) {
                self.active_tool = None;
            }
        }
    }

    fn close_active_tool(&mut self, out: &mut Vec<Vec<u8>>) {
        if let Some((ir_idx, _)) = self.active_tool {
            self.close_tool(ir_idx, out);
        }
    }

    fn open_thinking_if_needed(&mut self, out: &mut Vec<Vec<u8>>) -> usize {
        if let Some(idx) = self.active_thinking_block {
            return idx;
        }
        self.close_text(out);
        self.close_active_tool(out);
        let idx = self.next_block_index;
        self.next_block_index += 1;
        self.active_thinking_block = Some(idx);
        out.push(Self::emit(
            "content_block_start",
            json!({
                "type": "content_block_start",
                "index": idx,
                "content_block": {"type": "thinking", "thinking": "", "signature": ""}
            }),
        ));
        idx
    }

    pub fn encode_event(&mut self, event: IrEvent) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        if self.finished {
            return out;
        }
        match event {
            IrEvent::Start { id, model, usage } => {
                if !id.is_empty() {
                    self.id = id;
                }
                if !model.is_empty() {
                    self.model = model;
                }
                if let Some(u) = usage {
                    self.usage.merge(&u);
                }
                self.ensure_started(&mut out);
            }
            IrEvent::ThinkingDelta(delta) => {
                self.ensure_started(&mut out);
                let idx = self.open_thinking_if_needed(&mut out);
                out.push(Self::emit(
                    "content_block_delta",
                    json!({
                        "type": "content_block_delta",
                        "index": idx,
                        "delta": {"type": "thinking_delta", "thinking": delta}
                    }),
                ));
            }
            IrEvent::ThinkingSignature(sig) => {
                self.ensure_started(&mut out);
                let idx = self.open_thinking_if_needed(&mut out);
                out.push(Self::emit(
                    "content_block_delta",
                    json!({
                        "type": "content_block_delta",
                        "index": idx,
                        "delta": {"type": "signature_delta", "signature": sig}
                    }),
                ));
            }
            IrEvent::ThinkingDone => {
                self.close_thinking(&mut out);
            }
            IrEvent::RedactedThinking(data) => {
                self.ensure_started(&mut out);
                self.close_thinking(&mut out);
                self.close_text(&mut out);
                self.close_active_tool(&mut out);
                let idx = self.next_block_index;
                self.next_block_index += 1;
                out.push(Self::emit(
                    "content_block_start",
                    json!({
                        "type": "content_block_start",
                        "index": idx,
                        "content_block": {"type": "redacted_thinking", "data": data}
                    }),
                ));
                out.push(Self::emit(
                    "content_block_stop",
                    json!({"type": "content_block_stop", "index": idx}),
                ));
            }
            IrEvent::ServerContent(_) | IrEvent::Citation(_) => {}
            IrEvent::TextDelta(delta) => {
                self.ensure_started(&mut out);
                let idx = match self.active_text_block {
                    Some(idx) => idx,
                    None => {
                        self.close_thinking(&mut out);
                        self.close_active_tool(&mut out);
                        let idx = self.next_block_index;
                        self.next_block_index += 1;
                        self.active_text_block = Some(idx);
                        out.push(Self::emit(
                            "content_block_start",
                            json!({
                                "type": "content_block_start",
                                "index": idx,
                                "content_block": {"type": "text", "text": ""}
                            }),
                        ));
                        idx
                    }
                };
                out.push(Self::emit(
                    "content_block_delta",
                    json!({
                        "type": "content_block_delta",
                        "index": idx,
                        "delta": {"type": "text_delta", "text": delta}
                    }),
                ));
            }
            IrEvent::ToolCallStart {
                index, id, name, ..
            } => {
                self.ensure_started(&mut out);
                self.close_thinking(&mut out);
                self.close_text(&mut out);
                self.close_active_tool(&mut out);
                let block_idx = self.next_block_index;
                self.next_block_index += 1;
                self.tool_blocks.insert(index, block_idx);
                self.active_tool = Some((index, block_idx));
                let restored_name = self.tool_catalog.restore_name(&name);
                out.push(Self::emit(
                    "content_block_start",
                    json!({
                        "type": "content_block_start",
                        "index": block_idx,
                        "content_block": {
                            "type": "tool_use",
                            "id": safe_anthropic_call_id(&id),
                            "name": restored_name,
                            "input": {}
                        }
                    }),
                ));
            }
            IrEvent::ToolCallArgsDelta { index, delta } => {
                if let Some(&block_idx) = self.tool_blocks.get(&index) {
                    if !self.closed_tool_blocks.contains(&index) {
                        self.tool_sent_delta.insert(index);
                        out.push(Self::emit(
                            "content_block_delta",
                            json!({
                                "type": "content_block_delta",
                                "index": block_idx,
                                "delta": {"type": "input_json_delta", "partial_json": delta}
                            }),
                        ));
                    }
                }
            }
            IrEvent::ToolCallDone { index } => {
                self.close_tool(index, &mut out);
            }
            IrEvent::Usage(u) => {
                self.usage.merge(&u);
            }
            IrEvent::Done { stop_reason, usage } => {
                self.ensure_started(&mut out);
                if let Some(u) = usage {
                    self.usage.merge(&u);
                }
                self.close_thinking(&mut out);
                self.close_text(&mut out);
                let mut open_tools = self
                    .tool_blocks
                    .iter()
                    .filter(|(ir_idx, _)| !self.closed_tool_blocks.contains(ir_idx))
                    .map(|(&ir_idx, &block_idx)| (block_idx, ir_idx))
                    .collect::<Vec<_>>();
                open_tools.sort_unstable_by_key(|(block_idx, _)| *block_idx);
                for (_, ir_idx) in open_tools {
                    self.close_tool(ir_idx, &mut out);
                }
                self.finished = true;
                out.push(Self::emit(
                    "message_delta",
                    json!({
                        "type": "message_delta",
                        "delta": {
                            "stop_reason": encode_stop_reason(&stop_reason),
                            "stop_sequence": Value::Null
                        },
                        "usage": encode_anthropic_usage(&self.usage)
                    }),
                ));
                out.push(Self::emit("message_stop", json!({"type": "message_stop"})));
            }
            IrEvent::Error { code, message } => {
                self.finished = true;
                out.push(Self::emit(
                    "error",
                    json!({
                        "type": "error",
                        "error": {
                            "type": code.unwrap_or_else(|| "api_error".to_string()),
                            "message": message
                        }
                    }),
                ));
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_anthropic_thinking_block_extracts_text_signature_and_defaults() {
        assert_eq!(
            decode_anthropic_thinking_block(&json!({
                "type": "thinking",
                "thinking": "step by step",
                "signature": "sig-123"
            })),
            IrPart::Thinking {
                text: "step by step".to_string(),
                signature: Some("sig-123".to_string()),
                redacted_data: None,
                sealed_responses_content: None,
            }
        );

        assert_eq!(
            decode_anthropic_thinking_block(&json!({
                "type": "thinking",
                "thinking": 42,
                "signature": null
            })),
            IrPart::Thinking {
                text: String::new(),
                signature: None,
                redacted_data: None,
                sealed_responses_content: None,
            }
        );
    }

    #[test]
    fn decode_anthropic_tool_use_block_restores_id_and_defaults_missing_input() {
        let encoded_id = safe_anthropic_call_id("call:alpha/1");
        assert_eq!(
            decode_anthropic_tool_use_block(&json!({
                "type": "tool_use",
                "id": encoded_id,
                "name": "read_file",
                "input": {"path": "README.md"}
            })),
            IrPart::ToolCall {
                id: "call:alpha/1".to_string(),
                name: "read_file".to_string(),
                arguments: r#"{"path":"README.md"}"#.to_string(),
                thought_signature: None,
            }
        );

        assert_eq!(
            decode_anthropic_tool_use_block(&json!({"type": "tool_use"})),
            IrPart::ToolCall {
                id: String::new(),
                name: String::new(),
                arguments: "{}".to_string(),
                thought_signature: None,
            }
        );

        // decode_response 中 has_tool_use 仍将 stop_reason=end_turn 升级为 ToolUse。
        let resp = decode_response(&json!({
            "id": "msg_1",
            "model": "claude-sonnet-4-6",
            "stop_reason": "end_turn",
            "content": [
                {"type": "tool_use", "id": "toolu_1", "name": "ping", "input": {"k": 1}}
            ]
        }))
        .expect("decode_response should succeed");
        assert_eq!(resp.stop_reason, IrStopReason::ToolUse);
        assert_eq!(resp.parts.len(), 1);
    }

    #[test]
    fn is_anthropic_tool_use_block_matches_exact_tool_use_type() {
        assert!(is_anthropic_tool_use_block(&json!({
            "type": "tool_use",
            "id": "toolu_1"
        })));
        assert!(!is_anthropic_tool_use_block(&json!({
            "type": "tool_result",
            "tool_use_id": "toolu_1"
        })));
        assert!(!is_anthropic_tool_use_block(&json!({
            "type": "text",
            "text": "hello"
        })));
        assert!(!is_anthropic_tool_use_block(&json!({"type": 123})));
        assert!(!is_anthropic_tool_use_block(&json!({})));
    }
}
