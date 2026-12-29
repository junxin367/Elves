//! Elves Debug 专用三端原样线流飞行记录器（仅 `#[cfg(feature = "debug-edition")]` 编译，正式版物理剔除零代码、零开销）。
//!
//! 用户要求（2026-12-28）：Debug 回放须基于三端（Codex / Claude / Antigravity）真实线上数据流发现未预见渲染异常，
//! 且绝不能把记录开销或文件写入带给正式版（`~/.elves`）。本模块仅在 `debug-edition` 下拦截：
//! 1) `channels::publish_event` 广播给前端的标准事件帧；
//! 2) `http_api::execute_read_value` 返回给前端的会话级 `/api/read/*` 请求与原始响应体。

use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const FLIGHT_DIR_NAME: &str = "flight-records";
const WSL_ENV_CACHE_FILE: &str = "wsl-environments-cache.json";
const MAX_SINGLE_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_RECORD_FILES: usize = 24;
const CHANNEL_CAPACITY: usize = 1024;
const FORBIDDEN_DISTRO: &str = "wsl-cc-us";

static FLIGHT_SEQ: AtomicU64 = AtomicU64::new(1);
static FLIGHT_WORKER: OnceLock<SyncSender<FlightCommand>> = OnceLock::new();
static FORBIDDEN_THREADS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
type ForbiddenIdsCacheEntry = (Option<SystemTime>, Arc<HashSet<String>>);
static FORBIDDEN_IDS_CACHE: OnceLock<Mutex<HashMap<PathBuf, ForbiddenIdsCacheEntry>>> =
    OnceLock::new();

enum FlightCommand {
    Append {
        flight_dir: PathBuf,
        file_stem: String,
        line: String,
    },
    Purge {
        flight_dir: PathBuf,
        file_stem: String,
    },
    #[cfg(test)]
    Flush(mpsc::SyncSender<()>),
}

fn forbidden_threads() -> &'static Mutex<HashSet<String>> {
    FORBIDDEN_THREADS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn is_thread_blacklisted(thread_id: &str) -> bool {
    forbidden_threads()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(thread_id)
}

fn blacklist_and_purge_thread(state_dir: &Path, thread_id: &str) {
    forbidden_threads()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(thread_id.to_owned());
    let _ = worker_sender().try_send(FlightCommand::Purge {
        flight_dir: state_dir.join(FLIGHT_DIR_NAME),
        file_stem: sanitize_thread_stem(thread_id),
    });
}

fn load_forbidden_instance_ids(state_dir: &Path) -> Arc<HashSet<String>> {
    let cache_path = state_dir.join(WSL_ENV_CACHE_FILE);
    let mtime = fs::metadata(&cache_path)
        .ok()
        .and_then(|meta| meta.modified().ok());
    let cache = FORBIDDEN_IDS_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((cached_mtime, cached_ids)) = cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(state_dir)
        && *cached_mtime == mtime
    {
        return Arc::clone(cached_ids);
    }
    let mut out = HashSet::new();
    if let Ok(bytes) = fs::read(&cache_path)
        && let Ok(entries) = serde_json::from_slice::<Vec<Value>>(&bytes)
    {
        for entry in entries {
            let env = entry.get("env").unwrap_or(&entry);
            let distro = env
                .get("distribution")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !distro.eq_ignore_ascii_case(FORBIDDEN_DISTRO) {
                continue;
            }
            let user = env.get("user").and_then(Value::as_str).unwrap_or("");
            for backend in ["claude", "antigravity", "codex"] {
                out.insert(crate::instances::id(backend, distro, user));
            }
        }
    }
    let arc = Arc::new(out);
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(state_dir.to_path_buf(), (mtime, Arc::clone(&arc)));
    arc
}

fn enqueue_flight_record(state_dir: &Path, thread_id: &str, record: &Value) {
    if let Ok(line) = serde_json::to_string(record) {
        let _ = worker_sender().try_send(FlightCommand::Append {
            flight_dir: state_dir.join(FLIGHT_DIR_NAME),
            file_stem: sanitize_thread_stem(thread_id),
            line,
        });
    }
}

fn is_allowed_debug_state_dir(state_dir: &Path) -> bool {
    if !elves_core::paths::is_debug_edition() {
        return false;
    }
    let name = state_dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    // 硬性拒绝正式版状态目录 `.elves`，确保任何环境变量误配都不会污染正式版目录。
    !name.eq_ignore_ascii_case(elves_core::paths::PRODUCTION_APP_STATE_DIR)
}

