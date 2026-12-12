//! 本机与 WSL 实例用户级 Skills 目录的统一传输层。
//!
//! 用户要求（2026-12-07 & 2026-12-09）：唯一实体数据默认保存在 `~/.agents/skills/<id>/`，所有实例均支持独立启停：
//! - 本机 Codex：原生直接扫描 `~/.agents/skills/`（`reads_agents_skills = true`），通过 `<codex_home>/config.toml`
//!   `[[skills.config]]` 启停（按官方「最后一条匹配项生效」语义解析 `path`/`name`），不再向 `<codex_home>/skills` 创建冗余 Junction；
//!   关闭时同步屏蔽历史独立副本但不误删用户文件；
//! - 本机 Antigravity：原生直接扫描 `~/.agents/skills/`（`reads_agents_skills = true`），通过 `~/.gemini/config/skills.json`
//!   顶层 `exclude` 数组独立启停（无损保留已有 `entries`/`inherits` 等字段），绝不锁定控件；
//! - 本机 Claude：通过 NTFS Directory Junction 链接 `<claude_home>/skills/<id>` -> `~/.agents/skills/<id>`，
//!   启用时清理 `settings.json` 中残留 `skillOverrides[name]="off"`，停用时仅移除 Junction；
//! - WSL Claude 与 WSL Antigravity：共用单一嵌入式 `wsl_skill_store.py`，经 `hidden_tokio_command("wsl.exe")` 同步：
//!   WSL Claude 与独立 WSL Antigravity 使用指向 `/mnt/<drive>/.../.agents/skills/<id>` 的 Linux 软链，
//!   若 WSL 用户的 `~/.agents/skills` 已直接共享宿主机源目录，WSL Antigravity 同样通过 `~/.gemini/config/skills.json` 顶层 `exclude` 独立启停。
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use futures_util::future::join_all;
use serde_json::{Value, json};

use super::antigravity_junction::{AntigravityExcludeOp, sync_local_antigravity_skills_sync};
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
    /// 启用或在导入/编辑后收敛实例条目：
    /// - 直读 `~/.agents/skills/` 的实例清理对应禁用配置（并在 `converge_local_copy` 时移除旧副本）；
    /// - 其余实例建立指向 `~/.agents/skills/<id>` 的目录链接。
    Link {
        canonical_dir: &'a Path,
        skill_name: &'a str,
        converge_local_copy: bool,
    },
    /// 停用或删除前清理实例条目与禁用配置。
    Disable {
        canonical_dir: Option<&'a Path>,
        skill_name: Option<&'a str>,
        /// 为 `true` 时（开关关闭 / 新建未勾选）对直读 `~/.agents/skills/` 的实例写入原生禁用项
        /// （Codex 写 `config.toml` `[[skills.config]] enabled = false`，Antigravity 写 `skills.json` 顶层 `exclude`）；
        /// 为 `false` 时（删除整个 Skill 场景）同步清理实例链接/副本与残留禁用项。
        write_disable_override: bool,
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

        let (display, local_skills_dir, config_file_path, claude_override, reads_agents_skills) =
            match instance.backend.as_str() {
                "codex" => {
                    if env.codex_home.is_empty() {
                        continue;
                    }
                    let root = PathBuf::from(&env.codex_home);
                    // 用户要求（2026-12-09）：Codex 原生直接扫描 `~/.agents/skills/`，不再按旧 `~/.codex/skills/`
                    // 作为唯一开启判定来源，也不再创建冗余 Junction；`local_skills_dir` 仅用于兼容发现旧副本。
                    let display = canonical_agents_skills_dir
                        .map(|p| p.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_else(|| {
                            format!("{}/skills", env.codex_home.trim_end_matches(['/', '\\']))
                        });
                    (
                        display,
                        root.join("skills"),
                        Some(root.join("config.toml")),
                        None,
                        true,
                    )
                }
                "claude" => {
                    let override_dir = claude_config_dir_override(env);
                    let default_root = if env.home.is_empty() {
                        String::new()
                    } else {
                        format!("{}/.claude", env.home.trim_end_matches(['/', '\\']))
                    };
                    let claude_root = override_dir.as_deref().unwrap_or(default_root.as_str());
                    if claude_root.is_empty() {
                        continue;
                    }
                    let root_buf = PathBuf::from(claude_root);
                    let display = format!("{}/skills", claude_root.trim_end_matches(['/', '\\']));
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
                    // 用户要求（2026-12-09）：本机 Antigravity 直读 `~/.agents/skills/`，通过 `~/.gemini/config/skills.json`
                    // 顶层 `exclude` 独立启停；WSL Antigravity 运行时探测是否共享宿主机 `.agents`，同时支持软链与 `exclude`。
                    let display = if !is_wsl {
                        canonical_agents_skills_dir
                            .map(|p| p.to_string_lossy().replace('\\', "/"))
                            .unwrap_or_else(|| {
                                format!("{}/config/skills", agy_home.trim_end_matches(['/', '\\']))
                            })
                    } else {
                        format!("{}/config/skills", agy_home.trim_end_matches(['/', '\\']))
                    };
                    let config_file = (!is_wsl).then(|| root.join("config").join("skills.json"));
                    (
                        display,
                        root.join("config").join("skills"),
                        config_file,
                        None,
                        !is_wsl,
                    )
                }
                _ => continue,
            };

        if !is_wsl && !local_skills_dir.is_absolute() {
            continue;
        }

        let hidden_in_sidebar =
            enabled_sidebar_ids.is_some_and(|enabled| !enabled.contains(&instance.id));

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
            reads_agents_skills,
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
            let reads_agents = target.reads_agents_skills;
            (idx, snapshot_from_result(target, result, reads_agents))
        }
    }))
    .await;

    if !wsl_groups.is_empty() {
        for (_, snap) in &local_results {
            if !snap.available {
                continue;
            }
            for (sid, entry) in &snap.entries {
                if !entry.has_local_copy {
                    continue;
                }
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
                reads_agents_skills: targets[idx].reads_agents_skills,
                target: targets[idx].clone(),
                available: false,
                error: Some("无法读取实例 Skills 目录".into()),
                revision: String::new(),
                entries: BTreeMap::new(),
            })
        })
        .collect()
}

