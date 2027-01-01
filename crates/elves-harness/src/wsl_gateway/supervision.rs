//! `SupervisedWslChild` 4 阶段有界优雅关闭、取消安全防 panic `Drop` 守卫与 Linux `POLLHUP` 2s 自杀看门狗。
//!
//! 优雅回收时序契约（OPT-046）：
//! - Stage 1（`1.5s`）：发协议停机帧（若有）后立即关闭 `stdin` 等待子进程自然 EOF 退出（常态 ~26ms）；
//! - Stage 2（`1.5s`）：若目标 WSL 发行版仍处于 `Running`，在 Linux 内按 `/proc/*/environ` 精确匹配
//!   `ELVES_WSL_TOKEN` 发 POSIX `TERM` 并等待桥接进程退出；
//! - Stage 3（`0.5s`）：同法按 `ELVES_WSL_TOKEN` 发 POSIX `KILL` 并等待退出；
//! - Stage 4（兜底）：仅前 3 阶段均未退出时挂 Windows `ProcessJob(true)` + `start_kill()` + `wait()`
//!   并计入 `stage4_forced_kills`（常态下必须恒为 `0`）。

use std::ffi::OsString;
use std::io;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::Semaphore;

use super::wake_policy::{check_wsl_wake, is_wsl_running, is_wsl_running_sync};
use super::{
    WakePolicy, WslStoppedError, WslTarget, hidden_tokio_wsl_supervised_command,
    record_stage1_eof_exit, record_stage2_term_exit, record_stage3_kill_exit,
    record_stage4_forced_kill, resolve_wsl_executable,
};

/// 注入到受管 WSL 子进程环境的唯一进程树追踪令牌名（`claude_sdk/host.py::start_host` 派生独立守护进程时必须剥离）。
pub(crate) const WSL_TOKEN_ENV: &str = "ELVES_WSL_TOKEN";

const STAGE1_EOF_TIMEOUT: Duration = Duration::from_millis(1500);
const STAGE2_TERM_TIMEOUT: Duration = Duration::from_millis(1500);
const STAGE3_KILL_TIMEOUT: Duration = Duration::from_millis(500);
const STAGE4_WAIT_TIMEOUT: Duration = Duration::from_millis(1000);
const SHUTDOWN_FRAME_WRITE_TIMEOUT: Duration = Duration::from_millis(200);
const DROP_CLEANUP_MAX_CONCURRENCY: usize = 16;

/// Linux 单信号精准清理脚本（POSIX `/bin/sh -c`）：
/// `$1` 环境变量名，`$2` 唯一令牌，`$3` POSIX 信号名（`TERM` 或 `KILL`，绝不写 `SIGTERM` 以兼容 dash）。
/// 用 `env -u "$_k"` 防止 `grep` 进程自身命中 `/proc/*/environ`。
const WSL_SINGLE_SIGNAL_SCRIPT: &str = concat!(
    r#"_k="$1"; _v="$2"; _sig="$3"; _gf=-Fla; printf x | grep -Fla x >/dev/null 2>&1 || _gf=-Fl; "#,
    r#"for _f in $(env -u "$_k" grep "$_gf" "$_k=$_v" /proc/[0-9]*/environ 2>/dev/null); do "#,
    r#"_q="${_f#/proc/}"; _q="${_q%/environ}"; [ "$_q" = "$$" ] || [ "$_q" = "$PPID" ] && continue; "#,
    r#"read -r _st < "/proc/$_q/stat" 2>/dev/null || continue; set -- ${_st##*) }; case "$1" in Z|X) continue;; esac; "#,
    r#"[ "$3" = "$_q" ] && kill -s "$_sig" -- -"$_q" 2>/dev/null || true; "#,
    r#"kill -s "$_sig" "$_q" 2>/dev/null || true; "#,
    r#"done"#
);

