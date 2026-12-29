use super::*;
use elves_protocol_types::{ItemRef, TurnMut, TurnRef};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum AgyGoalCommand {
    UnsupportedControl,
    Set(String),
}

pub(super) fn is_unsupported_goal_control_word(arg: &str) -> bool {
    matches!(
        arg.trim().to_ascii_lowercase().as_str(),
        "" | "clear" | "pause" | "resume" | "edit"
    )
}

pub(super) fn strip_leading_goal_command(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let head = trimmed.get(..5)?;
    if !head.eq_ignore_ascii_case("/goal") {
        return None;
    }
    let rest = &trimmed[5..];
    if !rest.is_empty() && !rest.chars().next().is_some_and(char::is_whitespace) {
        return None;
    }
    Some(rest.trim())
}

/// 识别用户直接输入到 Antigravity 的 `/goal ...` 命令。
/// 携带图片/文件附件时同样校验 `queue_input::prompt`（用户原始输入），避免 `images` 不改写文本块导致 `/goal clear` 穿透执行。
/// 仅匹配 `/goal` 及紧随的空白或结尾，不误伤 `/goals`、`/goal-helper` 等自定义技能。
pub(super) fn parse_antigravity_goal_prompt(payload: &Value) -> Option<AgyGoalCommand> {
    let raw = crate::queue_input::prompt(payload).as_str()?;
    let arg = strip_leading_goal_command(raw)?;
    if is_unsupported_goal_control_word(arg) {
        Some(AgyGoalCommand::UnsupportedControl)
    } else {
        Some(AgyGoalCommand::Set(arg.to_owned()))
    }
}

