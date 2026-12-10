//! 底栏与弹窗模型统计汇总：使用同一批已结算模型请求的输出量与完整请求耗时（含首字），
//! 并在同批请求全部具备逐笔首字耗时时汇总多步「平均首字」（avgFirstTokenMs），
//! 以及按会话内各有效轮次输出速度的算术平均值汇总「平均速度」（avgTokensPerSecond）。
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
    pub(crate) fn is_empty(&self) -> bool {
        self.requests == 0 || self.micros == 0
    }

    pub(crate) fn tokens_per_second(&self) -> Option<f64> {
        if self.is_empty() {
            return None;
        }
        let rate = self.output as f64 * 1_000_000.0 / self.micros as f64;
        (rate.is_finite() && rate >= 0.0).then_some(rate)
    }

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
        if self.is_empty() {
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

/// 用户要求（2026-12-10）：Token 统计弹窗新增「平均速度」，按会话内各有效轮次输出速度的算术平均值计算
/// （先算每轮已配对输出 Token ÷ 该轮模型耗时，再对有效轮次取均值），且仅 1 轮有效时同样输出（与本轮输出速度一致）。
#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct SessionSpeedAverage {
    speed_sum: f64,
    turns: u64,
}

impl SessionSpeedAverage {
    pub(crate) fn add_turn(&mut self, totals: RequestTotals) {
        if let Some(rate) = totals.tokens_per_second() {
            self.add_rate(rate);
        }
    }

    pub(crate) fn add_rate(&mut self, rate: f64) {
        // 排除 0 输出空响应轮次，避免以 0 tk/s 拉低整会话平均输出速度。
        if !rate.is_finite() || rate <= 0.0 {
            return;
        }
        let next_sum = self.speed_sum + rate;
        let Some(next_turns) = self
            .turns
            .checked_add(1)
            .filter(|&n| n <= 9_007_199_254_740_991)
        else {
            return;
        };
        if next_sum.is_finite() {
            self.speed_sum = next_sum;
            self.turns = next_turns;
        }
    }

    pub(crate) fn average(&self) -> Option<f64> {
        if self.turns == 0 {
            return None;
        }
        let avg = self.speed_sum / self.turns as f64;
        (avg.is_finite() && avg > 0.0).then_some(avg)
    }

    pub(crate) fn apply(self, metrics: &mut Value) {
        let Some(fields) = metrics.as_object_mut() else {
            return;
        };
        let Some(avg) = self.average() else {
            fields.remove("avgTokensPerSecond");
            fields.remove("avgSpeedTurns");
            return;
        };
        metrics["avgTokensPerSecond"] = json!(avg);
        metrics["avgSpeedTurns"] = json!(self.turns);
    }
}
