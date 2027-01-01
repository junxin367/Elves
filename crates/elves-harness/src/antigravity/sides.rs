//! Antigravity（AGY）侧边会话生命周期与协议封装。
//!
//! 设计约束（与 Codex 侧边会话对齐，遵循官方 ACP 公开接口边界）：
//! - 能力门禁（Fail-Closed）：要求目标 `agy acp` 在 `initialize` 中同时宣告
//!   `sessionCapabilities.fork` 与 `_meta.antigravity.systemPrompt.append == true`；
//!   低版本未宣告时自动关闭入口并拒绝创建，绝不降级成无边界约束的普通 fork。
//! - 边界重注入：`systemPrompt.append` 仅作用于当前 ACP 连接、不落盘到原生 `.db`，
//!   因此侧边会话每次 `session/fork`、`session/resume`、`session/load` 都必须透传
//!   持久层 `SIDE_CONVERSATION_INSTRUCTIONS` 及压缩恢复/父会话隔离规则，并在首条非斜杠用户消息前
//!   附带一次性 `<side_conversation_boundary>` 物理分界标记（Elves 展示、回执、回放与命名侧统一剥离）；
//!   禁止侧边走 `session/new`。
//! - 磁盘隔离与清理：`session/fork` 在 `conversation_summaries.db` 中写入顶层记录（`parent_conversation_id == ''`），
//!   必须依托 `SavedStore` 中的 `Conversation.side` 状态防止被后台发现导回普通主列表；
//!   临时侧边在关闭、3 小时闲置退订或服务重启时经原生删除通道清理 `.db` / `brain/` / 摘要行。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::*;

/// 页面查看租约超时时长（对齐 Codex：前端每 30 秒续租，服务端 90 秒过期）。
pub(super) const SIDE_PRESENCE_LEASE: Duration = Duration::from_secs(90);
/// 临时侧边安全空闲且无查看的退订阈值（对齐产品规范：3 小时）。
#[cfg_attr(test, allow(dead_code))]
pub(super) const EPHEMERAL_SIDE_IDLE_LIMIT: Duration = Duration::from_secs(3 * 60 * 60);
/// 侧边默认初始标题（对齐 Codex）。
pub(super) const SIDE_DEFAULT_TITLE: &str = "侧边聊天";

fn default_side_boundary_injected() -> bool {
    true
}

/// 持久化在 `Conversation.side` 中的 Antigravity 侧边会话元数据。
/// 普通主会话为 `None`（跳过序列化，向后兼容旧版 `harness.db`）。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct SideConversationState {
    /// 所属主会话的 Elves ID（如 `antigravity-<initial_native_id>`）。
    pub(super) parent_id: String,
    /// 创建分叉瞬间父会话的真实原生 ID。
    /// 父会话经历单轮 `/rewind` 重建后 Elves ID（`parent_id`）不变但 `parent.native_id` 会换新，
    /// 必须单独持久化分叉时的真实原生 ID，供首条物理分界与重连 `systemPrompt.append` 准确隔离父后台任务。
    #[serde(default)]
    pub(super) parent_native_id: Option<String>,
    /// `true` 为临时侧边（关闭或重启清理）；`false` 为持久侧边（关闭标签保留历史与任务）。
    pub(super) ephemeral: bool,
    /// 旧版曾记录的父会话轮次数（保留反序列化兼容旧 `harness.db`，不再向模型注入易漂移的 `first N user turns`）。
    #[serde(default)]
    pub(super) anchor_user_turns: Option<u32>,
    /// 用户拍板（2026-12-09，方案 C）：是否已在首条非斜杠用户消息前成功注入一次性
    /// `<side_conversation_boundary>` 物理分界标记。新建侧边初始化为 `false`，首条非斜杠消息确认落盘/完成
    /// 或本地转录回放检测到边界标记后置为 `true`。
    /// 用户明确要求（2026-12-09）：不兼容旧版未发言持久侧边数据（旧数据抛弃），仅保证新版新建侧边无问题，
    /// 因此保留缺省 `true` 反序列化兼容，避免对存量已运行老侧边重复注入。
    #[serde(default = "default_side_boundary_injected")]
    pub(super) boundary_injected: bool,
    /// 创建分叉时父会话末轮时间戳（毫秒），用于防御性过滤未来 agy 版本可能回写进分支转录的父步骤。
    #[serde(default)]
    pub(super) fork_parent_latest_turn_ms: Option<u64>,
    /// 侧边创建时间戳（毫秒）。
    #[serde(default)]
    pub(super) forked_at_ms: u64,
    /// 临时侧边是否已明确关闭（关闭后对列表隐藏并防止被后台发现复活为主会话）。
    #[serde(default)]
    pub(super) closed: bool,
    /// 临时侧边是否已失效（如服务重启后不再允许续发）。
    #[serde(default)]
    pub(super) expired: bool,
    /// 临时侧边是否已满 3 小时闲置退订（保留已有只读正文，不允许续发）。
    #[serde(default)]
    pub(super) idle_released: bool,
    /// 临时侧边闲置退订关闭进程失败/结果未知时的只读保护位。
    #[serde(default)]
    pub(super) idle_release_unknown: bool,
    /// 临时侧边对应的原生磁盘数据（`.db`/`brain/`/摘要）是否已核验清理，防止后续关闭或删父会话因共享摘要回写卡死。
    #[serde(default)]
    pub(super) native_cleaned: bool,
    /// 是否已按首条有效用户文字生成过前 15 字默认标题。
    #[serde(default)]
    pub(super) initial_title_applied: bool,
    /// 首条有效用户文字生成的前 15 字默认标题（供自动命名判断标题是否仍为默认名）。
    #[serde(default)]
    pub(super) default_title_fallback: Option<String>,
}

impl SideConversationState {
    pub(super) fn parent_native_id(&self) -> Option<&str> {
        self.parent_native_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.parent_id
                    .strip_prefix("antigravity-")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
    }

    pub(super) fn is_readonly(&self) -> bool {
        self.closed || self.expired || self.idle_released || self.idle_release_unknown
    }

    /// 判断当前侧边会话是否允许原地升级为持久侧边（仅未失效、未清盘的临时侧边为 `true`）。
    pub(super) fn can_persist(&self, conv_deleted: bool, native_id: &str) -> bool {
        !conv_deleted
            && !native_id.is_empty()
            && self.ephemeral
            && !self.is_readonly()
            && !self.native_cleaned
    }

    pub(super) fn readonly_reason(&self) -> Option<&'static str> {
        if self.closed {
            Some("此临时侧边会话已关闭，仅可查看已保留内容。")
        } else if self.idle_release_unknown {
            Some("临时侧边闲置退订结果待核对，当前仅可查看已保留内容。")
        } else if self.idle_released {
            Some("临时侧边已闲置退订，无法恢复执行，仅可查看已保留内容。")
        } else if self.expired {
            Some("侧边会话已过期，仅可查看已保留消息。")
        } else {
            None
        }
    }
}

/// 按 `(thread_id, auth_id, view_id)` 跟踪多端/多标签侧边查看租约与最后查看结束时刻，
/// 防止用户正在查看或刚切离未满 3 小时就被提前退订。
#[derive(Default)]
pub(super) struct SidePresenceTracker {
    views: HashMap<(String, String, String), (u64, bool, Instant, u64)>,
    last_viewed_ms: HashMap<String, u64>,
}

impl SidePresenceTracker {
    pub(super) fn record(
        &mut self,
        thread_id: &str,
        auth_id: &str,
        view_id: &str,
        sequence: u64,
        visible: bool,
        now: Instant,
        now_millis: u64,
    ) {
        self.prune(now);
        let key = (thread_id.to_owned(), auth_id.to_owned(), view_id.to_owned());
        if let Some((prev_seq, _, _, _)) = self.views.get(&key)
            && sequence < *prev_seq
        {
            return;
        }
        let was_visible = self.views.get(&key).is_some_and(|(_, v, _, _)| *v);
        if visible || was_visible {
            let entry = self.last_viewed_ms.entry(thread_id.to_owned()).or_insert(0);
            *entry = (*entry).max(now_millis);
        }
        self.views.insert(key, (sequence, visible, now, now_millis));
    }

    pub(super) fn is_viewed(&mut self, thread_id: &str, now: Instant) -> bool {
        self.prune(now);
        self.views
            .iter()
            .any(|((tid, _, _), (_, visible, seen_at, _))| {
                tid == thread_id
                    && *visible
                    && now.saturating_duration_since(*seen_at) < SIDE_PRESENCE_LEASE
            })
    }

    pub(super) fn last_viewed_ms(&mut self, thread_id: &str, now: Instant) -> u64 {
        self.prune(now);
        self.last_viewed_ms.get(thread_id).copied().unwrap_or(0)
    }

    pub(super) fn remove_thread(&mut self, thread_id: &str) {
        self.views.retain(|(tid, _, _), _| tid != thread_id);
        self.last_viewed_ms.remove(thread_id);
    }

    fn prune(&mut self, now: Instant) {
        let lease_ms = SIDE_PRESENCE_LEASE.as_millis() as u64;
        for ((tid, _, _), (_, visible, seen_at, seen_wall_ms)) in &mut self.views {
            if *visible && now.saturating_duration_since(*seen_at) >= SIDE_PRESENCE_LEASE {
                // 租约自然到期时记录其最后有效查看时间，避免用户关闭浏览器后立即触发退订。
                let entry = self.last_viewed_ms.entry(tid.clone()).or_insert(0);
                *entry = (*entry).max(seen_wall_ms.saturating_add(lease_ms));
                *visible = false;
            }
        }
        self.views.retain(|_, (_, _, seen_at, _)| {
            now.saturating_duration_since(*seen_at) < SIDE_PRESENCE_LEASE * 2
        });
    }
}

/// 用户拍板（2026-12-09，方案 C）：AGY 侧边首条非斜杠用户消息前注入的一次性物理分界标签。
/// 与 `turn_dispatch.rs`（首条注入与确认标记）、`input_receipt.rs`（首轮 steer 跳过初始输入）、
/// `conversation.rs` / `admin.rs`（本地转录回放剥离）及 `conversation_naming.rs`（命名防御性剥离）联动。
pub(crate) const SIDE_BOUNDARY_OPEN_TAG: &str = "<side_conversation_boundary>";
pub(crate) const SIDE_BOUNDARY_CLOSE_TAG: &str = "</side_conversation_boundary>";
const SIDE_BOUNDARY_HEADER_MARKER: &str = "Side conversation boundary";

/// 构造附加在 AGY 侧边首条非斜杠用户消息前的物理分叉书签（不含 `<USER_REQUEST>`，保持转录快速回执可用）。
/// 当侧边之前尚未发送斜杠命令（`prior_side_slash_messages == 0`）时，将本条之前的全部历史划为父历史；
/// 若侧边先发了斜杠命令（如 `/goal 修复 A`、`/learn`）才顺延到本条注入边界，则明确保留前置 `k` 条侧边斜杠消息为本侧边活跃任务，
/// 避免与“继续刚才的目标”等后续指令发生语义矛盾。
/// 文字里举例的命令必须带反引号，否则 AGY 会当场执行（见 `command_names`）。
pub(super) fn build_side_first_prompt_boundary_with_prior_slash(
    parent_native_id: Option<&str>,
    prior_side_slash_messages: usize,
) -> String {
    let parent_id = parent_native_id.map(str::trim).filter(|s| !s.is_empty());
    let header = match parent_id {
        Some(pid) => format!("{SIDE_BOUNDARY_HEADER_MARKER} (parent session ID: {pid})."),
        None => format!("{SIDE_BOUNDARY_HEADER_MARKER}."),
    };
    let bg_hint = match parent_id {
        Some(pid) => format!(" (such as {pid}/task-*)"),
        None => String::new(),
    };
    if prior_side_slash_messages == 0 {
        format!(
            "{SIDE_BOUNDARY_OPEN_TAG}\n\
             {header}\n\
             Everything before this message is inherited parent-thread history and is reference context only.\n\
             Do not continue, execute, or complete any parent-thread task, plan, approval, edit, or background task{bg_hint} from before this boundary.\n\
             Only the user request below and subsequent messages in this side conversation are active instructions.\n\
             If the user request below is ambiguous (for example \"continue\") without naming a side-conversation task, ask what the user wants instead of resuming parent-thread work.\n\
             {SIDE_BOUNDARY_CLOSE_TAG}"
        )
    } else {
        let noun = if prior_side_slash_messages == 1 {
            "1 side-conversation slash-command message"
        } else {
            "side-conversation slash-command messages"
        };
        let scope_phrase = if prior_side_slash_messages == 1 {
            format!("the preceding {noun}")
        } else {
            format!("the preceding {prior_side_slash_messages} {noun}")
        };
        format!(
            "{SIDE_BOUNDARY_OPEN_TAG}\n\
             {header}\n\
             All history before {scope_phrase} is inherited parent-thread history and is reference context only.\n\
             The preceding {prior_side_slash_messages} slash-command message(s) (such as `/goal` or `/learn`), the user request below, and subsequent messages belong to this side conversation and are active instructions.\n\
             Do not continue, execute, or complete any parent-thread task, plan, approval, edit, or background task{bg_hint} from inherited parent-thread history.\n\
             If the user request below is ambiguous and does not refer to those preceding side-conversation slash-command task(s), ask what the user wants instead of resuming parent-thread work.\n\
             {SIDE_BOUNDARY_CLOSE_TAG}"
        )
    }
}

#[cfg(test)]
pub(super) fn build_side_first_prompt_boundary(parent_native_id: Option<&str>) -> String {
    build_side_first_prompt_boundary_with_prior_slash(parent_native_id, 0)
}

