//! 本机 Windows Claude 原生日志按需消耗统计账本（1:1 对应 `claude_usage_stats.py`）。
//!
//! 仅只读扫描 `<CLAUDE_CONFIG_DIR>\projects\**\*.jsonl` 中的 assistant 用量记录，
//! 在本地 SQLite 中按消息身份去重缓存数字与时间戳，不缓存对话正文或凭据，导出 `source: "claude-local-journal"`。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::DateTime;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::{
    default_claude_root, file_stat, is_reparse_or_symlink, open_shared_read, strip_verbatim_prefix,
};

const SAFE_INTEGER: i64 = 9_007_199_254_740_991;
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

fn valid_json_int(value: Option<&Value>) -> Option<i64> {
    let v = value?;
    if v.is_boolean() || v.is_f64() {
        return None;
    }
    let n = v.as_i64()?;
    (0..=SAFE_INTEGER).contains(&n).then_some(n)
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
    let message_id = message.get("id");
    let request_id = obj
        .get("requestId")
        .or_else(|| obj.get("requestRef"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    let identity = if let Some(mid) = message_id.and_then(Value::as_str)
        && (mid.starts_with("msg_") || mid.starts_with("resp_") || mid.starts_with("chatcmpl-"))
    {
        mid.to_owned()
    } else if let Some(rid) = request_id
        && matches!(message_id, None | Some(Value::Null) | Some(Value::String(_)))
    {
        serde_json::to_string(&json!([message_id.unwrap_or(&Value::Null), rid])).ok()?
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
        let ptype = part.get("type").and_then(Value::as_str);
        if !matches!(ptype, None | Some("message" | "compaction")) {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        }
        if !part.contains_key("input_tokens") || !part.contains_key("output_tokens") {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        }
        let Some(input) = valid_json_int(part.get("input_tokens")) else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };
        let Some(output) = valid_json_int(part.get("output_tokens")) else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };
        let Some(read) = valid_json_int(Some(
            part.get("cache_read_input_tokens").unwrap_or(&json!(0)),
        )) else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };
        let Some(create_total) = valid_json_int(Some(
            part.get("cache_creation_input_tokens").unwrap_or(&json!(0)),
        )) else {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        };

        let creation = match part.get("cache_creation") {
            None | Some(Value::Null) => None,
            Some(Value::Object(m)) => Some(m),
            _ => return Some(json!({"id": identity, "at": at, "invalid": true})),
        };
        let hour = match creation.and_then(|c| c.get("ephemeral_1h_input_tokens")) {
            None => 0,
            Some(v) => match valid_json_int(Some(v)) {
                Some(h) if h <= create_total => h,
                _ => return Some(json!({"id": identity, "at": at, "invalid": true})),
            },
        };
        if let Some(five_min) = creation.and_then(|c| c.get("ephemeral_5m_input_tokens"))
            && valid_json_int(Some(five_min)) != Some(create_total - hour)
        {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        }
        let part_model = part
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(model);
        if part_model.chars().count() > 256 {
            return Some(json!({"id": identity, "at": at, "invalid": true}));
        }
        let sum = input
            .saturating_add(output)
            .saturating_add(read)
            .saturating_add(create_total);
        if sum > SAFE_INTEGER {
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

    Some(json!({
        "id": identity,
        "at": at,
        "parts": parts,
        "tokens": total_tokens,
    }))
}

fn strip_variant_suffix(s: &str) -> &str {
    if let Some(base) = s.strip_suffix("[1m]") {
        return base;
    }
    if s.ends_with(')')
        && let Some(open) = s.rfind('(')
    {
        let inner = &s[open + 1..s.len() - 1];
        if matches!(
            inner,
            "thinking" | "think" | "high" | "medium" | "low" | "minimal" | "xhigh" | "max" | "none"
        ) || (!inner.is_empty() && inner.bytes().all(|b| b.is_ascii_digit()))
        {
            return &s[..open];
        }
    }
    for sep in ['-', ':'] {
        for tag in [
            "thinking", "think", "high", "medium", "low", "minimal", "xhigh", "max", "none",
        ] {
            let suffix = format!("{sep}{tag}");
            if let Some(base) = s.strip_suffix(&suffix) {
                return base;
            }
        }
    }
    s
}

fn strip_date_suffix(s: &str) -> &str {
    if s.len() > 9 {
        let split = s.len() - 9;
        if s.as_bytes()[split] == b'-' && s.as_bytes()[split + 1..].iter().all(u8::is_ascii_digit) {
            return &s[..split];
        }
    }
    s
}

fn swap_version_sep_once(s: &str, from: u8, to: char) -> String {
    let bytes = s.as_bytes();
    for i in 1..bytes.len().saturating_sub(1) {
        if bytes[i] == from && bytes[i - 1].is_ascii_digit() && bytes[i + 1].is_ascii_digit() {
            if from == b'-' {
                let mut digit_end = i + 1;
                while digit_end < bytes.len() && bytes[digit_end].is_ascii_digit() {
                    digit_end += 1;
                }
                let digits = digit_end - (i + 1);
                let ok_after = digit_end == bytes.len() || bytes[digit_end] == b'-';
                if !(1..=2).contains(&digits) || !ok_after {
                    continue;
                }
            }
            let mut out = String::with_capacity(s.len());
            out.push_str(&s[..i]);
            out.push(to);
            out.push_str(&s[i + 1..]);
            return out;
        }
    }
    s.to_owned()
}

fn price_candidates(model: &str) -> Vec<String> {
    let raw = model.trim();
    if raw.is_empty() {
        return Vec::new();
    }
    let lower = raw.to_ascii_lowercase();
    let mut roots = vec![raw.to_owned(), lower.clone()];
    for prefix in ["anthropic/", "openai/", "google/", "gemini/"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            roots.push(rest.to_owned());
        }
    }
    let mut tail = lower.as_str();
    while let Some((_, rest)) = tail.split_once('/') {
        tail = rest;
        if !tail.is_empty() {
            roots.push(tail.to_owned());
        }
    }
    let mut expanded = Vec::new();
    for item in roots {
        let mut cur = item.as_str();
        while !cur.is_empty() {
            expanded.push(cur.to_owned());
            let stripped = strip_variant_suffix(cur);
            if stripped == cur || stripped.is_empty() {
                break;
            }
            cur = stripped;
        }
    }
    let mut ordered = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |name: String| {
        if !name.is_empty() && seen.insert(name.clone()) {
            ordered.push(name);
        }
    };
    for item in expanded {
        let undated = strip_date_suffix(&item);
        for base in [item.as_str(), undated] {
            push(base.to_owned());
            let dotted = swap_version_sep_once(base, b'-', '.');
            let dashed = swap_version_sep_once(base, b'.', '-');
            for variant in [base.to_owned(), dotted, dashed] {
                let is_slashless = !variant.contains('/');
                let v_clone = variant.clone();
                push(variant);
                if is_slashless {
                    if v_clone.starts_with("claude-") {
                        push(format!("anthropic/{v_clone}"));
                    } else if v_clone.starts_with("gpt-")
                        || v_clone.starts_with("o1")
                        || v_clone.starts_with("o3")
                        || v_clone.starts_with("o4")
                    {
                        push(format!("openai/{v_clone}"));
                    } else if v_clone.starts_with("gemini-") {
                        push(format!("google/{v_clone}"));
                        push(format!("gemini/{v_clone}"));
                    }
                }
            }
        }
    }
    ordered
}

