//! 跨平台 Skills 目录链接工具：
//! - Windows 本机统一使用 NTFS Directory Junction（免管理员权限与开发者模式，纯 Win32 无子进程弹窗）；
//! - Unix 使用标准符号链接（symlink）；
//! - 提供链接目标解析、路径规范化比对、安全移除链接（绝不删除源目录）与 Windows -> WSL `/mnt/<drive>/...` 转换。
use std::fs;
use std::path::{Component, Path, PathBuf};

use super::model::SkillError;

/// Windows NTFS Directory Junction 重解析点标签（`IO_REPARSE_TAG_MOUNT_POINT`），
/// 严格区别于标准目录符号链接 `IO_REPARSE_TAG_SYMLINK`（`0xA000_000C`）。
#[cfg(windows)]
pub(crate) const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;

/// OPT-015：逐跳展开外部 NTFS Directory Junction 的最大跳数上限，防止循环联接或异常深链。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) const MAX_JUNCTION_RESOLVE_HOPS: usize = 16;

/// OPT-015：Windows 外部 NTFS Directory Junction 逐跳解析后的实体父目录与目录名。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedJunctionTarget {
    /// 实体技能目录所在的规范化绝对父目录（保留如 `active_version_dir` 等中间切换联接）。
    pub parent_path: String,
    /// 落点实体技能目录名（写入 `skills.json` `entries[].include_only`）。
    pub folder_name: String,
}

/// 判断路径自身是否为符号链接或 Windows 重解析点（含 NTFS Directory Junction）。
pub(crate) fn is_link_or_reparse(path: &Path) -> bool {
    crate::claude::local::is_reparse_or_symlink(path)
}

/// 去掉 Windows 扩展/NT 设备路径前缀（`\\?\`、`\??\`）并归一化为用于展示与比较的路径字符串。
pub(crate) fn strip_windows_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\??\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else if let Some(rest) = trimmed.strip_prefix(r"\??\") {
        rest.to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// 生成跨平台可比对的规范路径键（统一斜杠、去除前缀与尾斜杠；Windows 忽略大小写）。
pub(crate) fn normalized_path_key(raw: &str) -> String {
    let stripped = strip_windows_prefix(raw).replace('\\', "/");
    let trimmed = if stripped.len() > 3 || !stripped.ends_with(":/") {
        stripped.trim_end_matches('/')
    } else {
        stripped.as_str()
    };
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_owned()
    }
}

/// 生成按 Windows NTFS 语义可比对的规范路径键（统一正斜杠、去除扩展前缀与非根尾斜杠并转小写）。
/// 供 OPT-015 `skills.json` 路径比对与跨平台纯函数测试统一使用。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn windows_normalized_path_key(raw: &str) -> String {
    let stripped = strip_windows_prefix(raw).replace('\\', "/");
    let trimmed = if stripped.len() > 3 || !stripped.ends_with(":/") {
        stripped.trim_end_matches('/')
    } else {
        stripped.as_str()
    };
    trimmed.to_ascii_lowercase()
}

/// 纯词法规范化路径（去除 `\\?\` / `\??\` 前缀并折叠 `.` / `..`），严禁调用 `fs::canonicalize`，
/// 避免击穿类似 `active_version_dir` 的中间版本切换联接。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn lexical_normalize_path(path: &Path) -> PathBuf {
    let cleaned = strip_windows_prefix(&path.to_string_lossy());
    let mut out = PathBuf::new();
    let mut has_root = false;
    let mut normal_depth: usize = 0;
    for comp in Path::new(&cleaned).components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => {
                out.push(comp.as_os_str());
                has_root = true;
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if normal_depth > 0 {
                    out.pop();
                    normal_depth -= 1;
                } else if !has_root {
                    out.push(comp.as_os_str());
                }
            }
            Component::Normal(seg) => {
                out.push(seg);
                normal_depth += 1;
            }
        }
    }
    out
}

