//! 工作区只读预览；旧文件接口保留原有响应，新能力不开放通用原文件下载。
use super::*;
use serde::Deserialize;
use std::io::{Seek, SeekFrom};

mod formats;
pub(crate) mod media;
mod text;

const SAMPLE: usize = 4096;
const CHUNK: usize = 256 * 1024;

#[derive(Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Window {
    direction: Option<String>,
    offset: Option<u64>,
    version: Option<String>,
    page: Option<usize>,
    sheet: Option<usize>,
    representation: Option<String>,
}

fn io_error(_: std::io::Error) -> ApiError {
    ApiError::new(503, "无法读取文件，请检查原文件或重试")
}
fn changed() -> ApiError {
    ApiError::new(409, "原文件已变化，请重新打开")
}

fn version(file: &File) -> Result<String, ApiError> {
    let m = file.metadata().map_err(io_error)?;
    #[cfg(windows)]
    let identity = {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{
                BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FileBasicInfo,
                GetFileInformationByHandle, GetFileInformationByHandleEx,
            },
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(|_| changed())?;
        let mut basic = FILE_BASIC_INFO::default();
        unsafe {
            GetFileInformationByHandleEx(
                HANDLE(file.as_raw_handle()),
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                std::mem::size_of::<FILE_BASIC_INFO>() as u32,
            )
        }
        .map_err(|_| changed())?;
        (
            info.dwVolumeSerialNumber as u64,
            ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
            basic.ChangeTime,
        )
    };
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        (m.dev(), m.ino(), m.ctime(), m.ctime_nsec())
    };
    let modified = m.modified().map_err(io_error)?;
    Ok(elves_core::sha256_hex(&format!(
        "{identity:?}:{}:{modified:?}",
        m.len()
    )))
}

fn sample(file: &mut File, size: u64) -> Result<Vec<u8>, ApiError> {
    file.rewind().map_err(io_error)?;
    let mut buf = vec![0; size.min(SAMPLE as u64) as usize];
    file.read_exact(&mut buf).map_err(io_error)?;
    Ok(buf)
}

// 用户要求（UI-005）：文件右键菜单按真实文件能力隐藏不适用项，而非仅靠扩展名猜测。
// probe_disk_file() 与 inspect() 共用唯一的 classify_disk_file() 真源分类，
// 避免探测逻辑与实际预览分支长期并行产生漂移；探测模式仍仅做轻量校验，不执行 PDF 页渲染或全量文档解析。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DiskFileCapabilities {
    pub size: u64,
    pub can_preview: bool,
    pub can_open_browser_desktop: bool,
    pub can_open_browser_android: bool,
    pub is_text_like: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ClassifyMode {
    Probe,
    Inspect,
}

enum TextClassification {
    InspectSmall(Vec<u8>),
    InspectLarge(Option<text::Encoding>),
    Probed {
        can_preview: bool,
        is_text_like: bool,
    },
}

enum DiskFileClass {
    Media {
        mime: &'static str,
    },
    MediaUnsupported,
    Raster {
        mime: &'static str,
        probe: formats::RasterProbe,
    },
    RasterInvalid,
    Svg {
        oversized: bool,
        safe: bool,
        bytes: Option<Vec<u8>>,
        is_text_like: bool,
    },
    Pdf {
        valid: bool,
        within_preview_budget: bool,
    },
    Archive {
        admission: Result<formats::ZipAdmissionSummary, String>,
    },
    Office {
        admission: Result<formats::ZipAdmissionSummary, String>,
    },
    LegacyOffice,
    BlockedBinary,
    Delimited(TextClassification),
    TextLike {
        is_html: bool,
        text: TextClassification,
    },
}

fn read_all_bytes(file: &mut File, size: u64) -> Result<Vec<u8>, ApiError> {
    file.rewind().map_err(io_error)?;
    let mut bytes = vec![0; size as usize];
    file.read_exact(&mut bytes).map_err(io_error)?;
    Ok(bytes)
}

