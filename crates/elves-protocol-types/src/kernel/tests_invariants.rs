//! 终态防复活、逆向迁移拒绝、`deny_unknown_fields` 密封与额度边界不变量单测（Round 2 MUST-1）。

use super::*;

fn nes(s: &str) -> NonEmptyString {
    NonEmptyString::try_new(s).unwrap()
}

fn all_seven_input_states() -> Vec<InputRecordState> {
    vec![
        InputRecordState::Queued {
            position: 0,
            paused: false,
        },
        InputRecordState::Dispatched {
            dispatched_at_ms: 1_000,
            attempt: 1,
        },
        InputRecordState::PendingSteer {
            accepted_at_ms: 1_100,
            target_turn_id: nes("turn-1"),
        },
        InputRecordState::PendingVerification {
            since_ms: 1_200,
            hold_reason: VerificationHoldReason::UnknownDeliveryReceipt,
            abandon_unlock_at_ms: 181_200,
        },
        InputRecordState::Committed {
            turn_id: nes("turn-1"),
            native_item_id: nes("item-1"),
            committed_at_ms: 1_300,
        },
        InputRecordState::ReturnedToQueue {
            returned_at_ms: 1_400,
            paused: true,
            reason: nes("host_exited"),
        },
        InputRecordState::Cancelled {
            cancelled_at_ms: 1_500,
            reason: nes("user_cancelled"),
        },
    ]
}

#[test]
fn committed_and_cancelled_terminals_reject_transitions_to_all_seven_variants() {
    let committed_origin = InputRecordState::Committed {
        turn_id: nes("turn-committed"),
        native_item_id: nes("item-committed"),
        committed_at_ms: 5_000,
    };
    let cancelled_origin = InputRecordState::Cancelled {
        cancelled_at_ms: 5_100,
        reason: nes("removed_from_queue"),
    };

    for terminal in [committed_origin, cancelled_origin] {
        assert!(terminal.is_terminal());
        for target in all_seven_input_states() {
            let mut state = terminal.clone();
            let err = state
                .transition_to(target.clone())
                .expect_err("terminal state must reject every transition");
            assert_eq!(
                err.detail,
                "terminal InputRecordState cannot transition further",
                "{} -> {} must hit explicit terminal guard",
                terminal.state_name(),
                target.state_name()
            );
            assert_eq!(state, terminal);
        }
    }
}

#[test]
fn input_state_rejects_reverse_transitions_and_non_increasing_dispatch_attempts() {
    let mut pending_steer = InputRecordState::PendingSteer {
        accepted_at_ms: 1_000,
        target_turn_id: nes("turn-1"),
    };
    for illegal in [
        InputRecordState::Queued {
            position: 0,
            paused: false,
        },
        InputRecordState::Dispatched {
            dispatched_at_ms: 1_100,
            attempt: 1,
        },
        InputRecordState::PendingSteer {
            accepted_at_ms: 1_200,
            target_turn_id: nes("turn-2"),
        },
    ] {
        let before = pending_steer.clone();
        assert!(pending_steer.transition_to(illegal).is_err());
        assert_eq!(pending_steer, before);
    }

    let mut pending_ver = InputRecordState::PendingVerification {
        since_ms: 2_000,
        hold_reason: VerificationHoldReason::HostDisconnectedBeforeAck,
        abandon_unlock_at_ms: 182_000,
    };
    for illegal in [
        InputRecordState::Queued {
            position: 0,
            paused: true,
        },
        InputRecordState::Dispatched {
            dispatched_at_ms: 2_100,
            attempt: 1,
        },
        InputRecordState::PendingSteer {
            accepted_at_ms: 2_100,
            target_turn_id: nes("turn-1"),
        },
    ] {
        let before = pending_ver.clone();
        assert!(pending_ver.transition_to(illegal).is_err());
        assert_eq!(pending_ver, before);
    }

    let mut dispatched = InputRecordState::Dispatched {
        dispatched_at_ms: 3_000,
        attempt: 2,
    };
    for illegal in [
        InputRecordState::Dispatched {
            dispatched_at_ms: 3_100,
            attempt: 1,
        },
        InputRecordState::Dispatched {
            dispatched_at_ms: 3_200,
            attempt: 2,
        },
        InputRecordState::Queued {
            position: 0,
            paused: false,
        },
    ] {
        let before = dispatched.clone();
        assert!(dispatched.transition_to(illegal).is_err());
        assert_eq!(dispatched, before);
    }
}

