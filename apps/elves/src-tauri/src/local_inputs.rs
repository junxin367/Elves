//! 独立客户端本地附件：仅从用户选择或文件剪贴板取得路径，不接受网页传入任意本机路径。
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::Serialize;

// 与网页 local-inputs.js、服务端 input_files.rs 同步：16 个顶层附件、512 个目录项。
// 12 MiB 仅保留给旧网页的内联协议；新本机页面传文件流，不设固定容量上限。
const MAX_ROOTS: usize = 16;
const MAX_ENTRIES: usize = 512;
const LEGACY_MAX_BYTES: u64 = 12 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    Files,
    Folders,
    Mixed,
    #[cfg_attr(not(windows), allow(dead_code))]
    Project,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PickerFlags {
    pub(crate) can_choose_files: bool,
    pub(crate) can_choose_directories: bool,
    pub(crate) allows_multiple_selection: bool,
}

#[cfg(any(windows, target_os = "macos", test))]
pub(crate) fn mode_from_folders(folders: Option<bool>) -> Mode {
    // 旧网页缓存仍传布尔值；新版“文件和文件夹”不传模式，直接打开可混选的一个窗口。
    match folders {
        Some(false) => Mode::Files,
        Some(true) => Mode::Folders,
        None => Mode::Mixed,
    }
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn picker_flags(mode: Mode) -> PickerFlags {
    match mode {
        Mode::Mixed => PickerFlags {
            can_choose_files: true,
            can_choose_directories: true,
            allows_multiple_selection: true,
        },
        Mode::Files => PickerFlags {
            can_choose_files: true,
            can_choose_directories: false,
            allows_multiple_selection: true,
        },
        Mode::Folders => PickerFlags {
            can_choose_files: false,
            can_choose_directories: true,
            allows_multiple_selection: true,
        },
        Mode::Project => PickerFlags {
            can_choose_files: false,
            can_choose_directories: true,
            allows_multiple_selection: false,
        },
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct LocalInput {
    kind: &'static str,
    name: String,
    size: u64,
    files: Vec<LocalFile>,
    directories: Vec<String>,
}

#[derive(Debug, Serialize)]
struct LocalFile {
    path: String,
    data: String,
}

pub(crate) struct CapturedInput {
    kind: &'static str,
    name: String,
    files: Vec<CapturedFile>,
    directories: Vec<String>,
}

struct CapturedFile {
    path: String,
    file: File,
    size: u64,
}

pub(crate) fn capture(paths: Vec<PathBuf>) -> Result<Vec<CapturedInput>, String> {
    if paths.len() > MAX_ROOTS {
        return Err(format!("一次最多选择 {MAX_ROOTS} 个文件或文件夹。"));
    }
    let map_metadata_error = |error| match error {
        elves_core::NonLinkMetadataError::Io(error) => format!("读取附件失败：{error}"),
        elves_core::NonLinkMetadataError::SymlinkOrReparse
        | elves_core::NonLinkMetadataError::UnsupportedEntryType => {
            "附件包含符号链接、重解析点或特殊文件，请选择普通文件和文件夹。".into()
        }
    };
    let mut count = paths.len();
    let mut result = Vec::new();
    for path in paths {
        let metadata =
            elves_core::read_non_link_metadata(&path, true).map_err(map_metadata_error)?;
        let selected_root = std::fs::canonicalize(&path).map_err(|_| "无法确认附件的实际位置。")?;
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .filter(|name| !name.is_empty() && name.len() <= 255)
            .ok_or("附件名称无效或过长。")?
            .to_owned();
        let directory = metadata.is_dir();
        let mut input = CapturedInput {
            kind: if directory { "folder" } else { "file" },
            name: name.clone(),
            files: Vec::new(),
            directories: Vec::new(),
        };
        let mut pending = vec![(
            path.clone(),
            if directory { String::new() } else { name },
            0usize,
        )];
        while let Some((entry, relative, depth)) = pending.pop() {
            if !relative.is_empty() {
                count += 1;
            }
            if count > MAX_ENTRIES || depth > 32 {
                return Err("文件夹最多包含 512 个目录项，目录层级不能超过 32 层。".into());
            }
            let metadata =
                elves_core::read_non_link_metadata(&entry, true).map_err(map_metadata_error)?;
            if metadata.is_dir() {
                if !relative.is_empty() {
                    input.directories.push(relative.clone());
                }
                let children = std::fs::read_dir(&entry)
                    .map_err(|error| format!("无法读取文件夹：{error}"))?;
                for child in children {
                    let child = child.map_err(|error| format!("无法读取目录项：{error}"))?;
                    let name = child
                        .file_name()
                        .into_string()
                        .map_err(|_| "文件名称编码无效。")?;
                    let child_relative = if relative.is_empty() {
                        name
                    } else {
                        format!("{relative}/{name}")
                    };
                    pending.push((child.path(), child_relative, depth + 1));
                    if count + pending.len() > MAX_ENTRIES {
                        return Err("文件夹最多包含 512 个目录项。".into());
                    }
                }
            } else {
                let mut options = std::fs::OpenOptions::new();
                options.read(true);
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt;
                    options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT：不跟随最终项被替换的链接。
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    // O_NOFOLLOW：不跟随最终路径项被并发替换的符号链接（触发 ELOOP 拒绝打开）。
                    options.custom_flags(libc::O_NOFOLLOW);
                }
                let file = options
                    .open(&entry)
                    .map_err(|error| format!("无法打开附件：{error}"))?;
                let opened = file.metadata().map_err(|_| "无法确认附件文件类型。")?;
                if !opened.is_file() {
                    return Err("附件已被替换为链接或特殊文件，请重新选择。".into());
                }
                #[cfg(windows)]
                {
                    use std::os::windows::ffi::OsStringExt;
                    use std::os::windows::fs::MetadataExt;
                    use std::os::windows::io::AsRawHandle;
                    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
                    if opened.file_attributes() & 0x400 != 0 {
                        return Err("附件已被替换为链接或特殊文件，请重新选择。".into());
                    }
                    let mut buffer = vec![0u16; 32_768];
                    let length = unsafe {
                        GetFinalPathNameByHandleW(
                            file.as_raw_handle() as _,
                            buffer.as_mut_ptr(),
                            buffer.len() as u32,
                            0,
                        )
                    } as usize;
                    if length == 0
                        || length >= buffer.len()
                        || !PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]))
                            .starts_with(&selected_root)
                    {
                        return Err("附件的实际位置已超出所选范围，请重新选择。".into());
                    }
                }
                #[cfg(target_os = "macos")]
                {
                    use std::ffi::{CStr, OsStr};
                    use std::os::unix::ffi::OsStrExt;
                    use std::os::unix::io::AsRawFd;

                    // 等价 Win32 GetFinalPathNameByHandleW：直接按已打开 fd 向内核查询真实规范路径，
                    // 防止遍历目录与打开文件之间父目录被替换为符号链接的 TOCTOU 越界读取。
                    let mut buffer = [0u8; libc::MAXPATHLEN as usize];
                    let status = unsafe {
                        libc::fcntl(
                            file.as_raw_fd(),
                            libc::F_GETPATH,
                            buffer.as_mut_ptr().cast::<libc::c_char>(),
                        )
                    };
                    if status == -1 {
                        return Err("无法确认附件的实际位置，请重新选择。".into());
                    }
                    let Ok(cstr) = CStr::from_bytes_until_nul(&buffer) else {
                        return Err("无法确认附件的实际位置，请重新选择。".into());
                    };
                    let resolved = PathBuf::from(OsStr::from_bytes(cstr.to_bytes()));
                    if resolved.as_os_str().is_empty() || !resolved.starts_with(&selected_root) {
                        return Err("附件的实际位置已超出所选范围，请重新选择。".into());
                    }
                }
                #[cfg(all(not(windows), not(target_os = "macos")))]
                if !std::fs::canonicalize(&entry)
                    .map_err(|_| "无法确认附件位置。")?
                    .starts_with(&selected_root)
                {
                    return Err("附件的实际位置已超出所选范围。".into());
                }
                // 持有已校验的打开句柄，流式发送时不再按路径重开。换成链接不能改变后续读取对象。
                elves_core::read_non_link_metadata(&entry, true).map_err(map_metadata_error)?;
                input.files.push(CapturedFile {
                    path: relative,
                    file,
                    size: opened.len(),
                });
            }
        }
        input
            .files
            .sort_by(|left, right| left.path.cmp(&right.path));
        input.directories.sort();
        result.push(input);
    }
    Ok(result)
}

