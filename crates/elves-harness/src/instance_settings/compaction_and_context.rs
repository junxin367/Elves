use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::{Value, json};

use super::catalog_visibility::{preferences, save_preferences_patch};
use super::native_config::{set_toml, toml_output};
use crate::{ApiError, HarnessAuthorization};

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

// 用户要求「手动压缩模型」提供独立开关（默认关闭，避免默认就生效）与策略菜单（「缓存失效使用」排第一位且为未设置时的默认值，可选「默认使用」）；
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

pub(super) fn validate_auto_compact_percent(
    backend: &str,
    value: &Value,
) -> Result<Option<u64>, ApiError> {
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

pub(crate) fn read_codex_catalog_file(path: &Path, max_bytes: usize) -> anyhow::Result<Value> {
    use std::io::Read;
    let metadata = std::fs::metadata(path)?;
    anyhow::ensure!(
        metadata.is_file() && metadata.len() <= max_bytes as u64,
        "Codex 模型目录不是普通文件或超过大小限制"
    );
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)?;
    anyhow::ensure!(bytes.len() <= max_bytes, "Codex 模型目录超过大小限制");
    Ok(serde_json::from_slice(&bytes)?)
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
        let Ok(parsed) = read_codex_catalog_file(&candidate, MAX_CODEX_CATALOG_BYTES) else {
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
            let base = elves_core::relay_config::catalog_entry_context_window(entry);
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

pub(crate) fn codex_model_context_window(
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

pub(crate) fn apply_codex_auto_compact(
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

pub(crate) fn antigravity_context_window(
    directory: &Path,
    instance: &str,
) -> Result<Option<u64>, ApiError> {
    let (preference, _) = preferences(directory)?;
    validate_context_window(
        "antigravity",
        &preference["instances"][instance]["contextWindow"],
    )
}

pub(crate) fn antigravity_context_window_map(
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

pub(crate) fn antigravity_auto_compact_override(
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

fn parse_env_u64(env: &Value, key: &str) -> Option<u64> {
    env[key]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|&value| value > 0)
}

pub(super) fn parse_claude_token_count(value: &Value) -> Option<u64> {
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

pub(super) fn validate_context_window(
    backend: &str,
    value: &Value,
) -> Result<Option<u64>, ApiError> {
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

pub(super) fn validate_prompt_cache_ttl(value: &Value) -> Result<Option<&'static str>, ApiError> {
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

pub(super) fn codex_context_window_row(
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

pub(super) fn claude_context_window_row(document: &Value) -> (Value, Value) {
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

pub(super) fn antigravity_auto_compact_version_gate(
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

pub(super) fn antigravity_context_window_row(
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

pub(super) fn claude_prompt_cache_ttl_row(document: &Value) -> (Value, Value) {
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

pub(super) fn unsupported_prompt_cache_ttl_row(reason: &str) -> Value {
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

pub(super) fn codex_auto_compact_row(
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

pub(super) fn claude_auto_compact_row(document: &Value) -> (Value, Value) {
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

pub(super) fn antigravity_auto_compact_row(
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

pub(super) fn parse_compaction_model_enabled(value: &Value) -> Result<bool, ApiError> {
    if value.is_null() {
        return Ok(false);
    }
    value
        .as_bool()
        .ok_or_else(|| ApiError::new(400, "手动压缩模型开关必须为布尔值"))
}

pub(super) fn parse_compaction_model(value: &Value) -> Result<Option<String>, ApiError> {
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

pub(super) fn parse_compaction_model_mode(value: &Value) -> Result<CompactionModelMode, ApiError> {
    if value.is_null() {
        return Ok(CompactionModelMode::CacheExpired);
    }
    match value.as_str().map(str::trim) {
        Some(COMPACTION_MODEL_MODE_CACHE_EXPIRED) | Some("") => {
            Ok(CompactionModelMode::CacheExpired)
        }
        Some(COMPACTION_MODEL_MODE_ALWAYS) => Ok(CompactionModelMode::Always),
        _ => Err(ApiError::new(
            400,
            "手动压缩模型策略仅支持“缓存失效使用”或“默认使用”",
        )),
    }
}

pub(super) fn validate_compaction_model_choice(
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

/// 统一校验并单独保存实例的手动压缩模型开关、模型或策略偏好；未命中这三项键时返回 `Ok(false)`。
#[allow(clippy::too_many_arguments)]
pub(super) async fn try_save_compaction_preference(
    directory: &Path,
    instance: &str,
    section: &str,
    changes: &serde_json::Map<String, Value>,
    catalog: Option<&Value>,
    expected_pref: &str,
    authorization: &HarnessAuthorization,
) -> Result<bool, ApiError> {
    let (key, value) = if let Some(raw) = changes.get("compactionModelEnabled") {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "手动压缩模型开关需要单独保存"));
        }
        let enabled = raw
            .as_bool()
            .ok_or_else(|| ApiError::new(400, "手动压缩模型开关必须为布尔值"))?;
        ("compactionModelEnabled", json!(enabled))
    } else if let Some(raw) = changes.get("compactionModel") {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "手动压缩模型需要单独保存"));
        }
        let parsed = parse_compaction_model(raw)?;
        validate_compaction_model_choice(parsed.as_deref(), catalog)?;
        (
            "compactionModel",
            parsed.map(Value::from).unwrap_or(Value::Null),
        )
    } else if let Some(raw) = changes.get("compactionModelMode") {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "手动压缩模型策略需要单独保存"));
        }
        let mode = parse_compaction_model_mode(raw)?;
        // 显式保存用户选定的策略，避免后续调整模型或开关时覆盖已设置的策略。
        ("compactionModelMode", json!(mode.as_str()))
    } else {
        return Ok(false);
    };
    save_preferences_patch(
        directory,
        instance,
        &[(key, &value)],
        Some(expected_pref),
        true,
        authorization,
    )
    .await?;
    Ok(true)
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

pub(super) fn compaction_model_row(
    catalog: Option<&Value>,
    enabled: bool,
    current_model: Option<&str>,
    mode: CompactionModelMode,
    read_only: bool,
    read_only_reason: Option<String>,
) -> Value {
    // 用户要求所有会话实例的「缓存与压缩」统一提供「手动压缩模型」：
    // 独立开关默认关闭（避免默认就生效），关闭时禁用模型与策略选择并保留原值；
    // 未设置过时模型默认「跟随会话模型」、策略默认「缓存失效使用」且排在第一位，已设置过的策略不因改选模型或关闭开关而被重置。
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
                "value": COMPACTION_MODEL_MODE_CACHE_EXPIRED,
                "label": "缓存失效使用",
                "description": "无有效缓存时切换"
            },
            {
                "value": COMPACTION_MODEL_MODE_ALWAYS,
                "label": "默认使用",
                "description": "手动压缩时始终切换"
            }
        ],
        "readOnly": read_only,
        "readOnlyReason": read_only_reason,
        "options": options
    })
}

pub(super) fn unsupported_compaction_prompt_row(reason: &str) -> Value {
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

pub(super) fn clear_codex_static_auto_compact(text: &str) -> Result<String, ApiError> {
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

pub(crate) fn apply_codex_compaction_default(config: &Value, params: &mut Value) {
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
