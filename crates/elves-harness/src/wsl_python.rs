//! 共享的 WSL Python `stdin` 执行原语与 `wsl.exe` 输出解码辅助。
//!
//! 设计依据（`AGENTS.md` 命令行传参与无窗口启动硬约束 / `AGY-013`）：
//! 1. Windows `CreateProcessW` 命令行上限为 32,767 UTF-16 码元，严禁将大段嵌入式 `.py`
//!    脚本直接塞进 `-c` 参数（否则必触发 WinError 206「文件名或扩展名太长」）；
//! 2. 统一通过极短 `-c` 引导代码从 `stdin` 首行读取单行 Base64 脚本并 `exec`，
//!    剩余 `stdin` 字节继续原样留给脚本通过 `sys.stdin` / `sys.stdin.buffer` 读取 JSON 请求体；
//! 3. Base64 脚本体积可能超过 Windows 64 KiB 管道缓冲上限，因此必须以并发非阻塞方式同时驱动
//!    `stdin` 写入与 `stdout`/`stderr` 有界读取，并整体纳入超时保护，避免管道死锁；
//! 4. 所有 WSL 子进程创建一律经 `crate::wsl_gateway` 去垫片无窗口构造（`resolve_wsl_executable()` +
//!    `kill_on_drop(false)`）并托管至 `SupervisedWslChild` 4 阶段有界优雅关闭（OPT-046）。

use std::process::{ExitStatus, Stdio};
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use elves_core::fast_exec::{
    FastExecError, POST_EXIT_PIPE_DRAIN_GRACE, PipedChildIoSpec, drive_piped_child_io,
};

pub(crate) use crate::wsl_gateway::summarize_wsl_diagnostic;

const DEFAULT_SCRIPT_LABEL: &str = "script.py";

/// 构造极短的 Python `-c` 引导代码（约 140~160 字符）：
/// 先从 `stdin` 首行读取单行 Base64 编码脚本并按 `__main__` 执行，
/// 后续 `stdin` 字节仍保留在缓冲区供脚本 `json.load(sys.stdin)` 或 `sys.stdin.buffer.read()` 读取。
pub(crate) fn build_stdin_bootstrap(script_label: &str) -> String {
    let safe_label: String = script_label
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '/' | ':'))
        .take(64)
        .collect();
    let label = if safe_label.is_empty() {
        DEFAULT_SCRIPT_LABEL
    } else {
        safe_label.as_str()
    };
    format!(
        "import base64,sys;exec(compile(base64.b64decode(sys.stdin.buffer.readline()).decode('utf-8'),'{label}','exec'),{{'__name__':'__main__'}})"
    )
}

/// 将 Python 源码编码为单行 Base64 头（末尾附带 `\n`）。
pub(crate) fn encode_script_header(script_source: &str) -> Vec<u8> {
    let mut encoded = STANDARD.encode(script_source.as_bytes()).into_bytes();
    encoded.push(b'\n');
    encoded
}

/// 按「首行 Base64 脚本 + `\n` + 原始 stdin 请求体字节」拼装标准 `stdin` 载荷（供一次性脚本调用与单测复用）。
#[allow(dead_code)]
pub(crate) fn encode_script_and_stdin_payload(
    script_source: &str,
    json_or_stdin_bytes: &[u8],
) -> Vec<u8> {
    let header = encode_script_header(script_source);
    let mut out = Vec::with_capacity(header.len() + json_or_stdin_bytes.len());
    out.extend_from_slice(&header);
    out.extend_from_slice(json_or_stdin_bytes);
    out
}

/// 带 `OnceLock` Base64 头缓存的嵌入式 Python 脚本句柄，避免高频 WSL 调用重复编码大脚本。
pub(crate) struct CachedScript {
    label: &'static str,
    source: &'static str,
    encoded_header: OnceLock<Vec<u8>>,
    code_sha256: OnceLock<String>,
}

impl CachedScript {
    pub(crate) const fn new(label: &'static str, source: &'static str) -> Self {
        Self {
            label,
            source,
            encoded_header: OnceLock::new(),
            code_sha256: OnceLock::new(),
        }
    }

    pub(crate) const fn label(&self) -> &'static str {
        self.label
    }

    pub(crate) const fn source(&self) -> &'static str {
        self.source
    }

    pub(crate) fn code_sha256(&self) -> &str {
        self.code_sha256
            .get_or_init(|| elves_core::sha256_hex(self.source))
            .as_str()
    }

    pub(crate) fn bootstrap(&self) -> String {
        build_stdin_bootstrap(self.label)
    }

    pub(crate) fn encode_header(&self) -> &[u8] {
        self.encoded_header
            .get_or_init(|| encode_script_header(self.source))
            .as_slice()
    }

    pub(crate) fn encode_payload(&self, json_or_stdin_bytes: &[u8]) -> Vec<u8> {
        let header = self.encode_header();
        let mut out = Vec::with_capacity(header.len() + json_or_stdin_bytes.len());
        out.extend_from_slice(header);
        out.extend_from_slice(json_or_stdin_bytes);
        out
    }
}