#[test]
fn core_sum_types_deny_unknown_legacy_fields_at_deserialization() {
    let legacy_input = r#"{"state":"committed","turnId":"t-1","nativeItemId":"i-1","committedAtMs":100,"pendingSteering":true}"#;
    assert!(serde_json::from_str::<InputRecordState>(legacy_input).is_err());

    let extra_hold = r#"{"kind":"unknownDeliveryReceipt","legacyFlag":true}"#;
    assert!(serde_json::from_str::<VerificationHoldReason>(extra_hold).is_err());

    let legacy_lifecycle = r#"{"status":"completed","startedAtMs":100,"completedAtMs":200,"outcome":"normal","autoContinuation":false,"_nativeDone":true}"#;
    assert!(serde_json::from_str::<CanonicalTurnLifecycle>(legacy_lifecycle).is_err());

    let legacy_pagination = r#"{"mode":"fullHistoryLoaded","hasOlder":true}"#;
    assert!(serde_json::from_str::<WindowPaginationState>(legacy_pagination).is_err());

    let legacy_paged = r#"{"mode":"pagedWithOlder","olderCursor":"c1","hasOlder":true}"#;
    assert!(serde_json::from_str::<WindowPaginationState>(legacy_paged).is_err());

    let extra_disconnect = r#"{"kind":"hostDisconnectedBeforeAck","extra":1}"#;
    assert!(serde_json::from_str::<VerificationHoldReason>(extra_disconnect).is_err());
}

#[test]
fn usage_window_quota_rejects_blank_window_id_out_of_range_and_non_finite_percents() {
    for bad_json in [
        r#"{"pool":"gemini","windowId":"","label":"Gemini","exhausted":false}"#,
        r#"{"pool":"gemini","windowId":"   ","label":"Gemini","exhausted":false}"#,
        r#"{"pool":"gemini","windowId":"w1","label":"Gemini","usedPercent":-0.1,"exhausted":false}"#,
        r#"{"pool":"gemini","windowId":"w1","label":"Gemini","usedPercent":100.01,"exhausted":false}"#,
        r#"{"pool":"gemini","windowId":"w1","label":"Gemini","remainingPercent":-1.0,"exhausted":false}"#,
        r#"{"pool":"gemini","windowId":"w1","label":"Gemini","remainingPercent":100.5,"exhausted":false}"#,
    ] {
        assert!(
            serde_json::from_str::<UsageWindowQuota>(bad_json).is_err(),
            "must reject {bad_json}"
        );
    }

    for non_finite in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let q_used = UsageWindowQuota {
            pool: UsagePoolKind::Primary,
            window_id: nes("win-1"),
            label: "Primary".into(),
            used_percent: Some(non_finite),
            remaining_percent: Some(50.0),
            reset_at_ms: None,
            exhausted: false,
        };
        assert!(q_used.validate_invariants().is_err());

        let q_rem = UsageWindowQuota {
            pool: UsagePoolKind::Primary,
            window_id: nes("win-1"),
            label: "Primary".into(),
            used_percent: Some(50.0),
            remaining_percent: Some(non_finite),
            reset_at_ms: None,
            exhausted: false,
        };
        assert!(q_rem.validate_invariants().is_err());
    }

    let ok_json = r#"{"pool":"gemini","windowId":"w-ok","label":"Gemini","usedPercent":0.0,"remainingPercent":100.0,"exhausted":false}"#;
    let parsed: UsageWindowQuota = serde_json::from_str(ok_json).unwrap();
    assert_eq!(parsed.window_id.as_str(), "w-ok");
}
