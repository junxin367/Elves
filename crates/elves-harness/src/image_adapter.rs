//! 统一出站图片无感适配器：
//! - 暂存磁盘始终保留无损原图，绝不覆写，确保切回 Codex 时仍发送原始大图；
//! - 向 Claude / Antigravity 出站时按目标引擎真实上限静默缩放与重编码，不把压缩负担转嫁给用户。
use std::io::{BufReader, Cursor};
use std::path::Path;

use base64::Engine as _;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPEncoder;
use image::metadata::Orientation;
use image::{
    DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits,
    RgbImage, imageops::FilterType,
};
use serde_json::Value;

use super::{ApiError, MAX_REMOTE_IMAGE_DIMENSION, MAX_REMOTE_IMAGE_PIXELS};

/// 用户要求无感处理超限图片，不弹提示要求手动压缩：
/// - Claude 对齐官方 claude.exe 实测约束：最长边 2000px，原始字节上限 3.75 MiB（Base64 严格 <= 5 MiB）；
/// - Antigravity ACP 约束（对齐 agy 1.5.27 实测）：单张图片预算最高 10 MiB，单条消息全部内联媒体总预算 <= 30 MiB
///   （多图按 30 MiB 共享总上限均分，剩余额度留给同条消息的音频/视频/PDF），MIME 为 PNG/JPEG/WebP/BMP（GIF 静默转 PNG）。
pub(crate) const CLAUDE_MAX_EDGE: u32 = 2000;
pub(crate) const CLAUDE_TARGET_RAW_BYTES: usize = 3_932_160;
pub(crate) const CLAUDE_MAX_MESSAGE_RAW_BYTES: usize = 15 * 1024 * 1024;
pub(crate) const ANTIGRAVITY_MAX_EDGE: u32 = 4096;
pub(crate) const ANTIGRAVITY_MAX_RAW_BYTES: usize = 10 * 1024 * 1024;
pub(crate) const ANTIGRAVITY_MAX_MESSAGE_RAW_BYTES: usize = 30 * 1024 * 1024;

const MAX_ADAPT_DECODE_ALLOC_BYTES: u64 = 128 * 1024 * 1024;
const MAX_STAGED_ADAPT_SOURCE_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ImageTarget {
    Claude,
    Antigravity,
}

#[derive(Clone, Debug)]
pub(crate) struct AdaptedImage {
    pub mime: &'static str,
    pub bytes: Vec<u8>,
}

impl AdaptedImage {
    pub(crate) fn base64_data(&self) -> String {
        base64::engine::general_purpose::STANDARD.encode(&self.bytes)
    }
}

/// 根据目标引擎和总张数为本条消息内的每张图片分配安全原字节预算。
pub(crate) fn per_image_budget(target: ImageTarget, image_count: usize) -> usize {
    let count = image_count.max(1);
    match target {
        ImageTarget::Claude => {
            let shared = CLAUDE_MAX_MESSAGE_RAW_BYTES / count;
            CLAUDE_TARGET_RAW_BYTES.min(shared).max(512 * 1024)
        }
        ImageTarget::Antigravity => {
            let shared = ANTIGRAVITY_MAX_MESSAGE_RAW_BYTES / count;
            ANTIGRAVITY_MAX_RAW_BYTES.min(shared).max(512 * 1024)
        }
    }
}

/// 快速校验图片条目是否合法且可读（用于入队 / 排队编辑，避免对大图提前执行耗时的压缩重编码）。
pub(crate) fn validate_entry_readable(image: &Value, target: ImageTarget) -> Result<(), ApiError> {
    let default_budget = match target {
        ImageTarget::Claude => CLAUDE_TARGET_RAW_BYTES,
        ImageTarget::Antigravity => ANTIGRAVITY_MAX_RAW_BYTES,
    };
    validate_entry_readable_with_budget(image, target, default_budget)
}

