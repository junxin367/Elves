//! 单命令与有界并发批处理调度器（`CommandRunner`）：融合进程内内建快路径、原生无窗口 `fast_exec` 与 `< 8.8 KB` 蒸馏。

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use elves_core::fast_exec::{FastExecError, FastExecOptions, run_tokio_child_fast};
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;

use crate::builtins::BuiltinRegistry;
use crate::cache::FileReadCache;
use crate::diag::{log_cmd_error, resolve_logger};
use crate::distill::distill_output;

pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const MIN_TIMEOUT_MS: u64 = 50;
pub const MAX_TIMEOUT_MS: u64 = 600_000;
pub const MAX_RAW_CAPTURE_BYTES: usize = 8 * 1024 * 1024;
pub const DEFAULT_BATCH_CONCURRENCY: usize = 4;
pub const MAX_BATCH_CONCURRENCY: usize = 8;
pub const MAX_BATCH_ITEMS: usize = 16;

#[derive(Debug, Clone, Deserialize)]
pub struct RunRequest {
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub raw: bool,
    #[serde(default)]
    pub stdin: Option<String>,
    #[serde(default)]
    pub kill_tree_on_exit: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub command: String,
    pub cwd: String,
    pub exit_code: i32,
    pub aggregated_output: String,
    pub truncated: bool,
    pub total_bytes: usize,
    pub total_lines: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spill_path: Option<String>,
    pub duration_ms: u64,
    pub engine: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builtin_name: Option<&'static str>,
    pub pipe_drained_early: bool,
    pub timed_out: bool,
}

#[derive(Clone)]
pub struct CommandRunner {
    builtins: BuiltinRegistry,
    cache: FileReadCache,
}

impl Default for CommandRunner {
    fn default() -> Self {
        Self::new()
    }
}

impl CommandRunner {
    pub fn new() -> Self {
        Self {
            builtins: BuiltinRegistry::with_defaults(),
            cache: FileReadCache::new(),
        }
    }

    pub fn with_registry(builtins: BuiltinRegistry) -> Self {
        Self {
            builtins,
            cache: FileReadCache::new(),
        }
    }

    pub fn builtins_mut(&mut self) -> &mut BuiltinRegistry {
        &mut self.builtins
    }

    pub async fn run(&self, req: RunRequest) -> RunResult {
        let started = Instant::now();
        let effective_cwd = match resolve_working_dir(req.cwd.as_deref()) {
            Ok(dir) => dir,
            Err(msg) => {
                log_cmd_error("invalid_cwd", &req.command, &msg, 0);
                return RunResult {
                    command: req.command,
                    cwd: req.cwd.unwrap_or_default(),
                    exit_code: 1,
                    aggregated_output: format!("{msg}\n"),
                    truncated: false,
                    total_bytes: msg.len(),
                    total_lines: 1,
                    spill_path: None,
                    duration_ms: 0,
                    engine: "error",
                    builtin_name: None,
                    pipe_drained_early: false,
                    timed_out: false,
                };
            }
        };
        let cwd_display = effective_cwd.to_string_lossy().into_owned();

        if req.command.trim().is_empty() {
            log_cmd_error("empty_command", "", "command 不能为空", 0);
            return RunResult {
                command: req.command,
                cwd: cwd_display,
                exit_code: 2,
                aggregated_output: "错误：command 不能为空\n".to_owned(),
                truncated: false,
                total_bytes: 0,
                total_lines: 0,
                spill_path: None,
                duration_ms: 0,
                engine: "error",
                builtin_name: None,
                pipe_drained_early: false,
                timed_out: false,
            };
        }

        // 1. 无 stdin 注入时优先尝试进程内内建快路径（0 子进程派生，共享 LRU 内存文件缓存）。
        let has_stdin = req.stdin.as_ref().is_some_and(|s| !s.is_empty());
        if !has_stdin
            && let Some(hit) = self
                .builtins
                .try_execute(&req.command, &effective_cwd, &self.cache)
        {
            let combined = merge_stdout_stderr(&hit.stdout, &hit.stderr);
            let distilled = distill_output(&combined, req.raw);
            return RunResult {
                command: req.command,
                cwd: cwd_display,
                exit_code: hit.exit_code,
                aggregated_output: distilled.text,
                truncated: distilled.truncated,
                total_bytes: distilled.total_bytes,
                total_lines: distilled.total_lines,
                spill_path: distilled
                    .spill_path
                    .map(|p| p.to_string_lossy().into_owned()),
                duration_ms: started.elapsed().as_millis() as u64,
                engine: "builtin",
                builtin_name: Some(hit.builtin_name),
                pipe_drained_early: false,
                timed_out: false,
            };
        }

        // 2. 原生无窗口子进程执行（含 Win32 ProcessJob 进程树托管 + 主进程退出后 150ms 孤儿管道截断）。
        self.run_native_shell(req, &effective_cwd, cwd_display, started)
            .await
    }