/// 生成 Linux Python 父管道 `POLLHUP|POLLERR` 满 `2.0s` 自毁进程组看门狗片段。
/// - 持续型 worker 监听 fd `0`（`POLLHUP | POLLERR | POLLNVAL`，不消耗 stdin 字节且兼容 `sys.stdin` 替换）；
/// - 一次性脚本监听 fd `1`（`POLLERR | POLLNVAL`，避免父进程正常写完关闭 stdin 时误杀）。
fn build_python_watchdog_snippet(watch_fd: u8, poll_mask_expr: &str) -> String {
    format!(
        r#"def __elves_start_parent_watchdog():
    import os, select, signal, threading, time
    if not hasattr(select, "poll"):
        return
    try:
        os.setpgrp()
    except Exception:
        pass
    def _watch():
        try:
            poller = select.poll()
            poller.register({watch_fd}, 0)
            lost_since = None
            mask = {poll_mask_expr}
            while True:
                events = poller.poll(200)
                rev = events[0][1] if events else 0
                if rev & mask:
                    now = time.monotonic()
                    if lost_since is None:
                        lost_since = now
                    elif now - lost_since >= 2.0:
                        pgid = None
                        try:
                            pgid = os.getpgrp()
                        except Exception:
                            pass
                        for sig, wait_s in ((signal.SIGTERM, 0.4), (signal.SIGKILL, 0.0)):
                            try:
                                if pgid and pgid == os.getpid():
                                    os.killpg(pgid, sig)
                                else:
                                    os.kill(os.getpid(), sig)
                            except Exception:
                                pass
                            if wait_s > 0:
                                time.sleep(wait_s)
                        os._exit(1)
                    time.sleep(0.05)
                else:
                    lost_since = None
        except Exception:
            pass
    threading.Thread(target=_watch, name="elves-parent-watchdog", daemon=True).start()
__elves_start_parent_watchdog()
"#
    )
}

fn drop_cleanup_semaphore() -> &'static Arc<Semaphore> {
    static SEM: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEM.get_or_init(|| Arc::new(Semaphore::new(DROP_CLEANUP_MAX_CONCURRENCY)))
}

/// 生成唯一的 `ELVES_WSL_TOKEN` 追踪令牌（纯 ASCII，不含 Shell 元字符）。
pub(crate) fn next_wsl_token() -> String {
    format!("elves-wsl-{}", uuid::Uuid::new_v4().simple())
}

/// 向 `wsl.exe` 命令注入 `ELVES_WSL_TOKEN` 并追加进 `WSLENV`，确保令牌被 Windows WSL 桥接透传至 Linux `/proc/*/environ`。
pub(crate) fn inject_wsl_token_env(command: &mut Command, token: &str) {
    command.env(WSL_TOKEN_ENV, token);
    let existing = std::env::var_os("WSLENV").unwrap_or_default();
    let existing_str = existing.to_string_lossy();
    let already_present = existing_str
        .split(':')
        .any(|entry| entry.split('/').next() == Some(WSL_TOKEN_ENV));
    let merged = if existing_str.is_empty() {
        OsString::from(WSL_TOKEN_ENV)
    } else if already_present {
        existing
    } else {
        let mut combined = existing;
        combined.push(":");
        combined.push(WSL_TOKEN_ENV);
        combined
    };
    command.env("WSLENV", merged);
}

fn inject_python_watchdog(script_source: &str, snippet: &str) -> String {
    if script_source.contains("__elves_start_parent_watchdog") {
        return script_source.to_owned();
    }
    // 将看门狗插入到 shebang、编码注释与 `from __future__ import ...` 之后，避免 Python SyntaxError。
    let mut insert_offset = 0usize;
    let mut pos = 0usize;
    for line in script_source.split_inclusive('\n') {
        let trimmed = line.trim();
        let is_preamble = trimmed.is_empty()
            || trimmed.starts_with('#')
            || trimmed.starts_with("from __future__ import ");
        if is_preamble {
            pos += line.len();
            insert_offset = pos;
        } else {
            break;
        }
    }
    let mut out = String::with_capacity(script_source.len() + snippet.len() + 2);
    out.push_str(&script_source[..insert_offset]);
    out.push_str(snippet);
    if !snippet.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(&script_source[insert_offset..]);
    out
}

/// 为持续型 Linux Python 脚本注入 `POLLHUP|POLLERR` 满 `2.0s` 自毁进程组看门狗。
pub(crate) fn wrap_linux_script_with_parent_watchdog(script_source: &str) -> String {
    let snippet =
        build_python_watchdog_snippet(0, "select.POLLHUP | select.POLLERR | select.POLLNVAL");
    inject_python_watchdog(script_source, &snippet)
}

