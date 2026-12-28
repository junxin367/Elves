//! Antigravity 本地消息信箱（`~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain/<native_id>/.system_generated/messages/`）
//! 安全清理模块（AGY-017）。
//!
//! 边界与合规说明（见 `AGENTS.md` 与 `docs/product-standards/providers/antigravity.md`）：
//! - 仅访问非敏感本地会话信箱与有效转录目录，绝不读取 `oauth_creds.json` 等任何凭据文件；
//! - 本机实例经 `valid_native_id`、`valid_app_data_dir` 与 `safe_descendant_path_strict`
//!   逐级 `symlink_metadata` 拒绝符号链接与 Windows NTFS Junction 并校验 `canonicalize` 前缀；
//! - WSL 实例必须先经 `Antigravity::is_wsl_running` 确认发行版处于 `Running` 态（`Stopped` 绝不唤醒），
//!   再经 `CachedScript::new("wsl_mailbox.py", ...)` 与 `wsl_worker::run_pooled_script` 的 `stdin` 管道执行，
//!   在目标 `(distro, user)` 内经 `os.lstat` 拒绝符号链接后原子清理；
//! - 仅精准摘除尚未进入有效 `transcript[_full].jsonl`、且未在 `read.json` 标记已读或仍挂在 `undelivered/`
//!   的用户侧（`sender == "user"`）待投递输入消息；完整保留 subagent、background task、system 通知、
//!   已投递历史用户消息及无关文件。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use super::{
    MAX_TRANSCRIPT_BYTES, NativeUserClassification, PRODUCT_DATA_DIRS, classify_native_user_entry,
    classify_wsl_script_failure, collect_active_transcript_rows, extract_user_request_text,
    safe_descendant_path_strict, valid_app_data_dir, valid_native_id, valid_wsl_username,
};

const MAX_READ_INDEX_BYTES: u64 = 8 * 1024 * 1024;
const MAX_MAILBOX_MESSAGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_MAILBOX_SCAN_ENTRIES: usize = 2000;
/// `transcript_full.jsonl` 的 `created_at` 可能为秒级截断，比同机信箱 `timestamp` 晚或早最多 1~2 秒。
const TRANSCRIPT_SUBSECOND_SLACK_MS: u64 = 2_000;
/// 时机 A（引导判定 `Ineffective`）派发时间窗口容差：向前容忍 60 秒跨 WSL/宿主机时钟偏差，向后容忍 10 分钟慢轮取消。
const TARGET_TIME_SLACK_BEFORE_MS: u64 = 60_000;
const TARGET_TIME_SLACK_AFTER_MS: u64 = 600_000;

/// 单条待精准清理的未生效引导目标（时机 A：两遍转录核对确认 `Ineffective` 退回排队区时使用）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MailboxCleanupTarget {
    /// 经空白折叠归一化后的用户正文（为空仅代表纯媒体/无文本输入）。
    pub normalized_text: String,
    /// 引导交给 CLI 的派发时刻（Unix 毫秒）。
    pub dispatched_at_ms: u64,
}

/// 信箱清理模式：
/// - `Targeted`（时机 A）：按未生效引导的归一化正文与派发时间窗口精准摘除对应的未投递用户消息；
/// - `AllUndeliveredUser`（时机 B）：`/rewind` 回退完成后、启动新宿主派发前，清理该会话所有残留未投递用户消息。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum MailboxCleanupMode {
    Targeted(Vec<MailboxCleanupTarget>),
    AllUndeliveredUser,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct MailboxCleanupReport {
    pub removed_ids: Vec<String>,
    pub removed_markers: usize,
    pub removed_messages: usize,
    pub skipped_non_user: usize,
    pub skipped_delivered: usize,
    pub skipped_unmatched: usize,
}

#[derive(Debug)]
struct EffectiveTranscriptInput {
    normalized_text: String,
    media_count: usize,
    created_at_ms: Option<u64>,
    claimed: bool,
}

#[derive(Debug)]
struct ParsedMailboxUserMessage {
    file_name: String,
    msg_id: String,
    normalized_text: String,
    timestamp_ms: u64,
    is_read: bool,
    marker_files: Vec<String>,
}

/// 统一归一化用户正文（剥离可选 `<USER_REQUEST>` 与 `<side_conversation_boundary>` 包装，并复用 `collapse_whitespace_text`）。
pub(crate) fn normalize_mailbox_user_text(raw: &str) -> String {
    let unwrapped = if raw.contains("<USER_REQUEST>") {
        extract_user_request_text(raw)
    } else {
        raw.to_owned()
    };
    let clean = crate::antigravity::sides::strip_side_boundary_prefix(&unwrapped)
        .unwrap_or(unwrapped.as_str());
    elves_session_store::collapse_whitespace_text(clean)
}

fn is_safe_mailbox_entry_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !matches!(name, "." | "..")
        && !name.contains(['/', '\\', '\0'])
}

fn extract_mailbox_message_text(msg: &Value) -> String {
    if let Some(text) = msg.get("content").and_then(Value::as_str) {
        return normalize_mailbox_user_text(text);
    }
    if let Some(parts) = msg.get("content").and_then(Value::as_array) {
        return normalize_mailbox_user_text(&elves_core::join_json_text_parts(parts));
    }
    if let Some(text) = msg.get("text").and_then(Value::as_str) {
        return normalize_mailbox_user_text(text);
    }
    String::new()
}

fn extract_mailbox_timestamp_ms(msg: &Value, meta: &std::fs::Metadata) -> u64 {
    elves_core::rfc3339_field_ms(msg, "timestamp")
        .or_else(|| elves_core::rfc3339_field_ms(msg, "created_at"))
        .or_else(|| msg.get("timestampMs").and_then(Value::as_u64))
        .unwrap_or_else(|| (elves_core::metadata_mtime_nanos(meta) / 1_000_000) as u64)
}

fn parse_read_index(path: &Path) -> Result<HashSet<String>, String> {
    let raw = std::fs::read_to_string(path).map_err(|err| format!("读取已读索引失败：{err}"))?;
    let parsed: Value =
        serde_json::from_str(&raw).map_err(|err| format!("解析已读索引失败：{err}"))?;
    let Some(obj) = parsed.as_object() else {
        return Err("原生消息已读索引格式无效".into());
    };
    let mut ids = HashSet::with_capacity(obj.len());
    for (key, value) in obj {
        if value.as_bool() == Some(true) {
            ids.insert(key.clone());
        }
    }
    Ok(ids)
}