/// 供定时消息创建前置校验 Antigravity 消息载荷：无论是否附带图片/文件均拦截非法 `/goal` 控制子命令。
pub(crate) fn validate_goal_control_payload(payload: &Value) -> Result<(), ApiError> {
    if matches!(
        parse_antigravity_goal_prompt(payload),
        Some(AgyGoalCommand::UnsupportedControl)
    ) {
        return Err(ApiError::new(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
    }
    Ok(())
}

/// 供定时消息创建/更新前置校验 Antigravity 临时侧边载荷：禁止临时侧边借定时消息绕过目标模式禁用边界。
pub(crate) fn validate_ephemeral_side_goal_payload(payload: &Value) -> Result<(), ApiError> {
    if matches!(
        parse_antigravity_goal_prompt(payload),
        Some(AgyGoalCommand::Set(_))
    ) {
        return Err(ApiError::new(409, "临时侧边会话不支持目标模式"));
    }
    Ok(())
}

/// 判断排队载荷的实际投递文本是否与待核对正文 `expected` 同文（用于避免与在途/未知队列项串认）：
/// 无论实例是否支持原生 `/goal`，原串相等直接命中；若队列项为带前导空白的 `/goal <目标>`，
/// 同时比对去除前导空白后的规范化串；若队列项附带 `files`（入队时已将原始文本保存在 `inputPrompt`
/// 并把路径拼进 `prompt`），同步比对 `inputPrompt` 及剥离回退路径后的纯净正文，覆盖直传多模态与混合回退场景。
pub(super) fn queue_payload_matches_expected_prompt(payload: &Value, expected: &str) -> bool {
    let stripped_boundary = sides::strip_side_boundary_prefix(expected);
    let normalized_expected = stripped_boundary.unwrap_or(expected);
    let has_files = payload["files"]
        .as_array()
        .is_some_and(|files| !files.is_empty());
    let clean_prompt = crate::queue_input::prompt(payload).as_str().unwrap_or("");
    // AGY 侧边首条纯媒体（图片或音频/视频/PDF 附件）仅携带边界文本块（剥离后为空串）：
    // 使用 `queue_input::prompt`（而非已拼路径块的 `payload["prompt"]`）判定用户正文是否为空，
    // 防止带文件的入队消息被 `PATH_BLOCK_PREFIX` 误判为非空正文而跳过冲突保护。
    if stripped_boundary == Some("") {
        let prompt_empty = clean_prompt.trim().is_empty();
        let has_images = payload["images"]
            .as_array()
            .is_some_and(|images| !images.is_empty());
        if prompt_empty && (has_images || has_files) {
            return true;
        }
    }
    let is_goal = matches!(
        parse_antigravity_goal_prompt(payload),
        Some(AgyGoalCommand::Set(_))
    );
    let expected_clean = crate::input_files::bridged_paths(normalized_expected)
        .map(|(text, _)| text)
        .unwrap_or(normalized_expected);
    let matches_candidate = |candidate: &str, allow_clean_expected: bool| -> bool {
        if candidate == expected || candidate == normalized_expected {
            return true;
        }
        if allow_clean_expected && !expected_clean.is_empty() && candidate == expected_clean {
            return true;
        }
        if is_goal {
            let trimmed = candidate.trim_start();
            if trimmed == expected
                || trimmed == normalized_expected
                || (allow_clean_expected && !expected_clean.is_empty() && trimmed == expected_clean)
            {
                return true;
            }
        }
        false
    };
    if let Some(raw) = payload["prompt"].as_str()
        && matches_candidate(raw, false)
    {
        return true;
    }
    if has_files {
        if !clean_prompt.is_empty() && matches_candidate(clean_prompt, true) {
            return true;
        }
        // 非侧边会话的空正文纯附件队列（部分直传 + 部分回退）：
        // 若待核对正文剥离回退路径后同样为空，保守判定存在并发冲突，退回原 ACP 确认避免串认。
        if clean_prompt.trim().is_empty() && expected_clean.trim().is_empty() {
            return true;
        }
    }
    false
}

/// 手打带前导空白的 `  /goal <目标>` 在确认按原生目标派发时，仅剥离 prompt 前导空白（保留正文及后续附件路径），
/// 避免 `agy acp` 因行首空格未识别斜杠命令而与宿主只读目标条状态割裂。
pub(super) fn normalize_leading_goal_prompt_payload(payload: &Value) -> Value {
    let mut normalized = payload.clone();
    if let Some(prompt) = normalized["prompt"].as_str() {
        let trimmed_start = prompt.trim_start();
        if trimmed_start.len() != prompt.len() {
            normalized["prompt"] = json!(trimmed_start);
        }
    }
    normalized
}

/// 从 `setGoal` / `create(goalMode: true)` 载荷提取 `(目标展示文本, 原生透传 prompt)`，
/// 无论是否携带图片/文件附件，均拦截空目标与不支持的控制子命令（clear/pause/resume/edit）。
pub(super) fn extract_antigravity_goal_input(payload: &Value) -> anyhow::Result<(String, String)> {
    let raw_input = crate::queue_input::prompt(payload)
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| payload["objective"].as_str())
        .unwrap_or("")
        .trim();
    let objective = strip_leading_goal_command(raw_input).unwrap_or(raw_input);
    if objective.is_empty() {
        return Err(error(400, "Antigravity 原生目标需要填写目标描述"));
    }
    if is_unsupported_goal_control_word(objective) {
        return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
    }
    let raw_dispatch = payload["prompt"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(raw_input)
        .trim();
    let dispatch_body = strip_leading_goal_command(raw_dispatch).unwrap_or(raw_dispatch);
    let dispatch_prompt = if dispatch_body.is_empty() {
        format_native_goal_prompt(objective)
    } else {
        format_native_goal_prompt(dispatch_body)
    };
    Ok((objective.to_owned(), dispatch_prompt))
}

/// 组装发往 `agy acp` 的原生 `/goal` 命令文本，保持用户输入原貌。
pub(super) fn format_native_goal_prompt(objective: &str) -> String {
    format!("/goal {}", objective.trim())
}

/// 构造 Antigravity 单轮运行态只读目标视图：
/// 用户要求（2026-12-09）：AGY 原生 ACP 不汇报目标耗时，由 Elves 自身按启动时刻计时并展示动态累计耗时；
/// createdAt/updatedAt 统一为 Unix 秒与 Codex/Claude 口径对齐，同时附带毫秒级 startedAtMs 消除整秒取整跳秒偏差，
/// 仍不编造 iterations / tokenBudget。
pub(super) fn build_antigravity_turn_goal(objective: &str, now_ms: u64) -> Value {
    let now_secs = now_ms / 1000;
    json!({
        "objective": objective,
        "status": "active",
        "createdAt": now_secs,
        "updatedAt": now_secs,
        "startedAtMs": now_ms,
        "timeUsedSeconds": 0,
        "source": "antigravity",
    })
}

/// 规范化返回给前端的 Antigravity 活跃目标对象，兼容旧存档中缺失 `timeUsedSeconds` 或毫秒级 `createdAt/updatedAt` 的情况，
/// 确保升级前后运行中的 AGY 目标条均能正常启动动态计时。
pub(super) fn normalize_active_antigravity_goal(goal: &Value) -> Value {
    let mut normalized = goal.clone();
    let Some(obj) = normalized.as_object_mut() else {
        return normalized;
    };
    let normalize_ts = |raw: u64| -> (u64, Option<u64>) {
        if raw >= 100_000_000_000 {
            (raw / 1000, Some(raw))
        } else {
            (raw, None)
        }
    };
    let mut inferred_started_ms = obj
        .get("startedAtMs")
        .and_then(Value::as_u64)
        .filter(|&v| v > 0);
    for key in ["createdAt", "updatedAt"] {
        if let Some(raw) = obj.get(key).and_then(Value::as_u64).filter(|&v| v > 0) {
            let (secs, ms) = normalize_ts(raw);
            obj.insert(key.to_owned(), json!(secs));
            if inferred_started_ms.is_none() {
                inferred_started_ms = ms;
            }
        }
    }
    if let Some(ms) = inferred_started_ms {
        obj.insert("startedAtMs".to_owned(), json!(ms));
    }
    if obj.get("timeUsedSeconds").and_then(Value::as_f64).is_none() {
        obj.insert("timeUsedSeconds".to_owned(), json!(0));
    }
    if obj.get("source").and_then(Value::as_str).is_none() {
        obj.insert("source".to_owned(), json!("antigravity"));
    }
    normalized
}

fn advance_fence_state(
    open_fence: Option<(char, usize)>,
    trimmed_line: &str,
) -> Option<(char, usize)> {
    let first = trimmed_line.chars().next()?;
    if first != '`' && first != '~' {
        return open_fence;
    }
    let count = trimmed_line.chars().take_while(|&c| c == first).count();
    if count < 3 {
        return open_fence;
    }
    let info = &trimmed_line[count..];
    match open_fence {
        None => {
            if first == '`' && info.contains('`') {
                None
            } else {
                Some((first, count))
            }
        }
        Some((marker, len)) => {
            if marker == first && count >= len && info.trim().is_empty() {
                None
            } else {
                open_fence
            }
        }
    }
}

fn is_escaped_at(bytes: &[u8], index: usize) -> bool {
    let mut slashes = 0usize;
    let mut i = index;
    while i > 0 && bytes[i - 1] == b'\\' {
        slashes += 1;
        i -= 1;
    }
    slashes % 2 == 1
}

fn match_goal_sentinel_at(rest: &str) -> Option<(usize, &'static str)> {
    let inner = rest.strip_prefix("<!--")?;
    let end = inner.find("-->")?;
    let body = inner[..end].trim();
    let outcome = match body {
        "GOAL_COMPLETE" => "completed",
        "GOAL_CANCELLED" => "cancelled",
        _ => return None,
    };
    Some((4 + end + 3, outcome))
}

/// 剥离 Antigravity 原生 `/goal` 在非代码块正文中输出的 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 哨兵标记，
/// 返回清理后的正文及命中的目标终态（`completed` / `cancelled`）；代码块与行内代码中的示例文本原样保留。
pub(super) fn strip_goal_sentinel_markers(markdown: &str) -> (String, Option<&'static str>) {
    if markdown.is_empty() || !markdown.contains("<!--") {
        return (markdown.to_owned(), None);
    }
    let mut open_fence: Option<(char, usize)> = None;
    let mut inline_len: Option<usize> = None;
    let mut out_lines: Vec<String> = Vec::new();
    let mut matched_outcome: Option<&'static str> = None;

    for raw_line in markdown.split('\n') {
        let was_fenced = open_fence.is_some();
        open_fence = advance_fence_state(open_fence, raw_line.trim_start());
        if (!was_fenced && open_fence.is_some())
            || (open_fence.is_none() && raw_line.trim().is_empty())
        {
            inline_len = None;
        }
        if was_fenced || open_fence.is_some() {
            out_lines.push(raw_line.to_owned());
            continue;
        }
        let bytes = raw_line.as_bytes();
        let mut cleaned = String::with_capacity(raw_line.len());
        let mut cursor = 0usize;
        let mut i = 0usize;
        let mut removed_any = false;
        while i < bytes.len() {
            if bytes[i] == b'`' {
                if inline_len.is_none() && is_escaped_at(bytes, i) {
                    i += 1;
                    continue;
                }
                let mut end = i + 1;
                while end < bytes.len() && bytes[end] == b'`' {
                    end += 1;
                }
                let tick_len = end - i;
                inline_len = match inline_len {
                    Some(open) if open == tick_len => None,
                    Some(open) => Some(open),
                    None => Some(tick_len),
                };
                i = end;
                continue;
            }
            if inline_len.is_none()
                && bytes[i] == b'<'
                && i + 3 < bytes.len()
                && &bytes[i..i + 4] == b"<!--"
            {
                if let Some((len, outcome)) = match_goal_sentinel_at(&raw_line[i..]) {
                    cleaned.push_str(&raw_line[cursor..i]);
                    i += len;
                    cursor = i;
                    removed_any = true;
                    matched_outcome = Some(outcome);
                    continue;
                }
            }
            // 安全步进到下一个 UTF-8 字符边界。
            let ch_len = raw_line[i..].chars().next().map_or(1, char::len_utf8);
            i += ch_len;
        }
        cleaned.push_str(&raw_line[cursor..]);
        if removed_any && cleaned.trim().is_empty() {
            continue;
        }
        if removed_any {
            out_lines.push(cleaned.trim_end().to_owned());
        } else {
            out_lines.push(cleaned);
        }
    }
    if matched_outcome.is_none() {
        return (markdown.to_owned(), None);
    }
    let result = out_lines.join("\n").trim_end_matches('\n').to_owned();
    (result, matched_outcome)
}

pub(super) fn extract_goal_objective_from_turn(turn: &Value) -> Option<String> {
    let items = turn["items"].as_array()?;
    for item in items {
        if item["type"] != "userMessage" {
            continue;
        }
        let raw = item["displayText"].as_str().or_else(|| {
            item["content"].as_array().and_then(|arr| {
                arr.iter()
                    .find(|c| c["type"] == "text")
                    .and_then(|c| c["text"].as_str())
            })
        });
        let Some(text) = raw else {
            continue;
        };
        if let Some(objective) = strip_leading_goal_command(text).filter(|s| !s.is_empty()) {
            return Some(objective.to_owned());
        }
    }
    None
}

pub(super) fn build_goal_completed_item(
    id: String,
    outcome: &str,
    objective: Option<&str>,
    completed_at_ms: Option<u64>,
    duration_ms: Option<u64>,
    duration_source: &str,
) -> Value {
    let valid_duration = duration_ms.filter(|&v| v > 0);
    crate::service_history::build_goal_completed_item(crate::service_history::GoalCompletedSpec {
        id,
        backend: "antigravity",
        outcome,
        objective,
        reason: None,
        completed_at_ms,
        duration_ms: valid_duration,
        duration_source: valid_duration
            .and_then(|_| (!duration_source.is_empty()).then_some(duration_source)),
        tokens_used: None,
        iterations: None,
        goal_created_at: None,
    })
}

/// 轮次目标完成投影结果：返回被剥离哨兵后修改的助手消息、因纯哨兵变空而被移除的清理快照（`text: ""`，供实时前端同步清掉流式残留幽灵气泡）及新生成的 `goalCompleted` 事件项。
#[derive(Default)]
pub(super) struct GoalCompletionProjection {
    pub(super) updated_items: Vec<Value>,
    pub(super) removed_items: Vec<Value>,
    pub(super) goal_item: Option<Value>,
}

/// 在 Antigravity 轮次收尾或历史展示投影时统一剥离正文中的 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->`，
/// 移除因剥离哨兵而变为空白的 `agentMessage`（与 `transcript_parser` 保持一致，避免抢占末条回复时间戳或主回复位置），
/// 并附加单条 `goalCompleted` 事件项（由 Elves 自身按本轮起止时间计算累计耗时）。
pub(super) fn project_turn_goal_completion(
    turn: &mut Value,
    objective_hint: Option<&str>,
    completed_at_override_ms: Option<u64>,
    duration_source: &str,
) -> GoalCompletionProjection {
    let mut projection = GoalCompletionProjection::default();
    let already_has_goal_event = turn["items"]
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item["type"] == "goalCompleted"));
    let mut matched_outcome: Option<&'static str> = None;
    let mut matched_msg_at_ms: Option<u64> = None;
    let mut empty_indices: Vec<usize> = Vec::new();
    if let Some(items) = turn["items"].as_array_mut() {
        for (idx, item) in items.iter_mut().enumerate() {
            if item["type"] != "agentMessage" {
                continue;
            }
            let Some(text) = item["text"].as_str() else {
                continue;
            };
            let (cleaned, outcome) = strip_goal_sentinel_markers(text);
            if let Some(hit) = outcome {
                let msg_ts = item["completedAtMs"]
                    .as_u64()
                    .or_else(|| item["sentAtMs"].as_u64())
                    .filter(|&v| v > 0);
                matched_msg_at_ms = match (matched_msg_at_ms, msg_ts) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                };
                if cleaned.trim().is_empty() {
                    let mut cleared = item.clone();
                    cleared["text"] = json!("");
                    projection.removed_items.push(cleared);
                    empty_indices.push(idx);
                } else {
                    item["text"] = json!(cleaned);
                    projection.updated_items.push(item.clone());
                }
                matched_outcome = Some(hit);
            }
        }
        for idx in empty_indices.into_iter().rev() {
            items.remove(idx);
        }
    }
    let Some(outcome) = matched_outcome else {
        return projection;
    };
    if already_has_goal_event {
        return projection;
    }
    let turn_id = turn["id"].as_str().unwrap_or("turn").to_owned();
    let started_at_ms = turn["turnStartedAtMs"]
        .as_u64()
        .or_else(|| turn["startedAt"].as_u64())
        .or_else(|| turn["createdAt"].as_u64())
        .filter(|&v| v > 0);
    let turn_completed_ms = turn["turnCompletedAtMs"]
        .as_u64()
        .filter(|&v| v > 0)
        .or_else(|| turn["completedAt"].as_u64().filter(|&v| v > 0));
    let completed_at_ms = completed_at_override_ms.filter(|&v| v > 0).or_else(|| {
        // 被动唤醒续跑产出更晚消息时，取轮次记录与消息时刻的较晚值，避免被首波收尾时间截断。
        match (turn_completed_ms, matched_msg_at_ms) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        }
    });
    let duration_ms = started_at_ms
        .zip(completed_at_ms)
        .map(|(start, end)| end.saturating_sub(start))
        .filter(|&ms| ms > 0);
    let objective = objective_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| extract_goal_objective_from_turn(turn));
    let event = build_goal_completed_item(
        format!("agy-goal-{turn_id}"),
        outcome,
        objective.as_deref(),
        completed_at_ms,
        duration_ms,
        duration_source,
    );
    projection.goal_item = Some(event.clone());
    if let Some(items) = turn["items"].as_array_mut() {
        items.push(event);
    }
    projection
}

