//! 统一 WSL UTF-8 / UTF-16LE 输出与系统报错解码，以及按 `distro_lower` 聚合的指数退避状态机。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const WSL_BACKOFF_BASE: Duration = Duration::from_secs(30);
const WSL_BACKOFF_MAX: Duration = Duration::from_secs(300);
const MAX_WSL_ERROR_CHARS: usize = 240;
const MAX_DIAGNOSTIC_CHARS: usize = 600;

/// 将 UTF-16LE 字节切片解码为字符串：剥离可选前导 BOM（`0xFF 0xFE`）及前导 `\u{feff}`，
/// 按 2 字节小端配对解码（忽略奇数长度末尾孤字节）。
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

fn is_likely_utf16le_stream(bytes: &[u8]) -> bool {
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
    std::str::from_utf8(bytes).is_err() || le_ascii_pairs.saturating_mul(2) >= total_pairs
}

/// 保留原始换行的 `wsl.exe` / Linux 输出解码（兼容带 BOM 与无 BOM UTF-16LE 及 UTF-8）。
pub(crate) fn decode_wsl_text(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if is_likely_utf16le_stream(bytes) {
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

fn is_aligned_utf16le(slice: &[u8]) -> bool {
    if slice.len() >= 2 && slice[0] == 0xFF && slice[1] == 0xFE {
        return true;
    }
    if slice.len() < 2 || !slice.contains(&0) {
        return false;
    }
    let sample_pairs = (slice.len() / 2).min(256);
    if sample_pairs == 0 {
        return false;
    }
    let mut odd_zero = 0usize;
    let mut even_zero = 0usize;
    let mut has_utf16le_newline = false;
    for pair in slice.chunks_exact(2).take(sample_pairs) {
        if pair[0] != 0 && pair[1] == 0 {
            odd_zero += 1;
        } else if pair[0] == 0 && pair[1] != 0 {
            even_zero += 1;
        }
        if pair == [b'\n', 0] || pair == [b'\r', 0] {
            has_utf16le_newline = true;
        }
    }
    odd_zero > 0
        && odd_zero >= even_zero.saturating_mul(2)
        && (odd_zero.saturating_mul(4) >= sample_pairs || has_utf16le_newline)
}

fn is_utf16le_ascii_pair(pair: [u8; 2]) -> bool {
    pair[1] == 0 && (pair[0].is_ascii_graphic() || matches!(pair[0], b' ' | b'\t' | b'\r' | b'\n'))
}

fn find_utf16le_start(bytes: &[u8]) -> Option<usize> {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        return Some(0);
    }
    if bytes.len() < 2 || !bytes.contains(&0) {
        return None;
    }
    if let Some(bom_pos) = bytes.windows(2).position(|w| w == [0xFF, 0xFE]) {
        let after = &bytes[bom_pos + 2..];
        if is_aligned_utf16le(after)
            || after
                .windows(8)
                .enumerate()
                .any(|(i, w)| i % 2 == 0 && w.eq_ignore_ascii_case(b"W\0s\0l\0/\0"))
        {
            return Some(bom_pos);
        }
    }
    if let Some(sig_pos) = bytes
        .windows(8)
        .position(|w| w.eq_ignore_ascii_case(b"W\0s\0l\0/\0"))
    {
        let parity = sig_pos % 2;
        if parity == 1 && bytes[0] == 0 && is_aligned_utf16le(&bytes[1..]) {
            return Some(1);
        }
        let mut start = sig_pos;
        while start >= 2 && is_utf16le_ascii_pair([bytes[start - 2], bytes[start - 1]]) {
            start -= 2;
        }
        if start > parity {
            let prefix = &bytes[..start];
            let utf8_valid = !prefix.contains(&0) && std::str::from_utf8(prefix).is_ok();
            if !utf8_valid {
                if let Some(nl_pos) = prefix.iter().rposition(|&b| b == b'\n').filter(|&pos| {
                    let cand = pos + 1;
                    cand % 2 == parity
                        && !prefix[..cand].contains(&0)
                        && std::str::from_utf8(&prefix[..cand]).is_ok()
                }) {
                    start = nl_pos + 1;
                } else {
                    start = parity;
                }
            }
        }
        return Some(start);
    }
    if is_aligned_utf16le(bytes) {
        return Some(0);
    }
    if bytes[0] == 0 && is_aligned_utf16le(&bytes[1..]) {
        return Some(1);
    }
    None
}

/// 解码 `wsl.exe` 的 `stdout`/`stderr` 原始字节（识别带 BOM、无 BOM、奇偏移及 UTF-8/UTF-16LE 混合前缀），
/// 统一清理前导 BOM、残留 `\0`、`\r\n` 换行及首尾空白。
pub(crate) fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let raw = if let Some(offset) = find_utf16le_start(bytes) {
        let utf16_part = decode_utf16le_bytes(&bytes[offset..]);
        if offset == 0 {
            utf16_part
        } else {
            let prefix = String::from_utf8_lossy(&bytes[..offset]);
            format!("{prefix}{utf16_part}")
        }
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    let normalized = raw
        .trim_start_matches('\u{feff}')
        .replace('\0', "")
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    normalized.trim().to_owned()
}

fn is_ascii_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn contains_ascii_token_case_insensitive(haystack: &str, needle: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return false;
    }
    for i in 0..=(h.len() - n.len()) {
        if !h[i..i + n.len()].eq_ignore_ascii_case(n) {
            continue;
        }
        let left_ok = i == 0 || !is_ascii_word_byte(h[i - 1]);
        let right_ok = i + n.len() == h.len() || !is_ascii_word_byte(h[i + n.len()]);
        if left_ok && right_ok {
            return true;
        }
    }
    false
}

