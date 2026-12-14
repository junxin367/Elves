//! Google Gemini API（`:generateContent` / `:streamGenerateContent?alt=sse`）与统一 IR 的编解码。
//!
//! 遵循 Gemini 3/4 `thinkingLevel`（含 Gemini 4 Neon/Hydrogen `XHIGH`、Gemini 3 Pro `MEDIUM -> HIGH`）、
//! Gemini 2.5 `thinkingBudget`（含 `none -> 0`）、`thoughtSignature` 跨轮次保真与兜底、
//! OpenAPI Schema 白名单清洗（`$defs`/`$ref` 内联、保护 `properties` 同名参数、`type` 数组转 `nullable`）
//! 以及严格的 `functionCall`/`functionResponse` 轮次隔离与配对规则。

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};

use crate::gateway::ir::{
    DocumentSource, ImageSource, IrEvent, IrPart, IrRequest, IrResponse, IrResponseFormat, IrRole,
    IrStopReason, IrToolChoice, IrToolResultContent, IrUsage, default_thinking_budget_for_effort,
    generate_id, is_gemini_3_pro_without_medium, is_gemini_4_xhigh_model,
    join_non_empty_text_parts, join_tool_result_text, lookup_gemini_thought_signature,
    normalized_model_slug, parse_tool_args_object, remember_gemini_thought_signature,
};

const SKIP_THOUGHT_SIG_VALIDATOR: &str = "skip_thought_signature_validator";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GeminiTurnKind {
    UserText,
    UserFunctionResponse,
    Model,
}

/// 将统一 IR 编码为 Google Gemini `generateContent` 请求 JSON。
pub fn encode_request(req: &IrRequest) -> Value {
    let mut obj = Map::new();

    if let Some(sys) = req.joined_system_text() {
        obj.insert(
            "systemInstruction".into(),
            json!({"parts": [{"text": sys}]}),
        );
    }

    obj.insert("contents".into(), Value::Array(encode_gemini_contents(req)));

    let (tools, tool_config) = encode_gemini_tools_and_config(req);
    if let Some(tools_val) = tools {
        obj.insert("tools".into(), tools_val);
        if let Some(cfg) = tool_config {
            obj.insert("toolConfig".into(), cfg);
        }
    }

    let gen_cfg = build_gemini_generation_config(req);
    if !gen_cfg.is_empty() {
        obj.insert("generationConfig".into(), Value::Object(gen_cfg));
    }

    Value::Object(obj)
}

fn collect_gemini_call_names(req: &IrRequest) -> HashMap<String, String> {
    // 记录 tool_call_id -> function name（使用 apply_patch 重写后的实际动作函数名，使 functionResponse 与 functionCall 精确对齐）。
    let mut call_names: HashMap<String, String> = HashMap::new();
    for msg in &req.messages {
        for part in &msg.parts {
            if let IrPart::ToolCall {
                id,
                name,
                arguments,
                ..
            } = part
            {
                if !id.is_empty() && !name.is_empty() {
                    let (rewritten_name, _) = req
                        .tool_catalog
                        .rewrite_history_tool_call_for_function_protocol(
                            id,
                            name,
                            arguments,
                            req.custom_call_item_ids.get(id).map(String::as_str),
                        );
                    call_names.insert(id.clone(), rewritten_name);
                }
            }
        }
    }
    call_names
}

fn encode_gemini_contents(req: &IrRequest) -> Vec<Value> {
    let call_names = collect_gemini_call_names(req);
    // 严格分离普通用户文本/图片与 functionResponse 轮次（Gemini/Vertex 禁止两者混在同一 user content 中）。
    let mut raw_turns: Vec<(GeminiTurnKind, Vec<Value>)> = Vec::new();
    for msg in &req.messages {
        match msg.role {
            IrRole::System | IrRole::Developer => {
                let text = join_non_empty_text_parts(&msg.parts);
                if !text.is_empty() {
                    push_gemini_turn(
                        &mut raw_turns,
                        GeminiTurnKind::UserText,
                        vec![
                            json!({"text": format!("<system-reminder>\n{text}\n</system-reminder>")}),
                        ],
                    );
                }
            }
            IrRole::Assistant => encode_gemini_model_turn(req, &msg.parts, &mut raw_turns),
            IrRole::User | IrRole::Tool => {
                encode_gemini_user_or_tool_turn(&msg.parts, &call_names, &mut raw_turns);
            }
        }
    }

    let repaired = repair_gemini_turns(raw_turns);
    repaired
        .into_iter()
        .map(|(kind, parts)| {
            let role = match kind {
                GeminiTurnKind::Model => "model",
                GeminiTurnKind::UserText | GeminiTurnKind::UserFunctionResponse => "user",
            };
            json!({"role": role, "parts": parts})
        })
        .collect()
}