fn load_effective_transcript_inputs(
    gemini_root: &Path,
    product: &str,
    native_id: &str,
) -> Result<Vec<EffectiveTranscriptInput>, String> {
    let mut chosen: Option<PathBuf> = None;
    let mut saw_oversized = false;
    for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
        let Some((path, meta)) = safe_descendant_path_strict(
            gemini_root,
            &[
                product,
                "brain",
                native_id,
                ".system_generated",
                "logs",
                filename,
            ],
        )?
        else {
            continue;
        };
        if !meta.is_file() {
            return Err("原生转录路径不是普通文件".into());
        }
        if meta.len() > MAX_TRANSCRIPT_BYTES {
            saw_oversized = true;
            continue;
        }
        chosen = Some(path);
        break;
    }
    let Some(transcript_path) = chosen else {
        if saw_oversized {
            return Err("原生转录超过 32 MiB 核验上限，保守跳过信箱清理".into());
        }
        return Ok(Vec::new());
    };
    let text = std::fs::read_to_string(&transcript_path)
        .map_err(|err| format!("读取原生转录失败：{err}"))?;
    let active_rows = collect_active_transcript_rows(&text);
    let mut inputs = Vec::new();
    for entry in active_rows.into_iter().flatten().map(|(_, e)| e) {
        if entry["type"].as_str() != Some("USER_INPUT") && entry["source"].as_str() != Some("USER")
        {
            continue;
        }
        let created_at_ms = elves_core::rfc3339_field_ms(&entry, "created_at");
        match classify_native_user_entry(&entry) {
            NativeUserClassification::TurnInput { identity, .. } => {
                inputs.push(EffectiveTranscriptInput {
                    normalized_text: elves_session_store::collapse_whitespace_text(&identity.text),
                    media_count: identity.media_count,
                    created_at_ms,
                    claimed: false,
                });
            }
            NativeUserClassification::ManualCompact => {
                inputs.push(EffectiveTranscriptInput {
                    normalized_text: "/compact".to_owned(),
                    media_count: 0,
                    created_at_ms,
                    claimed: false,
                });
            }
            NativeUserClassification::IgnoredEmpty => {}
        }
    }
    Ok(inputs)
}

fn scan_undelivered_markers(
    gemini_root: &Path,
    product: &str,
    native_id: &str,
) -> Result<HashMap<String, Vec<String>>, String> {
    let mut markers: HashMap<String, Vec<String>> = HashMap::new();
    let Some((undelivered_dir, meta)) = safe_descendant_path_strict(
        gemini_root,
        &[
            product,
            "brain",
            native_id,
            ".system_generated",
            "messages",
            "undelivered",
        ],
    )?
    else {
        return Ok(markers);
    };
    if !meta.is_dir() {
        return Err("原生未投递信箱目录不是普通目录".into());
    }
    let entries = std::fs::read_dir(&undelivered_dir)
        .map_err(|err| format!("读取未投递信箱目录失败：{err}"))?;
    for (scanned, entry) in entries.enumerate() {
        if scanned >= MAX_MAILBOX_SCAN_ENTRIES {
            return Err("未投递信箱条目超过安全扫描上限".into());
        }
        let entry = entry.map_err(|err| format!("读取未投递信箱条目失败：{err}"))?;
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if !is_safe_mailbox_entry_name(&file_name) {
            return Err("未投递信箱存在非法文件名".into());
        }
        let entry_meta = std::fs::symlink_metadata(entry.path())
            .map_err(|err| format!("读取未投递信箱元数据失败：{err}"))?;
        if elves_core::is_link_metadata(&entry_meta) {
            return Err("原生未投递信箱包含符号链接或重解析点".into());
        }
        if !entry_meta.is_file() {
            continue;
        }
        let key = file_name
            .strip_suffix(".json")
            .unwrap_or(&file_name)
            .to_owned();
        markers.entry(key).or_default().push(file_name);
    }
    Ok(markers)
}

fn claim_matching_transcript_input(
    transcript_inputs: &mut [EffectiveTranscriptInput],
    normalized_text: &str,
    msg_ts_ms: u64,
) -> bool {
    for input in transcript_inputs.iter_mut() {
        if input.claimed || input.normalized_text != normalized_text {
            continue;
        }
        if normalized_text.is_empty() && input.media_count == 0 {
            continue;
        }
        if msg_ts_ms > 0
            && let Some(entry_ts_ms) = input.created_at_ms
            && entry_ts_ms.saturating_add(TRANSCRIPT_SUBSECOND_SLACK_MS) < msg_ts_ms
        {
            continue;
        }
        input.claimed = true;
        return true;
    }
    false
}

fn target_matches_message(target: &MailboxCleanupTarget, msg: &ParsedMailboxUserMessage) -> bool {
    if target.normalized_text != msg.normalized_text {
        return false;
    }
    if target.dispatched_at_ms == 0 {
        return true;
    }
    if msg.timestamp_ms == 0 {
        return false;
    }
    let min_ts = target
        .dispatched_at_ms
        .saturating_sub(TARGET_TIME_SLACK_BEFORE_MS);
    let max_ts = target
        .dispatched_at_ms
        .saturating_add(TARGET_TIME_SLACK_AFTER_MS);
    msg.timestamp_ms >= min_ts && msg.timestamp_ms <= max_ts
}

fn remove_safe_mailbox_file(gemini_root: &Path, components: &[&str]) -> Result<bool, String> {
    let Some((path, meta)) = safe_descendant_path_strict(gemini_root, components)? else {
        return Ok(false);
    };
    if !meta.is_file() {
        return Err("待清理信箱目标不是普通文件".into());
    }
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!("清理原生未投递信箱文件失败：{err}")),
    }
}

fn collect_marker_files(
    undelivered_markers: &HashMap<String, Vec<String>>,
    stem: &str,
    msg_id: &str,
) -> Vec<String> {
    let mut out = Vec::new();
    for key in [stem, msg_id] {
        if let Some(files) = undelivered_markers.get(key) {
            for file in files {
                if !out.contains(file) {
                    out.push(file.clone());
                }
            }
        }
    }
    out
}

