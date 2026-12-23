//! 统一子进程构造工具与数据写入前的只读进程检查，不启动、关闭或注入 Codex App。
//!
//! 用户要求把命令行/子进程调用统一封装为工具，避免业务或测试代码单独调用 `Command::new`
//! 或手写 `creation_flags` 绕过无窗口规范。除本模块内经受控暴露的入口外，全仓禁止直接调用
//! `std::process::Command::new`、`tokio::process::Command::new` 与 `.creation_flags(...)`
//! （由根目录 `clippy.toml` 与 `crates/elves-core/tests/command_policy.rs` 双重门禁校验）。

use std::ffi::OsStr;
use std::path::PathBuf;

/// 默认后台同步命令构造器：Windows 下在进程创建时配置 `CREATE_NO_WINDOW`，
/// 确保非交互探测、后台服务、包装进程及普通子进程不弹出或闪现控制台窗口。
#[allow(clippy::disallowed_methods)]
pub fn hidden_command(program: impl AsRef<OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut command = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::windows_create_hidden_process());
    }
    command
}

/// 默认后台异步命令构造器（Tokio）：复用 [`hidden_command`]，
/// 确保异步子进程在创建时同样携带 Windows 无窗口标志。
pub fn hidden_tokio_command(program: impl AsRef<OsStr>) -> tokio::process::Command {
    tokio::process::Command::from(hidden_command(program))
}

/// 构造原样附加原始命令行尾部（不经 MSVCRT 二次引号转义）的无窗口命令。
///
/// 用户要求（2026-12-23）：为受控子进程前置无窗口 `cmd.exe` 垫片防 `agy` 等外部 CLI 调用 `cmd /s /c "..."` 弹窗时，
/// 必须通过 `CommandExt::raw_arg` 原样透传 `GetCommandLineW` 剥离 `argv[0]` 后的原始尾部，避免破坏 `cmd /s /c` 引号语义。
#[allow(clippy::disallowed_methods)]
pub fn hidden_command_raw_tail(
    program: impl AsRef<OsStr>,
    raw_tail: impl AsRef<OsStr>,
) -> std::process::Command {
    let mut command = hidden_command(program);
    let tail = raw_tail.as_ref();
    #[cfg(windows)]
    if !tail.is_empty() {
        use std::os::windows::process::CommandExt;
        command.raw_arg(tail);
    }
    #[cfg(not(windows))]
    if !tail.is_empty() {
        command.arg(tail);
    }
    command
}

/// 构造无窗口异步原生 Shell 命令（Windows 下直连 `%SystemRoot%\System32\cmd.exe /d /s /c "<command>"` 并经 `raw_arg`
/// 原样保留内部带空格路径、括号、中文与嵌套双引号；Unix 下走 `/bin/sh -c`），规避 PowerShell 150~200ms 冷启动开销。
#[allow(clippy::disallowed_methods)]
pub fn hidden_tokio_cmd_shell(shell_command: &str) -> tokio::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let real_cmd = crate::tool_runtime::system_real_cmd_exe();
        let mut command = hidden_command(real_cmd);
        command.raw_arg(format!("/d /s /c \"{shell_command}\""));
        tokio::process::Command::from(command)
    }
    #[cfg(not(windows))]
    {
        let mut command = hidden_tokio_command("/bin/sh");
        command.args(["-c", shell_command]);
        command
    }
}

/// 将整数退出码包装为标准库 [`std::process::ExitStatus`]，供常驻守护 Worker（如 `WslPythonWorker`）
/// 与进程内内置命令无损复用现有的 `ExitStatus` 调用契约。
pub fn exit_status_from_code(code: i32) -> std::process::ExitStatus {
    #[cfg(windows)]
    {
        use std::os::windows::process::ExitStatusExt;
        std::process::ExitStatus::from_raw(code as u32)
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        let clamped = (code & 0xff) << 8;
        std::process::ExitStatus::from_raw(clamped)
    }
}

/// 为已有 Tokio 命令显式补齐/重设 Windows 无窗口启动标志，
/// 供接收通用 `tokio::process::Command` 参数的执行辅助函数做纵深防御。
#[allow(clippy::disallowed_methods)]
pub fn apply_hidden_tokio_flags(command: &mut tokio::process::Command) {
    #[cfg(windows)]
    command.creation_flags(crate::windows_create_hidden_process());
    #[cfg(not(windows))]
    let _ = command;
}

