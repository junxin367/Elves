//! 本机 Windows Claude 会话持有者枚举与释放。
//!
//! 职责与 `claude_shared.py` 的 `native_session_holders` / `release_native_holders` 对等：
//! - 只读扫描 `<CLAUDE_CONFIG_DIR>\sessions\*.json`；
//! - 用 Win32 `process_identity`（创建时间 FILETIME + `STILL_ACTIVE`）和进程快照（线程数 > 0）过滤已退出和 PID 复用的过期登记；
//! - 向上追溯最多 6 层父进程，自动豁免 Elves 自身的 `--claude-host` 宿主进程及当前进程（测试/内嵌模式）；
//! - `release_native_holders` 仅在用户明确点击“关闭其他占用”时调用：先对旧版后台任务无窗口执行 `claude stop <job>`，
//!   再按创建时间核验后递归终止残留持有者进程树（兼容 `.cmd` 包装器产生的 `cmd.exe -> node.exe` 子树）。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::super::sdk::local_host::{
    CLAUDE_HOST_ARG, descendant_process_ids, process_identity, terminate_process_tree,
};
use super::is_reparse_or_symlink;

pub(super) const HOLDER_RELEASE_WAIT: Duration = Duration::from_secs(5);
const RELEASE_TERM_WAIT: Duration = Duration::from_secs(5);
const RELEASE_KILL_WAIT: Duration = Duration::from_secs(3);
const RELEASE_STOP_TIMEOUT: Duration = Duration::from_secs(20);
const WINDOWS_TO_UNIX_EPOCH_MS: u64 = 11_644_473_600_000;

fn filetime_to_unix_ms(ft: u64) -> u64 {
    (ft / 10_000).saturating_sub(WINDOWS_TO_UNIX_EPOCH_MS)
}

