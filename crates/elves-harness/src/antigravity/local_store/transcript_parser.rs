use elves_protocol_types::{ItemMut, TurnMut};

use super::*;

/// 解析 Antigravity `transcript.jsonl` / `transcript_full.jsonl` 内容为 Elves 轮次。
pub(crate) fn parse_transcript_jsonl(text: &str, native_id: &str) -> LocalTranscript {
    parse_transcript_jsonl_internal(text, native_id, None)
}

/// 统一判定追加写入的 `USER_INPUT` 是否属于官方 `/rewind` 后的步骤号倒退截断：
/// 多轮回退时 `step > 0` 必为原位回退分支；单轮 `step == 0` 仅当新记录时间戳严格晚于既有 `step == 0` 才截断，
/// 避免把重复的合成测试条目误裁掉。供 `local_store` 与 `transcript_metrics` 共同复用以保持口径一致。
pub(crate) fn is_user_input_rewind(
    step: u64,
    existing_ts_ms: Option<u64>,
    new_ts_ms: Option<u64>,
) -> bool {
    step > 0
        || match (existing_ts_ms, new_ts_ms) {
            (Some(old), Some(new)) => new > old,
            _ => false,
        }
}

/// 追加写入的 Antigravity JSONL 转录按官方 `/rewind` 拆分出的分支：`active` 为当前生效记录，
/// `rewound` 为每次回退截掉的失效尾部（按截断发生的先后排列，不含生效记录）。
pub(crate) struct TranscriptBranches {
    pub active: Vec<Option<(usize, Value)>>,
    pub rewound: Vec<Vec<Option<(usize, Value)>>>,
}

/// 从追加写入的 Antigravity JSONL 转录中收敛出当前生效分支：
/// 当官方 `/rewind` 回退后重新发送消息时，`transcript_full.jsonl` 会继续追加且新 `USER_INPUT` 的 `step_index`
/// 回到被回退的位置（`<=` 既有最大步骤号），此时截断掉该步骤号及之后的失效尾部记录，保留此前有效轮次与损坏行边界。
pub(crate) fn collect_active_transcript_rows(text: &str) -> Vec<Option<(usize, Value)>> {
    collect_transcript_branches(text).active
}

/// 与 `collect_active_transcript_rows` 同口径，同时保留被截掉的失效尾部，供 Harness 判定已保存轮次是否已被原生回退。
pub(crate) fn collect_transcript_branches(text: &str) -> TranscriptBranches {
    let mut rows: Vec<Option<(usize, Value)>> = Vec::new();
    let mut rewound: Vec<Vec<Option<(usize, Value)>>> = Vec::new();
    for (line_idx, raw) in text.lines().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            rows.push(None);
            continue;
        };
        if (entry["type"].as_str() == Some("USER_INPUT")
            || entry["source"].as_str() == Some("USER"))
            && let Some(step) = entry["step_index"].as_u64()
            && !matches!(
                classify_native_user_entry(&entry),
                NativeUserClassification::IgnoredEmpty
            )
            && let Some(cut_idx) = rows.iter().position(|row| {
                row.as_ref()
                    .and_then(|(_, e)| e["step_index"].as_u64())
                    .is_some_and(|existing| existing >= step)
            })
        {
            let existing_ts = rows[cut_idx]
                .as_ref()
                .and_then(|(_, e)| elves_core::rfc3339_field_ms(e, "created_at"));
            if is_user_input_rewind(
                step,
                existing_ts,
                elves_core::rfc3339_field_ms(&entry, "created_at"),
            ) {
                rewound.push(rows.split_off(cut_idx));
            }
        }
        rows.push(Some((line_idx, entry)));
    }
    TranscriptBranches {
        active: rows,
        rewound,
    }
}

pub(super) fn parse_transcript_jsonl_internal(
    text: &str,
    native_id: &str,
    subagent_parent_native_id: Option<&str>,
) -> LocalTranscript {
    let branches = collect_transcript_branches(text);
    let mut parsed = parse_transcript_rows(branches.active, native_id, subagent_parent_native_id);
    if subagent_parent_native_id.is_none() {
        // 失效分支按生效分支同一口径解析，只取轮次用于核对已保存轮次是否已被原生回退。
        parsed.rewound_turns = branches
            .rewound
            .into_iter()
            .flat_map(|rows| parse_transcript_rows(rows, native_id, None).turns)
            .collect();
    }
    parsed
}

pub(crate) fn is_canceled_step_status(status: &str) -> bool {
    matches!(status, "CANCELED" | "CANCELLED" | "INTERRUPTED")
}

/// Antigravity 原生 `GENERIC` 步骤的可消费终态/单步后台态分类（`local_store` 与 `subagents` 单一共享源）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GenericBatchStatus {
    Done,
    Error,
    Canceled,
    Running,
}

pub(crate) fn classify_generic_batch_status(status: &str) -> Option<GenericBatchStatus> {
    if is_canceled_step_status(status) {
        Some(GenericBatchStatus::Canceled)
    } else {
        match status {
            "DONE" => Some(GenericBatchStatus::Done),
            "ERROR" => Some(GenericBatchStatus::Error),
            // 原生后台 run_command 在转录中仅落一条 RUNNING，后续完成由 SYSTEM_MESSAGE 异步通知，
            // 必须消费其槽位以保持并行批次游标与后续工具/问答对齐。
            "RUNNING" => Some(GenericBatchStatus::Running),
            _ => None,
        }
    }
}

pub(crate) enum BatchStepConsume<'a, T> {
    Matched { slot: &'a T, exhausted: bool },
    DuplicateOrStale,
    Overflow,
}

