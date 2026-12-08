//! 用户要求“生成耗时”只统计首个有效模型输出至最后一个输出，不包含首字等待、工具执行及审批间隔。
//! 只累计原生流式事件的输出区间；轮询、完整历史回复及轮次结束时间都不能延长区间。
//! 速度按每步已结算的 `(output_tokens, generation_ms)` 一一配对汇总，跳过无流式计时的静默工具步和单包突发噪点，
//! 且弹窗显示的 `generationDurationMs` 与速度分母使用同一批已结算步骤，避免运行中口径错位。
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const SAFE_INTEGER: u64 = 9_007_199_254_740_991;
/// 参考 CC Switch 与 OpenCode PR #64318 口径：优先只统计达到门槛的稳定步骤，
/// 并将单步突发上限收紧至 3,000 tk/s，过滤隐藏思考后的短窗口攒包突发与极短回复噪点。
pub(crate) const SPEED_MIN_OUTPUT_TOKENS: u64 = 100;
pub(crate) const SPEED_MIN_GENERATION_MS: u64 = 100;
pub(crate) const SPEED_MAX_TPS: u64 = 3_000;
const MAX_TRACKED_STEPS: usize = 2048;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GenerationTiming {
    pub turn_id: String,
    pub finished: bool,
    invalid: bool,
    completed_ms: u64,
    segments: u64,
    first_ms: Option<u64>,
    last_ms: Option<u64>,
    observed_ms: Option<u64>,
    /// 按时间顺序记录每个已封口流式输出段的耗时（毫秒），供 Antigravity 与转录可见流式步一对一配对。
    #[serde(default)]
    settled_segments: Vec<u64>,
    /// 自上次步骤用量结算（Codex `thread/tokenUsage/updated`）以来已封口的生成耗时累加（毫秒）。
    #[serde(default)]
    pending_step_ms: u64,
    #[serde(default)]
    pending_step_has_stream: bool,
    /// 按步配对后的已结算 `(output_tokens, generation_ms)`（Codex 实时从 `tokenUsage/updated` 采集）。
    #[serde(default)]
    paired_steps: Vec<(u64, u64)>,
    /// Codex `thread/tokenUsage/updated` 去重水位，防止重复帧双算同一步。
    #[serde(default)]
    last_usage_total_tokens: Option<u64>,
}

impl GenerationTiming {
    /// 仅在实际观察到原生轮次开始时建立；中途接回的历史轮次不能补造开始证据。
    pub fn new(turn_id: &str) -> Self {
        Self {
            turn_id: turn_id.into(),
            finished: false,
            invalid: false,
            completed_ms: 0,
            segments: 0,
            first_ms: None,
            last_ms: None,
            observed_ms: None,
            settled_segments: Vec::new(),
            pending_step_ms: 0,
            pending_step_has_stream: false,
            paired_steps: Vec::new(),
            last_usage_total_tokens: None,
        }
    }

    pub fn token(&mut self, now: u64) {
        if self.finished || self.invalid {
            return;
        }
        if now > SAFE_INTEGER || self.observed_ms.is_some_and(|last| now < last) {
            self.invalid = true;
            return;
        }
        self.observed_ms = Some(now);
        self.first_ms.get_or_insert(now);
        self.last_ms = Some(now);
    }

    /// 当当前模型步骤已有首个流式输出、紧接着发起新工具调用或审批请求（工具尚未执行、用户尚未审批）时，
    /// 将该时刻记为本步模型输出尾边界并封口，补回模型生成工具调用参数的耗时且绝不混入后续工具执行/审批等待；
    /// 若本步无任何流式输出（静默纯工具步）或同步后续并行工具调用（`first_ms` 已封口清空），保持空操作。
    pub fn end_at_tool_dispatch(&mut self, now: u64) {
        if self.finished || self.invalid || self.first_ms.is_none() {
            return;
        }
        self.token(now);
        self.boundary();
    }