/// 统一投影 Antigravity 会话可用权限模式：去除计划模式，保留原生三档并固定附带无限制模式（bypassPermissions），
/// 确保历史已存档的旧会话也能立即显示新菜单项。
pub(super) fn exposed_permission_modes(raw: &[String]) -> Vec<String> {
    let mut modes: Vec<String> = raw
        .iter()
        .filter(|m| matches!(m.as_str(), "default" | "accept-edits" | "auto"))
        .cloned()
        .collect();
    if modes.is_empty() {
        modes = vec!["default".into(), "accept-edits".into(), "auto".into()];
    }
    if !modes.iter().any(|m| m == "bypassPermissions") {
        modes.push("bypassPermissions".into());
    }
    modes
}

#[derive(Default)]
pub(super) struct SyncLocalTurnsOutcome {
    pub(super) tail_changed: bool,
    pub(super) task_view_changed: bool,
    pub(super) latest_external_at_ms: u64,
    /// 本次同步确认并移除了被原生 `/rewind` 回退的已保存轮次。
    pub(super) reverted: bool,
}

/// 判定轮次是否为 Elves 托管的常规 Antigravity 对话轮次（`agy-turn-` 前缀，不含手动压缩轮与本地导入轮）。
pub(super) fn is_agy_conversation_turn(turn: &Value) -> bool {
    turn["id"]
        .as_str()
        .is_some_and(|id| id.starts_with("agy-turn-"))
}

pub(super) fn is_managed_turn(turn: &Value) -> bool {
    turn["id"]
        .as_str()
        .is_some_and(|id| id.starts_with("agy-turn-") || id.starts_with("agy-compact-turn-"))
}

pub(super) fn is_local_turn(turn: &Value) -> bool {
    turn["id"]
        .as_str()
        .is_some_and(|id| id.starts_with("agy-local-"))
}

/// 判定轮次中是否仍残留进行中的非子智能体条目（用于启动/懒加载中断恢复与会话库对账）。
pub(super) fn has_lingering_passive_items(turn: &Value) -> bool {
    turn.get("items")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items
                .iter()
                .any(|it| it["status"] == "inProgress" && it["type"] != "collabAgentToolCall")
        })
}

/// 判定条目是否为 Antigravity `ask_question` 动态工具调用项。
pub(super) fn is_agy_ask_question_item(item: &Value) -> bool {
    item["type"] == "dynamicToolCall"
        && item["source"] == "antigravity"
        && item["tool"] == "ask_question"
}

/// 判定条目是否已附带数组形态的 `questionAnswers`。
pub(super) fn has_question_answers_array(item: &Value) -> bool {
    item.get("questionAnswers").is_some_and(Value::is_array)
}

/// 从轮次序列中查找首个有效 `turnStartedAtMs > 0` 并整秒截断为毫秒时间戳（跳过缺时间戳轮次）。
pub(super) fn first_valid_turn_started_sec<'a, T: std::borrow::Borrow<Value> + 'a>(
    turns: impl IntoIterator<Item = &'a T>,
) -> Option<u64> {
    turns
        .into_iter()
        .find_map(|t| t.borrow()["turnStartedAtMs"].as_u64().filter(|&ms| ms > 0))
        .map(|ms| ms / 1000 * 1000)
}

pub(super) fn is_inherited_turn(turn: &Value) -> bool {
    TurnRef::new(turn).agy_inherited_history()
}

/// 为“分支到新聊天”准备继承历史轮次：标记 `_agyInheritedHistory: true` 并清理运行期瞬态键，
/// 防止后续新会话独立 `transcript.jsonl` 覆写继承历史，或将继承末轮误判为可 `/rewind` 目标。
pub(super) fn prepare_inherited_turns<T: std::borrow::Borrow<Value>>(
    source_turns: &[T],
) -> Vec<Value> {
    source_turns
        .iter()
        .map(|turn| {
            let mut copy = turn.borrow().clone();
            {
                let mut tm = TurnMut::new(&mut copy);
                tm.set_agy_inherited_history(true);
                tm.clear_stop_requested();
                tm.clear_pending_user_item();
                tm.clear_pending_prompts();
                tm.take_session_missing();
                tm.clear_side_boundary_injected();
                tm.clear_side_boundary_steering_id();
            }
            if let Some(items) = copy["items"].as_array_mut() {
                for item in items.iter_mut() {
                    if let Some(obj) = item.as_object_mut() {
                        obj.remove("pendingSteering");
                    }
                }
            }
            copy
        })
        .collect()
}

pub(super) fn is_manual_compact_turn(turn: &Value) -> bool {
    turn["id"].as_str().is_some_and(|id| {
        id.starts_with("agy-compact-turn-") || id.starts_with("agy-local-compact-turn-")
    }) || turn["items"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|i| i["type"] == "contextCompaction" && i["source"] == "manual")
    })
}

pub(super) fn turn_start_ms(turn: &Value) -> u64 {
    turn["turnStartedAtMs"]
        .as_u64()
        .or_else(|| turn["startedAt"].as_u64())
        .or_else(|| turn["createdAt"].as_u64())
        .unwrap_or(0)
}

pub(super) fn turn_end_ms(turn: &Value) -> u64 {
    turn["turnCompletedAtMs"]
        .as_u64()
        .or_else(|| turn["completedAt"].as_u64())
        .unwrap_or(0)
}

/// 仅提取轮次自身的真实时间水线（不含服务重启收尾时写入的 `item["completedAtMs"]`），
/// 避免服务重启后时间晚于命令行续聊时间而误滤掉外部新轮次。
pub(super) fn prefix_turn_watermark_ms(turn: &Value) -> u64 {
    let mut best = turn_start_ms(turn).max(turn_end_ms(turn));
    for item in turn["items"].as_array().into_iter().flatten() {
        if item["type"] == "userMessage"
            && let Some(ts) = item["sentAtMs"].as_u64()
        {
            best = best.max(ts);
        }
        if item["type"] == "contextCompaction"
            && let Some(ts) = item["recordedAtMs"].as_u64()
        {
            best = best.max(ts);
        }
    }
    best
}

