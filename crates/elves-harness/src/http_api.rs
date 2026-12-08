//! Harness HTTP / WebSocket / SSE 路由、认证边界、登录与静态资源服务。

use super::*;

pub(super) struct StaticWebAsset {
    pub(super) content_type: &'static str,
    pub(super) identity: &'static [u8],
    pub(super) identity_etag: OnceLock<HeaderValue>,
    pub(super) gzip: OnceLock<CompressedWebAsset>,
}

pub(super) struct CompressedWebAsset {
    pub(super) bytes: Bytes,
    pub(super) etag: HeaderValue,
}

impl StaticWebAsset {
    pub(super) fn new(content_type: &'static str, identity: &'static [u8]) -> Self {
        Self {
            content_type,
            identity,
            identity_etag: OnceLock::new(),
            gzip: OnceLock::new(),
        }
    }

    pub(super) fn identity_etag(&self) -> &HeaderValue {
        self.identity_etag
            .get_or_init(|| strong_etag(self.identity))
    }

    pub(super) fn compressed(&self) -> &CompressedWebAsset {
        self.gzip.get_or_init(|| {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder
                .write_all(self.identity)
                .expect("in-memory gzip compression should not fail");
            let bytes = encoder
                .finish()
                .expect("in-memory gzip compression should not fail");
            CompressedWebAsset {
                etag: strong_etag(&bytes),
                bytes: Bytes::from(bytes),
            }
        })
    }
}

pub(super) fn web_assets() -> &'static HashMap<&'static str, StaticWebAsset> {
    WEB_ASSETS.get_or_init(|| {
        elves_assets::web_assets()
            .iter()
            .map(|&(path, content_type, bytes)| (path, StaticWebAsset::new(content_type, bytes)))
            .collect()
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AppResourcesManifest {
    pub(super) schema_version: u32,
    pub(super) min_shell_version: u32,
    pub(super) revision: u64,
    pub(super) version: String,
    pub(super) files: Vec<AppResourceFile>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AppResourceFile {
    pub(super) path: String,
    pub(super) content_type: String,
    pub(super) size: u64,
    pub(super) sha256: String,
}

pub(super) fn build_app_resources_manifest(
    assets: &HashMap<&'static str, StaticWebAsset>,
    desktop: bool,
) -> AppResourcesManifest {
    let mut files: Vec<_> = assets
        .iter()
        .filter(|(path, _)| desktop || !desktop_only_web_page(path))
        .map(|(path, asset)| AppResourceFile {
            path: (*path).to_string(),
            content_type: asset.content_type.to_string(),
            size: asset.identity.len() as u64,
            sha256: format!("{:x}", Sha256::digest(asset.identity)),
        })
        .collect();
    files.sort_by(|left, right| left.path.cmp(&right.path));

    let mut version = Sha256::new();
    for file in &files {
        update_manifest_version_field(&mut version, file.path.as_bytes());
        update_manifest_version_field(&mut version, file.content_type.as_bytes());
        version.update(file.size.to_be_bytes());
        update_manifest_version_field(&mut version, file.sha256.as_bytes());
    }

    AppResourcesManifest {
        schema_version: 1,
        min_shell_version: 1,
        revision: web_resource_revision(),
        version: format!("{:x}", version.finalize()),
        files,
    }
}

pub(super) fn web_resource_revision() -> u64 {
    // 网页资源有改动时递增编号；Android 会拒绝不高于缓存的版本，APK 与服务共用此文件。
    elves_assets::resource_revision()
}

pub(super) fn update_manifest_version_field(hasher: &mut Sha256, value: &[u8]) {
    hasher.update((value.len() as u64).to_be_bytes());
    hasher.update(value);
}

pub(super) fn app_resources_json(desktop: bool) -> &'static [u8] {
    static DESKTOP: OnceLock<Box<[u8]>> = OnceLock::new();
    static REMOTE: OnceLock<Box<[u8]>> = OnceLock::new();
    let json = if desktop { &DESKTOP } else { &REMOTE };
    json.get_or_init(|| {
        serde_json::to_vec(&build_app_resources_manifest(web_assets(), desktop))
            .expect("app resource manifest should serialize")
            .into_boxed_slice()
    })
}

pub(super) fn app_resources_asset(desktop: bool) -> &'static StaticWebAsset {
    static DESKTOP: OnceLock<StaticWebAsset> = OnceLock::new();
    static REMOTE: OnceLock<StaticWebAsset> = OnceLock::new();
    let asset = if desktop { &DESKTOP } else { &REMOTE };
    asset.get_or_init(|| {
        StaticWebAsset::new(
            "application/json; charset=utf-8",
            app_resources_json(desktop),
        )
    })
}

// 独立文件窗口只由本机客户端打开；远程资源清单与 PWA、Android 缓存拦截要同时排除此页面。
pub(super) const PREVIEW_WINDOW_PATH: &str = "/file-preview.html";

pub(super) fn desktop_only_web_page(path: &str) -> bool {
    path == PREVIEW_WINDOW_PATH
}

pub(super) fn strong_etag(bytes: &[u8]) -> HeaderValue {
    HeaderValue::from_str(&format!("\"{:x}\"", Sha256::digest(bytes)))
        .expect("SHA-256 ETag should be a valid header value")
}

pub(super) fn is_static_web_asset_path(path: &str) -> bool {
    // 版本壳资源统一按 no-cache 提供并以 ETag 复验。
    path == "/app-resources.json" || web_assets().contains_key(path)
}

pub(super) fn accepts_gzip(headers: &HeaderMap) -> bool {
    let mut gzip_quality = None;
    let mut wildcard_quality = None;
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(value) = value.to_str() else {
            continue;
        };
        for coding in value.split(',') {
            let mut parts = coding.trim().split(';');
            let name = parts.next().unwrap_or("").trim();
            let mut quality = 1000u16;
            for parameter in parts {
                let Some((key, value)) = parameter.trim().split_once('=') else {
                    continue;
                };
                if key.trim().eq_ignore_ascii_case("q") {
                    quality = value
                        .trim()
                        .parse::<f32>()
                        .ok()
                        .filter(|value| (0.0..=1.0).contains(value))
                        .map_or(0, |value| (value * 1000.0).round() as u16);
                }
            }
            let target = if name.eq_ignore_ascii_case("gzip") {
                &mut gzip_quality
            } else if name == "*" {
                &mut wildcard_quality
            } else {
                continue;
            };
            *target = Some(target.map_or(quality, |current: u16| current.max(quality)));
        }
    }
    gzip_quality
        .or(wildcard_quality)
        .is_some_and(|quality| quality > 0)
}

pub(super) fn if_none_match_matches(headers: &HeaderMap, etag: &HeaderValue) -> bool {
    let Ok(etag) = etag.to_str() else {
        return false;
    };
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .any(|candidate| {
            candidate == "*"
                || candidate.strip_prefix("W/").unwrap_or(candidate)
                    == etag.strip_prefix("W/").unwrap_or(etag)
        })
}

pub(super) fn apply_static_asset_headers(response: &mut Response, asset: &StaticWebAsset, gzip: bool) {
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(asset.content_type),
    );
    headers.insert(
        header::ETAG,
        if gzip {
            asset.compressed().etag.clone()
        } else {
            asset.identity_etag().clone()
        },
    );
    headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    if gzip {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
}

pub(super) async fn static_web_asset(State(state): State<WebState>, uri: Uri, headers: HeaderMap) -> Response {
    // 摘要和压缩按资源首次访问生成，不让 Mermaid 等非首屏资源阻塞入口。
    // 首次计算或同资源并发等待均在阻塞线程池中完成，避免占住事件/API 工作线程。
    tokio::task::spawn_blocking(move || {
        let asset = if uri.path() == "/app-resources.json" {
            app_resources_asset(state.desktop)
        } else if let Some(asset) = web_assets().get(uri.path()) {
            asset
        } else {
            return StatusCode::NOT_FOUND.into_response();
        };
        web_asset_response(asset, &headers, true)
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub(super) async fn cache_recovery_asset(uri: Uri, headers: HeaderMap) -> Response {
    static HTML: OnceLock<StaticWebAsset> = OnceLock::new();
    static SCRIPT: OnceLock<StaticWebAsset> = OnceLock::new();
    let asset = match uri.path() {
        "/cache-recovery.html" => HTML.get_or_init(|| {
            StaticWebAsset::new(
                "text/html; charset=utf-8",
                elves_assets::cache_recovery_html(),
            )
        }),
        "/cache-recovery.js" => SCRIPT.get_or_init(|| {
            StaticWebAsset::new(
                "application/javascript; charset=utf-8",
                elves_assets::cache_recovery_js(),
            )
        }),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    // 恢复入口不属于任一版本壳，损坏的缓存也不能挡住它。
    web_asset_response(asset, &headers, false)
}

pub(super) fn web_asset_response(asset: &StaticWebAsset, headers: &HeaderMap, conditional: bool) -> Response {
    let gzip = accepts_gzip(headers);
    let etag = if gzip {
        &asset.compressed().etag
    } else {
        asset.identity_etag()
    };
    if conditional && if_none_match_matches(headers, etag) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        apply_static_asset_headers(&mut response, asset, gzip);
        return response;
    }
    let (body, length) = if gzip {
        let compressed = asset.compressed();
        (Body::from(compressed.bytes.clone()), compressed.bytes.len())
    } else {
        (Body::from(asset.identity), asset.identity.len())
    };
    let mut response = Response::new(body);
    apply_static_asset_headers(&mut response, asset, gzip);
    if !conditional {
        response.headers_mut().remove(header::ETAG);
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response.headers_mut().insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string())
            .expect("static asset length should be a valid header value"),
    );
    response
}

pub fn web_router(controller: Arc<HarnessController>, settings: RemoteAccessSettings) -> Router {
    scoped_router(controller, settings, false)
}
pub(super) fn scoped_router(
    controller: Arc<HarnessController>,
    settings: RemoteAccessSettings,
    desktop: bool,
) -> Router {
    let state = WebState {
        controller,
        settings,
        desktop,
    };
    // 版本壳资源按生成表逐项注册（含 "/"），新增网页模块无需在此登记。
    let static_routes = elves_assets::web_assets()
        .iter()
        .fold(Router::new(), |router, &(path, _, _)| {
            router.route(path, get(static_web_asset))
        });
    let static_routes = if desktop {
        static_routes
            .route(
                "/api/desktop/input-files",
                // 用户要求只在本机取消文件容量限制：流式附件独立于通用 JSON 操作，远程入口不注册。
                post(input_files::desktop_upload).layer(DefaultBodyLimit::disable()),
            )
            .route(
                "/api/desktop/input-files/{batch}/{index}/image",
                get(desktop_images::preview),
            )
            .route(
                "/api/desktop/input-files/{batch}/{index}/image/thumbnail",
                get(desktop_images::thumbnail),
            )
            .route(
                "/api/desktop/remote-access/{action}",
                // 用户要求远程会话配置保留在 Elves 本机 Harness 中；该路由仅在本机桌面入口注册，远程网页与 Android 不可访问。
                post(desktop_remote_access::handle),
            )
    } else {
        static_routes
    };
    static_routes
        .route("/app-resources.json", get(static_web_asset))
        .route("/cache-recovery.html", get(cache_recovery_asset))
        .route("/cache-recovery.js", get(cache_recovery_asset))
        .route("/api/login-status", get(login_status))
        .route("/api/entry-check", get(|| async { StatusCode::NOT_FOUND }))
        .route("/api/connect", post(connect))
        .route("/api/session", get(session))
        .route("/api/channels", get(channels::discover))
        .route("/api/channel-events", get(channels::catch_up))
        .route("/api/logout", post(logout))
        .route(
            "/api/diagnostics",
            post(diagnostics::upload).layer(DefaultBodyLimit::max(diagnostics::MAX_BODY_BYTES)),
        )
        .route(
            "/api/diagnostics/send-timing",
            post(send_timing::report).layer(DefaultBodyLimit::max(send_timing::MAX_CLIENT_BODY_BYTES)),
        )
        .route("/api/read/{action}", post(read))
        .route(
            "/api/settings/environments",
            post(preferences::environments),
        )
        .route(
            "/api/settings/instructions",
            post(preferences::instructions),
        )
        .route("/api/settings/permissions", post(permissions::settings))
        .route("/api/settings/instance", post(instance_settings::settings))
        .route(
            "/api/settings/instance-api",
            post(instance_settings::api_settings),
        )
        .route(
            "/api/settings/mcp",
            post(mcp::endpoint).layer(DefaultBodyLimit::max(512 * 1024)),
        )
        .route(
            "/api/settings/skills",
            post(skills::endpoint).layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .route(
            "/api/settings/conversation-naming",
            get(conversation_naming::status),
        )
        .route(
            "/api/settings/shared",
            // 共享设置业务上限为 256 KiB；POST 同时携带全量 base 与 patch 用于多端冲突检测，
            // 单独放宽 HTTP 请求体至 640 KiB，避免大提示词模板二次保存时被外层 256 KiB DefaultBodyLimit 提前 413 拦截。
            get(shared_settings::read)
                .post(shared_settings::write)
                .layer(DefaultBodyLimit::max(640 * 1024)),
        )
        .route(
            "/api/settings/claude-recap",
            post(permissions::claude_recap_settings),
        )
        .route(
            "/api/settings/prompt-optimization",
            get(prompt_optimization::defaults_endpoint),
        )
        .route("/api/workspace/context", post(workspace::context))
        .route("/api/workspace/changes", post(workspace::changes))
        .route("/api/workspace/change", post(workspace::change))
        .route("/api/workspace/files", post(workspace::files))
        .route("/api/workspace/file", post(workspace::file))
        .route("/api/workspace/preview", post(workspace::preview::read))
        .route(
            "/api/workspace/file-capabilities",
            post(workspace::file_capabilities),
        )
        .route(
            "/api/workspace/paths-exist",
            post(workspace::paths_exist),
        )
        .route(
            "/api/workspace/mention-search",
            post(workspace::mention_search),
        )
        .route("/api/workspace/media/{id}", get(workspace::preview::media::content))
        .route(
            "/api/workspace/media/{id}/poster",
            get(workspace::preview::media::poster),
        )
        .route("/api/workspace/open-browser", post(workspace::open_browser))
        .route("/api/workspace/open-in-targets", post(open_in::targets))
        .route("/api/workspace/open-in", post(open_in::open))
        .route(
            "/api/workspace/view/{thread_id}/{*path}",
            get(workspace::view),
        )
        .route("/api/browser/tunnel", get(browser::tunnel))
        .route(
            "/api/action/{action}",
            post(action).layer(DefaultBodyLimit::max(MAX_ACTION_BODY_BYTES)),
        )
        .route("/api/receipts/{id}", get(receipt))
        .route(
            "/api/input-files",
            // 用户要求桌面与远程统一附件暂存架构：流式上传路由在两端均注册，桌面端不限容量，远程端在处理器内施加防滥用上限与只读校验。
            post(input_files::staged_upload).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/api/input-files/{batch}/{index}/image",
            get(desktop_images::staged_preview),
        )
        .route(
            "/api/input-files/{batch}/{index}/image/thumbnail",
            get(desktop_images::staged_thumbnail),
        )
        .route(
            "/api/input-files/{batch}/{index}/video",
            get(desktop_images::staged_video),
        )
        .route(
            "/api/input-files/{batch}/{index}/video/poster",
            get(desktop_images::staged_video_poster),
        )
        .route("/api/images/{id}", get(image))
        .route("/api/images/{id}/thumbnail", get(image_thumbnail))
        .route("/api/videos/{id}", get(video::content))
        .route("/api/videos/{id}/poster", get(video::poster))
        .route("/api/events", get(events))
        .route("/api/events/ws", get(events_ws))
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            access_boundary,
        ))
        .with_state(state)
}

pub(super) async fn access_boundary(state: State<WebState>, mut request: Request, next: Next) -> Response {
    // 用户要求将手机恢复日志与电脑接收记录对应；仅观测带合法 diag 的连接路由，鉴权和返回保持原样。
    let mut diagnostic = ConnectionRequestDiagnostic::start(request.method(), request.uri());
    if let Some(diagnostic) = &diagnostic {
        request.extensions_mut().insert(diagnostic.context.clone());
    }
    let response = access_boundary_response(state, request, next).await;
    if let Some(diagnostic) = &mut diagnostic {
        // 响应头已生成不代表手机已经收全；诊断不得把这一步写成客户端成功。
        let reason = response.extensions().get::<RejectReason>();
        diagnostic
            .response_headers_ready(response.status(), reason.map(|reason| reason.0.as_str()));
    }
    response
}

#[derive(Clone)]
pub(super) struct ConnectionDiagnosticContext {
    pub(super) request_id: String,
    pub(super) path: &'static str,
}

impl ConnectionDiagnosticContext {
    pub(super) fn from_request(method: &axum::http::Method, uri: &Uri) -> Option<Self> {
        if method != axum::http::Method::GET {
            return None;
        }
        let path = match uri.path() {
            "/api/session" => "/api/session",
            "/api/channels" => "/api/channels",
            "/api/events/ws" => "/api/events/ws",
            _ => return None,
        };
        let mut values = uri
            .query()?
            .split('&')
            .map(|item| item.split_once('=').unwrap_or((item, "")))
            .filter_map(|(name, value)| (name == "diag").then_some(value));
        let request_id = values.next()?;
        if values.next().is_some()
            || !(1..=80).contains(&request_id.len())
            || !request_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return None;
        }
        Some(Self {
            request_id: request_id.to_owned(),
            path,
        })
    }

    pub(super) fn record(
        &self,
        phase: &'static str,
        started: Instant,
        status: Option<u16>,
        close: Option<(&'static str, Option<u16>)>,
        reason: Option<&str>,
    ) {
        let mut detail = json!({
            "requestId": self.request_id,
            "path": self.path,
            "method": "GET",
            "phase": phase,
            "status": status,
            "durationMs": started.elapsed().as_millis() as u64
        });
        if let Some((reason, code)) = close {
            detail["closeReason"] = json!(reason);
            detail["closeCode"] = json!(code);
        }
        // 只记录服务端自己的拒绝说明（固定文案），不含请求的地址、查询串或凭证。
        if let Some(reason) = reason {
            detail["reason"] = json!(reason);
        }
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "remote_access.connection_request",
            detail,
        );
    }
}

pub(super) struct ConnectionRequestDiagnostic {
    pub(super) context: ConnectionDiagnosticContext,
    pub(super) started: Instant,
    pub(super) response_ready: bool,
}

impl ConnectionRequestDiagnostic {
    pub(super) fn start(method: &axum::http::Method, uri: &Uri) -> Option<Self> {
        let context = ConnectionDiagnosticContext::from_request(method, uri)?;
        let diagnostic = Self {
            context,
            started: Instant::now(),
            response_ready: false,
        };
        diagnostic
            .context
            .record("received", diagnostic.started, None, None, None);
        Some(diagnostic)
    }

    pub(super) fn response_headers_ready(&mut self, status: StatusCode, reason: Option<&str>) {
        self.response_ready = true;
        self.context.record(
            "response_headers_ready",
            self.started,
            Some(status.as_u16()),
            None,
            reason,
        );
    }
}

impl Drop for ConnectionRequestDiagnostic {
    fn drop(&mut self) {
        if !self.response_ready {
            self.context
                .record("request_cancelled", self.started, None, None, None);
        }
    }
}

pub(super) struct WebSocketConnectionDiagnostic {
    pub(super) context: ConnectionDiagnosticContext,
    pub(super) started: Instant,
    pub(super) close_reason: &'static str,
    pub(super) close_code: Option<u16>,
}

impl WebSocketConnectionDiagnostic {
    pub(super) fn start(context: ConnectionDiagnosticContext) -> Self {
        let diagnostic = Self {
            context,
            started: Instant::now(),
            close_reason: "task_cancelled",
            close_code: None,
        };
        diagnostic.context.record(
            "websocket_opened",
            diagnostic.started,
            Some(101),
            None,
            None,
        );
        diagnostic
    }
}

impl Drop for WebSocketConnectionDiagnostic {
    fn drop(&mut self) {
        self.context.record(
            "websocket_handler_ended",
            self.started,
            Some(101),
            Some((self.close_reason, self.close_code)),
            None,
        );
    }
}

/// 遵循 RFC 9113 §8.2.3 遍历全部 `cookie` 请求头并提取指定名称的非空 Cookie 值。
/// HTTP/2 客户端常将多个 Cookie 拆分为多条独立 `cookie` 头帧，仅用 `headers.get(COOKIE)` 会漏读第 2 条及之后的会话凭证。
pub(crate) fn cookie_value<'a>(headers: &'a HeaderMap, target_name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|cookies| cookies.split(';'))
        .find_map(|cookie| {
            let (name, value) = cookie.trim().split_once('=')?;
            (name == target_name && !value.is_empty()).then_some(value)
        })
}

