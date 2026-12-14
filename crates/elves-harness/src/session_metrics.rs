//! 编辑框底行只读原生用量；与发送、审批及正文投影互不等待。
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime};

use super::session_metrics_cost as billing;
use elves_core::cache_expiry::{CacheExpiry, SessionCacheExpiry, infer_cache_expiry};
use elves_protocol_types::{TurnMut as ProtoTurnMut, TurnRef};
use serde_json::{Value, json};

mod fee_history;

#[cfg(windows)]
pub(crate) fn file_identity(file: &File) -> std::io::Result<(u64, u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(std::io::Error::other)?;
    Ok((
        info.dwVolumeSerialNumber.into(),
        info.nFileIndexHigh.into(),
        info.nFileIndexLow.into(),
    ))
}

#[cfg(not(windows))]
pub(crate) fn file_identity(file: &File) -> std::io::Result<(u64, u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    Ok((meta.dev(), 0, meta.ino()))
}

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
    // 用户要求缓存命中率只使用原生实测值：本轮缓存读取量除以本轮输入总量，分母无效或字段不完整时不输出。
    let cache_hit_rate = usage
        .zip(cached_input)
        .and_then(|((input, _, _, _), cached)| {
            (input > 0 && cached <= input).then_some(cached as f64 / input as f64)
        });
    json!({"source":source,"turnId":turn_id,"totalTokens":total,
        "inputTokens":usage.map(|usage| usage.0),"outputTokens":usage.map(|usage| usage.1),
        "turnTokens":usage.map(|usage| usage.2),"steps":usage.map(|usage| usage.3),
        "durationMs":duration,"tokensPerSecond":null,"firstTokenMs":first_token,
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
            && !TurnRef::new(turn).has_metrics_first_token_observed_at_ms()
            && let Some(at) = timestamp(&frame["timestampMs"])
        {
            ProtoTurnMut::new(turn).set_metrics_first_token_observed_at_ms(at);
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
    let unsuitable = parts
        .iter()
        .any(|p| p["type"].as_str().is_some_and(|k| k != "message"))
        || frame
            .get("parent_tool_use_id")
            .is_some_and(|v| !v.is_null());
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
    let current = TurnRef::new(turn)
        .metrics_request(id)
        .unwrap_or(&Value::Null);
    let unsuitable = unsuitable || current["apiTimingIneligible"] == true;
    let changed_output = count(&current["outputTokens"]).is_none_or(|n| output > n);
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
    let billing_parts =
        billing::merge_claude_parts(&current["billingParts"], billing::claude_parts(message));
    let billing_parts = if billing::parts_total(&billing_parts)
        .is_some_and(|total| total != input.saturating_add(output))
    {
        Value::Null
    } else {
        billing_parts
    };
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
    ProtoTurnMut::new(turn).set_metrics_request(
        id,
        json!({"inputTokens":input,"outputTokens":output,
            "cachedInputTokens":cached_input,"steps":steps,"observedAtMs":frame["timestampMs"],
            "cacheObservedAtMs":cache_observed,"cacheModel":message["model"],"cacheExpiry":cache_expiry,
            "billingParts":billing_parts, "apiTimingIneligible":unsuitable}),
    );
    if changed_output && TurnRef::new(turn).metrics_llm_duration_ms().is_some() {
        ProtoTurnMut::new(turn).clear_metrics_llm_duration_ms();
    }
}

/// 只接受本会话、本条原生输入、完整助手请求集合一致的计时；重放相同回执不算更新。
pub(super) fn claude_api_timing_update<T: std::borrow::Borrow<Value>>(
    turns: &[T],
    receipt: &Value,
    native_id: &str,
) -> Option<(usize, u64)> {
    if receipt["session_id"].as_str()? != native_id {
        return None;
    }
    let owner = receipt["user_id"].as_str()?;
    let ms = count(&receipt["duration_ms"])?;
    let ids = receipt["message_ids"].as_array()?;
    if ids.is_empty() || ids.len() > billing::MAX_PARTS {
        return None;
    }
    let (index, turn) = turns
        .iter()
        .enumerate()
        .rev()
        .find(|(_, t)| TurnRef::new(t.borrow()).native_user_id() == Some(owner))
        .map(|(i, t)| (i, t.borrow()))?;
    let turn_ref = TurnRef::new(turn);
    let requests = turn_ref.metrics_requests().and_then(Value::as_object)?;
    if requests.len() != ids.len() || turn_ref.metrics_llm_duration_ms() == Some(ms) {
        return None;
    }
    let unique: HashSet<_> = ids.iter().filter_map(Value::as_str).collect();
    (unique.len() == ids.len() && requests.keys().all(|id| unique.contains(id.as_str())))
        .then_some((index, ms))
}

pub(super) fn retain_claude_api_timings<T: std::borrow::Borrow<Value>>(
    turns: &mut [Value],
    previous: &[T],
) {
    let mut saved = HashMap::new();
    for old_item in previous {
        let old = TurnRef::new(old_item.borrow());
        if let (Some(ms), Some(user), Some(requests)) = (
            old.metrics_llm_duration_ms(),
            old.native_user_id(),
            old.metrics_requests().and_then(Value::as_object),
        ) {
            saved.insert(user, (ms, requests));
        }
    }
    if saved.is_empty() {
        return;
    }
    for turn in turns {
        let turn_ref = TurnRef::new(turn);
        let (Some(user), Some(requests)) = (
            turn_ref.native_user_id(),
            turn_ref.metrics_requests().and_then(Value::as_object),
        ) else {
            continue;
        };
        if let Some((ms, old)) = saved.get(user)
            && old.len() == requests.len()
            && requests.iter().all(|(id, req)| {
                old.get(id)
                    .is_some_and(|prior| prior["outputTokens"] == req["outputTokens"])
            })
        {
            ProtoTurnMut::new(turn).set_metrics_llm_duration_ms(*ms);
        }
    }
}

pub(super) fn observe_claude_generation_timings<T: crate::turn_cache::TurnMut>(
    turns: &mut [T],
    receipt: &Value,
    native_id: &str,
) {
    if receipt["session_id"].as_str() != Some(native_id) {
        return;
    }
    let Some(messages) = receipt["messages"]
        .as_array()
        .filter(|messages| messages.len() <= 2048)
    else {
        return;
    };
    let mut durations = HashMap::new();
    for message in messages {
        let (Some(id), Some(ms)) = (
            message["message_id"].as_str().filter(|id| !id.is_empty()),
            count(&message["duration_ms"]),
        ) else {
            return;
        };
        if durations.insert(id, ms).is_some() {
            return;
        }
    }
    for turn_slot in turns {
        let slot_ref = TurnRef::new(turn_slot.as_value());
        let missing_ids: Vec<(String, u64)> = slot_ref
            .metrics_requests()
            .and_then(Value::as_object)
            .into_iter()
            .flat_map(|requests| requests.keys())
            .filter_map(|id| {
                let ms = *durations.get(id.as_str())?;
                slot_ref
                    .metrics_generation_requests()
                    .and_then(|m| m.get(id))
                    .is_none_or(Value::is_null)
                    .then(|| (id.clone(), ms))
            })
            .collect();
        if missing_ids.is_empty() {
            continue;
        }
        let mut turn_mut = ProtoTurnMut::new(turn_slot.as_value_mut());
        for (id, ms) in missing_ids {
            turn_mut.insert_metrics_generation_request_if_absent(&id, ms);
        }
    }
}

pub(super) fn retain_claude_generation_timings<T: std::borrow::Borrow<Value>>(
    turns: &mut [Value],
    previous: &[T],
) {
    let saved: HashMap<_, _> = previous
        .iter()
        .filter_map(|turn_item| {
            let turn = TurnRef::new(turn_item.borrow());
            Some((turn.native_user_id()?, turn.metrics_generation_requests()?))
        })
        .collect();
    for turn in turns {
        let turn_ref = TurnRef::new(turn);
        let Some(old) = turn_ref.native_user_id().and_then(|user| saved.get(user)) else {
            continue;
        };
        let request_ids: Vec<_> = turn_ref
            .metrics_requests()
            .and_then(Value::as_object)
            .into_iter()
            .flat_map(|requests| requests.keys().cloned())
            .collect();
        let timings: serde_json::Map<_, _> = request_ids
            .into_iter()
            .filter_map(|id| count(&old[&id]).map(|ms| (id, json!(ms))))
            .collect();
        if !timings.is_empty() {
            ProtoTurnMut::new(turn).set_metrics_generation_requests(timings);
        }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn claude(turns: &[Value]) -> Value {
    claude_at(turns, None)
}

pub(super) fn claude_billing_checked(turn: &Value) -> bool {
    // 早期 v2 只保存 token，不能因版本号相同阻止从原生记录补齐费用。
    let turn_ref = TurnRef::new(turn);
    turn_ref.metrics_version() == Some(3)
        || (turn_ref.metrics_version() == Some(2)
            && turn_ref
                .metrics_requests()
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .all(|(_, r)| r["billingParts"].is_array()))
}

pub(super) fn restore_claude_billing(turn: &mut Value, native: &Value) {
    let mut turn_mut = ProtoTurnMut::new(turn);
    let Some(requests) = turn_mut.metrics_requests_mut() else {
        return;
    };
    for (id, req) in requests {
        if req["billingParts"].is_array() {
            continue;
        }
        restore_claude_request_fee(req, &native[id]);
    }
}

pub(super) fn restore_claude_request_fee(req: &mut Value, orig: &Value) {
    let expected = count(&req["inputTokens"])
        .zip(count(&req["outputTokens"]))
        .and_then(|(i, o)| i.checked_add(o));
    if expected.is_some()
        && req["inputTokens"] == orig["inputTokens"]
        && req["outputTokens"] == orig["outputTokens"]
        && billing::parts_total(&orig["billingParts"]) == expected
    {
        req["billingParts"] = orig["billingParts"].clone();
    }
}

fn claude_turn_request_totals(turn: &Value) -> Option<crate::request_metrics::RequestTotals> {
    let turn_ref = TurnRef::new(turn);
    if turn_ref.is_metrics_retired()
        || matches!(
            turn["status"].as_str(),
            Some("failed" | "interrupted" | "cancelled")
        )
    {
        return None;
    }
    let ms = turn_ref.metrics_llm_duration_ms()?;
    let us = ms.checked_mul(1000)?;
    let requests = turn_ref.metrics_requests().and_then(Value::as_object)?;
    if requests.is_empty() {
        return None;
    }
    let mut output = 0_u64;
    let mut steps = 0_u64;
    for r in requests.values() {
        if r["apiTimingIneligible"] == true {
            return None;
        }
        let req_out = count(&r["outputTokens"])?;
        output = output.saturating_add(req_out);
        steps = steps.saturating_add(count(&r["steps"]).unwrap_or(0));
    }
    let mut totals = crate::request_metrics::RequestTotals::default();
    totals.add(output, us, steps)?;
    Some(totals)
}

pub(super) fn claude_at<T: std::borrow::Borrow<Value>>(
    turns: &[T],
    live_now_ms: Option<u64>,
) -> Value {
    let latest = turns
        .iter()
        .rev()
        .map(std::borrow::Borrow::borrow)
        .find(|turn| {
            turn["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["type"] == "userMessage"))
        });
    let mut by_id: HashMap<&str, (u64, u64)> = HashMap::new();
    let mut by_id_parts: HashMap<&str, Value> = HashMap::new();
    let mut latest_cache = None;
    for turn_item in turns {
        let turn_ref = TurnRef::new(turn_item.borrow());
        let retired = turn_ref.is_metrics_retired();
        for (id, usage) in turn_ref
            .metrics_requests()
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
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
    let total = by_id.values().fold(0_u64, |sum, (input, output)| {
        sum.saturating_add(*input).saturating_add(*output)
    });
    let mut session_bill = billing::SessionBill::default();
    let mut session_billing_complete = any_usage && total <= SAFE_INTEGER;
    if session_billing_complete {
        for (id, (req_in, req_out)) in &by_id {
            let expected = req_in.saturating_add(*req_out);
            let Some(parts_val) = by_id_parts.get(id) else {
                session_billing_complete = false;
                break;
            };
            if billing::parts_total(parts_val) != Some(expected) {
                session_billing_complete = false;
                break;
            }
            session_bill.add_parts(parts_val);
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
        .flat_map(|turn| {
            TurnRef::new(turn)
                .metrics_requests()
                .and_then(Value::as_object)
        })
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
    // 终态沿用原生 durationMs 或起止时间；它们均不是速度分母。
    let live_duration = latest.and_then(|turn| {
        let start = timestamp(&turn["turnStartedAtMs"]).or_else(|| timestamp(&turn["startedAt"]));
        live_in_progress_duration_ms(turn, live_now_ms, start, timestamp)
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
            timestamp(TurnRef::new(turn).metrics_first_token_observed_at_ms()?)?.checked_sub(start)
        }),
        (steps > 0 && cache_known).then_some(cached_input),
    );
    if let Some(ms) = live_duration {
        metrics["durationMs"] = json!(ms);
    }
    if let Some(turn) = latest
        && let Some(ms) = TurnRef::new(turn).metrics_llm_duration_ms()
    {
        metrics["llmDurationMs"] = json!(ms);
        // 宿主已按同一 CLI 进程的连续结果差分，并核对本轮全部消息身份。不能拆成逐请求速度。
        if let Some(totals) = claude_turn_request_totals(turn) {
            totals.apply(&mut metrics);
        }
    }
    // 用户要求（2026-12-10）：按有效分支内各轮输出速度的算术平均值汇总会话平均速度（单轮有效时同样输出）。
    let mut session_speed = crate::request_metrics::SessionSpeedAverage::default();
    for turn in turns {
        let turn = turn.borrow();
        if TurnRef::new(turn).is_metrics_retired()
            || !turn["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["type"] == "userMessage"))
        {
            continue;
        }
        if let Some(totals) = claude_turn_request_totals(turn) {
            session_speed.add_turn(totals);
        }
    }
    session_speed.apply(&mut metrics);
    // 用户要求汇总本轮各次模型生成区间；缺任一次首尾输出证据就隐藏，不用旧 API 总耗时替代。
    if let Some(turn) = latest
        && let Some(requests) = TurnRef::new(turn)
            .metrics_requests()
            .and_then(Value::as_object)
            .filter(|requests| !requests.is_empty())
    {
        if let Some(ms) = requests.keys().try_fold(0_u64, |sum, id| {
            sum.checked_add(count(TurnRef::new(turn).metrics_generation_request(id)?)?)
                .filter(|n| *n <= SAFE_INTEGER)
        }) {
            metrics["generationDurationMs"] = json!(ms);
        }
    }
    if let Some((at, expiry, model)) = latest_cache {
        add_native_cache_expiry(&mut metrics, Some(at), model, expiry);
    }
    billing::attach(&mut metrics, json!(billing_parts), billing_complete);
    session_bill.attach(&mut metrics, session_billing_complete);
    metrics
}

/// 仅对明确进行中且尚无终态耗时的轮次按墙钟 `now - start` 计算本轮已运行耗时，
/// 防止已结束但缺终态时间戳的旧轮次被误算为数小时；不改变速度分母口径。
fn live_in_progress_duration_ms(
    turn: &Value,
    live_now_ms: Option<u64>,
    start_ms: Option<u64>,
    parse_completed_at: fn(&Value) -> Option<u64>,
) -> Option<u64> {
    let now = live_now_ms?;
    if turn["status"] != "inProgress"
        || count(&turn["durationMs"]).is_some()
        || timestamp(&turn["turnCompletedAtMs"]).is_some()
        || parse_completed_at(&turn["completedAt"]).is_some()
    {
        return None;
    }
    now.checked_sub(start_ms?).filter(|&ms| ms > 0)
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
    session_bill: billing::SessionBill,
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

/// 尚未建立侧边 `native_total` 基线时的处理策略（纯行为语义）。
enum MissingBaselineDecision {
    /// 作为有效增量继续推进基线、累加总量、记录计费并刷新缓存过期时间。
    Record,
    /// 保守只写回基线并早退（不累加、不刷新缓存），按需显式标 `total_incomplete`。
    BaselineOnly { mark_incomplete: bool },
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
        if !gap && !model.is_empty() && input.checked_add(output) == Some(tokens) {
            self.session_bill
                .add(&billing::responses_part(model, last, true, service_tier));
        } else {
            self.session_billing_incomplete = true;
        }
    }

    fn observe_non_round_usage(
        &mut self,
        usage: &Value,
        model: &str,
        at: u64,
        on_missing_baseline: impl FnOnce(u64) -> MissingBaselineDecision,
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
        // 仅拦截无输入输出的纯估测帧（允许非标中转站 total != input+output 也能推进基线），
        // 避免下一正常轮次被误判为 usage gap 永久清零总计。
        if tokens == 0 || (input == 0 && output == 0) {
            return;
        }
        let Some(base) = native_total.checked_sub(tokens) else {
            return;
        };
        if self.native_total.is_none()
            && let MissingBaselineDecision::BaselineOnly { mark_incomplete } =
                on_missing_baseline(base)
        {
            self.native_total = Some(native_total);
            if mark_incomplete {
                self.total_incomplete = true;
            }
            return;
        }
        if self.native_total.is_some_and(|previous| base < previous) {
            return;
        }
        let gap = self.native_total.is_some_and(|previous| base > previous);
        self.native_total = Some(native_total);
        self.total_incomplete |= gap;
        self.total = self.total.saturating_add(tokens);
        self.record_session_billing(
            model,
            last,
            &usage["serviceTier"],
            input,
            output,
            tokens,
            gap,
        );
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

    pub(super) fn observe_standalone_compaction(&mut self, usage: &Value, model: &str, at: u64) {
        // 独立 /compact 不新建聊天轮次，但真实模型调用会推进原生累计；
        // 首次聊天前若尚未建立侧边基线且原生累计大于本次压缩（含父会话历史），
        // 无法完全排除复述父快照的可能：保守只定基线、不刷新侧边缓存倒计时并显式标 total_incomplete，
        // 避免伪造侧边缓存倒计时或静默输出漏算压缩消耗的假完整总量。
        self.observe_non_round_usage(usage, model, at, |base| {
            if base > 0 {
                MissingBaselineDecision::BaselineOnly {
                    mark_incomplete: true,
                }
            } else {
                MissingBaselineDecision::Record
            }
        });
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
        self.observe_non_round_usage(usage, model, at, |_| {
            if has_model_output {
                MissingBaselineDecision::Record
            } else {
                MissingBaselineDecision::BaselineOnly {
                    mark_incomplete: false,
                }
            }
        });
    }

    pub(super) fn observe(
        &mut self,
        turn_id: &str,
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
        // 用户要求独立记账：只累加侧边当前轮次的请求用量；含父历史的原生累计值仅用于判重和检查缺口。
        // 压缩后的上下文估算只有 totalTokens（input=0, output=0），不算模型调用；
        // 对非标中转站（total != input + output）仍计入步数与总计，仅在计费拆分处严格校验相加一致。
        if tokens == 0 || (input == 0 && output == 0) {
            return;
        }
        let Some(base) = native_total.checked_sub(tokens) else {
            return;
        };
        // 仅在尚未建立任何侧边基线且无模型输出时，将首帧视作 fork 继承快照定基线；
        // 基线一旦确立（如先收到继承快照或先执行 /compact），后续新增调用（base >= previous）即使早于 item 帧也不得静默吞掉。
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
        self.record_session_billing(
            model,
            last,
            &usage["serviceTier"],
            input,
            output,
            tokens,
            gap,
        );
        if self.round.as_ref().is_none_or(|round| round.id != turn_id) {
            self.round = Some(CodexSideRound {
                id: turn_id.to_owned(),
                cached_input: Some(0),
                ..Default::default()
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
        if input.checked_add(output) == Some(tokens)
            && round.billing_parts.len() < billing::MAX_PARTS
        {
            round.billing_parts.push(billing::responses_part(
                model,
                last,
                true,
                &usage["serviceTier"],
            ));
        } else {
            round.billing_incomplete = true;
        }
        let previous = self
            .cache
            .as_ref()
            .filter(|(_, name, _)| name == model)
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
        let Some(round) = &self.round else {
            return Value::Null;
        };
        let Some(turn) = turns.iter().rev().find(|turn| turn["id"] == round.id) else {
            return Value::Null;
        };
        let start =
            timestamp(&turn["turnStartedAtMs"]).or_else(|| codex_side_time(&turn["startedAt"]));
        let speed_duration = count(&turn["durationMs"]).or_else(|| {
            let end = timestamp(&turn["turnCompletedAtMs"])
                .or_else(|| codex_side_time(&turn["completedAt"]))
                .unwrap_or(round.observed_at);
            end.checked_sub(start?)
        });
        // 临时侧边只在明确活跃且未终态时推进本轮墙钟，不改变请求速度。
        let live_duration = live_in_progress_duration_ms(turn, live_now_ms, start, codex_side_time);
        let first_token = first_token
            .filter(|(id, _)| id == &round.id)
            .and_then(|(_, observed)| start.and_then(|start| observed.checked_sub(start)));
        let mut metrics = summary(
            "codex-side",
            &round.id,
            (!self.total_incomplete && self.total <= SAFE_INTEGER).then_some(self.total),
            (!round.incomplete && round.tokens <= SAFE_INTEGER).then_some((
                round.input,
                round.output,
                round.tokens,
                round.steps,
            )),
            speed_duration,
            first_token,
            round.cached_input,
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
        billing::attach(
            &mut metrics,
            json!(round.billing_parts),
            !round.incomplete && !round.billing_incomplete,
        );
        self.session_bill.attach(
            &mut metrics,
            !self.total_incomplete && !self.session_billing_incomplete,
        );
        metrics
    }
}

#[derive(Clone, Default)]
struct CodexMetrics {
    response_outputs: BTreeMap<String, Option<u64>>,
    response_thread: Option<String>,
    response_ambiguous: bool,
    /// 按 FIFO 保留同会话最近 1024 个有效历史轮次的响应输出证据，供多轮平均速度与代理日志逐笔对账。
    turn_witnesses: BTreeMap<String, (String, BTreeMap<String, Option<u64>>)>,
    turn_witness_order: VecDeque<String>,
    ambiguous_turns: HashSet<String>,
    aborted_turns: HashSet<String>,
    seen_turns: HashSet<String>,
    seen_turns_capped: bool,
    has_history_base: bool,
    model: String,
    service_tier: Value,
    billing_parts: Vec<Value>,
    billing_complete: bool,
    session_bill: billing::SessionBill,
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
            b"\"session_meta\"".as_slice(),
            b"\"token_count\"",
            b"\"token_usage_record\"",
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
        if row["type"] == "session_meta" {
            // 跨分页 rollout（含 history_base）只覆盖最新分页；标记后不以当前分页 seen_turns 截断前段有效历史轮。
            if !payload["history_base"].is_null() {
                self.has_history_base = true;
            }
            return;
        }
        if row["type"] == "token_usage_record" {
            // 只有完全一致的原生响应身份可与代理摘要对账；用量仍只由 token_count 路径累计。
            if self.turn_id.is_empty()
                || payload["turn_id"] != self.turn_id
                || self.response_ambiguous
            {
                return;
            }
            if let (Some(thread), Some(id), Some(out)) = (
                payload["thread_id"].as_str(),
                payload["response_id"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 512),
                count(&payload["usage"]["output_tokens"]),
            ) {
                if self
                    .response_thread
                    .as_deref()
                    .is_some_and(|known| known != thread)
                    || self.response_outputs.len() >= billing::MAX_PARTS
                        && !self.response_outputs.contains_key(id)
                {
                    self.response_ambiguous = true;
                    self.response_outputs.clear();
                    self.ambiguous_turns.insert(self.turn_id.clone());
                    self.turn_witnesses.remove(&self.turn_id);
                } else {
                    self.response_thread.get_or_insert_with(|| thread.into());
                    self.response_outputs
                        .entry(id.into())
                        .and_modify(|n| {
                            if *n != Some(out) {
                                *n = None;
                            }
                        })
                        .or_insert(Some(out));
                }
            }
            return;
        }
        if row["type"] == "turn_context" {
            if let Some(model) = payload["model"].as_str() {
                if self.model != model {
                    self.cache_expiry = None;
                    self.cache_observed_at = None;
                }
                self.model = model.to_owned();
                self.service_tier = payload
                    .get("service_tier")
                    .or_else(|| payload.get("serviceTier"))
                    .cloned()
                    .unwrap_or(Value::Null);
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
                    if !self.turn_id.is_empty() {
                        if !self.response_ambiguous
                            && let Some(thread) = self.response_thread.clone()
                            && !self.response_outputs.is_empty()
                        {
                            // FIFO 保留最新 1024 轮 witness，避免长会话丢弃近期轮次。
                            if !self.turn_witnesses.contains_key(&self.turn_id) {
                                while self.turn_witnesses.len() >= 1024 {
                                    let Some(oldest) = self.turn_witness_order.pop_front() else {
                                        break;
                                    };
                                    self.turn_witnesses.remove(&oldest);
                                }
                                self.turn_witness_order.push_back(self.turn_id.clone());
                            }
                            self.turn_witnesses.insert(
                                self.turn_id.clone(),
                                (thread, std::mem::take(&mut self.response_outputs)),
                            );
                        } else {
                            // 响应归属歧义或重入切出时无输出证据，均清理该轮旧存档防止复活。
                            if self.turn_witnesses.remove(&self.turn_id).is_some() {
                                self.turn_witness_order.retain(|t| t != &self.turn_id);
                            }
                            if self.response_ambiguous {
                                self.ambiguous_turns.insert(self.turn_id.clone());
                            }
                        }
                    }
                    if !self.seen_turns_capped {
                        if self.seen_turns.len() < 4096 || self.seen_turns.contains(id) {
                            self.seen_turns.insert(id.to_owned());
                        } else {
                            self.seen_turns_capped = true;
                            self.seen_turns.clear();
                        }
                    }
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
                    self.response_thread = None;
                    self.response_outputs.clear();
                    self.response_ambiguous = false;
                    self.billing_complete = true;
                }
            }
            Some(kind @ ("task_complete" | "task_completed" | "task_aborted" | "turn_aborted")) => {
                let target_turn = payload["turn_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .unwrap_or(self.turn_id.as_str());
                if !target_turn.is_empty() {
                    if matches!(kind, "task_aborted" | "turn_aborted") {
                        self.aborted_turns.insert(target_turn.to_owned());
                    } else {
                        self.aborted_turns.remove(target_turn);
                    }
                }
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
                        (tokens > 0 && (input > 0 || output > 0)).then_some((input, output, tokens))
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
                    if input.checked_add(output) == Some(tokens) {
                        let part =
                            billing::responses_part(&self.model, last, false, &self.service_tier);
                        self.session_bill.add(&part);
                        if self.billing_parts.len() < billing::MAX_PARTS {
                            self.billing_parts.push(part);
                        } else {
                            self.billing_complete = false;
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
        // 绝不对崩溃残留 rollout 误算墙钟；墙钟不参与请求速度。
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
        billing::attach(
            &mut metrics,
            json!(self.billing_parts),
            self.billing_complete,
        );
        self.session_bill.attach(
            &mut metrics,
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
            self.session_bill.attach(
                &mut value,
                self.own_complete && !self.session_billing_incomplete,
            );
        }
        value
    }

    fn timing_context(&self, thread: &str) -> CodexRolloutTimingContext {
        let mut witnesses_by_turn: BTreeMap<String, BTreeMap<String, Option<u64>>> =
            BTreeMap::new();
        for (turn, (witness_thread, outputs)) in &self.turn_witnesses {
            if witness_thread == thread {
                witnesses_by_turn.insert(turn.clone(), outputs.clone());
            }
        }
        if !self.turn_id.is_empty()
            && !self.response_ambiguous
            && self.response_thread.as_deref() == Some(thread)
            && !self.response_outputs.is_empty()
        {
            witnesses_by_turn.insert(self.turn_id.clone(), self.response_outputs.clone());
        } else if !self.turn_id.is_empty() {
            witnesses_by_turn.remove(&self.turn_id);
        }
        let mut excluded_turns = self.ambiguous_turns.clone();
        if self.response_ambiguous && !self.turn_id.is_empty() {
            excluded_turns.insert(self.turn_id.clone());
        }
        let allowed_turns =
            (!self.tail_skipped && !self.has_history_base && !self.seen_turns_capped)
                .then(|| self.seen_turns.clone());
        CodexRolloutTimingContext {
            witnesses_by_turn,
            allowed_turns,
            excluded_turns,
            excluded_from_avg: self.aborted_turns.clone(),
        }
    }
}

struct CodexRolloutTimingContext {
    witnesses_by_turn: BTreeMap<String, BTreeMap<String, Option<u64>>>,
    allowed_turns: Option<HashSet<String>>,
    excluded_turns: HashSet<String>,
    excluded_from_avg: HashSet<String>,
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
pub(super) fn codex_thread(
    home: &Path,
    id: &str,
    first_token: Option<(String, u64)>,
    attached: bool,
) -> Value {
    codex_thread_live(home, id, first_token, attached, None)
}

pub(super) fn codex_thread_live(
    home: &Path,
    id: &str,
    first_token: Option<(String, u64)>,
    attached: bool,
    live_turn: Option<(String, u64)>,
) -> Value {
    codex_thread_live_at(
        &crate::paths::default_app_state_dir(),
        home,
        id,
        first_token,
        attached,
        live_turn,
    )
}

pub(super) fn codex_thread_live_at(
    dir: &Path,
    home: &Path,
    id: &str,
    first_token: Option<(String, u64)>,
    attached: bool,
    live_turn: Option<(String, u64)>,
) -> Value {
    let (mut value, timing_ctx) = super::context_usage::rollout_path(home, id)
        .and_then(|path| {
            read_codex_kind_with_context(
                &path,
                first_token,
                attached,
                live_turn.as_ref(),
                Some((dir, home, id)),
            )
            .ok()
        })
        .unwrap_or((Value::Null, None));
    if let Some((turn, _)) = live_turn
        && value["turnId"] != turn
    {
        // 钩子可能比首个 rollout 用量更早；只创建当前轮的速度，不把之前的本轮用量改名搬过来。
        // 复用 rollout 已解析的 witnesses、有效轮白名单与中止/冲突排除集，避免窗口期内复活已回退旧轮或丢失纯代理历史轮。
        let mut fresh = json!({"source": if attached { "codex-side" } else { "codex-rollout" }, "turnId": turn});
        let session_timing = match &timing_ctx {
            Some(ctx) => crate::codex_request_timing::read_session(
                dir,
                home,
                id,
                &turn,
                None,
                Some(&ctx.witnesses_by_turn),
                ctx.allowed_turns.as_ref(),
                (!ctx.excluded_turns.is_empty()).then_some(&ctx.excluded_turns),
                (!ctx.excluded_from_avg.is_empty()).then_some(&ctx.excluded_from_avg),
            ),
            None => crate::codex_request_timing::read_session(
                dir, home, id, &turn, None, None, None, None, None,
            ),
        };
        if let Some(totals) = session_timing.current {
            totals.apply(&mut fresh);
            session_timing.session_avg.apply(&mut fresh);
            value = fresh;
        }
    }
    with_cache_expiry(value, id)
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
    read_codex_kind(path, first_token, false, None, None)
}

#[cfg(test)]
fn read_codex_kind(
    path: &Path,
    first_token: Option<(String, u64)>,
    attached: bool,
    live_turn: Option<&(String, u64)>,
    source: Option<(&Path, &Path, &str)>,
) -> std::io::Result<Value> {
    read_codex_kind_with_context(path, first_token, attached, live_turn, source).map(|(v, _)| v)
}

fn read_codex_kind_with_context(
    path: &Path,
    first_token: Option<(String, u64)>,
    attached: bool,
    live_turn: Option<&(String, u64)>,
    source: Option<(&Path, &Path, &str)>,
) -> std::io::Result<(Value, Option<CodexRolloutTimingContext>)> {
    let project = |parser: &CodexMetrics| {
        let mut metrics = parser.value_for_thread_at(first_token.clone(), attached, live_turn);
        // 同一主会话可由多个原生分页文件组成；临时/持久侧边绝不能借父会话的消费。
        if let Some((dir, home, thread)) = source
            && !attached
            && let Some(total) = count(&metrics["totalTokens"])
            && (parser.tail_skipped
                || parser.session_billing_incomplete
                || parser.session_bill.tokens() != Some(total))
        {
            if let Some(book) = fee_history::read(dir, home, thread, path, total) {
                book.attach(&mut metrics, true);
            }
        }
        let timing_ctx = source.map(|(_, _, thread)| parser.timing_context(thread));
        if let (Some((dir, home, thread)), Some(ctx)) = (source, timing_ctx.as_ref())
            && !parser.turn_id.is_empty()
        {
            let session_timing = crate::codex_request_timing::read_session(
                dir,
                home,
                thread,
                &parser.turn_id,
                None,
                Some(&ctx.witnesses_by_turn),
                ctx.allowed_turns.as_ref(),
                (!ctx.excluded_turns.is_empty()).then_some(&ctx.excluded_turns),
                (!ctx.excluded_from_avg.is_empty()).then_some(&ctx.excluded_from_avg),
            );
            if let Some(totals) = session_timing.current {
                totals.apply(&mut metrics);
            }
            session_timing.session_avg.apply(&mut metrics);
        }
        (metrics, timing_ctx)
    };
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut file = File::open(path)?;
    let metadata = file.metadata()?;
    let (len, modified) = (metadata.len(), metadata.modified().ok());
    let cached = {
        let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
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
        return Ok(project(&entry.parser));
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
    let result = project(&parser);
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
mod tests;

#[cfg(test)]
mod live_and_non_round_tests {
    use super::*;

    #[test]
    fn live_in_progress_duration_ms_cases() {
        let cases: &[(
            &str,
            Value,
            Option<u64>,
            Option<u64>,
            fn(&Value) -> Option<u64>,
            Option<u64>,
        )] = &[
            (
                "claude_in_progress",
                json!({"status": "inProgress"}),
                Some(5_000),
                Some(1_000),
                timestamp,
                Some(4_000),
            ),
            (
                "codex_side_in_progress",
                json!({"status": "inProgress"}),
                Some(61_000),
                Some(1_000),
                codex_side_time,
                Some(60_000),
            ),
            (
                "blocked_by_completed_at_timestamp",
                json!({"status": "inProgress", "completedAt": "2026-11-13T00:00:05Z"}),
                Some(10_000),
                Some(1_000),
                timestamp,
                None,
            ),
            (
                "blocked_by_completed_at_codex_side_seconds",
                json!({"status": "inProgress", "completedAt": 1_700_000_000}),
                Some(10_000),
                Some(1_000),
                codex_side_time,
                None,
            ),
            (
                "blocked_by_non_in_progress",
                json!({"status": "completed"}),
                Some(5_000),
                Some(1_000),
                timestamp,
                None,
            ),
            (
                "blocked_by_duration_or_turn_completed",
                json!({"status": "inProgress", "durationMs": 50}),
                Some(5_000),
                Some(1_000),
                codex_side_time,
                None,
            ),
            (
                "zero_or_missing_start_or_now",
                json!({"status": "inProgress"}),
                Some(1_000),
                Some(1_000),
                timestamp,
                None,
            ),
        ];
        for (name, turn, live_now_ms, start_ms, parser, expected) in cases {
            assert_eq!(
                live_in_progress_duration_ms(turn, *live_now_ms, *start_ms, *parser),
                *expected,
                "{name}"
            );
        }
    }

    #[test]
    fn observe_non_round_usage_cases() {
        let usage = json!({
            "total": {"inputTokens": 12_500, "outputTokens": 500, "totalTokens": 13_000},
            "last": {"inputTokens": 2_500, "outputTokens": 500, "totalTokens": 3_000}
        });
        let cases: &[(&str, Option<u64>, bool, Option<u64>, u64, bool, bool)] = &[
            // (名称, 初始基线, 是否走 StandaloneCompaction 策略, 预期 native_total, 预期 total, 预期 incomplete, 预期有缓存)
            (
                "standalone_no_baseline_base_gt_0",
                None,
                true,
                Some(13_000),
                0,
                true,
                false,
            ),
            (
                "late_no_baseline_no_output",
                None,
                false,
                Some(13_000),
                0,
                false,
                false,
            ),
            (
                "existing_baseline_contiguous",
                Some(10_000),
                true,
                Some(13_000),
                3_000,
                false,
                true,
            ),
            (
                "existing_baseline_gap",
                Some(9_000),
                false,
                Some(13_000),
                3_000,
                true,
                true,
            ),
            (
                "existing_baseline_stale_ignored",
                Some(11_000),
                true,
                Some(11_000),
                0,
                false,
                false,
            ),
        ];
        for (name, init, standalone, exp_native, exp_total, exp_incomplete, exp_cache) in cases {
            let mut m = CodexSideMetrics {
                native_total: *init,
                ..Default::default()
            };
            if *standalone {
                m.observe_standalone_compaction(&usage, "gpt-5.4", 20_000);
            } else {
                m.observe_late_turn_usage(&usage, "gpt-5.4", 20_000, false);
            }
            assert_eq!(m.native_total, *exp_native, "{name}");
            assert_eq!(m.total, *exp_total, "{name}");
            assert_eq!(m.total_incomplete, *exp_incomplete, "{name}");
            assert_eq!(m.cache.is_some(), *exp_cache, "{name}");
        }

        // 无基线直接 Record（Standalone base == 0 与 Late has_model_output == true）
        let base_zero = json!({
            "total": {"inputTokens": 200, "outputTokens": 100, "totalTokens": 300},
            "last": {"inputTokens": 200, "outputTokens": 100, "totalTokens": 300}
        });
        let mut m0 = CodexSideMetrics::default();
        m0.observe_standalone_compaction(&base_zero, "gpt-5.4", 10_000);
        assert_eq!(m0.native_total, Some(300));
        assert_eq!(m0.total, 300);
        assert!(!m0.total_incomplete);
        assert!(m0.cache.is_some());

        let mut m1 = CodexSideMetrics::default();
        m1.observe_late_turn_usage(&usage, "", 20_000, true);
        assert_eq!(m1.native_total, Some(13_000));
        assert_eq!(m1.total, 3_000);
        assert!(!m1.total_incomplete);
        assert!(m1.cache.is_none());
    }
}
