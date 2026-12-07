//! 跨实例统一 Skills 管理子系统的规范数据模型、边界校验与确定性目录哈希（纯函数，零 I/O）。
use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::super::ApiError;

pub(crate) const REGISTRY_VERSION: u32 = 1;
pub(crate) const MAX_SKILLS: usize = 256;
pub(crate) const MAX_REGISTRY_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const MAX_SKILL_MD_BYTES: usize = 64 * 1024;
pub(crate) const MAX_BUNDLE_FILES: usize = 128;
pub(crate) const MAX_BUNDLE_BYTES: usize = 10 * 1024 * 1024;
pub(crate) const MAX_NAME_CHARS: usize = 128;
pub(crate) const MAX_DESC_CHARS: usize = 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillEntry {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub content_hash: String,
    pub file_count: usize,
    pub total_bytes: u64,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillRegistryDocument {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub skills: BTreeMap<String, SkillEntry>,
}

fn default_version() -> u32 {
    REGISTRY_VERSION
}

impl Default for SkillRegistryDocument {
    fn default() -> Self {
        Self {
            version: REGISTRY_VERSION,
            skills: BTreeMap::new(),
        }
    }
}

/// 完整 Skill 目录包（规范相对路径 -> 文件字节），必须包含顶层 `SKILL.md`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SkillBundle {
    pub files: BTreeMap<String, Vec<u8>>,
}

impl SkillBundle {
    pub(crate) fn skill_md_text(&self) -> Result<String, SkillError> {
        let bytes = self
            .files
            .get("SKILL.md")
            .ok_or_else(|| SkillError::new(422, "Skill 目录缺少必需的 SKILL.md 文件"))?;
        if bytes.len() > MAX_SKILL_MD_BYTES {
            return Err(SkillError::new(413, "SKILL.md 超过 64 KiB 上限"));
        }
        String::from_utf8(bytes.clone())
            .map_err(|_| SkillError::new(422, "SKILL.md 需要使用 UTF-8 编码"))
    }

    pub(crate) fn total_bytes(&self) -> u64 {
        self.files.values().map(|v| v.len() as u64).sum()
    }
}

#[derive(Debug, Clone)]
pub(crate) struct SkillTarget {
    pub id: String,
    pub name: String,
    pub backend: String,
    pub label: String,
    pub environment_id: String,
    pub distribution: String,
    pub user: String,
    pub is_wsl: bool,
    pub hidden_in_sidebar: bool,
    pub skills_dir_display: String,
    pub local_skills_dir: PathBuf,
    pub config_file_path: Option<PathBuf>,
    pub claude_config_dir_override: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NativeSkillEntry {
    pub enabled: bool,
    pub name: String,
    pub description: String,
    pub content_hash: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub override_disabled: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct NativeSkillsSnapshot {
    pub target: SkillTarget,
    pub available: bool,
    pub error: Option<String>,
    pub revision: String,
    pub entries: BTreeMap<String, NativeSkillEntry>,
}

#[derive(Debug, Clone)]
pub(crate) struct SkillError {
    pub code: u16,
    pub message: String,
    pub error_code: Option<&'static str>,
    pub conflict_instance_id: Option<String>,
    pub outcome_unknown: bool,
}

impl SkillError {
    pub(crate) fn new(code: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            error_code: None,
            conflict_instance_id: None,
            outcome_unknown: false,
        }
    }

    pub(crate) fn revision_conflict(
        instance_id: Option<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: 409,
            message: message.into(),
            error_code: Some("revisionConflict"),
            conflict_instance_id: instance_id,
            outcome_unknown: false,
        }
    }

    pub(crate) fn outcome_unknown(message: impl Into<String>) -> Self {
        Self {
            code: 503,
            message: message.into(),
            error_code: Some("outcomeUnknown"),
            conflict_instance_id: None,
            outcome_unknown: true,
        }
    }
}

impl From<ApiError> for SkillError {
    fn from(value: ApiError) -> Self {
        Self {
            code: value.code,
            message: value.message,
            error_code: if value.code == 409 {
                Some("revisionConflict")
            } else if value.outcome_unknown {
                Some("outcomeUnknown")
            } else {
                None
            },
            conflict_instance_id: None,
            outcome_unknown: value.outcome_unknown,
        }
    }
}

pub(crate) fn is_ignored_os_file(name: &str) -> bool {
    matches!(name, ".DS_Store" | "Thumbs.db" | "desktop.ini")
}

pub(crate) fn validate_skill_id(id: &str) -> Result<(), SkillError> {
    if id.is_empty() || id.len() > 128 {
        return Err(SkillError::new(400, "Skill 目录标识长度须在 1～128 字符之间"));
    }
    if id == "." || id == ".." || id.starts_with('.') {
        return Err(SkillError::new(400, "Skill 目录标识不能以点号开头或为保留路径"));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(SkillError::new(
            400,
            "Skill 目录标识仅允许字母、数字及 - _ . 字符",
        ));
    }
    let upper = id.to_ascii_uppercase();
    if is_windows_reserved_name(&upper) {
        return Err(SkillError::new(400, "Skill 目录标识不能使用系统保留名称"));
    }
    Ok(())
}

