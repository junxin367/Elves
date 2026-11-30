//! 公开模型价格表的唯一下载与缓存入口。
//!
//! 用户允许用第三方公开价格表（LiteLLM `model_prices_and_context_window.json`）估算金额：只下载公开规则，
//! 绝不上传日志、Token、消息、实例、账号或凭据；没有价格时照常统计 Token，金额显示为未知。
//!
//! 2026-11-29 架构检查：Claude 额度详情、Antigravity 额度详情和会话本轮费用原先各自下载这张表、各自在内存
//! 保留一份，并写同一个 `claude-public-model-prices.json`。前两处写精简表、会话费用写完整原表，谁最后写入
//! 谁决定文件格式；实测本机文件是精简表（约 1 MB、5,044 个型号），会话费用读到它时缺少推理 Token 单价和
//! 地域倍率。现在三处都经本模块读同一份精简表，字段取三处计价实际读取的并集（见 [`PRICE_FIELDS`]）。
//!
//! 刷新规则沿用原实现：表满 24 小时才重新下载；下载失败沿用旧表，最多每 5 分钟重试一次。
//! 额度详情只在用户展开弹层时计算，可以等待下载（[`load`]）；会话费用随统计响应返回，
//! 只读内存中的表，读盘和下载放到后台（[`snapshot`]）。

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use anyhow::Context;
use serde_json::{Map, Value};

pub(crate) const SOURCE: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
/// 当前格式仍沿用此缓存文件名；旧格式只由安装迁移转换。
const FILE: &str = "claude-public-model-prices.json";
/// 当前精简格式；正常读取不解析旧格式。
pub(crate) const FORMAT: u64 = 2;
const TTL_MS: u64 = crate::cache::PRICE_MAX_AGE_MS;
const RETRY: Duration = crate::cache::PRICE_RETRY;
const MAX_BYTES: usize = 16 * 1024 * 1024;
/// 文件时间允许比本机时钟超前的误差（与原实现相同）；超出时按已过期处理。
const CLOCK_SKEW_MS: u64 = 30_000;

/// 三处计价读取的字段前缀；数值有限且不小于 0 才保留。新增计价字段时同步此表，并核对
/// `session_metrics_cost.rs` 的 `part_rate` / `component_cost`、`claude_usage_stats.py` 的 `estimate_part`、
/// `antigravity/usage.rs` 的 `estimate_step_cost_usd`。
const PRICE_FIELDS: &[&str] = &[
    // 含长上下文 `_above_<n>_tokens` 与档位 `_priority` / `_flex` / `_batches` / `_ultrafast` 后缀。
    "input_cost_per_token",
    "output_cost_per_token",
    // 会话费用：推理 Token 单独计价（原 Claude、Antigravity 精简表没有保留）。
    "output_cost_per_reasoning_token",
    "cache_read_input_token_cost",
    // 含 1 小时缓存写入 `_above_1hr`。
    "cache_creation_input_token_cost",
    // 会话费用：地域倍率（原精简表没有保留）。
    "regional_processing_uplift_multiplier_",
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
    models: Arc<Value>,
}

