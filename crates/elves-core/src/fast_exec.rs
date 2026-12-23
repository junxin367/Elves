//! 高速无窗口子进程执行原语：Win32 作业对象进程树托管 + 主进程退出后 150ms 孤儿管道快速排空截断 + 异常诊断日志。
//!
//! 设计依据（用户要求 2026-12-23，吸收 `fastsh` 核心提速原理自研，并在报错/超时/回退时记录诊断日志以便追溯优化）：
//! 1. Windows 下子进程（如 `git`、`cargo`、`node`、`powershell`、构建守护进程）派生后台孙进程并继承
//!    `stdout`/`stderr` 写句柄时，即便主命令在数毫秒内退出，常规 `read_to_end` / `wait_with_output`
//!    也会一直阻塞到外层 25~60 秒总超时才拿到 EOF；
//! 2. 本模块并发驱动 `stdin` 写入、`stdout`/`stderr` 分块采集与 `child.wait()`：一旦主子进程已退出，
//!    最多再给予 [`POST_EXIT_PIPE_DRAIN_GRACE`]（默认 150ms，为常规内核管道冲刷留足余量）排空缓冲；
//!    超时仍未收到 EOF 则主动释放读端句柄并立即返回已采集输出（标记 `pipe_drained_early = true`）；
//! 3. Windows 下自动绑定 `ProcessJob`（`KILL_ON_JOB_CLOSE`）：当命令整体超时、输出超限或调用方要求退出即清树时，
//!    调用 `TerminateJobObject` 原子终结整棵子孙进程树，零僵尸残留；
//! 4. 遇到超时、输出超限、管道 I/O 错误或孤儿管道触发 150ms 提前截断时，统一通过 `DiagnosticLogger`
//!    写入脱敏结构化日志（仅记录标签、命令动词、耗时、字节数与错误摘要，绝不记录用户正文或凭据）。

use std::io;
use std::process::ExitStatus;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::diagnostic_log::DiagnosticLogger;

/// 主子进程已确认退出后，等待遗留后台孙进程排空/关闭 `stdout` 与 `stderr` 管道的最大宽限期（150ms）。
///
/// 数值依据：正常退出的子进程内核匿名管道已在进程终止时同步冲刷，`< 1ms` 即可读到 EOF；
/// 超过 150ms 仍无 EOF 说明存在后台孙进程持握管道句柄，立即截断可避免 25~60s 假死。
pub const POST_EXIT_PIPE_DRAIN_GRACE: Duration = Duration::from_millis(150);

const CHUNK_SIZE: usize = 16 * 1024;
const MAX_VERB_CHARS: usize = 64;
const MAX_ERROR_CHARS: usize = 240;

/// 提取脱敏的命令首词（复用 `crate::command_line_tokens` 识别带空格引号路径，剥离目录前缀与参数值，避免把密钥、Token 或动态路径写入诊断日志）。
pub fn sanitize_command_verb(raw: &str) -> String {
    let tokens = crate::command_line_tokens(raw);
    let first_token = tokens
        .first()
        .map(String::as_str)
        .unwrap_or_else(|| raw.split_whitespace().next().unwrap_or(""))
        .trim_matches(['"', '\'']);
    let leaf = first_token
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(first_token);
    leaf.chars()
        .filter(|c| !c.is_control())
        .take(MAX_VERB_CHARS)
        .collect()
}

fn truncate_diag_str(raw: &str) -> String {
    raw.chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
        .take(MAX_ERROR_CHARS)
        .collect()
}

/// 高速子进程执行参数配置。
#[derive(Debug, Clone)]
pub struct FastExecOptions {
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
    pub post_exit_drain_grace: Duration,
    /// 为 `true` 时，主进程正常退出后一并终止作业对象内遗留的后台孙进程；
    /// 为 `false` 时仅在超时、输出超限或取消时终止整棵进程树。
    pub kill_tree_on_normal_exit: bool,
    /// 诊断日志事件归属标签（例如 `"wsl_python"`、`"elves_cmd.run"`）。
    pub diagnostic_label: &'static str,
    /// 脱敏命令首词，仅用于报错与孤儿管道截断日志追溯。
    pub command_verb: String,
    /// 可选自定义诊断日志器（测试可注入独立临时日志文件以断言报错落盘，默认走进程级 `elves.log`）。
    pub logger: Option<DiagnosticLogger>,
}

impl FastExecOptions {
    pub fn new(timeout: Duration, max_stdout_bytes: usize, max_stderr_bytes: usize) -> Self {
        Self {
            timeout,
            max_stdout_bytes,
            max_stderr_bytes,
            post_exit_drain_grace: POST_EXIT_PIPE_DRAIN_GRACE,
            kill_tree_on_normal_exit: false,
            diagnostic_label: "fast_exec",
            command_verb: String::new(),
            logger: None,
        }
    }