/// 在已持有 `SKILLS_REGISTRY_LOCK` 写锁且写入 `~/.agents/skills/` 后，快速刷新单个实例的最新快照修订号，
/// 供紧随其后的直读型实例配置写入（如新建未勾选写入禁用、导入收敛清理副本）复用。
pub(crate) async fn refresh_instance_revision(
    target: &SkillTarget,
    canonical_hint: Option<&CanonicalScanHint>,
) -> Result<String, SkillError> {
    if use_wsl_subprocess(target) {
        let meta = canonical_hint.map(CanonicalScanHint::build_wsl_meta_by_path);
        let results = read_wsl_batch(vec![(0, target.clone())], meta.as_ref()).await;
        let Some((_, snap)) = results.into_iter().next() else {
            return Err(SkillError::new(503, "刷新 WSL 实例 Skills 修订号失败"));
        };
        if !snap.available {
            return Err(SkillError::new(
                503,
                snap.error
                    .unwrap_or_else(|| "刷新 WSL 实例 Skills 修订号失败".into()),
            ));
        }
        return Ok(snap.revision);
    }
    let target_owned = target.clone();
    let hint_owned = canonical_hint.cloned();
    tokio::task::spawn_blocking(move || {
        scan_local_instance_with_hint(&target_owned, hint_owned.as_ref()).map(|(rev, _)| rev)
    })
    .await
    .unwrap_or_else(|_| Err(SkillError::new(503, "刷新本机实例 Skills 修订号失败")))
}

fn snapshot_from_result(
    target: SkillTarget,
    result: Result<(String, BTreeMap<String, NativeSkillEntry>), SkillError>,
    reads_agents_skills: bool,
) -> NativeSkillsSnapshot {
    match result {
        Ok((revision, entries)) => NativeSkillsSnapshot {
            target,
            available: true,
            error: None,
            revision,
            reads_agents_skills,
            entries,
        },
        Err(error) => NativeSkillsSnapshot {
            target,
            available: false,
            error: Some(error.into_api_error().message),
            revision: String::new(),
            reads_agents_skills,
            entries: BTreeMap::new(),
        },
    }
}

/* ============================================================================
Codex config.toml [[skills.config]]、Claude settings.json skillOverrides 与
Antigravity skills.json exclude 辅助
============================================================================ */

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CodexSkillConfigRule {
    pub path: Option<String>,
    pub name: Option<String>,
    pub enabled: bool,
}

/// 按 Codex 官方规则有序解析 `[[skills.config]]` 条目（同一 Skill 多条匹配时以最后一条生效），
/// 同时返回完整规则序列哈希作为 CAS `cfg_tag`。
pub(crate) fn parse_codex_skill_config_rules(
    config_text: &str,
) -> (Vec<CodexSkillConfigRule>, String) {
    let clean = config_text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return (Vec::new(), String::new());
    }
    let Ok(root) = toml::from_str::<toml::Value>(clean) else {
        return (Vec::new(), String::new());
    };
    let mut rules = Vec::new();
    let mut tag_lines = Vec::new();
    if let Some(items) = root
        .get("skills")
        .and_then(|s| s.get("config"))
        .and_then(toml::Value::as_array)
    {
        for item in items {
            let Some(enabled) = item.get("enabled").and_then(toml::Value::as_bool) else {
                continue;
            };
            let path = item
                .get("path")
                .and_then(toml::Value::as_str)
                .map(normalize_slash)
                .filter(|s| !s.is_empty());
            let name = item
                .get("name")
                .and_then(toml::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            if path.is_none() && name.is_none() {
                continue;
            }
            tag_lines.push(format!(
                "{}|{}|{}",
                path.as_deref().unwrap_or(""),
                name.as_deref().unwrap_or(""),
                if enabled { "1" } else { "0" }
            ));
            rules.push(CodexSkillConfigRule {
                path,
                name,
                enabled,
            });
        }
    }
    let tag = if tag_lines.is_empty() {
        String::new()
    } else {
        sha256_hex(tag_lines.join("\n").as_bytes())
    };
    (rules, tag)
}

/// 按 Codex 官方规则计算某具体 Skill 来源的最终启停状态（最后一条匹配的 `path` 或 `name` 规则生效）。
pub(crate) fn codex_entry_enabled(
    rules: &[CodexSkillConfigRule],
    candidate_paths: &[String],
    candidate_names: &[&str],
) -> bool {
    let path_keys: HashSet<String> = candidate_paths
        .iter()
        .map(|p| normalize_slash(p))
        .filter(|s| !s.is_empty())
        .collect();
    let name_keys: HashSet<&str> = candidate_names
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let mut enabled = true;
    for rule in rules {
        let path_hit = rule.path.as_ref().is_some_and(|p| path_keys.contains(p));
        let name_hit = rule.name.as_deref().is_some_and(|n| name_keys.contains(n));
        if path_hit || name_hit {
            enabled = rule.enabled;
        }
    }
    enabled
}

fn collect_skill_path_candidates(dir: &Path, resolved: Option<&Path>, out: &mut Vec<String>) {
    out.push(dir.join("SKILL.md").to_string_lossy().into_owned());
    out.push(dir.to_string_lossy().into_owned());
    if let Some(real) = resolved {
        out.push(real.join("SKILL.md").to_string_lossy().into_owned());
        out.push(real.to_string_lossy().into_owned());
    } else if let Ok(real) = fs::canonicalize(dir) {
        out.push(real.join("SKILL.md").to_string_lossy().into_owned());
        out.push(real.to_string_lossy().into_owned());
    }
}

fn expand_codex_candidate_paths(raw_path: &str) -> Vec<String> {
    let display = super::link::strip_windows_prefix(raw_path);
    let path = Path::new(&display);
    let is_skill_md = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("SKILL.md"));
    let mut out = Vec::new();
    if is_skill_md {
        if let Some(parent) = path.parent() {
            collect_skill_path_candidates(parent, None, &mut out);
        } else {
            out.push(display);
        }
    } else {
        collect_skill_path_candidates(path, None, &mut out);
    }
    out
}