/// 为一次性 Linux Python 脚本注入 `stdout` `POLLERR|POLLNVAL` 满 `2.0s` 自毁看门狗。
pub(crate) fn wrap_linux_oneshot_script_with_parent_watchdog(script_source: &str) -> String {
    let snippet = build_python_watchdog_snippet(1, "select.POLLERR | select.POLLNVAL");
    inject_python_watchdog(script_source, &snippet)
}

fn spawn_output_pipe_readers(
    stdout_pipe: Option<ChildStdout>,
    stderr_pipe: Option<ChildStderr>,
) -> (
    tokio::task::JoinHandle<Vec<u8>>,
    tokio::task::JoinHandle<Vec<u8>>,
) {
    let out_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut reader) = stdout_pipe {
            let _ = tokio::io::AsyncReadExt::read_to_end(&mut reader, &mut buf).await;
        }
        buf
    });
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut reader) = stderr_pipe {
            let _ = tokio::io::AsyncReadExt::read_to_end(&mut reader, &mut buf).await;
        }
        buf
    });
    (out_task, err_task)
}

async fn collect_piped_wait_output<WaitFut>(
    stdout_pipe: Option<ChildStdout>,
    stderr_pipe: Option<ChildStderr>,
    timeout: Duration,
    wait_fut: WaitFut,
) -> io::Result<Option<std::process::Output>>
where
    WaitFut: std::future::Future<Output = io::Result<std::process::ExitStatus>>,
{
    let (out_task, err_task) = spawn_output_pipe_readers(stdout_pipe, stderr_pipe);
    match tokio::time::timeout(timeout, wait_fut).await {
        Ok(Ok(status)) => Ok(Some(std::process::Output {
            status,
            stdout: out_task.await.unwrap_or_default(),
            stderr: err_task.await.unwrap_or_default(),
        })),
        Ok(Err(err)) => {
            out_task.abort();
            err_task.abort();
            Err(err)
        }
        Err(_) => {
            out_task.abort();
            err_task.abort();
            Ok(None)
        }
    }
}

/// 无发行版目标短探测（如 `wsl.exe --list --running --quiet`）的有界输出收集：
/// 不调用 `is_wsl_running`，避免与 `running_wsl_distributions` 构成异步递归环。
pub(crate) async fn wait_untargeted_child_output(
    mut child: Child,
    timeout: Duration,
) -> io::Result<Option<std::process::Output>> {
    drop(child.stdin.take());
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let result = collect_piped_wait_output(stdout_pipe, stderr_pipe, timeout, child.wait()).await;
    if !matches!(result, Ok(Some(_))) {
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
    }
    result
}

/// 有界等待无 `stdin` 短查询受管 WSL 子进程收集 `stdout`/`stderr`；超时或失败时执行 4 阶段优雅收尾。
pub(crate) async fn wait_supervised_output(
    mut supervised: SupervisedWslChild,
    timeout: Duration,
) -> io::Result<Option<std::process::Output>> {
    drop(supervised.take_stdin());
    let stdout_pipe = supervised.take_stdout();
    let stderr_pipe = supervised.take_stderr();
    let result =
        collect_piped_wait_output(stdout_pipe, stderr_pipe, timeout, supervised.wait()).await;
    if !matches!(result, Ok(Some(_))) {
        let _ = supervised.graceful_shutdown().await;
    }
    result
}

/// 受管 WSL 启动失败分类。
#[derive(Debug, thiserror::Error)]
pub(crate) enum SupervisedSpawnError {
    #[error("{0}")]
    Stopped(#[from] WslStoppedError),
    #[error("启动受管 WSL 子进程失败：{0}")]
    Io(#[from] io::Error),
}

/// 4 阶段优雅关闭实际命中的收敛阶段。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ShutdownStage {
    AlreadyExited,
    Stage1Eof,
    Stage2Term,
    Stage3Kill,
    Stage4ForcedKill,
}

/// 4 阶段有界优雅关闭与取消安全 Drop 托管的 WSL 子进程句柄。
pub(crate) struct SupervisedWslChild {
    target: Option<WslTarget>,
    token: String,
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    stderr: Option<ChildStderr>,
    shutdown_frame: Option<Vec<u8>>,
    disarmed: bool,
}

impl SupervisedWslChild {
    /// 经 `WakePolicy` 准入检查、去垫片 `hidden_tokio_wsl_supervised_command()` 与 `ELVES_WSL_TOKEN`
    /// 注入启动受管 WSL 子进程。
    pub(crate) async fn spawn_wsl<F>(
        target: WslTarget,
        policy: WakePolicy,
        configure: F,
    ) -> Result<Self, SupervisedSpawnError>
    where
        F: FnOnce(&mut Command),
    {
        check_wsl_wake(&target.distro_lower, policy).await?;
        let token = next_wsl_token();
        let mut command = hidden_tokio_wsl_supervised_command();
        command.args(["--distribution", &target.distro_lower]);
        if let Some(ref user) = target.user {
            command.args(["--user", user]);
        }
        inject_wsl_token_env(&mut command, &token);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure(&mut command);
        // 纵深防御：防止调用方回调误设 kill_on_drop(true) 架空 4 阶段优雅关闭。
        command.kill_on_drop(false);
        let child = command.spawn()?;
        if matches!(policy, WakePolicy::AllowWake(_)) {
            super::wake_policy::invalidate_running_wsl_cache();
        }
        Ok(Self::from_spawned(child, Some(target), token))
    }

