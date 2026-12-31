//! 跨实例额度分池快照与主+子+侧边去重 Token 聚合模型（U0-2 / TOKEN-002 / ARCH-106）。

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

use super::NonEmptyString;

string_backed_open_enum!(UsagePoolKind, {
    Primary => "primary",
    Gemini => "gemini",
    ThirdParty => "thirdParty",
    Credits => "credits",
});

/// 单个时间窗口或模型池的额度读数（强制非空 `window_id` 且百分比落于有限区间 `[0.0, 100.0]`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(remote = "Self", rename_all = "camelCase")]
pub struct UsageWindowQuota {
    pub pool: UsagePoolKind,
    pub window_id: NonEmptyString,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at_ms: Option<i64>,
    pub exhausted: bool,
}

impl UsageWindowQuota {
    pub fn validate_invariants(&self) -> Result<(), &'static str> {
        for pct in [self.used_percent, self.remaining_percent]
            .into_iter()
            .flatten()
        {
            if !(pct.is_finite() && (0.0..=100.0).contains(&pct)) {
                return Err("UsageWindowQuota percent must be finite and within 0.0..=100.0");
            }
        }
        Ok(())
    }
}

impl Serialize for UsageWindowQuota {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for UsageWindowQuota {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let quota = Self::deserialize(deserializer)?;
        quota.validate_invariants().map_err(de::Error::custom)?;
        Ok(quota)
    }
}

/// `/api/read/providerUsage` 统一出站额度快照。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalUsageSnapshot {
    pub instance_id: String,
    pub captured_at_ms: i64,
    pub stale: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_tier: Option<String>,
    pub windows: Vec<UsageWindowQuota>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

/// 单一维度（主会话 / 子智能体 / 侧边会话 / 总计）的 Token 与费用账本桶。
///
/// 统计口径（与 `elves-harness/src/session_metrics.rs` 三端 `inputTokens` 保持一致）：
/// - `input_tokens` 为**含缓存总输入**（`= uncached_input + cached_input_tokens + cache_creation_tokens`），
///   恒满足 `cached_input_tokens + cache_creation_tokens <= input_tokens`；
/// - `total_tokens() = input_tokens + output_tokens`，严禁重复累加缓存输入；
/// - `reasoning_tokens` 为已包含在 `output_tokens` 内的思考 Token 细分计数，不重复计入 `total_tokens()`。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(remote = "Self", rename_all = "camelCase")]
pub struct TokenUsageBucket {
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_creation_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    pub incomplete: bool,
}

impl TokenUsageBucket {
    /// 由净未缓存输入与缓存细分项构造（自动汇总为含缓存总输入 `input_tokens`）。
    pub fn from_uncached_parts(
        uncached_input_tokens: u64,
        cached_input_tokens: u64,
        cache_creation_tokens: u64,
        output_tokens: u64,
        reasoning_tokens: u64,
        cost_usd: Option<f64>,
        incomplete: bool,
    ) -> Self {
        let input_tokens = uncached_input_tokens
            .saturating_add(cached_input_tokens)
            .saturating_add(cache_creation_tokens);
        Self {
            input_tokens,
            cached_input_tokens,
            cache_creation_tokens,
            output_tokens,
            reasoning_tokens,
            cost_usd,
            incomplete,
        }
    }

