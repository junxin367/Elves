//! 统一协议中间表示（IR）、请求级工具目录、模型能力适配与流式 SSE 帧解析器。
//!
//! 所有入站协议（OpenAI Responses / Chat Completions / Anthropic Messages）与出站协议
//! （Responses / Chat Completions / Anthropic Messages / Google Gemini）均经由本 IR 双向映射，
//! 实现“同协议直通透传、跨协议全方向对称翻译”。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Mutex, OnceLock};

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::protocol_proxy::{UpstreamResponseProtocol, supported_reasoning_efforts_for_model};

pub const ELVES_SIG_PREFIX: &str = "elves-sig-v1:";
pub const ELVES_SIG_JSON_PREFIX: &str = "elves-sig-v1:json:";
pub const ELVES_SERVER_CONTENT_PREFIX: &str = "elves-anthropic-content-v1:";

pub const WEB_SEARCH_DISCOVERY_QUERY: &str = "web search tavily exa";
pub const WEB_SEARCH_UNAVAILABLE_ERROR: &str = "上游返回了客户端 web_search 调用，但当前会话没有可执行的搜索工具。请启用搜索 MCP 工具和客户端 tool_search 后重试。";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IrRole {
    System,
    Developer,
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageSource {
    Base64 { media_type: String, data: String },
    Url(String),
}

/// 解析 `data:<media>[;params];base64,<payload>`：
/// 忽略 `;base64` 大小写、剥离 `;charset=...` 等附加参数、移除空白并将 URL-safe / 无 padding base64 规范化为标准 padded base64。
fn parse_base64_data_uri(raw: &str, default_media_type: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("data:")
        .or_else(|| trimmed.strip_prefix("DATA:"))?;
    let (meta, raw_data) = rest.split_once(',')?;
    let parts: Vec<&str> = meta.split(';').map(str::trim).collect();
    let is_base64 = parts
        .iter()
        .skip(1)
        .any(|p| p.eq_ignore_ascii_case("base64"));
    if !is_base64 {
        return None;
    }
    let media_type = parts
        .first()
        .copied()
        .filter(|s| !s.is_empty())
        .unwrap_or(default_media_type)
        .to_ascii_lowercase();
    Some((media_type, normalize_base64_payload(raw_data)))
}

/// 将跨协议图片或文档来源统一序列化为 `data:<media_type>;base64,<data>` 或原始 URL 字符串：
/// - `Some(media_type)`：按 Base64 Data URI 格式化；
/// - `None`：按原始 URL 字符串返回。
pub fn format_media_source_data_uri_or_url(media_type: Option<&str>, data_or_url: &str) -> String {
    match media_type {
        Some(media_type) => format!("data:{media_type};base64,{data_or_url}"),
        None => data_or_url.to_string(),
    }
}

impl ImageSource {
    /// 解析 `data:<media>[;params];base64,<payload>` 或普通 HTTP(S) URL：
    /// 忽略 `;base64` 大小写、剥离 `;charset=...` 等附加参数、移除空白并将 URL-safe / 无 padding base64 规范化为标准 padded base64。
    pub fn from_url_or_data_uri(url: &str) -> Self {
        let trimmed = url.trim();
        if let Some((media_type, data)) = parse_base64_data_uri(trimmed, "image/png") {
            return Self::Base64 { media_type, data };
        }
        Self::Url(trimmed.to_string())
    }

    pub fn to_data_uri_or_url(&self) -> String {
        let (media_type, payload) = match self {
            Self::Base64 { media_type, data } => (Some(media_type.as_str()), data.as_str()),
            Self::Url(url) => (None, url.as_str()),
        };
        format_media_source_data_uri_or_url(media_type, payload)
    }
}

/// 跨协议文档/PDF 来源（Responses `input_file` ↔ Anthropic `document` ↔ Gemini `inlineData`/`fileData` ↔ Chat `file`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentSource {
    Base64 { media_type: String, data: String },
    Url(String),
}

impl DocumentSource {
    pub fn from_url_or_data_uri(raw: &str, default_media_type: &str) -> Self {
        let trimmed = raw.trim();
        if let Some((media_type, data)) = parse_base64_data_uri(trimmed, default_media_type) {
            return Self::Base64 { media_type, data };
        }
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            Self::Url(trimmed.to_string())
        } else {
            Self::Base64 {
                media_type: default_media_type.to_ascii_lowercase(),
                data: normalize_base64_payload(trimmed),
            }
        }
    }

    pub fn media_type(&self) -> &str {
        match self {
            Self::Base64 { media_type, .. } => media_type.as_str(),
            Self::Url(_) => "application/pdf",
        }
    }
}

pub fn normalize_base64_payload(raw: &str) -> String {
    let cleaned: String = raw.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if cleaned.is_empty() {
        return cleaned;
    }
    let decoded = STANDARD
        .decode(&cleaned)
        .or_else(|_| STANDARD_NO_PAD.decode(&cleaned))
        .or_else(|_| URL_SAFE.decode(&cleaned))
        .or_else(|_| URL_SAFE_NO_PAD.decode(&cleaned));
    match decoded {
        Ok(bytes) => STANDARD.encode(bytes),
        Err(_) => cleaned,
    }
}

