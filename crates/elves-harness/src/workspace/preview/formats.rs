use super::*;
use std::io::{BufReader, Cursor};

mod pdf;
const PAGE: usize = 50;
pub(super) fn unsupported(s: &str) -> Value {
    json!({"kind":"unsupported","message":s})
}
pub(super) fn is_explicitly_unsupported_extension(ext: &str) -> bool {
    matches!(
        ext,
        "xls"
            | "doc"
            | "ppt"
            | "7z"
            | "rar"
            | "tar"
            | "gz"
            | "dwg"
            | "dxf"
            | "psd"
            | "sqlite"
            | "db"
            | "exe"
            | "dll"
            | "msi"
    )
}

pub(super) enum RasterProbe {
    Allowed {
        format: image::ImageFormat,
        width: u32,
        height: u32,
    },
    BudgetExceeded(&'static str),
    HeaderIncomplete(&'static str),
    Unsupported(&'static str),
}

// 直接从前 30 字节按 WebP 容器规范解析画布宽高（VP8X / VP8L / VP8），
// 避免 >256 KiB 含尾部 EXIF/XMP 的合法 Extended WebP 因 image-webp 全 chunk 扫描截断报错。
fn webp_dimensions(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() < 25 || &data[0..4] != b"RIFF" || &data[8..12] != b"WEBP" {
        return None;
    }
    let chunk_size = u32::from_le_bytes([data[16], data[17], data[18], data[19]]);
    match &data[12..16] {
        b"VP8X" => {
            if data.len() < 30 || chunk_size != 10 {
                return None;
            }
            let w =
                (u32::from(data[24]) | (u32::from(data[25]) << 8) | (u32::from(data[26]) << 16))
                    + 1;
            let h =
                (u32::from(data[27]) | (u32::from(data[28]) << 8) | (u32::from(data[29]) << 16))
                    + 1;
            Some((w, h))
        }
        b"VP8L" => {
            if chunk_size < 5 || data[20] != 0x2f {
                return None;
            }
            let bits = u32::from_le_bytes([data[21], data[22], data[23], data[24]]);
            if (bits >> 29) != 0 {
                return None;
            }
            let w = (bits & 0x3fff) + 1;
            let h = ((bits >> 14) & 0x3fff) + 1;
            Some((w, h))
        }
        b"VP8 " => {
            if data.len() < 30
                || chunk_size < 10
                || (data[20] & 1) != 0
                || &data[23..26] != [0x9d, 0x01, 0x2a]
            {
                return None;
            }
            let w = u32::from(u16::from_le_bytes([data[26], data[27]]) & 0x3fff);
            let h = u32::from(u16::from_le_bytes([data[28], data[29]]) & 0x3fff);
            Some((w, h))
        }
        _ => None,
    }
}

// 逐帧校验 ICO 容器目录与载荷头（支持 PNG 压缩帧与传统 DIB 帧），返回最大有效图标帧的宽高。
// 不开启 image crate 的 ico/bmp 特性，避免改变其他图片转码路径的解码能力边界。
fn ico_dimensions(f: &mut File, info: &[u8], size: u64) -> Option<(u32, u32)> {
    if info.len() < 22 || info[0..4] != [0x00, 0x00, 0x01, 0x00] {
        return None;
    }
    let count = u16::from_le_bytes([info[4], info[5]]) as usize;
    if count == 0 || count > 256 {
        return None;
    }
    let dir_end = 6usize.checked_add(count.checked_mul(16)?)?;
    if dir_end as u64 > size || dir_end > info.len() {
        return None;
    }
    let mut best: Option<(u64, u16, u64, u32, u32)> = None;
    for index in 0..count {
        let entry = &info[6 + index * 16..6 + (index + 1) * 16];
        let bit_count = u16::from_le_bytes([entry[6], entry[7]]);
        let res_size = u32::from_le_bytes([entry[8], entry[9], entry[10], entry[11]]) as u64;
        let offset = u32::from_le_bytes([entry[12], entry[13], entry[14], entry[15]]) as u64;
        if res_size < 24 || offset < dir_end as u64 || offset.checked_add(res_size)? > size {
            return None;
        }
        let head_len = res_size.min(40) as usize;
        let mut buf = [0u8; 40];
        let head = if offset
            .checked_add(head_len as u64)
            .is_some_and(|end| end <= info.len() as u64)
        {
            let start = offset as usize;
            &info[start..start + head_len]
        } else {
            f.seek(SeekFrom::Start(offset)).ok()?;
            f.read_exact(&mut buf[..head_len]).ok()?;
            &buf[..head_len]
        };
        let (w, h) = ico_payload_dimensions(head)?;
        let area = u64::from(w).saturating_mul(u64::from(h));
        let candidate = (area, bit_count, res_size, w, h);
        if best.is_none_or(|cur| (candidate.0, candidate.1, candidate.2) > (cur.0, cur.1, cur.2)) {
            best = Some(candidate);
        }
    }
    best.map(|(_, _, _, w, h)| (w, h))
}

pub(super) fn probe_raster(f: &mut File, size: u64) -> Result<RasterProbe, ApiError> {
    const HEADER_CAP: usize = 256 * 1024;
    f.rewind().map_err(io_error)?;
    // 限量读取图片头；文件很小不代表解码后的像素和内存也很小。SVG 不进入原件资源路由。
    let mut info = Vec::new();
    Read::by_ref(f)
        .take(HEADER_CAP as u64)
        .read_to_end(&mut info)
        .map_err(io_error)?;
    let format = if is_ico_prefix(&info) {
        image::ImageFormat::Ico
    } else if let Ok(format) = image::guess_format(&info) {
        format
    } else {
        return Ok(RasterProbe::Unsupported("图片格式无法识别"));
    };
    // WebP 三种 RFC 9649 格式（VP8X/VP8L/VP8 ）宽高均在前 30 字节内，直接校验避免 image-webp 忽略畸形 chunk_size 或截断 EXIF。
    let dimensions = if format == image::ImageFormat::WebP {
        webp_dimensions(&info)
    } else if format == image::ImageFormat::Ico {
        ico_dimensions(f, &info, size)
    } else {
        image::ImageReader::with_format(Cursor::new(&info), format)
            .into_dimensions()
            .ok()
    };
    let Some((width, height)) = dimensions else {
        // ICO 已直接按目录偏移定界校验，失败说明文件损坏而非 EXIF 截断。
        if format == image::ImageFormat::Ico {
            return Ok(RasterProbe::Unsupported(
                "ICO 图标格式无效或已损坏，未加载原图",
            ));
        }
        // 文件超过 256 KiB 采样窗时可能是合法大 EXIF/XMP 头导致截断，与真正畸形小图区分：
        // 仍拒绝内置预览解码，但不阻断浏览器直接打开原文件。
        if size > HEADER_CAP as u64 {
            return Ok(RasterProbe::HeaderIncomplete(
                "无法在有限的文件头内确认图片尺寸，未加载原图",
            ));
        }
        return Ok(RasterProbe::Unsupported(
            "无法在有限的文件头内确认图片尺寸，未加载原图",
        ));
    };
    if width == 0 || height == 0 {
        return Ok(RasterProbe::Unsupported(
            "图片超过安全解码预算（1600 万像素、单边 16384 或原件 64 MiB），未加载原图",
        ));
    }
    if width > 16384
        || height > 16384
        || u64::from(width) * u64::from(height) > 16_000_000
        || size > 64 * 1024 * 1024
    {
        return Ok(RasterProbe::BudgetExceeded(
            "图片超过安全解码预算（1600 万像素、单边 16384 或原件 64 MiB），未加载原图",
        ));
    }
    Ok(RasterProbe::Allowed {
        format,
        width,
        height,
    })
}

pub(super) fn render_raster(
    f: &mut File,
    size: u64,
    mime: &'static str,
    probe: RasterProbe,
    desktop: bool,
) -> Result<Value, ApiError> {
    let (format, width, height) = match probe {
        RasterProbe::Allowed {
            format,
            width,
            height,
        } => (format, width, height),
        RasterProbe::Unsupported("图片格式无法识别") => {
            return Err(ApiError::new(422, "图片格式无法识别"));
        }
        RasterProbe::BudgetExceeded(msg)
        | RasterProbe::HeaderIncomplete(msg)
        | RasterProbe::Unsupported(msg) => {
            return Ok(unsupported(msg));
        }
    };
    let thumbnail = if desktop {
        None
    } else {
        crate::image_preview::workspace_thumbnail(f, format, size)
            .map(|im| format!("data:{};base64,{}", im.mime, STANDARD.encode(im.bytes)))
    };
    Ok(json!({
        "kind": "picture",
        "mime": mime,
        "width": width,
        "height": height,
        "thumbnail": thumbnail,
        "localOriginal": desktop,
    }))
}

pub(super) fn render_pdf(f: &mut File, size: u64, w: &Window) -> Value {
    let mut value = pdf::page(f, size, w.page.unwrap_or(0)).unwrap_or_else(|e| unsupported(&e));
    if value["kind"] == "unsupported" && size <= MAX_TEXT_BYTES as u64 {
        value["pdfTextAvailable"] = json!(true);
    }
    value
}

pub(super) fn render_zip(f: &mut File, w: &Window) -> Result<Value, ApiError> {
    f.rewind().map_err(io_error)?;
    let Ok(mut z) = zip::ZipArchive::new(BufReader::new(f)) else {
        return Ok(unsupported("压缩包目录无法解析"));
    };
    let page = w.page.unwrap_or(0);
    let pages = z.len().div_ceil(PAGE).max(1);
    if page >= pages {
        return Err(ApiError::new(400, "压缩包目录页无效"));
    }
    let mut items = Vec::new();
    for i in page * PAGE..((page + 1) * PAGE).min(z.len()) {
        let e = z
            .by_index_raw(i)
            .map_err(|_| ApiError::new(422, "压缩包条目无法读取"))?;
        items.push(json!({
            "name": e.name().chars().filter(|c| !c.is_control()).take(512).collect::<String>(),
            "size": e.size(),
            "directory": e.is_dir(),
        }));
    }
    Ok(json!({
        "kind": "archive",
        "items": items,
        "page": page,
        "pages": pages,
        "count": z.len(),
    }))
}

pub(super) fn render_office(
    f: &mut File,
    size: u64,
    ext: &str,
    w: &Window,
) -> Result<Value, ApiError> {
    f.rewind().map_err(io_error)?;
    Ok(crate::document_preview::file_window(
        f,
        size,
        ext,
        w.sheet.unwrap_or(0),
        w.page.unwrap_or(0),
    )
    .unwrap_or_else(unsupported))
}

#[derive(Debug, Default)]
pub(super) struct ZipAdmissionSummary {
    pub max_uncompressed: u64,
    pub total_uncompressed: u64,
    pub has_zip64_entry_size: bool,
    pub has_rels: bool,
    pub has_docx_main: bool,
    pub has_odf_content: bool,
    pub has_pptx_main: bool,
    pub has_pptx_rels: bool,
}

impl ZipAdmissionSummary {
    // 对齐 document_preview::checked_zip 与 file_window 的预算和核心入口校验，零额外 IO。
    pub(super) fn supports_office(&self, ext: &str) -> bool {
        const OFFICE_MAX_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
        const OFFICE_MAX_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
        if self.has_zip64_entry_size
            || self.max_uncompressed > OFFICE_MAX_ENTRY_BYTES
            || self.total_uncompressed > OFFICE_MAX_TOTAL_BYTES
        {
            return false;
        }
        match ext {
            "xlsx" | "xlsm" | "xltx" => self.has_rels,
            "docx" => self.has_docx_main,
            "ods" | "odt" => self.has_odf_content,
            "pptx" => self.has_pptx_main && self.has_pptx_rels,
            _ => false,
        }
    }
}

pub(super) fn zip_admission(f: &mut File, size: u64) -> Result<ZipAdmissionSummary, String> {
    let bad = || "压缩包目录无效、格式不支持或超过安全预算".to_string();
    let tail_len = size.min(65_557);
    f.seek(SeekFrom::Start(size - tail_len))
        .map_err(|_| bad())?;
    let mut tail = vec![0; tail_len as usize];
    f.read_exact(&mut tail).map_err(|_| bad())?;
    let u16at = |b: &[u8], i| u16::from_le_bytes([b[i], b[i + 1]]) as usize;
    let u32at = |b: &[u8], i| u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) as usize;
    let i = tail
        .windows(4)
        .enumerate()
        .rev()
        .find(|(i, b)| {
            *b == b"PK\x05\x06"
                && i + 22 <= tail.len()
                && i + 22 + u16at(&tail, i + 20) == tail.len()
        })
        .map(|a| a.0)
        .ok_or_else(bad)?;
    let c = &tail[i..];
    let count = u16at(c, 10);
    let length = u32at(c, 12);
    let offset = u32at(c, 16);
    if i >= 20 && &tail[i - 20..i - 16] == b"PK\x06\x07" {
        return Err("ZIP64 目录暂不提供预览".into());
    }
    if c[4..8] != [0; 4]
        || u16at(c, 8) != count
        || count > 4096
        || length > 2 * 1024 * 1024
        || offset as u64 + length as u64 != size - tail_len + i as u64
    {
        return Err(bad());
    }
    let mut dir = vec![0; length];
    f.seek(SeekFrom::Start(offset as u64))
        .and_then(|_| f.read_exact(&mut dir))
        .map_err(|_| bad())?;
    let mut summary = ZipAdmissionSummary::default();
    let mut at = 0;
    for _ in 0..count {
        if at + 46 > dir.len() || dir[at..at + 4] != *b"PK\x01\x02" {
            return Err(bad());
        }
        if u16at(&dir, at + 8) & 1 != 0 {
            return Err("压缩包已加密，暂不提供预览".into());
        }
        let comp = u32at(&dir, at + 20) as u64;
        let uncomp = u32at(&dir, at + 24) as u64;
        if comp == u32::MAX as u64 || uncomp == u32::MAX as u64 {
            summary.has_zip64_entry_size = true;
        }
        summary.max_uncompressed = summary.max_uncompressed.max(uncomp);
        summary.total_uncompressed = summary.total_uncompressed.saturating_add(uncomp);
        let name_len = u16at(&dir, at + 28);
        let extra_len = u16at(&dir, at + 30);
        let comment_len = u16at(&dir, at + 32);
        let next = at
            .checked_add(46)
            .and_then(|v| v.checked_add(name_len))
            .and_then(|v| v.checked_add(extra_len))
            .and_then(|v| v.checked_add(comment_len))
            .ok_or_else(bad)?;
        if next > dir.len() {
            return Err(bad());
        }
        match &dir[at + 46..at + 46 + name_len] {
            b"_rels/.rels" => summary.has_rels = true,
            b"word/document.xml" => summary.has_docx_main = true,
            b"content.xml" => summary.has_odf_content = true,
            b"ppt/presentation.xml" => summary.has_pptx_main = true,
            b"ppt/_rels/presentation.xml.rels" => summary.has_pptx_rels = true,
            _ => {}
        }
        at = next;
    }
    if at != dir.len() {
        return Err(bad());
    }
    Ok(summary)
}
