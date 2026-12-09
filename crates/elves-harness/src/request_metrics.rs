//! 底栏与弹窗模型统计汇总：使用同一批已结算模型请求的输出量与完整请求耗时（含首字），
//! 并在同批请求全部具备逐笔首字耗时时汇总多步「平均首字」（avgFirstTokenMs）。
use serde_json::{Value, json};

#[derive(Clone, Copy, Default)]
pub(crate) struct RequestTotals {
    output: u64,
    micros: u64,
    requests: u64,
    first_token_micros: u64,
    first_token_requests: u64,
}

impl RequestTotals {
    pub(crate) fn add(&mut self, output: u64, micros: u64, requests: u64) -> Option<()> {
        self.add_with_first_token(output, micros, None, requests)
    }

    pub(crate) fn add_with_first_token(
        &mut self,
        output: u64,
        micros: u64,
        first_token_micros: Option<u64>,
        requests: u64,
    ) -> Option<()> {
        if micros == 0 || requests == 0 {
            return None;
        }
        let next_output = self.output.checked_add(output)?;
        let next_micros = self.micros.checked_add(micros)?;
        let next_requests = self.requests.checked_add(requests)?;
        if next_output > 9_007_199_254_740_991
            || next_micros > 9_007_199_254_740_991
            || next_requests > 9_007_199_254_740_991
        {
            return None;
        }
        let (next_ft_micros, next_ft_requests) = match first_token_micros.filter(|&ft| ft <= micros)
        {
            Some(ft) => {
                let sum = self.first_token_micros.checked_add(ft)?;
                let cnt = self.first_token_requests.checked_add(requests)?;
                if sum > 9_007_199_254_740_991 || cnt > 9_007_199_254_740_991 {
                    return None;
                }
                (sum, cnt)
            }
            None => (self.first_token_micros, self.first_token_requests),
        };
        *self = Self {
            output: next_output,
            micros: next_micros,
            requests: next_requests,
            first_token_micros: next_ft_micros,
            first_token_requests: next_ft_requests,
        };
        Some(())
    }

    pub(crate) fn apply(self, metrics: &mut Value) {
        let Some(fields) = metrics.as_object_mut() else {
            return;
        };
        if self.requests == 0 || self.micros == 0 {
            // 已核实当前有效样本为空时只撤销计速与模型耗时相关字段，保留轮次、原生 Token、费用与其他耗时。
            for field in [
                "requestDurationMs",
                "timedOutputTokens",
                "timedRequests",
                "tokensPerSecond",
                "avgFirstTokenMs",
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
        // 仅当同批已结算请求全部具备逐笔首字耗时时输出多步平均首字，避免局部样本冒充整批均值。
        if self.first_token_requests > 0 && self.first_token_requests == self.requests {
            let denom = u128::from(self.first_token_requests) * 1000;
            let avg_ms = ((u128::from(self.first_token_micros) + denom / 2) / denom) as u64;
            metrics["avgFirstTokenMs"] = json!(avg_ms);
        } else if let Some(fields) = metrics.as_object_mut() {
            fields.remove("avgFirstTokenMs");
        }
    }
}
