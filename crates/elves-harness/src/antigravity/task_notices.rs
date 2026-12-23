//! 以所属原生会话的启动、通知及后续模型输出分别识别后台工作、终态和唤醒。

use std::collections::HashMap;

use elves_protocol_types::{ItemRef, TurnMut, TurnRef};
use serde_json::{Value, json};

const LAUNCH: &str = "Tool is running as a background task with task id: ";
const ENVELOPE: &str = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";

#[derive(Default)]
enum Previous {
    #[default]
    Other,
    Answered(u64),
    Wake {
        step: u64,
        notice: Value,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Launch {
    Command {
        command: String,
        is_daemon: bool,
    },
    Timer {
        prompt: String,
        seconds: u64,
        condition: Value,
    },
}

/// 识别 `run_command` 参数中的显式守护进程意图（对齐 Claude `run_in_background: true`）。
pub(super) fn is_daemon_command_args(args: &Value) -> bool {
    args["IsDaemon"].as_bool() == Some(true)
        || args["isDaemon"].as_bool() == Some(true)
        || args["is_daemon"].as_bool() == Some(true)
}

/// 判定模型在 `PLANNER_RESPONSE(MODEL, DONE)` 步骤是否已停止调用工具并输出非空回复交回控制权：
/// 用户要求（2026-12-23）：AGY `WaitMsBeforeAsync` 上限仅 10s，普通慢命令在同轮跟进等待（调用 `manage_task`/其他工具或空文本静默等待）期间
/// 不得误判为后台任务；仅当显式声明 `IsDaemon: true`，或模型已输出无 `tool_calls` 的可见回复交回控制权而命令仍未结算时，才晋升为后台任务。
/// 与 `Previous::Answered` 同源；紧凑转录中 `content` 因过长被截断（`content_truncated == true`）同样证明回复非空。
pub(super) fn is_planner_yield_without_tools(
    calls: &[Value],
    content: &str,
    content_truncated: bool,
) -> bool {
    calls.is_empty() && (content_truncated || !content.trim().is_empty())
}

impl Launch {
    pub(super) fn from_call(call: &Value) -> Option<Self> {
        let args = &call["args"];
        match call["name"].as_str()? {
            "run_command" => Some(Self::Command {
                command: args["CommandLine"].as_str()?.to_owned(),
                is_daemon: is_daemon_command_args(args),
            }),
            "schedule" => Some(Self::Timer {
                prompt: args["Prompt"].as_str()?.to_owned(),
                seconds: args["DurationSeconds"].as_u64()?,
                condition: args["TimerCondition"].clone(),
            }),
            _ => None,
        }
    }

    pub(super) fn matches(&self, description: Option<&str>, single: bool) -> bool {
        match self {
            Self::Command { command: cmd, .. } => {
                !cmd.is_empty() && description.map_or(single, |raw| raw == cmd)
            }
            Self::Timer {
                prompt, seconds, ..
            } => description
                .and_then(|s| s.strip_prefix("Timer: ")?.split_once(", Prompt: "))
                .is_some_and(|(duration, raw)| {
                    !prompt.is_empty()
                        && raw == prompt
                        && *seconds > 0
                        && timer_seconds(duration) == Some(*seconds)
                }),
        }
    }
}

pub(super) fn is_timer_launch_description(desc: &str) -> bool {
    desc.strip_prefix("Timer: ")
        .and_then(|rest| rest.split_once(", Prompt: "))
        .is_some_and(|(dur, raw)| !raw.is_empty() && timer_seconds(dur).is_some())
}

/// 在同一 `PLANNER_RESPONSE` 批次中为后台启动回执定位归属调用：
/// 1. 优先按同批原始参数与 `Task Description:` 精确匹配（多并行命令不猜顺序）；
/// 2. 仅当 `allow_rewritten_sole_command` 为 `true`（如 `live_tasks.rs` 后续必经活跃轮次内存 ACP `commandExecution` 双证据交叉核验）、
///    `Task Description:` 为非空非定时器文本且同批仅含唯一一条 `run_command` 时，才兼容 `agy 1.6.2` `PreToolUse` 钩子改写 `CommandLine`；
///    静态历史转录（`task_notices.rs`）无实时 ACP 核验，须保持 `false` 以守住精确防伪契约。
pub(super) fn resolve_batch_launch<T>(
    calls: &[T],
    description: Option<&str>,
    is_single_step: bool,
    allow_rewritten_sole_command: bool,
    extract: impl Fn(&T) -> &Launch,
) -> Option<(Option<usize>, Launch)> {
    let mut exact_indices = Vec::new();
    for (idx, entry) in calls.iter().enumerate() {
        if extract(entry).matches(description, is_single_step) {
            exact_indices.push(idx);
        }
    }
    if let Some(&first_idx) = exact_indices.first() {
        let first = extract(&calls[first_idx]);
        if exact_indices
            .iter()
            .all(|&idx| extract(&calls[idx]) == first)
        {
            let owner_idx = (exact_indices.len() == 1).then_some(first_idx);
            return Some((owner_idx, first.clone()));
        }
        return None;
    }
    if !allow_rewritten_sole_command {
        return None;
    }
    let desc = description.map(str::trim).filter(|s| !s.is_empty())?;
    if is_timer_launch_description(desc) {
        return None;
    }
    let mut cmd_entries =
        calls
            .iter()
            .enumerate()
            .filter_map(|(idx, entry)| match extract(entry) {
                Launch::Command { is_daemon, .. } => Some((idx, *is_daemon)),
                Launch::Timer { .. } => None,
            });
    let (sole_idx, is_daemon) = cmd_entries.next()?;
    if cmd_entries.next().is_some() {
        return None;
    }
    Some((
        Some(sole_idx),
        Launch::Command {
            command: desc.to_owned(),
            is_daemon,
        },
    ))
}

fn is_native_duration(text: &str) -> bool {
    let mut rest = text;
    for unit in ['h', 'm'] {
        if let Some((n, tail)) = rest.split_once(unit) {
            // 避免把 `450ms` 误拆成分钟单位 `m`。
            if unit == 'm' && tail.starts_with('s') {
                continue;
            }
            if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
                return false;
            }
            rest = tail;
        }
    }
    if let Some(ms) = rest.strip_suffix("ms") {
        return !ms.is_empty() && ms.bytes().all(|b| b.is_ascii_digit());
    }
    let Some(secs) = rest.strip_suffix('s') else {
        return false;
    };
    match secs.split_once('.') {
        Some((int, frac)) => {
            !int.is_empty()
                && !frac.is_empty()
                && int.bytes().all(|b| b.is_ascii_digit())
                && frac.bytes().all(|b| b.is_ascii_digit())
        }
        None => !secs.is_empty() && secs.bytes().all(|b| b.is_ascii_digit()),
    }
}

fn timer_seconds(text: &str) -> Option<u64> {
    let mut rest = text;
    let mut seconds = 0u64;
    for (unit, scale) in [('h', 3600u64), ('m', 60), ('s', 1)] {
        if let Some((n, tail)) = rest.split_once(unit) {
            if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            seconds = seconds.checked_add(n.parse::<u64>().ok()?.checked_mul(scale)?)?;
            rest = tail;
        }
    }
    (rest.is_empty() && seconds > 0).then_some(seconds)
}

struct CommandBatch {
    step: u64,
    single_step: Option<u64>,
    calls: Vec<(String, Launch)>,
}

#[derive(Default)]
pub(super) struct TaskNotices {
    previous: Previous,
    batch: Option<CommandBatch>,
    open: HashMap<u64, (usize, Option<(usize, usize)>)>,
    task_turns: Vec<Option<usize>>,
    task_promoted: Vec<bool>,
    tasks: Vec<Value>,
}

pub(super) fn parse_launch_id_and_created_at(content: &str) -> Option<(&str, Option<u64>)> {
    let mut lines = content.lines();
    let first = lines.next()?;
    if let Some(id) = first.strip_prefix(LAUNCH) {
        return Some((id, None));
    }
    let dt = chrono::DateTime::parse_from_rfc3339(first.strip_prefix("Created At: ")?).ok()?;
    let created_ms = u64::try_from(dt.timestamp_millis())
        .ok()
        .filter(|&ms| ms > 0);
    let id = lines.next()?.strip_prefix(LAUNCH)?;
    Some((id, created_ms))
}

fn launch_id(content: &str) -> Option<&str> {
    parse_launch_id_and_created_at(content).map(|(id, _)| id)
}

pub(super) fn extract_launch_description(content: &str) -> Option<&str> {
    content.split_once("\nTask Description: ").map(|(_, text)| {
        text.rsplit_once("\nTask logs are available at: file:///")
            .map_or(text, |(name, _)| name)
    })
}

pub(super) fn task_step(id: &str, session: &str) -> Option<u64> {
    let suffix = id.strip_prefix(session)?.strip_prefix("/task-")?;
    (!session.is_empty() && !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()))
        .then(|| suffix.parse().ok())
        .flatten()
}