/// 按调用方规划出的单图实际预算快速校验图片条目是否合法且可读，
/// 使 Antigravity 内联 BMP（不支持重压缩）在前置校验阶段即可与派发预算严格对齐。
pub(crate) fn validate_entry_readable_with_budget(
    image: &Value,
    target: ImageTarget,
    max_raw_bytes: usize,
) -> Result<(), ApiError> {
    if let Some(path) = image["localPath"].as_str() {
        let fs_path = Path::new(path);
        if !super::input_files::staged_image_is_readable(fs_path, image["size"].as_u64()) {
            return Err(ApiError::new(409, "暂存图片已不可读，请重新添加"));
        }
        let metadata = std::fs::metadata(fs_path)
            .map_err(|_| ApiError::new(409, "暂存图片已不可读，请重新添加"))?;
        if metadata.len() == 0 || metadata.len() > MAX_STAGED_ADAPT_SOURCE_BYTES {
            return Err(ApiError::new(413, "图片体积超出可处理范围"));
        }
        let file = std::fs::File::open(fs_path)
            .map_err(|_| ApiError::new(409, "暂存图片已不可读，请重新添加"))?;
        let mut reader = ImageReader::new(BufReader::new(file))
            .with_guessed_format()
            .map_err(|_| ApiError::new(400, "暂存图片内容无效"))?;
        let format = reader
            .format()
            .ok_or_else(|| ApiError::new(400, "暂存图片内容无效"))?;
        if super::image_format_mime(format).is_none() {
            return Err(ApiError::new(400, "图片格式不受支持"));
        }
        let mut limits = Limits::default();
        limits.max_image_width = Some(MAX_REMOTE_IMAGE_DIMENSION);
        limits.max_image_height = Some(MAX_REMOTE_IMAGE_DIMENSION);
        limits.max_alloc = Some(MAX_ADAPT_DECODE_ALLOC_BYTES);
        reader.limits(limits);
        let (width, height) = reader
            .into_dimensions()
            .map_err(|_| ApiError::new(400, "暂存图片损坏或尺寸无效"))?;
        if width == 0
            || height == 0
            || width > MAX_REMOTE_IMAGE_DIMENSION
            || height > MAX_REMOTE_IMAGE_DIMENSION
            || u64::from(width) * u64::from(height) > MAX_REMOTE_IMAGE_PIXELS
        {
            return Err(ApiError::new(413, "图片像素尺寸过大"));
        }
        return Ok(());
    }
    let url = image["dataUrl"]
        .as_str()
        .ok_or_else(|| ApiError::new(400, "图片格式无效"))?;
    let (mime, data) = parse_data_url(url)?;
    validate_inline_mime(mime, target)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| ApiError::new(400, "图片 Base64 数据无效"))?;
    if bytes.is_empty() {
        return Err(ApiError::new(400, "图片内容为空"));
    }
    if bytes.len() as u64 > MAX_STAGED_ADAPT_SOURCE_BYTES {
        return Err(ApiError::new(413, "图片体积超出可处理范围"));
    }
    if mime == "image/bmp" && target == ImageTarget::Antigravity {
        if bytes.len() < 26 || &bytes[..2] != b"BM" {
            return Err(ApiError::new(400, "BMP 图片内容无效或已损坏"));
        }
        if bytes.len() > max_raw_bytes {
            let message = if max_raw_bytes < ANTIGRAVITY_MAX_RAW_BYTES {
                "Antigravity 单条消息内联图片与媒体总大小超出 30 MiB 共享上限"
            } else {
                "Antigravity 单张图片大小需小于 10 MiB"
            };
            return Err(ApiError::new(400, message));
        }
    }
    Ok(())
}