pub(crate) fn clear_codex_disabled_override_toml(
    config_text: &str,
    skill_entry_paths: &[String],
    skill_names: &[&str],
) -> Result<Option<String>, SkillError> {
    let clean = config_text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() || (skill_entry_paths.is_empty() && skill_names.is_empty()) {
        return Ok(None);
    }
    let targets: HashSet<String> = skill_entry_paths
        .iter()
        .map(|p| normalize_slash(p))
        .filter(|s| !s.is_empty())
        .collect();
    let names: HashSet<&str> = skill_names
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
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
                        && (tbl
                            .get("path")
                            .and_then(|v| v.as_str())
                            .is_some_and(|p| targets.contains(&normalize_slash(p)))
                            || tbl
                                .get("name")
                                .and_then(|v| v.as_str())
                                .is_some_and(|n| names.contains(n.trim())))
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
                            && (tbl
                                .get("path")
                                .and_then(|v| v.as_str())
                                .is_some_and(|p| targets.contains(&normalize_slash(p)))
                                || tbl
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .is_some_and(|n| names.contains(n.trim())))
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
    if config_text.as_bytes().windows(2).any(|w| w == b"\r\n") {
        output = output.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if config_text.starts_with('\u{feff}') && !output.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    Ok(Some(output))
}

/// 在 Codex `config.toml` 的 `[[skills.config]]` 中写入针对一个或多个 `SKILL.md` 路径的 `enabled = false`，
/// 防止 Codex CLI 原生自动扫描 `~/.agents/skills/`（或历史 `<codex_home>/skills/` 独立副本）时加载已关闭的 Skill。
/// 按官方「最后一条匹配项生效」语义：若此前存在冲突的同路径 `enabled = true` 项或后置 `name` 启用项，确保禁用项最终生效且幂等。
pub(crate) fn set_codex_disabled_overrides_toml(
    config_text: &str,
    disable_paths: &[String],
    skill_names: &[&str],
) -> Result<Option<String>, SkillError> {
    let mut dedup_paths: Vec<(String, String)> = Vec::new();
    let mut seen = HashSet::new();
    for raw in disable_paths {
        let display = super::link::strip_windows_prefix(raw);
        let norm = normalize_slash(&display);
        if !norm.is_empty() && seen.insert(norm.clone()) {
            dedup_paths.push((display, norm));
        }
    }
    if dedup_paths.is_empty() {
        return Ok(None);
    }
    let (existing_rules, _) = parse_codex_skill_config_rules(config_text);
    let mut pending: Vec<(String, String)> = Vec::new();
    for (display, norm) in dedup_paths {
        // 按与扫描相同的全量候选路径（SKILL.md、目录路径及外部链接真实路径）判定是否仍启用，
        // 防止 config.toml 先禁用 SKILL.md、后启用目录或真实路径时漏写禁用项。
        let candidates = expand_codex_candidate_paths(&display);
        if codex_entry_enabled(&existing_rules, &candidates, skill_names) {
            pending.push((display, norm));
        }
    }
    if pending.is_empty() {
        return Ok(None);
    }

    let clean = config_text.trim_start_matches('\u{feff}');
    let mut doc = if clean.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        clean.parse::<toml_edit::DocumentMut>().map_err(|_| {
            SkillError::new(422, "Codex config.toml 格式无效，无法写入 Skill 禁用项")
        })?
    };

    if doc.get("skills").is_none() {
        let mut tbl = toml_edit::Table::new();
        tbl.set_implicit(true);
        doc["skills"] = toml_edit::Item::Table(tbl);
    }
    let Some(skills_tbl) = doc.get_mut("skills").and_then(|s| s.as_table_like_mut()) else {
        return Err(SkillError::new(
            422,
            "Codex config.toml 中的 skills 字段不是表结构",
        ));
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

    let pending_norms: HashSet<&str> = pending.iter().map(|(_, n)| n.as_str()).collect();
    if let Some(aot) = config_item.as_array_of_tables_mut() {
        // 先移除同一路径的旧记录（含旧 `enabled = true` 或前置被覆盖的 `enabled = false`），再在末尾写入唯一 `enabled = false`。
        let mut idx = 0;
        while idx < aot.len() {
            let same_path = aot.get(idx).is_some_and(|tbl| {
                tbl.get("path")
                    .and_then(|v| v.as_str())
                    .is_some_and(|p| pending_norms.contains(normalize_slash(p).as_str()))
            });
            if same_path {
                aot.remove(idx);
            } else {
                idx += 1;
            }
        }
        for (display, _) in pending {
            let mut entry = toml_edit::Table::new();
            entry["path"] = toml_edit::value(display);
            entry["enabled"] = toml_edit::value(false);
            aot.push(entry);
        }
    } else if let Some(arr) = config_item.as_array_mut() {
        let mut idx = 0;
        while idx < arr.len() {
            let same_path = arr
                .get(idx)
                .and_then(|v| v.as_inline_table())
                .is_some_and(|tbl| {
                    tbl.get("path")
                        .and_then(|v| v.as_str())
                        .is_some_and(|p| pending_norms.contains(normalize_slash(p).as_str()))
                });
            if same_path {
                arr.remove(idx);
            } else {
                idx += 1;
            }
        }
        for (display, _) in pending {
            let mut inline = toml_edit::InlineTable::new();
            inline.insert("path", toml_edit::Value::from(display));
            inline.insert("enabled", toml_edit::Value::from(false));
            arr.push(inline);
        }
    } else {
        return Err(SkillError::new(
            422,
            "Codex config.toml 中的 skills.config 不是数组结构",
        ));
    }

    let mut output = doc.to_string();
    if config_text.as_bytes().windows(2).any(|w| w == b"\r\n") {
        output = output.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if config_text.starts_with('\u{feff}') && !output.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    Ok(Some(output))
}

pub(crate) fn antigravity_exclude_key(id: &str) -> String {
    let trimmed = id.trim();
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_owned()
    }
}

/// 解析 Antigravity `~/.gemini/config/skills.json` 顶层 `exclude` 列表（按目录名 `id` 精确匹配）。
pub(crate) fn parse_antigravity_skill_excludes(
    skills_json_text: &str,
) -> (HashSet<String>, String) {
    let clean = skills_json_text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return (HashSet::new(), String::new());
    }
    let Ok(doc) = serde_json::from_str::<Value>(clean) else {
        return (HashSet::new(), String::new());
    };
    let Some(arr) = doc.get("exclude").and_then(Value::as_array) else {
        return (HashSet::new(), String::new());
    };
    let mut keys: Vec<String> = arr
        .iter()
        .filter_map(Value::as_str)
        .map(antigravity_exclude_key)
        .filter(|s| !s.is_empty())
        .collect();
    keys.sort();
    keys.dedup();
    let tag = if keys.is_empty() {
        String::new()
    } else {
        sha256_hex(keys.join("\n").as_bytes())
    };
    (keys.into_iter().collect(), tag)
}

