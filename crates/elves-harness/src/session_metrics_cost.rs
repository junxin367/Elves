//! 本轮 Token 明细与公开价格估算；不访问账号、凭据或官方账单。
use std::path::Path;

use elves_protocol_types::{MetricsMapMut, MetricsMut, MetricsRef};
use serde_json::{Value, json};

mod book;
pub(crate) use book::SessionBill;

const SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub(super) const MAX_PARTS: usize = 2048;
const FIELDS: [(&str, &str); 6] = [
    ("inputTokens", "input"),
    ("outputTokens", "output"),
    ("cachedInputTokens", "cacheRead"),
    ("cacheWrite5mTokens", "cacheWrite5m"),
    ("cacheWrite1hTokens", "cacheWrite1h"),
    ("cacheWriteTokens", "cacheWrite"),
];

fn count(value: &Value) -> Option<u64> {
    value.as_u64().filter(|value| *value <= SAFE_INTEGER)
}

pub(super) fn responses_part(model: &str, usage: &Value, camel: bool, tier: &Value) -> Value {
    let (input_key, output_key, cache_key) = if camel {
        ("inputTokens", "outputTokens", "cachedInputTokens")
    } else {
        ("input_tokens", "output_tokens", "cached_input_tokens")
    };
    let input = count(&usage[input_key]);
    let cached = count(&usage[cache_key]);
    let valid_cached = cached.filter(|cached| input.is_some_and(|input| *cached <= input));
    // 用户要求输入和缓存分行且不重复记账；缺缓存明细时不能把总输入冒充未缓存输入。
    json!({"model":model,"inputTokens":input.zip(valid_cached).and_then(|(input,cached)|input.checked_sub(cached)),
        "outputTokens":count(&usage[output_key]),"cachedInputTokens":valid_cached,
        "cacheWrite5mTokens":0,"cacheWrite1hTokens":0,"cacheWriteTokens":0,
        "contextTokens":input,"serviceTier":tier,
        "reasoningTokens":count(&usage[if camel {"reasoningOutputTokens"} else {"reasoning_output_tokens"}])})
}

pub(super) fn claude_parts(message: &Value) -> Value {
    let usage = &message["usage"];
    let raw: Vec<_> = usage["iterations"]
        .as_array()
        .filter(|items| !items.is_empty())
        .map(|items| items.iter().collect())
        .unwrap_or_else(|| vec![usage]);
    if raw.len() > MAX_PARTS {
        return Value::Null;
    }
    let mut parts = Vec::new();
    for part in raw {
        if part["type"].as_str().is_some_and(|kind| {
            !matches!(
                kind,
                "message" | "fallback_message" | "compaction" | "advisor_message"
            )
        }) {
            continue;
        }
        let is_compaction = part["type"].as_str() == Some("compaction");
        let input = count(&part["input_tokens"]);
        let output = count(&part["output_tokens"]);
        // 与 session_metrics::observe_claude 保持双向一致：
        // - compaction 迭代协议允许省略/置空 0 值缓存读写字段，按 0 计价；
        // - 普通消息省略/null 的 cache_read_input_tokens 保持未知（None），不伪造确定 0 影响长上下文阶梯与计费；
        // - 未发生缓存写入时 Anthropic 常省略/置空 cache_creation_input_tokens，按 0 处理。
        let read = match part.get("cache_read_input_tokens") {
            None | Some(Value::Null) if is_compaction => Some(0),
            None | Some(Value::Null) => None,
            Some(value) => count(value),
        };
        let created = match part.get("cache_creation_input_tokens") {
            None | Some(Value::Null) => Some(0),
            Some(value) => count(value),
        };
        let creation = &part["cache_creation"];
        let five = count(&creation["ephemeral_5m_input_tokens"]);
        let hour = count(&creation["ephemeral_1h_input_tokens"]);
        let (five, hour, unknown) = match (created, five, hour) {
            (Some(0), None | Some(0), None | Some(0)) => (Some(0), Some(0), Some(0)),
            (Some(total), Some(five), Some(hour)) if five.checked_add(hour) == Some(total) => {
                (Some(five), Some(hour), Some(0))
            }
            (Some(total), Some(five), None) if five == total => (Some(five), Some(0), Some(0)),
            (Some(total), None, Some(hour)) if hour == total => (Some(0), Some(hour), Some(0)),
            // 详情只显示一次写入总量。原生给了总量但 TTL 缺失、不齐或矛盾时仍可展示数量，未知档不计价。
            (Some(total), _, _) if total > 0 => (Some(0), Some(0), Some(total)),
            _ => (None, None, None),
        };
        let context = input
            .zip(read)
            .zip(created)
            .and_then(|((input, read), created)| input.checked_add(read)?.checked_add(created))
            .filter(|total| *total <= SAFE_INTEGER);
        parts.push(json!({"model":part["model"].as_str().or_else(||message["model"].as_str()).unwrap_or(""),
            "inputTokens":input,"outputTokens":output,"cachedInputTokens":read,
            "cacheWrite5mTokens":five,"cacheWrite1hTokens":hour,"cacheWriteTokens":unknown,
            "contextTokens":context,
            "serviceTier":part.get("service_tier").or_else(||usage.get("service_tier")),
            "speed":part.get("speed").or_else(||usage.get("speed")),
            "inferenceGeo":part.get("inference_geo").or_else(||usage.get("inference_geo"))}));
    }
    json!(parts)
}