fn file_content_from_side_bytes(
    root: &Path,
    path: &str,
    size: u64,
    log: bool,
    bytes: Vec<u8>,
) -> Result<Value, ApiError> {
    file_content_from_side(root, path, log, Side::regular(size, bytes, false, None))
}

fn is_valid_utf16_bom_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 2
        && (bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]))
        && (bytes.len() - 2) % 2 == 0
        && log_preview_text(bytes, false).is_some()
}

fn is_valid_utf16_bom_file(
    file: &mut File,
    size: u64,
    prefix: &[u8],
    ext: &str,
) -> Result<bool, ApiError> {
    if size < 2
        || !(prefix.starts_with(&[0xff, 0xfe]) || prefix.starts_with(&[0xfe, 0xff]))
        || (size - 2) % 2 != 0
    {
        return Ok(false);
    }
    if size > MAX_TEXT_BYTES as u64 {
        let Some(enc) = text::encoding_for(prefix, ext) else {
            return Ok(false);
        };
        return text::can_read_initial_window(file, size, enc, ext);
    }
    if size <= SAMPLE as u64 {
        return Ok(is_valid_utf16_bom_bytes(prefix));
    }
    let bytes = read_all_bytes(file, size)?;
    Ok(is_valid_utf16_bom_bytes(&bytes))
}

fn disk_is_valid_text(
    file: &mut File,
    size: u64,
    prefix: &[u8],
    ext: &str,
) -> Result<bool, ApiError> {
    if size == 0 {
        return Ok(true);
    }
    if size > MAX_TEXT_BYTES as u64 {
        let Some(enc) = text::encoding_for(prefix, ext) else {
            return Ok(false);
        };
        // 对齐 text::window 实际首窗（普通文本前 256 KiB、.log 末尾 256 KiB）与 UTF-16 奇偶/解码校验。
        return text::can_read_initial_window(file, size, enc, ext);
    }
    if ext == "log" {
        // <= 4 MiB .log 实际走 log_preview_text，允许 ANSI 控制字符（如 ESC 0x1b），不能先被 text::encoding 拦截。
        let utf16 = prefix.starts_with(&[0xff, 0xfe]) || prefix.starts_with(&[0xfe, 0xff]);
        if utf16 {
            return is_valid_utf16_bom_file(file, size, prefix, ext);
        }
        if prefix.contains(&0)
            || std::str::from_utf8(prefix).is_err_and(|e| e.error_len().is_some())
        {
            return Ok(false);
        }
        if size <= SAMPLE as u64 {
            return Ok(log_preview_text(prefix, false).is_some());
        }
        let bytes = read_all_bytes(file, size)?;
        return Ok(log_preview_text(&bytes, false).is_some());
    }
    if prefix.contains(&0) || std::str::from_utf8(prefix).is_err_and(|e| e.error_len().is_some()) {
        return Ok(false);
    }
    if size <= SAMPLE as u64 {
        return Ok(is_text(prefix));
    }
    let bytes = read_all_bytes(file, size)?;
    Ok(is_text(&bytes))
}

