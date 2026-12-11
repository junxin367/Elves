//! 跨实例统一 Skills 管理子系统入口（`POST /api/settings/skills`）。
//!
//! 用户要求（2026-12-07 & 2026-12-09）：唯一实体数据默认保存在 `~/.agents/skills/<id>/`，各实例按原生机制共享并独立启停：
//! - `~/.agents/skills/` 直接作为唯一权威源目录，实时扫描生成规范列表与 CAS 修订号，与 `harness.db` 隔离；
//! - 原生直接读取 `~/.agents/skills/` 的实例同样支持独立开关，绝不锁定控件：
//!   - 本机 Codex：直接读取 `~/.agents/skills/`，通过 `<codex_home>/config.toml` `[[skills.config]]` 启停（不建冗余 Junction）；
//!   - 本机 Antigravity：直接读取 `~/.agents/skills/`，通过 `~/.gemini/config/skills.json` 顶层 `exclude` 启停（无损保留 `entries`/`inherits`），
//!     Windows 下对 `~/.agents/skills/` 中外部 NTFS Directory Junction 自动经独立托管清单向标准 `entries`/`include_only` 幂等桥接与回收（OPT-015）；
//!   - 共享宿主机 `.agents` 的 WSL Antigravity（如 `~/.agents -> /mnt/c/.../.agents`）：同步识别并通过 WSL `~/.gemini/config/skills.json` 顶层 `exclude` 启停；
//! - 其余实例（本机 Claude、WSL Claude、独立 WSL Antigravity）通过目录链接接入（Windows NTFS Junction / WSL Linux 软链），关闭仅移除链接不删源文件；
//! - 严格区分本机可写管理、远程脱敏切换与只读访问，写操作完成后失效 Codex/Claude/Antigravity 技能缓存并广播
//!   `remote/settingsChanged(kind:"skills")` 刷新输入区 `/` Skill 目录，绝不触发无关模型重探。
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::extension_store::{ExtensionStoreCoordinator, sorted_sidebar_key, with_snapshot_seq};
use super::{RejectReason, WebState, authorized, preferences};

pub(crate) mod antigravity_junction;
pub(crate) mod frontmatter;
mod import;
pub(crate) mod link;
mod manage;
pub(crate) mod model;
mod query;
pub(crate) mod reconcile;
pub(crate) mod registry;
#[cfg(test)]
mod tests;
mod toggle;
pub(crate) mod transport;

use link::strip_windows_prefix;
use model::SkillError;
use reconcile::build_matrix_response;
use transport::{CanonicalScanHint, read_all_snapshots_with_hint, resolve_targets};

#[cfg(not(test))]
const SKILLS_SNAPSHOT_FRESH_TTL: Duration = Duration::from_secs(15);
#[cfg(test)]
const SKILLS_SNAPSHOT_FRESH_TTL: Duration = Duration::ZERO;

// 与 MCP 共用 ExtensionStoreCoordinator：统一提供源目录读写锁、实例级互斥锁、
// 单飞读缓存与写锁临界区内原子递增的 snapshotSeq，避免重复维护两套并发协调逻辑。
static SKILLS_STORE: OnceLock<ExtensionStoreCoordinator<LiveSkillsState, SkillError>> =
    OnceLock::new();

fn skills_store() -> &'static ExtensionStoreCoordinator<LiveSkillsState, SkillError> {
    SKILLS_STORE.get_or_init(|| ExtensionStoreCoordinator::new(SKILLS_SNAPSHOT_FRESH_TTL))
}

struct SkillRequestCtx {
    state: WebState,
    device: super::Device,
    is_desktop: bool,
    read_only: bool,
}

