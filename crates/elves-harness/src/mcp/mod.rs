//! 跨实例统一 MCP 管理子系统入口（`POST /api/settings/mcp`）。
//!
//! 职责边界：
//! - 统一仓库（`<state_dir>/mcp-registry.json`）仅存规范服务定义，与 `harness.db` 隔离；
//! - 各已安装且 `ready` 实例的原生配置文件作为启停状态、修订号与未纳管发现的活态真源；
//! - 严格区分本机可写管理、远程脱敏切换与只读访问，写操作完成后广播 `remote/settingsChanged(kind:"mcp")`。
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use tokio::sync::{Mutex, watch};

use super::{RejectReason, WebState, authorized, preferences};

pub(crate) mod driver;
pub(crate) mod model;
pub(crate) mod reconcile;
pub(crate) mod registry;
pub(crate) mod transport;
#[cfg(test)]
mod tests;

use driver::render_native_previews;
use model::{McpError, McpServer, parse_server_input, validate_server_id};
use reconcile::{build_matrix_response, entry_drifted_from_registry};
use transport::{read_all_snapshots, resolve_targets, write_instance_entry};

static MCP_WRITE: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(not(test))]
const MCP_SNAPSHOT_FRESH_TTL: Duration = Duration::from_secs(15);
#[cfg(test)]
const MCP_SNAPSHOT_FRESH_TTL: Duration = Duration::ZERO;

struct LiveMcpState {
    doc: model::RegistryDocument,
    rev: String,
    snapshots: Vec<model::NativeInstanceSnapshot>,
}

struct CachedMcpSnapshot {
    loaded_at: Instant,
    sidebar_key: Option<Vec<String>>,
    live: Arc<LiveMcpState>,
}

struct InflightMcpRead {
    started_at: Instant,
    rx: watch::Receiver<Option<Result<Arc<LiveMcpState>, McpError>>>,
}

static MCP_READ_CACHE: OnceLock<std::sync::RwLock<HashMap<PathBuf, CachedMcpSnapshot>>> =
    OnceLock::new();
static MCP_READ_INFLIGHT: OnceLock<std::sync::Mutex<HashMap<PathBuf, InflightMcpRead>>> =
    OnceLock::new();

fn mcp_read_cache() -> &'static std::sync::RwLock<HashMap<PathBuf, CachedMcpSnapshot>> {
    MCP_READ_CACHE.get_or_init(|| std::sync::RwLock::new(HashMap::new()))
}

fn mcp_read_inflight() -> &'static std::sync::Mutex<HashMap<PathBuf, InflightMcpRead>> {
    MCP_READ_INFLIGHT.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn invalidate_read_cache(state_dir: &Path) {
    if let Ok(mut guard) = mcp_read_cache().write() {
        guard.remove(state_dir);
    }
}

fn store_read_cache(
    state_dir: &Path,
    sidebar_key: Option<Vec<String>>,
    live: &Arc<LiveMcpState>,
) {
    if MCP_SNAPSHOT_FRESH_TTL.is_zero() {
        return;
    }
    if let Ok(mut guard) = mcp_read_cache().write() {
        guard.insert(
            state_dir.to_path_buf(),
            CachedMcpSnapshot {
                loaded_at: Instant::now(),
                sidebar_key,
                live: live.clone(),
            },
        );
    }
}

fn sorted_sidebar_key(ids: Option<&HashSet<String>>) -> Option<Vec<String>> {
    ids.map(|set| {
        let mut v: Vec<String> = set.iter().cloned().collect();
        v.sort();
        v
    })
}

