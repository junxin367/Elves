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

/// 并发驱动 `stdin` 写入、`stdout` 有界读取与 `stderr` 截断排空，并将全过程纳入超时保护：
/// - 杜绝 Base64 脚本超过 Windows 64 KiB 管道缓冲时先同步 `write_all` 引发的死锁；
/// - 写 `stdin` 容忍子进程提前退出导致的 `BrokenPipe` / `ERROR_NO_DATA (232)`，以继续采集真实 `stderr` 诊断与退出码；
/// - `stdout` 超出 `max_stdout_bytes` 时立即中断返回 `RunError::StdoutLimitExceeded`，并经 `kill_on_drop` 清理子进程；
/// - `stderr` 读取前 `max_stderr_bytes` 诊断字节后继续排空至 EOF，避免子进程写满 OS 管道阻塞退出。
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
    tokio::time::timeout(timeout, async move {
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
        Ok(RunOutput {
            status,
            stdout: stdout_bytes,
            stderr: stderr_bytes,
        })
    })
    .await
    .map_err(|_| RunError::Timeout(timeout))?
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

/// 解码 `wsl.exe` 及其内部 Linux 进程输出：
/// 自动识别带 BOM 或无 BOM 的 UTF-16LE `wsl.exe` 系统报错（如 `Wsl/Service/WSAENOBUFS`），
/// 否则按 UTF-8 lossy 解码，避免异常信息乱码或静默丢失。
pub(crate) fn decode_wsl_text(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if is_likely_utf16le(bytes) {
        let body = bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes);
        let units: Vec<u16> = body
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units)
            .trim_start_matches('\u{feff}')
            .trim_end_matches('\0')
            .to_owned();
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

    /// 直接走 `-c` 传递的嵌入式 `.py` 脚本在按最坏 Windows CRLF 折算后的 UTF-16 码元上限：
    /// 远低于 Windows `CreateProcessW` 的 32,767 硬上限，为 `wsl.exe` 包装参数、发行版名与引号转义留足安全裕度。
    const INLINE_PYTHON_CLI_UTF16_LIMIT: usize = 24_000;

    /// 明确禁止再直接内联进 `-c` 参数的大型 WSL Python 脚本（必须经 `crate::wsl_python` `stdin` 传输）。
    const REQUIRED_STDIN_TRANSPORT_SCRIPTS: &[&str] = &[
        "native_delete.py",
        "wsl_skill_store.py",
        "claude_usage_stats.py",
    ];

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

    fn scan_include_str_py_sites(src_root: &Path) -> Vec<IncludePySite> {
        let mut rs_files = Vec::new();
        collect_rs_files(src_root, &mut rs_files);
        rs_files.sort();

        let self_file = src_root.join("wsl_python.rs");
        let mut sites = Vec::new();
        for rs_file in rs_files {
            if rs_file == self_file {
                continue;
            }
            let raw = fs::read_to_string(&rs_file)
                .unwrap_or_else(|err| panic!("无法读取 {}: {err}", rs_file.display()));
            let stripped = strip_rust_comments(&raw);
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

    /// 按最坏 Windows CRLF (`\r\n`) 行尾估算 `CreateProcessW` 命令行 UTF-16 码元数。
    fn crlf_utf16_len(source: &str) -> usize {
        let normalized = source.replace("\r\n", "\n");
        let lf_count = normalized.bytes().filter(|&b| b == b'\n').count();
        normalized.encode_utf16().count() + lf_count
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

        // 1) 确认三大脚本均已迁移到 `crate::wsl_python` `stdin` 传输，且绝无残留直接 `-c` 内联。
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
                    "大型脚本 {}（位于 {}）禁止直接作为 `-c` 命令行参数传递，必须通过 `crate::wsl_python::CachedScript` 经 stdin 传输",
                    site.py_rel_literal,
                    site.rs_file.display()
                );
            }
        }

        // 2) 其余仍直接走 `-c` 的内嵌 `.py` 脚本，即便按最坏 Windows CRLF 折算 UTF-16 长度也必须严格 <= 24,000。
        for site in &sites {
            if site.via_stdin_transport {
                continue;
            }
            let py_source = fs::read_to_string(&site.py_path).unwrap_or_else(|err| {
                panic!(
                    "无法读取 {} 引用的嵌入式脚本 {}: {err}",
                    site.rs_file.display(),
                    site.py_path.display()
                )
            });
            let utf16_crlf = crlf_utf16_len(&py_source);
            assert!(
                utf16_crlf <= INLINE_PYTHON_CLI_UTF16_LIMIT,
                "嵌入式脚本 {}（引用自 {}）按 Windows CRLF 折算长度已达 {utf16_crlf} UTF-16 码元，\
                 超过安全门禁上限 {INLINE_PYTHON_CLI_UTF16_LIMIT}（逼近 CreateProcessW 32,767 硬上限）；\
                 请迁移至 `crate::wsl_python::CachedScript` 经 stdin 传输",
                site.py_path.display(),
                site.rs_file.display()
            );
        }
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
}