    /// 接管一个已按 `kill_on_drop(false)` 启动的子进程句柄（供自定义命令构造与本机测试复用）。
    pub(crate) fn from_spawned(mut child: Child, target: Option<WslTarget>, token: String) -> Self {
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        Self {
            target,
            token,
            child: Some(child),
            stdin,
            stdout,
            stderr,
            shutdown_frame: None,
            disarmed: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn id(&self) -> Option<u32> {
        self.child.as_ref().and_then(Child::id)
    }

    pub(crate) fn stdin_mut(&mut self) -> Option<&mut ChildStdin> {
        self.stdin.as_mut()
    }

    pub(crate) fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.stdin.take()
    }

    pub(crate) fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.stdout.take()
    }

    pub(crate) fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.stderr.take()
    }

    pub(crate) fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
        let Some(child) = self.child.as_mut() else {
            return Ok(None);
        };
        let status = child.try_wait()?;
        if status.is_some() {
            self.disarmed = true;
        }
        Ok(status)
    }

    /// 等待子进程自然退出并返回退出状态（不触发强杀；若子进程已正常退出则撤防 Drop）。
    pub(crate) async fn wait(&mut self) -> io::Result<std::process::ExitStatus> {
        let child = self
            .child
            .as_mut()
            .ok_or_else(|| io::Error::other("SupervisedWslChild 内部子进程句柄已被移走"))?;
        let status = child.wait().await?;
        self.disarmed = true;
        Ok(status)
    }

    /// 显式执行完整的 4 阶段有界优雅关闭，完成后撤防 `Drop`。
    /// 经 `Box::pin` 堆化退出状态机，避免在大型上层 `async fn` 栈帧中按值膨胀。
    pub(crate) async fn graceful_shutdown(mut self) -> ShutdownStage {
        self.disarmed = true;
        // 入口立即释放未消费的 stdout/stderr 管道读端，防止远端退出前刷日志填满管道缓冲区阻塞 Stage 1 EOF。
        drop(self.stdout.take());
        drop(self.stderr.take());
        let Some(mut child) = self.child.take() else {
            return ShutdownStage::AlreadyExited;
        };
        let stdin = self.stdin.take();
        let shutdown_frame = self.shutdown_frame.take();
        let target = self.target.take();
        let token = std::mem::take(&mut self.token);
        Box::pin(async move {
            run_four_stage_shutdown_async(
                &mut child,
                stdin,
                shutdown_frame,
                target.as_ref(),
                &token,
                false,
            )
            .await
        })
        .await
    }
}

/// 包裹 `handle.spawn` 后台 4 阶段回收任务的 Drop 兜底守卫：
/// Tokio Runtime 关闭期 `Handle::try_current()` 仍可能返回 `Ok`，但 `handle.spawn` 会被已关闭的
/// `OwnedTasks` 立即同步销毁（一次也不 poll），或在首个 `.await` 被中止。
/// 本守卫在未完成回收即被销毁时自动起独立 OS 线程跑同步 4 阶段收尾，杜绝关闭期孤儿泄漏。
struct SpawnedShutdownFallbackGuard {
    child: Option<Child>,
    target: Option<WslTarget>,
    token: String,
}

impl SpawnedShutdownFallbackGuard {
    fn spawn_sync_cleanup(child: Child, target: Option<WslTarget>, token: String) {
        let _ = std::thread::Builder::new()
            .name("elves-wsl-drop-cleanup".to_owned())
            .spawn(move || {
                let _ = run_four_stage_shutdown_sync(child, target, token);
            });
    }
}

