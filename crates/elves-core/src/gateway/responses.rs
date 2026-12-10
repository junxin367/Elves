//! OpenAI Responses API 与统一 IR 之间的双向编解码（含流式 SSE 状态机与非流式 JSON）。
//!
//! 关键边界保证：
//! - 完整支持 Codex `namespace`、`custom`（`apply_patch` / `exec`）、`collaboration` V2、`tool_search`（含 `additional_tools` / `tool_search_output.tools`）与 `web_search*` 的双向无损映射与 64 字符别名还原；
//! - 完整支持 `allowed_tools` / 对象型 `tool_choice`、PDF `input_file` 跨协议互转，并在 HTTP 跨协议前显式拦截未解析 `previous_response_id` / `item_reference` / `file_id` 图片；
//! - 严格区分 OpenAI 原生 `sealed_responses_content` 与签发源绑定的 `elves-sig-v1:` 封包，支持多思考块独立闭合（`ThinkingDone`）、`redacted_thinking`、服务端不透明块与 `url_citation` 标注；
//! - 严禁把中途断流、`pause_turn` 或 `max_tokens`/`content_filter` 截断的工具调用错报为正常可执行完成；完整输出 5m/1h 缓存 TTL 与 `server_tool_use` usage。

use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use crate::gateway::ir::{
    ApplyPatchAction, DocumentSource, ELVES_SIG_PREFIX, ImageSource, IrCitation, IrEvent,
    IrMessage, IrPart, IrRequest, IrResponse, IrResponseFormat, IrRole, IrStopReason,
    IrSystemBlock, IrTool, IrToolChoice, IrToolResultContent, IrUsage, ProtocolCodecContext,
    ToolCatalog, WEB_SEARCH_DISCOVERY_QUERY, WEB_SEARCH_UNAVAILABLE_ERROR,
    build_web_search_fallback_arguments, clamp_reasoning_effort_for_model,
    combine_namespace_description, decode_server_content_envelope,
    decode_thinking_signature_envelope, encode_server_content_envelope,
    encode_thinking_signature_envelope, format_sse_frame, generate_id, is_builtin_proxy_tool_type,
    is_local_encrypted_content, is_openai_reasoning_model, is_web_search_tool_type,
    lookup_gemini_thought_signature, normalized_model_slug, parse_tool_args_object,
    safe_openai_call_id,
};
use crate::protocol_proxy::UpstreamResponseProtocol;

/// 解码 OpenAI Responses API 请求 JSON 到统一 IR（供跨协议转换使用）。
pub fn decode_request(body: &Value) -> anyhow::Result<IrRequest> {
    // HTTP 跨协议路径无法在异协议上游解析服务端状态引用，必须显式报错避免静默丢上下文。
    if body
        .get("previous_response_id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        anyhow::bail!(
            "跨协议请求包含未解析的 previous_response_id，请改用完整 input 历史或直连原生 Responses 端点"
        );
    }
    if body.get("conversation").is_some_and(Value::is_object) {
        anyhow::bail!("跨协议请求不支持服务端 conversation 对象引用，请发送完整历史消息");
    }
    // 跨协议路径不支持直接透传 OpenAI Remote Compaction V2 触发项，必须经本地摘要桥接处理，绝不静默丢弃。
    if crate::layered_compaction::is_remote_compaction_v2_request(Some(body)) {
        anyhow::bail!("跨协议请求包含未桥接的 compaction_trigger，必须经本地摘要桥接处理");
    }

    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let mut system_blocks = Vec::new();
    if let Some(instructions) = body
        .get("instructions")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        system_blocks.push(IrSystemBlock {
            text: instructions.to_string(),
            cache_control: None,
        });
    }

    // 1) 汇总顶层 `tools`、`additional_tools` 以及 `input` 中 `tool_search_output.tools` 动态加载的工具。
    let mut tools = Vec::new();
    if let Some(raw_tools) = body.get("tools").and_then(Value::as_array) {
        for raw in raw_tools {
            decode_responses_tool(raw, None, None, &mut tools);
        }
    }
    if let Some(extra_tools) = body.get("additional_tools").and_then(Value::as_array) {
        for raw in extra_tools {
            decode_responses_tool(raw, None, None, &mut tools);
        }
    }
    let mut web_search_discovery_attempted = false;
    if let Some(items) = body.get("input").and_then(Value::as_array) {
        let mut discovery_call_ids: HashSet<String> = HashSet::new();
        for item in items {
            let kind = item.get("type").and_then(Value::as_str).unwrap_or_default();
            if kind == "tool_search_call" {
                let query = item
                    .pointer("/arguments/query")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        item.get("arguments")
                            .and_then(Value::as_str)
                            .and_then(|s| serde_json::from_str::<Value>(s).ok())
                            .and_then(|v| {
                                v.get("query")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned)
                            })
                            .as_deref()
                            .map(|_| "")
                    });
                let matches_query = query == Some(WEB_SEARCH_DISCOVERY_QUERY)
                    || item
                        .get("arguments")
                        .and_then(Value::as_str)
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                        .and_then(|v| {
                            v.get("query")
                                .and_then(Value::as_str)
                                .map(|q| q == WEB_SEARCH_DISCOVERY_QUERY)
                        })
                        .unwrap_or(false);
                if matches_query {
                    if let Some(cid) = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                    {
                        discovery_call_ids.insert(cid.to_string());
                    }
                }
            } else if kind == "tool_search_output" || kind == "additional_tools" {
                if kind == "tool_search_output" {
                    if let Some(cid) = item.get("call_id").and_then(Value::as_str) {
                        if discovery_call_ids.contains(cid) {
                            web_search_discovery_attempted = true;
                        }
                    }
                }
                if let Some(loaded) = item.get("tools").and_then(Value::as_array) {
                    for raw in loaded {
                        decode_responses_tool(raw, None, None, &mut tools);
                    }
                }
            }
        }
    }
    dedupe_decoded_tools(&mut tools);

    // 2) 构建请求级工具双向目录，使后续 `tool_choice` 与历史 `function_call`/`custom_tool_call` 按 `(namespace, name)` 精确对齐别名。
    let tool_catalog = ToolCatalog::from_tools(&mut tools, web_search_discovery_attempted);

    // 3) 解码 `input` 消息与工具历史（校验 `item_reference` 与 `file_id` 图片，并收集 `custom_tool_call` 原始 item_id）。
    let mut messages = Vec::new();
    let mut custom_call_item_ids = HashMap::new();
    match body.get("input") {
        Some(Value::String(text)) => {
            messages.push(IrMessage {
                role: IrRole::User,
                parts: vec![IrPart::Text {
                    text: text.clone(),
                    cache_control: None,
                }],
            });
        }
        Some(Value::Array(items)) => {
            decode_input_items(
                items,
                &tool_catalog,
                &mut system_blocks,
                &mut messages,
                &mut custom_call_item_ids,
            )?;
        }
        Some(item @ Value::Object(_)) => {
            decode_input_items(
                std::slice::from_ref(item),
                &tool_catalog,
                &mut system_blocks,
                &mut messages,
                &mut custom_call_item_ids,
            )?;
        }
        _ => {}
    }

    // 4) 解码并严格校验 `tool_choice`（支持 `allowed_tools`、对象型 `auto`/`required`/`none` 与带 `namespace` 工具选择）。
    let tool_choice = match body.get("tool_choice") {
        Some(tc) if !tc.is_null() => decode_responses_tool_choice(tc, &tool_catalog)?,
        _ => None,
    };

    // 5) 兼容 4 处思考深度入口：`/reasoning/effort`、字符串 `/reasoning`、`reasoning_effort`、`model_reasoning_effort`。
    let reasoning_effort = body
        .pointer("/reasoning/effort")
        .and_then(Value::as_str)
        .or_else(|| body.get("reasoning").and_then(Value::as_str))
        .or_else(|| body.get("reasoning_effort").and_then(Value::as_str))
        .or_else(|| body.get("model_reasoning_effort").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let default_thinking_when_unspecified = body.get("reasoning") != Some(&Value::Null);

    let max_output_tokens = body
        .get("max_output_tokens")
        .or_else(|| body.get("max_tokens"))
        .and_then(Value::as_u64);

    let response_format = body
        .pointer("/text/format")
        .and_then(decode_responses_text_format);

    Ok(IrRequest {
        model,
        system_blocks,
        messages,
        tools,
        tool_choice,
        parallel_tool_calls: body.get("parallel_tool_calls").and_then(Value::as_bool),
        max_output_tokens,
        temperature: body.get("temperature").and_then(Value::as_f64),
        top_p: body.get("top_p").and_then(Value::as_f64),
        stop_sequences: Vec::new(),
        reasoning_effort,
        thinking_budget_tokens: None,
        default_thinking_when_unspecified,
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
        web_search_discovery_attempted,
        custom_call_item_ids,
        tool_catalog,
    })
}

