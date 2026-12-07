//! 用户要求“生成耗时”只统计首个有效模型输出至最后一个输出，不包含首字等待、工具及审批间隔。
//! 只累计原生流式事件的输出区间；轮询、完整历史回复及轮次结束时间都不能延长区间。
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const SAFE_INTEGER: u64 = 9_007_199_254_740_991;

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
            } else {
                self.invalid = true;
            }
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
        if metrics["turnId"] == self.turn_id {
            if let Some(ms) = self.duration() {
                metrics["generationDurationMs"] = json!(ms);
            }
            // 用户要求 tk 速度优先按已封口生成耗时计算，避免工具、审批或后台任务等待拉低速度；
            // 仅使用已封口段（settled_duration）与已结算 outputTokens 匹配（终态 finish() 必先封口，
            // 避免第 1 步单分片/纯工具步导致第 2 步未结算流式段混入分母）；缺失或为 0ms 时保留既有回退速度，绝不隐藏数据。
            if let Some(output) = metrics["outputTokens"].as_u64()
                && let Some(ms) = self.settled_duration().filter(|&ms| ms > 0)
                && let Some(speed) = compute_speed(output, ms)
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
        timing.apply(metrics);
    }
}