pub(super) fn merge_claude_parts(previous: &Value, mut next: Value) -> Value {
    let Some(old) = previous.as_array() else {
        return next;
    };
    let Some(parts) = next.as_array_mut() else {
        return previous.clone();
    };
    if old.len() != parts.len() {
        return next;
    }
    for (old, part) in old.iter().zip(parts) {
        if old["model"] != part["model"] {
            return Value::Null;
        }
        // 写入三档是同一次调用的互斥分解；逐档取最大值会把先报的未知时长和后来补齐的 5m/1h 算两遍。
        let write_keys = [
            "cacheWrite5mTokens",
            "cacheWrite1hTokens",
            "cacheWriteTokens",
        ];
        let write_total = |value: &Value| {
            write_keys
                .iter()
                .try_fold(0_u64, |sum, k| sum.checked_add(count(&value[*k])?))
        };
        if let Some(old_total) = write_total(old)
            && write_total(part).is_none_or(|new| {
                new < old_total
                    || new == old_total
                        && count(&old["cacheWriteTokens"]) < count(&part["cacheWriteTokens"])
            })
        {
            for key in write_keys {
                part[key] = old[key].clone();
            }
        }
        // Claude 同一请求可先报告输入、后报告输出；分段快照按分项接替，不丢失已确认的输入或重复算一步。
        for (field, _) in FIELDS {
            if write_keys.contains(&field) {
                continue;
            }
            if let Some(value) = count(&old[field]) {
                part[field] = json!(count(&part[field]).map_or(value, |next| next.max(value)));
            }
        }
        let context = [
            "inputTokens",
            "cachedInputTokens",
            "cacheWrite5mTokens",
            "cacheWrite1hTokens",
            "cacheWriteTokens",
        ]
        .iter()
        .try_fold(0_u64, |sum, key| sum.checked_add(count(&part[*key])?))
        .filter(|sum| *sum <= SAFE_INTEGER);
        part["contextTokens"] = json!(context);
        for field in ["serviceTier", "speed", "inferenceGeo"] {
            if part[field].is_null() {
                part[field] = old[field].clone();
            }
        }
    }
    next
}

pub(super) fn attach(metrics: &mut Value, parts: Value, complete: bool) {
    let mut metrics_mut = MetricsMut::new(metrics);
    metrics_mut.set_billing_parts(parts);
    metrics_mut.set_billing_complete(complete);
}

/// 附加整会话累计计费明细；由 `with_prices` 统一核算为 `billing.sessionTotalCostUsd` 并清除临时字段。
pub(super) fn attach_session(metrics: &mut Value, parts: Value, complete: bool) {
    if let Some(obj) = metrics.as_object_mut() {
        let mut map_mut = MetricsMapMut::new(obj);
        map_mut.take_session_fee_book();
        map_mut.set_session_billing_parts(parts);
        map_mut.set_session_billing_complete(complete);
    }
}

pub(super) fn parts_total(parts: &Value) -> Option<u64> {
    parts.as_array()?.iter().try_fold(0_u64, |total, part| {
        FIELDS.iter().try_fold(total, |total, (field, _)| {
            total
                .checked_add(count(&part[*field])?)
                .filter(|total| *total <= SAFE_INTEGER)
        })
    })
}

/// Antigravity 会话统计的来源标记，由 antigravity/projection.rs 的 `compute_session_metrics` 写入，
/// 前端 features/composer/metrics.js 也按它识别；修改时须同步这两处。
const ANTIGRAVITY_SOURCE: &str = "antigravity-acp";

fn antigravity_metrics(metrics: &Value) -> bool {
    metrics["source"] == ANTIGRAVITY_SOURCE
}

fn model_price<'a>(models: &'a Value, model: &str, antigravity: bool) -> Option<&'a Value> {
    // 统一复用 public_prices::lookup（精确匹配优先，再兼容变体与跨源版本写法，不猜新型号）。
    // 用户要求（2026-12-03）：Antigravity 会话的调用型号可能带子代理服务标签（如 `gemini-4-hydrogen-tiered`），
    // 改用 lookup_antigravity 按基础型号计价；在会话层按来源判断，已保存的旧计费明细无需迁移即可补算。
    if antigravity {
        crate::public_prices::lookup_antigravity(models, model)
    } else {
        crate::public_prices::lookup(models, model)
    }
}

fn finite(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .filter(|value| value.is_finite() && *value >= 0.0)
}

/// 从价格表行对象解析命中的最高长上下文阶梯后缀（形如 `_above_200k_tokens`；未命中返回空串）。
/// `tier` 为空串时仅匹配无档位后缀的字段；非空时同时接受无档位后缀与等于 `tier` 的档位字段。
pub(crate) fn resolve_long_context_threshold_suffix(
    object: &serde_json::Map<String, Value>,
    context_tokens: f64,
    tier: &str,
) -> String {
    let mut threshold = (0_f64, String::new());
    for field in object.keys() {
        let Some(suffix) = field.strip_prefix("input_cost_per_token_above_") else {
            continue;
        };
        let Some((size, rest)) = suffix.split_once("_tokens") else {
            continue;
        };
        if !rest.is_empty() && rest != tier {
            continue;
        }
        let (digits, multiplier) = if let Some(n) = size.strip_suffix('k') {
            (n, 1_000.0)
        } else if let Some(n) = size.strip_suffix('m') {
            (n, 1_000_000.0)
        } else {
            (size, 1.0)
        };
        let Ok(limit) = digits.parse::<f64>() else {
            continue;
        };
        let limit = limit * multiplier;
        if limit.is_finite() && limit > threshold.0 && context_tokens > limit {
            threshold = (limit, format!("_above_{size}_tokens"));
        }
    }
    threshold.1
}