/// 统一管理 `PLANNER_RESPONSE.tool_calls -> GENERIC` 批次游标推进器，
/// 由 `local_store` 与 `subagents` 共享，消除双套状态机游标/状态口径漂移。
/// 同时支持三种原生 `GENERIC(RUNNING)` 轨迹：
/// 1) 同一步 `step_index` 先 `RUNNING` 后 `DONE/ERROR/CANCELED`：原位复用对应槽位，不推进游标；
/// 2) 并行多工具交错 `step=2 RUNNING -> step=3 RUNNING -> step=2 DONE -> step=3 DONE`：按 `consumed` 记录完整追踪所有未终态槽位；
/// 3) 后台 `run_command` 仅落一条 `RUNNING` 后批次槽位已满且后续出现更晚步骤：返回 `Overflow` 以便调用方释放批次走兜底。
#[derive(Debug)]
pub(crate) struct TranscriptToolBatch<T> {
    pub(super) min_step: u64,
    pub(super) slots: Vec<T>,
    pub(super) cursor: usize,
    pub(super) consumed: Vec<(usize, u64, GenericBatchStatus)>,
}

impl<T> TranscriptToolBatch<T> {
    pub(crate) fn new(planner_step: u64, slots: Vec<T>) -> Option<Self> {
        (!slots.is_empty()).then_some(Self {
            min_step: planner_step.saturating_add(1),
            slots,
            cursor: 0,
            consumed: Vec::new(),
        })
    }

    pub(super) fn is_exhausted(&self) -> bool {
        self.cursor >= self.slots.len()
            && self
                .consumed
                .iter()
                .all(|(_, _, k)| *k != GenericBatchStatus::Running)
    }

    pub(crate) fn consume_step(
        &mut self,
        step_index: u64,
        kind: GenericBatchStatus,
    ) -> BatchStepConsume<'_, T> {
        if let Some(entry) = self
            .consumed
            .iter_mut()
            .find(|(_, prev_step, _)| *prev_step == step_index)
        {
            if entry.2 == GenericBatchStatus::Running && kind != GenericBatchStatus::Running {
                let slot_idx = entry.0;
                entry.2 = kind;
                let exhausted = self.is_exhausted();
                return BatchStepConsume::Matched {
                    slot: &self.slots[slot_idx],
                    exhausted,
                };
            }
            return BatchStepConsume::DuplicateOrStale;
        }
        if step_index < self.min_step {
            return BatchStepConsume::DuplicateOrStale;
        }
        if self.cursor >= self.slots.len() {
            return BatchStepConsume::Overflow;
        }
        let idx = self.cursor;
        self.cursor += 1;
        self.min_step = step_index.saturating_add(1);
        self.consumed.push((idx, step_index, kind));
        let exhausted = self.is_exhausted();
        BatchStepConsume::Matched {
            slot: &self.slots[idx],
            exhausted,
        }
    }

    pub(crate) fn consume_generic(
        &mut self,
        step_index: u64,
        source: &str,
        status: &str,
    ) -> Option<(BatchStepConsume<'_, T>, GenericBatchStatus)> {
        if !(source.is_empty() || source == "MODEL") {
            return None;
        }
        let kind = classify_generic_batch_status(status)?;
        Some((self.consume_step(step_index, kind), kind))
    }
}

pub(super) fn parse_transcript_rows(
    rows: Vec<Option<(usize, Value)>>,
    native_id: &str,
    subagent_parent_native_id: Option<&str>,
) -> LocalTranscript {
    let mut parser = TranscriptRowParser::new(native_id, subagent_parent_native_id);
    for row in rows {
        parser.observe_row(row);
    }
    parser.finish()
}

struct TranscriptRowParser<'a> {
    native_id: &'a str,
    subagent_parent_native_id: Option<&'a str>,
    turns: Vec<Value>,
    last_model: String,
    last_effort: String,
    // UI-002：全文与热读共用调用规范化；按真实 step 去重，迟到补正保留第一次确认的轮次归属。
    usage_calls: BTreeMap<u64, (usize, Value)>,
    usage_inputs: BTreeMap<u64, u64>,
    usage_complete: bool,
    notices: crate::antigravity::task_notices::TaskNotices,
    subagent_observer: crate::antigravity::subagents::SubagentObserver,
    origin: crate::antigravity::checkpoints::Origin,
    checkpoints: Vec<crate::antigravity::checkpoints::Checkpoint>,
    latest_checkpoint: Option<(u64, u64)>,
    // 记录每个工具槽位对应的 `(turn_idx, item_idx, is_untruncated_ask)`，
    // 复用共享 TranscriptToolBatch 游标推进器，既回填未截断 ask_question 答案，
    // 也精准处理 agy 1.5.22+ GENERIC(CANCELED) 中断与后台 run_command 的 GENERIC(RUNNING) 占位。
    pending_tool_batch: Option<TranscriptToolBatch<Option<(usize, usize, bool)>>>,
    current_wave_started_at_ms: Option<u64>,
}

impl<'a> TranscriptRowParser<'a> {
    fn new(native_id: &'a str, subagent_parent_native_id: Option<&'a str>) -> Self {
        Self {
            native_id,
            subagent_parent_native_id,
            turns: Vec::new(),
            last_model: String::new(),
            last_effort: String::new(),
            usage_calls: BTreeMap::new(),
            usage_inputs: BTreeMap::new(),
            usage_complete: true,
            notices: crate::antigravity::task_notices::TaskNotices::default(),
            subagent_observer: crate::antigravity::subagents::SubagentObserver::default(),
            origin: crate::antigravity::checkpoints::Origin::default(),
            checkpoints: Vec::new(),
            latest_checkpoint: None,
            pending_tool_batch: None,
            current_wave_started_at_ms: None,
        }
    }