/// 统一提取请求目标 Host，同时兼容 HTTP/1.1 `Host` 头与 HTTP/2 `:authority` 伪头（RFC 9112 §3.2 / RFC 9113 §8.3.1）。
/// 出现多个 `Host` 头，或 `Host` 与 URI authority 同时存在且不一致（忽略大小写）时返回空串触发 403，防止 Host 走私。
pub(crate) fn request_host<'a>(headers: &'a HeaderMap, uri: &'a Uri) -> &'a str {
    let mut hosts = headers.get_all(header::HOST).iter();
    let header_host = match (hosts.next(), hosts.next()) {
        (Some(value), None) => Some(value),
        (Some(_), Some(_)) => return "",
        (None, _) => None,
    };
    let uri_authority = uri.authority().map(axum::http::uri::Authority::as_str);
    match header_host {
        Some(value) => {
            let Ok(host) = value.to_str() else {
                return "";
            };
            if let Some(authority) = uri_authority
                && !host.eq_ignore_ascii_case(authority)
            {
                return "";
            }
            host
        }
        None => uri_authority.unwrap_or(""),
    }
}

pub(super) async fn access_boundary_response(
    State(state): State<WebState>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path();
    let desktop_only_message = if path == PREVIEW_WINDOW_PATH {
        Some("独立预览仅可在 Elves 本机客户端使用")
    } else if path == "/api/desktop/input-files" || path.starts_with("/api/desktop/input-files/") {
        Some("本机附件暂存仅可在 Elves 独立客户端使用")
    } else if path == "/api/desktop/remote-access" || path.starts_with("/api/desktop/remote-access/")
    {
        Some("远程会话管理仅可在 Elves 本机客户端使用")
    } else if path == "/api/settings/instance-api" || path.starts_with("/api/settings/instance-api/")
    {
        // 用户要求会话实例独立 API 设置仅限本机桌面端使用；在鉴权和正文解析前即返回 403 且禁止缓存。
        Some("会话实例 API 设置仅限 Elves 本机客户端使用")
    } else {
        None
    };
    // 用户要求远程不打开独立预览。按实际服务入口在路由、缓存复验和鉴权前拒绝，不影响普通文件及变更读取。
    if !state.desktop && let Some(message) = desktop_only_message {
        let mut response = ApiError::new(403, message).into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    }
    let static_web_asset = is_static_web_asset_path(request.uri().path());
    let host_owned = request_host(request.headers(), request.uri()).to_owned();
    let host = host_owned.as_str();
    // 用户要求本机工作区独立于公网入口；只能使用自己的回环 Host，不能借公网 Host 或通道凭证进入。
    if state.desktop && host != format!("127.0.0.1:{}", state.settings.port) {
        return ApiError::new(403, "Elves 本机入口只接受本机工作区地址").into_response();
    }
    let external_origin = if state.desktop {
        None
    } else {
        state.controller.public_origin()
    };
    let frp_ingress = request
        .extensions()
        .get::<frp_tunnel::Ingress>()
        .map(|v| v.0.clone());
    let active_host = external_origin
        .as_ref()
        .is_some_and(|origin| origin_matches_host(origin, host));
    let active_frp =
        !state.desktop && state.controller.primary.provider() == primary_route::Provider::Frp;
    let accepted_frp_ingress = state.controller.primary.permits_frp(frp_ingress.as_deref());
    if request.uri().path() == "/api/entry-check"
        || !active_host
        || (active_frp && !accepted_frp_ingress)
    {
        if let Some(response) =
            state
                .controller
                .primary
                .probe_response(host, frp_ingress.as_deref(), &request)
        {
            return response;
        }
    }
    // Only the verified FRP ingress may serve its configured public Host.
    if (frp_ingress.is_some() && !(active_host && accepted_frp_ingress))
        || (active_frp && active_host && !accepted_frp_ingress)
    {
        return ApiError::new(403, "FRP 入口尚未生效或请求未经过已验证的入口").into_response();
    }
    let secondary_origins = if state.desktop {
        Vec::new()
    } else {
        state.controller.channels.origins()
    };
    let mut origins = allowed_origins(&state.settings);
    origins.extend(external_origin.iter().cloned());
    origins.extend(secondary_origins.iter().cloned());
    let matched_origin = origins
        .iter()
        .find(|origin| origin_matches_host(origin, host))
        .cloned();
    let valid_host = matched_origin.is_some();
    let external_public = external_origin
        .as_ref()
        .is_some_and(|origin| origin_matches_host(origin, host))
        || secondary_origins
            .iter()
            .any(|origin| origin_matches_host(origin, host));
    let external_https = external_public
        && matched_origin
            .as_ref()
            .is_some_and(|origin| origin.starts_with("https://"));
    let request_origin = if external_public {
        matched_origin.clone().unwrap_or_default()
    } else {
        matched_origin.unwrap_or_else(|| format!("http://{host}"))
    };
    let origin_header = request.headers().get(header::ORIGIN).cloned();
    let origin = origin_header.as_ref().and_then(|value| value.to_str().ok());
    let cors_origin = origin.map(str::to_owned);
    let path = request.uri().path().to_owned();
    if channels::media_path(request.method(), &path)
        && !request.headers().contains_key(header::AUTHORIZATION)
        && let Some(token) = channels::media_token(request.uri())
    {
        request.headers_mut().insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Media {token}")).unwrap(),
        );
    }
    let channel_request = channels::bearer(request.headers()).is_some()
        && channels::request_path(request.method(), &path)
        && (!channels::media_authorization(request.headers())
            || channels::media_path(request.method(), &path))
        && external_public;
    if request.method() == axum::http::Method::OPTIONS {
        let method = request
            .headers()
            .get("access-control-request-method")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok());
        let headers_valid = request
            .headers()
            .get("access-control-request-headers")
            .and_then(|value| value.to_str().ok())
            .is_none_or(|value| {
                value.split(',').all(|name| {
                    matches!(
                        name.trim().to_ascii_lowercase().as_str(),
                        "content-type"
                            | "authorization"
                            | "idempotency-key"
                            | "ngrok-skip-browser-warning"
                            | "skip_zrok_interstitial"
                            | "range"
                            | "if-range"
                            | "if-none-match"
                    )
                })
            });
        if !valid_host
            || !external_public
            || !headers_valid
            || !origin.is_some_and(|value| origins.iter().any(|allowed| allowed == value))
            || !method.is_some_and(|method| channels::request_path(&method, &path))
        {
            return ApiError::new(403, "双通道来源未授权").into_response();
        }
        return (StatusCode::NO_CONTENT, [
            ("access-control-allow-origin", cors_origin.unwrap()),
            ("access-control-allow-methods", "GET, HEAD, POST, OPTIONS".into()),
            ("access-control-allow-headers", "Content-Type, Authorization, Idempotency-Key, ngrok-skip-browser-warning, skip_zrok_interstitial, Range, If-Range, If-None-Match".into()),
            ("access-control-max-age", "300".into()),
            ("vary", "Origin".into()),
            ("cache-control", "no-store".into()),
        ]).into_response();
    }
    if channels::bearer(request.headers()).is_some() && !channel_request {
        return ApiError::new(403, "双通道凭证不支持此操作").into_response();
    }
    let bad_origin = origin_header.as_ref().is_some_and(|value| {
        value.to_str().map_or(true, |origin| {
            !origins.iter().any(|allowed| allowed == origin)
        })
    });
    let missing_origin = request.method() == axum::http::Method::POST && origin_header.is_none();
    let cross_site = request
        .headers()
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        == Some("cross-site");
    let root_document_navigation = matches!(
        *request.method(),
        axum::http::Method::GET | axum::http::Method::HEAD
    ) && request.uri().path() == "/"
        && origin_header.is_none()
        && request
            .headers()
            .get("sec-fetch-mode")
            .and_then(|value| value.to_str().ok())
            == Some("navigate")
        && request
            .headers()
            .get("sec-fetch-dest")
            .and_then(|value| value.to_str().ok())
            == Some("document");
    if !valid_host
        || bad_origin
        || missing_origin
        || (cross_site && !root_document_navigation && !channel_request)
    {
        return ApiError::new(403, "只允许从已配置的访问地址操作").into_response();
    }
    if !channel_request && origin.is_some_and(|origin| origin != request_origin) {
        return ApiError::new(403, "请求来源与访问地址不一致").into_response();
    }
    // HTTP/2 仅携带 `:authority` 伪头时，将已通过白名单校验的 host 同步到 `Host` 头，
    // 保证下游仅接收 HeaderMap 的鉴权函数（如 desktop::authorize）在 HTTP/2 下保持一致行为。
    if !request.headers().contains_key(header::HOST)
        && !host.is_empty()
        && let Ok(host_value) = HeaderValue::from_str(host)
    {
        request.headers_mut().insert(header::HOST, host_value);
    }
    request.extensions_mut().insert(RequestTrustContext {
        external_public,
        external_https,
    });
    let private_api = (path == "/api" || path.starts_with("/api/"))
        && !matches!(path.as_str(), "/api/connect" | "/api/login-status");
    let private_image = path.starts_with("/api/images/")
        || path.starts_with("/api/videos/") && path.ends_with("/poster")
        || (path.starts_with("/api/input-files/") || path.starts_with("/api/desktop/input-files/"))
            && (path.ends_with("/image")
                || path.ends_with("/image/thumbnail")
                || path.ends_with("/video/poster"));
    // Reject unauthorized uploads before JSON/body extraction and before routing.
    let mut response = if private_api {
        match authorized(&state, request.headers()).await {
            Ok(_) => next.run(request).await,
            Err(error) => error.into_response(),
        }
    } else {
        next.run(request).await
    };
    let revalidated_image = private_image
        && matches!(response.status(), StatusCode::OK | StatusCode::NOT_MODIFIED)
        && response.headers().contains_key(header::ETAG);
    let headers = response.headers_mut();
    headers.insert(
        "x-codex-channel-server",
        HeaderValue::from_str(&state.controller.channels.epoch).unwrap(),
    );
    headers.insert(
        "access-control-expose-headers",
        HeaderValue::from_static("x-codex-channel-server, ETag, Accept-Ranges, Content-Range"),
    );
    if channel_request
        && let Some(origin) = cors_origin.and_then(|origin| HeaderValue::from_str(&origin).ok())
    {
        headers.insert("access-control-allow-origin", origin);
        headers.append(header::VARY, HeaderValue::from_static("Origin"));
    }
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(if revalidated_image {
            "private, no-cache"
        } else if static_web_asset {
            "no-cache"
        } else {
            "no-store"
        }),
    );
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    // 侧边会话与子智能体已迁移至同文档多实例 ConversationPane，不再需要 iframe 嵌入例外；全站页面与 API 严格禁止被嵌入。
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    let policy = concat!(
        "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self'; ",
        "img-src 'self' data: https://*.ngrok-free.app https://*.ngrok-free.dev https://*.ngrok.app https://*.ngrok.dev https://*.ngrok.io https://*.shares.zrok.io; ",
        "media-src 'self' https://*.ngrok-free.app https://*.ngrok-free.dev https://*.ngrok.app https://*.ngrok.dev https://*.ngrok.io https://*.shares.zrok.io; ",
        "connect-src 'self' https://*.ngrok-free.app wss://*.ngrok-free.app https://*.ngrok-free.dev wss://*.ngrok-free.dev https://*.ngrok.app wss://*.ngrok.app https://*.ngrok.dev wss://*.ngrok.dev https://*.ngrok.io wss://*.ngrok.io https://*.shares.zrok.io wss://*.shares.zrok.io; object-src 'none'; base-uri 'none'; ",
        "frame-ancestors 'none'; form-action 'self'"
    );
    // 用户要求安卓浏览 HTML 保留内联样式和脚本；文件路由已设置隔离 CSP 时只能保留，
    // 不能覆盖或追加全局策略（多个 CSP 同时生效仍会禁止内联内容）。其他响应沿用严格默认值。
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert_with(|| HeaderValue::from_static(policy));
    if external_https {
        headers.insert(
            "strict-transport-security",
            HeaderValue::from_static("max-age=31536000"),
        );
    }
    response
}

pub(super) async fn authorized(state: &WebState, headers: &HeaderMap) -> Result<Device, ApiError> {
    if state.desktop {
        return desktop::authorize(state, headers).await;
    }
    if !state.controller.running.load(Ordering::SeqCst)
        || !state
            .controller
            .access_policy
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .enabled
    {
        return Err(ApiError::new(503, "远程会话网页已关闭"));
    }
    if !state.controller.accepting_requests() {
        return Err(ApiError::new(503, "远程访问服务已停止"));
    }
    state
        .controller
        .authorize(headers)
        .await
        .ok_or_else(|| ApiError::new(401, "设备未授权或授权已过期"))
}

#[derive(Default)]
pub(super) struct LoginClient {
    pub(super) id_hash: Option<String>,
    pub(super) android_app: bool,
}

pub(super) async fn connect(
    State(state): State<WebState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Extension(trust): Extension<RequestTrustContext>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    if !state.controller.accepting_requests() {
        return Err(ApiError::new(503, "服务已关闭"));
    }
    let local_owner = local_proof::consume_local_proof(&state, &headers, trust, peer, &payload)?;
    if state.desktop {
        if !local_owner {
            return Err(ApiError::new(403, "Elves 本机入口只接受 Harness 启动证明"));
        }
        return desktop::connect(state).await;
    }
    let key_value = payload["key"].as_str().unwrap_or("").trim();
    if !(8..=256).contains(&key_value.len())
        || !key_value.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(ApiError::new(
            400,
            "请填写 8–256 个非空格 ASCII 字符的访问密钥",
        ));
    }
    let client = LoginClient {
        id_hash: match payload.get("clientId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if id.is_empty() => None,
            Some(Value::String(id)) => Some(hash(
                &uuid::Uuid::parse_str(id)
                    .map_err(|_| ApiError::new(400, "客户端标识无效，请刷新页面后重试"))?
                    .to_string(),
            )),
            _ => return Err(ApiError::new(400, "客户端标识格式无效")),
        },
        android_app: payload["clientKind"] == "android-app",
    };
    let key = {
        let mut auth = state.controller.auth.lock().await;
        let (_store, key, locked) =
            state.controller.access_key_snapshot().await.map_err(|_| {
                ApiError::new(503, "访问密钥无法读取，请在本机客户端的远程会话页检查")
            })?;
        state.controller.sync_access_key(&mut auth, key, locked);
        if auth.login_locked {
            return Err(login_locked_error());
        }
        auth.access_key
            .clone()
            .ok_or_else(|| ApiError::new(503, "本机尚未设置访问密钥"))?
    };
    let candidate = key_value.to_string();
    let checked_key = key.clone();
    let permit = state
        .controller
        .key_checks
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::new(429, "连接验证繁忙，请稍后再试"))?;
    // Dropping an HTTP request must not discard an already running verification.
    tokio::spawn(async move {
        let valid = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            checked_key.verify(&candidate)
        })
        .await
        .map_err(|_| ApiError::new(503, "无法验证访问密钥，请稍后再试"))?;
        complete_login(state, key, valid, headers, trust, client).await
    })
    .await
    .map_err(|_| ApiError::new(503, "无法完成访问密钥验证，请稍后再试"))?
}

pub(super) fn login_locked_error() -> ApiError {
    ApiError::new(
        423,
        "访问密钥连续输错超过 3 次，登录已锁定，请在本机客户端的远程会话页重新生成并保存新密钥",
    )
}

pub(super) async fn login_status(State(state): State<WebState>) -> Result<Json<Value>, ApiError> {
    let mut auth = state.controller.auth.lock().await;
    let (_store, key, locked) = state
        .controller
        .access_key_snapshot()
        .await
        .map_err(|_| ApiError::new(503, "登录状态无法读取，请在本机客户端的远程会话页检查"))?;
    state.controller.sync_access_key(&mut auth, key, locked);
    Ok(Json(json!({"ok":true,"loginLocked":auth.login_locked})))
}

pub(super) async fn persist_login_result(
    mut store: AccessKeyStore,
    mut key: AccessKey,
    valid: bool,
) -> anyhow::Result<(AccessKeyStore, AccessKey)> {
    tokio::task::spawn_blocking(move || {
        store.record_login_result(&mut key, valid)?;
        Ok((store, key))
    })
    .await?
}

