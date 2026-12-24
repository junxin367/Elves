//! macOS WKWebView 同源资源缓存拦截网关。
//!
//! Apple WebKit 硬编码禁止对内置 `http` / `https` 协议注册 `WKURLSchemeHandler`，
//! 而 `WKWebsiteDataStore.proxyConfigurations` 仅支持 macOS 14+（本应用最低支持 macOS 13.0）。
//! 因此在 macOS 原生壳进程内通过本机回环（`127.0.0.1`）同源缓存网关拦截静态资源：
//! - 优先绑定稳定回环端口 `upstream_port + 1`（正式版 `45224` / Debug 版 `46224`，冲突时退回随机端口），
//!   保证主窗口与独立会话/预览窗口共享同一 Origin（`localStorage`、`IndexedDB` 与 `SameSite=Strict` Cookie 持久化不丢）；
//! - 保持主站与隔离 HTML 预览双 Host 严格隔离：
//!   1. 主站 `Host: 127.0.0.1:<gateway_port>` 禁止访问 `/preview` 与 `/preview/*`（固定返回 403）；
//!   2. 隔离预览仅接受精确 `Host: elves-preview-<40小写hex>.localhost:<gateway_port>` 与只读 `GET`/`HEAD /preview/*`，
//!      禁止访问 `/`、`/api/*`、`/ws`、写方法及跨源请求；转发时将 `Host`/`Origin`/`Referer` 改写至 `<upstream_port>`，
//!      并将上游预览响应头 `frame-ancestors http://127.0.0.1:<upstream_port>` 同步改写为 `frame-ancestors http://127.0.0.1:<gateway_port>`；
//!   3. 主文档 `/` 与 `/file-preview.html` 的 `desktop_html_preview_csp` `frame-src` 指向 `http://*.localhost:<gateway_port>`，
//!      且 `POST /api/workspace/html-preview-session` 的 200 JSON 响应同步将 `origin`/`url` 端口改写为 `<gateway_port>`，
//!      实现 `frame-src`、预览 URL 与 `frame-ancestors` 100% 闭环一致而不降级任何安全边界；
//! - `GET`/`HEAD` 主站静态资源统一走 `ResourceCache::may_intercept_uri` + `ResourceCache::response_with_preview_port(&upstream_url, method, Some(gateway_port))`，
//!   复用既有强校验清单协议、SHA-256 摘要校验与 `DEFAULT_SECURITY_HEADERS`；
//! - 未命中资源（`/api/*`、写操作、SSE、Range 媒体流与 WebSocket Upgrade 101）严格改写 `Host`/`Origin`/`Referer` 后流式透传至本机 Harness。

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, ensure};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use url::Url;

use crate::resource_cache::ResourceCache;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
const PREVIEW_HOST_PREFIX: &str = "elves-preview-";
const PREVIEW_HOST_SUFFIX: &str = ".localhost";
const PREVIEW_ORIGIN_ID_HEX_LEN: usize = 40;
const PREVIEW_PATH_PREFIX: &str = "/preview/";
const HTML_PREVIEW_SESSION_API_PATH: &str = "/api/workspace/html-preview-session";
const MAX_REWRITTEN_RESPONSE_BYTES: usize = 1024 * 1024;

/// 严格校验本机隔离 HTML 预览主机名：仅接受 `elves-preview-<40个小写十六进制字符>.localhost`。
pub fn is_valid_preview_hostname(hostname: &str) -> bool {
    let expected_len =
        PREVIEW_HOST_PREFIX.len() + PREVIEW_ORIGIN_ID_HEX_LEN + PREVIEW_HOST_SUFFIX.len();
    if hostname.len() != expected_len {
        return false;
    }
    let Some(rest) = hostname.strip_prefix(PREVIEW_HOST_PREFIX) else {
        return false;
    };
    let Some(origin_id) = rest.strip_suffix(PREVIEW_HOST_SUFFIX) else {
        return false;
    };
    origin_id.len() == PREVIEW_ORIGIN_ID_HEX_LEN
        && origin_id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

/// 严格校验本机隔离 HTML 预览 `Host` 头（`elves-preview-<40小写hex>.localhost:<port>`），
/// 合法时返回不带端口的主机名部分。
pub fn parse_preview_host_header(host: &str, expected_port: u16) -> Option<&str> {
    let port_suffix = format!(":{expected_port}");
    let hostname = host.strip_suffix(&port_suffix)?;
    is_valid_preview_hostname(hostname).then_some(hostname)
}

/// 严格校验本机隔离 HTML 预览 URL（供 macOS WKWebView `on_navigation` 与网关闭环复用）：
/// 仅允许 `http://elves-preview-<40小写hex>.localhost:<expected_port>/preview/<...>`，
/// 拒绝凭据、非 http 协议、错误端口、非小写或非法主机名及非 `/preview/` 路径。
pub fn is_valid_preview_url(url: &Url, expected_port: u16) -> bool {
    url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port() == Some(expected_port)
        && url.host_str().is_some_and(is_valid_preview_hostname)
        && url.path().starts_with(PREVIEW_PATH_PREFIX)
        && url.path().len() > PREVIEW_PATH_PREFIX.len()
}

/// 判断 URL 主机名是否属于内部隔离预览子域名命名空间（`elves-preview-*.localhost`），
/// 防止未通过严格校验的内部预览地址被误外跳至系统默认浏览器。
pub fn is_preview_namespace_url(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        let lower = host.to_ascii_lowercase();
        lower.starts_with(PREVIEW_HOST_PREFIX) && lower.ends_with(PREVIEW_HOST_SUFFIX)
    })
}

pub struct MacCacheGateway {
    gateway_home: Url,
    upstream_home: Url,
    shutdown: Arc<Notify>,
    task: tokio::task::JoinHandle<()>,
}