fn encode_gemini_model_turn(
    req: &IrRequest,
    msg_parts: &[IrPart],
    raw_turns: &mut Vec<(GeminiTurnKind, Vec<Value>)>,
) {
    let mut parts = Vec::new();
    let mut fc_indices = Vec::new();
    let mut turn_has_signature = false;

    for part in msg_parts {
        match part {
            IrPart::Text { text, .. } => {
                if !text.is_empty() {
                    parts.push(json!({"text": text}));
                }
            }
            IrPart::ToolCall {
                id,
                name,
                arguments,
                thought_signature,
            } => {
                let call_id = if id.trim().is_empty() {
                    generate_id("call")
                } else {
                    id.clone()
                };
                let (rewritten_name, rewritten_args) = req
                    .tool_catalog
                    .rewrite_history_tool_call_for_function_protocol(
                        &call_id,
                        name,
                        arguments,
                        req.custom_call_item_ids.get(&call_id).map(String::as_str),
                    );
                let args = parse_tool_args_object(&rewritten_args);
                let mut p = Map::new();
                p.insert(
                    "functionCall".into(),
                    json!({"id": call_id, "name": rewritten_name, "args": args}),
                );
                let resolved_sig = thought_signature
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| lookup_gemini_thought_signature(&call_id));
                if let Some(sig) = resolved_sig {
                    p.insert("thoughtSignature".into(), json!(sig));
                    turn_has_signature = true;
                }
                fc_indices.push(parts.len());
                parts.push(Value::Object(p));
            }
            IrPart::Thinking { .. }
            | IrPart::Image { .. }
            | IrPart::Document { .. }
            | IrPart::ToolResult { .. }
            | IrPart::ServerContent { .. }
            | IrPart::Citation(_) => {}
        }
    }

    // Gemini 3/4 要求含 functionCall 的 model turn 至少在首个 functionCall 携带 thoughtSignature；
    // 若签名缓存未命中（如进程重启或跨模型历史），补官方兜底哨兵避免 HTTP 400。
    if !turn_has_signature {
        if let Some(&first_fc_idx) = fc_indices.first() {
            if let Some(map) = parts[first_fc_idx].as_object_mut() {
                map.insert("thoughtSignature".into(), json!(SKIP_THOUGHT_SIG_VALIDATOR));
            }
        }
    }

    if !parts.is_empty() {
        push_gemini_turn(raw_turns, GeminiTurnKind::Model, parts);
    }
}

fn encode_gemini_user_or_tool_turn(
    msg_parts: &[IrPart],
    call_names: &HashMap<String, String>,
    raw_turns: &mut Vec<(GeminiTurnKind, Vec<Value>)>,
) {
    let mut fn_parts = Vec::new();
    let mut text_or_img_parts = Vec::new();

    for part in msg_parts {
        match part {
            IrPart::ToolResult {
                tool_call_id,
                name,
                content,
                ..
            } => {
                let fn_name = name
                    .clone()
                    .filter(|n| !n.is_empty())
                    .or_else(|| call_names.get(tool_call_id).cloned())
                    .unwrap_or_else(|| "tool".to_string());
                let text = join_tool_result_text(content);
                let response_obj = match serde_json::from_str::<Value>(&text) {
                    Ok(Value::Object(m)) => Value::Object(m),
                    _ => json!({"result": text}),
                };
                fn_parts.push(json!({
                    "functionResponse": {
                        "id": tool_call_id,
                        "name": fn_name,
                        "response": response_obj
                    }
                }));
                for c in content {
                    match c {
                        IrToolResultContent::Image(src) => {
                            text_or_img_parts.push(encode_gemini_image(src));
                        }
                        IrToolResultContent::Document { source, .. } => {
                            text_or_img_parts.push(encode_gemini_document(source));
                        }
                        IrToolResultContent::Text(_) => {}
                    }
                }
            }
            IrPart::Text { text, .. } => {
                if !text.is_empty() {
                    text_or_img_parts.push(json!({"text": text}));
                }
            }
            IrPart::Image { source, .. } => {
                text_or_img_parts.push(encode_gemini_image(source));
            }
            IrPart::Document { source, .. } => {
                text_or_img_parts.push(encode_gemini_document(source));
            }
            _ => {}
        }
    }

    if !fn_parts.is_empty() {
        push_gemini_turn(raw_turns, GeminiTurnKind::UserFunctionResponse, fn_parts);
    }
    if !text_or_img_parts.is_empty() {
        push_gemini_turn(raw_turns, GeminiTurnKind::UserText, text_or_img_parts);
    }
}

