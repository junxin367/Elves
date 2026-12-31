//! 三维四态能力协商 Schema（`Session / Catalog / OpenIn / SidebarRow`）（U0-2 / ARCH-104 / OPT-044）。

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

use super::NonEmptyString;
use super::stream::PlanScope;

string_backed_open_enum!(CapabilityPrerequisite, {
    SwitchToApiMode => "switchToApiMode",
    OnboardingTerminal => "onboardingTerminal",
    StartWslDistro => "startWslDistro",
    AuthenticateAccount => "authenticateAccount",
    EnableInstance => "enableInstance",
});

string_backed_open_enum!(CapabilityBlocker, {
    TurnRunning => "turnRunning",
    WaitingApproval => "waitingApproval",
    WaitingQuestion => "waitingQuestion",
    ScheduledSendPending => "scheduledSendPending",
    ExternalOccupancy => "externalOccupancy",
    ReadOnlyTranscript => "readOnlyTranscript",
    StorageUnavailable => "storageUnavailable",
});

string_backed_open_enum!(OpenInIconKind, {
    Terminal => "terminal",
    VsCode => "vsCode",
    Cursor => "cursor",
    Windsurf => "windsurf",
    Explorer => "explorer",
    Browser => "browser",
});

/// 统一四态互斥能力协商枚举（彻底根除前端按实例名/模型名/ID 前缀猜测能力，非可用态 `reason` 必非空）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum CapabilityState {
    Available,
    #[serde(rename_all = "camelCase")]
    UnsupportedByProtocol {
        reason: NonEmptyString,
    },
    #[serde(rename_all = "camelCase")]
    InstanceNotReady {
        prerequisite: CapabilityPrerequisite,
        reason: NonEmptyString,
    },
    #[serde(rename_all = "camelCase")]
    TemporarilyBlockedByState {
        blocker: CapabilityBlocker,
        reason: NonEmptyString,
    },
}