pub(super) fn format_json_preserving_original_style(
    original: &str,
    doc: &Value,
) -> Result<String, SkillError> {
    let mut rendered = serde_json::to_string_pretty(doc)
        .map_err(|_| SkillError::new(500, "序列化 JSON 配置文件失败"))?;
    rendered.push('\n');
    if original.contains("\r\n") {
        rendered = rendered.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if original.starts_with('\u{feff}') && !rendered.starts_with('\u{feff}') {
        rendered.insert(0, '\u{feff}');
    }
    Ok(rendered)
}

/// 向 Antigravity `~/.gemini/config/skills.json` 顶层 `exclude` 幂等追加 Skill 目录标识 `id`，
/// 无损保留文件中已有的 `entries`、`inherits` 及其他未知字段与原换行/BOM 风格。
#[cfg(test)]
pub(crate) fn set_antigravity_skill_excluded_json(
    skills_json_text: &str,
    id: &str,
) -> Result<Option<String>, SkillError> {
    validate_skill_id(id)?;
    let target_key = antigravity_exclude_key(id);
    let clean = skills_json_text.trim_start_matches('\u{feff}');
    let mut doc: Value = if clean.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(clean).map_err(|_| {
            SkillError::new(
                422,
                "Antigravity skills.json 格式无效，无法写入 Skill 排除项",
            )
        })?
    };
    let Some(root) = doc.as_object_mut() else {
        return Err(SkillError::new(
            422,
            "Antigravity skills.json 根节点必须为 JSON 对象",
        ));
    };
    let mut list: Vec<String> = match root.get("exclude") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(ToOwned::to_owned)
            .collect(),
        Some(_) => {
            return Err(SkillError::new(
                422,
                "Antigravity skills.json 中的 exclude 字段必须为字符串数组",
            ));
        }
    };
    if list
        .iter()
        .any(|item| antigravity_exclude_key(item) == target_key)
    {
        return Ok(None);
    }
    list.push(id.to_owned());
    list.sort_by(|a, b| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| a.cmp(b))
    });
    root.insert("exclude".into(), json!(list));
    Ok(Some(format_json_preserving_original_style(
        skills_json_text,
        &doc,
    )?))
}

/// 从 Antigravity `~/.gemini/config/skills.json` 顶层 `exclude` 移除 Skill 目录标识 `id`（清空后删除 `exclude` 键），
/// 无损保留文件中已有的 `entries`、`inherits` 及其他未知字段。
#[cfg(test)]
pub(crate) fn clear_antigravity_skill_excluded_json(
    skills_json_text: &str,
    id: &str,
) -> Result<Option<String>, SkillError> {
    validate_skill_id(id)?;
    let clean = skills_json_text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return Ok(None);
    }
    let mut doc: Value = serde_json::from_str(clean).map_err(|_| {
        SkillError::new(
            422,
            "Antigravity skills.json 格式无效，无法更新 Skill 排除项",
        )
    })?;
    let Some(root) = doc.as_object_mut() else {
        return Err(SkillError::new(
            422,
            "Antigravity skills.json 根节点必须为 JSON 对象",
        ));
    };
    let Some(arr) = root.get_mut("exclude").and_then(Value::as_array_mut) else {
        return Ok(None);
    };
    let target_key = antigravity_exclude_key(id);
    let before = arr.len();
    arr.retain(|item| {
        item.as_str()
            .is_none_or(|s| antigravity_exclude_key(s) != target_key)
    });
    if arr.len() == before {
        return Ok(None);
    }
    if arr.is_empty() {
        root.remove("exclude");
    }
    Ok(Some(format_json_preserving_original_style(
        skills_json_text,
        &doc,
    )?))
}