fn encode_gemini_tools_and_config(req: &IrRequest) -> (Option<Value>, Option<Value>) {
    let include_client_web_search = req.tool_catalog.can_execute_client_web_search();
    let mut emitted_names: HashSet<String> = HashSet::new();
    let mut declarations = Vec::new();
    for t in &req.tools {
        if t.is_web_search() {
            if include_client_web_search && emitted_names.insert(t.name.clone()) {
                let mut decl = Map::new();
                decl.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    decl.insert("description".into(), json!(desc));
                }
                decl.insert("parameters".into(), sanitize_gemini_schema(&t.parameters));
                declarations.push(Value::Object(decl));
            }
            continue;
        }
        if !t.is_callable_function() {
            continue;
        }
        // `apply_patch` 同步展开为 5 个结构化动作工具，使 Gemini 也能稳定生成合规补丁。
        for expanded in req.tool_catalog.expand_tool_for_function_protocol(t) {
            if !emitted_names.insert(expanded.name.clone()) {
                continue;
            }
            let mut decl = Map::new();
            decl.insert("name".into(), json!(expanded.name));
            if let Some(desc) = &expanded.description {
                decl.insert("description".into(), json!(desc));
            }
            decl.insert(
                "parameters".into(),
                sanitize_gemini_schema(&expanded.parameters),
            );
            declarations.push(Value::Object(decl));
        }
    }
    if declarations.is_empty() {
        return (None, None);
    }
    let tools = json!([{"functionDeclarations": declarations}]);
    // 仅当 tools 非空时才输出 toolConfig，避免无工具或悬空名称触发 Gemini 400。
    let tool_config = req.tool_choice.as_ref().and_then(|choice| {
        let maybe_cfg = match choice {
            IrToolChoice::Auto => Some(json!({"mode": "AUTO"})),
            IrToolChoice::None => Some(json!({"mode": "NONE"})),
            IrToolChoice::Required => Some(json!({"mode": "ANY"})),
            IrToolChoice::Tool(name) => {
                let target = req
                    .tool_catalog
                    .resolve_tool_choice_name_for_function_protocol(name);
                emitted_names
                    .contains(&target)
                    .then(|| json!({"mode": "ANY", "allowedFunctionNames": [target]}))
            }
            IrToolChoice::AllowedTools { required, tools } => {
                let expanded = req
                    .tool_catalog
                    .expand_allowed_tools_for_function_protocol(tools);
                let allowed: Vec<String> = expanded
                    .into_iter()
                    .filter(|n| emitted_names.contains(n))
                    .collect();
                (!allowed.is_empty()).then(|| {
                    json!({
                        "mode": if *required { "ANY" } else { "AUTO" },
                        "allowedFunctionNames": allowed
                    })
                })
            }
        };
        maybe_cfg.map(|config| json!({"functionCallingConfig": config}))
    });
    (Some(tools), tool_config)
}

fn build_gemini_generation_config(req: &IrRequest) -> Map<String, Value> {
    let mut gen_cfg = Map::new();
    if let Some(max_tokens) = req.max_output_tokens {
        gen_cfg.insert("maxOutputTokens".into(), json!(max_tokens));
    }
    if let Some(temp) = req.temperature {
        gen_cfg.insert("temperature".into(), json!(temp));
    }
    if let Some(top_p) = req.top_p {
        gen_cfg.insert("topP".into(), json!(top_p));
    }
    if !req.stop_sequences.is_empty() {
        gen_cfg.insert("stopSequences".into(), json!(req.stop_sequences));
    }
    if let Some(fmt) = &req.response_format {
        match fmt {
            IrResponseFormat::Text => {}
            IrResponseFormat::JsonObject => {
                gen_cfg.insert("responseMimeType".into(), json!("application/json"));
            }
            IrResponseFormat::JsonSchema { schema, .. } => {
                gen_cfg.insert("responseMimeType".into(), json!("application/json"));
                gen_cfg.insert("responseSchema".into(), sanitize_gemini_schema(schema));
            }
        }
    }
    if let Some(thinking_cfg) = build_gemini_thinking_config(
        &req.model,
        req.reasoning_effort.as_deref(),
        req.thinking_budget_tokens,
    ) {
        gen_cfg.insert("thinkingConfig".into(), thinking_cfg);
    }
    gen_cfg
}

fn push_gemini_turn(
    turns: &mut Vec<(GeminiTurnKind, Vec<Value>)>,
    kind: GeminiTurnKind,
    parts: Vec<Value>,
) {
    if parts.is_empty() {
        return;
    }
    if let Some((last_kind, last_parts)) = turns.last_mut() {
        if *last_kind == kind {
            last_parts.extend(parts);
            return;
        }
    }
    turns.push((kind, parts));
}

/// 将尚未配对的挂起 `functionCall` 冲刷为中断占位的 `functionResponse` 轮次。
fn flush_interrupted_pending_calls(
    out: &mut Vec<(GeminiTurnKind, Vec<Value>)>,
    pending_calls: &mut Vec<(String, String)>,
) {
    if !pending_calls.is_empty() {
        let stub_resps = pending_calls
            .drain(..)
            .map(|(id, name)| {
                json!({
                    "functionResponse": {
                        "id": id,
                        "name": name,
                        "response": {"error": "Tool call was interrupted."}
                    }
                })
            })
            .collect::<Vec<_>>();
        push_gemini_turn(out, GeminiTurnKind::UserFunctionResponse, stub_resps);
    }
}