impl SpawnedShutdownFallbackGuard {
    fn disarm(&mut self) {
        self.child = None;
    }
}

impl Drop for SpawnedShutdownFallbackGuard {
    fn drop(&mut self) {
        if let Some(child) = self.child.take() {
            Self::spawn_sync_cleanup(child, self.target.take(), std::mem::take(&mut self.token));
        }
    }
}

impl Drop for SupervisedWslChild {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        drop(self.stdout.take());
        drop(self.stderr.take());
        let Some(mut child) = self.child.take() else {
            drop(self.stdin.take());
            return;
        };
        // 在关闭 stdin 之前先检测是否早已退出，避免将本次关闭 stdin 触发的 Stage 1 EOF 退出误判为 AlreadyExited。
        if matches!(child.try_wait(), Ok(Some(_))) {
            drop(self.stdin.take());
            return;
        }
        // 关闭 stdin（若有），确保 Linux 端立刻看到 EOF / POLLHUP。
        drop(self.stdin.take());
        let target = self.target.take();
        let token = std::mem::take(&mut self.token);
        // 严禁直接调 tokio::spawn：在 Runtime 关闭期或非 Tokio 线程中会 panic!
        // 优先经 Handle::try_current() 异步有界回收（并发信号量上限 16），并加 SpawnedShutdownFallbackGuard
        // 兜底应对 Runtime 关闭期 `OwnedTasks` 丢弃未执行任务；无活跃 Runtime 时直接独立线程同步收尾。
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let sem = Arc::clone(drop_cleanup_semaphore());
            let mut fallback = SpawnedShutdownFallbackGuard {
                child: Some(child),
                target,
                token,
            };
            handle.spawn(async move {
                let _permit = sem.acquire_owned().await;
                // 严禁在 .await 完成前提前 take() 撤防：若 Runtime 在 Stage 1/2/3 .await 挂起期被关闭 abort，
                // 必须由 SpawnedShutdownFallbackGuard::drop 接管 child 至独立 OS 线程跑完同步 4 阶段收尾。
                if let Some(ref mut child) = fallback.child {
                    let _ = run_four_stage_shutdown_async(
                        child,
                        None,
                        None,
                        fallback.target.as_ref(),
                        &fallback.token,
                        true,
                    )
                    .await;
                }
                fallback.disarm();
            });
        } else {
            SpawnedShutdownFallbackGuard::spawn_sync_cleanup(child, target, token);
        }
    }
}

fn build_linux_signal_args<'a>(
    target: &'a WslTarget,
    token: &'a str,
    signal: &'a str,
) -> Option<Vec<&'a str>> {
    if !cfg!(windows)
        || target.distro_lower.is_empty()
        || !elves_core::is_ascii_token(token, 128, false, b"-_.")
        || !matches!(signal, "TERM" | "KILL")
    {
        return None;
    }
    let mut args = vec!["--distribution", target.distro_lower.as_str()];
    if let Some(ref user) = target.user {
        args.extend(["--user", user.as_str()]);
    }
    args.extend([
        "--cd",
        "~",
        "--exec",
        "/bin/sh",
        "-c",
        WSL_SINGLE_SIGNAL_SCRIPT,
        "--",
        WSL_TOKEN_ENV,
        token,
        signal,
    ]);
    Some(args)
}

async fn send_linux_signal_async(target: &WslTarget, token: &str, signal: &str, budget: Duration) {
    let Some(args) = build_linux_signal_args(target, token, signal) else {
        return;
    };
    let mut cmd = hidden_tokio_wsl_supervised_command();
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let Ok(mut helper) = cmd.spawn() else {
        return;
    };
    if tokio::time::timeout(budget, helper.wait()).await.is_err() {
        let _ = helper.start_kill();
        let _ = tokio::time::timeout(Duration::from_millis(300), helper.wait()).await;
    }
}

fn send_linux_signal_sync(target: &WslTarget, token: &str, signal: &str, budget: Duration) {
    let Some(args) = build_linux_signal_args(target, token, signal) else {
        return;
    };
    let mut cmd = elves_core::process::hidden_command(resolve_wsl_executable());
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(mut helper) = cmd.spawn() {
        let _ = elves_core::process::wait_child_with_timeout(
            &mut helper,
            budget,
            Duration::from_millis(20),
            true,
            |_| {},
        );
    }
}