/// 为需要脱离 Harness 作业对象存活的持久化后台服务（如私有 Codex app-server）
/// 切换 `CREATE_BREAKAWAY_FROM_JOB`，同时无论启用或回退都始终保留 `CREATE_NO_WINDOW`。
#[allow(clippy::disallowed_methods)]
pub fn set_hidden_tokio_breakaway(command: &mut tokio::process::Command, breakaway: bool) {
    #[cfg(windows)]
    {
        let flags = if breakaway {
            crate::windows_create_hidden_process()
                | crate::windows_integration::CREATE_BREAKAWAY_FROM_JOB
        } else {
            crate::windows_create_hidden_process()
        };
        command.creation_flags(flags);
    }
    #[cfg(not(windows))]
    let _ = (command, breakaway);
}

/// 显式可见交互命令构造器：仅用于用户主动触发的可见应用、默认浏览器、资源管理器或交互终端
/// （如 Open in、打开目录、系统浏览器），严禁用于后台探测、查询、子服务或工具调用。
/// 允许调用此入口的文件列表受 `crates/elves-core/tests/command_policy.rs` 白名单门禁约束。
#[allow(clippy::disallowed_methods)]
pub fn visible_interactive_command(program: impl AsRef<OsStr>) -> std::process::Command {
    std::process::Command::new(program)
}

/// 为用户主动触发的可见交互终端配置独立可见控制台（`CREATE_NEW_CONSOLE`），
/// 仅用于 GUI 后台无父控制台时的降级启动路径（如 `open_in`）。
#[cfg(windows)]
#[allow(clippy::disallowed_methods)]
pub fn configure_visible_console(command: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    use windows::Win32::System::Threading::CREATE_NEW_CONSOLE;
    command.creation_flags(CREATE_NEW_CONSOLE.0);
}

/// 仅限 `elves-core` 内部测试使用：模拟 CLI 包装器子进程按默认标志继承父进程无窗口控制台。
#[cfg(test)]
#[allow(clippy::disallowed_methods)]
pub(crate) fn inherit_console_command_for_test(
    program: impl AsRef<OsStr>,
) -> std::process::Command {
    std::process::Command::new(program)
}

#[cfg(windows)]
pub fn process_id_is_running(id: u32) -> bool {
    if id == 0 {
        return false;
    }
    crate::windows_integration::enumerate_processes()
        .iter()
        .any(|process| process.process_id == id)
}

#[cfg(not(windows))]
pub fn process_id_is_running(id: u32) -> bool {
    // Unix `kill -0 0` 会向整个当前进程组发信号并恒返回成功，必须显式拦截 PID 0。
    if id == 0 {
        return false;
    }
    hidden_command("kill")
        .args(["-0", &id.to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(windows)]
pub fn find_codex_processes() -> Vec<u32> {
    crate::windows_integration::enumerate_processes()
        .into_iter()
        .filter(|process| {
            process.exe_file.eq_ignore_ascii_case("Codex.exe")
                || process.exe_file.eq_ignore_ascii_case("ChatGPT.exe")
        })
        .map(|process| process.process_id)
        .collect()
}

#[cfg(not(windows))]
pub fn find_codex_processes() -> Vec<u32> {
    Vec::new()
}

/// 查询存活进程的身份标识（创建时间 FILETIME 64 位值与 Win32 完整可执行文件路径），
/// 用于防 PID 复用核验；进程已退出、无权限访问或非 Windows 平台返回 `None`。
#[cfg(windows)]
pub fn process_identity(process_id: u32) -> Option<(u64, PathBuf)> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    use windows::core::PWSTR;
    const STILL_ACTIVE: u32 = 259;

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id).ok()?;
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let mut code = 0u32;
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        let ok = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok()
            && GetExitCodeProcess(handle, &mut code).is_ok()
            && code == STILL_ACTIVE
            && QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buffer.as_mut_ptr()),
                &mut size,
            )
            .is_ok();
        let _ = CloseHandle(handle);
        ok.then(|| {
            (
                (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
                PathBuf::from(String::from_utf16_lossy(&buffer[..size as usize])),
            )
        })
    }
}

