use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};

const TAIL_BYTES: u64 = 256 * 1024;
const MAX_TAIL_BYTES: u64 = 8 * 1024 * 1024;
const CACHE_CAPACITY: usize = 64;

struct CachedUsage {
    len: u64,
    modified: SystemTime,
    usage: Option<Value>,
    accessed: Instant,
}

fn valid_usage(value: &Value) -> bool {
    value["modelContextWindow"].as_u64().is_some_and(|n| n > 0)
        && value["last"]["totalTokens"].as_u64().is_some()
}

fn valid_thread_id(thread_id: &str) -> bool {
    !thread_id.is_empty()
        && thread_id.len() <= 128
        && thread_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn extract_truncated_session_meta_id(prefix: &[u8]) -> Option<String> {
    let raw_head = match std::str::from_utf8(prefix) {
        Ok(value) => value,
        // 128 KiB 按字节截断可能正好落在中文等多字节 UTF-8 字符中间，尾部不完整时截取合法前缀；
        // 若中间出现非法字节（error_len().is_some()）仍保守 fail-closed 返回 None。
        Err(err) if err.error_len().is_none() => {
            std::str::from_utf8(&prefix[..err.valid_up_to()]).ok()?
        }
        Err(_) => return None,
    };
    if !raw_head.contains("\"session_meta\"") {
        return None;
    }
    let payload_pos = raw_head.find("\"payload\"")?;
    let rest = &raw_head[payload_pos..];
    let id_key_pos = rest.find("\"id\"")?;
    let after_key = rest[id_key_pos + 4..].trim_start();
    let after_colon = after_key.strip_prefix(':')?.trim_start();
    let after_quote = after_colon.strip_prefix('"')?;
    let end_quote = after_quote.find('"')?;
    let id = &after_quote[..end_quote];
    (!id.is_empty() && !id.contains('\\')).then(|| id.to_owned())
}

fn rollout_matches_thread_id(path: &Path, thread_id: &str) -> bool {
    let Ok(file) = File::open(path) else {
        return false;
    };
    // 真实 Codex 首行 session_meta 含 10-30 KiB base_instructions，读至首个换行（上限 128 KiB）避免 4 KiB 截断。
    let mut first_line = Vec::new();
    let mut reader = BufReader::new(file.take(128 * 1024));
    let Ok(read) = reader.read_until(b'\n', &mut first_line) else {
        return false;
    };
    if read == 0 {
        return true;
    }
    match serde_json::from_slice::<Value>(&first_line) {
        Ok(event) => {
            if event["type"] == "session_meta"
                && let Some(meta_id) = event["payload"]["id"].as_str().filter(|s| !s.is_empty())
            {
                return meta_id == thread_id;
            }
            true
        }
        // 首行超 128 KiB 截断或损坏时不再 fail-open 放行：
        // 若截断前缀可提取出 session_meta.payload.id 则精确比对，否则保守 fail-closed 拒绝误命中。
        Err(_) => extract_truncated_session_meta_id(&first_line)
            .is_some_and(|meta_id| meta_id == thread_id),
    }
}

fn find_rollout_in_tree(
    dir: &Path,
    thread_id: &str,
    suffix: &str,
    depth: usize,
    visited: &mut usize,
) -> Option<PathBuf> {
    if depth > 4 || *visited >= 2048 {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        *visited += 1;
        if *visited >= 2048 {
            return None;
        }
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || crate::claude::local::is_reparse_or_symlink(&path) {
            continue;
        }
        if meta.is_file() {
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| name.starts_with("rollout-") && name.ends_with(suffix))
                && rollout_matches_thread_id(&path, thread_id)
            {
                return Some(path);
            }
        } else if meta.is_dir() {
            subdirs.push(path);
        }
    }
    // 优先倒序遍历年/月/日目录，最新会话最快命中。
    subdirs.sort();
    for subdir in subdirs.into_iter().rev() {
        if let Some(found) = find_rollout_in_tree(&subdir, thread_id, suffix, depth + 1, visited) {
            return Some(found);
        }
    }
    None
}

