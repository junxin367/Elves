//! `elves-cmd` 结构化脱敏诊断日志封装。
//!
//! 用户要求（2026-12-23）：命令工具在遇到报错、超时、孤儿管道提前截断、内建命令回退系统 Shell
//! 或 `cmd.exe` 垫片防递归拦截时记录结构化日志，方便后续追溯与持续扩展优化。
//! 安全约束：只记录命令首词（`sanitize_command_verb`）、阶段、耗时、退出码与截断摘要，绝不落盘原始敏感参数或环境变量。

use std::path::PathBuf;

use elves_core::diagnostic_log::DiagnosticLogger;
use elves_core::fast_exec::sanitize_command_verb;
use serde_json::{Value, json};

const MAX_MSG_CHARS: usize = 300;

/// 支持通过环境变量 `ELVES_CMD_LOG_PATH` 定向到独立日志文件（便于端到端测试断言与独立排查），
/// 未指定时复用宿主统一的 `default_log_path()`（`~/.elves/logs/elves.log` 或 `~/.elves-debug/logs/elves.log`）。
pub fn resolve_logger() -> DiagnosticLogger {
    if let Ok(raw) = std::env::var("ELVES_CMD_LOG_PATH") {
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

pub fn log_cmd_error(stage: &str, raw_command: &str, error: &str, duration_ms: u64) {
    emit_diag(
        "elves_cmd.error",
        json!({
            "stage": stage,
            "verb": sanitize_command_verb(raw_command),
            "error": sanitize_reason(error),
            "durationMs": duration_ms,
        }),
    );
}

pub fn log_builtin_fallback(builtin: &str, reason: &str, raw_command: &str) {
    emit_diag(
        "elves_cmd.builtin_fallback",
        json!({
            "builtin": builtin,
            "reason": sanitize_reason(reason),
            "verb": sanitize_command_verb(raw_command),
        }),
    );
}

pub fn log_shim_error(reason: &str, detail: &str) {
    emit_diag(
        "elves_cmd.shim_error",
        json!({
            "reason": sanitize_reason(reason),
            "detail": sanitize_reason(detail),
        }),
    );
}
