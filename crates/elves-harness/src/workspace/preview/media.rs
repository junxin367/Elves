use super::*;
use axum::http::{Method, StatusCode};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Seek};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncSeekExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const MAX_VIDEO_DIMENSION: u32 = 16_384;
const MAX_CONTAINER_BOXES: usize = 128;
// 视频封面属于辅助视觉增强，并发槽位与系统缩略图提取均设上限，超时降级 204 由前端解码首帧，避免长期占死请求。
const POSTER_SLOT_TIMEOUT: Duration = Duration::from_secs(10);
const POSTER_EXTRACT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq)]
pub(super) struct VideoMetadata {
    pub width: u32,
    pub height: u32,
    pub duration: Option<f64>,
}

fn valid_video_dimensions(width: u32, height: u32) -> Option<(u32, u32)> {
    (width > 0 && height > 0 && width <= MAX_VIDEO_DIMENSION && height <= MAX_VIDEO_DIMENSION)
        .then_some((width, height))
}

fn read_exact_at(file: &mut File, pos: u64, buf: &mut [u8]) -> Option<()> {
    file.seek(SeekFrom::Start(pos)).ok()?;
    file.read_exact(buf).ok()
}

fn read_mp4_box_header(file: &mut File, pos: u64, parent_end: u64) -> Option<([u8; 4], u64, u64)> {
    if parent_end.saturating_sub(pos) < 8 {
        return None;
    }
    let mut head = [0u8; 8];
    read_exact_at(file, pos, &mut head)?;
    let size32 = u32::from_be_bytes(head[0..4].try_into().ok()?) as u64;
    let kind: [u8; 4] = head[4..8].try_into().ok()?;
    let (header_len, box_size) = if size32 == 1 {
        if parent_end.saturating_sub(pos) < 16 {
            return None;
        }
        let mut ext = [0u8; 8];
        file.read_exact(&mut ext).ok()?;
        (16u64, u64::from_be_bytes(ext))
    } else if size32 == 0 {
        (8u64, parent_end.checked_sub(pos)?)
    } else {
        (8u64, size32)
    };
    if box_size < header_len {
        return None;
    }
    let end = pos.checked_add(box_size)?;
    if end > parent_end {
        return None;
    }
    Some((kind, pos + header_len, end))
}

fn parse_mp4_mvhd_duration(file: &mut File, start: u64, end: u64) -> Option<f64> {
    let len = end.checked_sub(start)?;
    if len < 20 {
        return None;
    }
    let mut buf = [0u8; 32];
    let take = len.min(buf.len() as u64) as usize;
    read_exact_at(file, start, &mut buf[..take])?;
    match buf[0] {
        0 => {
            let timescale = u32::from_be_bytes(buf[12..16].try_into().ok()?);
            let duration = u32::from_be_bytes(buf[16..20].try_into().ok()?);
            (timescale > 0 && duration > 0 && duration != u32::MAX)
                .then_some(duration as f64 / timescale as f64)
        }
        1 if take >= 32 => {
            let timescale = u32::from_be_bytes(buf[20..24].try_into().ok()?);
            let duration = u64::from_be_bytes(buf[24..32].try_into().ok()?);
            (timescale > 0 && duration > 0 && duration != u64::MAX)
                .then_some(duration as f64 / timescale as f64)
        }
        _ => None,
    }
}

fn parse_mp4_tkhd(file: &mut File, start: u64, end: u64) -> Option<(u32, u32, bool)> {
    let len = end.checked_sub(start)?;
    if len < 84 {
        return None;
    }
    let mut buf = [0u8; 96];
    let take = len.min(buf.len() as u64) as usize;
    read_exact_at(file, start, &mut buf[..take])?;
    let (matrix_off, dim_off) = match buf[0] {
        0 => (40usize, 76usize),
        1 if take >= 96 => (52usize, 88usize),
        _ => return None,
    };
    let a = i32::from_be_bytes(buf[matrix_off..matrix_off + 4].try_into().ok()?);
    let b = i32::from_be_bytes(buf[matrix_off + 4..matrix_off + 8].try_into().ok()?);
    let c = i32::from_be_bytes(buf[matrix_off + 12..matrix_off + 16].try_into().ok()?);
    let d = i32::from_be_bytes(buf[matrix_off + 16..matrix_off + 20].try_into().ok()?);
    // 手机竖屏视频常在 tkhd 写入 90°/270° 旋转矩阵（a=d=0, b/c=±65536），此时需交换宽高以按真实竖屏比例显示。
    let rotated = a.unsigned_abs() < b.unsigned_abs() && d.unsigned_abs() < c.unsigned_abs();
    let w_fixed = u32::from_be_bytes(buf[dim_off..dim_off + 4].try_into().ok()?);
    let h_fixed = u32::from_be_bytes(buf[dim_off + 4..dim_off + 8].try_into().ok()?);
    let width = ((w_fixed as f64) / 65536.0).round() as u32;
    let height = ((h_fixed as f64) / 65536.0).round() as u32;
    Some((width, height, rotated))
}

fn parse_mp4_mdia_video(file: &mut File, start: u64, end: u64) -> (bool, Option<(u32, u32)>) {
    let mut is_video = false;
    let mut stsd_dims = None;
    let mut pos = start;
    for _ in 0..MAX_CONTAINER_BOXES {
        let Some((kind, body, next)) = read_mp4_box_header(file, pos, end) else {
            break;
        };
        if &kind == b"hdlr" && next.saturating_sub(body) >= 12 {
            let mut buf = [0u8; 12];
            if read_exact_at(file, body, &mut buf).is_some() && &buf[8..12] == b"vide" {
                is_video = true;
            }
        } else if &kind == b"minf" {
            let mut mpos = body;
            for _ in 0..MAX_CONTAINER_BOXES {
                let Some((mk, mb, mn)) = read_mp4_box_header(file, mpos, next) else {
                    break;
                };
                if &mk == b"stbl" {
                    let mut spos = mb;
                    for _ in 0..MAX_CONTAINER_BOXES {
                        let Some((sk, sb, sn)) = read_mp4_box_header(file, spos, mn) else {
                            break;
                        };
                        if &sk == b"stsd" && sn.saturating_sub(sb) >= 44 {
                            let mut buf = [0u8; 44];
                            if read_exact_at(file, sb, &mut buf).is_some() {
                                let w = u16::from_be_bytes([buf[40], buf[41]]) as u32;
                                let h = u16::from_be_bytes([buf[42], buf[43]]) as u32;
                                stsd_dims = valid_video_dimensions(w, h);
                            }
                            break;
                        }
                        spos = sn;
                    }
                    break;
                }
                mpos = mn;
            }
        }
        pos = next;
    }
    (is_video, stsd_dims)
}

