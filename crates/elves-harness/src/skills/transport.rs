//! 本机与 WSL 实例用户级 Skills 目录的统一链接传输层。
//!
//! 用户要求（2026-12-07）：唯一实体数据默认保存在 `~/.agents/skills/<id>/`，其他实例统一通过软链接接入：
//! - 本机 Codex：通过 NTFS Directory Junction 链接 `<codex_home>/skills/<id>` -> `~/.agents/skills/<id>`；
//!   启用时清理 `config.toml` `[[skills.config]]` 禁用项，停用时移除 Junction 并写入 `~/.agents/skills/<id>/SKILL.md` 禁用项；
//! - 本机 Claude：通过 NTFS Directory Junction 链接 `<claude_home>/skills/<id>` -> `~/.agents/skills/<id>`；
//!   启用时清理 `settings.json` 中残留 `skillOverrides[name]="off"`，停用时仅移除 Junction；
//! - 本机 Antigravity：原生自动扫描 `~/.agents/skills/`（标记 `auto_loads_agents_skills = true`），源目录内 Skill 默认自动生效；
//! - WSL Claude 与 WSL Antigravity：共用单一嵌入式 `wsl_skill_store.py`，经 `hidden_tokio_command("wsl.exe")`
//!   在目标 WSL 用户内创建指向宿主机 `/mnt/<drive>/.../.agents/skills/<id>` 的 Linux 软链接，停用仅 `unlink` 软链接本身。
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use futures_util::future::join_all;
use serde_json::{Value, json};

use super::link::{
    ensure_instance_link, is_link_or_reparse, link_points_to, normalized_path_key,
    read_link_target, remove_instance_entry, windows_path_to_wsl,
};
use super::model::{
    NativeSkillEntry, NativeSkillsSnapshot, SkillBundle, SkillError, SkillRegistryDocument,
    SkillTarget, compute_dir_revision, sha256_hex, validate_bundle, validate_skill_id,
};
use super::registry::{read_dir_bundle_allow_root_link, summarize_dir_allow_root_link};
use crate::{HarnessAuthorization, permissions, preferences};

/// 本次读取已扫出的宿主机 `~/.agents/skills` 权威目录摘要，供本机与 WSL 实例扫描直接复用，
/// 消除对同一份源目录的重复读盘、重复 SHA-256 及跨 WSL2 9P (`/mnt/c`) 递归扫描。
#[derive(Debug, Clone)]
pub(crate) struct CanonicalScanHint {
    pub canonical_root: PathBuf,
    pub doc: SkillRegistryDocument,
    pub resolved_paths: BTreeMap<String, PathBuf>,
}

impl CanonicalScanHint {
    pub(crate) fn build_wsl_meta_by_path(&self) -> serde_json::Map<String, Value> {
        let mut out = serde_json::Map::new();
        for (id, entry) in &self.doc.skills {
            let meta = json!({
                "contentHash": entry.content_hash,
                "name": entry.name,
                "description": entry.description,
                "fileCount": entry.file_count,
                "totalBytes": entry.total_bytes,
            });
            let canonical_path = self.canonical_root.join(id);
            if let Some(wsl_path) = windows_path_to_wsl(&canonical_path) {
                out.insert(wsl_path, meta.clone());
            }
            if let Some(resolved) = self.resolved_paths.get(id)
                && let Some(wsl_resolved) = windows_path_to_wsl(resolved)
            {
                out.entry(wsl_resolved).or_insert(meta);
            }
        }
        out
    }
}

const WSL_READ_TIMEOUT: Duration = Duration::from_secs(12);
const WSL_WRITE_TIMEOUT: Duration = Duration::from_secs(20);
const WSL_MAX_SCAN_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const WSL_MAX_EXPORT_STDOUT_BYTES: usize = 16 * 1024 * 1024;

pub(crate) enum SkillSyncAction<'a> {
    /// 启用或在导入后收敛为指向 `~/.agents/skills/<id>` 的目录链接。
    Link {
        canonical_dir: &'a Path,
        skill_name: &'a str,
    },
    /// 停用或删除前清理实例目录下的链接/副本。
    Disable {
        canonical_dir: Option<&'a Path>,
        /// 为 `true` 时（本机 Codex 停用场景）同步在 `config.toml` 写入 `~/.agents/skills/<id>/SKILL.md` 禁用项；
        /// 为 `false` 时（删除整个 Skill 场景）同步清理残留禁用项。
        write_codex_disable_override: bool,
    },
}

fn backend_rank(backend: &str) -> u8 {
    match backend {
        "codex" => 0,
        "claude" => 1,
        "antigravity" => 2,
        _ => 99,
    }
}

fn backend_short_name(backend: &str) -> String {
    match backend {
        "codex" => "Codex".into(),
        "claude" => "Claude".into(),
        "antigravity" => "Antigravity".into(),
        other => other.to_owned(),
    }
}

fn normalize_slash(path: &str) -> String {
    normalized_path_key(path)
}

fn claude_config_dir_override(env: &preferences::Environment) -> Option<String> {
    let claude_home = env.claude_home.trim();
    if claude_home.is_empty() {
        return None;
    }
    let default_dir = format!("{}/.claude", env.home.trim_end_matches(['/', '\\']));
    if normalize_slash(claude_home) == normalize_slash(&default_dir) {
        None
    } else {
        Some(claude_home.to_owned())
    }
}

