//! `[harness-exec · 组件 1：子进程快原语]` 高速无窗口子进程执行与原生 PATH 定位：Win32 作业对象进程树托管 + 主进程退出后 150ms 孤儿管道快速排空截断 + 异常诊断日志。
//!
//! 架构边界（用户要求 2026-12-23，隶属 `harness-exec` 加速执行器，仅供 Elves Harness 向外调用外部 CLI 使用，与 `fastsh` 及 Agent 工具彻底脱钩）：
//! 1. Windows 下子进程（如 `git`、`wsl`、CLI 版本探测）派生后台孙进程并继承 `stdout`/`stderr` 写句柄时，
//!    即便主命令在数毫秒内退出，常规 `read_to_end` / `wait_with_output` 也会阻塞到外层超时；
//! 2. 本模块并发驱动 `stdin` 写入、`stdout`/`stderr` 分块采集与 `child.wait()`：一旦主子进程已退出，
//!    最多再给予 [`POST_EXIT_PIPE_DRAIN_GRACE`]（默认 150ms）排空缓冲，超时仍未收到 EOF 则主动释放读端句柄立即返回；
//! 3. Windows 下对本机命令自动绑定 `ProcessJob`（`KILL_ON_JOB_CLOSE`）：无论正常返回、超时还是输出超限，仍在运行的子孙进程都一并结束，不留后台残留；
//!    对 WSL 桥接模式（`wsl_bridge_mode = true`，OPT-046）则经 `resolve_wsl_executable()` 去垫片启动且不挂载即时强杀 `ProcessJob`，
//!    在超时、超限或取消时先关闭 `stdin` 等待 `wsl.exe` 自然 EOF 收敛，仅超窗仍未退出时再兜底强杀，避免制造 `DEAD_PARENT` `wslhost.exe` 孤儿；
//! 4. 提供纯 Rust 原生 `PATH` + `PATHEXT` 可执行文件定位 [`which_all_on_path`]（`< 0.05ms`），替代 `~30ms` 的 `where.exe` 子进程；
//! 5. 遇到超时、输出超限、管道 I/O 错误或孤儿管道提前截断时，统一通过 `DiagnosticLogger` 写入脱敏结构化日志。

use std::collections::HashSet;
use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::diagnostic_log::DiagnosticLogger;

/// 主子进程已确认退出后，等待遗留后台孙进程排空/关闭 `stdout` 与 `stderr` 管道的最大宽限期（150ms）。
pub const POST_EXIT_PIPE_DRAIN_GRACE: Duration = Duration::from_millis(150);

/// WSL 桥接模式下超时/取消时先关闭 `stdin` 等待 `wsl.exe` 自然 EOF 退出的宽限期（1.5s，OPT-046）。
pub const WSL_BRIDGE_EOF_GRACE: Duration = Duration::from_millis(1500);

const CHUNK_SIZE: usize = 16 * 1024;
const MAX_VERB_CHARS: usize = 64;
const MAX_ERROR_CHARS: usize = 240;

/// 构造去垫片、无窗口且 `kill_on_drop(false)` 的 WSL Tokio 命令（直接复用 `process::hidden_tokio_wsl_supervised_command`）。
pub fn hidden_wsl_tokio_command() -> tokio::process::Command {
    crate::process::hidden_tokio_wsl_supervised_command()
}

/// 提取脱敏的命令首词（剥离目录前缀与参数值，避免把密钥、Token 或动态路径写入诊断日志）。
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

/// 纯 Rust 在当前进程 `PATH`（Windows 同步展开 `PATHEXT`）中按顺序查找所有匹配的可执行文件。
///
/// 替代 Harness 内部派生 `where.exe` 子进程（从 ~30ms 降至 < 0.05ms，且彻底消除子进程创建开销）。
pub fn which_all_on_path(program: &str) -> Vec<PathBuf> {
    which_all_on_path_with(
        program,
        std::env::var_os("PATH").as_deref(),
        std::env::var_os("PATHEXT").as_deref(),
    )
}

