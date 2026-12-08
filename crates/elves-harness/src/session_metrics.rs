//! 编辑框底行只读原生用量；与发送、审批及正文投影互不等待。
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime};

use elves_core::cache_expiry::{CacheExpiry, SessionCacheExpiry, infer_cache_expiry};
use serde_json::{Value, json};
use super::session_metrics_cost as billing;

const SAFE_INTEGER: u64 = 9_007_199_254_740_991;
// 用户要求统计不能拖慢会话：只定位当前会话文件，首次最多尾读 8 MiB，后续只读追加；不扫描子代理或整个归档。
const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
const CACHE_CAPACITY: usize = 64;

pub(super) fn with_cache_expiry(mut metrics: Value, session_identity: &str) -> Value {
    if let Some(snapshot) = crate::protocol_proxy::session_cache_expiry(session_identity)
        && proxy_cache_matches(&metrics, &snapshot)
    {
        // 代理可见实际出站请求，优先于只根据原生模型推断的结果；读取不会重新发放 TTL。
        if let Some(object) = metrics.as_object_mut() {
            for field in [
                "cacheExpiresAtMs",
                "cacheRemainingMs",
                "cacheObservedAtMs",
                "cacheTtlMs",
                "cacheExpirySource",
            ] {
                object.remove(field);
            }
        }
        add_cache_expiry(&mut metrics, snapshot.expiry);
    }
    metrics
}

fn proxy_cache_matches(metrics: &Value, snapshot: &SessionCacheExpiry) -> bool {
    // 禁用代理、更换模型或开始新轮次后，旧代理观察不能覆盖较新的原生缓存记录。
    if metrics["cacheModel"]
        .as_str()
        .is_some_and(|model| !model.is_empty() && model != snapshot.model)
        || snapshot
            .turn_id
            .as_deref()
            .is_some_and(|id| metrics["turnId"].as_str() != Some(id))
    {
        return false;
    }
    !(snapshot.turn_id.is_none() || metrics["cacheExpirySource"] == "response")
        || timestamp(&metrics["cacheObservedAtMs"]).is_none_or(|at| at <= snapshot.completed_at_ms)
}

fn add_native_cache_expiry(
    metrics: &mut Value,
    at: Option<u64>,
    model: &str,
    expiry: Option<CacheExpiry>,
) {
    if let Some(at) = at {
        metrics["cacheObservedAtMs"] = json!(at);
        metrics["cacheModel"] = json!(model);
    }
    add_cache_expiry(metrics, expiry);
}

fn add_cache_expiry(metrics: &mut Value, expiry: Option<CacheExpiry>) {
    let Some(expiry) = expiry.filter(|expiry| expiry.expires_at_ms <= SAFE_INTEGER) else {
        return;
    };
    let Some(object) = metrics.as_object_mut() else {
        return;
    };
    let now = chrono::Utc::now().timestamp_millis().max(0) as u64;
    object.insert("cacheExpiresAtMs".to_owned(), json!(expiry.expires_at_ms));
    object.insert(
        "cacheRemainingMs".to_owned(),
        json!(expiry.expires_at_ms.saturating_sub(now)),
    );
    object.insert("cacheObservedAtMs".to_owned(), json!(expiry.observed_at_ms));
    object.insert("cacheTtlMs".to_owned(), json!(expiry.ttl_ms));
    object.insert("cacheExpirySource".to_owned(), json!(expiry.source));
}

fn cache_model_matches(observed: &str, current: &str) -> bool {
    let observed = observed.trim();
    let current = current.trim();
    if observed.is_empty() || current.is_empty() {
        return true;
    }
    if observed.eq_ignore_ascii_case(current) {
        return true;
    }
    // Antigravity 转录模型常带思考深度后缀（如 gemini-4-neon-high），匹配其基础模型名。
    let obs_lower = observed.to_ascii_lowercase();
    let cur_lower = current.to_ascii_lowercase();
    obs_lower
        .strip_prefix(&cur_lower)
        .is_some_and(|rest| rest.starts_with('-'))
}

/// 依据已有模型缓存倒计时判断当前会话模型是否处于有效缓存期内。
/// 仅当存在明确未过期的缓存记录且归属当前模型时返回 `true`；过期、换模型或缺少缓存记录均视为缓存失效。
pub(super) fn cache_is_valid(metrics: &Value, current_model: &str, now_ms: u64) -> bool {
    if !metrics.is_object() {
        return false;
    }
    if let Some(observed) = metrics["cacheModel"].as_str()
        && !cache_model_matches(observed, current_model)
    {
        return false;
    }
    if let Some(expires_at) = count(&metrics["cacheExpiresAtMs"]) {
        return expires_at > now_ms;
    }
    count(&metrics["cacheRemainingMs"]).is_some_and(|remaining| remaining > 0)
}

fn count(value: &Value) -> Option<u64> {
    value.as_u64().filter(|value| *value <= SAFE_INTEGER)
}

fn timestamp(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        chrono::DateTime::parse_from_rfc3339(value.as_str()?)
            .ok()?
            .timestamp_millis()
            .try_into()
            .ok()
    })
}

fn summary(
    source: &str,
    turn_id: &str,
    total: Option<u64>,
    usage: Option<(u64, u64, u64, u64)>,
    duration: Option<u64>,
    first_token: Option<u64>,
    cached_input: Option<u64>,
) -> Value {
    let speed = usage
        .zip(duration)
        .and_then(|((_, output, _, _), ms)| (ms > 0).then_some(output as f64 * 1000.0 / ms as f64));
    // 用户要求缓存命中率只使用原生实测值：本轮缓存读取量除以本轮输入总量，分母无效或字段不完整时不输出。
    let cache_hit_rate = usage
        .zip(cached_input)
        .and_then(|((input, _, _, _), cached)| {
            (input > 0 && cached <= input).then_some(cached as f64 / input as f64)
        });
    json!({"source":source,"turnId":turn_id,"totalTokens":total,
        "inputTokens":usage.map(|usage| usage.0),"outputTokens":usage.map(|usage| usage.1),
        "turnTokens":usage.map(|usage| usage.2),"steps":usage.map(|usage| usage.3),
        "durationMs":duration,"tokensPerSecond":speed,"firstTokenMs":first_token,
        "cacheHitRate":cache_hit_rate,"cachedInputTokens":cached_input})
}