/// 校验并修复 Gemini 轮次序列：
/// 1. `functionCall` 后必紧跟匹配数量/名称的 `functionResponse` 独立 user turn；
/// 2. 孤立 `functionResponse` 降级为普通用户文本，避免 400；
/// 3. 保证首尾均为 `user` turn（Gemini 拒绝以 `model` 开头或结尾）。
fn repair_gemini_turns(
    raw: Vec<(GeminiTurnKind, Vec<Value>)>,
) -> Vec<(GeminiTurnKind, Vec<Value>)> {
    let mut out: Vec<(GeminiTurnKind, Vec<Value>)> = Vec::new();
    let mut pending_calls: Vec<(String, String)> = Vec::new();

    for (kind, parts) in raw {
        match kind {
            GeminiTurnKind::Model => {
                flush_interrupted_pending_calls(&mut out, &mut pending_calls);
                for p in &parts {
                    if let Some(fc) = p.get("functionCall") {
                        let id = fc
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let name = fc
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        pending_calls.push((id, name));
                    }
                }
                push_gemini_turn(&mut out, GeminiTurnKind::Model, parts);
            }
            GeminiTurnKind::UserFunctionResponse => {
                if pending_calls.is_empty() {
                    // 孤立 functionResponse 转为普通 user 文本。
                    let fallback_text = parts
                        .iter()
                        .filter_map(|p| p.pointer("/functionResponse/response"))
                        .map(Value::to_string)
                        .collect::<Vec<_>>()
                        .join("\n");
                    if !fallback_text.trim().is_empty() {
                        push_gemini_turn(
                            &mut out,
                            GeminiTurnKind::UserText,
                            vec![json!({"text": fallback_text})],
                        );
                    }
                    continue;
                }

                // 按 pending_calls 的顺序精确对齐 functionResponse，缺失补中断占位。
                let mut by_id: HashMap<String, Value> = HashMap::new();
                let mut positional: Vec<Value> = Vec::new();
                for p in parts {
                    let id = p
                        .pointer("/functionResponse/id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    if !id.is_empty() {
                        by_id.entry(id).or_insert(p);
                    } else {
                        positional.push(p);
                    }
                }
                let mut pos_iter = positional.into_iter();
                let mut matched = Vec::with_capacity(pending_calls.len());
                for (id, name) in pending_calls.drain(..) {
                    if let Some(found) = by_id.remove(&id) {
                        matched.push(found);
                    } else if let Some(found) = pos_iter.next() {
                        matched.push(found);
                    } else {
                        matched.push(json!({
                            "functionResponse": {
                                "id": id,
                                "name": name,
                                "response": {"error": "Tool call was interrupted."}
                            }
                        }));
                    }
                }
                push_gemini_turn(&mut out, GeminiTurnKind::UserFunctionResponse, matched);
            }
            GeminiTurnKind::UserText => {
                flush_interrupted_pending_calls(&mut out, &mut pending_calls);
                push_gemini_turn(&mut out, GeminiTurnKind::UserText, parts);
            }
        }
    }

    flush_interrupted_pending_calls(&mut out, &mut pending_calls);

    if out.is_empty() {
        out.push((GeminiTurnKind::UserText, vec![json!({"text": "Continue."})]));
    } else {
        if out
            .first()
            .is_some_and(|(k, _)| *k == GeminiTurnKind::Model)
        {
            out.insert(
                0,
                (GeminiTurnKind::UserText, vec![json!({"text": "Continue."})]),
            );
        }
        if out.last().is_some_and(|(k, _)| *k == GeminiTurnKind::Model) {
            out.push((GeminiTurnKind::UserText, vec![json!({"text": "Continue."})]));
        }
    }

    out
}

fn encode_gemini_image(source: &ImageSource) -> Value {
    match source {
        ImageSource::Base64 { media_type, data } => json!({
            "inlineData": {
                "mimeType": media_type,
                "data": data
            }
        }),
        ImageSource::Url(url) => json!({
            "fileData": {
                "mimeType": "image/jpeg",
                "fileUri": url
            }
        }),
    }
}

fn encode_gemini_document(source: &DocumentSource) -> Value {
    match source {
        DocumentSource::Base64 { media_type, data } => json!({
            "inlineData": {
                "mimeType": media_type,
                "data": data
            }
        }),
        DocumentSource::Url(url) => json!({
            "fileData": {
                "mimeType": "application/pdf",
                "fileUri": url
            }
        }),
    }
}

fn build_gemini_thinking_config(
    model: &str,
    effort: Option<&str>,
    budget_override: Option<u64>,
) -> Option<Value> {
    let effort = effort.map(str::trim).filter(|s| !s.is_empty());
    let slug = normalized_model_slug(model);
    let supports_xhigh = is_gemini_4_xhigh_model(model);
    let uses_thinking_level =
        slug.starts_with("gemini-3") || slug.starts_with("gemini-4") || supports_xhigh;

    if effort.is_some_and(|e| e.eq_ignore_ascii_case("none")) {
        // Gemini 2.5 Flash 默认开启思考，显式 `none` 时必须传 `thinkingBudget: 0` 关闭思考。
        if !uses_thinking_level && slug.contains("2.5") && slug.contains("flash") {
            return Some(json!({ "thinkingBudget": 0 }));
        }
        return None;
    }

    if uses_thinking_level {
        let effort = effort?;
        // 仅 Gemini 3.0 Pro 不支持 MEDIUM（Gemini 3.1 Pro 已支持 MEDIUM，不得误升为 HIGH）。
        let no_medium = is_gemini_3_pro_without_medium(model);
        let level = match effort.to_ascii_lowercase().as_str() {
            "minimal" | "low" => "LOW",
            "medium" => {
                if no_medium {
                    "HIGH"
                } else {
                    "MEDIUM"
                }
            }
            "high" => "HIGH",
            // 仅 Gemini 4 Neon/Hydrogen 开放 XHIGH；Carbon/Argon 与 Gemini 3 均钳位到 HIGH。
            "xhigh" | "max" | "ultra" => {
                if supports_xhigh {
                    "XHIGH"
                } else {
                    "HIGH"
                }
            }
            _ => {
                if no_medium {
                    "HIGH"
                } else {
                    "MEDIUM"
                }
            }
        };
        return Some(json!({
            "includeThoughts": true,
            "thinkingLevel": level
        }));
    }

    let budget = budget_override.or_else(|| effort.and_then(default_thinking_budget_for_effort))?;
    Some(json!({
        "includeThoughts": true,
        "thinkingBudget": budget
    }))
}