/// 网页引用标注（Anthropic `citations` / `citations_delta` ↔ Responses `url_citation` annotations）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IrCitation {
    pub url: String,
    pub title: Option<String>,
    pub cited_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum IrToolResultContent {
    Text(String),
    Image(ImageSource),
    Document {
        source: DocumentSource,
        filename: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum IrPart {
    Text {
        text: String,
        cache_control: Option<Value>,
    },
    Image {
        source: ImageSource,
        cache_control: Option<Value>,
    },
    Document {
        source: DocumentSource,
        filename: Option<String>,
        cache_control: Option<Value>,
    },
    Thinking {
        text: String,
        /// Anthropic 原生思考签名（或 `elves-sig-v1:` 封包，仅按签发源校验后用于 Anthropic 回放，绝不发往 OpenAI Responses 上游）。
        signature: Option<String>,
        redacted_data: Option<String>,
        /// 原生 OpenAI Responses 返回的加密思考密文（可安全回放给 OpenAI Responses 上游）。
        sealed_responses_content: Option<String>,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: String,
        thought_signature: Option<String>,
    },
    ToolResult {
        tool_call_id: String,
        name: Option<String>,
        content: Vec<IrToolResultContent>,
        is_error: bool,
        cache_control: Option<Value>,
    },
    /// Anthropic 服务端内置块（`server_tool_use` / `*_tool_result`）不透明历史回放，非 Anthropic 目标安全跳过。
    ServerContent { raw: Value },
    /// 附着在回复正文上的网页引用标注（如 Anthropic `web_search` citations）。
    Citation(IrCitation),
}

/// 提取非空白 `IrPart::Text` 并以换行符拼接（过滤仅空白文本与其他分片类型）。
pub fn join_non_empty_text_parts(parts: &[IrPart]) -> String {
    parts
        .iter()
        .filter_map(|p| match p {
            IrPart::Text { text, .. } if !text.trim().is_empty() => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 提取工具结果中的全部文本分片并以换行符拼接（忽略图片与文档分片）。
pub fn join_tool_result_text(content: &[IrToolResultContent]) -> String {
    content
        .iter()
        .filter_map(|c| match c {
            IrToolResultContent::Text(t) => Some(t.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 从 `image_url` JSON 字段中提取 URL 字符串（兼容直接字符串与 `{"url": "..."}` 对象）。
pub fn extract_image_url_value(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| value.get("url").and_then(Value::as_str))
}

/// 构造 `IrPart::ToolCall` 并同步 Gemini `thought_signature` 缓存：
/// - `generate_missing_id == true` 时为空 `raw_id` 生成默认 `call` ID；
/// - `remember_signature == true`（响应侧）将非空签名写入缓存，否则（请求侧）在签名缺失时按 ID 从缓存回填。
pub fn build_tool_call_part(
    raw_id: Option<&str>,
    name: String,
    arguments: String,
    thought_signature: Option<String>,
    generate_missing_id: bool,
    remember_signature: bool,
) -> IrPart {
    let id = match raw_id.filter(|s| !s.is_empty()) {
        Some(existing) => existing.to_string(),
        None if generate_missing_id => generate_id("call"),
        None => String::new(),
    };
    let thought_signature = thought_signature.filter(|s| !s.is_empty());
    let thought_signature = if remember_signature {
        if let Some(sig) = thought_signature.as_deref() {
            remember_gemini_thought_signature(&id, sig);
        }
        thought_signature
    } else {
        thought_signature.or_else(|| lookup_gemini_thought_signature(&id))
    };
    IrPart::ToolCall {
        id,
        name,
        arguments,
        thought_signature,
    }
}

/// 展开函数协议下的允许工具列表并过滤掉未发出的悬空工具名；若无有效工具则返回 `None`，避免上游 400。
pub fn resolve_emitted_allowed_tools(
    tool_catalog: &ToolCatalog,
    tools: &[String],
    emitted_names: &HashSet<String>,
) -> Option<Vec<String>> {
    let allowed: Vec<String> = tool_catalog
        .expand_allowed_tools_for_function_protocol(tools)
        .into_iter()
        .filter(|n| emitted_names.contains(n))
        .collect();
    (!allowed.is_empty()).then_some(allowed)
}

/// 解析 `json_schema` 结构化输出对象字段到 `IrResponseFormat::JsonSchema`：
/// - `force_strict_without_description == true`（Anthropic）：固定 `description = None`、`strict = Some(true)`；
/// - `force_strict_without_description == false`（Chat / Responses）：按输入字段读取 `description` 与 `strict`。
pub fn decode_json_schema_response_format(
    inner: &Value,
    force_strict_without_description: bool,
) -> IrResponseFormat {
    let name = inner
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("response")
        .to_string();
    let schema = inner
        .get("schema")
        .cloned()
        .unwrap_or_else(|| json!({"type": "object"}));
    let (description, strict) = if force_strict_without_description {
        (None, Some(true))
    } else {
        (
            inner
                .get("description")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            inner.get("strict").and_then(Value::as_bool),
        )
    };
    IrResponseFormat::JsonSchema {
        name,
        description,
        schema,
        strict,
    }
}

/// 解码 OpenAI Chat / Responses 结构化输出配置到统一 `IrResponseFormat`：
/// - `nested_json_schema == true`（Chat）：优先读取嵌套 `json_schema` 子对象，缺失时回退外层对象；
/// - `nested_json_schema == false`（Responses）：直接从平铺外层对象读取字段。
pub fn decode_response_format(val: &Value, nested_json_schema: bool) -> Option<IrResponseFormat> {
    match val.get("type").and_then(Value::as_str)? {
        "text" => Some(IrResponseFormat::Text),
        "json_object" => Some(IrResponseFormat::JsonObject),
        "json_schema" => {
            let inner = if nested_json_schema {
                val.get("json_schema").unwrap_or(val)
            } else {
                val
            };
            Some(decode_json_schema_response_format(inner, false))
        }
        _ => None,
    }
}

/// 编码统一 `IrResponseFormat` 为 OpenAI Chat / Responses 结构化输出 JSON：
/// - `nested_json_schema == true`（Chat）：`{"type": "json_schema", "json_schema": {...}}`；
/// - `nested_json_schema == false`（Responses）：`{"type": "json_schema", "name": ..., "schema": ...}`。
pub fn encode_response_format(fmt: &IrResponseFormat, nested_json_schema: bool) -> Value {
    match fmt {
        IrResponseFormat::Text => json!({"type": "text"}),
        IrResponseFormat::JsonObject => json!({"type": "json_object"}),
        IrResponseFormat::JsonSchema {
            name,
            description,
            schema,
            strict,
        } => {
            let mut obj = Map::new();
            if !nested_json_schema {
                obj.insert("type".into(), json!("json_schema"));
            }
            obj.insert("name".into(), json!(name));
            if let Some(desc) = description {
                obj.insert("description".into(), json!(desc));
            }
            obj.insert("schema".into(), schema.clone());
            if let Some(s) = strict {
                obj.insert("strict".into(), json!(s));
            }
            if nested_json_schema {
                json!({
                    "type": "json_schema",
                    "json_schema": Value::Object(obj)
                })
            } else {
                Value::Object(obj)
            }
        }
    }
}

/// 将文档来源与可选文件名编码为 OpenAI 协议文件块：
/// - `nested_under_file == true`（Chat）：`{"type": "file", "file": {filename?, file_data|file_url}}`；
/// - `nested_under_file == false`（Responses）：`{"type": "input_file", filename?, file_data|file_url}`。
pub fn encode_openai_file_block(
    source: &DocumentSource,
    filename: Option<&str>,
    nested_under_file: bool,
) -> Value {
    let mut fields = Map::new();
    if !nested_under_file {
        fields.insert("type".into(), json!("input_file"));
    }
    if let Some(name) = filename.filter(|s| !s.is_empty()) {
        fields.insert("filename".into(), json!(name));
    }
    match source {
        DocumentSource::Base64 { media_type, data } => {
            fields.insert(
                "file_data".into(),
                json!(format!("data:{media_type};base64,{data}")),
            );
        }
        DocumentSource::Url(url) => {
            fields.insert("file_url".into(), json!(url));
        }
    }
    if nested_under_file {
        json!({"type": "file", "file": Value::Object(fields)})
    } else {
        Value::Object(fields)
    }
}

/// 提取 usage 对象中的 5m/1h 缓存写入 TTL 明细与总缓存写入 token 数（缺失显式总值时回退 `c5 + c1h`）。
/// 返回 `(cache_creation_total, ephemeral_5m, ephemeral_1h)`。
pub fn decode_cache_creation_ttl_tokens(
    usage: &Value,
    explicit_total: Option<&Value>,
) -> (u64, u64, u64) {
    let c5 = usage
        .pointer("/cache_creation/ephemeral_5m_input_tokens")
        .or_else(|| usage.get("cache_creation_5m_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let c1h = usage
        .pointer("/cache_creation/ephemeral_1h_input_tokens")
        .or_else(|| usage.get("cache_creation_1h_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total = explicit_total
        .and_then(Value::as_u64)
        .unwrap_or_else(|| c5.saturating_add(c1h));
    (total, c5, c1h)
}

/// 解码 OpenAI Chat / Responses `function` 工具定义为统一 `IrTool`。
/// - `namespace_description` 或 `trim_empty_description == true` 时经 `combine_namespace_description` 合并并把纯空白描述折叠为 `None`；
/// - `trim_empty_description == false` 且无命名空间描述时保留原始 `description` 字符串；
/// - `fallback_outer_strict == true` 时在 `func.strict` 缺失时回退外层 `raw.strict`。
pub fn decode_openai_function_tool(
    raw: &Value,
    namespace: Option<String>,
    namespace_description: Option<&str>,
    fallback_outer_strict: bool,
    trim_empty_description: bool,
) -> Option<IrTool> {
    let func = raw.get("function").unwrap_or(raw);
    let name = func
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if name.is_empty() {
        return None;
    }
    let raw_desc = func.get("description").and_then(Value::as_str);
    let description = if trim_empty_description || namespace_description.is_some() {
        let combined = combine_namespace_description(
            namespace_description.unwrap_or_default(),
            raw_desc.unwrap_or_default(),
        );
        (!combined.is_empty()).then_some(combined)
    } else {
        raw_desc.map(ToOwned::to_owned)
    };
    let strict_val = if fallback_outer_strict {
        func.get("strict").or_else(|| raw.get("strict"))
    } else {
        func.get("strict")
    };
    Some(IrTool {
        name,
        namespace,
        description,
        parameters: func
            .get("parameters")
            .cloned()
            .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
        strict: strict_val.and_then(Value::as_bool),
        tool_type: "function".to_string(),
        raw: None,
        cache_control: None,
    })
}

/// 将统一 `IrToolChoice` 编码为 OpenAI 家族（Chat / Responses）`tool_choice` JSON：
/// - `Auto` / `None` / `Required` 统一映射为 `"auto"` / `"none"` / `"required"`；
/// - `Tool` 与 `AllowedTools` 交给调用方回调按协议格式编码。
pub fn encode_openai_tool_choice(
    choice: &IrToolChoice,
    encode_tool: impl FnOnce(&str) -> Option<Value>,
    encode_allowed_tools: impl FnOnce(bool, &[String]) -> Option<Value>,
) -> Option<Value> {
    match choice {
        IrToolChoice::Auto => Some(json!("auto")),
        IrToolChoice::None => Some(json!("none")),
        IrToolChoice::Required => Some(json!("required")),
        IrToolChoice::Tool(name) => encode_tool(name),
        IrToolChoice::AllowedTools { required, tools } => encode_allowed_tools(*required, tools),
    }
}

/// 统一处理流解码器 `finish` 的幂等收尾守卫：
/// - 已完成时直接返回空列表；
/// - 首次收尾时置位 `emitted_done`，上游未发出终态事件即断流时返回 `incomplete_upstream_stream` 错误，绝不伪造正常完成；
/// - 否则执行 `build_done` 构造最终 `IrEvent::Done` 或协议特有终态校验错误。
pub fn finish_stream_tail(
    emitted_done: &mut bool,
    saw_terminal: bool,
    incomplete_message: &str,
    build_done: impl FnOnce() -> Result<(IrStopReason, Option<IrUsage>), (&'static str, &'static str)>,
) -> Vec<IrEvent> {
    if *emitted_done {
        return Vec::new();
    }
    *emitted_done = true;
    if !saw_terminal {
        return vec![IrEvent::Error {
            code: Some("incomplete_upstream_stream".to_string()),
            message: incomplete_message.to_string(),
        }];
    }
    match build_done() {
        Ok((stop_reason, usage)) => vec![IrEvent::Done { stop_reason, usage }],
        Err((code, message)) => vec![IrEvent::Error {
            code: Some(code.to_string()),
            message: message.to_string(),
        }],
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct IrSystemBlock {
    pub text: String,
    pub cache_control: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IrMessage {
    pub role: IrRole,
    pub parts: Vec<IrPart>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IrTool {
    pub name: String,
    pub namespace: Option<String>,
    pub description: Option<String>,
    pub parameters: Value,
    pub strict: Option<bool>,
    pub tool_type: String,
    pub raw: Option<Value>,
    pub cache_control: Option<Value>,
}

impl IrTool {
    /// Codex `custom`（如 `apply_patch`）、内置代理工具（`local_shell`/`computer_use*`）、`tool_search` 与标准 `function` 均向跨协议目标暴露为可调用函数。
    pub fn is_callable_function(&self) -> bool {
        matches!(
            self.tool_type.as_str(),
            "function" | "custom" | "tool_search"
        ) || is_builtin_proxy_tool_type(&self.tool_type)
    }

    pub fn is_web_search(&self) -> bool {
        is_web_search_tool_type(&self.tool_type)
    }

    pub fn is_tool_search(&self) -> bool {
        self.tool_type == "tool_search"
    }

    pub fn custom_kind(&self) -> CustomToolKind {
        detect_custom_tool_kind(&self.name, self.raw.as_ref(), &self.tool_type)
    }
}

pub fn is_web_search_tool_type(tool_type: &str) -> bool {
    matches!(
        tool_type,
        "web_search" | "web_search_preview" | "web_search_preview_2025_03_11"
    ) || tool_type.starts_with("web_search_")
}

pub fn is_builtin_proxy_tool_type(tool_type: &str) -> bool {
    matches!(
        tool_type,
        "local_shell" | "computer_use" | "computer_use_preview"
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CustomToolKind {
    #[default]
    Raw,
    ApplyPatch,
    BuiltIn,
}

/// Codex `apply_patch` 跨协议结构化五动作代理（参考旧版 `protocol_proxy.rs`）：
/// 避免非 GPT 模型直接拼自由文本 patch 语法出错，同时支持历史补丁解析回放与回包单行校验重建。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ApplyPatchAction {
    AddFile,
    DeleteFile,
    UpdateFile,
    ReplaceFile,
    Batch,
}

impl ApplyPatchAction {
    pub const ALL: [Self; 5] = [
        Self::AddFile,
        Self::DeleteFile,
        Self::UpdateFile,
        Self::ReplaceFile,
        Self::Batch,
    ];

    pub fn suffix(self) -> &'static str {
        match self {
            Self::AddFile => "add_file",
            Self::DeleteFile => "delete_file",
            Self::UpdateFile => "update_file",
            Self::ReplaceFile => "replace_file",
            Self::Batch => "batch",
        }
    }

    pub fn item_id(self, call_id: &str) -> String {
        format!("ctc_patch_{}_{call_id}", self.suffix())
    }

    pub fn from_item_id(item_id: Option<&str>, call_id: &str) -> Option<Self> {
        let item_id = item_id?;
        Self::ALL
            .into_iter()
            .find(|action| item_id == action.item_id(call_id))
    }

    pub fn from_upstream_name(name: &str) -> Option<Self> {
        if name.ends_with("_add_file") {
            Some(Self::AddFile)
        } else if name.ends_with("_delete_file") {
            Some(Self::DeleteFile)
        } else if name.ends_with("_update_file") {
            Some(Self::UpdateFile)
        } else if name.ends_with("_replace_file") {
            Some(Self::ReplaceFile)
        } else if name.ends_with("_batch") {
            Some(Self::Batch)
        } else {
            None
        }
    }
}

pub fn detect_custom_tool_kind(name: &str, raw: Option<&Value>, tool_type: &str) -> CustomToolKind {
    if name == "apply_patch" {
        return CustomToolKind::ApplyPatch;
    }
    if let Some(definition) = raw
        .and_then(|v| v.pointer("/format/definition"))
        .and_then(Value::as_str)
    {
        if definition.contains("begin_patch")
            && definition.contains("end_patch")
            && definition.contains("add_hunk")
        {
            return CustomToolKind::ApplyPatch;
        }
    }
    if is_builtin_proxy_tool_type(tool_type) {
        CustomToolKind::BuiltIn
    } else {
        CustomToolKind::Raw
    }
}

pub fn flatten_namespace_tool_name(namespace: &str, name: &str) -> String {
    let namespace = namespace.trim();
    let name = name.trim();
    if namespace.is_empty() {
        return name.to_string();
    }
    if name.is_empty() {
        return namespace.to_string();
    }
    if name.starts_with(&format!("{namespace}__")) {
        return name.to_string();
    }
    if namespace.ends_with("__") || name.starts_with("__") {
        format!("{namespace}{name}")
    } else {
        format!("{namespace}__{name}")
    }
}

pub fn combine_namespace_description(
    namespace_description: &str,
    child_description: &str,
) -> String {
    let ns = namespace_description.trim();
    let child = child_description.trim();
    match (ns.is_empty(), child.is_empty()) {
        (true, true) => String::new(),
        (true, false) => child.to_string(),
        (false, true) => ns.to_string(),
        (false, false) => format!("{ns}\n\n{child}"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IrToolChoice {
    Auto,
    None,
    Required,
    Tool(String),
    /// 受限工具子集（Responses `allowed_tools` / Chat `allowed_tools` / Anthropic 过滤子集 / Gemini `allowedFunctionNames`）。
    AllowedTools {
        required: bool,
        tools: Vec<String>,
    },
}

/// 跨协议结构化输出格式（归一化 Chat 嵌套 `response_format` 与 Responses 扁平 `text.format`）。
#[derive(Debug, Clone, PartialEq)]
pub enum IrResponseFormat {
    Text,
    JsonObject,
    JsonSchema {
        name: String,
        description: Option<String>,
        schema: Value,
        strict: Option<bool>,
    },
}

/// 单条工具在请求级目录中的身份元数据，支持全方向（Responses / Anthropic / Chat / Gemini）双向无损还原。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolAliasEntry {
    pub upstream_alias: String,
    pub original_name: String,
    pub namespace: Option<String>,
    pub is_custom: bool,
    pub custom_kind: CustomToolKind,
    pub patch_action: Option<ApplyPatchAction>,
    pub is_tool_search: bool,
    pub is_web_search: bool,
    pub is_collaboration: bool,
}

/// 当上游模型不支持服务端 `web_search` 时，自动选出的客户端 MCP 搜索兜底工具（如 Tavily / Exa）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebSearchFallbackSpec {
    pub upstream_alias: String,
    pub namespace: Option<String>,
    pub name: String,
    pub query_parameter: String,
    pub score: i32,
}

/// 单次请求级工具双向映射表：
/// 1. 保留 Codex `namespace`、`custom`（如 `apply_patch` 五动作结构化代理）、`local_shell`/`computer_use*`、
///    `collaboration` V2 子智能体、`tool_search` 与 `web_search` 身份；
/// 2. 对超 64 字符、含非法字符或跨命名空间同名的工具名生成唯一合法的 `upstream_alias`，并在响应/流式阶段精确还原。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToolCatalog {
    by_alias: HashMap<String, ToolAliasEntry>,
    by_identity: HashMap<(Option<String>, String), String>,
    patch_action_aliases: HashMap<(Option<String>, String, ApplyPatchAction), String>,
    web_search_alias: Option<String>,
    tool_search_alias: Option<String>,
    pub web_search_fallback: Option<WebSearchFallbackSpec>,
    pub web_search_discovery_attempted: bool,
}

impl ToolCatalog {
    pub fn from_tools(tools: &mut [IrTool], web_search_discovery_attempted: bool) -> Self {
        let mut catalog = Self {
            web_search_discovery_attempted,
            ..Self::default()
        };
        let mut used_aliases: HashSet<String> = HashSet::new();

        // 保留内置 `tool_search` / `web_search` 名称，避免普通/补丁工具抢占内置名称空间。
        for tool in tools.iter() {
            if tool.is_web_search() {
                used_aliases.insert(tool.tool_type.clone());
                used_aliases.insert("web_search".to_string());
            } else if tool.is_tool_search() {
                used_aliases.insert("tool_search".to_string());
            }
        }

        for tool in tools.iter_mut() {
            let ns = tool
                .namespace
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let orig_name = tool.name.trim().to_string();
            if orig_name.is_empty() {
                continue;
            }
            let is_builtin_proxy = is_builtin_proxy_tool_type(&tool.tool_type);
            let is_custom = tool.tool_type == "custom" || is_builtin_proxy;
            let custom_kind = if is_custom {
                detect_custom_tool_kind(&orig_name, tool.raw.as_ref(), &tool.tool_type)
            } else {
                CustomToolKind::Raw
            };
            let is_tool_search = tool.tool_type == "tool_search";
            let is_web_search = tool.is_web_search();
            let is_collaboration = is_codex_collaboration_tool(ns.as_deref(), &orig_name);

            if is_collaboration {
                strip_collaboration_encrypted_message_prop(&mut tool.parameters);
            }

            let raw_base = flatten_namespace_tool_name(ns.as_deref().unwrap_or(""), &orig_name);
            let alias = if is_web_search || is_tool_search {
                let preferred = if is_tool_search {
                    "tool_search".to_string()
                } else {
                    tool.tool_type.clone()
                };
                used_aliases.insert(preferred.clone());
                preferred
            } else {
                allocate_unique_tool_alias(&raw_base, &mut used_aliases)
            };

            if tool.is_callable_function() || is_web_search {
                tool.name = alias.clone();
            }

            if is_web_search && catalog.web_search_alias.is_none() {
                catalog.web_search_alias = Some(alias.clone());
            }
            if is_tool_search && catalog.tool_search_alias.is_none() {
                catalog.tool_search_alias = Some(alias.clone());
            }

            // 仅把真实客户端可执行的 `function` 工具纳入 MCP 搜索兜底候选（排除 web_search / tool_search 自身）。
            if tool.tool_type == "function" {
                catalog.maybe_register_web_search_fallback(
                    &alias,
                    ns.as_deref(),
                    &orig_name,
                    tool.description.as_deref().unwrap_or_default(),
                    &tool.parameters,
                );
            }

            let entry = ToolAliasEntry {
                upstream_alias: alias.clone(),
                original_name: orig_name.clone(),
                namespace: ns.clone(),
                is_custom,
                custom_kind,
                patch_action: None,
                is_tool_search,
                is_web_search,
                is_collaboration,
            };
            catalog
                .by_identity
                .entry((ns.clone(), orig_name.clone()))
                .or_insert_with(|| alias.clone());
            if ns.is_none() {
                catalog
                    .by_identity
                    .entry((None, alias.clone()))
                    .or_insert_with(|| alias.clone());
            }
            catalog.by_alias.insert(alias, entry);

            // `apply_patch` 在共享名称空间内预分配 5 个结构化动作工具别名，供 Anthropic/Chat/Gemini 对称展开与还原。
            if is_custom && custom_kind == CustomToolKind::ApplyPatch {
                register_apply_patch_action_aliases(
                    &mut catalog,
                    &mut used_aliases,
                    ns.as_deref(),
                    &orig_name,
                    &raw_base,
                );
            }
        }

        catalog
    }

    pub fn from_custom_names(custom_tools: HashSet<String>) -> Self {
        let mut catalog = Self::default();
        let mut used: HashSet<String> = HashSet::new();
        for name in custom_tools {
            let custom_kind = detect_custom_tool_kind(&name, None, "custom");
            used.insert(name.clone());
            let entry = ToolAliasEntry {
                upstream_alias: name.clone(),
                original_name: name.clone(),
                namespace: None,
                is_custom: true,
                custom_kind,
                patch_action: None,
                is_tool_search: false,
                is_web_search: false,
                is_collaboration: false,
            };
            catalog
                .by_identity
                .insert((None, name.clone()), name.clone());
            catalog.by_alias.insert(name.clone(), entry);
            if custom_kind == CustomToolKind::ApplyPatch {
                register_apply_patch_action_aliases(&mut catalog, &mut used, None, &name, &name);
            }
        }
        catalog
    }

    fn maybe_register_web_search_fallback(
        &mut self,
        alias: &str,
        namespace: Option<&str>,
        orig_name: &str,
        description: &str,
        parameters: &Value,
    ) {
        let Some(score) =
            web_search_fallback_score(namespace.unwrap_or_default(), orig_name, alias, description)
        else {
            return;
        };
        if self
            .web_search_fallback
            .as_ref()
            .is_some_and(|existing| existing.score >= score)
        {
            return;
        }
        self.web_search_fallback = Some(WebSearchFallbackSpec {
            upstream_alias: alias.to_string(),
            namespace: namespace.map(ToOwned::to_owned),
            name: orig_name.to_string(),
            query_parameter: web_search_fallback_query_parameter(parameters),
            score,
        });
    }

    pub fn resolve_alias(&self, namespace: Option<&str>, name: &str) -> Option<&str> {
        let trimmed = name.trim();
        let ns = namespace
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if let Some(alias) = self.by_identity.get(&(ns.clone(), trimmed.to_string())) {
            return Some(alias.as_str());
        }
        if ns.is_none() {
            if self.by_alias.contains_key(trimmed) {
                return self
                    .by_alias
                    .get(trimmed)
                    .map(|e| e.upstream_alias.as_str());
            }
            // 若调用方仅给扁平名或无命名空间原名，尝试唯一匹配（跳过由 apply_patch 展开出的动作别名）。
            let mut matched: Option<&str> = None;
            for entry in self.by_alias.values() {
                if entry.patch_action.is_none() && entry.original_name == trimmed {
                    if matched.is_some() {
                        return None;
                    }
                    matched = Some(entry.upstream_alias.as_str());
                }
            }
            if matched.is_some() {
                return matched;
            }
        }
        if is_web_search_tool_type(trimmed) {
            return self.web_search_alias.as_deref();
        }
        if trimmed == "tool_search" {
            return self.tool_search_alias.as_deref();
        }
        None
    }

    pub fn entry(&self, alias: &str) -> Option<&ToolAliasEntry> {
        self.by_alias.get(alias)
    }

    pub fn restore_name(&self, alias: &str) -> String {
        self.by_alias
            .get(alias)
            .map(|e| e.original_name.clone())
            .unwrap_or_else(|| alias.to_string())
    }

    pub fn patch_action_alias(
        &self,
        namespace: Option<&str>,
        original_name: &str,
        action: ApplyPatchAction,
    ) -> Option<&str> {
        let ns = namespace
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        self.patch_action_aliases
            .get(&(ns, original_name.to_string(), action))
            .map(String::as_str)
    }

    /// 跨协议函数端点（Anthropic / Chat / Gemini）展开单个 `IrTool`：
    /// - `apply_patch` 自定义工具展开为 5 个结构化动作函数；
    /// - 其他 `custom` / `local_shell` / `computer_use*` 工具包装为单字符串参数 `{"input": string}` 函数；
    /// - 普通 `function` / `tool_search` 保持原样。
    pub fn expand_tool_for_function_protocol(&self, tool: &IrTool) -> Vec<IrTool> {
        if let Some(entry) = self.by_alias.get(&tool.name) {
            if entry.is_custom && entry.custom_kind == CustomToolKind::ApplyPatch {
                let raw_desc = tool.description.as_deref().unwrap_or_default();
                let mut out = Vec::with_capacity(ApplyPatchAction::ALL.len());
                for action in ApplyPatchAction::ALL {
                    let alias = self
                        .patch_action_alias(
                            entry.namespace.as_deref(),
                            &entry.original_name,
                            action,
                        )
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| format!("{}_{}", tool.name, action.suffix()));
                    out.push(IrTool {
                        name: alias,
                        namespace: entry.namespace.clone(),
                        description: Some(apply_patch_action_description(raw_desc, action)),
                        parameters: apply_patch_action_schema(action),
                        strict: None,
                        tool_type: "function".to_string(),
                        raw: None,
                        cache_control: tool.cache_control.clone(),
                    });
                }
                return out;
            }
            if entry.is_custom {
                let raw_desc = tool.description.as_deref().unwrap_or_default();
                return vec![IrTool {
                    name: tool.name.clone(),
                    namespace: entry.namespace.clone(),
                    description: Some(generic_custom_tool_description(&tool.name, raw_desc)),
                    parameters: generic_custom_tool_schema(),
                    strict: None,
                    tool_type: "function".to_string(),
                    raw: None,
                    cache_control: tool.cache_control.clone(),
                }];
            }
        }
        vec![tool.clone()]
    }

    /// 单个 `tool_choice: Tool(name)` 发往函数协议时，若目标为 `apply_patch` 则映射到 `_batch` 动作工具。
    pub fn resolve_tool_choice_name_for_function_protocol(&self, name: &str) -> String {
        if let Some(entry) = self.by_alias.get(name) {
            if entry.is_custom
                && entry.custom_kind == CustomToolKind::ApplyPatch
                && entry.patch_action.is_none()
            {
                if let Some(batch_alias) = self.patch_action_alias(
                    entry.namespace.as_deref(),
                    &entry.original_name,
                    ApplyPatchAction::Batch,
                ) {
                    return batch_alias.to_string();
                }
            }
        }
        name.to_string()
    }

    /// `allowed_tools` 发往函数协议（Anthropic / Chat / Gemini）时，将 `apply_patch` 展开为全部 5 个动作别名。
    pub fn expand_allowed_tools_for_function_protocol(&self, tools: &[String]) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for name in tools {
            if let Some(entry) = self.by_alias.get(name) {
                if entry.is_custom
                    && entry.custom_kind == CustomToolKind::ApplyPatch
                    && entry.patch_action.is_none()
                {
                    for action in ApplyPatchAction::ALL {
                        if let Some(alias) = self.patch_action_alias(
                            entry.namespace.as_deref(),
                            &entry.original_name,
                            action,
                        ) {
                            if seen.insert(alias.to_string()) {
                                out.push(alias.to_string());
                            }
                        }
                    }
                    continue;
                }
            }
            if seen.insert(name.clone()) {
                out.push(name.clone());
            }
        }
        out
    }

    /// 历史 `custom_tool_call` 发往函数协议（Anthropic / Chat / Gemini）时改写为对应的结构化补丁动作工具与参数；
    /// 非 `apply_patch` 的普通 `custom` / `function` 保持原工具与原参数。
    pub fn rewrite_history_tool_call_for_function_protocol(
        &self,
        call_id: &str,
        name: &str,
        arguments: &str,
        raw_item_id: Option<&str>,
    ) -> (String, String) {
        let entry = self.by_alias.get(name);
        let is_patch = entry
            .map(|e| {
                e.is_custom
                    && e.custom_kind == CustomToolKind::ApplyPatch
                    && e.patch_action.is_none()
            })
            // 兼容没有工具声明的旧 apply_patch 历史，普通 custom 绝不按输入正文猜类型。
            .unwrap_or(name == "apply_patch");
        if !is_patch {
            return (name.to_string(), arguments.to_string());
        }

        let raw_input = extract_custom_raw_input_from_arguments(arguments);
        let mut operations = parse_apply_patch_operations(&raw_input);
        let action_hint = ApplyPatchAction::from_item_id(raw_item_id, call_id);
        // 兼容旧代理的整文件替换格式：仅合并同一路径的连续 delete_file + add_file。
        if action_hint.is_none()
            && operations.len() == 2
            && operations[0]["type"] == "delete_file"
            && operations[1]["type"] == "add_file"
            && operations[0]["path"] == operations[1]["path"]
        {
            operations.remove(0);
            operations[0]["type"] = json!("replace_file");
        }
        let ns = entry.and_then(|e| e.namespace.as_deref());
        let orig_name = entry.map(|e| e.original_name.as_str()).unwrap_or(name);

        if operations.len() == 1 && action_hint != Some(ApplyPatchAction::Batch) {
            let action = action_hint
                .or_else(|| {
                    operations[0]
                        .get("type")
                        .and_then(Value::as_str)
                        .and_then(single_apply_patch_action)
                })
                .unwrap_or(ApplyPatchAction::Batch);
            let target_alias = self
                .patch_action_alias(ns, orig_name, action)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("{name}_{}", action.suffix()));
            return (
                target_alias,
                build_apply_patch_operation_arguments(&operations[0], action),
            );
        }

        let batch_alias = self
            .patch_action_alias(ns, orig_name, ApplyPatchAction::Batch)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("{name}_batch"));
        (
            batch_alias,
            json!({ "operations": operations, "raw_patch": raw_input }).to_string(),
        )
    }

    /// 响应侧为 `custom_tool_call` 生成持久化的 `item_id`：
    /// `apply_patch` 动作工具写入 `ctc_patch_<action>_<call_id>`，便于多轮回放准确还原动作身份。
    pub fn custom_tool_item_id(&self, alias: &str, call_id: &str) -> String {
        self.by_alias
            .get(alias)
            .filter(|e| e.custom_kind == CustomToolKind::ApplyPatch)
            .and_then(|e| e.patch_action)
            .map(|action| action.item_id(call_id))
            .unwrap_or_else(|| format!("ctc_{call_id}"))
    }

    /// 响应侧将模型返回的工具参数还原为 Codex `custom_tool_call.input`：
    /// - `apply_patch` 动作工具：执行单行合法性校验并拼装 `*** Begin Patch ... *** End Patch`；
    /// - 普通 `custom` 工具：原样取出 `input` 字符串（保留前后空白和原始 JSON 文本）。
    pub fn reconstruct_custom_input(&self, alias: &str, arguments: &str) -> String {
        if let Some(entry) = self.by_alias.get(alias) {
            if entry.custom_kind == CustomToolKind::ApplyPatch {
                return reconstruct_apply_patch_input(entry.patch_action, arguments);
            }
        }
        reconstruct_generic_custom_input(arguments)
    }

    pub fn is_web_search_alias(&self, alias: &str) -> bool {
        self.by_alias.get(alias).is_some_and(|e| e.is_web_search) || is_web_search_tool_type(alias)
    }

    pub fn is_custom_alias(&self, alias: &str) -> bool {
        self.by_alias.get(alias).is_some_and(|e| e.is_custom)
    }

    pub fn is_tool_search_alias(&self, alias: &str) -> bool {
        self.by_alias.get(alias).is_some_and(|e| e.is_tool_search) || alias == "tool_search"
    }

    pub fn has_web_search(&self) -> bool {
        self.web_search_alias.is_some()
    }

    pub fn has_tool_search(&self) -> bool {
        self.tool_search_alias.is_some()
    }

    pub fn can_execute_client_web_search(&self) -> bool {
        self.web_search_fallback.is_some()
            || (self.tool_search_alias.is_some() && !self.web_search_discovery_attempted)
    }

    pub fn has_declared_alias(&self, alias: &str) -> bool {
        self.by_alias.contains_key(alias)
    }
}

fn generic_custom_tool_description(name: &str, raw_description: &str) -> String {
    let mut text = format!(
        "Call {name} with a JSON object containing the string field `input`. \
         Put the raw tool payload inside `input`; do not send raw text as the argument object."
    );
    if !raw_description.trim().is_empty() {
        text.push_str("\n\nPayload instructions (apply only to the text inside `input`):\n");
        text.push_str(raw_description.trim());
    }
    text
}

fn generic_custom_tool_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "input": {
                "type": "string",
                "description": "Raw freeform input for this custom tool."
            }
        },
        "required": ["input"]
    })
}

fn apply_patch_action_description(raw_description: &str, action: ApplyPatchAction) -> String {
    let default_desc = match action {
        ApplyPatchAction::AddFile => {
            "Create one new file by providing a target path and full file content."
        }
        ApplyPatchAction::DeleteFile => "Delete one file by providing a target path.",
        ApplyPatchAction::UpdateFile => "Edit one existing file with structured hunks.",
        ApplyPatchAction::ReplaceFile => {
            "Replace one existing file by providing a target path and full new file content."
        }
        ApplyPatchAction::Batch => {
            "Edit files by providing structured JSON patch operations. \
             Each file path must appear in only one operation per batch; the executor rejects duplicate paths. \
             Combine edits to an existing file into the hunks of one update_file operation. \
             For add_file or replace_file, supply the final full content instead of adding a later update. \
             If sequential changes to the same file are necessary, use separate tool calls and wait for each to complete."
        }
    };
    let prefix = format!(
        "{default_desc} Use JSON arguments matching this tool's schema (proxy action: {}). The proxy generates the native patch.",
        action.suffix()
    );
    if raw_description.trim().is_empty() {
        prefix
    } else {
        format!(
            "{prefix}\n\nOriginal tool instructions (FREEFORM and patch-format rules apply to the generated patch, not to these JSON arguments):\n{}",
            raw_description.trim()
        )
    }
}

fn apply_patch_action_schema(action: ApplyPatchAction) -> Value {
    match action {
        ApplyPatchAction::AddFile => json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "path": { "type": "string", "description": "Target file path." },
                "content": { "type": "string", "description": "Full file content without patch '+' prefixes." }
            },
            "required": ["path", "content"]
        }),
        ApplyPatchAction::DeleteFile => json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "path": { "type": "string", "description": "Target file path." }
            },
            "required": ["path"]
        }),
        ApplyPatchAction::UpdateFile => json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "path": { "type": "string", "description": "Target file path." },
                "move_to": { "type": "string", "description": "Optional destination path for move operations." },
                "hunks": apply_patch_hunks_schema()
            },
            "required": ["path", "hunks"]
        }),
        ApplyPatchAction::ReplaceFile => json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "path": { "type": "string", "description": "Target file path." },
                "content": { "type": "string", "description": "Full replacement content." }
            },
            "required": ["path", "content"]
        }),
        ApplyPatchAction::Batch => json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "operations": {
                    "type": "array",
                    "description": "File patch operations with distinct target paths.",
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "type": { "type": "string", "enum": ["add_file", "delete_file", "update_file", "replace_file"] },
                            "path": { "type": "string" },
                            "move_to": { "type": "string", "description": "Optional destination path for move operations (update_file only)." },
                            "content": { "type": "string", "description": "Full file content for add_file / replace_file." },
                            "hunks": apply_patch_hunks_schema()
                        },
                        "required": ["type", "path"]
                    }
                }
            },
            "required": ["operations"]
        }),
    }
}

