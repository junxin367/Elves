//! Windows 本机 Antigravity（`antigravity:local`）外部 NTFS Directory Junction 技能桥接与幂等对账（OPT-015）。
//!
//! 需求与架构边界（AGY-015 / OPT-015）：
//! - 上游 `agy.exe`（Go 1.23+ 默认 `winsymlink=1`）对 Windows NTFS Directory Junction 返回 `ModeIrregular` 并静默跳过，
//!   但严禁注入高风险 `GODEBUG=winsymlink=0`（Go 移除旧开关会直接导致子进程启动崩溃）；
//! - 仅作用于 Windows 本机 `antigravity:local` 下 `~/.agents/skills/` 中的外部 NTFS Directory Junction
//!   （`IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003`），放过普通实体目录、标准符号链接与 WSL 实例；
//! - 不污染 `~/.gemini/config/skills.json` 官方 Schema：只写标准 `entries`（`{"path", "include_only"}`）与顶层 `exclude`，
//!   完整保留 `inherits`、用户手工 `entries`、未知键及原换行/BOM 风格；
//! - 独立托管清单保存在 `<state_dir>/antigravity-junction-skills.json`，严格隔离 Elves 托管与用户手工条目所有权；
//! - 宿主启动与指纹计算前调用幂等快速对账：无差异零写盘、出错仅记诊断日志并放行，绝不阻塞会话启动；
//! - 只读查询与远程只读访问严格只读，绝不偷偷写盘。
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::link::{is_link_or_reparse, strip_windows_prefix};
use super::model::{SkillError, SkillTarget, validate_skill_id};
use super::transport::{antigravity_exclude_key, format_json_preserving_original_style};
use crate::permissions;

/// 独立托管清单文件名（位于 Elves 状态目录 `<state_dir>/antigravity-junction-skills.json`）。
pub(crate) const ANTIGRAVITY_JUNCTION_MANIFEST_FILE: &str = "antigravity-junction-skills.json";

const MANIFEST_VERSION: u32 = 1;
const MAX_MANIFEST_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedJunctionRecord {
    pub parent_path: String,
    pub folder_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedJunctionManifest {
    #[serde(default = "default_manifest_version")]
    pub version: u32,
    #[serde(default)]
    pub skills: BTreeMap<String, ManagedJunctionRecord>,
}

fn default_manifest_version() -> u32 {
    MANIFEST_VERSION
}

impl Default for ManagedJunctionManifest {
    fn default() -> Self {
        Self {
            version: MANIFEST_VERSION,
            skills: BTreeMap::new(),
        }
    }
}

/// 单次本机 `antigravity:local` `skills.json` 同步中对顶层 `exclude` 与删除态的操作意图。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AntigravityExcludeOp<'a> {
    /// 不改动顶层 `exclude`（宿主启动/会话准备前的幂等对账）。
    Keep,
    /// 写入顶层 `exclude`（关闭开关 / 新建未勾选），同步将该 Skill 移出托管 `entries` 与清单。
    Exclude(&'a str),
    /// 清除顶层 `exclude`（启用开关 / 导入或更新收敛），同步将有效外部 Junction 纳入托管。
    Clear(&'a str),
    /// 全局删除前清理：清除残留顶层 `exclude`，并立即将该 `skill_id` 视为已移除以收回托管 `entries` 与清单。
    Delete(&'a str),
}

/// 纯函数对账计划输出：`None` 表示对应文件零变更，严禁写盘。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AntigravitySkillsReconcileOutcome {
    pub updated_skills_json: Option<String>,
    pub updated_manifest: Option<ManagedJunctionManifest>,
    pub added_skills: Vec<String>,
    pub removed_skills: Vec<String>,
    pub updated_skills: Vec<String>,
}

pub(crate) fn manifest_path(state_dir: &Path) -> PathBuf {
    state_dir.join(ANTIGRAVITY_JUNCTION_MANIFEST_FILE)
}

fn windows_folder_key(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

fn sort_names_stable(names: &mut Vec<String>) {
    names.sort_by(|a, b| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| a.cmp(b))
    });
}

/// 根据 `~/.agents/skills` 或 `~/.gemini/config/skills.json` 推导用户主目录，供展开手工 `entries` 中的 `~/` 前缀。
pub(crate) fn derive_home_dir(
    canonical_root: Option<&Path>,
    skills_json_path: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(canonical) = canonical_root
        && canonical
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("skills"))
        && let Some(agents_dir) = canonical.parent()
        && agents_dir
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case(".agents"))
        && let Some(home) = agents_dir.parent()
    {
        return Some(home.to_path_buf());
    }
    if let Some(cfg) = skills_json_path
        && let Some(config_dir) = cfg.parent()
        && config_dir
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("config"))
        && let Some(gemini_dir) = config_dir.parent()
        && let Some(home) = gemini_dir.parent()
    {
        return Some(home.to_path_buf());
    }
    None
}