fn contains_wsl_error_code_prefix(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 6 {
        return false;
    }
    for i in 0..=(bytes.len() - 6) {
        if &bytes[i..i + 4] != b"Wsl/" {
            continue;
        }
        let left_ok = i == 0
            || !matches!(
                bytes[i - 1],
                b'/' | b'\\' | b'.' | b'-' | b'_' | b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9'
            );
        if !left_ok {
            continue;
        }
        let rest = &bytes[i + 4..];
        if (rest.starts_with(b"Service/") && rest.get(8).is_some_and(u8::is_ascii_alphanumeric))
            || (rest.starts_with(b"CallVm/") && rest.get(7).is_some_and(u8::is_ascii_alphanumeric))
            || (rest.starts_with(b"E_")
                && rest
                    .get(2)
                    .is_some_and(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))
            || ((rest.starts_with(b"0x") || rest.starts_with(b"0X"))
                && rest.get(2).is_some_and(u8::is_ascii_hexdigit))
        {
            return true;
        }
        if !rest[0].is_ascii_uppercase() {
            continue;
        }
        let seg_len = rest.iter().take_while(|&&b| is_ascii_word_byte(b)).count();
        let seg = &rest[..seg_len];
        let after = &rest[seg_len..];
        if after.first() == Some(&b'/') {
            let sub = &after[1..];
            if sub.first().is_some_and(u8::is_ascii_uppercase)
                || ((sub.starts_with(b"0x") || sub.starts_with(b"0X"))
                    && sub.get(2).is_some_and(u8::is_ascii_hexdigit))
            {
                return true;
            }
        } else if seg_len >= 2
            && seg
                .iter()
                .all(|&b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
            && !matches!(after.first(), Some(b'.' | b'-' | b'\\'))
        {
            return true;
        }
    }
    false
}

fn looks_like_wsl_system_error_text(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    contains_wsl_error_code_prefix(text)
        || lower.contains("wsaenobufs")
        || contains_ascii_token_case_insensitive(text, "E_ABORT")
        || lower.contains("hcs_e_")
        || lower.contains("hcn_e_")
        || lower.contains("0x800705aa")
        || lower.contains("os error 1450")
}

fn compact_wsl_error_summary(text: &str) -> Option<String> {
    let mut parts = Vec::new();
    for raw_line in text.lines() {
        let cleaned: String = raw_line
            .chars()
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .collect();
        let trimmed = cleaned.trim();
        if !trimmed.is_empty() {
            parts.push(trimmed.to_owned());
        }
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join(" | ");
    let truncated = if joined.chars().count() > MAX_WSL_ERROR_CHARS {
        format!(
            "{}…",
            joined
                .chars()
                .take(MAX_WSL_ERROR_CHARS - 1)
                .collect::<String>()
        )
    } else {
        joined
    };
    Some(truncated)
}

/// 优先从 `stdout`、其次从 `stderr` 中提取 `wsl.exe` 宿主系统级报错，自动解码 UTF-16LE 与 UTF-8。
pub(crate) fn extract_wsl_system_error(stdout: &[u8], stderr: &[u8]) -> Option<String> {
    let stdout_text = decode_wsl_output(stdout);
    if looks_like_wsl_system_error_text(&stdout_text)
        && let Some(summary) = compact_wsl_error_summary(&stdout_text)
    {
        return Some(summary);
    }
    let stderr_text = decode_wsl_output(stderr);
    if looks_like_wsl_system_error_text(&stderr_text)
        && let Some(summary) = compact_wsl_error_summary(&stderr_text)
    {
        return Some(summary);
    }
    None
}

/// 判定是否为 WSL 宿主系统级异常（`exit_code == Some(-1)` 或 `Wsl/Service/` / `WSAENOBUFS` / `os error 1450` 等）。
pub(crate) fn is_wsl_service_resource_error(text: &str, exit_code: Option<i32>) -> bool {
    if exit_code == Some(-1) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    contains_wsl_error_code_prefix(text)
        || lower.contains("wsaenobufs")
        || lower.contains("os error 1450")
        || lower.contains("0x800705aa")
        || contains_ascii_token_case_insensitive(text, "E_ABORT")
}

/// 检查 WSL 命令输出是否属于 WSL 宿主系统/服务资源异常；命中时按发行版登记退避并返回错误摘要。
pub(crate) fn classify_and_record_wsl_output<F>(
    distribution: &str,
    status: std::process::ExitStatus,
    stdout: &[u8],
    stderr: &[u8],
    check_on_success: bool,
    mut summarize_stream: F,
) -> Option<String>
where
    F: FnMut(&str) -> Option<String>,
{
    if status.success() && !check_on_success {
        return None;
    }
    let wsl_err = extract_wsl_system_error(stdout, stderr);
    let (stdout_decoded, stderr_decoded) = if !status.success() {
        (decode_wsl_output(stdout), decode_wsl_output(stderr))
    } else {
        (String::new(), String::new())
    };
    let is_wsl_sys = wsl_err.is_some()
        || (!status.success()
            && (is_wsl_service_resource_error(&stdout_decoded, status.code())
                || is_wsl_service_resource_error(&stderr_decoded, status.code())));
    if !is_wsl_sys {
        return None;
    }
    let detail = wsl_err
        .or_else(|| summarize_stream(&stderr_decoded))
        .or_else(|| summarize_stream(&stdout_decoded))
        .unwrap_or_else(|| format!("wsl.exe 异常退出（{status}）"));
    record_wsl_system_failure(distribution, &detail);
    Some(detail)
}

#[derive(Debug, Clone)]
struct BackoffEntry {
    failures: u32,
    blocked_until: Instant,
    last_error: String,
}

/// 线程安全的按 `distro_lower` 聚合指数退避状态机（30s -> 60s -> 120s -> 240s -> 上限 300s，任一次成功立即归零）。
#[derive(Debug, Default)]
pub(crate) struct WslBackoffTracker {
    entries: Mutex<HashMap<String, BackoffEntry>>,
}

impl WslBackoffTracker {
    fn normalize_key(distribution: &str) -> String {
        distribution.trim().to_ascii_lowercase()
    }

    pub(crate) fn check(&self, distribution: &str) -> Option<(Duration, String)> {
        self.check_at(distribution, Instant::now())
    }

    pub(crate) fn check_at(&self, distribution: &str, now: Instant) -> Option<(Duration, String)> {
        let key = Self::normalize_key(distribution);
        if key.is_empty() {
            return None;
        }
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(&key)?;
        let remaining = entry.blocked_until.checked_duration_since(now)?;
        (!remaining.is_zero()).then(|| (remaining, entry.last_error.clone()))
    }

    pub(crate) fn record_failure(&self, distribution: &str, detail: impl Into<String>) -> Duration {
        self.record_failure_at(distribution, detail, Instant::now())
    }

    pub(crate) fn record_failure_at(
        &self,
        distribution: &str,
        detail: impl Into<String>,
        now: Instant,
    ) -> Duration {
        let key = Self::normalize_key(distribution);
        if key.is_empty() {
            return Duration::ZERO;
        }
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let next_failures = guard
            .get(&key)
            .map_or(1, |entry| entry.failures.saturating_add(1));
        let delay = crate::preferences::wsl_exponential_backoff(
            next_failures,
            WSL_BACKOFF_BASE,
            WSL_BACKOFF_MAX,
        );
        guard.insert(
            key,
            BackoffEntry {
                failures: next_failures,
                blocked_until: now + delay,
                last_error: detail.into(),
            },
        );
        delay
    }

    pub(crate) fn record_success(&self, distribution: &str) {
        let key = Self::normalize_key(distribution);
        if key.is_empty() {
            return;
        }
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&key);
    }
}

static WSL_SYSTEM_BACKOFF: OnceLock<WslBackoffTracker> = OnceLock::new();

pub(crate) fn global_wsl_backoff() -> &'static WslBackoffTracker {
    WSL_SYSTEM_BACKOFF.get_or_init(WslBackoffTracker::default)
}

