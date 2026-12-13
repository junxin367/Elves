//! Elves 唯一 Skills 源目录持久层（用户要求：唯一实体数据默认保存在 `~/.agents/skills/<id>/`）。
//!
//! 职责边界：
//! - `~/.agents/skills/` 直接作为唯一权威源目录，实时扫描生成规范列表与 CAS 修订号，避免索引与磁盘脱节；
//! - 若历史版本在 `<state_dir>/skills/` 遗留过旧副本，首次读取时自动将 `~/.agents/skills/` 尚不存在的目录无损迁入；
//! - 支持识别 `~/.agents/skills/` 下的普通目录与用户已有外部链接（如外部工具创建的 Junction），删除外部链接时只移除链接本身；
//! - 写操作前持有跨进程 `fs2` 独占锁、校验 `expectedRevision` CAS，写盘采用同级临时目录原子替换。
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::UNIX_EPOCH;

use fs2::FileExt;
use sha2::{Digest, Sha256};

use super::frontmatter::parse_skill_frontmatter;
use super::link::{is_link_or_reparse, read_link_target, remove_link_only};
use super::model::{
    MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_DESC_CHARS, MAX_NAME_CHARS, MAX_SKILL_MD_BYTES,
    SkillBundle, SkillEntry, SkillError, SkillRegistryDocument, is_ignored_os_file,
    validate_bundle, validate_relative_file_path, validate_skill_id,
};
use crate::{HarnessAuthorization, preferences};

const MAX_SKILL_DIR_CACHE_ENTRIES: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileFingerprint {
    rel: String,
    size: u64,
    mtime_ns: u128,
}

#[derive(Debug, Clone)]
pub(crate) struct SkillDirSummary {
    pub parsed_name: String,
    pub parsed_description: String,
    pub content_hash: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
struct CachedSkillDirSummary {
    fingerprint: Vec<FileFingerprint>,
    summary: SkillDirSummary,
}

static SKILL_DIR_CACHE: OnceLock<RwLock<HashMap<PathBuf, CachedSkillDirSummary>>> = OnceLock::new();

fn skill_dir_cache() -> &'static RwLock<HashMap<PathBuf, CachedSkillDirSummary>> {
    SKILL_DIR_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

pub(crate) fn invalidate_skill_dir_cache(dir: &Path) {
    if let Ok(mut guard) = skill_dir_cache().write() {
        guard.remove(dir);
        if let Ok(canonical) = fs::canonicalize(dir) {
            guard.remove(&canonical);
        }
    }
}

fn modified_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn resolve_skill_dir_allow_root_link(dir: &Path) -> Result<PathBuf, SkillError> {
    if is_link_or_reparse(dir) {
        let target = read_link_target(dir)
            .ok_or_else(|| SkillError::new(404, "Skill 链接目标无效或已失效"))?;
        let canonical = fs::canonicalize(&target)
            .map_err(|_| SkillError::new(404, "Skill 链接目标目录不存在（断链）"))?;
        let target_meta =
            fs::metadata(&canonical).map_err(|_| SkillError::new(404, "Skill 链接目标不可访问"))?;
        if !target_meta.is_dir() {
            return Err(SkillError::new(403, "Skill 链接目标不是目录"));
        }
        Ok(canonical)
    } else {
        let meta = fs::symlink_metadata(dir)
            .map_err(|_| SkillError::new(404, "未找到指定的 Skill 目录"))?;
        if !meta.is_dir() {
            return Err(SkillError::new(403, "Skill 路径不是目录"));
        }
        Ok(fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()))
    }
}

