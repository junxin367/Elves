use super::*;

pub(super) fn stamp(metadata: &Metadata) -> FileStamp {
    FileStamp {
        size: metadata.len(),
        modified: metadata.modified().ok(),
        resolved_path: None,
    }
}

pub(super) fn read_local(root: &Path, relative: &str) -> Result<Side, ApiError> {
    read_local_with_prefix(root, relative, false)
}

pub(super) fn read_local_with_prefix(
    root: &Path,
    relative: &str,
    allow_prefix: bool,
) -> Result<Side, ApiError> {
    let file = match open_local(root, relative) {
        Ok(file) => file,
        Err(error) if error.status_code() == 422 => return Ok(Side::unsupported()),
        Err(error) => return Err(error),
    };
    let Some(mut file) = file else {
        return Ok(Side::absent());
    };
    let metadata = file
        .metadata()
        .map_err(|_| ApiError::new(503, "无法读取文件属性"))?;
    if !metadata.is_file() {
        return Ok(Side {
            size: metadata.len(),
            kind: SideKind::Unsupported,
            stamp: Some(stamp(&metadata)),
        });
    }
    let truncated = metadata.len() > MAX_IMAGE_BYTES as u64;
    let mut bytes = Vec::new();
    if !truncated || allow_prefix {
        let limit = if truncated {
            MAX_IMAGE_BYTES
        } else {
            MAX_IMAGE_BYTES + 1
        };
        file.by_ref()
            .take(limit as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| ApiError::new(503, "无法读取工作目录文件内容"))?;
        if bytes.len() > MAX_IMAGE_BYTES
            || bytes.len() as u64
                != if truncated {
                    MAX_IMAGE_BYTES as u64
                } else {
                    metadata.len()
                }
            || stamp(
                &file
                    .metadata()
                    .map_err(|_| ApiError::new(503, "无法校验文件属性"))?,
            ) != stamp(&metadata)
        {
            return Err(ApiError::new(409, "文件在读取期间更新，请刷新后重试"));
        }
    }
    Ok(Side::regular(
        metadata.len(),
        bytes,
        truncated,
        Some(stamp(&metadata)),
    ))
}

pub(super) fn local_stamp(root: &Path, relative: &str) -> Result<Option<FileStamp>, ApiError> {
    open_local(root, relative)?
        .map(|file| file.metadata().map(|metadata| stamp(&metadata)))
        .transpose()
        .map_err(|_| ApiError::new(503, "无法校验文件属性"))
}

pub(super) fn read_symlink_or_local(root: &Path, relative: &str) -> Result<Side, ApiError> {
    let path = safe_local_path(root, relative)?;
    match std::fs::symlink_metadata(&path) {
        Ok(metadata) if is_link(&metadata) => {
            if let Ok(target) = std::fs::read_link(&path) {
                let bytes = target.to_string_lossy().into_owned().into_bytes();
                let size = bytes.len() as u64;
                let truncated = bytes.len() > MAX_IMAGE_BYTES;
                return Ok(Side::symlink_target(
                    size,
                    if truncated { Vec::new() } else { bytes },
                    truncated,
                ));
            }
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Side::absent()),
        Err(_) => return Err(ApiError::new(403, "无法读取已跟踪符号链接属性")),
    }
    read_local(root, relative)
}

pub(super) fn tracked_target_parts(target: &Path) -> Result<(&Path, &str), ApiError> {
    target
        .parent()
        .zip(target.file_name().and_then(|name| name.to_str()))
        .ok_or_else(|| ApiError::new(422, "已跟踪文件的实际路径无法识别"))
}

pub(super) fn read_tracked_local(root: &Path, relative: &str) -> Result<Side, ApiError> {
    let target = match tracked_local_target(root, relative) {
        Ok(Some(target)) => target,
        Ok(None) => return Ok(Side::absent()),
        Err(error) if error.status_code() == 422 => return Ok(Side::unsupported()),
        Err(error) => return Err(error),
    };
    // 目录联接可以指向本机共享目录，但只读取 index 已确认的单个普通文件。
    // 固定解析后的目标再打开，并在读后及响应前复核目标，防止联接被切换后混入另一文件。
    let (parent, name) = tracked_target_parts(&target)?;
    let mut side = read_local(parent, name)?;
    if tracked_local_target(root, relative)?.as_ref() != Some(&target) {
        return Err(ApiError::new(409, "目录联接目标已变化，请刷新后重试"));
    }
    if let Some(stamp) = &mut side.stamp {
        stamp.resolved_path = Some(target);
    }
    Ok(side)
}

