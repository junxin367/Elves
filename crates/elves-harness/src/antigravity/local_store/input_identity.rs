//! Antigravity 原生用户输入分类、多模态复合身份指纹与外部媒体展示块投影的单一真源。
//!
//! 统一收敛 `transcript_parser`、`transcript_metrics`、`checkpoints`、`subagents` 与 `turn_sync`
//! 对 `USER_INPUT` / `source == "USER"` 的判定口径，消除空文本帧切裂轮次与纯媒体 `sha256("")` 碰撞。

use elves_protocol_types::{ItemRef, TurnRef};
use serde_json::{Value, json};

/// 经规范化后的单条用户对话输入身份（支持纯文本、图文混合与纯多模态媒体）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TurnInputIdentity {
    /// 剥离 `<USER_REQUEST>` 与可选 `<side_conversation_boundary>` 前缀并 `trim` 后的规范正文。
    pub text: String,
    /// 该输入携带的 ACP 原生多模态附件数量（图片 / 音频 / 视频 / PDF）。
    pub media_count: usize,
    /// 单一真源指纹：无媒体时与 `sha256_hex(text)` 完全一致；含媒体时编码 `media:<count>\n<text>`。
    pub fingerprint: String,
}

impl TurnInputIdentity {
    pub(crate) fn new(text: &str, media_count: usize) -> Option<Self> {
        let trimmed = text.trim();
        if trimmed.is_empty() && media_count == 0 {
            return None;
        }
        let fingerprint = compute_input_fingerprint(trimmed, media_count);
        Some(Self {
            text: trimmed.to_owned(),
            media_count,
            fingerprint,
        })
    }

    /// 从 Elves 存储/展示层的 `userMessage` 条目提取规范输入身份（兼容托管轮、`/rewind` 编辑轮与本地转录轮）。
    pub(crate) fn from_user_item(item: &Value) -> Option<Self> {
        if item["type"] != "userMessage" {
            return None;
        }
        let raw_text = item["content"]
            .as_array()
            .map(|parts| elves_core::join_json_text_parts(parts))
            .unwrap_or_default();
        let clean_text = crate::antigravity::sides::strip_side_boundary_prefix(&raw_text)
            .map(str::trim)
            .unwrap_or_else(|| raw_text.trim());
        let media_count = user_item_media_count(item);
        Self::new(clean_text, media_count)
    }
}

/// 原生转录中 `USER_INPUT`（或兜底 `source == "USER"`）记录的统一分类结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum NativeUserClassification {
    /// 原生手动 `/compact` 控制输入（无媒体）：不生成普通用户气泡，不占用统计账本用户槽位。
    ManualCompact,
    /// 既无有效正文也无多模态媒体的空输入帧：各状态机同步忽略，不切裂当前有效轮次或清空检查点归属。
    IgnoredEmpty,
    /// 有效用户对话输入：保留未剥离侧边边界的 `raw_user_text` 供侧边分界清洗，同时携带规范 `identity`。
    TurnInput {
        raw_user_text: String,
        identity: TurnInputIdentity,
    },
}

pub(crate) fn compute_input_fingerprint(trimmed_text: &str, media_count: usize) -> String {
    if media_count == 0 {
        elves_core::sha256_hex(trimmed_text)
    } else {
        elves_core::sha256_hex(format!("media:{media_count}\n{trimmed_text}"))
    }
}

/// 统一分类单条原生转录用户输入记录（`type == "USER_INPUT"` 或 `source == "USER"`）。
pub(crate) fn classify_native_user_entry(entry: &Value) -> NativeUserClassification {
    let raw_user_text = super::extract_user_request_text(entry["content"].as_str().unwrap_or(""));
    let clean_text = crate::antigravity::sides::strip_side_boundary_prefix(&raw_user_text)
        .map(str::trim)
        .unwrap_or_else(|| raw_user_text.trim());
    let media_count = entry["media"].as_array().map_or(0, Vec::len);
    if clean_text == "/compact" && media_count == 0 {
        return NativeUserClassification::ManualCompact;
    }
    match TurnInputIdentity::new(clean_text, media_count) {
        Some(identity) => NativeUserClassification::TurnInput {
            raw_user_text,
            identity,
        },
        None => NativeUserClassification::IgnoredEmpty,
    }
}

/// 统计 `userMessage` 条目携带的原生 ACP 多模态媒体数量，避免 `_agyExternalMedia` 与 `content` 双重计数。
pub(crate) fn user_item_media_count(item: &Value) -> usize {
    let content_count = item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| match part["type"].as_str() {
            Some("image" | "localImage") => true,
            Some("mention") => part["acpMedia"] == true || part["externalAcpMedia"] == true,
            _ => false,
        })
        .count();
    if content_count > 0 {
        content_count
    } else {
        ItemRef::new(item)
            .agy_external_media()
            .map_or(0, <[Value]>::len)
    }
}

