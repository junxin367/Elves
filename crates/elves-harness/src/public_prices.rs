//! 公开模型价格表的唯一下载、多源合并、缓存与统一查表入口。
//!
//! 用户要求参考 CPA-Manager-Plus 与 cpa-apikey-manager，按 `models.dev → LiteLLM → OpenRouter`
//! 顺序自动同步公开模型价格表，解决单源缺价、字段不全或模型名变体无法匹配导致的费用未知问题：
//! - 只下载公开价格目录，绝不上传日志、Token、消息、实例、账号或凭据；没有价格时照常统计 Token，金额显示为未知。
//! - 并发拉取 `models.dev`、`LiteLLM`、`OpenRouter` 三个公开上游，按优先级合并为统一的精简价格表：
//!   1. `models.dev` 为主源（按官方规范 `models` 映射避免第三方 reseller 覆盖裸模型名）；
//!   2. `LiteLLM` 为次源：补齐 `models.dev` 未覆盖的模型，并在基础输入/输出单价一致时补全 1 小时缓存写入、地域倍率等扩展字段；
//!   3. `OpenRouter` 为兜底源：补齐前两源均未覆盖的模型。
//! - 只要至少 1 个上游源可用即可更新表（容忍单源网络波动）；全源失败沿用旧表，最多每 5 分钟重试一次。
//! - 表满 24 小时自动刷新；遇到已加载价格表仍缺失的模型时，在后台按需补刷（每模型 1 小时冷却、全局 10 分钟防抖）。
//! - 额度详情只在用户展开弹层时计算，可等待下载（[`load`]）；会话费用随统计响应返回，只读内存表，读盘与下载放后台（[`snapshot`]）。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use anyhow::Context;
use serde_json::{Map, Value, json};

#[cfg(not(test))]
const MODELS_DEV_SOURCE: &str = "https://models.dev/catalog.json";
pub(crate) const LITELLM_SOURCE: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
#[cfg(not(test))]
const OPENROUTER_SOURCE: &str = "https://openrouter.ai/api/v1/models";

/// 当前多源合并价格缓存标识；保留 [`LITELLM_SOURCE`] 给存储升级识别旧单源缓存。
pub(crate) const SOURCE: &str = "models.dev+litellm+openrouter";
/// 当前格式仍沿用此缓存文件名；旧格式由安装迁移转换并标记 `needsRefresh`。
const FILE: &str = "claude-public-model-prices.json";
/// 当前精简格式版本（v3：三源合并 + 小写规范键）。
pub(crate) const FORMAT: u64 = 3;
const TTL_MS: u64 = crate::cache::PRICE_MAX_AGE_MS;
const RETRY: Duration = crate::cache::PRICE_RETRY;
/// 遇到缺失价格的模型时，允许在距离上次刷新满 10 分钟后后台补刷，同一模型 1 小时内不重复触发。
const MISSING_REFRESH: Duration = Duration::from_secs(10 * 60);
const MISSING_MODEL_RETRY: Duration = Duration::from_secs(60 * 60);
const MAX_BYTES: usize = 32 * 1024 * 1024;
/// 文件时间允许比本机时钟超前的误差（与原实现相同）；超出时按已过期处理。
const CLOCK_SKEW_MS: u64 = 30_000;

/// 三处计价读取的字段前缀；数值有限且不小于 0 才保留。新增计价字段时同步此表，并核对
/// `session_metrics_cost.rs` 的 `part_rate` / `component_cost`、`claude_usage_stats.py` 的 `estimate_part`、
/// `antigravity/usage.rs` 的 `estimate_step_cost_usd`。
const PRICE_FIELDS: &[&str] = &[
    // 含长上下文 `_above_<n>_tokens` 与档位 `_priority` / `_flex` / `_batches` / `_ultrafast` 后缀。
    "input_cost_per_token",
    "output_cost_per_token",
    // 会话费用：推理 Token 单独计价（与 output 同价时不强制要求拆分 reasoningTokens）。
    "output_cost_per_reasoning_token",
    "cache_read_input_token_cost",
    // 含 1 小时缓存写入 `_above_1hr`。
    "cache_creation_input_token_cost",
    // 会话费用：地域倍率。
    "regional_processing_uplift_multiplier_",
];

/// 允许从低优先级同口径官方源补齐的扩展计价前缀（不覆盖高优先级源的基础主价）。
const SUPPLEMENT_PREFIXES: &[&str] = &[
    "cache_creation_input_token_cost_above_1hr",
    "regional_processing_uplift_multiplier_",
    "input_cost_per_token_priority",
    "output_cost_per_token_priority",
    "cache_read_input_token_cost_priority",
    "cache_creation_input_token_cost_priority",
    "input_cost_per_token_flex",
    "output_cost_per_token_flex",
    "cache_read_input_token_cost_flex",
    "cache_creation_input_token_cost_flex",
    "input_cost_per_token_batches",
    "output_cost_per_token_batches",
    "cache_read_input_token_cost_batches",
    "cache_creation_input_token_cost_batches",
    "input_cost_per_token_ultrafast",
    "output_cost_per_token_ultrafast",
    "cache_read_input_token_cost_ultrafast",
    "cache_creation_input_token_cost_ultrafast",
];

#[derive(Default)]
struct State {
    /// 本进程是否已读过磁盘缓存；只在第一次需要价格时读一次。
    loaded: bool,
    /// 当前表的下载时间；0 表示没有表，或表来自旧格式、需要尽快刷新。
    fetched_at: u64,
    /// 最近一次下载尝试的时间，用于失败退避。
    attempted: Option<Instant>,
    /// 会话费用已派发后台刷新，统计轮询不重复派发。
    background: bool,
    /// 按缺失模型触发的强制补刷标记。
    missing_refresh: bool,
    /// 各缺失模型最近一次请求补刷的时间，防止重复刷源。
    missing_asked: HashMap<String, Instant>,
    models: Arc<Value>,
}

impl State {
    fn due(&self, now: u64) -> bool {
        !self.loaded
            || (self.models.is_null()
                || now.saturating_sub(self.fetched_at) >= TTL_MS
                || (self.missing_refresh
                    && now.saturating_sub(self.fetched_at) >= MISSING_REFRESH.as_millis() as u64))
                && self.attempted.is_none_or(|at| at.elapsed() >= RETRY)
    }
}

#[derive(Default)]
struct Entry {
    state: Mutex<State>,
    /// 同一状态目录同时只有一个读盘或下载流程；等待者拿到后复查，不重复下载。
    refresh: tokio::sync::Mutex<()>,
}

#[derive(serde::Serialize)]
struct Stored<'a> {
    source: &'a str,
    format: u64,
    #[serde(rename = "fetchedAtMs")]
    fetched_at_ms: u64,
    models: &'a Value,
}

fn entries() -> MutexGuard<'static, HashMap<PathBuf, Arc<Entry>>> {
    static ENTRIES: OnceLock<Mutex<HashMap<PathBuf, Arc<Entry>>>> = OnceLock::new();
    ENTRIES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

fn entry(directory: &Path) -> Arc<Entry> {
    entries().entry(directory.to_owned()).or_default().clone()
}

fn lock_state(entry: &Entry) -> MutexGuard<'_, State> {
    entry
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

/// 额度详情使用：需要时就地读盘或并发拉取三源，失败沿用旧表；没有可用表时为 Null。
pub(crate) async fn load(directory: &Path) -> Arc<Value> {
    refresh(directory, download).await
}

/// 会话费用使用：立即返回内存中的表，需要读盘或下载时在后台进行，本次统计不等待文件或网络。
pub(crate) fn snapshot(directory: &Path) -> Arc<Value> {
    let entry = entry(directory);
    let (models, spawn) = {
        let mut state = lock_state(&entry);
        let spawn = !state.background && state.due(elves_core::now_ms());
        if spawn {
            state.background = true;
        }
        (state.models.clone(), spawn)
    };
    if spawn {
        spawn_background(directory, entry);
    }
    models
}

/// 计价时遇到未命中价格的模型：若缓存已超过 10 分钟且该模型 1 小时内未触发过，则在后台触发一次三源刷新。
pub(crate) fn notify_missing(directory: &Path, model: &str) {
    let key = model.trim().to_ascii_lowercase();
    if key.is_empty() || key.len() > 256 {
        return;
    }
    let entry = entry(directory);
    let now_ms = elves_core::now_ms();
    let now = Instant::now();
    let spawn = {
        let mut state = lock_state(&entry);
        if !state.loaded || state.models.is_null() {
            return;
        }
        if state
            .missing_asked
            .get(&key)
            .is_some_and(|asked| now.duration_since(*asked) < MISSING_MODEL_RETRY)
        {
            return;
        }
        state
            .missing_asked
            .retain(|_, asked| now.duration_since(*asked) < MISSING_MODEL_RETRY);
        if state.missing_asked.len() >= 256 {
            return;
        }
        state.missing_asked.insert(key, now);
        state.missing_refresh = true;
        let should = !state.background && state.due(now_ms);
        if should {
            state.background = true;
        }
        should
    };
    if spawn {
        spawn_background(directory, entry);
    }
}