impl MacCacheGateway {
    /// 启动仅监听 `127.0.0.1` 的同源资源缓存拦截网关。
    pub async fn start(upstream_home: Url, cache: Arc<ResourceCache>) -> anyhow::Result<Self> {
        ensure!(
            upstream_home.scheme() == "http" && upstream_home.host_str() == Some("127.0.0.1"),
            "macOS 缓存网关仅支持本机回环 127.0.0.1 上游"
        );
        let upstream_port = upstream_home
            .port()
            .context("本机 Harness 上游地址缺少显式端口")?;
        let preferred_port = upstream_port.checked_add(1).filter(|&p| p >= 1024);
        let listener = match preferred_port {
            Some(port) => match TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => listener,
                Err(_) => TcpListener::bind(("127.0.0.1", 0)).await?,
            },
            None => TcpListener::bind(("127.0.0.1", 0)).await?,
        };
        let local_addr = listener.local_addr()?;
        Self::from_listener(listener, local_addr, upstream_home, upstream_port, cache)
    }

    fn from_listener(
        listener: TcpListener,
        local_addr: SocketAddr,
        upstream_home: Url,
        upstream_port: u16,
        cache: Arc<ResourceCache>,
    ) -> anyhow::Result<Self> {
        let gateway_port = local_addr.port();
        let gateway_home = Url::parse(&format!("http://127.0.0.1:{gateway_port}/"))?;
        let shutdown = Arc::new(Notify::new());
        let shutdown_signal = shutdown.clone();
        let upstream_for_task = upstream_home.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_signal.notified() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else {
                            break;
                        };
                        let cache = cache.clone();
                        let upstream_home = upstream_for_task.clone();
                        tokio::spawn(async move {
                            let _ = handle_connection(
                                stream,
                                gateway_port,
                                upstream_port,
                                &upstream_home,
                                &cache,
                            )
                            .await;
                        });
                    }
                }
            }
        });
        Ok(Self {
            gateway_home,
            upstream_home,
            shutdown,
            task,
        })
    }

    pub fn gateway_home(&self) -> &Url {
        &self.gateway_home
    }

    pub fn upstream_home(&self) -> &Url {
        &self.upstream_home
    }

    pub fn stop(&self) {
        self.shutdown.notify_waiters();
        self.task.abort();
    }
}

impl Drop for MacCacheGateway {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RequestScope<'a> {
    Workspace,
    IsolatedPreview { hostname: &'a str },
}

struct ParsedRequest<'a> {
    method: &'a str,
    target: &'a str,
    path_only: &'a str,
    version: &'a str,
    scope: RequestScope<'a>,
    headers: Vec<(&'a str, &'a str)>,
    is_websocket_upgrade: bool,
    content_length: Option<u64>,
    has_transfer_encoding: bool,
}

enum ParseError {
    BadRequest(&'static str),
    Forbidden(&'static str),
    MethodNotAllowed(&'static str),
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|window| window == b"\r\n\r\n")
}

fn is_valid_http_method(method: &str) -> bool {
    !method.is_empty()
        && method.len() <= 16
        && method
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte == b'-')
}

fn is_preview_path(path: &str) -> bool {
    path == "/preview" || path.starts_with(PREVIEW_PATH_PREFIX)
}

fn parse_and_validate_request<'a>(
    head_text: &'a str,
    gateway_port: u16,
) -> Result<ParsedRequest<'a>, ParseError> {
    let mut lines = head_text.split("\r\n");
    let request_line = lines
        .next()
        .ok_or(ParseError::BadRequest("缺少 HTTP 请求行"))?;
    let mut parts = request_line.split(' ');
    let method = parts
        .next()
        .filter(|value| is_valid_http_method(value))
        .ok_or(ParseError::BadRequest("无效 HTTP 请求方法"))?;
    let target = parts
        .next()
        .filter(|value| value.starts_with('/') && !value.starts_with("//"))
        .ok_or(ParseError::BadRequest("仅接受相对路径请求目标"))?;
    let version = parts
        .next()
        .filter(|value| matches!(*value, "HTTP/1.1" | "HTTP/1.0"))
        .ok_or(ParseError::BadRequest("不支持的 HTTP 协议版本"))?;
    if parts.next().is_some() {
        return Err(ParseError::BadRequest("HTTP 请求行格式错误"));
    }

    let path_only = target.split(['?', '#']).next().unwrap_or(target);

    let mut headers = Vec::new();
    let mut seen_host: Option<&str> = None;
    let mut seen_origin: Option<&str> = None;
    let mut content_length: Option<u64> = None;
    let mut has_transfer_encoding = false;
    let mut connection_upgrade = false;
    let mut upgrade_websocket = false;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((raw_name, raw_value)) = line.split_once(':') else {
            return Err(ParseError::BadRequest("无效 HTTP 请求头"));
        };
        let name = raw_name.trim();
        let value = raw_value.trim();
        if name.is_empty()
            || name
                .bytes()
                .any(|byte| byte <= 0x20 || byte >= 0x7f || byte == b':')
        {
            return Err(ParseError::BadRequest("HTTP 请求头名称无效"));
        }
        if name.eq_ignore_ascii_case("host") {
            if let Some(previous) = seen_host
                && !previous.eq_ignore_ascii_case(value)
            {
                return Err(ParseError::BadRequest("检测到重复且冲突的 Host 头"));
            }
            seen_host = Some(value);
        } else if name.eq_ignore_ascii_case("origin") {
            if let Some(previous) = seen_origin
                && !previous.eq_ignore_ascii_case(value)
            {
                return Err(ParseError::BadRequest("检测到重复且冲突的 Origin 头"));
            }
            seen_origin = Some(value);
        } else if name.eq_ignore_ascii_case("content-length") {
            let parsed = value
                .parse::<u64>()
                .map_err(|_| ParseError::BadRequest("无效 Content-Length 头"))?;
            if let Some(previous) = content_length
                && previous != parsed
            {
                return Err(ParseError::BadRequest("检测到冲突的 Content-Length 头"));
            }
            content_length = Some(parsed);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            has_transfer_encoding = true;
        } else if name.eq_ignore_ascii_case("connection") {
            if value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
            {
                connection_upgrade = true;
            }
        } else if name.eq_ignore_ascii_case("upgrade") && value.eq_ignore_ascii_case("websocket") {
            upgrade_websocket = true;
        }
        headers.push((name, value));
    }

    if content_length.is_some() && has_transfer_encoding {
        return Err(ParseError::BadRequest(
            "不能同时携带 Content-Length 与 Transfer-Encoding",
        ));
    }

    let Some(host) = seen_host else {
        return Err(ParseError::Forbidden("缺少本机 Host 头"));
    };

    let is_websocket_upgrade = connection_upgrade && upgrade_websocket;
    let workspace_host = format!("127.0.0.1:{gateway_port}");

    let scope = if host.eq_ignore_ascii_case(&workspace_host) {
        if is_preview_path(path_only) {
            return Err(ParseError::Forbidden("HTML 预览只能通过独立隔离来源访问"));
        }
        let expected_origin = format!("http://127.0.0.1:{gateway_port}");
        if let Some(origin) = seen_origin
            && !origin.eq_ignore_ascii_case(&expected_origin)
        {
            return Err(ParseError::Forbidden("拒绝跨来源请求"));
        }
        RequestScope::Workspace
    } else if let Some(hostname) = parse_preview_host_header(host, gateway_port) {
        if !path_only.starts_with(PREVIEW_PATH_PREFIX)
            || path_only.len() <= PREVIEW_PATH_PREFIX.len()
        {
            return Err(ParseError::Forbidden(
                "隔离预览来源不允许访问工作区接口或页面",
            ));
        }
        if is_websocket_upgrade || !matches!(method, "GET" | "HEAD") {
            return Err(ParseError::MethodNotAllowed("HTML 预览仅支持只读访问"));
        }
        let expected_origin = format!("http://{hostname}:{gateway_port}");
        if let Some(origin) = seen_origin
            && !origin.eq_ignore_ascii_case(&expected_origin)
        {
            return Err(ParseError::Forbidden("HTML 预览拒绝跨来源请求"));
        }
        RequestScope::IsolatedPreview { hostname }
    } else {
        return Err(ParseError::Forbidden("Elves 本机入口只接受本机工作区地址"));
    };

    Ok(ParsedRequest {
        method,
        target,
        path_only,
        version,
        scope,
        headers,
        is_websocket_upgrade,
        content_length,
        has_transfer_encoding,
    })
}

