//! 设置按实际实例隔离；仅修改明确支持的原生键，远程专属偏好不写入原生配置。
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};
use anyhow::Context;
use std::{collections::{BTreeMap, BTreeSet}, sync::OnceLock};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::permissions::{self, ConfigFile};
use super::{ApiError, Device, HarnessAuthorization, WebState};

#[path = "instance_settings_options.rs"]
mod options;
#[path = "instance_settings_api.rs"]
mod api_config;
#[path = "instance_runtime.rs"]
pub(crate) mod runtime;

pub(crate) use api_config::is_claude_api_mode;
pub(super) use api_config::{api_settings, api_settings_read_value};


pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let instances = value["instances"].as_object().context("实例偏好缺少实例目录")?;
    for (id, preferences) in instances {
        anyhow::ensure!(!id.is_empty() && preferences.is_object(), "实例偏好身份或结构无效");
        hidden_model_ids(&preferences["hiddenModelIds"])?;
    }
    Ok(())
}
// 用户要求三端统一用百分比设置自动压缩阈值，范围统一为 50～98%，未填时三端均默认按 95% 处理。
// 同步位置：Codex 见 apply_codex_auto_compact / codex_auto_compact_row；
// Claude 见 claude_auto_compact_row 与 claude_sdk/mod.rs + claude_sdk/host.py 的默认注入；
// Antigravity 见 antigravity_auto_compact_override / antigravity_auto_compact_row。
const AUTO_COMPACT_MIN_PERCENT: u64 = 50;
const AUTO_COMPACT_MAX_PERCENT: u64 = 98;
pub(crate) const AUTO_COMPACT_DEFAULT_PERCENT: u64 = 95;
// 用户要求在「缓存与压缩」提供三端上下文大小与缓存时间：
// Codex 写 model_context_window（≥32k），Claude 写 env.CLAUDE_CODE_AUTO_COMPACT_WINDOW（≥100k）与 env.CLAUDE_CODE_PROMPT_CACHE_TTL，
// Antigravity 按实例偏好保存 contextWindow（≥100k），结合自动压缩比例换算为精确 Token 数传入 AGY_CLI_AUTO_COMPACT_OVERRIDE，并在会话上下文圆圈按 min(设置值, 原生窗口) 显示。
const CODEX_CONTEXT_WINDOW_MIN: u64 = 32_000;
const CLAUDE_CONTEXT_WINDOW_MIN: u64 = 100_000;
const ANTIGRAVITY_CONTEXT_WINDOW_MIN: u64 = 100_000;
const CONTEXT_WINDOW_MAX: u64 = 10_000_000;
const ANTIGRAVITY_MIN_AUTO_COMPACT_VERSION: (u64, u64, u64) = (1, 5, 15);
const MAX_CODEX_CATALOG_BYTES: usize = 4 * 1024 * 1024;
type HelpCache = BTreeMap<String, (Instant, String)>;
static CLAUDE_HELP: OnceLock<Mutex<HelpCache>> = OnceLock::new();
type CapabilityCache = BTreeMap<String, (Instant, Value)>;
static CLAUDE_OPTIONS: OnceLock<Mutex<CapabilityCache>> = OnceLock::new();

// 用户要求核对真实 Claude 实例；与 WSL 配置写入程序的布尔键白名单保持一致，不探测任意用户键。
const CLAUDE_BOOLEAN_OPTIONS: &[&str] = &[
    "syncClaudeAiSkills",
    "syncClaudeAiPlugins",
    "disableBundledSkills",
    "skipDangerousModePermissionPrompt",
    "switchModelsOnFlag",
];

fn preferences(directory: &Path) -> Result<(Value, String), ApiError> {
    let database = crate::storage::Database::open(directory).map_err(super::authorization_error)?;
    let stored = database.read(crate::storage::Domain::InstancePreferences).map_err(super::authorization_error)?;
    let revision = crate::storage::revision(stored.as_ref()).map_err(super::authorization_error)?;
    let value = stored.unwrap_or_else(|| json!({"instances":{}}));
    if !value.is_object() || !value["instances"].is_object() {
        return Err(ApiError::new(422, "实例偏好文件格式无效，未覆盖原文件"));
    }
    Ok((value, revision))
}

/// 返回用户在「设置 → 会话实例」里已开启「禁用自动升级」的实例 ID 集合（用于 Antigravity 后台更新调度跳过）。
pub(crate) fn disabled_auto_update_instances(directory: &Path) -> std::collections::HashSet<String> {
    let Ok((value, _)) = preferences(directory) else {
        return std::collections::HashSet::new();
    };
    value["instances"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, entry)| entry["disableAutoUpdate"] == true)
        .map(|(id, _)| id.clone())
        .collect()
}

fn parse_disable_auto_update_pref(value: &Value) -> Result<bool, ApiError> {
    match value {
        Value::Null => Ok(false),
        Value::Bool(disabled) => Ok(*disabled),
        _ => Err(ApiError::new(422, "禁用自动升级配置无效，请重新读取实例设置")),
    }
}

fn parse_claude_disable_auto_updater(document: &Value) -> bool {
    match &document["env"]["DISABLE_AUTOUPDATER"] {
        Value::Bool(v) => *v,
        Value::Number(n) => n.as_i64().is_some_and(|v| v != 0),
        Value::String(s) => {
            let trimmed = s.trim();
            !trimmed.is_empty()
                && !trimmed.eq_ignore_ascii_case("0")
                && !trimmed.eq_ignore_ascii_case("false")
                && !trimmed.eq_ignore_ascii_case("no")
        }
        _ => false,
    }
}

fn hidden_model_ids(value: &Value) -> Result<Vec<String>, ApiError> {
    if value.is_null() {
        return Ok(vec![]);
    }
    // 单实例最多 512 个隐藏 ID；每项沿用原生模型字段的 200 字节上限，避免把配置全文误存为名单。
    let invalid = || ApiError::new(400, "模型隐藏名单需为不重复的模型 ID 列表，最多 512 项");
    let rows = value.as_array().filter(|rows| rows.len() <= 512).ok_or_else(invalid)?;
    let mut seen = BTreeSet::new();
    rows.iter().map(|row| {
        let id = row.as_str().filter(|id| !id.is_empty() && id.len() <= 200
            && !id.chars().any(char::is_control)).ok_or_else(invalid)?;
        if !seen.insert(id) {
            return Err(invalid());
        }
        Ok(id.to_owned())
    }).collect()
}

fn apply_hidden_model_visibility(catalog: &mut Value, hidden: &[String]) {
    // 用户要求所有会话实例（Codex、Claude、Antigravity）统一默认显示全部模型并允许按实例隐藏；
    // 仅在返回视图上叠加 hiddenByInstance，保留原生完整目录及能力，隐藏不能改变已有会话的执行模型。
    if let Some(rows) = catalog["data"].as_array_mut() {
        for row in rows {
            row["hiddenByInstance"] = json!(row["model"]
                .as_str()
                .is_some_and(|id| hidden.iter().any(|hidden| hidden == id)));
        }
    }
}

pub(super) fn decorate_codex_model_visibility(
    directory: &Path,
    instance: &str,
    mut catalog: Value,
) -> Result<Value, ApiError> {
    let (preference, _) = preferences(directory)?;
    let hidden = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
    apply_hidden_model_visibility(&mut catalog, &hidden);
    Ok(catalog)
}

pub(super) fn decorate_claude_model_visibility(
    directory: &Path,
    instance: &str,
    catalog: Value,
) -> Result<Value, ApiError> {
    decorate_claude_model_visibility_for_mode(directory, instance, catalog, true)
}

pub(super) fn decorate_claude_model_visibility_for_mode(
    directory: &Path,
    instance: &str,
    mut catalog: Value,
    is_api_mode: bool,
) -> Result<Value, ApiError> {
    let (preference, _) = preferences(directory)?;
    let pref_entry = &preference["instances"][instance];
    let api_models = api_config::stored_api_models(pref_entry);
    if is_api_mode && !api_models.is_empty() {
        // 仅在 Claude 实例处于 API 模式时，按保存的自定义模型顺序与显示名装饰原生 CLI 确认的模型行；
        // 严禁改写原生 model/id（如 [1m] 后缀）或伪造原生未返回的假模型，防止发送时与原生目录精确校验失配返回 400。
        let native_rows = catalog["data"].as_array().cloned().unwrap_or_default();
        let mut used = vec![false; native_rows.len()];
        let mut merged = Vec::with_capacity(native_rows.len());
        for spec in api_models {
            let target_lower = spec.request_model.to_lowercase();
            let display_name = if spec.alias.is_empty() {
                spec.request_model.clone()
            } else {
                spec.alias.clone()
            };
            let matches_spec = |row: &Value| {
                let matches = |value: &str| {
                    let (base, _) = api_config::strip_1m_suffix(value);
                    base.to_lowercase() == target_lower
                };
                row["model"].as_str().is_some_and(matches)
                    || row["resolvedModel"].as_str().is_some_and(matches)
            };
            if let Some((idx, existing)) = native_rows
                .iter()
                .enumerate()
                .find(|(idx, row)| !used[*idx] && matches_spec(row))
            {
                used[idx] = true;
                let mut row = existing.clone();
                row["displayName"] = json!(display_name);
                if row.get("contextWindow").and_then(Value::as_u64).is_none() {
                    row["contextWindow"] = json!(spec.context_window);
                }
                // 用户要求（2026-12-06）：「显示模型」与会话模型菜单中，同一个 Elves 已保存的模型只出现一次。
                // 原生 CLI 会因 settings.json 的 `model` 与 modelPicker 的 `[1m]` 写法不一致，额外返回一条只差
                // `[1m]` 后缀的同名行；这里合并进已确定的那一行，只保留它的原生 id，被合并的 id 记入
                // `equivalentModels`，让仍以裸 id 运行的已有会话能对上这一行。发送时的精确校验使用原生目录，不受影响。
                // `default` 别名行指向 CLI 的当前默认模型，不是一个独立的 `[1m]` 变体，保持原有展示不参与合并。
                let mut equivalent = Vec::new();
                if existing["model"].as_str() != Some("default") {
                    for (other_idx, other) in native_rows.iter().enumerate() {
                        let Some(id) = other["model"].as_str() else {
                            continue;
                        };
                        let same_base =
                            api_config::strip_1m_suffix(id).0.to_lowercase() == target_lower;
                        if used[other_idx] || id == "default" || !same_base {
                            continue;
                        }
                        used[other_idx] = true;
                        equivalent.push(json!(id));
                    }
                }
                if !equivalent.is_empty() {
                    row["equivalentModels"] = json!(equivalent);
                }
                merged.push(row);
            }
        }
        for (idx, row) in native_rows.into_iter().enumerate() {
            if !used[idx] {
                merged.push(row);
            }
        }
        catalog["data"] = json!(merged);
    }
    let hidden = hidden_model_ids(&pref_entry["hiddenModelIds"])?;
    // 用户要求移除设置页「实例默认值」；仅叠加显示模型偏好，不再覆写原生默认深度。
    apply_hidden_model_visibility(&mut catalog, &hidden);
    Ok(catalog)
}

pub(super) fn antigravity_permission_view(
    directory: &Path,
    instance: &str,
) -> Result<(String, String), ApiError> {
    let (preference, revision) = preferences(directory)?;
    let value = &preference["instances"][instance]["defaultPermissionMode"];
    let mode = match value {
        Value::Null => String::new(),
        Value::String(s) if s.is_empty() || permissions::ANTIGRAVITY_MODES.contains(&s.as_str()) => {
            s.clone()
        }
        _ => {
            return Err(ApiError::new(
                422,
                "Antigravity 默认权限配置无效，请重新读取实例权限",
            ));
        }
    };
    Ok((mode, revision))
}

pub(super) fn antigravity_default_permission_mode(
    directory: &Path,
    instance: &str,
) -> Result<String, ApiError> {
    let (mode, _) = antigravity_permission_view(directory, instance)?;
    Ok(if mode.is_empty() {
        "default".into()
    } else {
        mode
    })
}

pub(super) async fn save_antigravity_permission_mode(
    directory: &Path,
    instance: &str,
    mode: &str,
    expected: &str,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let value = if mode.is_empty() {
        Value::Null
    } else {
        json!(mode)
    };
    save_preference(
        directory,
        instance,
        "defaultPermissionMode",
        &value,
        expected,
        authorization,
    )
    .await
}

/// 为 Antigravity 官方 ACP 模型目录叠加当前实例的显示名单，不修改 ACP 原始缓存或原生默认值。
pub(super) fn decorate_antigravity_model_visibility(
    directory: &Path,
    instance: &str,
    mut catalog: Value,
) -> Result<Value, ApiError> {
    let (preference, _) = preferences(directory)?;
    let hidden = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
    apply_hidden_model_visibility(&mut catalog, &hidden);
    Ok(catalog)
}

fn validate_hidden_model_selection(
    ids: &[String],
    previous: &[String],
    catalog: Option<&Value>,
) -> Result<(), ApiError> {
    if ids.iter().any(|id| !previous.contains(id) && !catalog.is_some_and(|catalog| {
        catalog["data"].as_array().is_some_and(|rows| rows.iter().any(|row| row["model"] == id.as_str()))
    })) {
        return Err(ApiError::new(409, "待隐藏模型已不在当前实例目录中，请重新读取；恢复显示不受影响"));
    }
    Ok(())
}

pub(super) fn ultra_enabled(directory: &Path, instance: &str) -> Result<bool, ApiError> {
    let (value, _) = preferences(directory)?;
    // 用户要求 Codex 默认不开放 Ultra；仅当前实例的显式开启值允许显示，不能按模型支持情况自动开启。
    match &value["instances"][instance]["ultraReasoningEnabled"] {
        Value::Null => Ok(false),
        Value::Bool(enabled) => Ok(*enabled),
        _ => Err(ApiError::new(
            422,
            "Ultra 思考深度配置无效，请重新读取实例设置",
        )),
    }
}

pub(super) fn persistent_sides_enabled(directory: &Path, instance: &str) -> Result<bool, ApiError> {
    let (value, _) = preferences(directory)?;
    // 用户要求持久侧边默认关闭；这是按实例共享的 Harness 偏好，只影响之后新建的侧边。
    match &value["instances"][instance]["persistentSideThreads"] {
        Value::Null => Ok(false),
        Value::Bool(enabled) => Ok(*enabled),
        _ => Err(ApiError::new(422, "持久侧边配置无效，请重新读取实例设置")),
    }
}

pub(super) fn filter_model_rows(models: &mut [Value], enabled: bool) {
    if enabled {
        return;
    }
    for model in models {
        if let Some(efforts) = model["supportedReasoningEfforts"].as_array_mut() {
            efforts.retain(|effort| effort["reasoningEffort"] != "ultra");
        }
        if model["defaultReasoningEffort"] == "ultra" {
            model["defaultReasoningEffort"] = model["supportedReasoningEfforts"]
                .as_array()
                .and_then(|efforts| efforts.last())
                .map(|effort| effort["reasoningEffort"].clone())
                .unwrap_or(Value::Null);
        }
    }
}

pub(super) fn filter_models(value: &mut Value, enabled: bool) {
    if let Some(models) = value["data"].as_array_mut() {
        filter_model_rows(models, enabled);
    }
    value["ultraReasoningEnabled"] = json!(
        enabled
            && value["data"]
                .as_array()
                .is_some_and(|models| models.iter().any(|model| {
                    model["supportedReasoningEfforts"]
                        .as_array()
                        .is_some_and(|efforts| {
                            efforts
                                .iter()
                                .any(|effort| effort["reasoningEffort"] == "ultra")
                        })
                }))
    );
    if !enabled && value["defaultReasoningEffort"] == "ultra" {
        value["defaultReasoningEffort"] = Value::Null;
    }
}

fn validate_auto_compact_percent(backend: &str, value: &Value) -> Result<Option<u64>, ApiError> {
    if value.is_null() {
        return Ok(None);
    }
    if let Some(percent) = value.as_u64()
        && (AUTO_COMPACT_MIN_PERCENT..=AUTO_COMPACT_MAX_PERCENT).contains(&percent)
    {
        return Ok(Some(percent));
    }
    let label = match backend {
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        _ => "Claude",
    };
    Err(ApiError::new(
        400,
        format!(
            "{label} 自动压缩阈值必须为 {AUTO_COMPACT_MIN_PERCENT}～{AUTO_COMPACT_MAX_PERCENT} 的整数，或留空使用原生默认"
        ),
    ))
}

fn format_tokens_with_commas(tokens: u64) -> String {
    let digits = tokens.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

fn read_codex_catalog_entries(codex_home: &Path, config: &Value) -> Vec<(String, u64)> {
    let effective = config.get("config").unwrap_or(config);
    let override_window = effective["model_context_window"]
        .as_u64()
        .filter(|&value| value > 0);
    let mut candidates = Vec::new();
    if let Some(catalog_path) = effective["model_catalog_json"]
        .as_str()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        let path = Path::new(catalog_path);
        candidates.push(if path.is_absolute() {
            path.to_path_buf()
        } else {
            codex_home.join(path)
        });
    }
    candidates.push(codex_home.join("models_cache.json"));
    for candidate in candidates {
        let Ok(metadata) = std::fs::metadata(&candidate) else {
            continue;
        };
        if !metadata.is_file() || metadata.len() as usize > MAX_CODEX_CATALOG_BYTES {
            continue;
        }
        let Ok(bytes) = std::fs::read(&candidate) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let Some(models) = parsed["models"].as_array() else {
            continue;
        };
        let mut rows = Vec::new();
        for entry in models {
            let Some(slug) = entry["slug"].as_str().filter(|slug| !slug.is_empty()) else {
                continue;
            };
            let base = entry["context_window"]
                .as_u64()
                .filter(|&value| value > 0)
                .or_else(|| entry["max_context_window"].as_u64().filter(|&value| value > 0));
            let max_window = entry["max_context_window"].as_u64().filter(|&value| value > 0);
            // 与 openai/codex models-manager `with_config_overrides` 保持一致：model_context_window 不超过模型 max_context_window。
            let resolved = match override_window {
                Some(cfg) => Some(max_window.map_or(cfg, |max| cfg.min(max))),
                None => base,
            };
            if let Some(window) = resolved {
                rows.push((slug.to_owned(), window));
            }
        }
        if !rows.is_empty() {
            return rows;
        }
    }
    Vec::new()
}

fn codex_window_summary(codex_home: &Path, config: &Value) -> (Option<u64>, usize) {
    let entries = read_codex_catalog_entries(codex_home, config);
    if !entries.is_empty() {
        let mut counts: BTreeMap<u64, usize> = BTreeMap::new();
        for (_, window) in entries {
            *counts.entry(window).or_insert(0) += 1;
        }
        let primary = counts
            .iter()
            .max_by_key(|&(window, count)| (*count, *window))
            .map(|(window, _)| *window);
        return (primary, counts.len());
    }
    let effective = config.get("config").unwrap_or(config);
    match effective["model_context_window"]
        .as_u64()
        .filter(|&value| value > 0)
    {
        Some(window) => (Some(window), 1),
        None => (None, 0),
    }
}

pub(super) fn codex_model_context_window(
    codex_home: &Path,
    config: &Value,
    model: Option<&str>,
) -> Option<u64> {
    let effective = config.get("config").unwrap_or(config);
    let target = model
        .filter(|value| !value.is_empty())
        .or_else(|| effective["model"].as_str().filter(|value| !value.is_empty()));
    let entries = read_codex_catalog_entries(codex_home, effective);
    if let Some(target) = target {
        if let Some((_, window)) = entries
            .iter()
            .find(|(slug, _)| slug == target || slug.eq_ignore_ascii_case(target))
        {
            return Some(*window);
        }
    }
    if let Some(window) = effective["model_context_window"]
        .as_u64()
        .filter(|&value| value > 0)
    {
        return Some(window);
    }
    codex_window_summary(codex_home, effective).0
}

pub(super) fn apply_codex_auto_compact(
    directory: &Path,
    instance: &str,
    codex_home: &Path,
    config: &Value,
    model: Option<&str>,
    params: &mut Value,
) {
    // 用户要求 Codex 使用原生 model_auto_compact_token_limit（自动触发而非轮末），
    // 按 Elves 实例偏好保存的百分比（50%～98%，未填默认 95%）结合当前会话模型上下文窗口动态换算下发；
    // 若偏好未设置且 config.toml 已手动写有静态 model_auto_compact_token_limit，则尊重原生静态值。
    let Ok((preference, _)) = preferences(directory) else {
        return;
    };
    let Ok(configured_percent) = validate_auto_compact_percent(
        "codex",
        &preference["instances"][instance]["autoCompactPercent"],
    ) else {
        return;
    };
    let effective = config.get("config").unwrap_or(config);
    let percent = match configured_percent {
        Some(pct) => pct,
        None => {
            if effective["model_auto_compact_token_limit"]
                .as_u64()
                .is_some_and(|value| value > 0)
            {
                return;
            }
            AUTO_COMPACT_DEFAULT_PERCENT
        }
    };
    let Some(window) = codex_model_context_window(codex_home, config, model) else {
        return;
    };
    let limit = ((window as u128 * percent as u128) / 100).max(1) as u64;
    if !params["config"].is_object() {
        params["config"] = json!({});
    }
    params["config"]["model_auto_compact_token_limit"] = json!(limit);
}

pub(super) fn antigravity_context_window(
    directory: &Path,
    instance: &str,
) -> Result<Option<u64>, ApiError> {
    let (preference, _) = preferences(directory)?;
    validate_context_window(
        "antigravity",
        &preference["instances"][instance]["contextWindow"],
    )
}

pub(super) fn antigravity_context_window_map(
    directory: &Path,
) -> Result<BTreeMap<String, u64>, ApiError> {
    let (preference, _) = preferences(directory)?;
    let mut map = BTreeMap::new();
    if let Some(instances) = preference["instances"].as_object() {
        for (id, entry) in instances {
            if !id.starts_with("antigravity:") {
                continue;
            }
            if let Ok(Some(window)) = validate_context_window("antigravity", &entry["contextWindow"])
            {
                map.insert(id.clone(), window);
            }
        }
    }
    Ok(map)
}

fn calc_auto_compact_tokens(window: u64, percent: u64) -> u64 {
    ((window as u128 * percent as u128) / 100).max(1) as u64
}

pub(super) fn antigravity_auto_compact_override(
    directory: &Path,
    instance: &str,
) -> Result<Option<String>, ApiError> {
    // 用户要求 Antigravity 放开上下文大小设置（如 600,000 TK），未填自动压缩阈值时默认按 95% 处理：
    // - 已设置上下文大小时，按 floor(contextWindow * percent / 100) 换算为精确 Token 数写入 AGY_CLI_AUTO_COMPACT_OVERRIDE（如 570000）；
    // - 未设置上下文大小时，直接传入百分比（如 95% 或自定义百分比）。
    let (preference, _) = preferences(directory)?;
    let context_window = validate_context_window(
        "antigravity",
        &preference["instances"][instance]["contextWindow"],
    )?;
    let percent = validate_auto_compact_percent(
        "antigravity",
        &preference["instances"][instance]["autoCompactPercent"],
    )?;
    let effective_percent = percent.unwrap_or(AUTO_COMPACT_DEFAULT_PERCENT);
    Ok(Some(match context_window {
        Some(window) => calc_auto_compact_tokens(window, effective_percent).to_string(),
        None => format!("{effective_percent}%"),
    }))
}

#[cfg(test)]
fn parse_semver(text: &str) -> Option<(u64, u64, u64)> {
    runtime::parse_semver_tuple(text)
}

async fn antigravity_version(
    config: &super::antigravity::acp::EnvConfig,
    force: bool,
) -> Result<((u64, u64, u64), String), String> {
    runtime::probe_antigravity_version(config, force).await
}

fn parse_env_u64(env: &Value, key: &str) -> Option<u64> {
    env[key]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|&value| value > 0)
}

fn parse_claude_token_count(value: &Value) -> Option<u64> {
    if let Some(number) = value.as_u64().filter(|&n| n > 0) {
        return Some(number);
    }
    let raw = value.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return raw.parse::<u64>().ok().filter(|&n| n > 0);
    }
    let lower = raw.to_ascii_lowercase();
    let (prefix, multiplier) = if let Some(p) = lower.strip_suffix('k') {
        (p, 1_000.0_f64)
    } else if let Some(p) = lower.strip_suffix('m') {
        (p, 1_000_000.0_f64)
    } else {
        return None;
    };
    let num: f64 = prefix.trim().parse().ok()?;
    if !num.is_finite() || num <= 0.0 {
        return None;
    }
    let scaled = (num * multiplier).round();
    if !scaled.is_finite() || scaled < 1.0 || scaled > u64::MAX as f64 {
        return None;
    }
    Some(scaled as u64)
}