fn probe_mp4_metadata(file: &mut File, size: u64) -> Option<VideoMetadata> {
    let mut pos = 0u64;
    let mut moov_range = None;
    for _ in 0..MAX_CONTAINER_BOXES {
        let Some((kind, body, next)) = read_mp4_box_header(file, pos, size) else {
            break;
        };
        if &kind == b"moov" {
            moov_range = Some((body, next));
            break;
        }
        pos = next;
    }
    let (moov_start, moov_end) = moov_range?;
    let mut duration = None;
    let mut dims = None;
    let mut cur = moov_start;
    for _ in 0..MAX_CONTAINER_BOXES {
        let Some((kind, body, next)) = read_mp4_box_header(file, cur, moov_end) else {
            break;
        };
        if &kind == b"mvhd" && duration.is_none() {
            duration = parse_mp4_mvhd_duration(file, body, next);
        } else if &kind == b"trak" && dims.is_none() {
            let mut tkhd = None;
            let mut is_video = false;
            let mut stsd_dims = None;
            let mut tpos = body;
            for _ in 0..MAX_CONTAINER_BOXES {
                let Some((tk, tb, tn)) = read_mp4_box_header(file, tpos, next) else {
                    break;
                };
                if &tk == b"tkhd" {
                    tkhd = parse_mp4_tkhd(file, tb, tn);
                } else if &tk == b"mdia" {
                    let (video_track, sample_dims) = parse_mp4_mdia_video(file, tb, tn);
                    is_video = video_track;
                    stsd_dims = sample_dims;
                }
                tpos = tn;
            }
            if is_video {
                let rotated = tkhd.map(|(_, _, r)| r).unwrap_or(false);
                let raw = tkhd
                    .and_then(|(w, h, _)| valid_video_dimensions(w, h))
                    .or(stsd_dims);
                if let Some((w, h)) = raw {
                    dims = Some(if rotated { (h, w) } else { (w, h) });
                }
            }
        }
        cur = next;
    }
    let (width, height) = dims?;
    Some(VideoMetadata {
        width,
        height,
        duration,
    })
}

fn read_ebml_vint(bytes: &[u8], pos: usize, keep_marker: bool) -> Option<(u64, usize)> {
    let first = *bytes.get(pos)?;
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 8 || pos + len > bytes.len() {
        return None;
    }
    let mut val = if keep_marker {
        first as u64
    } else {
        (first & ((1u8 << (8 - len)) - 1)) as u64
    };
    for &byte in &bytes[pos + 1..pos + len] {
        val = (val << 8) | byte as u64;
    }
    Some((val, pos + len))
}

fn ebml_uint(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() || bytes.len() > 8 {
        return None;
    }
    let mut value = 0u64;
    for &b in bytes {
        value = (value << 8) | b as u64;
    }
    Some(value)
}

