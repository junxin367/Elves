//! 单一实时流事件模型、`Commit-before-Publish` 单调 `stream_seq` 与计划作用域契约（U0-2 / ARCH-103）。

use std::num::NonZeroU64;

use serde::{Deserialize, Serialize};

use super::NonEmptyString;
use super::input::InputRecordState;
use super::turn::{CanonicalTurnItem, CanonicalTurnLifecycle, PlanEntrySnapshot, TurnOrigin};

/// 计划事件作用域枚举。
///
/// 用户明确要求保留既有产品体验语义：AGY 与 Codex 下发 `"turn"`（单轮计划），
/// Claude 下发 `"session"`（跨轮会话计划），仅消除前端 `isClaudeThread` 实例名硬编码特判。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlanScope {
    Turn,
    Session,
}

/// 统一实时流事件载荷（替代三后端各自的异构流事件协议）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StreamEventPayload {
    #[serde(rename_all = "camelCase")]
    TurnLifecycleChanged {
        turn_id: NonEmptyString,
        origin: TurnOrigin,
        lifecycle: CanonicalTurnLifecycle,
    },
    #[serde(rename_all = "camelCase")]
    TurnItemUpserted {
        turn_id: NonEmptyString,
        item: CanonicalTurnItem,
    },
    #[serde(rename_all = "camelCase")]
    TurnPlanUpdated {
        turn_id: NonEmptyString,
        scope: PlanScope,
        entries: Vec<PlanEntrySnapshot>,
    },
    #[serde(rename_all = "camelCase")]
    InputLedgerUpdated {
        client_message_id: NonEmptyString,
        state: InputRecordState,
    },
    #[serde(rename_all = "camelCase")]
    PendingInteractionChanged {
        interaction_id: NonEmptyString,
        active: bool,
    },
    #[serde(rename_all = "camelCase")]
    ThreadTitleReconciled {
        title: String,
        applied_revision: u64,
    },
}

/// 带会话级单调递增正整数 `stream_seq` 的统一会话流帧。
///
/// `Commit-before-Publish` 契约：后端必须在 SQLite WAL 投影事务 `COMMIT` 成功后才发布该帧，
/// 客户端对 `stream_seq <= applied_seq` 的重复/乱序帧执行幂等忽略。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStreamEvent {
    pub thread_id: NonEmptyString,
    pub stream_seq: NonZeroU64,
    pub emitted_at_ms: i64,
    pub event: StreamEventPayload,
}

impl SessionStreamEvent {
    pub const fn is_valid_committed_seq(&self) -> bool {
        self.stream_seq.get() > 0
    }

    /// 客户端幂等接收判定：仅当 `stream_seq > applied_seq` 时应用该帧。
    pub const fn should_apply_after(&self, applied_seq: u64) -> bool {
        self.stream_seq.get() > applied_seq
    }