fn walk_fingerprint_dir(
    current: &Path,
    prefix: &str,
    files: &mut BTreeMap<String, (PathBuf, u64, u128)>,
    total_bytes: &mut u64,
) -> Result<(), SkillError> {
    let entries =
        fs::read_dir(current).map_err(|_| SkillError::new(503, "无法枚举 Skill 目录内容"))?;
    let mut children: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_ignored_os_file(&name) || name == ".git" {
            continue;
        }
        children.push((name, entry.path()));
    }
    children.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, path) in children {
        let meta = fs::symlink_metadata(&path)
            .map_err(|_| SkillError::new(503, "无法读取 Skill 内部文件属性"))?;
        if is_link_or_reparse(&path) {
            return Err(SkillError::new(
                403,
                format!("Skill 内包含符号链接或重解析点（{name}），已拒绝读取"),
            ));
        }
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if meta.is_dir() {
            walk_fingerprint_dir(&path, &rel, files, total_bytes)?;
        } else if meta.is_file() {
            validate_relative_file_path(&rel)?;
            if files.len() >= MAX_BUNDLE_FILES {
                return Err(SkillError::new(
                    413,
                    format!("单个 Skill 文件数超过 {MAX_BUNDLE_FILES} 个上限"),
                ));
            }
            let size = meta.len();
            if size as usize > MAX_BUNDLE_BYTES {
                return Err(SkillError::new(413, "单个 Skill 文件超出 10 MiB 大小上限"));
            }
            *total_bytes = total_bytes.saturating_add(size);
            if *total_bytes as usize > MAX_BUNDLE_BYTES {
                return Err(SkillError::new(413, "单个 Skill 总大小超过 10 MiB 上限"));
            }
            files.insert(rel, (path, size, modified_ns(&meta)));
        }
    }
    Ok(())
}

/// 基于文件树元数据指纹（路径/大小/修改时间）增量摘要单个 Skill 目录：
/// 未变动时仅 stat 不读文件内容、不重算 SHA-256；变动时流式计算与 `compute_bundle_hash` 逐字节一致的哈希。
pub(crate) fn summarize_dir_allow_root_link(
    dir: &Path,
) -> Result<(PathBuf, SkillDirSummary), SkillError> {
    let resolved = resolve_skill_dir_allow_root_link(dir)?;
    let mut files = BTreeMap::new();
    let mut total_bytes: u64 = 0;
    walk_fingerprint_dir(&resolved, "", &mut files, &mut total_bytes)?;

    let Some((skill_md_size, skill_md_mtime_ns)) = files
        .get("SKILL.md")
        .map(|(_, size, mtime)| (*size, *mtime))
    else {
        return Err(SkillError::new(422, "Skill 目录缺少必需的 SKILL.md 文件"));
    };
    if skill_md_size as usize > MAX_SKILL_MD_BYTES {
        return Err(SkillError::new(413, "SKILL.md 超过 64 KiB 上限"));
    }

    let fingerprint: Vec<FileFingerprint> = files
        .iter()
        .map(|(rel, (_, size, mtime_ns))| FileFingerprint {
            rel: rel.clone(),
            size: *size,
            mtime_ns: *mtime_ns,
        })
        .collect();

    if let Ok(guard) = skill_dir_cache().read()
        && let Some(cached) = guard.get(&resolved)
        && cached.fingerprint == fingerprint
    {
        return Ok((resolved, cached.summary.clone()));
    }

    let mut bundle_hasher = Sha256::new();
    let mut parsed_name = String::new();
    let mut parsed_description = String::new();
    let mut actual_total_bytes: u64 = 0;
    let mut chunk_buf = [0u8; 32 * 1024];

    for (rel, (path, _, _)) in &files {
        let base = rel.rsplit('/').next().unwrap_or(rel);
        if rel == "SKILL.md" {
            let bytes =
                fs::read(path).map_err(|_| SkillError::new(503, "无法读取 Skill 文件 SKILL.md"))?;
            if bytes.len() > MAX_SKILL_MD_BYTES {
                return Err(SkillError::new(413, "SKILL.md 超过 64 KiB 上限"));
            }
            actual_total_bytes = actual_total_bytes.saturating_add(bytes.len() as u64);
            if actual_total_bytes as usize > MAX_BUNDLE_BYTES {
                return Err(SkillError::new(413, "单个 Skill 总大小超过 10 MiB 上限"));
            }
            let md_text = String::from_utf8(bytes.clone())
                .map_err(|_| SkillError::new(422, "SKILL.md 需要使用 UTF-8 编码"))?;
            let (name, desc) = parse_skill_frontmatter(&md_text);
            parsed_name = name;
            parsed_description = desc;
            if !is_ignored_os_file(base) {
                let mut fh = Sha256::new();
                fh.update(&bytes);
                let file_hex = format!("{:x}", fh.finalize());
                bundle_hasher.update(rel.as_bytes());
                bundle_hasher.update(b"\0");
                bundle_hasher.update(bytes.len().to_string().as_bytes());
                bundle_hasher.update(b"\0");
                bundle_hasher.update(file_hex.as_bytes());
                bundle_hasher.update(b"\n");
            }
        } else {
            let mut file = File::open(path)
                .map_err(|_| SkillError::new(503, format!("无法读取 Skill 文件 {rel}")))?;
            let mut fh = Sha256::new();
            let mut file_len: usize = 0;
            loop {
                let n = file
                    .read(&mut chunk_buf)
                    .map_err(|_| SkillError::new(503, format!("无法读取 Skill 文件 {rel}")))?;
                if n == 0 {
                    break;
                }
                file_len = file_len.saturating_add(n);
                actual_total_bytes = actual_total_bytes.saturating_add(n as u64);
                if file_len > MAX_BUNDLE_BYTES || actual_total_bytes as usize > MAX_BUNDLE_BYTES {
                    return Err(SkillError::new(413, "单个 Skill 总大小超过 10 MiB 上限"));
                }
                fh.update(&chunk_buf[..n]);
            }
            if !is_ignored_os_file(base) {
                let file_hex = format!("{:x}", fh.finalize());
                bundle_hasher.update(rel.as_bytes());
                bundle_hasher.update(b"\0");
                bundle_hasher.update(file_len.to_string().as_bytes());
                bundle_hasher.update(b"\0");
                bundle_hasher.update(file_hex.as_bytes());
                bundle_hasher.update(b"\n");
            }
        }
    }

    let updated_at = if skill_md_mtime_ns > 0 {
        (skill_md_mtime_ns / 1_000_000) as i64
    } else {
        elves_core::now_ms_i64()
    };
    let summary = SkillDirSummary {
        parsed_name,
        parsed_description,
        content_hash: format!("{:x}", bundle_hasher.finalize()),
        file_count: files.len(),
        total_bytes: actual_total_bytes,
        updated_at,
    };

    if let Ok(mut guard) = skill_dir_cache().write() {
        if guard.len() >= MAX_SKILL_DIR_CACHE_ENTRIES && !guard.contains_key(&resolved) {
            guard.clear();
        }
        guard.insert(
            resolved.clone(),
            CachedSkillDirSummary {
                fingerprint,
                summary: summary.clone(),
            },
        );
    }

    Ok((resolved, summary))
}

