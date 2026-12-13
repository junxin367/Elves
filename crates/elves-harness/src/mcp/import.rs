//! 统一 MCP 管理从实例批量导入与跨实例配置一致化覆盖动作处理（`import`）。
use std::collections::{BTreeMap, HashSet};

use axum::response::Response;
use futures_util::future::join_all;
use serde_json::{Value, json};

use crate::HarnessAuthorization;

use crate::extension_store::http::{
    ExtensionImportHandler, ExtensionRequestCtx, check_instance_revision_conflict,
    desktop_management_allowed, failed_instance_item, no_store, offline_skip_item,
    parse_expected_instance_revisions, require_registry_revision,
};

use super::driver;
use super::model::{
    self, McpError, McpServer, McpTransport, NativeInstanceSnapshot, RegistryDocument,
    validate_server_id,
};
use super::reconcile::entry_drifted_from_registry;
use super::registry;
use super::transport::write_instance_entry;
use super::{
    McpEndpoint, build_matrix_json, load_live_state, load_live_state_for_write, mcp_store,
    merge_missing_backend_extras, notify_mcp_mutated, post_commit_read_error,
};

const MISSING_REGISTRY_REV_MSG: &str = "缺少统一 MCP 仓库版本号，请重新读取后重试";

impl ExtensionImportHandler for McpEndpoint {
    async fn handle_import(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        handle_import(ctx, payload).await
    }
}

fn collect_imported_servers(
    items: &[Value],
    existing_doc: &RegistryDocument,
    snapshots: &[NativeInstanceSnapshot],
    expected_instance_revs: &BTreeMap<String, String>,
) -> Result<Vec<McpServer>, McpError> {
    let mut imported: Vec<McpServer> = Vec::new();
    let mut seen_import_ids: HashSet<String> = HashSet::new();
    for item in items {
        let id = item["id"].as_str().map(str::trim).unwrap_or_default();
        validate_server_id(id)?;
        if !seen_import_ids.insert(id.to_owned()) {
            continue;
        }
        let source_id = item["sourceInstanceId"]
            .as_str()
            .map(str::trim)
            .unwrap_or_default();
        // 仅当调用方未指定 sourceInstanceId 时才自动回退任意在线实例；指定源失效时必须报 409，绝不悄悄换源。
        let source_snap = if source_id.is_empty() {
            snapshots
                .iter()
                .find(|s| s.available && s.entries.contains_key(id))
        } else {
            snapshots
                .iter()
                .find(|s| s.available && s.target.id == source_id && s.entries.contains_key(id))
        }
        .ok_or_else(|| {
            McpError::revision_conflict(
                (!source_id.is_empty()).then(|| source_id.to_owned()),
                format!("源实例中已无法读取「{id}」，请重新读取核对"),
            )
        })?;
        check_instance_revision_conflict::<McpError>(
            &source_snap.target.id,
            &source_snap.target.label,
            &source_snap.revision,
            expected_instance_revs,
            "配置文件",
            "导入",
        )?;
        let mut srv = source_snap.entries[id].server.clone();
        // 若同时在多个后端存在同名原生配置，合并各后端专有 extras 避免丢失未知扩展字段。
        for snap in snapshots {
            if !snap.available {
                continue;
            }
            if let Some(other) = snap.entries.get(id) {
                merge_missing_backend_extras(&mut srv.backend_extras, &other.server.backend_extras);
            }
        }
        // 覆盖已纳管差异项时保留离线/未开启后端的专有 extras。
        if let Some(prev) = existing_doc.servers.get(id) {
            merge_missing_backend_extras(&mut srv.backend_extras, &prev.backend_extras);
        }
        model::validate_server(&srv)?;
        imported.push(srv);
    }
    Ok(imported)
}

fn plan_import_sync_tasks(
    imported: &[McpServer],
    snapshots: &[NativeInstanceSnapshot],
    expected_instance_revs: &BTreeMap<String, String>,
) -> Result<(Vec<(usize, usize)>, Vec<Value>), McpError> {
    // 用户要求（2026-12-09）：不同实例的 MCP 配置不允许不一致，所有实例共用同一份配置。
    // 两阶段导入同步：先预校验所有已开启该 MCP 且当前配置与所选来源不一致的在线实例 revision 与 WSL 投影兼容性，
    // 再提交统一仓库并同步覆盖其他已开启的在线实例（离线实例明示于 syncReport.skippedOffline）。
    let mut sync_tasks: Vec<(usize, usize)> = Vec::new();
    let mut skipped_offline: Vec<Value> = Vec::new();
    let mut seen_offline: HashSet<String> = HashSet::new();
    for (srv_idx, srv) in imported.iter().enumerate() {
        for (snap_idx, snap) in snapshots.iter().enumerate() {
            if !snap.available {
                if seen_offline.insert(snap.target.id.clone()) {
                    skipped_offline.push(offline_skip_item(
                        &snap.target.id,
                        &snap.target.label,
                        snap.error.as_deref(),
                    ));
                }
                continue;
            }
            let Some(native) = snap.entries.get(&srv.id) else {
                continue;
            };
            if !native.enabled {
                continue;
            }
            if !entry_drifted_from_registry(
                srv,
                &native.server,
                &snap.target.backend,
                snap.target.is_wsl,
            ) {
                continue;
            }
            check_instance_revision_conflict::<McpError>(
                &snap.target.id,
                &snap.target.label,
                &snap.revision,
                expected_instance_revs,
                "配置文件",
                "导入",
            )?;
            if snap.target.is_wsl && srv.transport == McpTransport::Stdio {
                let _ = driver::project_stdio_for_target(srv, true)?;
            }
            sync_tasks.push((srv_idx, snap_idx));
        }
    }
    Ok((sync_tasks, skipped_offline))
}