fn spawn_background(directory: &Path, entry: Arc<Entry>) {
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => {
            let directory = directory.to_owned();
            runtime.spawn(async move {
                refresh(&directory, download).await;
                lock_state(&entry).background = false;
            });
        }
        Err(_) => lock_state(&entry).background = false,
    }
}

async fn refresh<F, Fut>(directory: &Path, fetch: F) -> Arc<Value>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = anyhow::Result<Value>>,
{
    let entry = entry(directory);
    {
        let state = lock_state(&entry);
        if !state.due(elves_core::now_ms()) {
            crate::cache::hit(crate::cache::Kind::PublicPrices);
            return state.models.clone();
        }
    }
    let _refresh = entry.refresh.lock().await;
    let path = directory.join(FILE);
    if !lock_state(&entry).loaded {
        let cached = read_cache(&path, elves_core::now_ms()).await;
        let mut state = lock_state(&entry);
        state.loaded = true;
        if let Some((fetched_at, models)) = cached {
            state.fetched_at = fetched_at;
            state.models = Arc::new(models);
        }
    }
    {
        let mut state = lock_state(&entry);
        // 等锁期间其他调用可能已下载成功或刚失败，复查后再决定是否联网。
        if !state.due(elves_core::now_ms()) {
            crate::cache::hit(crate::cache::Kind::PublicPrices);
            return state.models.clone();
        }
        state.attempted = Some(Instant::now());
        state.missing_refresh = false;
    }
    crate::cache::load(crate::cache::Kind::PublicPrices);
    let Ok(models) = fetch()
        .await
        .and_then(|raw| normalize(&raw).context("公开模型价格表不含可用价格"))
    else {
        crate::cache::failed(crate::cache::Kind::PublicPrices);
        return lock_state(&entry).models.clone();
    };
    let fetched_at = elves_core::now_ms();
    let stored = Stored {
        source: SOURCE,
        format: FORMAT,
        fetched_at_ms: fetched_at,
        models: &models,
    };
    if let Ok(bytes) = serde_json::to_vec(&stored) {
        // 写盘失败只影响下次启动是否重新下载；本次下载的新表照常使用。
        let _ = crate::settings::atomic_write(&path, &bytes);
    }
    let models = Arc::new(models);
    let mut state = lock_state(&entry);
    state.fetched_at = fetched_at;
    state.models = models.clone();
    models
}

/// 读取当前格式缓存；兼容旧单源 LiteLLM 缓存作为降级兜底并标记尽快刷新三源。
async fn read_cache(path: &Path, now: u64) -> Option<(u64, Value)> {
    let metadata = tokio::fs::metadata(path).await.ok()?;
    if metadata.len() > MAX_BYTES as u64 {
        return None;
    }
    let value: Value = serde_json::from_slice(&tokio::fs::read(path).await.ok()?).ok()?;
    let source = value["source"].as_str()?;
    let current = source == SOURCE && value["format"] == FORMAT;
    let legacy_litellm = source == LITELLM_SOURCE
        && value
            .get("format")
            .is_none_or(|f| f.as_u64().is_some_and(|v| v <= FORMAT));
    if !current && !legacy_litellm {
        return None;
    }
    let models = normalize(&value["models"])?;
    // 旧单源缓存立即归零采集时间，保留离线可用价格同时触发后台升级到三源合并表。
    let fetched_at = if current {
        value["fetchedAtMs"]
            .as_u64()
            .filter(|at| value["needsRefresh"] != true && *at <= now + CLOCK_SKEW_MS)
            .unwrap_or(0)
    } else {
        0
    };
    Some((fetched_at, models))
}

/// 兼容历史 `storage_upgrade` 与单表测试：只保留数值价格规则并规范键名为小写；负数、非有限数和过长名称一律丢弃。
pub(crate) fn normalize(value: &Value) -> Option<Value> {
    let mut models = Map::new();
    for (name, row) in value.as_object()? {
        if let Some(prices) = sanitize_price_row(name, row) {
            let key = normalize_key(name);
            models.entry(key).or_insert(Value::Object(prices));
        }
    }
    (!models.is_empty()).then_some(Value::Object(models))
}

fn normalize_key(name: &str) -> String {
    name.trim().to_ascii_lowercase()
}

