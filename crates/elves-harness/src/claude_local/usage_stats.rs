//! 本机 Windows Claude 原生日志按需消耗统计账本（1:1 对应 `claude_usage_stats.py`）。
//!
//! 仅只读扫描 `<CLAUDE_CONFIG_DIR>\projects\**\*.jsonl` 中的 assistant 用量记录，
//! 在本地 SQLite 中按消息身份去重缓存数字与时间戳，不缓存对话正文或凭据，导出 `source: "claude-local-journal"`。

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::DateTime;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::{default_claude_root, file_stat, is_reparse_or_symlink, open_shared_read};

const SAFE_FLOAT_MAX: f64 = 9_007_199_254_740_991.0;
const MAX_LINE: usize = 32 * 1024 * 1024;
const SCAN_BUDGET: Duration = Duration::from_secs(12);

fn valid_f64(value: f64) -> bool {
    value.is_finite() && value >= 0.0 && value <= SAFE_FLOAT_MAX
}

fn valid_json_number(value: Option<&Value>) -> Option<f64> {
    let v = value?;
    if v.is_boolean() {
        return None;
    }
    let f = v.as_f64()?;
    valid_f64(f).then_some(f)
}

fn parse_timestamp(value: Option<&Value>) -> Option<i64> {
    let v = value?;
    if let Some(f) = valid_json_number(Some(v)) {
        let ms = if f < 1e12 { f * 1000.0 } else { f };
        return Some(ms as i64);
    }
    let s = v.as_str()?;
    let normalized = if let Some(prefix) = s.strip_suffix('Z') {
        format!("{prefix}+00:00")
    } else {
        s.to_owned()
    };
    DateTime::parse_from_rfc3339(&normalized)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn parse_event(row: &Value) -> Option<Value> {
    let obj = row.as_object()?;
    if obj.get("type").and_then(Value::as_str) != Some("assistant")
        || obj.get("isApiErrorMessage") == Some(&Value::Bool(true))
        || obj.get("isUnmetered") == Some(&Value::Bool(true))
    {
        return None;
    }
    let message = obj.get("message")?.as_object()?;
    let model = message.get("model")?.as_str()?;
    if model.is_empty() || model == "<synthetic>" || model.chars().count() > 256 {
        return None;
    }
    let usage = message.get("usage")?.as_object()?;
    let at = parse_timestamp(obj.get("timestamp"))?;
    let message_id_raw = message.get("id");
    let message_id_str = message_id_raw
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let request_id = obj
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            obj.get("requestRef")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        });

    let identity = if let Some(mid) = message_id_str
        && (mid.starts_with("msg_") || mid.starts_with("resp_") || mid.starts_with("chatcmpl-"))
    {
        mid.to_owned()
    } else if let Some(rid) = request_id
        && matches!(
            message_id_raw,
            None | Some(Value::Null) | Some(Value::String(_))
        )
    {
        let normalized_mid = message_id_str.map_or(Value::Null, |s| json!(s));
        serde_json::to_string(&json!([normalized_mid, rid])).ok()?
    } else if let Some(mid) = message_id_str {
        // 兼容非标准 message.id，避免同回复多块退回行 uuid 造成多倍虚增。
        mid.to_owned()
    } else {
        obj.get("uuid")?.as_str()?.to_owned()
    };
    if identity.is_empty() {
        return None;
    }

    let raw_parts: Vec<&Value> = match usage.get("iterations").and_then(Value::as_array) {
        Some(arr) if !arr.is_empty() => arr.iter().collect(),
        _ => vec![obj.get("message")?.get("usage")?],
    };

    let mut parts = Vec::with_capacity(raw_parts.len());
    let mut total_tokens = 0i64;
    for raw_part in raw_parts {
        let Some(part) = raw_part.as_object() else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };
        let ptype = match part.get("type") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_str()),
            _ => return Some(json!({"id": identity, "at": at, "invalid": true})),
        };
        if let Some(kind) = ptype
            && !matches!(
                kind,
                "message" | "fallback_message" | "compaction" | "advisor_message"
            )
        {
            continue;
        }
        if !part.contains_key("input_tokens") || !part.contains_key("output_tokens") {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        }
        let Some(input) = elves_core::valid_safe_int(part.get("input_tokens")) else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };
        let Some(output) = elves_core::valid_safe_int(part.get("output_tokens")) else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };
        let Some(read) = (match part.get("cache_read_input_tokens") {
            None | Some(Value::Null) => Some(0),
            Some(v) => elves_core::valid_safe_int(Some(v)),
        }) else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };
        let Some(create_total) = (match part.get("cache_creation_input_tokens") {
            None | Some(Value::Null) => Some(0),
            Some(v) => elves_core::valid_safe_int(Some(v)),
        }) else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };

        let creation = match part.get("cache_creation") {
            None | Some(Value::Null) => None,
            Some(Value::Object(m)) => Some(m),
            _ => return Some(json!({"id": identity, "at": at, "invalid": true})),
        };
        let hour = match creation.and_then(|c| c.get("ephemeral_1h_input_tokens")) {
            None | Some(Value::Null) => 0,
            Some(v) => match elves_core::valid_safe_int(Some(v)) {
                Some(h) if h <= create_total => h,
                _ => return Some(json!({"id": identity, "at": at, "invalid": true})),
            },
        };
        if let Some(five_min) = creation
            .and_then(|c| c.get("ephemeral_5m_input_tokens"))
            .filter(|v| !v.is_null())
            && elves_core::valid_safe_int(Some(five_min)) != Some(create_total - hour)
        {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        }
        let part_model = match part.get("model") {
            None | Some(Value::Null) => model,
            Some(Value::String(s)) if !s.is_empty() => s.as_str(),
            Some(Value::String(_)) => model,
            Some(_) => return Some(json!({"id": identity, "at": at, "invalid": true})),
        };
        if part_model.chars().count() > 256 {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        }
        let sum = input
            .saturating_add(output)
            .saturating_add(read)
            .saturating_add(create_total);
        if sum > elves_core::MAX_SAFE_INTEGER {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        }
        total_tokens = total_tokens.saturating_add(sum);
        parts.push(json!({
            "model": part_model,
            "input": input,
            "output": output,
            "read": read,
            "write": create_total - hour,
            "hour": hour,
            "context": input + read + create_total,
            "tokens": sum,
            "tier": part.get("service_tier").or_else(|| usage.get("service_tier")).cloned().unwrap_or_else(|| json!("standard")),
            "speed": part.get("speed").or_else(|| usage.get("speed")).cloned().unwrap_or(Value::Null),
            "geo": part.get("inference_geo").or_else(|| usage.get("inference_geo")).cloned().unwrap_or(Value::Null),
        }));
    }

    if parts.is_empty() {
        return None;
    }
    Some(json!({
        "id": identity,
        "at": at,
        "parts": parts,
        "tokens": total_tokens,
    }))
}

