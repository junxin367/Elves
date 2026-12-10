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
use futures_util::future::join_all;
use serde_json::{Value, json};

use super::extension_store::{
    ExtensionStoreCoordinator, batch_failure_item, dedup_toggle_batch_targets, sorted_sidebar_key,
    with_snapshot_seq,
};
use super::{RejectReason, WebState, authorized, preferences};

pub(crate) mod driver;
pub(crate) mod model;
pub(crate) mod reconcile;
pub(crate) mod registry;
#[cfg(test)]
mod tests;
pub(crate) mod transport;

use driver::render_native_previews;
use model::{McpError, McpServer, parse_server_input, validate_server_id};
use reconcile::{build_matrix_response, entry_drifted_from_registry};
use transport::{read_all_snapshots, resolve_targets, write_instance_entry};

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
    let snapshot = state.controller.shared_settings.snapshot().await.ok()?;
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
        .access_policy
        .read()
        .unwrap_or_else(|e| e.into_inner());
    let is_desktop = state.desktop && device.key_id == super::desktop::DEVICE_KEY_ID;
    let read_only = !state.desktop && policy.read_only;
    let action = payload["action"].as_str().unwrap_or("read");

    match action {
        "read" => {
            let force = payload["force"].as_bool().unwrap_or(false);
            let (live, seq) = load_live_state_cached(&state, force).await?;
            // 慢速环境探测完成后返回前再次校验设备授权，防止已吊销设备拿到活态快照。
            state
                .controller
                .authorization(device, None)
                .check()
                .await
                .map_err(super::authorization_error)?;
            Ok(no_store(with_snapshot_seq(
                build_matrix_response(&live.doc, &live.rev, &live.snapshots, is_desktop, read_only),
                seq,
            )))
        }
        "preview" => {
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
                .map_err(super::authorization_error)?;
            Ok(no_store(json!({
                "ok": true,
                "id": server.id,
                "previews": render_native_previews(&server, is_wsl_preview),
            })))
        }
        "toggle" => {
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
            let expected_registry_rev = require_registry_revision(&payload)?;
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
                .map_err(super::authorization_error)?;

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
                .ok_or_else(|| McpError::new(404, "该 MCP 服务已不在统一列表中，请重新读取"))?;

            let environments = preferences::detect(&state.controller.state_dir, false).await;
            let sidebar_ids = enabled_sidebar_ids(&state).await;
            let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
            let targets = resolve_targets(&environments, sidebar_ids.as_ref());
            let target = targets
                .iter()
                .find(|t| t.id == instance_id)
                .ok_or_else(|| McpError::new(404, "目标会话实例当前不可用，请重新读取"))?;

            let written = match write_instance_entry(
                target,
                id,
                enabled.then_some(server),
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

            let patched = written.snapshot.and_then(|snap| {
                patch_read_cache_instances(
                    &state.controller.state_dir,
                    sidebar_key.as_ref(),
                    &current_registry_rev,
                    vec![snap],
                )
            });

            if let Some((patched_live, seq)) = patched {
                notify_mcp_mutated(&state, false);
                Ok(no_store(with_snapshot_seq(
                    build_matrix_response(
                        &patched_live.doc,
                        &patched_live.rev,
                        &patched_live.snapshots,
                        is_desktop,
                        read_only,
                    ),
                    seq,
                )))
            } else {
                notify_mcp_mutated(&state, true);
                let (doc_after, rev_after, snapshots_after, seq) = load_live_state(&state, false)
                    .await
                    .map_err(post_commit_read_error)?;
                Ok(no_store(with_snapshot_seq(
                    build_matrix_response(
                        &doc_after,
                        &rev_after,
                        &snapshots_after,
                        is_desktop,
                        read_only,
                    ),
                    seq,
                )))
            }
        }
        "toggleBatch" => {
            if read_only {
                return Err(McpError::new(403, "当前为只读访问，无法修改 MCP 开关"));
            }
            let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
            validate_server_id(id)?;
            let enabled = payload["enabled"]
                .as_bool()
                .ok_or_else(|| McpError::new(400, "开关状态必须为布尔值"))?;
            let expected_registry_rev = require_registry_revision(&payload)?;
            let dedup_targets =
                dedup_toggle_batch_targets(&payload, "批量开关项缺少目标实例配置文件版本号")
                    .map_err(|(code, msg)| McpError::new(code, msg))?;

            // 批量跨实例并发切换：持统一仓库读锁，各实例独立加单实例锁后经 join_all 并发执行。
            let _registry_guard = mcp_store().read_registry().await;
            let authorization = state.controller.authorization(device, Some("mcpSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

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
                .ok_or_else(|| McpError::new(404, "该 MCP 服务已不在统一列表中，请重新读取"))?;

            let environments = preferences::detect(&state.controller.state_dir, false).await;
            let sidebar_ids = enabled_sidebar_ids(&state).await;
            let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
            let resolved_targets = resolve_targets(&environments, sidebar_ids.as_ref());
            let target_by_id: HashMap<&str, &model::InstanceTarget> = resolved_targets
                .iter()
                .map(|t| (t.id.as_str(), t))
                .collect();

            let outcomes = join_all(dedup_targets.into_iter().map(|(inst_id, expected_rev)| {
                let target_opt = target_by_id.get(inst_id.as_str()).copied();
                let auth_ref = &authorization;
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
                        write_instance_entry(target, id, server_opt, &expected_rev, auth_ref).await;
                    (target.id.clone(), target.label.clone(), res)
                }
            }))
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
                let patched = if failed.is_empty() && all_succeeded_have_snapshots {
                    patch_read_cache_instances(
                        &state.controller.state_dir,
                        sidebar_key.as_ref(),
                        &current_registry_rev,
                        updated_snapshots,
                    )
                } else {
                    None
                };
                if let Some((patched_live, seq)) = patched {
                    notify_mcp_mutated(&state, false);
                    with_snapshot_seq(
                        build_matrix_response(
                            &patched_live.doc,
                            &patched_live.rev,
                            &patched_live.snapshots,
                            is_desktop,
                            read_only,
                        ),
                        seq,
                    )
                } else {
                    notify_mcp_mutated(&state, true);
                    let (doc_after, rev_after, snapshots_after, seq) =
                        load_live_state(&state, false)
                            .await
                            .map_err(post_commit_read_error)?;
                    with_snapshot_seq(
                        build_matrix_response(
                            &doc_after,
                            &rev_after,
                            &snapshots_after,
                            is_desktop,
                            read_only,
                        ),
                        seq,
                    )
                }
            } else {
                // 全部失败时先失效缓存并实时重扫，避免 revisionConflict / outcomeUnknown 返回陈旧缓存。
                mcp_store().invalidate(&state.controller.state_dir);
                let (doc_after, rev_after, snapshots_after, seq) = load_live_state(&state, false)
                    .await
                    .map_err(post_commit_read_error)?;
                with_snapshot_seq(
                    build_matrix_response(
                        &doc_after,
                        &rev_after,
                        &snapshots_after,
                        is_desktop,
                        read_only,
                    ),
                    seq,
                )
            };
            body_json["batchReport"] = json!({
                "succeeded": succeeded,
                "failed": failed,
            });
            Ok(no_store(body_json))
        }
        "upsert" => {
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
            let expected_registry_rev = require_registry_revision(&payload)?;
            let expected_instance_revs: BTreeMap<String, String> = payload
                .get("expectedInstanceRevisions")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                        .collect()
                })
                .unwrap_or_default();
            let requested_instances: Option<Vec<String>> = payload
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
                .map_err(super::authorization_error)?;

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
                if server.backend_extras.codex.is_empty() {
                    server.backend_extras.codex = prev.backend_extras.codex.clone();
                }
                if server.backend_extras.claude.is_empty() {
                    server.backend_extras.claude = prev.backend_extras.claude.clone();
                }
                if server.backend_extras.antigravity.is_empty() {
                    server.backend_extras.antigravity = prev.backend_extras.antigravity.clone();
                }
            }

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
                            skipped_offline.push(json!({
                                "instanceId": snap.target.id,
                                "label": snap.target.label,
                                "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
                            }));
                            continue;
                        }
                        if let Some(exp) = expected_instance_revs.get(&inst_id)
                            && !exp.is_empty()
                            && exp != &snap.revision
                        {
                            return Err(McpError::revision_conflict(
                                Some(snap.target.id.clone()),
                                format!(
                                    "{} 配置文件已在外部变化，请重新读取核对后再保存",
                                    snap.target.label
                                ),
                            ));
                        }
                        if snap.target.is_wsl && server.transport == model::McpTransport::Stdio {
                            let _ = driver::project_stdio_for_target(&server, true)?;
                        }
                        online_targets.push(snap.clone());
                    }
                }
                _ => {
                    for snap in &snapshots {
                        if !snap.available {
                            skipped_offline.push(json!({
                                "instanceId": snap.target.id,
                                "label": snap.target.label,
                                "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
                            }));
                            continue;
                        }
                        if !snap
                            .entries
                            .get(&server.id)
                            .is_some_and(|entry| entry.enabled)
                        {
                            continue;
                        }
                        if let Some(exp) = expected_instance_revs.get(&snap.target.id)
                            && !exp.is_empty()
                            && exp != &snap.revision
                        {
                            return Err(McpError::revision_conflict(
                                Some(snap.target.id.clone()),
                                format!(
                                    "{} 配置文件已在外部变化，请重新读取核对后再保存",
                                    snap.target.label
                                ),
                            ));
                        }
                        if snap.target.is_wsl && server.transport == model::McpTransport::Stdio {
                            let _ = driver::project_stdio_for_target(&server, true)?;
                        }
                        online_targets.push(snap.clone());
                    }
                }
            }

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

            // 并发同步更新全部在线目标实例，避免多实例/WSL 逐个串行等待。
            let sync_results = join_all(online_targets.iter().map(|snap| {
                let auth_ref = &authorization;
                let server_ref = &server;
                async move {
                    let res = write_instance_entry(
                        &snap.target,
                        &server_ref.id,
                        Some(server_ref),
                        &snap.revision,
                        auth_ref,
                    )
                    .await;
                    (snap.target.id.clone(), snap.target.label.clone(), res)
                }
            }))
            .await;
            let mut synced_instances = Vec::new();
            let mut failed_instances = Vec::new();
            for (inst_id, label, res) in sync_results {
                match res {
                    Ok(_) => synced_instances.push(inst_id),
                    Err(err) => failed_instances.push(json!({
                        "instanceId": inst_id,
                        "label": label,
                        "message": err.message,
                    })),
                }
            }

            notify_mcp_mutated(&state, true);

            let (doc_after, rev_after, snapshots_after, seq) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body = with_snapshot_seq(
                build_matrix_response(
                    &doc_after,
                    &rev_after,
                    &snapshots_after,
                    is_desktop,
                    read_only,
                ),
                seq,
            );
            body["syncReport"] = json!({
                "synced": synced_instances,
                "skippedOffline": skipped_offline,
                "failed": failed_instances,
            });
            Ok(no_store(body))
        }
        "delete" => {
            if !desktop_management_allowed(&state, &device, read_only) {
                return Err(McpError::new(403, "仅 Elves 本机可写端支持删除 MCP 服务"));
            }
            let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
            validate_server_id(id)?;
            let expected_registry_rev = require_registry_revision(&payload)?;
            let expected_instance_revs: BTreeMap<String, String> = payload
                .get("expectedInstanceRevisions")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                        .collect()
                })
                .unwrap_or_default();

            let _write_guard = mcp_store().write_registry().await;
            let authorization = state.controller.authorization(device, Some("mcpSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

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

            // 两阶段删除：先完成全部目标实例 revision 预校验，全部通过后再先提交统一仓库删除、
            // 再清理各实例原生配置（与 upsert 顺序一致，杜绝原生已删但仓库提交失败引发假 notSent: true）。
            let mut to_clean = Vec::new();
            let mut skipped_offline = Vec::new();
            for snap in &snapshots {
                if !snap.available {
                    skipped_offline.push(json!({
                        "instanceId": snap.target.id,
                        "label": snap.target.label,
                        "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
                    }));
                    continue;
                }
                if !snap.entries.contains_key(id) {
                    continue;
                }
                if let Some(exp) = expected_instance_revs.get(&snap.target.id)
                    && !exp.is_empty()
                    && exp != &snap.revision
                {
                    return Err(McpError::revision_conflict(
                        Some(snap.target.id.clone()),
                        format!(
                            "{} 配置文件已在外部变化，请重新读取核对后再删除",
                            snap.target.label
                        ),
                    ));
                }
                to_clean.push(snap);
            }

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

            // 并发清理各在线目标实例原生配置。
            let clean_results = join_all(to_clean.into_iter().map(|snap| {
                let auth_ref = &authorization;
                async move {
                    let res =
                        write_instance_entry(&snap.target, id, None, &snap.revision, auth_ref)
                            .await;
                    (snap.target.id.clone(), snap.target.label.clone(), res)
                }
            }))
            .await;
            let mut cleaned = Vec::new();
            let mut failed = Vec::new();
            for (inst_id, label, res) in clean_results {
                match res {
                    Ok(_) => cleaned.push(inst_id),
                    Err(err) => failed.push(json!({
                        "instanceId": inst_id,
                        "label": label,
                        "message": err.message,
                    })),
                }
            }

            notify_mcp_mutated(&state, true);

            let (doc_after, rev_after, snapshots_after, seq) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body = with_snapshot_seq(
                build_matrix_response(
                    &doc_after,
                    &rev_after,
                    &snapshots_after,
                    is_desktop,
                    read_only,
                ),
                seq,
            );
            body["syncReport"] = json!({
                "synced": cleaned,
                "skippedOffline": skipped_offline,
                "failed": failed,
            });
            Ok(no_store(body))
        }
        "import" => {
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
            let expected_registry_rev = require_registry_revision(&payload)?;
            let expected_instance_revs: BTreeMap<String, String> = payload
                .get("expectedInstanceRevisions")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                        .collect()
                })
                .unwrap_or_default();

            let _write_guard = mcp_store().write_registry().await;
            let authorization = state.controller.authorization(device, Some("mcpSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let (existing_doc, existing_rev, snapshots) = load_live_state_for_write(&state).await?;
            if existing_rev != expected_registry_rev {
                return Err(McpError::revision_conflict(
                    None,
                    "统一 MCP 仓库已被其他窗口更新，请重新读取核对",
                ));
            }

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
                    snapshots.iter().find(|s| {
                        s.available && s.target.id == source_id && s.entries.contains_key(id)
                    })
                }
                .ok_or_else(|| {
                    McpError::revision_conflict(
                        (!source_id.is_empty()).then(|| source_id.to_owned()),
                        format!("源实例中已无法读取「{id}」，请重新读取核对"),
                    )
                })?;
                if let Some(exp) = expected_instance_revs.get(&source_snap.target.id)
                    && !exp.is_empty()
                    && exp != &source_snap.revision
                {
                    return Err(McpError::revision_conflict(
                        Some(source_snap.target.id.clone()),
                        format!(
                            "{} 配置文件已在外部变化，请重新读取核对后再导入",
                            source_snap.target.label
                        ),
                    ));
                }
                let mut srv = source_snap.entries[id].server.clone();
                // 若同时在多个后端存在同名原生配置，合并各后端专有 extras 避免丢失未知扩展字段。
                for snap in &snapshots {
                    if !snap.available {
                        continue;
                    }
                    if let Some(other) = snap.entries.get(id) {
                        if srv.backend_extras.codex.is_empty()
                            && !other.server.backend_extras.codex.is_empty()
                        {
                            srv.backend_extras.codex = other.server.backend_extras.codex.clone();
                        }
                        if srv.backend_extras.claude.is_empty()
                            && !other.server.backend_extras.claude.is_empty()
                        {
                            srv.backend_extras.claude = other.server.backend_extras.claude.clone();
                        }
                        if srv.backend_extras.antigravity.is_empty()
                            && !other.server.backend_extras.antigravity.is_empty()
                        {
                            srv.backend_extras.antigravity =
                                other.server.backend_extras.antigravity.clone();
                        }
                    }
                }
                // 覆盖已纳管差异项时保留离线/未开启后端的专有 extras。
                if let Some(prev) = existing_doc.servers.get(id) {
                    if srv.backend_extras.codex.is_empty() {
                        srv.backend_extras.codex = prev.backend_extras.codex.clone();
                    }
                    if srv.backend_extras.claude.is_empty() {
                        srv.backend_extras.claude = prev.backend_extras.claude.clone();
                    }
                    if srv.backend_extras.antigravity.is_empty() {
                        srv.backend_extras.antigravity = prev.backend_extras.antigravity.clone();
                    }
                }
                model::validate_server(&srv)?;
                imported.push(srv);
            }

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
                            skipped_offline.push(json!({
                                "instanceId": snap.target.id,
                                "label": snap.target.label,
                                "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
                            }));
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
                    if let Some(exp) = expected_instance_revs.get(&snap.target.id)
                        && !exp.is_empty()
                        && exp != &snap.revision
                    {
                        return Err(McpError::revision_conflict(
                            Some(snap.target.id.clone()),
                            format!(
                                "{} 配置文件已在外部变化，请重新读取核对后再导入",
                                snap.target.label
                            ),
                        ));
                    }
                    if snap.target.is_wsl && srv.transport == model::McpTransport::Stdio {
                        let _ = driver::project_stdio_for_target(srv, true)?;
                    }
                    sync_tasks.push((srv_idx, snap_idx));
                }
            }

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

            // 按目标实例维度分组并发同步覆盖（跨实例完全并发，同一实例内按任务顺序链式传递最新 revision 避免自撞 409）。
            let mut tasks_by_snap: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
            for (srv_idx, snap_idx) in sync_tasks {
                tasks_by_snap.entry(snap_idx).or_default().push(srv_idx);
            }
            let per_instance_outcomes =
                join_all(tasks_by_snap.into_iter().map(|(snap_idx, srv_indices)| {
                    let snap = &snapshots[snap_idx];
                    let imported_ref = &imported;
                    let auth_ref = &authorization;
                    async move {
                        let mut live_rev = snap.revision.clone();
                        let mut any_synced = false;
                        let mut first_err: Option<McpError> = None;
                        for srv_idx in srv_indices {
                            let srv = &imported_ref[srv_idx];
                            match write_instance_entry(
                                &snap.target,
                                &srv.id,
                                Some(srv),
                                &live_rev,
                                auth_ref,
                            )
                            .await
                            {
                                Ok(written) => {
                                    live_rev = written.revision;
                                    any_synced = true;
                                }
                                Err(err) => {
                                    let abort_inst = err.outcome_unknown
                                        || err.error_code == Some("revisionConflict");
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
                    failed_instances.push(json!({
                        "instanceId": inst_id,
                        "label": label,
                        "message": err.message,
                    }));
                }
            }

            notify_mcp_mutated(&state, true);

            let (doc_after, rev_after, snapshots_after, seq) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body = with_snapshot_seq(
                build_matrix_response(
                    &doc_after,
                    &rev_after,
                    &snapshots_after,
                    is_desktop,
                    read_only,
                ),
                seq,
            );
            body["importedCount"] = json!(imported_count);
            body["syncReport"] = json!({
                "synced": synced_instances,
                "skippedOffline": skipped_offline,
                "failed": failed_instances,
            });
            Ok(no_store(body))
        }
        "sync" => {
            // 用户要求（2026-12-09）：所有实例共用统一仓库的同一份 MCP 配置；
            // 提供按服务一键同步入口，将统一仓库配置覆盖写入全部已开启该 MCP 且当前存在差异的在线实例。
            if !desktop_management_allowed(&state, &device, read_only) {
                return Err(McpError::new(
                    403,
                    "仅 Elves 本机可写端支持同步统一 MCP 配置",
                ));
            }
            let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
            validate_server_id(id)?;
            let expected_registry_rev = require_registry_revision(&payload)?;
            let expected_instance_revs: BTreeMap<String, String> = payload
                .get("expectedInstanceRevisions")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                        .collect()
                })
                .unwrap_or_default();

            // sync 只读统一仓库并并发写入存在差异的目标实例：持读锁 + 各实例独立互斥锁。
            let _registry_guard = mcp_store().read_registry().await;
            let authorization = state.controller.authorization(device, Some("mcpSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let (existing_doc, existing_rev, snapshots) = load_live_state_for_write(&state).await?;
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

            let mut online_targets = Vec::new();
            let mut skipped_offline = Vec::new();
            for snap in &snapshots {
                if !snap.available {
                    skipped_offline.push(json!({
                        "instanceId": snap.target.id,
                        "label": snap.target.label,
                        "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
                    }));
                    continue;
                }
                let Some(native) = snap.entries.get(&server.id) else {
                    continue;
                };
                if !native.enabled {
                    continue;
                }
                if !entry_drifted_from_registry(
                    &server,
                    &native.server,
                    &snap.target.backend,
                    snap.target.is_wsl,
                ) {
                    continue;
                }
                if let Some(exp) = expected_instance_revs.get(&snap.target.id)
                    && !exp.is_empty()
                    && exp != &snap.revision
                {
                    return Err(McpError::revision_conflict(
                        Some(snap.target.id.clone()),
                        format!(
                            "{} 配置文件已在外部变化，请重新读取核对后再同步",
                            snap.target.label
                        ),
                    ));
                }
                if snap.target.is_wsl && server.transport == model::McpTransport::Stdio {
                    let _ = driver::project_stdio_for_target(&server, true)?;
                }
                online_targets.push(snap.clone());
            }

            // 并发覆盖写入全部存在差异的在线目标实例（各实例独立加单实例锁）。
            let sync_outcomes = join_all(online_targets.iter().map(|snap| {
                let auth_ref = &authorization;
                let server_ref = &server;
                async move {
                    let inst_lock = mcp_store().instance_lock(&snap.target.id);
                    let _inst_guard = inst_lock.lock().await;
                    let res = write_instance_entry(
                        &snap.target,
                        &server_ref.id,
                        Some(server_ref),
                        &snap.revision,
                        auth_ref,
                    )
                    .await;
                    (snap.target.id.clone(), snap.target.label.clone(), res)
                }
            }))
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
                        failed_instances.push(json!({
                            "instanceId": inst_id,
                            "label": label,
                            "message": err.message,
                        }));
                    }
                }
            }

            if synced_instances.is_empty()
                && let Some(err) = first_fatal_err
            {
                mcp_store().invalidate(&state.controller.state_dir);
                return Err(err);
            }

            let sidebar_ids = enabled_sidebar_ids(&state).await;
            let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
            let mut body = if !synced_instances.is_empty() {
                let patched = if failed_instances.is_empty() && all_synced_have_snapshots {
                    patch_read_cache_instances(
                        &state.controller.state_dir,
                        sidebar_key.as_ref(),
                        &existing_rev,
                        updated_snapshots,
                    )
                } else {
                    None
                };
                if let Some((patched_live, seq)) = patched {
                    notify_mcp_mutated(&state, false);
                    with_snapshot_seq(
                        build_matrix_response(
                            &patched_live.doc,
                            &patched_live.rev,
                            &patched_live.snapshots,
                            is_desktop,
                            read_only,
                        ),
                        seq,
                    )
                } else {
                    notify_mcp_mutated(&state, true);
                    let (doc_after, rev_after, snapshots_after, seq) =
                        load_live_state(&state, false)
                            .await
                            .map_err(post_commit_read_error)?;
                    with_snapshot_seq(
                        build_matrix_response(
                            &doc_after,
                            &rev_after,
                            &snapshots_after,
                            is_desktop,
                            read_only,
                        ),
                        seq,
                    )
                }
            } else {
                let (doc_after, rev_after, snapshots_after, seq) = load_live_state(&state, false)
                    .await
                    .map_err(post_commit_read_error)?;
                with_snapshot_seq(
                    build_matrix_response(
                        &doc_after,
                        &rev_after,
                        &snapshots_after,
                        is_desktop,
                        read_only,
                    ),
                    seq,
                )
            };
            body["syncReport"] = json!({
                "synced": synced_instances,
                "skippedOffline": skipped_offline,
                "failed": failed_instances,
            });
            Ok(no_store(body))
        }
        _ => Err(McpError::new(400, "不支持的 MCP 操作类型")),
    }
}