/// 面向 Gemini OpenAPI `Schema` 子集的白名单清洗（参考 Magpie `gemini_schema.go`）：
/// - 解析并内联本地 `#/$defs/...` 与 `#/definitions/...`（带环检测）；
/// - 区分 `properties` 参数名与 Schema 关键字，绝不误删名为 `default`/`strict`/`title` 的合法工具参数；
/// - 转换 `type: ["string", "null"]` -> `type: "STRING", nullable: true`，`const` -> 单值 `enum`，`exclusiveMinimum/Maximum` -> `minimum/maximum`；
/// - 补齐 `array.items`、过滤不在 `properties` 里的 `required`、剥离 `$schema`/`additionalProperties`/`x-*`/布尔 schema。
pub fn sanitize_gemini_schema(schema: &Value) -> Value {
    let mut defs = Map::new();
    if let Some(root) = schema.as_object() {
        for key in ["$defs", "definitions"] {
            if let Some(d) = root.get(key).and_then(Value::as_object) {
                for (k, v) in d {
                    defs.insert(k.clone(), v.clone());
                }
            }
        }
    }
    let mut visited = HashSet::new();
    let cleaned = sanitize_schema_node(schema, &defs, &mut visited);
    match cleaned {
        Value::Object(mut map) => {
            if !map.contains_key("type") {
                map.insert("type".into(), json!("OBJECT"));
            }
            Value::Object(map)
        }
        _ => json!({"type": "OBJECT", "properties": {}}),
    }
}

