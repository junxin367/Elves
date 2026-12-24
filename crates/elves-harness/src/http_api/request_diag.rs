//! 拒绝响应与 FRP 入口拦截的脱敏请求快照与限流诊断记录。
//!
//! 用户要求（2026-12-23）：补充记录拒绝响应（含 `403` FRP 入口拦截）的请求头与连接上下文，
//! 便于后续区分「`Host` 不匹配 / 改写」「未经过已验证 FRP 端口」及延迟重放来源。
//! 安全约束：
//! - 仅在 `>=400` 拒绝响应及 FRP 403 分支落盘，`200`/`101` 正常请求不附带请求头，避免日志膨胀；
//! - 敏感头（凭证、Cookie、Token、密钥、会话、WS 子协议等）一律替换为 `[REDACTED]`，
//!   `Referer` 仅保留 `scheme://authority/path` 并剥离 query/fragment，查询串参数值永不落盘。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Request};
use axum::http::{HeaderMap, Version, header};
use serde_json::{Map, Value, json};

use crate::diagnostic_log::DiagnosticLogger;

pub(super) const REDACTED: &str = "[REDACTED]";
const MAX_DIAG_HEADERS: usize = 40;
const MAX_DIAG_HEADER_VALUE_CHARS: usize = 256;
const MAX_DIAG_PATH_CHARS: usize = 160;
pub(super) const MAX_DIAG_CLOSE_DETAIL_CHARS: usize = 200;
const FRP_REJECT_DEDUP_WINDOW: Duration = Duration::from_secs(10);
const FRP_REJECT_DEDUP_MAX_KEYS: usize = 256;

const SENSITIVE_HEADER_SUBSTRINGS: &[&str] = &[
    "auth",
    "cookie",
    "token",
    "secret",
    "password",
    "key",
    "session",
    "credential",
    "csrf",
    "xsrf",
];

#[derive(Clone, Debug)]
pub(crate) struct FrpBoundaryDiagnostic {
    pub(super) active_frp: bool,
    pub(super) active_host: bool,
    pub(super) has_frp_ingress: bool,
    pub(super) accepted_frp_ingress: bool,
}

impl FrpBoundaryDiagnostic {
    pub(super) fn to_json(&self) -> Value {
        json!({
            "activeFrp": self.active_frp,
            "activeHost": self.active_host,
            "hasFrpIngress": self.has_frp_ingress,
            "acceptedFrpIngress": self.accepted_frp_ingress,
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RequestDiagnosticSnapshot {
    pub(super) method: String,
    pub(super) path: String,
    pub(super) http_version: &'static str,
    pub(super) host: String,
    pub(super) uri_authority: Option<String>,
    pub(super) peer_addr: Option<String>,
    pub(super) headers: Value,
    pub(super) headers_truncated: bool,
}

impl RequestDiagnosticSnapshot {
    pub(super) fn capture(request: &Request) -> Self {
        let (headers, headers_truncated) = sanitize_headers(request.headers());
        let host = sanitize_diag_text(
            super::request_host(request.headers(), request.uri()),
            MAX_DIAG_HEADER_VALUE_CHARS,
        );
        let uri_authority = request
            .uri()
            .authority()
            .map(|authority| sanitize_diag_text(authority.as_str(), MAX_DIAG_HEADER_VALUE_CHARS));
        let peer_addr = request
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|info| info.0.to_string());
        Self {
            method: sanitize_diag_text(request.method().as_str(), 16),
            path: sanitize_diag_text(request.uri().path(), MAX_DIAG_PATH_CHARS),
            http_version: format_http_version(request.version()),
            host,
            uri_authority,
            peer_addr,
            headers,
            headers_truncated,
        }
    }

    pub(super) fn apply_to_detail(&self, detail: &mut Value, frp: Option<&FrpBoundaryDiagnostic>) {
        detail["httpVersion"] = json!(self.http_version);
        detail["host"] = json!(self.host);
        if let Some(authority) = &self.uri_authority {
            detail["uriAuthority"] = json!(authority);
        }
        detail["peerAddr"] = json!(self.peer_addr);
        detail["headers"] = self.headers.clone();
        if self.headers_truncated {
            detail["headersTruncated"] = json!(true);
        }
        if let Some(frp) = frp {
            detail["frpCheck"] = frp.to_json();
        }
    }
}

pub(super) fn sanitize_diag_text(raw: &str, max_chars: usize) -> String {
    let mut chars = raw.chars().filter(|ch| !ch.is_control());
    let shortened: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{shortened}...")
    } else {
        shortened
    }
}

fn format_http_version(version: Version) -> &'static str {
    match version {
        Version::HTTP_09 => "HTTP/0.9",
        Version::HTTP_10 => "HTTP/1.0",
        Version::HTTP_11 => "HTTP/1.1",
        Version::HTTP_2 => "HTTP/2.0",
        Version::HTTP_3 => "HTTP/3.0",
        _ => "HTTP/unknown",
    }
}

fn is_sensitive_header_name(name: &str) -> bool {
    matches!(
        name,
        "authorization"
            | "proxy-authorization"
            | "cookie"
            | "set-cookie"
            | "sec-websocket-protocol"
            | "sec-websocket-key"
            | "x-api-key"
            | "x-auth-token"
    ) || SENSITIVE_HEADER_SUBSTRINGS
        .iter()
        .any(|needle| name.contains(needle))
}

fn sanitize_referer_value(raw: &str) -> String {
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return REDACTED.to_owned();
    };
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        return REDACTED.to_owned();
    }
    // 仅保留 origin 与路径，剔除 userinfo、query 和 fragment，避免泄露 URL 中的一次性凭证或查询参数。
    sanitize_diag_text(
        &format!("{origin}{}", url.path()),
        MAX_DIAG_HEADER_VALUE_CHARS,
    )
}