pub(super) fn tracked_local_stamp(root: &Path, relative: &str) -> Result<Option<FileStamp>, ApiError> {
    let Some(target) = tracked_local_target(root, relative)? else {
        return Ok(None);
    };
    let (parent, name) = tracked_target_parts(&target)?;
    let mut stamp = local_stamp(parent, name)?;
    if tracked_local_target(root, relative)?.as_ref() != Some(&target) {
        return Err(ApiError::new(409, "目录联接目标已变化，请刷新后重试"));
    }
    if let Some(stamp) = &mut stamp {
        stamp.resolved_path = Some(target);
    }
    Ok(stamp)
}

// 校验 ICO 容器帧载荷头（PNG 帧读 IHDR，DIB 帧读 BITMAPINFOHEADER 且高度为 2×图标高）。
pub(super) fn ico_payload_dimensions(head: &[u8]) -> Option<(u32, u32)> {
    if head.len() >= 24 && head.starts_with(b"\x89PNG\r\n\x1a\n") && &head[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
        let h = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
        return (w > 0 && h > 0).then_some((w, h));
    }
    if head.len() >= 40 {
        let bi_size = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
        let bi_width = i32::from_le_bytes([head[4], head[5], head[6], head[7]]);
        let bi_height = i32::from_le_bytes([head[8], head[9], head[10], head[11]]);
        let bi_planes = u16::from_le_bytes([head[12], head[13]]);
        if matches!(bi_size, 40 | 52 | 56 | 108 | 124) && bi_width > 0 && bi_planes == 1 {
            let h = bi_height.unsigned_abs() / 2;
            if h > 0 {
                return Some((bi_width as u32, h));
            }
        }
    }
    None
}

// 仅接受 Windows ICO（idType=1，拒绝 .cur）且目录项偏移合法；首帧头落在采样窗内时一并核验 PNG/DIB 载荷签名。
pub(super) fn is_ico_prefix(bytes: &[u8]) -> bool {
    if bytes.len() < 22 || bytes[0..4] != [0x00, 0x00, 0x01, 0x00] {
        return false;
    }
    let count = u16::from_le_bytes([bytes[4], bytes[5]]) as usize;
    if count == 0 || count > 256 {
        return false;
    }
    let dir_end = 6usize.saturating_add(count.saturating_mul(16));
    let res_size = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]) as usize;
    let offset = u32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]) as usize;
    if res_size < 24 || offset < dir_end {
        return false;
    }
    if let Some(payload) = bytes.get(offset..) {
        let avail = payload.len().min(res_size);
        if avail >= 40 || (avail >= 24 && payload.starts_with(b"\x89PNG\r\n\x1a\n")) {
            return ico_payload_dimensions(&payload[..avail]).is_some();
        }
    }
    true
}

pub(super) fn raster_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if is_ico_prefix(bytes) {
        // 用户要求文件预览增加 ICO 格式支持，复用位图预览与浏览器原图链路。
        Some("image/x-icon")
    } else {
        None
    }
}

pub(super) fn raster_extension(path: &str) -> bool {
    raster_extension_mime(path).is_some()
}

pub(super) fn is_svg_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("svg"))
}

pub(super) fn css_compact_has_unsafe_marker(compact: &str) -> bool {
    if [
        "javascript:",
        "vbscript:",
        "expression(",
        "@import",
        "behavior:",
        "-moz-binding",
        "data:text/html",
        "data:image/svg",
        "image-set(",
        "-webkit-image-set(",
    ]
    .iter()
    .any(|marker| compact.contains(marker))
    {
        return true;
    }
    // 仅允许指向当前文档内部锚点的完整 url(#id) / url('#id') / url("#id")；
    // 校验至闭合 ')'，对带引号与无引号分支均禁止 '('/';'/'{'/'}'/'/'/'\\' 等结构字符，且不跳段扫描。
    let valid_fragment_id = |body: &str| {
        body.len() >= 2
            && body.starts_with('#')
            && !body[1..].contains(['"', '\'', '(', ')', ';', '{', '}', '/', '\\', ':'])
    };
    let mut search = compact;
    while let Some(idx) = search.find("url(") {
        let after = &search[idx + 4..];
        let Some(close) = after.find(')') else {
            return true;
        };
        let inside = &after[..close];
        if let Some(rest) = inside.strip_prefix('"') {
            let Some(body) = rest.strip_suffix('"') else {
                return true;
            };
            if !valid_fragment_id(body) {
                return true;
            }
        } else if let Some(rest) = inside.strip_prefix('\'') {
            let Some(body) = rest.strip_suffix('\'') else {
                return true;
            };
            if !valid_fragment_id(body) {
                return true;
            }
        } else if !valid_fragment_id(inside) {
            return true;
        }
        search = after;
    }
    false
}

