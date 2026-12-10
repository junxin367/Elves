use elves_core::relay_rotation::{
    RelayRotationSelector, RotationContext, RotationEvent, SelectionError, fallback_relays_after,
    record_relay_request_failure, select_relay_for_probe, select_relay_for_request,
};
use elves_core::settings::{
    AggregateRelayMember, AggregateRelayProfile, AggregateRelayStrategy, BackendSettings,
    RelayProfile,
};
use std::sync::{Mutex, MutexGuard, OnceLock};

fn global_selector_test_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn profile(id: &str) -> RelayProfile {
    RelayProfile {
        id: id.to_string(),
        name: id.to_string(),
        base_url: format!("https://{id}.example/v1"),
        api_key: format!("sk-{id}"),
        enabled: true,
        weight: 1,
        ..RelayProfile::default()
    }
}

fn aggregate(strategy: AggregateRelayStrategy) -> AggregateRelayProfile {
    AggregateRelayProfile {
        id: "agg".to_string(),
        name: "聚合".to_string(),
        strategy,
        members: vec![
            AggregateRelayMember {
                relay_id: "relay-a".to_string(),
                weight: 1,
            },
            AggregateRelayMember {
                relay_id: "relay-b".to_string(),
                weight: 2,
            },
            AggregateRelayMember {
                relay_id: "relay-c".to_string(),
                weight: 1,
            },
        ],
    }
}

fn aggregate_with_id(id: &str, strategy: AggregateRelayStrategy) -> AggregateRelayProfile {
    AggregateRelayProfile {
        id: id.to_string(),
        name: "聚合".to_string(),
        strategy,
        members: vec![
            AggregateRelayMember {
                relay_id: "relay-a".to_string(),
                weight: 1,
            },
            AggregateRelayMember {
                relay_id: "relay-b".to_string(),
                weight: 2,
            },
        ],
    }
}

fn settings(strategy: AggregateRelayStrategy) -> BackendSettings {
    BackendSettings {
        relay_profiles: vec![profile("relay-a"), profile("relay-b"), profile("relay-c")],
        aggregate_relay_profiles: vec![aggregate(strategy)],
        active_relay_id: String::new(),
        active_aggregate_relay_id: "agg".to_string(),
        ..BackendSettings::default()
    }
}

#[test]
fn failover_keeps_current_provider_until_failure_then_moves_to_next_member() {
    let settings = settings(AggregateRelayStrategy::Failover);
    let mut selector = RelayRotationSelector::from_settings(&settings).unwrap();

    let first = selector
        .select(&settings, RotationContext::for_conversation("chat-1"))
        .unwrap();
    selector.record_event(RotationEvent::Success);
    let second = selector
        .select(&settings, RotationContext::for_conversation("chat-1"))
        .unwrap();
    selector.record_event(RotationEvent::Failure);
    let third = selector
        .select(&settings, RotationContext::for_conversation("chat-1"))
        .unwrap();

    assert_eq!(first.id, "relay-a");
    assert_eq!(second.id, "relay-a");
    assert_eq!(third.id, "relay-b");
}

#[test]
fn conversation_rotation_sticks_each_conversation_to_a_stable_member() {
    let settings = settings(AggregateRelayStrategy::ConversationRoundRobin);
    let mut selector = RelayRotationSelector::from_settings(&settings).unwrap();

    let chat_a_first = selector
        .select(&settings, RotationContext::for_conversation("chat-a"))
        .unwrap();
    let chat_b_first = selector
        .select(&settings, RotationContext::for_conversation("chat-b"))
        .unwrap();
    let chat_a_second = selector
        .select(&settings, RotationContext::for_conversation("chat-a"))
        .unwrap();

    assert_eq!(chat_a_first.id, "relay-a");
    assert_eq!(chat_b_first.id, "relay-b");
    assert_eq!(chat_a_second.id, "relay-a");
}