fn parse_threshold_key(key: &str, tier_suffix: &str) -> Option<(f64, String)> {
    let rest = key.strip_prefix("input_cost_per_token")?;
    if !rest.starts_with("_above_") {
        return None;
    }
    let rest = if let Some(idx) = rest.find("_tokens") {
        let tail = &rest[idx + "_tokens".len()..];
        if !tail.is_empty() && tail != tier_suffix {
            return None;
        }
        &rest[..idx + "_tokens".len()]
    } else {
        return None;
    };
    let num_part = rest.strip_prefix("_above_")?.strip_suffix("_tokens")?;
    let (digits, mult) = if let Some(d) = num_part.strip_suffix('k') {
        (d, 1_000.0)
    } else if let Some(d) = num_part.strip_suffix('m') {
        (d, 1_000_000.0)
    } else {
        (num_part, 1.0)
    };
    let val: f64 = digits.parse().ok()?;
    Some((val * mult, rest.to_owned()))
}

fn estimate_part(item: &Value, prices: &Value) -> Option<f64> {
    let tokens = item.get("tokens").and_then(Value::as_i64).unwrap_or(0);
    if tokens == 0 {
        return Some(0.0);
    }
    let model = item.get("model").and_then(Value::as_str)?;
    // 直接复用 public_prices::lookup 统一查表真源，避免本机账本与会话计费分叉。
    let row = crate::public_prices::lookup(prices, model)?.as_object()?;

    let tier = match item.get("tier") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        _ => return None,
    };
    let speed = match item.get("speed") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if matches!(s.as_str(), "standard" | "fast") => Some(s.as_str()),
        _ => return None,
    };
    let tier_suffix = match tier {
        None | Some("standard" | "default" | "auto") => "",
        Some("priority" | "fast") => "_priority",
        Some("flex") => "_flex",
        Some("ultrafast") => "_ultrafast",
        Some("batch") => "_batches",
        _ => return None,
    };

    let context = item.get("context").and_then(Value::as_i64).unwrap_or(0) as f64;
    let mut best_limit = 0.0f64;
    let mut long_suffix = String::new();
    for key in row.keys() {
        if let Some((limit, suffix)) = parse_threshold_key(key, tier_suffix)
            && context > limit
            && limit >= best_limit
        {
            best_limit = limit;
            long_suffix = suffix;
        }
    }

    let rate = |base_key: &str| -> Option<f64> {
        let first = format!("{base_key}{long_suffix}{tier_suffix}");
        let second = format!("{base_key}{tier_suffix}{long_suffix}");
        let third = format!("{base_key}{tier_suffix}");
        for cand in [first, second, third] {
            if let Some(v) = valid_json_number(row.get(&cand)) {
                return Some(v);
            }
        }
        None
    };

    let mut cost = 0.0f64;
    for (field, key) in [
        ("input", "input_cost_per_token"),
        ("output", "output_cost_per_token"),
        ("read", "cache_read_input_token_cost"),
        ("write", "cache_creation_input_token_cost"),
        ("hour", "cache_creation_input_token_cost_above_1hr"),
    ] {
        let count = item.get(field).and_then(Value::as_i64).unwrap_or(0);
        if count > 0 {
            let unit = rate(key)?;
            cost += (count as f64) * unit;
        }
    }

    let extra = row
        .get("provider_specific_entry")
        .and_then(Value::as_object);
    if speed == Some("fast") && tier_suffix.is_empty() {
        let mult = valid_json_number(extra.and_then(|e| e.get("fast")))?;
        if mult == 0.0 {
            return None;
        }
        cost *= mult;
    }
    let geo_mult = match item.get("geo") {
        None | Some(Value::Null) => 1.0,
        Some(Value::String(region)) if region.is_empty() || region == "global" => 1.0,
        Some(Value::String(region)) => {
            // 对齐 session_metrics_cost.rs：先查 LiteLLM regional_processing_uplift_multiplier_{geo}，再回退 provider_specific_entry[geo]。
            let uplift_key = format!("regional_processing_uplift_multiplier_{region}");
            valid_json_number(row.get(&uplift_key))
                .filter(|v| *v > 0.0)
                .or_else(|| {
                    valid_json_number(extra.and_then(|e| e.get(region))).filter(|v| *v > 0.0)
                })?
        }
        _ => return None,
    };
    cost *= geo_mult;
    valid_f64(cost).then_some(cost)
}

