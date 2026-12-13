//! 跨实例统一 Skills 管理子系统的规范数据模型、边界校验与确定性目录哈希（纯函数，零 I/O）。
use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::super::ApiError;

pub(crate) const REGISTRY_VERSION: u32 = 1;
pub(crate) const MAX_SKILLS: usize = 256;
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
    /// 若 `~/.agents/skills/<id>` 本身是指向外部目录的链接（如用户外部工具创建的 Junction），删除时仅移除链接本身。
    #[serde(default)]
    pub is_external_link: bool,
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
pub(crate) struct SkillTargetMeta {
    pub skills_dir_display: String,
    pub local_skills_dir: PathBuf,
    pub config_file_path: Option<PathBuf>,
    pub claude_config_dir_override: Option<String>,
    /// 该实例是否原生直接扫描 `~/.agents/skills/`（如本机 Codex、本机 Antigravity；
    /// 启用/关闭通过原生配置文件 `config.toml` / `skills.json` 控制，而非复制或建立冗余目录链接）。
    pub reads_agents_skills: bool,
    /// 本机 `~/.agents/skills` 唯一源目录路径（用于直读扫描、禁用覆盖及 Junction 目标判定）。
    pub canonical_agents_skills_dir: Option<PathBuf>,
}

pub(crate) type SkillTarget = crate::extension_store::transport::ExtensionTarget<SkillTargetMeta>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NativeSkillEntry {
    pub enabled: bool,
    pub name: String,
    pub description: String,
    pub content_hash: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub override_disabled: bool,
    /// 当前实例目录下该条目是否为软链接 / NTFS Junction。
    pub is_link: bool,
    /// 若为链接，记录其解析后的规范目标路径（仅本机内部对账与展示用）。
    pub link_target: Option<String>,
    /// 该链接是否直接指向当前唯一源 `~/.agents/skills/<id>`（或条目本身直接来自 `~/.agents/skills/<id>`）。
    pub points_to_canonical: bool,
    /// 目标实例独立目录（如 `<codex_home>/skills/<id>`、`~/.gemini/config/skills/<id>`）中
    /// 是否存在非指向权威源目录的实体副本或外部链接（用于未纳管/差异发现与关闭时保护用户文件）。
    pub has_local_copy: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct NativeSkillsSnapshot {
    pub target: SkillTarget,
    pub available: bool,
    pub error: Option<String>,
    pub revision: String,
    /// 运行时确认该实例是否直接读取 `~/.agents/skills/`（包含本机直读及 WSL 软链共享宿主机 `.agents`）。
    pub reads_agents_skills: bool,
    pub entries: BTreeMap<String, NativeSkillEntry>,
}

impl crate::extension_store::InstanceSnapshotId for NativeSkillsSnapshot {
    fn instance_id(&self) -> &str {
        &self.target.id
    }
}

#[derive(Debug, Clone)]
pub(crate) struct SkillError {
    api: ApiError,
    pub error_code: Option<&'static str>,
    pub conflict_instance_id: Option<String>,
}

impl std::ops::Deref for SkillError {
    type Target = ApiError;

    fn deref(&self) -> &Self::Target {
        &self.api
    }
}

impl SkillError {
    pub(crate) fn new(code: u16, message: impl Into<String>) -> Self {
        Self {
            api: ApiError::new(code, message),
            error_code: None,
            conflict_instance_id: None,
        }
    }

    pub(crate) fn revision_conflict(
        instance_id: Option<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            api: ApiError::new(409, message),
            error_code: Some("revisionConflict"),
            conflict_instance_id: instance_id,
        }
    }

    pub(crate) fn outcome_unknown(message: impl Into<String>) -> Self {
        Self {
            api: ApiError::new(503, message).with_outcome_unknown(true),
            error_code: Some("outcomeUnknown"),
            conflict_instance_id: None,
        }
    }

    pub(crate) fn into_api_error(self) -> ApiError {
        self.api
    }
}

impl crate::extension_store::http::ExtensionErrorMeta for SkillError {
    fn is_cache_invalidating(&self) -> bool {
        self.error_code == Some("revisionConflict") || self.outcome_unknown
    }

    fn revision_conflict_err(instance_id: String, message: String) -> Self {
        Self::revision_conflict(Some(instance_id), message)
    }
}

impl axum::response::IntoResponse for SkillError {
    fn into_response(self) -> axum::response::Response {
        let error_code = self.error_code;
        let conflict_instance_id = self.conflict_instance_id.clone();
        crate::extension_store::http::extension_error_response(
            self.into_api_error(),
            error_code,
            conflict_instance_id,
        )
    }
}

impl From<ApiError> for SkillError {
    fn from(value: ApiError) -> Self {
        let error_code = crate::extension_store::http::api_error_code(&value);
        Self {
            api: value,
            error_code,
            conflict_instance_id: None,
        }
    }
}

pub(crate) fn is_ignored_os_file(name: &str) -> bool {
    matches!(name, ".DS_Store" | "Thumbs.db" | "desktop.ini")
}

pub(crate) fn validate_skill_id(id: &str) -> Result<(), SkillError> {
    if id.is_empty() || id.len() > 128 {
        return Err(SkillError::new(
            400,
            "Skill 目录标识长度须在 1～128 字符之间",
        ));
    }
    if id == "." || id == ".." || id.starts_with('.') {
        return Err(SkillError::new(
            400,
            "Skill 目录标识不能以点号开头或为保留路径",
        ));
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
            return Err(SkillError::new(
                400,
                "Skill 内部文件路径包含越界或非法目录段",
            ));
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
        hasher.update(if entry.is_link { b"L" } else { b"D" });
        hasher.update(b"\0");
        hasher.update(if entry.has_local_copy { b"C" } else { b"S" });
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
