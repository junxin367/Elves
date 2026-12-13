//! 统一 MCP 管理启停开关动作处理（`toggle`、`toggleBatch`）。
use std::collections::HashMap;

use axum::response::Response;
use futures_util::future::join_all;
use serde_json::{Value, json};

use crate::HarnessAuthorization;

use crate::extension_store::http::{
    ExtensionRequestCtx, ExtensionToggleHandler, enabled_sidebar_ids, no_store,
    require_registry_revision,
};
use crate::extension_store::transport::WrittenInstanceSnapshot;
use crate::extension_store::{batch_failure_item, dedup_toggle_batch_targets, sorted_sidebar_key};
use crate::{WebState, preferences};

use super::model::{
    InstanceTarget, McpError, McpServer, NativeInstanceSnapshot, validate_server_id,
};
use super::registry;
use super::transport::{resolve_targets, write_instance_entry};
use super::{
    McpEndpoint, build_matrix_json, finalize_mutated_matrix_response, load_live_state, mcp_store,
    post_commit_read_error,
};

const MISSING_REGISTRY_REV_MSG: &str = "缺少统一 MCP 仓库版本号，请重新读取后重试";

impl ExtensionToggleHandler for McpEndpoint {
    async fn handle_toggle(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        handle_toggle(ctx, payload).await
    }

    async fn handle_toggle_batch(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        handle_toggle_batch(ctx, payload).await
    }
}

struct ToggleRegistryContext {
    server: McpServer,
    current_registry_rev: String,
    sidebar_key: Option<Vec<String>>,
    targets: Vec<InstanceTarget>,
}

async fn load_registry_for_toggle(
    state: &WebState,
    id: &str,
    expected_registry_rev: &str,
) -> Result<ToggleRegistryContext, McpError> {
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
    let sidebar_ids = enabled_sidebar_ids(state).await;
    let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
    let targets = resolve_targets(&environments, sidebar_ids.as_ref());
    Ok(ToggleRegistryContext {
        server,
        current_registry_rev,
        sidebar_key,
        targets,
    })
}