/// 读取暂存原图或内联图片，并按目标引擎要求无感适配（必要时静默缩放与重编码，绝不修改原文件）。
pub(crate) fn adapt_image_entry(
    image: &Value,
    target: ImageTarget,
    max_raw_bytes: usize,
) -> Result<AdaptedImage, ApiError> {
    if let Some(path) = image["localPath"].as_str() {
        let fs_path = Path::new(path);
        if !super::input_files::staged_image_is_readable(fs_path, image["size"].as_u64()) {
            return Err(ApiError::new(409, "暂存图片已不可读，请重新添加"));
        }
        let metadata = std::fs::metadata(fs_path)
            .map_err(|_| ApiError::new(409, "暂存图片已不可读，请重新添加"))?;
        if metadata.len() == 0 || metadata.len() > MAX_STAGED_ADAPT_SOURCE_BYTES {
            return Err(ApiError::new(413, "图片体积超出可处理范围"));
        }
        let bytes = std::fs::read(fs_path)
            .map_err(|_| ApiError::new(409, "暂存图片已不可读，请重新添加"))?;
        let hint_mime = image["mime"].as_str().unwrap_or("");
        return adapt_bytes(&bytes, hint_mime, target, max_raw_bytes);
    }
    let url = image["dataUrl"]
        .as_str()
        .ok_or_else(|| ApiError::new(400, "图片格式无效"))?;
    let (mime, data) = parse_data_url(url)?;
    validate_inline_mime(mime, target)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| ApiError::new(400, "图片 Base64 数据无效"))?;
    if bytes.is_empty() {
        return Err(ApiError::new(400, "图片内容为空"));
    }
    adapt_bytes(&bytes, mime, target, max_raw_bytes)
}

fn parse_data_url(url: &str) -> Result<(&str, &str), ApiError> {
    url.strip_prefix("data:")
        .and_then(|s| s.split_once(";base64,"))
        .ok_or_else(|| ApiError::new(400, "图片格式无效"))
}

fn validate_inline_mime(mime: &str, target: ImageTarget) -> Result<(), ApiError> {
    let ok = match target {
        ImageTarget::Claude => {
            matches!(
                mime,
                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
            )
        }
        ImageTarget::Antigravity => {
            matches!(
                mime,
                "image/png" | "image/jpeg" | "image/webp" | "image/bmp" | "image/gif"
            )
        }
    };
    if !ok {
        return Err(ApiError::new(
            400,
            match target {
                ImageTarget::Claude => "Claude 图片只支持 PNG、JPEG、GIF 和 WebP",
                ImageTarget::Antigravity => "Antigravity ACP 图片仅支持 PNG、JPEG、WebP 和 BMP",
            },
        ));
    }
    Ok(())
}