/// 将单跳 `fs::read_link` 目标结合当前链接路径解析为词法规范化的下一跳路径。
/// 规范处理 `\\?\` / `\??\`、相对目标与盘符根相对目标，并拒绝 `\??\Volume{...}` 卷挂载点。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn resolve_link_hop_path(current_link: &Path, raw_target: &Path) -> Option<PathBuf> {
    let raw_lossy = raw_target.to_string_lossy();
    let trimmed_raw = raw_lossy.trim();
    if trimmed_raw.is_empty() {
        return None;
    }
    let lower_raw = trimmed_raw.to_ascii_lowercase();
    if lower_raw.starts_with(r"\??\volume{") || lower_raw.starts_with(r"\\?\volume{") {
        return None;
    }
    let cleaned = strip_windows_prefix(trimmed_raw);
    if cleaned.is_empty() {
        return None;
    }
    let target_path = PathBuf::from(&cleaned);
    if target_path.is_absolute() {
        return Some(lexical_normalize_path(&target_path));
    }
    let mut comps = target_path.components();
    match comps.next() {
        // 拒绝歧义的盘符当前工作目录相对路径（如 `C:foo`）。
        Some(Component::Prefix(_)) => return None,
        // 处理 Windows 盘符根相对路径（如 `\Users\demo\skill`）。
        Some(Component::RootDir) => {
            if let Some(Component::Prefix(prefix)) =
                lexical_normalize_path(current_link).components().next()
            {
                let combined = format!("{}{}", prefix.as_os_str().to_string_lossy(), cleaned);
                return Some(lexical_normalize_path(Path::new(&combined)));
            }
            return None;
        }
        _ => {}
    }
    let parent = current_link.parent()?;
    Some(lexical_normalize_path(&parent.join(&target_path)))
}

/// 从已落地的实体技能目录拆出规范化 `(parent_path, folder_name)`；排除磁盘根或无父目录路径。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn split_resolved_skill_parent(
    resolved_dir: &Path,
) -> Result<ResolvedJunctionTarget, &'static str> {
    let normalized = lexical_normalize_path(resolved_dir);
    if !normalized.is_absolute() {
        return Err("target_not_absolute");
    }
    let Some(folder_os) = normalized.file_name() else {
        return Err("missing_parent_or_root_path");
    };
    let Some(folder_name) = folder_os
        .to_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !matches!(*s, "." | ".."))
    else {
        return Err("invalid_folder_name");
    };
    let Some(parent) = normalized.parent() else {
        return Err("missing_parent_or_root_path");
    };
    let raw_parent = strip_windows_prefix(&parent.to_string_lossy());
    if raw_parent.is_empty() {
        return Err("missing_parent_or_root_path");
    }
    let is_root_only = parent.parent().is_none();
    let parent_path = if is_root_only {
        raw_parent
    } else {
        raw_parent.trim_end_matches(['\\', '/']).to_owned()
    };
    if parent_path.is_empty() {
        return Err("missing_parent_or_root_path");
    }
    Ok(ResolvedJunctionTarget {
        parent_path,
        folder_name: folder_name.to_owned(),
    })
}