fn apply_patch_hunks_schema() -> Value {
    json!({
        "type": "array",
        "description": "Structured update hunks (required when type=update_file).",
        "items": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "context": { "type": "string", "description": "Optional @@ context header text." },
                "end_of_file": { "type": "boolean", "description": "Require this hunk to match at the end of the file." },
                "lines": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "op": { "type": "string", "enum": ["context", "add", "remove"] },
                            "text": { "type": "string" }
                        },
                        "required": ["op", "text"]
                    }
                }
            },
            "required": ["lines"]
        }
    })
}

fn extract_custom_raw_input_from_arguments(arguments: &str) -> String {
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(arguments) {
        if let Some(input) = map.get("input") {
            return match input {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
        }
    }
    arguments.to_string()
}

pub fn reconstruct_generic_custom_input(arguments: &str) -> String {
    let Ok(val) = serde_json::from_str::<Value>(arguments) else {
        return arguments.to_string();
    };
    match val.get("input") {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => arguments.to_string(),
    }
}

pub fn reconstruct_apply_patch_input(action: Option<ApplyPatchAction>, arguments: &str) -> String {
    let Ok(value) = serde_json::from_str::<Value>(arguments) else {
        return if action.is_some() {
            invalid_structured_patch(
                "structured tool arguments must be valid JSON",
                &json!(arguments),
            )
        } else {
            arguments.to_string()
        };
    };
    if !value.is_object() {
        return invalid_structured_patch("structured tool arguments must be an object", &value);
    }
    let raw_patch = value
        .get("raw_patch")
        .or_else(|| value.get("patch"))
        .or_else(|| value.get("input"))
        .filter(|v| !v.is_null());
    if let Some(raw_patch) = raw_patch {
        if action.is_some_and(|a| a != ApplyPatchAction::Batch) {
            return invalid_structured_patch(
                "raw patch fields are not allowed for single-operation tools",
                &value,
            );
        }
        if let Some(raw_str) = raw_patch.as_str().filter(|raw| !raw.is_empty()) {
            return raw_str.to_string();
        }
        return invalid_structured_patch("raw patch must be a non-empty string", &value);
    }
    if matches!(
        action,
        Some(ApplyPatchAction::AddFile | ApplyPatchAction::ReplaceFile)
    ) && !value.get("content").is_some_and(Value::is_string)
    {
        return invalid_structured_patch("file content must be a string", &value);
    }

    let operations = match action.unwrap_or(ApplyPatchAction::Batch) {
        ApplyPatchAction::AddFile => vec![json!({
            "type": "add_file",
            "path": value.get("path").and_then(Value::as_str).unwrap_or(""),
            "content": value.get("content").and_then(Value::as_str).unwrap_or("")
        })],
        ApplyPatchAction::DeleteFile => vec![json!({
            "type": "delete_file",
            "path": value.get("path").and_then(Value::as_str).unwrap_or("")
        })],
        ApplyPatchAction::UpdateFile => vec![json!({
            "type": "update_file",
            "path": value.get("path").and_then(Value::as_str).unwrap_or(""),
            "move_to": value.get("move_to").and_then(Value::as_str).unwrap_or(""),
            "hunks": value.get("hunks").cloned().unwrap_or_else(|| json!([]))
        })],
        ApplyPatchAction::ReplaceFile => vec![json!({
            "type": "replace_file",
            "path": value.get("path").and_then(Value::as_str).unwrap_or(""),
            "content": value.get("content").and_then(Value::as_str).unwrap_or("")
        })],
        ApplyPatchAction::Batch => value
            .get("operations")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    };

    if !valid_structured_patch_operations(&operations) {
        return invalid_structured_patch(
            "invalid structured patch fields; paths and hunk fields must be single-line",
            &value,
        );
    }
    build_apply_patch_text(&operations)
}

/// 返回明确无效的单行 JSON，交给 apply_patch 的参数验证报错；不回显可被当补丁指令执行的原始换行。
fn invalid_structured_patch(reason: &str, value: &Value) -> String {
    json!({
        "error": format!("Elves rejected structured patch: {reason}"),
        "arguments": value
    })
    .to_string()
}

pub fn valid_structured_patch_operations(operations: &[Value]) -> bool {
    let single_line = |value: Option<&Value>, required: bool| match value {
        Some(Value::String(text)) => {
            (!required || !text.is_empty()) && !text.contains(['\r', '\n'])
        }
        None | Some(Value::Null) => !required,
        _ => false,
    };
    !operations.is_empty()
        && operations.iter().all(|operation| {
            if !single_line(operation.get("path"), true)
                || !single_line(operation.get("move_to"), false)
            {
                return false;
            }
            match operation.get("type").and_then(Value::as_str) {
                Some("add_file" | "replace_file") => {
                    operation.get("content").is_some_and(Value::is_string)
                }
                Some("delete_file") => true,
                Some("update_file") => operation
                    .get("hunks")
                    .and_then(Value::as_array)
                    .is_some_and(|hunks| {
                        hunks.iter().all(|hunk| {
                            single_line(hunk.get("context"), false)
                                && hunk.get("lines").and_then(Value::as_array).is_some_and(
                                    |lines| {
                                        !lines.is_empty()
                                            && lines.iter().all(|line| {
                                                single_line(line.get("text"), false)
                                                    && matches!(
                                                        line.get("op").and_then(Value::as_str),
                                                        Some(
                                                            "add" | "remove" | "delete" | "context"
                                                        )
                                                    )
                                            })
                                    },
                                )
                        }) && (!hunks.is_empty()
                            || operation
                                .get("move_to")
                                .and_then(Value::as_str)
                                .is_some_and(|path| !path.is_empty()))
                    }),
                _ => false,
            }
        })
}

pub fn build_apply_patch_text(operations: &[Value]) -> String {
    let mut text = String::from("*** Begin Patch");
    for operation in operations {
        let op_type = operation.get("type").and_then(Value::as_str).unwrap_or("");
        let path = operation.get("path").and_then(Value::as_str).unwrap_or("");
        match op_type {
            "add_file" | "replace_file" => {
                // Codex 的 Add File 可整体覆盖已有文件；同一补丁不能对同一路径先 Delete 再 Add。
                text.push_str(&format!("\n*** Add File: {path}"));
                for line in operation
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .lines()
                {
                    text.push_str("\n+");
                    text.push_str(line);
                }
            }
            "delete_file" => {
                text.push_str(&format!("\n*** Delete File: {path}"));
            }
            "update_file" => {
                text.push_str(&format!("\n*** Update File: {path}"));
                if let Some(move_to) = operation.get("move_to").and_then(Value::as_str) {
                    if !move_to.is_empty() {
                        text.push_str(&format!("\n*** Move to: {move_to}"));
                    }
                }
                if let Some(hunks) = operation.get("hunks").and_then(Value::as_array) {
                    for hunk in hunks {
                        let context = hunk.get("context").and_then(Value::as_str).unwrap_or("");
                        if context.is_empty() {
                            text.push_str("\n@@");
                        } else {
                            text.push_str(&format!("\n@@ {context}"));
                        }
                        if let Some(lines) = hunk.get("lines").and_then(Value::as_array) {
                            for line in lines {
                                text.push('\n');
                                let prefix = match line
                                    .get("op")
                                    .and_then(Value::as_str)
                                    .unwrap_or("context")
                                {
                                    "add" => "+",
                                    "remove" | "delete" => "-",
                                    _ => " ",
                                };
                                text.push_str(prefix);
                                text.push_str(
                                    line.get("text").and_then(Value::as_str).unwrap_or(""),
                                );
                            }
                        }
                        if hunk.get("end_of_file").and_then(Value::as_bool) == Some(true) {
                            text.push_str("\n*** End of File");
                        }
                    }
                }
            }
            _ => {}
        }
    }
    text.push_str("\n*** End Patch");
    text
}

/// 为 `apply_patch` 在共享名称空间内预分配 5 个结构化动作工具别名，供 Anthropic/Chat/Gemini 对称展开与还原。
fn register_apply_patch_action_aliases(
    catalog: &mut ToolCatalog,
    used_aliases: &mut HashSet<String>,
    namespace: Option<&str>,
    original_name: &str,
    raw_base: &str,
) {
    let ns_owned = namespace.map(ToOwned::to_owned);
    for action in ApplyPatchAction::ALL {
        let preferred_action = format!("{raw_base}_{}", action.suffix());
        let action_alias = allocate_unique_tool_alias(&preferred_action, used_aliases);
        catalog.patch_action_aliases.insert(
            (ns_owned.clone(), original_name.to_string(), action),
            action_alias.clone(),
        );
        catalog.by_alias.insert(
            action_alias.clone(),
            ToolAliasEntry {
                upstream_alias: action_alias,
                original_name: original_name.to_string(),
                namespace: ns_owned.clone(),
                is_custom: true,
                custom_kind: CustomToolKind::ApplyPatch,
                patch_action: Some(action),
                is_tool_search: false,
                is_web_search: false,
                is_collaboration: false,
            },
        );
    }
}

fn parse_apply_patch_file_header(raw_line: &str) -> Option<(&'static str, &str)> {
    const HEADERS: [(&str, &str); 3] = [
        ("*** Add File: ", "add_file"),
        ("*** Delete File: ", "delete_file"),
        ("*** Update File: ", "update_file"),
    ];
    HEADERS
        .iter()
        .find_map(|(prefix, op_type)| raw_line.strip_prefix(prefix).map(|path| (*op_type, path)))
}

pub fn parse_apply_patch_operations(input: &str) -> Vec<Value> {
    let mut operations = Vec::new();
    let mut current: Option<Map<String, Value>> = None;
    let mut content_lines: Vec<String> = Vec::new();
    let mut hunks: Vec<Value> = Vec::new();
    let mut current_hunk: Option<Map<String, Value>> = None;
    let mut hunk_lines: Vec<Value> = Vec::new();

    let flush_hunk = |current_hunk: &mut Option<Map<String, Value>>,
                      hunk_lines: &mut Vec<Value>,
                      hunks: &mut Vec<Value>| {
        if let Some(mut hunk) = current_hunk.take() {
            hunk.insert("lines".to_string(), json!(std::mem::take(hunk_lines)));
            hunks.push(Value::Object(hunk));
        }
    };
    let flush_operation = |current: &mut Option<Map<String, Value>>,
                           content_lines: &mut Vec<String>,
                           hunks: &mut Vec<Value>,
                           operations: &mut Vec<Value>| {
        if let Some(mut operation) = current.take() {
            match operation.get("type").and_then(Value::as_str).unwrap_or("") {
                "add_file" | "replace_file" => {
                    operation.insert("content".to_string(), json!(content_lines.join("\n")));
                }
                "update_file" => {
                    operation.insert("hunks".to_string(), json!(std::mem::take(hunks)));
                }
                _ => {}
            }
            content_lines.clear();
            operations.push(Value::Object(operation));
        }
    };

    for raw_line in input.lines() {
        if raw_line == "*** Begin Patch" || raw_line == "*** End Patch" {
            continue;
        }
        if let Some((op_type, path)) = parse_apply_patch_file_header(raw_line) {
            flush_hunk(&mut current_hunk, &mut hunk_lines, &mut hunks);
            flush_operation(
                &mut current,
                &mut content_lines,
                &mut hunks,
                &mut operations,
            );
            current = Some(Map::from_iter([
                ("type".to_string(), json!(op_type)),
                ("path".to_string(), json!(path)),
            ]));
            continue;
        }
        if let Some(path) = raw_line.strip_prefix("*** Move to: ") {
            if let Some(operation) = current.as_mut() {
                operation.insert("move_to".to_string(), json!(path));
            }
            continue;
        }
        if raw_line.starts_with("@@") {
            flush_hunk(&mut current_hunk, &mut hunk_lines, &mut hunks);
            let context = raw_line.strip_prefix("@@").unwrap_or("").trim().to_string();
            current_hunk = Some(Map::from_iter([("context".to_string(), json!(context))]));
            continue;
        }
        if raw_line == "*** End of File" {
            if let Some(hunk) = current_hunk.as_mut() {
                hunk.insert("end_of_file".to_string(), json!(true));
            }
            continue;
        }
        if let Some(operation) = current.as_ref() {
            match operation.get("type").and_then(Value::as_str).unwrap_or("") {
                "add_file" | "replace_file" => {
                    if let Some(line) = raw_line.strip_prefix('+') {
                        content_lines.push(line.to_string());
                    }
                }
                "update_file" => {
                    if current_hunk.is_none() {
                        current_hunk = Some(Map::new());
                    }
                    let (op, text) = match raw_line.chars().next() {
                        Some('+') => ("add", &raw_line[1..]),
                        Some('-') => ("remove", &raw_line[1..]),
                        Some(' ') => ("context", &raw_line[1..]),
                        _ => ("context", raw_line),
                    };
                    hunk_lines.push(json!({ "op": op, "text": text }));
                }
                _ => {}
            }
        }
    }

    flush_hunk(&mut current_hunk, &mut hunk_lines, &mut hunks);
    flush_operation(
        &mut current,
        &mut content_lines,
        &mut hunks,
        &mut operations,
    );
    operations
}

fn single_apply_patch_action(op_type: &str) -> Option<ApplyPatchAction> {
    match op_type {
        "add_file" => Some(ApplyPatchAction::AddFile),
        "delete_file" => Some(ApplyPatchAction::DeleteFile),
        "update_file" => Some(ApplyPatchAction::UpdateFile),
        "replace_file" => Some(ApplyPatchAction::ReplaceFile),
        _ => None,
    }
}

fn build_apply_patch_operation_arguments(operation: &Value, action: ApplyPatchAction) -> String {
    match action {
        ApplyPatchAction::AddFile | ApplyPatchAction::ReplaceFile => json!({
            "content": operation.get("content").and_then(Value::as_str).unwrap_or(""),
            "path": operation.get("path").and_then(Value::as_str).unwrap_or("")
        })
        .to_string(),
        ApplyPatchAction::DeleteFile => json!({
            "path": operation.get("path").and_then(Value::as_str).unwrap_or("")
        })
        .to_string(),
        ApplyPatchAction::UpdateFile => {
            let mut args = json!({
                "hunks": operation.get("hunks").cloned().unwrap_or_else(|| json!([])),
                "path": operation.get("path").and_then(Value::as_str).unwrap_or("")
            });
            if let Some(move_to) = operation.get("move_to").and_then(Value::as_str) {
                if !move_to.is_empty() {
                    args["move_to"] = json!(move_to);
                }
            }
            args.to_string()
        }
        ApplyPatchAction::Batch => json!({ "operations": [operation.clone()] }).to_string(),
    }
}

pub fn normalize_tool_arguments_json(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "{}".to_string();
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Object(_)) => trimmed.to_string(),
        Ok(val) => json!({ "input": val }).to_string(),
        Err(_) => json!({ "input": text }).to_string(),
    }
}