/// 根据已检测环境解析全部「已安装且 `ready`」的 Skills 同步目标实例，按方案 B+ 稳定排序。
pub(crate) fn resolve_targets(
    environments: &[preferences::Environment],
    enabled_sidebar_ids: Option<&HashSet<String>>,
    canonical_agents_skills_dir: Option<&Path>,
) -> Vec<SkillTarget> {
    let mut targets = Vec::new();
    for instance in crate::instances::catalog(environments) {
        if !instance.installed || !instance.ready {
            continue;
        }
        let Some(env) = environments
            .iter()
            .find(|e| e.id == instance.environment_id && e.error.is_none())
        else {
            continue;
        };
        let is_wsl = !env.distribution.is_empty();
        // 未接入的 WSL Codex 保持过滤，仅支持本机 Codex。
        if instance.backend == "codex" && is_wsl {
            continue;
        }

        let (display, local_skills_dir, config_file_path, claude_override, auto_loads_agents) =
            match instance.backend.as_str() {
                "codex" => {
                    if env.codex_home.is_empty() {
                        continue;
                    }
                    let root = PathBuf::from(&env.codex_home);
                    let display = format!(
                        "{}/skills",
                        env.codex_home.trim_end_matches(['/', '\\'])
                    );
                    (
                        display,
                        root.join("skills"),
                        Some(root.join("config.toml")),
                        None,
                        false,
                    )
                }
                "claude" => {
                    let override_dir = claude_config_dir_override(env);
                    let default_root = if env.home.is_empty() {
                        String::new()
                    } else {
                        format!("{}/.claude", env.home.trim_end_matches(['/', '\\']))
                    };
                    let claude_root = override_dir
                        .as_deref()
                        .unwrap_or(default_root.as_str());
                    if claude_root.is_empty() {
                        continue;
                    }
                    let root_buf = PathBuf::from(claude_root);
                    let display = format!(
                        "{}/skills",
                        claude_root.trim_end_matches(['/', '\\'])
                    );
                    (
                        display,
                        root_buf.join("skills"),
                        Some(root_buf.join("settings.json")),
                        override_dir,
                        false,
                    )
                }
                "antigravity" => {
                    let agy_home = env.antigravity_home();
                    if agy_home.is_empty() {
                        continue;
                    }
                    let root = PathBuf::from(&agy_home);
                    // 用户要求唯一源在 ~/.agents/skills：本机 Antigravity 会自动扫描该源目录并默认生效，
                    // WSL Antigravity 则通过 ~/.gemini/config/skills/<id> 软链指向宿主机 /mnt/<drive>/.../.agents/skills/<id>。
                    let display = if !is_wsl {
                        canonical_agents_skills_dir
                            .map(|p| p.to_string_lossy().replace('\\', "/"))
                            .unwrap_or_else(|| {
                                format!(
                                    "{}/config/skills",
                                    agy_home.trim_end_matches(['/', '\\'])
                                )
                            })
                    } else {
                        format!(
                            "{}/config/skills",
                            agy_home.trim_end_matches(['/', '\\'])
                        )
                    };
                    (
                        display,
                        root.join("config").join("skills"),
                        None,
                        None,
                        !is_wsl,
                    )
                }
                _ => continue,
            };

        if !is_wsl && !local_skills_dir.is_absolute() {
            continue;
        }

        let hidden_in_sidebar = enabled_sidebar_ids
            .is_some_and(|enabled| !enabled.contains(&instance.id));

        targets.push(SkillTarget {
            id: instance.id,
            name: backend_short_name(&instance.backend),
            backend: instance.backend,
            label: instance.label,
            environment_id: instance.environment_id,
            distribution: env.distribution.clone(),
            user: env.user.clone(),
            is_wsl,
            hidden_in_sidebar,
            skills_dir_display: display,
            local_skills_dir,
            config_file_path,
            claude_config_dir_override: claude_override,
            auto_loads_agents_skills: auto_loads_agents,
            canonical_agents_skills_dir: canonical_agents_skills_dir.map(Path::to_path_buf),
        });
    }

    targets.sort_by(|a, b| {
        a.is_wsl
            .cmp(&b.is_wsl)
            .then_with(|| {
                a.distribution
                    .to_ascii_lowercase()
                    .cmp(&b.distribution.to_ascii_lowercase())
            })
            .then_with(|| backend_rank(&a.backend).cmp(&backend_rank(&b.backend)))
            .then_with(|| a.user.cmp(&b.user))
            .then_with(|| a.id.cmp(&b.id))
    });
    targets
}

fn use_wsl_subprocess(target: &SkillTarget) -> bool {
    target.is_wsl && cfg!(windows)
}

/// 并发扫描全部已接入实例的用户级 Skills 目录快照；同一 WSL `(distribution, user)` 合并为单次进程批量扫描，
/// 单个实例离线或异常不阻断其余列。
pub(crate) async fn read_all_snapshots_with_hint(
    targets: &[SkillTarget],
    hint: Option<Arc<CanonicalScanHint>>,
) -> Vec<NativeSkillsSnapshot> {
    let mut local_jobs: Vec<(usize, SkillTarget)> = Vec::new();
    let mut wsl_groups: BTreeMap<(String, String), Vec<(usize, SkillTarget)>> = BTreeMap::new();

    for (idx, target) in targets.iter().enumerate() {
        if use_wsl_subprocess(target) {
            wsl_groups
                .entry((target.distribution.clone(), target.user.clone()))
                .or_default()
                .push((idx, target.clone()));
        } else {
            local_jobs.push((idx, target.clone()));
        }
    }

    let mut wsl_meta = hint
        .as_ref()
        .map(|h| h.build_wsl_meta_by_path())
        .unwrap_or_default();

    // 先并发扫完极快的本机实例（通常 <10ms），将其目录路径（如 ~/.codex/skills/<id>）的摘要一并写入
    // WSL 规范路径映射表：WSL2 9P 会把 Windows NTFS Junction 视为普通目录导致 realpath 无法穿透到 ~/.agents/skills，
    // 补充本机路径映射后可彻底消除此类跨盘符 9P 递归读盘。
    let local_results = join_all(local_jobs.into_iter().map(|(idx, target)| {
        let hint_clone = hint.clone();
        async move {
            let target_for_scan = target.clone();
            let result = tokio::task::spawn_blocking(move || {
                scan_local_instance_with_hint(&target_for_scan, hint_clone.as_deref())
            })
            .await
            .unwrap_or_else(|_| Err(SkillError::new(503, "读取本机 Skills 目录失败")));
            (idx, snapshot_from_result(target, result))
        }
    }))
    .await;

    if !wsl_groups.is_empty() {
        for (_, snap) in &local_results {
            if !snap.available {
                continue;
            }
            for (sid, entry) in &snap.entries {
                let local_dir = snap.target.local_skills_dir.join(sid);
                if let Some(wsl_path) = windows_path_to_wsl(&local_dir) {
                    wsl_meta.entry(wsl_path).or_insert_with(|| {
                        json!({
                            "contentHash": entry.content_hash,
                            "name": entry.name,
                            "description": entry.description,
                            "fileCount": entry.file_count,
                            "totalBytes": entry.total_bytes,
                        })
                    });
                }
            }
        }
    }

    let wsl_meta_shared = (!wsl_meta.is_empty()).then(|| Arc::new(wsl_meta));
    let wsl_batch_results = join_all(wsl_groups.into_values().map(|group| {
        let meta_clone = wsl_meta_shared.clone();
        async move { read_wsl_batch(group, meta_clone.as_deref()).await }
    }))
    .await;

    let mut ordered: Vec<Option<NativeSkillsSnapshot>> = vec![None; targets.len()];
    for (idx, snap) in local_results {
        ordered[idx] = Some(snap);
    }
    for batch in wsl_batch_results {
        for (idx, snap) in batch {
            ordered[idx] = Some(snap);
        }
    }
    ordered
        .into_iter()
        .enumerate()
        .map(|(idx, opt)| {
            opt.unwrap_or_else(|| NativeSkillsSnapshot {
                target: targets[idx].clone(),
                available: false,
                error: Some("无法读取实例 Skills 目录".into()),
                revision: String::new(),
                entries: BTreeMap::new(),
            })
        })
        .collect()
}