fn encode_inline(input: CapturedInput, limit: u64, reason: &str) -> Result<LocalInput, String> {
    let mut result = LocalInput {
        kind: input.kind,
        name: input.name,
        size: 0,
        files: Vec::new(),
        directories: input.directories,
    };
    for file in input.files {
        let remaining = limit - result.size;
        if file.size > remaining {
            return Err(reason.into());
        }
        let mut bytes = Vec::new();
        file.file
            .take(remaining + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("无法读取附件：{error}"))?;
        if bytes.len() as u64 > remaining {
            return Err(reason.into());
        }
        if bytes.len() as u64 != file.size {
            return Err("附件内容已变化，请重新添加。".into());
        }
        result.size += bytes.len() as u64;
        result.files.push(LocalFile {
            path: file.path,
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
        });
    }
    Ok(result)
}

pub(crate) fn read_legacy(inputs: Vec<CapturedInput>) -> Result<Vec<LocalInput>, String> {
    let mut total = 0u64;
    inputs
        .into_iter()
        .map(|input| {
            let input = encode_inline(
                input,
                LEGACY_MAX_BYTES - total,
                "文件和文件夹的总大小不能超过 12 MiB。",
            )?;
            total += input.size;
            Ok(input)
        })
        .collect()
}

fn clipboard_image(input: &CapturedInput) -> bool {
    // 与 attachments.js 的图片扩展名一致；仅剪贴板的顶层图片走原有图片规则，文件夹一律保存原始内容。
    input.kind == "file"
        && Path::new(&input.name)
            .extension()
            .and_then(|part| part.to_str())
            .is_some_and(|extension| {
                matches!(
                    extension.to_ascii_lowercase().as_str(),
                    "png"
                        | "apng"
                        | "jpg"
                        | "jpeg"
                        | "jpe"
                        | "jfif"
                        | "jif"
                        | "jfi"
                        | "pjpeg"
                        | "pjp"
                        | "gif"
                        | "webp"
                        | "bmp"
                        | "avif"
                        | "svg"
                        | "ico"
                        | "cur"
                )
            })
}

pub(crate) fn stage(
    inputs: Vec<CapturedInput>,
    classify_images: bool,
    stage_images: bool,
    directory: &Path,
    device_id: &str,
) -> Result<serde_json::Value, String> {
    use serde_json::{Value, json};

    let mut manifest = Vec::new();
    let mut sources = Vec::new();
    let mut result = Vec::with_capacity(inputs.len());
    let mut image_bytes = 0;
    for input in inputs {
        // 统一暂存架构下所有支持统一暂存的实例都将常用光栅图片直接原图落盘；旧页面及需要兼容转码的格式保持原内联协议。
        let native_image = stage_images
            && Path::new(&input.name)
                .extension()
                .and_then(|value| value.to_str())
                .is_some_and(|extension| {
                    matches!(
                        extension.to_ascii_lowercase().as_str(),
                        "png" | "jpg" | "jpeg" | "gif" | "webp"
                    )
                });
        if classify_images && clipboard_image(&input) && !native_image {
            let available = LEGACY_MAX_BYTES - image_bytes;
            let reason = if available < MAX_IMAGE_BYTES {
                "图片总大小不能超过 12 MiB"
            } else {
                "单张图片不能超过 5 MiB"
            };
            let input = encode_inline(input, available.min(MAX_IMAGE_BYTES), reason)?;
            image_bytes += input.size;
            result.push(serde_json::to_value(input).map_err(|error| error.to_string())?);
            continue;
        }
        let size = input
            .files
            .iter()
            .try_fold(0u64, |total, file| total.checked_add(file.size))
            .ok_or("附件大小无法表示。")?;
        manifest.push(json!({"kind":input.kind,"name":input.name,"size":size,"directories":input.directories,
            "files":input.files.iter().map(|file| json!({"path":file.path,"size":file.size})).collect::<Vec<_>>()}));
        sources.extend(input.files.into_iter().map(|entry| entry.file));
        result.push(Value::Null);
    }
    if !manifest.is_empty() {
        // 用户要求本机大文件不经服务中转：原生进程直接存盘，只将回执引用交给 WebView。
        let staged =
            elves_harness::stage_desktop_files(directory, device_id, json!(manifest), sources)
                .map_err(|error| error.to_string())?;
        for (target, entry) in result.iter_mut().filter(|entry| entry.is_null()).zip(
            staged
                .as_array()
                .expect("stage_desktop_files returns an array"),
        ) {
            *target = entry.clone();
        }
    }
    Ok(json!(result))
}