pub(crate) fn legacy_registry_path(state_dir: &Path) -> PathBuf {
    state_dir.join("skills-registry.json")
}

pub(crate) fn legacy_skills_root(state_dir: &Path) -> PathBuf {
    state_dir.join("skills")
}

/// 解析本机唯一的 `.agents/skills` 源目录（用户要求默认位于 `~/.agents/skills`）。
pub(crate) fn canonical_skills_root(
    environments: &[preferences::Environment],
) -> Result<PathBuf, SkillError> {
    if let Some(home) = environments
        .iter()
        .find(|e| e.distribution.is_empty() && !e.home.trim().is_empty())
        .map(|e| PathBuf::from(e.home.trim()))
        && home.is_absolute()
    {
        return Ok(home.join(".agents").join("skills"));
    }
    if let Some(base) = directories::BaseDirs::new() {
        return Ok(base.home_dir().join(".agents").join("skills"));
    }
    Err(SkillError::new(
        503,
        "无法解析本机用户主目录以定位 ~/.agents/skills",
    ))
}

pub(crate) fn skill_dir(canonical_root: &Path, id: &str) -> PathBuf {
    canonical_root.join(id)
}

fn registry_lock_path(state_dir: &Path) -> PathBuf {
    state_dir.join("skills-registry.lock")
}

fn lock_registry(state_dir: &Path) -> Result<File, SkillError> {
    fs::create_dir_all(state_dir).map_err(|_| SkillError::new(503, "无法创建 Skills 锁目录"))?;
    let path = registry_lock_path(state_dir);
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|_| SkillError::new(503, "无法打开统一 Skills 仓库锁文件"))?;
    file.lock_exclusive()
        .map_err(|_| SkillError::new(503, "无法获取统一 Skills 仓库独占锁"))?;
    Ok(file)
}

