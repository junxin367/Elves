use super::*;

pub(crate) struct RegisteredRemoteImage {
    pub(crate) id: String,
    pub(crate) source: String,
    pub(crate) mime: &'static str,
}

pub(crate) fn register_remote_image_for_wsl(
    registry: &mut ImageRegistry,
    source: &str,
    wsl_distro: Option<&str>,
) -> Option<RegisteredRemoteImage> {
    if let Some((path, mime)) = eligible_image_path_for_wsl(source, wsl_distro) {
        let id = registry.register(path);
        return Some(RegisteredRemoteImage {
            id,
            source: source.to_string(),
            mime,
        });
    }
    let image = decode_data_image(source, MAX_REMOTE_IMAGE_BYTES as usize).ok()?;
    let id = registry.register_inline(image.bytes, image.mime);
    Some(RegisteredRemoteImage {
        source: format!("inline:{id}"),
        id,
        mime: image.mime,
    })
}

pub(crate) fn canonical_item_image_sources(item: &Value) -> Vec<String> {
    let mut sources = Vec::new();
    match item["type"].as_str() {
        Some("agentMessage") => {
            if let Some(text) = item["text"].as_str() {
                sources.extend(markdown_image_sources(text));
            }
        }
        Some("userMessage") => {
            for content in item["content"].as_array().into_iter().flatten() {
                match content["type"].as_str() {
                    Some("localImage") => {
                        if let Some(path) = content["path"].as_str() {
                            sources.push(path.to_string());
                        }
                    }
                    Some("image") => {
                        if let Some(url) = content["url"].as_str() {
                            sources.push(url.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        Some("imageView") => {
            if let Some(path) = item["path"].as_str() {
                sources.push(path.to_string());
            }
        }
        _ => {
            for image in claude_question_answer_images(item) {
                if let Some(url) = image["url"].as_str() {
                    sources.push(url.to_string());
                }
            }
        }
    }
    let mut seen = HashSet::new();
    sources.retain(|source| seen.insert(source.clone()));
    sources
}

/// 用户要求经远程会话发出的回复在正文中可见：Claude 提问回答里的截图由连接端读成 data URL，
/// 与用户消息图片一样登记为受鉴权的 /api/images 地址，避免每次读取历史都把原图内联发给手机。
pub(crate) fn claude_question_answer_images(item: &Value) -> impl Iterator<Item = &Value> {
    let question = item["type"] == "dynamicToolCall"
        && item["source"] == "claude"
        && item["tool"] == "AskUserQuestion";
    item["questionAnswers"]
        .as_array()
        .filter(|_| question)
        .into_iter()
        .flatten()
        .flat_map(|reply| reply["images"].as_array().into_iter().flatten())
}

pub(crate) fn canonical_queue_image_sources(message: &Value) -> Vec<String> {
    let mut sources = message
        .pointer("/context/imageAttachments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|image| image["src"].as_str().map(ToOwned::to_owned))
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    sources.retain(|source| seen.insert(source.clone()));
    sources
}

pub(crate) fn replace_item_inline_image_sources(
    item: &mut Value,
    replacements: &HashMap<String, String>,
) {
    if claude_question_answer_images(item).next().is_some() {
        // 提问回答的截图与用户消息相同：data URL 换成 inline:<id>，网页按 remoteImages 取受鉴权地址。
        for reply in item["questionAnswers"].as_array_mut().into_iter().flatten() {
            for image in reply["images"].as_array_mut().into_iter().flatten() {
                if let Some(replacement) =
                    image["url"].as_str().and_then(|url| replacements.get(url))
                {
                    image["url"] = Value::String(replacement.clone());
                }
            }
        }
        return;
    }
    if item["type"] != "userMessage" {
        return;
    }
    for content in item["content"].as_array_mut().into_iter().flatten() {
        if content["type"] != "image" {
            continue;
        }
        let Some(source) = content["url"].as_str() else {
            continue;
        };
        if let Some(replacement) = replacements.get(source) {
            content["url"] = Value::String(replacement.clone());
        }
    }
}

pub(crate) fn replace_queue_inline_image_sources(
    message: &mut Value,
    replacements: &HashMap<String, String>,
) {
    for image in message
        .pointer_mut("/context/imageAttachments")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        let Some(source) = image["src"].as_str() else {
            continue;
        };
        if let Some(replacement) = replacements.get(source) {
            image["src"] = Value::String(replacement.clone());
            image.as_object_mut().map(|object| {
                object.remove("localPath");
            });
        }
    }
}

pub(crate) fn markdown_image_sources(text: &str) -> Vec<String> {
    markdown_attachment_sources(text, false)
}

pub(crate) fn markdown_attachment_sources(text: &str, include_links: bool) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut sources = Vec::new();
    let mut index = 0;
    let mut line_start = true;
    let mut fence: Option<(u8, usize)> = None;
    let mut inline_code_ticks = 0;
    while index < bytes.len() {
        if line_start {
            let mut delimiter = index;
            while delimiter < bytes.len()
                && delimiter - index < 4
                && matches!(bytes[delimiter], b' ' | b'\t')
            {
                delimiter += 1;
            }
            if delimiter < bytes.len() && matches!(bytes[delimiter], b'`' | b'~') {
                let marker = bytes[delimiter];
                let run = marker_run(bytes, delimiter, marker);
                if run >= 3 {
                    match fence {
                        None => fence = Some((marker, run)),
                        Some((open_marker, open_run))
                            if open_marker == marker && run >= open_run =>
                        {
                            fence = None
                        }
                        _ => {}
                    }
                    index = delimiter + run;
                    line_start = false;
                    continue;
                }
            }
        }
        if bytes[index] == b'\n' {
            index += 1;
            line_start = true;
            continue;
        }
        if bytes[index] == b'\r' {
            index += 1;
            continue;
        }
        if fence.is_some() {
            index += 1;
            line_start = false;
            continue;
        }
        line_start = false;
        if bytes[index] == b'`' {
            let run = marker_run(bytes, index, b'`');
            if inline_code_ticks == 0 {
                inline_code_ticks = run;
            } else if inline_code_ticks == run {
                inline_code_ticks = 0;
            }
            index += run;
            continue;
        }
        if inline_code_ticks > 0 {
            index += 1;
            continue;
        }
        if bytes[index] == b'\\' {
            index = (index + 2).min(bytes.len());
            continue;
        }
        let open = if bytes[index] == b'!' && bytes.get(index + 1) == Some(&b'[') {
            index + 1
        } else if include_links && bytes[index] == b'[' {
            index
        } else {
            index += 1;
            continue;
        };
        let Some(alt_end) = matching_square_bracket(bytes, open) else {
            index = open + 1;
            continue;
        };
        if bytes.get(alt_end + 1) != Some(&b'(') {
            index = alt_end + 1;
            continue;
        }
        let Some((raw_source, end)) = markdown_destination(text, alt_end + 1) else {
            index = alt_end + 2;
            continue;
        };
        let source = unescape_markdown_destination(raw_source);
        if !source.is_empty() {
            sources.push(source);
        }
        index = end;
    }
    sources
}

pub(crate) fn marker_run(bytes: &[u8], start: usize, marker: u8) -> usize {
    bytes[start..]
        .iter()
        .take_while(|byte| **byte == marker)
        .count()
}

pub(crate) fn matching_square_bracket(bytes: &[u8], open: usize) -> Option<usize> {
    let mut depth = 1usize;
    let mut index = open + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index = (index + 2).min(bytes.len()),
            b'[' => {
                depth += 1;
                index += 1;
            }
            b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(index);
                }
                index += 1;
            }
            _ => index += 1,
        }
    }
    None
}

pub(crate) fn markdown_destination(text: &str, open: usize) -> Option<(&str, usize)> {
    let bytes = text.as_bytes();
    let mut start = open + 1;
    while start < bytes.len() && bytes[start].is_ascii_whitespace() {
        start += 1;
    }
    if bytes.get(start) == Some(&b'<') {
        let mut index = start + 1;
        while index < bytes.len() {
            match bytes[index] {
                b'\\' => index = (index + 2).min(bytes.len()),
                b'>' => {
                    let source = &text[start + 1..index];
                    let end = matching_parenthesis_end(bytes, index + 1)?;
                    return Some((source, end));
                }
                b'\r' | b'\n' => return None,
                _ => index += 1,
            }
        }
        return None;
    }
    let mut depth = 1usize;
    let mut index = start;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index = (index + 2).min(bytes.len()),
            b'(' => {
                depth += 1;
                index += 1;
            }
            b')' => {
                depth -= 1;
                if depth == 0 {
                    let source = strip_markdown_title(text[start..index].trim());
                    return Some((source, index + 1));
                }
                index += 1;
            }
            b'\r' | b'\n' => return None,
            _ => index += 1,
        }
    }
    None
}

