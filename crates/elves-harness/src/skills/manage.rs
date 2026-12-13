//! 统一 Skills 管理新增/编辑与删除动作处理（`upsert`、`delete`）。
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use axum::response::Response;
use futures_util::future::join_all;
use serde_json::{Value, json};

use crate::HarnessAuthorization;

use crate::extension_store::http::{
    ExtensionManageHandler, ExtensionRequestCtx, check_instance_revision_conflict,
    desktop_management_allowed, failed_instance_item, no_store, offline_skip_item,
    parse_expected_instance_revisions, require_registry_revision,
};

use super::frontmatter::update_skill_md_fields;
use super::model::{
    MAX_DESC_CHARS, MAX_NAME_CHARS, MAX_SKILL_MD_BYTES, NativeSkillsSnapshot, SkillBundle,
    SkillError, validate_bundle, validate_skill_id,
};
use super::registry;
use super::transport::{
    CanonicalScanHint, SkillSyncAction, refresh_instance_revision, write_instance_skill,
};
use super::{
    LiveSkillsState, SkillsEndpoint, build_matrix_json, load_live_state, load_live_state_for_write,
    notify_skills_mutated, post_commit_read_error, skills_store,
};

const MISSING_REGISTRY_REV_MSG: &str = "缺少 ~/.agents/skills 源目录版本号，请重新读取后重试";

impl ExtensionManageHandler for SkillsEndpoint {
    async fn handle_upsert(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, SkillError> {
        handle_upsert(ctx, payload).await
    }

    async fn handle_delete(
        ctx: ExtensionRequestCtx,
        payload: &Value,
    ) -> Result<Response, SkillError> {
        handle_delete(ctx, payload).await
    }
}

struct UpsertRequest<'a> {
    mode: &'a str,
    id: &'a str,
    name: &'a str,
    description: &'a str,
    body: &'a str,
    expected_registry_rev: &'a str,
    expected_instance_revs: BTreeMap<String, String>,
    requested_instances: Option<Vec<String>>,
}

struct UpsertSyncPlan {
    link_targets: Vec<NativeSkillsSnapshot>,
    disable_targets: Vec<NativeSkillsSnapshot>,
    skipped_offline: Vec<Value>,
    already_linked_instances: Vec<String>,
}

fn parse_upsert_request(payload: &Value) -> Result<UpsertRequest<'_>, SkillError> {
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

    Ok(UpsertRequest {
        mode,
        id,
        name,
        description,
        body,
        expected_registry_rev,
        expected_instance_revs,
        requested_instances,
    })
}

async fn prepare_upsert_bundle(
    mode: &str,
    canonical_root: &Path,
    id: &str,
    name: &str,
    description: &str,
    body: &str,
) -> Result<SkillBundle, SkillError> {
    // 编辑时保留 ~/.agents/skills/<id>/ 原有的附带文件与未知 frontmatter 键，仅无损更新 SKILL.md。
    let prev_bundle = if mode == "update" {
        let canonical_for_read = canonical_root.to_path_buf();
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
    Ok(next_bundle)
}

fn plan_upsert_targets(
    mode: &str,
    id: &str,
    live: &LiveSkillsState,
    requested_instances: Option<Vec<String>>,
    expected_instance_revs: &BTreeMap<String, String>,
) -> Result<UpsertSyncPlan, SkillError> {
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
                        skipped_offline.push(offline_skip_item(
                            &snap.target.id,
                            &snap.target.label,
                            snap.error.as_deref(),
                        ));
                    }
                    continue;
                }
                if wants_on || snap.reads_agents_skills {
                    check_instance_revision_conflict::<SkillError>(
                        &snap.target.id,
                        &snap.target.label,
                        &snap.revision,
                        expected_instance_revs,
                        "Skills 目录",
                        "保存",
                    )?;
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
                    skipped_offline.push(offline_skip_item(
                        &snap.target.id,
                        &snap.target.label,
                        snap.error.as_deref(),
                    ));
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
                check_instance_revision_conflict::<SkillError>(
                    &snap.target.id,
                    &snap.target.label,
                    &snap.revision,
                    expected_instance_revs,
                    "Skills 目录",
                    "保存",
                )?;
                // 若该已启用实例仍为旧版实体副本，借编辑机会顺手收敛。
                link_targets.push(snap.clone());
            }
        }
    }

    Ok(UpsertSyncPlan {
        link_targets,
        disable_targets,
        skipped_offline,
        already_linked_instances,
    })
}