    /// 解析单行转录记录并按类型分派，最后更新子智能体观察器。
    fn observe_row(&mut self, row: Option<(usize, Value)>) {
        let Some((line_idx, entry)) = row else {
            self.usage_complete = false;
            self.notices.interrupt();
            self.subagent_observer.interrupt();
            self.origin.invalidate_input();
            self.pending_tool_batch = None;
            return;
        };
        let step_index = entry["step_index"].as_u64().unwrap_or(line_idx as u64);
        let ts_ms = elves_core::rfc3339_field_ms(&entry, "created_at").unwrap_or(0);
        let entry_type = entry["type"].as_str().unwrap_or("");
        let source = entry["source"].as_str().unwrap_or("");
        let entry_status = entry["status"].as_str().unwrap_or("");
        if (entry_type == "USER_INPUT" || entry_type == "PLANNER_RESPONSE" || source == "USER")
            && !entry["step_index"].is_u64()
        {
            self.usage_complete = false;
        }
        if (entry_type == "USER_INPUT" || source == "USER")
            && entry["step_index"].is_u64()
            && matches!(
                classify_native_user_entry(&entry),
                NativeUserClassification::TurnInput { .. }
            )
        {
            self.usage_inputs.insert(step_index, ts_ms);
        }
        if entry_type == "PLANNER_RESPONSE"
            && ts_ms > 0
            && (self
                .usage_inputs
                .range(..step_index)
                .next_back()
                .is_some_and(|(_, at)| ts_ms < *at)
                || self
                    .usage_calls
                    .get(&step_index)
                    .and_then(|(_, u)| u["lastObservedAtMs"].as_u64())
                    .is_some_and(|at| ts_ms < at))
        {
            return;
        }
        let boundary = self.origin.observe(&entry);
        if let Some(crate::antigravity::checkpoints::Boundary::Update(update)) = &boundary
            && let Some(cp) = self
                .checkpoints
                .last_mut()
                .filter(|cp| cp.step == update.step)
        {
            cp.apply_update(update);
            if let Some(i) = self
                .turns
                .iter_mut()
                .rev()
                .filter_map(|t| t["items"].as_array_mut())
                .flat_map(|items| items.iter_mut().rev())
                .find(|i| i["nativeCheckpointStep"] == update.step)
            {
                *i = cp.item();
            }
        }

        self.notices.observe(
            self.native_id,
            &entry,
            &mut self.turns,
            &self.subagent_observer,
        );
        let observe_subagent = match entry_type {
            "SYSTEM_MESSAGE" if source == "SYSTEM" && self.subagent_parent_native_id.is_some() => {
                self.handle_subagent_system_message(&entry, step_index, ts_ms);
                true
            }
            "USER_INPUT" => self.handle_user_input(&entry, step_index, ts_ms, entry_status),
            "CHECKPOINT" => self.handle_checkpoint(&entry, step_index, ts_ms, boundary),
            "PLANNER_RESPONSE" => {
                self.handle_planner_response(&entry, step_index, ts_ms, entry_status);
                true
            }
            "ERROR_MESSAGE" => self.handle_error_message(&entry, step_index, ts_ms),
            "GENERIC" => {
                self.handle_generic_step(&entry, step_index, source);
                true
            }
            _ if source == "USER" => {
                self.handle_user_input(&entry, step_index, ts_ms, entry_status)
            }
            _ => true,
        };
        if observe_subagent {
            // 在当前步骤的轮次项落位后再观察子智能体生命周期，使 invoke_subagent 能在 GENERIC 回执或回信到达时就地升级。
            self.subagent_observer
                .observe(self.native_id, &entry, ts_ms, &mut self.turns);
        }
    }

    fn handle_subagent_system_message(&mut self, entry: &Value, step_index: u64, ts_ms: u64) {
        self.pending_tool_batch = None;
        // 子智能体详情视图：将所属父会话通过原生 SYSTEM_MESSAGE 派发的任务与续发指令投影为用户轮次。
        let allow_truncated = crate::antigravity::subagents::entry_content_truncated(entry);
        if let Some((env_ts, sender, body)) =
            crate::antigravity::subagents::parse_system_message_envelope(
                entry["content"].as_str().unwrap_or(""),
                allow_truncated,
            )
            && Some(sender.as_str()) == self.subagent_parent_native_id
            && !body.trim().is_empty()
        {
            let effective_ts = if ts_ms > 0 { ts_ms } else { env_ts };
            push_single_user_turn(
                &mut self.turns,
                step_index,
                effective_ts,
                "completed",
                &body,
            );
        }
    }

    fn handle_user_input(
        &mut self,
        entry: &Value,
        step_index: u64,
        ts_ms: u64,
        entry_status: &str,
    ) -> bool {
        self.pending_tool_batch = None;
        let NativeUserClassification::TurnInput {
            raw_user_text: user_text,
            identity,
        } = classify_native_user_entry(entry)
        else {
            return false;
        };
        let external_media = extract_native_external_media(entry, self.native_id);
        let mut content = Vec::new();
        if !user_text.is_empty() {
            content.push(json!({ "type": "text", "text": user_text }));
        }
        let mut user_item = json!({
            "type": "userMessage",
            "id": format!("agy-local-user-{step_index}"),
            "content": content,
        });
        if crate::antigravity::subagents::entry_content_truncated(entry) {
            ItemMut::new(&mut user_item).set_agy_content_truncated(true);
        }
        if !external_media.is_empty() {
            ItemMut::new(&mut user_item).set_agy_external_media(json!(external_media));
            ensure_external_media_content_mentions(&mut user_item);
        }
        if ts_ms > 0 {
            user_item["sentAtMs"] = json!(ts_ms);
        }
        let initial_turn_status = if is_canceled_step_status(entry_status) {
            "interrupted"
        } else {
            "completed"
        };
        let mut turn = json!({
            "id": format!("agy-local-turn-{step_index}"),
            "status": initial_turn_status,
            "createdAt": ts_ms,
            "completedAt": ts_ms,
            "turnStartedAtMs": ts_ms,
            "turnCompletedAtMs": ts_ms,
            "items": [user_item],
        });
        let mut turn_mut = TurnMut::new(&mut turn);
        turn_mut.set_native_request_timestamps(true);
        turn_mut.set_metrics_user_hash(identity.fingerprint);
        if let Some(real_step) = entry["step_index"].as_u64() {
            turn_mut.set_agy_fork_message_id(format!("step-{real_step}"));
        }
        self.current_wave_started_at_ms = (ts_ms > 0).then_some(ts_ms);
        self.turns.push(turn);
        true
    }

