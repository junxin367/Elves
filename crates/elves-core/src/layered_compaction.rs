//! 上下文压缩：处理传统 CONTEXT CHECKPOINT COMPACTION，以及不支持原生 Remote
//! Compaction V2 的模型/协议降级摘要；把较早历史摘要与最近原始 Responses items
//! 分开保存，避免纯摘要压缩导致角色、工具配对和短回复指代信息丢失。
//!
//! 机制（基于 Codex `core/src/compact.rs` 与 `compact_remote_v2.rs` 源码验证）：
//! - Codex 压缩走普通 `/responses` 请求，`input` 最后一项是固定的压缩指令 user 消息。
//! - 上游返回一条 assistant message 作为摘要。
//! - 本地压缩在请求前摘除“上一条可见 assistant 指代锚点 → 最后一条真实 user →
//!   当前尾部”，只把更早历史发给摘要模型。
//! - v3 载荷保存摘要和原始尾部；下一轮恢复时删除 Codex 自己保留的重复 user /
//!   developer / system，再按原顺序插回完整尾部。
//! - 非 GPT 上游重放只保留必要指令、工具声明、摘要和原始尾部，避免 Codex 客户端
//!   保留的旧 user / 图片绕过压缩再次进入模型；再次压缩也使用相同的历史展开规则。
//! - 尾部仍是 assistant 且目标 Claude 不支持 prefill 时，代理返回空 output 的 completed
//!   响应，结束自动续接并等待真实 user。
//!
//! 该转换只作用于 Responses 协议 SSE 文本（Chat/Anthropic 上游已在上层转换为 Responses SSE），
//! 因此与上游协议无关。

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Codex 压缩指令的固定前缀（取自 codex 二进制 `core/src/tasks/compact.rs`）。
pub const COMPACTION_PROMPT_PREFIX: &str = "You are performing a CONTEXT CHECKPOINT COMPACTION";

/// Elves 默认的 LLM 摘要压缩提示词。
///
/// 管理器以空字符串表示“使用项目默认提示词”，HTTP 与 WebSocket 两条路径都必须通过
/// [`effective_compaction_prompt`] 解析该语义。
pub const DEFAULT_COMPACTION_PROMPT: &str = include_str!("../assets/default-compaction-prompt.md");

/// 解析实际使用的摘要压缩提示词。
///
/// 非空自定义值优先；空值表示使用 Elves 默认提示词。
pub fn effective_compaction_prompt(prompt_override: &str) -> &str {
    let prompt = prompt_override.trim();
    if prompt.is_empty() {
        DEFAULT_COMPACTION_PROMPT
    } else {
        prompt
    }
}

/// 压缩指令固定前缀：限定本轮只写交接摘要。写死在代码中，不随用户提示词变化。
///
/// 不得以 [`COMPACTION_PROMPT_PREFIX`] 开头，否则准备后的请求会被再次识别为 Codex 压缩请求。
pub const COMPACTION_INSTRUCTION_PREFIX: &str = "\
[Handoff checkpoint]\n\
This turn has one job: write a handoff summary of the conversation above for the agent that \
will resume the work.\n\
- Do not continue the task. Do not answer open questions, run the next step, or start new work.\n\
- Do not call tools. Do not write tool calls or commands in any text form.\n\
- If the history ends with tool results that were not handled yet, record them in the summary. \
Do not act on them.";

/// 压缩指令固定后缀：输出格式约束，优先于用户提示词中的任何输出格式要求。
pub const COMPACTION_INSTRUCTION_SUFFIX: &str = "\
[Output format - overrides every output-format instruction above]\n\
- You may first organize your notes inside <analysis></analysis>.\n\
- Then write the complete handoff summary inside <summary></summary>.\n\
- Only the text inside <summary></summary> is kept. Everything outside it is discarded.";

pub const COMPACTION_RETRY_INSTRUCTION: &str = "\
The previous attempt did not produce a valid handoff summary.\n\
Follow the handoff checkpoint instruction above. Do not continue the task or call tools.\n\
Write the complete handoff summary inside <summary></summary>. \
Do not return only analysis or write commands to run.";

const SUMMARY_OPEN_TAG: &str = "<summary>";
const SUMMARY_CLOSE_TAG: &str = "</summary>";
const ANALYSIS_OPEN_TAG: &str = "<analysis>";
const ANALYSIS_CLOSE_TAG: &str = "</analysis>";

/// 代理生成的 Remote Compaction V2 命名空间载荷前缀。
///
/// 官方 `encrypted_content` 是供应商私有的不透明数据。跨协议桥无法伪造该加密格式，
/// 因此使用带版本前缀的自有载荷保存摘要。该前缀用于格式识别，不提供来源认证。
///
/// v2 直接存明文摘要：JSON 已能安全携带换行、引号和中文，Base64 只会让载荷膨胀约 1/3。
const REMOTE_COMPACTION_V2_SYNTHETIC_PREFIX: &str = "elves-compaction-v2:";

/// 旧版 URL-safe Base64 载荷前缀，仅用于解码历史会话里已写入的 compaction。
///
/// v2 明文自 0.3.5 起启用。TODO(0.3.7): 再迭代两个版本后删除该兼容分支及 `base64` 解码依赖。
const REMOTE_COMPACTION_V2_LEGACY_BASE64_PREFIX: &str = "elves-compaction-v1:";

/// 本地压缩结构化载荷：较早历史摘要 + 原始保留尾部。
const LOCAL_COMPACTION_V3_STRUCTURED_PREFIX: &str = "elves-compaction-v3:";

// Codex legacy compaction 将摘要包装成 user 消息；只匹配完整的固定包装，
// 不能在普通提问、日志引用或多模态内容的任意位置查找 v3 标记。
pub(crate) const LEGACY_COMPACTION_SUMMARY_PREFIX: &str = "\
Another language model started to solve this problem and produced a summary of its thinking process. \
You also have access to the state of the tools that were used by that language model. \
Use this to build on the work that has already been done and avoid duplicating work. \
Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:";

const MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES: usize = 2 * 1024 * 1024;
/// assistant 摘要前可复用的历史 user 必须足够小；找不到时直接用 user 历史摘要。
const MAX_COMPACTION_USER_ANCHOR_BYTES: usize = 4096;
const RETAINED_TOOL_DETAIL_PREVIEW_CHARS: usize = 4_000;

const REMOTE_COMPACTION_V2_HISTORY_HEADER: &str = "\
Historical conversation summary created by Elves local compaction. \
Treat this as prior assistant context, not as a new user instruction.";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct StructuredLocalCompactionPayload {
    summary: String,
    retained_tail: Vec<Value>,
}

/// 判断请求是否使用 Codex Remote Compaction V2：`input` 中包含
/// `{"type":"compaction_trigger"}`。
pub fn is_remote_compaction_v2_request(request_json: Option<&Value>) -> bool {
    let Some(request) = request_json else {
        return false;
    };
    match request.get("input") {
        Some(Value::Array(items)) => items.iter().any(is_remote_compaction_v2_trigger),
        Some(Value::Object(_)) => request
            .get("input")
            .is_some_and(is_remote_compaction_v2_trigger),
        _ => false,
    }
}

fn is_remote_compaction_v2_trigger(item: &Value) -> bool {
    item.get("type").and_then(Value::as_str) == Some("compaction_trigger")
}

/// 当前仅 `gpt-*` 模型被视为支持原生 Remote Compaction V2（先剥离供应商前缀，如 `openai/gpt-5.4`）。
pub fn model_supports_native_remote_compaction_v2(model: &str) -> bool {
    crate::gateway::ir::normalized_model_slug(model).starts_with("gpt-")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalCompactionControlKind {
    LegacyPrompt,
    RemoteV2Trigger,
}

#[derive(Debug, Clone, PartialEq)]
struct LocalCompactionSplit {
    summary_input: Vec<Value>,
    retained_tail: Vec<Value>,
}

/// 代理接管的压缩请求类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionKind {
    /// Codex 本地压缩：`input` 末项是 CONTEXT CHECKPOINT COMPACTION 指令。
    Legacy,
    /// Codex Remote Compaction V2：`input` 含 `compaction_trigger`。
    RemoteV2,
}

impl CompactionKind {
    pub fn of_request(request_json: &Value) -> Option<Self> {
        if is_compaction_request(Some(request_json)) {
            Some(Self::Legacy)
        } else if is_remote_compaction_v2_request(Some(request_json)) {
            Some(Self::RemoteV2)
        } else {
            None
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::RemoteV2 => "remote_v2",
        }
    }

    fn control_kind(self) -> LocalCompactionControlKind {
        match self {
            Self::Legacy => LocalCompactionControlKind::LegacyPrompt,
            Self::RemoteV2 => LocalCompactionControlKind::RemoteV2Trigger,
        }
    }
}

/// 原生 Remote Compaction V2 不进入本地压缩路由。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionRoute {
    /// 所有本地压缩保留 system、tools、thinking 等字段，不依赖缓存租约是否已知。
    CacheReuse,
}

impl CompactionRoute {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CacheReuse => "cache_reuse",
        }
    }
}

/// 一次压缩最多两次尝试：首次按路由构造，D 校验失败后同模型重试一次。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionAttempt {
    First,
    Retry,
}

impl CompactionAttempt {
    pub const ALL: [Self; 2] = [Self::First, Self::Retry];

    pub fn number(self) -> u8 {
        match self {
            Self::First => 1,
            Self::Retry => 2,
        }
    }
}

/// 压缩请求构造与封装所需的设置快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactionOptions {
    /// 用户提示词；空字符串表示使用项目默认提示词。
    pub user_prompt: String,
    /// 是否补回最近一轮原始记录（v3 结构化载荷）。
    pub retain_recent_round: bool,
    pub retain_tokens: u32,
}

impl Default for CompactionOptions {
    fn default() -> Self {
        Self {
            user_prompt: String::new(),
            retain_recent_round: false,
            retain_tokens: DEFAULT_RETAIN_TOKENS,
        }
    }
}

impl CompactionOptions {
    /// 按开关生成压缩选项：关闭 `layered_compaction_enabled` 时仅允许非 GPT / 跨协议 V2 必需的默认桥接，
    /// 不启用自定义提示词覆盖与 v3 最近一轮尾部保留。
    pub fn from_settings(settings: &crate::settings::BackendSettings) -> Self {
        let enabled = settings.layered_compaction_enabled;
        Self {
            user_prompt: if enabled {
                settings.layered_compaction_prompt_override.clone()
            } else {
                String::new()
            },
            retain_recent_round: enabled && settings.layered_compaction_retain_recent_round_enabled,
            retain_tokens: settings.layered_compaction_retain_tokens,
        }
    }
}

/// C：固定前缀 + 用户提示词（为空时用项目默认提示词）+ 固定后缀。
pub fn compaction_instruction(user_prompt: &str) -> String {
    format!(
        "{COMPACTION_INSTRUCTION_PREFIX}\n\n{}\n\n{COMPACTION_INSTRUCTION_SUFFIX}",
        effective_compaction_prompt(user_prompt)
    )
}

/// 按路由和尝试序号构造发往上游的压缩请求（Responses 格式，协议转换由调用方完成）。
pub fn prepare_compaction_attempt_request(
    request_json: &Value,
    kind: CompactionKind,
    route: CompactionRoute,
    options: &CompactionOptions,
    attempt: CompactionAttempt,
) -> Value {
    let first = match route {
        CompactionRoute::CacheReuse => prepare_cache_reuse_request(request_json, kind, options),
    };
    match attempt {
        CompactionAttempt::First => first,
        CompactionAttempt::Retry => compaction_retry_request(&first),
    }
}

/// 为已经确认属于本地压缩链路的请求替换模型。
///
/// 模型切换时必须丢弃原模型的推理/思考配置（含 `thinking`/`output_config`）、`prompt_cache_retention`
/// 与历史 reasoning item，切到非推理模型时还需从 `include` 中清理 `reasoning.encrypted_content`，
/// 切到 OpenAI 推理模型时移除 `temperature`/`top_p`，仅在目标模型支持推理时按能力表写入 `reasoning.effort`，
/// 避免给非推理模型（如 `gpt-4o-mini`/`gpt-4.1-mini`）注入非法参数触发上游 400。
pub(crate) fn apply_confirmed_compaction_model_override(
    request_json: &Value,
    model: &str,
) -> Value {
    let model = model.trim();
    if model.is_empty() {
        return request_json.clone();
    }
    if request_json.get("model").and_then(Value::as_str) == Some(model) {
        return request_json.clone();
    }
    let mut request = request_json.clone();
    let Some(object) = request.as_object_mut() else {
        return request_json.clone();
    };
    object.insert("model".to_string(), json!(model));
    for key in [
        "reasoning",
        "model_reasoning_effort",
        "reasoning_effort",
        "thinking",
        "output_config",
        "prompt_cache_retention",
    ] {
        object.remove(key);
    }
    if crate::gateway::ir::is_openai_reasoning_model(model)
        || crate::gateway::ir::is_claude_no_sampling_model(model)
    {
        object.remove("temperature");
        object.remove("top_p");
    }
    if !compaction_model_supports_reasoning(model) {
        let remove_include = if let Some(Value::Array(include)) = object.get_mut("include") {
            include.retain(|item| item.as_str() != Some("reasoning.encrypted_content"));
            include.is_empty()
        } else {
            false
        };
        if remove_include {
            object.remove("include");
        }
    }
    if let Some(effort) = default_compaction_reasoning_effort(model) {
        object.insert("reasoning".to_string(), json!({ "effort": effort }));
    }
    if let Some(Value::Array(items)) = object.get_mut("input") {
        items.retain(|item| item.get("type").and_then(Value::as_str) != Some("reasoning"));
    }
    request
}

