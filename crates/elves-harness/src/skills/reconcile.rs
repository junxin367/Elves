//! 统一 Skills 矩阵对账、未纳管/差异发现与远程硬脱敏投影（纯函数，零 I/O）。
use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use super::model::{
    NativeSkillsSnapshot, SkillEntry, SkillRegistryDocument, validate_skill_id,
};

/// 合并统一 Skills 仓库与全部实例的实时快照，生成最终接口响应。
///
/// 安全边界：当 `redact_sensitive == true`（远程网页 / PWA / Android）时，
/// 严格剥离 `skillsDirPath` 与 `discovered`，仅下发已纳管 Skill 的展示元数据与开关状态。
pub(crate) fn build_matrix_response(
    registry: &SkillRegistryDocument,
    registry_revision: &str,
    snapshots: &[NativeSkillsSnapshot],
    is_desktop: bool,
    read_only: bool,
) -> Value {
    let redact_sensitive = !is_desktop;
    let desktop_management = is_desktop && !read_only;

    // 1. 实例列头清单与各实例已开启 Skill 计数（仅统计统一仓库内服务，与矩阵勾选框数量严格一致）
    let instances_json: Vec<Value> = snapshots
        .iter()
        .map(|snap| {
            let enabled_count = if snap.available {
                registry
                    .skills
                    .keys()
                    .filter(|id| snap.entries.get(*id).is_some_and(|entry| entry.enabled))
                    .count()
            } else {
                0
            };
            let mut obj = Map::new();
            obj.insert("id".into(), json!(snap.target.id));
            obj.insert("backend".into(), json!(snap.target.backend));
            obj.insert("name".into(), json!(snap.target.name));
            obj.insert("label".into(), json!(snap.target.label));
            obj.insert("environmentId".into(), json!(snap.target.environment_id));
            obj.insert("distribution".into(), json!(snap.target.distribution));
            obj.insert("user".into(), json!(snap.target.user));
            obj.insert("isWsl".into(), json!(snap.target.is_wsl));
            obj.insert(
                "hiddenInSidebar".into(),
                json!(snap.target.hidden_in_sidebar),
            );
            obj.insert("available".into(), json!(snap.available));
            if let Some(error) = &snap.error {
                obj.insert("error".into(), json!(error));
            }
            obj.insert("revision".into(), json!(snap.revision));
            obj.insert("enabledCount".into(), json!(enabled_count));
            if !redact_sensitive {
                obj.insert("skillsDirPath".into(), json!(snap.target.skills_dir_display));
            }
            Value::Object(obj)
        })
        .collect();

    // 2. 统一纳管 Skills 矩阵行（按显示名称忽略大小写稳定排序）
    let mut managed_skills: Vec<&SkillEntry> = registry.skills.values().collect();
    managed_skills.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.id.to_ascii_lowercase().cmp(&b.id.to_ascii_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });

    let skills_json: Vec<Value> = managed_skills
        .iter()
        .map(|skill| {
            let mut enabled_map = Map::new();
            let mut drifted = Vec::new();
            for snap in snapshots {
                let is_on = snap.available
                    && snap
                        .entries
                        .get(&skill.id)
                        .is_some_and(|entry| entry.enabled);
                enabled_map.insert(snap.target.id.clone(), json!(is_on));
                if is_on
                    && let Some(native) = snap.entries.get(&skill.id)
                    && native.content_hash != skill.content_hash
                {
                    drifted.push(snap.target.id.clone());
                }
            }
            let mut row = Map::new();
            row.insert("id".into(), json!(skill.id));
            row.insert("name".into(), json!(skill.name));
            row.insert("description".into(), json!(skill.description));
            row.insert("fileCount".into(), json!(skill.file_count));
            row.insert("totalBytes".into(), json!(skill.total_bytes));
            row.insert("enabled".into(), Value::Object(enabled_map));
            row.insert("driftedInstances".into(), json!(drifted));
            if !redact_sensitive {
                row.insert("contentHash".into(), json!(skill.content_hash));
                row.insert("updatedAt".into(), json!(skill.updated_at));
            }
            Value::Object(row)
        })
        .collect();

    // 3. 未纳管与差异发现列表（仅本机桌面端下发，远程端始终为空数组）
    let discovered_json = if redact_sensitive {
        Vec::new()
    } else {
        build_discovered_candidates(registry, snapshots)
    };

    json!({
        "ok": true,
        "registryRevision": registry_revision,
        "desktopManagement": desktop_management,
        "remoteMasked": redact_sensitive,
        "readOnly": read_only,
        "instances": instances_json,
        "skills": skills_json,
        "discovered": discovered_json,
    })
}