fn contains_forbidden_instance(v: &Value, forbidden_ids: &HashSet<String>) -> bool {
    match v {
        Value::String(s) => {
            s.to_ascii_lowercase().contains(FORBIDDEN_DISTRO)
                || (!forbidden_ids.is_empty() && forbidden_ids.contains(s.as_str()))
        }
        Value::Array(arr) => arr
            .iter()
            .any(|item| contains_forbidden_instance(item, forbidden_ids)),
        Value::Object(map) => map
            .values()
            .any(|val| contains_forbidden_instance(val, forbidden_ids)),
        _ => false,
    }
}

fn check_forbidden_and_purge(
    state_dir: &Path,
    thread_id: &str,
    wsl_distribution: Option<&str>,
    payloads: &[&Value],
) -> bool {
    if is_thread_blacklisted(thread_id) {
        return true;
    }
    let distro_blocked =
        wsl_distribution.is_some_and(|d| d.trim().eq_ignore_ascii_case(FORBIDDEN_DISTRO));
    let blocked = distro_blocked || {
        let forbidden_ids = load_forbidden_instance_ids(state_dir);
        payloads
            .iter()
            .any(|p| contains_forbidden_instance(p, &forbidden_ids))
    };
    if blocked {
        blacklist_and_purge_thread(state_dir, thread_id);
    }
    blocked
}

pub(crate) fn extract_event_thread_id(event: &Value) -> Option<&str> {
    let params = event.get("params")?;
    params
        .get("threadId")
        .and_then(Value::as_str)
        .or_else(|| {
            params
                .get("thread")
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
        })
        .filter(|s| !s.trim().is_empty())
}

pub(crate) fn extract_read_thread_id<'a>(req: &'a Value, res: &'a Value) -> Option<&'a str> {
    req.get("threadId")
        .and_then(Value::as_str)
        .or_else(|| {
            res.get("threadId").and_then(Value::as_str).or_else(|| {
                res.get("thread")
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
            })
        })
        .filter(|s| !s.trim().is_empty())
}

fn sanitize_thread_stem(thread_id: &str) -> String {
    let mut out = String::with_capacity(thread_id.len().min(96));
    for ch in thread_id.chars().take(96) {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "session".to_owned()
    } else {
        out
    }
}

fn worker_sender() -> &'static SyncSender<FlightCommand> {
    FLIGHT_WORKER.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel::<FlightCommand>(CHANNEL_CAPACITY);
        let _ = std::thread::Builder::new()
            .name("elves-debug-flight-recorder".to_owned())
            .spawn(move || {
                while let Ok(cmd) = rx.recv() {
                    match cmd {
                        FlightCommand::Append {
                            flight_dir,
                            file_stem,
                            line,
                        } => {
                            let _ = write_flight_line(&flight_dir, &file_stem, &line);
                        }
                        FlightCommand::Purge {
                            flight_dir,
                            file_stem,
                        } => {
                            let _ = fs::remove_file(flight_dir.join(format!("{file_stem}.jsonl")));
                        }
                        #[cfg(test)]
                        FlightCommand::Flush(ack) => {
                            let _ = ack.send(());
                        }
                    }
                }
            });
        tx
    })
}

fn write_flight_line(flight_dir: &Path, file_stem: &str, line: &str) -> std::io::Result<()> {
    fs::create_dir_all(flight_dir)?;
    let path = flight_dir.join(format!("{file_stem}.jsonl"));
    if let Ok(meta) = fs::metadata(&path)
        && meta.len() >= MAX_SINGLE_FILE_BYTES
    {
        if let Ok(existing) = fs::read_to_string(&path) {
            let mut keep_from = existing.len() / 2;
            while keep_from < existing.len() && !existing.is_char_boundary(keep_from) {
                keep_from += 1;
            }
            let tail = existing[keep_from..]
                .find('\n')
                .map(|idx| &existing[keep_from + idx + 1..])
                .unwrap_or("");
            fs::write(&path, tail)?;
        }
    }
    let is_new = !path.exists();
    let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
    file.write_all(line.as_bytes())?;
    file.write_all(b"\n")?;
    if is_new {
        prune_oldest_flight_files(flight_dir);
    }
    Ok(())
}

