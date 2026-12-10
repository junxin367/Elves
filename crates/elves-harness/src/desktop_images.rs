//! 统一暂存媒体模块（图片与视频）：
//! - 桌面端与远程网页/PWA/Android 共享按 `sha256(device_id)` 隔离的暂存原盘，
//!   缩略图走 `PreviewCache` + `ETag`/`304`，模型出站由各引擎按需无感读取原图或静默适配。
use std::io::{BufReader, Seek};
use std::path::{Path as FsPath, PathBuf};

use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use image::{ImageFormat, ImageReader, Limits};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use super::{ApiError, HarnessAuthorization, WebState, desktop, input_files};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Slot {
    id: String,
    index: usize,
    entries: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Image {
    name: String,
    mime: String,
    size: u64,
    staged: Slot,
}

fn invalid(message: &str) -> ApiError {
    ApiError::new(400, message)
}

fn image_ref(value: &Value) -> Result<Image, ApiError> {
    let image: Image = serde_json::from_value(value.clone())
        .map_err(|_| invalid("暂存图片引用无效，请重新添加"))?;
    if image.size == 0
        || image.staged.entries != 1
        || image.name.is_empty()
        || image.name.len() > 255
        || !matches!(
            image.mime.as_str(),
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        )
    {
        return Err(invalid("暂存图片引用无效，请重新添加"));
    }
    Ok(image)
}

pub(super) fn validate_ref(value: &Value) -> Result<(), ApiError> {
    image_ref(value).map(|_| ())
}

pub(super) fn has_refs(payload: &Value) -> bool {
    payload["images"]
        .as_array()
        .is_some_and(|images| images.iter().any(|image| image.get("staged").is_some()))
}

pub(super) fn inspect_original(
    path: &FsPath,
) -> Result<(&'static str, ImageFormat, std::fs::File, std::fs::Metadata), ApiError> {
    let (eligible, extension_mime) =
        super::eligible_image_path(path.to_str().ok_or_else(|| invalid("暂存图片路径无效"))?)
            .ok_or_else(|| invalid("暂存图片格式不支持，请重新添加"))?;
    let actual = eligible
        .canonicalize()
        .map_err(|_| invalid("暂存图片已不可读，请重新添加"))?;
    if !super::canonical_path_is_local(&actual) {
        return Err(ApiError::new(403, "图片不在本机固定磁盘"));
    }
    let file = std::fs::File::open(actual).map_err(|_| invalid("暂存图片已不可读，请重新添加"))?;
    let metadata = file
        .metadata()
        .map_err(|_| invalid("暂存图片已不可读，请重新添加"))?;
    let mut reader = ImageReader::new(BufReader::new(
        file.try_clone().map_err(|_| invalid("暂存图片已不可读"))?,
    ))
    .with_guessed_format()
    .map_err(|_| invalid("暂存图片内容无效"))?;
    let format = reader.format().ok_or_else(|| invalid("暂存图片内容无效"))?;
    let mime = super::image_format_mime(format)
        .filter(|mime| *mime == extension_mime)
        .ok_or_else(|| invalid("暂存图片的格式与实际内容不一致"))?;
    // 暂存原图不套内联字节额度；仍在读取完整像素前核验格式和解码尺寸。
    let mut limits = Limits::default();
    limits.max_image_width = Some(super::MAX_REMOTE_IMAGE_DIMENSION);
    limits.max_image_height = Some(super::MAX_REMOTE_IMAGE_DIMENSION);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let (width, height) = reader
        .into_dimensions()
        .map_err(|_| invalid("暂存图片内容损坏或尺寸无效"))?;
    if width == 0
        || height == 0
        || width > super::MAX_REMOTE_IMAGE_DIMENSION
        || height > super::MAX_REMOTE_IMAGE_DIMENSION
        || u64::from(width) * u64::from(height) > super::MAX_REMOTE_IMAGE_PIXELS
    {
        return Err(ApiError::new(413, "暂存图片尺寸过大"));
    }
    Ok((mime, format, file, metadata))
}

fn file_version_etag(
    scope: &str,
    path: &FsPath,
    size: u64,
    metadata: &std::fs::Metadata,
) -> HeaderValue {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .unwrap_or_default();
    let digest = Sha256::digest(
        format!(
            "{scope}:{}:{size}:{}:{}",
            path.to_string_lossy(),
            modified.as_secs(),
            modified.subsec_nanos()
        )
        .as_bytes(),
    );
    HeaderValue::from_str(&format!("\"{:x}\"", digest)).expect("hex etag must be valid")
}

fn thumb_cache_key(path: &FsPath, size: u64, metadata: &std::fs::Metadata) -> [u8; 32] {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .unwrap_or_default();
    Sha256::digest(
        format!(
            "staged-image-thumb-v2:{}:{size}:{}:{}",
            path.to_string_lossy(),
            modified.as_secs(),
            modified.subsec_nanos()
        )
        .as_bytes(),
    )
    .into()
}

pub(super) async fn resolve(
    directory: PathBuf,
    payload: &mut Value,
    authorization: &HarnessAuthorization,
) -> anyhow::Result<()> {
    let images = payload["images"].as_array().cloned().unwrap_or_default();
    let owner = authorization.device.id.clone();
    authorization.check().await?;
    let images = tokio::task::spawn_blocking(move || -> Result<Vec<Value>, ApiError> {
        images
            .into_iter()
            .map(|entry| {
                if entry.get("staged").is_none() {
                    return Ok(entry);
                }
                let image = image_ref(&entry)?;
                let (path, size) = input_files::staged_image_file(
                    &directory,
                    &owner,
                    &image.staged.id,
                    image.staged.index,
                )?;
                if path.file_name().and_then(|name| name.to_str()) != Some(&image.name)
                    || size != image.size
                    || inspect_original(&path)?.0 != image.mime
                {
                    return Err(invalid("暂存图片与原选择不一致，请重新添加"));
                }
                // localPath 只由 Harness 解析授权下的暂存引用，绝不接受页面指定的绝对路径。
                // 所有实例统一在出站层按需读取无损原图或静默适配，绝不修改磁盘上的暂存原图。
                Ok(json!({"name":image.name,"mime":image.mime,"size":size,"localPath":path}))
            })
            .collect()
    })
    .await
    .map_err(|_| ApiError::new(503, "读取暂存图片的任务已中断"))??;
    authorization.check().await?;
    payload["images"] = json!(images);
    Ok(())
}

/// 兼容旧桌面路径 `/api/desktop/input-files/{batch}/{index}/image`。
pub(super) async fn preview(
    State(state): State<WebState>,
    Path((id, index)): Path<(String, usize)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    response(&state, device, id, index, None, false, true, &headers).await
}

/// 兼容旧桌面路径 `/api/desktop/input-files/{batch}/{index}/image/thumbnail`。
pub(super) async fn thumbnail(
    State(state): State<WebState>,
    Path((id, index)): Path<(String, usize)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    response(&state, device, id, index, None, true, true, &headers).await
}

/// 统一暂存图片原图预览 `/api/input-files/{batch}/{index}/image`（桌面端与远程端通用，按 device.id 隔离）。
pub(super) async fn staged_preview(
    State(state): State<WebState>,
    Path((id, index)): Path<(String, usize)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    response(&state, device, id, index, None, false, false, &headers).await
}

/// 统一暂存图片缩略图 `/api/input-files/{batch}/{index}/image/thumbnail`（带 PreviewCache 与 ETag/304）。
pub(super) async fn staged_thumbnail(
    State(state): State<WebState>,
    Path((id, index)): Path<(String, usize)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    response(&state, device, id, index, None, true, false, &headers).await
}

/// 统一暂存视频流式播放 `/api/input-files/{batch}/{index}/video`（支持 GET/HEAD 与 Range 分段）。
pub(super) async fn staged_video(
    State(state): State<WebState>,
    Path((id, index)): Path<(String, usize)>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let directory = state.controller.state_dir.clone();
    let owner = device.id.clone();
    let batch_id = id.clone();
    let (path, metadata, mime) = tokio::task::spawn_blocking(move || {
        input_files::staged_video_file(&directory, &owner, &batch_id, index)
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取暂存视频"))??;
    let etag_id = format!("staged-video-{id}-{index}");
    super::video::stream_local_video(
        &state, device, &etag_id, path, metadata, mime, method, &headers,
    )
    .await
}

/// 统一暂存视频封面缩略图 `/api/input-files/{batch}/{index}/video/poster`（带 PreviewCache 与 ETag/304）。
pub(super) async fn staged_video_poster(
    State(state): State<WebState>,
    Path((id, index)): Path<(String, usize)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let directory = state.controller.state_dir.clone();
    let owner = device.id.clone();
    let batch_id = id.clone();
    let (path, metadata, _mime) = tokio::task::spawn_blocking(move || {
        input_files::staged_video_file(&directory, &owner, &batch_id, index)
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取暂存视频"))??;
    let etag_id = format!("staged-video-poster-{id}-{index}");
    super::video::poster_response_for_path(&state, device, &etag_id, path, &metadata, &headers)
        .await
}

pub(super) async fn response(
    state: &WebState,
    device: super::Device,
    id: String,
    index: usize,
    expected_path: Option<PathBuf>,
    thumbnail: bool,
    desktop_only: bool,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    let owner_hash = super::hash(&device.id);
    response_for_owner_hash(
        state,
        device,
        owner_hash,
        id,
        index,
        expected_path,
        thumbnail,
        desktop_only,
        headers,
    )
    .await
}

/// 专供已通过 `ImageRegistry` 确认归属共享会话历史/队列的 `/api/images/{id}` 流式读取，
/// 允许其他已授权设备查看设备 A 发出且 > 25 MiB 的暂存原图及其 `PreviewCache` 缩略图。
pub(super) async fn registered_response(
    state: &WebState,
    device: super::Device,
    owner_hash: String,
    id: String,
    index: usize,
    expected_path: PathBuf,
    thumbnail: bool,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    response_for_owner_hash(
        state,
        device,
        owner_hash,
        id,
        index,
        Some(expected_path),
        thumbnail,
        false,
        headers,
    )
    .await
}

async fn response_for_owner_hash(
    state: &WebState,
    device: super::Device,
    owner_hash: String,
    id: String,
    index: usize,
    expected_path: Option<PathBuf>,
    thumbnail: bool,
    desktop_only: bool,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    if desktop_only && (!state.desktop || device.key_id != desktop::DEVICE_KEY_ID) {
        return Err(ApiError::new(
            403,
            "本机暂存图片只能在 Elves 独立客户端查看",
        ));
    }
    let permit = if thumbnail {
        Some(
            state
                .controller
                .workspace
                .image_preview_slots
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| ApiError::new(503, "图片预览暂不可用"))?,
        )
    } else {
        None
    };
    let directory = state.controller.state_dir.clone();
    let controller = state.controller.clone();
    let (mime, size, file, preview, original_etag) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let (path, size) =
            input_files::staged_image_file_by_owner_hash(&directory, &owner_hash, &id, index)?;
        if expected_path.is_some_and(|expected| expected != path) {
            return Err(invalid("暂存图片已变化，请重新添加"));
        }
        let (mime, format, mut file, metadata) = inspect_original(&path)?;
        let original_etag = file_version_etag("staged-image-original", &path, size, &metadata);
        // 用户要求彻底消除切换实例与重绘时的缩略图重编码与闪缩：接入 PreviewCache 按文件版本缓存派生图。
        let preview = if thumbnail {
            let key = thumb_cache_key(&path, size, &metadata);
            let cached = controller
                .workspace
                .image_previews
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .get(&key);
            if let Some(hit) = cached {
                hit
            } else {
                let generated = super::image_preview::file_thumbnail(&file, format, size);
                controller
                    .workspace
                    .image_previews
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .insert(key, generated.clone());
                generated
            }
        } else {
            None
        };
        // try_clone 共享文件游标；原图响应（含小文件回退）必须从原始文件开头读取。
        if preview.is_none() {
            file.rewind()
                .map_err(|_| invalid("暂存图片已不可读，请重新添加"))?;
        }
        Ok::<_, ApiError>((mime, size, file, preview, original_etag))
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取暂存图片"))??;
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    if let Some(preview) = preview {
        let etag = super::strong_etag(&preview.bytes);
        if super::if_none_match_matches(headers, &etag) {
            return Ok((
                StatusCode::NOT_MODIFIED,
                [
                    (header::ETAG, etag),
                    (header::VARY, HeaderValue::from_static("Cookie")),
                ],
            )
                .into_response());
        }
        let content_length = HeaderValue::from_str(&preview.bytes.len().to_string())
            .map_err(|_| ApiError::new(500, "无法生成图片响应"))?;
        return Ok((
            [
                (header::CONTENT_TYPE, HeaderValue::from_static(preview.mime)),
                (header::CONTENT_LENGTH, content_length),
                (header::ETAG, etag),
                (header::VARY, HeaderValue::from_static("Cookie")),
                (
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("inline"),
                ),
                (
                    header::HeaderName::from_static("cross-origin-resource-policy"),
                    HeaderValue::from_static("same-origin"),
                ),
            ],
            preview.bytes,
        )
            .into_response());
    }
    if thumbnail && size > 1024 * 1024 {
        // 派生图超出解码预算时，小图位显示占位，不为 40px 的缩略图自动加载巨幅原图。
        const FALLBACK_SVG: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect x="8" y="8" width="24" height="24" rx="3" fill="none" stroke="#888" stroke-width="2"/><circle cx="16" cy="16" r="2" fill="#888"/><path d="M9 28l7-7 5 5 4-5 6 7" fill="none" stroke="#888" stroke-width="2"/></svg>"##;
        let etag = super::strong_etag(FALLBACK_SVG);
        if super::if_none_match_matches(headers, &etag) {
            return Ok((
                StatusCode::NOT_MODIFIED,
                [
                    (header::ETAG, etag),
                    (header::VARY, HeaderValue::from_static("Cookie")),
                ],
            )
                .into_response());
        }
        let content_length = HeaderValue::from_str(&FALLBACK_SVG.len().to_string())
            .map_err(|_| ApiError::new(500, "无法生成图片响应"))?;
        return Ok((
            [
                (
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("image/svg+xml"),
                ),
                (header::CONTENT_LENGTH, content_length),
                (header::ETAG, etag),
                (header::VARY, HeaderValue::from_static("Cookie")),
                (
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("inline"),
                ),
                (
                    header::HeaderName::from_static("cross-origin-resource-policy"),
                    HeaderValue::from_static("same-origin"),
                ),
            ],
            FALLBACK_SVG,
        )
            .into_response());
    }
    if super::if_none_match_matches(headers, &original_etag) {
        return Ok((
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, original_etag),
                (header::VARY, HeaderValue::from_static("Cookie")),
            ],
        )
            .into_response());
    }
    let content_length = HeaderValue::from_str(&size.to_string())
        .map_err(|_| ApiError::new(500, "无法生成图片响应"))?;
    // 每次只读取固定大小的数据块；大图查看不需要把原图一次性放进 HTTP 响应缓冲区。
    let stream = futures_util::stream::try_unfold(
        tokio::fs::File::from_std(file).take(size),
        |mut file| async {
            let mut bytes = vec![0; 64 * 1024];
            let count = file.read(&mut bytes).await?;
            bytes.truncate(count);
            Ok::<_, std::io::Error>((count != 0).then(|| (Bytes::from(bytes), file)))
        },
    );
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(mime)),
            (header::CONTENT_LENGTH, content_length),
            (header::ETAG, original_etag),
            (header::VARY, HeaderValue::from_static("Cookie")),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("inline"),
            ),
            (
                header::HeaderName::from_static("cross-origin-resource-policy"),
                HeaderValue::from_static("same-origin"),
            ),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}
