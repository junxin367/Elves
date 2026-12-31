//! 在官方 CLI 的本地会话转录中核对刚投递的用户输入。不把文件变大或管道写入当成送达。
//!
//! 阶段 0.6-1 统一查找规则（单一查找函数，直接发送、自动发出、运行中引导、结束/停止/重启核对全部共用）：
//! - 发出前基线读取预算放宽到 1 秒（时限只决定点击等待，超时或读失败后后台自动回扫补建起点）；
//! - 取消 15 秒等待上限，连续读取失败按 350ms 逐步退避到 5s，直到确认结局或会话运行时退出；
//! - 按消息本身匹配，跳过已归属的 `step_index`、非本条用户输入、压缩摘要与系统消息；
//! - 包含前 20 字但全文不同时标为“疑似是它”（认不出），交调用方留在排队区原位标“待核对”，绝不自动重发；
//! - 单行超过 4 MiB 的非 `USER_INPUT` 记录通过流式跳过继续扫描，绝不中途放弃。

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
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
// 用户要求优化 Antigravity 发送确认耗时（2026-12-08）及阶段 0.6-1（2026-12-26）：
// 基线优先读取末尾 8 KiB 降低 WSL 9P 单次 I/O，末条记录超长时回退 READ_LIMIT（256 KiB）；
// 发出前读取基线超时上限从 350 ms 放宽至 1 秒（99% 在 113 ms 以内，覆盖慢盘抖动），
// 且超时仅决定点击前同步等待时长，超时后后台仍会按消息内容自动回扫确认到底，绝不放弃。
const BASELINE_FAST_TAIL_BYTES: usize = 8 * 1024;
pub(super) const BASELINE_TIMEOUT: Duration = Duration::from_secs(1);
// 单行扫描常规缓冲上限 4 MiB；超过 4 MiB 的非 USER_INPUT 行流式丢弃至换行并继续扫描，不 OOM 也不放弃。
const PROMOTION_SCAN_LIMIT: usize = 4 * 1024 * 1024;
// 极端超长 USER_INPUT 行的解析上限（16 MiB）。
const MAX_USER_INPUT_LINE_BYTES: usize = 16 * 1024 * 1024;
const ANCHOR_BYTES: usize = 256;
// 阶段 0.6-1：连续读取失败时轮询退避起点 350ms、上限 5s。
pub(super) const LOOKUP_BACKOFF_INITIAL: Duration = Duration::from_millis(350);
pub(super) const LOOKUP_BACKOFF_MAX: Duration = Duration::from_secs(5);
// 直接发送常规可达文件轮询间隔（200ms），可读无新行时不触发退避。
const DIRECT_OBSERVE_POLL_INTERVAL: Duration = Duration::from_millis(200);
// 阶段 0.6-1：WSL 与 Windows 宿主机时钟可能相差数秒，回扫起点与时间窗前推 60 秒（时间只用于缩小范围，归属靠内容与 step_index）。
const CLOCK_SKEW_TOLERANCE_SECS: u64 = 60;
// 阶段 0.6 第 2.1 节：包含目标前 20 个字但全文不同视为“疑似是它”（认不出），绝不自动重发。
const SUSPECTED_PREFIX_CHARS: usize = 20;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum InputMatcher {
    /// 常规单段文字（可带图片/音频/视频/PDF 媒体）：全文与媒体数量及归属严格核对。
    Exact(ExpectedInput),
    /// 斜杠命令、纯媒体、多段正文或无法走严格正文直认的输入：按交付次序认领合规 `USER_INPUT`。
    Fallback {
        expected_text: Option<String>,
        media_count: usize,
    },
}

#[derive(Clone, Debug)]
pub(super) struct InputLookupTarget {
    pub item_id: String,
    pub matcher: InputMatcher,
    pub dispatched_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct MatchedInput {
    pub item_id: String,
    pub step_index: u64,
    pub created_at_ms: Option<u64>,
}

/// 阶段 0.6-1 / 返工 T4 / T14：统一查找参数结构体，替代多参数传递。
pub(super) struct LookupOptions<'a> {
    pub claimed_steps: &'a HashSet<u64>,
    pub origin: TranscriptOrigin,
    pub initial_skip: Option<&'a InitialTurnInput>,
    pub full_rescan_from_since: bool,
    /// 阶段 0.6 返工 T4：为 `true` 时表示该会话已确认过输入或本轮已有非 `userMessage` 输出，
    /// 原生转录文件找不到（NotFound）必须按读失败重试，不能判为“完整读完且无此条”。
    pub expect_existing_transcript: bool,
    pub timing: Option<&'a Collector>,
}

struct RowScanState<'a> {
    cur: &'a mut Cursor,
    targets: &'a [InputLookupTarget],
    local_claimed: &'a mut HashSet<u64>,
    matched_ids: &'a mut HashSet<String>,
    matched_out: &'a mut Vec<MatchedInput>,
    skipped_initial_step: &'a mut Option<u64>,
    suspected_map: &'a mut HashMap<String, u64>,
    full_rescan_from_since: bool,
    min_step_exclusive: Option<u64>,
    timing: Option<&'a Collector>,
}

/// 阶段 0.6-1 异步观察请求结构体（直接发送与运行中引导早期直认共用，消除多参传递）。
pub(super) struct ObserveInputRequest {
    pub source: Option<Source>,
    pub cursor: Option<Cursor>,
    pub target: Option<InputLookupTarget>,
    pub claimed_steps: HashSet<u64>,
    pub origin: TranscriptOrigin,
    pub initial_skip: Option<InitialTurnInput>,
    pub written: Option<tokio::sync::oneshot::Receiver<()>>,
}

/// 阶段 0.6-1 统一查找单次扫盘结果。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct TranscriptLookupOutcome {
    /// 按原生记录出现次序匹配到的目标（含原生 `step_index`）。
    pub matched: Vec<MatchedInput>,
    /// 未精确匹配但发现“包含前 20 字且全文不同”的疑似目标 `(item_id, step_index)`。
    pub suspected: Vec<(String, u64)>,
    /// 本次读取是否遇到可重试 I/O 或文件暂不可用（触发 350ms -> 5s 退避，绝不放弃确认）。
    pub io_error: bool,
    /// 本次是否完整读取至文件末尾且未遇到截断/损坏半行（供 2.1 两次完整复核判定“没生效”使用）。
    pub read_complete: bool,
    /// 本次扫描通过 `skip_initial_user_once` 跳过的初始 `USER_INPUT` 原生步号（便于调用方立即认领绑定首条受管消息）。
    pub skipped_initial_step: Option<u64>,
}

/// 原生转录步骤摘要（供 0.6-1 待生效引导归位对齐参照，复用 `turn_sync` 的按文本顺序对齐思路）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct NativeAlignmentRow {
    pub step_index: u64,
    pub kind: NativeAlignmentKind,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum NativeAlignmentKind {
    UserInput { text: String },
    AgentMessage { text: String },
    Reasoning { text: String },
    ToolCall { name: String },
}