fn rewrite_referer(value: &str, gateway_origin: &str, upstream_origin: &str) -> Option<String> {
    if value.len() < gateway_origin.len() {
        return None;
    }
    let (prefix, rest) = value.split_at(gateway_origin.len());
    if !prefix.eq_ignore_ascii_case(gateway_origin) {
        return None;
    }
    if rest.is_empty() || rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#') {
        Some(format!("{upstream_origin}{rest}"))
    } else {
        None
    }
}

fn is_html_preview_session_create(parsed: &ParsedRequest<'_>) -> bool {
    parsed.scope == RequestScope::Workspace
        && !parsed.is_websocket_upgrade
        && parsed.method == "POST"
        && parsed.path_only == HTML_PREVIEW_SESSION_API_PATH
}

fn build_upstream_request_head(
    parsed: &ParsedRequest<'_>,
    gateway_port: u16,
    upstream_port: u16,
) -> Vec<u8> {
    let workspace_gateway_origin = format!("http://127.0.0.1:{gateway_port}");
    let workspace_upstream_origin = format!("http://127.0.0.1:{upstream_port}");
    let (upstream_host, upstream_origin, preview_gateway_origin) = match parsed.scope {
        RequestScope::Workspace => (
            format!("127.0.0.1:{upstream_port}"),
            workspace_upstream_origin.clone(),
            None,
        ),
        RequestScope::IsolatedPreview { hostname } => (
            format!("{hostname}:{upstream_port}"),
            format!("http://{hostname}:{upstream_port}"),
            Some(format!("http://{hostname}:{gateway_port}")),
        ),
    };
    let strip_accept_encoding = is_html_preview_session_create(parsed);

    let mut out = Vec::with_capacity(512);
    out.extend_from_slice(parsed.method.as_bytes());
    out.push(b' ');
    out.extend_from_slice(parsed.target.as_bytes());
    out.push(b' ');
    out.extend_from_slice(parsed.version.as_bytes());
    out.extend_from_slice(b"\r\n");

    let mut wrote_host = false;
    for &(name, value) in &parsed.headers {
        if name.eq_ignore_ascii_case("host") {
            if !wrote_host {
                out.extend_from_slice(b"Host: ");
                out.extend_from_slice(upstream_host.as_bytes());
                out.extend_from_slice(b"\r\n");
                wrote_host = true;
            }
            continue;
        }
        if name.eq_ignore_ascii_case("origin") {
            out.extend_from_slice(b"Origin: ");
            out.extend_from_slice(upstream_origin.as_bytes());
            out.extend_from_slice(b"\r\n");
            continue;
        }
        if name.eq_ignore_ascii_case("referer") {
            let rewritten = preview_gateway_origin
                .as_deref()
                .and_then(|preview_origin| rewrite_referer(value, preview_origin, &upstream_origin))
                .or_else(|| {
                    rewrite_referer(value, &workspace_gateway_origin, &workspace_upstream_origin)
                });
            out.extend_from_slice(b"Referer: ");
            out.extend_from_slice(rewritten.as_deref().unwrap_or(value).as_bytes());
            out.extend_from_slice(b"\r\n");
            continue;
        }
        if strip_accept_encoding && name.eq_ignore_ascii_case("accept-encoding") {
            continue;
        }
        if !parsed.is_websocket_upgrade
            && (name.eq_ignore_ascii_case("connection")
                || name.eq_ignore_ascii_case("keep-alive")
                || name.eq_ignore_ascii_case("proxy-connection"))
        {
            continue;
        }
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(value.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    if !parsed.is_websocket_upgrade {
        out.extend_from_slice(b"Connection: close\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out
}

/// 在单条 `Content-Security-Policy` 头值中，仅对指定指令（如 `frame-ancestors` / `frame-src`）
/// 将精确匹配的来源 token 从 `from_origin` 改写为 `to_origin`，绝不改动其他指令或前缀相似的端口。
fn rewrite_csp_directive_origin(
    policy: &str,
    directive_name: &str,
    from_origin: &str,
    to_origin: &str,
) -> String {
    policy
        .split(';')
        .map(|directive| {
            let trimmed = directive.trim();
            let mut tokens = trimmed.split_ascii_whitespace();
            let Some(name) = tokens.next() else {
                return directive.to_owned();
            };
            if !name.eq_ignore_ascii_case(directive_name) {
                return directive.to_owned();
            }
            let leading_ws = &directive[..directive.len() - directive.trim_start().len()];
            let mut rebuilt = String::with_capacity(directive.len() + 16);
            rebuilt.push_str(leading_ws);
            rebuilt.push_str(name);
            for token in tokens {
                rebuilt.push(' ');
                if token.eq_ignore_ascii_case(from_origin) {
                    rebuilt.push_str(to_origin);
                } else {
                    rebuilt.push_str(token);
                }
            }
            rebuilt
        })
        .collect::<Vec<_>>()
        .join(";")
}

fn rewrite_response_head_csp(
    head_bytes: &[u8],
    directive_name: &str,
    from_origin: &str,
    to_origin: &str,
) -> Vec<u8> {
    let Ok(head_text) = std::str::from_utf8(head_bytes) else {
        let mut raw = Vec::with_capacity(head_bytes.len() + 4);
        raw.extend_from_slice(head_bytes);
        raw.extend_from_slice(b"\r\n\r\n");
        return raw;
    };
    let mut lines = head_text.split("\r\n");
    let Some(status_line) = lines.next() else {
        let mut raw = Vec::with_capacity(head_bytes.len() + 4);
        raw.extend_from_slice(head_bytes);
        raw.extend_from_slice(b"\r\n\r\n");
        return raw;
    };
    let mut out = String::with_capacity(head_text.len() + 32);
    out.push_str(status_line);
    out.push_str("\r\n");
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-security-policy")
        {
            let rewritten =
                rewrite_csp_directive_origin(value.trim(), directive_name, from_origin, to_origin);
            out.push_str(name);
            out.push_str(": ");
            out.push_str(&rewritten);
            out.push_str("\r\n");
        } else {
            out.push_str(line);
            out.push_str("\r\n");
        }
    }
    out.push_str("\r\n");
    out.into_bytes()
}

fn rewrite_html_preview_session_json(
    body: &[u8],
    upstream_port: u16,
    gateway_port: u16,
) -> Option<Vec<u8>> {
    let mut payload: Value = serde_json::from_slice(body).ok()?;
    let obj = payload.as_object_mut()?;
    if obj.get("ok") != Some(&Value::Bool(true)) {
        return None;
    }
    let mut changed = false;
    if let Some(origin_str) = obj.get("origin").and_then(Value::as_str)
        && let Ok(origin_url) = Url::parse(origin_str)
        && origin_url.scheme() == "http"
        && origin_url.username().is_empty()
        && origin_url.password().is_none()
        && origin_url.port() == Some(upstream_port)
        && let Some(host) = origin_url
            .host_str()
            .filter(|h| is_valid_preview_hostname(h))
    {
        obj.insert(
            "origin".to_owned(),
            Value::String(format!("http://{host}:{gateway_port}")),
        );
        changed = true;
    }
    if let Some(url_str) = obj.get("url").and_then(Value::as_str)
        && let Ok(mut parsed_url) = Url::parse(url_str)
        && is_valid_preview_url(&parsed_url, upstream_port)
        && parsed_url.set_port(Some(gateway_port)).is_ok()
    {
        obj.insert("url".to_owned(), Value::String(parsed_url.into()));
        changed = true;
    }
    changed.then(|| serde_json::to_vec(&payload).ok()).flatten()
}

fn decode_chunked_body(raw: &[u8], max_bytes: usize) -> Option<Vec<u8>> {
    let mut cursor = raw;
    let mut decoded = Vec::new();
    loop {
        let crlf = cursor.windows(2).position(|w| w == b"\r\n")?;
        let size_line = std::str::from_utf8(&cursor[..crlf]).ok()?;
        let size_hex = size_line.split(';').next()?.trim();
        let chunk_len = usize::from_str_radix(size_hex, 16).ok()?;
        cursor = &cursor[crlf + 2..];
        if chunk_len == 0 {
            return Some(decoded);
        }
        if decoded.len().saturating_add(chunk_len) > max_bytes || cursor.len() < chunk_len + 2 {
            return None;
        }
        decoded.extend_from_slice(&cursor[..chunk_len]);
        if &cursor[chunk_len..chunk_len + 2] != b"\r\n" {
            return None;
        }
        cursor = &cursor[chunk_len + 2..];
    }
}

enum HeadReadStatus {
    Ready(Vec<u8>, Vec<u8>),
    TooLarge,
    ClosedOrTimeout,
}

async fn read_http_head<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
    timeout: Option<Duration>,
) -> anyhow::Result<HeadReadStatus> {
    let mut buffer = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_header_end(&buffer) {
            break pos;
        }
        if buffer.len() >= MAX_HEADER_BYTES {
            return Ok(HeadReadStatus::TooLarge);
        }
        let count = match timeout {
            Some(limit) => match tokio::time::timeout(limit, reader.read(&mut chunk)).await {
                Ok(Ok(n)) => n,
                _ => return Ok(HeadReadStatus::ClosedOrTimeout),
            },
            None => reader.read(&mut chunk).await?,
        };
        if count == 0 {
            return Ok(HeadReadStatus::ClosedOrTimeout);
        }
        buffer.extend_from_slice(&chunk[..count]);
    };
    let head = buffer[..header_end].to_vec();
    let rest = buffer[header_end + 4..].to_vec();
    Ok(HeadReadStatus::Ready(head, rest))
}

async fn read_upstream_head<R: tokio::io::AsyncRead + Unpin>(
    upstream_read: &mut R,
) -> anyhow::Result<Option<(Vec<u8>, Vec<u8>)>> {
    match read_http_head(upstream_read, None).await? {
        HeadReadStatus::Ready(head, rest) => Ok(Some((head, rest))),
        HeadReadStatus::TooLarge | HeadReadStatus::ClosedOrTimeout => Ok(None),
    }
}

async fn forward_with_csp_rewrite<R, W>(
    upstream_read: &mut R,
    client_write: &mut W,
    directive_name: &str,
    from_origin: &str,
    to_origin: &str,
) -> anyhow::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let Some((head_bytes, leftover_body)) = read_upstream_head(upstream_read).await? else {
        return Ok(());
    };
    let rewritten_head =
        rewrite_response_head_csp(&head_bytes, directive_name, from_origin, to_origin);
    client_write.write_all(&rewritten_head).await?;
    if !leftover_body.is_empty() {
        client_write.write_all(&leftover_body).await?;
    }
    let _ = tokio::io::copy(upstream_read, client_write).await;
    Ok(())
}