async fn execute_import_sync_tasks(
    imported: &[McpServer],
    snapshots: &[NativeInstanceSnapshot],
    sync_tasks: Vec<(usize, usize)>,
    authorization: &HarnessAuthorization,
) -> (Vec<String>, Vec<Value>) {
    // 按目标实例维度分组并发同步覆盖（跨实例完全并发，同一实例内按任务顺序链式传递最新 revision 避免自撞 409）。
    let mut tasks_by_snap: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (srv_idx, snap_idx) in sync_tasks {
        tasks_by_snap.entry(snap_idx).or_default().push(srv_idx);
    }

    let per_instance_outcomes =
        join_all(tasks_by_snap.into_iter().map(|(snap_idx, srv_indices)| {
            let snap = &snapshots[snap_idx];
            async move {
                let mut live_rev = snap.revision.clone();
                let mut any_synced = false;
                let mut first_err: Option<McpError> = None;
                for srv_idx in srv_indices {
                    let srv = &imported[srv_idx];
                    match write_instance_entry(
                        &snap.target,
                        &srv.id,
                        Some(srv),
                        &live_rev,
                        authorization,
                    )
                    .await
                    {
                        Ok(written) => {
                            live_rev = written.revision;
                            any_synced = true;
                        }
                        Err(err) => {
                            let abort_inst =
                                err.outcome_unknown || err.error_code == Some("revisionConflict");
                            if first_err.is_none() {
                                first_err = Some(err);
                            }
                            if abort_inst {
                                break;
                            }
                        }
                    }
                }
                (
                    snap.target.id.clone(),
                    snap.target.label.clone(),
                    any_synced,
                    first_err,
                )
            }
        }))
        .await;

    let mut synced_instances: Vec<String> = Vec::new();
    let mut failed_instances: Vec<Value> = Vec::new();
    for (inst_id, label, any_synced, err_opt) in per_instance_outcomes {
        if any_synced {
            synced_instances.push(inst_id.clone());
        }
        if let Some(err) = err_opt {
            failed_instances.push(failed_instance_item(inst_id, label, err.message.clone()));
        }
    }
    (synced_instances, failed_instances)
}

async fn handle_import(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, McpError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if !desktop_management_allowed(&state, &device, read_only) {
        return Err(McpError::new(
            403,
            "仅 Elves 本机可写端支持从实例导入 MCP 服务",
        ));
    }
    let items = payload["items"]
        .as_array()
        .filter(|arr| !arr.is_empty() && arr.len() <= model::MAX_SERVERS)
        .ok_or_else(|| McpError::new(400, "请选择至少 1 个待导入的 MCP 服务"))?;
    let expected_registry_rev = require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;
    let expected_instance_revs = parse_expected_instance_revisions(payload);

    let _write_guard = mcp_store().write_registry().await;
    let authorization = state.controller.authorization(device, Some("mcpSettings"));
    authorization
        .check()
        .await
        .map_err(super::super::authorization_error)?;

    let (existing_doc, existing_rev, snapshots) = load_live_state_for_write(&state).await?;
    if existing_rev != expected_registry_rev {
        return Err(McpError::revision_conflict(
            None,
            "统一 MCP 仓库已被其他窗口更新，请重新读取核对",
        ));
    }

    let imported =
        collect_imported_servers(items, &existing_doc, &snapshots, &expected_instance_revs)?;
    let (sync_tasks, skipped_offline) =
        plan_import_sync_tasks(&imported, &snapshots, &expected_instance_revs)?;

    // 开始提交导入与并发同步覆盖前先失效热缓存。
    mcp_store().invalidate(&state.controller.state_dir);
    let imported_count = imported.len();
    let imported_for_registry = imported.clone();
    registry::mutate_checked(
        &state.controller.state_dir,
        &existing_rev,
        &authorization,
        move |doc| {
            for srv in imported_for_registry {
                doc.servers.insert(srv.id.clone(), srv);
            }
            Ok(())
        },
    )
    .await?;

    let (synced_instances, failed_instances) =
        execute_import_sync_tasks(&imported, &snapshots, sync_tasks, &authorization).await;

    notify_mcp_mutated(&state, true);

    let (doc_after, rev_after, snapshots_after, seq) = load_live_state(&state, false)
        .await
        .map_err(post_commit_read_error)?;
    let mut body = build_matrix_json(
        &doc_after,
        &rev_after,
        &snapshots_after,
        seq,
        is_desktop,
        read_only,
    );
    body["importedCount"] = json!(imported_count);
    body["syncReport"] = json!({
        "synced": synced_instances,
        "skippedOffline": skipped_offline,
        "failed": failed_instances,
    });
    Ok(no_store(body))
}