    async fn run_native_shell(
        &self,
        req: RunRequest,
        effective_cwd: &Path,
        cwd_display: String,
        started: Instant,
    ) -> RunResult {
        let timeout_ms = req
            .timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        let mut cmd = build_shell_command(&req.command, effective_cwd);
        cmd.stdin(if req.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let elapsed = started.elapsed().as_millis() as u64;
                let msg = format!("启动命令子进程失败：{err}");
                log_cmd_error("spawn_failed", &req.command, &msg, elapsed);
                return RunResult {
                    command: req.command,
                    cwd: cwd_display,
                    exit_code: 127,
                    aggregated_output: format!("{msg}\n"),
                    truncated: false,
                    total_bytes: msg.len(),
                    total_lines: 1,
                    spill_path: None,
                    duration_ms: elapsed,
                    engine: "native",
                    builtin_name: None,
                    pipe_drained_early: false,
                    timed_out: false,
                };
            }
        };

        let opts = FastExecOptions::new(
            Duration::from_millis(timeout_ms),
            MAX_RAW_CAPTURE_BYTES,
            MAX_RAW_CAPTURE_BYTES / 2,
        )
        .with_kill_tree_on_exit(req.kill_tree_on_exit)
        .with_diagnostic_context("elves_cmd.run", &req.command)
        .with_logger(resolve_logger());

        let stdin_bytes = req.stdin.map(String::into_bytes);
        match run_tokio_child_fast(child, stdin_bytes, opts).await {
            Ok(out) => {
                let exit_code = out.status.code().unwrap_or(1);
                let stdout_str = decode_console_bytes(&out.stdout);
                let stderr_str = decode_console_bytes(&out.stderr);
                let combined = merge_stdout_stderr(&stdout_str, &stderr_str);
                let distilled = distill_output(&combined, req.raw);
                RunResult {
                    command: req.command,
                    cwd: cwd_display,
                    exit_code,
                    aggregated_output: distilled.text,
                    truncated: distilled.truncated,
                    total_bytes: distilled.total_bytes,
                    total_lines: distilled.total_lines,
                    spill_path: distilled
                        .spill_path
                        .map(|p| p.to_string_lossy().into_owned()),
                    duration_ms: started.elapsed().as_millis() as u64,
                    engine: "native",
                    builtin_name: None,
                    pipe_drained_early: out.pipe_drained_early,
                    timed_out: false,
                }
            }
            Err(FastExecError::Timeout(dur)) => {
                let elapsed = started.elapsed().as_millis() as u64;
                let msg = format!(
                    "命令执行超时（上限 {} ms），已终止子进程树",
                    dur.as_millis()
                );
                log_cmd_error("timeout", &req.command, &msg, elapsed);
                RunResult {
                    command: req.command,
                    cwd: cwd_display,
                    exit_code: 124,
                    aggregated_output: format!("{msg}\n"),
                    truncated: false,
                    total_bytes: msg.len(),
                    total_lines: 1,
                    spill_path: None,
                    duration_ms: elapsed,
                    engine: "native",
                    builtin_name: None,
                    pipe_drained_early: false,
                    timed_out: true,
                }
            }
            Err(FastExecError::StdoutLimitExceeded { limit }) => {
                let elapsed = started.elapsed().as_millis() as u64;
                let msg = format!("命令原始输出超出安全保护上限（{limit} 字节），已中止");
                log_cmd_error("stdout_overflow", &req.command, &msg, elapsed);
                RunResult {
                    command: req.command,
                    cwd: cwd_display,
                    exit_code: 125,
                    aggregated_output: format!("{msg}\n"),
                    truncated: true,
                    total_bytes: limit,
                    total_lines: 1,
                    spill_path: None,
                    duration_ms: elapsed,
                    engine: "native",
                    builtin_name: None,
                    pipe_drained_early: false,
                    timed_out: false,
                }
            }
            Err(FastExecError::Io(err)) => {
                let elapsed = started.elapsed().as_millis() as u64;
                let msg = format!("命令管道通信异常：{err}");
                log_cmd_error("pipe_io", &req.command, &msg, elapsed);
                RunResult {
                    command: req.command,
                    cwd: cwd_display,
                    exit_code: 1,
                    aggregated_output: format!("{msg}\n"),
                    truncated: false,
                    total_bytes: msg.len(),
                    total_lines: 1,
                    spill_path: None,
                    duration_ms: elapsed,
                    engine: "native",
                    builtin_name: None,
                    pipe_drained_early: false,
                    timed_out: false,
                }
            }
        }
    }

    /// 有界并发批量执行：单项失败或超时严格隔离在各自结果槽位中，绝不牵连同批次兄弟任务。
    pub async fn run_batch(
        &self,
        requests: Vec<RunRequest>,
        concurrency: Option<usize>,
    ) -> Result<Vec<RunResult>, String> {
        if requests.is_empty() {
            return Ok(Vec::new());
        }
        if requests.len() > MAX_BATCH_ITEMS {
            let msg = format!(
                "单次 run_batch 最多支持 {MAX_BATCH_ITEMS} 条命令（实际传入 {} 条）",
                requests.len()
            );
            log_cmd_error("batch_limit_exceeded", "run_batch", &msg, 0);
            return Err(msg);
        }
        let permits = concurrency
            .unwrap_or(DEFAULT_BATCH_CONCURRENCY)
            .clamp(1, MAX_BATCH_CONCURRENCY);
        let sem = Arc::new(Semaphore::new(permits));
        let mut handles = Vec::with_capacity(requests.len());

        for req in requests {
            let runner = self.clone();
            let sem_clone = Arc::clone(&sem);
            handles.push(tokio::spawn(async move {
                let _permit = sem_clone.acquire_owned().await.ok();
                runner.run(req).await
            }));
        }

        let mut results = Vec::with_capacity(handles.len());
        for handle in handles {
            match handle.await {
                Ok(res) => results.push(res),
                Err(join_err) => {
                    let msg = format!("批处理子任务异常中止：{join_err}");
                    log_cmd_error("batch_join_error", "run_batch", &msg, 0);
                    results.push(RunResult {
                        command: String::new(),
                        cwd: String::new(),
                        exit_code: 1,
                        aggregated_output: format!("{msg}\n"),
                        truncated: false,
                        total_bytes: msg.len(),
                        total_lines: 1,
                        spill_path: None,
                        duration_ms: 0,
                        engine: "error",
                        builtin_name: None,
                        pipe_drained_early: false,
                        timed_out: false,
                    });
                }
            }
        }
        Ok(results)
    }
}