async fn effective_post_write_revision(
    snap: &NativeSkillsSnapshot,
    hint: &CanonicalScanHint,
) -> String {
    // 写入 ~/.agents/skills/<id> 会同步改变直读型实例的快照修订号；
    // 此刻仍持有 SKILLS_REGISTRY_LOCK 写锁且已完成写入前外部 CAS 校验，刷新写入后基线修订号再写入。
    if snap.reads_agents_skills {
        refresh_instance_revision(&snap.target, Some(hint))
            .await
            .unwrap_or_else(|_| snap.revision.clone())
    } else {
        snap.revision.clone()
    }
}

async fn sync_upsert_instances(
    mode: &str,
    id: &str,
    name: &str,
    canonical_skill_dir: &Path,
    post_write_hint: &CanonicalScanHint,
    authorization: &HarnessAuthorization,
    plan: UpsertSyncPlan,
) -> (Vec<String>, Vec<Value>, Vec<Value>) {
    // 用户要求（2026-12-10）：编辑/新建后的多实例链接与禁用同步并发执行，避免逐实例串行等待。
    let UpsertSyncPlan {
        link_targets,
        disable_targets,
        skipped_offline,
        mut already_linked_instances,
    } = plan;
    let mut failed_instances = Vec::new();

    let link_outcomes = join_all(link_targets.iter().map(|snap| async move {
        let inst_lock = skills_store().instance_lock(&snap.target.id);
        let _inst_guard = inst_lock.lock().await;
        let effective_rev = effective_post_write_revision(snap, post_write_hint).await;
        let res = write_instance_skill(
            &snap.target,
            id,
            SkillSyncAction::Link {
                canonical_dir: canonical_skill_dir,
                skill_name: name,
                converge_local_copy: mode == "update",
            },
            &effective_rev,
            authorization,
            Some(post_write_hint),
        )
        .await;
        (snap.target.id.clone(), snap.target.label.clone(), res)
    }));

    let disable_outcomes = join_all(disable_targets.iter().map(|snap| async move {
        let inst_lock = skills_store().instance_lock(&snap.target.id);
        let _inst_guard = inst_lock.lock().await;
        let effective_rev = effective_post_write_revision(snap, post_write_hint).await;
        let res = write_instance_skill(
            &snap.target,
            id,
            SkillSyncAction::Disable {
                canonical_dir: Some(canonical_skill_dir),
                skill_name: Some(name),
                write_disable_override: true,
            },
            &effective_rev,
            authorization,
            Some(post_write_hint),
        )
        .await;
        (snap.target.id.clone(), snap.target.label.clone(), res)
    }));

    let (link_results, disable_results) = tokio::join!(link_outcomes, disable_outcomes);
    for (inst_id, label, res) in link_results {
        match res {
            Ok(_) => already_linked_instances.push(inst_id),
            Err(err) => {
                failed_instances.push(failed_instance_item(inst_id, label, err.message.clone()))
            }
        }
    }
    for (inst_id, label, res) in disable_results {
        if let Err(err) = res {
            failed_instances.push(failed_instance_item(inst_id, label, err.message.clone()));
        }
    }

    (already_linked_instances, skipped_offline, failed_instances)
}

