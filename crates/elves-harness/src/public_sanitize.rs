//! 对外 HTTP / WS / SSE / 回放缓存出口的统一内部字段（`_` 前缀）剥离模块。
//!
//! ARCH-001：真源与纯 `serde_json` 单元测试已迁入叶级协议 crate [`elves_protocol_types::public_sanitize`]，
//! 本文件作为薄重导出层保持 `crate::public_sanitize::*` 100% 兼容，
//! 并保留依赖 `crate::session_metrics_cost` 的集成回归测试。

#[allow(unused_imports)]
pub(crate) use elves_protocol_types::public_sanitize::*;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{SanitizeProfile, assert_no_leaked_internal_keys};

    #[test]
    fn assert_guard_allows_composer_draft_offset_and_session_metrics_cost_clears_billing_keys() {
        let draft_envelope = json!({
            "composerDraft": {
                "skills": [{ "name": "demo", "_offset": 4 }]
            }
        });
        assert_no_leaked_internal_keys(&draft_envelope, SanitizeProfile::Strict);

        let mut metrics = json!({ "source": "codex", "totalTokens": 100 });
        crate::session_metrics_cost::attach(
            &mut metrics,
            json!([{ "model": "gpt-5", "inputTokens": 100, "outputTokens": 10 }]),
            true,
        );
        crate::session_metrics_cost::attach_session(
            &mut metrics,
            json!([{ "model": "gpt-5", "inputTokens": 100, "outputTokens": 10 }]),
            true,
        );
        let enriched = crate::session_metrics_cost::with_prices(metrics, &json!({}));
        assert_no_leaked_internal_keys(&enriched, SanitizeProfile::Strict);
        for key in [
            "_billingParts",
            "_billingComplete",
            "_sessionBillingParts",
            "_sessionBillingComplete",
        ] {
            assert!(
                enriched.get(key).is_none(),
                "session_metrics_cost 对外输出不得残留 {key}"
            );
        }
    }
}