pub fn resolve_working_dir(raw_cwd: Option<&str>) -> Result<PathBuf, String> {
    if let Some(raw) = raw_cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(raw);
        if !path.exists() {
            return Err(format!("工作目录不存在：{}", path.display()));
        }
        if !path.is_dir() {
            return Err(format!("指定的工作路径不是目录：{}", path.display()));
        }
        return Ok(path);
    }
    std::env::current_dir().map_err(|err| format!("无法获取当前工作目录：{err}"))
}

pub fn build_shell_command(raw_command: &str, cwd: &Path) -> tokio::process::Command {
    let mut cmd = if cfg!(windows) && looks_like_bare_powershell(raw_command) {
        let mut ps = elves_core::process::hidden_tokio_command("powershell.exe");
        ps.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            raw_command,
        ]);
        ps
    } else {
        elves_core::process::hidden_tokio_cmd_shell(raw_command)
    };
    cmd.current_dir(cwd);
    cmd
}

/// 仅当命令显式使用了无 `powershell` 前缀的 PowerShell 专属语法（如 `$env:`、`$PSVersionTable`、`Get-ChildItem` 等 `Verb-Noun` Cmdlet）
/// 时才启动 `powershell.exe`，普通 CLI 命令一律直连轻量 `cmd.exe /d /s /c` 以省去 ~180ms 冷启动税。
pub fn looks_like_bare_powershell(raw: &str) -> bool {
    let trimmed = raw.trim_start();
    if trimmed.contains("$env:") || trimmed.contains("$PSVersionTable") || trimmed.starts_with("@(")
    {
        return true;
    }
    let first = trimmed.split_whitespace().next().unwrap_or("");
    let lower = first.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "powershell" | "powershell.exe" | "pwsh" | "pwsh.exe"
    ) {
        return false;
    }
    const PS_VERBS: &[&str] = &[
        "get-",
        "set-",
        "new-",
        "remove-",
        "select-",
        "where-",
        "foreach-",
        "invoke-",
        "start-",
        "stop-",
        "test-",
        "write-",
        "out-",
        "convertto-",
        "convertfrom-",
    ];
    PS_VERBS.iter().any(|v| lower.starts_with(v))
}

pub fn decode_console_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.replace("\r\n", "\n"),
        Err(_) => String::from_utf8_lossy(bytes).replace("\r\n", "\n"),
    }
}

pub fn merge_stdout_stderr(stdout: &str, stderr: &str) -> String {
    match (stdout.is_empty(), stderr.is_empty()) {
        (true, true) => String::new(),
        (false, true) => stdout.to_owned(),
        (true, false) => stderr.to_owned(),
        (false, false) => {
            if stdout.ends_with('\n') {
                format!("{stdout}{stderr}")
            } else {
                format!("{stdout}\n{stderr}")
            }
        }
    }
}
