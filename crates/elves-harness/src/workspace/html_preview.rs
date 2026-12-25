//! Elves 本机桌面端 HTML 隔离预览（OPT-018）：
//! 通过与主站 `127.0.0.1:<port>` 跨源的本机回环隔离 Host（`elves-preview-<40hex>.localhost:<port>`）
//! 及短租约只读静态路由 `/preview/{lease_id}/{*path}`，在复用既有回环端口前提下对齐 Android
//! `WorkspacePreview` 的跨目录相对资源、HTTPS 外链与独立本地存储能力，并维持 Origin/Cookie/API 硬隔离。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use elves_core::strip_verbatim_prefix;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{
    ApiError, PathBase, REQUEST_TIMEOUT, WebState, apply_no_store_safe_headers, browser_file_mime,
    no_store, path_has_git_component, read_local, resolve_file_target_with_registered_projects,
};

#[path = "html_preview_finder.rs"]
mod html_preview_finder;

pub(crate) const PREVIEW_HOST_PREFIX: &str = "elves-preview-";
const PREVIEW_PATH_PREFIX: &str = "/preview/";
const ORIGIN_ID_HEX_LEN: usize = 40;
const MAX_LEASES_PER_OWNER: usize = 64;
const MAX_TOTAL_LEASES: usize = 256;
const LEASE_IDLE_TTL: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_PREVIEW_PATH_BYTES: usize = 16 * 1024;

// 对齐 Android `WorkspacePreview.java` 网页静态资源白名单，并覆盖基础 HTML 内嵌音视频与字幕。
const ALLOWED_WEB_ASSET_EXTENSIONS: &[&str] = &[
    "html", "htm", "xhtml", "css", "js", "mjs", "cjs", "json", "jsonl", "map", "svg", "png", "jpg",
    "jpeg", "gif", "webp", "avif", "ico", "bmp", "woff", "woff2", "ttf", "otf", "eot", "wasm",
    "mp3", "mp4", "webm", "ogg", "wav", "vtt",
];

#[derive(Clone)]
struct HtmlPreviewLease {
    origin_id: String,
    owner: String,
    device: crate::Device,
    desktop_port: u16,
    root: PathBuf,
    last_used_at: Instant,
}

struct RegistryEntries {
    secret: String,
    leases: VecDeque<(String, HtmlPreviewLease)>,
}

pub(crate) struct Registry(Mutex<RegistryEntries>);

impl Default for Registry {
    fn default() -> Self {
        Self(Mutex::new(RegistryEntries {
            secret: crate::random_token(),
            leases: VecDeque::new(),
        }))
    }
}

pub(crate) fn is_preview_path(path: &str) -> bool {
    path == "/preview" || path.starts_with(PREVIEW_PATH_PREFIX)
}

/// 校验并提取本机隔离预览 Host 中的 40 位十六进制来源标识。
/// 仅接受 `elves-preview-<40hex>.localhost:<desktop_port>`，严格拦截其他端口、多余层级或非法字符。
pub(crate) fn parse_preview_host(host: &str, desktop_port: u16) -> Option<String> {
    let suffix = format!(".localhost:{desktop_port}");
    if host.len() != PREVIEW_HOST_PREFIX.len() + ORIGIN_ID_HEX_LEN + suffix.len() {
        return None;
    }
    let lowered = host.to_ascii_lowercase();
    let rest = lowered.strip_prefix(PREVIEW_HOST_PREFIX)?;
    let origin_id = rest.strip_suffix(&suffix)?;
    if origin_id.len() != ORIGIN_ID_HEX_LEN
        || !origin_id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return None;
    }
    Some(origin_id.to_owned())
}