fn is_windows_reserved_name(upper: &str) -> bool {
    let stem = upper.split('.').next().unwrap_or(upper);
    matches!(
        stem,
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub(crate) fn validate_relative_file_path(rel: &str) -> Result<(), SkillError> {
    if rel.is_empty() || rel.len() > 240 {
        return Err(SkillError::new(400, "Skill 内部文件路径长度无效"));
    }
    if rel.starts_with('/')
        || rel.ends_with('/')
        || rel.contains('\\')
        || rel.contains(':')
        || rel.chars().any(char::is_control)
    {
        return Err(SkillError::new(400, "Skill 内部文件路径包含非法字符"));
    }
    for segment in rel.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." || segment == ".git" {
            return Err(SkillError::new(400, "Skill 内部文件路径包含越界或非法目录段"));
        }
        if is_windows_reserved_name(&segment.to_ascii_uppercase()) {
            return Err(SkillError::new(400, "Skill 内部文件名不能使用系统保留名称"));
        }
    }
    Ok(())
}

pub(crate) fn validate_bundle(bundle: &SkillBundle) -> Result<(), SkillError> {
    if bundle.files.is_empty() || !bundle.files.contains_key("SKILL.md") {
        return Err(SkillError::new(422, "Skill 必须包含顶层 SKILL.md 文件"));
    }
    if bundle.files.len() > MAX_BUNDLE_FILES {
        return Err(SkillError::new(
            413,
            format!("单个 Skill 文件数不能超过 {MAX_BUNDLE_FILES} 个"),
        ));
    }
    let mut total: usize = 0;
    for (rel, bytes) in &bundle.files {
        validate_relative_file_path(rel)?;
        total = total.saturating_add(bytes.len());
        if total > MAX_BUNDLE_BYTES {
            return Err(SkillError::new(413, "单个 Skill 总大小超过 10 MiB 上限"));
        }
    }
    let _ = bundle.skill_md_text()?;
    Ok(())
}

pub(crate) fn validate_entry(entry: &SkillEntry) -> Result<(), SkillError> {
    validate_skill_id(&entry.id)?;
    let name = entry.name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(SkillError::new(400, "Skill 显示名称长度或格式无效"));
    }
    if entry.description.chars().count() > MAX_DESC_CHARS
        || entry
            .description
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err(SkillError::new(400, "Skill 描述超过上限或包含非法控制字符"));
    }
    if entry.content_hash.len() != 64 || !entry.content_hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(SkillError::new(400, "Skill 内容哈希无效"));
    }
    Ok(())
}

pub(crate) fn validate_document(doc: &SkillRegistryDocument) -> Result<(), SkillError> {
    if doc.skills.len() > MAX_SKILLS {
        return Err(SkillError::new(
            400,
            format!("统一 Skill 数量超过上限（最多 {MAX_SKILLS} 个）"),
        ));
    }
    let mut seen_lower = std::collections::HashSet::with_capacity(doc.skills.len());
    for (key, entry) in &doc.skills {
        if key != &entry.id {
            return Err(SkillError::new(400, "Skill 仓库键名与条目标识不一致"));
        }
        if !seen_lower.insert(key.to_ascii_lowercase()) {
            return Err(SkillError::new(
                409,
                format!("Skill 目录标识「{key}」与已有条目存在大小写冲突"),
            ));
        }
        validate_entry(entry)?;
    }
    Ok(())
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// 跨平台（Windows Rust / WSL Python）完全一致的目录树确定性内容哈希。
pub(crate) fn compute_bundle_hash(files: &BTreeMap<String, Vec<u8>>) -> String {
    let mut hasher = Sha256::new();
    for (rel, bytes) in files {
        let base = rel.rsplit('/').next().unwrap_or(rel);
        if is_ignored_os_file(base) {
            continue;
        }
        let file_hex = sha256_hex(bytes);
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        hasher.update(bytes.len().to_string().as_bytes());
        hasher.update(b"\0");
        hasher.update(file_hex.as_bytes());
        hasher.update(b"\n");
    }
    format!("{:x}", hasher.finalize())
}

/// 计算单实例 Skills 目录及关联覆盖配置的确定性快照版本号（CAS 用）。
pub(crate) fn compute_dir_revision(
    entries: &BTreeMap<String, NativeSkillEntry>,
    config_rev_tag: &str,
) -> String {
    let mut hasher = Sha256::new();
    for (id, entry) in entries {
        hasher.update(id.as_bytes());
        hasher.update(b"\0");
        hasher.update(if entry.enabled { b"1" } else { b"0" });
        hasher.update(b"\0");
        hasher.update(entry.content_hash.as_bytes());
        hasher.update(b"\n");
    }
    hasher.update(b"\0cfg:");
    hasher.update(config_rev_tag.as_bytes());
    format!("{:x}", hasher.finalize())
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