/// 统计当前侧边会话中在本次普通消息之前已存在的斜杠命令用户消息条数（如首条 `/goal`、`/learn`），
/// 供顺延注入 `<side_conversation_boundary>` 时避免将前置侧边斜杠任务误划为父历史。
pub(super) fn count_prior_side_slash_user_messages<T: std::borrow::Borrow<Value>>(
    turns: &[T],
) -> usize {
    turns
        .iter()
        .map(std::borrow::Borrow::borrow)
        .filter(|turn| !is_inherited_turn(turn))
        .flat_map(|turn| {
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .chain(elves_protocol_types::TurnRef::new(turn).pending_user_item())
        })
        .filter(|item| item["type"] == "userMessage")
        .filter(|item| {
            extract_user_item_text(item).is_some_and(|text| text.trim_start().starts_with('/'))
        })
        .count()
}

/// 判断侧边会话当前是否有在途的首条物理分界注入（仅统计 `inProgress` 轮次上的 `_sideBoundaryInjected` 或
/// `_sideBoundarySteeringId`），既防止两条并发在途引导各写一次分界，也避免重启/中断恢复后的残留键卡死后续补发。
pub(super) fn has_in_flight_side_boundary<T: std::borrow::Borrow<Value>>(turns: &[T]) -> bool {
    turns.iter().any(|turn_item| {
        let turn = turn_item.borrow();
        let tr = elves_protocol_types::TurnRef::new(turn);
        turn["status"] == "inProgress"
            && (tr.side_boundary_injected()
                || tr
                    .side_boundary_steering_id()
                    .is_some_and(|id| !id.is_empty()))
    })
}

/// 判断本条派发给 AGY 侧边会话的 `blocks` 是否需要注入一次性 `<side_conversation_boundary>` 物理分界前缀：
/// - 仅在 `side.boundary_injected == false` 时触发；
/// - 若首条为 `/` 开头的斜杠命令（如 `/learn`、`/status`、`/goal`），跳过注入以免破坏原生命令识别，顺延至首条非斜杠普通消息；
/// - 纯图片、纯文本、引用+文本、图文混合均注入。
pub(super) fn should_inject_side_first_prompt_boundary(
    side: &SideConversationState,
    blocks: &[Value],
) -> bool {
    if side.boundary_injected {
        return false;
    }
    let first_text = blocks
        .iter()
        .filter(|block| block["type"] == "text")
        .find_map(|block| block["text"].as_str())
        .map(str::trim_start)
        .filter(|s| !s.is_empty());
    !first_text.is_some_and(|text| text.starts_with('/'))
}

/// 将一次性 `<side_conversation_boundary>` 物理书签拼入 ACP `session/prompt` 的 `blocks`：
/// - 若已有 `text` 块，拼在首个 `text` 块开头以保持单 `text` 块形态，确保 `input_receipt::matchable_input` 快速送达核对继续生效；
/// - 若为纯图片无 `text` 块，则在头部新增独立 `text` 块承载边界，回放剥离后自动还原为纯图片消息。
pub(super) fn prepend_side_boundary_to_blocks_with_prior_slash(
    blocks: &[Value],
    parent_native_id: Option<&str>,
    prior_side_slash_messages: usize,
) -> Vec<Value> {
    let boundary = build_side_first_prompt_boundary_with_prior_slash(
        parent_native_id,
        prior_side_slash_messages,
    );
    let mut out = blocks.to_vec();
    for block in &mut out {
        if block["type"] == "text"
            && let Some(existing) = block["text"].as_str()
        {
            block["text"] = json!(format!("{boundary}\n\n{existing}"));
            return out;
        }
    }
    out.insert(0, json!({ "type": "text", "text": boundary }));
    out
}

#[cfg(test)]
pub(super) fn prepend_side_boundary_to_blocks(
    blocks: &[Value],
    parent_native_id: Option<&str>,
) -> Vec<Value> {
    prepend_side_boundary_to_blocks_with_prior_slash(blocks, parent_native_id, 0)
}

/// 剥离 Elves 为 AGY 侧边首条消息注入的 `<side_conversation_boundary>...</side_conversation_boundary>` 前缀。
/// 仅当文本开头严格命中 Elves 边界头与成对闭合标签时返回剥离后的用户原文（纯图片返回空串），
/// 不破坏用户正文缩进，且不误剥离用户在正文中自行提及标签的普通讨论。
pub(crate) fn strip_side_boundary_prefix(raw: &str) -> Option<&str> {
    let after_open = raw.strip_prefix(SIDE_BOUNDARY_OPEN_TAG)?;
    let after_open_nl = after_open
        .strip_prefix("\r\n")
        .or_else(|| after_open.strip_prefix('\n'))?;
    if !after_open_nl.starts_with(SIDE_BOUNDARY_HEADER_MARKER) {
        return None;
    }
    // 统一按首个 `\n</side_conversation_boundary>` 截断（CRLF 闭合行同样包含该后缀），
    // 始终命中最早出现的真正闭合标签，避免用户正文中包含 `\r\n</side_conversation_boundary>` 时吞掉前置正文。
    let close_marker = format!("\n{SIDE_BOUNDARY_CLOSE_TAG}");
    let (_, after_close) = after_open_nl.split_once(&close_marker)?;
    let stripped = after_close
        .strip_prefix("\r\n\r\n")
        .or_else(|| after_close.strip_prefix("\n\n"))
        .or_else(|| after_close.strip_prefix("\r\n"))
        .or_else(|| after_close.strip_prefix('\n'))
        .unwrap_or(after_close);
    Some(stripped)
}

/// 识别紧凑转录（`truncated_fields: ["content"]`）腰斩闭合标签后的侧边边界前缀，防止提示词原文泄漏进回放正文。
pub(super) fn is_truncated_side_boundary_prefix(raw: &str) -> bool {
    let Some(after_open) = raw.strip_prefix(SIDE_BOUNDARY_OPEN_TAG) else {
        return false;
    };
    let Some(after_open_nl) = after_open
        .strip_prefix("\r\n")
        .or_else(|| after_open.strip_prefix('\n'))
    else {
        return false;
    };
    after_open_nl.starts_with(SIDE_BOUNDARY_HEADER_MARKER)
        && !after_open_nl.contains(&format!("\n{SIDE_BOUNDARY_CLOSE_TAG}"))
}

/// 构造注入到 `agy acp` `_meta.antigravity.systemPrompt.append` 的侧边持久边界提示词。
/// 用户拍板（2026-12-09，方案 C）：
/// - 复用 Codex 持久层 `SIDE_CONVERSATION_INSTRUCTIONS`（不含 `wait for one`，避免压缩后误停）；
/// - 弃用易受 steer / `/rewind` / 压缩漂移的 `first N user turns` 轮次计数，改为配合首条非斜杠用户消息
///   的 `<side_conversation_boundary>` 物理分界标记；
/// - 显式声明 `# Resuming from a compaction` 压缩恢复分支：轮次中途自动压缩后必须继续执行摘要里的
///   本侧边活跃任务，同时持续禁止接管父会话遗留义务及归属 `parent_native_id` 的后台任务。
pub(super) fn build_side_system_prompt(parent_native_id: Option<&str>) -> String {
    let base = crate::codex::sides::SIDE_CONVERSATION_INSTRUCTIONS;
    let parent_id = parent_native_id.map(str::trim).filter(|s| !s.is_empty());
    let parent_line = match parent_id {
        Some(pid) => format!("Parent session ID: {pid}."),
        None => "Parent session context is inherited read-only history.".to_owned(),
    };
    let parent_bg_clause = match parent_id {
        Some(pid) => {
            format!(" (including any background task whose `taskId` starts with `{pid}/`)")
        }
        None => String::new(),
    };
    format!(
        "{base}\n\n\
         Antigravity side-conversation boundary and compaction rules:\n\
         {parent_line}\n\
         - Uncompacted history: the first non-command user message in this side conversation is marked by \
         `{SIDE_BOUNDARY_OPEN_TAG}...{SIDE_BOUNDARY_CLOSE_TAG}`. Everything before that boundary marker \
         (except any preceding side-conversation slash-command messages explicitly preserved inside that \
         marker, and including any earlier `# Resuming from a compaction` summary inherited from the parent \
         thread) is inherited parent-thread history (reference only); follow only user requests belonging to \
         this side conversation. If a slash command (starting with `/`, such as `/goal` or `/learn`) is \
         submitted in this side conversation before that marker appears, execute that slash command as an \
         active side-conversation task without resuming parent-thread work. When no side-conversation task \
         (including any preceding side-conversation slash-command task) has been established yet (or the \
         user's intent is still ambiguous, e.g., \"continue\", \"proceed\"), stop and ask what the user wants \
         in this side conversation instead of resuming parent-thread work.\n\
         - Resuming from side-conversation compaction (`# Resuming from a compaction` / `CHECKPOINT` created \
         for this side conversation, i.e., after fork or summarizing side-conversation work): auto-compaction \
         can occur mid-turn while a side-conversation task is in progress, leaving no new user message after \
         the checkpoint. MUST NOT treat that side-conversation compaction summary as read-only inherited \
         history, and MUST NOT pause or ask the user to restate their question merely because no new user \
         message appears after the checkpoint. Resume and complete the active side-conversation request \
         recorded in the summary (`Current Active Request`, `In Progress`, `Next Steps`). Pause and wait only \
         if the summary contains no active side-conversation request at all.\n\
         - Parent-thread isolation across compaction: even inside a compaction summary, MUST NOT take over, \
         resume, verify, or complete parent-thread carry-over obligations, parent plans, or parent-owned \
         background tasks{parent_bg_clause}."
    )
}

const SIDE_SKILLS_MAX_ITEMS: usize = 80;
const SIDE_SKILL_DESC_MAX_CHARS: usize = 120;