fn sanitize_schema_node(
    node: &Value,
    defs: &Map<String, Value>,
    visited: &mut HashSet<String>,
) -> Value {
    match node {
        Value::Bool(_) | Value::Null => json!({"type": "OBJECT"}),
        Value::Object(map) => {
            // 1) 内联本地 `$ref`（含环检测）。
            if let Some(ref_str) = map.get("$ref").and_then(Value::as_str) {
                let target_name = ref_str
                    .strip_prefix("#/$defs/")
                    .or_else(|| ref_str.strip_prefix("#/definitions/"));
                if let Some(name) = target_name {
                    if let Some(target) = defs.get(name) {
                        if visited.insert(name.to_string()) {
                            let resolved = sanitize_schema_node(target, defs, visited);
                            visited.remove(name);
                            if let Value::Object(mut resolved_map) = resolved {
                                if let Some(desc) = map.get("description") {
                                    resolved_map
                                        .entry("description".to_string())
                                        .or_insert_with(|| desc.clone());
                                }
                                return Value::Object(resolved_map);
                            }
                            return resolved;
                        }
                    }
                }
                return json!({"type": "OBJECT"});
            }

            // 2) 折叠 `anyOf` / `oneOf`（如 `[T, {"type":"null"}]` -> `T + nullable: true`）。
            for union_key in ["anyOf", "oneOf"] {
                if let Some(branches) = map.get(union_key).and_then(Value::as_array) {
                    let mut nullable = false;
                    let mut non_null = Vec::new();
                    for b in branches {
                        if b.get("type").and_then(Value::as_str) == Some("null") {
                            nullable = true;
                        } else {
                            non_null.push(b);
                        }
                    }
                    if let Some(first) = non_null.first() {
                        let mut resolved = sanitize_schema_node(first, defs, visited);
                        if let Value::Object(ref mut rmap) = resolved {
                            if nullable {
                                rmap.insert("nullable".into(), json!(true));
                            }
                            if let Some(desc) = map.get("description") {
                                rmap.entry("description".to_string())
                                    .or_insert_with(|| desc.clone());
                            }
                        }
                        return resolved;
                    }
                }
            }

            let mut out = Map::new();
            let mut nullable = map
                .get("nullable")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            // 3) 规范化 `type`（支持数组型 `["string", "null"]`）。
            if let Some(t_val) = map.get("type") {
                match t_val {
                    Value::String(s) => {
                        if let Some(gem_type) = map_gemini_type(s) {
                            out.insert("type".into(), json!(gem_type));
                        }
                    }
                    Value::Array(arr) => {
                        let mut chosen = None;
                        for item in arr {
                            if let Some(s) = item.as_str() {
                                if s.eq_ignore_ascii_case("null") {
                                    nullable = true;
                                } else if chosen.is_none() {
                                    chosen = map_gemini_type(s);
                                }
                            }
                        }
                        if let Some(gem_type) = chosen {
                            out.insert("type".into(), json!(gem_type));
                        }
                    }
                    _ => {}
                }
            }

            if let Some(desc) = map.get("description").and_then(Value::as_str) {
                out.insert("description".into(), json!(desc));
            }
            if let Some(fmt) = map.get("format").and_then(Value::as_str) {
                if matches!(
                    fmt,
                    "enum" | "date-time" | "date" | "int32" | "int64" | "float" | "double"
                ) {
                    out.insert("format".into(), json!(fmt));
                }
            }

            // 4) `const` -> 单值字符串 `enum` 或推断类型。
            if let Some(cval) = map.get("const") {
                if let Some(s) = cval.as_str() {
                    out.entry("type".to_string())
                        .or_insert_with(|| json!("STRING"));
                    if !s.is_empty() {
                        out.insert("enum".into(), json!([s]));
                    }
                } else if cval.is_boolean() {
                    out.entry("type".to_string())
                        .or_insert_with(|| json!("BOOLEAN"));
                } else if cval.is_i64() || cval.is_u64() {
                    out.entry("type".to_string())
                        .or_insert_with(|| json!("INTEGER"));
                } else if cval.is_f64() {
                    out.entry("type".to_string())
                        .or_insert_with(|| json!("NUMBER"));
                }
            }

            // 5) `enum`（Gemini 仅允许非空字符串数组）。
            if let Some(enum_arr) = map.get("enum").and_then(Value::as_array) {
                let strs = enum_arr
                    .iter()
                    .filter_map(|v| v.as_str().filter(|s| !s.is_empty()).map(|s| json!(s)))
                    .collect::<Vec<_>>();
                if !strs.is_empty() {
                    out.entry("type".to_string())
                        .or_insert_with(|| json!("STRING"));
                    out.insert("enum".into(), Value::Array(strs));
                }
            }

            // 6) 数值与长度约束。
            if let Some(min) = map.get("minimum").or_else(|| map.get("exclusiveMinimum")) {
                if min.is_number() {
                    out.insert("minimum".into(), min.clone());
                }
            }
            if let Some(max) = map.get("maximum").or_else(|| map.get("exclusiveMaximum")) {
                if max.is_number() {
                    out.insert("maximum".into(), max.clone());
                }
            }
            for k in ["minItems", "maxItems", "minLength", "maxLength"] {
                if let Some(v) = map.get(k) {
                    if v.is_number() {
                        out.insert(k.to_string(), v.clone());
                    }
                }
            }

            // 7) `properties`：保留全部参数名（含 `default`/`strict`/`title` 等），仅对其子 schema 递归清洗。
            let mut prop_keys: HashSet<String> = HashSet::new();
            if let Some(props) = map.get("properties").and_then(Value::as_object) {
                let mut clean_props = Map::new();
                for (prop_name, prop_schema) in props {
                    prop_keys.insert(prop_name.clone());
                    clean_props.insert(
                        prop_name.clone(),
                        sanitize_schema_node(prop_schema, defs, visited),
                    );
                }
                out.entry("type".to_string())
                    .or_insert_with(|| json!("OBJECT"));
                out.insert("properties".into(), Value::Object(clean_props));
            }

            // 8) `required` 过滤：只保留在 `properties` 中真实存在的字段名，避免 Gemini 400。
            if let Some(req_arr) = map.get("required").and_then(Value::as_array) {
                let filtered = req_arr
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|name| prop_keys.contains(*name))
                    .map(|name| json!(name))
                    .collect::<Vec<_>>();
                if !filtered.is_empty() {
                    out.insert("required".into(), Value::Array(filtered));
                }
            }

            // 9) `items`（数组必须带合法 `items`）。
            if let Some(items) = map.get("items") {
                out.entry("type".to_string())
                    .or_insert_with(|| json!("ARRAY"));
                out.insert("items".into(), sanitize_schema_node(items, defs, visited));
            } else if out.get("type").and_then(Value::as_str) == Some("ARRAY") {
                out.insert("items".into(), json!({"type": "STRING"}));
            }

            if !out.contains_key("type") {
                out.insert("type".into(), json!("STRING"));
            }
            if nullable {
                out.insert("nullable".into(), json!(true));
            }

            Value::Object(out)
        }
        _ => json!({"type": "STRING"}),
    }
}

fn map_gemini_type(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "string" => Some("STRING"),
        "number" => Some("NUMBER"),
        "integer" => Some("INTEGER"),
        "boolean" => Some("BOOLEAN"),
        "array" => Some("ARRAY"),
        "object" => Some("OBJECT"),
        _ => None,
    }
}