fn estimate_cost(item: &Value, prices: &Value) -> Option<f64> {
    if item.get("invalid") == Some(&Value::Bool(true)) {
        return None;
    }
    let parts = item.get("parts").and_then(Value::as_array)?;
    let mut sum = 0.0f64;
    for part in parts {
        sum += estimate_part(part, prices)?;
    }
    Some(sum)
}

fn event_quality(item: &Value) -> (bool, i64, usize, bool, i64) {
    let valid = item.get("invalid") != Some(&Value::Bool(true));
    let tokens = item.get("tokens").and_then(Value::as_i64).unwrap_or(0);
    let parts = item
        .get("parts")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let has_fast = parts
        .iter()
        .any(|p| p.get("speed").and_then(Value::as_str) == Some("fast"));
    let sum_hour: i64 = parts
        .iter()
        .filter_map(|p| p.get("hour").and_then(Value::as_i64))
        .sum();
    (valid, tokens, parts.len(), has_fast, sum_hour)
}

fn merge_event(old: Option<Value>, new: Value) -> Value {
    let Some(old) = old else {
        return new;
    };
    let old_at = old.get("at").and_then(Value::as_i64).unwrap_or(i64::MAX);
    let new_at = new.get("at").and_then(Value::as_i64).unwrap_or(i64::MAX);
    let earliest = old_at.min(new_at);
    if old.get("invalid") != Some(&Value::Bool(true))
        && new.get("invalid") != Some(&Value::Bool(true))
        && let (Some(old_parts), Some(new_parts)) = (
            old.get("parts").and_then(Value::as_array),
            new.get("parts").and_then(Value::as_array),
        )
        && old_parts.len() == new_parts.len()
        && old_parts
            .iter()
            .zip(new_parts)
            .all(|(a, b)| a.get("model") == b.get("model"))
    {
        let mut merged_parts = Vec::with_capacity(new_parts.len());
        let mut total_tokens = 0i64;
        let mut ok = true;
        for (a, b) in old_parts.iter().zip(new_parts) {
            let inp = a["input"]
                .as_i64()
                .unwrap_or(0)
                .max(b["input"].as_i64().unwrap_or(0));
            let out = a["output"]
                .as_i64()
                .unwrap_or(0)
                .max(b["output"].as_i64().unwrap_or(0));
            let read = a["read"]
                .as_i64()
                .unwrap_or(0)
                .max(b["read"].as_i64().unwrap_or(0));
            let a_write = a["write"].as_i64().unwrap_or(0);
            let a_hour = a["hour"].as_i64().unwrap_or(0);
            let b_write = b["write"].as_i64().unwrap_or(0);
            let b_hour = b["hour"].as_i64().unwrap_or(0);
            let a_wt = a_write.saturating_add(a_hour);
            let b_wt = b_write.saturating_add(b_hour);
            let (write, hour) = if b_wt > a_wt || (b_wt == a_wt && b_hour >= a_hour) {
                (b_write, b_hour)
            } else {
                (a_write, a_hour)
            };
            let context = inp
                .saturating_add(read)
                .saturating_add(write)
                .saturating_add(hour);
            let tokens = context.saturating_add(out);
            if tokens > elves_core::MAX_SAFE_INTEGER {
                ok = false;
                break;
            }
            total_tokens = total_tokens.saturating_add(tokens);
            let tier = match b.get("tier") {
                Some(v) if !v.is_null() && v.as_str() != Some("standard") => v.clone(),
                _ => a.get("tier").cloned().unwrap_or_else(|| json!("standard")),
            };
            let speed = if a["speed"] == "fast" || b["speed"] == "fast" {
                json!("fast")
            } else if b
                .get("speed")
                .is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
            {
                b["speed"].clone()
            } else {
                a["speed"].clone()
            };
            let geo = if b
                .get("geo")
                .is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
            {
                b["geo"].clone()
            } else {
                a["geo"].clone()
            };
            merged_parts.push(json!({
                "model": b["model"],
                "input": inp,
                "output": out,
                "read": read,
                "write": write,
                "hour": hour,
                "context": context,
                "tokens": tokens,
                "tier": tier,
                "speed": speed,
                "geo": geo,
            }));
        }
        if ok && total_tokens <= elves_core::MAX_SAFE_INTEGER {
            return json!({
                "id": new["id"],
                "at": earliest,
                "parts": merged_parts,
                "tokens": total_tokens,
            });
        }
    }
    let mut chosen = if event_quality(&new) >= event_quality(&old) {
        new
    } else {
        old
    };
    if let Some(obj) = chosen.as_object_mut() {
        obj.insert("at".to_owned(), json!(earliest));
    }
    chosen
}

