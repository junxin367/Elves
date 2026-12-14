//! 统一 MCP 管理只读查询与原生预览动作处理（`read`、`preview`）。
use axum::response::Response;
use serde_json::{Value, json};

use crate::extension_store::http::{
    ExtensionReadHandler, ExtensionRequestCtx, handle_extension_read, no_store,
};

use super::driver::render_native_previews;
use super::model::{McpError, parse_server_input, validate_server_id};
use super::registry;
use super::{McpEndpoint, build_matrix_json, load_live_state_cached};

impl ExtensionReadHandler for McpEndpoint {
    async fn handle_read(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, McpError> {
        handle_extension_read(
            ctx,
            payload,
            |state, force| async move { load_live_state_cached(&state, force).await },
            |live, seq, is_desktop, read_only| {
                build_matrix_json(
                    &live.doc,
                    &live.rev,
                    &live.snapshots,
                    seq,
                    is_desktop,
                    read_only,
                )
            },
        )
        .await
    }
}

pub(super) async fn handle_preview(
    ctx: ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, McpError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        ..
    } = ctx;
    if !is_desktop {
        return Err(McpError::new(
            403,
            "远程访问不支持查看原生配置文件映射，请在 Elves 本机端操作",
        ));
    }
    let is_wsl_preview = payload["wsl"].as_bool().unwrap_or(false);
    let server = if let Some(draft) = payload.get("server").filter(|v| v.is_object()) {
        parse_server_input(draft)?
    } else {
        let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
        validate_server_id(id)?;
        let (doc, _) = registry::read(&state.controller.state_dir)?;
        doc.servers
            .get(id)
            .cloned()
            .ok_or_else(|| McpError::new(404, "未找到指定的 MCP 服务"))?
    };
    state
        .controller
        .authorization(device, None)
        .check()
        .await
        .map_err(super::super::authorization_error)?;
    Ok(no_store(json!({
        "ok": true,
        "id": server.id,
        "previews": render_native_previews(&server, is_wsl_preview),
    })))
}
