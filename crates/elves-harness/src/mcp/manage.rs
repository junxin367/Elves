//! 统一 MCP 管理新增/编辑与删除动作处理（`upsert`、`delete`）。
use std::collections::{BTreeMap, HashSet};

use axum::response::Response;
use serde_json::Value;
use tokio::sync::RwLockWriteGuard;

use crate::HarnessAuthorization;
use crate::extension_store::{actions, http};

use super::model::{
    McpError, McpServer, NativeInstanceSnapshot, RegistryDocument, parse_server_input,
    validate_server_id,
};
use super::reconcile::preflight_mcp_target_snapshot;
use super::registry;
use super::transport::write_instance_entries_batch;
use super::{
    McpEndpoint, build_matrix_json, load_live_state, mcp_store, merge_missing_backend_extras,
    notify_mcp_mutated, post_commit_read_error,
};

const MISSING_REGISTRY_REV_MSG: &str = "缺少统一 MCP 仓库版本号，请重新读取后重试";
const REGISTRY_CONFLICT_MSG: &str = "统一 MCP 仓库已被其他窗口更新，请重新读取核对";

impl http::ExtensionManageHandler for McpEndpoint {
    async fn handle_upsert(
        ctx: http::ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        handle_upsert(ctx, payload).await
    }

    async fn handle_delete(
        ctx: http::ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        handle_delete(ctx, payload).await
    }
}

pub(super) type McpWriteBaseline = (RegistryDocument, String, Vec<NativeInstanceSnapshot>, u64);

pub(super) async fn acquire_mcp_write_baseline(
    ctx: &http::ExtensionRequestCtx,
    expected_registry_rev: &str,
    wake_scope: crate::extension_store::transport::ExtensionWakeScope,
) -> Result<
    (
        RwLockWriteGuard<'static, ()>,
        HarnessAuthorization,
        McpWriteBaseline,
    ),
    McpError,
> {
    actions::acquire_write_baseline(
        mcp_store(),
        ctx,
        "mcpSettings",
        expected_registry_rev,
        REGISTRY_CONFLICT_MSG,
        load_live_state(&ctx.state, false, false, wake_scope),
        |(_, rev, _, _)| rev.as_str(),
    )
    .await
}

pub(super) async fn finish_mcp_mutation(
    ctx: &http::ExtensionRequestCtx,
    imported_count: Option<usize>,
    sync_report: Option<actions::SyncReport>,
) -> Result<Response, McpError> {
    notify_mcp_mutated(&ctx.state, true);
    // OPT-046（R2-MUST-1）：写后回读统一走 RequireRunning，刚唤醒的目标实例已 Running，无关停机 WSL 保持零唤醒。
    let (doc_after, rev_after, snapshots_after, seq) = load_live_state(
        &ctx.state,
        false,
        true,
        crate::extension_store::transport::ExtensionWakeScope::RequireRunningAll,
    )
    .await
    .map_err(post_commit_read_error)?;
    let body = build_matrix_json(
        &doc_after,
        &rev_after,
        &snapshots_after,
        seq,
        ctx.is_desktop,
        ctx.read_only,
    );
    Ok(actions::build_post_commit_response(
        body,
        imported_count,
        sync_report,
    ))
}

fn plan_upsert_targets(
    mode: &str,
    server: &McpServer,
    snapshots: &[NativeInstanceSnapshot],
    requested_instances: Option<Vec<String>>,
    expected_instance_revs: &BTreeMap<String, String>,
) -> Result<(Vec<NativeInstanceSnapshot>, Vec<Value>), McpError> {
    // 写入仓库前先预校验所有在线待同步目标实例的 revision 与 WSL 路径兼容，尽量避免半成功：
    // - create：按前端勾选的 enabledInstances（去重，防重复写入引发假 409）；
    // - update：自动同步更新该 MCP 当前已勾选且在线的实例，所有离线实例记录到 skippedOffline 明示用户。
    let mut online_targets = Vec::new();
    let mut skipped_offline = Vec::new();
    match mode {
        "create" => {
            let mut seen_ids = HashSet::new();
            for inst_id in requested_instances.unwrap_or_default() {
                if !seen_ids.insert(inst_id.clone()) {
                    continue;
                }
                let Some(snap) = snapshots.iter().find(|s| s.target.id == inst_id) else {
                    continue;
                };
                if preflight_mcp_target_snapshot(
                    snap,
                    server,
                    expected_instance_revs,
                    "保存",
                    &mut skipped_offline,
                    None,
                    |_| true,
                )? {
                    online_targets.push(snap.clone());
                }
            }
        }
        _ => {
            for snap in snapshots {
                if preflight_mcp_target_snapshot(
                    snap,
                    server,
                    expected_instance_revs,
                    "保存",
                    &mut skipped_offline,
                    None,
                    |s| s.entries.get(&server.id).is_some_and(|entry| entry.enabled),
                )? {
                    online_targets.push(snap.clone());
                }
            }
        }
    }
    Ok((online_targets, skipped_offline))
}

async fn run_manage_instance_writes<'a>(
    snapshots: impl IntoIterator<Item = &'a NativeInstanceSnapshot>,
    id: &str,
    server: Option<&McpServer>,
    authorization: &HarnessAuthorization,
) -> (Vec<String>, Vec<Value>) {
    // 外层已持统一仓库写锁，并发写入各在线目标实例（不额外加单实例锁）。
    let results = write_instance_entries_batch(snapshots, id, server, false, authorization).await;
    let mut succeeded = Vec::new();
    let mut failed = Vec::new();
    for (inst_id, label, res) in results {
        match res {
            Ok(_) => succeeded.push(inst_id),
            Err(err) => failed.push(http::failed_instance_item(
                inst_id,
                label,
                err.message.clone(),
            )),
        }
    }
    (succeeded, failed)
}

