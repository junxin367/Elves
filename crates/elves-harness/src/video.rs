use std::collections::{HashMap, VecDeque};
use std::path::{Path as FsPath, PathBuf};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::{ApiError, HarnessController, LoadedImage, WebState};

const MAX_VIDEOS: usize = 512;
// 开放式 Range（bytes=start-）单次 206 响应封顶 4 MiB：
// 防止 Chromium/WebView2 播放或暂停视频时对整文件长流施加 TCP 零窗口反压，长期钉死 HTTP/1.1 6 并发池槽位，
// 同时避免远程模式每设备 2 路媒体 Semaphore 槽位在暂停态被长期占满触发假 429；显式闭区间与后缀 Range 保持原样。
pub(crate) const MAX_OPEN_RANGE_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
const FALLBACK_POSTER: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="256" height="144" viewBox="0 0 256 144"><rect width="256" height="144" rx="12" fill="#252830"/><circle cx="128" cy="72" r="27" fill="#444956"/><path d="m121 57 23 15-23 15z" fill="#fff"/></svg>"##;

#[derive(Clone)]
struct Video {
    path: PathBuf,
    mime: &'static str,
}

#[derive(Default)]
pub(super) struct Registry {
    entries: HashMap<String, Video>,
    paths: HashMap<PathBuf, String>,
    order: VecDeque<String>,
}

impl Registry {
    fn register(&mut self, video: Video) -> String {
        if let Some(id) = self.paths.get(&video.path).cloned() {
            self.order.retain(|entry| entry != &id);
            self.order.push_back(id.clone());
            return id;
        }
        while self.entries.len() >= MAX_VIDEOS {
            if let Some(id) = self.order.pop_front()
                && let Some(expired) = self.entries.remove(&id)
            {
                self.paths.remove(&expired.path);
            }
        }
        let id = super::random_token();
        self.paths.insert(video.path.clone(), id.clone());
        self.entries.insert(id.clone(), video);
        self.order.push_back(id.clone());
        id
    }
}

pub(super) fn video_mime_for_path(path: &FsPath) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp4" | "m4v" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        "ogv" | "ogg" => Some("video/ogg"),
        _ => None,
    }
}

fn eligible_video(source: &str) -> Option<Video> {
    let source = source.trim();
    if source.is_empty()
        || source.len() > 32_767
        || source.contains('\0')
        || source.contains("://")
        || source.to_ascii_lowercase().starts_with("file:")
        || source.starts_with(r"\\")
        || source.starts_with("//")
    {
        return None;
    }
    #[cfg(windows)]
    let source = match source.as_bytes() {
        [b'/', drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic() => &source[1..],
        _ => source,
    };
    let path = PathBuf::from(source);
    if !path.is_absolute() || !super::input_path_has_local_prefix(&path) {
        return None;
    }
    let mime = video_mime_for_path(&path)?;
    Some(Video { path, mime })
}

pub(super) fn attach_item(controller: &HarnessController, item: &mut Value) {
    if let Some(object) = item.as_object_mut() {
        object.remove("remoteVideos");
    }
    let mut sources = match item["type"].as_str() {
        Some("agentMessage" | "plan") => item["text"]
            .as_str()
            .map(|text| super::markdown_attachment_sources(text, true))
            .unwrap_or_default(),
        Some("userMessage") => item["content"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|part| match part["type"].as_str() {
                Some("text") => part["text"]
                    .as_str()
                    .map(|text| super::markdown_attachment_sources(text, true))
                    .unwrap_or_default(),
                Some("localVideo") => part["path"]
                    .as_str()
                    .map(str::to_owned)
                    .into_iter()
                    .collect(),
                Some("video") => part["url"]
                    .as_str()
                    .map(str::to_owned)
                    .into_iter()
                    .collect(),
                _ => Vec::new(),
            })
            .collect(),
        _ => Vec::new(),
    };
    let mut seen = std::collections::HashSet::new();
    sources.retain(|source| seen.insert(source.clone()));
    let mut registry = controller
        .workspace
        .videos
        .write()
        .unwrap_or_else(|error| error.into_inner());
    let videos: Vec<_> = sources
        .into_iter()
        .filter_map(|source| {
            let video = eligible_video(&source)?;
            let name = video.path.file_name()?.to_string_lossy().into_owned();
            let mime = video.mime;
            let id = registry.register(video);
            Some(json!({
                "source": source, "url": format!("/api/videos/{id}"),
                "poster": format!("/api/videos/{id}/poster"), "mime": mime, "name": name,
            }))
        })
        .collect();
    if !videos.is_empty() {
        item["remoteVideos"] = Value::Array(videos);
    }
}

fn registered(state: &WebState, id: &str) -> Result<Video, ApiError> {
    if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ApiError::new(404, "视频不存在或已过期"));
    }
    state
        .controller
        .workspace
        .videos
        .read()
        .unwrap_or_else(|error| error.into_inner())
        .entries
        .get(id)
        .cloned()
        .ok_or_else(|| ApiError::new(404, "视频不存在或已过期"))
}