    /// 由含缓存总输入构造，强校验 `cached_input_tokens + cache_creation_tokens <= input_tokens`。
    pub fn from_inclusive_input(
        input_tokens: u64,
        cached_input_tokens: u64,
        cache_creation_tokens: u64,
        output_tokens: u64,
        reasoning_tokens: u64,
        cost_usd: Option<f64>,
        incomplete: bool,
    ) -> Result<Self, &'static str> {
        let bucket = Self {
            input_tokens,
            cached_input_tokens,
            cache_creation_tokens,
            output_tokens,
            reasoning_tokens,
            cost_usd,
            incomplete,
        };
        bucket.validate_invariants()?;
        Ok(bucket)
    }

    pub const fn validate_invariants(&self) -> Result<(), &'static str> {
        match self
            .cached_input_tokens
            .checked_add(self.cache_creation_tokens)
        {
            Some(cached_total) if cached_total <= self.input_tokens => Ok(()),
            _ => Err("cached_input_tokens + cache_creation_tokens must be <= input_tokens"),
        }
    }

    pub const fn uncached_input_tokens(&self) -> u64 {
        self.input_tokens.saturating_sub(
            self.cached_input_tokens
                .saturating_add(self.cache_creation_tokens),
        )
    }

    pub const fn total_tokens(&self) -> u64 {
        self.input_tokens.saturating_add(self.output_tokens)
    }

    pub const fn has_any_tokens(&self) -> bool {
        self.input_tokens > 0
            || self.cached_input_tokens > 0
            || self.cache_creation_tokens > 0
            || self.output_tokens > 0
            || self.reasoning_tokens > 0
    }

    /// 合并另一账本桶；当任一参与合并桶存在非零 Token 且 `cost_usd` 未知时，合并费用置为 `None` 并标记 `incomplete = true`。
    pub fn add_assign_bucket(&mut self, other: &Self) {
        let self_missing_cost = self.has_any_tokens() && self.cost_usd.is_none();
        let other_missing_cost = other.has_any_tokens() && other.cost_usd.is_none();
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.cached_input_tokens = self
            .cached_input_tokens
            .saturating_add(other.cached_input_tokens);
        self.cache_creation_tokens = self
            .cache_creation_tokens
            .saturating_add(other.cache_creation_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(other.reasoning_tokens);
        if self_missing_cost || other_missing_cost {
            self.cost_usd = None;
            self.incomplete = true;
        } else {
            self.cost_usd = match (self.cost_usd, other.cost_usd) {
                (Some(a), Some(b)) => Some(a + b),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
            self.incomplete |= other.incomplete;
        }
    }
}

impl Serialize for TokenUsageBucket {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for TokenUsageBucket {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let bucket = Self::deserialize(deserializer)?;
        bucket.validate_invariants().map_err(de::Error::custom)?;
        Ok(bucket)
    }
}

/// 主会话弹窗与底栏累计消耗分项明细（对齐 `TOKEN-002` `D-U2 = 选项 A`）。
///
/// 用户明确要求（D-U2=A）：主会话默认去重合并「主会话 + 所属子智能体 + 所属侧边会话」并标注分项；
/// 子代理/侧边关闭过期或主会话 `/rewind` 后，历史真实已发生的 API 消耗继续保留在总账，
/// 且 Token、缓存、`cost_usd`、`total_incomplete` 必须严格同口径。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(remote = "Self", rename_all = "camelCase")]
pub struct AggregatedTokenBreakdown {
    pub total: TokenUsageBucket,
    pub main_session: TokenUsageBucket,
    pub subagents: TokenUsageBucket,
    pub side_sessions: TokenUsageBucket,
    pub total_incomplete: bool,
    pub historical_retained_after_rewind_or_close: bool,
}

impl AggregatedTokenBreakdown {
    pub fn from_deduped_parts(
        main_session: TokenUsageBucket,
        subagents: TokenUsageBucket,
        side_sessions: TokenUsageBucket,
        historical_retained_after_rewind_or_close: bool,
    ) -> Self {
        let mut total = TokenUsageBucket::default();
        total.add_assign_bucket(&main_session);
        total.add_assign_bucket(&subagents);
        total.add_assign_bucket(&side_sessions);
        let total_incomplete = total.incomplete;
        Self {
            total,
            main_session,
            subagents,
            side_sessions,
            total_incomplete,
            historical_retained_after_rewind_or_close,
        }
    }
}

impl Serialize for AggregatedTokenBreakdown {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for AggregatedTokenBreakdown {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let breakdown = Self::deserialize(deserializer)?;
        if breakdown.total_incomplete != breakdown.total.incomplete {
            return Err(de::Error::custom(
                "AggregatedTokenBreakdown.totalIncomplete must equal total.incomplete",
            ));
        }
        Ok(breakdown)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_pool_kind_uses_flat_string_wire_and_rejects_blank() {
        let custom = UsagePoolKind::Custom("dummyCredits".into());
        assert_eq!(
            serde_json::to_value(&custom).unwrap(),
            serde_json::json!("dummyCredits")
        );
        assert_eq!(
            serde_json::from_str::<UsagePoolKind>("\"dummyCredits\"").unwrap(),
            custom
        );
        assert_eq!(
            serde_json::from_str::<UsagePoolKind>("\"  gemini  \"").unwrap(),
            UsagePoolKind::Gemini
        );
        assert!(serde_json::from_str::<UsagePoolKind>("\"   \"").is_err());
    }

    #[test]
    fn token_usage_bucket_avoids_double_counting_cache_and_validates_inclusive_input() {
        let from_uncached =
            TokenUsageBucket::from_uncached_parts(1_000, 400, 100, 300, 50, Some(0.05), false);
        assert_eq!(from_uncached.input_tokens, 1_500);
        assert_eq!(from_uncached.uncached_input_tokens(), 1_000);
        assert_eq!(from_uncached.total_tokens(), 1_800);

        let from_inclusive =
            TokenUsageBucket::from_inclusive_input(1_500, 400, 100, 300, 50, Some(0.05), false)
                .unwrap();
        assert_eq!(from_inclusive, from_uncached);

        assert!(
            TokenUsageBucket::from_inclusive_input(300, 250, 100, 50, 0, Some(0.01), false)
                .is_err()
        );
        let invalid_json = r#"{"inputTokens":100,"cachedInputTokens":80,"cacheCreationTokens":30,"outputTokens":10,"reasoningTokens":0,"incomplete":false}"#;
        assert!(serde_json::from_str::<TokenUsageBucket>(invalid_json).is_err());
    }

    #[test]
    fn aggregated_token_breakdown_marks_unknown_cost_as_none_and_incomplete() {
        let main_b =
            TokenUsageBucket::from_inclusive_input(1_500, 400, 100, 300, 50, Some(0.05), false)
                .unwrap();
        let sub_b =
            TokenUsageBucket::from_inclusive_input(2_000, 500, 0, 600, 200, None, false).unwrap();
        let side_b =
            TokenUsageBucket::from_inclusive_input(500, 0, 0, 150, 0, Some(0.03), false).unwrap();

        let rollup = AggregatedTokenBreakdown::from_deduped_parts(main_b, sub_b, side_b, true);
        assert_eq!(rollup.total.input_tokens, 4_000);
        assert_eq!(rollup.total.output_tokens, 1_050);
        assert_eq!(rollup.total.total_tokens(), 5_050);
        assert_eq!(rollup.total.cost_usd, None);
        assert!(rollup.total.incomplete);
        assert!(rollup.total_incomplete);

        let mut bad_wire = serde_json::to_value(&rollup).unwrap();
        bad_wire["totalIncomplete"] = serde_json::json!(false);
        assert!(serde_json::from_value::<AggregatedTokenBreakdown>(bad_wire).is_err());
    }

    #[test]
    fn aggregated_token_breakdown_sums_costs_when_all_nonzero_buckets_have_cost() {
        let main_b =
            TokenUsageBucket::from_inclusive_input(1_000, 400, 100, 300, 50, Some(0.05), false)
                .unwrap();
        let side_b =
            TokenUsageBucket::from_inclusive_input(500, 0, 0, 150, 0, Some(0.03), false).unwrap();
        let rollup = AggregatedTokenBreakdown::from_deduped_parts(
            main_b,
            TokenUsageBucket::default(),
            side_b,
            true,
        );
        assert!((rollup.total.cost_usd.unwrap() - 0.08).abs() < 1e-9);
        assert!(!rollup.total_incomplete);
        let wire = serde_json::to_value(&rollup).unwrap();
        assert_eq!(
            serde_json::from_value::<AggregatedTokenBreakdown>(wire).unwrap(),
            rollup
        );
    }

    #[test]
    fn usage_snapshot_serializes_pools_in_camel_case_and_saturating_add_prevents_overflow() {
        let snap = CanonicalUsageSnapshot {
            instance_id: "antigravity:local".into(),
            captured_at_ms: 1_700_000_000_000,
            stale: false,
            plan_tier: Some("pro".into()),
            windows: vec![UsageWindowQuota {
                pool: UsagePoolKind::ThirdParty,
                window_id: NonEmptyString::try_new("claude-pool").unwrap(),
                label: "Third-Party".into(),
                used_percent: Some(100.0),
                remaining_percent: Some(0.0),
                reset_at_ms: Some(1_700_007_200_000),
                exhausted: true,
            }],
            unavailable_reason: None,
        };
        let val = serde_json::to_value(&snap).unwrap();
        assert_eq!(val["windows"][0]["pool"], "thirdParty");
        assert_eq!(
            serde_json::from_value::<CanonicalUsageSnapshot>(val).unwrap(),
            snap
        );

        let mut a = TokenUsageBucket {
            input_tokens: u64::MAX - 2,
            ..Default::default()
        };
        a.add_assign_bucket(&TokenUsageBucket {
            input_tokens: 10,
            ..Default::default()
        });
        assert_eq!(a.input_tokens, u64::MAX);
    }
}