/// 阶段 0.6-1：连续读取失败时的指数退避计算（350ms -> 700ms -> 1400ms -> 2800ms -> 5000ms）。
pub(super) fn next_lookup_backoff_delay(consecutive_failures: u32) -> Duration {
    if consecutive_failures == 0 {
        return LOOKUP_BACKOFF_INITIAL;
    }
    let shift = consecutive_failures.saturating_sub(1).min(4);
    let factor = 1u32 << shift;
    LOOKUP_BACKOFF_INITIAL
        .saturating_mul(factor)
        .min(LOOKUP_BACKOFF_MAX)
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

/// 构造统一查找匹配器：有严格匹配凭据时沿用 `Exact`，否则按块提取可选原文与媒体数构造 `Fallback`。
pub(super) fn input_matcher_for_blocks(
    blocks: &[Value],
    exact: Option<&ExpectedInput>,
) -> InputMatcher {
    if let Some(expected) = exact {
        return InputMatcher::Exact(expected.clone());
    }
    let (expected_text, media_count) = extract_blocks_text_and_media(blocks);
    InputMatcher::Fallback {
        expected_text,
        media_count,
    }
}

/// 从已写入 `turn["items"]` 的用户消息条目恢复匹配器（用于前序待生效引导、重启恢复或后台补记 `step_index`）。
pub(super) fn fallback_matcher_for_item(item: &Value) -> InputMatcher {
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
    InputMatcher::Fallback {
        expected_text,
        media_count,
    }
}

/// 从持久化的 `PendingSteeringRecord` 构造精确/回退匹配器（供轮次结束/停止/重启按 2.1 核对使用）。
pub(super) fn matcher_for_pending_record(
    record: &super::PendingSteeringRecord,
    fallback_item: Option<&Value>,
) -> InputMatcher {
    if let Some(text) = record.expected_text.as_deref().filter(|s| !s.is_empty()) {
        if text.trim_start().starts_with('/') {
            InputMatcher::Fallback {
                expected_text: Some(text.to_owned()),
                media_count: record.media_count,
            }
        } else {
            InputMatcher::Exact(ExpectedInput {
                text: text.to_owned(),
                media_count: record.media_count,
            })
        }
    } else if record.media_count > 0 {
        InputMatcher::Fallback {
            expected_text: None,
            media_count: record.media_count,
        }
    } else if let Some(item) = fallback_item {
        fallback_matcher_for_item(item)
    } else {
        InputMatcher::Fallback {
            expected_text: crate::queue_input::prompt(&record.payload)
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            media_count: record.media_count,
        }
    }
}

/// 从 ACP blocks 提取可持久化的单段正文与媒体数量（供 `PendingSteeringRecord` 存储）。
pub(super) fn extract_blocks_text_and_media(blocks: &[Value]) -> (Option<String>, usize) {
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
    let text = if texts.len() == 1 {
        Some(texts[0].to_owned())
    } else {
        None
    };
    (text, media_count)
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
    // 纯媒体无正文、多段正文及含 `<USER_REQUEST>` 包装标记的输入仍交由 Fallback / ACP 终态确认。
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
    // 仍在执行、结果未结案或缺少终态的轮次若存在同文输入，仍由原 ACP 请求或按序 Fallback 确认。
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

/// 解析 `<USER_REQUEST>\n...\n</USER_REQUEST>` 包装正文并校验闭合标签外是否干净（不含额外伪造请求块）。
fn extract_user_request_body(raw: &str) -> Option<(&str, bool)> {
    let (body, rest) = raw
        .strip_prefix("<USER_REQUEST>\n")
        .and_then(|s| s.split_once("\n</USER_REQUEST>"))?;
    let strict_wrapper_ok = if rest.is_empty() {
        true
    } else if let Some(after_open) = rest.strip_prefix("\n<ADDITIONAL_METADATA>") {
        let tail = after_open
            .rsplit_once("</ADDITIONAL_METADATA>")
            .map_or(after_open, |(_, after_close)| after_close);
        !tail.contains("</USER_REQUEST>") && !tail.contains("<USER_REQUEST>")
    } else {
        false
    };
    Some((body, strict_wrapper_ok))
}

/// 阶段 0.6 第 2.1 节“疑似是它”判定：包含目标正文的前 20 个字、但全文（或媒体归属）不同。
fn is_suspected_text_match(expected: &str, actual: &str, media_matched: bool) -> bool {
    let expected_cmp = super::sides::strip_side_boundary_prefix(expected).unwrap_or(expected);
    let actual_cmp = super::sides::strip_side_boundary_prefix(actual).unwrap_or(actual);
    if expected_cmp.is_empty() || expected_cmp.trim_start().starts_with('/') {
        return false;
    }
    if actual_cmp == expected_cmp && media_matched {
        return false;
    }
    let prefix: String = expected_cmp.chars().take(SUSPECTED_PREFIX_CHARS).collect();
    !prefix.is_empty() && actual_cmp.contains(&prefix)
}

fn parse_row_created_secs(row: &Value) -> Option<u64> {
    elves_core::rfc3339_field_ms(row, "created_at").map(|ms| ms / 1000)
}

fn within_dispatch_time_window(created_secs: u64, dispatched_at_ms: u64) -> bool {
    let since_sec = dispatched_at_ms / 1000;
    let now_sec = elves_core::now_ms() / 1000;
    created_secs.saturating_add(CLOCK_SKEW_TOLERANCE_SECS) >= since_sec
        && created_secs <= now_sec.saturating_add(CLOCK_SKEW_TOLERANCE_SECS)
}

fn make_tail_anchor(bytes: &[u8]) -> Vec<u8> {
    bytes[bytes.len().saturating_sub(ANCHOR_BYTES)..].to_vec()
}

fn read_anchor_at(file: &mut File, end_offset: u64) -> std::io::Result<Vec<u8>> {
    let len = end_offset.min(ANCHOR_BYTES as u64) as usize;
    if len == 0 {
        return Ok(Vec::new());
    }
    file.seek(SeekFrom::Start(end_offset - len as u64))?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)?;
    Ok(buf)
}

/// OPT-061（第 3 轮 MUST-4 / 复验 Carbon #2 + Neon P3）：轻量检测原生转录在到达或经过同轮前序步号 `floor_step` 之后，
/// 是否发生过 `/rewind` 导致的 `USER_INPUT` `step_index` 倒退或文件截断低于 `floor_step`：
/// 早年历史轮次在到达 `floor_step` 之前发生过的 `/rewind` 绝不误关后续正常轮次的下界保护。
fn transcript_has_user_input_step_reset(file: &mut File, floor_step: u64) -> std::io::Result<bool> {
    file.seek(SeekFrom::Start(0))?;
    let mut reader = BufReader::new(file.try_clone()?);
    let mut reached_floor = false;
    let mut prev_user_step: Option<u64> = None;
    let mut last_user_step: Option<u64> = None;
    loop {
        match read_next_bounded_line(&mut reader)? {
            BoundedLineRead::Eof | BoundedLineRead::PartialTail => break,
            BoundedLineRead::SkippedOversize { .. } => continue,
            BoundedLineRead::Line(line) => {
                if !line
                    .windows(b"\"USER_INPUT\"".len())
                    .any(|w| w == b"\"USER_INPUT\"")
                {
                    continue;
                }
                let Ok(row) = serde_json::from_slice::<Value>(&line) else {
                    continue;
                };
                if row["type"] != "USER_INPUT" {
                    continue;
                }
                if let Some(step) = row["step_index"].as_u64() {
                    if reached_floor
                        && (step < floor_step || prev_user_step.is_some_and(|prev| step <= prev))
                    {
                        return Ok(true);
                    }
                    if step >= floor_step {
                        reached_floor = true;
                    }
                    prev_user_step = Some(step);
                    last_user_step = Some(step);
                }
            }
        }
    }
    Ok(last_user_step.is_some_and(|last| last < floor_step))
}

enum BoundedLineRead {
    Eof,
    PartialTail,
    Line(Vec<u8>),
    /// 超过 4 MiB 的非 `USER_INPUT` 大行：已流式跳过至 `\n`，携带跳过总字节数（含 `\n`）。
    SkippedOversize {
        skipped_bytes: u64,
    },
}

/// 从 `BufReader` 按行读取完整记录（以 `\n` 结尾）：
/// - 遇 EOF 半行返回 `PartialTail` 且不推进调用方游标；
/// - 单行超过 4 MiB 时先探测行首是否为 `USER_INPUT`：非用户输入直接调用 `elves_core::drain_until_newline` 流式跳过，
///   杜绝大工具输出导致 OOM 或中途放弃查找（R2）。
fn read_next_bounded_line(reader: &mut BufReader<File>) -> std::io::Result<BoundedLineRead> {
    let mut buf = Vec::new();
    let mut total_bytes = 0u64;
    let mut limit = PROMOTION_SCAN_LIMIT;
    let mut checked_user_input = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(if total_bytes == 0 {
                BoundedLineRead::Eof
            } else {
                BoundedLineRead::PartialTail
            });
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let consume = nl_pos + 1;
            buf.extend_from_slice(&available[..nl_pos]);
            reader.consume(consume);
            return Ok(BoundedLineRead::Line(buf));
        }
        let chunk_len = available.len();
        if buf.len() + chunk_len <= limit {
            buf.extend_from_slice(available);
            reader.consume(chunk_len);
            total_bytes += chunk_len as u64;
            continue;
        }
        if !checked_user_input {
            checked_user_input = true;
            let probe_len = buf.len().min(4096);
            let looks_like_user_input =
                String::from_utf8_lossy(&buf[..probe_len]).contains("\"USER_INPUT\"");
            if looks_like_user_input {
                limit = MAX_USER_INPUT_LINE_BYTES;
                if buf.len() + chunk_len <= limit {
                    buf.extend_from_slice(available);
                    reader.consume(chunk_len);
                    total_bytes += chunk_len as u64;
                    continue;
                }
            }
        }
        // 非 USER_INPUT 超长行（或超过 16 MiB 极端行）：流式丢弃至换行并继续扫后续记录。
        let mut drained = total_bytes;
        let saw_nl = drain_until_newline_counted(reader, &mut drained)?;
        return Ok(if saw_nl {
            BoundedLineRead::SkippedOversize {
                skipped_bytes: drained,
            }
        } else {
            BoundedLineRead::PartialTail
        });
    }
}

