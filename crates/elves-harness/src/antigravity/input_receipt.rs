//! 在官方 CLI 的本地会话转录中核对刚投递的用户输入。不把文件变大或管道写入当成送达。

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::send_timing::{self, Collector};

/// 会话原生转录基线来源：以显式状态替代多处布尔组合，由 `Conversation` 单一真源构造并供 `Source::baseline` 消费。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TranscriptOrigin {
    /// 全新 `session/new`（含单轮 `/rewind` 触发 `ClearedToNewSession` 后换绑的新原生会话）：允许尚无转录文件，首行严格要求 `step_index == 0`。
    FreshNew,
    /// `session/fork` 派生的分支或侧边会话（首条自有消息前且未经历 `ClearedToNewSession`）：允许尚无转录文件，首行放行延续父会话的非零 `step_index`。
    ForkedFromParent,
    /// 多轮原位 `/rewind` 后的待重发会话：磁盘已有旧转录，首条新增 `USER_INPUT` 放行步骤号回落至 `step > 0`。
    RewoundInPlace,
    /// 已有既有转录的常规续聊会话：必须存在既有基线且后续步骤号严格递增。
    Existing,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ExpectedInput {
    pub text: String,
    pub media_count: usize,
}

/// 首轮转录尚未建盘即发起运行中引导时，用于精确识别并仅跳过 1 次本轮初始 `USER_INPUT`（兼容纯文本、斜杠、图文、音频/视频/PDF、纯媒体及 AGY 侧边首条物理边界前缀）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct InitialTurnInput {
    pub text: Option<String>,
    pub media_count: usize,
    /// 仅对 AGY 侧边会话置 `true`：原生首条 `USER_INPUT` 可能带有 Elves 注入的
    /// `<side_conversation_boundary>` 前缀，跳过首轮记录前先剥离前缀再严格比对用户原文。
    pub strip_side_boundary: bool,
}

#[derive(Clone)]
pub(super) struct Source {
    root: PathBuf,
    native: String,
    relative: PathBuf,
    new_session: bool,
}

// 只读末尾的一条旧记录和本次增量；巨大的工具结果或图片不应让一次发送扫描全部会话。
const READ_LIMIT: usize = 256 * 1024;
// 用户要求优化 Antigravity 发送确认耗时（2026-12-08）：
// 基线仅需定位最后一条完整 JSONL 记录与 256 字节尾锚点，优先读取末尾 8 KiB 降低 WSL 9P 单次 I/O，
// 仅当末条记录本身超过 8 KiB 时才回退读满 READ_LIMIT（256 KiB）；
// 同时将基线预算从 100 ms 放宽至 350 ms，吸收 WSL 9P 105–150 ms 正常抖动，避免因差几十毫秒退回 8–18 秒首包等待。
const BASELINE_FAST_TAIL_BYTES: usize = 8 * 1024;
const BASELINE_TIMEOUT: Duration = Duration::from_millis(350);
// 后台引导晋升扫描支持长慢步骤产出的大块增量，每次滚动推进游标，单次读取上限 4 MiB 防内存膨胀。
const PROMOTION_SCAN_LIMIT: usize = 4 * 1024 * 1024;
const ANCHOR_BYTES: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PromotionMatcher {
    /// 常规单段文字（可带图片/音频/视频/PDF 媒体）：复用与直认相同的严格全文 + 媒体 + 时间窗核对。
    Exact(ExpectedInput),
    /// 已通过 `prompt_superseded` 确认接单但无法走严格正文直认的引导（如纯媒体、斜杠命令、同文重复、长文本）：
    /// 仅用于本轮已知待生效引导的落盘原地晋升定位，绝不用于提前确认接单。
    Fallback {
        expected_text: Option<String>,
        media_count: usize,
    },
}

#[derive(Clone, Debug)]
pub(super) struct PendingSteeringTarget {
    pub item_id: String,
    pub matcher: PromotionMatcher,
    pub dispatched_at: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PromotionScan {
    Pending,
    Matched(Vec<String>),
    Stop,
}

/// 校验单个 ACP `ContentBlock` 是否属于可落盘至 `USER_INPUT.media` 的合法内联多模态块（图片 / 音频 / 视频 / PDF）。
fn is_valid_acp_media_block(block: &Value) -> bool {
    match block["type"].as_str() {
        Some("image") => {
            block["data"].as_str().is_some_and(|s| !s.is_empty())
                && block["mimeType"]
                    .as_str()
                    .is_some_and(|m| m.starts_with("image/") && m.len() > "image/".len())
        }
        Some("audio") => {
            block["data"].as_str().is_some_and(|s| !s.is_empty())
                && block["mimeType"]
                    .as_str()
                    .is_some_and(|m| m.starts_with("audio/") && m.len() > "audio/".len())
        }
        Some("resource") => {
            let res = &block["resource"];
            res["blob"].as_str().is_some_and(|s| !s.is_empty())
                && res["mimeType"]
                    .as_str()
                    .is_some_and(super::media::is_supported_acp_media_mime)
        }
        _ => false,
    }
}

/// 为已由 `prompt_superseded` 确认接单的引导构造后台晋升匹配器：
/// 有严格匹配凭据时沿用 `Exact`，否则按块提取可选原文与媒体数构造 `Fallback`，
/// 防止前序纯媒体/斜杠命令/同文重复引导落盘时卡死同轮后续引导的晋升。
pub(super) fn promotion_matcher_for_blocks(
    blocks: &[Value],
    exact: Option<&ExpectedInput>,
) -> PromotionMatcher {
    if let Some(expected) = exact {
        return PromotionMatcher::Exact(expected.clone());
    }
    let mut texts = Vec::new();
    let mut media_count = 0usize;
    for block in blocks {
        if block["type"] == "text" {
            if let Some(text) = block["text"].as_str().filter(|s| !s.is_empty()) {
                texts.push(text);
            }
        } else if is_valid_acp_media_block(block) {
            media_count += 1;
        }
    }
    let expected_text = if texts.len() == 1 {
        Some(texts[0].to_owned())
    } else {
        None
    };
    PromotionMatcher::Fallback {
        expected_text,
        media_count,
    }
}

/// 从已写入 `turn["items"]` 的待生效引导条目恢复兜底晋升匹配器（用于前序引导基线超时后由后续引导补全扫描目标）。
pub(super) fn fallback_promotion_matcher_for_item(item: &Value) -> PromotionMatcher {
    let mut texts = Vec::new();
    let mut media_count = 0usize;
    if let Some(parts) = item["content"].as_array() {
        for part in parts {
            match part["type"].as_str() {
                Some("text") => {
                    if let Some(text) = part["text"].as_str().filter(|s| !s.is_empty()) {
                        texts.push(text);
                    }
                }
                Some("image" | "localImage") => {
                    media_count += 1;
                }
                Some("mention") if part["acpMedia"] == true || part["externalAcpMedia"] == true => {
                    media_count += 1;
                }
                _ => {}
            }
        }
    }
    let expected_text = if texts.len() == 1 {
        Some(texts[0].to_owned())
    } else {
        None
    };
    PromotionMatcher::Fallback {
        expected_text,
        media_count,
    }
}

pub(super) fn matchable_input<T: std::borrow::Borrow<Value>>(
    blocks: &[Value],
    turns: &[T],
) -> Option<ExpectedInput> {
    let unavailable = |reason| {
        send_timing::checkpoint("agy_receipt_unavailable", json!({"reason":reason}));
        None
    };
    // 用户要求（2026-12-08 / 2026-12-09）：支持文本+图片/音频/视频/PDF 多模态及斜杠命令的本地转录快速送达核对；
    // 实测官方 `agy acp 1.5.27` 会将 `image`/`audio`/`resource(blob)` 一并落盘至 `USER_INPUT.media`，
    // 纯媒体无正文、多段正文及含 `<USER_REQUEST>` 包装标记的输入仍交由 ACP 事件/终态确认。
    let mut text = None;
    let mut media_count = 0usize;
    for block in blocks {
        match block["type"].as_str() {
            Some("text") => {
                if text.is_some() {
                    return unavailable("multiple_text_blocks");
                }
                text = block["text"].as_str();
            }
            Some("image") => {
                if !is_valid_acp_media_block(block) {
                    return unavailable("invalid_image");
                }
                media_count += 1;
            }
            Some("audio" | "resource") => {
                if !is_valid_acp_media_block(block) {
                    return unavailable("unsupported_block");
                }
                media_count += 1;
            }
            _ => return unavailable("unsupported_block"),
        }
    }
    let Some(prompt_body) = text else {
        return unavailable("no_text");
    };
    if prompt_body.is_empty()
        || prompt_body.len() > READ_LIMIT
        || prompt_body.contains("<USER_REQUEST>")
        || prompt_body.contains("</USER_REQUEST>")
    {
        return unavailable("unmatchable_text");
    }
    let comparable_text =
        super::sides::strip_side_boundary_prefix(prompt_body).unwrap_or(prompt_body);
    // 已完成轮次的旧输入早于基线偏移与 step_index 落盘，可安全复用快速核对；
    // 仍在执行、结果未结案或缺少终态的轮次若存在同文输入，仍由原 ACP 请求确认，不按文字猜归属。
    let ambiguous = turns.iter().any(|turn_item| {
        let turn = turn_item.borrow();
        let tr = elves_protocol_types::TurnRef::new(turn);
        let settled_completed = turn["status"] == "completed"
            && !tr.has_pending_user_item()
            && tr.pending_prompts() == 0;
        if settled_completed {
            return false;
        }
        turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(tr.pending_user_item())
            .any(|item| {
                item["type"] == "userMessage"
                    && item["content"].as_array().is_some_and(|parts| {
                        parts.iter().any(|p| {
                            let part_text = p["text"].as_str();
                            part_text == Some(prompt_body) || part_text == Some(comparable_text)
                        })
                    })
            })
    });
    if ambiguous {
        return unavailable("ambiguous_input");
    }
    Some(ExpectedInput {
        text: prompt_body.to_owned(),
        media_count,
    })
}

impl Source {
    pub fn new(root: PathBuf, product: &str, native: &str, new_session: bool) -> Option<Self> {
        if !root.is_absolute()
            || !super::local_store::valid_app_data_dir(product)
            || !super::local_store::valid_native_id(native)
        {
            return None;
        }
        Some(Self {
            root,
            native: native.to_owned(),
            relative: Path::new(product)
                .join("brain")
                .join(native)
                .join(".system_generated/logs/transcript_full.jsonl"),
            new_session,
        })
    }