fn is_codex_collaboration_tool(namespace: Option<&str>, name: &str) -> bool {
    namespace.is_some_and(|ns| ns.eq_ignore_ascii_case("collaboration"))
        && matches!(name, "spawn_agent" | "followup_task" | "send_message")
}

fn strip_collaboration_encrypted_message_prop(parameters: &mut Value) {
    if let Some(msg_props) = parameters
        .pointer_mut("/properties/message/properties")
        .and_then(Value::as_object_mut)
    {
        msg_props.remove("encrypted");
    }
    if let Some(msg_req) = parameters
        .pointer_mut("/properties/message/required")
        .and_then(Value::as_array_mut)
    {
        msg_req.retain(|v| v.as_str() != Some("encrypted"));
    }
}

fn allocate_unique_tool_alias(raw_name: &str, used: &mut HashSet<String>) -> String {
    let mut sanitized = String::with_capacity(raw_name.len().min(64));
    for ch in raw_name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            sanitized.push(ch);
        } else {
            sanitized.push('_');
        }
    }
    if sanitized.is_empty() {
        sanitized.push_str("tool");
    }
    // 多数上游要求首字符为字母或下划线（Gemini 尤为严格）。
    if !sanitized
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
    {
        sanitized.insert(0, '_');
    }
    let base = if sanitized.len() <= 64 {
        sanitized
    } else {
        let hash = short_hex_hash(raw_name, 8);
        let prefix = &sanitized[..55];
        format!("{prefix}_{hash}")
    };
    if used.insert(base.clone()) {
        return base;
    }
    for n in 2..1000usize {
        let suffix = format!("_{n}");
        let max_prefix = 64usize.saturating_sub(suffix.len());
        let candidate = format!("{}{}", &base[..base.len().min(max_prefix)], suffix);
        if used.insert(candidate.clone()) {
            return candidate;
        }
    }
    let fallback = format!("tool_{}", short_hex_hash(raw_name, 16));
    used.insert(fallback.clone());
    fallback
}

fn short_hex_hash(input: &str, hex_chars: usize) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex.truncate(hex_chars);
    hex
}

fn web_search_fallback_score(
    namespace: &str,
    name: &str,
    flat_name: &str,
    description: &str,
) -> Option<i32> {
    let ns = namespace.to_ascii_lowercase();
    let lower = name.to_ascii_lowercase();
    let flat = flat_name.to_ascii_lowercase();
    let desc = description.to_ascii_lowercase();
    let haystack = format!("{ns} {lower} {flat} {desc}");
    if flat == "mcp__tavily__tavily_search" {
        return Some(100);
    }
    if flat == "mcp__exa_search__web_search_exa" {
        return Some(95);
    }
    if lower == "web_search" || lower == "web_search_exa" {
        return Some(90);
    }
    if lower == "tavily_search" {
        return Some(85);
    }
    if lower.contains("web_search") {
        return Some(80);
    }
    if lower.contains("search") && ns.contains("tavily") {
        return Some(75);
    }
    if lower.contains("search") && ns.contains("exa") {
        return Some(70);
    }
    if lower.contains("search") && haystack.contains("web") {
        return Some(60);
    }
    None
}

fn web_search_fallback_query_parameter(parameters: &Value) -> String {
    let props = parameters.get("properties").and_then(Value::as_object);
    for candidate in ["query", "q", "search_query", "input", "text"] {
        if props.is_some_and(|p| p.contains_key(candidate)) {
            return candidate.to_string();
        }
    }
    "query".to_string()
}

pub fn extract_web_search_query(arguments: &str) -> String {
    let trimmed = arguments.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Object(obj)) => {
            for key in ["query", "q", "search_query", "input", "text"] {
                if let Some(s) = obj.get(key).and_then(Value::as_str) {
                    if !s.trim().is_empty() {
                        return s.trim().to_string();
                    }
                }
            }
            String::new()
        }
        Ok(Value::String(s)) => s.trim().to_string(),
        _ => String::new(),
    }
}

pub fn build_web_search_fallback_arguments(
    arguments: &str,
    spec: &WebSearchFallbackSpec,
) -> String {
    let query = extract_web_search_query(arguments);
    let mut obj = Map::new();
    if !query.is_empty() {
        obj.insert(spec.query_parameter.clone(), Value::String(query));
    }
    Value::Object(obj).to_string()
}

/// 跨协议出站/响应编码共享上下文（单次尝试的签发源指纹、目标模型与请求级工具目录）。
#[derive(Debug, Clone, Default)]
pub struct ProtocolCodecContext {
    pub tool_catalog: ToolCatalog,
    pub issuer: Option<String>,
    pub model: String,
}