pub(super) async fn complete_login(
    state: WebState,
    verified_key: AccessKey,
    valid: bool,
    headers: HeaderMap,
    trust: RequestTrustContext,
    client: LoginClient,
) -> Result<Response, ApiError> {
    // Every controller path takes auth before the file lock. Keep both until the
    // outcome and any device authorization are committed, including key rotation.
    let mut auth = state.controller.auth.lock().await;
    let (store, key, locked) = state
        .controller
        .access_key_snapshot()
        .await
        .map_err(|_| ApiError::new(503, "访问密钥无法读取，请在本机客户端的远程会话页检查"))?;
    state.controller.sync_access_key(&mut auth, key, locked);
    let key = auth
        .access_key
        .clone()
        .filter(|key| key.id == verified_key.id)
        .ok_or_else(|| ApiError::new(401, "访问密钥刚被更换，请使用新密钥"))?;
    if !state.controller.accepting_requests() {
        return Err(ApiError::new(503, "服务已关闭"));
    }
    if auth.login_locked {
        return Err(login_locked_error());
    }
    if !valid {
        let key_id = key.id.clone();
        let (_store, key) = persist_login_result(store, key, false).await.map_err(|_| {
            auth.login_locked = true;
            auth.login_storage_failed_for = Some(key_id);
            ApiError::new(
                503,
                "登录状态保存失败，已拒绝新登录，请在本机客户端的远程会话页重新生成密钥",
            )
        })?;
        auth.login_locked = key.login_locked();
        auth.access_key = Some(key);
        return Err(if auth.login_locked {
            login_locked_error()
        } else {
            ApiError::new(401, "访问密钥不正确")
        });
    }
    let previous_devices = auth.devices.clone();
    auth.devices
        .retain(|device| device.expires_at_ms > now_ms() && device.key_id == key.id);
    let public_origin = if trust.external_public {
        state.controller.public_origin()
    } else {
        None
    };
    let cookie_token =
        cookie_value(&headers, COOKIE_NAME).filter(|value| value.len() <= 256);
    let cookie_hash = cookie_token.map(hash);
    let cookie_index = cookie_hash.as_ref().and_then(|digest| {
        auth.devices.iter().position(|device| {
            device.public_origin == public_origin && constant_time_eq(&device.token_hash, digest)
        })
    });
    // 用户要求旧客户端凭有效 Cookie 迁移时保留设备 ID、草稿和队列；丢失 Cookie 后仍须验证密钥才可复用有效客户端。
    // 仅新授权检查既有 32 条上限；过期、换密钥和已撤销记录不参与匹配，不能恢复其旧 ID 或凭据。
    let existing = cookie_index.or_else(|| {
        client.id_hash.as_ref().and_then(|digest| {
            auth.devices.iter().position(|device| {
                device.public_origin == public_origin
                    && constant_time_eq(&device.client_id_hash, digest)
            })
        })
    });
    if existing.is_none() && auth.devices.len() >= MAX_DEVICES {
        return Err(ApiError::new(409, "授权设备已达上限，请撤销旧设备"));
    }
    let token = if cookie_index.is_some() {
        cookie_token.unwrap().to_owned()
    } else {
        random_token()
    };
    let (expires_at_ms, max_age_seconds) = if state.settings.device_session_hours == 0 {
        (u64::MAX, 315_360_000u64)
    } else {
        (
            now_ms() + u64::from(state.settings.device_session_hours) * 3_600_000,
            u64::from(state.settings.device_session_hours) * 3600,
        )
    };
    let mut device = existing
        .map(|index| auth.devices[index].clone())
        .unwrap_or_else(|| Device {
            id: uuid::Uuid::new_v4().to_string(),
            name: device_name(&headers, client.android_app).into(),
            token_hash: hash(&token),
            created_at_ms: now_ms(),
            expires_at_ms,
            last_seen_at_ms: now_ms(),
            key_id: key.id.clone(),
            public_origin,
            client_id_hash: String::new(),
        });
    device.token_hash = hash(&token);
    device.expires_at_ms = expires_at_ms;
    device.last_seen_at_ms = now_ms();
    if let Some(digest) = client.id_hash {
        device.client_id_hash = digest;
    }
    let name = device_name(&headers, client.android_app);
    if name != "网页设备" || device.name.is_empty() {
        device.name = name.into();
    }
    if let Some(index) = existing {
        auth.devices[index] = device.clone();
    } else {
        auth.devices.push(device.clone());
    }
    if state.controller.save_devices(&auth).await.is_err() {
        auth.devices = previous_devices;
        return Err(ApiError::new(503, "设备授权保存失败"));
    }
    let key_id = key.id.clone();
    let (_store, key) = match persist_login_result(store, key, true).await {
        Ok(result) => result,
        Err(_) => {
            auth.devices = previous_devices;
            let _ = state.controller.save_devices(&auth).await;
            auth.login_locked = true;
            auth.login_storage_failed_for = Some(key_id);
            return Err(ApiError::new(
                503,
                "登录状态保存失败，已拒绝新登录，请在本机客户端的远程会话页重新生成密钥",
            ));
        }
    };
    auth.access_key = Some(key);
    auth.login_locked = false;
    let secure = trust.external_https;
    let cookie = format!(
        "{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age_seconds}{}",
        if secure { "; Secure" } else { "" }
    );
    Ok((
        [(header::SET_COOKIE, cookie)],
        Json(json!({"ok":true,"device":device.public()})),
    )
        .into_response())
}

pub(super) async fn session(
    State(state): State<WebState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let device = authorized(&state, &headers).await?;
    let policy = if state.desktop {
        AccessPolicy {
            enabled: true,
            read_only: false,
            allow_approvals: true,
        }
    } else {
        *state
            .controller
            .access_policy
            .read()
            .unwrap_or_else(|error| error.into_inner())
    };
    let diagnostics_request = state.controller.diagnostics.pending_for(&device.id).await;
    let service_connected = state.controller.harness_connected.load(Ordering::SeqCst);
    let native_write_available = service_connected;
    let shared_settings = state.controller.shared_settings.snapshot().await?;
    let mut response = json!({"ok":true,"device":device.public(),
        "sharedSettings":shared_settings,
        "serviceConnected":service_connected,
        // 用户要求服务模式自带 rg 并可诊断实际来源；状态仅向已授权会话返回，不修改用户 PATH。
        "toolRuntime":crate::tool_runtime::current().diagnostic_value(),
        "readOnly":policy.read_only,"allowApprovals":policy.allow_approvals && native_write_available,
        "claudeAllowApprovals":policy.allow_approvals,
        "claudeWslDistribution":state.controller.claude.wsl_distribution(),
        "claudeInstanceId":state.controller.claude.config().ok().map(|config| config.instance_id()),
        "diagnosticsRequest":diagnostics_request,
        "capabilities":{"imageInput":native_write_available,"localFileInput":true,"queuedImageRemoval":native_write_available,
        "queuedImageEditing":native_write_available,"queueEditRecovery":native_write_available,
        "queueSendRecovery":native_write_available,"projectlessCreation":native_write_available,
        "promptOptimization":true,"promptOptimizationSettings":true,"messageEditModelSettings":native_write_available,
        "fastMode":native_write_available,
        "sessionPermissions":true,"instancePermissions":true,"codexSessionDefaults":true,"sharedSettings":true,"conversationNaming":true,
        "serviceFastMode":native_write_available,
        "goalComposer":native_write_available,"compactionQueueSend":native_write_available,
        "sendText":native_write_available || service_connected,
        "sideThreads":true,"serviceSideThreads":true,"subagents":true,"serviceSubagents":true,
        // 用户要求仅本机开放宿主机应用启动；远程 PC、手机与 Android 不声明此能力。
        "sessionMetrics":true,"workspaceOpenIn":cfg!(windows) && open_in::available(&state, &device),
        "claudeSessions":true,"claudeProjectTrust":true,"claudeSubscriptionUsage":true}});
    response["capabilities"]["queuedDraftEditing"] = json!(native_write_available);
    response["capabilities"]["conversationNamingMessages"] = json!(true);
    // 老页面的 Claude/AGY 删除确认只承诺移出列表，必须经新版永久删除确认才能改变原生历史。
    response["capabilities"]["nativePermanentDeletion"] = json!(true);
    response["antigravityAllowApprovals"] = json!(policy.allow_approvals);
    response["capabilities"]["antigravitySessions"] = json!(true);
    response["capabilities"]["workspaceFilePreview"] = json!(true);
    // 用户要求（UI-005）：显式声明文件右键菜单真实能力探测接口，兼容连接旧后端时前端回退本地静态规则。
    response["capabilities"]["workspaceFileCapabilities"] = json!(true);
    // 用户选择方案 2：显式声明正文隐式文件引用批量存在性校验接口，兼容连接旧后端时前端回退静态规则。
    response["capabilities"]["workspacePathsExist"] = json!(true);
    response["capabilities"]["workspaceChangesLive"] = json!(true);
    // 用户要求 Antigravity 右下角 5h/7d 自动监控，数据经所属实例后台官方 TUI 的 /usage 与 statusLine 获取。
    response["capabilities"]["antigravityUsage"] = json!(true);
    response["capabilities"]["desktopCodexImageInput"] =
        json!(state.desktop && device.key_id == desktop::DEVICE_KEY_ID && native_write_available);
    // 用户要求全端全实例统一暂存附件架构：显式声明统一暂存上传与编辑区视频预览能力，兼容连接旧后端的降级路径。
    response["capabilities"]["unifiedStagedInputs"] = json!(native_write_available);
    response["capabilities"]["stagedVideoPreview"] = json!(true);
    response["capabilities"]["sideIdleRelease"] = json!(true);
    // 用户要求各端都提供“关闭其他占用”，不再区分设备；仍声明为能力，是为了让内置旧网页包（如 Android 先于服务端升级）
    // 连到不认识该动作的旧后台时不显示按钮。单独赋值：上面的 json! 已接近宏递归上限，再加一项无法编译。
    response["capabilities"]["releaseExternalHolders"] = json!(true);
    // 用户要求仅在支持原生空输入续跑的 Codex 实例显示重试按钮；显式声明能力供前端按实例判断。
    response["capabilities"]["codexTurnRetry"] = json!(native_write_available);
    // 新网页只对支持独立压缩条目事件的服务短暂等待；连接旧服务仍立即读取权威历史。
    response["capabilities"]["compactionItemEvents"] = json!(true);
    // 用户要求缩短首条消息的等待：输入框开始输入时提前启动 Claude CLI。声明为能力，是为了让内置旧网页包
    // 连到不认识该动作的旧后台时不发起请求；同样单独赋值，避开上面 json! 的宏递归上限。
    response["capabilities"]["warmSession"] = json!(true);
    // OPT-011：显式声明多源内容引用与工作区原位路径引用能力（零标签纯净 Markdown + 旁路索引），便于前后端版本协商。
    response["capabilities"]["quotedReferences"] = json!(true);
    // 用户选择方案 A：显式声明行内 `@` 工作区文件/目录模糊检索能力，兼容连接旧后端时前端不触发补全请求。
    response["capabilities"]["workspaceMentionSearch"] = json!(true);
    // 定时发送同样声明为能力：内置旧网页包不会出现，新网页包连旧后台时也不显示入口、不读取定时消息。
    response["capabilities"]["scheduledMessages"] = json!(true);
    response["capabilities"]["scheduledMessageEditing"] = json!(true);
    response["capabilities"]["scheduledMessageWithdrawal"] = json!(true);
    // 用户拍板（OPT-003 + OPT-010）：向前端宣告服务端支持会话发送方式（sendMode）与发送快捷键共享设置，
    // 新前端连接旧后台时可据此禁用「发送当前」并明示升级提示。
    response["capabilities"]["sessionSendMode"] = json!(true);
    response["capabilities"]["sendShortcut"] = json!(true);
    response["transport"] = json!(if state.desktop { "desktop" } else { "remote" });
    // 用户要求项目/文件的“在资源管理器中打开”即使没先展开 Open in，也显示同一原生图标。
    // 仅本机授权返回已缓存的 PNG，不含安装路径，不为远程设备查询或增加新接口。
    #[cfg(windows)]
    if open_in::available(&state, &device)
        && let Ok(Some(icon)) = tokio::task::spawn_blocking(open_in::explorer_icon).await
    {
        response["openInExplorerIcon"] = json!(icon);
    }
    // 用户要求 MCP 与 Skills 环境分组中的 WSL 企鹅图标统一为与 Open in 一致的原生 WSL 图标（不染成蓝色）；
    // 仅返回已缓存的 PNG 数据，不含安装路径或本机信息，供本机桌面端与远程/Android 设置矩阵一致展示。
    #[cfg(windows)]
    if let Ok(Some(icon)) = tokio::task::spawn_blocking(open_in::wsl_icon).await {
        response["wslIcon"] = json!(icon);
    }
    // 代理设置和会话管理已迁移到独立管理器；Harness 不再声明管理页面或管理 API 能力。
    response["capabilities"]["management"] = json!(false);
    // 用户要求远程会话配置保留在 Elves 本机 Harness 中；仅本机桌面入口声明此能力，远程网页与 Android 始终为 false。
    response["capabilities"]["desktopRemoteAccess"] =
        json!(state.desktop && device.key_id == desktop::DEVICE_KEY_ID);
    // 用户要求会话实例独立 API 设置页（含 API Key 与模型列表）仅在 Elves 本机端开放；远程网页、PWA 与 Android 始终为 false。
    response["capabilities"]["desktopInstanceApiSettings"] =
        json!(state.desktop && device.key_id == desktop::DEVICE_KEY_ID && !policy.read_only);
    // 用户要求「设置 → 扩展 → MCP」升级为跨实例统一管理矩阵：显式声明统一 MCP 接口能力，
    // 本机端开放完整增删改导入与原生映射查看（desktopMcpManagement），远程网页/PWA/Android 仅脱敏展示并切换已纳管开关。
    response["capabilities"]["unifiedMcp"] = json!(true);
    response["capabilities"]["desktopMcpManagement"] =
        json!(mcp::desktop_management_allowed(&state, &device, !state.desktop && policy.read_only));
    // 用户要求「设置 → 扩展 → Skills」采用与 MCP 相同的跨实例统一管理矩阵设计：
    // 本机端开放完整新建/编辑/导入/目录详情查看/删除（desktopSkillsManagement），远程端脱敏展示并切换已纳管开关。
    response["capabilities"]["unifiedSkills"] = json!(true);
    response["capabilities"]["desktopSkillsManagement"] =
        json!(skills::desktop_management_allowed(&state, &device, !state.desktop && policy.read_only));
    Ok(Json(response))
}

pub(super) async fn logout(
    State(state): State<WebState>,
    Extension(trust): Extension<RequestTrustContext>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = authorized(&state, &headers).await?;
    state
        .controller
        .admin("revoke", json!({"deviceId":device.id}))
        .await
        .map_err(|_| ApiError::new(503, "撤销授权失败"))?;
    Ok((
        [(
            header::SET_COOKIE,
            format!(
                "{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0{}",
                if trust.external_https { "; Secure" } else { "" }
            ),
        )],
        Json(json!({"ok":true})),
    )
        .into_response())
}

pub(super) fn workspace_identity(payload: &Value) -> Result<Value, ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "工作目录请求无效"))?;
    if object.keys().any(|key| {
        !matches!(
            key.as_str(),
            "threadId"
                | "projectId"
                | "path"
                | "section"
                | "ifRevision"
                | "query"
                | "allRepositories"
                | "repository"
                | "live"
                | "fresh"
        )
    }) {
        return Err(ApiError::new(400, "只能通过会话或项目标识读取变更"));
    }
    if let Some(revision) = object.get("ifRevision")
        && !revision.as_str().is_some_and(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
    {
        return Err(ApiError::new(400, "变更缓存版本无效"));
    }
    fn valid_id(value: &Value) -> Option<&str> {
        value.as_str().filter(|id| {
            !id.is_empty()
                && id.len() <= 120
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
    }
    match (object.get("threadId"), object.get("projectId")) {
        (Some(value), None) => valid_id(value)
            .map(|id| json!({"threadId": id}))
            .ok_or_else(|| ApiError::new(400, "会话 ID 无效")),
        (None, Some(value)) => valid_id(value)
            .map(|id| json!({"projectId": id}))
            .ok_or_else(|| ApiError::new(400, "项目 ID 无效")),
        _ => Err(ApiError::new(400, "请指定一个会话或本机项目")),
    }
}

pub(super) async fn workspace_context(
    state: &WebState,
    payload: &Value,
    authorization: &HarnessAuthorization,
) -> Result<PathBuf, ApiError> {
    workspace_file_context(state, payload, authorization)
        .await
        .map(|(cwd, _)| cwd)
}

pub(super) async fn workspace_file_context(
    state: &WebState,
    payload: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(PathBuf, Value), ApiError> {
    let identity = workspace_identity(payload)?;
    let guidance = HARNESS_READ_GUIDANCE;
    let result = state
        .controller
        .call_backend("workspaceContext", identity.clone(), authorization)
        .await
        .map_err(|error| {
            error
                .downcast_ref::<ApiError>()
                .cloned()
                .unwrap_or_else(|| ApiError::new(503, guidance))
        })?;
    let result = native_result(result)?;
    if result["hostId"] != "local"
        || identity
            .as_object()
            .unwrap()
            .iter()
            .any(|(key, value)| result.get(key) != Some(value))
    {
        return Err(ApiError::new(409, "会话工作目录身份已变化，请重新打开会话"));
    }
    let cwd = result["cwd"]
        .as_str()
        .filter(|cwd| !cwd.is_empty() && cwd.len() <= 32_768 && !cwd.contains('\0'))
        .ok_or_else(|| ApiError::new(404, "当前会话没有可读取的工作目录"))?;
    // 用户要求 WSL Claude / Antigravity 文件可查看；只将原生会话确认的 Linux 目录映射到其自身发行版，不能放开任意 UNC。
    let distribution = result["wslDistribution"]
        .as_str()
        .filter(|value| !value.is_empty())
        .filter(|_| matches!(result["backend"].as_str(), Some("claude" | "antigravity")));
    let path = if cfg!(windows)
        && let Some(distribution) = distribution
    {
        preferences::wsl_path(distribution, result["linuxCwd"].as_str().unwrap_or(cwd))?
    } else {
        PathBuf::from(cwd)
    };
    if !path.is_absolute() {
        return Err(ApiError::new(400, "会话工作目录必须是本机绝对路径"));
    }
    #[cfg(windows)]
    if preferences::wsl_distribution(&path).is_none()
        && !matches!(
            path.components().next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        )
    {
        return Err(ApiError::new(400, "仅支持本机磁盘上的项目变更"));
    }
    let path = tokio::task::spawn_blocking(move || {
        let path = std::fs::canonicalize(path)
            .map_err(|_| ApiError::new(404, "会话工作目录不存在或无法读取"))?;
        if !path.is_dir()
            || !(canonical_path_is_local(&path) || preferences::wsl_distribution(&path).is_some())
        {
            return Err(ApiError::new(400, "仅支持本机磁盘上的项目目录"));
        }
        Ok(path)
    })
    .await
    .map_err(|_| ApiError::new(503, "读取会话工作目录失败"))??;
    authorization.check().await.map_err(authorization_error)?;
    Ok((path, result))
}

pub(super) const MAX_WS_INFLIGHT_RPCS: usize = 32;
/// WS 明文只读快车道单帧 JSON 体积上限（256 KiB）：未开启二进制 gzip 或压缩无效时，
/// 超过此阈值返回 413 引导前端无感改走 gzip HTTP，防止大历史或诊断包在共享事件 WS 上造成队头阻塞。
pub(super) const MAX_WS_RPC_RESPONSE_BYTES: usize = 256 * 1024;
/// WS 二进制 gzip 帧固定 6 字节协议头：[0x7A][0x01][inflatedLen u32 LE] + RFC 1952 gzip 流。
/// 前端解压前先按 inflatedLen 做 8 MiB Zip Bomb 硬拦截，解压后严格核对字节总数一致。
pub(super) const WS_BINARY_GZIP_MAGIC: u8 = 0x7A;
pub(super) const WS_BINARY_GZIP_KIND_JSON: u8 = 0x01;
pub(super) const WS_BINARY_GZIP_HEADER_LEN: usize = 6;
/// 启用二进制 gzip 帧时的压缩门槛（4 KiB）：小帧保持明文 JSON 零解压开销，4 KiB 及以上使用 fast gzip。
pub(super) const WS_GZIP_THRESHOLD_BYTES: usize = 4 * 1024;
/// WS 二进制 gzip 帧压缩后单帧线上传输上限（1 MiB）：硬封顶防止触发 WS 1009 Message Too Big 震断共享连接。
pub(super) const MAX_WS_RPC_WIRE_BYTES: usize = 1024 * 1024;
/// WS 二进制 gzip 帧允许压缩/解压的最大明文 JSON 长度（8 MiB，两端对齐）。
pub(super) const MAX_WS_UNCOMPRESSED_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum WsOutboundFrame {
    Text(String),
    Binary(Vec<u8>),
}

impl WsOutboundFrame {
    pub(super) fn into_ws_message(self) -> WebSocketMessage {
        match self {
            Self::Text(text) => WebSocketMessage::Text(text.into()),
            Self::Binary(bytes) => WebSocketMessage::Binary(bytes.into()),
        }
    }
}

pub(super) fn ws_gzip_disabled() -> bool {
    std::env::var("ELVES_DISABLE_WS_GZIP").is_ok_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        )
    })
}