pub(super) fn external_turn_latest_ms(turn: &Value) -> u64 {
    let mut best = turn_start_ms(turn).max(turn_end_ms(turn));
    for item in turn["items"].as_array().into_iter().flatten() {
        for key in ["recordedAtMs", "backgroundEndedAtMs"] {
            if let Some(ts) = item[key].as_u64() {
                best = best.max(ts);
            }
        }
    }
    best
}

pub(super) fn latest_external_turns_ms(turns: &[Value]) -> u64 {
    turns.iter().map(external_turn_latest_ms).max().unwrap_or(0)
}

#[cfg(test)]
pub(super) fn user_message_text(item: &Value) -> String {
    item["content"]
        .as_array()
        .map(|parts| elves_core::join_json_text_parts(parts).trim().to_owned())
        .unwrap_or_default()
}

#[cfg(test)]
pub(super) fn parsed_turn_user_text(turn: &Value) -> Option<String> {
    turn["items"]
        .as_array()?
        .iter()
        .find(|i| i["type"] == "userMessage")
        .map(user_message_text)
        .filter(|s| !s.is_empty())
}

pub(super) fn parsed_turn_step_index(turn: &Value) -> Option<u64> {
    let id = turn["id"].as_str()?;
    id.strip_prefix("agy-local-turn-")
        .or_else(|| id.strip_prefix("agy-local-compact-turn-"))
        .and_then(|s| s.parse::<u64>().ok())
}

/// 在本地转录投影结果中定位受保护前缀某轮次对应的最后落盘位置：
/// - 本地轮次直接按稳定 `id` 精确匹配；
/// - 手动压缩轮次按起止时间窗口匹配 `agy-local-compact-turn-*`；
/// - 托管普通轮次按倒序遍历所有 `userMessage`（覆盖首条及同轮引导消息），以归一化文本 + 时间窗口锚定，
///   未命中时再回退至已验证的 `_acpUsage.lastStepIndex`。
pub(super) fn match_saved_turn_in_parsed(saved: &Value, parsed_turns: &[Value]) -> Option<usize> {
    match_saved_turn(saved, parsed_turns, true)
}

/// 只按内容证据（外部轮次的 id + 文本 + 起始时间；托管轮次的文本 + 时间窗口）匹配，不使用
/// `_acpUsage.lastStepIndex` 的步骤号兜底，供回退判定使用：兜底匹配过宽，会让任何较早的生效轮次都被当作命中。
pub(super) fn match_saved_turn_by_content(saved: &Value, parsed_turns: &[Value]) -> Option<usize> {
    match_saved_turn(saved, parsed_turns, false)
}

pub(super) fn match_saved_turn(
    saved: &Value,
    parsed_turns: &[Value],
    allow_step_fallback: bool,
) -> Option<usize> {
    if is_local_turn(saved) {
        if !allow_step_fallback {
            // 外部轮次的 id 按步骤号生成，回退后同一步骤号会被新输入复用，必须连复合输入身份（含纯媒体）与起始时间一并核对。
            let fp = local_store::parsed_turn_input_fingerprint(saved);
            let start = turn_start_ms(saved);
            return parsed_turns.iter().rposition(|pt| {
                pt["id"] == saved["id"]
                    && local_store::parsed_turn_input_fingerprint(pt) == fp
                    && turn_start_ms(pt) == start
            });
        }
        return parsed_turns.iter().rposition(|pt| pt["id"] == saved["id"]);
    }
    if is_manual_compact_turn(saved) {
        let start = turn_start_ms(saved);
        let end = turn_end_ms(saved).max(prefix_turn_watermark_ms(saved));
        if start == 0 && end == 0 {
            return None;
        }
        let base_start = if start > 0 { start } else { end };
        // 原生 created_at 为秒级精度（向下取整到整秒），下界对齐整秒并各留 1~2 秒容差。
        let win_start = (base_start / 1000 * 1000).saturating_sub(1_000);
        let win_end = end.max(base_start).saturating_add(2_000);
        return parsed_turns.iter().rposition(|pt| {
            is_manual_compact_turn(pt) && {
                let ts = turn_start_ms(pt);
                ts > 0 && ts >= win_start && ts <= win_end
            }
        });
    }
    let turn_start = turn_start_ms(saved);
    let turn_end = turn_end_ms(saved);
    if let Some(items) = saved["items"].as_array() {
        for item in items.iter().rev().filter(|i| i["type"] == "userMessage") {
            let candidates = local_store::candidate_identities_for_user_item(item);
            if candidates.is_empty() {
                continue;
            }
            let sent = item["sentAtMs"]
                .as_u64()
                .filter(|&v| v > 0)
                .unwrap_or(turn_start);
            let base_start = match (sent > 0, turn_start > 0) {
                (true, true) => sent.min(turn_start),
                (true, false) => sent,
                (false, true) => turn_start,
                (false, false) => 0,
            };
            if base_start == 0 && turn_end == 0 {
                continue;
            }
            let anchor_start = if base_start > 0 { base_start } else { turn_end };
            // 引导消息的 `sentAtMs` 为入队时间，实际落盘可在整个轮次结束前；
            // 普通已结束轮次的上界贴近 `turn_end + 1s`，防止误吞紧随其后的外部同文输入。
            let win_start = (anchor_start / 1000 * 1000).saturating_sub(1_000);
            let win_end = if turn_end > 0 {
                turn_end.max(sent).saturating_add(1_000)
            } else {
                sent.max(anchor_start).saturating_add(30_000)
            };
            if let Some(idx) = parsed_turns.iter().rposition(|pt| {
                local_store::parsed_turn_input_fingerprint(pt)
                    .is_some_and(|fp| candidates.iter().any(|c| c.fingerprint == fp))
                    && {
                        let ts = turn_start_ms(pt);
                        ts > 0 && ts >= win_start && ts <= win_end
                    }
            }) {
                return Some(idx);
            }
        }
    }
    if allow_step_fallback && let Some(last_step) = TurnRef::new(saved).acp_usage_last_step_index()
    {
        return parsed_turns
            .iter()
            .rposition(|pt| parsed_turn_step_index(pt).is_some_and(|step| step <= last_step));
    }
    None
}

/// 定位 `parsed_turns` 中严格晚于受保护前缀（`prefix`）的外部新增轮次起点：
/// - 跳过 `_agyInheritedHistory`（编辑历史前的旧原生会话轮次，不属于当前转录文件）；
/// - 优先从当前会话的最后一轮倒序寻找内容/步骤锚点；
/// - 若最后一轮自身未落盘（如 429 拒绝或纯图片输入），必须结合前缀时间水线过滤，
///   仅接纳严格晚于水线的轮次，防止重复追加历史或误追合成测试数据。
pub(super) fn find_external_tail_start<T: std::borrow::Borrow<Value>>(
    prefix: &[T],
    parsed_turns: &[Value],
) -> Option<usize> {
    if parsed_turns.is_empty() {
        return None;
    }
    let current: Vec<&Value> = prefix
        .iter()
        .map(std::borrow::Borrow::borrow)
        .filter(|turn| !is_inherited_turn(turn))
        .collect();
    if current.is_empty() {
        return Some(0);
    }
    let watermark_ms = current
        .iter()
        .map(|turn| prefix_turn_watermark_ms(turn))
        .max()
        .unwrap_or(0);
    for (rev_offset, saved) in current.iter().rev().enumerate() {
        let Some(matched_idx) = match_saved_turn_in_parsed(saved, parsed_turns) else {
            continue;
        };
        let mut start = matched_idx + 1;
        if rev_offset == 0 {
            if let Some(last_step) = TurnRef::new(saved).acp_usage_last_step_index() {
                while start < parsed_turns.len()
                    && parsed_turn_step_index(&parsed_turns[start])
                        .is_some_and(|step| step <= last_step)
                {
                    start += 1;
                }
            }
            return Some(start);
        }
        if watermark_ms == 0 {
            return None;
        }
        while start < parsed_turns.len() {
            let ts = turn_start_ms(&parsed_turns[start]);
            if ts > watermark_ms {
                break;
            }
            start += 1;
        }
        return Some(start);
    }
    if watermark_ms == 0 {
        return None;
    }
    parsed_turns
        .iter()
        .position(|pt| turn_start_ms(pt) > watermark_ms)
}