#[cfg(windows)]
pub(crate) fn choose(parent: isize, folders: Option<bool>) -> Result<Vec<PathBuf>, String> {
    picker::choose(parent, mode_from_folders(folders))
}

#[cfg(windows)]
pub(crate) fn choose_project_folder(parent: isize) -> Result<Option<PathBuf>, String> {
    Ok(picker::choose(parent, Mode::Project)?.into_iter().next())
}

/// 为 macOS `NSOpenPanel` 按选择模式提供与 Windows `IFileOpenDialog` 对齐的标题与确认按钮文案。
#[cfg(any(target_os = "macos", test))]
fn picker_dialog_copy(mode: Mode) -> (Option<&'static str>, Option<&'static str>) {
    match mode {
        Mode::Project => (Some("添加文件夹"), Some("添加文件夹")),
        Mode::Mixed => (Some("添加文件和文件夹"), Some("添加所选项")),
        Mode::Folders => (Some("选择文件夹"), Some("选择")),
        Mode::Files => (Some("选择文件"), Some("选择")),
    }
}

/// 将剪贴板位图字节流通过受控临时文件走与文件选择器完全一致的 `capture` 句柄校验链路；
/// 函数返回时临时目录即被删除，已打开的 `std::fs::File` 句柄在 POSIX/Windows 下继续供 `stage` 安全读取。
#[cfg(any(target_os = "macos", test))]
pub(crate) fn capture_clipboard_image_bytes(
    bytes: &[u8],
    extension: &str,
) -> Result<Vec<CapturedInput>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("单张图片不能超过 5 MiB。".into());
    }
    let normalized_ext = match extension.to_ascii_lowercase().as_str() {
        "png" => "png",
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        "gif" => "gif",
        _ => return Err("剪贴板图片格式不受支持（仅支持 PNG/JPEG/WebP/GIF）。".into()),
    };
    let staging = tempfile::Builder::new()
        .prefix("elves-clipboard-")
        .tempdir()
        .map_err(|error| format!("无法准备剪贴板图片暂存目录：{error}"))?;
    let file_path = staging
        .path()
        .join(format!("clipboard-image.{normalized_ext}"));
    std::fs::write(&file_path, bytes).map_err(|error| format!("无法写入剪贴板图片：{error}"))?;
    capture(vec![file_path])
}

#[cfg(target_os = "macos")]
pub(crate) mod picker {
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::sync::Mutex;

    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2::rc::Retained;
    use objc2_app_kit::{NSModalResponse, NSModalResponseOK, NSOpenPanel, NSSavePanel, NSWindow};
    use objc2_foundation::NSString;
    use tokio::sync::oneshot;

    use super::{MAX_ROOTS, Mode, mode_from_folders, picker_dialog_copy, picker_flags};

    /// 在 macOS 主线程以非阻塞 Sheet（拿不到有效 `NSWindow` 时回退为非阻塞窗口）弹出系统 `NSOpenPanel`。
    /// 严禁调用 `runModal()` 阻塞 AppKit/Tauri 主事件循环。
    ///
    /// # Safety
    /// 若 `parent_ns_window` 为 `Some(ptr)` 且非空，调用方必须确保其在当前主线程调用瞬间指向存活的 `NSWindow`。
    pub(crate) unsafe fn choose(
        parent_ns_window: Option<*mut c_void>,
        folders: Option<bool>,
        sender: oneshot::Sender<Result<Vec<PathBuf>, String>>,
    ) {
        let mode = mode_from_folders(folders);
        unsafe { choose_with_mode(parent_ns_window, mode, sender) };
    }

    /// 按显式 `Mode` 在 macOS 主线程发起非阻塞 `NSOpenPanel`，通过 `oneshot` 异步回传结果。
    ///
    /// # Safety
    /// 同 [`choose`]：非空 `parent_ns_window` 必须指向当前主线程上存活的 `NSWindow`。
    pub(crate) unsafe fn choose_with_mode(
        parent_ns_window: Option<*mut c_void>,
        mode: Mode,
        sender: oneshot::Sender<Result<Vec<PathBuf>, String>>,
    ) {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = sender.send(Err("文件选择器必须在主线程打开。".into()));
            return;
        };
        let panel = NSOpenPanel::openPanel(mtm);
        let flags = picker_flags(mode);
        panel.setCanChooseFiles(flags.can_choose_files);
        panel.setCanChooseDirectories(flags.can_choose_directories);
        panel.setAllowsMultipleSelection(flags.allows_multiple_selection);
        let (title, prompt) = picker_dialog_copy(mode);
        if let Some(title) = title {
            let ns_title = NSString::from_str(title);
            NSSavePanel::setTitle(&panel, Some(&ns_title));
        }
        if let Some(prompt) = prompt {
            let ns_prompt = NSString::from_str(prompt);
            NSSavePanel::setPrompt(&panel, Some(&ns_prompt));
        }
        // 安全配置：不自动解析 Finder Alias 替身，不把 .app 等文件包当作普通目录展开。
        panel.setResolvesAliases(false);
        panel.setTreatsFilePackagesAsDirectories(false);

        let completion_state: Mutex<
            Option<(
                Retained<NSOpenPanel>,
                oneshot::Sender<Result<Vec<PathBuf>, String>>,
            )>,
        > = Mutex::new(Some((panel.clone(), sender)));
        let handler: RcBlock<dyn Fn(NSModalResponse)> =
            RcBlock::new(move |response: NSModalResponse| {
                let Ok(mut guard) = completion_state.lock() else {
                    return;
                };
                let Some((panel, tx)) = guard.take() else {
                    return;
                };
                let result = if response == NSModalResponseOK {
                    collect_selected_paths(&panel)
                } else {
                    // 用户取消或中止时一律返回空列表，绝不返回错误。
                    Ok(Vec::new())
                };
                let _ = tx.send(result);
            });

