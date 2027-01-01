//! Harness HTTP / WebSocket / SSE 路由、认证边界、登录与静态资源服务。

use super::*;
use elves_core::{now_ms, sha256_hex};
use sha2::{Digest, Sha256};

pub(super) struct StaticWebAsset {
    pub(super) content_type: &'static str,
    pub(super) identity: &'static [u8],
    pub(super) precomputed_sha256: Option<&'static str>,
    pub(super) identity_etag: OnceLock<HeaderValue>,
    pub(super) gzip: OnceLock<CompressedWebAsset>,
}

pub(super) struct CompressedWebAsset {
    pub(super) bytes: Bytes,
    pub(super) etag: HeaderValue,
}

impl StaticWebAsset {
    pub(super) fn new(content_type: &'static str, identity: &'static [u8]) -> Self {
        Self::with_sha256(content_type, identity, None)
    }

    pub(super) fn with_sha256(
        content_type: &'static str,
        identity: &'static [u8],
        precomputed_sha256: Option<&'static str>,
    ) -> Self {
        Self {
            content_type,
            identity,
            precomputed_sha256,
            identity_etag: OnceLock::new(),
            gzip: OnceLock::new(),
        }
    }

    pub(super) fn digest_hex(&self) -> String {
        match self.precomputed_sha256 {
            Some(digest) => digest.to_owned(),
            None => elves_core::sha256_hex(self.identity),
        }
    }

    pub(super) fn is_ready(&self, gzip: bool) -> bool {
        if gzip {
            self.gzip.get().is_some()
        } else {
            self.precomputed_sha256.is_some() || self.identity_etag.get().is_some()
        }
    }

    pub(super) fn identity_etag(&self) -> &HeaderValue {
        self.identity_etag
            .get_or_init(|| match self.precomputed_sha256 {
                Some(digest) => HeaderValue::from_str(&format!("\"{digest}\""))
                    .expect("precomputed SHA-256 ETag should be valid"),
                None => strong_etag(self.identity),
            })
    }

