//! 会话额度只持久保留各实例、当前已确认账号和模型分组的最后一对真实窗口。
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Instant,
};

const LIMIT: u64 = 256 * 1024;
const WINDOWS: [&str; 2] = ["fiveHour", "sevenDay"];

pub(crate) fn validate_storage(record: &Value) -> anyhow::Result<()> {
    anyhow::ensure!(
        serde_json::to_vec(record)?.len() as u64 <= LIMIT,
        "完整额度快照超过 256 KiB"
    );
    anyhow::ensure!(
        record["binding"].as_str().is_some_and(|s| !s.is_empty())
            && record["scope"].as_str().is_some_and(|s| !s.is_empty()),
        "额度快照缺少实例或账号范围"
    );
    let usage = &record["usage"];
    if usage.is_null() {
        return Ok(());
    }
    let valid_claude = |value: &Value| {
        value["observedAtMs"]
            .as_u64()
            .is_some_and(|at| at <= elves_core::now_ms() + 30_000 && pair(value, at))
    };
    let max_observed = elves_core::now_ms() + 30_000;
    anyhow::ensure!(
        match usage["source"].as_str() {
            Some("claude-native-usage") => valid_claude(usage),
            Some("antigravity-native-usage") => valid_antigravity_usage(usage, Some(max_observed)),
            _ => false,
        },
        "额度快照缺少同次完整窗口或来源无效，未丢弃旧记录"
    );
    Ok(())
}

pub(crate) fn complete(usage: &Value) -> bool {
    let max_observed = elves_core::now_ms() + 30_000;
    match usage["source"].as_str() {
        Some("claude-native-usage") => usage["observedAtMs"]
            .as_u64()
            .is_some_and(|at| pair(usage, at)),
        Some("antigravity-native-usage") => valid_antigravity_usage(usage, Some(max_observed)),
        _ => false,
    }
}

fn resolved_observed_at(group: &Value, usage: &Value) -> Option<u64> {
    match group.get("observedAtMs") {
        Some(v) if !v.is_null() => v.as_u64(),
        _ => usage["observedAtMs"].as_u64(),
    }
}

// 用户要求（AGY-019）：Antigravity 多模型分组独立结构校验：
// 允许闲置分组返回已跨过 resetsAt 的正时间戳（0 < resetsAt <= observedAtMs）及仅含单窗口的分组，
// 避免任一闲置分组跨重置点一票否决整包快照并锁死活跃分组刷新；同时与 merge/validate_storage 共享
// id 长度（<= 80）与观测时间上界（<= now + 30s）单一口径，严格拒绝空分组、空 id 与损坏字段。
fn valid_antigravity_group(group: &Value, at: u64) -> bool {
    if at == 0
        || !group.is_object()
        || !group["id"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.len() <= 80)
    {
        return false;
    }
    let mut valid_windows = 0usize;
    for k in WINDOWS {
        match group.get(k) {
            None | Some(Value::Null) => continue,
            Some(b) => {
                if !b.is_object() {
                    return false;
                }
                let used_ok = b
                    .get("usedPercentage")
                    .and_then(Value::as_f64)
                    .is_some_and(|n| n.is_finite() && (0.0..=100.0).contains(&n));
                let reset_ok = match b.get("resetsAt") {
                    None | Some(Value::Null) => true,
                    Some(raw) => reset(raw).is_some_and(|n| n > 0),
                };
                if !used_ok || !reset_ok {
                    return false;
                }
                valid_windows += 1;
            }
        }
    }
    valid_windows > 0
}

fn valid_antigravity_usage(usage: &Value, max_observed: Option<u64>) -> bool {
    let within_cap = |at: u64| max_observed.is_none_or(|cap| at <= cap);
    let top_ok = match usage.get("observedAtMs") {
        None | Some(Value::Null) => true,
        Some(v) => v.as_u64().is_some_and(|at| at > 0 && within_cap(at)),
    };
    top_ok
        && usage["groups"].as_array().is_some_and(|groups| {
            !groups.is_empty()
                && groups.iter().all(|group| {
                    resolved_observed_at(group, usage)
                        .is_some_and(|at| within_cap(at) && valid_antigravity_group(group, at))
                })
        })
}