fn parse_threshold_key(key: &str) -> Option<(f64, String)> {
    let rest = key.strip_prefix("input_cost_per_token")?;
    if !rest.starts_with("_above_") {
        return None;
    }
    let rest = if let Some(idx) = rest.find("_tokens") {
        let tail = &rest[idx + "_tokens".len()..];
        if !matches!(
            tail,
            "" | "_priority" | "_flex" | "_ultrafast" | "_batches"
        ) {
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

fn estimate_part(item: &Value, models: &Map<String, Value>) -> Option<f64> {
    let tokens = item.get("tokens").and_then(Value::as_i64).unwrap_or(0);
    if tokens == 0 {
        return Some(0.0);
    }
    let model = item.get("model").and_then(Value::as_str)?;
    let row = price_candidates(model)
        .into_iter()
        .find_map(|k| models.get(&k).and_then(Value::as_object))?;

    let context = item.get("context").and_then(Value::as_i64).unwrap_or(0) as f64;
    let mut best_limit = 0.0f64;
    let mut long_suffix = String::new();
    for key in row.keys() {
        if let Some((limit, suffix)) = parse_threshold_key(key)
            && context > limit
            && limit >= best_limit
        {
            best_limit = limit;
            long_suffix = suffix;
        }
    }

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
        Some("priority") => "_priority",
        Some("flex") => "_flex",
        Some("ultrafast") => "_ultrafast",
        Some("batch") => "_batches",
        _ => return None,
    };

    let rate = |base_key: &str| -> Option<f64> {
        let first = format!("{base_key}{long_suffix}{tier_suffix}");
        let second = format!("{base_key}{tier_suffix}");
        for cand in [first, second] {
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
        Some(Value::String(region)) => match extra.and_then(|e| e.get(region)) {
            None => 1.0,
            Some(v) => valid_json_number(Some(v))?,
        },
        _ => return None,
    };
    if geo_mult == 0.0 {
        return None;
    }
    cost *= geo_mult;
    valid_f64(cost).then_some(cost)
}

fn estimate_cost(item: &Value, models: &Map<String, Value>) -> Option<f64> {
    if item.get("invalid") == Some(&Value::Bool(true)) {
        return None;
    }
    let parts = item.get("parts").and_then(Value::as_array)?;
    let mut sum = 0.0f64;
    for part in parts {
        sum += estimate_part(part, models)?;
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
    let mut chosen = if event_quality(&new) >= event_quality(&old) {
        new
    } else {
        old
    };
    if let Some(obj) = chosen.as_object_mut() {
        obj.insert("at".to_owned(), json!(old_at.min(new_at)));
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
) -> std::io::Result<(Vec<Value>, bool, u64)> {
    let mut records: HashMap<String, Value> = HashMap::new();
    let mut complete = true;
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
                // 丢弃该超长行剩余字节直到换行或超时。
                while Instant::now() < deadline {
                    let rest = reader.fill_buf()?;
                    if rest.is_empty() {
                        return Ok((records.into_values().collect(), false, before));
                    }
                    if let Some(nl) = rest.iter().position(|&b| b == b'\n') {
                        reader.consume(nl + 1);
                        break;
                    }
                    let rlen = rest.len();
                    reader.consume(rlen);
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
            complete = complete && !is_assistant;
            offset = reader.stream_position().unwrap_or(offset);
            continue;
        }
        if !buf.ends_with(b"\n") {
            offset = before;
            break;
        }
        offset = reader.stream_position().unwrap_or(before + buf.len() as u64);
        if !buf
            .windows(b"\"assistant\"".len())
            .any(|w| w == b"\"assistant\"")
        {
            continue;
        }
        let Ok(parsed) = serde_json::from_slice::<Value>(&buf) else {
            complete = false;
            continue;
        };
        if let Some(ev) = parse_event(&parsed)
            && ev.get("at").and_then(Value::as_i64).unwrap_or(0) >= cutoff
            && let Some(id) = ev.get("id").and_then(Value::as_str).map(str::to_owned)
        {
            let prev = records.remove(&id);
            records.insert(id, merge_event(prev, ev));
        }
    }

    Ok((records.into_values().collect(), complete, offset))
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
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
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
         CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER, modified TEXT, identity TEXT, offset INTEGER, anchor TEXT, valid INTEGER, checked INTEGER);",
    )?;

    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM events WHERE at < ?1", params![cutoff])?;
    tx.execute("DELETE FROM files WHERE checked < ?1", params![cutoff])?;

    let mut complete = true;
    let deadline = Instant::now() + SCAN_BUDGET;
    let mut files = Vec::new();
    walk_jsonl_files(projects_root, &mut files, &mut complete);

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

            let saved: Option<(i64, String, String, i64, String, i64)> = tx
                .query_row(
                    "SELECT size, modified, identity, offset, anchor, valid FROM files WHERE path = ?1",
                    params![rel],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )
                .optional()?;

            if let Some((s_size, ref s_mod, _, s_off, _, s_valid)) = saved
                && s_size == stat.size as i64
                && *s_mod == mtime_str
                && s_off == stat.size as i64
            {
                complete = complete && (s_valid != 0);
                return Ok(());
            }
            if Instant::now() >= deadline {
                complete = false;
                return Ok(());
            }

            let start_offset = if let Some((_, _, ref s_id, s_off, ref s_anchor, _)) = saved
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
            let (records, mut valid, new_offset) =
                read_events(&path, cutoff, start_offset, deadline)?;
            if continued
                && let Some((_, _, _, _, _, s_valid)) = saved
            {
                valid = valid && (s_valid != 0);
            }
            complete = complete && valid && new_offset == stat.size;

            for item in records {
                let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_owned) else {
                    continue;
                };
                let old: Option<String> = tx
                    .query_row(
                        "SELECT data FROM events WHERE id = ?1",
                        params![id],
                        |r| r.get(0),
                    )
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
                "INSERT OR REPLACE INTO files (path, size, modified, identity, offset, anchor, valid, checked) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    rel,
                    stat.size as i64,
                    mtime_str,
                    id_str,
                    new_offset as i64,
                    new_anchor,
                    i64::from(valid),
                    now,
                ],
            )?;
            Ok(())
        })();
        if res.is_err() {
            complete = false;
        }
    }
    tx.commit()?;

    let models = prices.as_object().cloned().unwrap_or_default();
    let mut result = Map::new();
    for (key, (start, end)) in windows {
        let mut stmt = db.prepare("SELECT data FROM events WHERE at >= ?1 AND at <= ?2")?;
        let items: Vec<Value> = stmt
            .query_map(params![start, now], |r| r.get::<_, String>(0))?
            .filter_map(|row| row.ok().and_then(|s| serde_json::from_str(&s).ok()))
            .collect();
        let valid = complete
            && !items
                .iter()
                .any(|item| item.get("invalid") == Some(&Value::Bool(true)));
        let tokens = if valid {
            let sum: i64 = items
                .iter()
                .filter_map(|item| item.get("tokens").and_then(Value::as_i64))
                .sum();
            (0..=SAFE_INTEGER).contains(&sum).then_some(sum)
        } else {
            None
        };
        let cost = if valid {
            let mut total = 0.0f64;
            let mut all_priced = true;
            for item in &items {
                if let Some(c) = estimate_cost(item, &models) {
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
        .map(|p| strip_verbatim_prefix(&p))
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