    pub fn boundary(&mut self) {
        if let Some(first) = self.first_ms.take() {
            if let Some(delta) = self.last_ms.take().and_then(|last| last.checked_sub(first))
                && let Some(total) = self
                    .completed_ms
                    .checked_add(delta)
                    .filter(|n| *n <= SAFE_INTEGER)
            {
                self.completed_ms = total;
                self.segments += 1;
                if self.settled_segments.len() < MAX_TRACKED_STEPS {
                    self.settled_segments.push(delta);
                }
                self.pending_step_ms = self.pending_step_ms.saturating_add(delta);
                self.pending_step_has_stream = true;
            } else {
                self.invalid = true;
            }
        }
    }

    /// Codex 收到原生 `thread/tokenUsage/updated` 时结算当前步：
    /// 先封口尚未结束的文本/思考段；若携带真实单步 `output_tokens` 且未重复，则将本步输出量与本步流式耗时成对入账；
    /// 静默无流式分片的纯工具步不进入 `paired_steps`，分子分母同步跳过避免速度虚高。
    pub fn settle_codex_step(
        &mut self,
        total_tokens: Option<u64>,
        step_output_tokens: Option<u64>,
    ) {
        self.boundary();
        if self.finished || self.invalid {
            return;
        }
        let Some(output) = step_output_tokens.filter(|&n| n > 0 && n <= SAFE_INTEGER) else {
            return;
        };
        if total_tokens.is_some() && total_tokens == self.last_usage_total_tokens {
            return;
        }
        if total_tokens.is_some() {
            self.last_usage_total_tokens = total_tokens;
        }
        let step_ms = std::mem::take(&mut self.pending_step_ms);
        let has_stream = std::mem::take(&mut self.pending_step_has_stream);
        if has_stream && self.paired_steps.len() < MAX_TRACKED_STEPS {
            self.paired_steps.push((output, step_ms));
        }
    }

    pub fn finish(&mut self) {
        self.boundary();
        self.finished = true;
    }

    pub fn disconnect(&mut self) {
        if !self.finished {
            self.invalid = true;
        }
    }

    /// 无条件使当前轮次生成计时失效（包括已 `finished` 的终态轮次在被动唤醒追加新输出后不再完整覆盖全轮的场景），
    /// 避免合并后的 `outputTokens` 除以仅唤醒前的旧生成耗时导致速度虚高。
    pub fn invalidate(&mut self) {
        self.invalid = true;
    }

    pub fn duration(&self) -> Option<u64> {
        if self.invalid || self.segments == 0 && self.first_ms.is_none() {
            return None;
        }
        let active = match (self.first_ms, self.last_ms) {
            (Some(first), Some(last)) => last.checked_sub(first)?,
            (None, None) => 0,
            _ => return None,
        };
        self.completed_ms
            .checked_add(active)
            .filter(|n| *n <= SAFE_INTEGER)
    }

    /// 返回已封口模型输出区间的累计耗时（不含当前仍在流式输出的未结算活跃段），
    /// 用于与已结算 `outputTokens` 匹配计算真实模型输出速度。
    pub fn settled_duration(&self) -> Option<u64> {
        if self.invalid || self.segments == 0 {
            return None;
        }
        Some(self.completed_ms)
    }

    pub fn apply(&self, metrics: &mut Value) {
        self.apply_with_visible_outputs(metrics, None);
    }

