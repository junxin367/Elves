mod anthropic_images;
pub mod app_paths;
pub mod assets;
pub mod cache_expiry;
pub mod ccs_import;
pub mod cli_wrapper;
pub mod codex_home;
pub mod codex_sqlite;
pub mod compaction_cache;
pub mod debug_baseline;
pub mod desktop_launch;
pub mod diagnostic_log;
pub mod env_conflicts;
pub mod fast_exec;
pub mod gateway;
pub mod harness_callbacks;
pub mod http_client;
pub mod lan_proxy;
pub mod layered_compaction;
pub mod legacy_migration;
pub mod local_proxy_service;
mod log_limits;
pub mod macos_env;
pub mod model_capabilities;
pub mod model_catalog;
pub mod models;
pub mod paths;
pub mod ports;
pub mod process;
pub mod protocol_proxy;
pub mod protocol_server;
pub mod proxy;
pub mod proxy_log;
pub mod relay_config;
pub mod relay_rotation;
pub mod remote_ssh;
pub mod request_headers;
pub mod settings;
pub mod tool_runtime;
pub mod upstream_worktree;
pub mod version;
pub mod window_state;
#[cfg(windows)]
pub mod windows_integration;

use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

/// 返回当前 Unix 毫秒时间戳（`u64`，时钟早于纪元归 0，溢出饱和）。
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// 返回当前 Unix 毫秒时间戳（`i64`，时钟早于纪元归 0，溢出饱和）。
pub fn now_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// 返回当前 Unix 秒级时间戳（`u64`，系统时间早于 `UNIX_EPOCH` 归 0）。
pub fn unix_now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 计算字节切片的 64 位小写 SHA-256 十六进制摘要。
pub fn sha256_hex(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

/// 判断 `std::io::Error` 是否表示文件被占用或锁定（Windows 共享/锁冲突错误码 `32` / `33`，或 `ErrorKind::PermissionDenied`）。
pub fn is_file_locked_error(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(32 | 33))
        || error.kind() == std::io::ErrorKind::PermissionDenied
}

/// 针对瞬态文件占用/共享锁（如 Windows Defender 扫描或外部 CLI 并发刷新配置）的有界退避间隔（总上限 185ms）。
const FILE_LOCK_RETRY_BACKOFF_MS: &[u64] = &[10, 25, 50, 100];

