//! 工作区文件/目录路径与目标安全策略的单一真源：
//! 显式区分逻辑路径身份（供客户端展示、缓存与二次鉴权匹配）和物理规范目标（供边界拦截、Git 分支解析与防环搜索）。
use std::fs::{File, Metadata, OpenOptions};
use std::path::{Path, PathBuf};

use elves_core::strip_verbatim_prefix;

use super::{ApiError, is_allowed_local_or_same_wsl, safe_relative_path};

/// 工作区路径解析结果：同时保留逻辑路径与物理规范路径，避免下游混淆或反向泄露 canonical 路径。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ResolvedWorkspacePath {
    logical_root: PathBuf,
    relative: String,
    logical_path: PathBuf,
    physical_path: Option<PathBuf>,
}

impl ResolvedWorkspacePath {
    pub(super) fn resolve(root: &Path, relative: &str) -> Result<Self, ApiError> {
        if !safe_relative_path(relative) {
            return Err(ApiError::new(400, "文件路径无效"));
        }
        // 用户要求放开符号链接与 Windows 重解析点预览限制：允许链接指向本机或同 WSL 内的真实目标，
        // 仍严格拒绝路径穿越（..）、网络路径与 .git 内部路径。
        let logical_path = root.join(relative);
        let physical_path = match std::fs::canonicalize(&logical_path) {
            Ok(canonical) => {
                if !canonical_target_allowed(root, &canonical) {
                    return Err(ApiError::new(403, "不预览网络路径或 Git 内部文件"));
                }
                Some(canonical)
            }
            Err(_) => None,
        };
        Ok(Self {
            logical_root: root.to_path_buf(),
            relative: relative.to_owned(),
            logical_path,
            physical_path,
        })
    }

    pub(super) fn logical_path(&self) -> &Path {
        &self.logical_path
    }

    #[cfg(test)]
    pub(super) fn logical_root(&self) -> &Path {
        &self.logical_root
    }

    #[cfg(test)]
    pub(super) fn relative(&self) -> &str {
        &self.relative
    }

    #[cfg(test)]
    pub(super) fn physical_path(&self) -> Option<&Path> {
        self.physical_path.as_deref()
    }
}

/// 目录条目分类结果，供文件树浏览与项目搜索共用同一套符号链接/重解析点归类规则。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum EntryTarget {
    File {
        size: u64,
        is_symlink: bool,
    },
    Directory {
        canonical: Option<PathBuf>,
        is_symlink: bool,
    },
    Unsupported,
}

pub(super) fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

// 用户要求放开符号链接与 Windows 重解析点预览限制，允许目标指向本机或同 WSL 内的真实文件/目录；
// 仍始终拦截 .git 内部路径以及 SMB/网络路径与跨 WSL 发行版路径。
pub(super) fn canonical_target_allowed(anchor: &Path, candidate: &Path) -> bool {
    if candidate.components().any(|component| {
        component
            .as_os_str()
            .to_str()
            .is_some_and(|value| value.eq_ignore_ascii_case(".git"))
    }) {
        return false;
    }
    let actual = PathBuf::from(
        strip_verbatim_prefix(candidate, false)
            .to_string_lossy()
            .replace('\\', "/"),
    );
    let anchor_norm = PathBuf::from(
        strip_verbatim_prefix(anchor, false)
            .to_string_lossy()
            .replace('\\', "/"),
    );
    let same_root = actual.starts_with(anchor_norm)
        || std::fs::canonicalize(anchor).is_ok_and(|canonical_anchor| {
            let norm = PathBuf::from(
                strip_verbatim_prefix(&canonical_anchor, false)
                    .to_string_lossy()
                    .replace('\\', "/"),
            );
            actual.starts_with(norm)
        });
    same_root || is_allowed_local_or_same_wsl(anchor, candidate)
}

pub(super) fn safe_local_path(root: &Path, relative: &str) -> Result<PathBuf, ApiError> {
    ResolvedWorkspacePath::resolve(root, relative).map(|resolved| resolved.logical_path)
}