fn compute_anchor(path: &Path, offset: u64) -> std::io::Result<String> {
    let mut file = open_shared_read(path)?;
    let start = offset.saturating_sub(512);
    let len = (offset - start) as usize;
    file.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)?;
    let digest = Sha256::digest(&buf);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn read_events(
    path: &Path,
    cutoff: i64,
    mut offset: u64,
    deadline: Instant,
    file_mtime_ms: i64,
) -> std::io::Result<(Vec<Value>, bool, u64, i64)> {
    let mut records: HashMap<String, Value> = HashMap::new();
    let mut complete = true;
    let mut bad_pending = false;
    let mut max_bad_at = 0i64;
    let file = open_shared_read(path)?;
    let mut reader = BufReader::new(file);
    reader.seek(SeekFrom::Start(offset))?;
    let mut buf = Vec::new();

    loop {
        if Instant::now() >= deadline {
            break;
        }
        buf.clear();
        let before = reader.stream_position().unwrap_or(offset);
        let mut too_long = false;
        loop {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                break;
            }
            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                let take = pos + 1;
                if buf.len() + take > MAX_LINE {
                    let keep = (MAX_LINE + 1).saturating_sub(buf.len()).min(take);
                    buf.extend_from_slice(&available[..keep]);
                    reader.consume(take);
                    too_long = true;
                } else {
                    buf.extend_from_slice(&available[..take]);
                    reader.consume(take);
                }
                break;
            }
            let len = available.len();
            if buf.len() + len > MAX_LINE {
                let keep = (MAX_LINE + 1).saturating_sub(buf.len()).min(len);
                buf.extend_from_slice(&available[..keep]);
                reader.consume(len);
                too_long = true;
                // 丢弃该超长行剩余字节直到换行或超时；未遇换行（含超时与 EOF）时回退至 before，避免半行错位。
                let drained_newline = elves_core::drain_until_newline(&mut reader, Some(deadline))?;
                if !drained_newline {
                    if bad_pending {
                        let fallback = if file_mtime_ms > 0 {
                            file_mtime_ms
                        } else {
                            elves_core::now_ms() as i64
                        };
                        max_bad_at = max_bad_at.max(fallback);
                    }
                    // 保留已有 complete 状态（不强行写 valid=0, bad_at=0 触发 legacy_bad 循环全量重扫），
                    // 仅靠 new_offset=before != stat.size 令本次 io_complete=false 并在下次续读。
                    return Ok((
                        records.into_values().collect(),
                        complete,
                        before,
                        max_bad_at,
                    ));
                }
                break;
            }
            buf.extend_from_slice(available);
            reader.consume(len);
        }

        if buf.is_empty() {
            break;
        }
        if too_long {
            let prefix_len = buf.len().min(4096);
            let is_assistant = buf[..prefix_len]
                .windows(b"\"assistant\"".len())
                .any(|w| w == b"\"assistant\"");
            if is_assistant {
                complete = false;
                bad_pending = true;
            }
            offset = reader.stream_position().unwrap_or(offset);
            continue;
        }
        if !buf.ends_with(b"\n") {
            offset = before;
            break;
        }
        offset = reader
            .stream_position()
            .unwrap_or(before + buf.len() as u64);
        if !buf
            .windows(b"\"assistant\"".len())
            .any(|w| w == b"\"assistant\"")
        {
            if bad_pending
                && buf
                    .windows(b"\"timestamp\"".len())
                    .any(|w| w == b"\"timestamp\"")
                && let Ok(parsed) = serde_json::from_slice::<Value>(&buf)
                && let Some(ts) = parse_timestamp(parsed.get("timestamp")).filter(|&t| t > 0)
            {
                max_bad_at = max_bad_at.max(ts);
                bad_pending = false;
            }
            continue;
        }
        let Ok(parsed) = serde_json::from_slice::<Value>(&buf) else {
            complete = false;
            bad_pending = true;
            continue;
        };
        if bad_pending && let Some(ts) = parse_timestamp(parsed.get("timestamp")).filter(|&t| t > 0)
        {
            max_bad_at = max_bad_at.max(ts);
            bad_pending = false;
        }
        if let Some(ev) = parse_event(&parsed)
            && ev.get("at").and_then(Value::as_i64).unwrap_or(0) >= cutoff
            && let Some(id) = ev.get("id").and_then(Value::as_str).map(str::to_owned)
        {
            let prev = records.remove(&id);
            records.insert(id, merge_event(prev, ev));
        }
    }
    if bad_pending {
        let fallback = if file_mtime_ms > 0 {
            file_mtime_ms
        } else {
            elves_core::now_ms() as i64
        };
        max_bad_at = max_bad_at.max(fallback);
    }

    Ok((
        records.into_values().collect(),
        complete,
        offset,
        max_bad_at,
    ))
}