/// 跨平台纯字符串词法规范化 Windows 路径键：
/// - 去除 `\\?\` / `\??\` 前缀并统一为正斜杠、小写；
/// - 按路径段折叠 `.` 与 `..`，严格保护盘符根（如 `c:/`）、UNC 共享根（如 `//server/share`）及根目录边界，
///   与 `link::lexical_normalize_path` 保持一致且避免非 Windows 上将 `\` 交由 `std::path::Path` 解析。
pub(crate) fn fold_windows_path_key(raw: &str) -> String {
    let stripped = strip_windows_prefix(raw).replace('\\', "/");
    let lower = stripped.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return String::new();
    }

    // 1. UNC 共享根路径：`//server/share/...`
    if let Some(after_unc) = lower.strip_prefix("//") {
        let mut parts = after_unc.split('/').filter(|s| !s.is_empty());
        if let (Some(server), Some(share)) = (parts.next(), parts.next()) {
            let prefix = format!("//{server}/{share}");
            let mut stack: Vec<&str> = Vec::new();
            for seg in parts {
                if seg == "." {
                    continue;
                }
                if seg == ".." {
                    stack.pop();
                } else {
                    stack.push(seg);
                }
            }
            return if stack.is_empty() {
                prefix
            } else {
                format!("{prefix}/{}", stack.join("/"))
            };
        }
    }

    let bytes = lower.as_bytes();
    let (prefix, rest, rooted) =
        if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/'
        {
            // 2. Windows 盘符根路径：`c:/...`
            (&lower[..3], &lower[3..], true)
        } else if let Some(after_root) = lower.strip_prefix('/') {
            // 3. 单斜杠根路径：`/...`
            ("/", after_root, true)
        } else {
            // 4. 纯相对路径
            ("", lower.as_str(), false)
        };

    let mut stack: Vec<&str> = Vec::new();
    for seg in rest.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&top) = stack.last()
                && top != ".."
            {
                stack.pop();
            } else if !rooted {
                stack.push("..");
            }
        } else {
            stack.push(seg);
        }
    }

    if prefix.is_empty() {
        stack.join("/")
    } else if stack.is_empty() {
        prefix.to_owned()
    } else {
        format!("{prefix}{}", stack.join("/"))
    }
}

/// 将 `skills.json` 中 `entries[].path` 展开 `~`、折叠 `.`/`..` 并规范化为大小写不敏感的统一正斜杠比对键。
pub(crate) fn expand_entry_path_key(raw_path: &str, home_dir: Option<&Path>) -> String {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(home) = home_dir {
        let home_str = strip_windows_prefix(&home.to_string_lossy());
        let home_clean = home_str.trim_end_matches(['\\', '/']);
        if trimmed == "~" {
            return fold_windows_path_key(home_clean);
        }
        if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix(r"~\"))
        {
            let joined = format!("{home_clean}/{rest}");
            return fold_windows_path_key(&joined);
        }
    }
    fold_windows_path_key(trimmed)
}

/// 识别纯 Elves 托管形态条目：仅包含非空字符串 `path` 与非空字符串数组 `include_only`，无任何其他自定义键。
fn parse_pure_managed_entry_shape(item: &Value) -> Option<(&str, Vec<String>)> {
    let obj = item.as_object()?;
    if obj.len() != 2 {
        return None;
    }
    let path = obj
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let arr = obj.get("include_only").and_then(Value::as_array)?;
    let mut folders = Vec::with_capacity(arr.len());
    for v in arr {
        let s = v.as_str()?.trim();
        if s.is_empty() {
            return None;
        }
        folders.push(s.to_owned());
    }
    Some((path, folders))
}

/// 判断某条用户手工 `entry`（未由 Elves 托管）是否已经覆盖 `(target_parent_key, target_folder_key)`。
fn manual_entry_covers(
    item: &Value,
    target_parent_key: &str,
    target_folder_key: &str,
    home_dir: Option<&Path>,
) -> bool {
    let Some(obj) = item.as_object() else {
        return false;
    };
    let Some(raw_path) = obj
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    if expand_entry_path_key(raw_path, home_dir) != target_parent_key {
        return false;
    }
    if let Some(excl_arr) = obj.get("exclude").and_then(Value::as_array)
        && excl_arr
            .iter()
            .filter_map(Value::as_str)
            .any(|s| windows_folder_key(s) == target_folder_key)
    {
        return false;
    }
    match obj.get("include_only") {
        None | Some(Value::Null) => true,
        Some(Value::Array(arr)) => {
            arr.is_empty()
                || arr
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|s| windows_folder_key(s) == target_folder_key)
        }
        Some(_) => false,
    }
}

fn build_managed_entry_value(path: &str, include_only: &[String]) -> Value {
    let mut obj = Map::new();
    obj.insert("path".into(), Value::String(path.to_owned()));
    obj.insert(
        "include_only".into(),
        Value::Array(
            include_only
                .iter()
                .map(|s| Value::String(s.clone()))
                .collect(),
        ),
    );
    Value::Object(obj)
}

