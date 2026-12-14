//! 本机 Codex 实例模型目录读写与账号元数据辅助函数。
//!
//! 本地协议代理已解耦为纯 HTTP/WS 网关，不再读写 `~/.codex/config.toml` 或 `auth.json`；
//! 本模块仅保留供 `elves-harness` 本机会话实例独立 API 设置页使用的 7 个模型目录与账号读取接口。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::Context;
use serde_json::{Map, Value, json};
use toml_edit::{DocumentMut, Item};

mod codex_builtin_catalog;

pub const INSTANCE_MODEL_CATALOG_FILENAME: &str = "elves-model-catalog.json";
const PACKAGED_CATALOG_FALLBACK_MODEL_SLUG: &str = "gpt-5.5";
const GENERATED_CATALOG_FALLBACK_BASE_INSTRUCTIONS: &str = "You are Codex, a coding agent. You and the user share one workspace, and your job is to collaborate with them until their goal is genuinely handled.";
const MULTI_AGENT_V2_FEATURE_KEY: &str = "multi_agent_v2";
const MULTI_AGENT_V2_ENABLED_KEY: &str = "enabled";

static PACKAGED_MODEL_CATALOG: OnceLock<Option<Value>> = OnceLock::new();

/// 本机会话实例独立 API 设置页中的单条模型配置（实际请求模型、菜单显示名、上下文窗口）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstanceApiModelSpec {
    pub request_model: String,
    pub alias: String,
    pub context_window: u64,
}

/// 读取 Codex Home 中 `auth.json` 的 ChatGPT 登录邮箱与订阅计划标签（仅 ChatGPT 登录态有效）。
pub fn chatgpt_account_identity_from_home(home: &Path) -> Option<(Option<String>, Option<String>)> {
    let contents = std::fs::read_to_string(home.join("auth.json")).ok()?;
    let value = serde_json::from_str::<Value>(&contents).ok()?;
    let is_chatgpt = value
        .get("auth_mode")
        .and_then(Value::as_str)
        .map(|mode| mode.eq_ignore_ascii_case("chatgpt"))
        .unwrap_or(false);
    let tokens = value.get("tokens")?;
    if !is_chatgpt || !tokens_have_login_secret(tokens) {
        return None;
    }
    let email = extract_from_auth_tokens(tokens, account_label_from_jwt);
    let plan = extract_from_auth_tokens(tokens, account_plan_from_jwt);
    Some((email, plan))
}

/// 从 Codex 模型目录条目读取上下文窗口（优先正整数 `context_window`，否则回退正整数 `max_context_window`）。
pub fn catalog_entry_context_window(entry: &Value) -> Option<u64> {
    entry
        .get("context_window")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
        .or_else(|| {
            entry
                .get("max_context_window")
                .and_then(Value::as_u64)
                .filter(|value| *value > 0)
        })
}

/// 从 Codex Home 当前引用的模型目录文件读取已有模型列表，便于 API 设置页回显。
pub fn read_instance_model_catalog_specs(
    home: &Path,
    config_text: &str,
) -> Vec<InstanceApiModelSpec> {
    let mut candidates = Vec::new();
    if let Some(catalog_path) = root_key_string(config_text, "model_catalog_json")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        let path = PathBuf::from(&catalog_path);
        candidates.push(if path.is_absolute() {
            path
        } else {
            home.join(path)
        });
    }
    let generated = home.join(INSTANCE_MODEL_CATALOG_FILENAME);
    if !candidates.iter().any(|item| item == &generated) {
        candidates.push(generated);
    }
    for path in candidates {
        let Ok(contents) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&contents) else {
            continue;
        };
        let Some(models) = parsed.get("models").and_then(Value::as_array) else {
            continue;
        };
        let mut specs = Vec::new();
        let mut seen = HashSet::new();
        for entry in models {
            let slug = entry
                .get("slug")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let Some(slug) = slug else {
                continue;
            };
            if !seen.insert(slug.to_string()) {
                continue;
            }
            let display_name = entry
                .get("display_name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default();
            let alias = if display_name.is_empty() || display_name == slug {
                String::new()
            } else {
                display_name.to_string()
            };
            let context_window = catalog_entry_context_window(entry)
                .or_else(|| crate::model_capabilities::known_model_context_window(slug))
                .unwrap_or(1_000_000);
            specs.push(InstanceApiModelSpec {
                request_model: slug.to_string(),
                alias,
                context_window,
            });
        }
        if !specs.is_empty() {
            return specs;
        }
    }
    Vec::new()
}

