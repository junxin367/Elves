//! 本机与 WSL 实例用户级 Skills 目录的统一传输层。
//!
//! - 本机 Codex：读写 `<codex_home>/skills/<id>/`，启用时自动清理 `config.toml` `[[skills.config]]` 中的残留禁用项；
//! - 本机 Claude：读写 `<claude_home>/skills/<id>/`，启用时自动移除 `settings.json` 中残留 `skillOverrides[name]="off"`（不写显式 `"on"`）；
//! - 本机 Antigravity：读写 `<gemini_root>/config/skills/<id>/`（严格实体目录复制，绝不创建符号链接/重解析点）；
//! - WSL Claude 与 WSL Antigravity：共用单一嵌入式 `wsl_skill_store.py`，经 `hidden_tokio_command("wsl.exe")`
//!   在目标 WSL 用户内扫描、导出与原子同步，保留 Linux 权限与用户归属。
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use base64::Engine as _;
use futures_util::future::join_all;
use serde_json::{Value, json};

use super::frontmatter::parse_skill_frontmatter;
use super::model::{
    NativeSkillEntry, NativeSkillsSnapshot, SkillBundle, SkillError, SkillTarget,
    compute_bundle_hash, compute_dir_revision, sha256_hex, validate_bundle, validate_skill_id,
};
use super::registry::{read_dir_bundle, remove_dir_safe, write_dir_bundle_atomic};
use crate::{HarnessAuthorization, permissions, preferences};