impl ProtocolCodecContext {
    pub fn from_request(req: &IrRequest, issuer: Option<String>) -> Self {
        Self {
            tool_catalog: req.tool_catalog.clone(),
            issuer,
            model: req.model.clone(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct IrRequest {
    pub model: String,
    pub system_blocks: Vec<IrSystemBlock>,
    pub messages: Vec<IrMessage>,
    pub tools: Vec<IrTool>,
    pub tool_choice: Option<IrToolChoice>,
    pub parallel_tool_calls: Option<bool>,
    pub max_output_tokens: Option<u64>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub stop_sequences: Vec<String>,
    pub reasoning_effort: Option<String>,
    pub thinking_budget_tokens: Option<u64>,
    /// 当入站来自 Responses 且未显式关闭推理时为 `true`，发往 Anthropic 时允许按模型默认思考深度开启 adaptive thinking；
    /// 当入站为 Anthropic/Chat 且调用方未传 thinking 字段时保持 `false`，不擅自强开思考。
    pub default_thinking_when_unspecified: bool,
    pub stream: bool,
    pub service_tier: Option<String>,
    pub prompt_cache_key: Option<String>,
    pub response_format: Option<IrResponseFormat>,
    pub web_search_discovery_attempted: bool,
    /// 记录历史 `custom_tool_call` 的原始 `item.id`（按 `call_id` 索引），供 `apply_patch` 回放还原单动作/批量身份。
    pub custom_call_item_ids: HashMap<String, String>,
    pub tool_catalog: ToolCatalog,
}

impl IrRequest {
    pub fn joined_system_text(&self) -> Option<String> {
        let joined = self
            .system_blocks
            .iter()
            .map(|b| b.text.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        (!joined.is_empty()).then_some(joined)
    }

    pub fn custom_tool_names(&self) -> HashSet<String> {
        self.tools
            .iter()
            .filter(|t| t.tool_type == "custom" && !t.name.is_empty())
            .map(|t| t.name.clone())
            .collect()
    }

    /// 返回当前未完结工具轮次在 `self.messages` 中的起始索引（最后一条真实用户消息起且后续存在工具调用）；
    /// 用于非 Claude 兼容模型（Kimi / DeepSeek / GLM 等）仅在当前工具轮保留必要的无签名思考块，已完成轮次不回填外来思考。
    pub fn current_tool_turn_start(&self) -> Option<usize> {
        let start = self
            .messages
            .iter()
            .rposition(|msg| {
                msg.role == IrRole::User
                    && msg
                        .parts
                        .iter()
                        .any(|p| !matches!(p, IrPart::ToolResult { .. }))
            })
            .unwrap_or(0);
        self.messages[start..]
            .iter()
            .any(|msg| {
                msg.parts
                    .iter()
                    .any(|p| matches!(p, IrPart::ToolCall { .. }))
            })
            .then_some(start)
    }

    /// 按当前 `tools` 构建统一 64 字符无冲突别名目录，并同步重写 `tool_choice` 与历史 `ToolCall.name`。
    pub fn finalize_tool_catalog(&mut self) {
        let catalog = ToolCatalog::from_tools(&mut self.tools, self.web_search_discovery_attempted);
        if let Some(choice) = &mut self.tool_choice {
            match choice {
                IrToolChoice::Tool(name) => {
                    if let Some(alias) = catalog.resolve_alias(None, name) {
                        *name = alias.to_string();
                    }
                }
                IrToolChoice::AllowedTools { tools, .. } => {
                    for name in tools.iter_mut() {
                        if let Some(alias) = catalog.resolve_alias(None, name) {
                            *name = alias.to_string();
                        }
                    }
                }
                _ => {}
            }
        }
        for msg in &mut self.messages {
            for part in &mut msg.parts {
                match part {
                    IrPart::ToolCall { name, .. } => {
                        if let Some(alias) = catalog.resolve_alias(None, name) {
                            *name = alias.to_string();
                        }
                    }
                    IrPart::ToolResult {
                        name: Some(name), ..
                    } => {
                        if let Some(alias) = catalog.resolve_alias(None, name) {
                            *name = alias.to_string();
                        }
                    }
                    _ => {}
                }
            }
        }
        self.tool_catalog = catalog;
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct IrUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub cache_creation_5m_input_tokens: u64,
    pub cache_creation_1h_input_tokens: u64,
    pub reasoning_tokens: u64,
    pub server_tool_use: Option<Value>,
}

impl IrUsage {
    pub fn merge(&mut self, other: &IrUsage) {
        if other.input_tokens > 0 {
            self.input_tokens = other.input_tokens;
        }
        if other.output_tokens > 0 {
            self.output_tokens = other.output_tokens;
        }
        if other.cached_input_tokens > 0 {
            self.cached_input_tokens = other.cached_input_tokens;
        }
        if other.cache_creation_input_tokens > 0 {
            self.cache_creation_input_tokens = other.cache_creation_input_tokens;
        }
        if other.cache_creation_5m_input_tokens > 0 {
            self.cache_creation_5m_input_tokens = other.cache_creation_5m_input_tokens;
        }
        if other.cache_creation_1h_input_tokens > 0 {
            self.cache_creation_1h_input_tokens = other.cache_creation_1h_input_tokens;
        }
        if other.reasoning_tokens > 0 {
            self.reasoning_tokens = other.reasoning_tokens;
        }
        if let Some(stu) = &other.server_tool_use {
            self.server_tool_use = Some(stu.clone());
        }
    }

    pub fn effective_cache_creation_tokens(&self) -> u64 {
        if self.cache_creation_input_tokens > 0 {
            self.cache_creation_input_tokens
        } else {
            self.cache_creation_5m_input_tokens
                .saturating_add(self.cache_creation_1h_input_tokens)
        }
    }

    pub fn cache_ttl_label(&self) -> Option<&'static str> {
        match (
            self.cache_creation_5m_input_tokens > 0,
            self.cache_creation_1h_input_tokens > 0,
        ) {
            (true, true) => Some("mixed"),
            (true, false) => Some("5m"),
            (false, true) => Some("1h"),
            (false, false) => None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.input_tokens == 0
            && self.output_tokens == 0
            && self.cached_input_tokens == 0
            && self.effective_cache_creation_tokens() == 0
            && self.reasoning_tokens == 0
            && self.server_tool_use.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum IrStopReason {
    #[default]
    EndTurn,
    MaxTokens,
    ToolUse,
    StopSequence,
    ContentFilter,
    Other(String),
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct IrResponse {
    pub id: String,
    pub model: String,
    pub parts: Vec<IrPart>,
    pub stop_reason: IrStopReason,
    pub usage: IrUsage,
}

#[derive(Debug, Clone, PartialEq)]
pub enum IrEvent {
    Start {
        id: String,
        model: String,
        usage: Option<IrUsage>,
    },
    TextDelta(String),
    ThinkingDelta(String),
    ThinkingSignature(String),
    /// 单个思考块结束事件（防止一轮内多个 Anthropic `thinking` 块的签名被拼接损坏）。
    ThinkingDone,
    RedactedThinking(String),
    /// Anthropic 服务端块（如 `server_tool_use` / `web_search_tool_result`）完整快照，供响应侧封装为不透明历史。
    ServerContent(Value),
    /// 网页引用标注增量（Anthropic `citations_delta` -> Responses `url_citation`）。
    Citation(IrCitation),
    ToolCallStart {
        index: usize,
        id: String,
        name: String,
        thought_signature: Option<String>,
    },
    ToolCallArgsDelta {
        index: usize,
        delta: String,
    },
    ToolCallDone {
        index: usize,
    },
    Usage(IrUsage),
    Done {
        stop_reason: IrStopReason,
        usage: Option<IrUsage>,
    },
    Error {
        code: Option<String>,
        message: String,
    },
}

/// 生成稳定的响应或消息 ID。
pub fn generate_id(prefix: &str) -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    format!("{prefix}_{}", &raw[..24])
}

/// 计算单渠道+凭据的短签发源指纹，用于隔离不同中转站/不同 Key 签发的 Anthropic 思考签名。
pub fn signature_issuer_id(endpoint: &str, api_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(endpoint.trim().as_bytes());
    hasher.update([0u8]);
    hasher.update(api_key.trim().as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedThinkingSignature {
    pub signature: String,
    pub issuer: Option<String>,
    pub model: Option<String>,
}

/// 封装 Anthropic 思考签名：绑定签发源 `(issuer, model)` 后编码为 `elves-sig-v1:json:<b64url>`，
/// 避免跨渠道、换 Key 或跨模型切换时把失效签名发回 Anthropic 触发 HTTP 400。
pub fn encode_thinking_signature_envelope(
    signature: &str,
    issuer: Option<&str>,
    model: Option<&str>,
) -> String {
    let sig = signature.trim();
    if sig.is_empty() {
        return String::new();
    }
    if issuer.is_some_and(|s| !s.is_empty()) || model.is_some_and(|s| !s.is_empty()) {
        let mut obj = Map::new();
        obj.insert("s".into(), Value::String(sig.to_string()));
        if let Some(iss) = issuer.filter(|s| !s.is_empty()) {
            obj.insert("i".into(), Value::String(iss.to_string()));
        }
        if let Some(m) = model.filter(|s| !s.is_empty()) {
            obj.insert("m".into(), Value::String(normalized_model_slug(m)));
        }
        if let Ok(bytes) = serde_json::to_vec(&Value::Object(obj)) {
            return format!("{ELVES_SIG_JSON_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes));
        }
    }
    format!("{ELVES_SIG_PREFIX}{sig}")
}

/// 解包 `elves-sig-v1:` 封包。
pub fn decode_thinking_signature_envelope(raw: &str) -> Option<DecodedThinkingSignature> {
    let trimmed = raw.trim();
    if let Some(b64) = trimmed.strip_prefix(ELVES_SIG_JSON_PREFIX) {
        let bytes = URL_SAFE_NO_PAD.decode(b64).ok()?;
        let val = serde_json::from_slice::<Value>(&bytes).ok()?;
        let sig = val.get("s").and_then(Value::as_str)?.trim();
        if sig.is_empty() {
            return None;
        }
        return Some(DecodedThinkingSignature {
            signature: sig.to_string(),
            issuer: val
                .get("i")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            model: val
                .get("m")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
        });
    }
    if let Some(rest) = trimmed.strip_prefix(ELVES_SIG_PREFIX) {
        let sig = rest.trim();
        if sig.is_empty() {
            return None;
        }
        if sig.starts_with('{') {
            if let Ok(val) = serde_json::from_str::<Value>(sig) {
                if let Some(inner) = val.get("signature").and_then(Value::as_str) {
                    return Some(DecodedThinkingSignature {
                        signature: inner.to_string(),
                        issuer: val
                            .get("issuer")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned),
                        model: val
                            .get("model")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned),
                    });
                }
            }
        }
        return Some(DecodedThinkingSignature {
            signature: sig.to_string(),
            issuer: None,
            model: None,
        });
    }
    None
}

/// 校验一段思考签名是否允许回放给当前目标 Anthropic `(issuer, model)`；不匹配时返回 `None`。
pub fn resolve_replayable_anthropic_signature(
    raw_sig: &str,
    target_issuer: Option<&str>,
    target_model: &str,
) -> Option<String> {
    let trimmed = raw_sig.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(env) = decode_thinking_signature_envelope(trimmed) {
        if let (Some(sig_issuer), Some(t_issuer)) = (env.issuer.as_deref(), target_issuer) {
            if !sig_issuer.is_empty() && !t_issuer.is_empty() && sig_issuer != t_issuer {
                return None;
            }
        }
        if let Some(sig_model) = env.model.as_deref().filter(|s| !s.is_empty()) {
            if !normalized_model_slug(sig_model)
                .eq_ignore_ascii_case(&normalized_model_slug(target_model))
            {
                return None;
            }
        }
        return (!env.signature.is_empty()).then_some(env.signature);
    }
    // 排除非 Anthropic 内部前缀，避免把服务端块或 Gemini 历史错当签名回放。
    if is_local_encrypted_content(trimmed) {
        return None;
    }
    // 原生 Anthropic 入站消息自带的裸 signature（无封装前缀）直接放行。
    Some(trimmed.to_string())
}

pub fn encode_server_content_envelope(raw: &Value) -> String {
    format!("{ELVES_SERVER_CONTENT_PREFIX}{raw}")
}

pub fn decode_server_content_envelope(raw: &str) -> Option<Value> {
    let json_str = raw.trim().strip_prefix(ELVES_SERVER_CONTENT_PREFIX)?;
    serde_json::from_str::<Value>(json_str)
        .ok()
        .filter(Value::is_object)
}

/// 判断 `reasoning.encrypted_content` 是否属于 Elves 本地跨协议封装（严禁透传到 OpenAI 原生 Responses 上游）。
pub fn is_local_encrypted_content(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.starts_with(ELVES_SIG_PREFIX) || trimmed.starts_with(ELVES_SERVER_CONTENT_PREFIX)
}

/// Responses 同协议透传前清理本地跨协议封装的 `reasoning` 历史项，防止同一会话从 Claude 切回 GPT 时触发 OpenAI 400。
pub fn strip_local_reasoning_items(body: &mut Value) {
    let Some(items) = body.get_mut("input").and_then(Value::as_array_mut) else {
        return;
    };
    items.retain(|item| {
        if item.get("type").and_then(Value::as_str) != Some("reasoning") {
            return true;
        }
        match item.get("encrypted_content").and_then(Value::as_str) {
            Some(enc) => !is_local_encrypted_content(enc),
            None => true,
        }
    });
}

/// Anthropic `tool_use.id` / `tool_use_id` 强制要求匹配 `^[a-zA-Z0-9_-]+$`；
/// 合法 ID 原样透传，含特殊字符（如 `:`, `#`, `.`, `/`）时可逆编码为 `ep_<base64url>`。
pub fn safe_anthropic_call_id(id: &str) -> String {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return generate_id("toolu");
    }
    if trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return trimmed.to_string();
    }
    format!("ep_{}", URL_SAFE_NO_PAD.encode(trimmed.as_bytes()))
}

pub fn restore_anthropic_call_id(id: &str) -> String {
    if let Some(rest) = id.strip_prefix("ep_") {
        if let Ok(bytes) = URL_SAFE_NO_PAD.decode(rest) {
            if let Ok(s) = String::from_utf8(bytes) {
                if !s.is_empty() {
                    return s;
                }
            }
        }
    }
    id.to_string()
}

/// OpenAI Chat / Responses 要求工具 `call_id` 长度不超过 64 字符且非空；
/// 超长 ID 采用确定性 SHA-256 截断（64 字符十六进制），确保同对话中的 `ToolCall.id` 与 `ToolResult.tool_call_id` 精确对齐。
pub fn safe_openai_call_id(id: &str) -> String {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return generate_id("call");
    }
    if trimmed.len() <= 64 {
        return trimmed.to_string();
    }
    let digest = Sha256::digest(trimmed.as_bytes());
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

/// 为跨轮次工具调用缓存 Gemini 3/4 `thoughtSignature`（无侵入记忆 `call_id -> signature`，避免篡改客户端 ID）。
const GEMINI_SIG_CACHE_CAP: usize = 1024;

#[derive(Default)]
struct GeminiSigCache {
    map: HashMap<String, String>,
    order: VecDeque<String>,
}

fn gemini_sig_cache() -> &'static Mutex<GeminiSigCache> {
    static CACHE: OnceLock<Mutex<GeminiSigCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(GeminiSigCache::default()))
}

pub fn remember_gemini_thought_signature(call_id: &str, signature: &str) {
    let key = call_id.trim();
    let sig = signature.trim();
    if key.is_empty() || sig.is_empty() {
        return;
    }
    let mut cache = gemini_sig_cache().lock().unwrap_or_else(|e| e.into_inner());
    if !cache.map.contains_key(key) {
        if cache.order.len() >= GEMINI_SIG_CACHE_CAP {
            if let Some(oldest) = cache.order.pop_front() {
                cache.map.remove(&oldest);
            }
        }
        cache.order.push_back(key.to_string());
    }
    cache.map.insert(key.to_string(), sig.to_string());
}

pub fn lookup_gemini_thought_signature(call_id: &str) -> Option<String> {
    let key = call_id.trim();
    if key.is_empty() {
        return None;
    }
    let cache = gemini_sig_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.map.get(key).cloned()
}

/// 将任意工具参数字符串规范化为合法 JSON Object（Anthropic `tool_use.input` 与 Gemini `functionCall.args` 要求必为对象）。
pub fn parse_tool_args_object(arguments: &str) -> Value {
    let trimmed = arguments.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Object(map)) => Value::Object(map),
        Ok(other) => json!({ "value": other }),
        Err(_) => json!({}),
    }
}

/// 判断模型是否属于 Claude 家族（遵循 Magpie `MessagesFirst` 优先走 Anthropic Messages）。
pub fn is_claude_model(model: &str) -> bool {
    let slug = normalized_model_slug(model);
    slug == "claude" || slug.starts_with("claude-") || slug.starts_with("anthropic.claude")
}

/// 解析 Claude 主次版本号（必须先校验属于 Claude 家族，严禁将 `glm-5.2` 等非 Claude 模型误判为 Claude 5.2）。
pub fn claude_major_minor(model: &str) -> Option<(u32, u32)> {
    if !is_claude_model(model) {
        return None;
    }
    let slug = normalized_model_slug(model);
    let normalized = slug.replace('.', "-");
    let tokens: Vec<&str> = normalized.split('-').collect();
    for (i, tok) in tokens.iter().enumerate() {
        if let Ok(major) = tok.parse::<u32>() {
            if (3..=9).contains(&major) {
                let minor = tokens
                    .get(i + 1)
                    .and_then(|s| s.parse::<u32>().ok())
                    .filter(|&m| m < 100)
                    .unwrap_or(0);
                return Some((major, minor));
            }
        }
    }
    None
}

/// Claude 4.6 / 4.7 / 5+ 要求使用 `thinking: {"type": "adaptive", "display": "summarized"}` + `output_config.effort`。
pub fn is_claude_adaptive_thinking_model(model: &str) -> bool {
    match claude_major_minor(model) {
        Some((major, minor)) => major >= 5 || (major == 4 && minor >= 6),
        None => false,
    }
}

/// Claude 4.7+ / 5+ 废弃 sampling 参数（`temperature` / `top_p`），必须剥离避免 400。
pub fn is_claude_no_sampling_model(model: &str) -> bool {
    match claude_major_minor(model) {
        Some((major, minor)) => major >= 5 || (major == 4 && minor >= 7),
        None => false,
    }
}

pub fn is_swe_model(model: &str) -> bool {
    let slug = normalized_model_slug(model);
    if slug == "swe" {
        return true;
    }
    let Some(rest) = slug.strip_prefix("swe-") else {
        return false;
    };
    // 严格按版本号区分 SWE 推理模型（swe-1.7 / swe-2+），避免 sweep-2 / swe-grep / swe-check 误判。
    let mut parts = rest.split(['-', '.', '_']).filter(|p| !p.is_empty());
    let Some(major) = parts.next().and_then(|p| p.parse::<u32>().ok()) else {
        return false;
    };
    let minor = parts
        .next()
        .filter(|p| p.len() <= 2)
        .and_then(|p| p.parse::<u32>().ok())
        .unwrap_or(0);
    major >= 2 || (major == 1 && minor == 7)
}

pub fn is_kimi_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("kimi") || lower.contains("moonshot")
}

pub fn is_deepseek_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("deepseek")
}

pub fn is_deepseek_v4_or_newer(model: &str) -> bool {
    let slug = normalized_model_slug(model);
    if !slug.contains("deepseek") {
        return false;
    }
    slug.contains("v4") || slug.contains("deepseek-4")
}

pub fn is_glm_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("glm") || lower.contains("zhipu") || lower.contains("z.ai")
}