/// 将本机实例 API 设置页的模型列表生成为 Codex 所需的 `elves-model-catalog.json`。
/// 保留 `slug` 为实际请求模型，将非空菜单显示名写入 `display_name`。
pub fn write_instance_model_catalog_to_home(
    home: &Path,
    config_text: &str,
    models: &[InstanceApiModelSpec],
    prefer_websockets: bool,
) -> anyhow::Result<&'static str> {
    let codex_catalog = codex_builtin_catalog::load_cached_catalog(home);
    let reasoning_effort = catalog_reasoning_effort(config_text);
    let multi_agent_v2_enabled = config_multi_agent_v2_enabled(config_text);
    let mut entries = Vec::with_capacity(models.len());

    for (index, spec) in models.iter().enumerate() {
        let model = spec.request_model.trim();
        if model.is_empty() {
            continue;
        }
        let alias = spec.alias.trim();
        let display_name = if alias.is_empty() { model } else { alias };
        let packaged_model = packaged_model_catalog_entry(model);
        let (model_base_instructions, model_messages) =
            generated_catalog_prompt_fields(model, codex_catalog.as_ref(), packaged_model.as_ref());
        let fast_capability = fast_service_tier_capability(model);
        let protocol = crate::settings::RelayProtocol::Responses;
        let supported_reasoning_levels =
            crate::protocol_proxy::supported_reasoning_efforts_for_model(model, protocol);
        let default_reasoning_level =
            catalog_default_reasoning_effort(model, &reasoning_effort, &supported_reasoning_levels);
        let context_window = if spec.context_window > 0 {
            spec.context_window
        } else {
            crate::model_capabilities::known_model_context_window(model).unwrap_or(1_000_000)
        };

        let mut entry = Map::new();
        let normalized_model = model.rsplit('/').next().unwrap_or(model);
        let source_model = codex_catalog
            .as_ref()
            .and_then(|catalog| model_catalog_entry(catalog, model))
            .filter(|source| model_entry_matches_slug(source, normalized_model))
            .or_else(|| {
                packaged_model
                    .as_ref()
                    .filter(|source| model_entry_matches_slug(source, normalized_model))
            });
        if let Some(source) = source_model {
            for key in [
                "shell_type",
                "apply_patch_tool_type",
                "web_search_tool_type",
                "default_verbosity",
                "effective_context_window_percent",
                "experimental_supported_tools",
                "input_modalities",
                "support_verbosity",
                "supports_image_detail_original",
                "supports_parallel_tool_calls",
                "supports_reasoning_summaries",
                "supports_search_tool",
                "default_reasoning_summary",
                "truncation_policy",
            ] {
                if let Some(value) = source.get(key) {
                    entry.insert(key.to_string(), value.clone());
                }
            }
        }
        entry.insert("slug".to_string(), json!(model));
        entry.insert("display_name".to_string(), json!(display_name));
        entry.insert("description".to_string(), json!(model));
        entry.insert("priority".to_string(), json!(1000 + index as u64));
        entry.insert("visibility".to_string(), json!("list"));
        entry.insert("supported_in_api".to_string(), json!(true));
        entry.insert("prefer_websockets".to_string(), json!(prefer_websockets));
        entry.insert(
            "base_instructions".to_string(),
            json!(model_base_instructions),
        );
        entry.insert("model_messages".to_string(), model_messages);
        entry
            .entry("shell_type")
            .or_insert_with(|| json!("shell_command"));
        entry
            .entry("apply_patch_tool_type")
            .or_insert_with(|| json!("freeform"));
        entry
            .entry("web_search_tool_type")
            .or_insert_with(|| json!("text_and_image"));
        entry.insert(
            "additional_speed_tiers".to_string(),
            fast_capability
                .as_ref()
                .map(|(_, speed)| speed.clone())
                .unwrap_or_else(|| json!([])),
        );
        entry.insert("availability_nux".to_string(), Value::Null);
        entry
            .entry("default_verbosity")
            .or_insert_with(|| json!("low"));
        entry
            .entry("effective_context_window_percent")
            .or_insert_with(|| json!(95));
        entry
            .entry("experimental_supported_tools")
            .or_insert_with(|| json!([]));
        entry
            .entry("input_modalities")
            .or_insert_with(|| json!(["text", "image"]));
        entry.insert(
            "service_tiers".to_string(),
            fast_capability
                .as_ref()
                .map(|(tiers, _)| tiers.clone())
                .unwrap_or_else(|| json!([])),
        );
        entry
            .entry("support_verbosity")
            .or_insert_with(|| json!(true));
        entry
            .entry("supports_image_detail_original")
            .or_insert_with(|| json!(true));
        entry
            .entry("supports_parallel_tool_calls")
            .or_insert_with(|| json!(true));
        if multi_agent_v2_enabled {
            entry.insert("multi_agent_version".to_string(), json!("v2"));
        }
        entry
            .entry("supports_reasoning_summaries")
            .or_insert_with(|| json!(true));
        entry
            .entry("supports_search_tool")
            .or_insert_with(|| json!(true));
        entry
            .entry("default_reasoning_summary")
            .or_insert_with(|| json!("none"));
        entry
            .entry("truncation_policy")
            .or_insert_with(|| json!({ "mode": "tokens", "limit": 10000 }));
        entry.insert("upgrade".to_string(), Value::Null);
        entry.insert("use_responses_lite".to_string(), json!(false));
        entry.insert(
            "default_reasoning_level".to_string(),
            json!(default_reasoning_level),
        );
        entry.insert(
            "supported_reasoning_levels".to_string(),
            json!(
                supported_reasoning_levels
                    .iter()
                    .map(|effort| json!({
                        "effort": effort,
                        "description": reasoning_effort_description(effort)
                    }))
                    .collect::<Vec<_>>()
            ),
        );
        entry.insert("context_window".to_string(), json!(context_window));
        entry.insert("max_context_window".to_string(), json!(context_window));

        entries.push(Value::Object(entry));
    }

    let catalog = json!({ "models": entries });
    write_generated_model_catalog_if_changed(home, &catalog)?;
    Ok(INSTANCE_MODEL_CATALOG_FILENAME)
}