        let parent_window: Option<&NSWindow> = parent_ns_window
            .filter(|ptr| !ptr.is_null())
            .map(|ptr| unsafe { &*ptr.cast::<NSWindow>() });
        if let Some(window) = parent_window {
            panel.beginSheetModalForWindow_completionHandler(window, &handler);
        } else {
            panel.beginWithCompletionHandler(&handler);
        }
    }

    fn collect_selected_paths(panel: &NSOpenPanel) -> Result<Vec<PathBuf>, String> {
        let urls = panel.URLs();
        if urls.len() > MAX_ROOTS {
            return Err(format!("一次最多选择 {MAX_ROOTS} 个文件或文件夹。"));
        }
        let mut paths = Vec::with_capacity(urls.len());
        for url in urls.iter() {
            let resolved = url.filePathURL().unwrap_or(url);
            if !resolved.isFileURL() {
                continue;
            }
            let Some(path) = resolved.path() else {
                return Err("所选项不是可读取的本机文件或文件夹。".into());
            };
            let path = path.to_string();
            if path.is_empty() {
                return Err("所选项不是可读取的本机文件或文件夹。".into());
            }
            paths.push(PathBuf::from(path));
        }
        Ok(paths)
    }
}

/// macOS 主线程从 `NSPasteboard` 采集的原始剪贴板内容（不含磁盘 I/O，随后交工作线程 `capture` 校验落盘）。
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MacClipboardRaw {
    Empty,
    Paths(Vec<PathBuf>),
    Image {
        bytes: Vec<u8>,
        extension: &'static str,
    },
}

/// 原始未压缩 TIFF（如 4K Retina 截图）转码 PNG 前的防御性字节上限，防止主线程解大位图 OOM；
/// 转码后的 PNG 仍须在 `capture_clipboard_image_bytes` 中严格满足 `MAX_IMAGE_BYTES`（5 MiB）限制。
#[cfg(any(target_os = "macos", test))]
const MAX_CLIPBOARD_TIFF_BYTES: usize = 64 * 1024 * 1024;

#[cfg(any(target_os = "macos", test))]
fn check_clipboard_tiff_byte_limit(byte_len: usize) -> Result<bool, String> {
    if byte_len == 0 {
        return Ok(false);
    }
    if byte_len > MAX_CLIPBOARD_TIFF_BYTES {
        return Err("单张图片不能超过 5 MiB。".into());
    }
    Ok(true)
}

/// 统一裁剪 macOS 剪贴板读取优先级：
/// 1. 优先返回文件/文件夹路径（不读取附带缩略图，防重）；
/// 2. 无路径但存在纯文本时返回空（不提取富文本附带图）；
/// 3. 依次探测直接支持的光栅图（PNG/JPEG/WebP/GIF），缺失时再将 `NSPasteboardTypeTIFF` 转码为 PNG。
#[cfg(any(target_os = "macos", test))]
fn resolve_macos_clipboard_raw<FDirect, FTiff>(
    paths: Vec<PathBuf>,
    has_plain_text: bool,
    mut read_direct_image: FDirect,
    mut read_tiff_as_png: FTiff,
) -> Result<MacClipboardRaw, String>
where
    FDirect: FnMut() -> Option<(Vec<u8>, &'static str)>,
    FTiff: FnMut() -> Result<Option<Vec<u8>>, String>,
{
    if !paths.is_empty() {
        return Ok(MacClipboardRaw::Paths(paths));
    }
    // 存在纯文本时不提取附带图片，避免富文本/文字复制被误判为图片附件。
    if has_plain_text {
        return Ok(MacClipboardRaw::Empty);
    }
    if let Some((bytes, extension)) = read_direct_image()
        && !bytes.is_empty()
    {
        return Ok(MacClipboardRaw::Image { bytes, extension });
    }
    if let Some(png_bytes) = read_tiff_as_png()?
        && !png_bytes.is_empty()
    {
        return Ok(MacClipboardRaw::Image {
            bytes: png_bytes,
            extension: "png",
        });
    }
    Ok(MacClipboardRaw::Empty)
}

#[cfg(target_os = "macos")]
fn transcode_tiff_data_to_png(data: &objc2_foundation::NSData) -> Result<Option<Vec<u8>>, String> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey};
    use objc2_foundation::NSDictionary;

    if !check_clipboard_tiff_byte_limit(data.len())? {
        return Ok(None);
    }
    let Some(rep) = NSBitmapImageRep::imageRepWithData(data) else {
        return Ok(None);
    };
    let properties: Retained<NSDictionary<NSBitmapImageRepPropertyKey, AnyObject>> =
        NSDictionary::new();
    // SAFETY: 传入类型严格匹配的空不可变属性字典，无任意条目，满足 AppKit `representationUsingType:properties:` 泛型约束。
    let Some(png_data) = (unsafe {
        rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties)
    }) else {
        return Ok(None);
    };
    let bytes = png_data.to_vec();
    Ok((!bytes.is_empty()).then_some(bytes))
}

/// 将 `read_clipboard_raw` 采集到的原始内容统一导入 `capture` 句柄校验与暂存链路。
#[cfg(any(target_os = "macos", test))]
pub(crate) fn capture_clipboard_raw(raw: MacClipboardRaw) -> Result<Vec<CapturedInput>, String> {
    match raw {
        MacClipboardRaw::Empty => Ok(Vec::new()),
        MacClipboardRaw::Paths(paths) => capture(paths),
        MacClipboardRaw::Image { bytes, extension } => {
            capture_clipboard_image_bytes(&bytes, extension)
        }
    }
}