    fn open(&self) -> std::io::Result<File> {
        // 固定运行时实际使用的产品目录及 native ID；不跨实例寻找同名文件，不跟随目录链接读取其他文件。
        let path = self.root.join(&self.relative);
        let root = self.root.canonicalize()?;
        if path.canonicalize()? != root.join(&self.relative)
            || !fs::symlink_metadata(&self.root)?.is_dir()
        {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        if !fs::symlink_metadata(&path)?.is_file() {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        File::open(path)
    }

    pub async fn baseline(self, origin: TranscriptOrigin) -> Option<Cursor> {
        let allow_empty = matches!(
            origin,
            TranscriptOrigin::FreshNew | TranscriptOrigin::ForkedFromParent
        );
        let allow_rewind_step_reset = origin == TranscriptOrigin::RewoundInPlace;
        let allow_nonzero_first_step = origin == TranscriptOrigin::ForkedFromParent;
        // WSL 路径不可用时及时降级，不能为了提速反而让普通派发等待慢磁盘。
        let started = Instant::now();
        let timing = send_timing::current();
        let result = tokio::time::timeout(
            BASELINE_TIMEOUT,
            tokio::task::spawn_blocking(move || {
                let unavailable = |reason| {
                    if let Some(timing) = &timing {
                        timing.checkpoint("agy_receipt_unavailable", json!({"reason":reason}));
                    }
                    None
                };
                let (offset, step, anchor) = match self.open() {
                    Ok(mut file) => {
                        let Ok(metadata) = file.metadata() else {
                            return unavailable("baseline_metadata_failed");
                        };
                        let end = metadata.len();
                        if end == 0 && allow_empty && self.new_session {
                            (0, None, vec![])
                        } else {
                            // 先读末尾 8 KiB 满足绝大多数尾部记录，末条记录超长时再扩窗至 READ_LIMIT（256 KiB）。
                            let mut read_tail =
                                |limit: usize| -> Result<(u64, Vec<u8>), &'static str> {
                                    let start = end.saturating_sub(limit as u64);
                                    if file.seek(SeekFrom::Start(start)).is_err() {
                                        return Err("baseline_read_failed");
                                    }
                                    let mut bytes = vec![0; (end - start) as usize];
                                    if file.read_exact(&mut bytes).is_err() {
                                        return Err("baseline_read_failed");
                                    }
                                    Ok((start, bytes))
                                };
                            let (mut start, mut bytes) = match read_tail(BASELINE_FAST_TAIL_BYTES) {
                                Ok(pair) => pair,
                                Err(reason) => return unavailable(reason),
                            };
                            let Some(mut rows) = bytes.strip_suffix(b"\n") else {
                                return unavailable("baseline_incomplete");
                            };
                            let mut last = rows.rsplit(|&b| b == b'\n').next()?;
                            if start > 0 && last.len() == rows.len() {
                                match read_tail(READ_LIMIT) {
                                    Ok(pair) => {
                                        start = pair.0;
                                        bytes = pair.1;
                                    }
                                    Err(reason) => return unavailable(reason),
                                }
                                rows = match bytes.strip_suffix(b"\n") {
                                    Some(stripped) => stripped,
                                    None => return unavailable("baseline_incomplete"),
                                };
                                last = rows.rsplit(|&b| b == b'\n').next()?;
                                if start > 0 && last.len() == rows.len() {
                                    return unavailable("baseline_record_too_large");
                                }
                            }
                            let Some(step) = serde_json::from_slice::<Value>(last)
                                .ok()
                                .and_then(|row| row["step_index"].as_u64())
                            else {
                                return unavailable("baseline_missing_step");
                            };
                            let anchor = bytes[bytes.len().saturating_sub(ANCHOR_BYTES)..].to_vec();
                            (end, Some(step), anchor)
                        }
                    }
                    // 只有本运行时刚创建的空会话允许没有基线；恢复的旧会话缺历史时不能误认后来回放的记录。
                    Err(e)
                        if e.kind() == std::io::ErrorKind::NotFound
                            && allow_empty
                            && self.new_session =>
                    {
                        (0, None, vec![])
                    }
                    Err(_) => return unavailable("baseline_open_failed"),
                };
                Some(Cursor {
                    source: self,
                    offset,
                    step,
                    anchor,
                    allow_rewind_step_reset,
                    allow_nonzero_first_step,
                    skip_initial_user_once: None,
                })
            }),
        )
        .await;
        let reason = match &result {
            Ok(Ok(Some(_))) => "ready",
            Ok(Ok(None)) => "unavailable",
            Ok(Err(_)) => "worker_failed",
            Err(_) => "budget_exhausted",
        };
        send_timing::checkpoint(
            "agy_receipt_baseline",
            json!({
                "reason":reason,"durationMs":started.elapsed().as_millis() as u64
            }),
        );
        result.ok()?.ok()?
    }
}

#[derive(Clone)]
pub(super) struct Cursor {
    source: Source,
    offset: u64,
    step: Option<u64>,
    anchor: Vec<u8>,
    allow_rewind_step_reset: bool,
    /// `session/fork` 产生的分支/侧边会话首条自有消息从父会话 `step_index` 续编（通常 `> 0`），
    /// 仅在文件尚空（`previous.is_none()`）且为本次追加首条 `USER_INPUT` 时放行非零起始步骤号；
    /// 全新 `session/new` 仍严格要求首条为 `step_index == 0`。
    allow_nonzero_first_step: bool,
    /// 首轮转录尚未建盘即发起运行中引导时，后台晋升游标从 offset=0 起扫；
    /// 仅允许按本轮初始输入的文本与图片数精确跳过 1 次本轮初始 `USER_INPUT`（避免首轮记录阻断引导晋升或被通配窃取），
    /// 仍拒绝盲跳过未知外部输入。
    skip_initial_user_once: Option<InitialTurnInput>,
}

impl Cursor {
    pub(super) fn is_uninitialized_empty(&self) -> bool {
        self.offset == 0 && self.step.is_none()
    }

    pub(super) fn allow_skip_initial_turn_user_once(&mut self, initial: Option<InitialTurnInput>) {
        if self.is_uninitialized_empty() {
            self.skip_initial_user_once = initial.filter(|info| {
                info.text.as_deref().is_some_and(|s| !s.is_empty()) || info.media_count > 0
            });
        }
    }

    fn matches_initial_turn_user_row(&self, row: &Value, initial: &InitialTurnInput) -> bool {
        if row["type"] != "USER_INPUT"
            || row["source"] != "USER_EXPLICIT"
            || row["status"] != "DONE"
            || !self.media_matches(row, initial.media_count)
        {
            return false;
        }
        let raw = row["content"].as_str().unwrap_or("");
        let extracted = raw
            .strip_prefix("<USER_REQUEST>\n")
            .and_then(|s| s.split_once("\n</USER_REQUEST>"))
            .map(|(body, _)| {
                if initial.strip_side_boundary {
                    super::sides::strip_side_boundary_prefix(body).unwrap_or(body)
                } else {
                    body
                }
            });
        match initial.text.as_deref() {
            Some(text) if text.trim_start().starts_with('/') => {
                extracted.is_some_and(|body| body == text || !body.trim().is_empty())
                    || !raw.trim().is_empty()
            }
            Some(text) => extracted.is_some_and(|body| body == text),
            None => {
                // 首轮纯媒体无文本：要求媒体数量/归属匹配且无非空用户文本。
                initial.media_count > 0 && extracted.is_none_or(|body| body.trim().is_empty())
            }
        }
    }