fn decode_responses_tool_choice(
    tc: &Value,
    catalog: &ToolCatalog,
) -> anyhow::Result<Option<IrToolChoice>> {
    match tc {
        Value::String(s) => match s.trim() {
            "auto" => Ok(Some(IrToolChoice::Auto)),
            "none" => Ok(Some(IrToolChoice::None)),
            "required" => Ok(Some(IrToolChoice::Required)),
            _ => Ok(None),
        },
        Value::Object(map) => {
            let kind = map.get("type").and_then(Value::as_str).unwrap_or_default();
            match kind {
                "auto" => return Ok(Some(IrToolChoice::Auto)),
                "none" => return Ok(Some(IrToolChoice::None)),
                "required" => return Ok(Some(IrToolChoice::Required)),
                "allowed_tools" => {
                    let allowed = map
                        .get("allowed_tools")
                        .and_then(Value::as_object)
                        .unwrap_or(map);
                    let mode = allowed
                        .get("mode")
                        .and_then(Value::as_str)
                        .unwrap_or("auto");
                    let required = match mode {
                        "required" => true,
                        "auto" => false,
                        other => anyhow::bail!("不支持的 allowed_tools.mode: {other}"),
                    };
                    let Some(raw_list) = allowed.get("tools").and_then(Value::as_array) else {
                        anyhow::bail!("allowed_tools 缺少有效的 tools 数组");
                    };
                    if raw_list.is_empty() {
                        anyhow::bail!("allowed_tools.tools 不能为空，拒绝回退为无限制工具集");
                    }
                    let mut resolved = Vec::new();
                    for entry in raw_list {
                        let Some(alias) = resolve_tool_choice_target(entry, catalog) else {
                            anyhow::bail!("allowed_tools 引用了未声明的工具：{entry}");
                        };
                        if !resolved.contains(&alias) {
                            resolved.push(alias);
                        }
                    }
                    if resolved.is_empty() {
                        anyhow::bail!("allowed_tools 未匹配任何已声明工具");
                    }
                    return Ok(Some(IrToolChoice::AllowedTools {
                        required,
                        tools: resolved,
                    }));
                }
                _ => {}
            }
            if let Some(alias) = resolve_tool_choice_target(tc, catalog) {
                return Ok(Some(IrToolChoice::Tool(alias)));
            }
            if matches!(kind, "function" | "custom") && !catalog.has_declared_alias(kind) {
                let ns = map
                    .get("namespace")
                    .or_else(|| tc.pointer("/function/namespace"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty());
                if ns.is_some() {
                    anyhow::bail!("tool_choice 引用了未声明的命名空间工具身份：{tc}");
                }
            }
            if let Some(raw_name) = map
                .get("name")
                .or_else(|| tc.pointer("/function/name"))
                .and_then(Value::as_str)
            {
                return Ok(Some(IrToolChoice::Tool(raw_name.to_string())));
            }
            Ok(None)
        }
        _ => Ok(None),
    }
}

fn resolve_tool_choice_target(target: &Value, catalog: &ToolCatalog) -> Option<String> {
    let map = target.as_object()?;
    let kind = map.get("type").and_then(Value::as_str).unwrap_or_default();
    let ns = map
        .get("namespace")
        .or_else(|| target.pointer("/function/namespace"))
        .and_then(Value::as_str);
    let explicit_name = map
        .get("name")
        .or_else(|| target.pointer("/function/name"))
        .and_then(Value::as_str);

    if let Some(name) = explicit_name {
        return catalog.resolve_alias(ns, name).map(ToOwned::to_owned);
    }
    if is_web_search_tool_type(kind) || kind == "tool_search" {
        return catalog.resolve_alias(None, kind).map(ToOwned::to_owned);
    }
    None
}

fn dedupe_decoded_tools(tools: &mut Vec<IrTool>) {
    let mut seen: HashSet<(String, Option<String>, String)> = HashSet::new();
    tools.retain(|t| seen.insert((t.tool_type.clone(), t.namespace.clone(), t.name.clone())));
}

fn decode_responses_tool(
    raw: &Value,
    parent_namespace: Option<&str>,
    parent_ns_desc: Option<&str>,
    tools: &mut Vec<IrTool>,
) {
    // 兼容字符串简写自定义工具（例如旧客户端的 `"apply_patch"` / `"apply_patch_update_file"`）。
    if let Some(shorthand) = raw.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        let orig_name = if ApplyPatchAction::from_upstream_name(shorthand).is_some() {
            "apply_patch".to_string()
        } else {
            shorthand.to_string()
        };
        tools.push(IrTool {
            name: orig_name,
            namespace: parent_namespace.map(ToOwned::to_owned),
            description: parent_ns_desc.map(ToOwned::to_owned),
            parameters: json!({
                "type": "object",
                "properties": {
                    "input": { "type": "string", "description": "Raw freeform input for this custom tool." }
                },
                "required": ["input"]
            }),
            strict: None,
            tool_type: "custom".to_string(),
            raw: Some(raw.clone()),
            cache_control: None,
        });
        return;
    }

    let tool_type = raw
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("function")
        .to_string();

    let effective_ns = raw
        .get("namespace")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(parent_namespace)
        .map(ToOwned::to_owned);

    match tool_type.as_str() {
        "function" => {
            let func = raw.get("function").unwrap_or(raw);
            let name = func
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            if name.is_empty() {
                return;
            }
            let desc = merge_namespace_description(
                parent_ns_desc,
                func.get("description").and_then(Value::as_str),
            );
            tools.push(IrTool {
                name,
                namespace: effective_ns,
                description: desc,
                parameters: func
                    .get("parameters")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                strict: func
                    .get("strict")
                    .or_else(|| raw.get("strict"))
                    .and_then(Value::as_bool),
                tool_type: "function".to_string(),
                raw: None,
                cache_control: None,
            });
        }
        "custom" => {
            // Codex `apply_patch` / `exec` 等 `custom` 工具（含命名空间内 custom 工具）：
            // 保留 `raw` 与 `namespace`，`apply_patch` 发往非 Responses 协议时按五动作结构化代理展开，其余保留单参数 `{"input": string}`。
            let name = raw
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            if name.is_empty() {
                return;
            }
            let mut desc = merge_namespace_description(
                parent_ns_desc,
                raw.get("description").and_then(Value::as_str),
            )
            .unwrap_or_default();
            if let Some(grammar) = raw
                .pointer("/format/definition")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !desc.is_empty() {
                    desc.push_str("\n\n");
                }
                desc.push_str("Input grammar:\n");
                desc.push_str(grammar);
            }
            tools.push(IrTool {
                name,
                namespace: effective_ns,
                description: (!desc.is_empty()).then_some(desc),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "input": {
                            "type": "string",
                            "description": "The raw input payload for this tool."
                        }
                    },
                    "required": ["input"]
                }),
                strict: None,
                tool_type: "custom".to_string(),
                raw: Some(raw.clone()),
                cache_control: None,
            });
        }
        other if is_builtin_proxy_tool_type(other) => {
            let name = raw
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(other)
                .to_string();
            let desc = merge_namespace_description(
                parent_ns_desc,
                raw.get("description").and_then(Value::as_str),
            );
            tools.push(IrTool {
                name,
                namespace: effective_ns,
                description: desc,
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "input": {
                            "type": "string",
                            "description": "Raw freeform input for this built-in proxy tool."
                        }
                    },
                    "required": ["input"]
                }),
                strict: None,
                tool_type: other.to_string(),
                raw: Some(raw.clone()),
                cache_control: None,
            });
        }
        "namespace" => {
            let ns_name = raw
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or(parent_namespace);
            let ns_desc = raw
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or(parent_ns_desc);
            if let Some(nested) = raw.get("tools").and_then(Value::as_array) {
                for item in nested {
                    decode_responses_tool(item, ns_name, ns_desc, tools);
                }
            }
        }
        "tool_search" => {
            let params = raw.get("parameters").cloned().unwrap_or_else(|| {
                json!({
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "Search query for discovering available tools."
                        }
                    },
                    "required": ["query"]
                })
            });
            let desc = raw
                .get("description")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| {
                    "Search the tool catalog available to this Codex session.".to_string()
                });
            tools.push(IrTool {
                name: "tool_search".to_string(),
                namespace: None,
                description: Some(desc),
                parameters: params,
                strict: None,
                tool_type: "tool_search".to_string(),
                raw: Some(raw.clone()),
                cache_control: None,
            });
        }
        other if is_web_search_tool_type(other) => {
            tools.push(IrTool {
                name: "web_search".to_string(),
                namespace: None,
                description: Some("Search the web for up-to-date information.".to_string()),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "Web search query."
                        }
                    },
                    "required": ["query"]
                }),
                strict: None,
                tool_type: other.to_string(),
                raw: Some(raw.clone()),
                cache_control: None,
            });
        }
        _ => {
            tools.push(IrTool {
                name: tool_type.clone(),
                namespace: effective_ns,
                description: None,
                parameters: json!({}),
                strict: None,
                tool_type,
                raw: Some(raw.clone()),
                cache_control: None,
            });
        }
    }
}

fn merge_namespace_description(ns_desc: Option<&str>, tool_desc: Option<&str>) -> Option<String> {
    let combined =
        combine_namespace_description(ns_desc.unwrap_or_default(), tool_desc.unwrap_or_default());
    (!combined.is_empty()).then_some(combined)
}