fn part_rate(row: &Value, part: &Value, key: &str) -> Option<f64> {
    let tier = match part["serviceTier"].as_str() {
        None if part["serviceTier"].is_null() => "",
        Some("standard" | "default" | "auto") => "",
        // 与 public_prices.rs 保持一致：Codex Fast 档位可能携带 "priority" 或 "fast"，统一查 `_priority` 价目。
        Some("priority" | "fast") => "_priority",
        Some("flex") => "_flex",
        Some("batch") => "_batches",
        Some("ultrafast") => "_ultrafast",
        _ => return None,
    };
    let object = row.as_object()?;
    // 用户要求（2026-12-09）：阶梯价模型在缺少单次上下文长度（如跨多步的 ACP prompt 汇总）时，
    // 不因无法精确判定长上下文阶梯就把本轮或累计金额置空为“—”，统一回退按基础档（未超阈值普通价）估算；
    // 已有真实单次 contextTokens 时仍按对应阶梯阈值精确计价（与 antigravity/transcript_metrics.rs、projection.rs 联动）。
    let threshold_suffix = count(&part["contextTokens"])
        .map(|context| resolve_long_context_threshold_suffix(object, context as f64, tier))
        .unwrap_or_default();
    let mut price = finite(&row[format!("{key}{threshold_suffix}{tier}")])
        .or_else(|| finite(&row[format!("{key}{tier}{threshold_suffix}")]))
        .or_else(|| finite(&row[format!("{key}{tier}")]))?;
    // Fast、优先档位与地域价格只使用价格表中明确的规则，不套固定倍数或回退到普通档位。
    if part["speed"] == "fast" && tier.is_empty() {
        price *= finite(&row["provider_specific_entry"]["fast"]).filter(|n| *n > 0.0)?;
    } else if !part["speed"].is_null() && part["speed"] != "standard" && part["speed"] != "fast" {
        return None;
    }
    if !part["inferenceGeo"].is_null() && !part["inferenceGeo"].is_string() {
        return None;
    }
    if let Some(geo) = part["inferenceGeo"]
        .as_str()
        .filter(|geo| !matches!(*geo, "" | "global"))
    {
        price *= finite(&row[format!("regional_processing_uplift_multiplier_{geo}")])
            .or_else(|| finite(&row["provider_specific_entry"][geo]))
            .filter(|n| *n > 0.0)?;
    }
    price.is_finite().then_some(price)
}

fn component_cost(
    models: &Value,
    part: &Value,
    field: &str,
    kind: &str,
    antigravity: bool,
) -> Option<f64> {
    let tokens = count(&part[field])?;
    if tokens == 0 {
        return Some(0.0);
    }
    let row = model_price(models, part["model"].as_str().unwrap_or(""), antigravity)?;
    let key = match kind {
        "input" => "input_cost_per_token",
        "output" => "output_cost_per_token",
        "cacheRead" => "cache_read_input_token_cost",
        "cacheWrite5m" => "cache_creation_input_token_cost",
        "cacheWrite1h" => "cache_creation_input_token_cost_above_1hr",
        // 原生未报告写入 TTL 时只展示 Token，不能猜成 5m 或 1h 费用。
        _ => return None,
    };
    let cost = if kind == "output" && row.get("output_cost_per_reasoning_token").is_some() {
        let output_rate = part_rate(row, part, key)?;
        let reasoning_rate = part_rate(row, part, "output_cost_per_reasoning_token")?;
        // 许多模型（如 Gemini 4 Neon / Gemini 3 系列）在 LiteLLM 中同时标注了同价的
        // output_cost_per_token 与 output_cost_per_reasoning_token；两者单价一致时总输出费精确等于
        // tokens * output_rate，不因上游未拆分 reasoningTokens 而把输出与合计判为未知。
        if (output_rate - reasoning_rate).abs() <= 1e-15 {
            tokens as f64 * output_rate
        } else {
            let reasoning = count(&part["reasoningTokens"]).filter(|count| *count <= tokens)?;
            (tokens - reasoning) as f64 * output_rate + reasoning as f64 * reasoning_rate
        }
    } else {
        tokens as f64 * part_rate(row, part, key)?
    };
    (cost.is_finite() && cost >= 0.0).then_some(cost)
}

fn parts_cost_usd(prices: &Value, parts: &[Value], antigravity: bool) -> Option<f64> {
    let mut total_cost = 0.0;
    for (field, kind) in FIELDS {
        for part in parts {
            let value = component_cost(prices, part, field, kind, antigravity)?;
            total_cost += value;
            if !total_cost.is_finite() || total_cost < 0.0 {
                return None;
            }
        }
    }
    Some(total_cost)
}