/// OPT-015：精确判断路径自身是否为 Windows NTFS Directory Junction（`IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003`）。
/// 明确放过普通实体目录与标准目录符号链接（`IO_REPARSE_TAG_SYMLINK = 0xA000000C`）；非 Windows 返回 `false`。
pub(crate) fn is_windows_ntfs_junction(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::mem::size_of;
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO,
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
            FILE_SHARE_READ, FILE_SHARE_WRITE, FileAttributeTagInfo, GetFileInformationByHandleEx,
        };

        let Ok(meta) = fs::symlink_metadata(path) else {
            return false;
        };
        let attrs = meta.file_attributes();
        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) == 0 || (attrs & FILE_ATTRIBUTE_DIRECTORY.0) == 0
        {
            return false;
        }
        let Ok(file) = fs::OpenOptions::new()
            .access_mode(0)
            .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0 | FILE_SHARE_DELETE.0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_BACKUP_SEMANTICS.0)
            .open(path)
        else {
            return false;
        };
        let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
        let queried = unsafe {
            GetFileInformationByHandleEx(
                HANDLE(file.as_raw_handle()),
                FileAttributeTagInfo,
                (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast::<c_void>(),
                size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
            )
        };
        if queried.is_err() {
            return false;
        }
        (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
            && (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY.0) != 0
            && info.ReparseTag == IO_REPARSE_TAG_MOUNT_POINT
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

/// OPT-015：对命中的 Windows NTFS Directory Junction 执行逐跳 `fs::read_link` 展开（上限 16 跳防环），
/// 在首个自身 `symlink_metadata` 不含 `FILE_ATTRIBUTE_REPARSE_POINT`（或仅为透明云盘/压缩占位）的实体目录停止。
///
/// 需求约束（OPT-015）：
/// - 严禁调用 `fs::canonicalize`，防止击穿类似 `active_version_dir` 的升级切换联接；
/// - 仅命中 `IO_REPARSE_TAG_MOUNT_POINT`，普通目录与标准符号链接直接返回 `Ok(None)`；
/// - 校验落点为存在 `SKILL.md` 的目录且具备合法父目录；断链、循环联接、无父目录或缺少 `SKILL.md` 返回 `Err(reason)`。
pub(crate) fn resolve_windows_ntfs_junction_parent(
    link_path: &Path,
) -> Result<Option<ResolvedJunctionTarget>, &'static str> {
    #[cfg(windows)]
    {
        use std::collections::HashSet;
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

        if !is_windows_ntfs_junction(link_path) {
            return Ok(None);
        }

        let mut current = lexical_normalize_path(link_path);
        let mut visited = HashSet::new();
        visited.insert(windows_normalized_path_key(&current.to_string_lossy()));

        for _hop in 0..MAX_JUNCTION_RESOLVE_HOPS {
            let raw_target = fs::read_link(&current).map_err(|_| "read_link_failed")?;
            let next =
                resolve_link_hop_path(&current, &raw_target).ok_or("invalid_link_target")?;
            let next_key = windows_normalized_path_key(&next.to_string_lossy());
            if !visited.insert(next_key) {
                return Err("cycle_detected");
            }
            let meta = fs::symlink_metadata(&next).map_err(|_| "broken_link")?;
            let has_reparse_attr = (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0;
            // OPT-015：在首个自身不含重解析点属性的实体目录立即停止（同时兼容透明云盘/WOF/DEDUP 实体目录），
            // 严禁调用 fs::canonicalize 以免把父路径里的 active_version_dir 等切换联接写死为版本号目录。
            if !has_reparse_attr || !is_link_or_reparse(&next) {
                if !meta.is_dir() {
                    return Err("target_not_directory");
                }
                let skill_md = next.join("SKILL.md");
                let has_skill_md = fs::symlink_metadata(&skill_md)
                    .is_ok_and(|m| m.is_file() && !is_link_or_reparse(&skill_md));
                if !has_skill_md {
                    return Err("missing_skill_md");
                }
                return split_resolved_skill_parent(&next).map(Some);
            }
            current = next;
        }
        Err("max_hops_exceeded")
    }
    #[cfg(not(windows))]
    {
        let _ = link_path;
        Ok(None)
    }
}

/// 读取符号链接或 NTFS Junction 的目标路径（已去除 `\\?\` / `\??\` 前缀）。
pub(crate) fn read_link_target(link_path: &Path) -> Option<PathBuf> {
    if !is_link_or_reparse(link_path) {
        return None;
    }
    let raw = fs::read_link(link_path).ok()?;
    let cleaned = strip_windows_prefix(&raw.to_string_lossy());
    if cleaned.is_empty() {
        return None;
    }
    Some(PathBuf::from(cleaned))
}

/// 判断 `link_path` 是否为指向 `expected_target` 的链接。
pub(crate) fn link_points_to(link_path: &Path, expected_target: &Path) -> bool {
    let Some(actual) = read_link_target(link_path) else {
        return false;
    };
    let actual_key = normalized_path_key(&actual.to_string_lossy());
    let expected_key = normalized_path_key(&expected_target.to_string_lossy());
    if actual_key == expected_key {
        return true;
    }
    match (fs::canonicalize(&actual), fs::canonicalize(expected_target)) {
        (Ok(a), Ok(b)) => {
            normalized_path_key(&a.to_string_lossy()) == normalized_path_key(&b.to_string_lossy())
        }
        _ => false,
    }
}

/// 将 Windows 本地绝对路径（如 `C:\Users\demo\.agents\skills\foo`）转换为 WSL 挂载路径（`/mnt/c/Users/demo/.agents/skills/foo`）。
pub(crate) fn windows_path_to_wsl(path: &Path) -> Option<String> {
    let cleaned = strip_windows_prefix(&path.to_string_lossy());
    let bytes = cleaned.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = (bytes[0] as char).to_ascii_lowercase();
        let rest = cleaned[2..].replace('\\', "/");
        let suffix = rest.trim_start_matches('/');
        if suffix.is_empty() {
            return Some(format!("/mnt/{drive}"));
        }
        return Some(format!("/mnt/{drive}/{suffix}"));
    }
    None
}

/// 在 `link_path` 创建指向 `target_dir` 的目录链接：
/// - 用户明确要求 Windows 本机统一使用 NTFS Directory Junction（免管理员权限与开发者模式）；
/// - Unix 平台使用标准目录符号链接。
pub(crate) fn create_dir_link(target_dir: &Path, link_path: &Path) -> Result<(), SkillError> {
    if !target_dir.is_dir() {
        return Err(SkillError::new(
            404,
            format!(
                "源 Skill 目录不存在，无法创建链接：{}",
                target_dir.display()
            ),
        ));
    }
    #[cfg(windows)]
    {
        create_windows_junction(target_dir, link_path)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target_dir, link_path).map_err(|_| {
            SkillError::new(
                503,
                format!("创建 Skill 软链接失败：{}", link_path.display()),
            )
        })
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (target_dir, link_path);
        Err(SkillError::new(501, "当前平台不支持创建目录链接"))
    }
}