fn validate_context_window(backend: &str, value: &Value) -> Result<Option<u64>, ApiError> {
    if value.is_null() {
        return Ok(None);
    }
    let (min, label) = match backend {
        "claude" => (CLAUDE_CONTEXT_WINDOW_MIN, "Claude"),
        "antigravity" => (ANTIGRAVITY_CONTEXT_WINDOW_MIN, "Antigravity"),
        _ => (CODEX_CONTEXT_WINDOW_MIN, "Codex"),
    };
    if let Some(tokens) = value.as_u64()
        && (min..=CONTEXT_WINDOW_MAX).contains(&tokens)
    {
        return Ok(Some(tokens));
    }
    Err(ApiError::new(
        400,
        format!("{label} 上下文大小必须为 {min}～{CONTEXT_WINDOW_MAX} 的整数，或留空使用原生默认"),
    ))
}

fn validate_prompt_cache_ttl(value: &Value) -> Result<Option<&'static str>, ApiError> {
    if value.is_null() {
        return Ok(None);
    }
    match value.as_str().map(str::trim) {
        Some("") => Ok(None),
        Some("5m") => Ok(Some("5m")),
        Some("1h") => Ok(Some("1h")),
        _ => Err(ApiError::new(
            400,
            "Claude 缓存时间仅支持 5 分钟（5m）、1 小时（1h）或留空使用原生默认",
        )),
    }
}

fn codex_context_window_row(
    document: &Value,
    adapter_read_only: bool,
) -> (Value, Value) {
    // 用户要求 Codex 上下文大小设置页只读取 config.toml 的 model_context_window，不从模型目录猜单一模型数值；
    // 三端未配置时输入框一律留空（placeholder 为「原生默认」），左侧统一展示「原生默认（随模型）」。
    let raw = &document["model_context_window"];
    let (value, cli_preview, value_invalid) = if raw.is_null() {
        (Value::Null, "原生默认（随模型）".into(), false)
    } else if let Some(tokens) = raw.as_u64()
        && (CODEX_CONTEXT_WINDOW_MIN..=CONTEXT_WINDOW_MAX).contains(&tokens)
    {
        (json!(tokens), format_tokens_with_commas(tokens), false)
    } else if let Some(tokens) = raw.as_u64()
        && tokens > 0
        && tokens < CODEX_CONTEXT_WINDOW_MIN
    {
        (
            Value::Null,
            format!(
                "原生配置：{}（低于 {}）",
                format_tokens_with_commas(tokens),
                format_tokens_with_commas(CODEX_CONTEXT_WINDOW_MIN)
            ),
            false,
        )
    } else {
        (Value::Null, "原生配置值无效".into(), true)
    };
    // 用户要求精简设置项描述：功能本身可自解释时不赘述，仅保留影响范围与约束，单位在输入框右侧显示为 TK。
    let row = json!({
        "id": "contextWindow",
        "kind": "integer",
        "label": "上下文大小",
        "group": "缓存与压缩",
        "description": "覆盖所有模型。",
        "value": value,
        "min": CODEX_CONTEXT_WINDOW_MIN,
        "max": CONTEXT_WINDOW_MAX,
        "unit": "TK",
        "cliPreview": cli_preview,
        "defaultLabel": "原生默认",
        "readOnly": adapter_read_only,
        "readOnlyReason": if adapter_read_only {
            json!("该 Codex 实例的独立执行适配器尚未接入，上下文大小仅供查看。")
        } else {
            Value::Null
        },
        "valueInvalid": value_invalid,
        "options": []
    });
    (value, row)
}

fn claude_context_window_row(document: &Value) -> (Value, Value) {
    let raw = &document["env"]["CLAUDE_CODE_AUTO_COMPACT_WINDOW"];
    // 用户要求三端上下文大小未配置时输入框均留空，已配置时回显配置值；输入框左侧只显示数值或默认状态，不附带原生配置 key。
    let (value, cli_preview, value_invalid) = if raw.is_null() {
        (Value::Null, "原生默认（随模型）".into(), false)
    } else if let Some(tokens) = parse_claude_token_count(raw)
        && (CLAUDE_CONTEXT_WINDOW_MIN..=CONTEXT_WINDOW_MAX).contains(&tokens)
    {
        (json!(tokens), format_tokens_with_commas(tokens), false)
    } else if let Some(tokens) = parse_claude_token_count(raw)
        && tokens < CLAUDE_CONTEXT_WINDOW_MIN
    {
        (
            Value::Null,
            format!(
                "原生配置：{}（低于 100,000）",
                format_tokens_with_commas(tokens)
            ),
            false,
        )
    } else {
        (Value::Null, "原生配置值无效".into(), true)
    };
    // 用户要求精简设置项描述：功能本身可自解释时不赘述，仅保留下限约束，单位在输入框右侧显示为 TK。
    let row = json!({
        "id": "contextWindow",
        "kind": "integer",
        "label": "上下文大小",
        "group": "缓存与压缩",
        "description": "最低 100,000。",
        "value": value,
        "min": CLAUDE_CONTEXT_WINDOW_MIN,
        "max": CONTEXT_WINDOW_MAX,
        "unit": "TK",
        "cliPreview": cli_preview,
        "defaultLabel": "原生默认",
        "readOnly": false,
        "readOnlyReason": Value::Null,
        "valueInvalid": value_invalid,
        "options": []
    });
    (value, row)
}

fn antigravity_auto_compact_version_gate(
    version_result: &Result<(u64, u64, u64), String>,
    feature: &str,
) -> (bool, Option<String>) {
    match version_result {
        Ok(version) if *version >= ANTIGRAVITY_MIN_AUTO_COMPACT_VERSION => (false, None),
        Ok((major, minor, patch)) => (
            true,
            Some(format!(
                "当前 Antigravity CLI 版本为 {major}.{minor}.{patch}，需升级到 1.5.15 及以上才支持{feature}。"
            )),
        ),
        Err(reason) => (
            true,
            Some(format!(
                "未能确认当前 Antigravity CLI 版本（需 1.5.15 及以上）：{reason}"
            )),
        ),
    }
}

fn antigravity_context_window_row(
    preference_value: &Value,
    version_result: &Result<(u64, u64, u64), String>,
) -> Result<(Value, Value), ApiError> {
    // 用户要求放开 Antigravity 上下文大小设置（对齐 Claude 实例：最低 100,000 TK，留空回退原生默认）；
    // 结合自动压缩比例换算为精确 Token 数传入 AGY_CLI_AUTO_COMPACT_OVERRIDE（需 agy >= 1.5.15），
    // 会话编辑区上下文圆圈同步按 min(设置值, 模型原生窗口) 显示。
    let window = validate_context_window("antigravity", preference_value)?;
    let (read_only, read_only_reason) =
        antigravity_auto_compact_version_gate(version_result, "上下文大小");
    let cli_preview = match window {
        Some(tokens) => format_tokens_with_commas(tokens),
        None => "原生默认（随模型）".into(),
    };
    let value = window.map(Value::from).unwrap_or(Value::Null);
    let row = json!({
        "id": "contextWindow",
        "kind": "integer",
        "label": "上下文大小",
        "group": "缓存与压缩",
        "description": "最低 100,000。",
        "value": value,
        "min": ANTIGRAVITY_CONTEXT_WINDOW_MIN,
        "max": CONTEXT_WINDOW_MAX,
        "unit": "TK",
        "cliPreview": cli_preview,
        "defaultLabel": "原生默认",
        "readOnly": read_only,
        "readOnlyReason": read_only_reason,
        "valueInvalid": false,
        "options": []
    });
    Ok((value, row))
}

fn claude_prompt_cache_ttl_row(document: &Value) -> (Value, Value) {
    // env.CLAUDE_CODE_PROMPT_CACHE_TTL 优先于顶层 promptCacheTtl；两者均未配置时使用原生默认。
    let raw = if !document["env"]["CLAUDE_CODE_PROMPT_CACHE_TTL"].is_null() {
        &document["env"]["CLAUDE_CODE_PROMPT_CACHE_TTL"]
    } else {
        &document["promptCacheTtl"]
    };
    let (value, read_only, read_only_reason, value_invalid) = if raw.is_null() {
        (Value::Null, false, Value::Null, false)
    } else if let Some(ttl) = raw.as_str().map(str::trim)
        && matches!(ttl, "5m" | "1h")
    {
        (json!(ttl), false, Value::Null, false)
    } else {
        (
            Value::Null,
            true,
            json!("原配置中的 CLAUDE_CODE_PROMPT_CACHE_TTL 取值无效，请在原生配置中核对；未覆盖原文件。"),
            true,
        )
    };
    // 用户要求精简设置项描述：缓存时间下拉选项已自解释，不额外增加冗余介绍。
    let row = json!({
        "id": "promptCacheTtl",
        "kind": "enum",
        "label": "缓存时间",
        "group": "缓存与压缩",
        "description": "",
        "value": value,
        "readOnly": read_only,
        "readOnlyReason": read_only_reason,
        "valueInvalid": value_invalid,
        "options": [
            {"value": "5m", "label": "5 分钟"},
            {"value": "1h", "label": "1 小时"}
        ]
    });
    (value, row)
}

fn unsupported_prompt_cache_ttl_row(reason: &str) -> Value {
    // 用户要求所有实例均展示「缓存时间」，原生不支持的实例右侧改为纯文字「不支持」。
    json!({
        "id": "promptCacheTtl",
        "kind": "enum",
        "label": "缓存时间",
        "group": "缓存与压缩",
        "description": "",
        "value": Value::Null,
        "cliPreview": "不支持",
        "readOnly": true,
        "readOnlyReason": reason,
        "valueInvalid": false,
        "options": []
    })
}

fn codex_auto_compact_row(
    preference_value: &Value,
    adapter_read_only: bool,
) -> Result<(Value, Value), ApiError> {
    let percent = validate_auto_compact_percent("codex", preference_value)?;
    // 用户要求三端「自动压缩阈值」输入框左侧预览信息直接删除不显示；
    // 运行时仍由 apply_codex_auto_compact 按当前会话实际所选模型动态换算。
    let value = percent.map(Value::from).unwrap_or(Value::Null);
    let row = json!({
        "id": "autoCompactPercent",
        "kind": "integer",
        "label": "自动压缩阈值",
        "group": "缓存与压缩",
        "description": "50～98%",
        "value": value,
        "min": AUTO_COMPACT_MIN_PERCENT,
        "max": AUTO_COMPACT_MAX_PERCENT,
        "unit": "%",
        "cliPreview": "",
        "defaultLabel": format!("{AUTO_COMPACT_DEFAULT_PERCENT}%"),
        "readOnly": adapter_read_only,
        "readOnlyReason": if adapter_read_only {
            json!("该 Codex 实例的独立执行适配器尚未接入，自动压缩阈值仅供查看。")
        } else {
            Value::Null
        },
        "valueInvalid": false,
        "options": []
    });
    Ok((value, row))
}

fn claude_auto_compact_row(document: &Value) -> (Value, Value) {
    let env = &document["env"];
    // 用户要求所有实例未填自动压缩阈值时默认按 95% 处理，且输入框左侧不显示任何预览信息；
    // 实际执行侧由 claude_sdk/mod.rs + claude_sdk/host.py 在未显式配置 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE 时默认注入 95。
    let default_label = format!("{AUTO_COMPACT_DEFAULT_PERCENT}%");
    let raw = &env["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"];
    let (value, placeholder, value_invalid) = if raw.is_null() {
        (Value::Null, default_label, false)
    } else if let Some(parsed) = parse_env_u64(env, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE")
        && (1..=100).contains(&parsed)
    {
        if (AUTO_COMPACT_MIN_PERCENT..=AUTO_COMPACT_MAX_PERCENT).contains(&parsed) {
            (json!(parsed), default_label, false)
        } else {
            (Value::Null, format!("{parsed}%"), false)
        }
    } else {
        (Value::Null, default_label, true)
    };
    let row = json!({
        "id": "autoCompactPercent",
        "kind": "integer",
        "label": "自动压缩阈值",
        "group": "缓存与压缩",
        "description": "50～98%",
        "value": value,
        "min": AUTO_COMPACT_MIN_PERCENT,
        "max": AUTO_COMPACT_MAX_PERCENT,
        "unit": "%",
        "cliPreview": "",
        "defaultLabel": placeholder,
        "readOnly": false,
        "readOnlyReason": Value::Null,
        "valueInvalid": value_invalid,
        "options": []
    });
    (value, row)
}

fn antigravity_auto_compact_row(
    preference_value: &Value,
    version_result: &Result<(u64, u64, u64), String>,
) -> Result<(Value, Value), ApiError> {
    let percent = validate_auto_compact_percent("antigravity", preference_value)?;
    let (read_only, read_only_reason) =
        antigravity_auto_compact_version_gate(version_result, "自动压缩阈值");
    // 用户要求三端「自动压缩阈值」输入框左侧预览信息直接删除不显示；
    // 仅在 CLI 版本不支持（只读态且无输入框）时保留右侧只读文本「原生默认（随模型）」。
    let cli_preview = if read_only && percent.is_none() {
        "原生默认（随模型）".into()
    } else {
        String::new()
    };
    let value = percent.map(Value::from).unwrap_or(Value::Null);
    let row = json!({
        "id": "autoCompactPercent",
        "kind": "integer",
        "label": "自动压缩阈值",
        "group": "缓存与压缩",
        "description": "50～98%",
        "value": value,
        "min": AUTO_COMPACT_MIN_PERCENT,
        "max": AUTO_COMPACT_MAX_PERCENT,
        "unit": "%",
        "cliPreview": cli_preview,
        "defaultLabel": format!("{AUTO_COMPACT_DEFAULT_PERCENT}%"),
        "readOnly": read_only,
        "readOnlyReason": read_only_reason,
        "valueInvalid": false,
        "options": []
    });
    Ok((value, row))
}

// 用户要求「手动压缩模型」提供独立开关（默认关闭，避免默认就生效）与策略菜单（未设置时默认「默认使用」，可选「缓存失效使用」）；
// 开关、模型和策略三者独立保存，选择「跟随会话模型」或关闭开关不得改写已设置的策略。
pub(crate) const COMPACTION_MODEL_MODE_CACHE_EXPIRED: &str = "cache_expired";
pub(crate) const COMPACTION_MODEL_MODE_ALWAYS: &str = "always";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CompactionModelMode {
    CacheExpired,
    Always,
}

impl CompactionModelMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::CacheExpired => COMPACTION_MODEL_MODE_CACHE_EXPIRED,
            Self::Always => COMPACTION_MODEL_MODE_ALWAYS,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CompactionModelPreference {
    pub enabled: bool,
    pub model: Option<String>,
    pub mode: CompactionModelMode,
}

impl CompactionModelPreference {
    /// 用户要求尽快显示压缩开始；仅当缓存结果确实可能改变本次型号时才扫描会话统计。
    pub(crate) fn needs_cache_check(&self, current: &str) -> bool {
        self.mode == CompactionModelMode::CacheExpired
            && resolve_manual_compaction_model(self, current, false).is_some()
    }
}

fn parse_compaction_model_enabled(value: &Value) -> Result<bool, ApiError> {
    if value.is_null() {
        return Ok(false);
    }
    value
        .as_bool()
        .ok_or_else(|| ApiError::new(400, "手动压缩模型开关必须为布尔值"))
}

fn parse_compaction_model(value: &Value) -> Result<Option<String>, ApiError> {
    if value.is_null() {
        return Ok(None);
    }
    let text = value
        .as_str()
        .map(str::trim)
        .ok_or_else(|| ApiError::new(400, "手动压缩模型需为模型 ID 或留空跟随会话模型"))?;
    if text.is_empty() || text == "session" {
        return Ok(None);
    }
    if text.len() > 200 || text.chars().any(char::is_control) {
        return Err(ApiError::new(400, "手动压缩模型标识无效"));
    }
    Ok(Some(text.to_owned()))
}

fn parse_compaction_model_mode(value: &Value) -> Result<CompactionModelMode, ApiError> {
    if value.is_null() {
        return Ok(CompactionModelMode::Always);
    }
    match value.as_str().map(str::trim) {
        Some(COMPACTION_MODEL_MODE_ALWAYS) | Some("") => Ok(CompactionModelMode::Always),
        Some(COMPACTION_MODEL_MODE_CACHE_EXPIRED) => Ok(CompactionModelMode::CacheExpired),
        _ => Err(ApiError::new(
            400,
            "手动压缩模型策略仅支持“默认使用”或“缓存失效使用”",
        )),
    }
}

fn validate_compaction_model_choice(
    model: Option<&str>,
    catalog: Option<&Value>,
) -> Result<(), ApiError> {
    let Some(model) = model else {
        return Ok(());
    };
    let rows = catalog
        .and_then(|value| value["data"].as_array())
        .ok_or_else(|| {
            ApiError::new(
                409,
                "尚未取得当前实例的模型目录，请先重新读取后再选择手动压缩模型",
            )
        })?;
    if !rows.iter().any(|row| row["model"].as_str() == Some(model)) {
        return Err(ApiError::new(
            400,
            format!("模型 {model} 不在当前实例的模型目录中"),
        ));
    }
    Ok(())
}

pub(crate) fn compaction_model_preference(
    directory: &Path,
    instance: &str,
) -> Result<CompactionModelPreference, ApiError> {
    let (document, _) = preferences(directory)?;
    let entry = &document["instances"][instance];
    Ok(CompactionModelPreference {
        enabled: parse_compaction_model_enabled(&entry["compactionModelEnabled"])?,
        model: parse_compaction_model(&entry["compactionModel"])?,
        mode: parse_compaction_model_mode(&entry["compactionModelMode"])?,
    })
}

/// 根据实例手动压缩模型开关、策略与当前模型缓存状态，决定本次手动压缩是否需要临时切换到手动压缩模型。
/// 开关关闭时始终不切换；仅用于手动压缩（执行中由原生处理且通常存在热缓存，不触发切换）；
/// 选“默认使用”时始终切换，选“缓存失效使用”时仅在当前模型缓存已过期或无有效缓存时切换。
pub(crate) fn resolve_manual_compaction_model(
    preference: &CompactionModelPreference,
    current_model: &str,
    cache_valid: bool,
) -> Option<String> {
    if !preference.enabled {
        return None;
    }
    let target = preference
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())?;
    let current = current_model.trim();
    if !current.is_empty() && target.eq_ignore_ascii_case(current) {
        return None;
    }
    match preference.mode {
        CompactionModelMode::Always => Some(target.to_owned()),
        CompactionModelMode::CacheExpired => (!cache_valid).then(|| target.to_owned()),
    }
}

fn compaction_model_row(
    catalog: Option<&Value>,
    enabled: bool,
    current_model: Option<&str>,
    mode: CompactionModelMode,
    read_only: bool,
    read_only_reason: Option<String>,
) -> Value {
    // 用户要求所有会话实例的「缓存与压缩」统一提供「手动压缩模型」：
    // 独立开关默认关闭（避免默认就生效），关闭时禁用模型与策略选择并保留原值；
    // 未设置过时模型默认「跟随会话模型」、策略默认「默认使用」，已设置过的策略不因改选模型而被重置。
    let mut options = vec![json!({"value": "session", "label": "跟随会话模型"})];
    let mut seen = BTreeSet::from(["session".to_owned()]);
    if let Some(rows) = catalog.and_then(|value| value["data"].as_array()) {
        for row in rows {
            let Some(id) = row["model"]
                .as_str()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            if !seen.insert(id.to_owned()) {
                continue;
            }
            let label = row["displayName"]
                .as_str()
                .map(str::trim)
                .filter(|label| !label.is_empty())
                .unwrap_or(id);
            options.push(json!({"value": id, "label": label}));
        }
    }
    let selected = current_model.unwrap_or("session");
    if selected != "session" && !seen.contains(selected) {
        options.push(json!({
            "value": selected,
            "label": format!("{selected}（当前配置）"),
            "disabled": true
        }));
    }
    json!({
        "id": "compactionModel",
        "kind": "enum",
        "label": "手动压缩模型",
        "group": "缓存与压缩",
        "description": "仅用于手动压缩，完成后自动切回原模型。",
        "value": selected,
        "enabledKey": "compactionModelEnabled",
        "enabledValue": enabled,
        "modeKey": "compactionModelMode",
        "modeValue": mode.as_str(),
        // 用户要求策略下拉菜单描述保持简短，在窄弹层中单行显示，不重复外层说明。
        "modeOptions": [
            {
                "value": COMPACTION_MODEL_MODE_ALWAYS,
                "label": "默认使用",
                "description": "手动压缩时始终切换"
            },
            {
                "value": COMPACTION_MODEL_MODE_CACHE_EXPIRED,
                "label": "缓存失效使用",
                "description": "无有效缓存时切换"
            }
        ],
        "readOnly": read_only,
        "readOnlyReason": read_only_reason,
        "options": options
    })
}

fn unsupported_compaction_prompt_row(reason: &str) -> Value {
    // 用户要求所有实例均展示「压缩提示词」，不支持的实例不渲染“设置”按钮，改为右侧文字说明“不支持”。
    json!({
        "id": "compactionPrompt",
        "kind": "text",
        "label": "压缩提示词",
        "group": "缓存与压缩",
        "description": "",
        "value": Value::Null,
        "readOnly": true,
        "readOnlyReason": reason,
        "cliPreview": "不支持",
        "options": [],
        "min": Value::Null,
        "max": 20000,
        "defaultValue": Value::Null
    })
}

fn clear_codex_static_auto_compact(text: &str) -> Result<String, ApiError> {
    let mut document = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
    set_toml(
        document.as_item_mut(),
        &["model_auto_compact_token_limit"],
        None,
    )?;
    Ok(toml_output(text, &document))
}

async fn save_preference(
    directory: &Path,
    instance: &str,
    key: &str,
    value: &Value,
    expected: &str,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let (mut document, revision) = preferences(directory)?;
    if revision != expected {
        return Err(ApiError::new(409, "实例偏好已变化，请重新读取后再保存"));
    }
    let instances = document["instances"].as_object_mut().unwrap();
    let entry = instances.entry(instance).or_insert_with(|| json!({}));
    let entry = entry
        .as_object_mut()
        .ok_or_else(|| ApiError::new(422, "实例偏好格式无效，未覆盖原文件"))?;
    if value.is_null() {
        entry.remove(key);
    } else {
        entry.insert(key.to_owned(), value.clone());
    }
    let updated_entry = Value::Object(entry.clone());
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::authorization_error)?;
    permit
        .commit(|| crate::storage::Database::open(directory)?.write_checked(
            crate::storage::Domain::InstancePreferences, document, Some(expected.into())))
        .map_err(super::authorization_error)?;
    // 同步镜像当前激活接入方案的独立偏好（隐藏模型、上下文大小、自动压缩阈值等），方便后续多账号/API 切换零丢失。
    let _ = crate::account_profile::sync_active_profile_preference(directory, instance, &updated_entry);
    Ok(())
}

async fn claude_help(config: &super::claude::WslConfig) -> Result<String, ApiError> {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let cache = CLAUDE_HELP.get_or_init(|| Mutex::new(BTreeMap::new()));
    if let Some((at, text)) = cache.lock().await.get(&key)
        && at.elapsed() < Duration::from_secs(60)
    {
        return Ok(text.clone());
    }
    config
        .validate()
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    // 用户要求能力查询只走所属实例原生 CLI（本机或 WSL），并固定在对应用户 Home 目录，不加载项目上下文。
    let mut command = super::claude::Claude::home_command(config)
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    command.arg("--help");
    let text = String::from_utf8(super::preferences::output(command).await?)
        .map_err(|_| ApiError::new(503, "Claude CLI 帮助返回格式无效"))?;
    cache
        .lock()
        .await
        .insert(key, (Instant::now(), text.clone()));
    Ok(text)
}

async fn claude_option_capabilities(config: &super::claude::WslConfig) -> Result<Value, ApiError> {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let cache = CLAUDE_OPTIONS.get_or_init(|| Mutex::new(BTreeMap::new()));
    if let Some((at, value)) = cache.lock().await.get(&key)
        && at.elapsed() < Duration::from_secs(60)
    {
        return Ok(value.clone());
    }
    config
        .validate()
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    let probe = CLAUDE_BOOLEAN_OPTIONS
        .iter()
        .map(|key| ((*key).to_owned(), json!("__elves_type_probe__")))
        .collect::<serde_json::Map<_, _>>();
    let mut command = super::claude::Claude::home_command(config)
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    // doctor 只检查配置；临时命令行覆盖用于确认字段类型，不写用户配置、不创建模型请求或会话。
    command.args([
        "--settings",
        &serde_json::to_string(&probe).unwrap(),
        "doctor",
    ]);
    let output = String::from_utf8(super::preferences::output(command).await?)
        .map_err(|_| ApiError::new(503, "Claude 配置能力检查返回格式无效"))?;
    let mut value = json!({});
    for field in CLAUDE_BOOLEAN_OPTIONS {
        value[*field] = json!(output.lines().any(|line| {
            line.contains(&format!("› {field}: Expected boolean"))
                && line.contains("received string")
        }));
    }
    // 不返回 doctor 原文；其中可能包含账号、路径、命令和其他原生配置。
    cache
        .lock()
        .await
        .insert(key, (Instant::now(), value.clone()));
    Ok(value)
}