/// 稳定 FNV-1a 64 位哈希，用于把 Unix `ps -o lstart=` 进程启动时间字符串映射为防 PID 复用指纹。
#[allow(dead_code)]
fn stable_fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// 解析 Unix / macOS `ps -p <pid> -o lstart=,comm=` 输出为 `(start_fingerprint, executable_path)`。
/// `lstart` 固定为 5 段英文时间戳（例如 `Tue Dec 15 09:03:27 2026`），其后剩余内容为完整可执行路径（允许包含空格）。
#[allow(dead_code)]
pub(crate) fn parse_unix_ps_identity(output: &str) -> Option<(u64, PathBuf)> {
    let line = output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let mut tokens = Vec::with_capacity(5);
    let mut rest_start = None;
    let mut in_token = false;
    let mut token_start = 0usize;

    for (idx, ch) in line.char_indices() {
        if ch.is_whitespace() {
            if in_token {
                tokens.push(&line[token_start..idx]);
                in_token = false;
                if tokens.len() == 5 {
                    rest_start = Some(idx);
                    break;
                }
            }
        } else if !in_token {
            token_start = idx;
            in_token = true;
        }
    }
    if tokens.len() < 5 {
        return None;
    }
    let command = line[rest_start?..].trim();
    if command.is_empty() {
        return None;
    }
    let start_key = tokens.join(" ");
    Some((
        stable_fnv1a_64(start_key.as_bytes()),
        PathBuf::from(command),
    ))
}

/// 解析 Unix / macOS `ps -eo pid=,ppid=` 输出，广度优先收集 `root` 的全部后代进程 PID（不含 `root` 自身）。
#[allow(dead_code)]
pub(crate) fn parse_unix_ps_descendants(output: &str, root: u32) -> Vec<u32> {
    let mut pairs = Vec::new();
    for line in output.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid_raw), Some(ppid_raw)) = (parts.next(), parts.next()) else {
            continue;
        };
        if let (Ok(pid), Ok(ppid)) = (pid_raw.parse::<u32>(), ppid_raw.parse::<u32>()) {
            pairs.push((pid, ppid));
        }
    }
    let mut found = Vec::new();
    let mut parents = std::collections::HashSet::from([root]);
    let mut changed = true;
    while changed {
        changed = false;
        for &(pid, ppid) in &pairs {
            if parents.contains(&ppid) && pid != root && parents.insert(pid) {
                found.push(pid);
                changed = true;
            }
        }
    }
    found
}

/// 查询存活进程的身份标识；macOS / Linux 通过 `ps -p <pid> -o lstart=,comm=` 提取启动时间指纹与可执行路径。
/// 强制设置 `LC_ALL=C`，确保中文/非英文系统 locale 下 `lstart` 仍固定输出 5 段英文时间戳。
#[cfg(not(windows))]
pub fn process_identity(process_id: u32) -> Option<(u64, PathBuf)> {
    if process_id == 0 {
        return None;
    }
    let output = hidden_command("ps")
        .env("LC_ALL", "C")
        .args(["-p", &process_id.to_string(), "-o", "lstart=,comm="])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_unix_ps_identity(&String::from_utf8_lossy(&output.stdout))
}

/// 通过 ToolHelp 进程快照递归枚举指定根 PID 的全部后代进程 PID（不含 `root` 自身），
/// 用于清理子进程树；非 Windows 平台返回空列表。
#[cfg(windows)]
pub fn descendant_process_ids(root: u32) -> Vec<u32> {
    let processes = crate::windows_integration::enumerate_processes();
    let mut found = Vec::new();
    let mut parents = std::collections::HashSet::from([root]);
    let mut changed = true;
    while changed {
        changed = false;
        for process in &processes {
            if parents.contains(&process.parent_process_id)
                && process.process_id != root
                && parents.insert(process.process_id)
            {
                found.push(process.process_id);
                changed = true;
            }
        }
    }
    found
}