/// 同步 Codex Home 中由 Elves 管理的模型目录里的 `prefer_websockets` 字段，不改写用户自定义外部目录。
pub fn sync_instance_model_catalog_websockets_in_home(
    home: &Path,
    enabled: bool,
) -> anyhow::Result<bool> {
    let live_config = read_optional_text(&home.join("config.toml"))?;
    if root_key_string(&live_config, "model_catalog_json").as_deref()
        != Some(INSTANCE_MODEL_CATALOG_FILENAME)
    {
        return Ok(false);
    }
    let path = home.join(INSTANCE_MODEL_CATALOG_FILENAME);
    let contents = match std::fs::read_to_string(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    let mut catalog: Value = serde_json::from_str(&contents).context("读取 Elves 模型目录失败")?;
    let Some(models) = catalog.get_mut("models").and_then(Value::as_array_mut) else {
        return Ok(false);
    };
    let mut changed = false;
    for model in models {
        let Some(entry) = model.as_object_mut() else {
            continue;
        };
        if entry.get("prefer_websockets").and_then(Value::as_bool) == Some(enabled) {
            continue;
        }
        entry.insert("prefer_websockets".to_string(), json!(enabled));
        changed = true;
    }
    if !changed {
        return Ok(false);
    }
    let bytes = serde_json::to_vec_pretty(&catalog)?;
    crate::settings::atomic_write(&path, &bytes).context("同步模型目录 WebSocket 偏好失败")?;
    Ok(true)
}

/// 提供本机 API 设置页「实际请求模型」组合框的常用候选模型与默认上下文窗口。
pub fn default_api_model_choices(backend: &str) -> Vec<(String, u64)> {
    const CODEX_CHOICES: &[&str] = &[
        "gpt-5.4",
        "gpt-5.4-mini",
        "gpt-5.3-codex",
        "gpt-5.2",
        "o4-mini",
        "o3",
        "gpt-4.1",
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "deepseek-reasoner",
        "qwen3-coder-plus",
    ];
    const CLAUDE_CHOICES: &[&str] = &[
        "claude-opus-4-7",
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "claude-fable-5",
        "claude-opus-4-5",
        "claude-sonnet-4-5",
        "claude-haiku-4-5",
        "gpt-5.4",
        "deepseek-reasoner",
        "qwen3-coder-plus",
    ];
    let list = if backend == "claude" {
        CLAUDE_CHOICES
    } else {
        CODEX_CHOICES
    };
    list.iter()
        .map(|model| {
            let window =
                crate::model_capabilities::known_model_context_window(model).unwrap_or(1_000_000);
            ((*model).to_string(), window)
        })
        .collect()
}

fn write_generated_model_catalog_if_changed(home: &Path, catalog: &Value) -> anyhow::Result<()> {
    let path = home.join(INSTANCE_MODEL_CATALOG_FILENAME);
    let next_bytes = serde_json::to_vec_pretty(catalog)?;
    if let Ok(existing) = std::fs::read(&path) {
        if existing == next_bytes {
            return Ok(());
        }
    }
    crate::settings::atomic_write(&path, &next_bytes).context("写入模型目录失败")
}

fn read_optional_text(path: &Path) -> anyhow::Result<String> {
    match std::fs::read_to_string(path) {
        Ok(contents) => Ok(contents),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(error).with_context(|| format!("读取 {} 失败", path.display())),
    }
}

fn root_key_string(config_text: &str, key: &str) -> Option<String> {
    let doc = config_text.parse::<DocumentMut>().ok()?;
    doc.get(key).and_then(Item::as_str).map(ToOwned::to_owned)
}

fn config_multi_agent_v2_enabled(config_text: &str) -> bool {
    config_text
        .parse::<DocumentMut>()
        .ok()
        .and_then(|doc| {
            let feature = doc
                .get("features")
                .and_then(Item::as_table_like)
                .and_then(|features| features.get(MULTI_AGENT_V2_FEATURE_KEY))?;
            feature.as_bool().or_else(|| {
                feature
                    .as_table_like()
                    .and_then(|config| config.get(MULTI_AGENT_V2_ENABLED_KEY))
                    .and_then(Item::as_bool)
            })
        })
        .unwrap_or(false)
}

fn catalog_reasoning_effort(config_text: &str) -> String {
    match root_key_string(config_text, "model_reasoning_effort")
        .unwrap_or_default()
        .trim()
    {
        "minimal" => "minimal".to_string(),
        "low" => "low".to_string(),
        "medium" => "medium".to_string(),
        "high" => "high".to_string(),
        "xhigh" => "xhigh".to_string(),
        "max" => "max".to_string(),
        "ultra" => "ultra".to_string(),
        _ => "medium".to_string(),
    }
}

fn packaged_model_catalog() -> Option<&'static Value> {
    PACKAGED_MODEL_CATALOG
        .get_or_init(|| {
            serde_json::from_str::<Value>(include_str!("../assets/codex-models.json")).ok()
        })
        .as_ref()
}

