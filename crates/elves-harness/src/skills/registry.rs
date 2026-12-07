//! Elves 统一 Skills 仓库持久层（`<state_dir>/skills-registry.json` + `<state_dir>/skills/<id>/`）。
//!
//! 职责边界：
//! - 独立于 `harness.db`，不修改 SQLite Schema；
//! - `skills-registry.json` 仅存轻量索引，完整 `SKILL.md` 与附带资源文件按目录保存在 `<state_dir>/skills/<id>/`；
//! - 写前加跨进程 `fs2` 独占锁、校验 `expectedRevision` CAS、拒绝对符号链接/重解析点读写、原子目录替换。
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use fs2::FileExt;
use sha2::{Digest, Sha256};

use super::model::{
    MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_REGISTRY_BYTES, SkillBundle, SkillError,
    SkillRegistryDocument, is_ignored_os_file, validate_bundle, validate_document,
    validate_relative_file_path, validate_skill_id,
};
use crate::HarnessAuthorization;

pub(crate) fn registry_path(state_dir: &Path) -> PathBuf {
    state_dir.join("skills-registry.json")
}

pub(crate) fn skills_root(state_dir: &Path) -> PathBuf {
    state_dir.join("skills")
}

pub(crate) fn skill_dir(state_dir: &Path, id: &str) -> PathBuf {
    skills_root(state_dir).join(id)
}

fn registry_lock_path(state_dir: &Path) -> PathBuf {
    state_dir.join("skills-registry.lock")
}

pub(crate) fn compute_revision(exists: bool, bytes: &[u8]) -> String {
    let mut inner = Sha256::new();
    inner.update(bytes);
    let inner_hex = format!("{:x}", inner.finalize());
    let mut outer = Sha256::new();
    outer.update(format!("{exists}:{inner_hex}").as_bytes());
    format!("{:x}", outer.finalize())
}

fn lock_registry(state_dir: &Path) -> Result<File, SkillError> {
    fs::create_dir_all(state_dir).map_err(|_| SkillError::new(503, "无法创建统一 Skills 数据目录"))?;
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

fn read_unlocked(state_dir: &Path) -> Result<(SkillRegistryDocument, String), SkillError> {
    let path = registry_path(state_dir);
    let (bytes, exists) = match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if crate::claude::local::is_reparse_or_symlink(&path) || !meta.is_file() {
                return Err(SkillError::new(
                    403,
                    "统一 Skills 仓库文件必须为普通文件，拒绝读取符号链接",
                ));
            }
            if meta.len() as usize > MAX_REGISTRY_BYTES {
                return Err(SkillError::new(413, "统一 Skills 仓库文件超过 2 MiB 上限"));
            }
            (
                fs::read(&path).map_err(|_| SkillError::new(503, "无法读取统一 Skills 仓库文件"))?,
                true,
            )
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(_) => return Err(SkillError::new(503, "无法读取统一 Skills 仓库文件")),
    };
    let revision = compute_revision(exists, &bytes);
    if !exists || bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok((SkillRegistryDocument::default(), revision));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| SkillError::new(422, "统一 Skills 仓库文件需要使用 UTF-8 编码"))?;
    let clean = text.trim_start_matches('\u{feff}');
    let doc: SkillRegistryDocument = serde_json::from_str(clean)
        .map_err(|_| SkillError::new(422, "统一 Skills 仓库 JSON 格式无效，未覆盖原文件"))?;
    validate_document(&doc)?;
    Ok((doc, revision))
}

pub(crate) fn read(state_dir: &Path) -> Result<(SkillRegistryDocument, String), SkillError> {
    if !registry_path(state_dir).exists() {
        return read_unlocked(state_dir);
    }
    let _lock = lock_registry(state_dir)?;
    read_unlocked(state_dir)
}

fn write_atomic_private(target: &Path, bytes: &[u8]) -> Result<(), SkillError> {
    let parent = target
        .parent()
        .ok_or_else(|| SkillError::new(500, "统一 Skills 仓库目录无效"))?;
    fs::create_dir_all(parent).map_err(|_| SkillError::new(503, "无法创建统一 Skills 仓库目录"))?;
    if let Ok(meta) = fs::symlink_metadata(target)
        && (crate::claude::local::is_reparse_or_symlink(target) || !meta.is_file())
    {
        return Err(SkillError::new(
            403,
            "统一 Skills 仓库文件必须为普通文件，未覆盖符号链接",
        ));
    }
    let temp = parent.join(format!(".skills-registry-{}.tmp", uuid::Uuid::new_v4()));
    let write_res = (|| -> Result<(), SkillError> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&temp)
            .map_err(|_| SkillError::new(503, "无法创建统一 Skills 仓库临时文件"))?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| SkillError::new(503, "写入统一 Skills 仓库临时文件失败"))?;
        drop(file);
        match fs::rename(&temp, target) {
            Ok(()) => Ok(()),
            #[cfg(windows)]
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                crate::settings::atomic_write(target, bytes)
                    .map_err(|_| SkillError::new(503, "保存统一 Skills 仓库文件失败"))?;
                let _ = fs::remove_file(&temp);
                Ok(())
            }
            Err(_) => Err(SkillError::new(503, "保存统一 Skills 仓库文件失败")),
        }
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&temp);
    }
    write_res
}