pub(crate) fn parse_claude_skill_overrides(
    settings_text: &str,
) -> (BTreeMap<String, String>, String) {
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
    if let Some(overrides) = root
        .get_mut("skillOverrides")
        .and_then(Value::as_object_mut)
    {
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
    if settings_text.as_bytes().windows(2).any(|w| w == b"\r\n") {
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

#[cfg(test)]
pub(crate) fn scan_local_instance(
    target: &SkillTarget,
) -> Result<(String, BTreeMap<String, NativeSkillEntry>), SkillError> {
    scan_local_instance_with_hint(target, None)
}

pub(crate) fn scan_local_instance_with_hint(
    target: &SkillTarget,
    hint: Option<&CanonicalScanHint>,
) -> Result<(String, BTreeMap<String, NativeSkillEntry>), SkillError> {
    let (codex_rules, claude_overrides, agy_excludes, cfg_tag) =
        match (target.backend.as_str(), &target.config_file_path) {
            ("codex", Some(cfg)) => {
                let text = permissions::read_file(cfg)
                    .map(|(t, _)| t)
                    .unwrap_or_default();
                let (rules, tag) = parse_codex_skill_config_rules(&text);
                (rules, BTreeMap::new(), HashSet::new(), tag)
            }
            ("claude", Some(cfg)) => {
                let text = permissions::read_file(cfg)
                    .map(|(t, _)| t)
                    .unwrap_or_default();
                let (overrides, tag) = parse_claude_skill_overrides(&text);
                (Vec::new(), overrides, HashSet::new(), tag)
            }
            ("antigravity", Some(cfg)) => {
                let text = permissions::read_file(cfg)
                    .map(|(t, _)| t)
                    .unwrap_or_default();
                let (excludes, tag) = parse_antigravity_skill_excludes(&text);
                (Vec::new(), BTreeMap::new(), excludes, tag)
            }
            _ => (Vec::new(), BTreeMap::new(), HashSet::new(), String::new()),
        };

    let mut entries = BTreeMap::new();

    // 用户要求（2026-12-09）：原生直读 `~/.agents/skills/` 的实例（本机 Codex、本机 Antigravity）
    // 必须直接以 `~/.agents/skills/` 为主结合各自原生配置文件计算真实启停状态，
    // 不能再仅凭旧 `<codex_home>/skills/` 或锁死只读导致假关闭或无法开关。
    if target.reads_agents_skills {
        let fallback_scan = if hint.is_none() {
            target
                .canonical_agents_skills_dir
                .as_deref()
                .and_then(|root| super::registry::scan_canonical_store_with_paths(root).ok())
        } else {
            None
        };
        let canonical_source = if let Some(h) = hint {
            Some((h.canonical_root.as_path(), &h.doc, &h.resolved_paths))
        } else if let (Some(root), Some((doc, _, resolved))) = (
            target.canonical_agents_skills_dir.as_deref(),
            fallback_scan.as_ref(),
        ) {
            Some((root, doc, resolved))
        } else {
            None
        };
        if let Some((canonical_root, doc, resolved_paths)) = canonical_source {
            for (sid, entry) in &doc.skills {
                let canonical_dir = canonical_root.join(sid);
                let agents_enabled = match target.backend.as_str() {
                    "codex" => {
                        let mut paths = Vec::new();
                        collect_skill_path_candidates(
                            &canonical_dir,
                            resolved_paths.get(sid).map(PathBuf::as_path),
                            &mut paths,
                        );
                        codex_entry_enabled(
                            &codex_rules,
                            &paths,
                            &[entry.name.as_str(), sid.as_str()],
                        )
                    }
                    "antigravity" => !agy_excludes.contains(&antigravity_exclude_key(sid)),
                    _ => true,
                };
                entries.insert(
                    sid.clone(),
                    NativeSkillEntry {
                        enabled: agents_enabled,
                        name: entry.name.clone(),
                        description: entry.description.clone(),
                        content_hash: entry.content_hash.clone(),
                        file_count: entry.file_count,
                        total_bytes: entry.total_bytes,
                        override_disabled: !agents_enabled,
                        is_link: false,
                        link_target: None,
                        points_to_canonical: true,
                        has_local_copy: false,
                    },
                );
            }
        }
    }

    let local_dir_present = match fs::symlink_metadata(&target.local_skills_dir) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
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
                    format!(
                        "{} Skills 根目录必须为普通目录，拒绝读取符号链接",
                        target.label
                    ),
                ));
            }
            true
        }
    };

    if local_dir_present {
        let read_dir = fs::read_dir(&target.local_skills_dir)
            .map_err(|_| SkillError::new(403, format!("无法枚举 {} Skills 目录", target.label)))?;
        let mut dirs: Vec<(String, PathBuf)> = read_dir
            .flatten()
            .map(|entry| {
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    entry.path(),
                )
            })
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

            // 直读 `~/.agents/skills/` 的实例中，旧目录里指向源目录的冗余 Junction 不构成独立副本，直接合并标记。
            if target.reads_agents_skills
                && points_to_canonical
                && let Some(existing) = entries.get_mut(&sid)
            {
                existing.is_link = true;
                existing.link_target = link_target;
                continue;
            }

            let (display_name, desc, content_hash, file_count, total_bytes, resolved_local) =
                if points_to_canonical
                    && let Some(entry) = hint.and_then(|h| h.doc.skills.get(&sid))
                {
                    // 本机实例已通过 Junction/软链直接指向权威源目录，直接复用刚算好的摘要与内容哈希，零重复读盘。
                    (
                        entry.name.clone(),
                        entry.description.clone(),
                        entry.content_hash.clone(),
                        entry.file_count,
                        entry.total_bytes,
                        hint.and_then(|h| h.resolved_paths.get(&sid).cloned()),
                    )
                } else {
                    let Ok((resolved, summary)) = summarize_dir_allow_root_link(&dir_path) else {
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
                        Some(resolved),
                    )
                };

            let local_enabled = match target.backend.as_str() {
                "codex" => {
                    let mut paths = Vec::new();
                    collect_skill_path_candidates(&dir_path, resolved_local.as_deref(), &mut paths);
                    if points_to_canonical && let Some(root) = &target.canonical_agents_skills_dir {
                        collect_skill_path_candidates(&root.join(&sid), None, &mut paths);
                    }
                    codex_entry_enabled(
                        &codex_rules,
                        &paths,
                        &[display_name.as_str(), sid.as_str()],
                    )
                }
                "claude" => {
                    claude_overrides.get(&display_name).map(String::as_str) != Some("off")
                        && claude_overrides.get(&sid).map(String::as_str) != Some("off")
                }
                "antigravity" => !agy_excludes.contains(&antigravity_exclude_key(&sid)),
                _ => true,
            };

            if target.reads_agents_skills
                && let Some(existing) = entries.get_mut(&sid)
            {
                // 源目录 `~/.agents/skills/<id>` 与实例旧目录同时存在独立副本：
                // - 记录独立副本摘要供「从实例导入」发现内容差异；
                // - Codex 只要源目录或旧副本任意一份未禁用即实际生效；Antigravity 顶层 `exclude` 统一屏蔽两处。
                let effective_enabled = if target.backend == "codex" {
                    existing.enabled || local_enabled
                } else {
                    local_enabled
                };
                existing.enabled = effective_enabled;
                existing.override_disabled = !effective_enabled;
                existing.has_local_copy = true;
                existing.points_to_canonical = false;
                existing.is_link = is_link;
                existing.link_target = link_target;
                existing.content_hash = content_hash;
                existing.file_count = file_count;
                existing.total_bytes = total_bytes;
                continue;
            }

            let has_local_copy = !(is_link && points_to_canonical);
            entries.insert(
                sid,
                NativeSkillEntry {
                    enabled: local_enabled,
                    name: display_name,
                    description: desc,
                    content_hash,
                    file_count,
                    total_bytes,
                    override_disabled: !local_enabled,
                    is_link,
                    link_target,
                    points_to_canonical,
                    has_local_copy,
                },
            );
        }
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

/// 单实例 Skill 写入完成后的回执（含最新修订号及顺带产出的该实例完整快照，
/// 供 `toggle` / `toggleBatch` 在读缓存命中时原地增量更新，避免为单个实例启停重扫全部 WSL 实例）。
pub(crate) struct WrittenInstanceSnapshot {
    pub revision: String,
    pub snapshot: Option<NativeSkillsSnapshot>,
}