fn model_entry_matches_slug(entry: &Value, target: &str) -> bool {
    entry
        .get("slug")
        .and_then(Value::as_str)
        .is_some_and(|slug| slug.eq_ignore_ascii_case(target))
}

fn model_catalog_entry<'a>(source: &'a Value, slug: &str) -> Option<&'a Value> {
    let normalized = slug.trim().to_ascii_lowercase();
    let normalized = normalized
        .rsplit('/')
        .next()
        .filter(|value| !value.is_empty())?;
    let models = source.get("models").and_then(Value::as_array)?;

    if let Some(model) = models
        .iter()
        .find(|model| model_entry_matches_slug(model, normalized))
    {
        return Some(model);
    }

    let sol_alias = format!("{normalized}-sol");
    if let Some(model) = models
        .iter()
        .find(|model| model_entry_matches_slug(model, &sol_alias))
    {
        return Some(model);
    }

    models
        .iter()
        .filter_map(|model| {
            let candidate = model.get("slug").and_then(Value::as_str)?;
            let candidate_normalized = candidate.to_ascii_lowercase();
            normalized
                .strip_prefix(&candidate_normalized)
                .filter(|suffix| suffix.starts_with('-'))
                .map(|_| (candidate.len(), model))
        })
        .max_by_key(|(length, _)| *length)
        .map(|(_, model)| model)
}