    pub(super) fn compressed(&self) -> &CompressedWebAsset {
        self.gzip.get_or_init(|| {
            // 静态资源采用 fast 级 gzip：首次冷访问压缩速度提升 3–5 倍，体积差异极小。
            let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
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
        elves_assets::web_asset_entries()
            .iter()
            .map(|entry| {
                (
                    entry.path,
                    StaticWebAsset::with_sha256(
                        entry.content_type,
                        entry.bytes,
                        Some(entry.sha256),
                    ),
                )
            })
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
            sha256: asset.digest_hex(),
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

pub(super) fn apply_static_asset_headers(
    response: &mut Response,
    asset: &StaticWebAsset,
    gzip: bool,
) {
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

pub(super) async fn static_web_asset(
    State(state): State<WebState>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    // 已缓存的静态资源直接同步响应，避免 200+ 个资源命中内存后仍反复调度 spawn_blocking 线程池；
    // 仅在首次需要现算 gzip 或清单序列化时才切到阻塞线程池。
    let gzip = accepts_gzip(&headers);
    if uri.path() != "/app-resources.json"
        && let Some(asset) = web_assets().get(uri.path())
        && asset.is_ready(gzip)
    {
        return web_asset_response(asset, &headers, true);
    }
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

pub(super) fn web_asset_response(
    asset: &StaticWebAsset,
    headers: &HeaderMap,
    conditional: bool,
) -> Response {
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
            post(send_timing::report)
                .layer(DefaultBodyLimit::max(send_timing::MAX_CLIENT_BODY_BYTES)),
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
            post(crate::extension_store::http::endpoint::<mcp::McpEndpoint>)
                .layer(DefaultBodyLimit::max(512 * 1024)),
        )
        .route(
            "/api/settings/skills",
            post(crate::extension_store::http::endpoint::<skills::SkillsEndpoint>)
                .layer(DefaultBodyLimit::max(1024 * 1024)),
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
        .route("/api/workspace/paths-exist", post(workspace::paths_exist))
        .route(
            "/api/workspace/mention-search",
            post(workspace::mention_search),
        )
        .route(
            "/api/workspace/media/{id}",
            get(workspace::preview::media::content),
        )
        .route(
            "/api/workspace/media/{id}/poster",
            get(workspace::preview::media::poster),
        )
        .route(
            "/api/workspace/html-preview-session",
            post(workspace::html_preview::create_session),
        )
        .route(
            "/api/workspace/html-preview-session/{id}",
            axum::routing::delete(workspace::html_preview::delete_session),
        )
        .route(
            "/preview/{lease_id}/{*path}",
            get(workspace::html_preview::serve_asset),
        )
        .route("/api/workspace/open-browser", post(workspace::open_browser))
        .route("/api/workspace/open-in-targets", post(open_in::targets))
        .route("/api/workspace/open-in", post(open_in::open))
        .route(
            "/api/workspace/open-agy-onboarding",
            post(open_in::open_agy_onboarding),
        )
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

pub(super) async fn access_boundary(
    state: State<WebState>,
    mut request: Request,
    next: Next,
) -> Response {
    // 用户要求将手机恢复日志与电脑接收记录对应；仅观测带合法 diag 的连接路由，鉴权和返回保持原样。
    let mut diagnostic = ConnectionRequestDiagnostic::start_with_logger(
        request.method(),
        request.uri(),
        state.controller.diagnostic_logger(),
    );
    // 用户要求（2026-12-23）：拒绝响应（如 403 FRP 入口校验）补记脱敏请求头与连接上下文；
    // 须在 access_boundary_response 改写头之前采集快照，且仅在 status >= 400 时落盘。
    let request_snapshot = diagnostic
        .as_ref()
        .map(|_| request_diag::RequestDiagnosticSnapshot::capture(&request));
    if let Some(diagnostic) = &diagnostic {
        request.extensions_mut().insert(diagnostic.context.clone());
    }
    let response = access_boundary_response(state, request, next).await;
    if let Some(diagnostic) = &mut diagnostic {
        // 响应头已生成不代表手机已经收全；诊断不得把这一步写成客户端成功。
        let reason = response.extensions().get::<RejectReason>();
        let is_rejected = response.status().as_u16() >= 400;
        let frp_check = is_rejected
            .then(|| {
                response
                    .extensions()
                    .get::<request_diag::FrpBoundaryDiagnostic>()
            })
            .flatten();
        diagnostic.response_headers_ready(
            response.status(),
            reason.map(|reason| reason.0.as_str()),
            is_rejected.then_some(request_snapshot.as_ref()).flatten(),
            frp_check,
        );
    }
    response
}

#[derive(Clone)]
pub(super) struct ConnectionDiagnosticContext {
    pub(super) request_id: String,
    pub(super) path: &'static str,
    pub(super) logger: crate::diagnostic_log::DiagnosticLogger,
}

impl ConnectionDiagnosticContext {
    pub(super) fn from_request(
        method: &axum::http::Method,
        uri: &Uri,
        logger: crate::diagnostic_log::DiagnosticLogger,
    ) -> Option<Self> {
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
        if values.next().is_some() || !elves_core::is_ascii_token(request_id, 80, false, b"_-") {
            return None;
        }
        Some(Self {
            request_id: request_id.to_owned(),
            path,
            logger,
        })
    }

    pub(super) fn record(
        &self,
        phase: &'static str,
        started: Instant,
        status: Option<u16>,
        close: Option<(&'static str, Option<u16>, Option<&str>)>,
        reason: Option<&str>,
        request_snapshot: Option<&request_diag::RequestDiagnosticSnapshot>,
        frp_check: Option<&request_diag::FrpBoundaryDiagnostic>,
    ) {
        let mut detail = json!({
            "requestId": self.request_id,
            "path": self.path,
            "method": "GET",
            "phase": phase,
            "status": status,
            "durationMs": started.elapsed().as_millis() as u64
        });
        if let Some((reason, code, close_detail)) = close {
            detail["closeReason"] = json!(reason);
            detail["closeCode"] = json!(code);
            if let Some(close_detail) = close_detail {
                detail["closeDetail"] = json!(close_detail);
            }
        }
        // 记录服务端固定拒绝说明；拒绝响应（status >= 400）额外附带脱敏请求头与连接上下文，不含查询串参数值或凭证。
        if let Some(reason) = reason {
            detail["reason"] = json!(reason);
        }
        if let Some(snapshot) = request_snapshot {
            snapshot.apply_to_detail(&mut detail, frp_check);
        }
        let _ = self
            .logger
            .append("remote_access.connection_request", detail);
    }
}

pub(super) struct ConnectionRequestDiagnostic {
    pub(super) context: ConnectionDiagnosticContext,
    pub(super) started: Instant,
    pub(super) response_ready: bool,
}

impl ConnectionRequestDiagnostic {
    pub(super) fn start_with_logger(
        method: &axum::http::Method,
        uri: &Uri,
        logger: crate::diagnostic_log::DiagnosticLogger,
    ) -> Option<Self> {
        let context = ConnectionDiagnosticContext::from_request(method, uri, logger)?;
        let diagnostic = Self {
            context,
            started: Instant::now(),
            response_ready: false,
        };
        diagnostic
            .context
            .record("received", diagnostic.started, None, None, None, None, None);
        Some(diagnostic)
    }

    pub(super) fn response_headers_ready(
        &mut self,
        status: StatusCode,
        reason: Option<&str>,
        request_snapshot: Option<&request_diag::RequestDiagnosticSnapshot>,
        frp_check: Option<&request_diag::FrpBoundaryDiagnostic>,
    ) {
        self.response_ready = true;
        self.context.record(
            "response_headers_ready",
            self.started,
            Some(status.as_u16()),
            None,
            reason,
            request_snapshot,
            frp_check,
        );
    }
}

impl Drop for ConnectionRequestDiagnostic {
    fn drop(&mut self) {
        if !self.response_ready {
            self.context.record(
                "request_cancelled",
                self.started,
                None,
                None,
                None,
                None,
                None,
            );
        }
    }
}

pub(super) struct WebSocketConnectionDiagnostic {
    pub(super) context: ConnectionDiagnosticContext,
    pub(super) started: Instant,
    pub(super) close_reason: &'static str,
    pub(super) close_code: Option<u16>,
    pub(super) close_detail: Option<String>,
}

impl WebSocketConnectionDiagnostic {
    pub(super) fn start(context: ConnectionDiagnosticContext) -> Self {
        let diagnostic = Self {
            context,
            started: Instant::now(),
            close_reason: "task_cancelled",
            close_code: None,
            close_detail: None,
        };
        diagnostic.context.record(
            "websocket_opened",
            diagnostic.started,
            Some(101),
            None,
            None,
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
            Some((
                self.close_reason,
                self.close_code,
                self.close_detail.as_deref(),
            )),
            None,
            None,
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
    } else if path == "/api/desktop/remote-access"
        || path.starts_with("/api/desktop/remote-access/")
    {
        Some("远程会话管理仅可在 Elves 本机客户端使用")
    } else if path == "/api/settings/instance-api"
        || path.starts_with("/api/settings/instance-api/")
    {
        // 用户要求会话实例独立 API 设置仅限本机桌面端使用；在鉴权和正文解析前即返回 403 且禁止缓存。
        Some("会话实例 API 设置仅限 Elves 本机客户端使用")
    } else if path == "/api/workspace/html-preview-session"
        || path.starts_with("/api/workspace/html-preview-session/")
        || workspace::html_preview::is_preview_path(path)
    {
        // 用户要求（OPT-018）：标签页 HTML 预览隔离源仅限 Elves 本机客户端使用，不向远程网页/PWA 暴露。
        Some("HTML 预览仅可在 Elves 本机客户端使用")
    } else if path == "/api/workspace/open-browser"
        || path.starts_with("/api/workspace/open-browser/")
    {
        // 用户要求统一收口宿主机桌面进程启动边界（P0-4）：系统默认浏览器打开仅限 Elves 本机客户端使用。
        Some("宿主机浏览器打开仅可在 Elves 本机客户端使用")
    } else {
        None
    };
    // 用户要求远程不打开独立预览。按实际服务入口在路由、缓存复验和鉴权前拒绝，不影响普通文件及变更读取。
    if !state.desktop
        && let Some(message) = desktop_only_message
    {
        let mut response = ApiError::new(403, message).into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    }
    let static_web_asset = is_static_web_asset_path(request.uri().path());
    let host_owned = request_host(request.headers(), request.uri()).to_owned();
    let host = host_owned.as_str();
    // OPT-018 双 Host 硬隔离：
    // 1. 隔离预览 Host（elves-preview-<40hex>.localhost:<port>）仅放行只读 GET/HEAD /preview/{leaseId}/{*path}，
    //    并在路由与鉴权前硬拦截所有 /api/*、/、/ws 等路径，不覆盖预览响应的专用沙箱 CSP；
    // 2. 主 Host（127.0.0.1:<port>）禁止访问 /preview/*，杜绝同源嵌入混用主站 Origin 与 Cookie。
    if state.desktop
        && workspace::html_preview::parse_preview_host(host, state.settings.port).is_some()
    {
        if !workspace::html_preview::is_preview_path(path) {
            return workspace::html_preview::preview_error_response(ApiError::new(
                403,
                "隔离预览来源不允许访问工作区接口或页面",
            ));
        }
        if !matches!(
            *request.method(),
            axum::http::Method::GET | axum::http::Method::HEAD
        ) {
            return workspace::html_preview::preview_error_response(ApiError::new(
                405,
                "HTML 预览仅支持只读访问",
            ));
        }
        let expected_origin = format!("http://{host}");
        if let Some(origin_value) = request.headers().get(header::ORIGIN)
            && !origin_value
                .to_str()
                .is_ok_and(|value| value.eq_ignore_ascii_case(&expected_origin))
        {
            return workspace::html_preview::preview_error_response(ApiError::new(
                403,
                "HTML 预览拒绝跨来源请求",
            ));
        }
        if !request.headers().contains_key(header::HOST)
            && let Ok(host_value) = HeaderValue::from_str(host)
        {
            request.headers_mut().insert(header::HOST, host_value);
        }
        return next.run(request).await;
    }
    if workspace::html_preview::is_preview_path(path) {
        return workspace::html_preview::preview_error_response(ApiError::new(
            403,
            "HTML 预览只能通过独立隔离来源访问",
        ));
    }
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
    let active_frp = !state.desktop
        && state.controller.tunnel.primary().provider() == primary_route::Provider::Frp;
    let accepted_frp_ingress = state
        .controller
        .tunnel
        .primary()
        .permits_frp(frp_ingress.as_deref());
    if request.uri().path() == "/api/entry-check"
        || !active_host
        || (active_frp && !accepted_frp_ingress)
    {
        if let Some(response) =
            state
                .controller
                .tunnel
                .primary()
                .probe_response(host, frp_ingress.as_deref(), &request)
        {
            return response;
        }
    }
    // Only the verified FRP ingress may serve its configured public Host.
    if (frp_ingress.is_some() && !(active_host && accepted_frp_ingress))
        || (active_frp && active_host && !accepted_frp_ingress)
    {
        let frp_diag = request_diag::FrpBoundaryDiagnostic {
            active_frp,
            active_host,
            has_frp_ingress: frp_ingress.is_some(),
            accepted_frp_ingress,
        };
        let reason = "FRP 入口尚未生效或请求未经过已验证的入口";
        // 用户要求（2026-12-23）：无 diag 参数但命中 FRP 403 的请求同样限流落盘脱敏快照，避免后续排查盲区。
        if request
            .extensions()
            .get::<ConnectionDiagnosticContext>()
            .is_none()
        {
            let snapshot = request_diag::RequestDiagnosticSnapshot::capture(&request);
            let logger = state.controller.diagnostic_logger();
            request_diag::record_untracked_frp_rejection(&logger, &snapshot, &frp_diag, reason);
        }
        let mut response = ApiError::new(403, reason).into_response();
        response.extensions_mut().insert(frp_diag);
        return response;
    }
    let secondary_origins = if state.desktop {
        Vec::new()
    } else {
        state.controller.tunnel.channels().origins()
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
    let versioned_static_asset = is_static_web_asset_path(&path)
        && !matches!(
            path.as_str(),
            "/" | "/app-resources.json" | "/sw.js" | "/manifest.webmanifest"
        )
        && request.uri().query().is_some_and(|query| {
            let expected = web_resource_revision().to_string();
            query.split('&').any(|pair| {
                pair.strip_prefix("v=")
                    .is_some_and(|value| value == expected)
            })
        });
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
    let missing_origin = matches!(
        *request.method(),
        axum::http::Method::POST | axum::http::Method::DELETE
    ) && origin_header.is_none();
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
        HeaderValue::from_str(&state.controller.tunnel.channels().epoch).unwrap(),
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
        } else if versioned_static_asset {
            "public, max-age=31536000, immutable"
        } else if static_web_asset {
            "no-cache"
        } else {
            "no-store"
        }),
    );
    // 侧边会话与子智能体已迁移至同文档多实例 ConversationPane，不再需要 iframe 嵌入例外；全站页面与 API 严格禁止被嵌入。
    // 安全响应头统一引用 elves_assets::DEFAULT_SECURITY_HEADERS 单一真相源，与桌面原生缓存严格保持一致。
    // OPT-018：仅对本机桌面端主文档（`/` 与 `/file-preview.html`）追加本机隔离预览源的 `frame-src`，远程端保持零放宽。
    let desktop_html_document = state.desktop && matches!(path.as_str(), "/" | PREVIEW_WINDOW_PATH);
    for &(name, value) in elves_assets::DEFAULT_SECURITY_HEADERS {
        if name == "content-security-policy" {
            // 用户要求安卓浏览 HTML 保留内联样式和脚本；文件路由已设置隔离 CSP 时只能保留，
            // 不能覆盖或追加全局策略（多个 CSP 同时生效仍会禁止内联内容）。其他响应沿用严格默认值。
            headers
                .entry(header::CONTENT_SECURITY_POLICY)
                .or_insert_with(|| {
                    if desktop_html_document {
                        let policy =
                            elves_assets::desktop_html_preview_csp(value, state.settings.port);
                        HeaderValue::from_str(&policy)
                            .unwrap_or_else(|_| HeaderValue::from_static(value))
                    } else {
                        HeaderValue::from_static(value)
                    }
                });
        } else {
            headers.insert(
                axum::http::header::HeaderName::from_static(name),
                HeaderValue::from_static(value),
            );
        }
    }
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
    if !state.controller.tunnel.is_running() || !state.controller.auth.access_policy().enabled {
        return Err(ApiError::new(503, "远程会话网页已关闭"));
    }
    if !state.controller.accepting_requests() {
        return Err(ApiError::new(503, "远程访问服务已停止"));
    }
    state
        .controller
        .authorize(headers)
        .await
        .ok_or_else(|| ApiError::device_unauthorized("设备未授权或授权已过期"))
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
            Some(Value::String(id)) => Some(sha256_hex(
                &uuid::Uuid::parse_str(id)
                    .map_err(|_| ApiError::new(400, "客户端标识无效，请刷新页面后重试"))?
                    .to_string(),
            )),
            _ => return Err(ApiError::new(400, "客户端标识格式无效")),
        },
        android_app: payload["clientKind"] == "android-app",
    };
    let key = {
        let mut auth = state.controller.auth.lock_state().await;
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
        .auth
        .try_acquire_key_check_permit()
        .ok_or_else(|| ApiError::new(429, "连接验证繁忙，请稍后再试"))?;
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
    let mut auth = state.controller.auth.lock_state().await;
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

/// 在相同 `public_origin` 范围内按常量时间比对指定设备摘要字段，返回匹配设备索引。
pub(super) fn find_device_index_by_hash(
    devices: &[Device],
    public_origin: &Option<String>,
    digest: Option<&str>,
    select_hash: impl Fn(&Device) -> &str,
) -> Option<usize> {
    let digest = digest?;
    devices.iter().position(|device| {
        device.public_origin == *public_origin && constant_time_eq(select_hash(device), digest)
    })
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
    let mut auth = state.controller.auth.lock_state().await;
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
        .ok_or_else(|| ApiError::device_unauthorized("访问密钥刚被更换，请使用新密钥"))?;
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
            ApiError::device_unauthorized("访问密钥不正确")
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
    let cookie_token = cookie_value(&headers, COOKIE_NAME).filter(|value| value.len() <= 256);
    let cookie_hash = cookie_token.map(sha256_hex);
    let cookie_index = find_device_index_by_hash(
        &auth.devices,
        &public_origin,
        cookie_hash.as_deref(),
        |device| &device.token_hash,
    );
    // 用户要求旧客户端凭有效 Cookie 迁移时保留设备 ID、草稿和队列；丢失 Cookie 后仍须验证密钥才可复用有效客户端。
    // 仅新授权检查既有 32 条上限；过期、换密钥和已撤销记录不参与匹配，不能恢复其旧 ID 或凭据。
    let existing = cookie_index.or_else(|| {
        find_device_index_by_hash(
            &auth.devices,
            &public_origin,
            client.id_hash.as_deref(),
            |device| &device.client_id_hash,
        )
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
            token_hash: sha256_hex(&token),
            created_at_ms: now_ms(),
            expires_at_ms,
            last_seen_at_ms: now_ms(),
            key_id: key.id.clone(),
            public_origin,
            client_id_hash: String::new(),
        });
    device.token_hash = sha256_hex(&token);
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
        state.controller.auth.access_policy()
    };
    let diagnostics_request = state
        .controller
        .tunnel
        .diagnostics()
        .pending_for(&device.id)
        .await;
    let service_connected = state.controller.engines.is_harness_connected();
    // `/api/session.capabilities` 用于前后端协议特性协商（区分旧版服务端），必须按当前 Harness 服务真实具备的原生写入能力声明，
    // 不能耦合 Codex `app-server` 瞬时在线态（`service_connected` 已独立下发），否则在无 Codex（仅 Claude / Antigravity）
    // 或 Codex 冷启动窗口期会把图片发送、流式原图暂存、目标模式、无项目新建与队列取回锚点误判为“旧版服务不支持”。
    let shared_settings = state
        .controller
        .engines
        .shared_settings()
        .snapshot()
        .await?;
    let (codex_installed, claude_instance_id, claude_wsl_distribution) =
        state.controller.session_bootstrap_instance_hints().await;
    let mut response = json!({"ok":true,"device":device.public(),
        "sharedSettings":shared_settings,
        "serviceConnected":service_connected,
        // 用户要求服务模式自带 rg 并可诊断实际来源；状态仅向已授权会话返回，不修改用户 PATH。
        "toolRuntime":crate::tool_runtime::current().diagnostic_value(),
        "readOnly":policy.read_only,"allowApprovals":policy.allow_approvals && service_connected,
        "claudeAllowApprovals":policy.allow_approvals,
        "claudeWslDistribution":claude_wsl_distribution,
        "claudeInstanceId":claude_instance_id,
        "diagnosticsRequest":diagnostics_request,
        "capabilities":{"imageInput":true,"localFileInput":true,"queuedImageRemoval":true,
        "queuedImageEditing":true,"queueEditRecovery":true,
        "queueSendRecovery":true,"projectlessCreation":true,
        "promptOptimization":true,"promptOptimizationSettings":true,"messageEditModelSettings":true,
        "fastMode":true,
        "sessionPermissions":true,"instancePermissions":true,"codexSessionDefaults":true,"sharedSettings":true,"conversationNaming":true,
        "serviceFastMode":true,
        "goalComposer":true,"compactionQueueSend":true,
        "sendText":true,
        "sideThreads":true,"serviceSideThreads":true,"subagents":true,"serviceSubagents":true,
        // 用户要求仅本机开放宿主机应用启动；远程 PC、手机与 Android 不声明此能力。
        "sessionMetrics":true,"workspaceOpenIn":open_in::available(&state, &device),
        "claudeSessions":true,"claudeProjectTrust":true,"claudeSubscriptionUsage":true}});
    response["codexInstalled"] = json!(codex_installed);
    response["capabilities"]["queuedDraftEditing"] = json!(true);
    response["capabilities"]["conversationNamingMessages"] = json!(true);
    // 老页面的 Claude/AGY 删除确认只承诺移出列表，必须经新版永久删除确认才能改变原生历史。
    response["capabilities"]["nativePermanentDeletion"] = json!(true);
    response["antigravityAllowApprovals"] = json!(policy.allow_approvals);
    response["capabilities"]["antigravitySessions"] = json!(true);
    response["capabilities"]["workspaceFilePreview"] = json!(true);
    // 用户要求（OPT-018）：仅 Elves 本机桌面端开放独立隔离源标签页 HTML 预览，远程网页/PWA 不声明此能力。
    response["capabilities"]["workspaceHtmlPreview"] =
        json!(state.desktop && device.key_id == desktop::DEVICE_KEY_ID);
    // 用户要求（UI-005）：显式声明文件右键菜单真实能力探测接口，兼容连接旧后端时前端回退本地静态规则。
    response["capabilities"]["workspaceFileCapabilities"] = json!(true);
    // 用户选择方案 2：显式声明正文隐式文件引用批量存在性校验接口，兼容连接旧后端时前端回退静态规则。
    response["capabilities"]["workspacePathsExist"] = json!(true);
    response["capabilities"]["workspaceChangesLive"] = json!(true);
    response["capabilities"]["workspaceFilesLive"] = json!(true);
    // 用户要求 Antigravity 右下角 5h/7d 自动监控，数据经所属实例后台官方 TUI 的 /usage 与 statusLine 获取。
    response["capabilities"]["antigravityUsage"] = json!(true);
    response["capabilities"]["desktopCodexImageInput"] =
        json!(state.desktop && device.key_id == desktop::DEVICE_KEY_ID);
    // 用户要求全端全实例统一暂存附件架构：显式声明统一暂存上传与编辑区视频预览能力，兼容连接旧后端的降级路径。
    response["capabilities"]["unifiedStagedInputs"] = json!(true);
    response["capabilities"]["stagedVideoPreview"] = json!(true);
    // 用户要求（2026-12-09）：排队消息取回直接作为普通草稿，支持 removeQueued(returnDraft: true) 原子取出并重暂存附件。
    response["capabilities"]["queuedWithdrawDraft"] = json!(true);
    // 用户要求（2026-12-10）：排队消息取回为普通草稿时记录原队列位置锚点，重新发送若进入队列则插回对应锚点位置。
    response["capabilities"]["queueInsertAnchor"] = json!(true);
    response["capabilities"]["sideIdleRelease"] = json!(true);
    // 用户要求各端都提供“关闭其他占用”，不再区分设备；仍声明为能力，是为了让内置旧网页包（如 Android 先于服务端升级）
    // 连到不认识该动作的旧后台时不显示按钮。单独赋值：上面的 json! 已接近宏递归上限，再加一项无法编译。
    response["capabilities"]["releaseExternalHolders"] = json!(true);
    // 用户确认方案 1（2026-12-10）：仅支持本机桌面终端启动能力的桌面端（Windows / macOS，经 open_in::available 校验本机设备且桌面运行时已就绪）
    // 声明 Antigravity 一键打开引导终端能力；远程 PC、手机网页、PWA、Linux 与 Android 保持屏蔽并改为展示引导命令与复制按钮。
    response["capabilities"]["agyOnboardingTerminal"] = json!(open_in::available(&state, &device));
    // 用户要求仅在支持原生空输入续跑的 Codex 实例显示重试按钮；显式声明能力供前端按实例判断。
    response["capabilities"]["codexTurnRetry"] = json!(true);
    // 新网页只对支持独立压缩条目事件的服务短暂等待；连接旧服务仍立即读取权威历史。
    response["capabilities"]["compactionItemEvents"] = json!(true);
    // 用户要求缩短首条消息的等待：输入框开始输入时提前预热对应运行宿主/CLI（跨后端统一架构）。
    // 保留 `warmSession` 兼容旧前端/旧后台，新增 `warmSessionUnified` 声明已支持三后端已有会话与新建目标统一预热。
    response["capabilities"]["warmSession"] = json!(true);
    response["capabilities"]["warmSessionUnified"] = json!(true);
    // OPT-011：显式声明多源内容引用与工作区原位路径引用能力（零标签纯净 Markdown + 旁路索引），便于前后端版本协商。
    response["capabilities"]["quotedReferences"] = json!(true);
    // 用户选择方案 A：显式声明行内 `@` 工作区文件/目录模糊检索能力，兼容连接旧后端时前端不触发补全请求。
    response["capabilities"]["workspaceMentionSearch"] = json!(true);
    // 定时发送同样声明为能力：内置旧网页包不会出现，新网页包连旧后台时也不显示入口、不读取定时消息。
    response["capabilities"]["scheduledMessages"] = json!(true);
    response["capabilities"]["scheduledMessageEditing"] = json!(true);
    response["capabilities"]["scheduledMessageWithdrawal"] = json!(true);
    // 用户要求定时发送可与上下文压缩结合（编辑区渲染「压缩」标签，到期进入定时逻辑触发压缩）。
    response["capabilities"]["scheduledCompaction"] = json!(true);
    // 用户拍板（OPT-003 + OPT-010）：向前端宣告服务端支持会话发送方式（sendMode）与发送快捷键共享设置，
    // 新前端连接旧后台时可据此禁用「发送当前」并明示升级提示。
    response["capabilities"]["sessionSendMode"] = json!(true);
    response["capabilities"]["sendShortcut"] = json!(true);
    // 显式声明服务端支持未达请求作废墓碑（POST /api/action/abandonReceipt），兼容连接旧后台时前端保持 5 秒只读轮询回退。
    response["capabilities"]["receiptAbandonment"] = json!(true);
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
        json!(crate::extension_store::http::desktop_management_allowed(
            &state,
            &device,
            !state.desktop && policy.read_only
        ));
    // 用户要求「设置 → 扩展 → Skills」采用与 MCP 相同的跨实例统一管理矩阵设计：
    // 本机端开放完整新建/编辑/导入/目录详情查看/删除（desktopSkillsManagement），远程端脱敏展示并切换已纳管开关。
    response["capabilities"]["unifiedSkills"] = json!(true);
    response["capabilities"]["desktopSkillsManagement"] =
        json!(crate::extension_store::http::desktop_management_allowed(
            &state,
            &device,
            !state.desktop && policy.read_only
        ));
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
                | "includeIgnored"
                | "allRepositories"
                | "repository"
                | "live"
                | "fresh"
        )
    }) {
        return Err(ApiError::new(400, "只能通过会话或项目标识读取变更"));
    }
    if let Some(revision) = object.get("ifRevision")
        && !revision
            .as_str()
            .is_some_and(|value| elves_core::is_hex_len(value, 64, true))
    {
        return Err(ApiError::new(400, "变更缓存版本无效"));
    }
    match (object.get("threadId"), object.get("projectId")) {
        (Some(value), None) => notification_thread_id(value)
            .map(|id| json!({"threadId": id}))
            .ok_or_else(|| ApiError::new(400, "会话 ID 无效")),
        (None, Some(value)) => notification_thread_id(value)
            .map(|id| json!({"projectId": id}))
            .ok_or_else(|| ApiError::new(400, "项目 ID 无效")),
        _ => Err(ApiError::new(400, "请指定一个会话或本机项目")),
    }
}

pub(super) async fn workspace_context_with_policy(
    state: &WebState,
    payload: &Value,
    authorization: &HarnessAuthorization,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<PathBuf, ApiError> {
    workspace_file_context_with_policy(state, payload, authorization, wake_policy)
        .await
        .map(|(cwd, _)| cwd)
}

pub(super) async fn workspace_file_context(
    state: &WebState,
    payload: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(PathBuf, Value), ApiError> {
    workspace_file_context_with_policy(
        state,
        payload,
        authorization,
        crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
        ),
    )
    .await
}

pub(super) async fn workspace_file_context_with_policy(
    state: &WebState,
    payload: &Value,
    authorization: &HarnessAuthorization,
    wake_policy: crate::wsl_gateway::WakePolicy,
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
    // OPT-046（1-c1 / MUST-3）：在任何 9P std::fs::canonicalize 之前按 wake_policy 门控 WSL UNC 路径：
    // - RequireRunning 遇停机 WSL 时跳过 canonicalize（0 次 9P 访问），原样返回路径交上层返回结构化 wslStopped 降级；
    // - AllowWake 则先记账 wake_count 并刷新前台活跃时钟，再正常规范化路径。
    if crate::wsl_gateway::guard_wsl_unc_path(&path, wake_policy)
        .await
        .is_err()
    {
        authorization.check().await.map_err(authorization_error)?;
        return Ok((path, result));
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
            | "backgroundTasks"
            | "backgroundTaskRecords"
            | "backgroundTaskDetail"
            | "harnessDiagnostics"
            | "scheduledMessages"
            | "scheduledMessage"
            | "turnIndex"
            | "turnsAround"
            | "hydrateOutput"
    ) {
        return Err(ApiError::new(404, "不支持的读取操作"));
    }
    if action == "harnessDiagnostics" && !desktop {
        return Err(ApiError::new(
            403,
            "Harness 诊断仅可在 Elves 独立客户端使用",
        ));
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
    if matches!(
        action.as_str(),
        "backgroundTasks" | "backgroundTaskRecords" | "backgroundTaskDetail"
    ) {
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
    let authorization = controller.authorization_with_channel(device, None, desktop);
    let mut value = match action.as_str() {
        "scheduledMessage" => {
            controller
                .engines
                .scheduled_messages()
                .draft_snapshot(&payload, &authorization)
                .await?
        }
        "scheduledMessages" => {
            let thread_id = notification_thread_id(&payload["threadId"]).unwrap();
            controller
                .engines
                .scheduled_messages()
                .snapshot(thread_id)
                .await?
        }
        "turnIndex" => controller.read_turn_index(&payload, &authorization).await?,
        "turnsAround" => {
            controller
                .read_turns_around(&payload, &authorization)
                .await?
        }
        "hydrateOutput" => {
            controller
                .read_hydrate_output(&payload, &authorization)
                .await?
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
                if error.status_code() == 410
                    || crate::codex::is_missing_or_unloaded_thread_message(&error.message)
                {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.side_thread_expiration_detected",
                        json!({
                            "action": action,
                            "threadId": payload.get("threadId").and_then(Value::as_str),
                            "code": error.status_code(),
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
        "history" | "turnsAround" | "thread" | "queue" | "queueEdit" | "sendState"
    );
    if needs_images {
        let controller_clone = controller.clone();
        let action_clone = action.clone();
        let history_thread_id = payload["threadId"].as_str().map(str::to_owned);
        // 将历史/窗口轮次的图片/内联文件元信息探测（含 symlink_metadata 与图片解码）及引用旁路按需加载放入 blocking 池，
        // 避免在 Tokio async worker 线程上执行同步文件 I/O 阻塞其他并发切换请求。
        value = tokio::task::spawn_blocking(move || {
            if let Some(tid) = history_thread_id.as_deref().filter(|s| !s.is_empty()) {
                controller_clone
                    .engines
                    .quote_refs()
                    .ensure_thread_loaded(tid);
            }
            if action_clone == "history" || action_clone == "turnsAround" {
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
    #[cfg(feature = "debug-edition")]
    {
        let wsl_distro = crate::debug_flight_recorder::extract_read_thread_id(&payload, &value)
            .and_then(|tid| controller.thread_wsl_distribution(Some(tid)));
        crate::debug_flight_recorder::record_read_exchange(
            &controller.state_dir,
            &action,
            &payload,
            &value,
            exec_ms + post_ms,
            wsl_distro.as_deref(),
        );
    }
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

pub(super) async fn action(
    State(state): State<WebState>,
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    // 用户要求增加日志便于排查“新建会话/发送点击无效果”：
    // 提前采集纯元数据摘要，若在进入 execute_with_timing 前被鉴权或参数校验拒绝则写入 send_timing.http_rejected，严禁记录正文或凭据。
    let track_reject = crate::send_timing::is_submit_diagnostic_action(&action);
    let reject_meta =
        track_reject.then(|| crate::send_timing::HttpActionMeta::from_payload(&payload));
    let idempotency_key = track_reject
        .then(|| {
            headers
                .get("idempotency-key")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        })
        .flatten();
    let mut authed_device_id: Option<String> = None;
    let mut entered_execution = false;
    let logger = state.controller.diagnostic_logger();
    let desktop_channel = state.desktop;
    let result = action_inner(
        state,
        action.clone(),
        headers,
        payload,
        &mut authed_device_id,
        &mut entered_execution,
    )
    .await;
    if !entered_execution && let (Err(err), Some(meta)) = (&result, reject_meta.as_ref()) {
        crate::send_timing::log_http_action_rejected(
            &logger,
            &action,
            err,
            meta,
            authed_device_id.as_deref(),
            idempotency_key.as_deref(),
            desktop_channel,
        );
    }
    result
}

async fn action_inner(
    state: WebState,
    action: String,
    headers: HeaderMap,
    mut payload: Value,
    authed_device_id: &mut Option<String>,
    entered_execution: &mut bool,
) -> Result<Json<Value>, ApiError> {
    let http_started_at = Instant::now();
    let device = authorized(&state, &headers).await?;
    *authed_device_id = Some(device.id.clone());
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
            | "markUnread"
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
            | "persistSideThread"
            | "pinProject"
            | "removeProject"
            | "pinThread"
            | "deleteThread"
            | "releaseExternalHolders"
            | "warmSession"
            | "sort"
            | "rename"
            | "nameConversation"
            | "approve"
            | "answer"
            | "createScheduledMessage"
            | "cancelScheduledMessage"
            | "updateScheduledMessage"
            | "withdrawScheduledMessage"
            | "abandonReceipt"
    ) {
        return Err(ApiError::new(404, "不支持的会话操作"));
    }
    if action == "stopBackgroundTask" {
        validate_background_task(&action, &payload)?;
    }
    if action == "warmSession" {
        crate::session_warm::validate_warm_session_payload(&payload)?;
    }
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
    if matches!(
        action.as_str(),
        "createSideThread" | "closeSideThread" | "persistSideThread"
    ) {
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
    validate_queue_insert_anchor_payload(&action, &payload)?;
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
    // 用户要求定时发送结合压缩时支持纯定时压缩（无附加提问文本），到期直接触发会话压缩。
    let has_scheduled_compact = action == "createScheduledMessage" && payload["compact"] == true;
    if matches!(
        action.as_str(),
        "send" | "create" | "editMessage" | "createScheduledMessage"
    ) && payload["prompt"].as_str().is_none_or(|text| {
        text.len() > 128 * 1024
            || (text.trim().is_empty()
                && !has_input_images
                && !has_input_quotes
                && !has_scheduled_compact)
    }) {
        return Err(ApiError::new(400, "消息不能为空或超过 128 KiB"));
    }
    if matches!(
        action.as_str(),
        "send" | "create" | "createScheduledMessage"
    ) && payload["goalMode"] != true
    {
        validate_skills_selection(
            payload.get("skills"),
            false,
            "Skill 选择无效，最多选择 16 项",
        )?;
        validate_input_images(&payload)?;
    } else if action == "editMessage" {
        validate_skills_selection(
            payload.get("skills"),
            false,
            "Skill 选择无效，最多选择 16 项",
        )?;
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
    if action == "abandonReceipt" {
        let target_request_id = payload
            .as_object()
            .filter(|object| object.len() == 1)
            .and_then(|object| object.get("targetRequestId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.len() <= 100)
            .ok_or_else(|| ApiError::new(400, "作废回执只接受有效的 targetRequestId"))?
            .to_owned();
        *entered_execution = true;
        return state
            .controller
            .abandon_unadmitted_receipt(device, id, target_request_id)
            .await
            .map(Json);
    }
    if action == "optimizePrompt" {
        validate_prompt_optimization_payload(&payload)?;
        payload["requestId"] = json!(prompt_optimization_request_id(&device.id, &id)?);
    } else if action == "cancelPromptOptimize" {
        payload = json!({"requestId": prompt_optimization_request_id(&device.id, payload["requestId"].as_str().unwrap_or(""))?});
    }
    *entered_execution = true;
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
    let receipt = state
        .controller
        .auth
        .lookup_receipt(&format!("{}:{id}", device.id))
        .await
        .ok_or_else(|| ApiError::new(404, "未找到此请求回执"))?;
    let value = receipt_value(&receipt);
    let value = state
        .controller
        .recover_delete_receipt(&receipt, value)
        .await;
    state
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
        && let Some((owner_hash, batch, index)) =
            input_files::any_staged_file_identity(&state.controller.state_dir, path)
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
                .workspace
                .acquire_image_preview_slot()
                .await?,
        )
    } else {
        None
    };
    let media_policy =
        workspace::path_security::PathAccessPolicy::for_media_request(&state, &device).await;
    let controller = state.controller.clone();
    let image = tokio::task::spawn_blocking(move || {
        // 请求被取消后，阻塞解码仍可能运行；许可必须由实际工作持有到结束。
        let _permit = permit;
        let source = read_registered_image_with_policy(&image, &media_policy)?;
        if !thumbnail {
            return Ok(source);
        }
        let key: [u8; 32] = Sha256::digest(&source.bytes).into();
        if let Some(cached) = controller.workspace.lookup_image_preview(&key) {
            return Ok(cached.unwrap_or(source));
        }
        let preview = image_preview::thumbnail(&source);
        controller
            .workspace
            .store_image_preview(key, preview.clone());
        Ok::<_, ApiError>(preview.unwrap_or(source))
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取本机图片"))??;
    state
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

pub(super) fn native_result(value: Value) -> Result<Value, ApiError> {
    if value["ok"] == true {
        Ok(value)
    } else {
        let message = value["message"].as_str().unwrap_or("原生会话操作失败");
        let code = value["code"].as_u64().unwrap_or(503) as u16;
        if value["backendAuthRequired"] == true || code == super::BACKEND_AUTH_REQUIRED_STATUS {
            Err(ApiError::backend_auth_required(message))
        } else {
            Err(ApiError::new(code, message))
        }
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

mod events_stream;
mod media;
mod request_diag;
mod validation;
pub(crate) use events_stream::*;
pub(crate) use media::*;
pub(crate) use validation::*;