pub(super) fn item_task_id(item: &Value) -> Option<&str> {
    item["backgroundTaskId"]
        .as_str()
        .or_else(|| match item["type"].as_str()? {
            "commandExecution" => launch_id(item["aggregatedOutput"].as_str()?),
            "dynamicToolCall" if item["tool"] == "schedule" => launch_id(
                item["result"]["text"]
                    .as_str()
                    .or_else(|| super::projection::single_text_content_item(item))?,
            ),
            _ => None,
        })
}

pub(super) fn background_handoff(item: &Value, session: &str) -> bool {
    (item["type"] == "commandExecution" || is_timer(item))
        && item_task_id(item).is_some_and(|id| task_step(id, session).is_some())
}

pub(super) fn native_stopped_all(sender: &str, body: &str) -> bool {
    sender == "system"
        && matches!(
            body.split(". ").next().map(|s| s.trim_end_matches('.')),
            Some(
                "[Notice] All your subagents and background tasks have been stopped due to server restart"
                    | "[Notice] All your subagents and background tasks have been stopped due to user force cancellation"
            )
        )
}

/// 只用于保护可能继续唤醒本会话的宿主，不点亮实时列表，不改变父轮执行/直接发送状态。
pub(super) fn has_pending_wait(turn: &Value, session: &str, now: u64) -> bool {
    if session.is_empty() || super::is_inherited_turn(turn) {
        return false;
    }
    // 计时器/并行命令在 ACP 卡片上可能没有 ID；经同一原生输入轮核对的独立回执也须保护。
    let evidence = TurnRef::new(turn)
        .agy_native_waits_array()
        .unwrap_or_default();
    if evidence.iter().any(|wait| {
        wait["settled"] != true
            && wait["id"]
                .as_str()
                .is_some_and(|id| task_step(id, session).is_some())
            && wait["untilMs"].as_u64().is_none_or(|end| now <= end)
    }) {
        return true;
    }
    turn["items"].as_array().into_iter().flatten().any(|item| {
        let task_id = item_task_id(item);
        let owned = task_id.is_some_and(|id| task_step(id, session).is_some());
        if crate::background_tasks::terminal(&item["backgroundStatus"]).is_some()
            || owned
                && evidence
                    .iter()
                    .any(|w| w["settled"] == true && w["id"].as_str() == task_id)
        {
            return false;
        }
        match item["type"].as_str() {
            Some("commandExecution") => owned,
            Some("dynamicToolCall") if item["tool"] == "schedule" => {
                // ACP 确认登记但可能省略任务 ID；仅保护到原生定时长度加一次收尾宽限，不把到点当成已触发。
                if !owned
                    && (item_task_id(item).is_some() || !ItemRef::new(item).agy_timer_accepted())
                {
                    return false;
                }
                timer_deadline(item).is_some_and(|end| now <= end)
            }
            Some("collabAgentToolCall") => {
                item["source"] == "antigravity"
                    && item["tool"] == "spawn_agent"
                    && item["displayStatus"] == "active"
                    && ItemRef::new(item)
                        .agy_subagent_native_id()
                        .map_or(ItemRef::new(item).agy_spawn_accepted(), |id| {
                            id != session && super::subagents::valid_segment(id)
                        })
            }
            _ => false,
        }
    })
}