fn classify_disk_file(
    file: &mut File,
    path: &str,
    size: u64,
    prefix: &[u8],
    ext: &str,
    mode: ClassifyMode,
) -> Result<DiskFileClass, ApiError> {
    // 唯一分支优先级：先音视频，再光栅位图，再 SVG/PDF/ZIP/Office/显式不支持/分隔符表格/HTML 与通用文本。
    // 1. 音视频：仅支持容器签名命中的媒体预览；浏览器打开按确认口径统一隐藏。
    if let Some(mime) = media::mime(ext, prefix) {
        return Ok(DiskFileClass::Media { mime });
    }
    if media::extension(ext) {
        return Ok(DiskFileClass::MediaUnsupported);
    }

    // 2. 光栅位图（PNG/JPEG/GIF/WebP/ICO）：复用同一份 256 KiB 文件头与尺寸预算校验。
    if let Some(mime) = raster_mime(prefix) {
        let probe = formats::probe_raster(file, size)?;
        return Ok(DiskFileClass::Raster { mime, probe });
    }
    if raster_extension(path) {
        return Ok(DiskFileClass::RasterInvalid);
    }

    // 3. SVG 必须全量通过安全校验（<= 4 MiB 且不含脚本/外链/NUL），不能仅按 .svg 后缀放行。
    if ext == "svg" {
        if size == 0 {
            return Ok(DiskFileClass::Svg {
                oversized: false,
                safe: false,
                bytes: (mode == ClassifyMode::Inspect).then(Vec::new),
                is_text_like: true,
            });
        }
        if size > MAX_IMAGE_BYTES as u64 {
            let is_text_like = if mode == ClassifyMode::Probe {
                disk_is_valid_text(file, size, prefix, ext)?
            } else {
                false
            };
            return Ok(DiskFileClass::Svg {
                oversized: true,
                safe: false,
                bytes: None,
                is_text_like,
            });
        }
        let bytes = read_all_bytes(file, size)?;
        let safe = svg_preview_bytes(path, &bytes).is_some();
        let is_text_like = is_text(&bytes) || is_valid_utf16_bom_bytes(&bytes);
        return Ok(DiskFileClass::Svg {
            oversized: false,
            safe,
            bytes: (mode == ClassifyMode::Inspect).then_some(bytes),
            is_text_like,
        });
    }

    // 4. PDF：须匹配 %PDF- 头；桌面系统浏览器支持内置阅读，Android WebView 不内联渲染 PDF 故隐藏。
    if ext == "pdf" {
        let valid = prefix.starts_with(b"%PDF-");
        let preview_limit = if cfg!(windows) {
            32 * 1024 * 1024
        } else {
            MAX_TEXT_BYTES as u64
        };
        return Ok(DiskFileClass::Pdf {
            valid,
            within_preview_budget: valid && size <= preview_limit,
        });
    }

    // 5. ZIP（只读目录浏览）与现代 Office（表格/文档/幻灯片）：共用中央目录准入、解压体积预算与核心 XML 入口检查。
    if ext == "zip" {
        return Ok(DiskFileClass::Archive {
            admission: formats::zip_admission(file, size),
        });
    }
    if matches!(
        ext,
        "xlsx" | "xlsm" | "xltx" | "ods" | "docx" | "odt" | "pptx"
    ) {
        return Ok(DiskFileClass::Office {
            admission: formats::zip_admission(file, size),
        });
    }

    // 6. 旧版 Office 及明确拒绝展开/执行的二进制格式。
    if matches!(ext, "xls" | "doc" | "ppt") {
        return Ok(DiskFileClass::LegacyOffice);
    }
    if formats::is_explicitly_unsupported_extension(ext) {
        return Ok(DiskFileClass::BlockedBinary);
    }

    // 7. 分隔符表格（CSV/TSV）：<= 4 MiB 对齐 document_preview::delimited（全文有效无 NUL UTF-8）或有效 UTF-16 文本窗口；
    // > 4 MiB 对齐 text::window 首窗可读性；浏览器打开隐藏，编辑器可用。
    if matches!(ext, "csv" | "tsv") {
        let text = match mode {
            ClassifyMode::Inspect => {
                if size <= MAX_TEXT_BYTES as u64 {
                    TextClassification::InspectSmall(read_all_bytes(file, size)?)
                } else {
                    TextClassification::InspectLarge(text::encoding_for(prefix, ext))
                }
            }
            ClassifyMode::Probe => {
                let valid_text = if size == 0 {
                    true
                } else if size > MAX_TEXT_BYTES as u64
                    || prefix.starts_with(&[0xff, 0xfe])
                    || prefix.starts_with(&[0xfe, 0xff])
                {
                    match text::encoding_for(prefix, ext) {
                        Some(enc) => text::can_read_initial_window(file, size, enc, ext)?,
                        None => false,
                    }
                } else if prefix.contains(&0)
                    || std::str::from_utf8(prefix).is_err_and(|e| e.error_len().is_some())
                {
                    false
                } else if size <= SAMPLE as u64 {
                    std::str::from_utf8(prefix).is_ok()
                } else {
                    let bytes = read_all_bytes(file, size)?;
                    !bytes.contains(&0) && std::str::from_utf8(&bytes).is_ok()
                };
                TextClassification::Probed {
                    can_preview: valid_text,
                    is_text_like: valid_text,
                }
            }
        };
        return Ok(DiskFileClass::Delimited(text));
    }

    // 8. HTML 网页与普通代码/文本/日志/未知扩展名：统一按真实文本编码校验分流（有效 UTF-16 BOM 归入文本编辑器类）。
    let is_html = matches!(ext, "html" | "htm" | "xhtml");
    let text = match mode {
        ClassifyMode::Inspect => {
            if size <= MAX_TEXT_BYTES as u64 {
                TextClassification::InspectSmall(read_all_bytes(file, size)?)
            } else {
                TextClassification::InspectLarge(text::encoding_for(prefix, ext))
            }
        }
        ClassifyMode::Probe => {
            let can_preview = disk_is_valid_text(file, size, prefix, ext)?;
            let is_text_like = can_preview
                || (size <= MAX_TEXT_BYTES as u64
                    && ext != "log"
                    && is_valid_utf16_bom_file(file, size, prefix, ext)?);
            TextClassification::Probed {
                can_preview,
                is_text_like,
            }
        }
    };
    Ok(DiskFileClass::TextLike { is_html, text })
}