async fn local_file(video: &Video) -> Result<(PathBuf, std::fs::Metadata), ApiError> {
    let path = tokio::fs::canonicalize(&video.path)
        .await
        .map_err(|_| ApiError::new(404, "视频文件不存在或无法读取"))?;
    if !super::canonical_path_is_local(&path) {
        return Err(ApiError::new(403, "视频不在本机固定磁盘"));
    }
    let metadata = tokio::fs::metadata(&path)
        .await
        .map_err(|_| ApiError::new(404, "视频文件不存在或无法读取"))?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err(ApiError::new(404, "视频文件为空或无法读取"));
    }
    Ok((path, metadata))
}

// 只读取所请求的片段，浏览器关闭弹窗或取消请求后不再继续读取文件。
pub(super) async fn content(
    State(state): State<WebState>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let video = registered(&state, &id)?;
    let (path, metadata) = local_file(&video).await?;
    stream_local_video(
        &state, device, &id, path, metadata, video.mime, method, &headers,
    )
    .await
}

pub(super) async fn stream_local_video(
    state: &WebState,
    device: super::Device,
    etag_id: &str,
    path: PathBuf,
    metadata: std::fs::Metadata,
    mime: &'static str,
    method: Method,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    let size = metadata.len();
    if size == 0 {
        return Err(ApiError::new(404, "视频文件为空或无法读取"));
    }
    let etag = metadata_etag(etag_id, &metadata);
    let range = headers.get(header::RANGE).filter(|_| {
        headers
            .get(header::IF_RANGE)
            .is_none_or(|value| value == etag.as_str())
    });
    let parsed = range.map(|value| {
        value.to_str().ok().and_then(|value| {
            if method == Method::HEAD {
                byte_range(value, size)
            } else {
                bounded_byte_range(value, size, MAX_OPEN_RANGE_CHUNK_BYTES)
            }
        })
    });
    if parsed == Some(None) {
        return Ok((
            StatusCode::RANGE_NOT_SATISFIABLE,
            [(header::CONTENT_RANGE, format!("bytes */{size}"))],
        )
            .into_response());
    }
    let (start, end) = parsed.flatten().unwrap_or((0, size - 1));
    let length = end - start + 1;
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|_| ApiError::new(404, "视频文件不存在或无法读取"))?;
    file.seek(std::io::SeekFrom::Start(start))
        .await
        .map_err(|_| ApiError::new(503, "无法读取视频片段"))?;
    state
        .controller
        .authorization(device, None)
        .check()
        .await
        .map_err(super::authorization_error)?;
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(futures_util::stream::try_unfold(
            (file, length),
            |(mut file, remaining)| async move {
                if remaining == 0 {
                    return Ok::<_, std::io::Error>(None);
                }
                let mut chunk = vec![0; remaining.min(64 * 1024) as usize];
                let read = file.read(&mut chunk).await?;
                if read == 0 {
                    return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
                }
                chunk.truncate(read);
                Ok(Some((chunk, (file, remaining - read as u64))))
            },
        ))
    };
    let mut response = Response::new(body);
    *response.status_mut() = if range.is_some() {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let output = response.headers_mut();
    output.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    output.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).unwrap(),
    );
    output.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    output.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
    output.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    output.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    if range.is_some() {
        output.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes {start}-{end}/{size}")).unwrap(),
        );
    }
    Ok(response)
}