    // Some(false) 表示证据有歧义，立即退出快速路径，不再跳过可疑记录继续寻找同名输入。
    #[cfg(test)]
    fn inspect(&self, expected: &ExpectedInput, since: u64) -> Option<bool> {
        self.inspect_input(expected, since, false)
    }

    fn media_matches(&self, row: &Value, expected_media: usize) -> bool {
        let media = match row.get("media") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(items)) => items.as_slice(),
            Some(_) => return false,
        };
        if media.len() != expected_media {
            return false;
        }
        if expected_media == 0 {
            return true;
        }
        // 官方 agy CLI 保存大图或媒体时可能规范化格式（如 PNG 转为 JPEG、audio/m4a 与 audio/mp4），
        // 因此校验媒体总数、合法多模态 MIME（image/* / audio/* / video/* / application/pdf）
        // 及落盘路径归属本会话 `.user_uploaded/` 目录，不按原始字节或源 MIME 误拒。
        let needle = format!("/brain/{}/.user_uploaded/", self.source.native);
        media.iter().all(|entry| {
            let mime_ok = entry["mime_type"]
                .as_str()
                .is_some_and(super::media::is_supported_acp_media_mime);
            let uri_ok = entry["uri"].as_str().is_some_and(|uri| {
                let normalized = uri.replace('\\', "/");
                !normalized.contains("/../")
                    && !normalized.ends_with("/..")
                    && normalized.contains(&needle)
                    && !normalized.ends_with(&needle)
            });
            mime_ok && uri_ok
        })
    }