/// 带显式 `PATH` 与 `PATHEXT` 输入的纯 Rust 可执行文件顺序检索（Windows 下大小写不敏感去重）。
pub fn which_all_on_path_with(
    program: &str,
    path_var: Option<&OsStr>,
    pathext_var: Option<&OsStr>,
) -> Vec<PathBuf> {
    let trimmed = program.trim().trim_matches('"');
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Some(paths) = path_var else {
        return Vec::new();
    };

    let has_ext = Path::new(trimmed).extension().is_some();
    let exts: Vec<String> = if cfg!(windows) && !has_ext {
        let raw_ext = pathext_var
            .map(|v| v.to_string_lossy().into_owned())
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_owned());
        let parsed: Vec<String> = raw_ext
            .split(';')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                let lower = s.to_ascii_lowercase();
                if lower.starts_with('.') {
                    lower
                } else {
                    format!(".{lower}")
                }
            })
            .collect();
        if parsed.is_empty() {
            vec![
                ".com".to_owned(),
                ".exe".to_owned(),
                ".bat".to_owned(),
                ".cmd".to_owned(),
            ]
        } else {
            parsed
        }
    } else {
        Vec::new()
    };

    let mut seen = HashSet::new();
    let mut matches = Vec::new();
    for dir in std::env::split_paths(paths) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if exts.is_empty() {
            let candidate = dir.join(trimmed);
            push_executable_candidate(&candidate, &mut seen, &mut matches);
        } else {
            for ext in &exts {
                let candidate = dir.join(format!("{trimmed}{ext}"));
                push_executable_candidate(&candidate, &mut seen, &mut matches);
            }
        }
    }
    matches
}

fn push_executable_candidate(
    candidate: &Path,
    seen: &mut HashSet<String>,
    matches: &mut Vec<PathBuf>,
) {
    let Ok(meta) = std::fs::metadata(candidate) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return;
        }
    }
    let dedup_key = if cfg!(windows) {
        candidate
            .to_string_lossy()
            .replace('/', "\\")
            .to_ascii_lowercase()
    } else {
        candidate.to_string_lossy().into_owned()
    };
    if seen.insert(dedup_key) {
        matches.push(candidate.to_path_buf());
    }
}

/// 高速子进程执行参数配置。
#[derive(Debug, Clone)]
pub struct FastExecOptions {
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
    pub post_exit_drain_grace: Duration,
    /// 为 `true` 时，`stdout` 超过 `max_stdout_bytes` 仅截断并标记 `stdout_truncated = true`（继续排空剩余输出而不报错中断），
    /// 供 `workspace::git` 等允许有界截断预览的 Harness 内部调用复用。
    pub truncate_stdout_on_limit: bool,
    /// 为 `true` 时启用 WSL 桥接安全模式（OPT-046）：不挂载即时强杀 `ProcessJob(true)`，
    /// 在超时、输出超限或异步取消时先关闭 `stdin` 给予 [`WSL_BRIDGE_EOF_GRACE`] 自然退出窗口，避免瞬杀 `wsl.exe` 根桥接句柄。
    pub wsl_bridge_mode: bool,
    pub diagnostic_label: &'static str,
    pub command_verb: String,
    pub logger: Option<DiagnosticLogger>,
}

impl FastExecOptions {
    pub fn new(timeout: Duration, max_stdout_bytes: usize, max_stderr_bytes: usize) -> Self {
        Self {
            timeout,
            max_stdout_bytes,
            max_stderr_bytes,
            post_exit_drain_grace: POST_EXIT_PIPE_DRAIN_GRACE,
            truncate_stdout_on_limit: false,
            wsl_bridge_mode: false,
            diagnostic_label: "fast_exec",
            command_verb: String::new(),
            logger: None,
        }
    }