pub(super) fn decode_css_compact(value: &str, strip_comments: bool) -> Option<String> {
    // 遵循 CSS Syntax Level 3：解码反斜杠转义（含 \HHHHHH 与转义续行 \CRLF），
    // 遇 DEL(0x7f) / C1 控制字符(U+0080..=U+009F) fail-closed，
    // 且仅裁剪 ASCII 空白与 C0 控制字符，防止与 WHATWG URL 规范差异绕过 '#' 锚点校验。
    let chars: Vec<char> = value.chars().collect();
    let mut compact = String::with_capacity(value.len());
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if strip_comments
            && quote.is_none()
            && ch == '/'
            && i + 1 < chars.len()
            && chars[i + 1] == '*'
        {
            i += 2;
            let mut closed = false;
            while i + 1 < chars.len() {
                if chars[i] == '*' && chars[i + 1] == '/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return None;
            }
            continue;
        }
        if ch == '\\' {
            i += 1;
            if i >= chars.len() {
                return None;
            }
            if chars[i] == '\r' && i + 1 < chars.len() && chars[i + 1] == '\n' {
                i += 2;
                continue;
            }
            if chars[i].is_ascii_hexdigit() {
                let mut hex_val: u32 = 0;
                let mut count = 0;
                while i < chars.len() && count < 6 && chars[i].is_ascii_hexdigit() {
                    hex_val = (hex_val << 4) | chars[i].to_digit(16).unwrap_or(0);
                    i += 1;
                    count += 1;
                }
                if i < chars.len()
                    && chars[i] == '\r'
                    && i + 1 < chars.len()
                    && chars[i + 1] == '\n'
                {
                    i += 2;
                } else if i < chars.len() && matches!(chars[i], ' ' | '\t' | '\n' | '\r' | '\x0c')
                {
                    i += 1;
                }
                let decoded = char::from_u32(hex_val)?;
                if decoded == '\0' || decoded == '\x7f' || ('\u{0080}'..='\u{009f}').contains(&decoded) {
                    return None;
                }
                if !decoded.is_ascii_whitespace() && !decoded.is_ascii_control() {
                    compact.push(decoded.to_ascii_lowercase());
                }
            } else {
                let escaped = chars[i];
                i += 1;
                if escaped == '\0' || escaped == '\x7f' || ('\u{0080}'..='\u{009f}').contains(&escaped) {
                    return None;
                }
                if !escaped.is_ascii_whitespace() && !escaped.is_ascii_control() {
                    compact.push(escaped.to_ascii_lowercase());
                }
            }
            continue;
        }
        if ch == '\x7f' || ('\u{0080}'..='\u{009f}').contains(&ch) {
            return None;
        }
        if let Some(q) = quote {
            if ch == q || matches!(ch, '\n' | '\r' | '\x0c') {
                quote = None;
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
        }
        if !ch.is_ascii_whitespace() && !ch.is_ascii_control() {
            compact.push(ch.to_ascii_lowercase());
        }
        i += 1;
    }
    Some(compact)
}

pub(super) fn svg_text_has_unsafe_uri(value: &str) -> bool {
    // 双通道校验：去注释态防 u/**/rl(...) / @im/**/port 拆分绕过，保留原文态杜绝任何引号极性反转吞噬外链。
    let Some(stripped) = decode_css_compact(value, true) else {
        return true;
    };
    let Some(unstripped) = decode_css_compact(value, false) else {
        return true;
    };
    css_compact_has_unsafe_marker(&stripped) || css_compact_has_unsafe_marker(&unstripped)
}