fn packaged_model_catalog_entry(slug: &str) -> Option<Value> {
    model_catalog_entry(packaged_model_catalog()?, slug).cloned()
}

fn fast_service_tier_capability(slug: &str) -> Option<(Value, Value)> {
    let slug = slug.trim().to_ascii_lowercase();
    let slug = slug.rsplit('/').next().filter(|value| !value.is_empty())?;
    if let Some(model) = packaged_model_catalog_entry(slug)
        && let Some(service_tiers) = model.get("service_tiers").and_then(Value::as_array)
        && service_tiers
            .iter()
            .any(|tier| tier.get("id").and_then(Value::as_str) == Some("priority"))
    {
        let speed_tiers = model
            .get("additional_speed_tiers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        return Some((
            Value::Array(service_tiers.clone()),
            Value::Array(speed_tiers),
        ));
    }
    is_gpt_fast_service_tier_model(slug).then(|| {
        (
            json!([{
                "id": "priority",
                "name": "Fast",
                "description": "1.5x speed, increased usage"
            }]),
            json!(["fast"]),
        )
    })
}

fn is_gpt_fast_service_tier_model(slug: &str) -> bool {
    if !crate::protocol_proxy::gpt_version_at_least(slug, (5, 6)) {
        return false;
    }
    let Some(rest) = slug.split_once("gpt").map(|(_, rest)| rest) else {
        return false;
    };
    let line = rest
        .trim_start_matches(['-', '.', '_'])
        .split(['-', '.', '_'])
        .find(|part| !part.is_empty() && part.parse::<u32>().is_err());
    match line {
        None => true,
        Some(line) => matches!(line, "sol" | "terra" | "luna" | "astra"),
    }
}

fn usable_prompt_model<'a>(catalog: Option<&'a Value>, slug: &str) -> Option<&'a Value> {
    catalog
        .and_then(|catalog| model_catalog_entry(catalog, slug))
        .filter(|model| model_has_usable_prompt(model))
}

fn generated_catalog_prompt_fields(
    model: &str,
    codex_catalog: Option<&Value>,
    packaged_model: Option<&Value>,
) -> (String, Value) {
    let codex_model = usable_prompt_model(codex_catalog, model);
    let packaged_model = packaged_model.filter(|m| model_has_usable_prompt(m));
    let source_model = codex_model
        .or(packaged_model)
        .or_else(|| usable_prompt_model(codex_catalog, PACKAGED_CATALOG_FALLBACK_MODEL_SLUG))
        .or_else(|| {
            usable_prompt_model(
                packaged_model_catalog(),
                PACKAGED_CATALOG_FALLBACK_MODEL_SLUG,
            )
        });

    let base_instructions = source_model
        .and_then(|model| model.get("base_instructions"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| GENERATED_CATALOG_FALLBACK_BASE_INSTRUCTIONS.to_string());
    let model_messages = source_model
        .and_then(|model| model.get("model_messages"))
        .filter(|messages| messages.is_object())
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "instructions_template": base_instructions.clone(),
                "instructions_variables": {
                    "personality_default": "",
                    "personality_pragmatic": ""
                }
            })
        });
    (base_instructions, model_messages)
}

fn model_has_usable_prompt(model: &Value) -> bool {
    model
        .get("base_instructions")
        .and_then(Value::as_str)
        .is_some_and(|prompt| !prompt.trim().is_empty())
}

