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

/// 用户要求（AGY-016 / AGY-003）：判定已保存轮次是否为可从原生转录精准补齐缺失步骤的异常/重启中断托管轮次。
/// 仅放行常规 Antigravity 对话托管轮（`agy-turn-*`，排除 `agy-compact-turn-*` 与 `_agyInheritedHistory` 继承前缀）、
/// 状态为 `interrupted` 且带服务重启标记（`localFallback`）或尚未正常结算完结（`turn_end_ms == 0`）的轮次；
/// 严格排除用户主动点击“停止”已正常结算（`turnCompletedAtMs > 0` 且无重启标记）的轮次以保住 `AGY-003` 编辑资格，
/// 亦绝不触碰 `completed` / `failed` / `inProgress` 轮次或无合法用户消息身份锚点的空轮。
pub(super) fn is_recoverable_interrupted_managed_turn(turn: &Value) -> bool {
    if !is_agy_conversation_turn(turn)
        || is_inherited_turn(turn)
        || is_manual_compact_turn(turn)
        || turn["status"] != "interrupted"
    {
        return false;
    }
    let restart_or_unsettled =
        turn["error"]["statusCodeSource"] == "localFallback" || turn_end_ms(turn) == 0;
    if !restart_or_unsettled {
        return false;
    }
    turn["items"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            item["type"] == "userMessage"
                && item["pendingSteering"] != true
                && !local_store::candidate_identities_for_user_item(item).is_empty()
        })
    })
}

fn is_live_item_status(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("inProgress" | "running" | "pending" | "active")
    )
}

fn is_independent_subagent_item(item: &Value) -> bool {
    ItemRef::new(item).agy_subagent_native_id().is_some()
        || item["agentThreadId"].is_string()
        || ItemRef::new(item).agy_spawn_accepted()
}

fn settle_backfilled_item(item: &mut Value, fallback_ts_ms: u64, has_later_native_progress: bool) {
    let kind = item["type"].as_str().unwrap_or("");
    let status_live = is_live_item_status(item["status"].as_str());
    let display_live = is_live_item_status(item["displayStatus"].as_str());
    if kind == "collabAgentToolCall" {
        if !is_independent_subagent_item(item) {
            if status_live || item["status"] != "failed" {
                item["status"] = json!("interrupted");
            }
            if display_live
                || (item.get("displayStatus").is_some() && item["displayStatus"] != "failed")
            {
                item["displayStatus"] = json!("interrupted");
            }
        }
        return;
    }
    // transcript_parser 对 PLANNER_RESPONSE(status="DONE") 产出的工具默认赋 status="completed"；
    // 位于原生末尾/同批且既无后续更晚非错误进展又无 GENERIC(DONE) 产物的未验证末尾工具统一收敛为 interrupted。
    let unverified_tail_tool = is_tool_item_type(kind)
        && item["status"] == "completed"
        && !has_later_native_progress
        && !has_native_tool_completion_evidence(item);
    if !status_live && !display_live && !unverified_tail_tool {
        return;
    }
    if status_live || unverified_tail_tool {
        let completed_at = (fallback_ts_ms > 0).then_some(fallback_ts_ms);
        projection::settle_item_terminal_status(item, "interrupted", completed_at, None, true);
    }
    if display_live || (unverified_tail_tool && item.get("displayStatus").is_some()) {
        let settled_display = item["status"]
            .as_str()
            .filter(|s| !is_live_item_status(Some(*s)))
            .unwrap_or("interrupted")
            .to_owned();
        item["displayStatus"] = json!(settled_display);
    }
}

fn reasoning_text(item: &Value) -> &str {
    item["content"]
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
}

fn normalized_agent_text(item: &Value) -> String {
    let raw = item["text"].as_str().unwrap_or("");
    strip_goal_sentinel_markers(raw).0.trim().to_owned()
}