async fn run_four_stage_shutdown_async(
    child: &mut Child,
    mut stdin: Option<ChildStdin>,
    shutdown_frame: Option<Vec<u8>>,
    target: Option<&WslTarget>,
    token: &str,
    eof_already_sent: bool,
) -> ShutdownStage {
    if !eof_already_sent && matches!(child.try_wait(), Ok(Some(_))) {
        drop(stdin);
        return ShutdownStage::AlreadyExited;
    }

    // Stage 1（1.5s）：发协议停机帧（若有）后立即关闭 stdin 等自然 EOF 退出。
    if let Some(mut writer) = stdin.take() {
        if let Some(frame) = shutdown_frame
            && !frame.is_empty()
        {
            let _ = tokio::time::timeout(SHUTDOWN_FRAME_WRITE_TIMEOUT, async {
                let _ = writer.write_all(&frame).await;
                let _ = writer.flush().await;
            })
            .await;
        }
        drop(writer);
    }
    if tokio::time::timeout(STAGE1_EOF_TIMEOUT, child.wait())
        .await
        .is_ok()
    {
        record_stage1_eof_exit();
        return ShutdownStage::Stage1Eof;
    }

    // Stage 2（1.5s）：若发行版仍在运行，在 Linux 内按 ELVES_WSL_TOKEN 精确发 TERM 并等退出。
    if let Some(target) = target
        && cfg!(windows)
        && !token.is_empty()
        && is_wsl_running(&target.distro_lower).await
    {
        let stage2_deadline = Instant::now() + STAGE2_TERM_TIMEOUT;
        send_linux_signal_async(target, token, "TERM", STAGE2_TERM_TIMEOUT).await;
        let remain = stage2_deadline.saturating_duration_since(Instant::now());
        let wait_window = remain.max(Duration::from_millis(250));
        if tokio::time::timeout(wait_window, child.wait())
            .await
            .is_ok()
        {
            record_stage2_term_exit();
            return ShutdownStage::Stage2Term;
        }

        // Stage 3（0.5s）：仍未退出时发 KILL 并等退出。
        if is_wsl_running(&target.distro_lower).await {
            let stage3_deadline = Instant::now() + STAGE3_KILL_TIMEOUT;
            send_linux_signal_async(target, token, "KILL", STAGE3_KILL_TIMEOUT).await;
            let remain = stage3_deadline.saturating_duration_since(Instant::now());
            let wait_window = remain.max(Duration::from_millis(200));
            if tokio::time::timeout(wait_window, child.wait())
                .await
                .is_ok()
            {
                record_stage3_kill_exit();
                return ShutdownStage::Stage3Kill;
            }
        }
    }

    // Stage 4（最终兜底）：挂 Windows ProcessJob(true) + start_kill() + wait()，记 stage4_forced_kills。
    force_kill_stage4_async(child, target, token).await;
    ShutdownStage::Stage4ForcedKill
}

fn run_four_stage_shutdown_sync(
    mut child: Child,
    target: Option<WslTarget>,
    token: String,
) -> ShutdownStage {
    let poll_until = |child: &mut Child, timeout: Duration| -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    };

    if poll_until(&mut child, STAGE1_EOF_TIMEOUT) {
        record_stage1_eof_exit();
        return ShutdownStage::Stage1Eof;
    }

    if let Some(ref target) = target
        && cfg!(windows)
        && !token.is_empty()
        && is_wsl_running_sync(&target.distro_lower)
    {
        send_linux_signal_sync(target, &token, "TERM", STAGE2_TERM_TIMEOUT);
        if poll_until(&mut child, Duration::from_millis(400)) {
            record_stage2_term_exit();
            return ShutdownStage::Stage2Term;
        }
        if is_wsl_running_sync(&target.distro_lower) {
            send_linux_signal_sync(target, &token, "KILL", STAGE3_KILL_TIMEOUT);
            if poll_until(&mut child, STAGE3_KILL_TIMEOUT) {
                record_stage3_kill_exit();
                return ShutdownStage::Stage3Kill;
            }
        }
    }

    force_kill_stage4_sync(&mut child, target.as_ref(), &token);
    ShutdownStage::Stage4ForcedKill
}