pub(crate) fn probe_disk_file(
    file: &mut File,
    path: &str,
) -> Result<DiskFileCapabilities, ApiError> {
    let size = file.metadata().map_err(io_error)?.len();
    let prefix = sample(file, size)?;
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let (can_preview, can_open_browser_desktop, can_open_browser_android, is_text_like) =
        match classify_disk_file(file, path, size, &prefix, &ext, ClassifyMode::Probe)? {
            DiskFileClass::Media { .. } => (true, false, false, false),
            DiskFileClass::MediaUnsupported
            | DiskFileClass::RasterInvalid
            | DiskFileClass::LegacyOffice
            | DiskFileClass::BlockedBinary => (false, false, false, false),
            DiskFileClass::Raster { probe, .. } => {
                // - 内置预览受 16MP / 16384 边长 / 64 MiB 解码预算约束；
                // - 桌面 file:// 浏览器打开要求真图头且匹配位图扩展名（超 16MP 的相机高分原图仍允许浏览器打开）；
                // - Android /api/workspace/view 按签名下发 image/* 且硬限 4 MiB（不走后端像素解码）。
                let (can_preview, valid_image) = match probe {
                    formats::RasterProbe::Allowed { .. } => (true, true),
                    formats::RasterProbe::BudgetExceeded(_)
                    | formats::RasterProbe::HeaderIncomplete(_) => (false, true),
                    formats::RasterProbe::Unsupported(_) => (false, false),
                };
                (
                    can_preview,
                    valid_image && raster_extension(path),
                    valid_image && size <= MAX_IMAGE_BYTES as u64,
                    false,
                )
            }
            DiskFileClass::Svg {
                safe, is_text_like, ..
            } => (safe, safe, safe, is_text_like),
            DiskFileClass::Pdf {
                valid,
                within_preview_budget,
            } => (within_preview_budget, valid, false, false),
            DiskFileClass::Archive { admission } => (admission.is_ok(), false, false, false),
            DiskFileClass::Office { admission } => {
                let admitted = matches!(
                    admission,
                    Ok(summary) if size <= 64 * 1024 * 1024 && summary.supports_office(&ext)
                );
                (admitted, false, false, false)
            }
            DiskFileClass::Delimited(TextClassification::Probed {
                can_preview,
                is_text_like,
            }) => (can_preview, false, false, is_text_like),
            DiskFileClass::TextLike {
                is_html,
                text:
                    TextClassification::Probed {
                        can_preview,
                        is_text_like,
                    },
            } => (
                can_preview,
                is_html && is_text_like,
                is_html && is_text_like && size <= MAX_TEXT_BYTES as u64,
                is_text_like,
            ),
            DiskFileClass::Delimited(_) | DiskFileClass::TextLike { .. } => unreachable!(),
        };

    Ok(DiskFileCapabilities {
        size,
        can_preview,
        can_open_browser_desktop,
        can_open_browser_android,
        is_text_like,
    })
}