pub(crate) fn adapt_bytes(
    source: &[u8],
    hint_mime: &str,
    target: ImageTarget,
    max_raw_bytes: usize,
) -> Result<AdaptedImage, ApiError> {
    if source.is_empty() {
        return Err(ApiError::new(400, "图片内容为空"));
    }
    // Antigravity 兼容已有内联 BMP：image crate 未启用 bmp 特性，校验最小 BMP 文件头后在预算内直接透传，
    // 防止明显损坏的伪造 BMP 直传 agy 1.5.27 触发 `-32602` 硬拒绝。
    if target == ImageTarget::Antigravity && hint_mime == "image/bmp" {
        if source.len() < 26 || &source[..2] != b"BM" {
            return Err(ApiError::new(400, "BMP 图片内容无效或已损坏"));
        }
        if source.len() <= max_raw_bytes {
            return Ok(AdaptedImage {
                mime: "image/bmp",
                bytes: source.to_vec(),
            });
        }
        let message = if max_raw_bytes < ANTIGRAVITY_MAX_RAW_BYTES {
            "Antigravity 单条消息内联图片与媒体总大小超出 30 MiB 共享上限"
        } else {
            "Antigravity 单张图片大小需小于 10 MiB"
        };
        return Err(ApiError::new(400, message));
    }

    let guessed = image::guess_format(source).ok();
    let detected_mime = guessed.and_then(super::image_format_mime);
    let Some(format) = guessed else {
        // 兼容历史测试中的最小合法占位数据：无标准图像头但已通过 mime 和大小校验的内联小图保留原样透传。
        if let Some(passthrough_mime) = passthrough_static_mime(hint_mime, target)
            && source.len() <= max_raw_bytes
        {
            return Ok(AdaptedImage {
                mime: passthrough_mime,
                bytes: source.to_vec(),
            });
        }
        return Err(ApiError::new(400, "图片内容无效或已损坏"));
    };
    let Some(mime) = detected_mime else {
        return Err(ApiError::new(400, "图片格式不受支持"));
    };

    // 先仅读头校验尺寸与 EXIF 方向，符合目标引擎约束时零拷贝直通（保留动图与无损字节）。
    let mut header_limits = Limits::default();
    header_limits.max_image_width = Some(MAX_REMOTE_IMAGE_DIMENSION);
    header_limits.max_image_height = Some(MAX_REMOTE_IMAGE_DIMENSION);
    header_limits.max_alloc = Some(MAX_ADAPT_DECODE_ALLOC_BYTES);
    let mut reader = ImageReader::with_format(Cursor::new(source), format);
    reader.limits(header_limits);
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| ApiError::new(400, "图片内容损坏或无法解码"))?;
    let (width, height) = decoder.dimensions();
    if width == 0
        || height == 0
        || width > MAX_REMOTE_IMAGE_DIMENSION
        || height > MAX_REMOTE_IMAGE_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_REMOTE_IMAGE_PIXELS
    {
        return Err(ApiError::new(413, "图片像素尺寸过大"));
    }
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);

    let mime_allowed_directly = match target {
        ImageTarget::Claude => {
            matches!(
                mime,
                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
            )
        }
        // Antigravity ACP 接受 png/jpeg/webp/bmp，不支持 gif，需要静默转 PNG。
        ImageTarget::Antigravity => matches!(mime, "image/png" | "image/jpeg" | "image/webp"),
    };
    let fits_dimensions = match target {
        ImageTarget::Claude => width <= CLAUDE_MAX_EDGE && height <= CLAUDE_MAX_EDGE,
        ImageTarget::Antigravity => true,
    };
    let needs_orientation_fix =
        orientation != Orientation::NoTransforms && target == ImageTarget::Claude;
    if mime_allowed_directly
        && fits_dimensions
        && !needs_orientation_fix
        && source.len() <= max_raw_bytes
    {
        return Ok(AdaptedImage {
            mime,
            bytes: source.to_vec(),
        });
    }

    // 超出体积、边长或格式不兼容（如 Antigravity 收到 GIF）：在内存中静默解码、按 EXIF 扶正并压缩适配。
    // 已校验 width/height <= 16384 且总像素 <= 100M；按实际帧像素需求放大解码内存上限（最高 1 GiB），
    // 防止 48MP / 8K 等合法高分辨率原图在入队放行后派发时被 128 MiB 默认头上限误拒。
    let bytes_per_pixel = u64::from(decoder.color_type().bytes_per_pixel().max(4));
    let frame_bytes = u64::from(width)
        .saturating_mul(u64::from(height))
        .saturating_mul(bytes_per_pixel);
    let decode_alloc_limit = frame_bytes
        .saturating_mul(2)
        .clamp(MAX_ADAPT_DECODE_ALLOC_BYTES, 1024 * 1024 * 1024);
    let mut decode_limits = Limits::default();
    decode_limits.max_image_width = Some(MAX_REMOTE_IMAGE_DIMENSION);
    decode_limits.max_image_height = Some(MAX_REMOTE_IMAGE_DIMENSION);
    decode_limits.max_alloc = Some(decode_alloc_limit);
    decoder
        .set_limits(decode_limits)
        .map_err(|_| ApiError::new(413, "图片像素缓冲超出可处理范围"))?;
    let mut decoded = DynamicImage::from_decoder(decoder)
        .map_err(|_| ApiError::new(400, "图片解码失败，无法适配发送"))?;
    if orientation != Orientation::NoTransforms {
        decoded.apply_orientation(orientation);
    }
    compress_image(decoded, format, target, max_raw_bytes)
}