    fn handle_checkpoint(
        &mut self,
        entry: &Value,
        step_index: u64,
        ts_ms: u64,
        boundary: Option<crate::antigravity::checkpoints::Boundary>,
    ) -> bool {
        self.pending_tool_batch = None;
        // 无论自动压缩还是手动 /compact，仅当原生 CHECKPOINT 确认为 DONE 且具备明确 step_index 时
        // 记录最新检查点及其原生时间，供历史同步排除迟到的旧边界，
        // 避免失败/取消的压缩或缺失 step_index 的行（回退物理行号）误清空有效上下文环。
        if entry["status"].as_str() == Some("DONE")
            && let Some(cp_step) = entry["step_index"].as_u64()
        {
            self.latest_checkpoint = self.latest_checkpoint.max(Some((cp_step, ts_ms)));
        }
        let Some(boundary) = boundary else {
            return false;
        };
        if let crate::antigravity::checkpoints::Boundary::Automatic(cp) = boundary {
            // 用户要求在发生处看见自动压缩：已有轮次时插在前后内容之间，不另起一轮或挪到最终回复后。
            if self.turns.is_empty() {
                // 无用户气泡的原生系统会话，首个可见事件也按实际步骤显示。
                let mut turn = json!({
                    "id": format!("agy-local-turn-{step_index}"),
                    "status": "completed",
                    "createdAt": ts_ms,
                    "turnStartedAtMs": ts_ms,
                    "items": []
                });
                TurnMut::new(&mut turn).set_native_request_timestamps(true);
                self.turns.push(turn);
            }
            if let Some(items) = self
                .turns
                .last_mut()
                .and_then(|t| t["items"].as_array_mut())
            {
                items.push(cp.item());
            }
            self.checkpoints.push(cp);
            return false;
        }
        let summary_input = entry["input_tokens"]
            .as_u64()
            .zip(entry["cache_read_tokens"].as_u64())
            .and_then(|(a, b)| a.checked_add(b));
        let item_id = format!("agy-local-compact-{step_index}");
        let mut item = json!({
            "id": item_id,
            "type": "contextCompaction",
            "backend": "antigravity",
            "status": "completed",
            "completed": true,
            "source": "manual",
            "recordedAtMs": (ts_ms > 0).then_some(ts_ms),
            "remoteInlineEvent": true,
            "remoteCompactionLifecycle": true,
        });
        // 手动和自动同一口径：检查点是摘要调用用量，一个落盘时间也不是两个计时端点。
        if let Some(input) = summary_input {
            item["summaryInputTokens"] = json!(input);
        }
        if let Some(output) = entry["output_tokens"].as_u64() {
            item["summaryOutputTokens"] = json!(output);
        }
        if let Some(model_raw) = entry["model"]
            .as_str()
            .and_then(crate::compaction_facts::model)
        {
            crate::compaction_facts::set_model(
                &mut item,
                Some(&split_model_effort(model_raw).0),
                "native",
            );
        }
        if let Some(ms) = entry["duration_ms"].as_u64() {
            item["durationMs"] = json!(ms);
            item["compactionDurationSource"] = json!("native");
        }
        let mut turn = json!({
            "id": format!("agy-local-compact-turn-{step_index}"),
            "status": "completed",
            "createdAt": ts_ms,
            "completedAt": ts_ms,
            "turnStartedAtMs": ts_ms,
            "turnCompletedAtMs": ts_ms,
            "items": [item],
        });
        TurnMut::new(&mut turn).set_native_request_timestamps(true);
        self.turns.push(turn);
        true
    }

