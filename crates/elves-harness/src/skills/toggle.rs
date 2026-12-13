//! 统一 Skills 管理启停开关动作处理（`toggle`、`toggleBatch`）。
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use axum::response::Response;
use futures_util::future::join_all;
use serde_json::{Value, json};

use crate::HarnessAuthorization;

use crate::extension_store::http::{
    ExtensionRequestCtx, ExtensionToggleHandler, enabled_sidebar_ids, no_store,
    require_registry_revision,
};
use crate::extension_store::transport::WrittenInstanceSnapshot;
use crate::extension_store::{batch_failure_item, dedup_toggle_batch_targets, sorted_sidebar_key};
use crate::{WebState, preferences};

use super::model::{
    NativeSkillsSnapshot, SkillError, SkillRegistryDocument, SkillTarget, validate_skill_id,
};
use super::registry;
use super::transport::{CanonicalScanHint, SkillSyncAction, resolve_targets, write_instance_skill};
use super::{
    SkillsEndpoint, build_matrix_json, finalize_mutated_matrix_response, load_live_state,
    post_commit_read_error, skills_store,
};

const MISSING_REGISTRY_REV_MSG: &str = "缺少 ~/.agents/skills 源目录版本号，请重新读取后重试";

impl ExtensionToggleHandler for SkillsEndpoint {
    async fn handle_toggle(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, SkillError> {
        handle_toggle(ctx, payload).await
    }

    async fn handle_toggle_batch(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, SkillError> {
        handle_toggle_batch(ctx, payload).await
    }
}

struct ToggleCanonicalContext {
    canonical_root: PathBuf,
    doc: SkillRegistryDocument,
    current_registry_rev: String,
    resolved_paths: BTreeMap<String, PathBuf>,
    skill_name: String,
    sidebar_key: Option<Vec<String>>,
    targets: Vec<SkillTarget>,
}

async fn load_canonical_for_toggle(
    state: &WebState,
    id: &str,
    expected_registry_rev: &str,
) -> Result<ToggleCanonicalContext, SkillError> {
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
        return Err(SkillError::new(
            404,
            "该 Skill 已不在 ~/.agents/skills 中，请重新读取",
        ));
    };
    let skill_name = entry.name.clone();
    let sidebar_ids = enabled_sidebar_ids(state).await;
    let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
    let targets = resolve_targets(&environments, sidebar_ids.as_ref(), Some(&canonical_root));
    Ok(ToggleCanonicalContext {
        canonical_root,
        doc,
        current_registry_rev,
        resolved_paths,
        skill_name,
        sidebar_key,
        targets,
    })
}

fn build_toggle_sync_action<'a>(
    enabled: bool,
    canonical_dir: &'a Path,
    skill_name: &'a str,
) -> SkillSyncAction<'a> {
    if enabled {
        SkillSyncAction::Link {
            canonical_dir,
            skill_name,
            converge_local_copy: false,
        }
    } else {
        SkillSyncAction::Disable {
            canonical_dir: Some(canonical_dir),
            skill_name: Some(skill_name),
            write_disable_override: true,
        }
    }
}

async fn handle_toggle(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, SkillError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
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
    let expected_registry_rev = require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;
    let expected_instance_rev = payload["expectedInstanceRevision"]
        .as_str()
        .ok_or_else(|| SkillError::new(400, "缺少目标实例 Skills 目录版本号"))?;

    // 只读源目录、仅写入目标单个实例：持读锁 + 目标实例级互斥锁，不同实例完全并发。
    let _registry_guard = skills_store().read_registry().await;
    let inst_lock = skills_store().instance_lock(instance_id);
    let _inst_guard = inst_lock.lock().await;
    let authorization = state
        .controller
        .authorization(device, Some("skillsSettings"));
    authorization
        .check()
        .await
        .map_err(super::super::authorization_error)?;

    let ToggleCanonicalContext {
        canonical_root,
        doc,
        current_registry_rev,
        resolved_paths,
        skill_name,
        sidebar_key,
        targets,
    } = load_canonical_for_toggle(&state, id, expected_registry_rev).await?;
    let target = targets
        .iter()
        .find(|t| t.id == instance_id)
        .ok_or_else(|| SkillError::new(404, "目标会话实例当前不可用，请重新读取"))?;

    let canonical_skill_dir = registry::skill_dir(&canonical_root, id);
    let sync_action = build_toggle_sync_action(enabled, &canonical_skill_dir, &skill_name);
    let canonical_hint = CanonicalScanHint {
        canonical_root,
        doc,
        resolved_paths,
    };

    let written = match write_instance_skill(
        target,
        id,
        sync_action,
        expected_instance_rev,
        &authorization,
        Some(&canonical_hint),
    )
    .await
    {
        Ok(w) => w,
        Err(err) => {
            if err.error_code == Some("revisionConflict") || err.outcome_unknown {
                skills_store().invalidate(&state.controller.state_dir);
            }
            return Err(err);
        }
    };

    let body_json = finalize_mutated_matrix_response(
        &state,
        sidebar_key.as_ref(),
        &current_registry_rev,
        written.snapshot.map(|snap| vec![snap]),
        is_desktop,
        read_only,
    )
    .await?;
    Ok(no_store(body_json))
}