fn inspect(
    root: &Path,
    path: &str,
    w: &Window,
    desktop: bool,
    if_version: Option<&str>,
) -> Result<Value, ApiError> {
    // 用户要求直接预览目录路径（含符号链接目录）时展示目录列表，不再返回 422 拒绝。
    if let Some(directory) = project_directory_preview(root, path)? {
        if w.version
            .as_ref()
            .is_some_and(|v| Some(v.as_str()) != directory["fileVersion"].as_str())
        {
            return Err(changed());
        }
        return Ok(directory);
    }
    let mut file =
        open_local(root, path)?.ok_or_else(|| ApiError::new(404, "文件不存在或已被删除"))?;
    let size = file.metadata().map_err(io_error)?.len();
    let ver = version(&file)?;
    // 静默核对使用已授权文件句柄的身份、长度和修改时间，不重复解析文档或重建媒体地址。
    if if_version == Some(ver.as_str()) {
        return Ok(json!({"ok":true, "notModified":true, "fileVersion":ver}));
    }
    if w.version.as_ref().is_some_and(|v| v != &ver) {
        return Err(changed());
    }
    let prefix = sample(&mut file, size)?;
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let delimited = matches!(ext.as_str(), "csv" | "tsv");
    let mut result = if delimited
        && (w.representation.as_deref() == Some("text") || w.direction.is_some())
    {
        let enc = text::encoding(&prefix)
            .ok_or_else(|| ApiError::new(422, "表格不是可识别的文本编码"))?;
        text::window(&mut file, size, enc, &ext, w)?
    } else {
        match classify_disk_file(&mut file, path, size, &prefix, &ext, ClassifyMode::Inspect)? {
            DiskFileClass::Media { mime } => {
                let mut value = json!({"kind":"media","mime":mime});
                // 用户要求文件打开视频时读取视频真实信息并按真实宽高比例显示（而非默认横屏 16:9）；
                // 仅按容器元数据偏移解析尺寸与时长，不读取整段视频正文。
                if mime.starts_with("video/")
                    && let Some(meta) = media::probe_video_metadata(&mut file, size, mime)
                {
                    value["width"] = json!(meta.width);
                    value["height"] = json!(meta.height);
                    if let Some(duration) = meta.duration {
                        value["duration"] = json!(duration);
                    }
                }
                value
            }
            DiskFileClass::MediaUnsupported => {
                formats::unsupported("音视频格式无法识别或文件已损坏")
            }
            DiskFileClass::Raster { mime, probe } => {
                formats::render_raster(&mut file, size, mime, probe, desktop)?
            }
            DiskFileClass::RasterInvalid => {
                formats::unsupported("文件内容不是受支持的 PNG、JPEG、GIF、WebP 或 ICO 图片")
            }
            DiskFileClass::Svg {
                oversized, bytes, ..
            } => {
                if oversized {
                    formats::unsupported("SVG 超出安全校验预算，未作为图像加载")
                } else {
                    file_content_from_side_bytes(
                        root,
                        path,
                        size,
                        false,
                        bytes.unwrap_or_default(),
                    )?
                }
            }
            DiskFileClass::Pdf { valid, .. } => {
                if !valid {
                    formats::unsupported("文件不是可识别的 PDF")
                } else if w.representation.as_deref() == Some("text")
                    && size <= MAX_TEXT_BYTES as u64
                {
                    let bytes = read_all_bytes(&mut file, size)?;
                    file_content_from_side_bytes(root, path, size, false, bytes)?
                } else {
                    formats::render_pdf(&mut file, size, w)
                }
            }
            DiskFileClass::Archive { admission } => match admission {
                Ok(_) => formats::render_zip(&mut file, w)?,
                Err(err) => formats::unsupported(&err),
            },
            DiskFileClass::Office { admission } => match admission {
                Ok(_) => formats::render_office(&mut file, size, &ext, w)?,
                Err(err) => formats::unsupported(&err),
            },
            DiskFileClass::LegacyOffice => {
                formats::unsupported("旧版 Office 二进制文件请另存为 XLSX、DOCX 或 PPTX 后查看")
            }
            DiskFileClass::BlockedBinary => {
                formats::unsupported("仅提供文件信息，不展开或执行此类型的文件")
            }
            DiskFileClass::Delimited(text) | DiskFileClass::TextLike { text, .. } => match text {
                TextClassification::InspectSmall(bytes) => {
                    file_content_from_side_bytes(root, path, size, ext == "log", bytes)?
                }
                TextClassification::InspectLarge(Some(enc)) => {
                    text::window(&mut file, size, enc, &ext, w)?
                }
                TextClassification::InspectLarge(None) => {
                    formats::unsupported("此文件类型暂不支持内容预览")
                }
                TextClassification::Probed { .. } => unreachable!(),
            },
        }
    };
    if version(&file)? != ver {
        return Err(changed());
    }
    result["ok"] = json!(true);
    result["root"] = json!(
        elves_core::strip_verbatim_prefix(root, false)
            .to_string_lossy()
            .replace('\\', "/")
    );
    result["path"] = json!(path);
    result["size"] = json!(size);
    result["format"] = json!(if ext.is_empty() {
        "未指定格式".to_owned()
    } else {
        ext.chars()
            .filter(|c| !c.is_control())
            .take(24)
            .collect::<String>()
            .to_uppercase()
    });
    result["fileVersion"] = json!(ver);
    if ext == "pdf" && w.representation.as_deref() == Some("text") {
        result["pdfTextMode"] = json!(true);
    }
    if delimited
        && matches!(result["kind"].as_str(), Some("spreadsheet" | "unsupported"))
        && (result["truncated"] == true || result["kind"] == "unsupported")
        && let Some(enc) = text::encoding(&prefix)
        && text::can_read_initial_window(&mut file, size, enc, &ext).unwrap_or(false)
    {
        result["tableTextAvailable"] = json!(true);
    }
    if result.get("truncated").is_none() {
        result["truncated"] = json!(false);
    }
    Ok(result)
}