pub(crate) fn byte_range(value: &str, size: u64) -> Option<(u64, u64)> {
    byte_range_inner(value, size, None)
}

pub(crate) fn bounded_byte_range(
    value: &str,
    size: u64,
    max_open_chunk: u64,
) -> Option<(u64, u64)> {
    byte_range_inner(value, size, (max_open_chunk > 0).then_some(max_open_chunk))
}

fn byte_range_inner(value: &str, size: u64, max_open_chunk: Option<u64>) -> Option<(u64, u64)> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    let decimal = |value: &str| -> Option<u64> {
        if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        value.parse().ok()
    };
    if size == 0 {
        return None;
    }
    if start.is_empty() {
        let suffix = decimal(end)?;
        return (suffix > 0).then_some((size.saturating_sub(suffix), size - 1));
    }
    let start = decimal(start)?;
    let end = if end.is_empty() {
        match max_open_chunk {
            Some(limit) => start.saturating_add(limit.saturating_sub(1)).min(size - 1),
            None => size - 1,
        }
    } else {
        decimal(end)?.min(size - 1)
    };
    (start < size && start <= end).then_some((start, end))
}

fn metadata_etag(id: &str, metadata: &std::fs::Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .unwrap_or_default();
    format!("\"{id}-{}-{}\"", metadata.len(), modified.as_nanos())
}

pub(super) async fn poster(
    State(state): State<WebState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let video = registered(&state, &id)?;
    let (path, metadata) = local_file(&video).await?;
    poster_response_for_path(&state, device, &id, path, &metadata, &headers).await
}

pub(super) async fn poster_response_for_path(
    state: &WebState,
    device: super::Device,
    etag_id: &str,
    path: PathBuf,
    metadata: &std::fs::Metadata,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    // 按文件版本缓存封面，不读取整个视频计算摘要。
    let key: [u8; 32] = Sha256::digest(metadata_etag(etag_id, metadata).as_bytes()).into();
    let permit = state
        .controller
        .workspace
        .image_preview_slots
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| ApiError::new(503, "视频预览暂不可用"))?;
    let controller = state.controller.clone();
    let image = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if let Some(Some(cached)) = controller
            .workspace
            .image_previews
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&key)
        {
            return cached;
        }
        let preview = local_thumbnail(&path).unwrap_or_else(|| LoadedImage {
            bytes: FALLBACK_POSTER.to_vec(),
            mime: "image/svg+xml",
        });
        controller
            .workspace
            .image_previews
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(key, Some(preview.clone()));
        preview
    })
    .await
    .map_err(|_| ApiError::new(503, "无法生成视频预览"))?;
    state
        .controller
        .authorization(device, None)
        .check()
        .await
        .map_err(super::authorization_error)?;
    let etag = super::strong_etag(&image.bytes);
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
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(image.mime)),
            (
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&image.bytes.len().to_string()).unwrap(),
            ),
            (header::ETAG, etag),
            (header::VARY, HeaderValue::from_static("Cookie")),
            (
                header::HeaderName::from_static("cross-origin-resource-policy"),
                HeaderValue::from_static("same-origin"),
            ),
        ],
        image.bytes,
    )
        .into_response())
}

#[cfg(not(windows))]
fn local_thumbnail(_path: &FsPath) -> Option<LoadedImage> {
    None
}

#[cfg(not(windows))]
pub(crate) fn local_thumbnail_sized(_path: &FsPath, _max_edge: i32) -> Option<LoadedImage> {
    None
}

#[cfg(windows)]
fn local_thumbnail(path: &FsPath) -> Option<LoadedImage> {
    local_thumbnail_sized(path, 256)
}

#[cfg(windows)]
pub(crate) fn local_thumbnail_sized(path: &FsPath, max_edge: i32) -> Option<LoadedImage> {
    let target = max_edge.clamp(64, 1024);
    extract_windows_thumbnail(path, target).or_else(|| {
        (target > 256)
            .then(|| extract_windows_thumbnail(path, 256))
            .flatten()
    })
}