fn probe_webm_metadata(file: &mut File, size: u64) -> Option<VideoMetadata> {
    // WebM 的 Info 与 Tracks 通常位于文件头部 256 KiB 内，只读前段即可解析尺寸与时长。
    let cap = size.min(256 * 1024) as usize;
    let mut buf = vec![0u8; cap];
    read_exact_at(file, 0, &mut buf)?;
    let mut pos = 0usize;
    let mut seg_start = None;
    let mut seg_end = buf.len();
    for _ in 0..16 {
        let (id, after_id) = read_ebml_vint(&buf, pos, true)?;
        let (sz, body) = read_ebml_vint(&buf, after_id, false)?;
        let end = body
            .saturating_add(sz.min(buf.len() as u64) as usize)
            .min(buf.len());
        if id == 0x1853_8067 {
            seg_start = Some(body);
            seg_end = end;
            break;
        }
        if end <= pos {
            break;
        }
        pos = end;
    }
    let mut cur = seg_start?;
    let mut timestamp_scale = 1_000_000u64;
    let mut scale_truncated = false;
    let mut raw_duration = None;
    let mut dims = None;
    for _ in 0..MAX_CONTAINER_BOXES {
        if cur >= seg_end {
            break;
        }
        let Some((id, after_id)) = read_ebml_vint(&buf, cur, true) else {
            break;
        };
        let Some((sz, body)) = read_ebml_vint(&buf, after_id, false) else {
            break;
        };
        let end = body
            .saturating_add(sz.min(seg_end as u64) as usize)
            .min(seg_end);
        if id == 0x1549_A966 {
            let mut p = body;
            while p < end {
                let Some((cid, a)) = read_ebml_vint(&buf, p, true) else {
                    break;
                };
                let Some((csz, cb)) = read_ebml_vint(&buf, a, false) else {
                    if cid == 0x002A_D7B1 {
                        scale_truncated = true;
                    }
                    break;
                };
                if cb > end {
                    if cid == 0x002A_D7B1 {
                        scale_truncated = true;
                    }
                    break;
                }
                let ce = cb.saturating_add(csz.min(end as u64) as usize).min(end);
                // 仅在 256 KiB 采样窗内完整包含叶子字段时才解码，防止跨界截短把 8 字节 f64 误当 4 字节 f32 或误解时间刻度。
                if (ce - cb) as u64 == csz {
                    if cid == 0x002A_D7B1 {
                        if let Some(scale) = ebml_uint(&buf[cb..ce])
                            && scale > 0
                        {
                            timestamp_scale = scale;
                        } else {
                            scale_truncated = true;
                        }
                    } else if cid == 0x4489 {
                        raw_duration = match ce - cb {
                            4 => buf[cb..ce]
                                .try_into()
                                .ok()
                                .map(|b| f32::from_be_bytes(b) as f64),
                            8 => buf[cb..ce].try_into().ok().map(f64::from_be_bytes),
                            _ => None,
                        };
                    }
                } else if cid == 0x002A_D7B1 {
                    scale_truncated = true;
                }
                if ce <= p {
                    break;
                }
                p = ce;
            }
        } else if id == 0x1654_AE6B && dims.is_none() {
            let mut p = body;
            while p < end && dims.is_none() {
                let Some((tid, ta)) = read_ebml_vint(&buf, p, true) else {
                    break;
                };
                let Some((tsz, tb)) = read_ebml_vint(&buf, ta, false) else {
                    break;
                };
                let te = tb.saturating_add(tsz.min(end as u64) as usize).min(end);
                if tid == 0xAE {
                    let mut e = tb;
                    while e < te && dims.is_none() {
                        let Some((eid, ea)) = read_ebml_vint(&buf, e, true) else {
                            break;
                        };
                        let Some((esz, eb)) = read_ebml_vint(&buf, ea, false) else {
                            break;
                        };
                        let ee = eb.saturating_add(esz.min(te as u64) as usize).min(te);
                        if eid == 0xE0 {
                            let (mut pw, mut ph, mut dw, mut dh, mut unit) =
                                (None::<u32>, None::<u32>, None::<u32>, None::<u32>, 0u64);
                            let mut unit_truncated = false;
                            let mut v = eb;
                            while v < ee {
                                let Some((vid, va)) = read_ebml_vint(&buf, v, true) else {
                                    break;
                                };
                                let Some((vsz, vb)) = read_ebml_vint(&buf, va, false) else {
                                    if vid == 0x54B2 {
                                        unit_truncated = true;
                                    }
                                    break;
                                };
                                if vb > ee {
                                    if vid == 0x54B2 {
                                        unit_truncated = true;
                                    }
                                    break;
                                }
                                let ve = vb.saturating_add(vsz.min(ee as u64) as usize).min(ee);
                                // 显式校验叶子字段未被 256 KiB 边界截短；宽高改用 u32::try_from 防止 64 位整数静默截断为合法小尺寸。
                                if (ve - vb) as u64 == vsz {
                                    match vid {
                                        0xB0 => {
                                            pw = ebml_uint(&buf[vb..ve])
                                                .and_then(|val| u32::try_from(val).ok());
                                        }
                                        0xBA => {
                                            ph = ebml_uint(&buf[vb..ve])
                                                .and_then(|val| u32::try_from(val).ok());
                                        }
                                        0x54B0 => {
                                            dw = ebml_uint(&buf[vb..ve])
                                                .and_then(|val| u32::try_from(val).ok());
                                        }
                                        0x54BA => {
                                            dh = ebml_uint(&buf[vb..ve])
                                                .and_then(|val| u32::try_from(val).ok());
                                        }
                                        0x54B2 => {
                                            if let Some(val) = ebml_uint(&buf[vb..ve]) {
                                                unit = val;
                                            } else {
                                                unit_truncated = true;
                                            }
                                        }
                                        _ => {}
                                    }
                                } else if vid == 0x54B2 {
                                    unit_truncated = true;
                                }
                                if ve <= v {
                                    break;
                                }
                                v = ve;
                            }
                            dims = (!unit_truncated && unit == 0)
                                .then(|| dw.zip(dh).and_then(|(w, h)| valid_video_dimensions(w, h)))
                                .flatten()
                                .or_else(|| {
                                    pw.zip(ph).and_then(|(w, h)| valid_video_dimensions(w, h))
                                });
                        }
                        if ee <= e {
                            break;
                        }
                        e = ee;
                    }
                }
                if te <= p {
                    break;
                }
                p = te;
            }
        } else if id == 0x1F43_B675 && dims.is_some() {
            break;
        }
        if end <= cur {
            break;
        }
        cur = end;
    }
    let (width, height) = dims?;
    let duration = (!scale_truncated)
        .then_some(raw_duration)
        .flatten()
        .map(|d| d * (timestamp_scale as f64) / 1_000_000_000.0)
        .filter(|d| d.is_finite() && *d > 0.0);
    Some(VideoMetadata {
        width,
        height,
        duration,
    })
}

// 仅按容器盒偏移跳转读取视频真实尺寸（含手机竖屏旋转矩阵）与时长，不读取整段视频正文。
pub(super) fn probe_video_metadata(
    file: &mut File,
    size: u64,
    mime: &str,
) -> Option<VideoMetadata> {
    match mime {
        "video/mp4" | "video/quicktime" => probe_mp4_metadata(file, size),
        "video/webm" => probe_webm_metadata(file, size),
        _ => None,
    }
}

pub(super) fn extension(ext: &str) -> bool {
    matches!(
        ext,
        "mp4"
            | "m4v"
            | "mov"
            | "webm"
            | "ogv"
            | "ogg"
            | "oga"
            | "opus"
            | "mp3"
            | "m4a"
            | "aac"
            | "wav"
            | "flac"
            | "mkv"
            | "avi"
            | "wmv"
    )
}
pub(super) fn mime(ext: &str, b: &[u8]) -> Option<&'static str> {
    match ext {
        "mp4" | "m4v" if b.get(4..8) == Some(b"ftyp") => Some("video/mp4"),
        "mov" if b.get(4..8) == Some(b"ftyp") => Some("video/quicktime"),
        "m4a" if b.get(4..8) == Some(b"ftyp") => Some("audio/mp4"),
        "webm" if b.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) => Some("video/webm"),
        "ogv" if b.starts_with(b"OggS") => Some("video/ogg"),
        "ogg" | "oga" | "opus" if b.starts_with(b"OggS") => Some("audio/ogg"),
        "mp3"
            if b.starts_with(b"ID3")
                || b.len() >= 4 && b[0] == 0xff && b[1] & 0xe0 == 0xe0 && b[1] & 6 != 0 =>
        {
            Some("audio/mpeg")
        }
        "aac" if b.len() >= 4 && b[0] == 0xff && b[1] & 0xf6 == 0xf0 => Some("audio/aac"),
        "wav" if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WAVE") => Some("audio/wav"),
        "flac" if b.starts_with(b"fLaC") => Some("audio/flac"),
        _ => None,
    }
}