/// OPT-015 核心纯函数：单次原子规划 `~/.gemini/config/skills.json`（可选 `exclude` 变更 + 托管 `entries` 增量合并/清理）
/// 与独立托管清单 `<state_dir>/antigravity-junction-skills.json` 的更新结果。
///
/// 保证：
/// - 只写入官方标准字段 `entries`（`{"path", "include_only"}`）与顶层 `exclude`，绝不添加私有字段；
/// - 完整保留 `inherits`、用户手工 `entries`、顶层未知键、原 CRLF/LF 换行与 UTF-8 BOM；
/// - 无任何差异时返回 `updated_skills_json: None` 与 `updated_manifest: None`（严格零写盘）；
/// - 关闭外部异名联接时同时写入顶层 `exclude: [id]` 并移出托管 `entries` 中的目标目录名，不误伤同父目录其他技能。
pub(crate) fn plan_antigravity_skills_json_update(
    original_skills_json: &str,
    exclude_op: AntigravityExcludeOp<'_>,
    observed_junctions: &BTreeMap<String, ManagedJunctionRecord>,
    prev_manifest: &ManagedJunctionManifest,
    home_dir: Option<&Path>,
    canonical_root: Option<&Path>,
) -> Result<AntigravitySkillsReconcileOutcome, SkillError> {
    match exclude_op {
        AntigravityExcludeOp::Keep => {}
        AntigravityExcludeOp::Exclude(id)
        | AntigravityExcludeOp::Clear(id)
        | AntigravityExcludeOp::Delete(id) => validate_skill_id(id)?,
    }

    let clean = original_skills_json.trim_start_matches('\u{feff}');
    let mut doc: Value = if clean.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(clean).map_err(|_| {
            SkillError::new(
                422,
                "Antigravity skills.json 格式无效，未修改配置文件",
            )
        })?
    };
    let Some(root) = doc.as_object_mut() else {
        return Err(SkillError::new(
            422,
            "Antigravity skills.json 根节点必须为 JSON 对象",
        ));
    };

    // 第一步：按操作意图更新并解析最终生效的顶层 `exclude` 集合。
    let mut exclude_changed = false;
    match exclude_op {
        AntigravityExcludeOp::Keep => {
            if let Some(val) = root.get("exclude")
                && !val.is_null()
                && !val.is_array()
            {
                return Err(SkillError::new(
                    422,
                    "Antigravity skills.json 中的 exclude 字段必须为字符串数组",
                ));
            }
        }
        AntigravityExcludeOp::Exclude(id) => {
            let target_key = antigravity_exclude_key(id);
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
            if !list
                .iter()
                .any(|item| antigravity_exclude_key(item) == target_key)
            {
                list.push(id.to_owned());
                sort_names_stable(&mut list);
                root.insert("exclude".into(), json!(list));
                exclude_changed = true;
            }
        }
        AntigravityExcludeOp::Clear(id) | AntigravityExcludeOp::Delete(id) => {
            if let Some(arr) = root.get_mut("exclude").and_then(Value::as_array_mut) {
                let target_key = antigravity_exclude_key(id);
                let before = arr.len();
                arr.retain(|item| {
                    item.as_str()
                        .is_none_or(|s| antigravity_exclude_key(s) != target_key)
                });
                if arr.len() != before {
                    exclude_changed = true;
                    if arr.is_empty() {
                        root.remove("exclude");
                    }
                }
            }
        }
    }

    let effective_excludes: HashSet<String> = root
        .get("exclude")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(antigravity_exclude_key)
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    // 第二步：校验并提取现有 `entries`（若字段存在但不是数组则拒绝覆盖）。
    let existing_entries: Vec<Value> = match root.get("entries") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => arr.clone(),
        Some(_) => {
            return Err(SkillError::new(
                422,
                "Antigravity skills.json 中的 entries 字段必须为数组",
            ));
        }
    };

    // 按规范化父路径汇总上一轮 Elves 托管清单记录的 `folder_name` 集合，用于精准划分条目所有权。
    let mut prev_managed_by_parent: HashMap<String, HashSet<String>> = HashMap::new();
    for rec in prev_manifest.skills.values() {
        let p_key = fold_windows_path_key(&rec.parent_path);
        let f_key = windows_folder_key(&rec.folder_name);
        if !p_key.is_empty() && !f_key.is_empty() {
            prev_managed_by_parent
                .entry(p_key)
                .or_default()
                .insert(f_key);
        }
    }

    // 标记哪些现有 `entries` 属于 Elves 托管条目，其余一律视为只读用户手工条目。
    let mut managed_entry_parent_by_idx: HashMap<usize, String> = HashMap::new();
    for (idx, item) in existing_entries.iter().enumerate() {
        let Some((raw_path, folders)) = parse_pure_managed_entry_shape(item) else {
            continue;
        };
        let p_key = expand_entry_path_key(raw_path, home_dir);
        if let Some(prev_set) = prev_managed_by_parent.get(&p_key)
            && folders
                .iter()
                .any(|f| prev_set.contains(&windows_folder_key(f)))
        {
            managed_entry_parent_by_idx.insert(idx, p_key);
        }
    }

    let deleting_id_key = match exclude_op {
        AntigravityExcludeOp::Delete(id) => Some(windows_folder_key(id)),
        _ => None,
    };
    let canonical_root_key =
        canonical_root.map(|p| fold_windows_path_key(&p.to_string_lossy()));

    // 第三步：计算目标托管清单 `next_manifest`（仅纳入启用态、非自指且未被用户手工 `entries` 覆盖的外部 Junction）。
    let mut next_manifest = ManagedJunctionManifest::default();
    for (skill_id, rec) in observed_junctions {
        if deleting_id_key
            .as_deref()
            .is_some_and(|del| del == windows_folder_key(skill_id))
        {
            continue;
        }
        if effective_excludes.contains(&antigravity_exclude_key(skill_id)) {
            continue;
        }
        let p_key = fold_windows_path_key(&rec.parent_path);
        let f_key = windows_folder_key(&rec.folder_name);
        if p_key.is_empty() || f_key.is_empty() {
            continue;
        }
        // 目标父目录本身就是 `~/.agents/skills/` 时，官方 `agy` 已原生扫描实体目录，无需写入冗余桥接条目。
        if canonical_root_key.as_deref() == Some(p_key.as_str()) {
            continue;
        }
        let covered_by_manual = existing_entries
            .iter()
            .enumerate()
            .any(|(idx, item)| {
                !managed_entry_parent_by_idx.contains_key(&idx)
                    && manual_entry_covers(item, &p_key, &f_key, home_dir)
            });
        if covered_by_manual {
            continue;
        }
        next_manifest.skills.insert(skill_id.clone(), rec.clone());
    }

    // 按规范化 `parent_path` 归并目标托管目录集合（自然支持同父目录多技能归并及多别名共享同一目标）。
    let mut desired_by_parent: BTreeMap<String, (String, BTreeMap<String, String>)> =
        BTreeMap::new();
    for rec in next_manifest.skills.values() {
        let p_key = fold_windows_path_key(&rec.parent_path);
        let f_key = windows_folder_key(&rec.folder_name);
        let slot = desired_by_parent
            .entry(p_key)
            .or_insert_with(|| (rec.parent_path.clone(), BTreeMap::new()));
        slot.1
            .entry(f_key)
            .or_insert_with(|| rec.folder_name.clone());
    }

    // 第四步：无损重构 `entries`（只增删改 Elves 托管条目，保留所有用户手工条目及顺序）。
    let mut entries_changed = false;
    let mut next_entries: Vec<Value> = Vec::with_capacity(existing_entries.len());
    let mut handled_parents: HashSet<String> = HashSet::new();

    for (idx, item) in existing_entries.into_iter().enumerate() {
        let Some(p_key) = managed_entry_parent_by_idx.get(&idx) else {
            next_entries.push(item);
            continue;
        };
        let Some((old_path, old_folders)) = parse_pure_managed_entry_shape(&item) else {
            next_entries.push(item);
            continue;
        };
        let old_path = old_path.to_owned();
        let prev_set = prev_managed_by_parent.get(p_key);

        // 保留用户在 Elves 托管条目 `include_only` 中额外手写的非托管目录名，确保收回托管绝不误删用户手写项。
        let mut merged_by_key: BTreeMap<String, String> = BTreeMap::new();
        for folder in &old_folders {
            let f_key = windows_folder_key(folder);
            let was_managed = prev_set.is_some_and(|set| set.contains(&f_key));
            if !was_managed {
                merged_by_key.entry(f_key).or_insert_with(|| folder.clone());
            }
        }
        if handled_parents.insert(p_key.clone())
            && let Some((_, desired_folders)) = desired_by_parent.get(p_key)
        {
            for (f_key, folder_name) in desired_folders {
                merged_by_key.insert(f_key.clone(), folder_name.clone());
            }
        }

        if merged_by_key.is_empty() {
            entries_changed = true;
            continue;
        }
        let mut next_folders: Vec<String> = merged_by_key.into_values().collect();
        sort_names_stable(&mut next_folders);
        if next_folders == old_folders {
            next_entries.push(item);
        } else {
            entries_changed = true;
            next_entries.push(build_managed_entry_value(&old_path, &next_folders));
        }
    }

    for (p_key, (parent_path, desired_folders)) in desired_by_parent {
        if handled_parents.contains(&p_key) {
            continue;
        }
        let mut folders: Vec<String> = desired_folders.into_values().collect();
        sort_names_stable(&mut folders);
        if folders.is_empty() {
            continue;
        }
        entries_changed = true;
        next_entries.push(build_managed_entry_value(&parent_path, &folders));
    }

    if entries_changed {
        if next_entries.is_empty() {
            root.remove("entries");
        } else {
            root.insert("entries".into(), Value::Array(next_entries));
        }
    }

    let mut added_skills = Vec::new();
    let mut removed_skills = Vec::new();
    let mut updated_skills = Vec::new();
    for (id, rec) in &next_manifest.skills {
        match prev_manifest.skills.get(id) {
            None => added_skills.push(id.clone()),
            Some(old) if old != rec => updated_skills.push(id.clone()),
            Some(_) => {}
        }
    }
    for id in prev_manifest.skills.keys() {
        if !next_manifest.skills.contains_key(id) {
            removed_skills.push(id.clone());
        }
    }

    let json_changed = exclude_changed || entries_changed;
    let updated_skills_json = if json_changed {
        Some(format_json_preserving_original_style(
            original_skills_json,
            &doc,
        )?)
    } else {
        None
    };
    let updated_manifest = (next_manifest != *prev_manifest).then_some(next_manifest);

    Ok(AntigravitySkillsReconcileOutcome {
        updated_skills_json,
        updated_manifest,
        added_skills,
        removed_skills,
        updated_skills,
    })
}