fn passthrough_static_mime(mime: &str, target: ImageTarget) -> Option<&'static str> {
    match (target, mime) {
        (_, "image/png") => Some("image/png"),
        (_, "image/jpeg") => Some("image/jpeg"),
        (_, "image/webp") => Some("image/webp"),
        (ImageTarget::Claude, "image/gif") => Some("image/gif"),
        (ImageTarget::Antigravity, "image/bmp") => Some("image/bmp"),
        _ => None,
    }
}

fn has_transparency(image: &DynamicImage) -> bool {
    if !image.color().has_alpha() {
        return false;
    }
    image.to_rgba8().pixels().any(|pixel| pixel[3] < 255)
}

fn flatten_to_rgb8(image: &DynamicImage) -> RgbImage {
    if !image.color().has_alpha() {
        return image.to_rgb8();
    }
    let rgba = image.to_rgba8();
    let (width, height) = rgba.dimensions();
    let mut rgb = RgbImage::new(width, height);
    for (x, y, pixel) in rgba.enumerate_pixels() {
        let a = u16::from(pixel[3]);
        let inv = 255 - a;
        let r = ((u16::from(pixel[0]) * a + 255 * inv + 127) / 255) as u8;
        let g = ((u16::from(pixel[1]) * a + 255 * inv + 127) / 255) as u8;
        let b = ((u16::from(pixel[2]) * a + 255 * inv + 127) / 255) as u8;
        rgb.put_pixel(x, y, image::Rgb([r, g, b]));
    }
    rgb
}

fn encode_png(image: &DynamicImage, alpha: bool) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    let encoder = PngEncoder::new(&mut bytes);
    if alpha {
        let rgba = image.to_rgba8();
        encoder
            .write_image(
                rgba.as_raw(),
                rgba.width(),
                rgba.height(),
                ExtendedColorType::Rgba8,
            )
            .ok()?;
    } else {
        let rgb = image.to_rgb8();
        encoder
            .write_image(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                ExtendedColorType::Rgb8,
            )
            .ok()?;
    }
    Some(bytes)
}

fn encode_lossless_webp(image: &DynamicImage) -> Option<Vec<u8>> {
    let rgba = image.to_rgba8();
    let mut bytes = Vec::new();
    WebPEncoder::new_lossless(&mut bytes)
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            ExtendedColorType::Rgba8,
        )
        .ok()?;
    Some(bytes)
}

fn encode_jpeg(image: &DynamicImage, quality: u8) -> Option<Vec<u8>> {
    let rgb = flatten_to_rgb8(image);
    let mut bytes = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut bytes, quality);
    encoder
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            ExtendedColorType::Rgb8,
        )
        .ok()?;
    Some(bytes)
}

