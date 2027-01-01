//! Claude 一次性隔离无工具推理执行器。
//!
//! 关键策略：
//! - 严格遵守 Claude 实例约束：仍通过目标本机或所属 WSL 发行版及用户的原生 Claude CLI 执行，不提取或复制凭据，
//!   也不改动 `Claude::home_command`（保留给 `claude_usage.rs` 官方信息查询）。
//! - 与用户项目目录和主目录隔离：本机使用独立空 `cwd` 目录，WSL 在登录 shell 内通过 `mktemp -d` + `trap 'rm -rf "$d"' EXIT`
//!   创建并自动回收独立空目录（不使用 `exec`，确保 `EXIT` 清理生效并保留 WSL 登录环境时区）。
//! - 默认传入 `--safe-mode`、`--no-session-persistence`、`--disable-slash-commands`、`--tools ""`、`--strict-mcp-config`、
//!   `--mcp-config '{"mcpServers":{}}'`、`--settings '{"disableAllHooks":true}'`、`--permission-mode dontAsk`、`--permission-prompts none`；
//!   仅在 CLI 启动阶段返回参数不兼容或企业托管 MCP 策略拒绝时按独立维度做有限单次降级重试。

use std::path::Path;
use std::process::Stdio;

use anyhow::{Context, bail};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use super::{
    Caller, DispatchError, IsolatedRunDir, IsolationMode, Outcome, ProcessKillGuard, Request,
};
use crate::HarnessAuthorization;
use crate::claude::WslConfig;
use crate::wsl_gateway::WslTarget;

const MAX_STDERR_BYTES: u64 = 16 * 1024;
// 与 ClaudeFlags 的 6 个独立单向降级维度对齐，避免旧版 CLI 缺少多项标志时提前耗尽重试次数。
const MAX_COMPAT_RETRIES: usize = 6;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ClaudeFlags {
    pub(crate) safe_mode: bool,
    pub(crate) no_session_persistence: bool,
    pub(crate) disable_slash_commands: bool,
    pub(crate) strict_mcp: bool,
    pub(crate) permission_prompts: bool,
    pub(crate) effort: Option<String>,
}

impl ClaudeFlags {
    pub(crate) fn for_request(request: &Request) -> Self {
        Self {
            safe_mode: true,
            no_session_persistence: true,
            disable_slash_commands: true,
            strict_mcp: true,
            permission_prompts: true,
            effort: request
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
        }
    }

    pub(crate) fn isolation_mode(&self) -> IsolationMode {
        if self.safe_mode {
            IsolationMode::ClaudeSafeMode
        } else {
            IsolationMode::ClaudeCompatFallback
        }
    }

    pub(crate) fn to_args(&self, request: &Request) -> Vec<String> {
        let mut args = vec![
            "--print".to_owned(),
            "--output-format".to_owned(),
            "json".to_owned(),
        ];
        if self.no_session_persistence {
            args.push("--no-session-persistence".to_owned());
        }
        if self.safe_mode {
            args.push("--safe-mode".to_owned());
        }
        if self.disable_slash_commands {
            args.push("--disable-slash-commands".to_owned());
        }
        args.extend([
            "--tools".to_owned(),
            String::new(),
            "--settings".to_owned(),
            r#"{"disableAllHooks":true}"#.to_owned(),
            "--permission-mode".to_owned(),
            "dontAsk".to_owned(),
        ]);
        if self.permission_prompts {
            args.extend(["--permission-prompts".to_owned(), "none".to_owned()]);
        }
        if self.strict_mcp {
            args.extend([
                "--strict-mcp-config".to_owned(),
                "--mcp-config".to_owned(),
                r#"{"mcpServers":{}}"#.to_owned(),
            ]);
        }
        args.extend(["--model".to_owned(), request.model.clone()]);
        if let Some(effort) = self.effort.as_deref() {
            args.extend(["--effort".to_owned(), effort.to_owned()]);
        }
        args.extend(["--system-prompt".to_owned(), request.system_prompt.clone()]);
        if let Some(schema) = &request.output_schema {
            args.extend(["--json-schema".to_owned(), schema.to_string()]);
        }
        args
    }