fn snapshot_from_result(
    target: SkillTarget,
    result: Result<(String, BTreeMap<String, NativeSkillEntry>), SkillError>,
) -> NativeSkillsSnapshot {
    match result {
        Ok((revision, entries)) => NativeSkillsSnapshot {
            target,
            available: true,
            error: None,
            revision,
            entries,
        },
        Err(error) => NativeSkillsSnapshot {
            target,
            available: false,
            error: Some(error.message),
            revision: String::new(),
            entries: BTreeMap::new(),
        },
    }
}

/* ============================================================================
   Codex config.toml [[skills.config]] 与 Claude settings.json skillOverrides 辅助
   ============================================================================ */

pub(crate) fn parse_codex_disabled_skill_paths(config_text: &str) -> (HashSet<String>, String) {
    let clean = config_text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return (HashSet::new(), String::new());
    }
    let Ok(root) = toml::from_str::<toml::Value>(clean) else {
        return (HashSet::new(), String::new());
    };
    let mut disabled = Vec::new();
    if let Some(items) = root
        .get("skills")
        .and_then(|s| s.get("config"))
        .and_then(toml::Value::as_array)
    {
        for item in items {
            if item.get("enabled").and_then(toml::Value::as_bool) == Some(false)
                && let Some(path) = item.get("path").and_then(toml::Value::as_str)
            {
                let norm = normalize_slash(path);
                if !norm.is_empty() {
                    disabled.push(norm);
                }
            }
        }
    }
    disabled.sort();
    disabled.dedup();
    let tag = if disabled.is_empty() {
        String::new()
    } else {
        sha256_hex(disabled.join("\n").as_bytes())
    };
    (disabled.into_iter().collect(), tag)
}

