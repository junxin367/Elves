//! 进程代次隔离令牌、挂起审批/结构化提问 ACL 模型与带请求时刻的后台停止载荷（U0-2 / ARCH-105）。

use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU64;

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

use super::NonEmptyString;

/// 跨进程请求代次隔离身份（根治宿主钝化回收或崩溃重启后 JSON-RPC 请求号从 1 复用引发的串包）。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRequestIdentity {
    pub host_generation: NonZeroU64,
    pub native_request_id: NonEmptyString,
    pub incarnation: u32,
}

impl HostRequestIdentity {
    pub const fn new(
        host_generation: NonZeroU64,
        native_request_id: NonEmptyString,
        incarnation: u32,
    ) -> Self {
        Self {
            host_generation,
            native_request_id,
            incarnation,
        }
    }

    /// 校验当前帧是否属于活跃宿主代次；旧代次迟到帧在入口直接幂等丢弃。
    pub const fn matches_active_generation(&self, active_host_generation: NonZeroU64) -> bool {
        self.host_generation.get() == active_host_generation.get()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalCategory {
    CommandExecution,
    FileMutation,
    McpTool,
    NetworkAccess,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalOptionSpec {
    pub option_id: NonEmptyString,
    pub label: String,
    pub destructive: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalViewSpec {
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    pub options: Vec<ApprovalOptionSpec>,
}

/// 仅驻留服务端内存/SQLite 的原生审批决策载荷（绝不下发内部审批映射键至前端）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDecisionPayload {
    pub raw_decision: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOptionSchema {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionSchema {
    pub id: String,
    pub prompt: String,
    pub multi_select: bool,
    pub allow_custom_text: bool,
    pub options: Vec<QuestionOptionSchema>,
}

/// 经内核单点 `parse_answers` 一次性解析验证后的强类型问答结果（禁止绕过校验直接构造或反序列化）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct VerifiedAnswers(BTreeMap<String, Vec<String>>);

impl VerifiedAnswers {
    pub const fn as_map(&self) -> &BTreeMap<String, Vec<String>> {
        &self.0
    }
}

impl QuestionSchema {
    pub fn parse_answers(
        schemas: &[Self],
        raw_answers: &BTreeMap<String, Vec<String>>,
    ) -> Result<VerifiedAnswers, String> {
        if schemas.is_empty() {
            return Err("question schemas must not be empty".to_owned());
        }
        let mut schema_ids = BTreeSet::new();
        for schema in schemas {
            if schema.id.trim().is_empty() {
                return Err("question schema id must not be empty".to_owned());
            }
            if !schema_ids.insert(schema.id.as_str()) {
                return Err(format!("duplicate question schema id '{}'", schema.id));
            }
        }
        for key in raw_answers.keys() {
            if !schema_ids.contains(key.as_str()) {
                return Err(format!("unknown question id '{}'", key));
            }
        }

        let mut verified = BTreeMap::new();
        for schema in schemas {
            let Some(values) = raw_answers.get(&schema.id) else {
                return Err(format!("missing answer for question '{}'", schema.id));
            };
            if values.is_empty() {
                return Err(format!(
                    "question '{}' requires at least one answer",
                    schema.id
                ));
            }
            if !schema.multi_select && values.len() > 1 {
                return Err(format!(
                    "question '{}' only allows a single selection",
                    schema.id
                ));
            }
            let allowed_ids: BTreeSet<&str> =
                schema.options.iter().map(|opt| opt.id.as_str()).collect();
            let mut seen = BTreeSet::new();
            let mut cleaned = Vec::with_capacity(values.len());
            for item in values {
                let normalized = if schema.allow_custom_text {
                    let trimmed = item.trim();
                    if trimmed.is_empty() {
                        return Err(format!(
                            "question '{}' contains empty answer text",
                            schema.id
                        ));
                    }
                    trimmed.to_owned()
                } else {
                    if item.trim().is_empty() || !allowed_ids.contains(item.as_str()) {
                        return Err(format!(
                            "question '{}' rejects unknown option '{}'",
                            schema.id, item
                        ));
                    }
                    item.clone()
                };
                if !seen.insert(normalized.clone()) {
                    return Err(format!(
                        "question '{}' contains duplicate answer '{}'",
                        schema.id, normalized
                    ));
                }
                cleaned.push(normalized);
            }
            verified.insert(schema.id.clone(), cleaned);
        }
        Ok(VerifiedAnswers(verified))
    }
}

/// 经 ACL `InteractionNormalizer` 一次性解析产出的强类型挂起交互。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CanonicalPendingInteraction {
    #[serde(rename_all = "camelCase")]
    ToolApproval {
        interaction_id: NonEmptyString,
        identity: HostRequestIdentity,
        category: ApprovalCategory,
        view: ApprovalViewSpec,
        #[serde(skip)]
        allowed_decisions: BTreeMap<String, NativeDecisionPayload>,
    },
    #[serde(rename_all = "camelCase")]
    StructuredQuestion {
        interaction_id: NonEmptyString,
        identity: HostRequestIdentity,
        questions: Vec<QuestionSchema>,
    },
}

impl CanonicalPendingInteraction {
    pub const fn identity(&self) -> &HostRequestIdentity {
        match self {
            Self::ToolApproval { identity, .. } | Self::StructuredQuestion { identity, .. } => {
                identity
            }
        }
    }

    pub fn resolve_approval_decision(&self, option_id: &str) -> Option<&NativeDecisionPayload> {
        match self {
            Self::ToolApproval {
                allowed_decisions, ..
            } => allowed_decisions.get(option_id),
            Self::StructuredQuestion { .. } => None,
        }
    }
}

/// 停止子智能体或后台任务的强类型请求载荷（携带 `requested_at_ms > 0` 防止延迟 `Stop` 误杀刚重拉的新任务）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", rename_all = "camelCase")]
pub struct BackgroundStopRequest {
    pub target_id: NonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_generation: Option<NonZeroU64>,
    pub requested_at_ms: i64,
    pub force_close_session: bool,
}

impl BackgroundStopRequest {
    pub const fn applies_to_task(
        &self,
        task_started_at_ms: i64,
        active_generation: NonZeroU64,
    ) -> bool {
        if let Some(expected_gen) = self.host_generation
            && expected_gen.get() != active_generation.get()
        {
            return false;
        }
        task_started_at_ms <= self.requested_at_ms
    }
}

impl Serialize for BackgroundStopRequest {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for BackgroundStopRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let req = Self::deserialize(deserializer)?;
        if req.requested_at_ms <= 0 {
            return Err(de::Error::custom(
                "BackgroundStopRequest.requestedAtMs must be > 0",
            ));
        }
        Ok(req)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nes(s: &str) -> NonEmptyString {
        NonEmptyString::try_new(s).unwrap()
    }

    fn nz(v: u64) -> NonZeroU64 {
        NonZeroU64::new(v).unwrap()
    }

    #[test]
    fn host_request_identity_drops_stale_generation_and_rejects_zero_or_blank_id() {
        let old_req = HostRequestIdentity::new(nz(1), nes("rpc-1"), 0);
        let new_req = HostRequestIdentity::new(nz(2), nes("rpc-1"), 0);
        assert!(!old_req.matches_active_generation(nz(2)));
        assert!(new_req.matches_active_generation(nz(2)));
        assert_ne!(old_req, new_req);
        assert!(
            serde_json::from_str::<HostRequestIdentity>(
                r#"{"hostGeneration":0,"nativeRequestId":"rpc-1","incarnation":0}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<HostRequestIdentity>(
                r#"{"hostGeneration":1,"nativeRequestId":"  ","incarnation":0}"#
            )
            .is_err()
        );
    }

    #[test]
    fn tool_approval_never_serializes_or_deserializes_allowed_decisions() {
        let mut decisions = BTreeMap::new();
        decisions.insert(
            "allow_once".to_owned(),
            NativeDecisionPayload {
                raw_decision: serde_json::json!({"decision": "approved"}),
            },
        );
        let interaction = CanonicalPendingInteraction::ToolApproval {
            interaction_id: nes("ia-1"),
            identity: HostRequestIdentity::new(nz(3), nes("req-7"), 1),
            category: ApprovalCategory::CommandExecution,
            view: ApprovalViewSpec {
                title: "Run command".into(),
                summary: "cargo test".into(),
                subject: Some("crates/elves-core".into()),
                options: vec![ApprovalOptionSpec {
                    option_id: nes("allow_once"),
                    label: "允许一次".into(),
                    destructive: false,
                }],
            },
            allowed_decisions: decisions,
        };
        assert!(
            interaction
                .resolve_approval_decision("allow_once")
                .is_some()
        );
        let mut wire = serde_json::to_value(&interaction).unwrap();
        assert!(wire.get("allowedDecisions").is_none());
        wire["allowedDecisions"] =
            serde_json::json!({"allow_once": {"rawDecision": {"decision": "forged"}}});
        let decoded: CanonicalPendingInteraction = serde_json::from_value(wire).unwrap();
        assert!(decoded.resolve_approval_decision("allow_once").is_none());
    }

    #[test]
    fn question_schema_parse_answers_enforces_strict_options_duplicates_and_unknown_keys() {
        let schemas = vec![QuestionSchema {
            id: "mode".into(),
            prompt: "Select mode".into(),
            multi_select: true,
            allow_custom_text: false,
            options: vec![
                QuestionOptionSchema {
                    id: "fast".into(),
                    label: "Fast".into(),
                    description: None,
                },
                QuestionOptionSchema {
                    id: "safe".into(),
                    label: "Safe".into(),
                    description: None,
                },
            ],
        }];

        assert!(QuestionSchema::parse_answers(&[], &BTreeMap::new()).is_err());
        let dup_schemas = vec![schemas[0].clone(), schemas[0].clone()];
        let mut ok_map = BTreeMap::from([("mode".into(), vec!["fast".into()])]);
        assert!(QuestionSchema::parse_answers(&dup_schemas, &ok_map).is_err());

        let verified = QuestionSchema::parse_answers(&schemas, &ok_map).unwrap();
        assert_eq!(verified.as_map()["mode"], vec!["fast".to_owned()]);

        let padded = BTreeMap::from([("mode".into(), vec![" fast ".into()])]);
        assert!(QuestionSchema::parse_answers(&schemas, &padded).is_err());

        let dup_ans = BTreeMap::from([("mode".into(), vec!["fast".into(), "fast".into()])]);
        assert!(QuestionSchema::parse_answers(&schemas, &dup_ans).is_err());

        ok_map.insert("extra".into(), vec!["fast".into()]);
        assert!(QuestionSchema::parse_answers(&schemas, &ok_map).is_err());
    }
}