/// 进程内 `skills.antigravity_junction_skipped` 诊断去重器：
/// 同 `(scope_key, skill_id, reason)` 仅首次或原因变化时返回待记录项；
/// 当该 `skill_id` 恢复正常或被卸载后自动清除记忆，避免宿主准备周期反复刷屏。
#[derive(Default)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct SkippedJunctionLogTracker {
    by_scope: HashMap<String, HashMap<String, &'static str>>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl SkippedJunctionLogTracker {
    pub(crate) fn update_and_collect_new(
        &mut self,
        scope_key: &str,
        current_skips: &[(String, &'static str)],
    ) -> Vec<(String, &'static str)> {
        if current_skips.is_empty() {
            self.by_scope.remove(scope_key);
            return Vec::new();
        }
        if self.by_scope.len() >= 128 && !self.by_scope.contains_key(scope_key) {
            self.by_scope.clear();
        }
        let scope_map = self.by_scope.entry(scope_key.to_owned()).or_default();
        let mut active_keys = HashSet::with_capacity(current_skips.len());
        let mut to_log = Vec::new();
        for (skill_id, reason) in current_skips {
            let key = windows_folder_key(skill_id);
            active_keys.insert(key.clone());
            if scope_map.get(&key).copied() != Some(*reason) {
                scope_map.insert(key, *reason);
                to_log.push((skill_id.clone(), *reason));
            }
        }
        scope_map.retain(|k, _| active_keys.contains(k));
        to_log
    }
}

#[cfg(windows)]
static SKIPPED_JUNCTION_LOG_TRACKER: OnceLock<Mutex<SkippedJunctionLogTracker>> = OnceLock::new();

#[cfg(windows)]
fn skipped_junction_log_tracker() -> &'static Mutex<SkippedJunctionLogTracker> {
    SKIPPED_JUNCTION_LOG_TRACKER.get_or_init(|| Mutex::new(SkippedJunctionLogTracker::default()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum JunctionSkipLogMode {
    /// 静默扫描（供宿主无锁预检阶段使用），绝不写 `skills.antigravity_junction_skipped` 诊断日志。
    Silent,
    /// 按进程内状态去重记录跳过日志（同 `(skill_id, reason)` 仅首次或原因变化时记录，恢复正常自动清除记忆）。
    Deduplicated,
}

fn scan_windows_external_junctions_with_mode(
    canonical_root: &Path,
    log_mode: JunctionSkipLogMode,
) -> BTreeMap<String, ManagedJunctionRecord> {
    #[cfg(not(windows))]
    {
        let _ = (canonical_root, log_mode);
        BTreeMap::new()
    }
    #[cfg(windows)]
    {
        use super::link::resolve_windows_ntfs_junction_parent;

        let mut out = BTreeMap::new();
        let mut skipped: Vec<(String, &'static str)> = Vec::new();
        let Ok(read_dir) = fs::read_dir(canonical_root) else {
            if log_mode == JunctionSkipLogMode::Deduplicated {
                let scope_key = fold_windows_path_key(&canonical_root.to_string_lossy());
                let mut tracker = skipped_junction_log_tracker()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let _ = tracker.update_and_collect_new(&scope_key, &[]);
            }
            return out;
        };
        let mut children: Vec<(String, PathBuf)> = read_dir
            .flatten()
            .map(|entry| {
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    entry.path(),
                )
            })
            .collect();
        children.sort_by(|a, b| a.0.cmp(&b.0));

        let mut seen_lower = HashSet::new();
        for (id, path) in children {
            if id.starts_with('.') || validate_skill_id(&id).is_err() {
                continue;
            }
            if !seen_lower.insert(id.to_ascii_lowercase()) {
                continue;
            }
            match resolve_windows_ntfs_junction_parent(&path) {
                Ok(Some(resolved)) => {
                    out.insert(
                        id,
                        ManagedJunctionRecord {
                            parent_path: resolved.parent_path,
                            folder_name: resolved.folder_name,
                        },
                    );
                }
                Ok(None) => {}
                Err(reason) => skipped.push((id, reason)),
            }
        }
        if log_mode == JunctionSkipLogMode::Deduplicated {
            let scope_key = fold_windows_path_key(&canonical_root.to_string_lossy());
            let newly_reported = {
                let mut tracker = skipped_junction_log_tracker()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                tracker.update_and_collect_new(&scope_key, &skipped)
            };
            for (skill_id, reason) in newly_reported {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "skills.antigravity_junction_skipped",
                    json!({
                        "skillId": skill_id,
                        "reason": reason,
                    }),
                );
            }
        }
        out
    }
}

/// 扫描 `~/.agents/skills/` 中的全部有效 Windows 外部 NTFS Directory Junction（带进程内跳过日志去重），
/// 放过普通实体目录与标准目录符号链接，异常联接（断链/循环/无父目录/缺 `SKILL.md`）记录去重诊断日志并安全跳过。
pub(crate) fn scan_windows_external_junctions(
    canonical_root: &Path,
) -> BTreeMap<String, ManagedJunctionRecord> {
    scan_windows_external_junctions_with_mode(canonical_root, JunctionSkipLogMode::Deduplicated)
}

/// 静默扫描 `~/.agents/skills/` 中的有效 Windows 外部 NTFS Directory Junction（不写诊断日志，供宿主预检用）。
fn scan_windows_external_junctions_silent(
    canonical_root: &Path,
) -> BTreeMap<String, ManagedJunctionRecord> {
    scan_windows_external_junctions_with_mode(canonical_root, JunctionSkipLogMode::Silent)
}

/// 读取 `<state_dir>/antigravity-junction-skills.json` 独立托管清单；不存在或异常时安全返回空清单。
pub(crate) fn load_manifest(state_dir: &Path) -> ManagedJunctionManifest {
    let path = manifest_path(state_dir);
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return ManagedJunctionManifest::default();
        }
        Err(err) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "skills.antigravity_junction_manifest_invalid",
                json!({
                    "reason": "metadata_failed",
                    "error": err.to_string(),
                }),
            );
            return ManagedJunctionManifest::default();
        }
    };
    if is_link_or_reparse(&path) || !meta.is_file() || meta.len() > MAX_MANIFEST_BYTES {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "skills.antigravity_junction_manifest_invalid",
            json!({
                "reason": "unsupported_file_or_too_large",
            }),
        );
        return ManagedJunctionManifest::default();
    }
    let Ok(text) = fs::read_to_string(&path) else {
        return ManagedJunctionManifest::default();
    };
    let clean = text.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return ManagedJunctionManifest::default();
    }
    match serde_json::from_str::<ManagedJunctionManifest>(clean) {
        Ok(mut manifest) => {
            manifest.version = MANIFEST_VERSION;
            manifest
        }
        Err(err) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "skills.antigravity_junction_manifest_invalid",
                json!({
                    "reason": "parse_failed",
                    "error": err.to_string(),
                }),
            );
            ManagedJunctionManifest::default()
        }
    }
}