impl IntoResponse for McpError {
    fn into_response(self) -> Response {
        let mut payload = json!({
            "ok": false,
            "message": self.message,
        });
        if let Some(code) = self.error_code {
            payload["errorCode"] = json!(code);
        }
        if let Some(instance_id) = self.conflict_instance_id {
            payload["conflictInstanceId"] = json!(instance_id);
        }
        if self.outcome_unknown {
            payload["outcomeUnknown"] = json!(true);
        } else {
            payload["notSent"] = json!(true);
        }
        let mut response = (
            StatusCode::from_u16(self.code).unwrap_or(StatusCode::BAD_REQUEST),
            [(header::CACHE_CONTROL, "no-store")],
            Json(payload),
        )
            .into_response();
        response.extensions_mut().insert(RejectReason(self.message));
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
) -> Result<(Arc<LiveMcpState>, Option<Vec<String>>), McpError> {
    let state_dir = state.controller.state_dir.clone();
    let (reg_res, environments, sidebar_ids) = tokio::join!(
        tokio::task::spawn_blocking(move || registry::read(&state_dir)),
        preferences::detect(&state.controller.state_dir, force_env),
        enabled_sidebar_ids(state),
    );
    let (doc, rev) = reg_res
        .unwrap_or_else(|_| Err(McpError::new(503, "读取统一 MCP 仓库失败")))?;
    let targets = resolve_targets(&environments, sidebar_ids.as_ref());
    let snapshots = read_all_snapshots(&targets).await;
    let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
    let live = Arc::new(LiveMcpState {
        doc,
        rev,
        snapshots,
    });
    store_read_cache(&state.controller.state_dir, sidebar_key.clone(), &live);
    Ok((live, sidebar_key))
}

async fn load_live_state(
    state: &WebState,
    force_env: bool,
) -> Result<(model::RegistryDocument, String, Vec<model::NativeInstanceSnapshot>), McpError> {
    let (live, _) = load_live_state_uncached(state, force_env).await?;
    Ok((live.doc.clone(), live.rev.clone(), live.snapshots.clone()))
}

/// 面向只读查询的短期热缓存 + 单飞合并：
/// 避免导航悬停预读与点击进入双发请求重复拉起 WSL，`force=true` 始终绕过缓存实时重读。
async fn load_live_state_cached(
    state: &WebState,
    force: bool,
) -> Result<Arc<LiveMcpState>, McpError> {
    let state_dir = state.controller.state_dir.clone();
    if !force && !MCP_SNAPSHOT_FRESH_TTL.is_zero() {
        let sidebar_ids = enabled_sidebar_ids(state).await;
        let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
        if let Ok(guard) = mcp_read_cache().read()
            && let Some(cached) = guard.get(&state_dir)
            && cached.loaded_at.elapsed() < MCP_SNAPSHOT_FRESH_TTL
            && cached.sidebar_key == sidebar_key
        {
            return Ok(cached.live.clone());
        }
    }

    let min_started_at = force.then(Instant::now);
    let rx = {
        let mut inflight = mcp_read_inflight()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = inflight.get(&state_dir)
            && min_started_at.is_none_or(|min_at| existing.started_at >= min_at)
        {
            existing.rx.clone()
        } else {
            let (tx, rx) = watch::channel(None);
            let started_at = Instant::now();
            inflight.insert(
                state_dir.clone(),
                InflightMcpRead {
                    started_at,
                    rx: rx.clone(),
                },
            );
            let state_owned = state.clone();
            let dir_owned = state_dir.clone();
            tokio::spawn(async move {
                let res = load_live_state_uncached(&state_owned, force)
                    .await
                    .map(|(live, _)| live);
                let _ = tx.send(Some(res));
                if let Ok(mut guard) = mcp_read_inflight().lock()
                    && guard
                        .get(&dir_owned)
                        .is_some_and(|entry| entry.started_at == started_at)
                {
                    guard.remove(&dir_owned);
                }
            });
            rx
        }
    };
    let mut rx = rx;
    loop {
        if let Some(res) = rx.borrow().clone() {
            return res;
        }
        if rx.changed().await.is_err() {
            let (live, _) = load_live_state_uncached(state, force).await?;
            return Ok(live);
        }
    }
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
            let live = load_live_state_cached(&state, force).await?;
            // 慢速环境探测完成后返回前再次校验设备授权，防止已吊销设备拿到活态快照。
            state
                .controller
                .authorization(device, None)
                .check()
                .await
                .map_err(super::authorization_error)?;
            Ok(no_store(build_matrix_response(
                &live.doc,
                &live.rev,
                &live.snapshots,
                is_desktop,
                read_only,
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
                let id = payload["id"]
                    .as_str()
                    .map(str::trim)
                    .unwrap_or_default();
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

            let _write_guard = MCP_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("mcpSettings"));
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
            let targets = resolve_targets(&environments, sidebar_ids.as_ref());
            let target = targets
                .iter()
                .find(|t| t.id == instance_id)
                .ok_or_else(|| McpError::new(404, "目标会话实例当前不可用，请重新读取"))?;

            write_instance_entry(
                target,
                id,
                enabled.then_some(server),
                expected_instance_rev,
                &authorization,
            )
            .await?;

            invalidate_read_cache(&state.controller.state_dir);
            state
                .controller
                .shared_settings
                .mcp_settings_changed(&state.controller);

            let (doc_after, rev_after, snapshots_after) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            Ok(no_store(build_matrix_response(
                &doc_after,
                &rev_after,
                &snapshots_after,
                is_desktop,
                read_only,
            )))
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

            let _write_guard = MCP_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("mcpSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let (existing_doc, existing_rev, snapshots) = load_live_state(&state, false).await?;
            if existing_rev != expected_registry_rev {
                return Err(McpError::revision_conflict(
                    None,
                    "统一 MCP 仓库已被其他窗口更新，请重新读取核对",
                ));
            }
            if mode == "create" && existing_doc.servers.contains_key(&server.id) {
                return Err(McpError::new(
                    409,
                    format!("已存在名为「{}」的 MCP 服务，请更换名称或直接编辑", server.id),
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

            let mut synced_instances = Vec::new();
            let mut failed_instances = Vec::new();
            for snap in &online_targets {
                match write_instance_entry(
                    &snap.target,
                    &server.id,
                    Some(&server),
                    &snap.revision,
                    &authorization,
                )
                .await
                {
                    Ok(_) => synced_instances.push(snap.target.id.clone()),
                    Err(err) => failed_instances.push(json!({
                        "instanceId": snap.target.id,
                        "label": snap.target.label,
                        "message": err.message,
                    })),
                }
            }

            invalidate_read_cache(&state.controller.state_dir);
            state
                .controller
                .shared_settings
                .mcp_settings_changed(&state.controller);

            let (doc_after, rev_after, snapshots_after) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body = build_matrix_response(
                &doc_after,
                &rev_after,
                &snapshots_after,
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
        "delete" => {
            if !desktop_management_allowed(&state, &device, read_only) {
                return Err(McpError::new(
                    403,
                    "仅 Elves 本机可写端支持删除 MCP 服务",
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

            let _write_guard = MCP_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("mcpSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let (existing_doc, existing_rev, snapshots) = load_live_state(&state, false).await?;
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
                        format!("{} 配置文件已在外部变化，请重新读取核对后再删除", snap.target.label),
                    ));
                }
                to_clean.push(snap);
            }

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

            let mut cleaned = Vec::new();
            let mut failed = Vec::new();
            for snap in to_clean {
                match write_instance_entry(&snap.target, id, None, &snap.revision, &authorization)
                    .await
                {
                    Ok(_) => cleaned.push(snap.target.id.clone()),
                    Err(err) => failed.push(json!({
                        "instanceId": snap.target.id,
                        "label": snap.target.label,
                        "message": err.message,
                    })),
                }
            }

            invalidate_read_cache(&state.controller.state_dir);
            state
                .controller
                .shared_settings
                .mcp_settings_changed(&state.controller);

            let (doc_after, rev_after, snapshots_after) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body = build_matrix_response(
                &doc_after,
                &rev_after,
                &snapshots_after,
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

            let _write_guard = MCP_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("mcpSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let (existing_doc, existing_rev, snapshots) = load_live_state(&state, false).await?;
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

            // 同一批导入多条服务且需同步至同一实例时，链式传递最新 revision 防止连续写入自撞 409。
            let mut live_revs: HashMap<String, String> = snapshots
                .iter()
                .filter(|s| s.available)
                .map(|s| (s.target.id.clone(), s.revision.clone()))
                .collect();
            let mut synced_instances: Vec<String> = Vec::new();
            let mut failed_instances: Vec<Value> = Vec::new();
            let mut aborted_instances: HashSet<String> = HashSet::new();
            let mut seen_failed: HashSet<String> = HashSet::new();
            for (srv_idx, snap_idx) in sync_tasks {
                let srv = &imported[srv_idx];
                let snap = &snapshots[snap_idx];
                if aborted_instances.contains(&snap.target.id) {
                    continue;
                }
                let expected_rev = live_revs
                    .get(&snap.target.id)
                    .cloned()
                    .unwrap_or_else(|| snap.revision.clone());
                match write_instance_entry(
                    &snap.target,
                    &srv.id,
                    Some(srv),
                    &expected_rev,
                    &authorization,
                )
                .await
                {
                    Ok(new_rev) => {
                        live_revs.insert(snap.target.id.clone(), new_rev);
                        if !synced_instances.contains(&snap.target.id) {
                            synced_instances.push(snap.target.id.clone());
                        }
                    }
                    Err(err) => {
                        if err.outcome_unknown || err.error_code == Some("revisionConflict") {
                            aborted_instances.insert(snap.target.id.clone());
                        }
                        if seen_failed.insert(snap.target.id.clone()) {
                            failed_instances.push(json!({
                                "instanceId": snap.target.id,
                                "label": snap.target.label,
                                "message": err.message,
                            }));
                        }
                    }
                }
            }

            invalidate_read_cache(&state.controller.state_dir);
            state
                .controller
                .shared_settings
                .mcp_settings_changed(&state.controller);

            let (doc_after, rev_after, snapshots_after) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body = build_matrix_response(
                &doc_after,
                &rev_after,
                &snapshots_after,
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

            let _write_guard = MCP_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("mcpSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let (existing_doc, existing_rev, snapshots) = load_live_state(&state, false).await?;
            if existing_rev != expected_registry_rev {
                return Err(McpError::revision_conflict(
                    None,
                    "统一 MCP 仓库已被其他窗口更新，请重新读取核对",
                ));
            }
            let Some(server) = existing_doc.servers.get(id).cloned() else {
                return Err(McpError::new(404, "该 MCP 服务已不在统一列表中，请重新读取"));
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

            let mut synced_instances = Vec::new();
            let mut failed_instances = Vec::new();
            let mut first_fatal_err: Option<McpError> = None;
            for snap in &online_targets {
                match write_instance_entry(
                    &snap.target,
                    &server.id,
                    Some(&server),
                    &snap.revision,
                    &authorization,
                )
                .await
                {
                    Ok(_) => synced_instances.push(snap.target.id.clone()),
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
                            "instanceId": snap.target.id,
                            "label": snap.target.label,
                            "message": err.message,
                        }));
                    }
                }
            }

            if synced_instances.is_empty()
                && let Some(err) = first_fatal_err
            {
                return Err(err);
            }

            if !synced_instances.is_empty() {
                invalidate_read_cache(&state.controller.state_dir);
                state
                    .controller
                    .shared_settings
                    .mcp_settings_changed(&state.controller);
            }

            let (doc_after, rev_after, snapshots_after) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body = build_matrix_response(
                &doc_after,
                &rev_after,
                &snapshots_after,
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
        _ => Err(McpError::new(400, "不支持的 MCP 操作类型")),
    }
}