// 来源、信封和发送者都要匹配。命令 stdout、用户引用、仍在执行的提醒，不能冒充原生结束。
fn result<'a>(
    content: &'a str,
    session: &str,
) -> Option<(u64, &'static str, Option<i64>, &'a str)> {
    let mut lines = content.lines();
    if lines.next()? != ENVELOPE || lines.next()? != "" || lines.next()? != "<SYSTEM_MESSAGE>" {
        return None;
    }
    let (time, rest) = lines
        .next()?
        .strip_prefix("[Message] timestamp=")?
        .split_once(" sender=")?;
    chrono::DateTime::parse_from_rfc3339(time).ok()?;
    let (sender, rest) = rest.split_once(" priority=")?;
    let (priority, message) = rest.split_once(" content=Task id \"")?;
    // 原生取消通知使用 LOW；优先级只影响通知时机，不能改变任务的真实终态。
    if !matches!(priority, "MESSAGE_PRIORITY_HIGH" | "MESSAGE_PRIORITY_LOW") {
        return None;
    }
    let step = sender
        .strip_prefix(session)?
        .strip_prefix("/task-")?
        .parse()
        .ok()?;
    let disposition = message.strip_prefix(sender)?;
    let mut first = lines.next()?;
    if lines.next_back()? != "</SYSTEM_MESSAGE>" {
        return None;
    }
    match disposition {
        "\" was canceled with result:" => Some((step, "stopped", None, first)),
        "\" finished with result:" => {
            // 只认原生结果开头（含官方截断预览头与可选 Duration 行），不扫描 stdout 或打开日志 URL 来猜退出码。
            if first.starts_with("The tool's output was truncated due to being too long. You can find the full output in a file at file:///") {
                if lines.next()? != "" || lines.next()? != "Here is a preview with the middle of the output truncated:" {
                    return None;
                }
                first = lines.next()?;
            }
            // agy 2026-12-04 起在退出码前输出 `Duration: <耗时>` 行（常规与截断回执均有）；无该行的旧转录仍保持兼容。
            if let Some(duration) = first.strip_prefix("Duration: ") {
                if !is_native_duration(duration) {
                    return None;
                }
                first = lines.next()?;
            }
            let code: i64 = first
                .strip_prefix("Command exited with code ")?
                .strip_suffix('.')?
                .parse()
                .ok()?;
            Some((
                step,
                if code == 0 { "completed" } else { "failed" },
                Some(code),
                first,
            ))
        }
        _ => None,
    }
}

pub(super) fn parse_task_result_step(content: &str, session: &str) -> Option<u64> {
    result(content, session).map(|(step, _, _, _)| step)
}