/// 原子持久化 `<state_dir>/antigravity-junction-skills.json`；当清单为空且文件尚不存在时绝不落盘。
pub(crate) fn save_manifest_atomic(
    state_dir: &Path,
    manifest: &ManagedJunctionManifest,
) -> Result<(), SkillError> {
    let dest = manifest_path(state_dir);
    if manifest.skills.is_empty() && fs::symlink_metadata(&dest).is_err() {
        return Ok(());
    }
    fs::create_dir_all(state_dir)
        .map_err(|_| SkillError::new(503, "无法创建 Antigravity Junction 托管清单目录"))?;
    let mut rendered = serde_json::to_string_pretty(manifest)
        .map_err(|_| SkillError::new(500, "序列化 Antigravity Junction 托管清单失败"))?;
    rendered.push('\n');

    let temp = state_dir.join(format!(
        ".antigravity-junction-skills-{}.tmp",
        uuid::Uuid::new_v4()
    ));
    let write_res: std::io::Result<()> = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(rendered.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, &dest)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&temp);
        return Err(SkillError::new(
            503,
            "写入 Antigravity Junction 托管清单失败",
        ));
    }
    Ok(())
}

/// 计算 `permissions::read_file` 对已落盘 UTF-8 文本产生的确定性修订号，供双文件回滚执行 CAS 校验。
fn expected_written_skills_json_rev(written_text: &str) -> String {
    super::super::hash(&format!("true:{}", super::super::hash(written_text)))
}

