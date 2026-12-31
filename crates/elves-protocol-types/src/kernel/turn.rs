//! 规范化轮次生命周期、血统、配置转移策略、条目 AST、分页状态与超长 ID 防碰撞压缩（U0-2）。

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

use super::error::CanonicalTurnError;
pub use super::{
    ClientSchemaVersion, MAX_CANONICAL_ID_BYTES, NonEmptyString, ProviderKind, canonical_id_part,
};

/// 轮次来源三血统（区分本应用发送、只读导入与外部创建后接管续聊）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnOrigin {
    ChatSent,
    Imported,
    Adopted,
}

/// 会话中途变更模型/思考深度/Fast/权限时的声明式配置转移策略。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "plan", rename_all = "camelCase")]
pub enum ConfigTransitionPlan {
    Reuse,
    SwitchModelInSession,
    ApplyOnNextTurn,
    RestartAndResume,
    SwitchWithHandoff,
    #[serde(rename_all = "camelCase")]
    Reject {
        reason: NonEmptyString,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CompletedOutcome {
    Normal,
    EndedWithoutReply,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InterruptDisposition {
    StoppedInConversation,
    WithdrawnToTerminal,
    /// 宿主意外崩溃或服务重启无法核实真实结束时刻，`interrupted_at_ms` 必为 `None`，严禁伪造跨重启假耗时。
    UnverifiableAfterHostLost,
}

/// 轮次生命周期互斥代数模型（彻底废除 6 个 `_native*` 正交布尔键，反序列化边界强校验不变量）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    remote = "Self",
    tag = "status",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum CanonicalTurnLifecycle {
    #[serde(rename_all = "camelCase")]
    Running {
        started_at_ms: i64,
        active_wave_index: u32,
        active_wave_started_at_ms: i64,
        passive_resumed: bool,
    },
    #[serde(rename_all = "camelCase")]
    Completed {
        started_at_ms: i64,
        completed_at_ms: i64,
        outcome: CompletedOutcome,
        auto_continuation: bool,
    },
    #[serde(rename_all = "camelCase")]
    Interrupted {
        started_at_ms: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interrupted_at_ms: Option<i64>,
        disposition: InterruptDisposition,
        auto_continuation: bool,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        started_at_ms: i64,
        failed_at_ms: i64,
        error: CanonicalTurnError,
    },
}

impl CanonicalTurnLifecycle {
    pub const fn unverifiable_after_host_lost(started_at_ms: i64, auto_continuation: bool) -> Self {
        Self::Interrupted {
            started_at_ms,
            interrupted_at_ms: None,
            disposition: InterruptDisposition::UnverifiableAfterHostLost,
            auto_continuation,
        }
    }

    pub const fn validate_invariants(&self) -> Result<(), &'static str> {
        match self {
            Self::Running {
                started_at_ms,
                active_wave_started_at_ms,
                ..
            } if *active_wave_started_at_ms < *started_at_ms => {
                Err("Running.active_wave_started_at_ms must be >= started_at_ms")
            }
            Self::Completed {
                started_at_ms,
                completed_at_ms,
                ..
            } if *completed_at_ms < *started_at_ms => {
                Err("Completed.completed_at_ms must be >= started_at_ms")
            }
            Self::Interrupted {
                started_at_ms,
                interrupted_at_ms,
                disposition,
                ..
            } => match (disposition, interrupted_at_ms) {
                (InterruptDisposition::UnverifiableAfterHostLost, Some(_)) => {
                    Err("UnverifiableAfterHostLost must keep interrupted_at_ms as None")
                }
                (InterruptDisposition::UnverifiableAfterHostLost, None) => Ok(()),
                (
                    InterruptDisposition::StoppedInConversation
                    | InterruptDisposition::WithdrawnToTerminal,
                    None,
                ) => Err("StoppedInConversation and WithdrawnToTerminal require interrupted_at_ms"),
                (
                    InterruptDisposition::StoppedInConversation
                    | InterruptDisposition::WithdrawnToTerminal,
                    Some(ts),
                ) if *ts < *started_at_ms => {
                    Err("Interrupted.interrupted_at_ms must be >= started_at_ms")
                }
                _ => Ok(()),
            },
            Self::Failed {
                started_at_ms,
                failed_at_ms,
                ..
            } if *failed_at_ms < *started_at_ms => {
                Err("Failed.failed_at_ms must be >= started_at_ms")
            }
            _ => Ok(()),
        }
    }
}

impl Serialize for CanonicalTurnLifecycle {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for CanonicalTurnLifecycle {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let parsed = Self::deserialize(deserializer)?;
        parsed.validate_invariants().map_err(de::Error::custom)?;
        Ok(parsed)
    }
}

/// 用户输入与历史编辑共享结构化语法树节点（零前端正则反解析）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PromptAstNode {
    #[serde(rename_all = "camelCase")]
    Text { text: String },
    #[serde(rename_all = "camelCase")]
    Skill {
        skill_id: String,
        display_name: String,
        trigger_syntax: String,
    },
    #[serde(rename_all = "camelCase")]
    FileMention {
        relative_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        line_range: Option<(u32, u32)>,
    },
    #[serde(rename_all = "camelCase")]
    QuoteBlock {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_item_id: Option<String>,
        quoted_text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptInputAst {
    pub nodes: Vec<PromptAstNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_batch_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolSemanticKind {
    ShellCommand,
    FileRead,
    FileEdit,
    FileSearch,
    WebFetch,
    McpCall,
    TodoPlan,
    SubagentDispatch,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolExecutionStatus {
    Pending,
    Running,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntrySnapshot {
    pub content: String,
    pub status: String,
}

/// 经 ACL `ItemNormalizer::parse` 一次性产出的强类型轮次条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CanonicalTurnItem {
    #[serde(rename_all = "camelCase")]
    UserMessage {
        id: NonEmptyString,
        ast: PromptInputAst,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        created_at_ms: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    AgentMessage {
        id: NonEmptyString,
        text: String,
        streaming: bool,
    },
    #[serde(rename_all = "camelCase")]
    Reasoning {
        id: NonEmptyString,
        summary: String,
        redacted: bool,
    },
    #[serde(rename_all = "camelCase")]
    ToolCall {
        id: NonEmptyString,
        title: String,
        semantic: ToolSemanticKind,
        status: ToolExecutionStatus,
        payload: serde_json::Value,
    },
    #[serde(rename_all = "camelCase")]
    SubagentCall {
        id: NonEmptyString,
        child_id: NonEmptyString,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<String>,
        independent_lifecycle: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_duration_ms: Option<u64>,
        status: ToolExecutionStatus,
    },
    #[serde(rename_all = "camelCase")]
    QuestionReply {
        id: NonEmptyString,
        request_id: NonEmptyString,
        answers_summary: String,
    },
    #[serde(rename_all = "camelCase")]
    PlanSnapshot {
        id: NonEmptyString,
        entries: Vec<PlanEntrySnapshot>,
    },
    #[serde(rename_all = "camelCase")]
    ContextCompaction {
        id: NonEmptyString,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        compacted_at_ms: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    SystemNotice {
        id: NonEmptyString,
        code: String,
        message: String,
    },
}

/// 双向历史窗口分页互斥代数模型（接口契约 2.5，反序列化严拒未知/旧版布尔分页键）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    remote = "Self",
    tag = "mode",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum WindowPaginationState {
    UnhydratedLiveTail,
    FullHistoryLoaded,
    #[serde(rename_all = "camelCase")]
    PagedWithOlder {
        older_cursor: NonEmptyString,
    },
    #[serde(rename_all = "camelCase")]
    DetachedWindow {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        older_cursor: Option<NonEmptyString>,
        newer_cursor: NonEmptyString,
    },
}

impl Serialize for WindowPaginationState {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for WindowPaginationState {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        if let Some(obj) = value.as_object()
            && matches!(
                obj.get("mode").and_then(|v| v.as_str()),
                Some("unhydratedLiveTail" | "fullHistoryLoaded")
            )
            && obj.len() > 1
        {
            return Err(de::Error::custom(
                "unknown field in WindowPaginationState unit variant",
            ));
        }
        Self::deserialize(value).map_err(de::Error::custom)
    }
}