/// 仅移除链接本身（Junction 或符号链接），绝对不递归删除源目标目录内容。
pub(crate) fn remove_link_only(link_path: &Path) -> Result<(), SkillError> {
    let meta = match fs::symlink_metadata(link_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(SkillError::new(
                503,
                format!("无法访问 Skill 链接路径：{}", link_path.display()),
            ));
        }
    };
    if !is_link_or_reparse(link_path) {
        return Err(SkillError::new(
            403,
            "目标路径不是链接，已拒绝按链接方式移除",
        ));
    }
    #[cfg(windows)]
    {
        // Windows 下目录重解析点（Junction / 目录符号链接）必须用 RemoveDirectoryW（fs::remove_dir），
        // 只移除重解析点本身而不触碰目标目录；文件符号链接用 fs::remove_file。
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
        let is_dir_link = (meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0;
        let res = if is_dir_link {
            fs::remove_dir(link_path)
        } else {
            fs::remove_file(link_path)
        };
        res.map_err(|_| {
            SkillError::new(
                503,
                format!("移除 Skill 目录链接失败：{}", link_path.display()),
            )
        })
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        fs::remove_file(link_path).map_err(|_| {
            SkillError::new(
                503,
                format!("移除 Skill 软链接失败：{}", link_path.display()),
            )
        })
    }
}