/// 为目标实例启用或关闭指定 Skill（直读 `~/.agents/skills/` 的实例经原生配置文件启停，其余实例经软链接/Junction 启停）。
pub(crate) async fn write_instance_skill(
    target: &SkillTarget,
    id: &str,
    action: SkillSyncAction<'_>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
    canonical_hint: Option<&CanonicalScanHint>,
) -> Result<WrittenInstanceSnapshot, SkillError> {
    validate_skill_id(id)?;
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

    // 与 permissions / instance_settings / mcp 共用同实例作用域配置写锁，串行化该实例本机配置与目录写入且不阻塞其他实例。
    let _guard = permissions::config_write_lock_for(&target.id).await;

    let target_for_scan = target.clone();
    let hint_for_scan = canonical_hint.cloned();
    let (current_rev, _) = tokio::task::spawn_blocking(move || {
        scan_local_instance_with_hint(&target_for_scan, hint_for_scan.as_ref())
    })
    .await
    .unwrap_or_else(|_| Err(SkillError::new(503, "无法读取本机 Skills 目录")))?;
    if current_rev != expected_revision {
        return Err(SkillError::revision_conflict(
            Some(target.id.clone()),
            format!("{} Skills 目录已在外部变化，请重新读取核对", target.label),
        ));
    }

    let state_dir_owned = authorization.controller.state_dir.clone();
    let target_owned = target.clone();
    let hint_owned = canonical_hint.cloned();
    let id_owned = id.to_owned();
    let expected_owned = expected_revision.to_owned();
    enum OwnedAction {
        Link {
            canonical_dir: PathBuf,
            skill_name: String,
            converge_local_copy: bool,
        },
        Disable {
            canonical_dir: Option<PathBuf>,
            skill_name: Option<String>,
            write_disable_override: bool,
        },
    }
    let owned_action = match action {
        SkillSyncAction::Link {
            canonical_dir,
            skill_name,
            converge_local_copy,
        } => OwnedAction::Link {
            canonical_dir: canonical_dir.to_path_buf(),
            skill_name: skill_name.to_owned(),
            converge_local_copy,
        },
        SkillSyncAction::Disable {
            canonical_dir,
            skill_name,
            write_disable_override,
        } => OwnedAction::Disable {
            canonical_dir: canonical_dir.map(Path::to_path_buf),
            skill_name: skill_name.map(ToOwned::to_owned),
            write_disable_override,
        },
    };

    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    let committed = permit.commit(
        move || -> anyhow::Result<Result<WrittenInstanceSnapshot, SkillError>> {
            let (recheck_rev, _) =
                match scan_local_instance_with_hint(&target_owned, hint_owned.as_ref()) {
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
                    converge_local_copy,
                } => {
                    if target_owned.reads_agents_skills {
                        // 直读 `~/.agents/skills/` 的实例（本机 Codex / 本机 Antigravity）无需创建冗余 Junction：
                        // 清理对应禁用项（本机 Antigravity 同步对账外部 NTFS Junction 托管 `entries`），
                        // 移除指向源目录的旧冗余链接，仅在导入/编辑收敛时清理旧实体副本。
                        if let Err(err) = clear_local_stale_override(
                            &state_dir_owned,
                            &target_owned,
                            &id_owned,
                            &skill_name,
                            Some(&canonical_dir),
                            false,
                        ) {
                            return Ok(Err(err));
                        }
                        if let Err(err) = cleanup_redundant_local_entry(
                            &target_owned.local_skills_dir,
                            &id_owned,
                            &canonical_dir,
                            converge_local_copy,
                        ) {
                            return Ok(Err(err));
                        }
                    } else {
                        if let Err(err) = ensure_instance_link(
                            &target_owned.local_skills_dir,
                            &id_owned,
                            &canonical_dir,
                        ) {
                            return Ok(Err(err));
                        }
                        if let Err(err) = clear_local_stale_override(
                            &state_dir_owned,
                            &target_owned,
                            &id_owned,
                            &skill_name,
                            Some(&canonical_dir),
                            false,
                        ) {
                            return Ok(Err(err));
                        }
                    }
                }
                OwnedAction::Disable {
                    canonical_dir,
                    skill_name,
                    write_disable_override,
                } => {
                    let effective_canonical = canonical_dir.clone().or_else(|| {
                        target_owned
                            .canonical_agents_skills_dir
                            .as_ref()
                            .map(|root| root.join(&id_owned))
                    });
                    let skill_name_str = skill_name.as_deref().unwrap_or(&id_owned);

                    if target_owned.reads_agents_skills {
                        if write_disable_override {
                            // 关闭开关：优先移除指向源目录的冗余旧 Junction，但绝不误删用户独立实体副本；
                            // Codex 同时对源目录与独立副本写入 `enabled = false`，Antigravity 写入 `skills.json` 顶层 `exclude`。
                            let local_entry = target_owned.local_skills_dir.join(&id_owned);
                            let local_has_copy = match fs::symlink_metadata(&local_entry) {
                                Ok(_) => {
                                    let points_canonical = effective_canonical
                                        .as_deref()
                                        .is_some_and(|c| link_points_to(&local_entry, c));
                                    if points_canonical {
                                        if let Err(err) = remove_instance_entry(
                                            &target_owned.local_skills_dir,
                                            &id_owned,
                                        ) {
                                            return Ok(Err(err));
                                        }
                                        false
                                    } else {
                                        true
                                    }
                                }
                                Err(_) => false,
                            };
                            match target_owned.backend.as_str() {
                                "codex" => {
                                    let mut disable_paths = Vec::new();
                                    if let Some(dir) = effective_canonical.as_deref() {
                                        disable_paths.push(
                                            dir.join("SKILL.md").to_string_lossy().into_owned(),
                                        );
                                        if is_link_or_reparse(dir)
                                            && let Ok(real) = fs::canonicalize(dir)
                                            && normalize_slash(&real.to_string_lossy())
                                                != normalize_slash(&dir.to_string_lossy())
                                        {
                                            disable_paths.push(
                                                real.join("SKILL.md")
                                                    .to_string_lossy()
                                                    .into_owned(),
                                            );
                                        }
                                    }
                                    let mut names: Vec<String> = vec![id_owned.clone()];
                                    if !skill_name_str.is_empty() && skill_name_str != id_owned {
                                        names.push(skill_name_str.to_owned());
                                    }
                                    if local_has_copy {
                                        disable_paths.push(
                                            local_entry
                                                .join("SKILL.md")
                                                .to_string_lossy()
                                                .into_owned(),
                                        );
                                        if is_link_or_reparse(&local_entry)
                                            && let Ok(real) = fs::canonicalize(&local_entry)
                                            && normalize_slash(&real.to_string_lossy())
                                                != normalize_slash(&local_entry.to_string_lossy())
                                        {
                                            disable_paths.push(
                                                real.join("SKILL.md")
                                                    .to_string_lossy()
                                                    .into_owned(),
                                            );
                                        }
                                        if let Ok((_, summary)) =
                                            summarize_dir_allow_root_link(&local_entry)
                                            && !summary.parsed_name.is_empty()
                                            && !names.contains(&summary.parsed_name)
                                        {
                                            names.push(summary.parsed_name);
                                        }
                                    }
                                    let name_refs: Vec<&str> =
                                        names.iter().map(String::as_str).collect();
                                    if let Err(err) = write_local_codex_disabled_overrides(
                                        &target_owned,
                                        &disable_paths,
                                        &name_refs,
                                    ) {
                                        return Ok(Err(err));
                                    }
                                }
                                "antigravity" => {
                                    if let Err(err) = write_local_antigravity_excluded(
                                        &state_dir_owned,
                                        &target_owned,
                                        &id_owned,
                                    ) {
                                        return Ok(Err(err));
                                    }
                                }
                                _ => {}
                            }
                        } else {
                            // 全局删除 Skill：清理实例残留链接/副本及配置文件中的禁用/排除项与外部 Junction 托管条目。
                            if let Err(err) =
                                remove_instance_entry(&target_owned.local_skills_dir, &id_owned)
                            {
                                return Ok(Err(err));
                            }
                            if let Err(err) = clear_local_stale_override(
                                &state_dir_owned,
                                &target_owned,
                                &id_owned,
                                skill_name_str,
                                effective_canonical.as_deref(),
                                true,
                            ) {
                                return Ok(Err(err));
                            }
                        }
                    } else if let Err(err) =
                        remove_instance_entry(&target_owned.local_skills_dir, &id_owned)
                    {
                        return Ok(Err(err));
                    }
                }
            }
            let written = match scan_local_instance_with_hint(&target_owned, hint_owned.as_ref()) {
                Ok((new_rev, entries)) => WrittenInstanceSnapshot {
                    revision: new_rev.clone(),
                    snapshot: Some(NativeSkillsSnapshot {
                        reads_agents_skills: target_owned.reads_agents_skills,
                        target: target_owned,
                        available: true,
                        error: None,
                        revision: new_rev,
                        entries,
                    }),
                },
                Err(_) => WrittenInstanceSnapshot {
                    revision: String::new(),
                    snapshot: None,
                },
            };
            Ok(Ok(written))
        },
    );
    match committed {
        Ok(inner) => inner,
        Err(err) => Err(super::super::authorization_error(err).into()),
    }
}