/// 枚举指定根 PID 的全部后代进程 PID；macOS / Linux 通过 `ps -eo pid=,ppid=` 构建进程树。
#[cfg(not(windows))]
pub fn descendant_process_ids(root: u32) -> Vec<u32> {
    if root == 0 {
        return Vec::new();
    }
    let Ok(output) = hidden_command("ps")
        .env("LC_ALL", "C")
        .args(["-eo", "pid=,ppid="])
        .stdin(std::process::Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    parse_unix_ps_descendants(&String::from_utf8_lossy(&output.stdout), root)
}

/// 解析 POSIX `ps -o etime=` 输出（`[[dd-]hh:]mm:ss`）为已运行秒数。
/// 供非 Windows 平台按当前时间反推进程启动 Unix 毫秒时间戳，避免误把 FNV-1a 指纹当成 Windows FILETIME。
#[cfg(any(not(windows), test))]
pub fn parse_ps_etime_seconds(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (days, rest) = match trimmed.split_once('-') {
        Some((day_part, time_part)) => (day_part.trim().parse::<u64>().ok()?, time_part.trim()),
        None => (0, trimmed),
    };
    let parts: Vec<&str> = rest.split(':').collect();
    let (hours, minutes, seconds) = match parts.as_slice() {
        [mm, ss] => (0u64, mm.parse::<u64>().ok()?, ss.parse::<u64>().ok()?),
        [hh, mm, ss] => (
            hh.parse::<u64>().ok()?,
            mm.parse::<u64>().ok()?,
            ss.parse::<u64>().ok()?,
        ),
        _ => return None,
    };
    if minutes >= 60 || seconds >= 60 {
        return None;
    }
    days.checked_mul(86_400)?
        .checked_add(hours.checked_mul(3_600)?)?
        .checked_add(minutes.checked_mul(60)?)?
        .checked_add(seconds)
}

/// 通过 `LC_ALL=C ps -p <pid> -o etime=` 估算非 Windows 存活进程的启动时间（Unix 毫秒）。
#[cfg(not(windows))]
pub fn process_start_unix_ms(process_id: u32) -> Option<u64> {
    if process_id <= 1 {
        return None;
    }
    let output = hidden_command("ps")
        .env("LC_ALL", "C")
        .args(["-p", &process_id.to_string(), "-o", "etime="])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let elapsed_secs = parse_ps_etime_seconds(&String::from_utf8_lossy(&output.stdout))?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    let now_ms = u64::try_from(now_ms).unwrap_or(u64::MAX);
    Some(now_ms.saturating_sub(elapsed_secs.saturating_mul(1_000)))
}

/// 经受控 `hidden_command("kill")` 向指定 POSIX 进程投递信号；
/// 严格拦截 PID `0` / `1` 及当前进程自身，防止误向进程组、init 或自身发信号。
#[cfg(not(windows))]
pub fn send_unix_signal(process_id: u32, signal: &str) -> bool {
    if process_id <= 1 || process_id == std::process::id() {
        return false;
    }
    if !matches!(signal, "TERM" | "KILL" | "INT" | "HUP") {
        return false;
    }
    hidden_command("kill")
        .args([&format!("-{signal}"), &process_id.to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// POSIX 优雅终止进程的状态机结果。
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnixTerminateOutcome {
    /// 目标 PID 非法（<= 1 或为当前进程自身），已拒绝发信号。
    Rejected,
    /// 目标在发信号前已退出。
    AlreadyExited,
    /// 进程启动指纹不匹配，判定为 PID 已被复用，拒绝误杀无关进程。
    IdentityMismatch,
    /// `SIGTERM` 后在宽限期内优雅退出。
    TerminatedGracefully,
    /// `SIGTERM` 超时后经 `SIGKILL` 兜底强制结束。
    KilledAfterTimeout,
    /// 发信号或等待结束后目标仍存活。
    StillRunning,
}

/// 跨平台可单测的 POSIX 优雅终止状态机：`SIGTERM` -> 轮询等待 -> 身份复验 -> `SIGKILL` 兜底。
#[cfg(any(not(windows), test))]
pub fn terminate_unix_process_with<FIdent, FAlive, FSignal, FSleep>(
    process_id: u32,
    self_pid: u32,
    expected_identity: Option<u64>,
    graceful_timeout: std::time::Duration,
    poll_interval: std::time::Duration,
    mut query_identity: FIdent,
    mut is_alive: FAlive,
    mut send_signal: FSignal,
    mut sleep_step: FSleep,
) -> UnixTerminateOutcome
where
    FIdent: FnMut(u32) -> Option<u64>,
    FAlive: FnMut(u32) -> bool,
    FSignal: FnMut(u32, &'static str) -> bool,
    FSleep: FnMut(std::time::Duration),
{
    if process_id <= 1 || process_id == self_pid {
        return UnixTerminateOutcome::Rejected;
    }
    if let Some(expected) = expected_identity {
        match query_identity(process_id) {
            Some(actual) if actual == expected => {}
            Some(_) => return UnixTerminateOutcome::IdentityMismatch,
            None => {
                if !is_alive(process_id) {
                    return UnixTerminateOutcome::AlreadyExited;
                }
                return UnixTerminateOutcome::IdentityMismatch;
            }
        }
    } else if !is_alive(process_id) {
        return UnixTerminateOutcome::AlreadyExited;
    }

    let _ = send_signal(process_id, "TERM");
    let step = if poll_interval.is_zero() {
        std::time::Duration::from_millis(25)
    } else {
        poll_interval
    };
    let max_polls =
        ((graceful_timeout.as_millis() + step.as_millis() - 1) / step.as_millis()).max(1) as usize;
    for _ in 0..max_polls {
        let still_same = match expected_identity {
            Some(expected) => query_identity(process_id) == Some(expected),
            None => is_alive(process_id),
        };
        if !still_same {
            return UnixTerminateOutcome::TerminatedGracefully;
        }
        sleep_step(step);
    }

    // 超时后在 SIGKILL 之前必须再次校验身份，避免在宽限期内 PID 被系统复用后误杀新进程。
    let still_same = match expected_identity {
        Some(expected) => match query_identity(process_id) {
            Some(actual) if actual == expected => true,
            Some(_) => return UnixTerminateOutcome::IdentityMismatch,
            None => return UnixTerminateOutcome::TerminatedGracefully,
        },
        None => is_alive(process_id),
    };
    if !still_same {
        return UnixTerminateOutcome::TerminatedGracefully;
    }

    let _ = send_signal(process_id, "KILL");
    for _ in 0..20 {
        let alive_now = match expected_identity {
            Some(expected) => query_identity(process_id) == Some(expected),
            None => is_alive(process_id),
        };
        if !alive_now {
            return UnixTerminateOutcome::KilledAfterTimeout;
        }
        sleep_step(step);
    }
    UnixTerminateOutcome::StillRunning
}

/// 非 Windows 优雅停止单个进程：校验身份防 PID 复用 -> `SIGTERM` -> 宽限期等待 -> 复验身份 -> `SIGKILL` 兜底。
#[cfg(not(windows))]
pub fn terminate_unix_process_gracefully(
    process_id: u32,
    expected_identity: Option<u64>,
    graceful_timeout: std::time::Duration,
) -> UnixTerminateOutcome {
    terminate_unix_process_with(
        process_id,
        std::process::id(),
        expected_identity,
        graceful_timeout,
        std::time::Duration::from_millis(50),
        |pid| process_identity(pid).map(|(fp, _)| fp),
        process_id_is_running,
        send_unix_signal,
        std::thread::sleep,
    )
}

/// 非 Windows 递归优雅终止进程树：
/// 先校验根进程身份，再抓取后代快照，统一先 `SIGTERM` 等待宽限期，再对仍存活且身份未变的目标 `SIGKILL` 兜底。
#[cfg(not(windows))]
pub fn terminate_unix_process_tree(
    root_pid: u32,
    expected_identity: Option<u64>,
    graceful_timeout: std::time::Duration,
) -> UnixTerminateOutcome {
    let self_pid = std::process::id();
    if root_pid <= 1 || root_pid == self_pid {
        return UnixTerminateOutcome::Rejected;
    }
    let root_identity = match expected_identity {
        Some(expected) => match process_identity(root_pid) {
            Some((actual, _)) if actual == expected => Some(expected),
            Some(_) => return UnixTerminateOutcome::IdentityMismatch,
            None => {
                return if process_id_is_running(root_pid) {
                    UnixTerminateOutcome::IdentityMismatch
                } else {
                    UnixTerminateOutcome::AlreadyExited
                };
            }
        },
        None => {
            if !process_id_is_running(root_pid) {
                return UnixTerminateOutcome::AlreadyExited;
            }
            process_identity(root_pid).map(|(fp, _)| fp)
        }
    };

    // 先快照后代进程及其启动指纹（子到父逆序，便于先优雅停子进程再停根进程）。
    let mut descendants: Vec<(u32, Option<u64>)> = descendant_process_ids(root_pid)
        .into_iter()
        .rev()
        .filter(|&pid| pid > 1 && pid != self_pid)
        .map(|pid| (pid, process_identity(pid).map(|(fp, _)| fp)))
        .collect();

    for &(pid, _) in &descendants {
        let _ = send_unix_signal(pid, "TERM");
    }
    let _ = send_unix_signal(root_pid, "TERM");

    let step = std::time::Duration::from_millis(50);
    let deadline = std::time::Instant::now() + graceful_timeout;
    let is_target_alive = |pid: u32, expected: Option<u64>| match expected {
        Some(fp) => process_identity(pid).is_some_and(|(actual, _)| actual == fp),
        None => process_id_is_running(pid),
    };
    while std::time::Instant::now() < deadline {
        descendants.retain(|&(pid, fp)| is_target_alive(pid, fp));
        if !is_target_alive(root_pid, root_identity) && descendants.is_empty() {
            return UnixTerminateOutcome::TerminatedGracefully;
        }
        std::thread::sleep(step);
    }

    descendants.retain(|&(pid, fp)| is_target_alive(pid, fp));
    let root_still_alive = is_target_alive(root_pid, root_identity);
    if !root_still_alive && descendants.is_empty() {
        return UnixTerminateOutcome::TerminatedGracefully;
    }

    for &(pid, _) in &descendants {
        let _ = send_unix_signal(pid, "KILL");
    }
    if root_still_alive {
        let _ = send_unix_signal(root_pid, "KILL");
    }

    let kill_deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
    while std::time::Instant::now() < kill_deadline {
        descendants.retain(|&(pid, fp)| is_target_alive(pid, fp));
        if !is_target_alive(root_pid, root_identity) && descendants.is_empty() {
            return UnixTerminateOutcome::KilledAfterTimeout;
        }
        std::thread::sleep(step);
    }
    if !is_target_alive(root_pid, root_identity) && descendants.is_empty() {
        UnixTerminateOutcome::KilledAfterTimeout
    } else {
        UnixTerminateOutcome::StillRunning
    }
}

/// 同步轮询等待 `std::process::Child` 退出的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChildWaitOutcome {
    /// 子进程在超时前退出并已回收。
    Exited(std::process::ExitStatus),
    /// 等待超时，已执行 `on_timeout` 清理回调并强制终止、回收子进程。
    TimedOut,
    /// `try_wait()` 返回错误（按 `kill_on_try_wait_error` 决定是否先执行清理并强杀回收）。
    WaitError,
}

/// 同步轮询等待 `std::process::Child` 在指定时限内退出；超时后先调用 `on_timeout(pid)` 清理回调
/// （例如终止后代进程树），再调用 `kill()` 与 `wait()` 回收子进程。
pub fn wait_child_with_timeout<F>(
    child: &mut std::process::Child,
    timeout: std::time::Duration,
    poll_interval: std::time::Duration,
    kill_on_try_wait_error: bool,
    mut on_timeout: F,
) -> ChildWaitOutcome
where
    F: FnMut(u32),
{
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return ChildWaitOutcome::Exited(status),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(poll_interval);
            }
            Ok(None) => {
                on_timeout(child.id());
                let _ = child.kill();
                let _ = child.wait();
                return ChildWaitOutcome::TimedOut;
            }
            Err(_) => {
                if kill_on_try_wait_error {
                    on_timeout(child.id());
                    let _ = child.kill();
                    let _ = child.wait();
                }
                return ChildWaitOutcome::WaitError;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;
    use std::time::Duration;

    #[test]
    fn process_id_is_running_rejects_zero_and_detects_current_process() {
        assert!(!process_id_is_running(0), "PID 0 不得被判定为存活业务进程");
        assert!(
            process_id_is_running(std::process::id()),
            "当前测试进程应被识别为存活"
        );
    }

    #[test]
    fn unix_ps_identity_and_descendants_parsing() {
        let mac_line = "\n  Tue Dec 15 09:03:27 2026 /Applications/Visual Studio Code.app/Contents/MacOS/Electron\n";
        let (fp1, path1) = parse_unix_ps_identity(mac_line).expect("应解析 macOS ps 身份行");
        assert_eq!(
            path1,
            PathBuf::from("/Applications/Visual Studio Code.app/Contents/MacOS/Electron")
        );
        // 同时间戳（多空格/单空格）应得到一致指纹
        let (fp1_same, _) =
            parse_unix_ps_identity("Tue   Dec  15 09:03:27  2026  /usr/local/bin/codex")
                .expect("应忽略多空白归一化时间戳");
        assert_eq!(fp1, fp1_same);
        let (fp2, path2) = parse_unix_ps_identity("Tue Dec 15 09:03:28 2026 /Users/测试/Elves")
            .expect("不同启动时间与中文路径应正确解析");
        assert_ne!(fp1, fp2);
        assert_eq!(path2, PathBuf::from("/Users/测试/Elves"));
        assert!(parse_unix_ps_identity("   ").is_none());
        assert!(parse_unix_ps_identity("Tue Dec 15 09:03:27").is_none());
        assert!(
            parse_unix_ps_identity("Tue Dec 15 09:03:27 2026   ").is_none(),
            "缺少可执行路径时应返回 None"
        );

        let ps_tree = "\
  PID  PPID
  100    1
  100  100
  200  100
  201  100
  300  200
  400  300
  500  999
  999  500
  bad  line
";
        let mut descendants = parse_unix_ps_descendants(ps_tree, 100);
        descendants.sort_unstable();
        assert_eq!(descendants, vec![200, 201, 300, 400]);
        assert!(parse_unix_ps_descendants(ps_tree, 888).is_empty());
        // 环形父子关系不能导致死循环，且不包含 root 自身
        assert_eq!(parse_unix_ps_descendants(ps_tree, 500), vec![999]);
    }

    #[test]
    fn parse_ps_etime_seconds_handles_all_posix_formats_and_rejects_invalid() {
        assert_eq!(parse_ps_etime_seconds("  00:45 \n"), Some(45));
        assert_eq!(parse_ps_etime_seconds("12:34"), Some(12 * 60 + 34));
        assert_eq!(
            parse_ps_etime_seconds("02:15:09"),
            Some(2 * 3600 + 15 * 60 + 9)
        );
        assert_eq!(
            parse_ps_etime_seconds("3-04:05:06"),
            Some(3 * 86400 + 4 * 3600 + 5 * 60 + 6)
        );
        assert_eq!(parse_ps_etime_seconds(""), None);
        assert_eq!(parse_ps_etime_seconds("12:60"), None);
        assert_eq!(parse_ps_etime_seconds("bad-time"), None);
    }

    #[test]
    fn terminate_unix_process_with_enforces_graceful_sigterm_sigkill_and_pid_guards() {
        // 1. PID 0 / 1 / 自身必须被拒绝且不发送任何信号。
        for bad_pid in [0u32, 1, 777] {
            let mut sent = Vec::new();
            let outcome = terminate_unix_process_with(
                bad_pid,
                777,
                None,
                Duration::from_millis(100),
                Duration::from_millis(25),
                |_| Some(1),
                |_| true,
                |pid, sig| {
                    sent.push((pid, sig));
                    true
                },
                |_| {},
            );
            assert_eq!(outcome, UnixTerminateOutcome::Rejected);
            assert!(sent.is_empty());
        }

        // 2. 身份指纹不匹配（PID 复用）必须拒绝发信号。
        let mut sent = Vec::new();
        let outcome = terminate_unix_process_with(
            4200,
            777,
            Some(111),
            Duration::from_millis(100),
            Duration::from_millis(25),
            |_| Some(222),
            |_| true,
            |pid, sig| {
                sent.push((pid, sig));
                true
            },
            |_| {},
        );
        assert_eq!(outcome, UnixTerminateOutcome::IdentityMismatch);
        assert!(sent.is_empty());

        // 3. SIGTERM 后在宽限期内退出，不触发 SIGKILL。
        let polls = std::cell::Cell::new(0usize);
        let mut signals = Vec::new();
        let outcome = terminate_unix_process_with(
            4201,
            777,
            Some(999),
            Duration::from_millis(100),
            Duration::from_millis(25),
            |_| {
                let next = polls.get() + 1;
                polls.set(next);
                if next <= 2 { Some(999) } else { None }
            },
            |_| polls.get() <= 2,
            |pid, sig| {
                signals.push((pid, sig));
                true
            },
            |_| {},
        );
        assert_eq!(outcome, UnixTerminateOutcome::TerminatedGracefully);
        assert_eq!(signals, vec![(4201, "TERM")]);

        // 4. SIGTERM 超时且身份仍一致时升级 SIGKILL 兜底并确认退出。
        let killed = std::cell::Cell::new(false);
        let mut signals = Vec::new();
        let outcome = terminate_unix_process_with(
            4202,
            777,
            Some(555),
            Duration::from_millis(75),
            Duration::from_millis(25),
            |_| if killed.get() { None } else { Some(555) },
            |_| !killed.get(),
            |pid, sig| {
                signals.push((pid, sig));
                if sig == "KILL" {
                    killed.set(true);
                }
                true
            },
            |_| {},
        );
        assert_eq!(outcome, UnixTerminateOutcome::KilledAfterTimeout);
        assert_eq!(signals, vec![(4202, "TERM"), (4202, "KILL")]);

        // 5. 宽限期内进程退出并被新 PID 复用（指纹变化），不升级 SIGKILL。
        let mut checks = 0usize;
        let mut signals = Vec::new();
        let outcome = terminate_unix_process_with(
            4203,
            777,
            Some(888),
            Duration::from_millis(50),
            Duration::from_millis(25),
            |_| {
                checks += 1;
                if checks == 1 { Some(888) } else { Some(889) }
            },
            |_| true,
            |pid, sig| {
                signals.push((pid, sig));
                true
            },
            |_| {},
        );
        assert_eq!(outcome, UnixTerminateOutcome::TerminatedGracefully);
        assert_eq!(signals, vec![(4203, "TERM")]);
    }

    #[cfg(windows)]
    #[test]
    fn wait_child_with_timeout_table() {
        struct Case {
            name: &'static str,
            program: &'static str,
            args: &'static [&'static str],
            timeout: Duration,
            poll_interval: Duration,
            kill_on_try_wait_error: bool,
            expect_timed_out: bool,
            expect_exit_code: Option<i32>,
        }

        let cases = [
            Case {
                name: "quick_exit_success_20ms_poll",
                program: "cmd",
                args: &["/C", "exit", "0"],
                timeout: Duration::from_secs(5),
                poll_interval: Duration::from_millis(20),
                kill_on_try_wait_error: true,
                expect_timed_out: false,
                expect_exit_code: Some(0),
            },
            Case {
                name: "quick_exit_nonzero_50ms_poll",
                program: "cmd",
                args: &["/C", "exit", "7"],
                timeout: Duration::from_secs(5),
                poll_interval: Duration::from_millis(50),
                kill_on_try_wait_error: false,
                expect_timed_out: false,
                expect_exit_code: Some(7),
            },
            Case {
                name: "timeout_triggers_callback_and_kills_20ms",
                program: "ping",
                args: &["-n", "30", "127.0.0.1"],
                timeout: Duration::from_millis(80),
                poll_interval: Duration::from_millis(20),
                kill_on_try_wait_error: true,
                expect_timed_out: true,
                expect_exit_code: None,
            },
            Case {
                name: "timeout_triggers_callback_and_kills_50ms",
                program: "ping",
                args: &["-n", "30", "127.0.0.1"],
                timeout: Duration::from_millis(80),
                poll_interval: Duration::from_millis(50),
                kill_on_try_wait_error: false,
                expect_timed_out: true,
                expect_exit_code: None,
            },
        ];

        for case in cases {
            let mut child = hidden_command(case.program)
                .args(case.args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("启动测试子进程失败");
            let expected_pid = child.id();
            let mut callback_pids = Vec::new();
            let outcome = wait_child_with_timeout(
                &mut child,
                case.timeout,
                case.poll_interval,
                case.kill_on_try_wait_error,
                |pid| callback_pids.push(pid),
            );
            if case.expect_timed_out {
                assert_eq!(outcome, ChildWaitOutcome::TimedOut, "{}", case.name);
                assert_eq!(callback_pids, vec![expected_pid], "{}", case.name);
                assert!(
                    child.try_wait().expect("回收后应已退出").is_some(),
                    "{}: 超时后子进程必须已终止并回收",
                    case.name
                );
            } else {
                match outcome {
                    ChildWaitOutcome::Exited(status) => {
                        assert_eq!(status.code(), case.expect_exit_code, "{}", case.name);
                    }
                    other => panic!("{}: 预期 Exited，实际 {:?}", case.name, other),
                }
                assert!(callback_pids.is_empty(), "{}", case.name);
            }
        }
    }
}