    /// 将生成耗时与速度应用到 `metrics`：
    /// - `visible_step_outputs`（Antigravity 本地转录中每个含可见流式思考/正文的 `PLANNER_RESPONSE` 输出 token 序列）
    ///   存在时，与 `settled_segments` 一一配对，彻底跳过静默纯工具步与未结算活跃步；
    /// - Codex 通过 `paired_steps` 实现同等按步配对；
    /// - 弹窗展示的 `generationDurationMs` 与速度分母严格使用同一批已结算步骤（不再在运行中把未封口活跃段计入弹窗耗时导致数字打架）；
    /// - 缺少配对数据或全为单包 0ms 突发时，按顺序安全降级并保留既有回退速度，绝不隐藏速度数据。
    pub fn apply_with_visible_outputs(
        &self,
        metrics: &mut Value,
        visible_step_outputs: Option<&[u64]>,
    ) {
        if metrics["turnId"] != self.turn_id || self.invalid {
            return;
        }
        // 1) Codex 实时按步配对路径
        if !self.paired_steps.is_empty() {
            if let Some(ms) = self.settled_duration() {
                metrics["generationDurationMs"] = json!(ms);
            }
            if let Some((speed, _)) = compute_paired_speed(&self.paired_steps) {
                metrics["tokensPerSecond"] = json!(speed);
            }
            return;
        }
        // 2) Antigravity 转录可见流式步按步配对路径
        if let Some(outputs) = visible_step_outputs {
            let s = self.settled_segments.len();
            let v = outputs.len();
            if s > 0 && v > 0 {
                // 轮次未结束时两端至多相差 1 步（转录先落盘或 ACP 先封口），取公共前缀一对一配对；
                // 终态步数一致时全量一对一配对；若终态因异常漏帧出现步数差，则仅按可见步总输出除以已封口总耗时兜底（仍剔除全部静默纯工具步）。
                if s == v || (!self.finished && s.abs_diff(v) <= 1) {
                    let count = s.min(v);
                    let pairs: Vec<(u64, u64)> = outputs[..count]
                        .iter()
                        .copied()
                        .zip(self.settled_segments[..count].iter().copied())
                        .collect();
                    let matched_ms = self.settled_segments[..count]
                        .iter()
                        .try_fold(0_u64, |sum, &d| sum.checked_add(d))
                        .filter(|&n| n <= SAFE_INTEGER);
                    if let Some(ms) = matched_ms {
                        metrics["generationDurationMs"] = json!(ms);
                    }
                    if let Some((speed, _)) = compute_paired_speed(&pairs) {
                        metrics["tokensPerSecond"] = json!(speed);
                    }
                    return;
                }
                if let Some(ms) = self.settled_duration() {
                    metrics["generationDurationMs"] = json!(ms);
                    let visible_out: u64 = outputs
                        .iter()
                        .copied()
                        .fold(0_u64, u64::saturating_add);
                    if let Some((speed, _)) = compute_paired_speed(&[(visible_out, ms)]) {
                        metrics["tokensPerSecond"] = json!(speed);
                    }
                    return;
                }
            }
            // 有完整可见流式元数据时，若本轮至今全是静默纯工具步（v == 0 或 s == 0），
            // 不拿全轮静默输出去硬除 0ms 或旧段，保留上方回退速度即可。
            if let Some(ms) = self.settled_duration() {
                metrics["generationDurationMs"] = json!(ms);
            }
            return;
        }
        // 3) 兼容无逐照明细的传统快照 / 单测路径：弹窗耗时与速度均只采用已封口段（settled_duration），
        // 避免运行中弹窗显示“含未封口活跃段”与速度分母“仅已封口段”出现肉眼矛盾。
        if let Some(ms) = self.settled_duration() {
            metrics["generationDurationMs"] = json!(ms);
            if let Some(output) = metrics["outputTokens"].as_u64()
                && ms > 0
                && let Some((speed, _)) = compute_paired_speed(&[(output, ms)])
            {
                metrics["tokensPerSecond"] = json!(speed);
            }
        }
    }
}

/// 按输出 Token 数与毫秒耗时计算输出速度（tokens/sec）。
pub(crate) fn compute_speed(output_tokens: u64, duration_ms: u64) -> Option<f64> {
    if output_tokens == 0 || duration_ms == 0 {
        return None;
    }
    let speed = (output_tokens as f64) * 1000.0 / (duration_ms as f64);
    (speed.is_finite() && speed > 0.0).then_some(speed)
}