    fn handle_planner_response(
        &mut self,
        entry: &Value,
        step_index: u64,
        ts_ms: u64,
        entry_status: &str,
    ) {
        self.pending_tool_batch = None;
        let planner_canceled = is_canceled_step_status(entry_status);
        if let Some(model_raw) = entry["model"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let (base, effort) = split_model_effort(model_raw);
            self.last_model = base;
            if !effort.is_empty() {
                self.last_effort = effort;
            }
        }
        let call_usage = crate::antigravity::transcript_metrics::planner_usage(entry);

        let thinking = entry["thinking"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let content = entry["content"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let tool_calls = entry["tool_calls"]
            .as_array()
            .filter(|calls| !calls.is_empty());

        if self.turns.is_empty() {
            let mut turn = json!({
                "id": format!("agy-local-turn-{step_index}"),
                "status": if planner_canceled { "interrupted" } else { "completed" },
                "createdAt": ts_ms,
                "completedAt": ts_ms,
                "turnStartedAtMs": ts_ms,
                "turnCompletedAtMs": ts_ms,
                "items": [],
            });
            TurnMut::new(&mut turn).set_native_request_timestamps(true);
            self.current_wave_started_at_ms = (ts_ms > 0).then_some(ts_ms);
            self.turns.push(turn);
        } else if self.current_wave_started_at_ms.is_none() && ts_ms > 0 {
            self.current_wave_started_at_ms = Some(ts_ms);
        }
        let turn_idx = self.turns.len() - 1;
        if let Some(step) = entry["step_index"].as_u64() {
            let owner = self
                .usage_calls
                .get(&step)
                .map_or(turn_idx, |(owner, _)| *owner);
            self.usage_calls.insert(step, (owner, call_usage));
        } else {
            // 物理行号可以作为展示 ID，但不能冒充原生调用身份参与累计。
            self.usage_complete = false;
        }
        let Some(turn) = self.turns.last_mut() else {
            return;
        };
        // agy 1.5.28+ 按轮次 `session/fork` 使用 `step-<step_index>` 定位轮次终点，
        // 仅写入真实原生 `step_index`（绝不拿物理行号伪造）。
        if let Some(real_step) = entry["step_index"].as_u64() {
            TurnMut::new(turn).set_agy_fork_message_id(format!("step-{real_step}"));
        }
        // agy 1.5.22 起被取消/中断的 PLANNER_RESPONSE 会直接写入转录；
        // 还原为 `interrupted`，若后续同轮出现正常 `DONE` 的 PLANNER_RESPONSE 再恢复为 `completed`。
        if planner_canceled {
            turn["status"] = json!("interrupted");
        } else if entry_status.is_empty() || entry_status == "DONE" {
            turn["status"] = json!("completed");
        }
        if ts_ms > 0 {
            // PLANNER_RESPONSE.created_at 是请求开始时间，不能倒推首 Token 或实际完成时间。
            turn["completedAt"] = json!(ts_ms);
            turn["turnCompletedAtMs"] = json!(ts_ms);
        }
        let item_status = if planner_canceled {
            "interrupted"
        } else {
            "completed"
        };
        let mut latest_plan: Option<Vec<Value>> = None;
        if let Some(thought) = thinking
            && let Some(items) = turn["items"].as_array_mut()
        {
            items.push(json!({
                "id": format!("agy-local-thought-{step_index}"),
                "type": "reasoning",
                "summary": [],
                "content": [thought],
                "status": item_status,
            }));
        }
        // 对齐实时 ACP 流（projection.rs）：模型在同一生成步中先输出思考与过渡文本，再发起工具调用；
        // 先落位 agentMessage、再落位工具批次、最后落位终态 goalCompleted 事件，防止末步工具前的过渡语被误判为整轮最终主回复。
        // 同时按本步是否携带工具调用区分中间过程语（commentary）与无工具自然收尾的波次终态回复（final_answer + waveCompleted），
        // 防止后台任务/子代理唤醒同轮续跑时前序波次已完结的主回复被折入用时分组。
        let wave_completed = tool_calls.is_none()
            && !planner_canceled
            && (entry_status.is_empty() || entry_status == "DONE");
        let reply_phase = if tool_calls.is_some() {
            Some("commentary")
        } else if wave_completed {
            Some("final_answer")
        } else {
            None
        };
        let wave_duration_ms = if wave_completed {
            self.current_wave_started_at_ms
                .filter(|&start| start > 0 && ts_ms >= start)
                .map(|start| ts_ms - start)
        } else {
            None
        };
        let pending_goal_outcome = content.and_then(|reply| {
            append_planner_reply_message(
                turn,
                step_index,
                ts_ms,
                item_status,
                reply,
                reply_phase,
                wave_completed,
                wave_duration_ms,
            )
        });
        if wave_completed {
            self.current_wave_started_at_ms = None;
        }
        if let Some(calls) = tool_calls
            && let Some(items) = turn["items"].as_array_mut()
        {
            let tool_calls_truncated = entry["truncated_fields"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|field| field == "tool_calls"));
            // 单个 PLANNER_RESPONSE 可能同批发起多个工具调用（如 [update_steps, ask_question]），
            // 按原始顺序记录全部槽位，供后续 GENERIC 回填问答或标记被取消的工具。
            let mut batch_slots: Vec<Option<(usize, usize, bool)>> =
                Vec::with_capacity(calls.len());
            for (idx, call) in calls.iter().enumerate() {
                if !tool_calls_truncated
                    && call["name"].as_str().map(str::trim) == Some("update_steps")
                    && let Some(steps) = call["args"]["steps"].as_array()
                {
                    latest_plan = Some(crate::antigravity::projection::normalize_plan_entries(
                        steps,
                    ));
                }
                let mut slot = None;
                if let Some(item) = project_local_tool_call(
                    step_index,
                    idx,
                    call,
                    tool_calls_truncated,
                    item_status,
                ) {
                    let is_untruncated_ask = !tool_calls_truncated
                        && item["type"] == "dynamicToolCall"
                        && item["tool"] == "ask_question";
                    items.push(item);
                    slot = Some((turn_idx, items.len() - 1, is_untruncated_ask));
                }
                batch_slots.push(slot);
            }
            if batch_slots.iter().any(Option::is_some) {
                self.pending_tool_batch = TranscriptToolBatch::new(step_index, batch_slots);
            }
        }
        if let Some(outcome) = pending_goal_outcome {
            append_planner_goal_completed(turn, step_index, ts_ms, outcome);
        }
        if let Some(plan) = latest_plan {
            turn["plan"] = json!(plan);
        }
    }

    fn handle_error_message(&mut self, entry: &Value, step_index: u64, ts_ms: u64) -> bool {
        self.pending_tool_batch = None;
        // 用户要求历史错误也逐字保留；原生实际将错误写在 error 字段，部分记录使用 content。
        // ERROR_MESSAGE.status=DONE 只说明该记录完成，后面仍可能重试成功，不能据此设置 turn.error / failed。
        let mut texts = Vec::new();
        for text in [
            entry["error"].as_str(),
            entry["error"]["message"].as_str(),
            entry["content"].as_str(),
            entry["error"]["details"].as_str(),
        ]
        .into_iter()
        .flatten()
        {
            if !text.is_empty() && !texts.contains(&text) {
                texts.push(text);
            }
        }
        if texts.is_empty() {
            return false;
        }
        if self.turns.is_empty() {
            let mut turn = json!({
                "id": format!("agy-local-turn-{step_index}"),
                "status": "completed",
                "items": [],
            });
            TurnMut::new(&mut turn).set_native_request_timestamps(true);
            self.turns.push(turn);
        }
        let mut item = json!({
            "id": format!("agy-local-error-{step_index}"),
            "type": "error",
            "source": "antigravity",
            "message": texts[0],
            "nativeMessage": texts[0],
        });
        if texts.len() > 1 {
            item["nativeDetails"] = json!(&texts[1..]);
        }
        if ts_ms > 0 {
            item["recordedAtMs"] = json!(ts_ms);
        }
        if let Some(items) = self
            .turns
            .last_mut()
            .and_then(|t| t["items"].as_array_mut())
        {
            if let Some(existing) = items.iter_mut().find(|known| known["id"] == item["id"]) {
                *existing = item;
            } else {
                items.push(item);
            }
        }
        true
    }

    fn handle_generic_step(&mut self, entry: &Value, step_index: u64, source: &str) {
        // 紧随 PLANNER_RESPONSE 工具批次后的 GENERIC 记录通过共享 TranscriptToolBatch 按槽位游标一一对应：
        // - 未截断 DONE 命中 ask_question 时回写 questionAnswers；
        // - agy 1.5.22+ 被取消/中断的 GENERIC 记录将对应工具与当前轮次标为 `interrupted`（同轮后续若再产出正常回复会恢复为 `completed`）；
        // - 后台 run_command 的 RUNNING 记录推进游标但不改写条目状态，并行交错 RUNNING->终态互不覆盖。
        let status = entry["status"].as_str().unwrap_or("");
        if let Some(batch) = self.pending_tool_batch.as_mut()
            && let Some((outcome, batch_status)) = batch.consume_generic(step_index, source, status)
        {
            match outcome {
                BatchStepConsume::Matched {
                    slot: &slot,
                    exhausted,
                } => {
                    if let Some((turn_idx, item_idx, is_untruncated_ask)) = slot {
                        if batch_status == GenericBatchStatus::Done
                            && is_untruncated_ask
                            && !crate::antigravity::subagents::entry_content_truncated(entry)
                            && let Some(content) = entry["content"].as_str()
                            && let Some(item) = self
                                .turns
                                .get_mut(turn_idx)
                                .and_then(|t| t["items"].as_array_mut())
                                .and_then(|items| items.get_mut(item_idx))
                            && let Some(answers) =
                                crate::antigravity::elicitation::parse_ask_question_answers(
                                    &item["arguments"],
                                    content,
                                )
                        {
                            item["questionAnswers"] = json!(answers);
                        } else if batch_status == GenericBatchStatus::Canceled
                            && let Some(turn) = self.turns.get_mut(turn_idx)
                        {
                            if let Some(item) = turn["items"]
                                .as_array_mut()
                                .and_then(|items| items.get_mut(item_idx))
                                && item["type"] != "collabAgentToolCall"
                            {
                                item["status"] = json!("interrupted");
                            }
                            turn["status"] = json!("interrupted");
                        }
                    }
                    if exhausted {
                        self.pending_tool_batch = None;
                    }
                }
                BatchStepConsume::Overflow => {
                    self.pending_tool_batch = None;
                }
                BatchStepConsume::DuplicateOrStale => {}
            }
        }
    }

    /// 汇总各轮次与全局 Token 用量、上下文窗口兜底与后台任务等待状态，输出 `LocalTranscript`。
    fn finish(mut self) -> LocalTranscript {
        let mut groups: BTreeMap<usize, Vec<Value>> = BTreeMap::new();
        for (owner, usage) in self.usage_calls.values() {
            groups.entry(*owner).or_default().push(usage.clone());
        }
        for (index, turn) in self.turns.iter_mut().enumerate() {
            let mut tm = TurnMut::new(turn);
            if let Some(usages) = groups.get(&index) {
                tm.set_acp_usage(crate::antigravity::transcript_metrics::combine(usages));
            } else if self.usage_complete {
                tm.set_agy_no_model_usage(true);
            }
            if !self.usage_complete {
                tm.set_agy_usage_incomplete(true);
            }
        }
        let all = crate::antigravity::transcript_metrics::combine(
            &self
                .usage_calls
                .values()
                .map(|(_, u)| u.clone())
                .collect::<Vec<_>>(),
        );
        let context_checkpoint = self.latest_checkpoint.filter(|(step, _)| {
            self.usage_calls
                .keys()
                .next_back()
                .is_none_or(|last| step > last)
        });
        let mut last_token_usage = Value::Null;
        // 对齐 transcript_metrics.rs：若检查点晚于末次 PLANNER_RESPONSE，则不把压缩前的上下文占用写回上下文环。
        if let Some((_, last)) = self.usage_calls.values().next_back()
            && context_checkpoint.is_none()
            && let Some(total) =
                crate::antigravity::transcript_metrics::total(last).filter(|n| *n > 0)
        {
            last_token_usage = json!({
                "last":{"totalTokens":total,"inputTokens":last["inputTokens"],
                    "uncachedInputTokens":last["uncachedInputTokens"],"cachedInputTokens":last["cachedReadTokens"],
                    "outputTokens":last["outputTokens"],"reasoningOutputTokens":last["thoughtTokens"]},
                "total":{"totalTokens":if self.usage_complete { all["totalTokens"].clone() } else { Value::Null },
                    "inputTokens":all["inputTokens"],"cachedInputTokens":all["cachedReadTokens"],
                    "outputTokens":all["outputTokens"],"reasoningOutputTokens":all["thoughtTokens"]},
            });
        }
        if let Some(window) = known_antigravity_context_window(&self.last_model) {
            if !last_token_usage.is_object() {
                last_token_usage = json!({});
            }
            last_token_usage["modelContextWindow"] = json!(window);
            last_token_usage["modelContextWindowSource"] =
                json!({"kind":"model-default","key":self.last_model});
        }
        self.notices.project_waits(&mut self.turns);
        LocalTranscript {
            turns: self.turns,
            background_tasks: self.notices.into_promoted_tasks(),
            checkpoints: self.checkpoints,
            context_checkpoint,
            context_request_at_ms: self
                .usage_calls
                .values()
                .next_back()
                .and_then(|(_, call)| call["lastObservedAtMs"].as_u64()),
            subagent_spawns: self.subagent_observer.into_spawn_candidates(),
            model: self.last_model,
            effort: self.last_effort,
            token_usage: last_token_usage,
            mtime_ms: 0,
            file_len: 0,
            rewound_turns: Vec::new(),
        }
    }
}

/// 追加 PLANNER_RESPONSE 文本回复（`agentMessage`），并返回剥离出的原生 `/goal` 终态哨兵供工具批次之后落位。
#[allow(clippy::too_many_arguments)]
fn append_planner_reply_message(
    turn: &mut Value,
    step_index: u64,
    ts_ms: u64,
    item_status: &str,
    reply: &str,
    phase: Option<&'static str>,
    wave_completed: bool,
    wave_duration_ms: Option<u64>,
) -> Option<&'static str> {
    // 用户要求 Antigravity 助手回复与 Codex/Claude 一致展示真实时间：
    // 仅将原生 PLANNER_RESPONSE.created_at 写入 sentAtMs，绝不写入 startedAtMs/completedAtMs，
    // 以免 compute_session_metrics 把历史请求开始时间误算作首 Token 延迟或生成耗时。
    // 同时剥离原生 `/goal` 的 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 哨兵。
    let (cleaned_reply, goal_outcome) =
        crate::antigravity::turn_sync::strip_goal_sentinel_markers(reply);
    if !cleaned_reply.trim().is_empty()
        && let Some(items) = turn["items"].as_array_mut()
    {
        let mut msg = json!({
            "id": format!("agy-local-msg-{step_index}"),
            "type": "agentMessage",
            "text": cleaned_reply,
            "status": item_status,
        });
        if ts_ms > 0 {
            msg["sentAtMs"] = json!(ts_ms);
        }
        if let Some(phase_val) = phase {
            msg["phase"] = json!(phase_val);
        }
        if wave_completed {
            msg["waveCompleted"] = json!(true);
        }
        if let Some(dur) = wave_duration_ms {
            msg["waveDurationMs"] = json!(dur);
        }
        items.push(msg);
    }
    goal_outcome
}