fn drain_until_newline_counted(
    reader: &mut BufReader<File>,
    counted: &mut u64,
) -> std::io::Result<bool> {
    let start_pos = reader.stream_position()?;
    let saw_nl = elves_core::drain_until_newline(reader, None)?;
    let end_pos = reader.stream_position()?;
    *counted = counted.saturating_add(end_pos.saturating_sub(start_pos));
    Ok(saw_nl)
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

    /// 根据已知 `.gemini` 根目录和 `native_id` 解析当前会话对应的 `transcript_full.jsonl` 源（供停止/重启核对使用）。
    pub(super) fn detect_from_root(root: PathBuf, native: &str, new_session: bool) -> Option<Self> {
        let product = super::local_store::detect_session_app_data_dir(&root, native)
            .unwrap_or("antigravity-cli");
        Self::new(root, product, native, new_session)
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

    /// 阶段 0.6-1：从转录末尾往回读到早于 `since_ms - 60s` 的最后一条完整行，重建搜索起点；
    /// 若整份文件都晚于该时刻（或新文件无早于该时刻的带时间戳行），回退到 `offset = 0` 全量扫描（靠 `claimed_steps` 跳过旧行）。
    pub(super) fn cursor_before(
        &self,
        since_ms: u64,
        origin: TranscriptOrigin,
        expect_existing_transcript: bool,
    ) -> Result<Cursor, std::io::ErrorKind> {
        let allow_empty = !expect_existing_transcript
            && matches!(
                origin,
                TranscriptOrigin::FreshNew | TranscriptOrigin::ForkedFromParent
            );
        let allow_rewind_step_reset = origin == TranscriptOrigin::RewoundInPlace;
        let allow_nonzero_when_empty = origin != TranscriptOrigin::FreshNew;
        let mut file = match self.open() {
            Ok(file) => file,
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound && allow_empty && self.new_session =>
            {
                return Ok(Cursor {
                    offset: 0,
                    step: None,
                    anchor: Vec::new(),
                    allow_rewind_step_reset,
                    allow_nonzero_first_step: allow_nonzero_when_empty,
                    skip_initial_user_once: None,
                    allow_skip_initial_on_nonempty: false,
                });
            }
            Err(e) => return Err(e.kind()),
        };
        let end = file.metadata().map_err(|e| e.kind())?.len();
        if end == 0 {
            return Ok(Cursor {
                offset: 0,
                step: None,
                anchor: Vec::new(),
                allow_rewind_step_reset,
                allow_nonzero_first_step: allow_nonzero_when_empty,
                skip_initial_user_once: None,
                allow_skip_initial_on_nonempty: false,
            });
        }
        let cutoff_sec = since_ms.saturating_sub(CLOCK_SKEW_TOLERANCE_SECS * 1000) / 1000;
        let mut window = READ_LIMIT as u64;
        loop {
            let start = end.saturating_sub(window);
            file.seek(SeekFrom::Start(start)).map_err(|e| e.kind())?;
            let mut bytes = vec![0u8; (end - start) as usize];
            file.read_exact(&mut bytes).map_err(|e| e.kind())?;
            if let Some(last_nl) = bytes.iter().rposition(|&b| b == b'\n') {
                let mut row_end = last_nl + 1;
                while row_end > 0 {
                    let row_start = bytes[..row_end - 1]
                        .iter()
                        .rposition(|&b| b == b'\n')
                        .map_or(0, |i| i + 1);
                    if row_start == 0 && start > 0 {
                        break;
                    }
                    if let Ok(row) = serde_json::from_slice::<Value>(&bytes[row_start..row_end - 1])
                        && let Some(created) = parse_row_created_secs(&row)
                        && created < cutoff_sec
                    {
                        let anchor = make_tail_anchor(&bytes[..row_end]);
                        return Ok(Cursor {
                            offset: start + row_end as u64,
                            step: row["step_index"].as_u64(),
                            anchor,
                            allow_rewind_step_reset,
                            allow_nonzero_first_step: true,
                            skip_initial_user_once: None,
                            allow_skip_initial_on_nonempty: false,
                        });
                    }
                    row_end = row_start;
                }
            }
            if start == 0 {
                // 非空既有文件回扫到开头时（例如测试或截断起点非 0 的文件），放行首行非零步号。
                return Ok(Cursor {
                    offset: 0,
                    step: None,
                    anchor: Vec::new(),
                    allow_rewind_step_reset,
                    allow_nonzero_first_step: true,
                    skip_initial_user_once: None,
                    allow_skip_initial_on_nonempty: false,
                });
            }
            window = window.saturating_mul(4);
        }
    }

    pub async fn baseline(self, origin: TranscriptOrigin) -> Option<Cursor> {
        let allow_empty = matches!(
            origin,
            TranscriptOrigin::FreshNew | TranscriptOrigin::ForkedFromParent
        );
        let allow_rewind_step_reset = origin == TranscriptOrigin::RewoundInPlace;
        let allow_nonzero_first_step = origin == TranscriptOrigin::ForkedFromParent;
        // 阶段 0.6-1：超时上限 1 秒，超时或读取失败时返回 None，由调用方交后台统一查找自动补建起点。
        if BASELINE_TIMEOUT.is_zero() {
            send_timing::checkpoint(
                "agy_receipt_baseline",
                json!({"reason": "budget_exhausted", "durationMs": 0}),
            );
            return None;
        }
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
                            let anchor = make_tail_anchor(&bytes);
                            (end, Some(step), anchor)
                        }
                    }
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
                    offset,
                    step,
                    anchor,
                    allow_rewind_step_reset,
                    allow_nonzero_first_step,
                    skip_initial_user_once: None,
                    allow_skip_initial_on_nonempty: false,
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
        // 官方 agy CLI 保存大图或媒体时可能规范化格式，校验媒体总数、合法多模态 MIME 及 `.user_uploaded/` 归属。
        let needle = format!("/brain/{}/.user_uploaded/", self.native);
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

    fn matches_initial_turn_user_row(&self, row: &Value, initial: &InitialTurnInput) -> bool {
        if row["type"] != "USER_INPUT"
            || row["source"] != "USER_EXPLICIT"
            || row["status"] != "DONE"
            || !self.media_matches(row, initial.media_count)
        {
            return false;
        }
        let raw = row["content"].as_str().unwrap_or("");
        let extracted = extract_user_request_body(raw).map(|(body, _)| {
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
            None => initial.media_count > 0 && extracted.is_none_or(|body| body.trim().is_empty()),
        }
    }

    fn matching_user_input_created_secs(
        &self,
        row: &Value,
        media_count: usize,
        since_ms: u64,
    ) -> Option<u64> {
        let created = parse_row_created_secs(row)?;
        if row["type"] != "USER_INPUT"
            || row["source"] != "USER_EXPLICIT"
            || row["status"] != "DONE"
            || !within_dispatch_time_window(created, since_ms)
            || !self.media_matches(row, media_count)
        {
            return None;
        }
        Some(created)
    }

    fn matches_exact_row(
        &self,
        row: &Value,
        expected: &ExpectedInput,
        since_ms: u64,
    ) -> Option<u64> {
        let created = self.matching_user_input_created_secs(row, expected.media_count, since_ms)?;
        let raw = row["content"].as_str()?;
        let (body, strict_ok) = extract_user_request_body(raw)?;
        if !strict_ok {
            return None;
        }
        if body == expected.text
            || super::sides::strip_side_boundary_prefix(body) == Some(expected.text.as_str())
        {
            Some(created)
        } else {
            None
        }
    }

    fn matches_fallback_row(
        &self,
        row: &Value,
        expected_text: Option<&str>,
        media_count: usize,
        since_ms: u64,
    ) -> Option<u64> {
        let created = self.matching_user_input_created_secs(row, media_count, since_ms)?;
        let raw = row["content"].as_str().unwrap_or("");
        // 阶段 0.6 返工 T15：包含 `<USER_REQUEST>` 包装但闭合标签之外出现伪造 `<USER_REQUEST>` 或非法尾随时直接拒绝，
        // 防止斜杠命令落入 Fallback 层绕过包装完整性校验。
        let extracted = match extract_user_request_body(raw) {
            Some((_, false)) => return None,
            Some((body, true)) => Some(body),
            None => None,
        };
        let ok = match expected_text {
            Some(text) if text.trim_start().starts_with('/') => {
                extracted.is_some_and(|body| !body.trim().is_empty()) || !raw.trim().is_empty()
            }
            Some(text) => extracted.is_some_and(|body| {
                body == text || super::sides::strip_side_boundary_prefix(body) == Some(text)
            }),
            None => media_count > 0 || !raw.trim().is_empty(),
        };
        ok.then_some(created)
    }

    /// 阶段 0.6-1 唯一查找函数（直接发送、自动发出、引导、后台晋升、结束/停止/CLI 退出/重启核对全部共用）。
    ///
    /// 演进说明：原“用户要求运行中引导收到即确认（只跳过 MODEL、遇到其他用户输入停止）”按阶段 0.6 第 2.1 节更新为：
    /// 原任务追加的 MODEL 记录以及无关的其他用户输入、压缩摘要、系统消息均跳过并继续查找，仅在命中精确或疑似输入时收敛，
    /// 避免 R2 中单次杂音输入导致引导永远停止确认。
    ///
    /// - `cursor`: 可选增量游标，用于跳过已扫前缀；为 `None` 或锚点失效时自动调用 `cursor_before` 重建起点；
    /// - `targets`: 按交付次序排列的待核对目标；
    /// - `opts`: 查找选项（含 `claimed_steps`、`origin`、`initial_skip`、`full_rescan_from_since`、`expect_existing_transcript`、`timing`）。
    pub(super) fn lookup_inputs(
        &self,
        cursor: &mut Option<Cursor>,
        targets: &[InputLookupTarget],
        opts: LookupOptions<'_>,
    ) -> TranscriptLookupOutcome {
        self.lookup_inputs_inner(cursor, targets, opts, false, None, None)
    }

    /// OPT-061（第 3 轮 MUST-4）：无内存 `turn_baseline_cursor` 时执行全量回扫并按同轮前序已绑最大步号设置下界；
    /// 若流式检测到原生转录中 `USER_INPUT` `step_index` 发生倒退（`/rewind`）或文件截断低于该下界，
    /// 自动解除数值下界（仅靠精确单点 `claimed_steps` 去重），避免误杀 `/rewind` 新分支已落盘引导。
    pub(super) fn lookup_inputs_with_same_turn_floor(
        &self,
        cursor: &mut Option<Cursor>,
        targets: &[InputLookupTarget],
        opts: LookupOptions<'_>,
        same_turn_prior_max_step: Option<u64>,
    ) -> TranscriptLookupOutcome {
        self.lookup_inputs_inner(cursor, targets, opts, false, None, same_turn_prior_max_step)
    }

    /// OPT-061（MUST-3 / 复验 #3）：允许在同步核实本轮首条受管 `userMessage` 尚未落盘时，
    /// 对非空既有历史游标（含回扫重建游标）同样精确武装一次 `skip_initial_user_once`，
    /// 并将 `initial_skip_since_ms` 纳入游标回退锚点防止相隔 >60s 时越过首条 A 误吞引导 B。
    pub(super) fn lookup_inputs_allowing_nonempty_initial_skip(
        &self,
        cursor: &mut Option<Cursor>,
        targets: &[InputLookupTarget],
        opts: LookupOptions<'_>,
        initial_skip_since_ms: Option<u64>,
    ) -> TranscriptLookupOutcome {
        self.lookup_inputs_inner(cursor, targets, opts, true, initial_skip_since_ms, None)
    }

    fn lookup_inputs_inner(
        &self,
        cursor: &mut Option<Cursor>,
        targets: &[InputLookupTarget],
        opts: LookupOptions<'_>,
        allow_nonempty_initial_skip: bool,
        initial_skip_since_ms: Option<u64>,
        same_turn_prior_max_step: Option<u64>,
    ) -> TranscriptLookupOutcome {
        if targets.is_empty() {
            return TranscriptLookupOutcome {
                read_complete: true,
                ..TranscriptLookupOutcome::default()
            };
        }
        let min_since = targets.iter().map(|t| t.dispatched_at).min().unwrap_or(0);
        let cursor_rebuild_since = match (allow_nonempty_initial_skip, initial_skip_since_ms) {
            (true, Some(initial_ms)) if initial_ms > 0 => {
                if min_since > 0 {
                    min_since.min(initial_ms)
                } else {
                    initial_ms
                }
            }
            _ => min_since,
        };
        let mut active_cursor = match self.resolve_lookup_cursor(
            cursor.as_ref(),
            cursor_rebuild_since,
            &opts,
            allow_nonempty_initial_skip,
        ) {
            ResolveCursor::Ready(cur) => cur,
            ResolveCursor::IoError => {
                return TranscriptLookupOutcome {
                    io_error: true,
                    read_complete: false,
                    ..TranscriptLookupOutcome::default()
                };
            }
        };
        let allow_missing = !opts.expect_existing_transcript
            && matches!(
                opts.origin,
                TranscriptOrigin::FreshNew | TranscriptOrigin::ForkedFromParent
            )
            && self.new_session;
        let mut file = match self.open() {
            Ok(file) => file,
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound
                    && allow_missing
                    && (opts.full_rescan_from_since || active_cursor.offset == 0) =>
            {
                return TranscriptLookupOutcome {
                    read_complete: true,
                    ..TranscriptLookupOutcome::default()
                };
            }
            Err(_) => {
                return TranscriptLookupOutcome {
                    io_error: true,
                    read_complete: false,
                    ..TranscriptLookupOutcome::default()
                };
            }
        };
        let Ok(end) = file.metadata().map(|m| m.len()) else {
            return TranscriptLookupOutcome {
                io_error: true,
                read_complete: false,
                ..TranscriptLookupOutcome::default()
            };
        };
        if !opts.full_rescan_from_since && end == active_cursor.offset {
            return TranscriptLookupOutcome {
                read_complete: true,
                ..TranscriptLookupOutcome::default()
            };
        }
        // 文件截断或锚点变化（例如外部重写/回退）：不停止查找，自动回扫重建起点继续找。
        if !self.verify_cursor_anchor(&mut file, &active_cursor, end) {
            let preserve_nonempty_skip =
                allow_nonempty_initial_skip || active_cursor.allow_skip_initial_on_nonempty;
            match self.cursor_before(
                cursor_rebuild_since,
                opts.origin,
                opts.expect_existing_transcript,
            ) {
                Ok(mut rebuilt) => {
                    if rebuilt.is_uninitialized_empty() || preserve_nonempty_skip {
                        rebuilt.arm_skip_initial_turn_user_once(opts.initial_skip.cloned());
                    }
                    active_cursor = rebuilt;
                }
                Err(_) => {
                    return TranscriptLookupOutcome {
                        io_error: true,
                        read_complete: false,
                        ..TranscriptLookupOutcome::default()
                    };
                }
            }
        }
        if end > active_cursor.offset
            && let Some(timing) = opts.timing
        {
            timing.checkpoint(
                "agy_transcript_changed",
                json!({
                    "deltaBytes": end.saturating_sub(active_cursor.offset),
                    "baselineStep": active_cursor.step,
                }),
            );
        }
        let effective_min_step_exclusive = if opts.full_rescan_from_since
            && let Some(floor_step) = same_turn_prior_max_step
        {
            match transcript_has_user_input_step_reset(&mut file, floor_step) {
                Ok(true) => None,
                Ok(false) => Some(floor_step),
                Err(_) => {
                    return TranscriptLookupOutcome {
                        io_error: true,
                        read_complete: false,
                        ..TranscriptLookupOutcome::default()
                    };
                }
            }
        } else {
            None
        };
        if file.seek(SeekFrom::Start(active_cursor.offset)).is_err() {
            return TranscriptLookupOutcome {
                io_error: true,
                read_complete: false,
                ..TranscriptLookupOutcome::default()
            };
        }
        let outcome = self.scan_lines_from_cursor(
            file,
            &mut active_cursor,
            targets,
            opts.claimed_steps,
            opts.full_rescan_from_since,
            effective_min_step_exclusive,
            opts.timing,
        );
        if !opts.full_rescan_from_since {
            *cursor = Some(active_cursor);
        }
        outcome
    }

    fn resolve_lookup_cursor(
        &self,
        existing: Option<&Cursor>,
        min_since: u64,
        opts: &LookupOptions<'_>,
        allow_nonempty_initial_skip: bool,
    ) -> ResolveCursor {
        if !opts.full_rescan_from_since
            && let Some(cur) = existing
        {
            return ResolveCursor::Ready(cur.clone());
        }
        match self.cursor_before(min_since, opts.origin, opts.expect_existing_transcript) {
            Ok(mut cur) => {
                if cur.is_uninitialized_empty() || allow_nonempty_initial_skip {
                    cur.arm_skip_initial_turn_user_once(opts.initial_skip.cloned());
                }
                ResolveCursor::Ready(cur)
            }
            Err(_) => ResolveCursor::IoError,
        }
    }

    fn verify_cursor_anchor(&self, file: &mut File, cur: &Cursor, file_len: u64) -> bool {
        if file_len < cur.offset {
            return false;
        }
        if cur.anchor.is_empty() {
            return cur.offset == 0;
        }
        let Some(anchor_start) = cur.offset.checked_sub(cur.anchor.len() as u64) else {
            return false;
        };
        if file.seek(SeekFrom::Start(anchor_start)).is_err() {
            return false;
        }
        let mut check = vec![0u8; cur.anchor.len()];
        file.read_exact(&mut check).is_ok() && check == cur.anchor
    }

    fn scan_lines_from_cursor(
        &self,
        file: File,
        cur: &mut Cursor,
        targets: &[InputLookupTarget],
        claimed_steps: &HashSet<u64>,
        full_rescan_from_since: bool,
        min_step_exclusive: Option<u64>,
        timing: Option<&Collector>,
    ) -> TranscriptLookupOutcome {
        let mut reader = BufReader::new(file);
        let mut outcome = TranscriptLookupOutcome {
            read_complete: true,
            ..TranscriptLookupOutcome::default()
        };
        let mut local_claimed = claimed_steps.clone();
        let mut matched_ids: HashSet<String> = HashSet::new();
        let mut suspected_map: HashMap<String, u64> = HashMap::new();
        loop {
            match read_next_bounded_line(&mut reader) {
                Ok(BoundedLineRead::Eof) => break,
                Ok(BoundedLineRead::PartialTail) => {
                    outcome.read_complete = false;
                    if let Some(timing) = timing {
                        timing.checkpoint(
                            "agy_transcript_pending",
                            json!({"reason": "partial_record"}),
                        );
                    }
                    break;
                }
                Ok(BoundedLineRead::SkippedOversize { skipped_bytes }) => {
                    cur.offset = cur.offset.saturating_add(skipped_bytes);
                    // 超长行不含 USER_INPUT：直接流式推进偏移并重算尾锚点，绝不放弃后续行。
                    let mut inner = reader.into_inner();
                    cur.anchor = read_anchor_at(&mut inner, cur.offset).unwrap_or_default();
                    let _ = inner.seek(SeekFrom::Start(cur.offset));
                    reader = BufReader::new(inner);
                    continue;
                }
                Ok(BoundedLineRead::Line(line)) => {
                    let Ok(row) = serde_json::from_slice::<Value>(&line) else {
                        outcome.io_error = true;
                        outcome.read_complete = false;
                        cur.advance_line_without_step(&line);
                        continue;
                    };
                    let Some(step) = row["step_index"].as_u64() else {
                        outcome.io_error = true;
                        outcome.read_complete = false;
                        cur.advance_line_without_step(&line);
                        continue;
                    };
                    let mut scan_state = RowScanState {
                        cur,
                        targets,
                        local_claimed: &mut local_claimed,
                        matched_ids: &mut matched_ids,
                        matched_out: &mut outcome.matched,
                        skipped_initial_step: &mut outcome.skipped_initial_step,
                        suspected_map: &mut suspected_map,
                        full_rescan_from_since,
                        min_step_exclusive,
                        timing,
                    };
                    self.process_scanned_row(&row, &line, step, &mut scan_state);
                }
                Err(_) => {
                    outcome.io_error = true;
                    outcome.read_complete = false;
                    break;
                }
            }
        }
        for target in targets {
            if !matched_ids.contains(&target.item_id)
                && let Some(&step) = suspected_map.get(&target.item_id)
            {
                outcome.suspected.push((target.item_id.clone(), step));
            }
        }
        outcome
    }

    fn process_scanned_row(
        &self,
        row: &Value,
        line: &[u8],
        step: u64,
        state: &mut RowScanState<'_>,
    ) {
        let is_user_input = row["type"] == "USER_INPUT";
        let rewind_reset_allowed = state.cur.allow_rewind_step_reset && is_user_input && step > 0;
        let first_forked_ok = state.cur.step.is_none() && state.cur.allow_nonzero_first_step;
        let step_non_increasing = state.cur.step.is_some_and(|s| step <= s)
            && !rewind_reset_allowed
            && !state.full_rescan_from_since;
        // 全新空文件基线（allow_nonzero_first_step == false）严格要求首行 step == 0；
        // 非空既有文件回扫（cursor_before）或 full_rescan 已放行非零起始步。
        let bad_first_step = state.cur.step.is_none()
            && step != 0
            && !first_forked_ok
            && !state.full_rescan_from_since;
        if step_non_increasing || bad_first_step {
            state.cur.advance_line_without_step(line);
            return;
        }
        if rewind_reset_allowed {
            state.cur.allow_rewind_step_reset = false;
        }
        if !is_user_input {
            state.cur.advance_line(line, step);
            return;
        }
        if state.local_claimed.contains(&step)
            || state.min_step_exclusive.is_some_and(|floor| step <= floor)
        {
            state.cur.advance_line(line, step);
            return;
        }
        if let Some(initial) = state.cur.skip_initial_user_once.as_ref()
            && self.matches_initial_turn_user_row(row, initial)
        {
            state.cur.skip_initial_user_once = None;
            state.cur.allow_skip_initial_on_nonempty = false;
            if state.skipped_initial_step.is_none() {
                *state.skipped_initial_step = Some(step);
            }
            state.cur.advance_line(line, step);
            return;
        }
        if let Some((target, created_secs)) =
            self.find_best_matching_target(row, state.targets, state.matched_ids)
        {
            state.matched_ids.insert(target.item_id.clone());
            state.local_claimed.insert(step);
            state.suspected_map.remove(&target.item_id);
            let created_ms = Some(created_secs * 1000);
            state.matched_out.push(MatchedInput {
                item_id: target.item_id.clone(),
                step_index: step,
                created_at_ms: created_ms,
            });
            if let Some(timing) = state.timing {
                timing.checkpoint(
                    "agy_transcript_matched",
                    json!({
                        "nativeStep": step,
                        "nativeCreatedAtMs": created_ms,
                        "nativeTimestampResolutionMs": 1000
                    }),
                );
            }
        } else {
            self.record_suspected_matches(
                row,
                step,
                state.targets,
                state.matched_ids,
                state.suspected_map,
            );
        }
        state.cur.advance_line(line, step);
    }

    fn find_best_matching_target<'a>(
        &self,
        row: &Value,
        targets: &'a [InputLookupTarget],
        matched_ids: &HashSet<String>,
    ) -> Option<(&'a InputLookupTarget, u64)> {
        // 三层严格优先级匹配：
        // 1) Exact 严格全文 + 媒体匹配；
        // 2) 非斜杠 Fallback 精确文本 + 媒体匹配（防止被队首斜杠通配窃取）；
        // 3) 斜杠命令 / 纯媒体 / 多段正文 Fallback 按交付次序认领。
        for target in targets {
            if matched_ids.contains(&target.item_id) {
                continue;
            }
            if let InputMatcher::Exact(expected) = &target.matcher
                && let Some(created) = self.matches_exact_row(row, expected, target.dispatched_at)
            {
                return Some((target, created));
            }
        }
        for target in targets {
            if matched_ids.contains(&target.item_id) {
                continue;
            }
            if let InputMatcher::Fallback {
                expected_text: Some(text),
                media_count,
            } = &target.matcher
                && !text.trim_start().starts_with('/')
                && let Some(created) = self.matches_fallback_row(
                    row,
                    Some(text.as_str()),
                    *media_count,
                    target.dispatched_at,
                )
            {
                return Some((target, created));
            }
        }
        for target in targets {
            if matched_ids.contains(&target.item_id) {
                continue;
            }
            match &target.matcher {
                InputMatcher::Fallback {
                    expected_text: Some(text),
                    ..
                } if !text.trim_start().starts_with('/') => {}
                InputMatcher::Fallback {
                    expected_text,
                    media_count,
                } => {
                    if let Some(created) = self.matches_fallback_row(
                        row,
                        expected_text.as_deref(),
                        *media_count,
                        target.dispatched_at,
                    ) {
                        return Some((target, created));
                    }
                }
                InputMatcher::Exact(expected) if expected.text.trim_start().starts_with('/') => {
                    if let Some(created) = self.matches_fallback_row(
                        row,
                        Some(expected.text.as_str()),
                        expected.media_count,
                        target.dispatched_at,
                    ) {
                        return Some((target, created));
                    }
                }
                InputMatcher::Exact(_) => {}
            }
        }
        None
    }

    fn record_suspected_matches(
        &self,
        row: &Value,
        step: u64,
        targets: &[InputLookupTarget],
        matched_ids: &HashSet<String>,
        suspected_map: &mut HashMap<String, u64>,
    ) {
        if row["type"] != "USER_INPUT"
            || row["source"] != "USER_EXPLICIT"
            || row["status"] != "DONE"
        {
            return;
        }
        let Some(created) = parse_row_created_secs(row) else {
            return;
        };
        let Some(raw) = row["content"].as_str() else {
            return;
        };
        let actual_body = extract_user_request_body(raw).map_or(raw, |(b, _)| b);
        for target in targets {
            if matched_ids.contains(&target.item_id) || suspected_map.contains_key(&target.item_id)
            {
                continue;
            }
            if !within_dispatch_time_window(created, target.dispatched_at) {
                continue;
            }
            let (expected_text, media_count) = match &target.matcher {
                InputMatcher::Exact(exp) => (Some(exp.text.as_str()), exp.media_count),
                InputMatcher::Fallback {
                    expected_text,
                    media_count,
                } => (expected_text.as_deref(), *media_count),
            };
            if let Some(expected) = expected_text {
                let media_ok = self.media_matches(row, media_count);
                if is_suspected_text_match(expected, actual_body, media_ok) {
                    suspected_map.insert(target.item_id.clone(), step);
                }
            }
        }
    }

    /// 阶段 0.6-1：读取原生记录中自 `since_ms - 60s` 起的步骤文本/工具摘要，供待生效引导归位对齐插入位置使用。
    pub(super) fn read_alignment_rows(&self, since_ms: u64) -> Option<Vec<NativeAlignmentRow>> {
        let cur = self
            .cursor_before(since_ms, TranscriptOrigin::Existing, true)
            .ok()?;
        let mut file = self.open().ok()?;
        file.seek(SeekFrom::Start(cur.offset)).ok()?;
        let mut reader = BufReader::new(file);
        let mut rows = Vec::new();
        loop {
            match read_next_bounded_line(&mut reader) {
                Ok(BoundedLineRead::Eof | BoundedLineRead::PartialTail) | Err(_) => break,
                Ok(BoundedLineRead::SkippedOversize { .. }) => continue,
                Ok(BoundedLineRead::Line(line)) => {
                    let Ok(row) = serde_json::from_slice::<Value>(&line) else {
                        continue;
                    };
                    let Some(step) = row["step_index"].as_u64() else {
                        continue;
                    };
                    collect_alignment_entries_from_row(&row, step, &mut rows);
                }
            }
        }
        Some(rows)
    }
}