/// 生成本机隔离预览专用 CSP：允许独立来源脚本/样式/存储/HTTPS 静态资源与同源相对读取，
/// 并通过 `frame-ancestors http://127.0.0.1:<port>` 仅允许本机 Elves 主页面嵌套，禁止弹窗/下载/顶层导航/外发连接。
pub(crate) fn html_preview_csp(desktop_port: u16) -> String {
    // 用户要求（OPT-018）：对齐手机 App WorkspacePreview 能力，allow-same-origin 仅用于独立隔离源，
    // 绝不放宽主站 127.0.0.1:<port> 的同源安全边界；禁用 allow-modals / allow-top-navigation / allow-downloads。
    format!(
        "sandbox allow-scripts allow-same-origin allow-forms; \
         default-src 'self' data: blob:; \
         style-src 'self' 'unsafe-inline' https: data:; \
         script-src 'self' 'unsafe-inline' 'unsafe-eval' https:; \
         img-src 'self' https: data: blob:; \
         font-src 'self' https: data: blob:; \
         media-src 'self' https: data: blob:; \
         connect-src 'self'; \
         frame-src 'none'; \
         object-src 'none'; \
         worker-src 'none'; \
         base-uri 'none'; \
         frame-ancestors http://127.0.0.1:{desktop_port}; \
         form-action 'none'"
    )
}

fn is_html_extension(path: &str) -> bool {
    extension_lower(path).is_some_and(|ext| matches!(ext.as_str(), "html" | "htm" | "xhtml"))
}

fn extension_lower(path: &str) -> Option<String> {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    let (_, ext) = file_name.rsplit_once('.')?;
    if ext.is_empty() {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

fn is_allowed_web_asset_extension(path: &str) -> bool {
    extension_lower(path).is_some_and(|ext| ALLOWED_WEB_ASSET_EXTENSIONS.contains(&ext.as_str()))
}

fn encode_uri_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(*byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut encoded, "%{byte:02X}");
        }
    }
    encoded
}

fn encode_relative_uri_path(relative: &str) -> String {
    relative
        .split('/')
        .map(encode_uri_segment)
        .collect::<Vec<_>>()
        .join("/")
}

pub(crate) fn decode_percent_segment(raw: &str) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            let decoded = ((hi << 4) | lo) as u8;
            // 禁止在路径段中夹带编码后的分隔符或空字节（%2F/%5C/%00）。
            if matches!(decoded, b'/' | b'\\' | 0) {
                return None;
            }
            out.push(decoded);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn has_double_encoded_forbidden_seq(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if bytes[i] == b'%' {
            let pair = [
                bytes[i + 1].to_ascii_lowercase(),
                bytes[i + 2].to_ascii_lowercase(),
            ];
            if matches!(&pair, b"2e" | b"2f" | b"5c" | b"00") {
                return true;
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    false
}

fn validate_decoded_segment(segment: &str) -> Result<(), ApiError> {
    if segment.is_empty()
        || segment.starts_with('.')
        || segment.contains(':')
        || segment.contains('\\')
        || segment.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
        || has_double_encoded_forbidden_seq(segment)
    {
        return Err(ApiError::new(403, "不允许在 HTML 预览中访问该路径"));
    }
    Ok(())
}

/// 逐段解码并校验原始请求路径中的相对路径（对齐 `WorkspacePreview.java:146-197`）：
/// 拒绝隐藏文件/目录（`.*`/`.git`）、目录穿越、Windows ADS（`:`）、反斜杠、控制字符、双重编码与非网页资源扩展名。
fn decode_and_validate_asset_path(raw_uri_path: &str, lease_id: &str) -> Result<String, ApiError> {
    let expected_prefix = format!("{PREVIEW_PATH_PREFIX}{lease_id}/");
    let raw_relative = raw_uri_path
        .strip_prefix(&expected_prefix)
        .ok_or_else(|| ApiError::new(403, "HTML 预览路径无效"))?;
    if raw_relative.is_empty() || raw_relative.len() > MAX_PREVIEW_PATH_BYTES {
        return Err(ApiError::new(400, "HTML 预览文件路径无效"));
    }
    let mut decoded_segments = Vec::new();
    for raw_seg in raw_relative.split('/') {
        let segment = decode_percent_segment(raw_seg)
            .ok_or_else(|| ApiError::new(403, "HTML 预览路径包含非法编码"))?;
        validate_decoded_segment(&segment)?;
        decoded_segments.push(segment);
    }
    let relative = decoded_segments.join("/");
    if !is_allowed_web_asset_extension(&relative) {
        return Err(ApiError::new(403, "该文件类型不在 HTML 预览资源白名单内"));
    }
    Ok(relative)
}

/// 计算 HTML 预览的物理根与相对路径：
/// - 工作区内 HTML 保留工作区逻辑根，支持 `temp/a.html` 通过 `../assets/...` 访问工作区内跨目录资源；
/// - 工作区外本机 HTML 收窄逻辑根至该 HTML 所在父目录，禁止 `../` 向上读取无关磁盘目录。
fn narrow_preview_scope(
    root: PathBuf,
    relative: String,
    outside_workspace: bool,
) -> Result<(PathBuf, String), ApiError> {
    if !outside_workspace {
        return Ok((root, relative));
    }
    let full = root.join(&relative);
    let parent = full
        .parent()
        .ok_or_else(|| ApiError::new(403, "无法确定工作区外 HTML 文件所在目录"))?
        .to_path_buf();
    let file_name = full
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiError::new(400, "HTML 文件名无效"))?
        .to_owned();
    Ok((parent, file_name))
}

/// 严格校验目标资源规范化后仍位于预览逻辑根内（禁止通过工作区内符号链接越界读取本机凭据或无关目录）。
fn ensure_strict_root_containment(root: &Path, relative: &str) -> Result<(), ApiError> {
    let canonical_root = std::fs::canonicalize(root)
        .map_err(|_| ApiError::new(404, "HTML 预览工作区根目录不存在"))?;
    let candidate = root.join(relative);
    let canonical_target = match std::fs::canonicalize(&candidate) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ApiError::new(404, "资源文件不存在"));
        }
        Err(_) => return Err(ApiError::new(403, "无法解析 HTML 预览资源路径")),
    };
    if path_has_git_component(&canonical_target) {
        return Err(ApiError::new(403, "不允许在 HTML 预览中访问 Git 内部文件"));
    }
    let norm_root = PathBuf::from(
        strip_verbatim_prefix(&canonical_root, false)
            .to_string_lossy()
            .replace('\\', "/"),
    );
    let norm_target = PathBuf::from(
        strip_verbatim_prefix(&canonical_target, false)
            .to_string_lossy()
            .replace('\\', "/"),
    );
    if !norm_target.starts_with(&norm_root) {
        return Err(ApiError::new(403, "HTML 预览资源不能越出当前预览边界"));
    }
    Ok(())
}

