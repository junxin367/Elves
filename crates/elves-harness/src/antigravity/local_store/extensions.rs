use super::*;

pub(crate) fn valid_slash_command_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= 256
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-'))
}

/// 校验技能文件为非符号链接/NTFS Junction 且体积未超限的普通文件。
pub(super) fn valid_skill_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| {
        !elves_core::is_link_metadata(&meta) && meta.is_file() && meta.len() <= MAX_SKILL_BYTES
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum SkillPreIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for SkillPreIdent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNumeric(_)) => std::cmp::Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => std::cmp::Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for SkillPreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SkillSemver {
    pub(super) major: u64,
    pub(super) minor: u64,
    pub(super) patch: u64,
    pub(super) prerelease: Vec<SkillPreIdent>,
}

impl Ord for SkillSemver {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(
                || match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                    (true, true) => std::cmp::Ordering::Equal,
                    (true, false) => std::cmp::Ordering::Greater,
                    (false, true) => std::cmp::Ordering::Less,
                    (false, false) => self.prerelease.cmp(&other.prerelease),
                },
            )
    }
}

impl PartialOrd for SkillSemver {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

pub(super) fn parse_semver_u64(raw: &str) -> Option<u64> {
    if raw.is_empty()
        || !raw.bytes().all(|b| b.is_ascii_digit())
        || (raw.len() > 1 && raw.starts_with('0'))
    {
        return None;
    }
    raw.parse::<u64>().ok()
}

pub(super) fn parse_skill_semver(raw: &str) -> Option<SkillSemver> {
    let trimmed = raw
        .strip_prefix('v')
        .or_else(|| raw.strip_prefix('V'))
        .unwrap_or(raw);
    let without_build = trimmed.split_once('+').map_or(trimmed, |(core, _)| core);
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p)),
        Some(_) => return None,
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parse_semver_u64(parts.next()?)?;
    let minor = parse_semver_u64(parts.next()?)?;
    let patch = parse_semver_u64(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    let prerelease = match pre {
        Some(p) => {
            let mut items = Vec::new();
            for ident in p.split('.') {
                if ident.is_empty() {
                    return None;
                }
                if ident.bytes().all(|b| b.is_ascii_digit()) {
                    items.push(SkillPreIdent::Numeric(parse_semver_u64(ident)?));
                } else if ident
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    items.push(SkillPreIdent::AlphaNumeric(ident.to_owned()));
                } else {
                    return None;
                }
            }
            items
        }
        None => Vec::new(),
    };
    Some(SkillSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

/// 解析技能目录中的 `SKILL.md`：
/// 1) 优先读取直接子文件 `<folder>/SKILL.md`；
/// 2) 对齐 agy 1.5.21 版本化技能目录 `<package>/<version>/SKILL.md`：直接先探测 `stable/SKILL.md`，
///    否则遍历最多 `MAX_CANDIDATE_SCAN_ENTRIES` 个子目录取最高 SemVer（全面拦截符号链接与 Windows NTFS Junction）。
pub(super) fn resolve_skill_entry_file(folder: &Path) -> Option<PathBuf> {
    let direct = folder.join("SKILL.md");
    if valid_skill_file(&direct) {
        return Some(direct);
    }
    let stable_dir = folder.join("stable");
    if let Ok(meta) = std::fs::symlink_metadata(&stable_dir)
        && !elves_core::is_link_metadata(&meta)
        && meta.is_dir()
    {
        let stable_file = stable_dir.join("SKILL.md");
        if valid_skill_file(&stable_file) {
            return Some(stable_file);
        }
    }
    let entries = std::fs::read_dir(folder).ok()?;
    let mut best_semver: Option<(SkillSemver, PathBuf)> = None;
    for entry in entries.flatten().take(MAX_CANDIDATE_SCAN_ENTRIES) {
        let sub = entry.path();
        let Ok(sub_meta) = std::fs::symlink_metadata(&sub) else {
            continue;
        };
        if elves_core::is_link_metadata(&sub_meta) || !sub_meta.is_dir() {
            continue;
        }
        let sub_name = entry.file_name().to_string_lossy().into_owned();
        let Some(ver) = parse_skill_semver(&sub_name) else {
            continue;
        };
        let candidate = sub.join("SKILL.md");
        if !valid_skill_file(&candidate) {
            continue;
        }
        if best_semver.as_ref().is_none_or(|(best, _)| ver > *best) {
            best_semver = Some((ver, candidate));
        }
    }
    best_semver.map(|(_, path)| path)
}

/// 扫描到的单条本地 Skill 摘要（供输入区 `/` 菜单与 AGY 侧边会话动态系统提示词复用）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiscoveredSkillSummary {
    pub name: String,
    pub description: String,
    pub skill_file: PathBuf,
}