/// 将早期版本保存在 `<state_dir>/skills/<id>` 的旧副本无损迁入 `~/.agents/skills/<id>`（绝不覆盖同名已有目录）。
pub(crate) fn migrate_legacy_store_if_needed(state_dir: &Path, canonical_root: &Path) {
    let legacy_root = legacy_skills_root(state_dir);
    let Ok(meta) = fs::symlink_metadata(&legacy_root) else {
        return;
    };
    if is_link_or_reparse(&legacy_root) || !meta.is_dir() {
        return;
    }
    let Ok(_lock) = lock_registry(state_dir) else {
        return;
    };
    let Ok(entries) = fs::read_dir(&legacy_root) else {
        return;
    };
    let mut remaining = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || validate_skill_id(&name).is_err() {
            remaining += 1;
            continue;
        }
        let src = entry.path();
        let dest = canonical_root.join(&name);
        if fs::symlink_metadata(&dest).is_ok() {
            // ~/.agents/skills 中已存在同名目录时以 ~/.agents/skills 为准，清理旧副本。
            let _ = remove_dir_safe(&legacy_root, &name);
            continue;
        }
        if let Ok(bundle) = read_dir_bundle(&src)
            && write_dir_bundle_atomic(canonical_root, &name, &bundle).is_ok()
        {
            let _ = remove_dir_safe(&legacy_root, &name);
        } else {
            remaining += 1;
        }
    }
    if remaining == 0 {
        let _ = fs::remove_dir(&legacy_root);
        let _ = fs::remove_file(legacy_registry_path(state_dir));
    }
}

/// 根据唯一源目录内全部 Skill 计算确定性版本号（CAS 用）。
pub(crate) fn compute_canonical_revision(doc: &SkillRegistryDocument) -> String {
    let mut hasher = Sha256::new();
    for (id, entry) in &doc.skills {
        hasher.update(id.as_bytes());
        hasher.update(b"\0");
        hasher.update(entry.content_hash.as_bytes());
        hasher.update(b"\0");
        hasher.update(if entry.is_external_link { b"L" } else { b"D" });
        hasher.update(b"\n");
    }
    format!("{:x}", hasher.finalize())
}

/// 直接扫描 `~/.agents/skills/` 唯一源目录，构建规范文档、确定性 CAS 版本号及各 Skill 的真实规范路径映射。
pub(crate) fn scan_canonical_store_with_paths(
    canonical_root: &Path,
) -> Result<(SkillRegistryDocument, String, BTreeMap<String, PathBuf>), SkillError> {
    let mut doc = SkillRegistryDocument::default();
    let mut resolved_paths = BTreeMap::new();
    match fs::symlink_metadata(canonical_root) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let rev = compute_canonical_revision(&doc);
            return Ok((doc, rev, resolved_paths));
        }
        Err(_) => {
            return Err(SkillError::new(
                403,
                format!("无法读取唯一 Skills 源目录 {}", canonical_root.display()),
            ));
        }
        Ok(meta) => {
            // 放行 ~/.agents/skills 自身为普通目录或指向合法本地目录的链接。
            let is_dir = if is_link_or_reparse(canonical_root) {
                fs::metadata(canonical_root).is_ok_and(|m| m.is_dir())
            } else {
                meta.is_dir()
            };
            if !is_dir {
                return Err(SkillError::new(
                    403,
                    format!("Skills 源路径不是有效目录：{}", canonical_root.display()),
                ));
            }
        }
    }

    let read_dir = fs::read_dir(canonical_root)
        .map_err(|_| SkillError::new(403, "无法枚举 ~/.agents/skills 源目录"))?;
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

    let mut seen_lower = std::collections::HashSet::new();
    for (id, path) in children {
        if id.starts_with('.') || validate_skill_id(&id).is_err() {
            continue;
        }
        if !seen_lower.insert(id.to_ascii_lowercase()) {
            continue;
        }
        let is_external_link = is_link_or_reparse(&path);
        let Ok((resolved, summary)) = summarize_dir_allow_root_link(&path) else {
            continue;
        };
        let name = if summary.parsed_name.is_empty() {
            id.clone()
        } else {
            summary.parsed_name.chars().take(MAX_NAME_CHARS).collect()
        };
        let description: String = summary
            .parsed_description
            .chars()
            .take(MAX_DESC_CHARS)
            .collect();
        resolved_paths.insert(id.clone(), resolved);
        doc.skills.insert(
            id.clone(),
            SkillEntry {
                id,
                name,
                description,
                content_hash: summary.content_hash,
                file_count: summary.file_count,
                total_bytes: summary.total_bytes,
                updated_at: summary.updated_at,
                is_external_link,
            },
        );
    }

    let rev = compute_canonical_revision(&doc);
    Ok((doc, rev, resolved_paths))
}