/// macOS 主线程从系统通用剪贴板（`NSPasteboard::generalPasteboard`）读取用户复制的文件/文件夹 URL 或光栅图片：
/// - 优先读取 `NSPasteboardTypeFileURL`（等价 Windows `CF_HDROP`），经 `NSURL::filePathURL` 解析文件引用 URL；
///   绝不把普通文字当作本机路径，也绝不误将 Finder 文件缩略图当作额外图片重复粘贴；
/// - 若无文件 URL 且无纯文本，则依次读取 PNG / JPEG / WebP / GIF 光栅图，
///   缺失时兼容 Preview / Safari 等仅写入 `NSPasteboardTypeTIFF` 的剪贴板，经 `NSBitmapImageRep` 转码为 PNG 后走同一暂存链路。
#[cfg(target_os = "macos")]
pub(crate) fn read_clipboard_raw() -> Result<MacClipboardRaw, String> {
    use objc2_app_kit::{
        NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypePNG, NSPasteboardTypeString,
        NSPasteboardTypeTIFF,
    };
    use objc2_foundation::{NSString, NSURL};

    let pasteboard = NSPasteboard::generalPasteboard();
    let mut paths = Vec::new();
    if let Some(items) = pasteboard.pasteboardItems() {
        for item in items.iter() {
            let Some(raw_url) = item.stringForType(unsafe { NSPasteboardTypeFileURL }) else {
                continue;
            };
            let Some(url) = NSURL::URLWithString(&raw_url) else {
                continue;
            };
            let resolved = url.filePathURL().unwrap_or(url);
            if !resolved.isFileURL() {
                continue;
            }
            let Some(path) = resolved.path() else {
                return Err("复制的文件路径无效。".into());
            };
            let path_text = path.to_string();
            if path_text.is_empty() {
                return Err("复制的文件路径无效。".into());
            }
            paths.push(PathBuf::from(path_text));
            if paths.len() > MAX_ROOTS {
                return Err(format!("一次最多粘贴 {MAX_ROOTS} 个文件或文件夹。"));
            }
        }
    }
    let has_plain_text = paths.is_empty()
        && pasteboard
            .stringForType(unsafe { NSPasteboardTypeString })
            .is_some();

    resolve_macos_clipboard_raw(
        paths,
        has_plain_text,
        || {
            if let Some(data) = pasteboard.dataForType(unsafe { NSPasteboardTypePNG }) {
                let bytes = data.to_vec();
                if !bytes.is_empty() {
                    return Some((bytes, "png"));
                }
            }
            for (uti, ext) in [
                ("public.jpeg", "jpg"),
                ("org.webmproject.webp", "webp"),
                ("com.compuserve.gif", "gif"),
            ] {
                let pb_type = NSString::from_str(uti);
                if let Some(data) = pasteboard.dataForType(&pb_type) {
                    let bytes = data.to_vec();
                    if !bytes.is_empty() {
                        return Some((bytes, ext));
                    }
                }
            }
            None
        },
        || {
            let Some(data) = pasteboard.dataForType(unsafe { NSPasteboardTypeTIFF }) else {
                return Ok(None);
            };
            transcode_tiff_data_to_png(&data)
        },
    )
}

#[cfg(windows)]
mod picker {
    use std::cell::RefCell;