pub(super) fn collect_skill_scan_dirs(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<(&'static str, PathBuf)> {
    let mut dirs: Vec<(&'static str, PathBuf)> = Vec::new();
    if let Some(ws) = workspace_root.filter(|p| p.is_absolute()) {
        dirs.push(("ws-gemini", ws.join(".gemini").join("skills")));
        dirs.push(("ws-agents", ws.join(".agents").join("skills")));
        // 对齐 agy 1.5.21：兼容单数 `.agent/` 目录中的工作区技能。
        dirs.push(("ws-agent", ws.join(".agent").join("skills")));
    }
    if gemini_root.is_absolute() {
        dirs.push(("config", gemini_root.join("config").join("skills")));
        dirs.push((
            "antigravity",
            gemini_root.join("antigravity").join("skills"),
        ));
        dirs.push(("cli", gemini_root.join("antigravity-cli").join("skills")));
    }
    if let Some(home) = user_home_root.filter(|p| p.is_absolute()) {
        dirs.push(("agents", home.join(".agents").join("skills")));
    }
    dirs
}

pub(crate) fn skills_config_path(gemini_root: &Path) -> PathBuf {
    gemini_root.join("config").join("skills.json")
}

fn is_wsl_unc_path(path: &Path) -> bool {
    let raw = path.to_string_lossy().replace('/', "\\");
    let lower = raw.to_ascii_lowercase();
    lower.starts_with(r"\\wsl.localhost\")
        || lower.starts_with(r"\\wsl$\")
        || lower.starts_with(r"\\?\unc\wsl.localhost\")
        || lower.starts_with(r"\\?\unc\wsl$\")
}

pub(crate) fn exclude_case_insensitive_for(
    gemini_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> bool {
    cfg!(windows)
        && gemini_root.is_none_or(|p| !is_wsl_unc_path(p))
        && workspace_root.is_none_or(|p| !is_wsl_unc_path(p))
}

fn skill_exclude_key(raw: &str, case_insensitive: bool) -> String {
    let trimmed = raw.trim();
    if case_insensitive {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_owned()
    }
}

fn collect_excludes_from_manifest(
    path: &Path,
    case_insensitive: bool,
    out: &mut std::collections::HashSet<String>,
) {
    let Ok(meta) = elves_core::retry_on_file_locked(|| std::fs::symlink_metadata(path)) else {
        return;
    };
    if elves_core::is_link_metadata(&meta) || !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
        return;
    }
    let Ok(bytes) = elves_core::read_bytes_with_lock_retry(path) else {
        return;
    };
    let Ok(text) = String::from_utf8(bytes) else {
        return;
    };
    let clean = text.trim_start_matches('\u{feff}');
    let Ok(doc) = serde_json::from_str::<Value>(clean) else {
        return;
    };
    if let Some(arr) = doc.get("exclude").and_then(Value::as_array) {
        for item in arr.iter().filter_map(Value::as_str) {
            let key = skill_exclude_key(item, case_insensitive);
            if !key.is_empty() {
                out.insert(key);
            }
        }
    }
}

/// 读取 Antigravity 全局 `~/.gemini/config/skills.json`（及工作区 `.agents/skills.json`）中的顶层 `exclude` 目录名集合。
/// 与官方 `agy` 规则对齐：顶层 `exclude` 按文件夹名屏蔽全局与工作区技能，但不影响 `~/.gemini/antigravity-cli/skills/`。
pub(super) fn read_skills_json_excludes(
    gemini_root: &Path,
    workspace_root: Option<&Path>,
) -> std::collections::HashSet<String> {
    read_skills_json_excludes_opt(Some(gemini_root), workspace_root)
}

fn read_skills_json_excludes_opt(
    gemini_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    let case_insensitive = exclude_case_insensitive_for(gemini_root, workspace_root);
    if let Some(root) = gemini_root.filter(|p| p.is_absolute()) {
        collect_excludes_from_manifest(&skills_config_path(root), case_insensitive, &mut out);
    }
    if let Some(ws) = workspace_root.filter(|p| p.is_absolute()) {
        collect_excludes_from_manifest(
            &ws.join(".agents").join("skills.json"),
            case_insensitive,
            &mut out,
        );
    }
    out
}

/// OPT-061（MUST-2 / MUST-3）：单一真源检查目标工作区是否存在有效自定义 `goal` 技能，
/// 直接复用 `valid_skill_file`（64 KiB 门禁）、`parse_skill_semver`、`resolve_skill_folder_entry`、
/// `read_skills_json_excludes_opt` 与 `parse_skill_frontmatter`，消除多处手写解析分叉；
/// 当 `gemini_root` 或 `workspace_root` 任一为 WSL UNC 路径时自动按大小写敏感匹配 `exclude`。
pub(crate) fn workspace_has_custom_goal_skill(
    workspace_root: &Path,
    gemini_root: Option<&Path>,
) -> bool {
    if !workspace_root.is_absolute() {
        return false;
    }
    let case_insensitive = exclude_case_insensitive_for(gemini_root, Some(workspace_root));
    let excludes = read_skills_json_excludes_opt(gemini_root, Some(workspace_root));
    let scan_dirs = [
        workspace_root.join(".gemini").join("skills"),
        workspace_root.join(".agents").join("skills"),
        workspace_root.join(".agent").join("skills"),
    ];
    for dir in scan_dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten().take(MAX_CANDIDATE_SCAN_ENTRIES) {
            let folder_name = entry.file_name().to_string_lossy().into_owned();
            if !excludes.is_empty()
                && excludes.contains(&skill_exclude_key(&folder_name, case_insensitive))
            {
                continue;
            }
            let Some(skill_file) = resolve_skill_folder_entry(&entry.path()) else {
                continue;
            };
            let Ok(bytes) = elves_core::read_bytes_with_lock_retry(&skill_file) else {
                continue;
            };
            if bytes.len() as u64 > MAX_SKILL_BYTES {
                continue;
            }
            let Ok(text) = String::from_utf8(bytes) else {
                continue;
            };
            let (parsed_name, _) = parse_skill_frontmatter(&text);
            let effective_name = if parsed_name.is_empty() {
                folder_name.as_str()
            } else {
                parsed_name.as_str()
            };
            if effective_name.eq_ignore_ascii_case("goal") {
                return true;
            }
        }
    }
    false
}

fn resolve_skill_folder_entry(folder: &Path) -> Option<PathBuf> {
    let folder_meta = std::fs::symlink_metadata(folder).ok()?;
    // 用户要求 Skills 通过软链/Junction 统一指向 ~/.agents/skills，放行指向真实目录的链接（仍拒绝断链与非目录）。
    let resolved_folder = if elves_core::is_link_metadata(&folder_meta) {
        let canonical = std::fs::canonicalize(folder).ok()?;
        if !std::fs::metadata(&canonical).is_ok_and(|m| m.is_dir()) {
            return None;
        }
        canonical
    } else if folder_meta.is_dir() {
        folder.to_path_buf()
    } else {
        return None;
    };
    resolve_skill_entry_file(&resolved_folder)
}

fn push_file_fingerprint(records: &mut Vec<String>, label: &str, path: &Path) {
    if let Ok(meta) = std::fs::metadata(path) {
        records.push(format!(
            "{label}|{}|{}",
            meta.len(),
            elves_core::metadata_mtime_nanos(&meta)
        ));
    } else {
        records.push(format!("{label}|missing"));
    }
}

fn sort_keyed_rows<T>(mut rows: Vec<(String, T)>) -> Vec<T> {
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    rows.into_iter().map(|(_, v)| v).collect()
}

struct ScannedSkillEntry {
    scope: &'static str,
    name: String,
    description: String,
    skill_file: PathBuf,
}

fn scan_skill_entries(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
    workspace_root: Option<&Path>,
    mut accept: impl FnMut(&str, &str) -> bool,
) -> Vec<ScannedSkillEntry> {
    let dirs = collect_skill_scan_dirs(gemini_root, user_home_root, workspace_root);
    let case_insensitive = exclude_case_insensitive_for(Some(gemini_root), workspace_root);
    let excludes = read_skills_json_excludes(gemini_root, workspace_root);
    let mut seen = BTreeSet::new();
    let mut rows: Vec<(String, ScannedSkillEntry)> = Vec::new();
    for (scope, dir) in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let folder_name = entry.file_name().to_string_lossy().into_owned();
            // 对齐官方 agy 发现规则：`skills.json` 顶层 `exclude` 按目录名隐藏除 `cli` 外全部来源的同名 Skill。
            if scope != "cli"
                && !excludes.is_empty()
                && excludes.contains(&skill_exclude_key(&folder_name, case_insensitive))
            {
                continue;
            }
            let Some(skill_file) = resolve_skill_folder_entry(&entry.path()) else {
                continue;
            };
            let Ok(text) = std::fs::read_to_string(&skill_file) else {
                continue;
            };
            let (parsed_name, description) = parse_skill_frontmatter(&text);
            let name = if parsed_name.is_empty() {
                folder_name
            } else {
                parsed_name
            };
            let dedup_key = name.to_ascii_lowercase();
            if !accept(&name, &dedup_key) || !seen.insert(dedup_key.clone()) {
                continue;
            }
            rows.push((
                dedup_key,
                ScannedSkillEntry {
                    scope,
                    name,
                    description,
                    skill_file,
                },
            ));
        }
    }
    sort_keyed_rows(rows)
}

/// 扫描当前会话/工作区及用户级目录下的可用 Skills（返回名称、描述与真实 `SKILL.md` 路径）。
pub(crate) fn scan_discovered_skills(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<DiscoveredSkillSummary> {
    scan_skill_entries(
        gemini_root,
        user_home_root,
        workspace_root,
        |name, dedup_key| {
            valid_slash_command_name(name) && !matches!(dedup_key, "goal" | "compact")
        },
    )
    .into_iter()
    .map(|entry| DiscoveredSkillSummary {
        name: entry.name,
        description: entry.description,
        skill_file: entry.skill_file,
    })
    .collect()
}

/// 扫描当前会话/工作区及用户级目录下的可用 Skills，格式化为输入区 `/` 菜单条目。
pub(crate) fn scan_slash_skills(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<Value> {
    scan_discovered_skills(gemini_root, user_home_root, workspace_root)
        .into_iter()
        .map(|item| {
            json!({
                "name": item.name,
                "command": item.name,
                "path": format!("antigravity-skill:{}", item.name),
                "description": item.description,
                "argumentHint": "",
                "backend": "antigravity",
                "source": "antigravity",
            })
        })
        .collect()
}

/// 计算指定实例与工作区的 Skills + MCP 目录轻量指纹（只读元数据，不读文件内容）。
/// 供 `AcpPool` 在新建/恢复/分叉会话时感知外部或设置页的 Skills/MCP 变化并温和退场旧宿主。
pub(crate) fn compute_skills_mcp_fingerprint(
    gemini_root: Option<&Path>,
    workspace_root: Option<&Path>,
) -> String {
    use sha2::{Digest, Sha256};

    let Some(root) = gemini_root.filter(|p| p.is_absolute()) else {
        return String::new();
    };
    let user_home = root.parent();
    let mut records: Vec<String> = Vec::new();

    push_file_fingerprint(&mut records, "mcp", &mcp_config_path(root));
    push_file_fingerprint(&mut records, "hooks_json", &hooks_config_path(root));
    // 同步跟踪 `~/.gemini/config/{hooks,skills}.json` 及工作区 `.agents/skills.json`，确保共享宿主在扩展或钩子变更后及时温和换代。
    push_file_fingerprint(&mut records, "skills_json", &skills_config_path(root));
    if let Some(ws) = workspace_root.filter(|p| p.is_absolute()) {
        push_file_fingerprint(
            &mut records,
            "ws_skills_json",
            &ws.join(".agents").join("skills.json"),
        );
    }

    for (tag, dir) in collect_skill_scan_dirs(root, user_home, workspace_root) {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut dir_items: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            let Some(skill_file) = resolve_skill_folder_entry(&entry.path()) else {
                continue;
            };
            let (len, mtime) = std::fs::metadata(&skill_file)
                .map(|m| (m.len(), elves_core::metadata_mtime_nanos(&m)))
                .unwrap_or((0, 0));
            let name = entry.file_name().to_string_lossy().into_owned();
            dir_items.push(format!("{tag}|{name}|{len}|{mtime}"));
        }
        dir_items.sort();
        records.extend(dir_items);
    }

    let mut hasher = Sha256::new();
    for line in records {
        hasher.update(line.as_bytes());
        hasher.update(b"\n");
    }
    format!("{:x}", hasher.finalize())
}

/// 扫描所选 Antigravity 实例的本地用户级 Skills 目录（遵循官方定制路径，不读取项目或凭据）。
pub(crate) fn scan_local_skills(
    gemini_root: &Path,
    user_home_root: Option<&Path>,
) -> Result<Value, ApiError> {
    // R27-Q3c 统一复用 collect_skill_scan_dirs（含 is_absolute() 校验），传 None 仅扫描用户级目录。
    let data: Vec<Value> = scan_skill_entries(gemini_root, user_home_root, None, |name, _| {
        !name.is_empty()
    })
    .into_iter()
    .map(|entry| {
        json!({
            "id": format!("antigravity-skill:{}", entry.name),
            "name": entry.name,
            "description": entry.description,
            "scope": entry.scope,
            "enabled": true,
            "canToggle": false,
            "readOnlyReason": "目录发现",
        })
    })
    .collect();
    Ok(json!({
        "data": data,
        "message": "扫描所选实例用户目录中的 Skills（~/.gemini/config/skills、~/.gemini/antigravity/skills 与 ~/.agents/skills）；目录内 Skill 默认自动生效。",
    }))
}

pub(super) fn parse_skill_frontmatter(text: &str) -> (String, String) {
    let trimmed = text.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed
        .strip_prefix("---\r\n")
        .or_else(|| trimmed.strip_prefix("---\n"))
    else {
        return (String::new(), String::new());
    };
    let mut name = String::new();
    let mut description = String::new();
    let mut summary = String::new();
    let mut multiline_target: Option<&str> = None;
    let mut desc_lines: Vec<String> = Vec::new();
    let mut summary_lines: Vec<String> = Vec::new();
    for line in rest.lines() {
        let stripped = line.trim_end_matches('\r');
        if !stripped.starts_with(' ') && !stripped.starts_with('\t') && stripped.trim() == "---" {
            break;
        }
        if let Some(target) = multiline_target {
            if stripped.starts_with(' ') || stripped.starts_with('\t') || stripped.trim().is_empty()
            {
                let part = stripped.trim();
                if !part.is_empty() {
                    if target == "description" {
                        desc_lines.push(part.to_owned());
                    } else {
                        summary_lines.push(part.to_owned());
                    }
                }
                continue;
            }
            multiline_target = None;
        }
        if let Some(val) = stripped.strip_prefix("name:") {
            name = unquote_yaml_scalar(val);
        } else if let Some(val) = stripped.strip_prefix("description:") {
            let trimmed_val = val.trim();
            if matches!(trimmed_val, ">" | ">-" | ">+" | "|" | "|-" | "|+") {
                multiline_target = Some("description");
            } else {
                description = unquote_yaml_scalar(trimmed_val);
            }
        } else if let Some(val) = stripped.strip_prefix("summary:") {
            // 对齐 agy 1.5.23：支持 frontmatter `summary` 字段作为缺失 `description` 时的摘要回退。
            let trimmed_val = val.trim();
            if matches!(trimmed_val, ">" | ">-" | ">+" | "|" | "|-" | "|+") {
                multiline_target = Some("summary");
            } else {
                summary = unquote_yaml_scalar(trimmed_val);
            }
        }
    }
    if description.is_empty() && !desc_lines.is_empty() {
        description = desc_lines.join(" ");
    }
    if description.is_empty() {
        description = if !summary.is_empty() {
            summary
        } else {
            summary_lines.join(" ")
        };
    }
    if description.chars().count() > 260 {
        description = format!("{}…", description.chars().take(259).collect::<String>());
    }
    (name, description)
}

pub(super) fn unquote_yaml_scalar(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2
        && ((s.starts_with('\'') && s.ends_with('\'')) || (s.starts_with('"') && s.ends_with('"')))
    {
        return s[1..s.len() - 1].trim().to_owned();
    }
    s.to_owned()
}

pub(crate) fn mcp_config_path(gemini_root: &Path) -> PathBuf {
    gemini_root.join("config").join("mcp_config.json")
}

pub(crate) fn hooks_config_path(gemini_root: &Path) -> PathBuf {
    gemini_root.join("config").join("hooks.json")
}

struct ToggleConfigLabels {
    file_label: &'static str,
    missing_id_err: &'static str,
    invalid_enabled_err: &'static str,
    conflict_err: &'static str,
    allow_jsonc: bool,
}

fn parse_json_config_document(
    raw: &str,
    file_label: &str,
    allow_jsonc: bool,
) -> Result<Value, ApiError> {
    elves_core::parse_json_document_or_empty(raw, allow_jsonc)
        .map_err(|_| ApiError::new(422, format!("{file_label} 格式无效，未覆盖原文件")))
}

fn read_json_config_object(
    path: &Path,
    file_label: &str,
    allow_jsonc: bool,
) -> Result<(Value, String), ApiError> {
    let (raw, revision) = permissions::read_file(path)?;
    let document = parse_json_config_document(&raw, file_label, allow_jsonc)?;
    if !document.is_object() {
        return Err(ApiError::new(422, format!("{file_label} 必须为 JSON 对象")));
    }
    Ok((document, revision))
}

async fn update_json_toggle_config(
    path: &Path,
    expected_revision: &str,
    change: &Value,
    labels: ToggleConfigLabels,
    wsl_write_target: Option<(&str, &str)>,
    authorization: &HarnessAuthorization,
    apply: impl FnOnce(&mut Value, &str, bool) -> Result<(), ApiError>,
) -> Result<(), ApiError> {
    let id = change["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 200)
        .ok_or_else(|| ApiError::new(400, labels.missing_id_err))?;
    let enabled = change["enabled"]
        .as_bool()
        .ok_or_else(|| ApiError::new(400, labels.invalid_enabled_err))?;
    let (text, revision) = permissions::read_file(path)?;
    // 严格在 JSON 解析前校验 revision（409 优先于 422）。
    if revision != expected_revision {
        return Err(ApiError::new(409, labels.conflict_err));
    }
    let mut document = parse_json_config_document(&text, labels.file_label, labels.allow_jsonc)?;
    apply(&mut document, id, enabled)?;
    let output = elves_core::format_json_preserving_style(&text, &document);
    if let Some((distribution, user)) =
        wsl_write_target.filter(|_| crate::managed_hooks::should_use_wsl_user_write(false, path))
    {
        return crate::managed_hooks::write_wsl_hook_json_guarded(
            distribution,
            user,
            path,
            &text,
            &revision,
            &output,
            authorization,
        )
        .await;
    }
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(crate::authorization_error)?;
    permit
        .commit(|| permissions::save_file(path, &output, &revision))
        .map_err(crate::authorization_error)
}

/// 读取 Antigravity 用户级 `~/.gemini/config/mcp_config.json`（只返回名称、传输方式与启停状态，不暴露 env/headers/url 凭据）。
pub(crate) fn read_mcp_inventory(gemini_root: &Path) -> Result<(Value, String), ApiError> {
    let path = mcp_config_path(gemini_root);
    let (document, revision) = read_json_config_object(&path, "Antigravity mcp_config.json", true)?;
    let servers = match document.get("mcpServers") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => {
            return Err(ApiError::new(
                422,
                "Antigravity mcp_config.json 中的 mcpServers 必须为对象",
            ));
        }
    };
    let rows: Vec<(String, Value)> = servers
        .into_iter()
        .flatten()
        .filter(|(_, val)| val.is_object())
        .map(|(name, val)| {
            let enabled = if let Some(disabled) = val["disabled"].as_bool() {
                !disabled
            } else if let Some(enabled) = val["enabled"].as_bool() {
                enabled
            } else {
                true
            };
            let transport = if val["command"].is_string() {
                "stdio"
            } else if val["url"].is_string() || val["serverUrl"].is_string() {
                "http"
            } else {
                "未指定连接方式"
            };
            (
                name.to_ascii_lowercase(),
                json!({
                    "id": name,
                    "name": name,
                    "enabled": enabled,
                    "canToggle": true,
                    "transport": transport,
                }),
            )
        })
        .collect();
    let data = sort_keyed_rows(rows);
    Ok((
        json!({
            "data": data,
            "message": "仅管理所选实例的用户级 ~/.gemini/config/mcp_config.json；增删 MCP 服务可继续使用 agy mcp 命令。",
        }),
        revision,
    ))
}

/// 切换 `~/.gemini/config/mcp_config.json` 中已有 MCP 服务的启用状态，保留原文件其他键、环境变量与换行风格。
pub(crate) async fn update_mcp_server_enabled(
    gemini_root: &Path,
    expected_revision: &str,
    change: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let path = mcp_config_path(gemini_root);
    update_json_toggle_config(
        &path,
        expected_revision,
        change,
        ToggleConfigLabels {
            file_label: "Antigravity mcp_config.json",
            missing_id_err: "请选择当前实例的 MCP 服务",
            invalid_enabled_err: "MCP 开关必须为布尔值",
            conflict_err: "Antigravity MCP 配置已变化，请重新读取后再保存",
            allow_jsonc: true,
        },
        None,
        authorization,
        |document, id, enabled| {
            let server = document["mcpServers"]
                .as_object_mut()
                .and_then(|map| map.get_mut(id))
                .and_then(Value::as_object_mut)
                .ok_or_else(|| ApiError::new(409, "MCP 服务已不在当前实例中，请重新读取"))?;
            if enabled {
                server.remove("disabled");
                if server.contains_key("enabled") {
                    server.insert("enabled".into(), json!(true));
                }
            } else {
                server.insert("disabled".into(), json!(true));
                if server.contains_key("enabled") {
                    server.insert("enabled".into(), json!(false));
                }
            }
            Ok(())
        },
    )
    .await
}

fn build_raw_hook_inventory_row(name: &str, val: &Value, read_only: bool) -> Value {
    let enabled = val["enabled"].as_bool().unwrap_or(true);
    let mut events = Vec::new();
    let mut rule_count = 0usize;
    for event in HOOK_EVENTS {
        if let Some(arr) = val.get(*event).and_then(Value::as_array)
            && !arr.is_empty()
        {
            events.push(*event);
            rule_count += arr.len();
        }
    }
    let description = if events.is_empty() {
        "未配置事件处理器".to_owned()
    } else {
        format!("{}（共 {} 条）", events.join("、"), rule_count)
    };
    json!({
        "id": name,
        "name": name,
        "description": description,
        "enabled": enabled,
        "canToggle": !read_only,
    })
}

/// 读取 Antigravity 用户级 `~/.gemini/config/hooks.json`（只返回具名钩子、监听事件和启停状态，不暴露 shell 命令原文）。
pub(crate) fn read_hooks_inventory(
    gemini_root: &Path,
    read_only: bool,
) -> Result<(Value, String), ApiError> {
    let path = hooks_config_path(gemini_root);
    let (text, revision) = permissions::read_file(&path)?;
    let parsed_doc: Option<Value> = if text.trim().is_empty() {
        Some(json!({}))
    } else {
        serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}'))
            .ok()
            .filter(Value::is_object)
    };
    let Some(document) = parsed_doc else {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "managed_hooks.corrupt_hooks_json_detected",
            json!({ "path": path.display().to_string() }),
        );
        return Ok((
            json!({
                "data": [],
                "enabled": Value::Null,
                "error": "Antigravity hooks.json 存在 JSON 语法损坏或非对象结构，未覆盖原文件；请先修复文件语法后再重新读取。",
                "message": "仅管理所选实例的用户级 ~/.gemini/config/hooks.json；检测到文件语法无效时自动锁定写入以保护原文件。",
            }),
            revision,
        ));
    };
    let Some(map) = document.as_object() else {
        return Err(ApiError::new(
            422,
            "Antigravity hooks.json 必须为 JSON 对象",
        ));
    };
    // 超时钩子已下线，不生成占位行；同名用户钩子仍按原生配置展示。
    let rows: Vec<(String, Value)> = map
        .iter()
        .filter(|(_, val)| val.is_object())
        .map(|(name, val)| {
            (
                name.to_ascii_lowercase(),
                build_raw_hook_inventory_row(name, val, read_only),
            )
        })
        .collect();
    let data = sort_keyed_rows(rows);
    Ok((
        json!({
            "data": data,
            "enabled": Value::Null,
            "message": "仅管理所选实例的用户级 ~/.gemini/config/hooks.json；每个具名钩子支持独立启停，插件钩子继续由插件管理。",
        }),
        revision,
    ))
}

/// 切换 `~/.gemini/config/hooks.json` 中已有具名钩子的 `enabled` 字段。
pub(crate) async fn update_hook_enabled(
    gemini_root: &Path,
    expected_revision: &str,
    change: &Value,
    wsl_write_target: Option<(&str, &str)>,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let path = hooks_config_path(gemini_root);
    update_json_toggle_config(
        &path,
        expected_revision,
        change,
        ToggleConfigLabels {
            file_label: "Antigravity hooks.json",
            missing_id_err: "请选择当前实例的钩子",
            invalid_enabled_err: "钩子开关必须为布尔值",
            conflict_err: "Antigravity 钩子配置已变化，请重新读取后再保存",
            allow_jsonc: false,
        },
        wsl_write_target,
        authorization,
        |document, id, enabled| {
            let hook = document
                .as_object_mut()
                .and_then(|map| map.get_mut(id))
                .and_then(Value::as_object_mut)
                .ok_or_else(|| ApiError::new(409, "该钩子已不在当前实例中，请重新读取"))?;
            hook.insert("enabled".into(), json!(enabled));
            Ok(())
        },
    )
    .await
}