pub(super) fn with_prices(mut metrics: Value, prices: &Value) -> Value {
    let antigravity = antigravity_metrics(&metrics);
    let (raw, complete, session_raw, book, session_complete) = {
        let Some(object) = metrics.as_object_mut() else {
            return metrics;
        };
        let mut map_mut = MetricsMapMut::new(object);
        let raw = map_mut.take_billing_parts().unwrap_or(Value::Null);
        let complete = map_mut.take_billing_complete() != Some(json!(false));
        let session_raw = map_mut.take_session_billing_parts().unwrap_or(Value::Null);
        let book = map_mut.take_session_fee_book();
        // 须显式声明 _sessionBillingComplete == true 才允许核算整会话费用，避免未调用 attach_session 的空快照意外放行 0 费用。
        let session_complete = map_mut.take_session_billing_complete() == Some(json!(true));
        (raw, complete, session_raw, book, session_complete)
    };
    let parts = raw
        .as_array()
        .filter(|parts| !parts.is_empty() && parts.len() <= MAX_PARTS);
    let mut models = Vec::new();
    let mut rows = Vec::new();
    let mut total_cost = Some(0.0);
    if let Some(parts) = parts.filter(|_| complete) {
        for part in parts {
            if let Some(model) = part["model"]
                .as_str()
                .filter(|model| !model.is_empty() && model.len() <= 256)
                && !models.contains(&model)
            {
                models.push(model);
            }
        }
        for (field, kind) in FIELDS {
            let tokens = parts.iter().try_fold(0_u64, |sum, part| {
                sum.checked_add(count(&part[field])?)
                    .filter(|sum| *sum <= SAFE_INTEGER)
            });
            let cost = parts.iter().try_fold(0.0, |sum, part| {
                let value = sum + component_cost(prices, part, field, kind, antigravity)?;
                value.is_finite().then_some(value)
            });
            total_cost = total_cost.zip(cost).map(|(total, cost)| total + cost);
            // 保留输入/输出的真实零；未发生缓存时省略缓存行，未知量不伪造为零。
            if let Some(tokens) =
                tokens.filter(|tokens| *tokens > 0 || matches!(kind, "input" | "output"))
            {
                rows.push(json!({"kind":kind,"tokens":tokens,"costUsd":cost}));
            }
        }
        if !parts_total(&raw)
            .zip(count(&metrics["turnTokens"]))
            .is_some_and(|(parts, total)| parts == total)
        {
            total_cost = None;
        }
    } else {
        // 旧快照只有汇总数据时仍显示已知明细，但不借当前选择模型为历史费用补价。
        let input = count(&metrics["inputTokens"]);
        let cached = count(&metrics["cachedInputTokens"]);
        // Claude 总输入还包含缓存写入；旧汇总没有写入明细时，不能只减缓存读取后称为普通输入。
        let uncached = (metrics["source"] != "claude-native")
            .then(|| {
                input
                    .zip(cached)
                    .and_then(|(input, cached)| input.checked_sub(cached))
            })
            .flatten();
        for (kind, tokens) in [
            ("input", uncached),
            ("output", count(&metrics["outputTokens"])),
            ("cacheRead", cached),
        ] {
            if let Some(tokens) = tokens.filter(|tokens| *tokens > 0 || kind != "cacheRead") {
                rows.push(json!({"kind":kind,"tokens":tokens,"costUsd":null}));
            }
        }
        total_cost = None;
    }
    // 整会话累计费用须同时满足：整会话总量完整已知、未超明细上限、明细 Token 之和与 totalTokens 严格相等且每步单价已知；
    // 任一历史调用缺失或无单价时保持 null，前端诚实显示“—”，不以局部历史伪造整会话费用。
    let session_total_cost = if session_complete && metrics["totalIncomplete"] != true {
        count(&metrics["totalTokens"]).and_then(|session_tokens| {
            if let Some(book) = book {
                return serde_json::from_value::<SessionBill>(book).ok()?.quote(
                    prices,
                    session_tokens,
                    antigravity,
                );
            }
            let session_parts = session_raw.as_array()?;
            if session_parts.len() > MAX_PARTS {
                return None;
            }
            if session_tokens == 0 {
                return (session_parts.is_empty() || parts_total(&session_raw) == Some(0))
                    .then_some(0.0);
            }
            if session_parts.is_empty() || parts_total(&session_raw) != Some(session_tokens) {
                return None;
            }
            parts_cost_usd(prices, session_parts, antigravity)
        })
    } else {
        None
    };
    metrics["billing"] = json!({"models":models,"rows":rows,
        "totalTokens":count(&metrics["turnTokens"]),
        "totalCostUsd":total_cost.filter(|cost| cost.is_finite() && *cost >= 0.0),
        "sessionTotalCostUsd":session_total_cost.filter(|cost| cost.is_finite() && *cost >= 0.0)});
    metrics
}

