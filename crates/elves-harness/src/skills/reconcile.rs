//! 统一 Skills 矩阵对账、未纳管/差异发现与远程硬脱敏投影（纯函数，零 I/O）。
use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use super::model::{NativeSkillsSnapshot, SkillEntry, SkillRegistryDocument, validate_skill_id};

/// 合并 `~/.agents/skills/` 唯一源目录与全部实例的实时快照，生成最终接口响应。
///
/// 安全边界：当 `redact_sensitive == true`（远程网页 / PWA / Android）时，
/// 严格剥离 `canonicalDirPath`、`skillsDirPath`、`isExternalLink` 与 `discovered`，
/// 仅下发已纳管 Skill 的展示元数据与开关状态。
pub(crate) fn build_matrix_response(
    registry: &SkillRegistryDocument,
    registry_revision: &str,
    canonical_dir_display: &str,
    snapshots: &[NativeSkillsSnapshot],
    is_desktop: bool,
    read_only: bool,
) -> Value {
    let redact_sensitive = !is_desktop;
    let desktop_management = is_desktop && !read_only;

    // 1. 实例列头清单与各实例已开启 Skill 计数（仅统计 ~/.agents/skills/ 唯一源内条目）
    let instances_json: Vec<Value> = snapshots
        .iter()
        .map(|snap| {
            let enabled_count = if !snap.available {
                0
            } else {
                registry
                    .skills
                    .keys()
                    .filter(|id| snap.entries.get(*id).is_some_and(|entry| entry.enabled))
                    .count()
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
            // 用户要求（2026-12-09）：即使实例直接读取 ~/.agents/skills/（如本机 Codex、本机 Antigravity
            // 及共享宿主机 .agents 的 WSL Antigravity），也必须允许在矩阵中独立开关，绝不锁定控件。
            // 下发 readsAgentsSkills 仅用于说明启停方式（原生配置文件 vs 目录软链接），不再锁定操作。
            obj.insert("readsAgentsSkills".into(), json!(snap.reads_agents_skills));
            obj.insert("available".into(), json!(snap.available));
            if let Some(error) = &snap.error {
                obj.insert("error".into(), json!(error));
            }
            obj.insert("revision".into(), json!(snap.revision));
            obj.insert("enabledCount".into(), json!(enabled_count));
            if !redact_sensitive {
                obj.insert(
                    "skillsDirPath".into(),
                    json!(snap.target.skills_dir_display),
                );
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
                let is_on = if !snap.available {
                    false
                } else {
                    snap.entries
                        .get(&skill.id)
                        .is_some_and(|entry| entry.enabled)
                };
                enabled_map.insert(snap.target.id.clone(), json!(is_on));
                if is_on
                    && let Some(native) = snap.entries.get(&skill.id)
                    && native.has_local_copy
                    && !native.points_to_canonical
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
                row.insert("isExternalLink".into(), json!(skill.is_external_link));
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

    let mut response = Map::new();
    response.insert("ok".into(), json!(true));
    response.insert("registryRevision".into(), json!(registry_revision));
    response.insert("desktopManagement".into(), json!(desktop_management));
    response.insert("remoteMasked".into(), json!(redact_sensitive));
    response.insert("readOnly".into(), json!(read_only));
    if !redact_sensitive {
        response.insert("canonicalDirPath".into(), json!(canonical_dir_display));
    }
    response.insert("instances".into(), Value::Array(instances_json));
    response.insert("skills".into(), Value::Array(skills_json));
    response.insert("discovered".into(), Value::Array(discovered_json));
    Value::Object(response)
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
            // 已直接读取 ~/.agents/skills/<id> 或已正确软链/Junction 指向源目录且无独立副本的条目无需导入或对账差异。
            if entry.points_to_canonical && !entry.has_local_copy {
                continue;
            }
            let lower_id = id.to_ascii_lowercase();
            if let Some((managed_key, managed)) = managed_lower.get(&lower_id) {
                // 源目录中已存在仅大小写不同的条目时，跨大小写导入会被 409 拦截，不列为可导入候选。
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
                            "~/.agents/skills 已有同名 Skill，勾选后将以 {} 中的最新目录覆盖源目录，并收敛原实例中的独立副本。",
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
            .then_with(|| {
                a.primary_name
                    .to_ascii_lowercase()
                    .cmp(&b.primary_name.to_ascii_lowercase())
            })
            .then_with(|| a.id.cmp(&b.id))
    });

    list.into_iter()
        .map(|item| {
            json!({
                "id": item.id,
                "name": item.primary_name,
                "description": item.primary_desc,
                "fileCount": item.primary_file_count,
                "totalBytes": item.primary_total_bytes,
                "sourceInstanceId": item.primary_instance_id,
                "sources": item.sources,
                "enabledIn": item.enabled_in,
                "conflict": item.conflict,
                "conflictNote": item.conflict_note,
            })
        })
        .collect()
}