/// 按原生输入的文本和时间归属匹配统计，不以数组长度或“最后一轮”猜测所属轮次。
pub(super) fn match_usage_turns<T: std::borrow::Borrow<Value>>(
    saved_turns: &[T],
    parsed_turns: &[Value],
    include_empty_native: bool,
) -> BTreeMap<usize, Vec<usize>> {
    let mut inputs: HashMap<String, Vec<(u64, usize, usize)>> = HashMap::new();
    let mut slot_used: Vec<bool> = Vec::new();
    for (index, turn_item) in saved_turns.iter().enumerate() {
        let turn = turn_item.borrow();
        if is_inherited_turn(turn) {
            continue;
        }
        for item in turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| i["type"] == "userMessage")
        {
            let at = item["sentAtMs"]
                .as_u64()
                .or_else(|| turn["turnStartedAtMs"].as_u64())
                .or_else(|| turn["createdAt"].as_u64())
                .unwrap_or(0);
            if at == 0 {
                continue;
            }
            let identities = local_store::candidate_identities_for_user_item(item);
            if identities.is_empty() {
                continue;
            }
            let slot_id = slot_used.len();
            slot_used.push(false);
            let at_sec = at / 1000 * 1000;
            // 原生 created_at 精度为秒；同秒相同指纹若对应多个轮次则保持未知，不串用。
            // 同一消息的主身份与剥离回退文件路径后的纯净身份共享同一 slot_id，命中任一即同步标占。
            for id in identities {
                inputs
                    .entry(id.fingerprint)
                    .or_default()
                    .push((at_sec, index, slot_id));
            }
        }
    }
    // 为每个托管用户消息槽位记录占用标记，实现保序分配：
    // 1) 优先未占用正向槽（*start <= at 且延迟 <= 2 分钟、不越过下一有效轮）；
    // 2) 否则优先未占用负向槽（at < *start 且 <= 10 秒 WSL 滞后、不早于前序有效轮、不越过下一有效轮）；
    // 3) 兜底已占用正向槽（仅当不落入任何未占用后继同文槽的 10 秒负向容差时），兼顾单轮重复输入与 WSL 连续同文不串账。
    let mut matched: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (native_index, native) in parsed_turns.iter().enumerate() {
        let at = native["turnStartedAtMs"].as_u64().unwrap_or(0);
        if at == 0 {
            continue;
        }
        // 统计缓存只保留规范输入指纹（含多模态媒体计数），完整历史读取仍使用原生正文；不在 2 秒热路径长期复制用户消息。
        let Some(fingerprint) = local_store::parsed_turn_input_fingerprint(native) else {
            continue;
        };
        let Some(candidates) = inputs.get(&fingerprint) else {
            continue;
        };

        // 查找托管轮次的前序/后继有效起始秒（跳过 turnStartedAtMs == 0 的缺时间戳轮次，避免误封杀前序轮）。
        let forward_ok = |start: u64, index: usize| -> bool {
            start <= at
                && at.saturating_sub(start) <= 120_000
                && first_valid_turn_started_sec(&saved_turns[index + 1..])
                    .is_none_or(|next| at < next)
        };
        let backward_ok = |start: u64, index: usize| -> bool {
            at < start
                && start.saturating_sub(at) <= 10_000
                && first_valid_turn_started_sec(saved_turns[..index].iter().rev())
                    .is_none_or(|prev| at >= prev)
                && first_valid_turn_started_sec(&saved_turns[index + 1..])
                    .is_none_or(|next| at < next)
        };

        let chosen_start = candidates
            .iter()
            .filter(|(start, index, slot_id)| {
                !slot_used.get(*slot_id).copied().unwrap_or(true) && forward_ok(*start, *index)
            })
            .map(|(start, _, _)| *start)
            .max()
            .or_else(|| {
                candidates
                    .iter()
                    .filter(|(start, index, slot_id)| {
                        !slot_used.get(*slot_id).copied().unwrap_or(true)
                            && backward_ok(*start, *index)
                    })
                    .map(|(start, _, _)| *start)
                    .min()
            })
            .or_else(|| {
                candidates
                    .iter()
                    .filter(|(start, index, _)| forward_ok(*start, *index))
                    .map(|(start, _, _)| *start)
                    .max()
            });
        let Some(chosen_start) = chosen_start else {
            continue;
        };
        let owners: HashSet<_> = candidates
            .iter()
            .filter(|(start, _, _)| *start == chosen_start)
            .map(|(_, index, _)| *index)
            .collect();
        if owners.len() == 1
            && let Some(&owner_idx) = owners.iter().next()
        {
            // 无论是否导出空用量原生轮，统一标记其占用的托管输入槽位，
            // 确保 sync_turn_usage_from_transcript 与 reconciled_session_usage 的保序归属完全一致。
            if let Some((_, _, slot_id)) = candidates.iter().find(|(start, _, slot_id)| {
                *start == chosen_start && !slot_used.get(*slot_id).copied().unwrap_or(true)
            }) && let Some(flag) = slot_used.get_mut(*slot_id)
            {
                *flag = true;
            }
            if include_empty_native || TurnRef::new(native).has_acp_usage() {
                matched.entry(owner_idx).or_default().push(native_index);
            }
        }
    }
    matched
}

pub(super) fn single_prompt_input(turn: &Value) -> bool {
    TurnRef::new(turn)
        .items()
        .filter(|i| i.is_type("userMessage"))
        .take(2)
        .count()
        == 1
}

pub(super) fn usage_can_lead_transcript(turn: &Value) -> bool {
    let usage = TurnRef::new(turn).acp_usage().unwrap_or(&Value::Null);
    if usage["source"] == "transcript"
        || usage["source"] == "usage-update"
        || usage["promptScope"] == "unknown"
        || !single_prompt_input(turn)
    {
        return false;
    }
    // 只有同一输入的累计快照可领先尚未刷盘的调用；中断后仍保留最后一次确认值。
    if usage["source"] == "turn-usage" {
        return usage["promptScope"] == "single"
            && usage["turnId"] == turn["id"]
            && TurnRef::new(turn).pending_prompts() <= 1;
    }
    turn["status"] == "inProgress"
        || (usage["source"] == "prompt"
            && usage["promptScope"] == "single"
            && usage["turnId"] == turn["id"])
}

pub(super) fn sync_turn_usage_from_transcript<
    T: std::borrow::Borrow<Value> + crate::turn_cache::TurnMut,
>(
    saved_turns: &mut [T],
    parsed_turns: &[Value],
) {
    let matched = match_usage_turns(saved_turns, parsed_turns, false);
    for (index, native_indices) in matched {
        let mut incoming = transcript_metrics::combine(
            &native_indices
                .iter()
                .map(|i| {
                    TurnRef::new(&parsed_turns[*i])
                        .acp_usage()
                        .cloned()
                        .unwrap_or(Value::Null)
                })
                .collect::<Vec<_>>(),
        );
        {
            let turn_ro = saved_turns[index].as_value();
            let turn_ref = TurnRef::new(turn_ro);
            let previous = turn_ref.acp_usage().unwrap_or(&Value::Null);
            if usage_can_lead_transcript(turn_ro)
                && let Some(previous_total) = transcript_metrics::total(previous)
                && transcript_metrics::total(&incoming).is_none_or(|total| total < previous_total)
            {
                continue;
            }
            if let (Some(tokens), Some(started)) = (
                incoming["lastStepTokens"].as_u64(),
                incoming["lastObservedAtMs"].as_u64(),
            ) {
                if let Some(at) = turn_ref
                    .acp_usage_observations()
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .rev()
                    .find(|o| {
                        o["tokens"] == tokens
                            && o["atMs"]
                                .as_u64()
                                .is_some_and(|at| at >= started.saturating_add(1000))
                    })
                    .and_then(|o| o["atMs"].as_u64())
                {
                    // 只在用量一致且排除秒级时间歧义时采用真实通知时间；created_at 是请求开始时间，不当作响应完成时间。
                    incoming["lastResponseObservedAtMs"] = json!(at);
                }
            }
            if *previous == incoming {
                continue;
            }
        }
        TurnMut::new(saved_turns[index].as_value_mut()).set_acp_usage(incoming);
    }
}

/// 为托管受保护前缀中缺失 `_agyForkMessageId` 的轮次从本地转录回填原生 `step-<N>` 锚点：
/// - 优先复用 `match_usage_turns(..., true)` 的指纹与时间窗保序归属（取每组最后一个带有效锚点的原生轮次）；
/// - 其余仍缺锚点的非继承轮次再尝试无步号兜底的精确匹配；
/// - 只补齐空缺，绝不覆写已由流式事件或先前回填写入的有效 `_agyForkMessageId`。
pub(super) fn sync_turn_fork_message_ids_from_transcript<
    T: std::borrow::Borrow<Value> + crate::turn_cache::TurnMut,