/// 统一计算文件/目录预览用于查询 Git 分支的物理目录：
/// 目录预览取目录自身，文件预览取父目录，并规范化路径使 Windows 目录联接与 Unix 表现一致。
pub(super) fn resolve_branch_dir(root: &Path, relative: &str, is_directory: bool) -> PathBuf {
    let target = if relative.is_empty() {
        root.to_path_buf()
    } else if is_directory {
        root.join(relative)
    } else {
        root.join(relative).parent().unwrap_or(root).to_path_buf()
    };
    std::fs::canonicalize(&target).unwrap_or(target)
}

/// 按统一安全边界对目录项进行归类（文件树与搜索共享）：
/// 符号链接/重解析点按真实目标归类并校验 `canonical_target_allowed`，断链、非法目标与 OS 特殊文件归类为 `Unsupported`。
pub(super) fn classify_entry(
    root: &Path,
    entry_path: &Path,
    resolve_regular_dir_canonical: bool,
) -> std::io::Result<EntryTarget> {
    let metadata = std::fs::symlink_metadata(entry_path)?;
    let is_symlink = is_link(&metadata);
    if is_symlink {
        return Ok(
            match (
                std::fs::metadata(entry_path),
                std::fs::canonicalize(entry_path),
            ) {
                (Ok(target_meta), Ok(canonical)) if canonical_target_allowed(root, &canonical) => {
                    if target_meta.is_dir() {
                        EntryTarget::Directory {
                            canonical: Some(canonical),
                            is_symlink: true,
                        }
                    } else if target_meta.is_file() {
                        EntryTarget::File {
                            size: target_meta.len(),
                            is_symlink: true,
                        }
                    } else {
                        EntryTarget::Unsupported
                    }
                }
                _ => EntryTarget::Unsupported,
            },
        );
    }
    if metadata.is_dir() {
        let canonical = resolve_regular_dir_canonical
            .then(|| std::fs::canonicalize(entry_path).ok())
            .flatten();
        Ok(EntryTarget::Directory {
            canonical,
            is_symlink: false,
        })
    } else if metadata.is_file() {
        Ok(EntryTarget::File {
            size: metadata.len(),
            is_symlink: false,
        })
    } else {
        Ok(EntryTarget::Unsupported)
    }
}

pub(super) fn open_local(root: &Path, relative: &str) -> Result<Option<File>, ApiError> {
    let resolved = ResolvedWorkspacePath::resolve(root, relative)?;
    let path = resolved.logical_path();
    // 用户要求放开符号链接与 Windows 重解析点预览限制：按真实目标打开常规文件；
    // 目录由预览接口走目录列表分支，管道/设备/套接字等会阻塞读取的 OS 特殊文件继续拦截。
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_dir() => {
            return Err(ApiError::new(422, "目标为目录，请按目录列表方式预览"));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(ApiError::new(422, "不支持预览设备、管道等操作系统特殊文件"));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ApiError::new(403, "文件属性无法安全读取")),
    }
    let mut options = OpenOptions::new();
    options.read(true);
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ApiError::new(403, "文件无法读取，请确认文件权限及变更状态")),
    };
    let metadata = file
        .metadata()
        .map_err(|_| ApiError::new(503, "无法读取文件属性"))?;
    if metadata.is_dir() {
        return Err(ApiError::new(422, "目标为目录，请按目录列表方式预览"));
    }
    if !metadata.is_file() {
        return Err(ApiError::new(422, "不支持预览设备、管道等操作系统特殊文件"));
    }
    verify_open_file(&file, path, root)?;
    Ok(Some(file))
}

#[cfg(windows)]
fn verify_open_file(file: &File, _: &Path, root: &Path) -> Result<(), ApiError> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{FILE_NAME_NORMALIZED, GetFinalPathNameByHandleW};
    let mut buffer = vec![0u16; 32_768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            HANDLE(file.as_raw_handle()),
            &mut buffer,
            FILE_NAME_NORMALIZED,
        )
    } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(ApiError::new(403, "无法确认文件实际路径"));
    }
    let actual = PathBuf::from(OsString::from_wide(&buffer[..length]));
    // 校验已打开句柄的最终目标路径仍位于本机或同 WSL 且非 .git 内部路径。
    if !canonical_target_allowed(root, &actual) {
        return Err(ApiError::new(403, "不预览网络路径或 Git 内部文件"));
    }
    Ok(())
}