fn sanitize_headers(headers: &HeaderMap) -> (Value, bool) {
    let mut map = Map::new();
    let mut count = 0usize;
    let mut truncated = false;
    for (name, value) in headers {
        if count >= MAX_DIAG_HEADERS {
            truncated = true;
            break;
        }
        count += 1;
        let key = name.as_str();
        let sanitized = if is_sensitive_header_name(key) {
            REDACTED.to_owned()
        } else if let Ok(text) = value.to_str() {
            if name == header::REFERER {
                sanitize_referer_value(text)
            } else {
                sanitize_diag_text(text, MAX_DIAG_HEADER_VALUE_CHARS)
            }
        } else {
            format!("<non-utf8 len={}>", value.len())
        };
        match map.get_mut(key) {
            None => {
                map.insert(key.to_owned(), Value::String(sanitized));
            }
            Some(Value::String(existing)) => {
                // 同名多条头（例如重复 Host 头）必须保留为数组，便于排查 Host 走私或代理重复注入。
                let first = std::mem::take(existing);
                map.insert(
                    key.to_owned(),
                    Value::Array(vec![Value::String(first), Value::String(sanitized)]),
                );
            }
            Some(Value::Array(items)) => {
                items.push(Value::String(sanitized));
            }
            Some(_) => {}
        }
    }
    (Value::Object(map), truncated)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FrpRejectKey {
    peer_addr: String,
    host: String,
    path: String,
}

struct FrpRejectState {
    last_logged_at: Instant,
    suppressed: u64,
}

struct FrpRejectLimiter {
    window: Duration,
    max_keys: usize,
    entries: Mutex<HashMap<FrpRejectKey, FrpRejectState>>,
}

impl FrpRejectLimiter {
    fn new(window: Duration, max_keys: usize) -> Self {
        Self {
            window,
            max_keys,
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn check(&self, key: FrpRejectKey, now: Instant) -> Option<u64> {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(state) = entries.get_mut(&key) {
            if now.saturating_duration_since(state.last_logged_at) < self.window {
                state.suppressed = state.suppressed.saturating_add(1);
                return None;
            }
            let suppressed = std::mem::take(&mut state.suppressed);
            state.last_logged_at = now;
            return Some(suppressed);
        }
        if entries.len() >= self.max_keys {
            entries.retain(|_, state| {
                now.saturating_duration_since(state.last_logged_at) < self.window
            });
            if entries.len() >= self.max_keys
                && let Some(oldest_key) = entries
                    .iter()
                    .min_by_key(|(_, state)| state.last_logged_at)
                    .map(|(k, _)| k.clone())
            {
                entries.remove(&oldest_key);
            }
        }
        entries.insert(
            key,
            FrpRejectState {
                last_logged_at: now,
                suppressed: 0,
            },
        );
        Some(0)
    }
}

fn global_frp_reject_limiter() -> &'static FrpRejectLimiter {
    static LIMITER: OnceLock<FrpRejectLimiter> = OnceLock::new();
    LIMITER
        .get_or_init(|| FrpRejectLimiter::new(FRP_REJECT_DEDUP_WINDOW, FRP_REJECT_DEDUP_MAX_KEYS))
}

pub(super) fn record_untracked_frp_rejection(
    logger: &DiagnosticLogger,
    snapshot: &RequestDiagnosticSnapshot,
    frp: &FrpBoundaryDiagnostic,
    reason: &str,
) {
    let key = FrpRejectKey {
        peer_addr: snapshot.peer_addr.clone().unwrap_or_default(),
        host: snapshot.host.clone(),
        path: snapshot.path.clone(),
    };
    let Some(suppressed) = global_frp_reject_limiter().check(key, Instant::now()) else {
        return;
    };
    let mut detail = json!({
        "requestId": Value::Null,
        "path": snapshot.path,
        "method": snapshot.method,
        "phase": "frp_rejected",
        "status": 403,
        "durationMs": 0,
        "reason": reason,
        "suppressedPrevious": suppressed,
    });
    snapshot.apply_to_detail(&mut detail, Some(frp));
    let _ = logger.append("remote_access.connection_request", detail);
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn sanitize_headers_redacts_secrets_strips_referer_query_and_preserves_duplicate_hosts() {
        let mut headers = HeaderMap::new();
        headers.append(
            header::HOST,
            HeaderValue::from_static("first.example:39399"),
        );
        headers.append(
            header::HOST,
            HeaderValue::from_static("second.example:39399"),
        );
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer secret-token-value"),
        );
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("elves_device=secret-cookie"),
        );
        headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("elves-channel-v1, codex-channel.secret-ws-token"),
        );
        headers.insert("x-api-key", HeaderValue::from_static("secret-api-key"));
        headers.insert(
            "x-custom-session-id",
            HeaderValue::from_static("secret-session-id"),
        );
        headers.insert(
            header::REFERER,
            HeaderValue::from_static("http://entry.example:39399/chat?token=leak-me#frag-me"),
        );
        headers.insert(
            header::USER_AGENT,
            HeaderValue::from_static("TestAgent/1.0"),
        );
        let long_ua = "a".repeat(MAX_DIAG_HEADER_VALUE_CHARS + 20);
        headers.insert("x-forwarded-for", HeaderValue::from_str(&long_ua).unwrap());

        let (value, truncated) = sanitize_headers(&headers);
        assert!(!truncated);
        assert_eq!(
            value["host"],
            json!(["first.example:39399", "second.example:39399"])
        );
        for sensitive in [
            "authorization",
            "cookie",
            "sec-websocket-protocol",
            "x-api-key",
            "x-custom-session-id",
        ] {
            assert_eq!(value[sensitive], REDACTED, "{sensitive}");
        }
        assert_eq!(value["referer"], "http://entry.example:39399/chat");
        assert_eq!(value["user-agent"], "TestAgent/1.0");
        let xff = value["x-forwarded-for"].as_str().unwrap();
        assert!(xff.ends_with("..."));
        assert_eq!(xff.chars().count(), MAX_DIAG_HEADER_VALUE_CHARS + 3);
        let serialized = value.to_string();
        for secret in [
            "secret-token-value",
            "secret-cookie",
            "secret-ws-token",
            "secret-api-key",
            "secret-session-id",
            "leak-me",
            "frag-me",
        ] {
            assert!(!serialized.contains(secret), "leaked {secret}");
        }
    }

    #[test]
    fn sanitize_headers_caps_entry_count_and_handles_invalid_referer() {
        let mut headers = HeaderMap::new();
        for i in 0..(MAX_DIAG_HEADERS + 5) {
            let name =
                axum::http::header::HeaderName::from_bytes(format!("x-h-{i}").as_bytes()).unwrap();
            headers.insert(name, HeaderValue::from_static("v"));
        }
        let (value, truncated) = sanitize_headers(&headers);
        assert!(truncated);
        assert_eq!(value.as_object().unwrap().len(), MAX_DIAG_HEADERS);
        assert_eq!(
            sanitize_referer_value("not-a-valid-url?token=abc"),
            REDACTED
        );
        assert_eq!(sanitize_referer_value("javascript:alert(1)"), REDACTED);
        assert_eq!(sanitize_diag_text("bad\r\nvalue\0here", 20), "badvaluehere");
    }

    #[test]
    fn frp_reject_limiter_suppresses_within_window_and_reports_count_after_expiry() {
        let limiter = FrpRejectLimiter::new(Duration::from_secs(10), 2);
        let base = Instant::now();
        let key = FrpRejectKey {
            peer_addr: "198.51.100.1:1234".into(),
            host: "entry.example:39399".into(),
            path: "/api/session".into(),
        };
        assert_eq!(limiter.check(key.clone(), base), Some(0));
        assert_eq!(
            limiter.check(key.clone(), base + Duration::from_secs(3)),
            None
        );
        assert_eq!(
            limiter.check(key.clone(), base + Duration::from_secs(9)),
            None
        );
        assert_eq!(limiter.check(key, base + Duration::from_secs(10)), Some(2));
    }
}