pub(super) fn native_document(backend: &str, text: &str) -> Result<Value, ApiError> {
    if backend == "codex" {
        let value = toml::from_str::<toml::Value>(text)
            .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
        serde_json::to_value(value).map_err(|_| ApiError::new(422, "Codex 配置格式无效"))
    } else {
        let value = if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .map_err(|_| ApiError::new(422, "Claude 配置格式无效，未覆盖原文件"))?
        };
        if !value.is_object() {
            return Err(ApiError::new(422, "Claude 配置必须为 JSON 对象"));
        }
        Ok(value)
    }
}

const CLAUDE_SKILL_OVERRIDE_STATES: &[&str] =
    &["on", "name-only", "user-invocable-only", "off"];

fn claude_skill_name(id: &str) -> Option<&str> {
    let name = id.strip_prefix("claude-skill:")?;
    (!name.is_empty()
        && name.len() <= 256
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '-' | '_' | ':' | '.')))
    .then_some(name)
}

fn claude_skill_override_state<'a>(
    document: &'a Value,
    name: &str,
) -> Result<&'a str, ApiError> {
    let overrides = &document["skillOverrides"];
    if overrides.is_null() {
        return Ok("on");
    }
    let overrides = overrides.as_object().ok_or_else(|| {
        ApiError::new(422, "Claude skillOverrides 配置格式无效，未覆盖原文件")
    })?;
    let Some(value) = overrides.get(name) else {
        return Ok("on");
    };
    let state = value.as_str().filter(|state| {
        CLAUDE_SKILL_OVERRIDE_STATES.contains(state)
    });
    state.ok_or_else(|| ApiError::new(422, "Claude Skill 覆盖状态无效，未覆盖原文件"))
}

fn decorate_claude_skill_inventory(
    inventory: &mut Value,
    document: &Value,
) -> Result<(), ApiError> {
    let Some(rows) = inventory["data"].as_array_mut() else {
        return Err(ApiError::new(503, "Claude Skill 列表格式无效"));
    };
    for row in rows {
        let Some(name) = row["name"].as_str() else {
            continue;
        };
        let state = claude_skill_override_state(document, name)?;
        let plugin = row["scope"] == "plugin";
        row["override"] = json!(state);
        row["enabled"] = json!(state != "off");
        row["canToggle"] = json!(!plugin);
        if plugin {
            row["readOnlyReason"] = json!("插件 Skill 由插件管理");
        }
    }
    Ok(())
}

fn json_output(original: &str, document: &Value) -> String {
    let ending = if original.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut output = serde_json::to_string_pretty(document)
        .expect("JSON 配置文档序列化不应失败")
        .replace('\n', ending);
    if original.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    output.push_str(ending);
    output
}

fn updated_claude_skill_override(text: &str, change: &Value) -> Result<String, ApiError> {
    let change = change
        .as_object()
        .filter(|change| change.len() == 2)
        .ok_or_else(|| ApiError::new(400, "Claude Skill 开关参数无效"))?;
    let id = change
        .get("id")
        .and_then(Value::as_str)
        .and_then(claude_skill_name)
        .ok_or_else(|| ApiError::new(400, "请选择当前实例的 Claude Skill"))?;
    let enabled = change
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| ApiError::new(400, "Claude Skill 开关必须为布尔值"))?;
    let mut document = native_document("claude", text)?;
    let root = document
        .as_object_mut()
        .ok_or_else(|| ApiError::new(422, "Claude 配置必须为 JSON 对象"))?;
    if enabled {
        let remove_overrides = if let Some(overrides) = root.get_mut("skillOverrides") {
            let overrides = overrides.as_object_mut().ok_or_else(|| {
                ApiError::new(422, "Claude skillOverrides 配置格式无效，未覆盖原文件")
            })?;
            overrides.remove(id);
            overrides.is_empty()
        } else {
            false
        };
        if remove_overrides {
            root.remove("skillOverrides");
        }
    } else {
        let overrides = root
            .entry("skillOverrides")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| {
                ApiError::new(422, "Claude skillOverrides 配置格式无效，未覆盖原文件")
            })?;
        overrides.insert(id.to_owned(), json!("off"));
    }
    Ok(json_output(text, &document))
}

fn optional_bool(value: &Value) -> Result<Value, ApiError> {
    if value.is_null() || value.is_boolean() {
        Ok(value.clone())
    } else {
        Err(ApiError::new(422, "实例配置中的开关类型无效，未覆盖原配置"))
    }
}

pub(super) fn apply_codex_compaction_default(config: &Value, params: &mut Value) {
    // 用户指定 Codex 默认压缩提示词沿用旧管理器；显式原生提示词或文件配置继续优先，不能改写代理全局设置。
    // 文件路径可能只出现在原生配置层，不能因顶层序列化没有该字段就覆盖用户的提示词文件。
    let native_override = |value: &Value| !value["compact_prompt"].is_null()
        || value["experimental_compact_prompt_file"].as_str().is_some_and(|path| !path.is_empty());
    let effective = config.get("config").unwrap_or(config);
    if native_override(effective)
        || config["layers"].as_array().into_iter().flatten()
            .any(|layer| native_override(&layer["config"]))
    {
        return;
    }
    if !params["config"].is_object() {
        params["config"] = json!({});
    }
    if params["config"]["compact_prompt"].is_null() {
        params["config"]["compact_prompt"] =
            json!(elves_core::assets::DEFAULT_COMPACTION_PROMPT);
    }
}

fn general_view(backend: &str, document: &Value) -> Result<Value, ApiError> {
    if backend == "codex" {
        let legacy_agents = optional_bool(&document["features"]["multi_agent"])?;
        let v2_agents = optional_bool(&document["features"]["multi_agent_v2"]["enabled"])?;
        let agents = if legacy_agents == true || v2_agents == true {
            json!(true)
        } else if legacy_agents == false && v2_agents == false {
            json!(false)
        } else {
            Value::Null
        };
        // 用户要求记忆区对齐 Codex App：第二项「允许从使用工具的聊天中生成记忆」映射官方 memories.disable_on_external_context
        //（兼顾旧键 no_memories_if_mcp_or_web_search），反向语义且原生未设置时默认为允许（true）。
        let disable_external = optional_bool(&document["memories"]["disable_on_external_context"])?;
        let legacy_no_tools =
            optional_bool(&document["memories"]["no_memories_if_mcp_or_web_search"])?;
        let memories_allow_tools = match disable_external.as_bool().or_else(|| legacy_no_tools.as_bool()) {
            Some(disabled) => json!(!disabled),
            None => json!(true),
        };
        let check_update = optional_bool(&document["check_for_update_on_startup"])?;
        let disable_auto_update = check_update.as_bool() == Some(false);
        Ok(json!({
            "todo":optional_bool(&document["tools"]["update_plan"]["enabled"])?,
            "memories":optional_bool(&document["features"]["memories"])?,
            "memoriesAllowTools":memories_allow_tools,
            "multiAgent":agents,
            "goals":optional_bool(&document["features"]["goals"])?,
            "disableAutoUpdate":disable_auto_update
        }))
    } else {
        Ok(json!({
            "awaySummaryEnabled":optional_bool(&document["awaySummaryEnabled"])?,
            "promptSuggestionEnabled":optional_bool(&document["promptSuggestionEnabled"])?,
            "disableAutoUpdate":parse_claude_disable_auto_updater(document)
        }))
    }
}

fn set_toml(
    item: &mut toml_edit::Item,
    path: &[&str],
    value: Option<toml_edit::Value>,
) -> Result<(), ApiError> {
    let table = item
        .as_table_like_mut()
        .ok_or_else(|| ApiError::new(422, "原生配置结构不兼容，未覆盖原文件"))?;
    let key = path[0];
    if path.len() == 1 {
        if let Some(mut value) = value {
            if let Some(original) = table.get(key).and_then(toml_edit::Item::as_value) {
                *value.decor_mut() = original.decor().clone();
            }
            // 已有键直接替换值，保留键本身的前缀注释；insert 会重建键并丢失模型前的注释。
            if let Some(original) = table.get_mut(key) {
                *original = toml_edit::Item::Value(value);
            } else {
                table.insert(key, toml_edit::Item::Value(value));
            }
        } else {
            table.remove(key);
        }
    } else {
        if !table.contains_key(key) {
            if value.is_none() {
                return Ok(());
            }
            let mut child = toml_edit::Table::new();
            child.set_implicit(true);
            table.insert(key, toml_edit::Item::Table(child));
        }
        set_toml(table.get_mut(key).unwrap(), &path[1..], value)?;
    }
    Ok(())
}