fn cleanup_product_mailbox(
    gemini_root: &Path,
    product: &str,
    native_id: &str,
    mode: &MailboxCleanupMode,
    claimed_targets: &mut [bool],
    report: &mut MailboxCleanupReport,
) -> Result<(), String> {
    let Some((messages_dir, messages_meta)) = safe_descendant_path_strict(
        gemini_root,
        &[product, "brain", native_id, ".system_generated", "messages"],
    )?
    else {
        return Ok(());
    };
    if !messages_meta.is_dir() {
        return Err("原生消息信箱路径不是普通目录".into());
    }
    let read_index = match safe_descendant_path_strict(
        gemini_root,
        &[
            product,
            "brain",
            native_id,
            ".system_generated",
            "messages",
            "read.json",
        ],
    )? {
        Some((read_path, read_meta)) => {
            if !read_meta.is_file() || read_meta.len() > MAX_READ_INDEX_BYTES {
                return Err("原生消息已读索引异常或超限".into());
            }
            parse_read_index(&read_path)?
        }
        None => HashSet::new(),
    };
    let undelivered_markers = scan_undelivered_markers(gemini_root, product, native_id)?;
    let mut transcript_inputs = load_effective_transcript_inputs(gemini_root, product, native_id)?;

    let entries =
        std::fs::read_dir(&messages_dir).map_err(|err| format!("读取原生信箱目录失败：{err}"))?;
    let mut user_messages: Vec<ParsedMailboxUserMessage> = Vec::new();
    for (scanned, entry) in entries.enumerate() {
        if scanned >= MAX_MAILBOX_SCAN_ENTRIES {
            return Err("原生消息信箱条目超过安全扫描上限".into());
        }
        let entry = entry.map_err(|err| format!("读取原生信箱条目失败：{err}"))?;
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if matches!(file_name.as_str(), "read.json" | "undelivered") {
            continue;
        }
        if !is_safe_mailbox_entry_name(&file_name) {
            return Err("原生信箱存在非法文件名".into());
        }
        let meta = std::fs::symlink_metadata(entry.path())
            .map_err(|err| format!("读取原生信箱元数据失败：{err}"))?;
        if elves_core::is_link_metadata(&meta) {
            return Err("原生消息信箱包含符号链接或重解析点".into());
        }
        if !meta.is_file() {
            continue;
        }
        let Some(stem) = file_name.strip_suffix(".json") else {
            report.skipped_non_user += 1;
            continue;
        };
        if meta.len() > MAX_MAILBOX_MESSAGE_BYTES {
            report.skipped_non_user += 1;
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(entry.path()) else {
            report.skipped_non_user += 1;
            continue;
        };
        let Ok(msg) = serde_json::from_str::<Value>(&raw) else {
            report.skipped_non_user += 1;
            continue;
        };
        if msg.get("sender").and_then(Value::as_str) != Some("user") {
            report.skipped_non_user += 1;
            continue;
        }
        if let Some(recipient) = msg.get("recipient").and_then(Value::as_str)
            && !recipient.is_empty()
            && recipient != native_id
        {
            report.skipped_non_user += 1;
            continue;
        }
        let msg_id = msg
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| is_safe_mailbox_entry_name(s))
            .unwrap_or(stem)
            .to_owned();
        let is_read = read_index.contains(&msg_id) || read_index.contains(stem);
        let marker_files = collect_marker_files(&undelivered_markers, stem, &msg_id);
        let normalized_text = extract_mailbox_message_text(&msg);
        let timestamp_ms = extract_mailbox_timestamp_ms(&msg, &meta);
        user_messages.push(ParsedMailboxUserMessage {
            file_name,
            msg_id,
            normalized_text,
            timestamp_ms,
            is_read,
            marker_files,
        });
    }

    user_messages.sort_by(|a, b| {
        a.timestamp_ms
            .cmp(&b.timestamp_ms)
            .then_with(|| a.file_name.cmp(&b.file_name))
    });

    // 第一遍：已读且无 undelivered 标记的历史消息永不删除，并先认领有效转录中的对应条目，
    // 防止同文二次误发时被旧轮次历史误判为“已进入有效转录”。
    let mut pending_candidates: Vec<ParsedMailboxUserMessage> = Vec::new();
    for msg in user_messages {
        if msg.is_read && msg.marker_files.is_empty() {
            let _ = claim_matching_transcript_input(
                &mut transcript_inputs,
                &msg.normalized_text,
                msg.timestamp_ms,
            );
            report.skipped_delivered += 1;
        } else {
            pending_candidates.push(msg);
        }
    }

    // 第二遍：对仍未标已读或仍挂在 `undelivered/` 中的用户消息逐条核对是否已落入有效转录；
    // 确认未投递且符合清理范围时，先摘除 `undelivered/` 标记再删除 `<id>.json`。
    for msg in pending_candidates {
        if claim_matching_transcript_input(
            &mut transcript_inputs,
            &msg.normalized_text,
            msg.timestamp_ms,
        ) {
            report.skipped_delivered += 1;
            continue;
        }
        let should_remove = match mode {
            MailboxCleanupMode::AllUndeliveredUser => true,
            MailboxCleanupMode::Targeted(targets) => {
                let matched_idx = targets
                    .iter()
                    .enumerate()
                    .find(|(idx, target)| {
                        !claimed_targets[*idx] && target_matches_message(target, &msg)
                    })
                    .map(|(idx, _)| idx);
                if let Some(idx) = matched_idx {
                    claimed_targets[idx] = true;
                    true
                } else {
                    false
                }
            }
        };
        if !should_remove {
            report.skipped_unmatched += 1;
            continue;
        }
        for marker in &msg.marker_files {
            if remove_safe_mailbox_file(
                gemini_root,
                &[
                    product,
                    "brain",
                    native_id,
                    ".system_generated",
                    "messages",
                    "undelivered",
                    marker.as_str(),
                ],
            )? {
                report.removed_markers += 1;
            }
        }
        if remove_safe_mailbox_file(
            gemini_root,
            &[
                product,
                "brain",
                native_id,
                ".system_generated",
                "messages",
                msg.file_name.as_str(),
            ],
        )? {
            report.removed_messages += 1;
        }
        report.removed_ids.push(msg.msg_id);
    }
    Ok(())
}

/// 本机（Windows / macOS / Linux）安全清理 Antigravity 会话 `.system_generated/messages/` 中尚未进入有效转录的用户侧未投递消息。
pub(crate) fn cleanup_local_undelivered_user_messages(
    gemini_root: &Path,
    app_data_dir: Option<&str>,
    native_id: &str,
    mode: &MailboxCleanupMode,
) -> Result<MailboxCleanupReport, String> {
    if !valid_native_id(native_id) {
        return Err("原生会话 ID 无效".into());
    }
    if !gemini_root.is_absolute() {
        return Err("原生根目录路径无效".into());
    }
    if let Some(dir) = app_data_dir
        && !valid_app_data_dir(dir)
    {
        return Err("原生产品数据目录无效".into());
    }
    if let MailboxCleanupMode::Targeted(targets) = mode
        && targets.is_empty()
    {
        return Ok(MailboxCleanupReport::default());
    }
    let products: &[&str] = match app_data_dir {
        Some(dir) => std::slice::from_ref(
            PRODUCT_DATA_DIRS
                .iter()
                .find(|candidate| **candidate == dir)
                .ok_or_else(|| "原生产品数据目录无效".to_owned())?,
        ),
        None => PRODUCT_DATA_DIRS,
    };
    let target_len = match mode {
        MailboxCleanupMode::Targeted(targets) => targets.len(),
        MailboxCleanupMode::AllUndeliveredUser => 0,
    };
    let mut claimed_targets = vec![false; target_len];
    let mut report = MailboxCleanupReport::default();
    for product in products {
        cleanup_product_mailbox(
            gemini_root,
            product,
            native_id,
            mode,
            &mut claimed_targets,
            &mut report,
        )?;
    }
    Ok(report)
}

const WSL_MAILBOX_PYTHON_SCRIPT: &str = r#"import datetime, json, os, stat, sys

PRODUCTS = ("antigravity", "antigravity-cli", "antigravity-ide")
MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024
MAX_READ_INDEX_BYTES = 8 * 1024 * 1024
MAX_MESSAGE_BYTES = 16 * 1024 * 1024
MAX_SCAN_ENTRIES = 2000
TRANSCRIPT_SUBSECOND_SLACK_MS = 2000
TARGET_SLACK_BEFORE_MS = 60000
TARGET_SLACK_AFTER_MS = 600000
SIDE_OPEN = "<side_conversation_boundary>"
SIDE_CLOSE = "</side_conversation_boundary>"

def is_link_stat(st):
    return stat.S_ISLNK(st.st_mode) or bool(getattr(st, "st_reparse_tag", 0))

def safe_inside(base, target):
    try:
        return os.path.commonpath([base, target]) == base
    except ValueError:
        return False

def is_safe_name(name):
    return (
        isinstance(name, str)
        and 0 < len(name) <= 255
        and name not in (".", "..")
        and "/" not in name
        and "\\" not in name
        and "\x00" not in name
    )

def valid_native_id(nid):
    if not isinstance(nid, str) or not (0 < len(nid) <= 128) or nid in (".", ".."):
        return False
    return all(ch.isascii() and (ch.isalnum() or ch in "-_") for ch in nid)

def safe_descendant_strict(root_real, parts):
    cur = root_real
    last_st = None
    for idx, part in enumerate(parts):
        if not is_safe_name(part):
            raise ValueError("invalid_path_component")
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            return None, None
        if is_link_stat(st):
            raise ValueError("symlink_or_reparse")
        if idx + 1 < len(parts) and not stat.S_ISDIR(st.st_mode):
            raise ValueError("intermediate_not_dir")
        last_st = st
    real = os.path.realpath(cur)
    if not safe_inside(root_real, real):
        raise ValueError("path_escape")
    return cur, last_st

