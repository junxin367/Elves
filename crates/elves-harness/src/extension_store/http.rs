//! 跨实例扩展矩阵（MCP 与 Skills 共用）的 HTTP 端点调度、错误响应、修订号校验与同步回执辅助。
use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::{
    EXTENSION_SNAPSHOT_FRESH_TTL, ExtensionStoreCoordinator, PatchableLiveState, sorted_sidebar_key,
};
use crate::{ApiError, Device, RejectReason, WebState, authorized};

pub(crate) struct ExtensionRequestCtx {
    pub state: WebState,
    pub device: Device,
    pub is_desktop: bool,
    pub read_only: bool,
}

/// 跨实例扩展矩阵（MCP 与 Skills 共用）的统一错误类型：
/// 包装 `ApiError` 并携带扩展标准 `error_code`（`revisionConflict` / `outcomeUnknown`）与 `conflict_instance_id`。
#[derive(Debug, Clone)]
pub(crate) struct ExtensionError {
    api: ApiError,
    pub error_code: Option<&'static str>,
    pub conflict_instance_id: Option<String>,
}

impl std::ops::Deref for ExtensionError {
    type Target = ApiError;

    fn deref(&self) -> &Self::Target {
        &self.api
    }
}

impl ExtensionError {
    pub(crate) fn new(code: u16, message: impl Into<String>) -> Self {
        Self {
            api: ApiError::new(code, message),
            error_code: None,
            conflict_instance_id: None,
        }
    }

    pub(crate) fn revision_conflict(
        instance_id: Option<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            api: ApiError::new(409, message),
            error_code: Some("revisionConflict"),
            conflict_instance_id: instance_id,
        }
    }

    pub(crate) fn outcome_unknown(message: impl Into<String>) -> Self {
        Self {
            api: ApiError::new(503, message).with_outcome_unknown(true),
            error_code: Some("outcomeUnknown"),
            conflict_instance_id: None,
        }
    }

    pub(crate) fn into_api_error(self) -> ApiError {
        self.api
    }
}

impl ExtensionErrorMeta for ExtensionError {
    fn is_cache_invalidating(&self) -> bool {
        self.error_code == Some("revisionConflict") || self.outcome_unknown
    }

    fn revision_conflict_err(instance_id: String, message: String) -> Self {
        Self::revision_conflict(Some(instance_id), message)
    }
}

impl IntoResponse for ExtensionError {
    fn into_response(self) -> Response {
        let error_code = self.error_code;
        let conflict_instance_id = self.conflict_instance_id.clone();
        extension_error_response(self.into_api_error(), error_code, conflict_instance_id)
    }
}

impl From<ApiError> for ExtensionError {
    fn from(error: ApiError) -> Self {
        let error_code = api_error_code(&error);
        Self {
            api: error,
            error_code,
            conflict_instance_id: None,
        }
    }
}

/// 将 `ApiError` 映射为扩展矩阵标准 `errorCode`（R24-Q4：409 映射 `revisionConflict`，`outcome_unknown` 映射 `outcomeUnknown`）。
pub(crate) fn api_error_code(error: &ApiError) -> Option<&'static str> {
    if error.status_code() == 409 {
        Some("revisionConflict")
    } else if error.outcome_unknown {
        Some("outcomeUnknown")
    } else {
        None
    }
}

/// 统一序列化扩展管理接口错误响应（含 `no-store`、`errorCode`、`conflictInstanceId` 与 `RejectReason`）。
pub(crate) fn extension_error_response(
    api: ApiError,
    error_code: Option<&'static str>,
    conflict_instance_id: Option<String>,
) -> Response {
    let status = api.status_code();
    let mut payload = api.error_payload(false);
    if let Some(code) = error_code {
        payload["errorCode"] = json!(code);
    }
    if let Some(instance_id) = conflict_instance_id {
        payload["conflictInstanceId"] = json!(instance_id);
    }
    let mut response = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST),
        [(header::CACHE_CONTROL, "no-store")],
        Json(payload),
    )
        .into_response();
    response.extensions_mut().insert(RejectReason(api.message));
    response
}

pub(crate) fn no_store(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

pub(crate) fn desktop_management_allowed(
    state: &WebState,
    device: &Device,
    read_only: bool,
) -> bool {
    state.desktop && device.key_id == crate::desktop::DEVICE_KEY_ID && !read_only
}

pub(crate) async fn enabled_sidebar_ids(state: &WebState) -> Option<HashSet<String>> {
    let snapshot = state
        .controller
        .engines
        .shared_settings()
        .snapshot()
        .await
        .ok()?;
    let instances = snapshot["settings"]["sessionInstances"].as_object()?;
    Some(
        instances
            .iter()
            .filter_map(|(id, enabled)| (enabled.as_bool() == Some(true)).then_some(id.clone()))
            .collect(),
    )
}

pub(crate) fn require_registry_revision<'a>(
    payload: &'a Value,
    missing_message: &'static str,
) -> Result<&'a str, ApiError> {
    payload["expectedRegistryRevision"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::new(400, missing_message))
}