async fn handle_upsert(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, SkillError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if !desktop_management_allowed(&state, &device, read_only) {
        return Err(SkillError::new(
            403,
            "仅 Elves 本机可写端支持新增或编辑 Skill",
        ));
    }
    let req = parse_upsert_request(payload)?;

    let _write_guard = skills_store().write_registry().await;
    let authorization = state
        .controller
        .authorization(device, Some("skillsSettings"));
    authorization
        .check()
        .await
        .map_err(super::super::authorization_error)?;

    let live = load_live_state_for_write(&state).await?;
    if live.rev != req.expected_registry_rev {
        return Err(SkillError::revision_conflict(
            None,
            "~/.agents/skills 源目录已被其他操作更新，请重新读取核对",
        ));
    }
    if req.mode == "create"
        && live
            .doc
            .skills
            .keys()
            .any(|existing_id| existing_id.eq_ignore_ascii_case(req.id))
    {
        return Err(SkillError::new(
            409,
            format!(
                "~/.agents/skills 中已存在目录标识为「{}」（或仅大小写不同）的 Skill",
                req.id
            ),
        ));
    }
    if req.mode == "update" && !live.doc.skills.contains_key(req.id) {
        return Err(SkillError::new(
            404,
            format!("Skill「{}」已不存在，请重新读取", req.id),
        ));
    }

    let next_bundle = prepare_upsert_bundle(
        req.mode,
        &live.canonical_root,
        req.id,
        req.name,
        req.description,
        req.body,
    )
    .await?;
    let plan = plan_upsert_targets(
        req.mode,
        req.id,
        &live,
        req.requested_instances,
        &req.expected_instance_revs,
    )?;

    // 开始落盘前先失效热缓存，避免多步写入窗口期内并发只读命中变更前快照。
    skills_store().invalidate(&state.controller.state_dir);
    // 原子写入唯一源目录 ~/.agents/skills/<id>
    let id_for_write = req.id.to_owned();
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
    let canonical_skill_dir = registry::skill_dir(&live.canonical_root, req.id);
    updated_resolved.insert(
        req.id.to_owned(),
        std::fs::canonicalize(&canonical_skill_dir).unwrap_or_else(|_| canonical_skill_dir.clone()),
    );
    let post_write_hint = CanonicalScanHint {
        canonical_root: live.canonical_root.clone(),
        doc: doc_written,
        resolved_paths: updated_resolved,
    };

    let agy_local_touched = plan
        .link_targets
        .iter()
        .chain(plan.disable_targets.iter())
        .any(|s| s.target.id == "antigravity:local");
    let agy_local_reconcile_target = (!agy_local_touched)
        .then(|| {
            live.snapshots
                .iter()
                .find(|s| s.available && s.target.id == "antigravity:local")
                .map(|s| s.target.clone())
        })
        .flatten();

    let (synced_instances, skipped_offline, failed_instances) = sync_upsert_instances(
        req.mode,
        req.id,
        req.name,
        &canonical_skill_dir,
        &post_write_hint,
        &authorization,
        plan,
    )
    .await;

    // OPT-015：编辑（update）直读型 Skill 等未进入 `write_instance_skill` 的本机写路径，顺带执行幂等对账（无差异零写盘）。
    if let Some(agy_target) = agy_local_reconcile_target {
        super::antigravity_junction::reconcile_local_antigravity_under_registry_lock(
            &state.controller.state_dir,
            &agy_target,
        )
        .await;
    }

    notify_skills_mutated(&state, true).await;

    let (live_after, seq) = load_live_state(&state, false)
        .await
        .map_err(post_commit_read_error)?;
    let mut body_json = build_matrix_json(&live_after, seq, is_desktop, read_only);
    body_json["syncReport"] = json!({
        "synced": synced_instances,
        "skippedOffline": skipped_offline,
        "failed": failed_instances,
    });
    Ok(no_store(body_json))
}

fn plan_delete_targets<'a>(
    id: &str,
    live: &'a LiveSkillsState,
    expected_instance_revs: &BTreeMap<String, String>,
) -> Result<(Vec<&'a NativeSkillsSnapshot>, Vec<Value>), SkillError> {
    // 预校验全部需清理实例的 revision（含直读 ~/.agents/skills 的 Codex/Antigravity，需清理残留禁用配置与旧链接）。
    let mut to_clean = Vec::new();
    let mut skipped_offline = Vec::new();
    for snap in &live.snapshots {
        if !snap.available {
            skipped_offline.push(offline_skip_item(
                &snap.target.id,
                &snap.target.label,
                snap.error.as_deref(),
            ));
            continue;
        }
        let needs_clean = snap.entries.contains_key(id) || snap.reads_agents_skills;
        if !needs_clean {
            continue;
        }
        check_instance_revision_conflict::<SkillError>(
            &snap.target.id,
            &snap.target.label,
            &snap.revision,
            expected_instance_revs,
            "Skills 目录",
            "删除",
        )?;
        to_clean.push(snap);
    }
    Ok((to_clean, skipped_offline))
}