async fn forward_html_preview_session_response<R, W>(
    upstream_read: &mut R,
    client_write: &mut W,
    upstream_port: u16,
    gateway_port: u16,
) -> anyhow::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let Some((head_bytes, mut raw_body)) = read_upstream_head(upstream_read).await? else {
        return Ok(());
    };
    let mut chunk = [0u8; 4096];
    let mut overflowed = raw_body.len() > MAX_REWRITTEN_RESPONSE_BYTES;
    while !overflowed {
        let count = upstream_read.read(&mut chunk).await?;
        if count == 0 {
            break;
        }
        if raw_body.len().saturating_add(count) > MAX_REWRITTEN_RESPONSE_BYTES {
            raw_body.extend_from_slice(&chunk[..count]);
            overflowed = true;
            break;
        }
        raw_body.extend_from_slice(&chunk[..count]);
    }
    if overflowed {
        client_write.write_all(&head_bytes).await?;
        client_write.write_all(b"\r\n\r\n").await?;
        client_write.write_all(&raw_body).await?;
        let _ = tokio::io::copy(upstream_read, client_write).await;
        return Ok(());
    }

    if let Ok(head_text) = std::str::from_utf8(&head_bytes) {
        let mut lines = head_text.split("\r\n");
        let status_line = lines.next().unwrap_or("");
        let is_200 = status_line
            .split_ascii_whitespace()
            .nth(1)
            .is_some_and(|code| code == "200");
        let header_lines: Vec<&str> = lines.filter(|line| !line.is_empty()).collect();
        let is_chunked = header_lines.iter().any(|line| {
            line.split_once(':').is_some_and(|(name, value)| {
                name.trim().eq_ignore_ascii_case("transfer-encoding")
                    && value.to_ascii_lowercase().contains("chunked")
            })
        });
        let has_compressed_encoding = header_lines.iter().any(|line| {
            line.split_once(':').is_some_and(|(name, value)| {
                name.trim().eq_ignore_ascii_case("content-encoding")
                    && !value.trim().eq_ignore_ascii_case("identity")
            })
        });
        if is_200 && !has_compressed_encoding {
            let decoded_body = if is_chunked {
                decode_chunked_body(&raw_body, MAX_REWRITTEN_RESPONSE_BYTES)
            } else {
                Some(raw_body.clone())
            };
            if let Some(plain_body) = decoded_body
                && let Some(rewritten_body) =
                    rewrite_html_preview_session_json(&plain_body, upstream_port, gateway_port)
            {
                let mut out_head = String::with_capacity(head_text.len() + 64);
                out_head.push_str(status_line);
                out_head.push_str("\r\n");
                for line in header_lines {
                    if let Some((name, _)) = line.split_once(':') {
                        let trimmed = name.trim();
                        if trimmed.eq_ignore_ascii_case("content-length")
                            || trimmed.eq_ignore_ascii_case("transfer-encoding")
                            || trimmed.eq_ignore_ascii_case("connection")
                        {
                            continue;
                        }
                    }
                    out_head.push_str(line);
                    out_head.push_str("\r\n");
                }
                out_head.push_str(&format!(
                    "Content-Length: {}\r\nConnection: close\r\n\r\n",
                    rewritten_body.len()
                ));
                client_write.write_all(out_head.as_bytes()).await?;
                client_write.write_all(&rewritten_body).await?;
                return Ok(());
            }
        }
    }

    client_write.write_all(&head_bytes).await?;
    client_write.write_all(b"\r\n\r\n").await?;
    client_write.write_all(&raw_body).await?;
    Ok(())
}