pub(crate) fn check_wsl_backoff(distribution: &str) -> Option<(Duration, String)> {
    global_wsl_backoff().check(distribution)
}

pub(crate) fn record_wsl_system_failure(distribution: &str, detail: impl Into<String>) -> Duration {
    global_wsl_backoff().record_failure(distribution, detail)
}

pub(crate) fn record_wsl_success(distribution: &str) {
    global_wsl_backoff().record_success(distribution);
}

/// 统一格式化处于 WSL 系统异常退避期时的错误描述。
pub(crate) fn format_wsl_backoff_error(
    distribution: &str,
    remaining: Duration,
    last_error: &str,
) -> String {
    let secs = remaining.as_secs().max(1);
    let trimmed = last_error.trim();
    if trimmed.is_empty() {
        format!("WSL 发行版 {distribution} 处于系统异常退避期（剩余 {secs}s）")
    } else {
        format!("WSL 发行版 {distribution} 处于系统异常退避期（剩余 {secs}s）：{trimmed}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_and_backoff_aggregate_by_lowercase_distro() {
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in "Wsl/Service/WSAENOBUFS 内存不足\r\n".encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            extract_wsl_system_error(&utf16, b"").as_deref(),
            Some("Wsl/Service/WSAENOBUFS 内存不足")
        );

        let tracker = WslBackoffTracker::default();
        let t0 = Instant::now();
        assert_eq!(
            tracker.record_failure_at("OPT046-Test-Distro", "err1", t0),
            Duration::from_secs(30)
        );
        assert_eq!(
            tracker.record_failure_at("opt046-test-distro", "err2", t0),
            Duration::from_secs(60)
        );
        assert!(tracker.check_at("OPT046-TEST-DISTRO", t0).is_some());
        tracker.record_success("opt046-test-distro");
        assert!(tracker.check_at("OPT046-Test-Distro", t0).is_none());
    }
}