pub(super) fn ws_accepts_binary_gzip(uri: &Uri) -> bool {
    uri.query()
        .is_some_and(|query| query.split('&').any(|pair| pair == "bin=1"))
}

pub(super) fn encode_ws_json_frame(text: String, allow_binary_gzip: bool) -> WsOutboundFrame {
    if !allow_binary_gzip
        || text.len() < WS_GZIP_THRESHOLD_BYTES
        || text.len() > MAX_WS_UNCOMPRESSED_BYTES
    {
        return WsOutboundFrame::Text(text);
    }
    let inflated_len = text.len() as u32;
    let mut framed = Vec::with_capacity(WS_BINARY_GZIP_HEADER_LEN + text.len() / 2);
    framed.push(WS_BINARY_GZIP_MAGIC);
    framed.push(WS_BINARY_GZIP_KIND_JSON);
    framed.extend_from_slice(&inflated_len.to_le_bytes());
    let mut encoder = GzEncoder::new(framed, Compression::fast());
    if std::io::Write::write_all(&mut encoder, text.as_bytes()).is_ok()
        && let Ok(compressed) = encoder.finish()
        && compressed.len() < text.len()
    {
        return WsOutboundFrame::Binary(compressed);
    }
    WsOutboundFrame::Text(text)
}

pub(super) fn encode_ws_rpc_frame(
    reply: &Value,
    fallback_id: &str,
    allow_binary_gzip: bool,
) -> Option<WsOutboundFrame> {
    let text = serde_json::to_string(reply).ok()?;
    let too_large = || {
        serde_json::to_string(&json!({
            "method": "remote/rpcResult",
            "id": fallback_id,
            "status": 413,
            "body": { "wsPayloadTooLarge": true }
        }))
        .ok()
        .map(WsOutboundFrame::Text)
    };
    if text.len() > MAX_WS_UNCOMPRESSED_BYTES {
        return too_large();
    }
    if allow_binary_gzip {
        if text.len() >= WS_GZIP_THRESHOLD_BYTES {
            match encode_ws_json_frame(text, true) {
                WsOutboundFrame::Binary(bytes) => {
                    if bytes.len() <= MAX_WS_RPC_WIRE_BYTES {
                        Some(WsOutboundFrame::Binary(bytes))
                    } else {
                        too_large()
                    }
                }
                WsOutboundFrame::Text(plain) => {
                    if plain.len() <= MAX_WS_RPC_RESPONSE_BYTES {
                        Some(WsOutboundFrame::Text(plain))
                    } else {
                        too_large()
                    }
                }
            }
        } else {
            Some(WsOutboundFrame::Text(text))
        }
    } else if text.len() > MAX_WS_RPC_RESPONSE_BYTES {
        too_large()
    } else {
        Some(WsOutboundFrame::Text(text))
    }
}

pub(super) fn ws_rpc_http_mapping(action: &str) -> Option<(axum::http::Method, &'static str)> {
    use axum::http::Method;
    match action {
        "workspace/context" => Some((Method::POST, "/api/workspace/context")),
        "workspace/changes" => Some((Method::POST, "/api/workspace/changes")),
        "workspace/change" => Some((Method::POST, "/api/workspace/change")),
        "workspace/files" => Some((Method::POST, "/api/workspace/files")),
        "workspace/file" => Some((Method::POST, "/api/workspace/file")),
        "workspace/preview" => Some((Method::POST, "/api/workspace/preview")),
        "workspace/file-capabilities" => Some((Method::POST, "/api/workspace/file-capabilities")),
        "workspace/paths-exist" => Some((Method::POST, "/api/workspace/paths-exist")),
        "workspace/mention-search" => Some((Method::POST, "/api/workspace/mention-search")),
        "workspace/open-in-targets" => Some((Method::POST, "/api/workspace/open-in-targets")),
        "settings/shared" => Some((Method::GET, "/api/settings/shared")),
        "settings/conversation-naming" => Some((Method::GET, "/api/settings/conversation-naming")),
        "settings/environments" => Some((Method::POST, "/api/settings/environments")),
        "settings/instructions" => Some((Method::POST, "/api/settings/instructions")),
        "settings/permissions" => Some((Method::POST, "/api/settings/permissions")),
        "settings/claude-recap" => Some((Method::POST, "/api/settings/claude-recap")),
        "settings/prompt-optimization" => Some((Method::GET, "/api/settings/prompt-optimization")),
        "settings/instance" => Some((Method::POST, "/api/settings/instance")),
        "settings/instance-api" => Some((Method::POST, "/api/settings/instance-api")),
        _ => None,
    }
}

/// WebSocket Read-Over-WS 统一只读分发：覆盖 `/api/read/*`、`/api/workspace/*` 及只读 `/api/settings/*`。
/// 严格复用与 HTTP 路由完全一致的授权、桌面端专属校验、次通道白名单与只读写入拦截。
pub(super) async fn execute_ws_rpc_value(
    state: WebState,
    device: Device,
    secondary_channel: bool,
    action: String,
    payload: Value,
) -> Result<(Value, String), ApiError> {
    if let Some((method, http_path)) = ws_rpc_http_mapping(&action) {
        if secondary_channel && !channels::request_path(&method, http_path) {
            return Err(ApiError::new(403, "双通道凭证不支持此操作"));
        }
        let started = Instant::now();
        let value = match action.as_str() {
            "workspace/context" => workspace::context_value(&state, device, payload).await?,
            "workspace/changes" => workspace::changes_value(&state, device, payload).await?,
            "workspace/change" => workspace::change_value(&state, device, payload).await?,
            "workspace/files" => workspace::files_value(&state, device, payload).await?,
            "workspace/file" => workspace::file_value(&state, device, payload).await?,
            "workspace/preview" => workspace::preview::read_value(&state, device, payload).await?,
            "workspace/file-capabilities" => {
                Box::pin(workspace::file_capabilities_value(&state, device, payload)).await?
            }
            "workspace/paths-exist" => {
                Box::pin(workspace::paths_exist_value(&state, device, payload)).await?
            }
            "workspace/mention-search" => {
                Box::pin(workspace::mention_search_value(&state, device, payload)).await?
            }
            "workspace/open-in-targets" => open_in::targets_value(&state, device, payload).await?,
            "settings/shared" => shared_settings::read_value(&state, device).await?,
            "settings/conversation-naming" => {
                conversation_naming::status_value(&state, device).await?
            }
            "settings/environments" => {
                preferences::environments_value(&state, device, payload).await?
            }
            "settings/instructions" => {
                preferences::instructions_read_value(&state, device, payload).await?
            }
            "settings/permissions" => {
                permissions::settings_read_value(&state, device, payload).await?
            }
            "settings/claude-recap" => {
                permissions::claude_recap_read_value(&state, device, payload).await?
            }
            "settings/prompt-optimization" => {
                prompt_optimization::defaults_read_value(&state, device).await?
            }
            "settings/instance" => {
                instance_settings::settings_read_value(&state, device, payload).await?
            }
            "settings/instance-api" => {
                instance_settings::api_settings_read_value(&state, device, payload).await?
            }
            _ => unreachable!(),
        };
        let exec_ms = started.elapsed().as_secs_f64() * 1000.0;
        return Ok((value, format!("exec;dur={exec_ms:.1}")));
    }
    execute_read_value(state.controller, state.desktop, device, action, payload).await
}

/// 只读接口共享执行核心：供 HTTP `/api/read/{action}` 与 WebSocket Read-Over-WS 快车道共用，
/// 保证权限边界、参数校验、图片元信息附加与错误处理 100% 一致，并返回标准 `Server-Timing` 耗时分解。
pub(super) async fn execute_read_value(
    controller: Arc<HarnessController>,
    desktop: bool,
    device: Device,
    action: String,
    mut payload: Value,
) -> Result<(Value, String), ApiError> {
    if !matches!(
        action.as_str(),
        "sidebar"
            | "history"
            | "thread"
            | "models"
            | "newSessionDefaults"
            | "fast"
            | "claudeUsage"
            | "antigravityUsage"
            | "sessionMetrics"
            | "projectTrust"
            | "skills"
            | "queue"
            | "queueEdit"
            | "sendState"
            | "promptOptimization"
            | "notifications"
            | "relatedThreads"
            | "sidePresence"
            | "backgroundTasks" | "backgroundTaskRecords" | "backgroundTaskDetail"
            | "harnessDiagnostics"
            | "scheduledTasks"
            | "scheduledTaskPreview"
            | "scheduledMessages"
            | "scheduledMessage"
    ) {
        return Err(ApiError::new(404, "不支持的读取操作"));
    }
    if matches!(action.as_str(), "scheduledTasks" | "scheduledTaskPreview") && !desktop {
        return Err(ApiError::new(403, "定时任务仅可在 Elves 本机工作区使用"));
    }
    if action == "harnessDiagnostics" && !desktop {
        return Err(ApiError::new(403, "Harness 诊断仅可在 Elves 独立客户端使用"));
    }
    if action == "harnessDiagnostics"
        && payload.get("threadId").is_some()
        && notification_thread_id(&payload["threadId"]).is_none()
    {
        return Err(ApiError::new(400, "诊断目标会话 ID 无效"));
    }
    if action == "sessionMetrics" && notification_thread_id(&payload["threadId"]).is_none() {
        return Err(ApiError::new(400, "会话统计标识无效"));
    }
    if action == "scheduledMessages" && notification_thread_id(&payload["threadId"]).is_none() {
        return Err(ApiError::new(400, "定时消息会话 ID 无效"));
    }
    if matches!(action.as_str(), "queue" | "queueEdit" | "sendState") {
        validate_queued_action_payload(&action, &payload)?;
    }
    if action == "notifications" {
        validate_notifications_payload(&payload)?;
    }
    if action == "relatedThreads" {
        validate_related_threads_payload(&action, &payload)?;
    }
    if matches!(action.as_str(), "backgroundTasks" | "backgroundTaskRecords" | "backgroundTaskDetail") {
        validate_background_task(&action, &payload)?;
    }
    if action == "fast" {
        validate_fast_payload(&action, &payload)?;
    }
    if action == "promptOptimization" {
        payload = json!({"requestId": prompt_optimization_request_id(&device.id, payload["requestId"].as_str().unwrap_or(""))?});
    }
    let started = Instant::now();
    let guidance = HARNESS_READ_GUIDANCE;
    let authorization = controller.authorization(device, None);
    let mut value = match action.as_str() {
        "scheduledMessage" => {
            controller
                .scheduled_messages
                .draft_snapshot(&payload, &authorization)
                .await?
        }
        "scheduledTasks" => controller.scheduled_tasks.snapshot().await?,
        "scheduledTaskPreview" => {
            controller
                .scheduled_tasks
                .preview_schedule(&payload)
                .await?
        }
        "scheduledMessages" => {
            let thread_id = notification_thread_id(&payload["threadId"]).unwrap();
            controller.scheduled_messages.snapshot(thread_id).await?
        }
        _ => {
            let raw = controller
                .call_authorized(&action, payload.clone(), &authorization)
                .await
                .map_err(|error| {
                    if let Some(error) = error.downcast_ref::<ApiError>() {
                        return error.clone();
                    }
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.native_read_failed",
                        json!({
                            "action": action,
                            "error": if action == "notifications" {
                                "通知元数据读取失败".to_owned()
                            } else {
                                format!("{error:#}")
                            }
                        }),
                    );
                    ApiError::new(503, guidance)
                })?;
            let result = native_result(raw).map_err(|error| {
                let error_message = error.message.to_ascii_lowercase();
                if error.code == 410
                    || error_message.contains("thread not loaded:")
                    || error_message.contains("unknown thread:")
                    || error_message.contains("no rollout found for thread id ")
                {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.side_thread_expiration_detected",
                        json!({
                            "action": action,
                            "threadId": payload.get("threadId").and_then(Value::as_str),
                            "code": error.code,
                            "message": error.message.clone()
                        }),
                    );
                }
                if action == "notifications" {
                    ApiError::new(503, "通知元数据暂时不可用，请重试连接")
                } else {
                    error
                }
            })?;
            if action == "notifications" {
                validate_notifications_response(&result, &payload)?;
            }
            result
        }
    };
    let exec_ms = started.elapsed().as_secs_f64() * 1000.0;
    let post_started = Instant::now();
    let needs_images = matches!(
        action.as_str(),
        "history" | "thread" | "queue" | "queueEdit" | "sendState"
    );
    if needs_images {
        let controller_clone = controller.clone();
        let action_clone = action.clone();
        let history_thread_id = payload["threadId"].as_str().map(str::to_owned);
        // 将历史图片/内联文件元信息探测（含 symlink_metadata 与图片解码）及引用旁路按需加载放入 blocking 池，
        // 避免在 Tokio async worker 线程上执行同步文件 I/O 阻塞其他并发切换请求。
        value = tokio::task::spawn_blocking(move || {
            if let Some(tid) = history_thread_id.as_deref().filter(|s| !s.is_empty()) {
                controller_clone.quote_refs.ensure_thread_loaded(tid);
            }
            if action_clone == "history" {
                controller_clone
                    .attach_history_images_for_thread(history_thread_id.as_deref(), &mut value);
            } else {
                controller_clone.attach_queue_images(&mut value);
            }
            value
        })
        .await
        .map_err(|_| ApiError::new(503, "会话数据处理暂时失败，请重试读取"))?;
    }
    let post_ms = post_started.elapsed().as_secs_f64() * 1000.0;
    authorization.check().await.map_err(authorization_error)?;
    let timing = format!("exec;dur={exec_ms:.1}, post;dur={post_ms:.1}");
    Ok((value, timing))
}

pub(super) async fn read(
    State(state): State<WebState>,
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = authorized(&state, &headers).await?;
    let (value, server_timing) = execute_read_value(
        state.controller.clone(),
        state.desktop,
        device,
        action,
        payload,
    )
    .await?;
    let gzip = accepts_gzip(&headers);
    let mut response = tokio::task::spawn_blocking(move || read_json_response(value, gzip))
        .await
        .map_err(|_| ApiError::new(503, "会话数据处理暂时失败，请重试读取"))??;
    if let Ok(value) = HeaderValue::from_str(&server_timing) {
        response
            .headers_mut()
            .insert(header::HeaderName::from_static("server-timing"), value);
    }
    Ok(response)
}

pub(super) const MAX_NOTIFICATION_SEQUENCE: u64 = 9_007_199_254_740_991;

pub(super) fn notification_epoch(value: &Value) -> Option<&str> {
    value.as_str().filter(|epoch| {
        !epoch.is_empty()
            && epoch.len() <= 120
            && epoch
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

pub(super) fn notification_sequence(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|sequence| *sequence <= MAX_NOTIFICATION_SEQUENCE)
}

pub(super) fn notification_thread_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        !id.is_empty()
            && id.len() <= 120
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

pub(super) fn parse_enabled_instance_ids(payload: &Value) -> Result<Option<Vec<String>>, ApiError> {
    payload
        .get("enabledInstanceIds")
        .filter(|value| !value.is_null())
        .map(|value| {
            let values = value
                .as_array()
                .filter(|values| values.len() <= 128)
                .ok_or_else(|| ApiError::new(400, "启用实例列表无效"))?;
            values
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .filter(|id| !id.is_empty() && id.len() <= 160)
                        .map(str::to_owned)
                        .ok_or_else(|| ApiError::new(400, "启用实例标识无效"))
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()
}

pub(super) fn validate_background_task(action: &str, payload: &Value) -> Result<(), ApiError> {
    let detail = matches!(action,"backgroundTaskDetail"|"stopBackgroundTask");
    let stop = action=="stopBackgroundTask";
    let valid = |v:&Value| v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control));
    if notification_thread_id(&payload["threadId"]).is_none() || detail && !valid(&payload["taskId"])
        || stop && !valid(&payload["token"])
        || payload.as_object().is_none_or(|m| m.keys().any(|k| !(k=="threadId" || detail && k=="taskId" || stop && k=="token"))) {
        return Err(ApiError::new(400,"后台任务身份参数无效"));
    }
    Ok(())
}

pub(super) fn validate_related_threads_payload(action: &str, payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "关联会话参数无效"))?;
    let close = action == "closeSideThread";
    let create = action == "createSideThread";
    if close && object.len() != 2
        || object.keys().any(|key| {
            key != "threadId"
                && !(close && key == "parentThreadId"
                    || create && matches!(key.as_str(), "model" | "reasoningEffort"))
        })
        || notification_thread_id(&payload["threadId"]).is_none()
        || close
            && (notification_thread_id(&payload["parentThreadId"]).is_none()
                || payload["threadId"] == payload["parentThreadId"])
    {
        return Err(ApiError::new(400, "关联会话标识无效"));
    }
    // 用户要求继承模型与深度；创建入口只新增这两项选择，权限仍从父会话读取。
    // 模型名限制为 256 个 UTF-8 字节，避免误把大段文本当作模型 ID；与 app.js 的创建请求字段同步核对。
    if create
        && (object.get("model").is_some_and(|model| {
            model.as_str().is_none_or(|value| {
                value.trim().is_empty() || value.len() > 256 || value.chars().any(char::is_control)
            })
        }) || object.get("reasoningEffort").is_some_and(|effort| {
            !effort.is_null()
                && !matches!(
                    effort.as_str(),
                    Some("none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")
                )
        }))
    {
        return Err(ApiError::new(400, "侧边会话的模型或思考深度选择无效"));
    }
    Ok(())
}

pub(super) fn validate_notifications_payload(payload: &Value) -> Result<(), ApiError> {
    let valid = payload.as_object().is_some_and(|object| {
        object.is_empty()
            || object.len() == 2
                && notification_epoch(&payload["epoch"]).is_some()
                && notification_sequence(&payload["cursor"]).is_some()
    });
    if !valid {
        return Err(ApiError::new(400, "通知游标无效"));
    }
    Ok(())
}

pub(super) fn valid_notification_event(event: &Value, epoch: Option<&str>, cursor: u64) -> bool {
    let Some(object) = event.as_object() else {
        return false;
    };
    let Some(event_epoch) = notification_epoch(&event["epoch"]) else {
        return false;
    };
    let Some(sequence) = notification_sequence(&event["sequence"])
        .filter(|sequence| *sequence > 0 && *sequence <= cursor)
    else {
        return false;
    };
    let identity = format!("{event_epoch}:{sequence}");
    if object.len() != 9
        || epoch.is_some_and(|epoch| epoch != event_epoch)
        || event["id"].as_str() != Some(identity.as_str())
        || notification_thread_id(&event["threadId"]).is_none()
        || !matches!(
            event["kind"].as_str(),
            Some("approval" | "question" | "completed" | "failed")
        )
        || !event["title"].as_str().is_some_and(|title| {
            !title.is_empty()
                && title.chars().count() <= 160
                && !title.chars().any(char::is_control)
        })
        || notification_sequence(&event["createdAtMs"]).is_none()
    {
        return false;
    }
    match event["action"].as_str() {
        Some("notify") => event["notificationId"].as_str() == Some(identity.as_str()),
        Some("dismiss") => {
            matches!(event["kind"].as_str(), Some("approval" | "question"))
                && event["notificationId"].as_str().is_some_and(|id| {
                    id.strip_prefix(&format!("{event_epoch}:"))
                        .and_then(|number| number.parse::<u64>().ok())
                        .is_some_and(|number| {
                            number > 0
                                && number < sequence
                                && id == format!("{event_epoch}:{number}")
                        })
                })
        }
        _ => false,
    }
}