/// 直接扫描 `~/.agents/skills/` 唯一源目录，构建规范文档与确定性 CAS 版本号。
pub(crate) fn scan_canonical_store(
    canonical_root: &Path,
) -> Result<(SkillRegistryDocument, String), SkillError> {
    let (doc, rev, _) = scan_canonical_store_with_paths(canonical_root)?;
    Ok((doc, rev))
}

/// 在授权与跨进程文件锁保护下执行 `~/.agents/skills/` 的 CAS 变更（先核对 `expected_revision`，再执行闭包的磁盘写入）。
pub(crate) async fn mutate_canonical_checked<F, T>(
    state_dir: &Path,
    canonical_root: &Path,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
    mutate: F,
) -> Result<(T, SkillRegistryDocument, String), SkillError>
where
    F: FnOnce(&SkillRegistryDocument, &Path) -> Result<T, SkillError> + Send + 'static,
    T: Send + 'static,
{
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    let state_dir_owned = state_dir.to_path_buf();
    let canonical_owned = canonical_root.to_path_buf();
    let expected_owned = expected_revision.to_owned();
    let result = permit.commit(
        move || -> anyhow::Result<Result<(T, SkillRegistryDocument, String), SkillError>> {
            let _lock = match lock_registry(&state_dir_owned) {
                Ok(lock) => lock,
                Err(err) => return Ok(Err(err)),
            };
            let (doc, current_rev) = match scan_canonical_store(&canonical_owned) {
                Ok(pair) => pair,
                Err(err) => return Ok(Err(err)),
            };
            if expected_owned.is_empty() || current_rev != expected_owned {
                return Ok(Err(SkillError::revision_conflict(
                    None,
                    "~/.agents/skills 源目录已被其他操作更新，请重新读取核对后再保存",
                )));
            }
            let value = match mutate(&doc, &canonical_owned) {
                Ok(v) => v,
                Err(err) => return Ok(Err(err)),
            };
            let (doc_after, rev_after) = match scan_canonical_store(&canonical_owned) {
                Ok(pair) => pair,
                Err(err) => return Ok(Err(err)),
            };
            Ok(Ok((value, doc_after, rev_after)))
        },
    );
    match result {
        Ok(inner) => inner,
        Err(err) => Err(super::super::authorization_error(err).into()),
    }
}

/* ============================================================================
规范 Skill 目录树读写与安全原子替换
============================================================================ */

/// 递归读取指定 Skill 实体目录包（顶层与内部均拒绝符号链接/重解析点）。
pub(crate) fn read_dir_bundle(dir: &Path) -> Result<SkillBundle, SkillError> {
    let meta =
        fs::symlink_metadata(dir).map_err(|_| SkillError::new(404, "未找到指定的 Skill 目录"))?;
    if is_link_or_reparse(dir) || !meta.is_dir() {
        return Err(SkillError::new(
            403,
            "Skill 目录必须为普通目录，拒绝读取符号链接或重解析点",
        ));
    }
    let mut files = BTreeMap::new();
    let mut total_bytes: usize = 0;
    walk_bundle_dir(dir, "", &mut files, &mut total_bytes)?;
    let bundle = SkillBundle { files };
    validate_bundle(&bundle)?;
    Ok(bundle)
}

/// 递归读取 Skill 目录包：允许顶层目录本身是指向合法实体目录的软链/Junction（用于读取实例链接与外部链接型 Skill），
/// 进入真实目录内部后仍拒绝嵌套符号链接以防范循环链接或越界读取。
pub(crate) fn read_dir_bundle_allow_root_link(dir: &Path) -> Result<SkillBundle, SkillError> {
    let resolved = if is_link_or_reparse(dir) {
        let target = read_link_target(dir)
            .ok_or_else(|| SkillError::new(404, "Skill 链接目标无效或已失效"))?;
        let canonical = fs::canonicalize(&target)
            .map_err(|_| SkillError::new(404, "Skill 链接目标目录不存在（断链）"))?;
        let target_meta =
            fs::metadata(&canonical).map_err(|_| SkillError::new(404, "Skill 链接目标不可访问"))?;
        if !target_meta.is_dir() {
            return Err(SkillError::new(403, "Skill 链接目标不是目录"));
        }
        canonical
    } else {
        let meta = fs::symlink_metadata(dir)
            .map_err(|_| SkillError::new(404, "未找到指定的 Skill 目录"))?;
        if !meta.is_dir() {
            return Err(SkillError::new(403, "Skill 路径不是目录"));
        }
        dir.to_path_buf()
    };
    let mut files = BTreeMap::new();
    let mut total_bytes: usize = 0;
    walk_bundle_dir(&resolved, "", &mut files, &mut total_bytes)?;
    let bundle = SkillBundle { files };
    validate_bundle(&bundle)?;
    Ok(bundle)
}

