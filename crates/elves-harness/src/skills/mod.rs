//! 跨实例统一 Skills 管理子系统入口（`POST /api/settings/skills`）。
//!
//! 职责边界：
//! - 统一仓库（`<state_dir>/skills-registry.json` + `<state_dir>/skills/<id>/`）保存规范 Skill 包，与 `harness.db` 隔离；
//! - 各已安装且 `ready` 实例的用户级 Skills 目录作为活态启停状态、修订号与未纳管发现的真源；
//! - 严格区分本机可写管理、远程脱敏切换与只读访问，写操作完成后失效 Codex/Claude 技能缓存并广播
//!   `remote/settingsChanged(kind:"skills")` 刷新输入区 `/` Skill 目录，绝不触发无关模型重探。
use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::{RejectReason, WebState, authorized, preferences};

pub(crate) mod frontmatter;
pub(crate) mod model;
pub(crate) mod reconcile;
pub(crate) mod registry;
pub(crate) mod transport;
#[cfg(test)]
mod tests;

use frontmatter::{parse_skill_frontmatter, split_skill_md, update_skill_md_fields};
use model::{
    MAX_DESC_CHARS, MAX_NAME_CHARS, MAX_SKILL_MD_BYTES, SkillBundle, SkillEntry, SkillError,
    compute_bundle_hash, now_ms, validate_bundle, validate_skill_id,
};
use reconcile::build_matrix_response;
use transport::{export_instance_skill, read_all_snapshots, resolve_targets, write_instance_skill};

static SKILLS_WRITE: OnceLock<Mutex<()>> = OnceLock::new();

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

async fn load_live_state(
    state: &WebState,
    force_env: bool,
) -> Result<(model::SkillRegistryDocument, String, Vec<model::NativeSkillsSnapshot>), SkillError> {
    let (doc, rev) = registry::read(&state.controller.state_dir)?;
    let environments = preferences::detect(&state.controller.state_dir, force_env).await;
    let sidebar_ids = enabled_sidebar_ids(state).await;
    let targets = resolve_targets(&environments, sidebar_ids.as_ref());
    let snapshots = read_all_snapshots(&targets).await;
    Ok((doc, rev, snapshots))
}

fn post_commit_read_error(_: SkillError) -> SkillError {
    SkillError::outcome_unknown("Skill 配置已写入，但重新读取最新状态失败，请点击重新读取核对")
}

fn require_registry_revision(payload: &Value) -> Result<&str, SkillError> {
    payload["expectedRegistryRevision"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SkillError::new(400, "缺少统一 Skills 仓库版本号，请重新读取后重试"))
}

async fn notify_skills_mutated(state: &WebState) {
    // 失效 Codex 与 Claude 服务端技能目录缓存，再广播独立 skillsRevision 触发输入区 `/` 目录刷新。
    state.controller.harness.invalidate_skills_cache().await;
    state.controller.claude.invalidate_skills_cache().await;
    state
        .controller
        .shared_settings
        .skills_settings_changed(&state.controller);
}