const WSL_READ_TIMEOUT: Duration = Duration::from_secs(12);
const WSL_WRITE_TIMEOUT: Duration = Duration::from_secs(20);
const WSL_MAX_SCAN_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const WSL_MAX_EXPORT_STDOUT_BYTES: usize = 16 * 1024 * 1024;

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
    let normalized = path
        .trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    if let Some(rest) = normalized.strip_prefix("//?/unc/") {
        format!("//{rest}")
    } else if let Some(rest) = normalized.strip_prefix("//?/") {
        rest.to_owned()
    } else {
        normalized
    }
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

        let (display, local_skills_dir, config_file_path, claude_override) =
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
                    (display, root.join("skills"), Some(root.join("config.toml")), None)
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
                    )
                }
                "antigravity" => {
                    let agy_home = env.antigravity_home();
                    if agy_home.is_empty() {
                        continue;
                    }
                    let root = PathBuf::from(&agy_home);
                    let display = format!(
                        "{}/config/skills",
                        agy_home.trim_end_matches(['/', '\\'])
                    );
                    (display, root.join("config").join("skills"), None, None)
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

/// 并发扫描全部已接入实例的用户级 Skills 目录快照；单个实例离线或异常不阻断其余列。
pub(crate) async fn read_all_snapshots(targets: &[SkillTarget]) -> Vec<NativeSkillsSnapshot> {
    join_all(targets.iter().map(read_instance_snapshot)).await
}

pub(crate) async fn read_instance_snapshot(target: &SkillTarget) -> NativeSkillsSnapshot {
    let result = if use_wsl_subprocess(target) {
        read_wsl_instance(target).await
    } else {
        let target_clone = target.clone();
        tokio::task::spawn_blocking(move || scan_local_instance(&target_clone))
            .await
            .unwrap_or_else(|_| Err(SkillError::new(503, "读取本机 Skills 目录失败")))
    };
    match result {
        Ok((revision, entries)) => NativeSkillsSnapshot {
            target: target.clone(),
            available: true,
            error: None,
            revision,
            entries,
        },
        Err(error) => NativeSkillsSnapshot {
            target: target.clone(),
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
                let matches = arr.get(idx).and_then(|v| v.as_inline_table()).is_some_and(|tbl| {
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
   本机 Skills 目录扫描、导出与原子同步
   ============================================================================ */

pub(crate) fn scan_local_instance(
    target: &SkillTarget,
) -> Result<(String, BTreeMap<String, NativeSkillEntry>), SkillError> {
    let (codex_disabled, claude_overrides, cfg_tag) = match (target.backend.as_str(), &target.config_file_path) {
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
            if crate::claude::local::is_reparse_or_symlink(&target.local_skills_dir) || !meta.is_dir() {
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
        let Ok(bundle) = read_dir_bundle(&dir_path) else {
            continue;
        };
        let Ok(md_text) = bundle.skill_md_text() else {
            continue;
        };
        let (parsed_name, desc) = parse_skill_frontmatter(&md_text);
        let display_name = if parsed_name.is_empty() {
            sid.clone()
        } else {
            parsed_name
        };
        let content_hash = compute_bundle_hash(&bundle.files);
        let override_disabled = match target.backend.as_str() {
            "codex" => {
                let skill_md_path = normalize_slash(&dir_path.join("SKILL.md").to_string_lossy());
                let skill_dir_norm = normalize_slash(&dir_path.to_string_lossy());
                codex_disabled.contains(&skill_md_path) || codex_disabled.contains(&skill_dir_norm)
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
                file_count: bundle.files.len(),
                total_bytes: bundle.total_bytes(),
                override_disabled,
            },
        );
    }

    let rev = compute_dir_revision(&entries, &cfg_tag);
    Ok((rev, entries))
}

/// 从指定实例导出完整多文件 Skill 包（用于「从实例导入」吸收到 Elves 统一仓库）。
pub(crate) async fn export_instance_skill(
    target: &SkillTarget,
    id: &str,
) -> Result<SkillBundle, SkillError> {
    validate_skill_id(id)?;
    if use_wsl_subprocess(target) {
        return export_wsl_skill(target, id).await;
    }
    let dir = target.local_skills_dir.join(id);
    tokio::task::spawn_blocking(move || read_dir_bundle(&dir))
        .await
        .unwrap_or_else(|_| Err(SkillError::new(503, "导出本机 Skill 目录失败")))
}

/// 将单条 Skill 同步写入或移除目标实例用户目录（`Some(bundle)` 启用/更新，`None` 取消勾选移除）。
pub(crate) async fn write_instance_skill(
    target: &SkillTarget,
    id: &str,
    bundle: Option<&SkillBundle>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
) -> Result<String, SkillError> {
    validate_skill_id(id)?;
    if let Some(b) = bundle {
        validate_bundle(b)?;
    }
    if use_wsl_subprocess(target) {
        return write_wsl_skill(target, id, bundle, expected_revision, authorization).await;
    }

    // 与 permissions / instance_settings 共用 CONFIG_WRITE 锁，串行化本机配置与目录写入。
    let _guard = permissions::CONFIG_WRITE
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;

    let target_for_scan = target.clone();
    let (current_rev, _) = tokio::task::spawn_blocking(move || scan_local_instance(&target_for_scan))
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
    let bundle_owned = bundle.cloned();
    let expected_owned = expected_revision.to_owned();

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
                format!("{} Skills 目录在保存期间被修改，请重新读取核对", target_owned.label),
            )));
        }
        match bundle_owned {
            Some(ref b) => {
                let prev_local_bundle =
                    read_dir_bundle(&target_owned.local_skills_dir.join(&id_owned)).ok();
                if let Err(err) = write_dir_bundle_atomic(&target_owned.local_skills_dir, &id_owned, b) {
                    return Ok(Err(err));
                }
                if let Err(err) = clear_local_stale_override(&target_owned, &id_owned, b) {
                    if let Some(old) = prev_local_bundle {
                        let _ = write_dir_bundle_atomic(
                            &target_owned.local_skills_dir,
                            &id_owned,
                            &old,
                        );
                    } else {
                        let _ = remove_dir_safe(&target_owned.local_skills_dir, &id_owned);
                    }
                    return Ok(Err(err));
                }
            }
            None => {
                if let Err(err) = remove_dir_safe(&target_owned.local_skills_dir, &id_owned) {
                    return Ok(Err(err));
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

fn clear_local_stale_override(
    target: &SkillTarget,
    id: &str,
    bundle: &SkillBundle,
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
            let paths = vec![
                skill_dir.join("SKILL.md").to_string_lossy().into_owned(),
                skill_dir.to_string_lossy().into_owned(),
            ];
            if let Some(updated) = clear_codex_disabled_override_toml(&text, &paths)? {
                permissions::save_file(cfg_path, &updated, &cfg_rev)
                    .map_err(|_| SkillError::new(503, "同步清理 Codex config.toml 禁用项失败"))?;
            }
        }
        "claude" => {
            let parsed_name = bundle
                .skill_md_text()
                .ok()
                .map(|t| parse_skill_frontmatter(&t).0)
                .unwrap_or_default();
            let mut keys = vec![id];
            if !parsed_name.is_empty() && parsed_name != id {
                keys.push(parsed_name.as_str());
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

async fn read_wsl_instance(
    target: &SkillTarget,
) -> Result<(String, BTreeMap<String, NativeSkillEntry>), SkillError> {
    let mut child = spawn_wsl_skill_helper(target)?;
    let mut req = json!({
        "op": "scan",
        "target": target.backend,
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
    let output = tokio::time::timeout(WSL_READ_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| {
            SkillError::new(
                504,
                format!("读取 WSL 发行版 {} Skills 目录超时", target.distribution),
            )
        })?
        .map_err(|_| {
            SkillError::new(
                503,
                format!("无法读取 WSL 发行版 {} Skills 目录", target.distribution),
            )
        })?;
    if !output.status.success() || output.stdout.len() > WSL_MAX_SCAN_STDOUT_BYTES {
        return Err(SkillError::new(
            503,
            format!("WSL 发行版 {} 未运行或无法访问 Skills 目录", target.distribution),
        ));
    }
    let response: Value = serde_json::from_slice(&output.stdout).map_err(|_| {
        SkillError::new(
            503,
            format!("WSL 发行版 {} 返回的 Skills 扫描响应无效", target.distribution),
        )
    })?;
    if response["ok"] != true {
        let code = response["code"].as_u64().unwrap_or(503) as u16;
        return Err(SkillError::new(
            code,
            response["message"]
                .as_str()
                .unwrap_or("无法读取 WSL Skills 目录"),
        ));
    }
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
                },
            );
        }
    }
    Ok((revision, entries))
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
    bundle: Option<&SkillBundle>,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
) -> Result<String, SkillError> {
    let mut child = spawn_wsl_skill_helper(target)?;
    let input = child
        .stdin
        .take()
        .ok_or_else(|| SkillError::new(503, "WSL Skills 写入通道不可用"))?;
    let (writer, _) = crate::service_transport::spawn_writer(input, WSL_WRITE_TIMEOUT);

    let mut req = match bundle {
        Some(b) => {
            let mut files_b64 = serde_json::Map::new();
            for (rel, raw) in &b.files {
                files_b64.insert(
                    rel.clone(),
                    json!(base64::engine::general_purpose::STANDARD.encode(raw)),
                );
            }
            json!({
                "op": "sync",
                "target": target.backend,
                "expectedRevision": expected_revision,
                "skillId": id,
                "files": Value::Object(files_b64),
            })
        }
        None => json!({
            "op": "remove",
            "target": target.backend,
            "expectedRevision": expected_revision,
            "skillId": id,
        }),
    };
    if target.backend == "claude" {
        req["claudeConfigDir"] = json!(target.claude_config_dir_override.as_deref().unwrap_or(""));
    }

    let bytes = serde_json::to_vec(&req).unwrap_or_default();
    let unknown = || {
        SkillError::outcome_unknown(format!(
            "无法确认 {} 的 Skill 同步结果，请重新读取核对",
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
            .unwrap_or("WSL Skill 同步失败，请重新读取核对");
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
