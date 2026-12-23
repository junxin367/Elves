//! Antigravity ACP 原生多模态（音频 / 视频 / PDF）无感适配与容器预校验。
//!
//! 用户要求（2026-12-09）：采用无感使用策略——不做前端拦截或回退提示，
//! 后端依据 `agy acp` 实测硬约束自动路由：
//! - 能力满足（音频需 `promptCapabilities.audio`，视频/PDF 需 `promptCapabilities.embeddedContext`）、
//!   单文件 <= 20 MiB、同条消息内全部内联媒体（图片 + 音频 + 视频 + PDF）总原始字节 <= 30 MiB、
//!   且通过本地魔数/容器完整性预检的文件，走 ACP 原生 `audio` / `resource(blob)` 直传，
//!   同时从发往 `agy acp` 的文本块中省略其路径，避免模型重复 `read_file`；
//! - 其余任意不满足条件的文件（超限、损坏/截断、旧版未宣告能力、非媒体类型或文件夹）
//!   静默回退到现有本机暂存路径文本，由模型自行按需读取本地资源。

use std::path::Path;

use base64::Engine as _;
use serde_json::{Value, json};

/// `agy 1.5.27` 实测、并在 `agy.exe 1.6.2`（`server.inlineMedia` `0x1455a07c0` 两处 `cmp ..., 0x1400000`）复核维持的单媒体原始字节硬上限（20 MiB = `0x1400000`）。
pub(crate) const ANTIGRAVITY_MAX_MEDIA_BYTES: usize = 20 * 1024 * 1024;
/// `agy 1.5.27` 实测、并在 `agy.exe 1.6.2`（`server.promptToUserMessage` `0x14559d540` 三处 `cmp r12, 0x1e00000`）复核维持的单条 `session/prompt` 全部内联媒体总原始字节硬上限（30 MiB = `0x1e00000`，含图片+音频+视频+PDF）。
/// 注：`1.6.2` 将个人账号 Gemini 历史累计编码媒体窗口提至 64 MiB（仅需在 `acp.rs` 放宽 `MAX_FRAME_BYTES` 至 96 MiB），单轮发送上限未变。
pub(crate) const ANTIGRAVITY_MAX_TOTAL_MEDIA_BYTES: usize = 30 * 1024 * 1024;

/// Antigravity `initialize` 返回的 `agentCapabilities.promptCapabilities` 能力快照。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct PromptCapabilities {
    pub image: bool,
    pub audio: bool,
    pub embedded_context: bool,
}

impl PromptCapabilities {
    pub(crate) fn from_initialize(init: &Value) -> Self {
        let caps = &init["agentCapabilities"]["promptCapabilities"];
        Self {
            image: caps["image"] == true,
            audio: caps["audio"] == true,
            embedded_context: caps["embeddedContext"] == true,
        }
    }

    pub(crate) fn image_only(image: bool) -> Self {
        Self {
            image,
            audio: false,
            embedded_context: false,
        }
    }
}

/// ACP 多模态块封装方式（严格对齐 `agy 1.5.27` `server.promptToUserMessage` / `server.inlineMedia`）：
/// - 音频走标准 `{ "type": "audio", "mimeType", "data" }`；
/// - 视频与 PDF 必须走 `{ "type": "resource", "resource": { "uri", "mimeType", "blob" } }`（`agy` 不接受 `type: "video"`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AcpMediaTransport {
    Audio,
    EmbeddedResource,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct AcpMediaSpec {
    pub mime: &'static str,
    pub transport: AcpMediaTransport,
}