    pub fn with_kill_tree_on_exit(mut self, kill_tree: bool) -> Self {
        self.kill_tree_on_normal_exit = kill_tree;
        self
    }

    pub fn with_diagnostic_context(
        mut self,
        label: &'static str,
        raw_command_or_program: &str,
    ) -> Self {
        self.diagnostic_label = label;
        self.command_verb = sanitize_command_verb(raw_command_or_program);
        self
    }

    pub fn with_logger(mut self, logger: DiagnosticLogger) -> Self {
        self.logger = Some(logger);
        self
    }

    fn emit_log(&self, event: &str, detail: serde_json::Value) {
        if let Some(ref logger) = self.logger {
            let _ = logger.append_sync(event, detail);
        } else {
            let _ = crate::diagnostic_log::append_diagnostic_log(event, detail);
        }
    }
}

/// 高速子进程执行完成结果。
#[derive(Debug)]
pub struct FastExecOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// 是否因主进程退出满 150ms 后仍有后台孙进程占用管道而触发了快速截断返回。
    pub pipe_drained_early: bool,
}

/// 高速子进程执行错误分类。
#[derive(Debug, thiserror::Error)]
pub enum FastExecError {
    #[error("等待子进程响应超时（{0:?}）")]
    Timeout(Duration),
    #[error("子进程输出超出大小上限（{limit} 字节）")]
    StdoutLimitExceeded { limit: usize },
    #[error("子进程管道通信失败：{0}")]
    Io(#[from] io::Error),
}

#[cfg(windows)]
fn try_attach_tokio_job(
    child: &tokio::process::Child,
    terminate_on_drop: bool,
) -> Option<crate::windows_integration::ProcessJob> {
    let raw = child.raw_handle()?;
    crate::windows_integration::ProcessJob::attach(raw, terminate_on_drop).ok()
}

#[cfg(not(windows))]
fn try_attach_tokio_job(_child: &tokio::process::Child, _terminate_on_drop: bool) -> Option<()> {
    None
}

async fn read_pipe_bounded<R>(
    mut reader: R,
    buf: Arc<Mutex<Vec<u8>>>,
    max_bytes: usize,
    enforce_limit: bool,
) -> Result<(), FastExecError>
where
    R: AsyncRead + Unpin,
{
    let mut chunk = vec![0u8; CHUNK_SIZE];
    loop {
        let n = reader.read(&mut chunk).await.map_err(FastExecError::Io)?;
        if n == 0 {
            return Ok(());
        }
        let mut guard = buf.lock().unwrap_or_else(|e| e.into_inner());
        if enforce_limit {
            if guard.len().saturating_add(n) > max_bytes {
                let remain = max_bytes.saturating_sub(guard.len());
                if remain > 0 {
                    guard.extend_from_slice(&chunk[..remain]);
                }
                return Err(FastExecError::StdoutLimitExceeded { limit: max_bytes });
            }
            guard.extend_from_slice(&chunk[..n]);
        } else if guard.len() < max_bytes {
            let remain = max_bytes - guard.len();
            let take = remain.min(n);
            guard.extend_from_slice(&chunk[..take]);
        }
    }
}

fn take_shared_vec(buf: &Arc<Mutex<Vec<u8>>>) -> Vec<u8> {
    std::mem::take(&mut *buf.lock().unwrap_or_else(|e| e.into_inner()))
}

fn shared_len(buf: &Arc<Mutex<Vec<u8>>>) -> usize {
    buf.lock().unwrap_or_else(|e| e.into_inner()).len()
}

/// 并发驱动 Tokio 子进程 `stdin` 写入、`stdout`/`stderr` 分块采集与主进程退出监听，
/// 主进程退出后若管道被孤儿孙进程占用，最多等待 `options.post_exit_drain_grace`（默认 150ms）即返回，
/// 并在异常或提前截断时记录结构化诊断日志。
pub async fn run_tokio_child_fast(
    mut child: tokio::process::Child,
    stdin_payload: Option<Vec<u8>>,
    options: FastExecOptions,
) -> Result<FastExecOutput, FastExecError> {
    let started = Instant::now();
    let job = try_attach_tokio_job(&child, options.kill_tree_on_normal_exit);
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stdout_buf = Arc::new(Mutex::new(Vec::new()));
    let stderr_buf = Arc::new(Mutex::new(Vec::new()));

    let write_task = tokio::spawn(async move {
        if let Some(mut stream) = stdin {
            if let Some(payload) = stdin_payload
                && !payload.is_empty()
            {
                match stream.write_all(&payload).await {
                    Ok(()) => {
                        let _ = stream.shutdown().await;
                    }
                    Err(err)
                        if err.kind() == io::ErrorKind::BrokenPipe
                            || err.raw_os_error() == Some(232) => {}
                    Err(err) => return Err(FastExecError::Io(err)),
                }
            }
            drop(stream);
        }
        Ok::<(), FastExecError>(())
    });

    let max_out = options.max_stdout_bytes;
    let out_clone = Arc::clone(&stdout_buf);
    let mut stdout_task = tokio::spawn(async move {
        if let Some(reader) = stdout {
            read_pipe_bounded(reader, out_clone, max_out, true).await?;
        }
        Ok::<(), FastExecError>(())
    });

    let max_err = options.max_stderr_bytes;
    let err_clone = Arc::clone(&stderr_buf);
    let mut stderr_task = tokio::spawn(async move {
        if let Some(reader) = stderr {
            read_pipe_bounded(reader, err_clone, max_err, false).await?;
        }
        Ok::<(), FastExecError>(())
    });

    let drain_grace = options.post_exit_drain_grace;
    let exec_fut = async {
        let mut stdout_done = false;
        let mut stderr_done = false;
        let status = loop {
            tokio::select! {
                wait_res = child.wait() => {
                    break wait_res.map_err(FastExecError::Io)?;
                }
                out_res = &mut stdout_task, if !stdout_done => {
                    stdout_done = true;
                    match out_res {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => return Err(err),
                        Err(join_err) => return Err(FastExecError::Io(io::Error::other(join_err.to_string()))),
                    }
                }
                err_res = &mut stderr_task, if !stderr_done => {
                    stderr_done = true;
                    if let Ok(Err(err)) = err_res {
                        return Err(err);
                    }
                }
            }
        };

        let mut pipe_drained_early = false;
        if !stdout_done || !stderr_done {
            let drain_fut = async {
                if !stdout_done {
                    match (&mut stdout_task).await {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => return Err(err),
                        Err(join_err) => {
                            return Err(FastExecError::Io(io::Error::other(join_err.to_string())));
                        }
                    }
                }
                if !stderr_done && let Ok(Err(err)) = (&mut stderr_task).await {
                    return Err(err);
                }
                Ok::<(), FastExecError>(())
            };
            match tokio::time::timeout(drain_grace, drain_fut).await {
                Ok(Ok(())) => {}
                Ok(Err(err)) => return Err(err),
                Err(_) => {
                    pipe_drained_early = true;
                    stdout_task.abort();
                    stderr_task.abort();
                }
            }
        }

        if let Ok(Ok(Err(write_err))) =
            tokio::time::timeout(Duration::from_millis(50), write_task).await
        {
            return Err(write_err);
        }

        Ok::<(ExitStatus, bool), FastExecError>((status, pipe_drained_early))
    };

    match tokio::time::timeout(options.timeout, exec_fut).await {
        Ok(Ok((status, pipe_drained_early))) => {
            #[cfg(windows)]
            if options.kill_tree_on_normal_exit
                && let Some(ref j) = job
            {
                j.terminate();
            }
            #[cfg(not(windows))]
            let _ = &job;
            let stdout = take_shared_vec(&stdout_buf);
            let stderr = take_shared_vec(&stderr_buf);
            if pipe_drained_early {
                options.emit_log(
                    "fast_exec.pipe_drained_early",
                    json!({
                        "label": options.diagnostic_label,
                        "verb": options.command_verb,
                        "exitCode": status.code(),
                        "durationMs": started.elapsed().as_millis() as u64,
                        "drainGraceMs": drain_grace.as_millis() as u64,
                        "stdoutBytes": stdout.len(),
                        "stderrBytes": stderr.len(),
                    }),
                );
            }
            Ok(FastExecOutput {
                status,
                stdout,
                stderr,
                pipe_drained_early,
            })
        }
        Ok(Err(err)) => {
            stdout_task.abort();
            stderr_task.abort();
            #[cfg(windows)]
            if let Some(ref j) = job {
                j.terminate();
            }
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(300), child.wait()).await;
            let kind = match &err {
                FastExecError::Timeout(_) => "timeout",
                FastExecError::StdoutLimitExceeded { .. } => "stdout_limit_exceeded",
                FastExecError::Io(_) => "io_error",
            };
            options.emit_log(
                "fast_exec.error",
                json!({
                    "label": options.diagnostic_label,
                    "verb": options.command_verb,
                    "errorKind": kind,
                    "error": truncate_diag_str(&err.to_string()),
                    "durationMs": started.elapsed().as_millis() as u64,
                    "stdoutBytes": shared_len(&stdout_buf),
                    "stderrBytes": shared_len(&stderr_buf),
                }),
            );
            Err(err)
        }
        Err(_) => {
            stdout_task.abort();
            stderr_task.abort();
            #[cfg(windows)]
            if let Some(ref j) = job {
                j.terminate();
            }
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(300), child.wait()).await;
            options.emit_log(
                "fast_exec.error",
                json!({
                    "label": options.diagnostic_label,
                    "verb": options.command_verb,
                    "errorKind": "timeout",
                    "timeoutMs": options.timeout.as_millis() as u64,
                    "durationMs": started.elapsed().as_millis() as u64,
                    "stdoutBytes": shared_len(&stdout_buf),
                    "stderrBytes": shared_len(&stderr_buf),
                }),
            );
            Err(FastExecError::Timeout(options.timeout))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    #[test]
    fn sanitize_command_verb_strips_paths_and_arguments_without_leaking_secrets() {
        assert_eq!(
            sanitize_command_verb(
                r#""C:\Program Files\Git\bin\git.exe" push origin --token=SECRET_999"#
            ),
            "git.exe"
        );
        assert_eq!(
            sanitize_command_verb("/usr/local/bin/rg --hidden secret_key src/"),
            "rg"
        );
        assert_eq!(sanitize_command_verb("   "), "");
    }

    #[tokio::test]
    async fn fast_exec_captures_normal_output_and_records_errors_to_logger() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("diag.log");
        let logger = DiagnosticLogger::with_path(log_path.clone());

        let mut cmd = if cfg!(windows) {
            let mut c = crate::process::hidden_tokio_command("cmd.exe");
            c.args(["/d", "/s", "/c", "echo fast-ok"]);
            c
        } else {
            let mut c = crate::process::hidden_tokio_command("sh");
            c.args(["-c", "printf 'fast-ok\\n'"]);
            c
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = cmd.spawn().unwrap();
        let out = run_tokio_child_fast(
            child,
            None,
            FastExecOptions::new(Duration::from_secs(5), 64 * 1024, 16 * 1024)
                .with_diagnostic_context("test.ok", "echo fast-ok")
                .with_logger(logger.clone()),
        )
        .await
        .unwrap();
        assert!(out.status.success());
        assert!(!out.pipe_drained_early);
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "fast-ok");
        assert!(
            !log_path.exists(),
            "正常无异常命令不应产生错误或提前截断诊断日志"
        );

        let mut noisy = if cfg!(windows) {
            let mut c = crate::process::hidden_tokio_command("cmd.exe");
            c.args(["/d", "/s", "/c", "echo 0123456789ABCDEF0123456789ABCDEF"]);
            c
        } else {
            let mut c = crate::process::hidden_tokio_command("sh");
            c.args(["-c", "printf '0123456789ABCDEF0123456789ABCDEF\\n'"]);
            c
        };
        noisy
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let err = run_tokio_child_fast(
            noisy.spawn().unwrap(),
            None,
            FastExecOptions::new(Duration::from_secs(5), 8, 1024)
                .with_diagnostic_context("test.limit", "echo SENSITIVE_TOKEN_12345")
                .with_logger(logger),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            err,
            FastExecError::StdoutLimitExceeded { limit: 8 }
        ));
        let log_content = std::fs::read_to_string(&log_path).unwrap();
        assert!(log_content.contains("fast_exec.error"));
        assert!(log_content.contains("stdout_limit_exceeded"));
        assert!(!log_content.contains("SENSITIVE_TOKEN_12345"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn fast_exec_cuts_orphaned_background_pipe_in_150ms_and_logs_early_drain() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("drain.log");
        let logger = DiagnosticLogger::with_path(log_path.clone());

        // 使用无网络依赖的 powershell Start-Sleep 作为后台继承句柄的孤儿孙进程（避免沙盒禁网下 ping 秒退）。
        let mut cmd = crate::process::hidden_tokio_command("cmd.exe");
        cmd.args([
            "/d",
            "/s",
            "/c",
            "echo parent-done & start /b powershell.exe -NoLogo -NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 20\"",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        let started = Instant::now();
        let child = cmd.spawn().unwrap();
        let out = run_tokio_child_fast(
            child,
            None,
            FastExecOptions::new(Duration::from_secs(10), 64 * 1024, 16 * 1024)
                .with_kill_tree_on_exit(true)
                .with_diagnostic_context("test.orphan", "cmd.exe /c orphan")
                .with_logger(logger),
        )
        .await
        .unwrap();
        let elapsed = started.elapsed();
        assert!(out.status.success());
        assert!(out.pipe_drained_early);
        assert!(String::from_utf8_lossy(&out.stdout).contains("parent-done"));
        assert!(
            elapsed < Duration::from_secs(2),
            "150ms 孤儿管道截断不应等待 20s 后台进程，实际耗时: {elapsed:?}"
        );
        let log_content = std::fs::read_to_string(&log_path).unwrap();
        assert!(log_content.contains("fast_exec.pipe_drained_early"));
    }
}