#[cfg(windows)]
fn begin_stage4_forced_kill(
    child: &mut Child,
) -> Option<elves_core::windows_integration::ProcessJob> {
    let job = child
        .raw_handle()
        .and_then(|raw| elves_core::windows_integration::ProcessJob::attach(raw, true).ok());
    if let Some(ref j) = job {
        j.terminate();
    }
    let _ = child.start_kill();
    job
}

#[cfg(not(windows))]
fn begin_stage4_forced_kill(child: &mut Child) {
    let _ = child.start_kill();
}

fn log_stage4_forced_kill(target: Option<&WslTarget>, token: &str) {
    record_stage4_forced_kill();
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "wsl_gateway.stage4_forced_kill",
        json!({
            "distro": target.map(|t| t.distro_lower.as_str()).unwrap_or(""),
            "token": token,
        }),
    );
}

async fn force_kill_stage4_async(child: &mut Child, target: Option<&WslTarget>, token: &str) {
    let _job = begin_stage4_forced_kill(child);
    let _ = tokio::time::timeout(STAGE4_WAIT_TIMEOUT, child.wait()).await;
    drop(_job);
    log_stage4_forced_kill(target, token);
}

fn force_kill_stage4_sync(child: &mut Child, target: Option<&WslTarget>, token: &str) {
    let _job = begin_stage4_forced_kill(child);
    let deadline = Instant::now() + STAGE4_WAIT_TIMEOUT;
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    drop(_job);
    log_stage4_forced_kill(target, token);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wsl_gateway::metrics_snapshot;

    fn find_local_python3() -> &'static str {
        for candidate in ["python3", "python"] {
            let ok = elves_core::process::hidden_command(candidate)
                .args([
                    "-c",
                    "import sys; raise SystemExit(0 if sys.version_info >= (3, 7) else 1)",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if ok {
                return candidate;
            }
        }
        panic!("测试环境必须存在可用的本机 python3/python");
    }

    fn spawn_eof_waiting_python(python: &str) -> SupervisedWslChild {
        let mut cmd = elves_core::process::hidden_tokio_command(python);
        cmd.args(["-u", "-c", "import sys; sys.stdin.read()"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(false);
        let child = cmd.spawn().expect("spawn python eof waiter");
        SupervisedWslChild::from_spawned(child, None, next_wsl_token())
    }

    #[tokio::test]
    async fn graceful_shutdown_exits_in_stage1_eof_without_stage4() {
        let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().lock().await;
        let python = find_local_python3();
        let before = metrics_snapshot();
        let supervised = spawn_eof_waiting_python(python);
        let started = Instant::now();
        let stage = supervised.graceful_shutdown().await;
        let elapsed = started.elapsed();
        assert_eq!(stage, ShutdownStage::Stage1Eof);
        assert!(
            elapsed < Duration::from_secs(1),
            "常态 EOF 退出应快速完成，实耗 {elapsed:?}"
        );
        let after = metrics_snapshot();
        assert!(after.stage1_eof_exits >= before.stage1_eof_exits + 1);
        assert_eq!(after.stage4_forced_kills, before.stage4_forced_kills);
    }

    #[tokio::test]
    async fn select_cancellation_drop_cleans_up_without_panic_or_stage4() {
        let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().lock().await;
        let python = find_local_python3();
        let before = metrics_snapshot();
        let supervised = spawn_eof_waiting_python(python);
        let pid = supervised.id().expect("child pid");
        let cancelled = async move {
            let _held = supervised;
            tokio::time::sleep(Duration::from_secs(30)).await;
        };
        tokio::select! {
            _ = cancelled => panic!("不应先完成"),
            _ = tokio::time::sleep(Duration::from_millis(30)) => {}
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline
            && (elves_core::process::process_id_is_running(pid)
                || metrics_snapshot().stage1_eof_exits < before.stage1_eof_exits + 1)
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            !elves_core::process::process_id_is_running(pid),
            "select! 取消 Drop 后子进程必须在 2s 内被 Stage 1 回收"
        );
        let after = metrics_snapshot();
        assert!(after.stage1_eof_exits >= before.stage1_eof_exits + 1);
        assert_eq!(after.stage4_forced_kills, before.stage4_forced_kills);
    }

    #[test]
    fn drop_outside_tokio_runtime_does_not_panic_and_reclaims_child() {
        let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().blocking_lock();
        let python = find_local_python3();
        let before = metrics_snapshot();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build temp runtime");
        let supervised = rt.block_on(async { spawn_eof_waiting_python(python) });
        let pid = supervised.id().expect("child pid");
        // 先彻底销毁 Tokio Runtime，再在纯 std 线程中同步 Drop，验证绝不 panic 且走 std::thread 回退清理。
        drop(rt);
        drop(supervised);
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline
            && (elves_core::process::process_id_is_running(pid)
                || metrics_snapshot().stage1_eof_exits < before.stage1_eof_exits + 1)
        {
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(
            !elves_core::process::process_id_is_running(pid),
            "无 Tokio Runtime 的同步 Drop 必须通过后台线程完成子进程回收"
        );
        let after = metrics_snapshot();
        assert!(after.stage1_eof_exits >= before.stage1_eof_exits + 1);
        assert_eq!(after.stage4_forced_kills, before.stage4_forced_kills);
    }

    #[test]
    fn drop_inside_shutting_down_tokio_runtime_reclaims_eof_ignoring_child() {
        let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().blocking_lock();
        let python = find_local_python3();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build temp runtime");
        let spawn_eof_ignoring = || {
            let mut cmd = elves_core::process::hidden_tokio_command(python);
            cmd.args(["-u", "-c", "import time; time.sleep(30)"])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(false);
            let child = cmd.spawn().expect("spawn eof-ignoring python");
            SupervisedWslChild::from_spawned(child, None, next_wsl_token())
        };
        // 同时验证两种关闭期竞态：
        // 1) pid1：常驻挂起任务随 drop(rt) 析构（OwnedTasks 已 closed，handle.spawn 0 次 poll）；
        // 2) pid2：先同步 Drop 让清理任务完成第 1 次 poll 并挂起在 Stage 1 1.5s wait()，再 drop(rt) 中途 abort。
        let (pid1, pid2) = rt.block_on(async {
            let s1 = spawn_eof_ignoring();
            let pid1 = s1.id().expect("child1 pid");
            tokio::spawn(async move {
                let _held = s1;
                std::future::pending::<()>().await;
            });
            let s2 = spawn_eof_ignoring();
            let pid2 = s2.id().expect("child2 pid");
            drop(s2);
            tokio::time::sleep(Duration::from_millis(60)).await;
            (pid1, pid2)
        });
        drop(rt);
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline
            && (elves_core::process::process_id_is_running(pid1)
                || elves_core::process::process_id_is_running(pid2))
        {
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(
            !elves_core::process::process_id_is_running(pid1),
            "Runtime 关闭期 0-poll 任务析构必须由 SpawnedShutdownFallbackGuard 兜底回收"
        );
        assert!(
            !elves_core::process::process_id_is_running(pid2),
            "Runtime 在 Stage 1 await 挂起中途关闭 abort 时，Drop Bomb 仍不得提前撤防且必须兜底回收"
        );
    }

    #[test]
    fn parent_watchdog_wrapper_preserves_future_imports_and_compiles_in_python() {
        let python = find_local_python3();
        let src = "#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\nfrom __future__ import annotations\nprint('ok')\n";
        let wrapped = wrap_linux_script_with_parent_watchdog(src);
        let future_pos = wrapped
            .find("from __future__ import annotations")
            .expect("应保留 __future__ 导入");
        let watchdog_pos = wrapped
            .find("__elves_start_parent_watchdog")
            .expect("应注入父管道看门狗");
        assert!(
            future_pos < watchdog_pos,
            "看门狗必须插入在 from __future__ import 之后"
        );
        assert!(wrapped.contains("POLLHUP"));
        assert!(wrapped.contains("2.0"));
        assert!(wrapped.contains("SIGTERM"));
        assert!(wrapped.contains("SIGKILL"));

        // 幂等校验
        assert_eq!(wrap_linux_script_with_parent_watchdog(&wrapped), wrapped);

        // 真 Python 语法编译校验
        let mut child = elves_core::process::hidden_command(python)
            .args([
                "-c",
                "import sys; compile(sys.stdin.read(), 'watchdog_check.py', 'exec')",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn python compile check");
        {
            use std::io::Write;
            let mut stdin = child.stdin.take().unwrap();
            stdin.write_all(wrapped.as_bytes()).unwrap();
        }
        let out = child.wait_with_output().expect("wait python compile check");
        assert!(
            out.status.success(),
            "注入看门狗后的脚本必须通过 Python 语法编译: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