/// 双文件写入补偿：当 `skills.json` 已原子写盘但托管清单写入失败时，
/// 严格按 `written_rev` 执行 CAS 校验后再恢复 `skills.json`（绝不盲目覆盖窗口内的外部并发写入）：
/// - 写入前存在：以 `written_rev` 为期望修订调用 `permissions::save_file` 原子写回原文本；
/// - 写入前不存在：先核对当前磁盘修订仍等于 `written_rev` 再安全移除刚创建的新文件；
/// - 若发现已被外部改写则返回冲突错误，由上层转为 `SkillError::outcome_unknown` 触发缓存失效。
fn rollback_skills_json_after_manifest_failure(
    skills_json_path: &Path,
    existed_before: bool,
    original_text: &str,
    written_rev: &str,
) -> Result<(), String> {
    if existed_before {
        permissions::save_file(skills_json_path, original_text, written_rev)
            .map_err(|err| err.to_string())?;
        Ok(())
    } else {
        let (_, current_rev) =
            permissions::read_file(skills_json_path).map_err(|err| err.message)?;
        if current_rev != written_rev {
            return Err("回滚前 skills.json 已被外部修改，已拒绝覆盖或删除".into());
        }
        match fs::remove_file(skills_json_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err.to_string()),
        }
    }
}

fn sync_local_antigravity_skills_with_hooks<FManifest, FRollback>(
    state_dir: &Path,
    skills_json_path: &Path,
    canonical_root: Option<&Path>,
    home_dir: Option<&Path>,
    exclude_op: AntigravityExcludeOp<'_>,
    save_manifest_fn: FManifest,
    rollback_fn: FRollback,
) -> Result<bool, SkillError>
where
    FManifest: FnOnce(&Path, &ManagedJunctionManifest) -> Result<(), SkillError>,
    FRollback: FnOnce(&Path, bool, &str, &str) -> Result<(), String>,
{
    let skills_json_existed_before = match fs::symlink_metadata(skills_json_path) {
        Ok(_) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    };
    let (text, cfg_rev) = permissions::read_file(skills_json_path).map_err(SkillError::from)?;
    let (observed_junctions, prev_manifest) = if cfg!(windows) {
        (
            canonical_root
                .map(scan_windows_external_junctions)
                .unwrap_or_default(),
            load_manifest(state_dir),
        )
    } else {
        (BTreeMap::new(), ManagedJunctionManifest::default())
    };
    let effective_home = home_dir
        .map(Path::to_path_buf)
        .or_else(|| derive_home_dir(canonical_root, Some(skills_json_path)));

    let outcome = plan_antigravity_skills_json_update(
        &text,
        exclude_op,
        &observed_junctions,
        &prev_manifest,
        effective_home.as_deref(),
        canonical_root,
    )?;

    let mut written_skills_json_rev: Option<String> = None;
    if let Some(updated_json) = &outcome.updated_skills_json {
        permissions::save_file(skills_json_path, updated_json, &cfg_rev)
            .map_err(|err| SkillError::from(super::super::authorization_error(err)))?;
        written_skills_json_rev = Some(expected_written_skills_json_rev(updated_json));
    }

    let mut wrote_manifest = false;
    if let Some(next_manifest) = &outcome.updated_manifest {
        if let Err(manifest_err) = save_manifest_fn(state_dir, next_manifest) {
            if let Some(written_rev) = written_skills_json_rev.as_deref() {
                // 双文件补偿：托管清单写入失败时按 `written_rev` CAS 校验后回滚 `skills.json`，
                // 防止无主托管条目滞留或覆盖并发外部修改。
                match rollback_fn(
                    skills_json_path,
                    skills_json_existed_before,
                    &text,
                    written_rev,
                ) {
                    Ok(()) => {
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "skills.antigravity_junction_rollback",
                            json!({
                                "rolledBack": true,
                                "existedBefore": skills_json_existed_before,
                                "manifestError": manifest_err.message,
                            }),
                        );
                        return Err(SkillError::new(
                            503,
                            format!(
                                "{}，已自动回滚 Antigravity skills.json",
                                manifest_err.message
                            ),
                        ));
                    }
                    Err(rollback_err) => {
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "skills.antigravity_junction_rollback",
                            json!({
                                "rolledBack": false,
                                "existedBefore": skills_json_existed_before,
                                "manifestError": manifest_err.message,
                                "rollbackError": rollback_err,
                            }),
                        );
                        return Err(SkillError::outcome_unknown(
                            "写入 Antigravity 托管清单失败且回滚 skills.json 失败，请重新读取核对",
                        ));
                    }
                }
            }
            // 仅更新托管清单（未改写 `skills.json`）失败时，原清单未损且 `skills.json` 未变动，直接返回明确错误。
            return Err(manifest_err);
        }
        wrote_manifest = true;
    }

    if !outcome.added_skills.is_empty()
        || !outcome.removed_skills.is_empty()
        || !outcome.updated_skills.is_empty()
    {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "skills.antigravity_junction_synced",
            json!({
                "added": outcome.added_skills,
                "removed": outcome.removed_skills,
                "updated": outcome.updated_skills,
            }),
        );
    }
    Ok(written_skills_json_rev.is_some() || wrote_manifest)
}