fn preview_asset_mime(path: &str, bytes: &[u8]) -> &'static str {
    let (base_mime, _) = browser_file_mime(path, bytes);
    if base_mime != "application/octet-stream" && base_mime != "text/plain; charset=utf-8" {
        return base_mime;
    }
    match extension_lower(path).as_deref() {
        Some("avif") => "image/avif",
        Some("bmp") => "image/bmp",
        Some("svg") => "image/svg+xml",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("eot") => "application/vnd.ms-fontobject",
        Some("wasm") => "application/wasm",
        Some("mp3") => "audio/mpeg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("ogg") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("vtt") => "text/vtt; charset=utf-8",
        _ => base_mime,
    }
}

fn prune_expired_leases(entries: &mut RegistryEntries, now: Instant) {
    entries
        .leases
        .retain(|(_, lease)| now.saturating_duration_since(lease.last_used_at) <= LEASE_IDLE_TTL);
}

fn register_lease(
    registry: &Registry,
    owner: String,
    device: crate::Device,
    desktop_port: u16,
    root: PathBuf,
) -> (String, String) {
    let now = Instant::now();
    let mut guard = registry.0.lock().unwrap_or_else(|error| error.into_inner());
    prune_expired_leases(&mut guard, now);

    let root_for_key = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let canonical_root_key = strip_verbatim_prefix(&root_for_key, false)
        .to_string_lossy()
        .replace('\\', "/");
    let full_digest = elves_core::sha256_hex(&format!(
        "{}\n{}\n{}\n{}",
        guard.secret, desktop_port, owner, canonical_root_key
    ));
    let origin_id = full_digest[..ORIGIN_ID_HEX_LEN].to_owned();

    // 每次预览会话签发独立 lease_id（同工作区仍共享同一 origin_id 以保留 localStorage），
    // 防止同文件同时在右侧标签与独立预览窗口打开时，关闭一处误撤销另一处租约；
    // 刷新与切回源码时前端会显式 DELETE 释放旧租约，同时保留单用户 64 / 全局 256 / 2h TTL 上限兜底。
    if guard
        .leases
        .iter()
        .filter(|(_, item)| item.owner == owner)
        .count()
        >= MAX_LEASES_PER_OWNER
        && let Some(oldest_pos) = guard
            .leases
            .iter()
            .position(|(_, item)| item.owner == owner)
    {
        guard.leases.remove(oldest_pos);
    }
    while guard.leases.len() >= MAX_TOTAL_LEASES {
        guard.leases.pop_front();
    }

    let lease_id = crate::random_token();
    guard.leases.push_back((
        lease_id.clone(),
        HtmlPreviewLease {
            origin_id: origin_id.clone(),
            owner,
            device,
            desktop_port,
            root,
            last_used_at: now,
        },
    ));
    (lease_id, origin_id)
}