async fn clean_delete_instances(
    id: &str,
    delete_skill_name: &str,
    canonical_skill_dir: &Path,
    delete_hint: &CanonicalScanHint,
    to_clean: Vec<&NativeSkillsSnapshot>,
    authorization: &HarnessAuthorization,
) -> (Vec<String>, Vec<Value>) {
    // 先并发清理各在线实例中的软链/Junction 与残留禁用项，避免留下悬空断链或孤立禁用配置。
    let clean_results = join_all(to_clean.into_iter().map(|snap| async move {
        let inst_lock = skills_store().instance_lock(&snap.target.id);
        let _inst_guard = inst_lock.lock().await;
        let res = write_instance_skill(
            &snap.target,
            id,
            SkillSyncAction::Disable {
                canonical_dir: Some(canonical_skill_dir),
                skill_name: Some(delete_skill_name),
                write_disable_override: false,
            },
            &snap.revision,
            authorization,
            Some(delete_hint),
        )
        .await;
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

async fn handle_delete(ctx: ExtensionRequestCtx, payload: &Value) -> Result<Response, SkillError> {
    let ExtensionRequestCtx {
        state,
        device,
        is_desktop,
        read_only,
    } = ctx;
    if !desktop_management_allowed(&state, &device, read_only) {
        return Err(SkillError::new(403, "仅 Elves 本机可写端支持删除 Skill"));
    }
    let id = payload["id"].as_str().map(str::trim).unwrap_or_default();
    validate_skill_id(id)?;
    let expected_registry_rev = require_registry_revision(payload, MISSING_REGISTRY_REV_MSG)?;
    let expected_instance_revs = parse_expected_instance_revisions(payload);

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
    let Some(delete_entry) = live.doc.skills.get(id) else {
        return Err(SkillError::new(404, "该 Skill 已不存在，请重新读取"));
    };
    let delete_skill_name = delete_entry.name.clone();

    let (to_clean, skipped_offline) = plan_delete_targets(id, &live, &expected_instance_revs)?;

    // 开始清理实例与源目录前先失效热缓存，避免窗口期内并发只读命中删前快照。
    skills_store().invalidate(&state.controller.state_dir);
    let canonical_skill_dir = registry::skill_dir(&live.canonical_root, id);
    let delete_hint = live.canonical_hint();
    let (cleaned, failed) = clean_delete_instances(
        id,
        &delete_skill_name,
        &canonical_skill_dir,
        &delete_hint,
        to_clean,
        &authorization,
    )
    .await;

    // 开始修改源目录与实例前先失效热缓存，避免多步写入窗口期内并发只读命中变更前快照。
    skills_store().invalidate(&state.controller.state_dir);
    let id_for_rm = id.to_owned();
    if let Err(err) = registry::mutate_canonical_checked(
        &state.controller.state_dir,
        &live.canonical_root,
        &live.rev,
        &authorization,
        move |_, canonical_dir| registry::remove_canonical_bundle(canonical_dir, &id_for_rm),
    )
    .await
    {
        if !cleaned.is_empty() {
            notify_skills_mutated(&state, true).await;
        } else {
            skills_store().invalidate(&state.controller.state_dir);
        }
        return Err(err);
    }

    notify_skills_mutated(&state, true).await;

    let (live_after, seq) = load_live_state(&state, false)
        .await
        .map_err(post_commit_read_error)?;
    let mut body_json = build_matrix_json(&live_after, seq, is_desktop, read_only);
    body_json["syncReport"] = json!({
        "synced": cleaned,
        "skippedOffline": skipped_offline,
        "failed": failed,
    });
    Ok(no_store(body_json))
}
