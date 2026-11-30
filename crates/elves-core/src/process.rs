//! 统一子进程构造工具与数据写入前的只读进程检查，不启动、关闭或注入 Codex App。
//!
//! 用户要求把命令行/子进程调用统一封装为工具，避免业务或测试代码单独调用 `Command::new`
//! 或手写 `creation_flags` 绕过无窗口规范。除本模块内经受控暴露的入口外，全仓禁止直接调用
//! `std::process::Command::new`、`tokio::process::Command::new` 与 `.creation_flags(...)`
//! （由根目录 `clippy.toml` 与 `crates/elves-core/tests/command_policy.rs` 双重门禁校验）。

use std::ffi::OsStr;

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