fn parse_non_negative(value: &Value) -> Option<f64> {
    let n = match value {
        Value::Number(num) => num.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    (n.is_finite() && n >= 0.0).then_some(n)
}

fn format_context_suffix(threshold: u64) -> String {
    if threshold > 0 && threshold % 1_000_000 == 0 {
        format!("_above_{}m_tokens", threshold / 1_000_000)
    } else if threshold > 0 && threshold % 1_000 == 0 {
        format!("_above_{}k_tokens", threshold / 1_000)
    } else {
        format!("_above_{threshold}_tokens")
    }
}

fn insert_models_dev_context_tiers<F>(
    dst: &mut Map<String, Value>,
    cost_obj: &Map<String, Value>,
    extra_suffix: &str,
    mut insert_block: F,
) -> bool
where
    F: FnMut(&mut Map<String, Value>, &Map<String, Value>, &str),
{
    let Some(tiers) = cost_obj.get("tiers").and_then(Value::as_array) else {
        return false;
    };
    let mut applied = false;
    for tier in tiers {
        if tier.pointer("/tier/type").and_then(Value::as_str) != Some("context") {
            continue;
        }
        let Some(size) = tier
            .pointer("/tier/size")
            .and_then(Value::as_u64)
            .filter(|&s| s > 0)
        else {
            continue;
        };
        if let Some(obj) = tier.as_object() {
            let mut suffix = format_context_suffix(size);
            suffix.push_str(extra_suffix);
            insert_block(dst, obj, &suffix);
            applied = true;
        }
    }
    applied
}

fn sanitize_price_row(name: &str, row: &Value) -> Option<Map<String, Value>> {
    if name.trim().is_empty() || name.len() > 256 {
        return None;
    }
    let fields = row.as_object()?;
    let mode = fields.get("mode").and_then(Value::as_str);
    if mode.is_some_and(|m| !matches!(m, "chat" | "completion" | "responses" | "image_generation"))
    {
        return None;
    }
    let has_input = fields
        .get("input_cost_per_token")
        .and_then(parse_non_negative)
        .is_some();
    let has_output = fields
        .get("output_cost_per_token")
        .and_then(parse_non_negative)
        .is_some()
        || (mode == Some("image_generation")
            && fields
                .get("output_cost_per_image_token")
                .and_then(parse_non_negative)
                .is_some());
    if !has_input && !has_output {
        return None;
    }
    let mut prices = Map::new();
    for (key, value) in fields {
        if key.len() <= 160
            && PRICE_FIELDS.iter().any(|prefix| key.starts_with(prefix))
            && let Some(n) = parse_non_negative(value)
        {
            let kept = if value.is_number() {
                value.clone()
            } else {
                json!(n)
            };
            prices.insert(key.clone(), kept);
        } else if key == "provider_specific_entry"
            && let Some(extra) = value.as_object()
        {
            // Fast 与地域倍率（Claude 额度详情、会话费用读取），只保留正数。
            let extra: Map<String, Value> = extra
                .iter()
                .filter_map(|(k, v)| {
                    (k.len() <= 64)
                        .then(|| {
                            parse_non_negative(v).filter(|n| *n > 0.0).map(|n| {
                                (k.clone(), if v.is_number() { v.clone() } else { json!(n) })
                            })
                        })
                        .flatten()
                })
                .collect();
            if !extra.is_empty() {
                prices.insert(key.clone(), Value::Object(extra));
            }
        }
    }
    if mode == Some("image_generation")
        && !prices.contains_key("output_cost_per_token")
        && let Some(img_out) = fields
            .get("output_cost_per_image_token")
            .and_then(parse_non_negative)
    {
        prices.insert("output_cost_per_token".into(), json!(img_out));
    }
    (!prices.is_empty()).then_some(prices)
}

/// 解析 `models.dev` 单个模型的 `cost` 与 `experimental.modes`，将 USD/1M 换算为统一 USD/token 格式。
fn parse_models_dev_row(entry: &Value) -> Option<Map<String, Value>> {
    if entry
        .pointer("/modalities/output")
        .and_then(Value::as_array)
        .is_some_and(|items| !items.iter().any(|v| v == "text"))
    {
        return None;
    }
    let cost = entry.get("cost")?.as_object()?;
    let per_token = |obj: &Map<String, Value>, key: &str| -> Option<f64> {
        obj.get(key)
            .and_then(parse_non_negative)
            .map(|per_million| per_million / 1_000_000.0)
            .filter(|n| n.is_finite() && *n >= 0.0)
    };
    let input = per_token(cost, "input");
    let output = per_token(cost, "output");
    if input.is_none() || output.is_none() {
        return None;
    }
    let mut row = Map::new();
    let insert_cost_block =
        |dst: &mut Map<String, Value>, obj: &Map<String, Value>, suffix: &str| {
            if let Some(v) = per_token(obj, "input") {
                dst.insert(format!("input_cost_per_token{suffix}"), json!(v));
            }
            if let Some(v) = per_token(obj, "output") {
                dst.insert(format!("output_cost_per_token{suffix}"), json!(v));
            }
            if let Some(v) = per_token(obj, "cache_read") {
                dst.insert(format!("cache_read_input_token_cost{suffix}"), json!(v));
            }
            if let Some(v) = per_token(obj, "cache_write") {
                dst.insert(format!("cache_creation_input_token_cost{suffix}"), json!(v));
            }
            if suffix.is_empty()
                && let Some(v) = per_token(obj, "cache_write_1h")
            {
                dst.insert("cache_creation_input_token_cost_above_1hr".into(), json!(v));
            }
        };
    insert_cost_block(&mut row, cost, "");
    let has_tiers = insert_models_dev_context_tiers(&mut row, cost, "", &insert_cost_block);
    // 新版 models.dev 会把 272k 阶梯镜像写入旧键 context_over_200k；仅在缺少 tiers 时采用旧键。
    if !has_tiers && let Some(over) = cost.get("context_over_200k").and_then(Value::as_object) {
        insert_cost_block(&mut row, over, "_above_200k_tokens");
    }
    if let Some(modes) = entry
        .pointer("/experimental/modes")
        .and_then(Value::as_object)
    {
        for (name, mode) in modes {
            let Some(mode_cost) = mode.get("cost").and_then(Value::as_object) else {
                continue;
            };
            let tier_name = mode
                .pointer("/provider/body/service_tier")
                .and_then(Value::as_str)
                .or_else(|| {
                    matches!(
                        name.as_str(),
                        "fast" | "priority" | "flex" | "batch" | "ultrafast"
                    )
                    .then_some(name.as_str())
                });
            let tier_suffix = match tier_name {
                Some("priority" | "fast") => Some("_priority"),
                Some("flex") => Some("_flex"),
                Some("batch" | "batches") => Some("_batches"),
                Some("ultrafast") => Some("_ultrafast"),
                _ => None,
            };
            if let Some(tier_suffix) = tier_suffix {
                insert_cost_block(&mut row, mode_cost, tier_suffix);
                insert_models_dev_context_tiers(
                    &mut row,
                    mode_cost,
                    tier_suffix,
                    &insert_cost_block,
                );
            }
            // Claude 等支持 speed=fast 且无 service_tier 的模式，在倍率一致时补记 provider_specific_entry.fast。
            if name == "fast"
                && mode.pointer("/provider/body/service_tier").is_none()
                && let (Some(base_in), Some(base_out), Some(fast_in), Some(fast_out)) = (
                    input.filter(|&v| v > 0.0),
                    output.filter(|&v| v > 0.0),
                    per_token(mode_cost, "input").filter(|&v| v > 0.0),
                    per_token(mode_cost, "output").filter(|&v| v > 0.0),
                )
            {
                let ratio_in = fast_in / base_in;
                let ratio_out = fast_out / base_out;
                if ratio_in.is_finite()
                    && ratio_out.is_finite()
                    && (ratio_in - ratio_out).abs() / ratio_in.max(ratio_out) < 0.01
                {
                    let extra = row
                        .entry("provider_specific_entry")
                        .or_insert_with(|| json!({}));
                    if let Some(obj) = extra.as_object_mut() {
                        obj.insert("fast".into(), json!(ratio_in));
                    }
                }
            }
        }
    }
    (!row.is_empty()).then_some(row)
}

/// 解析整个 `models.dev` 目录，按官方规范映射表优先归属裸模型名，避免第三方 reseller 污染。
fn parse_models_dev(data: &Value) -> Option<Map<String, Value>> {
    let mut canonical: Option<BTreeMap<String, Option<String>>> = None;
    let providers = if let Some(providers) = data.get("providers").and_then(Value::as_object) {
        if let Some(models) = data.get("models").and_then(Value::as_object) {
            let mut map = BTreeMap::<String, Option<String>>::new();
            for model in models.keys() {
                let full = normalize_key(model);
                for candidate in [
                    model.as_str(),
                    model.split_once('/').map(|(_, tail)| tail).unwrap_or(model),
                ] {
                    let key = normalize_key(candidate);
                    map.entry(key)
                        .and_modify(|old| {
                            if old.as_ref() != Some(&full) {
                                *old = None;
                            }
                        })
                        .or_insert(Some(full.clone()));
                }
            }
            canonical = Some(map);
        }
        providers
    } else {
        data.as_object()?
    };

    let mut qualified = Map::new();
    let mut bare_candidates: BTreeMap<String, Vec<(String, Map<String, Value>)>> = BTreeMap::new();
    for (provider, entry) in providers {
        let Some(models) = entry.get("models").and_then(Value::as_object) else {
            continue;
        };
        let provider_key = normalize_key(provider);
        for (model, spec) in models {
            let Some(row) = parse_models_dev_row(spec) else {
                continue;
            };
            let model_key = normalize_key(model);
            if model_key.is_empty() || model_key.len() > 200 {
                continue;
            }
            let full_key = format!("{provider_key}/{model_key}");
            if full_key.len() <= 256 {
                qualified.insert(full_key.clone(), Value::Object(row.clone()));
                if provider_key == "google" {
                    let gemini_alias = format!("gemini/{model_key}");
                    if gemini_alias.len() <= 256 {
                        qualified
                            .entry(gemini_alias)
                            .or_insert_with(|| Value::Object(row.clone()));
                    }
                }
            }
            bare_candidates
                .entry(model_key)
                .or_default()
                .push((full_key, row));
        }
    }

    let mut out = qualified;
    for (bare, candidates) in bare_candidates {
        let chosen = if let Some(canon) = &canonical {
            canon.get(&bare).and_then(|official| {
                official
                    .as_ref()
                    .and_then(|target| candidates.iter().find(|(full, _)| full == target))
                    .map(|(_, row)| row)
            })
        } else if candidates.len() == 1 {
            Some(&candidates[0].1)
        } else {
            // 旧结构无顶层规范表时，仅接受官方一手供应商前缀。
            let official_vendors = official_vendors_for(&bare);
            let mut matched = candidates.iter().filter(|(full, _)| {
                full.split_once('/')
                    .is_some_and(|(vendor, _)| official_vendors.contains(&vendor))
            });
            match (matched.next(), matched.next()) {
                (Some((_, row)), None) => Some(row),
                _ => None,
            }
        };
        if let Some(row) = chosen {
            out.entry(bare)
                .or_insert_with(|| Value::Object(row.clone()));
        }
    }
    (!out.is_empty()).then_some(out)
}

/// 解析 `OpenRouter` `/api/v1/models` 目录，仅保留文本输出模型的定价与长上下文 `overrides`。
fn parse_openrouter(data: &Value) -> Option<Map<String, Value>> {
    let items = data.get("data")?.as_array()?;
    let mut out = Map::new();
    let mut bare_candidates: BTreeMap<String, Vec<Map<String, Value>>> = BTreeMap::new();
    for item in items {
        let Some(id_raw) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let id = normalize_key(id_raw);
        if id.is_empty() || id.len() > 256 {
            continue;
        }
        if item
            .pointer("/architecture/output_modalities")
            .and_then(Value::as_array)
            .is_some_and(|mods| !mods.iter().any(|v| v == "text"))
        {
            continue;
        }
        let Some(pricing) = item.get("pricing").and_then(Value::as_object) else {
            continue;
        };
        let Some(input) = pricing.get("prompt").and_then(parse_non_negative) else {
            continue;
        };
        let Some(output) = pricing.get("completion").and_then(parse_non_negative) else {
            continue;
        };
        let mut row = Map::new();
        row.insert("input_cost_per_token".into(), json!(input));
        row.insert("output_cost_per_token".into(), json!(output));
        if let Some(read) = pricing
            .get("input_cache_read")
            .or_else(|| pricing.get("cache_read_input_token_cost"))
            .and_then(parse_non_negative)
        {
            row.insert("cache_read_input_token_cost".into(), json!(read));
        }
        if let Some(write) = pricing
            .get("input_cache_write")
            .or_else(|| pricing.get("input_cache_creation"))
            .or_else(|| pricing.get("cache_creation_input_token_cost"))
            .and_then(parse_non_negative)
        {
            row.insert("cache_creation_input_token_cost".into(), json!(write));
        }
        if let Some(write_1h) = pricing
            .get("input_cache_write_1h")
            .and_then(parse_non_negative)
        {
            row.insert(
                "cache_creation_input_token_cost_above_1hr".into(),
                json!(write_1h),
            );
        }
        // 仅当推理单价与输出单价明显不同时写入，避免同价模型要求拆分 reasoningTokens。
        if let Some(reasoning) = pricing
            .get("internal_reasoning")
            .and_then(parse_non_negative)
            .filter(|&r| (r - output).abs() > 1e-15)
        {
            row.insert("output_cost_per_reasoning_token".into(), json!(reasoning));
        }
        if let Some(overrides) = pricing.get("overrides").and_then(Value::as_array) {
            for over in overrides {
                let Some(min_tokens) = over
                    .get("min_prompt_tokens")
                    .and_then(Value::as_u64)
                    .filter(|&n| n > 0)
                else {
                    continue;
                };
                let suffix = format_context_suffix(min_tokens);
                if let Some(v) = over.get("prompt").and_then(parse_non_negative) {
                    row.insert(format!("input_cost_per_token{suffix}"), json!(v));
                }
                if let Some(v) = over.get("completion").and_then(parse_non_negative) {
                    row.insert(format!("output_cost_per_token{suffix}"), json!(v));
                }
                if let Some(v) = over.get("input_cache_read").and_then(parse_non_negative) {
                    row.insert(format!("cache_read_input_token_cost{suffix}"), json!(v));
                }
                if let Some(v) = over.get("input_cache_write").and_then(parse_non_negative) {
                    row.insert(format!("cache_creation_input_token_cost{suffix}"), json!(v));
                }
            }
        }
        out.insert(id.clone(), Value::Object(row.clone()));
        // 不含 `:free` / `:batch` / `:extended` 等路由修饰符且归属官方前缀时登记裸名候选。
        if !id.contains(':')
            && let Some((vendor, bare)) = id.split_once('/')
            && !bare.is_empty()
        {
            if vendor == "google" {
                let gemini_alias = format!("gemini/{bare}");
                if gemini_alias.len() <= 256 {
                    out.entry(gemini_alias)
                        .or_insert_with(|| Value::Object(row.clone()));
                }
            }
            let official = official_vendors_for(bare);
            if official.is_empty() || official.contains(&vendor) {
                bare_candidates
                    .entry(bare.to_owned())
                    .or_default()
                    .push(row);
            }
        }
    }
    for (bare, list) in bare_candidates {
        if list.len() == 1 {
            out.entry(bare)
                .or_insert_with(|| Value::Object(list[0].clone()));
        }
    }
    (!out.is_empty()).then_some(out)
}

fn base_prices_agree(primary: &Map<String, Value>, fallback: &Map<String, Value>) -> bool {
    let close = |key: &str| -> bool {
        match (
            primary.get(key).and_then(parse_non_negative),
            fallback.get(key).and_then(parse_non_negative),
        ) {
            (Some(a), Some(b)) => {
                let denom = a.abs().max(b.abs()).max(1e-12);
                (a - b).abs() / denom <= 0.01
            }
            _ => false,
        }
    };
    close("input_cost_per_token") && close("output_cost_per_token")
}

/// 当低优先级源与主源基础输入/输出单价一致时，只补全主源缺失的扩展字段（如 1h 缓存写入、地域/Fast 倍率、batches 等）。
fn supplement_missing_fields(primary: &mut Map<String, Value>, fallback: &Map<String, Value>) {
    if !base_prices_agree(primary, fallback) {
        return;
    }
    for (key, value) in fallback {
        if key == "provider_specific_entry"
            && let Some(extra) = value.as_object()
        {
            let target = primary
                .entry("provider_specific_entry".to_owned())
                .or_insert_with(|| json!({}));
            if let Some(dst) = target.as_object_mut() {
                for (ek, ev) in extra {
                    dst.entry(ek.clone()).or_insert_with(|| ev.clone());
                }
            }
            continue;
        }
        if SUPPLEMENT_PREFIXES
            .iter()
            .any(|prefix| key.starts_with(prefix))
        {
            primary.entry(key.clone()).or_insert_with(|| value.clone());
        }
    }
}

/// 按 `models.dev → LiteLLM → OpenRouter` 优先级合并三个公开价格源，输出统一的精简价格表。
pub(crate) fn merge_sources(
    models_dev: Option<&Value>,
    litellm: Option<&Value>,
    openrouter: Option<&Value>,
) -> Option<Value> {
    let mut merged = models_dev.and_then(parse_models_dev).unwrap_or_default();

    if let Some(litellm_raw) = litellm.and_then(Value::as_object) {
        let mut litellm_rows = Map::new();
        for (name, row) in litellm_raw {
            if name == "sample_spec" {
                continue;
            }
            if let Some(clean) = sanitize_price_row(name, row) {
                litellm_rows.insert(normalize_key(name), Value::Object(clean));
            }
        }
        for (key, value) in &litellm_rows {
            let Some(fallback_obj) = value.as_object() else {
                continue;
            };
            if let Some(existing) = merged.get_mut(key).and_then(Value::as_object_mut) {
                supplement_missing_fields(existing, fallback_obj);
                continue;
            }
            // 同时尝试为 models.dev 已存在的裸名/官方前缀条目补齐 1h 缓存写、地域倍率等扩展字段。
            let counterpart = if let Some((vendor, bare)) = key.split_once('/') {
                official_vendors_for(bare)
                    .contains(&vendor)
                    .then(|| bare.to_owned())
            } else {
                official_vendors_for(key)
                    .first()
                    .map(|vendor| format!("{vendor}/{key}"))
            };
            if let Some(counterpart) = counterpart
                && let Some(existing) = merged.get_mut(&counterpart).and_then(Value::as_object_mut)
            {
                supplement_missing_fields(existing, fallback_obj);
            }
            merged.insert(key.clone(), value.clone());
        }
    }

    if let Some(openrouter_rows) = openrouter.and_then(parse_openrouter) {
        for (key, value) in openrouter_rows {
            if let Some(fallback_obj) = value.as_object()
                && let Some(existing) = merged.get_mut(&key).and_then(Value::as_object_mut)
            {
                supplement_missing_fields(existing, fallback_obj);
                continue;
            }
            merged.entry(key).or_insert(value);
        }
    }

    (!merged.is_empty()).then_some(Value::Object(merged))
}

// ---------------------------------------------------------------------------
// 统一模型名匹配（参考 cpa-apikey-manager/src/price_catalog.rs：精确匹配优先，再兼容变体，不猜新型号）
// ---------------------------------------------------------------------------

const VARIANT_SUFFIXES: [&str; 9] = [
    "thinking", "think", "high", "medium", "low", "minimal", "xhigh", "max", "none",
];

const CLAUDE_NEUTRAL: [&str; 4] = ["thinking", "think", "latest", "1m"];

fn official_vendors_for(bare: &str) -> &'static [&'static str] {
    let lower = bare.to_ascii_lowercase();
    if lower.starts_with("gemini-") {
        &["google", "gemini"]
    } else if lower.starts_with("claude-") {
        &["anthropic"]
    } else if lower.starts_with("gpt-")
        || lower.starts_with("chatgpt-")
        || lower.starts_with("o1")
        || lower.starts_with("o3")
        || lower.starts_with("o4")
    {
        &["openai"]
    } else if lower.starts_with("deepseek-") {
        &["deepseek"]
    } else if lower.starts_with("kimi-") || kimi_short(&lower) {
        &["moonshot", "moonshotai"]
    } else if lower.starts_with("glm-") {
        &["zai", "zhipuai"]
    } else {
        &[]
    }
}