fn is_valid_job_id(value: &str) -> bool {
    value.len() == 8
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_cmdline_tokens(command_line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut has_token = false;
    for ch in command_line.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_token = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    tokens.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            c => {
                current.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        tokens.push(current);
    }
    tokens
}

#[cfg(windows)]
fn process_table() -> HashMap<u32, (u32, String, u32)> {
    elves_core::windows_integration::enumerate_processes()
        .into_iter()
        .map(|p| {
            (
                p.process_id,
                (p.parent_process_id, p.exe_file, p.thread_count),
            )
        })
        .collect()
}

#[cfg(not(windows))]
fn process_table() -> HashMap<u32, (u32, String, u32)> {
    HashMap::new()
}

fn owned_by_markers(
    mut pid: u32,
    markers: &[String],
    table: &HashMap<u32, (u32, String, u32)>,
) -> bool {
    if markers.is_empty() {
        return false;
    }
    let pid_markers: HashSet<u32> = markers
        .iter()
        .filter_map(|m| m.strip_prefix("__elves_pid__:"))
        .filter_map(|s| s.parse::<u32>().ok())
        .collect();
    let text_markers: Vec<&str> = markers
        .iter()
        .filter(|m| !m.is_empty() && !m.starts_with("__elves_pid__:"))
        .map(String::as_str)
        .collect();

    for _ in 0..6 {
        if pid <= 1 {
            return false;
        }
        if pid_markers.contains(&pid) {
            return true;
        }
        #[cfg(windows)]
        if !text_markers.is_empty()
            && let Some(cmd) = elves_core::windows_integration::query_process_command_line(pid)
        {
            let tokens = parse_cmdline_tokens(&cmd);
            let exe_is_elves = table
                .get(&pid)
                .is_some_and(|(_, exe, _)| exe.eq_ignore_ascii_case("elves.exe"));
            for marker in &text_markers {
                if *marker == CLAUDE_HOST_ARG {
                    if exe_is_elves && tokens.iter().skip(1).any(|t| t == CLAUDE_HOST_ARG) {
                        return true;
                    }
                } else if tokens.iter().any(|t| t.eq_ignore_ascii_case(marker)) {
                    return true;
                }
            }
        }
        let Some(&(parent_pid, _, _)) = table.get(&pid) else {
            return false;
        };
        if parent_pid == pid {
            return false;
        }
        pid = parent_pid;
    }
    false
}

/// 枚举仍在运行并登记为目标原生会话集合的本机 CLI 进程。
pub(super) fn native_session_holders_by_id(
    root: &Path,
    native_ids: &HashSet<String>,
    own_markers: &[String],
) -> HashMap<String, Vec<Value>> {
    let mut holders: HashMap<String, Vec<Value>> = native_ids
        .iter()
        .map(|id| (id.clone(), Vec::new()))
        .collect();
    let sessions_dir = root.join("sessions");
    if is_reparse_or_symlink(&sessions_dir) {
        return holders;
    }
    let Ok(entries) = fs::read_dir(&sessions_dir) else {
        return holders;
    };
    let table = process_table();

    for entry in entries.flatten() {
        let path = entry.path();
        if is_reparse_or_symlink(&path) || path.extension().and_then(|e| e.to_str()) != Some("json")
        {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(record) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(obj) = record.as_object() else {
            continue;
        };
        let Some(native_id) = obj.get("sessionId").and_then(Value::as_str) else {
            continue;
        };
        if !holders.contains_key(native_id) {
            continue;
        }
        let pid = obj
            .get("pid")
            .and_then(|v| {
                v.as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .or_else(|| v.as_str().and_then(|s| s.parse::<u32>().ok()))
            })
            .or_else(|| {
                path.file_stem()
                    .and_then(|s| s.to_str())
                    .and_then(|s| s.parse::<u32>().ok())
            });
        let Some(pid) = pid else {
            continue;
        };
        if pid <= 1 {
            continue;
        }
        // 线程数为 0 的快照条目属于僵尸/WER 残留，不再持有会话。
        if let Some(&(_, _, threads)) = table.get(&pid)
            && threads == 0
        {
            continue;
        }
        let started_token = match process_identity(pid) {
            Some((created_ft, _)) => {
                // 若登记含 procStart（自定义或兼容字段）或 startedAt（ms），校验防止 PID 复用误报。
                if let Some(proc_start) = obj.get("procStart").filter(|v| !v.is_null()) {
                    let expected = match proc_start {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    if expected != created_ft.to_string() {
                        continue;
                    }
                } else if let Some(started_at_ms) = obj.get("startedAt").and_then(Value::as_u64) {
                    let proc_ms = filetime_to_unix_ms(created_ft);
                    // 若该 PID 的实际进程创建时间明显晚于会话登记时间，说明原进程已退出且 PID 被复用。
                    if proc_ms > started_at_ms.saturating_add(60_000) {
                        continue;
                    }
                }
                Some(created_ft.to_string())
            }
            None => {
                // 进程表中也不存在则明确已退出；仅当进程仍在表中但因权限无法 OpenProcess 时保留为 started=null。
                if !table.contains_key(&pid) {
                    continue;
                }
                None
            }
        };

        if owned_by_markers(pid, own_markers, &table) {
            continue;
        }
        let entrypoint: String = obj
            .get("entrypoint")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(40)
            .collect();
        let kind: String = obj
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(40)
            .collect();
        let raw_job = obj
            .get("jobId")
            .and_then(Value::as_str)
            .or_else(|| obj.get("parkedJobId").and_then(Value::as_str))
            .unwrap_or("");
        let job = if is_valid_job_id(raw_job) {
            raw_job
        } else {
            ""
        };
        if let Some(list) = holders.get_mut(native_id) {
            list.push(json!({
                "pid": pid,
                "entrypoint": entrypoint,
                "kind": kind,
                "started": started_token,
                "job": job,
            }));
        }
    }

    for list in holders.values_mut() {
        list.sort_by_key(|row| row["pid"].as_u64().unwrap_or(0));
    }
    holders
}

pub(super) fn native_session_holders(
    root: &Path,
    native_id: &str,
    own_markers: &[String],
) -> Vec<Value> {
    let mut ids = HashSet::new();
    ids.insert(native_id.to_owned());
    native_session_holders_by_id(root, &ids, own_markers)
        .remove(native_id)
        .unwrap_or_default()
}

fn holder_alive(holder: &Value) -> bool {
    let Some(pid) = holder["pid"].as_u64().and_then(|v| u32::try_from(v).ok()) else {
        return false;
    };
    let Some(expected_started) = holder["started"]
        .as_str()
        .and_then(|s| s.parse::<u64>().ok())
    else {
        return false;
    };
    process_identity(pid).is_some_and(|(actual, _)| actual == expected_started)
}

fn wait_holders_exit(targets: &[Value], timeout: Duration) -> Vec<Value> {
    let deadline = Instant::now() + timeout;
    let mut alive: Vec<Value> = targets
        .iter()
        .filter(|h| holder_alive(h))
        .cloned()
        .collect();
    while !alive.is_empty() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
        alive.retain(holder_alive);
    }
    alive
}

fn run_cli_stop_job(cli: &str, job: &str) -> bool {
    let Ok(mut child) = crate::process::hidden_command(cli)
        .args(["stop", job])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = Instant::now() + RELEASE_STOP_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    if let Some(pid) = Some(child.id()) {
                        terminate_process_tree(pid, None);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return false,
        }
    }
}

/// 结束仍持有该原生会话且不属于本程序的本机 CLI 进程。
pub(super) fn release_native_holders(
    root: &Path,
    native_id: &str,
    own_markers: &[String],
    cli: Option<&str>,
) -> Value {
    let holders: Vec<Value> = native_session_holders(root, native_id, own_markers)
        .into_iter()
        .filter(|h| h["started"].is_string())
        .collect();

    let mut stop_failed = Vec::new();
    let mut jobs: Vec<String> = holders
        .iter()
        .filter_map(|h| h["job"].as_str())
        .filter(|j| !j.is_empty())
        .map(str::to_owned)
        .collect();
    jobs.sort();
    jobs.dedup();

    if let Some(cli_exe) = cli
        && !cli_exe.is_empty()
        && !jobs.is_empty()
    {
        for job in &jobs {
            if !run_cli_stop_job(cli_exe, job) {
                stop_failed.push(job.clone());
            }
        }
        let job_holders: Vec<Value> = holders
            .iter()
            .filter(|h| h["job"].as_str().is_some_and(|j| !j.is_empty()))
            .cloned()
            .collect();
        let _ = wait_holders_exit(&job_holders, RELEASE_TERM_WAIT);
    }

    let alive: Vec<Value> = holders
        .iter()
        .filter(|h| holder_alive(h))
        .cloned()
        .collect();
    for holder in &alive {
        if let (Some(pid), Some(created)) = (
            holder["pid"].as_u64().and_then(|v| u32::try_from(v).ok()),
            holder["started"]
                .as_str()
                .and_then(|s| s.parse::<u64>().ok()),
        ) {
            terminate_process_tree(pid, Some(created));
        }
    }
    let _ = wait_holders_exit(&alive, RELEASE_KILL_WAIT);

    let remaining = native_session_holders(root, native_id, own_markers);
    let present: HashSet<u64> = remaining.iter().filter_map(|h| h["pid"].as_u64()).collect();
    let released: Vec<u64> = holders
        .iter()
        .filter_map(|h| h["pid"].as_u64())
        .filter(|pid| !present.contains(pid))
        .collect();

    json!({
        "released": released,
        "remaining": remaining,
        "stopFailed": stop_failed,
    })
}

/// 等待指定会话无任何持有者（用于回退兜底路径）。
pub(super) fn wait_for_no_holders(root: &Path, native_id: &str, timeout: Duration) -> Vec<u32> {
    let deadline = Instant::now() + timeout;
    loop {
        let pids: Vec<u32> = native_session_holders(root, native_id, &[])
            .into_iter()
            .filter_map(|h| h["pid"].as_u64().and_then(|v| u32::try_from(v).ok()))
            .collect();
        if pids.is_empty() || Instant::now() >= deadline {
            return pids;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 检查除受控宿主 CLI（`allowed_pid` 及其整棵后代进程树，兼容 `.cmd -> node.exe`）之外是否存在其他持有者。
pub(super) fn wait_for_external_holders(
    root: &Path,
    native_id: &str,
    allowed_pid: Option<u32>,
    timeout: Duration,
) -> Vec<u32> {
    let deadline = Instant::now() + timeout;
    loop {
        let mut allowed = HashSet::new();
        if let Some(root_pid) = allowed_pid {
            allowed.insert(root_pid);
            for child in descendant_process_ids(root_pid) {
                allowed.insert(child);
            }
        }
        let others: Vec<u32> = native_session_holders(root, native_id, &[])
            .into_iter()
            .filter_map(|h| h["pid"].as_u64().and_then(|v| u32::try_from(v).ok()))
            .filter(|pid| !allowed.contains(pid))
            .collect();
        if others.is_empty() || Instant::now() >= deadline {
            return others;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}