fn patch_read_cache_instances(
    state_dir: &Path,
    sidebar_key: Option<&Vec<String>>,
    expected_registry_rev: &str,
    updated_snapshots: Vec<model::NativeSkillsSnapshot>,
) -> Option<(Arc<LiveSkillsState>, u64)> {
    if updated_snapshots.is_empty() {
        skills_store().invalidate(state_dir);
        return None;
    }
    let mut by_id: HashMap<String, model::NativeSkillsSnapshot> = updated_snapshots
        .into_iter()
        .map(|snap| (snap.target.id.clone(), snap))
        .collect();
    skills_store().patch_instances(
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

impl IntoResponse for SkillError {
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
    let snapshot = state
        .controller
        .engines
        .shared_settings
        .snapshot()
        .await
        .ok()?;
    let instances = snapshot["settings"]["sessionInstances"].as_object()?;
    Some(
        instances
            .iter()
            .filter_map(|(id, enabled)| (enabled.as_bool() == Some(true)).then_some(id.clone()))
            .collect(),
    )
}

fn format_display_path(path: &Path) -> String {
    strip_windows_prefix(&path.to_string_lossy()).replace('\\', "/")
}

#[derive(Clone)]
struct LiveSkillsState {
    canonical_root: PathBuf,
    canonical_display: String,
    doc: model::SkillRegistryDocument,
    rev: String,
    resolved_paths: BTreeMap<String, PathBuf>,
    snapshots: Vec<model::NativeSkillsSnapshot>,
}

impl LiveSkillsState {
    fn canonical_hint(&self) -> CanonicalScanHint {
        CanonicalScanHint {
            canonical_root: self.canonical_root.clone(),
            doc: self.doc.clone(),
            resolved_paths: self.resolved_paths.clone(),
        }
    }
}

async fn load_live_state_uncached(
    state: &WebState,
    force_env: bool,
    store_cache: bool,
) -> Result<(Arc<LiveSkillsState>, Option<Vec<String>>, u64), SkillError> {
    let started_seq = skills_store().current_seq();
    let environments = preferences::detect(&state.controller.state_dir, force_env).await;
    let canonical_root = registry::canonical_skills_root(&environments)?;
    let state_dir = state.controller.state_dir.clone();
    let canonical_for_scan = canonical_root.clone();
    let (scan_res, sidebar_ids) = tokio::join!(
        tokio::task::spawn_blocking(move || {
            registry::migrate_legacy_store_if_needed(&state_dir, &canonical_for_scan);
            registry::scan_canonical_store_with_paths(&canonical_for_scan)
        }),
        enabled_sidebar_ids(state),
    );
    let (doc, rev, resolved_paths) = scan_res
        .unwrap_or_else(|_| Err(SkillError::new(503, "读取 ~/.agents/skills 源目录失败")))?;
    let targets = resolve_targets(&environments, sidebar_ids.as_ref(), Some(&canonical_root));
    let hint = Arc::new(CanonicalScanHint {
        canonical_root: canonical_root.clone(),
        doc: doc.clone(),
        resolved_paths: resolved_paths.clone(),
    });
    let snapshots = read_all_snapshots_with_hint(&targets, Some(hint)).await;
    let canonical_display = format_display_path(&canonical_root);
    let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
    let live = Arc::new(LiveSkillsState {
        canonical_root,
        canonical_display,
        doc,
        rev,
        resolved_paths,
        snapshots,
    });
    if store_cache {
        skills_store().store_loaded(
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
) -> Result<(Arc<LiveSkillsState>, u64), SkillError> {
    let (live, _, seq) = load_live_state_uncached(state, force_env, true).await?;
    Ok((live, seq))
}

/// 写操作前置基线读取：绝不回写读缓存，防止并发只读在多步写盘窗口期内命中变更前快照。
async fn load_live_state_for_write(state: &WebState) -> Result<Arc<LiveSkillsState>, SkillError> {
    let (live, _, _) = load_live_state_uncached(state, false, false).await?;
    Ok(live)
}

/// 面向只读查询（`read` / `detail`）的短期热缓存 + 单飞合并：
/// 避免导航悬停预读与点击进入双发请求重复拉起 WSL，同时 `force=true` 始终绕过缓存实时重读。
async fn load_live_state_cached(
    state: &WebState,
    force: bool,
) -> Result<(Arc<LiveSkillsState>, u64), SkillError> {
    let sidebar_key = if !force && !SKILLS_SNAPSHOT_FRESH_TTL.is_zero() {
        let sidebar_ids = enabled_sidebar_ids(state).await;
        sorted_sidebar_key(sidebar_ids.as_ref())
    } else {
        None
    };
    let state_owned = state.clone();
    skills_store()
        .load_cached(&state.controller.state_dir, force, sidebar_key, move || {
            let st = state_owned.clone();
            async move { load_live_state(&st, force).await }
        })
        .await
}

fn post_commit_read_error(_: SkillError) -> SkillError {
    SkillError::outcome_unknown("Skill 配置已写入，但重新读取最新状态失败，请点击重新读取核对")
}

fn require_registry_revision(payload: &Value) -> Result<&str, SkillError> {
    payload["expectedRegistryRevision"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SkillError::new(400, "缺少 ~/.agents/skills 源目录版本号，请重新读取后重试"))
}

fn parse_expected_instance_revisions(payload: &Value) -> BTreeMap<String, String> {
    payload
        .get("expectedInstanceRevisions")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

fn build_matrix_json(live: &LiveSkillsState, seq: u64, is_desktop: bool, read_only: bool) -> Value {
    with_snapshot_seq(
        build_matrix_response(
            &live.doc,
            &live.rev,
            &live.canonical_display,
            &live.snapshots,
            is_desktop,
            read_only,
        ),
        seq,
    )
}

fn offline_skip_item(snap: &model::NativeSkillsSnapshot) -> Value {
    json!({
        "instanceId": snap.target.id,
        "label": snap.target.label,
        "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
    })
}

fn failed_instance_item(instance_id: String, label: String, message: String) -> Value {
    json!({
        "instanceId": instance_id,
        "label": label,
        "message": message,
    })
}

fn check_instance_revision(
    snap: &model::NativeSkillsSnapshot,
    expected_instance_revs: &BTreeMap<String, String>,
    action_verb: &str,
) -> Result<(), SkillError> {
    if let Some(exp) = expected_instance_revs.get(&snap.target.id)
        && !exp.is_empty()
        && exp != &snap.revision
    {
        return Err(SkillError::revision_conflict(
            Some(snap.target.id.clone()),
            format!(
                "{} Skills 目录已在外部变化，请重新读取核对后再{action_verb}",
                snap.target.label
            ),
        ));
    }
    Ok(())
}

async fn notify_skills_mutated(state: &WebState, invalidate_cache: bool) {
    if invalidate_cache {
        skills_store().invalidate(&state.controller.state_dir);
    }
    // 失效 Codex、Claude 与 Antigravity 服务端技能目录缓存（AGY 同步温和 Draining 旧宿主），
    // 再广播独立 skillsRevision 触发输入区 `/` 目录刷新。
    state
        .controller
        .engines
        .harness
        .invalidate_skills_cache()
        .await;
    state
        .controller
        .engines
        .claude
        .invalidate_skills_cache()
        .await;
    state
        .controller
        .engines
        .antigravity
        .notify_skills_changed()
        .await;
    state
        .controller
        .engines
        .shared_settings
        .skills_settings_changed(&state.controller);
}

async fn finalize_mutated_matrix_response(
    state: &WebState,
    sidebar_key: Option<&Vec<String>>,
    expected_registry_rev: &str,
    updated_snapshots: Option<Vec<model::NativeSkillsSnapshot>>,
    is_desktop: bool,
    read_only: bool,
) -> Result<Value, SkillError> {
    let patched = updated_snapshots.and_then(|snaps| {
        patch_read_cache_instances(
            &state.controller.state_dir,
            sidebar_key,
            expected_registry_rev,
            snaps,
        )
    });
    let (live_after, seq) = if let Some((patched_live, seq)) = patched {
        notify_skills_mutated(state, false).await;
        (patched_live, seq)
    } else {
        notify_skills_mutated(state, true).await;
        load_live_state(state, false)
            .await
            .map_err(post_commit_read_error)?
    };
    Ok(build_matrix_json(&live_after, seq, is_desktop, read_only))
}

/// 统一 Skills 管理 HTTP 端点：`POST /api/settings/skills`。
pub(super) async fn endpoint(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, SkillError> {
    let state_dir = state.controller.state_dir.clone();
    let res = endpoint_inner(state, headers, payload).await;
    // 任意前置/后置路径检出外部版本冲突（revisionConflict）或结果未知（outcomeUnknown）时，
    // 统一失效读缓存，确保后续 15s 内的非强制读取（如 detail 或其他窗口 read）不再命中陈旧快照。
    if let Err(ref err) = res
        && (err.error_code == Some("revisionConflict") || err.outcome_unknown)
    {
        skills_store().invalidate(&state_dir);
    }
    res
}

async fn endpoint_inner(
    state: WebState,
    headers: HeaderMap,
    payload: Value,
) -> Result<Response, SkillError> {
    let device = authorized(&state, &headers).await?;
    let policy = *state
        .controller
        .auth
        .access_policy
        .read()
        .unwrap_or_else(|e| e.into_inner());
    let is_desktop = state.desktop && device.key_id == super::desktop::DEVICE_KEY_ID;
    let read_only = !state.desktop && policy.read_only;
    let action = payload["action"].as_str().unwrap_or("read");
    let ctx = SkillRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    };

    match action {
        "read" => query::handle_read(ctx, &payload).await,
        "detail" => query::handle_detail(ctx, &payload).await,
        "toggle" => toggle::handle_toggle(ctx, &payload).await,
        "toggleBatch" => toggle::handle_toggle_batch(ctx, &payload).await,
        "upsert" => manage::handle_upsert(ctx, &payload).await,
        "delete" => manage::handle_delete(ctx, &payload).await,
        "import" => import::handle_import(ctx, &payload).await,
        _ => Err(SkillError::new(400, "不支持的 Skills 操作类型")),
    }
}
