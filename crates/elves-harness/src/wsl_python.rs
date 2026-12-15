//! 共享的 WSL Python `stdin` 执行原语与 `wsl.exe` 输出解码辅助。
//!
//! 设计依据（`AGENTS.md` 命令行传参与无窗口启动硬约束 / `AGY-013`）：
//! 1. Windows `CreateProcessW` 命令行上限为 32,767 UTF-16 码元，严禁将大段嵌入式 `.py`
//!    脚本直接塞进 `-c` 参数（否则必触发 WinError 206「文件名或扩展名太长」）；
//! 2. 统一通过极短 `-c` 引导代码从 `stdin` 首行读取单行 Base64 脚本并 `exec`，
//!    剩余 `stdin` 字节继续原样留给脚本通过 `sys.stdin` / `sys.stdin.buffer` 读取 JSON 请求体；
//! 3. Base64 脚本体积可能超过 Windows 64 KiB 管道缓冲上限，因此必须以并发非阻塞方式同时驱动
//!    `stdin` 写入与 `stdout`/`stderr` 有界读取，并整体纳入超时保护，避免管道死锁；
//! 4. 所有子进程创建一律经 `crate::process::hidden_tokio_command("wsl.exe")` 无窗口启动。

use std::process::{ExitStatus, Stdio};
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const DEFAULT_SCRIPT_LABEL: &str = "script.py";
const MAX_DIAGNOSTIC_CHARS: usize = 600;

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
}

impl CachedScript {
    pub(crate) const fn new(label: &'static str, source: &'static str) -> Self {
        Self {
            label,
            source,
            encoded_header: OnceLock::new(),
        }
    }

    pub(crate) const fn label(&self) -> &'static str {
        self.label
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

/// 构造默认无窗口、带短 `-c` `stdin` 引导与 `kill_on_drop(true)` 的 `wsl.exe` 命令。
pub(crate) fn build_wsl_python_command(
    opts: &WslPythonCommandOptions<'_>,
) -> tokio::process::Command {
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command.args(["--distribution", opts.distribution, "--user", opts.user]);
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
        .kill_on_drop(true);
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
/// - `stdout` 超出 `max_stdout_bytes` 时立即中断返回 `RunError::StdoutLimitExceeded`，并显式强杀回收子进程；
/// - `stderr` 读取前 `max_stderr_bytes` 诊断字节后继续排空至 EOF，避免子进程写满 OS 管道阻塞退出；
/// - 超时或任一 I/O 失败时主动 `start_kill()` 并短等回收子进程，不依赖异步 `drop` 延迟清理。
pub(crate) async fn run_child_with_stdin(
    mut child: tokio::process::Child,
    stdin_payload: Vec<u8>,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
) -> Result<RunOutput, RunError> {
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let run_result = tokio::time::timeout(timeout, async {
        let write_fut = async move {
            if let Some(mut stream) = stdin {
                match stream.write_all(&stdin_payload).await {
                    Ok(()) => {
                        let _ = stream.shutdown().await;
                    }
                    Err(err)
                        if err.kind() == std::io::ErrorKind::BrokenPipe
                            || err.raw_os_error() == Some(232) => {}
                    Err(err) => return Err(RunError::Io(err)),
                }
                drop(stream);
            }
            Ok::<(), RunError>(())
        };
        let read_stdout_fut = async move {
            let mut bytes = Vec::new();
            if let Some(reader) = stdout {
                let cap = (max_stdout_bytes as u64).saturating_add(1);
                reader
                    .take(cap)
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(RunError::Io)?;
                if bytes.len() > max_stdout_bytes {
                    return Err(RunError::StdoutLimitExceeded {
                        limit: max_stdout_bytes,
                    });
                }
            }
            Ok::<Vec<u8>, RunError>(bytes)
        };
        let read_stderr_fut = async move {
            let mut bytes = Vec::new();
            if let Some(mut reader) = stderr {
                if max_stderr_bytes > 0 {
                    let _ = (&mut reader)
                        .take(max_stderr_bytes as u64)
                        .read_to_end(&mut bytes)
                        .await;
                }
                let _ = tokio::io::copy(&mut reader, &mut tokio::io::sink()).await;
            }
            Ok::<Vec<u8>, RunError>(bytes)
        };
        let ((), stdout_bytes, stderr_bytes) =
            tokio::try_join!(write_fut, read_stdout_fut, read_stderr_fut)?;
        let status = child.wait().await.map_err(RunError::Io)?;
        Ok::<RunOutput, RunError>(RunOutput {
            status,
            stdout: stdout_bytes,
            stderr: stderr_bytes,
        })
    })
    .await;
    match run_result {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(err)) => {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            Err(err)
        }
        Err(_) => {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            Err(RunError::Timeout(timeout))
        }
    }
}

/// 在 `ServiceDispatchGuard` 授权核验与同步提交通过后，再以并发有界管道驱动子进程 `stdin`/`stdout`/`stderr`：
/// - 授权拒绝或只读策略拦截时返回 `GuardedRunError::BeforeDispatch`，子进程未收到任何输入字节并立即经 `kill_on_drop` 清理；
/// - 一旦授权提交通过，所有后续写入、读取、超时或输出超限错误均归类为 `GuardedRunError::AfterDispatch`（结果未知），
///   确保写操作不出现无超时 `stdin.write_all` 死锁或无界 `wait_with_output()` OOM。
pub(crate) async fn run_child_with_guarded_stdin(
    child: tokio::process::Child,
    stdin_payload: Vec<u8>,
    guard: &dyn crate::codex_service::ServiceDispatchGuard,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
) -> Result<RunOutput, GuardedRunError> {
    let permit = guard
        .prepare_dispatch()
        .await
        .map_err(GuardedRunError::BeforeDispatch)?;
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
        if dispatched.load(std::sync::atomic::Ordering::Acquire) {
            return Err(GuardedRunError::AfterDispatch(RunError::Io(
                std::io::Error::other(err.to_string()),
            )));
        }
        return Err(GuardedRunError::BeforeDispatch(err));
    }
    let payload = rx.await.map_err(|_| {
        GuardedRunError::AfterDispatch(RunError::Io(std::io::Error::other(
            "WSL Python 请求载荷通道已关闭",
        )))
    })?;
    run_child_with_stdin(child, payload, timeout, max_stdout_bytes, max_stderr_bytes)
        .await
        .map_err(GuardedRunError::AfterDispatch)
}