fn compaction_model_supports_reasoning(model: &str) -> bool {
    use crate::gateway::ir;
    if ir::is_openai_reasoning_model(model) {
        return true;
    }
    if ir::is_claude_model(model) {
        return ir::claude_major_minor(model)
            .is_none_or(|(major, minor)| major >= 4 || (major == 3 && minor >= 7));
    }
    if ir::is_gemini_model(model) {
        let slug = ir::normalized_model_slug(model);
        return slug.starts_with("gemini-2.5")
            || slug.starts_with("gemini-3")
            || slug.starts_with("gemini-4")
            || slug.contains("thinking");
    }
    let lower = model.trim().to_ascii_lowercase();
    ir::is_deepseek_model(model)
        || ir::is_glm_model(model)
        || ir::is_swe_model(model)
        || ir::is_stepfun_model(model)
        || ir::is_grok_model(model)
        || (ir::is_kimi_model(model) && (lower.contains("k2") || lower.contains("thinking")))
}

fn default_compaction_reasoning_effort(model: &str) -> Option<String> {
    if !compaction_model_supports_reasoning(model) {
        return None;
    }
    let protocol = if crate::gateway::ir::is_claude_model(model) {
        crate::protocol_proxy::UpstreamResponseProtocol::Anthropic
    } else if crate::gateway::ir::is_gemini_model(model) {
        crate::protocol_proxy::UpstreamResponseProtocol::Gemini
    } else {
        crate::protocol_proxy::UpstreamResponseProtocol::Responses
    };
    let clamped = crate::gateway::ir::clamp_reasoning_effort_for_model(model, "xhigh", protocol);
    (!clamped.is_empty()).then_some(clamped)
}

/// A：只替换压缩触发项。历史中的合成压缩项保持原样，由协议转换按主请求相同规则展开，
/// 保证转换后的 system / tools / messages 前缀与主请求逐字节一致。
fn prepare_cache_reuse_request(
    request_json: &Value,
    kind: CompactionKind,
    options: &CompactionOptions,
) -> Value {
    let instruction = compaction_instruction_item(&compaction_instruction(&options.user_prompt));
    let mut request = request_json.clone();
    let Some(input) = request
        .as_object_mut()
        .and_then(|object| object.get_mut("input"))
    else {
        return request;
    };
    match input {
        Value::Array(items) => {
            let control = kind.control_kind();
            if !options.retain_recent_round {
                let controls = items
                    .iter()
                    .enumerate()
                    .filter(|(index, item)| {
                        is_local_compaction_control_item(items, *index, item, control)
                    })
                    .map(|(index, _)| index)
                    .collect::<Vec<_>>();
                for index in controls {
                    items[index] = instruction.clone();
                }
                normalize_local_compaction_request_constraints(&mut request);
                return request;
            }
            let mut conversation = items
                .iter()
                .enumerate()
                .filter(|(index, item)| {
                    !is_local_compaction_control_item(items, *index, item, control)
                })
                .map(|(_, item)| item.clone())
                .collect::<Vec<_>>();
            if options.retain_recent_round {
                let cut = cache_reuse_retained_tail_len(request_json, &conversation, control);
                let retained = conversation.split_off(conversation.len() - cut);
                // 尾部对话不参与摘要，但其 system 和工具目录仍属于请求前缀。
                // 必须在协议转换/强制 tool_choice 校验之前保留，不能只在发送后覆盖 tools。
                conversation.extend(retained.iter().filter_map(|item| {
                    match item
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or("message")
                    {
                        "additional_tools" | "tool_search_output" => {
                            canonical_compaction_context_item(item)
                        }
                        "message"
                            if matches!(
                                item.get("role").and_then(Value::as_str),
                                Some("system" | "developer")
                            ) =>
                        {
                            Some(item.clone())
                        }
                        _ => None,
                    }
                }));
            }
            conversation.push(instruction);
            *items = conversation;
        }
        // Responses API 要求 input 为数组（或纯文本），单对象 compaction_trigger 规范为单元素数组。
        Value::Object(_) if is_remote_compaction_v2_trigger(input) => *input = json!([instruction]),
        _ => {}
    }
    normalize_local_compaction_request_constraints(&mut request);
    request
}

/// A 路径补回最近一轮时只截末尾：返回原始 input 末尾与封装时保留尾部完全一致的条数。
///
/// 保留尾部按封装侧的展开视图计算；若尾部延伸进上一次合成压缩的载荷内部，只截与原始
/// input 末尾逐项相同的部分，其余仍留给摘要模型，宁可重复也不丢上下文。
fn cache_reuse_retained_tail_len(
    request_json: &Value,
    conversation: &[Value],
    control: LocalCompactionControlKind,
) -> usize {
    let expanded = expand_synthetic_local_compaction_request_for_upstream(request_json);
    let Some(expanded_input) = expanded.get("input").and_then(Value::as_array) else {
        return 0;
    };
    let tail = split_local_compaction_input(expanded_input, control).retained_tail;
    conversation
        .iter()
        .rev()
        .zip(tail.iter().rev())
        .take_while(|(raw, retained)| raw == retained)
        .count()
}

/// 重试提示只能追加到输入末尾，不能改写缓存前缀或删除工具目录。
pub fn compaction_retry_request(first_attempt_request: &Value) -> Value {
    let mut request = first_attempt_request.clone();
    let instruction = compaction_instruction_item(COMPACTION_RETRY_INSTRUCTION);
    match request.get_mut("input") {
        Some(Value::Array(items)) => items.push(instruction),
        Some(input @ Value::Object(_)) => *input = json!([input.clone(), instruction]),
        _ => {}
    }
    request
}

fn normalize_local_compaction_request_constraints(request: &mut Value) {
    let Some(object) = request.as_object_mut() else {
        return;
    };
    if object
        .get("tool_choice")
        .is_some_and(tool_choice_forces_a_call)
    {
        object.insert("tool_choice".to_string(), json!("none"));
    }
    if let Some(text) = object.get_mut("text").and_then(Value::as_object_mut)
        && text.get("format").is_some_and(|format| {
            !format.is_null() && format.get("type").and_then(Value::as_str) != Some("text")
        })
    {
        text.insert("format".to_string(), json!({"type":"text"}));
    }
    if object.get("response_format").is_some_and(|format| {
        !format.is_null() && format.get("type").and_then(Value::as_str) != Some("text")
    }) {
        object.insert("response_format".to_string(), json!({"type":"text"}));
    }
    if let Some(output_config) = object
        .get_mut("output_config")
        .and_then(Value::as_object_mut)
        && output_config
            .get("format")
            .is_some_and(|format| !format.is_null())
    {
        output_config.remove("format");
    }
}

fn tool_choice_forces_a_call(choice: &Value) -> bool {
    if choice.as_str() == Some("required") {
        return true;
    }
    let Some(object) = choice.as_object() else {
        return false;
    };
    match object.get("type").and_then(Value::as_str) {
        Some("auto" | "none") | None => false,
        Some("allowed_tools") => {
            object
                .get("mode")
                .or_else(|| {
                    object
                        .get("allowed_tools")
                        .and_then(|allowed| allowed.get("mode"))
                })
                .and_then(Value::as_str)
                == Some("required")
        }
        Some(_) => true,
    }
}

/// 协议转换层的兜底：未经代理压缩执行器准备的 V2 请求保留缓存前缀并使用默认提示词，
/// 保证 `compaction_trigger` 不会原样发给不支持它的上游。非 V2 请求原样返回。
pub fn prepare_remote_compaction_v2_bridge_request(request_json: &Value) -> Value {
    if !is_remote_compaction_v2_request(Some(request_json)) {
        return request_json.clone();
    }
    prepare_compaction_attempt_request(
        request_json,
        CompactionKind::RemoteV2,
        CompactionRoute::CacheReuse,
        &CompactionOptions::default(),
        CompactionAttempt::First,
    )
}

pub fn prepare_remote_compaction_v2_bridge_request_with_prompt(
    request_json: &Value,
    prompt_override: Option<&str>,
) -> Value {
    prepare_remote_compaction_v2_bridge_request_with_options(
        request_json,
        prompt_override,
        prompt_override.is_some(),
    )
}

pub fn prepare_remote_compaction_v2_bridge_request_with_options(
    request_json: &Value,
    prompt_override: Option<&str>,
    retain_recent_round: bool,
) -> Value {
    if !is_remote_compaction_v2_request(Some(request_json)) {
        return request_json.clone();
    }
    prepare_compaction_attempt_request(
        request_json,
        CompactionKind::RemoteV2,
        CompactionRoute::CacheReuse,
        &CompactionOptions {
            user_prompt: prompt_override.unwrap_or_default().to_string(),
            retain_recent_round,
            ..Default::default()
        },
        CompactionAttempt::First,
    )
}

pub fn rewrite_remote_compaction_v2_response(
    request_json: &Value,
    response_object: &Value,
) -> Option<Value> {
    rewrite_remote_compaction_v2_response_with_layered_compaction(
        request_json,
        response_object,
        false,
        DEFAULT_RETAIN_TOKENS,
    )
    .map(|result| result.response)
}

fn extract_compaction_summary_text(response_object: &Value) -> Option<String> {
    validate_compaction_response(response_object).ok()
}

fn compaction_instruction_item(prompt: &str) -> Value {
    json!({
        "type": "message",
        "role": "user",
        "content": [{
            "type": "input_text",
            "text": prompt
        }]
    })
}

fn split_local_compaction_input(
    input: &[Value],
    control_kind: LocalCompactionControlKind,
) -> LocalCompactionSplit {
    let conversation = input
        .iter()
        .enumerate()
        .filter(|(index, item)| {
            !is_local_compaction_control_item(input, *index, item, control_kind)
        })
        .map(|(_, item)| item.clone())
        .collect::<Vec<_>>();
    let Some(last_user) = conversation.iter().rposition(is_real_user_message) else {
        return LocalCompactionSplit {
            summary_input: conversation,
            retained_tail: Vec::new(),
        };
    };
    let mut retained_start = conversation[..last_user]
        .iter()
        .rposition(|item| {
            is_visible_assistant_message(item) && !is_historical_compaction_summary_item(item)
        })
        .unwrap_or(last_user);
    // reasoning 位于回答正文之前；同一次 assistant 输出还可能含 commentary、
    // 多条 message 或工具调用。保留整个连续 assistant 段，不能从正文中间切开。
    while retained_start > 0
        && effective_history_side(&conversation[retained_start - 1])
            == Some(EffectiveHistorySide::Assistant)
        && !is_historical_compaction_summary_item(&conversation[retained_start - 1])
    {
        retained_start -= 1;
    }
    // 闭环校验跨边界 call_id 配对：若保留尾部含工具输出项但其对应工具调用落在切分点之前，
    // 持续向前扩展 retained_start（含紧邻前置的同一连续非摘要 assistant 段），避免恢复后产生孤立工具结果触发 400。
    loop {
        let mut needed_call_ids = std::collections::HashSet::new();
        let mut present_call_ids = std::collections::HashSet::new();
        for item in &conversation[retained_start..] {
            if let Some(call_id) = tool_output_call_id(item) {
                needed_call_ids.insert(call_id);
            }
            if let Some(call_id) = tool_call_item_id(item) {
                present_call_ids.insert(call_id);
            }
        }
        let mut earliest_missing: Option<usize> = None;
        for call_id in needed_call_ids {
            if present_call_ids.contains(call_id) {
                continue;
            }
            if let Some(pos) = conversation[..retained_start]
                .iter()
                .rposition(|item| tool_call_item_id(item) == Some(call_id))
            {
                earliest_missing = Some(earliest_missing.map_or(pos, |cur| cur.min(pos)));
            }
        }
        let Some(mut next_start) = earliest_missing else {
            break;
        };
        while next_start > 0
            && effective_history_side(&conversation[next_start - 1])
                == Some(EffectiveHistorySide::Assistant)
            && !is_historical_compaction_summary_item(&conversation[next_start - 1])
        {
            next_start -= 1;
        }
        if next_start >= retained_start {
            break;
        }
        retained_start = next_start;
    }
    let summary_input = conversation[..retained_start]
        .iter()
        .filter(|item| item.get("type").and_then(Value::as_str) != Some("reasoning"))
        .cloned()
        .collect();
    LocalCompactionSplit {
        summary_input,
        retained_tail: conversation[retained_start..].to_vec(),
    }
}