async fn handle_upsert(
    ctx: http::ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, McpError> {
    ctx.require_desktop_management("仅 Elves 本机可写端支持新增或编辑 MCP 服务")?;
    let mode = actions::parse_upsert_mode(payload)?;
    let mut server = parse_server_input(&payload["server"])?;
    let actions::UpsertTargetMeta {
        expected_registry_rev,
        expected_instance_revs,
        requested_instances,
    } = actions::parse_upsert_target_meta(payload, MISSING_REGISTRY_REV_MSG)?;

    let wake_scope = crate::extension_store::transport::ExtensionWakeScope::for_upsert(
        mode,
        requested_instances.as_deref(),
    );
    let (_write_guard, authorization, (existing_doc, existing_rev, snapshots, _)) =
        acquire_mcp_write_baseline(&ctx, expected_registry_rev, wake_scope).await?;
    if mode == "create" && existing_doc.servers.contains_key(&server.id) {
        return Err(McpError::new(
            409,
            format!(
                "已存在名为「{}」的 MCP 服务，请更换名称或直接编辑",
                server.id
            ),
        ));
    }
    if mode == "update" {
        let Some(prev) = existing_doc.servers.get(&server.id) else {
            return Err(McpError::new(
                404,
                format!("MCP 服务「{}」已不存在，请重新读取", server.id),
            ));
        };
        // 保留之前导入留存的原生后端扩展键，防止编辑基础字段时丢弃未知原生配置。
        merge_missing_backend_extras(&mut server.backend_extras, &prev.backend_extras);
    }

    let (online_targets, skipped_offline) = plan_upsert_targets(
        mode,
        &server,
        &snapshots,
        requested_instances,
        &expected_instance_revs,
    )?;

    // 开始提交统一仓库与并发同步前先失效热缓存，防止窗口期内并发只读命中旧快照。
    mcp_store().invalidate(&ctx.state.controller.state_dir);
    let server_clone = server.clone();
    registry::mutate_checked(
        &ctx.state.controller.state_dir,
        &existing_rev,
        &authorization,
        move |doc| {
            doc.servers.insert(server_clone.id.clone(), server_clone);
            Ok(())
        },
    )
    .await?;

    let (synced, failed) =
        run_manage_instance_writes(&online_targets, &server.id, Some(&server), &authorization)
            .await;

    finish_mcp_mutation(
        &ctx,
        None,
        Some(actions::SyncReport {
            synced,
            skipped_offline,
            failed,
        }),
    )
    .await
}

fn plan_delete_targets<'a>(
    id: &str,
    snapshots: &'a [NativeInstanceSnapshot],
    expected_instance_revs: &BTreeMap<String, String>,
) -> Result<(Vec<&'a NativeInstanceSnapshot>, Vec<Value>), McpError> {
    // 两阶段删除：先完成全部目标实例 revision 预校验，全部通过后再先提交统一仓库删除、
    // 再清理各实例原生配置（与 upsert 顺序一致，杜绝原生已删但仓库提交失败引发假 notSent: true）。
    let mut to_clean = Vec::new();
    let mut skipped_offline = Vec::new();
    for snap in snapshots {
        if !snap.available {
            skipped_offline.push(http::offline_skip_item(
                &snap.target.id,
                &snap.target.label,
                snap.error.as_deref(),
            ));
            continue;
        }
        if !snap.entries.contains_key(id) {
            continue;
        }
        http::check_instance_revision_conflict::<McpError>(
            &snap.target.id,
            &snap.target.label,
            &snap.revision,
            expected_instance_revs,
            "配置文件",
            "删除",
        )?;
        to_clean.push(snap);
    }
    Ok((to_clean, skipped_offline))
}

async fn handle_delete(
    ctx: http::ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, McpError> {
    ctx.require_desktop_management("仅 Elves 本机可写端支持删除 MCP 服务")?;
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    validate_server_id(id)?;
    let expected_registry_rev = http::require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;
    let expected_instance_revs = http::parse_expected_instance_revisions(payload);

    let (_write_guard, authorization, (existing_doc, existing_rev, snapshots, _)) =
        acquire_mcp_write_baseline(
            &ctx,
            expected_registry_rev,
            crate::extension_store::transport::ExtensionWakeScope::RequireRunningAll,
        )
        .await?;
    if !existing_doc.servers.contains_key(id) {
        return Err(McpError::new(404, "该 MCP 服务已不存在，请重新读取"));
    }

    let (to_clean, skipped_offline) = plan_delete_targets(id, &snapshots, &expected_instance_revs)?;

    // 开始删除统一仓库条目与清理实例前先失效热缓存。
    mcp_store().invalidate(&ctx.state.controller.state_dir);
    let id_owned = id.to_owned();
    registry::mutate_checked(
        &ctx.state.controller.state_dir,
        &existing_rev,
        &authorization,
        move |doc| {
            doc.servers.remove(&id_owned);
            Ok(())
        },
    )
    .await?;

    let (synced, failed) = run_manage_instance_writes(to_clean, id, None, &authorization).await;

    finish_mcp_mutation(
        &ctx,
        None,
        Some(actions::SyncReport {
            synced,
            skipped_offline,
            failed,
        }),
    )
    .await
}
