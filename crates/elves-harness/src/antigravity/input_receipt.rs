//! 在官方 CLI 的本地会话转录中核对刚投递的用户输入。不把文件变大或管道写入当成送达。

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::send_timing::{self, Collector};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ExpectedInput {
    pub text: String,
    pub image_count: usize,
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
// 后台引导晋升扫描支持长慢步骤产出的大块增量，每次滚动推进游标，单次读取上限 4 MiB 防内存膨胀。
const PROMOTION_SCAN_LIMIT: usize = 4 * 1024 * 1024;
const ANCHOR_BYTES: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PromotionMatcher {
    /// 常规单段文字（可带图片）：复用与直认相同的严格全文 + 媒体 + 时间窗核对。
    Exact(ExpectedInput),
    /// 已通过 `prompt_superseded` 确认接单但无法走严格正文直认的引导（如纯图片、斜杠命令、同文重复、长文本）：
    /// 仅用于本轮已知待生效引导的落盘原地晋升定位，绝不用于提前确认接单。
    Fallback {
        expected_text: Option<String>,
        image_count: usize,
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

/// 为已由 `prompt_superseded` 确认接单的引导构造后台晋升匹配器：
/// 有严格匹配凭据时沿用 `Exact`，否则按块提取可选原文与图片数构造 `Fallback`，
/// 防止前序纯图片/斜杠命令/同文重复引导落盘时卡死同轮后续引导的晋升。
pub(super) fn promotion_matcher_for_blocks(
    blocks: &[Value],
    exact: Option<&ExpectedInput>,
) -> PromotionMatcher {
    if let Some(expected) = exact {
        return PromotionMatcher::Exact(expected.clone());
    }
    let mut texts = Vec::new();
    let mut image_count = 0usize;
    for block in blocks {
        match block["type"].as_str() {
            Some("text") => {
                if let Some(text) = block["text"].as_str().filter(|s| !s.is_empty()) {
                    texts.push(text);
                }
            }
            Some("image") => {
                if block["data"].as_str().is_some_and(|s| !s.is_empty())
                    && block["mimeType"]
                        .as_str()
                        .is_some_and(|m| m.starts_with("image/") && m.len() > "image/".len())
                {
                    image_count += 1;
                }
            }
            _ => {}
        }
    }
    let expected_text = if texts.len() == 1 {
        Some(texts[0].to_owned())
    } else {
        None
    };
    PromotionMatcher::Fallback {
        expected_text,
        image_count,
    }
}

/// 从已写入 `turn["items"]` 的待生效引导条目恢复兜底晋升匹配器（用于前序引导基线超时后由后续引导补全扫描目标）。
pub(super) fn fallback_promotion_matcher_for_item(item: &Value) -> PromotionMatcher {
    let mut texts = Vec::new();
    let mut image_count = 0usize;
    if let Some(parts) = item["content"].as_array() {
        for part in parts {
            match part["type"].as_str() {
                Some("text") => {
                    if let Some(text) = part["text"].as_str().filter(|s| !s.is_empty()) {
                        texts.push(text);
                    }
                }
                Some("image" | "localImage") => {
                    image_count += 1;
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
        image_count,
    }
}

pub(super) fn matchable_input(blocks: &[Value], turns: &[Value]) -> Option<ExpectedInput> {
    let unavailable = |reason| {
        send_timing::checkpoint("agy_receipt_unavailable", json!({"reason":reason}));
        None
    };
    // 支持单段正文（可附带图片块）在原生转录中快速核对；纯图片、斜杠命令、多段正文及包装标记仍交由 ACP 事件/终态确认。
    let mut text = None;
    let mut image_count = 0usize;
    for block in blocks {
        match block["type"].as_str() {
            Some("text") => {
                if text.is_some() {
                    return unavailable("multiple_text_blocks");
                }
                text = block["text"].as_str();
            }
            Some("image") => {
                if !block["data"].as_str().is_some_and(|s| !s.is_empty())
                    || !block["mimeType"]
                        .as_str()
                        .is_some_and(|m| m.starts_with("image/") && m.len() > "image/".len())
                {
                    return unavailable("invalid_image");
                }
                image_count += 1;
            }
            _ => return unavailable("unsupported_block"),
        }
    }
    let Some(text) = text else { return unavailable("no_text") };
    if text.is_empty()
        || text.len() > READ_LIMIT
        || text.trim_start().starts_with('/')
        || text.contains("<USER_REQUEST>")
        || text.contains("</USER_REQUEST>")
    {
        return unavailable("unmatchable_text");
    }
    // 已完成轮次的旧输入早于基线偏移与 step_index 落盘，可安全复用快速核对；
    // 仍在执行、结果未结案或缺少终态的轮次若存在同文输入，仍由原 ACP 请求确认，不按文字猜归属。
    let ambiguous = turns.iter().any(|turn| {
        let settled_completed = turn["status"] == "completed"
            && turn.get("_pendingUserItem").is_none()
            && turn["_pendingPrompts"].as_u64().unwrap_or(0) == 0;
        if settled_completed {
            return false;
        }
        turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(turn.get("_pendingUserItem"))
            .any(|item| {
                item["type"] == "userMessage"
                    && item["content"]
                        .as_array()
                        .is_some_and(|parts| parts.iter().any(|p| p["text"].as_str() == Some(text)))
            })
    });
    if ambiguous {
        return unavailable("ambiguous_input");
    }
    Some(ExpectedInput {
        text: text.to_owned(),
        image_count,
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

    pub async fn baseline(self, first: bool, allow_rewind_step_reset: bool) -> Option<Cursor> {
        // WSL 路径不可用时及时降级，不能为了提速反而让普通派发等待慢磁盘。
        let started = Instant::now();
        let timing = send_timing::current();
        let result = tokio::time::timeout(
            Duration::from_millis(100),
            tokio::task::spawn_blocking(move || {
                let unavailable = |reason| {
                    if let Some(timing) = &timing {
                        timing.checkpoint("agy_receipt_unavailable", json!({"reason":reason}));
                    }
                    None
                };
                let (offset, step, anchor) = match self.open() {
                    Ok(mut file) => {
                        let Ok(metadata) = file.metadata() else { return unavailable("baseline_metadata_failed") };
                        let end = metadata.len();
                        if end == 0 && first && self.new_session {
                            (0, None, vec![])
                        } else {
                            let start = end.saturating_sub(READ_LIMIT as u64);
                            if file.seek(SeekFrom::Start(start)).is_err() { return unavailable("baseline_read_failed") }
                            let mut bytes = vec![0; (end - start) as usize];
                            if file.read_exact(&mut bytes).is_err() { return unavailable("baseline_read_failed") }
                            let Some(rows) = bytes.strip_suffix(b"\n") else { return unavailable("baseline_incomplete") };
                            let last = rows.rsplit(|&b| b == b'\n').next()?;
                            if start > 0 && last.len() == rows.len() {
                                return unavailable("baseline_record_too_large");
                            }
                            let Some(step) = serde_json::from_slice::<Value>(last).ok()
                                .and_then(|row| row["step_index"].as_u64()) else {
                                return unavailable("baseline_missing_step");
                            };
                            let anchor = bytes[bytes.len().saturating_sub(ANCHOR_BYTES)..].to_vec();
                            (end, Some(step), anchor)
                        }
                    }
                    // 只有本运行时刚创建的空会话允许没有基线；恢复的旧会话缺历史时不能误认后来回放的记录。
                    Err(e)
                        if e.kind() == std::io::ErrorKind::NotFound
                            && first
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
        send_timing::checkpoint("agy_receipt_baseline", json!({
            "reason":reason,"durationMs":started.elapsed().as_millis() as u64
        }));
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
}

impl Cursor {
    // Some(false) 表示证据有歧义，立即退出快速路径，不再跳过可疑记录继续寻找同名输入。
    #[cfg(test)]
    fn inspect(&self, expected: &ExpectedInput, since: u64) -> Option<bool> {
        self.inspect_input(expected, since, false)
    }

    fn media_matches(&self, row: &Value, expected_images: usize) -> bool {
        let media = match row.get("media") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(items)) => items.as_slice(),
            Some(_) => return false,
        };
        if media.len() != expected_images {
            return false;
        }
        if expected_images == 0 {
            return true;
        }
        // 官方 agy CLI 保存大图时可能重编码格式（如 PNG 转为 JPEG），
        // 因此校验图片数量、image/* 类型及落盘路径归属本会话 .user_uploaded 目录，不按原始字节或源 MIME 误拒。
        let needle = format!("/brain/{}/.user_uploaded/", self.source.native);
        media.iter().all(|entry| {
            let mime_ok = entry["mime_type"]
                .as_str()
                .is_some_and(|mime| mime.starts_with("image/") && mime.len() > "image/".len());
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

    fn matches_user_input_row(&self, row: &Value, expected: &ExpectedInput, since: u64) -> Option<u64> {
        let created = row["created_at"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .and_then(|t| u64::try_from(t.timestamp()).ok())?;
        // 官方转录按整秒记时，身份依赖已核对的追加位置、用户角色、完整正文和媒体归属，不能只按时刻或子串匹配。
        if row["type"] != "USER_INPUT"
            || row["source"] != "USER_EXPLICIT"
            || row["status"] != "DONE"
            || created < since / 1000
            || created > super::now_ms() / 1000
            || !self.media_matches(row, expected.image_count)
            || !row["content"].as_str().is_some_and(|raw| {
                raw.strip_prefix("<USER_REQUEST>\n")
                    .and_then(|s| s.split_once("\n</USER_REQUEST>"))
                    .is_some_and(|(body, rest)| {
                        body == expected.text
                            && !rest.contains("</USER_REQUEST>")
                            && !rest.contains("<USER_REQUEST>")
                            && (rest.is_empty()
                                || rest.starts_with("\n<ADDITIONAL_METADATA>"))
                    })
            })
        {
            return None;
        }
        Some(created)
    }

    fn matches_promotion_target(&self, row: &Value, target: &PendingSteeringTarget) -> bool {
        match &target.matcher {
            PromotionMatcher::Exact(expected) => self
                .matches_user_input_row(row, expected, target.dispatched_at)
                .is_some(),
            PromotionMatcher::Fallback {
                expected_text,
                image_count,
            } => {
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
                    || created < target.dispatched_at / 1000
                    || created > super::now_ms() / 1000
                    || !self.media_matches(row, *image_count)
                {
                    return false;
                }
                let raw = row["content"].as_str().unwrap_or("");
                let extracted = raw
                    .strip_prefix("<USER_REQUEST>\n")
                    .and_then(|s| s.split_once("\n</USER_REQUEST>"))
                    .map(|(body, _)| body);
                match expected_text.as_deref() {
                    Some(text) if text.trim_start().starts_with('/') => {
                        // 斜杠命令可能被官方 CLI 原生展开为模板提示词，要求存在非空请求正文且媒体与时间窗匹配。
                        extracted.is_some_and(|body| !body.trim().is_empty())
                            || !raw.trim().is_empty()
                    }
                    Some(text) => extracted.is_some_and(|body| body == text),
                    None => {
                        // 纯图片或多段正文：校验至少有媒体或非空正文归属本轮派发时间窗。
                        *image_count > 0 || !raw.trim().is_empty()
                    }
                }
            }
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
            if self.step.is_some_and(|s| step <= s) || (self.step.is_none() && step != 0) {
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
            // 先优先匹配 Exact 严格凭据目标，再按序尝试 Fallback 目标，
            // 防止前序宽泛 Fallback（如斜杠命令/纯图片）窃取后续精确文字引导的落盘匹配。
            let hit = targets
                .iter()
                .find(|target| {
                    matches!(target.matcher, PromotionMatcher::Exact(_))
                        && !matched_ids.iter().any(|id| id == &target.item_id)
                        && self.matches_promotion_target(&row, target)
                })
                .or_else(|| {
                    targets.iter().find(|target| {
                        matches!(target.matcher, PromotionMatcher::Fallback { .. })
                            && !matched_ids.iter().any(|id| id == &target.item_id)
                            && self.matches_promotion_target(&row, target)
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
        &self, expected: &ExpectedInput, since: u64, steering: bool, timing: Option<&Collector>,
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
                if meta.len() > self.offset && let Some(timing) = timing {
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
            if !rewind_reset_allowed
                && (previous.is_some_and(|s| step <= s) || previous.is_none() && step != 0)
            {
                return reject("non_increasing_step");
            }
            first_row = false;
            previous = Some(step);
            if !matched {
                // 用户要求运行中引导收到即确认：原任务仍可追加模型/工具记录，
                // 只跳过明确的 MODEL 记录；其他用户输入、缺失角色或不完整输入不能冒充本条引导。
                if steering && row["source"] == "MODEL"
                    && row["type"].as_str().is_some_and(|kind| !kind.is_empty() && kind != "USER_INPUT")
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
        if steering && !matched { None } else { Some(matched) }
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
                let result = state.0.inspect_input_observed(&state.1, since, steering, probe_timing.as_deref());
                if let Some(timing) = probe_timing {
                    timing.add_stage_duration("agyTranscriptReadMs", started.elapsed());
                }
                (state, result)
            })
            .await
            else {
                send_timing::checkpoint("agy_transcript_rejected", json!({"reason":"worker_failed"}));
                return false;
            };
            if let Some(confirmed) = result {
                send_timing::checkpoint("agy_transcript_probe_finished", json!({"ok":confirmed,"polls":polls}));
                return confirmed;
            }
            state = back;
        }
    }
}

/// 发送与引导共用观察预算，日志仅说明证据路径，不把超时或写入管道视为送达。
pub(super) async fn verify(
    proof: Option<(Cursor, ExpectedInput)>,
    written: tokio::sync::oneshot::Receiver<()>,
    since: u64,
    steering: bool,
) -> bool {
    let Some((cursor, expected)) = proof else {
        send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason":"no_baseline"}));
        return false;
    };
    let _stage = send_timing::stage("agyTranscriptWaitMs");
    let result = tokio::time::timeout(Duration::from_secs(15), async {
        if written.await.is_err() {
            send_timing::checkpoint("agy_transcript_rejected", json!({"reason":"write_not_observed"}));
            return false;
        }
        if steering { cursor.observe_steering(expected, since).await }
        else { cursor.observe(expected, since).await }
    }).await;
    let reason = match &result {
        Ok(true) => "matched",
        Ok(false) => "unverified",
        Err(_) => "budget_exhausted",
    };
    send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason":reason}));
    result.unwrap_or(false)
}

/// 在调用方已经观测到 stdin 写入完成后进入转录核对（供运行中引导与前序让位信号并行竞速使用）。
pub(super) async fn verify_after_write(
    proof: Option<(Cursor, ExpectedInput)>,
    since: u64,
    steering: bool,
) -> bool {
    let Some((cursor, expected)) = proof else {
        send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason":"no_baseline"}));
        return false;
    };
    let _stage = send_timing::stage("agyTranscriptWaitMs");
    let result = tokio::time::timeout(Duration::from_secs(15), async {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text_input(text: &str) -> ExpectedInput {
        ExpectedInput {
            text: text.into(),
            image_count: 0,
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
        let cursor = source.baseline(false, false).await.unwrap();
        let now = super::super::now_ms();
        let model = json!({"step_index":6,"source":"MODEL","type":"GENERIC","status":"DONE"});
        let input = json!({"step_index":7,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
            "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n引导内容\n</USER_REQUEST>"});
        let expected = text_input("引导内容");
        fs::write(&path, format!("{base}{model}\n")).unwrap();
        assert_eq!(cursor.inspect_input(&expected, now, true), None);
        fs::write(&path, format!("{base}{model}\n{input}\n")).unwrap();
        assert_eq!(cursor.inspect_input(&expected, now, true), Some(true));
        assert_eq!(cursor.inspect(&expected, now), Some(false), "普通发送仍不跳过额外记录");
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
            matchable_input(std::slice::from_ref(&text), &[]),
            Some(ExpectedInput { text: "继续".into(), image_count: 0 })
        );
        // 带图片消息允许结合媒体数量与落盘路径核对，纯图片、非法图片块和斜杠命令仍不走快速路径。
        assert_eq!(
            matchable_input(&[text.clone(), img.clone(), img.clone()], &[]),
            Some(ExpectedInput { text: "继续".into(), image_count: 2 })
        );
        assert!(matchable_input(std::slice::from_ref(&img), &[]).is_none());
        assert!(matchable_input(&[text.clone(), json!({"type":"image","data":"fixture"})], &[]).is_none());
        assert!(matchable_input(&[json!({"type":"text","text":"/compact"})], &[]).is_none());
        // 已彻底完成的旧轮次早于基线偏移，再次发送相同指令可安全核对；未完成/未结案轮次仍拒绝猜测。
        let completed = json!({"status":"completed","_pendingPrompts":0,"items":[item.clone()]});
        assert_eq!(
            matchable_input(std::slice::from_ref(&text), &[completed]),
            Some(ExpectedInput { text: "继续".into(), image_count: 0 })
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
        let cursor = source.baseline(false, false).await.unwrap();
        let now = super::super::now_ms();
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
        let two_images = ExpectedInput { text: "优化菜单".into(), image_count: 2 };
        assert_eq!(cursor.inspect(&two_images, now), Some(true));
        assert_eq!(cursor.inspect(&text_input("优化菜单"), now), Some(false), "带图记录不能冒充纯文本发送");
        assert_eq!(
            cursor.inspect(&ExpectedInput { text: "优化菜单".into(), image_count: 1 }, now),
            Some(false),
            "图片数量不一致不能确认"
        );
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
            source.clone().baseline(false, false).await.is_none(),
            "旧会话缺文件不允许从零核对"
        );
        let fresh = source.clone().baseline(true, false).await.unwrap();
        let base = "{\"step_index\":5,\"type\":\"GENERIC\"}\n";
        fs::write(&path, base).unwrap();
        let cursor = source.clone().baseline(false, false).await.unwrap();
        let rewind_cursor = source.baseline(false, true).await.unwrap();
        let now = super::super::now_ms();
        let rewound_row = json!({"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","step_index":2,
            "created_at":chrono::Utc::now().to_rfc3339(), "content":"<USER_REQUEST>\n编辑重发\n</USER_REQUEST>"});
        fs::write(&path, format!("{base}{rewound_row}\n")).unwrap();
        assert_eq!(cursor.inspect(&text_input("编辑重发"), now), Some(false), "普通发送仍拒绝步骤号回退");
        assert_eq!(rewind_cursor.inspect(&text_input("编辑重发"), now), Some(true), "原位 /rewind 后首次重发允许步骤号回退到 step > 0");
        fs::write(&path, base).unwrap();
        let row = json!({"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","step_index":6,
            "created_at":chrono::Utc::now().to_rfc3339(), "content":"<USER_REQUEST>\n完整内容\n</USER_REQUEST>"});
        let expected = text_input("完整内容");
        assert_eq!(
            cursor.inspect(&expected, now),
            None,
            "基线本身不是接收证据"
        );
        fs::write(&path, format!("{base}{row}")).unwrap();
        assert_eq!(cursor.inspect(&expected, now), None, "不能读半行");
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        assert_eq!(cursor.inspect(&expected, now), Some(true));
        assert_eq!(cursor.inspect(&text_input("内容"), now), Some(false));
        assert_eq!(
            fresh.inspect(&expected, now),
            Some(false),
            "新会话不认旧步骤"
        );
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
    async fn agy_steering_promotion_rolls_past_large_model_records_and_matches_consecutive_steers() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n";
        fs::write(&path, base).unwrap();
        let mut cursor = source.baseline(false, false).await.unwrap();
        let now = super::super::now_ms();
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
        assert_eq!(cursor.inspect_steering_promotion(&targets), PromotionScan::Pending);
        // 游标已滚动越过大记录，再次无新写入直接命中元数据快速返回 Pending。
        assert_eq!(cursor.step, Some(7));
        assert_eq!(cursor.inspect_steering_promotion(&targets), PromotionScan::Pending);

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
        assert_eq!(cursor.inspect_steering_promotion(&target3), PromotionScan::Stop);

        // Exact 严格优先于 Fallback：即使队首存在一个宽泛斜杠 Fallback，精确文字引导仍命中自身而非被窃取。
        let dir2 = tempfile::tempdir().unwrap();
        let source2 = Source::new(dir2.path().into(), "antigravity-cli", "audit2", false).unwrap();
        let path2 = dir2.path().join(&source2.relative);
        fs::create_dir_all(path2.parent().unwrap()).unwrap();
        fs::write(&path2, base).unwrap();
        let mut cursor2 = source2.baseline(false, false).await.unwrap();
        let mixed_targets = vec![
            PendingSteeringTarget {
                item_id: "turn-1-steer-slash".into(),
                matcher: PromotionMatcher::Fallback {
                    expected_text: Some("/review".into()),
                    image_count: 0,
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
}
