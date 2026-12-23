//! Elves Harness 内部无窗口辅助程序（正式版 `elves-cmd`，Debug 版 `elves-cmd-debug`）。
//!
//! 用户要求（2026-12-23）：命令加速只供 Harness 内部使用，不得接入 agent——不提供 MCP、不做 `cmd.exe` 垫片、
//! 不进入 agent 的 PATH 或环境变量。因此只接受以下两种回调，其他参数一律拒绝并记日志：
//! 1. `--agy-statusline-sink <quota|rewind>`：后台官方 TUI 的 `statusLine` 回调；
//! 2. `--managed-hook <hook-name>`：受管钩子评估，非法、超限或未知输入记日志并放行 `{}`。
//!
//! 回调实现在 [`elves_core::harness_callbacks`]，主程序 `elves.exe` 也用同一份作为回退。

mod diag;

use std::io::Write;
use std::process::ExitCode;

use elves_core::harness_callbacks::{
    AGY_STATUSLINE_SINK_ARG, MANAGED_HOOK_EXEC_ARG, ManagedHookRegistry, run_agy_statusline_sink,
    run_managed_hook_stdio_with_registry,
};

/// 正式版与 Debug 版两个程序入口共用的参数分发。
pub fn run() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(command) = args.first() else {
        return ExitCode::SUCCESS;
    };

    match command.as_str() {
        AGY_STATUSLINE_SINK_ARG => {
            let Some(mode) = args.get(1).map(String::as_str) else {
                diag::log_statusline_sink_error("", "missing_mode_argument");
                return ExitCode::from(2);
            };
            match run_agy_statusline_sink(mode) {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    diag::log_statusline_sink_error(mode, &format!("{err:#}"));
                    ExitCode::from(1)
                }
            }
        }
        MANAGED_HOOK_EXEC_ARG => {
            let hook_name = args.get(1).map(String::as_str).unwrap_or("");
            let logger = diag::resolve_logger();
            let registry = ManagedHookRegistry::with_defaults();
            run_managed_hook_stdio_with_registry(&registry, hook_name, Some(&logger));
            ExitCode::SUCCESS
        }
        "--version" | "-V" => {
            let _ = writeln!(std::io::stdout(), "elves-cmd {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        other => {
            diag::log_invalid_invocation(other, "unsupported_subcommand");
            ExitCode::from(2)
        }
    }
}