    pub fn with_truncate_stdout_on_limit(mut self, truncate: bool) -> Self {
        self.truncate_stdout_on_limit = truncate;
        self
    }

    pub fn with_wsl_bridge_mode(mut self, enabled: bool) -> Self {
        self.wsl_bridge_mode = enabled;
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
    pub pipe_drained_early: bool,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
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
) -> Option<crate::windows_integration::ProcessJob> {
    let raw = child.raw_handle()?;
    crate::windows_integration::ProcessJob::attach(raw, true).ok()
}

#[cfg(not(windows))]
fn try_attach_tokio_job(_child: &tokio::process::Child) -> Option<()> {
    None
}

async fn read_pipe_bounded<R>(
    mut reader: R,
    buf: Arc<Mutex<Vec<u8>>>,
    truncated_flag: Arc<AtomicBool>,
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
        if guard.len().saturating_add(n) > max_bytes {
            truncated_flag.store(true, Ordering::Release);
            let remain = max_bytes.saturating_sub(guard.len());
            if remain > 0 {
                guard.extend_from_slice(&chunk[..remain]);
            }
            if enforce_limit {
                return Err(FastExecError::StdoutLimitExceeded { limit: max_bytes });
            }
        } else {
            guard.extend_from_slice(&chunk[..n]);
        }
    }
}

fn take_shared_vec(buf: &Arc<Mutex<Vec<u8>>>) -> Vec<u8> {
    std::mem::take(&mut *buf.lock().unwrap_or_else(|e| e.into_inner()))
}

fn shared_len(buf: &Arc<Mutex<Vec<u8>>>) -> usize {
    buf.lock().unwrap_or_else(|e| e.into_inner()).len()
}

/// 保护 `run_tokio_child_fast` 在取消/超时/超限路径上的子进程回收：
/// - 纯 Windows 本机模式保持原 `ProcessJob(true)` 立即清理整棵进程树；
/// - WSL 桥接模式绝不在取消 `Drop` 或失败瞬间硬杀 `wsl.exe`，而是先中止 `stdin` 写任务发送 EOF，
///   再给予有界自然退出窗口（1.5s），仅超窗仍未退出时再挂 `ProcessJob` + `start_kill` 兜底。
struct FastExecChildGuard {
    child: Option<tokio::process::Child>,
    wsl_bridge_mode: bool,
    #[cfg(windows)]
    job: Option<crate::windows_integration::ProcessJob>,
    write_abort: Option<tokio::task::AbortHandle>,
    stdout_abort: Option<tokio::task::AbortHandle>,
    stderr_abort: Option<tokio::task::AbortHandle>,
}

async fn terminate_wsl_bridge_after_eof_grace(child: &mut tokio::process::Child) {
    if tokio::time::timeout(WSL_BRIDGE_EOF_GRACE, child.wait())
        .await
        .is_ok()
    {
        return;
    }
    #[cfg(windows)]
    let fallback_job = try_attach_tokio_job(child);
    #[cfg(windows)]
    if let Some(ref j) = fallback_job {
        j.terminate();
    }
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_millis(300), child.wait()).await;
    #[cfg(windows)]
    drop(fallback_job);
}

impl FastExecChildGuard {
    fn new(child: tokio::process::Child, wsl_bridge_mode: bool) -> Self {
        #[cfg(windows)]
        let job = if wsl_bridge_mode {
            None
        } else {
            try_attach_tokio_job(&child)
        };
        Self {
            child: Some(child),
            wsl_bridge_mode,
            #[cfg(windows)]
            job,
            write_abort: None,
            stdout_abort: None,
            stderr_abort: None,
        }
    }

    fn set_io_aborts(
        &mut self,
        write_abort: tokio::task::AbortHandle,
        stdout_abort: tokio::task::AbortHandle,
        stderr_abort: tokio::task::AbortHandle,
    ) {
        self.write_abort = Some(write_abort);
        self.stdout_abort = Some(stdout_abort);
        self.stderr_abort = Some(stderr_abort);
    }