pub(super) fn svg_preview_bytes<'a>(path: &str, bytes: &'a [u8]) -> Option<&'a [u8]> {
    if !is_svg_path(path) || bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES || bytes.contains(&0)
    {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    // 使用真实 XML 解析器（禁用 DTD/实体展开），彻底防御命名空间前缀（如 <s:script>）、
    // 字符实体、属性空格（onload =）以及未列举事件属性（onbegin/onfocusin 等）绕过。
    let doc = roxmltree::Document::parse_with_options(
        text,
        roxmltree::ParsingOptions {
            allow_dtd: false,
            ..Default::default()
        },
    )
    .ok()?;
    let root_el = doc.root_element();
    if !root_el.tag_name().name().eq_ignore_ascii_case("svg")
        || root_el
            .tag_name()
            .namespace()
            .is_some_and(|ns| !ns.eq_ignore_ascii_case("http://www.w3.org/2000/svg"))
    {
        return None;
    }
    for node in doc.descendants() {
        if node.is_pi() {
            return None;
        }
        if !node.is_element() {
            continue;
        }
        // 拒绝 XHTML / MathML / XUL 等非 SVG 可激活命名空间元素（如 <h:img srcset=...>）。
        if node.tag_name().namespace().is_some_and(|ns| {
            ns.eq_ignore_ascii_case("http://www.w3.org/1999/xhtml")
                || ns.eq_ignore_ascii_case("http://www.w3.org/1998/Math/MathML")
                || ns.eq_ignore_ascii_case("http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul")
        }) {
            return None;
        }
        let tag = node.tag_name().name().to_ascii_lowercase();
        if matches!(
            tag.as_str(),
            "script"
                | "foreignobject"
                | "iframe"
                | "object"
                | "embed"
                | "applet"
                | "frame"
                | "frameset"
                | "meta"
                | "link"
                | "base"
                | "audio"
                | "video"
                | "handler"
                | "listener"
                | "animate"
                | "set"
                | "animatetransform"
                | "animatemotion"
                | "animatecolor"
                | "mpath"
        ) {
            return None;
        }
        if tag == "style" {
            // roxmltree::Node::text() 在 Comment 节点上也会返回值；仅合并真正文本子节点，跳过注释，拒绝嵌套元素。
            let mut combined = String::new();
            for child in node.children() {
                if child.is_text() {
                    if let Some(css) = child.text() {
                        combined.push_str(css);
                    }
                } else if child.is_comment() {
                    continue;
                } else {
                    return None;
                }
            }
            if svg_text_has_unsafe_uri(&combined) {
                return None;
            }
        }
        for attr in node.attributes() {
            let name = attr.name().to_ascii_lowercase();
            let val = attr.value();
            if name.starts_with("on") {
                return None;
            }
            if matches!(
                name.as_str(),
                "src" | "srcset" | "imagesrcset" | "ping" | "action" | "formaction" | "data" | "poster"
            ) {
                return None;
            }
            // 仅 href / xlink:href 允许页内 # 锚点，且按 WHATWG URL 规范仅裁剪首尾 ASCII C0 与 0x20，不裁剪 U+00A0 等非 ASCII 空白。
            if name == "href"
                && !val
                    .trim_matches(|c: char| (c as u32) <= 0x20)
                    .starts_with('#')
            {
                return None;
            }
            if svg_text_has_unsafe_uri(val) {
                return None;
            }
        }
    }
    Some(bytes)
}

pub(super) fn raster_extension_mime(path: &str) -> Option<&'static str> {
    Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .and_then(|extension| match extension.to_ascii_lowercase().as_str() {
            "png" => Some("image/png"),
            "jpg" | "jpeg" => Some("image/jpeg"),
            "gif" => Some("image/gif"),
            "webp" => Some("image/webp"),
            "ico" => Some("image/x-icon"),
            _ => None,
        })
}

pub(super) fn browser_file_mime(path: &str, bytes: &[u8]) -> (&'static str, bool) {
    if let Some(mime) = raster_mime(bytes) {
        return (mime, false);
    }
    let extension = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());
    match extension.as_deref() {
        Some("html" | "htm" | "xhtml") => ("text/html; charset=utf-8", true),
        Some("css") => ("text/css; charset=utf-8", false),
        Some("js" | "mjs" | "cjs") => ("application/javascript; charset=utf-8", false),
        Some("json" | "jsonl" | "map") => ("application/json; charset=utf-8", false),
        Some("svg") if svg_preview_bytes(path, bytes).is_some() => ("image/svg+xml", false),
        Some("xml") => ("application/xml; charset=utf-8", false),
        Some("pdf") => ("application/pdf", false),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "ico") => ("application/octet-stream", false),
        _ if is_text(bytes) => ("text/plain; charset=utf-8", false),
        _ => ("application/octet-stream", false),
    }
}

pub(super) fn is_text(bytes: &[u8]) -> bool {
    !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok()
}

pub(super) fn added_diff(path: &str, bytes: &[u8]) -> GitOutput {
    let text = String::from_utf8_lossy(bytes);
    let count = text.lines().count();
    let label = serde_json::to_string(&format!("b/{path}")).unwrap_or_default();
    let mut diff = format!("--- /dev/null\n+++ {label}\n");
    if count > 0 {
        diff.push_str(&format!("@@ -0,0 +1,{count} @@\n"));
    }
    let mut truncated = false;
    for line in text.split_inclusive('\n') {
        let missing_newline = if line.ends_with('\n') {
            ""
        } else {
            "\n\\ No newline at end of file\n"
        };
        if diff.len() + line.len() + 1 + missing_newline.len() > MAX_DIFF_BYTES {
            truncated = true;
            break;
        }
        diff.push('+');
        diff.push_str(line);
        diff.push_str(missing_newline);
    }
    GitOutput {
        bytes: diff.into_bytes(),
        stderr: Vec::new(),
        success: true,
        exit_code: Some(0),
        truncated,
    }
}
