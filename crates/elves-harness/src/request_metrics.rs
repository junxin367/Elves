//! 底栏只展示本轮已成功结算的模型请求；使用同一批输出和完整请求耗时，不用可见分片或轮次墙钟补值。
use serde_json::{Value, json};

#[derive(Clone, Copy, Default)]
pub(crate) struct RequestTotals {
    output: u64,
    micros: u64,
    requests: u64,
}

impl RequestTotals {
    pub(crate) fn add(&mut self, output: u64, micros: u64, requests: u64) -> Option<()> {
        if micros == 0 || requests == 0 {
            return None;
        }
        let next = Self {
            output: self.output.checked_add(output)?,
            micros: self.micros.checked_add(micros)?,
            requests: self.requests.checked_add(requests)?,
        };
        if next.output > 9_007_199_254_740_991
            || next.micros > 9_007_199_254_740_991
            || next.requests > 9_007_199_254_740_991
        {
            return None;
        }
        *self = next;
        Some(())
    }

    pub(crate) fn apply(self, metrics: &mut Value) {
        let Some(fields) = metrics.as_object_mut() else {
            return;
        };
        if self.requests == 0 || self.micros == 0 {
            // 已核实当前有效样本为空时只撤销计速字段，保留轮次、原生 Token、费用与其他耗时。
            for field in [
                "requestDurationMs",
                "timedOutputTokens",
                "timedRequests",
                "tokensPerSecond",
                "requestTimingSource",
                "requestTimingVersion",
            ] {
                fields.remove(field);
            }
            return;
        }
        metrics["requestDurationMs"] = json!(self.micros as f64 / 1000.0);
        metrics["timedOutputTokens"] = json!(self.output);
        metrics["timedRequests"] = json!(self.requests);
        metrics["tokensPerSecond"] = json!(self.output as f64 * 1_000_000.0 / self.micros as f64);
    }
}
