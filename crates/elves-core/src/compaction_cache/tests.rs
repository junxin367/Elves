use super::*;
use serde_json::json;

fn key(suffix: &str) -> CacheLeaseKey {
    CacheLeaseKey {
        relay_id: "relay".to_string(),
        endpoint: "https://example.test/v1/messages".to_string(),
        credential_sha256: "credential".to_string(),
        protocol: "anthropic".to_string(),
        model: "claude".to_string(),
        session_identity: "session".to_string(),
        window_identity: String::new(),
        prefix_sha256: suffix.to_string(),
    }
}

#[test]
fn countdown_uses_real_thread_identity_and_reading_does_not_renew_it() {
    let relay = RelayProfile {
        id: "countdown-relay".into(),
        ..RelayProfile::default()
    };
    let request = json!({"model":"gpt-6.1-sol","prompt_cache_key":"another-cache-key",
        "prompt_cache_options":{"ttl":"12h"}});
    let context = RequestContext::from_http_request(
        b"POST /v1/responses HTTP/1.1\r\nthread-id: countdown-native-session\r\n\r\n",
    );
    let mut observer = CacheResponseObserver::new(
        &relay,
        CacheProtocol::Responses,
        "https://example.test/v1/responses",
        &request,
        &request,
        &context,
        false,
        Instant::now(),
    )
    .unwrap();
    observer.observe_bytes(br#"{"usage":{"input_tokens_details":{"cache_write_tokens_details":{"ttl_12h_tokens":2048}}}}"#);
    observer.finish();
    let expiry = session_expiry("countdown-native-session")
        .unwrap()
        .expiry
        .unwrap();
    assert_eq!(expiry.ttl_ms, 12 * 60 * 60 * 1000);
    assert_eq!(
        session_expiry("countdown-native-session")
            .unwrap()
            .expiry
            .unwrap(),
        expiry
    );
    assert!(session_expiry("another-cache-key").is_none());
}

#[test]
fn countdown_latest_unknown_model_hides_previous_provider_window() {
    let relay = RelayProfile {
        id: "countdown-model-switch".into(),
        ..RelayProfile::default()
    };
    for model in ["gpt-6.1-sol", "unknown-model"] {
        let request =
            json!({"model":model,"prompt_cache_key":"countdown-model-switch-session"});
        let mut observer = CacheResponseObserver::new(
            &relay,
            CacheProtocol::Responses,
            "https://example.test/v1/responses",
            &request,
            &request,
            &RequestContext::default(),
            false,
            Instant::now(),
        )
        .unwrap();
        observer.observe_bytes(br#"{"usage":{"input_tokens_details":{"cached_tokens":2048}}}"#);
        observer.finish();
    }
    assert!(
        session_expiry("countdown-model-switch-session")
            .unwrap()
            .expiry
            .is_none()
    );
}

#[test]
fn countdown_side_request_does_not_use_stale_parent_connection_headers() {
    let relay = RelayProfile {
        id: "countdown-side".into(),
        ..RelayProfile::default()
    };
    let id = uuid::Uuid::new_v4().to_string();
    let request = json!({"model":"gpt-6.1-sol","prompt_cache_key":id,
        "client_metadata":{"x-codex-turn-metadata":"{\"turn_id\":\"side-turn\"}"}});
    let context = RequestContext::from_http_request(
        b"POST /v1/responses HTTP/1.1\r\nthread-id: countdown-parent-connection\r\n\r\n",
    );
    let mut observer = CacheResponseObserver::new(
        &relay,
        CacheProtocol::Responses,
        "https://example.test/v1/responses",
        &request,
        &request,
        &context,
        false,
        Instant::now(),
    )
    .unwrap();
    observer.observe_bytes(br#"{"usage":{"input_tokens_details":{"cached_tokens":2048}}}"#);
    observer.finish();
    assert_eq!(
        session_expiry(&id).unwrap().turn_id.as_deref(),
        Some("side-turn")
    );
    assert!(session_expiry("countdown-parent-connection").is_none());
}

#[test]
fn lease_boundaries_use_strict_expiry_and_mixed_uses_five_minutes() {
    let started_at = Instant::now();
    let mut store = CacheLeaseStore::default();
    let evidence = UsageEvidence {
        cache_creation_5m_tokens: 10,
        cache_creation_1h_tokens: 20,
        ..Default::default()
    };
    assert_eq!(
        store.observe(
            key("mixed"),
            CacheProtocol::Anthropic,
            None,
            evidence,
            started_at,
            1,
        ),
        Some(CacheTtl::FiveMinutes)
    );
    assert_eq!(
        store
            .decision(
                &key("mixed"),
                started_at + FIVE_MINUTES - Duration::from_millis(1)
            )
            .state,
        CacheLeaseState::Valid
    );
    assert_eq!(
        store
            .decision(&key("mixed"), started_at + FIVE_MINUTES)
            .state,
        CacheLeaseState::Expired
    );
    assert_eq!(
        store
            .decision(
                &key("mixed"),
                started_at + FIVE_MINUTES + Duration::from_millis(1)
            )
            .state,
        CacheLeaseState::Missing
    );
}

#[test]
fn one_hour_creation_keeps_one_hour_lease() {
    let started_at = Instant::now();
    let mut store = CacheLeaseStore::default();
    let evidence = UsageEvidence {
        cache_creation_1h_tokens: 20,
        ..Default::default()
    };
    store.observe(
        key("one-hour"),
        CacheProtocol::Anthropic,
        None,
        evidence,
        started_at,
        1,
    );
    let decision = store.decision(
        &key("one-hour"),
        started_at + ONE_HOUR - Duration::from_millis(1),
    );
    assert_eq!(decision.state, CacheLeaseState::Valid);
    assert_eq!(decision.ttl, Some("1h"));
}

#[test]
fn cached_hit_establishes_and_refreshes_a_conservative_lease() {
    let started_at = Instant::now();
    let mut store = CacheLeaseStore::default();
    let hit = UsageEvidence {
        cached_tokens: 10,
        ..Default::default()
    };
    assert_eq!(
        store.observe(
            key("missing"),
            CacheProtocol::Responses,
            None,
            hit,
            started_at,
            1,
        ),
        Some(CacheTtl::FiveMinutes)
    );
    assert_eq!(
        store
            .decision(
                &key("missing"),
                started_at + FIVE_MINUTES - Duration::from_millis(1),
            )
            .state,
        CacheLeaseState::Valid
    );
    store.observe(
        key("refresh"),
        CacheProtocol::Responses,
        None,
        UsageEvidence {
            cache_creation_1h_tokens: 10,
            ..Default::default()
        },
        started_at,
        2,
    );
    let refreshed_at = started_at + Duration::from_secs(120);
    assert_eq!(
        store.observe(
            key("refresh"),
            CacheProtocol::Responses,
            None,
            hit,
            refreshed_at,
            3,
        ),
        Some(CacheTtl::FiveMinutes)
    );
    assert_eq!(
        store
            .decision(
                &key("refresh"),
                refreshed_at + FIVE_MINUTES - Duration::from_millis(1),
            )
            .state,
        CacheLeaseState::Valid
    );
}

#[test]
fn responses_cache_write_tokens_establish_a_conservative_lease() {
    let mut evidence = UsageEvidence::default();
    evidence.merge_usage(&json!({
        "cache_creation_input_tokens": 0,
        "input_tokens_details": {
            "cache_write_tokens": 128,
            "cached_tokens": 0
        }
    }));
    assert_eq!(evidence.cache_creation_tokens, 128);
    assert_eq!(
        evidence.creation_ttl(CacheProtocol::Responses, None),
        Some(CacheTtl::FiveMinutes)
    );
}

#[test]
fn older_response_cannot_overwrite_newer_lease() {
    let started_at = Instant::now();
    let mut store = CacheLeaseStore::default();
    store.observe(
        key("ordered"),
        CacheProtocol::Anthropic,
        None,
        UsageEvidence {
            cache_creation_1h_tokens: 1,
            ..Default::default()
        },
        started_at + Duration::from_secs(10),
        2,
    );
    assert_eq!(
        store.observe(
            key("ordered"),
            CacheProtocol::Anthropic,
            None,
            UsageEvidence {
                cache_creation_5m_tokens: 1,
                ..Default::default()
            },
            started_at,
            1,
        ),
        None
    );
    let decision = store.decision(&key("ordered"), started_at + Duration::from_secs(600));
    assert_eq!(decision.state, CacheLeaseState::Valid);
    assert_eq!(decision.ttl, Some("1h"));
}

#[test]
fn lease_store_is_bounded_and_evicts_old_observations() {
    let started_at = Instant::now();
    let mut store = CacheLeaseStore::default();
    let repeated_key = key("repeated");
    for observation in 0..100_000 {
        store.observe(
            repeated_key.clone(),
            CacheProtocol::Anthropic,
            None,
            UsageEvidence {
                cache_creation_5m_tokens: u64::from(observation == 0),
                cached_tokens: u64::from(observation > 0),
                ..Default::default()
            },
            started_at,
            observation,
        );
    }
    assert_eq!(store.leases.len(), 1);
    assert_eq!(store.order.len(), 1);
    assert_eq!(
        store
            .decision(&repeated_key, started_at + FIVE_MINUTES)
            .state,
        CacheLeaseState::Expired
    );
    assert!(store.order.is_empty());

    for observation in 0..(MAX_CACHE_LEASES as u64 + 32) {
        store.observe(
            key(&format!("bounded-{observation}")),
            CacheProtocol::Anthropic,
            None,
            UsageEvidence {
                cache_creation_5m_tokens: 1,
                ..Default::default()
            },
            started_at,
            observation,
        );
    }
    assert_eq!(store.leases.len(), MAX_CACHE_LEASES);
    assert_eq!(store.order.len(), MAX_CACHE_LEASES);
    assert_eq!(
        store.decision(&key("bounded-0"), started_at).state,
        CacheLeaseState::Missing
    );
    assert_eq!(
        store
            .decision(
                &key(&format!("bounded-{}", MAX_CACHE_LEASES as u64 + 31)),
                started_at
            )
            .state,
        CacheLeaseState::Valid
    );
}

#[test]
fn cache_identity_changes_with_model_relay_and_prefix() {
    let context = RequestContext::default();
    let source = json!({
        "model": "claude-a",
        "prompt_cache_key": "session",
        "instructions": "system-a",
        "metadata": { "window_id": "window-a" }
    });
    let relay = RelayProfile {
        id: "relay-a".to_string(),
        api_key: "secret".to_string(),
        ..RelayProfile::default()
    };
    let first = cache_lease_key(
        &relay,
        CacheProtocol::Anthropic,
        "https://example.test/v1/messages",
        &source,
        &source,
        &context,
    )
    .unwrap();

    let mut other_relay = relay.clone();
    other_relay.id = "relay-b".to_string();
    let relay_key = cache_lease_key(
        &other_relay,
        CacheProtocol::Anthropic,
        "https://example.test/v1/messages",
        &source,
        &source,
        &context,
    )
    .unwrap();
    let mut other_credential = relay.clone();
    other_credential.api_key = "other-secret".to_string();
    let credential_key = cache_lease_key(
        &other_credential,
        CacheProtocol::Anthropic,
        "https://example.test/v1/messages",
        &source,
        &source,
        &context,
    )
    .unwrap();
    let endpoint_key = cache_lease_key(
        &relay,
        CacheProtocol::Anthropic,
        "https://other.example.test/v1/messages",
        &source,
        &source,
        &context,
    )
    .unwrap();
    let protocol_key = cache_lease_key(
        &relay,
        CacheProtocol::Responses,
        "https://example.test/v1/messages",
        &source,
        &source,
        &context,
    )
    .unwrap();
    let mut other_model = source.clone();
    other_model["model"] = json!("claude-b");
    let model_key = cache_lease_key(
        &relay,
        CacheProtocol::Anthropic,
        "https://example.test/v1/messages",
        &other_model,
        &other_model,
        &context,
    )
    .unwrap();
    let mut other_session = source.clone();
    other_session["prompt_cache_key"] = json!("other-session");
    let session_key = cache_lease_key(
        &relay,
        CacheProtocol::Anthropic,
        "https://example.test/v1/messages",
        &other_session,
        &other_session,
        &context,
    )
    .unwrap();
    let mut other_window = source.clone();
    other_window["metadata"]["window_id"] = json!("window-b");
    let window_key = cache_lease_key(
        &relay,
        CacheProtocol::Anthropic,
        "https://example.test/v1/messages",
        &other_window,
        &other_window,
        &context,
    )
    .unwrap();
    let mut other_prefix = source.clone();
    other_prefix["instructions"] = json!("system-b");
    let prefix_key = cache_lease_key(
        &relay,
        CacheProtocol::Anthropic,
        "https://example.test/v1/messages",
        &other_prefix,
        &other_prefix,
        &context,
    )
    .unwrap();
    for candidate in [
        relay_key,
        credential_key,
        endpoint_key,
        protocol_key,
        model_key,
        session_key,
        window_key,
        prefix_key,
    ] {
        assert_ne!(first, candidate);
    }
}

#[test]
fn cache_identity_includes_the_request_window_header() {
    let relay = RelayProfile {
        id: "relay-window".to_string(),
        api_key: "secret".to_string(),
        ..RelayProfile::default()
    };
    let source = json!({
        "model": "gpt-5.6",
        "prompt_cache_key": "window-session",
        "instructions": "stable"
    });
    let context = |window: &str| {
        RequestContext::from_http_request(
            format!(
                "POST /v1/responses HTTP/1.1\r\nthread-id: thread\r\nx-codex-window-id: {window}\r\n\r\n"
            )
            .as_bytes(),
        )
    };
    let first = cache_lease_key(
        &relay,
        CacheProtocol::Responses,
        "https://example.test/v1/responses",
        &source,
        &source,
        &context("window-a"),
    )
    .unwrap();
    let second = cache_lease_key(
        &relay,
        CacheProtocol::Responses,
        "https://example.test/v1/responses",
        &source,
        &source,
        &context("window-b"),
    )
    .unwrap();
    assert_ne!(first, second);
}

#[test]
fn failed_stream_and_compaction_requests_do_not_establish_leases() {
    let relay = RelayProfile {
        id: "relay-failed-stream".to_string(),
        api_key: "secret".to_string(),
        ..RelayProfile::default()
    };
    let context = RequestContext::default();
    let source = json!({
        "model": "gpt-5.6",
        "prompt_cache_key": "failed-stream-session",
        "instructions": "stable"
    });
    let endpoint = "https://example.test/v1/responses";
    let mut observer = CacheResponseObserver::new(
        &relay,
        CacheProtocol::Responses,
        endpoint,
        &source,
        &source,
        &context,
        true,
        Instant::now(),
    )
    .expect("ordinary request should be observed");
    observer.observe_bytes(
        b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"usage\":{\"cache_creation_input_tokens\":10,\"cache_ttl\":\"5m\"}}}\n\ndata: [DONE]\n\n",
    );
    observer.finish();
    assert_eq!(
        lease_decision(
            &relay,
            CacheProtocol::Responses,
            endpoint,
            &source,
            &source,
            &context,
        )
        .state,
        CacheLeaseState::Missing
    );

    let compaction = json!({
        "model": "gpt-5.6",
        "prompt_cache_key": "failed-stream-session",
        "input": [{ "type": "compaction_trigger" }]
    });
    assert!(
        CacheResponseObserver::new(
            &relay,
            CacheProtocol::Responses,
            endpoint,
            &compaction,
            &compaction,
            &context,
            true,
            Instant::now(),
        )
        .is_none()
    );
}

#[test]
fn error_envelopes_do_not_establish_cache_leases() {
    let errors = [
        json!({"error": {"message": "overloaded"}}),
        json!({"type": "error"}),
        json!({"type": "response.failed"}),
        json!({"status": "failed"}),
        json!({"response": {"error": {"message": "overloaded"}}}),
        json!({"response": {"status": "failed"}}),
        json!({"message": {"error": {"message": "overloaded"}}}),
        json!({"message": {"status": "failed"}}),
    ];
    for (index, error) in errors.into_iter().enumerate() {
        for is_stream in [false, true] {
            let relay = RelayProfile::default();
            let context = RequestContext::default();
            let source = json!({
                "model": "gpt-test",
                "prompt_cache_key": format!("error-envelope-{index}-{is_stream}")
            });
            let endpoint = "https://example.test/v1/responses";
            let mut observer = CacheResponseObserver::new(
                &relay,
                CacheProtocol::Responses,
                endpoint,
                &source,
                &source,
                &context,
                is_stream,
                Instant::now(),
            )
            .unwrap();
            let mut payload = error.clone();
            payload["usage"] = json!({"cache_creation_input_tokens": 10, "cache_ttl": "5m"});
            let body = if is_stream {
                format!("data: {payload}\n\ndata: [DONE]\n\n")
            } else {
                payload.to_string()
            };
            observer.observe_bytes(body.as_bytes());
            observer.finish();
            assert_eq!(
                lease_decision(
                    &relay,
                    CacheProtocol::Responses,
                    endpoint,
                    &source,
                    &source,
                    &context,
                )
                .state,
                CacheLeaseState::Missing,
                "error envelope {index}, stream={is_stream}"
            );
        }
    }
}

#[test]
fn sse_error_event_without_json_type_invalidates_cache_evidence() {
    for event in ["error", "response.failed"] {
        let relay = RelayProfile::default();
        let context = RequestContext::default();
        let source = json!({
            "model": "gpt-test",
            "prompt_cache_key": format!("error-event-{event}")
        });
        let endpoint = "https://example.test/v1/responses";
        let mut observer = CacheResponseObserver::new(
            &relay,
            CacheProtocol::Responses,
            endpoint,
            &source,
            &source,
            &context,
            true,
            Instant::now(),
        )
        .unwrap();
        let body = format!(
            "data: {{\"usage\":{{\"cache_creation_input_tokens\":10,\"cache_ttl\":\"5m\"}}}}\r\n\r\nevent: {event}\r\ndata: overloaded\r\n\r\ndata: [DONE]\r\n\r\n"
        );
        for chunk in body.as_bytes().chunks(7) {
            observer.observe_bytes(chunk);
        }
        observer.finish();
        assert_eq!(
            lease_decision(
                &relay,
                CacheProtocol::Responses,
                endpoint,
                &source,
                &source,
                &context,
            )
            .state,
            CacheLeaseState::Missing,
        );
    }
}

#[test]
fn sse_delimiter_finds_the_first_lf_or_crlf_boundary() {
    for length in 0..=8 {
        for mut encoded in 0..3_usize.pow(length) {
            let bytes = (0..length)
                .map(|_| {
                    let byte = [b'x', b'\r', b'\n'][encoded % 3];
                    encoded /= 3;
                    byte
                })
                .collect::<Vec<_>>();
            let expected = (0..bytes.len()).find_map(|index| {
                let suffix = &bytes[index..];
                if suffix.starts_with(b"\n\n") {
                    Some((index, 2))
                } else if suffix.starts_with(b"\r\n\r\n") {
                    Some((index, 4))
                } else {
                    None
                }
            });
            assert_eq!(sse_block_end(&bytes), expected, "{bytes:?}");
        }
    }
}

#[test]
fn observer_preserves_mixed_multiline_events_at_every_byte_boundary() {
    let relay = RelayProfile::default();
    let context = RequestContext::default();
    let source = json!({"model": "gpt-test", "prompt_cache_key": "mixed-multiline-boundaries"});
    let body = concat!(
        ": heartbeat\r\n\r\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"你好🙂\"}\n\n",
        "data: {\"type\":\"response.completed\",\r\n",
        "data: \"response\":{\"status\":\"completed\",\"usage\":{\"cache_creation_input_tokens\":53,\"cache_ttl\":\"5m\"}}}\r\n\r\n",
        "data: [DONE]"
    ).as_bytes();
    for split in 0..=body.len() {
        let mut observer = CacheResponseObserver::new(
            &relay,
            CacheProtocol::Responses,
            "https://example.test/v1/responses",
            &source,
            &source,
            &context,
            true,
            Instant::now(),
        )
        .unwrap();
        observer.observe_bytes(&body[..split]);
        observer.observe_bytes(&body[split..]);
        observer.consume_sse_blocks(true);
        assert!(observer.terminal_success, "split={split}");
        assert!(!observer.terminal_failure, "split={split}");
        assert_eq!(observer.evidence.cache_creation_tokens, 53, "split={split}");
        assert!(observer.pending.is_empty());
    }
}

#[test]
fn observer_keeps_large_fragmented_event_until_its_delimiter_arrives() {
    let relay = RelayProfile::default();
    let context = RequestContext::default();
    let source = json!({"model": "gpt-test", "prompt_cache_key": "large-fragmented-frame"});
    let mut observer = CacheResponseObserver::new(
        &relay,
        CacheProtocol::Responses,
        "https://example.test/v1/responses",
        &source,
        &source,
        &context,
        true,
        Instant::now(),
    )
    .unwrap();
    let body = format!(
        "data: {}\r\n\r\n",
        json!({
            "type": "response.completed",
            "response": {
                "status": "completed",
                "output_text": "你".repeat(32_768),
                "usage": {"cache_creation_input_tokens": 71, "cache_ttl": "5m"}
            }
        })
    );
    for chunk in body.as_bytes().chunks(17) {
        observer.observe_bytes(chunk);
    }
    assert!(observer.terminal_success);
    assert!(!observer.terminal_failure);
    assert_eq!(observer.evidence.cache_creation_tokens, 71);
    assert!(observer.pending.is_empty());
}

#[test]
fn oversized_response_cannot_grow_observer_or_establish_a_lease() {
    for is_stream in [true, false] {
        let relay = RelayProfile::default();
        let context = RequestContext::default();
        let source = json!({
            "model": "gpt-test",
            "prompt_cache_key": format!("oversized-response-{is_stream}"),
        });
        let endpoint = "https://example.test/v1/responses";
        let mut observer = CacheResponseObserver::new(
            &relay,
            CacheProtocol::Responses,
            endpoint,
            &source,
            &source,
            &context,
            is_stream,
            Instant::now(),
        )
        .unwrap();
        observer.observe_bytes(b"data: {\"incomplete\":");
        observer.observe_bytes(&vec![b'x'; MAX_PENDING_RESPONSE_BYTES + 1]);
        assert!(
            observer.pending.len() <= MAX_PENDING_RESPONSE_BYTES,
            "observer exceeded its memory bound: {} bytes",
            observer.pending.len()
        );
        assert!(
            observer.pending.is_empty(),
            "oversized input must be discarded"
        );
        observer.observe_bytes(b"data: [DONE]\n\n");
        assert!(
            observer.pending.is_empty(),
            "disabled observer must not buffer more bytes"
        );
        observer.observe_json_event(&json!({
            "type": "response.completed",
            "response": {
                "status": "completed",
                "usage": {"cache_creation_input_tokens": 10, "cache_ttl": "5m"}
            }
        }));
        observer.finish();
        assert_eq!(
            lease_decision(
                &relay,
                CacheProtocol::Responses,
                endpoint,
                &source,
                &source,
                &context
            )
            .state,
            CacheLeaseState::Missing,
        );
    }
}

#[test]
fn complete_response_split_across_chunks_still_establishes_a_lease() {
    for is_stream in [false, true] {
        let relay = RelayProfile::default();
        let context = RequestContext::default();
        let source = json!({
            "model": "gpt-test",
            "prompt_cache_key": format!("chunked-complete-response-{is_stream}"),
        });
        let endpoint = "https://example.test/v1/responses";
        let mut observer = CacheResponseObserver::new(
            &relay,
            CacheProtocol::Responses,
            endpoint,
            &source,
            &source,
            &context,
            is_stream,
            Instant::now(),
        )
        .unwrap();
        let response = json!({
            "status": "completed",
            "error": null,
            "output_text": "The words error and response.failed are ordinary output.",
            "usage": {"cache_creation_input_tokens": 10, "cache_ttl": "5m"}
        });
        let body = if is_stream {
            format!(
                "data: {}\n\n",
                json!({"type": "response.completed", "response": response})
            )
        } else {
            response.to_string()
        };
        for chunk in body.as_bytes().chunks(7) {
            observer.observe_bytes(chunk);
        }
        observer.finish();
        assert_eq!(
            lease_decision(
                &relay,
                CacheProtocol::Responses,
                endpoint,
                &source,
                &source,
                &context
            )
            .state,
            CacheLeaseState::Valid,
        );
    }
}

#[test]
fn explicit_mixed_usage_is_conservative_five_minutes() {
    let mut evidence = UsageEvidence::default();
    evidence.merge_usage(&json!({
        "cache_creation_input_tokens": 30,
        "cache_ttl": "mixed"
    }));
    assert_eq!(
        evidence.creation_ttl(CacheProtocol::Responses, None),
        Some(CacheTtl::FiveMinutes)
    );
}

#[test]
fn lease_matches_across_converted_wire_request_streaming_endpoint_and_changing_turn_id() {
    let relay = RelayProfile {
        id: "relay-cross-proto-lease".to_string(),
        api_key: "sk-cross".to_string(),
        ..RelayProfile::default()
    };
    let source_turn_1 = json!({
        "model": "claude-sonnet-4-6",
        "prompt_cache_key": "cross-proto-session-1",
        "instructions": "system instructions",
        "tools": [{"type": "function", "name": "read", "parameters": {"type": "object"}}],
        "metadata": { "turn_id": "turn-1" }
    });
    let wire_anthropic = json!({
        "model": "claude-sonnet-4-6",
        "system": [{"type": "text", "text": "system instructions"}],
        "messages": [{"role": "user", "content": "hi"}],
        "thinking": {"type": "adaptive"},
        "cache_control": {"type": "ephemeral", "ttl": "1h"}
    });
    let ctx_turn_1 = RequestContext::from_http_request(
        b"POST /v1/responses HTTP/1.1\r\nx-codex-turn-metadata: {\"turn_id\":\"turn-1\"}\r\n\r\n",
    );
    let mut observer = CacheResponseObserver::new(
        &relay,
        CacheProtocol::Anthropic,
        "https://relay.example.test/v1/messages?beta=true",
        &source_turn_1,
        &wire_anthropic,
        &ctx_turn_1,
        true,
        Instant::now(),
    )
    .unwrap();
    observer.observe_bytes(
        b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"cache_creation_input_tokens\":512,\"cache_creation\":{\"ephemeral_1h_input_tokens\":512}}}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    );
    observer.finish();

    // 下一轮压缩查询时，turn_id 已变为 turn-2，且查询侧传入的是原始 source 请求与不含 ?beta=true 的端点。
    let mut source_turn_2 = source_turn_1.clone();
    source_turn_2["metadata"]["turn_id"] = json!("turn-2");
    let ctx_turn_2 = RequestContext::from_http_request(
        b"POST /v1/responses HTTP/1.1\r\nx-codex-turn-metadata: {\"turn_id\":\"turn-2\"}\r\n\r\n",
    );
    let decision = lease_decision(
        &relay,
        CacheProtocol::Anthropic,
        "https://relay.example.test/v1/messages",
        &source_turn_2,
        &source_turn_2,
        &ctx_turn_2,
    );
    assert_eq!(decision.state, CacheLeaseState::Valid);
    assert_eq!(decision.ttl, Some("1h"));
}

#[test]
fn gemini_stream_usage_metadata_and_finish_reason_establish_lease_and_countdown() {
    let relay = RelayProfile {
        id: "relay-gemini-cache".to_string(),
        api_key: "sk-gemini".to_string(),
        ..RelayProfile::default()
    };
    let session_id = "gemini-stream-cache-session-1";
    let source = json!({
        "model": "gemini-3.1-pro",
        "prompt_cache_key": session_id,
        "instructions": "be helpful"
    });
    let wire_gemini = json!({
        "systemInstruction": {"parts": [{"text": "be helpful"}]},
        "contents": [{"role": "user", "parts": [{"text": "hello"}]}]
    });
    let context = RequestContext::default();
    let mut observer = CacheResponseObserver::new(
        &relay,
        CacheProtocol::Gemini,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse",
        &source,
        &wire_gemini,
        &context,
        true,
        Instant::now(),
    )
    .unwrap();
    observer.observe_bytes(
        br#"data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}

data: {"candidates":[{"content":{"parts":[{"text":"!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":4096,"cachedContentTokenCount":2048,"candidatesTokenCount":12}}

"#,
    );
    observer.finish();

    // 查询侧使用非流式 :generateContent 端点，必须命中同一租约。
    let decision = lease_decision(
        &relay,
        CacheProtocol::Gemini,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro:generateContent",
        &source,
        &source,
        &context,
    );
    assert_eq!(decision.state, CacheLeaseState::Valid);

    let countdown = session_expiry(session_id).expect("gemini countdown recorded");
    assert_eq!(countdown.model, "gemini-3.1-pro");
    let expiry = countdown.expiry.expect("gemini cache expiry inferred");
    assert_eq!(expiry.ttl_ms, 5 * 60 * 1000);
}

#[test]
fn persisted_countdown_snapshot_validates_proxy_service_lock_and_pid() {
    let temp = tempfile::tempdir().unwrap();
    let state_dir = temp.path();
    let mut sessions = HashMap::new();
    sessions.insert(
        "cross-proc-session".to_string(),
        PersistedSessionCountdownEntry {
            observation: 42,
            expiry: Some(CacheExpiry {
                observed_at_ms: 1000,
                expires_at_ms: 301_000,
                ttl_ms: 300_000,
                source: crate::cache_expiry::CacheExpirySource::Response,
            }),
            model: "claude-sonnet-4-6".to_string(),
            turn_id: Some("turn-42".to_string()),
            completed_at_ms: 1500,
        },
    );
    persist_countdown_entries_to(state_dir, sessions, 9876, 1500);

    // 未持有服务锁时绝不采信遗留快照。
    assert!(read_session_expiry_from_snapshot(state_dir, "cross-proc-session").is_none());

    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(state_dir.join(PROXY_SERVICE_LOCK_FILE))
        .unwrap();
    lock.lock_exclusive().unwrap();

    let runtime_state = crate::local_proxy_service::ProxyServiceRuntimeState {
        process_id: 9876,
        listening: true,
        lan_listening: false,
        port: crate::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT,
        error: None,
        updated_at_ms: 1500,
    };
    crate::settings::atomic_write(
        &state_dir.join(PROXY_SERVICE_STATUS_FILE),
        &serde_json::to_vec(&runtime_state).unwrap(),
    )
    .unwrap();

    let loaded = read_session_expiry_from_snapshot(state_dir, "cross-proc-session")
        .expect("should read snapshot when proxy service holds lock with matching PID");
    assert_eq!(loaded.model, "claude-sonnet-4-6");
    assert_eq!(loaded.turn_id.as_deref(), Some("turn-42"));
    assert_eq!(loaded.expiry.unwrap().ttl_ms, 300_000);

    // 代理重启为不同 PID 后，旧快照失效。
    let restarted = crate::local_proxy_service::ProxyServiceRuntimeState {
        process_id: 1111,
        ..runtime_state
    };
    crate::settings::atomic_write(
        &state_dir.join(PROXY_SERVICE_STATUS_FILE),
        &serde_json::to_vec(&restarted).unwrap(),
    )
    .unwrap();
    assert!(read_session_expiry_from_snapshot(state_dir, "cross-proc-session").is_none());

    drop(lock);
}

#[test]
fn gemini_small_prompt_with_cached_content_establishes_lease_and_countdown() {
    let relay = RelayProfile {
        id: "relay-gemini-small-cache".to_string(),
        api_key: "sk-gemini-small".to_string(),
        ..RelayProfile::default()
    };
    let session_id = "gemini-small-prompt-cached-session-1";
    let source = json!({
        "model": "gemini-3.1-pro",
        "prompt_cache_key": session_id,
        "instructions": "be concise"
    });
    let wire_gemini = json!({
        "systemInstruction": {"parts": [{"text": "be concise"}]},
        "contents": [{"role": "user", "parts": [{"text": "hello"}]}]
    });
    let context = RequestContext::default();
    let mut observer = CacheResponseObserver::new(
        &relay,
        CacheProtocol::Gemini,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse",
        &source,
        &wire_gemini,
        &context,
        true,
        Instant::now(),
    )
    .unwrap();
    observer.observe_bytes(
        br#"data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":512,"cachedContentTokenCount":256,"candidatesTokenCount":4}}

"#,
    );
    observer.finish();

    let decision = lease_decision(
        &relay,
        CacheProtocol::Gemini,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro:generateContent",
        &source,
        &source,
        &context,
    );
    assert_eq!(decision.state, CacheLeaseState::Valid);

    let countdown = session_expiry(session_id).expect("gemini small prompt countdown recorded");
    assert_eq!(countdown.model, "gemini-3.1-pro");
    let expiry = countdown
        .expiry
        .expect("gemini cachedContentTokenCount should infer countdown even below 1024 prompt tokens");
    assert_eq!(expiry.ttl_ms, 5 * 60 * 1000);
}

#[test]
fn persist_countdown_snapshot_requires_active_proxy_service_owner_pid() {
    let relay = RelayProfile {
        id: "relay-owner-guard".to_string(),
        api_key: "sk-owner-guard".to_string(),
        ..RelayProfile::default()
    };
    let session_id = format!("owner-guard-session-{}", uuid::Uuid::new_v4());
    let source = json!({
        "model": "gpt-5.6",
        "prompt_cache_key": session_id,
        "instructions": "stable"
    });
    let context = RequestContext::default();
    let mut observer = CacheResponseObserver::new(
        &relay,
        CacheProtocol::Responses,
        "https://example.test/v1/responses",
        &source,
        &source,
        &context,
        false,
        Instant::now(),
    )
    .unwrap();
    let response = json!({
        "status": "completed",
        "usage": {
            "input_tokens": 2048,
            "input_tokens_details": {"cached_tokens": 512}
        }
    });
    observer.observe_bytes(response.to_string().as_bytes());
    observer.finish();

    let temp = tempfile::tempdir().unwrap();
    let state_dir = temp.path();

    // 未持有服务锁时禁止写入共享快照。
    assert!(!persist_countdown_snapshot_if_owner(state_dir, 1000));
    assert!(!state_dir.join(SESSION_COUNTDOWN_SNAPSHOT_FILE).exists());

    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(state_dir.join(PROXY_SERVICE_LOCK_FILE))
        .unwrap();
    lock.lock_exclusive().unwrap();

    let other_pid = match std::process::id().wrapping_add(1) {
        0 => 1,
        pid => pid,
    };
    let foreign_runtime = crate::local_proxy_service::ProxyServiceRuntimeState {
        process_id: other_pid,
        listening: true,
        lan_listening: false,
        port: crate::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT,
        error: None,
        updated_at_ms: 1500,
    };
    crate::settings::atomic_write(
        &state_dir.join(PROXY_SERVICE_STATUS_FILE),
        &serde_json::to_vec(&foreign_runtime).unwrap(),
    )
    .unwrap();

    // 服务锁和运行态属于其他 PID 时禁止覆盖共享快照。
    assert!(!persist_countdown_snapshot_if_owner(state_dir, 2000));
    assert!(!state_dir.join(SESSION_COUNTDOWN_SNAPSHOT_FILE).exists());

    let own_runtime = crate::local_proxy_service::ProxyServiceRuntimeState {
        process_id: std::process::id(),
        ..foreign_runtime
    };
    crate::settings::atomic_write(
        &state_dir.join(PROXY_SERVICE_STATUS_FILE),
        &serde_json::to_vec(&own_runtime).unwrap(),
    )
    .unwrap();

    // 当前进程为活跃服务锁持有者且 PID 匹配时才写入最新快照。
    assert!(persist_countdown_snapshot_if_owner(state_dir, 3000));
    let loaded = read_session_expiry_from_snapshot(state_dir, &session_id)
        .expect("owner snapshot should be readable");
    assert_eq!(loaded.model, "gpt-5.6");
    assert!(loaded.expiry.is_some());

    drop(lock);
}