>(
    saved_turns: &mut [T],
    parsed_turns: &[Value],
) {
    let valid_fork_id = |turn: &Value| -> Option<String> {
        TurnRef::new(turn)
            .agy_fork_message_id()
            .and_then(projection::normalize_message_id)
            .map(str::to_owned)
    };
    let matched = match_usage_turns(saved_turns, parsed_turns, true);
    for (index, native_indices) in matched {
        if valid_fork_id(saved_turns[index].as_value()).is_some() {
            continue;
        }
        if let Some(mid) = native_indices
            .iter()
            .rev()
            .find_map(|&native_idx| valid_fork_id(&parsed_turns[native_idx]))
        {
            TurnMut::new(saved_turns[index].as_value_mut()).set_agy_fork_message_id(mid);
        }
    }
    for saved_slot in saved_turns.iter_mut() {
        let mid_opt = {
            let saved = saved_slot.as_value();
            if is_inherited_turn(saved) || valid_fork_id(saved).is_some() {
                None
            } else {
                match_saved_turn_by_content(saved, parsed_turns)
                    .and_then(|native_idx| valid_fork_id(&parsed_turns[native_idx]))
            }
        };
        if let Some(mid) = mid_opt {
            TurnMut::new(saved_slot.as_value_mut()).set_agy_fork_message_id(mid);
        }
    }
}

/// 为托管受保护前缀中的历史轮次从本地转录回填响应波次边界（`phase` / `waveCompleted` / `waveDurationMs`）：
/// 确保升级前已保存在 `harness.db` 中的多波次后台唤醒轮次在读取时自动恢复波次分段，不把前序已完结主回复折入用时分组。
pub(super) fn sync_turn_wave_boundaries_from_transcript<
    T: std::borrow::Borrow<Value> + crate::turn_cache::TurnMut,