def parse_rfc3339_ms(raw):
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    if "." in s:
        dot = s.find(".")
        tz_pos = len(s)
        for sign in ("+", "-"):
            idx = s.find(sign, dot)
            if idx != -1:
                tz_pos = min(tz_pos, idx)
        frac = s[dot + 1 : tz_pos]
        if frac.isdigit():
            frac6 = (frac[:6]).ljust(6, "0")
            s = s[: dot + 1] + frac6 + s[tz_pos:]
    try:
        dt = datetime.datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    ms = int(dt.timestamp() * 1000)
    return ms if ms >= 0 else None

def extract_user_request_text(raw):
    start = raw.find("<USER_REQUEST>")
    if start != -1:
        after = raw[start + len("<USER_REQUEST>") :]
        end = after.rfind("</USER_REQUEST>")
        return (after[:end] if end != -1 else after).strip()
    without_meta = raw
    for marker in (
        "<ADDITIONAL_METADATA>",
        "<USER_SETTINGS>",
        "The following is an <EPHEMERAL_MESSAGE>",
        "<EPHEMERAL_MESSAGE>",
        "The following is a <SYSTEM_MESSAGE>",
        "<SYSTEM_MESSAGE>",
    ):
        without_meta = without_meta.split(marker, 1)[0]
    return without_meta.strip()

def strip_side_boundary(raw):
    trimmed = raw.lstrip()
    if trimmed.startswith(SIDE_OPEN):
        end = trimmed.find(SIDE_CLOSE)
        if end != -1:
            return trimmed[end + len(SIDE_CLOSE) :]
    return raw

def collapse_ws(text):
    return " ".join(text.split())

def normalize_mailbox_text(raw):
    unwrapped = extract_user_request_text(raw) if "<USER_REQUEST>" in raw else raw
    return collapse_ws(strip_side_boundary(unwrapped))

def extract_message_text(msg):
    content = msg.get("content")
    if isinstance(content, str):
        return normalize_mailbox_text(content)
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return normalize_mailbox_text("\n".join(parts))
    text = msg.get("text")
    if isinstance(text, str):
        return normalize_mailbox_text(text)
    return ""

def classify_transcript_user(entry):
    raw_content = entry.get("content")
    raw_text = extract_user_request_text(raw_content if isinstance(raw_content, str) else "")
    clean = strip_side_boundary(raw_text).strip()
    media = entry.get("media")
    media_count = len(media) if isinstance(media, list) else 0
    if clean == "/compact" and media_count == 0:
        return ("compact", "/compact", 0)
    if not clean and media_count == 0:
        return ("empty", "", 0)
    return ("turn", collapse_ws(clean), media_count)

def load_effective_transcript_inputs(root_real, product, nid):
    chosen = None
    saw_oversized = False
    for fname in ("transcript_full.jsonl", "transcript.jsonl"):
        path, st = safe_descendant_strict(
            root_real, (product, "brain", nid, ".system_generated", "logs", fname)
        )
        if path is None:
            continue
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("transcript_not_file")
        if st.st_size > MAX_TRANSCRIPT_BYTES:
            saw_oversized = True
            continue
        chosen = path
        break
    if chosen is None:
        if saw_oversized:
            raise ValueError("transcript_too_large")
        return []
    with open(chosen, "r", encoding="utf-8") as fh:
        raw_text = fh.read()
    rows = []
    for line in raw_text.splitlines():
        trimmed = line.strip()
        if not trimmed:
            continue
        try:
            entry = json.loads(trimmed)
        except ValueError:
            rows.append(None)
            continue
        if not isinstance(entry, dict):
            rows.append(None)
            continue
        is_user = entry.get("type") == "USER_INPUT" or entry.get("source") == "USER"
        step = entry.get("step_index")
        if is_user and isinstance(step, int) and not isinstance(step, bool) and step >= 0:
            kind, _, _ = classify_transcript_user(entry)
            if kind != "empty":
                cut_idx = None
                for idx, row in enumerate(rows):
                    if isinstance(row, dict):
                        ex = row.get("step_index")
                        if isinstance(ex, int) and not isinstance(ex, bool) and ex >= step:
                            cut_idx = idx
                            break
                if cut_idx is not None:
                    ex_ts = parse_rfc3339_ms(rows[cut_idx].get("created_at"))
                    new_ts = parse_rfc3339_ms(entry.get("created_at"))
                    if step > 0 or (ex_ts is not None and new_ts is not None and new_ts > ex_ts):
                        rows = rows[:cut_idx]
        rows.append(entry)
    out = []
    for entry in rows:
        if not isinstance(entry, dict):
            continue
        if entry.get("type") != "USER_INPUT" and entry.get("source") != "USER":
            continue
        kind, norm, media_count = classify_transcript_user(entry)
        if kind == "empty":
            continue
        out.append({
            "text": norm,
            "mediaCount": media_count,
            "tsMs": parse_rfc3339_ms(entry.get("created_at")),
            "claimed": False,
        })
    return out

def claim_transcript(inputs, norm_text, msg_ts):
    for item in inputs:
        if item["claimed"] or item["text"] != norm_text:
            continue
        if not norm_text and item["mediaCount"] == 0:
            continue
        if msg_ts > 0 and item["tsMs"] is not None and item["tsMs"] + TRANSCRIPT_SUBSECOND_SLACK_MS < msg_ts:
            continue
        item["claimed"] = True
        return True
    return False

def target_matches(target, msg):
    if target["normalizedText"] != msg["text"]:
        return False
    disp = target["dispatchedAtMs"]
    if disp == 0:
        return True
    ts = msg["tsMs"]
    if ts == 0:
        return False
    return (disp - TARGET_SLACK_BEFORE_MS) <= ts <= (disp + TARGET_SLACK_AFTER_MS)

def safe_unlink(root_real, parts):
    path, st = safe_descendant_strict(root_real, parts)
    if path is None:
        return False
    if not stat.S_ISREG(st.st_mode):
        raise ValueError("unlink_not_file")
    try:
        os.unlink(path)
        return True
    except FileNotFoundError:
        return False

