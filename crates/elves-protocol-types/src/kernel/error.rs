//! 统一轮次终态错误模型（U0-2 / UI-051 / ARCH-106）。

use serde::{Deserialize, Serialize};

use crate::ElvesErrorKind;

/// 全实例轮次级终态错误唯一结构化载荷。
///
/// 用户要求（UI-051）：全实例轮次级终态报错（含配额耗尽）统一挂载至 `CanonicalTurnLifecycle::Failed`，
/// 严禁混留于过程 `items` 列表，视图层固定渲染在 `editedFilesSummary`（已编辑文件卡片）正下方。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalTurnError {
    pub kind: ElvesErrorKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub message: String,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_detail: Option<String>,
}

impl CanonicalTurnError {
    pub fn new(kind: ElvesErrorKind, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            kind,
            code: None,
            message: message.into(),
            retryable,
            http_status: None,
            provider_detail: None,
        }
    }

    pub const fn is_quota_or_rate_limit(&self) -> bool {
        matches!(
            self.kind,
            ElvesErrorKind::QuotaExhausted | ElvesErrorKind::RateLimited
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_turn_error_serializes_camel_case_and_omits_none_fields() {
        let err = CanonicalTurnError::new(
            ElvesErrorKind::QuotaExhausted,
            "Individual quota reached",
            false,
        );
        let val = serde_json::to_value(&err).expect("serialize error");
        let obj = val.as_object().expect("json object");
        assert_eq!(
            obj.get("kind").and_then(|v| v.as_str()),
            Some("quotaExhausted")
        );
        assert_eq!(
            obj.get("message").and_then(|v| v.as_str()),
            Some("Individual quota reached")
        );
        assert_eq!(obj.get("retryable").and_then(|v| v.as_bool()), Some(false));
        assert!(!obj.contains_key("code"));
        assert!(!obj.contains_key("httpStatus"));
        assert!(!obj.contains_key("providerDetail"));
    }

    #[test]
    fn canonical_turn_error_roundtrips_full_optional_metadata() {
        let err = CanonicalTurnError {
            kind: ElvesErrorKind::RateLimited,
            code: Some("rate_limit_exceeded".into()),
            message: "Too many requests".into(),
            retryable: true,
            http_status: Some(429),
            provider_detail: Some("retry-after: 12s".into()),
        };
        let raw = serde_json::to_string(&err).expect("to json");
        let parsed: CanonicalTurnError = serde_json::from_str(&raw).expect("from json");
        assert_eq!(parsed, err);
    }

    #[test]
    fn quota_and_rate_limit_classification_distinguishes_auth_and_timeout() {
        let quota = CanonicalTurnError::new(ElvesErrorKind::QuotaExhausted, "quota", false);
        let rate = CanonicalTurnError::new(ElvesErrorKind::RateLimited, "429", true);
        let auth = CanonicalTurnError::new(ElvesErrorKind::BackendAuthRequired, "login", false);
        assert!(quota.is_quota_or_rate_limit());
        assert!(rate.is_quota_or_rate_limit());
        assert!(!auth.is_quota_or_rate_limit());
    }

    #[test]
    fn quota_exhausted_remains_non_retryable_by_contract() {
        let quota = CanonicalTurnError::new(ElvesErrorKind::QuotaExhausted, "exhausted", false);
        assert!(!quota.retryable);
    }

    #[test]
    fn deserializes_minimal_wire_payload_with_defaults() {
        let raw = r#"{"kind":"localRpcTimeout","message":"timed out","retryable":true}"#;
        let parsed: CanonicalTurnError = serde_json::from_str(raw).expect("parse minimal");
        assert_eq!(parsed.kind, ElvesErrorKind::LocalRpcTimeout);
        assert_eq!(parsed.code, None);
        assert_eq!(parsed.http_status, None);
        assert!(parsed.retryable);
    }

    #[test]
    fn lifecycle_deserialization_enforces_interrupt_and_timestamp_invariants() {
        use crate::kernel::turn::CanonicalTurnLifecycle;

        let cases = [
            r#"{"status":"interrupted","startedAtMs":1000,"interruptedAtMs":2000,"disposition":"unverifiableAfterHostLost","autoContinuation":false}"#,
            r#"{"status":"interrupted","startedAtMs":1000,"disposition":"stoppedInConversation","autoContinuation":false}"#,
            r#"{"status":"interrupted","startedAtMs":1000,"disposition":"withdrawnToTerminal","autoContinuation":false}"#,
            r#"{"status":"interrupted","startedAtMs":1000,"interruptedAtMs":999,"disposition":"stoppedInConversation","autoContinuation":false}"#,
            r#"{"status":"running","startedAtMs":1000,"activeWaveIndex":0,"activeWaveStartedAtMs":999,"passiveResumed":false}"#,
            r#"{"status":"completed","startedAtMs":1000,"completedAtMs":500,"outcome":"normal","autoContinuation":false}"#,
            r#"{"status":"failed","startedAtMs":1000,"failedAtMs":999,"error":{"kind":"rateLimited","message":"429","retryable":true}}"#,
        ];
        for raw in cases {
            assert!(
                serde_json::from_str::<CanonicalTurnLifecycle>(raw).is_err(),
                "must reject {raw}"
            );
        }
    }
}
