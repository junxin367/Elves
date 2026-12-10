//! OpenAI Chat Completions 协议与统一 IR 之间的双向编解码（含流式 SSE 与非流式 JSON）。
//!
//! 关键边界保证：
//! - 工具结果中含图片/文档时不在 `role: "tool"` 塞 base64 文本，而是附在紧随的 `role: "user"` 消息中；
//! - 对话中途出现的 `system`/`developer` 转为 `<system-reminder>` 的 `user` 消息，避免 DeepSeek/GLM/vLLM 报 400；
//! - 完整支持 `allowed_tools`、`web_search` MCP 兜底/剥离与悬空 `tool_choice` 清理、各模型家族思考方言与 OpenAI 推理模型 sampling 剥离；
//! - `ChatStreamDecoder` 串行化并发/交错多工具流、等待分片工具名完整再发 `ToolCallStart`、支持 `index == 0` 选择、`<think>` 内联拆分、`reasoning_details` 与 `refusal`，并在异常断流时报错。

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Map, Value, json};

use crate::gateway::ir::{
    ChatReasoningStyle, DocumentSource, ImageSource, IrEvent, IrMessage, IrPart, IrRequest,
    IrResponse, IrResponseFormat, IrRole, IrStopReason, IrSystemBlock, IrTool, IrToolChoice,
    IrToolResultContent, IrUsage, ProtocolCodecContext, ToolCatalog,
    clamp_reasoning_effort_for_model, format_sse_frame, generate_id, infer_chat_reasoning_style,
    is_deepseek_model, is_glm_model, is_kimi_model, is_mimo_model, is_minimax_model,
    is_openai_reasoning_model, is_openai_responses_family, is_qwen_model,
    lookup_gemini_thought_signature, normalize_tool_arguments_json,
    remember_gemini_thought_signature, safe_openai_call_id, supports_chat_reasoning_effort,
};
use crate::protocol_proxy::UpstreamResponseProtocol;

/// 解码 OpenAI Chat Completions 请求 JSON 到统一 IR。
pub fn decode_request(body: &Value) -> anyhow::Result<IrRequest> {
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let mut system_blocks = Vec::new();
    let mut messages = Vec::new();
    let mut has_assistant_turn = false;

    if let Some(raw_messages) = body.get("messages").and_then(Value::as_array) {
        for raw in raw_messages {
            let role_str = raw.get("role").and_then(Value::as_str).unwrap_or("user");
            match role_str {
                "system" | "developer" => {
                    let text = extract_text_from_content(raw.get("content"));
                    if !text.trim().is_empty() {
                        if !has_assistant_turn {
                            system_blocks.push(IrSystemBlock {
                                text,
                                cache_control: None,
                            });
                        } else {
                            messages.push(IrMessage {
                                role: if role_str == "developer" {
                                    IrRole::Developer
                                } else {
                                    IrRole::System
                                },
                                parts: vec![IrPart::Text {
                                    text,
                                    cache_control: None,
                                }],
                            });
                        }
                    }
                }
                "tool" => {
                    has_assistant_turn = true;
                    let tool_call_id = raw
                        .get("tool_call_id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let name = raw
                        .get("name")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let content = decode_tool_content(raw.get("content"));
                    messages.push(IrMessage {
                        role: IrRole::Tool,
                        parts: vec![IrPart::ToolResult {
                            tool_call_id,
                            name,
                            content,
                            is_error: false,
                            cache_control: None,
                        }],
                    });
                }
                "assistant" => {
                    has_assistant_turn = true;
                    let mut parts = Vec::new();
                    if let Some(reasoning) = extract_chat_reasoning_text(raw) {
                        parts.push(IrPart::Thinking {
                            text: reasoning,
                            signature: None,
                            redacted_data: None,
                            sealed_responses_content: None,
                        });
                    }
                    parts.extend(decode_content_parts(raw.get("content")));
                    if let Some(tool_calls) = raw.get("tool_calls").and_then(Value::as_array) {
                        for tc in tool_calls {
                            let id = tc
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let name = tc
                                .pointer("/function/name")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let arguments = match tc.pointer("/function/arguments") {
                                Some(Value::String(s)) => s.clone(),
                                Some(other) => other.to_string(),
                                None => "{}".to_string(),
                            };
                            let thought_sig = tc
                                .pointer("/extra_content/google/thought_signature")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(ToOwned::to_owned)
                                .or_else(|| lookup_gemini_thought_signature(&id));
                            parts.push(IrPart::ToolCall {
                                id,
                                name,
                                arguments,
                                thought_signature: thought_sig,
                            });
                        }
                    }
                    if !parts.is_empty() {
                        messages.push(IrMessage {
                            role: IrRole::Assistant,
                            parts,
                        });
                    }
                }
                _ => {
                    let parts = decode_content_parts(raw.get("content"));
                    if !parts.is_empty() {
                        messages.push(IrMessage {
                            role: IrRole::User,
                            parts,
                        });
                    }
                }
            }
        }
    }

    let mut tools = Vec::new();
    if let Some(raw_tools) = body.get("tools").and_then(Value::as_array) {
        for raw in raw_tools {
            let func = raw.get("function").unwrap_or(raw);
            let name = func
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
                description: func
                    .get("description")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                parameters: func
                    .get("parameters")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                strict: func.get("strict").and_then(Value::as_bool),
                tool_type: "function".to_string(),
                raw: None,
                cache_control: None,
            });
        }
    }

    let tool_choice = body.get("tool_choice").and_then(|tc| match tc {
        Value::String(s) => match s.as_str() {
            "auto" => Some(IrToolChoice::Auto),
            "none" => Some(IrToolChoice::None),
            "required" => Some(IrToolChoice::Required),
            _ => None,
        },
        Value::Object(map) => {
            let kind = map.get("type").and_then(Value::as_str).unwrap_or_default();
            match kind {
                "auto" => return Some(IrToolChoice::Auto),
                "none" => return Some(IrToolChoice::None),
                "required" => return Some(IrToolChoice::Required),
                "allowed_tools" => {
                    let inner = map.get("allowed_tools").unwrap_or(tc);
                    let required = inner.get("mode").and_then(Value::as_str) == Some("required");
                    let list: Vec<String> = inner
                        .get("tools")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|t| {
                                    t.pointer("/function/name")
                                        .or_else(|| t.get("name"))
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if !list.is_empty() {
                        return Some(IrToolChoice::AllowedTools {
                            required,
                            tools: list,
                        });
                    }
                    return None;
                }
                _ => {}
            }
            map.get("function")
                .and_then(|f| f.get("name"))
                .or_else(|| map.get("name"))
                .and_then(Value::as_str)
                .map(|n| IrToolChoice::Tool(n.to_string()))
        }
        _ => None,
    });

    let stop_sequences = match body.get("stop") {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(ToOwned::to_owned)
            .collect(),
        _ => Vec::new(),
    };

    let response_format = body
        .get("response_format")
        .and_then(decode_chat_response_format);

    let reasoning_effort = body
        .get("reasoning_effort")
        .or_else(|| body.pointer("/reasoning/effort"))
        .or_else(|| body.get("reasoning").filter(|v| v.is_string()))
        .or_else(|| body.get("model_reasoning_effort"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            // 反向识别 Chat 特殊模型思考开关方言（Kimi/GLM `thinking`、Qwen `enable_thinking`、MiniMax `reasoning_split`）。
            let thinking_type = body.pointer("/thinking/type").and_then(Value::as_str);
            if thinking_type == Some("disabled")
                || body.get("enable_thinking").and_then(Value::as_bool) == Some(false)
                || body.get("reasoning_split").and_then(Value::as_bool) == Some(false)
            {
                Some("none".to_string())
            } else if thinking_type == Some("enabled")
                || body.get("enable_thinking").and_then(Value::as_bool) == Some(true)
                || body.get("reasoning_split").and_then(Value::as_bool) == Some(true)
            {
                Some("high".to_string())
            } else {
                None
            }
        });

    let mut req = IrRequest {
        model,
        system_blocks,
        messages,
        tools,
        tool_choice,
        parallel_tool_calls: body.get("parallel_tool_calls").and_then(Value::as_bool),
        max_output_tokens: body
            .get("max_completion_tokens")
            .or_else(|| body.get("max_tokens"))
            .and_then(Value::as_u64),
        temperature: body.get("temperature").and_then(Value::as_f64),
        top_p: body.get("top_p").and_then(Value::as_f64),
        stop_sequences,
        reasoning_effort,
        thinking_budget_tokens: None,
        default_thinking_when_unspecified: false,
        stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
        service_tier: body
            .get("service_tier")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        prompt_cache_key: body
            .get("prompt_cache_key")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        response_format,
        web_search_discovery_attempted: false,
        custom_call_item_ids: HashMap::new(),
        tool_catalog: ToolCatalog::default(),
    };
    req.finalize_tool_catalog();
    Ok(req)
}