/// 清理直读型实例旧目录下的冗余链接；仅当 `remove_local_copy == true`（导入/编辑收敛）时移除独立实体副本。
fn cleanup_redundant_local_entry(
    parent_dir: &Path,
    id: &str,
    canonical_skill_dir: &Path,
    remove_local_copy: bool,
) -> Result<(), SkillError> {
    let entry = parent_dir.join(id);
    if fs::symlink_metadata(&entry).is_err() {
        return Ok(());
    }
    if link_points_to(&entry, canonical_skill_dir) || remove_local_copy {
        remove_instance_entry(parent_dir, id)?;
    }
    Ok(())
}

fn save_config_file(path: &Path, updated: &str, rev: &str) -> Result<(), SkillError> {
    permissions::save_file(path, updated, rev)
        .map_err(|err| SkillError::from(super::super::authorization_error(err)))
}

fn write_local_codex_disabled_overrides(
    target: &SkillTarget,
    disable_paths: &[String],
    skill_names: &[&str],
) -> Result<(), SkillError> {
    let Some(cfg_path) = &target.config_file_path else {
        return Ok(());
    };
    let (text, cfg_rev) = permissions::read_file(cfg_path).map_err(SkillError::from)?;
    if let Some(updated) = set_codex_disabled_overrides_toml(&text, disable_paths, skill_names)? {
        save_config_file(cfg_path, &updated, &cfg_rev)?;
    }
    Ok(())
}

fn write_local_antigravity_excluded(
    state_dir: &Path,
    target: &SkillTarget,
    id: &str,
) -> Result<(), SkillError> {
    let Some(cfg_path) = &target.config_file_path else {
        return Ok(());
    };
    // OPT-015：关闭本机 Antigravity Skill 时原子写入顶层 `exclude: [id]` 并移出外部 Junction 托管 `entries`，
    // 即使 `<id>` 与目标实体目录名 `<folder_name>` 不一致也能立即停用且不误伤同父目录其他技能。
    let _ = sync_local_antigravity_skills_sync(
        state_dir,
        cfg_path,
        target.canonical_agents_skills_dir.as_deref(),
        None,
        AntigravityExcludeOp::Exclude(id),
    )?;
    Ok(())
}

fn clear_local_stale_override(
    state_dir: &Path,
    target: &SkillTarget,
    id: &str,
    skill_name: &str,
    canonical_skill_dir: Option<&Path>,
    deleting_skill: bool,
) -> Result<(), SkillError> {
    let Some(cfg_path) = &target.config_file_path else {
        return Ok(());
    };
    if target.backend == "antigravity" {
        // OPT-015：启用或全局删除本机 Antigravity Skill 时原子清除顶层 `exclude` 并对账外部 Junction 托管 `entries`；
        // 全局删除阶段（`deleting_skill == true`）在移除源目录前即收回托管记录，杜绝残留幽灵条目。
        let op = if deleting_skill {
            AntigravityExcludeOp::Delete(id)
        } else {
            AntigravityExcludeOp::Clear(id)
        };
        let _ = sync_local_antigravity_skills_sync(
            state_dir,
            cfg_path,
            target.canonical_agents_skills_dir.as_deref(),
            None,
            op,
        )?;
        return Ok(());
    }
    let (text, cfg_rev) = permissions::read_file(cfg_path).map_err(SkillError::from)?;
    match target.backend.as_str() {
        "codex" => {
            let skill_dir = target.local_skills_dir.join(id);
            let mut paths = Vec::new();
            collect_skill_path_candidates(&skill_dir, None, &mut paths);
            if let Some(canonical) = canonical_skill_dir {
                collect_skill_path_candidates(canonical, None, &mut paths);
            }
            let mut names: Vec<String> = vec![id.to_owned()];
            if !skill_name.is_empty() && skill_name != id {
                names.push(skill_name.to_owned());
            }
            if let Ok((_, summary)) = summarize_dir_allow_root_link(&skill_dir)
                && !summary.parsed_name.is_empty()
                && !names.contains(&summary.parsed_name)
            {
                names.push(summary.parsed_name);
            }
            let name_refs: Vec<&str> = names.iter().map(String::as_str).collect();
            if let Some(updated) = clear_codex_disabled_override_toml(&text, &paths, &name_refs)? {
                save_config_file(cfg_path, &updated, &cfg_rev)?;
            }
        }
        "claude" => {
            let mut keys = vec![id];
            if !skill_name.is_empty() && skill_name != id {
                keys.push(skill_name);
            }
            if let Some(updated) = clear_claude_disabled_override_json(&text, &keys)? {
                save_config_file(cfg_path, &updated, &cfg_rev)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/* ============================================================================
WSL 单一 Python 传输层（覆盖 WSL Claude 与 WSL Antigravity）
============================================================================ */

/// Windows `CreateProcessW` 命令行存在 32,767 字符上限，而 `wsl_skill_store.py` 体积已超过该阈值：
/// 复用 `crate::wsl_python::CachedScript` 经极短 `-c` 引导与 `stdin` 首行 Base64 执行，
/// 后续字节仍由脚本 `main()` 原样作为 JSON 请求体读取，既彻底规避 WinError 206，
/// 又保证写操作的整包 `guarded_write` 授权原子性。
static WSL_SKILL_STORE_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new("wsl_skill_store.py", include_str!("wsl_skill_store.py"));

fn spawn_wsl_skill_helper(target: &SkillTarget) -> Result<tokio::process::Child, SkillError> {
    if !preferences::valid_distribution_name(&target.distribution)
        || target.user.is_empty()
        || target.user.contains('\0')
    {
        return Err(SkillError::new(400, "WSL 实例环境信息无效"));
    }
    let mut command =
        crate::wsl_python::build_wsl_python_command(&crate::wsl_python::WslPythonCommandOptions {
            distribution: &target.distribution,
            user: &target.user,
            cd: None,
            login_shell: false,
            python_args: &["-u"],
            script_label: WSL_SKILL_STORE_SCRIPT.label(),
            capture_stderr: false,
        });
    command.spawn().map_err(|_| {
        SkillError::new(
            503,
            format!(
                "WSL 发行版 {} 不可访问或未安装 python3",
                target.distribution
            ),
        )
    })
}

fn target_canonical_wsl_root(target: &SkillTarget) -> Option<String> {
    target
        .canonical_agents_skills_dir
        .as_deref()
        .and_then(windows_path_to_wsl)
}

fn parse_wsl_scan_entries(response: &Value) -> (String, BTreeMap<String, NativeSkillEntry>, bool) {
    let revision = response["revision"].as_str().unwrap_or_default().to_owned();
    let reads_agents_skills = response["readsAgentsSkills"].as_bool().unwrap_or(false);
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
            let is_link = obj.get("isLink").and_then(Value::as_bool).unwrap_or(false);
            let points_to_canonical = obj
                .get("pointsToCanonical")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let has_local_copy = obj
                .get("hasLocalCopy")
                .and_then(Value::as_bool)
                .unwrap_or(!(is_link && points_to_canonical));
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
                    is_link,
                    link_target: obj
                        .get("linkTarget")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    points_to_canonical,
                    has_local_copy,
                },
            );
        }
    }
    (revision, entries, reads_agents_skills)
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
                        reads_agents_skills: target.reads_agents_skills,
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

    let child = match spawn_wsl_skill_helper(first) {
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
    let payload =
        WSL_SKILL_STORE_SCRIPT.encode_payload(&serde_json::to_vec(&req).unwrap_or_default());
    let output = match crate::wsl_python::run_child_with_stdin(
        child,
        payload,
        WSL_READ_TIMEOUT,
        WSL_MAX_SCAN_STDOUT_BYTES,
        0,
    )
    .await
    {
        Ok(out) => out,
        Err(crate::wsl_python::RunError::Timeout(_)) => {
            return fail_all(SkillError::new(
                504,
                format!("读取 WSL 发行版 {distribution} Skills 目录超时"),
            ));
        }
        Err(crate::wsl_python::RunError::StdoutLimitExceeded { .. }) => {
            return fail_all(SkillError::new(
                503,
                format!("WSL 发行版 {distribution} 未运行或无法访问 Skills 目录"),
            ));
        }
        Err(crate::wsl_python::RunError::Io(_)) => {
            return fail_all(SkillError::new(
                503,
                format!("无法读取 WSL 发行版 {distribution} Skills 目录"),
            ));
        }
    };
    if !output.status.success() {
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
            let default_reads_agents = target.reads_agents_skills;
            let (reads_agents, mapped) = match entry_result {
                Ok((rev, entries, reads_agents)) => (reads_agents, Ok((rev, entries))),
                Err(err) => (default_reads_agents, Err(err)),
            };
            (idx, snapshot_from_result(target, mapped, reads_agents))
        })
        .collect()
}