async fn write_error_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    message: &str,
) -> std::io::Result<()> {
    let body = message.as_bytes();
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

async fn handle_connection(
    mut client: TcpStream,
    gateway_port: u16,
    upstream_port: u16,
    upstream_home: &Url,
    cache: &ResourceCache,
) -> anyhow::Result<()> {
    let (head_buf, rest_buf) = match read_http_head(&mut client, Some(HEADER_READ_TIMEOUT)).await? {
        HeadReadStatus::Ready(head, rest) => (head, rest),
        HeadReadStatus::TooLarge => {
            let _ = write_error_response(
                &mut client,
                431,
                "Request Header Fields Too Large",
                "请求头过大",
            )
            .await;
            return Ok(());
        }
        HeadReadStatus::ClosedOrTimeout => return Ok(()),
    };

    let head_bytes = head_buf.as_slice();
    let pre_read_body = rest_buf.as_slice();
    let Ok(head_text) = std::str::from_utf8(head_bytes) else {
        let _ = write_error_response(&mut client, 400, "Bad Request", "HTTP 请求头包含无效 UTF-8")
            .await;
        return Ok(());
    };

    let parsed = match parse_and_validate_request(head_text, gateway_port) {
        Ok(parsed) => parsed,
        Err(ParseError::BadRequest(msg)) => {
            let _ = write_error_response(&mut client, 400, "Bad Request", msg).await;
            return Ok(());
        }
        Err(ParseError::Forbidden(msg)) => {
            let _ = write_error_response(&mut client, 403, "Forbidden", msg).await;
            return Ok(());
        }
        Err(ParseError::MethodNotAllowed(msg)) => {
            let _ = write_error_response(&mut client, 405, "Method Not Allowed", msg).await;
            return Ok(());
        }
    };

    // 主工作区静态资源同源强校验缓存拦截：直接复用 ResourceCache（清单协议 + SHA-256 + DEFAULT_SECURITY_HEADERS），
    // 并让主文档 `/` 与 `/file-preview.html` 的 desktop_html_preview_csp `frame-src` 指向 `gateway_port`。
    // 隔离 HTML 预览请求绝不命中主工作区缓存。
    if parsed.scope == RequestScope::Workspace
        && !parsed.is_websocket_upgrade
        && matches!(parsed.method, "GET" | "HEAD")
    {
        let upstream_url_text = format!("http://127.0.0.1:{upstream_port}{}", parsed.target);
        if cache.may_intercept_uri(&upstream_url_text)
            && let Ok(upstream_url) = Url::parse(&upstream_url_text)
            && upstream_url.origin() == upstream_home.origin()
            && let Some(cached) =
                cache.response_with_preview_port(&upstream_url, parsed.method, Some(gateway_port))
        {
            let mut response = Vec::with_capacity(64 + cached.headers.len() + cached.bytes.len());
            response.extend_from_slice(b"HTTP/1.1 200 OK\r\nConnection: close\r\n");
            response.extend_from_slice(cached.headers.as_bytes());
            if !cached.headers.ends_with("\r\n") {
                response.extend_from_slice(b"\r\n");
            }
            response.extend_from_slice(b"\r\n");
            if !cached.bytes.is_empty() {
                response.extend_from_slice(cached.bytes.as_ref());
            }
            client.write_all(&response).await?;
            client.flush().await?;
            let _ = client.shutdown().await;
            return Ok(());
        }
    }

    // 未命中静态缓存或隔离 HTML 预览请求：转发到本机 Harness（含 /api/*、POST/PUT/DELETE、SSE、Range、WebSocket 101 与隔离 /preview/*）。
    let mut upstream = match TcpStream::connect(("127.0.0.1", upstream_port)).await {
        Ok(stream) => stream,
        Err(_) => {
            let _ = write_error_response(
                &mut client,
                502,
                "Bad Gateway",
                "本机 Elves Harness 服务暂不可用，请稍后重试",
            )
            .await;
            return Ok(());
        }
    };

    let upstream_head = build_upstream_request_head(&parsed, gateway_port, upstream_port);
    upstream.write_all(&upstream_head).await?;

    if parsed.is_websocket_upgrade {
        if !pre_read_body.is_empty() {
            upstream.write_all(pre_read_body).await?;
        }
        upstream.flush().await?;
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
        return Ok(());
    }

    let (mut client_read, mut client_write) = client.into_split();
    let (mut upstream_read, mut upstream_write) = upstream.into_split();

    let pre_read_owned = pre_read_body.to_vec();
    let content_length = parsed.content_length;
    let has_transfer_encoding = parsed.has_transfer_encoding;

    let forward_body = tokio::spawn(async move {
        if let Some(total) = content_length {
            let to_send_from_buf = (total as usize).min(pre_read_owned.len());
            if to_send_from_buf > 0 {
                let _ = upstream_write
                    .write_all(&pre_read_owned[..to_send_from_buf])
                    .await;
            }
            let remaining = total.saturating_sub(to_send_from_buf as u64);
            if remaining > 0 {
                let mut limited = client_read.take(remaining);
                let _ = tokio::io::copy(&mut limited, &mut upstream_write).await;
            }
            let _ = upstream_write.flush().await;
        } else if has_transfer_encoding {
            if !pre_read_owned.is_empty() {
                let _ = upstream_write.write_all(&pre_read_owned).await;
            }
            let _ = tokio::io::copy(&mut client_read, &mut upstream_write).await;
            let _ = upstream_write.flush().await;
        } else {
            let _ = upstream_write.flush().await;
        }
    });

    if matches!(parsed.scope, RequestScope::IsolatedPreview { .. }) {
        // 将 Harness 隔离预览响应头中的 `frame-ancestors http://127.0.0.1:<upstream_port>`
        // 同步改写为 `frame-ancestors http://127.0.0.1:<gateway_port>`，确保 WKWebView 严格匹配。
        let from_ancestor = format!("http://127.0.0.1:{upstream_port}");
        let to_ancestor = format!("http://127.0.0.1:{gateway_port}");
        let _ = forward_with_csp_rewrite(
            &mut upstream_read,
            &mut client_write,
            "frame-ancestors",
            &from_ancestor,
            &to_ancestor,
        )
        .await;
    } else if is_html_preview_session_create(&parsed) {
        let _ = forward_html_preview_session_response(
            &mut upstream_read,
            &mut client_write,
            upstream_port,
            gateway_port,
        )
        .await;
    } else if parsed.scope == RequestScope::Workspace
        && matches!(parsed.path_only, "/" | "/file-preview.html")
    {
        // 主文档未命中缓存时的兜底路径：同样将 `frame-src` 端口对齐至 `gateway_port`。
        let from_frame = format!("http://*.localhost:{upstream_port}");
        let to_frame = format!("http://*.localhost:{gateway_port}");
        let _ = forward_with_csp_rewrite(
            &mut upstream_read,
            &mut client_write,
            "frame-src",
            &from_frame,
            &to_frame,
        )
        .await;
    } else {
        let _ = tokio::io::copy(&mut upstream_read, &mut client_write).await;
    }
    let _ = client_write.flush().await;
    let _ = client_write.shutdown().await;
    forward_body.abort();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn send_raw_http(port: u16, request: &[u8]) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request).await.unwrap();
        stream.flush().await.unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        String::from_utf8_lossy(&response).into_owned()
    }

    #[test]
    fn preview_host_and_url_validators_enforce_strict_lowercase_hex_port_and_path() {
        let valid_hex = "0123456789abcdef0123456789abcdef01234567";
        let valid_host = format!("elves-preview-{valid_hex}.localhost");
        assert!(is_valid_preview_hostname(&valid_host));
        assert_eq!(
            parse_preview_host_header(&format!("{valid_host}:45224"), 45224),
            Some(valid_host.as_str())
        );

        let valid_url = Url::parse(&format!(
            "http://{valid_host}:45224/preview/lease-1/index.html"
        ))
        .unwrap();
        assert!(is_valid_preview_url(&valid_url, 45224));
        assert!(is_preview_namespace_url(&valid_url));

        // 拒绝错误端口、大写十六进制、长度不符、多余子域、凭据、非 http、以及非 /preview/ 路径。
        assert!(!is_valid_preview_url(&valid_url, 45223));
        assert!(!is_valid_preview_hostname(&format!(
            "elves-preview-{}.localhost",
            valid_hex.to_ascii_uppercase()
        )));
        assert!(
            parse_preview_host_header(
                &format!(
                    "elves-preview-{}.localhost:45224",
                    valid_hex.to_ascii_uppercase()
                ),
                45224
            )
            .is_none()
        );
        assert!(!is_valid_preview_hostname("elves-preview-short.localhost"));
        assert!(!is_valid_preview_hostname(&format!(
            "elves-preview-{valid_hex}.evil.localhost"
        )));
        assert!(!is_valid_preview_hostname(&format!(
            "elves-preview-{}g.localhost",
            &valid_hex[..39]
        )));

        for bad_url in [
            format!("https://{valid_host}:45224/preview/lease-1/index.html"),
            format!("http://user:pass@{valid_host}:45224/preview/lease-1/index.html"),
            format!("http://{valid_host}:45224/"),
            format!("http://{valid_host}:45224/api/session"),
            format!("http://{valid_host}:45224/preview"),
            format!("http://{valid_host}:45224/preview/"),
            "http://127.0.0.1:45224/preview/lease-1/index.html".to_owned(),
            "http://example.com:45224/preview/lease-1/index.html".to_owned(),
        ] {
            let parsed = Url::parse(&bad_url).unwrap();
            assert!(!is_valid_preview_url(&parsed, 45224), "应拒绝 {bad_url}");
        }
    }

    async fn read_mock_request(socket: &mut TcpStream) -> String {
        const MAX_MOCK_REQUEST_BYTES: usize = 64 * 1024;
        let mut buf = Vec::with_capacity(1024);
        let mut chunk = [0u8; 4096];
        let mut expected_total: Option<usize> = None;

        // 网关会按 header 与 body 分包转发 POST；循环读满 \r\n\r\n 与 Content-Length，避免慢速 VM 上单次 read 截断请求体。
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while buf.len() < MAX_MOCK_REQUEST_BYTES {
                let Ok(n) = socket.read(&mut chunk).await else {
                    break;
                };
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if expected_total.is_none()
                    && let Some(header_end) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                {
                    let body_start = header_end + 4;
                    let headers = String::from_utf8_lossy(&buf[..header_end]);
                    let content_length = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.trim()
                                .eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    expected_total = Some(body_start.saturating_add(content_length));
                }
                if let Some(total) = expected_total
                    && buf.len() >= total
                {
                    break;
                }
            }
        })
        .await;

        String::from_utf8_lossy(&buf).into_owned()
    }

    async fn start_test_gateway(upstream_home: &Url) -> (tempfile::TempDir, MacCacheGateway) {
        let cache_dir = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(cache_dir.path().to_path_buf()).unwrap();
        cache.enable();
        cache.prepare(upstream_home, true).await.unwrap();
        let gateway = MacCacheGateway::start(upstream_home.clone(), cache)
            .await
            .unwrap();
        (cache_dir, gateway)
    }

    #[tokio::test]
    async fn gateway_serves_verified_cache_enforces_same_origin_and_proxies_api_and_websocket() {
        let upstream_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let upstream_home = Url::parse(&format!("http://127.0.0.1:{upstream_port}/")).unwrap();

        // 启动模拟上游 Harness：验证改写后的 Host/Origin/Referer、Cookie 透传与 WebSocket 101 升级。
        let upstream_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = upstream_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let req = read_mock_request(&mut socket).await;
                    if req.starts_with("GET /ws ") {
                        let resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n";
                        let _ = socket.write_all(resp.as_bytes()).await;
                        let _ = socket.flush().await;
                        let mut echo = [0u8; 64];
                        if let Ok(m) = socket.read(&mut echo).await
                            && m > 0
                        {
                            let _ = socket.write_all(&echo[..m]).await;
                            let _ = socket.flush().await;
                        }
                        let _ = socket.shutdown().await;
                        return;
                    }
                    let body = format!("UPSTREAM_OK\n{req}");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.flush().await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        let (_cache_dir, gateway) = start_test_gateway(&upstream_home).await;
        assert_eq!(gateway.upstream_home(), &upstream_home);
        let gateway_port = gateway.gateway_home().port().unwrap();

        // 1. 静态主文档 `/` 直接命中 ResourceCache，含 DEFAULT_SECURITY_HEADERS 与指向 gateway_port 的 desktop_html_preview_csp。
        let home_resp = send_raw_http(
            gateway_port,
            format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{gateway_port}\r\n\r\n").as_bytes(),
        )
        .await;
        assert!(home_resp.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(home_resp.contains("x-frame-options: DENY"));
        assert!(home_resp.contains("x-content-type-options: nosniff"));
        assert!(
            home_resp.contains(&format!(
                "frame-src 'self' http://*.localhost:{gateway_port}"
            )),
            "缓存主文档 CSP 必须把隔离 HTML 预览 frame-src 端口指向网关端口：{home_resp}"
        );
        assert!(home_resp.contains("ipc:"));

        // 2. 跨源 Host、跨源 Origin 与主 Host 访问 /preview/* 必须被 403 拒绝。
        let bad_host = send_raw_http(
            gateway_port,
            b"GET / HTTP/1.1\r\nHost: evil.example:45224\r\n\r\n",
        )
        .await;
        assert!(bad_host.starts_with("HTTP/1.1 403 Forbidden"));

        let bad_origin = send_raw_http(
            gateway_port,
            format!(
                "POST /api/ping HTTP/1.1\r\nHost: 127.0.0.1:{gateway_port}\r\nOrigin: https://evil.example\r\nContent-Length: 0\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(bad_origin.starts_with("HTTP/1.1 403 Forbidden"));

        let preview_blocked = send_raw_http(
            gateway_port,
            format!(
                "GET /preview/lease-1/index.html HTTP/1.1\r\nHost: 127.0.0.1:{gateway_port}\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(preview_blocked.starts_with("HTTP/1.1 403 Forbidden"));

        // 3. /api/* 写请求透传至上游，Host/Origin/Referer 改写为上游，Cookie 与请求体完整保留。
        let api_resp = send_raw_http(
            gateway_port,
            format!(
                "POST /api/echo?x=1 HTTP/1.1\r\nHost: 127.0.0.1:{gateway_port}\r\nOrigin: http://127.0.0.1:{gateway_port}\r\nReferer: http://127.0.0.1:{gateway_port}/?thread=1\r\nCookie: elves_desktop=secret-token\r\nContent-Length: 11\r\n\r\nhello=world"
            )
            .as_bytes(),
        )
        .await;
        assert!(api_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(api_resp.contains("UPSTREAM_OK"));
        assert!(api_resp.contains(&format!("Host: 127.0.0.1:{upstream_port}")));
        assert!(api_resp.contains(&format!("Origin: http://127.0.0.1:{upstream_port}")));
        assert!(api_resp.contains(&format!(
            "Referer: http://127.0.0.1:{upstream_port}/?thread=1"
        )));
        assert!(api_resp.contains("Cookie: elves_desktop=secret-token"));
        assert!(api_resp.contains("hello=world"));

        // 4. WebSocket 101 Upgrade 双向字节流透明转发。
        let mut ws = TcpStream::connect(("127.0.0.1", gateway_port))
            .await
            .unwrap();
        let ws_req = format!(
            "GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{gateway_port}\r\nOrigin: http://127.0.0.1:{gateway_port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
        );
        ws.write_all(ws_req.as_bytes()).await.unwrap();
        ws.flush().await.unwrap();
        let mut handshake = vec![0u8; 256];
        let n = ws.read(&mut handshake).await.unwrap();
        assert!(
            String::from_utf8_lossy(&handshake[..n])
                .starts_with("HTTP/1.1 101 Switching Protocols")
        );
        ws.write_all(b"ping-frame").await.unwrap();
        ws.flush().await.unwrap();
        let mut echoed = [0u8; 10];
        ws.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"ping-frame");

        gateway.stop();
        upstream_task.abort();
    }

    #[tokio::test]
    async fn gateway_closes_isolated_html_preview_loop_with_matching_csp_and_strict_isolation() {
        let preview_hex = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
        let preview_hostname = format!("elves-preview-{preview_hex}.localhost");

        let upstream_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let upstream_home = Url::parse(&format!("http://127.0.0.1:{upstream_port}/")).unwrap();

        let preview_host_for_upstream = preview_hostname.clone();
        let upstream_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = upstream_listener.accept().await else {
                    break;
                };
                let preview_host = preview_host_for_upstream.clone();
                tokio::spawn(async move {
                    let req = read_mock_request(&mut socket).await;
                    if req.starts_with("POST /api/workspace/html-preview-session ") {
                        let json_body = serde_json::json!({
                            "ok": true,
                            "leaseId": "lease-mac-1",
                            "origin": format!("http://{preview_host}:{upstream_port}"),
                            "url": format!("http://{preview_host}:{upstream_port}/preview/lease-mac-1/demo/index.html"),
                            "path": "demo/index.html",
                            "outsideWorkspace": false,
                        })
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
                            json_body.len()
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                        let _ = socket.flush().await;
                        let _ = socket.shutdown().await;
                        return;
                    }
                    if req.starts_with("GET /preview/lease-mac-1/demo/index.html ") {
                        // 模拟 Harness html_preview::serve_asset：校验上游 Host 为 upstream_port 并下发 frame-ancestors upstream_port。
                        let expected_host_header = format!("Host: {preview_host}:{upstream_port}");
                        if !req.contains(&expected_host_header) {
                            let err = "HTTP/1.1 403 Forbidden\r\nContent-Length: 8\r\nConnection: close\r\n\r\nbad-host";
                            let _ = socket.write_all(err.as_bytes()).await;
                            let _ = socket.flush().await;
                            let _ = socket.shutdown().await;
                            return;
                        }
                        let html = format!("<!doctype html><h1>preview ok</h1><!-- {req} -->");
                        let csp = format!(
                            "sandbox allow-scripts allow-same-origin allow-forms; default-src 'self' data: blob:; frame-src 'none'; frame-ancestors http://127.0.0.1:{upstream_port}; form-action 'none'"
                        );
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nContent-Security-Policy: {csp}\r\nCross-Origin-Resource-Policy: same-origin\r\nConnection: close\r\n\r\n{html}",
                            html.len()
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                        let _ = socket.flush().await;
                        let _ = socket.shutdown().await;
                    }
                });
            }
        });

        let (_cache_dir, gateway) = start_test_gateway(&upstream_home).await;
        let gateway_port = gateway.gateway_home().port().unwrap();
        assert_ne!(gateway_port, upstream_port);

        // 1. 主文档 `/` 与 `/file-preview.html` 响应头的 frame-src 均指向 gateway_port。
        for doc_path in ["/", "/file-preview.html"] {
            let doc_resp = send_raw_http(
                gateway_port,
                format!("GET {doc_path} HTTP/1.1\r\nHost: 127.0.0.1:{gateway_port}\r\n\r\n")
                    .as_bytes(),
            )
            .await;
            assert!(doc_resp.starts_with("HTTP/1.1 200 OK\r\n"), "{doc_path}");
            assert!(
                doc_resp.contains(&format!(
                    "frame-src 'self' http://*.localhost:{gateway_port}"
                )),
                "{doc_path} 应把 frame-src 指向 gateway_port={gateway_port}：{doc_resp}"
            );
            assert!(
                !doc_resp.contains(&format!("http://*.localhost:{upstream_port}")),
                "{doc_path} 不得残留 upstream_port={upstream_port}"
            );
        }

        // 2. POST /api/workspace/html-preview-session 响应体的 origin/url 端口同步改写为 gateway_port。
        let session_req_body = r#"{"path":"demo/index.html"}"#;
        let session_resp = send_raw_http(
            gateway_port,
            format!(
                "POST /api/workspace/html-preview-session HTTP/1.1\r\nHost: 127.0.0.1:{gateway_port}\r\nOrigin: http://127.0.0.1:{gateway_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{session_req_body}",
                session_req_body.len()
            )
            .as_bytes(),
        )
        .await;
        assert!(session_resp.starts_with("HTTP/1.1 200 OK\r\n"));
        let (_, session_body) = session_resp.split_once("\r\n\r\n").unwrap();
        let session_json: Value = serde_json::from_str(session_body).unwrap();
        assert_eq!(
            session_json["origin"],
            format!("http://{preview_hostname}:{gateway_port}")
        );
        assert_eq!(
            session_json["url"],
            format!("http://{preview_hostname}:{gateway_port}/preview/lease-mac-1/demo/index.html")
        );
        let preview_url = Url::parse(session_json["url"].as_str().unwrap()).unwrap();
        assert!(is_valid_preview_url(&preview_url, gateway_port));

        // 3. 通过隔离预览 Host 请求网关 `/preview/...`：上游收到改写后的 upstream_port Host，
        //    客户端收到改写后的 `frame-ancestors http://127.0.0.1:<gateway_port>`，与主页面 Origin 100% 闭环一致。
        let preview_resp = send_raw_http(
            gateway_port,
            format!(
                "GET {} HTTP/1.1\r\nHost: {preview_hostname}:{gateway_port}\r\nReferer: http://127.0.0.1:{gateway_port}/\r\n\r\n",
                preview_url.path()
            )
            .as_bytes(),
        )
        .await;
        assert!(
            preview_resp.starts_with("HTTP/1.1 200 OK\r\n"),
            "合法隔离预览请求应成功放行：{preview_resp}"
        );
        let (preview_head, preview_body) = preview_resp.split_once("\r\n\r\n").unwrap();
        assert!(
            preview_head.contains(&format!("frame-ancestors http://127.0.0.1:{gateway_port};")),
            "预览响应头 frame-ancestors 必须改写为 gateway_port：{preview_head}"
        );
        assert!(
            !preview_head.contains(&format!("http://127.0.0.1:{upstream_port}")),
            "预览响应头不得残留 upstream_port：{preview_head}"
        );
        assert!(preview_head.contains("sandbox allow-scripts allow-same-origin allow-forms;"));
        assert!(preview_body.contains("<h1>preview ok</h1>"));
        assert!(preview_body.contains(&format!("Host: {preview_hostname}:{upstream_port}")));
        assert!(preview_body.contains(&format!("Referer: http://127.0.0.1:{upstream_port}/")));

        // 4. 严格隔离负向验证：
        // (a) 主站 127.0.0.1:<gateway_port> 严禁访问 /preview/*。
        let main_preview = send_raw_http(
            gateway_port,
            format!(
                "GET /preview/lease-mac-1/demo/index.html HTTP/1.1\r\nHost: 127.0.0.1:{gateway_port}\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(main_preview.starts_with("HTTP/1.1 403 Forbidden"));

        // (b) 隔离预览 Host 严禁访问 /api/*、/ 或空 /preview。
        for forbidden_path in ["/", "/api/session", "/preview", "/preview/"] {
            let resp = send_raw_http(
                gateway_port,
                format!(
                    "GET {forbidden_path} HTTP/1.1\r\nHost: {preview_hostname}:{gateway_port}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await;
            assert!(
                resp.starts_with("HTTP/1.1 403 Forbidden"),
                "隔离预览 Host 访问 {forbidden_path} 必须 403：{resp}"
            );
        }

        // (c) 隔离预览 Host 严禁写方法与 WebSocket Upgrade（返回 405）。
        let post_preview = send_raw_http(
            gateway_port,
            format!(
                "POST /preview/lease-mac-1/demo/index.html HTTP/1.1\r\nHost: {preview_hostname}:{gateway_port}\r\nContent-Length: 0\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(post_preview.starts_with("HTTP/1.1 405 Method Not Allowed"));

        let ws_preview = send_raw_http(
            gateway_port,
            format!(
                "GET /preview/lease-mac-1/demo/index.html HTTP/1.1\r\nHost: {preview_hostname}:{gateway_port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(ws_preview.starts_with("HTTP/1.1 405 Method Not Allowed"));

        // (d) 隔离预览 Host 携带主站或其他跨源 Origin 必须 403 拒绝。
        let cross_origin_preview = send_raw_http(
            gateway_port,
            format!(
                "GET /preview/lease-mac-1/demo/index.html HTTP/1.1\r\nHost: {preview_hostname}:{gateway_port}\r\nOrigin: http://127.0.0.1:{gateway_port}\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert!(cross_origin_preview.starts_with("HTTP/1.1 403 Forbidden"));

        // (e) 非法格式或错误端口的 elves-preview Host 必须 403 拒绝。
        for bad_preview_host in [
            format!(
                "elves-preview-{}.localhost:{gateway_port}",
                preview_hex.to_ascii_uppercase()
            ),
            format!("elves-preview-short.localhost:{gateway_port}"),
            format!("elves-preview-{preview_hex}.localhost:{upstream_port}"),
            format!("elves-preview-{preview_hex}.evil.localhost:{gateway_port}"),
        ] {
            let resp = send_raw_http(
                gateway_port,
                format!(
                    "GET /preview/lease-mac-1/demo/index.html HTTP/1.1\r\nHost: {bad_preview_host}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await;
            assert!(
                resp.starts_with("HTTP/1.1 403 Forbidden"),
                "非法预览 Host {bad_preview_host} 必须 403：{resp}"
            );
        }

        gateway.stop();
        upstream_task.abort();
    }
}