pub(crate) fn matching_parenthesis_end(bytes: &[u8], mut index: usize) -> Option<usize> {
    let mut quote = None;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index = (index + 2).min(bytes.len()),
            b'\'' | b'"' if quote == Some(bytes[index]) => {
                quote = None;
                index += 1;
            }
            b'\'' | b'"' if quote.is_none() => {
                quote = Some(bytes[index]);
                index += 1;
            }
            b')' if quote.is_none() => return Some(index + 1),
            b'\r' | b'\n' => return None,
            _ => index += 1,
        }
    }
    None
}

pub(crate) fn strip_markdown_title(value: &str) -> &str {
    for (index, byte) in value.bytes().enumerate().rev() {
        if !byte.is_ascii_whitespace() {
            continue;
        }
        let title = value[index..].trim();
        let quoted = title.len() >= 2
            && matches!(
                (title.as_bytes()[0], title.as_bytes()[title.len() - 1]),
                (b'"', b'"') | (b'\'', b'\'')
            );
        if quoted {
            return value[..index].trim_end();
        }
    }
    value
}

pub(crate) fn unescape_markdown_destination(value: &str) -> String {
    let windows_backslash_path = (value.as_bytes().get(1) == Some(&b':')
        && value.as_bytes().get(2) == Some(&b'\\'))
        || value.starts_with(r"\\");
    let mut result = String::with_capacity(value.len());
    let mut characters = value.chars().peekable();
    while let Some(character) = characters.next() {
        if character != '\\' || windows_backslash_path {
            result.push(character);
            continue;
        }
        let Some(next) = characters.peek().copied() else {
            result.push(character);
            break;
        };
        if next.is_ascii_punctuation() || next.is_ascii_whitespace() {
            result.push(characters.next().unwrap());
        } else {
            result.push(character);
        }
    }
    result
}