fn toml_output(original: &str, document: &toml_edit::DocumentMut) -> String {
    // 原生配置编辑必须保留 BOM 和换行格式；常规设置与 MCP 共用，避免 toml_edit 渲染时丢失这些信息。
    let mut output = document.to_string();
    if original.contains("\r\n") {
        output = output.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if original.starts_with('\u{feff}') && !output.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    output
}

fn updated_native(
    backend: &str,
    section: &str,
    text: &str,
    changes: &Value,
) -> Result<String, ApiError> {
    let changes = changes
        .as_object()
        .filter(|changes| !changes.is_empty() && changes.len() <= 4)
        .ok_or_else(|| ApiError::new(400, "请选择需要保存的设置"))?;
    if backend == "codex" {
        let mut document = text
            .parse::<toml_edit::DocumentMut>()
            .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
        for (key, value) in changes {
            if options::apply_codex(&mut document, section, key, value)? {
                continue;
            }
            if section == "general" && key == "contextWindow" {
                let window = validate_context_window("codex", value)?;
                let replacement = window.map(|tokens| toml_edit::Value::from(tokens as i64));
                set_toml(document.as_item_mut(), &["model_context_window"], replacement)?;
                continue;
            }
            if section == "general" && key == "disableAutoUpdate" {
                // 用户要求（2026-12-06）：Codex 禁用自动升级写入原生 check_for_update_on_startup = false，
                // 关闭开关时移除该键恢复原生默认（true）。
                let disabled = value
                    .as_bool()
                    .ok_or_else(|| ApiError::new(400, "禁用自动升级开关必须为布尔值"))?;
                let replacement = if disabled {
                    Some(toml_edit::Value::from(false))
                } else {
                    None
                };
                set_toml(
                    document.as_item_mut(),
                    &["check_for_update_on_startup"],
                    replacement,
                )?;
                continue;
            }
            if section == "general" && key == "memoriesAllowTools" {
                // 允许工具聊天生成记忆与 Codex 官方字段 memories.disable_on_external_context 语义相反，
                // 写入时同步清理旧别名 memories.no_memories_if_mcp_or_web_search，避免双键冲突。
                let replacement = if value.is_null() {
                    None
                } else {
                    let allow = value
                        .as_bool()
                        .ok_or_else(|| ApiError::new(400, "记忆开关必须为布尔值"))?;
                    Some(toml_edit::Value::from(!allow))
                };
                set_toml(
                    document.as_item_mut(),
                    &["memories", "disable_on_external_context"],
                    replacement,
                )?;
                set_toml(
                    document.as_item_mut(),
                    &["memories", "no_memories_if_mcp_or_web_search"],
                    None,
                )?;
                continue;
            }
            // 用户要求移除设置页「实例默认值」，不再通过实例设置改写原生 model / model_reasoning_effort。
            let path: &[&str] = match (section, key.as_str()) {
                ("general", "todo") => &["tools", "update_plan", "enabled"],
                ("general", "memories") => &["features", "memories"],
                ("general", "multiAgent") => &["features", "multi_agent_v2", "enabled"],
                ("general", "goals") => &["features", "goals"],
                ("hooks", "enabled") => &["features", "hooks"],
                _ => return Err(ApiError::new(400, "不支持的 Codex 实例设置")),
            };
            let replacement = if value.is_null() {
                None
            } else {
                Some(toml_edit::Value::from(
                    value
                        .as_bool()
                        .ok_or_else(|| ApiError::new(400, "开关必须为布尔值"))?,
                ))
            };
            // 用户要求 Todo、记忆、子智能体和目标模式按实例控制；保留原文件注释及所有其他配置。
            if section == "general" && key == "multiAgent" {
                // 当前 CLI 同时提供两代子智能体；总开关关闭两者，不能只关闭 V2 后回退旧版。
                set_toml(
                    document.as_item_mut(),
                    &["features", "multi_agent"],
                    replacement.clone(),
                )?;
            }
            set_toml(document.as_item_mut(), path, replacement)?;
        }
        Ok(toml_output(text, &document))
    } else {
        let mut document = native_document(backend, text)?;
        let root = document.as_object_mut().unwrap();
        if (changes.contains_key("autoCompactPercent")
            || changes.contains_key("contextWindow")
            || changes.contains_key("promptCacheTtl")
            || changes.contains_key("disableAutoUpdate"))
            && changes.len() != 1
        {
            return Err(ApiError::new(400, "该实例设置需要单独保存"));
        }
        for (key, value) in changes {
            if !options::claude_boolean(section, key, value) {
                match (section, key.as_str()) {
                    ("general", "awaySummaryEnabled") if value.is_boolean() => {}
                    ("general", "promptSuggestionEnabled")
                        if value.is_null() || value.is_boolean() => {}
                    ("general", "autoCompactPercent") => {
                        let percent = validate_auto_compact_percent("claude", value)?;
                        match percent {
                            None => {
                                if let Some(env_value) = root.get_mut("env") {
                                    let env = env_value.as_object_mut().ok_or_else(|| {
                                        ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件")
                                    })?;
                                    env.remove("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE");
                                    if env.is_empty() {
                                        root.remove("env");
                                    }
                                }
                            }
                            Some(pct) => {
                                let env = root
                                    .entry("env")
                                    .or_insert_with(|| json!({}))
                                    .as_object_mut()
                                    .ok_or_else(|| {
                                        ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件")
                                    })?;
                                env.insert(
                                    "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE".into(),
                                    json!(pct.to_string()),
                                );
                            }
                        }
                        continue;
                    }
                    ("general", "contextWindow") => {
                        let window = validate_context_window("claude", value)?;
                        match window {
                            None => {
                                if let Some(env_value) = root.get_mut("env") {
                                    let env = env_value.as_object_mut().ok_or_else(|| {
                                        ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件")
                                    })?;
                                    env.remove("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
                                    if env.is_empty() {
                                        root.remove("env");
                                    }
                                }
                            }
                            Some(tokens) => {
                                let env = root
                                    .entry("env")
                                    .or_insert_with(|| json!({}))
                                    .as_object_mut()
                                    .ok_or_else(|| {
                                        ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件")
                                    })?;
                                env.insert(
                                    "CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(),
                                    json!(tokens.to_string()),
                                );
                            }
                        }
                        continue;
                    }
                    ("general", "promptCacheTtl") => {
                        let ttl = validate_prompt_cache_ttl(value)?;
                        // 清理顶层同名 promptCacheTtl，防止清空 env 后旧顶层键继续生效。
                        root.remove("promptCacheTtl");
                        match ttl {
                            None => {
                                if let Some(env_value) = root.get_mut("env") {
                                    let env = env_value.as_object_mut().ok_or_else(|| {
                                        ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件")
                                    })?;
                                    env.remove("CLAUDE_CODE_PROMPT_CACHE_TTL");
                                    if env.is_empty() {
                                        root.remove("env");
                                    }
                                }
                            }
                            Some(ttl) => {
                                let env = root
                                    .entry("env")
                                    .or_insert_with(|| json!({}))
                                    .as_object_mut()
                                    .ok_or_else(|| {
                                        ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件")
                                    })?;
                                env.insert("CLAUDE_CODE_PROMPT_CACHE_TTL".into(), json!(ttl));
                            }
                        }
                        continue;
                    }
                    ("general", "disableAutoUpdate") => {
                        let disabled = value
                            .as_bool()
                            .ok_or_else(|| ApiError::new(400, "禁用自动升级开关必须为布尔值"))?;
                        if !disabled {
                            if let Some(env_value) = root.get_mut("env") {
                                let env = env_value.as_object_mut().ok_or_else(|| {
                                    ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件")
                                })?;
                                env.remove("DISABLE_AUTOUPDATER");
                                if env.is_empty() {
                                    root.remove("env");
                                }
                            }
                        } else {
                            let env = root
                                .entry("env")
                                .or_insert_with(|| json!({}))
                                .as_object_mut()
                                .ok_or_else(|| {
                                    ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件")
                                })?;
                            env.insert("DISABLE_AUTOUPDATER".into(), json!("1"));
                        }
                        continue;
                    }
                    ("hooks", "enabled") if value.is_boolean() => {
                        root.insert("disableAllHooks".into(), json!(!value.as_bool().unwrap()));
                        continue;
                    }
                    _ => return Err(ApiError::new(400, "不支持的 Claude 实例设置")),
                }
            }
            if value.is_null() {
                root.remove(key);
            } else {
                root.insert(key.clone(), value.clone());
            }
        }
        Ok(json_output(text, &document))
    }
}

fn extension_view(section: &str, backend: &str, document: &Value) -> Result<Value, ApiError> {
    // 扩展页只返回名称、状态和数量，不把 MCP 环境变量、Header 或 Hook 命令及其中凭据发送给网页。
    if backend == "claude" {
        let disabled = optional_bool(&document["disableAllHooks"])?;
        let rows =
            if section == "hooks" {
                document["hooks"].as_object().into_iter().flatten().map(|(event, rules)| json!({
                "id":event,"name":event,
                "description":format!("{} 条匹配规则",rules.as_array().map_or(0,Vec::len)),
                "canToggle":false
            })).collect::<Vec<_>>()
            } else {
                vec![]
            };
        return Ok(json!({"data":rows,
            "enabled":disabled.as_bool().map(|disabled|!disabled),
            "message":"仅显示所选实例用户级配置；项目、插件和组织策略继续由原生 CLI 管理。"}));
    }
    Ok(match section {
        "mcp" => {
            if let Some(servers) = document["mcp_servers"].as_object() {
                for value in servers.values() {
                    optional_bool(&value["enabled"])?;
                }
            }
            let rows = document["mcp_servers"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(name, value)| {
                    json!({
                        "id":name,"name":name,"enabled":value["enabled"],"canToggle":true,
                        // 用户要求 MCP 读取后明确显示开关：原生 CLI 未配置 enabled 时默认开启，原值仍保留空值以说明继承来源。
                        "defaultEnabled":true,
                        "transport":if value["command"].is_string() {"stdio"} else if value["url"].is_string() {"http"} else {"未指定连接方式"}
                    })
                })
                .collect::<Vec<_>>();
            // MCP 列表不显示常规说明，仍只展示用户级配置，不接管项目或插件服务。
            json!({"data":rows})
        }
        "hooks" => {
            let rows = document["hooks"]["state"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(name, value)| {
                    json!({
                        "id":name,"name":name,"enabled":value["enabled"].as_bool()
                    })
                })
                .collect::<Vec<_>>();
            json!({"data":rows,"enabled":optional_bool(&document["features"]["hooks"])?})
        }
        _ => json!({"data":[]}),
    })
}

fn updated_mcp(text: &str, change: &Value) -> Result<String, ApiError> {
    let id = change["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 200)
        .ok_or_else(|| ApiError::new(400, "请选择当前实例的 MCP 服务"))?;
    let enabled = change["enabled"]
        .as_bool()
        .ok_or_else(|| ApiError::new(400, "MCP 开关必须为布尔值"))?;
    let original = native_document("codex", text)?;
    if !original["mcp_servers"]
        .as_object()
        .is_some_and(|servers| servers.get(id).is_some_and(Value::is_object))
    {
        return Err(ApiError::new(409, "MCP 服务已不在当前实例中，请重新读取"));
    }
    let mut document = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
    set_toml(
        document.as_item_mut(),
        &["mcp_servers", id, "enabled"],
        Some(toml_edit::Value::from(enabled)),
    )?;
    Ok(toml_output(text, &document))
}

async fn claude_mcp(
    state: &WebState,
    config: &super::claude::WslConfig,
    authorization: &HarnessAuthorization,
) -> Result<Value, ApiError> {
    if state.settings.read_only {
        return Ok(json!({"data":[],"message":
            "只读访问不会启动 Claude MCP 健康检查，请在该实例的原生 CLI 中查看。"}));
    }
    let mut command = super::claude::Claude::home_command(config)
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    command
        .args(["mcp", "list"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // CLI 会检测已批准的 MCP；派发前再次检查写保护，不能在授权变成只读后启动本机工具进程。
    let probe = state
        .controller
        .authorization(authorization.device.clone(), Some("probeInstanceSettings"));
    let permit = probe
        .prepare_dispatch()
        .await
        .map_err(super::authorization_error)?;
    let child = permit
        .commit(|| Ok(command.spawn()?))
        .map_err(super::authorization_error)?;
    let output = tokio::time::timeout(Duration::from_secs(25), child.wait_with_output())
        .await
        .map_err(|_| ApiError::new(504, "Claude MCP 检查超时，请在该实例原生 CLI 中核对"))?
        .map_err(|_| ApiError::new(503, "无法读取所选 Claude 实例的 MCP 列表"))?;
    if !output.status.success() || output.stdout.len() > 64 * 1024 {
        return Err(ApiError::new(
            503,
            "Claude CLI 未成功返回 MCP 列表，请在该实例原生 CLI 中核对",
        ));
    }
    let text = String::from_utf8(output.stdout)
        .map_err(|_| ApiError::new(503, "Claude MCP 列表编码无效"))?;
    let rows = text
        .lines()
        .filter_map(|line| {
            let (name, status) = line.trim().split_once(": ")?;
            if name.is_empty()
                || name.len() > 160
                || !name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_.@/-".contains(c))
            {
                return None;
            }
            let status = if status.contains("Connected") {
                "已连接"
            } else if status.contains("Pending approval") {
                "等待原生批准"
            } else if status.contains("Failed") {
                "连接失败"
            } else if status.to_ascii_lowercase().contains("authentication") {
                "需要登录"
            } else if status.to_ascii_lowercase().contains("disabled") {
                "已关闭"
            } else {
                return None;
            };
            // 不转发 CLI 原文：命令、URL、环境和 Header 可能包含凭据，只返回受限名称和状态。
            Some(json!({"id":name,"name":name,"description":status,"canToggle":false}))
        })
        .collect::<Vec<_>>();
    if rows.is_empty() && !text.to_ascii_lowercase().contains("no mcp servers") {
        return Err(ApiError::new(
            503,
            "Claude CLI 返回的 MCP 列表格式尚未支持，未将其显示为空列表",
        ));
    }
    Ok(json!({"data":rows,"message":
        "由所选实例的 Claude CLI 返回；服务增删和项目授权继续在同一 CLI 中管理。"}))
}

async fn model_catalog(
    state: &WebState,
    instance: &str,
    authorization: &HarnessAuthorization,
    force_reload: bool,
) -> Result<Value, ApiError> {
    let value = state
        .controller
        .call_authorized(
            "models",
            json!({"instanceId":instance,"includeAvailable":true,"forceReload":force_reload}),
            authorization,
        )
        .await
        .map_err(super::authorization_error)?;
    super::native_result(value)
}

async fn save_native(
    target: &ConfigFile,
    text: &str,
    revision: &str,
    payload: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    if payload["expectedRevision"] != revision {
        return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
    }
    let output = if target.backend == "codex" && payload["section"] == "mcp" {
        let changes = payload["settings"].as_object().unwrap();
        if changes.len() != 1 || !changes.contains_key("server") {
            return Err(ApiError::new(400, "只允许切换已有 MCP 服务"));
        }
        updated_mcp(text, &changes["server"])?
    } else {
        updated_native(
            &target.backend,
            payload["section"].as_str().unwrap_or("general"),
            text,
            &payload["settings"],
        )?
    };
    let native_changes = if target.backend == "claude" && payload["section"] == "hooks" {
        json!({"disableAllHooks":!payload["settings"]["enabled"].as_bool().unwrap()})
    } else {
        payload["settings"].clone()
    };
    permissions::save_settings_file(target, &output, &native_changes, revision, authorization).await
}

async fn settings_capabilities(
    state: &WebState,
    target: &ConfigFile,
    instance: &str,
    section: &str,
) -> (Value, Value, String) {
    let mut capabilities = json!({});
    let mut native_features = json!({});
    let mut capability_error = String::new();
    if matches!(section, "general" | "models")
        && let Some(config) = &target.claude_config
    {
        // CLI 能力读取失败时仍保留已接入的回顾配置；未确认的新选项禁用，并把失败原因返回页面。
        let help = match claude_help(config).await {
            Ok(help) => help,
            Err(error) => {
                capability_error = error.message;
                String::new()
            }
        };
        capabilities = json!({
            "promptSuggestions":help.contains("--prompt-suggestions")
        });
        if section == "general" && help.contains("--settings") && help.contains("doctor") {
            match claude_option_capabilities(config).await {
                Ok(value) => capabilities["extraSettings"] = value,
                Err(error) => {
                    if !capability_error.is_empty() {
                        capability_error.push(' ');
                    }
                    capability_error.push_str(&error.message);
                }
            }
        }
    }
    if target.backend == "codex"
        && instance == "codex:local"
        && ["general", "models"].contains(&section)
    {
        match state.controller.harness.settings_features().await {
            Ok(value) => native_features = value,
            Err(_) => capability_error = "所选 Codex 原生引擎未成功返回特性目录，压缩本地聊天历史暂不可修改，请重新读取。".into(),
        }
    }
    (capabilities, native_features, capability_error)
}

#[allow(clippy::too_many_arguments)]
async fn antigravity_settings(
    state: &WebState,
    target: &ConfigFile,
    environment: &super::preferences::Environment,
    instance: &str,
    section: &str,
    write: bool,
    can_configure_desktop_api: bool,
    allow_account_probe: bool,
    payload: &Value,
    authorization: &HarnessAuthorization,
    upgrade_result: Option<Value>,
    install_result: Option<Value>,
    force_reload: bool,
) -> Result<Value, ApiError> {
    let gemini_root = target
        .antigravity_root
        .as_deref()
        .ok_or_else(|| ApiError::new(404, "无法确认该 Antigravity 实例的配置目录"))?;
    let directory = &state.controller.state_dir;
    let model_settings = target.installed && matches!(section, "general" | "models");
    let mut capability_error = String::new();
    let (catalog_result, version_result) = tokio::join!(
        async {
            if model_settings {
                Some(model_catalog(state, instance, authorization, force_reload).await)
            } else {
                None
            }
        },
        async {
            if target.installed && section == "general" {
                match target.antigravity_config.as_ref() {
                    Some(config) => Some(antigravity_version(config, force_reload).await),
                    None => Some(Err("未找到当前 Antigravity CLI 可执行路径".to_owned())),
                }
            } else {
                None
            }
        }
    );
    let version_tuple: Option<Result<(u64, u64, u64), String>> = version_result
        .as_ref()
        .map(|res| res.as_ref().map(|(tuple, _)| *tuple).map_err(Clone::clone));
    let catalog = match catalog_result {
        Some(Ok(value)) => Some(value),
        Some(Err(failure)) if section == "general" => {
            capability_error = format!("无法读取当前 Antigravity 实例模型目录：{}", failure.message);
            None
        }
        Some(Err(failure)) => return Err(failure),
        None => None,
    };

    let _serial = permissions::CONFIG_WRITE
        .get_or_init(|| Mutex::new(()))
        .lock()
        .await;
    let mut updated = false;

    if write {
        let changes = payload["settings"]
            .as_object()
            .filter(|changes| !changes.is_empty())
            .ok_or_else(|| ApiError::new(400, "请选择需要保存的设置"))?;
        match section {
            "general" | "models" => {
                if changes.contains_key("hiddenModelIds") {
                    if changes.len() != 1 || !changes["hiddenModelIds"].is_array() {
                        return Err(ApiError::new(
                            400,
                            "模型显示设置仅支持单独修改当前 Antigravity 实例的隐藏名单",
                        ));
                    }
                    let ids = hidden_model_ids(&changes["hiddenModelIds"])?;
                    let (preference, _) = preferences(directory)?;
                    let previous =
                        hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
                    validate_hidden_model_selection(&ids, &previous, catalog.as_ref())?;
                    save_preference(
                        directory,
                        instance,
                        "hiddenModelIds",
                        &json!(ids),
                        payload["expectedPreferenceRevision"]
                            .as_str()
                            .unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("contextWindow") {
                    if section != "general" || changes.len() != 1 {
                        return Err(ApiError::new(400, "上下文大小需要单独保存"));
                    }
                    let version = version_tuple
                        .as_ref()
                        .ok_or_else(|| ApiError::new(409, "当前 Antigravity 实例不支持上下文大小"))?;
                    let (blocked, reason) =
                        antigravity_auto_compact_version_gate(version, "上下文大小");
                    if blocked {
                        return Err(ApiError::new(
                            409,
                            reason.unwrap_or_else(|| "当前 Antigravity 实例不支持上下文大小".into()),
                        ));
                    }
                    validate_context_window("antigravity", &changes["contextWindow"])?;
                    save_preference(
                        directory,
                        instance,
                        "contextWindow",
                        &changes["contextWindow"],
                        payload["expectedPreferenceRevision"]
                            .as_str()
                            .unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("autoCompactPercent") {
                    if section != "general" || changes.len() != 1 {
                        return Err(ApiError::new(400, "自动压缩阈值需要单独保存"));
                    }
                    let version = version_tuple
                        .as_ref()
                        .ok_or_else(|| ApiError::new(409, "当前 Antigravity 实例不支持自动压缩阈值"))?;
                    let (blocked, reason) =
                        antigravity_auto_compact_version_gate(version, "自动压缩阈值");
                    if blocked {
                        return Err(ApiError::new(
                            409,
                            reason.unwrap_or_else(|| "当前 Antigravity 实例不支持自动压缩阈值".into()),
                        ));
                    }
                    validate_auto_compact_percent("antigravity", &changes["autoCompactPercent"])?;
                    save_preference(
                        directory,
                        instance,
                        "autoCompactPercent",
                        &changes["autoCompactPercent"],
                        payload["expectedPreferenceRevision"]
                            .as_str()
                            .unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("compactionModelEnabled") {
                    if section != "general" || changes.len() != 1 {
                        return Err(ApiError::new(400, "手动压缩模型开关需要单独保存"));
                    }
                    let enabled = changes["compactionModelEnabled"]
                        .as_bool()
                        .ok_or_else(|| ApiError::new(400, "手动压缩模型开关必须为布尔值"))?;
                    save_preference(
                        directory,
                        instance,
                        "compactionModelEnabled",
                        &json!(enabled),
                        payload["expectedPreferenceRevision"]
                            .as_str()
                            .unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("compactionModel") {
                    if section != "general" || changes.len() != 1 {
                        return Err(ApiError::new(400, "手动压缩模型需要单独保存"));
                    }
                    let parsed = parse_compaction_model(&changes["compactionModel"])?;
                    validate_compaction_model_choice(parsed.as_deref(), catalog.as_ref())?;
                    let stored = parsed.map(Value::from).unwrap_or(Value::Null);
                    save_preference(
                        directory,
                        instance,
                        "compactionModel",
                        &stored,
                        payload["expectedPreferenceRevision"]
                            .as_str()
                            .unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("compactionModelMode") {
                    if section != "general" || changes.len() != 1 {
                        return Err(ApiError::new(400, "手动压缩模型策略需要单独保存"));
                    }
                    let mode = parse_compaction_model_mode(&changes["compactionModelMode"])?;
                    // 显式保存用户选定的策略，避免后续调整模型或开关时覆盖已设置的策略。
                    save_preference(
                        directory,
                        instance,
                        "compactionModelMode",
                        &json!(mode.as_str()),
                        payload["expectedPreferenceRevision"]
                            .as_str()
                            .unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("disableAutoUpdate") {
                    if section != "general" || changes.len() != 1 {
                        return Err(ApiError::new(400, "禁用自动升级开关需要单独保存"));
                    }
                    let disabled = changes["disableAutoUpdate"]
                        .as_bool()
                        .ok_or_else(|| ApiError::new(400, "禁用自动升级开关必须为布尔值"))?;
                    // 用户要求（2026-12-06）：Antigravity 禁用自动升级持久化到实例偏好，调度层跳过启动/空闲自动 agy update。
                    save_preference(
                        directory,
                        instance,
                        "disableAutoUpdate",
                        &json!(disabled),
                        payload["expectedPreferenceRevision"]
                            .as_str()
                            .unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("persistentSideThreads") {
                    if section != "general" || changes.len() != 1 || !changes["persistentSideThreads"].is_boolean() {
                        return Err(ApiError::new(400, "持久侧边开关需要单独保存布尔值"));
                    }
                    if changes["persistentSideThreads"] == true {
                        let side_supported = catalog
                            .as_ref()
                            .and_then(|c| c["nativeCapabilities"]["side"].as_bool())
                            .or(match target.antigravity_config.as_ref() {
                                Some(cfg) => state.controller.antigravity.cached_side_support(cfg).await,
                                None => None,
                            });
                        if side_supported == Some(false) {
                            return Err(ApiError::new(
                                409,
                                "当前 Antigravity CLI 版本不支持侧边会话（需要 ACP session/fork 与 systemPrompt.append 能力），请先升级 agy CLI 后再开启",
                            ));
                        }
                    }
                    // 用户要求（2026-12-07）：Antigravity 持久侧边会话开关与 Codex 共享同一实例偏好键 `persistentSideThreads`（默认关闭）。
                    save_preference(
                        directory,
                        instance,
                        "persistentSideThreads",
                        &changes["persistentSideThreads"],
                        payload["expectedPreferenceRevision"]
                            .as_str()
                            .unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else {
                    return Err(ApiError::new(400, "不支持的 Antigravity 实例设置"));
                }
            }
            "mcp" => {
                if changes.len() != 1 || !changes.contains_key("server") {
                    return Err(ApiError::new(400, "只允许切换已有 Antigravity MCP 服务"));
                }
                super::antigravity::local_store::update_mcp_server_enabled(
                    gemini_root,
                    payload["expectedRevision"].as_str().unwrap_or(""),
                    &changes["server"],
                    authorization,
                )
                .await?;
            }
            "hooks" => {
                if changes.len() != 1 || !changes.contains_key("hook") {
                    return Err(ApiError::new(400, "只允许切换已有 Antigravity 钩子"));
                }
                super::antigravity::local_store::update_hook_enabled(
                    gemini_root,
                    payload["expectedRevision"].as_str().unwrap_or(""),
                    &changes["hook"],
                    authorization,
                )
                .await?;
            }
            "skills" => {
                return Err(ApiError::new(
                    400,
                    "Antigravity Skills 按用户目录自动发现，暂不支持单独开关",
                ));
            }
            _ => return Err(ApiError::new(400, "不支持的 Antigravity 设置分类")),
        }
        if changes.contains_key("contextWindow") || changes.contains_key("autoCompactPercent") {
            // 保存 Antigravity 上下文大小或自动压缩阈值后，立即刷新已打开会话的上下文圆圈，
            // 并关闭该实例空闲中的 agy acp 进程，使下一轮直接以新的 AGY_CLI_AUTO_COMPACT_OVERRIDE 启动。
            state
                .controller
                .antigravity
                .on_context_settings_changed(instance)
                .await;
        }
        state.controller.shared_settings.instance_settings_changed(
            &state.controller,
            instance,
            &payload["settings"],
        );
        updated = true;
    }

    let (preference, preference_revision) = preferences(directory)?;
    let mut extra_settings = Vec::new();
    let (values, revision, path_display, inventory) = match section {
        "general" | "models" => {
            let (_, rev) = permissions::read_file(&target.path)?;
            let hidden = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
            let mut map = json!({
                "hiddenModelIds": hidden,
            });
            if section == "general" && target.installed {
                let version = version_tuple
                    .as_ref()
                    .cloned()
                    .unwrap_or_else(|| Err("未检测到 Antigravity CLI 版本".to_owned()));
                let disable_auto_update = parse_disable_auto_update_pref(
                    &preference["instances"][instance]["disableAutoUpdate"],
                )?;
                let persistent_sides = persistent_sides_enabled(directory, instance)?;
                let (context_value, context_row) = antigravity_context_window_row(
                    &preference["instances"][instance]["contextWindow"],
                    &version,
                )?;
                let (value, row) = antigravity_auto_compact_row(
                    &preference["instances"][instance]["autoCompactPercent"],
                    &version,
                )?;
                let comp_enabled = parse_compaction_model_enabled(
                    &preference["instances"][instance]["compactionModelEnabled"],
                )?;
                let comp_model =
                    parse_compaction_model(&preference["instances"][instance]["compactionModel"])?;
                let comp_mode = parse_compaction_model_mode(
                    &preference["instances"][instance]["compactionModelMode"],
                )?;
                // 缓存与压缩 5 项顺序统一：上下文大小 → 自动压缩阈值 → 缓存时间 → 手动压缩模型 → 压缩提示词。
                map["disableAutoUpdate"] = json!(disable_auto_update);
                map["persistentSideThreads"] = json!(persistent_sides);
                map["contextWindow"] = context_value;
                map["autoCompactPercent"] = value;
                map["promptCacheTtl"] = Value::Null;
                map["compactionModelEnabled"] = json!(comp_enabled);
                map["compactionModel"] = json!(comp_model.as_deref().unwrap_or("session"));
                map["compactionModelMode"] = json!(comp_mode.as_str());
                map["compactionPrompt"] = Value::Null;
                extra_settings.push(context_row);
                extra_settings.push(row);
                extra_settings.push(unsupported_prompt_cache_ttl_row(""));
                extra_settings.push(compaction_model_row(
                    catalog.as_ref(),
                    comp_enabled,
                    comp_model.as_deref(),
                    comp_mode,
                    false,
                    None,
                ));
                extra_settings.push(unsupported_compaction_prompt_row(""));
            }
            (map, rev, target.display.clone(), None)
        }
        "skills" => {
            let (_, rev) = permissions::read_file(&target.path)?;
            let inv = super::antigravity::local_store::scan_local_skills(
                gemini_root,
                target.antigravity_home_root.as_deref(),
            )?;
            (
                json!({}),
                rev,
                format!(
                    "{}/antigravity/skills",
                    target
                        .display
                        .trim_end_matches("/config/config.json")
                        .trim_end_matches(['/', '\\'])
                ),
                Some(inv),
            )
        }
        "mcp" => {
            let (inv, rev) = super::antigravity::local_store::read_mcp_inventory(gemini_root)?;
            (
                json!({}),
                rev,
                format!(
                    "{}/config/mcp_config.json",
                    target
                        .display
                        .trim_end_matches("/config/config.json")
                        .trim_end_matches(['/', '\\'])
                ),
                Some(inv),
            )
        }
        "hooks" => {
            let (inv, rev) = super::antigravity::local_store::read_hooks_inventory(gemini_root)?;
            (
                json!({}),
                rev,
                format!(
                    "{}/config/hooks.json",
                    target
                        .display
                        .trim_end_matches("/config/config.json")
                        .trim_end_matches(['/', '\\'])
                ),
                Some(inv),
            )
        }
        _ => return Err(ApiError::new(400, "实例设置分类无效")),
    };

    drop(_serial);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let (settings_epoch, instance_revision) = state.controller.shared_settings.instance_version();
    let side_supported = catalog
        .as_ref()
        .and_then(|c| c["nativeCapabilities"]["side"].as_bool())
        .or(match target.antigravity_config.as_ref() {
            Some(cfg) => state.controller.antigravity.cached_side_support(cfg).await,
            None => None,
        });
    let mut response = json!({
        "ok": true,
        "instanceId": instance,
        "backend": "antigravity",
        "settingsEpoch": settings_epoch,
        "instanceRevision": instance_revision,
        "path": path_display,
        "revision": revision,
        "preferenceRevision": preference_revision,
        "settings": values,
        "capabilities": {
            "sideThreads": side_supported,
        },
        "capabilityError": capability_error,
        "extraSettings": extra_settings,
        "readOnly": state.settings.read_only,
        "readOnlyReason": "",
        "updated": updated,
    });
    if let Some(cat) = catalog {
        let decorated = decorate_antigravity_model_visibility(directory, instance, cat)?;
        response["models"] = decorated["data"].clone();
    } else if target.installed && matches!(section, "general" | "models") {
        response["models"] = json!([]);
    }
    if let Some(inv) = inventory {
        response["inventory"] = inv;
    }
    if section == "general" {
        if target.installed {
            response["connection"] = api_config::connection_view(
                state,
                instance,
                target,
                &json!({}),
                &preference["instances"][instance],
                can_configure_desktop_api,
                false,
                allow_account_probe,
                force_reload,
            )
            .await;
        }
        let (probed_version, version_error) = match &version_result {
            Some(Ok((_, display))) => (Some(display.clone()), String::new()),
            Some(Err(err)) => (None, err.clone()),
            None => (None, String::new()),
        };
        let probed = runtime::ProbedRuntime {
            path: if target.installed {
                target
                    .antigravity_config
                    .as_ref()
                    .map(|c| c.executable.clone())
                    .unwrap_or_default()
            } else {
                String::new()
            },
            version: probed_version,
            version_error,
        };
        let active_sessions = if target.installed {
            state
                .controller
                .antigravity
                .active_session_count(instance)
                .await
        } else {
            0
        };
        response["runtime"] = runtime::build_runtime_view(
            state,
            target,
            environment,
            instance,
            probed,
            active_sessions,
        )
        .await;
        if let Some(upgrade) = upgrade_result {
            response["upgradeResult"] = upgrade;
        }
        if let Some(install) = install_result {
            response["installResult"] = install;
        }
    }
    Ok(response)
}

async fn settings_inner(
    state: &WebState,
    device: Device,
    payload: Value,
    read_only_channel: bool,
) -> Result<Value, ApiError> {
    let instance = payload["instanceId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 160)
        .ok_or_else(|| ApiError::new(400, "请选择会话实例"))?;
    let section = payload["section"].as_str().unwrap_or("general");
    if !["general", "models", "skills", "mcp", "hooks"].contains(&section) {
        return Err(ApiError::new(400, "实例设置分类无效"));
    }
    let operation = payload["operation"].as_str().unwrap_or("read");
    let write = match operation {
        "read" => false,
        "save" | "resetMemories" | "checkUpdate" | "upgrade" | "install" | "login" => true,
        _ => return Err(ApiError::new(400, "实例设置操作无效")),
    };
    if write && read_only_channel {
        return Err(ApiError::new(400, "只读通道不支持修改实例设置"));
    }
    if write && state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    let can_configure_desktop_api = api_config::desktop_api_writable(state, &device);
    let allow_account_probe =
        !write && (device.key_id == crate::desktop::DEVICE_KEY_ID || !state.settings.read_only);
    let authorization = state
        .controller
        .authorization(device, write.then_some("setInstanceSettings"));
    if write {
        // 必须在任何环境探测、安装脚本、升级或停服操作前完成动态访问策略与设备授权核验，
        // 防止运行期切换为只读或设备撤销后绕过鉴权执行本机脚本。
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
    }
    let mut force_reload = payload["forceReload"] == true;
    let mut environments =
        super::preferences::detect(&state.controller.state_dir, force_reload).await;
    let mut target = permissions::config_target(&environments, instance)?;
    let resolve_env = |envs: &[super::preferences::Environment]| -> Result<super::preferences::Environment, ApiError> {
        super::instances::catalog(envs)
            .into_iter()
            .find(|item| item.id == instance)
            .and_then(|item| {
                envs.iter()
                    .find(|env| env.id == item.environment_id && env.error.is_none())
                    .cloned()
            })
            .ok_or_else(|| ApiError::new(404, "无法确认该实例的环境信息"))
    };
    let mut environment = resolve_env(&environments)?;
    let mut install_result_json: Option<Value> = None;
    if operation == "install" {
        if section != "general" {
            return Err(ApiError::new(400, "安装实例仅在会话实例常规页支持"));
        }
        if !environment.distribution.is_empty() {
            return Err(ApiError::new(400, "一键安装仅支持本机默认实例"));
        }
        let exec =
            runtime::execute_local_install(state, &target.backend, instance, &authorization)
                .await?;
        if exec.installed {
            force_reload = true;
            environments = super::preferences::detect(&state.controller.state_dir, true).await;
            target = permissions::config_target(&environments, instance)?;
            environment = resolve_env(&environments)?;
            state
                .controller
                .shared_settings
                .instance_changed(&state.controller, instance);
        }
        install_result_json = Some(json!({
            "ok": exec.ok,
            "installed": exec.installed,
            "version": exec.version,
            "path": exec.path,
            "message": exec.message,
            "output": exec.output,
        }));
    }
    if !target.installed {
        if section != "general" {
            return Err(ApiError::new(
                409,
                "该实例尚未安装，请先在「会话实例」页完成安装",
            ));
        }
        if matches!(operation, "save" | "resetMemories" | "checkUpdate" | "upgrade" | "login") {
            return Err(ApiError::new(409, "该实例尚未安装，请先安装后再进行此操作"));
        }
        // 未安装实例仅返回运行时与安装视图，跳过读取/解析可能损坏或残留的原生配置文件，避免阻断一键安装。
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
        let (settings_epoch, instance_revision) =
            state.controller.shared_settings.instance_version();
        let runtime_view = runtime::build_runtime_view(
            state,
            &target,
            &environment,
            instance,
            runtime::ProbedRuntime {
                path: String::new(),
                version: None,
                version_error: String::new(),
            },
            0,
        )
        .await;
        let empty_settings = match target.backend.as_str() {
            "codex" => json!({
                "todo": Value::Null,
                "memories": Value::Null,
                "multiAgent": Value::Null,
                "goals": Value::Null,
            }),
            "claude" => json!({
                "awaySummaryEnabled": Value::Null,
                "promptSuggestionEnabled": Value::Null,
            }),
            _ => json!({}),
        };
        let mut response = json!({
            "ok": true,
            "instanceId": instance,
            "backend": target.backend,
            "settingsEpoch": settings_epoch,
            "instanceRevision": instance_revision,
            "path": target.display,
            "revision": "",
            "preferenceRevision": "",
            "settings": empty_settings,
            "capabilities": {},
            "capabilityError": "",
            "extraSettings": [],
            "readOnly": state.settings.read_only,
            "readOnlyReason": "",
            "updated": false,
            "runtime": runtime_view,
        });
        if let Some(install) = install_result_json {
            response["installResult"] = install;
        }
        return Ok(response);
    }
    if operation == "login" {
        if section != "general" {
            return Err(ApiError::new(400, "账号登录仅在会话实例常规页支持"));
        }
        if !can_configure_desktop_api {
            return Err(ApiError::new(403, "账号登录仅限 Elves 本机客户端使用"));
        }
        return api_config::launch_instance_login(
            state,
            &target,
            &environment,
            instance,
            &authorization,
        )
        .await;
    }
    if target.backend == "antigravity" {
        let upgrade_result = match operation {
            "read" | "save" | "install" => None,
            "checkUpdate" => {
                return Err(ApiError::new(
                    400,
                    "Antigravity 仅支持通过「检查并升级」直接经官方 agy update 检查并更新",
                ));
            }
            "upgrade" => {
                if section != "general" {
                    return Err(ApiError::new(400, "手动升级仅在实例常规页支持"));
                }
                let exec = runtime::execute_manual_upgrade(
                    state,
                    &target,
                    &environment,
                    instance,
                    &authorization,
                )
                .await?;
                if exec.upgraded {
                    force_reload = true;
                    state
                        .controller
                        .shared_settings
                        .instance_changed(&state.controller, instance);
                }
                Some(json!({
                    "ok": exec.ok,
                    "previousVersion": exec.previous_version,
                    "currentVersion": exec.current_version,
                    "upgraded": exec.upgraded,
                    "upToDate": exec.up_to_date,
                    "message": exec.message,
                    "output": exec.output,
                }))
            }
            _ => return Err(ApiError::new(400, "Antigravity 实例不支持此操作")),
        };
        return antigravity_settings(
            state,
            &target,
            &environment,
            instance,
            section,
            operation == "save",
            can_configure_desktop_api,
            allow_account_probe,
            &payload,
            &authorization,
            upgrade_result,
            install_result_json,
            force_reload,
        )
        .await;
    }
    let adapter_read_only = target.backend == "codex" && instance != "codex:local";
    if write && adapter_read_only {
        return Err(ApiError::new(
            409,
            "该 Codex 实例的独立执行适配器尚未接入，原生配置仅供查看",
        ));
    }
    if target.backend == "codex"
        && instance != "codex:local"
        && ["models", "skills", "hooks"].contains(&section)
    {
        return Err(ApiError::new(
            409,
            "该 Codex 实例的独立执行适配器尚未接入，未改投本机实例",
        ));
    }
    let mut update_check_json: Option<Value> = None;
    let mut upgrade_result_json: Option<Value> = None;
    if operation == "checkUpdate" {
        if section != "general" {
            return Err(ApiError::new(400, "检查更新仅在实例常规页支持"));
        }
        if target.backend != "codex" {
            return Err(ApiError::new(
                400,
                "该实例需通过「检查并升级」直接经官方 CLI 检查并更新",
            ));
        }
        let fallback_exec = environment
            .executables
            .get("codex")
            .map(String::as_str)
            .unwrap_or("");
        let probed = runtime::probe_local_codex_runtime(fallback_exec, true).await;
        let (latest, has_update, checked_at_ms) = runtime::check_codex_update(
            instance,
            &probed.path,
            probed.version.as_deref(),
            &authorization,
        )
        .await?;
        update_check_json = Some(json!({
            "latestVersion": latest,
            "hasUpdate": has_update,
            "checkedAtMs": checked_at_ms,
        }));
    } else if operation == "upgrade" {
        if section != "general" {
            return Err(ApiError::new(400, "手动升级仅在实例常规页支持"));
        }
        let exec = runtime::execute_manual_upgrade(
            state,
            &target,
            &environment,
            instance,
            &authorization,
        )
        .await?;
        if exec.upgraded {
            force_reload = true;
            state
                .controller
                .shared_settings
                .instance_changed(&state.controller, instance);
        }
        upgrade_result_json = Some(json!({
            "ok": exec.ok,
            "previousVersion": exec.previous_version,
            "currentVersion": exec.current_version,
            "upgraded": exec.upgraded,
            "upToDate": exec.up_to_date,
            "message": exec.message,
            "output": exec.output,
        }));
    }
    // 模型默认值并入会话实例，读取和保存共用当前实例及同一原生配置版本；models 仅保留兼容入口。
    let model_settings = target.installed && matches!(section, "general" | "models") && !adapter_read_only;
    // 用户要求设置操作减少等待：能力、目录与版本探测独立并行准备，普通读取/非模型保存复用缓存。
    // 只有用户明确重新读取或刚升级/安装成功时强制刷新；未安装实例跳过能力与模型目录探测，避免无意义报错。
    let ((capabilities, native_features, mut capability_error), catalog_result, probed_runtime) =
        tokio::join!(
            async {
                if target.installed {
                    settings_capabilities(state, &target, instance, section).await
                } else {
                    (json!({}), json!({}), String::new())
                }
            },
            async {
                if model_settings {
                    Some(model_catalog(state, instance, &authorization, force_reload).await)
                } else {
                    None
                }
            },
            async {
                if section != "general" {
                    return None;
                }
                if !target.installed {
                    return Some(runtime::ProbedRuntime {
                        path: String::new(),
                        version: None,
                        version_error: String::new(),
                    });
                }
                match target.backend.as_str() {
                    "codex" if !adapter_read_only => {
                        let fallback_exec = environment
                            .executables
                            .get("codex")
                            .map(String::as_str)
                            .unwrap_or("");
                        Some(runtime::probe_local_codex_runtime(fallback_exec, force_reload).await)
                    }
                    "codex" => Some(runtime::ProbedRuntime {
                        path: environment
                            .executables
                            .get("codex")
                            .cloned()
                            .unwrap_or_default(),
                        version: None,
                        version_error: String::new(),
                    }),
                    "claude" => match target.claude_config.as_ref() {
                        Some(config) => match runtime::probe_claude_version(config, force_reload).await {
                            Ok(version) => Some(runtime::ProbedRuntime {
                                path: config.executable.clone(),
                                version: Some(version),
                                version_error: String::new(),
                            }),
                            Err(err) => Some(runtime::ProbedRuntime {
                                path: config.executable.clone(),
                                version: None,
                                version_error: err,
                            }),
                        },
                        None => Some(runtime::ProbedRuntime {
                            path: String::new(),
                            version: None,
                            version_error: "未检测到 Claude CLI 可执行文件".into(),
                        }),
                    },
                    _ => None,
                }
            }
        );
    let mut catalog = match catalog_result {
        Some(result) => match result {
            Ok(value) => Some(value),
            Err(failure) if section == "general" => {
                // 合并后模型目录读取失败不能阻断已支持的其他设置；写模型前仍须确认同一实例的目录。
                if !capability_error.is_empty() {
                    capability_error.push(' ');
                }
                capability_error.push_str(&format!("无法读取当前实例模型目录：{}", failure.message));
                None
            }
            Err(failure) => return Err(failure),
        },
        None => None,
    };
    let _serial = permissions::CONFIG_WRITE
        .get_or_init(|| Mutex::new(()))
        .lock()
        .await;
    let (text, revision) = permissions::read_file(&target.path)?;
    let document = native_document(&target.backend, &text)?;
    let directory = &state.controller.state_dir;
    let mut updated = false;
    if operation == "resetMemories" {
        if target.backend != "codex" || section != "general" || instance != "codex:local" {
            return Err(ApiError::new(400, "当前实例不支持删除 Codex 记忆"));
        }
        // 通过独立 Codex CLI app-server 的 memory/reset 清空本地记忆，不桥接 Codex App。
        state
            .controller
            .harness
            .reset_memories(&authorization)
            .await
            .map_err(super::authorization_error)?;
        updated = true;
    } else if operation == "save" {
        let changes = payload["settings"]
            .as_object()
            .filter(|changes| !changes.is_empty())
            .ok_or_else(|| ApiError::new(400, "请选择需要保存的设置"))?;
        options::validate_changes(
            &target.backend,
            section,
            &payload["settings"],
            if target.backend == "codex" {
                &native_features
            } else {
                &capabilities["extraSettings"]
            },
        )?;
        if changes.contains_key("hiddenModelIds") {
            // 用户要求所有会话实例统一支持显示模型；写入只保存在 Elves 实例偏好，不修改 Codex/Claude 原生配置文件。
            if !matches!(section, "general" | "models") || changes.len() != 1
                || !changes["hiddenModelIds"].is_array()
            {
                return Err(ApiError::new(400, "模型显示设置仅支持单独修改当前实例的隐藏名单"));
            }
            let ids = hidden_model_ids(&changes["hiddenModelIds"])?;
            let (preference, _) = preferences(directory)?;
            let previous = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
            validate_hidden_model_selection(&ids, &previous, catalog.as_ref())?;
            save_preference(directory, instance, "hiddenModelIds", &json!(ids),
                payload["expectedPreferenceRevision"].as_str().unwrap_or(""), &authorization).await?;
        } else if changes.contains_key("remoteCompactionV2") && target.backend == "codex" {
            if section != "general" || changes.len() != 1 {
                return Err(ApiError::new(400, "Remote Compaction V2 开关需要单独保存"));
            }
            let enabled = changes["remoteCompactionV2"]
                .as_bool()
                .ok_or_else(|| ApiError::new(400, "Remote Compaction V2 开关必须为布尔值"))?;
            if payload["expectedRevision"] != revision {
                return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
            }
            let updated_text = api_config::apply_codex_remote_compaction_v2(&text, enabled)?;
            permissions::save_settings_file(
                &target,
                &updated_text,
                &payload["settings"],
                &revision,
                &authorization,
            )
            .await?;
        } else if changes.contains_key("responsesWebsocketEnabled") && target.backend == "codex" {
            if section != "general" || changes.len() != 1 {
                return Err(ApiError::new(400, "WebSocket 开关需要单独保存"));
            }
            let enabled = changes["responsesWebsocketEnabled"]
                .as_bool()
                .ok_or_else(|| ApiError::new(400, "WebSocket 开关必须为布尔值"))?;
            if payload["expectedRevision"] != revision {
                return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
            }
            let updated_text = api_config::apply_codex_websocket_enabled(&text, enabled)?;
            permissions::save_settings_file(
                &target,
                &updated_text,
                &payload["settings"],
                &revision,
                &authorization,
            )
            .await?;
            let codex_home = target.path.parent().unwrap_or(Path::new(""));
            let _ = elves_core::relay_config::sync_instance_model_catalog_websockets_in_home(
                codex_home, enabled,
            );
        } else if changes.contains_key("persistentSideThreads") {
            if section != "general" || target.backend != "codex" || changes.len() != 1
                || !changes["persistentSideThreads"].is_boolean()
            {
                return Err(ApiError::new(400, "持久侧边开关需要单独保存布尔值"));
            }
            if changes["persistentSideThreads"] == true {
                state.controller.harness.require_persistent_sides().await
                    .map_err(super::authorization_error)?;
            }
            save_preference(directory, instance, "persistentSideThreads", &changes["persistentSideThreads"],
                payload["expectedPreferenceRevision"].as_str().unwrap_or(""), &authorization).await?;
        } else if changes.contains_key("ultraReasoningEnabled") {
            if !matches!(section, "general" | "models") || target.backend != "codex" || changes.len() != 1 {
                return Err(ApiError::new(400, "Ultra 开关需要单独保存"));
            }
            let value = &changes["ultraReasoningEnabled"];
            if !value.is_boolean() {
                return Err(ApiError::new(400, "Ultra 开关必须为布尔值"));
            }
            save_preference(
                directory,
                instance,
                "ultraReasoningEnabled",
                value,
                payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
                &authorization,
            )
            .await?;
        } else if changes.contains_key("compactionModelEnabled") {
            if section != "general" || changes.len() != 1 {
                return Err(ApiError::new(400, "手动压缩模型开关需要单独保存"));
            }
            let enabled = changes["compactionModelEnabled"]
                .as_bool()
                .ok_or_else(|| ApiError::new(400, "手动压缩模型开关必须为布尔值"))?;
            save_preference(
                directory,
                instance,
                "compactionModelEnabled",
                &json!(enabled),
                payload["expectedPreferenceRevision"]
                    .as_str()
                    .unwrap_or(""),
                &authorization,
            )
            .await?;
        } else if changes.contains_key("compactionModel") {
            if section != "general" || changes.len() != 1 {
                return Err(ApiError::new(400, "手动压缩模型需要单独保存"));
            }
            let parsed = parse_compaction_model(&changes["compactionModel"])?;
            validate_compaction_model_choice(parsed.as_deref(), catalog.as_ref())?;
            let stored = parsed.map(Value::from).unwrap_or(Value::Null);
            save_preference(
                directory,
                instance,
                "compactionModel",
                &stored,
                payload["expectedPreferenceRevision"]
                    .as_str()
                    .unwrap_or(""),
                &authorization,
            )
            .await?;
        } else if changes.contains_key("compactionModelMode") {
            if section != "general" || changes.len() != 1 {
                return Err(ApiError::new(400, "手动压缩模型策略需要单独保存"));
            }
            let mode = parse_compaction_model_mode(&changes["compactionModelMode"])?;
            // 显式保存用户选定的策略，避免后续调整模型或开关时覆盖已设置的策略。
            save_preference(
                directory,
                instance,
                "compactionModelMode",
                &json!(mode.as_str()),
                payload["expectedPreferenceRevision"]
                    .as_str()
                    .unwrap_or(""),
                &authorization,
            )
            .await?;
        } else if changes.contains_key("autoCompactPercent") && target.backend == "codex" {
            if section != "general" || changes.len() != 1 {
                return Err(ApiError::new(400, "自动压缩阈值需要单独保存"));
            }
            validate_auto_compact_percent("codex", &changes["autoCompactPercent"])?;
            let expected_pref = payload["expectedPreferenceRevision"]
                .as_str()
                .unwrap_or("");
            let (_, current_pref_revision) = preferences(directory)?;
            if current_pref_revision != expected_pref {
                return Err(ApiError::new(409, "实例偏好已变化，请重新读取后再保存"));
            }
            let has_static_limit = !document["model_auto_compact_token_limit"].is_null();
            if has_static_limit {
                if payload["expectedRevision"] != revision {
                    return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
                }
                // 清理原生 config.toml 旧静态 model_auto_compact_token_limit，避免与百分比动态换算冲突。
                let cleared = clear_codex_static_auto_compact(&text)?;
                permissions::save_settings_file(
                    &target,
                    &cleared,
                    &json!({"model_auto_compact_token_limit": null}),
                    &revision,
                    &authorization,
                )
                .await?;
            }
            save_preference(
                directory,
                instance,
                "autoCompactPercent",
                &changes["autoCompactPercent"],
                expected_pref,
                &authorization,
            )
            .await?;
        } else if changes.contains_key("skill") && target.backend == "claude" {
            if section != "skills" || changes.len() != 1 {
                return Err(ApiError::new(400, "Claude Skill 开关需要单独保存"));
            }
            if payload["expectedRevision"] != revision {
                return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
            }
            let native = state
                .controller
                .call_authorized(
                    "skills",
                    json!({"instanceId":instance,"forceReload":true}),
                    &authorization,
                )
                .await
                .map_err(super::authorization_error)?;
            let mut native = super::native_result(native)?;
            decorate_claude_skill_inventory(&mut native, &document)?;
            let change = &changes["skill"];
            let row = native["data"]
                .as_array()
                .and_then(|rows| rows.iter().find(|row| row["id"] == change["id"]))
                .ok_or_else(|| ApiError::new(409, "Claude Skill 已不在当前实例中，请重新读取"))?;
            if row["canToggle"] != true {
                return Err(ApiError::new(403, "该 Claude Skill 由插件或原生策略管理"));
            }
            let updated = updated_claude_skill_override(&text, change)?;
            permissions::save_settings_file(
                &target,
                &updated,
                &payload["settings"],
                &revision,
                &authorization,
            )
            .await?;
            state
                .controller
                .shared_settings
                .instance_settings_changed(&state.controller, instance, &payload["settings"]);
        } else if changes.contains_key("skill") {
            if section != "skills"
                || target.backend != "codex"
                || instance != "codex:local"
                || changes.len() != 1
            {
                return Err(ApiError::new(400, "该实例尚不支持原生技能启停"));
            }
            if payload["expectedRevision"] != revision {
                return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
            }
            state
                .controller
                .harness
                .settings_skills(&target.home, Some(&changes["skill"]), &authorization)
                .await
                .map_err(super::authorization_error)?;
            state
                .controller
                .shared_settings
                .instance_settings_changed(&state.controller, instance, &payload["settings"]);
        } else {
            if changes.contains_key("promptSuggestionEnabled")
                && capabilities["promptSuggestions"] != true
            {
                return Err(ApiError::new(409, "当前 Claude CLI 尚未确认支持输入建议"));
            }
            save_native(&target, &text, &revision, &payload, &authorization).await?;
        }
        if changes.contains_key("ultraReasoningEnabled")
            || changes.contains_key("persistentSideThreads")
            || changes.contains_key("autoCompactPercent") && target.backend == "codex"
            || changes.contains_key("compactionModelEnabled")
            || changes.contains_key("compactionModel")
            || changes.contains_key("compactionModelMode")
            || changes.contains_key("hiddenModelIds")
        {
            state
                .controller
                .shared_settings
                .instance_settings_changed(&state.controller, instance, &payload["settings"]);
        }
        updated = true;
    }
    if updated && model_settings && catalog.is_some()
        && payload["settings"].get("ultraReasoningEnabled").is_some()
    {
        catalog = Some(model_catalog(&state, instance, &authorization, true).await?);
    }
    let (text, revision) = permissions::read_file(&target.path)?;
    let document = native_document(&target.backend, &text)?;
    let (preference, preference_revision) = preferences(directory)?;
    let mut values = match section {
        "general" => general_view(&target.backend, &document)?,
        "models" => json!({
            "ultraReasoningEnabled":ultra_enabled(directory, instance)?
        }),
        _ => json!({}),
    };
    if target.backend == "codex" && section == "general" {
        values["persistentSideThreads"] = json!(persistent_sides_enabled(directory, instance)?);
    }
    if section == "general" && model_settings {
        values["ultraReasoningEnabled"] = json!(ultra_enabled(directory, instance)?);
    }
    if model_settings {
        values["hiddenModelIds"] = json!(hidden_model_ids(
            &preference["instances"][instance]["hiddenModelIds"])?);
    }
    let mut extra_settings = if target.installed {
        options::append_view(
            &target.backend,
            section,
            &document,
            &mut values,
            if target.backend == "codex" {
                &native_features
            } else {
                &capabilities["extraSettings"]
            },
        )
    } else {
        Vec::new()
    };
    if section == "general" && target.installed {
        let ((context_value, context_row), (compact_value, compact_row), (cache_ttl_value, cache_ttl_row)) =
            if target.backend == "codex" {
                let ctx = codex_context_window_row(&document, adapter_read_only);
                let cmp = codex_auto_compact_row(
                    &preference["instances"][instance]["autoCompactPercent"],
                    adapter_read_only,
                )?;
                let ttl = (Value::Null, unsupported_prompt_cache_ttl_row(""));
                (ctx, cmp, ttl)
            } else {
                (
                    claude_context_window_row(&document),
                    claude_auto_compact_row(&document),
                    claude_prompt_cache_ttl_row(&document),
                )
            };
        let comp_enabled = parse_compaction_model_enabled(
            &preference["instances"][instance]["compactionModelEnabled"],
        )?;
        let comp_model =
            parse_compaction_model(&preference["instances"][instance]["compactionModel"])?;
        let comp_mode = parse_compaction_model_mode(
            &preference["instances"][instance]["compactionModelMode"],
        )?;
        values["contextWindow"] = context_value;
        values["autoCompactPercent"] = compact_value;
        values["promptCacheTtl"] = cache_ttl_value;
        values["compactionModelEnabled"] = json!(comp_enabled);
        values["compactionModel"] = json!(comp_model.as_deref().unwrap_or("session"));
        values["compactionModelMode"] = json!(comp_mode.as_str());
        let compaction_model_row = compaction_model_row(
            catalog.as_ref(),
            comp_enabled,
            comp_model.as_deref(),
            comp_mode,
            adapter_read_only,
            adapter_read_only
                .then(|| "该 Codex 实例的独立执行适配器尚未接入，手动压缩模型仅供查看。".to_owned()),
        );
        let (mut cache_rows, other_rows): (Vec<Value>, Vec<Value>) = extra_settings
            .into_iter()
            .partition(|row| row["group"] == "缓存与压缩");
        // 缓存与压缩 5 项顺序统一：上下文大小 → 自动压缩阈值 → 缓存时间 → 手动压缩模型 → 压缩提示词；Codex 末尾追加第 6 项 Remote Compaction V2。
        let mut ordered_cache = vec![context_row, compact_row, cache_ttl_row, compaction_model_row];
        ordered_cache.append(&mut cache_rows);
        if target.backend == "codex" {
            let (rc_value, rc_row) =
                api_config::codex_remote_compaction_v2_row(&document, adapter_read_only);
            values["remoteCompactionV2"] = rc_value;
            ordered_cache.push(rc_row);
        } else if target.backend == "claude" {
            // 用户要求 Claude 的「压缩提示词」改为不支持，右侧展示纯文字「不支持」且不保留冗余描述。
            values["compactionPrompt"] = Value::Null;
            ordered_cache.push(unsupported_compaction_prompt_row(""));
        }
        ordered_cache.extend(other_rows);
        extra_settings = ordered_cache;
    }
    let websocket_view = if target.installed && target.backend == "codex" && section == "general" {
        let view = api_config::codex_websocket_view(&document, adapter_read_only);
        values["responsesWebsocketEnabled"] = view["enabled"].clone();
        Some(view)
    } else {
        None
    };
    let connection = if target.installed && section == "general" {
        Some(
            api_config::connection_view(
                &state,
                instance,
                &target,
                &document,
                &preference["instances"][instance],
                can_configure_desktop_api,
                adapter_read_only,
                allow_account_probe,
                force_reload,
            )
            .await,
        )
    } else {
        None
    };
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let (settings_epoch, instance_revision) = state.controller.shared_settings.instance_version();
    let mut response = json!({
        "ok":true,"instanceId":instance,"backend":target.backend,
        "settingsEpoch":settings_epoch,"instanceRevision":instance_revision,
        "path":target.display,"revision":revision,"preferenceRevision":preference_revision,
        "settings":values,"capabilities":capabilities,"capabilityError":capability_error,
        "extraSettings":extra_settings,
        "readOnly":state.settings.read_only||adapter_read_only,
        "readOnlyReason":if adapter_read_only {
            "该 Codex 实例的独立执行适配器尚未接入，原生配置仅供查看。"
        } else {""},
        "updated":updated
    });
    if let Some(ws) = websocket_view {
        response["websocket"] = ws;
    }
    if let Some(conn) = connection {
        response["connection"] = conn;
    }
    if let Some(mut catalog) = catalog {
        if target.backend == "claude" {
            // 隐藏名单可能在本次保存中改变；返回前按当前原生模式与新偏好标记，完整模型与能力不变。
            let is_api_mode = api_config::is_claude_api_mode(&document);
            catalog = decorate_claude_model_visibility_for_mode(
                directory,
                instance,
                catalog,
                is_api_mode,
            )?;
        } else if target.backend == "codex" {
            catalog = decorate_codex_model_visibility(directory, instance, catalog)?;
        }
        response["models"] = catalog["data"].clone();
    }
    drop(_serial);
    if let Some(probed) = probed_runtime {
        response["runtime"] =
            runtime::build_runtime_view(state, &target, &environment, instance, probed, 0).await;
    }
    if let Some(check) = update_check_json {
        response["updateCheck"] = check;
    }
    if let Some(upgrade) = upgrade_result_json {
        response["upgradeResult"] = upgrade;
    }
    if let Some(install) = install_result_json {
        response["installResult"] = install;
    }
    if ["skills", "mcp", "hooks"].contains(&section) {
        let mut inventory = extension_view(section, &target.backend, &document)?;
        if target.backend == "codex" && ["skills", "hooks"].contains(&section) {
            if instance != "codex:local" {
                return Err(ApiError::new(
                    409,
                    "该 Codex 实例的独立执行适配器尚未接入，未改投本机实例",
                ));
            }
            let native = if section == "skills" {
                state
                    .controller
                    .harness
                    .settings_skills(&target.home, None, &authorization)
                    .await
            } else {
                state.controller.harness.settings_hooks(&target.home).await
            }
            .map_err(super::authorization_error)?;
            inventory["data"] = native["data"].clone();
            inventory["message"] = native["message"].clone();
        } else if target.backend == "claude" && section == "skills" {
            let native = state
                .controller
                .call_authorized(
                    "skills",
                    json!({"instanceId":instance,"forceReload":true}),
                    &authorization,
                )
                .await
                .map_err(super::authorization_error)?;
            let native = super::native_result(native)?;
            let mut native = native;
            decorate_claude_skill_inventory(&mut native, &document)?;
            inventory["data"] = native["data"].clone();
            inventory["message"] = json!(if state.settings.read_only {
                "只读访问不会启动 Claude Skill 探测，请在该实例的原生 CLI 中查看。"
            } else {
                "由所选实例的 Claude CLI 返回；开关保存到该实例的 skillOverrides。"
            });
        } else if target.backend == "claude" && section == "mcp" {
            inventory = claude_mcp(
                state,
                target.claude_config.as_ref().unwrap(),
                &authorization,
            )
            .await?;
        }
        response["inventory"] = inventory;
    }
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(response)
}

pub(super) async fn settings_read_value(
    state: &WebState,
    device: Device,
    payload: Value,
) -> Result<Value, ApiError> {
    settings_inner(state, device, payload, true).await
}

pub(super) async fn settings(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let value = settings_inner(&state, device, payload, false).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_persistent_sides_default_off_and_preferences_are_instance_scoped() {
        let directory = tempfile::tempdir().unwrap();
        assert!(!persistent_sides_enabled(directory.path(), "codex:local").unwrap());
        crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
            r#"{"instances":{"codex:local":{"persistentSideThreads":true},"codex:other":{"persistentSideThreads":false}}}"#).unwrap();
        assert!(persistent_sides_enabled(directory.path(), "codex:local").unwrap());
        assert!(!persistent_sides_enabled(directory.path(), "codex:other").unwrap());
        crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
            r#"{"instances":{"codex:local":{"persistentSideThreads":"true"}}}"#).unwrap();
        assert!(persistent_sides_enabled(directory.path(), "codex:local").is_err());
    }

    #[test]
    fn codex_model_visibility_defaults_to_all_and_preserves_native_catalog() {
        let directory = tempfile::tempdir().unwrap();
        let catalog = json!({"data":[
            {"model":"gpt-5.4","supportedReasoningEfforts":[{"reasoningEffort":"high"}]},
            {"model":"gpt-5.4-mini","supportedReasoningEfforts":[{"reasoningEffort":"medium"}]}],
            "defaultModel":"gpt-5.4","defaultReasoningEffort":"high"});
        let shown = decorate_codex_model_visibility(directory.path(), "codex:local", catalog.clone()).unwrap();
        assert_eq!(shown["data"].as_array().unwrap().len(), 2);
        assert_eq!(shown["data"][0]["hiddenByInstance"], false);
        assert_eq!(shown["data"][1]["hiddenByInstance"], false);
        crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({"instances":{
                "codex:local":{"hiddenModelIds":["gpt-5.4-mini"]},
                "codex:wsl:ubuntu":{"hiddenModelIds":["gpt-5.4"]}
            }})).unwrap()).unwrap();
        let local = decorate_codex_model_visibility(directory.path(), "codex:local", catalog.clone()).unwrap();
        let wsl = decorate_codex_model_visibility(directory.path(), "codex:wsl:ubuntu", catalog.clone()).unwrap();
        assert_eq!(local["data"][0]["hiddenByInstance"], false);
        assert_eq!(local["data"][1]["hiddenByInstance"], true);
        assert_eq!(wsl["data"][0]["hiddenByInstance"], true);
        assert_eq!(wsl["data"][1]["hiddenByInstance"], false);
        assert_eq!(local["defaultModel"], "gpt-5.4");
        assert_eq!(local["data"][1]["supportedReasoningEfforts"], catalog["data"][1]["supportedReasoningEfforts"]);
        assert!(catalog["data"][1]["hiddenByInstance"].is_null(), "原始 Codex 目录缓存不能被展示偏好污染");
    }

    #[test]
    fn claude_model_visibility_defaults_to_all_and_preserves_native_catalog() {
        let directory = tempfile::tempdir().unwrap();
        let catalog = json!({"data":[
            {"model":"first","supportedReasoningEfforts":[{"reasoningEffort":"high"}]},
            {"model":"second","supportedReasoningEfforts":[]}],
            "defaultModel":"first","defaultReasoningEffort":"high"});
        let shown = decorate_claude_model_visibility(directory.path(), "claude:wsl:one", catalog.clone()).unwrap();
        assert_eq!(shown["data"].as_array().unwrap().len(), 2);
        assert_eq!(shown["data"][0]["hiddenByInstance"], false);
        assert_eq!(shown["data"][1]["hiddenByInstance"], false);
        crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({"instances":{
                "claude:wsl:one":{"hiddenModelIds":["first"]},
                "claude:wsl:two":{"hiddenModelIds":["second"]}
            }})).unwrap()).unwrap();
        let one = decorate_claude_model_visibility(directory.path(), "claude:wsl:one", catalog.clone()).unwrap();
        let two = decorate_claude_model_visibility(directory.path(), "claude:wsl:two", catalog.clone()).unwrap();
        assert_eq!(one["data"][0]["hiddenByInstance"], true);
        assert_eq!(one["data"][1]["hiddenByInstance"], false);
        assert_eq!(two["data"][0]["hiddenByInstance"], false);
        assert_eq!(two["data"][1]["hiddenByInstance"], true);
        assert_eq!(one["defaultModel"], "first");
        assert_eq!(one["data"][0]["supportedReasoningEfforts"], catalog["data"][0]["supportedReasoningEfforts"]);
        assert!(catalog["data"][0]["hiddenByInstance"].is_null(), "原始目录缓存不能被展示偏好污染");
    }

    #[test]
    fn claude_model_visibility_new_models_show_and_reset_reuses_native_catalog() {
        let directory = tempfile::tempdir().unwrap();
        crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences, r#"{"instances":{"claude:wsl:one":{"hiddenModelIds":["old"]}}}"#).unwrap();
        let catalog = json!({"data":[{"model":"old"},{"model":"new"}],"catalogComplete":true});
        let shown = decorate_claude_model_visibility(directory.path(), "claude:wsl:one", catalog.clone()).unwrap();
        assert_eq!(shown["data"][0]["hiddenByInstance"], true);
        assert_eq!(shown["data"][1]["hiddenByInstance"], false);
        crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences, r#"{"instances":{"claude:wsl:one":{"hiddenModelIds":[]}}}"#).unwrap();
        let restored = decorate_claude_model_visibility(directory.path(), "claude:wsl:one", catalog).unwrap();
        assert!(restored["data"].as_array().unwrap().iter().all(|row| row["hiddenByInstance"] == false));
        assert_eq!(restored["catalogComplete"], true);
    }

    #[test]
    fn claude_model_visibility_validates_ids_without_writing_native_settings() {
        assert_eq!(hidden_model_ids(&Value::Null).unwrap(), Vec::<String>::new());
        assert!(hidden_model_ids(&json!(["model", "model"])).is_err());
        assert!(hidden_model_ids(&json!([""])).is_err());
        assert!(hidden_model_ids(&json!(["bad\nid"])).is_err());
        assert!(hidden_model_ids(&json!(["x".repeat(201)])).is_err());
        assert!(hidden_model_ids(&json!((0..513).map(|id| format!("model-{id}")).collect::<Vec<_>>())).is_err());
        let catalog = json!({"data":[{"model":"present"}]});
        assert!(validate_hidden_model_selection(&["present".into()], &[], Some(&catalog)).is_ok());
        assert!(validate_hidden_model_selection(&["unknown".into()], &[], Some(&catalog)).is_err());
        assert!(validate_hidden_model_selection(&["retired".into()], &["retired".into()], None).is_ok());
        assert!(validate_hidden_model_selection(&[], &["retired".into()], None).is_ok());
        assert!(updated_native("claude", "general", "{}", &json!({"hiddenModelIds":["present"]})).is_err());
        assert!(updated_native("codex", "general", "", &json!({"hiddenModelIds":["present"]})).is_err());
    }

    #[test]
    fn claude_skill_overrides_preserve_states_and_disable_plugin_toggles() {
        let before = "\u{feff}{\r\n  \"skillOverrides\": {\r\n    \"review\": \"name-only\"\r\n  },\r\n  \"model\": \"keep\"\r\n}\r\n";
        let mut inventory = json!({"data":[
            {"id":"claude-skill:review","name":"review","scope":"native"},
            {"id":"claude-skill:plugin-check","name":"plugin-check","scope":"plugin"}
        ]});
        let document = native_document("claude", before).unwrap();
        decorate_claude_skill_inventory(&mut inventory, &document).unwrap();
        assert_eq!(inventory["data"][0]["override"], "name-only");
        assert_eq!(inventory["data"][0]["enabled"], true);
        assert_eq!(inventory["data"][0]["canToggle"], true);
        assert_eq!(inventory["data"][1]["canToggle"], false);
        assert_eq!(inventory["data"][1]["readOnlyReason"], "插件 Skill 由插件管理");

        let disabled = updated_claude_skill_override(
            before,
            &json!({"id":"claude-skill:review","enabled":false}),
        )
        .unwrap();
        let disabled_document = native_document("claude", &disabled).unwrap();
        assert_eq!(disabled_document["skillOverrides"]["review"], "off");
        assert_eq!(disabled_document["model"], "keep");
        assert!(disabled.starts_with('\u{feff}'));
        assert!(disabled.contains("\r\n"));

        let restored = updated_claude_skill_override(
            &disabled,
            &json!({"id":"claude-skill:review","enabled":true}),
        )
        .unwrap();
        let restored_document = native_document("claude", &restored).unwrap();
        assert!(restored_document["skillOverrides"].is_null());
        assert_eq!(restored_document["model"], "keep");
        assert!(updated_claude_skill_override(
            before,
            &json!({"id":"claude-skill:unknown","enabled":false})
        )
        .is_ok());
        assert!(updated_claude_skill_override(
            before,
            &json!({"id":"claude-skill:review","enabled":"off"})
        )
        .is_err());
    }

    #[test]
    fn merged_instance_settings_preserve_extra_and_compaction_native_contracts() {
        let before = "# 保留配置\nmodel = \"old\"\nmodel_reasoning_effort = \"high\"\n[features]\ngoals = true\n";
        // 用户要求移除设置页「实例默认值」，不再允许通过实例设置改写 Codex/Claude 默认模型与默认思考深度。
        assert!(updated_native("codex", "general", before, &json!({"model":"new"})).is_err());
        assert!(updated_native("codex", "general", before, &json!({"reasoningEffort":"low"})).is_err());
        assert!(updated_native("claude", "general", "{}", &json!({"model":"selected-model"})).is_err());
        assert!(updated_native("claude", "general", "{}", &json!({"reasoningEffort":"max"})).is_err());
        let updated = updated_native("codex", "general", before,
            &json!({"reasoningSummary":"detailed","defaultServiceTier":"priority"})).unwrap();
        let saved = native_document("codex", &updated).unwrap();
        assert_eq!(saved["model"], "old");
        assert_eq!(saved["model_reasoning_effort"], "high");
        assert_eq!(saved["model_reasoning_summary"], "detailed");
        assert_eq!(saved["service_tier"], "priority");
        assert_eq!(saved["features"]["goals"], true);
        assert!(updated.contains("# 保留配置"));
        assert!(updated_native("codex", "general", before, &json!({"compactionModel":"invented"})).is_err());
        assert!(updated_native("codex", "general", before, &json!({"autoCompactTokenLimit":600000})).is_err());
    }

    #[test]
    fn codex_compaction_prompt_reuses_manager_default_and_respects_native_overrides() {
        let default = elves_core::assets::DEFAULT_COMPACTION_PROMPT;
        let mut params = json!({"config":{"model_reasoning_effort":"high"}});
        apply_codex_compaction_default(&json!({}), &mut params);
        assert_eq!(params["config"]["compact_prompt"], default);
        assert_eq!(params["config"]["model_reasoning_effort"], "high");
        for config in [json!({"compact_prompt":"custom"}),
            json!({"experimental_compact_prompt_file":"/fixture/custom.md"}),
            json!({"config":{},"layers":[{"config":{"experimental_compact_prompt_file":"/fixture/project.md"}}]}),
            json!({"config":{"compact_prompt":"effective"},"layers":[]})] {
            let mut params = json!({"config":{"model_reasoning_effort":"high"}});
            apply_codex_compaction_default(&config, &mut params);
            assert!(params["config"]["compact_prompt"].is_null());
        }
        let before = "\u{feff}# 保留\r\nmodel = \"fixture\" # 模型注释\r\n";
        let saved = updated_native("codex", "general", before,
            &json!({"compactionPrompt":"第一行\n第二行"})).unwrap();
        assert_eq!(native_document("codex", &saved).unwrap()["compact_prompt"], "第一行\n第二行");
        let cleared = updated_native("codex", "general", &saved,
            &json!({"compactionPrompt":null})).unwrap();
        assert!(native_document("codex", &cleared).unwrap()["compact_prompt"].is_null());
        assert!(cleared.contains("# 模型注释"));
        let mut values = json!({});
        let rows = options::append_view("codex", "general", &json!({}), &mut values, &features());
        let prompt = rows.iter().find(|row| row["id"] == "compactionPrompt").unwrap();
        assert_eq!(prompt["defaultValue"], default);
        assert_eq!(prompt["readOnly"], false);
    }

    #[test]
    fn claude_compaction_prompt_is_unsupported_and_rejected() {
        let row = unsupported_compaction_prompt_row("");
        assert_eq!(row["id"], "compactionPrompt");
        assert_eq!(row["group"], "缓存与压缩");
        assert_eq!(row["readOnly"], true);
        assert_eq!(row["cliPreview"], "不支持");
        assert_eq!(row["readOnlyReason"], "");
        assert!(updated_native("claude", "general", "{}", &json!({"compactionPrompt":"自定义"})).is_err());
    }

    fn features() -> Value {
        json!({
            "local_thread_store_compression":{"stage":"underDevelopment"}
        })
    }

    #[test]
    fn extra_codex_settings_preserve_unrelated_data_comments_and_encoding() {
        let before = "\u{feff}# 保留配置\r\nmodel = \"fixture-model\" # 模型注释\r\n\
            [mcp_servers.fixture]\r\nurl = \"https://fixture.invalid\"\r\n\
            [mcp_servers.fixture.env]\r\nAPI_KEY = \"fixture-secret\"\r\n";
        let first = updated_native(
            "codex",
            "general",
            before,
            &json!({"memories":true,"memoriesAllowTools":false,"maxConcurrentThreads":12}),
        )
        .unwrap();
        let second = updated_native(
            "codex",
            "general",
            &first,
            &json!({"threadStoreCompression":true}),
        )
        .unwrap();
        let after = updated_native(
            "codex",
            "models",
            &second,
            &json!({"reasoningSummary":"detailed","defaultServiceTier":"priority"}),
        )
        .unwrap();
        assert!(after.starts_with('\u{feff}'));
        assert!(after.contains("# 模型注释\r\n"));
        assert!(!after.replace("\r\n", "").contains('\n'));
        let original = native_document("codex", before).unwrap();
        let saved = native_document("codex", &after).unwrap();
        assert_eq!(saved["model"], original["model"]);
        assert_eq!(saved["mcp_servers"], original["mcp_servers"]);
        assert_eq!(saved["agents"]["max_concurrent_threads_per_session"], 12);
        assert_eq!(saved["features"]["memories"], true);
        assert_eq!(saved["memories"]["disable_on_external_context"], true);
        assert_eq!(saved["features"]["local_thread_store_compression"], true);
        assert_eq!(saved["model_reasoning_summary"], "detailed");
        let reset = updated_native(
            "codex",
            "general",
            &after,
            &json!({"memoriesAllowTools":true,"maxConcurrentThreads":null,"threadStoreCompression":null}),
        )
        .unwrap();
        let reset = native_document("codex", &reset).unwrap();
        assert_eq!(reset["memories"]["disable_on_external_context"], false);
        assert!(reset["agents"]["max_concurrent_threads_per_session"].is_null());
        assert!(reset["features"]["local_thread_store_compression"].is_null());
        assert_eq!(reset["mcp_servers"], original["mcp_servers"]);
    }

    #[test]
    fn codex_memories_allow_tools_maps_official_disable_flag_and_cleans_legacy_key() {
        // 默认未配置时允许工具聊天生成记忆。
        let empty = general_view("codex", &json!({})).unwrap();
        assert_eq!(empty["memoriesAllowTools"], true);
        // 兼容旧键 no_memories_if_mcp_or_web_search = true → memoriesAllowTools = false。
        let legacy = general_view(
            "codex",
            &json!({"memories":{"no_memories_if_mcp_or_web_search":true}}),
        )
        .unwrap();
        assert_eq!(legacy["memoriesAllowTools"], false);
        // 写入 memoriesAllowTools = true 时写 disable_on_external_context = false 并清理旧键。
        let before = "[memories]\nno_memories_if_mcp_or_web_search = true\n";
        let updated = updated_native("codex", "general", before, &json!({"memoriesAllowTools":true})).unwrap();
        let doc = native_document("codex", &updated).unwrap();
        assert_eq!(doc["memories"]["disable_on_external_context"], false);
        assert!(doc["memories"]["no_memories_if_mcp_or_web_search"].is_null());
        assert_eq!(general_view("codex", &doc).unwrap()["memoriesAllowTools"], true);
    }

    #[test]
    fn extra_settings_validate_native_capabilities_sections_and_scalar_types() {
        let legacy = json!({"service_tier":"fast"});
        let mut values = json!({});
        options::append_view("codex", "models", &legacy, &mut values, &json!({}));
        assert_eq!(values["defaultServiceTier"], "priority");
        assert_eq!(legacy["service_tier"], "fast");
        let untouched = updated_native(
            "codex",
            "models",
            "service_tier = \"fast\"\n",
            &json!({"reasoningSummary":"detailed"}),
        )
        .unwrap();
        assert_eq!(
            native_document("codex", &untouched).unwrap()["service_tier"],
            "fast"
        );
        let compression_change = json!({"threadStoreCompression":null});
        assert!(options::validate_changes("codex", "general", &compression_change, &features()).is_ok());
        assert!(options::validate_changes("codex", "general", &compression_change, &json!({})).is_err());
        let removed = json!({"local_thread_store_compression":{"stage":"removed"}});
        assert!(
            options::validate_changes(
                "codex",
                "general",
                &json!({"threadStoreCompression":true}),
                &removed
            )
            .is_err()
        );
        for changes in [
            json!({"maxConcurrentThreads":0}),
            json!({"maxConcurrentThreads":1.5}),
            json!({"chronicle":true}),
            json!({"experimentalContextManagement":true}),
            json!({"generateMemories":true}),
            json!({"useMemories":true}),
            json!({"memoriesAllowTools":"true"}),
            json!({"unknownSetting":true}),
        ] {
            assert!(updated_native("codex", "general", "", &changes).is_err());
        }
        assert!(
            updated_native(
                "codex",
                "general",
                "",
                &json!({"reasoningSummary":"detailed"})
            )
            .is_ok()
        );
        assert!(
            updated_native(
                "codex",
                "models",
                "",
                &json!({"reasoningSummary":"invalid"})
            )
            .is_err()
        );
        assert!(
            updated_native(
                "codex",
                "models",
                "",
                &json!({"autoCompactTokenLimit":900000})
            )
            .is_err()
        );
    }

    #[test]
    fn extra_views_expose_only_safe_whitelisted_values_and_deprecated_diagnostics_are_removed() {
        let document = json!({
            "features":{"local_thread_store_compression":"fixture-secret","js_repl":true},
            "personality":"friendly",
            "env":{"API_KEY":"fixture-secret"},
            "mcp_servers":{"fixture":{"http_headers":{"Authorization":"fixture-secret"}}}
        });
        let mut values = general_view("codex", &document).unwrap();
        let rows = options::append_view("codex", "general", &document, &mut values, &features());
        let invalid = rows
            .iter()
            .find(|row| row["id"] == "threadStoreCompression")
            .unwrap();
        assert_eq!(invalid["valueInvalid"], true);
        assert_eq!(invalid["readOnly"], true);
        assert_eq!(invalid["group"], "高级选项");
        assert_eq!(invalid["label"], "压缩本地聊天历史");
        for removed_id in [
            "chronicle",
            "experimentalContextManagement",
            "legacyJsRepl",
            "legacyPersonality",
            "generateMemories",
            "useMemories",
        ] {
            assert!(
                !rows.iter().any(|row| row["id"] == removed_id),
                "{removed_id} 已废弃，不应再出现在实例设置视图中"
            );
        }
        let serialized =
            serde_json::to_string(&json!({"settings":values,"extraSettings":rows})).unwrap();
        assert!(!serialized.contains("fixture-secret"));
        assert!(!serialized.contains("Authorization"));
        assert!(!serialized.contains("API_KEY"));
    }

    #[test]
    fn claude_extra_booleans_roundtrip_without_rewriting_other_native_settings() {
        let original = json!({"model":"opus","env":{"API_KEY":"fixture-secret"},
            "permissions":{"deny":["fixture-command"]},"modelSettings":{"claude-fixture":{"effortLevel":"high"}}});
        let mut text = format!(
            "\u{feff}{}\r\n",
            serde_json::to_string_pretty(&original)
                .unwrap()
                .replace('\n', "\r\n")
        );
        let capabilities = Value::Object(
            CLAUDE_BOOLEAN_OPTIONS
                .iter()
                .map(|key| ((*key).into(), json!(true)))
                .collect(),
        );
        for key in CLAUDE_BOOLEAN_OPTIONS {
            let change = json!({*key:true});
            assert!(options::validate_changes("claude", "general", &change, &capabilities).is_ok());
            assert!(options::validate_changes("claude", "general", &change, &json!({})).is_err());
            text = updated_native("claude", "general", &text, &change).unwrap();
            assert_eq!(native_document("claude", &text).unwrap()[*key], true);
            text = updated_native("claude", "general", &text, &json!({*key:null})).unwrap();
            assert!(native_document("claude", &text).unwrap()[*key].is_null());
            assert!(updated_native("claude", "general", &text, &json!({*key:1})).is_err());
        }
        assert!(text.starts_with('\u{feff}'));
        assert!(!text.replace("\r\n", "").contains('\n'));
        assert_eq!(native_document("claude", &text).unwrap(), original);
    }

    #[test]
    fn claude_deprecated_diagnostics_are_omitted_and_secrets_redacted() {
        let document = json!({"env":{"CLAUDE_CODE_PROMPT_CACHE_TTL":"1h",
            "CLAUDE_CODE_AUTO_COMPACT_WINDOW":"600000","CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"95",
            "ANTHROPIC_AUTH_TOKEN":"fixture-secret"},
            "modelSettings":{"claude-fixture":{"effortLevel":"xhigh"},"invalid model":{"effortLevel":"fixture-secret"}}});
        let mut values = general_view("claude", &document).unwrap();
        let rows = options::append_view("claude", "general", &document, &mut values, &json!({}));
        assert!(
            rows.iter().all(|row| row["group"] == "高级选项"),
            "Claude 全部额外开关均归入「高级选项」，不再输出「原生配置诊断」"
        );
        let models = options::append_view("claude", "models", &document, &mut values, &json!({}));
        assert!(models.is_empty(), "已废弃逐模型只读诊断项");
        assert!(
            !serde_json::to_string(&json!({"values":values,"rows":rows,"models":models}))
                .unwrap()
                .contains("fixture-secret")
        );
        assert!(
            updated_native(
                "claude",
                "models",
                "{}",
                &json!({"nativeModelEffort:claude-fixture":"max"})
            )
            .is_err()
        );
    }

    #[test]
    fn codex_remote_compaction_v2_and_websocket_rules_enforce_provider_boundaries() {
        // 1. 官方接入无自定义 provider 时 Remote Compaction V2 与 WebSocket 均只读。
        let official = json!({"model":"gpt-5.4"});
        let (rc_val, rc_row) = api_config::codex_remote_compaction_v2_row(&official, false);
        assert_eq!(rc_val, true);
        assert_eq!(rc_row["readOnly"], true);
        assert!(api_config::apply_codex_remote_compaction_v2("model = \"gpt-5.4\"\n", false).is_err());
        let ws_official = api_config::codex_websocket_view(&official, false);
        assert_eq!(ws_official["state"], "official");
        assert_eq!(ws_official["enabled"], true);
        assert_eq!(ws_official["canToggle"], false);
        assert!(api_config::apply_codex_websocket_enabled("model = \"gpt-5.4\"\n", true).is_err());

        // 2. 自定义 provider 切换 Remote Compaction V2 仅修改 provider name。
        let custom_toml = "# 保留注释\nmodel_provider = \"relay\"\n[model_providers.relay]\nname = \"relay\"\nbase_url = \"https://api.example.com/v1\"\n";
        let enabled_toml = api_config::apply_codex_remote_compaction_v2(custom_toml, true).unwrap();
        assert!(enabled_toml.contains("# 保留注释"));
        let enabled_doc = native_document("codex", &enabled_toml).unwrap();
        assert_eq!(enabled_doc["model_providers"]["relay"]["name"], "OpenAI");
        let (rc_on, rc_on_row) = api_config::codex_remote_compaction_v2_row(&enabled_doc, false);
        assert_eq!(rc_on, true);
        assert_eq!(rc_on_row["readOnly"], false);
        let disabled_toml = api_config::apply_codex_remote_compaction_v2(&enabled_toml, false).unwrap();
        let disabled_doc = native_document("codex", &disabled_toml).unwrap();
        assert_eq!(disabled_doc["model_providers"]["relay"]["name"], "relay");

        // 3. 自定义 provider（含本地代理 45221）可直接读写 supports_websockets，不做探测也不封禁。
        let ws_default = api_config::codex_websocket_view(&enabled_doc, false);
        assert_eq!(ws_default["state"], "custom");
        assert_eq!(ws_default["canToggle"], true);
        assert_eq!(ws_default["enabled"], false);
        let ws_on_toml = api_config::apply_codex_websocket_enabled(&enabled_toml, true).unwrap();
        assert!(ws_on_toml.contains("# 保留注释"));
        let ws_on_doc = native_document("codex", &ws_on_toml).unwrap();
        assert_eq!(ws_on_doc["model_providers"]["relay"]["supports_websockets"], true);
        let ws_on_view = api_config::codex_websocket_view(&ws_on_doc, false);
        assert_eq!(ws_on_view["enabled"], true);
        assert_eq!(ws_on_view["canToggle"], true);
        let ws_off_toml = api_config::apply_codex_websocket_enabled(&ws_on_toml, false).unwrap();
        let ws_off_doc = native_document("codex", &ws_off_toml).unwrap();
        assert_eq!(ws_off_doc["model_providers"]["relay"]["supports_websockets"], false);

        // 本地代理（45221）同样直接开关 supports_websockets，adapter 只读实例仅禁用开关。
        let local_proxy_toml = "model_provider = \"relay\"\n[model_providers.relay]\nbase_url = \"http://127.0.0.1:45221/v1\"\nsupports_websockets = true\n";
        let local_proxy_doc = native_document("codex", local_proxy_toml).unwrap();
        let ws_local = api_config::codex_websocket_view(&local_proxy_doc, false);
        assert_eq!(ws_local["state"], "custom");
        assert_eq!(ws_local["canToggle"], true);
        assert_eq!(ws_local["enabled"], true);
        let ws_local_off = api_config::apply_codex_websocket_enabled(local_proxy_toml, false).unwrap();
        let ws_local_off_doc = native_document("codex", &ws_local_off).unwrap();
        assert_eq!(ws_local_off_doc["model_providers"]["relay"]["supports_websockets"], false);
        let ws_readonly = api_config::codex_websocket_view(&local_proxy_doc, true);
        assert_eq!(ws_readonly["canToggle"], false);
    }

    #[test]
    fn instance_api_models_merge_into_claude_catalog_and_codex_catalog_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        // 1. Claude 自定义 apiModels 合并到模型目录并保留原生能力字段。
        crate::storage::test_write(
            dir.path(),
            crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({
                "instances": {
                    "claude:wsl:api": {
                        "apiDisplayName": "我的中转",
                        "apiModels": [
                            {"request": "claude-opus-4-6", "alias": "Opus 4.6 主力", "context": 1000000},
                            {"request": "custom-fast", "alias": "", "context": 200000}
                        ],
                        "hiddenModelIds": ["custom-fast"]
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let native_catalog = json!({
            "data": [
                {"id":"claude-opus-4-6","model":"claude-opus-4-6","displayName":"Claude Opus 4.6",
                 "supportedReasoningEfforts":[{"reasoningEffort":"high"},{"reasoningEffort":"max"}]},
                {"id":"custom-fast","model":"custom-fast","displayName":"Custom Fast",
                 "supportedReasoningEfforts":[{"reasoningEffort":"high"}]}
            ]
        });
        let decorated = decorate_claude_model_visibility_for_mode(
            dir.path(),
            "claude:wsl:api",
            native_catalog.clone(),
            true,
        )
        .unwrap();
        let rows = decorated["data"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["model"], "claude-opus-4-6");
        assert_eq!(rows[0]["displayName"], "Opus 4.6 主力");
        assert_eq!(rows[0]["contextWindow"], 1_000_000);
        assert_eq!(rows[0]["hiddenByInstance"], false);
        assert_eq!(rows[0]["supportedReasoningEfforts"].as_array().unwrap().len(), 2);
        assert_eq!(rows[1]["model"], "custom-fast");
        assert_eq!(rows[1]["displayName"], "custom-fast");
        assert_eq!(rows[1]["hiddenByInstance"], true);

        // 切回账号模式（is_api_mode = false）时，即使残留旧 apiModels 偏好也不覆盖账号原生目录。
        let account_decorated = decorate_claude_model_visibility_for_mode(
            dir.path(),
            "claude:wsl:api",
            native_catalog,
            false,
        )
        .unwrap();
        let acc_rows = account_decorated["data"].as_array().unwrap();
        assert_eq!(acc_rows[0]["displayName"], "Claude Opus 4.6");
        assert_eq!(acc_rows[1]["displayName"], "Custom Fast");

        // 2. Codex API 模型目录生成与读回，slug 保持实际请求模型，display_name 保存菜单显示名。
        let codex_home = dir.path().join("codex");
        std::fs::create_dir_all(&codex_home).unwrap();
        let specs = vec![
            elves_core::relay_config::InstanceApiModelSpec {
                request_model: "gpt-5.4".into(),
                alias: "GPT-5.4 主力".into(),
                context_window: 1_000_000,
            },
            elves_core::relay_config::InstanceApiModelSpec {
                request_model: "o4-mini".into(),
                alias: String::new(),
                context_window: 200_000,
            },
        ];
        let filename = elves_core::relay_config::write_instance_model_catalog_to_home(
            &codex_home,
            "",
            &specs,
            true,
        )
        .unwrap();
        assert_eq!(filename, "elves-model-catalog.json");
        let config_text = format!("model_catalog_json = \"{filename}\"\n");
        let read_back =
            elves_core::relay_config::read_instance_model_catalog_specs(&codex_home, &config_text);
        assert_eq!(read_back, specs);
        std::fs::write(codex_home.join("config.toml"), &config_text).unwrap();
        assert!(
            elves_core::relay_config::sync_instance_model_catalog_websockets_in_home(
                &codex_home,
                false
            )
            .unwrap()
        );
        let catalog_json: Value = serde_json::from_str(
            &std::fs::read_to_string(codex_home.join(filename)).unwrap(),
        )
        .unwrap();
        assert_eq!(catalog_json["models"][0]["slug"], "gpt-5.4");
        assert_eq!(catalog_json["models"][0]["display_name"], "GPT-5.4 主力");
        assert_eq!(catalog_json["models"][0]["prefer_websockets"], false);
    }

    #[test]
    fn codex_chatgpt_jwt_identity_and_claude_api_config_text_preserve_boundaries() {
        use base64::Engine;
        let dir = tempfile::tempdir().unwrap();
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"alg":"none"}"#);
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            r#"{"email":"alice@example.com","https://api.openai.com/auth":{"chatgpt_plan_type":"pro"}}"#,
        );
        let jwt = format!("{header}.{payload}.sig");
        std::fs::write(
            dir.path().join("auth.json"),
            serde_json::to_string(&json!({
                "auth_mode": "chatgpt",
                "tokens": { "id_token": jwt }
            }))
            .unwrap(),
        )
        .unwrap();
        let identity =
            elves_core::relay_config::chatgpt_account_identity_from_home(dir.path()).unwrap();
        assert_eq!(
            identity,
            (Some("alice@example.com".into()), Some("Pro".into()))
        );

        // Claude API 设置写入保留其他 env 和设置，支持 4 档固定角色 + 自定义行单表合并落盘至原生 env + modelPicker + availableModels。
        let before = "{\n  \"awaySummaryEnabled\": true,\n  \"model\": \"legacy-removed\",\n  \"env\": {\n    \"ANTHROPIC_API_KEY\": \"legacy-key\",\n    \"ANTHROPIC_SMALL_FAST_MODEL\": \"old-haiku\",\n    \"ANTHROPIC_MODEL\": \"legacy-removed\",\n    \"CLAUDE_CODE_PROMPT_CACHE_TTL\": \"1h\"\n  }\n}\n";
        let cfg = api_config::ClaudeApiConfigPayload {
            url: "https://relay.example.com".into(),
            key: "sk-ant-new".into(),
            auth_mode: "auth_token".into(),
            mappings: vec![
                api_config::ClaudeMappingRow {
                    role: "sonnet".into(),
                    alias: "GPT 6.1 Sol".into(),
                    request: "gpt-6.1-sol".into(),
                    supports_1m: true,
                },
                api_config::ClaudeMappingRow {
                    role: "opus".into(),
                    alias: "Opus 4.7".into(),
                    request: "claude-opus-4-7".into(),
                    supports_1m: true,
                },
                api_config::ClaudeMappingRow {
                    role: "fable".into(),
                    alias: String::new(),
                    request: String::new(), // 留空自动沿用 Sonnet
                    supports_1m: false,
                },
                api_config::ClaudeMappingRow {
                    role: "haiku".into(),
                    alias: String::new(),
                    request: String::new(), // 留空自动沿用 Sonnet
                    supports_1m: false,
                },
                api_config::ClaudeMappingRow {
                    role: "custom".into(),
                    alias: "DeepSeek".into(),
                    request: "deepseek-reasoner".into(),
                    supports_1m: false,
                },
            ],
        };
        let (change_payload, pref_models, mapping_meta) =
            api_config::resolve_claude_api_plan(&cfg).unwrap();
        assert_eq!(pref_models.len(), 3);
        assert_eq!(pref_models[0].request_model, "gpt-6.1-sol");
        assert_eq!(pref_models[0].context_window, 1_000_000);
        assert_eq!(pref_models[1].request_model, "claude-opus-4-7");
        assert_eq!(pref_models[2].request_model, "deepseek-reasoner");
        assert_eq!(pref_models[2].alias, "DeepSeek");
        assert_eq!(
            mapping_meta["inheritedRoles"],
            json!({"fable": "gpt-6.1-sol[1m]", "haiku": "gpt-6.1-sol[1m]"})
        );

        let after = api_config::update_claude_api_config_text(before, &change_payload).unwrap();
        let doc = native_document("claude", &after).unwrap();
        assert_eq!(doc["awaySummaryEnabled"], true);
        assert_eq!(doc["env"]["ANTHROPIC_BASE_URL"], "https://relay.example.com");
        assert_eq!(doc["env"]["ANTHROPIC_AUTH_TOKEN"], "sk-ant-new");
        assert!(doc["env"]["ANTHROPIC_API_KEY"].is_null());
        assert!(doc["env"]["ANTHROPIC_SMALL_FAST_MODEL"].is_null());
        assert_eq!(doc["env"]["CLAUDE_CODE_PROMPT_CACHE_TTL"], "1h");
        assert_eq!(doc["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL"], "gpt-6.1-sol[1m]");
        assert_eq!(doc["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"], "GPT 6.1 Sol");
        assert_eq!(doc["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL"], "claude-opus-4-7[1m]");
        assert_eq!(doc["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"], "Opus 4.7");
        assert_eq!(doc["env"]["ANTHROPIC_DEFAULT_FABLE_MODEL"], "gpt-6.1-sol[1m]");
        assert_eq!(doc["env"]["ANTHROPIC_DEFAULT_HAIKU_MODEL"], "gpt-6.1-sol[1m]");
        // 回退模型必须与 modelPicker 的精确 id（含 [1m]）一致，写成裸 id 会让 CLI 多追加一条同名 Custom 行。
        assert_eq!(doc["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol[1m]");
        assert_eq!(doc["model"], "gpt-6.1-sol[1m]");
        assert_eq!(doc["modelPicker"]["replaceBuiltInOptions"], true);
        let options = doc["modelPicker"]["options"].as_array().unwrap();
        assert_eq!(options.len(), 3);
        assert_eq!(options[0], json!({"model": "gpt-6.1-sol[1m]", "label": "GPT 6.1 Sol"}));
        assert_eq!(options[1], json!({"model": "claude-opus-4-7[1m]", "label": "Opus 4.7"}));
        assert_eq!(options[2], json!({"model": "deepseek-reasoner", "label": "DeepSeek"}));
        assert_eq!(
            doc["availableModels"],
            json!(["gpt-6.1-sol", "claude-opus-4-7", "deepseek-reasoner"])
        );

        // 回读验证：保留留空角色（fable/haiku）的跟随语义，不展开为硬编码，且取消 1M 的模型不再从窗口大小反推勾回。
        let pref_for_read = json!({
            "apiModels": [
                {"request": "claude-sonnet-4-6", "alias": "Sonnet", "context": 1000000}
            ],
            "claudeMappingMeta": mapping_meta
        });
        let (_, _, _, read_rows) = api_config::read_claude_api_state(&doc, &pref_for_read);
        assert_eq!(read_rows[0].request, "gpt-6.1-sol");
        assert_eq!(read_rows[0].supports_1m, true);
        assert_eq!(read_rows[2].role, "fable");
        assert_eq!(read_rows[2].request, "");
        assert_eq!(read_rows[3].role, "haiku");
        assert_eq!(read_rows[3].request, "");

        // 仅原生无 [1m] 后缀时，即使已知模型默认窗口 1M 也不自动勾回 supports_1m，且合并原生 availableModels 避免丢失白名单。
        let non_1m_doc = json!({
            "env": {
                "ANTHROPIC_AUTH_TOKEN": "",
                "ANTHROPIC_API_KEY": "sk-ant-only-key",
                "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-4-6"
            },
            "availableModels": ["claude-sonnet-4-6", "extra-whitelisted-model"]
        });
        let (fallback_url, fallback_key, fallback_mode, merged_rows) =
            api_config::read_claude_api_state(&non_1m_doc, &pref_for_read);
        assert_eq!(fallback_url, "https://api.anthropic.com");
        assert_eq!(fallback_key, "sk-ant-only-key");
        assert_eq!(fallback_mode, "api_key");
        assert_eq!(merged_rows[0].supports_1m, false);
        assert!(merged_rows.iter().any(|row| row.role == "custom" && row.request == "extra-whitelisted-model"));

        // 切换为 api_key 鉴权模式时，写入 ANTHROPIC_API_KEY 并清理 ANTHROPIC_AUTH_TOKEN。
        let mut api_key_cfg = cfg.clone();
        api_key_cfg.auth_mode = "api_key".into();
        let (api_key_change, _, _) = api_config::resolve_claude_api_plan(&api_key_cfg).unwrap();
        let after_key = api_config::update_claude_api_config_text(&after, &api_key_change).unwrap();
        let doc_key = native_document("claude", &after_key).unwrap();
        assert_eq!(doc_key["env"]["ANTHROPIC_API_KEY"], "sk-ant-new");
        assert!(doc_key["env"]["ANTHROPIC_AUTH_TOKEN"].is_null());

        // 装饰目录时兼容原生带 `[1m]` 后缀的模型 ID 匹配已有能力字段，且保留原生 model 执行 ID 避免发送 400。
        let dir2 = tempfile::tempdir().unwrap();
        crate::storage::test_write(
            dir2.path(),
            crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({
                "instances": {
                    "claude:wsl:1m": {
                        "apiModels": [
                            {"request": "gpt-6.1-sol", "alias": "GPT 6.1 Sol", "context": 1000000},
                            {"request": "not-in-native-cli", "alias": "幽灵模型", "context": 200000}
                        ]
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let decorated_1m = decorate_claude_model_visibility_for_mode(
            dir2.path(),
            "claude:wsl:1m",
            json!({
                "data": [
                    {"id": "gpt-6.1-sol[1m]", "model": "gpt-6.1-sol[1m]", "displayName": "gpt-6.1-sol",
                     "supportedReasoningEfforts": [{"reasoningEffort": "high"}, {"reasoningEffort": "max"}]}
                ]
            }),
            true,
        )
        .unwrap();
        assert_eq!(decorated_1m["data"].as_array().unwrap().len(), 1);
        assert_eq!(decorated_1m["data"][0]["model"], "gpt-6.1-sol[1m]");
        assert_eq!(decorated_1m["data"][0]["displayName"], "GPT 6.1 Sol");
        assert_eq!(decorated_1m["data"][0]["contextWindow"], 1_000_000);
        assert_eq!(
            decorated_1m["data"][0]["supportedReasoningEfforts"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        // 损坏的 auth.json 拒绝覆写，避免清空原有登录配置。
        let broken_home = tempfile::tempdir().unwrap();
        std::fs::write(broken_home.path().join("auth.json"), "{broken json").unwrap();
        let broken_err =
            api_config::prepare_codex_auth_api_key_bytes(broken_home.path(), "sk-new").unwrap_err();
        assert_eq!(broken_err.code, 422);
    }

    #[test]
    fn claude_api_save_aligns_default_model_ids_with_picker_so_catalog_has_no_duplicate() {
        // 复现截图：model / ANTHROPIC_MODEL 为裸 gpt-6.1-sol，modelPicker 里同一模型是 gpt-6.1-sol[1m]，
        // 原生 CLI 会因此多返回一条裸 id 的 Custom 行。重新保存 API 设置时必须把默认模型对齐到 picker 精确 id。
        let before = r#"{"model":"gpt-6.1-sol","availableModels":["gpt-6.1-sol","gpt-6-astra"],
            "env":{"ANTHROPIC_MODEL":"gpt-6.1-sol","ANTHROPIC_DEFAULT_MODEL":"GPT-6.1-SOL",
            "CLAUDE_CODE_SUBAGENT_MODEL":"gpt-6.1-sol","ANTHROPIC_API_KEY":"old"}}"#;
        let payload = |sol_1m: bool| {
            let cfg = api_config::ClaudeApiConfigPayload {
                url: "https://relay.example.com".into(),
                key: "sk-new".into(),
                auth_mode: "auth_token".into(),
                mappings: vec![
                    api_config::ClaudeMappingRow {
                        role: "sonnet".into(),
                        alias: "gpt 6.1 sol".into(),
                        request: "gpt-6.1-sol".into(),
                        supports_1m: sol_1m,
                    },
                    api_config::ClaudeMappingRow {
                        role: "opus".into(),
                        alias: String::new(),
                        request: "gpt-6-astra".into(),
                        supports_1m: true,
                    },
                    api_config::ClaudeMappingRow {
                        role: "fable".into(),
                        alias: String::new(),
                        request: String::new(),
                        supports_1m: false,
                    },
                    api_config::ClaudeMappingRow {
                        role: "haiku".into(),
                        alias: String::new(),
                        request: String::new(),
                        supports_1m: false,
                    },
                ],
            };
            api_config::resolve_claude_api_plan(&cfg).unwrap().0
        };
        let on = payload(true);
        assert_eq!(on["fallbackModel"], "gpt-6.1-sol[1m]");
        let aligned = native_document(
            "claude",
            &api_config::update_claude_api_config_text(before, &on).unwrap(),
        )
        .unwrap();
        assert_eq!(aligned["model"], "gpt-6.1-sol[1m]");
        assert_eq!(aligned["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol[1m]");
        assert_eq!(aligned["env"]["ANTHROPIC_DEFAULT_MODEL"], "gpt-6.1-sol[1m]");
        // 不属于 Elves 管理的子代理模型保持用户原值。
        assert_eq!(aligned["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "gpt-6.1-sol");
        // 取消 1M 后反向对齐：已有 [1m] 的默认模型改回 picker 的裸 id。
        let off = payload(false);
        assert_eq!(off["fallbackModel"], "gpt-6.1-sol");
        let reverted = native_document(
            "claude",
            &api_config::update_claude_api_config_text(
                &serde_json::to_string(&aligned).unwrap(),
                &off,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(reverted["model"], "gpt-6.1-sol");
        assert_eq!(reverted["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol");
        // 已一致的默认模型不被改写，不在 picker 内的自定义默认模型（白名单内）保持原样。
        let untouched =
            r#"{"model":"gpt-6-astra[1m]","availableModels":["gpt-6.1-sol","gpt-6-astra"]}"#;
        let same = native_document(
            "claude",
            &api_config::update_claude_api_config_text(untouched, &on).unwrap(),
        )
        .unwrap();
        assert_eq!(same["model"], "gpt-6-astra[1m]");
    }

    #[test]
    fn claude_api_model_rows_differing_only_by_1m_suffix_are_listed_once() {
        // 复现截图：原生目录同时有 4 个 [1m] 的 picker 行和 1 个裸 id 的 Custom 行，显示模型列表必须只有 4 条，
        // 被合并的裸 id 记入 equivalentModels，原生 id 与能力字段保持不变。
        let directory = tempfile::tempdir().unwrap();
        crate::storage::test_write(
            directory.path(),
            crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({"instances":{"claude:wsl:dup":{
                "apiModels":[
                    {"request":"gpt-6.1-sol","alias":"gpt 6.1 sol","context":1000000},
                    {"request":"gpt-6-astra","alias":"gpt-6-astra","context":1000000}],
                "hiddenModelIds":["gpt-6.1-sol"]}}}))
            .unwrap(),
        )
        .unwrap();
        let efforts = json!([{"reasoningEffort":"high"},{"reasoningEffort":"max"}]);
        let native = json!({"data":[
            {"id":"gpt-6.1-sol[1m]","model":"gpt-6.1-sol[1m]","resolvedModel":"gpt-6.1-sol[1m]",
             "displayName":"gpt 6.1 sol","supportedReasoningEfforts":efforts},
            {"id":"gpt-6-astra[1m]","model":"gpt-6-astra[1m]","resolvedModel":"gpt-6-astra[1m]",
             "displayName":"gpt-6-astra","supportedReasoningEfforts":efforts},
            {"id":"gpt-6.1-sol","model":"gpt-6.1-sol","resolvedModel":"gpt-6.1-sol",
             "displayName":"gpt-6.1-sol","supportedReasoningEfforts":efforts}]});
        let shown = decorate_claude_model_visibility_for_mode(
            directory.path(),
            "claude:wsl:dup",
            native.clone(),
            true,
        )
        .unwrap();
        let rows = shown["data"].as_array().unwrap();
        assert_eq!(rows.len(), 2, "同一个模型不能因 [1m] 写法不同列两次");
        assert_eq!(rows[0]["model"], "gpt-6.1-sol[1m]");
        assert_eq!(rows[0]["displayName"], "gpt 6.1 sol");
        assert_eq!(rows[0]["equivalentModels"], json!(["gpt-6.1-sol"]));
        assert_eq!(rows[0]["supportedReasoningEfforts"], efforts);
        assert!(rows[1].get("equivalentModels").is_none());
        // 旧的“隐藏裸 id”偏好只对精确 id 生效，不会把保留下来的 [1m] 行隐藏。
        assert_eq!(rows[0]["hiddenByInstance"], false);
        // 非 API 模式（账号登录）下 Sonnet 与 Sonnet[1m] 是两个不同选择，保持原生目录不合并。
        let official = decorate_claude_model_visibility_for_mode(
            directory.path(),
            "claude:wsl:dup",
            native,
            false,
        )
        .unwrap();
        assert_eq!(official["data"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn antigravity_model_visibility_defaults_and_permission_preferences_are_instance_scoped() {
        let directory = tempfile::tempdir().unwrap();
        crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({
                "instances": {
                    "antigravity:local": {
                        "defaultModel": "claude-opus-5-5",
                        "defaultReasoningEffort": "high",
                        "hiddenModelIds": ["gpt-oss-120b"],
                        "defaultPermissionMode": "accept-edits"
                    },
                    "antigravity:wsl:other": {
                        "defaultPermissionMode": "bypassPermissions"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let catalog = json!({
            "data": [
                {
                    "model": "gemini-4-neon",
                    "supportedReasoningEfforts": [{"reasoningEffort": "high"}, {"reasoningEffort": "xhigh"}]
                },
                {
                    "model": "claude-opus-5-5",
                    "supportedReasoningEfforts": [{"reasoningEffort": "medium"}, {"reasoningEffort": "high"}]
                },
                {
                    "model": "gpt-oss-120b",
                    "supportedReasoningEfforts": [{"reasoningEffort": "medium"}]
                }
            ],
            "defaultModel": "gemini-4-neon",
            "defaultReasoningEffort": "xhigh"
        });
        let local = decorate_antigravity_model_visibility(
            directory.path(),
            "antigravity:local",
            catalog.clone(),
        )
        .unwrap();
        // 移除「实例默认值」后，仅叠加显示模型标记，不再用旧偏好覆盖 ACP 原生 defaultModel / defaultReasoningEffort。
        assert_eq!(local["defaultModel"], "gemini-4-neon");
        assert_eq!(local["defaultReasoningEffort"], "xhigh");
        assert_eq!(local["data"][0]["hiddenByInstance"], false);
        assert_eq!(local["data"][1]["hiddenByInstance"], false);
        assert_eq!(local["data"][2]["hiddenByInstance"], true);

        let other = decorate_antigravity_model_visibility(
            directory.path(),
            "antigravity:wsl:other",
            catalog,
        )
        .unwrap();
        assert_eq!(other["defaultModel"], "gemini-4-neon");
        assert_eq!(other["data"][2]["hiddenByInstance"], false);

        assert_eq!(
            antigravity_default_permission_mode(directory.path(), "antigravity:local").unwrap(),
            "accept-edits"
        );
        assert_eq!(
            antigravity_default_permission_mode(directory.path(), "antigravity:wsl:other").unwrap(),
            "bypassPermissions"
        );
        assert_eq!(
            antigravity_default_permission_mode(directory.path(), "antigravity:wsl:unset").unwrap(),
            "default"
        );
    }

    #[test]
    fn unified_auto_compact_percent_rules_cover_codex_claude_and_antigravity() {
        // 1. 通用校验：三端统一范围 50～98%。
        assert!(validate_auto_compact_percent("codex", &json!(49)).is_err());
        assert_eq!(validate_auto_compact_percent("codex", &json!(50)).unwrap(), Some(50));
        assert_eq!(validate_auto_compact_percent("codex", &json!(98)).unwrap(), Some(98));
        assert!(validate_auto_compact_percent("codex", &json!(99)).is_err());
        assert_eq!(validate_auto_compact_percent("codex", &Value::Null).unwrap(), None);

        assert!(validate_auto_compact_percent("claude", &json!(49)).is_err());
        assert_eq!(validate_auto_compact_percent("claude", &json!(50)).unwrap(), Some(50));
        assert_eq!(validate_auto_compact_percent("claude", &json!(98)).unwrap(), Some(98));
        assert!(validate_auto_compact_percent("claude", &json!(99)).is_err());

        assert!(validate_auto_compact_percent("antigravity", &json!(49)).is_err());
        assert_eq!(validate_auto_compact_percent("antigravity", &json!(50)).unwrap(), Some(50));
        assert_eq!(validate_auto_compact_percent("antigravity", &json!(98)).unwrap(), Some(98));
        assert!(validate_auto_compact_percent("antigravity", &json!(99)).is_err());

        // 2. Codex：按实例模型目录动态换算 model_auto_compact_token_limit，不写死 1M。
        let dir = tempfile::tempdir().unwrap();
        let codex_home = dir.path().join("codex-home");
        std::fs::create_dir_all(&codex_home).unwrap();
        std::fs::write(
            codex_home.join("custom-catalog.json"),
            serde_json::to_string(&json!({
                "models": [
                    {"slug": "gpt-6.1-sol", "context_window": 600000, "max_context_window": 600000},
                    {"slug": "gpt-6-luna", "context_window": 372000, "max_context_window": 372000}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        crate::storage::test_write(dir.path(), crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({
                "instances": {
                    "codex:local": { "autoCompactPercent": 85 },
                    "antigravity:local": { "autoCompactPercent": 88 }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let codex_doc = json!({"model_catalog_json": "custom-catalog.json", "model": "gpt-6.1-sol"});
        let mut params_sol = json!({"model": "gpt-6.1-sol"});
        apply_codex_auto_compact(
            dir.path(),
            "codex:local",
            &codex_home,
            &codex_doc,
            Some("gpt-6.1-sol"),
            &mut params_sol,
        );
        assert_eq!(params_sol["config"]["model_auto_compact_token_limit"], 510_000);
        let mut params_luna = json!({"model": "gpt-6-luna"});
        apply_codex_auto_compact(
            dir.path(),
            "codex:local",
            &codex_home,
            &codex_doc,
            Some("gpt-6-luna"),
            &mut params_luna,
        );
        assert_eq!(params_luna["config"]["model_auto_compact_token_limit"], 316_200);

        // Codex 读取视图：自动压缩阈值输入框左侧不显示预览信息。
        let (v_set, row_set) = codex_auto_compact_row(&json!(85), false).unwrap();
        assert_eq!(v_set, 85);
        assert_eq!(row_set["cliPreview"], "");
        assert_eq!(row_set["unit"], "%");
        let (v_default, row_default) = codex_auto_compact_row(&Value::Null, false).unwrap();
        assert!(v_default.is_null());
        assert_eq!(row_default["cliPreview"], "");
        assert_eq!(row_default["defaultLabel"], "95%");
        // 未设置偏好且 config.toml 无静态 model_auto_compact_token_limit 时，Codex 默认按 95% 下发。
        let mut params_default = json!({"model": "gpt-6.1-sol"});
        apply_codex_auto_compact(
            dir.path(),
            "codex:unset",
            &codex_home,
            &codex_doc,
            Some("gpt-6.1-sol"),
            &mut params_default,
        );
        assert_eq!(params_default["config"]["model_auto_compact_token_limit"], 570_000);
        // 未设置偏好但 config.toml 手写静态值时，尊重原生静态值不覆盖。
        let codex_static_doc = json!({"model_catalog_json": "custom-catalog.json", "model": "gpt-6.1-sol", "model_auto_compact_token_limit": 420_000});
        let mut params_static = json!({"model": "gpt-6.1-sol"});
        apply_codex_auto_compact(
            dir.path(),
            "codex:unset",
            &codex_home,
            &codex_static_doc,
            Some("gpt-6.1-sol"),
            &mut params_static,
        );
        assert!(params_static["config"]["model_auto_compact_token_limit"].is_null());

        // 清理 Codex 静态 model_auto_compact_token_limit 时保留注释和无关配置。
        let cleaned = clear_codex_static_auto_compact(
            "# 注释\nmodel = \"gpt-6.1-sol\"\nmodel_auto_compact_token_limit = 900000\n",
        )
        .unwrap();
        assert!(cleaned.contains("# 注释"));
        assert!(native_document("codex", &cleaned).unwrap()["model_auto_compact_token_limit"].is_null());

        // 3. Claude：直接读写 settings.json 的 env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE，保留其他 env 键；未填默认 95%。
        let claude_before = "{\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://fixture.invalid\",\n    \"CLAUDE_CODE_MAX_CONTEXT_TOKENS\": \"600000\"\n  }\n}\n";
        let claude_saved = updated_native(
            "claude",
            "general",
            claude_before,
            &json!({"autoCompactPercent": 85}),
        )
        .unwrap();
        let claude_doc = native_document("claude", &claude_saved).unwrap();
        assert_eq!(claude_doc["env"]["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"], "85");
        assert_eq!(claude_doc["env"]["ANTHROPIC_BASE_URL"], "https://fixture.invalid");
        let (c_val, c_row) = claude_auto_compact_row(&claude_doc);
        assert_eq!(c_val, 85);
        assert_eq!(c_row["cliPreview"], "");
        let (_, c_low_row) = claude_auto_compact_row(&json!({"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"40"}}));
        assert_eq!(c_low_row["cliPreview"], "");
        assert_eq!(c_low_row["defaultLabel"], "40%");
        let (_, c_high_row) = claude_auto_compact_row(&json!({"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"99"}}));
        assert_eq!(c_high_row["cliPreview"], "");
        assert_eq!(c_high_row["defaultLabel"], "99%");
        let claude_cleared = updated_native(
            "claude",
            "general",
            &claude_saved,
            &json!({"autoCompactPercent": null}),
        )
        .unwrap();
        let claude_cleared_doc = native_document("claude", &claude_cleared).unwrap();
        assert!(claude_cleared_doc["env"]["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"].is_null());
        assert_eq!(claude_cleared_doc["env"]["ANTHROPIC_BASE_URL"], "https://fixture.invalid");
        let (c_def_val, c_def_row) = claude_auto_compact_row(&claude_cleared_doc);
        assert!(c_def_val.is_null());
        assert_eq!(c_def_row["cliPreview"], "");
        assert_eq!(c_def_row["defaultLabel"], "95%");
        assert!(
            updated_native("claude", "general", claude_before, &json!({"autoCompactPercent": 49}))
                .is_err()
        );
        assert!(
            updated_native("claude", "general", claude_before, &json!({"autoCompactPercent": 99}))
                .is_err()
        );
        assert!(
            updated_native("claude", "general", claude_before, &json!({"autoCompactWindow": 600000}))
                .is_err()
        );

        // 4. Antigravity：版本 >= 1.5.15 可写，低于 1.5.15 只读；
        // 未设上下文大小时传百分比（默认 95%），设置上下文大小后按 floor(contextWindow * percent / 100) 传入精确 Token 数。
        assert_eq!(parse_semver("1.5.18"), Some((1, 5, 18)));
        assert_eq!(parse_semver("agy v1.5.15-beta.1"), Some((1, 5, 15)));
        assert_eq!(
            antigravity_auto_compact_override(dir.path(), "antigravity:local").unwrap(),
            Some("88%".into())
        );
        assert_eq!(
            antigravity_auto_compact_override(dir.path(), "antigravity:unset").unwrap(),
            Some("95%".into())
        );
        crate::storage::test_write(dir.path(), crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({
                "instances": {
                    "antigravity:with-ctx-default": { "contextWindow": 600_000 },
                    "antigravity:with-ctx-pct": { "contextWindow": 600_000, "autoCompactPercent": 95 },
                    "antigravity:with-ctx-80": { "contextWindow": 600_000, "autoCompactPercent": 80 }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            antigravity_auto_compact_override(dir.path(), "antigravity:with-ctx-default").unwrap(),
            Some("570000".into())
        );
        assert_eq!(
            antigravity_auto_compact_override(dir.path(), "antigravity:with-ctx-pct").unwrap(),
            Some("570000".into())
        );
        assert_eq!(
            antigravity_auto_compact_override(dir.path(), "antigravity:with-ctx-80").unwrap(),
            Some("480000".into())
        );
        assert_eq!(
            antigravity_context_window(dir.path(), "antigravity:with-ctx-pct").unwrap(),
            Some(600_000)
        );
        let (a_val, a_row) =
            antigravity_auto_compact_row(&json!(88), &Ok((1, 5, 18))).unwrap();
        assert_eq!(a_val, 88);
        assert_eq!(a_row["readOnly"], false);
        assert_eq!(a_row["cliPreview"], "");
        assert_eq!(a_row["defaultLabel"], "95%");
        let (a_def_val, a_def_row) =
            antigravity_auto_compact_row(&Value::Null, &Ok((1, 5, 18))).unwrap();
        assert!(a_def_val.is_null());
        assert_eq!(a_def_row["cliPreview"], "");
        let (_, a_old) =
            antigravity_auto_compact_row(&Value::Null, &Ok((1, 5, 14))).unwrap();
        assert_eq!(a_old["readOnly"], true);
        assert!(a_old["readOnlyReason"].as_str().unwrap().contains("1.5.15"));
        assert_eq!(a_old["cliPreview"], "原生默认（随模型）");

        let model_catalog = json!({"data":[
            {"model":"gpt-6.1-sol","displayName":"GPT-6.1 Sol"},
            {"model":"gpt-6.1-terra","displayName":"GPT-6.1 Terra"}
        ]});
        // 未设置过偏好时：开关默认关闭、模型默认跟随会话模型、策略默认「默认使用」。
        let unset_pref = compaction_model_preference(dir.path(), "codex:unset").unwrap();
        assert_eq!(
            unset_pref,
            CompactionModelPreference {
                enabled: false,
                model: None,
                mode: CompactionModelMode::Always,
            }
        );
        let model_row = compaction_model_row(
            Some(&model_catalog),
            false,
            Some("gpt-6.1-sol"),
            CompactionModelMode::Always,
            false,
            None,
        );
        assert_eq!(model_row["id"], "compactionModel");
        assert_eq!(model_row["label"], "手动压缩模型");
        assert_eq!(model_row["group"], "缓存与压缩");
        assert_eq!(model_row["readOnly"], false);
        assert_eq!(model_row["enabledKey"], "compactionModelEnabled");
        assert_eq!(model_row["enabledValue"], false);
        assert_eq!(model_row["value"], "gpt-6.1-sol");
        assert_eq!(model_row["modeKey"], "compactionModelMode");
        assert_eq!(model_row["modeValue"], "always");
        assert_eq!(model_row["modeOptions"].as_array().unwrap().len(), 2);
        assert_eq!(model_row["modeOptions"][0]["value"], "always");
        assert_eq!(model_row["modeOptions"][0]["description"], "手动压缩时始终切换");
        assert_eq!(model_row["modeOptions"][1]["value"], "cache_expired");
        assert_eq!(model_row["modeOptions"][1]["description"], "无有效缓存时切换");
        assert_eq!(model_row["options"].as_array().unwrap().len(), 3);

        // 压缩模型开关与策略解析：关闭时绝不切换；开启后缓存失效使用仅在 cache_valid == false 时切换；默认使用始终切换；同模型不切换。
        let pref_disabled = CompactionModelPreference {
            enabled: false,
            model: Some("gpt-6.1-sol".into()),
            mode: CompactionModelMode::Always,
        };
        assert_eq!(resolve_manual_compaction_model(&pref_disabled, "gpt-6.1-terra", false), None);
        let pref_expired = CompactionModelPreference {
            enabled: true,
            model: Some("gpt-6.1-sol".into()),
            mode: CompactionModelMode::CacheExpired,
        };
        assert_eq!(resolve_manual_compaction_model(&pref_expired, "gpt-6.1-terra", true), None);
        assert_eq!(
            resolve_manual_compaction_model(&pref_expired, "gpt-6.1-terra", false).as_deref(),
            Some("gpt-6.1-sol")
        );
        assert_eq!(resolve_manual_compaction_model(&pref_expired, "gpt-6.1-sol", false), None);
        let pref_always = CompactionModelPreference {
            enabled: true,
            model: Some("gpt-6.1-sol".into()),
            mode: CompactionModelMode::Always,
        };
        assert!(!pref_disabled.needs_cache_check("gpt-6.1-terra"));
        assert!(!pref_always.needs_cache_check("gpt-6.1-terra"));
        assert!(!pref_expired.needs_cache_check("GPT-6.1-sol"));
        assert!(pref_expired.needs_cache_check("gpt-6.1-terra"));
        assert_eq!(
            resolve_manual_compaction_model(&pref_always, "gpt-6.1-terra", true).as_deref(),
            Some("gpt-6.1-sol")
        );
        // 已有策略在模型切回「跟随会话模型」或关闭开关后仍独立保留，不被重置。
        crate::storage::test_write(dir.path(), crate::storage::Domain::InstancePreferences,
            serde_json::to_string(&json!({
                "instances": {
                    "codex:saved": {
                        "compactionModelEnabled": false,
                        "compactionModelMode": "cache_expired"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let preserved = compaction_model_preference(dir.path(), "codex:saved").unwrap();
        assert!(!preserved.enabled);
        assert_eq!(preserved.model, None);
        assert_eq!(preserved.mode, CompactionModelMode::CacheExpired);
        assert!(validate_compaction_model_choice(Some("gpt-6.1-sol"), Some(&model_catalog)).is_ok());
        assert!(validate_compaction_model_choice(Some("unknown-model"), Some(&model_catalog)).is_err());

        let prompt_row = unsupported_compaction_prompt_row("");
        assert_eq!(prompt_row["id"], "compactionPrompt");
        assert_eq!(prompt_row["group"], "缓存与压缩");
        assert_eq!(prompt_row["readOnly"], true);
        assert_eq!(prompt_row["cliPreview"], "不支持");
        assert_eq!(prompt_row["readOnlyReason"], "");
    }

    #[test]
    fn context_window_and_prompt_cache_ttl_cover_codex_claude_and_antigravity() {
        // 1. Codex 上下文大小读写 config.toml 的 model_context_window，缓存时间标为不支持。
        let before_codex = "\u{feff}# 保留注释\r\nmodel = \"gpt-6.1-sol\"\r\n";
        assert!(updated_native("codex", "general", before_codex, &json!({"contextWindow": 10_000})).is_err());
        let codex_saved = updated_native("codex", "general", before_codex, &json!({"contextWindow": 600_000})).unwrap();
        assert!(codex_saved.starts_with('\u{feff}'));
        assert!(codex_saved.contains("# 保留注释\r\n"));
        let codex_doc = native_document("codex", &codex_saved).unwrap();
        assert_eq!(codex_doc["model_context_window"], 600_000);
        let (cv, crow) = codex_context_window_row(&codex_doc, false);
        assert_eq!(cv, 600_000);
        assert_eq!(crow["cliPreview"], "600,000");
        assert_eq!(crow["unit"], "TK");
        assert_eq!(crow["readOnly"], false);
        let codex_cleared = updated_native("codex", "general", &codex_saved, &json!({"contextWindow": null})).unwrap();
        let codex_cleared_doc = native_document("codex", &codex_cleared).unwrap();
        assert!(codex_cleared_doc["model_context_window"].is_null());
        // Codex 上下文大小设置页只读 config.toml，不再从模型目录猜值；未配置时与 Claude/AGY 统一展示「原生默认（随模型）」且不填默认输入。
        let (cv_def, crow_def) = codex_context_window_row(&codex_cleared_doc, false);
        assert!(cv_def.is_null());
        assert_eq!(crow_def["cliPreview"], "原生默认（随模型）");
        assert!(crow_def.get("defaultInputValue").is_none());
        assert!(updated_native("codex", "general", before_codex, &json!({"promptCacheTtl": "1h"})).is_err());

        // 2. Claude 上下文大小读写 env.CLAUDE_CODE_AUTO_COMPACT_WINDOW，缓存时间读写 env.CLAUDE_CODE_PROMPT_CACHE_TTL。
        let before_claude = "{\n  \"promptCacheTtl\": \"5m\",\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://fixture.invalid\"\n  }\n}\n";
        let (cl_def_v, cl_def_row) = claude_context_window_row(&native_document("claude", before_claude).unwrap());
        assert!(cl_def_v.is_null());
        assert_eq!(cl_def_row["cliPreview"], "原生默认（随模型）");
        assert!(cl_def_row.get("defaultInputValue").is_none());
        assert!(updated_native("claude", "general", before_claude, &json!({"contextWindow": 99_999})).is_err());
        let claude_ctx_saved = updated_native("claude", "general", before_claude, &json!({"contextWindow": 500_000})).unwrap();
        let claude_ctx_doc = native_document("claude", &claude_ctx_saved).unwrap();
        assert_eq!(claude_ctx_doc["env"]["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "500000");
        assert_eq!(claude_ctx_doc["env"]["ANTHROPIC_BASE_URL"], "https://fixture.invalid");
        let (cl_v, cl_row) = claude_context_window_row(&claude_ctx_doc);
        assert_eq!(cl_v, 500_000);
        assert_eq!(cl_row["cliPreview"], "500,000");
        assert!(cl_row.get("defaultInputValue").is_none());
        assert_eq!(cl_row["unit"], "TK");
        let (_, cl_low_row) = claude_context_window_row(&json!({"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"50000"}}));
        assert_eq!(cl_low_row["cliPreview"], "原生配置：50,000（低于 100,000）");
        let (_, cl_bad_row) = claude_context_window_row(&json!({"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"bad"}}));
        assert_eq!(cl_bad_row["valueInvalid"], true);
        let (_, suffix_row) = claude_context_window_row(&json!({"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"600k"}}));
        assert_eq!(suffix_row["value"], 600_000);
        assert_eq!(parse_claude_token_count(&json!("1m")), Some(1_000_000));
        let claude_ctx_cleared = updated_native("claude", "general", &claude_ctx_saved, &json!({"contextWindow": null})).unwrap();
        assert!(native_document("claude", &claude_ctx_cleared).unwrap()["env"]["CLAUDE_CODE_AUTO_COMPACT_WINDOW"].is_null());

        let claude_ttl_saved = updated_native("claude", "general", before_claude, &json!({"promptCacheTtl": "1h"})).unwrap();
        let claude_ttl_doc = native_document("claude", &claude_ttl_saved).unwrap();
        assert_eq!(claude_ttl_doc["env"]["CLAUDE_CODE_PROMPT_CACHE_TTL"], "1h");
        assert!(claude_ttl_doc["promptCacheTtl"].is_null(), "写入 env 时须清理顶层旧 promptCacheTtl");
        let (ttl_v, ttl_row) = claude_prompt_cache_ttl_row(&claude_ttl_doc);
        assert_eq!(ttl_v, "1h");
        assert_eq!(ttl_row["readOnly"], false);
        let claude_ttl_cleared = updated_native("claude", "general", &claude_ttl_saved, &json!({"promptCacheTtl": null})).unwrap();
        let claude_ttl_cleared_doc = native_document("claude", &claude_ttl_cleared).unwrap();
        assert!(claude_ttl_cleared_doc["env"]["CLAUDE_CODE_PROMPT_CACHE_TTL"].is_null());
        assert!(claude_ttl_cleared_doc["promptCacheTtl"].is_null());
        assert!(updated_native("claude", "general", before_claude, &json!({"promptCacheTtl": "2h"})).is_err());
        let (bad_ttl_v, bad_ttl_row) = claude_prompt_cache_ttl_row(&json!({"env":{"CLAUDE_CODE_PROMPT_CACHE_TTL":"2h"}}));
        assert!(bad_ttl_v.is_null());
        assert_eq!(bad_ttl_row["readOnly"], true);
        assert_eq!(bad_ttl_row["valueInvalid"], true);

        // 3. Antigravity 上下文大小放开可编辑（对齐 Claude，≥100k TK，需 agy >= 1.5.15），缓存时间仍展示只读「不支持」。
        assert!(validate_context_window("antigravity", &json!(99_999)).is_err());
        assert_eq!(
            validate_context_window("antigravity", &json!(600_000)).unwrap(),
            Some(600_000)
        );
        let (agy_ctx_v, agy_ctx) =
            antigravity_context_window_row(&json!(600_000), &Ok((1, 5, 18))).unwrap();
        assert_eq!(agy_ctx_v, 600_000);
        assert_eq!(agy_ctx["id"], "contextWindow");
        assert_eq!(agy_ctx["readOnly"], false);
        assert_eq!(agy_ctx["unit"], "TK");
        assert_eq!(agy_ctx["min"], 100_000);
        assert_eq!(agy_ctx["max"], 10_000_000);
        assert_eq!(agy_ctx["cliPreview"], "600,000");
        assert_eq!(agy_ctx["defaultLabel"], "原生默认");
        assert!(agy_ctx.get("defaultInputValue").is_none());
        let (agy_ctx_def_v, agy_ctx_def) =
            antigravity_context_window_row(&Value::Null, &Ok((1, 5, 18))).unwrap();
        assert!(agy_ctx_def_v.is_null());
        assert_eq!(agy_ctx_def["cliPreview"], "原生默认（随模型）");
        assert!(agy_ctx_def.get("defaultInputValue").is_none());
        let (_, agy_ctx_old) =
            antigravity_context_window_row(&Value::Null, &Ok((1, 5, 14))).unwrap();
        assert_eq!(agy_ctx_old["readOnly"], true);
        assert!(agy_ctx_old["readOnlyReason"].as_str().unwrap().contains("1.5.15"));
        let agy_ttl = unsupported_prompt_cache_ttl_row("");
        assert_eq!(agy_ttl["id"], "promptCacheTtl");
        assert_eq!(agy_ttl["readOnly"], true);
        assert_eq!(agy_ttl["cliPreview"], "不支持");
        assert_eq!(agy_ttl["readOnlyReason"], "");
    }

    #[test]
    fn disable_auto_update_persists_per_backend_without_corrupting_other_keys() {
        // 1. Codex 读写原生 config.toml 的 check_for_update_on_startup（保留注释与其他配置）
        let codex_initial = "# 用户自定义注释\nmodel = \"gpt-5.4\"\n";
        let codex_doc0 = native_document("codex", codex_initial).unwrap();
        assert_eq!(general_view("codex", &codex_doc0).unwrap()["disableAutoUpdate"], false);

        let codex_disabled = updated_native(
            "codex",
            "general",
            codex_initial,
            &json!({"disableAutoUpdate": true}),
        )
        .unwrap();
        assert!(codex_disabled.contains("# 用户自定义注释"));
        assert!(codex_disabled.contains("check_for_update_on_startup = false"));
        let codex_doc1 = native_document("codex", &codex_disabled).unwrap();
        assert_eq!(general_view("codex", &codex_doc1).unwrap()["disableAutoUpdate"], true);

        let codex_enabled = updated_native(
            "codex",
            "general",
            &codex_disabled,
            &json!({"disableAutoUpdate": false}),
        )
        .unwrap();
        assert!(codex_enabled.contains("# 用户自定义注释"));
        assert!(!codex_enabled.contains("check_for_update_on_startup"));
        let codex_doc2 = native_document("codex", &codex_enabled).unwrap();
        assert_eq!(general_view("codex", &codex_doc2).unwrap()["disableAutoUpdate"], false);

        // 2. Claude 读写原生 settings.json 的 env.DISABLE_AUTOUPDATER = "1"（保留其他 env 并在清空时移除空 env）
        let claude_initial = "{\n  \"env\": {\n    \"FOO\": \"bar\"\n  }\n}\n";
        assert_eq!(
            general_view("claude", &native_document("claude", claude_initial).unwrap()).unwrap()
                ["disableAutoUpdate"],
            false
        );
        let claude_disabled = updated_native(
            "claude",
            "general",
            claude_initial,
            &json!({"disableAutoUpdate": true}),
        )
        .unwrap();
        let claude_doc1 = native_document("claude", &claude_disabled).unwrap();
        assert_eq!(claude_doc1["env"]["DISABLE_AUTOUPDATER"], "1");
        assert_eq!(claude_doc1["env"]["FOO"], "bar");
        assert_eq!(general_view("claude", &claude_doc1).unwrap()["disableAutoUpdate"], true);

        let claude_enabled = updated_native(
            "claude",
            "general",
            &claude_disabled,
            &json!({"disableAutoUpdate": false}),
        )
        .unwrap();
        let claude_doc2 = native_document("claude", &claude_enabled).unwrap();
        assert!(claude_doc2["env"]["DISABLE_AUTOUPDATER"].is_null());
        assert_eq!(claude_doc2["env"]["FOO"], "bar");
        assert_eq!(general_view("claude", &claude_doc2).unwrap()["disableAutoUpdate"], false);

        let claude_only_flag = "{\n  \"env\": {\n    \"DISABLE_AUTOUPDATER\": \"1\"\n  }\n}\n";
        let claude_cleaned = updated_native(
            "claude",
            "general",
            claude_only_flag,
            &json!({"disableAutoUpdate": false}),
        )
        .unwrap();
        assert!(native_document("claude", &claude_cleaned).unwrap()["env"].is_null());
        assert!(
            updated_native("claude", "general", claude_initial, &json!({"disableAutoUpdate": "1"}))
                .is_err()
        );

        // 3. Antigravity 禁用自动升级持久化在 InstancePreferences，并供后台调度跳过查询
        let dir = tempfile::tempdir().unwrap();
        assert!(disabled_auto_update_instances(dir.path()).is_empty());
        crate::storage::test_write(
            dir.path(),
            crate::storage::Domain::InstancePreferences,
            r#"{"instances":{"antigravity:local":{"disableAutoUpdate":true},"antigravity:wsl:abc":{"disableAutoUpdate":false}}}"#,
        )
        .unwrap();
        let disabled = disabled_auto_update_instances(dir.path());
        assert!(disabled.contains("antigravity:local"));
        assert!(!disabled.contains("antigravity:wsl:abc"));
    }
}