    use super::{MAX_ROOTS, Mode, PathBuf};
    use windows::Win32::Foundation::{HWND, S_OK};
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, CoTaskMemFree};
    use windows::Win32::UI::Shell::{
        CDCS_ENABLEDVISIBLE, CDCS_VISIBLE, FDE_OVERWRITE_RESPONSE, FDE_SHAREVIOLATION_RESPONSE,
        FDEOR_DEFAULT, FDESVR_DEFAULT, FOS_ALLOWMULTISELECT, FOS_FILEMUSTEXIST,
        FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, FileOpenDialog, IFileDialog,
        IFileDialogControlEvents, IFileDialogControlEvents_Impl, IFileDialogCustomize,
        IFileDialogEvents, IFileDialogEvents_Impl, IFileOpenDialog, IShellItem, IShellItemArray,
        SIGDN_FILESYSPATH,
    };
    use windows::core::{BOOL, ComObject, Interface, Ref, Result as WinResult, implement, w};

    // 此 ID 仅用于当前系统对话框自定义控件及其事件。
    const ADD_SELECTED: u32 = 1001;
    type Selection = Result<Vec<PathBuf>, String>;

    #[implement(IFileDialogEvents, IFileDialogControlEvents)]
    struct MixedSelection {
        result: RefCell<Option<Selection>>,
    }

    impl IFileDialogEvents_Impl for MixedSelection_Impl {
        fn OnFileOk(&self, _: Ref<'_, IFileDialog>) -> WinResult<()> {
            Ok(())
        }
        fn OnFolderChanging(
            &self,
            _: Ref<'_, IFileDialog>,
            _: Ref<'_, IShellItem>,
        ) -> WinResult<()> {
            Ok(())
        }
        fn OnFolderChange(&self, dialog: Ref<'_, IFileDialog>) -> WinResult<()> {
            let controls: IFileDialogCustomize = dialog.ok()?.cast()?;
            unsafe { controls.SetControlState(ADD_SELECTED, CDCS_VISIBLE) }
        }
        fn OnSelectionChange(&self, dialog: Ref<'_, IFileDialog>) -> WinResult<()> {
            let dialog: IFileOpenDialog = dialog.ok()?.cast()?;
            let controls: IFileDialogCustomize = dialog.cast()?;
            let enabled = unsafe { dialog.GetSelectedItems().and_then(|items| items.GetCount()) }
                .is_ok_and(|count| count > 0);
            unsafe {
                controls.SetControlState(
                    ADD_SELECTED,
                    if enabled {
                        CDCS_ENABLEDVISIBLE
                    } else {
                        CDCS_VISIBLE
                    },
                )
            }
        }
        fn OnShareViolation(
            &self,
            _: Ref<'_, IFileDialog>,
            _: Ref<'_, IShellItem>,
        ) -> WinResult<FDE_SHAREVIOLATION_RESPONSE> {
            Ok(FDESVR_DEFAULT)
        }
        fn OnTypeChange(&self, _: Ref<'_, IFileDialog>) -> WinResult<()> {
            Ok(())
        }
        fn OnOverwrite(
            &self,
            _: Ref<'_, IFileDialog>,
            _: Ref<'_, IShellItem>,
        ) -> WinResult<FDE_OVERWRITE_RESPONSE> {
            Ok(FDEOR_DEFAULT)
        }
    }

    impl IFileDialogControlEvents_Impl for MixedSelection_Impl {
        fn OnItemSelected(
            &self,
            _: Ref<'_, IFileDialogCustomize>,
            _: u32,
            _: u32,
        ) -> WinResult<()> {
            Ok(())
        }
        fn OnButtonClicked(
            &self,
            controls: Ref<'_, IFileDialogCustomize>,
            id: u32,
        ) -> WinResult<()> {
            if id != ADD_SELECTED {
                return Ok(());
            }
            let dialog: IFileOpenDialog = controls.ok()?.cast()?;
            let paths = unsafe { dialog.GetSelectedItems() }
                .map_err(|error| format!("无法取得所选文件和文件夹：{error}"))
                .and_then(|items| selected_paths(&items));
            // 用户需要在一个窗口混选；“打开”仍用于进入文件夹，只在点击“添加所选项”时确认列表中的选取。
            // Close 后系统不提供 GetResults，先保存本次选择；不把未选中的当前目录作为附件。
            if matches!(&paths, Ok(paths) if paths.is_empty()) {
                return Ok(());
            }
            *self.result.borrow_mut() = Some(paths);
            let closed = unsafe { dialog.Close(S_OK) };
            if closed.is_err() {
                self.result.borrow_mut().take();
            }
            closed
        }
        fn OnCheckButtonToggled(
            &self,
            _: Ref<'_, IFileDialogCustomize>,
            _: u32,
            _: BOOL,
        ) -> WinResult<()> {
            Ok(())
        }
        fn OnControlActivating(&self, _: Ref<'_, IFileDialogCustomize>, _: u32) -> WinResult<()> {
            Ok(())
        }
    }

    pub(super) fn choose(parent: isize, mode: Mode) -> Selection {
        // 与项目选择器共用现有主线程 STA；只为输入区混选安装自定义确认，不改变项目选择和旧缓存。
        unsafe {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
                    .map_err(|error| format!("无法打开文件选择器：{error}"))?;
            let mut options = dialog.GetOptions().map_err(|error| error.to_string())?
                | FOS_FORCEFILESYSTEM
                | FOS_PATHMUSTEXIST
                | FOS_FILEMUSTEXIST;
            if !matches!(mode, Mode::Project) {
                options |= FOS_ALLOWMULTISELECT;
            }
            if matches!(mode, Mode::Folders | Mode::Project) {
                options |= FOS_PICKFOLDERS;
            }
            if matches!(mode, Mode::Project) {
                dialog
                    .SetTitle(w!("添加文件夹"))
                    .map_err(|error| error.to_string())?;
                dialog
                    .SetOkButtonLabel(w!("添加文件夹"))
                    .map_err(|error| error.to_string())?;
            }
            dialog
                .SetOptions(options)
                .map_err(|error| error.to_string())?;

            let mixed = if matches!(mode, Mode::Mixed) {
                dialog
                    .SetTitle(w!("添加文件和文件夹"))
                    .map_err(|error| error.to_string())?;
                let controls: IFileDialogCustomize =
                    dialog.cast().map_err(|error| error.to_string())?;
                controls
                    .AddPushButton(ADD_SELECTED, w!("添加所选项"))
                    .map_err(|error| error.to_string())?;
                controls
                    .MakeProminent(ADD_SELECTED)
                    .map_err(|error| error.to_string())?;
                controls
                    .SetControlState(ADD_SELECTED, CDCS_VISIBLE)
                    .map_err(|error| error.to_string())?;
                let events = ComObject::new(MixedSelection {
                    result: RefCell::new(None),
                });
                let cookie = dialog
                    .Advise(&events.to_interface::<IFileDialogEvents>())
                    .map_err(|error| error.to_string())?;
                Some((events, cookie))
            } else {
                None
            };
            let shown = dialog.Show(Some(HWND(parent as _)));
            let result = mixed.and_then(|(events, cookie)| {
                let _ = dialog.Unadvise(cookie);
                events.result.borrow_mut().take()
            });
            if let Err(error) = shown {
                if error.code().0 as u32 == 0x800704c7 {
                    return Ok(Vec::new());
                }
                return Err(format!("文件选择失败：{error}"));
            }
            result.unwrap_or_else(|| {
                let items = dialog.GetResults().map_err(|error| error.to_string())?;
                selected_paths(&items)
            })
        }
    }

    fn selected_paths(items: &IShellItemArray) -> Selection {
        unsafe {
            let count = items.GetCount().map_err(|error| error.to_string())? as usize;
            if count > MAX_ROOTS {
                return Err(format!("一次最多选择 {MAX_ROOTS} 个文件或文件夹。"));
            }
            let mut paths = Vec::with_capacity(count);
            for index in 0..count {
                let item = items
                    .GetItemAt(index as u32)
                    .map_err(|error| error.to_string())?;
                let name = item
                    .GetDisplayName(SIGDN_FILESYSPATH)
                    .map_err(|error| format!("所选项不是可读取的本机文件或文件夹：{error}"))?;
                let path = name.to_string().map_err(|error| error.to_string());
                CoTaskMemFree(Some(name.0 as _));
                paths.push(PathBuf::from(path?));
            }
            Ok(paths)
        }
    }
}