pub(crate) fn binding(backend: &str, config: &impl Serialize) -> String {
    elves_core::sha256_hex(&json!([backend, config]).to_string())
}
fn reset(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return if n > 0 && n < 1_000_000_000_000 {
            n.checked_mul(1000)
        } else {
            Some(n)
        };
    }
    // 兼容原生 CLI 输出 JSON 浮点时间戳（如 1794618000.0 / 1794618000.5），与上下游解析口径保持一致。
    // 亚毫秒正浮点（如 0.0005）截断为 0 时视为无效而非已过期。
    if let Some(f) = v
        .as_f64()
        .filter(|n| n.is_finite() && *n > 0.0 && *n <= 9_007_199_254_740_991.0)
    {
        let ms = if f < 1_000_000_000_000.0 {
            f * 1000.0
        } else {
            f
        };
        if ms.is_finite() && ms <= 9_007_199_254_740_991.0 {
            let ms_i64 = ms as i64;
            if ms_i64 > 0 {
                return Some(ms_i64);
            }
        }
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(v.as_str()?)
        .ok()
        .map(|t| t.timestamp_millis())
}
fn pair(v: &Value, at: u64) -> bool {
    at > 0
        && WINDOWS.iter().all(|k| {
            let b = &v[*k];
            b["usedPercentage"]
                .as_f64()
                .is_some_and(|n| (0.0..=100.0).contains(&n))
                && (b["resetsAt"].is_null()
                    || reset(&b["resetsAt"]).is_some_and(|n| n > 0 && n as u64 > at))
        })
}
pub(crate) fn window_active(window: &Value, now: u64) -> bool {
    reset(&window["resetsAt"]).is_some_and(|t| t > now as i64)
}
// 只要 5h 或 7d 任一窗口尚未到重置时间即存在活跃窗口；
// 不能用 expired() 取反，否则 5h 过期而 7d 仍活跃时会误冻结 7d 本地消耗统计。
pub(crate) fn has_active_window(record: &Value, now: u64) -> bool {
    WINDOWS.iter().any(|k| window_active(&record[*k], now))
}
pub(crate) fn expired(record: &Value, now: u64) -> bool {
    WINDOWS
        .iter()
        .any(|k| reset(&record[*k]["resetsAt"]).is_some_and(|t| t <= now as i64))
}
pub(crate) fn historical(record: &Value, now: u64) -> bool {
    record["historical"] == true || expired(record, now)
}
fn for_each_usage_record<'a>(usage: &'a Value, mut f: impl FnMut(&'a Value)) {
    match usage["source"].as_str() {
        Some("claude-native-usage") => f(usage),
        Some("antigravity-native-usage") => {
            if let Some(groups) = usage["groups"].as_array() {
                for group in groups {
                    f(group);
                }
            }
        }
        _ => {}
    }
}
/// 判断完整额度快照（兼容 Claude 单层与 Antigravity 多分组）中是否存在任一已到达重置时间的窗口。
pub(crate) fn usage_has_expired_window(usage: &Value, now: u64) -> bool {
    let mut found = false;
    for_each_usage_record(usage, |record| {
        if !found && expired(record, now) {
            found = true;
        }
    });
    found
}
/// 判断完整额度快照中是否有任一 5h/7d 窗口在上次查询之后刚刚跨过重置时间，用于到期立即强制刷新。
/// AGY-019：以 `checked_wall_ms.max(observed_at)` 为基线，确保跨过 `resetsAt` 触发 1 次即时重探并推进观测时间后，
/// 即便上游闲置分组仍原样返回旧 `resetsAt <= observedAtMs`，也不会重入即时刷新循环。
pub(crate) fn usage_requires_immediate_reset_refresh(
    usage: &Value,
    elapsed: std::time::Duration,
    now: u64,
) -> bool {
    let elapsed_ms = elapsed.as_millis().min(u64::MAX as u128) as u64;
    let checked_wall_ms = now.saturating_sub(elapsed_ms);
    let mut crossed = false;
    for_each_usage_record(usage, |record| {
        if crossed {
            return;
        }
        let observed_at = resolved_observed_at(record, usage)
            .filter(|&at| at <= now)
            .unwrap_or(0);
        let baseline_ms = checked_wall_ms.max(observed_at);
        if WINDOWS.iter().any(|k| {
            reset(&record[*k]["resetsAt"])
                .is_some_and(|t| t > 0 && t as u64 <= now && t as u64 > baseline_ms)
        }) {
            crossed = true;
        }
    });
    crossed
}
fn expected_metrics_source(backend: &str, host_local: bool) -> &'static str {
    if backend == "antigravity-native-usage" {
        "antigravity-local-journal"
    } else if host_local {
        "claude-local-journal"
    } else {
        "claude-wsl-local-journal"
    }
}
fn subscription_tier_changed(old: &Value, new: &Value) -> bool {
    let clean = |v: &Value| {
        v["subscriptionType"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase)
    };
    matches!((clean(old), clean(new)), (Some(a), Some(b)) if a != b)
}
fn positive_forecast(used: f64, pct: f64) -> Option<f64> {
    if !(used.is_finite() && used > 0.0 && pct.is_finite() && pct > 0.0 && pct <= 100.0) {
        return None;
    }
    let total = used / (pct / 100.0);
    (total.is_finite() && total > 0.0 && total <= 9_007_199_254_740_991.0).then_some(total)
}
fn merge_forecast_field(out: &mut Value, field: &str, time: &str, value: Option<f64>, at: u64) {
    let Some(v) = value.filter(|n| n.is_finite() && *n > 0.0 && *n <= 9_007_199_254_740_991.0)
    else {
        return;
    };
    if at > 0
        && at <= elves_core::now_ms() + 30_000
        && (at > out[time].as_u64().unwrap_or(0) || out[field].is_null())
    {
        out[field] = json!(v);
        out[time] = json!(at);
        out["observedAtMs"] = json!(at.max(out["observedAtMs"].as_u64().unwrap_or(0)));
    }
}
// 用户要求窗口重置时间刷新后沿用上一周期的预估总额度先行展示，不必清空成空白或中间态；
// 仅保留同一实例、同一账号且同订阅等级的正数预估，0 消耗或 0% 比例不覆盖已有预估。
fn absorb_last_forecast(
    target: &mut Value,
    source: &Value,
    key: &str,
    backend: &str,
    host_local: bool,
) {
    let expected = expected_metrics_source(backend, host_local);
    let mut out = target[key]["lastForecast"].clone();
    if !out.is_object() || out["source"] != expected {
        out = json!({"source": expected});
    }
    let carried = &source[key]["lastForecast"];
    if carried.is_object() && carried["source"] == expected {
        for (field, time) in [
            ("costUsd", "costObservedAtMs"),
            ("tokens", "tokensObservedAtMs"),
        ] {
            let at = carried[time]
                .as_u64()
                .or_else(|| carried["observedAtMs"].as_u64())
                .unwrap_or(0);
            merge_forecast_field(&mut out, field, time, carried[field].as_f64(), at);
        }
    }
    let m = &source[key]["metrics"];
    if m.is_object() && m["source"] == expected {
        let fallback_pct = source[key]["usedPercentage"].as_f64();
        for (src_field, dst_field, time, basis) in [
            (
                "usedCostUsd",
                "costUsd",
                "costObservedAtMs",
                "costUsedPercentage",
            ),
            (
                "usedTokens",
                "tokens",
                "tokensObservedAtMs",
                "tokensUsedPercentage",
            ),
        ] {
            let at = m[time]
                .as_u64()
                .or_else(|| m["observedAtMs"].as_u64())
                .unwrap_or(0);
            let value = m[src_field]
                .as_f64()
                .zip(m[basis].as_f64().or(fallback_pct))
                .and_then(|(used, pct)| positive_forecast(used, pct));
            merge_forecast_field(&mut out, dst_field, time, value, at);
        }
    }
    if out["observedAtMs"].is_u64() {
        target[key]["lastForecast"] = out;
    }
}
fn update_last_forecast_from_self(target: &mut Value, key: &str, backend: &str, host_local: bool) {
    let snapshot = target.clone();
    absorb_last_forecast(target, &snapshot, key, backend, host_local);
}
fn merge_metrics(target: &mut Value, source: &Value, key: &str, backend: &str, host_local: bool) {
    let (a, b) = (&target[key], &source[key]);
    let Some(end) = reset(&a["resetsAt"]) else {
        return;
    };
    if reset(&b["resetsAt"]) != Some(end) {
        return;
    }
    let m = &b["metrics"];
    let expected = expected_metrics_source(backend, host_local);
    let start = end
        - if key == "fiveHour" {
            18_000_000
        } else {
            604_800_000
        };
    if m["source"] != expected || m["windowEndMs"] != end || m["windowStartMs"] != start {
        return;
    }
    let mut out = a["metrics"].clone();
    if !out.is_object() {
        out = json!({"source":expected,"windowEndMs":end,"windowStartMs":start});
    }
    for (field, time, basis) in [
        ("usedTokens", "tokensObservedAtMs", "tokensUsedPercentage"),
        ("usedCostUsd", "costObservedAtMs", "costUsedPercentage"),
    ] {
        let at = m[time]
            .as_u64()
            .or_else(|| m["observedAtMs"].as_u64())
            .unwrap_or(0);
        if at > 0
            && at <= elves_core::now_ms() + 30_000
            && (at > out[time].as_u64().unwrap_or(0) || out[field].is_null())
            && m[field].as_f64().is_some_and(|n| n.is_finite() && n >= 0.)
        {
            out[field] = m[field].clone();
            out[time] = json!(at);
            out[basis] = m[basis]
                .as_f64()
                .filter(|p| (0.0..=100.0).contains(p))
                .map_or_else(|| b["usedPercentage"].clone(), |p| json!(p));
            out["observedAtMs"] = json!(at.max(out["observedAtMs"].as_u64().unwrap_or(0)));
        }
    }
    if out["observedAtMs"].is_u64() {
        target[key]["metrics"] = out;
    }
}
fn merge_group(
    old: &Value,
    new: &Value,
    at: u64,
    source: &str,
    details: bool,
    carry_forecast: bool,
) -> Value {
    let host_local = new["hostLocal"] == true || old["hostLocal"] == true;
    // AGY-019：Antigravity 按分组独立结构校验保鲜更新，保留既有 lastForecast 跨周期继承且不为缺失窗口合成残缺对象；
    // Claude 继续保持原有双窗口 pair 强校验契约不变。
    let incoming_valid = if source == "antigravity-native-usage" {
        valid_antigravity_group(new, at)
    } else {
        pair(new, at)
    };
    let mut result = if details {
        old.clone()
    } else if incoming_valid && at >= old["observedAtMs"].as_u64().unwrap_or(0) {
        let mut v = new.clone();
        v["observedAtMs"] = json!(at);
        v["historical"] = json!(false);
        for key in WINDOWS {
            if let Some(obj) = v[key].as_object_mut() {
                obj.remove("metrics");
                obj.remove("lastForecast");
            }
            if v[key].is_object() {
                merge_metrics(&mut v, old, key, source, host_local);
                if carry_forecast {
                    absorb_last_forecast(&mut v, old, key, source, host_local);
                }
            }
        }
        v
    } else if old.is_object() {
        let mut v = old.clone();
        v["historical"] = json!(true);
        v
    } else {
        return Value::Null;
    };
    if result.is_object() {
        for key in WINDOWS {
            if result[key].is_object() {
                merge_metrics(&mut result, new, key, source, host_local);
                absorb_last_forecast(&mut result, new, key, source, host_local);
                update_last_forecast_from_self(&mut result, key, source, host_local);
            }
        }
    }
    result
}