#[cfg(not(windows))]
fn verify_open_file(file: &File, path: &Path, root: &Path) -> Result<(), ApiError> {
    #[cfg(target_os = "linux")]
    let canonical = {
        use std::os::unix::fs::MetadataExt;
        use std::os::unix::io::AsRawFd;
        match std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())) {
            Ok(fd_path) => {
                if fd_path.to_string_lossy().ends_with(" (deleted)") {
                    // 仅当磁盘原路径仍指向同一 (dev, ino) 且规范路径与句柄一致时，才视作字面含 " (deleted)" 的未删文件；
                    // 否则按并发删除/替换返回 409，消除 worktree `.git` 文件极端竞态窗口。
                    let same_inode = file
                        .metadata()
                        .ok()
                        .zip(std::fs::metadata(path).ok())
                        .is_some_and(|(a, b)| a.dev() == b.dev() && a.ino() == b.ino());
                    let disk_canonical = std::fs::canonicalize(path).ok();
                    if same_inode && disk_canonical.as_deref() == Some(fd_path.as_path()) {
                        fd_path
                    } else {
                        return Err(ApiError::new(409, "文件路径在读取期间更新，请刷新后重试"));
                    }
                } else {
                    fd_path
                }
            }
            Err(_) => std::fs::canonicalize(path)
                .map_err(|_| ApiError::new(409, "文件路径在读取期间更新，请刷新后重试"))?,
        }
    };
    #[cfg(not(target_os = "linux"))]
    let canonical = {
        let _ = file;
        std::fs::canonicalize(path)
            .map_err(|_| ApiError::new(409, "文件路径在读取期间更新，请刷新后重试"))?
    };
    if !canonical_target_allowed(root, &canonical) {
        return Err(ApiError::new(403, "不预览网络路径或 Git 内部文件"));
    }
    Ok(())
}

/// 严格工作区路径探测结果（仅允许当前工作区物理根内的常规文件或目录）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum StrictWorkspacePathKind {
    File,
    Directory,
}

/// 严格探测工作区物理根内的常规文件或目录类型（供 `paths-exist` 开启 `includeDirectories` 时使用）：
/// 仅允许 `safe_relative_path` 且规范化后仍位于 `canonical_root` 内且不含 `.git` 段的真实常规文件或目录，
/// 拒绝任何工作区外符号链接逃逸、断链、`.git` 内部路径及操作系统特殊文件。
pub(super) fn probe_strict_workspace_kind(
    root: &Path,
    canonical_root: &Path,
    relative: &str,
) -> Option<StrictWorkspacePathKind> {
    if !safe_relative_path(relative) {
        return None;
    }
    let logical_path = root.join(relative);
    let canonical_target = std::fs::canonicalize(&logical_path).ok()?;
    if !canonical_target.starts_with(canonical_root) {
        return None;
    }
    let rel = canonical_target.strip_prefix(canonical_root).ok()?;
    if rel.components().any(|component| {
        component
            .as_os_str()
            .to_str()
            .is_some_and(|value| value.eq_ignore_ascii_case(".git"))
    }) {
        return None;
    }
    let metadata = std::fs::metadata(&canonical_target).ok()?;
    if metadata.is_file() {
        Some(StrictWorkspacePathKind::File)
    } else if metadata.is_dir() {
        Some(StrictWorkspacePathKind::Directory)
    } else {
        None
    }
}

/// 解析已跟踪工作树文件的真实规范路径，复用统一 `ResolvedWorkspacePath` 与常规文件校验。
pub(super) fn tracked_local_target(
    root: &Path,
    relative: &str,
) -> Result<Option<PathBuf>, ApiError> {
    let resolved = ResolvedWorkspacePath::resolve(root, relative)?;
    let path = resolved.logical_path();
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_dir() => {
            return Err(ApiError::new(422, "目录不提供文本差异预览"));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(ApiError::new(422, "不支持预览设备、管道等操作系统特殊文件"));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ApiError::new(403, "无法读取已跟踪文件属性")),
    }
    let target = match resolved.physical_path {
        Some(canonical) => canonical,
        None => {
            let canonical = std::fs::canonicalize(path)
                .map_err(|_| ApiError::new(409, "文件路径在读取期间更新，请刷新后重试"))?;
            if !canonical_target_allowed(root, &canonical) {
                return Err(ApiError::new(403, "不预览网络路径或 Git 内部文件"));
            }
            canonical
        }
    };
    Ok(Some(target))
}