fn catalog_default_reasoning_effort(
    model: &str,
    configured: &str,
    supported: &[&'static str],
) -> &'static str {
    let lower = model.trim().to_ascii_lowercase();
    if (lower.contains("deepseek")
        || lower.contains("glm")
        || lower.contains("zhipu")
        || lower.contains("z.ai"))
        && supported.contains(&"max")
    {
        return "max";
    }
    let configured = configured.trim();
    if let Some(&exact) = supported.iter().find(|effort| **effort == configured) {
        return exact;
    }
    if let Some(configured_index) = reasoning_effort_rank(configured)
        && let Some(clamped) = supported.iter().rev().copied().find(|effort| {
            reasoning_effort_rank(effort).is_some_and(|index| index <= configured_index)
        })
    {
        return clamped;
    }
    for fallback in ["high", "medium", "low", "minimal"] {
        if supported.contains(&fallback) {
            return fallback;
        }
    }
    supported.first().copied().unwrap_or("medium")
}

fn reasoning_effort_rank(effort: &str) -> Option<usize> {
    ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
        .iter()
        .position(|candidate| *candidate == effort)
}

fn reasoning_effort_description(effort: &str) -> &'static str {
    match effort {
        "minimal" => "Minimal reasoning",
        "low" => "Low reasoning",
        "medium" => "Medium reasoning",
        "high" => "High reasoning",
        "xhigh" => "Extra high reasoning",
        "max" => "Max reasoning",
        "ultra" => "Maximum reasoning with automatic task delegation",
        _ => "Reasoning",
    }
}

fn tokens_have_login_secret(tokens: &Value) -> bool {
    ["access_token", "id_token", "refresh_token"]
        .iter()
        .any(|key| {
            tokens
                .get(*key)
                .and_then(Value::as_str)
                .map(|token| !token.trim().is_empty())
                .unwrap_or(false)
        })
}

fn extract_from_auth_tokens(tokens: &Value, extract: fn(&str) -> Option<String>) -> Option<String> {
    ["id_token", "access_token"]
        .iter()
        .find_map(|key| tokens.get(*key).and_then(Value::as_str).and_then(extract))
}

fn account_label_from_jwt(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    use base64::Engine;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.as_bytes())
        .ok()
        .or_else(|| {
            base64::engine::general_purpose::URL_SAFE
                .decode(payload.as_bytes())
                .ok()
        })?;
    let value: Value = serde_json::from_slice(&decoded).ok()?;
    value
        .get("email")
        .and_then(Value::as_str)
        .or_else(|| {
            value
                .get("https://api.openai.com/profile")
                .and_then(|profile| profile.get("email"))
                .and_then(Value::as_str)
        })
        .or_else(|| value.get("name").and_then(Value::as_str))
        .map(str::trim)
        .filter(|label| !label.is_empty())
        .map(ToString::to_string)
}