pub(crate) fn clear_codex_disabled_override_toml(
    config_text: &str,
    skill_entry_paths: &[String],
) -> Result<Option<String>, SkillError> {
    let clean = config_text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() || skill_entry_paths.is_empty() {
        return Ok(None);
    }
    let targets: HashSet<String> = skill_entry_paths.iter().map(|p| normalize_slash(p)).collect();
    let Ok(mut doc) = clean.parse::<toml_edit::DocumentMut>() else {
        return Ok(None);
    };
    let Some(skills_item) = doc.get_mut("skills").and_then(|s| s.as_table_like_mut()) else {
        return Ok(None);
    };
    let mut changed = false;
    if let Some(config_item) = skills_item.get_mut("config") {
        if let Some(aot) = config_item.as_array_of_tables_mut() {
            let mut idx = 0;
            while idx < aot.len() {
                let matches = aot.get(idx).is_some_and(|tbl| {
                    tbl.get("enabled").and_then(|v| v.as_bool()) == Some(false)
                        && tbl
                            .get("path")
                            .and_then(|v| v.as_str())
                            .is_some_and(|p| targets.contains(&normalize_slash(p)))
                });
                if matches {
                    aot.remove(idx);
                    changed = true;
                } else {
                    idx += 1;
                }
            }
        } else if let Some(arr) = config_item.as_array_mut() {
            let mut idx = 0;
            while idx < arr.len() {
                let matches = arr
                    .get(idx)
                    .and_then(|v| v.as_inline_table())
                    .is_some_and(|tbl| {
                        tbl.get("enabled").and_then(|v| v.as_bool()) == Some(false)
                            && tbl
                                .get("path")
                                .and_then(|v| v.as_str())
                                .is_some_and(|p| targets.contains(&normalize_slash(p)))
                    });
                if matches {
                    arr.remove(idx);
                    changed = true;
                } else {
                    idx += 1;
                }
            }
        }
    }
    if !changed {
        return Ok(None);
    }
    let mut output = doc.to_string();
    if config_text.contains("\r\n") {
        output = output.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if config_text.starts_with('\u{feff}') && !output.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    Ok(Some(output))
}

/// 在 Codex `config.toml` 的 `[[skills.config]]` 中写入针对源目录 `SKILL.md` 的 `enabled = false`，
/// 防止 Codex CLI 原生自动扫描 `~/.agents/skills/` 时加载已取消勾选的 Skill。
pub(crate) fn set_codex_disabled_override_toml(
    config_text: &str,
    canonical_skill_md_path: &str,
) -> Result<Option<String>, SkillError> {
    let target_norm = normalize_slash(canonical_skill_md_path);
    if target_norm.is_empty() {
        return Ok(None);
    }
    let clean = config_text.trim_start_matches('\u{feff}');
    let mut doc = if clean.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        clean
            .parse::<toml_edit::DocumentMut>()
            .map_err(|_| SkillError::new(422, "Codex config.toml 格式无效，无法写入 Skill 禁用项"))?
    };

    if doc.get("skills").is_none() {
        let mut tbl = toml_edit::Table::new();
        tbl.set_implicit(true);
        doc["skills"] = toml_edit::Item::Table(tbl);
    }
    let Some(skills_tbl) = doc.get_mut("skills").and_then(|s| s.as_table_like_mut()) else {
        return Err(SkillError::new(422, "Codex config.toml 中的 skills 字段不是表结构"));
    };
    if skills_tbl.get("config").is_none() {
        skills_tbl.insert(
            "config",
            toml_edit::Item::ArrayOfTables(toml_edit::ArrayOfTables::new()),
        );
    }

    let config_item = skills_tbl
        .get_mut("config")
        .ok_or_else(|| SkillError::new(500, "无法写入 Codex skills.config 列表"))?;

    if let Some(aot) = config_item.as_array_of_tables_mut() {
        let already = aot.iter().any(|tbl| {
            tbl.get("enabled").and_then(|v| v.as_bool()) == Some(false)
                && tbl
                    .get("path")
                    .and_then(|v| v.as_str())
                    .is_some_and(|p| normalize_slash(p) == target_norm)
        });
        if already {
            return Ok(None);
        }
        let mut entry = toml_edit::Table::new();
        entry["path"] = toml_edit::value(canonical_skill_md_path);
        entry["enabled"] = toml_edit::value(false);
        aot.push(entry);
    } else if let Some(arr) = config_item.as_array_mut() {
        let already = arr
            .iter()
            .filter_map(|v| v.as_inline_table())
            .any(|tbl| {
                tbl.get("enabled").and_then(|v| v.as_bool()) == Some(false)
                    && tbl
                        .get("path")
                        .and_then(|v| v.as_str())
                        .is_some_and(|p| normalize_slash(p) == target_norm)
            });
        if already {
            return Ok(None);
        }
        let mut inline = toml_edit::InlineTable::new();
        inline.insert("path", toml_edit::Value::from(canonical_skill_md_path));
        inline.insert("enabled", toml_edit::Value::from(false));
        arr.push(inline);
    } else {
        return Err(SkillError::new(422, "Codex config.toml 中的 skills.config 不是数组结构"));
    }

    let mut output = doc.to_string();
    if config_text.contains("\r\n") {
        output = output.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if config_text.starts_with('\u{feff}') && !output.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    Ok(Some(output))
}

pub(crate) fn parse_claude_skill_overrides(settings_text: &str) -> (BTreeMap<String, String>, String) {
    let clean = settings_text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return (BTreeMap::new(), String::new());
    }
    let Ok(doc) = serde_json::from_str::<Value>(clean) else {
        return (BTreeMap::new(), String::new());
    };
    let Some(map) = doc.get("skillOverrides").and_then(Value::as_object) else {
        return (BTreeMap::new(), String::new());
    };
    let mut cleaned = BTreeMap::new();
    for (k, v) in map {
        if let Some(s) = v.as_str() {
            cleaned.insert(k.clone(), s.to_owned());
        }
    }
    let tag = if cleaned.is_empty() {
        String::new()
    } else {
        let canonical = serde_json::to_string(&cleaned).unwrap_or_default();
        sha256_hex(canonical.as_bytes())
    };
    (cleaned, tag)
}