/// 将本地扫描到的 `SKILL.md` 路径转换为目标运行环境（Windows 本机或 WSL Linux）可直接读取的路径。
pub(super) fn format_skill_file_for_runtime(path: &Path, is_local: bool) -> String {
    let raw = path.to_string_lossy();
    let stripped = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(verbatim) = raw.strip_prefix(r"\\?\") {
        verbatim.to_owned()
    } else {
        raw.into_owned()
    };
    if is_local {
        return stripped;
    }
    // WSL 实例经 Windows UNC（`\\wsl.localhost\<distro>\...` 或 `\\wsl$\<distro>\...`）读取时，还原为 Linux 绝对路径。
    let lower = stripped.to_ascii_lowercase();
    let unc_rest = if lower.starts_with(r"\\wsl.localhost\") {
        Some(&stripped[r"\\wsl.localhost\".len()..])
    } else if lower.starts_with(r"\\wsl$\") {
        Some(&stripped[r"\\wsl$\".len()..])
    } else {
        None
    };
    if let Some(after_host) = unc_rest
        && let Some((_, posix_tail)) = after_host.split_once('\\')
    {
        return format!("/{}", posix_tail.replace('\\', "/"));
    }
    // Windows 盘符路径（如工作区 `E:\code\...`）映射到 WSL `/mnt/e/...`。
    let bytes = stripped.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        let drive = (bytes[0] as char).to_ascii_lowercase();
        let tail = stripped[3..].replace('\\', "/");
        return format!("/mnt/{drive}/{tail}");
    }
    stripped.replace('\\', "/")
}

/// 用户要求（2026-12-08，方案 A）：AGY 侧边会话在 `systemPrompt.append` 中同步当前最新磁盘 Skill 清单，
/// 避免从较早主会话分叉时因父会话 `<skills>` 快照过旧而漏掉新装技能（如 `ego-browser`）导致误降级。
pub(super) fn build_side_system_prompt_with_skills(
    parent_native_id: Option<&str>,
    skills: &[local_store::DiscoveredSkillSummary],
    is_local: bool,
) -> String {
    let mut prompt = build_side_system_prompt(parent_native_id);
    if skills.is_empty() {
        return prompt;
    }
    prompt.push_str(
        "\n\nLatest available skills snapshot (refreshed at side-conversation fork/resume):\n\
         If inherited parent-thread context contains an older <skills> list, treat the skills below \
         as authoritative for newly installed or updated skills. When a task matches one of these \
         skills or the user explicitly names it, read its SKILL.md directly before proceeding; \
         do not claim the skill is missing or silently fall back to another tool.",
    );
    for skill in skills.iter().take(SIDE_SKILLS_MAX_ITEMS) {
        let runtime_path = format_skill_file_for_runtime(&skill.skill_file, is_local);
        let desc: String = skill
            .description
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(SIDE_SKILL_DESC_MAX_CHARS)
            .collect();
        if desc.is_empty() {
            prompt.push_str(&format!("\n- {} ({runtime_path})", skill.name));
        } else {
            prompt.push_str(&format!("\n- {} ({runtime_path}): {desc}", skill.name));
        }
    }
    prompt
}

/// 读取轮次列表中的最大时间戳（毫秒），用于防御性过滤分支转录中可能混入的父历史步骤。
fn latest_turn_timestamp_ms<T: std::borrow::Borrow<Value>>(turns: &[T]) -> Option<u64> {
    turns
        .iter()
        .filter_map(|t| turn_timestamp_ms(t.borrow()))
        .max()
}

fn turn_timestamp_ms(turn: &Value) -> Option<u64> {
    turn["turnStartedAtMs"]
        .as_u64()
        .or_else(|| turn["startedAt"].as_u64())
        .or_else(|| {
            turn["items"]
                .as_array()
                .and_then(|items| items.iter().find_map(|item| item["sentAtMs"].as_u64()))
        })
        .filter(|ts| *ts > 0)
}

/// 防御性过滤侧边会话本地转录中可能混入的父历史轮次，并剥离 Elves 在首条用户消息前注入的
/// `<side_conversation_boundary>...</side_conversation_boundary>` 物理分界前缀（纯图片剥离后移除空 text 块）。
/// 返回 `(清洗后的轮次, 是否检测到边界前缀)`，供调用方在回放恢复时同步 `side.boundary_injected = true`。
pub(super) fn sanitize_side_local_turns(
    side: &SideConversationState,
    turns: Vec<Value>,
) -> (Vec<Value>, bool) {
    let mut filtered: Vec<Value> = match side.fork_parent_latest_turn_ms {
        Some(parent_last_ms) => turns
            .into_iter()
            .filter(|turn| match turn_timestamp_ms(turn) {
                Some(ts) => !(ts <= parent_last_ms && ts < side.forked_at_ms),
                None => true,
            })
            .collect(),
        None => turns,
    };
    let mut saw_boundary = false;
    for turn in &mut filtered {
        let Some(items) = turn["items"].as_array_mut() else {
            continue;
        };
        for item in items {
            if item["type"] != "userMessage" {
                continue;
            }
            let content_truncated = elves_protocol_types::ItemMut::new(item)
                .clear_agy_content_truncated()
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let Some(parts) = item["content"].as_array_mut() else {
                continue;
            };
            let mut remove_idx: Option<usize> = None;
            for (idx, part) in parts.iter_mut().enumerate() {
                if part["type"] != "text" {
                    continue;
                }
                if let Some(raw) = part["text"].as_str() {
                    if let Some(stripped) = strip_side_boundary_prefix(raw) {
                        saw_boundary = true;
                        if stripped.is_empty() {
                            remove_idx = Some(idx);
                        } else {
                            part["text"] = json!(stripped);
                        }
                    } else if content_truncated && is_truncated_side_boundary_prefix(raw) {
                        // 紧凑转录（truncated_fields: ["content"]）腰斩了边界闭合标签时，
                        // 移除截断后的边界文本块避免系统提示词原文泄漏至侧边正文。
                        saw_boundary = true;
                        remove_idx = Some(idx);
                    }
                }
                break;
            }
            if let Some(idx) = remove_idx {
                parts.remove(idx);
            }
        }
    }
    (filtered, saw_boundary)
}

#[cfg(test)]
pub(super) fn filter_side_local_turns(
    side: &SideConversationState,
    turns: Vec<Value>,
) -> Vec<Value> {
    sanitize_side_local_turns(side, turns).0
}

/// 为侧边会话 `view` 对象注入与 Codex 1:1 对齐的侧边身份、只读状态与能力覆盖字段。
pub(super) fn decorate_side_view(view: &mut Value, side: &SideConversationState) {
    view["viewKind"] = json!("side");
    view["serviceSide"] = json!(true);
    view["ephemeral"] = json!(side.ephemeral);
    view["canPersist"] = json!(side.ephemeral && !side.is_readonly() && !side.native_cleaned);
    view["parentThreadId"] = json!(side.parent_id);
    if !side.ephemeral {
        view["attachedToThreadId"] = json!(side.parent_id);
    }
    view["sideHistoryVersion"] = json!(1);
    view["inheritedTurnIds"] = json!([]);
    view["sideThreadClosed"] = json!(side.closed);
    view["sideThreadExpired"] = json!(side.expired);
    view["sideIdleReleased"] = json!(side.idle_released);
    if side.idle_release_unknown {
        view["sideIdleReleaseUnknown"] = json!(true);
    }
    view["pinned"] = json!(false);
    view["editableMessage"] = Value::Null;
    view["messageEditReady"] = json!(false);
    view["forkedFrom"] = Value::Null;

    if let Some(caps) = view["capabilities"].as_object_mut() {
        // 侧边会话统一继承并锁定父会话权限，禁用分支、嵌套侧边、子代理入口及历史编辑；
        // 临时侧边同时禁用原生目标模式（持久侧边保留实例原生目标能力）。
        caps.insert("sideThreads".into(), json!(false));
        caps.insert("subagents".into(), json!(false));
        caps.insert("sessionPermissions".into(), json!(false));
        caps.insert("messageEdit".into(), json!(false));
        caps.insert("messageEditHistory".into(), json!(false));
        caps.insert("forkThread".into(), json!(false));
        caps.insert("forkHistory".into(), json!(false));
        if side.ephemeral {
            caps.insert("goalComposer".into(), json!(false));
        }
    }
    if side.ephemeral {
        view["goal"] = Value::Null;
        if let Some(native_caps) = view["nativeCapabilities"].as_object_mut() {
            native_caps.insert("goal".into(), json!(false));
        }
    }
    if let Some(reason) = side.readonly_reason() {
        view["readOnly"] = json!(true);
        view["readOnlyReason"] = json!(reason);
    }
}

/// 从用户消息 item 提取纯文本内容（用于侧边首条消息前 15 字默认标题）。
pub(super) fn extract_user_item_text(item: &Value) -> Option<String> {
    let text = item["content"]
        .as_array()?
        .iter()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

impl Antigravity {
    /// 实时扫描目标实例与工作区最新本地 Skills，拼装侧边系统边界与最新技能清单提示词（不阻塞异步运行时）。
    pub(super) async fn resolve_side_system_prompt(
        &self,
        config: &EnvConfig,
        cwd: &str,
        gemini_root: Option<PathBuf>,
        parent_native_id: Option<&str>,
    ) -> String {
        let root = match gemini_root {
            Some(path) => Some(path),
            None => self.resolve_gemini_root(config).await,
        };
        let is_local = config.is_local();
        let trimmed_cwd = cwd.trim();
        let workspace_path = (!trimmed_cwd.is_empty()).then(|| PathBuf::from(trimmed_cwd));
        let skills = if let Some(root) = root {
            let user_home = root.parent().map(Path::to_path_buf);
            tokio::task::spawn_blocking(move || {
                local_store::scan_discovered_skills(
                    &root,
                    user_home.as_deref(),
                    workspace_path.as_deref(),
                )
            })
            .await
            .unwrap_or_default()
        } else {
            Vec::new()
        };
        build_side_system_prompt_with_skills(parent_native_id, &skills, is_local)
    }

    /// 锁无阻塞检查会话 ID 是否属于已登记的 Antigravity 侧边会话（含未删临时与持久侧边）。
    pub(crate) fn is_side(&self, id: &str) -> bool {
        self.saved
            .read_snapshot()
            .conversations
            .get(id)
            .is_some_and(|c| !c.deleted && c.is_side())
    }

    /// 锁无阻塞检查会话 ID 是否属于未删的 Antigravity 临时侧边会话。
    pub(crate) fn is_ephemeral_side(&self, id: &str) -> bool {
        self.saved
            .read_snapshot()
            .conversations
            .get(id)
            .is_some_and(|c| !c.deleted && c.side_ephemeral() == Some(true))
    }

    /// 返回侧边会话所属主会话 ID（普通主会话或子代理返回 `None`）。
    pub(crate) fn side_parent_id(&self, id: &str) -> Option<String> {
        self.saved
            .read_snapshot()
            .conversations
            .get(id)
            .filter(|c| !c.deleted)
            .and_then(|c| c.side_parent_id().map(str::to_owned))
    }

    /// 供 `scheduled_messages::create` 等外层模块查询已知侧边会话的轻量详情，避免漏判 AGY 侧边。
    pub(crate) fn known_side_summary(&self, id: &str) -> Option<Value> {
        let snap = self.saved.read_snapshot();
        let c = snap.conversations.get(id).filter(|c| !c.deleted)?;
        let side = c.side.as_ref()?;
        Some(json!({
            "id": c.id,
            "cwd": c.cwd,
            "ephemeral": side.ephemeral,
            "parentThreadId": side.parent_id,
            "readOnly": side.is_readonly(),
        }))
    }

    /// 构造所属主会话 `relatedThreads` 响应中的 `sideThreads` 列表与 `canCreateSideThread` 标志。
    pub(super) async fn collect_side_threads_for_parent(
        &self,
        parent: &Conversation,
    ) -> (Vec<Value>, bool) {
        if parent.is_side() || parent.deleted {
            return (Vec::new(), false);
        }
        let waiting = {
            let guard = self.requests.lock().await;
            crate::service_history::collect_waiting_request_method_summaries(
                &guard,
                |_| true,
                |pending| &pending.view()["method"],
            )
        };
        let live: HashMap<String, String> = self
            .runtimes
            .lock()
            .await
            .iter()
            .filter(|(_, rt)| rt.client.is_live())
            .map(|(id, rt)| (id.clone(), rt.native_session_id.clone()))
            .collect();

        let side_convs: Vec<Conversation> = self
            .saved
            .read_snapshot()
            .conversations
            .values()
            .filter(|c| {
                !c.deleted
                    && c.side
                        .as_ref()
                        .is_some_and(|s| s.parent_id == parent.id && !s.closed)
            })
            .cloned()
            .collect();

        // 批量检查未由本服务持有的持久侧边外部占用情况（与主列表共用全生命周期租约豁免、瞬时复核与实例级 WSL 串行锁）。
        let parent_inst_id = parent.config.instance_id();
        let mut self_owned_before: HashSet<String> = HashSet::new();
        let mut check_ids: Vec<String> = Vec::new();
        for c in &side_convs {
            let self_owned_now = live.get(&c.id).is_some_and(|sid| sid == &c.native_id)
                || self
                    .owned_sessions
                    .check(Some(&c.id), &parent_inst_id, &c.native_id)
                    == super::OwnedSessionCheck::OwnedByExempt;
            if self_owned_now {
                self_owned_before.insert(c.id.clone());
            } else if local_store::valid_native_id(&c.native_id) {
                check_ids.push(c.native_id.clone());
            }
        }
        let probe_epoch_before = self.read_occupancy_cache_epoch.load(Ordering::Acquire);
        let mut ownership: HashMap<String, Option<(&'static str, Option<i32>)>> = HashMap::new();
        if !check_ids.is_empty() {
            if parent.config.is_local() {
                if let Some(root) = self.resolve_gemini_root(&parent.config).await {
                    let ids = check_ids.clone();
                    let exempt_pids = self
                        .acp_pool
                        .local_pids_holding_idle_natives(&parent_inst_id, &ids);
                    let states = tokio::task::spawn_blocking(move || {
                        local_store::local_session_occupancy_detailed_with_exempt(
                            &root,
                            &ids,
                            true,
                            &exempt_pids,
                        )
                    })
                    .await
                    .unwrap_or_default();
                    ownership.extend(
                        states
                            .into_iter()
                            .map(|(id, hit)| (id, hit.map(|h| (h.kind.as_str(), h.os_error)))),
                    );
                }
            } else {
                for chunk in check_ids.chunks(128) {
                    if let Some(states) = self
                        .wsl_occupancy_detailed(&parent.config, chunk, None, false)
                        .await
                    {
                        ownership.extend(states.into_iter().map(|(id, hit)| {
                            let mapped = hit.as_deref().map(|kind| {
                                (
                                    super::occupancy_sync::normalize_wsl_occupancy_kind(kind),
                                    None,
                                )
                            });
                            (id, mapped)
                        }));
                    }
                }
            }
        }
        // 异步探测返回后，在持有 `self.runtimes` 锁的同一临界区内原子快照活跃连接与 `owned_sessions`，
        // 消除 `runtimes.insert` 与 `drop(side_fork_lease)` 之间的非原子交接窗口，并检测同 native_id 的其他活跃连接。
        let saved_after = self.saved.read_snapshot();
        let (live_after, lease_after, probe_epoch_after) = {
            let runtimes = self.runtimes.lock().await;
            let live_after: HashMap<String, String> = runtimes
                .iter()
                .filter(|(_, rt)| rt.client.is_live())
                .map(|(id, rt)| (id.clone(), rt.native_session_id.clone()))
                .collect();
            let lease_after: HashMap<String, super::OwnedSessionCheck> = side_convs
                .iter()
                .map(|c| {
                    (
                        c.id.clone(),
                        self.owned_sessions
                            .check(Some(&c.id), &parent_inst_id, &c.native_id),
                    )
                })
                .collect();
            let epoch = self.read_occupancy_cache_epoch.load(Ordering::Acquire);
            (live_after, lease_after, epoch)
        };
        let mut live_owners_by_native: HashMap<String, Vec<String>> = HashMap::new();
        for (tid, sid) in &live_after {
            if saved_after
                .conversations
                .get(tid)
                .is_some_and(|conv| conv.config.instance_id() == parent_inst_id)
            {
                live_owners_by_native
                    .entry(sid.clone())
                    .or_default()
                    .push(tid.clone());
            }
        }
        drop(saved_after);
        // 若批量探测期间发生过自托管租约切换（ABA 窗口），仅对本批即将判为外部占用的侧边做一次实时复核。
        let mut aba_recheck_override: HashMap<String, bool> = HashMap::new();
        if probe_epoch_after != probe_epoch_before {
            for c in &side_convs {
                let lease_state = lease_after
                    .get(&c.id)
                    .copied()
                    .unwrap_or(super::OwnedSessionCheck::Unowned);
                let live_self = self_owned_before.contains(&c.id)
                    || live_after.get(&c.id).is_some_and(|sid| sid == &c.native_id);
                let held_by_other_runtime = live_owners_by_native
                    .get(&c.native_id)
                    .is_some_and(|owners| owners.iter().any(|tid| tid != &c.id));
                if !live_self
                    && lease_state == super::OwnedSessionCheck::Unowned
                    && !held_by_other_runtime
                    && matches!(ownership.get(&c.native_id), Some(Some(_)))
                {
                    let rechecked = self
                        .probe_external_occupancy(
                            Some(&c.id),
                            &parent.config,
                            &c.native_id,
                            true,
                            "side_list",
                        )
                        .await;
                    aba_recheck_override.insert(
                        c.id.clone(),
                        matches!(rechecked, super::ExternalOccupancy::Occupied),
                    );
                }
            }
        }

        let mut items: Vec<(u64, String, Value)> = side_convs
            .into_iter()
            .filter_map(|c| {
                let side = c.side.as_ref()?;
                let reqs = waiting.get(&c.id).cloned().unwrap_or_default();
                let has_waiting = !reqs.is_empty();
                let active = c.active();
                let status = if has_waiting {
                    json!({
                        "type": "waiting",
                        "activeFlags": crate::service_history::waiting_active_flags_from_requests(&reqs),
                    })
                } else if active {
                    json!({ "type": "active" })
                } else {
                    json!({ "type": "idle" })
                };
                // 冷侧边会话正文未加载时优先复用已建索引的持久化摘要；旧存档未建索引（None）时按需计算防止丢红三角。
                let last_turn_outcome = if let Some(turns) = c.turns.loaded_arc() {
                    crate::service_history::latest_turn_outcome(&turns, active)
                } else if active {
                    Value::Null
                } else if let Some(cached) = decode_cached_outcome(&c.last_turn_outcome) {
                    cached
                } else {
                    crate::service_history::latest_turn_outcome(&c.turns, active)
                };
                let failed = crate::service_history::turn_outcome_is_failed(&last_turn_outcome);
                let priority = json!({
                    "status": status,
                    "active": active,
                    "eligible": false,
                    "attentionState": if has_waiting {
                        "waiting"
                    } else if active {
                        "active"
                    } else if failed {
                        "error"
                    } else if c.unread {
                        "unread"
                    } else {
                        "idle"
                    },
                    "error": failed,
                });
                let lease_state = lease_after
                    .get(&c.id)
                    .copied()
                    .unwrap_or(super::OwnedSessionCheck::Unowned);
                let live_self = self_owned_before.contains(&c.id)
                    || live_after
                        .get(&c.id)
                        .is_some_and(|sid| sid == &c.native_id);
                let held_by_other_runtime = live_owners_by_native
                    .get(&c.native_id)
                    .is_some_and(|owners| owners.iter().any(|tid| tid != &c.id));
                let external_writer = if live_self
                    || lease_state == super::OwnedSessionCheck::OwnedByExempt
                {
                    false
                } else if held_by_other_runtime {
                    self.record_external_occupancy_hit(
                        "side_list",
                        Some(&c.id),
                        &parent_inst_id,
                        &c.native_id,
                        "other_runtime",
                        None,
                    );
                    true
                } else if lease_state == super::OwnedSessionCheck::OwnedByOther {
                    self.record_external_occupancy_hit(
                        "side_list",
                        Some(&c.id),
                        &parent_inst_id,
                        &c.native_id,
                        "other_owned_lease",
                        None,
                    );
                    true
                } else if let Some(overridden) = aba_recheck_override.get(&c.id) {
                    *overridden
                } else if let Some(Some((hit_kind, os_error))) = ownership.get(&c.native_id) {
                    self.record_external_occupancy_hit(
                        "side_list",
                        Some(&c.id),
                        &parent_inst_id,
                        &c.native_id,
                        hit_kind,
                        *os_error,
                    );
                    true
                } else {
                    false
                };
                let created_ms = if side.forked_at_ms > 0 {
                    side.forked_at_ms
                } else {
                    c.created_at
                };
                let bg_items = self.cached_live_background_task_items(&c, live_self, now_ms());
                let item = json!({
                    "id": c.id,
                    "title": if c.title.trim().is_empty() { SIDE_DEFAULT_TITLE } else { c.title.as_str() },
                    "createdAtMs": created_ms,
                    "ephemeral": side.ephemeral,
                    "canPersist": side.can_persist(c.deleted, &c.native_id),
                    "parentThreadId": side.parent_id,
                    "running": active,
                    "hasUnreadTurn": c.unread && !active,
                    "externalWriter": external_writer,
                    "backgroundTaskItems": bg_items,
                    "status": status,
                    "priority": priority,
                    "lastTurnOutcome": last_turn_outcome,
                    "requests": reqs,
                });
                Some((created_ms, c.id, item))
            })
            .collect();
        items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        let catalog_side = self.cached_side_support(&parent.config).await;
        let supports_side = catalog_side
            .or(parent.supports_native_side)
            .unwrap_or(false);
        let occupied = self
            .is_externally_occupied_for_read(parent, "related_threads")
            .await;
        let can_create =
            supports_side && !parent.native_id.is_empty() && !parent.compacting() && !occupied;

        (items.into_iter().map(|(_, _, v)| v).collect(), can_create)
    }

    /// 供 `merge_sidebar_instances` 调用：把 Antigravity 侧边关系追加到顶层
    /// `sideThreadIds` / `sideThreadParents` / `unreadSideThreads`，并按父会话计算 `sideThreadAttention`。
    pub(super) fn aggregate_sidebar_sides(
        sidebar: &mut Value,
        side_rows: &[(&Conversation, &SideConversationState)],
        waiting: &HashMap<String, Vec<Value>>,
    ) -> HashMap<String, Value> {
        let mut attention_by_parent: HashMap<String, Value> = HashMap::new();
        let mut side_ids: Vec<Value> = sidebar["sideThreadIds"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut side_parents: serde_json::Map<String, Value> = sidebar["sideThreadParents"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        let mut unread_sides: Vec<Value> = sidebar["unreadSideThreads"]
            .as_array()
            .cloned()
            .unwrap_or_default();

        for (c, side) in side_rows {
            if c.deleted || side.closed {
                continue;
            }
            let active = c.active();
            let effective_unread = c.unread && !active;
            side_ids.push(json!(c.id));
            side_parents.insert(c.id.clone(), json!(side.parent_id));
            if effective_unread {
                unread_sides.push(json!({
                    "id": c.id,
                    "parentThreadId": side.parent_id,
                }));
            }

            let reqs = waiting.get(&c.id).map(Vec::as_slice).unwrap_or_default();
            let flags = crate::service_history::waiting_active_flags_from_requests(reqs);
            let has_waiting = !reqs.is_empty();
            let waiting_approval = flags.iter().any(|f| *f == "waitingOnApproval");
            let waiting_reply = flags.iter().any(|f| *f == "waitingOnUserInput");
            let waiting_unknown = has_waiting && !waiting_approval && !waiting_reply;
            // 冷侧边会话正文未加载时优先复用已建索引的持久化摘要；旧存档未建索引（None）时按需计算防止丢红三角。
            let outcome = if let Some(turns) = c.turns.loaded_arc() {
                crate::service_history::latest_turn_outcome(&turns, active)
            } else if active {
                Value::Null
            } else if let Some(cached) = decode_cached_outcome(&c.last_turn_outcome) {
                cached
            } else {
                crate::service_history::latest_turn_outcome(&c.turns, active)
            };
            let error = crate::service_history::turn_outcome_is_failed(&outcome);
            let active_queue = c.remote_queue.has_active_queue();

            let entry = attention_by_parent
                .entry(side.parent_id.clone())
                .or_insert_with(|| {
                    json!({
                        "active": false,
                        "waiting": false,
                        "unread": false,
                        "error": false,
                        "approval": false,
                        "reply": false,
                        "waitingUnknown": false,
                        "background": false,
                        "activeQueue": false,
                    })
                });
            if active {
                entry["active"] = json!(true);
            }
            if has_waiting {
                entry["waiting"] = json!(true);
            }
            if waiting_approval {
                entry["approval"] = json!(true);
            }
            if waiting_reply {
                entry["reply"] = json!(true);
            }
            if waiting_unknown {
                entry["waitingUnknown"] = json!(true);
            }
            if error {
                entry["error"] = json!(true);
            }
            if effective_unread {
                entry["unread"] = json!(true);
            }
            if active_queue {
                entry["activeQueue"] = json!(true);
            }
        }

        sidebar["sideThreadIds"] = Value::Array(side_ids);
        sidebar["sideThreadParents"] = Value::Object(side_parents);
        sidebar["unreadSideThreads"] = Value::Array(unread_sides);
        attention_by_parent
    }

    /// 创建 Antigravity 侧边会话（`POST /api/action/createSideThread`）。
    ///
    /// 允许父会话执行中并发创建（独立无窗口 `agy acp` 进程 + `session/fork` 已实机验证零 SQLite 锁冲突）；
    /// 仅当父会话正在压缩、无 `native_id`、被外部占用或 CLI 缺少双能力时拒绝。
    pub(super) async fn create_side_thread(
        self: &Arc<Self>,
        parent_id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 用户/回归门禁（R-00）：经 Box::pin 将大状态机移至堆上，避免放大外层 `Antigravity::command()` Future 栈帧
        // 触发 Windows debug 默认 2MB 线程栈溢出。
        Box::pin(self.create_side_thread_inner(parent_id, payload, authorization)).await
    }

    async fn create_side_thread_inner(
        self: &Arc<Self>,
        parent_id: &str,
        payload: &Value,
        _authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let parent = self.conversation(parent_id).await?;
        if parent.is_side() {
            return Err(error(409, "侧边会话不支持再次创建嵌套侧边会话"));
        }
        let inst_id = parent.config.instance_id();
        self.deletions.barrier(&inst_id, &parent.native_id)?;
        if parent.native_id.is_empty() {
            return Err(error(
                409,
                "当前 Antigravity 会话尚未建立原生会话，暂不能创建侧边会话",
            ));
        }
        if parent.compacting() {
            return Err(error(
                409,
                "主会话正在压缩上下文，请在压缩完成后再创建侧边会话。",
            ));
        }
        // 核对父会话未被外部 Antigravity App / 原生 CLI 独占（Elves 自己持有的运行中会话允许并发创建侧边）。
        self.ensure_not_externally_occupied(&parent).await?;
        let parent = self.conversation(parent_id).await?;
        self.deletions.barrier(&inst_id, &parent.native_id)?;
        if parent.compacting() {
            return Err(error(
                409,
                "主会话正在压缩上下文，请在压缩完成后再创建侧边会话。",
            ));
        }

        // 读取实例「持久侧边会话」偏好（默认 false 创建临时侧边）。
        let persistent =
            crate::instance_settings::persistent_sides_enabled(&self.directory, &inst_id)?;

        // 计算分叉末轮时间戳，用于防御性过滤未来 agy 版本可能回写进分支转录的父历史步骤。
        let fork_parent_latest_turn_ms = latest_turn_timestamp_ms(parent.turns.as_arcs());

        // 用户要求（AGY-018）：按父会话真实忙态分流 `session/fork` 宿主：
        // - 父会话完全空闲且无挂起后台任务时复用匹配 HostKey 的共享 Active 宿主；
        // - 父会话活跃、压缩中、待审批或持有挂起后台任务/等待时开辟独立附属分叉宿主，
        //   绝不在父会话所在宿主进程内直接调用 session/fork，且绝不降级原 Active 宿主。
        let start_cmd_epoch = self.current_command_epoch(&inst_id);
        let mut source_busy = self.fork_source_requires_isolated_host(&parent).await;
        let (initial_reservation, mut effective_cwd, _) = Box::pin(self.acquire_shared_host(
            &parent,
            HostAcquireIntent::for_fork(source_busy),
            None,
        ))
        .await?;
        let mut reservation = Some(initial_reservation);
        let check_side_support = |host: &Arc<acp_pool::AcpHost>| -> anyhow::Result<()> {
            if !projection::supports_side_threads(&host.init) {
                // 若该宿主目前无任何已绑定会话（例如仅因本次创建尝试刚冷启动的空壳宿主），
                // 标记 Draining 以便随 reservation drop 立即退出，避免用户升级 agy CLI 后仍复用旧能力空宿主。
                if host.active_session_count() == 0 {
                    self.acp_pool.drain_host(host, "unsupported_side_threads");
                }
                return Err(error(
                    409,
                    "当前 Antigravity CLI 版本不支持侧边会话（需要 ACP session/fork 与 systemPrompt.append 能力），请先升级 agy CLI 后再试",
                ));
            }
            Ok(())
        };
        let mut host = reservation
            .as_ref()
            .expect("reservation present")
            .host()
            .clone();
        check_side_support(&host)?;
        let side_prompt = self
            .resolve_side_system_prompt(
                &parent.config,
                &parent.cwd,
                host.gemini_root.clone(),
                Some(parent.native_id.as_str()),
            )
            .await;

        // 持本实例 `discover:<inst_id>` 互斥锁包裹 session/fork + SavedStore 落盘，
        // 防止后台发现线程抢先扫到刚落盘的原生摘要行并将其误导入普通主会话列表；
        // 同时与 `delete_permanently` 互斥并在加锁后二次核验父会话未删/无删除屏障/未压缩及忙态变化，杜绝 TOCTOU 竞态。
        let discovery_gate = self.lock(&format!("discover:{inst_id}")).await;
        let _discovery_guard = discovery_gate.lock().await;
        {
            let latest_parent = {
                let snap = self.saved.read_snapshot();
                let Some(latest_parent) = snap.conversations.get(parent_id).filter(|c| !c.deleted)
                else {
                    return Err(error(404, "Antigravity 会话不存在或已删除"));
                };
                if latest_parent.native_id.is_empty() || latest_parent.native_id != parent.native_id
                {
                    return Err(error(409, "主会话原生状态已变化，请刷新后重试"));
                }
                if latest_parent.compacting() {
                    return Err(error(
                        409,
                        "主会话正在压缩上下文，请在压缩完成后再创建侧边会话。",
                    ));
                }
                if let Err(err) = self.deletions.barrier(&inst_id, &latest_parent.native_id) {
                    return Err(err);
                }
                latest_parent.clone()
            };
            // 二次复核父会话忙态：若锁前空闲拿了共享宿主、加锁时父会话已变忙，立即释放原占位并切走独立附属分叉宿主。
            if Box::pin(self.switch_to_isolated_fork_host_if_source_became_busy(
                &latest_parent,
                &mut source_busy,
                &mut reservation,
                &mut effective_cwd,
            ))
            .await?
            {
                host = reservation
                    .as_ref()
                    .expect("reservation present")
                    .host()
                    .clone();
                check_side_support(&host)?;
            }
        }
        let reservation = reservation.expect("reservation present");
        let client = host.client.clone();
        let source_fork_lease = self.acquire_owned_session_lease(
            &inst_id,
            &parent.native_id,
            Some(&parent.id),
            "side_fork_source",
        );
        host.record_loaded_native(&parent.native_id);
        let setup = match client
            .session_fork(&parent.native_id, &effective_cwd, Some(&side_prompt), None)
            .await
        {
            Ok(setup) => {
                drop(source_fork_lease);
                setup
            }
            Err(err) => {
                self.handle_session_fork_error(&parent.config, &host, source_fork_lease, &err)
                    .await;
                return Err(err);
            }
        };
        let Some(new_native_id) = setup["sessionId"]
            .as_str()
            .filter(|s| local_store::valid_native_id(s))
            .map(str::to_owned)
        else {
            return Ok(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "侧边会话已派发但未返回有效原生身份，请查询原回执，不要重复创建",
            }));
        };
        let new_id = format!("antigravity-{new_native_id}");
        // 拿到新侧边原生身份后第一时间登记过渡租约（早于 remember_quota_login 与落盘），直至入表或关闭完成。
        let side_fork_lease = self.acquire_owned_session_lease(
            &inst_id,
            &new_native_id,
            Some(&new_id),
            "side_creating",
        );
        if new_native_id == parent.native_id
            || new_id == parent_id
            || self
                .saved
                .read_snapshot()
                .conversations
                .contains_key(&new_id)
        {
            // 若异常 CLI 返回父会话 ID 或同宿主已有活跃挂载 ID，绝不发 `session/close` 误杀共享宿主上的活跃会话。
            if new_native_id != parent.native_id && !host.has_any_attached(&new_native_id) {
                let _ = client.session_close(&new_native_id).await;
            }
            drop(side_fork_lease);
            return Ok(json!({
                "ok": false,
                "outcomeUnknown": true,
                "message": "侧边会话返回身份无效或冲突，请查询原回执，不要重复创建",
            }));
        }
        let mut mount = self
            .commit_forked_session_mount(runtime_host::ForkedSessionMountRequest {
                reservation,
                config: &parent.config,
                new_native_id: new_native_id.clone(),
                new_id: &new_id,
                setup,
                startup_lease: side_fork_lease,
                command_epoch_before: start_cmd_epoch,
            })
            .await;

        let models_view = projection::normalize_models_from_setup(&mount.setup);
        let setup_model = models_view["defaultModel"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let setup_effort = models_view["defaultReasoningEffort"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let available_modes = models_view["permissionModes"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| parent.available_modes.clone());

        // 模型与思考深度优先取创建时主会话前端所选（含尚未发送的选择）；
        // 对齐 Codex 契约：前端显式传 `reasoningEffort: null`（切换到无思考深度模型）时不得回退继承父会话旧 effort。
        let desired_model = payload["model"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(parent.model.as_str())
            .to_owned();
        let desired_effort = match payload.get("reasoningEffort") {
            Some(val) => val.as_str().map(str::trim).unwrap_or("").to_owned(),
            None if desired_model == parent.model => parent.effort.clone(),
            None => String::new(),
        };

        let now = now_ms();
        let (parent_catalog_goal, parent_signed_out) = self
            .cached_goal_support_with_auth(&parent.config, &parent.cwd)
            .await;
        let confirmed_goal_support = mount
            .initial_commands
            .as_ref()
            .map(|(_, supports_goal)| *supports_goal)
            .or_else(|| {
                Self::resolve_effective_goal_support(
                    parent.supports_native_goal,
                    parent_catalog_goal,
                    parent_signed_out,
                )
            });
        let mut new_conv = Conversation {
            backend: antigravity_backend(),
            id: new_id.clone(),
            native_id: new_native_id.clone(),
            project_id: parent.project_id.clone(),
            cwd: parent.cwd.clone(),
            linux_cwd: parent.linux_cwd.clone(),
            config: parent.config.clone(),
            title: SIDE_DEFAULT_TITLE.to_owned(),
            model: String::new(),
            effort: String::new(),
            permission_mode: parent.permission_mode.clone(),
            permission_revision: 0,
            available_modes,
            created_at: now,
            updated_at: now,
            pinned: false,
            unread: false,
            deleted: false,
            // 侧边正文始终只展示自身消息，禁止后台 `session/load` 回放父历史。
            discovered: false,
            history_loaded: true,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: parent.local_projection_version,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            context_updated_at_ms: 0,
            edit_history_head: "agy-head-0".to_owned(),
            token_usage: Value::Null,
            goal: Value::Null,
            supports_native_goal: confirmed_goal_support,
            supports_native_fork: Some(true),
            supports_native_fork_history: Some(false),
            supports_native_side: Some(true),
            forked_from: None,
            side: Some(SideConversationState {
                parent_id: parent_id.to_owned(),
                parent_native_id: Some(parent.native_id.clone()),
                ephemeral: !persistent,
                anchor_user_turns: None,
                boundary_injected: false,
                fork_parent_latest_turn_ms,
                forked_at_ms: now,
                closed: false,
                expired: false,
                idle_released: false,
                idle_release_unknown: false,
                native_cleaned: false,
                initial_title_applied: false,
                default_title_fallback: None,
            }),
            remote_queue: AntigravityQueue::default(),
            active_turn_id: None,
            passive_wakeup: PassiveWakeupState::from_forked_parent(&parent),
            compaction: json!({ "state": "idle" }),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            last_turn_outcome: encode_cached_outcome(Value::Null),
            confirmed_input_steps: BTreeMap::new(),
            pending_steering_records: BTreeMap::new(),
            last_stream_checkpoint_at_ms: 0,
            stream_checkpoint_agent_bytes: 0,
            turns: SharedTurns::default(),
        };

        let mut warnings = Vec::new();
        let mut inherit_payload = serde_json::Map::new();
        if !desired_model.is_empty() {
            inherit_payload.insert("model".into(), json!(desired_model));
        }
        if !desired_effort.is_empty() {
            inherit_payload.insert("reasoningEffort".into(), json!(desired_effort));
        }
        let setup_mode = mount.setup["modes"]["currentModeId"].as_str().unwrap_or("");
        if let Some(mode) = parent.permission_mode.as_deref()
            && (mode == "bypassPermissions" || mode != setup_mode)
        {
            inherit_payload.insert("permissionMode".into(), json!(mode));
        }
        let mut keep_runtime = true;
        if !inherit_payload.is_empty()
            && let Err(err) = Self::apply_acp_options(
                &mount.runtime,
                &mut new_conv,
                &Value::Object(inherit_payload),
            )
            .await
        {
            warnings.push(format!("侧边会话已创建，模型或权限同步未确认：{err}"));
            if !desired_model.is_empty() {
                new_conv.model = desired_model;
            }
            if !desired_effort.is_empty() {
                new_conv.effort = desired_effort;
            }
            new_conv.permission_mode = parent.permission_mode.clone();
            new_conv.permission_revision = u64::from(parent.permission_mode.is_some());
            keep_runtime = false;
        }
        if new_conv.model.is_empty() {
            new_conv.model = setup_model;
            if new_conv.effort.is_empty() {
                new_conv.effort = setup_effort;
            }
        }
        if new_conv.permission_revision == 0 && new_conv.permission_mode.is_some() {
            new_conv.permission_revision = 1;
        }

        if let Some((commands, supports_goal)) = mount.initial_commands.take() {
            // OPT-061（MUST-2 / 第 3 轮 MUST-3）：侧边挂载收到的初始命令经物理宿主代次解析后写入可信 `CommandCatalogMeta`。
            if let Some(effective_epoch) = self.resolve_effective_command_epoch_for_host(
                &inst_id,
                mount.runtime.host.as_deref(),
                &mount.runtime,
                mount.command_epoch,
            ) {
                let _ = self
                    .record_workspace_command_catalog(
                        &parent.config,
                        &parent.cwd,
                        effective_epoch,
                        mount.runtime.agent_version(),
                        commands,
                        supports_goal,
                    )
                    .await;
            }
        }

        {
            let mut saved = self.saved.lock().await;
            let parent_invalid = saved
                .conversations
                .get(parent_id)
                .is_none_or(|p| p.deleted || p.compacting() || p.native_id != parent.native_id)
                || self.deletions.barrier(&inst_id, &parent.native_id).is_err();
            if parent_invalid {
                drop(saved);
                // 已由原生 session/fork 落盘出孤儿 `.db`：先优雅关闭进程释放句柄，再在仍持有 `_discovery_guard`
                // 时直接清盘；若清盘因临时锁失败，落盘关闭态临时侧边墓碑阻断后台发现将其复活为无边界主会话。
                mount
                    .abort_and_close(
                        self.acp_pool.clone(),
                        super::CloseRuntimeMode::SessionCloseThenGraceful(Duration::from_secs(5)),
                    )
                    .await;
                let cleaned = self.cleanup_native_disk_unlocked(&new_conv).await;
                if !cleaned {
                    let mut tombstone = new_conv.clone();
                    if let Some(side) = tombstone.side.as_mut() {
                        side.ephemeral = true;
                        side.closed = true;
                        side.expired = true;
                    }
                    let mut saved = self.saved.lock().await;
                    if !saved.conversations.contains_key(&new_id) {
                        saved.conversations.insert(new_id.clone(), tombstone);
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                }
                return Err(error(409, "所属主会话状态已变化或正在删除，侧边创建已中止"));
            }
            if saved.conversations.contains_key(&new_id) {
                drop(saved);
                mount
                    .abort_and_close(
                        self.acp_pool.clone(),
                        super::CloseRuntimeMode::SessionCloseThenClose,
                    )
                    .await;
                return Ok(json!({
                    "ok": false,
                    "outcomeUnknown": true,
                    "message": "侧边会话返回身份冲突，请查询原回执，不要重复创建",
                }));
            }
            saved.conversations.insert(new_id.clone(), new_conv.clone());
            if let Err(err) = self.persist_locked(&mut saved, Some(&new_id)).await {
                saved.conversations.remove(&new_id);
                drop(saved);
                mount
                    .abort_and_close(
                        self.acp_pool.clone(),
                        super::CloseRuntimeMode::SessionCloseThenGraceful(Duration::from_secs(5)),
                    )
                    .await;
                let _ = self.cleanup_native_disk_unlocked(&new_conv).await;
                return Ok(json!({
                    "ok": false,
                    "outcomeUnknown": true,
                    "message": format!("侧边会话已由原生创建，但本地状态保存失败：{err}；请核对会话菜单，不要重复创建"),
                }));
            }
        }
        drop(_discovery_guard);
        Box::pin(self.finalize_created_side_thread_publish(
            parent_id,
            &inst_id,
            new_conv,
            keep_runtime,
            warnings,
            mount,
        ))
        .await
    }

    /// 侧边会话落盘后收尾：按需挂载运行时、应用单一真源目标能力裁决构造视图并广播侧边与侧栏更新。
    async fn finalize_created_side_thread_publish(
        self: &Arc<Self>,
        parent_id: &str,
        inst_id: &str,
        new_conv: Conversation,
        keep_runtime: bool,
        warnings: Vec<String>,
        mount: super::PendingRuntimeMount,
    ) -> anyhow::Result<Value> {
        let new_id = new_conv.id.clone();
        if keep_runtime {
            let _ = mount
                .install(self, new_id.clone(), inst_id, Vec::new(), false)
                .await;
        } else {
            mount
                .abort_and_close(
                    self.acp_pool.clone(),
                    super::CloseRuntimeMode::SessionCloseThenClose,
                )
                .await;
        }

        let (catalog_goal_support, signed_out) = self
            .cached_goal_support_with_auth(&new_conv.config, &new_conv.cwd)
            .await;
        let mut thread_view = new_conv.view_with_capabilities(
            false,
            &self.epoch,
            self.configured_context_window(inst_id),
            catalog_goal_support,
            Some(true),
            Some(false),
            Some(true),
        );
        Self::apply_resolved_goal_capability_to_view(
            &mut thread_view,
            new_conv.supports_native_goal,
            catalog_goal_support,
            signed_out,
            new_conv.side_ephemeral() == Some(true),
        );
        thread_view["requests"] = json!([]);
        thread_view["requestsKnown"] = json!(true);
        thread_view["externalWriter"] = json!(false);
        thread_view["readOnly"] = json!(false);

        self.publish(json!({
            "method": "remote/relatedThreadsChanged",
            "params": { "threadId": parent_id },
        }));
        self.publish(json!({
            "method": "remote/sidebarChanged",
            "params": { "threadId": parent_id, "reason": "sideCreated" },
        }));

        let mut response = json!({
            "ok": true,
            "threadId": new_id,
            "parentThreadId": parent_id,
            "thread": thread_view,
        });
        if !warnings.is_empty() {
            response["warning"] = json!(warnings.join("；"));
        }
        Ok(response)
    }

    /// 关闭 Antigravity 侧边会话（`POST /api/action/closeSideThread`）。
    /// - 持久侧边：仅关闭标签，保留原生历史、队列、定时消息与运行中任务；
    /// - 临时侧边：停止活跃任务、清队列、关停 ACP 进程、标记 `closed=true` 隐藏防复活，并清理原生磁盘残留。
    pub(super) async fn close_side_thread(
        self: &Arc<Self>,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let parent_id = payload["parentThreadId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| error(400, "缺少所属主会话 ID"))?;
        let c = self
            .saved
            .read_snapshot()
            .conversations
            .get(id)
            .cloned()
            .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
        let Some(side) = c.side.as_ref() else {
            return Err(error(409, "不能通过侧边关闭入口关闭普通主会话"));
        };
        if side.parent_id != parent_id {
            return Err(error(409, "侧边会话与所属主会话不匹配"));
        }

        if !side.ephemeral {
            if c.deleted {
                return Err(error(410, "Antigravity 会话已永久删除"));
            }
            let inst_id = c.config.instance_id();
            if !c.native_id.is_empty() {
                self.deletions.barrier(&inst_id, &c.native_id)?;
            }
            return Ok(json!({
                "ok": true,
                "threadId": id,
                "parentThreadId": parent_id,
                "closed": true,
                "ephemeral": false,
                "historyRetained": true,
            }));
        }

        // 临时侧边：若当前已标记关闭或已清盘删除，直接幂等返回关闭成功（支持并发关闭与重试）。
        if c.deleted || side.closed {
            return Ok(json!({
                "ok": true,
                "threadId": id,
                "parentThreadId": parent_id,
                "closed": true,
            }));
        }

        let inst_id = c.config.instance_id();
        if !c.native_id.is_empty() {
            self.deletions.barrier(&inst_id, &c.native_id)?;
        }
        for old_id in &c.superseded_native_ids {
            self.deletions.barrier(&inst_id, old_id)?;
        }

        // 1) 若临时侧边有活跃连接：先取消活跃轮次与待审批，再在 runtimes 锁内原子登记关闭租约并立即交由不可取消任务优雅关闭。
        if let Some(live_rt) = self.runtimes.lock().await.get(id).cloned()
            && live_rt.client.is_live()
        {
            if c.active() {
                let _ = live_rt
                    .client
                    .session_cancel(&live_rt.native_session_id)
                    .await;
            }
            let _ = self.cancel_pending_permissions(id, &live_rt).await;
        }
        let removed_runtime = {
            let mut runtimes = self.runtimes.lock().await;
            self.remove_runtime_with_closing_lease(&mut runtimes, id, &inst_id, None, "side_close")
        };
        if let Some((rt, closing_lease)) = removed_runtime {
            let _ = super::spawn_close_runtime_with_lease(
                self.acp_pool.clone(),
                rt,
                closing_lease,
                super::CloseRuntimeMode::SessionCloseThenGraceful(Duration::from_secs(5)),
            )
            .await;
        }
        self.requests.lock().await.remove(id);
        if let Ok(mut tracker) = self.side_presence.lock() {
            tracker.remove_thread(id);
        }

        // 2) 立即将临时侧边原子收尾为 closed（收敛进行中轮次与条目、清空运行态和队列并持久化 turns），
        // 保证绝不因后续删盘暂缓而复活为主会话或永久卡死父会话删除与升级；
        // 二次持锁复核 `side.ephemeral`，防止任何绕过外层命令锁的并发转持久调用被覆写或误删盘。
        let target_for_cleanup = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .ok_or_else(|| error(404, "侧边会话不存在"))?;
            if conv.side_ephemeral() != Some(true) {
                return Ok(json!({
                    "ok": true,
                    "threadId": id,
                    "parentThreadId": parent_id,
                    "closed": true,
                    "ephemeral": false,
                    "historyRetained": true,
                }));
            }
            conv.finalize_closed_ephemeral_side(now_ms());
            let cloned = conv.clone();
            self.persist_locked(&mut saved, Some(id)).await?;
            cloned
        };

        // 3) 先广播关联会话与侧栏关闭事件（确保手机/PC 前端先退回父会话并展示关闭提示，不被后续 thread/deleted 抢占进欢迎页），
        // 再尽力通过原生清理管线删除临时侧边在盘上生成的 `.db` / `brain/` / 摘要行。
        self.publish(json!({
            "method": "remote/relatedThreadsChanged",
            "params": { "threadId": parent_id, "closedThreadIds": [id] },
        }));
        self.publish(json!({
            "method": "remote/sidebarChanged",
            "params": { "threadId": parent_id, "reason": "sideClosed" },
        }));

        self.cleanup_ephemeral_side_native(&target_for_cleanup)
            .await;

        Ok(json!({
            "ok": true,
            "threadId": id,
            "parentThreadId": parent_id,
            "closed": true,
        }))
    }

    /// 将未失效的 Antigravity 临时侧边会话原地升级为持久侧边（`POST /api/action/persistSideThread`）。
    pub(super) async fn persist_side_thread(
        self: &Arc<Self>,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        // 回归门禁（R-00）：经 Box::pin 将大状态机移至堆上，避免放大外层 `Antigravity::command()` Future 栈帧
        // 在 Windows debug 2MB 线程栈下触发 STATUS_STACK_OVERFLOW。
        Box::pin(self.persist_side_thread_inner(id, payload)).await
    }

    async fn persist_side_thread_inner(
        self: &Arc<Self>,
        id: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let parent_id = payload["parentThreadId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| error(400, "缺少所属主会话 ID"))?;
        let (c, parent) = {
            let snap = self.saved.read_snapshot();
            let c = snap
                .conversations
                .get(id)
                .cloned()
                .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
            let parent = snap.conversations.get(parent_id).cloned();
            (c, parent)
        };
        let Some(side) = c.side.as_ref() else {
            return Err(error(409, "不能将普通主会话转为持久侧边"));
        };
        if side.parent_id != parent_id {
            return Err(error(409, "侧边会话与所属主会话不匹配"));
        }
        if c.deleted {
            return Err(error(410, "Antigravity 会话已永久删除"));
        }
        let Some(parent) = parent.filter(|p| !p.deleted) else {
            return Err(error(409, "所属主会话不存在或已删除，无法转为持久侧边"));
        };
        let inst_id = c.config.instance_id();
        if !c.native_id.is_empty() {
            self.deletions.barrier(&inst_id, &c.native_id)?;
        }
        for old_id in &c.superseded_native_ids {
            self.deletions.barrier(&inst_id, old_id)?;
        }
        if !parent.native_id.is_empty() {
            self.deletions
                .barrier(&parent.config.instance_id(), &parent.native_id)?;
        }

        if side.ephemeral {
            if side.is_readonly() || side.native_cleaned || c.native_id.is_empty() {
                return Err(error(
                    409,
                    side.readonly_reason()
                        .unwrap_or("此临时侧边会话已失效，无法转为持久侧边"),
                ));
            }
            let has_live_runtime = self
                .runtimes
                .lock()
                .await
                .get(id)
                .is_some_and(|rt| rt.client.is_live() && rt.native_session_id == c.native_id);
            if !has_live_runtime {
                // 离线临时侧边转持久前经异步 spawn_blocking + WSL 目标用户回退核验原生会话文件仍在盘，
                // 既避免同步阻塞 Tokio 工作线程，也防止 WSL 非默认用户目录因 UNC 权限误报 409。
                let root = self.resolve_gemini_root(&c.config).await;
                let detected = self
                    .probe_session_app_data_dir_with_policy(
                        &c.config,
                        root,
                        &c.native_id,
                        crate::wsl_gateway::WakePolicy::AllowWake(
                            crate::wsl_gateway::WakeReason::UserSendOrCreate,
                        ),
                    )
                    .await
                    .map_err(|err| error(503, format!("无法核对原生侧边会话本地数据：{err:#}")))?;
                if detected.is_none() {
                    return Err(error(409, "原生侧边会话本地数据已缺失，无法转为持久侧边"));
                }
            }
        }

        let (catalog_goal_support, signed_out) =
            self.cached_goal_support_with_auth(&c.config, &c.cwd).await;
        let updated_conv = {
            let mut saved = self.saved.lock().await;
            let parent_ok = saved
                .conversations
                .get(parent_id)
                .is_some_and(|p| !p.deleted);
            if !parent_ok {
                return Err(error(409, "所属主会话不存在或已删除，无法转为持久侧边"));
            }
            let conv = saved
                .conversations
                .get_mut(id)
                .filter(|conv| !conv.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在或已删除"))?;
            let side = conv
                .side
                .as_mut()
                .ok_or_else(|| error(409, "不能将普通主会话转为持久侧边"))?;
            if side.parent_id != parent_id {
                return Err(error(409, "侧边会话与所属主会话不匹配"));
            }
            if side.ephemeral {
                if side.is_readonly() || side.native_cleaned || conv.native_id.is_empty() {
                    return Err(error(
                        409,
                        side.readonly_reason()
                            .unwrap_or("此临时侧边会话已失效，无法转为持久侧边"),
                    ));
                }
                side.ephemeral = false;
                if conv.supports_native_goal.is_none() && catalog_goal_support.is_some() {
                    conv.supports_native_goal = catalog_goal_support;
                }
                let cloned = conv.clone();
                self.persist_locked(&mut saved, Some(id)).await?;
                cloned
            } else {
                conv.clone()
            }
        };

        let req_list: Vec<Value> = {
            let guard = self.requests.lock().await;
            guard
                .get(id)
                .map(|m| m.values().map(|p| p.view().clone()).collect())
                .unwrap_or_default()
        };
        let has_waiting = !req_list.is_empty();
        let (latest_catalog_goal, latest_signed_out) = (catalog_goal_support, signed_out);
        let mut thread_view = updated_conv.view_with_capabilities(
            has_waiting,
            &self.epoch,
            self.configured_context_window(&inst_id),
            latest_catalog_goal,
            Some(true),
            Some(false),
            Some(true),
        );
        Self::apply_resolved_goal_capability_to_view(
            &mut thread_view,
            updated_conv.supports_native_goal,
            latest_catalog_goal,
            latest_signed_out,
            updated_conv.side_ephemeral() == Some(true),
        );
        if let Some(rt) = self
            .runtimes
            .lock()
            .await
            .get(id)
            .filter(|rt| rt.client.is_live())
            .cloned()
        {
            thread_view["capabilities"]["supportsSteering"] = json!(rt.supports_steering);
        }
        crate::service_history::apply_waiting_requests(&mut thread_view, req_list);
        thread_view["requestsKnown"] = json!(true);

        self.publish(json!({
            "method": "remote/relatedThreadsChanged",
            "params": { "threadId": parent_id },
        }));
        self.publish(json!({
            "method": "remote/sidebarChanged",
            "params": { "threadId": parent_id, "reason": "sidePersisted" },
        }));

        Ok(json!({
            "ok": true,
            "threadId": id,
            "parentThreadId": parent_id,
            "persisted": true,
            "ephemeral": false,
            "canPersist": false,
            "thread": thread_view,
        }))
    }

    /// 登记侧边会话的页面查看租约（`POST /api/read/sidePresence`）。
    /// 只读设备也可上报，不拉起任何 `agy acp` 进程。
    pub(crate) async fn side_presence(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| error(400, "缺少侧边会话 ID"))?;
        let view_id = payload["viewId"]
            .as_str()
            .filter(|s| elves_core::is_ascii_token(s, 120, false, b"_-"))
            .ok_or_else(|| error(400, "侧边查看视图标识无效"))?;
        let sequence = payload["sequence"]
            .as_u64()
            .ok_or_else(|| error(400, "侧边查看序号无效"))?;
        let visible = payload["visible"]
            .as_bool()
            .ok_or_else(|| error(400, "侧边查看状态无效"))?;

        let known = self
            .saved
            .read_snapshot()
            .conversations
            .get(id)
            .is_some_and(|c| !c.deleted && c.side.as_ref().is_some_and(|s| !s.closed));
        if known && let Ok(mut tracker) = self.side_presence.lock() {
            tracker.record(
                id,
                &authorization.device.id,
                view_id,
                sequence,
                visible,
                Instant::now(),
                now_ms(),
            );
        }
        Ok(json!({
            "ok": true,
            "threadId": id,
            "known": known,
        }))
    }

    /// 判断侧边会话当前是否处于有效页面查看租约内。
    pub(super) fn is_side_viewed(&self, thread_id: &str) -> bool {
        self.side_presence
            .lock()
            .ok()
            .is_some_and(|mut tracker| tracker.is_viewed(thread_id, Instant::now()))
    }

    /// 返回侧边会话最近一次活跃查看或租约到期时间戳（毫秒），供 3 小时无查看闲置退订起算。
    pub(super) fn side_last_viewed_ms(&self, thread_id: &str) -> u64 {
        self.side_presence.lock().ok().map_or(0, |mut tracker| {
            tracker.last_viewed_ms(thread_id, Instant::now())
        })
    }

    /// 在调用方已持有 `discover:<inst_id>` 锁的前提下，执行单会话原生磁盘清理并核验。
    async fn cleanup_native_disk_unlocked(&self, c: &Conversation) -> bool {
        // Debug 并存版与正式版共享原生 ~/.gemini/antigravity-cli/ 目录，禁止清理临时侧边原生磁盘文件。
        if crate::paths::is_debug_edition() {
            return false;
        }
        let inst_id = c.config.instance_id();
        if c.native_id.is_empty()
            || crate::session_store_bridge::is_blocked_by_deletion_barrier(
                &self.deletions,
                &inst_id,
                &c.native_id,
                &c.superseded_native_ids,
            )
        {
            return false;
        }
        match self
            .acp_pool
            .close_hosts_for_native_if_idle(&inst_id, &[c.native_id.clone()], true)
            .await
        {
            Ok(super::acp_pool::DeletionHostDisposition::ReadyForSyncDelete) => {}
            Ok(super::acp_pool::DeletionHostDisposition::HeldByBusyHosts(busy)) => {
                for host in busy {
                    self.acp_pool.drain_host(&host, "ephemeral_side_cleanup");
                }
                // 本机 Windows 与 WSL 下只要仍有活跃共享宿主握着目标会话历史句柄，均先标 Draining 并推迟删盘，
                // 避免白白拉起 `wsl.exe python3` 撞锁或误删正被共享进程缓存的轨迹；
                // 标完后主动发一次通知，消除“宿主恰好在返回前退出且退出事件已被消费”的唤醒空窗。
                self.deferred_deletion_notify.notify_one();
                return false;
            }
            Err(_) => return false,
        }
        let Ok(plan) = self.deletion_plan_for_single(c, true).await else {
            return false;
        };
        let Ok(del_reply) = self
            .native_delete_call(
                &c.config,
                json!({
                    "backend": "antigravity",
                    "action": "delete",
                    "plan": plan,
                    "deferTrashCleanup": c.config.is_local(),
                }),
            )
            .await
        else {
            return false;
        };
        if del_reply["ok"] != true || del_reply["deleted"] != true {
            return false;
        }
        let Ok(verify_reply) = self
            .native_delete_call(
                &c.config,
                json!({
                    "backend": "antigravity",
                    "action": "verify",
                    "plan": plan,
                }),
            )
            .await
        else {
            return false;
        };
        verify_reply["ok"] == true && verify_reply["deleted"] == true
    }

    /// 将已完成原生删盘（或原本无需删盘）的临时侧边落盘标记为 `native_cleaned = true`；
    /// 仅在关闭态或重启失效态（`side.closed = true`）清理本地正文、标 `deleted = true`、移除 `turns/{id}.json`
    /// 并广播 `thread/deleted`，不破坏闲置退订保留只读正文的场景；无论是否关闭均持久化 `native_cleaned = true`，
    /// 防止后续删父会话或关闭时被幽灵摘要卡死。
    async fn finalize_cleaned_ephemeral_side(&self, thread_id: &str) {
        let mut published_deleted = false;
        let mut saved = self.saved.lock().await;
        if let Some(conv) = saved
            .conversations
            .get_mut(thread_id)
            .filter(|conv| conv.side_ephemeral() == Some(true))
        {
            if let Some(side) = conv.side.as_mut() {
                side.native_cleaned = true;
            }
            if conv.side.as_ref().is_some_and(|s| s.closed) {
                conv.deleted = true;
                conv.turns.clear();
                published_deleted = true;
            }
            let _ = self.persist_locked(&mut saved, None).await;
        }
        drop(saved);
        if published_deleted {
            let _ = std::fs::remove_file(
                self.directory
                    .join(TURNS_DIR)
                    .join(format!("{thread_id}.json")),
            );
            self.publish(
                json!({ "method": "thread/deleted", "params": { "threadId": thread_id } }),
            );
        }
    }

    /// 清理临时侧边在原生数据目录生成的 `.db` / `brain/` / `annotations` 与摘要行。
    /// - 若目标并非临时侧边（如已原地升级为持久侧边）或命中 pending 删除保护屏障则直接跳过，绝不误删持久侧边或未知删除现场；
    /// - 核验清盘后持久化 `side.native_cleaned = true`（即使闲置退订尚未关闭也落盘，避免后续共享摘要回写阻塞删父会话或关闭）；
    /// - 当已处于 `side.closed = true` 时进一步标 `deleted = true`、清除 `turns/{id}.json` 并广播 `thread/deleted`；
    /// - 墓碑记录保留在 `SavedStore` 中（配合 `merge_discovered_session` 防重导）；若临时被外部文件锁阻挡，待后续主会话删除或下次启动清盘。
    pub(super) async fn cleanup_ephemeral_side_native(&self, c: &Conversation) -> bool {
        if c.side_ephemeral() != Some(true)
            || crate::session_store_bridge::is_blocked_by_deletion_barrier(
                &self.deletions,
                &c.config.instance_id(),
                &c.native_id,
                &c.superseded_native_ids,
            )
        {
            return false;
        }
        let already_cleaned =
            c.native_id.is_empty() || c.side.as_ref().is_some_and(|s| s.native_cleaned);
        if already_cleaned {
            self.finalize_cleaned_ephemeral_side(&c.id).await;
            return true;
        }
        let inst_id = c.config.instance_id();
        let discovery_gate = self.lock(&format!("discover:{inst_id}")).await;
        let _discovery_guard = discovery_gate.lock().await;
        let still_ephemeral = self
            .saved
            .read_snapshot()
            .conversations
            .get(&c.id)
            .is_some_and(|latest| latest.side_ephemeral() == Some(true));
        if !still_ephemeral || !self.cleanup_native_disk_unlocked(c).await {
            return false;
        }
        self.finalize_cleaned_ephemeral_side(&c.id).await;
        true
    }

    /// 后台定时巡检：对安全空闲且无查看满 3 小时的临时侧边执行闲置退订（保留已有正文只读展示）。
    pub(super) async fn reclaim_idle_ephemeral_sides(
        self: &Arc<Self>,
        idle_limit: Duration,
    ) -> usize {
        let now_millis = now_ms();
        let limit_ms = idle_limit.as_millis() as u64;
        let candidates: Vec<(String, String)> = {
            let snap = self.saved.read_snapshot();
            snap.conversations
                .values()
                .filter_map(|c| {
                    let side = c.side.as_ref()?;
                    if c.deleted
                        || !side.ephemeral
                        || side.closed
                        || side.expired
                        || side.idle_released
                        || side.idle_release_unknown
                        || c.active()
                        || c.compacting()
                        || !c.remote_queue.messages.is_empty()
                        || c.remote_queue
                            .edits
                            .values()
                            .any(|e| !matches!(e.state.as_str(), "committed" | "canceled"))
                        || crate::session_store_bridge::is_blocked_by_deletion_barrier(
                            &self.deletions,
                            &c.config.instance_id(),
                            &c.native_id,
                            &c.superseded_native_ids,
                        )
                    {
                        return None;
                    }
                    let last_ms = c
                        .updated_at
                        .max(side.forked_at_ms)
                        .max(self.side_last_viewed_ms(&c.id));
                    if now_millis.saturating_sub(last_ms) < limit_ms {
                        return None;
                    }
                    Some((c.id.clone(), side.parent_id.clone()))
                })
                .collect()
        };

        let mut released = 0usize;
        for (id, parent_id) in candidates {
            if !self.is_accepting() || self.is_side_viewed(&id) {
                continue;
            }
            let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
                break;
            };
            let lock = self.lock(&id).await;
            let Ok(_guard) = lock.try_lock() else {
                continue;
            };
            // 严格在 saved 锁内原子复核查看租约、待处理审批、ACP 活跃度与空闲阈值后，再带关闭租约摘除 runtime，
            // 消除无锁复核与持锁摘除之间的 TOCTOU（与 runtime_reclaim.rs 对齐）。
            let background_pin_max = runtime_reclaim::ReclaimPolicy::default().background_pin_max;
            let (should_release, removed_rt) = {
                let saved = self.saved.lock().await;
                let viewed = self.is_side_viewed(&id);
                let last_viewed = self.side_last_viewed_ms(&id);
                let has_requests = self
                    .requests
                    .lock()
                    .await
                    .get(&id)
                    .is_some_and(|m| !m.is_empty());
                let current_rt = self.runtimes.lock().await.get(&id).cloned();
                let unsettled_bg_cmd = saved
                    .conversations
                    .get(&id)
                    .is_some_and(Conversation::has_pending_native_wait);
                // 使用 ActiveRuntime 会话级探针判定忙闲，避免共享 ACP 宿主上的父会话或其他兄弟会话保活此临时侧边。
                let runtime_busy = match &current_rt {
                    Some(rt) if rt.client.is_live() => {
                        rt.idle_for() < idle_limit
                            || (unsettled_bg_cmd && rt.idle_for() < background_pin_max)
                            || rt.has_pending_elicitation()
                            || rt.has_in_flight_requests().await
                    }
                    _ => false,
                };
                let ok = !viewed
                    && !has_requests
                    && !runtime_busy
                    && saved.conversations.get(&id).is_some_and(|c| {
                        !crate::session_store_bridge::is_blocked_by_deletion_barrier(
                            &self.deletions,
                            &c.config.instance_id(),
                            &c.native_id,
                            &c.superseded_native_ids,
                        ) && c.side.as_ref().is_some_and(|s| {
                            !c.deleted
                                && s.ephemeral
                                && !s.closed
                                && !s.expired
                                && !s.idle_released
                                && !s.idle_release_unknown
                                && !c.active()
                                && !c.compacting()
                                && c.remote_queue.messages.is_empty()
                                && c.remote_queue
                                    .edits
                                    .values()
                                    .all(|e| matches!(e.state.as_str(), "committed" | "canceled"))
                                && now_ms().saturating_sub(
                                    c.updated_at.max(s.forked_at_ms).max(last_viewed),
                                ) >= limit_ms
                        })
                    });
                if ok {
                    let inst_id = saved
                        .conversations
                        .get(&id)
                        .map(|c| c.config.instance_id())
                        .unwrap_or_default();
                    let mut runtimes = self.runtimes.lock().await;
                    let removed = self.remove_runtime_with_closing_lease(
                        &mut runtimes,
                        &id,
                        &inst_id,
                        current_rt.as_ref(),
                        "ephemeral_side_idle_reclaim",
                    );
                    (true, removed)
                } else {
                    (false, None)
                }
            };
            if !should_release {
                continue;
            }

            let mut close_ok = true;
            if let Some((rt, closing_lease)) = removed_rt {
                let pool = self.acp_pool.clone();
                let live = rt.client.is_live();
                let close_task = tokio::spawn(async move {
                    let _lease = closing_lease;
                    let mut ok = true;
                    let still_attached = rt.host.as_ref().is_none_or(|host| {
                        host.has_attached_token(&rt.native_session_id, rt.attach_token)
                    });
                    // 同时检查外层超时与内层 session_close RPC 错误，任一失败按 Fail-Closed 置 idle_release_unknown。
                    if live
                        && still_attached
                        && !matches!(
                            tokio::time::timeout(
                                Duration::from_secs(5),
                                rt.client.session_close(&rt.native_session_id),
                            )
                            .await,
                            Ok(Ok(_))
                        )
                    {
                        ok = false;
                    }
                    if let Some(host) = &rt.host {
                        pool.detach_session_with_token(
                            host,
                            &rt.native_session_id,
                            Some(rt.attach_token),
                            true,
                        );
                    } else {
                        rt.client.close_gracefully(Duration::from_secs(5)).await;
                    }
                    ok
                });
                close_ok = close_task.await.unwrap_or(false);
            }

            let target_conv = {
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved
                    .conversations
                    .get_mut(&id)
                    .filter(|conv| !conv.deleted && conv.side_ephemeral() == Some(true))
                {
                    if let Some(side) = conv.side.as_mut() {
                        if close_ok {
                            // 对齐 Codex side_idle.rs：临时侧边 3 小时闲置退订同步置 idle_released 与 expired，
                            // 确保手机端横幅展示、过期只读已读豁免与前端停止续租一致生效。
                            side.idle_released = true;
                            side.expired = true;
                        } else {
                            side.idle_release_unknown = true;
                        }
                    }
                    let cloned = conv.clone();
                    let _ = self.persist_locked(&mut saved, None).await;
                    Some((cloned, true))
                } else {
                    None
                }
            };

            let Some((conv, _)) = target_conv else {
                continue;
            };
            if close_ok {
                // 临时侧边闲置退订后仅在盘面清理原生 `.db`，内存/turns 仍保留只读正文供用户查阅。
                let _ = self.cleanup_ephemeral_side_native(&conv).await;
                self.publish(json!({
                    "method": "remote/sideIdleReleased",
                    "params": { "threadId": id, "ephemeral": true },
                }));
                self.publish(json!({
                    "method": "remote/relatedThreadsChanged",
                    "params": { "threadId": parent_id },
                }));
                released += 1;
            } else {
                self.publish(json!({
                    "method": "remote/relatedThreadsChanged",
                    "params": { "threadId": parent_id },
                }));
            }
        }
        released
    }

    /// 统一驱动的临时侧边延迟补清（覆盖启动恢复遗留、运行期关闭暂缓及 3 小时闲置退订暂缓）：
    /// 由 `sweep_deferred_native_cleanups`（宿主退出事件、30 秒定时巡检与启动恢复）单一入口调度，
    /// 待原 `Draining` 宿主自然退出释放 `.db` 句柄后及时补完盘面与 `turns` 清理，避免重复竞态或泄漏至进程重启。
    pub(super) async fn sweep_pending_ephemeral_sides(&self) -> usize {
        // Debug 并存版禁止后台巡检清理共享的正式版临时侧边原生目录。
        if crate::paths::is_debug_edition() {
            return 0;
        }
        let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
            return 0;
        };
        let candidates: Vec<(String, String, String, bool)> = self
            .saved
            .read_snapshot()
            .conversations
            .values()
            .filter_map(|c| {
                if c.deleted
                    || crate::session_store_bridge::is_blocked_by_deletion_barrier(
                        &self.deletions,
                        &c.config.instance_id(),
                        &c.native_id,
                        &c.superseded_native_ids,
                    )
                {
                    return None;
                }
                let side = c.side.as_ref()?;
                let needs_disk = !c.native_id.is_empty() && !side.native_cleaned;
                let eligible =
                    side.ephemeral && (side.closed || (side.idle_released && needs_disk));
                eligible.then(|| {
                    (
                        c.id.clone(),
                        c.config.instance_id(),
                        c.native_id.clone(),
                        needs_disk,
                    )
                })
            })
            .collect();
        if candidates.is_empty() {
            return 0;
        }
        let mut cleaned = 0usize;
        for (id, inst_id, native_id, needs_disk) in candidates {
            if !self.is_accepting() {
                break;
            }
            if needs_disk {
                let holding = self
                    .acp_pool
                    .live_hosts_holding_any_native(&inst_id, std::slice::from_ref(&native_id));
                if !holding.is_empty() {
                    for host in holding {
                        self.acp_pool.drain_host(&host, "ephemeral_side_cleanup");
                    }
                    continue;
                }
            }
            let lock = self.lock(&id).await;
            let Ok(_guard) = lock.try_lock() else {
                continue;
            };
            let Some(latest) = self
                .saved
                .read_snapshot()
                .conversations
                .get(&id)
                .filter(|c| {
                    !c.deleted
                        && !crate::session_store_bridge::is_blocked_by_deletion_barrier(
                            &self.deletions,
                            &c.config.instance_id(),
                            &c.native_id,
                            &c.superseded_native_ids,
                        )
                        && c.side.as_ref().is_some_and(|s| {
                            let still_needs_disk = !c.native_id.is_empty() && !s.native_cleaned;
                            s.ephemeral && (s.closed || (s.idle_released && still_needs_disk))
                        })
                })
                .cloned()
            else {
                continue;
            };
            let latest_needs_disk = !latest.native_id.is_empty()
                && !latest.side.as_ref().is_some_and(|s| s.native_cleaned);
            if latest_needs_disk
                && !self
                    .acp_pool
                    .live_hosts_holding_any_native(
                        &inst_id,
                        std::slice::from_ref(&latest.native_id),
                    )
                    .is_empty()
            {
                continue;
            }
            if !latest.config.is_local() && !self.is_wsl_running(&latest.config.distribution).await
            {
                continue;
            }
            if self.cleanup_ephemeral_side_native(&latest).await {
                cleaned += 1;
            }
        }
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn side_system_prompt_appends_latest_skills_and_formats_runtime_paths() {
        assert_eq!(
            format_skill_file_for_runtime(
                Path::new(r"\\?\C:\Users\junes\.agents\skills\ego-browser\SKILL.md"),
                true
            ),
            r"C:\Users\junes\.agents\skills\ego-browser\SKILL.md"
        );
        assert_eq!(
            format_skill_file_for_runtime(
                Path::new(r"\\wsl.localhost\Ubuntu\home\junes\.agents\skills\ego-browser\SKILL.md"),
                false
            ),
            "/home/junes/.agents/skills/ego-browser/SKILL.md"
        );
        assert_eq!(
            format_skill_file_for_runtime(
                Path::new(r"E:\code\repo\.agents\skills\demo\SKILL.md"),
                false
            ),
            "/mnt/e/code/repo/.agents/skills/demo/SKILL.md"
        );

        let skills = vec![local_store::DiscoveredSkillSummary {
            name: "ego-browser".into(),
            description: "Operate websites via ego-browser".into(),
            skill_file: PathBuf::from(r"\\?\C:\Users\junes\.agents\skills\ego-browser\SKILL.md"),
        }];
        let prompt = build_side_system_prompt_with_skills(Some("parent-uuid-123"), &skills, true);
        assert!(prompt.contains(crate::codex::sides::SIDE_CONVERSATION_INSTRUCTIONS));
        assert!(prompt.contains("Parent session ID: parent-uuid-123."));
        assert!(prompt.contains("parent-uuid-123/"));
        assert!(prompt.contains(SIDE_BOUNDARY_OPEN_TAG));
        assert!(prompt.contains("# Resuming from a compaction"));
        assert!(prompt.contains("inherited from the parent thread"));
        assert!(prompt.contains("slash command"));
        assert!(prompt.contains("preceding side-conversation slash-command messages"));
        assert!(prompt.contains("When no side-conversation task"));
        assert!(!prompt.contains("wait for one"));
        assert!(!prompt.contains("first 2 user turns"));
        assert!(prompt.contains("Latest available skills snapshot"));
        assert!(prompt.contains(
            r"- ego-browser (C:\Users\junes\.agents\skills\ego-browser\SKILL.md): Operate websites via ego-browser"
        ));
    }

    #[test]
    fn side_first_prompt_boundary_injects_strips_and_preserves_legacy_compat() {
        // 1) 新建侧边对普通文本、引用文本、纯图片注入边界，对斜杠命令顺延跳过；注入后置 true 不再重复。
        let mut side = SideConversationState {
            parent_id: "antigravity-parent-abc".into(),
            ephemeral: true,
            boundary_injected: false,
            ..Default::default()
        };
        assert_eq!(side.parent_native_id(), Some("parent-abc"));

        let slash_blocks = vec![json!({ "type": "text", "text": "  /learn 规则" })];
        assert!(!should_inject_side_first_prompt_boundary(
            &side,
            &slash_blocks
        ));

        let text_blocks = vec![json!({ "type": "text", "text": "> [AI] ref\n\n查一下版本说明" })];
        assert!(should_inject_side_first_prompt_boundary(
            &side,
            &text_blocks
        ));
        let wrapped_text = prepend_side_boundary_to_blocks(&text_blocks, side.parent_native_id());
        assert_eq!(
            wrapped_text.len(),
            1,
            "文本消息应保持单 text block 以维持转录快速回执"
        );
        let sent_text = wrapped_text[0]["text"].as_str().unwrap();
        assert!(sent_text.contains("parent-abc/task-*"));
        assert!(!sent_text.contains("<USER_REQUEST>"));
        assert!(!sent_text.contains("</USER_REQUEST>"));
        assert_eq!(
            strip_side_boundary_prefix(sent_text),
            Some("> [AI] ref\n\n查一下版本说明")
        );

        // 1b) 用户正文内含 CRLF 闭合标签字面量时，必须命中首个 LF 闭合标签，不能吞掉前置正文。
        let crlf_body = "用户正文第一行\r\n</side_conversation_boundary>\r\n后续说明";
        let wrapped_crlf = prepend_side_boundary_to_blocks(
            &[json!({ "type": "text", "text": crlf_body })],
            side.parent_native_id(),
        );
        assert_eq!(
            strip_side_boundary_prefix(wrapped_crlf[0]["text"].as_str().unwrap()),
            Some(crlf_body)
        );

        // 2) 纯图片首条消息在头部补独立边界 text block，剥离后还原为空串并移除该 text part，
        // 且与队列中同为纯图片的 unknown/sending 消息保持冲突拦截。
        let img_blocks = vec![json!({ "type": "image", "data": "AA==", "mimeType": "image/png" })];
        assert!(should_inject_side_first_prompt_boundary(&side, &img_blocks));
        let wrapped_img = prepend_side_boundary_to_blocks(&img_blocks, side.parent_native_id());
        assert_eq!(wrapped_img.len(), 2);
        let img_boundary = wrapped_img[0]["text"].as_str().unwrap();
        assert_eq!(strip_side_boundary_prefix(img_boundary), Some(""));
        assert!(
            super::super::turn_sync::queue_payload_matches_expected_prompt(
                &json!({ "images": [{ "localPath": "a.png" }] }),
                img_boundary
            )
        );
        assert_eq!(
            crate::conversation_naming::first_user_text(img_boundary),
            None
        );
        assert_eq!(
            crate::conversation_naming::first_user_text(sent_text).as_deref(),
            Some("> [AI] ref\n\n查一下版本说明")
        );

        // 3) 用户正文中自行提及标签不误剥离。
        assert_eq!(
            strip_side_boundary_prefix("请解释 <side_conversation_boundary> 的作用"),
            None
        );

        // 4) 本地转录清洗剥离边界前缀（含紧凑转录截断腰斩闭合标签），并返回 saw_boundary = true。
        let truncated_boundary = "<side_conversation_boundary>\nSide conversation boundary (parent session ID: parent-abc).\nEverything before this message...";
        assert!(is_truncated_side_boundary_prefix(truncated_boundary));
        let local_turns = vec![
            json!({
                "id": "agy-local-turn-1",
                "items": [{
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": sent_text }]
                }]
            }),
            json!({
                "id": "agy-local-turn-2",
                "items": [{
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": img_boundary }],
                    "_agyExternalMedia": [{ "mimeType": "image/png", "fileName": "a.png" }]
                }]
            }),
            json!({
                "id": "agy-local-turn-3",
                "items": [{
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": truncated_boundary }],
                    "_agyContentTruncated": true
                }]
            }),
        ];
        let (cleaned, saw_boundary) = sanitize_side_local_turns(&side, local_turns);
        assert!(saw_boundary);
        assert_eq!(
            cleaned[0]["items"][0]["content"][0]["text"],
            "> [AI] ref\n\n查一下版本说明"
        );
        assert_eq!(
            cleaned[1]["items"][0]["content"].as_array().unwrap().len(),
            0,
            "纯图片首条剥离边界后应移除空 text part"
        );
        assert_eq!(
            cleaned[2]["items"][0]["content"].as_array().unwrap().len(),
            0,
            "紧凑转录腰斩边界闭合标签时应移除截断边界，绝不泄漏系统提示词原文"
        );
        assert!(cleaned[2]["items"][0].get("_agyContentTruncated").is_none());

        side.boundary_injected = true;
        assert!(!should_inject_side_first_prompt_boundary(
            &side,
            &text_blocks
        ));

        // 5) 旧版 harness.db 缺省 boundaryInjected 字段反序列化按 true 兼容，避免对存量老侧边重复注入。
        let legacy: SideConversationState = serde_json::from_value(json!({
            "parentId": "antigravity-old-parent",
            "ephemeral": false,
            "anchorUserTurns": 5,
            "forkedAtMs": 12345
        }))
        .unwrap();
        assert!(legacy.boundary_injected);
        assert_eq!(legacy.parent_native_id(), Some("old-parent"));

        // 6) 父会话 /rewind 后原生 ID 变更：分叉时落盘的 parent_native_id 优先于 parent_id 后缀。
        let rewound_side = SideConversationState {
            parent_id: "antigravity-old-uuid".into(),
            parent_native_id: Some("new-rewound-uuid".into()),
            ephemeral: false,
            boundary_injected: false,
            ..Default::default()
        };
        assert_eq!(rewound_side.parent_native_id(), Some("new-rewound-uuid"));

        // 7) 首轮斜杠任务后的顺延分界：准确统计前置侧边斜杠消息（含在途 _pendingUserItem），
        // 避免将 `/goal` 误标为父历史，且剥离逻辑保持完全兼容。
        let turns_with_slash = vec![
            json!({
                "id": "inherited-0",
                "_agyInheritedHistory": true,
                "status": "completed",
                "items": [{ "type": "userMessage", "content": [{ "type": "text", "text": "/goal 父会话旧命令" }] }]
            }),
            json!({
                "id": "side-turn-1",
                "status": "completed",
                "items": [{ "type": "userMessage", "content": [{ "type": "text", "text": "/goal 修复 A" }] }]
            }),
            json!({
                "id": "side-turn-2",
                "status": "inProgress",
                "items": [],
                "_pendingUserItem": { "type": "userMessage", "content": [{ "type": "text", "text": "  /learn 补充" }] }
            }),
            json!({
                "id": "side-compact-3",
                "status": "completed",
                "items": [{ "type": "contextCompaction" }]
            }),
        ];
        assert_eq!(count_prior_side_slash_user_messages(&turns_with_slash), 2);
        let delayed_wrapped = prepend_side_boundary_to_blocks_with_prior_slash(
            &[json!({ "type": "text", "text": "继续刚才的目标" })],
            rewound_side.parent_native_id(),
            1,
        );
        let delayed_text = delayed_wrapped[0]["text"].as_str().unwrap();
        assert!(delayed_text.contains("new-rewound-uuid/task-*"));
        assert!(delayed_text.contains("the preceding 1 side-conversation slash-command message"));
        assert!(delayed_text.contains("The preceding 1 slash-command message(s)"));
        assert_eq!(
            CommandNames::new(std::iter::empty()).escape(delayed_text),
            None,
            "提示文字里举例的命令必须带反引号，否则 AGY 会当场执行"
        );
        assert!(
            !delayed_text
                .contains("Everything before this message is inherited parent-thread history")
        );
        assert_eq!(
            strip_side_boundary_prefix(delayed_text),
            Some("继续刚才的目标")
        );

        // 8) 在途分界判定：仅 inProgress 轮次的 _sideBoundaryInjected / _sideBoundarySteeringId 生效。
        assert!(has_in_flight_side_boundary(&[json!({
            "id": "t1",
            "status": "inProgress",
            "_sideBoundarySteeringId": "steer-msg-1"
        })]));
        assert!(has_in_flight_side_boundary(&[json!({
            "id": "t1",
            "status": "inProgress",
            "_sideBoundaryInjected": true
        })]));
        assert!(!has_in_flight_side_boundary(&[json!({
            "id": "t1",
            "status": "interrupted",
            "_sideBoundarySteeringId": "steer-msg-1"
        })]));
        assert!(!has_in_flight_side_boundary(&[json!({
            "id": "t1",
            "status": "inProgress"
        })]));
    }

    #[test]
    fn skills_mcp_fingerprint_reacts_to_new_skill_and_mcp_changes() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let gemini = home.join(".gemini");
        std::fs::create_dir_all(gemini.join("config")).unwrap();
        std::fs::create_dir_all(home.join(".agents").join("skills")).unwrap();

        let fp0 = local_store::compute_skills_mcp_fingerprint(Some(&gemini), None);
        assert!(!fp0.is_empty());

        // 新增 ego-browser skill 后指纹必须变化，且 scan_discovered_skills 能扫描到真实 SKILL.md 路径。
        let ego_dir = home.join(".agents").join("skills").join("ego-browser");
        std::fs::create_dir_all(&ego_dir).unwrap();
        std::fs::write(
            ego_dir.join("SKILL.md"),
            "---\nname: ego-browser\ndescription: Browser automation\n---\nBody\n",
        )
        .unwrap();
        let fp1 = local_store::compute_skills_mcp_fingerprint(Some(&gemini), None);
        assert_ne!(fp0, fp1);

        let found = local_store::scan_discovered_skills(&gemini, Some(home), None);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "ego-browser");
        assert!(found[0].skill_file.ends_with("SKILL.md"));

        // 修改 mcp_config.json 后指纹同样变化。
        std::fs::write(
            gemini.join("config").join("mcp_config.json"),
            r#"{"mcpServers":{}}"#,
        )
        .unwrap();
        let fp2 = local_store::compute_skills_mcp_fingerprint(Some(&gemini), None);
        assert_ne!(fp1, fp2);
    }
}
