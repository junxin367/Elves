//! 统一 Skills 管理从实例批量导入与副本收敛动作处理（`import`）。
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use axum::response::Response;
use futures_util::future::join_all;
use serde_json::{Value, json};

use crate::HarnessAuthorization;

use crate::extension_store::http::{
    ExtensionImportHandler, ExtensionRequestCtx, desktop_management_allowed, no_store,
    require_registry_revision,
};

use super::frontmatter;
use super::model::{
    self, SkillBundle, SkillError, SkillRegistryDocument, SkillTarget, validate_skill_id,
};
use super::registry;
use super::transport::{
    CanonicalScanHint, SkillSyncAction, export_instance_skill, refresh_instance_revision,
    write_instance_skill,
};
use super::{
    LiveSkillsState, SkillsEndpoint, build_matrix_json, load_live_state, load_live_state_for_write,
    notify_skills_mutated, post_commit_read_error, skills_store,
};

const MISSING_REGISTRY_REV_MSG: &str = "缺少 ~/.agents/skills 源目录版本号，请重新读取后重试";

impl ExtensionImportHandler for SkillsEndpoint {
    async fn handle_import(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, SkillError> {
        handle_import(ctx, payload).await
    }
}

fn collect_import_export_jobs<'a>(
    items: &[Value],
    live: &'a LiveSkillsState,
) -> Result<Vec<(String, &'a SkillTarget)>, SkillError> {
    let mut export_jobs: Vec<(String, &SkillTarget)> = Vec::new();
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
        if let Some(conflict_id) =
            live.doc.skills.keys().find(|existing_id| {
                existing_id.eq_ignore_ascii_case(id) && existing_id.as_str() != id
            })
        {
            return Err(SkillError::new(
                409,
                format!(
                    "导入的「{id}」与 ~/.agents/skills 中已有的「{conflict_id}」仅大小写不同，已阻止冲突覆盖"
                ),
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
        export_jobs.push((id.to_owned(), &source_snap.target));
    }
    Ok(export_jobs)
}

async fn export_and_prepare_bundles(
    export_jobs: Vec<(String, &SkillTarget)>,
) -> Result<Vec<(String, String, SkillBundle)>, SkillError> {
    // 并发导出全部待导入 Skill 目录包（含跨实例与多条 WSL Skill）。
    let exported = join_all(export_jobs.into_iter().map(|(id, target)| async move {
        let res = export_instance_skill(target, &id).await;
        (id, res)
    }))
    .await;

    let mut prepared: Vec<(String, String, SkillBundle)> = Vec::with_capacity(exported.len());
    for (id, res) in exported {
        let bundle = res?;
        let md_text = bundle.skill_md_text()?;
        let (parsed_name, _) = frontmatter::parse_skill_frontmatter(&md_text);
        let skill_name = if parsed_name.is_empty() {
            id.clone()
        } else {
            parsed_name
        };
        prepared.push((id, skill_name, bundle));
    }
    Ok(prepared)
}

async fn write_imported_bundles_atomic(
    state_dir: &Path,
    live: &LiveSkillsState,
    pairs_for_write: Vec<(String, SkillBundle)>,
    authorization: &HarnessAuthorization,
) -> Result<SkillRegistryDocument, SkillError> {
    // 批量原子写入 ~/.agents/skills/<id>（中途失败自动回滚此前条目）
    let (_, doc_imported, _) = registry::mutate_canonical_checked(
        state_dir,
        &live.canonical_root,
        &live.rev,
        authorization,
        move |_, canonical_dir| {
            let mut prevs: Vec<(String, Option<SkillBundle>)> =
                Vec::with_capacity(pairs_for_write.len());
            for (id, bundle) in pairs_for_write {
                let prev = registry::read_canonical_bundle(canonical_dir, &id).ok();
                if let Err(err) = registry::write_canonical_bundle(canonical_dir, &id, &bundle) {
                    for (done_id, done_prev) in prevs.into_iter().rev() {
                        if let Some(old_bundle) = done_prev {
                            let _ = registry::write_canonical_bundle(
                                canonical_dir,
                                &done_id,
                                &old_bundle,
                            );
                        } else {
                            let _ = registry::remove_canonical_bundle(canonical_dir, &done_id);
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
    Ok(doc_imported)
}

async fn converge_imported_instances(
    state_dir: &Path,
    live: &LiveSkillsState,
    prepared: &[(String, String, SkillBundle)],
    doc_imported: SkillRegistryDocument,
    authorization: &HarnessAuthorization,
) {
    // 导入到 ~/.agents/skills 后，自动将原实例中的独立副本收敛：
    // - 直读 ~/.agents/skills 的实例直接清理旧副本并清除禁用项（无需多余软链）；
    // - 其余实例将独立副本替换为指向 ~/.agents/skills/<id> 的软链/Junction。
    let mut imported_resolved = live.resolved_paths.clone();
    for (id, _, _) in prepared {
        let dir = registry::skill_dir(&live.canonical_root, id);
        imported_resolved.insert(id.clone(), std::fs::canonicalize(&dir).unwrap_or(dir));
    }
    let import_hint = CanonicalScanHint {
        canonical_root: live.canonical_root.clone(),
        doc: doc_imported,
        resolved_paths: imported_resolved,
    };
    // 按实例维度并发收敛（跨实例并发，同一实例内按条目顺序链式传递最新 revision 避免自撞 409）。
    let converge_items: Vec<(String, String, PathBuf)> = prepared
        .iter()
        .map(|(id, skill_name, _)| {
            (
                id.clone(),
                skill_name.clone(),
                registry::skill_dir(&live.canonical_root, id),
            )
        })
        .collect();
    let _ = join_all(live.snapshots.iter().filter(|s| s.available).map(|snap| {
        let hint_ref = &import_hint;
        let items_ref = &converge_items;
        async move {
            let pending_for_inst: Vec<&(String, String, PathBuf)> = items_ref
                .iter()
                .filter(|(id, _, _)| {
                    snap.entries.get(id).is_some_and(|native| {
                        !(native.points_to_canonical && !native.has_local_copy)
                    })
                })
                .collect();
            if pending_for_inst.is_empty() {
                // OPT-015：即使本机 Antigravity 无待收敛副本，也借导入写路径执行一次幂等外部 Junction 对账（无差异零写盘）。
                if snap.target.id == "antigravity:local" {
                    super::antigravity_junction::reconcile_local_antigravity_under_registry_lock(
                        state_dir,
                        &snap.target,
                    )
                    .await;
                }
                return;
            }
            let inst_lock = skills_store().instance_lock(&snap.target.id);
            let _inst_guard = inst_lock.lock().await;
            let mut rev = if snap.reads_agents_skills {
                refresh_instance_revision(&snap.target, Some(hint_ref))
                    .await
                    .unwrap_or_else(|_| snap.revision.clone())
            } else {
                snap.revision.clone()
            };
            for (id, skill_name, canonical_skill_dir) in pending_for_inst {
                if let Ok(written) = write_instance_skill(
                    &snap.target,
                    id,
                    SkillSyncAction::Link {
                        canonical_dir: canonical_skill_dir,
                        skill_name,
                        converge_local_copy: true,
                    },
                    &rev,
                    authorization,
                    Some(hint_ref),
                )
                .await
                {
                    rev = written.revision;
                }
            }
        }
    }))
    .await;
}

async fn handle_import(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, SkillError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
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
    let expected_registry_rev = require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;

    let _write_guard = skills_store().write_registry().await;
    let authorization = state
        .controller
        .authorization(device, Some("skillsSettings"));
    authorization
        .check()
        .await
        .map_err(super::super::authorization_error)?;

    let live = load_live_state_for_write(&state).await?;
    if live.rev != expected_registry_rev {
        return Err(SkillError::revision_conflict(
            None,
            "~/.agents/skills 源目录已被其他操作更新，请重新读取核对",
        ));
    }

    let export_jobs = collect_import_export_jobs(items, &live)?;
    let prepared = export_and_prepare_bundles(export_jobs).await?;
    let imported_count = prepared.len();
    let pairs_for_write: Vec<(String, SkillBundle)> = prepared
        .iter()
        .map(|(id, _, b)| (id.clone(), b.clone()))
        .collect();

    // 开始落盘导入前先失效热缓存，避免多步写入窗口期内并发只读命中导入前快照。
    skills_store().invalidate(&state.controller.state_dir);
    let doc_imported = write_imported_bundles_atomic(
        &state.controller.state_dir,
        &live,
        pairs_for_write,
        &authorization,
    )
    .await?;

    converge_imported_instances(
        &state.controller.state_dir,
        &live,
        &prepared,
        doc_imported,
        &authorization,
    )
    .await;

    notify_skills_mutated(&state, true).await;

    let (live_after, seq) = load_live_state(&state, false)
        .await
        .map_err(post_commit_read_error)?;
    let mut body_json = build_matrix_json(&live_after, seq, is_desktop, read_only);
    body_json["importedCount"] = json!(imported_count);
    Ok(no_store(body_json))
}