fn is_likely_utf16le(bytes: &[u8]) -> bool {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return true;
    }
    if bytes.len() < 2 || !bytes.contains(&0) {
        return false;
    }
    let mut total_pairs = 0usize;
    let mut le_ascii_pairs = 0usize;
    let mut be_ascii_pairs = 0usize;
    for pair in bytes.chunks_exact(2) {
        total_pairs += 1;
        if pair[1] == 0 && pair[0] != 0 {
            le_ascii_pairs += 1;
        } else if pair[0] == 0 && pair[1] != 0 {
            be_ascii_pairs += 1;
        }
    }
    if le_ascii_pairs == 0 || le_ascii_pairs < be_ascii_pairs {
        return false;
    }
    // 无 BOM 时需与偶发夹带 NUL 的 UTF-8 区分：
    // - 含中文的 UTF-16LE 字节流通常不是合法 UTF-8；
    // - 纯英文/符号的 UTF-16LE（如 `W\0s\0l\0/...`）至少半数双字节对的高字节为 0。
    std::str::from_utf8(bytes).is_err() || le_ascii_pairs.saturating_mul(2) >= total_pairs
}

/// 将 UTF-16LE 字节切片解码为字符串：
/// 剥离可选前导 UTF-16LE BOM（`0xFF 0xFE`）及解码后的前导 `\u{feff}`，
/// 按 2 字节小端配对解码（忽略奇数长度末尾孤字节），保留末尾 `\0`。
pub(crate) fn decode_utf16le_bytes(body: &[u8]) -> String {
    let body = body.strip_prefix(&[0xFF, 0xFE]).unwrap_or(body);
    let units: Vec<u16> = body
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    String::from_utf16_lossy(&units)
        .trim_start_matches('\u{feff}')
        .to_owned()
}

/// 解码 `wsl.exe` 及其内部 Linux 进程输出：
/// 自动识别带 BOM 或无 BOM 的 UTF-16LE `wsl.exe` 系统报错（如 `Wsl/Service/WSAENOBUFS`），
/// 否则按 UTF-8 lossy 解码，避免异常信息乱码或静默丢失。
pub(crate) fn decode_wsl_text(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if is_likely_utf16le(bytes) {
        return decode_utf16le_bytes(bytes)
            .trim_end_matches('\0')
            .to_string();
    }
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    String::from_utf8_lossy(body)
        .trim_start_matches('\u{feff}')
        .trim_end_matches('\0')
        .to_owned()
}

/// 从 `stderr` / `stdout` 提取单行、有界长度的可读 WSL 诊断文本（优先 `stderr`，为空时回退 `stdout`）。
pub(crate) fn summarize_wsl_diagnostic(stderr: &[u8], stdout: &[u8]) -> String {
    let raw = {
        let err_text = decode_wsl_text(stderr);
        if !err_text.trim().is_empty() {
            err_text
        } else {
            decode_wsl_text(stdout)
        }
    };
    let collapsed = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(MAX_DIAGNOSTIC_CHARS).collect();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 若本机存在可用的 Python 3 解释器则返回其命令名，严格走 `hidden_tokio_command`。
    async fn detect_local_python3() -> Option<&'static str> {
        for candidate in ["python3", "python"] {
            let mut cmd = crate::process::hidden_tokio_command(candidate);
            cmd.arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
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
        let long_err = "x".repeat(MAX_DIAGNOSTIC_CHARS + 50);
        let summary = summarize_wsl_diagnostic(long_err.as_bytes(), b"");
        assert!(summary.ends_with("..."));
        assert_eq!(summary.chars().count(), MAX_DIAGNOSTIC_CHARS + 3);
    }

    #[tokio::test]
    async fn python_stdin_bootstrap_executes_large_scripts_and_real_collectors_without_deadlock() {
        let Some(python) = detect_local_python3().await else {
            return;
        };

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
            .kill_on_drop(true);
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
            .kill_on_drop(true);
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
            .kill_on_drop(true);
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
            .kill_on_drop(true);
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
        let Some(python) = detect_local_python3().await else {
            return;
        };

        // 1) stdout 超限时立即截停返回 StdoutLimitExceeded。
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-c", "import sys; sys.stdout.write('A' * 4096)"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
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
        .kill_on_drop(true);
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
            .kill_on_drop(true);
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

        let Some(python) = detect_local_python3().await else {
            return;
        };

        // 1) prepare_dispatch 拒绝 -> BeforeDispatch
        let mut cmd = crate::process::hidden_tokio_command(python);
        cmd.args(["-c", "import sys; sys.stdout.write(sys.stdin.read())"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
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
            .kill_on_drop(true);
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
            .kill_on_drop(true);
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