pub(super) fn rollout_path(home: &Path, thread_id: &str) -> Option<PathBuf> {
    if !valid_thread_id(thread_id) {
        return None;
    }
    // 统计优先接受数据库中精确会话 ID 的路径；不接受网页传入路径或按标题匹配。
    for db_path in crate::codex_sqlite::codex_session_db_paths_from_home(home) {
        let Ok(db) = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            continue;
        };
        let _ = db.busy_timeout(Duration::from_millis(100));
        let Ok(Some(path)) = db
            .query_row(
                "SELECT rollout_path FROM threads WHERE id = ?1 LIMIT 1",
                [thread_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
        else {
            continue;
        };
        let path = PathBuf::from(path);
        let path = if path.is_absolute() {
            path
        } else {
            home.join(path)
        };
        if path.is_file() {
            return Some(path);
        }
    }
    // 兜底：若数据库锁竞争、尚未写入索引或 rollout 已移入归档目录，
    // 仍严格按所属 CODEX_HOME 下精确 `rollout-*-{thread_id}.jsonl` 查找并核对 session_meta，
    // 为活跃与归档目录各自独立分配遍历预算且全程拒绝符号链接与 Windows Junction。
    let suffix = format!("-{thread_id}.jsonl");
    for folder in ["sessions", "archived_sessions"] {
        let root = home.join(folder);
        let Ok(meta) = std::fs::symlink_metadata(&root) else {
            continue;
        };
        if meta.file_type().is_symlink()
            || !meta.is_dir()
            || crate::claude::local::is_reparse_or_symlink(&root)
        {
            continue;
        }
        let mut visited = 0usize;
        if let Some(found) = find_rollout_in_tree(&root, thread_id, &suffix, 0, &mut visited) {
            return Some(found);
        }
    }
    None
}

pub(super) fn needs_usage(value: &Value, thread_id: &str) -> bool {
    value["ok"] == true
        && value["thread"]["id"].as_str() == Some(thread_id)
        && !valid_usage(&value["thread"]["tokenUsage"])
}

pub(super) fn fill_missing(home: &Path, thread_id: &str, mut value: Value) -> Value {
    if !needs_usage(&value, thread_id) {
        return value;
    }
    if let Some(path) = rollout_path(home, thread_id)
        && let Ok(Some(usage)) = read_usage(&path)
    {
        // 字段级补齐：若实时 tokenUsage 已是对象，仅补齐缺失的 modelContextWindow 或 last.totalTokens，
        // 绝不擦除实时 total / input / cached / output 明细，也不用旧 rollout 窗口覆写已有的实时窗口上限。
        if let Some(existing) = value["thread"]["tokenUsage"].as_object_mut() {
            if existing
                .get("modelContextWindow")
                .and_then(Value::as_u64)
                .filter(|n| *n > 0)
                .is_none()
            {
                existing.insert(
                    "modelContextWindow".into(),
                    usage["modelContextWindow"].clone(),
                );
            }
            let has_live_last = existing
                .get("last")
                .and_then(|last| last["totalTokens"].as_u64())
                .is_some();
            if !has_live_last {
                if let Some(last_obj) = existing.get_mut("last").and_then(Value::as_object_mut) {
                    last_obj.insert("totalTokens".into(), usage["last"]["totalTokens"].clone());
                } else {
                    existing.insert("last".into(), usage["last"].clone());
                }
            }
        } else {
            value["thread"]["tokenUsage"] = usage;
        }
    }
    value
}

fn read_usage(path: &Path) -> std::io::Result<Option<Value>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedUsage>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Ok(None);
    }
    let len = metadata.len();
    let modified = metadata.modified()?;
    {
        let mut cache = cache.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(entry) = cache.get_mut(path)
            && entry.len == len
            && entry.modified == modified
        {
            entry.accessed = Instant::now();
            return Ok(entry.usage.clone());
        }
    }
    let mut size = len.min(TAIL_BYTES);
    let usage = loop {
        let offset = len - size;
        file.seek(SeekFrom::Start(offset))?;
        let mut bytes = vec![0; size as usize];
        file.read_exact(&mut bytes)?;
        let start = if offset == 0 {
            0
        } else {
            bytes
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(bytes.len(), |index| index + 1)
        };
        let usage = bytes[start..]
            .rsplit(|byte| *byte == b'\n')
            .find_map(usage_from_line);
        if usage.is_some() || offset == 0 || size >= MAX_TAIL_BYTES {
            break usage;
        }
        size = (size * 2).min(len).min(MAX_TAIL_BYTES);
    };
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
    cache.insert(
        path.to_path_buf(),
        CachedUsage {
            len,
            modified,
            usage: usage.clone(),
            accessed: Instant::now(),
        },
    );
    Ok(usage)
}

