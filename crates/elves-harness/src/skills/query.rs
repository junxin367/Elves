//! 统一 Skills 管理只读查询与详情动作处理（`read`、`detail`）。
use axum::response::Response;
use serde_json::{Value, json};

use crate::extension_store::http::{ExtensionReadHandler, ExtensionRequestCtx, no_store};

use super::frontmatter::split_skill_md;
use super::model::{SkillError, validate_skill_id};
use super::registry;
use super::{
    LiveSkillsState, SkillsEndpoint, build_matrix_json, format_display_path, load_live_state_cached,
};

impl ExtensionReadHandler for SkillsEndpoint {
    async fn handle_read(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, SkillError> {
        handle_read(ctx, payload).await
    }
}

async fn handle_read(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, SkillError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    let force = payload["force"].as_bool().unwrap_or(false);
    let (live, seq) = load_live_state_cached(&state, force).await?;
    state
        .controller
        .authorization(device, None)
        .check()
        .await
        .map_err(super::super::authorization_error)?;
    Ok(no_store(build_matrix_json(
        &live, seq, is_desktop, read_only,
    )))
}

pub(super) async fn handle_detail(
    ctx: ExtensionRequestCtx,
    payload: &Value,
) -> Result<Response, SkillError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        ..
    } = ctx;
    if !is_desktop {
        return Err(SkillError::new(
            403,
            "远程访问不支持查看 Skill 源码与本机目录路径，请在 Elves 本机端操作",
        ));
    }
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    validate_skill_id(id)?;
    let (live, _) = load_live_state_cached(&state, false).await?;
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
    let target_paths = build_detail_target_paths(id, &live);

    state
        .controller
        .authorization(device, None)
        .check()
        .await
        .map_err(super::super::authorization_error)?;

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

fn build_detail_target_paths(id: &str, live: &LiveSkillsState) -> Vec<Value> {
    live.snapshots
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
        .collect()
}