fn merge(old: &Value, new: &Value, details: bool) -> Value {
    let source = new["source"]
        .as_str()
        .or_else(|| old["source"].as_str())
        .unwrap_or("");
    let max_observed = elves_core::now_ms() + 30_000;
    let at = new["observedAtMs"]
        .as_u64()
        .filter(|v| *v <= max_observed)
        .unwrap_or(0);
    let carry_forecast = details || !subscription_tier_changed(old, new);
    if source == "claude-native-usage" {
        return merge_group(old, new, at, source, details, carry_forecast);
    }
    if source != "antigravity-native-usage" {
        return Value::Null;
    }
    let items = |v: &Value| v["groups"].as_array().cloned().unwrap_or_default();
    let previous = items(old);
    let incoming = items(new);
    let mut ids = Vec::new();
    for g in incoming.iter().chain(&previous) {
        if let Some(id) = g["id"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 80)
            && !ids.contains(&id)
            && ids.len() < 32
        {
            ids.push(id);
        }
    }
    let groups: Vec<_> = ids
        .iter()
        .filter_map(|id| {
            let o = previous
                .iter()
                .find(|g| g["id"] == *id)
                .unwrap_or(&Value::Null);
            let n = incoming
                .iter()
                .find(|g| g["id"] == *id)
                .unwrap_or(&Value::Null);
            let group_at = resolved_observed_at(n, new)
                .filter(|v| *v <= max_observed)
                .unwrap_or(0);
            let v = merge_group(o, n, group_at, source, details, carry_forecast);
            v.is_object().then_some(v)
        })
        .collect();
    let Some(primary) = groups
        .iter()
        .find(|g| g["id"] == "gemini")
        .or_else(|| groups.first())
    else {
        return Value::Null;
    };
    let mut result = if new.is_object() && !details {
        new.clone()
    } else {
        old.clone()
    };
    for key in WINDOWS {
        if primary[key].is_object() {
            result[key] = primary[key].clone();
        } else if let Some(obj) = result.as_object_mut() {
            obj.remove(key);
        }
    }
    result["observedAtMs"] = json!(
        groups
            .iter()
            .filter_map(|g| g["observedAtMs"].as_u64())
            .max()
            .unwrap_or(0)
    );
    result["groups"] = json!(groups);
    result
}

struct Entry {
    scope: String,
    usage: Value,
    durable: bool,
    write_pending: bool,
    read_failed_at: Option<Instant>,
}
pub(crate) struct Snapshots {
    root: PathBuf,
    slots: Mutex<HashMap<String, Entry>>,
    errors: Mutex<HashMap<String, String>>,
}
/// 多账号隔离额度键：同一实例下每个已核对账号（`scope`）拥有独立的 `quota_observations` 记录，
/// 切换账号或切至 API 模式后不丢失原账号历史完整额度，切回原账号可立即按 `(binding, scope)` 恢复。
pub(crate) fn scoped_key(binding: &str, scope: &str) -> String {
    format!("{binding}::{scope}")
}

/// 校验 `Domain::Quota` 磁盘键与记录体是否严格匹配正式多账号隔离键 `binding::scope`。
pub(crate) fn record_key_matches(key: &str, record: &Value) -> bool {
    let Some(binding) = record["binding"].as_str().filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(scope) = record["scope"].as_str().filter(|s| !s.is_empty()) else {
        return false;
    };
    key == scoped_key(binding, scope)
}