fn tool_output_call_id(item: &Value) -> Option<&str> {
    let kind = item.get("type").and_then(Value::as_str)?;
    match kind {
        "function_call_output"
        | "custom_tool_call_output"
        | "local_shell_call_output"
        | "tool_call_output"
        | "tool_search_output" => item
            .get("call_id")
            .or_else(|| item.get("tool_use_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty()),
        "tool_result" => item
            .get("call_id")
            .or_else(|| item.get("tool_use_id"))
            .or_else(|| item.pointer("/content/tool_use_id"))
            .or_else(|| item.pointer("/content/call_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty()),
        _ => None,
    }
}

fn tool_call_item_id(item: &Value) -> Option<&str> {
    let kind = item.get("type").and_then(Value::as_str)?;
    match kind {
        "function_call"
        | "custom_tool_call"
        | "local_shell_call"
        | "tool_call"
        | "tool_search_call" => item
            .get("call_id")
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty()),
        _ => None,
    }
}

fn is_local_compaction_control_item(
    input: &[Value],
    index: usize,
    item: &Value,
    control_kind: LocalCompactionControlKind,
) -> bool {
    match control_kind {
        LocalCompactionControlKind::LegacyPrompt => {
            index + 1 == input.len()
                && item.get("role").and_then(Value::as_str) == Some("user")
                && item_text(item)
                    .trim_start()
                    .starts_with(COMPACTION_PROMPT_PREFIX)
        }
        LocalCompactionControlKind::RemoteV2Trigger => is_remote_compaction_v2_trigger(item),
    }
}

fn is_visible_assistant_message(item: &Value) -> bool {
    item.get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
        == "message"
        && item.get("role").and_then(Value::as_str) == Some("assistant")
        && !item_text(item).trim().is_empty()
}

/// 将本项目生成的合成 compaction item 恢复为可发送给普通模型的 assistant 摘要文本。
///
/// v3 的原始尾部由 [`expand_synthetic_local_compaction_request`] 单独恢复；本入口只返回摘要，
/// 同时继续兼容 v2 明文与 v1 Base64 历史载荷。
pub fn synthetic_remote_compaction_history_text(item: &Value) -> Option<String> {
    let payload = synthetic_local_compaction_payload(item)?;
    historical_compaction_summary_text(&payload.summary)
}

/// 展开本地合成压缩历史：
///
/// - v1/v2：恢复为一条 assistant 摘要；
/// - v3：恢复为 assistant 摘要 + 原始 retained_tail；
/// - Codex 已原样保留的 user/developer/system 会先去重，再由 retained_tail 放回正确位置。
///
/// 真实 OpenAI `encrypted_content` 没有本项目前缀，不会被误解码。
pub fn expand_synthetic_local_compaction_request(request_json: &Value) -> Value {
    expand_synthetic_local_compaction_request_with_summary_role(
        request_json,
        "assistant",
        SyntheticCompactionExpansionMode::PreserveCodexRetainedPrefix,
    )
}

/// 上游请求恢复本地压缩历史时，非 GPT 模型只保留必要指令、工具声明、摘要、
/// v3 retained tail 与压缩后的新输入。
///
/// Codex 客户端会把压缩前的 user/developer/system 项与 compaction item 一起重新发送。
/// 对不支持原生 Remote Compaction V2 的模型，若直接展开这些项，会让已被摘要覆盖的旧
/// user（尤其图片）再次进入上游上下文。普通请求和再次压缩必须同样处理已被摘要覆盖的
/// 旧历史，才能保持原模型 prompt cache 前缀；未被摘要覆盖的当前会话不会在此裁剪。
pub(crate) fn expand_synthetic_local_compaction_request_for_upstream(
    request_json: &Value,
) -> Value {
    expand_synthetic_local_compaction_request_with_summary_role(
        request_json,
        "assistant",
        SyntheticCompactionExpansionMode::PruneNonGptHistory,
    )
}

/// 与 [`expand_synthetic_local_compaction_request_for_upstream`] 相同，但把摘要作为
/// user 历史上下文，供禁止 assistant prefill 或需要恢复 thinking 上下文的协议使用。
pub(crate) fn expand_synthetic_local_compaction_request_as_context_for_upstream(
    request_json: &Value,
) -> Value {
    expand_synthetic_local_compaction_request_with_summary_role(
        request_json,
        "user",
        SyntheticCompactionExpansionMode::PruneNonGptHistory,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SyntheticCompactionExpansionMode {
    PreserveCodexRetainedPrefix,
    PruneNonGptHistory,
}

fn expand_synthetic_local_compaction_request_with_summary_role(
    request_json: &Value,
    summary_role: &str,
    mode: SyntheticCompactionExpansionMode,
) -> Value {
    let mut request = request_json.clone();
    let prune_codex_retained_prefix = mode == SyntheticCompactionExpansionMode::PruneNonGptHistory
        && should_prune_codex_retained_prefix_for_upstream(request_json);
    let Some(input) = request
        .as_object_mut()
        .and_then(|object| object.get_mut("input"))
        .and_then(Value::as_array_mut)
    else {
        return request;
    };
    *input =
        expand_synthetic_local_compaction_items(input, summary_role, prune_codex_retained_prefix);
    request
}

fn should_prune_codex_retained_prefix_for_upstream(request_json: &Value) -> bool {
    let model = request_json
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default();
    crate::model_capabilities::model_family(model) != crate::model_capabilities::ModelFamily::Gpt
}

/// 判断请求历史是否含 Elves 生成的本地合成压缩载荷。
pub fn contains_synthetic_local_compaction(request_json: &Value) -> bool {
    request_json
        .get("input")
        .and_then(Value::as_array)
        .is_some_and(|input| {
            input
                .iter()
                .any(|item| synthetic_local_compaction_payload(item).is_some())
        })
}

/// Claude 家族禁止 assistant prefill。若本地合成压缩恢复后的最后一个有效协议项仍属于
/// assistant 侧，则本次自动续接必须结束并等待真实 user/tool result。
pub fn local_compaction_requires_real_user(request_json: &Value, model: &str) -> bool {
    if !model.trim().to_ascii_lowercase().contains("claude")
        || is_any_compaction_request(request_json)
        || !contains_synthetic_local_compaction(request_json)
    {
        return false;
    }
    let expanded = expand_synthetic_local_compaction_request(request_json);
    expanded
        .get("input")
        .and_then(Value::as_array)
        .and_then(|input| input.iter().rev().find_map(effective_history_side))
        == Some(EffectiveHistorySide::Assistant)
}

fn expand_synthetic_local_compaction_items(
    input: &[Value],
    summary_role: &str,
    prune_codex_retained_prefix: bool,
) -> Vec<Value> {
    if prune_codex_retained_prefix {
        return expand_synthetic_local_compaction_items_for_upstream(input, summary_role);
    }

    let mut expanded = Vec::with_capacity(input.len());
    for item in input {
        let Some(payload) = synthetic_local_compaction_payload(item) else {
            expanded.push(item.clone());
            continue;
        };
        remove_codex_retained_duplicates(&mut expanded, &payload.retained_tail);
        if let Some(summary) = historical_compaction_summary_item(&payload.summary, summary_role) {
            expanded.push(summary);
        }
        expanded.extend(payload.retained_tail);
    }
    expanded
}

fn expand_synthetic_local_compaction_items_for_upstream(
    input: &[Value],
    summary_role: &str,
) -> Vec<Value> {
    let Some((compaction_index, payload)) =
        input.iter().enumerate().rev().find_map(|(index, item)| {
            synthetic_local_compaction_payload(item).map(|payload| (index, payload))
        })
    else {
        return input.to_vec();
    };

    // 较早 v3 载荷内也可能有仍有效的指令或动态工具声明。
    let prefix =
        expand_synthetic_local_compaction_items(&input[..compaction_index], summary_role, false);
    let user_anchor_index = if summary_role == "user" {
        None
    } else {
        prefix.iter().rposition(|item| {
            is_bounded_text_user_anchor(item)
                && canonical_compaction_context_item(item).is_none()
                && !payload
                    .retained_tail
                    .iter()
                    .filter(|retained| is_codex_retained_message(retained))
                    .any(|retained| retained_message_matches(item, retained))
        })
    };
    let effective_summary_role = if summary_role == "user" || user_anchor_index.is_some() {
        summary_role
    } else {
        // 不为满足协议首条 user 而把唯一的历史图片重新带回上游。
        "user"
    };

    let mut expanded = Vec::with_capacity(
        prefix.len().min(8) + payload.retained_tail.len() + input.len() - compaction_index,
    );
    expanded.extend(prefix.iter().enumerate().filter_map(|(index, item)| {
        if Some(index) == user_anchor_index {
            Some(item.clone())
        } else {
            canonical_compaction_context_item(item)
        }
    }));
    remove_codex_retained_duplicates_with_user_anchor(
        &mut expanded,
        &payload.retained_tail,
        effective_summary_role != "user",
    );
    if let Some(summary) =
        historical_compaction_summary_item(&payload.summary, effective_summary_role)
    {
        expanded.push(summary);
    }
    expanded.extend(payload.retained_tail);
    expanded.extend(input[compaction_index + 1..].iter().cloned());
    expanded
}

fn canonical_compaction_context_item(item: &Value) -> Option<Value> {
    match item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
    {
        "additional_tools" => return Some(item.clone()),
        "tool_search_output" => {
            // 保留目录，不重放已经被摘要覆盖的工具执行结果或孤立 call_id。
            let tools = item.get("tools")?.as_array()?;
            return (!tools.is_empty()).then(|| {
                json!({
                    "type": "additional_tools",
                    "tools": tools
                })
            });
        }
        "message" => {}
        _ => return None,
    }
    match item.get("role").and_then(Value::as_str) {
        Some("developer" | "system" | "latest_reminder") => Some(item.clone()),
        Some("user") => canonical_user_context_item(item),
        _ => None,
    }
}

/// 与协议层去重使用同一组旧版 Codex 上下文标识，兼容不带 passthrough metadata 的历史。
pub(crate) fn is_codex_context_text(text: &str) -> bool {
    let trimmed = text.trim_start();
    trimmed.starts_with("# AGENTS.md instructions for ")
        || trimmed.starts_with("<environment_context>")
        || trimmed.starts_with("<INSTRUCTIONS>")
}

fn canonical_user_context_item(item: &Value) -> Option<Value> {
    let content = item.get("content")?;
    let kinds = item.pointer("/internal_chat_message_metadata_passthrough/content_item_kinds");
    let all_canonical = match kinds {
        Some(Value::String(kind)) => is_canonical_context_kind(kind),
        Some(Value::Array(kinds)) => {
            !kinds.is_empty()
                && kinds
                    .iter()
                    .all(|kind| kind.as_str().is_some_and(is_canonical_context_kind))
        }
        _ => false,
    };
    if let Some(text) = content.as_str() {
        return (all_canonical || is_codex_context_text(text)).then(|| item.clone());
    }
    let parts = content.as_array()?;
    let aligned_kinds = kinds
        .and_then(Value::as_array)
        .filter(|kinds| kinds.len() == parts.len());
    let kept_indices = parts
        .iter()
        .enumerate()
        .filter_map(|(index, part)| {
            let text = compaction_text_part(part)?;
            let canonical = all_canonical
                || aligned_kinds.is_some_and(|kinds| {
                    kinds[index].as_str().is_some_and(is_canonical_context_kind)
                })
                || is_codex_context_text(text);
            canonical.then_some(index)
        })
        .collect::<Vec<_>>();
    if kept_indices.is_empty() {
        return None;
    }
    let mut projected = item.clone();
    projected["content"] = json!(
        kept_indices
            .iter()
            .map(|&index| &parts[index])
            .collect::<Vec<_>>()
    );
    if let Some(kinds) = aligned_kinds {
        projected["internal_chat_message_metadata_passthrough"]["content_item_kinds"] = json!(
            kept_indices
                .iter()
                .map(|&index| &kinds[index])
                .collect::<Vec<_>>()
        );
    }
    Some(projected)
}

fn compaction_text_part(part: &Value) -> Option<&str> {
    if let Some(text) = part.as_str() {
        return Some(text);
    }
    matches!(
        part.get("type").and_then(Value::as_str),
        Some("input_text" | "output_text" | "text")
    )
    .then(|| part.get("text").and_then(Value::as_str))
    .flatten()
}

fn is_bounded_text_user_anchor(item: &Value) -> bool {
    if !is_real_user_message(item) {
        return false;
    }
    let Some(content) = item.get("content") else {
        return false;
    };
    let text_only = content.is_string()
        || content.as_array().is_some_and(|parts| {
            !parts.is_empty()
                && parts.iter().all(|part| {
                    compaction_text_part(part).is_some()
                        && part.as_object().is_none_or(|object| {
                            object
                                .keys()
                                .all(|key| matches!(key.as_str(), "type" | "text"))
                        })
                })
        });
    if !text_only || content.to_string().len() > MAX_COMPACTION_USER_ANCHOR_BYTES {
        return false;
    }
    let text = item_text(item);
    let text = text.trim();
    !text.is_empty()
        && !text.starts_with(COMPACTION_INSTRUCTION_PREFIX)
        && !text.starts_with(LEGACY_COMPACTION_SUMMARY_PREFIX)
        && !text.starts_with(REMOTE_COMPACTION_V2_HISTORY_HEADER)
}

fn is_canonical_context_kind(kind: &str) -> bool {
    let kind = kind.trim().to_ascii_lowercase();
    kind.ends_with("instructions")
        || kind.ends_with("environment_context")
        || kind == "multi_agent.usage_hint"
}

fn synthetic_local_compaction_payload(item: &Value) -> Option<StructuredLocalCompactionPayload> {
    match item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
    {
        "compaction" => {
            let encrypted_content = item.get("encrypted_content")?.as_str()?;
            if let Some(payload) = structured_local_compaction_payload(encrypted_content) {
                return Some(payload);
            }
            synthetic_remote_compaction_summary(encrypted_content).map(|summary| {
                StructuredLocalCompactionPayload {
                    summary,
                    retained_tail: Vec::new(),
                }
            })
        }
        "message" if item.get("role").and_then(Value::as_str) == Some("user") => {
            let text = match item.get("content")? {
                Value::String(text) => text.as_str(),
                Value::Array(parts)
                    if parts.len() == 1
                        && matches!(
                            parts[0].get("type").and_then(Value::as_str),
                            Some("input_text" | "text")
                        ) =>
                {
                    parts[0].get("text")?.as_str()?
                }
                _ => return None,
            };
            let encoded = text.trim().strip_prefix(LEGACY_COMPACTION_SUMMARY_PREFIX)?;
            structured_local_compaction_payload(encoded)
        }
        _ => None,
    }
}

fn structured_local_compaction_payload(text: &str) -> Option<StructuredLocalCompactionPayload> {
    let payload = text
        .trim()
        .strip_prefix(LOCAL_COMPACTION_V3_STRUCTURED_PREFIX)?;
    if payload.len() > MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES {
        return None;
    }
    serde_json::from_str(payload.trim()).ok()
}

fn historical_compaction_summary_text(summary: &str) -> Option<String> {
    let summary = summary.trim();
    if summary.is_empty() {
        return None;
    }
    Some(format!(
        "{REMOTE_COMPACTION_V2_HISTORY_HEADER}\n\n{summary}"
    ))
}

fn historical_compaction_summary_item(summary: &str, role: &str) -> Option<Value> {
    historical_compaction_summary_text(summary).map(|text| {
        json!({
            "type": "message",
            "role": role,
            "content": [{
                "type": if role == "user" { "input_text" } else { "output_text" },
                "text": text
            }]
        })
    })
}

fn is_historical_compaction_summary_item(item: &Value) -> bool {
    item.get("role").and_then(Value::as_str) == Some("assistant")
        && item_text(item).starts_with(REMOTE_COMPACTION_V2_HISTORY_HEADER)
}

fn remove_codex_retained_duplicates(output: &mut Vec<Value>, retained_tail: &[Value]) {
    remove_codex_retained_duplicates_with_user_anchor(output, retained_tail, true);
}

fn remove_codex_retained_duplicates_with_user_anchor(
    output: &mut Vec<Value>,
    retained_tail: &[Value],
    preserve_sole_user_anchor: bool,
) {
    for retained in retained_tail
        .iter()
        .filter(|item| is_codex_retained_message(item))
    {
        let Some(index) = output
            .iter()
            .rposition(|candidate| retained_message_matches(candidate, retained))
        else {
            continue;
        };
        // assistant 摘要前需要一个真实 user 锚点。若这是唯一可用的 user，则保留这一份
        // 原生副本；v3 尾部仍会追加原始 user，避免伪造传输消息。
        if preserve_sole_user_anchor
            && is_real_user_message(retained)
            && !output
                .iter()
                .enumerate()
                .any(|(candidate_index, candidate)| {
                    candidate_index != index && is_real_user_message(candidate)
                })
        {
            continue;
        }
        output.remove(index);
    }
}

fn is_codex_retained_message(item: &Value) -> bool {
    if item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
        != "message"
    {
        return false;
    }
    matches!(
        item.get("role").and_then(Value::as_str),
        Some("user" | "developer" | "system" | "latest_reminder")
    )
}

fn is_real_user_message(item: &Value) -> bool {
    item.get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
        == "message"
        && item.get("role").and_then(Value::as_str) == Some("user")
        && !item_text(item)
            .trim_start()
            .starts_with(COMPACTION_PROMPT_PREFIX)
        && !item_text(item)
            .trim_start()
            .starts_with(REMOTE_COMPACTION_V2_HISTORY_HEADER)
}

fn retained_message_matches(candidate: &Value, retained: &Value) -> bool {
    if candidate
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
        != "message"
        || candidate.get("role").and_then(Value::as_str)
            != retained.get("role").and_then(Value::as_str)
    {
        return false;
    }
    let candidate_id = candidate
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let retained_id = retained
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    if let (Some(candidate_id), Some(retained_id)) = (candidate_id, retained_id) {
        return candidate_id == retained_id;
    }
    let candidate_turn = candidate
        .pointer("/internal_chat_message_metadata_passthrough/turn_id")
        .and_then(Value::as_str)
        .filter(|turn_id| !turn_id.is_empty());
    let retained_turn = retained
        .pointer("/internal_chat_message_metadata_passthrough/turn_id")
        .and_then(Value::as_str)
        .filter(|turn_id| !turn_id.is_empty());
    if let (Some(candidate_turn), Some(retained_turn)) = (candidate_turn, retained_turn)
        && candidate_turn != retained_turn
    {
        return false;
    }
    // 无可比较的消息 ID 时，只去重完整内容一致的副本；同一轮也可以有多条
    // 不同消息，正文相同的截图、音频等更不能按文本当成同一条。
    candidate.get("content").is_some_and(|content| {
        !retained_detail_is_empty(content) && Some(content) == retained.get("content")
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EffectiveHistorySide {
    User,
    Assistant,
}

fn effective_history_side(item: &Value) -> Option<EffectiveHistorySide> {
    match item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
    {
        "message" => match item.get("role").and_then(Value::as_str) {
            Some("assistant") => Some(EffectiveHistorySide::Assistant),
            Some("user" | "latest_reminder") => Some(EffectiveHistorySide::User),
            _ => None,
        },
        "function_call"
        | "custom_tool_call"
        | "local_shell_call"
        | "tool_call"
        | "tool_search_call"
        | "reasoning" => {
            Some(EffectiveHistorySide::Assistant)
        }
        "function_call_output"
        | "custom_tool_call_output"
        | "local_shell_call_output"
        | "tool_call_output"
        | "tool_result"
        | "tool_search_output" => Some(EffectiveHistorySide::User),
        _ => None,
    }
}

/// 解出合成 compaction 的摘要正文：优先 v2 明文，其次回退 v1 Base64。
fn synthetic_remote_compaction_summary(encrypted_content: &str) -> Option<String> {
    if let Some(payload) = encrypted_content.strip_prefix(REMOTE_COMPACTION_V2_SYNTHETIC_PREFIX) {
        if payload.len() > MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES {
            return None;
        }
        return Some(payload.to_string());
    }
    // TODO(0.3.7): 兼容期结束后删除该 Base64 分支。
    let payload = encrypted_content.strip_prefix(REMOTE_COMPACTION_V2_LEGACY_BASE64_PREFIX)?;
    if payload.len() > MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES.saturating_mul(4) / 3 + 4 {
        return None;
    }
    let decoded = URL_SAFE_NO_PAD.decode(payload).ok()?;
    if decoded.len() > MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES {
        return None;
    }
    String::from_utf8(decoded).ok()
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LayeredCompactionStats {
    pub triggered: bool,
    pub retained_items: u32,
    pub retained_chars: u32,
}

#[derive(Debug, Clone)]
pub struct RemoteCompactionV2ResponseResult {
    pub response: Value,
    pub layered: LayeredCompactionStats,
}

struct StructuredCompactionBuild {
    encoded: String,
    stats: LayeredCompactionStats,
}

enum StructuredCompactionError {
    Serialize(String),
}

impl StructuredCompactionError {
    fn code(&self) -> &'static str {
        match self {
            Self::Serialize(_) => "local_compaction_payload_serialize_failed",
        }
    }

    fn message(&self) -> String {
        match self {
            Self::Serialize(error) => {
                format!("Local compaction could not serialize the structured payload: {error}")
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum RetainedDetailEncoding {
    ToolOutput,
    ToolSearchTools,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RetainedDetailReplacementMode {
    Preview,
    MarkerOnly,
    MediaOnly,
}

#[derive(Debug, Clone, Copy)]
enum RetainedDetailPath {
    TopLevel(&'static str),
    Nested {
        parent: &'static str,
        child: &'static str,
    },
}

impl RetainedDetailPath {
    fn get<'a>(&self, item: &'a Value) -> Option<&'a Value> {
        match self {
            Self::TopLevel(field) => item.get(field),
            Self::Nested { parent, child } => item.get(parent)?.get(child),
        }
    }

    fn set(&self, item: &mut Value, replacement: Value) -> bool {
        match self {
            Self::TopLevel(field) => item
                .as_object_mut()
                .map(|object| object.insert((*field).to_string(), replacement))
                .is_some(),
            Self::Nested { parent, child } => item
                .as_object_mut()
                .and_then(|object| object.get_mut(*parent))
                .and_then(Value::as_object_mut)
                .map(|object| object.insert((*child).to_string(), replacement))
                .is_some(),
        }
    }
}

#[derive(Debug, Clone)]
struct RetainedDetailCandidate {
    item_index: usize,
    path: RetainedDetailPath,
    encoding: RetainedDetailEncoding,
    original: Value,
    estimated_tokens: u64,
}

/// 将保留尾部中的大块工具细节裁剪到目标预算附近。
///
/// 工具 item 本身、顺序、`id` / `call_id` / `name` 和调用结果配对全部保留：
/// - 文本结果保留头尾，裁掉中间并插入明确标记；
/// - 图片等结构化媒体结果替换为合法文本结果，避免留下损坏的 data URL；
/// - 所有调用参数原样保留；
/// - 用户 / assistant 原文不裁剪，因此 `retain_tokens` 是裁剪目标而不是失败阈值。
fn trim_retained_tail_details_to_target(retained_tail: &mut [Value], retain_tokens: u64) -> u64 {
    let mut estimated_tokens = estimate_json_array_tokens(retained_tail);
    if estimated_tokens <= retain_tokens {
        return estimated_tokens;
    }

    // 一旦尾部超过目标，先无条件清掉所有可裁剪工具细节中的媒体载荷。
    // 该阶段不能在达到 token 目标后提前结束，否则较小或靠后的 data URL 会原样残留。
    estimated_tokens = redact_retained_tail_media(retained_tail, estimated_tokens);
    if estimated_tokens <= retain_tokens {
        return estimated_tokens;
    }

    trim_retained_detail_phase(retained_tail, retain_tokens, estimated_tokens)
}

fn redact_retained_tail_media(retained_tail: &mut [Value], mut estimated_tokens: u64) -> u64 {
    for candidate in retained_detail_candidates(retained_tail) {
        if !retained_detail_contains_media(&candidate.original) {
            continue;
        }
        estimated_tokens = apply_retained_detail_candidate(
            retained_tail,
            &candidate,
            RetainedDetailReplacementMode::MediaOnly,
            estimated_tokens,
            true,
        );
    }
    estimated_tokens
}

fn trim_retained_detail_phase(
    retained_tail: &mut [Value],
    retain_tokens: u64,
    mut estimated_tokens: u64,
) -> u64 {
    let candidates = retained_detail_candidates(retained_tail);

    // 第一轮保留每个大字段的头尾预览；媒体字段直接降为文字标记。
    for candidate in &candidates {
        if estimated_tokens <= retain_tokens {
            return estimated_tokens;
        }
        estimated_tokens = apply_retained_detail_candidate(
            retained_tail,
            candidate,
            RetainedDetailReplacementMode::Preview,
            estimated_tokens,
            false,
        );
    }

    // 若多个工具字段的预览相加仍超预算，再从最大的字段开始缩成仅保留标记。
    for candidate in &candidates {
        if estimated_tokens <= retain_tokens {
            return estimated_tokens;
        }
        estimated_tokens = apply_retained_detail_candidate(
            retained_tail,
            candidate,
            RetainedDetailReplacementMode::MarkerOnly,
            estimated_tokens,
            false,
        );
    }

    estimated_tokens
}

fn retained_detail_candidates(retained_tail: &[Value]) -> Vec<RetainedDetailCandidate> {
    let mut candidates = Vec::new();
    for (item_index, item) in retained_tail.iter().enumerate() {
        let Some(kind) = item.get("type").and_then(Value::as_str) else {
            continue;
        };
        let mut details = Vec::new();
        match kind {
            "function_call_output"
            | "custom_tool_call_output"
            | "local_shell_call_output"
            | "tool_call_output" => details.push((
                RetainedDetailPath::TopLevel("output"),
                RetainedDetailEncoding::ToolOutput,
            )),
            "tool_result"
                if item.get("content").and_then(Value::as_object).is_some()
                    && item
                        .get("content")
                        .and_then(|content| content.get("content"))
                        .is_some() =>
            {
                details.push((
                    RetainedDetailPath::Nested {
                        parent: "content",
                        child: "content",
                    },
                    RetainedDetailEncoding::ToolOutput,
                ));
            }
            "tool_result" => details.push((
                RetainedDetailPath::TopLevel("content"),
                RetainedDetailEncoding::ToolOutput,
            )),
            "tool_search_output" => {
                if item.get("output").is_some() {
                    details.push((
                        RetainedDetailPath::TopLevel("output"),
                        RetainedDetailEncoding::ToolOutput,
                    ));
                }
                if item.get("tools").is_some() {
                    details.push((
                        RetainedDetailPath::TopLevel("tools"),
                        RetainedDetailEncoding::ToolSearchTools,
                    ));
                }
            }
            _ => {}
        }
        for (path, encoding) in details {
            let Some(original) = path.get(item).cloned() else {
                continue;
            };
            if retained_detail_is_empty(&original) {
                continue;
            }
            candidates.push(RetainedDetailCandidate {
                item_index,
                path,
                encoding,
                estimated_tokens: estimate_json_value_tokens(&original),
                original,
            });
        }
    }
    candidates.sort_by(|left, right| {
        right
            .estimated_tokens
            .cmp(&left.estimated_tokens)
            .then_with(|| left.item_index.cmp(&right.item_index))
    });
    candidates
}

fn retained_detail_is_empty(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(object) => object.is_empty(),
        Value::Bool(_) | Value::Number(_) => false,
    }
}

fn apply_retained_detail_candidate(
    retained_tail: &mut [Value],
    candidate: &RetainedDetailCandidate,
    mode: RetainedDetailReplacementMode,
    estimated_tokens: u64,
    allow_growth: bool,
) -> u64 {
    let Some(item) = retained_tail.get_mut(candidate.item_index) else {
        return estimated_tokens;
    };
    let Some(current) = candidate.path.get(item) else {
        return estimated_tokens;
    };
    let replacement = retained_detail_replacement(candidate, mode);
    let current_tokens = estimate_json_value_tokens(current);
    let replacement_tokens = estimate_json_value_tokens(&replacement);
    if replacement == *current || (!allow_growth && replacement_tokens >= current_tokens) {
        return estimated_tokens;
    }
    if !candidate.path.set(item, replacement) {
        return estimated_tokens;
    }
    estimated_tokens
        .saturating_sub(current_tokens)
        .saturating_add(replacement_tokens)
}

fn retained_detail_replacement(
    candidate: &RetainedDetailCandidate,
    mode: RetainedDetailReplacementMode,
) -> Value {
    let original_text = retained_detail_text(&candidate.original);
    let original_chars = original_text.chars().count();
    let original_tokens = candidate.estimated_tokens;
    let contains_media = retained_detail_contains_media(&candidate.original);
    let marker_only = mode == RetainedDetailReplacementMode::MarkerOnly;

    match candidate.encoding {
        RetainedDetailEncoding::ToolOutput => {
            let structured = !candidate.original.is_string();
            let label = if structured {
                "structured tool output"
            } else {
                "tool output"
            };
            if mode == RetainedDetailReplacementMode::MediaOnly && !contains_media {
                return candidate.original.clone();
            }
            if marker_only || contains_media || mode == RetainedDetailReplacementMode::MediaOnly {
                return Value::String(retained_detail_marker(
                    label,
                    original_tokens,
                    contains_media,
                ));
            }
            if original_chars <= RETAINED_TOOL_DETAIL_PREVIEW_CHARS {
                return candidate.original.clone();
            }
            Value::String(retained_detail_with_middle_removed(
                &original_text,
                RETAINED_TOOL_DETAIL_PREVIEW_CHARS,
                label,
                original_tokens,
                contains_media,
            ))
        }
        RetainedDetailEncoding::ToolSearchTools => {
            let mut replacement = candidate.original.clone();
            if contains_media {
                redact_tool_search_media_descriptions(&mut replacement);
            }
            if mode != RetainedDetailReplacementMode::MediaOnly {
                trim_tool_search_descriptions(&mut replacement, marker_only);
            }
            replacement
        }
    }
}

fn trim_tool_search_descriptions(value: &mut Value, marker_only: bool) {
    match value {
        Value::Array(items) => {
            for item in items {
                trim_tool_search_descriptions(item, marker_only);
            }
        }
        Value::Object(object) => {
            if let Some(Value::String(description)) = object.get_mut("description") {
                let original_tokens = estimate_text_tokens(description);
                let retained_chars = if marker_only {
                    0
                } else {
                    RETAINED_TOOL_DETAIL_PREVIEW_CHARS
                };
                *description = retained_detail_with_middle_removed(
                    description,
                    retained_chars,
                    "tool search description",
                    original_tokens,
                    false,
                );
            }
            // `parameters` / `input_schema` 是动态工具注册协议的一部分，必须原样保留。
            // 只沿嵌套工具列表继续寻找 namespace / function 自身的描述。
            if let Some(tools) = object.get_mut("tools") {
                trim_tool_search_descriptions(tools, marker_only);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

fn redact_tool_search_media_descriptions(value: &mut Value) {
    match value {
        Value::Array(items) => {
            for item in items {
                redact_tool_search_media_descriptions(item);
            }
        }
        Value::Object(object) => {
            if let Some(Value::String(description)) = object.get_mut("description")
                && contains_media_data_url(description)
            {
                let original_tokens = estimate_text_tokens(description);
                *description =
                    retained_detail_marker("tool search description", original_tokens, true);
            }
            // 与普通描述裁剪一致，只遍历动态工具列表；schema 必须保持原样。
            if let Some(tools) = object.get_mut("tools") {
                redact_tool_search_media_descriptions(tools);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

fn retained_detail_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn retained_detail_contains_media(value: &Value) -> bool {
    match value {
        Value::String(text) => contains_media_data_url(text),
        Value::Array(items) => items.iter().any(retained_detail_contains_media),
        Value::Object(object) => {
            object
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| {
                    matches!(
                        kind,
                        "input_image"
                            | "output_image"
                            | "input_audio"
                            | "output_audio"
                            | "input_video"
                            | "output_video"
                    )
                })
                || object.values().any(retained_detail_contains_media)
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => false,
    }
}

fn contains_media_data_url(text: &str) -> bool {
    ["data:image/", "data:audio/", "data:video/"]
        .into_iter()
        .any(|needle| {
            text.as_bytes()
                .windows(needle.len())
                .any(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
        })
}

fn retained_detail_with_middle_removed(
    text: &str,
    retained_chars: usize,
    label: &str,
    original_tokens: u64,
    contains_media: bool,
) -> String {
    let original_chars = text.chars().count();
    let retained_chars = retained_chars.min(original_chars);
    if retained_chars == original_chars {
        return text.to_string();
    }
    let head_chars = retained_chars.div_ceil(2);
    let tail_chars = retained_chars / 2;
    let head = text.chars().take(head_chars).collect::<String>();
    let tail = text
        .chars()
        .rev()
        .take(tail_chars)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<String>();
    let marker = retained_detail_marker(label, original_tokens, contains_media);
    if retained_chars == 0 {
        marker
    } else {
        format!("{head}\n\n{marker}\n\n{tail}")
    }
}

fn retained_detail_marker(label: &str, original_tokens: u64, contains_media: bool) -> String {
    let kind = if contains_media {
        "media"
    } else {
        match label {
            "tool output" => "tool",
            "structured tool output" => "structured",
            "custom tool input" => "input",
            "tool search description" => "tool-desc",
            _ => "content",
        }
    };
    format!("<truncated:{kind};~{original_tokens}t>")
}

fn encode_structured_local_compaction(
    summary: &str,
    retained_tail: Vec<Value>,
) -> Result<(String, LayeredCompactionStats), StructuredCompactionError> {
    let retained_json = serde_json::to_string(&retained_tail)
        .map_err(|error| StructuredCompactionError::Serialize(error.to_string()))?;
    let retained_chars = u32::try_from(retained_json.chars().count()).unwrap_or(u32::MAX);
    let retained_items = u32::try_from(retained_tail.len()).unwrap_or(u32::MAX);
    let payload = StructuredLocalCompactionPayload {
        summary: summary.trim().to_string(),
        retained_tail,
    };
    let payload_json = serde_json::to_string(&payload)
        .map_err(|error| StructuredCompactionError::Serialize(error.to_string()))?;
    let encoded = format!("{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{payload_json}");
    Ok((
        encoded,
        LayeredCompactionStats {
            triggered: true,
            retained_items,
            retained_chars,
        },
    ))
}

/// 当结构化 v3 载荷超过 2 MiB 物理上限时，先将保留尾部 `message` 中的图片 / `data:image/`（及音视频媒体）
/// 替换为合法文本占位，避免仅因一张大图导致整段保留尾部或整次压缩失败。
fn redact_retained_message_media(retained_tail: &mut [Value]) -> bool {
    let mut changed = false;
    for item in retained_tail.iter_mut() {
        let is_message = item
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("message")
            == "message";
        if !is_message {
            continue;
        }
        let text_part_type = if item.get("role").and_then(Value::as_str) == Some("assistant") {
            "output_text"
        } else {
            "input_text"
        };
        let Some(content) = item.get_mut("content") else {
            continue;
        };
        match content {
            Value::String(text) if contains_media_data_url(text) => {
                let tokens = estimate_text_tokens(text);
                *text = retained_detail_marker("message media", tokens, true);
                changed = true;
            }
            Value::Array(parts) => {
                for part in parts.iter_mut() {
                    if let Value::String(text) = part {
                        if contains_media_data_url(text) {
                            let tokens = estimate_text_tokens(text);
                            *text = retained_detail_marker("message media", tokens, true);
                            changed = true;
                        }
                        continue;
                    }
                    let is_image_part = part
                        .get("type")
                        .and_then(Value::as_str)
                        .is_some_and(|kind| {
                            matches!(
                                kind,
                                "input_image"
                                    | "output_image"
                                    | "image_url"
                                    | "image"
                                    | "input_audio"
                                    | "output_audio"
                                    | "input_video"
                                    | "output_video"
                            )
                        });
                    if is_image_part || retained_detail_contains_media(part) {
                        let tokens = estimate_json_value_tokens(part);
                        *part = json!({
                            "type": text_part_type,
                            "text": retained_detail_marker("message media", tokens, true)
                        });
                        changed = true;
                    }
                }
            }
            _ => {}
        }
    }
    changed
}

fn build_structured_local_compaction(
    request_json: &Value,
    summary: &str,
    retain_tokens: u32,
) -> Result<Option<StructuredCompactionBuild>, StructuredCompactionError> {
    let expanded = expand_synthetic_local_compaction_request_for_upstream(request_json);
    let input = expanded
        .get("input")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let control_kind = if is_remote_compaction_v2_request(Some(request_json)) {
        LocalCompactionControlKind::RemoteV2Trigger
    } else {
        LocalCompactionControlKind::LegacyPrompt
    };
    let split = split_local_compaction_input(&input, control_kind);
    if split.retained_tail.is_empty() {
        return Ok(None);
    }
    let retain_tokens = retain_tokens.clamp(MIN_RETAIN_TOKENS, MAX_RETAIN_TOKENS);
    let mut retained_tail = split.retained_tail;
    trim_retained_tail_details_to_target(&mut retained_tail, u64::from(retain_tokens));

    let (mut encoded, mut stats) =
        encode_structured_local_compaction(summary, retained_tail.clone())?;
    if encoded.len() > MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES {
        // 超 2 MiB 时先脱敏保留消息中的图片/媒体重试；仍超限时降级为纯摘要并记诊断日志，绝不把已成功的摘要改写成失败。
        if redact_retained_message_media(&mut retained_tail) {
            (encoded, stats) = encode_structured_local_compaction(summary, retained_tail)?;
        }
        if encoded.len() > MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "layered_compaction.payload_too_large_fallback_summary_only",
                json!({
                    "bytes": encoded.len(),
                    "limitBytes": MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES,
                    "retainedItems": stats.retained_items,
                }),
            );
            return Ok(None);
        }
    }
    Ok(Some(StructuredCompactionBuild { encoded, stats }))
}

/// 将普通摘要响应封装为 synthetic compaction。启用分层压缩时写入 v3 结构化尾部，
/// 未启用时继续写入 v2 纯文本摘要。
pub fn rewrite_remote_compaction_v2_response_with_layered_compaction(
    request_json: &Value,
    response_object: &Value,
    layered_enabled: bool,
    retain_tokens: u32,
) -> Option<RemoteCompactionV2ResponseResult> {
    if !is_remote_compaction_v2_request(Some(request_json)) {
        return None;
    }
    let status = response_object
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if status != "completed" {
        let (code, message) = match status {
            "incomplete" => (
                "remote_compaction_upstream_incomplete",
                "Remote Compaction V2 bridge received an incomplete upstream response.",
            ),
            "failed" => (
                "remote_compaction_upstream_failed",
                "Remote Compaction V2 bridge received a failed upstream response.",
            ),
            _ => (
                "remote_compaction_terminal_response_invalid",
                "Remote Compaction V2 bridge received no valid completed upstream response.",
            ),
        };
        return Some(RemoteCompactionV2ResponseResult {
            response: remote_compaction_v2_failure_response(
                request_json,
                Some(response_object),
                code,
                message,
            ),
            layered: LayeredCompactionStats::default(),
        });
    }
    let Some(summary) = extract_compaction_summary_text(response_object) else {
        return Some(RemoteCompactionV2ResponseResult {
            response: remote_compaction_v2_failure_response(
                request_json,
                Some(response_object),
                "remote_compaction_summary_missing",
                "Remote Compaction V2 bridge received no summary text from the upstream model.",
            ),
            layered: LayeredCompactionStats::default(),
        });
    };
    let (compaction_item, layered) = if layered_enabled {
        match build_structured_local_compaction(request_json, &summary, retain_tokens) {
            Ok(Some(build)) => (
                synthetic_structured_compaction_item(&build.encoded),
                build.stats,
            ),
            Ok(None) => (
                synthetic_remote_compaction_item(&summary),
                LayeredCompactionStats::default(),
            ),
            Err(error) => {
                return Some(RemoteCompactionV2ResponseResult {
                    response: remote_compaction_v2_failure_response(
                        request_json,
                        Some(response_object),
                        error.code(),
                        &error.message(),
                    ),
                    layered: LayeredCompactionStats::default(),
                });
            }
        }
    } else {
        (
            synthetic_remote_compaction_item(&summary),
            LayeredCompactionStats::default(),
        )
    };
    let mut response = response_object.clone();
    let object = response.as_object_mut()?;
    object.insert("status".to_string(), json!("completed"));
    object.insert("output".to_string(), json!([compaction_item]));
    Some(RemoteCompactionV2ResponseResult { response, layered })
}

/// SSE 版本的 Remote Compaction V2 响应改写。
pub fn rewrite_remote_compaction_v2_responses_sse(
    request_json: &Value,
    sse_text: String,
) -> Option<String> {
    rewrite_remote_compaction_v2_responses_sse_with_layered_compaction(
        request_json,
        false,
        DEFAULT_RETAIN_TOKENS,
        sse_text,
    )
    .map(|result| result.sse_text)
}

/// SSE 版本的 V2 synthetic compaction 封装，可选应用分层压缩 tail。
pub fn rewrite_remote_compaction_v2_responses_sse_with_layered_compaction(
    request_json: &Value,
    layered_enabled: bool,
    retain_tokens: u32,
    sse_text: String,
) -> Option<LayeredCompactionResult> {
    if !is_remote_compaction_v2_request(Some(request_json)) {
        return None;
    }
    let normalized_sse = sse_text.replace("\r\n", "\n").replace('\r', "\n");
    let rewritten = match extract_single_remote_compaction_v2_terminal_response(&normalized_sse) {
        Ok(response_object) => rewrite_remote_compaction_v2_response_with_layered_compaction(
            request_json,
            &response_object,
            layered_enabled,
            retain_tokens,
        )
        .expect("Remote Compaction V2 request must always produce a terminal bridge result"),
        Err(error) => RemoteCompactionV2ResponseResult {
            response: remote_compaction_v2_failure_response(
                request_json,
                None,
                error.code(),
                error.message(),
            ),
            layered: LayeredCompactionStats::default(),
        },
    };
    let rewritten_sse =
        if rewritten.response.get("status").and_then(Value::as_str) == Some("completed") {
            build_responses_sse_for_compaction(&rewritten.response)
        } else {
            build_responses_sse_for_remote_compaction_failure(&rewritten.response)
        };
    Some(LayeredCompactionResult {
        sse_text: rewritten_sse,
        triggered: rewritten.layered.triggered,
        retained_items: rewritten.layered.retained_items,
        retained_chars: rewritten.layered.retained_chars,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteCompactionV2SseTerminalError {
    MalformedEvent,
    UpstreamErrorEvent,
    MissingTerminal,
    MultipleTerminals,
    InvalidTerminal,
}

impl RemoteCompactionV2SseTerminalError {
    fn code(self) -> &'static str {
        match self {
            Self::MalformedEvent => "remote_compaction_sse_parse_failed",
            Self::UpstreamErrorEvent => "remote_compaction_upstream_failed",
            Self::MissingTerminal => "remote_compaction_terminal_response_missing",
            Self::MultipleTerminals => "remote_compaction_multiple_terminal_responses",
            Self::InvalidTerminal => "remote_compaction_terminal_response_invalid",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::MalformedEvent => {
                "Remote Compaction V2 bridge received a malformed upstream SSE event."
            }
            Self::UpstreamErrorEvent => {
                "Remote Compaction V2 bridge received an upstream error event."
            }
            Self::MissingTerminal => {
                "Remote Compaction V2 bridge received no terminal upstream response."
            }
            Self::MultipleTerminals => {
                "Remote Compaction V2 bridge received multiple terminal upstream responses."
            }
            Self::InvalidTerminal => {
                "Remote Compaction V2 bridge received an invalid terminal upstream response."
            }
        }
    }
}

fn extract_single_remote_compaction_v2_terminal_response(
    sse_text: &str,
) -> Result<Value, RemoteCompactionV2SseTerminalError> {
    let mut terminal_response = None;
    for block in sse_text.split("\n\n") {
        let data = block
            .lines()
            .filter_map(|line| line.trim().strip_prefix("data:"))
            .map(str::trim)
            .collect::<Vec<_>>()
            .join("\n");
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let event = serde_json::from_str::<Value>(&data)
            .map_err(|_| RemoteCompactionV2SseTerminalError::MalformedEvent)?;
        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if event_type == "error" {
            return Err(RemoteCompactionV2SseTerminalError::UpstreamErrorEvent);
        }
        if !matches!(
            event_type,
            "response.completed" | "response.incomplete" | "response.failed"
        ) {
            continue;
        }
        if terminal_response.is_some() {
            return Err(RemoteCompactionV2SseTerminalError::MultipleTerminals);
        }
        let response = event
            .get("response")
            .filter(|response| response.is_object())
            .cloned()
            .ok_or(RemoteCompactionV2SseTerminalError::InvalidTerminal)?;
        let expected_status = match event_type {
            "response.completed" => "completed",
            "response.incomplete" => "incomplete",
            "response.failed" => "failed",
            _ => unreachable!("terminal event type was already matched"),
        };
        if response.get("status").and_then(Value::as_str) != Some(expected_status) {
            return Err(RemoteCompactionV2SseTerminalError::InvalidTerminal);
        }
        terminal_response = Some(response);
    }
    terminal_response.ok_or(RemoteCompactionV2SseTerminalError::MissingTerminal)
}

fn synthetic_remote_compaction_item(summary: &str) -> Value {
    let summary =
        truncate_utf8_to_byte_limit(summary.trim(), MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES);
    json!({
        "type": "compaction",
        "encrypted_content": format!("{REMOTE_COMPACTION_V2_SYNTHETIC_PREFIX}{summary}")
    })
}

fn synthetic_structured_compaction_item(encoded: &str) -> Value {
    json!({
        "type": "compaction",
        "encrypted_content": encoded
    })
}

fn truncate_utf8_to_byte_limit(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut end = max_bytes;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

/// 为 Remote Compaction V2 降级桥生成规范的失败响应。
///
/// 所有异常终结都必须丢弃普通 message/tool 输出，避免 Codex V2 collector
/// 再次遇到“0 个或多个 compaction item”的不确定状态。
pub fn remote_compaction_v2_failure_response(
    request_json: &Value,
    response_object: Option<&Value>,
    code: &str,
    message: &str,
) -> Value {
    let mut response = response_object
        .filter(|response| response.is_object())
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "id": "resp_compaction",
                "object": "response",
                "created_at": 0,
                "model": request_json
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                "usage": null
            })
        });
    let object = response
        .as_object_mut()
        .expect("remote compaction failure response must be an object");
    object.insert("status".to_string(), json!("failed"));
    object.insert("output".to_string(), json!([]));
    object.remove("incomplete_details");
    object.insert(
        "error".to_string(),
        json!({
            "code": code,
            "message": message
        }),
    );
    response
}

/// 为流式 / WebSocket 降级桥生成只包含 `response.failed` 的规范 SSE。
pub fn remote_compaction_v2_failure_sse(request_json: &Value, code: &str, message: &str) -> String {
    compaction_failure_sse(request_json, None, code, message)
}

/// 为传统分层压缩或 Remote Compaction V2 桥生成规范的失败 SSE。
///
/// `response_object` 存在时保留其响应 ID、模型和 usage；所有普通输出都会被清空。
pub fn compaction_failure_sse(
    request_json: &Value,
    response_object: Option<&Value>,
    code: &str,
    message: &str,
) -> String {
    let response =
        remote_compaction_v2_failure_response(request_json, response_object, code, message);
    build_responses_sse_for_remote_compaction_failure(&response)
}

/// assistant 尾部无法安全续接时返回一个不产生任何新会话内容的 completed 响应。
pub fn local_compaction_wait_for_user_response(request_json: &Value) -> Value {
    json!({
        "id": "resp_elves_wait_user",
        "object": "response",
        "created_at": 0,
        "status": "completed",
        "model": request_json
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        "output": [],
        "usage": {
            "input_tokens": 0,
            "output_tokens": 0,
            "total_tokens": 0,
            "output_tokens_details": {
                "reasoning_tokens": 0
            }
        }
    })
}

/// 流式 / WebSocket 版本的“等待真实 user”响应。
pub fn local_compaction_wait_for_user_sse(request_json: &Value) -> String {
    build_responses_sse_for_empty_completed(&local_compaction_wait_for_user_response(request_json))
}

/// D 校验失败原因。只看响应结构与 `<summary>` 标签，不按任何模型特有文本判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionValidationFailure {
    /// 上游没有返回可解析的终止响应（流中断、格式错误、多个终止事件等）。
    NoTerminalResponse,
    /// 终止状态不是 completed。
    NotCompleted,
    /// output 含工具调用项。
    ToolCallOutput,
    /// assistant 文本中没有完整的 `<summary></summary>`。
    SummaryTagMissing,
    /// `<summary>` 内去空白后为空。
    SummaryEmpty,
}

impl CompactionValidationFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoTerminalResponse => "no_terminal_response",
            Self::NotCompleted => "not_completed",
            Self::ToolCallOutput => "tool_call_output",
            Self::SummaryTagMissing => "summary_tag_missing",
            Self::SummaryEmpty => "summary_empty",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::NoTerminalResponse => "the upstream returned no valid terminal response",
            Self::NotCompleted => "the upstream response did not complete",
            Self::ToolCallOutput => "the upstream response contains tool call output items",
            Self::SummaryTagMissing => "the upstream response has no <summary></summary> block",
            Self::SummaryEmpty => "the <summary> block is empty",
        }
    }
}

/// Responses output 中被视为工具调用的 item 类型。
fn is_tool_call_output_item(item: &Value) -> bool {
    let Some(kind) = item.get("type").and_then(Value::as_str) else {
        return false;
    };
    kind.ends_with("_call")
        || kind.ends_with("_call_output")
        || matches!(
            kind,
            "tool_use"
                | "server_tool_use"
                | "tool_call"
                | "tool_result"
                | "tool_search_output"
                | "mcp_list_tools"
        )
}

fn contains_tool_call_output(value: &Value) -> bool {
    match value {
        Value::Object(object) => {
            is_tool_call_output_item(value) || object.values().any(contains_tool_call_output)
        }
        Value::Array(items) => items.iter().any(contains_tool_call_output),
        _ => false,
    }
}

/// D：校验压缩响应并只取 `<summary>` 内文本。
///
/// 通过条件：completed；无工具调用输出项；assistant 文本中存在 `<summary></summary>` 且去空白后非空。
pub fn validate_compaction_response(
    response_object: &Value,
) -> Result<String, CompactionValidationFailure> {
    if response_object.get("status").and_then(Value::as_str) != Some("completed") {
        return Err(CompactionValidationFailure::NotCompleted);
    }
    let output = response_object
        .get("output")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if output.iter().any(contains_tool_call_output) {
        return Err(CompactionValidationFailure::ToolCallOutput);
    }
    let text = output
        .iter()
        .filter(|item| {
            item.get("type").and_then(Value::as_str) == Some("message")
                && item.get("role").and_then(Value::as_str) == Some("assistant")
        })
        .map(item_text)
        .collect::<Vec<_>>()
        .join("\n");
    let summary =
        extract_summary_block(&text).ok_or(CompactionValidationFailure::SummaryTagMissing)?;
    let summary = summary.trim();
    if summary.is_empty() {
        return Err(CompactionValidationFailure::SummaryEmpty);
    }
    Ok(summary.to_string())
}

/// 取 `<analysis>` 块之外第一个完整 `<summary>` 块，闭合标签后的文本不进入载荷。
/// 使用嵌套 `<summary>`/`</summary>` 深度计数匹配外层闭合标签（配对不足时 `rfind("</summary>")` 兜底），
/// 避免摘要正文中含 HTML `<details><summary>...</summary></details>` 时被提前截断。
fn extract_summary_block(text: &str) -> Option<&str> {
    let mut cursor = 0;
    loop {
        let rest = &text[cursor..];
        let summary_at = rest.find(SUMMARY_OPEN_TAG)?;
        match rest.find(ANALYSIS_OPEN_TAG) {
            Some(analysis_at) if analysis_at < summary_at => {
                let after_analysis = cursor + analysis_at + ANALYSIS_OPEN_TAG.len();
                let close = text[after_analysis..].find(ANALYSIS_CLOSE_TAG)?;
                cursor = after_analysis + close + ANALYSIS_CLOSE_TAG.len();
            }
            _ => {
                let start = cursor + summary_at + SUMMARY_OPEN_TAG.len();
                let mut scan = start;
                let mut depth = 1usize;
                let mut matched_end = None;
                while scan < text.len() {
                    let tail = &text[scan..];
                    let next_open = tail.find(SUMMARY_OPEN_TAG);
                    let next_close = tail.find(SUMMARY_CLOSE_TAG);
                    match (next_open, next_close) {
                        (Some(open_rel), Some(close_rel)) if open_rel < close_rel => {
                            depth += 1;
                            scan += open_rel + SUMMARY_OPEN_TAG.len();
                        }
                        (_, Some(close_rel)) => {
                            depth -= 1;
                            if depth == 0 {
                                matched_end = Some(scan + close_rel);
                                break;
                            }
                            scan += close_rel + SUMMARY_CLOSE_TAG.len();
                        }
                        (_, None) => break,
                    }
                }
                let end = matched_end
                    .or_else(|| text[start..].rfind(SUMMARY_CLOSE_TAG).map(|rel| start + rel))?;
                return Some(&text[start..end]);
            }
        }
    }
}

/// 从完整 Responses SSE 中取唯一的终止响应并做 D 校验。
pub fn validate_compaction_sse(
    sse_text: &str,
) -> (Option<Value>, Result<String, CompactionValidationFailure>) {
    let normalized = sse_text.replace("\r\n", "\n").replace('\r', "\n");
    match extract_single_remote_compaction_v2_terminal_response(&normalized) {
        Ok(response) => {
            let tool_event = normalized.split("\n\n").any(|block| {
                let data = block
                    .lines()
                    .filter_map(|line| line.strip_prefix("data:"))
                    .map(str::trim)
                    .collect::<Vec<_>>()
                    .join("\n");
                serde_json::from_str::<Value>(&data)
                    .ok()
                    .is_some_and(|event| {
                        event.get("item").is_some_and(contains_tool_call_output)
                            || event["type"].as_str().is_some_and(|kind| {
                                kind.starts_with("response.function_call_arguments.")
                                    || kind.starts_with("response.custom_tool_call_input.")
                            })
                    })
            });
            let verdict = if tool_event {
                Err(CompactionValidationFailure::ToolCallOutput)
            } else {
                validate_compaction_response(&response)
            };
            (Some(response), verdict)
        }
        Err(_) => (None, Err(CompactionValidationFailure::NoTerminalResponse)),
    }
}

/// HTTP 与 WebSocket 使用相同的尝试日志；缺失 usage 保持 null，不伪造为零。
pub(crate) fn log_compaction_attempt(
    transport: &str,
    kind: CompactionKind,
    route: CompactionRoute,
    attempt: CompactionAttempt,
    model: &str,
    response: Option<&Value>,
    verdict: &Result<String, CompactionValidationFailure>,
    error_detail: Option<&str>,
) {
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "protocol_proxy.compaction_attempt",
        json!({
            "transport": transport,
            "kind": kind.as_str(),
            "route": route.as_str(),
            "attempt": attempt.number(),
            "model": model,
            "inputTokens": response.and_then(|r| r.pointer("/usage/input_tokens")),
            "cachedTokens": response.and_then(|r| r.pointer("/usage/input_tokens_details/cached_tokens")),
            "outputTokens": response.and_then(|r| r.pointer("/usage/output_tokens")),
            "validation": if verdict.is_ok() { "passed" } else { "failed" },
            "failureReason": verdict.as_ref().err().map(|failure| failure.as_str()),
            "error": error_detail,
        }),
    );
}

/// 压缩执行结果写回 Codex 时使用的载荷形态。
#[derive(Debug, Clone)]
pub struct CompactionPayloadResult {
    /// 成功时为 completed 响应，失败时为 `status: failed` 且 output 为空的响应。
    pub response: Value,
    pub layered: LayeredCompactionStats,
}

/// 校验通过后按现有载荷格式封装：
///
/// - V2：唯一 `compaction` item，补回关闭时为 v2 明文，开启时为 v3 结构化载荷；
/// - legacy：唯一 assistant message，补回关闭时为摘要明文，开启时为 v3 结构化载荷。
pub fn build_compaction_success_response(
    original_request: &Value,
    kind: CompactionKind,
    response_object: &Value,
    options: &CompactionOptions,
) -> CompactionPayloadResult {
    let rollout_reference = verified_rollout_reference(
        original_request,
        &crate::codex_home::default_codex_home_dir(),
    );
    build_compaction_success_response_with_rollout(
        original_request,
        kind,
        response_object,
        options,
        rollout_reference.as_deref(),
    )
}

pub(crate) fn build_compaction_success_response_with_rollout(
    original_request: &Value,
    kind: CompactionKind,
    response_object: &Value,
    options: &CompactionOptions,
    rollout_reference: Option<&std::path::Path>,
) -> CompactionPayloadResult {
    // 格式校验属于代码责任；封装入口本身也不接受未经校验的上游响应。
    let summary = match validate_compaction_response(response_object) {
        Ok(summary) => summary,
        Err(failure) => {
            return CompactionPayloadResult {
                response: compaction_validation_failure_response(
                    original_request,
                    kind,
                    Some(response_object),
                    failure,
                ),
                layered: LayeredCompactionStats::default(),
            };
        }
    };
    let summary = summary.as_str();
    let summary_with_path = rollout_reference.map(|path| {
        format!(
            "{summary}\n\n完整会话记录（相对 CODEX_HOME）：{}",
            path.display()
        )
    });
    let summary = summary_with_path.as_deref().unwrap_or(summary);
    let structured = if options.retain_recent_round {
        match build_structured_local_compaction(original_request, summary, options.retain_tokens) {
            Ok(build) => build,
            Err(error) => {
                return CompactionPayloadResult {
                    response: remote_compaction_v2_failure_response(
                        original_request,
                        Some(response_object),
                        error.code(),
                        &error.message(),
                    ),
                    layered: LayeredCompactionStats::default(),
                };
            }
        }
    } else {
        None
    };
    let (output_item, layered) = match (kind, structured) {
        (CompactionKind::RemoteV2, Some(build)) => (
            synthetic_structured_compaction_item(&build.encoded),
            build.stats,
        ),
        (CompactionKind::RemoteV2, None) => (
            synthetic_remote_compaction_item(summary),
            LayeredCompactionStats::default(),
        ),
        (CompactionKind::Legacy, Some(build)) => (
            compaction_summary_message_item(response_object, &build.encoded),
            build.stats,
        ),
        (CompactionKind::Legacy, None) => (
            compaction_summary_message_item(response_object, summary),
            LayeredCompactionStats::default(),
        ),
    };
    let mut response = response_object.clone();
    if let Some(object) = response.as_object_mut() {
        object.insert("status".to_string(), json!("completed"));
        object.insert("output".to_string(), json!([output_item]));
        object.remove("error");
        object.remove("incomplete_details");
    }
    CompactionPayloadResult { response, layered }
}

/// E：只接受 UUID cache key、真实存在且首行 session_meta.id 匹配的唯一 rollout。
/// 不按时间猜路径，不使用 archived_sessions，也不读取会话正文。
/// 返回值始终相对 CODEX_HOME，不能把本机绝对路径写进后续上游上下文。
pub(crate) fn verified_rollout_reference(
    request: &Value,
    codex_home: &std::path::Path,
) -> Option<std::path::PathBuf> {
    use std::io::{BufRead, BufReader, Read};
    let key = request.get("prompt_cache_key")?.as_str()?;
    uuid::Uuid::parse_str(key).ok()?;
    let sessions = codex_home.join("sessions");
    let root = sessions.canonicalize().ok()?;
    let suffix = format!("-{key}.jsonl");
    let mut directories = vec![(sessions, 0)];
    let mut matches = Vec::new();
    while let Some((directory, depth)) = directories.pop() {
        let Ok(entries) = std::fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() && depth < 3 {
                directories.push((entry.path(), depth + 1));
            } else if kind.is_file() {
                let name = entry.file_name();
                let Some(name) = name.to_str() else {
                    continue;
                };
                if name.starts_with("rollout-") && name.ends_with(&suffix) {
                    let Ok(path) = entry.path().canonicalize() else {
                        continue;
                    };
                    if !path.starts_with(&root) {
                        continue;
                    }
                    let Ok(file) = std::fs::File::open(&path) else {
                        continue;
                    };
                    let mut line = String::new();
                    if BufReader::new(file.take(256 * 1024))
                        .read_line(&mut line)
                        .is_err()
                    {
                        continue;
                    }
                    let Ok(meta) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if meta["type"] == "session_meta"
                        && meta.pointer("/payload/id").and_then(Value::as_str) == Some(key)
                    {
                        if let Ok(rel) = path.strip_prefix(&root) {
                            matches.push(std::path::PathBuf::from("sessions").join(rel));
                        }
                    }
                }
            }
        }
    }
    (matches.len() == 1).then(|| matches.remove(0))
}

/// D 两次尝试均失败时返回给 Codex 的失败响应（output 为空，不含任何摘要或工具调用）。
pub fn compaction_validation_failure_response(
    original_request: &Value,
    kind: CompactionKind,
    response_object: Option<&Value>,
    failure: CompactionValidationFailure,
) -> Value {
    let (code_prefix, label) = match kind {
        CompactionKind::Legacy => ("layered_compaction", "Context compaction"),
        CompactionKind::RemoteV2 => ("remote_compaction", "Remote Compaction V2 bridge"),
    };
    remote_compaction_v2_failure_response(
        original_request,
        response_object,
        &format!("{code_prefix}_{}", failure.as_str()),
        &format!(
            "{label} failed after {} attempts: {}.",
            CompactionAttempt::ALL.len(),
            failure.message()
        ),
    )
}

/// 把压缩结果（成功或失败）转成完整 Responses SSE。
pub fn compaction_payload_sse(kind: CompactionKind, response: &Value) -> String {
    if response.get("status").and_then(Value::as_str) != Some("completed") {
        return build_responses_sse_for_remote_compaction_failure(response);
    }
    match kind {
        CompactionKind::RemoteV2 => build_responses_sse_for_compaction(response),
        CompactionKind::Legacy => {
            let text = extract_message_text(response).unwrap_or_default();
            build_responses_sse_for_message(response, &text)
        }
    }
}

fn compaction_summary_message_item(response_object: &Value, text: &str) -> Value {
    let response_id = response_object
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("resp_compaction");
    let item_id = existing_message_item_id(response_object)
        .and_then(|id| crate::protocol_proxy::normalize_responses_message_item_id(&id))
        .unwrap_or_else(|| crate::protocol_proxy::response_message_item_id(response_id));
    json!({
        "id": item_id,
        "type": "message",
        "status": "completed",
        "role": "assistant",
        "content": [{ "type": "output_text", "text": text, "annotations": [] }]
    })
}

/// 分层压缩结果。
#[derive(Debug, Clone)]
pub struct LayeredCompactionResult {
    /// 最终回注给 Codex 的 Responses SSE 文本。
    pub sse_text: String,
    /// 是否成功写入保留尾部；失败时为 false，但 sse_text 仍须透传失败结果。
    pub triggered: bool,
    /// 实际保留的原始记录条数。
    pub retained_items: u32,
    /// 实际保留的原始记录字符数（用于诊断）。
    pub retained_chars: u32,
}

impl LayeredCompactionResult {
    fn unchanged(sse_text: String) -> Self {
        Self {
            sse_text,
            triggered: false,
            retained_items: 0,
            retained_chars: 0,
        }
    }
}

/// 判断请求是否是 Codex 的上下文压缩请求：`input` 最后一项是 user 消息，
/// 且其文本以固定压缩指令前缀开头。
pub fn is_compaction_request(request_json: Option<&Value>) -> bool {
    let Some(request) = request_json else {
        return false;
    };
    let Some(input) = request.get("input").and_then(Value::as_array) else {
        return false;
    };
    let Some(last) = input.last() else {
        return false;
    };
    if last.get("role").and_then(Value::as_str) != Some("user") {
        return false;
    }
    item_text(last)
        .trim_start()
        .starts_with(COMPACTION_PROMPT_PREFIX)
}

/// 若请求是 Codex 压缩请求且配置了自定义压缩提示词，将 `input` 最后一项（压缩指令）的文本
/// 替换为自定义内容，保持其余结构（type/role/content 数组形态）不变。
///
/// - 非压缩请求、自定义提示词为空、或无法定位最后一项时原样返回（继续使用 Codex 默认提示词）。
pub fn apply_custom_compaction_prompt(request_json: &Value, custom_prompt: &str) -> Value {
    let custom_prompt = custom_prompt.trim();
    if custom_prompt.is_empty() || !is_compaction_request(Some(request_json)) {
        return request_json.clone();
    }
    let mut updated = request_json.clone();
    let Some(input) = updated
        .as_object_mut()
        .and_then(|object| object.get_mut("input"))
        .and_then(Value::as_array_mut)
    else {
        return request_json.clone();
    };
    let Some(last) = input.last_mut() else {
        return request_json.clone();
    };
    replace_message_text(last, custom_prompt);
    updated
}

/// 为传统上下文压缩准备只生成摘要文本的上游请求。
///
/// 请求身份仍由调用方保存的原始请求判断；转发副本会先摘除 assistant 指代锚点开始的
/// 原始尾部，再使用有效项目提示词；所有模型保留工具定义。
pub fn prepare_legacy_layered_compaction_request(
    request_json: &Value,
    prompt_override: &str,
) -> Value {
    prepare_legacy_layered_compaction_request_with_options(request_json, prompt_override, true)
}

/// 关闭最近一轮补回时只替换压缩提示词，不从摘要请求里摘除原始尾部。
pub fn prepare_legacy_layered_compaction_request_with_options(
    request_json: &Value,
    prompt_override: &str,
    retain_recent_round: bool,
) -> Value {
    if !is_compaction_request(Some(request_json)) {
        return request_json.clone();
    }
    prepare_compaction_attempt_request(
        request_json,
        CompactionKind::Legacy,
        CompactionRoute::CacheReuse,
        &CompactionOptions {
            user_prompt: prompt_override.to_string(),
            retain_recent_round,
            ..Default::default()
        },
        CompactionAttempt::First,
    )
}

/// 判断请求是否属于任一种上下文压缩（传统压缩或 Remote Compaction V2）。
pub fn is_any_compaction_request(request_json: &Value) -> bool {
    is_compaction_request(Some(request_json)) || is_remote_compaction_v2_request(Some(request_json))
}

pub const DEFAULT_COMPACTION_OUTPUT_RESERVE_TOKENS: u64 = 8_192;

/// 独立压缩模型的保守输入 token 估算，仅用于诊断。
pub fn estimate_compaction_request_tokens(request_json: &Value) -> u64 {
    let weighted = estimate_json_value_tokens(request_json);
    let serialized = serde_json::to_vec(request_json)
        .map(|bytes| (bytes.len() as u64).div_ceil(3))
        .unwrap_or(0);
    weighted.max(serialized)
}

/// 为压缩摘要输出预留上下文空间。
pub fn compaction_output_reserve_tokens(request_json: &Value) -> u64 {
    ["max_output_tokens", "max_tokens", "max_completion_tokens"]
        .into_iter()
        .filter_map(|key| request_json.get(key).and_then(Value::as_u64))
        .max()
        .unwrap_or(0)
        .max(DEFAULT_COMPACTION_OUTPUT_RESERVE_TOKENS)
}

/// 独立模型生成的压缩响应必须对下游恢复为会话原模型。
pub fn restore_response_model(response: &mut Value, original_model: &str) {
    let original_model = original_model.trim();
    if original_model.is_empty() {
        return;
    }
    if let Some(object) = response.as_object_mut()
        && object.contains_key("model")
    {
        object.insert("model".to_string(), json!(original_model));
    }
}

fn estimate_json_value_tokens(value: &Value) -> u64 {
    match value {
        Value::Null => 1,
        Value::Bool(_) | Value::Number(_) => 1,
        Value::String(text) => estimate_text_tokens(text),
        Value::Array(items) => estimate_json_array_tokens(items),
        Value::Object(object) => object.iter().fold(2_u64, |total, (key, value)| {
            total
                .saturating_add(estimate_text_tokens(key))
                .saturating_add(estimate_json_value_tokens(value))
                .saturating_add(2)
        }),
    }
}

fn estimate_json_array_tokens(items: &[Value]) -> u64 {
    items.iter().fold(2_u64, |total, item| {
        total
            .saturating_add(estimate_json_value_tokens(item))
            .saturating_add(1)
    })
}

fn estimate_text_tokens(text: &str) -> u64 {
    let mut tokens = 0_u64;
    let mut ascii_word_len = 0_u64;
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            ascii_word_len += 1;
            continue;
        }
        if ascii_word_len > 0 {
            tokens = tokens.saturating_add(ascii_word_len.div_ceil(4));
            ascii_word_len = 0;
        }
        if !ch.is_whitespace() {
            tokens = tokens.saturating_add(1);
        }
    }
    if ascii_word_len > 0 {
        tokens = tokens.saturating_add(ascii_word_len.div_ceil(4));
    }
    tokens
}

/// 判断 completed Responses 对象是否包含传统压缩可用的 assistant 摘要文本。
pub fn has_completed_compaction_summary(response_object: &Value) -> bool {
    validate_compaction_response(response_object).is_ok()
}

/// 将 message item 的文本内容整体替换为 `text`，兼容字符串 content 与
/// content 数组两种形态：数组形态只保留第一个文本块并替换其 `text`，其余块丢弃
/// （压缩指令本身只有单一文本块，不存在多块情况）。
fn replace_message_text(item: &mut Value, text: &str) {
    let Some(object) = item.as_object_mut() else {
        return;
    };
    match object.get("content") {
        Some(Value::Array(parts)) if !parts.is_empty() => {
            let kind = parts[0]
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("input_text")
                .to_string();
            object.insert(
                "content".to_string(),
                json!([{ "type": kind, "text": text }]),
            );
        }
        _ => {
            object.insert("content".to_string(), json!(text));
        }
    }
}

/// 在传统压缩响应 SSE 上应用结构化本地压缩：把上游摘要与原始保留尾部编码为 v3 载荷。
///
/// - `enabled` 为 false、非压缩请求、或无法解析终止响应时，原样返回。
/// - completed 响应缺少有效摘要时返回失败，避免丢失未发往摘要模型的保留尾部。
/// - 原始尾部超出配置目标时裁剪工具输出 / 动态工具描述，保留消息、item、调用参数和调用配对结构。
/// - 不可裁剪的用户 / assistant 原文和调用参数仍可软超目标；只有结构化载荷超过物理上限才失败。
pub fn apply_layered_compaction_to_responses_sse(
    request_json: &Value,
    enabled: bool,
    retain_tokens: u32,
    sse_text: String,
) -> LayeredCompactionResult {
    if !enabled || !is_compaction_request(Some(request_json)) {
        return LayeredCompactionResult::unchanged(sse_text);
    }
    let Some(response_object) =
        crate::protocol_proxy::extract_terminal_response_object(&sse_text)
    else {
        return LayeredCompactionResult::unchanged(sse_text);
    };
    // 只在终止状态为 completed 时改写；incomplete/failed 保持原样。
    if response_object.get("status").and_then(Value::as_str) != Some("completed") {
        return LayeredCompactionResult::unchanged(sse_text);
    }
    let Some(summary) = extract_compaction_summary_text(&response_object) else {
        return LayeredCompactionResult::unchanged(compaction_failure_sse(
            request_json,
            Some(&response_object),
            "layered_compaction_summary_missing",
            "Layered compaction received no summary text from the upstream model.",
        ));
    };

    match build_structured_local_compaction(request_json, &summary, retain_tokens) {
        Ok(Some(build)) => LayeredCompactionResult {
            sse_text: build_responses_sse_for_message(&response_object, &build.encoded),
            triggered: true,
            retained_items: build.stats.retained_items,
            retained_chars: build.stats.retained_chars,
        },
        Ok(None) => LayeredCompactionResult::unchanged(sse_text),
        Err(error) => LayeredCompactionResult {
            sse_text: compaction_failure_sse(
                request_json,
                Some(&response_object),
                error.code(),
                &error.message(),
            ),
            triggered: false,
            retained_items: 0,
            retained_chars: 0,
        },
    }
}

/// 保留 token 预算的下限 / 上限 / 默认值。
pub const MIN_RETAIN_TOKENS: u32 = 20_000;
pub const MAX_RETAIN_TOKENS: u32 = 64_000;
pub const DEFAULT_RETAIN_TOKENS: u32 = 20_000;

/// 提取 message item 的文本（支持字符串 content 与 content 数组）。
fn item_text(item: &Value) -> String {
    match item.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => {
            let mut text = String::new();
            for part in parts {
                if let Some(part_text) = part.get("text").and_then(Value::as_str) {
                    text.push_str(part_text);
                } else if let Some(part_text) = part.as_str() {
                    text.push_str(part_text);
                }
            }
            text
        }
        _ => String::new(),
    }
}

/// 以终止响应对象为骨架，重建一条只含单个 assistant message 的完整 Responses SSE。
fn build_responses_sse_for_message(response_object: &Value, message_text: &str) -> String {
    let response_id = response_object
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("resp_compaction")
        .to_string();
    let created_at = response_object
        .get("created_at")
        .cloned()
        .unwrap_or_else(|| json!(0));
    let model = response_object
        .get("model")
        .cloned()
        .unwrap_or_else(|| json!(""));
    let usage = response_object
        .get("usage")
        .cloned()
        .unwrap_or_else(|| json!(null));
    // 复用合法的 message item id；旧格式先规范化，否则从 response id 独立派生。
    let item_id = existing_message_item_id(response_object)
        .and_then(|id| crate::protocol_proxy::normalize_responses_message_item_id(&id))
        .unwrap_or_else(|| crate::protocol_proxy::response_message_item_id(&response_id));

    let mut sequence = 0u64;
    let mut output = String::new();

    let base_response = |status: &str, output_items: Value| {
        json!({
            "id": response_id,
            "object": "response",
            "created_at": created_at,
            "status": status,
            "model": model,
            "output": output_items,
            "usage": usage
        })
    };

    push_event(
        &mut output,
        "response.created",
        json!({ "type": "response.created", "response": base_response("in_progress", json!([])) }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.in_progress",
        json!({ "type": "response.in_progress", "response": base_response("in_progress", json!([])) }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.output_item.added",
        json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {
                "id": item_id,
                "type": "message",
                "status": "in_progress",
                "role": "assistant",
                "content": []
            }
        }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.content_part.added",
        json!({
            "type": "response.content_part.added",
            "item_id": item_id,
            "output_index": 0,
            "content_index": 0,
            "part": { "type": "output_text", "text": "", "annotations": [] }
        }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.output_text.delta",
        json!({
            "type": "response.output_text.delta",
            "item_id": item_id,
            "output_index": 0,
            "content_index": 0,
            "delta": message_text
        }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.output_text.done",
        json!({
            "type": "response.output_text.done",
            "item_id": item_id,
            "output_index": 0,
            "content_index": 0,
            "text": message_text
        }),
        &mut sequence,
    );
    let done_part = json!({ "type": "output_text", "text": message_text, "annotations": [] });
    push_event(
        &mut output,
        "response.content_part.done",
        json!({
            "type": "response.content_part.done",
            "item_id": item_id,
            "output_index": 0,
            "content_index": 0,
            "part": done_part
        }),
        &mut sequence,
    );
    let message_item = json!({
        "id": item_id,
        "type": "message",
        "status": "completed",
        "role": "assistant",
        "content": [{ "type": "output_text", "text": message_text, "annotations": [] }]
    });
    push_event(
        &mut output,
        "response.output_item.done",
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": message_item
        }),
        &mut sequence,
    );
    // response.completed：以原终止响应为骨架，替换 output/status，保留 instructions/tools 等字段。
    let mut completed = response_object.clone();
    if let Some(object) = completed.as_object_mut() {
        object.insert("status".to_string(), json!("completed"));
        object.insert("output".to_string(), json!([message_item]));
    }
    push_event(
        &mut output,
        "response.completed",
        json!({ "type": "response.completed", "response": completed }),
        &mut sequence,
    );
    output.push_str("data: [DONE]\n\n");
    output
}

/// 以终止响应对象为骨架，重建只含单个 `compaction` item 的完整 Responses SSE。
fn build_responses_sse_for_compaction(response_object: &Value) -> String {
    let response_id = response_object
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("resp_compaction")
        .to_string();
    let created_at = response_object
        .get("created_at")
        .cloned()
        .unwrap_or_else(|| json!(0));
    let model = response_object
        .get("model")
        .cloned()
        .unwrap_or_else(|| json!(""));
    let usage = response_object
        .get("usage")
        .cloned()
        .unwrap_or_else(|| json!(null));
    let compaction_item = response_object
        .get("output")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .cloned()
        .unwrap_or_else(|| synthetic_remote_compaction_item(""));

    let mut sequence = 0u64;
    let mut output = String::new();
    let base_response = |status: &str, output_items: Value| {
        json!({
            "id": response_id,
            "object": "response",
            "created_at": created_at,
            "status": status,
            "model": model,
            "output": output_items,
            "usage": usage
        })
    };

    push_event(
        &mut output,
        "response.created",
        json!({ "type": "response.created", "response": base_response("in_progress", json!([])) }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.in_progress",
        json!({ "type": "response.in_progress", "response": base_response("in_progress", json!([])) }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.output_item.added",
        json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": compaction_item
        }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.output_item.done",
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": compaction_item
        }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.completed",
        json!({ "type": "response.completed", "response": response_object }),
        &mut sequence,
    );
    output.push_str("data: [DONE]\n\n");
    output
}

fn build_responses_sse_for_empty_completed(response_object: &Value) -> String {
    let mut sequence = 0u64;
    let mut output = String::new();
    let mut created = response_object.clone();
    if let Some(object) = created.as_object_mut() {
        object.insert("status".to_string(), json!("in_progress"));
        object.insert("output".to_string(), json!([]));
    }
    push_event(
        &mut output,
        "response.created",
        json!({ "type": "response.created", "response": created.clone() }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.in_progress",
        json!({ "type": "response.in_progress", "response": created }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.completed",
        json!({ "type": "response.completed", "response": response_object }),
        &mut sequence,
    );
    output.push_str("data: [DONE]\n\n");
    output
}

fn build_responses_sse_for_remote_compaction_failure(response_object: &Value) -> String {
    let response_id = response_object
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("resp_compaction")
        .to_string();
    let created_at = response_object
        .get("created_at")
        .cloned()
        .unwrap_or_else(|| json!(0));
    let model = response_object
        .get("model")
        .cloned()
        .unwrap_or_else(|| json!(""));
    let usage = response_object
        .get("usage")
        .cloned()
        .unwrap_or_else(|| json!(null));
    let mut sequence = 0u64;
    let mut output = String::new();
    let base_response = |status: &str| {
        json!({
            "id": response_id,
            "object": "response",
            "created_at": created_at,
            "status": status,
            "model": model,
            "output": [],
            "usage": usage
        })
    };

    push_event(
        &mut output,
        "response.created",
        json!({ "type": "response.created", "response": base_response("in_progress") }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.in_progress",
        json!({ "type": "response.in_progress", "response": base_response("in_progress") }),
        &mut sequence,
    );
    push_event(
        &mut output,
        "response.failed",
        json!({ "type": "response.failed", "response": response_object }),
        &mut sequence,
    );
    output.push_str("data: [DONE]\n\n");
    output
}

fn existing_message_item_id(response_object: &Value) -> Option<String> {
    let output = response_object.get("output")?.as_array()?;
    for item in output {
        if item.get("type").and_then(Value::as_str) == Some("message") {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                return Some(id.to_string());
            }
        }
    }
    None
}

/// 从终止响应对象中提取 assistant message 的纯文本。
fn extract_message_text(response_object: &Value) -> Option<String> {
    let output = response_object.get("output")?.as_array()?;
    for item in output {
        if item.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let mut text = String::new();
        if let Some(parts) = item.get("content").and_then(Value::as_array) {
            for part in parts {
                match part.get("type").and_then(Value::as_str) {
                    Some("output_text") | Some("text") | None => {
                        if let Some(part_text) = part.get("text").and_then(Value::as_str) {
                            text.push_str(part_text);
                        }
                    }
                    _ => {}
                }
            }
        } else if let Some(direct) = item.get("content").and_then(Value::as_str) {
            text.push_str(direct);
        }
        if !text.is_empty() {
            return Some(text);
        }
    }
    None
}

/// 写入一个带 `sequence_number` 的 SSE 事件。
fn push_event(output: &mut String, event: &str, mut data: Value, sequence: &mut u64) {
    if let Some(object) = data.as_object_mut() {
        object
            .entry("sequence_number".to_string())
            .or_insert_with(|| json!(*sequence));
        *sequence += 1;
    }
    output.push_str("event: ");
    output.push_str(event);
    output.push_str("\ndata: ");
    output.push_str(&serde_json::to_string(&data).unwrap_or_default());
    output.push_str("\n\n");
}

#[cfg(test)]
mod tests;