fn build_skill_entry(id: &str, bundle: &SkillBundle) -> Result<SkillEntry, SkillError> {
    let md = bundle.skill_md_text()?;
    let (parsed_name, parsed_desc) = parse_skill_frontmatter(&md);
    let name = if parsed_name.is_empty() {
        id.to_owned()
    } else {
        parsed_name.chars().take(MAX_NAME_CHARS).collect()
    };
    let description: String = parsed_desc.chars().take(MAX_DESC_CHARS).collect();
    Ok(SkillEntry {
        id: id.to_owned(),
        name,
        description,
        content_hash: compute_bundle_hash(&bundle.files),
        file_count: bundle.files.len(),
        total_bytes: bundle.total_bytes(),
        updated_at: now_ms(),
    })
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
            let (doc, rev, snapshots) = load_live_state(&state, force).await?;
            state
                .controller
                .authorization(device, None)
                .check()
                .await
                .map_err(super::authorization_error)?;
            Ok(no_store(build_matrix_response(
                &doc,
                &rev,
                &snapshots,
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
            let (doc, _) = registry::read(&state.controller.state_dir)?;
            let entry = doc
                .skills
                .get(id)
                .cloned()
                .ok_or_else(|| SkillError::new(404, "未找到指定的统一 Skill"))?;
            let state_dir = state.controller.state_dir.clone();
            let id_owned = id.to_owned();
            let bundle = tokio::task::spawn_blocking(move || {
                registry::read_canonical_bundle(&state_dir, &id_owned)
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
            let environments = preferences::detect(&state.controller.state_dir, false).await;
            let sidebar_ids = enabled_sidebar_ids(&state).await;
            let targets = resolve_targets(&environments, sidebar_ids.as_ref());
            let target_paths: Vec<Value> = targets
                .iter()
                .map(|t| {
                    json!({
                        "instanceId": t.id,
                        "label": t.label,
                        "backend": t.backend,
                        "isWsl": t.is_wsl,
                        "path": format!("{}/{}", t.skills_dir_display.trim_end_matches('/'), id),
                    })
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

            let (doc, current_registry_rev) = registry::read(&state.controller.state_dir)?;
            if current_registry_rev != expected_registry_rev {
                return Err(SkillError::revision_conflict(
                    None,
                    "统一 Skills 仓库已被其他窗口更新，请重新读取核对",
                ));
            }
            if !doc.skills.contains_key(id) {
                return Err(SkillError::new(404, "该 Skill 已不在统一列表中，请重新读取"));
            }

            let bundle = if enabled {
                let state_dir = state.controller.state_dir.clone();
                let id_owned = id.to_owned();
                Some(
                    tokio::task::spawn_blocking(move || {
                        registry::read_canonical_bundle(&state_dir, &id_owned)
                    })
                    .await
                    .unwrap_or_else(|_| Err(SkillError::new(503, "无法读取统一仓库中的 Skill 目录")))?,
                )
            } else {
                None
            };

            let environments = preferences::detect(&state.controller.state_dir, false).await;
            let sidebar_ids = enabled_sidebar_ids(&state).await;
            let targets = resolve_targets(&environments, sidebar_ids.as_ref());
            let target = targets
                .iter()
                .find(|t| t.id == instance_id)
                .ok_or_else(|| SkillError::new(404, "目标会话实例当前不可用，请重新读取"))?;

            write_instance_skill(
                target,
                id,
                bundle.as_ref(),
                expected_instance_rev,
                &authorization,
            )
            .await?;

            notify_skills_mutated(&state).await;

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

            let (existing_doc, existing_rev, snapshots) = load_live_state(&state, false).await?;
            if existing_rev != expected_registry_rev {
                return Err(SkillError::revision_conflict(
                    None,
                    "统一 Skills 仓库已被其他窗口更新，请重新读取核对",
                ));
            }
            if mode == "create"
                && existing_doc
                    .skills
                    .keys()
                    .any(|existing_id| existing_id.eq_ignore_ascii_case(id))
            {
                return Err(SkillError::new(
                    409,
                    format!("已存在目录标识为「{id}」（或仅大小写不同）的 Skill，请更换标识或直接编辑"),
                ));
            }
            if mode == "update" && !existing_doc.skills.contains_key(id) {
                return Err(SkillError::new(
                    404,
                    format!("Skill「{id}」已不存在，请重新读取"),
                ));
            }

            // 编辑时保留原目录内的附带文件（scripts/references/assets）及未知 frontmatter 键，仅无损更新 SKILL.md。
            let prev_bundle = if mode == "update" {
                let state_dir = state.controller.state_dir.clone();
                let id_owned = id.to_owned();
                Some(
                    tokio::task::spawn_blocking(move || {
                        registry::read_canonical_bundle(&state_dir, &id_owned)
                    })
                    .await
                    .unwrap_or_else(|_| Err(SkillError::new(503, "读取现有 Skill 目录失败")))?,
                )
            } else {
                None
            };

            let prev_md = prev_bundle
                .as_ref()
                .and_then(|b| b.skill_md_text().ok());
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
            let next_entry = build_skill_entry(id, &next_bundle)?;

            // 预校验所有在线待同步目标实例的 revision，避免写完仓库才因外部冲突报错。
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
                            return Err(SkillError::revision_conflict(
                                Some(snap.target.id.clone()),
                                format!(
                                    "{} Skills 目录已在外部变化，请重新读取核对后再保存",
                                    snap.target.label
                                ),
                            ));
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
                            .get(id)
                            .is_some_and(|entry| entry.enabled)
                        {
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
                        online_targets.push(snap.clone());
                    }
                }
            }

            // 先写规范目录，再 CAS 提交索引；若索引提交失败立即回滚目录。
            let state_dir_write = state.controller.state_dir.clone();
            let id_write = id.to_owned();
            let bundle_write = next_bundle.clone();
            tokio::task::spawn_blocking(move || {
                registry::write_canonical_bundle(&state_dir_write, &id_write, &bundle_write)
            })
            .await
            .unwrap_or_else(|_| Err(SkillError::new(503, "保存统一 Skill 目录失败")))?;

            let entry_for_doc = next_entry.clone();
            if let Err(err) = registry::mutate_checked(
                &state.controller.state_dir,
                &existing_rev,
                &authorization,
                move |doc| {
                    doc.skills.insert(entry_for_doc.id.clone(), entry_for_doc);
                    Ok(())
                },
            )
            .await
            {
                let rollback_dir = state.controller.state_dir.clone();
                let rollback_id = id.to_owned();
                let _ = tokio::task::spawn_blocking(move || {
                    if let Some(prev) = prev_bundle {
                        let _ = registry::write_canonical_bundle(&rollback_dir, &rollback_id, &prev);
                    } else {
                        let _ = registry::remove_canonical_bundle(&rollback_dir, &rollback_id);
                    }
                })
                .await;
                return Err(err);
            }

            let mut synced_instances = Vec::new();
            let mut failed_instances = Vec::new();
            for snap in &online_targets {
                match write_instance_skill(
                    &snap.target,
                    id,
                    Some(&next_bundle),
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

            notify_skills_mutated(&state).await;

            let (doc_after, rev_after, snapshots_after) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body_json = build_matrix_response(
                &doc_after,
                &rev_after,
                &snapshots_after,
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

            let (existing_doc, existing_rev, snapshots) = load_live_state(&state, false).await?;
            if existing_rev != expected_registry_rev {
                return Err(SkillError::revision_conflict(
                    None,
                    "统一 Skills 仓库已被其他窗口更新，请重新读取核对",
                ));
            }
            if !existing_doc.skills.contains_key(id) {
                return Err(SkillError::new(404, "该 Skill 已不存在，请重新读取"));
            }

            // 两阶段删除：先完成全部目标实例 revision 预校验，再先提交仓库删除与规范目录清理，最后清理各实例目录。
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

            let id_owned = id.to_owned();
            registry::mutate_checked(
                &state.controller.state_dir,
                &existing_rev,
                &authorization,
                move |doc| {
                    doc.skills.remove(&id_owned);
                    Ok(())
                },
            )
            .await?;

            let state_dir_rm = state.controller.state_dir.clone();
            let id_rm = id.to_owned();
            let _ = tokio::task::spawn_blocking(move || {
                registry::remove_canonical_bundle(&state_dir_rm, &id_rm)
            })
            .await;

            let mut cleaned = Vec::new();
            let mut failed = Vec::new();
            for snap in to_clean {
                match write_instance_skill(&snap.target, id, None, &snap.revision, &authorization)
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

            notify_skills_mutated(&state).await;

            let (doc_after, rev_after, snapshots_after) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body_json = build_matrix_response(
                &doc_after,
                &rev_after,
                &snapshots_after,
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

            let (existing_doc, existing_rev, snapshots) = load_live_state(&state, false).await?;
            if existing_rev != expected_registry_rev {
                return Err(SkillError::revision_conflict(
                    None,
                    "统一 Skills 仓库已被其他窗口更新，请重新读取核对",
                ));
            }

            let mut prepared: Vec<(SkillEntry, SkillBundle)> = Vec::new();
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
                if let Some(conflict_id) = existing_doc
                    .skills
                    .keys()
                    .find(|existing_id| existing_id.eq_ignore_ascii_case(id) && existing_id.as_str() != id)
                {
                    return Err(SkillError::new(
                        409,
                        format!("导入的「{id}」与统一仓库中已有的「{conflict_id}」仅大小写不同，已阻止冲突覆盖"),
                    ));
                }
                seen_import_lower.insert(lower, id.to_owned());
                let source_id = item["sourceInstanceId"]
                    .as_str()
                    .map(str::trim)
                    .unwrap_or_default();
                // 严格按用户审阅确认的 sourceInstanceId 导出，源失效时返回 409，绝不静默换源。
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
                    SkillError::revision_conflict(
                        (!source_id.is_empty()).then(|| source_id.to_owned()),
                        format!("源实例中已无法读取 Skill「{id}」，请重新读取核对"),
                    )
                })?;

                let bundle = export_instance_skill(&source_snap.target, id).await?;
                let entry = build_skill_entry(id, &bundle)?;
                prepared.push((entry, bundle));
            }

            // 先备份既有目录以便索引提交失败时完整回滚，再写入统一规范目录。
            let state_dir_write = state.controller.state_dir.clone();
            let pairs_for_write: Vec<(String, SkillBundle)> = prepared
                .iter()
                .map(|(e, b)| (e.id.clone(), b.clone()))
                .collect();
            let backups: Vec<(String, Option<SkillBundle>)> = tokio::task::spawn_blocking(move || {
                let mut prevs: Vec<(String, Option<SkillBundle>)> =
                    Vec::with_capacity(pairs_for_write.len());
                for (id, bundle) in pairs_for_write {
                    let prev = registry::read_canonical_bundle(&state_dir_write, &id).ok();
                    if let Err(err) =
                        registry::write_canonical_bundle(&state_dir_write, &id, &bundle)
                    {
                        // 批次中途写入失败时立即回滚此前已落盘的规范目录，保持磁盘与索引一致。
                        for (done_id, done_prev) in prevs.into_iter().rev() {
                            if let Some(old_bundle) = done_prev {
                                let _ = registry::write_canonical_bundle(
                                    &state_dir_write,
                                    &done_id,
                                    &old_bundle,
                                );
                            } else {
                                let _ = registry::remove_canonical_bundle(
                                    &state_dir_write,
                                    &done_id,
                                );
                            }
                        }
                        return Err(err);
                    }
                    prevs.push((id, prev));
                }
                Ok::<_, SkillError>(prevs)
            })
            .await
            .unwrap_or_else(|_| Err(SkillError::new(503, "写入导入 Skill 目录失败")))?;

            let imported_count = prepared.len();
            let entries_to_insert: Vec<SkillEntry> = prepared.into_iter().map(|(e, _)| e).collect();
            if let Err(err) = registry::mutate_checked(
                &state.controller.state_dir,
                &existing_rev,
                &authorization,
                move |doc| {
                    for entry in entries_to_insert {
                        doc.skills.insert(entry.id.clone(), entry);
                    }
                    Ok(())
                },
            )
            .await
            {
                let rollback_dir = state.controller.state_dir.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    for (id, prev) in backups.into_iter().rev() {
                        if let Some(bundle) = prev {
                            let _ = registry::write_canonical_bundle(&rollback_dir, &id, &bundle);
                        } else {
                            let _ = registry::remove_canonical_bundle(&rollback_dir, &id);
                        }
                    }
                })
                .await;
                return Err(err);
            }

            notify_skills_mutated(&state).await;

            let (doc_after, rev_after, snapshots_after) = load_live_state(&state, false)
                .await
                .map_err(post_commit_read_error)?;
            let mut body_json = build_matrix_response(
                &doc_after,
                &rev_after,
                &snapshots_after,
                is_desktop,
                read_only,
            );
            body_json["importedCount"] = json!(imported_count);
            Ok(no_store(body_json))
        }
        _ => Err(SkillError::new(400, "不支持的 Skills 操作类型")),
    }
}