/// 根据文件扩展名识别可走 ACP 原生多模态直传的音频 / 视频 / PDF 类型。
/// 仅覆盖 `agy 1.5.27` 实测接受的音频/视频/PDF 媒体集合；图片仍由 `payload["images"]` 与 `image_adapter` 处理。
pub(crate) fn media_spec_for_file_name(name: &str) -> Option<AcpMediaSpec> {
    let ext = Path::new(name)
        .extension()
        .and_then(|s| s.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        // 音频（ACP `type: "audio"`）
        "mp3" => Some(AcpMediaSpec {
            mime: "audio/mpeg",
            transport: AcpMediaTransport::Audio,
        }),
        "wav" => Some(AcpMediaSpec {
            mime: "audio/wav",
            transport: AcpMediaTransport::Audio,
        }),
        "ogg" | "oga" => Some(AcpMediaSpec {
            mime: "audio/ogg",
            transport: AcpMediaTransport::Audio,
        }),
        "flac" => Some(AcpMediaSpec {
            mime: "audio/flac",
            transport: AcpMediaTransport::Audio,
        }),
        "aac" => Some(AcpMediaSpec {
            mime: "audio/aac",
            transport: AcpMediaTransport::Audio,
        }),
        "m4a" => Some(AcpMediaSpec {
            mime: "audio/mp4",
            transport: AcpMediaTransport::Audio,
        }),
        "opus" => Some(AcpMediaSpec {
            mime: "audio/opus",
            transport: AcpMediaTransport::Audio,
        }),
        "aiff" | "aif" => Some(AcpMediaSpec {
            mime: "audio/aiff",
            transport: AcpMediaTransport::Audio,
        }),
        "weba" => Some(AcpMediaSpec {
            mime: "audio/webm",
            transport: AcpMediaTransport::Audio,
        }),
        // 视频（ACP `type: "resource"` + `blob`）
        "mp4" | "m4v" => Some(AcpMediaSpec {
            mime: "video/mp4",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        "mov" => Some(AcpMediaSpec {
            mime: "video/quicktime",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        "webm" => Some(AcpMediaSpec {
            mime: "video/webm",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        "3gp" | "3gpp" => Some(AcpMediaSpec {
            mime: "video/3gpp",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        "ogv" => Some(AcpMediaSpec {
            mime: "video/ogg",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        "mpeg" | "mpg" => Some(AcpMediaSpec {
            mime: "video/mpeg",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        "avi" => Some(AcpMediaSpec {
            mime: "video/x-msvideo",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        "mkv" => Some(AcpMediaSpec {
            mime: "video/x-matroska",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        // PDF（ACP `type: "resource"` + `blob`）
        "pdf" => Some(AcpMediaSpec {
            mime: "application/pdf",
            transport: AcpMediaTransport::EmbeddedResource,
        }),
        _ => None,
    }
}

/// 按 MIME 判断是否属于 `agy 1.5.27` 接受的非图片多模态 MIME，并返回其 ACP 封装方式。
pub(crate) fn transport_for_non_image_mime(mime: &str) -> Option<AcpMediaTransport> {
    let lower = mime.trim().to_ascii_lowercase();
    if lower.starts_with("audio/") && lower.len() > "audio/".len() {
        Some(AcpMediaTransport::Audio)
    } else if (lower.starts_with("video/") && lower.len() > "video/".len())
        || lower == "application/pdf"
    {
        Some(AcpMediaTransport::EmbeddedResource)
    } else {
        None
    }
}

/// 判断 MIME 是否属于 `agy 1.5.27` `USER_INPUT.media` 可记录的合法多模态类型（含图片、音频、视频、PDF），大小写无关。
pub(crate) fn is_supported_acp_media_mime(mime: &str) -> bool {
    let lower = mime.trim().to_ascii_lowercase();
    (lower.starts_with("image/") && lower.len() > "image/".len())
        || (lower.starts_with("audio/") && lower.len() > "audio/".len())
        || (lower.starts_with("video/") && lower.len() > "video/".len())
        || lower == "application/pdf"
}

/// 判断当前实例能力是否允许发送指定封装方式的 ACP 多模态块。
pub(crate) fn capability_allows(caps: PromptCapabilities, transport: AcpMediaTransport) -> bool {
    match transport {
        AcpMediaTransport::Audio => caps.audio,
        AcpMediaTransport::EmbeddedResource => caps.embedded_context,
    }
}

/// 将本机、WSL 或 UNC 文件路径转为合法 RFC 8089 `file://` URI（保留路径分隔符与 Windows 盘符冒号），
/// 使 `agy acp` 落盘 `.user_uploaded/<basename>` 时保留原始文件名和扩展名：
/// - `\\wsl.localhost\<distro>\home\...` / `\\wsl$\<distro>\home\...` 还原为目标 Linux 内的 `file:///home/...`；
/// - 常规 Windows UNC `\\server\share\a.mp4` 编码为 RFC 8089 `file://server/share/a.mp4`；
/// - Windows 盘符 `C:\a.mp4` 编码为 `file:///C:/a.mp4`；POSIX `/mnt/c/a.mp4` 编码为 `file:///mnt/c/a.mp4`。
pub(crate) fn file_path_to_uri(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let encode_path = |raw: &str, keep_drive_colon: bool| -> String {
        let mut encoded = String::with_capacity(raw.len() + 16);
        for (idx, byte) in raw.bytes().enumerate() {
            let keep = byte.is_ascii_alphanumeric()
                || matches!(byte, b'/' | b'-' | b'_' | b'.' | b'~')
                || (keep_drive_colon && idx == 1 && byte == b':');
            if keep {
                encoded.push(byte as char);
            } else {
                encoded.push_str(&format!("%{:02X}", byte));
            }
        }
        encoded
    };
    if let Some(unc_rest) = normalized.strip_prefix("//") {
        let lower = unc_rest.to_ascii_lowercase();
        if let Some(after_wsl) = lower
            .strip_prefix("wsl.localhost/")
            .map(|_| &unc_rest["wsl.localhost/".len()..])
            .or_else(|| {
                lower
                    .strip_prefix("wsl$/")
                    .map(|_| &unc_rest["wsl$/".len()..])
            })
            && let Some((_, linux_tail)) = after_wsl.split_once('/')
        {
            return format!("file:///{}", encode_path(linux_tail, false));
        }
        return format!("file://{}", encode_path(unc_rest, false));
    }
    let is_windows_drive = normalized.len() >= 2
        && normalized.as_bytes()[0].is_ascii_alphabetic()
        && normalized.as_bytes()[1] == b':';
    if is_windows_drive {
        format!("file:///{}", encode_path(&normalized, true))
    } else if normalized.starts_with('/') {
        format!("file://{}", encode_path(&normalized, false))
    } else {
        format!("file:///{}", encode_path(&normalized, false))
    }
}

/// 构造单个 ACP 多模态 `ContentBlock`（`audio` 或 `resource(blob)`）。
pub(crate) fn build_media_block(
    transport: AcpMediaTransport,
    mime: &str,
    uri: &str,
    base64_data: String,
) -> Value {
    match transport {
        AcpMediaTransport::Audio => json!({
            "type": "audio",
            "mimeType": mime,
            "data": base64_data,
        }),
        AcpMediaTransport::EmbeddedResource => json!({
            "type": "resource",
            "resource": {
                "uri": uri,
                "mimeType": mime,
                "blob": base64_data,
            }
        }),
    }
}

/// 尝试将单个已暂存的普通文件适配为 ACP 原生多模态块；
/// 任何前置条件不满足（非文件、扩展名不支持、能力未宣告、超 20 MiB 或超剩余 30 MiB、
/// 不属于当前服务暂存区、文件损坏/容器截断）均返回 `None`，由调用方静默回退到本地路径文本。
pub(crate) fn try_build_staged_media_block(
    state_dir: &Path,
    file_entry: &Value,
    caps: PromptCapabilities,
    remaining_budget: usize,
) -> Option<(Value, usize, Value)> {
    if file_entry["kind"].as_str() != Some("file") {
        return None;
    }
    let name = file_entry["name"].as_str().filter(|s| !s.is_empty())?;
    let target_path = file_entry["path"].as_str().filter(|s| !s.is_empty())?;
    let spec = media_spec_for_file_name(name)?;
    if !capability_allows(caps, spec.transport) {
        return None;
    }
    let max_allowed = ANTIGRAVITY_MAX_MEDIA_BYTES.min(remaining_budget);
    if max_allowed == 0 {
        return None;
    }
    // 严格核验文件位于本服务暂存区且非符号链接/重解析点，并直接通过已打开的文件句柄有界读取（消除 TOCTOU）。
    let bytes =
        crate::input_files::read_owned_staged_file_bounded(state_dir, target_path, max_allowed)?;
    let file_len = bytes.len();
    if !validate_binary_media(spec.mime, &bytes) {
        return None;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let uri = file_path_to_uri(target_path);
    let block = build_media_block(spec.transport, spec.mime, &uri, encoded);
    let record = json!({
        "kind": "file",
        "name": name,
        "path": target_path,
        "size": file_len as u64,
    });
    Some((block, file_len, record))
}

/// 对齐 `agy 1.5.27` `ValidateBinaryMedia` 的本地魔数与容器完整性前置校验：
/// 避免截断/损坏的 MP4/MOV/M4A/WebM 或伪装扩展名文件直传 ACP 触发 `-32602` 硬拒绝，
/// 未通过预检的文件自动交由调用方静默回退到本地路径模式。
pub(crate) fn validate_binary_media(mime: &str, bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > ANTIGRAVITY_MAX_MEDIA_BYTES {
        return false;
    }
    match mime.to_ascii_lowercase().as_str() {
        "video/mp4" | "video/quicktime" | "video/3gpp" | "audio/mp4" | "audio/m4a"
        | "audio/x-m4a" => validate_isobmff(bytes),
        "video/webm" | "audio/webm" => validate_webm(bytes),
        "application/pdf" => validate_pdf(bytes),
        "audio/wav" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE",
        "audio/ogg" | "video/ogg" | "audio/opus" => bytes.len() >= 4 && &bytes[0..4] == b"OggS",
        "audio/flac" => bytes.len() >= 4 && &bytes[0..4] == b"fLaC",
        "audio/aiff" => {
            bytes.len() >= 12
                && &bytes[0..4] == b"FORM"
                && (&bytes[8..12] == b"AIFF" || &bytes[8..12] == b"AIFC")
        }
        "audio/mpeg" => validate_mp3(bytes),
        "audio/aac" => validate_aac(bytes),
        "video/x-msvideo" => {
            bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"AVI "
        }
        "video/x-matroska" => validate_webm(bytes),
        "video/mpeg" => validate_mpeg(bytes),
        _ => false,
    }
}

fn validate_pdf(bytes: &[u8]) -> bool {
    bytes.len() >= 16 && bytes.starts_with(b"%PDF-")
}

/// 校验 ID3v2 10 字节头（版本非 0xFF、4 字节 synchsafe 长度合法且标签体未超出文件末尾）。
fn validate_id3v2_header(bytes: &[u8]) -> bool {
    if bytes.len() < 10 || &bytes[0..3] != b"ID3" {
        return false;
    }
    if bytes[3] == 0xFF || bytes[4] == 0xFF {
        return false;
    }
    if bytes[6..10].iter().any(|&b| b >= 0x80) {
        return false;
    }
    let tag_size = ((bytes[6] as usize) << 21)
        | ((bytes[7] as usize) << 14)
        | ((bytes[8] as usize) << 7)
        | (bytes[9] as usize);
    10usize
        .checked_add(tag_size)
        .is_some_and(|end| end <= bytes.len())
}

fn validate_mp3(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    if &bytes[0..3] == b"ID3" {
        return validate_id3v2_header(bytes);
    }
    // MPEG 音频帧同步头：11 位全 1、MPEG 版本非保留(01)、Layer 非保留(00)、比特率非 0xF、采样率非 0x3
    bytes[0] == 0xFF
        && (bytes[1] & 0xE0) == 0xE0
        && (bytes[1] & 0x18) != 0x08
        && (bytes[1] & 0x06) != 0x00
        && (bytes[2] & 0xF0) != 0xF0
        && (bytes[2] & 0x0C) != 0x0C
}

fn validate_aac(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    if &bytes[0..4] == b"ADIF" {
        return true;
    }
    if &bytes[0..3] == b"ID3" {
        return validate_id3v2_header(bytes);
    }
    // 完整 ADTS 帧头至少 7 字节：12 位同步字、Layer=00、采样率索引 < 13、帧长度 >= 7 且不越界
    if bytes.len() < 7 || bytes[0] != 0xFF || (bytes[1] & 0xF6) != 0xF0 {
        return false;
    }
    let sample_rate_idx = (bytes[2] >> 2) & 0x0F;
    if sample_rate_idx >= 13 {
        return false;
    }
    let frame_len = (((bytes[3] & 0x03) as usize) << 11)
        | ((bytes[4] as usize) << 3)
        | (((bytes[5] >> 5) & 0x07) as usize);
    frame_len >= 7 && frame_len <= bytes.len()
}

fn validate_mpeg(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    // MPEG-PS / elementary stream start code `00 00 01 xx` 或标准 188 字节对齐 MPEG-TS 包（禁止 < 188 字节误放行）
    (bytes[0] == 0x00 && bytes[1] == 0x00 && bytes[2] == 0x01)
        || (bytes[0] == 0x47 && bytes.len() >= 188 && (bytes.len() == 188 || bytes[188] == 0x47))
}

/// 严格校验 ISO-BMFF（MP4 / MOV / 3GP / M4A）顶层 box 结构与 `moov` 存在性，
/// 对齐 `agy 1.5.27` `mediastore.ProbeISOBMFFAt`（拒绝截断箱体或缺少 `moov` 的未封口录像）。
fn validate_isobmff(bytes: &[u8]) -> bool {
    if bytes.len() < 16 {
        return false;
    }
    let total = bytes.len();
    let mut offset = 0usize;
    let mut box_count = 0usize;
    let mut saw_moov = false;
    let mut saw_valid_first = false;
    while offset < total {
        if total - offset < 8 {
            return false;
        }
        let size32 = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]);
        let box_type = &bytes[offset + 4..offset + 8];
        if !box_type.iter().all(|b| (0x20..=0x7E).contains(b)) {
            return false;
        }
        let (box_size, header_len) = match size32 {
            0 => (total - offset, 8usize),
            1 => {
                if total - offset < 16 {
                    return false;
                }
                let size64 = u64::from_be_bytes([
                    bytes[offset + 8],
                    bytes[offset + 9],
                    bytes[offset + 10],
                    bytes[offset + 11],
                    bytes[offset + 12],
                    bytes[offset + 13],
                    bytes[offset + 14],
                    bytes[offset + 15],
                ]);
                let Ok(size_usize) = usize::try_from(size64) else {
                    return false;
                };
                if size_usize < 16 {
                    return false;
                }
                (size_usize, 16usize)
            }
            2..=7 => return false,
            n => (n as usize, 8usize),
        };
        if box_size < header_len || box_size > total - offset {
            return false;
        }
        if box_count == 0 {
            saw_valid_first = matches!(
                box_type,
                b"ftyp"
                    | b"moov"
                    | b"mdat"
                    | b"free"
                    | b"skip"
                    | b"wide"
                    | b"pnot"
                    | b"pdin"
                    | b"uuid"
            );
            if !saw_valid_first {
                return false;
            }
        }
        if box_type == b"moov" {
            // `moov` 必须包含结构完整的直接子原子（且至少含 `mvhd`/`trak`/`cmov` 之一），
            // 防止 `size == 0` 写入中途截断或全零乱码 `moov` 穿透预检触发 `agy -32602`。
            if !validate_isobmff_moov_children(&bytes[offset + header_len..offset + box_size]) {
                return false;
            }
            saw_moov = true;
        }
        offset += box_size;
        box_count += 1;
        // 防止畸形构造的零散箱体导致无意义循环
        if box_count > 65_536 {
            return false;
        }
    }
    saw_valid_first && saw_moov
}

/// 校验 ISO-BMFF `moov` 容器内的直接子原子边界完整性及核心子盒（`mvhd` / `trak` / `cmov`）存在性。
fn validate_isobmff_moov_children(body: &[u8]) -> bool {
    if body.len() < 8 {
        return false;
    }
    let total = body.len();
    let mut offset = 0usize;
    let mut saw_core_atom = false;
    let mut child_count = 0usize;
    while offset < total {
        if total - offset < 8 {
            return false;
        }
        let size32 = u32::from_be_bytes([
            body[offset],
            body[offset + 1],
            body[offset + 2],
            body[offset + 3],
        ]);
        let child_type = &body[offset + 4..offset + 8];
        if !child_type.iter().all(|b| (0x20..=0x7E).contains(b)) {
            return false;
        }
        let (child_size, header_len) = match size32 {
            0 => (total - offset, 8usize),
            1 => {
                if total - offset < 16 {
                    return false;
                }
                let size64 = u64::from_be_bytes([
                    body[offset + 8],
                    body[offset + 9],
                    body[offset + 10],
                    body[offset + 11],
                    body[offset + 12],
                    body[offset + 13],
                    body[offset + 14],
                    body[offset + 15],
                ]);
                let Ok(size_usize) = usize::try_from(size64) else {
                    return false;
                };
                if size_usize < 16 {
                    return false;
                }
                (size_usize, 16usize)
            }
            2..=7 => return false,
            n => (n as usize, 8usize),
        };
        if child_size < header_len || child_size > total - offset {
            return false;
        }
        if matches!(child_type, b"mvhd" | b"trak" | b"cmov") {
            saw_core_atom = true;
        }
        offset += child_size;
        child_count += 1;
        if child_count > 65_536 {
            return false;
        }
    }
    saw_core_atom
}

/// 校验 WebM / Matroska（EBML + Segment + 含媒体块的 Cluster），
/// 对齐 `agy 1.5.27` 对截断 WebM 与缺失媒体块（`missing media blocks`）的拒绝逻辑。
fn validate_webm(bytes: &[u8]) -> bool {
    const EBML_ID: u32 = 0x1A45_DFA3;
    const SEGMENT_ID: u32 = 0x1853_8067;
    const CLUSTER_ID: u32 = 0x1F43_B675;
    const SEEK_HEAD_ID: u32 = 0x114D_9B74;
    const INFO_ID: u32 = 0x1549_A966;
    const TRACKS_ID: u32 = 0x1654_AE6B;
    const CUES_ID: u32 = 0x1C53_BB6B;
    const TAGS_ID: u32 = 0x1254_C367;
    const CHAPTERS_ID: u32 = 0x1043_A770;
    const ATTACHMENTS_ID: u32 = 0x1941_A469;
    const SIMPLE_BLOCK_ID: u32 = 0xA3;
    const BLOCK_GROUP_ID: u32 = 0xA0;
    const BLOCK_ID: u32 = 0xA1;
    let is_segment_level_id = |elem_id: u32| {
        matches!(
            elem_id,
            CLUSTER_ID
                | SEEK_HEAD_ID
                | INFO_ID
                | TRACKS_ID
                | CUES_ID
                | TAGS_ID
                | CHAPTERS_ID
                | ATTACHMENTS_ID
        )
    };

    let mut pos = 0usize;
    let Some((first_id, after_id)) = read_ebml_id(bytes, pos) else {
        return false;
    };
    if first_id != EBML_ID {
        return false;
    }
    let Some((ebml_size, ebml_body_start)) = read_ebml_size(bytes, after_id) else {
        return false;
    };
    let Some(ebml_len) = ebml_size else {
        return false;
    };
    let Some(ebml_end) = ebml_body_start.checked_add(ebml_len) else {
        return false;
    };
    if ebml_end > bytes.len() || ebml_len == 0 {
        return false;
    }
    pos = ebml_end;

    // 定位顶层 Segment
    let mut segment_bounds: Option<(usize, usize)> = None;
    while pos < bytes.len() {
        let Some((id, next)) = read_ebml_id(bytes, pos) else {
            return false;
        };
        let Some((size_opt, body_start)) = read_ebml_size(bytes, next) else {
            return false;
        };
        let elem_end = match size_opt {
            Some(len) => {
                let Some(end) = body_start.checked_add(len) else {
                    return false;
                };
                if end > bytes.len() {
                    return false;
                }
                end
            }
            None => bytes.len(),
        };
        if id == SEGMENT_ID {
            segment_bounds = Some((body_start, elem_end));
            break;
        }
        if elem_end <= pos {
            return false;
        }
        pos = elem_end;
    }

    let Some((seg_start, seg_end)) = segment_bounds else {
        return false;
    };
    let mut seg_pos = seg_start;
    let mut saw_media_block = false;
    let mut top_elements = 0usize;
    while seg_pos < seg_end {
        let Some((id, next)) = read_ebml_id(bytes, seg_pos) else {
            return false;
        };
        let Some((size_opt, body_start)) = read_ebml_size(bytes, next) else {
            return false;
        };
        let mut elem_end = match size_opt {
            Some(len) => {
                let Some(end) = body_start.checked_add(len) else {
                    return false;
                };
                if end > seg_end {
                    return false;
                }
                end
            }
            // 按 EBML/Matroska 规范，Segment 内部仅允许 Cluster 采用未知长度，
            // 避免未知长度 Cues/Tags 吞掉尾部截断数据导致假阳性放行。
            None if id == CLUSTER_ID => seg_end,
            None => return false,
        };
        if id == CLUSTER_ID {
            let unknown_cluster_len = size_opt.is_none();
            if !saw_media_block || unknown_cluster_len {
                let mut c_pos = body_start;
                let mut cluster_items = 0usize;
                while c_pos < elem_end {
                    let Some((cid, cnext)) = read_ebml_id(bytes, c_pos) else {
                        return false;
                    };
                    // 未知长度 Cluster 遇到下一个 Segment 级兄弟元素（如第二个 Cluster / Cues）即结束当前 Cluster，
                    // 交回外层 Segment 循环继续校验后续元素，避免跳检第二个 Cluster 尾部截断或漏检其媒体块。
                    if unknown_cluster_len && is_segment_level_id(cid) {
                        elem_end = c_pos;
                        break;
                    }
                    let Some((csize_opt, cbody_start)) = read_ebml_size(bytes, cnext) else {
                        return false;
                    };
                    // 按 EBML/Matroska 规范，Cluster 内所有子元素（含 Timecode/Void/SimpleBlock/BlockGroup）
                    // 均不得采用未知长度，防止未知长度子项跳过剩余截断块。
                    let Some(len) = csize_opt else {
                        return false;
                    };
                    let Some(cend) = cbody_start.checked_add(len) else {
                        return false;
                    };
                    if cend > elem_end {
                        return false;
                    }
                    if matches!(cid, SIMPLE_BLOCK_ID | BLOCK_GROUP_ID | BLOCK_ID)
                        && cend > cbody_start
                    {
                        saw_media_block = true;
                        // 有限长度 Cluster 已由外层确保未截断，找到媒体块即可跳过剩余子项；
                        // 未知长度 Cluster 必须继续走完子元素头，防止放行尾部截断块。
                        if !unknown_cluster_len {
                            break;
                        }
                    }
                    if cend <= c_pos {
                        return false;
                    }
                    c_pos = cend;
                    cluster_items += 1;
                    if cluster_items > 1_000_000 {
                        return false;
                    }
                }
            }
        }
        if elem_end <= seg_pos {
            return false;
        }
        seg_pos = elem_end;
        top_elements += 1;
        if top_elements > 65_536 {
            return false;
        }
    }
    saw_media_block
}

fn read_ebml_id(bytes: &[u8], pos: usize) -> Option<(u32, usize)> {
    let first = *bytes.get(pos)?;
    if first == 0 {
        return None;
    }
    let width = first.leading_zeros() as usize + 1;
    if width > 4 || pos + width > bytes.len() {
        return None;
    }
    let mut val = 0u32;
    for &b in &bytes[pos..pos + width] {
        val = (val << 8) | u32::from(b);
    }
    Some((val, pos + width))
}

fn read_ebml_size(bytes: &[u8], pos: usize) -> Option<(Option<usize>, usize)> {
    let first = *bytes.get(pos)?;
    if first == 0 {
        return None;
    }
    let width = first.leading_zeros() as usize + 1;
    if width > 8 || pos + width > bytes.len() {
        return None;
    }
    // 注意：当首字节为 `0x01` 时 `width == 8`（常见于 ffmpeg / Chrome MediaRecorder 生成的 8 字节未知长度
    // Segment 头 `01 FF FF FF FF FF FF FF`），必须通过 `u16` 右移避免 `u8 >> 8` 移位溢出。
    let mask = (0xFFu16 >> width) as u8;
    let mut val = u64::from(first & mask);
    let mut all_ones = (first & mask) == mask;
    for &b in &bytes[pos + 1..pos + width] {
        if b != 0xFF {
            all_ones = false;
        }
        val = (val << 8) | u64::from(b);
    }
    if all_ones {
        return Some((None, pos + width));
    }
    let size = usize::try_from(val).ok()?;
    Some((Some(size), pos + width))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_minimal_mp4() -> Vec<u8> {
        let mut out = Vec::new();
        // ftyp box (20 bytes)
        out.extend_from_slice(&20u32.to_be_bytes());
        out.extend_from_slice(b"ftyp");
        out.extend_from_slice(b"isom\x00\x00\x02\x00isom");
        // moov box (16 bytes, contains dummy mvhd header)
        out.extend_from_slice(&16u32.to_be_bytes());
        out.extend_from_slice(b"moov");
        out.extend_from_slice(&8u32.to_be_bytes());
        out.extend_from_slice(b"mvhd");
        out
    }

    fn make_minimal_webm(with_block: bool) -> Vec<u8> {
        let mut out = Vec::new();
        // EBML header: ID 1A45DFA3, size 0x84 (4 bytes), body 4 bytes
        out.extend_from_slice(&[0x1A, 0x45, 0xDF, 0xA3, 0x84, 0x42, 0x86, 0x81, 0x01]);
        // Cluster body: Timecode (E7 81 00) + optional SimpleBlock (A3 84 81 00 00 80)
        let mut cluster_body = vec![0xE7, 0x81, 0x00];
        if with_block {
            cluster_body.extend_from_slice(&[0xA3, 0x84, 0x81, 0x00, 0x00, 0x80]);
        }
        let mut cluster = vec![0x1F, 0x43, 0xB6, 0x75, 0x80 | (cluster_body.len() as u8)];
        cluster.extend_from_slice(&cluster_body);
        // Segment: ID 18538067 + size
        out.extend_from_slice(&[0x18, 0x53, 0x80, 0x67, 0x80 | (cluster.len() as u8)]);
        out.extend_from_slice(&cluster);
        out
    }

    #[test]
    fn media_spec_and_uri_mapping() {
        assert_eq!(
            media_spec_for_file_name("voice.MP3"),
            Some(AcpMediaSpec {
                mime: "audio/mpeg",
                transport: AcpMediaTransport::Audio,
            })
        );
        assert_eq!(
            media_spec_for_file_name("clip.mp4"),
            Some(AcpMediaSpec {
                mime: "video/mp4",
                transport: AcpMediaTransport::EmbeddedResource,
            })
        );
        assert_eq!(
            media_spec_for_file_name("spec.pdf"),
            Some(AcpMediaSpec {
                mime: "application/pdf",
                transport: AcpMediaTransport::EmbeddedResource,
            })
        );
        assert_eq!(media_spec_for_file_name("notes.txt"), None);
        assert_eq!(
            file_path_to_uri(r"C:\tmp\demo file.mp4"),
            "file:///C:/tmp/demo%20file.mp4"
        );
        assert_eq!(
            file_path_to_uri("/mnt/c/tmp/测试.pdf"),
            "file:///mnt/c/tmp/%E6%B5%8B%E8%AF%95.pdf"
        );
        assert_eq!(
            file_path_to_uri(r"\\wsl.localhost\Ubuntu\home\u\.gemini\a.mp4"),
            "file:///home/u/.gemini/a.mp4"
        );
        assert_eq!(
            file_path_to_uri(r"\\fileserver\share\clip 1.mp4"),
            "file://fileserver/share/clip%201.mp4"
        );
        assert!(is_supported_acp_media_mime("IMAGE/PNG"));
        assert!(is_supported_acp_media_mime("Audio/Mpeg"));
        assert!(is_supported_acp_media_mime("Video/MP4"));
        assert!(is_supported_acp_media_mime("Application/PDF"));
    }

    #[test]
    fn webm_handles_8byte_unknown_length_vint_and_detects_tail_truncation() {
        // 构造 ffmpeg / MediaRecorder 常见形态：8 字节未知长度 Segment (`01 FF FF FF FF FF FF FF`)
        let mut streaming_webm = Vec::new();
        streaming_webm.extend_from_slice(&[0x1A, 0x45, 0xDF, 0xA3, 0x84, 0x42, 0x86, 0x81, 0x01]);
        streaming_webm.extend_from_slice(&[
            0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        ]);
        // 未知长度 Cluster (`01 FF FF FF FF FF FF FF`) + 合法 SimpleBlock
        streaming_webm.extend_from_slice(&[
            0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        ]);
        streaming_webm.extend_from_slice(&[0xE7, 0x81, 0x00, 0xA3, 0x84, 0x81, 0x00, 0x00, 0x80]);
        assert!(validate_binary_media("video/webm", &streaming_webm));
        // 在未知长度 Cluster 尾部追加一个声称 10 字节但仅剩 2 字节的截断 SimpleBlock，应判定无效
        let mut truncated_tail = streaming_webm.clone();
        truncated_tail.extend_from_slice(&[0xA3, 0x8A, 0x81, 0x00]);
        assert!(!validate_binary_media("video/webm", &truncated_tail));

        // 未知长度多 Cluster：第一个仅含 Timecode，第二个含 SimpleBlock 应通过；第二个尾部截断应拒绝
        let mut multi_cluster = Vec::new();
        multi_cluster.extend_from_slice(&[0x1A, 0x45, 0xDF, 0xA3, 0x84, 0x42, 0x86, 0x81, 0x01]);
        multi_cluster.extend_from_slice(&[
            0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        ]);
        multi_cluster.extend_from_slice(&[
            0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xE7, 0x81,
            0x00,
        ]);
        multi_cluster.extend_from_slice(&[
            0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xE7, 0x81,
            0x01, 0xA3, 0x84, 0x81, 0x00, 0x00, 0x80,
        ]);
        assert!(validate_binary_media("video/webm", &multi_cluster));
        assert!(validate_binary_media("video/x-matroska", &multi_cluster));
        let mut multi_truncated = multi_cluster.clone();
        multi_truncated.extend_from_slice(&[0xA3, 0x8A, 0x81, 0x00]);
        assert!(!validate_binary_media("video/webm", &multi_truncated));

        // SimpleBlock 使用未知长度 VINT 必须拒绝
        let mut unknown_block = Vec::new();
        unknown_block.extend_from_slice(&[0x1A, 0x45, 0xDF, 0xA3, 0x84, 0x42, 0x86, 0x81, 0x01]);
        unknown_block.extend_from_slice(&[
            0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        ]);
        unknown_block.extend_from_slice(&[
            0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xA3, 0xFF,
            0x81, 0x00,
        ]);
        assert!(!validate_binary_media("video/webm", &unknown_block));

        // Cluster 内非块子元素（如 Timecode 0xE7）或 Segment 内非 Cluster 元素（如 Cues）使用未知长度必须拒绝
        let mut unknown_timecode = streaming_webm.clone();
        unknown_timecode.extend_from_slice(&[0xE7, 0xFF, 0x00, 0x01]);
        assert!(!validate_binary_media("video/webm", &unknown_timecode));
        let mut unknown_cues = streaming_webm.clone();
        unknown_cues.extend_from_slice(&[0x1C, 0x53, 0xBB, 0x6B, 0xFF, 0x00]);
        assert!(!validate_binary_media("video/webm", &unknown_cues));

        // 损坏 moov（全零负载）必须拒绝；<188 字节的 'G' 开头非 TS 文件不得伪装成 MPEG-TS；半截 ID3 / 全 FF 不得伪装成 MP3
        let mut bad_moov = Vec::new();
        bad_moov.extend_from_slice(&20u32.to_be_bytes());
        bad_moov.extend_from_slice(b"ftypisom\x00\x00\x02\x00isom");
        bad_moov.extend_from_slice(&16u32.to_be_bytes());
        bad_moov.extend_from_slice(b"moov\x00\x00\x00\x00\x00\x00\x00\x00");
        assert!(!validate_binary_media("video/mp4", &bad_moov));
        assert!(!validate_binary_media(
            "video/mpeg",
            b"GIF89a\x01\x00\x01\x00"
        ));
        assert!(!validate_binary_media("audio/mpeg", b"ID3 "));
        assert!(!validate_binary_media(
            "audio/mpeg",
            &[0xFF, 0xFF, 0xFF, 0xFF]
        ));
    }

    #[test]
    fn binary_media_validators_reject_truncated_or_fake_containers() {
        // MP4: 完整 ftyp+moov 通过，缺 moov 或截断拒绝
        let valid_mp4 = make_minimal_mp4();
        assert!(validate_binary_media("video/mp4", &valid_mp4));
        assert!(validate_binary_media("audio/mp4", &valid_mp4));
        assert!(!validate_binary_media("video/mp4", &valid_mp4[..20])); // 无 moov
        assert!(!validate_binary_media(
            "video/mp4",
            &valid_mp4[..valid_mp4.len() - 2]
        )); // 截断
        assert!(!validate_binary_media(
            "video/mp4",
            b"not an mp4 file at all"
        ));

        // WebM: 含 Cluster+SimpleBlock 通过，缺媒体块或截断拒绝
        let valid_webm = make_minimal_webm(true);
        assert!(validate_binary_media("video/webm", &valid_webm));
        assert!(validate_binary_media("audio/webm", &valid_webm));
        let no_block_webm = make_minimal_webm(false);
        assert!(!validate_binary_media("video/webm", &no_block_webm));
        assert!(!validate_binary_media(
            "video/webm",
            &valid_webm[..valid_webm.len() - 2]
        ));

        // PDF & WAV & MP3
        assert!(validate_binary_media(
            "application/pdf",
            b"%PDF-1.7\n1 0 obj\n%%EOF"
        ));
        assert!(!validate_binary_media(
            "application/pdf",
            b"plain text renamed to pdf"
        ));
        assert!(validate_binary_media(
            "audio/wav",
            b"RIFF\x24\x00\x00\x00WAVEfmt "
        ));
        assert!(!validate_binary_media(
            "audio/wav",
            b"RIFF\x24\x00\x00\x00AVI "
        ));
        assert!(validate_binary_media(
            "audio/mpeg",
            b"ID3\x03\x00\x00\x00\x00\x00\x00"
        ));
        assert!(!validate_binary_media("audio/mpeg", b"hello world"));
    }
}
