//! 统一 MCP 管理跨实例一键同步覆盖动作处理（`sync`）。
use std::collections::BTreeMap;

use axum::response::Response;
use serde_json::{Value, json};

use crate::HarnessAuthorization;

use super::model::{McpError, McpServer, NativeInstanceSnapshot, validate_server_id};
use super::reconcile::{entry_drifted_from_registry, preflight_mcp_target_snapshot};
use super::transport::write_instance_entries_batch;
use super::{
    build_matrix_json, finalize_mutated_matrix_response, load_live_state, mcp_store,
    post_commit_read_error,
};
use crate::extension_store::http::{
    ExtensionRequestCtx, desktop_management_allowed, enabled_sidebar_ids, failed_instance_item,
    no_store, parse_expected_instance_revisions, require_registry_revision,
};
use crate::extension_store::sorted_sidebar_key;

struct SyncWriteSummary {
    synced_instances: Vec<String>,
    failed_instances: Vec<Value>,
    updated_snapshots: Vec<NativeInstanceSnapshot>,
    all_synced_have_snapshots: bool,
    first_fatal_err: Option<McpError>,
}

fn plan_sync_targets(
    server: &McpServer,
    snapshots: &[NativeInstanceSnapshot],
    expected_instance_revs: &BTreeMap<String, String>,
) -> Result<(Vec<NativeInstanceSnapshot>, Vec<Value>), McpError> {
    let mut online_targets = Vec::new();
    let mut skipped_offline = Vec::new();
    for snap in snapshots {
        if preflight_mcp_target_snapshot(
            snap,
            server,
            expected_instance_revs,
            "同步",
            &mut skipped_offline,
            None,
            |s| {
                s.entries.get(&server.id).is_some_and(|native| {
                    native.enabled
                        && entry_drifted_from_registry(
                            server,
                            &native.server,
                            &s.target.backend,
                            s.target.is_wsl,
                        )
                })
            },
        )? {
            online_targets.push(snap.clone());
        }
    }
    Ok((online_targets, skipped_offline))
}

async fn execute_sync_writes(
    server: &McpServer,
    online_targets: &[NativeInstanceSnapshot],
    authorization: &HarnessAuthorization,
) -> SyncWriteSummary {
    // 并发覆盖写入全部存在差异的在线目标实例（各实例独立加单实例锁）。
    let sync_outcomes = write_instance_entries_batch(
        online_targets,
        &server.id,
        Some(server),
        true,
        authorization,
    )
    .await;

    let mut synced_instances = Vec::new();
    let mut failed_instances = Vec::new();
    let mut updated_snapshots = Vec::new();
    let mut all_synced_have_snapshots = true;
    let mut first_fatal_err: Option<McpError> = None;
    for (inst_id, label, res) in sync_outcomes {
        match res {
            Ok(written) => {
                synced_instances.push(inst_id);
                if let Some(snap) = written.snapshot {
                    updated_snapshots.push(snap);
                } else {
                    all_synced_have_snapshots = false;
                }
            }
            Err(err) => {
                let should_replace = match &first_fatal_err {
                    None => true,
                    Some(prev) => {
                        (!prev.outcome_unknown && err.outcome_unknown)
                            || (!prev.outcome_unknown
                                && prev.error_code != Some("revisionConflict")
                                && err.error_code == Some("revisionConflict"))
                    }
                };
                if should_replace {
                    first_fatal_err = Some(err.clone());
                }
                failed_instances.push(failed_instance_item(inst_id, label, err.message.clone()));
            }
        }
    }

    SyncWriteSummary {
        synced_instances,
        failed_instances,
        updated_snapshots,
        all_synced_have_snapshots,
        first_fatal_err,
    }
}

pub(super) async fn handle_sync(
    ctx: ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, McpError> {
    // 用户要求（2026-12-09）：所有实例共用统一仓库的同一份 MCP 配置；
    // 提供按服务一键同步入口，将统一仓库配置覆盖写入全部已开启该 MCP 且当前存在差异的在线实例。
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if !desktop_management_allowed(&state, &device, read_only) {
        return Err(McpError::new(
            403,
            "仅 Elves 本机可写端支持同步统一 MCP 配置",
        ));
    }
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    validate_server_id(id)?;
    let expected_registry_rev =
        require_registry_revision(payload, "缺少统一 MCP 仓库版本号，请重新读取后重试")?;
    let expected_instance_revs = parse_expected_instance_revisions(payload);

    // sync 只读统一仓库并并发写入存在差异的目标实例：持读锁 + 各实例独立互斥锁。
    let _registry_guard = mcp_store().read_registry().await;
    let authorization = state.controller.authorization(device, Some("mcpSettings"));
    authorization
        .check()
        .await
        .map_err(super::super::authorization_error)?;

    let (existing_doc, existing_rev, snapshots, _) = load_live_state(
        &state,
        false,
        false,
        crate::extension_store::transport::ExtensionWakeScope::RequireRunningAll,
    )
    .await?;
    if existing_rev != expected_registry_rev {
        return Err(McpError::revision_conflict(
            None,
            "统一 MCP 仓库已被其他窗口更新，请重新读取核对",
        ));
    }
    let Some(server) = existing_doc.servers.get(id).cloned() else {
        return Err(McpError::new(
            404,
            "该 MCP 服务已不在统一列表中，请重新读取",
        ));
    };

    let (online_targets, skipped_offline) =
        plan_sync_targets(&server, &snapshots, &expected_instance_revs)?;
    let SyncWriteSummary {
        synced_instances,
        failed_instances,
        updated_snapshots,
        all_synced_have_snapshots,
        first_fatal_err,
    } = execute_sync_writes(&server, &online_targets, &authorization).await;

    if synced_instances.is_empty()
        && let Some(err) = first_fatal_err
    {
        mcp_store().invalidate(&state.controller.state_dir);
        return Err(err);
    }

    let sidebar_ids = enabled_sidebar_ids(&state).await;
    let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
    let mut body = if !synced_instances.is_empty() {
        let patch_snaps =
            (failed_instances.is_empty() && all_synced_have_snapshots).then_some(updated_snapshots);
        finalize_mutated_matrix_response(
            &state,
            sidebar_key.as_ref(),
            &existing_rev,
            patch_snaps,
            is_desktop,
            read_only,
        )
        .await?
    } else {
        let (doc_after, rev_after, snapshots_after, seq) = load_live_state(
            &state,
            false,
            true,
            crate::extension_store::transport::ExtensionWakeScope::RequireRunningAll,
        )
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
    body["syncReport"] = json!({
        "synced": synced_instances,
        "skippedOffline": skipped_offline,
        "failed": failed_instances,
    });
    Ok(no_store(body))
}
