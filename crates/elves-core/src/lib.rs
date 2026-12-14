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
pub mod gateway;
pub mod http_client;
pub mod lan_proxy;
pub mod layered_compaction;
pub mod legacy_migration;
pub mod local_proxy_service;
mod log_limits;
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

/// 按最大字节数 `max_bytes` 截断 UTF-8 字符串；若截断点落在多字节字符中间，则向左回退至最近的 UTF-8 字符边界。
pub fn truncate_to_utf8_byte_limit(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }

    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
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
        MAX_SAFE_INTEGER, NonLinkMetadataError, command_line_tokens, drain_until_newline,
        file_modified_time, format_json_preserving_style, is_ascii_token, is_canonical_uuid,
        is_file_locked_error, is_hex_len, is_link_metadata, is_single_line_text,
        join_json_text_parts, metadata_mtime_nanos, normalize_path_key, normalized_fs_path_key,
        now_ms, now_ms_i64, read_non_link_metadata, rfc3339_field_ms, sha256_hex,
        strip_extended_and_parse_wsl_unc, strip_verbatim_prefix, truncate_to_utf8_byte_limit,
        unix_now_seconds, valid_safe_int,
    };
    use std::io;

    #[test]
    fn unix_now_seconds_returns_recent_epoch_seconds_matching_now_ms() {
        let ms_before = now_ms();
        let secs = unix_now_seconds();
        let ms_after = now_ms();
        assert!(secs > 1_700_000_000);
        assert!(secs.abs_diff(ms_before / 1000) <= 2);
        assert!(secs.abs_diff(ms_after / 1000) <= 2);
    }

    #[test]
    fn now_ms_and_sha256_hex_match_expected_contracts() {
        let u = now_ms();
        let i = now_ms_i64();
        assert!(u > 1_700_000_000_000);
        assert!(i > 1_700_000_000_000);
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"hello"),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
    }

    #[test]
    fn is_file_locked_error_matches_sharing_lock_and_permission_denied() {
        assert!(is_file_locked_error(&io::Error::from_raw_os_error(32)));
        assert!(is_file_locked_error(&io::Error::from_raw_os_error(33)));
        assert!(is_file_locked_error(&io::Error::new(
            io::ErrorKind::PermissionDenied,
            "permission denied",
        )));
        assert!(!is_file_locked_error(&io::Error::from_raw_os_error(2)));
        assert!(!is_file_locked_error(&io::Error::from(
            io::ErrorKind::NotFound,
        )));
        assert!(!is_file_locked_error(&io::Error::from(
            io::ErrorKind::WouldBlock,
        )));
    }

    #[test]
    fn file_modified_time_returns_some_for_existing_file_and_none_for_missing_path() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("sample.txt");
        std::fs::write(&existing, b"hello").unwrap();
        let expected = std::fs::metadata(&existing).unwrap().modified().unwrap();

        assert_eq!(file_modified_time(&existing), Some(expected));
        assert_eq!(file_modified_time(&dir.path().join("missing.txt")), None);
    }

    #[test]
    fn metadata_mtime_nanos_returns_nonzero_nanos_matching_modified_time() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("sample.txt");
        std::fs::write(&existing, b"hello").unwrap();
        let meta = std::fs::metadata(&existing).unwrap();
        let expected = meta
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();

        let actual = metadata_mtime_nanos(&meta);
        assert!(actual > 0);
        assert_eq!(actual, expected);
    }

    #[test]
    fn truncate_to_utf8_byte_limit_preserves_utf8_boundaries() {
        assert_eq!(truncate_to_utf8_byte_limit("", 0), "");
        assert_eq!(truncate_to_utf8_byte_limit("", 16), "");

        assert_eq!(truncate_to_utf8_byte_limit("abcdef", 0), "");
        assert_eq!(truncate_to_utf8_byte_limit("abcdef", 3), "abc");
        assert_eq!(truncate_to_utf8_byte_limit("abcdef", 6), "abcdef");
        assert_eq!(truncate_to_utf8_byte_limit("abcdef", 10), "abcdef");

        // 中文字符各占 3 字节：'a'(1) + '你'(3) + '好'(3) = 7 字节。
        assert_eq!(truncate_to_utf8_byte_limit("你好", 0), "");
        assert_eq!(truncate_to_utf8_byte_limit("你好", 1), "");
        assert_eq!(truncate_to_utf8_byte_limit("你好", 2), "");
        assert_eq!(truncate_to_utf8_byte_limit("你好", 3), "你");
        assert_eq!(truncate_to_utf8_byte_limit("a你好", 1), "a");
        assert_eq!(truncate_to_utf8_byte_limit("a你好", 2), "a");
        assert_eq!(truncate_to_utf8_byte_limit("a你好", 3), "a");
        assert_eq!(truncate_to_utf8_byte_limit("a你好", 4), "a你");
        assert_eq!(truncate_to_utf8_byte_limit("a你好", 5), "a你");
        assert_eq!(truncate_to_utf8_byte_limit("a你好", 6), "a你");
        assert_eq!(truncate_to_utf8_byte_limit("a你好", 7), "a你好");
        assert_eq!(truncate_to_utf8_byte_limit("a你好", 12), "a你好");

        // emoji 占 4 字节：'a'(1) + '😀'(4) + 'b'(1) = 6 字节。
        assert_eq!(truncate_to_utf8_byte_limit("😀", 0), "");
        assert_eq!(truncate_to_utf8_byte_limit("😀", 1), "");
        assert_eq!(truncate_to_utf8_byte_limit("😀", 2), "");
        assert_eq!(truncate_to_utf8_byte_limit("😀", 3), "");
        assert_eq!(truncate_to_utf8_byte_limit("😀", 4), "😀");
        assert_eq!(truncate_to_utf8_byte_limit("a😀b", 1), "a");
        assert_eq!(truncate_to_utf8_byte_limit("a😀b", 2), "a");
        assert_eq!(truncate_to_utf8_byte_limit("a😀b", 3), "a");
        assert_eq!(truncate_to_utf8_byte_limit("a😀b", 4), "a");
        assert_eq!(truncate_to_utf8_byte_limit("a😀b", 5), "a😀");
        assert_eq!(truncate_to_utf8_byte_limit("a😀b", 6), "a😀b");
        assert_eq!(truncate_to_utf8_byte_limit("a😀b", 10), "a😀b");
    }

    #[test]
    fn is_canonical_uuid_accepts_only_lowercase_hyphenated_uuid() {
        assert!(is_canonical_uuid("550e8400-e29b-41d4-a716-446655440000"));
        assert!(is_canonical_uuid("00000000-0000-0000-0000-000000000000"));
        assert!(is_canonical_uuid("ffffffff-ffff-ffff-ffff-ffffffffffff"));

        assert!(!is_canonical_uuid("550E8400-E29B-41D4-A716-446655440000"));
        assert!(!is_canonical_uuid("550e8400-E29b-41d4-a716-446655440000"));
        assert!(!is_canonical_uuid("550e8400e29b41d4a716446655440000"));
        assert!(!is_canonical_uuid("{550e8400-e29b-41d4-a716-446655440000}"));
        assert!(!is_canonical_uuid(
            "urn:uuid:550e8400-e29b-41d4-a716-446655440000"
        ));
        assert!(!is_canonical_uuid(""));
        assert!(!is_canonical_uuid("not-a-uuid"));
        assert!(!is_canonical_uuid("550e8400-e29b-41d4-a716-44665544000g"));
        assert!(!is_canonical_uuid(" 550e8400-e29b-41d4-a716-446655440000 "));
        assert!(!is_canonical_uuid("550e8400-e29b-41d4-a716-44665544000"));
    }

    #[test]
    fn command_line_tokens_splits_quotes_whitespace_and_literal_backslashes() {
        // 空串与纯空白返回空 Vec
        assert!(command_line_tokens("").is_empty());
        assert!(command_line_tokens("   \t\r\n  ").is_empty());

        // 带空格的引号路径与普通参数，以及连续多空白分隔
        assert_eq!(
            command_line_tokens(
                "  \"C:\\Program Files\\Elves\\elves.exe\"   --harness-service\t\n--port=45223  "
            ),
            vec![
                r"C:\Program Files\Elves\elves.exe",
                "--harness-service",
                "--port=45223",
            ]
        );

        // 引号内保留首尾与连续空白
        assert_eq!(
            command_line_tokens(r#"cmd "  inner   spaces  " tail"#),
            vec!["cmd", "  inner   spaces  ", "tail"]
        );

        // 成对空引号 "" 产生空字符串 token
        assert_eq!(command_line_tokens(r#""""#), vec![""]);
        assert_eq!(
            command_line_tokens(r#"elves.exe "" --flag """#),
            vec!["elves.exe", "", "--flag", ""]
        );

        // 未闭合引号收尾至末尾
        assert_eq!(
            command_line_tokens(r#"elves.exe "unterminated arg   with spaces"#),
            vec!["elves.exe", "unterminated arg   with spaces"]
        );
        assert_eq!(command_line_tokens(r#"""#), vec![""]);

        // 反斜杠按普通字符处理，不转义引号也不转义自身
        assert_eq!(
            command_line_tokens(r#""C:\Program Files\Elves\" --flag a\\b"#),
            vec![r"C:\Program Files\Elves\", "--flag", r"a\\b"]
        );
        assert_eq!(
            command_line_tokens(r#"prefix\"quoted value" next"#),
            vec![r"prefix\quoted value", "next"]
        );
    }

    #[test]
    fn valid_safe_int_accepts_nonnegative_safe_integers_only() {
        use serde_json::json;

        // 合法非负安全整数边界与常规值
        assert_eq!(valid_safe_int(Some(&json!(0))), Some(0));
        assert_eq!(valid_safe_int(Some(&json!(42))), Some(42));
        assert_eq!(
            valid_safe_int(Some(&json!(MAX_SAFE_INTEGER))),
            Some(MAX_SAFE_INTEGER)
        );

        // None 与 null
        assert_eq!(valid_safe_int(None), None);
        assert_eq!(valid_safe_int(Some(&json!(null))), None);

        // 负数与越界整数
        assert_eq!(valid_safe_int(Some(&json!(-1))), None);
        assert_eq!(valid_safe_int(Some(&json!(i64::MIN))), None);
        assert_eq!(valid_safe_int(Some(&json!(MAX_SAFE_INTEGER + 1))), None);
        assert_eq!(valid_safe_int(Some(&json!(i64::MAX))), None);
        assert_eq!(valid_safe_int(Some(&json!(u64::MAX))), None);

        // 浮点数（含整数值形式如 1.0 与小数 1.5）
        assert_eq!(valid_safe_int(Some(&json!(0.0))), None);
        assert_eq!(valid_safe_int(Some(&json!(1.0))), None);
        assert_eq!(valid_safe_int(Some(&json!(1.5))), None);
        assert_eq!(valid_safe_int(Some(&json!(-1.0))), None);

        // 布尔值、字符串与复合 JSON 值
        assert_eq!(valid_safe_int(Some(&json!(true))), None);
        assert_eq!(valid_safe_int(Some(&json!(false))), None);
        assert_eq!(valid_safe_int(Some(&json!("0"))), None);
        assert_eq!(valid_safe_int(Some(&json!("42"))), None);
        assert_eq!(valid_safe_int(Some(&json!(""))), None);
        assert_eq!(valid_safe_int(Some(&json!([]))), None);
        assert_eq!(valid_safe_int(Some(&json!({}))), None);
    }

    #[test]
    fn strip_verbatim_prefix_handles_extended_unc_plain_platform_and_slash_conversion() {
        use std::path::{Path, PathBuf};

        // `\\?\` 扩展盘符路径
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\Users\demo\project"), false),
            PathBuf::from(r"C:\Users\demo\project")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\E:\"), false),
            PathBuf::from(r"E:\")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\带空格 目录\文档.md"), false),
            PathBuf::from(r"C:\带空格 目录\文档.md")
        );

        // `\\?\UNC\` 扩展 UNC 路径
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\wsl.localhost\Ubuntu\home\repo"), false),
            PathBuf::from(r"\\wsl.localhost\Ubuntu\home\repo")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share\dir"), false),
            PathBuf::from(r"\\server\share\dir")
        );

        // 普通路径与空路径保持不变
        for plain in [
            r"C:\Users\demo\project",
            r"\\server\share\dir",
            "/home/user/repo",
            "",
        ] {
            assert_eq!(
                strip_verbatim_prefix(Path::new(plain), false),
                PathBuf::from(plain)
            );
            assert_eq!(
                strip_verbatim_prefix(Path::new(plain), true),
                PathBuf::from(plain)
            );
        }

        // `windows_only = true` 仅在 Windows 目标生效，非 Windows 原样返回
        let verbatim_drive = Path::new(r"\\?\C:\work\catalog.json");
        let verbatim_unc = Path::new(r"\\?\UNC\srv\share\catalog.json");
        if cfg!(windows) {
            assert_eq!(
                strip_verbatim_prefix(verbatim_drive, true),
                PathBuf::from(r"C:\work\catalog.json")
            );
            assert_eq!(
                strip_verbatim_prefix(verbatim_unc, true),
                PathBuf::from(r"\\srv\share\catalog.json")
            );
        } else {
            assert_eq!(
                strip_verbatim_prefix(verbatim_drive, true),
                PathBuf::from(verbatim_drive)
            );
            assert_eq!(
                strip_verbatim_prefix(verbatim_unc, true),
                PathBuf::from(verbatim_unc)
            );
        }

        // 工作区正斜杠展示约定：剥离前缀后将 `\` 转为 `/`，`\\?\UNC\srv\share` → `//srv/share`
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\wsl.localhost\Ubuntu\home\repo"), false)
                .to_string_lossy()
                .replace('\\', "/"),
            "//wsl.localhost/Ubuntu/home/repo"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\work\app\src"), false)
                .to_string_lossy()
                .replace('\\', "/"),
            "C:/work/app/src"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"C:\work\app"), false)
                .to_string_lossy()
                .replace('\\', "/"),
            "C:/work/app"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new("/home/user/app"), false)
                .to_string_lossy()
                .replace('\\', "/"),
            "/home/user/app"
        );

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

        // 剥离 `\\?\` 与 `\\?\UNC\` 扩展前缀、反斜杠转 `/` 并去掉尾部斜杠
        assert_eq!(
            normalized_fs_path_key(Path::new(r"\\?\C:\Foo\Bar\")),
            expected("C:/Foo/Bar")
        );
        assert_eq!(
            normalized_fs_path_key(Path::new(r"\\?\UNC\srv\Share\Sub\")),
            expected("//srv/Share/Sub")
        );

        // 盘符根保留 `c:/`（Windows）或 `C:/`（非 Windows），多尾斜杠归一为单个 `:/`
        assert_eq!(normalized_fs_path_key(Path::new(r"C:\")), expected("C:/"));
        assert_eq!(
            normalized_fs_path_key(Path::new(r"\\?\C:\")),
            expected("C:/")
        );
        assert_eq!(normalized_fs_path_key(Path::new("C:///")), expected("C:/"));

        // POSIX 根 `/` 与多个 `/` 均保留为 `"/"`
        assert_eq!(normalized_fs_path_key(Path::new("/")), "/");
        assert_eq!(normalized_fs_path_key(Path::new("///")), "/");

        // 多尾斜杠（混用 `/` 与 `\`）全部剥离
        assert_eq!(
            normalized_fs_path_key(Path::new(r"C:\Foo\Bar///\\")),
            expected("C:/Foo/Bar")
        );
        assert_eq!(
            normalized_fs_path_key(Path::new("/var/Tmp/Sub///")),
            expected("/var/Tmp/Sub")
        );
        assert_eq!(
            normalized_fs_path_key(Path::new(r"\\?\UNC\srv\Share\Sub\\\")),
            expected("//srv/Share/Sub")
        );

        // 大小写规则：Windows 忽略 ASCII 大小写，非 Windows 区分大小写
        let mixed = normalized_fs_path_key(Path::new(r"C:\Foo\Bar"));
        let lower = normalized_fs_path_key(Path::new("c:/foo/bar"));
        if cfg!(windows) {
            assert_eq!(mixed, "c:/foo/bar");
            assert_eq!(mixed, lower);
        } else {
            assert_eq!(mixed, "C:/Foo/Bar");
            assert_eq!(lower, "c:/foo/bar");
            assert_ne!(mixed, lower);
        }

        // 空路径返回空串
        assert_eq!(normalized_fs_path_key(Path::new("")), "");
    }

    #[test]
    fn normalize_path_key_trims_strips_verbatim_normalizes_slashes_roots_and_case() {
        let expected = |s: &str| {
            if cfg!(windows) {
                s.to_ascii_lowercase()
            } else {
                s.to_owned()
            }
        };

        // 空串与纯空白均返回空串
        assert_eq!(normalize_path_key(""), "");
        assert_eq!(normalize_path_key("   \t\r\n  "), "");

        // 裁剪首尾空白、剥离 `\\?\` 与 `\\?\UNC\`、反斜杠转 `/` 并去掉尾斜杠
        assert_eq!(
            normalize_path_key(r"  \\?\C:\Foo\Bar\  "),
            expected("C:/Foo/Bar")
        );
        assert_eq!(
            normalize_path_key("\t\\\\?\\UNC\\srv\\Share\\Sub\\\n"),
            expected("//srv/Share/Sub")
        );
        assert_eq!(
            normalize_path_key(r"  E:\proj-a\\\  "),
            expected("E:/proj-a")
        );
        assert_eq!(
            normalize_path_key(r"C:\Foo\Bar///\\"),
            expected("C:/Foo/Bar")
        );
        assert_eq!(
            normalize_path_key("  /var/Tmp/Sub///  "),
            expected("/var/Tmp/Sub")
        );

        // 盘符根保留 `c:/`（Windows）或 `C:/`（非 Windows），多尾斜杠归一为单个 `:/`
        assert_eq!(normalize_path_key(r"  C:\  "), expected("C:/"));
        assert_eq!(normalize_path_key(r"\\?\C:\"), expected("C:/"));
        assert_eq!(normalize_path_key("C:///"), expected("C:/"));

        // POSIX 根 `/` 与多个 `/` 均保留为 `"/"`
        assert_eq!(normalize_path_key(" / "), "/");
        assert_eq!(normalize_path_key(" /// "), "/");

        // 大小写规则：Windows 忽略 ASCII 大小写，非 Windows 区分大小写
        let mixed = normalize_path_key(r"  C:\Foo\Bar\  ");
        let lower = normalize_path_key("c:/foo/bar");
        if cfg!(windows) {
            assert_eq!(mixed, "c:/foo/bar");
            assert_eq!(mixed, lower);
        } else {
            assert_eq!(mixed, "C:/Foo/Bar");
            assert_eq!(lower, "c:/foo/bar");
            assert_ne!(mixed, lower);
        }
    }

    #[test]
    fn is_link_metadata_distinguishes_regular_entries_from_links_and_reparse_points() {
        let dir = tempfile::tempdir().unwrap();
        let regular_dir = dir.path().join("regular-dir");
        std::fs::create_dir(&regular_dir).unwrap();
        let regular_file = regular_dir.join("sample.txt");
        std::fs::write(&regular_file, b"hello").unwrap();

        let file_meta = std::fs::symlink_metadata(&regular_file).unwrap();
        let dir_meta = std::fs::symlink_metadata(&regular_dir).unwrap();
        assert!(!is_link_metadata(&file_meta));
        assert!(!is_link_metadata(&dir_meta));

        #[cfg(windows)]
        {
            // Windows 目录联接点（FILE_ATTRIBUTE_REPARSE_POINT = 0x0400）无需管理员权限，可稳定验证重解析点判定。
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
            let junction_meta = std::fs::symlink_metadata(&junction_path).unwrap();
            assert!(is_link_metadata(&junction_meta));
            let _ = std::fs::remove_dir(&junction_path);

            // 若当前环境允许创建符号链接，同步验证文件符号链接。
            let file_symlink = dir.path().join("file-symlink.txt");
            if std::os::windows::fs::symlink_file(&regular_file, &file_symlink).is_ok() {
                let symlink_meta = std::fs::symlink_metadata(&file_symlink).unwrap();
                assert!(is_link_metadata(&symlink_meta));
                let _ = std::fs::remove_file(&file_symlink);
            }
        }

        #[cfg(unix)]
        {
            let file_symlink = dir.path().join("file-symlink.txt");
            std::os::unix::fs::symlink(&regular_file, &file_symlink).unwrap();
            let file_link_meta = std::fs::symlink_metadata(&file_symlink).unwrap();
            assert!(is_link_metadata(&file_link_meta));

            let dir_symlink = dir.path().join("dir-symlink");
            std::os::unix::fs::symlink(&regular_dir, &dir_symlink).unwrap();
            let dir_link_meta = std::fs::symlink_metadata(&dir_symlink).unwrap();
            assert!(is_link_metadata(&dir_link_meta));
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
    fn rfc3339_field_ms_parses_valid_timestamps_and_rejects_invalid_or_pre_epoch() {
        use serde_json::json;

        // 1970 纪元 0（含 UTC Z、毫秒零值与 +08:00 等价时间）
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "created_at": "1970-01-01T00:00:00Z" }),
                "created_at"
            ),
            Some(0)
        );
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "created_at": "1970-01-01T00:00:00.000Z" }),
                "created_at"
            ),
            Some(0)
        );
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "created_at": "1970-01-01T08:00:00+08:00" }),
                "created_at"
            ),
            Some(0)
        );

        // UTC Z、带正负时区偏移、带毫秒及更精细小数、不同字段名
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "created_at": "2024-01-01T00:00:00Z" }),
                "created_at"
            ),
            Some(1_704_067_200_000)
        );
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "updatedAt": "2024-01-01T08:00:00+08:00" }),
                "updatedAt"
            ),
            Some(1_704_067_200_000)
        );
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "created_at": "2023-12-31T19:00:00-05:00" }),
                "created_at"
            ),
            Some(1_704_067_200_000)
        );
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "created_at": "2024-01-01T00:00:00.123Z" }),
                "created_at"
            ),
            Some(1_704_067_200_123)
        );
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "updatedAt": "2024-01-01T08:00:00.456789+08:00" }),
                "updatedAt"
            ),
            Some(1_704_067_200_456)
        );

        // 1970 年前负时间戳返回 None
        for pre_epoch in [
            "1969-12-31T23:59:59.999Z",
            "1969-12-31T23:59:59Z",
            "1970-01-01T07:59:59+08:00",
            "1900-01-01T00:00:00Z",
        ] {
            assert_eq!(
                rfc3339_field_ms(&json!({ "created_at": pre_epoch }), "created_at"),
                None,
                "expected pre-epoch timestamp {pre_epoch} to return None"
            );
        }

        // 字段缺失与非对象 JSON 返回 None
        assert_eq!(rfc3339_field_ms(&json!({}), "created_at"), None);
        assert_eq!(
            rfc3339_field_ms(
                &json!({ "updatedAt": "2024-01-01T00:00:00Z" }),
                "created_at"
            ),
            None
        );
        assert_eq!(rfc3339_field_ms(&json!(null), "created_at"), None);
        assert_eq!(rfc3339_field_ms(&json!([]), "created_at"), None);
        assert_eq!(
            rfc3339_field_ms(&json!("2024-01-01T00:00:00Z"), "created_at"),
            None
        );

        // 非字符串字段值返回 None
        for non_str in [
            json!(null),
            json!(1_704_067_200_000_u64),
            json!(true),
            json!([]),
            json!({}),
        ] {
            assert_eq!(
                rfc3339_field_ms(&json!({ "created_at": non_str }), "created_at"),
                None
            );
        }

        // 非法格式字符串返回 None
        for invalid in [
            "",
            "   ",
            "not-a-timestamp",
            "2024-01-01 00:00:00",
            "2024-13-01T00:00:00Z",
            "2024-02-30T00:00:00Z",
        ] {
            assert_eq!(
                rfc3339_field_ms(&json!({ "created_at": invalid }), "created_at"),
                None,
                "expected invalid timestamp {invalid:?} to return None"
            );
        }
    }

    #[test]
    fn is_hex_len_checks_exact_length_case_mode_and_rejects_invalid_chars() {
        let lower_64 = "0123456789abcdef".repeat(4);
        let upper_64 = "0123456789ABCDEF".repeat(4);
        let mixed_64 = format!("{}F", "a".repeat(63));
        let lower_16 = "0123456789abcdef";
        let upper_16 = "0123456789ABCDEF";
        let mixed_16 = "0123456789abcdeF";

        // len = 64：纯小写两种模式均通过；含大写仅 lowercase_only = false 通过
        assert!(is_hex_len(&lower_64, 64, true));
        assert!(is_hex_len(&lower_64, 64, false));
        assert!(!is_hex_len(&upper_64, 64, true));
        assert!(is_hex_len(&upper_64, 64, false));
        assert!(!is_hex_len(&mixed_64, 64, true));
        assert!(is_hex_len(&mixed_64, 64, false));

        // len = 16：纯小写两种模式均通过；含大写仅 lowercase_only = false 通过
        assert!(is_hex_len(lower_16, 16, true));
        assert!(is_hex_len(lower_16, 16, false));
        assert!(!is_hex_len(upper_16, 16, true));
        assert!(is_hex_len(upper_16, 16, false));
        assert!(!is_hex_len(mixed_16, 16, true));
        assert!(is_hex_len(mixed_16, 16, false));

        // len = 0：仅空串通过，非空串拒绝
        assert!(is_hex_len("", 0, true));
        assert!(is_hex_len("", 0, false));
        assert!(!is_hex_len("0", 0, true));
        assert!(!is_hex_len("0", 0, false));
        assert!(!is_hex_len("", 64, true));
        assert!(!is_hex_len("", 64, false));

        // 长度不足或超出（63 / 65 / 15 / 17）
        let short_63 = "a".repeat(63);
        let long_65 = "a".repeat(65);
        for lowercase_only in [true, false] {
            assert!(!is_hex_len(&short_63, 64, lowercase_only));
            assert!(!is_hex_len(&long_65, 64, lowercase_only));
            assert!(!is_hex_len("0123456789abcde", 16, lowercase_only));
            assert!(!is_hex_len("0123456789abcdef0", 16, lowercase_only));
        }

        // 非法字符：'g'、'G'、'-'、空格、非 ASCII 中文（即使总字节长度恰好等于 64 或 16）
        let with_g = format!("{}g", "a".repeat(63));
        let with_upper_g = format!("{}G", "a".repeat(63));
        let with_dash = format!("{}-", "a".repeat(63));
        let with_space = format!("{} ", "a".repeat(63));
        // '中' 占 3 字节，61 + 3 = 64 字节；13 + 3 = 16 字节
        let with_cjk_64 = format!("{}中", "a".repeat(61));
        let with_cjk_16 = format!("{}中", "a".repeat(13));
        assert_eq!(with_cjk_64.len(), 64);
        assert_eq!(with_cjk_16.len(), 16);

        for lowercase_only in [true, false] {
            assert!(!is_hex_len(&with_g, 64, lowercase_only));
            assert!(!is_hex_len(&with_upper_g, 64, lowercase_only));
            assert!(!is_hex_len(&with_dash, 64, lowercase_only));
            assert!(!is_hex_len(&with_space, 64, lowercase_only));
            assert!(!is_hex_len(&with_cjk_64, 64, lowercase_only));
            assert!(!is_hex_len(&with_cjk_16, 16, lowercase_only));
            assert!(!is_hex_len("0123456789abcdeg", 16, lowercase_only));
            assert!(!is_hex_len("0123456789abcdeG", 16, lowercase_only));
            assert!(!is_hex_len("0123456789abcde-", 16, lowercase_only));
        }
    }

    #[test]
    fn is_ascii_token_checks_length_case_mode_extra_bytes_and_rejects_invalid() {
        // 空串与 max_len == 0 始终拒绝
        for lowercase_only in [true, false] {
            assert!(!is_ascii_token("", 0, lowercase_only, b"_-"));
            assert!(!is_ascii_token("", 120, lowercase_only, b"_-"));
            assert!(!is_ascii_token("a", 0, lowercase_only, b"_-"));
        }

        // 长度边界：恰好 max_len 接受，max_len + 1 拒绝
        let len_64 = "a".repeat(64);
        let len_65 = "a".repeat(65);
        let len_120 = "a".repeat(120);
        let len_121 = "a".repeat(121);
        let len_160 = "a".repeat(160);
        let len_161 = "a".repeat(161);
        for lowercase_only in [true, false] {
            assert!(is_ascii_token(&len_64, 64, lowercase_only, b"_-"));
            assert!(!is_ascii_token(&len_65, 64, lowercase_only, b"_-"));
            assert!(is_ascii_token(&len_120, 120, lowercase_only, b"_-"));
            assert!(!is_ascii_token(&len_121, 120, lowercase_only, b"_-"));
            assert!(is_ascii_token(&len_160, 160, lowercase_only, b":-_"));
            assert!(!is_ascii_token(&len_161, 160, lowercase_only, b":-_"));
        }

        // lowercase_only 区分大小写：纯小写与数字双模式通过，大写仅 lowercase_only == false 通过
        assert!(is_ascii_token("abc019_-", 32, true, b"_-"));
        assert!(is_ascii_token("abc019_-", 32, false, b"_-"));
        assert!(!is_ascii_token("Abc019_-", 32, true, b"_-"));
        assert!(is_ascii_token("Abc019_-", 32, false, b"_-"));
        assert!(!is_ascii_token("Z", 32, true, b""));
        assert!(is_ascii_token("Z", 32, false, b""));

        // extra 字节集命中与拒绝（覆盖全部调用方字符集）
        assert!(is_ascii_token("plain123", 32, false, b""));
        assert!(!is_ascii_token("plain-123", 32, false, b""));
        assert!(is_ascii_token("req-123", 100, false, b"-"));
        assert!(!is_ascii_token("req_123", 100, false, b"-"));
        assert!(is_ascii_token("thread_123-abc", 120, false, b"_-"));
        assert!(!is_ascii_token("thread.123", 120, false, b"_-"));
        assert!(is_ascii_token("v1.2_3-rc", 128, false, b"-_."));
        assert!(!is_ascii_token("v1:2", 128, false, b"-_."));
        assert!(is_ascii_token("claude:wsl-ubuntu_1", 160, true, b":-_"));
        assert!(!is_ascii_token("Claude:wsl-ubuntu_1", 160, true, b":-_"));
        assert!(!is_ascii_token("claude:wsl.ubuntu", 160, true, b":-_"));
        assert!(is_ascii_token(
            "model/v1.2@prod:run_1-a",
            160,
            false,
            b"-_:.@/"
        ));
        assert!(!is_ascii_token("model/v1.2?x=1", 160, false, b"-_:.@/"));

        // 非 ASCII、控制字符、空白字符均拒绝（即使总字节长度小于 max_len）
        for invalid in [
            "token with space",
            " leading",
            "trailing ",
            "line\nbreak",
            "line\rbreak",
            "tab\tchar",
            "null\0byte",
            "ctrl\x1fchar",
            "del\x7fchar",
            "中文token",
            "emoji😀id",
            "café",
            "a\\b",
            "a;b",
        ] {
            assert!(
                !is_ascii_token(invalid, 160, false, b"-_:.@/"),
                "expected {invalid:?} to be rejected (lowercase_only=false)"
            );
            assert!(
                !is_ascii_token(invalid, 160, true, b"-_:.@/"),
                "expected {invalid:?} to be rejected (lowercase_only=true)"
            );
        }
    }

    #[test]
    fn is_single_line_text_validates_blank_byte_limit_and_control_chars() {
        // 空串在两种 reject_blank 模式下均拒绝（含无上限与上限为 0）
        for reject_blank in [false, true] {
            for limit in [None, Some(0), Some(64)] {
                assert!(!is_single_line_text("", limit, reject_blank));
            }
        }

        // 纯空白串：reject_blank=true 拒绝，reject_blank=false 允许（前提不含控制字符且满足字节上限）
        assert!(is_single_line_text(" ", Some(8), false));
        assert!(is_single_line_text("   ", None, false));
        assert!(is_single_line_text("\u{3000}", Some(8), false));
        assert!(!is_single_line_text(" ", Some(8), true));
        assert!(!is_single_line_text("   ", None, true));
        assert!(!is_single_line_text("\u{3000}", Some(8), true));

        // 含前后空格的非空白串在两种模式下均通过，字节长度按原文计算
        assert!(is_single_line_text(" model-1 ", Some(9), true));
        assert!(is_single_line_text(" model-1 ", Some(9), false));
        assert!(!is_single_line_text(" model-1 ", Some(8), true));
        assert!(!is_single_line_text(" model-1 ", Some(8), false));

        // max_bytes 边界：None 允许超长，Some(0) 拒绝任意非空，Some(n) 按 UTF-8 字节数精确卡控
        let long_text = "x".repeat(40_000);
        assert!(is_single_line_text(&long_text, None, true));
        assert!(is_single_line_text(&long_text, None, false));
        assert!(!is_single_line_text("a", Some(0), false));
        assert!(!is_single_line_text("a", Some(0), true));
        for limit in [64usize, 80, 128, 200, 256, 512] {
            let exact = "a".repeat(limit);
            let over = "a".repeat(limit + 1);
            assert!(is_single_line_text(&exact, Some(limit), false));
            assert!(is_single_line_text(&exact, Some(limit), true));
            assert!(!is_single_line_text(&over, Some(limit), false));
            assert!(!is_single_line_text(&over, Some(limit), true));
        }

        // 多字节 UTF-8 按字节长度而非字符数计数（"你好" 占 6 字节，"😀" 占 4 字节）
        assert!(is_single_line_text("你好", Some(6), true));
        assert!(!is_single_line_text("你好", Some(5), true));
        assert!(is_single_line_text("😀", Some(4), false));
        assert!(!is_single_line_text("😀", Some(3), false));

        // 任意 Unicode 控制字符（含 \n、\r、\t、\0、\x1f、\x7f、C1 控制字符）均拒绝
        for bad in [
            "line1\nline2",
            "line1\rline2",
            "line1\r\nline2",
            "col1\tcol2",
            "null\0byte",
            "esc\x1b[0m",
            "ctrl\x1fchar",
            "del\x7fchar",
            "c1\u{0085}nel",
            "c1\u{009f}end",
            "\t",
            "\n",
        ] {
            assert!(
                !is_single_line_text(bad, None, false),
                "expected {bad:?} to be rejected (reject_blank=false)"
            );
            assert!(
                !is_single_line_text(bad, None, true),
                "expected {bad:?} to be rejected (reject_blank=true)"
            );
        }
    }

    #[test]
    fn format_json_preserving_style_preserves_line_endings_and_bom() {
        let doc = serde_json::json!({
            "enabled": true,
            "nested": { "items": [1, 2] }
        });
        let pretty_lf = serde_json::to_string_pretty(&doc).unwrap();
        let pretty_crlf = pretty_lf.replace('\n', "\r\n");

        // LF 与空原串统一输出 LF 且末尾带单个 \n
        assert_eq!(
            format_json_preserving_style("{\n  \"enabled\": false\n}\n", &doc),
            format!("{pretty_lf}\n")
        );
        assert_eq!(
            format_json_preserving_style("", &doc),
            format!("{pretty_lf}\n")
        );

        // 原文包含 CRLF（含混合换行）统一输出 CRLF 且末尾带 \r\n
        assert_eq!(
            format_json_preserving_style("{\r\n  \"enabled\": false\r\n}\r\n", &doc),
            format!("{pretty_crlf}\r\n")
        );
        assert_eq!(
            format_json_preserving_style("{\r\n  \"enabled\": false\n}", &doc),
            format!("{pretty_crlf}\r\n")
        );

        // UTF-8 BOM 分别与 LF / CRLF 组合时均保留在首字节且不重复添加
        let lf_with_bom = format_json_preserving_style("\u{feff}{\n}\n", &doc);
        assert_eq!(lf_with_bom, format!("\u{feff}{pretty_lf}\n"));
        assert_eq!(lf_with_bom.matches('\u{feff}').count(), 1);

        let crlf_with_bom = format_json_preserving_style("\u{feff}{\r\n}\r\n", &doc);
        assert_eq!(crlf_with_bom, format!("\u{feff}{pretty_crlf}\r\n"));
        assert_eq!(crlf_with_bom.matches('\u{feff}').count(), 1);

        // 空对象与标量同样带结尾换行
        assert_eq!(
            format_json_preserving_style("{}", &serde_json::json!({})),
            "{}\n"
        );
        assert_eq!(
            format_json_preserving_style("\r\n", &serde_json::json!({})),
            "{}\r\n"
        );
    }

    #[test]
    fn join_json_text_parts_joins_string_text_fields_without_trimming() {
        // 空切片返回空串
        assert_eq!(join_json_text_parts(&[]), "");

        // 单个与多个文本块按 "\n" 拼接，保留前后空白与空字符串项（不做 trim）
        assert_eq!(
            join_json_text_parts(&[serde_json::json!({ "text": "  hello  " })]),
            "  hello  "
        );
        assert_eq!(
            join_json_text_parts(&[
                serde_json::json!({ "type": "text", "text": "  first " }),
                serde_json::json!({ "text": "" }),
                serde_json::json!({ "type": "input_text", "text": " second\t" }),
            ]),
            "  first \n\n second\t"
        );

        // 忽略缺失 text、text 非字符串及非对象分片，且不校验 type 字段
        assert_eq!(
            join_json_text_parts(&[
                serde_json::json!({ "type": "image", "url": "https://example.com/a.png" }),
                serde_json::json!({ "text": null }),
                serde_json::json!({ "text": 42 }),
                serde_json::json!({ "text": true }),
                serde_json::json!({ "text": ["nested"] }),
                serde_json::json!({ "text": { "inner": "nope" } }),
                serde_json::json!("raw-string"),
                serde_json::json!(123),
                serde_json::json!(null),
                serde_json::json!({ "custom": 1, "text": "kept-a" }),
                serde_json::json!({ "text": "kept-b" }),
            ]),
            "kept-a\nkept-b"
        );

        // 全部不含字符串 text 时返回空串
        assert_eq!(
            join_json_text_parts(&[
                serde_json::json!({ "type": "image" }),
                serde_json::json!({ "text": 1 }),
            ]),
            ""
        );
    }

    #[test]
    fn drain_until_newline_handles_newline_eof_deadline_multi_chunk_and_io_error() {
        use std::io::{BufRead, BufReader, Cursor, Read};
        use std::time::{Duration, Instant};

        // 1) 无 deadline，跨多个小缓冲块持续丢弃至 '\n' 并保留后续行
        let mut reader = BufReader::with_capacity(4, Cursor::new(b"abcdefghij\nnext-line\n"));
        assert!(drain_until_newline(&mut reader, None).unwrap());
        let mut rest = String::new();
        reader.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "next-line\n");

        // 2) 首字节即为 '\n' 时只消费该 '\n'
        let mut reader = BufReader::with_capacity(4, Cursor::new(b"\nafter"));
        assert!(drain_until_newline(&mut reader, None).unwrap());
        let mut rest = String::new();
        reader.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "after");

        // 3) EOF 前未遇到 '\n' 时消费完所有字节并返回 Ok(false)
        let mut reader = BufReader::with_capacity(4, Cursor::new(b"no-newline-here"));
        assert!(!drain_until_newline(&mut reader, None).unwrap());
        assert!(reader.fill_buf().unwrap().is_empty());

        // 4) 空输入返回 Ok(false)
        let mut reader = BufReader::new(Cursor::new(b""));
        assert!(!drain_until_newline(&mut reader, None).unwrap());

        // 5) 未来 deadline 正常消费至 '\n' 与 EOF 语义一致
        let future = Instant::now() + Duration::from_secs(10);
        let mut reader = BufReader::with_capacity(3, Cursor::new(b"0123456\ntail"));
        assert!(drain_until_newline(&mut reader, Some(future)).unwrap());
        let mut rest = String::new();
        reader.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "tail");

        let mut reader = BufReader::with_capacity(3, Cursor::new(b"0123456"));
        assert!(!drain_until_newline(&mut reader, Some(future)).unwrap());

        // 6) 已超时 deadline 立即返回 Ok(false) 且不消费未读字节
        let expired = Instant::now()
            .checked_sub(Duration::from_secs(1))
            .unwrap_or_else(Instant::now);
        let mut reader = BufReader::new(Cursor::new(b"still-here\n"));
        assert!(!drain_until_newline(&mut reader, Some(expired)).unwrap());
        let mut rest = String::new();
        reader.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "still-here\n");

        // 7) 底层 I/O 错误透传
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
        // Windows 扩展盘符前缀（反斜杠与正斜杠），保留尾部 '/'
        assert_eq!(
            strip_extended_and_parse_wsl_unc(r"  \\?\C:\Users\Demo\file.rs  "),
            ("C:/Users/Demo/file.rs".to_owned(), None)
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//?/C:/Users/Demo/dir/"),
            ("C:/Users/Demo/dir/".to_owned(), None)
        );

        // Windows 扩展常规 UNC 前缀（大小写与斜杠组合）
        assert_eq!(
            strip_extended_and_parse_wsl_unc(r"\\?\UNC\Server\Share\Dir\"),
            ("//Server/Share/Dir/".to_owned(), None)
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc(r"\\?\unc\Server\Share"),
            ("//Server/Share".to_owned(), None)
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//?/UNC/Server/Share"),
            ("//Server/Share".to_owned(), None)
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//?/unc/Server/Share"),
            ("//Server/Share".to_owned(), None)
        );

        // WSL UNC 全变体（含扩展前缀、wsl.localhost / wsl$、大小写混合、原样保留 distro/tail 大小写与尾斜杠）
        assert_eq!(
            strip_extended_and_parse_wsl_unc(r"\\?\UNC\wsl.localhost\Ubuntu\Home\Repo\"),
            (
                "//wsl.localhost/Ubuntu/Home/Repo/".to_owned(),
                Some(("Ubuntu".to_owned(), "Home/Repo/".to_owned()))
            )
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc(r"\\?\unc\WSL$\Ubuntu-24.04\Home\App"),
            (
                "//WSL$/Ubuntu-24.04/Home/App".to_owned(),
                Some(("Ubuntu-24.04".to_owned(), "Home/App".to_owned()))
            )
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//?/UNC/wsl.localhost/Debian/srv/app"),
            (
                "//wsl.localhost/Debian/srv/app".to_owned(),
                Some(("Debian".to_owned(), "srv/app".to_owned()))
            )
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//?/unc/wsl$/Arch"),
            (
                "//wsl$/Arch".to_owned(),
                Some(("Arch".to_owned(), String::new()))
            )
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc(r"\\wsl.localhost\Ubuntu\"),
            (
                "//wsl.localhost/Ubuntu/".to_owned(),
                Some(("Ubuntu".to_owned(), String::new()))
            )
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//WSL.LOCALHOST/Ubuntu/home/u"),
            (
                "//WSL.LOCALHOST/Ubuntu/home/u".to_owned(),
                Some(("Ubuntu".to_owned(), "home/u".to_owned()))
            )
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//wsl$/Ubuntu/home/u"),
            (
                "//wsl$/Ubuntu/home/u".to_owned(),
                Some(("Ubuntu".to_owned(), "home/u".to_owned()))
            )
        );

        // 缺少 distro 名称时按普通路径处理（wsl_unc 为 None）
        assert_eq!(
            strip_extended_and_parse_wsl_unc(r"\\wsl.localhost\"),
            ("//wsl.localhost/".to_owned(), None)
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//wsl.localhost//home/u"),
            ("//wsl.localhost//home/u".to_owned(), None)
        );

        // POSIX、空串与多字节 UTF-8 路径边界（无 panic）
        assert_eq!(
            strip_extended_and_parse_wsl_unc("/home/User/Repo/"),
            ("/home/User/Repo/".to_owned(), None)
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("   "),
            (String::new(), None)
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("中文路径"),
            ("中文路径".to_owned(), None)
        );
        assert_eq!(
            strip_extended_and_parse_wsl_unc("//wsl$/中文发行版/目录/文件.txt"),
            (
                "//wsl$/中文发行版/目录/文件.txt".to_owned(),
                Some(("中文发行版".to_owned(), "目录/文件.txt".to_owned()))
            )
        );
    }
}
