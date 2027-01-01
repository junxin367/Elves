//! 统一 MCP 管理启停开关动作处理（`toggle`、`toggleBatch`）。
use axum::response::Response;
use serde_json::Value;

use crate::extension_store::{
    ExtensionStoreCoordinator, actions, http, sorted_sidebar_key,
    transport::WrittenInstanceSnapshot,
};
use crate::{HarnessAuthorization, WebState, preferences};

use super::model::{
    InstanceTarget, McpError, McpServer, McpTargetMeta, NativeInstanceSnapshot, validate_server_id,
};
use super::registry;
use super::transport::{resolve_targets, write_instance_entry};
use super::{
    LiveMcpState, McpEndpoint, build_matrix_json, finalize_mutated_matrix_response,
    load_live_state, mcp_store, post_commit_read_error,
};

impl http::ExtensionToggleHandler for McpEndpoint {
    async fn handle_toggle(
        ctx: http::ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        actions::execute_toggle::<Self>(ctx, payload).await
    }

    async fn handle_toggle_batch(
        ctx: http::ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        actions::execute_toggle_batch::<Self>(ctx, payload).await
    }
}

impl actions::ToggleExtensionOps for McpEndpoint {
    type Live = LiveMcpState;
    type TargetExtra = McpTargetMeta;
    type Domain = McpServer;
    type Snapshot = NativeInstanceSnapshot;

    const CONFIG: actions::ToggleActionConfig = actions::ToggleActionConfig {
        scope: "mcpSettings",
        read_only_message: "当前为只读访问，无法修改 MCP 开关",
        missing_registry_rev_message: "缺少统一 MCP 仓库版本号，请重新读取后重试",
        missing_instance_rev_message: "缺少目标实例配置文件版本号",
        missing_batch_rev_message: "批量开关项缺少目标实例配置文件版本号",
    };

    fn store() -> &'static ExtensionStoreCoordinator<Self::Live, McpError> {
        mcp_store()
    }

    fn validate_id(id: &str) -> Result<(), McpError> {
        validate_server_id(id)
    }

    async fn load_context(
        state: &WebState,
        id: &str,
        expected_registry_rev: &str,
    ) -> Result<actions::ToggleLoadedContext<Self::TargetExtra, Self::Domain>, McpError> {
        let (doc, current_registry_rev) = registry::read(&state.controller.state_dir)?;
        if current_registry_rev != expected_registry_rev {
            return Err(McpError::revision_conflict(
                None,
                "统一 MCP 仓库已被其他窗口更新，请重新读取核对",
            ));
        }
        let server = doc
            .servers
            .get(id)
            .cloned()
            .ok_or_else(|| McpError::new(404, "该 MCP 服务已不在统一列表中，请重新读取"))?;

        let environments = preferences::detect(&state.controller.state_dir, false).await;
        let sidebar_ids = http::enabled_sidebar_ids(state).await;
        let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
        let targets = resolve_targets(&environments, sidebar_ids.as_ref());
        Ok(actions::ToggleLoadedContext {
            current_registry_rev,
            sidebar_key,
            targets,
            domain: server,
        })
    }

    async fn write_target(
        target: &InstanceTarget,
        server: &Self::Domain,
        id: &str,
        enabled: bool,
        expected_instance_rev: &str,
        authorization: &HarnessAuthorization,
    ) -> Result<WrittenInstanceSnapshot<Self::Snapshot>, McpError> {
        write_instance_entry(
            target,
            id,
            enabled.then_some(server),
            expected_instance_rev,
            authorization,
        )
        .await
    }

    async fn finalize_matrix(
        ctx: &http::ExtensionRequestCtx,
        sidebar_key: Option<&Vec<String>>,
        current_registry_rev: &str,
        updated_snapshots: Option<Vec<Self::Snapshot>>,
    ) -> Result<Value, McpError> {
        finalize_mutated_matrix_response(
            &ctx.state,
            sidebar_key,
            current_registry_rev,
            updated_snapshots,
            ctx.is_desktop,
            ctx.read_only,
        )
        .await
    }

    async fn reload_after_all_failed(ctx: &http::ExtensionRequestCtx) -> Result<Value, McpError> {
        let (doc_after, rev_after, snapshots_after, seq) = load_live_state(
            &ctx.state,
            false,
            true,
            crate::extension_store::transport::ExtensionWakeScope::RequireRunningAll,
        )
        .await
        .map_err(post_commit_read_error)?;
        Ok(build_matrix_json(
            &doc_after,
            &rev_after,
            &snapshots_after,
            seq,
            ctx.is_desktop,
            ctx.read_only,
        ))
    }
}