async fn handle_toggle(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, McpError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if read_only {
        return Err(McpError::new(403, "当前为只读访问，无法修改 MCP 开关"));
    }
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    validate_server_id(id)?;
    let instance_id = payload["instanceId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| McpError::new(400, "缺少目标会话实例 ID"))?;
    let enabled = payload["enabled"]
        .as_bool()
        .ok_or_else(|| McpError::new(400, "开关状态必须为布尔值"))?;
    let expected_registry_rev = require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;
    let expected_instance_rev = payload["expectedInstanceRevision"]
        .as_str()
        .ok_or_else(|| McpError::new(400, "缺少目标实例配置文件版本号"))?;

    // 只读统一仓库、仅写入目标单个实例：持读锁 + 目标实例级互斥锁，不同实例完全并发。
    let _registry_guard = mcp_store().read_registry().await;
    let inst_lock = mcp_store().instance_lock(instance_id);
    let _inst_guard = inst_lock.lock().await;
    let authorization = state.controller.authorization(device, Some("mcpSettings"));
    authorization
        .check()
        .await
        .map_err(super::super::authorization_error)?;

    let ToggleRegistryContext {
        server,
        current_registry_rev,
        sidebar_key,
        targets,
    } = load_registry_for_toggle(&state, id, expected_registry_rev).await?;
    let target = targets
        .iter()
        .find(|t| t.id == instance_id)
        .ok_or_else(|| McpError::new(404, "目标会话实例当前不可用，请重新读取"))?;

    let written = match write_instance_entry(
        target,
        id,
        enabled.then_some(&server),
        expected_instance_rev,
        &authorization,
    )
    .await
    {
        Ok(w) => w,
        Err(err) => {
            if err.error_code == Some("revisionConflict") || err.outcome_unknown {
                mcp_store().invalidate(&state.controller.state_dir);
            }
            return Err(err);
        }
    };

    let body = finalize_mutated_matrix_response(
        &state,
        sidebar_key.as_ref(),
        &current_registry_rev,
        written.snapshot.map(|snap| vec![snap]),
        is_desktop,
        read_only,
    )
    .await?;
    Ok(no_store(body))
}

async fn execute_toggle_batch_writes(
    id: &str,
    enabled: bool,
    server: &McpServer,
    resolved_targets: &[InstanceTarget],
    dedup_targets: Vec<(String, String)>,
    authorization: &HarnessAuthorization,
) -> Vec<(
    String,
    String,
    Result<WrittenInstanceSnapshot<NativeInstanceSnapshot>, McpError>,
)> {
    let target_by_id: HashMap<&str, &InstanceTarget> = resolved_targets
        .iter()
        .map(|t| (t.id.as_str(), t))
        .collect();

    join_all(dedup_targets.into_iter().map(|(inst_id, expected_rev)| {
        let target_opt = target_by_id.get(inst_id.as_str()).copied();
        let server_opt = enabled.then_some(server);
        async move {
            let Some(target) = target_opt else {
                return (
                    inst_id.clone(),
                    inst_id,
                    Err(McpError::new(404, "目标会话实例当前不可用，请重新读取")),
                );
            };
            let inst_lock = mcp_store().instance_lock(&target.id);
            let _inst_guard = inst_lock.lock().await;
            let res =
                write_instance_entry(target, id, server_opt, &expected_rev, authorization).await;
            (target.id.clone(), target.label.clone(), res)
        }
    }))
    .await
}

async fn handle_toggle_batch(
    ctx: ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, McpError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if read_only {
        return Err(McpError::new(403, "当前为只读访问，无法修改 MCP 开关"));
    }
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    validate_server_id(id)?;
    let enabled = payload["enabled"]
        .as_bool()
        .ok_or_else(|| McpError::new(400, "开关状态必须为布尔值"))?;
    let expected_registry_rev = require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;
    let dedup_targets = dedup_toggle_batch_targets(payload, "批量开关项缺少目标实例配置文件版本号")
        .map_err(|(code, msg)| McpError::new(code, msg))?;

    // 批量跨实例并发切换：持统一仓库读锁，各实例独立加单实例锁后经 join_all 并发执行。
    let _registry_guard = mcp_store().read_registry().await;
    let authorization = state.controller.authorization(device, Some("mcpSettings"));
    authorization
        .check()
        .await
        .map_err(super::super::authorization_error)?;

    let ToggleRegistryContext {
        server,
        current_registry_rev,
        sidebar_key,
        targets: resolved_targets,
    } = load_registry_for_toggle(&state, id, expected_registry_rev).await?;

    let outcomes = execute_toggle_batch_writes(
        id,
        enabled,
        &server,
        &resolved_targets,
        dedup_targets,
        &authorization,
    )
    .await;

    let mut succeeded = Vec::new();
    let mut failed = Vec::new();
    let mut updated_snapshots = Vec::new();
    let mut all_succeeded_have_snapshots = true;
    for (inst_id, label, res) in outcomes {
        match res {
            Ok(written) => {
                succeeded.push(inst_id);
                if let Some(snap) = written.snapshot {
                    updated_snapshots.push(snap);
                } else {
                    all_succeeded_have_snapshots = false;
                }
            }
            Err(err) => failed.push(batch_failure_item(
                inst_id,
                label,
                err.status_code(),
                err.message.clone(),
                err.error_code,
                err.outcome_unknown,
                err.conflict_instance_id,
            )),
        }
    }

    let mut body_json = if !succeeded.is_empty() {
        // 仅当全部目标实例均成功且返回完整实例快照时才原地补丁缓存；
        // 存在任何失败项时强制失效缓存并全量重扫，杜绝把过期失败实例带入新 snapshotSeq。
        let patch_snaps =
            (failed.is_empty() && all_succeeded_have_snapshots).then_some(updated_snapshots);
        finalize_mutated_matrix_response(
            &state,
            sidebar_key.as_ref(),
            &current_registry_rev,
            patch_snaps,
            is_desktop,
            read_only,
        )
        .await?
    } else {
        // 全部失败时先失效缓存并实时重扫，避免 revisionConflict / outcomeUnknown 返回陈旧缓存。
        mcp_store().invalidate(&state.controller.state_dir);
        let (doc_after, rev_after, snapshots_after, seq) = load_live_state(&state, false)
            .await
            .map_err(post_commit_read_error)?;
        build_matrix_json(
            &doc_after,
            &rev_after,
            &snapshots_after,
            seq,
            is_desktop,
            read_only,
        )
    };

    body_json["batchReport"] = json!({
        "succeeded": succeeded,
        "failed": failed,
    });
    Ok(no_store(body_json))
}