>(
    saved_turns: &mut [T],
    parsed_turns: &[Value],
) -> bool {
    let mut changed = false;
    for saved_slot in saved_turns.iter_mut() {
        let native_idx = {
            let saved = saved_slot.as_value();
            // 活跃执行中的轮次不从本地转录回填波次终态，避免把等待进度提前标成 final_answer/waveCompleted 导致流式误分波。
            if is_inherited_turn(saved) || saved["status"] == "inProgress" {
                None
            } else {
                match_saved_turn_by_content(saved, parsed_turns)
            }
        };
        let Some(native_idx) = native_idx else {
            continue;
        };
        let Some(parsed_items) = parsed_turns[native_idx]["items"].as_array() else {
            continue;
        };
        let parsed_msgs: Vec<&Value> = parsed_items
            .iter()
            .filter(|it| it["type"] == "agentMessage")
            .collect();
        if parsed_msgs.is_empty() {
            continue;
        }
        let Some(saved_items) = saved_slot.as_value_mut()["items"].as_array_mut() else {
            continue;
        };
        let mut cursor = 0usize;
        for saved_item in saved_items.iter_mut() {
            if saved_item["type"] != "agentMessage" {
                continue;
            }
            let Some(saved_text) = saved_item["text"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let found = parsed_msgs[cursor..].iter().position(|cand| {
                cand["text"]
                    .as_str()
                    .map(str::trim)
                    .is_some_and(|t| t == saved_text)
            });
            let Some(rel_idx) = found else {
                continue;
            };
            let src = parsed_msgs[cursor + rel_idx];
            cursor += rel_idx + 1;
            // 实时流已确认归为 commentary 的过程说明不得再被转录回填补写 waveCompleted / waveDurationMs。
            if saved_item["phase"] == "commentary" {
                continue;
            }
            for field in ["phase", "waveCompleted", "waveDurationMs"] {
                if saved_item[field].is_null() && !src[field].is_null() {
                    saved_item[field] = src[field].clone();
                    changed = true;
                }
            }
        }
    }
    changed
}

/// 多轮会话原位 `/rewind` 截断末轮后，从剩余有效前缀恢复末步上下文占用与步号水位：
/// - 保留既有同模型原生 `modelContextWindow` 与来源；
/// - 若剩余前缀最后一步之后存在自动/手动压缩项（`contextCompaction`），保守返回空值避免展示压缩前旧上下文。
pub(super) fn restore_prefix_token_usage_after_rewind<T: std::borrow::Borrow<Value>>(
    remaining_turns: &[T],
    existing_usage: &Value,
    fallback_model: &str,
) -> (Option<u64>, Value) {
    let mut found: Option<(usize, u64, Option<u64>, String)> = None;
    for (idx, turn_item) in remaining_turns.iter().enumerate().rev() {
        let turn = turn_item.borrow();
        if let Some(usage) = TurnRef::new(turn).acp_usage().filter(|v| v.is_object())
            && let Some(step_total) = usage["lastStepTokens"].as_u64().filter(|&v| v > 0)
        {
            let step_idx = usage["lastStepIndex"].as_u64();
            let model = usage["model"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback_model)
                .to_owned();
            found = Some((idx, step_total, step_idx, model));
            break;
        }
    }
    let Some((turn_idx, step_total, step_idx, model)) = found else {
        return (None, Value::Null);
    };
    let tail_has_compaction =
        remaining_turns[turn_idx..]
            .iter()
            .enumerate()
            .any(|(rel, turn_item)| {
                let turn = turn_item.borrow();
                let Some(items) = turn["items"].as_array() else {
                    return false;
                };
                if rel > 0 {
                    return items.iter().any(|item| item["type"] == "contextCompaction");
                }
                items
                    .last()
                    .is_some_and(|item| item["type"] == "contextCompaction")
                    || items.iter().any(|item| {
                        item["type"] == "contextCompaction"
                            && step_idx.is_some_and(|s| {
                                item["stepIndex"]
                                    .as_u64()
                                    .or_else(|| item["step"].as_u64())
                                    .is_some_and(|cp| cp > s)
                            })
                    })
            });
    if tail_has_compaction {
        return (None, Value::Null);
    }
    let mut incoming = json!({
        "last": { "totalTokens": step_total }
    });
    if !model.is_empty()
        && let Some(window) = local_store::known_antigravity_context_window(&model)
    {
        incoming["modelContextWindow"] = json!(window);
        incoming["modelContextWindowSource"] = json!({
            "kind": "model-default",
            "key": model,
        });
    }
    let mut window_base = Value::Null;
    if existing_usage.is_object() {
        let mut obj = serde_json::Map::new();
        for key in ["modelContextWindow", "modelContextWindowSource"] {
            if let Some(v) = existing_usage.get(key)
                && !v.is_null()
            {
                obj.insert(key.to_owned(), v.clone());
            }
        }
        if !obj.is_empty() {
            window_base = Value::Object(obj);
        }
    }
    let merged = projection::merge_token_usage(&window_base, &incoming, &model);
    (step_idx, merged)
}

/// 完整原生分支提供会话覆盖；实时用量只能替换匹配输入范围，不能用全会话较大值压住回退。
pub(super) fn reconciled_session_usage<T: std::borrow::Borrow<Value>>(
    saved_turns: &[T],
    snapshot: &transcript_metrics::Snapshot,
) -> Value {
    let mut replaced = HashSet::new();
    let mut usages = Vec::new();
    // 纳入 USER_INPUT 已落盘但 PLANNER_RESPONSE 尚未刷盘的原生轮次，避免已确认的 PromptResponse.usage 被遗漏而出现 turnTokens > totalTokens。
    for (index, native_indices) in match_usage_turns(saved_turns, &snapshot.turns, true) {
        let saved_turn = saved_turns[index].borrow();
        let usage = TurnRef::new(saved_turn).acp_usage().unwrap_or(&Value::Null);
        if usage_can_lead_transcript(saved_turn) && transcript_metrics::total(usage).is_some() {
            replaced.extend(native_indices);
            usages.push(usage.clone());
        }
    }
    for (index, turn) in snapshot.turns.iter().enumerate() {
        if !replaced.contains(&index)
            && let Some(usage) = TurnRef::new(turn).acp_usage().filter(|v| v.is_object())
        {
            usages.push(usage.clone());
        }
    }
    if snapshot.unassigned_usage.is_object() {
        usages.push(snapshot.unassigned_usage.clone());
    }
    transcript_metrics::combine(&usages)
}

/// 统一经 `public_sanitize::sanitize_public_item(..., Strict)` 剥离推送给前端的 item 中的内部 `_` 前缀键
/// （覆盖顶层及 `content[*]`，保留协议 `_meta`），防止 `_agyExternalMedia`、`_namingPrompt`、`_quoteTitleSource` 等外泄。
pub(super) fn sanitize_emitted_item(mut item: Value) -> Value {
    crate::public_sanitize::sanitize_public_item(
        &mut item,
        crate::public_sanitize::SanitizeProfile::Strict,
    );
    item
}

/// 剥离内部投影字段并将 `_agySubagentNativeId` 装饰为前端可点击的 `agentThreadId`（同步防自引用）。
pub(super) fn decorate_emitted_item(thread_id: &str, parent_native_id: &str, item: Value) -> Value {
    let subagent_native = ItemRef::new(&item)
        .agy_subagent_native_id()
        .map(str::to_owned);
    let mut clean = sanitize_emitted_item(item);
    if let Some(child) = subagent_native
        && child != parent_native_id
        && let Some(tid) = subagents::child_id(thread_id, &child)
    {
        clean["agentThreadId"] = json!(tid);
    }
    clean
}

/// 对升级前已由 Elves 托管落盘的受保护前缀轮次做只增不删的 `questionAnswers` 回填：
/// 按同轮用户消息文本与题干序列严格匹配，绝不覆盖已有 `questionAnswers`，也不新增伪造项。
pub(super) fn sync_turn_question_answers_from_transcript<T: crate::turn_cache::TurnMut>(
    saved_turns: &mut [T],
    parsed_turns: &[Value],
) {
    let mut parsed_cursor = 0usize;
    for saved_slot in saved_turns.iter_mut() {
        if is_inherited_turn(saved_slot.as_value()) {
            continue;
        }
        let user_candidate_groups: Vec<Vec<local_store::TurnInputIdentity>> = saved_slot.as_value()
            ["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| i["type"] == "userMessage")
            .map(local_store::candidate_identities_for_user_item)
            .filter(|group| !group.is_empty())
            .collect();
        if user_candidate_groups.is_empty() {
            continue;
        }
        let mut matched_native_indices = Vec::new();
        for candidates in &user_candidate_groups {
            if let Some(offset) = parsed_turns[parsed_cursor..].iter().position(|pt| {
                local_store::parsed_turn_input_fingerprint(pt)
                    .is_some_and(|fp| candidates.iter().any(|c| c.fingerprint == fp))
            }) {
                let matched_idx = parsed_cursor + offset;
                matched_native_indices.push(matched_idx);
                parsed_cursor = matched_idx + 1;
            }
        }
        if matched_native_indices.is_empty() {
            continue;
        }
        let native_answers: Vec<(Vec<String>, Value)> = matched_native_indices
            .into_iter()
            .flat_map(|idx| parsed_turns[idx]["items"].as_array().into_iter().flatten())
            .filter(|item| is_agy_ask_question_item(item) && has_question_answers_array(item))
            .filter_map(|item| {
                let answers = item["questionAnswers"].as_array()?;
                let titles = projection::extract_question_titles(answers);
                (!titles.is_empty()).then(|| (titles, item["questionAnswers"].clone()))
            })
            .collect();
        if native_answers.is_empty() {
            continue;
        }
        let has_missing_answer = saved_slot
            .as_value()
            .get("items")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| is_agy_ask_question_item(item) && !has_question_answers_array(item))
            });
        if !has_missing_answer {
            continue;
        }
        let Some(saved_items) = saved_slot.as_value_mut()["items"].as_array_mut() else {
            continue;
        };
        let mut used = vec![false; native_answers.len()];
        for item in saved_items.iter_mut() {
            if !is_agy_ask_question_item(item)
                || item["status"] != "completed"
                || has_question_answers_array(item)
            {
                continue;
            }
            let item_titles = projection::extract_question_titles_from_args(&item["arguments"]);
            if item_titles.is_empty() {
                continue;
            }
            if let Some(match_idx) = native_answers
                .iter()
                .enumerate()
                .position(|(i, (titles, _))| !used[i] && *titles == item_titles)
            {
                used[match_idx] = true;
                item["questionAnswers"] = native_answers[match_idx].1.clone();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_and_decorate_emitted_item_strip_agy_internal_keys_and_keep_meta() {
        let user_item = json!({
            "id": "u-1",
            "type": "userMessage",
            "_namingPrompt": "secret naming prompt",
            "_agyExternalMedia": [{ "sourceNativeId": "native-1" }],
            "_quoteTitleSource": "quote source",
            "_meta": { "source": "acp" },
            "content": [
                { "type": "image", "url": "/api/images/1", "_nativePath": "/tmp/a.png" }
            ]
        });
        let cleaned_user = sanitize_emitted_item(user_item);
        crate::public_sanitize::assert_no_leaked_internal_keys(
            &cleaned_user,
            crate::public_sanitize::SanitizeProfile::Strict,
        );
        assert!(cleaned_user.get("_namingPrompt").is_none());
        assert!(cleaned_user.get("_agyExternalMedia").is_none());
        assert!(cleaned_user.get("_quoteTitleSource").is_none());
        assert!(cleaned_user["content"][0].get("_nativePath").is_none());
        assert_eq!(cleaned_user["_meta"]["source"], "acp");

        let subagent_item = json!({
            "id": "call-1",
            "type": "collabAgentToolCall",
            "_agySubagentNativeId": "child-1",
            "_agySpawnAccepted": true,
            "_agySpawnCompletedAtMs": 1000,
            "_acpRawInput": "raw",
            "_acpRawOutput": "out",
            "result": { "text": "ok", "_meta": { "version": 1 } }
        });
        let decorated = decorate_emitted_item("antigravity-parent-1", "parent-1", subagent_item);
        crate::public_sanitize::assert_no_leaked_internal_keys(
            &decorated,
            crate::public_sanitize::SanitizeProfile::Strict,
        );
        assert_eq!(
            decorated["agentThreadId"],
            "antigravity-agent-parent-1__child-1"
        );
        assert!(decorated.get("_agySubagentNativeId").is_none());
        assert!(decorated.get("_agySpawnAccepted").is_none());
        assert!(decorated.get("_agySpawnCompletedAtMs").is_none());
        assert_eq!(decorated["result"]["_meta"]["version"], 1);
    }

    #[test]
    fn pure_media_turns_match_usage_rewind_and_project_public_capsules() {
        let raw = [
            json!({
                "step_index": 10,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T07:20:00Z",
                "content": "<USER_REQUEST>\n</USER_REQUEST>",
                "media": [{ "mime_type": "image/png", "uri": "file:///brain/d0f28a59/.user_uploaded/shot1.png" }]
            }),
            json!({
                "step_index": 11,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-22T07:20:03Z",
                "model": "gemini-helium-xhigh",
                "input_tokens": 1200,
                "cache_read_tokens": 0,
                "output_tokens": 300,
                "content": "截图1分析完毕"
            }),
            json!({
                "step_index": 15,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T07:20:20Z",
                "content": "<USER_REQUEST>\n</USER_REQUEST>",
                "media": [
                    { "mime_type": "image/png", "uri": "file:///brain/d0f28a59/.user_uploaded/shot2.png" },
                    { "mime_type": "application/pdf", "uri": "file:///brain/d0f28a59/.user_uploaded/spec.pdf" }
                ]
            }),
            json!({
                "step_index": 16,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-22T07:20:25Z",
                "model": "gemini-helium-xhigh",
                "input_tokens": 2000,
                "cache_read_tokens": 1200,
                "output_tokens": 500,
                "content": "截图2与文档分析完毕"
            }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = local_store::parse_transcript_jsonl(&raw, "d0f28a59");
        assert_eq!(parsed.turns.len(), 2);

        // 校验纯媒体外部轮在公开清洗后仍保有 externalAcpMedia mention，不再变成 content: [] 空壳。
        let mut displayed = parsed.turns[0].clone();
        super::super::test_project_displayed_turn(
            "antigravity-d0f28a59",
            "d0f28a59",
            &mut displayed,
        );
        let content = displayed["items"][0]["content"].as_array().unwrap();
        assert_eq!(content.len(), 1);
        assert_eq!(content[0]["type"], "mention");
        assert_eq!(content[0]["name"], "shot1.png");
        assert_eq!(content[0]["externalAcpMedia"], true);

        // 校验托管纯单图与纯双媒体轮按复合指纹精准对账，互不碰撞，且支持按内容匹配（用于外部 /rewind 淘汰与分叉步号回填）。
        let t1_ms = chrono::DateTime::parse_from_rfc3339("2026-12-22T07:20:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let t2_ms = chrono::DateTime::parse_from_rfc3339("2026-12-22T07:20:20Z")
            .unwrap()
            .timestamp_millis() as u64;
        let mut managed = vec![
            json!({
                "id": "agy-turn-1",
                "status": "completed",
                "turnStartedAtMs": t1_ms,
                "turnCompletedAtMs": t1_ms + 4000,
                "items": [{
                    "id": "agy-turn-1-user",
                    "type": "userMessage",
                    "sentAtMs": t1_ms,
                    "content": [{ "type": "localImage", "path": "C:/staged/shot1.png" }]
                }]
            }),
            json!({
                "id": "agy-turn-2",
                "status": "completed",
                "turnStartedAtMs": t2_ms,
                "turnCompletedAtMs": t2_ms + 6000,
                "items": [{
                    "id": "agy-turn-2-user",
                    "type": "userMessage",
                    "sentAtMs": t2_ms,
                    "content": [
                        { "type": "localImage", "path": "C:/staged/shot2.png" },
                        { "type": "mention", "kind": "file", "name": "spec.pdf", "path": "C:/staged/spec.pdf", "acpMedia": true }
                    ]
                }]
            }),
        ];
        sync_turn_usage_from_transcript(&mut managed, &parsed.turns);
        sync_turn_fork_message_ids_from_transcript(&mut managed, &parsed.turns);
        assert_eq!(managed[0]["_acpUsage"]["totalTokens"], 1500);
        assert_eq!(managed[1]["_acpUsage"]["totalTokens"], 3700);
        assert_eq!(managed[0]["_agyForkMessageId"], "step-11");
        assert_eq!(managed[1]["_agyForkMessageId"], "step-16");
        assert_eq!(
            match_saved_turn_by_content(&managed[0], &parsed.turns),
            Some(0)
        );
        assert_eq!(
            match_saved_turn_by_content(&managed[1], &parsed.turns),
            Some(1)
        );
    }

    #[test]
    fn transcript_parser_and_wave_sync_backfill_multi_wave_boundaries() {
        let raw = [
            json!({
                "step_index": 0,
                "source": "USER",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-24T01:00:00Z",
                "content": "<USER_REQUEST>\n启动后台验证\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-24T01:00:05Z",
                "content": "我先触发后台命令。",
                "tool_calls": [{ "name": "run_command", "args": { "CommandLine": "sleep 10" } }]
            }),
            json!({
                "step_index": 2,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "RUNNING",
                "created_at": "2026-12-24T01:00:06Z",
                "content": "Tool is running as a background task with task id: local/task-2\nTask Description: sleep 10"
            }),
            json!({
                "step_index": 3,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-24T01:00:30Z",
                "content": "首波阶段结论已整理。"
            }),
            json!({
                "step_index": 4,
                "source": "SYSTEM",
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-24T01:00:40Z",
                "content": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T01:00:40Z sender=local/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id \"local/task-2\" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>"
            }),
            json!({
                "step_index": 5,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-24T01:00:45Z",
                "content": "后台已完成，继续汇总。",
                "tool_calls": [{ "name": "read_file", "args": { "Path": "result.log" } }]
            }),
            json!({
                "step_index": 6,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-24T01:00:46Z",
                "content": "ok"
            }),
            json!({
                "step_index": 7,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-24T01:01:05Z",
                "content": "次波最终报告。"
            }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = local_store::parse_transcript_jsonl(&raw, "wave-sess");
        assert_eq!(parsed.turns.len(), 1);
        let parsed_msgs: Vec<&Value> = parsed.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|it| it["type"] == "agentMessage")
            .collect();
        assert_eq!(parsed_msgs.len(), 4);
        assert_eq!(parsed_msgs[0]["phase"], "commentary");
        assert!(parsed_msgs[0]["waveCompleted"].is_null());
        assert_eq!(parsed_msgs[1]["phase"], "final_answer");
        assert_eq!(parsed_msgs[1]["waveCompleted"], true);
        assert_eq!(parsed_msgs[1]["waveDurationMs"], 30_000);
        assert_eq!(parsed_msgs[2]["phase"], "commentary");
        assert_eq!(parsed_msgs[3]["phase"], "final_answer");
        assert_eq!(parsed_msgs[3]["waveCompleted"], true);
        assert_eq!(parsed_msgs[3]["waveDurationMs"], 20_000);

        // 模拟升级前已落盘的托管轮次（无 phase / waveCompleted / waveDurationMs）：应回填自愈且二次执行幂等。
        let t0_ms = chrono::DateTime::parse_from_rfc3339("2026-12-24T01:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let mut legacy_managed = vec![json!({
            "id": "agy-legacy-turn",
            "status": "completed",
            "turnStartedAtMs": t0_ms,
            "turnCompletedAtMs": t0_ms + 65_000,
            "items": [
                { "id": "u1", "type": "userMessage", "sentAtMs": t0_ms, "content": [{ "type": "text", "text": "启动后台验证" }] },
                { "id": "m1", "type": "agentMessage", "status": "completed", "text": "我先触发后台命令。" },
                { "id": "m2", "type": "agentMessage", "status": "completed", "text": "首波阶段结论已整理。" },
                { "id": "m3", "type": "agentMessage", "status": "completed", "text": "后台已完成，继续汇总。" },
                { "id": "m4", "type": "agentMessage", "status": "completed", "text": "次波最终报告。" }
            ]
        })];
        assert!(sync_turn_wave_boundaries_from_transcript(
            &mut legacy_managed,
            &parsed.turns
        ));
        let healed = legacy_managed[0]["items"].as_array().unwrap();
        assert_eq!(healed[1]["phase"], "commentary");
        assert_eq!(healed[2]["phase"], "final_answer");
        assert_eq!(healed[2]["waveCompleted"], true);
        assert_eq!(healed[2]["waveDurationMs"], 30_000);
        assert_eq!(healed[3]["phase"], "commentary");
        assert_eq!(healed[4]["phase"], "final_answer");
        assert_eq!(healed[4]["waveCompleted"], true);
        assert_eq!(healed[4]["waveDurationMs"], 20_000);
        assert!(!sync_turn_wave_boundaries_from_transcript(
            &mut legacy_managed,
            &parsed.turns
        ));

        // 已由实时流标记为 commentary 的条目不得被转录回填污染为 waveCompleted/waveDurationMs；
        // 且仍在执行中的 inProgress 轮次也不得提前回填波次终态边界。
        let mut live_and_commentary = vec![
            json!({
                "id": "agy-commentary-guarded",
                "status": "completed",
                "turnStartedAtMs": t0_ms,
                "turnCompletedAtMs": t0_ms + 65_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "sentAtMs": t0_ms, "content": [{ "type": "text", "text": "启动后台验证" }] },
                    { "id": "m2", "type": "agentMessage", "status": "completed", "phase": "commentary", "text": "首波阶段结论已整理。" },
                    { "id": "m4", "type": "agentMessage", "status": "completed", "text": "次波最终报告。" }
                ]
            }),
            json!({
                "id": "agy-in-progress-guarded",
                "status": "inProgress",
                "turnStartedAtMs": t0_ms,
                "items": [
                    { "id": "u1", "type": "userMessage", "sentAtMs": t0_ms, "content": [{ "type": "text", "text": "启动后台验证" }] },
                    { "id": "m2", "type": "agentMessage", "status": "completed", "text": "首波阶段结论已整理。" }
                ]
            }),
        ];
        assert!(sync_turn_wave_boundaries_from_transcript(
            &mut live_and_commentary,
            &parsed.turns
        ));
        let guarded_completed = live_and_commentary[0]["items"].as_array().unwrap();
        assert_eq!(guarded_completed[1]["phase"], "commentary");
        assert!(
            guarded_completed[1]["waveCompleted"].is_null(),
            "已标记为 commentary 的条目不得被补写 waveCompleted"
        );
        assert!(
            guarded_completed[1]["waveDurationMs"].is_null(),
            "已标记为 commentary 的条目不得被补写 waveDurationMs"
        );
        assert_eq!(guarded_completed[2]["phase"], "final_answer");
        assert_eq!(guarded_completed[2]["waveCompleted"], true);

        let guarded_running = live_and_commentary[1]["items"].as_array().unwrap();
        assert!(
            guarded_running[1]["phase"].is_null(),
            "执行中的 inProgress 轮次不得从转录提前回填 phase"
        );
        assert!(
            guarded_running[1]["waveCompleted"].is_null(),
            "执行中的 inProgress 轮次不得从转录提前回填 waveCompleted"
        );

        // 两阶段闭环：同一轮次结束变为 completed 后，再次同步必须正常补齐波次边界
        live_and_commentary[1]["status"] = json!("completed");
        live_and_commentary[1]["turnCompletedAtMs"] = json!(t0_ms + 65_000);
        assert!(sync_turn_wave_boundaries_from_transcript(
            &mut live_and_commentary,
            &parsed.turns
        ));
        let settled_backfilled = live_and_commentary[1]["items"].as_array().unwrap();
        assert_eq!(settled_backfilled[1]["phase"], "final_answer");
        assert_eq!(settled_backfilled[1]["waveCompleted"], true);
    }
}