#[cfg(test)]
pub(super) fn inspect_default_for_test(
    root: &Path,
    path: &str,
    desktop: bool,
) -> Result<Value, ApiError> {
    inspect(root, path, &Window::default(), desktop, None)
}

async fn resolve_with_scope_with_policy(
    state: &WebState,
    base: &Value,
    auth: &HarnessAuthorization,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<
    (
        PathBuf,
        String,
        bool,
        super::path_security::PathAccessPolicy,
    ),
    ApiError,
> {
    let path = base["path"]
        .as_str()
        .filter(|p| !p.is_empty() && p.len() <= 16 * 1024)
        .ok_or_else(|| ApiError::new(400, "文件路径无效"))?;
    let path_base = parse_path_base(base)?;
    // 剥离 pathBase 后再进入 workspace_file_context -> workspace_identity：
    // 既让 lease.identity 保留 pathBase 供 media.rs 复用，又不放宽全局 workspace_identity 键白名单。
    let mut identity = base.clone();
    if let Some(obj) = identity.as_object_mut() {
        obj.remove("pathBase");
    }
    let (cwd, ctx) =
        crate::workspace_file_context_with_policy(state, &identity, auth, wake_policy).await?;
    super::check_workspace_wsl_paths(&cwd, Some(path), wake_policy)
        .await
        .map_err(super::wsl_stopped_api_error)?;
    let (root, rel, outside) = super::resolve_file_target_with_registered_projects_policy(
        state,
        super::FileTargetResolveRequest {
            cwd,
            context: &ctx,
            requested: path,
            allow_root: false,
            base: path_base,
            authorization: auth,
            wake_policy,
        },
    )
    .await?;
    let policy = super::path_security::PathAccessPolicy::for_workspace_request(
        state,
        Some(&ctx),
        Some(&root),
        auth,
    )
    .await;
    Ok((root, rel, outside, policy))
}

pub(in crate::workspace) async fn resolve(
    state: &WebState,
    base: &Value,
    auth: &HarnessAuthorization,
) -> Result<(PathBuf, String, super::path_security::PathAccessPolicy), ApiError> {
    let (root, path, _, policy) = resolve_with_scope_with_policy(
        state,
        base,
        auth,
        crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
        ),
    )
    .await?;
    Ok((root, path, policy))
}