fn walk_bundle_dir(
    current: &Path,
    prefix: &str,
    files: &mut BTreeMap<String, Vec<u8>>,
    total_bytes: &mut usize,
) -> Result<(), SkillError> {
    let entries =
        fs::read_dir(current).map_err(|_| SkillError::new(503, "无法枚举 Skill 目录内容"))?;
    let mut children: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_ignored_os_file(&name) || name == ".git" {
            continue;
        }
        children.push((name, entry.path()));
    }
    children.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, path) in children {
        let meta = fs::symlink_metadata(&path)
            .map_err(|_| SkillError::new(503, "无法读取 Skill 内部文件属性"))?;
        if is_link_or_reparse(&path) {
            return Err(SkillError::new(
                403,
                format!("Skill 内包含符号链接或重解析点（{name}），已拒绝读取"),
            ));
        }
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if meta.is_dir() {
            walk_bundle_dir(&path, &rel, files, total_bytes)?;
        } else if meta.is_file() {
            validate_relative_file_path(&rel)?;
            if files.len() >= MAX_BUNDLE_FILES {
                return Err(SkillError::new(
                    413,
                    format!("单个 Skill 文件数超过 {MAX_BUNDLE_FILES} 个上限"),
                ));
            }
            if meta.len() as usize > MAX_BUNDLE_BYTES {
                return Err(SkillError::new(413, "单个 Skill 文件超出 10 MiB 大小上限"));
            }
            let bytes = fs::read(&path)
                .map_err(|_| SkillError::new(503, format!("无法读取 Skill 文件 {rel}")))?;
            *total_bytes = total_bytes.saturating_add(bytes.len());
            if *total_bytes > MAX_BUNDLE_BYTES {
                return Err(SkillError::new(413, "单个 Skill 总大小超过 10 MiB 上限"));
            }
            files.insert(rel, bytes);
        }
    }
    Ok(())
}

