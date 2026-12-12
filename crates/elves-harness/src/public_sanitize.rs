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

    use super::{
        SanitizeProfile, assert_no_leaked_internal_keys, sanitize_public_frame_with_profile,
        sanitize_public_thread,
    };

    #[test]
    fn assert_guard_allows_composer_draft_offset_and_session_metrics_cost_clears_billing_keys() {
        let draft_envelope = json!({
            "composerDraft": {
                "skills": [{ "name": "demo", "_offset": 4 }]
            }
        });
        assert_no_leaked_internal_keys(&draft_envelope, SanitizeProfile::Strict);

        let mut frame = json!({
            "method": "turn/completed",
            "_targetDevice": "dev-1",
            "params": {
                "threadId": "claude-1",
                "turn": {
                    "id": "t-1",
                    "_nativeDone": true,
                    "_stopRequested": true,
                    "items": [{ "id": "i-1", "_nativePreview": true, "_claudeAgentId": "strip", "result": { "_id": "user-doc-1", "_meta": { "v": 1 } } }]
                }
            }
        });
        sanitize_public_frame_with_profile(&mut frame, SanitizeProfile::ClaudeCompat);
        assert_no_leaked_internal_keys(&frame, SanitizeProfile::ClaudeCompat);
        assert_eq!(frame["params"]["turn"]["_nativeDone"], true);
        assert!(frame["params"]["turn"].get("_stopRequested").is_none());
        assert!(
            frame["params"]["turn"]["items"][0]
                .get("_claudeAgentId")
                .is_none()
        );
        assert_eq!(
            frame["params"]["turn"]["items"][0]["result"]["_id"], "user-doc-1",
            "工具 result 属于不透明用户载荷，必须原样保留 _id 等用户键"
        );
        assert_eq!(
            frame["params"]["turn"]["items"][0]["result"]["_meta"]["v"],
            1
        );

        let mut thread = json!({ "id": "t-1", "_internal": 1, "turns": [] });
        sanitize_public_thread(&mut thread, SanitizeProfile::Strict);
        assert_no_leaked_internal_keys(&thread, SanitizeProfile::Strict);
        assert!(thread.get("_internal").is_none());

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