fn kimi_short(name: &str) -> bool {
    let root = name.split(['-', '.']).next().unwrap_or("");
    root.strip_prefix('k')
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
}

fn strip_date_suffix(name: &str) -> Option<&str> {
    let (base, date) = name.rsplit_once('-')?;
    (date.len() == 8 && date.bytes().all(|ch| ch.is_ascii_digit()) && !base.is_empty())
        .then_some(base)
}

fn strip_variant_once(name: &str) -> Option<&str> {
    // Claude API 模式的 `[1m]` 长上下文后缀不改变基础模型身份，阶梯价由价格表规则处理。
    if let Some(base) = name.strip_suffix("[1m]").filter(|s| !s.is_empty()) {
        return Some(base);
    }
    // 括号思考预算或档位后缀，例如 `gemini-2.5-pro(8192)`、`gemini-3-flash(high)`。
    if let Some(inner) = name.strip_suffix(')')
        && let Some((head, tail)) = inner.rsplit_once('(')
        && !head.is_empty()
    {
        let tail = tail.trim();
        if VARIANT_SUFFIXES.contains(&tail)
            || matches!(tail, "off" | "disabled" | "auto" | "adaptive")
            || (!tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()))
        {
            return Some(head);
        }
    }
    ['-', ':'].into_iter().find_map(|sep| {
        name.rsplit_once(sep)
            .filter(|(head, tail)| !head.is_empty() && VARIANT_SUFFIXES.contains(tail))
            .map(|(head, _)| head)
    })
}