pub(super) fn validate_notifications_response(value: &Value, request: &Value) -> Result<(), ApiError> {
    let invalid = || ApiError::new(503, "通知元数据暂时不可用，请重试连接");
    let object = value.as_object().ok_or_else(invalid)?;
    let epoch = notification_epoch(&value["notificationEpoch"]).ok_or_else(invalid)?;
    let cursor = notification_sequence(&value["notificationCursor"]).ok_or_else(invalid)?;
    let reset = value["reset"].as_bool().ok_or_else(invalid)?;
    let truncated = value["truncated"].as_bool().ok_or_else(invalid)?;
    let pending = value["pending"].as_array().ok_or_else(invalid)?;
    let events = value["events"].as_array().ok_or_else(invalid)?;
    if object.len() != 8
        || value["ok"] != true
        || value["schemaVersion"] != 1
        || events.len() > 256
        || reset && (!events.is_empty() || truncated)
        || request["epoch"].as_str() != Some(epoch) && !reset
        || !reset
            && request["cursor"]
                .as_u64()
                .is_some_and(|previous| previous > cursor)
    {
        return Err(invalid());
    }
    let mut pending_ids = HashSet::new();
    for event in pending {
        if !valid_notification_event(event, Some(epoch), cursor)
            || event["action"] != "notify"
            || !matches!(event["kind"].as_str(), Some("approval" | "question"))
            || !pending_ids.insert(event["notificationId"].as_str().unwrap_or(""))
        {
            return Err(invalid());
        }
    }
    let mut previous = if reset {
        0
    } else {
        request["cursor"].as_u64().unwrap_or(0)
    };
    for event in events {
        if !valid_notification_event(event, Some(epoch), cursor)
            || event["sequence"]
                .as_u64()
                .is_none_or(|sequence| sequence <= previous)
        {
            return Err(invalid());
        }
        previous = event["sequence"].as_u64().unwrap();
    }
    Ok(())
}

pub(super) fn read_json_response(value: Value, accept_gzip: bool) -> Result<Response, ApiError> {
    let mut bytes =
        serde_json::to_vec(&value).map_err(|_| ApiError::new(500, "无法编码会话数据"))?;
    let mut compressed = false;
    if accept_gzip && bytes.len() >= 1024 {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        if encoder.write_all(&bytes).is_ok() {
            if let Ok(encoded) = encoder.finish() {
                if encoded.len() < bytes.len() {
                    bytes = encoded;
                    compressed = true;
                }
            }
        }
    }
    let length = bytes.len();
    let mut response = Body::from(bytes).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string())
            .expect("serialized JSON length should be a valid header value"),
    );
    if compressed {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    Ok(response)
}

pub(super) fn prompt_optimization_request_id(device_id: &str, request_id: &str) -> Result<String, ApiError> {
    if request_id.is_empty()
        || request_id.len() > 100
        || !request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err(ApiError::new(400, "提示词优化请求 ID 无效"));
    }
    Ok(hash(&format!("prompt-optimize:{device_id}:{request_id}")))
}

pub(super) fn validate_prompt_optimization_payload(payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "提示词优化参数无效"))?;
    // 提示词优化统一按设置中的实例与模型执行，不再接受客户端透传 model 或其他设置覆盖字段。
    if object
        .keys()
        .any(|key| !["input", "recentContext"].contains(&key.as_str()))
    {
        return Err(ApiError::new(400, "提示词优化参数包含不支持的字段"));
    }
    if payload["input"]
        .as_str()
        .is_none_or(|input| input.trim().is_empty() || input.chars().count() > 100_000)
    {
        return Err(ApiError::new(400, "提示词为空或过长"));
    }
    if let Some(context) = payload.get("recentContext") {
        let context = context
            .as_object()
            .ok_or_else(|| ApiError::new(400, "最近一轮上下文无效"))?;
        if context
            .keys()
            .any(|key| !["user", "assistant"].contains(&key.as_str()))
            || ["user", "assistant"]
                .iter()
                .any(|key| context.get(*key).is_none_or(|value| !value.is_string()))
        {
            return Err(ApiError::new(400, "最近一轮上下文无效"));
        }
    }
    Ok(())
}

pub(super) fn validate_compaction_queue_send_payload(action: &str, payload: &Value) -> Result<(), ApiError> {
    let Some(queue_only) = payload.get("queueOnly") else {
        return Ok(());
    };
    if !queue_only.is_boolean() {
        return Err(ApiError::new(400, "排队发送参数无效"));
    }
    if action != "send" || payload["goalMode"] == true {
        return Err(ApiError::new(400, "排队发送参数仅适用于普通消息"));
    }
    Ok(())
}

pub(super) fn validate_scheduled_message_payload(payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "定时消息参数无效"))?;
    if object.keys().any(|key| {
        ![
            "threadId",
            "sendAtMs",
            "scheduledAtMs",
            "composerDraft",
            "prompt",
            "clientUserMessageId",
            "skills",
            "images",
            "files",
            "quotes",
            "model",
            "reasoningEffort",
            "instanceId",
            "permissionMode",
            "goalMode",
        ]
        .contains(&key.as_str())
    }) {
        return Err(ApiError::new(400, "定时消息包含不支持的字段"));
    }
    if payload["goalMode"] == true {
        return Err(ApiError::new(400, "目标模式不支持定时发送"));
    }
    queue_input::validate_draft(payload)?;
    if payload["sendAtMs"].as_u64().is_none()
        || notification_thread_id(&payload["threadId"]).is_none()
    {
        return Err(ApiError::new(400, "定时消息时间或会话 ID 无效"));
    }
    Ok(())
}

pub(super) fn validate_fast_payload(action: &str, payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "Fast 参数无效"))?;
    if matches!(action, "send" | "create") {
        // 用户要求 Fast 只改变当前会话的发送档位；拒绝字符串等隐式真值，不能误开启。
        if object
            .get("fastMode")
            .is_some_and(|enabled| !enabled.is_boolean())
        {
            return Err(ApiError::new(400, "Fast 开关参数无效"));
        }
        return Ok(());
    }
    if object
        .get("model")
        .and_then(Value::as_str)
        .is_none_or(|model| model.trim().is_empty() || model.len() > 256)
    {
        return Err(ApiError::new(400, "Fast 模型参数无效"));
    }
    // 新建页只读取模型能力，不伪造会话 ID；写入必须使用原生会话身份，和 native requiredId 保持一致。
    if object.get("threadId").is_some_and(|id| {
        id.as_str().is_none_or(|id| {
            id.is_empty()
                || id.len() > 120
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
    }) || action == "setFast" && !object.contains_key("threadId")
    {
        return Err(ApiError::new(400, "Fast 会话 ID 无效"));
    }
    if action == "setFast"
        && object
            .get("enabled")
            .is_none_or(|enabled| !enabled.is_boolean())
    {
        return Err(ApiError::new(400, "Fast 开关参数无效"));
    }
    Ok(())
}

pub(super) fn validate_goal_composer_payload(action: &str, payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "目标提交参数无效"))?;
    if object
        .get("goalMode")
        .is_some_and(|mode| !mode.is_boolean())
    {
        return Err(ApiError::new(400, "目标模式参数无效"));
    }
    let goal_mode = object.get("goalMode") == Some(&Value::Bool(true));
    if action == "send" && goal_mode {
        return Err(ApiError::new(400, "目标必须通过目标提交入口发送"));
    }
    if action != "setGoal" && !(action == "create" && goal_mode) {
        return Ok(());
    }
    if !goal_mode {
        return Err(ApiError::new(400, "目标提交需要启用目标模式"));
    }
    let target_field = if action == "setGoal" {
        "threadId"
    } else {
        "projectId"
    };
    if object.keys().any(|key| {
        ![
            target_field,
            "prompt",
            "goalMode",
            "skills",
            "images",
            "files",
            "model",
            "reasoningEffort",
            "backend",
            "instanceId",
        ]
        .contains(&key.as_str())
            && !(action == "create" && key == "fastMode")
            && key != "permissionMode"
            && !(action == "create"
                && payload["backend"] == "claude"
                && matches!(key.as_str(), "trustProject" | "expectedProjectPath"))
    }) {
        return Err(ApiError::new(400, "目标提交包含不支持的字段"));
    }
    let valid_id = |value: &str| {
        !value.is_empty()
            && value.len() <= 120
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    };
    if action == "setGoal" {
        if object
            .get("threadId")
            .and_then(Value::as_str)
            .is_none_or(|id| !valid_id(id))
        {
            return Err(ApiError::new(400, "会话 ID 无效"));
        }
    } else if object.get("projectId").is_some_and(|value| {
        !value.is_null()
            && value
                .as_str()
                .is_none_or(|id| !id.is_empty() && !valid_id(id))
    }) {
        return Err(ApiError::new(400, "项目 ID 无效"));
    }
    validate_input_images(payload)?;
    let has_images = object
        .get("images")
        .and_then(Value::as_array)
        .is_some_and(|images| !images.is_empty())
        || object
            .get("files")
            .and_then(Value::as_array)
            .is_some_and(|files| !files.is_empty());
    if object
        .get("prompt")
        .and_then(Value::as_str)
        .is_none_or(|prompt| prompt.len() > 128 * 1024 || prompt.trim().is_empty() && !has_images)
    {
        return Err(ApiError::new(400, "目标不能为空或超过 128 KiB"));
    }
    if object.get("skills").is_some_and(|skills| {
        skills.as_array().is_none_or(|skills| {
            skills.len() > 16
                || skills.iter().any(|skill| {
                    skill.as_object().is_none_or(|object| {
                        object
                            .keys()
                            .any(|key| !["name", "path"].contains(&key.as_str()))
                            || object
                                .get("name")
                                .and_then(Value::as_str)
                                .is_none_or(|name| name.is_empty() || name.len() > 256)
                            || object
                                .get("path")
                                .and_then(Value::as_str)
                                .is_none_or(|path| path.is_empty() || path.len() > 4096)
                    })
                })
        })
    }) {
        return Err(ApiError::new(400, "Skill 选择无效，最多选择 16 项"));
    }
    for (field, limit) in [("model", 256), ("reasoningEffort", 32)] {
        if object.get(field).is_some_and(|value| {
            value
                .as_str()
                .is_none_or(|text| text.trim().is_empty() || text.len() > limit)
        }) {
            return Err(ApiError::new(400, "目标模型或思考深度无效"));
        }
    }
    Ok(())
}

pub(super) fn validate_goal_update_payload(payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "目标编辑参数无效"))?;
    const ALLOWED_FIELDS: [&str; 6] = [
        "threadId",
        "objective",
        "expectedCreatedAt",
        "expectedObjective",
        "expectedStatus",
        "operation",
    ];
    if object
        .keys()
        .any(|key| !ALLOWED_FIELDS.contains(&key.as_str()))
    {
        return Err(ApiError::new(400, "目标编辑包含不支持的字段"));
    }
    let operation = match object.get("operation") {
        None => "edit",
        Some(Value::String(operation))
            if matches!(operation.as_str(), "edit" | "pause" | "resume" | "delete") =>
        {
            operation.as_str()
        }
        _ => return Err(ApiError::new(400, "目标操作无效")),
    };
    let thread_id = object
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(400, "会话 ID 无效"))?;
    if thread_id.is_empty()
        || thread_id.len() > 120
        || !thread_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err(ApiError::new(400, "会话 ID 无效"));
    }
    let objective = object
        .get("objective")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(400, "目标内容不能为空或超过 16 KiB"))?;
    if objective.trim().is_empty() || objective.trim().len() > 16 * 1024 {
        return Err(ApiError::new(400, "目标内容不能为空或超过 16 KiB"));
    }
    let expected_objective = object
        .get("expectedObjective")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(400, "目标编辑基线无效"))?;
    if expected_objective.trim().is_empty() || expected_objective.trim().len() > 16 * 1024 {
        return Err(ApiError::new(400, "目标编辑基线无效"));
    }
    if object
        .get("expectedCreatedAt")
        .and_then(Value::as_u64)
        .is_none_or(|value| value > 9_007_199_254_740_991)
    {
        return Err(ApiError::new(400, "目标编辑基线无效"));
    }
    if !matches!(
        object.get("expectedStatus").and_then(Value::as_str),
        Some("active" | "paused" | "blocked" | "budgetLimited" | "usageLimited")
    ) {
        return Err(ApiError::new(400, "目标编辑基线无效"));
    }
    if operation != "edit" && objective != expected_objective {
        return Err(ApiError::new(400, "目标控制操作不能修改目标内容"));
    }
    let expected_status = object.get("expectedStatus").and_then(Value::as_str);
    if operation == "pause" && expected_status != Some("active")
        || operation == "resume" && !matches!(expected_status, Some("paused" | "blocked"))
    {
        return Err(ApiError::new(400, "当前目标状态不支持此操作"));
    }
    Ok(())
}

pub(super) fn validate_delete_thread_payload(payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .filter(|object| object.contains_key("threadId")
            && (object.len() == 1 || object.len() == 2 && object.get("permanent") == Some(&Value::Bool(true))))
        .ok_or_else(|| ApiError::new(400, "永久删除参数只允许包含 threadId 和显式 permanent=true"))?;
    let thread_id = object
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(400, "永久删除需要已创建完成的本机会话 ID"))?;
    if object.contains_key("permanent") && !claude::Claude::owns_id(thread_id)
        && !antigravity::Antigravity::owns_id(thread_id)
    {
        return Err(ApiError::new(400, "Codex 删除参数只允许包含 threadId"));
    }
    if !claude::Claude::owns_id(thread_id)
        && !antigravity::Antigravity::owns_id(thread_id)
        && (thread_id.len() != 36 || uuid::Uuid::parse_str(thread_id).is_err())
    {
        return Err(ApiError::new(400, "永久删除需要已创建完成的本机会话 ID"));
    }
    Ok(())
}

pub(super) fn validate_input_images(payload: &Value) -> Result<(), ApiError> {
    validate_input_images_inner(payload, false)
}

pub(crate) fn validate_merged_input_images(payload: &Value) -> Result<(), ApiError> {
    validate_input_images_inner(payload, true)
}

pub(super) fn validate_input_images_inner(payload: &Value, allow_local_path: bool) -> Result<(), ApiError> {
    let Some(images) = payload.get("images") else {
        return Ok(());
    };
    let images = images
        .as_array()
        .ok_or_else(|| ApiError::new(400, "图片附件参数无效"))?;
    if images.len() > MAX_INPUT_IMAGE_COUNT {
        return Err(ApiError::new(
            400,
            format!("每条消息最多添加 {MAX_INPUT_IMAGE_COUNT} 张图片"),
        ));
    }
    let mut total = 0usize;
    for image in images {
        let object = image
            .as_object()
            .ok_or_else(|| ApiError::new(400, "图片附件参数无效"))?;
        if object.contains_key("staged") {
            desktop_images::validate_ref(image)?;
            continue;
        }
        if allow_local_path && object.contains_key("localPath") {
            if image["localPath"].as_str().is_none_or(str::is_empty) {
                return Err(ApiError::new(400, "暂存图片路径无效"));
            }
            continue;
        }
        if object
            .keys()
            .any(|key| !matches!(key.as_str(), "name" | "mime" | "dataUrl" | "size"))
        {
            return Err(ApiError::new(400, "图片附件包含不支持的字段"));
        }
        let name = image["name"]
            .as_str()
            .ok_or_else(|| ApiError::new(400, "图片名称无效"))?;
        if name.is_empty()
            || name.len() > 255
            || name
                .chars()
                .any(|character| character.is_control() || character == '\u{7f}')
        {
            return Err(ApiError::new(400, "图片名称无效"));
        }
        let mime = image["mime"]
            .as_str()
            .ok_or_else(|| ApiError::new(400, "图片类型无效"))?;
        let source = image["dataUrl"]
            .as_str()
            .ok_or_else(|| ApiError::new(400, "图片内容无效"))?;
        let loaded = decode_data_image(source, MAX_INPUT_IMAGE_BYTES)?;
        if loaded.mime != mime {
            return Err(ApiError::new(400, "图片类型与实际内容不一致"));
        }
        if image["size"].as_u64() != Some(loaded.bytes.len() as u64) {
            return Err(ApiError::new(400, "图片大小与实际内容不一致"));
        }
        total = total.saturating_add(loaded.bytes.len());
        if total > MAX_INPUT_IMAGES_TOTAL_BYTES {
            return Err(ApiError::new(413, "图片总大小不能超过 12 MiB"));
        }
    }
    Ok(())
}

/// 用户拍板（OPT-003）：校验 `sendMode`（`"queue" | "steer"`）仅允许用于普通 `send`，
/// 且 `"steer"` 与 `queueOnly: true`、`goalMode: true` 严格互斥；旧客户端及定时消息到期不传该字段时默认按 `"queue"` 处理。
pub(super) fn validate_send_mode_payload(action: &str, payload: &Value) -> Result<(), ApiError> {
    let Some(raw) = payload.get("sendMode") else {
        return Ok(());
    };
    if raw.is_null() {
        return Ok(());
    }
    if action != "send" {
        return Err(ApiError::new(400, "仅普通发送操作支持指定 sendMode"));
    }
    let Some(mode) = raw.as_str() else {
        return Err(ApiError::new(400, "会话发送方式 sendMode 无效"));
    };
    if !matches!(mode, "queue" | "steer") {
        return Err(ApiError::new(400, "会话发送方式 sendMode 仅支持 queue 或 steer"));
    }
    if mode == "steer" && (payload["queueOnly"] == true || payload["goalMode"] == true) {
        return Err(ApiError::new(
            400,
            "压缩排队或目标模式不支持直接引导发送",
        ));
    }
    Ok(())
}