pub(crate) fn clear_claude_disabled_override_json(
    settings_text: &str,
    keys: &[&str],
) -> Result<Option<String>, SkillError> {
    let clean = settings_text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() || keys.is_empty() {
        return Ok(None);
    }
    let Ok(mut doc) = serde_json::from_str::<Value>(clean) else {
        return Ok(None);
    };
    let Some(root) = doc.as_object_mut() else {
        return Ok(None);
    };
    let mut changed = false;
    let mut remove_parent = false;
    if let Some(overrides) = root.get_mut("skillOverrides").and_then(Value::as_object_mut) {
        for key in keys {
            if !key.is_empty() && overrides.get(*key).and_then(Value::as_str) == Some("off") {
                overrides.remove(*key);
                changed = true;
            }
        }
        remove_parent = overrides.is_empty();
    }
    if !changed {
        return Ok(None);
    }
    if remove_parent {
        root.remove("skillOverrides");
    }
    let mut rendered = serde_json::to_string_pretty(&doc)
        .map_err(|_| SkillError::new(500, "序列化 Claude settings.json 失败"))?;
    rendered.push('\n');
    if settings_text.contains("\r\n") {
        rendered = rendered.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if settings_text.starts_with('\u{feff}') && !rendered.starts_with('\u{feff}') {
        rendered.insert(0, '\u{feff}');
    }
    Ok(Some(rendered))
}

/* ============================================================================
   本机 Skills 目录扫描、导出与 Junction 同步
   ============================================================================ */

pub(crate) fn scan_local_instance(
    target: &SkillTarget,
) -> Result<(String, BTreeMap<String, NativeSkillEntry>), SkillError> {
    scan_local_instance_with_hint(target, None)
}

pub(crate) fn scan_local_instance_with_hint(
    target: &SkillTarget,
    hint: Option<&CanonicalScanHint>,
) -> Result<(String, BTreeMap<String, NativeSkillEntry>), SkillError> {
    let (codex_disabled, claude_overrides, cfg_tag) =
        match (target.backend.as_str(), &target.config_file_path) {
            ("codex", Some(cfg)) => {
                let text = permissions::read_file(cfg).map(|(t, _)| t).unwrap_or_default();
                let (disabled, tag) = parse_codex_disabled_skill_paths(&text);
                (disabled, BTreeMap::new(), tag)
            }
            ("claude", Some(cfg)) => {
                let text = permissions::read_file(cfg).map(|(t, _)| t).unwrap_or_default();
                let (overrides, tag) = parse_claude_skill_overrides(&text);
                (HashSet::new(), overrides, tag)
            }
            _ => (HashSet::new(), BTreeMap::new(), String::new()),
        };

    let mut entries = BTreeMap::new();
    match fs::symlink_metadata(&target.local_skills_dir) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok((compute_dir_revision(&entries, &cfg_tag), entries));
        }
        Err(_) => {
            return Err(SkillError::new(
                403,
                format!("无法读取 {} Skills 目录", target.label),
            ));
        }
        Ok(meta) => {
            if is_link_or_reparse(&target.local_skills_dir) || !meta.is_dir() {
                return Err(SkillError::new(
                    403,
                    format!("{} Skills 根目录必须为普通目录，拒绝读取符号链接", target.label),
                ));
            }
        }
    }

    let read_dir = fs::read_dir(&target.local_skills_dir)
        .map_err(|_| SkillError::new(403, format!("无法枚举 {} Skills 目录", target.label)))?;
    let mut dirs: Vec<(String, PathBuf)> = read_dir
        .flatten()
        .map(|entry| (entry.file_name().to_string_lossy().into_owned(), entry.path()))
        .collect();
    dirs.sort_by(|a, b| a.0.cmp(&b.0));

    for (sid, dir_path) in dirs {
        if sid.starts_with('.') || validate_skill_id(&sid).is_err() {
            continue;
        }
        let is_link = is_link_or_reparse(&dir_path);
        let link_target = if is_link {
            read_link_target(&dir_path).map(|p| p.to_string_lossy().into_owned())
        } else {
            None
        };
        let points_to_canonical = is_link
            && target
                .canonical_agents_skills_dir
                .as_ref()
                .is_some_and(|root| link_points_to(&dir_path, &root.join(&sid)));

        let (display_name, desc, content_hash, file_count, total_bytes) = if points_to_canonical
            && let Some(entry) = hint.and_then(|h| h.doc.skills.get(&sid))
        {
            // 本机实例已通过 Junction/软链直接指向权威源目录，直接复用刚算好的摘要与内容哈希，零重复读盘。
            (
                entry.name.clone(),
                entry.description.clone(),
                entry.content_hash.clone(),
                entry.file_count,
                entry.total_bytes,
            )
        } else {
            let Ok((_, summary)) = summarize_dir_allow_root_link(&dir_path) else {
                continue;
            };
            let display_name = if summary.parsed_name.is_empty() {
                sid.clone()
            } else {
                summary.parsed_name
            };
            (
                display_name,
                summary.parsed_description,
                summary.content_hash,
                summary.file_count,
                summary.total_bytes,
            )
        };
        let override_disabled = match target.backend.as_str() {
            "codex" => {
                let mut check_paths = vec![
                    normalize_slash(&dir_path.join("SKILL.md").to_string_lossy()),
                    normalize_slash(&dir_path.to_string_lossy()),
                ];
                if let Some(root) = &target.canonical_agents_skills_dir {
                    let canonical = root.join(&sid);
                    check_paths.push(normalize_slash(&canonical.join("SKILL.md").to_string_lossy()));
                    check_paths.push(normalize_slash(&canonical.to_string_lossy()));
                }
                check_paths.iter().any(|p| codex_disabled.contains(p))
            }
            "claude" => {
                claude_overrides.get(&display_name).map(String::as_str) == Some("off")
                    || claude_overrides.get(&sid).map(String::as_str) == Some("off")
            }
            _ => false,
        };
        entries.insert(
            sid,
            NativeSkillEntry {
                enabled: !override_disabled,
                name: display_name,
                description: desc,
                content_hash,
                file_count,
                total_bytes,
                override_disabled,
                is_link,
                link_target,
                points_to_canonical,
            },
        );
    }

    let rev = compute_dir_revision(&entries, &cfg_tag);
    Ok((rev, entries))
}

/// 从指定实例导出完整多文件 Skill 包（用于「从实例导入」吸收到 `~/.agents/skills/`）。
pub(crate) async fn export_instance_skill(
    target: &SkillTarget,
    id: &str,
) -> Result<SkillBundle, SkillError> {
    validate_skill_id(id)?;
    if use_wsl_subprocess(target) {
        return export_wsl_skill(target, id).await;
    }
    let dir = target.local_skills_dir.join(id);
    tokio::task::spawn_blocking(move || read_dir_bundle_allow_root_link(&dir))
        .await
        .unwrap_or_else(|_| Err(SkillError::new(503, "导出本机 Skill 目录失败")))
}