/// 提取托管 `userMessage` 用于与原生转录对账的候选身份（主身份 + 剥离回退文件路径块后的纯净身份）。
pub(crate) fn candidate_identities_for_user_item(item: &Value) -> Vec<TurnInputIdentity> {
    let Some(primary) = TurnInputIdentity::from_user_item(item) else {
        return Vec::new();
    };
    let mut out = vec![primary.clone()];
    if let Some((clean_without_paths, _)) = crate::input_files::bridged_paths(&primary.text) {
        let clean_trimmed = clean_without_paths.trim();
        if clean_trimmed != primary.text
            && let Some(alt) = TurnInputIdentity::new(clean_trimmed, primary.media_count)
            && alt.fingerprint != primary.fingerprint
        {
            out.push(alt);
        }
    }
    out
}

/// 提取本地转录轮次（或统计快照轮次）的首条用户输入身份指纹。
pub(crate) fn parsed_turn_input_fingerprint(turn: &Value) -> Option<String> {
    if let Some(hash) = TurnRef::new(turn)
        .metrics_user_hash()
        .filter(|s| !s.is_empty())
    {
        return Some(hash.to_owned());
    }
    turn["items"]
        .as_array()?
        .iter()
        .find(|i| i["type"] == "userMessage")
        .and_then(TurnInputIdentity::from_user_item)
        .map(|id| id.fingerprint)
}

/// 从原生 `USER_INPUT.media` 数组提取受控 `.user_uploaded/<file>` 元数据列表。
pub(crate) fn extract_native_external_media(entry: &Value, native_id: &str) -> Vec<Value> {
    let marker = format!("/brain/{native_id}/.user_uploaded/");
    entry["media"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| {
            let mime = item["mime_type"].as_str().unwrap_or("").trim();
            let raw_uri = item["uri"].as_str().unwrap_or("").trim();
            let is_file_uri = raw_uri
                .get(..7)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"));
            let uri = raw_uri.replace('\\', "/");
            let file_name = uri
                .split_once(&marker)
                .and_then(|(_, rest)| {
                    let trimmed = rest.trim();
                    if is_file_uri {
                        // `file://` URI 中上传文件名可能是 UTF-8 百分号编码（如中文与 `%20` 空格），
                        // 复用严格解码器还原后再校验路径边界，避免胶囊显示 `%E5...` 及 `/rewind` 查盘误报 409。
                        crate::workspace::html_preview::decode_percent_segment(trimmed)
                    } else {
                        Some(trimmed.to_owned())
                    }
                })
                .filter(|rest| {
                    !rest.is_empty()
                        && !rest.contains('/')
                        && !rest.contains('\\')
                        && !rest.contains('\0')
                        && !matches!(rest.as_str(), "." | "..")
                })
                .unwrap_or_default();
            json!({
                "mimeType": mime,
                "fileName": file_name,
            })
        })
        .collect()
}

fn fallback_external_media_label(mime: &str, index: usize) -> String {
    let seq = index + 1;
    let lower = mime.trim().to_ascii_lowercase();
    if let Some(ext) = lower.strip_prefix("image/") {
        let clean_ext = match ext {
            "jpeg" => "jpg",
            "svg+xml" => "svg",
            other if !other.is_empty() && other.bytes().all(|b| b.is_ascii_alphanumeric()) => other,
            _ => "img",
        };
        format!("image-{seq}.{clean_ext}")
    } else if lower == "application/pdf" {
        format!("document-{seq}.pdf")
    } else if lower.starts_with("audio/") {
        format!("audio-{seq}")
    } else if lower.starts_with("video/") {
        format!("video-{seq}")
    } else {
        format!("attachment-{seq}")
    }
}

/// 确保携带 `_agyExternalMedia` 的本地/历史 `userMessage` 在 `content` 中拥有公开可见的 `externalAcpMedia` 胶囊项，
/// 避免纯媒体外部消息在剥离内部 `_` 字段后退化为 `content: []` 空壳并被前端静默丢弃。
pub(crate) fn ensure_external_media_content_mentions(item: &mut Value) {
    if item["type"] != "userMessage" {
        return;
    }
    let has_content_media = item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|part| match part["type"].as_str() {
            Some("image" | "localImage") => true,
            Some("mention") => part["acpMedia"] == true || part["externalAcpMedia"] == true,
            _ => false,
        });
    if has_content_media {
        return;
    }
    let media_specs: Vec<(String, String)> = ItemRef::new(item)
        .agy_external_media()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(idx, entry)| {
            let mime = entry["mimeType"].as_str().unwrap_or("").trim().to_owned();
            let name = entry["fileName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| fallback_external_media_label(&mime, idx));
            (name, mime)
        })
        .collect();
    if media_specs.is_empty() {
        return;
    }
    if !item["content"].is_array() {
        item["content"] = json!([]);
    }
    if let Some(content) = item["content"].as_array_mut() {
        for (name, mime) in media_specs {
            let mut mention = json!({
                "type": "mention",
                "kind": "file",
                "name": name,
                "path": "",
                "externalAcpMedia": true,
            });
            if !mime.is_empty() {
                mention["mime"] = json!(mime);
            }
            content.push(mention);
        }
    }
}