struct ToggleWriteSpec<'a> {
    id: &'a str,
    enabled: bool,
    skill_name: &'a str,
}

async fn execute_toggle_batch_writes(
    spec: ToggleWriteSpec<'_>,
    canonical_hint: &CanonicalScanHint,
    resolved_targets: &[SkillTarget],
    dedup_targets: Vec<(String, String)>,
    authorization: &HarnessAuthorization,
) -> Vec<(
    String,
    String,
    Result<WrittenInstanceSnapshot<NativeSkillsSnapshot>, SkillError>,
)> {
    let target_by_id: HashMap<&str, &SkillTarget> = resolved_targets
        .iter()
        .map(|t| (t.id.as_str(), t))
        .collect();
    let canonical_skill_dir = registry::skill_dir(&canonical_hint.canonical_root, spec.id);
    let canonical_dir_ref = &canonical_skill_dir;

    join_all(dedup_targets.into_iter().map(|(inst_id, expected_rev)| {
        let target_opt = target_by_id.get(inst_id.as_str()).copied();
        let id = spec.id;
        let enabled = spec.enabled;
        let skill_name = spec.skill_name;
        async move {
            let Some(target) = target_opt else {
                return (
                    inst_id.clone(),
                    inst_id,
                    Err(SkillError::new(404, "目标会话实例当前不可用，请重新读取")),
                );
            };
            let inst_lock = skills_store().instance_lock(&target.id);
            let _inst_guard = inst_lock.lock().await;
            let sync_action = build_toggle_sync_action(enabled, canonical_dir_ref, skill_name);
            let res = write_instance_skill(
                target,
                id,
                sync_action,
                &expected_rev,
                authorization,
                Some(canonical_hint),
            )
            .await;
            (target.id.clone(), target.label.clone(), res)
        }
    }))
    .await
}

async fn handle_toggle_batch(
    ctx: ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, SkillError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if read_only {
        return Err(SkillError::new(403, "当前为只读访问，无法修改 Skill 开关"));
    }
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    validate_skill_id(id)?;
    let enabled = payload["enabled"]
        .as_bool()
        .ok_or_else(|| SkillError::new(400, "开关状态必须为布尔值"))?;
    let expected_registry_rev = require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;
    let dedup_targets =
        dedup_toggle_batch_targets(payload, "批量开关项缺少目标实例 Skills 目录版本号")
            .map_err(|(code, msg)| SkillError::new(code, msg))?;

    // 批量跨实例并发切换：持源目录读锁，各实例独立加单实例锁后经 join_all 并发执行，
    // 全部完成后仅执行一次缓存补丁/刷新与技能目录失效通知。
    let _registry_guard = skills_store().read_registry().await;
    let authorization = state
        .controller
        .authorization(device, Some("skillsSettings"));
    authorization
        .check()
        .await
        .map_err(super::super::authorization_error)?;

    let ToggleCanonicalContext {
        canonical_root,
        doc,
        current_registry_rev,
        resolved_paths,
        skill_name,
        sidebar_key,
        targets: resolved_targets,
    } = load_canonical_for_toggle(&state, id, expected_registry_rev).await?;

    let canonical_hint = CanonicalScanHint {
        canonical_root,
        doc,
        resolved_paths,
    };

    let outcomes = execute_toggle_batch_writes(
        ToggleWriteSpec {
            id,
            enabled,
            skill_name: &skill_name,
        },
        &canonical_hint,
        &resolved_targets,
        dedup_targets,
        &authorization,
    )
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
        // 存在任何失败项（尤其外部冲突或结果未知）时强制失效缓存并全量重扫，杜绝把过期失败实例带入新 snapshotSeq。
        let patch_snaps =
            (failed.is_empty() && all_succeeded_have_snapshots).then_some(updated_snapshots);
        finalize_mutated_matrix_response(
            &state,
            sidebar_key.as_ref(),
            &current_registry_rev,
            patch_snaps,
            is_desktop,
            read_only,
        )
        .await?
    } else {
        // 全部失败时先失效缓存并实时重扫，避免 revisionConflict / outcomeUnknown 返回写入前的陈旧缓存。
        skills_store().invalidate(&state.controller.state_dir);
        let (live_after, seq) = load_live_state(&state, false)
            .await
            .map_err(post_commit_read_error)?;
        build_matrix_json(&live_after, seq, is_desktop, read_only)
    };

    body_json["batchReport"] = json!({
        "succeeded": succeeded,
        "failed": failed,
    });
    Ok(no_store(body_json))
}