#[cfg(windows)]
pub(crate) fn clipboard() -> Result<Vec<PathBuf>, String> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows_sys::Win32::UI::Shell::DragQueryFileW;
    // 用户要求资源管理器 Ctrl+C / 输入区 Ctrl+V；只读取 CF_HDROP，不把普通文字当作本机路径。
    const CF_HDROP: u32 = 15;
    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP) == 0 {
            return Ok(Vec::new());
        }
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err("剪贴板正被其他程序占用，请重新粘贴。".into());
        }
        struct Clipboard;
        impl Drop for Clipboard {
            fn drop(&mut self) {
                unsafe {
                    CloseClipboard();
                }
            }
        }
        let _clipboard = Clipboard;
        let data = GetClipboardData(CF_HDROP);
        if data.is_null() {
            return Err("无法读取复制的文件和文件夹。".into());
        }
        let count = DragQueryFileW(data as _, u32::MAX, std::ptr::null_mut(), 0);
        if count as usize > MAX_ROOTS {
            return Err("一次最多粘贴 16 个文件或文件夹。".into());
        }
        let mut paths = Vec::new();
        for index in 0..count {
            let length = DragQueryFileW(data as _, index, std::ptr::null_mut(), 0);
            if length == 0 || length > 32_767 {
                return Err("复制的文件路径无效。".into());
            }
            let mut buffer = vec![0u16; length as usize + 1];
            if DragQueryFileW(data as _, index, buffer.as_mut_ptr(), buffer.len() as u32) != length
            {
                return Err("剪贴板内容已变化，请重新复制。".into());
            }
            use std::os::windows::ffi::OsStringExt;
            paths.push(PathBuf::from(std::ffi::OsString::from_wide(
                &buffer[..length as usize],
            )));
        }
        Ok(paths)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_inputs_read_files_nested_folders_and_empty_directories() {
        let temporary = tempfile::tempdir().unwrap();
        let directory = temporary.path().join("素材");
        std::fs::create_dir_all(directory.join("子目录/空目录")).unwrap();
        std::fs::write(directory.join("子目录/说明.txt"), b"hello").unwrap();
        let file = temporary.path().join("empty.txt");
        std::fs::write(&file, []).unwrap();
        let inputs = read_legacy(capture(vec![directory, file]).unwrap()).unwrap();
        assert_eq!(inputs[0].kind, "folder");
        assert_eq!(inputs[0].size, 5);
        assert_eq!(inputs[0].directories, ["子目录", "子目录/空目录"]);
        assert_eq!(inputs[0].files[0].path, "子目录/说明.txt");
        assert_eq!(inputs[0].files[0].data, "aGVsbG8=");
        assert_eq!(inputs[1].kind, "file");
        assert_eq!(inputs[1].size, 0);
        assert_eq!(inputs[1].files[0].data, "");
    }

    #[test]
    fn local_inputs_reject_missing_files_and_limits_without_skipping_entries() {
        let temporary = tempfile::tempdir().unwrap();
        assert!(capture(vec![temporary.path().join("missing")]).is_err());
        assert!(
            capture(vec![temporary.path().to_owned(); 17])
                .err()
                .unwrap()
                .contains("16")
        );
        let file = temporary.path().join("large.bin");
        let size = 40 * 1024 * 1024 + 13;
        std::fs::File::create(&file).unwrap().set_len(size).unwrap();
        assert!(
            read_legacy(capture(vec![file.clone()]).unwrap())
                .unwrap_err()
                .contains("12 MiB")
        );
        {
            let result = stage(
                capture(vec![file]).unwrap(),
                false,
                false,
                temporary.path(),
                "isolated-desktop",
            )
            .unwrap();
            assert_eq!(result[0]["size"], size);
            assert!(result[0].get("staged").is_some());
            assert!(result[0].get("files").is_none(), "原生命令的回包只含引用");
        }
    }

    #[test]
    fn local_inputs_picker_mode_mapping_and_flags() {
        assert_eq!(mode_from_folders(None), Mode::Mixed);
        assert_eq!(mode_from_folders(Some(false)), Mode::Files);
        assert_eq!(mode_from_folders(Some(true)), Mode::Folders);

        assert_eq!(
            picker_flags(Mode::Mixed),
            PickerFlags {
                can_choose_files: true,
                can_choose_directories: true,
                allows_multiple_selection: true,
            }
        );
        assert_eq!(
            picker_flags(Mode::Files),
            PickerFlags {
                can_choose_files: true,
                can_choose_directories: false,
                allows_multiple_selection: true,
            }
        );
        assert_eq!(
            picker_flags(Mode::Folders),
            PickerFlags {
                can_choose_files: false,
                can_choose_directories: true,
                allows_multiple_selection: true,
            }
        );
        assert_eq!(
            picker_flags(Mode::Project),
            PickerFlags {
                can_choose_files: false,
                can_choose_directories: true,
                allows_multiple_selection: false,
            }
        );
    }

    #[test]
    fn local_inputs_empty_selection_returns_empty_array_for_legacy_and_staged() {
        let temporary = tempfile::tempdir().unwrap();
        let legacy_inputs = capture(Vec::new()).unwrap();
        assert!(legacy_inputs.is_empty());
        let legacy_payload = serde_json::to_value(read_legacy(legacy_inputs).unwrap()).unwrap();
        assert_eq!(legacy_payload, serde_json::json!([]));

        let staged_inputs = capture(Vec::new()).unwrap();
        let staged_payload = stage(
            staged_inputs,
            false,
            false,
            temporary.path(),
            "isolated-desktop",
        )
        .unwrap();
        assert_eq!(staged_payload, serde_json::json!([]));
    }

    #[test]
    fn local_inputs_staged_vs_inline_payload_shape_and_image_limits() {
        let temporary = tempfile::tempdir().unwrap();
        let doc = temporary.path().join("note.txt");
        std::fs::write(&doc, b"hello elves").unwrap();

        let inline =
            serde_json::to_value(read_legacy(capture(vec![doc.clone()]).unwrap()).unwrap())
                .unwrap();
        assert_eq!(inline[0]["kind"], "file");
        assert_eq!(inline[0]["name"], "note.txt");
        assert_eq!(inline[0]["size"], 11);
        assert!(inline[0].get("staged").is_none());
        assert_eq!(inline[0]["files"][0]["path"], "note.txt");
        assert_eq!(inline[0]["files"][0]["data"], "aGVsbG8gZWx2ZXM=");

        let staged = stage(
            capture(vec![doc]).unwrap(),
            false,
            false,
            temporary.path(),
            "desktop-dev-1",
        )
        .unwrap();
        assert_eq!(staged[0]["kind"], "file");
        assert_eq!(staged[0]["name"], "note.txt");
        assert_eq!(staged[0]["size"], 11);
        assert!(staged[0].get("staged").is_some());
        assert!(staged[0].get("files").is_none());

        let image = temporary.path().join("preview.png");
        std::fs::write(&image, b"png-bytes").unwrap();
        let inline_image = stage(
            capture(vec![image.clone()]).unwrap(),
            true,
            false,
            temporary.path(),
            "desktop-dev-1",
        )
        .unwrap();
        assert!(inline_image[0].get("staged").is_none());
        assert_eq!(inline_image[0]["files"][0]["path"], "preview.png");

        let staged_image = stage(
            capture(vec![image]).unwrap(),
            true,
            true,
            temporary.path(),
            "desktop-dev-1",
        )
        .unwrap();
        assert!(staged_image[0].get("staged").is_some());
        assert!(staged_image[0].get("files").is_none());

        let oversized_image = temporary.path().join("huge.png");
        std::fs::File::create(&oversized_image)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES + 1)
            .unwrap();
        let err = stage(
            capture(vec![oversized_image]).unwrap(),
            true,
            false,
            temporary.path(),
            "desktop-dev-1",
        )
        .unwrap_err();
        assert!(err.contains("5 MiB"));
    }

    #[test]
    fn local_inputs_enforce_entry_count_and_depth_limits() {
        let temporary = tempfile::tempdir().unwrap();
        let many_dir = temporary.path().join("many");
        std::fs::create_dir_all(&many_dir).unwrap();
        for index in 0..=MAX_ENTRIES {
            std::fs::write(many_dir.join(format!("f{index}.txt")), b"x").unwrap();
        }
        let err = capture(vec![many_dir]).err().unwrap();
        assert!(err.contains("512"));

        let mut deep = temporary.path().join("deep");
        for depth in 0..=33 {
            deep = deep.join(format!("d{depth}"));
        }
        std::fs::create_dir_all(&deep).unwrap();
        let err = capture(vec![temporary.path().join("deep")]).err().unwrap();
        assert!(err.contains("32"));
    }

    #[test]
    fn macos_picker_dialog_copy_matches_windows_modes() {
        assert_eq!(
            picker_dialog_copy(Mode::Project),
            (Some("添加文件夹"), Some("添加文件夹"))
        );
        assert_eq!(
            picker_dialog_copy(Mode::Mixed),
            (Some("添加文件和文件夹"), Some("添加所选项"))
        );
        assert_eq!(
            picker_dialog_copy(Mode::Folders),
            (Some("选择文件夹"), Some("选择"))
        );
        assert_eq!(
            picker_dialog_copy(Mode::Files),
            (Some("选择文件"), Some("选择"))
        );
    }

    #[test]
    fn macos_clipboard_image_bytes_capture_and_stage_through_same_pipeline() {
        let png_stub = b"\x89PNG\r\n\x1a\npayload";
        let captured = capture_clipboard_image_bytes(png_stub, "PNG")
            .expect("合法 PNG 字节流应走统一 capture 链路");
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].kind, "file");
        assert_eq!(captured[0].name, "clipboard-image.png");
        let legacy = read_legacy(captured).expect("已打开句柄应可完整读取");
        assert_eq!(legacy[0].size, png_stub.len() as u64);

        let oversized = vec![0u8; (MAX_IMAGE_BYTES as usize) + 1];
        assert!(
            capture_clipboard_image_bytes(&oversized, "png")
                .err()
                .unwrap()
                .contains("5 MiB")
        );
        assert!(capture_clipboard_image_bytes(b"data", "bmp").is_err());
        assert!(
            capture_clipboard_image_bytes(&[], "png")
                .unwrap()
                .is_empty()
        );
        assert!(
            capture_clipboard_raw(MacClipboardRaw::Empty)
                .unwrap()
                .is_empty()
        );
        let from_raw = capture_clipboard_raw(MacClipboardRaw::Image {
            bytes: png_stub.to_vec(),
            extension: "png",
        })
        .unwrap();
        assert_eq!(from_raw.len(), 1);

        let dir = tempfile::tempdir().unwrap();
        let sample = dir.path().join("note.txt");
        std::fs::write(&sample, b"mac-clip").unwrap();
        let from_paths = capture_clipboard_raw(MacClipboardRaw::Paths(vec![sample])).unwrap();
        assert_eq!(from_paths.len(), 1);
        assert_eq!(from_paths[0].name, "note.txt");
    }

    #[test]
    fn macos_clipboard_resolution_supports_tiff_fallback_and_preserves_dedup_priority() {
        let png_from_tiff = b"\x89PNG\r\n\x1a\ntiff-converted".to_vec();

        // 1. 存在 FileURL 时优先返回路径，不得触碰图片或 TIFF 读取器（防止 Finder 缩略图重复粘贴）。
        let mut tiff_called = false;
        let path_result = resolve_macos_clipboard_raw(
            vec![PathBuf::from("/tmp/example.png")],
            false,
            || panic!("存在文件 URL 时不应再读取剪贴板位图"),
            || {
                tiff_called = true;
                Ok(Some(png_from_tiff.clone()))
            },
        )
        .unwrap();
        assert_eq!(
            path_result,
            MacClipboardRaw::Paths(vec![PathBuf::from("/tmp/example.png")])
        );
        assert!(!tiff_called);

        // 2. 存在纯文本时不提取图片与 TIFF，防止富文本复制误贴图片。
        let text_result = resolve_macos_clipboard_raw(
            Vec::new(),
            true,
            || panic!("存在纯文本时不应读取剪贴板位图"),
            || panic!("存在纯文本时不应转码 TIFF"),
        )
        .unwrap();
        assert_eq!(text_result, MacClipboardRaw::Empty);

        // 3. 同时存在 PNG 与 TIFF 时优先直取 PNG，不触发多余 TIFF 转码。
        let direct_png = b"\x89PNG\r\n\x1a\ndirect".to_vec();
        let direct_result = resolve_macos_clipboard_raw(
            Vec::new(),
            false,
            || Some((direct_png.clone(), "png")),
            || panic!("已有直接 PNG 时不应回退转码 TIFF"),
        )
        .unwrap();
        assert_eq!(
            direct_result,
            MacClipboardRaw::Image {
                bytes: direct_png,
                extension: "png",
            }
        );

        // 4. 仅存在 NSPasteboardTypeTIFF（Preview / Safari 等）时转码为 PNG 并走同一 capture + stage 暂存链路。
        let tiff_raw = resolve_macos_clipboard_raw(
            Vec::new(),
            false,
            || None,
            || Ok(Some(png_from_tiff.clone())),
        )
        .unwrap();
        assert_eq!(
            tiff_raw,
            MacClipboardRaw::Image {
                bytes: png_from_tiff.clone(),
                extension: "png",
            }
        );
        let dir = tempfile::tempdir().unwrap();
        let captured = capture_clipboard_raw(tiff_raw).unwrap();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].name, "clipboard-image.png");
        let staged = stage(captured, true, true, dir.path(), "mac-desktop-tiff").unwrap();
        assert_eq!(staged[0]["kind"], "file");
        assert_eq!(staged[0]["name"], "clipboard-image.png");
        assert_eq!(staged[0]["size"], png_from_tiff.len() as u64);
        assert!(staged[0].get("staged").is_some());

        // 5. 空 TIFF 与超大 TIFF 防御边界校验。
        assert_eq!(check_clipboard_tiff_byte_limit(0).unwrap(), false);
        assert_eq!(
            check_clipboard_tiff_byte_limit(MAX_CLIPBOARD_TIFF_BYTES).unwrap(),
            true
        );
        assert!(
            check_clipboard_tiff_byte_limit(MAX_CLIPBOARD_TIFF_BYTES + 1)
                .unwrap_err()
                .contains("5 MiB")
        );
        let empty_tiff =
            resolve_macos_clipboard_raw(Vec::new(), false, || None, || Ok(Some(Vec::new())))
                .unwrap();
        assert_eq!(empty_tiff, MacClipboardRaw::Empty);
    }
}