/// 为目标实例建立指向 `~/.agents/skills/<id>` 的软链接/Junction，或移除链接并同步禁用项。
pub(crate) async fn write_instance_skill(
    target: &SkillTarget,
    id: &str,
    action: SkillSyncAction<'_>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
    canonical_hint: Option<&CanonicalScanHint>,
) -> Result<String, SkillError> {
    validate_skill_id(id)?;
    if target.auto_loads_agents_skills {
        return Err(SkillError::new(
            400,
            "本机 Antigravity 会自动加载 ~/.agents/skills/ 中的全部 Skill，无需单独创建或移除链接",
        ));
    }
    if use_wsl_subprocess(target) {
        return write_wsl_skill(
            target,
            id,
            action,
            expected_revision,
            authorization,
            canonical_hint,
        )
        .await;
    }

    // 与 permissions / instance_settings 共用 CONFIG_WRITE 锁，串行化本机配置与目录写入。
    let _guard = permissions::CONFIG_WRITE
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;

    let target_for_scan = target.clone();
    let (current_rev, _) =
        tokio::task::spawn_blocking(move || scan_local_instance(&target_for_scan))
            .await
            .unwrap_or_else(|_| Err(SkillError::new(503, "无法读取本机 Skills 目录")))?;
    if current_rev != expected_revision {
        return Err(SkillError::revision_conflict(
            Some(target.id.clone()),
            format!("{} Skills 目录已在外部变化，请重新读取核对", target.label),
        ));
    }

    let target_owned = target.clone();
    let id_owned = id.to_owned();
    let expected_owned = expected_revision.to_owned();
    enum OwnedAction {
        Link {
            canonical_dir: PathBuf,
            skill_name: String,
        },
        Disable {
            canonical_dir: Option<PathBuf>,
            write_codex_disable_override: bool,
        },
    }
    let owned_action = match action {
        SkillSyncAction::Link {
            canonical_dir,
            skill_name,
        } => OwnedAction::Link {
            canonical_dir: canonical_dir.to_path_buf(),
            skill_name: skill_name.to_owned(),
        },
        SkillSyncAction::Disable {
            canonical_dir,
            write_codex_disable_override,
        } => OwnedAction::Disable {
            canonical_dir: canonical_dir.map(Path::to_path_buf),
            write_codex_disable_override,
        },
    };

    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    let committed = permit.commit(move || -> anyhow::Result<Result<String, SkillError>> {
        let (recheck_rev, _) = match scan_local_instance(&target_owned) {
            Ok(pair) => pair,
            Err(err) => return Ok(Err(err)),
        };
        if recheck_rev != expected_owned {
            return Ok(Err(SkillError::revision_conflict(
                Some(target_owned.id.clone()),
                format!(
                    "{} Skills 目录在保存期间被修改，请重新读取核对",
                    target_owned.label
                ),
            )));
        }
        match owned_action {
            OwnedAction::Link {
                canonical_dir,
                skill_name,
            } => {
                if let Err(err) =
                    ensure_instance_link(&target_owned.local_skills_dir, &id_owned, &canonical_dir)
                {
                    return Ok(Err(err));
                }
                if let Err(err) = clear_local_stale_override(
                    &target_owned,
                    &id_owned,
                    &skill_name,
                    Some(&canonical_dir),
                ) {
                    return Ok(Err(err));
                }
            }
            OwnedAction::Disable {
                canonical_dir,
                write_codex_disable_override,
            } => {
                if let Err(err) = remove_instance_entry(&target_owned.local_skills_dir, &id_owned) {
                    return Ok(Err(err));
                }
                if target_owned.backend == "codex" {
                    let effective_canonical = canonical_dir.as_deref().or_else(|| {
                        target_owned
                            .canonical_agents_skills_dir
                            .as_deref()
                    });
                    if write_codex_disable_override {
                        if let Some(dir) = canonical_dir.as_deref()
                            && let Err(err) = write_local_codex_disabled_override(&target_owned, dir)
                        {
                            return Ok(Err(err));
                        }
                    } else if let Some(dir) = effective_canonical {
                        let canonical_skill = if canonical_dir.is_some() {
                            dir.to_path_buf()
                        } else {
                            dir.join(&id_owned)
                        };
                        let _ = clear_local_stale_override(
                            &target_owned,
                            &id_owned,
                            &id_owned,
                            Some(&canonical_skill),
                        );
                    }
                }
            }
        }
        let new_rev = scan_local_instance(&target_owned)
            .map(|(rev, _)| rev)
            .unwrap_or_default();
        Ok(Ok(new_rev))
    });
    match committed {
        Ok(inner) => inner,
        Err(err) => Err(super::super::authorization_error(err).into()),
    }
}

fn write_local_codex_disabled_override(
    target: &SkillTarget,
    canonical_skill_dir: &Path,
) -> Result<(), SkillError> {
    let Some(cfg_path) = &target.config_file_path else {
        return Ok(());
    };
    let (text, cfg_rev) = match permissions::read_file(cfg_path) {
        Ok(pair) => pair,
        Err(_) => (String::new(), String::new()),
    };
    let canonical_md = canonical_skill_dir.join("SKILL.md");
    let display_path = super::link::strip_windows_prefix(&canonical_md.to_string_lossy());
    if let Some(updated) = set_codex_disabled_override_toml(&text, &display_path)? {
        permissions::save_file(cfg_path, &updated, &cfg_rev)
            .map_err(|_| SkillError::new(503, "同步写入 Codex config.toml Skill 禁用项失败"))?;
    }
    Ok(())
}

fn clear_local_stale_override(
    target: &SkillTarget,
    id: &str,
    skill_name: &str,
    canonical_skill_dir: Option<&Path>,
) -> Result<(), SkillError> {
    let Some(cfg_path) = &target.config_file_path else {
        return Ok(());
    };
    let Ok((text, cfg_rev)) = permissions::read_file(cfg_path) else {
        return Ok(());
    };
    match target.backend.as_str() {
        "codex" => {
            let skill_dir = target.local_skills_dir.join(id);
            let mut paths = vec![
                skill_dir.join("SKILL.md").to_string_lossy().into_owned(),
                skill_dir.to_string_lossy().into_owned(),
            ];
            if let Some(canonical) = canonical_skill_dir {
                paths.push(canonical.join("SKILL.md").to_string_lossy().into_owned());
                paths.push(canonical.to_string_lossy().into_owned());
            }
            if let Some(updated) = clear_codex_disabled_override_toml(&text, &paths)? {
                permissions::save_file(cfg_path, &updated, &cfg_rev)
                    .map_err(|_| SkillError::new(503, "同步清理 Codex config.toml 禁用项失败"))?;
            }
        }
        "claude" => {
            let mut keys = vec![id];
            if !skill_name.is_empty() && skill_name != id {
                keys.push(skill_name);
            }
            if let Some(updated) = clear_claude_disabled_override_json(&text, &keys)? {
                permissions::save_file(cfg_path, &updated, &cfg_rev)
                    .map_err(|_| SkillError::new(503, "同步清理 Claude settings.json 禁用项失败"))?;
            }
        }
        _ => {}
    }
    Ok(())
}