/// 同一 assistant 的多段内容共用请求身份；重复快照和流式中间值只接替，不累计成多步。
pub(super) fn observe_claude(turn: &mut Value, frame: &Value) {
    if frame["type"] == "stream_event" {
        let event = &frame["event"];
        let delta = &event["delta"];
        // 用户要求首 Token 使用真实流式输出；正文、思考和工具参数均可作为首个模型输出，完整回复不能倒推首 Token。
        if event["type"] == "content_block_delta"
            && ["text", "thinking", "partial_json"]
                .iter()
                .any(|key| delta[*key].as_str().is_some_and(|text| !text.is_empty()))
            && turn["_metricsFirstTokenObservedAtMs"].is_null()
            && let Some(at) = timestamp(&frame["timestampMs"])
        {
            turn["_metricsFirstTokenObservedAtMs"] = json!(at);
        }
        return;
    }
    if frame["type"] != "assistant"
        || frame["isApiErrorMessage"] == true
        || frame["isUnmetered"] == true
        || frame["message"]["model"] == "<synthetic>"
    {
        return;
    }
    let message = &frame["message"];
    // 过滤空字符串 ID，避免多个无 ID 请求碰撞在同一 "" 键下导致步数塌缩与漏算。
    let Some(id) = message["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| frame["uuid"].as_str().filter(|s| !s.is_empty()))
    else {
        return;
    };
    let raw = &message["usage"];
    let parts: Vec<_> = raw["iterations"]
        .as_array()
        .filter(|parts| !parts.is_empty())
        .map(|parts| parts.iter().collect())
        .unwrap_or_else(|| vec![raw]);
    let mut input = 0_u64;
    let mut output = 0_u64;
    let mut steps = 0_u64;
    let mut cached_input = 0_u64;
    let mut cache_known = true;
    for part in parts {
        if part["type"].as_str().is_some_and(|kind| {
            !matches!(
                kind,
                "message" | "fallback_message" | "compaction" | "advisor_message"
            )
        }) {
            continue;
        }
        let (Some(tokens), Some(generated)) =
            (count(&part["input_tokens"]), count(&part["output_tokens"]))
        else {
            return;
        };
        let is_compaction = part["type"].as_str() == Some("compaction");
        let cached_field = part.get("cache_read_input_tokens").filter(|v| !v.is_null());
        let cached = cached_field.map_or(Some(0), count);
        let created = part
            .get("cache_creation_input_tokens")
            .filter(|v| !v.is_null())
            .map_or(Some(0), count);
        let (Some(cached), Some(created)) = (cached, created) else {
            return;
        };
        // compaction 迭代协议允许省略 0 值缓存字段，与 session_metrics_cost::claude_parts 保持双向一致；
        // 普通消息缺失 cache_read_input_tokens 时仍将 cacheHitRate 标为未知。
        if cached_field.is_some() || is_compaction {
            cached_input = cached_input.saturating_add(cached);
        } else {
            cache_known = false;
        }
        input = input
            .saturating_add(tokens)
            .saturating_add(cached)
            .saturating_add(created);
        output = output.saturating_add(generated);
        steps += 1;
    }
    if steps == 0 || input.saturating_add(output) > SAFE_INTEGER {
        return;
    }
    let current = &turn["_metricsRequests"][id];
    input = input.max(count(&current["inputTokens"]).unwrap_or(0));
    output = output.max(count(&current["outputTokens"]).unwrap_or(0));
    steps = steps.max(count(&current["steps"]).unwrap_or(0));
    let cached_input = if cache_known {
        Some(cached_input.max(count(&current["cachedInputTokens"]).unwrap_or(0)))
    } else {
        count(&current["cachedInputTokens"])
    };
    if input.saturating_add(output) > SAFE_INTEGER {
        return;
    }
    // 同一请求的流式接替不重复计费；低于已确认用量的快照不能回退对应的模型/缓存费用明细。
    let billing_parts = billing::merge_claude_parts(&current["billingParts"], billing::claude_parts(message));
    let billing_parts = if billing::parts_total(&billing_parts)
        .is_some_and(|total| total != input.saturating_add(output)) { Value::Null } else { billing_parts };
    // 用户要求按原生记录倒计时：同一请求的流式接替及历史重读保留首次时间，不用刷新到达时间续期。
    let cache_observed = timestamp(&current["cacheObservedAtMs"])
        .or_else(|| timestamp(&current["observedAtMs"]))
        .or_else(|| timestamp(&frame["timestampMs"]));
    let cache_expiry = cache_observed.and_then(|at| {
        infer_cache_expiry(
            "anthropic",
            message["model"].as_str().unwrap_or(""),
            &Value::Null,
            raw,
            at,
            serde_json::from_value(current["cacheExpiry"].clone()).ok(),
        )
    });
    turn["_metricsRequests"][id] = json!({"inputTokens":input,"outputTokens":output,
        "cachedInputTokens":cached_input,"steps":steps,"observedAtMs":frame["timestampMs"],
        "cacheObservedAtMs":cache_observed,"cacheModel":message["model"],"cacheExpiry":cache_expiry,
        "billingParts":billing_parts});
}

/// 只接受本会话、本条原生输入、完整助手请求集合一致的计时；重放相同回执不算更新。
pub(super) fn claude_api_timing_update(turns: &[Value], receipt: &Value, native_id: &str) -> Option<(usize, u64)> {
    if receipt["session_id"].as_str()? != native_id {
        return None;
    }
    let owner = receipt["user_id"].as_str()?;
    let ms = count(&receipt["duration_ms"])?;
    let ids = receipt["message_ids"].as_array()?;
    if ids.is_empty() || ids.len() > billing::MAX_PARTS {
        return None;
    }
    let (index, turn) = turns.iter().enumerate().rev().find(|(_, t)| t["_nativeUserId"] == owner)?;
    let requests = turn["_metricsRequests"].as_object()?;
    if requests.len() != ids.len() || count(&turn["_metricsLlmDurationMs"]) == Some(ms) {
        return None;
    }
    let unique: HashSet<_> = ids.iter().filter_map(Value::as_str).collect();
    (unique.len() == ids.len() && requests.keys().all(|id| unique.contains(id.as_str()))).then_some((index, ms))
}

pub(super) fn retain_claude_api_timings(turns: &mut [Value], previous: &[Value]) {
    let mut saved = HashMap::new();
    for old in previous {
        if let (Some(ms), Some(user), Some(requests)) = (
            count(&old["_metricsLlmDurationMs"]), old["_nativeUserId"].as_str(), old["_metricsRequests"].as_object(),
        ) {
            saved.insert(user, (ms, requests));
        }
    }
    if saved.is_empty() {
        return;
    }
    for turn in turns {
        let (Some(user), Some(requests)) = (turn["_nativeUserId"].as_str(), turn["_metricsRequests"].as_object()) else { continue };
        if let Some((ms, old)) = saved.get(user)
            && old.len() == requests.len()
            && requests.keys().all(|id| old.contains_key(id))
        {
            turn["_metricsLlmDurationMs"] = json!(ms);
        }
    }
}

pub(super) fn observe_claude_generation_timings(turns: &mut [Value], receipt: &Value, native_id: &str) {
    if receipt["session_id"].as_str() != Some(native_id) { return; }
    let Some(messages) = receipt["messages"].as_array().filter(|messages| messages.len() <= 2048) else { return };
    let mut durations = HashMap::new();
    for message in messages {
        let (Some(id), Some(ms)) = (message["message_id"].as_str().filter(|id| !id.is_empty()), count(&message["duration_ms"])) else { return };
        if durations.insert(id, ms).is_some() { return; }
    }
    for turn in turns {
        let request_ids: Vec<_> = turn["_metricsRequests"].as_object().into_iter().flat_map(|requests| requests.keys().cloned()).collect();
        for id in request_ids {
            if let Some(ms) = durations.get(id.as_str()) {
                if !turn["_metricsGenerationRequests"].is_object() { turn["_metricsGenerationRequests"] = json!({}); }
                if turn["_metricsGenerationRequests"][&id].is_null() {
                    turn["_metricsGenerationRequests"][&id] = json!(ms);
                }
            }
        }
    }
}

pub(super) fn retain_claude_generation_timings(turns: &mut [Value], previous: &[Value]) {
    let saved: HashMap<_, _> = previous.iter().filter_map(|turn|
        turn["_nativeUserId"].as_str().map(|id| (id, &turn["_metricsGenerationRequests"]))).collect();
    for turn in turns {
        let Some(old) = turn["_nativeUserId"].as_str().and_then(|user| saved.get(user)) else { continue };
        let request_ids: Vec<_> = turn["_metricsRequests"].as_object().into_iter().flat_map(|requests| requests.keys().cloned()).collect();
        let timings: serde_json::Map<_, _> = request_ids.into_iter().filter_map(|id|
            count(&old[&id]).map(|ms| (id, json!(ms)))).collect();
        if !timings.is_empty() { turn["_metricsGenerationRequests"] = Value::Object(timings); }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn claude(turns: &[Value]) -> Value {
    claude_at(turns, None)
}

pub(super) fn claude_at(turns: &[Value], live_now_ms: Option<u64>) -> Value {
    let latest = turns.iter().rev().find(|turn| {
        turn["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["type"] == "userMessage"))
    });
    let mut by_id: HashMap<&str, (u64, u64)> = HashMap::new();
    let mut by_id_parts: HashMap<&str, Value> = HashMap::new();
    let mut latest_cache = None;
    for turn in turns {
        let retired = turn["_metricsRetired"] == true;
        for (id, usage) in turn["_metricsRequests"].as_object().into_iter().flatten() {
            // 已回退分支的退役请求计入累计消费，但不得覆盖活跃分支的缓存模型与倒计时。
            if !retired
                && let Some(at) = timestamp(&usage["cacheObservedAtMs"])
                && latest_cache.as_ref().is_none_or(|(old, _, _)| at >= *old)
            {
                latest_cache = Some((
                    at,
                    serde_json::from_value::<CacheExpiry>(usage["cacheExpiry"].clone()).ok(),
                    usage["cacheModel"].as_str().unwrap_or(""),
                ));
            }
            if let (Some(input), Some(output)) =
                (count(&usage["inputTokens"]), count(&usage["outputTokens"]))
            {
                // 跨轮去重按同一请求 ID 取各分项较大值，避免旧流式小快照盖住完整记录。
                let entry = by_id.entry(id.as_str()).or_insert((0, 0));
                entry.0 = entry.0.max(input);
                entry.1 = entry.1.max(output);
                if usage["billingParts"].is_array() {
                    let next_parts = usage["billingParts"].clone();
                    match by_id_parts.get(id.as_str()) {
                        Some(existing) if existing.is_array() => {
                            let merged = billing::merge_claude_parts(existing, next_parts);
                            by_id_parts.insert(id.as_str(), merged);
                        }
                        None => {
                            by_id_parts.insert(id.as_str(), next_parts);
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    let any_usage = !by_id.is_empty();
    let total = by_id
        .values()
        .fold(0_u64, |sum, (input, output)| {
            sum.saturating_add(*input).saturating_add(*output)
        });
    let mut session_billing_parts = Vec::new();
    let mut session_billing_complete = any_usage && total <= SAFE_INTEGER;
    if session_billing_complete {
        for (id, (req_in, req_out)) in &by_id {
            let expected = req_in.saturating_add(*req_out);
            let Some(parts_val) = by_id_parts.get(id) else {
                session_billing_complete = false;
                break;
            };
            let Some(parts) = parts_val.as_array() else {
                session_billing_complete = false;
                break;
            };
            if billing::parts_total(parts_val) != Some(expected)
                || session_billing_parts.len() + parts.len() > billing::MAX_PARTS
            {
                session_billing_complete = false;
                break;
            }
            session_billing_parts.extend(parts.iter().cloned());
        }
    }
    let mut input = 0_u64;
    let mut output = 0_u64;
    let mut steps = 0_u64;
    let mut observed = None;
    let mut cached_input = 0_u64;
    let mut cache_known = true;
    let mut billing_parts = Vec::new();
    let mut billing_complete = true;
    for usage in latest
        .into_iter()
        .flat_map(|turn| turn["_metricsRequests"].as_object())
        .flat_map(|requests| requests.values())
    {
        input = input.saturating_add(count(&usage["inputTokens"]).unwrap_or(0));
        output = output.saturating_add(count(&usage["outputTokens"]).unwrap_or(0));
        steps = steps.saturating_add(count(&usage["steps"]).unwrap_or(0));
        if let Some(cached) = count(&usage["cachedInputTokens"]) {
            cached_input = cached_input.saturating_add(cached);
        } else {
            cache_known = false;
        }
        observed = observed.max(timestamp(&usage["observedAtMs"]));
        if let Some(parts) = usage["billingParts"].as_array()
            && billing_parts.len() + parts.len() <= billing::MAX_PARTS
        {
            billing_parts.extend(parts.iter().cloned());
        } else {
            billing_complete = false;
        }
    }
    let speed_duration = latest.and_then(|turn| {
        count(&turn["durationMs"]).or_else(|| {
            let start =
                timestamp(&turn["turnStartedAtMs"]).or_else(|| timestamp(&turn["startedAt"]))?;
            let end = timestamp(&turn["turnCompletedAtMs"])
                .or_else(|| timestamp(&turn["completedAt"]))
                .or(observed)?;
            end.checked_sub(start)
        })
    });
    // 用户要求“本轮耗时”与“速度分母”解耦：运行中在已知实时时钟时按墙钟 now - start 计算本轮耗时，
    // 终态沿用原生 durationMs 或起止时间；速度回退口径仍用 speed_duration，避免轮询拉长分母。
    let live_duration = live_now_ms.and_then(|now| {
        let turn = latest?;
        // 仅对明确进行中且尚无终态耗时的轮次推进墙钟，防止已结束但缺终态时间戳的旧轮次被误算为数小时。
        if turn["status"] != "inProgress"
            || count(&turn["durationMs"]).is_some()
            || timestamp(&turn["turnCompletedAtMs"]).is_some()
            || timestamp(&turn["completedAt"]).is_some()
        {
            return None;
        }
        let start = timestamp(&turn["turnStartedAtMs"]).or_else(|| timestamp(&turn["startedAt"]))?;
        now.checked_sub(start).filter(|&ms| ms > 0)
    });
    // 用户确认“步”为模型调用次数，“总”为当前原生会话累计；不把工具数量或子代理汇总混入。
    let mut metrics = summary(
        "claude-native",
        latest.and_then(|turn| turn["id"].as_str()).unwrap_or(""),
        (any_usage && total <= SAFE_INTEGER).then_some(total),
        (steps > 0).then_some((input, output, input.saturating_add(output), steps)),
        speed_duration,
        latest.and_then(|turn| {
            let start =
                timestamp(&turn["turnStartedAtMs"]).or_else(|| timestamp(&turn["startedAt"]))?;
            timestamp(&turn["_metricsFirstTokenObservedAtMs"])?.checked_sub(start)
        }),
        (steps > 0 && cache_known).then_some(cached_input),
    );
    if let Some(ms) = live_duration {
        metrics["durationMs"] = json!(ms);
    }
    if let Some(ms) = latest.and_then(|turn| count(&turn["_metricsLlmDurationMs"])) {
        metrics["llmDurationMs"] = json!(ms);
    }
    // 用户要求汇总本轮各次模型生成区间；缺任一次首尾输出证据就隐藏，不用旧 API 总耗时替代。
    // 同时速度按已结算的每条请求 `(output_tokens, generation_ms)` 一一配对汇总（剔除 0ms 单包突发噪点），
    // 若无可配对有效步则保留上方回退速度，绝不隐藏速度数据。
    if let Some(turn) = latest
        && let Some(requests) = turn["_metricsRequests"].as_object().filter(|requests| !requests.is_empty())
    {
        if let Some(ms) = requests.keys().try_fold(0_u64, |sum, id| {
            sum.checked_add(count(&turn["_metricsGenerationRequests"][id])?)
                .filter(|n| *n <= SAFE_INTEGER)
        }) {
            metrics["generationDurationMs"] = json!(ms);
        }
        let paired: Vec<(u64, u64)> = requests
            .iter()
            .filter_map(|(id, usage)| {
                let req_out = count(&usage["outputTokens"])?;
                let req_ms = count(&turn["_metricsGenerationRequests"][id])?;
                Some((req_out, req_ms))
            })
            .collect();
        if let Some((speed, _)) = crate::generation_metrics::compute_paired_speed(&paired) {
            metrics["tokensPerSecond"] = json!(speed);
        }
    }
    if let Some((at, expiry, model)) = latest_cache {
        add_native_cache_expiry(&mut metrics, Some(at), model, expiry);
    }
    billing::attach(&mut metrics, json!(billing_parts), billing_complete);
    billing::attach_session(
        &mut metrics,
        json!(session_billing_parts),
        session_billing_complete,
    );
    metrics
}

fn codex_side_time(value: &Value) -> Option<u64> {
    timestamp(value).map(|value| {
        if value < 100_000_000_000 {
            value.saturating_mul(1000)
        } else {
            value
        }
    })
}

#[derive(Default)]
pub(super) struct CodexSideMetrics {
    native_total: Option<u64>,
    total: u64,
    total_incomplete: bool,
    round: Option<CodexSideRound>,
    cache: Option<(u64, String, Option<CacheExpiry>)>,
    session_billing_parts: Vec<Value>,
    session_billing_incomplete: bool,
}

#[derive(Default)]
struct CodexSideRound {
    id: String,
    input: u64,
    output: u64,
    tokens: u64,
    steps: u64,
    cached_input: Option<u64>,
    observed_at: u64,
    incomplete: bool,
    billing_parts: Vec<Value>,
    billing_incomplete: bool,
}

impl CodexSideMetrics {
    fn record_session_billing(
        &mut self,
        model: &str,
        last: &Value,
        service_tier: &Value,
        input: u64,
        output: u64,
        tokens: u64,
        gap: bool,
    ) {
        if !gap
            && !model.is_empty()
            && input.checked_add(output) == Some(tokens)
            && self.session_billing_parts.len() < billing::MAX_PARTS
        {
            self.session_billing_parts
                .push(billing::responses_part(model, last, true, service_tier));
        } else {
            self.session_billing_incomplete = true;
        }
    }

    pub(super) fn observe_standalone_compaction(&mut self, usage: &Value, model: &str, at: u64) {
        let last = &usage["last"];
        let (Some(native_total), Some(tokens), Some(input), Some(output)) = (
            count(&usage["total"]["totalTokens"]),
            count(&last["totalTokens"]),
            count(&last["inputTokens"]),
            count(&last["outputTokens"]),
        ) else {
            return;
        };
        // 独立 /compact 不新建聊天轮次，但真实模型调用会推进原生累计；
        // 仅拦截无输入输出的纯估测帧（允许非标中转站 total != input+output 也能推进基线），
        // 避免下一正常轮次被误判为 usage gap 永久清零总计。
        if tokens == 0 || (input == 0 && output == 0) {
            return;
        }
        let Some(base) = native_total.checked_sub(tokens) else {
            return;
        };
        if self.native_total.is_some_and(|previous| base < previous) {
            return;
        }
        let gap = self.native_total.is_some_and(|previous| base > previous);
        let had_baseline = self.native_total.is_some();
        self.native_total = Some(native_total);
        // 首次聊天前若尚未建立侧边基线且原生累计大于本次压缩（含父会话历史），
        // 无法完全排除复述父快照的可能：保守只定基线、不刷新侧边缓存倒计时并显式标 total_incomplete，
        // 避免伪造侧边缓存倒计时或静默输出漏算压缩消耗的假完整总量。
        if !had_baseline && base > 0 {
            self.total_incomplete = true;
            return;
        }
        self.total_incomplete |= gap;
        self.total = self.total.saturating_add(tokens);
        self.record_session_billing(model, last, &usage["serviceTier"], input, output, tokens, gap);
        if !model.is_empty() {
            let previous = self
                .cache
                .as_ref()
                .filter(|(_, name, _)| name == model)
                .and_then(|(_, _, expiry)| *expiry);
            let expiry = infer_cache_expiry("responses", model, &Value::Null, last, at, previous);
            self.cache = Some((at, model.to_owned(), expiry));
        }
    }

    pub(super) fn current_round_id(&self) -> Option<&str> {
        self.round.as_ref().map(|round| round.id.as_str())
    }

    /// 排队续发下一轮且新轮已切换 round 后，上一轮迟到的最终 tokenUsage 仍须推进侧边基线与总消耗，
    /// 不覆写新轮次的 round 视图，避免下一轮因 base > previous 触发永久 usage gap；
    /// 已通过 has_model_output 确认产生模型输出后，直接累加本步增量 tokens（不含父基线 base）。
    pub(super) fn observe_late_turn_usage(
        &mut self,
        usage: &Value,
        model: &str,
        at: u64,
        has_model_output: bool,
    ) {
        let last = &usage["last"];
        let (Some(native_total), Some(tokens), Some(input), Some(output)) = (
            count(&usage["total"]["totalTokens"]),
            count(&last["totalTokens"]),
            count(&last["inputTokens"]),
            count(&last["outputTokens"]),
        ) else {
            return;
        };
        if tokens == 0 || (input == 0 && output == 0) {
            return;
        }
        let Some(base) = native_total.checked_sub(tokens) else {
            return;
        };
        if self.native_total.is_none() && !has_model_output {
            self.native_total = self.native_total.max(Some(native_total));
            return;
        }
        if self.native_total.is_some_and(|previous| base < previous) {
            return;
        }
        let gap = self.native_total.is_some_and(|previous| base > previous);
        self.native_total = Some(native_total);
        self.total_incomplete |= gap;
        self.total = self.total.saturating_add(tokens);
        self.record_session_billing(model, last, &usage["serviceTier"], input, output, tokens, gap);
        if !model.is_empty() {
            let previous = self
                .cache
                .as_ref()
                .filter(|(_, name, _)| name == model)
                .and_then(|(_, _, expiry)| *expiry);
            let expiry = infer_cache_expiry("responses", model, &Value::Null, last, at, previous);
            self.cache = Some((at, model.to_owned(), expiry));
        }
    }

    pub(super) fn observe(&mut self, turn_id: &str, usage: &Value, model: &str, at: u64, has_model_output: bool) {
        let last = &usage["last"];
        let (Some(native_total), Some(tokens), Some(input), Some(output)) = (
            count(&usage["total"]["totalTokens"]),
            count(&last["totalTokens"]),
            count(&last["inputTokens"]),
            count(&last["outputTokens"]),
        ) else { return; };
        // 用户要求独立记账：只累加侧边当前轮次的请求用量；含父历史的原生累计值仅用于判重和检查缺口。
        // 压缩后的上下文估算只有 totalTokens（input=0, output=0），不算模型调用；
        // 对非标中转站（total != input + output）仍计入步数与总计，仅在计费拆分处严格校验相加一致。
        if tokens == 0 || (input == 0 && output == 0) { return; }
        let Some(base) = native_total.checked_sub(tokens) else { return; };
        // 仅在尚未建立任何侧边基线且无模型输出时，将首帧视作 fork 继承快照定基线；
        // 基线一旦确立（如先收到继承快照或先执行 /compact），后续新增调用（base >= previous）即使早于 item 帧也不得静默吞掉。
        if self.native_total.is_none() && !has_model_output {
            self.native_total = self.native_total.max(Some(native_total));
            return;
        }
        if self.native_total.is_some_and(|previous| base < previous) { return; }
        let gap = self.native_total.is_some_and(|previous| base > previous);
        self.native_total = Some(native_total);
        self.total_incomplete |= gap;
        self.total = self.total.saturating_add(tokens);
        self.record_session_billing(model, last, &usage["serviceTier"], input, output, tokens, gap);
        if self.round.as_ref().is_none_or(|round| round.id != turn_id) {
            self.round = Some(CodexSideRound {
                id: turn_id.to_owned(), cached_input: Some(0), ..Default::default()
            });
        }
        let round = self.round.as_mut().unwrap();
        round.input = round.input.saturating_add(input);
        round.output = round.output.saturating_add(output);
        round.tokens = round.tokens.saturating_add(tokens);
        round.steps += 1;
        round.cached_input = round
            .cached_input
            .zip(count(&last["cachedInputTokens"]).filter(|cached| *cached <= input))
            .map(|(total, cached)| total.saturating_add(cached));
        round.observed_at = at;
        round.incomplete |= gap;
        if input.checked_add(output) == Some(tokens) && round.billing_parts.len() < billing::MAX_PARTS {
            round.billing_parts.push(billing::responses_part(model, last, true, &usage["serviceTier"]));
        } else {
            round.billing_incomplete = true;
        }
        let previous = self.cache.as_ref().filter(|(_, name, _)| name == model)
            .and_then(|(_, _, expiry)| *expiry);
        let expiry = infer_cache_expiry("responses", model, &Value::Null, last, at, previous);
        self.cache = Some((at, model.to_owned(), expiry));
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn value(&self, turns: &[Value], first_token: Option<(String, u64)>) -> Value {
        self.value_at(turns, first_token, None)
    }

    pub(super) fn value_at(
        &self,
        turns: &[Value],
        first_token: Option<(String, u64)>,
        live_now_ms: Option<u64>,
    ) -> Value {
        let Some(round) = &self.round else { return Value::Null; };
        let Some(turn) = turns.iter().rev().find(|turn| turn["id"] == round.id) else {
            return Value::Null;
        };
        let start = codex_side_time(&turn["turnStartedAtMs"]).or_else(|| codex_side_time(&turn["startedAt"]));
        let speed_duration = count(&turn["durationMs"]).or_else(|| {
            let end = codex_side_time(&turn["turnCompletedAtMs"])
                .or_else(|| codex_side_time(&turn["completedAt"]))
                .unwrap_or(round.observed_at);
            end.checked_sub(start?)
        });
        // 临时侧边在明确活跃且当前轮次未终态时按实时墙钟推进本轮耗时，同时保留 speed_duration 作回退速度分母。
        let live_duration = live_now_ms.and_then(|now| {
            if turn["status"] != "inProgress"
                || count(&turn["durationMs"]).is_some()
                || codex_side_time(&turn["turnCompletedAtMs"]).is_some()
                || codex_side_time(&turn["completedAt"]).is_some()
            {
                return None;
            }
            now.checked_sub(start?).filter(|&ms| ms > 0)
        });
        let first_token = first_token.filter(|(id, _)| id == &round.id)
            .and_then(|(_, observed)| start.and_then(|start| observed.checked_sub(start)));
        let mut metrics = summary(
            "codex-side", &round.id,
            (!self.total_incomplete && self.total <= SAFE_INTEGER).then_some(self.total),
            (!round.incomplete && round.tokens <= SAFE_INTEGER)
                .then_some((round.input, round.output, round.tokens, round.steps)),
            speed_duration, first_token, round.cached_input,
        );
        if let Some(ms) = live_duration {
            metrics["durationMs"] = json!(ms);
        }
        if self.total_incomplete {
            // 覆盖先前已显示的合计；缺口不能沿用之前的数字当作当前总量。
            metrics["totalIncomplete"] = json!(true);
        }
        if let Some((at, model, expiry)) = &self.cache {
            add_native_cache_expiry(&mut metrics, Some(*at), model, *expiry);
        }
        billing::attach(&mut metrics, json!(round.billing_parts), !round.incomplete && !round.billing_incomplete);
        billing::attach_session(
            &mut metrics,
            json!(self.session_billing_parts),
            !self.total_incomplete && !self.session_billing_incomplete,
        );
        metrics
    }
}

#[derive(Clone, Default)]
struct CodexMetrics {
    model: String,
    service_tier: Value,
    billing_parts: Vec<Value>,
    billing_complete: bool,
    session_billing_parts: Vec<Value>,
    session_billing_incomplete: bool,
    tail_skipped: bool,
    cache_request: Value,
    cache_expiry: Option<CacheExpiry>,
    cache_observed_at: Option<u64>,
    turn_id: String,
    started: Option<u64>,
    ended: Option<u64>,
    observed: Option<u64>,
    total: Option<u64>,
    own_total: Option<u64>,
    own_complete: bool,
    previous_total: Option<u64>,
    input: u64,
    output: u64,
    cached_input: Option<u64>,
    tokens: u64,
    steps: u64,
}

impl CodexMetrics {
    fn consume(&mut self, line: &[u8]) {
        // 正文和图片不参与统计，不解析它们的大 JSON。
        if ![
            b"\"token_count\"".as_slice(),
            b"\"task_started\"",
            b"\"task_complete\"",
            b"\"task_completed\"",
            b"\"task_aborted\"",
            b"\"turn_aborted\"",
            b"\"turn_context\"",
        ]
        .iter()
        .any(|needle| line.windows(needle.len()).any(|part| part == *needle))
        {
            return;
        }
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        let payload = &row["payload"];
        if row["type"] == "turn_context" {
            if let Some(model) = payload["model"].as_str() {
                if self.model != model {
                    self.cache_expiry = None;
                    self.cache_observed_at = None;
                }
                self.model = model.to_owned();
                self.service_tier = payload.get("service_tier").or_else(|| payload.get("serviceTier"))
                    .cloned().unwrap_or(Value::Null);
                // 保留原生记录明确提供的保留策略；没有记录时按该模型默认值估算。
                self.cache_request = json!({});
                for field in ["prompt_cache_options", "prompt_cache_retention"] {
                    if let Some(value) = payload.get(field) {
                        self.cache_request[field] = value.clone();
                    }
                }
            }
            return;
        }
        if row["type"] != "event_msg" {
            return;
        }
        let at = timestamp(&row["timestamp"]);
        match payload["type"].as_str() {
            Some("task_started") => {
                let Some(id) = payload["turn_id"].as_str().filter(|id| !id.is_empty()) else {
                    return;
                };
                if self.turn_id != id {
                    self.turn_id = id.to_owned();
                    self.started = at;
                    self.ended = None;
                    self.observed = None;
                    self.input = 0;
                    self.output = 0;
                    self.cached_input = Some(0);
                    self.tokens = 0;
                    self.steps = 0;
                    self.billing_parts.clear();
                    self.billing_complete = true;
                }
            }
            Some("task_complete" | "task_completed" | "task_aborted" | "turn_aborted") => {
                if let Some(at) = at
                    && payload["turn_id"]
                        .as_str()
                        .is_none_or(|id| id == self.turn_id)
                {
                    self.ended = Some(at);
                }
            }
            Some("token_count") => {
                let info = &payload["info"];
                let Some(cumulative) = count(&info["total_token_usage"]["total_tokens"]) else {
                    return;
                };
                let last = &info["last_token_usage"];
                // 先识别并过滤纯上下文估测帧（如 input=0, output=0, total=887 或缺 input/output），
                // 放在更新 self.total / self.previous_total 之前，防止估测帧污染总计或占用去重槽位吞掉紧随其后的真实调用帧。
                // 对非标中转站（total != input+output）仍保留步数与累计，仅在计费拆分处严格校验相加一致。
                let real_call = count(&last["input_tokens"])
                    .zip(count(&last["output_tokens"]))
                    .zip(count(&last["total_tokens"]))
                    .and_then(|((input, output), tokens)| {
                        (tokens > 0 && (input > 0 || output > 0))
                            .then_some((input, output, tokens))
                    });
                let Some((input, output, tokens)) = real_call else {
                    return;
                };
                self.total = Some(cumulative);
                if self.previous_total == Some(cumulative) {
                    return;
                }
                self.previous_total = Some(cumulative);
                // 用户要求持久侧边统计不含父会话累计值；只累加此侧边原生 rollout 的实际模型调用。
                if !self.turn_id.is_empty() {
                    self.own_total = Some(self.own_total.unwrap_or(0).saturating_add(tokens));
                }
                if let Some(at) = at {
                    self.cache_observed_at = Some(at);
                    self.cache_expiry = infer_cache_expiry(
                        "responses",
                        &self.model,
                        &self.cache_request,
                        last,
                        at,
                        self.cache_expiry,
                    );
                }
                // 与 codex/sides.rs 保持一致：同轮在 task_complete/turn_aborted 后异步落盘的最终 token_count
                // 仍须计入本轮，直到下一次 task_started 才切换轮次。
                if !self.turn_id.is_empty() {
                    self.input = self.input.saturating_add(input);
                    self.output = self.output.saturating_add(output);
                    self.cached_input = self
                        .cached_input
                        .zip(count(&last["cached_input_tokens"]).filter(|cached| *cached <= input))
                        .map(|(total, cached)| total.saturating_add(cached));
                    self.tokens = self.tokens.saturating_add(tokens);
                    self.steps += 1;
                    self.observed = at;
                    if input.checked_add(output) == Some(tokens)
                        && self.billing_parts.len() < billing::MAX_PARTS
                    {
                        let part = billing::responses_part(
                            &self.model, last, false, &self.service_tier,
                        );
                        self.billing_parts.push(part.clone());
                        if self.session_billing_parts.len() < billing::MAX_PARTS {
                            self.session_billing_parts.push(part);
                        } else {
                            self.session_billing_incomplete = true;
                        }
                    } else {
                        self.billing_complete = false;
                        self.session_billing_incomplete = true;
                    }
                } else {
                    self.session_billing_incomplete = true;
                }
            }
            _ => {}
        }
    }

    #[cfg(test)]
    fn value(&self) -> Value {
        self.value_with_first_token(None)
    }

    fn value_with_first_token_at(
        &self,
        first_token: Option<(String, u64)>,
        live_turn: Option<&(String, u64)>,
    ) -> Value {
        let speed_duration = self
            .started
            .zip(self.ended.or(self.observed))
            .and_then(|(start, end)| end.checked_sub(start));
        // 仅当活跃连接确认当前轮次正在运行且尚未 task_complete 时，才用墙钟推进本轮耗时；
        // 绝不对崩溃残留 rollout 误算墙钟，同时保持 speed_duration 作为回退速度分母。
        let live_duration = if self.ended.is_none() {
            live_turn
                .filter(|(turn_id, _)| turn_id == &self.turn_id)
                .and_then(|(_, now)| self.started.and_then(|start| now.checked_sub(start)))
                .filter(|&ms| ms > 0)
        } else {
            None
        };
        let first_token = first_token
            .filter(|(turn_id, _)| turn_id == &self.turn_id)
            .and_then(|(_, observed)| self.started.and_then(|start| observed.checked_sub(start)));
        let mut metrics = summary(
            "codex-rollout",
            &self.turn_id,
            self.total,
            (self.steps > 0 && self.tokens <= SAFE_INTEGER).then_some((
                self.input,
                self.output,
                self.tokens,
                self.steps,
            )),
            speed_duration,
            first_token,
            self.cached_input,
        );
        if let Some(ms) = live_duration {
            metrics["durationMs"] = json!(ms);
        }
        add_native_cache_expiry(
            &mut metrics,
            self.cache_observed_at,
            &self.model,
            self.cache_expiry,
        );
        billing::attach(&mut metrics, json!(self.billing_parts), self.billing_complete);
        billing::attach_session(
            &mut metrics,
            json!(self.session_billing_parts),
            !self.tail_skipped && !self.session_billing_incomplete,
        );
        metrics
    }

    #[cfg(test)]
    fn value_with_first_token(&self, first_token: Option<(String, u64)>) -> Value {
        self.value_with_first_token_at(first_token, None)
    }

    #[cfg(test)]
    fn value_for_thread(&self, first_token: Option<(String, u64)>, attached: bool) -> Value {
        self.value_for_thread_at(first_token, attached, None)
    }

    fn value_for_thread_at(
        &self,
        first_token: Option<(String, u64)>,
        attached: bool,
        live_turn: Option<&(String, u64)>,
    ) -> Value {
        let mut value = self.value_with_first_token_at(first_token, live_turn);
        if attached {
            value["source"] = json!("codex-side");
            value["totalTokens"] = if self.own_complete {
                json!(self.own_total.filter(|total| *total <= SAFE_INTEGER))
            } else {
                // 持久侧边仅覆盖尾部历史时显式标 totalIncomplete，防止前端保留旧缓存总量。
                value["totalIncomplete"] = json!(true);
                Value::Null
            };
            billing::attach_session(
                &mut value,
                json!(self.session_billing_parts),
                self.own_complete && !self.session_billing_incomplete,
            );
        }
        value
    }
}

#[derive(Clone)]
struct Cached {
    len: u64,
    modified: Option<SystemTime>,
    offset: u64,
    tail: Vec<u8>,
    parser: CodexMetrics,
    accessed: Instant,
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn codex(home: &Path, id: &str, first_token: Option<(String, u64)>) -> Value {
    codex_thread_live(home, id, first_token, false, None)
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn codex_thread(home: &Path, id: &str, first_token: Option<(String, u64)>, attached: bool) -> Value {
    codex_thread_live(home, id, first_token, attached, None)
}

pub(super) fn codex_thread_live(
    home: &Path,
    id: &str,
    first_token: Option<(String, u64)>,
    attached: bool,
    live_turn: Option<(String, u64)>,
) -> Value {
    let Some(path) = super::context_usage::rollout_path(home, id) else {
        return Value::Null;
    };
    with_cache_expiry(
        read_codex_kind(&path, first_token, attached, live_turn.as_ref()).unwrap_or(Value::Null),
        id,
    )
}

#[cfg(test)]
fn read_codex(path: &Path) -> std::io::Result<Value> {
    read_codex_with_first_token(path, None)
}

#[cfg(test)]
fn read_codex_with_first_token(
    path: &Path,
    first_token: Option<(String, u64)>,
) -> std::io::Result<Value> {
    read_codex_kind(path, first_token, false, None)
}

fn read_codex_kind(
    path: &Path,
    first_token: Option<(String, u64)>,
    attached: bool,
    live_turn: Option<&(String, u64)>,
) -> std::io::Result<Value> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut file = File::open(path)?;
    let metadata = file.metadata()?;
    let (len, modified) = (metadata.len(), metadata.modified().ok());
    let cached = {
        let mut guard = cache
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(entry) = guard.get_mut(path) {
            entry.accessed = Instant::now();
            Some(entry.clone())
        } else {
            None
        }
    };
    let base_snapshot = cached
        .as_ref()
        .map(|entry| (entry.len, entry.modified, entry.offset));
    if let Some(entry) = &cached
        && entry.len == len
        && entry.modified == modified
    {
        return Ok(entry.parser.value_for_thread_at(first_token, attached, live_turn));
    }
    let mut parser = CodexMetrics::default();
    let mut offset = len.saturating_sub(MAX_READ_BYTES);
    parser.own_complete = offset == 0;
    parser.tail_skipped = offset > 0;
    let mut previous_tail = Vec::new();
    if let Some(entry) = cached
        && len > entry.len
        && len.saturating_sub(entry.offset) <= MAX_READ_BYTES
        && (entry.offset == 0 || !entry.tail.is_empty())
    {
        file.seek(SeekFrom::Start(
            entry.offset.saturating_sub(entry.tail.len() as u64),
        ))?;
        let mut tail = vec![0; entry.tail.len()];
        file.read_exact(&mut tail)?;
        if tail == entry.tail {
            offset = entry.offset;
            parser = entry.parser;
            previous_tail = entry.tail;
        }
    }
    let skip_first = if offset > 0 {
        file.seek(SeekFrom::Start(offset - 1))?;
        let mut previous = [0];
        file.read_exact(&mut previous)?;
        previous[0] != b'\n'
    } else {
        false
    };
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    // 按本次观测的 len 截顶读取，避免并发追加造成 entry.offset > entry.len 破坏后续增量判断。
    let read_limit = len.saturating_sub(offset).min(MAX_READ_BYTES);
    file.take(read_limit).read_to_end(&mut bytes)?;
    let start = if skip_first {
        bytes
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(bytes.len(), |index| index + 1)
    } else {
        0
    };
    let end = bytes
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(start, |index| index + 1);
    for line in bytes[start..end].split(|byte| *byte == b'\n') {
        parser.consume(line);
    }
    let parsed = offset + end as u64;
    // 末尾仅有未换行半行（end == 0）时保留原有尾部校验字节，避免覆写为空切片导致后续重写检测失效。
    let tail = if end == 0 {
        previous_tail
    } else if end >= 128 {
        bytes[end - 128..end].to_vec()
    } else {
        let mut combined = previous_tail;
        combined.extend_from_slice(&bytes[..end]);
        let keep_from = combined.len().saturating_sub(128);
        combined[keep_from..].to_vec()
    };
    let result = parser.value_for_thread_at(first_token, attached, live_turn);
    let mut cache = cache.lock().unwrap_or_else(|error| error.into_inner());
    if cache.len() >= CACHE_CAPACITY
        && !cache.contains_key(path)
        && let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.accessed)
            .map(|(path, _)| path.clone())
    {
        cache.remove(&oldest);
    }
    // 乐观并发写回：若本次读盘期间无其他线程更新该 key，无论文件变长、截断或重写均须写回新条目；
    // 仅当期间已被其他线程改写时，才按更新的 modified / len / offset 避免旧读覆盖新读。
    let current_snapshot = cache
        .get(path)
        .map(|existing| (existing.len, existing.modified, existing.offset));
    let should_store = current_snapshot == base_snapshot
        || cache.get(path).is_none_or(|existing| {
            modified > existing.modified
                || (modified == existing.modified
                    && (existing.len < len || (existing.len == len && existing.offset <= parsed)))
        });
    if should_store {
        cache.insert(
            path.to_owned(),
            Cached {
                len,
                modified,
                offset: parsed,
                tail,
                parser,
                accessed: Instant::now(),
            },
        );
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn request(id: &str, input: u64, output: u64) -> Value {
        json!({"type":"assistant","timestampMs":2000,
            "message":{"id":id,"model":"native-model","usage":{
                "input_tokens":input,"output_tokens":output,"cache_read_input_tokens":20,
                "cache_creation_input_tokens":30}}})
    }

    fn turn(id: &str) -> Value {
        json!({"id":id,"turnStartedAtMs":1000,"turnCompletedAtMs":3000,
            "items":[{"type":"userMessage"}]})
    }

    #[test]
    fn generation_timing_counts_only_output_spans_and_rejects_unknown_clock_and_scope() {
        use crate::generation_metrics::GenerationTiming;
        let mut timing = GenerationTiming::new("turn");
        assert_eq!(timing.duration(), None);
        timing.token(1000);
        assert_eq!(timing.duration(), Some(0));
        timing.token(1500);
        timing.boundary();
        timing.token(50000);
        timing.token(50020);
        assert_eq!(timing.duration(), Some(520));
        let saved = serde_json::to_value(&timing).unwrap();
        let mut recovered: GenerationTiming = serde_json::from_value(saved).unwrap();
        recovered.disconnect();
        assert_eq!(recovered.duration(), None);
        timing.finish();
        timing.token(999999);
        timing.disconnect();
        assert_eq!(timing.duration(), Some(520));
        let mut wrong = json!({"turnId":"next"});
        timing.apply(&mut wrong);
        assert!(wrong["generationDurationMs"].is_null());
        let mut backwards = GenerationTiming::new("turn");
        backwards.token(3000); backwards.token(2000); backwards.finish();
        assert_eq!(backwards.duration(), None);
    }

    #[test]
    fn generation_timing_apply_prefers_settled_speed_and_preserves_fallback_when_unavailable() {
        use crate::generation_metrics::GenerationTiming;
        let mut timing = GenerationTiming::new("turn");
        timing.token(1_000);
        timing.token(2_000);
        timing.boundary();
        // 活跃未封口段拉长到 10s，但弹窗生成耗时与速度分母保持同一已封口口径（1s），避免出现显示与速度自相矛盾。
        timing.token(50_000);
        timing.token(60_000);
        let mut metrics = json!({"turnId":"turn","outputTokens":100,"tokensPerSecond":5.0});
        timing.apply(&mut metrics);
        assert_eq!(metrics["generationDurationMs"], 1_000);
        assert_eq!(metrics["tokensPerSecond"], 100.0);

        // 生成耗时为 0ms（单帧输出）或断线失效时，绝不隐藏已有回退速度。
        let mut zero_timing = GenerationTiming::new("turn");
        zero_timing.token(1_000);
        zero_timing.finish();
        let mut preserved = json!({"turnId":"turn","outputTokens":100,"tokensPerSecond":12.5});
        zero_timing.apply(&mut preserved);
        assert_eq!(preserved["generationDurationMs"], 0);
        assert_eq!(preserved["tokensPerSecond"], 12.5);

        // R1-P1-1：第 1 步单分片封口（completed_ms=0）后第 2 步正在流式输出 5000ms 未结算，
        // 弹窗生成耗时保持已封口 0ms，不得拿第 2 步活跃流式段充当第 1 步已结算 outputTokens 的分母，应保留回退速度。
        let mut single_chunk_then_stream = GenerationTiming::new("turn");
        single_chunk_then_stream.token(1_000);
        single_chunk_then_stream.boundary();
        single_chunk_then_stream.token(10_000);
        single_chunk_then_stream.token(15_000);
        let mut m1 = json!({"turnId":"turn","outputTokens":50,"tokensPerSecond":25.0});
        single_chunk_then_stream.apply(&mut m1);
        assert_eq!(m1["generationDurationMs"], 0);
        assert_eq!(m1["tokensPerSecond"], 25.0);

        // R1-P1-1：第 1 步纯工具无文本分片（segments=0）后第 2 步流式 5000ms 未结算，
        // 无已封口段时不暴露未结算 generationDurationMs，同样保留回退速度。
        let mut tool_only_then_stream = GenerationTiming::new("turn");
        tool_only_then_stream.token(10_000);
        tool_only_then_stream.token(15_000);
        let mut m2 = json!({"turnId":"turn","outputTokens":50,"tokensPerSecond":25.0});
        tool_only_then_stream.apply(&mut m2);
        assert!(m2["generationDurationMs"].is_null());
        assert_eq!(m2["tokensPerSecond"], 25.0);
    }

    #[test]
    fn generation_timing_paired_steps_skip_silent_tool_steps_and_burst_noise() {
        use crate::generation_metrics::{GenerationTiming, compute_paired_speed};
        // 参考 CC Switch + OpenCode PR #64318 门槛：过滤 0ms 单包突发、短回复与 >3,000 tk/s 隐藏思考/攒包突发样本，仅用稳定步骤汇总。
        let (speed, ms) = compute_paired_speed(&[
            (15, 200),      // < 100 token 短步骤，在存在稳定步骤时不参与拉偏
            (500, 0),       // 0ms 单包突发，剔除
            (400, 100),     // 4,000 tk/s 隐藏思考后短窗口突发，超过 3,000 tk/s 上限，剔除
            (400, 4_000),   // 稳定步骤 1：100 tk/s
            (600, 6_000),   // 稳定步骤 2：100 tk/s
        ])
        .unwrap();
        assert_eq!(ms, 10_000);
        assert_eq!(speed, 100.0);

        // 整轮均为短回复（无步达到 100 token）时放宽输出门槛，仍返回真实速度而非隐藏。
        let (short_speed, short_ms) = compute_paired_speed(&[(40, 500), (20, 0)]).unwrap();
        assert_eq!(short_ms, 500);
        assert_eq!(short_speed, 80.0);

        // Codex 按步配对：静默纯工具步（无流式分片）分子分母同步跳过，工具参数尾边界计入当步，
        // 后续工具执行耗时绝不混入。
        let mut timing = GenerationTiming::new("turn");
        // 第 1 步：思考 1s + 生成工具参数 3s（在 t=5000 发起工具调用）+ 输出 400 token
        timing.token(1_000);
        timing.token(2_000);
        timing.end_at_tool_dispatch(5_000);
        // 同步并行第 2 个工具发起为空操作
        timing.end_at_tool_dispatch(5_050);
        timing.settle_codex_step(Some(10_000), Some(400));
        // 重复帧按 totalTokens 去重
        timing.settle_codex_step(Some(10_000), Some(400));
        // 第 2 步：静默纯工具步（无 delta，直接发起工具并结算 2,000 token）
        timing.end_at_tool_dispatch(20_000);
        timing.settle_codex_step(Some(20_000), Some(2_000));
        // 第 3 步：正文回复 6s，输出 600 token
        timing.token(30_000);
        timing.token(36_000);
        timing.settle_codex_step(Some(30_000), Some(600));
        timing.finish();
        let mut metrics = json!({"turnId":"turn","outputTokens":3_000,"tokensPerSecond":10.0});
        timing.apply(&mut metrics);
        assert_eq!(metrics["generationDurationMs"], 10_000);
        // 仅配对第 1 步 (400 / 4s) 与第 3 步 (600 / 6s) = 100 tk/s，不会被第 2 步静默 2000 token 虚高成 300 tk/s。
        assert_eq!(metrics["tokensPerSecond"], 100.0);
    }

    #[test]
    fn claude_paired_speed_excludes_unmeasured_and_zero_ms_steps() {
        let mut live = json!({"id":"t1","status":"inProgress","turnStartedAtMs":1_000,
            "_nativeUserId":"u1","items":[{"type":"userMessage"}]});
        observe_claude(&mut live, &request("req-1", 100, 400));
        observe_claude(&mut live, &request("req-2", 100, 300));
        observe_claude(&mut live, &request("req-3", 100, 600));
        let mut turns = vec![live];
        // req-1 已结算 (400 / 4s)，req-2 单包 0ms 突发，req-3 尚在运行未有计时：
        // 速度应按已配对有效步 req-1 计算 100 tk/s，不被 req-2/req-3 虚高；generationDurationMs 因缺 req-3 保持隐藏。
        let partial = json!({"session_id":"s1","messages":[
            {"message_id":"req-1","duration_ms":4_000},
            {"message_id":"req-2","duration_ms":0}
        ]});
        observe_claude_generation_timings(&mut turns, &partial, "s1");
        let mid = claude_at(&turns, Some(20_000));
        assert!(mid["generationDurationMs"].is_null());
        assert_eq!(mid["tokensPerSecond"], 100.0);

        // req-3 结算 (600 / 6s) 后：全轮 generationDurationMs = 10s，速度仍为 (400+600)/10s = 100 tk/s（剔除 0ms 的 req-2）。
        let done = json!({"session_id":"s1","messages":[
            {"message_id":"req-1","duration_ms":4_000},
            {"message_id":"req-2","duration_ms":0},
            {"message_id":"req-3","duration_ms":6_000}
        ]});
        observe_claude_generation_timings(&mut turns, &done, "s1");
        let finished = claude_at(&turns, Some(20_000));
        assert_eq!(finished["generationDurationMs"], 10_000);
        assert_eq!(finished["tokensPerSecond"], 100.0);
    }

    #[test]
    fn claude_speed_uses_generation_duration_and_live_duration_advances_with_wall_clock() {
        let mut live = json!({"id":"t1","status":"inProgress","turnStartedAtMs":1_000,
            "_nativeUserId":"u1","items":[{"type":"userMessage"}]});
        observe_claude(&mut live, &request("req-1", 100, 50));
        // 无生成耗时时：运行中 durationMs 随实时墙钟推进，回退速度仍使用 observed - start (2000 - 1000 = 1s -> 50tk/s)。
        let fallback = claude_at(&[live.clone()], Some(61_000));
        assert_eq!(fallback["durationMs"], 60_000);
        assert_eq!(fallback["tokensPerSecond"], 50.0);

        // R1-P1-3：已结束/中断但缺终态时间戳的旧轮次，即使传入 live_now_ms 也绝不能覆写为墙钟。
        let mut stopped = live.clone();
        stopped["status"] = json!("interrupted");
        let stopped_metrics = claude_at(&[stopped], Some(999_000));
        assert_eq!(stopped_metrics["durationMs"], 1_000);

        // 有完整生成耗时（500ms）时：速度升级为 50 / 0.5s = 100tk/s，且本轮耗时仍为 60s。
        let receipt = json!({"session_id":"s1","messages":[{"message_id":"req-1","duration_ms":500}]});
        let mut with_gen = vec![live];
        observe_claude_generation_timings(&mut with_gen, &receipt, "s1");
        let upgraded = claude_at(&with_gen, Some(61_000));
        assert_eq!(upgraded["durationMs"], 60_000);
        assert_eq!(upgraded["generationDurationMs"], 500);
        assert_eq!(upgraded["tokensPerSecond"], 100.0);
    }

    #[test]
    fn codex_live_duration_requires_active_turn_gate_and_preserves_fallback_speed() {
        // R1-P1-5：Codex rollout 主会话仅在 live_turn 匹配且未 ended 时推进墙钟；崩溃残留（None）绝不误算。
        let mut parser = CodexMetrics::default();
        parser.consume(br#"{"type":"event_msg","timestamp":"1970-01-01T00:00:01Z","payload":{"type":"task_started","turn_id":"t-live"}}"#);
        parser.consume(br#"{"type":"event_msg","timestamp":"1970-01-01T00:00:03Z","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":150},"last_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":50,"total_tokens":150}}}}"#);
        let crashed = parser.value_with_first_token_at(None, None);
        assert_eq!(crashed["durationMs"], 2_000);
        assert_eq!(crashed["tokensPerSecond"], 25.0);
        let live = parser.value_with_first_token_at(None, Some(&("t-live".into(), 61_000)));
        assert_eq!(live["durationMs"], 60_000);
        assert_eq!(live["tokensPerSecond"], 25.0, "墙钟推进不得稀释回退速度分母");

        // Codex 临时侧边仅在 live_now_ms=Some 且 status==inProgress 时推进墙钟。
        let mut side = CodexSideMetrics::default();
        side.observe("st1", &json!({"total":{"totalTokens":150},"last":{"inputTokens":100,"cachedInputTokens":0,"outputTokens":50,"totalTokens":150}}), "gpt-5", 3_000, true);
        let turns = vec![json!({"id":"st1","status":"inProgress","turnStartedAtMs":1_000})];
        let side_live = side.value_at(&turns, None, Some(61_000));
        assert_eq!(side_live["durationMs"], 60_000);
        assert_eq!(side_live["tokensPerSecond"], 25.0);
        let side_idle = side.value_at(&turns, None, None);
        assert_eq!(side_idle["durationMs"], 2_000);
    }

    #[test]
    fn generation_timing_claude_requires_each_native_response_and_survives_history_refresh() {
        let mut current = turn("web-turn");
        current["_nativeUserId"] = json!("native-user");
        observe_claude(&mut current, &request("request-a", 10, 1));
        observe_claude(&mut current, &request("request-b", 20, 2));
        let mut turns = vec![current];
        let partial = json!({"session_id":"session","messages":[{"message_id":"request-a","duration_ms":137}]});
        observe_claude_generation_timings(&mut turns, &partial, "other");
        assert!(claude(&turns)["generationDurationMs"].is_null());
        observe_claude_generation_timings(&mut turns, &partial, "session");
        assert!(claude(&turns)["generationDurationMs"].is_null());
        let final_receipt = json!({"session_id":"session","messages":[{"message_id":"request-a","duration_ms":137},
            {"message_id":"request-b","duration_ms":63},{"message_id":"unrelated","duration_ms":9999}]});
        observe_claude_generation_timings(&mut turns, &final_receipt, "session");
        assert_eq!(claude(&turns)["generationDurationMs"], 200);
        observe_claude_generation_timings(&mut turns, &final_receipt, "session");
        assert_eq!(claude(&turns)["generationDurationMs"], 200);
        let mut refreshed = turns.clone();
        refreshed[0].as_object_mut().unwrap().remove("_metricsGenerationRequests");
        retain_claude_generation_timings(&mut refreshed, &turns);
        assert_eq!(claude(&refreshed)["generationDurationMs"], 200);
        observe_claude(&mut refreshed[0], &request("request-c", 1, 1));
        assert!(claude(&refreshed)["generationDurationMs"].is_null());
    }

    fn event(kind: &str, at: &str, fields: Value) -> Value {
        let mut payload = fields;
        payload["type"] = json!(kind);
        json!({"type":"event_msg","timestamp":at,"payload":payload})
    }

    fn usage(total: u64, last: u64) -> Value {
        event(
            "token_count",
            "2026-11-13T00:00:02Z",
            json!({"info":{"total_token_usage":{"total_tokens":total},
                "last_token_usage":{"total_tokens":last,"input_tokens":last-20,"output_tokens":20,
                    "cached_input_tokens":(last-20)/2}}}),
        )
    }

    #[test]
    fn session_metrics_llm_duration_needs_the_same_session_user_and_complete_request_set() {
        let mut turn = turn("web-id");
        turn["_nativeUserId"] = json!("native-user");
        observe_claude(&mut turn, &request("message-a", 10, 1));
        observe_claude(&mut turn, &request("message-b", 20, 2));
        let receipt = json!({"session_id":"session","user_id":"native-user","duration_ms":137,
            "message_ids":["message-b","message-a"]});
        let apply = |old: &[Value], receipt: &Value, session: &str, t: &Value| {
            let mut current = vec![t.clone()];
            retain_claude_api_timings(&mut current, old);
            if let Some((index, ms)) = claude_api_timing_update(&current, receipt, session) {
                current[index]["_metricsLlmDurationMs"] = json!(ms);
            }
            current
        };
        let ok = apply(&[], &receipt, "session", &turn);
        assert_eq!(claude(&ok)["llmDurationMs"], 137);
        assert_eq!(claude_api_timing_update(&ok, &receipt, "session"), None);
        assert_eq!(claude(&apply(&ok, &Value::Null, "session", &turn))["llmDurationMs"], 137);
        assert!(claude(&apply(&[], &receipt, "other", &turn))["llmDurationMs"].is_null());
        for (key, value) in [
            ("user_id", json!("other")), ("message_ids", json!(["message-b"])),
            ("message_ids", json!(["message-a","message-a"])), ("duration_ms", json!(-1)),
        ] {
            let mut bad = receipt.clone();
            bad[key] = value;
            assert!(claude(&apply(&[], &bad, "session", &turn))["llmDurationMs"].is_null());
        }
        observe_claude(&mut turn, &request("new-message", 30, 3));
        assert!(claude(&apply(&ok, &receipt, "session", &turn))["llmDurationMs"].is_null());
    }

    #[test]
    fn session_metrics_claude_cache_ttl_comes_from_native_usage_and_replay_does_not_extend_it() {
        let mut current = turn("cache");
        let mut row = request("cache-request", 100, 40);
        row["message"]["model"] = json!("claude-haiku-5-5");
        row["message"]["usage"]["cache_creation"] = json!({"ephemeral_1h_input_tokens":30});
        observe_claude(&mut current, &row);
        let first = claude(&[current.clone()]);
        assert_eq!(first["cacheExpiresAtMs"], 2000 + 3_600_000);
        assert_eq!(first["cacheExpirySource"], "response");
        row["timestampMs"] = json!(100_000);
        observe_claude(&mut current, &row);
        let replay = claude(&[current]);
        assert_eq!(replay["cacheExpiresAtMs"], first["cacheExpiresAtMs"]);
        assert_eq!(
            replay["cacheRemainingMs"], 0,
            "旧记录已过期，不能因读取旧历史重新激活缓存"
        );
    }

    #[test]
    fn session_metrics_old_proxy_observation_cannot_override_another_turn_model_or_new_native_response()
     {
        let mut snapshot = SessionCacheExpiry {
            expiry: None,
            model: "gpt-6.1-sol".into(),
            turn_id: Some("turn".into()),
            completed_at_ms: 1000,
        };
        assert!(proxy_cache_matches(
            &json!({"turnId":"turn","cacheModel":"gpt-6.1-sol"}),
            &snapshot
        ));
        assert!(!proxy_cache_matches(
            &json!({"turnId":"next","cacheModel":"gpt-6.1-sol"}),
            &snapshot
        ));
        assert!(!proxy_cache_matches(
            &json!({"turnId":"turn","cacheModel":"claude-haiku-5-5"}),
            &snapshot
        ));
        snapshot.turn_id = None;
        assert!(!proxy_cache_matches(
            &json!({"cacheModel":"gpt-6.1-sol","cacheObservedAtMs":2000}),
            &snapshot
        ));
        snapshot.turn_id = Some("turn".into());
        assert!(!proxy_cache_matches(
            &json!({"turnId":"turn","cacheModel":"gpt-6.1-sol",
            "cacheObservedAtMs":2000,"cacheExpirySource":"response"}),
            &snapshot
        ));
    }

    #[test]
    fn session_metrics_claude_new_unknown_cache_result_does_not_inherit_an_old_models_ttl() {
        let mut previous = turn("previous");
        let mut row = request("previous-request", 100, 40);
        row["message"]["usage"]["cache_creation"] = json!({"ephemeral_1h_input_tokens":30});
        observe_claude(&mut previous, &row);
        let mut current = turn("new-model");
        row["message"]["id"] = json!("new-request");
        row["message"]["usage"]
            .as_object_mut()
            .unwrap()
            .remove("cache_creation");
        row["timestampMs"] = json!(3000);
        observe_claude(&mut current, &row);
        assert!(claude(&[previous, current])["cacheExpiresAtMs"].is_null());
    }

    #[test]
    fn session_metrics_codex_native_model_default_and_request_hint_keep_original_timestamp() {
        let mut parser = CodexMetrics::default();
        parser.consume(
            json!({"type":"turn_context","payload":{"model":"gpt-6.1-sol"}})
                .to_string()
                .as_bytes(),
        );
        let row = usage(2000, 1400);
        parser.consume(row.to_string().as_bytes());
        let at = timestamp(&row["timestamp"]).unwrap();
        assert_eq!(parser.value()["cacheExpiresAtMs"], at + 1_800_000);
        parser.consume(row.to_string().as_bytes());
        assert_eq!(parser.value()["cacheExpiresAtMs"], at + 1_800_000);
        parser.consume(json!({"type":"turn_context","payload":{"model":"gpt-5.5","prompt_cache_retention":"in_memory"}}).to_string().as_bytes());
        parser.consume(usage(4000, 1400).to_string().as_bytes());
        assert_eq!(parser.value()["cacheExpiresAtMs"], at + 300_000);
        assert_eq!(parser.value()["cacheExpirySource"], "request");
    }

    #[test]
    fn session_metrics_codex_side_cache_uses_own_model_and_does_not_renew_replayed_usage() {
        let current = json!({"id":"side-turn"});
        let usage = json!({"total":{"totalTokens":12053},"last":{
            "inputTokens":2048,"cachedInputTokens":1024,"outputTokens":5,"totalTokens":2053}});
        let mut side = CodexSideMetrics::default();
        side.observe("side-turn", &usage, "gpt-6.1-sol", 1000, true);
        side.observe("side-turn", &usage, "gpt-6.1-sol", 100_000, true);
        let metrics = side.value(&[current], None);
        assert_eq!(metrics["cacheExpiresAtMs"], 1000 + 1_800_000);
        assert_eq!(metrics["totalTokens"], 2053);
        assert_eq!(metrics["steps"], 1);
    }

    #[test]
    fn session_metrics_codex_side_sums_only_last_usage_and_deduplicates_native_totals() {
        let current = json!({"id":"side-turn","startedAt":1,"completedAt":5,
            "tokenUsage":{"total":{"totalTokens":999999}},"items":[{"type":"userMessage"}]});
        let mut side = CodexSideMetrics::default();
        for (cumulative, input, cached, output) in [
            (100140, 100, 20, 40),
            (100140, 100, 20, 40),
            (100400, 200, 100, 60),
        ] {
            side.observe("side-turn",
                &json!({"total":{"totalTokens":cumulative},"last":{
                    "inputTokens":input,"cachedInputTokens":cached,"outputTokens":output,"totalTokens":input+output}}),
                "", 3000, true);
        }
        let value = side.value(&[current], Some(("side-turn".into(), 2000)));
        assert_eq!(value["source"], "codex-side");
        assert_eq!(value["totalTokens"], 400);
        assert_eq!(value["turnTokens"], 400);
        assert_eq!(value["steps"], 2);
        assert_eq!(value["tokensPerSecond"], 25.0);
        assert_eq!(value["firstTokenMs"], 1000);
        assert_eq!(value["cacheHitRate"], 0.4);
    }

    #[test]
    fn session_metrics_codex_side_missing_cache_does_not_hide_other_usage() {
        let current = json!({"id":"side-turn","startedAt":1,"items":[{"type":"userMessage"}]});
        let mut side = CodexSideMetrics::default();
        side.observe("side-turn", &json!({"total":{"totalTokens":1140},"last":{
            "inputTokens":100,"outputTokens":40,"totalTokens":140}}), "", 3000, true);
        let value = side.value(&[current], None);
        assert_eq!(value["turnTokens"], 140);
        assert_eq!(value["durationMs"], 2000);
        assert!(value["cacheHitRate"].is_null());
    }

    #[test]
    fn session_metrics_codex_side_skips_context_estimates_and_flags_usage_gaps() {
        let turns = [json!({"id":"first"}), json!({"id":"second"}), json!({"id":"third"})];
        let mut side = CodexSideMetrics::default();
        let usage = |total| json!({"total":{"totalTokens":total},
            "last":{"inputTokens":100,"outputTokens":40,"totalTokens":140}});
        side.observe("first", &usage(1140), "", 1000, true);
        side.observe("second", &json!({"total":{"totalTokens":1140},
            "last":{"inputTokens":0,"outputTokens":0,"totalTokens":887}}), "", 1200, true);
        assert_eq!(side.value(&turns, None)["turnId"], "first");
        side.observe("second", &usage(1420), "", 2000, true);
        assert!(side.value(&turns, None)["totalTokens"].is_null());
        assert!(side.value(&turns, None)["turnTokens"].is_null());
        side.observe("third", &usage(1560), "", 3000, true);
        assert!(side.value(&turns, None)["totalTokens"].is_null());
        assert_eq!(side.value(&turns, None)["turnTokens"], 140);
    }

    #[test]
    fn session_metrics_claude_counts_model_calls_once_per_native_request() {
        let mut current = turn("first");
        let row = request("same-request", 100, 40);
        observe_claude(&mut current, &row);
        observe_claude(&mut current, &row);
        observe_claude(&mut current, &request("same-request", 100, 10));
        let value = claude(&[current]);
        assert_eq!(value["steps"], 1);
        assert_eq!(value["turnTokens"], 190);
        assert_eq!(value["tokensPerSecond"], 20.0);
        assert_eq!(value["cacheHitRate"], 20.0 / 150.0);
    }

    #[test]
    fn session_metrics_claude_first_token_uses_only_real_stream_delta() {
        let mut current = turn("stream");
        for (at, text) in [(1240, "首"), (1300, "个")] {
            observe_claude(
                &mut current,
                &json!({"type":"stream_event","timestampMs":at,
                "event":{"type":"content_block_delta","delta":{"type":"text_delta","text":text}}}),
            );
        }
        observe_claude(&mut current, &request("request", 100, 40));
        let value = claude(&[current.clone()]);
        assert_eq!(value["firstTokenMs"], 240);
        assert_eq!(value["cacheHitRate"], 20.0 / 150.0);

        let mut historical = turn("historical");
        observe_claude(&mut historical, &request("complete-only", 100, 40));
        assert!(claude(&[historical])["firstTokenMs"].is_null());
    }

    #[test]
    fn session_metrics_claude_missing_cache_field_hides_only_the_rate() {
        let mut current = turn("missing-cache");
        let mut row = request("request", 100, 40);
        row["message"]["usage"]
            .as_object_mut()
            .unwrap()
            .remove("cache_read_input_tokens");
        observe_claude(&mut current, &row);
        let value = claude(&[current]);
        assert_eq!(value["turnTokens"], 170);
        assert!(value["cacheHitRate"].is_null());
    }

    #[test]
    fn session_metrics_claude_iterations_replace_top_level_and_preserve_cache_tokens() {
        let mut current = turn("iterations");
        let mut row = request("request", 9000, 9000);
        row["message"]["usage"]["iterations"] = json!([
            {"type":"message","input_tokens":100,"output_tokens":20,"cache_read_input_tokens":50},
            {"type":"compaction","input_tokens":10,"output_tokens":5},
            {"type":"advisor_message","input_tokens":9999,"output_tokens":9999}
        ]);
        observe_claude(&mut current, &row);
        let value = claude(&[current]);
        assert_eq!(value["steps"], 3);
        assert_eq!(value["turnTokens"], 20183);
        assert_eq!(value["totalTokens"], 20183);
    }

    #[test]
    fn session_metrics_claude_new_turn_does_not_relabel_previous_turn_usage() {
        let mut previous = turn("previous");
        observe_claude(&mut previous, &request("one", 100, 40));
        let next = turn("next");
        let value = claude(&[previous, next]);
        assert_eq!(value["totalTokens"], 190);
        assert_eq!(value["turnId"], "next");
        assert!(value["turnTokens"].is_null());
        assert!(value["steps"].is_null());
        assert!(value["tokensPerSecond"].is_null());
    }

    #[test]
    fn session_metrics_claude_split_message_keeps_input_and_final_output_without_counting_twice() {
        let mut current = turn("split");
        observe_claude(&mut current, &request("same", 100, 0));
        observe_claude(&mut current, &request("same", 0, 40));
        let value = claude(&[current]);
        assert_eq!(value["steps"], 1);
        assert_eq!(value["inputTokens"], 150);
        assert_eq!(value["outputTokens"], 40);
        assert_eq!(value["turnTokens"], 190);
        let detail = billing::with_prices(value, &Value::Null);
        assert_eq!(detail["billing"]["rows"][0]["tokens"], 100);
        assert_eq!(detail["billing"]["rows"][1]["tokens"], 40);
        assert_eq!(detail["billing"]["rows"][2]["tokens"], 20);
        assert_eq!(detail["billing"]["rows"][3]["tokens"], 30);
        assert!(detail["billing"]["totalCostUsd"].is_null());
    }

    #[test]
    fn session_metrics_codex_keeps_model_and_tier_for_each_native_call() {
        let mut parser = CodexMetrics::default();
        for row in [
            event("task_started", "2026-11-27T00:00:00Z", json!({"turn_id":"turn"})),
            json!({"type":"turn_context","payload":{"model":"first-model","service_tier":"priority"}}),
            usage(200, 200),
            json!({"type":"turn_context","payload":{"model":"second-model","service_tier":"flex"}}),
            usage(500, 300),
            usage(500, 300),
        ] {
            parser.consume(&serde_json::to_vec(&row).unwrap());
        }
        let value = parser.value();
        assert_eq!(value["_billingParts"].as_array().unwrap().len(), 2);
        assert_eq!(value["_billingParts"][0]["model"], "first-model");
        assert_eq!(value["_billingParts"][0]["serviceTier"], "priority");
        assert_eq!(value["_billingParts"][1]["model"], "second-model");
        assert_eq!(value["_billingParts"][1]["serviceTier"], "flex");
        assert_eq!(billing::parts_total(&value["_billingParts"]), Some(500));
    }

    #[test]
    fn session_metrics_codex_attached_total_excludes_parent_and_hides_partial_history() {
        let mut parser = CodexMetrics { own_complete:true, ..Default::default() };
        for row in [
            event("task_started", "2026-11-18T00:00:00Z", json!({"turn_id":"side"})),
            usage(10200, 200), usage(10200, 200), usage(10500, 300),
        ] {
            parser.consume(&serde_json::to_vec(&row).unwrap());
        }
        assert_eq!(parser.value()["totalTokens"], 10500);
        let side = parser.value_for_thread(None, true);
        assert_eq!(side["source"], "codex-side");
        assert_eq!(side["totalTokens"], 500);
        assert_eq!(side["turnTokens"], 500);
        parser.own_complete = false;
        assert!(parser.value_for_thread(None, true)["totalTokens"].is_null());
        assert_eq!(parser.value_for_thread(None, true)["turnTokens"], 500);
    }

    #[test]
    fn session_metrics_codex_repeated_usage_and_rate_updates_do_not_increase_steps() {
        let mut parser = CodexMetrics::default();
        for row in [
            event(
                "task_started",
                "2026-11-13T00:00:00Z",
                json!({"turn_id":"turn"}),
            ),
            usage(1200, 200),
            usage(1200, 200),
            event(
                "token_count",
                "2026-11-13T00:00:03Z",
                json!({"rate_limits":{}}),
            ),
            usage(1500, 300),
            event(
                "task_complete",
                "2026-11-13T00:00:04Z",
                json!({"turn_id":"turn"}),
            ),
        ] {
            parser.consume(&serde_json::to_vec(&row).unwrap());
        }
        let value = parser.value();
        assert_eq!(value["turnTokens"], 500);
        assert_eq!(value["totalTokens"], 1500);
        assert_eq!(value["steps"], 2);
        assert_eq!(value["tokensPerSecond"], 10.0);
        assert_eq!(value["cacheHitRate"], 0.5);
        let first_token_at = timestamp(&json!("2026-11-13T00:00:01.240Z")).unwrap();
        let live = parser.value_with_first_token(Some(("turn".into(), first_token_at)));
        assert_eq!(live["firstTokenMs"], 1240);
        assert!(parser
            .value_with_first_token(Some(("other-turn".into(), first_token_at)))["firstTokenMs"]
            .is_null());
    }

    #[test]
    fn session_metrics_codex_missing_cache_field_does_not_invent_zero_rate() {
        let mut parser = CodexMetrics::default();
        let started = event(
            "task_started",
            "2026-11-13T00:00:00Z",
            json!({"turn_id":"turn"}),
        );
        let mut missing = usage(1200, 200);
        missing["payload"]["info"]["last_token_usage"]
            .as_object_mut()
            .unwrap()
            .remove("cached_input_tokens");
        for row in [started, missing] {
            parser.consume(&serde_json::to_vec(&row).unwrap());
        }
        let value = parser.value();
        assert_eq!(value["turnTokens"], 200);
        assert!(value["cacheHitRate"].is_null());
    }

    #[test]
    fn session_metrics_codex_new_turn_skips_previous_request_snapshot() {
        let mut parser = CodexMetrics::default();
        for row in [
            event(
                "task_started",
                "2026-11-13T00:00:00Z",
                json!({"turn_id":"previous"}),
            ),
            usage(1200, 200),
            event(
                "task_started",
                "2026-11-13T00:00:03Z",
                json!({"turn_id":"next"}),
            ),
            usage(1200, 200),
        ] {
            parser.consume(&serde_json::to_vec(&row).unwrap());
        }
        assert_eq!(parser.value()["totalTokens"], 1200);
        assert!(parser.value()["turnTokens"].is_null());
        assert!(parser.value()["steps"].is_null());
    }

    #[test]
    fn session_metrics_codex_cache_only_accepts_complete_appended_lines_and_detects_rewrite() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("rollout.jsonl");
        let started = event(
            "task_started",
            "2026-11-13T00:00:00Z",
            json!({"turn_id":"turn"}),
        );
        std::fs::write(&path, format!("{started}\n{}\n", usage(1200, 200))).unwrap();
        assert_eq!(read_codex(&path).unwrap()["steps"], 1);
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        let line = serde_json::to_string(&usage(1500, 300)).unwrap();
        file.write_all(line.as_bytes()).unwrap();
        assert_eq!(read_codex(&path).unwrap()["steps"], 1);
        file.write_all(b"\n").unwrap();
        assert_eq!(read_codex(&path).unwrap()["steps"], 2);
        drop(file);
        std::fs::write(&path, format!("{started}\n{}\n", usage(900, 100))).unwrap();
        let rewritten = read_codex(&path).unwrap();
        assert_eq!(rewritten["totalTokens"], 900);
        assert_eq!(rewritten["steps"], 1);
    }

    #[test]
    fn session_metrics_cache_is_valid_checks_expiry_and_model_matching() {
        assert!(!cache_is_valid(&Value::Null, "gpt-6.1-sol", 5_000));
        assert!(!cache_is_valid(
            &json!({"cacheModel": "gpt-6.1-sol"}),
            "gpt-6.1-sol",
            5_000
        ));
        assert!(cache_is_valid(
            &json!({"cacheModel": "gpt-6.1-sol", "cacheExpiresAtMs": 10_000}),
            "gpt-6.1-sol",
            5_000
        ));
        assert!(!cache_is_valid(
            &json!({"cacheModel": "gpt-6.1-sol", "cacheExpiresAtMs": 5_000}),
            "gpt-6.1-sol",
            5_000
        ));
        assert!(!cache_is_valid(
            &json!({"cacheModel": "claude-opus-5-5", "cacheExpiresAtMs": 10_000}),
            "claude-sonnet-5-5",
            5_000
        ));
        assert!(cache_is_valid(
            &json!({"cacheModel": "gemini-4-neon-high", "cacheExpiresAtMs": 10_000}),
            "gemini-4-neon",
            5_000
        ));
        assert!(cache_is_valid(
            &json!({"cacheModel": "gemini-4-neon", "cacheRemainingMs": 1_500}),
            "gemini-4-neon",
            5_000
        ));
    }

    #[test]
    fn token_001_codex_compaction_estimate_post_end_and_invalid_cache_guards() {
        let mut parser = CodexMetrics::default();
        let ctx = json!({"type": "turn_context", "timestamp": "2026-11-13T00:00:00Z", "payload": {"model": "gpt-5.4"}});
        let started = event("task_started", "2026-11-13T00:00:00Z", json!({"turn_id": "t1"}));
        let real_call = event(
            "token_count",
            "2026-11-13T00:00:02Z",
            json!({
                "info": {
                    "total_token_usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100, "total_tokens": 1100},
                    "last_token_usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100, "total_tokens": 1100}
                }
            }),
        );
        // 压缩后常见上下文估测帧（即使携带增长后的 total_token_usage=1650）：
        // 绝不能当作模型调用步、污染 totalTokens、擦除缓存倒计时，或占用 previous_total 槽位吞掉紧随其后的真实调用帧！
        let estimate_frame = event(
            "token_count",
            "2026-11-13T00:00:03Z",
            json!({
                "info": {
                    "total_token_usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100, "total_tokens": 1650},
                    "last_token_usage": {"input_tokens": 0, "cached_input_tokens": 0, "output_tokens": 0, "total_tokens": 887}
                }
            }),
        );
        let ended = event("task_complete", "2026-11-13T00:00:04Z", json!({}));
        // 同轮 task_complete 后异步落盘的最终真实 token_count（total_tokens 恰与前面估测帧相同=1650）：
        // 必须被正常接收计入本轮，不被估测帧吞掉也不被 task_complete 拦掉。
        let late_real_call = event(
            "token_count",
            "2026-11-13T00:00:05Z",
            json!({
                "info": {
                    "total_token_usage": {"input_tokens": 1500, "cached_input_tokens": 500, "output_tokens": 150, "total_tokens": 1650},
                    "last_token_usage": {"input_tokens": 500, "cached_input_tokens": 100, "output_tokens": 50, "total_tokens": 550}
                }
            }),
        );
        for row in [&ctx, &started, &real_call, &estimate_frame] {
            parser.consume(&serde_json::to_vec(row).unwrap());
        }
        let mid = parser.value();
        assert_eq!(mid["steps"], 1);
        assert_eq!(mid["totalTokens"], 1100, "估测帧不得污染会话 totalTokens");
        assert_eq!(mid["turnTokens"], 1100);
        assert_eq!(mid["cacheHitRate"], 0.4);
        assert!(
            mid["cacheExpiresAtMs"].is_u64(),
            "上下文估测帧不得擦除已有 cacheExpiresAtMs"
        );
        for row in [&ended, &late_real_call] {
            parser.consume(&serde_json::to_vec(row).unwrap());
        }
        let value = parser.value();
        assert_eq!(value["steps"], 2, "同轮迟到真实帧不应被估测帧或 task_complete 吞掉");
        assert_eq!(value["totalTokens"], 1650);
        assert_eq!(value["turnTokens"], 1650);

        // 单步 cached > input 时必须标记缓存未知，不得产出 >100% 或虚假命中率。
        let mut bad_cache = CodexMetrics::default();
        let bad_step = event(
            "token_count",
            "2026-11-13T00:00:02Z",
            json!({
                "info": {
                    "total_token_usage": {"input_tokens": 100, "cached_input_tokens": 150, "output_tokens": 20, "total_tokens": 120},
                    "last_token_usage": {"input_tokens": 100, "cached_input_tokens": 150, "output_tokens": 20, "total_tokens": 120}
                }
            }),
        );
        for row in [&started, &bad_step] {
            bad_cache.consume(&serde_json::to_vec(row).unwrap());
        }
        assert!(bad_cache.value()["cacheHitRate"].is_null());

        let mut side = CodexSideMetrics::default();
        side.observe(
            "t1",
            &json!({
                "total": {"inputTokens": 100, "cachedInputTokens": 150, "outputTokens": 20, "totalTokens": 120},
                "last": {"inputTokens": 100, "cachedInputTokens": 150, "outputTokens": 20, "totalTokens": 120}
            }),
            "gpt-5.4",
            1_000,
            true,
        );
        let side_val = side.value(&[json!({"id": "t1"})], None);
        assert_eq!(side_val["turnTokens"], 120);
        assert!(side_val["cachedInputTokens"].is_null());
        assert!(side_val["cacheHitRate"].is_null());

        // 1) 非空父会话 fork 首轮前执行无基线独立压缩（base > 0）：保守定基线、标 totalIncomplete 且不伪造缓存倒计时；
        //    随后首轮 tokenUsage 早于 item 到达（has_model_output == false）因基线已建立仍须正常入账，不静默吞步。
        let mut forked_side = CodexSideMetrics::default();
        forked_side.observe_standalone_compaction(
            &json!({
                "total": {"inputTokens": 102_500, "outputTokens": 500, "totalTokens": 103_000},
                "last": {"inputTokens": 2_500, "outputTokens": 500, "totalTokens": 3_000}
            }),
            "gpt-5.4",
            10_000,
        );
        assert!(forked_side.cache.is_none(), "无基线且 base > 0 的首帧独立压缩不得伪造缓存倒计时");
        assert!(forked_side.total_incomplete);
        forked_side.observe(
            "t1",
            &json!({
                "total": {"inputTokens": 102_900, "outputTokens": 600, "totalTokens": 103_500},
                "last": {"inputTokens": 400, "cachedInputTokens": 100, "outputTokens": 100, "totalTokens": 500}
            }),
            "gpt-5.4",
            12_000,
            false,
        );
        let forked_val = forked_side.value(&[json!({"id": "t1"})], None);
        assert_eq!(forked_val["turnTokens"], 500, "已建基线后首轮早于 item 的 tokenUsage 不得被静默吞掉");

        // 2) 非空父会话 fork 首轮有模型输出但迟到（observe_late_turn_usage）必须计入本步增量 tokens（不含父基线）。
        let mut late_fork = CodexSideMetrics::default();
        late_fork.observe_late_turn_usage(
            &json!({
                "total": {"inputTokens": 101_200, "outputTokens": 300, "totalTokens": 101_500},
                "last": {"inputTokens": 1_200, "cachedInputTokens": 200, "outputTokens": 300, "totalTokens": 1_500}
            }),
            "gpt-5.4",
            20_000,
            true,
        );
        late_fork.observe(
            "t2",
            &json!({
                "total": {"inputTokens": 101_600, "outputTokens": 400, "totalTokens": 102_000},
                "last": {"inputTokens": 400, "cachedInputTokens": 100, "outputTokens": 100, "totalTokens": 500}
            }),
            "gpt-5.4",
            25_000,
            true,
        );
        let late_val = late_fork.value(&[json!({"id": "t1"}), json!({"id": "t2"})], None);
        assert_eq!(late_val["totalTokens"], 2_000, "非空父会话 fork 首轮迟到不得静默吞掉 1500 tokens");
        assert!(late_val["totalIncomplete"].is_null());
    }

    #[test]
    fn token_001_codex_partial_tail_anchor_and_attached_incomplete_flag() {
        // 持久侧边未观测到父链边界（own_complete=false）时，必须明确返回 totalIncomplete=true 且不输出伪总数。
        let mut attached_parser = CodexMetrics::default();
        attached_parser.consume(
            &serde_json::to_vec(&event(
                "task_started",
                "2026-11-13T00:00:00Z",
                json!({"turn_id": "t1"}),
            ))
            .unwrap(),
        );
        attached_parser.consume(&serde_json::to_vec(&usage(1200, 200)).unwrap());
        let attached_val = attached_parser.value_for_thread(None, true);
        assert!(attached_val["totalTokens"].is_null());
        assert_eq!(attached_val["totalIncomplete"], true);

        // read_codex_kind 在文件尾部出现未换行半行后，必须保留原 tail 锚点以便后续重写仍能被检测到。
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("partial-rewrite.jsonl");
        let started = event("task_started", "2026-11-13T00:00:00Z", json!({"turn_id": "t1"}));
        let first_line = usage(1200, 200);
        std::fs::write(&path, format!("{started}\n{first_line}\n")).unwrap();
        assert_eq!(read_codex(&path).unwrap()["totalTokens"], 1200);
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"{\"type\":\"event_msg\"").unwrap();
        drop(f);
        assert_eq!(read_codex(&path).unwrap()["totalTokens"], 1200);
        // 覆写为更长但开头变化的新内容（长度更大避免仅靠 len < offset 触发，依赖 tail 字节比对）。
        let alt_started = event("task_started", "2026-11-13T00:00:00Z", json!({"turn_id": "t2"}));
        let alt_line = usage(3400, 400);
        std::fs::write(
            &path,
            format!("{alt_started}\n{alt_line}\n{}\n", usage(3600, 200)),
        )
        .unwrap();
        let reread = read_codex(&path).unwrap();
        assert_eq!(reread["totalTokens"], 3600);
        assert_eq!(reread["steps"], 2);
    }

    #[test]
    fn token_001_claude_unmetered_null_cache_empty_id_retired_and_cross_turn_max() {
        let live_ts = 1_794_528_660_000_u64;
        let retired_ts = live_ts + 3_600_000;
        let mut retired_turn = json!({"id": "retired", "_metricsRetired": true, "items": []});
        observe_claude(
            &mut retired_turn,
            &json!({
                "type": "assistant",
                "uuid": "u-ret",
                "timestampMs": retired_ts,
                "message": {
                    "id": "shared-req",
                    "model": "claude-sonnet-5-5",
                    "usage": {
                        "input_tokens": 100,
                        "output_tokens": 10,
                        "cache_read_input_tokens": 50,
                        "cache_creation_input_tokens": 20,
                        "cache_creation": {"ephemeral_5m_input_tokens": 20}
                    }
                }
            }),
        );
        let mut live_turn = json!({
            "id": "live",
            "items": [{"type": "userMessage", "content": [{"type": "text", "text": "hello"}]}]
        });
        // isUnmetered 必须跳过
        observe_claude(
            &mut live_turn,
            &json!({
                "type": "assistant",
                "uuid": "u-unmetered",
                "isUnmetered": true,
                "timestampMs": live_ts - 60_000,
                "message": {
                    "id": "unmetered-1",
                    "model": "claude-sonnet-5-5",
                    "usage": {"input_tokens": 9999, "output_tokens": 999}
                }
            }),
        );
        // message.id 为空串时回退 uuid；显式 null 缓存字段视为缺失而不丢弃整步（放在带缓存请求之前，保留最新缓存校验）
        observe_claude(
            &mut live_turn,
            &json!({
                "type": "assistant",
                "uuid": "fallback-uuid-1",
                "timestampMs": live_ts - 30_000,
                "message": {
                    "id": "",
                    "model": "claude-sonnet-5-5",
                    "usage": {"input_tokens": 200, "output_tokens": 30, "cache_read_input_tokens": null, "cache_creation_input_tokens": null}
                }
            }),
        );
        // 与 retired 同 id，但 output 更新为 40，应跨轮合并取 max（总和 100+50+20+40=210，不双算）
        observe_claude(
            &mut live_turn,
            &json!({
                "type": "assistant",
                "uuid": "u-live-1",
                "timestampMs": live_ts,
                "message": {
                    "id": "shared-req",
                    "model": "claude-sonnet-5-5",
                    "usage": {
                        "input_tokens": 100,
                        "output_tokens": 40,
                        "cache_read_input_tokens": 50,
                        "cache_creation_input_tokens": 20,
                        "cache_creation": {"ephemeral_5m_input_tokens": 20}
                    }
                }
            }),
        );
        let turns = vec![retired_turn, live_turn];
        let out = claude(&turns);
        // shared-req (210) + fallback-uuid-1 (230) = 440；unmetered 被忽略
        assert_eq!(out["totalTokens"], 440);
        assert_eq!(out["turnTokens"], 440);
        assert_eq!(out["steps"], 2);
        // cacheExpiresAtMs 必须来自 live 轮次（live_ts + 5m），而不是 retired 更晚的 retired_ts
        assert_eq!(out["cacheExpiresAtMs"], live_ts + 300_000);
    }

    #[test]
    fn session_billing_aggregates_across_turns_for_codex_side_and_claude() {
        let prices = json!({
            "model-a": {
                "input_cost_per_token": 2e-6,
                "output_cost_per_token": 1e-5,
                "cache_read_input_token_cost": 2e-7
            },
            "claude-sonnet-5-5": {
                "input_cost_per_token": 3e-6,
                "output_cost_per_token": 1.5e-5,
                "cache_read_input_token_cost": 3e-7,
                "cache_creation_input_token_cost": 3.75e-6
            }
        });

        // 1) Codex 主会话 rollout 跨两轮累计费用
        let mut codex = CodexMetrics::default();
        for line in [
            json!({"type":"turn_context","payload":{"model":"model-a"}}),
            json!({"type":"event_msg","timestamp":1000,"payload":{"type":"task_started","turn_id":"t1"}}),
            json!({"type":"event_msg","timestamp":1100,"payload":{"type":"token_count","info":{
                "total_token_usage":{"total_tokens":1100},
                "last_token_usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":100,"total_tokens":1100}
            }}}),
            json!({"type":"event_msg","timestamp":2000,"payload":{"type":"task_started","turn_id":"t2"}}),
            json!({"type":"event_msg","timestamp":2100,"payload":{"type":"token_count","info":{
                "total_token_usage":{"total_tokens":3300},
                "last_token_usage":{"input_tokens":2000,"cached_input_tokens":1500,"output_tokens":200,"total_tokens":2200}
            }}}),
        ] {
            codex.consume(line.to_string().as_bytes());
        }
        let codex_billed = billing::with_prices(codex.value(), &prices);
        let c1 = 600.0 * 2e-6 + 100.0 * 1e-5 + 400.0 * 2e-7;
        let c2 = 500.0 * 2e-6 + 200.0 * 1e-5 + 1500.0 * 2e-7;
        assert!((codex_billed["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
        assert!((codex_billed["billing"]["sessionTotalCostUsd"].as_f64().unwrap() - (c1 + c2)).abs() < 1e-10);

        // 2) Codex 临时侧边多轮 + 独立 /compact 均计入整会话累计费用
        let mut side = CodexSideMetrics::default();
        side.observe(
            "s1",
            &json!({"total":{"totalTokens":1100},"last":{"inputTokens":1000,"cachedInputTokens":400,"outputTokens":100,"totalTokens":1100}}),
            "model-a",
            1000,
            true,
        );
        side.observe_standalone_compaction(
            &json!({"total":{"totalTokens":1600},"last":{"inputTokens":450,"cachedInputTokens":0,"outputTokens":50,"totalTokens":500}}),
            "model-a",
            1500,
        );
        side.observe(
            "s2",
            &json!({"total":{"totalTokens":3800},"last":{"inputTokens":2000,"cachedInputTokens":1500,"outputTokens":200,"totalTokens":2200}}),
            "model-a",
            2000,
            true,
        );
        let side_turns = [
            json!({"id":"s1","turnStartedAtMs":900}),
            json!({"id":"s2","turnStartedAtMs":1900}),
        ];
        let side_billed = billing::with_prices(side.value(&side_turns, None), &prices);
        let c_compact = 450.0 * 2e-6 + 50.0 * 1e-5;
        assert!((side_billed["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
        assert!(
            (side_billed["billing"]["sessionTotalCostUsd"].as_f64().unwrap() - (c1 + c_compact + c2)).abs()
                < 1e-10
        );

        // 3) Claude 跨轮累计（含跨轮同 id 请求去重，不重复计费）
        let mut t1 = json!({"id":"c1","items":[{"type":"userMessage","content":[{"type":"text","text":"hi"}]}]});
        observe_claude(
            &mut t1,
            &json!({"type":"assistant","uuid":"u1","timestampMs":1000,"message":{
                "id":"req-1","model":"claude-sonnet-5-5",
                "usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":50,"cache_creation_input_tokens":0}
            }}),
        );
        let mut t2 = json!({"id":"c2","items":[{"type":"userMessage","content":[{"type":"text","text":"next"}]}]});
        observe_claude(
            &mut t2,
            &json!({"type":"assistant","uuid":"u2","timestampMs":2000,"message":{
                "id":"req-2","model":"claude-sonnet-5-5",
                "usage":{"input_tokens":200,"output_tokens":40,"cache_read_input_tokens":100,"cache_creation_input_tokens":10,
                    "cache_creation":{"ephemeral_5m_input_tokens":10}}
            }}),
        );
        let claude_billed = billing::with_prices(claude(&[t1, t2]), &prices);
        let cl1 = 100.0 * 3e-6 + 20.0 * 1.5e-5 + 50.0 * 3e-7;
        let cl2 = 200.0 * 3e-6 + 40.0 * 1.5e-5 + 100.0 * 3e-7 + 10.0 * 3.75e-6;
        assert!((claude_billed["billing"]["totalCostUsd"].as_f64().unwrap() - cl2).abs() < 1e-10);
        assert!((claude_billed["billing"]["sessionTotalCostUsd"].as_f64().unwrap() - (cl1 + cl2)).abs() < 1e-10);

        // 4) Codex rollout 发生尾部跳读（tail_skipped=true）及持久侧边（attached=true & own_complete=false）时：
        // 保留本轮 totalCostUsd，整会话 sessionTotalCostUsd 必须诚实置 null。
        let mut partial = CodexMetrics::default();
        partial.tail_skipped = true;
        partial.own_complete = false;
        for line in [
            json!({"type":"turn_context","payload":{"model":"model-a"}}),
            json!({"type":"event_msg","timestamp":2000,"payload":{"type":"task_started","turn_id":"t2"}}),
            json!({"type":"event_msg","timestamp":2100,"payload":{"type":"token_count","info":{
                "total_token_usage":{"total_tokens":3300},
                "last_token_usage":{"input_tokens":2000,"cached_input_tokens":1500,"output_tokens":200,"total_tokens":2200}
            }}}),
        ] {
            partial.consume(line.to_string().as_bytes());
        }
        let partial_main = billing::with_prices(partial.value_for_thread(None, false), &prices);
        assert!((partial_main["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
        assert!(partial_main["billing"]["sessionTotalCostUsd"].is_null());
        let partial_side = billing::with_prices(partial.value_for_thread(None, true), &prices);
        assert_eq!(partial_side["totalIncomplete"], true);
        assert!((partial_side["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
        assert!(partial_side["billing"]["sessionTotalCostUsd"].is_null());
    }
}