fn append_planner_goal_completed(
    turn: &mut Value,
    step_index: u64,
    ts_ms: u64,
    outcome: &'static str,
) {
    if turn["items"]
        .as_array()
        .is_some_and(|list| list.iter().any(|item| item["type"] == "goalCompleted"))
    {
        return;
    }
    let started_at_ms = turn["turnStartedAtMs"].as_u64().filter(|&v| v > 0);
    let duration_ms = started_at_ms
        .filter(|_| ts_ms > 0)
        .map(|start| ts_ms.saturating_sub(start))
        .filter(|&ms| ms > 0);
    let objective = crate::antigravity::turn_sync::extract_goal_objective_from_turn(turn);
    let event = crate::antigravity::turn_sync::build_goal_completed_item(
        format!("agy-local-goal-{step_index}"),
        outcome,
        objective.as_deref(),
        (ts_ms > 0).then_some(ts_ms),
        duration_ms,
        "calculated",
    );
    if let Some(items) = turn["items"].as_array_mut() {
        items.push(event);
    }
}

pub(crate) fn extract_user_request_text(raw: &str) -> String {
    if let Some(start) = raw.find("<USER_REQUEST>") {
        let after = &raw[start + "<USER_REQUEST>".len()..];
        let body = after
            // 使用 rfind 匹配闭合标签，防止用户引用内容（如本仓库代码/日志）包含字面量 `</USER_REQUEST>` 时被提前截断。
            .rfind("</USER_REQUEST>")
            .map(|end| &after[..end])
            .unwrap_or(after);
        return body.trim().to_owned();
    }
    let mut without_meta = raw;
    for marker in [
        "<ADDITIONAL_METADATA>",
        "<USER_SETTINGS>",
        "The following is an <EPHEMERAL_MESSAGE>",
        "The following is a <EPHEMERAL_MESSAGE>",
        "<EPHEMERAL_MESSAGE>",
        "The following is a <SYSTEM_MESSAGE>",
        "<SYSTEM_MESSAGE>",
    ] {
        without_meta = without_meta.split(marker).next().unwrap_or(without_meta);
    }
    without_meta.trim().to_owned()
}