/// 在授权与跨进程文件锁保护下执行 CAS 仓库变更（可联动写入/清理 `<state_dir>/skills/<id>/`）。
pub(crate) async fn mutate_checked<F>(
    state_dir: &Path,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
    mutate: F,
) -> Result<(SkillRegistryDocument, String), SkillError>
where
    F: FnOnce(&mut SkillRegistryDocument) -> Result<(), SkillError>,
{
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    let result = permit.commit(|| -> anyhow::Result<Result<(SkillRegistryDocument, String), SkillError>> {
        let _lock = match lock_registry(state_dir) {
            Ok(lock) => lock,
            Err(err) => return Ok(Err(err)),
        };
        let (mut doc, current_rev) = match read_unlocked(state_dir) {
            Ok(pair) => pair,
            Err(err) => return Ok(Err(err)),
        };
        if expected_revision.is_empty() || current_rev != expected_revision {
            return Ok(Err(SkillError::revision_conflict(
                None,
                "统一 Skills 仓库已被其他窗口更新，请重新读取后再保存",
            )));
        }
        if let Err(err) = mutate(&mut doc) {
            return Ok(Err(err));
        }
        if let Err(err) = validate_document(&doc) {
            return Ok(Err(err));
        }
        let mut encoded = match serde_json::to_vec_pretty(&doc) {
            Ok(bytes) => bytes,
            Err(_) => return Ok(Err(SkillError::new(500, "序列化统一 Skills 仓库失败"))),
        };
        encoded.push(b'\n');
        if encoded.len() > MAX_REGISTRY_BYTES {
            return Ok(Err(SkillError::new(413, "统一 Skills 仓库超过 2 MiB 上限")));
        }
        let new_rev = compute_revision(true, &encoded);
        if let Err(err) = write_atomic_private(&registry_path(state_dir), &encoded) {
            return Ok(Err(err));
        }
        Ok(Ok((doc, new_rev)))
    });
    match result {
        Ok(inner) => inner,
        Err(err) => Err(super::super::authorization_error(err).into()),
    }
}

/* ============================================================================
   规范 Skill 目录树读写与安全原子替换（共用于 Elves 仓库与本机三端同步）
   ============================================================================ */

/// 递归读取指定 Skill 目录包，严格拒绝符号链接/危险重解析点，并施加文件数与总字节上限。
pub(crate) fn read_dir_bundle(dir: &Path) -> Result<SkillBundle, SkillError> {
    let meta = fs::symlink_metadata(dir)
        .map_err(|_| SkillError::new(404, "未找到指定的 Skill 目录"))?;
    if crate::claude::local::is_reparse_or_symlink(dir) || !meta.is_dir() {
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

fn walk_bundle_dir(
    current: &Path,
    prefix: &str,
    files: &mut BTreeMap<String, Vec<u8>>,
    total_bytes: &mut usize,
) -> Result<(), SkillError> {
    let entries = fs::read_dir(current)
        .map_err(|_| SkillError::new(503, "无法枚举 Skill 目录内容"))?;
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
        if crate::claude::local::is_reparse_or_symlink(&path) {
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
    if crate::claude::local::is_reparse_or_symlink(parent_dir) {
        return Err(SkillError::new(
            403,
            "目标 Skills 根目录为符号链接或重解析点，已拒绝写入",
        ));
    }
    let target = parent_dir.join(id);
    if let Ok(meta) = fs::symlink_metadata(&target)
        && (crate::claude::local::is_reparse_or_symlink(&target) || !meta.is_dir())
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

    // 目标存在时先移至临时备份，替换成功再清理备份；若替换失败则立即回滚原目录。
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
    Ok(())
}

/// 安全移除目标父目录下的 `<id>` 子目录（校验非符号链接/重解析点）。
pub(crate) fn remove_dir_safe(parent_dir: &Path, id: &str) -> Result<(), SkillError> {
    validate_skill_id(id)?;
    let target = parent_dir.join(id);
    match fs::symlink_metadata(&target) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(SkillError::new(503, format!("无法访问 Skill 目录 {id}"))),
        Ok(meta) => {
            if crate::claude::local::is_reparse_or_symlink(&target) || !meta.is_dir() {
                return Err(SkillError::new(
                    403,
                    format!("目标 Skill 路径 {id} 为符号链接或非目录，已拒绝删除"),
                ));
            }
            fs::remove_dir_all(&target)
                .map_err(|_| SkillError::new(503, format!("移除 Skill 目录 {id} 失败")))
        }
    }
}

pub(crate) fn read_canonical_bundle(state_dir: &Path, id: &str) -> Result<SkillBundle, SkillError> {
    validate_skill_id(id)?;
    read_dir_bundle(&skill_dir(state_dir, id))
}

pub(crate) fn write_canonical_bundle(
    state_dir: &Path,
    id: &str,
    bundle: &SkillBundle,
) -> Result<(), SkillError> {
    write_dir_bundle_atomic(&skills_root(state_dir), id, bundle)
}

pub(crate) fn remove_canonical_bundle(state_dir: &Path, id: &str) -> Result<(), SkillError> {
    remove_dir_safe(&skills_root(state_dir), id)
}