impl TaskNotices {
    pub(super) fn project_waits(&self, turns: &mut [Value]) {
        for (task, turn) in self.tasks.iter().zip(&self.task_turns) {
            let Some(turn) = turn.and_then(|t| turns.get_mut(t)) else {
                continue;
            };
            let mut wait = json!({"id":task["backgroundTaskId"]});
            if crate::background_tasks::terminal(&task["backgroundStatus"]).is_some() {
                wait["settled"] = json!(true);
            } else if task["backgroundKind"] == "timer" {
                let Some(until) = timer_deadline(task) else {
                    continue;
                };
                wait["untilMs"] = json!(until);
            }
            let mut turn_mut = TurnMut::new(turn);
            if let Some(arr) = turn_mut.ensure_agy_native_waits_mut() {
                arr.push(wait);
            }
        }
    }

    /// 仅导出已确认为真实后台工作（显式 `IsDaemon: true`、`schedule` 定时器，或模型在任务未结算期间输出无工具回复交回控制权）的任务记录；
    /// 在同一前台工具执行链内超过 `WaitMsBeforeAsync`（0.5s～10s）后同步等完即退出的普通慢命令不混入历史后台任务列表。
    pub(super) fn into_promoted_tasks(self) -> Vec<Value> {
        self.tasks
            .into_iter()
            .zip(self.task_promoted)
            .filter_map(|(task, promoted)| promoted.then_some(task))
            .collect()
    }

    pub(super) fn interrupt(&mut self) {
        self.previous = Previous::Other;
        self.batch = None;
        self.open.clear();
    }

    pub(super) fn observe(
        &mut self,
        session: &str,
        row: &Value,
        turns: &mut [Value],
        children: &super::subagents::SubagentObserver,
    ) {
        let previous = std::mem::take(&mut self.previous);
        let Some(step) = row["step_index"].as_u64() else {
            self.interrupt();
            return;
        };
        let content = row["content"].as_str().unwrap_or("");
        let kind = row["type"].as_str();
        let batch = self.batch.take();
        let content_truncated = super::subagents::entry_content_truncated(row);
        let tool_calls_truncated = row["truncated_fields"]
            .as_array()
            .is_some_and(|f| f.iter().any(|v| v == "tool_calls"));
        if tool_calls_truncated
            || (content_truncated && !matches!(kind, Some("GENERIC" | "PLANNER_RESPONSE")))
        {
            return;
        }
        if kind == Some("PLANNER_RESPONSE")
            && row["source"] == "MODEL"
            && row["status"] == "DONE"
            && row["model"].as_str().is_some_and(|model| !model.is_empty())
        {
            self.observe_planner_response(step, row, content, content_truncated, previous, turns);
        } else if kind == Some("GENERIC")
            && row["source"] == "MODEL"
            && matches!(row["status"].as_str(), Some("RUNNING" | "DONE"))
        {
            self.observe_generic_launch(
                session,
                step,
                row,
                content,
                content_truncated,
                batch,
                turns,
            );
        } else if kind == Some("SYSTEM_MESSAGE")
            && row["source"] == "SYSTEM"
            && row["status"] == "DONE"
        {
            self.observe_system_message(session, step, content, previous, batch, turns, children);
        }
    }