pub(crate) fn split_model_effort(model: &str) -> (String, String) {
    for suffix in ["-xhigh", "-high", "-medium", "-low", "-max", "-minimal"] {
        if let Some(base) = model.strip_suffix(suffix)
            && !base.is_empty()
        {
            return (base.to_owned(), suffix[1..].to_owned());
        }
    }
    (model.to_owned(), String::new())
}

/// 已知 Antigravity 模型上下文容量表：在未收到实时 `acp.usage_update.size` 前提供准确容量以渲染环形进度，
/// 实时 ACP 返回 `size` 后仍优先采用原生容量（见 `projection::merge_token_usage`，默认表不得覆盖同模型原生值）。
pub(crate) fn known_antigravity_context_window(model: &str) -> Option<u64> {
    let lower = model.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.starts_with("gemini-") || lower.starts_with("orchestrator") {
        Some(1_048_576)
    } else if let Some(rest) = lower.strip_prefix("claude-") {
        // 用户要求（2026-12-07）：agy 账号下 Claude 上下文不能再显示 200k。按 agy 1.5.25 ACP `usage_update.size`
        // 实测，Claude Opus 5.5 / Sonnet 5.5 均为 1,000,000；第 5 代及以后（`claude-<系列>-<主版本>-...`，主版本 ≥ 5）
        // 默认 1M，更早的 Claude（含 `claude-3-5-sonnet` 旧命名）仍按 200k。这里只是无实测值时的兜底。
        let mut parts = rest.split('-');
        let family = parts.next().unwrap_or_default();
        let major = parts.next().and_then(|v| v.parse::<u32>().ok());
        if !family.is_empty() && family.parse::<u32>().is_err() && major.is_some_and(|m| m >= 5) {
            Some(1_000_000)
        } else {
            Some(200_000)
        }
    } else if lower.starts_with("gpt-oss-") {
        Some(131_072)
    } else {
        None
    }
}