/// 对按步配对的 `(output_tokens, generation_ms)` 汇总计算速度（`Σoutput / Σgeneration_ms`）：
/// 1) 优先仅聚合满足稳定门槛（`output >= 100`、`gen_ms >= 100ms`、单步速度 `<= 3,000 tk/s`）的步骤，
///    剔除极短回复、0ms 单包突发及隐藏思考后的短窗口突发异常计时；
/// 2) 若整轮都是短回复无任一步达到 100 token，放宽输出门槛保留 `gen_ms >= 100ms` 且 `<= 3,000 tk/s` 的步骤；
/// 3) 若仍为空（如极短测试回复 <100ms），最后放宽至 `gen_ms > 0` 且 `<= 3,000 tk/s`；
/// 4) 若全为 0ms 或超上限突发样本，返回 `None` 以交由调用方保留回退速度。
pub(crate) fn compute_paired_speed(pairs: &[(u64, u64)]) -> Option<(f64, u64)> {
    fn within_cap(out: u64, ms: u64) -> bool {
        out > 0 && ms > 0 && (out as u128) * 1000 <= (SPEED_MAX_TPS as u128) * (ms as u128)
    }
    let aggregate = |predicate: fn(u64, u64) -> bool| -> Option<(f64, u64)> {
        let mut total_out = 0_u64;
        let mut total_ms = 0_u64;
        for &(out, ms) in pairs {
            if predicate(out, ms) {
                total_out = total_out.checked_add(out)?;
                total_ms = total_ms.checked_add(ms)?;
            }
        }
        if total_out == 0 || total_ms == 0 || total_ms > SAFE_INTEGER {
            return None;
        }
        let speed = compute_speed(total_out, total_ms)?;
        Some((speed, total_ms))
    };
    aggregate(|out, ms| {
        out >= SPEED_MIN_OUTPUT_TOKENS
            && ms >= SPEED_MIN_GENERATION_MS
            && within_cap(out, ms)
    })
    .or_else(|| aggregate(|out, ms| out > 0 && ms >= SPEED_MIN_GENERATION_MS && within_cap(out, ms)))
    .or_else(|| aggregate(within_cap))
}

pub(crate) fn update_turn(turn: &mut Value, change: impl FnOnce(&mut GenerationTiming)) {
    let Ok(mut timing) =
        serde_json::from_value::<GenerationTiming>(turn["_generationTiming"].clone())
    else {
        return;
    };
    if turn["id"] != timing.turn_id {
        return;
    }
    change(&mut timing);
    turn["_generationTiming"] = json!(timing);
}

pub(crate) fn apply_turn(turn: &Value, metrics: &mut Value) {
    if let Ok(timing) =
        serde_json::from_value::<GenerationTiming>(turn["_generationTiming"].clone())
        && turn["id"] == timing.turn_id
    {
        let acp_usage = turn.get("_acpUsage").filter(|u| u.is_object());
        let visible = acp_usage
            .filter(|u| u["visibleStreamComplete"] == true)
            .and_then(|u| u["visibleStreamStepOutputs"].as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_u64)
                    .collect::<Vec<_>>()
            });
        // Antigravity ACP `PromptResponse.usage`（`source == "prompt"`）汇总了含静默纯工具步在内的整轮输出，
        // 尚无本地转录逐步可见流式明细（`visibleStreamComplete != true`）；严禁落入兜底分支拿整轮输出除以仅可见流式时长导致速度多倍虚高。
        // 此时仅补充已封口的 `generationDurationMs`，速度保留上方保守回退值，待转录落盘后再按可见步精确配对。
        if visible.is_none() && acp_usage.is_some_and(|u| u["source"] == "prompt") {
            if let Some(ms) = timing.settled_duration() {
                metrics["generationDurationMs"] = json!(ms);
            }
            return;
        }
        timing.apply_with_visible_outputs(metrics, visible.as_deref());
    }
}
