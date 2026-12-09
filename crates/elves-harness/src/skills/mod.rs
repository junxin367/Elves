//! 跨实例统一 Skills 管理子系统入口（`POST /api/settings/skills`）。
//!
//! 用户要求（2026-12-07 & 2026-12-09）：唯一实体数据默认保存在 `~/.agents/skills/<id>/`，各实例按原生机制共享并独立启停：
//! - `~/.agents/skills/` 直接作为唯一权威源目录，实时扫描生成规范列表与 CAS 修订号，与 `harness.db` 隔离；
//! - 原生直接读取 `~/.agents/skills/` 的实例同样支持独立开关，绝不锁定控件：
//!   - 本机 Codex：直接读取 `~/.agents/skills/`，通过 `<codex_home>/config.toml` `[[skills.config]]` 启停（不建冗余 Junction）；
//!   - 本机 Antigravity：直接读取 `~/.agents/skills/`，通过 `~/.gemini/config/skills.json` 顶层 `exclude` 启停（无损保留 `entries`/`inherits`）；
//!   - 共享宿主机 `.agents` 的 WSL Antigravity（如 `~/.agents -> /mnt/c/.../.agents`）：同步识别并通过 WSL `~/.gemini/config/skills.json` 顶层 `exclude` 启停；
//! - 其余实例（本机 Claude、WSL Claude、独立 WSL Antigravity）通过目录链接接入（Windows NTFS Junction / WSL Linux 软链），关闭仅移除链接不删源文件；
//! - 严格区分本机可写管理、远程脱敏切换与只读访问，写操作完成后失效 Codex/Claude/Antigravity 技能缓存并广播
//!   `remote/settingsChanged(kind:"skills")` 刷新输入区 `/` Skill 目录，绝不触发无关模型重探。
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

pub(crate) mod frontmatter;
pub(crate) mod link;
pub(crate) mod model;
pub(crate) mod reconcile;
pub(crate) mod registry;
pub(crate) mod transport;
#[cfg(test)]
mod tests;

use frontmatter::split_skill_md;
use frontmatter::update_skill_md_fields;
use link::strip_windows_prefix;
use model::{
    MAX_DESC_CHARS, MAX_NAME_CHARS, MAX_SKILL_MD_BYTES, SkillBundle, SkillError, validate_bundle,
    validate_skill_id,
};
use reconcile::build_matrix_response;
use transport::{
    CanonicalScanHint, SkillSyncAction, export_instance_skill, read_all_snapshots_with_hint,
    refresh_instance_revision, resolve_targets, write_instance_skill,
};

static SKILLS_WRITE: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(not(test))]
const SKILLS_SNAPSHOT_FRESH_TTL: Duration = Duration::from_secs(15);
#[cfg(test)]
const SKILLS_SNAPSHOT_FRESH_TTL: Duration = Duration::ZERO;

struct CachedSkillsSnapshot {
    loaded_at: Instant,
    sidebar_key: Option<Vec<String>>,
    live: Arc<LiveSkillsState>,
}

struct InflightSkillsRead {
    started_at: Instant,
    rx: watch::Receiver<Option<Result<Arc<LiveSkillsState>, SkillError>>>,
}

static SKILLS_READ_CACHE: OnceLock<std::sync::RwLock<HashMap<PathBuf, CachedSkillsSnapshot>>> =
    OnceLock::new();
static SKILLS_READ_INFLIGHT: OnceLock<std::sync::Mutex<HashMap<PathBuf, InflightSkillsRead>>> =
    OnceLock::new();

fn skills_read_cache() -> &'static std::sync::RwLock<HashMap<PathBuf, CachedSkillsSnapshot>> {
    SKILLS_READ_CACHE.get_or_init(|| std::sync::RwLock::new(HashMap::new()))
}

fn skills_read_inflight() -> &'static std::sync::Mutex<HashMap<PathBuf, InflightSkillsRead>> {
    SKILLS_READ_INFLIGHT.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn invalidate_read_cache(state_dir: &Path) {
    if let Ok(mut guard) = skills_read_cache().write() {
        guard.remove(state_dir);
    }
}