/// 版本号中连字符转点号：`gpt-5-4-mini` → `gpt-5.4-mini`，`gemini-3-6-flash` → `gemini-3.6-flash`。
fn dash_to_dot_version(name: &str) -> Option<String> {
    let parts: Vec<_> = name.split('-').collect();
    (1..parts.len()).find_map(|i| {
        let major_len = parts[i - 1].len()
            - parts[i - 1]
                .trim_end_matches(|c: char| c.is_ascii_digit())
                .len();
        let minor = parts[i];
        ((1..=2).contains(&major_len)
            && (1..=2).contains(&minor.len())
            && minor.bytes().all(|b| b.is_ascii_digit()))
        .then(|| format!("{}.{}", parts[..i].join("-"), parts[i..].join("-")))
    })
}

/// 版本号中点号转连字符：`claude-opus-4.6` → `claude-opus-4-6`。
fn dot_to_dash_version(name: &str) -> Option<String> {
    let bytes = name.as_bytes();
    for i in 1..bytes.len().saturating_sub(1) {
        if bytes[i] == b'.' && bytes[i - 1].is_ascii_digit() && bytes[i + 1].is_ascii_digit() {
            let mut out = name.to_owned();
            out.replace_range(i..=i, "-");
            return Some(out);
        }
    }
    None
}

/// 跨平台 Claude 模型名规范化（如 `claude-4.5-sonnet`、`claude-opus-4.6`、`claude-opus4-6`、
/// `us.anthropic.claude-sonnet-4-5-20250929-v1:0`）；遇到 `fast`/`free` 等不同计费档直接拒绝。
fn claude_canonical_names(name: &str) -> Vec<String> {
    let Some((start, _)) = name
        .match_indices("claude")
        .find(|(i, _)| *i == 0 || !name.as_bytes()[i - 1].is_ascii_alphanumeric())
    else {
        return Vec::new();
    };
    let mut tokens = Vec::new();
    for word in name[start + 6..].split(|c: char| !c.is_ascii_alphanumeric()) {
        if word.is_empty() || CLAUDE_NEUTRAL.contains(&word) {
            continue;
        }
        if word.len() > 1 && word.starts_with('v') && word[1..].bytes().all(|b| b.is_ascii_digit())
        {
            tokens.push("v");
            continue;
        }
        let bytes = word.as_bytes();
        let mut from = 0;
        for i in 1..=bytes.len() {
            if i == bytes.len() || bytes[i].is_ascii_digit() != bytes[i - 1].is_ascii_digit() {
                tokens.push(&word[from..i]);
                from = i;
            }
        }
    }
    let (mut family, mut version, mut date, mut revision) = (None, Vec::new(), None, false);
    for token in tokens {
        let digits = token.bytes().all(|b| b.is_ascii_digit());
        if revision && digits {
            continue;
        } else if token == "v" {
            revision = true;
        } else if digits && token.len() == 8 && !version.is_empty() && date.is_none() {
            date = Some(token);
        } else if digits && token.len() <= 2 && version.len() < 2 && date.is_none() {
            version.push(token);
        } else if !digits && family.is_none() {
            family = Some(token);
        } else {
            return Vec::new();
        }
    }
    let (Some(family), Some(major)) = (family, version.first()) else {
        return Vec::new();
    };
    let versions = match version.get(1) {
        Some(&"0") => vec![format!("{major}-0"), (*major).to_owned()],
        Some(minor) => vec![format!("{major}-{minor}")],
        None => vec![(*major).to_owned(), format!("{major}-0")],
    };
    let mut names = Vec::new();
    for suffix in date
        .map(|d| format!("-{d}"))
        .into_iter()
        .chain([String::new()])
    {
        for v in &versions {
            names.push(format!("claude-{family}-{v}{suffix}"));
            names.push(format!("claude-{v}-{family}{suffix}"));
        }
    }
    if let Some(minor) = version.get(1) {
        names.push(format!("claude-{family}-{major}.{minor}"));
        names.push(format!("claude-{major}.{minor}-{family}"));
    }
    names
}

fn lookup_exact_key<'a>(models: &'a Value, candidate: &str) -> Option<&'a Value> {
    if candidate.is_empty() {
        return None;
    }
    models
        .get(candidate)
        .filter(|row| row.is_object())
        .or_else(|| {
            let lower = candidate.to_ascii_lowercase();
            (lower != candidate)
                .then(|| models.get(&lower).filter(|row| row.is_object()))
                .flatten()
        })
}

fn lookup_with_official_prefixes<'a>(models: &'a Value, candidate: &str) -> Option<&'a Value> {
    if let Some(row) = lookup_exact_key(models, candidate) {
        return Some(row);
    }
    if let Some(base) = strip_date_suffix(candidate)
        && let Some(row) = lookup_exact_key(models, base)
    {
        return Some(row);
    }
    if candidate.contains('/') {
        return None;
    }
    for vendor in official_vendors_for(candidate) {
        let prefixed = format!("{vendor}/{candidate}");
        if let Some(row) = lookup_exact_key(models, &prefixed) {
            return Some(row);
        }
        if let Some(base) = strip_date_suffix(candidate)
            && let Some(row) = lookup_exact_key(models, &format!("{vendor}/{base}"))
        {
            return Some(row);
        }
    }
    None
}

/// 统一公开模型查表入口：
/// 1. 优先精确匹配（原名、小写、去明确日期后缀、官方前缀互查）；
/// 2. 精确未命中时再做确定性的兼容规范化（剥离思考深度/预算/`[1m]` 后缀、跨源点号/连字符版本写法、
///    Claude 跨平台写法、Kimi 短名与多段路由前缀），绝不借用无关供应商（如 `vertex_ai/`）或猜测新型号。
pub(crate) fn lookup<'a>(models: &'a Value, model: &str) -> Option<&'a Value> {
    let trimmed = model.trim();
    if trimmed.is_empty() || !models.is_object() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let known_unprefixed = ["openai/", "anthropic/", "gemini/", "google/"]
        .iter()
        .find_map(|prefix| lower.strip_prefix(prefix))
        .unwrap_or(&lower);

    // 第一轮：精确键与官方前缀（不剥离变体后缀，保证显式变体定价优先）。
    for key in [trimmed, lower.as_str(), known_unprefixed] {
        if let Some(row) = lookup_with_official_prefixes(models, key) {
            return Some(row);
        }
    }

    // 第二轮：兼容变体匹配（路由前缀、思考深度/预算/[1m] 后缀、点号/连字符版本号、Claude 跨平台别名）。
    let mut roots = vec![lower.clone()];
    while let Some((_, tail)) = roots.last().and_then(|s| s.split_once('/')) {
        if tail.is_empty() {
            break;
        }
        roots.push(tail.to_owned());
    }
    let mut bases = Vec::new();
    for root in roots {
        let mut current = Some(root);
        while let Some(name) = current {
            current = strip_variant_once(&name).map(str::to_owned);
            bases.push(name);
        }
    }
    let mut seen = BTreeSet::new();
    let mut candidates = Vec::new();
    let mut push = |name: String| {
        if !name.is_empty() && seen.insert(name.clone()) {
            candidates.push(name);
        }
    };
    for base in &bases {
        push(base.clone());
        if !base.contains('/') {
            if kimi_short(base) {
                push(format!("kimi-{base}"));
            }
            if let Some(v) = dash_to_dot_version(base) {
                push(v);
            }
            if let Some(v) = dot_to_dash_version(base) {
                push(v);
            }
        }
        for name in claude_canonical_names(base) {
            push(name);
        }
    }
    for candidate in candidates {
        if let Some(row) = lookup_with_official_prefixes(models, &candidate) {
            return Some(row);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Antigravity 服务标签匹配
// ---------------------------------------------------------------------------

/// 用户要求（2026-12-03）：agy 子代理等原生调用的模型名会在基础型号后附带服务标签（实测
/// `gemini-4-hydrogen-tiered-high`：`-high` 是思考深度，`-tiered` 是服务标签），公开价格表只收录基础型号。
/// 自动同步价格必须能把这类变体匹配到基础型号价格，不能因缺价让额度详情只剩 Token，也不靠弹窗提醒补救。
/// 上限 2 级：实测只有 1 级，另留 1 级给后续新增的标签；超过即视为不符合 AGY 命名，保持缺价。
const ANTIGRAVITY_MAX_SERVING_TAGS: usize = 2;

/// 代表其他型号、能力或价格档的名称段，永远不当作 Antigravity 服务标签剥离。
/// 2026-12-03 用本机已同步的 1.4 万条公开价格逐一核对：Gemini / Claude / GPT 系列中
/// `fast`、`lite`、`preview`、`instruct`、`mini`、`search`、`transcribe`、`tts`、`ultra` 接在基础名后都会变价，
/// 其余为常见的型号档位、速度档、能力和 Claude 家族词。`max` 等思考深度词已由 `VARIANT_SUFFIXES` 先行处理。
const ANTIGRAVITY_SKU_WORDS: &[&str] = &[
    "lite",
    "flash",
    "pro",
    "ultra",
    "mini",
    "nano",
    "micro",
    "plus",
    "turbo",
    "large",
    "small",
    "base",
    "long",
    "fast",
    "ultrafast",
    "highspeed",
    "instant",
    "priority",
    "flex",
    "batch",
    "free",
    "preview",
    "exp",
    "experimental",
    "image",
    "images",
    "audio",
    "tts",
    "transcribe",
    "live",
    "realtime",
    "embedding",
    "embeddings",
    "vision",
    "search",
    "research",
    "deep",
    "code",
    "codex",
    "chat",
    "computer",
    "instruct",
    "reasoning",
    "omni",
    "haiku",
    "sonnet",
    "opus",
];

/// Antigravity 会话费用与额度详情专用查表，其他实例仍只用 [`lookup`]。
/// 统一规则未命中时，按 AGY 原生命名 `<基础型号>[-服务标签]-<思考深度>` 剥离至多
/// [`ANTIGRAVITY_MAX_SERVING_TAGS`] 个服务标签后重查（`gemini-4-hydrogen-tiered` → `gemini-4-hydrogen`）。
/// 必须保留的边界：价格表已收录带标签的完整名称时先用它；型号代号与版本号永不剥离，不猜新型号；
/// 规则变更须同步 docs/product-standards/core/product-behavior.md「费用复用项目统一的公开模型价格表」一段。
pub(crate) fn lookup_antigravity<'a>(models: &'a Value, model: &str) -> Option<&'a Value> {
    if let Some(row) = lookup(models, model) {
        return Some(row);
    }
    let mut name = model.trim().to_ascii_lowercase();
    for _ in 0..ANTIGRAVITY_MAX_SERVING_TAGS {
        // 思考深度后缀不占服务标签名额（原生名可能仍带 `-high` 等）。
        while let Some(base) = strip_variant_once(&name) {
            name = base.to_owned();
        }
        name = strip_antigravity_serving_tag(&name)?.to_owned();
        if let Some(row) = lookup(models, &name) {
            return Some(row);
        }
    }
    None
}