    fn matches_user_input_row(
        &self,
        row: &Value,
        expected: &ExpectedInput,
        since: u64,
    ) -> Option<u64> {
        let created = row["created_at"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .and_then(|t| u64::try_from(t.timestamp()).ok())?;
        // 官方转录按整秒记时，身份依赖已核对的追加位置、用户角色、完整正文和媒体归属，不能只按时刻或子串匹配。
        if row["type"] != "USER_INPUT"
            || row["source"] != "USER_EXPLICIT"
            || row["status"] != "DONE"
            || created < since / 1000
            || created > elves_core::now_ms() / 1000
            || !self.media_matches(row, expected.media_count)
            || !row["content"].as_str().is_some_and(|raw| {
                raw.strip_prefix("<USER_REQUEST>\n")
                    .and_then(|s| s.split_once("\n</USER_REQUEST>"))
                    .is_some_and(|(body, rest)| {
                        if body != expected.text {
                            return false;
                        }
                        if rest.is_empty() {
                            return true;
                        }
                        // `<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>` 内部可能包含展开后的技能/规则文档，
                        // 其中若出现示例性的 `<USER_REQUEST>` 字样不应误拒；仍须确保闭合标签外的尾随内容不含额外请求块。
                        let Some(after_open) = rest.strip_prefix("\n<ADDITIONAL_METADATA>") else {
                            return false;
                        };
                        let tail = after_open
                            .rsplit_once("</ADDITIONAL_METADATA>")
                            .map_or(after_open, |(_, after_close)| after_close);
                        !tail.contains("</USER_REQUEST>") && !tail.contains("<USER_REQUEST>")
                    })
            })
        {
            return None;
        }
        Some(created)
    }

    fn matches_fallback_promotion_row(
        &self,
        row: &Value,
        expected_text: Option<&str>,
        media_count: usize,
        dispatched_at: u64,
    ) -> bool {
        let Some(created) = row["created_at"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .and_then(|t| u64::try_from(t.timestamp()).ok())
        else {
            return false;
        };
        if row["type"] != "USER_INPUT"
            || row["source"] != "USER_EXPLICIT"
            || row["status"] != "DONE"
            || created < dispatched_at / 1000
            || created > elves_core::now_ms() / 1000
            || !self.media_matches(row, media_count)
        {
            return false;
        }
        let raw = row["content"].as_str().unwrap_or("");
        let extracted = raw
            .strip_prefix("<USER_REQUEST>\n")
            .and_then(|s| s.split_once("\n</USER_REQUEST>"))
            .map(|(body, _)| body);
        match expected_text {
            Some(text) if text.trim_start().starts_with('/') => {
                // 斜杠命令在个别场景下可能被官方 CLI 展开为模板提示词，要求存在非空请求正文且媒体与时间窗匹配。
                extracted.is_some_and(|body| !body.trim().is_empty()) || !raw.trim().is_empty()
            }
            Some(text) => extracted.is_some_and(|body| {
                body == text || super::sides::strip_side_boundary_prefix(body) == Some(text)
            }),
            None => {
                // 纯媒体或多段正文：校验至少有媒体或非空正文归属本轮派发时间窗。
                media_count > 0 || !raw.trim().is_empty()
            }
        }
    }

    fn matches_promotion_target(&self, row: &Value, target: &PendingSteeringTarget) -> bool {
        match &target.matcher {
            PromotionMatcher::Exact(expected) => self
                .matches_user_input_row(row, expected, target.dispatched_at)
                .is_some(),
            PromotionMatcher::Fallback {
                expected_text,
                media_count,
            } => self.matches_fallback_promotion_row(
                row,
                expected_text.as_deref(),
                *media_count,
                target.dispatched_at,
            ),
        }
    }

    fn advance_line(&mut self, line: &[u8], step: u64) {
        let line_with_nl_len = line.len() + 1;
        self.offset = self.offset.saturating_add(line_with_nl_len as u64);
        self.step = Some(step);
        if line_with_nl_len >= ANCHOR_BYTES {
            let tail_start = line.len().saturating_sub(ANCHOR_BYTES - 1);
            let mut next = Vec::with_capacity(ANCHOR_BYTES);
            next.extend_from_slice(&line[tail_start..]);
            next.push(b'\n');
            self.anchor = next;
        } else {
            let keep_prev = (ANCHOR_BYTES - line_with_nl_len).min(self.anchor.len());
            let prev_start = self.anchor.len().saturating_sub(keep_prev);
            let mut next = Vec::with_capacity(keep_prev + line_with_nl_len);
            next.extend_from_slice(&self.anchor[prev_start..]);
            next.extend_from_slice(line);
            next.push(b'\n');
            self.anchor = next;
        }
    }

    /// 供已由 `prompt_superseded` 确认接单的待生效引导使用：
    /// 持续滚动推进游标跳过慢步骤产出的任意大小非 `USER_INPUT` 记录，直到观察到对应 `USER_INPUT` 完整落盘后触发原地晋升。
    pub(super) fn inspect_steering_promotion(
        &mut self,
        targets: &[PendingSteeringTarget],
    ) -> PromotionScan {
        if targets.is_empty() {
            return PromotionScan::Stop;
        }
        match fs::symlink_metadata(self.source.root.join(&self.source.relative)) {
            Ok(meta) if !meta.is_file() => return PromotionScan::Stop,
            Ok(meta) if meta.len() == self.offset => return PromotionScan::Pending,
            Ok(meta) if meta.len() < self.offset => return PromotionScan::Stop,
            Err(e) if self.offset == 0 && e.kind() == std::io::ErrorKind::NotFound => {
                return PromotionScan::Pending;
            }
            Err(_) => return PromotionScan::Stop,
            Ok(_) => {}
        }
        let mut file = match self.source.open() {
            Ok(file) => file,
            Err(e) if self.offset == 0 && e.kind() == std::io::ErrorKind::NotFound => {
                return PromotionScan::Pending;
            }
            Err(_) => return PromotionScan::Stop,
        };
        let Ok(end) = file.metadata().map(|m| m.len()) else {
            return PromotionScan::Stop;
        };
        if end < self.offset {
            return PromotionScan::Stop;
        }
        let delta = end - self.offset;
        if delta == 0 {
            return PromotionScan::Pending;
        }
        let to_read = delta.min(PROMOTION_SCAN_LIMIT as u64) as usize;
        if file
            .seek(SeekFrom::Start(self.offset - self.anchor.len() as u64))
            .is_err()
        {
            return PromotionScan::Stop;
        }
        let mut bytes = vec![0; self.anchor.len() + to_read];
        if file.read_exact(&mut bytes).is_err() {
            return PromotionScan::Stop;
        }
        let Some(appended) = bytes.strip_prefix(self.anchor.as_slice()) else {
            return PromotionScan::Stop;
        };
        let Some(last_nl) = appended.iter().rposition(|&b| b == b'\n') else {
            // 单行超过扫描上限防 OOM；未达上限仅是半行尚未写完，留待下轮重试。
            return if delta > PROMOTION_SCAN_LIMIT as u64 {
                PromotionScan::Stop
            } else {
                PromotionScan::Pending
            };
        };
        let complete = &appended[..last_nl];
        let mut matched_ids: Vec<String> = Vec::new();
        for line in complete.split(|&b| b == b'\n') {
            let Ok(row) = serde_json::from_slice::<Value>(line) else {
                return if matched_ids.is_empty() {
                    PromotionScan::Stop
                } else {
                    PromotionScan::Matched(matched_ids)
                };
            };
            let Some(step) = row["step_index"].as_u64() else {
                return if matched_ids.is_empty() {
                    PromotionScan::Stop
                } else {
                    PromotionScan::Matched(matched_ids)
                };
            };
            let first_forked_step_ok = self.step.is_none() && self.allow_nonzero_first_step;
            if self.step.is_some_and(|s| step <= s)
                || (self.step.is_none() && step != 0 && !first_forked_step_ok)
            {
                return if matched_ids.is_empty() {
                    PromotionScan::Stop
                } else {
                    PromotionScan::Matched(matched_ids)
                };
            }
            if row["type"] != "USER_INPUT" {
                self.advance_line(line, step);
                continue;
            }
            // 若游标从首轮未建盘空文件（offset=0）起扫，文件首条 USER_INPUT 必属本轮初始输入：
            // 必须在三层引导匹配之前先行精确消费，杜绝 Pass 2/3 通配（斜杠/纯图片/同文 Fallback）窃取首轮输入造成假晋升。
            if let Some(initial) = self.skip_initial_user_once.as_ref() {
                if self.matches_initial_turn_user_row(&row, initial) {
                    self.skip_initial_user_once = None;
                    self.advance_line(line, step);
                    continue;
                }
                return if matched_ids.is_empty() {
                    PromotionScan::Stop
                } else {
                    PromotionScan::Matched(matched_ids)
                };
            }
            // 三层严格优先级匹配：
            // 1) Exact 严格全文匹配（含原样落盘的普通文本与斜杠命令）；
            // 2) 非斜杠 Fallback 精确文本匹配（如与前序同文而降级的普通文本引导，避免被斜杠通配窃取）；
            // 3) 宽泛通配匹配（纯图片/多段正文 Fallback，以及被官方 CLI 展开 `<USER_REQUEST>` 的斜杠命令）。
            let hit = targets
                .iter()
                .find(|target| {
                    matches!(target.matcher, PromotionMatcher::Exact(_))
                        && !matched_ids.iter().any(|id| id == &target.item_id)
                        && self.matches_promotion_target(&row, target)
                })
                .or_else(|| {
                    targets.iter().find(|target| {
                        !matched_ids.iter().any(|id| id == &target.item_id)
                            && matches!(
                                &target.matcher,
                                PromotionMatcher::Fallback {
                                    expected_text: Some(text),
                                    ..
                                } if !text.trim_start().starts_with('/')
                            )
                            && self.matches_promotion_target(&row, target)
                    })
                })
                .or_else(|| {
                    targets.iter().find(|target| {
                        if matched_ids.iter().any(|id| id == &target.item_id) {
                            return false;
                        }
                        match &target.matcher {
                            PromotionMatcher::Fallback {
                                expected_text: Some(text),
                                ..
                            } if !text.trim_start().starts_with('/') => false,
                            PromotionMatcher::Fallback { .. } => {
                                self.matches_promotion_target(&row, target)
                            }
                            PromotionMatcher::Exact(expected)
                                if expected.text.trim_start().starts_with('/') =>
                            {
                                self.matches_fallback_promotion_row(
                                    &row,
                                    Some(expected.text.as_str()),
                                    expected.media_count,
                                    target.dispatched_at,
                                )
                            }
                            PromotionMatcher::Exact(_) => false,
                        }
                    })
                });
            if let Some(target) = hit {
                matched_ids.push(target.item_id.clone());
                self.advance_line(line, step);
            } else {
                return if matched_ids.is_empty() {
                    PromotionScan::Stop
                } else {
                    PromotionScan::Matched(matched_ids)
                };
            }
        }
        if matched_ids.is_empty() {
            PromotionScan::Pending
        } else {
            PromotionScan::Matched(matched_ids)
        }
    }

    #[cfg(test)]
    fn inspect_input(&self, expected: &ExpectedInput, since: u64, steering: bool) -> Option<bool> {
        self.inspect_input_observed(expected, since, steering, None)
    }

    fn inspect_input_observed(
        &self,
        expected: &ExpectedInput,
        since: u64,
        steering: bool,
        timing: Option<&Collector>,
    ) -> Option<bool> {
        let reject = |reason| {
            if let Some(timing) = timing {
                timing.checkpoint("agy_transcript_rejected", json!({"reason":reason}));
            }
            Some(false)
        };
        // 常见的“还没落盘”只读一次元数据；文件增长才打开并校验路径与原末尾，避免反复读取 WSL 文件。
        match fs::symlink_metadata(self.source.root.join(&self.source.relative)) {
            Ok(meta) if !meta.is_file() => return reject("not_regular_file"),
            Ok(meta) if meta.len() == self.offset => return None,
            Err(e) if self.offset == 0 && e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(_) => return reject("metadata_failed"),
            Ok(meta) => {
                // 首次增长在元数据返回时记录，不能等路径校验/读取完成后才打点，否则慢 WSL 读取会混入原生等待。
                if meta.len() > self.offset
                    && let Some(timing) = timing
                {
                    timing.checkpoint("agy_transcript_changed", json!({
                        "deltaBytes":meta.len().checked_sub(self.offset),"baselineStep":self.step
                    }));
                }
            }
        }
        let mut file = match self.source.open() {
            Ok(file) => file,
            Err(e) if self.offset == 0 && e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(_) => return reject("open_failed"),
        };
        let end = file.metadata().ok()?.len();
        let Some(delta) = end
            .checked_sub(self.offset)
            .filter(|&n| n <= READ_LIMIT as u64)
        else {
            return reject("delta_out_of_range");
        };
        if delta == 0 {
            return None;
        }
        file.seek(SeekFrom::Start(self.offset - self.anchor.len() as u64))
            .ok()?;
        let mut bytes = vec![0; self.anchor.len() + delta as usize];
        file.read_exact(&mut bytes).ok()?;
        let Some(appended) = bytes.strip_prefix(self.anchor.as_slice()) else {
            return reject("history_rewritten");
        };
        // 同次写入可能分段。不要消费半行；多条用户输入、步骤回退、历史重写均不能按正文猜归属。
        if !appended.ends_with(b"\n") {
            if let Some(timing) = timing {
                timing.checkpoint("agy_transcript_pending", json!({"reason":"partial_record"}));
            }
            return None;
        }
        let mut matched = false;
        let mut matched_step = None;
        let mut matched_created = None;
        let mut previous = self.step;
        let mut first_row = true;
        for line in appended[..appended.len() - 1].split(|&b| b == b'\n') {
            let Ok(row) = serde_json::from_slice::<Value>(line) else {
                return reject("invalid_record");
            };
            let Some(step) = row["step_index"].as_u64() else {
                return reject("missing_step");
            };
            // 多轮原位 `/rewind` 后首次重发会复用被回退轮次的较低 step_index（step > 0）；
            // 仅在显式标记 allow_rewind_step_reset 且为本次追加首条 USER_INPUT 时放行步骤号回落，
            // 仍须通过锚点、时间戳、媒体与完整正文核对，且后续行恢复严格递增校验。
            let rewind_reset_allowed = first_row
                && !steering
                && self.allow_rewind_step_reset
                && row["type"] == "USER_INPUT"
                && step > 0;
            // `session/fork` 创建的分支/侧边会话在首条自有消息前尚无转录文件（previous=None），
            // 官方 `agy` 落盘的首行会沿用父会话步骤号（如 step=24 而非 0）；仅在显式标记
            // allow_nonzero_first_step 且为文件首行 USER_INPUT 时放行，后续行仍严格递增。
            let forked_first_step_allowed = first_row
                && !steering
                && self.allow_nonzero_first_step
                && previous.is_none()
                && row["type"] == "USER_INPUT";
            if !rewind_reset_allowed
                && !forked_first_step_allowed
                && (previous.is_some_and(|s| step <= s) || previous.is_none() && step != 0)
            {
                return reject("non_increasing_step");
            }
            first_row = false;
            previous = Some(step);
            if !matched {
                // 用户要求运行中引导收到即确认：原任务仍可追加模型/工具记录，
                // 只跳过明确的 MODEL 记录；其他用户输入、缺失角色或不完整输入不能冒充本条引导。
                if steering
                    && row["source"] == "MODEL"
                    && row["type"]
                        .as_str()
                        .is_some_and(|kind| !kind.is_empty() && kind != "USER_INPUT")
                {
                    continue;
                }
                let Some(created) = self.matches_user_input_row(&row, expected, since) else {
                    return reject("input_mismatch");
                };
                matched = true;
                matched_step = Some(step);
                matched_created = Some(created * 1000);
            } else if row["type"] == "USER_INPUT" {
                return reject("another_user_input");
            }
        }
        if matched && let Some(timing) = timing {
            // 原生 created_at 只有整秒精度；独立记录，禁止用它伪造毫秒级落盘/CLI 接收时刻。
            timing.checkpoint("agy_transcript_matched", json!({
                "deltaBytes":delta,"nativeStep":matched_step,"nativeCreatedAtMs":matched_created,
                "nativeTimestampResolutionMs":1000
            }));
        }
        if steering && !matched {
            None
        } else {
            Some(matched)
        }
    }

    pub async fn observe(self, expected: ExpectedInput, since: u64) -> bool {
        self.observe_input(expected, since, false).await
    }

    pub async fn observe_steering(self, expected: ExpectedInput, since: u64) -> bool {
        self.observe_input(expected, since, true).await
    }

    async fn observe_input(self, expected: ExpectedInput, since: u64, steering: bool) -> bool {
        let mut state = (self, expected);
        let timing = send_timing::current();
        let mut polls = 0u64;
        loop {
            // 调用方限定本条消息的观察期；收到对应 RPC 终态后立即取消，不增加原生查询或重发。
            tokio::time::sleep(Duration::from_millis(200)).await;
            polls += 1;
            let probe_timing = timing.clone();
            let Ok((back, result)) = tokio::task::spawn_blocking(move || {
                let started = Instant::now();
                let result = state.0.inspect_input_observed(
                    &state.1,
                    since,
                    steering,
                    probe_timing.as_deref(),
                );
                if let Some(timing) = probe_timing {
                    timing.add_stage_duration("agyTranscriptReadMs", started.elapsed());
                }
                (state, result)
            })
            .await
            else {
                send_timing::checkpoint(
                    "agy_transcript_rejected",
                    json!({"reason":"worker_failed"}),
                );
                return false;
            };
            if let Some(confirmed) = result {
                send_timing::checkpoint(
                    "agy_transcript_probe_finished",
                    json!({"ok":confirmed,"polls":polls}),
                );
                return confirmed;
            }
            state = back;
        }
    }
}

/// 发送与引导共用观察预算，日志仅说明证据路径，不把超时或写入管道视为送达。
/// 当调用方已经观测到 stdin 写入完成时传入 `written = None`（供运行中引导与前序让位信号并行竞速使用）。
pub(super) async fn verify(
    proof: Option<(Cursor, ExpectedInput)>,
    written: Option<tokio::sync::oneshot::Receiver<()>>,
    since: u64,
    steering: bool,
) -> bool {
    let Some((cursor, expected)) = proof else {
        send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason":"no_baseline"}));
        return false;
    };
    let _stage = send_timing::stage("agyTranscriptWaitMs");
    let result = tokio::time::timeout(Duration::from_secs(15), async {
        if let Some(written) = written
            && written.await.is_err()
        {
            send_timing::checkpoint(
                "agy_transcript_rejected",
                json!({"reason":"write_not_observed"}),
            );
            return false;
        }
        if steering {
            cursor.observe_steering(expected, since).await
        } else {
            cursor.observe(expected, since).await
        }
    })
    .await;
    let reason = match &result {
        Ok(true) => "matched",
        Ok(false) => "unverified",
        Err(_) => "budget_exhausted",
    };
    send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason":reason}));
    result.unwrap_or(false)
}

/// 核对本地转录回执，并在命中后确认所属会话运行时仍存活且未被替换。
#[allow(clippy::too_many_arguments)]
pub(super) async fn verify_if_runtime_alive(
    proof: Option<(Cursor, ExpectedInput)>,
    written: Option<tokio::sync::oneshot::Receiver<()>>,
    since: u64,
    steering: bool,
    runtimes: &tokio::sync::Mutex<HashMap<String, Arc<super::ActiveRuntime>>>,
    thread_id: &str,
    runtime: &Arc<super::ActiveRuntime>,
) -> bool {
    let matched = verify(proof, written, since, steering).await;
    matched
        && runtime.client.is_live()
        && runtimes
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|current| Arc::ptr_eq(current, runtime))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn text_input(text: &str) -> ExpectedInput {
        ExpectedInput {
            text: text.into(),
            media_count: 0,
        }
    }

    #[tokio::test]
    async fn agy_steering_receipt_allows_model_interleaving_but_not_another_input() {
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n";
        fs::write(&path, base).unwrap();
        let cursor = source.baseline(TranscriptOrigin::Existing).await.unwrap();
        let now = elves_core::now_ms();
        let model = json!({"step_index":6,"source":"MODEL","type":"GENERIC","status":"DONE"});
        let input = json!({"step_index":7,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
            "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n引导内容\n</USER_REQUEST>"});
        let expected = text_input("引导内容");
        fs::write(&path, format!("{base}{model}\n")).unwrap();
        assert_eq!(cursor.inspect_input(&expected, now, true), None);
        fs::write(&path, format!("{base}{model}\n{input}\n")).unwrap();
        assert_eq!(cursor.inspect_input(&expected, now, true), Some(true));
        assert_eq!(
            cursor.inspect(&expected, now),
            Some(false),
            "普通发送仍不跳过额外记录"
        );
        for other in [
            json!({"step_index":6,"type":"GENERIC"}),
            json!({"step_index":6,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
                "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n另一条\n</USER_REQUEST>"}),
        ] {
            fs::write(&path, format!("{base}{other}\n{input}\n")).unwrap();
            assert_eq!(cursor.inspect_input(&expected, now, true), Some(false));
        }
    }

    #[test]
    fn agy_input_receipt_matches_images_and_completed_repeats_but_blocks_ambiguous_inputs() {
        let text = json!({"type":"text","text":"继续"});
        let img = json!({"type":"image","data":"fixture","mimeType":"image/png"});
        let item = json!({"type":"userMessage","content":[text.clone()]});
        assert_eq!(
            matchable_input(std::slice::from_ref(&text), &[] as &[Value]),
            Some(ExpectedInput {
                text: "继续".into(),
                media_count: 0
            })
        );
        // 带图片/音频/视频/PDF 消息与单独/句首 `/` 斜杠命令、`/skill`（含带引用）均允许走严格原文快速核对；
        // 纯媒体、非法媒体块、多段正文及含 `<USER_REQUEST>` 包装标记仍不走快速路径。
        assert_eq!(
            matchable_input(&[text.clone(), img.clone(), img.clone()], &[] as &[Value]),
            Some(ExpectedInput {
                text: "继续".into(),
                media_count: 2
            })
        );
        let audio = json!({"type":"audio","data":"fixture","mimeType":"audio/mpeg"});
        let video = json!({"type":"resource","resource":{"uri":"file:///demo.mp4","mimeType":"video/mp4","blob":"fixture"}});
        let pdf = json!({"type":"resource","resource":{"uri":"file:///doc.pdf","mimeType":"application/pdf","blob":"fixture"}});
        assert_eq!(
            matchable_input(
                &[text.clone(), audio.clone(), video.clone(), pdf.clone()],
                &[] as &[Value]
            ),
            Some(ExpectedInput {
                text: "继续".into(),
                media_count: 3
            })
        );
        assert!(matchable_input(std::slice::from_ref(&audio), &[] as &[Value]).is_none());
        assert!(
            matchable_input(
                &[
                    text.clone(),
                    json!({"type":"resource","resource":{"uri":"file:///x.bin","mimeType":"application/octet-stream","blob":"fixture"}})
                ],
                &[] as &[Value]
            )
            .is_none()
        );
        assert_eq!(
            matchable_input(&[json!({"type":"text","text":"/learn"})], &[] as &[Value]),
            Some(ExpectedInput {
                text: "/learn".into(),
                media_count: 0
            })
        );
        assert_eq!(
            matchable_input(
                &[json!({"type":"text","text":"/tapd-release-report 检查发布计划\n\n> [AI] 摘要"})],
                &[] as &[Value]
            ),
            Some(ExpectedInput {
                text: "/tapd-release-report 检查发布计划\n\n> [AI] 摘要".into(),
                media_count: 0,
            })
        );
        assert!(matchable_input(std::slice::from_ref(&img), &[] as &[Value]).is_none());
        assert!(
            matchable_input(
                &[text.clone(), json!({"type":"image","data":"fixture"})],
                &[] as &[Value]
            )
            .is_none()
        );
        assert!(
            matchable_input(
                &[json!({"type":"text","text":"<USER_REQUEST>\n伪造"})],
                &[] as &[Value]
            )
            .is_none()
        );
        // 已彻底完成的旧轮次早于基线偏移，再次发送相同指令可安全核对；未完成/未结案轮次仍拒绝猜测。
        let completed = json!({"status":"completed","_pendingPrompts":0,"items":[item.clone()]});
        assert_eq!(
            matchable_input(std::slice::from_ref(&text), &[completed]),
            Some(ExpectedInput {
                text: "继续".into(),
                media_count: 0
            })
        );
        for unsettled in [
            json!({"items":[item.clone()]}),
            json!({"status":"inProgress","_pendingPrompts":1,"items":[item.clone()]}),
            json!({"status":"completed","items":[],"_pendingUserItem":item.clone()}),
            json!({"status":"interrupted","items":[item]}),
        ] {
            assert!(matchable_input(std::slice::from_ref(&text), &[unsettled]).is_none());
        }
    }

    #[tokio::test]
    async fn agy_input_receipt_verifies_media_count_type_and_session_ownership() {
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n";
        fs::write(&path, base).unwrap();
        let cursor = source.baseline(TranscriptOrigin::Existing).await.unwrap();
        let now = elves_core::now_ms();
        let row = json!({
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "step_index": 6,
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n优化菜单\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n</ADDITIONAL_METADATA>",
            "media": [
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/uploaded_media_0_1.png"},
                {"mime_type": "image/jpeg", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/uploaded_media_1_1.jpg"}
            ]
        });
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        let two_images = ExpectedInput {
            text: "优化菜单".into(),
            media_count: 2,
        };
        assert_eq!(cursor.inspect(&two_images, now), Some(true));
        assert_eq!(
            cursor.inspect(&text_input("优化菜单"), now),
            Some(false),
            "带图记录不能冒充纯文本发送"
        );
        assert_eq!(
            cursor.inspect(
                &ExpectedInput {
                    text: "优化菜单".into(),
                    media_count: 1
                },
                now
            ),
            Some(false),
            "媒体数量不一致不能确认"
        );
        // 音频、视频与 PDF 媒体同样按数量、合法多模态 MIME 与 .user_uploaded 会话归属校验通过。
        let mut multi_media = row.clone();
        multi_media["media"] = json!([
            {"mime_type": "audio/mpeg", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/voice.mp3"},
            {"mime_type": "video/mp4", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/clip.mp4"},
            {"mime_type": "application/pdf", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/spec.pdf"}
        ]);
        fs::write(&path, format!("{base}{multi_media}\n")).unwrap();
        assert_eq!(
            cursor.inspect(
                &ExpectedInput {
                    text: "优化菜单".into(),
                    media_count: 3
                },
                now
            ),
            Some(true)
        );
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        for bad_media in [
            json!([]),
            json!([
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/other/.user_uploaded/a.png"},
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/b.png"}
            ]),
            json!([
                {"mime_type": "application/octet-stream", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/a.bin"},
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/b.png"}
            ]),
            json!([
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/../evil.png"},
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/b.png"}
            ]),
        ] {
            let mut changed = row.clone();
            changed["media"] = bad_media;
            fs::write(&path, format!("{base}{changed}\n")).unwrap();
            assert_eq!(cursor.inspect(&two_images, now), Some(false));
        }
    }

    #[tokio::test]
    async fn agy_input_receipt_requires_unambiguous_new_complete_native_record() {
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", true).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        assert!(
            source
                .clone()
                .baseline(TranscriptOrigin::Existing)
                .await
                .is_none(),
            "旧会话缺文件不允许从零核对"
        );
        let fresh = source
            .clone()
            .baseline(TranscriptOrigin::FreshNew)
            .await
            .unwrap();
        let forked_fresh = source
            .clone()
            .baseline(TranscriptOrigin::ForkedFromParent)
            .await
            .unwrap();
        let base = "{\"step_index\":5,\"type\":\"GENERIC\"}\n";
        fs::write(&path, base).unwrap();
        let cursor = source
            .clone()
            .baseline(TranscriptOrigin::Existing)
            .await
            .unwrap();
        let rewind_cursor = source
            .baseline(TranscriptOrigin::RewoundInPlace)
            .await
            .unwrap();
        let now = elves_core::now_ms();
        let rewound_row = json!({"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","step_index":2,
            "created_at":chrono::Utc::now().to_rfc3339(), "content":"<USER_REQUEST>\n编辑重发\n</USER_REQUEST>"});
        fs::write(&path, format!("{base}{rewound_row}\n")).unwrap();
        assert_eq!(
            cursor.inspect(&text_input("编辑重发"), now),
            Some(false),
            "普通发送仍拒绝步骤号回退"
        );
        assert_eq!(
            rewind_cursor.inspect(&text_input("编辑重发"), now),
            Some(true),
            "原位 /rewind 后首次重发允许步骤号回退到 step > 0"
        );
        fs::write(&path, base).unwrap();
        let row = json!({"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","step_index":6,
            "created_at":chrono::Utc::now().to_rfc3339(), "content":"<USER_REQUEST>\n完整内容\n</USER_REQUEST>"});
        let expected = text_input("完整内容");
        assert_eq!(cursor.inspect(&expected, now), None, "基线本身不是接收证据");
        fs::write(&path, format!("{base}{row}")).unwrap();
        assert_eq!(cursor.inspect(&expected, now), None, "不能读半行");
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        assert_eq!(cursor.inspect(&expected, now), Some(true));
        assert_eq!(cursor.inspect(&text_input("内容"), now), Some(false));
        assert_eq!(
            fresh.inspect(&expected, now),
            Some(false),
            "全新 session/new 不认非零起始步骤"
        );
        // `session/fork` 创建的分支/侧边会话首条自有消息从父会话 step_index 续编（如 step=24），允许首行非零。
        let forked_row = json!({
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "step_index": 24,
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n/learn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n/learn is a [Slash Command]:\n<LEARN>...</LEARN>\n</ADDITIONAL_METADATA>",
        });
        fs::write(&path, format!("{forked_row}\n")).unwrap();
        assert_eq!(
            fresh.inspect(&text_input("/learn"), now),
            Some(false),
            "普通新会话仍拒绝 step=24"
        );
        assert_eq!(
            forked_fresh.inspect(&text_input("/learn"), now),
            Some(true),
            "分支/侧边会话首条自有斜杠消息应通过 step=24 严格原文核对"
        );
        // 后续行仍须严格递增（即使首行放行了非零起始步）。
        let dup_step_follow = json!({
            "step_index": 24,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
        });
        fs::write(&path, format!("{forked_row}\n{dup_step_follow}\n")).unwrap();
        assert_eq!(
            forked_fresh.inspect(&text_input("/learn"), now),
            Some(false),
            "分支首行之后非递增步骤仍必须拒绝"
        );
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        for (key, value) in [
            ("source", json!("MODEL")),
            ("step_index", json!(5)),
            ("type", json!("SYSTEM_MESSAGE")),
            ("status", json!("ERROR")),
            ("created_at", json!("2001-01-01T00:00:00Z")),
            (
                "content",
                json!("<USER_REQUEST>\n完整内容\n</USER_REQUEST>\n篡改"),
            ),
        ] {
            let mut changed = row.clone();
            changed[key] = value;
            fs::write(&path, format!("{base}{changed}\n")).unwrap();
            assert_eq!(cursor.inspect(&expected, now), Some(false), "{key}");
        }
        let mut second = row.clone();
        second["step_index"] = json!(7);
        fs::write(&path, format!("{base}{row}\n{second}\n")).unwrap();
        assert_eq!(
            cursor.inspect(&expected, now),
            Some(false),
            "多条新输入不猜归属"
        );
        fs::write(&path, format!("{}{row}\n", base.replace('5', "4"))).unwrap();
        assert_eq!(
            cursor.inspect(&expected, now),
            Some(false),
            "即使长度相同也不能跨历史改写"
        );
        let mut first = row;
        first["step_index"] = json!(0);
        fs::write(&path, format!("{first}\n")).unwrap();
        assert_eq!(fresh.inspect(&expected, now), Some(true));
    }

    #[tokio::test]
    async fn agy_steering_promotion_rolls_past_large_model_records_and_matches_consecutive_steers()
    {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n";
        fs::write(&path, base).unwrap();
        let mut cursor = source.baseline(TranscriptOrigin::Existing).await.unwrap();
        let now = elves_core::now_ms();
        let targets = vec![
            PendingSteeringTarget {
                item_id: "turn-1-steer-q1".into(),
                matcher: PromotionMatcher::Exact(text_input("第一条引导")),
                dispatched_at: now,
            },
            PendingSteeringTarget {
                item_id: "turn-1-steer-q2".into(),
                matcher: PromotionMatcher::Exact(text_input("第二条引导")),
                dispatched_at: now,
            },
        ];
        // 追加超过 READ_LIMIT (256KB) 的大 MODEL 记录、CHECKPOINT 与 ERROR_MESSAGE，验证游标安全滚动而不误拒。
        let large_text = "x".repeat(READ_LIMIT + 64 * 1024);
        let big_model = json!({
            "step_index": 6,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": large_text,
        });
        let checkpoint = json!({
            "step_index": 7,
            "type": "CHECKPOINT",
            "status": "DONE",
        });
        {
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(file, "{big_model}").unwrap();
            writeln!(file, "{checkpoint}").unwrap();
        }
        assert_eq!(
            cursor.inspect_steering_promotion(&targets),
            PromotionScan::Pending
        );
        // 游标已滚动越过大记录，再次无新写入直接命中元数据快速返回 Pending。
        assert_eq!(cursor.step, Some(7));
        assert_eq!(
            cursor.inspect_steering_promotion(&targets),
            PromotionScan::Pending
        );

        // 连续落盘两条引导，应按顺序一并命中。
        let steer1 = json!({
            "step_index": 8,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n第一条引导\n</USER_REQUEST>",
        });
        let steer2 = json!({
            "step_index": 9,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n第二条引导\n</USER_REQUEST>",
        });
        {
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(file, "{steer1}").unwrap();
            writeln!(file, "{steer2}").unwrap();
        }
        assert_eq!(
            cursor.inspect_steering_promotion(&targets),
            PromotionScan::Matched(vec!["turn-1-steer-q1".into(), "turn-1-steer-q2".into()])
        );
        assert_eq!(cursor.step, Some(9));

        // 遇到未知 USER_INPUT 时拒绝盲跳过并停止扫描。
        let unknown_user = json!({
            "step_index": 10,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n陌生外部输入\n</USER_REQUEST>",
        });
        {
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(file, "{unknown_user}").unwrap();
        }
        let target3 = vec![PendingSteeringTarget {
            item_id: "turn-1-steer-q3".into(),
            matcher: PromotionMatcher::Exact(text_input("第三条引导")),
            dispatched_at: now,
        }];
        assert_eq!(
            cursor.inspect_steering_promotion(&target3),
            PromotionScan::Stop
        );

        // Exact 严格优先于 Fallback：即使队首存在一个宽泛斜杠 Fallback，精确文字引导仍命中自身而非被窃取。
        let dir2 = tempfile::tempdir().unwrap();
        let source2 = Source::new(dir2.path().into(), "antigravity-cli", "audit2", false).unwrap();
        let path2 = dir2.path().join(&source2.relative);
        fs::create_dir_all(path2.parent().unwrap()).unwrap();
        fs::write(&path2, base).unwrap();
        let mut cursor2 = source2.baseline(TranscriptOrigin::Existing).await.unwrap();
        let mixed_targets = vec![
            PendingSteeringTarget {
                item_id: "turn-1-steer-slash".into(),
                matcher: PromotionMatcher::Fallback {
                    expected_text: Some("/review".into()),
                    media_count: 0,
                },
                dispatched_at: now,
            },
            PendingSteeringTarget {
                item_id: "turn-1-steer-exact".into(),
                matcher: PromotionMatcher::Exact(text_input("精确文字引导")),
                dispatched_at: now,
            },
        ];
        {
            let mut file = fs::OpenOptions::new().append(true).open(&path2).unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "step_index": 6,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "content": "<USER_REQUEST>\n精确文字引导\n</USER_REQUEST>",
                })
            )
            .unwrap();
        }
        assert_eq!(
            cursor2.inspect_steering_promotion(&mixed_targets),
            PromotionScan::Matched(vec!["turn-1-steer-exact".into()])
        );
    }

    #[tokio::test]
    async fn agy_input_receipt_baseline_fast_tail_and_large_last_record_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let source =
            Source::new(dir.path().into(), "antigravity-cli", "audit-tail", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        // 前序超过 8 KiB + 末条小记录：命中 8 KiB 快读分支。
        let old_big = json!({
            "step_index": 1,
            "type": "GENERIC",
            "content": "a".repeat(BASELINE_FAST_TAIL_BYTES + 2048),
        });
        let small_last = json!({"step_index": 2, "type": "PLANNER_RESPONSE"});
        fs::write(&path, format!("{old_big}\n{small_last}\n")).unwrap();
        let c1 = source
            .clone()
            .baseline(TranscriptOrigin::Existing)
            .await
            .unwrap();
        assert_eq!(c1.step, Some(2));

        // 末条记录超过 8 KiB 但小于 256 KiB：自动回退 READ_LIMIT 完整读出 step_index。
        let large_last = json!({
            "step_index": 3,
            "type": "GENERIC",
            "content": "b".repeat(BASELINE_FAST_TAIL_BYTES + 4096),
        });
        fs::write(&path, format!("{old_big}\n{large_last}\n")).unwrap();
        let c2 = source.baseline(TranscriptOrigin::Existing).await.unwrap();
        assert_eq!(c2.step, Some(3));
    }

    #[tokio::test]
    async fn agy_input_receipt_handles_metadata_tags_three_tier_promotion_and_forked_first_steer() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit-r1", true).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let now = elves_core::now_ms();

        // 1) `<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>` 内部含 `<USER_REQUEST>` 文档示例不误拒，
        // 但闭合标签之外若出现额外 `<USER_REQUEST>` 仍必须拒绝。
        let fresh = source
            .clone()
            .baseline(TranscriptOrigin::FreshNew)
            .await
            .unwrap();
        let meta_with_tag = json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n/learn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n示例标签 <USER_REQUEST>xxx</USER_REQUEST>\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nok\n</USER_SETTINGS_CHANGE>",
        });
        fs::write(&path, format!("{meta_with_tag}\n")).unwrap();
        assert_eq!(fresh.inspect(&text_input("/learn"), now), Some(true));