fn decode_responses_text_format(val: &Value) -> Option<IrResponseFormat> {
    match val.get("type").and_then(Value::as_str)? {
        "text" => Some(IrResponseFormat::Text),
        "json_object" => Some(IrResponseFormat::JsonObject),
        "json_schema" => {
            let name = val
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("response")
                .to_string();
            let description = val
                .get("description")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let schema = val
                .get("schema")
                .cloned()
                .unwrap_or_else(|| json!({"type": "object"}));
            let strict = val.get("strict").and_then(Value::as_bool);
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

fn encode_responses_text_format(fmt: &IrResponseFormat) -> Value {
    match fmt {
        IrResponseFormat::Text => json!({"type": "text"}),
        IrResponseFormat::JsonObject => json!({"type": "json_object"}),
        IrResponseFormat::JsonSchema {
            name,
            description,
            schema,
            strict,
        } => {
            let mut m = Map::new();
            m.insert("type".into(), json!("json_schema"));
            m.insert("name".into(), json!(name));
            if let Some(desc) = description {
                m.insert("description".into(), json!(desc));
            }
            m.insert("schema".into(), schema.clone());
            if let Some(s) = strict {
                m.insert("strict".into(), json!(s));
            }
            Value::Object(m)
        }
    }
}

fn decode_input_items(
    items: &[Value],
    catalog: &ToolCatalog,
    system_blocks: &mut Vec<IrSystemBlock>,
    messages: &mut Vec<IrMessage>,
    custom_call_item_ids: &mut HashMap<String, String>,
) -> anyhow::Result<()> {
    let mut call_names: HashMap<String, String> = HashMap::new();
    let mut has_assistant_turn = false;

    for item in items {
        let item_type = item
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("message");

        match item_type {
            "item_reference" => {
                anyhow::bail!("跨协议请求不支持未解析的 item_reference，请发送完整消息项");
            }
            "compaction_trigger" => {
                anyhow::bail!("跨协议请求包含未桥接的 compaction_trigger，必须经本地摘要桥接处理");
            }
            "compaction" => {
                // 若为本地合成压缩项且尚未在上层展开，则提取摘要正文保留为历史上下文；原生 OpenAI 私有密文跨协议无法解密，跳过。
                if let Some(summary_text) =
                    crate::layered_compaction::synthetic_remote_compaction_history_text(item)
                {
                    push_part(
                        messages,
                        IrRole::User,
                        IrPart::Text {
                            text: summary_text,
                            cache_control: None,
                        },
                    );
                }
                continue;
            }
            "web_search_call" | "web_search_output" | "additional_tools" => {
                // 原生 server-side web_search 空壳与已合并提取的 additional_tools 不透传为消息。
                continue;
            }
            "reasoning" => {
                has_assistant_turn = true;
                let mut text = String::new();
                if let Some(summary) = item.get("summary").and_then(Value::as_array) {
                    for s in summary {
                        if let Some(t) = s.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                text.push('\n');
                            }
                            text.push_str(t);
                        }
                    }
                }
                if text.is_empty() {
                    if let Some(rc) = item.get("reasoning_content").and_then(Value::as_str) {
                        text = rc.to_string();
                    }
                }
                let mut signature = None;
                let mut redacted_data = None;
                let mut sealed_responses_content = None;

                if let Some(enc) = item
                    .get("encrypted_content")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    if let Some(server_raw) = decode_server_content_envelope(enc) {
                        push_part(
                            messages,
                            IrRole::Assistant,
                            IrPart::ServerContent { raw: server_raw },
                        );
                        continue;
                    }
                    if let Some(rest) = enc.strip_prefix(ELVES_SIG_PREFIX) {
                        if let Ok(parsed) = serde_json::from_str::<Value>(rest) {
                            if let Some(t) = parsed.get("text").and_then(Value::as_str) {
                                if text.is_empty() {
                                    text = t.to_string();
                                }
                            }
                            let sig_issuer = parsed.get("issuer").and_then(Value::as_str);
                            let sig_model = parsed.get("model").and_then(Value::as_str);
                            if let Some(raw_sig) = parsed
                                .get("signature")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                // 保留签发源与模型绑定信息供 Anthropic 编码侧严格核验。
                                signature = Some(encode_thinking_signature_envelope(
                                    raw_sig, sig_issuer, sig_model,
                                ));
                            }
                            redacted_data = parsed
                                .get("redacted_data")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned);
                        } else if !rest.trim().is_empty() {
                            signature = Some(enc.to_string());
                        }
                    } else if is_local_encrypted_content(enc) {
                        if let Some(decoded) = decode_thinking_signature_envelope(enc) {
                            signature = Some(encode_thinking_signature_envelope(
                                &decoded.signature,
                                decoded.issuer.as_deref(),
                                decoded.model.as_deref(),
                            ));
                        } else {
                            signature = Some(enc.to_string());
                        }
                    } else {
                        // 原生 OpenAI Responses 加密思考密文，记录在独立字段中供上游 Responses 原样回放。
                        sealed_responses_content = Some(enc.to_string());
                    }
                }
                if !text.is_empty()
                    || signature.is_some()
                    || redacted_data.is_some()
                    || sealed_responses_content.is_some()
                {
                    push_part(
                        messages,
                        IrRole::Assistant,
                        IrPart::Thinking {
                            text,
                            signature,
                            redacted_data,
                            sealed_responses_content,
                        },
                    );
                }
            }
            "function_call" => {
                has_assistant_turn = true;
                let id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let raw_name = item.get("name").and_then(Value::as_str).unwrap_or_default();
                let ns = item.get("namespace").and_then(Value::as_str);
                let name = catalog
                    .resolve_alias(ns, raw_name)
                    .unwrap_or(raw_name)
                    .to_string();
                let arguments = match item.get("arguments") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => "{}".to_string(),
                };
                if !id.is_empty() && !name.is_empty() {
                    call_names.insert(id.clone(), name.clone());
                    if let Some(raw_item_id) = item
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        custom_call_item_ids.insert(id.clone(), raw_item_id.to_string());
                    }
                }
                let thought_sig = lookup_gemini_thought_signature(&id);
                push_part(
                    messages,
                    IrRole::Assistant,
                    IrPart::ToolCall {
                        id,
                        name,
                        arguments,
                        thought_signature: thought_sig,
                    },
                );
            }
            "custom_tool_call" => {
                // Codex 自定义工具调用（如 `apply_patch`）：包装为 `{"input": "..."}` JSON 参数送入跨协议管线，兼容旧版 `arguments`。
                has_assistant_turn = true;
                let id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let raw_name = item.get("name").and_then(Value::as_str).unwrap_or_default();
                let ns = item.get("namespace").and_then(Value::as_str);
                let name = catalog
                    .resolve_alias(ns, raw_name)
                    .unwrap_or(raw_name)
                    .to_string();
                let raw_input = match item.get("input").or_else(|| item.get("arguments")) {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => String::new(),
                };
                if !id.is_empty() && !name.is_empty() {
                    call_names.insert(id.clone(), name.clone());
                    if let Some(raw_item_id) = item
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        custom_call_item_ids.insert(id.clone(), raw_item_id.to_string());
                    }
                }
                let thought_sig = lookup_gemini_thought_signature(&id);
                push_part(
                    messages,
                    IrRole::Assistant,
                    IrPart::ToolCall {
                        id,
                        name,
                        arguments: json!({"input": raw_input}).to_string(),
                        thought_signature: thought_sig,
                    },
                );
            }
            "tool_search_call" => {
                has_assistant_turn = true;
                let id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let name = catalog
                    .resolve_alias(None, "tool_search")
                    .unwrap_or("tool_search")
                    .to_string();
                let arguments = match item.get("arguments") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => "{}".to_string(),
                };
                if !id.is_empty() {
                    call_names.insert(id.clone(), name.clone());
                }
                let thought_sig = lookup_gemini_thought_signature(&id);
                push_part(
                    messages,
                    IrRole::Assistant,
                    IrPart::ToolCall {
                        id,
                        name,
                        arguments,
                        thought_signature: thought_sig,
                    },
                );
            }
            "function_call_output" | "custom_tool_call_output" => {
                has_assistant_turn = true;
                let call_id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let name = call_names.get(&call_id).cloned();
                let content = decode_tool_output_content(item.get("output"))?;
                push_part(
                    messages,
                    IrRole::Tool,
                    IrPart::ToolResult {
                        tool_call_id: call_id,
                        name,
                        content,
                        is_error: item
                            .get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                        cache_control: None,
                    },
                );
            }
            "tool_search_output" => {
                has_assistant_turn = true;
                let call_id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let name = call_names
                    .get(&call_id)
                    .cloned()
                    .or_else(|| Some("tool_search".to_string()));
                let summary = if let Some(loaded) = item.get("tools").and_then(Value::as_array) {
                    let loaded_names: Vec<String> = loaded
                        .iter()
                        .filter_map(|t| {
                            t.get("name")
                                .or_else(|| t.pointer("/function/name"))
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        })
                        .collect();
                    if loaded_names.is_empty() {
                        "No additional tools matched.".to_string()
                    } else {
                        format!("Loaded tools: {}", loaded_names.join(", "))
                    }
                } else {
                    item.get("output")
                        .map(|v| match v {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        })
                        .unwrap_or_default()
                };
                push_part(
                    messages,
                    IrRole::Tool,
                    IrPart::ToolResult {
                        tool_call_id: call_id,
                        name,
                        content: vec![IrToolResultContent::Text(summary)],
                        is_error: item.get("status").and_then(Value::as_str) == Some("failed"),
                        cache_control: None,
                    },
                );
            }
            _ => {
                let role_str = item.get("role").and_then(Value::as_str).unwrap_or("user");
                let role = match role_str {
                    "system" => IrRole::System,
                    "developer" => IrRole::Developer,
                    "assistant" => {
                        has_assistant_turn = true;
                        IrRole::Assistant
                    }
                    "tool" => {
                        has_assistant_turn = true;
                        IrRole::Tool
                    }
                    _ => IrRole::User,
                };
                let parts = decode_message_content(item.get("content"))?;
                if matches!(role, IrRole::System | IrRole::Developer) {
                    let text = parts
                        .iter()
                        .filter_map(|p| match p {
                            IrPart::Text { text, .. } => Some(text.as_str()),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    if !text.trim().is_empty() {
                        if !has_assistant_turn {
                            system_blocks.push(IrSystemBlock {
                                text,
                                cache_control: None,
                            });
                        } else {
                            // 对话中途出现的 developer/system 原位留在 messages，不改写顶层 system 以保住 Anthropic 缓存前缀。
                            push_part(
                                messages,
                                role,
                                IrPart::Text {
                                    text,
                                    cache_control: None,
                                },
                            );
                        }
                    }
                } else if !parts.is_empty() {
                    for part in parts {
                        push_part(messages, role, part);
                    }
                }
            }
        }
    }
    Ok(())
}

fn push_part(messages: &mut Vec<IrMessage>, role: IrRole, part: IrPart) {
    if let Some(last) = messages.last_mut() {
        if last.role == role {
            last.parts.push(part);
            return;
        }
    }
    messages.push(IrMessage {
        role,
        parts: vec![part],
    });
}

fn decode_responses_input_file(item: &Value) -> anyhow::Result<(DocumentSource, Option<String>)> {
    let filename = item
        .get("filename")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    if let Some(file_data) = item
        .get("file_data")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok((
            DocumentSource::from_url_or_data_uri(file_data, "application/pdf"),
            filename,
        ));
    }
    if let Some(file_url) = item
        .get("file_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok((DocumentSource::Url(file_url.to_string()), filename));
    }
    if item
        .get("file_id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        anyhow::bail!(
            "跨协议请求不支持 OpenAI 平台专属 file_id 文件引用，请改传 file_data 或 file_url"
        );
    }
    anyhow::bail!("input_file 缺少有效的 file_data 或 file_url");
}