    /// 校验流事件序列是否严格单调递增且起始序号 `> 0`。
    pub fn verify_monotonic_sequence(events: &[Self]) -> Result<(), &'static str> {
        let mut prev_seq = 0u64;
        for frame in events {
            let seq = frame.stream_seq.get();
            if seq <= prev_seq {
                return Err("SessionStreamEvent.stream_seq must strictly increase");
            }
            prev_seq = seq;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::turn::CompletedOutcome;

    fn nes(s: &str) -> NonEmptyString {
        NonEmptyString::try_new(s).unwrap()
    }

    fn nz(v: u64) -> NonZeroU64 {
        NonZeroU64::new(v).unwrap()
    }

    fn sample_plan_frame(seq: u64, scope: PlanScope) -> SessionStreamEvent {
        SessionStreamEvent {
            thread_id: nes("thread-1"),
            stream_seq: nz(seq),
            emitted_at_ms: 1_000 + seq as i64,
            event: StreamEventPayload::TurnPlanUpdated {
                turn_id: nes("turn-1"),
                scope,
                entries: vec![PlanEntrySnapshot {
                    content: "Step A".into(),
                    status: "completed".into(),
                }],
            },
        }
    }

    #[test]
    fn plan_scope_serializes_turn_and_session_explicitly() {
        let turn_frame = sample_plan_frame(1, PlanScope::Turn);
        let session_frame = sample_plan_frame(2, PlanScope::Session);
        let v1 = serde_json::to_value(&turn_frame).unwrap();
        let v2 = serde_json::to_value(&session_frame).unwrap();
        assert_eq!(v1["event"]["type"], "turnPlanUpdated");
        assert_eq!(v1["event"]["scope"], "turn");
        assert_eq!(v2["event"]["scope"], "session");
    }

    #[test]
    fn stream_seq_monotonic_verification_accepts_strictly_increasing_frames() {
        let seq = vec![
            sample_plan_frame(1, PlanScope::Turn),
            sample_plan_frame(2, PlanScope::Turn),
            sample_plan_frame(5, PlanScope::Turn),
        ];
        assert!(SessionStreamEvent::verify_monotonic_sequence(&seq).is_ok());
    }

    #[test]
    fn stream_seq_rejects_zero_at_deserialization_and_duplicate_or_regressing_seq() {
        let zero_seq = r#"{"threadId":"t-1","streamSeq":0,"emittedAtMs":100,"event":{"type":"threadTitleReconciled","title":"x","appliedRevision":1}}"#;
        assert!(serde_json::from_str::<SessionStreamEvent>(zero_seq).is_err());

        let blank_thread = r#"{"threadId":"  ","streamSeq":1,"emittedAtMs":100,"event":{"type":"threadTitleReconciled","title":"x","appliedRevision":1}}"#;
        assert!(serde_json::from_str::<SessionStreamEvent>(blank_thread).is_err());

        let blank_turn = r#"{"threadId":"t-1","streamSeq":1,"emittedAtMs":100,"event":{"type":"turnPlanUpdated","turnId":"   ","scope":"turn","entries":[]}}"#;
        assert!(serde_json::from_str::<SessionStreamEvent>(blank_turn).is_err());

        let dup = vec![
            sample_plan_frame(3, PlanScope::Turn),
            sample_plan_frame(3, PlanScope::Turn),
        ];
        assert!(SessionStreamEvent::verify_monotonic_sequence(&dup).is_err());

        let regress = vec![
            sample_plan_frame(4, PlanScope::Turn),
            sample_plan_frame(2, PlanScope::Turn),
        ];
        assert!(SessionStreamEvent::verify_monotonic_sequence(&regress).is_err());
    }

    #[test]
    fn idempotent_receiver_ignores_frames_at_or_below_applied_seq() {
        let f3 = sample_plan_frame(3, PlanScope::Session);
        assert!(f3.is_valid_committed_seq());
        assert!(f3.should_apply_after(0));
        assert!(f3.should_apply_after(2));
        assert!(!f3.should_apply_after(3));
        assert!(!f3.should_apply_after(9));
    }

    #[test]
    fn lifecycle_and_title_stream_events_roundtrip_via_json() {
        let ev = SessionStreamEvent {
            thread_id: nes("t-9"),
            stream_seq: nz(12),
            emitted_at_ms: 9_000,
            event: StreamEventPayload::TurnLifecycleChanged {
                turn_id: nes("turn-2"),
                origin: TurnOrigin::ChatSent,
                lifecycle: CanonicalTurnLifecycle::Completed {
                    started_at_ms: 8_000,
                    completed_at_ms: 9_000,
                    outcome: CompletedOutcome::Normal,
                    auto_continuation: false,
                },
            },
        };
        let encoded = serde_json::to_string(&ev).unwrap();
        let decoded: SessionStreamEvent = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, ev);
    }

    #[test]
    fn input_ledger_stream_event_embeds_mutually_exclusive_state() {
        let ev = SessionStreamEvent {
            thread_id: nes("t-1"),
            stream_seq: nz(7),
            emitted_at_ms: 500,
            event: StreamEventPayload::InputLedgerUpdated {
                client_message_id: nes("cm-1"),
                state: InputRecordState::Committed {
                    turn_id: nes("turn-1"),
                    native_item_id: nes("native-1"),
                    committed_at_ms: 500,
                },
            },
        };
        let val = serde_json::to_value(&ev).unwrap();
        assert_eq!(val["streamSeq"], 7);
        assert_eq!(val["event"]["state"]["state"], "committed");
    }