/// 在调用方已持有 `antigravity:local` 实例锁与配置写锁的前提下，原子同步 `skills.json` 与独立托管清单。
/// - 复用 `permissions::read_file` / `permissions::save_file`（乐观修订锁与原子写）；
/// - 若 `skills.json` 已落盘但托管清单写入失败，按 `written_rev` CAS 回滚 `skills.json`；回滚冲突或失败时返回 `outcome_unknown` 触发缓存失效；
/// - 无任何差异时严格零写盘；非 Windows 仅执行 `exclude_op` 变更，不扫描也不生成托管清单。
pub(crate) fn sync_local_antigravity_skills_sync(
    state_dir: &Path,
    skills_json_path: &Path,
    canonical_root: Option<&Path>,
    home_dir: Option<&Path>,
    exclude_op: AntigravityExcludeOp<'_>,
) -> Result<bool, SkillError> {
    sync_local_antigravity_skills_with_hooks(
        state_dir,
        skills_json_path,
        canonical_root,
        home_dir,
        exclude_op,
        save_manifest_atomic,
        rollback_skills_json_after_manifest_failure,
    )
}

/// 仅限单测使用：允许注入回滚失败钩子以确定性验证双文件半提交时返回 `outcome_unknown`。
#[cfg(all(test, windows))]
pub(crate) fn sync_local_antigravity_skills_with_hooks_for_test<FManifest, FRollback>(
    state_dir: &Path,
    skills_json_path: &Path,
    canonical_root: Option<&Path>,
    home_dir: Option<&Path>,
    exclude_op: AntigravityExcludeOp<'_>,
    save_manifest_fn: FManifest,
    rollback_fn: FRollback,
) -> Result<bool, SkillError>
where
    FManifest: FnOnce(&Path, &ManagedJunctionManifest) -> Result<(), SkillError>,
    FRollback: FnOnce(&Path, bool, &str, &str) -> Result<(), String>,
{
    sync_local_antigravity_skills_with_hooks(
        state_dir,
        skills_json_path,
        canonical_root,
        home_dir,
        exclude_op,
        save_manifest_fn,
        rollback_fn,
    )
}

/// 仅限单测使用：允许注入 manifest 失败回调同时保留真实生产 CAS 回滚逻辑，
/// 验证窗口内 `skills.json` 遭外部并发改写时拒绝覆盖并返回 `outcomeUnknown`。
#[cfg(all(test, windows))]
pub(crate) fn sync_local_antigravity_skills_with_manifest_hook_for_test<FManifest>(
    state_dir: &Path,
    skills_json_path: &Path,
    canonical_root: Option<&Path>,
    home_dir: Option<&Path>,
    exclude_op: AntigravityExcludeOp<'_>,
    save_manifest_fn: FManifest,
) -> Result<bool, SkillError>
where
    FManifest: FnOnce(&Path, &ManagedJunctionManifest) -> Result<(), SkillError>,
{
    sync_local_antigravity_skills_with_hooks(
        state_dir,
        skills_json_path,
        canonical_root,
        home_dir,
        exclude_op,
        save_manifest_fn,
        rollback_skills_json_after_manifest_failure,
    )
}

/// 供已持有 `skills_store().write_registry()` 的 Skill 管理写操作（`upsert` / `import`）在收尾时
/// 对本机 `antigravity:local` 同步外部 Junction 托管条目（严格遵守 L1 -> L2 -> L3 锁序，无差异零写盘）。
pub(crate) async fn reconcile_local_antigravity_under_registry_lock(
    state_dir: &Path,
    target: &SkillTarget,
) {
    if !cfg!(windows)
        || target.id != "antigravity:local"
        || target.is_wsl
        || !target.reads_agents_skills
    {
        return;
    }
    let Some(cfg_path) = target.config_file_path.clone() else {
        return;
    };
    let state_dir_owned = state_dir.to_path_buf();
    let canonical_owned = target.canonical_agents_skills_dir.clone();

    let inst_lock = super::skills_store().instance_lock(&target.id);
    let _inst_guard = inst_lock.lock().await;
    let _cfg_guard = permissions::config_write_lock_for(&target.id).await;

    let res = tokio::task::spawn_blocking(move || {
        sync_local_antigravity_skills_sync(
            &state_dir_owned,
            &cfg_path,
            canonical_owned.as_deref(),
            None,
            AntigravityExcludeOp::Keep,
        )
    })
    .await;

    match res {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "skills.antigravity_junction_reconcile_failed",
                json!({
                    "phase": "skills_write_reconcile",
                    "status": err.status_code(),
                    "message": err.message,
                }),
            );
        }
        Err(err) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "skills.antigravity_junction_reconcile_failed",
                json!({
                    "phase": "skills_write_reconcile_join",
                    "message": err.to_string(),
                }),
            );
        }
    }
}