/// 在命中 `is_file_locked_error` 时按短有界退避自动重试文件 I/O 操作；非锁类错误（如 `NotFound`）立即原样返回。
pub fn retry_on_file_locked<T>(mut op: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    let mut attempt = 0usize;
    loop {
        match op() {
            Ok(value) => return Ok(value),
            Err(error)
                if attempt < FILE_LOCK_RETRY_BACKOFF_MS.len() && is_file_locked_error(&error) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(
                    FILE_LOCK_RETRY_BACKOFF_MS[attempt],
                ));
                attempt += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

/// 读取文件完整字节并在遇到瞬态共享锁/占用错误时有界退避重试。
pub fn read_bytes_with_lock_retry(path: &std::path::Path) -> std::io::Result<Vec<u8>> {
    retry_on_file_locked(|| std::fs::read(path))
}

fn replace_file_once(temp_path: &std::path::Path, path: &std::path::Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };
        use windows::core::PCWSTR;

        let source = temp_path
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        let target = path
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        unsafe {
            MoveFileExW(
                PCWSTR(source.as_ptr()),
                PCWSTR(target.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
            .map_err(|err| {
                let raw = err.code().0 as u32;
                if (raw & 0xFFFF_0000) == 0x8007_0000 {
                    std::io::Error::from_raw_os_error((raw & 0xFFFF) as i32)
                } else {
                    std::io::Error::other(err)
                }
            })
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(temp_path, path)
    }
}

/// 原子替换目标文件（Windows 使用 `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` 并保留原始 Win32 错误码），
/// 遇到瞬态共享锁或杀软占用时按有界退避自动重试。
pub fn replace_file_with_lock_retry(
    temp_path: &std::path::Path,
    path: &std::path::Path,
) -> std::io::Result<()> {
    retry_on_file_locked(|| replace_file_once(temp_path, path))
}

/// 读取路径对应文件或目录的修改时间（`SystemTime`）；元数据不可读或平台不支持修改时间时返回 `None`。
pub fn file_modified_time(path: &std::path::Path) -> Option<SystemTime> {
    std::fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
}

/// 从文件元数据读取自 `UNIX_EPOCH` 起的修改时间（纳秒）；平台不支持修改时间或时间早于 `UNIX_EPOCH` 时返回 `0`。
pub fn metadata_mtime_nanos(meta: &std::fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// 判断字符串是否为规范的 36 位小写连字符 UUID（如 `550e8400-e29b-41d4-a716-446655440000`）；
/// 拒绝大写十六进制、无连字符、大括号包裹及 `urn:uuid:` 等非规范格式。
pub fn is_canonical_uuid(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|value| value.hyphenated().to_string() == id)
}

/// 按空白字符拆分命令行字符串，支持双引号包裹含空白的参数：
/// - 空串或纯空白返回空 `Vec`；
/// - 成对空引号 `""` 会产生一个空字符串 token；
/// - 保留双引号内部的全部空白字符，双引号本身不保留；
/// - 未闭合双引号持续收集至输入末尾；
/// - 反斜杠按普通字符处理，不执行转义。
pub fn command_line_tokens(command_line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut has_token = false;
    for ch in command_line.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_token = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    tokens.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            c => {
                current.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        tokens.push(current);
    }
    tokens
}

/// IEEE 754 双精度浮点数可精确表示的最大安全整数（`2^53 - 1`，即 JavaScript `Number.MAX_SAFE_INTEGER`）。
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// 校验可选的 JSON 数值是否为非负安全整数（`0..=MAX_SAFE_INTEGER`）：
/// - 输入为 `None`、布尔值、浮点数（含 `1.0` 等带小数点或指数形式的浮点 JSON 数值）或非数字类型时返回 `None`；
/// - 整数小于 `0` 或大于 `MAX_SAFE_INTEGER`（含超出 `i64` 范围的无符号整数如 `u64::MAX`）时返回 `None`；
/// - 合法非负安全整数返回 `Some(n)`。
pub fn valid_safe_int(value: Option<&serde_json::Value>) -> Option<i64> {
    let v = value?;
    if v.is_boolean() || v.is_f64() {
        return None;
    }
    let n = v.as_i64()?;
    (0..=MAX_SAFE_INTEGER).contains(&n).then_some(n)
}

/// 剥离 Windows 扩展长度路径前缀（`\\?\` 与 `\\?\UNC\`），还原为常规路径：
/// - 当 `windows_only` 为 `true` 且当前编译目标不是 Windows（`!cfg!(windows)`）时，直接返回原路径副本；
/// - 若路径以 `\\?\UNC\` 开头，还原为常规 UNC 路径 `\\<rest>`；
/// - 若路径以 `\\?\` 开头，去掉前缀返回 `<rest>`；
/// - 不含上述前缀时返回原路径副本（保留原始 `OsString` 字节，不做有损替换）。
pub fn strip_verbatim_prefix(path: &std::path::Path, windows_only: bool) -> std::path::PathBuf {
    if windows_only && !cfg!(windows) {
        return path.to_path_buf();
    }
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        std::path::PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        std::path::PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

/// 规范化用于文件系统路径相等/归属比较的键：
/// 剥离 `\\?\` / `\\?\UNC\`、反斜杠统一为 `/`、去除尾部多余 `/`（保留 `"/"` 与 `":/"`）、
/// Windows 下执行 ASCII 小写化。
pub fn normalized_fs_path_key(path: &std::path::Path) -> String {
    let stripped = strip_verbatim_prefix(path, false);
    let mut text = stripped.to_string_lossy().replace('\\', "/");
    while text.len() > 1 && text.ends_with('/') && !text.ends_with(":/") {
        text.pop();
    }
    #[cfg(windows)]
    {
        text.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        text
    }
}

/// 规范化字符串路径比较键：
/// 先裁剪首尾空白（空白串返回 `""`），再复用 `normalized_fs_path_key`（经 `strip_verbatim_prefix(path, false)`）
/// 剥离 `\\?\` / `\\?\UNC\` 扩展前缀、反斜杠统一为 `/`、去除尾部多余 `/`（保留 `"/"` 与 `":/"`）、
/// Windows 下执行 ASCII 小写化。
pub fn normalize_path_key(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    normalized_fs_path_key(std::path::Path::new(trimmed))
}

/// 剥离字符串路径首尾空白与 Windows 扩展前缀（`\\?\`、`//?/`、`\\?\UNC\`、`//?/UNC/`，不区分大小写），
/// 并将反斜杠统一为 `/`（保留原有尾部 `/`）；若结果属于 WSL UNC 路径
/// （`//wsl.localhost/<distro>[/<tail>]` 或 `//wsl$/<distro>[/<tail>]`，主机前缀不区分大小写且 `<distro>` 非空），
/// 同时返回 `Some((distro, tail))`（保留 `<distro>` 与 `<tail>` 原大小写及尾部 `/`）。
pub fn strip_extended_and_parse_wsl_unc(raw: &str) -> (String, Option<(String, String)>) {
    const EXTENDED_UNC_PREFIX: &str = "//?/unc/";
    const EXTENDED_PREFIX: &str = "//?/";
    const WSL_LOCALHOST_PREFIX: &str = "//wsl.localhost/";
    const WSL_DOLLAR_PREFIX: &str = "//wsl$/";

    let unified = raw.trim().replace('\\', "/");
    let normalized = if unified
        .get(..EXTENDED_UNC_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(EXTENDED_UNC_PREFIX))
    {
        format!("//{}", &unified[EXTENDED_UNC_PREFIX.len()..])
    } else if let Some(rest) = unified.strip_prefix(EXTENDED_PREFIX) {
        rest.to_owned()
    } else {
        unified
    };

    let wsl_rest = if normalized
        .get(..WSL_LOCALHOST_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(WSL_LOCALHOST_PREFIX))
    {
        Some(&normalized[WSL_LOCALHOST_PREFIX.len()..])
    } else if normalized
        .get(..WSL_DOLLAR_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(WSL_DOLLAR_PREFIX))
    {
        Some(&normalized[WSL_DOLLAR_PREFIX.len()..])
    } else {
        None
    };

    let wsl_unc = wsl_rest.and_then(|rest| {
        let mut iter = rest.splitn(2, '/');
        let distro = iter.next().unwrap_or("");
        let tail = iter.next().unwrap_or("");
        (!distro.is_empty()).then(|| (distro.to_owned(), tail.to_owned()))
    });

    (normalized, wsl_unc)
}

/// 判断文件元数据是否表示符号链接或 Windows 重解析点（含 NTFS 目录联接点等 `FILE_ATTRIBUTE_REPARSE_POINT`）。
pub fn is_link_metadata(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_type().is_symlink() || (meta.file_attributes() & 0x0400 != 0)
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// 读取非链接文件或目录元数据时的错误分类。
#[derive(Debug)]
pub enum NonLinkMetadataError {
    /// 调用 `std::fs::symlink_metadata` 失败时的底层 I/O 错误。
    Io(std::io::Error),
    /// 目标是符号链接或 Windows 重解析点（含 NTFS 目录联接点）。
    SymlinkOrReparse,
    /// `require_file_or_dir` 为 `true` 时，目标既不是普通文件也不是普通目录。
    UnsupportedEntryType,
}

/// 读取路径的 `symlink_metadata`，拒绝符号链接及 Windows 重解析点；
/// 当 `require_file_or_dir` 为 `true` 时，额外要求目标必须是普通文件或普通目录。
pub fn read_non_link_metadata(
    path: &std::path::Path,
    require_file_or_dir: bool,
) -> Result<std::fs::Metadata, NonLinkMetadataError> {
    let metadata = std::fs::symlink_metadata(path).map_err(NonLinkMetadataError::Io)?;
    if is_link_metadata(&metadata) {
        return Err(NonLinkMetadataError::SymlinkOrReparse);
    }
    if require_file_or_dir && !metadata.is_file() && !metadata.is_dir() {
        return Err(NonLinkMetadataError::UnsupportedEntryType);
    }
    Ok(metadata)
}

/// 从 JSON 对象指定字段读取 RFC3339 时间戳并解析为自 `UNIX_EPOCH` 起的毫秒数（`u64`）；
/// 当字段缺失、非字符串、格式非法或早于 1970 纪元（负时间戳）时返回 `None`。
pub fn rfc3339_field_ms(entry: &serde_json::Value, field: &str) -> Option<u64> {
    entry
        .get(field)
        .and_then(serde_json::Value::as_str)
        .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
        .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
}

/// 判断字符串是否为指定字节长度 `len` 的 ASCII 十六进制串：
/// - `lowercase_only` 为 `true` 时仅接受 `0..=9` 与小写 `a..=f`；
/// - `lowercase_only` 为 `false` 时同时接受 `0..=9`、`a..=f` 与大写 `A..=F`。
pub fn is_hex_len(value: &str, len: usize, lowercase_only: bool) -> bool {
    value.len() == len
        && if lowercase_only {
            value
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        } else {
            value.bytes().all(|b| b.is_ascii_hexdigit())
        }
}

/// 判断字符串是否为非空、字节长度不超过 `max_len` 的 ASCII 令牌：
/// - `lowercase_only` 为 `true` 时仅允许 `a..=z`、`0..=9` 及 `extra` 中的字节；
/// - `lowercase_only` 为 `false` 时允许 `a..=z`、`A..=Z`、`0..=9` 及 `extra` 中的字节。
pub fn is_ascii_token(value: &str, max_len: usize, lowercase_only: bool, extra: &[u8]) -> bool {
    !value.is_empty()
        && value.len() <= max_len
        && value.bytes().all(|b| {
            if lowercase_only {
                b.is_ascii_lowercase() || b.is_ascii_digit() || extra.contains(&b)
            } else {
                b.is_ascii_alphanumeric() || extra.contains(&b)
            }
        })
}

/// 判断字符串是否为单行、不含控制字符的有效文本：
/// - `reject_blank` 为 `true` 时拒绝空串与纯空白串（`!value.trim().is_empty()`）；
/// - `reject_blank` 为 `false` 时仅拒绝空串（`!value.is_empty()`）；
/// - `max_bytes` 为 `Some(limit)` 时要求 UTF-8 字节长度不超过 `limit`；
/// - 拒绝包含任意 Unicode 控制字符（`char::is_control`）。
pub fn is_single_line_text(value: &str, max_bytes: Option<usize>, reject_blank: bool) -> bool {
    let non_empty = if reject_blank {
        !value.trim().is_empty()
    } else {
        !value.is_empty()
    };
    non_empty
        && max_bytes.is_none_or(|limit| value.len() <= limit)
        && !value.chars().any(char::is_control)
}

/// 将 JSON 值美化序列化为字符串，同时保留原文的换行风格（`\r\n` / `\n`）、UTF-8 BOM 及末尾换行符。
pub fn format_json_preserving_style(original: &str, value: &serde_json::Value) -> String {
    let ending = if original.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut output = serde_json::to_string_pretty(value)
        .expect("JSON 序列化不应失败")
        .replace('\n', ending);
    if original.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    output.push_str(ending);
    output
}

/// 解析兼容 JSONC（UTF-8 BOM、`//` 行注释、`/* ... */` 块注释及对象/数组尾随逗号）的 JSON 值。
/// 标准 JSON 走零拷贝快速路径；仅在直接解析失败时剥离字符串字面量外的注释与合法尾随逗号后重试。
pub fn parse_jsonc_value(input: &str) -> Result<serde_json::Value, serde_json::Error> {
    let raw = input.trim_start_matches('\u{feff}');
    if let Ok(value) = serde_json::from_str(raw) {
        return Ok(value);
    }
    let cleaned = strip_jsonc_for_parse(raw);
    serde_json::from_str(&cleaned)
}

/// 解析可为空的 JSON/JSONC 配置文档：剥离 UTF-8 BOM 后若为空白返回 `{}`，否则按 `allow_jsonc` 决定是否允许注释与尾随逗号。
pub fn parse_json_document_or_empty(
    input: &str,
    allow_jsonc: bool,
) -> Result<serde_json::Value, serde_json::Error> {
    let clean = input.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    if allow_jsonc {
        parse_jsonc_value(clean)
    } else {
        serde_json::from_str(clean)
    }
}

fn strip_jsonc_for_parse(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut no_comments = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut in_string = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            no_comments.push(b);
            if b == b'\\' {
                i += 1;
                if i < bytes.len() {
                    no_comments.push(bytes[i]);
                }
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            no_comments.push(b);
            i += 1;
        } else if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
        } else if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            let mut j = i + 2;
            let mut closed_at = None;
            while j + 1 < bytes.len() {
                if bytes[j] == b'*' && bytes[j + 1] == b'/' {
                    closed_at = Some(j + 2);
                    break;
                }
                j += 1;
            }
            if let Some(next_i) = closed_at {
                no_comments.push(b' ');
                i = next_i;
            } else {
                no_comments.extend_from_slice(&bytes[i..]);
                break;
            }
        } else {
            no_comments.push(b);
            i += 1;
        }
    }

    let mut out = Vec::with_capacity(no_comments.len());
    let mut k = 0;
    let mut in_str = false;
    let mut prev_non_ws: Option<u8> = None;
    while k < no_comments.len() {
        let b = no_comments[k];
        if in_str {
            out.push(b);
            if b == b'\\' {
                k += 1;
                if k < no_comments.len() {
                    out.push(no_comments[k]);
                }
            } else if b == b'"' {
                in_str = false;
                prev_non_ws = Some(b'"');
            }
            k += 1;
            continue;
        }
        if b == b'"' {
            in_str = true;
            out.push(b);
            prev_non_ws = Some(b'"');
            k += 1;
        } else if b == b',' {
            let can_trail = !matches!(prev_non_ws, None | Some(b'{' | b'[' | b',' | b':'));
            let next_non_ws = no_comments[k + 1..]
                .iter()
                .copied()
                .find(|ch| !ch.is_ascii_whitespace());
            if can_trail && matches!(next_non_ws, Some(b'}' | b']')) {
                prev_non_ws = Some(b',');
            } else {
                out.push(b',');
                prev_non_ws = Some(b',');
            }
            k += 1;
        } else {
            out.push(b);
            if !b.is_ascii_whitespace() {
                prev_non_ws = Some(b);
            }
            k += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

/// 提取 JSON 分片数组中各元素的字符串字段 `"text"` 并以 `"\n"` 拼接（不做 `trim()`，忽略缺失或非字符串的 `"text"`）。
pub fn join_json_text_parts(parts: &[serde_json::Value]) -> String {
    parts
        .iter()
        .filter_map(|part| part.get("text").and_then(serde_json::Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 从带缓冲读取器持续丢弃字节直至遇到 `\n`（并消费该 `\n`）、到达 EOF 或超过 `deadline`：
/// - 成功消费到 `\n` 时返回 `Ok(true)`；
/// - 未遇到 `\n`（到达 EOF，或 `deadline` 已到达）时返回 `Ok(false)`；
/// - 底层 `fill_buf` 发生 I/O 错误时透传 `Err`。
pub fn drain_until_newline<R: std::io::BufRead>(
    reader: &mut R,
    deadline: Option<std::time::Instant>,
) -> std::io::Result<bool> {
    while deadline.is_none_or(|limit| std::time::Instant::now() < limit) {
        let rest = reader.fill_buf()?;
        if rest.is_empty() {
            return Ok(false);
        }
        if let Some(nl) = rest.iter().position(|&b| b == b'\n') {
            reader.consume(nl + 1);
            return Ok(true);
        }
        let rlen = rest.len();
        reader.consume(rlen);
    }
    Ok(false)
}

#[cfg(windows)]
pub fn windows_create_no_window() -> u32 {
    windows_integration::CREATE_NO_WINDOW
}

#[cfg(windows)]
pub fn windows_create_hidden_process() -> u32 {
    windows_integration::HIDDEN_PROCESS_FLAGS
}

#[cfg(not(windows))]
pub fn windows_create_hidden_process() -> u32 {
    0
}

#[cfg(windows)]
pub fn windows_activate_process_window(process_id: u32) -> bool {
    windows_integration::activate_process_window(process_id)
}

#[cfg(test)]
mod common_util_tests {
    use super::{
        NonLinkMetadataError, command_line_tokens, drain_until_newline, is_ascii_token, is_hex_len,
        is_single_line_text, normalized_fs_path_key, parse_jsonc_value, read_bytes_with_lock_retry,
        read_non_link_metadata, replace_file_with_lock_retry, retry_on_file_locked,
        strip_extended_and_parse_wsl_unc, strip_verbatim_prefix,
    };
    use std::io;

    #[test]
    fn command_line_tokens_splits_quotes_whitespace_and_literal_backslashes() {
        for (input, expected) in [
            ("", vec![]),
            ("   \t\r\n  ", vec![]),
            (
                "  \"C:\\Program Files\\Elves\\elves.exe\"   --harness-service\t\n--port=45223  ",
                vec![
                    r"C:\Program Files\Elves\elves.exe",
                    "--harness-service",
                    "--port=45223",
                ],
            ),
            (
                r#"cmd "  inner   spaces  " tail"#,
                vec!["cmd", "  inner   spaces  ", "tail"],
            ),
            (r#""""#, vec![""]),
            (
                r#"elves.exe "" --flag """#,
                vec!["elves.exe", "", "--flag", ""],
            ),
            (
                r#"elves.exe "unterminated arg   with spaces"#,
                vec!["elves.exe", "unterminated arg   with spaces"],
            ),
            (r#"""#, vec![""]),
            (
                r#""C:\Program Files\Elves\" --flag a\\b"#,
                vec![r"C:\Program Files\Elves\", "--flag", r"a\\b"],
            ),
            (
                r#"prefix\"quoted value" next"#,
                vec![r"prefix\quoted value", "next"],
            ),
        ] {
            assert_eq!(command_line_tokens(input), expected, "input={input:?}");
        }
    }

    #[test]
    fn strip_verbatim_prefix_handles_extended_unc_plain_platform_and_slash_conversion() {
        use std::path::{Path, PathBuf};

        let win_only = |win: &'static str, non_win: &'static str| {
            if cfg!(windows) { win } else { non_win }
        };
        for (raw, windows_only, expected) in [
            (
                r"\\?\C:\Users\demo\project",
                false,
                r"C:\Users\demo\project",
            ),
            (r"\\?\E:\", false, r"E:\"),
            (
                r"\\?\C:\带空格 目录\文档.md",
                false,
                r"C:\带空格 目录\文档.md",
            ),
            (
                r"\\?\UNC\wsl.localhost\Ubuntu\home\repo",
                false,
                r"\\wsl.localhost\Ubuntu\home\repo",
            ),
            (
                r"\\?\C:\work\catalog.json",
                true,
                win_only(r"C:\work\catalog.json", r"\\?\C:\work\catalog.json"),
            ),
            (
                r"\\?\UNC\srv\share\catalog.json",
                true,
                win_only(
                    r"\\srv\share\catalog.json",
                    r"\\?\UNC\srv\share\catalog.json",
                ),
            ),
            (r"C:\Users\demo\project", false, r"C:\Users\demo\project"),
            (r"\\server\share\dir", true, r"\\server\share\dir"),
            ("/home/user/repo", false, "/home/user/repo"),
            ("", true, ""),
        ] {
            assert_eq!(
                strip_verbatim_prefix(Path::new(raw), windows_only),
                PathBuf::from(expected),
                "raw={raw:?}, windows_only={windows_only}"
            );
        }

        // 无前缀时保留原始 OsString 字节（不做有损 UTF-8 替换）
        #[cfg(windows)]
        {
            use std::ffi::OsString;
            use std::os::windows::ffi::OsStringExt;

            let raw_os = OsString::from_wide(&[b'C' as u16, b':' as u16, b'\\' as u16, 0xD800]);
            let raw_path = PathBuf::from(&raw_os);
            assert_eq!(
                strip_verbatim_prefix(&raw_path, false).as_os_str(),
                raw_os.as_os_str()
            );
        }
        #[cfg(unix)]
        {
            use std::ffi::OsString;
            use std::os::unix::ffi::OsStringExt;

            let raw_os = OsString::from_vec(vec![b'/', b't', b'm', b'p', b'/', 0xFF]);
            let raw_path = PathBuf::from(&raw_os);
            assert_eq!(
                strip_verbatim_prefix(&raw_path, false).as_os_str(),
                raw_os.as_os_str()
            );
        }
    }

    #[test]
    fn normalized_fs_path_key_normalizes_verbatim_slashes_roots_and_case() {
        use std::path::Path;

        let expected = |s: &str| {
            if cfg!(windows) {
                s.to_ascii_lowercase()
            } else {
                s.to_owned()
            }
        };
        for (raw, base) in [
            (r"\\?\C:\Foo\Bar\", "C:/Foo/Bar"),
            (r"\\?\UNC\srv\Share\Sub\", "//srv/Share/Sub"),
            (r"C:\", "C:/"),
            (r"\\?\C:\", "C:/"),
            ("C:///", "C:/"),
            ("/", "/"),
            ("///", "/"),
            (r"C:\Foo\Bar///\\", "C:/Foo/Bar"),
            ("/var/Tmp/Sub///", "/var/Tmp/Sub"),
            (r"\\?\UNC\srv\Share\Sub\\\", "//srv/Share/Sub"),
            ("", ""),
        ] {
            assert_eq!(
                normalized_fs_path_key(Path::new(raw)),
                expected(base),
                "raw={raw:?}"
            );
        }
    }

    #[test]
    fn read_non_link_metadata_checks_regular_entries_missing_links_and_entry_type() {
        let dir = tempfile::tempdir().unwrap();
        let regular_dir = dir.path().join("regular-dir");
        std::fs::create_dir(&regular_dir).unwrap();
        let regular_file = regular_dir.join("sample.txt");
        std::fs::write(&regular_file, b"hello").unwrap();

        // 普通文件：require_file_or_dir 无论 false / true 均返回 Ok 且元数据匹配
        for require_file_or_dir in [false, true] {
            let meta = read_non_link_metadata(&regular_file, require_file_or_dir).unwrap();
            assert!(meta.is_file());
            assert_eq!(meta.len(), 5);
        }

        // 普通目录：require_file_or_dir 无论 false / true 均返回 Ok 且识别为目录
        for require_file_or_dir in [false, true] {
            let meta = read_non_link_metadata(&regular_dir, require_file_or_dir).unwrap();
            assert!(meta.is_dir());
        }

        // 不存在路径：无论 require_file_or_dir 取值均返回 Io(NotFound)
        let missing = dir.path().join("does-not-exist");
        for require_file_or_dir in [false, true] {
            match read_non_link_metadata(&missing, require_file_or_dir) {
                Err(NonLinkMetadataError::Io(err)) => {
                    assert_eq!(err.kind(), io::ErrorKind::NotFound);
                }
                other => panic!("expected Io(NotFound), got {other:?}"),
            }
        }

        #[cfg(windows)]
        {
            // Windows 目录联接点（重解析点）无需管理员权限，稳定覆盖 SymlinkOrReparse
            let junction_path = dir.path().join("dir-junction");
            let created = crate::process::hidden_command("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &junction_path.to_string_lossy(),
                    &regular_dir.to_string_lossy(),
                ])
                .status()
                .is_ok_and(|status| status.success());
            assert!(created, "创建测试用 Windows 目录联接点失败");
            for require_file_or_dir in [false, true] {
                assert!(matches!(
                    read_non_link_metadata(&junction_path, require_file_or_dir),
                    Err(NonLinkMetadataError::SymlinkOrReparse)
                ));
            }
            let _ = std::fs::remove_dir(&junction_path);

            // 若当前环境允许创建符号链接，同步验证文件符号链接
            let file_symlink = dir.path().join("file-symlink.txt");
            if std::os::windows::fs::symlink_file(&regular_file, &file_symlink).is_ok() {
                for require_file_or_dir in [false, true] {
                    assert!(matches!(
                        read_non_link_metadata(&file_symlink, require_file_or_dir),
                        Err(NonLinkMetadataError::SymlinkOrReparse)
                    ));
                }
                let _ = std::fs::remove_file(&file_symlink);
            }
        }

        #[cfg(unix)]
        {
            // Unix 符号链接（文件与目录）均返回 SymlinkOrReparse
            let file_symlink = dir.path().join("file-symlink.txt");
            std::os::unix::fs::symlink(&regular_file, &file_symlink).unwrap();
            let dir_symlink = dir.path().join("dir-symlink");
            std::os::unix::fs::symlink(&regular_dir, &dir_symlink).unwrap();
            for link in [&file_symlink, &dir_symlink] {
                for require_file_or_dir in [false, true] {
                    assert!(matches!(
                        read_non_link_metadata(link, require_file_or_dir),
                        Err(NonLinkMetadataError::SymlinkOrReparse)
                    ));
                }
            }

            // Unix 域套接字（既非普通文件也非目录）：false 放行，true 返回 UnsupportedEntryType
            let sock_path = dir.path().join("sample.sock");
            let _listener = std::os::unix::net::UnixListener::bind(&sock_path).unwrap();
            let sock_meta = read_non_link_metadata(&sock_path, false).unwrap();
            assert!(!sock_meta.is_file() && !sock_meta.is_dir());
            assert!(matches!(
                read_non_link_metadata(&sock_path, true),
                Err(NonLinkMetadataError::UnsupportedEntryType)
            ));
        }
    }

    #[test]
    fn is_hex_len_checks_exact_length_case_mode_and_rejects_invalid_chars() {
        let lower_64 = "0123456789abcdef".repeat(4);
        let upper_64 = "0123456789ABCDEF".repeat(4);
        let short_63 = "a".repeat(63);
        let long_65 = "a".repeat(65);
        let cjk_16 = format!("{}中", "a".repeat(13));
        assert_eq!(cjk_16.len(), 16);

        for (value, len, lowercase_only, expected) in [
            (lower_64.as_str(), 64, true, true),
            (lower_64.as_str(), 64, false, true),
            (upper_64.as_str(), 64, true, false),
            (upper_64.as_str(), 64, false, true),
            ("0123456789abcdeF", 16, true, false),
            ("0123456789abcdeF", 16, false, true),
            ("", 0, true, true),
            ("0", 0, false, false),
            ("", 64, false, false),
            (short_63.as_str(), 64, false, false),
            (long_65.as_str(), 64, false, false),
            ("0123456789abcdeg", 16, false, false),
            ("0123456789abcde-", 16, false, false),
            (cjk_16.as_str(), 16, false, false),
        ] {
            assert_eq!(
                is_hex_len(value, len, lowercase_only),
                expected,
                "value={value:?}, len={len}, lowercase_only={lowercase_only}"
            );
        }
    }

    #[test]
    fn is_ascii_token_checks_length_case_mode_extra_bytes_and_rejects_invalid() {
        let len_120 = "a".repeat(120);
        let len_121 = "a".repeat(121);
        for (value, max_len, lowercase_only, extra, expected) in [
            ("", 120, false, &b"_-"[..], false),
            ("a", 0, false, &b"_-"[..], false),
            (len_120.as_str(), 120, false, &b"_-"[..], true),
            (len_121.as_str(), 120, false, &b"_-"[..], false),
            ("abc019_-", 32, true, &b"_-"[..], true),
            ("Abc019_-", 32, true, &b"_-"[..], false),
            ("Abc019_-", 32, false, &b"_-"[..], true),
            ("plain123", 32, false, &b""[..], true),
            ("plain-123", 32, false, &b""[..], false),
            ("req-123", 100, false, &b"-"[..], true),
            ("req_123", 100, false, &b"-"[..], false),
            ("claude:wsl-ubuntu_1", 160, true, &b":-_"[..], true),
            ("Claude:wsl-ubuntu_1", 160, true, &b":-_"[..], false),
            ("model/v1.2@prod:run_1-a", 160, false, &b"-_:.@/"[..], true),
            ("model/v1.2?x=1", 160, false, &b"-_:.@/"[..], false),
            ("token with space", 160, false, &b"-_:.@/"[..], false),
            ("line\nbreak", 160, false, &b"-_:.@/"[..], false),
            ("null\0byte", 160, false, &b"-_:.@/"[..], false),
            ("中文token", 160, false, &b"-_:.@/"[..], false),
        ] {
            assert_eq!(
                is_ascii_token(value, max_len, lowercase_only, extra),
                expected,
                "value={value:?}, max_len={max_len}, lowercase_only={lowercase_only}"
            );
        }
    }

    #[test]
    fn is_single_line_text_validates_blank_byte_limit_and_control_chars() {
        let exact_64 = "a".repeat(64);
        let over_64 = "a".repeat(65);
        for (value, max_bytes, reject_blank, expected) in [
            ("", None, false, false),
            ("", None, true, false),
            (" ", Some(8), false, true),
            ("\u{3000}", Some(8), false, true),
            (" ", Some(8), true, false),
            ("\u{3000}", Some(8), true, false),
            (" model-1 ", Some(9), true, true),
            (" model-1 ", Some(8), true, false),
            ("a", Some(0), false, false),
            (exact_64.as_str(), Some(64), true, true),
            (over_64.as_str(), Some(64), true, false),
            ("你好", Some(6), true, true),
            ("你好", Some(5), true, false),
            ("😀", Some(4), false, true),
            ("😀", Some(3), false, false),
            ("line1\nline2", None, false, false),
            ("col1\tcol2", None, false, false),
            ("null\0byte", None, false, false),
            ("c1\u{0085}nel", None, false, false),
        ] {
            assert_eq!(
                is_single_line_text(value, max_bytes, reject_blank),
                expected,
                "value={value:?}, max_bytes={max_bytes:?}, reject_blank={reject_blank}"
            );
        }
    }

    #[test]
    fn drain_until_newline_handles_newline_eof_deadline_multi_chunk_and_io_error() {
        use std::io::{BufRead, BufReader, Cursor, Read};
        use std::time::{Duration, Instant};

        let future = Instant::now() + Duration::from_secs(10);
        let expired = Instant::now()
            .checked_sub(Duration::from_secs(1))
            .unwrap_or_else(Instant::now);

        for (input, cap, deadline, expected_ok, expected_rest) in [
            (
                &b"abcdefghij\nnext-line\n"[..],
                4,
                None,
                true,
                "next-line\n",
            ),
            (&b"\nafter"[..], 4, None, true, "after"),
            (&b"no-newline-here"[..], 4, None, false, ""),
            (&b""[..], 4, None, false, ""),
            (&b"0123456\ntail"[..], 3, Some(future), true, "tail"),
            (&b"0123456"[..], 3, Some(future), false, ""),
            (
                &b"still-here\n"[..],
                8,
                Some(expired),
                false,
                "still-here\n",
            ),
        ] {
            let mut reader = BufReader::with_capacity(cap, Cursor::new(input));
            assert_eq!(
                drain_until_newline(&mut reader, deadline).unwrap(),
                expected_ok
            );
            let mut rest = String::new();
            reader.read_to_string(&mut rest).unwrap();
            assert_eq!(rest, expected_rest);
            if expected_rest.is_empty() {
                assert!(reader.fill_buf().unwrap().is_empty());
            }
        }

        struct FailingReader;
        impl Read for FailingReader {
            fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::new(io::ErrorKind::BrokenPipe, "boom"))
            }
        }
        let mut reader = BufReader::new(FailingReader);
        let err = drain_until_newline(&mut reader, None).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
    }

    #[test]
    fn strip_extended_and_parse_wsl_unc_handles_all_prefixes_wsl_variants_and_boundaries() {
        for (raw, expected_path, expected_wsl) in [
            (
                r"  \\?\C:\Users\Demo\file.rs  ",
                "C:/Users/Demo/file.rs",
                None,
            ),
            ("//?/C:/Users/Demo/dir/", "C:/Users/Demo/dir/", None),
            (r"\\?\UNC\Server\Share\Dir\", "//Server/Share/Dir/", None),
            ("//?/unc/Server/Share", "//Server/Share", None),
            (
                r"\\?\UNC\wsl.localhost\Ubuntu\Home\Repo\",
                "//wsl.localhost/Ubuntu/Home/Repo/",
                Some(("Ubuntu", "Home/Repo/")),
            ),
            (
                r"\\?\unc\WSL$\Ubuntu-24.04\Home\App",
                "//WSL$/Ubuntu-24.04/Home/App",
                Some(("Ubuntu-24.04", "Home/App")),
            ),
            ("//?/unc/wsl$/Arch", "//wsl$/Arch", Some(("Arch", ""))),
            (
                r"\\wsl.localhost\Ubuntu\",
                "//wsl.localhost/Ubuntu/",
                Some(("Ubuntu", "")),
            ),
            (
                "//WSL.LOCALHOST/Ubuntu/home/u",
                "//WSL.LOCALHOST/Ubuntu/home/u",
                Some(("Ubuntu", "home/u")),
            ),
            (r"\\wsl.localhost\", "//wsl.localhost/", None),
            ("//wsl.localhost//home/u", "//wsl.localhost//home/u", None),
            ("/home/User/Repo/", "/home/User/Repo/", None),
            ("   ", "", None),
            (
                "//wsl$/中文发行版/目录/文件.txt",
                "//wsl$/中文发行版/目录/文件.txt",
                Some(("中文发行版", "目录/文件.txt")),
            ),
        ] {
            assert_eq!(
                strip_extended_and_parse_wsl_unc(raw),
                (
                    expected_path.to_owned(),
                    expected_wsl.map(|(distro, tail)| (distro.to_owned(), tail.to_owned()))
                ),
                "raw={raw:?}"
            );
        }
    }

    #[test]
    fn parse_jsonc_value_supports_bom_comments_trailing_commas_and_rejects_invalid_syntax() {
        let sample = "\u{feff}{\r\n  // line comment\r\n  \"mcpServers\": {\r\n    /* block comment */\r\n    \"demo\": {\r\n      \"serverUrl\": \"https://mcp.example/sse?x=1/*not-comment*/\",\r\n      \"args\": [\"--note\", \"a, // b, ] }\\\"still-str\",],\r\n    }, // trailing comment after comma\r\n  },\r\n}\r\n";
        let parsed = parse_jsonc_value(sample).unwrap();
        assert_eq!(
            parsed["mcpServers"]["demo"]["serverUrl"],
            "https://mcp.example/sse?x=1/*not-comment*/"
        );
        assert_eq!(
            parsed["mcpServers"]["demo"]["args"][1],
            "a, // b, ] }\"still-str"
        );

        for invalid in [
            "{,}",
            "[,]",
            "{\"a\":,}",
            "{\"a\": [1,,]}",
            "{\"a\": 1 /* unclosed}",
            "{\"a\": 1/*sep*/2}",
        ] {
            assert!(
                parse_jsonc_value(invalid).is_err(),
                "expected syntax error for {invalid:?}"
            );
        }
    }

    #[test]
    fn retry_on_file_locked_recovers_transient_locks_and_stops_on_non_lock_errors() {
        let mut lock_attempts = 0usize;
        let value = retry_on_file_locked(|| {
            lock_attempts += 1;
            if lock_attempts < 3 {
                Err(io::Error::from_raw_os_error(32))
            } else {
                Ok(42usize)
            }
        })
        .unwrap();
        assert_eq!(value, 42);
        assert_eq!(lock_attempts, 3);

        let mut not_found_attempts = 0usize;
        let err = retry_on_file_locked::<()>(|| {
            not_found_attempts += 1;
            Err(io::Error::new(io::ErrorKind::NotFound, "missing"))
        })
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert_eq!(not_found_attempts, 1);

        let mut exhausted_attempts = 0usize;
        let exhausted = retry_on_file_locked::<()>(|| {
            exhausted_attempts += 1;
            Err(io::Error::from_raw_os_error(33))
        })
        .unwrap_err();
        assert_eq!(exhausted.raw_os_error(), Some(33));
        assert_eq!(exhausted_attempts, 5);

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let dir = tempfile::tempdir().unwrap();
            let target = dir.path().join("config.json");
            std::fs::write(&target, br#"{"mode":"auto"}"#).unwrap();

            // 模拟外部进程或杀软短暂以独占 share_mode(0) 锁住文件并在 30ms 后释放
            let exclusive = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&target)
                .unwrap();
            let releaser = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(30));
                drop(exclusive);
            });
            let bytes = read_bytes_with_lock_retry(&target).unwrap();
            releaser.join().unwrap();
            assert_eq!(bytes, br#"{"mode":"auto"}"#);

            let tmp = dir.path().join("config.json.tmp");
            std::fs::write(&tmp, br#"{"mode":"strict"}"#).unwrap();
            let exclusive_replace = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&target)
                .unwrap();
            let releaser_replace = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(30));
                drop(exclusive_replace);
            });
            replace_file_with_lock_retry(&tmp, &target).unwrap();
            releaser_replace.join().unwrap();
            assert_eq!(std::fs::read(&target).unwrap(), br#"{"mode":"strict"}"#);
        }
    }
}
