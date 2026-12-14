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
    use std::fs;
    use std::path::{Path, PathBuf};

    /// 全部必须经 `crate::wsl_python` `stdin` 传输的嵌入式 `.py` 脚本清单（禁止任何直接 `-c` 内联）。
    const REQUIRED_STDIN_TRANSPORT_SCRIPTS: &[&str] = &[
        "native_delete.py",
        "wsl_skill_store.py",
        "claude_usage_stats.py",
        "claude_config_file.py",
        "wsl_request_timing.py",
        "wsl_mcp_file.py",
        "wsl_discover.py",
    ];

    fn is_test_only_rs_path(src_root: &Path, path: &Path) -> bool {
        if path.file_name().and_then(|n| n.to_str()) == Some("tests.rs") {
            return true;
        }
        let Ok(rel) = path.strip_prefix(src_root) else {
            return false;
        };
        rel.components()
            .any(|c| c.as_os_str().to_str() == Some("tests"))
    }

    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    /// 剥离 Rust 行注释与块注释，保留原字符串内容以便扫描代码中的 `include_str!(...)` 调用。
    fn strip_rust_comments(source: &str) -> String {
        let bytes = source.as_bytes();
        let len = bytes.len();
        let mut out = String::with_capacity(len);
        let mut i = 0usize;
        while i < len {
            if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
                i += 2;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                let mut depth = 1usize;
                i += 2;
                while i < len && depth > 0 {
                    if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        if bytes[i] == b'\n' {
                            out.push('\n');
                        }
                        i += 1;
                    }
                }
                continue;
            }
            // 原样保留 Rust 原始字符串 `r"..."` / `r#"..."#` / `br#"..."#`（避免把内部 `//` 或 `"` 误判）。
            let raw_prefix = if bytes[i] == b'b' && i + 1 < len && bytes[i + 1] == b'r' {
                Some(2usize)
            } else if bytes[i] == b'r' {
                Some(1usize)
            } else {
                None
            };
            if let Some(prefix_len) = raw_prefix {
                let prev_is_ident =
                    i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
                if !prev_is_ident {
                    let mut j = i + prefix_len;
                    let mut hashes = 0usize;
                    while j < len && bytes[j] == b'#' {
                        hashes += 1;
                        j += 1;
                    }
                    if j < len && bytes[j] == b'"' {
                        j += 1;
                        let start = i;
                        let mut found_end = false;
                        while j < len {
                            if bytes[j] == b'"' {
                                let mut k = j + 1;
                                let mut matched = 0usize;
                                while matched < hashes && k < len && bytes[k] == b'#' {
                                    matched += 1;
                                    k += 1;
                                }
                                if matched == hashes {
                                    out.push_str(&source[start..k]);
                                    i = k;
                                    found_end = true;
                                    break;
                                }
                            }
                            let ch = source[j..].chars().next().unwrap();
                            j += ch.len_utf8();
                        }
                        if found_end {
                            continue;
                        }
                    }
                }
            }
            // 原样保留普通双引号字符串（避免把字符串内的 `//` 当成注释，同时正确按 UTF-8 步进）。
            if bytes[i] == b'"' {
                let start = i;
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 1;
                        let ch = source[i..].chars().next().unwrap();
                        i += ch.len_utf8();
                    } else if bytes[i] == b'"' {
                        i += 1;
                        break;
                    } else {
                        let ch = source[i..].chars().next().unwrap();
                        i += ch.len_utf8();
                    }
                }
                out.push_str(&source[start..i]);
                continue;
            }
            // 处理字符字面量 `'\"'` / `'\\'`，防止把单引号内的 `"` 当成字符串起始。
            if bytes[i] == b'\'' {
                if i + 2 < len && bytes[i + 1] == b'\\' {
                    let mut j = i + 2;
                    let ch = source[j..].chars().next().unwrap();
                    j += ch.len_utf8();
                    if j < len && bytes[j] == b'\'' {
                        out.push_str(&source[i..=j]);
                        i = j + 1;
                        continue;
                    }
                } else if i + 1 < len && bytes[i + 1] != b'\'' {
                    let ch = source[i + 1..].chars().next().unwrap();
                    let j = i + 1 + ch.len_utf8();
                    if j < len && bytes[j] == b'\'' {
                        out.push_str(&source[i..=j]);
                        i = j + 1;
                        continue;
                    }
                }
            }
            let ch = source[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    }

    #[derive(Debug)]
    struct IncludePySite {
        rs_file: PathBuf,
        py_rel_literal: String,
        py_path: PathBuf,
        py_file_name: String,
        via_stdin_transport: bool,
    }

    /// 判断去掉空白后的同语句前文是否处于 `wsl_python` `stdin` 传输调用的未闭合参数列表内。
    fn has_enclosing_stdin_transport_call(stmt_compact: &str) -> bool {
        for marker in [
            "CachedScript::new(",
            "encode_script_and_stdin_payload(",
            "encode_script_header(",
        ] {
            if let Some(pos) = stmt_compact.rfind(marker) {
                let after_open = &stmt_compact[pos + marker.len()..];
                let mut depth: isize = 1;
                let mut in_str = false;
                let mut escaped = false;
                for ch in after_open.chars() {
                    if in_str {
                        if escaped {
                            escaped = false;
                        } else if ch == '\\' {
                            escaped = true;
                        } else if ch == '"' {
                            in_str = false;
                        }
                        continue;
                    }
                    match ch {
                        '"' => in_str = true,
                        '(' => depth += 1,
                        ')' => {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                if depth > 0 {
                    return true;
                }
            }
        }
        false
    }

    /// 判断字节偏移 `pos` 处是否为 Rust 原始字符串（`r"..."` / `r#"..."#` / `br#"..."#`）起始，
    /// 若是则返回结束偏移（独占）。
    fn scan_raw_string_end(source: &str, pos: usize) -> Option<usize> {
        let bytes = source.as_bytes();
        let len = bytes.len();
        let prefix_len = if pos + 1 < len && bytes[pos] == b'b' && bytes[pos + 1] == b'r' {
            2
        } else if pos < len && bytes[pos] == b'r' {
            1
        } else {
            return None;
        };
        let prev_is_ident =
            pos > 0 && (bytes[pos - 1].is_ascii_alphanumeric() || bytes[pos - 1] == b'_');
        if prev_is_ident {
            return None;
        }
        let mut j = pos + prefix_len;
        let mut hashes = 0usize;
        while j < len && bytes[j] == b'#' {
            hashes += 1;
            j += 1;
        }
        if j >= len || bytes[j] != b'"' {
            return None;
        }
        j += 1;
        while j < len {
            if bytes[j] == b'"' {
                let mut k = j + 1;
                let mut matched = 0usize;
                while matched < hashes && k < len && bytes[k] == b'#' {
                    matched += 1;
                    k += 1;
                }
                if matched == hashes {
                    return Some(k);
                }
            }
            let ch = source[j..].chars().next().unwrap();
            j += ch.len_utf8();
        }
        Some(len)
    }

    /// 扫描普通双引号字符串字面量（或 `b"..."`）的结束偏移（独占）。
    fn scan_quoted_string_end(source: &str, quote_pos: usize) -> usize {
        let bytes = source.as_bytes();
        let len = bytes.len();
        let mut i = quote_pos + 1;
        while i < len {
            if bytes[i] == b'\\' && i + 1 < len {
                i += 1;
                let ch = source[i..].chars().next().unwrap();
                i += ch.len_utf8();
            } else if bytes[i] == b'"' {
                return i + 1;
            } else {
                let ch = source[i..].chars().next().unwrap();
                i += ch.len_utf8();
            }
        }
        len
    }

    /// 扫描字符字面量 `'a'` / `'\''` 的结束偏移（独占），避免误将 `'\"'` 中的 `"` 当成字符串起始。
    fn scan_char_literal_end(source: &str, quote_pos: usize) -> Option<usize> {
        let bytes = source.as_bytes();
        let len = bytes.len();
        if quote_pos + 2 < len && bytes[quote_pos + 1] == b'\\' {
            let mut j = quote_pos + 2;
            let ch = source[j..].chars().next()?;
            j += ch.len_utf8();
            if j < len && bytes[j] == b'\'' {
                return Some(j + 1);
            }
        } else if quote_pos + 1 < len && bytes[quote_pos + 1] != b'\'' {
            let ch = source[quote_pos + 1..].chars().next()?;
            let j = quote_pos + 1 + ch.len_utf8();
            if j < len && bytes[j] == b'\'' {
                return Some(j + 1);
            }
        }
        None
    }

    #[derive(Clone, Copy)]
    enum RustLexStopMode {
        /// 在顶层 `;` 处结束（包含 `;`）；当 `stop_on_top_brace_close` 为真时，也在顶层闭合 `}` 处结束（包含 `}`）。
        ItemBoundary { stop_on_top_brace_close: bool },
        /// 在顶层 `,` 或未配对闭合括号 `)` / `]` / `}` 处结束（不包含终止符）。
        ExprDelimiter,
    }

    /// 跳过 Rust 原始/普通字符串与字符字面量并跟踪 `()` / `[]` / `{}` 嵌套深度，
    /// 按 `mode` 返回终止字节偏移（扫描到末尾仍未命中时返回 `source.len()`）。
    fn scan_rust_balanced_end(source: &str, start: usize, mode: RustLexStopMode) -> usize {
        let bytes = source.as_bytes();
        let len = bytes.len();
        let mut j = start;
        let mut paren = 0usize;
        let mut bracket = 0usize;
        let mut brace = 0usize;
        while j < len {
            if let Some(end) = scan_raw_string_end(source, j) {
                j = end;
                continue;
            }
            if bytes[j] == b'"' {
                j = scan_quoted_string_end(source, j);
                continue;
            }
            if bytes[j] == b'\''
                && let Some(end) = scan_char_literal_end(source, j)
            {
                j = end;
                continue;
            }
            let at_top = paren == 0 && bracket == 0 && brace == 0;
            match bytes[j] {
                b'(' => paren += 1,
                b')' => {
                    if matches!(mode, RustLexStopMode::ExprDelimiter) && at_top {
                        break;
                    }
                    paren = paren.saturating_sub(1);
                }
                b'[' => bracket += 1,
                b']' => {
                    if matches!(mode, RustLexStopMode::ExprDelimiter) && at_top {
                        break;
                    }
                    bracket = bracket.saturating_sub(1);
                }
                b'{' => brace += 1,
                b'}' => {
                    if matches!(mode, RustLexStopMode::ExprDelimiter) && at_top {
                        break;
                    }
                    brace = brace.saturating_sub(1);
                    if let RustLexStopMode::ItemBoundary {
                        stop_on_top_brace_close,
                    } = mode
                        && stop_on_top_brace_close
                        && brace == 0
                        && paren == 0
                        && bracket == 0
                    {
                        j += 1;
                        break;
                    }
                }
                b';' if matches!(mode, RustLexStopMode::ItemBoundary { .. }) && at_top => {
                    j += 1;
                    break;
                }
                b',' if matches!(mode, RustLexStopMode::ExprDelimiter) && at_top => break,
                _ => {}
            }
            j += 1;
        }
        j
    }

    /// 跳过已被剥离注释的源码中的 `#[cfg(test)]` 修饰项（支持 `mod tests { ... }`、`mod tests;`、
    /// 单函数与单语句），确保静态门禁聚焦生产路径而不误报内嵌单元测试。
    fn strip_cfg_test_items(stripped: &str) -> String {
        let bytes = stripped.as_bytes();
        let len = bytes.len();
        let mut out = String::with_capacity(len);
        let mut i = 0usize;
        while i < len {
            if let Some(end) = scan_raw_string_end(stripped, i) {
                out.push_str(&stripped[i..end]);
                i = end;
                continue;
            }
            if bytes[i] == b'"' {
                let end = scan_quoted_string_end(stripped, i);
                out.push_str(&stripped[i..end]);
                i = end;
                continue;
            }
            if bytes[i] == b'\''
                && let Some(end) = scan_char_literal_end(stripped, i)
            {
                out.push_str(&stripped[i..end]);
                i = end;
                continue;
            }
            if bytes[i] == b'#' && i + 1 < len && bytes[i + 1] == b'[' {
                // 提取属性体直到匹配的 `]`
                let mut attr_end = i + 2;
                let mut bracket_depth = 1usize;
                while attr_end < len && bracket_depth > 0 {
                    if let Some(end) = scan_raw_string_end(stripped, attr_end) {
                        attr_end = end;
                    } else if bytes[attr_end] == b'"' {
                        attr_end = scan_quoted_string_end(stripped, attr_end);
                    } else if bytes[attr_end] == b'[' {
                        bracket_depth += 1;
                        attr_end += 1;
                    } else if bytes[attr_end] == b']' {
                        bracket_depth -= 1;
                        attr_end += 1;
                    } else {
                        attr_end += 1;
                    }
                }
                let attr_compact: String = stripped[i + 2..attr_end.saturating_sub(1)]
                    .chars()
                    .filter(|ch| !ch.is_whitespace())
                    .collect();
                if attr_compact == "cfg(test)" {
                    let mut j = attr_end;
                    // 跳过紧随其后的其余属性 `#[...]`
                    loop {
                        while j < len && bytes[j].is_ascii_whitespace() {
                            j += 1;
                        }
                        if j + 1 < len && bytes[j] == b'#' && bytes[j + 1] == b'[' {
                            j += 2;
                            let mut d = 1usize;
                            while j < len && d > 0 {
                                if let Some(end) = scan_raw_string_end(stripped, j) {
                                    j = end;
                                } else if bytes[j] == b'"' {
                                    j = scan_quoted_string_end(stripped, j);
                                } else if bytes[j] == b'[' {
                                    d += 1;
                                    j += 1;
                                } else if bytes[j] == b']' {
                                    d -= 1;
                                    j += 1;
                                } else {
                                    j += 1;
                                }
                            }
                        } else {
                            break;
                        }
                    }
                    // 识别首个关键字判断是语句型（需到 `;` 结束）还是块型（遇 `{...}` 或 `;` 结束）。
                    let kw_start = j;
                    let mut kw_end = j;
                    while kw_end < len
                        && (bytes[kw_end].is_ascii_alphanumeric() || bytes[kw_end] == b'_')
                    {
                        kw_end += 1;
                    }
                    let first_kw = &stripped[kw_start..kw_end];
                    let stop_on_top_brace_close =
                        !matches!(first_kw, "let" | "use" | "const" | "static" | "type");
                    i = scan_rust_balanced_end(
                        stripped,
                        j,
                        RustLexStopMode::ItemBoundary {
                            stop_on_top_brace_close,
                        },
                    );
                    continue;
                }
            }
            let ch = stripped[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    }

    #[derive(Debug)]
    struct DirectPythonCSite {
        rs_file: PathBuf,
        arg_expr: String,
    }

    /// 提取紧跟在 `"-c"` 之后的实参表达式文本（支持 `args(["-c", EXPR])` 与 `.arg("-c").arg(EXPR)`）。
    fn extract_dash_c_argument(code: &str, after_dash_c: usize) -> Option<String> {
        let bytes = code.as_bytes();
        let len = bytes.len();
        let mut i = after_dash_c;
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            return None;
        }
        let expr_start = if bytes[i] == b',' {
            i + 1
        } else if bytes[i] == b')' {
            // 形态：`.arg("-c").arg(EXPR)`
            let mut j = i + 1;
            while j < len && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if !code[j..].starts_with(".arg") {
                return None;
            }
            j += ".arg".len();
            while j < len && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j >= len || bytes[j] != b'(' {
                return None;
            }
            j + 1
        } else {
            return None;
        };
        let mut j = expr_start;
        while j < len && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        let start = j;
        let end = scan_rust_balanced_end(code, start, RustLexStopMode::ExprDelimiter);
        let expr = code[start..end].trim();
        (!expr.is_empty()).then(|| expr.to_owned())
    }

    /// 识别 `python` / `python3` / `python3.x` 及带绝对或相对路径的解释器字面量（如 `/usr/bin/python3`、`python3.12`、`python.exe`）。
    fn is_python_executable_literal(text: &str) -> bool {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return false;
        }
        let base = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
        let lower = base.to_ascii_lowercase();
        let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
        if matches!(stem, "python" | "python3") {
            return true;
        }
        stem.strip_prefix("python3.")
            .is_some_and(|minor| !minor.is_empty() && minor.bytes().all(|b| b.is_ascii_digit()))
    }

    /// 判断去空白后的表达式是否属于受信任的 `wsl_python` 引导表达式：
    /// 仅豁免显式调用 `build_stdin_bootstrap(`，或接收者处于 `wsl_python` / `CachedScript` / 全大写 `*SCRIPT*` 常量命名上下文的 `.bootstrap()`，
    /// 拒绝任意未知对象（如 `fake.bootstrap()` / `evil.bootstrap()`）借同名方法绕过门禁。
    fn is_trusted_bootstrap_expr(expr_compact: &str) -> bool {
        if expr_compact.contains("build_stdin_bootstrap(") {
            return true;
        }
        let Some(pos) = expr_compact.rfind(".bootstrap()") else {
            return false;
        };
        let receiver = expr_compact[..pos].trim_end_matches(')');
        if receiver.contains("wsl_python") || receiver.contains("CachedScript") {
            return true;
        }
        let recv_ident = receiver
            .rsplit(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'))
            .next()
            .unwrap_or("");
        !recv_ident.is_empty()
            && recv_ident.contains("SCRIPT")
            && recv_ident
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    }

    fn is_wsl_python_bootstrap_arg(code: &str, dash_c_pos: usize, arg_expr: &str) -> bool {
        let compact: String = arg_expr.chars().filter(|ch| !ch.is_whitespace()).collect();
        if is_trusted_bootstrap_expr(&compact) {
            return true;
        }
        let ident = compact.trim_start_matches('&');
        let is_plain_ident = !ident.is_empty()
            && ident
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && !ident.as_bytes()[0].is_ascii_digit();
        if !is_plain_ident {
            return false;
        }
        let mut back_start = dash_c_pos.saturating_sub(600);
        while back_start < dash_c_pos && !code.is_char_boundary(back_start) {
            back_start += 1;
        }
        let prefix = &code[back_start..dash_c_pos];
        let binding_pat = format!("let{ident}=");
        let compact_prefix: String = prefix.chars().filter(|ch| !ch.is_whitespace()).collect();
        if let Some(pos) = compact_prefix.rfind(&binding_pat) {
            let rhs = &compact_prefix[pos + binding_pat.len()..];
            let stmt = rhs.split(';').next().unwrap_or(rhs);
            return is_trusted_bootstrap_expr(stmt);
        }
        false
    }

    /// 检查两个词法位置之间是否跨出了当前代码块闭合 `}`（净深度跌破 0）。
    fn exits_enclosing_block(between: &str) -> bool {
        let mut depth: isize = 0;
        for b in between.bytes() {
            match b {
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth < 0 {
                        return true;
                    }
                }
                _ => {}
            }
        }
        false
    }

    /// 扫描所有生产 `.rs` 文件中直接给 `python` / `python3` / `python3.x`（含绝对路径形态）传入 `"-c"`
    /// 且实参并非受信任 `wsl_python` 引导表达式的调用点。
    fn scan_direct_python_c_sites(src_root: &Path) -> Vec<DirectPythonCSite> {
        let mut rs_files = Vec::new();
        collect_rs_files(src_root, &mut rs_files);
        rs_files.sort();

        let self_file = src_root.join("wsl_python.rs");
        let mut violations = Vec::new();
        for rs_file in rs_files {
            if rs_file == self_file || is_test_only_rs_path(src_root, &rs_file) {
                continue;
            }
            let raw = fs::read_to_string(&rs_file)
                .unwrap_or_else(|err| panic!("无法读取 {}: {err}", rs_file.display()));
            let stripped = strip_rust_comments(&raw);
            let prod = strip_cfg_test_items(&stripped);
            // 先收集所有顶层（非原始字符串内部）双引号字面量的 (start, end, unquoted_text)。
            let bytes = prod.as_bytes();
            let len = bytes.len();
            let mut string_tokens: Vec<(usize, usize, &str)> = Vec::new();
            let mut i = 0usize;
            while i < len {
                if let Some(end) = scan_raw_string_end(&prod, i) {
                    i = end;
                    continue;
                }
                if bytes[i] == b'"' {
                    let end = scan_quoted_string_end(&prod, i);
                    if end >= i + 2 {
                        string_tokens.push((i, end, &prod[i + 1..end - 1]));
                    }
                    i = end;
                    continue;
                }
                if bytes[i] == b'\''
                    && let Some(end) = scan_char_literal_end(&prod, i)
                {
                    i = end;
                    continue;
                }
                i += 1;
            }
            for (idx, &(_py_start, py_end, text)) in string_tokens.iter().enumerate() {
                if !is_python_executable_literal(text) {
                    continue;
                }
                // 放宽查找范围至 1024 字节且最多 6 条同块语句（不跨当前代码块闭合 `}`），
                // 防止在 `.env(...)` / 多参数链超过 260 字节后逃逸门禁。
                for &(c_start, c_end, c_text) in &string_tokens[idx + 1..] {
                    if c_start > py_end + 1024 {
                        break;
                    }
                    let between = &prod[py_end..c_start];
                    if exits_enclosing_block(between)
                        || between.bytes().filter(|&b| b == b';').count() > 6
                    {
                        break;
                    }
                    if c_text != "-c" {
                        continue;
                    }
                    // 仅识别实参位置的 `"-c"`（前一个非空白字符为 `,` / `[` / `(`），避免匹配比较运算 `== "-c"`。
                    let prev_non_ws = prod[..c_start]
                        .bytes()
                        .rev()
                        .find(|b| !b.is_ascii_whitespace());
                    if !matches!(prev_non_ws, Some(b',' | b'[' | b'(')) {
                        continue;
                    }
                    let Some(arg_expr) = extract_dash_c_argument(&prod, c_end) else {
                        continue;
                    };
                    if !is_wsl_python_bootstrap_arg(&prod, c_start, &arg_expr) {
                        violations.push(DirectPythonCSite {
                            rs_file: rs_file.clone(),
                            arg_expr,
                        });
                    }
                    break;
                }
            }
        }
        violations
    }

    fn scan_include_str_py_sites(src_root: &Path) -> Vec<IncludePySite> {
        let mut rs_files = Vec::new();
        collect_rs_files(src_root, &mut rs_files);
        rs_files.sort();

        let self_file = src_root.join("wsl_python.rs");
        let mut sites = Vec::new();
        for rs_file in rs_files {
            if rs_file == self_file || is_test_only_rs_path(src_root, &rs_file) {
                continue;
            }
            let raw = fs::read_to_string(&rs_file)
                .unwrap_or_else(|err| panic!("无法读取 {}: {err}", rs_file.display()));
            let stripped = strip_cfg_test_items(&strip_rust_comments(&raw));
            let mut cursor = 0usize;
            while let Some(rel_idx) = stripped[cursor..].find("include_str!") {
                let macro_start = cursor + rel_idx;
                let mut idx = macro_start + "include_str!".len();
                let tail = &stripped[idx..];
                let ws_len = tail.len() - tail.trim_start().len();
                idx += ws_len;
                if !stripped[idx..].starts_with('(') {
                    cursor = macro_start + "include_str!".len();
                    continue;
                }
                idx += 1;
                let after_open = &stripped[idx..];
                let ws_len2 = after_open.len() - after_open.trim_start().len();
                idx += ws_len2;
                if !stripped[idx..].starts_with('"') {
                    cursor = idx;
                    continue;
                }
                idx += 1;
                let lit_start = idx;
                let Some(lit_end_rel) = stripped[lit_start..].find('"') else {
                    break;
                };
                let lit_end = lit_start + lit_end_rel;
                let literal = &stripped[lit_start..lit_end];
                cursor = lit_end + 1;
                if !literal.ends_with(".py") {
                    continue;
                }
                // 提取 `include_str!` 之前最多 160 字节的同语句上下文，识别是否已通过 `wsl_python` `stdin` 原语封装；
                // 遇到语句/块边界 `;`、`{`、`}` 立即截断回溯窗口，杜绝前一条 `CachedScript::new(...)` 误豁免后一条裸 `include_str!`。
                let mut prefix_start = macro_start.saturating_sub(160);
                while prefix_start < macro_start && !stripped.is_char_boundary(prefix_start) {
                    prefix_start += 1;
                }
                let prefix_window = &stripped[prefix_start..macro_start];
                let stmt_prefix = match prefix_window.rfind([';', '{', '}']) {
                    Some(boundary) => &prefix_window[boundary + 1..],
                    None => prefix_window,
                };
                let prefix_compact: String = stmt_prefix
                    .chars()
                    .filter(|ch| !ch.is_whitespace())
                    .collect();
                let via_stdin_transport = has_enclosing_stdin_transport_call(&prefix_compact);
                let py_path = rs_file
                    .parent()
                    .expect("Rust source file should have a parent directory")
                    .join(literal);
                let py_file_name = py_path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or(literal)
                    .to_owned();
                sites.push(IncludePySite {
                    rs_file: rs_file.clone(),
                    py_rel_literal: literal.to_owned(),
                    py_path,
                    py_file_name,
                    via_stdin_transport,
                });
            }
        }
        sites
    }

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
        for label in REQUIRED_STDIN_TRANSPORT_SCRIPTS {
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
    fn decode_utf16le_bytes_handles_bom_nul_and_odd_length() {
        let encode = |text: &str, with_bom: bool, extra: Option<u8>| -> Vec<u8> {
            let mut out = if with_bom {
                vec![0xFF, 0xFE]
            } else {
                Vec::new()
            };
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            if let Some(byte) = extra {
                out.push(byte);
            }
            out
        };

        for (bytes, expected) in [
            (Vec::new(), ""),
            (vec![0x41], ""),
            (vec![0xFF, 0xFE], ""),
            (vec![0xFF, 0xFE, 0x41], ""),
            (
                encode("Wsl/Service/WSAENOBUFS 内存不足", true, None),
                "Wsl/Service/WSAENOBUFS 内存不足",
            ),
            (encode("\u{feff}ok", true, None), "ok"),
            (
                encode("错误代码: Wsl/E_ABORT", false, None),
                "错误代码: Wsl/E_ABORT",
            ),
            (encode("Wsl/OK\0\0", true, None), "Wsl/OK\0\0"),
            (encode("Wsl/OK\0", false, None), "Wsl/OK\0"),
            (encode("abc中文", true, Some(0x7F)), "abc中文"),
            (encode("Wsl/OK", false, Some(0x42)), "Wsl/OK"),
        ] {
            assert_eq!(decode_utf16le_bytes(&bytes), expected);
        }

        // `decode_wsl_text` 在复用 `decode_utf16le_bytes` 后仍负责裁剪末尾 `\0`。
        assert_eq!(decode_wsl_text(&encode("Wsl/OK\0\0", true, None)), "Wsl/OK");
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

    #[test]
    fn static_gate_embedded_python_cli_length_and_stdin_migration() {
        let src_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let sites = scan_include_str_py_sites(&src_root);
        assert!(
            !sites.is_empty(),
            "静态扫描未在 {} 中发现任何 include_str!(*.py)，请检查扫描器",
            src_root.display()
        );

        // 1) 确认全部已知嵌入式 `.py` 脚本均已迁移到 `crate::wsl_python` `stdin` 传输，且绝无残留直接 `-c` 内联。
        for required in REQUIRED_STDIN_TRANSPORT_SCRIPTS {
            let matching: Vec<&IncludePySite> = sites
                .iter()
                .filter(|site| site.py_file_name == *required)
                .collect();
            assert!(
                !matching.is_empty(),
                "未找到已迁移脚本 {required} 的 include_str! 引用"
            );
            for site in matching {
                assert!(
                    site.via_stdin_transport,
                    "嵌入式脚本 {}（位于 {}）禁止直接作为 `-c` 命令行参数传递，必须通过 `crate::wsl_python::CachedScript` 经 stdin 传输",
                    site.py_rel_literal,
                    site.rs_file.display()
                );
            }
        }

        // 2) 全量生产 `include_str!("*.py")` 均必须经 `crate::wsl_python` `stdin` 传输，零裸 `-c` 例外。
        for site in &sites {
            assert!(
                site.via_stdin_transport,
                "嵌入式脚本 {}（引用自 {}）禁止裸 include_str! 直接走 `-c`，必须通过 `crate::wsl_python::CachedScript` 经 stdin 传输",
                site.py_path.display(),
                site.rs_file.display()
            );
        }

        // 3) 全量生产代码中禁止任何模块直接给 `python3 -c` / `python -c` 传入非 `wsl_python` 引导表达式的内联脚本或常量。
        let direct_violations = scan_direct_python_c_sites(&src_root);
        assert!(
            direct_violations.is_empty(),
            "检测到绕过 `crate::wsl_python` 直接向 `python3 -c` 传入内联脚本/非引导实参的调用点：{direct_violations:#?}"
        );
    }

    #[test]
    fn static_gate_blocks_direct_python_c_inline_scripts_and_allows_wsl_python_bootstrap() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(
            dir.path().join("allowed.rs"),
            r##"
fn ok_via_bootstrap() {
    let mut command = make_cmd();
    Claude::wsl_login_exec(&mut command, "python3");
    let bootstrap = SCRIPT.bootstrap();
    command.args(["-I", "-c", &bootstrap]);
}
fn ok_inline_bootstrap() {
    let mut command = make_cmd();
    command.args(["--exec", "python3", "-c", &crate::wsl_python::build_stdin_bootstrap("demo.py")]);
}
fn ok_raw_string_mention() {
    const BODY: &str = r#"PY_RUNNERS = {"python", "python3"}; PY_REJECT = {"-c", "-m"}"#;
    let _ = BODY;
}
#[cfg(test)]
mod tests {
    fn test_only_inline_python() {
        let mut cmd = make_cmd();
        cmd.args(["python3", "-c", "print('test only')"]);
    }
}
"##,
        )
        .expect("write allowed.rs");
        fs::write(
            dir.path().join("forbidden.rs"),
            r#"
fn bad_const_script() {
    let mut cmd = make_cmd();
    cmd.args(["--exec", "python3", "-u", "-c", SCRIPT]);
}
fn bad_literal_script() {
    let mut cmd = make_cmd();
    cmd.arg("python3").arg("-c").arg("import sys; print(1)");
}
fn bad_login_exec_script() {
    let mut cmd = make_cmd();
    Claude::wsl_login_exec(&mut cmd, "python3");
    cmd.args(["-c", INLINE_SCRIPT]);
}
fn bad_abs_path_python3() {
    let mut cmd = make_cmd();
    cmd.args(["/usr/bin/python3", "-c", ABS_PATH_SCRIPT]);
}
fn bad_versioned_python3_12() {
    let mut cmd = make_cmd();
    cmd.args(["/usr/local/bin/python3.12", "-u", "-c", PY312_SCRIPT]);
}
fn bad_long_gap_over_260_bytes() {
    let mut cmd = make_cmd();
    cmd.arg("python3");
    cmd.env("ELVES_LONG_ENV_KEY_ONE", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    cmd.env("ELVES_LONG_ENV_KEY_TWO", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    cmd.env("ELVES_LONG_ENV_KEY_THREE", "cccccccccccccccccccccccccccccccccccccccccccccccccccc");
    cmd.env("ELVES_LONG_ENV_KEY_FOUR", "dddddddddddddddddddddddddddddddddddddddddddddddddddd");
    cmd.args(["-c", FAR_SCRIPT]);
}
fn bad_untrusted_bootstrap_method() {
    let mut cmd = make_cmd();
    let boot = fake_helper.bootstrap();
    cmd.args(["python3", "-c", &boot]);
}
fn bad_inline_untrusted_bootstrap() {
    let mut cmd = make_cmd();
    cmd.args(["python3", "-c", &evil.bootstrap()]);
}
"#,
        )
        .expect("write forbidden.rs");

        let violations = scan_direct_python_c_sites(dir.path());
        assert_eq!(
            violations.len(),
            8,
            "应精准捕获全部 8 处绕过 wsl_python 的直接 python -c 调用，实际：{violations:#?}"
        );
        assert!(
            violations
                .iter()
                .all(|v| v.rs_file.ends_with("forbidden.rs"))
        );
        assert!(violations.iter().any(|v| v.arg_expr == "SCRIPT"));
        assert!(violations.iter().any(|v| v.arg_expr.contains("import sys")));
        assert!(violations.iter().any(|v| v.arg_expr == "INLINE_SCRIPT"));
        assert!(violations.iter().any(|v| v.arg_expr == "ABS_PATH_SCRIPT"));
        assert!(violations.iter().any(|v| v.arg_expr == "PY312_SCRIPT"));
        assert!(violations.iter().any(|v| v.arg_expr == "FAR_SCRIPT"));
        assert!(violations.iter().any(|v| v.arg_expr == "&boot"));
        assert!(violations.iter().any(|v| v.arg_expr == "&evil.bootstrap()"));
    }

    #[test]
    fn static_gate_does_not_leak_cached_script_exemption_across_statements() {
        let dir = tempfile::tempdir().expect("tempdir");
        let sample_rs = dir.path().join("sample.rs");
        fs::write(
            &sample_rs,
            r#"
static OK: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new("ok.py", include_str!("ok.py"));
const B: &str = include_str!("huge.py");
fn block_boundary() {
    let _ = crate::wsl_python::CachedScript::new("blk.py", include_str!("blk.py"));
    {
        let _bare = include_str!("block_huge.py");
    }
}
fn closed_block_boundary() {
    { crate::wsl_python::CachedScript::new("inner.py", include_str!("inner.py")) }
    let _after_brace = include_str!("after_brace_huge.py");
}
fn tuple_closed_call() {
    let _pair = (
        crate::wsl_python::CachedScript::new("tup.py", include_str!("tup.py")),
        include_str!("tuple_huge.py"),
    );
}
"#,
        )
        .expect("write sample.rs");

        let sites = scan_include_str_py_sites(dir.path());
        let flag = |name: &str| {
            sites
                .iter()
                .find(|s| s.py_file_name == name)
                .unwrap_or_else(|| panic!("未扫描到 {name}"))
                .via_stdin_transport
        };

        assert!(
            flag("ok.py"),
            "CachedScript::new 内的 ok.py 应识别为经 stdin 传输"
        );
        assert!(
            flag("blk.py"),
            "CachedScript::new 内的 blk.py 应识别为经 stdin 传输"
        );
        assert!(
            flag("inner.py"),
            "CachedScript::new 内的 inner.py 应识别为经 stdin 传输"
        );
        assert!(
            flag("tup.py"),
            "CachedScript::new 内的 tup.py 应识别为经 stdin 传输"
        );

        assert!(
            !flag("huge.py"),
            "相邻前一条 CachedScript::new 语句不得跨 `;` 误豁免后一条裸 include_str!(\"huge.py\")"
        );
        assert!(
            !flag("block_huge.py"),
            "不得跨 `{{` 块边界误豁免裸 include_str!(\"block_huge.py\")"
        );
        assert!(
            !flag("after_brace_huge.py"),
            "不得跨 `}}` 块边界误豁免裸 include_str!(\"after_brace_huge.py\")"
        );
        assert!(
            !flag("tuple_huge.py"),
            "已闭合的 CachedScript::new(...) 不得误豁免同语句后续裸 include_str!(\"tuple_huge.py\")"
        );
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

    #[test]
    fn scan_rust_balanced_end_handles_item_and_expr_boundaries() {
        let cases: &[(&str, RustLexStopMode, &str)] = &[
            (
                r##"fn t() { let a = r#"};"#; let b = "};\""; let c = '}'; } fn keep() {}"##,
                RustLexStopMode::ItemBoundary {
                    stop_on_top_brace_close: true,
                },
                r##"fn t() { let a = r#"};"#; let b = "};\""; let c = '}'; }"##,
            ),
            (
                "mod tests; fn keep() {}",
                RustLexStopMode::ItemBoundary {
                    stop_on_top_brace_close: true,
                },
                "mod tests;",
            ),
            (
                "const X: usize = { 1 + 2 }; fn keep() {}",
                RustLexStopMode::ItemBoundary {
                    stop_on_top_brace_close: false,
                },
                "const X: usize = { 1 + 2 };",
            ),
            (
                r##"call(a, [1, 2], { let k = r#"),]"#; k }), next_arg"##,
                RustLexStopMode::ExprDelimiter,
                r##"call(a, [1, 2], { let k = r#"),]"#; k })"##,
            ),
            (
                r#"foo("a,)\"", ')', [1, 2])) + 1"#,
                RustLexStopMode::ExprDelimiter,
                r#"foo("a,)\"", ')', [1, 2])"#,
            ),
            (
                "arr_elem] + trailing",
                RustLexStopMode::ExprDelimiter,
                "arr_elem",
            ),
            (
                "block_elem} + trailing",
                RustLexStopMode::ExprDelimiter,
                "block_elem",
            ),
            (
                "unterminated(1, 2",
                RustLexStopMode::ExprDelimiter,
                "unterminated(1, 2",
            ),
        ];
        for (source, mode, expected_prefix) in cases {
            let end = scan_rust_balanced_end(source, 0, *mode);
            assert_eq!(&source[..end], *expected_prefix, "source={source}");
        }
    }
}