pub(super) fn validate_queued_action_payload(action: &str, payload: &Value) -> Result<(), ApiError> {
    let object = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "队列消息参数无效"))?;
    let reading = action == "queue";
    let checking = action == "queueEdit";
    let confirming_send = action == "sendState";
    let reordering = action == "reorderQueued";
    let beginning = action == "beginQueuedEdit";
    let editing = action == "editQueued";
    let canceling = action == "cancelQueuedEdit";
    let dismissing = action == "dismissQueuedEdit";
    let session_editing = editing && object.contains_key("editId");
    if editing && !session_editing && object.contains_key("images") {
        return Err(ApiError::new(
            409,
            "旧版队列编辑不支持新增图片，请刷新后重试",
        ));
    }
    let fields: &[&str] = if confirming_send {
        &["threadId", "clientUserMessageId"]
    } else if checking {
        &["threadId", "editId"]
    } else if dismissing {
        &["threadId", "editId", "confirmed"]
    } else if reading {
        &["threadId"]
    } else if reordering {
        &["threadId", "messageIds", "expectedMessageIds"]
    } else if beginning {
        &[
            "threadId",
            "messageId",
            "originalText",
            "clientUserMessageId",
            "createdAt",
            "editId",
            "expectedImageSources",
        ]
    } else if session_editing {
        &[
            "threadId",
            "editId",
            "prompt",
            "retainedImageSources",
            "images",
            "files",
            "skills",
            "quotes",
            "composerDraft",
            "retainedFileSources",
        ]
    } else if editing {
        &[
            "threadId",
            "messageId",
            "prompt",
            "originalText",
            "clientUserMessageId",
            "createdAt",
        ]
    } else if canceling {
        &["threadId", "editId"]
    } else {
        &["threadId", "messageId"]
    };
    if object.keys().any(|key| !fields.contains(&key.as_str())) {
        return Err(ApiError::new(400, "队列消息包含不支持的字段"));
    }
    let id_fields: &[&str] = if confirming_send {
        &["threadId", "clientUserMessageId"]
    } else if checking || dismissing {
        &["threadId", "editId"]
    } else if reading {
        &["threadId"]
    } else if reordering {
        &["threadId"]
    } else if beginning {
        &["threadId", "messageId", "clientUserMessageId", "editId"]
    } else if session_editing || canceling {
        &["threadId", "editId"]
    } else if editing {
        &["threadId", "messageId", "clientUserMessageId"]
    } else {
        &["threadId", "messageId"]
    };
    for field in id_fields {
        let id = object
            .get(*field)
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::new(400, "队列消息身份无效"))?;
        if id.is_empty()
            || id.len() > 120
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err(ApiError::new(400, "队列消息身份无效"));
        }
    }
    if dismissing && object.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(ApiError::new(400, "请先核对队列和会话，再结束待确认编辑"));
    }
    if reordering {
        let message_ids = object
            .get("messageIds")
            .and_then(Value::as_array)
            .ok_or_else(|| ApiError::new(400, "队列排序参数无效"))?;
        let expected_message_ids = object
            .get("expectedMessageIds")
            .and_then(Value::as_array)
            .ok_or_else(|| ApiError::new(400, "队列排序参数无效"))?;
        if message_ids.is_empty() || message_ids.len() != expected_message_ids.len() {
            return Err(ApiError::new(400, "队列排序必须包含相同的消息"));
        }
        let validate_ids = |ids: &[Value]| -> Result<HashSet<String>, ApiError> {
            let mut seen = HashSet::with_capacity(ids.len());
            for value in ids {
                let id = value
                    .as_str()
                    .ok_or_else(|| ApiError::new(400, "队列消息身份无效"))?;
                if id.is_empty()
                    || id.len() > 120
                    || !id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                    || !seen.insert(id.to_string())
                {
                    return Err(ApiError::new(400, "队列消息身份无效"));
                }
            }
            Ok(seen)
        };
        let message_ids = validate_ids(message_ids)?;
        let expected_message_ids = validate_ids(expected_message_ids)?;
        if message_ids != expected_message_ids {
            return Err(ApiError::new(400, "队列排序必须包含相同的消息"));
        }
    }
    if beginning || editing && !session_editing {
        if object.get("createdAt").and_then(Value::as_u64).is_none()
            || object
                .get("originalText")
                .and_then(Value::as_str)
                .is_none_or(|text| text.len() > 128 * 1024)
        {
            return Err(ApiError::new(400, "队列消息编辑基线无效"));
        }
    }
    for field in ["expectedImageSources", "retainedImageSources"] {
        let Some(sources) = object.get(field) else {
            continue;
        };
        let sources = sources
            .as_array()
            .ok_or_else(|| ApiError::new(400, "队列图片 source 参数无效"))?;
        if sources.len() > MAX_INPUT_IMAGE_COUNT {
            return Err(ApiError::new(400, "队列图片 source 参数无效"));
        }
        let mut seen = HashSet::with_capacity(sources.len());
        for source in sources {
            let source = source
                .as_str()
                .ok_or_else(|| ApiError::new(400, "队列图片 source 参数无效"))?;
            if source.is_empty()
                || source.len() > 32_767
                || source
                    .chars()
                    .any(|character| character.is_control() || character == '\u{7f}')
                || !seen.insert(source)
            {
                return Err(ApiError::new(400, "队列图片 source 参数无效"));
            }
        }
    }
    if editing {
        let prompt = object
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::new(400, "消息不能为空或超过 128 KiB"))?;
        if prompt.len() > 128 * 1024 {
            return Err(ApiError::new(400, "消息不能为空或超过 128 KiB"));
        }
        if session_editing {
            queue_input::validate_draft(payload)?;
            validate_input_images(payload)?;
            let retained_count = object
                .get("retainedImageSources")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let added_count = object
                .get("images")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            if retained_count + added_count > MAX_INPUT_IMAGE_COUNT {
                return Err(ApiError::new(
                    400,
                    format!("每条消息最多保留或新增 {MAX_INPUT_IMAGE_COUNT} 张图片"),
                ));
            }
            if prompt.trim().is_empty()
                && retained_count + added_count == 0
                && !payload["files"]
                    .as_array()
                    .is_some_and(|files| !files.is_empty())
                && !payload["retainedFileSources"].as_array().is_some_and(|files| !files.is_empty())
                && !quote_refs::has_quotes(payload)
            {
                return Err(ApiError::new(400, "消息不能为空或超过 128 KiB"));
            }
        } else if prompt.trim().is_empty() {
            return Err(ApiError::new(400, "消息不能为空或超过 128 KiB"));
        }
    }
    Ok(())
}

pub(super) async fn action(
    State(state): State<WebState>,
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(mut payload): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let http_started_at = Instant::now();
    let device = authorized(&state, &headers).await?;
    if state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    if !matches!(
        action.as_str(),
        "send"
            | "retryTurn"
            | "setFast"
            | "setPermissions"
            | "stop"
            | "stopBackgroundTask"
            | "compact"
            | "optimizePrompt"
            | "cancelPromptOptimize"
            | "markRead"
            | "clearRecentPriority"
            | "removeQueued"
            | "pauseQueued"
            | "resumeQueued"
            | "reorderQueued"
            | "beginQueuedEdit"
            | "editQueued"
            | "cancelQueuedEdit"
            | "dismissQueuedEdit"
            | "steerQueued"
            | "editMessage"
            | "updateGoal"
            | "setGoal"
            | "create"
            | "createSideThread"
            | "forkThread"
            | "closeSideThread"
            | "pinProject"
            | "pinThread"
            | "deleteThread"
            | "releaseExternalHolders"
            | "warmSession"
            | "sort"
            | "rename"
            | "nameConversation"
            | "approve"
            | "answer"
            | "createScheduledTask"
            | "updateScheduledTask"
            | "deleteScheduledTask"
            | "toggleScheduledTask"
            | "runScheduledTask"
            | "createScheduledMessage"
            | "cancelScheduledMessage"
            | "updateScheduledMessage"
            | "withdrawScheduledMessage"
    ) {
        return Err(ApiError::new(404, "不支持的会话操作"));
    }
    if action.ends_with("ScheduledTask") && !state.desktop {
        return Err(ApiError::new(403, "定时任务仅可在 Elves 本机工作区使用"));
    }
    if action == "stopBackgroundTask" { validate_background_task(&action,&payload)?; }
    if action == "releaseExternalHolders" {
        // 用户要求“关闭其他占用”在 Elves 本机客户端、网页、PWA、手机和 Android 上一样可用，不做设备特殊处理；
        // 只读访问已在上方统一拒绝。只接受会话标识；要结束哪些进程由服务端重新核对，页面不能指定。
        if payload.as_object().is_none_or(|object| {
            object.len() != 1
                || object
                    .get("threadId")
                    .and_then(notification_thread_id)
                    .is_none()
        }) {
            return Err(ApiError::new(400, "关闭其他占用只接受会话标识"));
        }
    }
    if action == "retryTurn" {
        // 用户要求原位重试必须显式绑定要重试的失败轮次 ID，并仅接受固定白名单字段，避免并发或过期点击误发新一轮。
        let allowed_keys = payload.as_object().is_some_and(|object| {
            object.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "threadId" | "expectedFailedTurnId" | "permissionMode" | "permissionConfig"
                )
            })
        });
        if !allowed_keys
            || notification_thread_id(&payload["threadId"]).is_none()
            || payload["expectedFailedTurnId"]
                .as_str()
                .map(str::trim)
                .is_none_or(|id| id.is_empty() || id.len() > 256)
        {
            return Err(ApiError::new(400, "原位重试缺少有效的会话或失败轮次标识"));
        }
    }
    if matches!(action.as_str(), "approve" | "answer") && !state.settings.allow_approvals {
        return Err(ApiError::new(403, "远程审批与询问回答已关闭，请在桌面处理"));
    }
    if matches!(action.as_str(), "createSideThread" | "closeSideThread") {
        validate_related_threads_payload(&action, &payload)?;
    }
    validate_compaction_queue_send_payload(&action, &payload)?;
    if matches!(action.as_str(), "fast" | "setFast" | "send" | "create") {
        validate_fast_payload(&action, &payload)?;
    }
    if matches!(action.as_str(), "send" | "create" | "setGoal") {
        validate_goal_composer_payload(&action, &payload)?;
    }
    if action == "updateGoal" {
        validate_goal_update_payload(&payload)?;
    }
    if action == "createScheduledMessage" {
        validate_scheduled_message_payload(&payload)?;
    }
    if action == "updateScheduledMessage" {
        scheduled_messages::validate_update(&payload)?;
    }
    if action == "withdrawScheduledMessage" {
        scheduled_messages::validate_withdraw(&payload)?;
    }
    if action == "cancelScheduledMessage" {
        if notification_thread_id(&payload["threadId"]).is_none()
            || payload["messageId"]
                .as_str()
                .is_none_or(|id| uuid::Uuid::parse_str(id).is_err())
        {
            return Err(ApiError::new(400, "定时消息标识无效"));
        }
    }
    if action == "deleteThread" {
        validate_delete_thread_payload(&payload)?;
    }
    if matches!(
        action.as_str(),
        "pauseQueued"
            | "resumeQueued"
            | "reorderQueued"
            | "beginQueuedEdit"
            | "editQueued"
            | "cancelQueuedEdit"
            | "dismissQueuedEdit"
            | "steerQueued"
    ) {
        validate_queued_action_payload(&action, &payload)?;
    }
    validate_send_mode_payload(&action, &payload)?;
    if payload.get("quotes").is_some() {
        if !matches!(
            action.as_str(),
            "send" | "create" | "editMessage" | "editQueued" | "createScheduledMessage"
        ) || payload["goalMode"] == true
        {
            return Err(ApiError::new(400, "当前操作或目标模式不支持携带引用内容"));
        }
        quote_refs::parse_and_validate_quotes(&payload["quotes"])?;
        if !quote_refs::has_quotes(&payload) && quote_refs::has_composer_draft_quotes(&payload) {
            return Err(ApiError::new(
                400,
                "顶层 quotes 与 composerDraft.quotes 不一致",
            ));
        }
    } else if quote_refs::has_composer_draft_quotes(&payload) {
        return Err(ApiError::new(
            400,
            "携带引用的请求必须同时提供顶层 quotes 字段",
        ));
    }
    let has_input_images = matches!(
        action.as_str(),
        "send" | "create" | "createScheduledMessage"
    ) && (payload["images"]
        .as_array()
        .is_some_and(|images| !images.is_empty())
        || payload["files"]
            .as_array()
            .is_some_and(|files| !files.is_empty()));
    // 用户定稿（OPT-011 第 4 项 B）：允许仅引用无提问直接发送/编辑/定时发送。
    let has_input_quotes = matches!(
        action.as_str(),
        "send" | "create" | "editMessage" | "createScheduledMessage"
    ) && quote_refs::has_quotes(&payload);
    if matches!(
        action.as_str(),
        "send" | "create" | "editMessage" | "createScheduledMessage"
    ) && payload["prompt"]
        .as_str()
        .is_none_or(|text| {
            text.len() > 128 * 1024
                || (text.trim().is_empty() && !has_input_images && !has_input_quotes)
        })
    {
        return Err(ApiError::new(400, "消息不能为空或超过 128 KiB"));
    }
    if matches!(
        action.as_str(),
        "send" | "create" | "createScheduledMessage"
    ) && payload["goalMode"] != true
        && payload.get("skills").is_some_and(|skills| {
            skills.as_array().is_none_or(|skills| {
                skills.len() > 16
                    || skills.iter().any(|skill| {
                        skill["name"]
                            .as_str()
                            .is_none_or(|name| name.is_empty() || name.len() > 256)
                            || skill["path"]
                                .as_str()
                                .is_none_or(|path| path.is_empty() || path.len() > 4096)
                    })
            })
        })
    {
        return Err(ApiError::new(400, "Skill 选择无效，最多选择 16 项"));
    }
    if matches!(
        action.as_str(),
        "send" | "create" | "createScheduledMessage"
    ) && payload["goalMode"] != true
    {
        validate_input_images(&payload)?;
    }
    if matches!(
        action.as_str(),
        "send" | "create" | "setGoal" | "editQueued" | "createScheduledMessage"
    ) {
        input_files::validate_for_device(
            &payload,
            state.desktop && device.key_id == desktop::DEVICE_KEY_ID,
        )?;
    } else if payload.get("files").is_some() {
        return Err(ApiError::new(400, "当前操作不接受文件和文件夹附件"));
    }
    let id = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if desktop_images::has_refs(&payload)
        && !matches!(
            action.as_str(),
            "send" | "create" | "setGoal" | "editQueued" | "createScheduledMessage"
        )
    {
        return Err(ApiError::new(400, "当前操作不接受暂存图片附件"));
    }
    if action == "optimizePrompt" {
        validate_prompt_optimization_payload(&payload)?;
        payload["requestId"] = json!(prompt_optimization_request_id(&device.id, &id)?);
    } else if action == "cancelPromptOptimize" {
        payload = json!({"requestId": prompt_optimization_request_id(&device.id, payload["requestId"].as_str().unwrap_or(""))?});
    }
    state
        .controller
        .execute_with_timing(device, id, action, payload, http_started_at, state.desktop)
        .await
        .map(Json)
}

pub(super) async fn receipt(
    State(state): State<WebState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let device = authorized(&state, &headers).await?;
    let auth = state.controller.auth.lock().await;
    let receipt = auth
        .receipts
        .get(&format!("{}:{id}", device.id))
        .ok_or_else(|| ApiError::new(404, "未找到此请求回执"))?;
    let receipt = receipt.clone();
    let value = receipt_value(&receipt);
    drop(auth);
    let value = state.controller.recover_delete_receipt(&receipt, value).await;
    state
        .controller
        .authorization(device, None)
        .check()
        .await
        .map_err(authorization_error)?;
    Ok(Json(value))
}

pub(super) async fn image(
    State(state): State<WebState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    image_response(state, id, headers, false).await
}

pub(super) async fn image_thumbnail(
    State(state): State<WebState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    image_response(state, id, headers, true).await
}

pub(super) async fn image_response(
    state: WebState,
    id: String,
    headers: HeaderMap,
    thumbnail: bool,
) -> Result<Response, ApiError> {
    let device = authorized(&state, &headers).await?;
    if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ApiError::new(404, "图片不存在或已过期"));
    }
    let image = state
        .controller
        .registered_image(&id)
        .ok_or_else(|| ApiError::new(404, "图片不存在或已过期"))?;
    if let RegisteredImageSource::Path(path) = &image.source
        && let Some((owner_hash, batch, index)) = input_files::any_staged_file_identity(&state.controller.state_dir, path)
    {
        // 已通过 ImageRegistry 确认该暂存原图属于会话历史/队列，所有已授权设备均可流式查看原图与 PreviewCache 缩略图，
        // 避免跨设备查看 > 25 MiB 暂存原图时落入 read_registered_image 被 413 拦截。
        return desktop_images::registered_response(
            &state,
            device,
            owner_hash.to_owned(),
            batch.to_owned(),
            index,
            path.clone(),
            thumbnail,
            &headers,
        )
        .await;
    }
    let permit = if thumbnail {
        Some(
            state
                .controller
                .image_preview_slots
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| ApiError::new(503, "图片预览暂不可用"))?,
        )
    } else {
        None
    };
    let controller = state.controller.clone();
    let image = tokio::task::spawn_blocking(move || {
        // 请求被取消后，阻塞解码仍可能运行；许可必须由实际工作持有到结束。
        let _permit = permit;
        let source = read_registered_image(&image)?;
        if !thumbnail {
            return Ok(source);
        }
        let key: [u8; 32] = Sha256::digest(&source.bytes).into();
        let cached = controller
            .image_previews
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&key);
        if let Some(cached) = cached {
            return Ok(cached.unwrap_or(source));
        }
        let preview = image_preview::thumbnail(&source);
        controller
            .image_previews
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(key, preview.clone());
        Ok::<_, ApiError>(preview.unwrap_or(source))
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取本机图片"))??;
    state
        .controller
        .authorization(device, None)
        .check()
        .await
        .map_err(authorization_error)?;
    let etag = strong_etag(&image.bytes);
    if if_none_match_matches(&headers, &etag) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        response.headers_mut().insert(header::ETAG, etag);
        response
            .headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Cookie"));
        return Ok(response);
    }
    let content_length = HeaderValue::from_str(&image.bytes.len().to_string())
        .map_err(|_| ApiError::new(500, "无法生成图片响应"))?;
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(image.mime)),
            (header::CONTENT_LENGTH, content_length),
            (header::ETAG, etag),
            (header::VARY, HeaderValue::from_static("Cookie")),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("inline"),
            ),
            (
                header::HeaderName::from_static("cross-origin-resource-policy"),
                HeaderValue::from_static("same-origin"),
            ),
        ],
        image.bytes,
    )
        .into_response())
}