fn lookup_lease(
    registry: &Registry,
    lease_id: &str,
    expected_origin_id: &str,
    desktop_port: u16,
) -> Option<HtmlPreviewLease> {
    let now = Instant::now();
    let mut guard = registry.0.lock().unwrap_or_else(|error| error.into_inner());
    prune_expired_leases(&mut guard, now);
    let pos = guard.leases.iter().position(|(id, lease)| {
        id == lease_id
            && lease.origin_id == expected_origin_id
            && lease.desktop_port == desktop_port
    })?;
    let (id, mut lease) = guard.leases.remove(pos).unwrap();
    lease.last_used_at = now;
    let cloned = lease.clone();
    guard.leases.push_back((id, lease));
    Some(cloned)
}

fn remove_lease(registry: &Registry, lease_id: &str, owner: &str) -> bool {
    let mut guard = registry.0.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(pos) = guard
        .leases
        .iter()
        .position(|(id, lease)| id == lease_id && lease.owner == owner)
    {
        guard.leases.remove(pos);
        true
    } else {
        false
    }
}

pub(crate) fn preview_error_response(error: ApiError) -> Response {
    let mut response = error.into_response();
    apply_no_store_safe_headers(response.headers_mut());
    response
}

/// 签发本机桌面端 HTML 预览租约：`POST /api/workspace/html-preview-session`。
pub(crate) async fn create_session(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(mut payload): Json<Value>,
) -> Result<Response, ApiError> {
    if !state.desktop {
        return Err(ApiError::new(403, "HTML 预览仅可在 Elves 本机客户端使用"));
    }
    let previous = payload
        .as_object_mut()
        .and_then(|obj| obj.remove("leaseId"));
    let requested = payload.get("path").and_then(Value::as_str).unwrap_or("");
    if requested.is_empty() || requested.len() > MAX_PREVIEW_PATH_BYTES {
        return Err(ApiError::new(400, "文件路径无效"));
    }
    let device = crate::authorized(&state, &headers).await?;
    let authorization = state.authorization(device.clone(), None);
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let (cwd, context) = crate::workspace_file_context(&state, &payload, &authorization).await?;
    let (resolved_root, resolved_path, outside_workspace, revision, watch) =
        tokio::time::timeout(REQUEST_TIMEOUT, async {
            let (root, path, outside) = resolve_file_target_with_registered_projects(
                &state,
                cwd,
                &context,
                requested,
                false,
                PathBase::WorkspaceRoot,
                &authorization,
            )
            .await?;
            if !is_html_extension(&path) {
                return Err(ApiError::new(422, "仅支持预览 .html / .htm / .xhtml 文件"));
            }
            let watch = super::live::FileWatch::start(&state, &payload, &root, outside).await?;
            let (narrow_root, narrow_rel) = narrow_preview_scope(root, path, outside)?;
            for segment in narrow_rel.split('/') {
                validate_decoded_segment(segment)?;
            }
            let check_root = narrow_root.clone();
            let check_rel = narrow_rel.clone();
            let revision = super::path_security::PathAccessPolicy::desktop()
                .run_blocking(move || {
                    ensure_strict_root_containment(&check_root, &check_rel)?;
                    let side = read_local(&check_root, &check_rel)?;
                    if !side.exists() {
                        return Err(ApiError::new(404, "文件不存在或已被删除"));
                    }
                    if side.is_unsupported() {
                        return Err(ApiError::new(422, "目录或操作系统特殊文件不支持 HTML 预览"));
                    }
                    if side.is_truncated() {
                        return Err(ApiError::new(
                            413,
                            "HTML 文件超过 4 MiB，暂不支持标签页内预览，请查看源码或在浏览器打开",
                        ));
                    }
                    Ok::<_, ApiError>(format!("{:x}", Sha256::digest(side.into_bytes())))
                })
                .await
                .map_err(|_| ApiError::new(503, "读取 HTML 文件失败"))??;
            Ok::<_, ApiError>((narrow_root, narrow_rel, outside, revision, watch))
        })
        .await
        .map_err(|_| ApiError::new(504, "准备 HTML 预览超时，请重试"))??;
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;

    let owner = super::preview_owner_key(&authorization);
    let port = state.settings.port;
    // 静默复核不重建未变化的 iframe；只续用当前设备、端口和授权目录下仍有效的租约。
    if super::requested_revision(&payload)? == Some(&revision)
        && let Some(Value::String(previous)) = previous
    {
        let mut guard = state
            .controller
            .workspace
            .html_previews()
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune_expired_leases(&mut guard, now);
        if let Some((_, lease)) = guard.leases.iter_mut().find(|(id, lease)| {
            *id == previous
                && lease.owner == owner
                && lease.desktop_port == port
                && lease.root == resolved_root
        }) {
            lease.last_used_at = now;
            return Ok(no_store(watch.attach(
                json!({"ok":true,"notModified":true,"revision":revision}),
            )));
        }
    }
    let (lease_id, origin_id) = register_lease(
        state.controller.workspace.html_previews(),
        owner,
        device,
        port,
        resolved_root,
    );
    let origin = format!("http://{PREVIEW_HOST_PREFIX}{origin_id}.localhost:{port}");
    let encoded_entry = encode_relative_uri_path(&resolved_path);
    let url = format!("{origin}{PREVIEW_PATH_PREFIX}{lease_id}/{encoded_entry}");
    Ok(no_store(watch.attach(json!({
        "ok": true,
        "revision": revision,
        "leaseId": lease_id,
        "origin": origin,
        "url": url,
        "path": resolved_path,
        "outsideWorkspace": outside_workspace,
    }))))
}