pub(super) fn project_local_tool_call(
    step_index: u64,
    idx: usize,
    call: &Value,
    tool_calls_truncated: bool,
    initial_status: &str,
) -> Option<Value> {
    let name = call["name"].as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    let args = call.get("args").cloned().unwrap_or_else(|| json!({}));
    let id = format!("agy-local-tool-{step_index}-{idx}");
    match name {
        "run_command" => {
            let cmd = args["CommandLine"]
                .as_str()
                .or_else(|| args["command"].as_str())
                .unwrap_or("");
            let mut item = json!({
                "id": id,
                "type": "commandExecution",
                "command": cmd,
                "status": initial_status,
            });
            if crate::antigravity::task_notices::is_daemon_command_args(&args) {
                item["isDaemon"] = json!(true);
            }
            Some(item)
        }
        "edit_file"
        | "write_file"
        | "replace_file_content"
        | "multi_replace_file_content"
        | "write_to_file" => {
            // 仅在原生转录未截断 tool_calls 时还原真实 diff（transcript_full.jsonl）；
            // 紧凑 transcript.jsonl 的 truncated_fields 含 tool_calls 时参数已被截断，不伪造残缺补丁。
            let changes = if !tool_calls_truncated {
                let built =
                    crate::antigravity::projection::build_changes_from_tool_input(name, &args);
                if !built.is_empty() {
                    built
                } else {
                    fallback_local_file_changes(name, &args)
                }
            } else {
                fallback_local_file_changes(name, &args)
            };
            Some(json!({
                "id": id,
                "type": "fileChange",
                "changes": changes,
                "status": initial_status,
            }))
        }
        "search_web" => {
            let query = args["query"]
                .as_str()
                .or_else(|| args["Query"].as_str())
                .unwrap_or("");
            Some(json!({
                "id": id,
                "type": "webSearch",
                "source": "antigravity",
                "query": query,
                "action": { "type": "search", "query": query },
                "contentItems": [],
                "status": initial_status,
            }))
        }
        "call_mcp_tool" => {
            // 与实时 ACP 投影保持一致：解包紧凑转录的双层 JSON 引号，将 `call_mcp_tool` 归为 mcpToolCall。
            let server = crate::antigravity::subagents::unwrap_arg_string(&args["ServerName"])
                .or_else(|| crate::antigravity::subagents::unwrap_arg_string(&args["server_name"]))
                .unwrap_or_else(|| "mcp".to_owned());
            let tool = crate::antigravity::subagents::unwrap_arg_string(&args["ToolName"])
                .or_else(|| crate::antigravity::subagents::unwrap_arg_string(&args["tool_name"]))
                .unwrap_or_else(|| name.to_owned());
            Some(json!({
                "id": id,
                "type": "mcpToolCall",
                "source": "antigravity",
                "server": server,
                "tool": tool,
                "arguments": args,
                "status": initial_status,
            }))
        }
        _ if name.starts_with("mcp__") || name.starts_with("mcp_") => {
            let stripped = name
                .strip_prefix("mcp__")
                .or_else(|| name.strip_prefix("mcp_"))
                .unwrap_or(name);
            let (server, tool) = stripped
                .split_once("__")
                .or_else(|| stripped.split_once('_'))
                .unwrap_or(("mcp", stripped));
            let item = json!({
                "id": id,
                "type": "mcpToolCall",
                "source": "antigravity",
                "server": server,
                "tool": tool,
                "arguments": args,
                "status": initial_status,
            });
            Some(item)
        }
        "invoke_subagent" => {
            let display_name = crate::antigravity::subagents::display_name_from_args(&args);
            let mut item = json!({
                "id": id,
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": display_name,
                "arguments": args,
                "status": initial_status,
            });
            if initial_status == "interrupted" {
                item["displayStatus"] = json!("interrupted");
            }
            Some(item)
        }
        // Antigravity 内置工具（如 read_file、grep_search、find_by_name、list_dir 等）
        // 统一投影为 `source: "antigravity"` 的 `dynamicToolCall`，避免在活动折叠行误报为“已使用 antigravity 集成”。
        _ => {
            let mut normalized_args = args;
            if let Some(raw_path) = normalized_args["Path"].as_str().filter(|s| !s.is_empty()) {
                normalized_args["Path"] = json!(
                    crate::antigravity::projection::normalize_acp_file_path(raw_path)
                );
            }
            Some(json!({
                "id": id,
                "type": "dynamicToolCall",
                "source": "antigravity",
                "tool": name,
                "arguments": normalized_args,
                "status": initial_status,
            }))
        }
    }
}

pub(super) fn fallback_local_file_changes(name: &str, args: &Value) -> Vec<Value> {
    let raw_path = args["Path"]
        .as_str()
        .or_else(|| args["TargetFile"].as_str())
        .or_else(|| args["path"].as_str())
        .unwrap_or("");
    let path = crate::antigravity::projection::normalize_acp_file_path(raw_path);
    if path.is_empty() {
        return Vec::new();
    }
    let is_create = matches!(name, "write_file" | "write_to_file")
        && args["Overwrite"] != true
        && args["Append"] != true;
    vec![json!({
        "path": path,
        "kind": if is_create { "add" } else { "update" },
        "diff": "",
    })]
}

/// 构造并追加单条纯文本用户消息轮次（统一 `agy-local-user-*` / `agy-local-turn-*` 与原生时间戳标记）。
fn push_single_user_turn(
    turns: &mut Vec<Value>,
    step_index: u64,
    ts_ms: u64,
    status: &str,
    text: &str,
) {
    let mut user_item = json!({
        "type": "userMessage",
        "id": format!("agy-local-user-{step_index}"),
        "content": [{ "type": "text", "text": text }],
    });
    if ts_ms > 0 {
        user_item["sentAtMs"] = json!(ts_ms);
    }
    let mut turn = json!({
        "id": format!("agy-local-turn-{step_index}"),
        "status": status,
        "createdAt": ts_ms,
        "completedAt": ts_ms,
        "turnStartedAtMs": ts_ms,
        "turnCompletedAtMs": ts_ms,
        "items": [user_item],
    });
    TurnMut::new(&mut turn).set_native_request_timestamps(true);
    turns.push(turn);
}
