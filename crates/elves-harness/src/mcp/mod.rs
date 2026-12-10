//! 跨实例统一 MCP 管理子系统入口（`POST /api/settings/mcp`）。
//!
//! 职责边界：
//! - 统一仓库（`<state_dir>/mcp-registry.json`）仅存规范服务定义，与 `harness.db` 隔离；
//! - 各已安装且 `ready` 实例的原生配置文件作为启停状态、修订号与未纳管发现的活态真源；
//! - 严格区分本机可写管理、远程脱敏切换与只读访问，写操作完成后广播 `remote/settingsChanged(kind:"mcp")`。
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::extension_store::{ExtensionStoreCoordinator, sorted_sidebar_key, with_snapshot_seq};
use super::{RejectReason, WebState, authorized, preferences};

pub(crate) mod driver;
mod import;
mod manage;
pub(crate) mod model;
mod query;
pub(crate) mod reconcile;
pub(crate) mod registry;
mod sync;
#[cfg(test)]
mod tests;
mod toggle;
pub(crate) mod transport;

use model::McpError;
use reconcile::build_matrix_response;
use transport::{read_all_snapshots, resolve_targets};

#[cfg(not(test))]
const MCP_SNAPSHOT_FRESH_TTL: Duration = Duration::from_secs(15);
#[cfg(test)]
const MCP_SNAPSHOT_FRESH_TTL: Duration = Duration::ZERO;

#[derive(Clone)]
struct LiveMcpState {
    doc: model::RegistryDocument,
    rev: String,
    snapshots: Vec<model::NativeInstanceSnapshot>,
}

// 与 Skills 共用 ExtensionStoreCoordinator：统一提供仓库读写锁、实例级互斥锁、
// 单飞读缓存与写锁临界区内原子递增的 snapshotSeq，杜绝重复维护与锁外分配序号竞态。
static MCP_STORE: OnceLock<ExtensionStoreCoordinator<LiveMcpState, McpError>> = OnceLock::new();

fn mcp_store() -> &'static ExtensionStoreCoordinator<LiveMcpState, McpError> {
    MCP_STORE.get_or_init(|| ExtensionStoreCoordinator::new(MCP_SNAPSHOT_FRESH_TTL))
}

struct McpRequestCtx {
    state: WebState,
    device: super::Device,
    is_desktop: bool,
    read_only: bool,
}

fn patch_read_cache_instances(
    state_dir: &Path,
    sidebar_key: Option<&Vec<String>>,
    expected_registry_rev: &str,
    updated_snapshots: Vec<model::NativeInstanceSnapshot>,
) -> Option<(Arc<LiveMcpState>, u64)> {
    if updated_snapshots.is_empty() {
        mcp_store().invalidate(state_dir);
        return None;
    }
    let mut by_id: HashMap<String, model::NativeInstanceSnapshot> = updated_snapshots
        .into_iter()
        .map(|snap| (snap.target.id.clone(), snap))
        .collect();
    mcp_store().patch_instances(
        state_dir,
        sidebar_key,
        expected_registry_rev,
        |live| live.rev.as_str(),
        |next_live| {
            for slot in &mut next_live.snapshots {
                if let Some(updated) = by_id.remove(&slot.target.id) {
                    *slot = updated;
                }
            }
            by_id.is_empty()
        },
    )
}

fn notify_mcp_mutated(state: &WebState, invalidate_cache: bool) {
    if invalidate_cache {
        mcp_store().invalidate(&state.controller.state_dir);
    }
    state
        .controller
        .engines
        .shared_settings
        .mcp_settings_changed(&state.controller);
}

