//! 多实例统一内核跨模块契约与反序列化边界单测（MUST-1～MUST-5）。

use std::collections::BTreeMap;
use std::num::NonZeroU64;

use super::*;
use crate::ElvesErrorKind;

fn nes(s: &str) -> NonEmptyString {
    NonEmptyString::try_new(s).unwrap()
}

fn nz(v: u64) -> NonZeroU64 {
    NonZeroU64::new(v).unwrap()
}

fn roundtrip_json<T>(val: &T) -> T
where
    T: serde::Serialize + serde::de::DeserializeOwned,
{
    serde_json::from_value(serde_json::to_value(val).unwrap()).unwrap()
}

#[test]
fn sha256_matches_nist_fips_180_4_standard_vectors() {
    assert_eq!(
        kernel_sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        kernel_sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        kernel_sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
}

#[test]
fn sha256_handles_exact_55_56_64_and_128_byte_padding_boundaries() {
    let b55 = kernel_sha256_hex(&vec![b'a'; 55]);
    let b56 = kernel_sha256_hex(&vec![b'a'; 56]);
    let b64 = kernel_sha256_hex(&vec![b'a'; 64]);
    let b128 = kernel_sha256_hex(&vec![b'a'; 128]);
    assert_eq!(b55.len(), 64);
    assert_ne!(b55, b56);
    assert_ne!(b56, b64);
    assert_ne!(b64, b128);
}

#[test]
fn provider_kind_is_bijective_and_normalizes_custom_prefix() {
    for (raw, expected, wire) in [
        ("codex", ProviderKind::Codex, "\"codex\""),
        ("custom:codex", ProviderKind::Codex, "\"codex\""),
        ("custom:claude", ProviderKind::Claude, "\"claude\""),
        (
            "custom:antigravity",
            ProviderKind::Antigravity,
            "\"antigravity\"",
        ),
        (
            "custom:dummy",
            ProviderKind::Custom("dummy".into()),
            "\"dummy\"",
        ),
        ("dummy", ProviderKind::Custom("dummy".into()), "\"dummy\""),
    ] {
        let parsed = ProviderKind::parse(raw).unwrap();
        assert_eq!(parsed, expected);
        let encoded = serde_json::to_string(&parsed).unwrap();
        assert_eq!(encoded, wire);
        assert_eq!(
            serde_json::from_str::<ProviderKind>(&encoded).unwrap(),
            parsed
        );
    }
    for invalid in ["", "   ", "custom:", "custom:   ", "custom:custom:dummy"] {
        assert!(
            ProviderKind::parse(invalid).is_err(),
            "must reject {invalid:?}"
        );
    }
}

#[test]
fn client_schema_version_parses_wire_header_and_query_hints() {
    let v1 = ClientSchemaVersion::V1Legacy;
    let v2 = ClientSchemaVersion::V2Canonical;
    assert_eq!(ClientSchemaVersion::from_wire_hint(None), v1);
    assert_eq!(ClientSchemaVersion::from_wire_hint(Some("1")), v1);
    assert_eq!(ClientSchemaVersion::from_wire_hint(Some("bad")), v1);
    assert_eq!(ClientSchemaVersion::from_wire_hint(Some("2")), v2);
    assert_eq!(ClientSchemaVersion::from_wire_hint(Some("3")), v2);
}

#[test]
fn turn_origin_and_config_transition_plan_validate_non_empty_reason() {
    assert_eq!(
        serde_json::to_value(TurnOrigin::Adopted).unwrap(),
        "adopted"
    );
    let plan = ConfigTransitionPlan::Reject {
        reason: nes("unsupported effort"),
    };
    let val = serde_json::to_value(&plan).unwrap();
    assert_eq!(val["plan"], "reject");
    assert_eq!(val["reason"], "unsupported effort");
    assert!(
        serde_json::from_str::<ConfigTransitionPlan>(r#"{"plan":"reject","reason":"  "}"#).is_err()
    );
}

#[test]
fn lifecycle_valid_variants_roundtrip_and_unverifiable_omits_timestamp() {
    let lost = CanonicalTurnLifecycle::unverifiable_after_host_lost(10_000, false);
    assert!(lost.validate_invariants().is_ok());
    let wire = serde_json::to_value(&lost).unwrap();
    assert_eq!(wire["disposition"], "unverifiableAfterHostLost");
    assert!(wire.get("interruptedAtMs").is_none());
    assert_eq!(roundtrip_json(&lost), lost);

    let running = CanonicalTurnLifecycle::Running {
        started_at_ms: 1_000,
        active_wave_index: 2,
        active_wave_started_at_ms: 58_000,
        passive_resumed: false,
    };
    let stopped = CanonicalTurnLifecycle::Interrupted {
        started_at_ms: 1_000,
        interrupted_at_ms: Some(1_500),
        disposition: InterruptDisposition::StoppedInConversation,
        auto_continuation: false,
    };
    let failed = CanonicalTurnLifecycle::Failed {
        started_at_ms: 1_000,
        failed_at_ms: 2_500,
        error: CanonicalTurnError::new(ElvesErrorKind::QuotaExhausted, "quota", false),
    };
    assert_eq!(roundtrip_json(&running), running);
    assert_eq!(roundtrip_json(&stopped), stopped);
    assert_eq!(roundtrip_json(&failed), failed);
}

#[test]
fn canonical_id_part_handles_256_bytes_prefix_collisions_and_multibyte_utf8() {
    let exact_256 = "x".repeat(256);
    assert_eq!(canonical_id_part(&exact_256), exact_256);
    let prefix = "p".repeat(250);
    let a = canonical_id_part(&format!("{prefix}-alpha-0001"));
    let b = canonical_id_part(&format!("{prefix}-beta-0002"));
    assert_eq!(a.len(), MAX_CANONICAL_ID_BYTES);
    assert_ne!(a, b);
    assert!(a.contains('#'));

    let utf8 = canonical_id_part(&"中".repeat(120));
    assert!(utf8.len() <= MAX_CANONICAL_ID_BYTES);
    assert!(utf8.contains('#'));
}

#[test]
fn window_pagination_state_rejects_empty_cursors_at_deserialization() {
    assert!(NonEmptyString::try_new("   ").is_none());
    for bad in [
        r#"{"mode":"pagedWithOlder","olderCursor":""}"#,
        r#"{"mode":"detachedWindow","olderCursor":"   ","newerCursor":"n1"}"#,
        r#"{"mode":"detachedWindow","newerCursor":"  "}"#,
    ] {
        assert!(serde_json::from_str::<WindowPaginationState>(bad).is_err());
    }
    let ok = WindowPaginationState::PagedWithOlder {
        older_cursor: nes("turn-cursor-20"),
    };
    assert_eq!(
        serde_json::to_value(&ok).unwrap()["olderCursor"],
        "turn-cursor-20"
    );
}

#[test]
fn input_state_cancels_from_active_states_and_rejects_invalid_json_invariants() {
    for mut st in [
        InputRecordState::Queued {
            position: 0,
            paused: false,
        },
        InputRecordState::Dispatched {
            dispatched_at_ms: 100,
            attempt: 1,
        },
        InputRecordState::PendingSteer {
            accepted_at_ms: 120,
            target_turn_id: nes("t-1"),
        },
        InputRecordState::PendingVerification {
            since_ms: 150,
            hold_reason: VerificationHoldReason::UnknownDeliveryReceipt,
            abandon_unlock_at_ms: 180_150,
        },
        InputRecordState::ReturnedToQueue {
            returned_at_ms: 200,
            paused: true,
            reason: nes("host_lost"),
        },
    ] {
        st.transition_to(InputRecordState::Cancelled {
            cancelled_at_ms: 300,
            reason: nes("removed"),
        })
        .unwrap();
        assert!(st.is_terminal());
    }
    let invalid = [
        r#"{"state":"dispatched","dispatchedAtMs":100,"attempt":0}"#,
        r#"{"state":"pendingVerification","sinceMs":500,"holdReason":{"kind":"unknownDeliveryReceipt"},"abandonUnlockAtMs":499}"#,
        r#"{"state":"pendingVerification","sinceMs":100,"holdReason":{"kind":"ambiguousDuplicateWithoutNativeId","pendingCount":2,"observedNativeCount":0},"abandonUnlockAtMs":200}"#,
        r#"{"state":"pendingVerification","sinceMs":100,"holdReason":{"kind":"ambiguousDuplicateWithoutNativeId","pendingCount":2,"observedNativeCount":2},"abandonUnlockAtMs":200}"#,
        r#"{"state":"committed","turnId":"  ","nativeItemId":"i1","committedAtMs":100}"#,
        r#"{"state":"cancelled","cancelledAtMs":100,"reason":"  "}"#,
    ];
    for raw in invalid {
        assert!(serde_json::from_str::<InputRecordState>(raw).is_err());
    }
}

#[test]
fn background_stop_request_rejects_non_positive_timestamp_and_protects_respawned_tasks() {
    let stop = BackgroundStopRequest {
        target_id: nes("task-1"),
        host_generation: Some(nz(4)),
        requested_at_ms: 5_000,
        force_close_session: false,
    };
    assert!(stop.applies_to_task(4_500, nz(4)));
    assert!(!stop.applies_to_task(5_001, nz(4)));
    assert!(!stop.applies_to_task(4_500, nz(5)));
    assert!(
        serde_json::from_str::<BackgroundStopRequest>(
            r#"{"targetId":"task-1","requestedAtMs":0,"forceCloseSession":false}"#
        )
        .is_err()
    );
    assert!(
        serde_json::from_str::<BackgroundStopRequest>(
            r#"{"targetId":"  ","requestedAtMs":10,"forceCloseSession":false}"#
        )
        .is_err()
    );
}

#[test]
fn question_schema_supports_custom_text_single_select_and_structured_question_roundtrip() {
    let custom_schema = vec![QuestionSchema {
        id: "note".into(),
        prompt: "Note".into(),
        multi_select: false,
        allow_custom_text: true,
        options: vec![],
    }];
    let raw = BTreeMap::from([("note".into(), vec!["  custom answer  ".into()])]);
    let verified = QuestionSchema::parse_answers(&custom_schema, &raw).unwrap();
    assert_eq!(verified.as_map()["note"], vec!["custom answer".to_owned()]);
    assert!(
        QuestionSchema::parse_answers(
            &custom_schema,
            &BTreeMap::from([("note".into(), vec!["a".into(), "b".into()])])
        )
        .is_err()
    );
    let sq = CanonicalPendingInteraction::StructuredQuestion {
        interaction_id: nes("sq-1"),
        identity: HostRequestIdentity::new(nz(7), nes("ask-2"), 0),
        questions: custom_schema,
    };
    assert_eq!(roundtrip_json(&sq), sq);
    assert!(
        serde_json::from_str::<CanonicalPendingInteraction>(
            r#"{"kind":"structuredQuestion","interactionId":"  ","identity":{"hostGeneration":1,"nativeRequestId":"r1","incarnation":0},"questions":[]}"#
        )
        .is_err()
    );
}

#[test]
fn session_capabilities_deserializes_complete_twelve_dimension_golden_wire() {
    let wire = serde_json::json!({
        "send": { "state": "available" },
        "steer": { "state": "available" },
        "compact": { "availability": { "state": "available" }, "supportsRunningQueue": true },
        "fork": { "availability": { "state": "available" }, "supportsHistoryTurnFork": true },
        "sideThread": {
            "ephemeral": { "state": "available" },
            "persistent": { "state": "available" }
        },
        "turnRetry": { "state": "available" },
        "messageEdit": {
            "availability": { "state": "available" },
            "preservedAttachmentKinds": ["image"]
        },
        "backgroundTaskControl": {
            "stopSingle": { "state": "available" },
            "stopAll": { "state": "unsupportedByProtocol", "reason": "仅支持单任务停止" }
        },
        "goal": {
            "availability": { "state": "available" },
            "supportsAttachments": true,
            "supportsPauseResume": true,
            "supportsEditDelete": true,
            "lifecycleScope": "turn"
        },
        "permissions": {
            "schema": "approvalAndSandbox",
            "options": ["on-request", "never"],
            "applyTiming": "immediate"
        },
        "planScope": "turn",
        "skillSyntax": "dollarToken"
    });
    let parsed: SessionCapabilities = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(serde_json::to_value(&parsed).unwrap(), wire);
}

#[test]
fn sidebar_row_open_enums_and_skill_pseudo_prefix_checks_work_consistently() {
    let allowed = SidebarRowCapabilities::allowed();
    assert!(allowed.priority_clearable);
    let blocked = SidebarRowCapabilities::blocked(
        CapabilityBlocker::ScheduledSendPending,
        nes("存在未派发定时发送"),
    );
    assert!(!blocked.priority_clearable);
    assert_eq!(roundtrip_json(&blocked), blocked);
    assert_eq!(
        serde_json::from_str::<CapabilityPrerequisite>("\"  switchToApiMode  \"").unwrap(),
        CapabilityPrerequisite::SwitchToApiMode
    );
    assert_eq!(
        roundtrip_json(&CapabilityPrerequisite::Custom("installPlugin".into())),
        CapabilityPrerequisite::Custom("installPlugin".into())
    );
    assert_eq!(
        roundtrip_json(&CapabilityBlocker::Custom("workspaceOverlap".into())),
        CapabilityBlocker::Custom("workspaceOverlap".into())
    );
    assert_eq!(
        roundtrip_json(&OpenInIconKind::Custom("zed".into())),
        OpenInIconKind::Custom("zed".into())
    );
    let leaked = CanonicalSkillDescriptor {
        skill_id: "claude-skill:review".into(),
        name: "review".into(),
        description: String::new(),
        scope: SkillOriginScope::Workspace,
        trigger_token: "/review".into(),
        enabled: true,
    };
    assert!(leaked.has_leaked_pseudo_path_prefix());
}