fn starts_with_digit(segment: &str) -> bool {
    segment.starts_with(|c: char| c.is_ascii_digit())
}

/// 剥离 AGY 模型名末尾的一个服务标签；末段可能属于型号身份或名称不符合 AGY 命名时返回 None。
fn strip_antigravity_serving_tag(name: &str) -> Option<&str> {
    if name.contains(['/', ':', '(', '[', ' ']) {
        return None;
    }
    let (head, tag) = name.rsplit_once('-')?;
    if !(3..=16).contains(&tag.len())
        || !tag.bytes().all(|b| b.is_ascii_lowercase())
        || ANTIGRAVITY_SKU_WORDS.contains(&tag)
    {
        return None;
    }
    let segments: Vec<&str> = name.split('-').collect();
    // 型号身份规则只按 AGY 提供的这三个系列核对过（gemini-4-neon、claude-sonnet-5-5、gpt-oss-120b 等）。
    if !matches!(segments[0], "gemini" | "claude" | "gpt") {
        return None;
    }
    let version = segments.iter().position(|s| starts_with_digit(s))?;
    let mut identity_end = version;
    while segments
        .get(identity_end + 1)
        .is_some_and(|s| starts_with_digit(s))
    {
        identity_end += 1;
    }
    if version == 1 {
        // 版本号紧跟系列名（gemini-4-neon、gemini-3.5-flash、gpt-5.5-codex、claude-3-5-sonnet）时，
        // 其后第一个名称段是型号代号，属于型号身份：不能把未收录的 `gemini-4-xenon` 退化成 `gemini-4`。
        identity_end += 1;
    }
    (segments.len() - 1 > identity_end).then_some(head)
}

#[cfg(not(test))]
async fn fetch_json(client: &reqwest::Client, url: &str) -> anyhow::Result<Value> {
    let mut response = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await?
        .error_for_status()?;
    if response
        .content_length()
        .is_some_and(|size| size > MAX_BYTES as u64)
    {
        anyhow::bail!("公开模型价格表超过 32 MiB 限制");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        anyhow::ensure!(bytes.len() + chunk.len() <= MAX_BYTES, "公开模型价格表过大");
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(not(test))]
async fn download() -> anyhow::Result<Value> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(3))
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(10))
        .user_agent(concat!("elves-harness/", env!("CARGO_PKG_VERSION")))
        .build()?;
    // 并发拉取 models.dev → LiteLLM → OpenRouter 三个公开上游，按优先级合并；任意单源失败不影响其余可用源。
    let (models_dev, litellm, openrouter) = tokio::join!(
        fetch_json(&client, MODELS_DEV_SOURCE),
        fetch_json(&client, LITELLM_SOURCE),
        fetch_json(&client, OPENROUTER_SOURCE),
    );
    merge_sources(
        models_dev.as_ref().ok(),
        litellm.as_ref().ok(),
        openrouter.as_ref().ok(),
    )
    .context("models.dev、LiteLLM、OpenRouter 均未返回可用公开价格表")
}

/// 单元测试不联网；需要下载结果的用例直接调用 [`refresh`] 并传入固定价格表。
#[cfg(test)]
async fn download() -> anyhow::Result<Value> {
    anyhow::bail!("单元测试不下载公开模型价格表")
}