fn decode_message_content(content: Option<&Value>) -> anyhow::Result<Vec<IrPart>> {
    let mut parts = Vec::new();
    match content {
        Some(Value::String(text)) => {
            parts.push(IrPart::Text {
                text: text.clone(),
                cache_control: None,
            });
        }
        Some(Value::Array(items)) => {
            for item in items {
                let kind = item.get("type").and_then(Value::as_str).unwrap_or("text");
                match kind {
                    "input_text" | "output_text" | "text" => {
                        if let Some(text) = item.get("text").and_then(Value::as_str) {
                            parts.push(IrPart::Text {
                                text: text.to_string(),
                                cache_control: None,
                            });
                        }
                    }
                    "input_image" | "image_url" => {
                        let url = item
                            .get("image_url")
                            .and_then(|v| {
                                v.as_str().or_else(|| v.get("url").and_then(Value::as_str))
                            })
                            .or_else(|| item.get("url").and_then(Value::as_str));
                        if let Some(url) = url.filter(|s| !s.trim().is_empty()) {
                            parts.push(IrPart::Image {
                                source: ImageSource::from_url_or_data_uri(url),
                                cache_control: None,
                            });
                        } else if item
                            .get("file_id")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty())
                        {
                            anyhow::bail!(
                                "跨协议请求不支持 OpenAI 专属 file_id 图片引用，请改传 data URI 或图片 URL"
                            );
                        }
                    }
                    "input_file" | "file" => {
                        let (source, filename) = decode_responses_input_file(item)?;
                        parts.push(IrPart::Document {
                            source,
                            filename,
                            cache_control: None,
                        });
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    Ok(parts)
}

fn decode_tool_output_content(output: Option<&Value>) -> anyhow::Result<Vec<IrToolResultContent>> {
    match output {
        Some(Value::String(s)) => Ok(vec![IrToolResultContent::Text(s.clone())]),
        Some(Value::Array(items)) => {
            let mut out = Vec::new();
            for item in items {
                let kind = item.get("type").and_then(Value::as_str).unwrap_or("text");
                match kind {
                    "input_text" | "output_text" | "text" => {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            out.push(IrToolResultContent::Text(t.to_string()));
                        }
                    }
                    "input_image" | "image_url" => {
                        let url = item
                            .get("image_url")
                            .and_then(|v| {
                                v.as_str().or_else(|| v.get("url").and_then(Value::as_str))
                            })
                            .or_else(|| item.get("url").and_then(Value::as_str));
                        if let Some(url) = url.filter(|s| !s.trim().is_empty()) {
                            out.push(IrToolResultContent::Image(
                                ImageSource::from_url_or_data_uri(url),
                            ));
                        } else if item
                            .get("file_id")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty())
                        {
                            anyhow::bail!(
                                "跨协议工具结果不支持 OpenAI 专属 file_id 图片引用，请改传 data URI 或图片 URL"
                            );
                        }
                    }
                    "input_file" | "file" => {
                        let (source, filename) = decode_responses_input_file(item)?;
                        out.push(IrToolResultContent::Document { source, filename });
                    }
                    _ => {
                        out.push(IrToolResultContent::Text(item.to_string()));
                    }
                }
            }
            if out.is_empty() {
                out.push(IrToolResultContent::Text(String::new()));
            }
            Ok(out)
        }
        Some(other) => Ok(vec![IrToolResultContent::Text(other.to_string())]),
        None => Ok(vec![IrToolResultContent::Text(String::new())]),
    }
}

/// 将统一 IR 编码为 OpenAI Responses API 请求 JSON（如 Claude Code / Chat 入站转 OpenAI Responses）。
pub fn encode_request(req: &IrRequest) -> Value {
    let mut obj = Map::new();
    obj.insert("model".into(), Value::String(req.model.clone()));
    obj.insert("stream".into(), Value::Bool(req.stream));
    obj.insert("store".into(), Value::Bool(false));

    if let Some(instructions) = req.joined_system_text() {
        obj.insert("instructions".into(), Value::String(instructions));
    }

    let mut input_items = Vec::new();
    for msg in &req.messages {
        match msg.role {
            IrRole::System | IrRole::Developer => {
                let text = msg
                    .parts
                    .iter()
                    .filter_map(|p| match p {
                        IrPart::Text { text, .. } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                if !text.is_empty() {
                    input_items.push(json!({
                        "type": "message",
                        "role": "developer",
                        "content": [{"type": "input_text", "text": text}]
                    }));
                }
            }
            IrRole::User => {
                let mut content = Vec::new();
                for part in &msg.parts {
                    match part {
                        IrPart::Text { text, .. } => {
                            content.push(json!({"type": "input_text", "text": text}));
                        }
                        IrPart::Image { source, .. } => {
                            content.push(json!({
                                "type": "input_image",
                                "image_url": source.to_data_uri_or_url()
                            }));
                        }
                        IrPart::Document {
                            source, filename, ..
                        } => {
                            content.push(encode_responses_input_file(source, filename.as_deref()));
                        }
                        IrPart::ToolResult {
                            tool_call_id,
                            content: tool_content,
                            ..
                        } => {
                            if !content.is_empty() {
                                input_items.push(json!({
                                    "type": "message",
                                    "role": "user",
                                    "content": std::mem::take(&mut content)
                                }));
                            }
                            input_items.push(encode_tool_result_item(tool_call_id, tool_content));
                        }
                        _ => {}
                    }
                }
                if !content.is_empty() {
                    input_items.push(json!({
                        "type": "message",
                        "role": "user",
                        "content": content
                    }));
                }
            }
            IrRole::Assistant => {
                let mut content = Vec::new();
                for part in &msg.parts {
                    match part {
                        IrPart::Text { text, .. } => {
                            content.push(json!({"type": "output_text", "text": text}));
                        }
                        IrPart::Thinking {
                            text,
                            sealed_responses_content,
                            ..
                        } => {
                            // 仅当存在原生 OpenAI Responses `sealed_responses_content` 且非本地封包才回放 reasoning item。
                            if let Some(sealed) = sealed_responses_content
                                .as_deref()
                                .filter(|s| !s.is_empty() && !is_local_encrypted_content(s))
                            {
                                if !content.is_empty() {
                                    input_items.push(json!({
                                        "type": "message",
                                        "role": "assistant",
                                        "content": std::mem::take(&mut content)
                                    }));
                                }
                                input_items.push(json!({
                                    "type": "reasoning",
                                    "summary": if text.is_empty() {
                                        json!([])
                                    } else {
                                        json!([{"type": "summary_text", "text": text}])
                                    },
                                    "encrypted_content": sealed
                                }));
                            }
                        }
                        IrPart::ToolCall {
                            id,
                            name,
                            arguments,
                            ..
                        } => {
                            if !content.is_empty() {
                                input_items.push(json!({
                                    "type": "message",
                                    "role": "assistant",
                                    "content": std::mem::take(&mut content)
                                }));
                            }
                            input_items.push(json!({
                                "type": "function_call",
                                "call_id": safe_openai_call_id(id),
                                "name": name,
                                "arguments": if arguments.trim().is_empty() { "{}" } else { arguments.as_str() }
                            }));
                        }
                        _ => {}
                    }
                }
                if !content.is_empty() {
                    input_items.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": content
                    }));
                }
            }
            IrRole::Tool => {
                for part in &msg.parts {
                    if let IrPart::ToolResult {
                        tool_call_id,
                        content,
                        ..
                    } = part
                    {
                        input_items.push(encode_tool_result_item(tool_call_id, content));
                    }
                }
            }
        }
    }
    obj.insert("input".into(), Value::Array(input_items));

    if !req.tools.is_empty() {
        let mut emitted_names: HashSet<String> = HashSet::new();
        let mut has_web_search_emitted = false;
        let mut encoded_tools = Vec::new();
        for t in &req.tools {
            if t.is_web_search() {
                if !has_web_search_emitted {
                    has_web_search_emitted = true;
                    emitted_names.insert(t.name.clone());
                    // Claude Code 的 `web_search_20250305` 转 OpenAI Responses 原生 `{"type": "web_search"}`！
                    encoded_tools.push(json!({"type": "web_search"}));
                }
            } else if let Some(raw) = &t.raw {
                emitted_names.insert(t.name.clone());
                encoded_tools.push(raw.clone());
            } else if t.is_callable_function() {
                emitted_names.insert(t.name.clone());
                let mut m = Map::new();
                m.insert("type".into(), json!("function"));
                m.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    m.insert("description".into(), json!(desc));
                }
                m.insert("parameters".into(), t.parameters.clone());
                if let Some(strict) = t.strict {
                    m.insert("strict".into(), json!(strict));
                }
                encoded_tools.push(Value::Object(m));
            }
        }
        if !encoded_tools.is_empty() {
            obj.insert("tools".into(), Value::Array(encoded_tools));

            if let Some(choice) = &req.tool_choice {
                let maybe_val = match choice {
                    IrToolChoice::Auto => Some(json!("auto")),
                    IrToolChoice::None => Some(json!("none")),
                    IrToolChoice::Required => Some(json!("required")),
                    IrToolChoice::Tool(name) => {
                        if req.tool_catalog.is_web_search_alias(name) && has_web_search_emitted {
                            Some(json!({"type": "web_search"}))
                        } else if emitted_names.contains(name) {
                            Some(json!({"type": "function", "name": name}))
                        } else {
                            None
                        }
                    }
                    IrToolChoice::AllowedTools { required, tools } => {
                        let list: Vec<Value> = tools
                            .iter()
                            .filter(|n| emitted_names.contains(*n))
                            .map(|n| {
                                if req.tool_catalog.is_web_search_alias(n) {
                                    json!({"type": "web_search"})
                                } else {
                                    json!({"type": "function", "name": n})
                                }
                            })
                            .collect();
                        (!list.is_empty()).then(|| {
                            json!({
                                "type": "allowed_tools",
                                "mode": if *required { "required" } else { "auto" },
                                "tools": list
                            })
                        })
                    }
                };
                if let Some(val) = maybe_val {
                    obj.insert("tool_choice".into(), val);
                }
            }
            if let Some(parallel) = req.parallel_tool_calls {
                obj.insert("parallel_tool_calls".into(), Value::Bool(parallel));
            }
        }
    }

    if let Some(max_tokens) = req.max_output_tokens {
        obj.insert("max_output_tokens".into(), json!(max_tokens));
    }

    let reasoning_enabled = req
        .reasoning_effort
        .as_deref()
        .is_some_and(|e| !e.trim().is_empty() && !e.eq_ignore_ascii_case("none"));
    if reasoning_enabled {
        let effort = req.reasoning_effort.as_deref().unwrap_or("medium").trim();
        let clamped = clamp_reasoning_effort_for_model(
            &req.model,
            effort,
            UpstreamResponseProtocol::Responses,
        );
        obj.insert(
            "reasoning".into(),
            json!({"effort": clamped, "summary": "auto"}),
        );
    }

    // OpenAI 推理模型或开启 reasoning 时剥离 temperature / top_p，防止上游报 400 Unsupported parameter。
    if !reasoning_enabled && !is_openai_reasoning_model(&req.model) {
        if let Some(temp) = req.temperature {
            obj.insert("temperature".into(), json!(temp));
        }
        if let Some(top_p) = req.top_p {
            obj.insert("top_p".into(), json!(top_p));
        }
    }

    if let Some(tier) = &req.service_tier {
        obj.insert("service_tier".into(), json!(tier));
    }
    if let Some(key) = &req.prompt_cache_key {
        obj.insert("prompt_cache_key".into(), json!(key));
    }
    if let Some(format) = &req.response_format {
        obj.insert(
            "text".into(),
            json!({"format": encode_responses_text_format(format)}),
        );
    }

    Value::Object(obj)
}

fn encode_responses_input_file(source: &DocumentSource, filename: Option<&str>) -> Value {
    let mut m = Map::new();
    m.insert("type".into(), json!("input_file"));
    if let Some(name) = filename.filter(|s| !s.is_empty()) {
        m.insert("filename".into(), json!(name));
    }
    match source {
        DocumentSource::Base64 { media_type, data } => {
            m.insert(
                "file_data".into(),
                json!(format!("data:{media_type};base64,{data}")),
            );
        }
        DocumentSource::Url(url) => {
            m.insert("file_url".into(), json!(url));
        }
    }
    Value::Object(m)
}