async fn export_wsl_skill(target: &SkillTarget, id: &str) -> Result<SkillBundle, SkillError> {
    let child = spawn_wsl_skill_helper(target)?;
    let mut req = json!({
        "op": "export",
        "target": target.backend,
        "skillId": id,
        "canonicalWslRoot": target_canonical_wsl_root(target).unwrap_or_default(),
    });
    if target.backend == "claude" {
        req["claudeConfigDir"] = json!(target.claude_config_dir_override.as_deref().unwrap_or(""));
    }
    let payload =
        WSL_SKILL_STORE_SCRIPT.encode_payload(&serde_json::to_vec(&req).unwrap_or_default());
    let output = match crate::wsl_python::run_child_with_stdin(
        child,
        payload,
        WSL_WRITE_TIMEOUT,
        WSL_MAX_EXPORT_STDOUT_BYTES,
        0,
    )
    .await
    {
        Ok(out) => out,
        Err(crate::wsl_python::RunError::Timeout(_)) => {
            return Err(SkillError::new(
                504,
                format!("从 WSL {} 导出 Skill 超时", target.distribution),
            ));
        }
        Err(crate::wsl_python::RunError::StdoutLimitExceeded { .. }) => {
            return Err(SkillError::new(
                503,
                format!("WSL {} 导出 Skill 失败或超出大小上限", target.distribution),
            ));
        }
        Err(crate::wsl_python::RunError::Io(_)) => {
            return Err(SkillError::new(
                503,
                format!("无法从 WSL {} 导出 Skill", target.distribution),
            ));
        }
    };
    if !output.status.success() {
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
            response["message"]
                .as_str()
                .unwrap_or("导出 WSL Skill 失败"),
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
) -> Result<WrittenInstanceSnapshot, SkillError> {
    let canonical_wsl_root = target_canonical_wsl_root(target)
        .ok_or_else(|| SkillError::new(500, "无法将宿主机 ~/.agents/skills 转换为 WSL 挂载路径"))?;

    let mut req = match action {
        SkillSyncAction::Link {
            canonical_dir,
            skill_name,
            converge_local_copy,
        } => {
            let target_wsl = windows_path_to_wsl(canonical_dir)
                .ok_or_else(|| SkillError::new(500, "无法将源 Skill 路径转换为 WSL /mnt 路径"))?;
            json!({
                "op": "link",
                "target": target.backend,
                "expectedRevision": expected_revision,
                "skillId": id,
                "targetPath": target_wsl,
                "canonicalWslRoot": canonical_wsl_root,
                "skillName": skill_name,
                "convergeLocalCopy": converge_local_copy,
            })
        }
        SkillSyncAction::Disable {
            write_disable_override,
            ..
        } => json!({
            "op": "remove",
            "target": target.backend,
            "expectedRevision": expected_revision,
            "skillId": id,
            "canonicalWslRoot": canonical_wsl_root,
            "writeDisableOverride": write_disable_override,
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

    let bytes =
        WSL_SKILL_STORE_SCRIPT.encode_payload(&serde_json::to_vec(&req).unwrap_or_default());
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
    if !output.status.success() || output.stdout.len() > WSL_MAX_SCAN_STDOUT_BYTES {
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
    let revision = response["revision"].as_str().unwrap_or_default().to_owned();
    let snapshot = response.get("skills").and_then(Value::as_object).map(|_| {
        let (parsed_rev, entries, reads_agents_skills) = parse_wsl_scan_entries(&response);
        NativeSkillsSnapshot {
            target: target.clone(),
            available: true,
            error: None,
            revision: if parsed_rev.is_empty() {
                revision.clone()
            } else {
                parsed_rev
            },
            reads_agents_skills,
            entries,
        }
    });
    Ok(WrittenInstanceSnapshot { revision, snapshot })
}