pub(super) async fn events(
    State(state): State<WebState>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<impl IntoResponse, ApiError> {
    let device = authorized(&state, &headers).await?;
    let notifications_only = uri.query().is_some_and(|query| {
        query
            .split('&')
            .any(|parameter| parameter == "notifications=true")
    });
    let receiver = state.controller.events.subscribe();
    let controller = state.controller.clone();
    let id = device.id.clone();
    let stream = stream::unfold(
        (
            receiver,
            controller,
            id,
            false,
            false,
            tokio::time::Instant::now() + Duration::from_secs(15),
        ),
        move |(mut receiver, controller, id, done, verified, mut heartbeat)| async move {
            if done {
                return None;
            }
            // 仅首轮尚未核验时在阻塞等待前检查一次；后续每条事件在发送前已核验，避免连续流式 delta 重复触发 2 次鉴权 IO。
            if !verified {
                let active = controller.device_active(&id).await;
                if !active {
                    return Some((
                        Ok::<_, Infallible>(
                            Event::default().data(r#"{"method":"remote/unauthorized"}"#),
                        ),
                        (receiver, controller, id, true, true, heartbeat),
                    ));
                }
                if !controller.accepting_requests() {
                    return Some((
                        Ok(Event::default().data(r#"{"method":"remote/disconnected"}"#)),
                        (receiver, controller, id, true, true, heartbeat),
                    ));
                }
            }
            if !notifications_only {
                heartbeat = tokio::time::Instant::now() + Duration::from_secs(15);
            }
            let mut event = loop {
                let received = if tokio::time::Instant::now() >= heartbeat {
                    None
                } else {
                    tokio::time::timeout_at(heartbeat, receiver.recv())
                        .await
                        .ok()
                };
                let event = match received {
                    Some(Ok(event)) => event,
                    Some(Err(broadcast::error::RecvError::Lagged(_))) => {
                        json!({"method":"remote/resync"})
                    }
                    Some(Err(_)) => return None,
                    None => {
                        heartbeat = tokio::time::Instant::now() + Duration::from_secs(15);
                        json!({"method":"remote/heartbeat"})
                    }
                };
                let event = controller.event_for_device(&id, event).await;
                if notifications_only {
                    let Some(event) = notification_stream_event(&event) else {
                        continue;
                    };
                    break event;
                }
                heartbeat = tokio::time::Instant::now() + Duration::from_secs(15);
                break event;
            };
            let authorized = controller.device_active(&id).await;
            let done = !authorized || !controller.accepting_requests();
            if !authorized {
                event = json!({"method":"remote/unauthorized"});
            } else if done {
                event = json!({"method":"remote/disconnected"});
            }
            Some((
                Ok(Event::default().data(serde_json::to_string(&event).unwrap())),
                (receiver, controller, id, done, true, heartbeat),
            ))
        },
    );
    // 禁止反向代理/网关对 SSE 流做响应体缓冲，确保流式事件即刻下发客户端。
    Ok((
        [(
            header::HeaderName::from_static("x-accel-buffering"),
            HeaderValue::from_static("no"),
        )],
        Sse::new(stream).keep_alive(KeepAlive::default()),
    ))
}

pub(super) fn notification_stream_event(event: &Value) -> Option<Value> {
    let method = event["method"].as_str()?;
    match method {
        "remote/notification" => {
            if valid_notification_event(&event["params"], None, MAX_NOTIFICATION_SEQUENCE) {
                Some(json!({"method":method,"params":event["params"]}))
            } else {
                Some(json!({"method":"remote/resync"}))
            }
        }
        "remote/heartbeat"
        | "remote/resync"
        | "remote/reconnected"
        | "remote/disconnected"
        | "remote/authorizationChanged"
        | "remote/unauthorized" => Some(json!({"method":method})),
        "remote/settingsChanged" => Some(json!({"method":method})),
        "thread/deleted" => notification_thread_id(&event["params"]["threadId"])
            .map(|id| json!({"method":method,"params":{"threadId":id}})),
        _ => None,
    }
}

pub(super) struct AbortMapGuard(HashMap<String, (u64, tokio::task::AbortHandle, Arc<AtomicBool>)>);
impl Drop for AbortMapGuard {
    fn drop(&mut self) {
        for (_, (_, handle, cancelled)) in self.0.drain() {
            cancelled.store(true, Ordering::Release);
            handle.abort();
        }
    }
}

pub(super) async fn events_ws(
    ws: WebSocketUpgrade,
    State(state): State<WebState>,
    diagnostic: Option<Extension<ConnectionDiagnosticContext>>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ApiError> {
    let device = authorized(&state, &headers).await?;
    let secondary_channel = channels::bearer(&headers).is_some();
    Ok(ws
        .max_message_size(256 * 1024)
        .protocols(["elves-channel-v1"])
        .on_upgrade(move |socket| {
            stream_websocket_events(
                socket,
                state,
                device,
                secondary_channel,
                uri,
                diagnostic.map(|Extension(context)| context),
            )
        })
        .into_response())
}

pub(super) async fn stream_websocket_events(
    mut socket: WebSocket,
    state: WebState,
    device: Device,
    secondary_channel: bool,
    uri: Uri,
    diagnostic: Option<ConnectionDiagnosticContext>,
) {
    let controller = state.controller.clone();
    let allow_binary_gzip = ws_accepts_binary_gzip(&uri) && !ws_gzip_disabled();
    let id = device.id.clone();
    let mut diagnostic = diagnostic.map(WebSocketConnectionDiagnostic::start);
    let mut close = |reason, code| {
        if let Some(diagnostic) = &mut diagnostic {
            diagnostic.close_reason = reason;
            diagnostic.close_code = code;
        }
    };
    let mut receiver = controller.events.subscribe();
    let ready = controller
        .replay_for_device(&id, channels::replay(&controller, &uri))
        .await;
    if !controller.device_active(&id).await || !controller.accepting_requests() {
        close("inactive_at_upgrade", None);
        let _ = socket.close().await;
        return;
    }
    let ready_text = ready.to_string();
    let ready_frame = if allow_binary_gzip && ready_text.len() >= WS_GZIP_THRESHOLD_BYTES {
        tokio::task::spawn_blocking(move || encode_ws_json_frame(ready_text, true))
            .await
            .unwrap_or_else(|_| WsOutboundFrame::Text(ready.to_string()))
    } else {
        WsOutboundFrame::Text(ready_text)
    };
    if socket
        .send(ready_frame.into_ws_message())
        .await
        .is_err()
    {
        close("initial_send_failed", None);
        return;
    }
    // 复用既有 /api/events/ws 双向通道承载白名单只读 JSON 查询（Read-Over-WS）：
    // 突破浏览器 HTTP/1.1 同源 6 连接限制并支持 rpcCancel 穿透取消后端任务；
    // 通过单调 seq 隔离同名 req_id 复用防串包，有界通道防内存堆积，>=4 KiB 支持 6 字节头二进制 gzip，超限回 413 引导改走 HTTP。
    let mut inflight_rpc = AbortMapGuard(HashMap::new());
    let mut next_rpc_seq: u64 = 0;
    let mut last_ping_at: Option<tokio::time::Instant> = None;
    let (rpc_tx, mut rpc_rx) = tokio::sync::mpsc::channel::<(String, u64, WsOutboundFrame)>(64);
    let heartbeat = tokio::time::sleep(Duration::from_secs(15));
    tokio::pin!(heartbeat);
    'ws_loop: loop {
        // 升级时与每帧下发前均执行 device_active 核验，去掉循环顶部的紧邻重复检查以将热路径开销减半。
        // 保持 Tokio select! 默认公平随机调度，避免高频 RPC 饿死实时事件流或 15s 心跳/撤销检查。
        let mut event = tokio::select! {
            Some((done_id, done_seq, frame)) = rpc_rx.recv() => {
                let matched = inflight_rpc
                    .0
                    .get(&done_id)
                    .is_some_and(|(seq, _, _)| *seq == done_seq);
                if !matched {
                    // 旧请求已被 rpcCancel 并被同名 req_id 复用：静默丢弃过期结果，绝不误删新句柄或串包。
                    continue;
                }
                inflight_rpc.0.remove(&done_id);
                let authorized = controller.device_active(&id).await;
                if !authorized {
                    let _ = socket
                        .send(WebSocketMessage::Text(
                            r#"{"method":"remote/unauthorized"}"#.into(),
                        ))
                        .await;
                    close("authorization_inactive", None);
                    let _ = socket.close().await;
                    break;
                }
                if !controller.accepting_requests() {
                    let _ = socket
                        .send(WebSocketMessage::Text(
                            r#"{"method":"remote/disconnected"}"#.into(),
                        ))
                        .await;
                    close("server_stopped", None);
                    let _ = socket.close().await;
                    break;
                }
                if socket
                    .send(frame.into_ws_message())
                    .await
                    .is_err()
                {
                    close("send_failed", None);
                    break;
                }
                continue;
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(WebSocketMessage::Close(frame))) => {
                        close("peer_close", frame.map(|frame| frame.code));
                        let _ = socket.close().await;
                        break;
                    }
                    Some(Ok(WebSocketMessage::Ping(_))) => {
                        if !controller.device_active(&id).await {
                            let _ = socket
                                .send(WebSocketMessage::Text(
                                    r#"{"method":"remote/unauthorized"}"#.into(),
                                ))
                                .await;
                            close("authorization_inactive", None);
                            let _ = socket.close().await;
                            break;
                        }
                        if socket.flush().await.is_err() {
                            close("flush_failed", None);
                            break;
                        }
                    }
                    Some(Ok(WebSocketMessage::Text(text))) => {
                        if let Ok(frame) = serde_json::from_str::<Value>(&text) {
                            match frame["type"].as_str() {
                                Some("ping") => {
                                    // 手机端 Wi-Fi 切换或半开静默探测：轻量应用层 ping 立即回复 remote/pong 并校验授权状态，
                                    // 不进入事件序号或日志、不阻塞业务锁；单连接按 250ms 最小间隔节流（前端另有 1000ms 间隔/延迟补发留 4 倍余量），
                                    // 既防止高频 ping 放大磁盘 stat 与全局 auth 锁争用，又杜绝节流误杀健康探测。
                                    let now = tokio::time::Instant::now();
                                    if last_ping_at.is_some_and(|prev| {
                                        now.saturating_duration_since(prev)
                                            < Duration::from_millis(250)
                                    }) {
                                        continue 'ws_loop;
                                    }
                                    last_ping_at = Some(now);
                                    if !controller.device_active(&id).await {
                                        let _ = socket
                                            .send(WebSocketMessage::Text(
                                                r#"{"method":"remote/unauthorized"}"#.into(),
                                            ))
                                            .await;
                                        close("authorization_inactive", None);
                                        let _ = socket.close().await;
                                        break 'ws_loop;
                                    }
                                    if !controller.accepting_requests() {
                                        let _ = socket
                                            .send(WebSocketMessage::Text(
                                                r#"{"method":"remote/disconnected"}"#.into(),
                                            ))
                                            .await;
                                        close("server_stopped", None);
                                        let _ = socket.close().await;
                                        break 'ws_loop;
                                    }
                                    let ping_id = frame["id"]
                                        .as_str()
                                        .filter(|s| {
                                            !s.is_empty()
                                                && s.len() <= 64
                                                && s.bytes().all(|b| b.is_ascii_graphic())
                                        });
                                    let pong = match ping_id {
                                        Some(pid) => json!({ "method": "remote/pong", "id": pid }),
                                        None => json!({ "method": "remote/pong" }),
                                    };
                                    if socket
                                        .send(WebSocketMessage::Text(pong.to_string().into()))
                                        .await
                                        .is_err()
                                    {
                                        close("send_failed", None);
                                        break 'ws_loop;
                                    }
                                    heartbeat.as_mut().reset(
                                        tokio::time::Instant::now() + Duration::from_secs(15),
                                    );
                                }
                                Some("rpcCancel") => {
                                    if let Some(req_id) = frame["id"].as_str()
                                        && let Some((_, handle, cancelled)) =
                                            inflight_rpc.0.remove(req_id)
                                    {
                                        // 先标取消再 abort，防止被主动取消的任务向有界 rpc_tx 注入无意义 503 垃圾帧。
                                        cancelled.store(true, Ordering::Release);
                                        handle.abort();
                                    }
                                }
                                Some("rpc") => {
                                    let req_id = frame["id"]
                                        .as_str()
                                        .filter(|s| !s.is_empty() && s.len() <= 64);
                                    let action = frame["action"]
                                        .as_str()
                                        .filter(|s| !s.is_empty() && s.len() <= 64);
                                    if let (Some(req_id), Some(action)) = (req_id, action) {
                                        let req_id = req_id.to_owned();
                                        let action = action.to_owned();
                                        // 接收新 rpc 前先非阻塞排空已完成结果并回收槽位，既保留公平 select! 不饿死事件流，又防假 429 与堆积。
                                        for _ in 0..64 {
                                            let Ok((done_id, done_seq, done_frame)) = rpc_rx.try_recv() else {
                                                break;
                                            };
                                            if !inflight_rpc
                                                .0
                                                .get(&done_id)
                                                .is_some_and(|(seq, _, _)| *seq == done_seq)
                                            {
                                                continue;
                                            }
                                            inflight_rpc.0.remove(&done_id);
                                            if !controller.device_active(&id).await {
                                                let _ = socket
                                                    .send(WebSocketMessage::Text(
                                                        r#"{"method":"remote/unauthorized"}"#.into(),
                                                    ))
                                                    .await;
                                                close("authorization_inactive", None);
                                                let _ = socket.close().await;
                                                break 'ws_loop;
                                            }
                                            if !controller.accepting_requests() {
                                                let _ = socket
                                                    .send(WebSocketMessage::Text(
                                                        r#"{"method":"remote/disconnected"}"#.into(),
                                                    ))
                                                    .await;
                                                close("server_stopped", None);
                                                let _ = socket.close().await;
                                                break 'ws_loop;
                                            }
                                            if socket
                                                .send(done_frame.into_ws_message())
                                                .await
                                                .is_err()
                                            {
                                                close("send_failed", None);
                                                break 'ws_loop;
                                            }
                                        }
                                        if !controller.device_active(&id).await {
                                            let reply = json!({
                                                "method": "remote/rpcResult",
                                                "id": req_id,
                                                "status": 401,
                                                "body": { "ok": false, "message": "访问授权已失效，请重新连接", "notSent": true }
                                            });
                                            let _ = socket
                                                .send(WebSocketMessage::Text(reply.to_string().into()))
                                                .await;
                                            let _ = socket
                                                .send(WebSocketMessage::Text(
                                                    r#"{"method":"remote/unauthorized"}"#.into(),
                                                ))
                                                .await;
                                            close("authorization_inactive", None);
                                            let _ = socket.close().await;
                                            break;
                                        }
                                        if !controller.accepting_requests() {
                                            let reply = json!({
                                                "method": "remote/rpcResult",
                                                "id": req_id,
                                                "status": 503,
                                                "body": { "ok": false, "message": "服务正在关闭，请稍后重试", "notSent": true }
                                            });
                                            if socket
                                                .send(WebSocketMessage::Text(reply.to_string().into()))
                                                .await
                                                .is_err()
                                            {
                                                close("send_failed", None);
                                                break;
                                            }
                                            continue;
                                        }
                                        if inflight_rpc.0.len() >= MAX_WS_INFLIGHT_RPCS
                                            || inflight_rpc.0.contains_key(&req_id)
                                        {
                                            let reply = json!({
                                                "method": "remote/rpcResult",
                                                "id": req_id,
                                                "status": 429,
                                                "body": { "ok": false, "message": "并发读取请求过多，请稍后重试", "notSent": true }
                                            });
                                            if socket
                                                .send(WebSocketMessage::Text(reply.to_string().into()))
                                                .await
                                                .is_err()
                                            {
                                                close("send_failed", None);
                                                break;
                                            }
                                            continue;
                                        }
                                        let payload = if frame["payload"].is_object() {
                                            frame["payload"].clone()
                                        } else {
                                            json!({})
                                        };
                                        next_rpc_seq = next_rpc_seq.wrapping_add(1);
                                        let seq = next_rpc_seq;
                                        let rpc_state = state.clone();
                                        let dev = device.clone();
                                        let tx = rpc_tx.clone();
                                        let task_id = req_id.clone();
                                        let cancelled = Arc::new(AtomicBool::new(false));
                                        let task_cancelled = cancelled.clone();
                                        let handle = tokio::spawn(async move {
                                            struct RpcSlotReleaseGuard {
                                                sent: bool,
                                                cancelled: Arc<AtomicBool>,
                                                task_id: String,
                                                seq: u64,
                                                tx: tokio::sync::mpsc::Sender<(
                                                    String,
                                                    u64,
                                                    WsOutboundFrame,
                                                )>,
                                            }
                                            impl Drop for RpcSlotReleaseGuard {
                                                fn drop(&mut self) {
                                                    if !self.sent
                                                        && !self.cancelled.load(Ordering::Acquire)
                                                    {
                                                        // 仅未主动取消的任务异常 panic/编码失败时补发 503 归还槽位，
                                                        // 严格保证活跃消息 <= MAX_WS_INFLIGHT_RPCS(32) < 通道容量(64)。
                                                        let fallback = json!({
                                                            "method": "remote/rpcResult",
                                                            "id": self.task_id,
                                                            "status": 503,
                                                            "body": { "ok": false, "message": "读取任务异常中断", "notSent": true }
                                                        })
                                                        .to_string();
                                                        let _ = self.tx.try_send((
                                                            self.task_id.clone(),
                                                            self.seq,
                                                            WsOutboundFrame::Text(fallback),
                                                        ));
                                                    }
                                                }
                                            }
                                            let mut slot_guard = RpcSlotReleaseGuard {
                                                sent: false,
                                                cancelled: task_cancelled,
                                                task_id: task_id.clone(),
                                                seq,
                                                tx: tx.clone(),
                                            };
                                            let reply = match execute_ws_rpc_value(
                                                rpc_state,
                                                dev,
                                                secondary_channel,
                                                action,
                                                payload,
                                            )
                                            .await
                                            {
                                                Ok((value, timing)) => json!({
                                                    "method": "remote/rpcResult",
                                                    "id": task_id,
                                                    "status": 200,
                                                    "body": value,
                                                    "serverTiming": timing
                                                }),
                                                Err(err) => {
                                                    let mut err_body = json!({
                                                        "ok": false,
                                                        "message": err.message
                                                    });
                                                    if err.outcome_unknown {
                                                        err_body["outcomeUnknown"] = json!(true);
                                                    } else {
                                                        err_body["notSent"] = json!(true);
                                                    }
                                                    json!({
                                                        "method": "remote/rpcResult",
                                                        "id": task_id,
                                                        "status": err.code,
                                                        "body": err_body
                                                    })
                                                }
                                            };
                                            let fallback_id = task_id.clone();
                                            // JSON 序列化与 fast gzip 放入 blocking 池避免阻塞 Tokio worker；
                                            // 压缩后超 1 MiB（或明文超 8 MiB / 未开启压缩超 256 KiB）回 413 引导前端改走 HTTP。
                                            let encoded = tokio::task::spawn_blocking(move || {
                                                encode_ws_rpc_frame(
                                                    &reply,
                                                    &fallback_id,
                                                    allow_binary_gzip,
                                                )
                                            })
                                            .await
                                            .ok()
                                            .flatten();
                                            if let Some(encoded) = encoded
                                                && !slot_guard.cancelled.load(Ordering::Acquire)
                                            {
                                                slot_guard.sent = true;
                                                let _ = tx.send((task_id, seq, encoded)).await;
                                            }
                                        })
                                        .abort_handle();
                                        inflight_rpc.0.insert(req_id, (seq, handle, cancelled));
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) => {
                        close("receive_failed", None);
                        break;
                    }
                    None => {
                        close("peer_eof", None);
                        break;
                    }
                }
                continue;
            }
            received = receiver.recv() => match received {
                Ok(event) => event,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    json!({"method":"remote/resync"})
                }
                Err(_) => {
                    close("event_channel_closed", None);
                    break;
                }
            },
            _ = &mut heartbeat => {
                heartbeat.as_mut().reset(
                    tokio::time::Instant::now() + Duration::from_secs(15)
                );
                json!({"method":"remote/heartbeat"})
            }
        };
        event = controller.event_for_device(&id, event).await;
        let authorized = controller.device_active(&id).await;
        let done = !authorized || !controller.accepting_requests();
        if !authorized {
            event = json!({"method":"remote/unauthorized"});
        } else if done {
            event = json!({"method":"remote/disconnected"});
        }
        let Ok(text) = serde_json::to_string(&event) else {
            close("serialization_failed", None);
            break;
        };
        let outbound = if allow_binary_gzip && text.len() >= WS_GZIP_THRESHOLD_BYTES {
            let text_for_fallback = text.clone();
            tokio::task::spawn_blocking(move || encode_ws_json_frame(text, true))
                .await
                .unwrap_or(WsOutboundFrame::Text(text_for_fallback))
        } else {
            WsOutboundFrame::Text(text)
        };
        if socket
            .send(outbound.into_ws_message())
            .await
            .is_err()
        {
            close("send_failed", None);
            break;
        }
        if done {
            close(
                if authorized {
                    "server_stopped"
                } else {
                    "authorization_inactive"
                },
                None,
            );
            let _ = socket.close().await;
            break;
        }
    }
}

pub(super) struct RegisteredRemoteImage {
    pub(super) id: String,
    pub(super) source: String,
    pub(super) mime: &'static str,
}

pub(super) fn register_remote_image(
    registry: &mut ImageRegistry,
    source: &str,
) -> Option<RegisteredRemoteImage> {
    if let Some((path, mime)) = eligible_image_path(source) {
        let id = registry.register(path);
        return Some(RegisteredRemoteImage {
            id,
            source: source.to_string(),
            mime,
        });
    }
    let image = decode_data_image(source, MAX_REMOTE_IMAGE_BYTES as usize).ok()?;
    let id = registry.register_inline(image.bytes, image.mime);
    Some(RegisteredRemoteImage {
        source: format!("inline:{id}"),
        id,
        mime: image.mime,
    })
}

pub(super) fn canonical_item_image_sources(item: &Value) -> Vec<String> {
    let mut sources = Vec::new();
    match item["type"].as_str() {
        Some("agentMessage") => {
            if let Some(text) = item["text"].as_str() {
                sources.extend(markdown_image_sources(text));
            }
        }
        Some("userMessage") => {
            for content in item["content"].as_array().into_iter().flatten() {
                match content["type"].as_str() {
                    Some("localImage") => {
                        if let Some(path) = content["path"].as_str() {
                            sources.push(path.to_string());
                        }
                    }
                    Some("image") => {
                        if let Some(url) = content["url"].as_str() {
                            sources.push(url.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        Some("imageView") => {
            if let Some(path) = item["path"].as_str() {
                sources.push(path.to_string());
            }
        }
        _ => {
            for image in claude_question_answer_images(item) {
                if let Some(url) = image["url"].as_str() {
                    sources.push(url.to_string());
                }
            }
        }
    }
    let mut seen = HashSet::new();
    sources.retain(|source| seen.insert(source.clone()));
    sources
}

/// 用户要求经远程会话发出的回复在正文中可见：Claude 提问回答里的截图由连接端读成 data URL，
/// 与用户消息图片一样登记为受鉴权的 /api/images 地址，避免每次读取历史都把原图内联发给手机。
pub(super) fn claude_question_answer_images(item: &Value) -> impl Iterator<Item = &Value> {
    let question = item["type"] == "dynamicToolCall"
        && item["source"] == "claude"
        && item["tool"] == "AskUserQuestion";
    item["questionAnswers"]
        .as_array()
        .filter(|_| question)
        .into_iter()
        .flatten()
        .flat_map(|reply| reply["images"].as_array().into_iter().flatten())
}

pub(super) fn canonical_queue_image_sources(message: &Value) -> Vec<String> {
    let mut sources = message
        .pointer("/context/imageAttachments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|image| image["src"].as_str().map(ToOwned::to_owned))
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    sources.retain(|source| seen.insert(source.clone()));
    sources
}

pub(super) fn replace_item_inline_image_sources(item: &mut Value, replacements: &HashMap<String, String>) {
    if claude_question_answer_images(item).next().is_some() {
        // 提问回答的截图与用户消息相同：data URL 换成 inline:<id>，网页按 remoteImages 取受鉴权地址。
        for reply in item["questionAnswers"].as_array_mut().into_iter().flatten() {
            for image in reply["images"].as_array_mut().into_iter().flatten() {
                if let Some(replacement) =
                    image["url"].as_str().and_then(|url| replacements.get(url))
                {
                    image["url"] = Value::String(replacement.clone());
                }
            }
        }
        return;
    }
    if item["type"] != "userMessage" {
        return;
    }
    for content in item["content"].as_array_mut().into_iter().flatten() {
        if content["type"] != "image" {
            continue;
        }
        let Some(source) = content["url"].as_str() else {
            continue;
        };
        if let Some(replacement) = replacements.get(source) {
            content["url"] = Value::String(replacement.clone());
        }
    }
}

pub(super) fn replace_queue_inline_image_sources(message: &mut Value, replacements: &HashMap<String, String>) {
    for image in message
        .pointer_mut("/context/imageAttachments")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        let Some(source) = image["src"].as_str() else {
            continue;
        };
        if let Some(replacement) = replacements.get(source) {
            image["src"] = Value::String(replacement.clone());
            image.as_object_mut().map(|object| {
                object.remove("localPath");
            });
        }
    }
}

pub(super) fn markdown_image_sources(text: &str) -> Vec<String> {
    markdown_attachment_sources(text, false)
}

pub(super) fn markdown_attachment_sources(text: &str, include_links: bool) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut sources = Vec::new();
    let mut index = 0;
    let mut line_start = true;
    let mut fence: Option<(u8, usize)> = None;
    let mut inline_code_ticks = 0;
    while index < bytes.len() {
        if line_start {
            let mut delimiter = index;
            while delimiter < bytes.len()
                && delimiter - index < 4
                && matches!(bytes[delimiter], b' ' | b'\t')
            {
                delimiter += 1;
            }
            if delimiter < bytes.len() && matches!(bytes[delimiter], b'`' | b'~') {
                let marker = bytes[delimiter];
                let run = marker_run(bytes, delimiter, marker);
                if run >= 3 {
                    match fence {
                        None => fence = Some((marker, run)),
                        Some((open_marker, open_run))
                            if open_marker == marker && run >= open_run =>
                        {
                            fence = None
                        }
                        _ => {}
                    }
                    index = delimiter + run;
                    line_start = false;
                    continue;
                }
            }
        }
        if bytes[index] == b'\n' {
            index += 1;
            line_start = true;
            continue;
        }
        if bytes[index] == b'\r' {
            index += 1;
            continue;
        }
        if fence.is_some() {
            index += 1;
            line_start = false;
            continue;
        }
        line_start = false;
        if bytes[index] == b'`' {
            let run = marker_run(bytes, index, b'`');
            if inline_code_ticks == 0 {
                inline_code_ticks = run;
            } else if inline_code_ticks == run {
                inline_code_ticks = 0;
            }
            index += run;
            continue;
        }
        if inline_code_ticks > 0 {
            index += 1;
            continue;
        }
        if bytes[index] == b'\\' {
            index = (index + 2).min(bytes.len());
            continue;
        }
        let open = if bytes[index] == b'!' && bytes.get(index + 1) == Some(&b'[') {
            index + 1
        } else if include_links && bytes[index] == b'[' {
            index
        } else {
            index += 1;
            continue;
        };
        let Some(alt_end) = matching_square_bracket(bytes, open) else {
            index = open + 1;
            continue;
        };
        if bytes.get(alt_end + 1) != Some(&b'(') {
            index = alt_end + 1;
            continue;
        }
        let Some((raw_source, end)) = markdown_destination(text, alt_end + 1) else {
            index = alt_end + 2;
            continue;
        };
        let source = unescape_markdown_destination(raw_source);
        if !source.is_empty() {
            sources.push(source);
        }
        index = end;
    }
    sources
}

pub(super) fn marker_run(bytes: &[u8], start: usize, marker: u8) -> usize {
    bytes[start..]
        .iter()
        .take_while(|byte| **byte == marker)
        .count()
}

pub(super) fn matching_square_bracket(bytes: &[u8], open: usize) -> Option<usize> {
    let mut depth = 1usize;
    let mut index = open + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index = (index + 2).min(bytes.len()),
            b'[' => {
                depth += 1;
                index += 1;
            }
            b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(index);
                }
                index += 1;
            }
            _ => index += 1,
        }
    }
    None
}

pub(super) fn markdown_destination(text: &str, open: usize) -> Option<(&str, usize)> {
    let bytes = text.as_bytes();
    let mut start = open + 1;
    while start < bytes.len() && bytes[start].is_ascii_whitespace() {
        start += 1;
    }
    if bytes.get(start) == Some(&b'<') {
        let mut index = start + 1;
        while index < bytes.len() {
            match bytes[index] {
                b'\\' => index = (index + 2).min(bytes.len()),
                b'>' => {
                    let source = &text[start + 1..index];
                    let end = matching_parenthesis_end(bytes, index + 1)?;
                    return Some((source, end));
                }
                b'\r' | b'\n' => return None,
                _ => index += 1,
            }
        }
        return None;
    }
    let mut depth = 1usize;
    let mut index = start;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index = (index + 2).min(bytes.len()),
            b'(' => {
                depth += 1;
                index += 1;
            }
            b')' => {
                depth -= 1;
                if depth == 0 {
                    let source = strip_markdown_title(text[start..index].trim());
                    return Some((source, index + 1));
                }
                index += 1;
            }
            b'\r' | b'\n' => return None,
            _ => index += 1,
        }
    }
    None
}

pub(super) fn matching_parenthesis_end(bytes: &[u8], mut index: usize) -> Option<usize> {
    let mut quote = None;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index = (index + 2).min(bytes.len()),
            b'\'' | b'"' if quote == Some(bytes[index]) => {
                quote = None;
                index += 1;
            }
            b'\'' | b'"' if quote.is_none() => {
                quote = Some(bytes[index]);
                index += 1;
            }
            b')' if quote.is_none() => return Some(index + 1),
            b'\r' | b'\n' => return None,
            _ => index += 1,
        }
    }
    None
}

pub(super) fn strip_markdown_title(value: &str) -> &str {
    for (index, byte) in value.bytes().enumerate().rev() {
        if !byte.is_ascii_whitespace() {
            continue;
        }
        let title = value[index..].trim();
        let quoted = title.len() >= 2
            && matches!(
                (title.as_bytes()[0], title.as_bytes()[title.len() - 1]),
                (b'"', b'"') | (b'\'', b'\'')
            );
        if quoted {
            return value[..index].trim_end();
        }
    }
    value
}

pub(super) fn unescape_markdown_destination(value: &str) -> String {
    let windows_backslash_path =
        value.as_bytes().get(1) == Some(&b':') && value.as_bytes().get(2) == Some(&b'\\');
    let mut result = String::with_capacity(value.len());
    let mut characters = value.chars().peekable();
    while let Some(character) = characters.next() {
        if character != '\\' || windows_backslash_path {
            result.push(character);
            continue;
        }
        let Some(next) = characters.peek().copied() else {
            result.push(character);
            break;
        };
        if next.is_ascii_punctuation() || next.is_ascii_whitespace() {
            result.push(characters.next().unwrap());
        } else {
            result.push(character);
        }
    }
    result
}

pub(super) fn eligible_image_path(source: &str) -> Option<(PathBuf, &'static str)> {
    let source = source.trim();
    if source.is_empty()
        || source.len() > 32_767
        || source.contains('\0')
        || source.contains("://")
        || source.to_ascii_lowercase().starts_with("file:")
        || source.starts_with(r"\\")
        || source.starts_with("//")
    {
        return None;
    }
    #[cfg(windows)]
    let source = match source.as_bytes() {
        [b'/', drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic() => &source[1..],
        _ => source,
    };
    let path = PathBuf::from(source);
    if !path.is_absolute() || !input_path_has_local_prefix(&path) {
        return None;
    }
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    };
    Some((path, mime))
}

#[cfg(windows)]
pub(super) fn input_path_has_local_prefix(path: &FsPath) -> bool {
    matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))
    )
}