#[derive(Clone, PartialEq)]
struct Lease {
    owner: String,
    desktop: bool,
    identity: Value,
    root: PathBuf,
    path: String,
    version: String,
    mime: String,
}
#[derive(Default)]
struct Entries {
    items: VecDeque<(String, Lease)>,
    slots: HashMap<String, std::sync::Weak<Semaphore>>,
}
#[derive(Default)]
pub(crate) struct Registry(Mutex<Entries>);
fn owner(a: &HarnessAuthorization) -> String {
    crate::hash(&format!(
        "{}:{}:{}",
        a.device.id, a.device.key_id, a.device.token_hash
    ))
}
pub(super) fn register(
    state: &WebState,
    auth: &HarnessAuthorization,
    base: &Value,
    scope: (PathBuf, String),
    value: &Value,
) -> Result<String, ApiError> {
    // 剥离 pathBase 后经 workspace_identity 核验身份键白名单，再将其回填到 lease.identity，
    // 确保子目录会话带 pathBase="cwd" 预览图片/视频时不会触发 400，且后续 /media 与 /poster 回查不返 409。
    let mut cleaned = base.clone();
    if let Some(obj) = cleaned.as_object_mut() {
        obj.remove("pathBase");
    }
    let mut identity = crate::workspace_identity(&cleaned)?;
    identity["path"] = base["path"].clone();
    if let Some(path_base) = base.get("pathBase") {
        identity["pathBase"] = path_base.clone();
    }
    let key = Lease {
        owner: owner(auth),
        desktop: state.desktop,
        identity,
        root: scope.0,
        path: scope.1,
        version: value["fileVersion"].as_str().unwrap_or_default().into(),
        mime: value["mime"].as_str().unwrap_or_default().into(),
    };
    let mut reg = state
        .controller
        .workspace
        .workspace_previews
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(pos) = reg.items.iter().position(|(_, item)| item == &key) {
        let (id, entry) = reg.items.remove(pos).unwrap();
        reg.items.push_back((id.clone(), entry));
        return Ok(id);
    }
    if reg
        .items
        .iter()
        .filter(|(_, e)| e.owner == key.owner)
        .count()
        >= 64
        && let Some(i) = reg.items.iter().position(|(_, e)| e.owner == key.owner)
    {
        reg.items.remove(i);
    }
    if reg.items.len() >= 512 {
        reg.items.pop_front();
    }
    let id = crate::random_token();
    reg.items.push_back((id.clone(), key));
    Ok(id)
}
fn lookup(state: &WebState, auth: &HarnessAuthorization, id: &str) -> Result<Lease, ApiError> {
    let key = owner(auth);
    state
        .controller
        .workspace
        .workspace_previews
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .items
        .iter()
        .find(|(i, v)| i == id && v.owner == key && v.desktop == state.desktop)
        .map(|(_, l)| l.clone())
        .ok_or_else(|| ApiError::new(404, "文件预览已失效，请重新打开"))
}
fn slot(state: &WebState, lease: &Lease) -> Result<Option<OwnedSemaphorePermit>, ApiError> {
    if state.desktop {
        return Ok(None);
    }
    let mut reg = state
        .controller
        .workspace
        .workspace_previews
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    reg.slots.retain(|_, s| s.strong_count() > 0);
    let cell = reg.slots.entry(lease.owner.clone()).or_default();
    let sem = cell.upgrade().unwrap_or_else(|| {
        let s = Arc::new(Semaphore::new(2));
        *cell = Arc::downgrade(&s);
        s
    });
    sem.try_acquire_owned()
        .map(Some)
        .map_err(|_| ApiError::new(429, "当前设备已有两个媒体请求，请先暂停其他播放"))
}

async fn stream_authorized(a: &HarnessAuthorization, last: &mut Instant) -> bool {
    use std::sync::atomic::Ordering;
    let c = &a.controller;
    if c.tunnel.closing.load(Ordering::Acquire) {
        return false;
    }
    if a.device.key_id == crate::desktop::DEVICE_KEY_ID {
        return a.check().await.is_ok();
    }
    if !c.tunnel.running.load(Ordering::Acquire)
        || !c
            .auth
            .access_policy
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .enabled
    {
        return false;
    }
    {
        let auth = c.auth.state.lock().await;
        if !auth.devices.iter().any(|d| {
            d.id == a.device.id
                && d.key_id == a.device.key_id
                && d.token_hash == a.device.token_hash
                && d.expires_at_ms > crate::now_ms()
        }) || auth
            .access_key
            .as_ref()
            .is_none_or(|key| key.id != a.device.key_id)
        {
            return false;
        }
    }
    // 热路径每块查内存中的设备/服务状态，外部密钥存储最多每秒复核一次，避免整部视频反复占用配置磁盘和授权锁。
    if last.elapsed() >= Duration::from_secs(1) {
        *last = Instant::now();
        return a.check().await.is_ok();
    }
    true
}