fn collect_alignment_entries_from_row(row: &Value, step: u64, out: &mut Vec<NativeAlignmentRow>) {
    match row["type"].as_str() {
        Some("USER_INPUT") => {
            if let Some(raw) = row["content"].as_str() {
                let text = extract_user_request_body(raw)
                    .map_or(raw, |(b, _)| b)
                    .trim()
                    .to_owned();
                if !text.is_empty() {
                    out.push(NativeAlignmentRow {
                        step_index: step,
                        kind: NativeAlignmentKind::UserInput { text },
                    });
                }
            }
        }
        Some("PLANNER_RESPONSE") => {
            if let Some(thinking) = row["thinking"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(NativeAlignmentRow {
                    step_index: step,
                    kind: NativeAlignmentKind::Reasoning {
                        text: thinking.to_owned(),
                    },
                });
            }
            if let Some(content) = row["content"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(NativeAlignmentRow {
                    step_index: step,
                    kind: NativeAlignmentKind::AgentMessage {
                        text: content.to_owned(),
                    },
                });
            }
            if let Some(calls) = row["tool_calls"].as_array() {
                for call in calls {
                    if let Some(name) = call["name"].as_str().filter(|s| !s.is_empty()) {
                        out.push(NativeAlignmentRow {
                            step_index: step,
                            kind: NativeAlignmentKind::ToolCall {
                                name: name.to_owned(),
                            },
                        });
                    }
                }
            }
        }
        _ => {}
    }
}