impl CapabilityState {
    pub const fn is_available(&self) -> bool {
        matches!(self, Self::Available)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactCapability {
    pub availability: CapabilityState,
    pub supports_running_queue: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkCapability {
    pub availability: CapabilityState,
    pub supports_history_turn_fork: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SideThreadCapability {
    pub ephemeral: CapabilityState,
    pub persistent: CapabilityState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageEditCapability {
    pub availability: CapabilityState,
    pub preserved_attachment_kinds: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskControlCapability {
    pub stop_single: CapabilityState,
    pub stop_all: CapabilityState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalCapability {
    pub availability: CapabilityState,
    pub supports_attachments: bool,
    pub supports_pause_resume: bool,
    pub supports_edit_delete: bool,
    pub lifecycle_scope: PlanScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readonly_notice: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionSchemaKind {
    SingleMode,
    ApprovalAndSandbox,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionApplyTiming {
    Immediate,
    NextTurn,
    RestartSession,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionCapability {
    pub schema: PermissionSchemaKind,
    pub options: Vec<String>,
    pub apply_timing: PermissionApplyTiming,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillTriggerSyntax {
    SlashCommand,
    DollarToken,
    AtMention,
}

/// 维度一：会话运行态与交互控制能力（`SessionCapabilities`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCapabilities {
    pub send: CapabilityState,
    pub steer: CapabilityState,
    pub compact: CompactCapability,
    pub fork: ForkCapability,
    pub side_thread: SideThreadCapability,
    pub turn_retry: CapabilityState,
    pub message_edit: MessageEditCapability,
    pub background_task_control: BackgroundTaskControlCapability,
    pub goal: GoalCapability,
    pub permissions: PermissionCapability,
    pub plan_scope: PlanScope,
    pub skill_syntax: SkillTriggerSyntax,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillOriginScope {
    User,
    Workspace,
    Builtin,
    Plugin,
}

/// 经 ACL 归一化的技能描述符（消除 `claude-skill:` 等伪路径前缀泄漏）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalSkillDescriptor {
    pub skill_id: String,
    pub name: String,
    pub description: String,
    pub scope: SkillOriginScope,
    pub trigger_token: String,
    pub enabled: bool,
}

impl CanonicalSkillDescriptor {
    pub fn has_leaked_pseudo_path_prefix(&self) -> bool {
        self.skill_id.starts_with("claude-skill:")
            || self.trigger_token.starts_with("claude-skill:")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptOptimizationCapability {
    pub availability: CapabilityState,
    pub supported_efforts: Vec<String>,
}

/// 维度二：模型、技能目录与提示词优化能力（`CatalogCapabilities`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCapabilities {
    pub catalog_scope_key: NonEmptyString,
    pub fast_mode: CapabilityState,
    pub supported_reasoning_efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_context_window: Option<u64>,
    pub prompt_optimization: PromptOptimizationCapability,
    pub skills: Vec<CanonicalSkillDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInTargetCapability {
    pub id: NonEmptyString,
    pub label: String,
    pub icon_kind: OpenInIconKind,
    pub availability: CapabilityState,
}

/// 维度三：外部编辑器与终端恢复打开能力（`OpenInCapabilities`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInCapabilities {
    pub targets: Vec<OpenInTargetCapability>,
}

/// 侧栏与优先事项单行能力（用户明确要求 OPT-044 / D-U2=A：待审批、待回复、未读活跃及 4 种待定时发送叠加态
/// 一律禁止优先事项批量清除与右键移出分组，且在「状态优先」排序中保持原层不变；反序列化强校验双向等价性）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", rename_all = "camelCase")]
pub struct SidebarRowCapabilities {
    pub priority_clearable: bool,
    pub priority_clear_state: CapabilityState,
    pub keep_original_priority_tier: bool,
}

impl SidebarRowCapabilities {
    pub fn allowed() -> Self {
        Self {
            priority_clearable: true,
            priority_clear_state: CapabilityState::Available,
            keep_original_priority_tier: true,
        }
    }

    pub fn blocked(blocker: CapabilityBlocker, reason: NonEmptyString) -> Self {
        Self {
            priority_clearable: false,
            priority_clear_state: CapabilityState::TemporarilyBlockedByState { blocker, reason },
            keep_original_priority_tier: true,
        }
    }
}

impl Serialize for SidebarRowCapabilities {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for SidebarRowCapabilities {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let row = Self::deserialize(deserializer)?;
        if row.priority_clearable != row.priority_clear_state.is_available() {
            return Err(de::Error::custom(
                "SidebarRowCapabilities.priorityClearable must match priorityClearState.is_available()",
            ));
        }
        Ok(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nes(s: &str) -> NonEmptyString {
        NonEmptyString::try_new(s).unwrap()
    }

    #[test]
    fn capability_state_four_variants_serialize_and_reject_blank_reason() {
        let av = serde_json::to_value(CapabilityState::Available).unwrap();
        assert_eq!(av, serde_json::json!({"state": "available"}));

        let unsup = serde_json::to_value(CapabilityState::UnsupportedByProtocol {
            reason: nes("当前 CLI 协议不支持侧边会话"),
        })
        .unwrap();
        assert_eq!(unsup["state"], "unsupportedByProtocol");

        let not_ready = serde_json::to_value(CapabilityState::InstanceNotReady {
            prerequisite: CapabilityPrerequisite::SwitchToApiMode,
            reason: nes("需切换至 API 模式才可使用提示词优化"),
        })
        .unwrap();
        assert_eq!(not_ready["state"], "instanceNotReady");
        assert_eq!(not_ready["prerequisite"], "switchToApiMode");

        let blocked = serde_json::to_value(CapabilityState::TemporarilyBlockedByState {
            blocker: CapabilityBlocker::ExternalOccupancy,
            reason: nes("当前会话正被外部终端占用"),
        })
        .unwrap();
        assert_eq!(blocked["state"], "temporarilyBlockedByState");
        assert_eq!(blocked["blocker"], "externalOccupancy");

        assert!(
            serde_json::from_str::<CapabilityState>(
                r#"{"state":"unsupportedByProtocol","reason":"   "}"#
            )
            .is_err()
        );
        assert!(serde_json::from_str::<CapabilityPrerequisite>(r#""   ""#).is_err());
        assert!(serde_json::from_str::<CapabilityBlocker>(r#""""#).is_err());
        assert!(serde_json::from_str::<OpenInIconKind>(r#"" \t ""#).is_err());
    }

    #[test]
    fn catalog_capabilities_roundtrips_scope_key_prompt_optimization_and_normalized_skills() {
        let skill = CanonicalSkillDescriptor {
            skill_id: "code-review".into(),
            name: "code-review".into(),
            description: "Review diffs".into(),
            scope: SkillOriginScope::User,
            trigger_token: "/code-review".into(),
            enabled: true,
        };
        assert!(!skill.has_leaked_pseudo_path_prefix());

        let cat = CatalogCapabilities {
            catalog_scope_key: nes("claude:local:api"),
            fast_mode: CapabilityState::Available,
            supported_reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
            model_context_window: Some(200_000),
            prompt_optimization: PromptOptimizationCapability {
                availability: CapabilityState::InstanceNotReady {
                    prerequisite: CapabilityPrerequisite::SwitchToApiMode,
                    reason: nes("请切换至 API 模式"),
                },
                supported_efforts: vec!["medium".into(), "high".into()],
            },
            skills: vec![skill],
        };
        let wire = serde_json::to_value(&cat).unwrap();
        assert_eq!(wire["catalogScopeKey"], "claude:local:api");
        assert_eq!(
            serde_json::from_value::<CatalogCapabilities>(wire).unwrap(),
            cat
        );
    }

    #[test]
    fn sidebar_row_capabilities_rejects_contradictory_wire_states() {
        let bad_false = r#"{"priorityClearable":false,"priorityClearState":{"state":"available"},"keepOriginalPriorityTier":true}"#;
        let bad_true = r#"{"priorityClearable":true,"priorityClearState":{"state":"temporarilyBlockedByState","blocker":"scheduledSendPending","reason":"pending"},"keepOriginalPriorityTier":true}"#;
        assert!(serde_json::from_str::<SidebarRowCapabilities>(bad_false).is_err());
        assert!(serde_json::from_str::<SidebarRowCapabilities>(bad_true).is_err());
    }

    #[test]
    fn open_in_capabilities_supports_onboarding_terminal_prerequisite() {
        let open_in = OpenInCapabilities {
            targets: vec![OpenInTargetCapability {
                id: nes("terminal"),
                label: "在终端中继续".into(),
                icon_kind: OpenInIconKind::Terminal,
                availability: CapabilityState::InstanceNotReady {
                    prerequisite: CapabilityPrerequisite::OnboardingTerminal,
                    reason: nes("需先在终端完成首次登录引导"),
                },
            }],
        };
        let wire = serde_json::to_value(&open_in).unwrap();
        assert_eq!(wire["targets"][0]["iconKind"], "terminal");
        assert_eq!(
            serde_json::from_value::<OpenInCapabilities>(wire).unwrap(),
            open_in
        );
    }
}