/// 测试用：该状态目录是否请求过价格表（读盘或下载）。
#[cfg(test)]
pub(crate) fn requested(directory: &Path) -> bool {
    entries().contains_key(directory)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_metrics_cost::{attach, claude_parts, responses_part, with_prices};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn raw() -> Value {
        json!({"sample-model":{"input_cost_per_token":0.000001,"output_cost_per_token":0.000005,
            "input_cost_per_token_above_100k_tokens_priority":0.000004,
            "output_cost_per_reasoning_token":0.000006,
            "cache_creation_input_token_cost_above_1hr":0.000002,
            "regional_processing_uplift_multiplier_us":1.1,
            "output_cost_per_token_flex":-1,"litellm_provider":"discard","secret":"discard",
            "provider_specific_entry":{"fast":2,"us":1.1,"unexpected":"discard"}},
            "metadata":{"description":"discard"}})
    }

    fn write(directory: &Path, value: Value) {
        crate::settings::atomic_write(&directory.join(FILE), &serde_json::to_vec(&value).unwrap())
            .unwrap();
    }

    fn saved(directory: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(directory.join(FILE)).unwrap()).unwrap()
    }

    #[test]
    fn normalized_table_keeps_every_field_the_estimators_read_and_drops_the_rest() {
        let models = normalize(&raw()).unwrap();
        let row = &models["sample-model"];
        for key in [
            "input_cost_per_token",
            "output_cost_per_token",
            "input_cost_per_token_above_100k_tokens_priority",
            "output_cost_per_reasoning_token",
            "cache_creation_input_token_cost_above_1hr",
            "regional_processing_uplift_multiplier_us",
        ] {
            assert!(row[key].is_number(), "{key} 必须保留");
        }
        assert_eq!(row["provider_specific_entry"], json!({"fast":2,"us":1.1}));
        assert!(
            row.get("output_cost_per_token_flex").is_none(),
            "负数价格不保留"
        );
        assert!(models.get("metadata").is_none());
        assert!(!models.to_string().contains("discard"));
        assert!(normalize(&json!({})).is_none());
        assert!(normalize(&json!([1])).is_none());
    }

    #[test]
    fn merges_models_dev_litellm_and_openrouter_by_priority_and_supplements_missing_fields() {
        let models_dev = json!({
            "models": {
                "google/gemini-4-neon": {},
                "anthropic/claude-opus-4-6": {},
                "openai/gpt-6.1-sol": {}
            },
            "providers": {
                "google": {
                    "models": {
                        "gemini-4-neon": {
                            "cost": { "input": 3, "output": 15, "cache_read": 0.15 }
                        }
                    }
                },
                "anthropic": {
                    "models": {
                        "claude-opus-4-6": {
                            "cost": { "input": 5, "output": 25, "cache_read": 0.5, "cache_write": 6.25 }
                        }
                    }
                },
                "reseller": {
                    "models": {
                        "claude-opus-4-6": {
                            "cost": { "input": 99, "output": 199 }
                        }
                    }
                },
                "openai": {
                    "models": {
                        "gpt-6.1-sol": {
                            "cost": {
                                "input": 2,
                                "output": 10,
                                "cache_read": 0.1,
                                "tiers": [{
                                    "input": 4,
                                    "output": 15,
                                    "cache_read": 0.2,
                                    "tier": { "type": "context", "size": 272000 }
                                }],
                                "context_over_200k": { "input": 4, "output": 15 }
                            },
                            "experimental": {
                                "modes": {
                                    "fast": {
                                        "cost": { "input": 4, "output": 20, "cache_read": 0.2 },
                                        "provider": { "body": { "service_tier": "priority" } }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });
        let litellm = json!({
            "sample_spec": { "input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6 },
            "gemini/gemini-4-neon": {
                "mode": "chat",
                "input_cost_per_token": 9e-6,
                "output_cost_per_token": 9e-5,
                "output_cost_per_reasoning_token": 9e-5
            },
            "claude-opus-4-6": {
                "mode": "chat",
                "input_cost_per_token": 5e-6,
                "output_cost_per_token": 2.5e-5,
                "cache_creation_input_token_cost_above_1hr": 1e-5,
                "provider_specific_entry": { "us": 1.1 }
            },
            "litellm-only-model": {
                "mode": "chat",
                "input_cost_per_token": 1e-6,
                "output_cost_per_token": 4e-6
            }
        });
        let openrouter = json!({
            "data": [
                {
                    "id": "google/gemini-4-neon",
                    "architecture": { "output_modalities": ["text"] },
                    "pricing": { "prompt": "0.000088", "completion": "0.000099" }
                },
                {
                    "id": "openrouter-vendor/new-or-model",
                    "architecture": { "output_modalities": ["text"] },
                    "pricing": {
                        "prompt": "0.0000015",
                        "completion": "0.000006",
                        "input_cache_read": "0.00000015",
                        "internal_reasoning": "0.000006",
                        "overrides": [{ "min_prompt_tokens": 200000, "prompt": "0.000003", "completion": "0.000012" }]
                    }
                },
                {
                    "id": "audio-vendor/tts-only",
                    "architecture": { "output_modalities": ["audio"] },
                    "pricing": { "prompt": "0.000001", "completion": "0.000002" }
                }
            ]
        });

        let merged = merge_sources(Some(&models_dev), Some(&litellm), Some(&openrouter)).unwrap();
        // 1. models.dev 主源优先，reseller 与 LiteLLM/OpenRouter 均不得覆盖官方主价。
        assert_eq!(merged["gemini-4-neon"]["input_cost_per_token"], 3e-6);
        assert_eq!(merged["gemini-4-neon"]["output_cost_per_token"], 1.5e-5);
        assert_eq!(merged["gemini/gemini-4-neon"]["input_cost_per_token"], 3e-6);
        assert_eq!(merged["claude-opus-4-6"]["input_cost_per_token"], 5e-6);
        // 2. LiteLLM 同基价官方条目补齐了 1h 缓存写入与地域倍率。
        assert_eq!(
            merged["claude-opus-4-6"]["cache_creation_input_token_cost_above_1hr"],
            1e-5
        );
        assert_eq!(
            merged["claude-opus-4-6"]["provider_specific_entry"]["us"],
            1.1
        );
        // 3. models.dev 的 tiers（272k）与 priority 模式正确映射，不重复导入旧 context_over_200k。
        assert_eq!(
            merged["gpt-6.1-sol"]["input_cost_per_token_above_272k_tokens"],
            4e-6
        );
        assert!(
            merged["gpt-6.1-sol"]
                .get("input_cost_per_token_above_200k_tokens")
                .is_none()
        );
        assert_eq!(
            merged["gpt-6.1-sol"]["output_cost_per_token_priority"],
            2e-5
        );
        // 4. LiteLLM 与 OpenRouter 分别兜底独有模型，排除 sample_spec 和非文本模型。
        assert_eq!(merged["litellm-only-model"]["output_cost_per_token"], 4e-6);
        assert_eq!(merged["new-or-model"]["input_cost_per_token"], 1.5e-6);
        assert_eq!(
            merged["new-or-model"]["input_cost_per_token_above_200k_tokens"],
            3e-6
        );
        assert!(
            merged["new-or-model"]
                .get("output_cost_per_reasoning_token")
                .is_none()
        );
        assert!(merged.get("sample_spec").is_none());
        assert!(merged.get("audio-vendor/tts-only").is_none());
    }

    #[test]
    fn lookup_resolves_variants_and_cross_source_spellings_without_guessing_other_models() {
        let models = json!({
            "google/gemini-4-neon": { "input_cost_per_token": 3e-6, "output_cost_per_token": 1.5e-5 },
            "anthropic/claude-opus-4-6": { "input_cost_per_token": 5e-6, "output_cost_per_token": 2.5e-5 },
            "openai/gpt-5.4-mini": { "input_cost_per_token": 1e-6, "output_cost_per_token": 4e-6 },
            "moonshot/kimi-k3": { "input_cost_per_token": 3e-6, "output_cost_per_token": 1.5e-5 },
            "vertex_ai/gemini-example": { "input_cost_per_token": 9e-6, "output_cost_per_token": 9e-5 }
        });
        assert!(lookup(&models, "gemini-4-neon").is_some());
        assert!(lookup(&models, "gemini-4-neon-xhigh").is_some());
        assert!(lookup(&models, "gemini-4-neon(8192)").is_some());
        assert!(lookup(&models, "team/gemini-4-neon-high").is_some());
        assert!(lookup(&models, "claude-opus-4.6").is_some());
        assert!(lookup(&models, "claude-opus-4-6[1m]").is_some());
        assert!(lookup(&models, "claude-4.6-opus-thinking").is_some());
        assert!(lookup(&models, "us.anthropic.claude-opus-4-6-20260205-v1:0").is_some());
        assert!(lookup(&models, "gpt-5-4-mini").is_some());
        assert!(lookup(&models, "k3").is_some());
        // 安全边界：不猜测新型号，不把 fast/free 错配为基础价，不跨供应商取 vertex_ai。
        assert!(lookup(&models, "gemini-4-neon-new").is_none());
        assert!(lookup(&models, "claude-opus-4-6-fast").is_none());
        assert!(lookup(&models, "claude-opus-4-6-free").is_none());
        assert!(lookup(&models, "gemini-example").is_none());
    }

    #[test]
    fn lookup_antigravity_strips_serving_tags_without_guessing_new_models() {
        let models = json!({
            "gemini-4-hydrogen": { "input_cost_per_token": 1.5e-6, "output_cost_per_token": 7.5e-6 },
            "google/gemini-4-neon": { "input_cost_per_token": 3e-6, "output_cost_per_token": 1.5e-5 },
            "gemini-4-neon-tiered": { "input_cost_per_token": 4e-6, "output_cost_per_token": 2e-5 },
            "gemini-4": { "input_cost_per_token": 9e-6, "output_cost_per_token": 9e-5 },
            "gemini-3.5-flash": { "input_cost_per_token": 5e-7, "output_cost_per_token": 3e-6 },
            "anthropic/claude-sonnet-5-5": { "input_cost_per_token": 3e-6, "output_cost_per_token": 1.5e-5 },
            "gpt-oss-120b": { "input_cost_per_token": 1e-7, "output_cost_per_token": 5e-7 },
            "qwen3-coder-480b": { "input_cost_per_token": 2e-6, "output_cost_per_token": 8e-6 }
        });
        let input = |model: &str| {
            lookup_antigravity(&models, model)
                .map(|row| row["input_cost_per_token"].as_f64().unwrap())
        };
        // 2026-12-03 实测的子代理调用名：统一规则仍不命中，AGY 规则按基础型号计价。
        assert!(lookup(&models, "gemini-4-hydrogen-tiered").is_none());
        assert_eq!(input("gemini-4-hydrogen-tiered"), Some(1.5e-6));
        assert_eq!(input("gemini-4-hydrogen-tiered-high"), Some(1.5e-6));
        assert_eq!(input("gemini-4-hydrogen-tiered-agent"), Some(1.5e-6));
        assert_eq!(input("gemini-3.5-flash-tiered"), Some(5e-7));
        assert_eq!(input("claude-sonnet-5-5-tiered-high"), Some(3e-6));
        assert_eq!(input("gpt-oss-120b-tiered"), Some(1e-7));
        // 价格表收录了带标签的完整名称时优先使用它。
        assert_eq!(input("gemini-4-neon-tiered"), Some(4e-6));
        // 型号代号与版本号属于型号身份：未收录的新代号不退化成 `gemini-4`。
        assert_eq!(input("gemini-4-xenon"), None);
        assert_eq!(input("gemini-4.5-hydrogen-tiered"), None);
        // 代表其他型号或价格档的词不剥离；超过 2 级、非 AGY 系列或带路由前缀的名称不处理。
        for model in [
            "gemini-4-hydrogen-lite",
            "gemini-4-hydrogen-fast",
            "gemini-4-hydrogen-preview",
            "gemini-3.5-flash-lite",
            "claude-sonnet-5-5-fast",
            "gemini-4-hydrogen-tiered-agent-extra",
            "qwen3-coder-480b-tiered",
            "team/gemini-4-hydrogen-tiered",
        ] {
            assert_eq!(input(model), None, "{model}");
        }
    }

    #[test]
    fn session_costs_are_identical_with_the_normalized_and_the_raw_table() {
        // 覆盖会话费用读取的长上下文档位、推理单价、Fast 倍率、地域倍率和 1 小时缓存写入。
        let raw = json!({
            "gpt-sample":{"input_cost_per_token":0.000001,"output_cost_per_token":0.000005,
                "output_cost_per_reasoning_token":0.000006,"cache_read_input_token_cost":0.0000001,
                "input_cost_per_token_above_200k_tokens":0.000002,
                "output_cost_per_token_above_200k_tokens":0.00001,
                "output_cost_per_reasoning_token_above_200k_tokens":0.000012,
                "cache_read_input_token_cost_above_200k_tokens":0.0000002,
                "litellm_provider":"openai","max_tokens":1000,"supports_reasoning":true},
            "claude-sample":{"input_cost_per_token":0.000003,"output_cost_per_token":0.000015,
                "cache_read_input_token_cost":0.0000003,"cache_creation_input_token_cost":0.00000375,
                "cache_creation_input_token_cost_above_1hr":0.000006,
                "regional_processing_uplift_multiplier_us":1.1,"provider_specific_entry":{"fast":6},
                "litellm_provider":"anthropic","mode":"chat"}});
        let mut parts = vec![responses_part(
            "gpt-sample",
            &json!({"input_tokens":250000,"output_tokens":1000,"cached_input_tokens":50000,
                "reasoning_output_tokens":400}),
            false,
            &Value::Null,
        )];
        parts.extend(
            claude_parts(&json!({"model":"claude-sample","usage":{"input_tokens":100,
                "output_tokens":50,"cache_read_input_tokens":1000,"cache_creation_input_tokens":300,
                "cache_creation":{"ephemeral_5m_input_tokens":200,"ephemeral_1h_input_tokens":100},
                "speed":"fast","inference_geo":"us"}}))
            .as_array()
            .unwrap()
            .iter()
            .cloned(),
        );
        let mut metrics = json!({"turnId":"turn","turnTokens":252450});
        attach(&mut metrics, json!(parts), true);
        let from_raw = with_prices(metrics.clone(), &raw);
        let from_normalized = with_prices(metrics, &normalize(&raw).unwrap());
        assert!(from_raw["billing"]["totalCostUsd"].is_number());
        assert_eq!(from_normalized["billing"], from_raw["billing"]);
    }

    #[tokio::test]
    async fn fresh_disk_cache_is_shared_without_downloading() {
        let directory = tempfile::tempdir().unwrap();
        let models = normalize(&raw()).unwrap();
        write(
            directory.path(),
            json!({"source":SOURCE,"format":FORMAT,"fetchedAtMs":elves_core::now_ms(),"models":models}),
        );
        let calls = AtomicUsize::new(0);
        let counted = &calls;
        let fetch = move || async move {
            counted.fetch_add(1, Ordering::SeqCst);
            anyhow::Ok(raw())
        };
        assert_eq!(*refresh(directory.path(), fetch).await, models);
        assert_eq!(
            *load(directory.path()).await,
            models,
            "其他入口复用同一份表"
        );
        assert_eq!(*snapshot(directory.path()), models);
        assert_eq!(calls.load(Ordering::SeqCst), 0, "未满 24 小时不重新下载");
    }

    #[tokio::test]
    async fn installed_or_expired_cache_is_a_fallback_until_a_refresh_succeeds() {
        let directory = tempfile::tempdir().unwrap();
        // 旧版本写的 LiteLLM 单源精简表：没有 format 标记，缺推理单价。
        let legacy = json!({"sample-model":{"input_cost_per_token":0.000001,"output_cost_per_token":0.000005}});
        write(
            directory.path(),
            json!({"source":LITELLM_SOURCE,"fetchedAtMs":elves_core::now_ms(),"models":legacy}),
        );
        crate::storage_upgrade::migrate_fixture(directory.path()).unwrap();
        assert_eq!(saved(directory.path())["format"], FORMAT);
        let offline = || async { anyhow::Result::<Value>::Err(anyhow::anyhow!("offline")) };
        let kept = refresh(directory.path(), offline).await;
        assert_eq!(*kept, legacy, "下载失败时沿用旧表，不能删除可用价格");
        let calls = AtomicUsize::new(0);
        let counted = &calls;
        let fetch = move || async move {
            counted.fetch_add(1, Ordering::SeqCst);
            anyhow::Ok(raw())
        };
        assert_eq!(*refresh(directory.path(), fetch).await, legacy);
        assert_eq!(calls.load(Ordering::SeqCst), 0, "失败后 5 分钟内不重复下载");
        // 模拟退避期已过。
        lock_state(&entry(directory.path())).attempted = None;
        let refreshed = refresh(directory.path(), fetch).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(refreshed["sample-model"]["output_cost_per_reasoning_token"].is_number());
        let file = saved(directory.path());
        assert_eq!(file["source"], SOURCE);
        assert_eq!(file["format"], FORMAT);
        assert_eq!(file["models"], *refreshed, "落盘的是精简表");
        assert!(!file.to_string().contains("discard"));

        // 当前格式但已满 24 小时：同样先返回旧表，并立即尝试下载。
        let expired = tempfile::tempdir().unwrap();
        write(
            expired.path(),
            json!({"source":SOURCE,"format":FORMAT,"fetchedAtMs":elves_core::now_ms()-TTL_MS,"models":legacy}),
        );
        assert_eq!(*refresh(expired.path(), fetch).await, *refreshed);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn concurrent_callers_share_one_download() {
        let directory = tempfile::tempdir().unwrap();
        let calls = AtomicUsize::new(0);
        let counted = &calls;
        let fetch = move || async move {
            counted.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(50)).await;
            anyhow::Ok(raw())
        };
        let (first, second) = tokio::join!(
            refresh(directory.path(), fetch),
            refresh(directory.path(), fetch)
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(first, second);
        assert!(saved(directory.path())["models"].is_object());
    }

    #[tokio::test]
    async fn snapshot_returns_at_once_and_loads_the_cache_in_the_background() {
        let directory = tempfile::tempdir().unwrap();
        let models = normalize(&raw()).unwrap();
        write(
            directory.path(),
            json!({"source":SOURCE,"format":FORMAT,"fetchedAtMs":elves_core::now_ms(),"models":models}),
        );
        assert!(snapshot(directory.path()).is_null(), "第一次统计不等待读盘");
        for _ in 0..200 {
            if !lock_state(&entry(directory.path())).background {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            !lock_state(&entry(directory.path())).background,
            "后台读盘应已结束"
        );
        assert_eq!(*snapshot(directory.path()), models);
    }

    #[test]
    fn insert_models_dev_context_tiers_cases() {
        let cases: &[(&str, Value, &str, bool, &[&str])] = &[
            ("no_tiers", json!({"input": 1}), "", false, &[]),
            (
                "skip_non_context_and_zero_size",
                json!({
                    "tiers": [
                        {"tier": {"type": "other", "size": 200_000}, "input": 2},
                        {"tier": {"type": "context", "size": 0}, "input": 3}
                    ]
                }),
                "",
                false,
                &[],
            ),
            (
                "base_context_suffix",
                json!({"tiers": [{"tier": {"type": "context", "size": 272_000}, "input": 4}]}),
                "",
                true,
                &["_above_272k_tokens"],
            ),
            (
                "mode_tier_combined_suffix",
                json!({"tiers": [{"tier": {"type": "context", "size": 1_000_000}, "input": 5}]}),
                "_priority",
                true,
                &["_above_1m_tokens_priority"],
            ),
        ];
        for (name, raw_cost, extra_suffix, expected_applied, expected_suffixes) in cases {
            let cost_obj = raw_cost.as_object().unwrap();
            let mut row = Map::new();
            let mut seen = Vec::new();
            let applied =
                insert_models_dev_context_tiers(&mut row, cost_obj, extra_suffix, |dst, obj, s| {
                    seen.push(s.to_owned());
                    if let Some(v) = obj.get("input") {
                        dst.insert(format!("input{s}"), v.clone());
                    }
                });
            assert_eq!(applied, *expected_applied, "{name}");
            let expected: Vec<String> = expected_suffixes.iter().map(|s| (*s).to_owned()).collect();
            assert_eq!(seen, expected, "{name}");
        }
    }
}