/// 判断 Gemini 响应或流式块载荷中是否存在包含非空白 `finishReason` 的候选结果。
pub fn payload_has_finish_reason(value: &Value) -> bool {
    value
        .get("candidates")
        .and_then(Value::as_array)
        .is_some_and(|candidates| {
            candidates.iter().any(|candidate| {
                candidate
                    .get("finishReason")
                    .and_then(Value::as_str)
                    .is_some_and(|reason| !reason.trim().is_empty())
            })
        })
}

/// 解码非流式 Gemini `generateContent` JSON 响应到统一 IR。
pub fn decode_response(value: &Value, default_model: &str) -> anyhow::Result<IrResponse> {
    let model = value
        .get("modelVersion")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_model)
        .to_string();
    let id = value
        .get("responseId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| generate_id("gem"));

    let mut parts = Vec::new();
    let mut has_tool_call = false;
    let candidate = value
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|c| c.first());

    if let Some(raw_parts) = candidate
        .and_then(|c| c.pointer("/content/parts"))
        .and_then(Value::as_array)
    {
        for p in raw_parts {
            let is_thought = p.get("thought").and_then(Value::as_bool).unwrap_or(false);
            let thought_sig = p
                .get("thoughtSignature")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            if let Some(text) = p.get("text").and_then(Value::as_str) {
                if is_thought {
                    // Gemini 的 `thoughtSignature` 不能写入 Anthropic `signature` 字段，防止切 Claude 时被当成 Claude 签名回放报 400。
                    parts.push(IrPart::Thinking {
                        text: text.to_string(),
                        signature: None,
                        redacted_data: None,
                        sealed_responses_content: None,
                    });
                } else if !text.is_empty() {
                    parts.push(IrPart::Text {
                        text: text.to_string(),
                        cache_control: None,
                    });
                }
            } else if let Some(fc) = p.get("functionCall") {
                has_tool_call = true;
                let call_id = fc
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| generate_id("call"));
                if let Some(sig) = thought_sig.as_deref() {
                    remember_gemini_thought_signature(&call_id, sig);
                }
                let name = fc
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let arguments = fc
                    .get("args")
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "{}".to_string());
                parts.push(IrPart::ToolCall {
                    id: call_id,
                    name,
                    arguments,
                    thought_signature: thought_sig,
                });
            }
        }
    }

    let stop_reason = if has_tool_call {
        IrStopReason::ToolUse
    } else {
        decode_gemini_finish_reason(
            candidate
                .and_then(|c| c.get("finishReason"))
                .and_then(Value::as_str),
        )
    };
    let usage = decode_gemini_usage(value.get("usageMetadata"));

    Ok(IrResponse {
        id,
        model,
        parts,
        stop_reason,
        usage,
    })
}

fn decode_gemini_finish_reason(reason: Option<&str>) -> IrStopReason {
    match reason {
        Some("MAX_TOKENS") => IrStopReason::MaxTokens,
        Some("SAFETY") | Some("RECITATION") => IrStopReason::ContentFilter,
        Some("STOP") | None | Some("") => IrStopReason::EndTurn,
        Some(other) => IrStopReason::Other(other.to_string()),
    }
}