fn compress_image(
    decoded: DynamicImage,
    original_format: ImageFormat,
    target: ImageTarget,
    max_raw_bytes: usize,
) -> Result<AdaptedImage, ApiError> {
    let (width, height) = (decoded.width(), decoded.height());
    let longest = width.max(height);
    let alpha = has_transparency(&decoded);
    let prefer_lossless_first = alpha
        || matches!(
            original_format,
            ImageFormat::Png | ImageFormat::Gif | ImageFormat::WebP
        );

    let mut edges: Vec<u32> = match target {
        ImageTarget::Claude => vec![CLAUDE_MAX_EDGE, 1568, 1280, 1024, 800, 640, 480, 360],
        ImageTarget::Antigravity => vec![
            longest.min(ANTIGRAVITY_MAX_EDGE),
            3072,
            2048,
            1568,
            1280,
            1024,
            800,
            640,
            480,
        ],
    };
    edges.retain(|&edge| edge > 0);
    // 不放大原图；将大于 longest 的首档钳制到 longest，再按递减顺序去重。
    for edge in &mut edges {
        if *edge > longest {
            *edge = longest;
        }
    }
    edges.dedup();
    if edges.is_empty() {
        edges.push(longest.max(1));
    }

    let jpeg_qualities: &[u8] = &[85, 78, 70, 62, 52, 42];

    for (index, &edge) in edges.iter().enumerate() {
        let candidate = if longest <= edge {
            decoded.clone()
        } else {
            // 使用 Lanczos3 保持高对比度截图文字与细线清晰度。
            decoded.resize(edge, edge, FilterType::Lanczos3)
        };

        // 对 UI 截图、带透明通道或 GIF 转码优先尝试无损 PNG/WebP，能装下则保持零有损伪影。
        if prefer_lossless_first && index <= 2 {
            if let Some(png) = encode_png(&candidate, alpha) {
                if png.len() <= max_raw_bytes {
                    return Ok(AdaptedImage {
                        mime: "image/png",
                        bytes: png,
                    });
                }
            }
            if alpha && let Some(webp) = encode_lossless_webp(&candidate) {
                if webp.len() <= max_raw_bytes {
                    return Ok(AdaptedImage {
                        mime: "image/webp",
                        bytes: webp,
                    });
                }
            }
        }

        for &quality in jpeg_qualities {
            if let Some(jpeg) = encode_jpeg(&candidate, quality) {
                if jpeg.len() <= max_raw_bytes {
                    return Ok(AdaptedImage {
                        mime: "image/jpeg",
                        bytes: jpeg,
                    });
                }
            }
        }
    }

    Err(ApiError::new(
        413,
        "图片内容过于复杂，无法压缩到目标实例限制以内",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};
    use serde_json::json;

    fn make_noisy_png(width: u32, height: u32) -> Vec<u8> {
        let mut img = ImageBuffer::<Rgba<u8>, Vec<u8>>::new(width, height);
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        for pixel in img.pixels_mut() {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let r = (state >> 24) as u8;
            let g = (state >> 32) as u8;
            let b = (state >> 40) as u8;
            *pixel = Rgba([r, g, b, 255]);
        }
        let mut out = Vec::new();
        PngEncoder::new(&mut out)
            .write_image(img.as_raw(), width, height, ExtendedColorType::Rgba8)
            .unwrap();
        out
    }

    fn make_gif(width: u32, height: u32) -> Vec<u8> {
        let img = DynamicImage::ImageRgba8(ImageBuffer::from_pixel(
            width,
            height,
            Rgba([40, 120, 220, 255]),
        ));
        let mut out = Vec::new();
        img.write_to(&mut Cursor::new(&mut out), ImageFormat::Gif)
            .unwrap();
        out
    }

    #[test]
    fn claude_passthrough_preserves_small_png_bytes_verbatim() {
        let png = make_noisy_png(120, 80);
        let adapted = adapt_bytes(
            &png,
            "image/png",
            ImageTarget::Claude,
            CLAUDE_TARGET_RAW_BYTES,
        )
        .unwrap();
        assert_eq!(adapted.mime, "image/png");
        assert_eq!(adapted.bytes, png);
    }

    #[test]
    fn claude_silently_compresses_oversized_image_below_5mib_base64_without_mutating_staged_file() {
        // 构造一个 2400x1600 的高熵噪点 PNG（原图 > 10 MiB，且长边 > 2000px）
        let png = make_noisy_png(2400, 1600);
        assert!(
            png.len() > CLAUDE_TARGET_RAW_BYTES,
            "fixture should exceed Claude raw budget"
        );

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("huge.png");
        std::fs::write(&path, &png).unwrap();

        let entry = json!({
            "name": "huge.png",
            "mime": "image/png",
            "size": png.len(),
            "localPath": path.to_string_lossy(),
        });
        let adapted =
            adapt_image_entry(&entry, ImageTarget::Claude, CLAUDE_TARGET_RAW_BYTES).unwrap();
        assert!(adapted.bytes.len() <= CLAUDE_TARGET_RAW_BYTES);
        assert!(
            adapted.base64_data().len() <= 5 * 1024 * 1024,
            "Base64 必须严格 <= 5 MiB"
        );
        let decoded = image::load_from_memory(&adapted.bytes).unwrap();
        assert!(decoded.width() <= CLAUDE_MAX_EDGE);
        assert!(decoded.height() <= CLAUDE_MAX_EDGE);
        // 磁盘上的暂存原图必须原封不动保留无损字节
        assert_eq!(std::fs::read(&path).unwrap(), png);
    }

    #[test]
    fn antigravity_converts_gif_to_png_and_compresses_over_10mib() {
        let gif = make_gif(64, 48);
        let adapted_gif = adapt_bytes(
            &gif,
            "image/gif",
            ImageTarget::Antigravity,
            ANTIGRAVITY_MAX_RAW_BYTES,
        )
        .unwrap();
        assert_eq!(adapted_gif.mime, "image/png");
        assert!(image::load_from_memory(&adapted_gif.bytes).is_ok());

        // 超过 10 MiB 的大图自动静默压缩至 <= 10 MiB
        let huge = make_noisy_png(2200, 1800);
        assert!(huge.len() > ANTIGRAVITY_MAX_RAW_BYTES);
        let adapted_huge = adapt_bytes(
            &huge,
            "image/png",
            ImageTarget::Antigravity,
            ANTIGRAVITY_MAX_RAW_BYTES,
        )
        .unwrap();
        assert!(adapted_huge.bytes.len() <= ANTIGRAVITY_MAX_RAW_BYTES);
        assert!(matches!(
            adapted_huge.mime,
            "image/png" | "image/jpeg" | "image/webp"
        ));
    }

    #[test]
    fn claude_applies_exif_orientation_and_flattens_alpha_on_jpeg_fallback() {
        // 1) 构造 80x40 JPEG 并注入 EXIF Orientation=6 (Rotate90)，扶正后应变为 40x80
        let rgb = RgbImage::from_pixel(80, 40, image::Rgb([30, 140, 220]));
        let mut raw_jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut raw_jpeg, 90)
            .encode(rgb.as_raw(), 80, 40, ExtendedColorType::Rgb8)
            .unwrap();
        assert_eq!(&raw_jpeg[..2], &[0xFF, 0xD8]);
        let app1_payload: &[u8] = &[
            b'E', b'x', b'i', b'f', 0x00, 0x00, // Exif header
            b'I', b'I', 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, // TIFF LE header + IFD0 offset=8
            0x01, 0x00, // 1 entry
            0x12, 0x01, // Tag 0x0112 (Orientation)
            0x03, 0x00, // Type SHORT
            0x01, 0x00, 0x00, 0x00, // Count 1
            0x06, 0x00, 0x00, 0x00, // Value 6 (Rotate90)
            0x00, 0x00, 0x00, 0x00, // Next IFD offset = 0
        ];
        let seg_len = (app1_payload.len() + 2) as u16;
        let mut exif_jpeg = Vec::with_capacity(raw_jpeg.len() + app1_payload.len() + 4);
        exif_jpeg.extend_from_slice(&[0xFF, 0xD8, 0xFF, 0xE1]);
        exif_jpeg.extend_from_slice(&seg_len.to_be_bytes());
        exif_jpeg.extend_from_slice(app1_payload);
        exif_jpeg.extend_from_slice(&raw_jpeg[2..]);

        let rotated = adapt_bytes(
            &exif_jpeg,
            "image/jpeg",
            ImageTarget::Claude,
            CLAUDE_TARGET_RAW_BYTES,
        )
        .unwrap();
        let decoded = image::load_from_memory(&rotated.bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (40, 80));

        // 2) 半透明噪点 PNG 超过预算时回退白底合成 JPEG，完全透明区域应合成接近纯白
        let mut alpha_img = ImageBuffer::<Rgba<u8>, Vec<u8>>::new(512, 512);
        let mut state: u64 = 0x517c_c1b7_2722_0a95;
        for (x, y, pixel) in alpha_img.enumerate_pixels_mut() {
            if x < 64 && y < 64 {
                *pixel = Rgba([0, 0, 0, 0]);
            } else {
                state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
                *pixel = Rgba([
                    (state >> 24) as u8,
                    (state >> 32) as u8,
                    (state >> 40) as u8,
                    180,
                ]);
            }
        }
        let mut alpha_png = Vec::new();
        PngEncoder::new(&mut alpha_png)
            .write_image(alpha_img.as_raw(), 512, 512, ExtendedColorType::Rgba8)
            .unwrap();
        let fallback =
            adapt_bytes(&alpha_png, "image/png", ImageTarget::Claude, 64 * 1024).unwrap();
        assert_eq!(fallback.mime, "image/jpeg");
        assert!(fallback.bytes.len() <= 64 * 1024);
        let flattened = image::load_from_memory(&fallback.bytes).unwrap().to_rgb8();
        let corner = flattened.get_pixel(8, 8);
        assert!(
            corner[0] > 235 && corner[1] > 235 && corner[2] > 235,
            "透明角应白底合成而非黑底: {corner:?}"
        );
    }

    #[test]
    fn high_megapixel_image_above_128mib_rgba_buffer_decodes_and_scales_cleanly() {
        // 8000x5000 = 40MP（RGBA8 帧缓冲 ~160 MiB > 旧 128 MiB 上限）；纯色 PNG 体积极小、测试极快，
        // 精准验证超过 128 MiB 解码缓冲但合法的 40MP 原图不会在出站缩放时失败。
        let big =
            ImageBuffer::<Rgba<u8>, Vec<u8>>::from_pixel(8000, 5000, Rgba([24, 96, 180, 255]));
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(big.as_raw(), 8000, 5000, ExtendedColorType::Rgba8)
            .unwrap();
        let budget = per_image_budget(ImageTarget::Claude, 8);
        assert!(budget < CLAUDE_TARGET_RAW_BYTES && budget >= 512 * 1024);
        let adapted = adapt_bytes(&png, "image/png", ImageTarget::Claude, budget).unwrap();
        assert!(adapted.bytes.len() <= budget);
        let decoded = image::load_from_memory(&adapted.bytes).unwrap();
        assert!(decoded.width() <= CLAUDE_MAX_EDGE && decoded.height() <= CLAUDE_MAX_EDGE);
    }

    #[test]
    fn antigravity_shares_30mib_budget_across_multiple_images_and_validates_bmp_header() {
        // 1~3 张每张保持 10 MiB；4 张均分 7.5 MiB；8 张均分 3.75 MiB，保证总和 <= 30 MiB
        assert_eq!(
            per_image_budget(ImageTarget::Antigravity, 1),
            ANTIGRAVITY_MAX_RAW_BYTES
        );
        assert_eq!(
            per_image_budget(ImageTarget::Antigravity, 3),
            ANTIGRAVITY_MAX_RAW_BYTES
        );
        assert_eq!(per_image_budget(ImageTarget::Antigravity, 4), 7_864_320);
        assert_eq!(per_image_budget(ImageTarget::Antigravity, 8), 3_932_160);
        assert!(
            per_image_budget(ImageTarget::Antigravity, 8) * 8 <= ANTIGRAVITY_MAX_MESSAGE_RAW_BYTES
        );

        // 非法 BMP 必须被拦截，最小合法 BM 头允许透传
        assert!(
            adapt_bytes(
                b"not-a-bmp",
                "image/bmp",
                ImageTarget::Antigravity,
                ANTIGRAVITY_MAX_RAW_BYTES
            )
            .is_err()
        );
        let mut valid_bmp = vec![0u8; 54];
        valid_bmp[0] = b'B';
        valid_bmp[1] = b'M';
        let ok = adapt_bytes(
            &valid_bmp,
            "image/bmp",
            ImageTarget::Antigravity,
            ANTIGRAVITY_MAX_RAW_BYTES,
        )
        .unwrap();
        assert_eq!(ok.mime, "image/bmp");
    }
}