def main():
    payload = json.loads(sys.stdin.read() or "{}")
    nid = payload.get("nativeId", "")
    app_dir = payload.get("appDataDir")
    mode = payload.get("mode", "all")
    targets = payload.get("targets") or []
    if not valid_native_id(nid):
        raise ValueError("invalid_native_id")
    if app_dir is not None and app_dir not in PRODUCTS:
        raise ValueError("invalid_app_data_dir")
    if mode not in ("all", "targeted"):
        raise ValueError("invalid_mode")
    report = {
        "ok": True,
        "removedIds": [],
        "removedMarkers": 0,
        "removedMessages": 0,
        "skippedNonUser": 0,
        "skippedDelivered": 0,
        "skippedUnmatched": 0,
    }
    if mode == "targeted" and not targets:
        print(json.dumps(report))
        return
    gemini = os.path.expanduser("~/.gemini")
    try:
        root_st = os.lstat(gemini)
    except FileNotFoundError:
        print(json.dumps(report))
        return
    if is_link_stat(root_st) or not stat.S_ISDIR(root_st.st_mode):
        raise ValueError("invalid_gemini_root")
    root_real = os.path.realpath(gemini)
    claimed_targets = [False] * len(targets)
    products = (app_dir,) if app_dir is not None else PRODUCTS
    for prod in products:
        msg_dir, msg_st = safe_descendant_strict(
            root_real, (prod, "brain", nid, ".system_generated", "messages")
        )
        if msg_dir is None:
            continue
        if not stat.S_ISDIR(msg_st.st_mode):
            raise ValueError("messages_not_dir")
        read_ids = set()
        read_path, read_st = safe_descendant_strict(
            root_real, (prod, "brain", nid, ".system_generated", "messages", "read.json")
        )
        if read_path is not None:
            if not stat.S_ISREG(read_st.st_mode) or read_st.st_size > MAX_READ_INDEX_BYTES:
                raise ValueError("invalid_read_index")
            with open(read_path, "r", encoding="utf-8") as fh:
                read_obj = json.load(fh)
            if not isinstance(read_obj, dict):
                raise ValueError("invalid_read_index")
            for k, v in read_obj.items():
                if v is True:
                    read_ids.add(k)
        undelivered_markers = {}
        undel_dir, undel_st = safe_descendant_strict(
            root_real, (prod, "brain", nid, ".system_generated", "messages", "undelivered")
        )
        if undel_dir is not None:
            if not stat.S_ISDIR(undel_st.st_mode):
                raise ValueError("undelivered_not_dir")
            names = os.listdir(undel_dir)
            if len(names) > MAX_SCAN_ENTRIES:
                raise ValueError("undelivered_scan_overflow")
            for name in names:
                if not is_safe_name(name):
                    raise ValueError("invalid_undelivered_name")
                st = os.lstat(os.path.join(undel_dir, name))
                if is_link_stat(st):
                    raise ValueError("symlink_or_reparse")
                if not stat.S_ISREG(st.st_mode):
                    continue
                key = name[:-5] if name.endswith(".json") else name
                undelivered_markers.setdefault(key, []).append(name)
        transcript_inputs = load_effective_transcript_inputs(root_real, prod, nid)
        msg_names = os.listdir(msg_dir)
        if len(msg_names) > MAX_SCAN_ENTRIES:
            raise ValueError("mailbox_scan_overflow")
        user_msgs = []
        for name in msg_names:
            if name in ("read.json", "undelivered"):
                continue
            if not is_safe_name(name):
                raise ValueError("invalid_mailbox_name")
            full = os.path.join(msg_dir, name)
            st = os.lstat(full)
            if is_link_stat(st):
                raise ValueError("symlink_or_reparse")
            if not stat.S_ISREG(st.st_mode):
                continue
            if not name.endswith(".json") or st.st_size > MAX_MESSAGE_BYTES:
                report["skippedNonUser"] += 1
                continue
            stem = name[:-5]
            try:
                with open(full, "r", encoding="utf-8") as fh:
                    obj = json.load(fh)
            except Exception:
                report["skippedNonUser"] += 1
                continue
            if not isinstance(obj, dict) or obj.get("sender") != "user":
                report["skippedNonUser"] += 1
                continue
            recipient = obj.get("recipient")
            if isinstance(recipient, str) and recipient and recipient != nid:
                report["skippedNonUser"] += 1
                continue
            raw_id = obj.get("id")
            msg_id = raw_id if is_safe_name(raw_id) else stem
            is_read = (msg_id in read_ids) or (stem in read_ids)
            markers = []
            for key in (stem, msg_id):
                for mf in undelivered_markers.get(key, ()):
                    if mf not in markers:
                        markers.append(mf)
            raw_ts_ms = obj.get("timestampMs")
            ts_ms = (
                parse_rfc3339_ms(obj.get("timestamp"))
                or parse_rfc3339_ms(obj.get("created_at"))
                or (raw_ts_ms if isinstance(raw_ts_ms, int) and not isinstance(raw_ts_ms, bool) else None)
                or int(st.st_mtime * 1000)
            )
            user_msgs.append({
                "fileName": name,
                "msgId": msg_id,
                "text": extract_message_text(obj),
                "tsMs": ts_ms,
                "isRead": is_read,
                "markers": markers,
            })
        user_msgs.sort(key=lambda m: (m["tsMs"], m["fileName"]))
        pending = []
        for msg in user_msgs:
            if msg["isRead"] and not msg["markers"]:
                claim_transcript(transcript_inputs, msg["text"], msg["tsMs"])
                report["skippedDelivered"] += 1
            else:
                pending.append(msg)
        for msg in pending:
            if claim_transcript(transcript_inputs, msg["text"], msg["tsMs"]):
                report["skippedDelivered"] += 1
                continue
            should_remove = False
            if mode == "all":
                should_remove = True
            else:
                for idx, target in enumerate(targets):
                    if not claimed_targets[idx] and target_matches(target, msg):
                        claimed_targets[idx] = True
                        should_remove = True
                        break
            if not should_remove:
                report["skippedUnmatched"] += 1
                continue
            for mf in msg["markers"]:
                if safe_unlink(
                    root_real, (prod, "brain", nid, ".system_generated", "messages", "undelivered", mf)
                ):
                    report["removedMarkers"] += 1
            if safe_unlink(
                root_real, (prod, "brain", nid, ".system_generated", "messages", msg["fileName"])
            ):
                report["removedMessages"] += 1
            report["removedIds"].append(msg["msgId"])
    print(json.dumps(report))

try:
    main()
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)}))
    sys.exit(1)
"#;

/// 经 `crate::wsl_python::CachedScript` 短 `-c` 引导与 `stdin` 首行 Base64 传输，
/// 遵守 Python stdin 门禁，不在仓内新建 `.py` 文件，也不经命令行传入不定长载荷。
static WSL_MAILBOX_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new("wsl_mailbox.py", WSL_MAILBOX_PYTHON_SCRIPT);

fn encode_wsl_mailbox_payload(
    app_data_dir: Option<&str>,
    native_id: &str,
    mode: &MailboxCleanupMode,
) -> Result<Vec<u8>, String> {
    let (mode_str, targets_json) = match mode {
        MailboxCleanupMode::AllUndeliveredUser => ("all", Vec::new()),
        MailboxCleanupMode::Targeted(targets) => (
            "targeted",
            targets
                .iter()
                .map(|t| {
                    json!({
                        "normalizedText": t.normalized_text,
                        "dispatchedAtMs": t.dispatched_at_ms,
                    })
                })
                .collect(),
        ),
    };
    serde_json::to_vec(&json!({
        "nativeId": native_id,
        "appDataDir": app_data_dir,
        "mode": mode_str,
        "targets": targets_json,
    }))
    .map_err(|err| format!("序列化 WSL 信箱清理载荷失败：{err}"))
}

fn parse_wsl_mailbox_report(stdout: &[u8]) -> Result<MailboxCleanupReport, String> {
    let parsed: Value = serde_json::from_slice(stdout)
        .map_err(|err| format!("解析 WSL 信箱清理输出失败：{err}"))?;
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let reason = parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown_wsl_mailbox_error");
        return Err(format!("WSL 信箱清理失败：{reason}"));
    }
    let removed_ids = parsed
        .get("removedIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let count_field = |key: &str| {
        parsed
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .unwrap_or(0)
    };
    Ok(MailboxCleanupReport {
        removed_ids,
        removed_markers: count_field("removedMarkers"),
        removed_messages: count_field("removedMessages"),
        skipped_non_user: count_field("skippedNonUser"),
        skipped_delivered: count_field("skippedDelivered"),
        skipped_unmatched: count_field("skippedUnmatched"),
    })
}