enum ResolveCursor {
    Ready(Cursor),
    IoError,
}

#[derive(Clone)]
pub(super) struct Cursor {
    offset: u64,
    step: Option<u64>,
    anchor: Vec<u8>,
    allow_rewind_step_reset: bool,
    allow_nonzero_first_step: bool,
    skip_initial_user_once: Option<InitialTurnInput>,
    allow_skip_initial_on_nonempty: bool,
}

impl Cursor {
    pub(super) fn is_uninitialized_empty(&self) -> bool {
        self.offset == 0 && self.step.is_none()
    }

    pub(super) fn allow_skip_initial_turn_user_once(&mut self, initial: Option<InitialTurnInput>) {
        if self.is_uninitialized_empty() {
            self.arm_skip_initial_turn_user_once(initial);
        }
    }

    /// OPT-061（MUST-3）：无条件武装首条初始 `userMessage` 的一次性跳过凭据（支持非空既有历史游标，
    /// 用于前序消息走 `acp_pipe_written` 软确认尚未刷盘时紧接派发同文引导，防止抢认前序步号）。
    pub(super) fn arm_skip_initial_turn_user_once(&mut self, initial: Option<InitialTurnInput>) {
        let filtered = initial.filter(|info| {
            info.text.as_deref().is_some_and(|s| !s.is_empty()) || info.media_count > 0
        });
        self.allow_skip_initial_on_nonempty = filtered.is_some() && !self.is_uninitialized_empty();
        self.skip_initial_user_once = filtered;
    }

    /// 前序首条受管消息已被 `confirmed_input_steps` 认领绑定后立即解除跳过凭据，避免误跳过后续同文引导。
    pub(super) fn clear_skip_initial_turn_user_once(&mut self) {
        self.skip_initial_user_once = None;
        self.allow_skip_initial_on_nonempty = false;
    }

    fn advance_line(&mut self, line: &[u8], step: u64) {
        self.step = Some(step);
        self.advance_line_without_step(line);
    }

