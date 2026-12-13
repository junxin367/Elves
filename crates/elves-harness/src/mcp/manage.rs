//! 统一 MCP 管理新增/编辑与删除动作处理（`upsert`、`delete`）。
use std::collections::{BTreeMap, HashSet};

use axum::response::Response;
use futures_util::future::join_all;
use serde_json::{Value, json};

use crate::HarnessAuthorization;

use crate::extension_store::http::{
    ExtensionManageHandler, ExtensionRequestCtx, check_instance_revision_conflict,
    desktop_management_allowed, failed_instance_item, no_store, offline_skip_item,
    parse_expected_instance_revisions, require_registry_revision,
};

use super::driver;
use super::model::{
    McpError, McpServer, McpTransport, NativeInstanceSnapshot, parse_server_input,
    validate_server_id,
};
use super::registry;
use super::transport::write_instance_entry;
use super::{
    McpEndpoint, build_matrix_json, load_live_state, load_live_state_for_write, mcp_store,
    merge_missing_backend_extras, notify_mcp_mutated, post_commit_read_error,
};

const MISSING_REGISTRY_REV_MSG: &str = "缺少统一 MCP 仓库版本号，请重新读取后重试";

impl ExtensionManageHandler for McpEndpoint {
    async fn handle_upsert(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        handle_upsert(ctx, payload).await
    }

    async fn handle_delete(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, McpError> {
        handle_delete(ctx, payload).await
    }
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
                if !snap.available {
                    skipped_offline.push(offline_skip_item(
                        &snap.target.id,
                        &snap.target.label,
                        snap.error.as_deref(),
                    ));
                    continue;
                }
                check_instance_revision_conflict::<McpError>(
                    &snap.target.id,
                    &snap.target.label,
                    &snap.revision,
                    expected_instance_revs,
                    "配置文件",
                    "保存",
                )?;
                if snap.target.is_wsl && server.transport == McpTransport::Stdio {
                    let _ = driver::project_stdio_for_target(server, true)?;
                }
                online_targets.push(snap.clone());
            }
        }
        _ => {
            for snap in snapshots {
                if !snap.available {
                    skipped_offline.push(offline_skip_item(
                        &snap.target.id,
                        &snap.target.label,
                        snap.error.as_deref(),
                    ));
                    continue;
                }
                if !snap
                    .entries
                    .get(&server.id)
                    .is_some_and(|entry| entry.enabled)
                {
                    continue;
                }
                check_instance_revision_conflict::<McpError>(
                    &snap.target.id,
                    &snap.target.label,
                    &snap.revision,
                    expected_instance_revs,
                    "配置文件",
                    "保存",
                )?;
                if snap.target.is_wsl && server.transport == McpTransport::Stdio {
                    let _ = driver::project_stdio_for_target(server, true)?;
                }
                online_targets.push(snap.clone());
            }
        }
    }
    Ok((online_targets, skipped_offline))
}

async fn sync_upsert_instances(
    server: &McpServer,
    online_targets: &[NativeInstanceSnapshot],
    authorization: &HarnessAuthorization,
) -> (Vec<String>, Vec<Value>) {
    // 并发同步更新全部在线目标实例，避免多实例/WSL 逐个串行等待。
    let sync_results = join_all(online_targets.iter().map(|snap| async move {
        let res = write_instance_entry(
            &snap.target,
            &server.id,
            Some(server),
            &snap.revision,
            authorization,
        )
        .await;
        (snap.target.id.clone(), snap.target.label.clone(), res)
    }))
    .await;

    let mut synced_instances = Vec::new();
    let mut failed_instances = Vec::new();
    for (inst_id, label, res) in sync_results {
        match res {
            Ok(_) => synced_instances.push(inst_id),
            Err(err) => {
                failed_instances.push(failed_instance_item(inst_id, label, err.message.clone()))
            }
        }
    }
    (synced_instances, failed_instances)
}

async fn handle_upsert(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, McpError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if !desktop_management_allowed(&state, &device, read_only) {
        return Err(McpError::new(
            403,
            "仅 Elves 本机可写端支持新增或编辑 MCP 服务",
        ));
    }
    let mode = payload["mode"].as_str().unwrap_or("create");
    if !matches!(mode, "create" | "update") {
        return Err(McpError::new(400, "保存模式仅支持 create 或 update"));
    }
    let mut server = parse_server_input(&payload["server"])?;
    let expected_registry_rev = require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;
    let expected_instance_revs = parse_expected_instance_revisions(payload);
    let requested_instances = payload
        .get("enabledInstances")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        });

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
    mcp_store().invalidate(&state.controller.state_dir);
    let server_clone = server.clone();
    registry::mutate_checked(
        &state.controller.state_dir,
        &existing_rev,
        &authorization,
        move |doc| {
            doc.servers.insert(server_clone.id.clone(), server_clone);
            Ok(())
        },
    )
    .await?;

    let (synced_instances, failed_instances) =
        sync_upsert_instances(&server, &online_targets, &authorization).await;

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
    body["syncReport"] = json!({
        "synced": synced_instances,
        "skippedOffline": skipped_offline,
        "failed": failed_instances,
    });
    Ok(no_store(body))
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
            skipped_offline.push(offline_skip_item(
                &snap.target.id,
                &snap.target.label,
                snap.error.as_deref(),
            ));
            continue;
        }
        if !snap.entries.contains_key(id) {
            continue;
        }
        check_instance_revision_conflict::<McpError>(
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

async fn clean_delete_instances(
    id: &str,
    to_clean: Vec<&NativeInstanceSnapshot>,
    authorization: &HarnessAuthorization,
) -> (Vec<String>, Vec<Value>) {
    // 并发清理各在线目标实例原生配置。
    let clean_results = join_all(to_clean.into_iter().map(|snap| async move {
        let res = write_instance_entry(&snap.target, id, None, &snap.revision, authorization).await;
        (snap.target.id.clone(), snap.target.label.clone(), res)
    }))
    .await;

    let mut cleaned = Vec::new();
    let mut failed = Vec::new();
    for (inst_id, label, res) in clean_results {
        match res {
            Ok(_) => cleaned.push(inst_id),
            Err(err) => failed.push(failed_instance_item(inst_id, label, err.message.clone())),
        }
    }
    (cleaned, failed)
}

async fn handle_delete(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, McpError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if !desktop_management_allowed(&state, &device, read_only) {
        return Err(McpError::new(403, "仅 Elves 本机可写端支持删除 MCP 服务"));
    }
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    validate_server_id(id)?;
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
    if !existing_doc.servers.contains_key(id) {
        return Err(McpError::new(404, "该 MCP 服务已不存在，请重新读取"));
    }

    let (to_clean, skipped_offline) = plan_delete_targets(id, &snapshots, &expected_instance_revs)?;

    // 开始删除统一仓库条目与清理实例前先失效热缓存。
    mcp_store().invalidate(&state.controller.state_dir);
    let id_owned = id.to_owned();
    registry::mutate_checked(
        &state.controller.state_dir,
        &existing_rev,
        &authorization,
        move |doc| {
            doc.servers.remove(&id_owned);
            Ok(())
        },
    )
    .await?;

    let (cleaned, failed) = clean_delete_instances(id, to_clean, &authorization).await;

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
    body["syncReport"] = json!({
        "synced": cleaned,
        "skippedOffline": skipped_offline,
        "failed": failed,
    });
    Ok(no_store(body))
}