    #[test]
    fn turn_item_upserted_roundtrips_ast_and_subagent_and_rejects_blank_ids() {
        use crate::kernel::turn::{PromptAstNode, PromptInputAst, ToolExecutionStatus};

        let user_item = CanonicalTurnItem::UserMessage {
            id: nes("u1"),
            ast: PromptInputAst {
                nodes: vec![
                    PromptAstNode::Skill {
                        skill_id: "review".into(),
                        display_name: "review".into(),
                        trigger_syntax: "/review".into(),
                    },
                    PromptAstNode::FileMention {
                        relative_path: "src/lib.rs".into(),
                        line_range: Some((10, 42)),
                    },
                    PromptAstNode::Text {
                        text: "check".into(),
                    },
                ],
                attachment_batch_id: Some("batch-1".into()),
            },
            created_at_ms: Some(1_234),
        };
        let sub_item = CanonicalTurnItem::SubagentCall {
            id: nes("sub-call-1"),
            child_id: nes("child-9"),
            role: Some("Auditor".into()),
            independent_lifecycle: true,
            active_duration_ms: Some(14_200),
            status: ToolExecutionStatus::Completed,
        };
        let ev = SessionStreamEvent {
            thread_id: nes("t-1"),
            stream_seq: nz(8),
            emitted_at_ms: 900,
            event: StreamEventPayload::TurnItemUpserted {
                turn_id: nes("turn-1"),
                item: user_item,
            },
        };
        assert_eq!(
            serde_json::from_value::<SessionStreamEvent>(serde_json::to_value(&ev).unwrap())
                .unwrap(),
            ev
        );
        assert_eq!(
            serde_json::from_value::<CanonicalTurnItem>(serde_json::to_value(&sub_item).unwrap())
                .unwrap(),
            sub_item
        );
        assert!(
            serde_json::from_str::<CanonicalTurnItem>(
                r#"{"kind":"agentMessage","id":"  ","text":"hi","streaming":false}"#
            )
            .is_err()
        );
    }

    #[test]
    fn input_ledger_monotonic_lifecycle_has_zero_pending_booleans() {
        use crate::kernel::input::VerificationHoldReason;

        let mut st = InputRecordState::Queued {
            position: 2,
            paused: false,
        };
        st.transition_to(InputRecordState::Dispatched {
            dispatched_at_ms: 1_000,
            attempt: 1,
        })
        .unwrap();
        st.transition_to(InputRecordState::Dispatched {
            dispatched_at_ms: 1_200,
            attempt: 2,
        })
        .unwrap();
        st.transition_to(InputRecordState::PendingSteer {
            accepted_at_ms: 1_300,
            target_turn_id: nes("turn-1"),
        })
        .unwrap();
        st.transition_to(InputRecordState::PendingVerification {
            since_ms: 1_500,
            hold_reason: VerificationHoldReason::AmbiguousDuplicateWithoutNativeId {
                pending_count: 2,
                observed_native_count: 1,
            },
            abandon_unlock_at_ms: 181_500,
        })
        .unwrap();
        st.transition_to(InputRecordState::Committed {
            turn_id: nes("turn-1"),
            native_item_id: nes("item-7"),
            committed_at_ms: 2_000,
        })
        .unwrap();
        assert!(st.is_terminal());

        let val = serde_json::to_value(&st).unwrap();
        let obj = val.as_object().unwrap();
        assert!(!obj.contains_key("pendingSteering"));
        assert!(!obj.contains_key("nativeMatched"));
        assert!(!obj.contains_key("settled"));
        assert_eq!(obj.len(), 4);
        assert_eq!(serde_json::from_value::<InputRecordState>(val).unwrap(), st);
    }
}