fn walk_jsonl_files(root: &Path, out: &mut Vec<PathBuf>, complete: &mut bool) {
    let entries = match fs::read_dir(root) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
        Err(_) => {
            *complete = false;
            return;
        }
    };
    for entry in entries {
        let Ok(entry) = entry else {
            *complete = false;
            continue;
        };
        let path = entry.path();
        if is_reparse_or_symlink(&path) {
            continue;
        }
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                *complete = false;
                continue;
            }
        };
        if meta.is_dir() {
            walk_jsonl_files(&path, out, complete);
        } else if meta.is_file() && path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

pub(crate) fn collect_in(
    now_ms: u64,
    windows_val: &Value,
    prices: &Value,
    projects_root: &Path,
    cache_path: &Path,
) -> anyhow::Result<Value> {
    let now = now_ms as i64;
    let mut windows: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    if let Some(arr) = windows_val.as_array() {
        for w in arr {
            let Some(key) = w.get("key").and_then(Value::as_str) else {
                continue;
            };
            let Some(end) = parse_timestamp(w.get("resetsAt")) else {
                continue;
            };
            let Some(dur) = valid_json_number(w.get("durationMs")).map(|d| d as i64) else {
                continue;
            };
            if dur > 0 && end - dur < now && now < end {
                windows.insert(key.to_owned(), (end - dur, end));
            }
        }
    }
    if windows.is_empty() {
        return Ok(json!({}));
    }
    let min_start = windows.values().map(|(s, _)| *s).min().unwrap_or(now);
    let cutoff = (now - 7 * 86_400_000).min(min_start);

    if let Some(parent) = cache_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut db = Connection::open(cache_path)?;
    db.busy_timeout(Duration::from_millis(500))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS event_time ON events(at);
         CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER, modified TEXT, identity TEXT, offset INTEGER, anchor TEXT, valid INTEGER, checked INTEGER, bad_at INTEGER DEFAULT 0);",
    )?;
    let has_bad_at: bool = {
        let mut stmt = db.prepare("PRAGMA table_info(files)")?;
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .filter_map(Result::ok)
            .collect();
        cols.iter().any(|c| c == "bad_at")
    };
    if !has_bad_at {
        db.execute("ALTER TABLE files ADD COLUMN bad_at INTEGER DEFAULT 0", [])?;
    }

    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM events WHERE at < ?1", params![cutoff])?;
    tx.execute("DELETE FROM files WHERE checked < ?1", params![cutoff])?;

    let mut io_complete = true;
    let mut max_bad_at_all = 0i64;
    let deadline = Instant::now() + SCAN_BUDGET;
    let mut files = Vec::new();
    walk_jsonl_files(projects_root, &mut files, &mut io_complete);

    for path in files {
        let res = (|| -> anyhow::Result<()> {
            let stat = file_stat(&path)?;
            let mtime_ms = (stat.mtime_ns / 1_000_000) as i64;
            if mtime_ms < cutoff {
                return Ok(());
            }
            let rel = path
                .strip_prefix(projects_root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let id_str = format!(
                "{}:{}:{}",
                stat.identity.volume, stat.identity.index_high, stat.identity.index_low
            );
            let mtime_str = stat.mtime_ns.to_string();

            let saved: Option<(i64, String, String, i64, String, i64, i64, i64)> = tx
                .query_row(
                    "SELECT size, modified, identity, offset, anchor, valid, COALESCE(bad_at, 0), COALESCE(checked, 0) FROM files WHERE path = ?1",
                    params![rel],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                        ))
                    },
                )
                .optional()?;

            let legacy_bad = matches!(saved, Some((_, _, _, _, _, 0, 0, _)));
            if !legacy_bad
                && let Some((s_size, ref s_mod, _, s_off, _, s_valid, s_bad_at, _)) = saved
                && s_size == stat.size as i64
                && *s_mod == mtime_str
                && s_off == stat.size as i64
            {
                let eff_bad = if s_bad_at > 0 {
                    s_bad_at
                } else if s_valid == 0 {
                    mtime_ms
                } else {
                    0
                };
                max_bad_at_all = max_bad_at_all.max(eff_bad);
                return Ok(());
            }
            if Instant::now() >= deadline {
                io_complete = false;
                return Ok(());
            }

            let start_offset = if !legacy_bad
                && let Some((_, _, ref s_id, s_off, ref s_anchor, _, _, _)) = saved
                && *s_id == id_str
                && s_off >= 0
                && (s_off as u64) <= stat.size
                && compute_anchor(&path, s_off as u64).ok().as_deref() == Some(s_anchor.as_str())
            {
                s_off as u64
            } else {
                0
            };
            let continued = start_offset > 0;
            let (records, mut valid, new_offset, mut file_bad_at) =
                read_events(&path, cutoff, start_offset, deadline, mtime_ms)?;
            if continued && let Some((_, _, _, _, _, s_valid, s_bad_at, _)) = saved {
                let prev_bad = if s_bad_at > 0 {
                    s_bad_at
                } else if s_valid == 0 {
                    mtime_ms
                } else {
                    0
                };
                file_bad_at = file_bad_at.max(prev_bad);
                valid = valid && (s_valid != 0);
            }
            if new_offset != stat.size {
                io_complete = false;
            }
            max_bad_at_all = max_bad_at_all.max(file_bad_at);

            for item in records {
                let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_owned) else {
                    continue;
                };
                let old: Option<String> = tx
                    .query_row("SELECT data FROM events WHERE id = ?1", params![id], |r| {
                        r.get(0)
                    })
                    .optional()?;
                let old_val = old.and_then(|s| serde_json::from_str::<Value>(&s).ok());
                let merged = merge_event(old_val, item);
                let at = merged.get("at").and_then(Value::as_i64).unwrap_or(now);
                let serialized = serde_json::to_string(&merged)?;
                tx.execute(
                    "INSERT OR REPLACE INTO events (id, at, data) VALUES (?1, ?2, ?3)",
                    params![id, at, serialized],
                )?;
            }

            let new_anchor = compute_anchor(&path, new_offset)?;
            tx.execute(
                "INSERT OR REPLACE INTO files (path, size, modified, identity, offset, anchor, valid, checked, bad_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    rel,
                    stat.size as i64,
                    mtime_str,
                    id_str,
                    new_offset as i64,
                    new_anchor,
                    i64::from(valid),
                    now,
                    file_bad_at,
                ],
            )?;
            Ok(())
        })();
        if res.is_err() {
            io_complete = false;
        }
    }
    // 合并保留窗口内已删除坏文件残留的 bad_at，避免损坏会话被删后窗口立刻伪“痊愈”。
    let stored_bad: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(bad_at), 0) FROM files WHERE valid = 0 AND bad_at > 0",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    max_bad_at_all = max_bad_at_all.max(stored_bad);
    tx.commit()?;

    let mut result = Map::new();
    for (key, (start, end)) in windows {
        let mut stmt = db.prepare("SELECT data FROM events WHERE at >= ?1 AND at <= ?2")?;
        let items: Vec<Value> = stmt
            .query_map(params![start, now], |r| r.get::<_, String>(0))?
            .filter_map(|row| row.ok().and_then(|s| serde_json::from_str(&s).ok()))
            .collect();
        let window_complete = io_complete && max_bad_at_all < start;
        let valid = window_complete
            && !items
                .iter()
                .any(|item| item.get("invalid") == Some(&Value::Bool(true)));
        let tokens = if valid {
            let sum: i64 = items
                .iter()
                .filter_map(|item| item.get("tokens").and_then(Value::as_i64))
                .sum();
            (0..=elves_core::MAX_SAFE_INTEGER)
                .contains(&sum)
                .then_some(sum)
        } else {
            None
        };
        let cost = if valid {
            let mut total = 0.0f64;
            let mut all_priced = true;
            for item in &items {
                if let Some(c) = estimate_cost(item, prices) {
                    total += c;
                } else {
                    all_priced = false;
                    break;
                }
            }
            (all_priced && valid_f64(total)).then_some(total)
        } else {
            None
        };
        result.insert(
            key,
            json!({
                "source": "claude-local-journal",
                "observedAtMs": now,
                "windowStartMs": start,
                "windowEndMs": end,
                "usedCostUsd": cost,
                "usedTokens": tokens,
            }),
        );
    }
    Ok(Value::Object(result))
}