    /// 识别 Claude CLI 启动期参数不兼容或企业策略冲突，按单个维度降级返回 `true`（绝不无限循环）。
    pub(crate) fn apply_compat_fallback(&mut self, error_text: &str, caller: Caller) -> bool {
        let lower = error_text.to_ascii_lowercase();
        if self.strict_mcp
            && lower.contains("strict-mcp-config")
            && (lower.contains("enterprise")
                || lower.contains("unknown option")
                || lower.contains("unrecognized"))
        {
            self.strict_mcp = false;
            return true;
        }
        if self.safe_mode
            && lower.contains("safe-mode")
            && (lower.contains("unknown option") || lower.contains("unrecognized"))
        {
            self.safe_mode = false;
            return true;
        }
        if self.no_session_persistence
            && lower.contains("no-session-persistence")
            && (lower.contains("unknown option") || lower.contains("unrecognized"))
        {
            self.no_session_persistence = false;
            return true;
        }
        if self.disable_slash_commands
            && lower.contains("disable-slash-commands")
            && (lower.contains("unknown option") || lower.contains("unrecognized"))
        {
            self.disable_slash_commands = false;
            return true;
        }
        if self.permission_prompts
            && lower.contains("permission-prompts")
            && (lower.contains("unknown option") || lower.contains("unrecognized"))
        {
            self.permission_prompts = false;
            return true;
        }
        // 1) 旧版 CLI 缺乏 `--effort` 选项时，对所有调用方统一去掉 `--effort` 兼容一次；
        // 2) 目标模型或上游接口不支持指定 effort（如会话命名默认传 `--effort medium`），仅对自动选档的 ConversationNaming
        //    自动降级去掉 `--effort` 重试，提示词优化用户显式选择的思考深度则保留报错提示。
        if self.effort.is_some() {
            let cli_missing_flag = lower.contains("--effort")
                && (lower.contains("unknown option") || lower.contains("unrecognized"));
            let naming_model_rejects = caller == Caller::ConversationNaming
                && super::is_unsupported_effort_error(error_text);
            if cli_missing_flag || naming_model_rejects {
                self.effort = None;
                return true;
            }
        }
        false
    }
}

struct PreparedClaudeCommand {
    command: Command,
    wsl_supervision: Option<(WslTarget, String)>,
}

/// 构造隔离空工作目录的 Claude CLI 无窗口命令（与 `Claude::home_command` 分离）。
fn build_isolated_claude_command_prepared(
    config: &WslConfig,
    local_cwd: &Path,
    args: &[String],
) -> anyhow::Result<PreparedClaudeCommand> {
    crate::instances::validate_instance_env_config(config)?;
    if config.is_local() {
        let mut command = crate::process::hidden_tokio_command(&config.executable);
        crate::claude::strip_claude_parent_session_env(&mut command);
        command.current_dir(local_cwd);
        command.args(args);
        command.kill_on_drop(true);
        return Ok(PreparedClaudeCommand {
            command,
            wsl_supervision: None,
        });
    }

    anyhow::ensure!(cfg!(windows), "当前 Claude 接入需要 Windows WSL2");
    // WSL 实例保留登录环境（包含目标 WSL 时区与 PATH），经 wsl_gateway 去垫片寻址并注入 ELVES_WSL_TOKEN，
    // 在隔离临时空目录中后台启动目标 CLI：
    // 1) 非交互式 bash 下 `cmd &` 按 POSIX 规则会强制将 stdin 重定向为 /dev/null，必须先 `exec 3<&0 </dev/null`
    //    复制原始 stdin 到 fd 3，再通过 `<&3 3<&-` 传给后台子进程，并立刻关闭父 shell 的 fd 3；
    // 2) 收到 HUP/INT/TERM 时向子进程转发 SIGTERM 并清理空目录，防止超时或取消时遗留 /tmp/elves-isolated-* 与孤儿 claude 进程。
    let target = WslTarget::new(&config.distribution, Some(&config.user));
    let token = crate::wsl_gateway::next_wsl_token();
    let mut command = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
    crate::claude::strip_claude_parent_session_env(&mut command);
    command.args([
        "--distribution",
        &config.distribution,
        "--user",
        &config.user,
    ]);
    crate::wsl_gateway::inject_wsl_token_env(&mut command, &token);
    let script = format!(
        r#"{}d=$(mktemp -d "${{TMPDIR:-/tmp}}/elves-isolated-XXXXXX") || exit 1; pid=""; cleanup(){{ if [ -n "$pid" ]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; cd / 2>/dev/null || true; rm -rf "$d"; }}; trap 'cleanup; exit 143' HUP INT TERM; trap 'cd / 2>/dev/null || true; rm -rf "$d"' EXIT; cd "$d" || exit 1; exec 3<&0 </dev/null; "$@" <&3 3<&- & pid=$!; exec 3<&-; wait "$pid""#,
        crate::claude::claude_wsl_unset_env_prefix()
    );
    command.args([
        "--cd",
        "~",
        "--exec",
        "/bin/bash",
        "-lc",
        &script,
        "--",
        &config.executable,
    ]);
    command.args(args);
    Ok(PreparedClaudeCommand {
        command,
        wsl_supervision: Some((target, token)),
    })
}