/// 用户要求统计不能影响发送：价格表由 public_prices.rs 统一缓存，这里只取内存中的表，
/// 需要读盘或下载时在后台进行，统计响应不等待文件读取或网络。
pub(super) fn enrich(metrics: Value, directory: &Path) -> Value {
    let prices = crate::public_prices::snapshot(directory);
    let antigravity = antigravity_metrics(&metrics);
    if prices.is_object() {
        for group in MetricsRef::new(&metrics)
            .session_fee_book()
            .and_then(|book| book["groups"].as_array())
            .into_iter()
            .flatten()
        {
            if let Some(model) = group["model"].as_str()
                && model_price(&prices, model, antigravity).is_none()
            {
                crate::public_prices::notify_missing(directory, model);
            }
        }
        let metrics_ref = MetricsRef::new(&metrics);
        for parts in [
            metrics_ref.billing_parts(),
            metrics_ref.session_billing_parts(),
        ]
        .into_iter()
        .flatten()
        {
            for part in parts {
                // 与计价使用同一匹配规则：AGY 服务标签变体已能按基础型号计价时，不再反复触发无效的补刷。
                if let Some(model) = part["model"].as_str().filter(|m| !m.is_empty())
                    && model_price(&prices, model, antigravity).is_none()
                {
                    crate::public_prices::notify_missing(directory, model);
                }
            }
        }
    }
    with_prices(metrics, &prices)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prices() -> Value {
        json!({"model-a":{"input_cost_per_token":0.000002,"output_cost_per_token":0.00001,
            "cache_read_input_token_cost":0.0000002},
            "model-b":{"input_cost_per_token":0.000003,"output_cost_per_token":0.000015,
            "cache_read_input_token_cost":0.0000003,"cache_creation_input_token_cost":0.00000375,
            "cache_creation_input_token_cost_above_1hr":0.000006}})
    }

    fn metrics(parts: Value, total: u64) -> Value {
        let mut metrics = json!({"turnId":"turn","turnTokens":total});
        attach(&mut metrics, parts, true);
        with_prices(metrics, &prices())
    }

    fn close(actual: &Value, expected: f64) {
        assert!(
            (actual.as_f64().unwrap() - expected).abs() < 1e-10,
            "{actual} != {expected}"
        );
    }

    #[test]
    fn session_metrics_cost_splits_cached_input_and_does_not_double_count_reasoning() {
        let part = responses_part(
            "model-a",
            &json!({"input_tokens":81600,"output_tokens":4800,
            "cached_input_tokens":63200,"reasoning_output_tokens":3200}),
            false,
            &Value::Null,
        );
        let value = metrics(json!([part]), 86400);
        let bill = &value["billing"];
        assert_eq!(bill["models"], json!(["model-a"]));
        assert_eq!(bill["rows"][0]["tokens"], 18400);
        assert_eq!(bill["rows"][1]["tokens"], 4800);
        assert_eq!(bill["rows"][2]["tokens"], 63200);
        close(&bill["rows"][0]["costUsd"], 0.0368);
        close(&bill["rows"][1]["costUsd"], 0.048);
        close(&bill["rows"][2]["costUsd"], 0.01264);
        close(&bill["totalCostUsd"], 0.09744);
        assert!(value.get("_billingParts").is_none() && value.get("_billingComplete").is_none());
    }

    #[test]
    fn session_metrics_cost_uses_each_request_model_and_native_cache_write_ttl() {
        let parts = claude_parts(&json!({"model":"model-b","usage":{
            "input_tokens":18400,"output_tokens":4800,"cache_read_input_tokens":63200,
            "cache_creation_input_tokens":10000,
            "cache_creation":{"ephemeral_5m_input_tokens":8000,"ephemeral_1h_input_tokens":2000}}}));
        let value = metrics(parts, 96400);
        assert_eq!(value["billing"]["rows"].as_array().unwrap().len(), 5);
        close(&value["billing"]["totalCostUsd"], 0.18816);

        let mut parts = vec![responses_part(
            "model-a",
            &json!({"input_tokens":100,"output_tokens":20,
            "cached_input_tokens":0}),
            false,
            &Value::Null,
        )];
        parts.push(responses_part(
            "model-b",
            &json!({"input_tokens":100,"output_tokens":20,
            "cached_input_tokens":0}),
            false,
            &Value::Null,
        ));
        let value = metrics(json!(parts), 240);
        assert_eq!(value["billing"]["models"], json!(["model-a", "model-b"]));
        close(&value["billing"]["totalCostUsd"], 0.001);
    }

    #[test]
    fn session_metrics_cost_keeps_missing_counts_prices_and_cache_ttl_unknown() {
        let part = responses_part(
            "missing-model",
            &json!({"inputTokens":100,"outputTokens":20,
            "cachedInputTokens":40}),
            true,
            &Value::Null,
        );
        let value = metrics(json!([part]), 120);
        assert!(value["billing"]["totalCostUsd"].is_null());
        assert_eq!(value["billing"]["rows"][0]["tokens"], 60);
        assert!(value["billing"]["rows"][0]["costUsd"].is_null());

        let part = responses_part(
            "model-a",
            &json!({"inputTokens":100,"outputTokens":20}),
            true,
            &Value::Null,
        );
        let value = metrics(json!([part]), 120);
        assert_eq!(value["billing"]["rows"].as_array().unwrap().len(), 1);
        assert_eq!(value["billing"]["rows"][0]["kind"], "output");
        assert!(value["billing"]["totalCostUsd"].is_null());

        let parts = claude_parts(&json!({"model":"model-b","usage":{
            "input_tokens":10,"output_tokens":10,"cache_read_input_tokens":0,
            "cache_creation_input_tokens":20}}));
        let value = metrics(parts, 40);
        assert_eq!(value["billing"]["rows"][2]["kind"], "cacheWrite");
        assert_eq!(value["billing"]["rows"][2]["tokens"], 20);
        assert!(value["billing"]["totalCostUsd"].is_null());
    }

    #[test]
    fn session_metrics_cost_preserves_native_write_total_until_both_ttl_buckets_are_known() {
        let mut message = json!({"model":"model-b","usage":{"input_tokens":10,"output_tokens":10,
            "cache_read_input_tokens":0,"cache_creation_input_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":8}}});
        let partial = claude_parts(&message);
        let unknown = metrics(partial.clone(), 40);
        assert_eq!(
            unknown["billing"]["rows"][2],
            json!({"kind":"cacheWrite","tokens":20,"costUsd":null})
        );
        assert!(unknown["billing"]["totalCostUsd"].is_null());
        message["usage"]["cache_creation"]["ephemeral_1h_input_tokens"] = json!(12);
        let resolved = merge_claude_parts(&partial, claude_parts(&message));
        for snapshot in [resolved.clone(), merge_claude_parts(&resolved, partial)] {
            let value = metrics(snapshot, 40);
            let rows = value["billing"]["rows"].as_array().unwrap();
            assert_eq!(
                (rows.len(), &rows[2]["tokens"], &rows[3]["tokens"]),
                (4, &json!(8), &json!(12))
            );
            close(&value["billing"]["totalCostUsd"], 0.000282);
        }
    }

    #[test]
    fn session_metrics_cost_respects_context_threshold_and_service_tier() {
        let prices = json!({"model-a":{
            "input_cost_per_token":0.000002,"input_cost_per_token_priority":0.000004,
            "input_cost_per_token_above_200k_tokens_priority":0.000008,
            "output_cost_per_token_priority":0.00002,"cache_read_input_token_cost_priority":0.0000004}});
        let part = responses_part(
            "model-a",
            &json!({"input_tokens":220000,"output_tokens":100,
            "cached_input_tokens":200000}),
            false,
            &json!("priority"),
        );
        let mut value = json!({"turnTokens":220100});
        attach(&mut value, json!([part]), true);
        let value = with_prices(value, &prices);
        close(&value["billing"]["totalCostUsd"], 0.242);
        let mut prices_without_priority = prices.clone();
        prices_without_priority["model-a"]
            .as_object_mut()
            .unwrap()
            .remove("cache_read_input_token_cost_priority");
        let part = responses_part(
            "model-a",
            &json!({"input_tokens":220000,"output_tokens":100,
            "cached_input_tokens":200000}),
            false,
            &json!("priority"),
        );
        let mut value = json!({"turnTokens":220100});
        attach(&mut value, json!([part]), true);
        assert!(with_prices(value, &prices_without_priority)["billing"]["totalCostUsd"].is_null());

        // 用户要求（2026-12-09）：阶梯价型号缺少单次 contextTokens 时统一回退按基础档（未超阈值普通价）估算，不显示为 —。
        let mut no_context = responses_part(
            "model-a",
            &json!({"input_tokens":220000,"output_tokens":100,"cached_input_tokens":200000}),
            false,
            &json!("priority"),
        );
        no_context["contextTokens"] = Value::Null;
        let mut fallback_value = json!({"turnTokens":220100});
        attach(&mut fallback_value, json!([no_context]), true);
        // priority 基础档：20_000 * 4e-6 + 100 * 2e-5 + 200_000 * 4e-7 = 0.08 + 0.002 + 0.08 = 0.162
        close(
            &with_prices(fallback_value, &prices)["billing"]["totalCostUsd"],
            0.162,
        );
    }

    #[test]
    fn session_metrics_cost_does_not_price_incomplete_or_mismatched_snapshots() {
        let part = responses_part(
            "model-a",
            &json!({"input_tokens":100,"output_tokens":20,
            "cached_input_tokens":40}),
            false,
            &Value::Null,
        );
        assert!(metrics(json!([part.clone()]), 121)["billing"]["totalCostUsd"].is_null());
        let mut value =
            json!({"turnTokens":120,"inputTokens":100,"outputTokens":20,"cachedInputTokens":40});
        attach(&mut value, json!([part]), false);
        let value = with_prices(value, &prices());
        assert!(value["billing"]["totalCostUsd"].is_null());
        assert!(value["billing"]["models"].as_array().unwrap().is_empty());
        assert!(
            value["billing"]["rows"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["costUsd"].is_null())
        );
        let old_claude = with_prices(
            json!({"source":"claude-native","turnTokens":170,
            "inputTokens":150,"outputTokens":20,"cachedInputTokens":40}),
            &prices(),
        );
        assert!(
            old_claude["billing"]["rows"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["kind"] != "input")
        );
    }

    #[test]
    fn session_metrics_cost_zero_usage_is_zero_but_invalid_cache_is_not_input() {
        let part = responses_part(
            "missing",
            &json!({"input_tokens":0,"output_tokens":0,
            "cached_input_tokens":0}),
            false,
            &Value::Null,
        );
        close(&metrics(json!([part]), 0)["billing"]["totalCostUsd"], 0.0);
        let part = responses_part(
            "model-a",
            &json!({"input_tokens":10,"output_tokens":20,
            "cached_input_tokens":11}),
            false,
            &Value::Null,
        );
        let value = metrics(json!([part]), 30);
        assert_eq!(value["billing"]["rows"][0]["kind"], "output");
        assert!(value["billing"]["totalCostUsd"].is_null());
    }

    #[test]
    fn session_metrics_cost_matches_exact_protocol_keys_without_guessing_other_models() {
        let prices = json!({"gemini/gemini-example":{"input_cost_per_token":0.000001,
            "output_cost_per_token":0.000005,"cache_read_input_token_cost":0.0000001}});
        let part = responses_part(
            "gemini-example",
            &json!({"inputTokens":100,
            "outputTokens":10,"cachedInputTokens":50}),
            true,
            &Value::Null,
        );
        let mut value = json!({"turnTokens":110});
        attach(&mut value, json!([part]), true);
        close(
            &with_prices(value, &prices)["billing"]["totalCostUsd"],
            0.000105,
        );
        assert!(model_price(&prices, "gemini-example-new", false).is_none());
        assert!(
            model_price(
                &json!({"vertex_ai/gemini-example":{}}),
                "gemini-example",
                false
            )
            .is_none()
        );
    }

    #[test]
    fn session_metrics_cost_merges_claude_split_usage_without_losing_final_output() {
        let first = claude_parts(&json!({"model":"model-b","usage":{"input_tokens":100,
            "output_tokens":0,"cache_read_input_tokens":20,"cache_creation_input_tokens":0}}));
        let last = claude_parts(&json!({"model":"model-b","usage":{"input_tokens":0,
            "output_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}));
        let merged = merge_claude_parts(&first, last);
        let value = metrics(merged, 130);
        assert_eq!(value["billing"]["rows"][0]["tokens"], 100);
        assert_eq!(value["billing"]["rows"][1]["tokens"], 10);
        assert_eq!(value["billing"]["rows"][2]["tokens"], 20);
        close(&value["billing"]["totalCostUsd"], 0.000456);
    }

    #[test]
    fn session_metrics_cost_prices_equal_rate_reasoning_output_without_reasoning_split() {
        // 复现真实 gemini-4-neon 场景：LiteLLM 同时给出同价的 output_cost_per_token 与
        // output_cost_per_reasoning_token，AGY 转录未提供 reasoningTokens 时仍须精确算出输出与合计费用。
        let prices = json!({
            "gemini/gemini-4-neon": {
                "input_cost_per_token": 3e-6,
                "output_cost_per_token": 1.5e-5,
                "output_cost_per_reasoning_token": 1.5e-5,
                "cache_read_input_token_cost": 1.5e-7
            },
            "diff-reasoning-model": {
                "input_cost_per_token": 3e-6,
                "output_cost_per_token": 1.5e-5,
                "output_cost_per_reasoning_token": 3e-5,
                "cache_read_input_token_cost": 1.5e-7
            }
        });
        let part = responses_part(
            "gemini-4-neon",
            &json!({"inputTokens": 427_300, "outputTokens": 2_400, "cachedInputTokens": 349_700}),
            true,
            &Value::Null,
        );
        let mut value = json!({"turnTokens": 429_700});
        attach(&mut value, json!([part]), true);
        let billed = with_prices(value, &prices);
        close(&billed["billing"]["rows"][0]["costUsd"], 77_600.0 * 3e-6);
        close(&billed["billing"]["rows"][1]["costUsd"], 2_400.0 * 1.5e-5);
        close(&billed["billing"]["rows"][2]["costUsd"], 349_700.0 * 1.5e-7);
        close(
            &billed["billing"]["totalCostUsd"],
            77_600.0 * 3e-6 + 2_400.0 * 1.5e-5 + 349_700.0 * 1.5e-7,
        );

        // 若推理单价与输出单价确实不同且缺失 reasoningTokens，仍须诚实返回未知，不得猜价。
        let diff_part = responses_part(
            "diff-reasoning-model",
            &json!({"inputTokens": 1000, "outputTokens": 100, "cachedInputTokens": 0}),
            true,
            &Value::Null,
        );
        let mut diff_value = json!({"turnTokens": 1100});
        attach(&mut diff_value, json!([diff_part]), true);
        let diff_billed = with_prices(diff_value, &prices);
        assert!(diff_billed["billing"]["rows"][1]["costUsd"].is_null());
        assert!(diff_billed["billing"]["totalCostUsd"].is_null());
    }

    #[test]
    fn antigravity_session_cost_prices_subagent_serving_tags_with_the_base_model() {
        // 2026-12-03 实测 agy 子代理调用名 `gemini-4-hydrogen-tiered-high`，公开价格表只有基础型号。
        let prices = json!({"gemini-4-hydrogen":{"input_cost_per_token":0.0000015,
            "output_cost_per_token":0.0000075,"cache_read_input_token_cost":0.000000075}});
        let part = responses_part(
            "gemini-4-hydrogen-tiered",
            &json!({"inputTokens":1000,"outputTokens":100,"cachedInputTokens":400}),
            true,
            &Value::Null,
        );
        let turns = [
            json!({"id":"turn","_acpUsage":{"inputTokens":1000,"uncachedInputTokens":600,
            "cachedReadTokens":400,"outputTokens":100,"totalTokens":1100,
            "billingParts":[part.clone()],"billingComplete":true}}),
        ];
        // 经 AGY 真实统计入口生成，同时锁定来源标记与计价规则之间的约定。
        let metrics = crate::antigravity::projection::compute_session_metrics(
            &turns,
            &Value::Null,
            "gemini-4-neon",
            1000,
        );
        let billed = with_prices(metrics, &prices);
        close(
            &billed["billing"]["totalCostUsd"],
            600.0 * 1.5e-6 + 100.0 * 7.5e-6 + 400.0 * 7.5e-8,
        );
        assert_eq!(
            billed["billing"]["models"],
            json!(["gemini-4-hydrogen-tiered"]),
            "明细仍显示原生调用型号"
        );
        // 其他实例不套用 AGY 服务标签规则。
        let mut codex = json!({"source":"codex-rollout","turnId":"turn","turnTokens":1100});
        attach(&mut codex, json!([part]), true);
        assert!(with_prices(codex, &prices)["billing"]["totalCostUsd"].is_null());
    }

    #[test]
    fn claude_parts_compaction_omitting_cache_keys_and_fast_tier_pricing() {
        let prices = json!({
            "claude-sonnet-5-5": {
                "input_cost_per_token": 3e-6,
                "output_cost_per_token": 1.5e-5,
                "cache_read_input_token_cost": 3e-7,
                "cache_creation_input_token_cost": 3.75e-6,
                "input_cost_per_token_priority": 6e-6,
                "output_cost_per_token_priority": 3e-5,
                "cache_read_input_token_cost_priority": 6e-7,
                "cache_creation_input_token_cost_priority": 7.5e-6
            }
        });
        // compaction 迭代省略 cache_read / cache_creation 键时视为 0，不得破坏 contextTokens 与整次计费。
        let parts = claude_parts(&json!({
            "model": "claude-sonnet-5-5",
            "usage": {
                "service_tier": "fast",
                "iterations": [
                    {"type": "compaction", "input_tokens": 500, "output_tokens": 50},
                    {"type": "message", "input_tokens": 200, "output_tokens": 20, "cache_read_input_tokens": 100, "cache_creation_input_tokens": null}
                ]
            }
        }));
        assert_eq!(parts.as_array().unwrap().len(), 2);
        assert_eq!(parts[0]["contextTokens"], 500);
        assert_eq!(parts[1]["contextTokens"], 300);
        assert_eq!(parts[0]["serviceTier"], "fast");
        let mut value = json!({"turnTokens": 870});
        attach(&mut value, parts, true);
        let billed = with_prices(value, &prices);
        // fast 档走 _priority 单价：input(700)*6e-6 + output(70)*3e-5 + cache_read(100)*6e-7
        close(
            &billed["billing"]["totalCostUsd"],
            700.0 * 6e-6 + 70.0 * 3e-5 + 100.0 * 6e-7,
        );
    }

    #[test]
    fn session_total_cost_aggregates_all_turns_and_honestly_degrades_when_incomplete() {
        let first_turn = responses_part(
            "model-a",
            &json!({"input_tokens": 1000, "output_tokens": 100, "cached_input_tokens": 200}),
            false,
            &Value::Null,
        );
        let second_turn = responses_part(
            "model-b",
            &json!({"input_tokens": 2000, "output_tokens": 200, "cached_input_tokens": 500}),
            false,
            &Value::Null,
        );
        let mut metrics = json!({"turnId": "t2", "turnTokens": 2200, "totalTokens": 3300});
        attach(&mut metrics, json!([second_turn.clone()]), true);
        attach_session(
            &mut metrics,
            json!([first_turn.clone(), second_turn.clone()]),
            true,
        );
        let billed = with_prices(metrics, &prices());
        assert!(
            billed.get("_sessionBillingParts").is_none()
                && billed.get("_sessionBillingComplete").is_none(),
            "临时会话计费字段不得泄露到对外 JSON"
        );
        let first_expected = 800.0 * 2e-6 + 100.0 * 1e-5 + 200.0 * 2e-7;
        let second_expected = 1500.0 * 3e-6 + 200.0 * 1.5e-5 + 500.0 * 3e-7;
        close(&billed["billing"]["totalCostUsd"], second_expected);
        close(
            &billed["billing"]["sessionTotalCostUsd"],
            first_expected + second_expected,
        );

        // 1) 任一历史轮次缺价时，本轮费用不受影响，但整会话累计费用必须为 null。
        let unknown_turn = responses_part(
            "unknown-model",
            &json!({"input_tokens": 500, "output_tokens": 50, "cached_input_tokens": 0}),
            false,
            &Value::Null,
        );
        let mut missing_price = json!({"turnId": "t2", "turnTokens": 2200, "totalTokens": 2750});
        attach(&mut missing_price, json!([second_turn.clone()]), true);
        attach_session(
            &mut missing_price,
            json!([unknown_turn, second_turn.clone()]),
            true,
        );
        let missing_billed = with_prices(missing_price, &prices());
        close(&missing_billed["billing"]["totalCostUsd"], second_expected);
        assert!(missing_billed["billing"]["sessionTotalCostUsd"].is_null());

        // 2) totalTokens 与明细合计不一致或 totalIncomplete=true 时，严禁返回半截整会话费用。
        let mut mismatched = json!({"turnId": "t2", "turnTokens": 2200, "totalTokens": 4000});
        attach(&mut mismatched, json!([second_turn.clone()]), true);
        attach_session(
            &mut mismatched,
            json!([first_turn.clone(), second_turn.clone()]),
            true,
        );
        assert!(with_prices(mismatched, &prices())["billing"]["sessionTotalCostUsd"].is_null());

        let mut incomplete = json!({"turnId": "t2", "turnTokens": 2200, "totalTokens": 3300, "totalIncomplete": true});
        attach(&mut incomplete, json!([second_turn.clone()]), true);
        attach_session(
            &mut incomplete,
            json!([first_turn.clone(), second_turn.clone()]),
            true,
        );
        assert!(with_prices(incomplete, &prices())["billing"]["sessionTotalCostUsd"].is_null());

        // 3) 未显式声明 _sessionBillingComplete == true（即使 totalTokens == 0 且带空数组）绝不放行 0 费用。
        let zero_without_flag = json!({
            "turnId": "t0", "turnTokens": 0, "totalTokens": 0, "_sessionBillingParts": []
        });
        assert!(
            with_prices(zero_without_flag, &prices())["billing"]["sessionTotalCostUsd"].is_null()
        );

        // 4) 整会话明细超出 MAX_PARTS (2048) 上限时，整会话累计费用必须诚实降级为 null。
        let unit = responses_part(
            "model-a",
            &json!({"input_tokens": 1, "output_tokens": 1, "cached_input_tokens": 0}),
            false,
            &Value::Null,
        );
        let over_limit: Vec<Value> = std::iter::repeat_n(unit, MAX_PARTS + 1).collect();
        let mut over_metrics = json!({
            "turnId": "t2",
            "turnTokens": 2200,
            "totalTokens": (MAX_PARTS as u64 + 1) * 2
        });
        attach(&mut over_metrics, json!([second_turn]), true);
        attach_session(&mut over_metrics, json!(over_limit), true);
        let over_billed = with_prices(over_metrics, &prices());
        close(&over_billed["billing"]["totalCostUsd"], second_expected);
        assert!(over_billed["billing"]["sessionTotalCostUsd"].is_null());
    }

    #[test]
    fn antigravity_multi_turn_session_cost_aggregates_all_turns_and_blocks_gap() {
        let prices = json!({"gemini-4-neon":{"input_cost_per_token":2e-6,
            "output_cost_per_token":1e-5,"cache_read_input_token_cost":2e-7}});
        let part1 = responses_part(
            "gemini-4-neon",
            &json!({"inputTokens":1000,"outputTokens":100,"cachedInputTokens":500}),
            true,
            &Value::Null,
        );
        let part2 = responses_part(
            "gemini-4-neon",
            &json!({"inputTokens":2000,"outputTokens":200,"cachedInputTokens":1500}),
            true,
            &Value::Null,
        );
        let turns = [
            json!({"id":"t1","_acpUsage":{"inputTokens":1000,"uncachedInputTokens":500,
                "cachedReadTokens":500,"outputTokens":100,"totalTokens":1100,
                "billingParts":[part1],"billingComplete":true}}),
            json!({"id":"t2","_acpUsage":{"inputTokens":2000,"uncachedInputTokens":500,
                "cachedReadTokens":1500,"outputTokens":200,"totalTokens":2200,
                "billingParts":[part2.clone()],"billingComplete":true}}),
        ];
        let metrics = crate::antigravity::projection::compute_session_metrics(
            &turns,
            &Value::Null,
            "gemini-4-neon",
            1000,
        );
        let billed = with_prices(metrics, &prices);
        let cost1 = 500.0 * 2e-6 + 100.0 * 1e-5 + 500.0 * 2e-7;
        let cost2 = 500.0 * 2e-6 + 200.0 * 1e-5 + 1500.0 * 2e-7;
        close(&billed["billing"]["totalCostUsd"], cost2);
        close(&billed["billing"]["sessionTotalCostUsd"], cost1 + cost2);

        // 前一轮缺失用量时保留本轮费用，但整会话费用置空。
        let gap_turns = [
            json!({"id":"t1"}),
            json!({"id":"t2","_acpUsage":{"inputTokens":2000,"uncachedInputTokens":500,
                "cachedReadTokens":1500,"outputTokens":200,"totalTokens":2200,
                "billingParts":[part2],"billingComplete":true}}),
        ];
        let gap_metrics = crate::antigravity::projection::compute_session_metrics(
            &gap_turns,
            &Value::Null,
            "gemini-4-neon",
            1000,
        );
        let gap_billed = with_prices(gap_metrics, &prices);
        close(&gap_billed["billing"]["totalCostUsd"], cost2);
        assert!(gap_billed["billing"]["sessionTotalCostUsd"].is_null());
    }

    #[test]
    fn resolve_long_context_threshold_suffix_handles_tiers_units_and_boundaries() {
        let row = json!({
            "input_cost_per_token_above_128k_tokens": 2.0,
            "input_cost_per_token_above_200k_tokens_priority": 3.0,
            "input_cost_per_token_above_1m_tokens": 4.0,
            "input_cost_per_token_above_500_tokens": 1.5,
            "input_cost_per_token_above_badk_tokens": 9.0,
            "input_cost_per_token_above_inf_tokens": 9.0,
            "input_cost_per_token_above_200k_other": 9.0,
        });
        let obj = row.as_object().unwrap();
        let cases = [
            (500.0, "", ""),
            (500.5, "", "_above_500_tokens"),
            (200_001.0, "", "_above_128k_tokens"),
            (200_001.0, "_priority", "_above_200k_tokens"),
            (200_001.0, "_flex", "_above_128k_tokens"),
            (1_000_001.0, "", "_above_1m_tokens"),
            (1_000_001.0, "_priority", "_above_1m_tokens"),
        ];
        for (context_tokens, tier, expected) in cases {
            assert_eq!(
                resolve_long_context_threshold_suffix(obj, context_tokens, tier),
                expected,
                "context_tokens={context_tokens}, tier={tier}"
            );
        }
    }
}
