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
    crate::windows_integration::enumerate_processes()
        .iter()
        .any(|process| process.process_id == id)
}

#[cfg(not(windows))]
pub fn process_id_is_running(id: u32) -> bool {
    hidden_command("kill")
        .args(["-0", &id.to_string()])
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

/// 查询存活进程的身份标识；非 Windows 平台返回 `None`。
#[cfg(not(windows))]
pub fn process_identity(_process_id: u32) -> Option<(u64, PathBuf)> {
    None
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

/// 枚举指定根 PID 的全部后代进程 PID；非 Windows 平台返回空列表。
#[cfg(not(windows))]
pub fn descendant_process_ids(_root: u32) -> Vec<u32> {
    Vec::new()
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
