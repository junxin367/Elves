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

use elves_core::process::{
    ChildWaitOutcome, descendant_process_ids, process_identity, wait_child_with_timeout,
};
use serde_json::{Value, json};

use super::super::sdk::local_host::{CLAUDE_HOST_ARG, terminate_process_tree};
use super::is_reparse_or_symlink;

pub(super) const HOLDER_RELEASE_WAIT: Duration = Duration::from_secs(5);
const RELEASE_TERM_WAIT: Duration = Duration::from_secs(5);
const RELEASE_KILL_WAIT: Duration = Duration::from_secs(3);
const RELEASE_STOP_TIMEOUT: Duration = Duration::from_secs(20);
const WINDOWS_TO_UNIX_EPOCH_MS: u64 = 11_644_473_600_000;

#[cfg(any(windows, test))]
fn filetime_to_unix_ms(ft: u64) -> u64 {
    (ft / 10_000).saturating_sub(WINDOWS_TO_UNIX_EPOCH_MS)
}

fn is_elves_executable_name(exe: &str) -> bool {
    let base = Path::new(exe)
        .file_name()
        .and_then(|part| part.to_str())
        .unwrap_or(exe);
    base.eq_ignore_ascii_case("elves.exe")
        || base.eq_ignore_ascii_case("elves-debug.exe")
        || base.eq_ignore_ascii_case("elves")
        || base.eq_ignore_ascii_case("elves-debug")
}

#[cfg(any(not(windows), test))]
fn parse_unix_process_table(output: &str) -> HashMap<u32, (u32, String, u32)> {
    let mut table = HashMap::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(3, char::is_whitespace);
        let Some(pid_raw) = parts.next() else {
            continue;
        };
        let rest = trimmed[pid_raw.len()..].trim_start();
        let Some(ppid_end) = rest.find(char::is_whitespace) else {
            continue;
        };
        let ppid_raw = &rest[..ppid_end];
        let comm = rest[ppid_end..].trim();
        if comm.is_empty() {
            continue;
        }
        if let (Ok(pid), Ok(ppid)) = (pid_raw.parse::<u32>(), ppid_raw.parse::<u32>()) {
            // 非 Windows 通过 `ps -eo pid=,ppid=,comm=` 仅列出存活进程，默认线程数按 1 处理。
            table.insert(pid, (ppid, comm.to_owned(), 1));
        }
    }
    table
}

#[cfg(not(windows))]
fn query_unix_process_command_line(pid: u32) -> Option<String> {
    if pid <= 1 {
        return None;
    }
    let output = crate::process::hidden_command("ps")
        .env("LC_ALL", "C")
        .args(["-p", &pid.to_string(), "-o", "args="])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (!line.is_empty()).then_some(line)
}

fn query_process_command_line(pid: u32) -> Option<String> {
    #[cfg(windows)]
    {
        elves_core::windows_integration::query_process_command_line(pid)
    }
    #[cfg(not(windows))]
    {
        query_unix_process_command_line(pid)
    }
}

fn is_valid_job_id(value: &str) -> bool {
    value.len() == 8
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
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
    let Ok(output) = crate::process::hidden_command("ps")
        .env("LC_ALL", "C")
        .args(["-eo", "pid=,ppid=,comm="])
        .stdin(Stdio::null())
        .output()
    else {
        return HashMap::new();
    };
    if !output.status.success() {
        return HashMap::new();
    }
    parse_unix_process_table(&String::from_utf8_lossy(&output.stdout))
}

fn owned_by_markers_with<FQuery>(
    mut pid: u32,
    markers: &[String],
    table: &HashMap<u32, (u32, String, u32)>,
    mut query_cmd: FQuery,
) -> bool
where
    FQuery: FnMut(u32) -> Option<String>,
{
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
        if !text_markers.is_empty()
            && let Some(cmd) = query_cmd(pid)
        {
            let tokens = elves_core::command_line_tokens(&cmd);
            let exe_is_elves = table
                .get(&pid)
                .is_some_and(|(_, exe, _)| is_elves_executable_name(exe));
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

fn owned_by_markers(
    pid: u32,
    markers: &[String],
    table: &HashMap<u32, (u32, String, u32)>,
) -> bool {
    owned_by_markers_with(pid, markers, table, query_process_command_line)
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
        let pid = crate::session_deletion::claude::parse_session_lock_pid(obj.get("pid"), &path);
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
                    // Windows 下 `created_ft` 是 FILETIME，直接换算 Unix 毫秒；
                    // 非 Windows 下 `created_ft` 是 `lstart` 的 FNV-1a 指纹，必须经 `ps -o etime=` 反推启动毫秒，
                    // 避免把哈希值当 FILETIME 误判所有存活 Claude 持有者已退出。
                    #[cfg(windows)]
                    let proc_ms = Some(filetime_to_unix_ms(created_ft));
                    #[cfg(not(windows))]
                    let proc_ms = elves_core::process::process_start_unix_ms(pid);
                    if let Some(proc_ms) = proc_ms
                        && proc_ms > started_at_ms.saturating_add(60_000)
                    {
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
    let mut command = crate::process::hidden_command(cli);
    crate::claude::strip_claude_parent_session_env_std(&mut command);
    let Ok(mut child) = command
        .args(["stop", job])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    matches!(
        wait_child_with_timeout(
            &mut child,
            RELEASE_STOP_TIMEOUT,
            Duration::from_millis(50),
            false,
            |pid| terminate_process_tree(pid, None),
        ),
        ChildWaitOutcome::Exited(status) if status.success()
    )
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_process_table_and_marker_ownership_recognize_macos_elves_host() {
        let raw = "\
  PID  PPID COMM
  100     1 /Applications/Elves.app/Contents/MacOS/elves
  200   100 /Applications/Elves.app/Contents/MacOS/elves
  300   200 /usr/local/bin/claude
  400     1 /usr/local/bin/claude
";
        let table = parse_unix_process_table(raw);
        assert_eq!(table.len(), 4);
        assert_eq!(table[&300].0, 200);
        assert!(is_elves_executable_name(
            "/Applications/Elves.app/Contents/MacOS/elves"
        ));
        assert!(is_elves_executable_name("elves.exe"));
        assert!(is_elves_executable_name("elves-debug"));
        assert!(!is_elves_executable_name("/usr/local/bin/claude"));

        let markers = vec![CLAUDE_HOST_ARG.to_owned()];
        let is_own = owned_by_markers_with(300, &markers, &table, |pid| match pid {
            200 => Some(
                "\"/Applications/Elves.app/Contents/MacOS/elves\" --claude-host --session abc"
                    .to_owned(),
            ),
            300 => Some("/usr/local/bin/claude --resume abc".to_owned()),
            _ => None,
        });
        assert!(
            is_own,
            "由 Elves --claude-host 派生的子进程应被识别为自有占用"
        );

        let is_external = owned_by_markers_with(400, &markers, &table, |pid| match pid {
            400 => Some("/usr/local/bin/claude --resume abc".to_owned()),
            _ => None,
        });
        assert!(
            !is_external,
            "外部终端启动的 claude 不得被误判为 Elves 自有"
        );
    }
}
