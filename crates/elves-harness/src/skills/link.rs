//! 跨平台 Skills 目录链接工具：
//! - Windows 本机统一使用 NTFS Directory Junction（免管理员权限与开发者模式，纯 Win32 无子进程弹窗）；
//! - Unix 使用标准符号链接（symlink）；
//! - 提供链接目标解析、路径规范化比对、安全移除链接（绝不删除源目录）与 Windows -> WSL `/mnt/<drive>/...` 转换。
use std::fs;
use std::path::{Path, PathBuf};

use super::model::SkillError;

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
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;

    let abs_target = fs::canonicalize(target_dir).unwrap_or_else(|_| target_dir.to_path_buf());
    let clean_target = strip_windows_prefix(&abs_target.to_string_lossy()).replace('/', "\\");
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