fn file_change_paths(item: &Value) -> Vec<String> {
    item["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["path"].as_str().filter(|s| !s.is_empty()))
        .map(projection::normalize_acp_file_path)
        .collect()
}

fn normalized_path_arg(args: &Value) -> Option<String> {
    args["Path"]
        .as_str()
        .or_else(|| args["TargetFile"].as_str())
        .or_else(|| args["path"].as_str())
        .filter(|s| !s.is_empty())
        .map(projection::normalize_acp_file_path)
}

fn is_file_edit_tool_name(name: &str) -> bool {
    matches!(
        name,
        "edit_file"
            | "write_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "write_to_file"
    )
}

fn is_path_or_title_arg_key(key: &str) -> bool {
    matches!(key, "title" | "Path" | "TargetFile" | "path")
}

fn dynamic_tool_args_compatible(native_args: &Value, existing_args: &Value) -> bool {
    let path_matched = match (
        normalized_path_arg(native_args),
        normalized_path_arg(existing_args),
    ) {
        (Some(np), Some(ep)) => {
            if np != ep {
                return false;
            }
            true
        }
        _ => false,
    };
    let (Some(no), Some(eo)) = (native_args.as_object(), existing_args.as_object()) else {
        return true;
    };
    let mut shared_non_path = 0usize;
    let mut non_path_native = 0usize;
    let mut non_path_existing = 0usize;
    for (k, nv) in no {
        if is_path_or_title_arg_key(k) {
            continue;
        }
        non_path_native += 1;
        if let Some(ev) = eo.get(k) {
            shared_non_path += 1;
            if nv != ev {
                return false;
            }
        }
    }
    for k in eo.keys() {
        if !is_path_or_title_arg_key(k) {
            non_path_existing += 1;
        }
    }
    if path_matched {
        return true;
    }
    if non_path_native == 0 || non_path_existing == 0 {
        return true;
    }
    shared_non_path > 0
}

fn text_prefix_or_equal(native_text: &str, existing_text: &str) -> bool {
    !native_text.is_empty()
        && !existing_text.is_empty()
        && (native_text == existing_text
            || native_text.starts_with(existing_text)
            || existing_text.starts_with(native_text))
}

fn native_item_matches_existing(native: &Value, existing: &Value) -> bool {
    if let Some(nid) = native["id"].as_str().filter(|s| !s.is_empty())
        && existing["id"].as_str() == Some(nid)
    {
        return true;
    }
    // 实时 ACP 中失败或被拒的文件编辑工具降级投影为 dynamicToolCall，而原生转录统一投影为 fileChange；
    // 按归一化路径配对为同一步骤，防止 C-1 落盘失败编辑后 C-2 又重复插入 fileChange 污染变更列表。
    if native["type"] == "fileChange"
        && existing["type"] == "dynamicToolCall"
        && existing["tool"]
            .as_str()
            .is_some_and(is_file_edit_tool_name)
        && let Some(ep) = normalized_path_arg(&existing["arguments"])
    {
        return file_change_paths(native).iter().any(|np| np == &ep);
    }
    if native["type"] != existing["type"] {
        return false;
    }
    match native["type"].as_str().unwrap_or("") {
        "reasoning" => text_prefix_or_equal(reasoning_text(native), reasoning_text(existing)),
        "agentMessage" => text_prefix_or_equal(
            &normalized_agent_text(native),
            &normalized_agent_text(existing),
        ),
        "commandExecution" => {
            let nc = native["command"].as_str().unwrap_or("").trim();
            let ec = existing["command"].as_str().unwrap_or("").trim();
            !nc.is_empty() && nc == ec
        }
        "fileChange" => {
            let np = file_change_paths(native);
            !np.is_empty() && np == file_change_paths(existing)
        }
        "webSearch" => {
            let nq = native["query"].as_str().unwrap_or("").trim();
            let eq = existing["query"].as_str().unwrap_or("").trim();
            !nq.is_empty() && nq == eq
        }
        "mcpToolCall" => {
            native["server"] == existing["server"]
                && native["tool"] == existing["tool"]
                && dynamic_tool_args_compatible(&native["arguments"], &existing["arguments"])
        }
        "collabAgentToolCall" => {
            let n_sub = ItemRef::new(native).agy_subagent_native_id();
            let e_sub = ItemRef::new(existing).agy_subagent_native_id();
            if n_sub.is_some() && e_sub.is_some() {
                n_sub == e_sub
            } else {
                native["displayName"] == existing["displayName"]
                    && dynamic_tool_args_compatible(&native["arguments"], &existing["arguments"])
            }
        }
        "dynamicToolCall" => {
            native["tool"] == existing["tool"]
                && dynamic_tool_args_compatible(&native["arguments"], &existing["arguments"])
        }
        "error" => {
            let nm = native["nativeMessage"]
                .as_str()
                .or_else(|| native["message"].as_str())
                .unwrap_or("")
                .trim();
            let em = existing["nativeMessage"]
                .as_str()
                .or_else(|| existing["message"].as_str())
                .unwrap_or("")
                .trim();
            !nm.is_empty() && nm == em
        }
        "contextCompaction" => native["source"] == existing["source"],
        "goalCompleted" => native["outcome"] == existing["outcome"],
        _ => false,
    }
}

fn is_tool_item_type(kind: &str) -> bool {
    matches!(
        kind,
        "dynamicToolCall" | "commandExecution" | "fileChange" | "webSearch" | "mcpToolCall"
    )
}

/// 提取原生工具条目的同一步骤批次键（如 `agy-local-tool-6-0` -> `agy-local-tool-6`），
/// 避免同批次末尾并行工具互相被误判为“更晚步骤的完结进展”。
fn native_tool_batch_key(item: &Value) -> Option<&str> {
    let id = item["id"].as_str()?;
    let rest = id.strip_prefix("agy-local-tool-")?;
    let (step, idx) = rest.rsplit_once('-')?;
    if !step.is_empty() && !idx.is_empty() && idx.bytes().all(|b| b.is_ascii_digit()) {
        Some(&id[..id.len() - idx.len() - 1])
    } else {
        None
    }
}

fn has_later_native_progress_for_tool(candidates: &[&Value], ni: usize) -> bool {
    let cur_batch = native_tool_batch_key(candidates[ni]);
    let cur_step = cur_batch.and_then(|b| b.strip_prefix("agy-local-tool-"));
    candidates[ni + 1..].iter().any(|later| {
        if later["type"] == "error" {
            return false;
        }
        if let Some(batch) = cur_batch
            && native_tool_batch_key(later) == Some(batch)
        {
            return false;
        }
        if let Some(step) = cur_step
            && later["type"] == "goalCompleted"
            && later["id"]
                .as_str()
                .and_then(|s| s.strip_prefix("agy-local-goal-"))
                == Some(step)
        {
            return false;
        }
        true
    })
}

fn has_native_tool_completion_evidence(native: &Value) -> bool {
    native["questionAnswers"]
        .as_array()
        .is_some_and(|answers| !answers.is_empty())
        || native["backgroundTaskId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
}

fn copy_missing_field(existing: &mut Value, native: &Value, key: &str) -> bool {
    if existing.get(key).is_none_or(Value::is_null)
        && let Some(val) = native.get(key).filter(|v| !v.is_null())
    {
        existing[key] = val.clone();
        return true;
    }
    false
}

fn settle_matched_display_completed(existing: &mut Value) -> bool {
    if existing["displayStatus"] == "interrupted"
        || is_live_item_status(existing["displayStatus"].as_str())
    {
        existing["displayStatus"] = json!("completed");
        return true;
    }
    false
}

/// 用户要求（AGY-016）：对 C-1 已落盘、经重启归一化为 `interrupted` 但与原生转录配对命中的条目做原地终态/正文修补：
/// - `agentMessage`/`reasoning`：补全截断正文；仅当原生已 `completed` 且正文完整覆盖既有内容时恢复 `completed`
///   并按需补齐消息元字段（`phase=commentary` 严禁写入 `waveCompleted`/`waveDurationMs`）；
/// - `collabAgentToolCall`：未独立受理卡片绝不升 `completed`，且原地收敛残留活动态 `displayStatus` 为 `interrupted`；
/// - 其余工具条目（排除实时失败编辑降级为 `dynamicToolCall(failed)`）：仅在具备完结证据（后续更晚非错误进展或 `questionAnswers`/`backgroundTaskId` 产物）
///   且原生为 `completed` 时恢复为 `completed`，绝不将原生最末尾/同批无完结证据的工具误升为 `completed`；并按需补齐 `questionAnswers`/`isDaemon`。
fn reconcile_matched_existing_item(
    existing: &mut Value,
    native: &Value,
    has_later_native_progress: bool,
) -> bool {
    let mut changed = false;
    match existing["type"].as_str().unwrap_or("") {
        "agentMessage" => {
            let nt = normalized_agent_text(native);
            let et = normalized_agent_text(existing);
            let covered = !et.is_empty() && (nt == et || nt.starts_with(&et));
            if covered && nt.len() > et.len() {
                existing["text"] = json!(nt);
                changed = true;
            }
            if covered && native["status"] == "completed" {
                if existing["status"] == "interrupted" {
                    existing["status"] = json!("completed");
                    changed = true;
                }
                if settle_matched_display_completed(existing) {
                    changed = true;
                }
                if copy_missing_field(existing, native, "phase") {
                    changed = true;
                }
                if existing["phase"] != "commentary" {
                    for key in ["waveCompleted", "waveDurationMs"] {
                        if copy_missing_field(existing, native, key) {
                            changed = true;
                        }
                    }
                }
            }
        }
        "reasoning" => {
            let nt = reasoning_text(native);
            let et = reasoning_text(existing);
            let covered = !et.is_empty() && (nt == et || nt.starts_with(et));
            if covered && nt.len() > et.len() {
                existing["content"] = json!([nt]);
                changed = true;
            }
            if covered && native["status"] == "completed" {
                if existing["status"] == "interrupted" {
                    existing["status"] = json!("completed");
                    changed = true;
                }
                if settle_matched_display_completed(existing) {
                    changed = true;
                }
            }
        }
        "collabAgentToolCall" => {
            if !is_independent_subagent_item(existing)
                && existing["status"] == "interrupted"
                && is_live_item_status(existing["displayStatus"].as_str())
            {
                existing["displayStatus"] = json!("interrupted");
                changed = true;
            }
        }
        kind if is_tool_item_type(kind) => {
            let is_failed_edit_fallback = kind == "dynamicToolCall"
                && existing["status"] == "failed"
                && existing["tool"]
                    .as_str()
                    .is_some_and(is_file_edit_tool_name);
            if !is_failed_edit_fallback
                && existing["status"] == "interrupted"
                && native["status"] == "completed"
                && (has_later_native_progress || has_native_tool_completion_evidence(native))
            {
                existing["status"] = json!("completed");
                changed = true;
                if settle_matched_display_completed(existing) {
                    changed = true;
                }
            }
            if existing
                .get("questionAnswers")
                .is_none_or(|v| v.is_null() || v.as_array().is_some_and(Vec::is_empty))
                && native["questionAnswers"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
            {
                existing["questionAnswers"] = native["questionAnswers"].clone();
                changed = true;
            }
            if existing.get("isDaemon").is_none_or(Value::is_null) && native["isDaemon"] == true {
                existing["isDaemon"] = json!(true);
                changed = true;
            }
        }
        _ => {}
    }
    changed
}

/// 将单段原生非用户条目幂等合并进对应托管用户消息段：
/// - 先按精确 ID 配对保障二次同步 100% 幂等；
/// - 再按保序语义配对兼容 C-1 流式落盘的前 N 步（原地补全截断正文、按完结证据恢复终态并保留原实时 ID 与丰富输出）；
/// - 缺失原生条目经中断终态收敛后按原生顺序插回，绝不残留 `inProgress` 条目。
fn merge_native_items_into_segment(
    segment: &mut Vec<Value>,
    native_items: &[Value],
    fallback_ts_ms: u64,
    turn_has_goal_event: &mut bool,
) -> bool {
    let candidates: Vec<&Value> = native_items
        .iter()
        .filter(|it| {
            !matches!(
                it["type"].as_str(),
                Some("userMessage" | "steeringUserMessage")
            )
        })
        .filter(|it| !(*turn_has_goal_event && it["type"] == "goalCompleted"))
        .collect();
    if candidates.is_empty() {
        return false;
    }
    let mut used_existing = vec![false; segment.len()];
    let mut matched_existing: Vec<Option<usize>> = vec![None; candidates.len()];
    for (ni, native) in candidates.iter().enumerate() {
        if let Some(nid) = native["id"].as_str().filter(|s| !s.is_empty())
            && let Some(ei) = segment
                .iter()
                .enumerate()
                .position(|(j, ex)| !used_existing[j] && ex["id"].as_str() == Some(nid))
        {
            used_existing[ei] = true;
            matched_existing[ni] = Some(ei);
        }
    }
    let mut cursor = 0usize;
    for (ni, native) in candidates.iter().enumerate() {
        if let Some(ei) = matched_existing[ni] {
            cursor = cursor.max(ei + 1);
            continue;
        }
        let found = (cursor..segment.len())
            .find(|&j| !used_existing[j] && native_item_matches_existing(native, &segment[j]))
            .or_else(|| {
                (0..cursor).find(|&j| {
                    !used_existing[j] && native_item_matches_existing(native, &segment[j])
                })
            });
        if let Some(ei) = found {
            used_existing[ei] = true;
            matched_existing[ni] = Some(ei);
            if ei >= cursor {
                cursor = ei + 1;
            }
        }
    }
    let mut changed = false;
    for (ni, native) in candidates.iter().enumerate() {
        if let Some(ei) = matched_existing[ni]
            && reconcile_matched_existing_item(
                &mut segment[ei],
                native,
                has_later_native_progress_for_tool(&candidates, ni),
            )
        {
            changed = true;
        }
    }
    let has_missing = matched_existing.iter().any(Option::is_none);
    if !has_missing {
        return changed;
    }
    // 末尾连续未匹配的本地/重启 `error` 项保持在时间线末尾，补入的重启前步骤一律插在其之前。
    let mut default_tail_pos = segment.len();
    while default_tail_pos > 0
        && !used_existing[default_tail_pos - 1]
        && segment[default_tail_pos - 1]["type"] == "error"
    {
        default_tail_pos -= 1;
    }
    let mut insertions: Vec<(usize, Value)> = Vec::new();
    for (ni, native) in candidates.iter().enumerate() {
        if matched_existing[ni].is_some() {
            continue;
        }
        if native["type"] == "goalCompleted" {
            if *turn_has_goal_event {
                continue;
            }
            *turn_has_goal_event = true;
        }
        let mut settled = (*native).clone();
        settle_backfilled_item(
            &mut settled,
            fallback_ts_ms,
            has_later_native_progress_for_tool(&candidates, ni),
        );
        let anchor_pos = matched_existing[ni + 1..]
            .iter()
            .flatten()
            .copied()
            .min()
            .unwrap_or(default_tail_pos);
        insertions.push((anchor_pos, settled));
    }
    if insertions.is_empty() {
        return changed;
    }
    // 按原下标分组逆序插入，保持同一槽位内的多个缺失原生步骤严格按原生顺序落位。
    let mut grouped: BTreeMap<usize, Vec<Value>> = BTreeMap::new();
    for (pos, item) in insertions {
        grouped.entry(pos).or_default().push(item);
    }
    for (pos, batch) in grouped.into_iter().rev() {
        let idx = pos.min(segment.len());
        segment.splice(idx..idx, batch);
    }
    true
}

fn user_item_matches_native_turn(user_item: &Value, native_turn: &Value) -> bool {
    let Some(fp) = local_store::parsed_turn_input_fingerprint(native_turn) else {
        return false;
    };
    local_store::candidate_identities_for_user_item(user_item)
        .iter()
        .any(|cand| cand.fingerprint == fp)
}

fn merge_native_turns_into_interrupted_turn(saved: &mut Value, native_turns: &[&Value]) -> bool {
    let fallback_ts_ms = turn_end_ms(saved).max(turn_start_ms(saved)).max(now_ms());
    let Some(items) = saved["items"].as_array_mut() else {
        return false;
    };
    let timeline_end = projection::timeline_end(items);
    let user_positions: Vec<usize> = (0..timeline_end)
        .filter(|&i| items[i]["type"] == "userMessage" && items[i]["pendingSteering"] != true)
        .collect();
    if user_positions.is_empty() || native_turns.is_empty() {
        return false;
    }
    let mut turn_has_goal_event = items.iter().any(|it| it["type"] == "goalCompleted");
    // 按已确认 userMessage 切分段，每条 userMessage 至多消费 1 个指纹匹配的原生轮次，
    // 严格阻止跨越下一条 USER_INPUT 串入后续“继续”新轮或外部同文轮的内容。
    let mut native_cursor = 0usize;
    let mut segment_assignments: Vec<Option<usize>> = Vec::with_capacity(user_positions.len());
    for &u_pos in &user_positions {
        let matched = native_turns[native_cursor..]
            .iter()
            .position(|nt| user_item_matches_native_turn(&items[u_pos], nt))
            .map(|offset| native_cursor + offset);
        if let Some(idx) = matched {
            native_cursor = idx + 1;
        }
        segment_assignments.push(matched);
    }
    let pending_tail = items.split_off(timeline_end);
    let mut rebuilt = Vec::with_capacity(items.len() + 8);
    rebuilt.extend_from_slice(&items[..user_positions[0]]);
    let mut changed = false;
    for (seg_idx, &u_pos) in user_positions.iter().enumerate() {
        let seg_end = user_positions
            .get(seg_idx + 1)
            .copied()
            .unwrap_or(items.len());
        rebuilt.push(items[u_pos].clone());
        let mut seg_items = items[u_pos + 1..seg_end].to_vec();
        if let Some(native_idx) = segment_assignments[seg_idx]
            && let Some(native_items) = native_turns[native_idx]["items"].as_array()
            && merge_native_items_into_segment(
                &mut seg_items,
                native_items,
                fallback_ts_ms,
                &mut turn_has_goal_event,
            )
        {
            changed = true;
        }
        rebuilt.extend(seg_items);
    }
    rebuilt.extend(pending_tail);
    if changed {
        *items = rebuilt;
    }
    changed
}

/// AGY-016：对托管受保护前缀中因服务重启/中断导致内容残缺的常规对话轮次，从原生转录精准幂等回填缺失步骤：
/// - 仅处理满足 `is_recoverable_interrupted_managed_turn` 的轮次（严禁触碰 `completed`、手动 `/compact` 与 `_agyInheritedHistory`）；
/// - 复用 `match_usage_turns(..., true)` 按用户消息指纹与秒级时间槽保序匹配，不靠数组下标盲猜、不串入后续“继续”新轮；
/// - 保留原轮 `id`、原 `userMessage`（含 `clientId`/附件/引导）、`status: "interrupted"` 与重启 `error`，
///   对原生未完结步骤收敛为中断终态，重复调用严格幂等返回 `false`。
pub(super) fn backfill_interrupted_managed_turns_from_transcript<
    T: std::borrow::Borrow<Value> + crate::turn_cache::TurnMut,
>(
    own_prefix: &mut [T],
    parsed_turns: &[Value],
) -> bool {
    if own_prefix.is_empty() || parsed_turns.is_empty() {
        return false;
    }
    if !own_prefix
        .iter()
        .any(|slot| is_recoverable_interrupted_managed_turn(slot.borrow()))
    {
        return false;
    }
    let matched = match_usage_turns(own_prefix, parsed_turns, true);
    let mut changed = false;
    for (saved_idx, native_indices) in matched {
        if !is_recoverable_interrupted_managed_turn(own_prefix[saved_idx].as_value()) {
            continue;
        }
        let native_turns: Vec<&Value> = native_indices
            .iter()
            .filter_map(|&idx| parsed_turns.get(idx))
            .collect();
        if native_turns.is_empty() {
            continue;
        }
        // 先在只读克隆上试合并，仅当确有新增或补全时才调用 `as_value_mut()` 触发单轮 COW 标脏，
        // 保证无变化或二次同步时 0 脏标、严格幂等。
        let mut probe = own_prefix[saved_idx].as_value().clone();
        if merge_native_turns_into_interrupted_turn(&mut probe, &native_turns) {
            *own_prefix[saved_idx].as_value_mut() = probe;
            changed = true;
        }
    }
    changed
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

        // 查找托管轮次的前序/后继有效起始秒（跳过 turnStartedAtMs == 0 的缺时间戳轮次，避免误封杀前序轮）；
        // 同时排除已明确结算结束于 at 之前的旧轮，防止后续新原生输入串回已结束轮次。
        let forward_ok = |start: u64, index: usize| -> bool {
            let end_ms = turn_end_ms(saved_turns[index].borrow());
            let ended_before_at = end_ms > 0 && at > (end_ms / 1000 + 1) * 1000;
            !ended_before_at
                && start <= at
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

        let best_forward = candidates
            .iter()
            .filter(|(start, index, slot_id)| {
                !slot_used.get(*slot_id).copied().unwrap_or(true) && forward_ok(*start, *index)
            })
            .map(|(start, _, _)| *start)
            .max();
        let best_backward = candidates
            .iter()
            .filter(|(start, index, slot_id)| {
                !slot_used.get(*slot_id).copied().unwrap_or(true) && backward_ok(*start, *index)
            })
            .map(|(start, _, _)| *start)
            .min();
        let chosen_start = match (best_forward, best_backward) {
            (Some(fwd), Some(bwd)) => {
                // 仅当原生时间紧贴后继轮发送前 <= 2s（WSL 秒级截断/时钟微滞后窗口）
                // 且距前序未落盘轮发送已超过正常 5s 启动落盘窗口时，才允许负向槽覆盖正向槽；
                // 其余情况严格保持正向因果优先，防止后继同文轮反向抢占前序轮的正常正向延迟记录。
                if bwd.saturating_sub(at) <= 2_000 && at.saturating_sub(fwd) > 5_000 {
                    Some(bwd)
                } else {
                    Some(fwd)
                }
            }
            (Some(fwd), None) => Some(fwd),
            (None, Some(bwd)) => Some(bwd),
            (None, None) => candidates
                .iter()
                .filter(|(start, index, _)| forward_ok(*start, *index))
                .map(|(start, _, _)| *start)
                .max(),
        };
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

    fn make_sync_conv(id: &str, native_id: &str, turns: Vec<Value>) -> Conversation {
        Conversation {
            backend: antigravity_backend(),
            id: id.into(),
            native_id: native_id.into(),
            turns: turns.into(),
            ..Conversation::default()
        }
    }

    fn make_agy_016_fixture_conv(
        conv_id: &str,
        t1_ms: u64,
        t2_ms: u64,
        client_id: &str,
        mut extra_t1_items: Vec<Value>,
        with_t2_reply: bool,
    ) -> Conversation {
        let mut t1_items = vec![json!({
            "id": "agy-turn-1-user",
            "type": "userMessage",
            "clientId": client_id,
            "sentAtMs": t1_ms + 8,
            "content": [{ "type": "text", "text": "推送并进入下个阶段" }]
        })];
        t1_items.append(&mut extra_t1_items);
        let mut t2_items = vec![json!({
            "id": "agy-turn-2-user",
            "type": "userMessage",
            "sentAtMs": t2_ms + 485,
            "content": [{ "type": "text", "text": "继续" }]
        })];
        if with_t2_reply {
            t2_items.push(json!({
                "id": "agy-turn-2-msg",
                "type": "agentMessage",
                "status": "completed",
                "text": "已收到继续指令，进入第二轮。"
            }));
        }
        make_sync_conv(
            conv_id,
            "948e8433",
            vec![
                json!({
                    "id": "agy-turn-1",
                    "status": "interrupted",
                    "turnStartedAtMs": t1_ms + 8,
                    "error": {
                        "source": "antigravity",
                        "statusCodeSource": "localFallback",
                        "message": "服务曾重启，请核对上下文后继续；未自动重发消息"
                    },
                    "items": t1_items,
                }),
                json!({
                    "id": "agy-turn-2",
                    "status": "completed",
                    "turnStartedAtMs": t2_ms + 485,
                    "turnCompletedAtMs": t2_ms + 6000,
                    "items": t2_items,
                }),
            ],
        )
    }

    #[test]
    fn agy_016_interrupted_managed_turn_backfill_recovers_missing_steps_idempotently_without_bleed()
    {
        let t1_ms = chrono::DateTime::parse_from_rfc3339("2026-12-11T05:03:01Z")
            .unwrap()
            .timestamp_millis() as u64;
        let t2_ms = chrono::DateTime::parse_from_rfc3339("2026-12-11T06:45:55Z")
            .unwrap()
            .timestamp_millis() as u64;
        // 构造贴近 AGY-016 真实事故的原生转录：第 1 轮含思考 + 读文件 + 命令 + 回复 + 未完结工具；第 2 轮为“继续”。
        let raw = [
            json!({
                "step_index": 2571,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-11T05:03:01Z",
                "content": "<USER_REQUEST>\n推送并进入下个阶段\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 2572,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-11T05:03:06Z",
                "model": "gemini-helium-xhigh",
                "thinking": "先检查仓库状态并阅读配置",
                "content": "开始核对并推送当前阶段。",
                "tool_calls": [{ "name": "read_file", "args": { "Path": "E:/repo/Cargo.toml" } }]
            }),
            json!({
                "step_index": 2573,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-11T05:03:07Z",
                "content": "ok"
            }),
            json!({
                "step_index": 2580,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-11T06:43:19Z",
                "model": "gemini-helium-xhigh",
                "thinking": "准备执行验证命令",
                "content": "第一阶段已完成，正在跑最后一条验证命令。",
                "tool_calls": [{ "name": "run_command", "args": { "CommandLine": "cargo test -p demo" } }]
            }),
            json!({
                "step_index": 2726,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-11T06:45:55Z",
                "content": "<USER_REQUEST>\n继续\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 2727,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-11T06:46:00Z",
                "model": "gemini-helium-xhigh",
                "content": "已收到继续指令，进入第二轮。"
            }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = local_store::parse_transcript_jsonl(&raw, "948e8433");
        assert_eq!(parsed.turns.len(), 2);
        // 真实 parse_transcript_jsonl 会对末尾无 GENERIC 的 PLANNER_RESPONSE 工具默认赋 completed；
        // 回填后必须凭无后续完结证据自动收敛为 interrupted（无需手工篡改测试夹具）。
        assert_eq!(
            parsed.turns[0]["items"]
                .as_array()
                .and_then(|arr| arr.last())
                .and_then(|it| it["status"].as_str()),
            Some("completed")
        );

        // 场景 A：SQLite 中第 1 轮 agy-turn-1 为 interrupted 且仅含 1 条 userMessage + 重启提示，第 2 轮已发“继续”。
        let mut shell_conv =
            make_agy_016_fixture_conv("antigravity-948e8433", t1_ms, t2_ms, "cid-1", vec![], true);
        shell_conv.edit_history_head = "agy-head-initial".into();

        let out1 = shell_conv.sync_local_turns(parsed.turns.clone(), &[]);
        assert!(
            out1.tail_changed,
            "首次回填缺失步骤必须返回 tail_changed=true"
        );
        assert!(
            out1.task_view_changed,
            "首次回填缺失步骤必须置位 task_view_changed 触发 remote/resync"
        );
        assert_ne!(
            shell_conv.edit_history_head, "agy-head-initial",
            "实际补入缺失条目后必须推进 edit_history_head"
        );
        let t1 = &shell_conv.turns[0];
        assert_eq!(t1["id"], "agy-turn-1");
        assert_eq!(t1["status"], "interrupted");
        assert_eq!(
            t1["error"]["message"],
            "服务曾重启，请核对上下文后继续；未自动重发消息"
        );
        let items = t1["items"].as_array().unwrap();
        assert_eq!(items[0]["id"], "agy-turn-1-user");
        assert_eq!(items[0]["clientId"], "cid-1");
        assert_eq!(
            items
                .iter()
                .filter(|it| it["type"] == "userMessage")
                .count(),
            1,
            "回填不得产生重复 userMessage"
        );
        let types: Vec<&str> = items.iter().filter_map(|it| it["type"].as_str()).collect();
        assert_eq!(
            types,
            vec![
                "userMessage",
                "reasoning",
                "agentMessage",
                "dynamicToolCall",
                "reasoning",
                "agentMessage",
                "commandExecution"
            ],
            "第 1 轮必须按原生顺序补齐全部缺失思考、回复与工具步骤"
        );
        assert!(
            !items.iter().any(|it| it["text"]
                .as_str()
                .is_some_and(|s| s.contains("进入第二轮"))),
            "严禁串入第 2 轮“继续”的内容"
        );
        assert!(
            !items.iter().any(|it| matches!(
                it["status"].as_str(),
                Some("inProgress" | "running" | "pending")
            )),
            "回填的原生未完结工具必须收敛为终态/中断态，严禁残留 inProgress"
        );
        assert_eq!(items.last().unwrap()["status"], "interrupted");
        assert_eq!(shell_conv.turns[1]["id"], "agy-turn-2");
        assert_eq!(shell_conv.turns[1]["items"].as_array().unwrap().len(), 2);

        // 场景 C（PC-1 第 3 条）：二次重复同步严格幂等。
        let head_after_first = shell_conv.edit_history_head.clone();
        let snapshot_after_first = shell_conv.turns[0].clone();
        let out2 = shell_conv.sync_local_turns(parsed.turns.clone(), &[]);
        assert!(
            !out2.tail_changed,
            "二次重复同步必须幂等返回 tail_changed=false"
        );
        assert!(
            !out2.task_view_changed,
            "二次重复同步不得重复置位 task_view_changed"
        );
        assert_eq!(
            shell_conv.edit_history_head, head_after_first,
            "二次重复同步不得重复推进 edit_history_head"
        );
        assert_eq!(
            shell_conv.turns[0], snapshot_after_first,
            "二次重复同步条目数与内容必须零变化"
        );

        // 场景 B：C-1 已落盘前 3 步（含半截回复与实时工具），仅缺重启前最后 4 秒的尾部步骤。
        let mut partial_conv = make_agy_016_fixture_conv(
            "antigravity-948e8433-partial",
            t1_ms,
            t2_ms,
            "cid-p1",
            vec![
                json!({
                    "id": "agy-thought-1",
                    "type": "reasoning",
                    "summary": [],
                    "content": ["先检查仓库状态并阅读配置"],
                    "status": "completed"
                }),
                json!({
                    "id": "agy-msg-1",
                    "type": "agentMessage",
                    "text": "开始核对",
                    "status": "interrupted"
                }),
                json!({
                    "id": "agy-tool-live-1",
                    "type": "dynamicToolCall",
                    "source": "antigravity",
                    "tool": "read_file",
                    "arguments": { "Path": "E:/repo/Cargo.toml", "title": "Read Cargo.toml" },
                    "status": "completed"
                }),
            ],
            false,
        );
        let pout1 = partial_conv.sync_local_turns(parsed.turns.clone(), &[]);
        assert!(
            pout1.tail_changed,
            "含 C-1 部分步骤的中断轮也必须补齐尾部缺失步骤"
        );
        let p_items = partial_conv.turns[0]["items"].as_array().unwrap();
        assert_eq!(
            p_items.len(),
            7,
            "已有 3 步去重不重复 + 补齐后 3 步，总计应为 7 条，实际: {p_items:?}"
        );
        assert_eq!(p_items[1]["id"], "agy-thought-1", "保留既有实时思考条目 ID");
        assert_eq!(p_items[2]["id"], "agy-msg-1", "保留既有实时消息条目 ID");
        assert_eq!(
            p_items[2]["text"], "开始核对并推送当前阶段。",
            "半截流式文本应按原生完整文本原地补全"
        );
        assert_eq!(
            p_items[3]["id"], "agy-tool-live-1",
            "保留既有实时工具条目 ID，不得产生重复 read_file"
        );
        assert_eq!(p_items[4]["type"], "reasoning");
        assert_eq!(p_items[5]["type"], "agentMessage");
        assert_eq!(p_items[6]["type"], "commandExecution");
        assert_eq!(p_items[6]["status"], "interrupted");

        let p_head = partial_conv.edit_history_head.clone();
        let pout2 = partial_conv.sync_local_turns(parsed.turns, &[]);
        assert!(
            !pout2.tail_changed,
            "含 C-1 部分步骤回填后二次同步同样必须严格幂等"
        );
        assert_eq!(partial_conv.edit_history_head, p_head);
    }

    #[test]
    fn agy_016_completed_compact_inherited_and_rewound_turns_are_not_backfilled() {
        let t1_ms = chrono::DateTime::parse_from_rfc3339("2026-12-12T01:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let t2_ms = chrono::DateTime::parse_from_rfc3339("2026-12-12T01:05:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let t3_ms = chrono::DateTime::parse_from_rfc3339("2026-12-12T01:10:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let t4_ms = chrono::DateTime::parse_from_rfc3339("2026-12-12T01:15:00Z")
            .unwrap()
            .timestamp_millis() as u64;

        let parsed_turns = vec![
            json!({
                "id": "agy-local-turn-1",
                "status": "completed",
                "turnStartedAtMs": t1_ms,
                "items": [
                    { "id": "u-inh", "type": "userMessage", "sentAtMs": t1_ms, "content": [{ "type": "text", "text": "继承轮次" }] },
                    { "id": "m-inh", "type": "agentMessage", "status": "completed", "text": "不应回填进继承历史" }
                ]
            }),
            json!({
                "id": "agy-local-turn-2",
                "status": "completed",
                "turnStartedAtMs": t2_ms,
                "items": [
                    { "id": "u-done", "type": "userMessage", "sentAtMs": t2_ms, "content": [{ "type": "text", "text": "已完成轮次" }] },
                    { "id": "m-done-extra", "type": "agentMessage", "status": "completed", "text": "不应篡改已完成轮次" }
                ]
            }),
            json!({
                "id": "agy-local-compact-turn-3",
                "status": "completed",
                "turnStartedAtMs": t3_ms,
                "items": [
                    { "id": "c-3", "type": "contextCompaction", "source": "manual" },
                    { "id": "m-c3", "type": "agentMessage", "status": "completed", "text": "不应篡改压缩轮次" }
                ]
            }),
        ];
        let rewound_turns = vec![json!({
            "id": "agy-local-turn-4",
            "status": "completed",
            "turnStartedAtMs": t4_ms,
            "items": [
                { "id": "u-rw", "type": "userMessage", "sentAtMs": t4_ms, "content": [{ "type": "text", "text": "已回退中断轮" }] },
                { "id": "m-rw", "type": "agentMessage", "status": "completed", "text": "已回退轮内容不应回填" }
            ]
        })];

        let mut conv = make_sync_conv(
            "antigravity-protect",
            "protect",
            vec![
                json!({
                    "id": "agy-turn-inherited",
                    "status": "interrupted",
                    "_agyInheritedHistory": true,
                    "turnStartedAtMs": t1_ms,
                    "items": [
                        { "id": "u1", "type": "userMessage", "sentAtMs": t1_ms, "content": [{ "type": "text", "text": "继承轮次" }] }
                    ]
                }),
                json!({
                    "id": "agy-turn-completed",
                    "status": "completed",
                    "turnStartedAtMs": t2_ms,
                    "turnCompletedAtMs": t2_ms + 2000,
                    "error": { "source": "antigravity", "nativeMessage": "保留终态错误" },
                    "items": [
                        { "id": "u2", "type": "userMessage", "sentAtMs": t2_ms, "content": [{ "type": "text", "text": "已完成轮次" }] }
                    ]
                }),
                json!({
                    "id": "agy-compact-turn-1",
                    "status": "interrupted",
                    "turnStartedAtMs": t3_ms,
                    "turnCompletedAtMs": t3_ms + 1000,
                    "items": [
                        { "id": "c1", "type": "contextCompaction", "source": "manual", "durationMs": 1000 }
                    ]
                }),
                json!({
                    "id": "agy-turn-rewound",
                    "status": "interrupted",
                    "turnStartedAtMs": t4_ms,
                    "items": [
                        { "id": "u4", "type": "userMessage", "sentAtMs": t4_ms, "content": [{ "type": "text", "text": "已回退中断轮" }] }
                    ]
                }),
            ],
        );

        let out = conv.sync_local_turns_with_spawns(parsed_turns, &[], &[], &rewound_turns);
        assert!(out.reverted, "被 /rewind 截断的中断轮次必须被移除而非回填");
        assert_eq!(conv.turns.len(), 3, "被 /rewind 的第 4 轮应被移除");
        assert_eq!(
            conv.turns[0]["items"].as_array().unwrap().len(),
            1,
            "_agyInheritedHistory 继承轮次绝不得被原生转录回填"
        );
        assert_eq!(
            conv.turns[1]["items"].as_array().unwrap().len(),
            1,
            "已 completed 的托管轮次绝不得被原生转录回填"
        );
        assert_eq!(
            conv.turns[1]["error"]["nativeMessage"], "保留终态错误",
            "已 completed 托管轮次的终态错误不得被篡改"
        );
        assert_eq!(
            conv.turns[2]["items"].as_array().unwrap().len(),
            1,
            "手动 /compact 轮次绝不得被原生转录篡改"
        );

        // 直接校验 is_recoverable_interrupted_managed_turn 谓词全边界。
        assert!(is_recoverable_interrupted_managed_turn(&json!({
            "id": "agy-turn-ok",
            "status": "interrupted",
            "items": [{ "id": "u", "type": "userMessage", "content": [{ "type": "text", "text": "hello" }] }]
        })));
        assert!(!is_recoverable_interrupted_managed_turn(&conv.turns[0]));
        assert!(!is_recoverable_interrupted_managed_turn(&conv.turns[1]));
        assert!(!is_recoverable_interrupted_managed_turn(&conv.turns[2]));
        assert!(!is_recoverable_interrupted_managed_turn(&json!({
            "id": "agy-turn-running",
            "status": "inProgress",
            "items": [{ "id": "u", "type": "userMessage", "content": [{ "type": "text", "text": "hello" }] }]
        })));
        assert!(!is_recoverable_interrupted_managed_turn(&json!({
            "id": "agy-local-turn-1",
            "status": "interrupted",
            "items": [{ "id": "u", "type": "userMessage", "content": [{ "type": "text", "text": "hello" }] }]
        })));
        assert!(!is_recoverable_interrupted_managed_turn(&json!({
            "id": "agy-turn-no-user",
            "status": "interrupted",
            "items": []
        })));
        // 用户主动点击“停止”正常结算（turnCompletedAtMs > 0 且无重启 localFallback）绝不放行回填，保住 AGY-003 编辑资格。
        assert!(!is_recoverable_interrupted_managed_turn(&json!({
            "id": "agy-turn-manual-stop",
            "status": "interrupted",
            "turnCompletedAtMs": 1_765_429_385_000u64,
            "error": Value::Null,
            "items": [{ "id": "u", "type": "userMessage", "content": [{ "type": "text", "text": "hello" }] }]
        })));
    }

    #[test]
    fn agy_016_backfill_edge_cases_error_order_display_status_tool_matching_and_wsl_clock_skew() {
        // 1) 末尾已有重启 error 项时，补入的思考/工具/正文必须落在末尾 error 之前，且未完结工具 displayStatus 收敛。
        let mut restart_turn = json!({
            "id": "agy-turn-err-order",
            "status": "interrupted",
            "turnStartedAtMs": 1_765_429_381_000u64,
            "error": {
                "source": "antigravity",
                "statusCodeSource": "localFallback",
                "message": "服务曾重启，请核对上下文后继续；未自动重发消息"
            },
            "items": [
                {
                    "id": "u-1",
                    "type": "userMessage",
                    "sentAtMs": 1_765_429_381_000u64,
                    "content": [{ "type": "text", "text": "排查问题" }]
                },
                {
                    "id": "agy-live-edit-failed",
                    "type": "dynamicToolCall",
                    "tool": "edit_file",
                    "status": "failed",
                    "arguments": { "Path": "E:/repo/src/lib.rs", "title": "edit_file" }
                },
                {
                    "id": "agy-live-read-2",
                    "type": "dynamicToolCall",
                    "tool": "read_file",
                    "status": "completed",
                    "arguments": { "Path": "E:/repo/src/lib.rs", "StartLine": 100, "EndLine": 150 }
                },
                {
                    "id": "agy-restart-err-item",
                    "type": "error",
                    "message": "服务曾重启，请核对上下文后继续；未自动重发消息"
                }
            ]
        });
        let native_turn = json!({
            "id": "agy-local-turn-1",
            "status": "completed",
            "turnStartedAtMs": 1_765_429_381_000u64,
            "items": [
                {
                    "id": "agy-local-user-1",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "排查问题" }]
                },
                {
                    "id": "agy-local-file-1",
                    "type": "fileChange",
                    "status": "failed",
                    "changes": [{ "path": "E:\\repo\\src\\lib.rs", "kind": "update" }]
                },
                {
                    "id": "agy-local-read-1",
                    "type": "dynamicToolCall",
                    "tool": "read_file",
                    "status": "completed",
                    "arguments": { "Path": "E:/repo/src/lib.rs", "StartLine": 1, "EndLine": 50 }
                },
                {
                    "id": "agy-local-read-2",
                    "type": "dynamicToolCall",
                    "tool": "read_file",
                    "status": "completed",
                    "arguments": { "Path": "E:/repo/src/lib.rs", "StartLine": 100, "EndLine": 150 }
                },
                {
                    "id": "agy-local-cmd-live",
                    "type": "commandExecution",
                    "command": "cargo check",
                    "status": "inProgress",
                    "displayStatus": "inProgress"
                },
                {
                    "id": "agy-local-sub-stale",
                    "type": "collabAgentToolCall",
                    "displayName": "research",
                    "status": "completed",
                    "displayStatus": "active",
                    "arguments": { "Prompt": "probe" }
                },
                {
                    "id": "agy-local-msg-1",
                    "type": "agentMessage",
                    "status": "completed",
                    "text": "已定位根因。"
                }
            ]
        });
        let mut own = vec![Arc::new(restart_turn.clone())];
        assert!(backfill_interrupted_managed_turns_from_transcript(
            &mut own,
            std::slice::from_ref(&native_turn)
        ));
        restart_turn = (*own[0]).clone();
        let items = restart_turn["items"].as_array().unwrap();
        assert_eq!(
            items.last().unwrap()["id"],
            "agy-restart-err-item",
            "末尾重启 error 项必须留在补入步骤之后，不得时间线倒挂"
        );
        assert!(
            items.iter().all(|it| it["type"] != "fileChange"),
            "失败 edit_file 已以 dynamicToolCall 落盘时，不得重复补入 fileChange 卡片"
        );
        let read_starts: Vec<i64> = items
            .iter()
            .filter(|it| it["type"] == "dynamicToolCall" && it["tool"] == "read_file")
            .filter_map(|it| it["arguments"]["StartLine"].as_i64())
            .collect();
        assert_eq!(
            read_starts,
            vec![1, 100],
            "同路径不同行段 read_file 不得因 Path 短路误合并吞步"
        );
        let cmd = items
            .iter()
            .find(|it| it["id"] == "agy-local-cmd-live")
            .unwrap();
        assert_eq!(cmd["status"], "interrupted");
        assert_eq!(
            cmd["displayStatus"], "interrupted",
            "普通未完结工具的 displayStatus 必须同步收敛为终态"
        );
        let sub = items
            .iter()
            .find(|it| it["id"] == "agy-local-sub-stale")
            .unwrap();
        assert_eq!(
            sub["displayStatus"], "interrupted",
            "未确认受理的子代理即使 status=completed 且 displayStatus=active 也必须收敛"
        );
        assert!(
            !backfill_interrupted_managed_turns_from_transcript(
                &mut own,
                std::slice::from_ref(&native_turn)
            ),
            "二次回填必须严格幂等"
        );

        // 2) 空命令与空搜索查询不得仅凭空串相等误合并。
        assert!(!native_item_matches_existing(
            &json!({"id": "n1", "type": "commandExecution", "command": ""}),
            &json!({"id": "e1", "type": "commandExecution", "command": "  "}),
        ));
        assert!(!native_item_matches_existing(
            &json!({"id": "n2", "type": "webSearch", "query": ""}),
            &json!({"id": "e2", "type": "webSearch", "query": ""}),
        ));

        // 3) 相邻同文多轮在“第 1 轮未落盘 + 第 2 轮 WSL 1s 时钟滞后”下不得将第 2 轮回复串入第 1 轮。
        let t1_ms = 1_765_429_800_100u64;
        let t2_ms = 1_765_429_830_100u64;
        let mut two_turns = vec![
            Arc::new(json!({
                "id": "agy-turn-cont-1",
                "status": "interrupted",
                "turnStartedAtMs": t1_ms,
                "error": { "source": "antigravity", "statusCodeSource": "localFallback", "message": "服务曾重启" },
                "items": [{
                    "id": "u-c1",
                    "type": "userMessage",
                    "sentAtMs": t1_ms,
                    "content": [{ "type": "text", "text": "继续" }]
                }]
            })),
            Arc::new(json!({
                "id": "agy-turn-cont-2",
                "status": "completed",
                "turnStartedAtMs": t2_ms,
                "turnCompletedAtMs": t2_ms + 5_000,
                "items": [
                    {
                        "id": "u-c2",
                        "type": "userMessage",
                        "sentAtMs": t2_ms,
                        "content": [{ "type": "text", "text": "继续" }]
                    },
                    {
                        "id": "m-c2",
                        "type": "agentMessage",
                        "status": "completed",
                        "text": "仅属于第二轮的回复"
                    }
                ]
            })),
        ];
        let native_only_t2 = vec![json!({
            "id": "agy-local-turn-2",
            "status": "completed",
            "turnStartedAtMs": t2_ms - 1_100,
            "items": [
                {
                    "id": "agy-local-user-2",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "继续" }]
                },
                {
                    "id": "agy-local-msg-2",
                    "type": "agentMessage",
                    "status": "completed",
                    "text": "仅属于第二轮的回复"
                }
            ]
        })];
        assert!(
            !backfill_interrupted_managed_turns_from_transcript(&mut two_turns, &native_only_t2),
            "第 1 轮未落盘且第 2 轮存在 WSL 1s 时钟偏移时，绝不得把第 2 轮原生回复串入第 1 轮"
        );
        assert_eq!(two_turns[0]["items"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn agy_016_rework_reconciles_matched_interrupted_items_and_guards_tail_tool() {
        // 1) 场景 A：C-1 已落盘的 inProgress 工具/提问/思考/半截回复经重启归一化为 interrupted 后，
        //    原生转录中前序步骤已有后续完结进展，末尾仅存同批无完结证据的工具与未完结工具。
        let t1_ms = 1_765_430_100_000u64;
        let saved_turn = json!({
            "id": "agy-turn-reconcile-1",
            "status": "interrupted",
            "turnStartedAtMs": t1_ms,
            "error": {
                "source": "antigravity",
                "statusCodeSource": "localFallback",
                "message": "服务曾重启，请核对上下文后继续；未自动重发消息"
            },
            "items": [
                {
                    "id": "u-r1",
                    "type": "userMessage",
                    "sentAtMs": t1_ms,
                    "content": [{ "type": "text", "text": "执行完整检查" }]
                },
                {
                    "id": "agy-live-reason-1",
                    "type": "reasoning",
                    "status": "interrupted",
                    "displayStatus": "interrupted",
                    "content": ["先检查构建"]
                },
                {
                    "id": "agy-live-cmd-1",
                    "type": "commandExecution",
                    "command": "cargo check",
                    "status": "interrupted",
                    "displayStatus": "interrupted"
                },
                {
                    "id": "agy-live-edit-failed",
                    "type": "dynamicToolCall",
                    "tool": "edit_file",
                    "status": "failed",
                    "arguments": { "Path": "E:/repo/src/a.rs", "title": "edit_file" }
                },
                {
                    "id": "agy-live-ask-1",
                    "type": "dynamicToolCall",
                    "tool": "ask_question",
                    "status": "interrupted",
                    "displayStatus": "interrupted",
                    "arguments": { "questions": [{ "question": "继续？" }] }
                },
                {
                    "id": "agy-live-msg-1",
                    "type": "agentMessage",
                    "status": "interrupted",
                    "displayStatus": "interrupted",
                    "text": "已完成第一步"
                },
                {
                    "id": "agy-live-tail-batch-0",
                    "type": "commandExecution",
                    "command": "cargo test -p elves-core",
                    "status": "interrupted",
                    "displayStatus": "interrupted"
                },
                {
                    "id": "agy-restart-err-tail",
                    "type": "error",
                    "message": "服务曾重启，请核对上下文后继续；未自动重发消息"
                }
            ]
        });
        let native_turn = json!({
            "id": "agy-local-turn-r1",
            "status": "completed",
            "turnStartedAtMs": t1_ms,
            "items": [
                {
                    "id": "agy-local-user-r1",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "执行完整检查" }]
                },
                {
                    "id": "agy-local-thought-1",
                    "type": "reasoning",
                    "status": "completed",
                    "content": ["先检查构建，再验证核心测试"]
                },
                {
                    "id": "agy-local-tool-2-0",
                    "type": "commandExecution",
                    "command": "cargo check",
                    "status": "completed",
                    "isDaemon": true
                },
                {
                    "id": "agy-local-tool-3-0",
                    "type": "fileChange",
                    "status": "completed",
                    "changes": [{ "path": "E:/repo/src/a.rs", "kind": "update" }]
                },
                {
                    "id": "agy-local-tool-4-0",
                    "type": "dynamicToolCall",
                    "tool": "ask_question",
                    "status": "completed",
                    "arguments": { "questions": [{ "question": "继续？" }] },
                    "questionAnswers": [{ "question": "继续？", "answers": ["是"] }]
                },
                {
                    "id": "agy-local-msg-5",
                    "type": "agentMessage",
                    "status": "completed",
                    "phase": "final_answer",
                    "waveCompleted": true,
                    "waveDurationMs": 1200,
                    "text": "已完成第一步并核实全部结果。"
                },
                {
                    "id": "agy-local-tool-6-0",
                    "type": "commandExecution",
                    "command": "cargo test -p elves-core",
                    "status": "completed"
                },
                {
                    "id": "agy-local-tool-6-1",
                    "type": "commandExecution",
                    "command": "cargo test -p elves-harness",
                    "status": "inProgress",
                    "displayStatus": "inProgress"
                }
            ]
        });

        let mut own = vec![Arc::new(saved_turn)];
        assert!(backfill_interrupted_managed_turns_from_transcript(
            &mut own,
            std::slice::from_ref(&native_turn)
        ));
        let items = own[0]["items"].as_array().unwrap();
        assert_eq!(
            items.last().unwrap()["id"],
            "agy-restart-err-tail",
            "末尾重启 error 必须保持在最后"
        );
        let reason = items
            .iter()
            .find(|it| it["id"] == "agy-live-reason-1")
            .unwrap();
        assert_eq!(reason["status"], "completed");
        assert_eq!(reason["displayStatus"], "completed");
        assert_eq!(reason["content"][0], "先检查构建，再验证核心测试");

        let cmd1 = items
            .iter()
            .find(|it| it["id"] == "agy-live-cmd-1")
            .unwrap();
        assert_eq!(
            cmd1["status"], "completed",
            "有后续进展证据的前序工具应恢复 completed"
        );
        assert_eq!(cmd1["displayStatus"], "completed");
        assert_eq!(cmd1["isDaemon"], true);

        let edit_failed = items
            .iter()
            .find(|it| it["id"] == "agy-live-edit-failed")
            .unwrap();
        assert_eq!(
            edit_failed["status"], "failed",
            "实时失败编辑降级为 dynamicToolCall(failed) 绝不可被误升为 completed"
        );

        let ask = items
            .iter()
            .find(|it| it["id"] == "agy-live-ask-1")
            .unwrap();
        assert_eq!(ask["status"], "completed");
        assert_eq!(ask["displayStatus"], "completed");
        assert_eq!(ask["questionAnswers"][0]["answers"], json!(["是"]));

        let msg = items
            .iter()
            .find(|it| it["id"] == "agy-live-msg-1")
            .unwrap();
        assert_eq!(msg["status"], "completed");
        assert_eq!(msg["displayStatus"], "completed");
        assert_eq!(msg["text"], "已完成第一步并核实全部结果。");
        assert_eq!(msg["phase"], "final_answer");
        assert_eq!(msg["waveCompleted"], true);
        assert_eq!(msg["waveDurationMs"], 1200);

        // 同批次末尾工具（6-0 与 6-1 同属 step 6，无后续非错误进展也无 GENERIC 产物）不得被误升为 completed。
        let tail0 = items
            .iter()
            .find(|it| it["id"] == "agy-live-tail-batch-0")
            .unwrap();
        assert_eq!(
            tail0["status"], "interrupted",
            "位于原生最末批且无完结证据的工具必须维持 interrupted 不得误升"
        );
        let tail1 = items
            .iter()
            .find(|it| it["id"] == "agy-local-tool-6-1")
            .unwrap();
        assert_eq!(tail1["status"], "interrupted");
        assert_eq!(tail1["displayStatus"], "interrupted");

        assert!(
            !backfill_interrupted_managed_turns_from_transcript(
                &mut own,
                std::slice::from_ref(&native_turn)
            ),
            "二次同步必须严格幂等返回 false"
        );

        // 2) 场景 B：has_missing == false（无新增缺失条目，仅有已配对 interrupted 项需恢复状态/补全字段）时也必须返回 true 写回。
        let saved_no_missing = json!({
            "id": "agy-turn-reconcile-2",
            "status": "interrupted",
            "turnStartedAtMs": t1_ms + 60_000,
            "error": { "source": "antigravity", "statusCodeSource": "localFallback", "message": "服务曾重启" },
            "items": [
                {
                    "id": "u-r2",
                    "type": "userMessage",
                    "sentAtMs": t1_ms + 60_000,
                    "content": [{ "type": "text", "text": "核对纯文本状态恢复" }]
                },
                {
                    "id": "agy-live-ask-sole",
                    "type": "dynamicToolCall",
                    "tool": "ask_question",
                    "status": "interrupted",
                    "arguments": { "questions": [{ "question": "确认？" }] }
                },
                {
                    "id": "agy-live-msg-sole",
                    "type": "agentMessage",
                    "status": "interrupted",
                    "text": "完整回复文本"
                }
            ]
        });
        let native_no_missing = json!({
            "id": "agy-local-turn-r2",
            "status": "completed",
            "turnStartedAtMs": t1_ms + 60_000,
            "items": [
                {
                    "id": "agy-local-user-r2",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "核对纯文本状态恢复" }]
                },
                {
                    "id": "agy-local-tool-9-0",
                    "type": "dynamicToolCall",
                    "tool": "ask_question",
                    "status": "completed",
                    "arguments": { "questions": [{ "question": "确认？" }] },
                    "questionAnswers": [{ "question": "确认？", "answers": ["确认"] }]
                },
                {
                    "id": "agy-local-msg-9",
                    "type": "agentMessage",
                    "status": "completed",
                    "text": "完整回复文本"
                }
            ]
        });
        let mut own2 = vec![Arc::new(saved_no_missing)];
        assert!(
            backfill_interrupted_managed_turns_from_transcript(
                &mut own2,
                std::slice::from_ref(&native_no_missing)
            ),
            "无缺失新条目但有已配对项状态/字段恢复时必须返回 true 触发写回"
        );
        assert_eq!(own2[0]["items"][1]["status"], "completed");
        assert_eq!(own2[0]["items"][2]["status"], "completed");
        assert!(
            !backfill_interrupted_managed_turns_from_transcript(
                &mut own2,
                std::slice::from_ref(&native_no_missing)
            ),
            "场景 B 二次同步必须严格幂等返回 false"
        );
    }

    #[test]
    fn agy_016_rework_forward_delay_not_stolen_by_subsequent_same_text_turn_and_ended_turn_excluded()
     {
        // 1) 第 1 轮“继续”于 t=100s 发送、原生于 t=103s（正常正向延迟 3s）落盘后中断；
        //    第 2 轮“继续”于 t=105s 发送尚未落盘：103s 记录必须 100% 归属第 1 轮，不得被第 2 轮反向抢槽。
        let t1 = 1_765_431_100_000u64;
        let t2 = t1 + 5_000;
        let mut turns = vec![
            Arc::new(json!({
                "id": "agy-turn-fwd-1",
                "status": "interrupted",
                "turnStartedAtMs": t1,
                "error": { "source": "antigravity", "statusCodeSource": "localFallback", "message": "服务曾重启" },
                "items": [{
                    "id": "u-f1",
                    "type": "userMessage",
                    "sentAtMs": t1,
                    "content": [{ "type": "text", "text": "继续" }]
                }]
            })),
            Arc::new(json!({
                "id": "agy-turn-fwd-2",
                "status": "interrupted",
                "turnStartedAtMs": t2,
                "error": { "source": "antigravity", "statusCodeSource": "localFallback", "message": "服务曾重启" },
                "items": [{
                    "id": "u-f2",
                    "type": "userMessage",
                    "sentAtMs": t2,
                    "content": [{ "type": "text", "text": "继续" }]
                }]
            })),
        ];
        let native_t1 = vec![json!({
            "id": "agy-local-fwd-1",
            "status": "completed",
            "turnStartedAtMs": t1 + 3_000,
            "items": [
                {
                    "id": "agy-local-u-f1",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "继续" }]
                },
                {
                    "id": "agy-local-m-f1",
                    "type": "agentMessage",
                    "status": "completed",
                    "text": "第一轮正向延迟 3s 的真实回复"
                }
            ]
        })];
        let matched = match_usage_turns(&turns, &native_t1, true);
        assert_eq!(
            matched.get(&0),
            Some(&vec![0]),
            "t1+3s 正常正向延迟记录必须归属第 1 轮，不得被 t1+5s 第 2 轮反向抢槽: {matched:?}"
        );
        assert!(matched.get(&1).is_none());
        assert!(backfill_interrupted_managed_turns_from_transcript(
            &mut turns, &native_t1
        ));
        assert_eq!(turns[0]["items"].as_array().unwrap().len(), 2);
        assert_eq!(turns[0]["items"][1]["text"], "第一轮正向延迟 3s 的真实回复");
        assert_eq!(
            turns[1]["items"].as_array().unwrap().len(),
            1,
            "第 2 轮未落盘时绝不得被第 1 轮原生记录污染"
        );

        // 2) 已明确结束（turnCompletedAtMs > 0）的旧轮绝不吸收在其结束后才写入的新原生输入。
        let e1_start = 1_765_432_200_000u64;
        let e1_end = e1_start + 4_000;
        let e2_start = e1_start + 8_000;
        let ended_turns = vec![
            Arc::new(json!({
                "id": "agy-turn-ended-1",
                "status": "completed",
                "turnStartedAtMs": e1_start,
                "turnCompletedAtMs": e1_end,
                "items": [{
                    "id": "u-e1",
                    "type": "userMessage",
                    "sentAtMs": e1_start,
                    "content": [{ "type": "text", "text": "继续" }]
                }]
            })),
            Arc::new(json!({
                "id": "agy-turn-ended-2",
                "status": "completed",
                "turnStartedAtMs": e2_start,
                "turnCompletedAtMs": e2_start + 3_000,
                "items": [{
                    "id": "u-e2",
                    "type": "userMessage",
                    "sentAtMs": e2_start,
                    "content": [{ "type": "text", "text": "继续" }]
                }]
            })),
        ];
        // 原生记录发生在 e1 结束 2s 后、e2 启动前 2s（at = e1_end + 2s = e2_start - 2s）。
        let native_after_e1 = vec![json!({
            "id": "agy-local-e2",
            "status": "completed",
            "turnStartedAtMs": e1_end + 2_000,
            "items": [{
                "id": "agy-local-u-e2",
                "type": "userMessage",
                "content": [{ "type": "text", "text": "继续" }]
            }]
        })];
        let matched_ended = match_usage_turns(&ended_turns, &native_after_e1, true);
        assert_eq!(
            matched_ended.get(&1),
            Some(&vec![0]),
            "已结算结束于 e1_end 的第 1 轮不得吸收 e1_end+2s 的新原生输入: {matched_ended:?}"
        );
        assert!(matched_ended.get(&0).is_none());
    }

    #[test]
    fn agy_016_rework2_commentary_uncovered_tail_unverified_and_unaccepted_subagent() {
        let t1_ms = 1_765_433_100_000u64;
        // 1) commentary 不得被写入 waveCompleted/waveDurationMs；未被原生覆盖的 interrupted 消息不得被写入 final_answer/waveCompleted；
        //    C-1 已落盘的未受理 collabAgentToolCall(status=interrupted, displayStatus=active) 不得被误升 completed 且须原地收敛 displayStatus。
        let saved_turn = json!({
            "id": "agy-turn-rw2-1",
            "status": "interrupted",
            "turnStartedAtMs": t1_ms,
            "error": { "source": "antigravity", "statusCodeSource": "localFallback", "message": "服务曾重启" },
            "items": [
                {
                    "id": "u-rw2-1",
                    "type": "userMessage",
                    "sentAtMs": t1_ms,
                    "content": [{ "type": "text", "text": "执行二轮核对" }]
                },
                {
                    "id": "agy-msg-comm",
                    "type": "agentMessage",
                    "status": "interrupted",
                    "phase": "commentary",
                    "text": "先看日志"
                },
                {
                    "id": "agy-sub-unaccepted",
                    "type": "collabAgentToolCall",
                    "displayName": "research",
                    "status": "interrupted",
                    "displayStatus": "active",
                    "arguments": { "Prompt": "scan" }
                },
                {
                    "id": "agy-msg-uncovered",
                    "type": "agentMessage",
                    "status": "interrupted",
                    "text": "本地流式已经收到比紧凑截断更完整的正文内容"
                }
            ]
        });
        let native_turn = json!({
            "id": "agy-local-rw2-1",
            "status": "completed",
            "turnStartedAtMs": t1_ms,
            "items": [
                {
                    "id": "agy-local-u-rw2-1",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "执行二轮核对" }]
                },
                {
                    "id": "agy-local-msg-comm",
                    "type": "agentMessage",
                    "status": "completed",
                    "phase": "final_answer",
                    "waveCompleted": true,
                    "waveDurationMs": 880,
                    "text": "先看日志并确认细节"
                },
                {
                    "id": "agy-local-tool-10-0",
                    "type": "collabAgentToolCall",
                    "displayName": "research",
                    "status": "completed",
                    "displayStatus": "active",
                    "arguments": { "Prompt": "scan" }
                },
                {
                    "id": "agy-msg-uncovered",
                    "type": "agentMessage",
                    "status": "completed",
                    "phase": "final_answer",
                    "waveCompleted": true,
                    "waveDurationMs": 1500,
                    "text": "本地流式已经收到"
                },
                {
                    "id": "agy-local-tool-12-0",
                    "type": "commandExecution",
                    "command": "cargo test --lib",
                    "status": "completed"
                },
                {
                    "id": "agy-local-goal-12",
                    "type": "goalCompleted",
                    "outcome": "completed"
                }
            ]
        });

        let mut own = vec![Arc::new(saved_turn)];
        assert!(backfill_interrupted_managed_turns_from_transcript(
            &mut own,
            std::slice::from_ref(&native_turn)
        ));
        let items = own[0]["items"].as_array().unwrap();
        let comm = items.iter().find(|it| it["id"] == "agy-msg-comm").unwrap();
        assert_eq!(comm["status"], "completed");
        assert_eq!(comm["phase"], "commentary");
        assert!(
            comm.get("waveCompleted").is_none() && comm.get("waveDurationMs").is_none(),
            "phase=commentary 绝不得被污染写入 waveCompleted/waveDurationMs: {comm}"
        );

        let sub = items
            .iter()
            .find(|it| it["id"] == "agy-sub-unaccepted")
            .unwrap();
        assert_eq!(
            sub["status"], "interrupted",
            "未受理 collabAgentToolCall 绝不得误升 completed: {sub}"
        );
        assert_eq!(
            sub["displayStatus"], "interrupted",
            "未受理 collabAgentToolCall 残留 displayStatus=active 必须原地收敛为 interrupted: {sub}"
        );

        let uncovered = items
            .iter()
            .find(|it| it["id"] == "agy-msg-uncovered")
            .unwrap();
        assert_eq!(uncovered["status"], "interrupted");
        assert!(
            uncovered.get("phase").is_none() && uncovered.get("waveCompleted").is_none(),
            "未被原生覆盖的消息不得被污染写入 final_answer/waveCompleted: {uncovered}"
        );

        // 末尾未匹配工具仅在同一步后随 agy-local-goal-12（无后续更晚步骤也无 GENERIC 产物），不得以 completed 插入。
        let tail_cmd = items
            .iter()
            .find(|it| it["id"] == "agy-local-tool-12-0")
            .unwrap();
        assert_eq!(
            tail_cmd["status"], "interrupted",
            "真实 transcript_parser 默认 completed 的原生末尾无完结证据工具必须收敛为 interrupted: {tail_cmd}"
        );

        assert!(
            !backfill_interrupted_managed_turns_from_transcript(
                &mut own,
                std::slice::from_ref(&native_turn)
            ),
            "二次同步必须严格幂等"
        );
    }
}