    fn observe_planner_response(
        &mut self,
        step: u64,
        row: &Value,
        content: &str,
        content_truncated: bool,
        previous: Previous,
        turns: &mut [Value],
    ) {
        let calls = row["tool_calls"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if let Previous::Wake { step: wake, notice } = previous
            && wake.checked_add(1) == Some(step)
            && (content_truncated
                || !content.trim().is_empty()
                || !calls.is_empty()
                || row["thinking"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty()))
            && let Some(items) = turns
                .last_mut()
                .and_then(|turn| turn["items"].as_array_mut())
        {
            items.push(notice);
        }
        let yielded_reply = is_planner_yield_without_tools(calls, content, content_truncated);
        if yielded_reply {
            for &(record_idx, _) in self.open.values() {
                if let Some(promoted) = self.task_promoted.get_mut(record_idx) {
                    *promoted = true;
                }
            }
        }
        self.batch = Some(CommandBatch {
            step,
            single_step: (calls.len() == 1).then(|| step.checked_add(1)).flatten(),
            calls: calls
                .iter()
                .enumerate()
                .filter_map(|(index, call)| {
                    Some((
                        format!("agy-local-tool-{step}-{index}"),
                        Launch::from_call(call)?,
                    ))
                })
                .collect(),
        });
        self.previous = if yielded_reply {
            Previous::Answered(step)
        } else {
            Previous::Other
        };
    }

    #[allow(clippy::too_many_arguments)]
    fn observe_generic_launch(
        &mut self,
        session: &str,
        step: u64,
        row: &Value,
        content: &str,
        content_truncated: bool,
        batch: Option<CommandBatch>,
        turns: &mut [Value],
    ) {
        let Some(mut batch) = batch.filter(|batch| batch.step.checked_add(1) == Some(step)) else {
            return;
        };
        batch.step = step;
        self.batch = Some(batch);
        // 16 路并发批次中前序只读大输出工具在紧凑转录中可能标记 content 截断；推进 batch.step 后再跳过本行。
        if content_truncated || row["status"] != "RUNNING" {
            return;
        }
        let id = format!("{session}/task-{step}");
        if launch_id(content) != Some(id.as_str())
            || self.open.contains_key(&step)
            || self.tasks.iter().any(|item| item["backgroundTaskId"] == id)
        {
            return;
        }
        let Some(batch) = self.batch.as_ref() else {
            return;
        };
        let description = extract_launch_description(content);
        // 用户要求并行命令也能记录：静态历史转录无实时 ACP 核验，须保持精确匹配防伪。
        let Some((owner_idx, launch)) = resolve_batch_launch(
            &batch.calls,
            description,
            batch.single_step == Some(step),
            false,
            |(_, cmd)| cmd,
        ) else {
            return;
        };
        let (mut task, initial_promoted) = match &launch {
            Launch::Command { command, is_daemon } => (
                json!({"type":"commandExecution","command":command}),
                *is_daemon,
            ),
            Launch::Timer {
                prompt,
                seconds,
                condition,
            } => (
                json!({"type":"dynamicToolCall","tool":"schedule",
                    "source":"antigravity","backgroundKind":"timer","description":prompt,
                    "arguments":{"Prompt":prompt,"DurationSeconds":seconds,"TimerCondition":condition}}),
                true,
            ),
        };
        task["id"] = json!(format!("agy-native-task-{step}"));
        task["backgroundTaskId"] = json!(id);
        task["backgroundStatus"] = json!("unknown");
        if let Some(time) = row["created_at"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        {
            task["backgroundStartedAtMs"] = json!(time.timestamp_millis());
        }
        let owner = owner_idx.and_then(|call_idx| {
            let expected_item_id = &batch.calls[call_idx].0;
            turns
                .last()
                .and_then(|turn| turn["items"].as_array())
                .and_then(|items| {
                    items.iter().position(|item| {
                        item["type"] == task["type"]
                            && item["id"] == *expected_item_id
                            && item["backgroundTaskId"].is_null()
                    })
                })
                .map(|i| (turns.len() - 1, i))
        });
        if let Some((t, i)) = owner {
            for field in [
                "backgroundTaskId",
                "backgroundStatus",
                "backgroundStartedAtMs",
                "backgroundKind",
                "description",
            ] {
                if let Some(value) = task.get(field) {
                    turns[t]["items"][i][field] = value.clone();
                }
            }
        }
        // 任务身份独立于聊天条目；同文并行调用无法唯一归属时仍可保留原生任务，不改写正文。
        self.open.insert(step, (self.tasks.len(), owner));
        self.task_turns.push(turns.len().checked_sub(1));
        self.task_promoted.push(initial_promoted);
        self.tasks.push(task);
    }

    #[allow(clippy::too_many_arguments)]
    fn observe_system_message(
        &mut self,
        session: &str,
        step: u64,
        content: &str,
        previous: Previous,
        batch: Option<CommandBatch>,
        turns: &mut [Value],
        children: &super::subagents::SubagentObserver,
    ) {
        let Some((at, sender, body)) =
            super::subagents::parse_system_message_envelope(content, false)
        else {
            return;
        };
        if native_stopped_all(&sender, &body) {
            // 仅原生 SYSTEM 的明确“全部停止”解除已有保护；普通用户输入、父轮结束或长时间安静均不能结算任务。
            for (_, (index, owner)) in self.open.drain() {
                let record = &mut self.tasks[index];
                record["backgroundStatus"] = json!("stopped");
                record["status"] = json!("interrupted");
                record["backgroundEndedAtMs"] = json!(at);
                record["backgroundSummary"] = json!(body);
                if let Some((t, i)) = owner {
                    if record["backgroundKind"] != "timer" {
                        turns[t]["items"][i]["status"] = json!("interrupted");
                    }
                    for field in [
                        "backgroundStatus",
                        "backgroundEndedAtMs",
                        "backgroundSummary",
                    ] {
                        turns[t]["items"][i][field] = record[field].clone();
                    }
                }
            }
            return;
        }
        let high = content
            .lines()
            .nth(3)
            .and_then(|s| s.split_once(" priority="))
            .is_some_and(|(_, rest)| rest.starts_with("MESSAGE_PRIORITY_HIGH content="));
        let after_yield =
            matches!(previous, Previous::Answered(n) if n.checked_add(1) == Some(step));
        let wake = |kind: &str, status: &str, summary: &str| {
            // 旧版成功命令事件仍使用数字步骤作为稳定 ID；其他来源使用完整原生身份。
            let key = if kind == "command" {
                sender.rsplit("/task-").next().unwrap_or(&sender)
            } else {
                &sender
            };
            Previous::Wake {
                step,
                notice: json!({
                    "id":format!("agy-task-wake-{key}-{step}"),"type":"backgroundTaskContinuation","source":"antigravity",
                    "kind":kind,"taskId":sender,"status":status,"summary":summary
                }),
            }
        };
        let Some(task) = task_step(&sender, session) else {
            if high && after_yield && !body.trim().is_empty() && children.can_send_wake(&sender) {
                self.previous = wake("agentReply", "received", "");
            }
            return;
        };
        let Some(&(record, owner)) = self.open.get(&task) else {
            return;
        };
        let is_timer = self.tasks[record]["backgroundKind"] == "timer";
        // 原生计时器直接把约定的 Prompt 作为消息投递；仍在运行的提醒与子代理回信不是命令成功。
        let timer_fired = is_timer
            && high
            && self.tasks[record]["arguments"]["Prompt"].as_str() == Some(body.as_str());
        let outcome = if timer_fired {
            Some((task, "completed", None, body.as_str()))
        } else {
            result(content, session).filter(|(_, status, _, _)| !is_timer || *status == "stopped")
        };
        let Some((_, status, code, summary)) = outcome else {
            if !is_timer
                && high
                && after_yield
                && owner.is_some()
                && let Some((seconds, cmd)) = body
                    .strip_prefix("Background command is still running after ")
                    .and_then(|s| s.split_once("s: "))
                && seconds.parse::<u64>().is_ok()
                && self.tasks[record]["command"] == cmd
            {
                // 通知是已发生的事件，不用工具的 running 状态，免得正文分组将父轮重新算成执行中。
                self.previous = wake("progress", "notified", "");
            }
            return;
        };
        // 已核实的后台回执可夹在同批工具结果之间，不会开启新的模型工具批次。
        self.batch = batch
            .filter(|batch| batch.step.checked_add(1) == Some(step))
            .map(|mut batch| {
                batch.step = step;
                batch
            });
        self.open.remove(&task);
        let command = &mut self.tasks[record];
        command["backgroundStatus"] = json!(status);
        command["backgroundEndedAtMs"] = json!(at);
        if status == "stopped" {
            command["backgroundDisposition"] = json!("cancelled");
        }
        command["backgroundSummary"] = json!(summary);
        // 原生输出留在原工具，并保留内部空白与换行。只去掉信封的最后一个换行，不展开截断日志的路径。
        if !is_timer
            && let Some(body) = content
                .strip_suffix("</SYSTEM_MESSAGE>")
                .or_else(|| content.strip_suffix("</SYSTEM_MESSAGE>\n"))
            && let Some(body) = body
                .strip_suffix("\r\n")
                .or_else(|| body.strip_suffix('\n'))
            && let Some((_, output)) = body
                .split_once("\nCommand output:\r\n")
                .or_else(|| body.split_once("\nCommand output:\n"))
        {
            command["aggregatedOutput"] = json!(output);
        }
        command["exitCode"] = json!(code);
        command["status"] = json!(if status == "stopped" {
            "interrupted"
        } else {
            status
        });
        if let Some((t, i)) = owner {
            for field in [
                "backgroundStatus",
                "backgroundEndedAtMs",
                "backgroundDisposition",
                "backgroundSummary",
                "aggregatedOutput",
                "exitCode",
                "status",
            ] {
                if is_timer && matches!(field, "status" | "exitCode") {
                    continue;
                }
                if let Some(value) = command.get(field) {
                    turns[t]["items"][i][field] = value.clone();
                }
            }
        }
        // 已答完且无待执行工具 → 本任务原生成功唤醒消息 → 新模型输出，三步连续才解释这次续跑。
        // 中间夹入用户输入、其他任务或重试时不做归因；同一任务的重复结束回执已从 open 移除。
        if status == "completed" && owner.is_some() && after_yield {
            self.previous = if timer_fired {
                wake("timer", "triggered", summary)
            } else {
                wake("command", "completed", summary)
            };
        }
    }
}

fn is_timer(item: &Value) -> bool {
    item["type"] == "dynamicToolCall" && item["tool"] == "schedule"
}

pub(super) fn may_have_wait_receipts(turn: &Value) -> bool {
    !super::is_inherited_turn(turn)
        && turn["items"].as_array().is_some_and(|items| {
            items.iter().any(|i| {
                i["type"] == "commandExecution" || is_timer(i) || i["type"] == "collabAgentToolCall"
            })
        })
}

fn timer_deadline(item: &Value) -> Option<u64> {
    let at = item["backgroundStartedAtMs"]
        .as_u64()
        .or_else(|| item["completedAtMs"].as_u64())?;
    let seconds = item["arguments"]["DurationSeconds"].as_u64()?;
    (at > 0 && seconds > 0).then(|| {
        at.saturating_add(seconds.saturating_mul(1000))
            .saturating_add(60_000)
    })
}

fn same_timer(a: &Value, b: &Value) -> bool {
    is_timer(a)
        && is_timer(b)
        && ["DurationSeconds", "Prompt", "TimerCondition"]
            .iter()
            .all(|key| a["arguments"][key] == b["arguments"][key])
}

// ACP 的 schedule 完成帧可能省略 rawOutput。只在同一原生输入轮内、两端参数均唯一时绑定任务；
// 同文并行、继承轮次或同一转录轮可能匹配多个受管轮时，只保留独立记录，不改写聊天归属。
fn sync_wait_evidence<T: crate::turn_cache::TurnMut>(saved: &mut [T], parsed: &[Value]) {
    if !saved
        .iter()
        .any(|t| TurnRef::new(t.as_value()).has_agy_native_waits())
        && !parsed.iter().any(|t| {
            TurnRef::new(t).has_agy_native_waits()
                || t["items"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(is_timer))
        })
    {
        return;
    }
    let mut bindings: HashMap<usize, Vec<usize>> = HashMap::new();
    for (t, turn_slot) in saved.iter().enumerate() {
        let turn = turn_slot.as_value();
        if !super::is_inherited_turn(turn)
            && let Some(n) = super::match_saved_turn_by_content(turn, parsed)
        {
            bindings.entry(n).or_default().push(t);
        }
    }
    for (n, targets) in bindings {
        let [t] = targets.as_slice() else { continue };
        if let Some(waits) = TurnRef::new(&parsed[n]).agy_native_waits_array() {
            // 截断、缺行、滞后快照都不是终态。只合并同轮同任务的正面证据，已结算不能重新变为等待。
            let mut known: std::collections::BTreeMap<String, Value> =
                TurnRef::new(saved[*t].as_value())
                    .agy_native_waits_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|w| Some((w["id"].as_str()?.to_owned(), w.clone())))
                    .collect();
            for wait in waits {
                if let Some(id) = wait["id"].as_str()
                    && known.get(id).is_none_or(|w| w["settled"] != true)
                {
                    known.insert(id.to_owned(), wait.clone());
                }
            }
            let next_waits = Value::Array(known.into_values().collect());
            if TurnRef::new(saved[*t].as_value()).agy_native_waits() != Some(&next_waits) {
                TurnMut::new(saved[*t].as_value_mut()).set_agy_native_waits(next_waits);
            }
        }
        let Some(src) = parsed[n]["items"].as_array() else {
            continue;
        };
        let has_native_timers = src
            .iter()
            .any(|i| is_timer(i) && i["backgroundTaskId"].is_string());
        if !has_native_timers {
            continue;
        }
        let Some(dst) = saved[*t].as_value_mut()["items"].as_array_mut() else {
            continue;
        };
        for native in src
            .iter()
            .filter(|i| is_timer(i) && i["backgroundTaskId"].is_string())
        {
            if src.iter().filter(|i| same_timer(i, native)).count() != 1 {
                continue;
            }
            let mut matches = dst.iter_mut().filter(|i| same_timer(i, native));
            let Some(card) = matches.next() else { continue };
            if matches.next().is_some()
                || item_task_id(card).is_some_and(|id| native["backgroundTaskId"] != id)
                || matches!(card["status"].as_str(), Some("failed" | "interrupted"))
            {
                continue;
            }
            card["backgroundTaskId"] = native["backgroundTaskId"].clone();
        }
    }
}

fn owner_id(item: &Value) -> Option<&str> {
    if item["type"] == "collabAgentToolCall" && item["source"] == "antigravity" {
        ItemRef::new(item).agy_subagent_native_id()
    } else {
        item_task_id(item)
    }
}

fn same_reply(a: &Value, b: &Value) -> bool {
    a["type"] == b["type"]
        && match b["type"].as_str() {
            Some("agentMessage") => b["text"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && a["text"] == s),
            Some("commandExecution") => b["command"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && a["command"] == s),
            _ => false,
        }
}

/// 已由 Elves 接续执行的历史不能被本地转录覆盖。只按同一任务的启动回执补回工具终态，
/// 同一轮内有唯一匹配的后续回复时，再将已证实的通知插在回复之前；不复制模型正文或错误。
pub(super) fn merge_managed<T: crate::turn_cache::TurnMut>(
    saved: &mut [T],
    parsed: &[Value],
) -> bool {
    sync_wait_evidence(saved, parsed);
    let mut visible_changed = false;
    let mut owners = HashMap::new();
    for (t, turn_slot) in saved.iter().enumerate() {
        let turn = turn_slot.as_value();
        if super::is_inherited_turn(turn) {
            continue;
        }
        for (i, item) in turn["items"].as_array().into_iter().flatten().enumerate() {
            if let Some(id) = owner_id(item) {
                owners
                    .entry(id.to_owned())
                    .and_modify(|owner| *owner = None)
                    .or_insert(Some((t, i)));
            }
        }
    }
    if owners.is_empty() {
        return false;
    }
    // 先写回工具状态，后插入通知，避免索引随插入移动。
    for item in parsed
        .iter()
        .flat_map(|turn| turn["items"].as_array().into_iter().flatten())
    {
        if item["type"] == "collabAgentToolCall"
            && let Some((t, i)) = owner_id(item)
                .and_then(|id| owners.get(id))
                .copied()
                .flatten()
            && matches!(
                item["displayStatus"].as_str(),
                Some("completed" | "failed" | "interrupted")
            )
            && saved[t].as_value()["items"][i]["displayStatus"] == "active"
        {
            let card = &mut saved[t].as_value_mut()["items"][i];
            card["displayStatus"] = item["displayStatus"].clone();
            card["status"] = item["status"].clone();
            visible_changed = true;
        }
        if item["type"] != "commandExecution" && !is_timer(item) {
            continue;
        }
        let Some((t, i)) = item["backgroundTaskId"]
            .as_str()
            .and_then(|id| owners.get(id))
            .copied()
            .flatten()
        else {
            continue;
        };
        let target_ro = &saved[t].as_value()["items"][i];
        if target_ro["type"] != item["type"]
            || target_ro["command"] != item["command"]
            || (is_timer(item) && !same_timer(target_ro, item))
        {
            continue;
        }
        let target = &mut saved[t].as_value_mut()["items"][i];
        if is_timer(item) {
            for field in [
                "backgroundTaskId",
                "backgroundKind",
                "backgroundStartedAtMs",
                "description",
            ] {
                if let Some(value) = item.get(field)
                    && target.get(field) != Some(value)
                {
                    target[field] = value.clone();
                    visible_changed = true;
                }
            }
            if target["backgroundStatus"].is_null() {
                target["backgroundStatus"] = json!("unknown");
                visible_changed = true;
            }
        }
        if !item["backgroundSummary"].is_string() {
            continue;
        }
        if matches!(target["status"].as_str(), Some("failed" | "interrupted"))
            && target["status"] != item["status"]
        {
            continue;
        }
        if let Some(output) = item["aggregatedOutput"].as_str()
            && target["aggregatedOutput"] != output
            && target["aggregatedOutput"].as_str().is_none_or(|text| {
                text.is_empty() || launch_id(text) == item["backgroundTaskId"].as_str()
            })
        {
            target["aggregatedOutput"] = json!(output);
            visible_changed = true;
        }
        for field in [
            "backgroundTaskId",
            "backgroundStatus",
            "backgroundSummary",
            "backgroundEndedAtMs",
            "backgroundStartedAtMs",
            "backgroundDisposition",
            "status",
            "exitCode",
        ] {
            if is_timer(item) && matches!(field, "status" | "exitCode") {
                continue;
            }
            if let Some(value) = item.get(field)
                && target.get(field) != Some(value)
            {
                target[field] = value.clone();
                visible_changed = true;
            }
        }
    }
    for (native_turn, turn) in parsed.iter().enumerate() {
        let Some(items) = turn["items"].as_array() else {
            continue;
        };
        for (index, event) in items
            .iter()
            .enumerate()
            .filter(|(_, item)| item["type"] == "backgroundTaskContinuation")
        {
            let Some((owner, _)) = event["taskId"]
                .as_str()
                .and_then(|id| owners.get(id))
                .copied()
                .flatten()
            else {
                continue;
            };
            let is_owner = |i: &Value| owner_id(i).is_some_and(|id| event["taskId"] == id);
            if event["kind"] == "command"
                && !saved[owner].as_value()["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|item| is_owner(item) && item["backgroundStatus"] == "completed")
            {
                continue;
            }
            let destination = if items[..index].iter().any(is_owner) {
                owner
            } else {
                // 父轮空闲时可直接发送新消息，之后早先任务也可能唤醒新一轮。必须同时唯一核实
                // 较早的原生任务和承接输出的受管输入轮；绝不把续跑行插回创建任务的旧轮次。
                if !parsed[..native_turn]
                    .iter()
                    .flat_map(|t| t["items"].as_array().into_iter().flatten())
                    .any(is_owner)
                {
                    continue;
                }
                let mut targets = saved
                    .iter()
                    .enumerate()
                    .skip(owner + 1)
                    .filter(|(_, t)| {
                        let tv = t.as_value();
                        !super::is_inherited_turn(tv)
                            && super::match_saved_turn_by_content(tv, parsed) == Some(native_turn)
                    })
                    .map(|(t, _)| t);
                let Some(dest) = targets.next() else { continue };
                if targets.next().is_some() {
                    continue;
                }
                dest
            };
            let insert_at = {
                let Some(target) = saved[destination].as_value()["items"].as_array() else {
                    continue;
                };
                if target.iter().any(|item| item["id"] == event["id"]) {
                    continue;
                }
                let Some(reply) = items[index + 1..]
                    .iter()
                    .find(|item| item["type"] != "reasoning")
                else {
                    continue;
                };
                if items.iter().filter(|i| same_reply(i, reply)).count() != 1 {
                    continue;
                }
                let mut matches = target
                    .iter()
                    .enumerate()
                    .filter(|(_, item)| same_reply(item, reply))
                    .map(|(i, _)| i);
                match (matches.next(), matches.next()) {
                    (Some(at), None)
                        if destination > owner || target[..at].iter().any(is_owner) =>
                    {
                        Some(at)
                    }
                    _ => None,
                }
            };
            if let Some(at) = insert_at
                && let Some(target) = saved[destination].as_value_mut()["items"].as_array_mut()
            {
                target.insert(at, event.clone());
                visible_changed = true;
            }
        }
    }
    visible_changed
}