pub(crate) fn collect(now_ms: u64, windows: &Value, prices: &Value) -> anyhow::Result<Value> {
    let projects_root = default_claude_root().join("projects");
    let scope_source = fs::canonicalize(&projects_root)
        .map(|p| elves_core::strip_verbatim_prefix(&p, false))
        .unwrap_or_else(|_| projects_root.clone());
    let digest = Sha256::digest(scope_source.to_string_lossy().as_bytes());
    let mut scope = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut scope, "{b:02x}");
    }
    let cache_path = crate::paths::default_app_state_dir()
        .join("claude-usage")
        .join(format!("usage-ledger-v1-{scope}.sqlite"));
    collect_in(now_ms, windows, prices, &projects_root, &cache_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_001_advisor_fallback_null_cache_unmetered_split_max_geo_fast_and_bad_at_window_scope()
    {
        let dir = tempfile::tempdir().unwrap();
        let projects = dir.path().join("projects");
        fs::create_dir_all(&projects).unwrap();
        let cache = dir.path().join("usage.sqlite");
        let now = elves_core::now_ms();
        let five_end = now + 9_000_000;
        let seven_end = now + 302_400_000;
        let windows = json!([
            {"key": "fiveHour", "durationMs": 18_000_000, "resetsAt": five_end},
            {"key": "sevenDay", "durationMs": 604_800_000, "resetsAt": seven_end}
        ]);
        let prices = json!({
            "claude-sonnet-5-5": {
                "input_cost_per_token": 3e-6,
                "output_cost_per_token": 1.5e-5,
                "cache_read_input_token_cost": 3e-7,
                "cache_creation_input_token_cost": 3.75e-6,
                "input_cost_per_token_priority": 6e-6,
                "output_cost_per_token_priority": 3e-5,
                "regional_processing_uplift_multiplier_us": 1.1
            }
        });

        // 1) 历史损坏文件（mtime 早于 5h 窗口起点、但在 7d 窗口内）：不应毒害 5h，但应令 7d 诚实返回未知。
        let old_bad = projects.join("old-bad.jsonl");
        fs::write(&old_bad, "{\"type\":\"assistant\", corrupted\n").unwrap();
        let old_time = std::time::UNIX_EPOCH + std::time::Duration::from_millis(now - 25_000_000);
        fs::OpenOptions::new()
            .write(true)
            .open(&old_bad)
            .unwrap()
            .set_modified(old_time)
            .unwrap();

        // 2) 活跃日志文件：覆盖 isUnmetered、advisor_message/fallback_message、显式 null 缓存、
        //    非标准 message.id 分块流式 max 合并、fast + regional_processing_uplift_multiplier_us 计费。
        let active = projects.join("active.jsonl");
        let rows = [
            // isUnmetered 必须跳过
            json!({
                "type": "assistant",
                "uuid": "u-unmetered",
                "timestamp": now - 5_000,
                "isUnmetered": true,
                "message": {"id": "req-unmetered", "model": "claude-sonnet-5-5", "usage": {"input_tokens": 9999, "output_tokens": 999}}
            }),
            // 非标准 message.id 两段流式行：一段给 input，一段给最终 output + null cache，应按字段取 max（100+25=125）且走 fast + us 区域加成
            json!({
                "type": "assistant",
                "uuid": "u-split-1",
                "timestamp": now - 4_000,
                "message": {
                    "id": "custom-req-42",
                    "model": "anthropic.claude-sonnet-5-5-v1:0",
                    "usage": {
                        "input_tokens": 100,
                        "output_tokens": 5,
                        "service_tier": "fast",
                        "inference_geo": "us"
                    }
                }
            }),
            json!({
                "type": "assistant",
                "uuid": "u-split-2",
                "timestamp": now - 3_000,
                "message": {
                    "id": "custom-req-42",
                    "model": "anthropic.claude-sonnet-5-5-v1:0",
                    "usage": {
                        "input_tokens": 0,
                        "output_tokens": 25,
                        "cache_read_input_tokens": null,
                        "cache_creation_input_tokens": null,
                        "service_tier": "fast",
                        "inference_geo": "us"
                    }
                }
            }),
            // advisor_message + fallback_message 迭代应全部纳入，未知辅助类型被跳过
            json!({
                "type": "assistant",
                "uuid": "u-iter",
                "timestamp": now - 2_000,
                "message": {
                    "id": "req-iter",
                    "model": "claude-sonnet-5-5",
                    "usage": {
                        "input_tokens": 999_999,
                        "output_tokens": 999,
                        "iterations": [
                            {"type": "advisor_message", "input_tokens": 50, "output_tokens": 10},
                            {"type": "fallback_message", "input_tokens": 40, "output_tokens": 5, "cache_read_input_tokens": 20},
                            {"type": "unknown_aux", "input_tokens": 777, "output_tokens": 77}
                        ]
                    }
                }
            }),
        ];
        fs::write(
            &active,
            rows.iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("\n")
                + "\n",
        )
        .unwrap();

        let out = collect_in(now, &windows, &prices, &projects, &cache).unwrap();
        // 5h 窗口完全不受 7h 前损坏文件影响：
        // custom-req-42 = 100 + 25 = 125；req-iter = (50+10) + (40+5+20) = 125；合计 250
        assert_eq!(out["fiveHour"]["usedTokens"], 250);
        let expected_cost = (100.0 * 6e-6 + 25.0 * 3e-5) * 1.1
            + (50.0 * 3e-6 + 10.0 * 1.5e-5)
            + (40.0 * 3e-6 + 5.0 * 1.5e-5 + 20.0 * 3e-7);
        let actual_cost = out["fiveHour"]["usedCostUsd"].as_f64().unwrap();
        assert!(
            (actual_cost - expected_cost).abs() < 1e-12,
            "actual={actual_cost}, expected={expected_cost}"
        );
        // 7d 窗口包含 7 小时前的损坏文件，因此必须保持未知（null）而非伪造偏小值
        assert!(out["sevenDay"]["usedTokens"].is_null());
        assert!(out["sevenDay"]["usedCostUsd"].is_null());
    }

    #[test]
    fn read_events_handles_overlong_line_newline_and_eof_rollback() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let now = elves_core::now_ms() as i64;
        let chunk = vec![b'x'; 64 * 1024];

        // 1) 超长行未遇到 '\n' 直达 EOF：必须回退至行首 offset=0，不前进偏移
        let eof_path = dir.path().join("overlong-eof.jsonl");
        {
            let mut f = fs::File::create(&eof_path).unwrap();
            let mut written = 0usize;
            while written <= MAX_LINE + 64 * 1024 {
                f.write_all(&chunk).unwrap();
                written += chunk.len();
            }
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        let (_, complete, new_offset, _) = read_events(&eof_path, 0, 0, deadline, now).unwrap();
        assert!(complete);
        assert_eq!(new_offset, 0);

        // 2) 超长行以 '\n' 结尾并紧跟有效行：完整跳过超长行并推进到文件末尾，后续有效行被解析
        let nl_path = dir.path().join("overlong-nl.jsonl");
        let valid_row = json!({
            "type": "assistant",
            "uuid": "u-after-overlong",
            "timestamp": now,
            "message": {
                "id": "req-after-overlong",
                "model": "claude-sonnet-5-5",
                "usage": {"input_tokens": 10, "output_tokens": 5}
            }
        })
        .to_string();
        let expected_len = {
            let mut f = fs::File::create(&nl_path).unwrap();
            let mut written = 0usize;
            while written <= MAX_LINE + 64 * 1024 {
                f.write_all(&chunk).unwrap();
                written += chunk.len();
            }
            f.write_all(b"\n").unwrap();
            f.write_all(valid_row.as_bytes()).unwrap();
            f.write_all(b"\n").unwrap();
            f.metadata().unwrap().len()
        };
        let (rows, _, new_offset, _) = read_events(&nl_path, 0, 0, deadline, now).unwrap();
        assert_eq!(new_offset, expected_len);
        assert_eq!(rows.len(), 1);
    }
}
