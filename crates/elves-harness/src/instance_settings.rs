//! 设置按实际实例隔离；仅修改明确支持的原生键，远程专属偏好不写入原生配置。
use anyhow::Context;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::OnceLock,
};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::permissions::{self, ConfigFile};
use super::{ApiError, Device, HarnessAuthorization, WebState};

#[path = "instance_settings_api.rs"]
mod api_config;
#[path = "instance_settings_options.rs"]
mod options;
#[path = "instance_runtime.rs"]
pub(crate) mod runtime;

pub(crate) use api_config::is_claude_api_mode;
pub(super) use api_config::{api_settings, api_settings_read_value};

pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let instances = value["instances"]
        .as_object()
        .context("实例偏好缺少实例目录")?;
    for (id, preferences) in instances {
        anyhow::ensure!(
            !id.is_empty() && preferences.is_object(),
            "实例偏好身份或结构无效"
        );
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
// 用户要求提升设置页切换实例速度：CLI `--help` 与 `doctor` 能力属于静态二进制元数据，
// 缓存窗口与模型目录、版本缓存统一为 5 分钟；手动「重新读取」（force_reload=true）时强制刷新。
const CLAUDE_CAPABILITY_CACHE_TTL: Duration = Duration::from_secs(300);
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
    let stored = database
        .read(crate::storage::Domain::InstancePreferences)
        .map_err(super::authorization_error)?;
    let revision = crate::storage::revision(stored.as_ref()).map_err(super::authorization_error)?;
    let value = stored.unwrap_or_else(|| json!({"instances":{}}));
    if !value.is_object() || !value["instances"].is_object() {
        return Err(ApiError::new(422, "实例偏好文件格式无效，未覆盖原文件"));
    }
    Ok((value, revision))
}

/// 返回用户在「设置 → 会话实例」里已开启「禁用自动升级」的实例 ID 集合（用于 Antigravity 后台更新调度跳过）。
pub(crate) fn disabled_auto_update_instances(
    directory: &Path,
) -> std::collections::HashSet<String> {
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
        _ => Err(ApiError::new(
            422,
            "禁用自动升级配置无效，请重新读取实例设置",
        )),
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
    let rows = value
        .as_array()
        .filter(|rows| rows.len() <= 512)
        .ok_or_else(invalid)?;
    let mut seen = BTreeSet::new();
    rows.iter()
        .map(|row| {
            let id = row
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 200 && !id.chars().any(char::is_control))
                .ok_or_else(invalid)?;
            if !seen.insert(id) {
                return Err(invalid());
            }
            Ok(id.to_owned())
        })
        .collect()
}