impl State {
    fn due(&self, now: u64) -> bool {
        !self.loaded
            || (self.models.is_null() || now.saturating_sub(self.fetched_at) >= TTL_MS)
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

/// 额度详情使用：需要时就地读盘或下载（连接 3 秒、整体 6 秒超时），失败沿用旧表；没有可用表时为 Null。
pub(crate) async fn load(directory: &Path) -> Arc<Value> {
    refresh(directory, download).await
}

/// 会话费用使用：立即返回内存中的表，需要读盘或下载时在后台进行，本次统计不等待文件或网络。
pub(crate) fn snapshot(directory: &Path) -> Arc<Value> {
    let entry = entry(directory);
    let (models, spawn) = {
        let mut state = lock_state(&entry);
        let spawn = !state.background && state.due(crate::now_ms());
        if spawn {
            state.background = true;
        }
        (state.models.clone(), spawn)
    };
    if spawn {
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
    models
}

async fn refresh<F, Fut>(directory: &Path, fetch: F) -> Arc<Value>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = anyhow::Result<Value>>,
{
    let entry = entry(directory);
    {
        let state = lock_state(&entry);
        if !state.due(crate::now_ms()) {
            crate::cache::hit(crate::cache::Kind::PublicPrices);
            return state.models.clone();
        }
    }
    let _refresh = entry.refresh.lock().await;
    let path = directory.join(FILE);
    if !lock_state(&entry).loaded {
        let cached = read_cache(&path, crate::now_ms()).await;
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
        if !state.due(crate::now_ms()) {
            crate::cache::hit(crate::cache::Kind::PublicPrices);
            return state.models.clone();
        }
        state.attempted = Some(Instant::now());
    }
    crate::cache::load(crate::cache::Kind::PublicPrices);
    let Ok(models) = fetch()
        .await
        .and_then(|raw| normalize(&raw).context("公开模型价格表不含可用价格"))
    else {
        crate::cache::failed(crate::cache::Kind::PublicPrices);
        return lock_state(&entry).models.clone();
    };
    let fetched_at = crate::now_ms();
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

/// 读取当前格式缓存；时间超前过多时按过期处理，不改变真实采集时间。
async fn read_cache(path: &Path, now: u64) -> Option<(u64, Value)> {
    let metadata = tokio::fs::metadata(path).await.ok()?;
    if metadata.len() > MAX_BYTES as u64 {
        return None;
    }
    let value: Value = serde_json::from_slice(&tokio::fs::read(path).await.ok()?).ok()?;
    if value["source"] != SOURCE || value["format"] != FORMAT {
        return None;
    }
    // 当前缓存仅保留计价所需字段。
    let models = normalize(&value["models"])?;
    let fetched_at = value["fetchedAtMs"]
        .as_u64()
        .filter(|at| value["needsRefresh"] != true && *at <= now + CLOCK_SKEW_MS)
        .unwrap_or(0);
    Some((fetched_at, models))
}

/// 只保留数值价格规则，丢弃说明、能力等其他字段；负数、非有限数和过长的名称一律丢弃。
pub(crate) fn normalize(value: &Value) -> Option<Value> {
    let mut models = Map::new();
    for (name, row) in value.as_object()? {
        if name.len() > 256
            || (!row["input_cost_per_token"].is_number()
                && !row["output_cost_per_token"].is_number())
        {
            continue;
        }
        let Some(fields) = row.as_object() else {
            continue;
        };
        let mut prices = Map::new();
        for (key, value) in fields {
            if key.len() <= 160
                && PRICE_FIELDS.iter().any(|prefix| key.starts_with(prefix))
                && value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
            {
                prices.insert(key.clone(), value.clone());
            } else if key == "provider_specific_entry"
                && let Some(extra) = value.as_object()
            {
                // Fast 与地域倍率（Claude 额度详情、会话费用读取），只保留正数。
                let extra: Map<String, Value> = extra
                    .iter()
                    .filter(|(key, value)| {
                        key.len() <= 64 && value.as_f64().is_some_and(|n| n.is_finite() && n > 0.0)
                    })
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect();
                if !extra.is_empty() {
                    prices.insert(key.clone(), Value::Object(extra));
                }
            }
        }
        if !prices.is_empty() {
            models.insert(name.clone(), Value::Object(prices));
        }
    }
    (!models.is_empty()).then_some(Value::Object(models))
}

#[cfg(not(test))]
async fn download() -> anyhow::Result<Value> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(2))
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(6))
        .build()?;
    let mut response = client.get(SOURCE).send().await?.error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        anyhow::ensure!(bytes.len() + chunk.len() <= MAX_BYTES, "公开模型价格表过大");
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes)?)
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
            json!({"source":SOURCE,"format":FORMAT,"fetchedAtMs":crate::now_ms(),"models":models}),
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
        // 旧版本写的精简表：没有 format 标记，缺推理单价。
        let legacy = json!({"sample-model":{"input_cost_per_token":0.000001,"output_cost_per_token":0.000005}});
        write(
            directory.path(),
            json!({"source":SOURCE,"fetchedAtMs":crate::now_ms(),"models":legacy}),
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
        assert_eq!(file["format"], FORMAT);
        assert_eq!(file["models"], *refreshed, "落盘的是精简表");
        assert!(!file.to_string().contains("discard"));

        // 当前格式但已满 24 小时：同样先返回旧表，并立即尝试下载。
        let expired = tempfile::tempdir().unwrap();
        write(
            expired.path(),
            json!({"source":SOURCE,"format":FORMAT,"fetchedAtMs":crate::now_ms()-TTL_MS,"models":legacy}),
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
            json!({"source":SOURCE,"format":FORMAT,"fetchedAtMs":crate::now_ms(),"models":models}),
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
}