fn prune_oldest_flight_files(flight_dir: &Path) {
    let Ok(entries) = fs::read_dir(flight_dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|ent| {
            let path = ent.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                return None;
            }
            let mtime = ent
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(UNIX_EPOCH);
            Some((mtime, path))
        })
        .collect();
    if files.len() <= MAX_RECORD_FILES {
        return;
    }
    files.sort_by_key(|(mtime, _)| *mtime);
    let remove_count = files.len() - MAX_RECORD_FILES;
    for (_, old_path) in files.into_iter().take(remove_count) {
        let _ = fs::remove_file(old_path);
    }
}

/// 在 `channels::publish_event` 拦截广播给前端的标准实时事件帧（非阻塞 `try_send`）。
pub(crate) fn record_published_event(
    state_dir: &Path,
    event_payload: &Value,
    wsl_distribution: Option<&str>,
) {
    if !is_allowed_debug_state_dir(state_dir) {
        return;
    }
    let method = event_payload
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("");
    if method.is_empty()
        || method.starts_with("remote/heartbeat")
        || method.starts_with("remote/pong")
    {
        return;
    }
    let Some(thread_id) = extract_event_thread_id(event_payload) else {
        return;
    };
    if check_forbidden_and_purge(state_dir, thread_id, wsl_distribution, &[event_payload]) {
        return;
    }
    let seq = FLIGHT_SEQ.fetch_add(1, Ordering::Relaxed);
    let record = json!({
        "seq": seq,
        "atMs": elves_core::now_ms(),
        "kind": "event",
        "threadId": thread_id,
        "method": method,
        "payload": event_payload,
    });
    enqueue_flight_record(state_dir, thread_id, &record);
}