/// 在已运行的目标 WSL `(distribution, user)` 内执行安全信箱清理（调用方必须先通过 `Antigravity::is_wsl_running` 门禁）。
pub(crate) async fn cleanup_wsl_undelivered_user_messages(
    distribution: &str,
    user: &str,
    app_data_dir: Option<&str>,
    native_id: &str,
    mode: &MailboxCleanupMode,
) -> Result<MailboxCleanupReport, String> {
    if !cfg!(windows) {
        return Err("WSL Antigravity 实例需要 Windows WSL2".into());
    }
    if !valid_native_id(native_id) {
        return Err("原生会话 ID 无效".into());
    }
    if let Some(dir) = app_data_dir
        && !valid_app_data_dir(dir)
    {
        return Err("原生产品数据目录无效".into());
    }
    if !crate::preferences::valid_distribution_name(distribution) || !valid_wsl_username(user) {
        return Err("Antigravity WSL 配置无效".into());
    }
    if let MailboxCleanupMode::Targeted(targets) = mode
        && targets.is_empty()
    {
        return Ok(MailboxCleanupReport::default());
    }
    if let Some((remaining, last_err)) =
        super::super::wsl_lifecycle::check_wsl_backoff(distribution)
    {
        return Err(super::super::wsl_lifecycle::format_wsl_backoff_error(
            distribution,
            remaining,
            &last_err,
        ));
    }
    let stdin_json = encode_wsl_mailbox_payload(app_data_dir, native_id, mode)?;
    const MAX_STDOUT_BYTES: usize = 256 * 1024;
    const MAX_STDERR_BYTES: usize = 16 * 1024;
    let output = crate::wsl_worker::run_pooled_script(&crate::wsl_worker::PooledScriptRequest {
        distribution,
        user,
        cd: Some("~"),
        login_shell: false,
        script: &WSL_MAILBOX_SCRIPT,
        script_args: &[],
        stdin_bytes: &stdin_json,
        timeout: Duration::from_secs(6),
        max_stdout_bytes: MAX_STDOUT_BYTES,
        max_stderr_bytes: MAX_STDERR_BYTES,
        logger: None,
    })
    .await
    .map_err(|err| format!("WSL 信箱清理执行失败：{err}"))?;
    if !output.status.success() {
        let detail =
            classify_wsl_script_failure(distribution, &output, false).unwrap_or_else(|| {
                parse_wsl_mailbox_report(&output.stdout)
                    .err()
                    .unwrap_or_else(|| format!("WSL 信箱清理退出码 {:?}", output.status.code()))
            });
        return Err(detail);
    }
    super::super::wsl_lifecycle::record_wsl_success(distribution);
    parse_wsl_mailbox_report(&output.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MailboxFixture {
        _tmp: tempfile::TempDir,
        home: PathBuf,
        gemini_root: PathBuf,
        messages_dir: PathBuf,
        undelivered_dir: PathBuf,
        logs_dir: PathBuf,
        native_id: String,
    }

    impl MailboxFixture {
        fn new(native_id: &str) -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let home = tmp.path().to_path_buf();
            let gemini_root = home.join(".gemini");
            let brain_sys = gemini_root
                .join("antigravity-cli")
                .join("brain")
                .join(native_id)
                .join(".system_generated");
            let messages_dir = brain_sys.join("messages");
            let undelivered_dir = messages_dir.join("undelivered");
            let logs_dir = brain_sys.join("logs");
            std::fs::create_dir_all(&undelivered_dir).unwrap();
            std::fs::create_dir_all(&logs_dir).unwrap();
            Self {
                _tmp: tmp,
                home,
                gemini_root,
                messages_dir,
                undelivered_dir,
                logs_dir,
                native_id: native_id.to_owned(),
            }
        }

        fn write_msg(&self, id: &str, sender: &str, ts: &str, content: &str, undelivered: bool) {
            let file_name = format!("{id}.json");
            let body = json!({
                "id": id,
                "sender": sender,
                "recipient": self.native_id,
                "timestamp": ts,
                "priority": "MESSAGE_PRIORITY_HIGH",
                "content": content,
            });
            std::fs::write(
                self.messages_dir.join(&file_name),
                serde_json::to_string(&body).unwrap(),
            )
            .unwrap();
            if undelivered {
                std::fs::write(self.undelivered_dir.join(&file_name), b"").unwrap();
            }
        }

        fn write_read_index(&self, read_ids: &[&str]) {
            let mut map = serde_json::Map::new();
            for id in read_ids {
                map.insert((*id).to_owned(), Value::Bool(true));
            }
            std::fs::write(
                self.messages_dir.join("read.json"),
                serde_json::to_string(&Value::Object(map)).unwrap(),
            )
            .unwrap();
        }

        fn write_transcript(&self, rows: &[Value]) {
            let body = rows
                .iter()
                .map(|r| serde_json::to_string(r).unwrap())
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            std::fs::write(self.logs_dir.join("transcript_full.jsonl"), body).unwrap();
        }
    }

    fn run_wsl_mailbox_script_in_temp_home(
        fake_home: &Path,
        app_data_dir: Option<&str>,
        native_id: &str,
        mode: &MailboxCleanupMode,
    ) -> (std::process::Output, Result<MailboxCleanupReport, String>) {
        let py = if cfg!(windows) { "python" } else { "python3" };
        let payload = encode_wsl_mailbox_payload(app_data_dir, native_id, mode).unwrap();
        let mut child = crate::process::hidden_command(py)
            .args(["-c", &WSL_MAILBOX_SCRIPT.bootstrap()])
            .env("HOME", fake_home)
            .env("USERPROFILE", fake_home)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("启动 Python 执行生产 WSL_MAILBOX_SCRIPT 失败");
        {
            use std::io::Write as _;
            let mut stdin = child.stdin.take().unwrap();
            stdin
                .write_all(&WSL_MAILBOX_SCRIPT.encode_payload(&payload))
                .unwrap();
        }
        let output = child.wait_with_output().unwrap();
        let parsed = parse_wsl_mailbox_report(&output.stdout);
        (output, parsed)
    }

    fn run_cleanup_for_backend(
        fx: &MailboxFixture,
        app_data_dir: Option<&str>,
        mode: &MailboxCleanupMode,
        use_wsl_script: bool,
    ) -> Result<MailboxCleanupReport, String> {
        if use_wsl_script {
            let (out, res) =
                run_wsl_mailbox_script_in_temp_home(&fx.home, app_data_dir, &fx.native_id, mode);
            if !out.status.success() {
                return Err(res
                    .err()
                    .unwrap_or_else(|| String::from_utf8_lossy(&out.stderr).into_owned()));
            }
            res
        } else {
            cleanup_local_undelivered_user_messages(
                &fx.gemini_root,
                app_data_dir,
                &fx.native_id,
                mode,
            )
        }
    }

    fn seed_agy017_mixed_mailbox(fx: &MailboxFixture) {
        fx.write_transcript(&[
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-25T12:31:24Z",
                "content": "<USER_REQUEST>\n增加规则\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-25T12:31:40Z",
                "content": "<USER_REQUEST>\n继续\n</USER_REQUEST>"
            }),
        ]);
        // 1) 已读且已进转录的历史用户消息 -> 保留
        fx.write_msg(
            "u-delivered",
            "user",
            "2026-12-25T12:31:24.100Z",
            "增加规则",
            false,
        );
        // 2) 未进 read.json 但已进有效转录的用户消息 -> 保留
        fx.write_msg(
            "u-in-transcript",
            "user",
            "2026-12-25T12:31:40.200Z",
            "继续",
            true,
        );
        // 3) 同文第二条未投递误发消息（transcript 里只有 1 条“继续”，已被第 2 条认领）-> 清理
        fx.write_msg(
            "u-dup-stale",
            "user",
            "2026-12-25T12:32:10.500Z",
            "  继续\n",
            true,
        );
        // 4) 误发未投递引导消息 -> 清理
        fx.write_msg(
            "u-mis-sent",
            "user",
            "2026-12-25T12:32:11.931298679Z",
            "另外，深度检查一下\n  0.2.0~0.2.1",
            true,
        );
        // 5) 非用户消息（system / subagent / background task）及无关文件 -> 全部保留
        fx.write_msg(
            "sys-restart",
            "system",
            "2026-12-25T12:32:33.262Z",
            "Session restarted",
            true,
        );
        fx.write_msg(
            "sub-1",
            "22222222-2222-4222-8222-222222222222",
            "2026-12-25T12:32:34.000Z",
            "子代理结果",
            true,
        );
        fx.write_msg(
            "task-1",
            "33333333/task-2",
            "2026-12-25T12:32:35.000Z",
            "后台命令结束",
            true,
        );
        fx.write_read_index(&["u-delivered"]);
        std::fs::write(fx.messages_dir.join("misc.txt"), "keep").unwrap();
    }

    #[test]
    fn local_and_wsl_all_mode_clean_only_undelivered_user_messages_and_preserve_others() {
        for use_wsl_script in [false, true] {
            let fx = MailboxFixture::new("33333333-3333-4333-8333-333333333333");
            seed_agy017_mixed_mailbox(&fx);
            let report = run_cleanup_for_backend(
                &fx,
                Some("antigravity-cli"),
                &MailboxCleanupMode::AllUndeliveredUser,
                use_wsl_script,
            )
            .unwrap();
            assert_eq!(
                report.removed_ids,
                vec!["u-dup-stale".to_owned(), "u-mis-sent".to_owned()],
                "use_wsl_script={use_wsl_script}"
            );
            assert_eq!(report.removed_markers, 2);
            assert_eq!(report.removed_messages, 2);
            assert!(!fx.messages_dir.join("u-dup-stale.json").exists());
            assert!(!fx.undelivered_dir.join("u-dup-stale.json").exists());
            assert!(!fx.messages_dir.join("u-mis-sent.json").exists());
            assert!(!fx.undelivered_dir.join("u-mis-sent.json").exists());
            // 已投递用户消息、非用户消息与无关文件均原样保留
            for keep in [
                "u-delivered.json",
                "u-in-transcript.json",
                "sys-restart.json",
                "sub-1.json",
                "task-1.json",
                "read.json",
                "misc.txt",
            ] {
                assert!(fx.messages_dir.join(keep).exists(), "应保留 {keep}");
            }
            for keep_marker in [
                "u-in-transcript.json",
                "sys-restart.json",
                "sub-1.json",
                "task-1.json",
            ] {
                assert!(
                    fx.undelivered_dir.join(keep_marker).exists(),
                    "应保留标记 {keep_marker}"
                );
            }
        }
    }

    #[test]
    fn targeted_mode_matches_normalized_text_and_dispatch_window_for_local_and_wsl() {
        let dispatched_ms = chrono::DateTime::parse_from_rfc3339("2026-12-25T12:32:11.909Z")
            .unwrap()
            .timestamp_millis() as u64;
        let mode = MailboxCleanupMode::Targeted(vec![MailboxCleanupTarget {
            normalized_text: normalize_mailbox_user_text("另外，深度检查一下 0.2.0~0.2.1"),
            dispatched_at_ms: dispatched_ms,
        }]);
        for use_wsl_script in [false, true] {
            let fx = MailboxFixture::new("target-session-1");
            seed_agy017_mixed_mailbox(&fx);
            // 额外写一条同文但早 2 小时（时间窗外）的未投递消息：Targeted 模式下不得误删
            fx.write_msg(
                "u-old-window",
                "user",
                "2026-12-25T10:00:00.000Z",
                "另外，深度检查一下 0.2.0~0.2.1",
                true,
            );
            let report = run_cleanup_for_backend(&fx, None, &mode, use_wsl_script).unwrap();
            assert_eq!(report.removed_ids, vec!["u-mis-sent".to_owned()]);
            assert!(!fx.messages_dir.join("u-mis-sent.json").exists());
            assert!(!fx.undelivered_dir.join("u-mis-sent.json").exists());
            assert!(fx.messages_dir.join("u-old-window.json").exists());
            assert!(fx.messages_dir.join("u-dup-stale.json").exists());
        }
    }

    #[test]
    fn rejects_path_traversal_invalid_app_data_dir_and_symlinks_or_junctions() {
        let fx = MailboxFixture::new("safe-sess-1");
        let mode = MailboxCleanupMode::AllUndeliveredUser;
        // 1) 非法 native_id / app_data_dir / 相对根路径硬拒绝
        assert!(
            cleanup_local_undelivered_user_messages(&fx.gemini_root, None, "../escape", &mode)
                .is_err()
        );
        assert!(
            cleanup_local_undelivered_user_messages(
                &fx.gemini_root,
                Some("../bad"),
                "safe-sess-1",
                &mode
            )
            .is_err()
        );
        assert!(
            cleanup_local_undelivered_user_messages(
                Path::new("relative/gemini"),
                None,
                "safe-sess-1",
                &mode
            )
            .is_err()
        );

        // 2) 真实符号链接 / Windows NTFS Junction 硬拒绝，且绝不删除目标目录中任何文件
        let external = tempfile::tempdir().unwrap();
        let victim = external.path().join("victim.json");
        std::fs::write(
            &victim,
            serde_json::to_string(&json!({
                "id": "victim", "sender": "user", "recipient": "link-sess",
                "timestamp": "2026-12-25T12:32:11Z", "content": "不要删我"
            }))
            .unwrap(),
        )
        .unwrap();
        let link_parent = fx
            .gemini_root
            .join("antigravity-cli")
            .join("brain")
            .join("link-sess")
            .join(".system_generated");
        std::fs::create_dir_all(&link_parent).unwrap();
        let link_messages = link_parent.join("messages");
        #[cfg(windows)]
        {
            let ok = elves_core::process::hidden_command("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link_messages.to_string_lossy(),
                    &external.path().to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            assert!(ok, "创建测试用 NTFS Junction 失败");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(external.path(), &link_messages).unwrap();
        }
        let local_err = cleanup_local_undelivered_user_messages(
            &fx.gemini_root,
            Some("antigravity-cli"),
            "link-sess",
            &mode,
        )
        .unwrap_err();
        assert!(
            local_err.contains("符号链接") || local_err.contains("重解析点"),
            "local_err={local_err}"
        );
        let (wsl_out, wsl_res) = run_wsl_mailbox_script_in_temp_home(
            &fx.home,
            Some("antigravity-cli"),
            "link-sess",
            &mode,
        );
        assert!(!wsl_out.status.success(), "WSL 脚本遇链接必须非零退出");
        assert!(
            wsl_res.unwrap_err().contains("symlink_or_reparse"),
            "WSL 脚本必须明确拒绝符号链接/重解析点"
        );
        assert!(victim.exists(), "链接目标目录内的文件绝不能被删除");
        let _ = std::fs::remove_dir(&link_messages);
    }

    #[tokio::test]
    async fn wsl_stopped_instance_skips_mailbox_cleanup_without_waking_wsl() {
        let dir = tempfile::tempdir().unwrap();
        let ag = crate::antigravity::Antigravity::open_for_test(dir.path()).unwrap();
        *ag.test_running_wsl.lock().unwrap() = Some(Vec::new());
        let wsl_cfg = crate::antigravity::EnvConfig {
            distribution: "wsl-stopped-never-wake-test".into(),
            user: "elves-test".into(),
            executable: "agy".into(),
        };
        let started = std::time::Instant::now();
        let report = ag
            .cleanup_undelivered_mailbox_user_messages(
                &wsl_cfg,
                "11111111-1111-4111-8111-111111111111",
                MailboxCleanupMode::AllUndeliveredUser,
                "unit_test_stopped_wsl",
            )
            .await;
        assert!(report.is_none(), "Stopped 态 WSL 必须直接跳过远程 I/O");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "Stopped 态门禁应立即返回，绝不拉起 wsl.exe"
        );
    }

    #[test]
    fn fail_closed_on_corrupt_read_index_and_handles_rewound_branch_and_orphan_markers() {
        for use_wsl_script in [false, true] {
            let fx = MailboxFixture::new("edge-mailbox-1");
            // 1) 损坏的 read.json 必须 Fail-Closed 拒绝清理，保留所有文件。
            fx.write_msg("u-pending", "user", "2026-12-25T12:32:11Z", "待清理", true);
            std::fs::write(fx.messages_dir.join("read.json"), "{corrupt").unwrap();
            let err_res = run_cleanup_for_backend(
                &fx,
                Some("antigravity-cli"),
                &MailboxCleanupMode::AllUndeliveredUser,
                use_wsl_script,
            );
            assert!(err_res.is_err(), "损坏的 read.json 必须 Fail-Closed");
            assert!(fx.messages_dir.join("u-pending.json").exists());

            // 2) 修复 read.json 后：转录含 /rewind 步号倒退（step 2 被新分支替代），
            //    无对应正文的孤儿 undelivered/orphan.json 必须保留，仅删确认的未投递用户消息。
            fx.write_read_index(&[]);
            fx.write_transcript(&[
                json!({"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-25T12:30:00Z","content":"<USER_REQUEST>\n保留轮1\n</USER_REQUEST>"}),
                json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-25T12:31:00Z","content":"<USER_REQUEST>\n待清理\n</USER_REQUEST>"}),
                json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-25T12:31:30Z","content":"<USER_REQUEST>\n回退后新轮2\n</USER_REQUEST>"}),
            ]);
            std::fs::write(fx.undelivered_dir.join("orphan.json"), b"").unwrap();
            let report = run_cleanup_for_backend(
                &fx,
                Some("antigravity-cli"),
                &MailboxCleanupMode::AllUndeliveredUser,
                use_wsl_script,
            )
            .unwrap();
            assert_eq!(report.removed_ids, vec!["u-pending".to_owned()]);
            assert!(
                fx.undelivered_dir.join("orphan.json").exists(),
                "无法确认 sender 的孤儿 undelivered 标记必须保守保留"
            );
        }
    }

    #[test]
    fn metamorphic_unrelated_files_idempotency_whitespace_and_corrupt_message_json() {
        for use_wsl_script in [false, true] {
            // 1) MR-1（无关邻居不变性）+ 损坏单条消息 JSON 异常：
            //    增删任意非用户/他会话/非 JSON/损坏 JSON 文件，不改变清理出的 removed_ids 集合且邻居字节完好。
            let fx_base = MailboxFixture::new("44444444-4444-4444-8444-444444444444");
            fx_base.write_msg(
                "u-target",
                "user",
                "2026-12-25T12:32:11Z",
                "待清理 文本",
                true,
            );
            fx_base.write_read_index(&[]);
            let base_report = run_cleanup_for_backend(
                &fx_base,
                Some("antigravity-cli"),
                &MailboxCleanupMode::AllUndeliveredUser,
                use_wsl_script,
            )
            .unwrap();

            let fx_noisy = MailboxFixture::new("44444444-4444-4444-8444-444444444444");
            fx_noisy.write_msg(
                "u-target",
                "user",
                "2026-12-25T12:32:11Z",
                "待清理 文本",
                true,
            );
            fx_noisy.write_msg(
                "sys-extra",
                "system",
                "2026-12-25T12:32:12Z",
                "系统通知",
                true,
            );
            fx_noisy.write_msg(
                "sub-extra",
                "55555555-5555-4555-8555-555555555555",
                "2026-12-25T12:32:13Z",
                "子代理回信",
                true,
            );
            // 他会话 recipient 与损坏 JSON 文件均须保守保留且不阻断合法目标清理。
            std::fs::write(
                fx_noisy.messages_dir.join("foreign.json"),
                serde_json::to_vec(&json!({
                    "id": "foreign",
                    "sender": "user",
                    "recipient": "66666666-6666-4666-8666-666666666666",
                    "timestamp": "2026-12-25T12:32:14Z",
                    "content": "他会话消息"
                }))
                .unwrap(),
            )
            .unwrap();
            std::fs::write(
                fx_noisy.messages_dir.join("corrupt.json"),
                b"{not-valid-json",
            )
            .unwrap();
            std::fs::write(fx_noisy.undelivered_dir.join("corrupt.json"), b"").unwrap();
            std::fs::write(fx_noisy.messages_dir.join("notes.tmp"), b"keep-bytes").unwrap();
            fx_noisy.write_read_index(&[]);

            let noisy_report = run_cleanup_for_backend(
                &fx_noisy,
                Some("antigravity-cli"),
                &MailboxCleanupMode::AllUndeliveredUser,
                use_wsl_script,
            )
            .unwrap();
            assert_eq!(
                noisy_report.removed_ids, base_report.removed_ids,
                "MR-1 增删无关/损坏文件不得改变清理集合 (use_wsl_script={use_wsl_script})"
            );
            assert_eq!(
                std::fs::read(fx_noisy.messages_dir.join("corrupt.json")).unwrap(),
                b"{not-valid-json"
            );
            assert!(fx_noisy.undelivered_dir.join("corrupt.json").exists());
            assert!(fx_noisy.messages_dir.join("foreign.json").exists());
            assert_eq!(
                std::fs::read(fx_noisy.messages_dir.join("notes.tmp")).unwrap(),
                b"keep-bytes"
            );

            // 2) MR-2（幂等性）：连续二次清理返回 0 删除且保留文件完好。
            let second_report = run_cleanup_for_backend(
                &fx_noisy,
                Some("antigravity-cli"),
                &MailboxCleanupMode::AllUndeliveredUser,
                use_wsl_script,
            )
            .unwrap();
            assert!(second_report.removed_ids.is_empty());
            assert_eq!(second_report.removed_messages, 0);
            assert_eq!(second_report.removed_markers, 0);

            // 3) MR-3（Targeted 空白等价性）：多空白/换行/制表符扰动目标文本产生完全等价的清理结果。
            let dispatched_ms = 1_798_201_931_000u64; // 2026-12-25T12:32:11Z
            let mut results = Vec::new();
            for query in ["待清理 文本", "  待清理\n\t 文本  "] {
                let fx_ws = MailboxFixture::new("44444444-4444-4444-8444-444444444444");
                fx_ws.write_msg(
                    "u-ws",
                    "user",
                    "2026-12-25T12:32:11Z",
                    "待清理   文本",
                    true,
                );
                fx_ws.write_read_index(&[]);
                let mode = MailboxCleanupMode::Targeted(vec![MailboxCleanupTarget {
                    normalized_text: normalize_mailbox_user_text(query),
                    dispatched_at_ms: dispatched_ms,
                }]);
                let rep =
                    run_cleanup_for_backend(&fx_ws, Some("antigravity-cli"), &mode, use_wsl_script)
                        .unwrap();
                results.push(rep.removed_ids);
            }
            assert_eq!(results[0], vec!["u-ws".to_owned()]);
            assert_eq!(
                results[0], results[1],
                "MR-3 等价空白变换必须产生相同清理结果"
            );
        }
    }
}