        let trailing_forged_tag = json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n/learn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nok\n</ADDITIONAL_METADATA>\n<USER_REQUEST>\n伪造第二段\n</USER_REQUEST>",
        });
        fs::write(&path, format!("{trailing_forged_tag}\n")).unwrap();
        assert_eq!(fresh.inspect(&text_input("/learn"), now), Some(false));

        // 2) 三层晋升优先级：队首斜杠 Exact(`/learn`) 不得窃取队后非斜杠精确文本 Fallback(`继续`)。
        let dir2 = tempfile::tempdir().unwrap();
        let source2 = Source::new(
            dir2.path().into(),
            "antigravity-cli",
            "audit-r1-tier",
            false,
        )
        .unwrap();
        let path2 = dir2.path().join(&source2.relative);
        fs::create_dir_all(path2.parent().unwrap()).unwrap();
        fs::write(&path2, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
        let mut cursor2 = source2.baseline(TranscriptOrigin::Existing).await.unwrap();
        let targets = vec![
            PendingSteeringTarget {
                item_id: "steer-slash-exact".into(),
                matcher: PromotionMatcher::Exact(text_input("/learn")),
                dispatched_at: now,
            },
            PendingSteeringTarget {
                item_id: "steer-text-fallback".into(),
                matcher: PromotionMatcher::Fallback {
                    expected_text: Some("继续".into()),
                    media_count: 0,
                },
                dispatched_at: now,
            },
        ];
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path2).unwrap();
            writeln!(
                f,
                "{}",
                json!({
                    "step_index": 6,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "content": "<USER_REQUEST>\n继续\n</USER_REQUEST>",
                })
            )
            .unwrap();
        }
        assert_eq!(
            cursor2.inspect_steering_promotion(&targets),
            PromotionScan::Matched(vec!["steer-text-fallback".into()])
        );

        // 3) 分支/侧边会话首轮转录尚未建盘时启动引导晋升：
        // 必须先消费首轮初始 USER_INPUT（step=24）返回 Pending，杜绝斜杠目标在首行假晋升；再落盘引导后命中 step=25。
        let dir3 = tempfile::tempdir().unwrap();
        let source3 =
            Source::new(dir3.path().into(), "antigravity-cli", "audit-r1-fork", true).unwrap();
        let path3 = dir3.path().join(&source3.relative);
        fs::create_dir_all(path3.parent().unwrap()).unwrap();
        let mut fork_cursor = source3
            .baseline(TranscriptOrigin::ForkedFromParent)
            .await
            .unwrap();
        assert!(fork_cursor.is_uninitialized_empty());
        fork_cursor.allow_skip_initial_turn_user_once(Some(InitialTurnInput {
            text: Some("分支首轮提问".into()),
            media_count: 0,
            strip_side_boundary: false,
        }));
        let fork_targets = vec![PendingSteeringTarget {
            item_id: "steer-fork-1".into(),
            matcher: PromotionMatcher::Exact(text_input("/learn")),
            dispatched_at: now,
        }];
        let initial_row = json!({
            "step_index": 24,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n分支首轮提问\n</USER_REQUEST>",
        });
        let steer_row = json!({
            "step_index": 25,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n/learn\n</USER_REQUEST>",
        });
        // 仅首轮落盘时不得误晋升斜杠引导，应消费 initial_row 并推进到 step=24 后返回 Pending。
        fs::write(&path3, format!("{initial_row}\n")).unwrap();
        assert_eq!(
            fork_cursor.inspect_steering_promotion(&fork_targets),
            PromotionScan::Pending
        );
        assert_eq!(fork_cursor.step, Some(24));
        // 真实引导落盘后才命中并推进到 step=25。
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path3).unwrap();
            writeln!(f, "{steer_row}").unwrap();
        }
        assert_eq!(
            fork_cursor.inspect_steering_promotion(&fork_targets),
            PromotionScan::Matched(vec!["steer-fork-1".into()])
        );
        assert_eq!(fork_cursor.step, Some(25));

        // 4) 首轮为纯图片无文本时同样先跳过首轮图片记录，再精确晋升后续纯图片引导。
        let dir4 = tempfile::tempdir().unwrap();
        let source4 =
            Source::new(dir4.path().into(), "antigravity-cli", "audit-r2-img", true).unwrap();
        let path4 = dir4.path().join(&source4.relative);
        fs::create_dir_all(path4.parent().unwrap()).unwrap();
        let mut img_cursor = source4.baseline(TranscriptOrigin::FreshNew).await.unwrap();
        img_cursor.allow_skip_initial_turn_user_once(Some(InitialTurnInput {
            text: None,
            media_count: 1,
            strip_side_boundary: false,
        }));
        let img_targets = vec![PendingSteeringTarget {
            item_id: "steer-img-1".into(),
            matcher: PromotionMatcher::Fallback {
                expected_text: None,
                media_count: 1,
            },
            dispatched_at: now,
        }];
        let initial_img_row = json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "",
            "media": [{"mime_type": "image/png", "uri": "/home/u/.gemini/antigravity-cli/brain/audit-r2-img/.user_uploaded/a.png"}],
        });
        let steer_img_row = json!({
            "step_index": 1,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "",
            "media": [{"mime_type": "image/png", "uri": "/home/u/.gemini/antigravity-cli/brain/audit-r2-img/.user_uploaded/b.png"}],
        });
        fs::write(&path4, format!("{initial_img_row}\n")).unwrap();
        assert_eq!(
            img_cursor.inspect_steering_promotion(&img_targets),
            PromotionScan::Pending
        );
        assert_eq!(img_cursor.step, Some(0));
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path4).unwrap();
            writeln!(f, "{steer_img_row}").unwrap();
        }
        assert_eq!(
            img_cursor.inspect_steering_promotion(&img_targets),
            PromotionScan::Matched(vec!["steer-img-1".into()])
        );
        assert_eq!(img_cursor.step, Some(1));

        // 5) AGY 侧边首轮附带 <side_conversation_boundary> 物理分界前缀时，未建盘即发起引导同样精准跳过首轮初始行。
        let dir5 = tempfile::tempdir().unwrap();
        let source5 =
            Source::new(dir5.path().into(), "antigravity-cli", "audit-r3-side", true).unwrap();
        let path5 = dir5.path().join(&source5.relative);
        fs::create_dir_all(path5.parent().unwrap()).unwrap();
        let mut side_cursor = source5
            .baseline(TranscriptOrigin::ForkedFromParent)
            .await
            .unwrap();
        side_cursor.allow_skip_initial_turn_user_once(Some(InitialTurnInput {
            text: Some("侧边首轮提问".into()),
            media_count: 0,
            strip_side_boundary: true,
        }));
        let boundary =
            crate::antigravity::sides::build_side_first_prompt_boundary(Some("parent-id"));
        let side_initial_row = json!({
            "step_index": 30,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": format!("<USER_REQUEST>\n{boundary}\n\n侧边首轮提问\n</USER_REQUEST>"),
        });
        let side_steer_row = json!({
            "step_index": 31,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n追加引导\n</USER_REQUEST>",
        });
        let side_targets = vec![PendingSteeringTarget {
            item_id: "steer-side-1".into(),
            matcher: PromotionMatcher::Exact(text_input("追加引导")),
            dispatched_at: now,
        }];
        fs::write(&path5, format!("{side_initial_row}\n")).unwrap();
        assert_eq!(
            side_cursor.inspect_steering_promotion(&side_targets),
            PromotionScan::Pending
        );
        assert_eq!(side_cursor.step, Some(30));
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path5).unwrap();
            writeln!(f, "{side_steer_row}").unwrap();
        }
        assert_eq!(
            side_cursor.inspect_steering_promotion(&side_targets),
            PromotionScan::Matched(vec!["steer-side-1".into()])
        );
        assert_eq!(side_cursor.step, Some(31));

        // 6) AGY 侧边首轮为纯图片（仅附带 <side_conversation_boundary> 文本块）时，
        // 未建盘即发起引导同样精准跳过首轮带边界图片行并晋升后续引导。
        let dir6 = tempfile::tempdir().unwrap();
        let source6 = Source::new(
            dir6.path().into(),
            "antigravity-cli",
            "audit-r4-side-img",
            true,
        )
        .unwrap();
        let path6 = dir6.path().join(&source6.relative);
        fs::create_dir_all(path6.parent().unwrap()).unwrap();
        let mut side_img_cursor = source6
            .baseline(TranscriptOrigin::ForkedFromParent)
            .await
            .unwrap();
        side_img_cursor.allow_skip_initial_turn_user_once(Some(InitialTurnInput {
            text: None,
            media_count: 1,
            strip_side_boundary: true,
        }));
        let side_img_initial = json!({
            "step_index": 40,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": format!("<USER_REQUEST>\n{boundary}\n</USER_REQUEST>"),
            "media": [{"mime_type": "image/png", "uri": "/home/u/.gemini/antigravity-cli/brain/audit-r4-side-img/.user_uploaded/p.png"}],
        });
        let side_img_steer = json!({
            "step_index": 41,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n看下这张图\n</USER_REQUEST>",
        });
        let side_img_targets = vec![PendingSteeringTarget {
            item_id: "steer-side-img-1".into(),
            matcher: PromotionMatcher::Exact(text_input("看下这张图")),
            dispatched_at: now,
        }];
        fs::write(&path6, format!("{side_img_initial}\n")).unwrap();
        assert_eq!(
            side_img_cursor.inspect_steering_promotion(&side_img_targets),
            PromotionScan::Pending
        );
        assert_eq!(side_img_cursor.step, Some(40));
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path6).unwrap();
            writeln!(f, "{side_img_steer}").unwrap();
        }
        assert_eq!(
            side_img_cursor.inspect_steering_promotion(&side_img_targets),
            PromotionScan::Matched(vec!["steer-side-img-1".into()])
        );
        assert_eq!(side_img_cursor.step, Some(41));
    }

    #[tokio::test]
    async fn verify_supports_optional_written_signal_and_steering_mode() {
        let dir = tempfile::tempdir().unwrap();
        let source =
            Source::new(dir.path().into(), "antigravity-cli", "verify-opt", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n";
        fs::write(&path, base).unwrap();

        // 1) 无基线直接返回 false
        assert!(!verify(None, None, elves_core::now_ms(), false).await);

        // 2) written = Some(dropped) 立即拒绝，不等待转录
        let cursor_drop = source
            .clone()
            .baseline(TranscriptOrigin::Existing)
            .await
            .unwrap();
        let (tx_drop, rx_drop) = tokio::sync::oneshot::channel();
        drop(tx_drop);
        assert!(
            !verify(
                Some((cursor_drop, text_input("普通派发"))),
                Some(rx_drop),
                elves_core::now_ms(),
                false
            )
            .await
        );

        // 3) written = Some(sent) + steering = false：走普通派发核对
        let cursor_dispatch = source
            .clone()
            .baseline(TranscriptOrigin::Existing)
            .await
            .unwrap();
        let now = elves_core::now_ms();
        let dispatch_input = json!({
            "step_index": 6,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n普通派发\n</USER_REQUEST>"
        });
        fs::write(&path, format!("{base}{dispatch_input}\n")).unwrap();
        let (tx_ok, rx_ok) = tokio::sync::oneshot::channel();
        let _ = tx_ok.send(());
        assert!(
            verify(
                Some((cursor_dispatch, text_input("普通派发"))),
                Some(rx_ok),
                now,
                false
            )
            .await
        );

        // 4) written = None + steering = true：跳过写信号等待，直接允许模型步骤插队后命中引导输入
        let cursor_steer = source.baseline(TranscriptOrigin::Existing).await.unwrap();
        let now_steer = elves_core::now_ms();
        let model = json!({"step_index":7,"source":"MODEL","type":"GENERIC","status":"DONE"});
        let steer_input = json!({
            "step_index": 8,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n运行中引导\n</USER_REQUEST>"
        });
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(f, "{model}").unwrap();
            writeln!(f, "{steer_input}").unwrap();
        }
        assert!(
            verify(
                Some((cursor_steer, text_input("运行中引导"))),
                None,
                now_steer,
                true
            )
            .await
        );
    }
}