/* ============================================================================
   WSL 单一 Python 传输层（覆盖 WSL Claude 与 WSL Antigravity）
   ============================================================================ */

fn spawn_wsl_skill_helper(target: &SkillTarget) -> Result<tokio::process::Child, SkillError> {
    if !preferences::valid_distribution_name(&target.distribution)
        || target.user.is_empty()
        || target.user.contains('\0')
    {
        return Err(SkillError::new(400, "WSL 实例环境信息无效"));
    }
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command
        .args([
            "--distribution",
            &target.distribution,
            "--user",
            &target.user,
            "--exec",
            "python3",
            "-u",
            "-c",
            include_str!("wsl_skill_store.py"),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command.spawn().map_err(|_| {
        SkillError::new(
            503,
            format!("WSL 发行版 {} 不可访问或未安装 python3", target.distribution),
        )
    })
}

fn target_canonical_wsl_root(target: &SkillTarget) -> Option<String> {
    target
        .canonical_agents_skills_dir
        .as_deref()
        .and_then(windows_path_to_wsl)
}

fn parse_wsl_scan_entries(response: &Value) -> (String, BTreeMap<String, NativeSkillEntry>) {
    let revision = response["revision"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let mut entries = BTreeMap::new();
    if let Some(map) = response["skills"].as_object() {
        for (id, item) in map {
            if validate_skill_id(id).is_err() {
                continue;
            }
            let Some(obj) = item.as_object() else {
                continue;
            };
            let content_hash = obj
                .get("contentHash")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if content_hash.len() != 64 {
                continue;
            }
            entries.insert(
                id.clone(),
                NativeSkillEntry {
                    enabled: obj.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                    name: obj
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(id)
                        .to_owned(),
                    description: obj
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    content_hash,
                    file_count: obj.get("fileCount").and_then(Value::as_u64).unwrap_or(1) as usize,
                    total_bytes: obj.get("totalBytes").and_then(Value::as_u64).unwrap_or(0),
                    override_disabled: obj
                        .get("overrideDisabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    is_link: obj.get("isLink").and_then(Value::as_bool).unwrap_or(false),
                    link_target: obj
                        .get("linkTarget")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    points_to_canonical: obj
                        .get("pointsToCanonical")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                },
            );
        }
    }
    (revision, entries)
}

async fn read_wsl_batch(
    group: Vec<(usize, SkillTarget)>,
    canonical_meta_by_path: Option<&serde_json::Map<String, Value>>,
) -> Vec<(usize, NativeSkillsSnapshot)> {
    let Some((_, first)) = group.first() else {
        return Vec::new();
    };
    let distribution = first.distribution.clone();
    let fail_all = |err: SkillError| -> Vec<(usize, NativeSkillsSnapshot)> {
        group
            .iter()
            .map(|(idx, target)| {
                (
                    *idx,
                    NativeSkillsSnapshot {
                        target: target.clone(),
                        available: false,
                        error: Some(err.message.clone()),
                        revision: String::new(),
                        entries: BTreeMap::new(),
                    },
                )
            })
            .collect()
    };

    let mut child = match spawn_wsl_skill_helper(first) {
        Ok(c) => c,
        Err(err) => return fail_all(err),
    };
    let batch_targets: Vec<Value> = group
        .iter()
        .map(|(_, target)| {
            let mut item = json!({
                "key": target.id,
                "target": target.backend,
            });
            if target.backend == "claude" {
                item["claudeConfigDir"] =
                    json!(target.claude_config_dir_override.as_deref().unwrap_or(""));
            }
            item
        })
        .collect();
    let mut req = json!({
        "op": "scanBatch",
        "targets": batch_targets,
        "canonicalWslRoot": target_canonical_wsl_root(first).unwrap_or_default(),
    });
    if let Some(meta) = canonical_meta_by_path
        && !meta.is_empty()
    {
        req["canonicalMetaByPath"] = Value::Object(meta.clone());
    }
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let payload = serde_json::to_vec(&req).unwrap_or_default();
        let _ = stdin.write_all(&payload).await;
        drop(stdin);
    }
    let output = match tokio::time::timeout(WSL_READ_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(_)) => {
            return fail_all(SkillError::new(
                503,
                format!("无法读取 WSL 发行版 {distribution} Skills 目录"),
            ));
        }
        Err(_) => {
            return fail_all(SkillError::new(
                504,
                format!("读取 WSL 发行版 {distribution} Skills 目录超时"),
            ));
        }
    };
    if !output.status.success() || output.stdout.len() > WSL_MAX_SCAN_STDOUT_BYTES {
        return fail_all(SkillError::new(
            503,
            format!("WSL 发行版 {distribution} 未运行或无法访问 Skills 目录"),
        ));
    }
    let response: Value = match serde_json::from_slice(&output.stdout) {
        Ok(val) => val,
        Err(_) => {
            return fail_all(SkillError::new(
                503,
                format!("WSL 发行版 {distribution} 返回的 Skills 扫描响应无效"),
            ));
        }
    };
    if response["ok"] != true {
        let code = response["code"].as_u64().unwrap_or(503) as u16;
        return fail_all(SkillError::new(
            code,
            response["message"]
                .as_str()
                .unwrap_or("无法读取 WSL Skills 目录"),
        ));
    }
    let results_map = response["results"].as_object();
    group
        .into_iter()
        .map(|(idx, target)| {
            let entry_result = results_map
                .and_then(|m| m.get(&target.id))
                .ok_or_else(|| SkillError::new(503, "WSL Skills 批量扫描缺少该实例结果"))
                .and_then(|item| {
                    if item["ok"] != true {
                        let code = item["code"].as_u64().unwrap_or(503) as u16;
                        return Err(SkillError::new(
                            code,
                            item["message"]
                                .as_str()
                                .unwrap_or("无法读取 WSL Skills 目录"),
                        ));
                    }
                    Ok(parse_wsl_scan_entries(item))
                });
            (idx, snapshot_from_result(target, entry_result))
        })
        .collect()
}

async fn export_wsl_skill(target: &SkillTarget, id: &str) -> Result<SkillBundle, SkillError> {
    let mut child = spawn_wsl_skill_helper(target)?;
    let mut req = json!({
        "op": "export",
        "target": target.backend,
        "skillId": id,
    });
    if target.backend == "claude" {
        req["claudeConfigDir"] = json!(target.claude_config_dir_override.as_deref().unwrap_or(""));
    }
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let payload = serde_json::to_vec(&req).unwrap_or_default();
        let _ = stdin.write_all(&payload).await;
        drop(stdin);
    }
    let output = tokio::time::timeout(WSL_WRITE_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| SkillError::new(504, format!("从 WSL {} 导出 Skill 超时", target.distribution)))?
        .map_err(|_| SkillError::new(503, format!("无法从 WSL {} 导出 Skill", target.distribution)))?;
    if !output.status.success() || output.stdout.len() > WSL_MAX_EXPORT_STDOUT_BYTES {
        return Err(SkillError::new(
            503,
            format!("WSL {} 导出 Skill 失败或超出大小上限", target.distribution),
        ));
    }
    let response: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| SkillError::new(503, "WSL 导出 Skill 响应格式无效"))?;
    if response["ok"] != true {
        let code = response["code"].as_u64().unwrap_or(503) as u16;
        return Err(SkillError::new(
            code,
            response["message"].as_str().unwrap_or("导出 WSL Skill 失败"),
        ));
    }
    let Some(map) = response["files"].as_object() else {
        return Err(SkillError::new(503, "WSL 导出 Skill 缺少文件清单"));
    };
    let mut files = BTreeMap::new();
    for (rel, val) in map {
        let Some(b64) = val.as_str() else {
            return Err(SkillError::new(422, "WSL 导出 Skill 文件编码无效"));
        };
        let raw = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|_| SkillError::new(422, "WSL 导出 Skill Base64 解码失败"))?;
        files.insert(rel.clone(), raw);
    }
    let bundle = SkillBundle { files };
    validate_bundle(&bundle)?;
    Ok(bundle)
}