/// 撤销本机桌面端 HTML 预览租约：`DELETE /api/workspace/html-preview-session/{id}`。
pub(crate) async fn delete_session(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(lease_id): AxumPath<String>,
) -> Result<Response, ApiError> {
    if !state.desktop {
        return Err(ApiError::new(403, "HTML 预览仅可在 Elves 本机客户端使用"));
    }
    if lease_id.is_empty() || lease_id.len() > 256 {
        return Err(ApiError::new(400, "预览租约标识无效"));
    }
    let device = crate::authorized(&state, &headers).await?;
    let authorization = state.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let owner = super::preview_owner_key(&authorization);
    let removed = remove_lease(
        state.controller.workspace.html_previews(),
        &lease_id,
        &owner,
    );
    Ok(no_store(json!({
        "ok": true,
        "removed": removed,
    })))
}

/// 在独立隔离 Host 下只读提供 HTML 主文档与白名单静态资源：`GET`/`HEAD /preview/{lease_id}/{*path}`。
pub(crate) async fn serve_asset(
    State(state): State<WebState>,
    method: Method,
    headers: HeaderMap,
    uri: Uri,
    AxumPath((lease_id, _wildcard)): AxumPath<(String, String)>,
) -> Response {
    match serve_asset_inner(state, method, headers, uri, lease_id).await {
        Ok(response) => response,
        Err(error) => preview_error_response(error),
    }
}