/// 将完整 Skill 包原子写入目标父目录下的 `<id>` 子目录（先写临时目录再安全替换，绝不覆写符号链接）。
pub(crate) fn write_dir_bundle_atomic(
    parent_dir: &Path,
    id: &str,
    bundle: &SkillBundle,
) -> Result<(), SkillError> {
    validate_skill_id(id)?;
    validate_bundle(bundle)?;
    fs::create_dir_all(parent_dir)
        .map_err(|_| SkillError::new(503, "无法创建目标 Skills 根目录"))?;
    if is_link_or_reparse(parent_dir) {
        return Err(SkillError::new(
            403,
            "目标 Skills 根目录为符号链接或重解析点，已拒绝写入",
        ));
    }
    let target = parent_dir.join(id);
    if let Ok(meta) = fs::symlink_metadata(&target)
        && (is_link_or_reparse(&target) || !meta.is_dir())
    {
        return Err(SkillError::new(
            403,
            format!("目标 Skill 路径 {id} 非普通目录或为符号链接，已拒绝覆盖"),
        ));
    }

    let staging = parent_dir.join(format!(".elves-skill-stage-{}.tmp", uuid::Uuid::new_v4()));
    let backup = parent_dir.join(format!(".elves-skill-old-{}.tmp", uuid::Uuid::new_v4()));
    let stage_res = (|| -> Result<(), SkillError> {
        fs::create_dir(&staging)
            .map_err(|_| SkillError::new(503, "无法创建 Skill 临时暂存目录"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&staging, fs::Permissions::from_mode(0o700));
        }
        for (rel, bytes) in &bundle.files {
            let dest = staging.join(rel);
            if let Some(dir) = dest.parent() {
                fs::create_dir_all(dir)
                    .map_err(|_| SkillError::new(503, "无法创建 Skill 内部子目录"))?;
            }
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts
                .open(&dest)
                .map_err(|_| SkillError::new(503, format!("无法写入 Skill 文件 {rel}")))?;
            file.write_all(bytes)
                .and_then(|_| file.sync_all())
                .map_err(|_| SkillError::new(503, format!("写入 Skill 文件 {rel} 失败")))?;
        }
        Ok(())
    })();
    if let Err(err) = stage_res {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    let had_target = target.exists();
    if had_target && fs::rename(&target, &backup).is_err() {
        let _ = fs::remove_dir_all(&staging);
        return Err(SkillError::new(
            503,
            format!("目标 Skill 目录 {id} 正在被占用，无法安全替换"),
        ));
    }
    if fs::rename(&staging, &target).is_err() {
        if had_target {
            let _ = fs::rename(&backup, &target);
        }
        let _ = fs::remove_dir_all(&staging);
        return Err(SkillError::new(503, format!("保存 Skill 目录 {id} 失败")));
    }
    if had_target {
        let _ = fs::remove_dir_all(&backup);
    }
    invalidate_skill_dir_cache(&target);
    Ok(())
}

/// 原子覆写指定目录中的 `SKILL.md` 文件本身（用于编辑外部链接型 Skill 时不破坏其外层链接与附带文件）。
fn write_skill_md_in_place(dir: &Path, bytes: &[u8]) -> Result<(), SkillError> {
    let target = dir.join("SKILL.md");
    if let Ok(meta) = fs::symlink_metadata(&target)
        && (is_link_or_reparse(&target) || !meta.is_file())
    {
        return Err(SkillError::new(
            403,
            "SKILL.md 为符号链接或非普通文件，已拒绝覆写",
        ));
    }
    crate::settings::atomic_write(&target, bytes)
        .map_err(|_| SkillError::new(503, "保存 SKILL.md 失败"))?;
    invalidate_skill_dir_cache(dir);
    Ok(())
}

/// 安全移除目标父目录下的 `<id>` 普通实体目录。
pub(crate) fn remove_dir_safe(parent_dir: &Path, id: &str) -> Result<(), SkillError> {
    validate_skill_id(id)?;
    let target = parent_dir.join(id);
    match fs::symlink_metadata(&target) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(SkillError::new(503, format!("无法访问 Skill 目录 {id}"))),
        Ok(meta) => {
            if is_link_or_reparse(&target) || !meta.is_dir() {
                return Err(SkillError::new(
                    403,
                    format!("目标 Skill 路径 {id} 为符号链接或非目录，已拒绝删除"),
                ));
            }
            fs::remove_dir_all(&target)
                .map_err(|_| SkillError::new(503, format!("移除 Skill 目录 {id} 失败")))?;
            invalidate_skill_dir_cache(&target);
            Ok(())
        }
    }
}

pub(crate) fn read_canonical_bundle(
    canonical_root: &Path,
    id: &str,
) -> Result<SkillBundle, SkillError> {
    validate_skill_id(id)?;
    read_dir_bundle_allow_root_link(&skill_dir(canonical_root, id))
}

pub(crate) fn write_canonical_bundle(
    canonical_root: &Path,
    id: &str,
    bundle: &SkillBundle,
) -> Result<(), SkillError> {
    validate_skill_id(id)?;
    validate_bundle(bundle)?;
    let target = skill_dir(canonical_root, id);
    if is_link_or_reparse(&target) {
        // 外部链接型 Skill（例如 ~/.agents/skills/ego-browser -> 外部目录）仅原位更新 SKILL.md，不破坏外层链接。
        let resolved = read_link_target(&target)
            .and_then(|p| fs::canonicalize(p).ok())
            .filter(|p| p.is_dir())
            .ok_or_else(|| SkillError::new(404, format!("外部链接 Skill「{id}」目标目录无效")))?;
        let md = bundle
            .files
            .get("SKILL.md")
            .ok_or_else(|| SkillError::new(422, "Skill 必须包含 SKILL.md"))?;
        return write_skill_md_in_place(&resolved, md);
    }
    write_dir_bundle_atomic(canonical_root, id, bundle)
}

pub(crate) fn remove_canonical_bundle(canonical_root: &Path, id: &str) -> Result<(), SkillError> {
    validate_skill_id(id)?;
    let target = skill_dir(canonical_root, id);
    if is_link_or_reparse(&target) {
        // 保护外部目录：删除外部链接型 Skill 时仅移除 ~/.agents/skills/<id> 链接本身。
        return remove_link_only(&target);
    }
    remove_dir_safe(canonical_root, id)
}