pub(crate) async fn read_value(
    state: &WebState,
    device: crate::Device,
    mut base: Value,
) -> Result<Value, ApiError> {
    let auth = state.authorization(device, None);
    auth.check().await.map_err(crate::authorization_error)?;
    let explicit_passive = super::take_passive_flag(&mut base)?;
    let obj = base
        .as_object_mut()
        .ok_or_else(|| ApiError::new(400, "文件查看请求无效"))?;
    let if_version = match obj.remove("ifFileVersion") {
        None => None,
        Some(Value::String(v))
            if elves_core::is_hex_len(&v, 64, false) && !obj.contains_key("window") =>
        {
            Some(v)
        }
        _ => return Err(ApiError::new(400, "文件预览参数或版本无效")),
    };
    let fresh = match obj.remove("fresh") {
        None => false,
        Some(Value::Bool(v)) => v,
        Some(_) => return Err(ApiError::new(400, "文件预览参数或版本无效")),
    };
    let w: Window = serde_json::from_value(obj.remove("window").unwrap_or(json!({})))
        .map_err(|_| ApiError::new(400, "文件预览范围无效"))?;
    if obj.keys().any(|k| {
        !matches!(
            k.as_str(),
            "path" | "pathBase" | "threadId" | "projectId" | "ifRevision" | "live"
        )
    }) || w
        .direction
        .as_deref()
        .is_some_and(|s| !matches!(s, "head" | "tail" | "next" | "prev"))
        || w.offset.is_some() != matches!(w.direction.as_deref(), Some("next" | "prev"))
        || w.representation.as_deref().is_some_and(|s| s != "text")
        || w.direction.is_some()
            && (w.representation.is_some() || w.page.is_some() || w.sheet.is_some())
        || w.version
            .as_ref()
            .is_some_and(|s| !elves_core::is_hex_len(s, 64, false))
        || (w.direction.is_some()
            || w.offset.is_some()
            || w.page.is_some()
            || w.sheet.is_some()
            || w.representation.is_some())
            && w.version.is_none()
    {
        return Err(ApiError::new(400, "文件预览参数或版本无效"));
    }
    let revision = requested_revision(&base)?;
    // 用户确认（OPT-046 1-c1 / MUST-3）：右侧多标签面板（含 .md 预览）的启动/切会话被动恢复或静默复核
    // （显式 passive=true 或 !fresh 且携带 ifFileVersion/ifRevision）统一前置 RequireRunning，Stopped WSL 返回离线非致命状态；
    // 用户显式刷新（fresh=true）或主动打开/翻页强制 passive=false 走 AllowWake(UserExplicitWorkspaceRead)。
    let passive = if fresh {
        false
    } else {
        explicit_passive.unwrap_or(if_version.is_some() || revision.is_some())
    };
    let wake_policy = super::workspace_wake_policy(passive);
    let requested_path = base["path"]
        .as_str()
        .filter(|p| !p.is_empty() && p.len() <= 16 * 1024)
        .ok_or_else(|| ApiError::new(400, "文件路径无效"))?
        .to_owned();
    let _ = parse_path_base(&base)?;
    let mut identity_for_precheck = base.clone();
    if let Some(obj) = identity_for_precheck.as_object_mut() {
        obj.remove("pathBase");
    }
    let (pre_cwd, _) = crate::workspace_file_context_with_policy(
        state,
        &identity_for_precheck,
        &auth,
        wake_policy,
    )
    .await?;
    if let Err(stopped) =
        super::check_workspace_wsl_paths(&pre_cwd, Some(&requested_path), wake_policy).await
    {
        auth.check().await.map_err(crate::authorization_error)?;
        if if_version.is_some() || revision.is_some() {
            let mut resp = json!({
                "ok": true,
                "notModified": true,
                "wslStopped": true,
                "offline": true,
            });
            if let Some(ver) = if_version {
                resp["fileVersion"] = json!(ver);
            }
            if let Some(rev) = revision {
                resp["revision"] = json!(rev);
            }
            return Ok(resp);
        }
        return Ok(json!({
            "ok": true,
            "kind": "unsupported",
            "path": requested_path,
            "truncated": false,
            "wslStopped": true,
            "offline": true,
            "message": format!(
                "WSL 发行版 {} 当前已停止，暂不自动唤醒；点击刷新可唤醒并查看文件",
                stopped.distro
            ),
        }));
    }
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (root, path, outside_workspace, policy) =
            resolve_with_scope_with_policy(state, &base, &auth, wake_policy).await?;
        let watch = live::FileWatch::start(state, &base, &root, outside_workspace).await?;
        let scope = (root.clone(), path.clone());
        // 取消等待不会杀掉已进入阻塞线程的解析；将许可随解析任务持有，避免远程反复取消堆积解码。
        let permit = state
            .controller
            .workspace
            .try_acquire_workspace_preview_slot()?;
        let desktop = state.desktop;
        let (mut value, branch_dir) = policy
            .run_blocking(move || {
                let _permit = permit;
                let mut value = inspect(&root, &path, &w, desktop, if_version.as_deref())?;
                if let Some(obj) = value.as_object_mut() {
                    // OPT-011 隐私边界：由后端权威告知前端目标是否位于当前项目工作区外。
                    obj.insert("outsideWorkspace".into(), json!(outside_workspace));
                }
                let branch_dir = resolve_branch_dir(&root, &path, value["kind"] == "directory");
                Ok::<_, ApiError>((value, branch_dir))
            })
            .await
            .map_err(|_| ApiError::new(503, "文件预览任务失败"))??;
        if value["notModified"] == true {
            return Ok(watch.attach(value));
        }
        if matches!(value["kind"].as_str(), Some("media" | "picture")) {
            let id = media::register(state, &auth, &base, scope, &value)?;
            value["resource"] = json!(format!("/api/workspace/media/{id}"));
            if value["kind"] == "media"
                && value["mime"]
                    .as_str()
                    .is_some_and(|mime| mime.starts_with("video/"))
            {
                value["poster"] = json!(format!("/api/workspace/media/{id}/poster"));
            }
        }
        value["git"] = branch_metadata(&branch_dir, &auth).await;
        Ok::<_, ApiError>(watch.attach(value))
    })
    .await
    .map_err(|_| ApiError::new(504, "文件读取超时"))??;
    auth.check().await.map_err(crate::authorization_error)?;
    if result["notModified"] == true {
        return Ok(result);
    }
    live_revision_payload(result, revision)
}

pub(crate) async fn read(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(base): Json<Value>,
) -> Result<Response, ApiError> {
    let device = crate::authorized(&state, &headers).await?;
    Ok(no_store(read_value(&state, device, base).await?))
}