impl Snapshots {
    pub(crate) fn new(root: &Path) -> Self {
        Self {
            root: root.into(),
            slots: Mutex::new(HashMap::new()),
            errors: Mutex::new(HashMap::new()),
        }
    }
    fn disk(&self, id: &str, scope: &str) -> anyhow::Result<Option<Value>> {
        if scope.is_empty() {
            return Ok(None);
        }
        let db = crate::storage::Database::open(&self.root)?;
        let Some(v) = db.record(crate::storage::Domain::Quota, &scoped_key(id, scope))? else {
            return Ok(None);
        };
        validate_storage(&v)?;
        // 用户要求保留原额度观测：损坏身份不能冒充换号并删除记录；
        // 只有完整有效且属于本实例和当前账号的记录才允许读取。
        anyhow::ensure!(
            v["binding"] == id && v["scope"] == scope,
            "额度快照绑定与记录身份不符，原记录未覆盖"
        );
        let mut usage = v["usage"].clone();
        if usage.is_null() {
            return Ok(None);
        }
        usage["historical"] = json!(true);
        if let Some(groups) = usage.get_mut("groups").and_then(Value::as_array_mut) {
            for group in groups {
                group["historical"] = json!(true);
            }
        }
        Ok(Some(usage))
    }
    pub(crate) fn error(&self, id: &str) -> Value {
        self.errors
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .map(|message| crate::cache::failure("storage_failed", message.clone()))
            .unwrap_or(Value::Null)
    }
    fn save(&self, id: &str, e: &mut Entry) {
        // 用户要求完整额度跨升级且跨多账号切换保留：这是业务观测记录，按 `(binding, scope)` 独立存盘，
        // 不进入普通缓存的容量/72 小时淘汰，也不会因换号或切 API 模式抹掉其他账号的历史快照。
        e.read_failed_at = None;
        if e.scope.is_empty() {
            return;
        }
        let key = scoped_key(id, &e.scope);
        let record = json!({"binding":id,"scope":e.scope,"usage":e.usage});
        let result = (|| -> anyhow::Result<()> {
            anyhow::ensure!(
                serde_json::to_vec(&record)?.len() as u64 <= LIMIT,
                "完整额度记录超过 256 KiB"
            );
            crate::storage::Database::open(&self.root)?.set_record(
                crate::storage::Domain::Quota,
                &key,
                (e.durable && e.usage.is_object()).then_some(record),
            )
        })();
        e.write_pending = result.is_err();
        let mut errors = self.errors.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(error) = result {
            errors.insert(id.into(), format!("完整额度记录保存失败：{error:#}"));
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "quota.snapshot_write_failed",
                json!({"error":format!("{error:#}")}),
            );
        } else {
            errors.remove(id);
        }
    }
    // 只由实例已核对的身份选择磁盘记录；无可核对账号时不跨进程恢复，也不从网页接收缓存路径或账号。
    pub(crate) fn bind(&self, id: &str, scope: &str, durable: bool) -> Value {
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = slots.get(id)
            && e.scope == scope
            && e.durable == durable
            && e.read_failed_at
                .is_none_or(|at| at.elapsed() < crate::cache::QUOTA_REFRESH)
        {
            return e.usage.clone();
        }
        // 读取失败的空值不是已确认的空记录；复用 60 秒退避后重读，不新增 CLI 查询或改变原采集时间。
        let loaded = if durable {
            self.disk(id, scope)
        } else {
            Ok(None)
        };
        let read_failed = loaded.is_err();
        let on_disk = loaded.unwrap_or_else(|error| {
            self.errors
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(
                    id.into(),
                    format!("完整额度记录读取失败，原记录未覆盖：{error:#}"),
                );
            None
        });
        if !read_failed {
            self.errors
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(id);
        }
        let e = Entry {
            scope: scope.into(),
            usage: on_disk.unwrap_or(Value::Null),
            durable,
            write_pending: false,
            read_failed_at: read_failed.then(Instant::now),
        };
        let result = e.usage.clone();
        slots.insert(id.into(), e);
        result
    }
    /// 切换至 API 模式或停用当前槽位时，仅释放该实例内存中的活跃额度槽，保留 SQLite 中各账号的历史完整快照。
    pub(crate) fn unbind_memory(&self, id: &str) {
        self.slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        self.errors
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }
    pub(crate) fn get(&self, id: &str, scope: &str) -> Value {
        self.slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .filter(|e| e.scope == scope)
            .map(|e| e.usage.clone())
            .unwrap_or(Value::Null)
    }
    pub(crate) fn matches(&self, id: &str, scope: &str) -> bool {
        self.slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .is_some_and(|e| e.scope == scope)
    }
    pub(crate) fn clear(&self, id: &str, scope: &str) {
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = slots.get_mut(id).filter(|e| e.scope == scope) {
            e.usage = Value::Null;
            if e.durable {
                self.save(id, e);
            }
        }
    }
    /// 显式清除指定实例与账号作用域的持久化额度快照（例如该账号显式退出或官方确认无额度），不影响同实例其他账号。
    pub(crate) fn clear_scope(&self, id: &str, scope: &str) {
        if scope.is_empty() {
            return;
        }
        {
            let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            if slots.get(id).is_some_and(|e| e.scope == scope) {
                slots.remove(id);
            }
        }
        if let Ok(db) = crate::storage::Database::open(&self.root) {
            let _ = db.set_record(crate::storage::Domain::Quota, &scoped_key(id, scope), None);
        }
    }
    // 身份改变后的迟到刷新和明细不能写入新账号；同一窗口的金额与 Token 可分别补齐。
    pub(crate) fn publish(&self, id: &str, scope: &str, new: &Value, details: bool) -> Value {
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let Some(e) = slots.get_mut(id).filter(|e| e.scope == scope) else {
            return Value::Null;
        };
        let next = merge(&e.usage, new, details);
        if next != e.usage {
            e.usage = next;
            e.write_pending = e.durable;
        }
        // 用户要求保留完整观测：磁盘恢复后，相同结果也要补存；补存不得改变采集时间或跨账号重试。
        // 读取失败不设 write_pending，不能把“读不到”的空值作为待写数据删除原记录。
        if e.write_pending {
            self.save(id, e);
        }
        e.usage.clone()
    }
    /// 只读读取本实例指定账号的持久化额度记录，不修改内存槽位或磁盘。
    #[cfg(test)]
    pub(crate) fn persisted_record_for_scope(&self, id: &str, scope: &str) -> Option<Value> {
        self.disk(id, scope).ok().flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_handoff_invalid_identity_does_not_delete_an_existing_quota_record() {
        let key = scoped_key("instance", "account");
        for corrupted in [
            json!({"binding":"another-instance","scope":"account","usage":null}),
            json!({"binding":"instance","scope":"","usage":null}),
            json!({"binding":"instance","usage":null}),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let database = crate::storage::Database::open(directory.path()).unwrap();
            database
                .set_record(crate::storage::Domain::Quota, &key, Some(corrupted.clone()))
                .unwrap();
            let store = Snapshots::new(directory.path());
            assert!(store.bind("instance", "account", true).is_null());
            assert_eq!(store.error("instance")["kind"], "storage_failed");
            assert_eq!(
                database
                    .record(crate::storage::Domain::Quota, &key)
                    .unwrap(),
                Some(corrupted)
            );
        }
    }

    #[test]
    fn boundary_failed_quota_write_can_retry_identical_data_without_changing_collection_time() {
        let directory = tempfile::tempdir().unwrap();
        let store = Snapshots::new(directory.path());
        store.bind("instance", "account", true);
        let record = json!({"source":"claude-native-usage","observedAtMs":elves_core::now_ms(),
            "fiveHour":{"usedPercentage":10,"resetsAt":null},
            "sevenDay":{"usedPercentage":20,"resetsAt":null}});
        let blocked = crate::storage::block_writes_for_tests(directory.path());
        let first = store.publish("instance", "account", &record, false);
        assert_eq!(store.error("instance")["kind"], "storage_failed");
        drop(blocked);
        assert_eq!(store.publish("instance", "account", &record, false), first);
        assert!(
            store.error("instance").is_null(),
            "内容相同也必须补存上次失败的记录"
        );
        let restored = Snapshots::new(directory.path()).bind("instance", "account", true);
        assert_eq!(restored["observedAtMs"], record["observedAtMs"]);
        assert_eq!(restored["fiveHour"], record["fiveHour"]);
    }

    #[test]
    fn boundary_quota_read_failure_never_turns_into_a_pending_empty_write() {
        let directory = tempfile::tempdir().unwrap();
        let database = crate::storage::Database::open(directory.path()).unwrap();
        let key = scoped_key("instance", "account");
        let broken = json!({"binding":"instance","scope":"account","usage":{
            "source":"claude-native-usage","observedAtMs":elves_core::now_ms(),
            "fiveHour":{"usedPercentage":10,"resetsAt":null}}});
        database
            .set_record(crate::storage::Domain::Quota, &key, Some(broken.clone()))
            .unwrap();
        let store = Snapshots::new(directory.path());
        assert!(store.bind("instance", "account", true).is_null());
        assert!(
            store
                .publish("instance", "account", &broken["usage"], false)
                .is_null()
        );
        assert_eq!(store.error("instance")["kind"], "storage_failed");
        assert_eq!(
            database
                .record(crate::storage::Domain::Quota, &key)
                .unwrap(),
            Some(broken.clone())
        );
        let mut restored = broken;
        restored["usage"]["sevenDay"] = json!({"usedPercentage":20,"resetsAt":null});
        database
            .set_record(crate::storage::Domain::Quota, &key, Some(restored.clone()))
            .unwrap();
        assert!(
            store.bind("instance", "account", true).is_null(),
            "失败后不能因轮询立即重读"
        );
        store
            .slots
            .lock()
            .unwrap()
            .get_mut("instance")
            .unwrap()
            .read_failed_at =
            Some(Instant::now() - crate::cache::QUOTA_REFRESH - std::time::Duration::from_secs(1));
        let loaded = store.bind("instance", "account", true);
        assert_eq!(loaded["observedAtMs"], restored["usage"]["observedAtMs"]);
        assert_eq!(loaded["sevenDay"], restored["usage"]["sevenDay"]);
        assert_eq!(loaded["historical"], true);
        assert!(store.error("instance").is_null());
    }

    #[test]
    fn quota_snapshot_survives_restart_without_mixing_periods_accounts_or_timestamps() {
        let dir = tempfile::tempdir().unwrap();
        let id = "wsl-one";
        let a = "user-one";
        let b = "user-two";
        let at = elves_core::now_ms() - 10 * 86_400_000;
        let end = at + 18_000_000;
        let record = json!({"source":"claude-native-usage","observedAtMs":at,
            "fiveHour":{"usedPercentage":10,"resetsAt":end},
            "sevenDay":{"usedPercentage":20,"resetsAt":at+604_800_000}});
        let half = json!({"source":"claude-native-usage","observedAtMs":at+500,
            "sevenDay":{"usedPercentage":70,"resetsAt":at+604_800_000}});
        let store = Snapshots::new(dir.path());
        assert!(store.bind(id, a, true).is_null());
        assert!(store.publish(id, a, &half, false).is_null());
        let full = store.publish(id, a, &record, false);
        assert_eq!(full["historical"], false);
        let mut details = record.clone();
        details["fiveHour"]["metrics"] = json!({"source":"claude-wsl-local-journal","observedAtMs":at,
            "windowStartMs":at,"windowEndMs":end,"usedTokens":0});
        store.publish(id, a, &details, true);
        let old = store.publish(id, a, &half, false);
        assert_eq!(old["observedAtMs"], at);
        assert_eq!(old["historical"], true);
        assert_eq!(old["sevenDay"]["usedPercentage"], 20);
        drop(store);
        let store = Snapshots::new(dir.path());
        let restored = store.bind(id, a, true);
        assert_eq!(restored, old);
        assert_eq!(restored["fiveHour"]["metrics"]["usedTokens"], 0);
        assert!(restored["fiveHour"]["metrics"]["usedCostUsd"].is_null());
        let mut next = record;
        next["observedAtMs"] = json!(end + 10);
        next["fiveHour"]["resetsAt"] = json!(end + 18_000_000);
        let next = store.publish(id, a, &next, false);
        assert_eq!(next["historical"], false);
        assert!(next["fiveHour"]["metrics"].is_null());
        assert!(
            store.bind(id, b, true).is_null(),
            "换到新账号 B 时绝不展示账号 A 的旧额度"
        );
        assert!(
            store.publish(id, a, &details, true).is_null(),
            "换号后的迟到结果不能写回"
        );
        // 用户要求支持多账号切换不丢失原账号数据：切回账号 A 仍可恢复 A 自己的历史完整额度，
        // 只有显式登出/清除账号 A（clear_scope）才从磁盘移除 A 的额度记录且不影响账号 B。
        let back_to_a = Snapshots::new(dir.path()).bind(id, a, true);
        assert_eq!(back_to_a["observedAtMs"], next["observedAtMs"]);
        assert_eq!(back_to_a["historical"], true);
        store.clear_scope(id, a);
        assert!(
            Snapshots::new(dir.path()).bind(id, a, true).is_null(),
            "显式清除账号 A 后磁盘不再恢复 A 的额度"
        );
    }

    #[test]
    fn quota_snapshot_agy_updates_valid_groups_independently_and_isolates_corrupted_groups() {
        let now = elves_core::now_ms();
        let payload = |at, groups: Value| json!({"source":"antigravity-native-usage","observedAtMs":at,"groups":groups});
        let group = |name: &str, n| {
            json!({"id":name,"fiveHour":{"usedPercentage":n,"resetsAt":null},
            "sevenDay":{"usedPercentage":0,"resetsAt":null}})
        };
        let initial = merge(
            &Value::Null,
            &payload(
                now - 200,
                json!([group("gemini", 10), group("thirdParty", 90)]),
            ),
            false,
        );
        // AGY-019：损坏分组（如 usedPercentage 越界）仍被独立拦截并保留旧值，不影响同包内合法分组刷新。
        let corrupted_later = merge(
            &initial,
            &payload(
                now - 100,
                json!([
                    {"id":"gemini","fiveHour":{"usedPercentage":-5.0,"resetsAt":null},"sevenDay":{"usedPercentage":42}},
                    group("thirdParty", 25)
                ]),
            ),
            false,
        );
        assert_eq!(corrupted_later["groups"][0]["observedAtMs"], now - 200);
        assert_eq!(corrupted_later["groups"][0]["historical"], true);
        assert_eq!(
            corrupted_later["groups"][0]["sevenDay"]["usedPercentage"],
            0
        );
        assert_eq!(corrupted_later["groups"][1]["observedAtMs"], now - 100);
        assert_eq!(corrupted_later["groups"][1]["historical"], false);
        assert_eq!(
            corrupted_later["groups"][1]["fiveHour"]["usedPercentage"],
            25
        );

        // AGY-019：合法单窗口分组与已跨过 resetsAt 的闲置分组均必须立即更新，不得被锁死在旧值。
        let valid_later = merge(
            &corrupted_later,
            &payload(
                now,
                json!([
                    {"id":"gemini","sevenDay":{"usedPercentage":42,"resetsAt":null}},
                    {"id":"thirdParty","fiveHour":{"usedPercentage":33,"resetsAt":now - 60_000},"sevenDay":{"usedPercentage":12,"resetsAt":now + 86_400_000}}
                ]),
            ),
            false,
        );
        assert_eq!(valid_later["groups"][0]["observedAtMs"], now);
        assert_eq!(valid_later["groups"][0]["historical"], false);
        assert_eq!(valid_later["groups"][0]["sevenDay"]["usedPercentage"], 42);
        assert_eq!(valid_later["groups"][1]["observedAtMs"], now);
        assert_eq!(valid_later["groups"][1]["historical"], false);
        assert_eq!(valid_later["groups"][1]["fiveHour"]["usedPercentage"], 33);
    }

    #[test]
    fn agy_019_antigravity_multi_group_validation_allows_expired_idle_and_single_window_groups_and_keeps_claude_strict()
     {
        let now = elves_core::now_ms();
        let valid_agy = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": now,
            "groups": [
                {
                    "id": "gemini",
                    "fiveHour": {"usedPercentage": 35.0, "resetsAt": now + 3 * 3600_000},
                    "sevenDay": {"usedPercentage": 20.0, "resetsAt": now + 5 * 86_400_000}
                },
                {
                    "id": "thirdParty",
                    "fiveHour": {"usedPercentage": 60.0, "resetsAt": now + 2 * 3600_000},
                    "sevenDay": {"usedPercentage": 45.0, "resetsAt": now + 4 * 86_400_000}
                },
                {
                    "id": "idle-single-window",
                    "fiveHour": {"usedPercentage": 0.0, "resetsAt": now - 10 * 60_000}
                }
            ]
        });
        assert!(
            complete(&valid_agy),
            "含已跨重置点闲置分组与单窗口分组的 AGY 多分组快照必须判为完整"
        );

        let dir = tempfile::tempdir().unwrap();
        let store = Snapshots::new(dir.path());
        assert!(store.bind("agy-inst", "scope-1", true).is_null());
        // 先写入一条含 lastForecast 的旧快照，验证按组合并保鲜同时保留跨周期预估且不给单窗口合成残缺窗口。
        let mut seed = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": now - 120_000,
            "groups": [
                {
                    "id": "gemini",
                    "fiveHour": {
                        "usedPercentage": 10.0,
                        "resetsAt": now + 3 * 3600_000,
                        "lastForecast": {
                            "source": "antigravity-local-journal",
                            "tokens": 10_000_000.0,
                            "observedAtMs": now - 120_000
                        }
                    },
                    "sevenDay": {"usedPercentage": 5.0, "resetsAt": now + 5 * 86_400_000}
                },
                {
                    "id": "idle-single-window",
                    "fiveHour": {"usedPercentage": 80.0, "resetsAt": now - 10 * 60_000},
                    "sevenDay": {
                        "usedPercentage": 50.0,
                        "resetsAt": now + 86_400_000,
                        "lastForecast": {
                            "source": "antigravity-local-journal",
                            "tokens": 20_000_000.0,
                            "observedAtMs": now - 120_000
                        }
                    }
                }
            ]
        });
        let _ = store.publish("agy-inst", "scope-1", &seed, false);
        seed["observedAtMs"] = json!(now);
        let published = store.publish("agy-inst", "scope-1", &valid_agy, false);
        assert_eq!(published["groups"].as_array().unwrap().len(), 3);
        assert_eq!(published["groups"][0]["fiveHour"]["usedPercentage"], 35.0);
        assert_eq!(
            published["groups"][0]["fiveHour"]["lastForecast"]["tokens"], 10_000_000.0,
            "活跃分组刷新时必须保留既有跨周期预估总额度"
        );
        assert_eq!(published["groups"][1]["fiveHour"]["usedPercentage"], 60.0);
        assert_eq!(published["groups"][2]["fiveHour"]["usedPercentage"], 0.0);
        assert!(
            published["groups"][2]
                .get("sevenDay")
                .is_none_or(Value::is_null),
            "单窗口分组缺失 sevenDay 时不得由 lastForecast 合成无 usedPercentage 的残缺窗口对象"
        );
        assert!(
            validate_storage(&json!({
                "binding": "agy-inst",
                "scope": "scope-1",
                "usage": valid_agy
            }))
            .is_ok(),
            "validate_storage 必须放行含已到期闲置分组与单窗口分组的合法 AGY 快照"
        );
        drop(store);
        let restarted = Snapshots::new(dir.path());
        let restored = restarted.bind("agy-inst", "scope-1", true);
        assert!(restarted.error("agy-inst").is_null());
        assert_eq!(restored["groups"].as_array().unwrap().len(), 3);
        assert_eq!(restored["groups"][0]["fiveHour"]["usedPercentage"], 35.0);
        assert_eq!(restored["groups"][1]["fiveHour"]["usedPercentage"], 60.0);
        assert_eq!(restored["groups"][2]["id"], "idle-single-window");

        // 损坏数据拒绝边界：空分组、空 id、无任何窗口、窗口非对象、百分比越界/缺失、resetsAt 为 0/负数/非法字符串。
        for broken in [
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"   ","fiveHour":{"usedPercentage":10.0,"resetsAt":null}}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini"}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":null,"sevenDay":null}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":"bad"}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":{"resetsAt":null}}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":{"usedPercentage":-0.1,"resetsAt":null}}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":{"usedPercentage":100.1,"resetsAt":null}}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":{"usedPercentage":10.0,"resetsAt":0}}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":{"usedPercentage":10.0,"resetsAt":-1000}}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":{"usedPercentage":10.0,"resetsAt":"1970-01-01T00:00:00Z"}}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":{"usedPercentage":10.0,"resetsAt":"not-a-date"}}]}),
            json!({"source":"antigravity-native-usage","observedAtMs":now,"groups":[{"id":"gemini","fiveHour":{"usedPercentage":10.0,"resetsAt":null},"sevenDay":{"usedPercentage":20.0,"resetsAt":"bad"}}]}),
        ] {
            assert!(
                !complete(&broken),
                "损坏 AGY 快照必须被 complete 拒绝: {broken}"
            );
            assert!(
                validate_storage(&json!({"binding":"agy-inst","scope":"scope-1","usage":broken}))
                    .is_err(),
                "损坏 AGY 快照必须被 validate_storage 拒绝: {broken}"
            );
        }

        // Claude 旧契约 100% 保持严格：双窗口缺一不可，且非空 resetsAt 必须严格 > observedAtMs。
        let claude_ok = json!({
            "source": "claude-native-usage",
            "observedAtMs": now,
            "fiveHour": {"usedPercentage": 10.0, "resetsAt": now + 3600_000},
            "sevenDay": {"usedPercentage": 20.0, "resetsAt": now + 86_400_000}
        });
        assert!(complete(&claude_ok));
        assert!(
            validate_storage(&json!({"binding":"claude-inst","scope":"s","usage":claude_ok}))
                .is_ok()
        );
        let claude_expired = json!({
            "source": "claude-native-usage",
            "observedAtMs": now,
            "fiveHour": {"usedPercentage": 10.0, "resetsAt": now - 1_000},
            "sevenDay": {"usedPercentage": 20.0, "resetsAt": now + 86_400_000}
        });
        assert!(
            !complete(&claude_expired),
            "Claude 旧规则不得放宽：resetsAt <= observedAtMs 必须仍判为不完整"
        );
        assert!(
            validate_storage(&json!({"binding":"claude-inst","scope":"s","usage":claude_expired}))
                .is_err()
        );
        let claude_single_window = json!({
            "source": "claude-native-usage",
            "observedAtMs": now,
            "fiveHour": {"usedPercentage": 10.0, "resetsAt": now + 3600_000}
        });
        assert!(
            !complete(&claude_single_window),
            "Claude 旧规则不得放宽：缺失 sevenDay 必须仍判为不完整"
        );
    }

    #[test]
    fn quota_snapshot_carries_last_forecast_across_reset_restart_and_clears_on_tier_or_account_change()
     {
        let dir = tempfile::tempdir().unwrap();
        let id = "wsl-forecast";
        let scope_a = "user-a";
        let scope_b = "user-b";
        let now = elves_core::now_ms();
        let end1 = now + 18_000_000;
        let week1 = now + 604_800_000;
        let store = Snapshots::new(dir.path());
        assert!(store.bind(id, scope_a, true).is_null());

        let mut cycle1 = json!({
            "source": "claude-native-usage",
            "subscriptionType": "pro",
            "observedAtMs": now - 60_000,
            "fiveHour": {"usedPercentage": 25.0, "resetsAt": end1},
            "sevenDay": {"usedPercentage": 10.0, "resetsAt": week1}
        });
        store.publish(id, scope_a, &cycle1, false);
        cycle1["fiveHour"]["metrics"] = json!({
            "source": "claude-wsl-local-journal",
            "observedAtMs": now - 50_000,
            "windowStartMs": end1 - 18_000_000,
            "windowEndMs": end1,
            "usedCostUsd": 5.0,
            "usedTokens": 1_000_000
        });
        let with_metrics = store.publish(id, scope_a, &cycle1, true);
        assert_eq!(with_metrics["fiveHour"]["lastForecast"]["costUsd"], 20.0);
        assert_eq!(
            with_metrics["fiveHour"]["lastForecast"]["tokens"],
            4_000_000.0
        );

        // 窗口重置时间刷新到下一周期：当前窗口 metrics 清空，但上一周期的 lastForecast 保留。
        let end2 = end1 + 18_000_000;
        let cycle2 = json!({
            "source": "claude-native-usage",
            "subscriptionType": "pro",
            "observedAtMs": now - 10_000,
            "fiveHour": {"usedPercentage": 0.0, "resetsAt": end2},
            "sevenDay": {"usedPercentage": 10.0, "resetsAt": week1}
        });
        let reset_snapshot = store.publish(id, scope_a, &cycle2, false);
        assert!(reset_snapshot["fiveHour"]["metrics"].is_null());
        assert_eq!(reset_snapshot["fiveHour"]["lastForecast"]["costUsd"], 20.0);
        assert_eq!(
            reset_snapshot["fiveHour"]["lastForecast"]["tokens"],
            4_000_000.0
        );

        // 新周期 0 消耗扫描不能覆盖或清空上一周期的预估总额度。
        let mut cycle2_zero = cycle2.clone();
        cycle2_zero["fiveHour"]["metrics"] = json!({
            "source": "claude-wsl-local-journal",
            "observedAtMs": now - 5_000,
            "windowStartMs": end2 - 18_000_000,
            "windowEndMs": end2,
            "usedCostUsd": 0.0,
            "usedTokens": 0
        });
        let after_zero = store.publish(id, scope_a, &cycle2_zero, true);
        assert_eq!(after_zero["fiveHour"]["metrics"]["usedTokens"], 0);
        assert_eq!(after_zero["fiveHour"]["lastForecast"]["costUsd"], 20.0);
        assert_eq!(
            after_zero["fiveHour"]["lastForecast"]["tokens"],
            4_000_000.0
        );

        // 重启后从 SQLite 恢复仍保留上一周期预估。
        drop(store);
        let store = Snapshots::new(dir.path());
        let restored = store.bind(id, scope_a, true);
        assert_eq!(restored["fiveHour"]["lastForecast"]["costUsd"], 20.0);
        assert_eq!(restored["fiveHour"]["lastForecast"]["tokens"], 4_000_000.0);

        // 新周期出现真实正消耗比例后更新为最新预估。
        let mut cycle2_active = json!({
            "source": "claude-native-usage",
            "subscriptionType": "pro",
            "observedAtMs": now - 2_000,
            "fiveHour": {"usedPercentage": 10.0, "resetsAt": end2},
            "sevenDay": {"usedPercentage": 10.0, "resetsAt": week1}
        });
        cycle2_active["fiveHour"]["metrics"] = json!({
            "source": "claude-wsl-local-journal",
            "observedAtMs": now - 1_000,
            "windowStartMs": end2 - 18_000_000,
            "windowEndMs": end2,
            "usedCostUsd": 2.5,
            "usedTokens": 500_000
        });
        let updated = store.publish(id, scope_a, &cycle2_active, false);
        assert_eq!(updated["fiveHour"]["lastForecast"]["costUsd"], 25.0);
        assert_eq!(updated["fiveHour"]["lastForecast"]["tokens"], 5_000_000.0);

        // 订阅等级变化时不沿用旧等级预估；换号时完全隔离。
        let upgraded = json!({
            "source": "claude-native-usage",
            "subscriptionType": "max",
            "observedAtMs": now,
            "fiveHour": {"usedPercentage": 0.0, "resetsAt": end2 + 18_000_000},
            "sevenDay": {"usedPercentage": 0.0, "resetsAt": week1}
        });
        let after_tier = store.publish(id, scope_a, &upgraded, false);
        assert!(after_tier["fiveHour"]["lastForecast"].is_null());
        assert!(store.bind(id, scope_b, true).is_null());
    }

    #[test]
    fn has_active_window_stays_true_when_five_hour_expired_or_historical_but_seven_day_active() {
        let now = elves_core::now_ms();
        let partial_expired = json!({
            "historical": true,
            "fiveHour": {"usedPercentage": 40.0, "resetsAt": now - 60_000},
            "sevenDay": {"usedPercentage": 20.0, "resetsAt": now + 86_400_000}
        });
        assert!(expired(&partial_expired, now));
        assert!(historical(&partial_expired, now));
        assert!(
            has_active_window(&partial_expired, now),
            "5h 已过期且 historical=true 时，只要 7d 仍未过重置时间即应判定存在活跃窗口"
        );
        assert!(!window_active(&partial_expired["fiveHour"], now));
        assert!(window_active(&partial_expired["sevenDay"], now));

        let all_expired = json!({
            "fiveHour": {"usedPercentage": 40.0, "resetsAt": now - 60_000},
            "sevenDay": {"usedPercentage": 20.0, "resetsAt": now}
        });
        assert!(!has_active_window(&all_expired, now));

        let unstarted = json!({
            "fiveHour": {"usedPercentage": 0.0, "resetsAt": null},
            "sevenDay": {"usedPercentage": 0.0, "resetsAt": null}
        });
        assert!(!has_active_window(&unstarted, now));
    }

    #[test]
    fn reset_parses_floating_point_unix_seconds_and_keeps_active_window() {
        let future_sec = (elves_core::now_ms() / 1000) as f64 + 3600.5;
        let past_sec = (elves_core::now_ms() / 1000) as f64 - 120.25;
        let usage = json!({
            "fiveHour": {"usedPercentage": 15.0, "resetsAt": future_sec},
            "sevenDay": {"usedPercentage": 5.0, "resetsAt": past_sec}
        });
        let parsed = reset(&usage["fiveHour"]["resetsAt"]).expect("浮点 Unix 秒应可解析");
        assert!((parsed as f64 - (future_sec * 1000.0).round()).abs() <= 1.0);
        assert!(window_active(&usage["fiveHour"], elves_core::now_ms()));
        assert!(!window_active(&usage["sevenDay"], elves_core::now_ms()));
        assert!(has_active_window(&usage, elves_core::now_ms()));
    }

    #[test]
    fn usage_reset_refresh_triggers_immediately_when_crossing_reset_for_five_hour_and_seven_day() {
        let now = elves_core::now_ms();
        let claude_crossed = json!({
            "source": "claude-native-usage",
            "fiveHour": {"usedPercentage": 100.0, "resetsAt": now - 1_000},
            "sevenDay": {"usedPercentage": 20.0, "resetsAt": now + 86_400_000}
        });
        assert!(usage_has_expired_window(&claude_crossed, now));
        assert!(
            usage_requires_immediate_reset_refresh(
                &claude_crossed,
                std::time::Duration::from_secs(20),
                now
            ),
            "5h 窗口在上次查询（20s 前）后刚跨过重置时间，应立即强制刷新"
        );
        assert!(
            !usage_requires_immediate_reset_refresh(
                &claude_crossed,
                std::time::Duration::from_millis(500),
                now
            ),
            "上次查询时 5h 已过期（0.5s 前）不应再触发零延迟强制刷新，应交由 15s 短重试"
        );

        let agy_crossed_7d = json!({
            "source": "antigravity-native-usage",
            "groups": [
                {
                    "id": "gemini",
                    "fiveHour": {"usedPercentage": 0.0, "resetsAt": now + 3 * 3600_000},
                    "sevenDay": {"usedPercentage": 100.0, "resetsAt": now - 2_000}
                },
                {
                    "id": "thirdParty",
                    "fiveHour": {"usedPercentage": 10.0, "resetsAt": now + 3600_000},
                    "sevenDay": {"usedPercentage": 20.0, "resetsAt": now + 86_400_000}
                }
            ]
        });
        assert!(usage_has_expired_window(&agy_crossed_7d, now));
        assert!(
            usage_requires_immediate_reset_refresh(
                &agy_crossed_7d,
                std::time::Duration::from_secs(10),
                now
            ),
            "AGY 任一分组的 7d 窗口刚跨过重置时间，应立即强制刷新"
        );
        assert!(
            !usage_requires_immediate_reset_refresh(
                &agy_crossed_7d,
                std::time::Duration::from_secs(1),
                now
            ),
            "上次查询时 7d 已过期，应回落正常缓存周期避免死循环"
        );

        // AGY-019：刷新完成后 observedAtMs >= t_reset，即使因时钟微抖 elapsed 略大，
        // 上游闲置分组仍原样返回旧 resetsAt == t_reset 时绝不重入即时刷新。
        let t_reset = now - 5_000;
        let agy_after_refresh = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": t_reset + 200,
            "groups": [{
                "id": "idle-group",
                "fiveHour": {"usedPercentage": 0.0, "resetsAt": t_reset}
            }]
        });
        assert!(
            !usage_requires_immediate_reset_refresh(
                &agy_after_refresh,
                std::time::Duration::from_secs(6),
                now
            ),
            "observedAtMs 已越过 resetsAt 后，闲置分组原样返回旧 resetsAt 绝不得再次触发即时刷新"
        );
    }

    #[test]
    fn agy_019_complete_validate_storage_and_merge_share_consistent_observed_at_and_id_bounds() {
        let now = elves_core::now_ms();
        // 1) 顶层缺 observedAtMs、仅分组级带合法 observedAtMs：complete / validate_storage / merge 三处一致通过。
        let per_group_ts = json!({
            "source": "antigravity-native-usage",
            "groups": [{
                "id": "gemini",
                "observedAtMs": now,
                "fiveHour": {"usedPercentage": 18.0, "resetsAt": now + 3_600_000}
            }]
        });
        assert!(complete(&per_group_ts));
        assert!(
            validate_storage(&json!({"binding": "b1", "scope": "s1", "usage": per_group_ts}))
                .is_ok()
        );
        let merged = merge(&Value::Null, &per_group_ts, false);
        assert!(
            merged.is_object(),
            "仅分组级带 observedAtMs 的合法 AGY 快照在 merge 中不得静默丢弃"
        );
        assert_eq!(merged["observedAtMs"], now);
        assert_eq!(merged["groups"][0]["fiveHour"]["usedPercentage"], 18.0);

        // 2) 观测时间超前 > 30s 与 id > 80 字节：complete / validate_storage / merge 三处一致拒绝。
        let future_ts = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": now + 120_000,
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 10.0, "resetsAt": now + 3_600_000}
            }]
        });
        assert!(!complete(&future_ts));
        assert!(
            validate_storage(&json!({"binding": "b1", "scope": "s1", "usage": future_ts})).is_err()
        );
        assert!(merge(&Value::Null, &future_ts, false).is_null());

        let overlong_id = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": now,
            "groups": [{
                "id": "g".repeat(81),
                "fiveHour": {"usedPercentage": 10.0, "resetsAt": now + 3_600_000}
            }]
        });
        assert!(!complete(&overlong_id));
        assert!(
            validate_storage(&json!({"binding": "b1", "scope": "s1", "usage": overlong_id}))
                .is_err()
        );
        assert!(merge(&Value::Null, &overlong_id, false).is_null());
    }
}