fn store_read_cache(
    state_dir: &Path,
    sidebar_key: Option<Vec<String>>,
    live: &Arc<LiveSkillsState>,
) {
    if SKILLS_SNAPSHOT_FRESH_TTL.is_zero() {
        return;
    }
    if let Ok(mut guard) = skills_read_cache().write() {
        guard.insert(
            state_dir.to_path_buf(),
            CachedSkillsSnapshot {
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

impl IntoResponse for SkillError {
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

fn format_display_path(path: &Path) -> String {
    strip_windows_prefix(&path.to_string_lossy()).replace('\\', "/")
}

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
) -> Result<(Arc<LiveSkillsState>, Option<Vec<String>>), SkillError> {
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
    store_read_cache(&state.controller.state_dir, sidebar_key.clone(), &live);
    Ok((live, sidebar_key))
}

async fn load_live_state(state: &WebState, force_env: bool) -> Result<Arc<LiveSkillsState>, SkillError> {
    let (live, _) = load_live_state_uncached(state, force_env).await?;
    Ok(live)
}

/// 面向只读查询（`read` / `detail`）的短期热缓存 + 单飞合并：
/// 避免导航悬停预读与点击进入双发请求重复拉起 WSL，同时 `force=true` 始终绕过缓存实时重读。
async fn load_live_state_cached(
    state: &WebState,
    force: bool,
) -> Result<Arc<LiveSkillsState>, SkillError> {
    let state_dir = state.controller.state_dir.clone();
    if !force && !SKILLS_SNAPSHOT_FRESH_TTL.is_zero() {
        let sidebar_ids = enabled_sidebar_ids(state).await;
        let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
        if let Ok(guard) = skills_read_cache().read()
            && let Some(cached) = guard.get(&state_dir)
            && cached.loaded_at.elapsed() < SKILLS_SNAPSHOT_FRESH_TTL
            && cached.sidebar_key == sidebar_key
        {
            return Ok(cached.live.clone());
        }
    }

    let min_started_at = force.then(Instant::now);
    let (rx, is_owner) = {
        let mut inflight = skills_read_inflight()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = inflight.get(&state_dir)
            && min_started_at.is_none_or(|min_at| existing.started_at >= min_at)
        {
            (existing.rx.clone(), false)
        } else {
            let (tx, rx) = watch::channel(None);
            let started_at = Instant::now();
            inflight.insert(
                state_dir.clone(),
                InflightSkillsRead {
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
                if let Ok(mut guard) = skills_read_inflight().lock()
                    && guard
                        .get(&dir_owned)
                        .is_some_and(|entry| entry.started_at == started_at)
                {
                    guard.remove(&dir_owned);
                }
            });
            (rx, true)
        }
    };
    let _ = is_owner;
    let mut rx = rx;
    loop {
        if let Some(res) = rx.borrow().clone() {
            return res;
        }
        if rx.changed().await.is_err() {
            return load_live_state(state, force).await;
        }
    }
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

async fn notify_skills_mutated(state: &WebState) {
    invalidate_read_cache(&state.controller.state_dir);
    // 失效 Codex、Claude 与 Antigravity 服务端技能目录缓存（AGY 同步温和 Draining 旧宿主），
    // 再广播独立 skillsRevision 触发输入区 `/` 目录刷新。
    state.controller.harness.invalidate_skills_cache().await;
    state.controller.claude.invalidate_skills_cache().await;
    state.controller.antigravity.notify_skills_changed().await;
    state
        .controller
        .shared_settings
        .skills_settings_changed(&state.controller);
}

/// 统一 Skills 管理 HTTP 端点：`POST /api/settings/skills`。
pub(super) async fn endpoint(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, SkillError> {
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
            state
                .controller
                .authorization(device, None)
                .check()
                .await
                .map_err(super::authorization_error)?;
            Ok(no_store(build_matrix_response(
                &live.doc,
                &live.rev,
                &live.canonical_display,
                &live.snapshots,
                is_desktop,
                read_only,
            )))
        }
        "detail" => {
            if !is_desktop {
                return Err(SkillError::new(
                    403,
                    "远程访问不支持查看 Skill 源码与本机目录路径，请在 Elves 本机端操作",
                ));
            }
            let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
            validate_skill_id(id)?;
            let live = load_live_state_cached(&state, false).await?;
            let entry = live
                .doc
                .skills
                .get(id)
                .cloned()
                .ok_or_else(|| SkillError::new(404, "未找到指定的统一 Skill"))?;
            let canonical_for_read = live.canonical_root.clone();
            let id_owned = id.to_owned();
            let bundle = tokio::task::spawn_blocking(move || {
                registry::read_canonical_bundle(&canonical_for_read, &id_owned)
            })
            .await
            .unwrap_or_else(|_| Err(SkillError::new(503, "读取 Skill 目录内容失败")))?;
            let skill_md = bundle.skill_md_text()?;
            let (parsed_name, parsed_desc, body) = split_skill_md(&skill_md);
            let file_list: Vec<Value> = bundle
                .files
                .iter()
                .map(|(rel, bytes)| json!({ "path": rel, "bytes": bytes.len() }))
                .collect();
            let target_paths: Vec<Value> = live
                .snapshots
                .iter()
                .map(|snap| {
                    let t = &snap.target;
                    let native_opt = snap.entries.get(id);
                    let has_local_copy = native_opt.is_some_and(|n| n.has_local_copy);
                    let link_mode = if snap.reads_agents_skills {
                        "direct"
                    } else if t.is_wsl {
                        "symlink"
                    } else {
                        "junction"
                    };
                    let state_tag = if !snap.available {
                        "offline"
                    } else if let Some(native) = native_opt {
                        if !native.enabled {
                            "disabled"
                        } else if snap.reads_agents_skills && !native.has_local_copy {
                            "direct"
                        } else if native.is_link && native.points_to_canonical {
                            "linked"
                        } else {
                            "copy"
                        }
                    } else {
                        "unlinked"
                    };
                    let display_path = if snap.reads_agents_skills && !has_local_copy {
                        format!("{}/{}", live.canonical_display.trim_end_matches('/'), id)
                    } else {
                        format!("{}/{}", t.skills_dir_display.trim_end_matches('/'), id)
                    };
                    let mut item = json!({
                        "instanceId": t.id,
                        "label": t.label,
                        "backend": t.backend,
                        "isWsl": t.is_wsl,
                        "readsAgentsSkills": snap.reads_agents_skills,
                        "linkMode": link_mode,
                        "state": state_tag,
                        "path": display_path,
                    });
                    if snap.reads_agents_skills {
                        if let Some(cfg) = &t.config_file_path {
                            item["configPath"] = json!(format_display_path(cfg));
                        } else if t.is_wsl && t.backend == "antigravity" {
                            item["configPath"] = json!("~/.gemini/config/skills.json");
                        }
                    }
                    item
                })
                .collect();

            state
                .controller
                .authorization(device, None)
                .check()
                .await
                .map_err(super::authorization_error)?;

            Ok(no_store(json!({
                "ok": true,
                "id": entry.id,
                "name": if parsed_name.is_empty() { entry.name } else { parsed_name },
                "description": if parsed_desc.is_empty() { entry.description } else { parsed_desc },
                "body": body,
                "skillMd": skill_md,
                "files": file_list,
                "fileCount": bundle.files.len(),
                "totalBytes": bundle.total_bytes(),
                "canonicalPath": format!("{}/{}", live.canonical_display.trim_end_matches('/'), id),
                "isExternalLink": entry.is_external_link,
                "targetPaths": target_paths,
            })))
        }
        "toggle" => {
            if read_only {
                return Err(SkillError::new(403, "当前为只读访问，无法修改 Skill 开关"));
            }
            let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
            validate_skill_id(id)?;
            let instance_id = payload["instanceId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| SkillError::new(400, "缺少目标会话实例 ID"))?;
            let enabled = payload["enabled"]
                .as_bool()
                .ok_or_else(|| SkillError::new(400, "开关状态必须为布尔值"))?;
            let expected_registry_rev = require_registry_revision(&payload)?;
            let expected_instance_rev = payload["expectedInstanceRevision"]
                .as_str()
                .ok_or_else(|| SkillError::new(400, "缺少目标实例 Skills 目录版本号"))?;

            let _write_guard = SKILLS_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("skillsSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let environments = preferences::detect(&state.controller.state_dir, false).await;
            let canonical_root = registry::canonical_skills_root(&environments)?;
            let canonical_for_scan = canonical_root.clone();
            let (doc, current_registry_rev, resolved_paths) = tokio::task::spawn_blocking(move || {
                registry::scan_canonical_store_with_paths(&canonical_for_scan)
            })
            .await
            .unwrap_or_else(|_| Err(SkillError::new(503, "无法读取 ~/.agents/skills 源目录")))?;
            if current_registry_rev != expected_registry_rev {
                return Err(SkillError::revision_conflict(
                    None,
                    "~/.agents/skills 源目录已被其他操作更新，请重新读取核对",
                ));
            }
            let Some(entry) = doc.skills.get(id) else {
                return Err(SkillError::new(404, "该 Skill 已不在 ~/.agents/skills 中，请重新读取"));
            };

            let sidebar_ids = enabled_sidebar_ids(&state).await;
            let targets = resolve_targets(&environments, sidebar_ids.as_ref(), Some(&canonical_root));
            let target = targets
                .iter()
                .find(|t| t.id == instance_id)
                .ok_or_else(|| SkillError::new(404, "目标会话实例当前不可用，请重新读取"))?;

            let canonical_skill_dir = registry::skill_dir(&canonical_root, id);
            let sync_action = if enabled {
                SkillSyncAction::Link {
                    canonical_dir: &canonical_skill_dir,
                    skill_name: &entry.name,
                    converge_local_copy: false,
                }
            } else {
                SkillSyncAction::Disable {
                    canonical_dir: Some(&canonical_skill_dir),
                    skill_name: Some(&entry.name),
                    write_disable_override: true,
                }
            };
            let canonical_hint = CanonicalScanHint {
                canonical_root: canonical_root.clone(),
                doc: doc.clone(),
                resolved_paths,
            };

            write_instance_skill(
                target,
                id,
                sync_action,
                expected_instance_rev,
                &authorization,
                Some(&canonical_hint),
            )
            .await?;

            notify_skills_mutated(&state).await;

            let live_after = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            Ok(no_store(build_matrix_response(
                &live_after.doc,
                &live_after.rev,
                &live_after.canonical_display,
                &live_after.snapshots,
                is_desktop,
                read_only,
            )))
        }
        "upsert" => {
            if !desktop_management_allowed(&state, &device, read_only) {
                return Err(SkillError::new(
                    403,
                    "仅 Elves 本机可写端支持新增或编辑 Skill",
                ));
            }
            let mode = payload["mode"].as_str().unwrap_or("create");
            if !matches!(mode, "create" | "update") {
                return Err(SkillError::new(400, "保存模式仅支持 create 或 update"));
            }
            let skill_obj = payload
                .get("skill")
                .and_then(Value::as_object)
                .ok_or_else(|| SkillError::new(400, "缺少 Skill 配置对象"))?;
            let id = skill_obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default();
            validate_skill_id(id)?;
            let name = skill_obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            if name.chars().count() > MAX_NAME_CHARS || name.chars().any(char::is_control) {
                return Err(SkillError::new(400, "Skill 显示名称长度或格式无效"));
            }
            let description = skill_obj
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default();
            if description.chars().count() > MAX_DESC_CHARS
                || description
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            {
                return Err(SkillError::new(400, "Skill 描述超过上限或包含非法控制字符"));
            }
            let body = skill_obj
                .get("body")
                .and_then(Value::as_str)
                .ok_or_else(|| SkillError::new(400, "缺少 Skill 正文内容"))?;
            if body.trim().is_empty() {
                return Err(SkillError::new(400, "请输入 Skill 指令正文内容"));
            }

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

            let _write_guard = SKILLS_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("skillsSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let live = load_live_state(&state, false).await?;
            if live.rev != expected_registry_rev {
                return Err(SkillError::revision_conflict(
                    None,
                    "~/.agents/skills 源目录已被其他操作更新，请重新读取核对",
                ));
            }
            if mode == "create"
                && live
                    .doc
                    .skills
                    .keys()
                    .any(|existing_id| existing_id.eq_ignore_ascii_case(id))
            {
                return Err(SkillError::new(
                    409,
                    format!("~/.agents/skills 中已存在目录标识为「{id}」（或仅大小写不同）的 Skill"),
                ));
            }
            if mode == "update" && !live.doc.skills.contains_key(id) {
                return Err(SkillError::new(
                    404,
                    format!("Skill「{id}」已不存在，请重新读取"),
                ));
            }

            // 编辑时保留 ~/.agents/skills/<id>/ 原有的附带文件与未知 frontmatter 键，仅无损更新 SKILL.md。
            let prev_bundle = if mode == "update" {
                let canonical_for_read = live.canonical_root.clone();
                let id_owned = id.to_owned();
                Some(
                    tokio::task::spawn_blocking(move || {
                        registry::read_canonical_bundle(&canonical_for_read, &id_owned)
                    })
                    .await
                    .unwrap_or_else(|_| Err(SkillError::new(503, "读取现有 Skill 目录失败")))?,
                )
            } else {
                None
            };

            let prev_md = prev_bundle.as_ref().and_then(|b| b.skill_md_text().ok());
            let new_md = update_skill_md_fields(prev_md.as_deref(), name, description, body);
            if new_md.len() > MAX_SKILL_MD_BYTES {
                return Err(SkillError::new(413, "SKILL.md 超过 64 KiB 上限"));
            }
            let mut next_files = prev_bundle
                .as_ref()
                .map(|b| b.files.clone())
                .unwrap_or_default();
            next_files.insert("SKILL.md".into(), new_md.into_bytes());
            let next_bundle = SkillBundle { files: next_files };
            validate_bundle(&next_bundle)?;

            // 收集需要启用/收敛的在线实例以及未勾选但直读 ~/.agents/skills 的实例（需写原生禁用配置），并预校验 revision。
            let mut link_targets = Vec::new();
            let mut disable_targets = Vec::new();
            let mut skipped_offline = Vec::new();
            let mut already_linked_instances = Vec::new();

            match mode {
                "create" => {
                    let selected_set: HashSet<String> = requested_instances
                        .unwrap_or_default()
                        .into_iter()
                        .collect();
                    for snap in &live.snapshots {
                        let wants_on = selected_set.contains(&snap.target.id);
                        if !snap.available {
                            if wants_on {
                                skipped_offline.push(json!({
                                    "instanceId": snap.target.id,
                                    "label": snap.target.label,
                                    "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
                                }));
                            }
                            continue;
                        }
                        if (wants_on || snap.reads_agents_skills)
                            && let Some(exp) = expected_instance_revs.get(&snap.target.id)
                            && !exp.is_empty()
                            && exp != &snap.revision
                        {
                            return Err(SkillError::revision_conflict(
                                Some(snap.target.id.clone()),
                                format!(
                                    "{} Skills 目录已在外部变化，请重新读取核对后再保存",
                                    snap.target.label
                                ),
                            ));
                        }
                        if wants_on {
                            link_targets.push(snap.clone());
                        } else if snap.reads_agents_skills {
                            // 直读 ~/.agents/skills 的实例（本机 Codex、本机 Antigravity 及共享宿主机 .agents 的 WSL Antigravity）
                            // 未勾选时显式写入对应禁用配置，避免新建后原生自动生效。
                            disable_targets.push(snap.clone());
                        }
                    }
                }
                _ => {
                    for snap in &live.snapshots {
                        if !snap.available {
                            skipped_offline.push(json!({
                                "instanceId": snap.target.id,
                                "label": snap.target.label,
                                "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
                            }));
                            continue;
                        }
                        let Some(native) = snap.entries.get(id) else {
                            continue;
                        };
                        if !native.enabled {
                            continue;
                        }
                        if (snap.reads_agents_skills && !native.has_local_copy)
                            || (native.is_link && native.points_to_canonical)
                        {
                            // 已直读或软链指向 ~/.agents/skills/<id> 且无本地独立副本：只更新源目录即实时生效，无需改写实例目录。
                            already_linked_instances.push(snap.target.id.clone());
                            continue;
                        }
                        if let Some(exp) = expected_instance_revs.get(&snap.target.id)
                            && !exp.is_empty()
                            && exp != &snap.revision
                        {
                            return Err(SkillError::revision_conflict(
                                Some(snap.target.id.clone()),
                                format!(
                                    "{} Skills 目录已在外部变化，请重新读取核对后再保存",
                                    snap.target.label
                                ),
                            ));
                        }
                        // 若该已启用实例仍为旧版实体副本，借编辑机会顺手收敛。
                        link_targets.push(snap.clone());
                    }
                }
            }

            // 原子写入唯一源目录 ~/.agents/skills/<id>
            let id_for_write = id.to_owned();
            let bundle_for_write = next_bundle.clone();
            let (_, doc_written, _) = registry::mutate_canonical_checked(
                &state.controller.state_dir,
                &live.canonical_root,
                &live.rev,
                &authorization,
                move |_, canonical_dir| {
                    registry::write_canonical_bundle(canonical_dir, &id_for_write, &bundle_for_write)
                },
            )
            .await?;
            let mut updated_resolved = live.resolved_paths.clone();
            let canonical_skill_dir = registry::skill_dir(&live.canonical_root, id);
            updated_resolved.insert(
                id.to_owned(),
                std::fs::canonicalize(&canonical_skill_dir).unwrap_or_else(|_| canonical_skill_dir.clone()),
            );
            let post_write_hint = CanonicalScanHint {
                canonical_root: live.canonical_root.clone(),
                doc: doc_written,
                resolved_paths: updated_resolved,
            };

            let mut synced_instances = already_linked_instances;
            let mut failed_instances = Vec::new();
            for snap in &link_targets {
                // 写入 ~/.agents/skills/<id> 会同步改变直读型实例的快照修订号；
                // 此刻仍持有 SKILLS_WRITE 锁且已完成写入前外部 CAS 校验，刷新写入后基线修订号再写入。
                let effective_rev = if snap.reads_agents_skills {
                    refresh_instance_revision(&snap.target, Some(&post_write_hint))
                        .await
                        .unwrap_or_else(|_| snap.revision.clone())
                } else {
                    snap.revision.clone()
                };
                match write_instance_skill(
                    &snap.target,
                    id,
                    SkillSyncAction::Link {
                        canonical_dir: &canonical_skill_dir,
                        skill_name: name,
                        converge_local_copy: mode == "update",
                    },
                    &effective_rev,
                    &authorization,
                    Some(&post_write_hint),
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
            for snap in &disable_targets {
                let effective_rev = if snap.reads_agents_skills {
                    refresh_instance_revision(&snap.target, Some(&post_write_hint))
                        .await
                        .unwrap_or_else(|_| snap.revision.clone())
                } else {
                    snap.revision.clone()
                };
                if let Err(err) = write_instance_skill(
                    &snap.target,
                    id,
                    SkillSyncAction::Disable {
                        canonical_dir: Some(&canonical_skill_dir),
                        skill_name: Some(name),
                        write_disable_override: true,
                    },
                    &effective_rev,
                    &authorization,
                    Some(&post_write_hint),
                )
                .await
                {
                    failed_instances.push(json!({
                        "instanceId": snap.target.id,
                        "label": snap.target.label,
                        "message": err.message,
                    }));
                }
            }

            notify_skills_mutated(&state).await;

            let live_after = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body_json = build_matrix_response(
                &live_after.doc,
                &live_after.rev,
                &live_after.canonical_display,
                &live_after.snapshots,
                is_desktop,
                read_only,
            );
            body_json["syncReport"] = json!({
                "synced": synced_instances,
                "skippedOffline": skipped_offline,
                "failed": failed_instances,
            });
            Ok(no_store(body_json))
        }
        "delete" => {
            if !desktop_management_allowed(&state, &device, read_only) {
                return Err(SkillError::new(
                    403,
                    "仅 Elves 本机可写端支持删除 Skill",
                ));
            }
            let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
            validate_skill_id(id)?;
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

            let _write_guard = SKILLS_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("skillsSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let live = load_live_state(&state, false).await?;
            if live.rev != expected_registry_rev {
                return Err(SkillError::revision_conflict(
                    None,
                    "~/.agents/skills 源目录已被其他操作更新，请重新读取核对",
                ));
            }
            let Some(delete_entry) = live.doc.skills.get(id) else {
                return Err(SkillError::new(404, "该 Skill 已不存在，请重新读取"));
            };
            let delete_skill_name = delete_entry.name.clone();

            // 预校验全部需清理实例的 revision（含直读 ~/.agents/skills 的 Codex/Antigravity，需清理残留禁用配置与旧链接）。
            let mut to_clean = Vec::new();
            let mut skipped_offline = Vec::new();
            for snap in &live.snapshots {
                if !snap.available {
                    skipped_offline.push(json!({
                        "instanceId": snap.target.id,
                        "label": snap.target.label,
                        "reason": snap.error.clone().unwrap_or_else(|| "实例当前离线".into()),
                    }));
                    continue;
                }
                let needs_clean = snap.entries.contains_key(id) || snap.reads_agents_skills;
                if !needs_clean {
                    continue;
                }
                if let Some(exp) = expected_instance_revs.get(&snap.target.id)
                    && !exp.is_empty()
                    && exp != &snap.revision
                {
                    return Err(SkillError::revision_conflict(
                        Some(snap.target.id.clone()),
                        format!(
                            "{} Skills 目录已在外部变化，请重新读取核对后再删除",
                            snap.target.label
                        ),
                    ));
                }
                to_clean.push(snap);
            }

            // 先清理各在线实例中的软链/Junction 与残留禁用项，避免留下悬空断链或孤立禁用配置。
            let canonical_skill_dir = registry::skill_dir(&live.canonical_root, id);
            let delete_hint = live.canonical_hint();
            let mut cleaned = Vec::new();
            let mut failed = Vec::new();
            for snap in to_clean {
                match write_instance_skill(
                    &snap.target,
                    id,
                    SkillSyncAction::Disable {
                        canonical_dir: Some(&canonical_skill_dir),
                        skill_name: Some(&delete_skill_name),
                        write_disable_override: false,
                    },
                    &snap.revision,
                    &authorization,
                    Some(&delete_hint),
                )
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

            // 再 CAS 移除 ~/.agents/skills/<id> 源目录（若为外部链接则仅移除链接本身）。
            let id_for_rm = id.to_owned();
            registry::mutate_canonical_checked(
                &state.controller.state_dir,
                &live.canonical_root,
                &live.rev,
                &authorization,
                move |_, canonical_dir| registry::remove_canonical_bundle(canonical_dir, &id_for_rm),
            )
            .await?;

            notify_skills_mutated(&state).await;

            let live_after = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body_json = build_matrix_response(
                &live_after.doc,
                &live_after.rev,
                &live_after.canonical_display,
                &live_after.snapshots,
                is_desktop,
                read_only,
            );
            body_json["syncReport"] = json!({
                "synced": cleaned,
                "skippedOffline": skipped_offline,
                "failed": failed,
            });
            Ok(no_store(body_json))
        }
        "import" => {
            if !desktop_management_allowed(&state, &device, read_only) {
                return Err(SkillError::new(
                    403,
                    "仅 Elves 本机可写端支持从实例导入 Skill",
                ));
            }
            let items = payload["items"]
                .as_array()
                .filter(|arr| !arr.is_empty() && arr.len() <= model::MAX_SKILLS)
                .ok_or_else(|| SkillError::new(400, "请选择至少 1 个待导入的 Skill"))?;
            let expected_registry_rev = require_registry_revision(&payload)?;

            let _write_guard = SKILLS_WRITE.get_or_init(|| Mutex::new(())).lock().await;
            let authorization = state
                .controller
                .authorization(device, Some("skillsSettings"));
            authorization
                .check()
                .await
                .map_err(super::authorization_error)?;

            let live = load_live_state(&state, false).await?;
            if live.rev != expected_registry_rev {
                return Err(SkillError::revision_conflict(
                    None,
                    "~/.agents/skills 源目录已被其他操作更新，请重新读取核对",
                ));
            }

            let mut prepared: Vec<(String, String, SkillBundle)> = Vec::new();
            let mut seen_import_ids = HashSet::new();
            let mut seen_import_lower: BTreeMap<String, String> = BTreeMap::new();
            for item in items {
                let id = item["id"].as_str().map(str::trim).unwrap_or_default();
                validate_skill_id(id)?;
                if !seen_import_ids.insert(id.to_owned()) {
                    continue;
                }
                let lower = id.to_ascii_lowercase();
                if let Some(prev_id) = seen_import_lower.get(&lower)
                    && prev_id != id
                {
                    return Err(SkillError::new(
                        409,
                        format!("本次导入包含仅大小写不同的 Skill 标识「{prev_id}」与「{id}」"),
                    ));
                }
                if let Some(conflict_id) = live
                    .doc
                    .skills
                    .keys()
                    .find(|existing_id| existing_id.eq_ignore_ascii_case(id) && existing_id.as_str() != id)
                {
                    return Err(SkillError::new(
                        409,
                        format!("导入的「{id}」与 ~/.agents/skills 中已有的「{conflict_id}」仅大小写不同，已阻止冲突覆盖"),
                    ));
                }
                seen_import_lower.insert(lower, id.to_owned());
                let source_id = item["sourceInstanceId"]
                    .as_str()
                    .map(str::trim)
                    .unwrap_or_default();
                // 严格按用户审阅确认的 sourceInstanceId 导出，源失效时返回 409，绝不静默换源。
                let source_snap = if source_id.is_empty() {
                    live.snapshots
                        .iter()
                        .find(|s| s.available && s.entries.contains_key(id))
                } else {
                    live.snapshots
                        .iter()
                        .find(|s| s.available && s.target.id == source_id && s.entries.contains_key(id))
                }
                .ok_or_else(|| {
                    SkillError::revision_conflict(
                        (!source_id.is_empty()).then(|| source_id.to_owned()),
                        format!("源实例中已无法读取 Skill「{id}」，请重新读取核对"),
                    )
                })?;

                let bundle = export_instance_skill(&source_snap.target, id).await?;
                let md_text = bundle.skill_md_text()?;
                let (parsed_name, _) = frontmatter::parse_skill_frontmatter(&md_text);
                let skill_name = if parsed_name.is_empty() {
                    id.to_owned()
                } else {
                    parsed_name
                };
                prepared.push((id.to_owned(), skill_name, bundle));
            }

            let imported_count = prepared.len();
            let pairs_for_write: Vec<(String, SkillBundle)> = prepared
                .iter()
                .map(|(id, _, b)| (id.clone(), b.clone()))
                .collect();

            // 批量原子写入 ~/.agents/skills/<id>（中途失败自动回滚此前条目）
            let (_, doc_imported, _) = registry::mutate_canonical_checked(
                &state.controller.state_dir,
                &live.canonical_root,
                &live.rev,
                &authorization,
                move |_, canonical_dir| {
                    let mut prevs: Vec<(String, Option<SkillBundle>)> =
                        Vec::with_capacity(pairs_for_write.len());
                    for (id, bundle) in pairs_for_write {
                        let prev = registry::read_canonical_bundle(canonical_dir, &id).ok();
                        if let Err(err) =
                            registry::write_canonical_bundle(canonical_dir, &id, &bundle)
                        {
                            for (done_id, done_prev) in prevs.into_iter().rev() {
                                if let Some(old_bundle) = done_prev {
                                    let _ = registry::write_canonical_bundle(
                                        canonical_dir,
                                        &done_id,
                                        &old_bundle,
                                    );
                                } else {
                                    let _ = registry::remove_canonical_bundle(
                                        canonical_dir,
                                        &done_id,
                                    );
                                }
                            }
                            return Err(err);
                        }
                        prevs.push((id, prev));
                    }
                    Ok(())
                },
            )
            .await?;

            // 导入到 ~/.agents/skills 后，自动将原实例中的独立副本收敛：
            // - 直读 ~/.agents/skills 的实例直接清理旧副本并清除禁用项（无需多余软链）；
            // - 其余实例将独立副本替换为指向 ~/.agents/skills/<id> 的软链/Junction。
            let mut imported_resolved = live.resolved_paths.clone();
            for (id, _, _) in &prepared {
                let dir = registry::skill_dir(&live.canonical_root, id);
                imported_resolved.insert(
                    id.clone(),
                    std::fs::canonicalize(&dir).unwrap_or(dir),
                );
            }
            let import_hint = CanonicalScanHint {
                canonical_root: live.canonical_root.clone(),
                doc: doc_imported,
                resolved_paths: imported_resolved,
            };
            let mut latest_revs: BTreeMap<String, String> = BTreeMap::new();
            for snap in &live.snapshots {
                if !snap.available {
                    continue;
                }
                let rev = if snap.reads_agents_skills {
                    refresh_instance_revision(&snap.target, Some(&import_hint))
                        .await
                        .unwrap_or_else(|_| snap.revision.clone())
                } else {
                    snap.revision.clone()
                };
                latest_revs.insert(snap.target.id.clone(), rev);
            }
            for (id, skill_name, _) in &prepared {
                let canonical_skill_dir = registry::skill_dir(&live.canonical_root, id);
                for snap in &live.snapshots {
                    if !snap.available {
                        continue;
                    }
                    let Some(native) = snap.entries.get(id) else {
                        continue;
                    };
                    if native.points_to_canonical && !native.has_local_copy {
                        continue;
                    }
                    let rev = latest_revs
                        .get(&snap.target.id)
                        .cloned()
                        .unwrap_or_else(|| snap.revision.clone());
                    if let Ok(new_rev) = write_instance_skill(
                        &snap.target,
                        id,
                        SkillSyncAction::Link {
                            canonical_dir: &canonical_skill_dir,
                            skill_name,
                            converge_local_copy: true,
                        },
                        &rev,
                        &authorization,
                        Some(&import_hint),
                    )
                    .await
                    {
                        latest_revs.insert(snap.target.id.clone(), new_rev);
                    }
                }
            }

            notify_skills_mutated(&state).await;

            let live_after = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body_json = build_matrix_response(
                &live_after.doc,
                &live_after.rev,
                &live_after.canonical_display,
                &live_after.snapshots,
                is_desktop,
                read_only,
            );
            body_json["importedCount"] = json!(imported_count);
            Ok(no_store(body_json))
        }
        _ => Err(SkillError::new(400, "不支持的 Skills 操作类型")),
    }
}