fn build_discovered_candidates(
    registry: &SkillRegistryDocument,
    snapshots: &[NativeSkillsSnapshot],
) -> Vec<Value> {
    struct CandidateAcc<'a> {
        id: String,
        primary_instance_id: String,
        primary_name: &'a str,
        primary_desc: &'a str,
        primary_file_count: usize,
        primary_total_bytes: u64,
        primary_is_local: bool,
        primary_enabled: bool,
        sources: Vec<String>,
        enabled_in: Vec<String>,
        conflict: bool,
        conflict_note: String,
    }

    let managed_lower: BTreeMap<String, (&String, &SkillEntry)> = registry
        .skills
        .iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), (k, v)))
        .collect();
    let mut acc_map: BTreeMap<String, CandidateAcc<'_>> = BTreeMap::new();

    for snap in snapshots {
        if !snap.available {
            continue;
        }
        for (id, entry) in &snap.entries {
            if validate_skill_id(id).is_err() {
                continue;
            }
            let lower_id = id.to_ascii_lowercase();
            if let Some((managed_key, managed)) = managed_lower.get(&lower_id) {
                // 仓库中已存在仅大小写不同的受管条目时，跨大小写导入会被后端 409 拦截，不列为可导入候选。
                if managed_key.as_str() != id {
                    continue;
                }
                if !entry.enabled || entry.content_hash == managed.content_hash {
                    continue;
                }
                acc_map
                    .entry(lower_id)
                    .and_modify(|acc| {
                        if !acc.sources.contains(&snap.target.id) {
                            acc.sources.push(snap.target.id.clone());
                        }
                        if entry.enabled && !acc.enabled_in.contains(&snap.target.id) {
                            acc.enabled_in.push(snap.target.id.clone());
                        }
                    })
                    .or_insert_with(|| CandidateAcc {
                        id: id.clone(),
                        primary_instance_id: snap.target.id.clone(),
                        primary_name: entry.name.as_str(),
                        primary_desc: entry.description.as_str(),
                        primary_file_count: entry.file_count,
                        primary_total_bytes: entry.total_bytes,
                        primary_is_local: !snap.target.is_wsl,
                        primary_enabled: entry.enabled,
                        sources: vec![snap.target.id.clone()],
                        enabled_in: if entry.enabled {
                            vec![snap.target.id.clone()]
                        } else {
                            Vec::new()
                        },
                        conflict: true,
                        conflict_note: format!(
                            "Elves 仓库已有同名 Skill，勾选后将以 {} 中的最新目录内容覆盖更新。",
                            snap.target.label
                        ),
                    });
            } else {
                acc_map
                    .entry(lower_id)
                    .and_modify(|acc| {
                        if !acc.sources.contains(&snap.target.id) {
                            acc.sources.push(snap.target.id.clone());
                        }
                        if entry.enabled && !acc.enabled_in.contains(&snap.target.id) {
                            acc.enabled_in.push(snap.target.id.clone());
                        }
                        let prefer_new = (!acc.primary_enabled && entry.enabled)
                            || (acc.primary_enabled == entry.enabled
                                && !acc.primary_is_local
                                && !snap.target.is_wsl);
                        if prefer_new {
                            // 切换首选来源时同步更新精确目录标识，确保 WSL 区分大小写导出与来源实例严格一致。
                            acc.id = id.clone();
                            acc.primary_instance_id = snap.target.id.clone();
                            acc.primary_name = entry.name.as_str();
                            acc.primary_desc = entry.description.as_str();
                            acc.primary_file_count = entry.file_count;
                            acc.primary_total_bytes = entry.total_bytes;
                            acc.primary_is_local = !snap.target.is_wsl;
                            acc.primary_enabled = entry.enabled;
                        }
                    })
                    .or_insert_with(|| CandidateAcc {
                        id: id.clone(),
                        primary_instance_id: snap.target.id.clone(),
                        primary_name: entry.name.as_str(),
                        primary_desc: entry.description.as_str(),
                        primary_file_count: entry.file_count,
                        primary_total_bytes: entry.total_bytes,
                        primary_is_local: !snap.target.is_wsl,
                        primary_enabled: entry.enabled,
                        sources: vec![snap.target.id.clone()],
                        enabled_in: if entry.enabled {
                            vec![snap.target.id.clone()]
                        } else {
                            Vec::new()
                        },
                        conflict: false,
                        conflict_note: String::new(),
                    });
            }
        }
    }

    let mut list: Vec<CandidateAcc<'_>> = acc_map.into_values().collect();
    list.sort_by(|a, b| {
        a.conflict
            .cmp(&b.conflict)
            .then_with(|| a.primary_name.to_ascii_lowercase().cmp(&b.primary_name.to_ascii_lowercase()))
            .then_with(|| a.id.to_ascii_lowercase().cmp(&b.id.to_ascii_lowercase()))
    });

    list.into_iter()
        .map(|acc| {
            json!({
                "id": acc.id,
                "sourceInstanceId": acc.primary_instance_id,
                "name": acc.primary_name,
                "description": acc.primary_desc,
                "fileCount": acc.primary_file_count,
                "totalBytes": acc.primary_total_bytes,
                "sources": acc.sources,
                "enabledIn": acc.enabled_in,
                "conflict": acc.conflict,
                "conflictNote": acc.conflict_note,
            })
        })
        .collect()
}