fn decode_percent_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'%' && idx + 2 < bytes.len() {
            let hi = (bytes[idx + 1] as char).to_digit(16)?;
            let lo = (bytes[idx + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            idx += 3;
        } else {
            out.push(bytes[idx]);
            idx += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// 将本机路径、`file://` 本地 URI、`/mnt/<drive>/...`、受信任 `wsl.localhost` / `wsl$` UNC
/// 及（提供 `wsl_distro` 时的）当前会话 WSL Linux 路径解析为安全宿主机 `PathBuf`，严禁放行外部 SMB UNC。
pub(crate) fn resolve_eligible_media_path(
    source: &str,
    wsl_distro: Option<&str>,
) -> Option<PathBuf> {
    let source = source.trim();
    if source.is_empty() || source.len() > 32_767 || source.contains('\0') {
        return None;
    }
    let owned_posix_fallback: String;
    let raw = if source.len() >= 5 && source[..5].eq_ignore_ascii_case("file:") {
        let url = reqwest::Url::parse(source).ok()?;
        if url.scheme() != "file" {
            return None;
        }
        match url.host_str() {
            None | Some("") => {}
            Some(host) if host.eq_ignore_ascii_case("localhost") => {}
            #[cfg(windows)]
            Some(host)
                if host.eq_ignore_ascii_case("wsl.localhost")
                    || host.eq_ignore_ascii_case("wsl$") => {}
            _ => return None,
        }
        if let Ok(file_path) = url.to_file_path() {
            if file_path.to_string_lossy().contains('\0') {
                return None;
            }
            if input_path_has_local_or_wsl_prefix(&file_path) {
                return Some(file_path);
            }
            return None;
        }
        #[cfg(windows)]
        {
            if matches!(url.host_str(), None | Some(""))
                || url
                    .host_str()
                    .is_some_and(|h| h.eq_ignore_ascii_case("localhost"))
            {
                let decoded = decode_percent_utf8(url.path())?;
                if decoded.is_empty() || decoded.contains('\0') {
                    return None;
                }
                owned_posix_fallback = decoded;
            } else {
                return None;
            }
        }
        #[cfg(not(windows))]
        {
            return None;
        }
        owned_posix_fallback.as_str()
    } else {
        if source.contains("://") {
            return None;
        }
        source
    };

    #[cfg(windows)]
    {
        let raw = match raw.as_bytes() {
            [b'/', drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic() => &raw[1..],
            _ => raw,
        };
        let bytes = raw.as_bytes();
        if bytes.len() >= 7
            && bytes[..5].eq_ignore_ascii_case(b"/mnt/")
            && bytes[5].is_ascii_alphabetic()
            && bytes[6] == b'/'
        {
            let mapped = PathBuf::from(format!("{}:/{}", bytes[5] as char, &raw[7..]));
            return (mapped.is_absolute() && input_path_has_local_prefix(&mapped))
                .then_some(mapped);
        }
        if raw.starts_with(r"\\") || raw.starts_with("//") {
            let candidate = PathBuf::from(raw.replace('/', r"\"));
            return crate::preferences::wsl_distribution(&candidate)
                .is_some()
                .then_some(candidate);
        }
        if raw.starts_with('/') {
            let distro = wsl_distro.filter(|d| !d.is_empty())?;
            return crate::preferences::wsl_path(distro, raw).ok();
        }
        let path = PathBuf::from(raw);
        (path.is_absolute() && input_path_has_local_prefix(&path)).then_some(path)
    }

    #[cfg(not(windows))]
    {
        let _ = wsl_distro;
        if raw.starts_with(r"\\") || raw.starts_with("//") {
            return None;
        }
        let path = PathBuf::from(raw);
        (path.is_absolute() && input_path_has_local_prefix(&path)).then_some(path)
    }
}

pub(crate) fn eligible_image_path(source: &str) -> Option<(PathBuf, &'static str)> {
    eligible_image_path_for_wsl(source, None)
}

pub(crate) fn eligible_image_path_for_wsl(
    source: &str,
    wsl_distro: Option<&str>,
) -> Option<(PathBuf, &'static str)> {
    let path = resolve_eligible_media_path(source, wsl_distro)?;
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    };
    Some((path, mime))
}

#[cfg(windows)]
pub(crate) fn input_path_has_local_or_wsl_prefix(path: &FsPath) -> bool {
    input_path_has_local_prefix(path) || crate::preferences::wsl_distribution(path).is_some()
}

#[cfg(not(windows))]
pub(crate) fn input_path_has_local_or_wsl_prefix(path: &FsPath) -> bool {
    input_path_has_local_prefix(path)
}

#[cfg(windows)]
pub(crate) fn input_path_has_local_prefix(path: &FsPath) -> bool {
    matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
    )
}

#[cfg(not(windows))]
pub(crate) fn input_path_has_local_prefix(path: &FsPath) -> bool {
    matches!(path.components().next(), Some(Component::RootDir))
}

pub(crate) fn canonical_media_path_is_allowed(path: &FsPath) -> bool {
    #[cfg(windows)]
    {
        canonical_path_is_local(path) || crate::preferences::wsl_distribution(path).is_some()
    }
    #[cfg(not(windows))]
    {
        canonical_path_is_local(path)
    }
}

pub(crate) fn read_registered_image_with_policy(
    image: &RegisteredImage,
    policy: &crate::workspace::path_security::PathAccessPolicy,
) -> Result<LoadedImage, ApiError> {
    let RegisteredImageSource::Path(path) = &image.source else {
        let RegisteredImageSource::Inline { bytes, mime } = &image.source else {
            unreachable!();
        };
        return Ok(LoadedImage {
            bytes: bytes.to_vec(),
            mime,
        });
    };
    let path =
        std::fs::canonicalize(path).map_err(|_| ApiError::new(404, "图片文件不存在或无法读取"))?;
    if !policy.allows_canonical_media(&path) {
        return Err(ApiError::new(403, "图片不在当前允许的授权目录范围内"));
    }
    let metadata =
        std::fs::metadata(&path).map_err(|_| ApiError::new(404, "图片文件不存在或无法读取"))?;
    if !metadata.is_file() {
        return Err(ApiError::new(404, "图片文件不存在或无法读取"));
    }
    if metadata.len() > MAX_REMOTE_IMAGE_BYTES {
        return Err(ApiError::new(413, "图片文件过大"));
    }
    let file =
        std::fs::File::open(&path).map_err(|_| ApiError::new(404, "图片文件不存在或无法读取"))?;
    let mut bytes = Vec::with_capacity(metadata.len().min(MAX_REMOTE_IMAGE_BYTES) as usize);
    file.take(MAX_REMOTE_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ApiError::new(503, "无法读取本机图片"))?;
    if bytes.len() as u64 > MAX_REMOTE_IMAGE_BYTES {
        return Err(ApiError::new(413, "图片文件过大"));
    }
    validate_image_bytes(bytes, None, MAX_REMOTE_IMAGE_BYTES as usize)
}

pub(crate) fn decode_data_image(source: &str, max_bytes: usize) -> Result<LoadedImage, ApiError> {
    let (header, encoded) = source
        .split_once(',')
        .ok_or_else(|| ApiError::new(400, "图片内容无效"))?;
    let declared_mime = match header.to_ascii_lowercase().as_str() {
        "data:image/png;base64" => "image/png",
        "data:image/jpeg;base64" => "image/jpeg",
        "data:image/webp;base64" => "image/webp",
        "data:image/gif;base64" => "image/gif",
        _ => return Err(ApiError::new(415, "仅支持 PNG、JPEG、WebP 和 GIF 图片")),
    };
    if encoded.len() > max_bytes.saturating_mul(4).div_ceil(3).saturating_add(4) {
        return Err(ApiError::new(413, "图片文件过大"));
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| ApiError::new(400, "图片 Base64 内容无效"))?;
    validate_image_bytes(bytes, Some(declared_mime), max_bytes)
}

pub(crate) fn validate_image_bytes(
    bytes: Vec<u8>,
    declared_mime: Option<&str>,
    max_bytes: usize,
) -> Result<LoadedImage, ApiError> {
    if bytes.is_empty() {
        return Err(ApiError::new(400, "图片文件为空"));
    }
    if bytes.len() > max_bytes {
        return Err(ApiError::new(413, "图片文件过大"));
    }
    let format =
        image::guess_format(&bytes).map_err(|_| ApiError::new(415, "文件不是支持的图片格式"))?;
    let mime =
        image_format_mime(format).ok_or_else(|| ApiError::new(415, "文件不是支持的图片格式"))?;
    if declared_mime.is_some_and(|declared| declared != mime) {
        return Err(ApiError::new(400, "图片类型与实际内容不一致"));
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_REMOTE_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_REMOTE_IMAGE_DIMENSION);
    limits.max_alloc = Some(128 * 1024 * 1024);
    let mut reader = ImageReader::with_format(Cursor::new(&bytes), format);
    reader.limits(limits);
    let (width, height) = reader
        .into_dimensions()
        .map_err(|_| ApiError::new(415, "图片内容损坏或尺寸无效"))?;
    if width == 0
        || height == 0
        || width > MAX_REMOTE_IMAGE_DIMENSION
        || height > MAX_REMOTE_IMAGE_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_REMOTE_IMAGE_PIXELS
    {
        return Err(ApiError::new(413, "图片尺寸过大"));
    }
    Ok(LoadedImage { bytes, mime })
}

pub(crate) fn image_format_mime(format: ImageFormat) -> Option<&'static str> {
    match format {
        ImageFormat::Png => Some("image/png"),
        ImageFormat::Jpeg => Some("image/jpeg"),
        ImageFormat::Gif => Some("image/gif"),
        ImageFormat::WebP => Some("image/webp"),
        _ => None,
    }
}

#[cfg(windows)]
pub(crate) fn canonical_path_is_local(path: &FsPath) -> bool {
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows::core::PCWSTR;

    let drive = match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
            _ => return false,
        },
        _ => return false,
    };
    let root = [u16::from(drive), u16::from(b':'), u16::from(b'\\'), 0];
    unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) == 3 }
}

#[cfg(not(windows))]
pub(crate) fn canonical_path_is_local(path: &FsPath) -> bool {
    matches!(path.components().next(), Some(Component::RootDir))
}