#[cfg(not(windows))]
pub(super) fn input_path_has_local_prefix(path: &FsPath) -> bool {
    matches!(path.components().next(), Some(Component::RootDir))
}

pub(super) fn read_registered_image(image: &RegisteredImage) -> Result<LoadedImage, ApiError> {
    let RegisteredImageSource::Path(path) = &image.source else {
        let RegisteredImageSource::Inline { bytes, mime } = &image.source else {
            unreachable!();
        };
        return Ok(LoadedImage {
            bytes: bytes.to_vec(),
            mime,
        });
    };
    let path =
        std::fs::canonicalize(path).map_err(|_| ApiError::new(404, "图片文件不存在或无法读取"))?;
    if !canonical_path_is_local(&path) {
        return Err(ApiError::new(403, "图片不在本机固定磁盘"));
    }
    let metadata =
        std::fs::metadata(&path).map_err(|_| ApiError::new(404, "图片文件不存在或无法读取"))?;
    if !metadata.is_file() {
        return Err(ApiError::new(404, "图片文件不存在或无法读取"));
    }
    if metadata.len() > MAX_REMOTE_IMAGE_BYTES {
        return Err(ApiError::new(413, "图片文件过大"));
    }
    let file =
        std::fs::File::open(&path).map_err(|_| ApiError::new(404, "图片文件不存在或无法读取"))?;
    let mut bytes = Vec::with_capacity(metadata.len().min(MAX_REMOTE_IMAGE_BYTES) as usize);
    file.take(MAX_REMOTE_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ApiError::new(503, "无法读取本机图片"))?;
    if bytes.len() as u64 > MAX_REMOTE_IMAGE_BYTES {
        return Err(ApiError::new(413, "图片文件过大"));
    }
    validate_image_bytes(bytes, None, MAX_REMOTE_IMAGE_BYTES as usize)
}

pub(super) fn decode_data_image(source: &str, max_bytes: usize) -> Result<LoadedImage, ApiError> {
    let (header, encoded) = source
        .split_once(',')
        .ok_or_else(|| ApiError::new(400, "图片内容无效"))?;
    let declared_mime = match header.to_ascii_lowercase().as_str() {
        "data:image/png;base64" => "image/png",
        "data:image/jpeg;base64" => "image/jpeg",
        "data:image/webp;base64" => "image/webp",
        "data:image/gif;base64" => "image/gif",
        _ => return Err(ApiError::new(415, "仅支持 PNG、JPEG、WebP 和 GIF 图片")),
    };
    if encoded.len() > max_bytes.saturating_mul(4).div_ceil(3).saturating_add(4) {
        return Err(ApiError::new(413, "图片文件过大"));
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| ApiError::new(400, "图片 Base64 内容无效"))?;
    validate_image_bytes(bytes, Some(declared_mime), max_bytes)
}

pub(super) fn validate_image_bytes(
    bytes: Vec<u8>,
    declared_mime: Option<&str>,
    max_bytes: usize,
) -> Result<LoadedImage, ApiError> {
    if bytes.is_empty() {
        return Err(ApiError::new(400, "图片文件为空"));
    }
    if bytes.len() > max_bytes {
        return Err(ApiError::new(413, "图片文件过大"));
    }
    let format =
        image::guess_format(&bytes).map_err(|_| ApiError::new(415, "文件不是支持的图片格式"))?;
    let mime =
        image_format_mime(format).ok_or_else(|| ApiError::new(415, "文件不是支持的图片格式"))?;
    if declared_mime.is_some_and(|declared| declared != mime) {
        return Err(ApiError::new(400, "图片类型与实际内容不一致"));
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_REMOTE_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_REMOTE_IMAGE_DIMENSION);
    limits.max_alloc = Some(128 * 1024 * 1024);
    let mut reader = ImageReader::with_format(Cursor::new(&bytes), format);
    reader.limits(limits);
    let (width, height) = reader
        .into_dimensions()
        .map_err(|_| ApiError::new(415, "图片内容损坏或尺寸无效"))?;
    if width == 0
        || height == 0
        || width > MAX_REMOTE_IMAGE_DIMENSION
        || height > MAX_REMOTE_IMAGE_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_REMOTE_IMAGE_PIXELS
    {
        return Err(ApiError::new(413, "图片尺寸过大"));
    }
    Ok(LoadedImage { bytes, mime })
}

pub(super) fn image_format_mime(format: ImageFormat) -> Option<&'static str> {
    match format {
        ImageFormat::Png => Some("image/png"),
        ImageFormat::Jpeg => Some("image/jpeg"),
        ImageFormat::Gif => Some("image/gif"),
        ImageFormat::WebP => Some("image/webp"),
        _ => None,
    }
}

#[cfg(windows)]
pub(super) fn canonical_path_is_local(path: &FsPath) -> bool {
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows::core::PCWSTR;

    let drive = match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
            _ => return false,
        },
        _ => return false,
    };
    let root = [u16::from(drive), u16::from(b':'), u16::from(b'\\'), 0];
    unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) == 3 }
}

#[cfg(not(windows))]
pub(super) fn canonical_path_is_local(path: &FsPath) -> bool {
    matches!(path.components().next(), Some(Component::RootDir))
}

pub(super) fn native_result(value: Value) -> Result<Value, ApiError> {
    if value["ok"] == true {
        Ok(value)
    } else {
        Err(ApiError::new(
            value["code"].as_u64().unwrap_or(503) as u16,
            value["message"].as_str().unwrap_or("原生会话操作失败"),
        ))
    }
}

pub(super) fn device_name(headers: &HeaderMap, android_app: bool) -> &'static str {
    let agent = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    // 用户要求安卓 App、手机浏览器和电脑浏览器名称可辨识；标记仅用于名称，不能作为授权或合并依据。
    if android_app || agent.contains("ElvesAndroid/") {
        "Android App"
    } else if agent.contains("iPhone") {
        "iPhone 浏览器"
    } else if agent.contains("iPad") {
        "iPad 浏览器"
    } else if agent.contains("Android") {
        "Android 浏览器"
    } else if agent.contains("Windows") {
        "Windows 浏览器"
    } else if agent.contains("Macintosh") {
        "Mac 浏览器"
    } else {
        "网页设备"
    }
}

pub(super) fn zrok_target(settings: &RemoteAccessSettings) -> String {
    let host = if settings.bind_host.contains(':') {
        format!("[{}]", settings.bind_host)
    } else {
        settings.bind_host.clone()
    };
    format!("http://{host}:{}", settings.port)
}

pub fn access_addresses(settings: &RemoteAccessSettings) -> Vec<String> {
    let mut addresses = Vec::new();
    if settings.bind_host == "0.0.0.0" {
        addresses.extend(
            crate::lan_proxy::lan_ipv4_addresses()
                .iter()
                .map(|ip| format!("http://{ip}:{}", settings.port)),
        );
        addresses.push(format!("http://127.0.0.1:{}", settings.port));
    } else {
        let host = if settings.bind_host.contains(':') {
            format!("[{}]", settings.bind_host)
        } else {
            settings.bind_host.clone()
        };
        addresses.push(format!("http://{host}:{}", settings.port));
    }
    addresses
        .into_iter()
        .filter_map(|address| reqwest::Url::parse(&address).ok())
        .map(|url| url.origin().ascii_serialization())
        .collect()
}

pub(super) fn allowed_origins(settings: &RemoteAccessSettings) -> Vec<String> {
    let mut addresses = access_addresses(settings);
    if settings.bind_host == "127.0.0.1" || settings.bind_host == "0.0.0.0" {
        addresses.push(format!("http://localhost:{}", settings.port));
    }
    addresses
}

pub(super) fn origin_matches_host(origin: &str, host: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(origin) else {
        return false;
    };
    let serialized = url.origin().ascii_serialization();
    let Some((_, authority)) = serialized.split_once("://") else {
        return false;
    };
    authority.eq_ignore_ascii_case(host)
}

pub(super) fn read_json_or_default<T: serde::de::DeserializeOwned + Default>(
    path: &std::path::Path,
) -> anyhow::Result<T> {
    match std::fs::read(path) {
        // 用户要求（2026-11-29）报错写明是哪个文件，原先只说“远程访问授权文件损坏”无从排查。
        // 是否拒绝启动由调用方决定（访问密钥损坏时服务照常启动、远程登录全部拒绝），文案不能写死“已拒绝启动”。
        Ok(bytes) => serde_json::from_slice(&bytes).with_context(|| {
            format!(
                "状态文件 {} 损坏，未使用其中内容（原文件未改动）",
                path.display()
            )
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(error).with_context(|| format!("读取状态文件 {} 失败", path.display())),
    }
}

/// 远程设备清单。用户要求（2026-11-29）清单损坏时先另存原文件，再按空清单继续：
/// 原先静默当成空清单，下次保存设备就覆盖原文件，已配对设备的记录无法找回。
/// 远程设备需要重新配对；Elves 本机身份单独保存，不受影响。
pub(super) fn load_devices(path: &std::path::Path) -> Vec<Device> {
    let failure = match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(devices) => return devices,
            Err(error) => {
                let copy = crate::settings::quarantine_corrupt_file(path);
                json!({"error":error.to_string(),
                    "copy":copy.as_ref().ok().map(|copy| copy.display().to_string()),
                    "copyError":copy.err().map(|error| format!("{error:#}"))})
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => json!({"error":error.to_string()}),
    };
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "harness.remote_devices_unreadable",
        json!({"path":path.display().to_string(),"detail":failure}),
    );
    Vec::new()
}