fn usage_from_line(line: &[u8]) -> Option<Value> {
    let raw_line = std::str::from_utf8(line).ok()?;
    if !raw_line.contains("\"token_count\"") {
        return None;
    }
    let event: Value = serde_json::from_str(raw_line).ok()?;
    if event["type"] != "event_msg" || event["payload"]["type"] != "token_count" {
        return None;
    }
    let info = &event["payload"]["info"];
    let capacity = info["model_context_window"].as_u64().filter(|n| *n > 0)?;
    // 这里是最后一次请求占用，不是整段对话累计用量，也不是最后一轮的请求总和。
    let used = info["last_token_usage"]["total_tokens"].as_u64()?;
    Some(json!({
        "modelContextWindow": capacity,
        "last": { "totalTokens": used }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn token_count_line(capacity: u64, used: u64) -> String {
        json!({
            "type": "event_msg",
            "payload": {
                "type": "token_count",
                "info": {
                    "model_context_window": capacity,
                    "last_token_usage": { "total_tokens": used }
                }
            }
        })
        .to_string()
    }

    #[test]
    fn rollout_fallback_finds_sessions_and_archived_and_rejects_unsafe_id() {
        let dir = tempfile::tempdir().unwrap();
        let active_dir = dir
            .path()
            .join("sessions")
            .join("2026")
            .join("12")
            .join("06");
        let archived_dir = dir.path().join("archived_sessions");
        fs::create_dir_all(&active_dir).unwrap();
        fs::create_dir_all(&archived_dir).unwrap();

        let active_file = active_dir.join("rollout-2026-12-06-thread_active_1.jsonl");
        let archived_file = archived_dir.join("rollout-2026-12-01-thread_archived_2.jsonl");
        fs::write(
            &active_file,
            format!("{}\n", token_count_line(200_000, 12_345)),
        )
        .unwrap();
        fs::write(
            &archived_file,
            format!("{}\n", token_count_line(128_000, 5_432)),
        )
        .unwrap();

        let found_active = rollout_path(dir.path(), "thread_active_1").unwrap();
        assert_eq!(found_active, active_file);
        let found_archived = rollout_path(dir.path(), "thread_archived_2").unwrap();
        assert_eq!(found_archived, archived_file);
        assert!(rollout_path(dir.path(), "../escape").is_none());
        assert!(rollout_path(dir.path(), "").is_none());
    }

    #[test]
    fn fill_missing_preserves_existing_live_total_tokens_when_only_window_missing() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = dir.path().join("sessions").join("2026");
        fs::create_dir_all(&sessions).unwrap();
        let rollout = sessions.join("rollout-2026-12-06-tid-live.jsonl");
        fs::write(&rollout, format!("{}\n", token_count_line(272_000, 10_000))).unwrap();

        let input = json!({
            "ok": true,
            "thread": {
                "id": "tid-live",
                "tokenUsage": {
                    "total": { "totalTokens": 99_000 },
                    "last": { "totalTokens": 48_000, "inputTokens": 40_000 }
                }
            }
        });
        assert!(needs_usage(&input, "tid-live"));
        let filled = fill_missing(dir.path(), "tid-live", input);
        assert_eq!(
            filled["thread"]["tokenUsage"]["modelContextWindow"],
            272_000
        );
        assert_eq!(
            filled["thread"]["tokenUsage"]["last"]["totalTokens"], 48_000,
            "仅缺失窗口上限时不能用较旧 rollout 覆盖已有实时 last.totalTokens"
        );
        assert_eq!(
            filled["thread"]["tokenUsage"]["last"]["inputTokens"], 40_000,
            "字段级补齐必须保留已有实时明细字段"
        );
        assert_eq!(
            filled["thread"]["tokenUsage"]["total"]["totalTokens"],
            99_000
        );

        // 已有实时 modelContextWindow 但缺 last.totalTokens 时，仅补齐 last 而不覆写实时窗口上限。
        let only_window = json!({
            "ok": true,
            "thread": {
                "id": "tid-live",
                "tokenUsage": { "modelContextWindow": 512_000 }
            }
        });
        let filled_last = fill_missing(dir.path(), "tid-live", only_window);
        assert_eq!(
            filled_last["thread"]["tokenUsage"]["modelContextWindow"],
            512_000
        );
        assert_eq!(
            filled_last["thread"]["tokenUsage"]["last"]["totalTokens"],
            10_000
        );

        // session_meta.payload.id 不匹配时，短 ID 后缀碰撞不能跨会话误命中（含超 128 KiB 截断首行）。
        let collide = sessions.join("rollout-2026-12-06-other-1.jsonl");
        let meta = json!({"type": "session_meta", "payload": {"id": "other-1"}});
        fs::write(
            &collide,
            format!("{meta}\n{}\n", token_count_line(200_000, 123)),
        )
        .unwrap();
        assert!(rollout_path(dir.path(), "1").is_none());
        assert_eq!(rollout_path(dir.path(), "other-1"), Some(collide.clone()));

        let huge_meta = format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"other-1\",\"base_instructions\":\"{}\"}}}}\n{}\n",
            "x".repeat(150 * 1024),
            token_count_line(200_000, 123)
        );
        fs::write(&collide, huge_meta).unwrap();
        assert!(
            rollout_path(dir.path(), "1").is_none(),
            "超 128 KiB 截断的 session_meta 不得 fail-open 放行短 ID 碰撞"
        );
        assert_eq!(rollout_path(dir.path(), "other-1"), Some(collide.clone()));

        // 多字节中文在 128 KiB 处按 0/1/2 字节错位截断时，合法 rollout 仍须精准命中且拒绝短 ID 碰撞。
        for pad in ["", "a", "ab"] {
            let huge_cn_meta = format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"other-1\",\"base_instructions\":\"{}{}\"}}}}\n{}\n",
                pad,
                "中".repeat(50 * 1024),
                token_count_line(200_000, 123)
            );
            fs::write(&collide, huge_cn_meta).unwrap();
            assert!(rollout_path(dir.path(), "1").is_none());
            assert_eq!(
                rollout_path(dir.path(), "other-1"),
                Some(collide.clone()),
                "中文多字节字符在 128 KiB 截断处（pad={pad:?}）不得误拒合法 rollout"
            );
        }
    }
}