#[test]
fn request_and_weighted_round_robin_distribute_in_order() {
    let rr_settings = settings(AggregateRelayStrategy::RequestRoundRobin);
    let mut rr = RelayRotationSelector::from_settings(&rr_settings).unwrap();
    let rr_ids = (0..4)
        .map(|_| {
            rr.select(&rr_settings, RotationContext::default())
                .unwrap()
                .id
        })
        .collect::<Vec<_>>();
    assert_eq!(rr_ids, vec!["relay-a", "relay-b", "relay-c", "relay-a"]);

    let w_settings = settings(AggregateRelayStrategy::WeightedRoundRobin);
    let mut w = RelayRotationSelector::from_settings(&w_settings).unwrap();
    let w_ids = (0..5)
        .map(|_| {
            w.select(&w_settings, RotationContext::default())
                .unwrap()
                .id
        })
        .collect::<Vec<_>>();
    assert_eq!(
        w_ids,
        vec!["relay-a", "relay-b", "relay-b", "relay-c", "relay-a"]
    );
}

#[test]
fn skips_single_disabled_or_empty_member_and_rejects_only_when_no_usable_member_remains() {
    let mut settings = settings(AggregateRelayStrategy::Failover);
    settings.relay_profiles.push(RelayProfile {
        id: "empty-channel".to_string(),
        name: "空渠道".to_string(),
        base_url: String::new(),
        enabled: true,
        ..RelayProfile::default()
    });
    settings.relay_profiles[1].enabled = false;
    settings.aggregate_relay_profiles[0]
        .members
        .push(AggregateRelayMember {
            relay_id: "empty-channel".to_string(),
            weight: 1,
        });

    // 单个成员被禁用或缺少 base_url 时，仅跳过该成员，其余启用成员继续正常轮转/容灾。
    let mut selector = RelayRotationSelector::from_settings(&settings).unwrap();
    let first = selector
        .select(&settings, RotationContext::default())
        .unwrap();
    assert_eq!(first.id, "relay-a");
    // 并发多次上报同一个失败渠道只推进一次 Failover，不连跳两格。
    selector.record_event_for(Some("relay-a"), RotationEvent::Failure);
    selector.record_event_for(Some("relay-a"), RotationEvent::Failure);
    let second = selector
        .select(&settings, RotationContext::default())
        .unwrap();
    assert_eq!(second.id, "relay-c");

    // 当全部成员均不可用时才返回 InvalidMemberRelay。
    for profile in &mut settings.relay_profiles {
        profile.enabled = false;
    }
    let error = RelayRotationSelector::from_settings(&settings).unwrap_err();
    assert_eq!(
        error,
        SelectionError::InvalidMemberRelay {
            aggregate_id: "agg".to_string(),
            relay_id: "relay-a".to_string()
        }
    );
}

#[test]
fn global_selector_supports_probe_failover_fallback_and_switching_to_single_channel() {
    let _guard = global_selector_test_lock();
    let aggregate_id = "agg-probe";
    let mut s = BackendSettings {
        relay_profiles: vec![profile("relay-a"), profile("relay-b")],
        aggregate_relay_profiles: vec![aggregate_with_id(
            aggregate_id,
            AggregateRelayStrategy::Failover,
        )],
        active_relay_id: String::new(),
        active_aggregate_relay_id: aggregate_id.to_string(),
        ..BackendSettings::default()
    };

    assert_eq!(select_relay_for_probe(&s).unwrap().id, "relay-a");
    assert_eq!(
        select_relay_for_request(&s, RotationContext::default())
            .unwrap()
            .id,
        "relay-a"
    );
    record_relay_request_failure(&s);
    assert_eq!(
        select_relay_for_request(&s, RotationContext::default())
            .unwrap()
            .id,
        "relay-b"
    );

    let fallbacks = fallback_relays_after(&s, "relay-a").unwrap();
    assert_eq!(fallbacks.len(), 1);
    assert_eq!(fallbacks[0].id, "relay-b");

    // 切回单渠道模式后清空聚合指针，直接命中单渠道且无聚合回退列表。
    s.active_aggregate_relay_id.clear();
    s.active_relay_id = "relay-b".to_string();
    assert_eq!(
        select_relay_for_request(&s, RotationContext::default())
            .unwrap()
            .id,
        "relay-b"
    );
    assert!(fallback_relays_after(&s, "relay-b").unwrap().is_empty());
}