// 仅暴露类型已核验的音视频/位图，资源标识不含凭据，不能代替当前设备和原项目授权。
pub(crate) async fn content(
    State(state): State<WebState>,
    AxumPath(id): AxumPath<String>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = crate::authorized(&state, &headers).await?;
    let auth = state.controller.authorization(device, None);
    let lease = lookup(&state, &auth, &id)?;
    let (root, path) =
        tokio::time::timeout(REQUEST_TIMEOUT, resolve(&state, &lease.identity, &auth))
            .await
            .map_err(|_| ApiError::new(504, "文件身份核对超时"))??;
    if root != lease.root || path != lease.path {
        return Err(changed());
    }
    let expected = lease.version.clone();
    let (file, size) = tokio::task::spawn_blocking(move || {
        let f = open_local(&root, &path)?.ok_or_else(|| ApiError::new(404, "原文件不存在"))?;
        if version(&f)? != expected {
            return Err(changed());
        }
        let size = f.metadata().map_err(io_error)?.len();
        Ok::<_, ApiError>((f, size))
    })
    .await
    .map_err(|_| ApiError::new(503, "无法打开媒体"))??;
    let etag = format!("\"{}\"", lease.version);
    let mut bounds = None;
    if method != Method::HEAD
        && let Some(range) = headers.get(header::RANGE)
        && headers
            .get(header::IF_RANGE)
            .is_none_or(|v| v == etag.as_str())
    {
        // 开放式 Range（bytes=start-）按 4 MiB 封顶分片返回 206，遵循 RFC 9110：
        // 回环约 2~5 ms 传完即归还 HTTP/1.1 keep-alive 连接，暂停态占 0 连接且立即释放远程 2 路 Semaphore 许可。
        bounds = range.to_str().ok().and_then(|v| {
            crate::video::bounded_byte_range(v, size, crate::video::MAX_OPEN_RANGE_CHUNK_BYTES)
        });
        if bounds.is_none() {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{size}"))],
            )
                .into_response());
        }
    }
    let (start, len) = bounds.map_or((0, size), |(a, b)| (a, b - a + 1));
    auth.check().await.map_err(crate::authorization_error)?;
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        let permit = slot(&state, &lease)?;
        let original_stamp = stamp(&file.metadata().map_err(io_error)?);
        let mut file = tokio::fs::File::from_std(file);
        file.seek(SeekFrom::Start(start)).await.map_err(io_error)?;
        // 每块 64 KiB、两条远程响应；每批次复核授权，不让撤权/停服前已建立的长响应继续读盘。
        Body::from_stream(futures_util::stream::try_unfold(
            (file, len, auth, permit, Instant::now(), original_stamp),
            |(mut f, left, a, p, mut checked, expected)| async move {
                if left == 0 {
                    return Ok::<_, std::io::Error>(None);
                }
                let mut buf = vec![0; left.min(64 * 1024) as usize];
                f.read_exact(&mut buf).await?;
                if stamp(&f.metadata().await?) != expected {
                    return Err(std::io::Error::other("源文件已变化"));
                }
                if !stream_authorized(&a, &mut checked).await {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "预览授权已失效",
                    ));
                }
                let next = left - buf.len() as u64;
                Ok(Some((buf, (f, next, a, p, checked, expected))))
            },
        ))
    };
    let mut res = Response::new(body);
    *res.status_mut() = if bounds.is_some() {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let h = res.headers_mut();
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&lease.mime).map_err(|_| changed())?,
    );
    h.insert(
        header::ETAG,
        HeaderValue::from_str(&etag).map_err(|_| changed())?,
    );
    h.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    if let Some((a, b)) = bounds {
        h.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes {a}-{b}/{size}")).map_err(|_| changed())?,
        );
    }
    Ok(res)
}

fn poster_no_content() -> Response {
    (
        StatusCode::NO_CONTENT,
        [
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::HeaderName::from_static("cross-origin-resource-policy"),
                HeaderValue::from_static("same-origin"),
            ),
        ],
    )
        .into_response()
}