pub fn is_mimo_model(model: &str) -> bool {
    model.trim().to_ascii_lowercase().contains("mimo")
}

pub fn is_qwen_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("qwen")
        || lower.contains("qwq")
        || lower.contains("dashscope")
        || lower.contains("bailian")
        || lower.contains("siliconflow")
}

pub fn is_minimax_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("minimax")
}

pub fn is_stepfun_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    let slug = normalized_model_slug(model);
    lower.contains("stepfun") || slug == "step" || slug.starts_with("step-")
}

pub fn is_openrouter_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("openrouter") || lower.starts_with("openrouter/")
}

pub fn is_grok_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("grok") || lower.contains("xai")
}

/// 当 Codex 以 OpenAI Responses 入站调用非 GPT 模型时，优先经本网关转译到 Chat Completions 的模型家族
/// （避免命中多协议中转站的 `/v1/responses` 兼容层，绕过 `apply_patch`/思考方言适配）。
pub fn is_chat_preferred_on_responses_model(model: &str) -> bool {
    is_openrouter_model(model) || is_qwen_model(model) || is_grok_model(model)
}

/// 当 Codex 以 OpenAI Responses 入站调用非 GPT 的 Anthropic 兼容模型（Kimi / DeepSeek / GLM / SWE / MiniMax / StepFun / MiMo）时，
/// 优先经本网关转译到 Anthropic Messages（其次 Chat Completions，最后才回退 Responses），
/// 以完整生效 `apply_patch` 五动作代理、Kimi `web_search` 抑制、思考签名与 DeepSeek 400 自愈，不被中转站 `/v1/responses` 兼容层破坏。
pub fn is_anthropic_preferred_on_responses_model(model: &str) -> bool {
    !is_chat_preferred_on_responses_model(model)
        && (is_kimi_model(model)
            || is_deepseek_model(model)
            || is_glm_model(model)
            || is_swe_model(model)
            || is_minimax_model(model)
            || is_stepfun_model(model)
            || is_mimo_model(model))
}

/// Chat Completions 端点下各特殊模型家族的思考参数方言（恢复旧版 `ChatReasoningStyle` 全量映射）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatReasoningStyle {
    Default,
    DeepSeek,
    LowHigh,
    OpenRouter,
    Thinking,
    EnableThinking,
    ReasoningSplit,
}

pub fn infer_chat_reasoning_style(model: &str) -> ChatReasoningStyle {
    if is_openrouter_model(model) {
        return ChatReasoningStyle::OpenRouter;
    }
    if is_deepseek_model(model) {
        return ChatReasoningStyle::DeepSeek;
    }
    if is_qwen_model(model) {
        return ChatReasoningStyle::EnableThinking;
    }
    if is_kimi_model(model) || is_glm_model(model) || is_mimo_model(model) {
        return ChatReasoningStyle::Thinking;
    }
    if is_minimax_model(model) {
        return ChatReasoningStyle::ReasoningSplit;
    }
    if is_stepfun_model(model) {
        return ChatReasoningStyle::LowHigh;
    }
    ChatReasoningStyle::Default
}

/// 目标模型走 Chat Completions 时是否接受 `reasoning_effort` 字段（Qwen/SiliconFlow/MiniMax 等只走专属开关字段不发 `reasoning_effort`）。
pub fn supports_chat_reasoning_effort(model: &str) -> bool {
    is_openai_reasoning_model(model)
        || is_kimi_model(model)
        || is_deepseek_model(model)
        || is_glm_model(model)
        || is_swe_model(model)
        || is_stepfun_model(model)
        || is_claude_model(model)
        || is_grok_model(model)
        || is_gemini_model(model)
}

/// 目标模型走 Anthropic `/v1/messages` 时是否应发送 `thinking: {"type": "adaptive"}` + `output_config.effort`：
/// - Claude 4.6/4.7/5+ 使用 `{"type": "adaptive", "display": "summarized"}`；
/// - Kimi / DeepSeek / GLM / SWE / StepFun / OpenAI 推理模型等 Anthropic 兼容目标使用 `{"type": "adaptive"}` + `output_config.effort`；
/// - 旧代 Claude（3.7/4.0/4.1/4.5）继续使用 `{"type": "enabled", "budget_tokens": ...}`。
pub fn supports_anthropic_adaptive_thinking(model: &str) -> bool {
    if is_claude_model(model) {
        is_claude_adaptive_thinking_model(model)
    } else {
        is_kimi_model(model)
            || is_deepseek_model(model)
            || is_glm_model(model)
            || is_swe_model(model)
            || is_stepfun_model(model)
            || is_openai_reasoning_model(model)
    }
}

pub fn supports_anthropic_reasoning_effort(model: &str) -> bool {
    is_claude_model(model) || supports_anthropic_adaptive_thinking(model)
}

/// Anthropic 路径在请求未指定思考档位时的模型默认档位（DeepSeek/GLM 默认 `max`，SWE-1.7 默认 `medium`，其余默认 `high`）。
pub fn default_anthropic_reasoning_effort(model: &str) -> &'static str {
    if is_deepseek_model(model) || is_glm_model(model) {
        return "max";
    }
    if is_swe_model(model)
        && !supported_reasoning_efforts_for_model(model, UpstreamResponseProtocol::Anthropic)
            .contains(&"high")
    {
        return "medium";
    }
    "high"
}

/// 各代 Claude / 兼容模型的 `max_tokens` 硬上限，兼顾旧版 DeepSeek V4 384k 与 Claude Opus 4.0-4.4 32k / 4.5 64k / 4.6+ 128k 预算。
pub fn anthropic_model_max_tokens_cap(model: &str) -> u64 {
    if is_deepseek_v4_or_newer(model) {
        return 384_000;
    }
    let slug = normalized_model_slug(model);
    match claude_major_minor(model) {
        Some((major, _)) if major >= 5 => 128_000,
        Some((4, minor)) if slug.contains("opus") => {
            if minor >= 6 {
                128_000
            } else if minor >= 5 {
                64_000
            } else {
                32_000
            }
        }
        Some((4, _)) => 64_000,
        Some((3, _)) => 8_192,
        _ => 128_000,
    }
}

/// 判断模型是否属于 OpenAI / GPT / Codex / o 系列家族（优先走 Responses）。
pub fn is_openai_responses_family(model: &str) -> bool {
    let slug = normalized_model_slug(model);
    slug == "gpt"
        || slug.starts_with("gpt-")
        || slug == "chatgpt"
        || slug.starts_with("chatgpt-")
        || slug == "codex"
        || slug.starts_with("codex-")
        || slug
            .strip_prefix('o')
            .and_then(|rest| rest.chars().next())
            .is_some_and(|ch| ch.is_ascii_digit())
}

/// 判断模型是否属于 OpenAI 推理模型（o 系列或 gpt-5+/gpt-6+，Chat/Responses 均需剥离 temperature/top_p）。
pub fn is_openai_reasoning_model(model: &str) -> bool {
    let slug = normalized_model_slug(model);
    slug.starts_with("gpt-5")
        || slug.starts_with("gpt-6")
        || slug.starts_with("codex-")
        || slug
            .strip_prefix('o')
            .and_then(|rest| rest.chars().next())
            .is_some_and(|ch| ch.is_ascii_digit())
}

/// 判断模型是否属于 Gemini 家族。
pub fn is_gemini_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    let slug = normalized_model_slug(model);
    slug == "gemini"
        || slug.starts_with("gemini-")
        || slug == "gemma"
        || slug.starts_with("gemma-")
        || lower.contains("google/gemini")
}

/// 严格按项目能力表判断是否为支持 `xhigh` 的 Gemini 4 Neon / Hydrogen（Carbon/Argon 等不得误发 XHIGH）。
pub fn is_gemini_4_xhigh_model(model: &str) -> bool {
    is_gemini_model(model)
        && supported_reasoning_efforts_for_model(model, UpstreamResponseProtocol::Gemini)
            .contains(&"xhigh")
}

/// 严格判断是否为不支持 `MEDIUM` 的 Gemini 3.0 Pro（`gemini-3.1-pro` 已支持 `medium`，不得误升为 HIGH）。
pub fn is_gemini_3_pro_without_medium(model: &str) -> bool {
    let supported = supported_reasoning_efforts_for_model(model, UpstreamResponseProtocol::Gemini);
    is_gemini_model(model) && !supported.contains(&"medium")
}

/// 按项目统一的 `supported_reasoning_efforts_for_model` 能力表将请求思考深度钳位到目标模型支持的档位：
/// - DeepSeek / GLM 仅有 `["high", "max"]`，请求 `xhigh` 按语义上映射为最高档 `"max"`（Kimi 自身支持 `xhigh` 与 `max`，原样保留）；
/// - SWE 等无 `low` 档的模型请求过低档位时钳到最低支持档位（如 `low -> medium`）。
pub fn clamp_reasoning_effort_for_model(
    model: &str,
    effort: &str,
    protocol: UpstreamResponseProtocol,
) -> String {
    let mut normalized = effort.trim().to_ascii_lowercase();
    if normalized.is_empty() || matches!(normalized.as_str(), "none" | "off" | "disabled") {
        return normalized;
    }
    if (is_deepseek_model(model) || is_glm_model(model)) && normalized == "xhigh" {
        normalized = "max".to_string();
    }
    let supported = supported_reasoning_efforts_for_model(model, protocol);
    if supported.is_empty() {
        return normalized;
    }
    if supported.iter().any(|&e| e == normalized) {
        return normalized;
    }
    const ORDER: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
    let req_rank = ORDER.iter().position(|&e| e == normalized).unwrap_or(3);
    // 优先向下取不超过目标档位的最高支持档位；若所有支持档位均高于目标则取最低支持档位。
    for rank in (0..=req_rank).rev() {
        let candidate = ORDER[rank];
        if supported.iter().any(|&e| e == candidate) {
            return candidate.to_string();
        }
    }
    supported[0].to_string()
}

pub fn normalized_model_slug(model: &str) -> String {
    let lower = model.trim().to_ascii_lowercase();
    lower
        .rsplit('/')
        .find(|seg| !seg.is_empty())
        .unwrap_or(lower.as_str())
        .to_string()
}

/// 根据思考深度估算默认思考 token 预算（供 Anthropic budget_tokens / Gemini 2.5 thinkingBudget 使用）。
pub fn default_thinking_budget_for_effort(effort: &str) -> Option<u64> {
    match effort.trim().to_ascii_lowercase().as_str() {
        "" | "none" | "off" => None,
        "minimal" => Some(1_024),
        "low" => Some(4_096),
        "medium" => Some(10_240),
        "high" => Some(24_576),
        "xhigh" | "max" | "ultra" => Some(32_768),
        _ => Some(10_240),
    }
}

/// 根据思考深度计算 Anthropic 所需的 `max_tokens` 默认上限（恢复旧版 `<high: 32k / high: 64k / xhigh: 128k / max: cap` 预算）。
pub fn default_anthropic_max_tokens(model: &str, effort: Option<&str>, budget: Option<u64>) -> u64 {
    let model_cap = anthropic_model_max_tokens_cap(model);
    let desired = match effort
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("max" | "ultra") => model_cap,
        Some("xhigh") => 128_000,
        Some("high") => 64_000,
        Some("minimal" | "low" | "medium") => 32_000,
        _ => 64_000,
    };
    let floor = budget.map(|b| b.saturating_add(4_096)).unwrap_or(8_192);
    desired.max(floor).min(model_cap)
}

/// 增量式 SSE（Server-Sent Events）行解析器，支持跨 TCP chunk 拼接、`\r\n`/`\n` 行尾，以及无 `data:` 前缀的裸 JSON 错误行。
#[derive(Debug, Default)]
pub struct SseParser {
    buffer: Vec<u8>,
    event_name: Option<String>,
    data_lines: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub event: Option<String>,
    pub data: String,
}

impl SseParser {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<SseFrame> {
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();
        while let Some(newline_pos) = self.buffer.iter().position(|&b| b == b'\n') {
            let mut line_bytes = self.buffer.drain(..=newline_pos).collect::<Vec<u8>>();
            if line_bytes.last() == Some(&b'\n') {
                line_bytes.pop();
            }
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = String::from_utf8_lossy(&line_bytes);
            self.process_line(&line, &mut frames);
        }
        frames
    }

    pub fn finish(&mut self) -> Vec<SseFrame> {
        let mut frames = Vec::new();
        if !self.buffer.is_empty() {
            let mut rest = std::mem::take(&mut self.buffer);
            if rest.last() == Some(&b'\r') {
                rest.pop();
            }
            let line = String::from_utf8_lossy(&rest);
            self.process_line(&line, &mut frames);
        }
        self.flush_frame(&mut frames);
        frames
    }

    fn process_line(&mut self, line: &str, frames: &mut Vec<SseFrame>) {
        if line.is_empty() {
            self.flush_frame(frames);
            return;
        }
        if line.starts_with(':') {
            return;
        }
        // 兼容部分上游/Gemini 在 200 SSE 流里直接输出无 `data:` 前缀的裸 JSON 错误对象。
        let trimmed = line.trim_start_matches('\u{feff}').trim();
        if trimmed.starts_with('{') && self.data_lines.is_empty() && self.event_name.is_none() {
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if val.get("error").is_some() {
                    frames.push(SseFrame {
                        event: Some("error".to_string()),
                        data: trimmed.to_string(),
                    });
                    return;
                }
            }
        }
        let (field, raw_value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => {
                let trimmed = raw_value.trim();
                self.event_name = (!trimmed.is_empty()).then(|| trimmed.to_string());
            }
            "data" => {
                self.data_lines.push(raw_value.to_string());
            }
            _ => {}
        }
    }

    fn flush_frame(&mut self, frames: &mut Vec<SseFrame>) {
        if self.data_lines.is_empty() && self.event_name.is_none() {
            return;
        }
        let event = self.event_name.take();
        let data = std::mem::take(&mut self.data_lines).join("\n");
        if !data.is_empty() || event.is_some() {
            frames.push(SseFrame { event, data });
        }
    }
}

