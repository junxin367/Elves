use super::*;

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

/// 供定时任务创建/编辑前置校验 Antigravity 提示词：拦截空 `/goal` 及不支持的 `clear/pause/resume/edit` 子命令。
pub(crate) fn validate_goal_control_prompt(prompt: &str) -> Result<(), ApiError> {
    if let Some(arg) = strip_leading_goal_command(prompt)
        && is_unsupported_goal_control_word(arg)
    {
        return Err(ApiError::new(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
    }
    Ok(())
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
    if matches!(parse_antigravity_goal_prompt(payload), Some(AgyGoalCommand::Set(_))) {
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
    let clean_prompt = crate::queue_input::prompt(payload)
        .as_str()
        .unwrap_or("");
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
    let is_goal = matches!(parse_antigravity_goal_prompt(payload), Some(AgyGoalCommand::Set(_)));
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
    let raw_input = crate::queue_input::prompt(payload).as_str().unwrap_or("").trim();
    let objective = strip_leading_goal_command(raw_input).unwrap_or(raw_input);
    if objective.is_empty() {
        return Err(error(400, "Antigravity 原生目标需要填写目标描述"));
    }
    if is_unsupported_goal_control_word(objective) {
        return Err(error(400, AGY_GOAL_UNSUPPORTED_CONTROL_MSG));
    }
    let raw_dispatch = payload["prompt"].as_str().unwrap_or(raw_input).trim();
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

/// 构造 Antigravity 单轮运行态只读目标视图（不编造 iterations / tokenBudget / timeUsedSeconds）。
pub(super) fn build_antigravity_turn_goal(objective: &str, now: u64) -> Value {
    json!({
        "objective": objective,
        "status": "active",
        "createdAt": now,
        "updatedAt": now,
        "source": "antigravity",
    })
}

pub(super) fn normalize_path_key(path: &str) -> String {
    let trimmed = path.trim().replace('/', "\\");
    let trimmed = trimmed.trim_end_matches('\\');
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_owned()
    }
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

pub(super) fn is_inherited_turn(turn: &Value) -> bool {
    turn["_agyInheritedHistory"] == true
}

/// 为“分支到新聊天”准备继承历史轮次：标记 `_agyInheritedHistory: true` 并清理运行期瞬态键，
/// 防止后续新会话独立 `transcript.jsonl` 覆写继承历史，或将继承末轮误判为可 `/rewind` 目标。
pub(super) fn prepare_inherited_turns(source_turns: &[Value]) -> Vec<Value> {
    source_turns
        .iter()
        .map(|turn| {
            let mut copy = turn.clone();
            if let Some(obj) = copy.as_object_mut() {
                obj.insert("_agyInheritedHistory".into(), json!(true));
                obj.remove("_stopRequested");
                obj.remove("_pendingUserItem");
                obj.remove("_pendingPrompts");
                obj.remove("_sessionMissing");
                obj.remove("_sideBoundaryInjected");
                obj.remove("_sideBoundarySteeringId");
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

/// 与 Codex 分支标题编号规则保持一致：同一基础标题从 `(2)` 递增，总长最多 60 字符（含省略号与编号）。
pub(super) fn antigravity_fork_title(base: &str, existing_titles: &[String]) -> String {
    for number in 2.. {
        let suffix = format!(" ({number})");
        let remaining = 60_usize.saturating_sub(suffix.chars().count());
        let prefix = if base.chars().count() > remaining {
            format!(
                "{}…",
                base.chars()
                    .take(remaining.saturating_sub(1))
                    .collect::<String>()
            )
        } else {
            base.to_owned()
        };
        let title = format!("{prefix}{suffix}");
        if !existing_titles.iter().any(|existing| existing == &title) {
            return title;
        }
    }
    unreachable!()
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
    turns
        .iter()
        .map(external_turn_latest_ms)
        .max()
        .unwrap_or(0)
}

pub(super) fn user_message_text(item: &Value) -> String {
    item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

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
            // 外部轮次的 id 按步骤号生成，回退后同一步骤号会被新输入复用，必须连文本与起始时间一并核对。
            let text = parsed_turn_user_text(saved);
            let start = turn_start_ms(saved);
            return parsed_turns.iter().rposition(|pt| {
                pt["id"] == saved["id"]
                    && parsed_turn_user_text(pt) == text
                    && turn_start_ms(pt) == start
            });
        }
        return parsed_turns
            .iter()
            .rposition(|pt| pt["id"] == saved["id"]);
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
            let text = user_message_text(item);
            if text.is_empty() {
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
                parsed_turn_user_text(pt).as_deref() == Some(text.as_str()) && {
                    let ts = turn_start_ms(pt);
                    ts > 0 && ts >= win_start && ts <= win_end
                }
            }) {
                return Some(idx);
            }
        }
    }
    if allow_step_fallback && let Some(last_step) = saved["_acpUsage"]["lastStepIndex"].as_u64() {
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
pub(super) fn find_external_tail_start(prefix: &[Value], parsed_turns: &[Value]) -> Option<usize> {
    if parsed_turns.is_empty() {
        return None;
    }
    let current: Vec<&Value> = prefix
        .iter()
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
            if let Some(last_step) = saved["_acpUsage"]["lastStepIndex"].as_u64() {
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
pub(super) fn match_usage_turns(
    saved_turns: &[Value],
    parsed_turns: &[Value],
    include_empty_native: bool,
) -> BTreeMap<usize, Vec<usize>> {
    let mut inputs: HashMap<String, Vec<(u64, usize)>> = HashMap::new();
    for (index, turn) in saved_turns.iter().enumerate() {
        if is_inherited_turn(turn) {
            continue;
        }
        for item in turn["items"].as_array().into_iter().flatten().filter(|i| i["type"] == "userMessage") {
            let at = item["sentAtMs"].as_u64().or_else(|| turn["turnStartedAtMs"].as_u64())
                .or_else(|| turn["createdAt"].as_u64()).unwrap_or(0);
            if at == 0 { continue; }
            let text = item["content"].as_array().into_iter().flatten()
                .filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n").trim().to_owned();
            // 原生 created_at 精度为秒；同秒相同文本若对应多个轮次则保持未知，不串用。
            inputs.entry(crate::hash(&text)).or_default().push((at / 1000 * 1000, index));
        }
    }
    // 预计算每个托管轮次的前序/后继有效起始秒（跳过 turnStartedAtMs == 0 的缺时间戳轮次，避免误封杀前序轮）。
    let prev_saved_sec = |index: usize| -> Option<u64> {
        saved_turns[..index]
            .iter()
            .rev()
            .find_map(|t| t["turnStartedAtMs"].as_u64().filter(|&ms| ms > 0))
            .map(|ms| ms / 1000 * 1000)
    };
    let next_saved_sec = |index: usize| -> Option<u64> {
        saved_turns[index + 1..]
            .iter()
            .find_map(|t| t["turnStartedAtMs"].as_u64().filter(|&ms| ms > 0))
            .map(|ms| ms / 1000 * 1000)
    };
    // 为每个同指纹托管输入槽位记录占用标记，实现保序分配：
    // 1) 优先未占用正向槽（*start <= at 且延迟 <= 2 分钟、不越过下一有效轮）；
    // 2) 否则优先未占用负向槽（at < *start 且 <= 10 秒 WSL 滞后、不早于前序有效轮、不越过下一有效轮）；
    // 3) 兜底已占用正向槽（仅当不落入任何未占用后继同文槽的 10 秒负向容差时），兼顾单轮重复输入与 WSL 连续同文不串账。
    let mut used_slots: HashMap<String, Vec<bool>> = inputs
        .iter()
        .map(|(fp, list)| (fp.clone(), vec![false; list.len()]))
        .collect();
    let mut matched: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (native_index, native) in parsed_turns.iter().enumerate() {
        let at = native["turnStartedAtMs"].as_u64().unwrap_or(0);
        if at == 0 { continue; }
        // 统计缓存只保留输入指纹，完整历史读取仍使用原生正文；不在 2 秒热路径长期复制用户消息。
        let fingerprint = native["_metricsUserHash"].as_str().map(str::to_owned).unwrap_or_else(|| {
            let text = native["items"].as_array().into_iter().flatten()
                .find(|i| i["type"] == "userMessage")
                .and_then(|i| i["content"].as_array())
                .map(|parts| parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n"))
                .unwrap_or_default();
            crate::hash(text.trim())
        });
        let Some(candidates) = inputs.get(&fingerprint) else { continue };
        let used = used_slots.get_mut(&fingerprint).unwrap();

        let forward_ok = |start: u64, index: usize| -> bool {
            start <= at
                && at.saturating_sub(start) <= 120_000
                && next_saved_sec(index).is_none_or(|next| at < next)
        };
        let backward_ok = |start: u64, index: usize| -> bool {
            at < start
                && start.saturating_sub(at) <= 10_000
                && prev_saved_sec(index).is_none_or(|prev| at >= prev)
                && next_saved_sec(index).is_none_or(|next| at < next)
        };

        let chosen_start = candidates
            .iter()
            .enumerate()
            .filter(|(slot, (start, index))| !used[*slot] && forward_ok(*start, *index))
            .map(|(_, (start, _))| *start)
            .max()
            .or_else(|| {
                candidates
                    .iter()
                    .enumerate()
                    .filter(|(slot, (start, index))| !used[*slot] && backward_ok(*start, *index))
                    .map(|(_, (start, _))| *start)
                    .min()
            })
            .or_else(|| {
                candidates
                    .iter()
                    .filter(|(start, index)| forward_ok(*start, *index))
                    .map(|(start, _)| *start)
                    .max()
            });
        let Some(chosen_start) = chosen_start else { continue };
        let owners: HashSet<_> = candidates
            .iter()
            .filter(|(start, _)| *start == chosen_start)
            .map(|(_, index)| *index)
            .collect();
        if owners.len() == 1 {
            // 无论是否导出空用量原生轮，统一标记其占用的托管输入槽位，
            // 确保 sync_turn_usage_from_transcript 与 reconciled_session_usage 的保序归属完全一致。
            if let Some(slot) = candidates
                .iter()
                .enumerate()
                .position(|(slot, (start, _))| *start == chosen_start && !used[slot])
            {
                used[slot] = true;
            }
            if include_empty_native || native["_acpUsage"].is_object() {
                matched.entry(*owners.iter().next().unwrap()).or_default().push(native_index);
            }
        }
    }
    matched
}

pub(super) fn usage_can_lead_transcript(turn: &Value) -> bool {
    let usage = &turn["_acpUsage"];
    if usage["source"] == "transcript" || usage["source"] == "usage-update"
        || usage["promptScope"] == "unknown" { return false; }
    let inputs = turn["items"].as_array().into_iter().flatten()
        .filter(|i| i["type"] == "userMessage").count();
    inputs == 1 && (turn["status"] == "inProgress"
        || (usage["source"] == "prompt" && usage["promptScope"] == "single" && usage["turnId"] == turn["id"]))
}

pub(super) fn sync_turn_usage_from_transcript(saved_turns: &mut [Value], parsed_turns: &[Value]) {
    for (index, native_indices) in match_usage_turns(saved_turns, parsed_turns, false) {
        let turn = &mut saved_turns[index];
        let mut incoming = transcript_metrics::combine(&native_indices.iter()
            .map(|i| parsed_turns[*i]["_acpUsage"].clone()).collect::<Vec<_>>());
        let previous = &turn["_acpUsage"];
        if usage_can_lead_transcript(turn)
            && let Some(previous_total) = transcript_metrics::total(previous)
            && transcript_metrics::total(&incoming).is_none_or(|total| total < previous_total) {
            continue;
        }
        if let (Some(tokens), Some(started)) = (incoming["lastStepTokens"].as_u64(), incoming["lastObservedAtMs"].as_u64()) {
            if let Some(at) = turn["_acpUsageObservations"].as_array().into_iter().flatten()
                .rev().find(|o| o["tokens"] == tokens && o["atMs"].as_u64().is_some_and(|at| at >= started.saturating_add(1000)))
                .and_then(|o| o["atMs"].as_u64()) {
                // 只在用量一致且排除秒级时间歧义时采用真实通知时间；created_at 是请求开始时间，不当作响应完成时间。
                incoming["lastResponseObservedAtMs"] = json!(at);
            }
        }
        turn["_acpUsage"] = incoming;
    }
}

/// 多轮会话原位 `/rewind` 截断末轮后，从剩余有效前缀恢复末步上下文占用与步号水位：
/// - 保留既有同模型原生 `modelContextWindow` 与来源；
/// - 若剩余前缀最后一步之后存在自动/手动压缩项（`contextCompaction`），保守返回空值避免展示压缩前旧上下文。
pub(super) fn restore_prefix_token_usage_after_rewind(
    remaining_turns: &[Value],
    existing_usage: &Value,
    fallback_model: &str,
) -> (Option<u64>, Value) {
    let mut found: Option<(usize, u64, Option<u64>, String)> = None;
    for (idx, turn) in remaining_turns.iter().enumerate().rev() {
        if let Some(usage) = turn.get("_acpUsage").filter(|v| v.is_object())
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
    let tail_has_compaction = remaining_turns[turn_idx..].iter().enumerate().any(|(rel, turn)| {
        let Some(items) = turn["items"].as_array() else {
            return false;
        };
        if rel > 0 {
            return items.iter().any(|item| item["type"] == "contextCompaction");
        }
        items.last().is_some_and(|item| item["type"] == "contextCompaction")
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
pub(super) fn reconciled_session_usage(saved_turns: &[Value], snapshot: &transcript_metrics::Snapshot) -> Value {
    let mut replaced = HashSet::new();
    let mut usages = Vec::new();
    // 纳入 USER_INPUT 已落盘但 PLANNER_RESPONSE 尚未刷盘的原生轮次，避免已确认的 PromptResponse.usage 被遗漏而出现 turnTokens > totalTokens。
    for (index, native_indices) in match_usage_turns(saved_turns, &snapshot.turns, true) {
        let usage = &saved_turns[index]["_acpUsage"];
        if usage_can_lead_transcript(&saved_turns[index]) && transcript_metrics::total(usage).is_some() {
            replaced.extend(native_indices);
            usages.push(usage.clone());
        }
    }
    for (index, turn) in snapshot.turns.iter().enumerate() {
        if !replaced.contains(&index) && turn["_acpUsage"].is_object() {
            usages.push(turn["_acpUsage"].clone());
        }
    }
    if snapshot.unassigned_usage.is_object() {
        usages.push(snapshot.unassigned_usage.clone());
    }
    transcript_metrics::combine(&usages)
}

/// 剥离推送给前端的 item 中的全部内部 `_` 前缀控制与元数据键（与 `displayed_turn` 保持一致），
/// 防止 `_agyExternalMedia`（含 `sourceNativeId`）、`_namingPrompt`、`_quoteTitleSource` 等外泄到前端与 SSE。
pub(super) fn sanitize_emitted_item(mut item: Value) -> Value {
    if let Some(obj) = item.as_object_mut() {
        obj.retain(|key, _| !key.starts_with('_'));
    }
    item
}

/// 剥离内部投影字段并将 `_agySubagentNativeId` 装饰为前端可点击的 `agentThreadId`（同步防自引用）。
pub(super) fn decorate_emitted_item(thread_id: &str, parent_native_id: &str, item: Value) -> Value {
    let subagent_native = item
        .get("_agySubagentNativeId")
        .and_then(Value::as_str)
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
pub(super) fn sync_turn_question_answers_from_transcript(saved_turns: &mut [Value], parsed_turns: &[Value]) {
    let turn_user_text = |turn: &Value| -> String {
        turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|i| i["type"] == "userMessage")
            .and_then(|i| i["content"].as_array())
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
                    .trim()
                    .to_owned()
            })
            .unwrap_or_default()
    };
    let mut parsed_cursor = 0usize;
    for saved in saved_turns.iter_mut() {
        let saved_user = turn_user_text(saved);
        if saved_user.is_empty() {
            continue;
        }
        let Some(offset) = parsed_turns[parsed_cursor..]
            .iter()
            .position(|pt| turn_user_text(pt) == saved_user)
        else {
            continue;
        };
        let parsed = &parsed_turns[parsed_cursor + offset];
        parsed_cursor += offset + 1;
        let native_answers: Vec<(Vec<String>, Value)> = parsed["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| {
                item["type"] == "dynamicToolCall"
                    && item["source"] == "antigravity"
                    && item["tool"] == "ask_question"
                    && item.get("questionAnswers").is_some_and(Value::is_array)
            })
            .filter_map(|item| {
                let answers = item["questionAnswers"].as_array()?;
                let titles = projection::extract_question_titles_from_answers(answers);
                (!titles.is_empty()).then(|| (titles, item["questionAnswers"].clone()))
            })
            .collect();
        if native_answers.is_empty() {
            continue;
        }
        let Some(saved_items) = saved["items"].as_array_mut() else {
            continue;
        };
        let mut used = vec![false; native_answers.len()];
        for item in saved_items.iter_mut() {
            if item["type"] != "dynamicToolCall"
                || item["source"] != "antigravity"
                || item["tool"] != "ask_question"
                || item["status"] != "completed"
                || item.get("questionAnswers").is_some_and(Value::is_array)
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