/// 安全移除实例下的 Skill 路径：若是链接则仅删链接本身，若是历史实体目录则安全删除副本目录。
pub(crate) fn remove_instance_entry(parent_dir: &Path, id: &str) -> Result<(), SkillError> {
    super::model::validate_skill_id(id)?;
    let target = parent_dir.join(id);
    let meta = match fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(SkillError::new(503, format!("无法访问 Skill 路径 {id}"))),
    };
    if is_link_or_reparse(&target) {
        return remove_link_only(&target);
    }
    if !meta.is_dir() {
        return Err(SkillError::new(
            403,
            format!("目标 Skill 路径 {id} 不是目录或链接，已拒绝删除"),
        ));
    }
    fs::remove_dir_all(&target)
        .map_err(|_| SkillError::new(503, format!("移除历史 Skill 副本目录 {id} 失败")))
}

/// 将目标父目录下的 `<id>` 安全切换为指向 `canonical_skill_dir` 的目录链接：
/// - 已指向同一源目录时幂等返回；
/// - 已有旧链接或历史实体副本时先移至临时备份，新链接建好后再清理旧备份，失败自动回滚。
pub(crate) fn ensure_instance_link(
    parent_dir: &Path,
    id: &str,
    canonical_skill_dir: &Path,
) -> Result<(), SkillError> {
    super::model::validate_skill_id(id)?;
    if !canonical_skill_dir.is_dir() {
        return Err(SkillError::new(
            404,
            format!("源目录 ~/.agents/skills/{id} 不存在，无法建立链接"),
        ));
    }
    fs::create_dir_all(parent_dir)
        .map_err(|_| SkillError::new(503, "无法创建目标实例 Skills 根目录"))?;
    if is_link_or_reparse(parent_dir) {
        return Err(SkillError::new(
            403,
            "目标实例 Skills 根目录为符号链接或重解析点，已拒绝写入",
        ));
    }

    let link_path = parent_dir.join(id);
    if link_points_to(&link_path, canonical_skill_dir) {
        return Ok(());
    }

    let existing_meta = match fs::symlink_metadata(&link_path) {
        Ok(m) => Some(m),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(SkillError::new(503, format!("无法访问目标路径 {id}"))),
    };
    let existing_is_link = existing_meta.is_some() && is_link_or_reparse(&link_path);
    if let Some(meta) = &existing_meta
        && !existing_is_link
        && !meta.is_dir()
    {
        return Err(SkillError::new(
            403,
            format!("目标 Skill 路径 {id} 为普通文件，已拒绝覆盖"),
        ));
    }

    let backup = parent_dir.join(format!(".elves-skill-old-{}.tmp", uuid::Uuid::new_v4()));
    let moved_to_backup = if existing_meta.is_some() {
        fs::rename(&link_path, &backup).map_err(|_| {
            SkillError::new(
                503,
                format!("目标 Skill 目录 {id} 正在被占用，无法替换为链接"),
            )
        })?;
        true
    } else {
        false
    };

    if let Err(err) = create_dir_link(canonical_skill_dir, &link_path) {
        if moved_to_backup {
            let _ = fs::rename(&backup, &link_path);
        }
        return Err(err);
    }

    if moved_to_backup {
        if existing_is_link {
            let _ = remove_link_only(&backup);
        } else {
            let _ = fs::remove_dir_all(&backup);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn create_windows_junction(target_dir: &Path, link_path: &Path) -> Result<(), SkillError> {
    let abs_target = fs::canonicalize(target_dir).unwrap_or_else(|_| target_dir.to_path_buf());
    create_windows_junction_raw(&abs_target, link_path)
}

/// 仅限 Windows 单测调用：按调用方给定的精确路径（不经 `canonicalize`）写入 NTFS Directory Junction，
/// 用于复现 `active_version_dir` 多跳联接链、断链与循环联接测试场景，不拉起任何子进程。
#[cfg(all(test, windows))]
pub(crate) fn create_raw_windows_junction_for_test(
    raw_target: &Path,
    link_path: &Path,
) -> Result<(), SkillError> {
    create_windows_junction_raw(raw_target, link_path)
}

#[cfg(windows)]
fn create_windows_junction_raw(target_path: &Path, link_path: &Path) -> Result<(), SkillError> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_WRITE,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::IO::DeviceIoControl;
    use windows::core::PCWSTR;

    const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;

    let clean_target = strip_windows_prefix(&target_path.to_string_lossy()).replace('/', "\\");
    let print_name = if clean_target.len() > 3 {
        clean_target.trim_end_matches('\\').to_owned()
    } else {
        clean_target
    };
    let substitute_name = format!(r"\??\{print_name}");

    let sub_u16: Vec<u16> = substitute_name.encode_utf16().collect();
    let print_u16: Vec<u16> = print_name.encode_utf16().collect();
    let sub_bytes = sub_u16
        .len()
        .checked_mul(2)
        .and_then(|v| u16::try_from(v).ok())
        .ok_or_else(|| SkillError::new(400, "源 Skill 目录路径过长，无法创建 Junction"))?;
    let print_bytes = print_u16
        .len()
        .checked_mul(2)
        .and_then(|v| u16::try_from(v).ok())
        .ok_or_else(|| SkillError::new(400, "源 Skill 目录路径过长，无法创建 Junction"))?;
    let print_offset = sub_bytes
        .checked_add(2)
        .ok_or_else(|| SkillError::new(400, "源 Skill 目录路径过长，无法创建 Junction"))?;
    let path_buf_bytes = print_offset
        .checked_add(print_bytes)
        .and_then(|v| v.checked_add(2))
        .ok_or_else(|| SkillError::new(400, "源 Skill 目录路径过长，无法创建 Junction"))?;
    let reparse_data_len = 8u16
        .checked_add(path_buf_bytes)
        .ok_or_else(|| SkillError::new(400, "源 Skill 目录路径过长，无法创建 Junction"))?;

    let mut buffer = Vec::<u8>::with_capacity(8 + reparse_data_len as usize);
    buffer.extend_from_slice(&IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
    buffer.extend_from_slice(&reparse_data_len.to_le_bytes());
    buffer.extend_from_slice(&0u16.to_le_bytes());
    buffer.extend_from_slice(&0u16.to_le_bytes()); // SubstituteNameOffset
    buffer.extend_from_slice(&sub_bytes.to_le_bytes()); // SubstituteNameLength
    buffer.extend_from_slice(&print_offset.to_le_bytes()); // PrintNameOffset
    buffer.extend_from_slice(&print_bytes.to_le_bytes()); // PrintNameLength
    for ch in &sub_u16 {
        buffer.extend_from_slice(&ch.to_le_bytes());
    }
    buffer.extend_from_slice(&0u16.to_le_bytes());
    for ch in &print_u16 {
        buffer.extend_from_slice(&ch.to_le_bytes());
    }
    buffer.extend_from_slice(&0u16.to_le_bytes());

    fs::create_dir(link_path).map_err(|_| {
        SkillError::new(
            503,
            format!("无法创建 Junction 目录占位：{}", link_path.display()),
        )
    })?;

    let wide_link: Vec<u16> = link_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide_link.as_ptr()),
            FILE_GENERIC_WRITE.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
    };
    let handle = match handle {
        Ok(h) => h,
        Err(_) => {
            let _ = fs::remove_dir(link_path);
            return Err(SkillError::new(
                503,
                format!("打开 Junction 目录句柄失败：{}", link_path.display()),
            ));
        }
    };

    let mut bytes_returned = 0u32;
    let ioctl_res = unsafe {
        DeviceIoControl(
            handle,
            FSCTL_SET_REPARSE_POINT,
            Some(buffer.as_ptr() as *const c_void),
            buffer.len() as u32,
            None,
            0,
            Some(&mut bytes_returned),
            None,
        )
    };
    unsafe {
        let _ = CloseHandle(handle);
    }

    if ioctl_res.is_err() {
        let _ = fs::remove_dir(link_path);
        return Err(SkillError::new(
            503,
            format!("设置 NTFS Junction 重解析点失败：{}", link_path.display()),
        ));
    }
    Ok(())
}