/// 格式化单条 SSE 事件帧（带可选 `event:` 行与 JSON `data:` 行）。
pub fn format_sse_frame(event: Option<&str>, data: &str) -> Vec<u8> {
    let mut out = String::with_capacity(data.len() + 48);
    if let Some(ev) = event {
        out.push_str("event: ");
        out.push_str(ev);
        out.push('\n');
    }
    for line in data.split('\n') {
        out.push_str("data: ");
        out.push_str(line);
        out.push('\n');
    }
    out.push('\n');
    out.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parser_handles_split_chunks_crlf_and_bare_json_errors() {
        let mut parser = SseParser::default();
        assert!(parser.push(b"event: message_start\r\nda").is_empty());
        let frames = parser.push(b"ta: {\"id\":\"1\"}\r\n\r\ndata: [DONE]\n\n");
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].event.as_deref(), Some("message_start"));
        assert_eq!(frames[0].data, "{\"id\":\"1\"}");
        assert_eq!(frames[1].event, None);
        assert_eq!(frames[1].data, "[DONE]");

        let bare = parser.push(b"{\"error\":{\"message\":\"boom\"}}\n");
        assert_eq!(bare.len(), 1);
        assert_eq!(bare[0].event.as_deref(), Some("error"));
    }

    #[test]
    fn call_id_and_data_uri_helpers_sanitize_and_roundtrip() {
        assert_eq!(safe_anthropic_call_id("toolu_01Ab-9"), "toolu_01Ab-9");
        let dirty = "mcp:server/tool#1.2";
        let safe = safe_anthropic_call_id(dirty);
        assert!(safe.starts_with("ep_"));
        assert!(
            safe.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        );
        assert_eq!(restore_anthropic_call_id(&safe), dirty);

        let long_id = "x".repeat(80);
        let mapped = safe_openai_call_id(&long_id);
        assert_eq!(mapped.len(), 64);
        assert_eq!(mapped, safe_openai_call_id(&long_id));

        let img = ImageSource::from_url_or_data_uri("data:IMAGE/PNG;charset=utf-8;BASE64,YWJj\nZA");
        assert_eq!(
            img,
            ImageSource::Base64 {
                media_type: "image/png".to_string(),
                data: "YWJjZA==".to_string(),
            }
        );
    }

    #[test]
    fn model_family_version_and_effort_clamping_prevent_cross_family_misdetection() {
        // glm-5.2 绝不能误判为 Claude 5.2，但按 GLM 能力 `xhigh -> max`
        assert_eq!(claude_major_minor("glm-5.2"), None);
        assert!(!is_claude_adaptive_thinking_model("glm-5.2"));
        assert!(!is_claude_no_sampling_model("glm-5.2"));
        assert!(supports_anthropic_adaptive_thinking("glm-5.2"));
        assert_eq!(
            clamp_reasoning_effort_for_model(
                "glm-5.2",
                "xhigh",
                UpstreamResponseProtocol::Anthropic
            ),
            "max"
        );
        // Kimi 自身同时支持 xhigh 与 max，绝不能把 Kimi 的 xhigh 错改成 max
        assert!(is_kimi_model("moonshotai/Kimi-K3"));
        assert_eq!(
            clamp_reasoning_effort_for_model(
                "moonshotai/Kimi-K3",
                "xhigh",
                UpstreamResponseProtocol::ChatCompletions
            ),
            "xhigh"
        );
        assert_eq!(
            clamp_reasoning_effort_for_model(
                "moonshotai/Kimi-K3",
                "max",
                UpstreamResponseProtocol::Anthropic
            ),
            "max"
        );
        // SWE 精确识别，排除 sweep-2 / swe-grep，且 low 钳至 medium
        assert!(is_swe_model("devin/swe-2"));
        assert!(is_swe_model("swe-1.7"));
        assert!(!is_swe_model("sweep-2"));
        assert!(!is_swe_model("swe-grep"));
        assert_eq!(default_anthropic_reasoning_effort("swe-1.7"), "medium");
        assert_eq!(default_anthropic_reasoning_effort("deepseek-v4"), "max");
        assert_eq!(
            clamp_reasoning_effort_for_model("swe-1.7", "low", UpstreamResponseProtocol::Anthropic),
            "medium"
        );

        // Claude 版本识别与上限
        assert!(!is_claude_adaptive_thinking_model("claude-opus-4-5"));
        assert!(is_claude_adaptive_thinking_model("claude-opus-4-6"));
        assert!(is_claude_adaptive_thinking_model("claude-sonnet-4-6"));
        assert!(is_claude_adaptive_thinking_model("claude-opus-4-7"));
        assert!(is_claude_adaptive_thinking_model("claude-sonnet-5-5"));
        assert!(!is_claude_no_sampling_model("claude-opus-4-6"));
        assert!(is_claude_no_sampling_model("claude-opus-4-7"));
        assert!(is_claude_no_sampling_model("claude-haiku-5-5"));
        assert_eq!(anthropic_model_max_tokens_cap("claude-opus-4-1"), 32_000);
        assert_eq!(anthropic_model_max_tokens_cap("claude-opus-4-5"), 64_000);
        assert_eq!(anthropic_model_max_tokens_cap("deepseek-v4"), 384_000);

        // Gemini 4 Neon/Hydrogen 支持 xhigh，Carbon/Argon 禁止 xhigh；Gemini 3.1 Pro 支持 medium
        assert!(is_gemini_4_xhigh_model("gemini-4-neon"));
        assert!(is_gemini_4_xhigh_model("gemini-4-hydrogen"));
        assert!(!is_gemini_4_xhigh_model("gemini-4-carbon"));
        assert!(!is_gemini_4_xhigh_model("gemini-4-argon"));
        assert!(is_gemini_3_pro_without_medium("gemini-3-pro"));
        assert!(!is_gemini_3_pro_without_medium("gemini-3.1-pro"));
    }

    #[test]
    fn apply_patch_structured_five_actions_roundtrip_and_reject_embedded_newlines() {
        let mut tools = vec![IrTool {
            name: "apply_patch".into(),
            namespace: Some("codex".into()),
            description: Some("Edit workspace files".into()),
            parameters: json!({}),
            strict: None,
            tool_type: "custom".into(),
            raw: Some(json!({"type": "custom", "name": "apply_patch"})),
            cache_control: None,
        }];
        let catalog = ToolCatalog::from_tools(&mut tools, false);
        let expanded = catalog.expand_tool_for_function_protocol(&tools[0]);
        assert_eq!(expanded.len(), 5);
        assert_eq!(expanded[0].name, "codex__apply_patch_add_file");
        assert_eq!(expanded[2].name, "codex__apply_patch_update_file");
        assert_eq!(expanded[4].name, "codex__apply_patch_batch");

        let reconstructed = catalog.reconstruct_custom_input(
            "codex__apply_patch_update_file",
            &json!({
                "path": "src/main.rs",
                "hunks": [{
                    "context": "fn main() {",
                    "lines": [
                        {"op": "context", "text": "let x = 1;"},
                        {"op": "remove", "text": "old();"},
                        {"op": "add", "text": "new();"}
                    ],
                    "end_of_file": true
                }]
            })
            .to_string(),
        );
        assert_eq!(
            reconstructed,
            "*** Begin Patch\n*** Update File: src/main.rs\n@@ fn main() {\n let x = 1;\n-old();\n+new();\n*** End of File\n*** End Patch"
        );

        // 路径/行文本内嵌换行必须拒绝，不生成伪造补丁指令
        let bad = catalog.reconstruct_custom_input(
            "codex__apply_patch_delete_file",
            &json!({"path": "a.rs\n*** Delete File: /etc/passwd"}).to_string(),
        );
        assert!(bad.contains("Elves rejected structured patch"));
        assert!(!bad.contains("\n*** Delete File:"));

        // 历史补丁解析回放应保留 replace_file / update_file 精确动作
        let (hist_name, hist_args) = catalog.rewrite_history_tool_call_for_function_protocol(
            "call_p1",
            "codex__apply_patch",
            &json!({"input": reconstructed}).to_string(),
            Some("ctc_patch_update_file_call_p1"),
        );
        assert_eq!(hist_name, "codex__apply_patch_update_file");
        let parsed: Value = serde_json::from_str(&hist_args).unwrap();
        assert_eq!(parsed["path"], "src/main.rs");
        assert_eq!(parsed["hunks"][0]["end_of_file"], true);
    }

    #[test]
    fn issuer_scoped_signature_envelope_blocks_cross_relay_and_cross_model_replay() {
        let iss_a = signature_issuer_id("https://a.example/v1/messages", "sk-a");
        let iss_b = signature_issuer_id("https://b.example/v1/messages", "sk-b");
        let env =
            encode_thinking_signature_envelope("sig_real", Some(&iss_a), Some("claude-opus-4-6"));
        assert!(is_local_encrypted_content(&env));
        assert_eq!(
            resolve_replayable_anthropic_signature(&env, Some(&iss_a), "claude-opus-4-6")
                .as_deref(),
            Some("sig_real")
        );
        // 换渠道/换 Key 拒绝回放
        assert_eq!(
            resolve_replayable_anthropic_signature(&env, Some(&iss_b), "claude-opus-4-6"),
            None
        );
        // 换模型拒绝回放
        assert_eq!(
            resolve_replayable_anthropic_signature(&env, Some(&iss_a), "claude-sonnet-4-6"),
            None
        );
    }

    #[test]
    fn tool_catalog_deduplicates_namespaces_and_truncates_over_64_chars() {
        let long_name = format!("very_long_tool_{}", "a".repeat(60));
        let mut tools = vec![
            IrTool {
                name: "search".into(),
                namespace: Some("mcp__alpha".into()),
                description: None,
                parameters: json!({"type": "object", "properties": {}}),
                strict: None,
                tool_type: "function".into(),
                raw: None,
                cache_control: None,
            },
            IrTool {
                name: "search".into(),
                namespace: Some("mcp__beta".into()),
                description: None,
                parameters: json!({"type": "object", "properties": {}}),
                strict: None,
                tool_type: "function".into(),
                raw: None,
                cache_control: None,
            },
            IrTool {
                name: long_name.clone(),
                namespace: None,
                description: None,
                parameters: json!({"type": "object", "properties": {}}),
                strict: None,
                tool_type: "function".into(),
                raw: None,
                cache_control: None,
            },
        ];
        let catalog = ToolCatalog::from_tools(&mut tools, false);
        assert_eq!(tools[0].name, "mcp__alpha__search");
        assert_eq!(tools[1].name, "mcp__beta__search");
        assert!(tools[2].name.len() <= 64);
        assert_eq!(catalog.restore_name(&tools[2].name), long_name);
        assert_eq!(
            catalog.entry(&tools[1].name).unwrap().namespace.as_deref(),
            Some("mcp__beta")
        );
    }

    #[test]
    fn join_non_empty_text_parts_filters_whitespace_and_non_text() {
        assert_eq!(join_non_empty_text_parts(&[]), "");

        let only_blank_and_non_text = vec![
            IrPart::Text {
                text: String::new(),
                cache_control: None,
            },
            IrPart::Text {
                text: "  \t\n ".to_string(),
                cache_control: None,
            },
            IrPart::Thinking {
                text: "hidden thought".to_string(),
                signature: None,
                redacted_data: None,
                sealed_responses_content: None,
            },
            IrPart::Image {
                source: ImageSource::Url("https://example.com/a.png".to_string()),
                cache_control: None,
            },
        ];
        assert_eq!(join_non_empty_text_parts(&only_blank_and_non_text), "");

        let mixed = vec![
            IrPart::Text {
                text: "  first  ".to_string(),
                cache_control: None,
            },
            IrPart::Text {
                text: "   ".to_string(),
                cache_control: None,
            },
            IrPart::ToolCall {
                id: "call_1".to_string(),
                name: "read".to_string(),
                arguments: "{}".to_string(),
                thought_signature: None,
            },
            IrPart::Text {
                text: "second".to_string(),
                cache_control: None,
            },
        ];
        assert_eq!(join_non_empty_text_parts(&mixed), "  first  \nsecond");
    }

    #[test]
    fn join_tool_result_text_joins_text_entries_and_ignores_rich_content() {
        assert_eq!(join_tool_result_text(&[]), "");

        let rich_only = vec![
            IrToolResultContent::Image(ImageSource::Url("https://example.com/img.png".to_string())),
            IrToolResultContent::Document {
                source: DocumentSource::Url("https://example.com/doc.pdf".to_string()),
                filename: Some("doc.pdf".to_string()),
            },
        ];
        assert_eq!(join_tool_result_text(&rich_only), "");

        let mixed = vec![
            IrToolResultContent::Text("line 1".to_string()),
            IrToolResultContent::Image(ImageSource::Url("https://example.com/img.png".to_string())),
            IrToolResultContent::Text(String::new()),
            IrToolResultContent::Text("  line 2  ".to_string()),
        ];
        assert_eq!(join_tool_result_text(&mixed), "line 1\n\n  line 2  ");
    }

    #[test]
    fn extract_image_url_value_handles_string_object_and_missing_url() {
        assert_eq!(
            extract_image_url_value(&json!("https://example.com/a.png")),
            Some("https://example.com/a.png")
        );
        assert_eq!(
            extract_image_url_value(&json!({
                "url": "data:image/png;base64,AAA",
                "detail": "high"
            })),
            Some("data:image/png;base64,AAA")
        );
        assert_eq!(extract_image_url_value(&json!("")), Some(""));
        assert_eq!(extract_image_url_value(&json!({"url": ""})), Some(""));
        assert_eq!(extract_image_url_value(&json!({})), None);
        assert_eq!(extract_image_url_value(&json!({"url": 123})), None);
        assert_eq!(extract_image_url_value(&json!({"url": null})), None);
        assert_eq!(extract_image_url_value(&json!(null)), None);
        assert_eq!(extract_image_url_value(&json!(42)), None);
    }

    #[test]
    fn build_tool_call_part_table_covers_id_and_signature_cache_modes() {
        let cached_id = "call_r46_ir_cached_sig";
        remember_gemini_thought_signature(cached_id, "sig_from_cache");

        struct Case<'a> {
            raw_id: Option<&'a str>,
            thought_signature: Option<&'a str>,
            generate_missing_id: bool,
            remember_signature: bool,
            expect_generated_id: bool,
            expect_id: &'a str,
            expect_sig: Option<&'a str>,
            expect_cached_sig: Option<&'a str>,
        }

        let cases = [
            Case {
                raw_id: None,
                thought_signature: None,
                generate_missing_id: false,
                remember_signature: false,
                expect_generated_id: false,
                expect_id: "",
                expect_sig: None,
                expect_cached_sig: None,
            },
            Case {
                raw_id: Some(cached_id),
                thought_signature: Some(""),
                generate_missing_id: false,
                remember_signature: false,
                expect_generated_id: false,
                expect_id: cached_id,
                expect_sig: Some("sig_from_cache"),
                expect_cached_sig: Some("sig_from_cache"),
            },
            Case {
                raw_id: Some("call_r46_ir_resp_remember"),
                thought_signature: Some("sig_new"),
                generate_missing_id: true,
                remember_signature: true,
                expect_generated_id: false,
                expect_id: "call_r46_ir_resp_remember",
                expect_sig: Some("sig_new"),
                expect_cached_sig: Some("sig_new"),
            },
            Case {
                raw_id: Some(cached_id),
                thought_signature: None,
                generate_missing_id: true,
                remember_signature: true,
                expect_generated_id: false,
                expect_id: cached_id,
                expect_sig: None,
                expect_cached_sig: Some("sig_from_cache"),
            },
            Case {
                raw_id: Some(""),
                thought_signature: Some("sig_generated_id"),
                generate_missing_id: true,
                remember_signature: true,
                expect_generated_id: true,
                expect_id: "",
                expect_sig: Some("sig_generated_id"),
                expect_cached_sig: Some("sig_generated_id"),
            },
        ];

        for case in cases {
            let part = build_tool_call_part(
                case.raw_id,
                "read_file".to_string(),
                "{\"path\":\"a\"}".to_string(),
                case.thought_signature.map(ToOwned::to_owned),
                case.generate_missing_id,
                case.remember_signature,
            );
            let IrPart::ToolCall {
                id,
                name,
                arguments,
                thought_signature,
            } = part
            else {
                panic!("expected IrPart::ToolCall");
            };
            assert_eq!(name, "read_file");
            assert_eq!(arguments, "{\"path\":\"a\"}");
            if case.expect_generated_id {
                assert!(id.starts_with("call_"));
            } else {
                assert_eq!(id, case.expect_id);
            }
            assert_eq!(thought_signature.as_deref(), case.expect_sig);
            if let Some(expected_cached) = case.expect_cached_sig {
                assert_eq!(
                    lookup_gemini_thought_signature(&id).as_deref(),
                    Some(expected_cached)
                );
            }
        }
    }

    #[test]
    fn resolve_emitted_allowed_tools_expands_and_filters_emitted_names() {
        let mut tools = vec![
            IrTool {
                name: "apply_patch".to_string(),
                namespace: None,
                description: Some("patch".to_string()),
                parameters: json!({"type": "object"}),
                strict: None,
                tool_type: "custom".to_string(),
                raw: None,
                cache_control: None,
            },
            IrTool {
                name: "read_file".to_string(),
                namespace: None,
                description: None,
                parameters: json!({"type": "object"}),
                strict: None,
                tool_type: "function".to_string(),
                raw: None,
                cache_control: None,
            },
        ];
        let catalog = ToolCatalog::from_tools(&mut tools, false);
        let patch_aliases: Vec<String> =
            catalog.expand_allowed_tools_for_function_protocol(&["apply_patch".to_string()]);
        assert!(patch_aliases.len() >= 2);
        let emitted: HashSet<String> = [
            patch_aliases[0].clone(),
            patch_aliases[1].clone(),
            "read_file".to_string(),
        ]
        .into_iter()
        .collect();

        let cases = [
            (
                vec!["read_file".to_string(), "missing".to_string()],
                Some(vec!["read_file".to_string()]),
            ),
            (
                vec!["apply_patch".to_string()],
                Some(vec![patch_aliases[0].clone(), patch_aliases[1].clone()]),
            ),
            (vec!["missing_only".to_string()], None),
            (Vec::new(), None),
        ];

        for (requested, expected) in cases {
            assert_eq!(
                resolve_emitted_allowed_tools(&catalog, &requested, &emitted),
                expected
            );
        }
    }

    #[test]
    fn parse_base64_data_uri_covers_prefixes_params_defaults_and_non_base64() {
        let cases = [
            (
                "  data:IMAGE/PNG;charset=utf-8;BASE64,YWJj\nZA ",
                "image/png",
                Some(("image/png", "YWJjZA==")),
            ),
            (
                "DATA:;base64,SGVsbG8",
                "application/pdf",
                Some(("application/pdf", "SGVsbG8=")),
            ),
            ("data:text/plain,hello", "application/pdf", None),
            ("data:image/png;base64", "image/png", None),
            ("https://example.com/a.pdf", "application/pdf", None),
        ];

        for (raw, default_media_type, expected) in cases {
            let actual = parse_base64_data_uri(raw, default_media_type);
            let expected = expected.map(|(m, d)| (m.to_string(), d.to_string()));
            assert_eq!(actual, expected, "raw={raw}");
        }
    }

    #[test]
    fn register_apply_patch_action_aliases_handles_namespace_and_collisions() {
        let cases = [
            (Some("codex"), "apply_patch", "codex__apply_patch", false),
            (None, "apply_patch", "apply_patch", true),
        ];

        for (namespace, original_name, raw_base, pre_occupy_first) in cases {
            let mut catalog = ToolCatalog::default();
            let mut used = HashSet::new();
            let first_preferred = format!("{raw_base}_{}", ApplyPatchAction::ALL[0].suffix());
            if pre_occupy_first {
                used.insert(first_preferred.clone());
            }

            register_apply_patch_action_aliases(
                &mut catalog,
                &mut used,
                namespace,
                original_name,
                raw_base,
            );

            for (idx, action) in ApplyPatchAction::ALL.iter().copied().enumerate() {
                let alias = catalog
                    .patch_action_aliases
                    .get(&(
                        namespace.map(ToOwned::to_owned),
                        original_name.to_string(),
                        action,
                    ))
                    .expect("action alias registered");
                if idx == 0 && pre_occupy_first {
                    assert_ne!(alias, &first_preferred);
                }
                let entry = catalog.by_alias.get(alias).expect("by_alias registered");
                assert_eq!(entry.upstream_alias, *alias);
                assert_eq!(entry.original_name, original_name);
                assert_eq!(entry.namespace.as_deref(), namespace);
                assert!(entry.is_custom);
                assert_eq!(entry.custom_kind, CustomToolKind::ApplyPatch);
                assert_eq!(entry.patch_action, Some(action));
            }
        }
    }

    #[test]
    fn parse_apply_patch_file_header_matches_three_operations_only() {
        let cases = [
            ("*** Add File: src/a.rs", Some(("add_file", "src/a.rs"))),
            (
                "*** Delete File: docs/old name.md",
                Some(("delete_file", "docs/old name.md")),
            ),
            (
                "*** Update File: Cargo.toml",
                Some(("update_file", "Cargo.toml")),
            ),
            ("*** Add File: ", Some(("add_file", ""))),
            ("*** Move to: src/b.rs", None),
            ("*** Begin Patch", None),
            ("*** add file: src/a.rs", None),
        ];

        for (line, expected) in cases {
            assert_eq!(parse_apply_patch_file_header(line), expected, "line={line}");
        }
    }

    #[test]
    fn decode_response_format_and_json_schema_preserve_protocol_rules() {
        let decode_cases = [
            (json!({"type": "text"}), true, Some(IrResponseFormat::Text)),
            (
                json!({"type": "json_object"}),
                false,
                Some(IrResponseFormat::JsonObject),
            ),
            (
                json!({
                    "type": "json_schema",
                    "json_schema": {
                        "name": "person",
                        "description": "user card",
                        "schema": {"type": "object", "required": ["id"]},
                        "strict": true
                    }
                }),
                true,
                Some(IrResponseFormat::JsonSchema {
                    name: "person".into(),
                    description: Some("user card".into()),
                    schema: json!({"type": "object", "required": ["id"]}),
                    strict: Some(true),
                }),
            ),
            (
                json!({"type": "json_schema", "name": "fallback_flat"}),
                true,
                Some(IrResponseFormat::JsonSchema {
                    name: "fallback_flat".into(),
                    description: None,
                    schema: json!({"type": "object"}),
                    strict: None,
                }),
            ),
            (
                json!({
                    "type": "json_schema",
                    "json_schema": {"name": "ignored_when_flat"},
                    "strict": false
                }),
                false,
                Some(IrResponseFormat::JsonSchema {
                    name: "response".into(),
                    description: None,
                    schema: json!({"type": "object"}),
                    strict: Some(false),
                }),
            ),
            (json!({"type": "unknown"}), false, None),
        ];
        for (input, nested, expected) in decode_cases {
            assert_eq!(
                decode_response_format(&input, nested),
                expected,
                "nested={nested}, input={input}"
            );
        }

        let schema_input = json!({
            "name": "report",
            "description": "ignored for anthropic",
            "schema": {"type": "array"},
            "strict": false
        });
        for (force_strict, expected_desc, expected_strict) in [
            (
                false,
                Some("ignored for anthropic".to_string()),
                Some(false),
            ),
            (true, None, Some(true)),
        ] {
            assert_eq!(
                decode_json_schema_response_format(&schema_input, force_strict),
                IrResponseFormat::JsonSchema {
                    name: "report".into(),
                    description: expected_desc,
                    schema: json!({"type": "array"}),
                    strict: expected_strict,
                }
            );
        }
    }

    #[test]
    fn encode_response_format_preserves_nested_and_flat_layouts() {
        let full = IrResponseFormat::JsonSchema {
            name: "order".into(),
            description: Some("desc".into()),
            schema: json!({"type": "object"}),
            strict: Some(true),
        };
        let minimal = IrResponseFormat::JsonSchema {
            name: "bare".into(),
            description: None,
            schema: json!({"type": "string"}),
            strict: None,
        };
        let cases = [
            (IrResponseFormat::Text, true, json!({"type": "text"})),
            (
                IrResponseFormat::JsonObject,
                false,
                json!({"type": "json_object"}),
            ),
            (
                full.clone(),
                true,
                json!({
                    "type": "json_schema",
                    "json_schema": {
                        "name": "order",
                        "description": "desc",
                        "schema": {"type": "object"},
                        "strict": true
                    }
                }),
            ),
            (
                full,
                false,
                json!({
                    "type": "json_schema",
                    "name": "order",
                    "description": "desc",
                    "schema": {"type": "object"},
                    "strict": true
                }),
            ),
            (
                minimal,
                false,
                json!({
                    "type": "json_schema",
                    "name": "bare",
                    "schema": {"type": "string"}
                }),
            ),
        ];
        for (fmt, nested, expected) in cases {
            assert_eq!(encode_response_format(&fmt, nested), expected);
        }
    }

    #[test]
    fn encode_openai_file_block_preserves_chat_and_responses_shapes() {
        let base64_doc = DocumentSource::Base64 {
            media_type: "application/pdf".into(),
            data: "JVBERi0=".into(),
        };
        let url_doc = DocumentSource::Url("https://example.com/spec.pdf".into());
        let cases = [
            (
                &base64_doc,
                Some("spec.pdf"),
                true,
                json!({
                    "type": "file",
                    "file": {
                        "filename": "spec.pdf",
                        "file_data": "data:application/pdf;base64,JVBERi0="
                    }
                }),
            ),
            (
                &url_doc,
                Some(""),
                true,
                json!({
                    "type": "file",
                    "file": {
                        "file_url": "https://example.com/spec.pdf"
                    }
                }),
            ),
            (
                &base64_doc,
                Some("spec.pdf"),
                false,
                json!({
                    "type": "input_file",
                    "filename": "spec.pdf",
                    "file_data": "data:application/pdf;base64,JVBERi0="
                }),
            ),
            (
                &url_doc,
                None,
                false,
                json!({
                    "type": "input_file",
                    "file_url": "https://example.com/spec.pdf"
                }),
            ),
        ];
        for (source, filename, nested, expected) in cases {
            assert_eq!(encode_openai_file_block(source, filename, nested), expected);
        }
    }

    #[test]
    fn format_media_source_data_uri_or_url_formats_base64_and_url() {
        let cases = [
            (
                Some("image/png"),
                "YWJjZA==",
                "data:image/png;base64,YWJjZA==",
            ),
            (
                Some("application/pdf"),
                "JVBERi0=",
                "data:application/pdf;base64,JVBERi0=",
            ),
            (
                None,
                "https://example.com/asset.png",
                "https://example.com/asset.png",
            ),
        ];
        for (media_type, payload, expected) in cases {
            assert_eq!(
                format_media_source_data_uri_or_url(media_type, payload),
                expected
            );
        }
        assert_eq!(
            ImageSource::Base64 {
                media_type: "image/jpeg".into(),
                data: "/9j/4AAQ".into(),
            }
            .to_data_uri_or_url(),
            "data:image/jpeg;base64,/9j/4AAQ"
        );
        assert_eq!(
            ImageSource::Url("https://example.com/photo.jpg".into()).to_data_uri_or_url(),
            "https://example.com/photo.jpg"
        );
    }

    #[test]
    fn decode_cache_creation_ttl_tokens_handles_nested_flat_explicit_and_fallback() {
        let cases = [
            (
                json!({
                    "cache_creation": {
                        "ephemeral_5m_input_tokens": 120,
                        "ephemeral_1h_input_tokens": 30
                    }
                }),
                None,
                (150, 120, 30),
            ),
            (
                json!({
                    "cache_creation_5m_input_tokens": 40,
                    "cache_creation_1h_input_tokens": 60,
                    "cache_creation_input_tokens": 999
                }),
                Some(json!(999)),
                (999, 40, 60),
            ),
            (
                json!({
                    "cache_creation": {
                        "ephemeral_5m_input_tokens": u64::MAX,
                        "ephemeral_1h_input_tokens": 5
                    }
                }),
                Some(Value::Null),
                (u64::MAX, u64::MAX, 5),
            ),
            (json!({}), None, (0, 0, 0)),
        ];
        for (usage, explicit, expected) in cases {
            assert_eq!(
                decode_cache_creation_ttl_tokens(&usage, explicit.as_ref()),
                expected
            );
        }
    }

    #[test]
    fn decode_openai_function_tool_preserves_description_namespace_and_strict_modes() {
        let wrapped = json!({
            "type": "function",
            "strict": true,
            "function": {
                "name": "  read_file  ",
                "description": "  keep spaces  ",
                "parameters": {"type": "object", "properties": {"p": {"type": "string"}}}
            }
        });
        let blank_desc = json!({
            "type": "function",
            "function": {
                "name": "ping",
                "description": "   "
            }
        });
        let null_inner_strict = json!({
            "type": "function",
            "strict": true,
            "function": {
                "name": "strict_null",
                "strict": null
            }
        });
        let empty_name = json!({"type": "function", "function": {"name": "   "}});

        let cases = [
            (
                &wrapped,
                None,
                None,
                false,
                false,
                Some((
                    "read_file",
                    None,
                    Some("  keep spaces  "),
                    None,
                    json!({"type": "object", "properties": {"p": {"type": "string"}}}),
                )),
            ),
            (
                &wrapped,
                Some("fs"),
                Some("Filesystem tools"),
                true,
                true,
                Some((
                    "read_file",
                    Some("fs"),
                    Some("Filesystem tools\n\nkeep spaces"),
                    Some(true),
                    json!({"type": "object", "properties": {"p": {"type": "string"}}}),
                )),
            ),
            (
                &blank_desc,
                None,
                None,
                false,
                false,
                Some((
                    "ping",
                    None,
                    Some("   "),
                    None,
                    json!({"type": "object", "properties": {}}),
                )),
            ),
            (
                &blank_desc,
                None,
                None,
                true,
                true,
                Some((
                    "ping",
                    None,
                    None,
                    None,
                    json!({"type": "object", "properties": {}}),
                )),
            ),
            (
                &null_inner_strict,
                None,
                None,
                true,
                true,
                Some((
                    "strict_null",
                    None,
                    None,
                    None,
                    json!({"type": "object", "properties": {}}),
                )),
            ),
            (&empty_name, None, None, false, false, None),
        ];

        for (raw, ns, ns_desc, fallback_strict, trim_empty, expected) in cases {
            let decoded = decode_openai_function_tool(
                raw,
                ns.map(ToOwned::to_owned),
                ns_desc,
                fallback_strict,
                trim_empty,
            );
            match expected {
                None => assert!(decoded.is_none()),
                Some((exp_name, exp_ns, exp_desc, exp_strict, exp_params)) => {
                    let tool = decoded.expect("expected decoded tool");
                    assert_eq!(tool.name, exp_name);
                    assert_eq!(tool.namespace.as_deref(), exp_ns);
                    assert_eq!(tool.description.as_deref(), exp_desc);
                    assert_eq!(tool.strict, exp_strict);
                    assert_eq!(tool.parameters, exp_params);
                    assert_eq!(tool.tool_type, "function");
                    assert!(tool.raw.is_none());
                }
            }
        }
    }

    #[test]
    fn encode_openai_tool_choice_maps_standard_modes_and_delegates_callbacks() {
        let cases = [
            (IrToolChoice::Auto, Some(json!("auto"))),
            (IrToolChoice::None, Some(json!("none"))),
            (IrToolChoice::Required, Some(json!("required"))),
            (
                IrToolChoice::Tool("search".into()),
                Some(json!({"custom_tool": "search"})),
            ),
            (IrToolChoice::Tool("missing".into()), None),
            (
                IrToolChoice::AllowedTools {
                    required: true,
                    tools: vec!["a".into(), "b".into()],
                },
                Some(json!({"req": true, "count": 2})),
            ),
        ];
        for (choice, expected) in cases {
            let actual = encode_openai_tool_choice(
                &choice,
                |name| (name != "missing").then(|| json!({"custom_tool": name})),
                |required, tools| Some(json!({"req": required, "count": tools.len()})),
            );
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn finish_stream_tail_enforces_idempotency_terminal_guard_and_finalize_result() {
        let mut already_done = true;
        assert!(
            finish_stream_tail(&mut already_done, true, "eof", || {
                unreachable!("already emitted_done must short-circuit")
            })
            .is_empty()
        );

        let mut incomplete = false;
        let incomplete_events = finish_stream_tail(&mut incomplete, false, "truncated", || {
            unreachable!("missing terminal must short-circuit")
        });
        assert!(incomplete);
        assert_eq!(
            incomplete_events,
            vec![IrEvent::Error {
                code: Some("incomplete_upstream_stream".to_string()),
                message: "truncated".to_string(),
            }]
        );
        assert!(
            finish_stream_tail(&mut incomplete, true, "truncated", || {
                unreachable!("second call must be idempotent")
            })
            .is_empty()
        );

        let mut err_done = false;
        let err_events = finish_stream_tail(&mut err_done, true, "eof", || {
            Err(("pause_turn", "need continuation"))
        });
        assert!(err_done);
        assert_eq!(
            err_events,
            vec![IrEvent::Error {
                code: Some("pause_turn".to_string()),
                message: "need continuation".to_string(),
            }]
        );

        let mut ok_done = false;
        let usage = IrUsage {
            input_tokens: 10,
            output_tokens: 5,
            ..IrUsage::default()
        };
        let ok_events = finish_stream_tail(&mut ok_done, true, "eof", || {
            Ok((IrStopReason::ToolUse, Some(usage.clone())))
        });
        assert!(ok_done);
        assert_eq!(
            ok_events,
            vec![IrEvent::Done {
                stop_reason: IrStopReason::ToolUse,
                usage: Some(usage),
            }]
        );
    }
}