#[cfg(windows)]
fn extract_windows_thumbnail(path: &FsPath, max_edge: i32) -> Option<LoadedImage> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize};
    use windows::Win32::UI::Shell::{
        IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_THUMBNAILONLY,
    };
    use windows::core::PCWSTR;

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe {
                CoUninitialize();
            }
        }
    }
    struct BitmapGuard(HBITMAP);
    impl Drop for BitmapGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = DeleteObject(self.0);
            }
        }
    }
    struct DcGuard(HDC);
    impl Drop for DcGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().ok()?;
        let _com = ComGuard;
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        // 固定磁盘检查已在 canonicalize 后完成；Shell 不接受 Windows 的 \\?\ 路径前缀。
        let shell_path = if wide.starts_with(&[92, 92, 63, 92]) {
            &wide[4..]
        } else {
            &wide
        };
        let factory: IShellItemImageFactory =
            SHCreateItemFromParsingName(PCWSTR(shell_path.as_ptr()), None).ok()?;
        let bitmap = BitmapGuard(
            factory
                .GetImage(
                    SIZE {
                        cx: max_edge,
                        cy: max_edge,
                    },
                    SIIGBF_THUMBNAILONLY,
                )
                .ok()?,
        );
        let mut info = BITMAP::default();
        if GetObjectW(
            bitmap.0,
            std::mem::size_of::<BITMAP>() as i32,
            Some((&mut info as *mut BITMAP).cast()),
        ) == 0
        {
            return None;
        }
        let (width, height) = (
            u32::try_from(info.bmWidth).ok()?,
            u32::try_from(info.bmHeight).ok()?,
        );
        let max_dim = (max_edge.max(512) as u32).min(1024);
        if width == 0 || height == 0 || width > max_dim || height > max_dim {
            return None;
        }
        let dc = DcGuard(CreateCompatibleDC(None));
        if dc.0.is_invalid() {
            return None;
        }
        let mut dib = BITMAPINFO::default();
        dib.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };
        let mut pixels = vec![0u8; (width * height * 4) as usize];
        if GetDIBits(
            dc.0,
            bitmap.0,
            0,
            height,
            Some(pixels.as_mut_ptr().cast()),
            &mut dib,
            DIB_RGB_COLORS,
        ) != height as i32
        {
            return None;
        }
        for pixel in pixels.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            pixel[3] = 255;
        }
        let image = image::RgbaImage::from_raw(width, height, pixels)?;
        let mut encoded = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut encoded, image::ImageFormat::WebP)
            .ok()?;
        Some(LoadedImage {
            bytes: encoded.into_inner(),
            mime: "image/webp",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_byte_range_caps_open_ended_range_only() {
        let size = 20 * 1024 * 1024;
        // 开放式 bytes=0- 封顶为 4 MiB（含端点）
        assert_eq!(
            bounded_byte_range("bytes=0-", size, MAX_OPEN_RANGE_CHUNK_BYTES),
            Some((0, MAX_OPEN_RANGE_CHUNK_BYTES - 1))
        );
        // 尾部剩余不足 4 MiB 时只到 EOF
        let near_end = size - 2 * 1024 * 1024;
        assert_eq!(
            bounded_byte_range(
                &format!("bytes={near_end}-"),
                size,
                MAX_OPEN_RANGE_CHUNK_BYTES
            ),
            Some((near_end, size - 1))
        );
        // 小文件开放式 Range 不越界
        let small = 2 * 1024 * 1024;
        assert_eq!(
            bounded_byte_range("bytes=0-", small, MAX_OPEN_RANGE_CHUNK_BYTES),
            Some((0, small - 1))
        );
        // 显式闭区间与后缀 Range 保持调用方精确请求范围不被截断
        assert_eq!(
            bounded_byte_range("bytes=0-10485759", size, MAX_OPEN_RANGE_CHUNK_BYTES),
            Some((0, 10_485_759))
        );
        assert_eq!(
            bounded_byte_range("bytes=-1024", size, MAX_OPEN_RANGE_CHUNK_BYTES),
            Some((size - 1024, size - 1))
        );
        // 越界仍返回 None 触发 416
        assert_eq!(
            bounded_byte_range(&format!("bytes={size}-"), size, MAX_OPEN_RANGE_CHUNK_BYTES),
            None
        );
    }
}