pub fn decode_gemini_usage(usage: Option<&Value>) -> IrUsage {
    let Some(u) = usage else {
        return IrUsage::default();
    };
    let candidates = u
        .get("candidatesTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let thoughts = u
        .get("thoughtsTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    IrUsage {
        input_tokens: u
            .get("promptTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        output_tokens: candidates.saturating_add(thoughts),
        cached_input_tokens: u
            .get("cachedContentTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_creation_input_tokens: 0,
        cache_creation_5m_input_tokens: 0,
        cache_creation_1h_input_tokens: 0,
        reasoning_tokens: thoughts,
        server_tool_use: None,
    }
}

/// 将上游 Gemini `:streamGenerateContent?alt=sse` 流解码为统一 IR 事件。
#[derive(Debug)]
pub struct GeminiStreamDecoder {
    default_model: String,
    started: bool,
    saw_terminal: bool,
    emitted_done: bool,
    next_tool_index: usize,
    has_tool_calls: bool,
    last_stop_reason: Option<IrStopReason>,
    last_usage: Option<IrUsage>,
}

impl GeminiStreamDecoder {
    pub fn new(default_model: String) -> Self {
        Self {
            default_model,
            started: false,
            saw_terminal: false,
            emitted_done: false,
            next_tool_index: 0,
            has_tool_calls: false,
            last_stop_reason: None,
            last_usage: None,
        }
    }

    pub fn decode_frame(&mut self, data: &str) -> Vec<IrEvent> {
        let trimmed = data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return Vec::new();
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            return Vec::new();
        };
        let mut events = Vec::new();

        if let Some(err) = value.get("error") {
            self.saw_terminal = true;
            self.emitted_done = true;
            events.push(IrEvent::Error {
                code: err
                    .get("status")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                message: err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("upstream gemini error")
                    .to_string(),
            });
            return events;
        }

        let frame_usage = value
            .get("usageMetadata")
            .map(|u| decode_gemini_usage(Some(u)));

        if !self.started {
            self.started = true;
            let id = value
                .get("responseId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| generate_id("gem"));
            let model = value
                .get("modelVersion")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&self.default_model)
                .to_string();
            let initial_usage = frame_usage.clone().filter(|u| !u.is_empty());
            if let Some(u) = &initial_usage {
                self.last_usage = Some(u.clone());
            }
            events.push(IrEvent::Start {
                id,
                model,
                usage: initial_usage,
            });
        } else if let Some(u) = frame_usage.filter(|u| !u.is_empty()) {
            self.last_usage = Some(u.clone());
            events.push(IrEvent::Usage(u));
        }

        if let Some(candidate) = value
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
        {
            if let Some(parts) = candidate
                .pointer("/content/parts")
                .and_then(Value::as_array)
            {
                for p in parts {
                    let is_thought = p.get("thought").and_then(Value::as_bool).unwrap_or(false);
                    let thought_sig = p
                        .get("thoughtSignature")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    if let Some(text) = p.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            if is_thought {
                                events.push(IrEvent::ThinkingDelta(text.to_string()));
                            } else {
                                events.push(IrEvent::TextDelta(text.to_string()));
                            }
                        }
                    } else if let Some(fc) = p.get("functionCall") {
                        let tool_idx = self.next_tool_index;
                        self.next_tool_index += 1;
                        self.has_tool_calls = true;
                        let id = fc
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| generate_id("call"));
                        if let Some(sig) = thought_sig.as_deref() {
                            remember_gemini_thought_signature(&id, sig);
                        }
                        let name = fc
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let args = fc
                            .get("args")
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| "{}".to_string());
                        events.push(IrEvent::ToolCallStart {
                            index: tool_idx,
                            id,
                            name,
                            thought_signature: thought_sig,
                        });
                        events.push(IrEvent::ToolCallArgsDelta {
                            index: tool_idx,
                            delta: args,
                        });
                        events.push(IrEvent::ToolCallDone { index: tool_idx });
                    }
                }
            }
            if let Some(reason) = candidate
                .get("finishReason")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.saw_terminal = true;
                self.last_stop_reason = Some(decode_gemini_finish_reason(Some(reason)));
            }
        }

        events
    }

    pub fn finish(&mut self) -> Vec<IrEvent> {
        if self.emitted_done {
            return Vec::new();
        }
        self.emitted_done = true;
        if !self.saw_terminal {
            return vec![IrEvent::Error {
                code: Some("incomplete_upstream_stream".to_string()),
                message: "上游 Gemini 流在收到 finishReason 前意外中断".to_string(),
            }];
        }
        let stop_reason = if self.has_tool_calls {
            IrStopReason::ToolUse
        } else {
            self.last_stop_reason
                .clone()
                .unwrap_or(IrStopReason::EndTurn)
        };
        vec![IrEvent::Done {
            stop_reason,
            usage: self.last_usage.clone(),
        }]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flush_interrupted_pending_calls_drains_and_appends_stub_responses() {
        let mut out: Vec<(GeminiTurnKind, Vec<Value>)> = Vec::new();
        let mut pending: Vec<(String, String)> = Vec::new();
        flush_interrupted_pending_calls(&mut out, &mut pending);
        assert!(out.is_empty());

        pending.push(("call_1".to_string(), "read_file".to_string()));
        pending.push(("call_2".to_string(), "list_dir".to_string()));
        flush_interrupted_pending_calls(&mut out, &mut pending);
        assert!(pending.is_empty());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0, GeminiTurnKind::UserFunctionResponse);
        assert_eq!(
            out[0].1,
            vec![
                json!({
                    "functionResponse": {
                        "id": "call_1",
                        "name": "read_file",
                        "response": {"error": "Tool call was interrupted."}
                    }
                }),
                json!({
                    "functionResponse": {
                        "id": "call_2",
                        "name": "list_dir",
                        "response": {"error": "Tool call was interrupted."}
                    }
                }),
            ]
        );

        // 若末尾已是 UserFunctionResponse 轮次，通过 push_gemini_turn 合并到同一轮次。
        pending.push(("call_3".to_string(), "grep".to_string()));
        flush_interrupted_pending_calls(&mut out, &mut pending);
        assert!(pending.is_empty());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].1.len(), 3);
        assert_eq!(out[0].1[2]["functionResponse"]["id"], "call_3");
    }

    #[test]
    fn payload_has_finish_reason_detects_non_empty_candidate_finish_reason() {
        assert!(!payload_has_finish_reason(&json!({})));
        assert!(!payload_has_finish_reason(&json!({"candidates": null})));
        assert!(!payload_has_finish_reason(&json!({"candidates": []})));
        assert!(!payload_has_finish_reason(&json!({
            "candidates": [
                {"content": {"parts": [{"text": "partial"}]}},
                {"finishReason": null},
                {"finishReason": 1},
                {"finishReason": ""},
                {"finishReason": "   \t\n"}
            ]
        })));
        assert!(payload_has_finish_reason(&json!({
            "candidates": [
                {"finishReason": "  "},
                {"finishReason": "STOP"}
            ]
        })));
        assert!(payload_has_finish_reason(&json!({
            "candidates": [{"finishReason": "MAX_TOKENS"}]
        })));
    }
}