fn decode_chat_response_format(val: &Value) -> Option<IrResponseFormat> {
    let kind = val.get("type").and_then(Value::as_str)?;
    match kind {
        "text" => Some(IrResponseFormat::Text),
        "json_object" => Some(IrResponseFormat::JsonObject),
        "json_schema" => {
            let inner = val.get("json_schema").unwrap_or(val);
            let name = inner
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("response")
                .to_string();
            let description = inner
                .get("description")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let schema = inner
                .get("schema")
                .cloned()
                .unwrap_or_else(|| json!({"type": "object"}));
            let strict = inner.get("strict").and_then(Value::as_bool);
            Some(IrResponseFormat::JsonSchema {
                name,
                description,
                schema,
                strict,
            })
        }
        _ => None,
    }
}

fn encode_chat_response_format(fmt: &IrResponseFormat) -> Value {
    match fmt {
        IrResponseFormat::Text => json!({"type": "text"}),
        IrResponseFormat::JsonObject => json!({"type": "json_object"}),
        IrResponseFormat::JsonSchema {
            name,
            description,
            schema,
            strict,
        } => {
            let mut inner = Map::new();
            inner.insert("name".into(), json!(name));
            if let Some(desc) = description {
                inner.insert("description".into(), json!(desc));
            }
            inner.insert("schema".into(), schema.clone());
            if let Some(s) = strict {
                inner.insert("strict".into(), json!(s));
            }
            json!({
                "type": "json_schema",
                "json_schema": Value::Object(inner)
            })
        }
    }
}