/// 本机 Windows `antigravity:local` 宿主准备与指纹计算前的幂等快速对账入口（OPT-015）。
///
/// 约束：
/// - 先执行无锁只读预检：无外部 Junction 且托管清单为空、或对账结果无任何差异时直接返回 `false`（零写盘、零锁争用）；
/// - 确有新增或失效时，按统一锁序获取 `read_registry` -> `instance_lock("antigravity:local")` ->
///   `config_write_lock_for("antigravity:local")` 并二次复检后通过 `permissions::save_file` 原子增量落盘；
/// - 任何错误（如用户手改坏 `skills.json` 语法或文件只读）仅写诊断日志并放行，绝不阻塞会话启动。
pub(crate) async fn reconcile_local_antigravity_junctions_best_effort(
    state_dir: &Path,
    gemini_root: &Path,
    canonical_root: Option<&Path>,
) -> bool {
    if !cfg!(windows) || !gemini_root.is_absolute() {
        return false;
    }
    let home_dir = gemini_root.parent().map(Path::to_path_buf);
    let effective_canonical = canonical_root
        .map(Path::to_path_buf)
        .or_else(|| home_dir.as_ref().map(|h| h.join(".agents").join("skills")));
    let Some(effective_canonical) = effective_canonical else {
        return false;
    };
    let skills_json_path = crate::antigravity::local_store::skills_config_path(gemini_root);

    // 阶段 1：快速无锁只读预检，无差异直接返回 false（绝对零写盘）。
    let state_dir_pre = state_dir.to_path_buf();
    let cfg_pre = skills_json_path.clone();
    let canonical_pre = effective_canonical.clone();
    let home_pre = home_dir.clone();
    let precheck = tokio::task::spawn_blocking(move || -> Result<bool, SkillError> {
        let has_manifest = fs::symlink_metadata(manifest_path(&state_dir_pre)).is_ok();
        let has_canonical = fs::symlink_metadata(&canonical_pre).is_ok();
        if !has_manifest && !has_canonical {
            return Ok(false);
        }
        // 预检阶段使用静默扫描，绝不写 `skills.antigravity_junction_skipped` 日志，
        // 避免有差异时两阶段重复记录或长期断链在每次宿主准备时刷屏。
        let observed = scan_windows_external_junctions_silent(&canonical_pre);
        let prev_manifest = load_manifest(&state_dir_pre);
        if observed.is_empty() && prev_manifest.skills.is_empty() {
            return Ok(false);
        }
        let (text, _) = permissions::read_file(&cfg_pre).map_err(SkillError::from)?;
        let outcome = plan_antigravity_skills_json_update(
            &text,
            AntigravityExcludeOp::Keep,
            &observed,
            &prev_manifest,
            home_pre.as_deref(),
            Some(&canonical_pre),
        )?;
        Ok(outcome.updated_skills_json.is_some() || outcome.updated_manifest.is_some())
    })
    .await;

    match precheck {
        Ok(Ok(false)) => return false,
        Ok(Ok(true)) => {}
        Ok(Err(err)) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "skills.antigravity_junction_reconcile_failed",
                json!({
                    "phase": "host_prepare_precheck",
                    "status": err.status_code(),
                    "message": err.message,
                }),
            );
            return false;
        }
        Err(err) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "skills.antigravity_junction_reconcile_failed",
                json!({
                    "phase": "host_prepare_precheck_join",
                    "message": err.to_string(),
                }),
            );
            return false;
        }
    }

    // 阶段 2：检测到真实差异，按全局锁序（L1 read_registry -> L2 instance_lock -> L3 config_write_lock_for）
    // 二次复检并增量落盘，确保与设置页并发开关/删除操作严格串行且绝不死锁。
    let _registry_guard = super::skills_store().read_registry().await;
    let inst_lock = super::skills_store().instance_lock("antigravity:local");
    let _inst_guard = inst_lock.lock().await;
    let _cfg_guard = permissions::config_write_lock_for("antigravity:local").await;

    let state_dir_write = state_dir.to_path_buf();
    let cfg_write = skills_json_path;
    let canonical_write = effective_canonical;
    let home_write = home_dir;
    let write_res = tokio::task::spawn_blocking(move || {
        sync_local_antigravity_skills_sync(
            &state_dir_write,
            &cfg_write,
            Some(&canonical_write),
            home_write.as_deref(),
            AntigravityExcludeOp::Keep,
        )
    })
    .await;

    match write_res {
        Ok(Ok(changed)) => changed,
        Ok(Err(err)) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "skills.antigravity_junction_reconcile_failed",
                json!({
                    "phase": "host_prepare_commit",
                    "status": err.status_code(),
                    "message": err.message,
                }),
            );
            false
        }
        Err(err) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "skills.antigravity_junction_reconcile_failed",
                json!({
                    "phase": "host_prepare_commit_join",
                    "message": err.to_string(),
                }),
            );
            false
        }
    }
}