fn apply_hidden_model_visibility(catalog: &mut Value, hidden: &[String]) {
    // 用户要求所有会话实例（Codex、Claude、Antigravity）统一默认显示全部模型并允许按实例隐藏；
    // 仅在返回视图上叠加 hiddenByInstance，保留原生完整目录及能力，隐藏不能改变已有会话的执行模型。
    if let Some(rows) = catalog["data"].as_array_mut() {
        for row in rows {
            row["hiddenByInstance"] = json!(
                row["model"]
                    .as_str()
                    .is_some_and(|id| hidden.iter().any(|hidden| hidden == id))
            );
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
        Value::String(s)
            if s.is_empty() || permissions::ANTIGRAVITY_MODES.contains(&s.as_str()) =>
        {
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
    if ids.iter().any(|id| {
        !previous.contains(id)
            && !catalog.is_some_and(|catalog| {
                catalog["data"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().any(|row| row["model"] == id.as_str()))
            })
    }) {
        return Err(ApiError::new(
            409,
            "待隐藏模型已不在当前实例目录中，请重新读取；恢复显示不受影响",
        ));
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
                .or_else(|| {
                    entry["max_context_window"]
                        .as_u64()
                        .filter(|&value| value > 0)
                });
            let max_window = entry["max_context_window"]
                .as_u64()
                .filter(|&value| value > 0);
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
    let target = model.filter(|value| !value.is_empty()).or_else(|| {
        effective["model"]
            .as_str()
            .filter(|value| !value.is_empty())
    });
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
            if let Ok(Some(window)) =
                validate_context_window("antigravity", &entry["contextWindow"])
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

fn codex_context_window_row(document: &Value, adapter_read_only: bool) -> (Value, Value) {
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
            json!(
                "原配置中的 CLAUDE_CODE_PROMPT_CACHE_TTL 取值无效，请在原生配置中核对；未覆盖原文件。"
            ),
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
        .commit(|| {
            crate::storage::Database::open(directory)?.write_checked(
                crate::storage::Domain::InstancePreferences,
                document,
                Some(expected.into()),
            )
        })
        .map_err(super::authorization_error)?;
    // 同步镜像当前激活接入方案的独立偏好（隐藏模型、上下文大小、自动压缩阈值等），方便后续多账号/API 切换零丢失。
    let _ =
        crate::account_profile::sync_active_profile_preference(directory, instance, &updated_entry);
    Ok(())
}

async fn claude_help(
    config: &super::claude::WslConfig,
    force_reload: bool,
) -> Result<String, ApiError> {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let cache = CLAUDE_HELP.get_or_init(|| Mutex::new(BTreeMap::new()));
    if !force_reload
        && let Some((at, text)) = cache.lock().await.get(&key)
        && at.elapsed() < CLAUDE_CAPABILITY_CACHE_TTL
    {
        return Ok(text.clone());
    }
    config
        .validate()
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    // 用户要求能力查询只走所属实例原生 CLI（本机或 WSL），并固定在对应用户 Home 目录，不加载项目上下文。
    let mut command = super::claude::Claude::home_probe_command(config)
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

async fn claude_option_capabilities(
    config: &super::claude::WslConfig,
    force_reload: bool,
) -> Result<Value, ApiError> {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let cache = CLAUDE_OPTIONS.get_or_init(|| Mutex::new(BTreeMap::new()));
    if !force_reload
        && let Some((at, value)) = cache.lock().await.get(&key)
        && at.elapsed() < CLAUDE_CAPABILITY_CACHE_TTL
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
    // 使用 home_probe_command 注入 DISABLE_AUTOUPDATER=1 与 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1，
    // 跳过 doctor 的外网连通性探测（实测 WSL 耗时可由 ~3.2s 降至 ~0.3s）并保留全部布尔配置类型校验输出。
    let mut command = super::claude::Claude::home_probe_command(config)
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

pub(super) async fn invalidate_claude_capability_caches(config: &super::claude::WslConfig) {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    if let Some(cache) = CLAUDE_HELP.get() {
        cache.lock().await.remove(&key);
    }
    if let Some(cache) = CLAUDE_OPTIONS.get() {
        cache.lock().await.remove(&key);
    }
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

const CLAUDE_SKILL_OVERRIDE_STATES: &[&str] = &["on", "name-only", "user-invocable-only", "off"];

fn claude_skill_name(id: &str) -> Option<&str> {
    let name = id.strip_prefix("claude-skill:")?;
    (!name.is_empty()
        && name.len() <= 256
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '-' | '_' | ':' | '.')))
    .then_some(name)
}

fn claude_skill_override_state<'a>(document: &'a Value, name: &str) -> Result<&'a str, ApiError> {
    let overrides = &document["skillOverrides"];
    if overrides.is_null() {
        return Ok("on");
    }
    let overrides = overrides
        .as_object()
        .ok_or_else(|| ApiError::new(422, "Claude skillOverrides 配置格式无效，未覆盖原文件"))?;
    let Some(value) = overrides.get(name) else {
        return Ok("on");
    };
    let state = value
        .as_str()
        .filter(|state| CLAUDE_SKILL_OVERRIDE_STATES.contains(state));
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
    let native_override = |value: &Value| {
        !value["compact_prompt"].is_null()
            || value["experimental_compact_prompt_file"]
                .as_str()
                .is_some_and(|path| !path.is_empty())
    };
    let effective = config.get("config").unwrap_or(config);
    if native_override(effective)
        || config["layers"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|layer| native_override(&layer["config"]))
    {
        return;
    }
    if !params["config"].is_object() {
        params["config"] = json!({});
    }
    if params["config"]["compact_prompt"].is_null() {
        params["config"]["compact_prompt"] = json!(elves_core::assets::DEFAULT_COMPACTION_PROMPT);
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
        let memories_allow_tools = match disable_external
            .as_bool()
            .or_else(|| legacy_no_tools.as_bool())
        {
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
                set_toml(
                    document.as_item_mut(),
                    &["model_context_window"],
                    replacement,
                )?;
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
    force_reload: bool,
) -> (Value, Value, String) {
    let mut capabilities = json!({});
    let mut native_features = json!({});
    let mut capability_error = String::new();
    if matches!(section, "general" | "models")
        && let Some(config) = &target.claude_config
    {
        // 先确认 `--help` 包含 `--settings` 与 `doctor` 后再执行 `claude_option_capabilities`，
        // 避免对旧版 Claude CLI 误传不支持的参数引发交互式启动或错误吞没；`doctor` 已通过
        // `home_probe_command` 禁用联网测速，整体冷探测耗时由 ~3.7s 降至 ~0.5s。
        let help = match claude_help(config, force_reload).await {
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
            match claude_option_capabilities(config, force_reload).await {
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
        match state
            .controller
            .harness
            .settings_features(force_reload)
            .await
        {
            Ok(value) => native_features = value,
            Err(_) => capability_error =
                "所选 Codex 原生引擎未成功返回特性目录，压缩本地聊天历史暂不可修改，请重新读取。"
                    .into(),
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
    let mut catalog_unauthenticated = false;
    let catalog = match catalog_result {
        Some(Ok(value)) => Some(value),
        Some(Err(failure)) if failure.is_device_auth() => return Err(failure),
        Some(Err(failure)) if section == "general" => {
            if failure.is_backend_auth_required() {
                catalog_unauthenticated = true;
            }
            capability_error =
                format!("无法读取当前 Antigravity 实例模型目录：{}", failure.message);
            None
        }
        Some(Err(failure)) => return Err(failure),
        None => None,
    };

    // 读写锁隔离：只读切实例使用共享读锁互不阻塞，写操作使用独占写锁防止读写撕裂。
    let _serial = permissions::config_lock(write).await;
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
                        payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("contextWindow") {
                    if section != "general" || changes.len() != 1 {
                        return Err(ApiError::new(400, "上下文大小需要单独保存"));
                    }
                    let version = version_tuple.as_ref().ok_or_else(|| {
                        ApiError::new(409, "当前 Antigravity 实例不支持上下文大小")
                    })?;
                    let (blocked, reason) =
                        antigravity_auto_compact_version_gate(version, "上下文大小");
                    if blocked {
                        return Err(ApiError::new(
                            409,
                            reason
                                .unwrap_or_else(|| "当前 Antigravity 实例不支持上下文大小".into()),
                        ));
                    }
                    validate_context_window("antigravity", &changes["contextWindow"])?;
                    save_preference(
                        directory,
                        instance,
                        "contextWindow",
                        &changes["contextWindow"],
                        payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("autoCompactPercent") {
                    if section != "general" || changes.len() != 1 {
                        return Err(ApiError::new(400, "自动压缩阈值需要单独保存"));
                    }
                    let version = version_tuple.as_ref().ok_or_else(|| {
                        ApiError::new(409, "当前 Antigravity 实例不支持自动压缩阈值")
                    })?;
                    let (blocked, reason) =
                        antigravity_auto_compact_version_gate(version, "自动压缩阈值");
                    if blocked {
                        return Err(ApiError::new(
                            409,
                            reason.unwrap_or_else(|| {
                                "当前 Antigravity 实例不支持自动压缩阈值".into()
                            }),
                        ));
                    }
                    validate_auto_compact_percent("antigravity", &changes["autoCompactPercent"])?;
                    save_preference(
                        directory,
                        instance,
                        "autoCompactPercent",
                        &changes["autoCompactPercent"],
                        payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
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
                        payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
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
                        payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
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
                        payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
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
                        payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
                        authorization,
                    )
                    .await?;
                } else if changes.contains_key("persistentSideThreads") {
                    if section != "general"
                        || changes.len() != 1
                        || !changes["persistentSideThreads"].is_boolean()
                    {
                        return Err(ApiError::new(400, "持久侧边开关需要单独保存布尔值"));
                    }
                    if changes["persistentSideThreads"] == true {
                        let side_supported = catalog
                            .as_ref()
                            .and_then(|c| c["nativeCapabilities"]["side"].as_bool())
                            .or(match target.antigravity_config.as_ref() {
                                Some(cfg) => {
                                    state.controller.antigravity.cached_side_support(cfg).await
                                }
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
                        payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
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
            // 若本次请求刚经 ACP 模型目录探测明确确认 401 未登录，不再在同一请求内重复触发后台额度/TUI 重探
            // （即使本机残留旧 app_storage.json 也不再白拉起后台 TUI）。
            let allow_post_catalog_probe = allow_account_probe && !catalog_unauthenticated;
            let force_account_reprobe = force_reload && !catalog_unauthenticated;
            let agy_cli_supports_1_5_28 = matches!(
                version_tuple,
                Some(Ok(ver)) if ver >= crate::antigravity::AGY_1_5_28_MIN_VERSION
            );
            response["connection"] = api_config::connection_view(
                state,
                instance,
                target,
                &json!({}),
                &preference["instances"][instance],
                can_configure_desktop_api,
                false,
                allow_post_catalog_probe,
                force_account_reprobe,
                agy_cli_supports_1_5_28,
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
        "save" | "resetMemories" | "checkUpdate" | "upgrade" | "install" | "login" | "logout" => {
            true
        }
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
        let exec = runtime::execute_local_install(state, &target.backend, instance, &authorization)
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
        if matches!(
            operation,
            "save" | "resetMemories" | "checkUpdate" | "upgrade" | "login" | "logout"
        ) {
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
        let confirm_onboarding = match payload.get("confirmOnboarding") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(value)) => *value,
            Some(_) => return Err(ApiError::new(400, "confirmOnboarding 参数无效")),
        };
        return api_config::launch_instance_login(
            state,
            &target,
            &environment,
            instance,
            confirm_onboarding,
            &authorization,
        )
        .await;
    }
    if operation == "logout" {
        if section != "general" {
            return Err(ApiError::new(400, "退出登录仅在会话实例常规页支持"));
        }
        if !can_configure_desktop_api {
            return Err(ApiError::new(403, "退出登录仅限 Elves 本机客户端使用"));
        }
        if !target.installed {
            return Err(ApiError::new(409, "当前实例尚未安装"));
        }
        return api_config::logout_instance_account(state, &target, &authorization).await;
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
                if exec.upgraded || (exec.ok && !exec.up_to_date) {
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
        let exec =
            runtime::execute_manual_upgrade(state, &target, &environment, instance, &authorization)
                .await?;
        if exec.upgraded || (exec.ok && !exec.up_to_date) {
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
    let model_settings =
        target.installed && matches!(section, "general" | "models") && !adapter_read_only;
    let directory = &state.controller.state_dir;
    let mutates_config = matches!(operation, "save" | "resetMemories");
    // 用户要求设置操作减少等待：能力、目录与版本探测独立并行准备，普通读取/非模型保存复用缓存。
    // 只有用户明确重新读取或刚升级/安装成功时强制刷新；未安装实例跳过能力与模型目录探测，避免无意义报错。
    let ((capabilities, native_features, mut capability_error), catalog_result, probed_runtime) = tokio::join!(
        async {
            if target.installed {
                settings_capabilities(state, &target, instance, section, force_reload).await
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
                    Some(config) => match runtime::probe_claude_version(config, force_reload).await
                    {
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
                capability_error
                    .push_str(&format!("无法读取当前实例模型目录：{}", failure.message));
                None
            }
            Err(failure) => return Err(failure),
        },
        None => None,
    };
    // 读写锁隔离：只读切实例持有共享读锁（并发互不排队且避免与并发保存产生撕裂快照），
    // save / resetMemories 写操作持有独占写锁。
    let _serial = permissions::config_lock(mutates_config).await;
    let (mut text, mut revision) = permissions::read_file(&target.path)?;
    let mut document = native_document(&target.backend, &text)?;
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
            if !matches!(section, "general" | "models")
                || changes.len() != 1
                || !changes["hiddenModelIds"].is_array()
            {
                return Err(ApiError::new(
                    400,
                    "模型显示设置仅支持单独修改当前实例的隐藏名单",
                ));
            }
            let ids = hidden_model_ids(&changes["hiddenModelIds"])?;
            let (preference, _) = preferences(directory)?;
            let previous = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
            validate_hidden_model_selection(&ids, &previous, catalog.as_ref())?;
            save_preference(
                directory,
                instance,
                "hiddenModelIds",
                &json!(ids),
                payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
                &authorization,
            )
            .await?;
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
            if section != "general"
                || target.backend != "codex"
                || changes.len() != 1
                || !changes["persistentSideThreads"].is_boolean()
            {
                return Err(ApiError::new(400, "持久侧边开关需要单独保存布尔值"));
            }
            if changes["persistentSideThreads"] == true {
                state
                    .controller
                    .harness
                    .require_persistent_sides()
                    .await
                    .map_err(super::authorization_error)?;
            }
            save_preference(
                directory,
                instance,
                "persistentSideThreads",
                &changes["persistentSideThreads"],
                payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
                &authorization,
            )
            .await?;
        } else if changes.contains_key("ultraReasoningEnabled") {
            if !matches!(section, "general" | "models")
                || target.backend != "codex"
                || changes.len() != 1
            {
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
                payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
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
                payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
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
                payload["expectedPreferenceRevision"].as_str().unwrap_or(""),
                &authorization,
            )
            .await?;
        } else if changes.contains_key("autoCompactPercent") && target.backend == "codex" {
            if section != "general" || changes.len() != 1 {
                return Err(ApiError::new(400, "自动压缩阈值需要单独保存"));
            }
            validate_auto_compact_percent("codex", &changes["autoCompactPercent"])?;
            let expected_pref = payload["expectedPreferenceRevision"].as_str().unwrap_or("");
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
            state.controller.shared_settings.instance_settings_changed(
                &state.controller,
                instance,
                &payload["settings"],
            );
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
            state.controller.shared_settings.instance_settings_changed(
                &state.controller,
                instance,
                &payload["settings"],
            );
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
            state.controller.shared_settings.instance_settings_changed(
                &state.controller,
                instance,
                &payload["settings"],
            );
        }
        updated = true;
    }
    if updated
        && model_settings
        && catalog.is_some()
        && payload["settings"].get("ultraReasoningEnabled").is_some()
    {
        catalog = Some(model_catalog(&state, instance, &authorization, true).await?);
    }
    if updated {
        let (t, r) = permissions::read_file(&target.path)?;
        document = native_document(&target.backend, &t)?;
        text = t;
        revision = r;
    }
    let _ = &text;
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
            &preference["instances"][instance]["hiddenModelIds"]
        )?);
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
        let (
            (context_value, context_row),
            (compact_value, compact_row),
            (cache_ttl_value, cache_ttl_row),
        ) = if target.backend == "codex" {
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
        let comp_mode =
            parse_compaction_model_mode(&preference["instances"][instance]["compactionModelMode"])?;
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
            adapter_read_only.then(|| {
                "该 Codex 实例的独立执行适配器尚未接入，手动压缩模型仅供查看。".to_owned()
            }),
        );
        let (mut cache_rows, other_rows): (Vec<Value>, Vec<Value>) = extra_settings
            .into_iter()
            .partition(|row| row["group"] == "缓存与压缩");
        // 缓存与压缩 5 项顺序统一：上下文大小 → 自动压缩阈值 → 缓存时间 → 手动压缩模型 → 压缩提示词；Codex 末尾追加第 6 项 Remote Compaction V2。
        let mut ordered_cache = vec![
            context_row,
            compact_row,
            cache_ttl_row,
            compaction_model_row,
        ];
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
                false,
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
        // 统一按同一锁视角下的当前原生配置与实例偏好叠加可见性标记，保证 settings.hiddenModelIds 与 models 一致。
        if target.backend == "claude" {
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
mod tests;