/// 在 `http_api::execute_read_value` 拦截会话级 `/api/read/*` 请求与原始返回 JSON（非阻塞 `try_send`）。
pub(crate) fn record_read_exchange(
    state_dir: &Path,
    action: &str,
    req_payload: &Value,
    res_payload: &Value,
    dur_ms: f64,
    wsl_distribution: Option<&str>,
) {
    if !is_allowed_debug_state_dir(state_dir) {
        return;
    }
    if !matches!(
        action,
        "history"
            | "thread"
            | "turnsAround"
            | "turnIndex"
            | "hydrateOutput"
            | "queue"
            | "queueEdit"
            | "sendState"
            | "relatedThreads"
    ) {
        return;
    }
    let Some(thread_id) = extract_read_thread_id(req_payload, res_payload) else {
        return;
    };
    if check_forbidden_and_purge(
        state_dir,
        thread_id,
        wsl_distribution,
        &[req_payload, res_payload],
    ) {
        return;
    }
    let at_ms = elves_core::now_ms();
    let safe_dur = if dur_ms.is_finite() && dur_ms >= 0.0 {
        (dur_ms * 10.0).round() / 10.0
    } else {
        0.0
    };
    let req_at_ms = at_ms.saturating_sub(safe_dur.round() as u64);
    let seq = FLIGHT_SEQ.fetch_add(1, Ordering::Relaxed);
    let record = json!({
        "seq": seq,
        "reqAtMs": req_at_ms,
        "atMs": at_ms,
        "durMs": safe_dur,
        "kind": "read",
        "action": action,
        "threadId": thread_id,
        "req": req_payload,
        "res": res_payload,
    });
    enqueue_flight_record(state_dir, thread_id, &record);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flush_worker() {
        let (tx, rx) = mpsc::sync_channel(1);
        worker_sender()
            .send(FlightCommand::Flush(tx))
            .expect("flight worker alive");
        rx.recv().expect("flight worker flushed");
    }

    #[test]
    fn records_events_and_reads_in_debug_dir_while_blocking_prod_and_wsl_cc_us() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let debug_dir = tmp.path().join(".elves-debug");
        let prod_dir = tmp.path().join(".elves");
        fs::create_dir_all(&debug_dir).expect("create debug_dir");
        // 写入非敏感 WSL 环境缓存，模拟真实的 wsl-cc-us 哈希 instanceId（不含明文 "wsl-cc-us"）
        fs::write(
            debug_dir.join(WSL_ENV_CACHE_FILE),
            serde_json::to_vec(&json!([{"env": {"distribution": "wsl-cc-us", "user": "devuser"}}]))
                .expect("serialize env cache"),
        )
        .expect("write env cache");
        let hashed_forbidden_instance = crate::instances::id("claude", "wsl-cc-us", "devuser");
        assert!(!hashed_forbidden_instance.contains("wsl-cc-us"));

        // 1) 正式版目录名 `.elves` 必须被硬性拒绝，零文件创建
        record_published_event(
            &prod_dir,
            &json!({"method": "turn/started", "params": {"threadId": "codex-prod-1"}}),
            None,
        );

        // 2a) 真实 UUID 格式 claude-<uuid> 会话（事件与 /api/read/history 均不含 "wsl-cc-us" 明文），经 wsl_distribution 归属必须拦截
        let real_uuid_tid = "claude-0196a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b";
        record_published_event(
            &debug_dir,
            &json!({"method": "turn/started", "params": {"threadId": real_uuid_tid, "turnId": "t-1"}}),
            Some("wsl-cc-us"),
        );
        record_read_exchange(
            &debug_dir,
            "history",
            &json!({"threadId": real_uuid_tid}),
            &json!({"ok": true, "threadId": real_uuid_tid, "data": [{"id": "t-1", "items": []}]}),
            4.2,
            Some("wsl-cc-us"),
        );

        // 2b) 仅含真实 sha256 哈希 instanceId 或后续嵌套字段暴露 wsl-cc-us 时，须拦截并清除已建文件
        let hashed_tid = "claude-11111111-2222-3333-4444-555555555555";
        record_published_event(
            &debug_dir,
            &json!({"method": "thread/status/changed", "params": {"threadId": hashed_tid, "thread": {"id": hashed_tid, "instanceId": hashed_forbidden_instance}}}),
            None,
        );
        record_published_event(
            &debug_dir,
            &json!({"method": "item/updated", "params": {"threadId": hashed_tid, "item": {"id": "m-1", "text": "secret"}}}),
            None,
        );
        let late_tid = "claude-99999999-8888-7777-6666-555555555555";
        record_published_event(
            &debug_dir,
            &json!({"method": "turn/started", "params": {"threadId": late_tid}}),
            None,
        );
        record_read_exchange(
            &debug_dir,
            "history",
            &json!({"threadId": late_tid}),
            &json!({"ok": true, "threadId": late_tid, "data": [{"cwd": "\\\\wsl.localhost\\wsl-cc-us\\home\\u"}]}),
            3.0,
            None,
        );

        // 3) 正常三端事件与 /api/read/history 真实响应按序写入 flight-records/<stem>.jsonl
        record_published_event(
            &debug_dir,
            &json!({
                "channelSequence": 10,
                "method": "item/completed",
                "params": {"threadId": "codex:th-1", "turnId": "t-1", "item": {"id": "m-1", "type": "agentMessage", "text": "ok"}}
            }),
            None,
        );
        record_read_exchange(
            &debug_dir,
            "history",
            &json!({"threadId": "codex:th-1"}),
            &json!({"ok": true, "threadId": "codex:th-1", "data": [{"id": "t-1", "itemsComplete": false, "itemsNextCursor": "c-40"}]}),
            12.4,
            None,
        );
        flush_worker();

        assert!(
            !prod_dir.join(FLIGHT_DIR_NAME).exists(),
            "正式版目录严禁产生 flight-records"
        );
        for forbidden_tid in [real_uuid_tid, hashed_tid, late_tid] {
            assert!(
                !debug_dir
                    .join(FLIGHT_DIR_NAME)
                    .join(format!("{forbidden_tid}.jsonl"))
                    .exists(),
                "wsl-cc-us 真实会话 {forbidden_tid} 严禁留存任何飞行记录文件"
            );
        }

        let recorded_file = debug_dir.join(FLIGHT_DIR_NAME).join("codex_th-1.jsonl");
        let content = fs::read_to_string(&recorded_file).expect("flight record exists");
        let lines: Vec<Value> = content
            .lines()
            .map(|l| serde_json::from_str(l).expect("valid jsonl"))
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["kind"], "event");
        assert_eq!(lines[0]["method"], "item/completed");
        assert_eq!(lines[1]["kind"], "read");
        assert_eq!(lines[1]["action"], "history");
        assert_eq!(lines[1]["res"]["data"][0]["itemsNextCursor"], "c-40");
    }
}
