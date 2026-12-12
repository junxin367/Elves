//! 「生成耗时」只记录可见模型输出区间，独立于包含首字等待的模型请求耗时。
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

    pub fn end_at_tool_dispatch(&mut self, now: u64) {
        // 工具参数仍属模型输出；工具真正开始执行后的等待不能延长区间。
        if !self.finished && !self.invalid && self.first_ms.is_some() {
            self.token(now);
            self.boundary();
        }
    }

    pub fn boundary(&mut self) {
        if let Some(first) = self.first_ms.take() {
            if let Some(total) = self
                .last_ms
                .take()
                .and_then(|last| last.checked_sub(first))
                .and_then(|delta| self.completed_ms.checked_add(delta))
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
    pub fn invalidate(&mut self) {
        self.invalid = true;
    }

    pub fn duration(&self) -> Option<u64> {
        if self.invalid || self.segments == 0 && self.first_ms.is_none() {
            return None;
        }
        self.completed_ms
            .checked_add(match (self.first_ms, self.last_ms) {
                (Some(a), Some(b)) => b.checked_sub(a)?,
                (None, None) => 0,
                _ => return None,
            })
            .filter(|n| *n <= SAFE_INTEGER)
    }

    pub fn apply(&self, metrics: &mut Value) {
        // 不给旧存档的可见区间赋予新的含义；即使有输出量，也绝不在这里计算速度。
        if metrics["turnId"] == self.turn_id && !self.invalid && self.segments > 0 {
            metrics["generationDurationMs"] = json!(self.completed_ms);
        }
    }
}

/// 只读判定该轮是否存在尚未结束/失效的 `_generationTiming`，供启动/懒加载归一化按需触发单轮 COW。
pub(crate) fn needs_disconnect(turn: &Value) -> bool {
    turn.get(elves_protocol_types::internal_keys::KEY_GENERATION_TIMING)
        .is_some_and(|v| v["finished"] != true && v["invalid"] != true && turn["id"] == v["turnId"])
}

pub(crate) fn update_turn(turn: &mut Value, change: impl FnOnce(&mut GenerationTiming)) {
    if let Ok(mut timing) = serde_json::from_value::<GenerationTiming>(
        turn[elves_protocol_types::internal_keys::KEY_GENERATION_TIMING].clone(),
    ) && turn["id"] == timing.turn_id
    {
        change(&mut timing);
        turn[elves_protocol_types::internal_keys::KEY_GENERATION_TIMING] = json!(timing);
    }
}

pub(crate) fn apply_turn(turn: &Value, metrics: &mut Value) {
    if let Ok(timing) = serde_json::from_value::<GenerationTiming>(
        turn[elves_protocol_types::internal_keys::KEY_GENERATION_TIMING].clone(),
    ) && turn["id"] == timing.turn_id
    {
        timing.apply(metrics);
    }
}
