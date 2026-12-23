//! `elves-callback` 结构化脱敏诊断日志封装，供 TUI `statusLine` 回调与受管钩子报错追溯。
//!
//! 安全约束：只记录模式标签、脱敏钩子/命令首词、阶段与截断错误摘要，绝不落盘原始敏感参数、环境变量或 TUI 正文。

use std::path::PathBuf;

use elves_core::diagnostic_log::DiagnosticLogger;
use elves_core::fast_exec::sanitize_command_verb;
use serde_json::{Value, json};

const MAX_MSG_CHARS: usize = 300;

/// 支持通过环境变量 `ELVES_CALLBACK_LOG_PATH` 定向到独立日志文件（便于端到端测试断言与独立排查），
/// 未指定时写入宿主的诊断日志（正式版 `~/.elves/elves.log`，Debug 版 `~/.elves-debug/elves.log`）。
pub fn resolve_logger() -> DiagnosticLogger {
    if let Ok(raw) = std::env::var("ELVES_CALLBACK_LOG_PATH") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return DiagnosticLogger::with_path(PathBuf::from(trimmed));
        }
    }
    DiagnosticLogger::default()
}

pub fn sanitize_reason(raw: &str) -> String {
    raw.chars()
        .filter(|ch| !matches!(ch, '\r' | '\n' | '\0'))
        .take(MAX_MSG_CHARS)
        .collect()
}

pub fn emit_diag(event: &str, detail: Value) {
    let logger = resolve_logger();
    let _ = logger.append_sync(event, detail);
}

pub fn log_statusline_sink_error(mode: &str, error: &str) {
    emit_diag(
        "elves_callback.statusline_sink_error",
        json!({
            "mode": sanitize_command_verb(mode),
            "error": sanitize_reason(error),
        }),
    );
}

pub fn log_invalid_invocation(raw_arg: &str, reason: &str) {
    emit_diag(
        "elves_callback.invalid_invocation",
        json!({
            "verb": sanitize_command_verb(raw_arg),
            "reason": sanitize_reason(reason),
        }),
    );
}
