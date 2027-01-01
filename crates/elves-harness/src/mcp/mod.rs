//! 跨实例统一 MCP 管理子系统入口（`POST /api/settings/mcp`）。
//!
//! 职责边界：
//! - 统一仓库（`<state_dir>/mcp-registry.json`）仅存规范服务定义，与 `harness.db` 隔离；
//! - 各已安装且 `ready` 实例的原生配置文件作为启停状态、修订号与未纳管发现的活态真源；
//! - 严格区分本机可写管理、远程脱敏切换与只读访问，写操作完成后广播 `remote/settingsChanged(kind:"mcp")`。
use std::sync::Arc;

use serde_json::Value;

use crate::{WebState, extension_store, preferences};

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

#[derive(Clone)]
pub(super) struct McpLiveMeta {
    pub doc: model::RegistryDocument,
}

pub(super) type LiveMcpState =
    extension_store::ExtensionLiveState<McpLiveMeta, model::NativeInstanceSnapshot>;

pub(crate) struct McpEndpoint;

// 与 Skills 共用 ExtensionStoreCell / ExtensionStoreCoordinator：统一提供仓库读写锁、实例级互斥锁、
// 单飞读缓存与写锁临界区内原子递增的 snapshotSeq，杜绝重复维护与锁外分配序号竞态。
static MCP_STORE: extension_store::ExtensionStoreCell<LiveMcpState, McpError> =
    extension_store::ExtensionStoreCell::new();

fn mcp_store() -> &'static extension_store::ExtensionStoreCoordinator<LiveMcpState, McpError> {
    MCP_STORE.get()
}

fn notify_mcp_mutated(state: &WebState, invalidate_cache: bool) {
    if invalidate_cache {
        mcp_store().invalidate(&state.controller.state_dir);
    }
    state
        .controller
        .engines
        .shared_settings()
        .mcp_settings_changed(&state.controller);
}

async fn load_live_state_uncached(
    state: &WebState,
    force_env: bool,
    store_cache: bool,
    wake_scope: crate::extension_store::transport::ExtensionWakeScope,
) -> Result<(Arc<LiveMcpState>, Option<Vec<String>>, u64), McpError> {
    let started_seq = mcp_store().current_seq();
    let state_dir = state.controller.state_dir.clone();
    let (reg_res, environments, sidebar_ids) = tokio::join!(
        tokio::task::spawn_blocking(move || registry::read(&state_dir)),
        preferences::detect(&state.controller.state_dir, force_env),
        extension_store::http::enabled_sidebar_ids(state),
    );
    let (doc, rev) =
        reg_res.unwrap_or_else(|_| Err(McpError::new(503, "读取统一 MCP 仓库失败")))?;
    let targets = resolve_targets(&environments, sidebar_ids.as_ref());
    let snapshots = read_all_snapshots(&targets, &wake_scope).await;
    let sidebar_key = extension_store::sorted_sidebar_key(sidebar_ids.as_ref());
    Ok(mcp_store().finish_load(
        &state.controller.state_dir,
        sidebar_key,
        started_seq,
        store_cache,
        extension_store::ExtensionLiveState {
            meta: McpLiveMeta { doc },
            rev,
            snapshots,
        },
    ))
}

/// 实时加载统一 MCP 仓库与全部实例快照：
/// - `store_cache = true`：提交后回读，按代次条件回写短期读缓存；
/// - `store_cache = false`：写操作前置基线读取，绝不回写读缓存，防止并发只读在多步写盘窗口期内命中变更前快照。
async fn load_live_state(
    state: &WebState,
    force_env: bool,
    store_cache: bool,
    wake_scope: crate::extension_store::transport::ExtensionWakeScope,
) -> Result<
    (
        model::RegistryDocument,
        String,
        Vec<model::NativeInstanceSnapshot>,
        u64,
    ),
    McpError,
> {
    let (live, _, seq) =
        load_live_state_uncached(state, force_env, store_cache, wake_scope).await?;
    Ok((
        live.doc.clone(),
        live.rev.clone(),
        live.snapshots.clone(),
        seq,
    ))
}

/// 面向只读查询的短期热缓存 + 单飞合并：
/// 避免导航悬停预读与点击进入双发请求重复拉起 WSL，`force=false` 保持 `RequireRunning` 零唤醒，
/// `force=true` 显式刷新走 `AllowWake(UserConfigSave)`。
async fn load_live_state_cached(
    state: &WebState,
    force: bool,
) -> Result<(Arc<LiveMcpState>, u64), McpError> {
    extension_store::http::load_cached_with_sidebar(
        mcp_store(),
        state,
        force,
        |st, force_env| async move {
            let (live, _, seq) = load_live_state_uncached(
                &st,
                force_env,
                true,
                crate::extension_store::transport::ExtensionWakeScope::for_read(force_env),
            )
            .await?;
            Ok((live, seq))
        },
    )
    .await
}

fn post_commit_read_error(_: McpError) -> McpError {
    McpError::outcome_unknown("MCP 配置已写入，但重新读取最新状态失败，请点击重新读取核对")
}

fn build_matrix_json(
    doc: &model::RegistryDocument,
    rev: &str,
    snapshots: &[model::NativeInstanceSnapshot],
    seq: u64,
    is_desktop: bool,
    read_only: bool,
) -> Value {
    extension_store::with_snapshot_seq(
        build_matrix_response(doc, rev, snapshots, is_desktop, read_only),
        seq,
    )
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
    let (live_after, seq) = extension_store::http::finalize_mutated_live_state(
        mcp_store(),
        state,
        sidebar_key,
        expected_registry_rev,
        updated_snapshots,
        |invalidate| async move { notify_mcp_mutated(state, invalidate) },
        || async {
            let (live, _, seq) = load_live_state_uncached(
                state,
                false,
                true,
                crate::extension_store::transport::ExtensionWakeScope::RequireRunningAll,
            )
            .await?;
            Ok((live, seq))
        },
        post_commit_read_error,
    )
    .await?;
    Ok(build_matrix_json(
        &live_after.doc,
        &live_after.rev,
        &live_after.snapshots,
        seq,
        is_desktop,
        read_only,
    ))
}

impl extension_store::http::ExtensionEndpoint for McpEndpoint {
    type Live = LiveMcpState;
    type Error = McpError;

    fn store() -> &'static extension_store::ExtensionStoreCoordinator<Self::Live, Self::Error> {
        mcp_store()
    }

    fn unsupported_action_message() -> &'static str {
        "不支持的 MCP 操作类型"
    }

    async fn handle_extra_action(
        action: &str,
        ctx: extension_store::http::ExtensionRequestCtx,
        payload: &Value,
    ) -> Option<Result<axum::response::Response, Self::Error>> {
        match action {
            "preview" => Some(query::handle_preview(ctx, payload).await),
            "sync" => Some(sync::handle_sync(ctx, payload).await),
            _ => None,
        }
    }
}