#[cfg(test)]
fn build_isolated_claude_command(
    config: &WslConfig,
    local_cwd: &Path,
    args: &[String],
) -> anyhow::Result<Command> {
    build_isolated_claude_command_prepared(config, local_cwd, args).map(|p| p.command)
}

fn extract_claude_total_tokens(value: &Value) -> Option<u64> {
    let usage = value.get("usage")?;
    let input = usage
        .get("input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_create = usage
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = usage
        .get("cache_read_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = usage
        .get("output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total = input
        .saturating_add(cache_create)
        .saturating_add(cache_read)
        .saturating_add(output);
    (total > 0).then_some(total)
}

fn extract_claude_error_detail(
    parsed: Option<&Value>,
    err_bytes: &[u8],
    out_bytes: &[u8],
    fallback: &str,
) -> String {
    if let Some(value) = parsed {
        if let Some(errors) = value.get("errors").and_then(Value::as_array) {
            let joined = errors
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("；");
            if !joined.is_empty() {
                return joined;
            }
        }
        if let Some(result) = value
            .get("result")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return result.to_owned();
        }
    }
    let stderr = String::from_utf8_lossy(err_bytes).trim().to_owned();
    if !stderr.is_empty() {
        return stderr;
    }
    let stdout = String::from_utf8_lossy(out_bytes).trim().to_owned();
    if !stdout.is_empty() && stdout.len() <= 512 {
        return stdout;
    }
    fallback.to_owned()
}

pub(crate) async fn run(
    state_dir: &Path,
    config: &WslConfig,
    request: &Request,
    authorization: &HarnessAuthorization,
) -> Result<Outcome, DispatchError> {
    let mut run_dir = IsolatedRunDir::new(state_dir, "claude")
        .map_err(|error| DispatchError::definitive(error, None))?;
    let mut flags = ClaudeFlags::for_request(request);

    let result = run_with_prepared_builder(
        |current_flags| {
            let args = current_flags.to_args(request);
            build_isolated_claude_command_prepared(config, run_dir.cwd(), &args)
        },
        &mut flags,
        request,
        authorization,
    )
    .await;

    run_dir.cleanup_async().await;
    result
}

#[cfg(test)]
pub(crate) async fn run_with_builder<F>(
    mut build_command: F,
    flags: &mut ClaudeFlags,
    request: &Request,
    authorization: &HarnessAuthorization,
) -> Result<Outcome, DispatchError>
where
    F: FnMut(&ClaudeFlags) -> anyhow::Result<Command>,
{
    run_with_prepared_builder(
        |current_flags| {
            Ok(PreparedClaudeCommand {
                command: build_command(current_flags)?,
                wsl_supervision: None,
            })
        },
        flags,
        request,
        authorization,
    )
    .await
}

async fn run_with_prepared_builder<F>(
    mut build_command: F,
    flags: &mut ClaudeFlags,
    request: &Request,
    authorization: &HarnessAuthorization,
) -> Result<Outcome, DispatchError>
where
    F: FnMut(&ClaudeFlags) -> anyhow::Result<PreparedClaudeCommand>,
{
    let label = request.caller.label();
    for attempt in 0..=MAX_COMPAT_RETRIES {
        let mode = flags.isolation_mode();
        let mut prepared =
            build_command(flags).map_err(|error| DispatchError::definitive(error, Some(mode)))?;
        let attempt_res = execute_once(
            &mut prepared.command,
            prepared.wsl_supervision.take(),
            request,
            mode,
            label,
            authorization,
        )
        .await;
        match attempt_res {
            Ok(outcome) => return Ok(outcome),
            Err(dispatch_err) => {
                // 只有在收到明确错误（未发生 outcome_unknown 超时/断流）且命中参数兼容条件时才降级重试。
                if !dispatch_err.outcome_unknown && attempt < MAX_COMPAT_RETRIES {
                    let message = format!("{:#}", dispatch_err.error);
                    if flags.apply_compat_fallback(&message, request.caller) {
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "remote_access.isolated_inference.claude_compat_retry",
                            serde_json::json!({
                                "caller": request.caller.client_name(),
                                "attempt": attempt + 1,
                                "reason": message.chars().take(240).collect::<String>(),
                                "safeMode": flags.safe_mode,
                                "strictMcp": flags.strict_mcp,
                                "effort": flags.effort,
                            }),
                        );
                        continue;
                    }
                }
                return Err(dispatch_err);
            }
        }
    }
    Err(DispatchError::definitive(
        anyhow::anyhow!("Claude {label}兼容重试次数已耗尽"),
        Some(flags.isolation_mode()),
    ))
}

async fn execute_once(
    command: &mut Command,
    wsl_supervision: Option<(WslTarget, String)>,
    request: &Request,
    isolation_mode: IsolationMode,
    label: &str,
    authorization: &HarnessAuthorization,
) -> Result<Outcome, DispatchError> {
    let wake_policy = request.caller.wsl_wake_policy();
    authorization
        .check()
        .await
        .map_err(|error| DispatchError::definitive(error, Some(isolation_mode)))?;
    if let Some((target, _)) = wsl_supervision.as_ref() {
        crate::wsl_gateway::check_wsl_wake(&target.distro_lower, wake_policy)
            .await
            .map_err(|stopped| {
                DispatchError::definitive(anyhow::Error::new(stopped), Some(isolation_mode))
            })?;
    }
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(|error| DispatchError::definitive(error, Some(isolation_mode)))?;
    let is_wsl = wsl_supervision.is_some();
    let mut child = permit
        .commit(|| {
            Ok(command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(!is_wsl)
                .spawn()?)
        })
        .map_err(|error| DispatchError::definitive(error, Some(isolation_mode)))?;
    if is_wsl && matches!(wake_policy, crate::wsl_gateway::WakePolicy::AllowWake(_)) {
        crate::wsl_gateway::wake_policy::invalidate_running_wsl_cache();
    }

    let mut writer = child
        .stdin
        .take()
        .with_context(|| format!("Claude {label}输入不可用"))
        .map_err(|error| DispatchError::definitive(error, Some(isolation_mode)))?;
    let stdout = child
        .stdout
        .take()
        .with_context(|| format!("Claude {label}输出不可用"))
        .map_err(|error| DispatchError::definitive(error, Some(isolation_mode)))?;
    let stderr = child
        .stderr
        .take()
        .with_context(|| format!("Claude {label}错误输出不可用"))
        .map_err(|error| DispatchError::definitive(error, Some(isolation_mode)))?;
    let mut guard = match wsl_supervision {
        Some((target, token)) => ProcessKillGuard::new_wsl(child, target, token),
        None => ProcessKillGuard::new(child),
    };

    let mut submitted = false;
    let mut terminal = false;

    let outcome = tokio::time::timeout(request.timeout, async {
        submitted = true;
        // 并发驱动 stdin 写入与 stdout/stderr 读取：
        // 1) 提示词优化输入可达 ~600 KiB，远超 Windows 4 KiB 管道缓冲，必须与输出读取并发以杜绝死锁；
        // 2) stderr 仅保留前 16 KiB 用于报错摘要，但持续排空至 EOF 避免子进程阻塞在 write(stderr)；
        // 3) stdout 一旦超过 max_output_bytes 立即经 try_join! 短路退出并标记 terminal = true（明确失败，
        //    避免读端挂起造成子进程写满管道死锁至超时、进而误判 outcome_unknown = true）。
        let input_bytes = request.user_input.as_bytes();
        let max_out = request.max_output_bytes as usize;
        let write_fut = async move {
            // 若子进程因参数错误立刻退出，stdin 写入可能遇到 BrokenPipe；忽略写错继续读取 stderr/stdout 获取真实错误原因。
            let _ = writer.write_all(input_bytes).await;
            let _ = writer.shutdown().await;
            drop(writer);
            Ok::<(), anyhow::Error>(())
        };
        let mut out_bytes = Vec::new();
        let mut out_pipe = stdout;
        let mut stdout_exceeded = false;
        let read_out_fut = async {
            let mut chunk = [0u8; 8192];
            loop {
                let n = out_pipe.read(&mut chunk).await?;
                if n == 0 {
                    break;
                }
                if out_bytes.len().saturating_add(n) > max_out {
                    stdout_exceeded = true;
                    drop(out_pipe);
                    bail!("Claude {label}输出超过限制");
                }
                out_bytes.extend_from_slice(&chunk[..n]);
            }
            Ok::<(), anyhow::Error>(())
        };
        let mut err_bytes = Vec::new();
        let mut err_pipe = stderr;
        let read_err_fut = async {
            let cap = MAX_STDERR_BYTES as usize;
            let mut chunk = [0u8; 4096];
            loop {
                match err_pipe.read(&mut chunk).await {
                    Ok(0) => break Ok::<(), anyhow::Error>(()),
                    Ok(n) => {
                        if err_bytes.len() < cap {
                            let take = (cap - err_bytes.len()).min(n);
                            err_bytes.extend_from_slice(&chunk[..take]);
                        }
                    }
                    Err(_) => break Ok::<(), anyhow::Error>(()),
                }
            }
        };
        let join_res = tokio::try_join!(write_fut, read_out_fut, read_err_fut);
        if stdout_exceeded {
            terminal = true;
        }
        join_res?;
        let status = guard
            .child
            .as_mut()
            .with_context(|| format!("Claude {label}进程不可用"))?
            .wait()
            .await?;
        terminal = true;

        let parsed = serde_json::from_slice::<Value>(&out_bytes).ok();
        if !status.success() {
            let detail = extract_claude_error_detail(
                parsed.as_ref(),
                &err_bytes,
                &out_bytes,
                &format!("Claude {label}进程未成功结束"),
            );
            bail!("{detail}");
        }
        let value = parsed.with_context(|| format!("Claude {label}返回格式无效"))?;
        if value["is_error"] == true {
            let detail = extract_claude_error_detail(
                Some(&value),
                &err_bytes,
                &out_bytes,
                &format!("Claude {label}返回失败"),
            );
            bail!("{detail}");
        }
        let text = if request.output_schema.is_some() && value["structured_output"].is_object() {
            value["structured_output"].to_string()
        } else {
            value["result"]
                .as_str()
                .with_context(|| format!("Claude {label}没有返回文本结果"))?
                .to_owned()
        };
        let total_tokens = extract_claude_total_tokens(&value);
        Ok(Outcome {
            text,
            total_tokens,
            isolation_mode,
        })
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("{}", request.caller.timeout_message())));

    guard.terminate_now().await;

    outcome.map_err(|error| {
        if submitted && !terminal {
            DispatchError::unknown(error, Some(isolation_mode))
        } else {
            DispatchError::definitive(error, Some(isolation_mode))
        }
    })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::*;
    use crate::isolated_inference::Caller;

    #[test]
    fn claude_flags_compat_fallback_downgrades_each_dimension_once() {
        let req = Request {
            caller: Caller::ConversationNaming,
            model: "haiku".into(),
            reasoning_effort: Some("medium".into()),
            system_prompt: "sys".into(),
            user_input: "usr".into(),
            output_schema: Some(json!({"type": "object"})),
            timeout: Duration::from_secs(10),
            max_output_bytes: 256 * 1024,
        };
        let mut flags = ClaudeFlags::for_request(&req);
        assert_eq!(flags.isolation_mode(), IsolationMode::ClaudeSafeMode);

        assert!(flags.apply_compat_fallback(
            "Error: You cannot use --strict-mcp-config when an enterprise MCP config is present",
            Caller::ConversationNaming,
        ));
        assert!(!flags.strict_mcp);

        assert!(flags.apply_compat_fallback(
            "error: unknown option '--safe-mode'",
            Caller::ConversationNaming,
        ));
        assert!(!flags.safe_mode);
        assert_eq!(flags.isolation_mode(), IsolationMode::ClaudeCompatFallback);

        assert!(flags.apply_compat_fallback(
            "Model does not support effort level 'medium'",
            Caller::ConversationNaming,
        ));
        assert!(flags.effort.is_none());

        let mut flags_output_cfg = ClaudeFlags::for_request(&req);
        assert!(flags_output_cfg.apply_compat_fallback(
            "400 output_config: Extra inputs are not permitted",
            Caller::ConversationNaming,
        ));
        assert!(flags_output_cfg.effort.is_none());

        // PromptOptimize 用户显式指定的思考深度被模型拒绝时不静默降级，但旧版 CLI 未知参数 `--effort` 仍兼容去掉。
        let mut opt_flags = ClaudeFlags::for_request(&req);
        assert!(!opt_flags.apply_compat_fallback(
            "Model does not support effort level 'medium'",
            Caller::PromptOptimize,
        ));
        assert!(opt_flags.effort.is_some());
        assert!(
            opt_flags
                .apply_compat_fallback("error: unknown option '--effort'", Caller::PromptOptimize,)
        );
        assert!(opt_flags.effort.is_none());

        assert!(!flags.apply_compat_fallback("rate_limit_error", Caller::ConversationNaming));
    }

    #[tokio::test]
    async fn claude_runner_retries_without_strict_mcp_and_effort_when_rejected() {
        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        let script = r#"
const args = process.argv.slice(2);
if (args.includes('--strict-mcp-config')) {
  process.stderr.write('You cannot use --strict-mcp-config when an enterprise MCP config is present\n');
  process.exit(1);
}
if (args.includes('--effort')) {
  process.stderr.write("API Error: 400 {\"error\":{\"message\":\"Model does not support effort level 'medium'\"}}\n");
  process.exit(1);
}
let stdin = '';
process.stdin.on('data', d => stdin += d);
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    is_error: false,
    structured_output: {title: '自动降级成功', description: stdin.trim()},
    usage: {input_tokens: 10, output_tokens: 5}
  }));
});
"#;
        let req = Request {
            caller: Caller::ConversationNaming,
            model: "haiku".into(),
            reasoning_effort: Some("medium".into()),
            system_prompt: "系统提示".into(),
            user_input: "测试输入".into(),
            output_schema: Some(json!({"type": "object"})),
            timeout: Duration::from_secs(15),
            max_output_bytes: 256 * 1024,
        };
        let mut flags = ClaudeFlags::for_request(&req);
        let outcome = run_with_builder(
            |current_flags| {
                let mut cmd = crate::process::hidden_tokio_command("node");
                cmd.args(["-e", script, "--"]);
                cmd.args(current_flags.to_args(&req));
                Ok(cmd)
            },
            &mut flags,
            &req,
            &authorization,
        )
        .await
        .unwrap();
        assert!(!flags.strict_mcp);
        assert!(flags.effort.is_none());
        assert_eq!(outcome.total_tokens, Some(15));
        assert_eq!(outcome.isolation_mode, IsolationMode::ClaudeSafeMode);
        let parsed: Value = serde_json::from_str(&outcome.text).unwrap();
        assert_eq!(parsed["title"], "自动降级成功");
        assert_eq!(parsed["description"], "测试输入");
    }

    #[tokio::test]
    async fn claude_runner_handles_large_stdin_and_excess_stderr_without_pipe_deadlock() {
        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        // 子进程先向 stderr 输出 64 KiB（远超 16 KiB 保留上限与 4 KiB 管道缓冲），同时消费 128 KiB stdin，验证零死锁。
        let script = r#"
process.stderr.write('W'.repeat(65536));
let total = 0;
process.stdin.on('data', d => { total += d.length; });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    is_error: false,
    result: 'len=' + total,
    usage: {input_tokens: 1, output_tokens: 1}
  }));
});
"#;
        let req = Request {
            caller: Caller::PromptOptimize,
            model: "claude-sonnet-4-6".into(),
            reasoning_effort: None,
            system_prompt: "sys".into(),
            user_input: "x".repeat(128 * 1024),
            output_schema: None,
            timeout: Duration::from_secs(15),
            max_output_bytes: 2 * 1024 * 1024,
        };
        let mut flags = ClaudeFlags::for_request(&req);
        let outcome = run_with_builder(
            |current_flags| {
                let mut cmd = crate::process::hidden_tokio_command("node");
                cmd.args(["-e", script, "--"]);
                cmd.args(current_flags.to_args(&req));
                Ok(cmd)
            },
            &mut flags,
            &req,
            &authorization,
        )
        .await
        .unwrap();
        assert_eq!(outcome.text, format!("len={}", 128 * 1024));
    }

    #[tokio::test]
    async fn claude_runner_aborts_immediately_with_definitive_error_when_stdout_exceeds_limit() {
        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        // 子进程持续写出远超管道缓冲和 max_output_bytes 的 stdout；必须立即短路终止且标记 outcome_unknown = false。
        let script = r#"
const chunk = 'A'.repeat(16384);
for (let i = 0; i < 64; i++) {
  process.stdout.write(chunk);
}
"#;
        let req = Request {
            caller: Caller::ConversationNaming,
            model: "claude-sonnet-4-6".into(),
            reasoning_effort: None,
            system_prompt: "sys".into(),
            user_input: "{}".into(),
            output_schema: None,
            timeout: Duration::from_secs(15),
            max_output_bytes: 4096,
        };
        let mut flags = ClaudeFlags::for_request(&req);
        let started = std::time::Instant::now();
        let err = run_with_builder(
            |current_flags| {
                let mut cmd = crate::process::hidden_tokio_command("node");
                cmd.args(["-e", script, "--"]);
                cmd.args(current_flags.to_args(&req));
                Ok(cmd)
            },
            &mut flags,
            &req,
            &authorization,
        )
        .await
        .unwrap_err();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "超长 stdout 必须立即短路，不能死锁到 15s 超时"
        );
        assert!(
            !err.outcome_unknown,
            "超长输出是明确失败，不得误标为 outcome_unknown"
        );
        assert!(format!("{:#}", err.error).contains("输出超过限制"));
    }

    #[test]
    fn isolated_claude_command_strips_parent_session_env_and_keeps_effort() {
        let dir = tempfile::tempdir().unwrap();
        let local_cfg = WslConfig {
            distribution: String::new(),
            user: String::new(),
            executable: if cfg!(windows) {
                r"C:\fixture\bin\claude.exe".into()
            } else {
                "/fixture/bin/claude".into()
            },
        };
        let local_cmd =
            build_isolated_claude_command(&local_cfg, dir.path(), &["--print".into()]).unwrap();
        let envs: Vec<(String, Option<String>)> = local_cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        for key in crate::claude::CLAUDE_PARENT_SESSION_ENV_VARS {
            assert!(
                envs.iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case(key) && v.is_none()),
                "隔离推理本机命令必须剥离父会话变量 {key}"
            );
        }
        assert!(
            !envs
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("CLAUDE_EFFORT") && v.is_none()),
            "隔离推理不得移除 CLAUDE_EFFORT"
        );

        #[cfg(windows)]
        {
            let wsl_cfg = WslConfig {
                distribution: "claude-us".into(),
                user: "fixture-user".into(),
                executable: "/fixture/bin/claude".into(),
            };
            let wsl_cmd =
                build_isolated_claude_command(&wsl_cfg, dir.path(), &["--print".into()]).unwrap();
            assert_eq!(
                wsl_cmd.as_std().get_program(),
                crate::wsl_gateway::resolve_wsl_executable().as_os_str(),
                "WSL 隔离推理必须经 resolve_wsl_executable() 去垫片寻址"
            );
            let wsl_envs: Vec<(String, Option<String>)> = wsl_cmd
                .as_std()
                .get_envs()
                .map(|(k, v)| {
                    (
                        k.to_string_lossy().into_owned(),
                        v.map(|val| val.to_string_lossy().into_owned()),
                    )
                })
                .collect();
            assert!(
                wsl_envs.iter().any(|(k, v)| {
                    k == crate::wsl_gateway::WSL_TOKEN_ENV
                        && v.as_deref().is_some_and(|s| s.starts_with("elves-wsl-"))
                }),
                "WSL 隔离推理必须注入唯一 ELVES_WSL_TOKEN"
            );
            let args: Vec<String> = wsl_cmd
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            let lc_idx = args.iter().position(|a| a == "-lc").expect("缺少 -lc");
            assert!(
                args[lc_idx + 1].starts_with(&crate::claude::claude_wsl_unset_env_prefix()),
                "WSL 隔离推理必须先 unset 父会话变量"
            );
        }
    }

    #[tokio::test]
    async fn process_kill_guard_wsl_terminates_gracefully_via_eof_without_stage4() {
        let mut cmd = crate::process::hidden_tokio_command("node");
        cmd.args([
            "-e",
            "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(false);
        let before = crate::wsl_gateway::metrics_snapshot();
        let mut child = cmd.spawn().expect("spawn node eof waiter");
        let pid = child.id().expect("child pid");
        let stdin = child.stdin.take();
        let mut guard = ProcessKillGuard::new_wsl(
            child,
            WslTarget::new("opt046-isolated-guard-test", Some("tester")),
            crate::wsl_gateway::next_wsl_token(),
        );
        drop(stdin);
        guard.terminate_now().await;
        assert!(
            !elves_core::process::process_id_is_running(pid),
            "优雅终止后进程必须已退出"
        );
        let after = crate::wsl_gateway::metrics_snapshot();
        assert!(after.stage1_eof_exits >= before.stage1_eof_exits + 1);
        assert_eq!(after.stage4_forced_kills, before.stage4_forced_kills);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn opt046_r3_must4_background_naming_blocks_stopped_wsl_and_prompt_opt_wakes() {
        use crate::wsl_gateway::{WakePolicy, WakeReason};
        assert_eq!(
            Caller::PromptOptimize.wsl_wake_policy(),
            WakePolicy::AllowWake(WakeReason::UserExplicitWorkspaceRead)
        );
        let distro = "opt046-r3m4-naming-stopped";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let dir = tempfile::tempdir().unwrap();
        let ctrl = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let dev = ctrl.auth.attach_test_desktop_device("r3m4-dev").await;
        let auth = ctrl.authorization(dev, None);
        let cfg = WslConfig {
            distribution: distro.into(),
            user: "elves-test".into(),
            executable: "/usr/local/bin/claude".into(),
        };
        let req = Request {
            caller: Caller::ConversationNaming,
            model: "claude-sonnet".into(),
            reasoning_effort: None,
            system_prompt: "name".into(),
            user_input: "hi".into(),
            output_schema: None,
            timeout: Duration::from_secs(5),
            max_output_bytes: 1024,
        };
        let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
        let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
        let err = run(dir.path(), &cfg, &req, &auth).await.unwrap_err();
        assert!(
            err.error
                .chain()
                .any(|e| e.is::<crate::wsl_gateway::WslStoppedError>()),
            "后台命名遇 Stopped WSL 必须被 RequireRunning 拦截：{:#}",
            err.error
        );
        crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(distro, w0, b0, 1);

        // 注入已建档停机 WSL 环境，端到端核验前台 resolve_target_engine 经 AllowWake 记唤醒且不被 RequireRunning 拦截，
        // 以及后台 ensure_naming_instance_supported 经 RequireRunning 透传 503 且零唤醒。
        let wsl_env = crate::preferences::test_wsl_environment(distro);
        crate::preferences::fixture_environments(dir.path(), vec![wsl_env]).await;
        let inst_id = cfg.instance_id();
        let w1 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
        let b1 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
        let naming_err = crate::conversation_naming::ensure_naming_instance_supported(
            &ctrl,
            &inst_id,
            WakePolicy::RequireRunning,
        )
        .await
        .unwrap_err();
        assert_eq!(
            naming_err.status_code(),
            503,
            "后台命名遇停机 WSL 应透传 503 而非 400"
        );
        crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(distro, w1, b1, 1);

        let w2 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
        let b2 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
        let _ = crate::prompt_optimization::resolve_target_engine(&ctrl, &inst_id).await;
        assert!(
            crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro) >= w2 + 1,
            "前台提示词优化 resolve_target_engine 必须走 AllowWake 放行停机 WSL 核验"
        );
        assert_eq!(
            crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro),
            b2,
            "前台提示词优化 resolve_target_engine 不得被 RequireRunning 拦截"
        );
    }
}
