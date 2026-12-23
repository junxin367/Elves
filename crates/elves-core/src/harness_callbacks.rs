//! `[harness-exec · 组件 3：无窗口轻量回调器核心实现]` Harness 内部反向回调的唯一实现，供无窗口轻量回调程序 `elves-callback` 与主程序 `elves.exe` 共用。
//!
//! 架构边界（用户要求 2026-12-23）：`harness-exec` 仅供 Elves Harness 内部使用，不向 Agent 提供 MCP、`cmd.exe` 垫片或环境变量。
//! 1. 后台官方 TUI（`quota_tui` 额度刷新与 `rewind_tui` 消息回退）触发 `--agy-statusline-sink <quota|rewind>`；
//!    优先由同目录无窗口轻量回调器 `elves-callback`（Debug 版 `elves-callback-debug`）执行，避免每次加载主程序的 Tauri/WebView2 依赖（本机实测单次约 14ms，主程序兜底约 529ms）；
//! 2. 受管钩子 `--managed-hook <hook-name>` 由 [`ManagedHookRegistry`] 按名称分发，默认内置 `elves-antigravity-cmd-timeout`，
//!    异常、超限或未知钩子写入脱敏诊断日志并安全放行 `{}`。

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, bail, ensure};
use serde_json::{Value, json};

use crate::diagnostic_log::DiagnosticLogger;

/// Antigravity 后台官方 TUI `statusLine` 回调命令行参数名。
pub const AGY_STATUSLINE_SINK_ARG: &str = "--agy-statusline-sink";
pub const AGY_REWIND_DIR_ENV: &str = "ELVES_AGY_REWIND_DIR";
pub const AGY_QUOTA_STATUS_ENV: &str = "ELVES_AGY_QUOTA_STATUS";
/// `statusLine` JSON 最大允许负载（256 KiB，与 `quota_tui` / `rewind_tui` 上限严格一致）。
pub const AGY_STATUSLINE_MAX_OUTPUT: usize = 256 * 1024;

/// Harness 内置受管钩子命令行参数名。
pub const MANAGED_HOOK_EXEC_ARG: &str = "--managed-hook";
/// 首期 Antigravity 非守护后台命令默认超时唤醒钩子名（3 个 `-`，除 `elves-antigravity-` 外后缀 `cmd-timeout` 共 11 字符 ≤ 20）。
pub const HOOK_ANTIGRAVITY_COMMAND_TIMEOUT: &str = "elves-antigravity-cmd-timeout";
pub const HOOK_ALLOW_EMPTY_JSON: &str = "{}";
pub const ANTIGRAVITY_TIMEOUT_INJECT_JSON: &str =
    r#"{"decision":"allow","overwrite":{"NotificationTimeoutSeconds":90}}"#;
/// 受管钩子 stdin 读取上限（2 MiB）。
pub const MANAGED_HOOK_MAX_STDIN_BYTES: u64 = 2 * 1024 * 1024;

/// 无窗口轻量回调程序文件名。Debug 版与正式版默认编到同一目录，共用文件名会互相覆盖并把日志写错目录，因此物理隔离。
const CALLBACK_HELPER_STEM: &str = if crate::paths::is_debug_edition() {
    "elves-callback-debug"
} else {
    "elves-callback"
};

/// 定位无窗口轻量回调程序，严格只认当前程序同目录的那一份；缺失时返回 `None`。
///
/// 用户要求（2026-12-23）：避免被开发环境污染，因此不读环境变量、不查 PATH、不回退到源码的 `target/`。
pub fn callback_helper_executable() -> Option<PathBuf> {
    callback_helper_beside(&std::env::current_exe().ok()?)
}

/// 回调可执行文件的唯一寻址入口（Single Source of Truth）：
/// 依次优先同目录 `elves-callback(.exe)` → `service_fallback()` 主程序，确保仅返回真实存在的普通文件。
///
/// 不回退到任意 `current_exe()`：单元测试二进制或未注册主程序的宿主进程不支持回调参数，
/// 返回 `None` 才能让 `rewind_tui` 安全退回 PowerShell 兜底、`managed_hooks` 生成安全放行脚本。
pub fn resolve_callback_executable(
    service_fallback: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    resolve_callback_executable_beside(std::env::current_exe().ok().as_deref(), service_fallback)
}