/// 构造无窗口 `wsl.exe` Python `stdin` 引导命令的参数配置。
pub(crate) struct WslPythonCommandOptions<'a> {
    pub distribution: &'a str,
    pub user: &'a str,
    pub cd: Option<&'a str>,
    /// 为 `true` 时经 `/bin/bash -lc 'exec "$@"' -- python3 ...` 启动，保留目标 WSL 用户登录环境变量与时区。
    pub login_shell: bool,
    pub python_args: &'a [&'a str],
    pub script_label: &'a str,
    pub capture_stderr: bool,
}

fn configure_wsl_python_exec_args(
    command: &mut tokio::process::Command,
    opts: &WslPythonCommandOptions<'_>,
) {
    if let Some(cd) = opts.cd {
        command.args(["--cd", cd]);
    }
    if opts.login_shell {
        command.args(["--exec", "/bin/bash", "-lc", "exec \"$@\"", "--", "python3"]);
    } else {
        command.args(["--exec", "python3"]);
    }
    command.args(opts.python_args);
    let bootstrap = build_stdin_bootstrap(opts.script_label);
    command.args(["-c", &bootstrap]);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(if opts.capture_stderr {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .kill_on_drop(false);
}

/// 构造默认无窗口、去垫片寻址、带短 `-c` `stdin` 引导且 `kill_on_drop(false)` 的受管 WSL 命令。
pub(crate) fn build_wsl_python_command(
    opts: &WslPythonCommandOptions<'_>,
) -> tokio::process::Command {
    let mut command = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
    command.args(["--distribution", opts.distribution, "--user", opts.user]);
    configure_wsl_python_exec_args(&mut command, opts);
    command
}

/// 并发管道执行完成后的子进程输出。
#[derive(Debug)]
pub(crate) struct RunOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// 并发管道执行错误分类，便于调用方精准映射 HTTP 状态码与用户文案。
#[derive(Debug, thiserror::Error)]
pub(crate) enum RunError {
    #[error("等待子进程响应超时（{0:?}）")]
    Timeout(Duration),
    #[error("子进程输出超出大小上限（{limit} 字节）")]
    StdoutLimitExceeded { limit: usize },
    #[error("子进程管道通信失败：{0}")]
    Io(#[from] std::io::Error),
}

impl From<crate::wsl_gateway::WslStoppedError> for RunError {
    fn from(err: crate::wsl_gateway::WslStoppedError) -> Self {
        Self::Io(std::io::Error::new(std::io::ErrorKind::NotConnected, err))
    }
}

impl RunError {
    /// 若错误源于 `WakePolicy::RequireRunning` 拦截已停止的 WSL 发行版，返回结构化 [`WslStoppedError`]。
    pub(crate) fn wsl_stopped_error(&self) -> Option<&crate::wsl_gateway::WslStoppedError> {
        match self {
            Self::Io(err) => err
                .get_ref()
                .and_then(|inner| inner.downcast_ref::<crate::wsl_gateway::WslStoppedError>()),
            _ => None,
        }
    }

    pub(crate) fn is_wsl_stopped(&self) -> bool {
        self.wsl_stopped_error().is_some()
    }
}

/// 带 `WakePolicy` 门控与 `SupervisedWslChild` 4 阶段优雅关闭的 WSL Python 一次性执行入口。
pub(crate) async fn run_wsl_python_with_policy(
    opts: &WslPythonCommandOptions<'_>,
    script_args: &[&str],
    stdin_payload: Vec<u8>,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
    policy: crate::wsl_gateway::WakePolicy,
) -> Result<RunOutput, RunError> {
    let target = crate::wsl_gateway::WslTarget::new(opts.distribution, Some(opts.user));
    let supervised = crate::wsl_gateway::SupervisedWslChild::spawn_wsl(target, policy, |cmd| {
        configure_wsl_python_exec_args(cmd, opts);
        cmd.args(script_args);
    })
    .await
    .map_err(|err| match err {
        crate::wsl_gateway::SupervisedSpawnError::Stopped(stopped) => RunError::from(stopped),
        crate::wsl_gateway::SupervisedSpawnError::Io(io_err) => RunError::Io(io_err),
    })?;
    run_supervised_child_with_stdin(
        supervised,
        stdin_payload,
        timeout,
        max_stdout_bytes,
        max_stderr_bytes,
    )
    .await
}

/// 供 `wsl_worker` 在同一次 `AllowWake` 已记录唤醒后回退一次性执行的受管入口（避免重复累计 `wake_count`）。
pub(crate) async fn run_wsl_python_oneshot_after_wake_check(
    opts: &WslPythonCommandOptions<'_>,
    script_args: &[&str],
    stdin_payload: Vec<u8>,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
) -> Result<RunOutput, RunError> {
    let target = crate::wsl_gateway::WslTarget::new(opts.distribution, Some(opts.user));
    let token = crate::wsl_gateway::next_wsl_token();
    let mut cmd = build_wsl_python_command(opts);
    crate::wsl_gateway::inject_wsl_token_env(&mut cmd, &token);
    cmd.args(script_args);
    let child = cmd.spawn().map_err(RunError::Io)?;
    let supervised =
        crate::wsl_gateway::SupervisedWslChild::from_spawned(child, Some(target), token);
    run_supervised_child_with_stdin(
        supervised,
        stdin_payload,
        timeout,
        max_stdout_bytes,
        max_stderr_bytes,
    )
    .await
}

struct AbortTasksOnDrop {
    handles: Vec<tokio::task::AbortHandle>,
}

impl AbortTasksOnDrop {
    fn new(handles: Vec<tokio::task::AbortHandle>) -> Self {
        Self { handles }
    }

    fn abort_all(&mut self) {
        for handle in self.handles.drain(..) {
            handle.abort();
        }
    }

    fn disarm(&mut self) {
        self.handles.clear();
    }
}

impl Drop for AbortTasksOnDrop {
    fn drop(&mut self) {
        self.abort_all();
    }
}

/// 以 `SupervisedWslChild` 4 阶段优雅关闭托管并发 `stdin`/`stdout`/`stderr` 执行：
/// 复用 `elves_core::fast_exec::drive_piped_child_io` 公共管道原语；超时、输出超限、I/O 故障或外层 `select!` 取消时，
/// 先中止读写任务释放 `stdin` 发 EOF，再经 `SupervisedWslChild` 4 阶段优雅回收，杜绝 0ms `start_kill` 与即时强杀 `ProcessJob`。
pub(crate) async fn run_supervised_child_with_stdin(
    supervised: crate::wsl_gateway::SupervisedWslChild,
    stdin_payload: Vec<u8>,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
) -> Result<RunOutput, RunError> {
    Box::pin(run_supervised_child_with_stdin_inner(
        supervised,
        stdin_payload,
        timeout,
        max_stdout_bytes,
        max_stderr_bytes,
    ))
    .await
}

async fn run_supervised_child_with_stdin_inner(
    mut supervised: crate::wsl_gateway::SupervisedWslChild,
    stdin_payload: Vec<u8>,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
) -> Result<RunOutput, RunError> {
    let stdin = supervised.take_stdin();
    let stdout = supervised.take_stdout();
    let stderr = supervised.take_stderr();
    // 声明顺序位于 `supervised` 之后：若本 Future 被外部取消，Drop 逆序先 abort 掉 write_task 释放 stdin，
    // 再触发 `SupervisedWslChild::drop` 走 4 阶段优雅收尾。
    let mut task_guard = AbortTasksOnDrop::new(Vec::new());
    let result = drive_piped_child_io(
        (stdin, stdout, stderr),
        PipedChildIoSpec {
            stdin_payload: Some(stdin_payload),
            timeout,
            max_stdout_bytes,
            max_stderr_bytes,
            enforce_stdout_limit: true,
            drain_grace: POST_EXIT_PIPE_DRAIN_GRACE,
        },
        |w, o, e| {
            task_guard.handles = vec![w, o, e];
            supervised.wait()
        },
    )
    .await;

    match result {
        Ok(output) => {
            task_guard.disarm();
            Ok(RunOutput {
                status: output.status,
                stdout: output.stdout,
                stderr: output.stderr,
            })
        }
        Err(failure) => {
            task_guard.abort_all();
            let _ = supervised.graceful_shutdown().await;
            Err(match failure.error {
                FastExecError::Timeout(d) => RunError::Timeout(d),
                FastExecError::StdoutLimitExceeded { limit } => {
                    RunError::StdoutLimitExceeded { limit }
                }
                FastExecError::Io(err) => RunError::Io(err),
            })
        }
    }
}

/// 带授权守卫的并发管道执行错误分类：
/// 明确区分“尚未向子进程写入任何字节前的授权/策略拒绝”与“提交后运行期失败（结果未知）”。
#[derive(Debug)]
pub(crate) enum GuardedRunError {
    /// 授权核验或同步提交前失败，尚未向子进程 `stdin` 写入任何字节。
    BeforeDispatch(anyhow::Error),
    /// 授权已提交后在子进程写入、读取、超时或输出超限阶段失败。
    AfterDispatch(RunError),
}

/// 并发驱动 `stdin` 写入、`stdout` 有界读取与 `stderr` 截断排空，并将全过程纳入超时保护：
/// - 杜绝 Base64 脚本超过 Windows 64 KiB 管道缓冲时先同步 `write_all` 引发的死锁；
/// - 写 `stdin` 容忍子进程提前退出导致的 `BrokenPipe` / `ERROR_NO_DATA (232)`，以继续采集真实 `stderr` 诊断与退出码；
/// - `stdout` 超出 `max_stdout_bytes` 时立即中断返回 `RunError::StdoutLimitExceeded`，并经 `SupervisedWslChild` 优雅回收子进程；
/// - `stderr` 读取前 `max_stderr_bytes` 诊断字节后继续排空至 EOF，避免子进程写满 OS 管道阻塞退出；
/// - 超时或任一 I/O 失败时先关 `stdin` 经 4 阶段优雅回收，杜绝 0ms `start_kill` 与即时强杀 `ProcessJob`。
#[cfg(test)]
pub(crate) async fn run_child_with_stdin(
    child: tokio::process::Child,
    stdin_payload: Vec<u8>,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
) -> Result<RunOutput, RunError> {
    let supervised = crate::wsl_gateway::SupervisedWslChild::from_spawned(
        child,
        None,
        crate::wsl_gateway::next_wsl_token(),
    );
    run_supervised_child_with_stdin(
        supervised,
        stdin_payload,
        timeout,
        max_stdout_bytes,
        max_stderr_bytes,
    )
    .await
}

/// 在 `ServiceDispatchGuard` 授权核验与同步提交通过后，再以并发有界管道驱动子进程 `stdin`/`stdout`/`stderr`：
/// - 授权拒绝或只读策略拦截时返回 `GuardedRunError::BeforeDispatch`，子进程未收到任何输入字节并立即经 `SupervisedWslChild` 优雅清理；
/// - 一旦授权提交通过，所有后续写入、读取、超时或输出超限错误均归类为 `GuardedRunError::AfterDispatch`（结果未知），
///   确保写操作不出现无超时 `stdin.write_all` 死锁或无界 `wait_with_output()` OOM。
#[cfg(test)]
pub(crate) async fn run_child_with_guarded_stdin(
    child: tokio::process::Child,
    stdin_payload: Vec<u8>,
    guard: &dyn crate::codex_service::ServiceDispatchGuard,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
) -> Result<RunOutput, GuardedRunError> {
    let supervised = crate::wsl_gateway::SupervisedWslChild::from_spawned(
        child,
        None,
        crate::wsl_gateway::next_wsl_token(),
    );
    let permit = match guard.prepare_dispatch().await {
        Ok(permit) => permit,
        Err(err) => {
            let _ = supervised.graceful_shutdown().await;
            return Err(GuardedRunError::BeforeDispatch(err));
        }
    };
    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<u8>>();
    let dispatched = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let queued = std::sync::Arc::clone(&dispatched);
    let commit = permit.commit(Box::new(move || {
        tx.send(stdin_payload)
            .map_err(|_| anyhow::anyhow!("WSL Python 请求派发通道不可用"))?;
        queued.store(true, std::sync::atomic::Ordering::Release);
        Ok(())
    }));
    if let Err(err) = commit {
        let _ = supervised.graceful_shutdown().await;
        if dispatched.load(std::sync::atomic::Ordering::Acquire) {
            return Err(GuardedRunError::AfterDispatch(RunError::Io(
                std::io::Error::other(err.to_string()),
            )));
        }
        return Err(GuardedRunError::BeforeDispatch(err));
    }
    let payload = match rx.await {
        Ok(payload) => payload,
        Err(_) => {
            let _ = supervised.graceful_shutdown().await;
            return Err(GuardedRunError::AfterDispatch(RunError::Io(
                std::io::Error::other("WSL Python 请求载荷通道已关闭"),
            )));
        }
    };
    run_supervised_child_with_stdin(
        supervised,
        payload,
        timeout,
        max_stdout_bytes,
        max_stderr_bytes,
    )
    .await
    .map_err(GuardedRunError::AfterDispatch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wsl_gateway::probe::decode_wsl_text;

    /// 若本机存在可用的 Python 3 解释器则返回其命令名，严格走 `hidden_tokio_command`。
    async fn detect_local_python3() -> Option<&'static str> {
        for candidate in ["python3", "python"] {
            let mut cmd = crate::process::hidden_tokio_command(candidate);
            cmd.arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(false);
            if let Ok(output) = cmd.output().await
                && output.status.success()
            {
                let version = format!(
                    "{}{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );
                if version.contains("Python 3.") {
                    return Some(candidate);
                }
            }
        }
        None
    }

    #[test]
    fn bootstrap_is_short_and_sanitizes_label() {
        for label in ["wsl_skill_store.py", &"a".repeat(64)] {
            let bootstrap = build_stdin_bootstrap(label);
            assert!(
                bootstrap.encode_utf16().count() < 300,
                "引导代码过长（{}）：{bootstrap}",
                bootstrap.len()
            );
            assert!(bootstrap.contains("base64.b64decode(sys.stdin.buffer.readline())"));
            assert!(bootstrap.contains("{'__name__':'__main__'}"));
            assert!(bootstrap.contains(&format!("'{label}'")));
        }

        let injected = build_stdin_bootstrap("bad';import os;#\n.py");
        assert_eq!(injected.matches(';').count(), 1);
        assert!(!injected.contains('\n'));
        assert!(injected.contains("'badimportos.py'"));

        let fallback = build_stdin_bootstrap("'''\r\n");
        assert!(fallback.contains("'script.py'"));
    }

    #[test]
    fn encode_script_and_stdin_payload_roundtrips_cleanly() {
        let script = "import json, sys\nprint(json.load(sys.stdin)['hello'])\n";
        let req = r#"{"hello":"世界","n":42}"#.as_bytes();
        let payload = encode_script_and_stdin_payload(script, req);
        let nl = payload
            .iter()
            .position(|&b| b == b'\n')
            .expect("首行 Base64 必须以 LF 结尾");
        let b64_line = &payload[..nl];
        assert!(!b64_line.contains(&b'\r'));
        let decoded = STANDARD.decode(b64_line).expect("首行必须是合法 Base64");
        assert_eq!(decoded, script.as_bytes());
        assert_eq!(&payload[nl + 1..], req);

        static CACHED: CachedScript = CachedScript::new(
            "roundtrip.py",
            "import json, sys\nprint(json.load(sys.stdin)['hello'])\n",
        );
        assert_eq!(CACHED.encode_payload(req), payload);
        assert_eq!(CACHED.encode_payload(req), payload);
    }

    #[test]
    fn decode_wsl_text_handles_utf16le_and_utf8() {
        // 1) UTF-16LE 带 BOM
        let mut with_bom = vec![0xFF, 0xFE];
        for unit in "Wsl/Service/WSAENOBUFS 内存不足\r\n".encode_utf16() {
            with_bom.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            decode_wsl_text(&with_bom),
            "Wsl/Service/WSAENOBUFS 内存不足\r\n"
        );

        // 2) UTF-16LE 无 BOM（纯英文错误码）
        let mut raw_ascii_utf16 = Vec::new();
        for unit in "Wsl/Service/WSAENOBUFS\r\n".encode_utf16() {
            raw_ascii_utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            decode_wsl_text(&raw_ascii_utf16),
            "Wsl/Service/WSAENOBUFS\r\n"
        );

        // 3) UTF-16LE 无 BOM（中英混合，且故意截断末尾 1 字节验证不 panic）
        let mut mixed_utf16 = Vec::new();
        for unit in "没有已安装的分发。Wsl/Service/E_UNEXPECTED\r\n".encode_utf16() {
            mixed_utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            decode_wsl_text(&mixed_utf16),
            "没有已安装的分发。Wsl/Service/E_UNEXPECTED\r\n"
        );
        mixed_utf16.push(0x20);
        assert_eq!(
            decode_wsl_text(&mixed_utf16),
            "没有已安装的分发。Wsl/Service/E_UNEXPECTED\r\n"
        );

        // 4) 标准 UTF-8 与 UTF-8 BOM
        assert_eq!(
            decode_wsl_text("Traceback: 找不到目录\n".as_bytes()),
            "Traceback: 找不到目录\n"
        );
        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice("UTF8带BOM\n".as_bytes());
        assert_eq!(decode_wsl_text(&utf8_bom), "UTF8带BOM\n");

        // 5) 偶发夹带单个 NUL 的 UTF-8 不得被误判成 UTF-16LE 乱码汉字
        assert_eq!(decode_wsl_text(b"hello\0world"), "hello\0world");

        // 6) summarize_wsl_diagnostic：优先 stderr，为空时回退 stdout 并折叠换行
        assert_eq!(
            summarize_wsl_diagnostic(&raw_ascii_utf16, b"ignored stdout"),
            "Wsl/Service/WSAENOBUFS"
        );
        assert_eq!(
            summarize_wsl_diagnostic(b"  \r\n  ", &with_bom),
            "Wsl/Service/WSAENOBUFS 内存不足"
        );
        let long_err = "x".repeat(600 + 50);
        let summary = summarize_wsl_diagnostic(long_err.as_bytes(), b"");
        assert!(summary.ends_with("..."));
        assert_eq!(summary.chars().count(), 600 + 3);
    }

    #[test]
    fn build_wsl_python_command_uses_de_shimmed_wsl_executable() {
        let cmd = build_wsl_python_command(&WslPythonCommandOptions {
            distribution: "opt046-test-distro",
            user: "elves-test",
            cd: Some("~"),
            login_shell: false,
            python_args: &["-I", "-u"],
            script_label: "probe.py",
            capture_stderr: true,
        });
        assert_eq!(
            cmd.as_std().get_program(),
            crate::wsl_gateway::resolve_wsl_executable().as_os_str()
        );
    }

    #[tokio::test]
    async fn run_wsl_python_with_policy_blocks_stopped_wsl_without_wake() {
        let distro = "opt046-wsl-python-stopped";
        let _guard = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let before = crate::wsl_gateway::metrics_snapshot();
        let err = run_wsl_python_with_policy(
            &WslPythonCommandOptions {
                distribution: distro,
                user: "elves-test",
                cd: None,
                login_shell: false,
                python_args: &["-I", "-u"],
                script_label: "stopped.py",
                capture_stderr: true,
            },
            &[],
            Vec::new(),
            Duration::from_secs(2),
            4096,
            1024,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .expect_err("RequireRunning 在 Stopped 发行版下必须拦截");
        assert!(err.is_wsl_stopped());
        let after = crate::wsl_gateway::metrics_snapshot();
        assert_eq!(after.wake_count, before.wake_count);
        assert!(after.blocked_stopped_count >= before.blocked_stopped_count + 1);
    }

    #[tokio::test]
    async fn run_supervised_child_with_stdin_gracefully_recovers_on_cancel_without_stage4() {
        let python = require_local_python3().await;
        let before = crate::wsl_gateway::metrics_snapshot();
        let dir = tempfile::tempdir().expect("tempdir");
        let marker = dir.path().join("supervised_cancel_graceful.txt");
        let marker_str = marker.to_string_lossy().into_owned();
        let script = r#"import pathlib, sys, time
path = pathlib.Path(sys.argv[1])
sys.stdin.read()
time.sleep(0.25)
path.write_text("stage1-graceful", encoding="utf-8")
"#;
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-u", "-c", script, &marker_str])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let child = cmd.spawn().expect("spawn graceful finisher");
        let pid = child.id().expect("child pid");
        let supervised = crate::wsl_gateway::SupervisedWslChild::from_spawned(
            child,
            None,
            crate::wsl_gateway::next_wsl_token(),
        );
        let fut = run_supervised_child_with_stdin(
            supervised,
            b"payload".to_vec(),
            Duration::from_secs(10),
            4096,
            1024,
        );
        tokio::select! {
            _ = fut => panic!("不应在 40ms 内提前完成"),
            _ = tokio::time::sleep(Duration::from_millis(40)) => {}
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline
            && (!marker.is_file() || elves_core::process::process_id_is_running(pid))
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(
            std::fs::read_to_string(&marker).unwrap_or_default(),
            "stage1-graceful",
            "select! 取消时不得瞬杀受管子进程，必须在 Stage 1 窗口内允许其自然完成收尾"
        );
        assert!(
            !elves_core::process::process_id_is_running(pid),
            "取消后受管子进程必须经 Stage 1 EOF 优雅退出"
        );
        let after = crate::wsl_gateway::metrics_snapshot();
        assert!(after.stage1_eof_exits >= before.stage1_eof_exits + 1);
        assert_eq!(after.stage4_forced_kills, before.stage4_forced_kills);
    }

    async fn require_local_python3() -> &'static str {
        detect_local_python3()
            .await
            .expect("测试环境必须存在可用的本机 python3/python（AGY-013 回归门禁禁止静默跳过）")
    }

    #[tokio::test]
    async fn python_stdin_bootstrap_executes_large_scripts_and_real_collectors_without_deadlock() {
        let python = require_local_python3().await;

        // 1) 验证 > 80 KiB 大脚本（超过 Windows 64 KiB 管道缓冲上限）经并发管道 + `json.load(sys.stdin)` 完整无死锁往返。
        let padding = "# ".to_owned() + &"x".repeat(90 * 1024) + "\n";
        let large_text_script = format!(
            "{padding}import json, sys\nreq = json.load(sys.stdin)\nprint(json.dumps({{'mode':'text','echo':req,'main':__name__=='__main__'}}))\n"
        );
        let req_bytes = serde_json::to_vec(&serde_json::json!({"ok": true, "tag": "agy-013"}))
            .expect("serialize request");
        let payload = encode_script_and_stdin_payload(&large_text_script, &req_bytes);
        assert!(
            payload.len() > 120 * 1024,
            "测试载荷必须明显超过 Windows 64 KiB 管道缓冲以验证并发防死锁"
        );
        let bootstrap = build_stdin_bootstrap("large_text_probe.py");
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-B", "-c", &bootstrap])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let child = cmd.spawn().expect("spawn local python3");
        let output =
            run_child_with_stdin(child, payload, Duration::from_secs(10), 64 * 1024, 4 * 1024)
                .await
                .expect("large script should complete without pipe deadlock");
        assert!(
            output.status.success(),
            "stderr={}",
            decode_wsl_text(&output.stderr)
        );
        let parsed: serde_json::Value =
            serde_json::from_slice(&output.stdout).expect("stdout must be valid json");
        assert_eq!(parsed["mode"], "text");
        assert_eq!(parsed["main"], true);
        assert_eq!(parsed["echo"]["tag"], "agy-013");

        // 2) 验证 `sys.stdin.buffer.read()`（`wsl_skill_store.py` 同款二进制读取）+ `-u` 参数完全兼容。
        let binary_script = "import json, sys\nreq = json.loads(sys.stdin.buffer.read().decode('utf-8'))\nprint(json.dumps({'mode':'binary','k':req['k']}))\n";
        let payload = encode_script_and_stdin_payload(binary_script, br#"{"k":"v-bin"}"#);
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-u", "-c", &build_stdin_bootstrap("binary_probe.py")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let child = cmd.spawn().expect("spawn local python3 -u");
        let output =
            run_child_with_stdin(child, payload, Duration::from_secs(10), 64 * 1024, 4 * 1024)
                .await
                .expect("binary stdin reader should succeed");
        assert!(output.status.success());
        let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(parsed["mode"], "binary");
        assert_eq!(parsed["k"], "v-bin");

        // 3) 真实执行 `claude_usage_stats.py`（隔离空 CLAUDE_CONFIG_DIR + `-I`，不触碰真实用户目录）。
        let empty_claude_dir = tempfile::tempdir().expect("tempdir");
        let usage_script = include_str!("claude_usage_stats.py");
        let usage_req = br#"{"nowMs":1700000000000,"windows":[],"prices":{}}"#;
        let usage_payload = encode_script_and_stdin_payload(usage_script, usage_req);
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.env("CLAUDE_CONFIG_DIR", empty_claude_dir.path())
            .args(["-I", "-c", &build_stdin_bootstrap("claude_usage_stats.py")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let child = cmd.spawn().expect("spawn claude_usage_stats.py");
        let output = run_child_with_stdin(
            child,
            usage_payload,
            Duration::from_secs(10),
            64 * 1024,
            4 * 1024,
        )
        .await
        .expect("claude_usage_stats.py should run via stdin bootstrap");
        assert!(
            output.status.success(),
            "claude_usage_stats.py stderr={}",
            decode_wsl_text(&output.stderr)
        );
        let stdout_text = decode_wsl_text(&output.stdout);
        assert!(
            stdout_text.contains("__ELVES_CLAUDE_USAGE_STATS__{}"),
            "实际 stdout={stdout_text:?}"
        );

        // 4) 真实执行 `native_delete.py`（45.6 KiB 源码经 stdin 传输并调用 `json.load(sys.stdin)`；
        //    Windows 本机无 Unix `fcntl`，测试桩仅注入空模块，发非法 backend 确保零磁盘触碰）。
        let delete_script = include_str!("session_deletion/native_delete.py");
        let delete_payload =
            encode_script_and_stdin_payload(delete_script, br#"{"backend":"invalid-probe"}"#);
        let delete_bootstrap = if cfg!(windows) {
            format!(
                "import sys,types;sys.modules.setdefault('fcntl',types.SimpleNamespace());{}",
                build_stdin_bootstrap("native_delete.py")
            )
        } else {
            build_stdin_bootstrap("native_delete.py")
        };
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.env("PYTHONUTF8", "1")
            .args(["-B", "-c", &delete_bootstrap])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let child = cmd.spawn().expect("spawn native_delete.py");
        let output = run_child_with_stdin(
            child,
            delete_payload,
            Duration::from_secs(10),
            64 * 1024,
            4 * 1024,
        )
        .await
        .expect("native_delete.py should run via stdin bootstrap");
        assert!(
            output.status.success(),
            "native_delete.py stderr={}",
            decode_wsl_text(&output.stderr)
        );
        let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(parsed["ok"], false);
        assert_eq!(parsed["changed"], false);
        assert_eq!(parsed["message"], "原生会话清理条件未满足");
    }

    #[tokio::test]
    async fn run_child_with_stdin_enforces_limits_timeout_and_broken_pipe_diagnostics() {
        let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().lock().await;
        let python = require_local_python3().await;

        // 1) stdout 超限时立即截停返回 StdoutLimitExceeded。
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-c", "import sys; sys.stdout.write('A' * 4096)"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let err = run_child_with_stdin(
            cmd.spawn().unwrap(),
            Vec::new(),
            Duration::from_secs(5),
            128,
            1024,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, RunError::StdoutLimitExceeded { limit: 128 }));

        // 2) 子进程提前非零退出写 stderr 时，即使写入 100 KiB 大 stdin 遇 BrokenPipe 也必须完整返回 stderr 与退出码。
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args([
            "-c",
            "import sys; sys.stderr.write('boom-before-stdin\\n'); sys.exit(7)",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
        let output = run_child_with_stdin(
            cmd.spawn().unwrap(),
            vec![b'Z'; 100 * 1024],
            Duration::from_secs(5),
            4096,
            1024,
        )
        .await
        .expect("early exit with large stdin should tolerate BrokenPipe");
        assert_eq!(output.status.code(), Some(7));
        assert!(
            decode_wsl_text(&output.stderr).contains("boom-before-stdin"),
            "stderr={}",
            decode_wsl_text(&output.stderr)
        );

        // 3) 超时返回 RunError::Timeout。
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-c", "import time; time.sleep(5)"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let err = run_child_with_stdin(
            cmd.spawn().unwrap(),
            Vec::new(),
            Duration::from_millis(150),
            4096,
            1024,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, RunError::Timeout(_)));
    }

    #[tokio::test]
    async fn run_child_with_guarded_stdin_respects_guard_before_and_after_dispatch() {
        use crate::codex_service::{ServiceDispatchGuard, ServiceDispatchPermit};

        struct StubPermit {
            allow_commit: bool,
        }
        impl ServiceDispatchPermit for StubPermit {
            fn commit(
                self: Box<Self>,
                dispatch: Box<dyn FnOnce() -> anyhow::Result<()> + Send>,
            ) -> anyhow::Result<()> {
                if !self.allow_commit {
                    anyhow::bail!("commit rejected");
                }
                dispatch()
            }
        }
        struct StubGuard {
            allow_prepare: bool,
            allow_commit: bool,
        }
        #[async_trait::async_trait]
        impl ServiceDispatchGuard for StubGuard {
            async fn prepare_dispatch(&self) -> anyhow::Result<Box<dyn ServiceDispatchPermit>> {
                if !self.allow_prepare {
                    anyhow::bail!("prepare rejected");
                }
                Ok(Box::new(StubPermit {
                    allow_commit: self.allow_commit,
                }))
            }
        }

        let python = require_local_python3().await;

        // 1) prepare_dispatch 拒绝 -> BeforeDispatch
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-c", "import sys; sys.stdout.write(sys.stdin.read())"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let err = run_child_with_guarded_stdin(
            cmd.spawn().unwrap(),
            b"secret".to_vec(),
            &StubGuard {
                allow_prepare: false,
                allow_commit: true,
            },
            Duration::from_secs(5),
            4096,
            1024,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, GuardedRunError::BeforeDispatch(_)));

        // 2) permit.commit 拒绝 -> BeforeDispatch（尚未写入）
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-c", "import sys; sys.stdout.write(sys.stdin.read())"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let err = run_child_with_guarded_stdin(
            cmd.spawn().unwrap(),
            b"secret".to_vec(),
            &StubGuard {
                allow_prepare: true,
                allow_commit: false,
            },
            Duration::from_secs(5),
            4096,
            1024,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, GuardedRunError::BeforeDispatch(_)));

        // 3) 授权通过 -> 正常并发执行返回 stdout
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-c", &build_stdin_bootstrap("guarded_echo.py")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        let payload = encode_script_and_stdin_payload(
            "import sys; sys.stdout.write('ok:' + sys.stdin.read())",
            b"hello",
        );
        let output = run_child_with_guarded_stdin(
            cmd.spawn().unwrap(),
            payload,
            &StubGuard {
                allow_prepare: true,
                allow_commit: true,
            },
            Duration::from_secs(5),
            4096,
            1024,
        )
        .await
        .expect("authorized guarded run should succeed");
        assert!(output.status.success());
        assert_eq!(decode_wsl_text(&output.stdout), "ok:hello");
    }
}