fn account_plan_from_jwt(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    use base64::Engine;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.as_bytes())
        .ok()
        .or_else(|| {
            base64::engine::general_purpose::URL_SAFE
                .decode(payload.as_bytes())
                .ok()
        })?;
    let value: Value = serde_json::from_slice(&decoded).ok()?;
    let raw = value
        .get("https://api.openai.com/auth")
        .and_then(|auth| auth.get("chatgpt_plan_type"))
        .and_then(Value::as_str)
        .or_else(|| value.get("chatgpt_plan_type").and_then(Value::as_str))
        .map(str::trim)
        .filter(|plan| !plan.is_empty())?;
    Some(match raw.to_ascii_lowercase().as_str() {
        "plus" => "Plus".to_string(),
        "pro" => "Pro".to_string(),
        "team" => "Team".to_string(),
        "enterprise" => "Enterprise".to_string(),
        "edu" => "Edu".to_string(),
        "free" => "Free".to_string(),
        "go" => "Go".to_string(),
        _ => {
            let mut chars = raw.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_entry_matches_slug_ignores_ascii_case() {
        for (entry, target, expected) in [
            (json!({"slug": "gpt-5.4"}), "gpt-5.4", true),
            (json!({"slug": "GPT-5.4"}), "gpt-5.4", true),
            (json!({"slug": "gpt-5.4-sol"}), "gpt-5.4", false),
            (json!({"slug": 123}), "gpt-5.4", false),
            (json!({}), "gpt-5.4", false),
        ] {
            assert_eq!(model_entry_matches_slug(&entry, target), expected);
        }
    }

    #[test]
    fn catalog_entry_context_window_table() {
        for (name, entry, expected) in [
            (
                "prefers_positive_context_window",
                json!({"context_window": 200_000, "max_context_window": 400_000}),
                Some(200_000),
            ),
            (
                "falls_back_when_context_window_missing",
                json!({"max_context_window": 400_000}),
                Some(400_000),
            ),
            (
                "falls_back_when_context_window_zero",
                json!({"context_window": 0, "max_context_window": 300_000}),
                Some(300_000),
            ),
            (
                "falls_back_when_context_window_negative_or_string",
                json!({"context_window": -1, "max_context_window": 128_000}),
                Some(128_000),
            ),
            (
                "rejects_zero_max_context_window",
                json!({"context_window": "100000", "max_context_window": 0}),
                None,
            ),
            ("rejects_empty_object", json!({}), None),
            ("rejects_non_object", json!("not-an-object"), None),
        ] {
            assert_eq!(catalog_entry_context_window(&entry), expected, "{name}");
        }
    }

    #[test]
    fn usable_prompt_model_table() {
        let catalog = json!({
            "models": [
                {"slug": "gpt-5.4", "base_instructions": "Use tools carefully."},
                {"slug": "gpt-empty", "base_instructions": "   \n\t "},
                {"slug": "gpt-missing-prompt"}
            ]
        });
        for (name, input_catalog, slug, expected_prompt) in [
            ("none_catalog", None, "gpt-5.4", None),
            (
                "matching_usable_prompt",
                Some(&catalog),
                "gpt-5.4",
                Some("Use tools carefully."),
            ),
            (
                "blank_base_instructions_filtered",
                Some(&catalog),
                "gpt-empty",
                None,
            ),
            (
                "missing_base_instructions_filtered",
                Some(&catalog),
                "gpt-missing-prompt",
                None,
            ),
            (
                "unknown_slug_returns_none",
                Some(&catalog),
                "gpt-unknown",
                None,
            ),
        ] {
            let actual = usable_prompt_model(input_catalog, slug)
                .and_then(|model| model.get("base_instructions"))
                .and_then(Value::as_str);
            assert_eq!(actual, expected_prompt, "{name}");
        }
    }

    #[test]
    fn extract_from_auth_tokens_table() {
        use base64::Engine;
        let encode_jwt = |payload: Value| {
            let body = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.to_string());
            format!("hdr.{body}.sig")
        };
        let id_email_only = encode_jwt(json!({"email": "id@example.com"}));
        let access_both = encode_jwt(json!({
            "email": "access@example.com",
            "https://api.openai.com/auth": {"chatgpt_plan_type": "team"}
        }));
        let invalid_jwt = "not-a-jwt";

        for (name, tokens, extractor, expected) in [
            (
                "label_prefers_id_token_over_access_token",
                json!({"id_token": &id_email_only, "access_token": &access_both}),
                account_label_from_jwt as fn(&str) -> Option<String>,
                Some("id@example.com"),
            ),
            (
                "plan_falls_back_from_id_token_to_access_token",
                json!({"id_token": &id_email_only, "access_token": &access_both}),
                account_plan_from_jwt as fn(&str) -> Option<String>,
                Some("Team"),
            ),
            (
                "falls_back_when_id_token_invalid",
                json!({"id_token": invalid_jwt, "access_token": &access_both}),
                account_label_from_jwt as fn(&str) -> Option<String>,
                Some("access@example.com"),
            ),
            (
                "returns_none_for_non_string_or_missing",
                json!({"id_token": 123, "access_token": null}),
                account_plan_from_jwt as fn(&str) -> Option<String>,
                None,
            ),
        ] {
            assert_eq!(
                extract_from_auth_tokens(&tokens, extractor).as_deref(),
                expected,
                "{name}"
            );
        }
    }
}