fn resolve_callback_executable_beside(
    program: Option<&Path>,
    service_fallback: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    program
        .and_then(callback_helper_beside)
        .or_else(service_fallback)
        .filter(|path| path.is_file())
}

fn callback_helper_beside(program: &Path) -> Option<PathBuf> {
    let helper = program.with_file_name(format!(
        "{CALLBACK_HELPER_STEM}{}",
        std::env::consts::EXE_SUFFIX
    ));
    helper.is_file().then_some(helper)
}

/// 原生无窗口 Antigravity `statusLine` 回调入口（`--agy-statusline-sink rewind|quota`）：
/// 替代每次冷启 `powershell.exe -EncodedCommand`（单次约 300–800ms），纯同步读写 stdin/文件系统后立即退出。
pub fn run_agy_statusline_sink(mode: &str) -> anyhow::Result<()> {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    run_agy_statusline_sink_with_io(mode, &mut stdin, &mut stdout, |key| std::env::var_os(key))
}

/// 带可注入 I/O 与环境变量读取器的 `statusLine` 回调核心实现（便于单元测试覆盖异常与边界）。
fn run_agy_statusline_sink_with_io<R, W, E>(
    mode: &str,
    stdin: &mut R,
    stdout: &mut W,
    env_var: E,
) -> anyhow::Result<()>
where
    R: Read,
    W: Write,
    E: Fn(&str) -> Option<OsString>,
{
    let mut body = Vec::new();
    stdin
        .take((AGY_STATUSLINE_MAX_OUTPUT + 1) as u64)
        .read_to_end(&mut body)
        .context("读取 AGY statusLine 标准输入失败")?;
    ensure!(
        body.len() <= AGY_STATUSLINE_MAX_OUTPUT,
        "AGY statusLine 负载超过大小上限"
    );

    match mode {
        "rewind" => {
            let dir = PathBuf::from(
                env_var(AGY_REWIND_DIR_ENV).context("缺少 ELVES_AGY_REWIND_DIR 环境变量")?,
            );
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            let pid = std::process::id();
            let rnd_full = uuid::Uuid::new_v4().simple().to_string();
            let rnd = &rnd_full[..8];
            let id = format!("{ts:016}-{pid}-{rnd}");
            let tmp = dir.join(format!(".tmp-{id}"));
            let dst = dir.join(format!("status-{id}.json"));
            std::fs::write(&tmp, &body).context("写入 AGY /rewind 状态临时文件失败")?;
            if let Err(err) = std::fs::rename(&tmp, &dst) {
                let _ = std::fs::remove_file(&tmp);
                return Err(err).context("发布 AGY /rewind 状态文件失败");
            }
            stdout.write_all(b"elves-rewind")?;
            stdout.flush()?;
            Ok(())
        }
        "quota" => {
            let path = PathBuf::from(
                env_var(AGY_QUOTA_STATUS_ENV).context("缺少 ELVES_AGY_QUOTA_STATUS 环境变量")?,
            );
            let pid = std::process::id();
            let rnd_full = uuid::Uuid::new_v4().simple().to_string();
            let rnd = &rnd_full[..8];
            let mut tmp_name = path.as_os_str().to_os_string();
            tmp_name.push(format!(".{pid}.{rnd}"));
            let tmp = PathBuf::from(tmp_name);
            std::fs::write(&tmp, &body).context("写入 AGY 额度状态临时文件失败")?;
            let mut last_err = None;
            for attempt in 0..4 {
                match std::fs::rename(&tmp, &path) {
                    Ok(()) => {
                        last_err = None;
                        break;
                    }
                    Err(err) => {
                        last_err = Some(err);
                        if attempt < 3 {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    }
                }
            }
            if let Some(err) = last_err {
                let _ = std::fs::remove_file(&tmp);
                return Err(err).context("原子替换 AGY 额度状态文件失败");
            }
            stdout.write_all(b"elves-quota")?;
            stdout.flush()?;
            Ok(())
        }
        other => bail!(
            "不支持的 AGY statusLine 回调模式：{}",
            crate::fast_exec::sanitize_command_verb(other)
        ),
    }
}

/// 受管钩子处理函数签名：输入已去 BOM 的 JSON 对象，返回钩子响应 JSON 字符串。
pub type ManagedHookHandler = fn(&serde_json::Map<String, Value>) -> String;

/// 可扩展的 Harness 内部受管钩子注册表：支持动态注册新内部钩子，同时对未知/非法输入记录脱敏诊断并放行 `{}`。
pub struct ManagedHookRegistry {
    handlers: HashMap<String, ManagedHookHandler>,
}

impl Default for ManagedHookRegistry {
    fn default() -> Self {
        Self::with_defaults()
    }
}

impl ManagedHookRegistry {
    pub fn with_defaults() -> Self {
        let mut reg = Self {
            handlers: HashMap::new(),
        };
        reg.register(
            HOOK_ANTIGRAVITY_COMMAND_TIMEOUT,
            eval_antigravity_cmd_timeout,
        );
        reg
    }

    pub fn register(&mut self, name: impl Into<String>, handler: ManagedHookHandler) {
        self.handlers.insert(name.into(), handler);
    }

    /// 评估受管钩子负载；返回 `(输出 JSON, 可选脱敏错误原因)`，便于调用方按需落盘诊断日志。
    pub fn evaluate_checked(
        &self,
        hook_name: &str,
        raw_stdin: &str,
    ) -> (String, Option<&'static str>) {
        let Some(handler) = self.handlers.get(hook_name) else {
            return (HOOK_ALLOW_EMPTY_JSON.to_owned(), Some("unknown_hook_name"));
        };
        let trimmed = raw_stdin.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() {
            return (HOOK_ALLOW_EMPTY_JSON.to_owned(), None);
        }
        let Ok(data) = serde_json::from_str::<Value>(trimmed) else {
            return (HOOK_ALLOW_EMPTY_JSON.to_owned(), Some("invalid_json_stdin"));
        };
        let Some(obj) = data.as_object() else {
            return (
                HOOK_ALLOW_EMPTY_JSON.to_owned(),
                Some("non_object_json_stdin"),
            );
        };
        (handler(obj), None)
    }
}

fn eval_antigravity_cmd_timeout(obj: &serde_json::Map<String, Value>) -> String {
    let event = obj
        .get("hookEventName")
        .or_else(|| obj.get("hook_event_name"))
        .and_then(Value::as_str);
    if event != Some("PreToolUse") {
        return HOOK_ALLOW_EMPTY_JSON.to_owned();
    }
    let Some(tool_call) = obj.get("toolCall").and_then(Value::as_object) else {
        return HOOK_ALLOW_EMPTY_JSON.to_owned();
    };
    if tool_call.get("name").and_then(Value::as_str) != Some("run_command") {
        return HOOK_ALLOW_EMPTY_JSON.to_owned();
    }
    let Some(args) = tool_call.get("args").and_then(Value::as_object) else {
        return HOOK_ALLOW_EMPTY_JSON.to_owned();
    };
    if args.get("IsDaemon").and_then(Value::as_bool) == Some(true) {
        return HOOK_ALLOW_EMPTY_JSON.to_owned();
    }
    let has_positive_timeout = match args.get("NotificationTimeoutSeconds") {
        Some(Value::Number(num)) => num.as_f64().is_some_and(|v| v > 0.0),
        _ => false,
    };
    if has_positive_timeout {
        return HOOK_ALLOW_EMPTY_JSON.to_owned();
    }
    ANTIGRAVITY_TIMEOUT_INJECT_JSON.to_owned()
}

/// 执行受管钩子 stdio 流程，并在提供 `logger` 时记录超限、UTF-8 损坏、JSON 解析错误或未知钩子诊断日志（绝不记录原始 stdin 正文）。
pub fn run_managed_hook_stdio_with_registry(
    registry: &ManagedHookRegistry,
    hook_name: &str,
    logger: Option<&DiagnosticLogger>,
) {
    let mut buf = Vec::new();
    let stdin = io::stdin();
    let read_res = stdin
        .lock()
        .take(MANAGED_HOOK_MAX_STDIN_BYTES + 1)
        .read_to_end(&mut buf);

    let (output, err_reason) = match read_res {
        Err(_) => (HOOK_ALLOW_EMPTY_JSON.to_owned(), Some("stdin_io_error")),
        Ok(_) if (buf.len() as u64) > MANAGED_HOOK_MAX_STDIN_BYTES => (
            HOOK_ALLOW_EMPTY_JSON.to_owned(),
            Some("stdin_exceeded_2mib"),
        ),
        Ok(_) => match std::str::from_utf8(&buf) {
            Ok(raw) => registry.evaluate_checked(hook_name, raw),
            Err(_) => (HOOK_ALLOW_EMPTY_JSON.to_owned(), Some("stdin_invalid_utf8")),
        },
    };

    if let (Some(log), Some(reason)) = (logger, err_reason) {
        let safe_hook: String = hook_name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(64)
            .collect();
        let _ = log.append_sync(
            "managed_hook.fallback_allow",
            json!({
                "hook": safe_hook,
                "reason": reason,
                "stdinBytes": buf.len(),
            }),
        );
    }

    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(output.as_bytes());
    let _ = stdout.flush();
}

/// 默认受管钩子 stdio 入口（兼容 `elves.exe --managed-hook <name>` 与 `elves-callback.exe --managed-hook <name>`）。
pub fn run_managed_hook_stdio(hook_name: &str) {
    let registry = ManagedHookRegistry::with_defaults();
    run_managed_hook_stdio_with_registry(&registry, hook_name, None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn callback_helper_is_resolved_only_beside_the_running_program() {
        let install = tempfile::tempdir().unwrap();
        let program = install
            .path()
            .join(format!("elves{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&program, b"host").unwrap();
        assert_eq!(
            callback_helper_beside(&program),
            None,
            "同目录没有回调程序时不得从别处找，须交由调用方回退主程序"
        );
        assert_eq!(
            resolve_callback_executable_beside(Some(&program), || None),
            None,
            "缺失回调程序且未注册主程序时必须返回 None，不得回退到当前进程或测试可执行文件"
        );
        assert_eq!(
            resolve_callback_executable_beside(Some(&program), || Some(program.clone())),
            Some(program.clone())
        );
        let helper = install.path().join(format!(
            "{CALLBACK_HELPER_STEM}{}",
            std::env::consts::EXE_SUFFIX
        ));
        std::fs::write(&helper, b"stub").unwrap();
        assert_eq!(callback_helper_beside(&program), Some(helper.clone()));
        assert_eq!(
            resolve_callback_executable_beside(Some(&program), || Some(program.clone())),
            Some(helper)
        );
    }

    #[test]
    fn native_sink_writes_rewind_replaces_quota_atomically_and_rejects_oversize_payload() {
        let temp = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        let mut body = &b"{\"agent_state\":\"idle\",\"conversation_id\":\"abc\"}"[..];
        run_agy_statusline_sink_with_io("rewind", &mut body, &mut out, |k| {
            (k == AGY_REWIND_DIR_ENV).then(|| temp.path().as_os_str().to_os_string())
        })
        .unwrap();
        assert_eq!(out, b"elves-rewind");
        let files: Vec<_> = std::fs::read_dir(temp.path())
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(files.len(), 1);
        let name = files[0].file_name().to_string_lossy().into_owned();
        assert!(name.starts_with("status-") && name.ends_with(".json"));
        assert_eq!(
            std::fs::read_to_string(files[0].path()).unwrap(),
            r#"{"agent_state":"idle","conversation_id":"abc"}"#
        );

        let quota_file = temp.path().join("quota-status.json");
        std::fs::write(&quota_file, r#"{"old":true}"#).unwrap();
        let quota_env =
            |k: &str| (k == AGY_QUOTA_STATUS_ENV).then(|| quota_file.as_os_str().to_os_string());
        let mut out_q = Vec::new();
        let mut body_q = &b"{\"quota\":100}"[..];
        run_agy_statusline_sink_with_io("quota", &mut body_q, &mut out_q, quota_env).unwrap();
        assert_eq!(out_q, b"elves-quota");
        assert_eq!(
            std::fs::read_to_string(&quota_file).unwrap(),
            r#"{"quota":100}"#
        );

        // 超出 256 KiB 上限时报错，且不得覆盖已有额度文件。
        let oversize = vec![b'a'; AGY_STATUSLINE_MAX_OUTPUT + 1];
        let error = run_agy_statusline_sink_with_io(
            "quota",
            &mut &oversize[..],
            &mut Vec::new(),
            quota_env,
        )
        .unwrap_err();
        assert!(error.to_string().contains("上限"));
        assert_eq!(
            std::fs::read_to_string(&quota_file).unwrap(),
            r#"{"quota":100}"#
        );
    }

    #[test]
    fn cmd_timeout_hook_injects_90s_only_for_non_daemon_unbounded_run_command() {
        let registry = ManagedHookRegistry::with_defaults();
        let evaluate = |raw: &str| {
            registry
                .evaluate_checked(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT, raw)
                .0
        };
        for injected in [
            r#"{"hookEventName":"PreToolUse","toolCall":{"name":"run_command","args":{"CommandLine":"git diff"}}}"#,
            r#"{"hookEventName":"PreToolUse","toolCall":{"name":"run_command","args":{"CommandLine":"git diff","NotificationTimeoutSeconds":0}}}"#,
        ] {
            assert_eq!(evaluate(injected), ANTIGRAVITY_TIMEOUT_INJECT_JSON);
            // Windows 管道可能带 UTF-8 BOM，结果须一致。
            assert_eq!(
                evaluate(&format!("\u{feff}{injected}")),
                ANTIGRAVITY_TIMEOUT_INJECT_JSON
            );
        }
        // 守护命令、已显式设正数超时、其他工具或其他事件均原样输出 `{}`。
        for passthrough in [
            "",
            "not-json",
            r#"{"hookEventName":"PostToolUse","toolCall":{"name":"run_command","args":{}}}"#,
            r#"{"hookEventName":"PreToolUse","toolCall":{"name":"view_file","args":{}}}"#,
            r#"{"hookEventName":"PreToolUse","toolCall":{"name":"run_command","args":{"IsDaemon":true}}}"#,
            r#"{"hookEventName":"PreToolUse","toolCall":{"name":"run_command","args":{"NotificationTimeoutSeconds":30}}}"#,
        ] {
            assert_eq!(evaluate(passthrough), HOOK_ALLOW_EMPTY_JSON);
        }
    }

    #[test]
    fn hook_registry_dispatches_by_name_and_reports_why_input_was_allowed_through() {
        let mut registry = ManagedHookRegistry::with_defaults();
        registry.register("elves-custom-guard", |obj| {
            let allow = obj.get("safe").and_then(Value::as_bool).unwrap_or(false);
            json!({ "customEvaluated": allow }).to_string()
        });
        assert_eq!(
            registry.evaluate_checked("elves-custom-guard", r#"{"safe":true}"#),
            (r#"{"customEvaluated":true}"#.to_owned(), None)
        );
        let allowed = HOOK_ALLOW_EMPTY_JSON.to_owned();
        assert_eq!(
            registry.evaluate_checked("elves-unknown", r#"{"a":1}"#),
            (allowed.clone(), Some("unknown_hook_name"))
        );
        assert_eq!(
            registry.evaluate_checked(HOOK_ANTIGRAVITY_COMMAND_TIMEOUT, "{bad json"),
            (allowed, Some("invalid_json_stdin"))
        );
    }
}