fn extract_text_from_content(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|i| i.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn decode_chat_file_block(item: &Value) -> Option<(DocumentSource, Option<String>)> {
    let file_obj = item.get("file").unwrap_or(item);
    let filename = file_obj
        .get("filename")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    if let Some(data) = file_obj
        .get("file_data")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some((
            DocumentSource::from_url_or_data_uri(data, "application/pdf"),
            filename,
        ));
    }
    file_obj
        .get("file_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|u| (DocumentSource::Url(u.to_string()), filename))
}

fn encode_chat_file_block(source: &DocumentSource, filename: Option<&str>) -> Value {
    let mut f = Map::new();
    if let Some(name) = filename.filter(|s| !s.is_empty()) {
        f.insert("filename".into(), json!(name));
    }
    match source {
        DocumentSource::Base64 { media_type, data } => {
            f.insert(
                "file_data".into(),
                json!(format!("data:{media_type};base64,{data}")),
            );
        }
        DocumentSource::Url(url) => {
            f.insert("file_url".into(), json!(url));
        }
    }
    json!({"type": "file", "file": Value::Object(f)})
}

fn decode_content_parts(content: Option<&Value>) -> Vec<IrPart> {
    let mut parts = Vec::new();
    match content {
        Some(Value::String(s)) => {
            if !s.is_empty() {
                parts.push(IrPart::Text {
                    text: s.clone(),
                    cache_control: None,
                });
            }
        }
        Some(Value::Array(items)) => {
            for item in items {
                match item.get("type").and_then(Value::as_str).unwrap_or("text") {
                    "text" => {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            parts.push(IrPart::Text {
                                text: t.to_string(),
                                cache_control: None,
                            });
                        }
                    }
                    "image_url" => {
                        let url = item.get("image_url").and_then(|v| {
                            v.as_str().or_else(|| v.get("url").and_then(Value::as_str))
                        });
                        if let Some(url) = url {
                            parts.push(IrPart::Image {
                                source: ImageSource::from_url_or_data_uri(url),
                                cache_control: None,
                            });
                        }
                    }
                    "file" | "input_file" => {
                        if let Some((source, filename)) = decode_chat_file_block(item) {
                            parts.push(IrPart::Document {
                                source,
                                filename,
                                cache_control: None,
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    parts
}

fn decode_tool_content(content: Option<&Value>) -> Vec<IrToolResultContent> {
    match content {
        Some(Value::String(s)) => vec![IrToolResultContent::Text(s.clone())],
        Some(Value::Array(items)) => {
            let mut out = Vec::new();
            for item in items {
                match item.get("type").and_then(Value::as_str).unwrap_or("text") {
                    "text" => {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            out.push(IrToolResultContent::Text(t.to_string()));
                        }
                    }
                    "image_url" => {
                        if let Some(url) = item.get("image_url").and_then(|v| {
                            v.as_str().or_else(|| v.get("url").and_then(Value::as_str))
                        }) {
                            out.push(IrToolResultContent::Image(
                                ImageSource::from_url_or_data_uri(url),
                            ));
                        }
                    }
                    "file" | "input_file" => {
                        if let Some((source, filename)) = decode_chat_file_block(item) {
                            out.push(IrToolResultContent::Document { source, filename });
                        }
                    }
                    _ => out.push(IrToolResultContent::Text(item.to_string())),
                }
            }
            if out.is_empty() {
                out.push(IrToolResultContent::Text(String::new()));
            }
            out
        }
        Some(other) => vec![IrToolResultContent::Text(other.to_string())],
        None => vec![IrToolResultContent::Text(String::new())],
    }
}

/// 将统一 IR 编码为 OpenAI Chat Completions 请求 JSON。
pub fn encode_request(req: &IrRequest) -> Value {
    let mut obj = Map::new();
    obj.insert("model".into(), json!(req.model));
    obj.insert("stream".into(), json!(req.stream));
    if req.stream {
        obj.insert("stream_options".into(), json!({"include_usage": true}));
    }

    let mut raw_messages = Vec::new();
    if let Some(system_text) = req.joined_system_text() {
        raw_messages.push(json!({"role": "system", "content": system_text}));
    }

    let mut pending_tool_attachments: Vec<Value> = Vec::new();
    let preserve_reasoning = is_deepseek_model(&req.model)
        || is_kimi_model(&req.model)
        || is_glm_model(&req.model)
        || is_qwen_model(&req.model)
        || is_minimax_model(&req.model)
        || is_mimo_model(&req.model);

    for msg in &req.messages {
        match msg.role {
            IrRole::System | IrRole::Developer => {
                flush_user_blocks(&mut raw_messages, &mut pending_tool_attachments);
                let text = msg
                    .parts
                    .iter()
                    .filter_map(|p| match p {
                        IrPart::Text { text, .. } if !text.trim().is_empty() => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                if !text.is_empty() {
                    // 严格 Chat 上游（DeepSeek/GLM/vLLM）拒绝对话中途出现 `role: "system"`，统一包装为 user `<system-reminder>`。
                    raw_messages.push(json!({
                        "role": "user",
                        "content": format!("<system-reminder>\n{text}\n</system-reminder>")
                    }));
                }
            }
            IrRole::User => {
                let mut content_blocks = std::mem::take(&mut pending_tool_attachments);
                for part in &msg.parts {
                    if let IrPart::ToolResult {
                        tool_call_id,
                        name,
                        content,
                        ..
                    } = part
                    {
                        let (tool_msg, attachments) =
                            encode_tool_message(tool_call_id, name.as_deref(), content);
                        raw_messages.push(tool_msg);
                        content_blocks.extend(attachments);
                    }
                }
                for part in &msg.parts {
                    match part {
                        IrPart::Text { text, .. } => {
                            if !text.is_empty() {
                                content_blocks.push(json!({"type": "text", "text": text}));
                            }
                        }
                        IrPart::Image { source, .. } => {
                            content_blocks.push(json!({
                                "type": "image_url",
                                "image_url": {"url": source.to_data_uri_or_url()}
                            }));
                        }
                        IrPart::Document {
                            source, filename, ..
                        } => {
                            content_blocks
                                .push(encode_chat_file_block(source, filename.as_deref()));
                        }
                        _ => {}
                    }
                }
                flush_user_blocks(&mut raw_messages, &mut content_blocks);
            }
            IrRole::Assistant => {
                flush_user_blocks(&mut raw_messages, &mut pending_tool_attachments);
                let mut text_buf = String::new();
                let mut reasoning_buf = String::new();
                let mut tool_calls = Vec::new();
                for part in &msg.parts {
                    match part {
                        IrPart::Text { text, .. } => {
                            text_buf.push_str(text);
                        }
                        IrPart::Thinking { text, .. } => {
                            if !text.is_empty() {
                                if !reasoning_buf.is_empty() {
                                    reasoning_buf.push('\n');
                                }
                                reasoning_buf.push_str(text);
                            }
                        }
                        IrPart::ToolCall {
                            id,
                            name,
                            arguments,
                            thought_signature,
                        } => {
                            let safe_id = safe_openai_call_id(id);
                            let (rewritten_name, rewritten_args) = req
                                .tool_catalog
                                .rewrite_history_tool_call_for_function_protocol(
                                    id,
                                    name,
                                    arguments,
                                    req.custom_call_item_ids.get(id).map(String::as_str),
                                );
                            let normalized_args = normalize_tool_arguments_json(&rewritten_args);
                            let mut tc = json!({
                                "id": safe_id,
                                "type": "function",
                                "function": {
                                    "name": rewritten_name,
                                    "arguments": normalized_args
                                }
                            });
                            if let Some(sig) =
                                thought_signature.as_deref().filter(|s| !s.is_empty())
                            {
                                tc["extra_content"] = json!({
                                    "google": { "thought_signature": sig }
                                });
                            }
                            tool_calls.push(tc);
                        }
                        _ => {}
                    }
                }
                if text_buf.is_empty() && tool_calls.is_empty() {
                    continue;
                }
                let mut assistant = Map::new();
                assistant.insert("role".into(), json!("assistant"));
                if !text_buf.is_empty() {
                    assistant.insert("content".into(), json!(text_buf));
                } else {
                    assistant.insert("content".into(), Value::Null);
                }
                if !reasoning_buf.is_empty() && (preserve_reasoning || !tool_calls.is_empty()) {
                    assistant.insert("reasoning_content".into(), json!(reasoning_buf));
                }
                if !tool_calls.is_empty() {
                    assistant.insert("tool_calls".into(), Value::Array(tool_calls));
                }
                raw_messages.push(Value::Object(assistant));
            }
            IrRole::Tool => {
                for part in &msg.parts {
                    if let IrPart::ToolResult {
                        tool_call_id,
                        name,
                        content,
                        ..
                    } = part
                    {
                        let (tool_msg, attachments) =
                            encode_tool_message(tool_call_id, name.as_deref(), content);
                        raw_messages.push(tool_msg);
                        pending_tool_attachments.extend(attachments);
                    }
                }
            }
        }
    }
    flush_user_blocks(&mut raw_messages, &mut pending_tool_attachments);

    let messages = pair_chat_tool_messages(raw_messages);
    obj.insert("messages".into(), Value::Array(messages));

    // Chat 路径 `web_search` 兜底：有 MCP 搜索工具或 `tool_search` 时保留并由响应侧改写，否则剥离防死循环。
    let include_client_web_search = req.tool_catalog.can_execute_client_web_search();
    let mut emitted_names: HashSet<String> = HashSet::new();
    let mut fn_tools = Vec::new();

    for t in &req.tools {
        if t.is_web_search() {
            if include_client_web_search && emitted_names.insert(t.name.clone()) {
                let mut f = Map::new();
                f.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    f.insert("description".into(), json!(desc));
                }
                f.insert("parameters".into(), t.parameters.clone());
                fn_tools.push(json!({"type": "function", "function": Value::Object(f)}));
            }
            continue;
        }
        if !t.is_callable_function() {
            continue;
        }
        // `apply_patch` 展开为 5 个结构化动作函数，其余 custom/内置代理工具包装单参数 `input` schema。
        for expanded in req.tool_catalog.expand_tool_for_function_protocol(t) {
            if !emitted_names.insert(expanded.name.clone()) {
                continue;
            }
            let mut f = Map::new();
            f.insert("name".into(), json!(expanded.name));
            if let Some(desc) = &expanded.description {
                f.insert("description".into(), json!(desc));
            }
            f.insert("parameters".into(), expanded.parameters.clone());
            if let Some(strict) = expanded.strict {
                f.insert("strict".into(), json!(strict));
            }
            fn_tools.push(json!({"type": "function", "function": Value::Object(f)}));
        }
    }

    if !fn_tools.is_empty() {
        obj.insert("tools".into(), Value::Array(fn_tools));
        if let Some(choice) = &req.tool_choice {
            let maybe_val = match choice {
                IrToolChoice::Auto => Some(json!("auto")),
                IrToolChoice::None => Some(json!("none")),
                IrToolChoice::Required => Some(json!("required")),
                IrToolChoice::Tool(name) => {
                    let target = req
                        .tool_catalog
                        .resolve_tool_choice_name_for_function_protocol(name);
                    emitted_names
                        .contains(&target)
                        .then(|| json!({"type": "function", "function": {"name": target}}))
                }
                IrToolChoice::AllowedTools { required, tools } => {
                    let expanded = req
                        .tool_catalog
                        .expand_allowed_tools_for_function_protocol(tools);
                    let allowed: Vec<Value> = expanded
                        .into_iter()
                        .filter(|n| emitted_names.contains(n))
                        .map(|n| json!({"type": "function", "function": {"name": n}}))
                        .collect();
                    (!allowed.is_empty()).then(|| {
                        json!({
                            "type": "allowed_tools",
                            "allowed_tools": {
                                "mode": if *required { "required" } else { "auto" },
                                "tools": allowed
                            }
                        })
                    })
                }
            };
            if let Some(val) = maybe_val {
                obj.insert("tool_choice".into(), val);
            }
        }
        if let Some(parallel) = req.parallel_tool_calls {
            obj.insert("parallel_tool_calls".into(), json!(parallel));
        }
    }

    if let Some(max_tokens) = req.max_output_tokens {
        if is_openai_responses_family(&req.model) {
            obj.insert("max_completion_tokens".into(), json!(max_tokens));
        } else {
            obj.insert("max_tokens".into(), json!(max_tokens));
        }
    }

    // OpenAI 推理模型（o 系列 / gpt-5+ / codex）走 Chat Completions 时同样剥离 temperature / top_p，避免 400。
    if !is_openai_reasoning_model(&req.model) {
        if let Some(temp) = req.temperature {
            obj.insert("temperature".into(), json!(temp));
        }
        if let Some(top_p) = req.top_p {
            obj.insert("top_p".into(), json!(top_p));
        }
    }
    if !req.stop_sequences.is_empty() {
        obj.insert("stop".into(), json!(req.stop_sequences));
    }

    apply_chat_reasoning_dialect(&mut obj, &req.model, req.reasoning_effort.as_deref());

    if let Some(format) = &req.response_format {
        obj.insert(
            "response_format".into(),
            encode_chat_response_format(format),
        );
    }

    Value::Object(obj)
}

/// 按目标模型家族写入对应 Chat Completions 思考参数方言（恢复旧版全家族映射并补齐显式关闭开关）：
/// - Kimi / GLM / Zhipu / Z.ai / Mimo：`thinking: {"type": "enabled" | "disabled"}`，其中 Kimi 保留 `xhigh`/`max`，GLM `xhigh -> max`；
/// - DeepSeek：`reasoning_effort`（`xhigh -> max`，不写多余字段）；
/// - Qwen / QwQ / DashScope / Bailian / SiliconFlow：`enable_thinking: true | false`（不误发 `reasoning_effort`）；
/// - MiniMax：`reasoning_split: true | false`（不误发 `reasoning_effort`）；
/// - OpenRouter：`reasoning: {"effort": ... | "none"}`（`max -> xhigh`）；
/// - StepFun / SWE / Claude / GPT / Grok / Gemini：按各自能力表发送 `reasoning_effort`。
fn apply_chat_reasoning_dialect(obj: &mut Map<String, Value>, model: &str, effort: Option<&str>) {
    let Some(raw) = effort.map(str::trim).filter(|e| !e.is_empty()) else {
        return;
    };
    let style = infer_chat_reasoning_style(model);
    let lower = raw.to_ascii_lowercase();
    let disabled = matches!(lower.as_str(), "none" | "off" | "disabled");

    match style {
        ChatReasoningStyle::Thinking => {
            obj.insert(
                "thinking".into(),
                json!({"type": if disabled { "disabled" } else { "enabled" }}),
            );
        }
        ChatReasoningStyle::EnableThinking => {
            obj.insert("enable_thinking".into(), json!(!disabled));
        }
        ChatReasoningStyle::ReasoningSplit => {
            obj.insert("reasoning_split".into(), json!(!disabled));
        }
        _ => {}
    }

    if disabled {
        if style == ChatReasoningStyle::OpenRouter {
            obj.insert("reasoning".into(), json!({"effort": "none"}));
        }
        return;
    }

    let clamped =
        clamp_reasoning_effort_for_model(model, raw, UpstreamResponseProtocol::ChatCompletions);
    match style {
        ChatReasoningStyle::OpenRouter => {
            let mapped = if clamped == "max" {
                "xhigh"
            } else {
                clamped.as_str()
            };
            obj.insert("reasoning".into(), json!({"effort": mapped}));
        }
        ChatReasoningStyle::DeepSeek
        | ChatReasoningStyle::LowHigh
        | ChatReasoningStyle::Thinking
        | ChatReasoningStyle::Default
            if supports_chat_reasoning_effort(model) =>
        {
            obj.insert("reasoning_effort".into(), json!(clamped));
        }
        _ => {}
    }
}

/// 保证 `assistant(tool_calls)` 之后紧跟匹配的 `role: "tool"` 集合（缺失补中断占位，孤立降级为 user 文本）。
fn pair_chat_tool_messages(raw: Vec<Value>) -> Vec<Value> {
    let mut out = Vec::with_capacity(raw.len());
    let mut idx = 0;

    while idx < raw.len() {
        let msg = &raw[idx];
        let role = msg.get("role").and_then(Value::as_str).unwrap_or_default();
        if role == "assistant" {
            let expected_ids: Vec<String> = msg
                .get("tool_calls")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|tc| {
                            tc.get("id").and_then(Value::as_str).map(ToOwned::to_owned)
                        })
                        .collect()
                })
                .unwrap_or_default();
            out.push(msg.clone());
            idx += 1;

            if !expected_ids.is_empty() {
                let mut found: HashMap<String, Value> = HashMap::new();
                while idx < raw.len()
                    && raw[idx].get("role").and_then(Value::as_str) == Some("tool")
                {
                    let tid = raw[idx]
                        .get("tool_call_id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    found.entry(tid).or_insert_with(|| raw[idx].clone());
                    idx += 1;
                }
                for expected_id in expected_ids {
                    if let Some(matched) = found.remove(&expected_id) {
                        out.push(matched);
                    } else {
                        out.push(json!({
                            "role": "tool",
                            "tool_call_id": expected_id,
                            "content": "Tool call was interrupted."
                        }));
                    }
                }
            }
            continue;
        }

        if role == "tool" {
            let call_id = msg
                .get("tool_call_id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let text = msg
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !text.trim().is_empty() {
                let downgraded = if call_id.is_empty() {
                    text.to_string()
                } else {
                    format!("Function call output ({call_id}): {text}")
                };
                out.push(json!({"role": "user", "content": downgraded}));
            }
            idx += 1;
            continue;
        }

        out.push(msg.clone());
        idx += 1;
    }

    out
}

fn flush_user_blocks(messages: &mut Vec<Value>, blocks: &mut Vec<Value>) {
    if blocks.is_empty() {
        return;
    }
    let taken = std::mem::take(blocks);
    let only_text = taken
        .iter()
        .all(|b| b.get("type").and_then(Value::as_str) == Some("text"));
    if only_text && taken.len() == 1 {
        messages.push(json!({
            "role": "user",
            "content": taken[0]["text"].as_str().unwrap_or_default()
        }));
    } else {
        messages.push(json!({"role": "user", "content": taken}));
    }
}

/// 编码 `role: "tool"` 消息；工具返回的图片/文档抽离到紧随的 user 消息，避免在 tool 文本塞百万字符 base64。
fn encode_tool_message(
    tool_call_id: &str,
    name: Option<&str>,
    content: &[IrToolResultContent],
) -> (Value, Vec<Value>) {
    let mut text_parts = Vec::new();
    let mut attachments = Vec::new();
    for c in content {
        match c {
            IrToolResultContent::Text(t) => text_parts.push(t.clone()),
            IrToolResultContent::Image(src) => {
                text_parts.push(
                    "[The tool returned an image; it follows in the next message.]".to_string(),
                );
                attachments.push(json!({
                    "type": "image_url",
                    "image_url": {"url": src.to_data_uri_or_url()}
                }));
            }
            IrToolResultContent::Document { source, filename } => {
                text_parts.push(
                    "[The tool returned a document; it follows in the next message.]".to_string(),
                );
                attachments.push(encode_chat_file_block(source, filename.as_deref()));
            }
        }
    }
    let text = text_parts.join("\n");
    let mut obj = Map::new();
    obj.insert("role".into(), json!("tool"));
    obj.insert(
        "tool_call_id".into(),
        json!(safe_openai_call_id(tool_call_id)),
    );
    if let Some(name) = name.filter(|n| !n.is_empty()) {
        obj.insert("name".into(), json!(name));
    }
    obj.insert("content".into(), json!(text));
    (Value::Object(obj), attachments)
}

fn select_primary_choice(value: &Value) -> Option<&Value> {
    let arr = value.get("choices").and_then(Value::as_array)?;
    arr.iter()
        .find(|c| c.get("index").and_then(Value::as_u64) == Some(0))
        .or_else(|| arr.first())
}

fn extract_chat_reasoning_text(obj: &Value) -> Option<String> {
    if let Some(s) = obj
        .get("reasoning_content")
        .or_else(|| obj.get("reasoning"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Some(s.to_string());
    }
    // OpenRouter / xAI / DeepSeek 兼容的 `reasoning_details` 数组提取。
    if let Some(details) = obj.get("reasoning_details").and_then(Value::as_array) {
        let mut out = String::new();
        for item in details {
            if let Some(t) = item
                .get("text")
                .or_else(|| item.get("summary"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(t);
            }
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    None
}

/// 拆分非流式正文中的 `<think>...</think>` 内联思考块。
fn split_inline_think_blocks(content: &str) -> (Option<String>, String) {
    let Some(start) = content.find("<think>") else {
        return (None, content.to_string());
    };
    let after_open = &content[start + "<think>".len()..];
    let Some(end_rel) = after_open.find("</think>") else {
        return (None, content.to_string());
    };
    let think_text = after_open[..end_rel].trim().to_string();
    let mut visible = String::new();
    visible.push_str(content[..start].trim_end());
    let tail = after_open[end_rel + "</think>".len()..].trim_start();
    if !visible.is_empty() && !tail.is_empty() {
        visible.push('\n');
    }
    visible.push_str(tail);
    ((!think_text.is_empty()).then_some(think_text), visible)
}

/// 解码非流式 Chat Completions 响应到统一 IR。
pub fn decode_response(value: &Value) -> anyhow::Result<IrResponse> {
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| generate_id("chatcmpl"));
    let model = value
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let mut parts = Vec::new();
    let mut has_tool_call = false;
    let choice = select_primary_choice(value);

    if let Some(message) = choice.and_then(|c| c.get("message")) {
        let mut has_explicit_reasoning = false;
        if let Some(reasoning) = extract_chat_reasoning_text(message) {
            has_explicit_reasoning = true;
            parts.push(IrPart::Thinking {
                text: reasoning,
                signature: None,
                redacted_data: None,
                sealed_responses_content: None,
            });
        }
        if let Some(content) = message.get("content").and_then(Value::as_str) {
            if !content.is_empty() {
                if !has_explicit_reasoning {
                    let (inline_think, visible) = split_inline_think_blocks(content);
                    if let Some(t) = inline_think {
                        parts.push(IrPart::Thinking {
                            text: t,
                            signature: None,
                            redacted_data: None,
                            sealed_responses_content: None,
                        });
                    }
                    if !visible.is_empty() {
                        parts.push(IrPart::Text {
                            text: visible,
                            cache_control: None,
                        });
                    }
                } else {
                    parts.push(IrPart::Text {
                        text: content.to_string(),
                        cache_control: None,
                    });
                }
            }
        }
        if let Some(refusal) = message
            .get("refusal")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            parts.push(IrPart::Text {
                text: refusal.to_string(),
                cache_control: None,
            });
        }
        if let Some(tool_calls) = message.get("tool_calls").and_then(Value::as_array) {
            for tc in tool_calls {
                has_tool_call = true;
                let tc_id = tc
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| generate_id("call"));
                let name = tc
                    .pointer("/function/name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let arguments = match tc.pointer("/function/arguments") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => "{}".to_string(),
                };
                let thought_sig = tc
                    .pointer("/extra_content/google/thought_signature")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                if let Some(sig) = thought_sig.as_deref() {
                    remember_gemini_thought_signature(&tc_id, sig);
                }
                parts.push(IrPart::ToolCall {
                    id: tc_id,
                    name,
                    arguments,
                    thought_signature: thought_sig,
                });
            }
        }
    }

    let finish_reason = choice
        .and_then(|c| c.get("finish_reason"))
        .and_then(Value::as_str)
        .unwrap_or("stop");
    let mut stop_reason = decode_finish_reason(finish_reason);
    if has_tool_call && stop_reason == IrStopReason::EndTurn {
        stop_reason = IrStopReason::ToolUse;
    }
    let usage = decode_chat_usage(value.get("usage"));

    Ok(IrResponse {
        id,
        model,
        parts,
        stop_reason,
        usage,
    })
}

/// 将统一 IR 响应编码为非流式 OpenAI Chat Completions JSON。
pub fn encode_response(resp: &IrResponse) -> Value {
    encode_response_with_context(resp, &ProtocolCodecContext::default())
}

pub fn encode_response_with_context(resp: &IrResponse, ctx: &ProtocolCodecContext) -> Value {
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut tool_calls = Vec::new();

    for part in &resp.parts {
        match part {
            IrPart::Thinking { text: t, .. } => reasoning.push_str(t),
            IrPart::Text { text: t, .. } => text.push_str(t),
            IrPart::ToolCall {
                id,
                name,
                arguments,
                thought_signature,
            } => {
                let mut tc = json!({
                    "id": safe_openai_call_id(id),
                    "type": "function",
                    "function": {
                        "name": ctx.tool_catalog.restore_name(name),
                        "arguments": if arguments.trim().is_empty() { "{}" } else { arguments.as_str() }
                    }
                });
                if let Some(sig) = thought_signature.as_deref().filter(|s| !s.is_empty()) {
                    tc["extra_content"] = json!({"google": {"thought_signature": sig}});
                }
                tool_calls.push(tc);
            }
            _ => {}
        }
    }

    let mut message = Map::new();
    message.insert("role".into(), json!("assistant"));
    if !text.is_empty() || tool_calls.is_empty() {
        message.insert("content".into(), json!(text));
    } else {
        message.insert("content".into(), Value::Null);
    }
    if !reasoning.is_empty() {
        message.insert("reasoning_content".into(), json!(reasoning));
    }
    if !tool_calls.is_empty() {
        message.insert("tool_calls".into(), Value::Array(tool_calls));
    }

    json!({
        "id": if resp.id.is_empty() { generate_id("chatcmpl") } else { resp.id.clone() },
        "object": "chat.completion",
        "created": crate::proxy_log::current_timestamp_ms() / 1000,
        "model": resp.model,
        "choices": [{
            "index": 0,
            "message": Value::Object(message),
            "finish_reason": encode_finish_reason(&resp.stop_reason)
        }],
        "usage": encode_chat_usage(&resp.usage)
    })
}

fn decode_finish_reason(reason: &str) -> IrStopReason {
    match reason {
        "length" => IrStopReason::MaxTokens,
        "tool_calls" | "function_call" => IrStopReason::ToolUse,
        "content_filter" => IrStopReason::ContentFilter,
        "stop" | "" => IrStopReason::EndTurn,
        other => IrStopReason::Other(other.to_string()),
    }
}

fn encode_finish_reason(reason: &IrStopReason) -> &'static str {
    match reason {
        IrStopReason::MaxTokens => "length",
        IrStopReason::ToolUse => "tool_calls",
        IrStopReason::ContentFilter => "content_filter",
        IrStopReason::EndTurn | IrStopReason::StopSequence | IrStopReason::Other(_) => "stop",
    }
}

/// 兼容 OpenAI / DeepSeek / Moonshot / Mistral / OpenRouter / Copilot / Anthropic-on-Chat 中转的 usage 字段。
pub fn decode_chat_usage(usage: Option<&Value>) -> IrUsage {
    let Some(u) = usage else {
        return IrUsage::default();
    };
    let mut prompt = u
        .get("prompt_tokens")
        .or_else(|| u.get("input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = u
        .pointer("/prompt_tokens_details/cached_tokens")
        .or_else(|| u.get("prompt_cache_hit_tokens"))
        .or_else(|| u.get("cached_tokens"))
        .or_else(|| u.get("num_cached_tokens"))
        .or_else(|| u.get("cache_read_input_tokens"))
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
    let cache_write = u
        .pointer("/prompt_tokens_details/cache_write_tokens")
        .or_else(|| u.get("cache_creation_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or_else(|| c5.saturating_add(c1h));
    if u.get("cache_read_input_tokens").is_some() && prompt < cache_read.saturating_add(cache_write)
    {
        prompt = prompt
            .saturating_add(cache_read)
            .saturating_add(cache_write);
    }
    let reasoning = u
        .pointer("/completion_tokens_details/reasoning_tokens")
        .or_else(|| u.get("reasoning_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    IrUsage {
        input_tokens: prompt,
        output_tokens: u
            .get("completion_tokens")
            .or_else(|| u.get("output_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cached_input_tokens: cache_read,
        cache_creation_input_tokens: cache_write,
        cache_creation_5m_input_tokens: c5,
        cache_creation_1h_input_tokens: c1h,
        reasoning_tokens: reasoning,
        server_tool_use: u.get("server_tool_use").cloned(),
    }
}

pub fn encode_chat_usage(usage: &IrUsage) -> Value {
    let total = usage.input_tokens.saturating_add(usage.output_tokens);
    let cache_write = usage.effective_cache_creation_tokens();
    let mut prompt_details = Map::new();
    prompt_details.insert("cached_tokens".into(), json!(usage.cached_input_tokens));
    if cache_write > 0 {
        prompt_details.insert("cache_write_tokens".into(), json!(cache_write));
    }
    json!({
        "prompt_tokens": usage.input_tokens,
        "completion_tokens": usage.output_tokens,
        "total_tokens": total,
        "prompt_tokens_details": Value::Object(prompt_details),
        "completion_tokens_details": {
            "reasoning_tokens": usage.reasoning_tokens
        }
    })
}

#[derive(Debug, Clone)]
struct HeldChatTool {
    id: String,
    name: String,
    arguments: String,
    thought_signature: Option<String>,
}

/// 将上游 Chat Completions SSE 流解码为统一 IR 事件。
/// 参考 Magpie `chatDecoder` 与旧版工具头缓冲逻辑：
/// - 同一时刻仅流式打开 1 个工具调用，其余并发/交错 index 缓存在 `held_tools`；
/// - 活跃工具若首片仅含 `id` 而 `name` 为空，先暂存至 `pending_active`，等收到非空 `name` 后再发 `ToolCallStart`；
/// - 支持 `index == 0` 选择、`reasoning_details`、`refusal`、`<think>` 内联拆分，并在无终态断流时报错。
#[derive(Debug, Default)]
pub struct ChatStreamDecoder {
    started: bool,
    saw_terminal: bool,
    emitted_done: bool,
    active_tool: Option<usize>,
    pending_active: Option<(usize, HeldChatTool)>,
    seen_indices: HashMap<usize, String>,
    next_fallback_idx: usize,
    held_tools: BTreeMap<usize, HeldChatTool>,
    has_any_tool: bool,
    last_stop_reason: Option<IrStopReason>,
    last_usage: Option<IrUsage>,
    inline_think_mode: bool,
    inline_think_buf: String,
}

impl ChatStreamDecoder {
    fn feed_content_with_inline_think(&mut self, chunk: &str, events: &mut Vec<IrEvent>) {
        self.inline_think_buf.push_str(chunk);
        loop {
            if self.inline_think_mode {
                if let Some(pos) = self.inline_think_buf.find("</think>") {
                    let think_piece = self.inline_think_buf[..pos].to_string();
                    self.inline_think_buf.drain(..pos + "</think>".len());
                    if !think_piece.is_empty() {
                        events.push(IrEvent::ThinkingDelta(think_piece));
                    }
                    events.push(IrEvent::ThinkingDone);
                    self.inline_think_mode = false;
                    continue;
                }
                // 保留末尾可能未收全的 `</think>` 前缀（最多 7 字节）。
                let safe = safe_prefix_without_tag(&self.inline_think_buf, "</think>");
                if safe > 0 {
                    let emit: String = self.inline_think_buf.drain(..safe).collect();
                    events.push(IrEvent::ThinkingDelta(emit));
                }
                break;
            } else {
                if let Some(pos) = self.inline_think_buf.find("<think>") {
                    let text_piece = self.inline_think_buf[..pos].to_string();
                    self.inline_think_buf.drain(..pos + "<think>".len());
                    if !text_piece.is_empty() {
                        events.push(IrEvent::TextDelta(text_piece));
                    }
                    self.inline_think_mode = true;
                    continue;
                }
                let safe = safe_prefix_without_tag(&self.inline_think_buf, "<think>");
                if safe > 0 {
                    let emit: String = self.inline_think_buf.drain(..safe).collect();
                    events.push(IrEvent::TextDelta(emit));
                }
                break;
            }
        }
    }

    fn flush_inline_think_tail(&mut self, events: &mut Vec<IrEvent>) {
        if !self.inline_think_buf.is_empty() {
            let tail = std::mem::take(&mut self.inline_think_buf);
            if self.inline_think_mode {
                events.push(IrEvent::ThinkingDelta(tail));
                events.push(IrEvent::ThinkingDone);
                self.inline_think_mode = false;
            } else {
                events.push(IrEvent::TextDelta(tail));
            }
        }
    }

    pub fn decode_frame(&mut self, data: &str) -> Vec<IrEvent> {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        if trimmed == "[DONE]" {
            self.saw_terminal = true;
            return self.finish();
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            return Vec::new();
        };

        let mut events = Vec::new();

        if let Some(error) = value.get("error") {
            let code = error
                .get("code")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("upstream chat error")
                .to_string();
            self.saw_terminal = true;
            self.emitted_done = true;
            events.push(IrEvent::Error { code, message });
            return events;
        }

        let frame_usage = value
            .get("usage")
            .filter(|v| v.is_object())
            .map(|u| decode_chat_usage(Some(u)))
            .filter(|u| !u.is_empty());

        if !self.started {
            self.started = true;
            let id = value
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let model = value
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if let Some(u) = &frame_usage {
                self.last_usage = Some(u.clone());
            }
            events.push(IrEvent::Start {
                id,
                model,
                usage: frame_usage,
            });
        } else if let Some(u) = frame_usage {
            self.last_usage = Some(u.clone());
            events.push(IrEvent::Usage(u));
        }

        if let Some(choice) = select_primary_choice(&value) {
            if let Some(delta) = choice.get("delta") {
                if let Some(reasoning) = extract_chat_reasoning_text(delta) {
                    events.push(IrEvent::ThinkingDelta(reasoning));
                }
                if let Some(content) = delta
                    .get("content")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    self.feed_content_with_inline_think(content, &mut events);
                }
                if let Some(refusal) = delta
                    .get("refusal")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    events.push(IrEvent::TextDelta(refusal.to_string()));
                }
                if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    self.flush_inline_think_tail(&mut events);
                    for tc in tool_calls {
                        self.has_any_tool = true;
                        let explicit_idx =
                            tc.get("index").and_then(Value::as_u64).map(|i| i as usize);
                        let incoming_id = tc
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty());
                        let idx = match explicit_idx {
                            Some(i) => {
                                if i >= self.next_fallback_idx {
                                    self.next_fallback_idx = i + 1;
                                }
                                i
                            }
                            None => {
                                if let Some(new_id) = incoming_id {
                                    if let Some((&existing_idx, _)) = self
                                        .seen_indices
                                        .iter()
                                        .find(|(_, id)| id.as_str() == new_id)
                                    {
                                        existing_idx
                                    } else {
                                        let alloc = self.next_fallback_idx;
                                        self.next_fallback_idx += 1;
                                        alloc
                                    }
                                } else {
                                    self.active_tool
                                        .or_else(|| self.pending_active.as_ref().map(|(i, _)| *i))
                                        .unwrap_or(0)
                                }
                            }
                        };

                        let thought_sig = tc
                            .pointer("/extra_content/google/thought_signature")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned);
                        let name_piece = tc
                            .pointer("/function/name")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let args_piece = tc
                            .pointer("/function/arguments")
                            .and_then(Value::as_str)
                            .unwrap_or_default();

                        if !self.seen_indices.contains_key(&idx) {
                            let id = incoming_id
                                .map(ToOwned::to_owned)
                                .unwrap_or_else(|| generate_id("call"));
                            if let Some(sig) = thought_sig.as_deref() {
                                remember_gemini_thought_signature(&id, sig);
                            }
                            self.seen_indices.insert(idx, id.clone());

                            if self.active_tool.is_none() && self.pending_active.is_none() {
                                if !name_piece.is_empty() {
                                    self.active_tool = Some(idx);
                                    events.push(IrEvent::ToolCallStart {
                                        index: idx,
                                        id,
                                        name: name_piece.to_string(),
                                        thought_signature: thought_sig,
                                    });
                                    if !args_piece.is_empty() {
                                        events.push(IrEvent::ToolCallArgsDelta {
                                            index: idx,
                                            delta: args_piece.to_string(),
                                        });
                                    }
                                } else {
                                    // 首片仅含 id 而尚无 name：暂存等待下一片工具名到达再发 ToolCallStart。
                                    self.pending_active = Some((
                                        idx,
                                        HeldChatTool {
                                            id,
                                            name: String::new(),
                                            arguments: args_piece.to_string(),
                                            thought_signature: thought_sig,
                                        },
                                    ));
                                }
                            } else {
                                self.held_tools.insert(
                                    idx,
                                    HeldChatTool {
                                        id,
                                        name: name_piece.to_string(),
                                        arguments: args_piece.to_string(),
                                        thought_signature: thought_sig,
                                    },
                                );
                            }
                        } else if self
                            .pending_active
                            .as_ref()
                            .is_some_and(|(p_idx, _)| *p_idx == idx)
                        {
                            let (_, mut tool) = self.pending_active.take().unwrap();
                            if !name_piece.is_empty() {
                                tool.name.push_str(name_piece);
                            }
                            tool.arguments.push_str(args_piece);
                            if tool.thought_signature.is_none() {
                                tool.thought_signature = thought_sig;
                            }
                            if !tool.name.is_empty() {
                                self.active_tool = Some(idx);
                                events.push(IrEvent::ToolCallStart {
                                    index: idx,
                                    id: tool.id,
                                    name: tool.name,
                                    thought_signature: tool.thought_signature,
                                });
                                if !tool.arguments.is_empty() {
                                    events.push(IrEvent::ToolCallArgsDelta {
                                        index: idx,
                                        delta: tool.arguments,
                                    });
                                }
                            } else {
                                self.pending_active = Some((idx, tool));
                            }
                        } else if self.active_tool == Some(idx) {
                            if !args_piece.is_empty() {
                                events.push(IrEvent::ToolCallArgsDelta {
                                    index: idx,
                                    delta: args_piece.to_string(),
                                });
                            }
                        } else if let Some(held) = self.held_tools.get_mut(&idx) {
                            if !name_piece.is_empty() {
                                held.name.push_str(name_piece);
                            }
                            held.arguments.push_str(args_piece);
                        }
                    }
                }
            }
            if let Some(reason) = choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.saw_terminal = true;
                self.last_stop_reason = Some(decode_finish_reason(reason));
            }
        }

        events
    }

    pub fn finish(&mut self) -> Vec<IrEvent> {
        if self.emitted_done {
            return Vec::new();
        }
        self.emitted_done = true;

        // 上游既未发 `finish_reason` 也未发 `[DONE]` 即提前 EOF -> 必须报错，严禁伪造正常完成。
        if !self.saw_terminal {
            return vec![IrEvent::Error {
                code: Some("incomplete_upstream_stream".to_string()),
                message: "上游 Chat 流在收到 finish_reason 或 [DONE] 前意外中断".to_string(),
            }];
        }

        let mut events = Vec::new();
        self.flush_inline_think_tail(&mut events);

        if let Some((idx, tool)) = self.pending_active.take() {
            if !tool.name.is_empty() {
                events.push(IrEvent::ToolCallStart {
                    index: idx,
                    id: tool.id,
                    name: tool.name,
                    thought_signature: tool.thought_signature,
                });
                if !tool.arguments.is_empty() {
                    events.push(IrEvent::ToolCallArgsDelta {
                        index: idx,
                        delta: tool.arguments,
                    });
                }
                events.push(IrEvent::ToolCallDone { index: idx });
            }
        }
        if let Some(active_idx) = self.active_tool.take() {
            events.push(IrEvent::ToolCallDone { index: active_idx });
        }
        let held = std::mem::take(&mut self.held_tools);
        for (idx, tool) in held {
            events.push(IrEvent::ToolCallStart {
                index: idx,
                id: tool.id,
                name: tool.name,
                thought_signature: tool.thought_signature,
            });
            if !tool.arguments.is_empty() {
                events.push(IrEvent::ToolCallArgsDelta {
                    index: idx,
                    delta: tool.arguments,
                });
            }
            events.push(IrEvent::ToolCallDone { index: idx });
        }

        let mut stop_reason = self
            .last_stop_reason
            .clone()
            .unwrap_or(IrStopReason::EndTurn);
        if self.has_any_tool && stop_reason == IrStopReason::EndTurn {
            stop_reason = IrStopReason::ToolUse;
        }
        events.push(IrEvent::Done {
            stop_reason,
            usage: self.last_usage.clone(),
        });
        events
    }
}

/// 计算缓冲区中安全可吐出的字节长度，避免将跨 chunk 拆开的 `<think>` / `</think>` 标签截断输出。
fn safe_prefix_without_tag(buf: &str, tag: &str) -> usize {
    let bytes = buf.as_bytes();
    let tag_bytes = tag.as_bytes();
    let max_overlap = (tag_bytes.len().saturating_sub(1)).min(bytes.len());
    let mut keep = 0usize;
    for overlap in (1..=max_overlap).rev() {
        if bytes.ends_with(&tag_bytes[..overlap]) {
            keep = overlap;
            break;
        }
    }
    let mut safe = bytes.len().saturating_sub(keep);
    while safe > 0 && !buf.is_char_boundary(safe) {
        safe -= 1;
    }
    safe
}

/// 将统一 IR 事件编码为标准 OpenAI Chat Completions SSE 帧。
pub struct ChatStreamEncoder {
    id: String,
    model: String,
    tool_catalog: ToolCatalog,
    created: u64,
    started: bool,
    finished: bool,
    usage: IrUsage,
}

impl ChatStreamEncoder {
    pub fn new(default_model: String) -> Self {
        Self::with_catalog(default_model, ToolCatalog::default())
    }

    pub fn with_catalog(default_model: String, tool_catalog: ToolCatalog) -> Self {
        Self {
            id: generate_id("chatcmpl"),
            model: default_model,
            tool_catalog,
            created: crate::proxy_log::current_timestamp_ms() / 1000,
            started: false,
            finished: false,
            usage: IrUsage::default(),
        }
    }

    fn chunk(&self, delta: Value, finish_reason: Option<&str>) -> Vec<u8> {
        let payload = json!({
            "id": self.id,
            "object": "chat.completion.chunk",
            "created": self.created,
            "model": self.model,
            "choices": [{
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason
            }]
        });
        format_sse_frame(None, &payload.to_string())
    }

    fn ensure_started(&mut self, out: &mut Vec<Vec<u8>>) {
        if self.started {
            return;
        }
        self.started = true;
        out.push(self.chunk(json!({"role": "assistant", "content": ""}), None));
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
                out.push(self.chunk(json!({"reasoning_content": delta}), None));
            }
            IrEvent::TextDelta(delta) => {
                self.ensure_started(&mut out);
                out.push(self.chunk(json!({"content": delta}), None));
            }
            IrEvent::ToolCallStart {
                index,
                id,
                name,
                thought_signature,
            } => {
                self.ensure_started(&mut out);
                let restored_name = self.tool_catalog.restore_name(&name);
                let mut tc = json!({
                    "index": index,
                    "id": safe_openai_call_id(&id),
                    "type": "function",
                    "function": {"name": restored_name, "arguments": ""}
                });
                if let Some(sig) = thought_signature.filter(|s| !s.is_empty()) {
                    tc["extra_content"] = json!({"google": {"thought_signature": sig}});
                }
                out.push(self.chunk(json!({ "tool_calls": [tc] }), None));
            }
            IrEvent::ToolCallArgsDelta { index, delta } => {
                self.ensure_started(&mut out);
                out.push(self.chunk(
                    json!({
                        "tool_calls": [{
                            "index": index,
                            "function": {"arguments": delta}
                        }]
                    }),
                    None,
                ));
            }
            IrEvent::Usage(u) => {
                self.usage.merge(&u);
            }
            IrEvent::Done { stop_reason, usage } => {
                self.ensure_started(&mut out);
                if let Some(u) = usage {
                    self.usage.merge(&u);
                }
                self.finished = true;
                out.push(self.chunk(json!({}), Some(encode_finish_reason(&stop_reason))));
                if !self.usage.is_empty() {
                    let usage_chunk = json!({
                        "id": self.id,
                        "object": "chat.completion.chunk",
                        "created": self.created,
                        "model": self.model,
                        "choices": [],
                        "usage": encode_chat_usage(&self.usage)
                    });
                    out.push(format_sse_frame(None, &usage_chunk.to_string()));
                }
                out.push(format_sse_frame(None, "[DONE]"));
            }
            IrEvent::Error { code, message } => {
                self.finished = true;
                let err = json!({
                    "error": {
                        "code": code.unwrap_or_else(|| "upstream_error".to_string()),
                        "message": message
                    }
                });
                out.push(format_sse_frame(None, &err.to_string()));
                out.push(format_sse_frame(None, "[DONE]"));
            }
            IrEvent::ThinkingSignature(_)
            | IrEvent::ThinkingDone
            | IrEvent::RedactedThinking(_)
            | IrEvent::ServerContent(_)
            | IrEvent::Citation(_)
            | IrEvent::ToolCallDone { .. } => {}
        }
        out
    }
}