fn encode_tool_result_item(tool_call_id: &str, content: &[IrToolResultContent]) -> Value {
    let has_rich = content.iter().any(|c| {
        matches!(
            c,
            IrToolResultContent::Image(_) | IrToolResultContent::Document { .. }
        )
    });
    let output = if !has_rich {
        let text = content
            .iter()
            .filter_map(|c| match c {
                IrToolResultContent::Text(t) => Some(t.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        Value::String(text)
    } else {
        Value::Array(
            content
                .iter()
                .map(|c| match c {
                    IrToolResultContent::Text(t) => json!({"type": "input_text", "text": t}),
                    IrToolResultContent::Image(src) => json!({
                        "type": "input_image",
                        "image_url": src.to_data_uri_or_url()
                    }),
                    IrToolResultContent::Document { source, filename } => {
                        encode_responses_input_file(source, filename.as_deref())
                    }
                })
                .collect(),
        )
    };
    json!({
        "type": "function_call_output",
        "call_id": safe_openai_call_id(tool_call_id),
        "output": output
    })
}

/// 解码非流式 OpenAI Responses API JSON 响应到统一 IR。
pub fn decode_response(value: &Value) -> anyhow::Result<IrResponse> {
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
    let mut parts = Vec::new();
    let mut has_tool_call = false;

    if let Some(output) = value.get("output").and_then(Value::as_array) {
        for item in output {
            match item.get("type").and_then(Value::as_str) {
                Some("reasoning") => {
                    let mut text = String::new();
                    if let Some(summary) = item.get("summary").and_then(Value::as_array) {
                        for s in summary {
                            if let Some(t) = s.get("text").and_then(Value::as_str) {
                                if !text.is_empty() {
                                    text.push('\n');
                                }
                                text.push_str(t);
                            }
                        }
                    }
                    let sealed = item
                        .get("encrypted_content")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && !is_local_encrypted_content(s))
                        .map(ToOwned::to_owned);
                    if !text.is_empty() || sealed.is_some() {
                        parts.push(IrPart::Thinking {
                            text,
                            signature: None,
                            redacted_data: None,
                            sealed_responses_content: sealed,
                        });
                    }
                }
                Some("message") => {
                    if let Some(content) = item.get("content").and_then(Value::as_array) {
                        for block in content {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                parts.push(IrPart::Text {
                                    text: t.to_string(),
                                    cache_control: None,
                                });
                            }
                            if let Some(anns) = block.get("annotations").and_then(Value::as_array) {
                                for ann in anns {
                                    if ann.get("type").and_then(Value::as_str)
                                        == Some("url_citation")
                                    {
                                        if let Some(url) = ann.get("url").and_then(Value::as_str) {
                                            parts.push(IrPart::Citation(IrCitation {
                                                url: url.to_string(),
                                                title: ann
                                                    .get("title")
                                                    .and_then(Value::as_str)
                                                    .map(ToOwned::to_owned),
                                                cited_text: None,
                                            }));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                Some("function_call") => {
                    has_tool_call = true;
                    let call_id = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let arguments = match item.get("arguments") {
                        Some(Value::String(s)) => s.clone(),
                        Some(other) => other.to_string(),
                        None => "{}".to_string(),
                    };
                    parts.push(IrPart::ToolCall {
                        id: call_id,
                        name,
                        arguments,
                        thought_signature: None,
                    });
                }
                Some("custom_tool_call") => {
                    has_tool_call = true;
                    let call_id = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let raw_input = match item.get("input") {
                        Some(Value::String(s)) => s.clone(),
                        Some(other) => other.to_string(),
                        None => String::new(),
                    };
                    parts.push(IrPart::ToolCall {
                        id: call_id,
                        name,
                        arguments: json!({"input": raw_input}).to_string(),
                        thought_signature: None,
                    });
                }
                _ => {}
            }
        }
    }

    let status = value
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("completed");
    let incomplete_reason = value
        .pointer("/incomplete_details/reason")
        .and_then(Value::as_str);
    let stop_reason = if status == "incomplete" {
        if incomplete_reason == Some("content_filter") {
            IrStopReason::ContentFilter
        } else {
            IrStopReason::MaxTokens
        }
    } else if has_tool_call {
        IrStopReason::ToolUse
    } else {
        IrStopReason::EndTurn
    };

    let usage = decode_responses_usage(value.get("usage"));

    Ok(IrResponse {
        id: if id.is_empty() {
            generate_id("resp")
        } else {
            id
        },
        model,
        parts,
        stop_reason,
        usage,
    })
}

/// 将统一 IR 响应编码为非流式 OpenAI Responses API JSON。
pub fn encode_response(resp: &IrResponse) -> Value {
    encode_response_with_context(resp, &ProtocolCodecContext::default())
}

pub fn encode_response_with_custom_tools(
    resp: &IrResponse,
    custom_tools: &HashSet<String>,
) -> Value {
    let ctx = ProtocolCodecContext {
        tool_catalog: ToolCatalog::from_custom_names(custom_tools.clone()),
        issuer: None,
        model: resp.model.clone(),
    };
    encode_response_with_context(resp, &ctx)
}

pub fn encode_response_with_context(resp: &IrResponse, ctx: &ProtocolCodecContext) -> Value {
    // Anthropic `pause_turn` 不能当成正常完成，直接返回失败响应。
    if matches!(&resp.stop_reason, IrStopReason::Other(s) if s == "pause_turn") {
        return json!({
            "id": ensure_resp_id_prefix(&resp.id),
            "object": "response",
            "created_at": unix_now_seconds(),
            "status": "failed",
            "model": resp.model,
            "error": {
                "code": "pause_turn",
                "message": "Anthropic pause_turn requires upstream continuation, which this cross-protocol bridge cannot auto-resume."
            },
            "output": [],
            "usage": encode_responses_usage(&resp.usage)
        });
    }

    let is_truncated = matches!(
        resp.stop_reason,
        IrStopReason::MaxTokens | IrStopReason::ContentFilter
    );
    let msg_status = if is_truncated {
        "incomplete"
    } else {
        "completed"
    };
    let effective_model = if !resp.model.is_empty() {
        resp.model.as_str()
    } else {
        ctx.model.as_str()
    };

    let mut output = Vec::new();
    let mut text_blocks: Vec<Value> = Vec::new();
    let mut pending_annotations: Vec<Value> = Vec::new();

    for part in &resp.parts {
        match part {
            IrPart::Thinking {
                text,
                signature,
                redacted_data,
                sealed_responses_content,
            } => {
                let mut item = Map::new();
                item.insert("id".into(), json!(generate_id("rs")));
                item.insert("type".into(), json!("reasoning"));
                item.insert("status".into(), json!("completed"));
                item.insert(
                    "summary".into(),
                    if text.is_empty() {
                        json!([])
                    } else {
                        json!([{"type": "summary_text", "text": text}])
                    },
                );
                if let Some(sealed) = sealed_responses_content {
                    item.insert("encrypted_content".into(), json!(sealed));
                } else if signature.is_some() || redacted_data.is_some() {
                    let payload = build_thinking_envelope_json(
                        text,
                        signature.as_deref(),
                        redacted_data.as_deref(),
                        ctx.issuer.as_deref(),
                        effective_model,
                    );
                    item.insert(
                        "encrypted_content".into(),
                        json!(format!("{ELVES_SIG_PREFIX}{payload}")),
                    );
                }
                output.push(Value::Object(item));
            }
            IrPart::ServerContent { raw } => {
                output.push(json!({
                    "id": generate_id("rs"),
                    "type": "reasoning",
                    "status": "completed",
                    "summary": [],
                    "encrypted_content": encode_server_content_envelope(raw)
                }));
            }
            IrPart::Text { text, .. } => {
                text_blocks.push(json!({
                    "type": "output_text",
                    "text": text,
                    "annotations": []
                }));
            }
            IrPart::Citation(cit) => {
                pending_annotations.push(encode_url_citation(cit));
            }
            IrPart::ToolCall {
                id,
                name,
                arguments,
                ..
            } => {
                // `max_tokens` / `content_filter` 截断响应绝不发布半截可执行工具调用。
                if is_truncated {
                    continue;
                }
                // 上游返回客户端 `web_search` 调用但既无 MCP 兜底也无法通过 `tool_search` 发现时，显式返回失败避免死循环。
                if ctx.tool_catalog.is_web_search_alias(name)
                    && !ctx.tool_catalog.can_execute_client_web_search()
                {
                    return json!({
                        "id": ensure_resp_id_prefix(&resp.id),
                        "object": "response",
                        "created_at": unix_now_seconds(),
                        "status": "failed",
                        "model": resp.model,
                        "error": {
                            "code": "web_search_unavailable",
                            "message": WEB_SEARCH_UNAVAILABLE_ERROR
                        },
                        "output": [],
                        "usage": encode_responses_usage(&resp.usage)
                    });
                }
                if !text_blocks.is_empty() {
                    attach_annotations(&mut text_blocks, &mut pending_annotations);
                    output.push(json!({
                        "id": generate_id("msg"),
                        "type": "message",
                        "status": msg_status,
                        "role": "assistant",
                        "content": std::mem::take(&mut text_blocks)
                    }));
                }
                output.push(build_responses_tool_call_item(
                    id,
                    name,
                    arguments,
                    &ctx.tool_catalog,
                ));
            }
            _ => {}
        }
    }

    if !text_blocks.is_empty() {
        attach_annotations(&mut text_blocks, &mut pending_annotations);
        output.push(json!({
            "id": generate_id("msg"),
            "type": "message",
            "status": msg_status,
            "role": "assistant",
            "content": text_blocks
        }));
    }

    let (status, incomplete_details) = match resp.stop_reason {
        IrStopReason::MaxTokens => ("incomplete", json!({"reason": "max_output_tokens"})),
        IrStopReason::ContentFilter => ("incomplete", json!({"reason": "content_filter"})),
        _ => ("completed", Value::Null),
    };

    json!({
        "id": ensure_resp_id_prefix(&resp.id),
        "object": "response",
        "created_at": unix_now_seconds(),
        "status": status,
        "incomplete_details": incomplete_details,
        "model": resp.model,
        "parallel_tool_calls": true,
        "tools": [],
        "tool_choice": "auto",
        "output": output,
        "usage": encode_responses_usage(&resp.usage)
    })
}

fn build_thinking_envelope_json(
    text: &str,
    signature: Option<&str>,
    redacted_data: Option<&str>,
    issuer: Option<&str>,
    model: &str,
) -> Value {
    let mut map = Map::new();
    map.insert("text".into(), json!(text));
    map.insert("signature".into(), json!(signature));
    map.insert("redacted_data".into(), json!(redacted_data));
    if let Some(iss) = issuer.filter(|s| !s.is_empty()) {
        map.insert("issuer".into(), json!(iss));
    }
    if !model.trim().is_empty() {
        map.insert("model".into(), json!(normalized_model_slug(model)));
    }
    Value::Object(map)
}

fn encode_url_citation(cit: &IrCitation) -> Value {
    let mut m = Map::new();
    m.insert("type".into(), json!("url_citation"));
    m.insert("url".into(), json!(cit.url));
    if let Some(title) = cit.title.as_deref().filter(|s| !s.is_empty()) {
        m.insert("title".into(), json!(title));
    }
    Value::Object(m)
}

fn attach_annotations(text_blocks: &mut [Value], pending: &mut Vec<Value>) {
    if pending.is_empty() {
        return;
    }
    if let Some(last) = text_blocks.last_mut() {
        if let Some(arr) = last.get_mut("annotations").and_then(Value::as_array_mut) {
            arr.append(pending);
        }
    }
}

/// 按请求级 `ToolCatalog` 将工具调用还原为合规 Responses output item：
/// - `web_search` -> MCP 搜索 fallback（带 `namespace` 与对应 query 参数）或 `tool_search_call`；
/// - `tool_search` -> `tool_search_call` (`execution: "client"`)；
/// - `custom` -> `custom_tool_call`（还原原名与 `namespace`，解包 `{"input": "..."}`）；
/// - 普通 `function` -> `function_call`（还原原名与 `namespace`，V2 `collaboration` 补 `encrypted_function_args: []`）。
fn build_responses_tool_call_item(
    id: &str,
    alias: &str,
    arguments: &str,
    catalog: &ToolCatalog,
) -> Value {
    let call_id = safe_openai_call_id(id);
    if catalog.is_web_search_alias(alias) {
        if let Some(fallback) = &catalog.web_search_fallback {
            let mut item = json!({
                "id": generate_id("fc"),
                "type": "function_call",
                "status": "completed",
                "call_id": call_id,
                "name": fallback.name,
                "arguments": build_web_search_fallback_arguments(arguments, fallback)
            });
            if let Some(ns) = fallback.namespace.as_deref().filter(|s| !s.is_empty()) {
                item["namespace"] = json!(ns);
            }
            return item;
        }
        return json!({
            "id": generate_id("tsc"),
            "type": "tool_search_call",
            "status": "completed",
            "call_id": call_id,
            "execution": "client",
            "arguments": {"query": WEB_SEARCH_DISCOVERY_QUERY}
        });
    }
    if catalog.is_tool_search_alias(alias) {
        return json!({
            "id": generate_id("tsc"),
            "type": "tool_search_call",
            "status": "completed",
            "call_id": call_id,
            "execution": "client",
            "arguments": parse_tool_args_object(arguments)
        });
    }

    let entry = catalog.entry(alias);
    let orig_name = entry.map(|e| e.original_name.as_str()).unwrap_or(alias);
    let namespace = entry.and_then(|e| e.namespace.as_deref());
    let is_custom = entry.is_some_and(|e| e.is_custom);
    let is_collaboration = entry.is_some_and(|e| e.is_collaboration);

    if is_custom {
        let mut item = json!({
            "id": catalog.custom_tool_item_id(alias, &call_id),
            "type": "custom_tool_call",
            "status": "completed",
            "call_id": call_id,
            "name": orig_name,
            "input": catalog.reconstruct_custom_input(alias, arguments)
        });
        if let Some(ns) = namespace.filter(|s| !s.is_empty()) {
            item["namespace"] = json!(ns);
        }
        return item;
    }

    let args = if arguments.trim().is_empty() {
        "{}".to_string()
    } else {
        arguments.to_string()
    };
    let mut item = json!({
        "id": generate_id("fc"),
        "type": "function_call",
        "status": "completed",
        "call_id": call_id,
        "name": orig_name,
        "arguments": args
    });
    if let Some(ns) = namespace.filter(|s| !s.is_empty()) {
        item["namespace"] = json!(ns);
    }
    if is_collaboration {
        item["encrypted_function_args"] = json!([]);
    }
    item
}

fn ensure_resp_id_prefix(id: &str) -> String {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return generate_id("resp");
    }
    if trimmed.starts_with("resp_") {
        trimmed.to_string()
    } else {
        format!("resp_{trimmed}")
    }
}

fn unix_now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn decode_responses_usage(usage: Option<&Value>) -> IrUsage {
    let Some(u) = usage else {
        return IrUsage::default();
    };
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
        .pointer("/input_tokens_details/cache_write_tokens")
        .or_else(|| u.get("cache_creation_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or_else(|| c5.saturating_add(c1h));
    IrUsage {
        input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
        output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
        cached_input_tokens: u
            .pointer("/input_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_creation_input_tokens: cache_write,
        cache_creation_5m_input_tokens: c5,
        cache_creation_1h_input_tokens: c1h,
        reasoning_tokens: u
            .pointer("/output_tokens_details/reasoning_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        server_tool_use: u.get("server_tool_use").cloned(),
    }
}

pub fn encode_responses_usage(usage: &IrUsage) -> Value {
    let total = usage.input_tokens.saturating_add(usage.output_tokens);
    let cache_write = usage.effective_cache_creation_tokens();
    let mut input_details = Map::new();
    input_details.insert("cached_tokens".into(), json!(usage.cached_input_tokens));
    input_details.insert("cache_write_tokens".into(), json!(cache_write));

    let mut root = Map::new();
    root.insert("input_tokens".into(), json!(usage.input_tokens));
    root.insert("input_tokens_details".into(), Value::Object(input_details));
    root.insert("output_tokens".into(), json!(usage.output_tokens));
    root.insert(
        "output_tokens_details".into(),
        json!({"reasoning_tokens": usage.reasoning_tokens}),
    );
    root.insert("total_tokens".into(), json!(total));

    if cache_write > 0 {
        root.insert("cache_creation_input_tokens".into(), json!(cache_write));
    }
    if usage.cache_creation_5m_input_tokens > 0 || usage.cache_creation_1h_input_tokens > 0 {
        root.insert(
            "cache_creation_5m_input_tokens".into(),
            json!(usage.cache_creation_5m_input_tokens),
        );
        root.insert(
            "cache_creation_1h_input_tokens".into(),
            json!(usage.cache_creation_1h_input_tokens),
        );
        root.insert(
            "cache_creation".into(),
            json!({
                "ephemeral_5m_input_tokens": usage.cache_creation_5m_input_tokens,
                "ephemeral_1h_input_tokens": usage.cache_creation_1h_input_tokens
            }),
        );
        if let Some(ttl) = usage.cache_ttl_label() {
            root.insert("cache_ttl".into(), json!(ttl));
        }
    }
    if let Some(stu) = &usage.server_tool_use {
        root.insert("server_tool_use".into(), stu.clone());
    }
    Value::Object(root)
}

/// 将上游 Responses SSE 事件解码为统一 IR 事件序列。
#[derive(Debug, Default)]
pub struct ResponsesStreamDecoder {
    next_tool_index: usize,
    output_index_to_tool: HashMap<usize, usize>,
    tool_sent_delta: HashSet<usize>,
    tool_closed: HashSet<usize>,
    has_tool_calls: bool,
    saw_terminal: bool,
    emitted_done: bool,
}

impl ResponsesStreamDecoder {
    pub fn decode_frame(&mut self, event: Option<&str>, data: &str) -> Vec<IrEvent> {
        let trimmed = data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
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
            "response.created" => {
                let id = value
                    .pointer("/response/id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let model = value
                    .pointer("/response/model")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                vec![IrEvent::Start {
                    id,
                    model,
                    usage: None,
                }]
            }
            "response.output_text.delta" => value
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| vec![IrEvent::TextDelta(s.to_string())])
                .unwrap_or_default(),
            "response.output_text.annotation.added" => {
                if let Some(ann) = value.get("annotation") {
                    if ann.get("type").and_then(Value::as_str) == Some("url_citation") {
                        if let Some(url) = ann.get("url").and_then(Value::as_str) {
                            return vec![IrEvent::Citation(IrCitation {
                                url: url.to_string(),
                                title: ann
                                    .get("title")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned),
                                cited_text: None,
                            })];
                        }
                    }
                }
                Vec::new()
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => value
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| vec![IrEvent::ThinkingDelta(s.to_string())])
                .unwrap_or_default(),
            "response.reasoning_summary_part.done" => vec![IrEvent::ThinkingDone],
            "response.output_item.added" => {
                let Some(item) = value.get("item") else {
                    return Vec::new();
                };
                let item_type = item.get("type").and_then(Value::as_str);
                if matches!(item_type, Some("function_call" | "custom_tool_call")) {
                    let out_idx = value
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .unwrap_or(self.next_tool_index as u64)
                        as usize;
                    let tool_idx = self.next_tool_index;
                    self.next_tool_index += 1;
                    self.output_index_to_tool.insert(out_idx, tool_idx);
                    self.has_tool_calls = true;
                    let id = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| generate_id("call"));
                    let name = item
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
                    if item_type == Some("function_call") {
                        if let Some(args) = item
                            .get("arguments")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            self.tool_sent_delta.insert(tool_idx);
                            events.push(IrEvent::ToolCallArgsDelta {
                                index: tool_idx,
                                delta: args.to_string(),
                            });
                        }
                    } else if let Some(raw_in) = item
                        .get("input")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        self.tool_sent_delta.insert(tool_idx);
                        events.push(IrEvent::ToolCallArgsDelta {
                            index: tool_idx,
                            delta: json!({"input": raw_in}).to_string(),
                        });
                    }
                    return events;
                }
                Vec::new()
            }
            "response.function_call_arguments.delta" => {
                let out_idx = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let Some(&tool_idx) = self.output_index_to_tool.get(&out_idx) else {
                    return Vec::new();
                };
                value
                    .get("delta")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|s| {
                        self.tool_sent_delta.insert(tool_idx);
                        vec![IrEvent::ToolCallArgsDelta {
                            index: tool_idx,
                            delta: s.to_string(),
                        }]
                    })
                    .unwrap_or_default()
            }
            "response.function_call_arguments.done" => {
                let out_idx = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let Some(&tool_idx) = self.output_index_to_tool.get(&out_idx) else {
                    return Vec::new();
                };
                let mut events = Vec::new();
                if !self.tool_sent_delta.contains(&tool_idx) {
                    if let Some(args) = value
                        .get("arguments")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        self.tool_sent_delta.insert(tool_idx);
                        events.push(IrEvent::ToolCallArgsDelta {
                            index: tool_idx,
                            delta: args.to_string(),
                        });
                    }
                }
                if self.tool_closed.insert(tool_idx) {
                    events.push(IrEvent::ToolCallDone { index: tool_idx });
                }
                events
            }
            "response.custom_tool_call_input.done" => {
                let out_idx = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let Some(&tool_idx) = self.output_index_to_tool.get(&out_idx) else {
                    return Vec::new();
                };
                let mut events = Vec::new();
                if !self.tool_sent_delta.contains(&tool_idx) {
                    if let Some(raw_in) = value.get("input").and_then(Value::as_str) {
                        self.tool_sent_delta.insert(tool_idx);
                        events.push(IrEvent::ToolCallArgsDelta {
                            index: tool_idx,
                            delta: json!({"input": raw_in}).to_string(),
                        });
                    }
                }
                if self.tool_closed.insert(tool_idx) {
                    events.push(IrEvent::ToolCallDone { index: tool_idx });
                }
                events
            }
            "response.output_item.done" => {
                let out_idx = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let Some(item) = value.get("item") else {
                    return Vec::new();
                };
                let item_type = item.get("type").and_then(Value::as_str);
                if matches!(item_type, Some("function_call" | "custom_tool_call")) {
                    let mut events = Vec::new();
                    let tool_idx = if let Some(&existing) = self.output_index_to_tool.get(&out_idx)
                    {
                        existing
                    } else {
                        let idx = self.next_tool_index;
                        self.next_tool_index += 1;
                        self.output_index_to_tool.insert(out_idx, idx);
                        self.has_tool_calls = true;
                        let id = item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| generate_id("call"));
                        let name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        events.push(IrEvent::ToolCallStart {
                            index: idx,
                            id,
                            name,
                            thought_signature: None,
                        });
                        idx
                    };
                    if !self.tool_sent_delta.contains(&tool_idx) {
                        let full_args = if item_type == Some("custom_tool_call") {
                            item.get("input")
                                .and_then(Value::as_str)
                                .map(|s| json!({"input": s}).to_string())
                        } else {
                            item.get("arguments")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(ToOwned::to_owned)
                        };
                        if let Some(args) = full_args {
                            self.tool_sent_delta.insert(tool_idx);
                            events.push(IrEvent::ToolCallArgsDelta {
                                index: tool_idx,
                                delta: args,
                            });
                        }
                    }
                    if self.tool_closed.insert(tool_idx) {
                        events.push(IrEvent::ToolCallDone { index: tool_idx });
                    }
                    return events;
                }
                Vec::new()
            }
            "response.completed" | "response.done" | "response.incomplete" => {
                self.saw_terminal = true;
                self.emitted_done = true;
                let resp_status = value
                    .pointer("/response/status")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let embedded_err = value.pointer("/response/error").filter(|v| !v.is_null());
                if resp_status == "failed" || embedded_err.is_some() {
                    let code = embedded_err
                        .and_then(|e| e.get("code").and_then(Value::as_str))
                        .map(ToOwned::to_owned);
                    let message = embedded_err
                        .and_then(|e| e.get("message").and_then(Value::as_str))
                        .unwrap_or("upstream responses failed")
                        .to_string();
                    return vec![IrEvent::Error { code, message }];
                }

                let usage = decode_responses_usage(value.pointer("/response/usage"));
                let incomplete_reason = value
                    .pointer("/response/incomplete_details/reason")
                    .and_then(Value::as_str);
                let stop_reason = if kind == "response.incomplete" || resp_status == "incomplete" {
                    if incomplete_reason == Some("content_filter") {
                        IrStopReason::ContentFilter
                    } else {
                        IrStopReason::MaxTokens
                    }
                } else if self.has_tool_calls {
                    IrStopReason::ToolUse
                } else {
                    IrStopReason::EndTurn
                };
                vec![IrEvent::Done {
                    stop_reason,
                    usage: (!usage.is_empty()).then_some(usage),
                }]
            }
            "response.failed" | "error" => {
                self.saw_terminal = true;
                self.emitted_done = true;
                let code = value
                    .pointer("/response/error/code")
                    .or_else(|| value.pointer("/error/code"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let message = value
                    .pointer("/response/error/message")
                    .or_else(|| value.pointer("/error/message"))
                    .and_then(Value::as_str)
                    .unwrap_or("upstream responses error")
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
        // 上游未发出任何终态事件即断流：必须报错，绝不伪造正常完成。
        if !self.saw_terminal {
            return vec![IrEvent::Error {
                code: Some("incomplete_upstream_stream".to_string()),
                message: "上游 Responses 流在收到 response.completed 前意外中断".to_string(),
            }];
        }
        vec![IrEvent::Done {
            stop_reason: if self.has_tool_calls {
                IrStopReason::ToolUse
            } else {
                IrStopReason::EndTurn
            },
            usage: None,
        }]
    }
}

/// 将统一 IR 事件编码为合规的 OpenAI Responses API SSE 流。
pub struct ResponsesStreamEncoder {
    response_id: String,
    model: String,
    created_at: u64,
    ctx: ProtocolCodecContext,
    started: bool,
    finished: bool,
    sequence: u64,
    next_output_index: usize,
    output_items: Vec<Value>,
    // 活跃的思考块状态
    reasoning_index: Option<usize>,
    reasoning_item_id: Option<String>,
    reasoning_text: String,
    reasoning_signature: Option<String>,
    reasoning_has_summary_part: bool,
    // 活跃的文本消息状态
    message_index: Option<usize>,
    message_item_id: Option<String>,
    message_text: String,
    message_annotations: Vec<Value>,
    // 活跃的工具调用状态（按 IR index 映射）
    tool_calls: HashMap<usize, ActiveToolCall>,
    usage: IrUsage,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ActiveToolKind {
    Function,
    Custom,
    ToolSearch,
    WebSearchFallback,
}

struct ActiveToolCall {
    output_index: usize,
    item_id: String,
    call_id: String,
    alias: String,
    display_name: String,
    namespace: Option<String>,
    kind: ActiveToolKind,
    is_collaboration: bool,
    arguments: String,
    closed: bool,
}

impl ResponsesStreamEncoder {
    pub fn new(default_model: String) -> Self {
        Self::with_context(
            default_model.clone(),
            ProtocolCodecContext {
                model: default_model,
                ..ProtocolCodecContext::default()
            },
        )
    }

    pub fn with_custom_tools(default_model: String, custom_tools: HashSet<String>) -> Self {
        Self::with_context(
            default_model.clone(),
            ProtocolCodecContext {
                tool_catalog: ToolCatalog::from_custom_names(custom_tools),
                issuer: None,
                model: default_model,
            },
        )
    }

    pub fn with_context(default_model: String, ctx: ProtocolCodecContext) -> Self {
        Self {
            response_id: generate_id("resp"),
            model: default_model,
            created_at: unix_now_seconds(),
            ctx,
            started: false,
            finished: false,
            sequence: 0,
            next_output_index: 0,
            output_items: Vec::new(),
            reasoning_index: None,
            reasoning_item_id: None,
            reasoning_text: String::new(),
            reasoning_signature: None,
            reasoning_has_summary_part: false,
            message_index: None,
            message_item_id: None,
            message_text: String::new(),
            message_annotations: Vec::new(),
            tool_calls: HashMap::new(),
            usage: IrUsage::default(),
        }
    }

    fn emit(&mut self, event_type: &str, mut payload: Value) -> Vec<u8> {
        let seq = self.sequence;
        self.sequence += 1;
        if let Some(map) = payload.as_object_mut() {
            map.insert("type".into(), json!(event_type));
            map.insert("sequence_number".into(), json!(seq));
        }
        format_sse_frame(Some(event_type), &payload.to_string())
    }

    fn ensure_started(&mut self, out: &mut Vec<Vec<u8>>) {
        if self.started {
            return;
        }
        self.started = true;
        let base_resp = json!({
            "id": self.response_id,
            "object": "response",
            "created_at": self.created_at,
            "status": "in_progress",
            "incomplete_details": Value::Null,
            "model": self.model,
            "parallel_tool_calls": true,
            "tools": [],
            "tool_choice": "auto",
            "output": []
        });
        out.push(self.emit("response.created", json!({"response": base_resp})));
        out.push(self.emit("response.in_progress", json!({"response": base_resp})));
    }

    fn open_reasoning_if_needed(&mut self, with_summary_part: bool, out: &mut Vec<Vec<u8>>) {
        if self.reasoning_index.is_none() {
            self.close_message("completed", out);
            let output_index = self.next_output_index;
            self.next_output_index += 1;
            let item_id = generate_id("rs");
            self.reasoning_index = Some(output_index);
            self.reasoning_item_id = Some(item_id.clone());
            self.reasoning_has_summary_part = false;
            out.push(self.emit(
                "response.output_item.added",
                json!({
                    "output_index": output_index,
                    "item": {
                        "id": item_id,
                        "type": "reasoning",
                        "status": "in_progress",
                        "summary": []
                    }
                }),
            ));
        }
        if with_summary_part && !self.reasoning_has_summary_part {
            self.reasoning_has_summary_part = true;
            let output_index = self.reasoning_index.unwrap();
            let item_id = self.reasoning_item_id.clone().unwrap();
            out.push(self.emit(
                "response.reasoning_summary_part.added",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "summary_index": 0,
                    "part": {"type": "summary_text", "text": ""}
                }),
            ));
        }
    }

    fn close_reasoning(&mut self, out: &mut Vec<Vec<u8>>) {
        let Some(output_index) = self.reasoning_index.take() else {
            return;
        };
        let item_id = self
            .reasoning_item_id
            .take()
            .unwrap_or_else(|| generate_id("rs"));
        let text = std::mem::take(&mut self.reasoning_text);
        let signature = self.reasoning_signature.take();
        let had_summary_part = std::mem::take(&mut self.reasoning_has_summary_part);

        if had_summary_part {
            out.push(self.emit(
                "response.reasoning_summary_text.done",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "summary_index": 0,
                    "text": text
                }),
            ));
            out.push(self.emit(
                "response.reasoning_summary_part.done",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "summary_index": 0,
                    "part": {"type": "summary_text", "text": text}
                }),
            ));
        }

        let mut item = Map::new();
        item.insert("id".into(), json!(item_id));
        item.insert("type".into(), json!("reasoning"));
        item.insert("status".into(), json!("completed"));
        item.insert(
            "summary".into(),
            if text.is_empty() {
                json!([])
            } else {
                json!([{"type": "summary_text", "text": text}])
            },
        );
        if let Some(sig) = signature.as_deref().filter(|s| !s.is_empty()) {
            let payload = build_thinking_envelope_json(
                &text,
                Some(sig),
                None,
                self.ctx.issuer.as_deref(),
                &self.model,
            );
            item.insert(
                "encrypted_content".into(),
                json!(format!("{ELVES_SIG_PREFIX}{payload}")),
            );
        }
        let item_val = Value::Object(item);
        self.output_items.push(item_val.clone());
        out.push(self.emit(
            "response.output_item.done",
            json!({"output_index": output_index, "item": item_val}),
        ));
    }

    fn close_message(&mut self, msg_status: &str, out: &mut Vec<Vec<u8>>) {
        let Some(output_index) = self.message_index.take() else {
            return;
        };
        let item_id = self
            .message_item_id
            .take()
            .unwrap_or_else(|| generate_id("msg"));
        let text = std::mem::take(&mut self.message_text);
        let annotations = std::mem::take(&mut self.message_annotations);

        out.push(self.emit(
            "response.output_text.done",
            json!({
                "item_id": item_id,
                "output_index": output_index,
                "content_index": 0,
                "text": text
            }),
        ));
        let part = json!({
            "type": "output_text",
            "text": text,
            "annotations": annotations
        });
        out.push(self.emit(
            "response.content_part.done",
            json!({
                "item_id": item_id,
                "output_index": output_index,
                "content_index": 0,
                "part": part
            }),
        ));
        let item_val = json!({
            "id": item_id,
            "type": "message",
            "status": msg_status,
            "role": "assistant",
            "content": [part]
        });
        self.output_items.push(item_val.clone());
        out.push(self.emit(
            "response.output_item.done",
            json!({"output_index": output_index, "item": item_val}),
        ));
    }

    fn close_tool_call(&mut self, ir_index: usize, out: &mut Vec<Vec<u8>>) {
        let Some(tc) = self.tool_calls.get_mut(&ir_index) else {
            return;
        };
        if tc.closed {
            return;
        }
        tc.closed = true;
        let output_index = tc.output_index;
        let item_id = tc.item_id.clone();
        let call_id = tc.call_id.clone();
        let alias = tc.alias.clone();
        let display_name = tc.display_name.clone();
        let namespace = tc.namespace.clone();
        let kind = tc.kind;
        let is_collaboration = tc.is_collaboration;
        let raw_arguments = tc.arguments.clone();

        match kind {
            ActiveToolKind::Custom => {
                let input_str = self
                    .ctx
                    .tool_catalog
                    .reconstruct_custom_input(&alias, &raw_arguments);
                if !input_str.is_empty() {
                    out.push(self.emit(
                        "response.custom_tool_call_input.delta",
                        json!({
                            "item_id": item_id,
                            "output_index": output_index,
                            "delta": input_str
                        }),
                    ));
                }
                out.push(self.emit(
                    "response.custom_tool_call_input.done",
                    json!({
                        "item_id": item_id,
                        "output_index": output_index,
                        "input": input_str
                    }),
                ));
                let mut item_val = json!({
                    "id": item_id,
                    "type": "custom_tool_call",
                    "status": "completed",
                    "call_id": call_id,
                    "name": display_name,
                    "input": input_str
                });
                if let Some(ns) = namespace.as_deref().filter(|s| !s.is_empty()) {
                    item_val["namespace"] = json!(ns);
                }
                self.output_items.push(item_val.clone());
                out.push(self.emit(
                    "response.output_item.done",
                    json!({"output_index": output_index, "item": item_val}),
                ));
            }
            ActiveToolKind::ToolSearch => {
                let args_obj = if self.ctx.tool_catalog.is_web_search_alias(&alias) {
                    json!({"query": WEB_SEARCH_DISCOVERY_QUERY})
                } else {
                    parse_tool_args_object(&raw_arguments)
                };
                let item_val = json!({
                    "id": item_id,
                    "type": "tool_search_call",
                    "status": "completed",
                    "call_id": call_id,
                    "execution": "client",
                    "arguments": args_obj
                });
                self.output_items.push(item_val.clone());
                out.push(self.emit(
                    "response.output_item.done",
                    json!({"output_index": output_index, "item": item_val}),
                ));
            }
            ActiveToolKind::WebSearchFallback => {
                let arguments = self
                    .ctx
                    .tool_catalog
                    .web_search_fallback
                    .as_ref()
                    .map(|fb| build_web_search_fallback_arguments(&raw_arguments, fb))
                    .unwrap_or_else(|| "{}".to_string());
                out.push(self.emit(
                    "response.function_call_arguments.delta",
                    json!({
                        "item_id": item_id,
                        "output_index": output_index,
                        "delta": arguments
                    }),
                ));
                out.push(self.emit(
                    "response.function_call_arguments.done",
                    json!({
                        "item_id": item_id,
                        "output_index": output_index,
                        "arguments": arguments
                    }),
                ));
                let mut item_val = json!({
                    "id": item_id,
                    "type": "function_call",
                    "status": "completed",
                    "call_id": call_id,
                    "name": display_name,
                    "arguments": arguments
                });
                if let Some(ns) = namespace.as_deref().filter(|s| !s.is_empty()) {
                    item_val["namespace"] = json!(ns);
                }
                self.output_items.push(item_val.clone());
                out.push(self.emit(
                    "response.output_item.done",
                    json!({"output_index": output_index, "item": item_val}),
                ));
            }
            ActiveToolKind::Function => {
                let arguments = if raw_arguments.trim().is_empty() {
                    "{}".to_string()
                } else {
                    raw_arguments
                };
                out.push(self.emit(
                    "response.function_call_arguments.done",
                    json!({
                        "item_id": item_id,
                        "output_index": output_index,
                        "arguments": arguments
                    }),
                ));
                let mut item_val = json!({
                    "id": item_id,
                    "type": "function_call",
                    "status": "completed",
                    "call_id": call_id,
                    "name": display_name,
                    "arguments": arguments
                });
                if let Some(ns) = namespace.as_deref().filter(|s| !s.is_empty()) {
                    item_val["namespace"] = json!(ns);
                }
                if is_collaboration {
                    item_val["encrypted_function_args"] = json!([]);
                }
                self.output_items.push(item_val.clone());
                out.push(self.emit(
                    "response.output_item.done",
                    json!({"output_index": output_index, "item": item_val}),
                ));
            }
        }
    }

    pub fn encode_event(&mut self, event: IrEvent) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        if self.finished {
            return out;
        }

        match event {
            IrEvent::Start { id, model, usage } => {
                if !id.is_empty() {
                    self.response_id = ensure_resp_id_prefix(&id);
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
                self.open_reasoning_if_needed(true, &mut out);
                self.reasoning_text.push_str(&delta);
                let output_index = self.reasoning_index.unwrap();
                let item_id = self.reasoning_item_id.clone().unwrap();
                out.push(self.emit(
                    "response.reasoning_summary_text.delta",
                    json!({
                        "item_id": item_id,
                        "output_index": output_index,
                        "summary_index": 0,
                        "delta": delta
                    }),
                ));
            }
            IrEvent::ThinkingSignature(sig) => {
                self.ensure_started(&mut out);
                // 兼容 Claude 4.7+ 无文本纯签名 thinking 块：即使未收到 ThinkingDelta 也打开 reasoning item 以保留签名。
                self.open_reasoning_if_needed(false, &mut out);
                self.reasoning_signature
                    .get_or_insert_with(String::new)
                    .push_str(&sig);
            }
            IrEvent::ThinkingDone => {
                // 每个 thinking 块结束立即关闭对应 reasoning item，防止一轮内多段思考签名拼串损坏。
                self.close_reasoning(&mut out);
            }
            IrEvent::RedactedThinking(data) => {
                self.ensure_started(&mut out);
                self.close_reasoning(&mut out);
                self.close_message("completed", &mut out);
                let output_index = self.next_output_index;
                self.next_output_index += 1;
                let item_id = generate_id("rs");
                let payload = build_thinking_envelope_json(
                    "",
                    None,
                    Some(&data),
                    self.ctx.issuer.as_deref(),
                    &self.model,
                );
                let item_val = json!({
                    "id": item_id,
                    "type": "reasoning",
                    "status": "completed",
                    "summary": [],
                    "encrypted_content": format!("{ELVES_SIG_PREFIX}{payload}")
                });
                out.push(self.emit(
                    "response.output_item.added",
                    json!({
                        "output_index": output_index,
                        "item": {
                            "id": item_id,
                            "type": "reasoning",
                            "status": "in_progress",
                            "summary": []
                        }
                    }),
                ));
                self.output_items.push(item_val.clone());
                out.push(self.emit(
                    "response.output_item.done",
                    json!({"output_index": output_index, "item": item_val}),
                ));
            }
            IrEvent::ServerContent(raw) => {
                self.ensure_started(&mut out);
                self.close_reasoning(&mut out);
                self.close_message("completed", &mut out);
                let output_index = self.next_output_index;
                self.next_output_index += 1;
                let item_id = generate_id("rs");
                let item_val = json!({
                    "id": item_id,
                    "type": "reasoning",
                    "status": "completed",
                    "summary": [],
                    "encrypted_content": encode_server_content_envelope(&raw)
                });
                out.push(self.emit(
                    "response.output_item.added",
                    json!({
                        "output_index": output_index,
                        "item": {
                            "id": item_id,
                            "type": "reasoning",
                            "status": "in_progress",
                            "summary": []
                        }
                    }),
                ));
                self.output_items.push(item_val.clone());
                out.push(self.emit(
                    "response.output_item.done",
                    json!({"output_index": output_index, "item": item_val}),
                ));
            }
            IrEvent::Citation(cit) => {
                self.message_annotations.push(encode_url_citation(&cit));
            }
            IrEvent::TextDelta(delta) => {
                self.ensure_started(&mut out);
                self.close_reasoning(&mut out);
                if self.message_index.is_none() {
                    let output_index = self.next_output_index;
                    self.next_output_index += 1;
                    let item_id = generate_id("msg");
                    self.message_index = Some(output_index);
                    self.message_item_id = Some(item_id.clone());
                    out.push(self.emit(
                        "response.output_item.added",
                        json!({
                            "output_index": output_index,
                            "item": {
                                "id": item_id,
                                "type": "message",
                                "status": "in_progress",
                                "role": "assistant",
                                "content": []
                            }
                        }),
                    ));
                    out.push(self.emit(
                        "response.content_part.added",
                        json!({
                            "item_id": item_id,
                            "output_index": output_index,
                            "content_index": 0,
                            "part": {"type": "output_text", "text": "", "annotations": []}
                        }),
                    ));
                }
                self.message_text.push_str(&delta);
                let output_index = self.message_index.unwrap();
                let item_id = self.message_item_id.clone().unwrap();
                out.push(self.emit(
                    "response.output_text.delta",
                    json!({
                        "item_id": item_id,
                        "output_index": output_index,
                        "content_index": 0,
                        "delta": delta
                    }),
                ));
            }
            IrEvent::ToolCallStart {
                index, id, name, ..
            } => {
                self.ensure_started(&mut out);
                self.close_reasoning(&mut out);
                self.close_message("completed", &mut out);

                if self.ctx.tool_catalog.is_web_search_alias(&name)
                    && !self.ctx.tool_catalog.can_execute_client_web_search()
                {
                    self.finished = true;
                    out.push(self.emit(
                        "response.failed",
                        json!({
                            "response": {
                                "id": self.response_id,
                                "object": "response",
                                "created_at": self.created_at,
                                "status": "failed",
                                "model": self.model,
                                "error": {
                                    "code": "web_search_unavailable",
                                    "message": WEB_SEARCH_UNAVAILABLE_ERROR
                                }
                            }
                        }),
                    ));
                    return out;
                }

                let output_index = self.next_output_index;
                self.next_output_index += 1;

                let (kind, display_name, namespace, is_collaboration) =
                    if self.ctx.tool_catalog.is_web_search_alias(&name) {
                        if let Some(fb) = &self.ctx.tool_catalog.web_search_fallback {
                            (
                                ActiveToolKind::WebSearchFallback,
                                fb.name.clone(),
                                fb.namespace.clone(),
                                false,
                            )
                        } else {
                            (
                                ActiveToolKind::ToolSearch,
                                "tool_search".to_string(),
                                None,
                                false,
                            )
                        }
                    } else if self.ctx.tool_catalog.is_tool_search_alias(&name) {
                        (
                            ActiveToolKind::ToolSearch,
                            "tool_search".to_string(),
                            None,
                            false,
                        )
                    } else if let Some(entry) = self.ctx.tool_catalog.entry(&name) {
                        (
                            if entry.is_custom {
                                ActiveToolKind::Custom
                            } else {
                                ActiveToolKind::Function
                            },
                            entry.original_name.clone(),
                            entry.namespace.clone(),
                            entry.is_collaboration,
                        )
                    } else {
                        (ActiveToolKind::Function, name.clone(), None, false)
                    };

                let call_id = safe_openai_call_id(&id);
                let item_id = match kind {
                    ActiveToolKind::Custom => {
                        self.ctx.tool_catalog.custom_tool_item_id(&name, &call_id)
                    }
                    ActiveToolKind::ToolSearch => format!("tsc_{call_id}"),
                    ActiveToolKind::Function | ActiveToolKind::WebSearchFallback => {
                        generate_id("fc")
                    }
                };

                let mut added_item = match kind {
                    ActiveToolKind::Custom => json!({
                        "id": item_id,
                        "type": "custom_tool_call",
                        "status": "in_progress",
                        "call_id": call_id,
                        "name": display_name,
                        "input": ""
                    }),
                    ActiveToolKind::ToolSearch => json!({
                        "id": item_id,
                        "type": "tool_search_call",
                        "status": "in_progress",
                        "call_id": call_id,
                        "execution": "client",
                        "arguments": {}
                    }),
                    ActiveToolKind::Function | ActiveToolKind::WebSearchFallback => json!({
                        "id": item_id,
                        "type": "function_call",
                        "status": "in_progress",
                        "call_id": call_id,
                        "name": display_name,
                        "arguments": ""
                    }),
                };
                if let Some(ns) = namespace.as_deref().filter(|s| !s.is_empty()) {
                    added_item["namespace"] = json!(ns);
                }
                if is_collaboration {
                    added_item["encrypted_function_args"] = json!([]);
                }

                self.tool_calls.insert(
                    index,
                    ActiveToolCall {
                        output_index,
                        item_id: item_id.clone(),
                        call_id,
                        alias: name,
                        display_name,
                        namespace,
                        kind,
                        is_collaboration,
                        arguments: String::new(),
                        closed: false,
                    },
                );
                out.push(self.emit(
                    "response.output_item.added",
                    json!({
                        "output_index": output_index,
                        "item": added_item
                    }),
                ));
            }
            IrEvent::ToolCallArgsDelta { index, delta } => {
                self.ensure_started(&mut out);
                if let Some(tc) = self.tool_calls.get_mut(&index) {
                    tc.arguments.push_str(&delta);
                    if tc.kind == ActiveToolKind::Function {
                        let output_index = tc.output_index;
                        let item_id = tc.item_id.clone();
                        out.push(self.emit(
                            "response.function_call_arguments.delta",
                            json!({
                                "item_id": item_id,
                                "output_index": output_index,
                                "delta": delta
                            }),
                        ));
                    }
                }
            }
            IrEvent::ToolCallDone { index } => {
                self.close_tool_call(index, &mut out);
            }
            IrEvent::Usage(u) => {
                self.usage.merge(&u);
            }
            IrEvent::Done { stop_reason, usage } => {
                self.ensure_started(&mut out);
                if let Some(u) = usage {
                    self.usage.merge(&u);
                }
                if matches!(&stop_reason, IrStopReason::Other(s) if s == "pause_turn") {
                    self.finished = true;
                    out.push(self.emit(
                        "response.failed",
                        json!({
                            "response": {
                                "id": self.response_id,
                                "object": "response",
                                "created_at": self.created_at,
                                "status": "failed",
                                "model": self.model,
                                "error": {
                                    "code": "pause_turn",
                                    "message": "Anthropic pause_turn requires upstream continuation."
                                }
                            }
                        }),
                    ));
                    return out;
                }

                let is_truncated = matches!(
                    stop_reason,
                    IrStopReason::MaxTokens | IrStopReason::ContentFilter
                );
                self.close_reasoning(&mut out);
                self.close_message(
                    if is_truncated {
                        "incomplete"
                    } else {
                        "completed"
                    },
                    &mut out,
                );

                if is_truncated {
                    // 截断响应绝不发布半截工具调用，并清理尚未确认的残留工具项。
                    self.output_items.retain(|item| {
                        matches!(
                            item.get("type").and_then(Value::as_str),
                            Some("message" | "reasoning")
                        )
                    });
                    for item in &mut self.output_items {
                        if item.get("type").and_then(Value::as_str) == Some("message") {
                            item["status"] = json!("incomplete");
                        }
                    }
                } else {
                    // 按 `output_index` 升序关闭剩余工具，确保 `output_items` 顺序稳定确定。
                    let mut open_indices = self
                        .tool_calls
                        .iter()
                        .filter(|(_, tc)| !tc.closed)
                        .map(|(&idx, tc)| (tc.output_index, idx))
                        .collect::<Vec<_>>();
                    open_indices.sort_unstable_by_key(|(out_idx, _)| *out_idx);
                    for (_, idx) in open_indices {
                        self.close_tool_call(idx, &mut out);
                    }
                }

                self.finished = true;
                let (event_type, status, incomplete_details) = match stop_reason {
                    IrStopReason::MaxTokens => (
                        "response.incomplete",
                        "incomplete",
                        json!({"reason": "max_output_tokens"}),
                    ),
                    IrStopReason::ContentFilter => (
                        "response.incomplete",
                        "incomplete",
                        json!({"reason": "content_filter"}),
                    ),
                    _ => ("response.completed", "completed", Value::Null),
                };
                let resp = json!({
                    "id": self.response_id,
                    "object": "response",
                    "created_at": self.created_at,
                    "status": status,
                    "incomplete_details": incomplete_details,
                    "model": self.model,
                    "parallel_tool_calls": true,
                    "tools": [],
                    "tool_choice": "auto",
                    "output": self.output_items,
                    "usage": encode_responses_usage(&self.usage)
                });
                out.push(self.emit(event_type, json!({"response": resp})));
            }
            IrEvent::Error { code, message } => {
                self.ensure_started(&mut out);
                self.finished = true;
                out.push(self.emit(
                    "response.failed",
                    json!({
                        "response": {
                            "id": self.response_id,
                            "object": "response",
                            "created_at": self.created_at,
                            "status": "failed",
                            "model": self.model,
                            "error": {
                                "code": code.unwrap_or_else(|| "upstream_error".to_string()),
                                "message": message
                            }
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
    fn decode_request_rejects_unbridged_compaction_trigger_instead_of_silently_dropping_it() {
        let array_req = json!({
            "model": "claude-sonnet-4-6",
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello"}]},
                {"type": "compaction_trigger"}
            ]
        });
        let err = decode_request(&array_req).unwrap_err();
        assert!(err.to_string().contains("compaction_trigger"));

        let object_req = json!({
            "model": "claude-sonnet-4-6",
            "input": {"type": "compaction_trigger"}
        });
        let err = decode_request(&object_req).unwrap_err();
        assert!(err.to_string().contains("compaction_trigger"));
    }

    #[test]
    fn decode_request_preserves_synthetic_compaction_history_summary() {
        let req = json!({
            "model": "claude-sonnet-4-6",
            "input": [
                {"type": "compaction", "encrypted_content": "elves-compaction-v2:先前阶段摘要"},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "继续"}]}
            ]
        });
        let ir = decode_request(&req).unwrap();
        let all_text = ir
            .messages
            .iter()
            .flat_map(|m| m.parts.iter())
            .filter_map(|p| match p {
                IrPart::Text { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(all_text.contains("先前阶段摘要"));
        assert!(all_text.contains("继续"));
    }
}