async fn serve_asset_inner(
    state: WebState,
    method: Method,
    headers: HeaderMap,
    uri: Uri,
    lease_id: String,
) -> Result<Response, ApiError> {
    if !state.desktop {
        return Err(ApiError::new(403, "HTML 预览仅可在 Elves 本机客户端使用"));
    }
    if !matches!(method, Method::GET | Method::HEAD) {
        return Err(ApiError::new(405, "HTML 预览仅支持只读访问"));
    }
    let host = crate::http_api::request_host(&headers, &uri);
    let origin_id = parse_preview_host(host, state.settings.port)
        .ok_or_else(|| ApiError::new(403, "HTML 预览只能通过独立隔离来源访问"))?;
    let lease = lookup_lease(
        state.controller.workspace.html_previews(),
        &lease_id,
        &origin_id,
        state.settings.port,
    )
    .ok_or_else(|| ApiError::new(404, "HTML 预览租约已失效，请刷新重新打开"))?;

    let authorization = state.authorization(lease.device.clone(), None);
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;

    // 用户要求（2026-12-23 D1 无框融合方案）：HTML 预览直接配合预览渲染效果支持标签页内查找，不能出现“HTML 受限”提示。
    // 同隔离源（'self'）内置只读查找桥接脚本与样式复用同一租约与设备授权校验，不放宽任何 CSP 指令。
    let finder_js_path = format!(
        "{PREVIEW_PATH_PREFIX}{lease_id}/{}",
        html_preview_finder::FINDER_SCRIPT_FILE
    );
    if uri.path() == finder_js_path {
        return build_preview_asset_response(
            &method,
            "application/javascript; charset=utf-8",
            html_preview_finder::FINDER_JS.as_bytes().to_vec(),
            state.settings.port,
        );
    }
    let finder_css_path = format!(
        "{PREVIEW_PATH_PREFIX}{lease_id}/{}",
        html_preview_finder::FINDER_STYLE_FILE
    );
    if uri.path() == finder_css_path {
        return build_preview_asset_response(
            &method,
            "text/css; charset=utf-8",
            html_preview_finder::FINDER_CSS.as_bytes().to_vec(),
            state.settings.port,
        );
    }

    // 从原始 URI path 逐段解码并严格校验，拦截 %2F/%5C/%00/隐藏目录/非网页扩展名。
    let relative = decode_and_validate_asset_path(uri.path(), &lease_id)?;
    let root = lease.root.clone();
    let rel_for_read = relative.clone();
    let bytes = tokio::time::timeout(REQUEST_TIMEOUT, async move {
        super::path_security::PathAccessPolicy::desktop()
            .run_blocking(move || {
                ensure_strict_root_containment(&root, &rel_for_read)?;
                let side = read_local(&root, &rel_for_read)?;
                if !side.exists() {
                    return Err(ApiError::new(404, "资源文件不存在"));
                }
                if side.is_unsupported() {
                    return Err(ApiError::new(403, "不支持在 HTML 预览中读取目录或特殊文件"));
                }
                if side.is_truncated() {
                    return Err(ApiError::new(413, "预览资源超过 4 MiB 上限"));
                }
                Ok::<_, ApiError>(side.into_bytes())
            })
            .await
            .map_err(|_| ApiError::new(503, "读取 HTML 预览资源失败"))?
    })
    .await
    .map_err(|_| ApiError::new(504, "读取 HTML 预览资源超时"))??;

    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;

    let content_type = preview_asset_mime(&relative, &bytes);
    let final_bytes = if is_html_extension(&relative) {
        html_preview_finder::inject_finder_into_html_bytes(bytes, &lease_id)
    } else {
        bytes
    };
    build_preview_asset_response(&method, content_type, final_bytes, state.settings.port)
}

fn build_preview_asset_response(
    method: &Method,
    content_type: &'static str,
    bytes: Vec<u8>,
    desktop_port: u16,
) -> Result<Response, ApiError> {
    let content_length = bytes.len();
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    let resp_headers = response.headers_mut();
    resp_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    if let Ok(len_header) = HeaderValue::from_str(&content_length.to_string()) {
        resp_headers.insert(header::CONTENT_LENGTH, len_header);
    }
    resp_headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    apply_no_store_safe_headers(resp_headers);
    resp_headers.insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
    resp_headers.insert(
        header::HeaderName::from_static("cross-origin-opener-policy"),
        HeaderValue::from_static("same-origin"),
    );
    if let Ok(csp_header) = HeaderValue::from_str(&html_preview_csp(desktop_port)) {
        resp_headers.insert(header::CONTENT_SECURITY_POLICY, csp_header);
    }
    Ok(response)
}

#[cfg(test)]
#[path = "html_preview_tests.rs"]
mod tests;