impl IntoResponse for McpError {
    fn into_response(self) -> Response {
        let error_code = self.error_code;
        let conflict_instance_id = self.conflict_instance_id.clone();
        let api = self.into_api_error();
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
}

fn no_store(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

pub(super) fn desktop_management_allowed(
    state: &WebState,
    device: &super::Device,
    read_only: bool,
) -> bool {
    state.desktop && device.key_id == super::desktop::DEVICE_KEY_ID && !read_only
}

async fn enabled_sidebar_ids(state: &WebState) -> Option<HashSet<String>> {
    let snapshot = state
        .controller
        .engines
        .shared_settings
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

async fn load_live_state_uncached(
    state: &WebState,
    force_env: bool,
    store_cache: bool,
) -> Result<(Arc<LiveMcpState>, Option<Vec<String>>, u64), McpError> {
    let started_seq = mcp_store().current_seq();
    let state_dir = state.controller.state_dir.clone();
    let (reg_res, environments, sidebar_ids) = tokio::join!(
        tokio::task::spawn_blocking(move || registry::read(&state_dir)),
        preferences::detect(&state.controller.state_dir, force_env),
        enabled_sidebar_ids(state),
    );
    let (doc, rev) =
        reg_res.unwrap_or_else(|_| Err(McpError::new(503, "读取统一 MCP 仓库失败")))?;
    let targets = resolve_targets(&environments, sidebar_ids.as_ref());
    let snapshots = read_all_snapshots(&targets).await;
    let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
    let live = Arc::new(LiveMcpState {
        doc,
        rev,
        snapshots,
    });
    if store_cache {
        mcp_store().store_loaded(
            &state.controller.state_dir,
            sidebar_key.clone(),
            started_seq,
            &live,
        );
    }
    Ok((live, sidebar_key, started_seq))
}

async fn load_live_state(
    state: &WebState,
    force_env: bool,
) -> Result<
    (
        model::RegistryDocument,
        String,
        Vec<model::NativeInstanceSnapshot>,
        u64,
    ),
    McpError,
> {
    let (live, _, seq) = load_live_state_uncached(state, force_env, true).await?;
    Ok((
        live.doc.clone(),
        live.rev.clone(),
        live.snapshots.clone(),
        seq,
    ))
}

/// 写操作前置基线读取：绝不回写读缓存，防止并发只读在多步写盘窗口期内命中变更前快照。
async fn load_live_state_for_write(
    state: &WebState,
) -> Result<
    (
        model::RegistryDocument,
        String,
        Vec<model::NativeInstanceSnapshot>,
    ),
    McpError,
> {
    let (live, _, _) = load_live_state_uncached(state, false, false).await?;
    Ok((live.doc.clone(), live.rev.clone(), live.snapshots.clone()))
}

/// 面向只读查询的短期热缓存 + 单飞合并：
/// 避免导航悬停预读与点击进入双发请求重复拉起 WSL，`force=true` 始终绕过缓存实时重读。
async fn load_live_state_cached(
    state: &WebState,
    force: bool,
) -> Result<(Arc<LiveMcpState>, u64), McpError> {
    let sidebar_key = if !force && !MCP_SNAPSHOT_FRESH_TTL.is_zero() {
        let sidebar_ids = enabled_sidebar_ids(state).await;
        sorted_sidebar_key(sidebar_ids.as_ref())
    } else {
        None
    };
    let state_owned = state.clone();
    mcp_store()
        .load_cached(&state.controller.state_dir, force, sidebar_key, move || {
            let st = state_owned.clone();
            async move {
                let (live, _, seq) = load_live_state_uncached(&st, force, true).await?;
                Ok((live, seq))
            }
        })
        .await
}

fn post_commit_read_error(_: McpError) -> McpError {
    McpError::outcome_unknown("MCP 配置已写入，但重新读取最新状态失败，请点击重新读取核对")
}

fn require_registry_revision(payload: &Value) -> Result<&str, McpError> {
    payload["expectedRegistryRevision"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| McpError::new(400, "缺少统一 MCP 仓库版本号，请重新读取后重试"))
}

fn parse_expected_instance_revisions(payload: &Value) -> BTreeMap<String, String> {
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

fn build_matrix_json(
    doc: &model::RegistryDocument,
    rev: &str,
    snapshots: &[model::NativeInstanceSnapshot],
    seq: u64,
    is_desktop: bool,
    read_only: bool,
) -> Value {
    with_snapshot_seq(
        build_matrix_response(doc, rev, snapshots, is_desktop, read_only),
        seq,
    )
}

fn offline_skip_item(snap: &model::NativeInstanceSnapshot) -> Value {
    json!({
        "instanceId": snap.target.id,
        "label": snap.target.label,
        "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
    })
}

fn failed_instance_item(instance_id: String, label: String, message: String) -> Value {
    json!({
        "instanceId": instance_id,
        "label": label,
        "message": message,
    })
}

fn check_instance_revision(
    snap: &model::NativeInstanceSnapshot,
    expected_instance_revs: &BTreeMap<String, String>,
    action_verb: &str,
) -> Result<(), McpError> {
    if let Some(exp) = expected_instance_revs.get(&snap.target.id)
        && !exp.is_empty()
        && exp != &snap.revision
    {
        return Err(McpError::revision_conflict(
            Some(snap.target.id.clone()),
            format!(
                "{} 配置文件已在外部变化，请重新读取核对后再{action_verb}",
                snap.target.label
            ),
        ));
    }
    Ok(())
}

fn merge_missing_backend_extras(dst: &mut model::BackendExtras, src: &model::BackendExtras) {
    if dst.codex.is_empty() && !src.codex.is_empty() {
        dst.codex = src.codex.clone();
    }
    if dst.claude.is_empty() && !src.claude.is_empty() {
        dst.claude = src.claude.clone();
    }
    if dst.antigravity.is_empty() && !src.antigravity.is_empty() {
        dst.antigravity = src.antigravity.clone();
    }
}

async fn finalize_mutated_matrix_response(
    state: &WebState,
    sidebar_key: Option<&Vec<String>>,
    expected_registry_rev: &str,
    updated_snapshots: Option<Vec<model::NativeInstanceSnapshot>>,
    is_desktop: bool,
    read_only: bool,
) -> Result<Value, McpError> {
    let patched = updated_snapshots.and_then(|snaps| {
        patch_read_cache_instances(
            &state.controller.state_dir,
            sidebar_key,
            expected_registry_rev,
            snaps,
        )
    });
    if let Some((patched_live, seq)) = patched {
        notify_mcp_mutated(state, false);
        Ok(build_matrix_json(
            &patched_live.doc,
            &patched_live.rev,
            &patched_live.snapshots,
            seq,
            is_desktop,
            read_only,
        ))
    } else {
        notify_mcp_mutated(state, true);
        let (doc_after, rev_after, snapshots_after, seq) = load_live_state(state, false)
            .await
            .map_err(post_commit_read_error)?;
        Ok(build_matrix_json(
            &doc_after,
            &rev_after,
            &snapshots_after,
            seq,
            is_desktop,
            read_only,
        ))
    }
}

/// 统一 MCP 管理 HTTP 端点：`POST /api/settings/mcp`。
pub(super) async fn endpoint(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, McpError> {
    let state_dir = state.controller.state_dir.clone();
    let res = endpoint_inner(state, headers, payload).await;
    // 任意前置/后置路径检出外部版本冲突（revisionConflict）或结果未知（outcomeUnknown）时，
    // 统一失效读缓存，确保后续 15s 内的非强制读取不再命中陈旧快照。
    if let Err(ref err) = res
        && (err.error_code == Some("revisionConflict") || err.outcome_unknown)
    {
        mcp_store().invalidate(&state_dir);
    }
    res
}

async fn endpoint_inner(
    state: WebState,
    headers: HeaderMap,
    payload: Value,
) -> Result<Response, McpError> {
    let device = authorized(&state, &headers).await?;
    let policy = *state
        .controller
        .auth
        .access_policy
        .read()
        .unwrap_or_else(|e| e.into_inner());
    let is_desktop = state.desktop && device.key_id == super::desktop::DEVICE_KEY_ID;
    let read_only = !state.desktop && policy.read_only;
    let action = payload["action"].as_str().unwrap_or("read");
    let ctx = McpRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    };

    match action {
        "read" => query::handle_read(ctx, &payload).await,
        "preview" => query::handle_preview(ctx, &payload).await,
        "toggle" => toggle::handle_toggle(ctx, &payload).await,
        "toggleBatch" => toggle::handle_toggle_batch(ctx, &payload).await,
        "upsert" => manage::handle_upsert(ctx, &payload).await,
        "delete" => manage::handle_delete(ctx, &payload).await,
        "import" => import::handle_import(ctx, &payload).await,
        "sync" => sync::handle_sync(ctx, &payload).await,
        _ => Err(McpError::new(400, "不支持的 MCP 操作类型")),
    }
}