    fn advance_line_without_step(&mut self, line: &[u8]) {
        let line_with_nl_len = line.len() + 1;
        self.offset = self.offset.saturating_add(line_with_nl_len as u64);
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
}

/// 阶段 0.6-1 唯一异步观察封装（直接发送与运行中引导早期直认共用）：
/// - 取消 15 秒上限，持续等待直到原生记录命中、连接断开或外层 `select!` 收到先到确认/终态；
/// - 发出前基线 `cursor` 为 `None` 或读取失败时自动重建游标，连续失败按 350ms -> 5s 逐步退避。
pub(super) async fn observe_input_if_runtime_alive(
    req: ObserveInputRequest,
    runtimes: &tokio::sync::Mutex<HashMap<String, Arc<super::ActiveRuntime>>>,
    thread_id: &str,
    runtime: &Arc<super::ActiveRuntime>,
) -> Option<MatchedInput> {
    let ObserveInputRequest {
        source,
        mut cursor,
        target,
        claimed_steps,
        origin,
        initial_skip,
        written,
    } = req;
    let (Some(source), Some(target)) = (source, target) else {
        send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason": "no_target"}));
        return None;
    };
    let _stage = send_timing::stage("agyTranscriptWaitMs");
    if let Some(written) = written
        && written.await.is_err()
    {
        send_timing::checkpoint(
            "agy_transcript_rejected",
            json!({"reason": "write_not_observed"}),
        );
        send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason": "unverified"}));
        return None;
    }
    let timing = send_timing::current();
    let mut polls = 0u64;
    let mut consecutive_failures = 0u32;
    loop {
        if !runtime.client.is_live()
            || !runtimes
                .lock()
                .await
                .get(thread_id)
                .is_some_and(|current| Arc::ptr_eq(current, runtime))
        {
            send_timing::checkpoint(
                "agy_transcript_wait_ended",
                json!({"reason": "runtime_stopped"}),
            );
            return None;
        }
        polls += 1;
        let scan_source = source.clone();
        let mut scan_cursor = cursor.take();
        let scan_targets = vec![target.clone()];
        let scan_claimed = claimed_steps.clone();
        let scan_initial = initial_skip.clone();
        let probe_timing = timing.clone();
        let Ok((next_cursor, outcome)) = tokio::task::spawn_blocking(move || {
            let started = Instant::now();
            let outcome = scan_source.lookup_inputs(
                &mut scan_cursor,
                &scan_targets,
                LookupOptions {
                    claimed_steps: &scan_claimed,
                    origin,
                    initial_skip: scan_initial.as_ref(),
                    full_rescan_from_since: false,
                    expect_existing_transcript: false,
                    timing: probe_timing.as_deref(),
                },
            );
            if let Some(timing) = probe_timing {
                timing.add_stage_duration("agyTranscriptReadMs", started.elapsed());
            }
            (scan_cursor, outcome)
        })
        .await
        else {
            consecutive_failures = consecutive_failures.saturating_add(1);
            tokio::time::sleep(next_lookup_backoff_delay(consecutive_failures)).await;
            continue;
        };
        cursor = next_cursor;
        if let Some(matched) = outcome.matched.into_iter().next() {
            let alive = runtime.client.is_live()
                && runtimes
                    .lock()
                    .await
                    .get(thread_id)
                    .is_some_and(|current| Arc::ptr_eq(current, runtime));
            send_timing::checkpoint(
                "agy_transcript_probe_finished",
                json!({"ok": alive, "polls": polls}),
            );
            send_timing::checkpoint(
                "agy_transcript_wait_ended",
                json!({"reason": if alive { "matched" } else { "runtime_stopped" }}),
            );
            return alive.then_some(matched);
        }
        let sleep_for = if outcome.io_error {
            consecutive_failures = consecutive_failures.saturating_add(1);
            next_lookup_backoff_delay(consecutive_failures)
        } else {
            consecutive_failures = 0;
            DIRECT_OBSERVE_POLL_INTERVAL
        };
        tokio::time::sleep(sleep_for).await;
    }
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

    fn exact_target(
        item_id: &str,
        text: &str,
        media_count: usize,
        dispatched_at: u64,
    ) -> InputLookupTarget {
        InputLookupTarget {
            item_id: item_id.into(),
            matcher: InputMatcher::Exact(ExpectedInput {
                text: text.into(),
                media_count,
            }),
            dispatched_at,
        }
    }

    fn lookup_single(
        source: &Source,
        cursor: &mut Option<Cursor>,
        expected: &ExpectedInput,
        since: u64,
        origin: TranscriptOrigin,
    ) -> TranscriptLookupOutcome {
        let targets = vec![InputLookupTarget {
            item_id: "item-1".into(),
            matcher: InputMatcher::Exact(expected.clone()),
            dispatched_at: since,
        }];
        source.lookup_inputs(
            cursor,
            &targets,
            LookupOptions {
                claimed_steps: &HashSet::new(),
                origin,
                initial_skip: None,
                full_rescan_from_since: false,
                expect_existing_transcript: false,
                timing: None,
            },
        )
    }

    async fn existing_transcript_fixture() -> (tempfile::TempDir, Source, PathBuf, String, Cursor) {
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n".to_owned();
        fs::write(&path, &base).unwrap();
        let baseline = source
            .clone()
            .baseline(TranscriptOrigin::Existing)
            .await
            .unwrap();
        (dir, source, path, base, baseline)
    }

    #[tokio::test]
    async fn agy_unified_lookup_skips_model_and_unrelated_user_input_and_flags_suspected() {
        let (_dir, source, path, base, baseline) = existing_transcript_fixture().await;
        let now = elves_core::now_ms();
        let model = json!({"step_index":6,"source":"MODEL","type":"GENERIC","status":"DONE"});
        let unrelated = json!({"step_index":7,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
            "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n另一条无关输入\n</USER_REQUEST>"});
        let input = json!({"step_index":8,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
            "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n引导内容\n</USER_REQUEST>"});
        let expected = text_input("引导内容");

        // 1) 仅有 MODEL 记录 -> 未命中、无 io_error。
        fs::write(&path, format!("{base}{model}\n")).unwrap();
        let mut c1 = Some(baseline.clone());
        let out1 = lookup_single(&source, &mut c1, &expected, now, TranscriptOrigin::Existing);
        assert!(out1.matched.is_empty());
        assert!(out1.suspected.is_empty());

        // 2) 混入 MODEL 与无关 USER_INPUT -> 跳过无关输入并继续命中目标。
        fs::write(&path, format!("{base}{model}\n{unrelated}\n{input}\n")).unwrap();
        let mut c2 = Some(baseline.clone());
        let out2 = lookup_single(&source, &mut c2, &expected, now, TranscriptOrigin::Existing);
        assert_eq!(out2.matched.len(), 1);
        assert_eq!(out2.matched[0].step_index, 8);

        // 3) 包含目标前 20 字但全文不同 -> 记为 suspected（认不出），绝不当精确命中。
        let long_text = "请帮我把这里的轮询超时改成一百八十秒并检查日志";
        let suspected_row = json!({"step_index":6,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
            "created_at":chrono::Utc::now().to_rfc3339(),
            "content": format!("<USER_REQUEST>\n{}（已被改写）\n</USER_REQUEST>", long_text.chars().take(20).collect::<String>())});
        fs::write(&path, format!("{base}{suspected_row}\n")).unwrap();
        let mut c3 = Some(baseline);
        let out3 = lookup_single(
            &source,
            &mut c3,
            &text_input(long_text),
            now,
            TranscriptOrigin::Existing,
        );
        assert!(out3.matched.is_empty());
        assert_eq!(out3.suspected, vec![("item-1".to_owned(), 6)]);

        // 4) 退避计算：350ms -> 700ms -> 1400ms -> 2800ms -> 5000ms。
        assert_eq!(next_lookup_backoff_delay(0), Duration::from_millis(350));
        assert_eq!(next_lookup_backoff_delay(1), Duration::from_millis(350));
        assert_eq!(next_lookup_backoff_delay(2), Duration::from_millis(700));
        assert_eq!(next_lookup_backoff_delay(3), Duration::from_millis(1400));
        assert_eq!(next_lookup_backoff_delay(4), Duration::from_millis(2800));
        assert_eq!(next_lookup_backoff_delay(5), Duration::from_secs(5));
        assert_eq!(next_lookup_backoff_delay(10), Duration::from_secs(5));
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
        let (_dir, source, path, base, cursor) = existing_transcript_fixture().await;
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
        assert_eq!(
            lookup_single(
                &source,
                &mut Some(cursor.clone()),
                &two_images,
                now,
                TranscriptOrigin::Existing
            )
            .matched
            .len(),
            1
        );
        assert!(
            lookup_single(
                &source,
                &mut Some(cursor.clone()),
                &text_input("优化菜单"),
                now,
                TranscriptOrigin::Existing
            )
            .matched
            .is_empty(),
            "带图记录不能冒充纯文本发送"
        );
        assert!(
            lookup_single(
                &source,
                &mut Some(cursor.clone()),
                &ExpectedInput {
                    text: "优化菜单".into(),
                    media_count: 1
                },
                now,
                TranscriptOrigin::Existing
            )
            .matched
            .is_empty(),
            "媒体数量不一致不能确认"
        );
        let mut multi_media = row.clone();
        multi_media["media"] = json!([
            {"mime_type": "audio/mpeg", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/voice.mp3"},
            {"mime_type": "video/mp4", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/clip.mp4"},
            {"mime_type": "application/pdf", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/spec.pdf"}
        ]);
        fs::write(&path, format!("{base}{multi_media}\n")).unwrap();
        assert_eq!(
            lookup_single(
                &source,
                &mut Some(cursor.clone()),
                &ExpectedInput {
                    text: "优化菜单".into(),
                    media_count: 3
                },
                now,
                TranscriptOrigin::Existing
            )
            .matched
            .len(),
            1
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
            assert!(
                lookup_single(
                    &source,
                    &mut Some(cursor.clone()),
                    &two_images,
                    now,
                    TranscriptOrigin::Existing
                )
                .matched
                .is_empty()
            );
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
            "旧会话缺文件不允许基线直接成功"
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
            .clone()
            .baseline(TranscriptOrigin::RewoundInPlace)
            .await
            .unwrap();
        let now = elves_core::now_ms();
        let rewound_row = json!({"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","step_index":2,
            "created_at":chrono::Utc::now().to_rfc3339(), "content":"<USER_REQUEST>\n编辑重发\n</USER_REQUEST>"});
        fs::write(&path, format!("{base}{rewound_row}\n")).unwrap();
        assert!(
            lookup_single(
                &source,
                &mut Some(cursor.clone()),
                &text_input("编辑重发"),
                now,
                TranscriptOrigin::Existing
            )
            .matched
            .is_empty(),
            "普通发送仍拒绝步骤号回退"
        );
        assert_eq!(
            lookup_single(
                &source,
                &mut Some(rewind_cursor),
                &text_input("编辑重发"),
                now,
                TranscriptOrigin::RewoundInPlace
            )
            .matched
            .len(),
            1,
            "原位 /rewind 后首次重发允许步骤号回退到 step > 0"
        );
        fs::write(&path, base).unwrap();
        let row = json!({"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","step_index":6,
            "created_at":chrono::Utc::now().to_rfc3339(), "content":"<USER_REQUEST>\n完整内容\n</USER_REQUEST>"});
        let expected = text_input("完整内容");
        assert!(
            lookup_single(
                &source,
                &mut Some(cursor.clone()),
                &expected,
                now,
                TranscriptOrigin::Existing
            )
            .matched
            .is_empty(),
            "基线本身不是接收证据"
        );
        fs::write(&path, format!("{base}{row}")).unwrap();
        let partial = lookup_single(
            &source,
            &mut Some(cursor.clone()),
            &expected,
            now,
            TranscriptOrigin::Existing,
        );
        assert!(
            partial.matched.is_empty() && !partial.read_complete,
            "不能读半行"
        );
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        assert_eq!(
            lookup_single(
                &source,
                &mut Some(cursor.clone()),
                &expected,
                now,
                TranscriptOrigin::Existing
            )
            .matched
            .len(),
            1
        );
        assert!(
            lookup_single(
                &source,
                &mut Some(cursor.clone()),
                &text_input("内容"),
                now,
                TranscriptOrigin::Existing
            )
            .matched
            .is_empty()
        );
        assert!(
            lookup_single(
                &source,
                &mut Some(fresh.clone()),
                &expected,
                now,
                TranscriptOrigin::FreshNew
            )
            .matched
            .is_empty(),
            "全新 session/new 不认非零起始步骤"
        );
        let forked_row = json!({
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "step_index": 24,
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n/learn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n/learn is a [Slash Command]:\n<LEARN>...</LEARN>\n</ADDITIONAL_METADATA>",
        });
        fs::write(&path, format!("{forked_row}\n")).unwrap();
        assert!(
            lookup_single(
                &source,
                &mut Some(fresh.clone()),
                &text_input("/learn"),
                now,
                TranscriptOrigin::FreshNew
            )
            .matched
            .is_empty(),
            "普通新会话仍拒绝 step=24"
        );
        let mut forked_cur = Some(forked_fresh.clone());
        assert_eq!(
            lookup_single(
                &source,
                &mut forked_cur,
                &text_input("/learn"),
                now,
                TranscriptOrigin::ForkedFromParent
            )
            .matched
            .len(),
            1,
            "分支/侧边会话首条自有斜杠消息应通过 step=24 严格原文核对"
        );
        // 阶段 0.6 返工 T15（恢复 cf6d8987c 原有步号重复校验）：
        // 即使首行放行了非零起始步（step=24），后续行仍须严格递增，步号重复（step=24）的后续输入必须拒绝匹配；
        // 注：按阶段 0.6 第 2.1 节“已生效：原生记录里找到这条；其他记录和它无关跳过”，同一批中跟在已合法命中
        // USER_INPUT(step=24) 后面的无关 MODEL 行不再回滚前一条已命中的输入，但非递增步号本身绝不放行。
        let dup_step_follow_user = json!({
            "step_index": 24,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n重复步号输入\n</USER_REQUEST>",
        });
        fs::write(&path, format!("{forked_row}\n{dup_step_follow_user}\n")).unwrap();
        assert!(
            lookup_single(
                &source,
                &mut forked_cur,
                &text_input("重复步号输入"),
                now,
                TranscriptOrigin::ForkedFromParent
            )
            .matched
            .is_empty(),
            "分支首行之后非递增步骤（重复 step=24）仍必须拒绝"
        );
        let dup_step_model_then_user = json!({
            "step_index": 24,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
        });
        fs::write(
            &path,
            format!("{dup_step_model_then_user}\n{dup_step_follow_user}\n"),
        )
        .unwrap();
        assert!(
            lookup_single(
                &source,
                &mut Some(forked_fresh),
                &text_input("重复步号输入"),
                now,
                TranscriptOrigin::ForkedFromParent
            )
            .matched
            .is_empty(),
            "分支首行（step=24）之后紧跟同 step=24 的后续用户输入仍必须拒绝"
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
            assert!(
                lookup_single(
                    &source,
                    &mut Some(cursor.clone()),
                    &expected,
                    now,
                    TranscriptOrigin::Existing
                )
                .matched
                .is_empty(),
                "{key}"
            );
        }
        // 已归属 step_index 不会重复匹配同一行。
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        let claimed = HashSet::from([6u64]);
        let targets = vec![exact_target("item-1", "完整内容", 0, now)];
        assert!(
            source
                .lookup_inputs(
                    &mut Some(cursor.clone()),
                    &targets,
                    LookupOptions {
                        claimed_steps: &claimed,
                        origin: TranscriptOrigin::Existing,
                        initial_skip: None,
                        full_rescan_from_since: false,
                        expect_existing_transcript: false,
                        timing: None,
                    },
                )
                .matched
                .is_empty(),
            "已归属的 step_index=6 必须被跳过"
        );
        // 阶段 0.6 第 2.1 节“怎样算同一条”：原 cf6d8987c “多条新输入不猜归属返回 Some(false)”不再适用；
        // 新规则要求几条同文输入按交付次序一一对应，只读到一条时只算第一条。
        let empty_steps = HashSet::new();
        let existing_opts = || LookupOptions {
            claimed_steps: &empty_steps,
            origin: TranscriptOrigin::Existing,
            initial_skip: None,
            full_rescan_from_since: false,
            expect_existing_transcript: false,
            timing: None,
        };
        let two_same_targets = vec![
            exact_target("same-1", "完整内容", 0, now),
            exact_target("same-2", "完整内容", 0, now),
        ];
        let one_row_out = source.lookup_inputs(
            &mut Some(cursor.clone()),
            &two_same_targets,
            existing_opts(),
        );
        assert_eq!(one_row_out.matched.len(), 1);
        assert_eq!(one_row_out.matched[0].item_id, "same-1");
        assert_eq!(one_row_out.matched[0].step_index, 6);
        let mut second = row.clone();
        second["step_index"] = json!(7);
        fs::write(&path, format!("{base}{row}\n{second}\n")).unwrap();
        let two_rows_out = source.lookup_inputs(
            &mut Some(cursor.clone()),
            &two_same_targets,
            existing_opts(),
        );
        assert_eq!(two_rows_out.matched.len(), 2);
        assert_eq!(two_rows_out.matched[0].item_id, "same-1");
        assert_eq!(two_rows_out.matched[0].step_index, 6);
        assert_eq!(two_rows_out.matched[1].item_id, "same-2");
        assert_eq!(two_rows_out.matched[1].step_index, 7);
        // 阶段 0.6 第 2.1 节第 4 条“按消息本身找，不依赖某一次读到的起点，起点失效时往回读到交给 CLI 时刻前 60 秒”：
        // 原 cf6d8987c “历史锚点变化返回 Some(false)”不再适用；锚点变化后自动回扫重建起点继续按消息本身命中。
        fs::write(&path, format!("{}{row}\n", base.replace('5', "4"))).unwrap();
        let rebuilt_out = lookup_single(
            &source,
            &mut Some(cursor),
            &expected,
            now,
            TranscriptOrigin::Existing,
        );
        assert_eq!(rebuilt_out.matched.len(), 1);
        assert_eq!(rebuilt_out.matched[0].step_index, 6);
        let mut first = row;
        first["step_index"] = json!(0);
        fs::write(&path, format!("{first}\n")).unwrap();
        assert_eq!(
            lookup_single(
                &source,
                &mut Some(fresh),
                &expected,
                now,
                TranscriptOrigin::FreshNew
            )
            .matched
            .len(),
            1
        );
    }

    #[tokio::test]
    async fn agy_steering_promotion_rolls_past_large_model_records_and_matches_consecutive_steers()
    {
        let (_dir, source, path, base, baseline) = existing_transcript_fixture().await;
        let mut cursor = Some(baseline);
        let now = elves_core::now_ms();
        let targets = vec![
            exact_target("turn-1-steer-q1", "第一条引导", 0, now),
            exact_target("turn-1-steer-q2", "第二条引导", 0, now),
        ];
        // 追加超过 PROMOTION_SCAN_LIMIT (4 MiB) 的超大单行 MODEL 记录与 CHECKPOINT，验证流式跳过而不停止查找（R2）。
        let huge_text = "x".repeat(PROMOTION_SCAN_LIMIT + 128 * 1024);
        let huge_model = json!({
            "step_index": 6,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": huge_text,
        });
        let checkpoint = json!({
            "step_index": 7,
            "type": "CHECKPOINT",
            "status": "DONE",
        });
        {
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(file, "{huge_model}").unwrap();
            writeln!(file, "{checkpoint}").unwrap();
        }
        let empty_steps = HashSet::new();
        let existing_opts = || LookupOptions {
            claimed_steps: &empty_steps,
            origin: TranscriptOrigin::Existing,
            initial_skip: None,
            full_rescan_from_since: false,
            expect_existing_transcript: false,
            timing: None,
        };
        let scan1 = source.lookup_inputs(&mut cursor, &targets, existing_opts());
        assert!(scan1.matched.is_empty() && !scan1.io_error);
        assert_eq!(cursor.as_ref().unwrap().step, Some(7));

        // 连续落盘两条引导，应按顺序一并命中并携带各自 step_index。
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
        let scan2 = source.lookup_inputs(&mut cursor, &targets, existing_opts());
        let ids: Vec<&str> = scan2.matched.iter().map(|m| m.item_id.as_str()).collect();
        assert_eq!(ids, vec!["turn-1-steer-q1", "turn-1-steer-q2"]);
        assert_eq!(scan2.matched[0].step_index, 8);
        assert_eq!(scan2.matched[1].step_index, 9);
        assert_eq!(cursor.as_ref().unwrap().step, Some(9));

        // 阶段 0.6-1：遇到非本条的陌生 USER_INPUT 时跳过继续找，不能停止查找。
        let unknown_user = json!({
            "step_index": 10,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n陌生外部输入\n</USER_REQUEST>",
        });
        let steer3 = json!({
            "step_index": 11,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n第三条引导\n</USER_REQUEST>",
        });
        {
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(file, "{unknown_user}").unwrap();
            writeln!(file, "{steer3}").unwrap();
        }
        let target3 = vec![exact_target("turn-1-steer-q3", "第三条引导", 0, now)];
        let scan3 = source.lookup_inputs(
            &mut cursor,
            &target3,
            LookupOptions {
                claimed_steps: &HashSet::new(),
                origin: TranscriptOrigin::Existing,
                initial_skip: None,
                full_rescan_from_since: false,
                expect_existing_transcript: false,
                timing: None,
            },
        );
        assert_eq!(scan3.matched.len(), 1);
        assert_eq!(scan3.matched[0].item_id, "turn-1-steer-q3");
        assert_eq!(scan3.matched[0].step_index, 11);
        assert_eq!(cursor.as_ref().unwrap().step, Some(11));

        // Exact 严格优先于 Fallback：即使队首存在一个宽泛斜杠 Fallback，精确文字引导仍命中自身而非被窃取。
        let dir2 = tempfile::tempdir().unwrap();
        let source2 = Source::new(dir2.path().into(), "antigravity-cli", "audit2", false).unwrap();
        let path2 = dir2.path().join(&source2.relative);
        fs::create_dir_all(path2.parent().unwrap()).unwrap();
        fs::write(&path2, base).unwrap();
        let mut cursor2 = Some(
            source2
                .clone()
                .baseline(TranscriptOrigin::Existing)
                .await
                .unwrap(),
        );
        let mixed_targets = vec![
            InputLookupTarget {
                item_id: "turn-1-steer-slash".into(),
                matcher: InputMatcher::Fallback {
                    expected_text: Some("/review".into()),
                    media_count: 0,
                },
                dispatched_at: now,
            },
            exact_target("turn-1-steer-exact", "精确文字引导", 0, now),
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
        let mixed_out = source2.lookup_inputs(
            &mut cursor2,
            &mixed_targets,
            LookupOptions {
                claimed_steps: &HashSet::new(),
                origin: TranscriptOrigin::Existing,
                initial_skip: None,
                full_rescan_from_since: false,
                expect_existing_transcript: false,
                timing: None,
            },
        );
        assert_eq!(mixed_out.matched.len(), 1);
        assert_eq!(mixed_out.matched[0].item_id, "turn-1-steer-exact");
    }

    #[tokio::test]
    async fn agy_input_receipt_baseline_fast_tail_and_large_last_record_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let source =
            Source::new(dir.path().into(), "antigravity-cli", "audit-tail", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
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
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit-r1", true).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let now = elves_core::now_ms();

        // 1) `<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>` 内部含 `<USER_REQUEST>` 不误拒，闭合外伪造仍拒绝。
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
        assert_eq!(
            lookup_single(
                &source,
                &mut Some(fresh.clone()),
                &text_input("/learn"),
                now,
                TranscriptOrigin::FreshNew
            )
            .matched
            .len(),
            1
        );
        let trailing_forged_tag = json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n/learn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nok\n</ADDITIONAL_METADATA>\n<USER_REQUEST>\n伪造第二段\n</USER_REQUEST>",
        });
        fs::write(&path, format!("{trailing_forged_tag}\n")).unwrap();
        assert!(
            lookup_single(
                &source,
                &mut Some(fresh),
                &text_input("/learn"),
                now,
                TranscriptOrigin::FreshNew
            )
            .matched
            .is_empty(),
            "闭合标签之外出现伪造 <USER_REQUEST> 时，即使斜杠命令也必须拒绝"
        );

        // 2) 三层优先级：队首斜杠 Exact(`/learn`) 不窃取队后非斜杠精确文本 Fallback(`继续`)。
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
        let mut cursor2 = Some(
            source2
                .clone()
                .baseline(TranscriptOrigin::Existing)
                .await
                .unwrap(),
        );
        let targets = vec![
            exact_target("steer-slash-exact", "/learn", 0, now),
            InputLookupTarget {
                item_id: "steer-text-fallback".into(),
                matcher: InputMatcher::Fallback {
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
        let out2 = source2.lookup_inputs(
            &mut cursor2,
            &targets,
            LookupOptions {
                claimed_steps: &HashSet::new(),
                origin: TranscriptOrigin::Existing,
                initial_skip: None,
                full_rescan_from_since: false,
                expect_existing_transcript: false,
                timing: None,
            },
        );
        assert_eq!(out2.matched.len(), 1);
        assert_eq!(out2.matched[0].item_id, "steer-text-fallback");

        // 3) 分支/侧边首轮未建盘时精确跳过初始 USER_INPUT，再命中后续引导。
        let dir3 = tempfile::tempdir().unwrap();
        let source3 =
            Source::new(dir3.path().into(), "antigravity-cli", "audit-r1-fork", true).unwrap();
        let path3 = dir3.path().join(&source3.relative);
        fs::create_dir_all(path3.parent().unwrap()).unwrap();
        let mut fork_cursor = source3
            .clone()
            .baseline(TranscriptOrigin::ForkedFromParent)
            .await
            .unwrap();
        let initial_fork = InitialTurnInput {
            text: Some("分支首轮提问".into()),
            media_count: 0,
            strip_side_boundary: false,
        };
        fork_cursor.allow_skip_initial_turn_user_once(Some(initial_fork.clone()));
        let mut fork_cur_opt = Some(fork_cursor);
        let fork_targets = vec![exact_target("steer-fork-1", "/learn", 0, now)];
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
        fs::write(&path3, format!("{initial_row}\n")).unwrap();
        let empty_fork_claimed = HashSet::new();
        let fork_opts = || LookupOptions {
            claimed_steps: &empty_fork_claimed,
            origin: TranscriptOrigin::ForkedFromParent,
            initial_skip: Some(&initial_fork),
            full_rescan_from_since: false,
            expect_existing_transcript: false,
            timing: None,
        };
        assert!(
            source3
                .lookup_inputs(&mut fork_cur_opt, &fork_targets, fork_opts())
                .matched
                .is_empty()
        );
        assert_eq!(fork_cur_opt.as_ref().unwrap().step, Some(24));
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path3).unwrap();
            writeln!(f, "{steer_row}").unwrap();
        }
        let fork_hit = source3.lookup_inputs(&mut fork_cur_opt, &fork_targets, fork_opts());
        assert_eq!(fork_hit.matched.len(), 1);
        assert_eq!(fork_hit.matched[0].step_index, 25);

        struct InitialSkipCase<'a> {
            session_id: &'a str,
            origin: TranscriptOrigin,
            initial_skip: InitialTurnInput,
            initial_row: Value,
            expected_initial_step: u64,
            steer_row: Value,
            expected_steer_step: u64,
            expected_item_id: &'a str,
            targets: &'a [InputLookupTarget],
        }
        async fn assert_initial_skip_then_promote(case: InitialSkipCase<'_>) {
            let dir = tempfile::tempdir().unwrap();
            let source =
                Source::new(dir.path().into(), "antigravity-cli", case.session_id, true).unwrap();
            let path = dir.path().join(&source.relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut cursor = source.clone().baseline(case.origin).await.unwrap();
            cursor.allow_skip_initial_turn_user_once(Some(case.initial_skip.clone()));
            let mut cur_opt = Some(cursor);
            let empty_claimed = HashSet::new();
            let opts = || LookupOptions {
                claimed_steps: &empty_claimed,
                origin: case.origin,
                initial_skip: Some(&case.initial_skip),
                full_rescan_from_since: false,
                expect_existing_transcript: false,
                timing: None,
            };
            fs::write(&path, format!("{}\n", case.initial_row)).unwrap();
            assert!(
                source
                    .lookup_inputs(&mut cur_opt, case.targets, opts())
                    .matched
                    .is_empty()
            );
            assert_eq!(
                cur_opt.as_ref().unwrap().step,
                Some(case.expected_initial_step)
            );
            {
                let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
                writeln!(f, "{}", case.steer_row).unwrap();
            }
            let hit = source.lookup_inputs(&mut cur_opt, case.targets, opts());
            assert_eq!(hit.matched.len(), 1);
            assert_eq!(hit.matched[0].item_id, case.expected_item_id);
            assert_eq!(hit.matched[0].step_index, case.expected_steer_step);
            assert_eq!(
                cur_opt.as_ref().unwrap().step,
                Some(case.expected_steer_step)
            );
        }

        // 4) 恢复 cf6d8987c 原有用例：首轮为纯图片无文本时同样先跳过首轮图片记录，再精确晋升后续纯图片引导。
        let img_targets = [InputLookupTarget {
            item_id: "steer-img-1".into(),
            matcher: InputMatcher::Fallback {
                expected_text: None,
                media_count: 1,
            },
            dispatched_at: now,
        }];
        assert_initial_skip_then_promote(InitialSkipCase {
            session_id: "audit-r2-img",
            origin: TranscriptOrigin::FreshNew,
            initial_skip: InitialTurnInput {
                text: None,
                media_count: 1,
                strip_side_boundary: false,
            },
            initial_row: json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "",
                "media": [{"mime_type": "image/png", "uri": "/home/u/.gemini/antigravity-cli/brain/audit-r2-img/.user_uploaded/a.png"}],
            }),
            expected_initial_step: 0,
            steer_row: json!({
                "step_index": 1,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "",
                "media": [{"mime_type": "image/png", "uri": "/home/u/.gemini/antigravity-cli/brain/audit-r2-img/.user_uploaded/b.png"}],
            }),
            expected_steer_step: 1,
            expected_item_id: "steer-img-1",
            targets: &img_targets,
        })
        .await;

        // 5) 恢复 cf6d8987c 原有用例：AGY 侧边首轮附带 <side_conversation_boundary> 物理分界前缀时，
        // 未建盘即发起引导同样精准跳过首轮初始行并晋升后续引导。
        let boundary =
            crate::antigravity::sides::build_side_first_prompt_boundary(Some("parent-id"));
        let side_text_targets = [exact_target("steer-side-1", "追加引导", 0, now)];
        assert_initial_skip_then_promote(InitialSkipCase {
            session_id: "audit-r3-side",
            origin: TranscriptOrigin::ForkedFromParent,
            initial_skip: InitialTurnInput {
                text: Some("侧边首轮提问".into()),
                media_count: 0,
                strip_side_boundary: true,
            },
            initial_row: json!({
                "step_index": 30,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": format!("<USER_REQUEST>\n{boundary}\n\n侧边首轮提问\n</USER_REQUEST>"),
            }),
            expected_initial_step: 30,
            steer_row: json!({
                "step_index": 31,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "<USER_REQUEST>\n追加引导\n</USER_REQUEST>",
            }),
            expected_steer_step: 31,
            expected_item_id: "steer-side-1",
            targets: &side_text_targets,
        })
        .await;

        // 6) AGY 侧边首轮为纯图片 + 物理分界边界前缀跳过。
        let side_targets = [exact_target("steer-side-img-1", "看下这张图", 0, now)];
        assert_initial_skip_then_promote(InitialSkipCase {
            session_id: "audit-r4-side-img",
            origin: TranscriptOrigin::ForkedFromParent,
            initial_skip: InitialTurnInput {
                text: None,
                media_count: 1,
                strip_side_boundary: true,
            },
            initial_row: json!({
                "step_index": 40,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": format!("<USER_REQUEST>\n{boundary}\n</USER_REQUEST>"),
                "media": [{"mime_type": "image/png", "uri": "/home/u/.gemini/antigravity-cli/brain/audit-r4-side-img/.user_uploaded/p.png"}],
            }),
            expected_initial_step: 40,
            steer_row: json!({
                "step_index": 41,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "<USER_REQUEST>\n看下这张图\n</USER_REQUEST>",
            }),
            expected_steer_step: 41,
            expected_item_id: "steer-side-img-1",
            targets: &side_targets,
        })
        .await;
    }

    #[tokio::test]
    async fn full_rescan_from_none_cursor_recovers_after_baseline_failure() {
        // 阶段 0.6-1：即使发出前没有游标（baseline 返回 None），唯一查找函数仍能回扫并找到新写入的 USER_INPUT。
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "recover-1", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let now = elves_core::now_ms();
        fs::write(
            &path,
            format!(
                "{}\n{}\n",
                json!({"step_index": 5, "type": "PLANNER_RESPONSE"}),
                json!({
                    "step_index": 6,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "content": "<USER_REQUEST>\n无基线恢复\n</USER_REQUEST>",
                })
            ),
        )
        .unwrap();
        let mut no_cursor: Option<Cursor> = None;
        let targets = vec![exact_target("item-recover", "无基线恢复", 0, now)];
        let out = source.lookup_inputs(
            &mut no_cursor,
            &targets,
            LookupOptions {
                claimed_steps: &HashSet::new(),
                origin: TranscriptOrigin::Existing,
                initial_skip: None,
                full_rescan_from_since: false,
                expect_existing_transcript: false,
                timing: None,
            },
        );
        assert_eq!(out.matched.len(), 1);
        assert_eq!(out.matched[0].step_index, 6);
        assert!(no_cursor.is_some());
    }
}