// 工作区视频封面复用同一设备/路径/文件版本租约与鉴权校验；系统无法提取缩略图、非本机固定磁盘或超时时返回 204，让前端降级读取视频首帧，不返回固定 16:9 占位图。
pub(crate) async fn poster(
    State(state): State<WebState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = crate::authorized(&state, &headers).await?;
    let auth = state.controller.authorization(device, None);
    let lease = lookup(&state, &auth, &id)?;
    if !lease.mime.starts_with("video/") {
        return Err(ApiError::new(404, "仅视频文件支持封面预览"));
    }
    let (root, path) =
        tokio::time::timeout(REQUEST_TIMEOUT, resolve(&state, &lease.identity, &auth))
            .await
            .map_err(|_| ApiError::new(504, "文件身份核对超时"))??;
    if root != lease.root || path != lease.path {
        return Err(changed());
    }
    let expected = lease.version.clone();
    let verify_root = root.clone();
    let verify_path = path.clone();
    let canonical = tokio::task::spawn_blocking(move || {
        let f = open_local(&root, &path)?.ok_or_else(|| ApiError::new(404, "原文件不存在"))?;
        if version(&f)? != expected {
            return Err(changed());
        }
        let target = safe_local_path(&root, &path)?;
        let canonical_root = std::fs::canonicalize(&root).map_err(io_error)?;
        let canonical = std::fs::canonicalize(&target).map_err(io_error)?;
        // 允许指向本机或同 WSL 且非 .git 的真实目标；非固定本机磁盘（如 WSL/可移动盘）返回 None 降级 204 由前端解码首帧。
        if !canonical_target_allowed(&canonical_root, &canonical) {
            return Err(ApiError::new(403, "视频封面不在当前允许的本地目录内"));
        }
        if !crate::canonical_path_is_local(&canonical) {
            return Ok(None);
        }
        Ok::<_, ApiError>(Some(canonical))
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取视频封面"))??;
    let Some(canonical) = canonical else {
        auth.check().await.map_err(crate::authorization_error)?;
        return Ok(poster_no_content());
    };
    let key: [u8; 32] =
        Sha256::digest(format!("workspace-video-poster:{}", lease.version).as_bytes()).into();
    let permit = match tokio::time::timeout(
        POSTER_SLOT_TIMEOUT,
        state
            .controller
            .workspace
            .image_preview_slots
            .clone()
            .acquire_owned(),
    )
    .await
    {
        Ok(Ok(permit)) => permit,
        Ok(Err(_)) => return Err(ApiError::new(503, "视频封面暂不可用")),
        Err(_) => {
            auth.check().await.map_err(crate::authorization_error)?;
            return Ok(poster_no_content());
        }
    };
    let controller = state.controller.clone();
    let expected_after = lease.version.clone();
    let image = match tokio::time::timeout(
        POSTER_EXTRACT_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            if let Some(Some(cached)) = controller
                .workspace
                .image_previews
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&key)
            {
                return Ok::<_, ApiError>(Some(cached));
            }
            let generated = crate::video::local_thumbnail_sized(&canonical, 720);
            let f = open_local(&verify_root, &verify_path)?
                .ok_or_else(|| ApiError::new(404, "原文件不存在"))?;
            if version(&f)? != expected_after {
                return Err(changed());
            }
            // 仅缓存成功提取的封面，瞬时提取失败返回 None 时不写入长期缓存，以便后续重试恢复。
            if let Some(ref preview) = generated {
                controller
                    .workspace
                    .image_previews
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(key, Some(preview.clone()));
            }
            Ok::<_, ApiError>(generated)
        }),
    )
    .await
    {
        Ok(joined) => joined.map_err(|_| ApiError::new(503, "无法生成视频封面"))??,
        Err(_) => {
            auth.check().await.map_err(crate::authorization_error)?;
            return Ok(poster_no_content());
        }
    };
    auth.check().await.map_err(crate::authorization_error)?;
    let Some(image) = image else {
        return Ok(poster_no_content());
    };
    let etag = crate::strong_etag(&image.bytes);
    if crate::if_none_match_matches(&headers, &etag) {
        return Ok((
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, etag),
                (
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("private, no-store"),
                ),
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
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (
                header::HeaderName::from_static("cross-origin-resource-policy"),
                HeaderValue::from_static("same-origin"),
            ),
        ],
        image.bytes,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + body.len());
        out.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    fn make_mp4(
        width: u32,
        height: u32,
        rotated_90: bool,
        duration_secs: u32,
        moov_at_end: bool,
    ) -> Vec<u8> {
        let ftyp = mp4_box(b"ftyp", b"isom\0\0\x02\0isommp41");
        let mdat = mp4_box(b"mdat", &vec![0u8; 4096]);
        let mut mvhd_body = vec![0u8; 96];
        mvhd_body[12..16].copy_from_slice(&1000u32.to_be_bytes());
        mvhd_body[16..20].copy_from_slice(&(duration_secs * 1000).to_be_bytes());
        let mvhd = mp4_box(b"mvhd", &mvhd_body);

        let mut tkhd_body = vec![0u8; 84];
        let matrix: [i32; 9] = if rotated_90 {
            [0, 65536, 0, -65536, 0, 0, 0, 0, 1073741824]
        } else {
            [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824]
        };
        for (i, v) in matrix.iter().enumerate() {
            let off = 40 + i * 4;
            tkhd_body[off..off + 4].copy_from_slice(&v.to_be_bytes());
        }
        tkhd_body[76..80].copy_from_slice(&(width << 16).to_be_bytes());
        tkhd_body[80..84].copy_from_slice(&(height << 16).to_be_bytes());
        let tkhd = mp4_box(b"tkhd", &tkhd_body);

        let mut hdlr_body = vec![0u8; 24];
        hdlr_body[8..12].copy_from_slice(b"vide");
        let mdia = mp4_box(b"mdia", &mp4_box(b"hdlr", &hdlr_body));
        let mut trak_body = Vec::new();
        trak_body.extend_from_slice(&tkhd);
        trak_body.extend_from_slice(&mdia);
        let trak = mp4_box(b"trak", &trak_body);

        let mut moov_body = Vec::new();
        moov_body.extend_from_slice(&mvhd);
        moov_body.extend_from_slice(&trak);
        let moov = mp4_box(b"moov", &moov_body);

        let mut out = Vec::new();
        out.extend_from_slice(&ftyp);
        if moov_at_end {
            out.extend_from_slice(&mdat);
            out.extend_from_slice(&moov);
        } else {
            out.extend_from_slice(&moov);
            out.extend_from_slice(&mdat);
        }
        out
    }

    fn ebml_vint_size(n: usize) -> Vec<u8> {
        if n < 127 {
            vec![0x80 | (n as u8)]
        } else {
            assert!(n < (1 << 28) - 1);
            vec![
                0x10 | ((n >> 24) as u8),
                ((n >> 16) & 0xFF) as u8,
                ((n >> 8) & 0xFF) as u8,
                (n & 0xFF) as u8,
            ]
        }
    }

    fn ebml_elem(id: &[u8], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(id);
        out.extend_from_slice(&ebml_vint_size(body.len()));
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn probes_mp4_portrait_rotation_and_trailing_moov() {
        let dir = std::env::temp_dir().join(format!("elves-video-meta-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("portrait-rotated.mp4");
        let bytes = make_mp4(1920, 1080, true, 28, true);
        let mut f = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        f.write_all(&bytes).unwrap();
        let meta = probe_video_metadata(&mut f, bytes.len() as u64, "video/mp4").unwrap();
        assert_eq!(
            meta.width, 1080,
            "90° 旋转的 1920×1080 手机视频应解析为 1080×1920 竖屏"
        );
        assert_eq!(meta.height, 1920);
        assert_eq!(meta.duration, Some(28.0));
        drop(f);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn probes_webm_dimensions_and_duration() {
        let dir = std::env::temp_dir().join(format!("elves-webm-meta-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("portrait.webm");
        let ebml = ebml_elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        let mut info_body = Vec::new();
        info_body.extend_from_slice(&ebml_elem(&[0x2A, 0xD7, 0xB1], &1_000_000u32.to_be_bytes()));
        info_body.extend_from_slice(&ebml_elem(&[0x44, 0x89], &4500.0f32.to_be_bytes()));
        let info = ebml_elem(&[0x15, 0x49, 0xA9, 0x66], &info_body);

        let mut video_body = Vec::new();
        video_body.extend_from_slice(&ebml_elem(&[0xB0], &720u16.to_be_bytes()));
        video_body.extend_from_slice(&ebml_elem(&[0xBA], &1280u16.to_be_bytes()));
        let tracks = ebml_elem(
            &[0x16, 0x54, 0xAE, 0x6B],
            &ebml_elem(&[0xAE], &ebml_elem(&[0xE0], &video_body)),
        );
        let mut seg_body = Vec::new();
        seg_body.extend_from_slice(&info);
        seg_body.extend_from_slice(&tracks);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&ebml);
        bytes.extend_from_slice(&ebml_elem(&[0x18, 0x53, 0x80, 0x67], &seg_body));

        let mut f = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        f.write_all(&bytes).unwrap();
        let meta = probe_video_metadata(&mut f, bytes.len() as u64, "video/webm").unwrap();
        assert_eq!(meta.width, 720);
        assert_eq!(meta.height, 1280);
        assert!((meta.duration.unwrap() - 4.5).abs() < 1e-4);
        drop(f);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignores_webm_leaf_values_truncated_across_256kib_boundary() {
        let dir = std::env::temp_dir().join(format!("elves-webm-trunc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ebml = ebml_elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);

        // 1) 8 字节 f64 Duration 恰好跨 256 KiB 边界，仅有前 4 字节落入采样窗时不得误按 f32 解码。
        let mut video_body = Vec::new();
        video_body.extend_from_slice(&ebml_elem(&[0xB0], &720u16.to_be_bytes()));
        video_body.extend_from_slice(&ebml_elem(&[0xBA], &1280u16.to_be_bytes()));
        let tracks = ebml_elem(
            &[0x16, 0x54, 0xAE, 0x6B],
            &ebml_elem(&[0xAE], &ebml_elem(&[0xE0], &video_body)),
        );
        let mut info_body = Vec::new();
        info_body.extend_from_slice(&ebml_elem(&[0x2A, 0xD7, 0xB1], &1_000_000u32.to_be_bytes()));
        info_body.extend_from_slice(&ebml_elem(&[0x44, 0x89], &12_345.0f64.to_be_bytes()));
        let info = ebml_elem(&[0x15, 0x49, 0xA9, 0x66], &info_body);
        // EBML(5B) + Segment 头(8B) + Tracks + Void(5B + pad) + Info 前 20B 恰好抵达 256 KiB，Duration 剩余 4B 越界。
        let pad_len = (256 * 1024 - 20) - ebml.len() - 8 - tracks.len() - 5;
        let void_pad = ebml_elem(&[0xEC], &vec![0u8; pad_len]);
        let mut seg_body = Vec::new();
        seg_body.extend_from_slice(&tracks);
        seg_body.extend_from_slice(&void_pad);
        seg_body.extend_from_slice(&info);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&ebml);
        bytes.extend_from_slice(&ebml_elem(&[0x18, 0x53, 0x80, 0x67], &seg_body));
        assert_eq!(bytes.len(), 256 * 1024 + 4);

        let path_dur = dir.join("duration-truncated.webm");
        let mut f = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path_dur)
            .unwrap();
        f.write_all(&bytes).unwrap();
        let meta = probe_video_metadata(&mut f, bytes.len() as u64, "video/webm").unwrap();
        assert_eq!(meta.width, 720);
        assert_eq!(meta.height, 1280);
        assert_eq!(
            meta.duration, None,
            "跨 256 KiB 截短的 8 字节 Duration 必须跳过，不能按 4 字节 f32 误解"
        );
        drop(f);

        // 2) 2 字节 PixelHeight 跨 256 KiB 边界仅剩 1 字节时必须跳过，不能误解码成极小高度。
        let mut dim_video_body = Vec::new();
        dim_video_body.extend_from_slice(&ebml_elem(&[0xB0], &1080u16.to_be_bytes()));
        dim_video_body.extend_from_slice(&ebml_elem(&[0xBA], &1920u16.to_be_bytes()));
        let trunc_tracks = ebml_elem(
            &[0x16, 0x54, 0xAE, 0x6B],
            &ebml_elem(&[0xAE], &ebml_elem(&[0xE0], &dim_video_body)),
        );
        let dim_pad_len = (256 * 1024 - (trunc_tracks.len() - 1)) - ebml.len() - 8 - 5;
        let dim_void = ebml_elem(&[0xEC], &vec![0u8; dim_pad_len]);
        let mut dim_seg_body = Vec::new();
        dim_seg_body.extend_from_slice(&dim_void);
        dim_seg_body.extend_from_slice(&trunc_tracks);
        let mut dim_bytes = Vec::new();
        dim_bytes.extend_from_slice(&ebml);
        dim_bytes.extend_from_slice(&ebml_elem(&[0x18, 0x53, 0x80, 0x67], &dim_seg_body));
        assert_eq!(dim_bytes.len(), 256 * 1024 + 1);

        let path_dim = dir.join("height-truncated.webm");
        let mut f2 = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path_dim)
            .unwrap();
        f2.write_all(&dim_bytes).unwrap();
        assert_eq!(
            probe_video_metadata(&mut f2, dim_bytes.len() as u64, "video/webm"),
            None,
            "跨 256 KiB 截短的 PixelHeight 必须视为无效，不能被误读为高位单字节"
        );
        drop(f2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_webm_u64_dimensions_overflowing_u32() {
        let dir = std::env::temp_dir().join(format!("elves-webm-u64-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ebml = ebml_elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);

        // 1) PixelWidth 超出 u32::MAX（低 32 位为合法 720）时，不得静默截断为 720。
        let overflow_width: u64 = (1u64 << 32) | 720;
        let mut bad_video = Vec::new();
        bad_video.extend_from_slice(&ebml_elem(&[0xB0], &overflow_width.to_be_bytes()));
        bad_video.extend_from_slice(&ebml_elem(&[0xBA], &1280u16.to_be_bytes()));
        let bad_tracks = ebml_elem(
            &[0x16, 0x54, 0xAE, 0x6B],
            &ebml_elem(&[0xAE], &ebml_elem(&[0xE0], &bad_video)),
        );
        let mut bad_bytes = Vec::new();
        bad_bytes.extend_from_slice(&ebml);
        bad_bytes.extend_from_slice(&ebml_elem(&[0x18, 0x53, 0x80, 0x67], &bad_tracks));

        let path_bad = dir.join("overflow-pixel-width.webm");
        let mut f1 = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path_bad)
            .unwrap();
        f1.write_all(&bad_bytes).unwrap();
        assert_eq!(
            probe_video_metadata(&mut f1, bad_bytes.len() as u64, "video/webm"),
            None,
            "超过 u32::MAX 的 PixelWidth 必须视为无效，不得静默截断"
        );
        drop(f1);

        // 2) DisplayWidth 溢出 u32 时视为无效，安全回退到合法的 PixelWidth × PixelHeight。
        let overflow_display: u64 = (1u64 << 32) | 1920;
        let mut fallback_video = Vec::new();
        fallback_video.extend_from_slice(&ebml_elem(&[0xB0], &720u16.to_be_bytes()));
        fallback_video.extend_from_slice(&ebml_elem(&[0xBA], &1280u16.to_be_bytes()));
        fallback_video
            .extend_from_slice(&ebml_elem(&[0x54, 0xB0], &overflow_display.to_be_bytes()));
        fallback_video.extend_from_slice(&ebml_elem(&[0x54, 0xBA], &1080u16.to_be_bytes()));
        let fallback_tracks = ebml_elem(
            &[0x16, 0x54, 0xAE, 0x6B],
            &ebml_elem(&[0xAE], &ebml_elem(&[0xE0], &fallback_video)),
        );
        let mut fallback_bytes = Vec::new();
        fallback_bytes.extend_from_slice(&ebml);
        fallback_bytes.extend_from_slice(&ebml_elem(&[0x18, 0x53, 0x80, 0x67], &fallback_tracks));

        let path_fb = dir.join("overflow-display-fallback.webm");
        let mut f2 = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path_fb)
            .unwrap();
        f2.write_all(&fallback_bytes).unwrap();
        let meta =
            probe_video_metadata(&mut f2, fallback_bytes.len() as u64, "video/webm").unwrap();
        assert_eq!(meta.width, 720);
        assert_eq!(meta.height, 1280);
        drop(f2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignores_webm_duration_when_timestamp_scale_truncated_or_malformed() {
        let dir =
            std::env::temp_dir().join(format!("elves-webm-scale-trunc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ebml = ebml_elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);

        let mut video_body = Vec::new();
        video_body.extend_from_slice(&ebml_elem(&[0xB0], &720u16.to_be_bytes()));
        video_body.extend_from_slice(&ebml_elem(&[0xBA], &1280u16.to_be_bytes()));
        let tracks = ebml_elem(
            &[0x16, 0x54, 0xAE, 0x6B],
            &ebml_elem(&[0xAE], &ebml_elem(&[0xE0], &video_body)),
        );

        // 1) Duration 完整在 256 KiB 内，但随后的非默认 TimestampScale 跨 256 KiB 边界截短（后 2 字节越界）；
        // 不得沿用默认 1_000_000 误算时长，duration 必须置为 None。
        let mut info_body = Vec::new();
        info_body.extend_from_slice(&ebml_elem(&[0x44, 0x89], &4500.0f32.to_be_bytes()));
        info_body.extend_from_slice(&ebml_elem(&[0x2A, 0xD7, 0xB1], &2_000_000u32.to_be_bytes()));
        let info = ebml_elem(&[0x15, 0x49, 0xA9, 0x66], &info_body);
        let pad_len = (256 * 1024 - (info.len() - 2)) - ebml.len() - 8 - tracks.len() - 5;
        let void_pad = ebml_elem(&[0xEC], &vec![0u8; pad_len]);
        let mut seg_body = Vec::new();
        seg_body.extend_from_slice(&tracks);
        seg_body.extend_from_slice(&void_pad);
        seg_body.extend_from_slice(&info);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&ebml);
        bytes.extend_from_slice(&ebml_elem(&[0x18, 0x53, 0x80, 0x67], &seg_body));
        assert_eq!(bytes.len(), 256 * 1024 + 2);

        let path_trunc = dir.join("timestamp-scale-truncated.webm");
        let mut f1 = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path_trunc)
            .unwrap();
        f1.write_all(&bytes).unwrap();
        let meta = probe_video_metadata(&mut f1, bytes.len() as u64, "video/webm").unwrap();
        assert_eq!(meta.width, 720);
        assert_eq!(meta.height, 1280);
        assert_eq!(
            meta.duration, None,
            "跨 256 KiB 截短的 TimestampScale 必须令 duration 置空，避免按默认刻度错算时长"
        );
        drop(f1);

        // 2) TimestampScale 超过 8 字节（畸形 9 字节）时 duration 置空；
        // DisplayUnit 超过 8 字节（畸形 9 字节）时放弃 DisplayWidth/Height，安全回退到 PixelWidth/Height。
        let mut malformed_info_body = Vec::new();
        malformed_info_body.extend_from_slice(&ebml_elem(
            &[0x2A, 0xD7, 0xB1],
            &[0, 0, 0, 0, 0, 0x0F, 0x42, 0x40, 0x01],
        ));
        malformed_info_body.extend_from_slice(&ebml_elem(&[0x44, 0x89], &4500.0f32.to_be_bytes()));
        let malformed_info = ebml_elem(&[0x15, 0x49, 0xA9, 0x66], &malformed_info_body);

        let mut malformed_video_body = Vec::new();
        malformed_video_body.extend_from_slice(&ebml_elem(&[0xB0], &720u16.to_be_bytes()));
        malformed_video_body.extend_from_slice(&ebml_elem(&[0xBA], &1280u16.to_be_bytes()));
        malformed_video_body.extend_from_slice(&ebml_elem(&[0x54, 0xB0], &1920u16.to_be_bytes()));
        malformed_video_body.extend_from_slice(&ebml_elem(&[0x54, 0xBA], &1080u16.to_be_bytes()));
        malformed_video_body.extend_from_slice(&ebml_elem(&[0x54, 0xB2], &[0u8; 9]));
        let malformed_tracks = ebml_elem(
            &[0x16, 0x54, 0xAE, 0x6B],
            &ebml_elem(&[0xAE], &ebml_elem(&[0xE0], &malformed_video_body)),
        );
        let mut malformed_seg = Vec::new();
        malformed_seg.extend_from_slice(&malformed_info);
        malformed_seg.extend_from_slice(&malformed_tracks);
        let mut malformed_bytes = Vec::new();
        malformed_bytes.extend_from_slice(&ebml);
        malformed_bytes.extend_from_slice(&ebml_elem(&[0x18, 0x53, 0x80, 0x67], &malformed_seg));

        let path_malformed = dir.join("timestamp-scale-malformed.webm");
        let mut f2 = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path_malformed)
            .unwrap();
        f2.write_all(&malformed_bytes).unwrap();
        let meta2 =
            probe_video_metadata(&mut f2, malformed_bytes.len() as u64, "video/webm").unwrap();
        assert_eq!(
            meta2.width, 720,
            "畸形超长 DisplayUnit 应放弃显示宽高并回退像素宽高"
        );
        assert_eq!(meta2.height, 1280);
        assert_eq!(
            meta2.duration, None,
            "超过 8 字节的畸形 TimestampScale 必须令 duration 置空"
        );
        drop(f2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