pub(crate) fn parse_expected_instance_revisions(payload: &Value) -> BTreeMap<String, String> {
    payload
        .get("expectedInstanceRevisions")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn offline_skip_item(instance_id: &str, label: &str, error: Option<&str>) -> Value {
    json!({
        "instanceId": instance_id,
        "label": label,
        "reason": error.unwrap_or("实例当前离线"),
    })
}

pub(crate) fn failed_instance_item(instance_id: String, label: String, message: String) -> Value {
    json!({
        "instanceId": instance_id,
        "label": label,
        "message": message,
    })
}

pub(crate) fn check_instance_revision_conflict<E: ExtensionErrorMeta>(
    instance_id: &str,
    label: &str,
    current_revision: &str,
    expected_instance_revs: &BTreeMap<String, String>,
    resource_label: &str,
    action_verb: &str,
) -> Result<(), E> {
    if let Some(exp) = expected_instance_revs.get(instance_id)
        && !exp.is_empty()
        && exp != current_revision
    {
        return Err(E::revision_conflict_err(
            instance_id.to_owned(),
            format!("{label} {resource_label}已在外部变化，请重新读取核对后再{action_verb}"),
        ));
    }
    Ok(())
}

/// 面向只读查询的短期热缓存 + 单飞合并公共包装：自动采集侧边栏可见实例键并转发给协调器。
pub(crate) async fn load_cached_with_sidebar<Live, Err, LoadFn, LoadFut>(
    store: &'static ExtensionStoreCoordinator<Live, Err>,
    state: &WebState,
    force: bool,
    load_uncached: LoadFn,
) -> Result<(Arc<Live>, u64), Err>
where
    Live: Clone + Send + Sync + 'static,
    Err: Clone + Send + Sync + 'static,
    LoadFn: Fn(WebState, bool) -> LoadFut + Clone + Send + Sync + 'static,
    LoadFut: Future<Output = Result<(Arc<Live>, u64), Err>> + Send + 'static,
{
    let sidebar_key = if !force && !EXTENSION_SNAPSHOT_FRESH_TTL.is_zero() {
        let sidebar_ids = enabled_sidebar_ids(state).await;
        sorted_sidebar_key(sidebar_ids.as_ref())
    } else {
        None
    };
    let state_owned = state.clone();
    store
        .load_cached(&state.controller.state_dir, force, sidebar_key, move || {
            load_uncached(state_owned.clone(), force)
        })
        .await
}

/// 写操作后置收尾公共流程：优先原地补丁读缓存并温和通知，未命中缓存时失效并全量重读。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn finalize_mutated_live_state<
    Live,
    Err,
    NotifyFn,
    NotifyFut,
    ReloadFn,
    ReloadFut,
>(
    store: &ExtensionStoreCoordinator<Live, Err>,
    state: &WebState,
    sidebar_key: Option<&Vec<String>>,
    expected_registry_rev: &str,
    updated_snapshots: Option<Vec<Live::Snapshot>>,
    notify: NotifyFn,
    reload: ReloadFn,
    post_commit_error: fn(Err) -> Err,
) -> Result<(Arc<Live>, u64), Err>
where
    Live: PatchableLiveState + Clone + Send + Sync + 'static,
    Err: Clone + Send + Sync + 'static,
    NotifyFn: FnOnce(bool) -> NotifyFut,
    NotifyFut: Future<Output = ()>,
    ReloadFn: FnOnce() -> ReloadFut,
    ReloadFut: Future<Output = Result<(Arc<Live>, u64), Err>>,
{
    let patched = updated_snapshots.and_then(|snaps| {
        store.patch_live_snapshots(
            &state.controller.state_dir,
            sidebar_key,
            expected_registry_rev,
            snaps,
        )
    });
    if let Some(pair) = patched {
        notify(false).await;
        Ok(pair)
    } else {
        notify(true).await;
        reload().await.map_err(post_commit_error)
    }
}

/// 扩展错误元信息：统一识别触发读缓存失效的冲突与结果未知错误，并构造带冲突实例 ID 的 409 错误。
pub(crate) trait ExtensionErrorMeta {
    fn is_cache_invalidating(&self) -> bool;
    fn revision_conflict_err(instance_id: String, message: String) -> Self;
}

/// 跨实例扩展设置端点按职责拆分的静态处理器契约（各子模块直接实现对应职责，消除 `mod.rs` 重复路由与转发）。
pub(crate) trait ExtensionEndpoint: Sized {
    type Live: Clone + Send + Sync + 'static;
    type Error: ExtensionErrorMeta + Clone + Send + Sync + From<ApiError> + 'static;

    fn store() -> &'static ExtensionStoreCoordinator<Self::Live, Self::Error>;
    fn unsupported_action_message() -> &'static str;

    fn handle_extra_action(
        action: &str,
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> impl Future<Output = Option<Result<Response, Self::Error>>> + Send;
}

pub(crate) trait ExtensionReadHandler: ExtensionEndpoint {
    fn handle_read(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> impl Future<Output = Result<Response, Self::Error>> + Send;
}

pub(crate) trait ExtensionToggleHandler: ExtensionEndpoint {
    fn handle_toggle(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> impl Future<Output = Result<Response, Self::Error>> + Send;
    fn handle_toggle_batch(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> impl Future<Output = Result<Response, Self::Error>> + Send;
}

pub(crate) trait ExtensionManageHandler: ExtensionEndpoint {
    fn handle_upsert(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> impl Future<Output = Result<Response, Self::Error>> + Send;
    fn handle_delete(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> impl Future<Output = Result<Response, Self::Error>> + Send;
}

pub(crate) trait ExtensionImportHandler: ExtensionEndpoint {
    fn handle_import(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> impl Future<Output = Result<Response, Self::Error>> + Send;
}

/// Axum 路由直挂入口：`post(extension_store::http::endpoint::<McpEndpoint>)` 等，无需在各子模块保留转调壳函数。
pub(crate) async fn endpoint<H>(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, H::Error>
where
    H: ExtensionEndpoint
        + ExtensionReadHandler
        + ExtensionToggleHandler
        + ExtensionManageHandler
        + ExtensionImportHandler,
{
    dispatch_extension_endpoint::<H>(state, headers, payload).await
}

/// 统一处理扩展管理 HTTP 入口：完成设备鉴权、构建请求上下文、路由标准/自定义动作，
/// 并在任意前置/后置路径检出外部版本冲突或结果未知时自动失效读缓存。
pub(crate) async fn dispatch_extension_endpoint<H>(
    state: WebState,
    headers: HeaderMap,
    payload: Value,
) -> Result<Response, H::Error>
where
    H: ExtensionEndpoint
        + ExtensionReadHandler
        + ExtensionToggleHandler
        + ExtensionManageHandler
        + ExtensionImportHandler,
{
    let state_dir = state.controller.state_dir.clone();
    let res = dispatch_inner::<H>(state, headers, payload).await;
    if let Err(ref err) = res
        && err.is_cache_invalidating()
    {
        H::store().invalidate(&state_dir);
    }
    res
}

async fn dispatch_inner<H>(
    state: WebState,
    headers: HeaderMap,
    payload: Value,
) -> Result<Response, H::Error>
where
    H: ExtensionEndpoint
        + ExtensionReadHandler
        + ExtensionToggleHandler
        + ExtensionManageHandler
        + ExtensionImportHandler,
{
    let device = authorized(&state, &headers).await?;
    let policy = state.controller.auth.access_policy();
    let is_desktop = state.desktop && device.key_id == crate::desktop::DEVICE_KEY_ID;
    let read_only = !state.desktop && policy.read_only;
    let action = payload["action"].as_str().unwrap_or("read");
    let ctx = ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    };

    match action {
        "read" => H::handle_read(ctx, &payload).await,
        "toggle" => H::handle_toggle(ctx, &payload).await,
        "toggleBatch" => H::handle_toggle_batch(ctx, &payload).await,
        "upsert" => H::handle_upsert(ctx, &payload).await,
        "delete" => H::handle_delete(ctx, &payload).await,
        "import" => H::handle_import(ctx, &payload).await,
        other => match H::handle_extra_action(other, ctx, &payload).await {
            Some(result) => result,
            None => Err(ApiError::new(400, H::unsupported_action_message()).into()),
        },
    }
}

/// MCP 与 Skills 只读查询统一执行路径：解析 `force` 参数、经单飞缓存加载活态快照、
/// 返回前二次校验设备授权，并统一附加 `Cache-Control: no-store` 响应头。
pub(crate) async fn handle_extension_read<Live, Err, LoadFn, LoadFut, BuildFn>(
    ctx: ExtensionRequestCtx,
    payload: &Value,
    load_live: LoadFn,
    build_matrix: BuildFn,
) -> Result<Response, Err>
where
    Err: From<ApiError>,
    LoadFn: FnOnce(WebState, bool) -> LoadFut,
    LoadFut: Future<Output = Result<(Arc<Live>, u64), Err>>,
    BuildFn: FnOnce(&Live, u64, bool, bool) -> Value,
{
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    let force = payload["force"].as_bool().unwrap_or(false);
    let (live, seq) = load_live(state.clone(), force).await?;
    // 慢速环境探测完成后返回前再次校验设备授权，防止已吊销设备拿到活态快照。
    state
        .controller
        .authorization(device, None)
        .check()
        .await
        .map_err(crate::authorization_error)?;
    Ok(no_store(build_matrix(&live, seq, is_desktop, read_only)))
}

#[cfg(test)]
mod read_tests {
    use std::sync::Arc;

    use axum::body::to_bytes;
    use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
    use serde_json::{Value, json};

    use super::{ExtensionError, ExtensionRequestCtx, handle_extension_read};
    use crate::{Device, HarnessController, RemoteAccessSettings, WebState, authorized};

    async fn desktop_ctx() -> (tempfile::TempDir, WebState, Device) {
        let dir = tempfile::tempdir().unwrap();
        let controller = HarnessController::new(dir.path().to_owned()).unwrap();
        controller.auth.set_desktop_running_for_test(true);
        controller
            .auth
            .set_desktop_port_for_test(crate::desktop::DEFAULT_PORT);
        let state = WebState {
            desktop: true,
            controller,
            settings: RemoteAccessSettings {
                port: crate::desktop::DEFAULT_PORT,
                ..Default::default()
            },
        };
        let resp = crate::desktop::connect(state.clone()).await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_str(
                resp.headers()[header::SET_COOKIE]
                    .to_str()
                    .unwrap()
                    .split(';')
                    .next()
                    .unwrap(),
            )
            .unwrap(),
        );
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:45223"));
        let device = authorized(&state, &headers).await.unwrap();
        (dir, state, device)
    }

    #[tokio::test]
    async fn handle_extension_read_forwards_force_closures_auth_and_no_store() {
        let (_dir, state, device) = desktop_ctx().await;

        for (payload, is_desktop, read_only, expected_force, kind) in [
            (json!({}), true, false, false, "mcp"),
            (json!({"force": true}), false, true, true, "skills"),
            (json!({"force": "yes"}), true, true, false, "mcp"),
        ] {
            let ctx = ExtensionRequestCtx {
                state: state.clone(),
                device: device.clone(),
                is_desktop,
                read_only,
            };
            let resp = handle_extension_read(
                ctx,
                &payload,
                |_st, force| async move { Ok::<_, ExtensionError>((Arc::new(force), 42u64)) },
                |loaded_force, seq, desktop, ro| {
                    json!({
                        "kind": kind,
                        "force": *loaded_force,
                        "seq": seq,
                        "desktop": desktop,
                        "readOnly": ro,
                    })
                },
            )
            .await
            .expect("authorized read should succeed");
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(
                resp.headers()
                    .get(header::CACHE_CONTROL)
                    .and_then(|v| v.to_str().ok()),
                Some("no-store")
            );
            let bytes = to_bytes(resp.into_body(), 1024 * 64).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(
                body,
                json!({
                    "kind": kind,
                    "force": expected_force,
                    "seq": 42,
                    "desktop": is_desktop,
                    "readOnly": read_only,
                })
            );
        }

        // 加载失败时直接透传错误。
        let load_err = handle_extension_read(
            ExtensionRequestCtx {
                state: state.clone(),
                device: device.clone(),
                is_desktop: true,
                read_only: false,
            },
            &json!({"force": true}),
            |_st, _force| async move {
                Err::<(Arc<()>, u64), ExtensionError>(ExtensionError::new(503, "load failed"))
            },
            |_, _, _, _| json!({}),
        )
        .await
        .expect_err("load error should propagate");
        assert_eq!(load_err.status_code(), 503);

        // 加载完成后二次校验授权失败时拒绝返回快照。
        let mut revoked = device;
        revoked.key_id = "revoked-key".into();
        let auth_err = handle_extension_read(
            ExtensionRequestCtx {
                state,
                device: revoked,
                is_desktop: true,
                read_only: false,
            },
            &json!({}),
            |_st, _force| async move { Ok::<_, ExtensionError>((Arc::new(()), 1u64)) },
            |_, _, _, _| json!({"shouldNotReturn": true}),
        )
        .await
        .expect_err("revoked device must be rejected");
        assert_eq!(auth_err.status_code(), 401);
    }
}