async fn write_wsl_skill(
    target: &SkillTarget,
    id: &str,
    action: SkillSyncAction<'_>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
    canonical_hint: Option<&CanonicalScanHint>,
) -> Result<String, SkillError> {
    let canonical_wsl_root = target_canonical_wsl_root(target)
        .ok_or_else(|| SkillError::new(500, "无法将宿主机 ~/.agents/skills 转换为 WSL 挂载路径"))?;

    let mut req = match action {
        SkillSyncAction::Link {
            canonical_dir,
            skill_name,
        } => {
            let target_wsl = windows_path_to_wsl(canonical_dir).ok_or_else(|| {
                SkillError::new(500, "无法将源 Skill 路径转换为 WSL /mnt 路径")
            })?;
            json!({
                "op": "link",
                "target": target.backend,
                "expectedRevision": expected_revision,
                "skillId": id,
                "targetPath": target_wsl,
                "canonicalWslRoot": canonical_wsl_root,
                "skillName": skill_name,
            })
        }
        SkillSyncAction::Disable { .. } => json!({
            "op": "remove",
            "target": target.backend,
            "expectedRevision": expected_revision,
            "skillId": id,
            "canonicalWslRoot": canonical_wsl_root,
        }),
    };
    if target.backend == "claude" {
        req["claudeConfigDir"] = json!(target.claude_config_dir_override.as_deref().unwrap_or(""));
    }
    if let Some(hint) = canonical_hint {
        let meta = hint.build_wsl_meta_by_path();
        if !meta.is_empty() {
            req["canonicalMetaByPath"] = Value::Object(meta);
        }
    }

    let mut child = spawn_wsl_skill_helper(target)?;
    let input = child
        .stdin
        .take()
        .ok_or_else(|| SkillError::new(503, "WSL Skills 写入通道不可用"))?;
    let (writer, _) = crate::service_transport::spawn_writer(input, WSL_WRITE_TIMEOUT);

    let bytes = serde_json::to_vec(&req).unwrap_or_default();
    let unknown = || {
        SkillError::outcome_unknown(format!(
            "无法确认 {} 的 Skill 软链接操作结果，请重新读取核对",
            target.label
        ))
    };
    crate::service_transport::guarded_write(&writer, bytes, Some(authorization), WSL_WRITE_TIMEOUT)
        .await
        .map_err(|failure| {
            if failure
                .downcast_ref::<crate::service_transport::DispatchFailure>()
                .is_some_and(|f| f.dispatched)
            {
                unknown()
            } else {
                SkillError::from(super::super::authorization_error(failure))
            }
        })?;
    drop(writer);

    let output = tokio::time::timeout(WSL_WRITE_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| unknown())?
        .map_err(|_| unknown())?;
    if !output.status.success() || output.stdout.len() > 16 * 1024 {
        return Err(unknown());
    }
    let response: Value = serde_json::from_slice(&output.stdout).map_err(|_| unknown())?;
    if response["ok"] != true {
        let code = response["code"].as_u64().unwrap_or(503) as u16;
        let msg = response["message"]
            .as_str()
            .unwrap_or("WSL Skill 软链接同步失败，请重新读取核对");
        if code == 409 || response["errorCode"].as_str() == Some("revisionConflict") {
            return Err(SkillError::revision_conflict(Some(target.id.clone()), msg));
        }
        return Err(SkillError::new(
            if [400, 403, 409, 413, 422, 503].contains(&code) {
                code
            } else {
                503
            },
            msg,
        ));
    }
    Ok(response["revision"]
        .as_str()
        .unwrap_or_default()
        .to_owned())
}
