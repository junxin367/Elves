//! 统一 Skills 管理启停开关动作处理（`toggle`、`toggleBatch`）。
use std::path::{Path, PathBuf};

use axum::response::Response;
use serde_json::Value;

use crate::extension_store::{
    ExtensionStoreCoordinator, actions, http, sorted_sidebar_key,
    transport::WrittenInstanceSnapshot,
};
use crate::{HarnessAuthorization, WebState, preferences};

use super::model::{
    NativeSkillsSnapshot, SkillError, SkillTarget, SkillTargetMeta, validate_skill_id,
};
use super::registry;
use super::transport::{CanonicalScanHint, SkillSyncAction, resolve_targets, write_instance_skill};
use super::{
    LiveSkillsState, SkillsEndpoint, build_matrix_json, finalize_mutated_matrix_response,
    load_live_state, post_commit_read_error, skills_store,
};

impl http::ExtensionToggleHandler for SkillsEndpoint {
    async fn handle_toggle(
        ctx: http::ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, SkillError> {
        actions::execute_toggle::<Self>(ctx, payload).await
    }

    async fn handle_toggle_batch(
        ctx: http::ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, SkillError> {
        actions::execute_toggle_batch::<Self>(ctx, payload).await
    }
}

pub(crate) struct SkillToggleDomain {
    canonical_hint: CanonicalScanHint,
    canonical_skill_dir: PathBuf,
    skill_name: String,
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

impl actions::ToggleExtensionOps for SkillsEndpoint {
    type Live = LiveSkillsState;
    type TargetExtra = SkillTargetMeta;
    type Domain = SkillToggleDomain;
    type Snapshot = NativeSkillsSnapshot;

    const CONFIG: actions::ToggleActionConfig = actions::ToggleActionConfig {
        scope: "skillsSettings",
        read_only_message: "当前为只读访问，无法修改 Skill 开关",
        missing_registry_rev_message: "缺少 ~/.agents/skills 源目录版本号，请重新读取后重试",
        missing_instance_rev_message: "缺少目标实例 Skills 目录版本号",
        missing_batch_rev_message: "批量开关项缺少目标实例 Skills 目录版本号",
    };

    fn store() -> &'static ExtensionStoreCoordinator<Self::Live, SkillError> {
        skills_store()
    }

    fn validate_id(id: &str) -> Result<(), SkillError> {
        validate_skill_id(id)
    }

    async fn load_context(
        state: &WebState,
        id: &str,
        expected_registry_rev: &str,
    ) -> Result<actions::ToggleLoadedContext<Self::TargetExtra, Self::Domain>, SkillError> {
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
        let sidebar_ids = http::enabled_sidebar_ids(state).await;
        let sidebar_key = sorted_sidebar_key(sidebar_ids.as_ref());
        let targets = resolve_targets(&environments, sidebar_ids.as_ref(), Some(&canonical_root));
        let canonical_skill_dir = registry::skill_dir(&canonical_root, id);
        let canonical_hint = CanonicalScanHint {
            canonical_root,
            doc,
            resolved_paths,
        };
        Ok(actions::ToggleLoadedContext {
            current_registry_rev,
            sidebar_key,
            targets,
            domain: SkillToggleDomain {
                canonical_hint,
                canonical_skill_dir,
                skill_name,
            },
        })
    }

    async fn write_target(
        target: &SkillTarget,
        domain: &Self::Domain,
        id: &str,
        enabled: bool,
        expected_instance_rev: &str,
        authorization: &HarnessAuthorization,
    ) -> Result<WrittenInstanceSnapshot<Self::Snapshot>, SkillError> {
        let sync_action =
            build_toggle_sync_action(enabled, &domain.canonical_skill_dir, &domain.skill_name);
        write_instance_skill(
            target,
            id,
            sync_action,
            expected_instance_rev,
            authorization,
            Some(&domain.canonical_hint),
        )
        .await
    }

    async fn finalize_matrix(
        ctx: &http::ExtensionRequestCtx,
        sidebar_key: Option<&Vec<String>>,
        current_registry_rev: &str,
        updated_snapshots: Option<Vec<Self::Snapshot>>,
    ) -> Result<Value, SkillError> {
        finalize_mutated_matrix_response(
            &ctx.state,
            sidebar_key,
            current_registry_rev,
            updated_snapshots,
            ctx.is_desktop,
            ctx.read_only,
        )
        .await
    }

    async fn reload_after_all_failed(ctx: &http::ExtensionRequestCtx) -> Result<Value, SkillError> {
        let (live_after, seq) = load_live_state(
            &ctx.state,
            false,
            crate::extension_store::transport::ExtensionWakeScope::RequireRunningAll,
        )
        .await
        .map_err(post_commit_read_error)?;
        Ok(build_matrix_json(
            &live_after,
            seq,
            ctx.is_desktop,
            ctx.read_only,
        ))
    }
}