    fn child_mut(&mut self) -> &mut tokio::process::Child {
        self.child
            .as_mut()
            .expect("FastExecChildGuard child 仅在收尾时移走")
    }

    fn abort_io_tasks(&mut self) {
        if let Some(h) = self.write_abort.take() {
            h.abort();
        }
        if let Some(h) = self.stdout_abort.take() {
            h.abort();
        }
        if let Some(h) = self.stderr_abort.take() {
            h.abort();
        }
    }

    fn finish_normal(mut self) {
        self.write_abort.take();
        self.stdout_abort.take();
        self.stderr_abort.take();
        self.child.take();
    }

    async fn shutdown_on_failure(mut self) {
        self.abort_io_tasks();
        let Some(mut child) = self.child.take() else {
            return;
        };
        if self.wsl_bridge_mode {
            terminate_wsl_bridge_after_eof_grace(&mut child).await;
            return;
        }
        #[cfg(windows)]
        if let Some(ref j) = self.job {
            j.terminate();
        }
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_millis(300), child.wait()).await;
    }
}

fn spawn_sync_wsl_bridge_drop_cleanup(mut child: tokio::process::Child) {
    let _ = std::thread::Builder::new()
        .name("elves-fast-exec-wsl-drop".to_owned())
        .spawn(move || {
            let deadline = Instant::now() + WSL_BRIDGE_EOF_GRACE;
            while Instant::now() < deadline {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            #[cfg(windows)]
            let fallback_job = try_attach_tokio_job(&child);
            #[cfg(windows)]
            if let Some(ref j) = fallback_job {
                j.terminate();
            }
            let _ = child.start_kill();
            let kill_deadline = Instant::now() + Duration::from_millis(300);
            while Instant::now() < kill_deadline {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            #[cfg(windows)]
            drop(fallback_job);
        });
}

struct FastExecWslDropFallback(Option<tokio::process::Child>);

impl FastExecWslDropFallback {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for FastExecWslDropFallback {
    fn drop(&mut self) {
        if let Some(child) = self.0.take() {
            spawn_sync_wsl_bridge_drop_cleanup(child);
        }
    }
}

impl Drop for FastExecChildGuard {
    fn drop(&mut self) {
        self.abort_io_tasks();
        let Some(mut child) = self.child.take() else {
            return;
        };
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        if !self.wsl_bridge_mode {
            #[cfg(windows)]
            if let Some(ref j) = self.job {
                j.terminate();
            }
            let _ = child.start_kill();
            return;
        }
        // WSL 桥接模式异步取消（如 tokio::select!）：严禁同步瞬杀 wsl.exe 根桥接句柄，
        // 优先经活跃 Tokio Handle 并加 FastExecWslDropFallback 守卫应对 Runtime 关闭期任务销毁。
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let mut fallback = FastExecWslDropFallback(Some(child));
            handle.spawn(async move {
                if let Some(ref mut child) = fallback.0 {
                    terminate_wsl_bridge_after_eof_grace(child).await;
                }
                fallback.disarm();
            });
        } else {
            spawn_sync_wsl_bridge_drop_cleanup(child);
        }
    }
}

/// 并发驱动子进程 `stdin`/`stdout`/`stderr` 的参数配置。
pub struct PipedChildIoSpec {
    pub stdin_payload: Option<Vec<u8>>,
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
    pub enforce_stdout_limit: bool,
    pub drain_grace: Duration,
}

/// 并发驱动子进程 `stdin`/`stdout`/`stderr` 与退出等待失败时附带的已读字节统计。
pub struct PipedChildFailure {
    pub error: FastExecError,
    pub stdout_bytes: usize,
    pub stderr_bytes: usize,
}

/// 公共并发有界管道驱动原语（供 `fast_exec::run_tokio_child_fast` 与 `elves-harness::wsl_python` 共用）：
/// 并发写入 `stdin`、有界采集 `stdout`/`stderr`、监听 `wait_child`，主进程退出后在 `drain_grace` 内排空残留管道。
pub async fn drive_piped_child_io<WaitF, WaitFut>(
    pipes: (
        Option<tokio::process::ChildStdin>,
        Option<tokio::process::ChildStdout>,
        Option<tokio::process::ChildStderr>,
    ),
    spec: PipedChildIoSpec,
    wait_child: WaitF,
) -> Result<FastExecOutput, PipedChildFailure>
where
    WaitF: FnOnce(
        tokio::task::AbortHandle,
        tokio::task::AbortHandle,
        tokio::task::AbortHandle,
    ) -> WaitFut,
    WaitFut: std::future::Future<Output = io::Result<ExitStatus>>,
{
    let (stdin, stdout, stderr) = pipes;
    let PipedChildIoSpec {
        stdin_payload,
        timeout,
        max_stdout_bytes,
        max_stderr_bytes,
        enforce_stdout_limit,
        drain_grace,
    } = spec;
    let stdout_buf = Arc::new(Mutex::new(Vec::new()));
    let stderr_buf = Arc::new(Mutex::new(Vec::new()));
    let stdout_trunc = Arc::new(AtomicBool::new(false));
    let stderr_trunc = Arc::new(AtomicBool::new(false));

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

    let out_clone = Arc::clone(&stdout_buf);
    let out_trunc_clone = Arc::clone(&stdout_trunc);
    let mut stdout_task = tokio::spawn(async move {
        if let Some(reader) = stdout {
            read_pipe_bounded(
                reader,
                out_clone,
                out_trunc_clone,
                max_stdout_bytes,
                enforce_stdout_limit,
            )
            .await?;
        }
        Ok::<(), FastExecError>(())
    });

    let err_clone = Arc::clone(&stderr_buf);
    let err_trunc_clone = Arc::clone(&stderr_trunc);
    let mut stderr_task = tokio::spawn(async move {
        if let Some(reader) = stderr {
            read_pipe_bounded(reader, err_clone, err_trunc_clone, max_stderr_bytes, false).await?;
        }
        Ok::<(), FastExecError>(())
    });

    let wait_fut = wait_child(
        write_task.abort_handle(),
        stdout_task.abort_handle(),
        stderr_task.abort_handle(),
    );

    let exec_result = tokio::time::timeout(timeout, async {
        let mut stdout_done = false;
        let mut stderr_done = false;
        tokio::pin!(wait_fut);
        let status = loop {
            tokio::select! {
                wait_res = &mut wait_fut => {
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
    })
    .await;

    match exec_result {
        Ok(Ok((status, pipe_drained_early))) => Ok(FastExecOutput {
            status,
            stdout: take_shared_vec(&stdout_buf),
            stderr: take_shared_vec(&stderr_buf),
            pipe_drained_early,
            stdout_truncated: stdout_trunc.load(Ordering::Acquire),
            stderr_truncated: stderr_trunc.load(Ordering::Acquire),
        }),
        Ok(Err(error)) => Err(PipedChildFailure {
            error,
            stdout_bytes: shared_len(&stdout_buf),
            stderr_bytes: shared_len(&stderr_buf),
        }),
        Err(_) => Err(PipedChildFailure {
            error: FastExecError::Timeout(timeout),
            stdout_bytes: shared_len(&stdout_buf),
            stderr_bytes: shared_len(&stderr_buf),
        }),
    }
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
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let mut guard = FastExecChildGuard::new(child, options.wsl_bridge_mode);
    let drain_grace = options.post_exit_drain_grace;
    let result = drive_piped_child_io(
        (stdin, stdout, stderr),
        PipedChildIoSpec {
            stdin_payload,
            timeout: options.timeout,
            max_stdout_bytes: options.max_stdout_bytes,
            max_stderr_bytes: options.max_stderr_bytes,
            enforce_stdout_limit: !options.truncate_stdout_on_limit,
            drain_grace,
        },
        |w, o, e| {
            guard.set_io_aborts(w, o, e);
            guard.child_mut().wait()
        },
    )
    .await;

    match result {
        Ok(output) => {
            guard.finish_normal();
            if output.pipe_drained_early {
                options.emit_log(
                    "fast_exec.pipe_drained_early",
                    json!({
                        "label": options.diagnostic_label,
                        "verb": options.command_verb,
                        "exitCode": output.status.code(),
                        "durationMs": started.elapsed().as_millis() as u64,
                        "drainGraceMs": drain_grace.as_millis() as u64,
                        "stdoutBytes": output.stdout.len(),
                        "stderrBytes": output.stderr.len(),
                    }),
                );
            }
            Ok(output)
        }
        Err(failure) => {
            guard.shutdown_on_failure().await;
            let kind = match &failure.error {
                FastExecError::Timeout(_) => "timeout",
                FastExecError::StdoutLimitExceeded { .. } => "stdout_limit_exceeded",
                FastExecError::Io(_) => "io_error",
            };
            let mut detail = json!({
                "label": options.diagnostic_label,
                "verb": options.command_verb,
                "errorKind": kind,
                "durationMs": started.elapsed().as_millis() as u64,
                "stdoutBytes": failure.stdout_bytes,
                "stderrBytes": failure.stderr_bytes,
            });
            if let Some(map) = detail.as_object_mut() {
                if matches!(failure.error, FastExecError::Timeout(_)) {
                    map.insert(
                        "timeoutMs".into(),
                        json!(options.timeout.as_millis() as u64),
                    );
                } else {
                    map.insert(
                        "error".into(),
                        json!(truncate_diag_str(&failure.error.to_string())),
                    );
                }
            }
            options.emit_log("fast_exec.error", detail);
            Err(failure.error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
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

    #[test]
    fn which_all_on_path_resolves_in_order_and_deduplicates_without_subprocesses() {
        let dir1 = tempfile::tempdir().unwrap();
        let dir2 = tempfile::tempdir().unwrap();
        let (name1, name2) = if cfg!(windows) {
            ("codex.cmd", "codex.exe")
        } else {
            ("codex", "codex")
        };
        let p1 = dir1.path().join(name1);
        let p2 = dir2.path().join(name2);
        std::fs::write(&p1, b"stub1").unwrap();
        std::fs::write(&p2, b"stub2").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p1, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::set_permissions(&p2, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let joined = std::env::join_paths([dir1.path(), dir2.path(), dir1.path()]).unwrap();
        let pathext = OsString::from(".COM;.EXE;.BAT;.CMD");
        let found = which_all_on_path_with("codex", Some(&joined), Some(&pathext));
        assert_eq!(found, vec![p1, p2]);
        assert!(
            which_all_on_path_with("nonexistent_tool_xyz", Some(&joined), Some(&pathext))
                .is_empty()
        );
    }

    #[tokio::test]
    async fn fast_exec_captures_normal_output_truncation_and_records_errors_to_logger() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("diag.log");
        let logger = DiagnosticLogger::with_path(log_path.clone());

        let mut cmd = if cfg!(windows) {
            let mut c = crate::process::hidden_tokio_command("cmd.exe");
            c.args(["/d", "/s", "/c", "echo fast-ok-1234567890"]);
            c
        } else {
            let mut c = crate::process::hidden_tokio_command("sh");
            c.args(["-c", "echo fast-ok-1234567890"]);
            c
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = cmd.spawn().unwrap();
        let out = run_tokio_child_fast(
            child,
            None,
            FastExecOptions::new(Duration::from_secs(5), 7, 4096)
                .with_truncate_stdout_on_limit(true)
                .with_diagnostic_context("test.trunc", "echo fast-ok")
                .with_logger(logger.clone()),
        )
        .await
        .unwrap();
        assert!(out.status.success());
        assert!(!out.pipe_drained_early);
        assert!(out.stdout_truncated);
        assert_eq!(out.stdout.len(), 7);
        assert_eq!(&out.stdout, b"fast-ok");

        // 验证超限报错并写入结构化日志（且不泄漏秘密参数）
        let mut big_cmd = if cfg!(windows) {
            let mut c = crate::process::hidden_tokio_command("cmd.exe");
            c.args([
                "/d",
                "/s",
                "/c",
                "for /L %i in (1,1,40) do @echo 0123456789abcdef",
            ]);
            c
        } else {
            let mut c = crate::process::hidden_tokio_command("sh");
            c.args(["-c", "head -c 2048 /dev/zero | tr '\\0' 'x'"]);
            c
        };
        big_cmd
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let big_child = big_cmd.spawn().unwrap();
        let err = run_tokio_child_fast(
            big_child,
            None,
            FastExecOptions::new(Duration::from_secs(5), 128, 4096)
                .with_diagnostic_context("test.big", "secret_cmd --api-key=NEVER_LOG_ME")
                .with_logger(logger),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, FastExecError::StdoutLimitExceeded { .. }));

        let log_content = std::fs::read_to_string(&log_path).unwrap();
        assert!(log_content.contains("fast_exec.error"));
        assert!(log_content.contains("stdout_limit_exceeded"));
        assert!(!log_content.contains("NEVER_LOG_ME"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn fast_exec_drains_orphan_background_grandchild_within_grace_window() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("orphan.log");
        let logger = DiagnosticLogger::with_path(log_path.clone());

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

    #[test]
    fn hidden_wsl_tokio_command_uses_resolved_wsl_executable() {
        let cmd = hidden_wsl_tokio_command();
        assert_eq!(
            cmd.as_std().get_program(),
            crate::process::resolve_wsl_executable().as_os_str()
        );
    }

    #[tokio::test]
    async fn wsl_bridge_mode_gives_child_graceful_eof_window_on_cancel_without_instant_kill() {
        let python = ["python3", "python"]
            .into_iter()
            .find(|candidate| {
                crate::process::hidden_command(candidate)
                    .args(["-c", "import sys; raise SystemExit(0)"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
            })
            .expect("测试环境需存在本机 python");

        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("eof_graceful.txt");
        let marker_str = marker.to_string_lossy().into_owned();
        let script = r#"import pathlib, sys, time
path = pathlib.Path(sys.argv[1])
sys.stdin.read()
time.sleep(0.08)
path.write_text("graceful-eof", encoding="utf-8")
"#;

        // 1) select! 取消路径：WSL 桥接模式不挂即时强杀 ProcessJob，先关 stdin 释放 EOF 让子进程完成收尾。
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-u", "-c", script, &marker_str])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let child = cmd.spawn().unwrap();
        let pid = child.id().expect("child pid");
        let run_fut = run_tokio_child_fast(
            child,
            None,
            FastExecOptions::new(Duration::from_secs(10), 4096, 4096)
                .with_wsl_bridge_mode(true)
                .with_diagnostic_context("test.wsl_bridge_cancel", "python"),
        );
        tokio::select! {
            _ = run_fut => panic!("不应先完成"),
            _ = tokio::time::sleep(Duration::from_millis(60)) => {}
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline
            && (!marker.is_file() || crate::process::process_id_is_running(pid))
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(
            std::fs::read_to_string(&marker).unwrap_or_default(),
            "graceful-eof",
            "WSL 桥接模式在异步取消时不得瞬杀子进程，必须允许其接收 stdin EOF 优雅收尾"
        );
        assert!(
            !crate::process::process_id_is_running(pid),
            "优雅收尾后子进程应已彻底退出"
        );
    }
}
