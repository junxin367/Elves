use super::{
    ProxyRequestRecord, ProxyRequestState, UpstreamResponseModelObserver, append_record_at_path,
    clear_records_at_path, current_timestamp_ms, extract_reasoning_tokens_from_response_body,
    extract_request_metadata, find_record_at_path, read_summaries_at_path,
    serialize_record_for_log,
};
use crate::protocol_proxy::UpstreamResponseProtocol;

fn temp_proxy_log_path(name: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "elves-{name}-{}-{}.jsonl",
        std::process::id(),
        super::current_timestamp_ms()
    ))
}

fn remove_proxy_log_artifacts(path: &std::path::Path) {
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(path.with_extension("lock"));
    let _ = std::fs::remove_file(path.with_extension("jsonl.tmp"));
    let _ = std::fs::remove_dir_all(super::detail_directory(path));
}

#[test]
fn bounded_capture_retains_response_head_and_tail() {
    let mut capture = Vec::new();
    let limit = 16;

    assert!(!super::append_capture_with_limit(
        &mut capture,
        b"abcdefgh",
        limit
    ));
    assert!(super::append_capture_with_limit(
        &mut capture,
        b"ijklmnopqrstuvwxyz",
        limit
    ));

    assert_eq!(capture.len(), limit);
    assert_eq!(&capture[..8], b"abcdefgh");
    assert_eq!(&capture[8..], b"stuvwxyz");
}

#[test]
fn extracts_reasoning_tokens_from_responses_usage() {
    let body = br#"{
            "id": "resp_1",
            "usage": {
                "output_tokens": 760,
                "output_tokens_details": {
                    "reasoning_tokens": 516
                }
            }
        }"#;

    assert_eq!(extract_reasoning_tokens_from_response_body(body), Some(516));
}

#[test]
fn extracts_anthropic_output_config_effort_from_request_metadata() {
    let request = serde_json::json!({
        "model": "claude-opus-4-8",
        "thinking": { "type": "adaptive" },
        "output_config": { "effort": "high" }
    });

    let metadata = extract_request_metadata(Some(&request));

    assert_eq!(metadata.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(
        metadata.reasoning_source.as_deref(),
        Some("output_config.effort")
    );
}

#[test]
fn extracts_reasoning_tokens_from_chat_completions_usage() {
    let body = br#"{
            "id": "chatcmpl_1",
            "usage": {
                "completion_tokens": 760,
                "completion_tokens_details": {
                    "reasoning_tokens": 516
                }
            }
        }"#;

    assert_eq!(extract_reasoning_tokens_from_response_body(body), Some(516));
}

#[test]
fn extracts_reasoning_tokens_from_sse_data_lines() {
    let body = br#"event: response.completed
data: {"type":"response.completed","response":{"usage":{"output_tokens_details":{"reasoning_tokens":516}}}}

data: [DONE]
"#;

    assert_eq!(extract_reasoning_tokens_from_response_body(body), Some(516));
}

#[test]
fn extracts_output_tokens_from_supported_usage_shapes() {
    for (body, expected) in [
        (
            r#"{"usage":{"output_tokens":760,"input_tokens":40}}"#,
            Some(760),
        ),
        (
            r#"{"usage":{"completion_tokens":120,"prompt_tokens":80}}"#,
            Some(120),
        ),
        (r#"{"message":{"usage":{"output_tokens":52}}}"#, Some(52)),
        (r#"{"output":[{"text":"hello"}]}"#, None),
    ] {
        assert_eq!(
            super::extract_output_tokens_from_response_body(body.as_bytes()),
            expected
        );
    }
}

#[test]
fn extracts_final_output_tokens_from_streamed_responses_and_anthropic() {
    for (body, expected) in [
        (
            "data: {\"type\":\"response.created\",\"response\":{\"usage\":{\"output_tokens\":0}}}\n\n\
                 data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"output_tokens\":125}}}\n\n",
            Some(125),
        ),
        (
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"output_tokens\":0}}}\n\n\
                 data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":73}}\n\n",
            Some(73),
        ),
        (
            "data: {\"choices\":[],\"usage\":{\"completion_tokens\":32}}\n\n\
                 data: [DONE]\n\n",
            Some(32),
        ),
    ] {
        assert_eq!(
            super::extract_output_tokens_from_response_body(body.as_bytes()),
            expected
        );
    }
}

#[test]
fn extracts_output_tokens_from_websocket_json_lines() {
    let body = concat!(
        "{\"type\":\"response.created\",\"response\":{\"model\":\"gpt-6-sol\"}}\n",
        "{\"type\":\"response.output_item.done\",\"item\":{\"type\":\"message\"}}\n",
        "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":200,\"output_tokens\":183}}}\n"
    );
    assert_eq!(
        super::extract_output_tokens_from_response_body(body.as_bytes()),
        Some(183)
    );

    let mut record = sample_proxy_record("websocket-usage");
    record.transport = super::ProxyRequestTransport::Ws;
    record.response_body = body.to_string();
    assert_eq!(
        super::ProxyRequestSummary::from(&record).output_tokens,
        Some(183)
    );

    let no_usage = concat!(
        "{\"type\":\"response.created\",\"response\":{\"model\":\"gpt-6-sol\"}}\n",
        "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n"
    );
    assert_eq!(
        super::extract_output_tokens_from_response_body(no_usage.as_bytes()),
        None
    );
}

#[test]
fn extracts_thinking_tokens_from_anthropic_usage() {
    let body = br#"{
            "id": "msg_1",
            "usage": {
                "input_tokens": 10,
                "output_tokens": 760,
                "output_tokens_details": {
                    "thinking_tokens": 516
                }
            }
        }"#;

    assert_eq!(extract_reasoning_tokens_from_response_body(body), Some(516));
}

#[test]
fn estimates_reasoning_tokens_from_chat_reasoning_content() {
    let body = br#"{
            "id": "chatcmpl_1",
            "choices": [{
                "message": {
                    "role": "assistant",
                    "reasoning_content": "abcd efgh",
                    "content": "done"
                }
            }],
            "usage": {
                "prompt_tokens": 10,
                "completion_tokens": 5,
                "total_tokens": 15
            }
        }"#;

    assert_eq!(extract_reasoning_tokens_from_response_body(body), Some(2));
}

#[test]
fn estimates_reasoning_tokens_from_responses_sse_reasoning_content() {
    let body = br#"event: response.reasoning_summary_text.delta
data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"summary_index":0,"delta":"abcd "}

event: response.reasoning_summary_text.delta
data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"summary_index":0,"delta":"efgh"}

event: response.completed
data: {"type":"response.completed","response":{"id":"resp_1","output":[{"type":"reasoning","reasoning_content":"abcd efgh","summary":[{"type":"summary_text","text":"abcd efgh"}]}],"usage":{"output_tokens":5}}}

data: [DONE]
"#;

    assert_eq!(extract_reasoning_tokens_from_response_body(body), Some(2));
}

#[test]
fn keeps_reported_reasoning_tokens_before_text_estimate() {
    let body = br#"{
            "id": "chatcmpl_1",
            "choices": [{
                "message": {
                    "role": "assistant",
                    "reasoning_content": "abcd efgh ijkl mnop",
                    "content": "done"
                }
            }],
            "usage": {
                "completion_tokens_details": {
                    "reasoning_tokens": 3
                }
            }
        }"#;

    assert_eq!(extract_reasoning_tokens_from_response_body(body), Some(3));
}

#[test]
fn summary_backfills_reasoning_tokens_from_existing_response_body() {
    let mut record = sample_proxy_record("existing-log");
    record.reasoning_tokens = None;
    record.response_body = r#"{
            "id": "chatcmpl_1",
            "choices": [{
                "message": {
                    "role": "assistant",
                    "reasoning_content": "abcd efgh",
                    "content": "done"
                }
            }]
        }"#
    .to_string();

    let summary = super::ProxyRequestSummary::from(&record);

    assert_eq!(record.reasoning_tokens, None);
    assert_eq!(summary.reasoning_tokens, Some(2));
}

#[test]
fn summary_records_output_usage_only_after_completion() {
    let mut record = sample_proxy_record("output-usage");
    record.response_body = r#"{"usage":{"output_tokens":180}}"#.to_string();
    let completed = super::ProxyRequestSummary::from(&record);
    assert_eq!(completed.output_tokens, Some(180));

    record.state = ProxyRequestState::Pending;
    let pending = super::ProxyRequestSummary::from(&record);
    assert_eq!(pending.output_tokens, None);

    let mut legacy = serde_json::to_value(completed).unwrap();
    legacy.as_object_mut().unwrap().remove("outputTokens");
    let legacy: super::ProxyRequestSummary = serde_json::from_value(legacy).unwrap();
    assert_eq!(legacy.output_tokens, None);
}

#[test]
fn read_summaries_backfills_legacy_output_usage_without_rewriting_index() {
    let path = temp_proxy_log_path("legacy-output-usage");
    let mut record = sample_proxy_record("legacy-output-usage");
    record.transport = super::ProxyRequestTransport::Ws;
    record.response_body = concat!(
        "{\"type\":\"response.created\",\"response\":{\"model\":\"gpt-6-sol\"}}\n",
        "{\"type\":\"response.completed\",\"response\":{\"usage\":{\"output_tokens\":180}}}\n"
    )
    .to_string();
    append_record_at_path(&path, &record).unwrap();

    let mut legacy = serde_json::to_value(super::ProxyRequestSummary::from(&record)).unwrap();
    legacy.as_object_mut().unwrap().remove("outputTokens");
    let index = format!("{}\n{}\n", super::PROXY_INDEX_HEADER, legacy);
    std::fs::write(&path, &index).unwrap();

    let summaries = read_summaries_at_path(&path, 1).unwrap();
    assert_eq!(summaries[0].output_tokens, Some(180));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), index);
    remove_proxy_log_artifacts(&path);
}

#[test]
fn summary_trims_large_error_without_changing_detail_record() {
    let mut record = sample_proxy_record("large-error");
    record.error = Some("x".repeat(super::MAX_SUMMARY_ERROR_BYTES + 128));

    let summary = super::ProxyRequestSummary::from(&record);

    assert_eq!(
        summary.error.as_deref().map(str::len),
        Some(super::MAX_SUMMARY_ERROR_BYTES)
    );
    assert_eq!(
        record.error.as_deref().map(str::len),
        Some(super::MAX_SUMMARY_ERROR_BYTES + 128)
    );
}

#[test]
fn legacy_record_without_transport_defaults_to_http() {
    let mut value = serde_json::to_value(sample_proxy_record("legacy-transport")).unwrap();
    value.as_object_mut().unwrap().remove("transport");
    value
        .as_object_mut()
        .unwrap()
        .remove("upstreamResponseModel");

    let record: ProxyRequestRecord = serde_json::from_value(value).unwrap();

    assert_eq!(record.transport, super::ProxyRequestTransport::Http);
    assert_eq!(record.upstream_response_model, None);
}

#[test]
fn observes_raw_models_for_supported_response_protocols() {
    for (protocol, body, expected) in [
        (
            UpstreamResponseProtocol::Responses,
            r#"{"response":{"model":"gpt-5.6-luna"},"model":"ignored"}"#,
            "gpt-5.6-luna",
        ),
        (
            UpstreamResponseProtocol::ChatCompletions,
            r#"{"model":"qwen3-coder","choices":[]}"#,
            "qwen3-coder",
        ),
        (
            UpstreamResponseProtocol::Anthropic,
            r#"{"message":{"model":"claude-opus-4-8"}}"#,
            "claude-opus-4-8",
        ),
    ] {
        let mut observer = UpstreamResponseModelObserver::default();
        observer.observe_json(body.as_bytes(), protocol);
        assert_eq!(observer.model().as_deref(), Some(expected));
    }
    let mut observer = UpstreamResponseModelObserver::default();
    observer.observe_json(
        br#"{"output":[{"model":"not-the-response"}]}"#,
        UpstreamResponseProtocol::Responses,
    );
    assert_eq!(observer.model(), None);
}

#[test]
fn observes_split_sse_and_prefers_terminal_model() {
    let mut observer = UpstreamResponseModelObserver::default();
    let chunks = [
        b"event: response.created\r\ndata: {\"response\":{\"model\":\"gpt-6-astra\"}}\r\n\r\nevent: response.com".as_slice(),
        b"pleted\r\ndata: {\"response\":{\"model\":\"gpt-5.6-luna\"}}\r\n\r\n".as_slice(),
    ];
    for chunk in chunks {
        observer.observe_sse_chunk(chunk, UpstreamResponseProtocol::Responses);
    }
    observer.finish_sse(UpstreamResponseProtocol::Responses);
    assert_eq!(observer.model().as_deref(), Some("gpt-5.6-luna"));

    let mut anthropic = UpstreamResponseModelObserver::default();
    anthropic.observe_sse_chunk(
        b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-sonnet-4-6\"}}\n\n",
        UpstreamResponseProtocol::Anthropic,
    );
    assert_eq!(anthropic.model().as_deref(), Some("claude-sonnet-4-6"));
}

#[test]
fn observes_terminal_model_in_large_sse_event() {
    let mut observer = UpstreamResponseModelObserver::default();
    observer.observe_sse_chunk(
        b"data: {\"type\":\"response.created\",\"response\":{\"model\":\"gpt-6-astra\"}}\n\n",
        UpstreamResponseProtocol::Responses,
    );
    let large_event = serde_json::json!({
        "type": "response.completed",
        "response": {
            "model": "gpt-5.6-luna",
            "output": [{"content": "x".repeat(80 * 1024)}]
        }
    });
    observer.observe_sse_chunk(
        format!("data: {large_event}\n\n").as_bytes(),
        UpstreamResponseProtocol::Responses,
    );
    assert_eq!(observer.model().as_deref(), Some("gpt-5.6-luna"));
}

#[test]
fn ignores_malformed_and_bounded_sse_model_declarations() {
    let mut observer = UpstreamResponseModelObserver::default();
    observer.observe_sse_chunk(
        b"data: {\"response\":{\"model\":\"incomplete\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"model\":\"  gpt-5.6-luna  \"}}\n\n",
        UpstreamResponseProtocol::Responses,
    );
    assert_eq!(observer.model().as_deref(), Some("gpt-5.6-luna"));

    let long_model = "x".repeat(super::MAX_OBSERVED_MODEL_CHARS + 5);
    let mut bounded = UpstreamResponseModelObserver::default();
    bounded.observe_json(
        format!(r#"{{"model":"{long_model}"}}"#).as_bytes(),
        UpstreamResponseProtocol::ChatCompletions,
    );
    assert_eq!(
        bounded.model().unwrap().len(),
        super::MAX_OBSERVED_MODEL_CHARS
    );
}

#[test]
fn compaction_request_marker_detects_standard_compaction_requests() {
    let prompt = crate::layered_compaction::COMPACTION_PROMPT_PREFIX;
    for state in [ProxyRequestState::Pending, ProxyRequestState::Completed] {
        let mut record = sample_proxy_record("ordinary-compaction");
        record.state = state;
        record.status_code = Some(500);
        record.request_body = serde_json::json!({
            "input": [{"role":"user","content":[{"type":"input_text","text":prompt}]}]
        })
        .to_string();
        let summary = super::ProxyRequestSummary::from(&record);
        assert_eq!(summary.compaction_requested, Some(true));
    }
    assert!(super::request_uses_compaction(&serde_json::json!({
        "input": [{"type": "compaction_trigger"}]
    })));
}

#[test]
fn append_record_writes_locked_jsonl_file() {
    let path = temp_proxy_log_path("append-record");
    let record = ProxyRequestRecord {
        audit: Default::default(),
        id: "test-record".to_string(),
        state: ProxyRequestState::Completed,
        transport: super::ProxyRequestTransport::Http,
        timestamp_ms: current_timestamp_ms(),
        method: "POST".to_string(),
        path: "/v1/responses".to_string(),
        remote_addr: Some("127.0.0.1:1".to_string()),
        model: Some("gpt-5.4".to_string()),
        upstream_request_model: Some("gpt-5.4".to_string()),
        upstream_response_model: Some("gpt-5.4".to_string()),
        independent_compaction_model: None,
        independent_compaction_usage: None,
        reasoning_tokens: Some(516),
        reasoning_effort: Some("medium".to_string()),
        reasoning_source: Some("reasoning.effort".to_string()),
        compaction_requested: false,
        layered_compaction_triggered: false,
        layered_compaction_retain_tokens: None,
        layered_compaction_retained_items: None,
        layered_compaction_retained_chars: None,
        layered_compaction_before_response_body: None,
        service_tier: Some("auto".to_string()),
        relay_id: Some("relay-test".to_string()),
        relay_name: Some("Test".to_string()),
        endpoint: Some("https://example.test/v1/responses".to_string()),
        inbound_protocol: Some("responses".to_string()),
        outbound_protocol: Some("responses".to_string()),
        passthrough: Some(true),
        upstream_transport: Some("ws_delta".to_string()),
        fallback_count: Some(0),
        response_protocol: Some("responses".to_string()),
        status_code: Some(200),
        first_token_ms: Some(4),
        duration_ms: Some(10),
        stream: false,
        request_bytes: 2,
        response_bytes: Some(2),
        response_captured_bytes: Some(2),
        response_truncated: false,
        request_body: "{}".to_string(),
        response_body: "{}".to_string(),
        error: None,
    };

    append_record_at_path(&path, &record).expect("append proxy log record");
    let found = find_record_at_path(&path, "test-record")
        .expect("read proxy log record")
        .expect("record should exist");

    assert_eq!(found.model.as_deref(), Some("gpt-5.4"));
    assert_eq!(found.inbound_protocol.as_deref(), Some("responses"));
    assert_eq!(found.outbound_protocol.as_deref(), Some("responses"));
    assert_eq!(found.passthrough, Some(true));
    assert_eq!(found.upstream_transport.as_deref(), Some("ws_delta"));
    assert_eq!(found.transport, super::ProxyRequestTransport::Http);
    assert_eq!(found.reasoning_tokens, Some(516));
    assert_eq!(found.request_body, "{}");
    assert_eq!(found.response_body, "{}");

    let index_text = std::fs::read_to_string(&path).expect("read proxy log index");
    assert!(index_text.starts_with(super::PROXY_INDEX_HEADER));
    assert!(!index_text.contains("requestBody"));
    assert!(!index_text.contains("responseBody"));

    for index in 0..12 {
        let mut next = record.clone();
        next.id = format!("test-record-{index}");
        next.timestamp_ms += index as u64 + 1;
        append_record_at_path(&path, &next).expect("append proxy log record");
    }
    let summaries = read_summaries_at_path(&path, 20).expect("read proxy log summaries");
    assert_eq!(summaries.len(), 13);
    assert_eq!(summaries[0].passthrough, Some(true));
    assert_eq!(summaries[0].upstream_transport.as_deref(), Some("ws_delta"));
    assert_eq!(
        summaries.first().map(|entry| entry.id.as_str()),
        Some("test-record-11")
    );
    assert_eq!(
        summaries.last().map(|entry| entry.id.as_str()),
        Some("test-record")
    );

    remove_proxy_log_artifacts(&path);
}

#[test]
fn read_summaries_deduplicates_pending_record_by_latest_entry() {
    let path = temp_proxy_log_path("dedupe-pending");
    let mut pending = sample_proxy_record("same-request");
    pending.state = ProxyRequestState::Pending;
    pending.status_code = None;
    pending.first_token_ms = None;
    pending.duration_ms = None;
    pending.response_bytes = None;
    pending.response_captured_bytes = None;
    pending.response_body.clear();

    let mut completed = pending.clone();
    completed.state = ProxyRequestState::Completed;
    completed.timestamp_ms += 1;
    completed.status_code = Some(200);
    completed.duration_ms = Some(12);
    completed.response_bytes = Some(2);
    completed.response_captured_bytes = Some(2);
    completed.response_body = "{}".to_string();

    append_record_at_path(&path, &pending).expect("append pending proxy log record");
    append_record_at_path(&path, &completed).expect("append completed proxy log record");

    let summaries = read_summaries_at_path(&path, 10).expect("read proxy log summaries");
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].id, "same-request");
    assert_eq!(summaries[0].state, ProxyRequestState::Completed);
    assert_eq!(summaries[0].status_code, Some(200));
    assert_eq!(summaries[0].duration_ms, Some(12));
    let detail = find_record_at_path(&path, "same-request")
        .expect("read proxy log detail")
        .expect("detail should exist");
    assert_eq!(detail.state, ProxyRequestState::Completed);
    assert_eq!(detail.response_body, "{}");

    remove_proxy_log_artifacts(&path);
}

#[test]
fn read_summaries_keeps_latest_pending_first_token_update() {
    let path = temp_proxy_log_path("dedupe-first-token");
    let mut pending = sample_proxy_record("stream-request");
    pending.state = ProxyRequestState::Pending;
    pending.status_code = None;
    pending.first_token_ms = None;
    pending.duration_ms = None;
    pending.response_bytes = None;
    pending.response_captured_bytes = None;
    pending.response_body.clear();

    let mut first_token = pending.clone();
    first_token.timestamp_ms += 1;
    first_token.status_code = Some(200);
    first_token.first_token_ms = Some(345);
    first_token.response_protocol = Some("responses".to_string());

    append_record_at_path(&path, &pending).expect("append pending proxy log record");
    append_record_at_path(&path, &first_token).expect("append first token proxy log record");

    let summaries = read_summaries_at_path(&path, 10).expect("read proxy log summaries");
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].id, "stream-request");
    assert_eq!(summaries[0].state, ProxyRequestState::Pending);
    assert_eq!(summaries[0].status_code, Some(200));
    assert_eq!(summaries[0].first_token_ms, Some(345));
    assert_eq!(summaries[0].duration_ms, None);
    let detail = find_record_at_path(&path, "stream-request")
        .expect("read proxy log detail")
        .expect("detail should exist");
    assert_eq!(detail.response_body, "");

    remove_proxy_log_artifacts(&path);
}

#[test]
fn proxy_log_batch_coalesces_intermediate_updates_to_final_state() {
    let path = temp_proxy_log_path("batch-coalesce");
    let mut pending = sample_proxy_record("batched-request");
    pending.state = ProxyRequestState::Pending;
    pending.status_code = None;
    pending.duration_ms = None;
    pending.response_body.clear();
    let mut first_token = pending.clone();
    first_token.status_code = Some(200);
    first_token.first_token_ms = Some(25);
    let mut completed = first_token.clone();
    completed.state = ProxyRequestState::Completed;
    completed.duration_ms = Some(100);
    completed.response_body = "{}".to_string();

    super::write_proxy_log_batch(vec![
        (path.clone(), pending),
        (path.clone(), first_token),
        (path.clone(), completed),
    ])
    .expect("write batched proxy records");

    let summaries = read_summaries_at_path(&path, 10).expect("read batched summaries");
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].state, ProxyRequestState::Completed);
    assert_eq!(summaries[0].first_token_ms, Some(25));
    assert_eq!(summaries[0].duration_ms, Some(100));
    let detail = find_record_at_path(&path, "batched-request")
        .expect("read batched detail")
        .expect("batched detail should exist");
    assert_eq!(detail.state, ProxyRequestState::Completed);
    assert_eq!(detail.response_body, "{}");

    remove_proxy_log_artifacts(&path);
}

#[tokio::test]
async fn completed_nonblocking_enqueue_is_visible_after_flush_fence() {
    let path = temp_proxy_log_path("completed-enqueue-fence");
    let record = sample_proxy_record("completed-enqueue-fence");

    super::enqueue_record_nonblocking_at_path(&record, path.clone())
        .expect("schedule completed proxy log record");
    super::flush_pending_records().expect("flush completed proxy log record");

    let detail = find_record_at_path(&path, "completed-enqueue-fence")
        .expect("read completed proxy log record")
        .expect("completed proxy log record should be visible after flush");
    assert_eq!(detail.state, ProxyRequestState::Completed);

    remove_proxy_log_artifacts(&path);
}

#[test]
fn read_summaries_orders_by_request_timestamp_not_update_order() {
    let path = temp_proxy_log_path("request-time-order");
    let mut older = sample_proxy_record("older-request");
    older.state = ProxyRequestState::Pending;
    older.timestamp_ms = 100;
    older.status_code = None;
    older.first_token_ms = None;
    older.duration_ms = None;
    older.response_bytes = None;
    older.response_captured_bytes = None;
    older.response_body.clear();

    let mut newer = sample_proxy_record("newer-request");
    newer.state = ProxyRequestState::Pending;
    newer.timestamp_ms = 200;
    newer.status_code = None;
    newer.first_token_ms = None;
    newer.duration_ms = None;
    newer.response_bytes = None;
    newer.response_captured_bytes = None;
    newer.response_body.clear();

    let mut older_first_token = older.clone();
    older_first_token.status_code = Some(200);
    older_first_token.first_token_ms = Some(345);

    append_record_at_path(&path, &older).expect("append older pending record");
    append_record_at_path(&path, &newer).expect("append newer pending record");
    append_record_at_path(&path, &older_first_token).expect("append older first token update");

    let summaries = read_summaries_at_path(&path, 10).expect("read proxy log summaries");
    assert_eq!(summaries.len(), 2);
    assert_eq!(summaries[0].id, "newer-request");
    assert_eq!(summaries[0].timestamp_ms, 200);
    assert_eq!(summaries[1].id, "older-request");
    assert_eq!(summaries[1].timestamp_ms, 100);
    assert_eq!(summaries[1].first_token_ms, Some(345));

    remove_proxy_log_artifacts(&path);
}

#[test]
fn append_record_migrates_legacy_single_file_log() {
    let path = temp_proxy_log_path("migrate-legacy-log");
    let legacy = sample_proxy_record("legacy-record");
    std::fs::write(
        &path,
        format!(
            "{}\n",
            serde_json::to_string(&legacy).expect("serialize legacy proxy log")
        ),
    )
    .expect("seed legacy proxy log");
    let record = sample_proxy_record("fresh-record");

    append_record_at_path(&path, &record).expect("append proxy log record");

    let summaries = read_summaries_at_path(&path, 10).expect("read proxy log summaries");
    assert_eq!(summaries.len(), 2);
    assert!(
        find_record_at_path(&path, "legacy-record")
            .expect("read migrated legacy detail")
            .is_some()
    );
    assert!(
        find_record_at_path(&path, "fresh-record")
            .expect("read fresh detail")
            .is_some()
    );

    remove_proxy_log_artifacts(&path);
}

#[test]
fn read_summaries_preserves_legacy_single_file_log() {
    let path = temp_proxy_log_path("read-legacy-log");
    let legacy = sample_proxy_record("legacy-record");
    std::fs::write(
        &path,
        format!(
            "{}\n",
            serde_json::to_string(&legacy).expect("serialize legacy proxy log")
        ),
    )
    .expect("seed legacy proxy log");

    let original = std::fs::read(&path).unwrap();
    let summaries = read_summaries_at_path(&path, 10).expect("read proxy log summaries");

    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].id, legacy.id);
    assert_eq!(
        find_record_at_path(&path, &legacy.id)
            .unwrap()
            .unwrap()
            .request_body,
        legacy.request_body
    );
    assert_eq!(std::fs::read(&path).unwrap(), original);
    assert!(!super::detail_directory(&path).exists());
    remove_proxy_log_artifacts(&path);
}

#[test]
fn index_size_and_update_thresholds_compact_without_deleting_requests() {
    for size_triggered in [false, true] {
        let path = temp_proxy_log_path(if size_triggered {
            "compact-bytes"
        } else {
            "compact-updates"
        });
        let mut old = sample_proxy_record("old");
        if size_triggered {
            old.audit.error_code = Some("x".repeat(8 * 1024));
        }
        append_record_at_path(&path, &old).unwrap();
        let summary = serde_json::to_string(&super::ProxyRequestSummary::from(&old)).unwrap();
        let count = if size_triggered {
            super::PROXY_INDEX_COMPACT_BYTES as usize / summary.len() + 1
        } else {
            super::MAX_PROXY_INDEX_UPDATES
        };
        let original = format!(
            "{}\n{}",
            super::PROXY_INDEX_HEADER,
            format!("{summary}\n").repeat(count)
        );
        std::fs::write(&path, &original).unwrap();

        assert_eq!(read_summaries_at_path(&path, 10).unwrap().len(), 1);
        assert!(find_record_at_path(&path, "old").unwrap().is_some());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);

        append_record_at_path(&path, &sample_proxy_record("fresh")).unwrap();
        assert_eq!(read_summaries_at_path(&path, 10).unwrap().len(), 2);
        assert!(find_record_at_path(&path, "old").unwrap().is_some());
        assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), 3);
        remove_proxy_log_artifacts(&path);
    }
}

#[test]
fn compacted_index_can_exceed_size_threshold_without_losing_requests() {
    let path = temp_proxy_log_path("large-unique-summary");
    let mut record = sample_proxy_record("large-summary");
    record.audit.error_code = Some("x".repeat(super::PROXY_INDEX_COMPACT_BYTES as usize));
    append_record_at_path(&path, &record).unwrap();
    append_record_at_path(&path, &sample_proxy_record("fresh")).unwrap();

    assert!(std::fs::metadata(&path).unwrap().len() > super::PROXY_INDEX_COMPACT_BYTES);
    assert_eq!(read_summaries_at_path(&path, 10).unwrap().len(), 2);
    assert!(find_record_at_path(&path, &record.id).unwrap().is_some());
    remove_proxy_log_artifacts(&path);
}

#[test]
fn damaged_index_recovers_from_rows_and_details_without_mutating_reads() {
    let path = temp_proxy_log_path("recover-damaged-index");
    let from_index = sample_proxy_record("index-only");
    let from_detail = sample_proxy_record("detail-only");
    super::write_detail_record(&path, &from_detail).unwrap();
    let original = format!(
        "broken header\n{}\n{{partial",
        serde_json::to_string(&super::ProxyRequestSummary::from(&from_index)).unwrap()
    );
    std::fs::write(&path, &original).unwrap();

    assert_eq!(read_summaries_at_path(&path, 10).unwrap().len(), 2);
    assert!(
        find_record_at_path(&path, &from_detail.id)
            .unwrap()
            .is_some()
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
    append_record_at_path(&path, &sample_proxy_record("fresh")).unwrap();
    assert_eq!(read_summaries_at_path(&path, 10).unwrap().len(), 3);
    assert!(
        std::fs::read_to_string(&path)
            .unwrap()
            .starts_with(super::PROXY_INDEX_HEADER)
    );
    assert!(
        find_record_at_path(&path, &from_detail.id)
            .unwrap()
            .is_some()
    );
    remove_proxy_log_artifacts(&path);
}

#[test]
fn missing_index_recovers_details_only_when_writing() {
    let path = temp_proxy_log_path("recover-missing-index");
    super::write_detail_record(&path, &sample_proxy_record("old")).unwrap();

    assert_eq!(read_summaries_at_path(&path, 10).unwrap().len(), 1);
    assert!(find_record_at_path(&path, "old").unwrap().is_some());
    assert!(!path.exists());
    append_record_at_path(&path, &sample_proxy_record("fresh")).unwrap();
    assert_eq!(read_summaries_at_path(&path, 10).unwrap().len(), 2);
    remove_proxy_log_artifacts(&path);
}

#[test]
fn unknown_index_version_preserves_index_and_details() {
    let path = temp_proxy_log_path("unknown-index-version");
    append_record_at_path(&path, &sample_proxy_record("old")).unwrap();
    let original =
        std::fs::read_to_string(&path)
            .unwrap()
            .replacen("\"version\":1", "\"version\":2", 1);
    std::fs::write(&path, &original).unwrap();
    let old_detail = std::fs::read(super::detail_record_path(&path, "old")).unwrap();

    assert!(read_summaries_at_path(&path, 10).is_err());
    assert!(find_record_at_path(&path, "old").is_err());
    assert!(append_record_at_path(&path, &sample_proxy_record("fresh")).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
    assert_eq!(
        std::fs::read(super::detail_record_path(&path, "old")).unwrap(),
        old_detail
    );
    assert!(!super::detail_record_path(&path, "fresh").exists());
    remove_proxy_log_artifacts(&path);
}

#[test]
fn legacy_v1_index_header_reads_cleanly_and_upgrades_on_write() {
    let path = temp_proxy_log_path("legacy-v1-header");
    let mut old = sample_proxy_record("old");
    old.timestamp_ms = 100;
    old.audit.outcome = Some(super::ProxyRequestOutcome::Succeeded);
    old.audit.thread_id = Some("thread-1".to_string());
    old.audit.turn_id = Some("turn-1".to_string());
    old.audit.confirmed_response_model = Some(("resp-1".to_string(), "gpt-6.2-astra".to_string()));
    append_record_at_path(&path, &old).unwrap();

    let legacy_index = std::fs::read_to_string(&path).unwrap().replacen(
        super::PROXY_INDEX_HEADER,
        super::LEGACY_PROXY_INDEX_HEADER,
        1,
    );
    std::fs::write(&path, &legacy_index).unwrap();
    // 放一个不在索引中的详情文件，验证合法旧版头读取不会误触发全量详情目录扫描。
    super::write_detail_record(&path, &sample_proxy_record("orphan")).unwrap();

    let summaries = read_summaries_at_path(&path, 10).unwrap();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].id, "old");
    assert!(find_record_at_path(&path, "old").unwrap().is_some());
    assert_eq!(
        super::confirmed_response_models_at(&path, "thread-1")
            .get(&("turn-1".to_string(), "resp-1".to_string())),
        Some(&Some("gpt-6.2-astra".to_string()))
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), legacy_index);

    let mut fresh = sample_proxy_record("fresh");
    fresh.timestamp_ms = 200;
    append_record_at_path(&path, &fresh).unwrap();

    let upgraded = std::fs::read_to_string(&path).unwrap();
    assert!(upgraded.starts_with(&format!("{}\n", super::PROXY_INDEX_HEADER)));
    let summaries = read_summaries_at_path(&path, 10).unwrap();
    assert_eq!(
        summaries
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        vec!["fresh", "old"]
    );
    remove_proxy_log_artifacts(&path);
}

#[test]
fn legacy_index_header_with_unsupported_version_preserves_files() {
    let path = temp_proxy_log_path("legacy-v2-header");
    append_record_at_path(&path, &sample_proxy_record("old")).unwrap();
    let original = std::fs::read_to_string(&path).unwrap().replacen(
        super::PROXY_INDEX_HEADER,
        r#"{"format":"codex-elves-proxy-index","version":2}"#,
        1,
    );
    std::fs::write(&path, &original).unwrap();

    assert!(read_summaries_at_path(&path, 10).is_err());
    assert!(append_record_at_path(&path, &sample_proxy_record("fresh")).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
    remove_proxy_log_artifacts(&path);
}

#[test]
fn unrecoverable_index_preserves_original_files() {
    let path = temp_proxy_log_path("unrecoverable-index");
    std::fs::write(&path, b"unreadable index").unwrap();
    std::fs::create_dir_all(super::detail_directory(&path)).unwrap();
    let detail = super::detail_record_path(&path, "broken");
    std::fs::write(&detail, b"unreadable detail").unwrap();

    assert!(read_summaries_at_path(&path, 10).is_err());
    assert!(append_record_at_path(&path, &sample_proxy_record("fresh")).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"unreadable index");
    assert_eq!(std::fs::read(&detail).unwrap(), b"unreadable detail");
    remove_proxy_log_artifacts(&path);
}

#[test]
fn failed_index_replacement_does_not_delete_old_records() {
    let path = temp_proxy_log_path("failed-index-replacement");
    let records: Vec<_> = (0..super::RUNTIME_RETAINED_RECORDS)
        .map(|number| {
            let mut record = sample_proxy_record(&format!("record-{number}"));
            record.timestamp_ms = number as u64;
            record
        })
        .collect();
    super::append_records_at_path(&path, &records).unwrap();
    let original = std::fs::read(&path).unwrap();
    let blocked_temp_path = crate::settings::block_atomic_writes_for_tests(&path);
    let mut fresh = sample_proxy_record("fresh");
    fresh.timestamp_ms = super::RUNTIME_RETAINED_RECORDS as u64 + 1;

    assert!(append_record_at_path(&path, &fresh).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), original);
    assert!(super::detail_record_path(&path, "record-0").exists());
    assert_eq!(
        read_summaries_at_path(&path, 1000).unwrap().len(),
        super::RUNTIME_RETAINED_RECORDS
    );
    drop(blocked_temp_path);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let reader = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x3)
            .open(&path)
            .unwrap();
        assert!(append_record_at_path(&path, &fresh).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert!(super::detail_record_path(&path, "record-0").exists());
        drop(reader);
    }
    append_record_at_path(&path, &fresh).unwrap();
    assert!(find_record_at_path(&path, "record-0").unwrap().is_none());
    assert!(find_record_at_path(&path, "fresh").unwrap().is_some());
    remove_proxy_log_artifacts(&path);
}

#[test]
fn retention_protects_pending_requests_until_they_complete() {
    let path = temp_proxy_log_path("retain-pending-requests");
    let mut pending = sample_proxy_record("old-pending");
    pending.timestamp_ms = 0;
    pending.state = ProxyRequestState::Pending;
    append_record_at_path(&path, &pending).unwrap();
    let records: Vec<_> = (1..=super::RUNTIME_RETAINED_RECORDS + 2)
        .map(|number| {
            let mut record = sample_proxy_record(&format!("completed-{number}"));
            record.timestamp_ms = number as u64;
            record
        })
        .collect();
    super::append_records_at_path(&path, &records).unwrap();

    let summaries = read_summaries_at_path(&path, 1000).unwrap();
    assert_eq!(summaries.len(), super::RUNTIME_RETAINED_RECORDS + 1);
    assert!(find_record_at_path(&path, "old-pending").unwrap().is_some());
    assert!(find_record_at_path(&path, "completed-1").unwrap().is_none());
    assert!(find_record_at_path(&path, "completed-2").unwrap().is_none());

    pending.state = ProxyRequestState::Completed;
    append_record_at_path(&path, &pending).unwrap();
    assert_eq!(
        read_summaries_at_path(&path, 1000).unwrap().len(),
        super::RUNTIME_RETAINED_RECORDS
    );
    assert!(find_record_at_path(&path, "old-pending").unwrap().is_none());
    remove_proxy_log_artifacts(&path);
}

#[test]
fn concurrent_reads_and_index_replacements_keep_complete_records() {
    let path = temp_proxy_log_path("concurrent-index-replacement");
    append_record_at_path(&path, &sample_proxy_record("old")).unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for number in 0..30 {
                super::append_records_at_path(
                    &path,
                    &[
                        sample_proxy_record("old"),
                        sample_proxy_record(&format!("fresh-{number}")),
                    ],
                )
                .unwrap();
            }
        });
        for _ in 0..3 {
            scope.spawn(|| {
                for _ in 0..30 {
                    assert!(!read_summaries_at_path(&path, 100).unwrap().is_empty());
                    assert!(find_record_at_path(&path, "old").unwrap().is_some());
                }
            });
        }
    });
    assert_eq!(read_summaries_at_path(&path, 100).unwrap().len(), 31);
    remove_proxy_log_artifacts(&path);
}

#[test]
fn append_record_retains_recent_runtime_record_limit() {
    let path = temp_proxy_log_path("runtime-retain-records");
    let record = sample_proxy_record("record-0");

    for index in 0..=super::RUNTIME_RETAINED_RECORDS {
        let mut next = record.clone();
        next.id = format!("record-{index}");
        next.timestamp_ms += index as u64;
        append_record_at_path(&path, &next).expect("append proxy log record");
    }

    let text = std::fs::read_to_string(&path).expect("read proxy log");
    let lines = text.lines().collect::<Vec<_>>();
    assert_eq!(lines.len(), super::RUNTIME_RETAINED_RECORDS + 1);
    assert_eq!(lines[0], super::PROXY_INDEX_HEADER);
    assert!(!text.contains("\"id\":\"record-0\""));
    assert!(text.contains("\"id\":\"record-1\""));
    assert!(text.contains(&format!(
        "\"id\":\"record-{}\"",
        super::RUNTIME_RETAINED_RECORDS
    )));
    assert!(
        find_record_at_path(&path, "record-0")
            .expect("read evicted detail")
            .is_none()
    );
    assert!(
        find_record_at_path(
            &path,
            &format!("record-{}", super::RUNTIME_RETAINED_RECORDS)
        )
        .expect("read retained detail")
        .is_some()
    );

    remove_proxy_log_artifacts(&path);
}

#[test]
fn large_proxy_record_is_trimmed_to_fit_single_log_file_limit() {
    let mut record = sample_proxy_record("large-record");
    record.request_body = "q".repeat(128 * 1024);
    record.response_body = "r".repeat(crate::log_limits::MAX_LOG_FILE_BYTES as usize + 1);
    record.response_captured_bytes = Some(record.response_body.len());
    record.response_truncated = false;

    let line = serialize_record_for_log(&record).expect("serialize trimmed proxy log record");
    let parsed: ProxyRequestRecord =
        serde_json::from_str(&line).expect("parse trimmed proxy log record");

    assert!(line.len() as u64 + 1 <= crate::log_limits::MAX_LOG_FILE_BYTES);
    assert_eq!(parsed.id, "large-record");
    assert!(parsed.response_truncated);
    assert!(parsed.response_body.len() < record.response_body.len());
    assert!(parsed.request_body.len() <= super::MAX_RETAINED_REQUEST_BODY_BYTES);
}

#[test]
fn clear_records_uses_locked_index_replacement() {
    let path = temp_proxy_log_path("clear-records");
    append_record_at_path(&path, &sample_proxy_record("old")).expect("seed proxy log");

    clear_records_at_path(&path).expect("clear proxy logs");

    let text = std::fs::read_to_string(&path).expect("read cleared proxy log");
    assert_eq!(text, format!("{}\n", super::PROXY_INDEX_HEADER));
    assert!(
        find_record_at_path(&path, "old")
            .expect("read cleared detail")
            .is_none()
    );

    remove_proxy_log_artifacts(&path);
}

#[test]
fn summary_reads_failed_response_even_with_http_200() {
    let mut record = sample_proxy_record("failed-stream");
    record.response_body = concat!(
        "event: response.failed\n",
        "data: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",",
        "\"error\":{\"code\":\"layered_compaction_summary_tag_missing\",",
        "\"message\":\"摘要缺少必要标记\"}}}\n\n"
    )
    .to_string();
    let summary = super::ProxyRequestSummary::from(&record);
    assert_eq!(summary.status_code, Some(200));
    assert_eq!(summary.error.as_deref(), Some("摘要缺少必要标记"));
    assert_eq!(
        summary.audit.outcome,
        Some(super::ProxyRequestOutcome::Failed)
    );
    assert_eq!(
        summary.audit.error_code.as_deref(),
        Some("layered_compaction_summary_tag_missing")
    );
    assert_eq!(summary.audit.upstream_status_code, None);

    let path = temp_proxy_log_path("legacy-failed-result");
    append_record_at_path(&path, &record).unwrap();
    let mut legacy = serde_json::to_value(&summary).unwrap();
    for field in [
        "outcome",
        "errorCode",
        "upstreamStatusCode",
        "upstreamAttempts",
        "threadId",
        "turnId",
        "error",
    ] {
        legacy.as_object_mut().unwrap().remove(field);
    }
    let index = format!("{}\n{}\n", super::PROXY_INDEX_HEADER, legacy);
    std::fs::write(&path, &index).unwrap();
    let summaries = read_summaries_at_path(&path, 1).unwrap();
    assert_eq!(
        summaries[0].audit.outcome,
        Some(super::ProxyRequestOutcome::Failed)
    );
    assert_eq!(summaries[0].audit.upstream_status_code, None);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), index);
    remove_proxy_log_artifacts(&path);
}

#[test]
fn summary_ignores_errors_embedded_in_successful_output() {
    let mut record = sample_proxy_record("successful-output");
    record.response_body = serde_json::json!({
        "status": "completed",
        "output": [{"type": "message", "content": [{
            "type": "output_text",
            "text": "{\"error\":{\"message\":\"historical tool error\"}}"
        }]}]
    })
    .to_string();
    let summary = super::ProxyRequestSummary::from(&record);
    assert!(summary.error.is_none());
    assert_eq!(
        summary.audit.outcome,
        Some(super::ProxyRequestOutcome::Succeeded)
    );
    assert_eq!(summary.audit.upstream_status_code, None);
}

#[test]
fn request_result_distinguishes_incomplete_unknown_and_pending() {
    let mut record = sample_proxy_record("request-outcome");
    assert_eq!(
        super::ProxyRequestSummary::from(&record).audit.outcome,
        None
    );
    record.response_body =
        r#"{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}"#
            .to_string();
    let summary = super::ProxyRequestSummary::from(&record);
    assert_eq!(
        summary.audit.outcome,
        Some(super::ProxyRequestOutcome::Incomplete)
    );
    assert_eq!(
        summary.audit.error_code.as_deref(),
        Some("max_output_tokens")
    );
    record.state = ProxyRequestState::Pending;
    assert_eq!(
        super::ProxyRequestSummary::from(&record).audit.outcome,
        None
    );
    record.state = ProxyRequestState::Completed;
    record.status_code = Some(499);
    record.error = Some("客户端已断开".to_string());
    assert_eq!(
        super::ProxyRequestSummary::from(&record).audit.outcome,
        Some(super::ProxyRequestOutcome::Incomplete)
    );
}

#[test]
fn compaction_receipts_only_accept_an_upstream_terminal_pair_and_latest_request_state() {
    use serde_json::json;
    let path = temp_proxy_log_path("compact-receipt");
    let mut observer = UpstreamResponseModelObserver::default();
    let protocol = UpstreamResponseProtocol::Responses;
    observer.observe_value(
        &json!({"type":"response.created","response":{"id":"resp","model":"early"}}),
        protocol,
        None,
    );
    observer.observe_value(
        &json!({"type":"response.completed","response":{"id":"resp"}}),
        protocol,
        None,
    );
    assert!(observer.confirmed_response_model.is_none());
    observer.observe_value(
        &json!({"type":"response.completed","response":{"id":"resp","model":"actual"}}),
        protocol,
        None,
    );
    let mut record = sample_proxy_record("compact-receipt");
    record.audit.thread_id = Some("thread".into());
    record.audit.turn_id = Some("turn".into());
    record.audit.observe_response(&observer);
    record.response_body =
        json!({"status":"completed","id":"resp","model":"client-alias"}).to_string();
    let summary = super::ProxyRequestSummary::from(&record);
    let write = |updates: &[&super::ProxyRequestSummary]| {
        let mut text = format!("{}\n", super::PROXY_INDEX_HEADER);
        for s in updates {
            text.push_str(&format!("{}\n", serde_json::to_string(s).unwrap()));
        }
        std::fs::write(&path, text).unwrap();
    };
    let key = ("turn".to_owned(), "resp".to_owned());
    write(&[&summary]);
    assert_eq!(
        super::confirmed_response_models_at(&path, "thread")[&key].as_deref(),
        Some("actual")
    );
    assert!(super::confirmed_response_models_at(&path, "other-thread").is_empty());
    let mut conflict = summary.clone();
    conflict.id = "conflict".into();
    conflict.audit.confirmed_response_model = Some(("resp".into(), "different".into()));
    write(&[&summary, &conflict]);
    assert!(super::confirmed_response_models_at(&path, "thread")[&key].is_none());
    let mut later = summary.clone();
    later.audit.outcome = Some(super::ProxyRequestOutcome::Incomplete);
    later.audit.confirmed_response_model = None;
    write(&[&summary, &later]);
    assert!(super::confirmed_response_models_at(&path, "thread").is_empty());
    record.audit.record_attempt("retry", None, None);
    assert!(record.audit.confirmed_response_model.is_none());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn ws_backed_http_logs_read_sse_terminal_result() {
    let mut record = sample_proxy_record("ws-backed-http");
    record.transport = super::ProxyRequestTransport::Ws;
    record.response_protocol = Some("responses".to_string());
    record.stream = true;
    record.response_body = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n".to_string();
    record.audit.record_attempt("gpt-test", None, None);
    record.audit.upstream_attempts[0].transport = Some(super::ProxyRequestTransport::Ws);
    let summary = super::ProxyRequestSummary::from(&record);
    assert_eq!(
        summary.audit.outcome,
        Some(super::ProxyRequestOutcome::Succeeded)
    );
    assert_eq!(summary.audit.upstream_status_code, None);
    assert_eq!(summary.audit.upstream_attempts[0].status_code, None);
}

#[test]
fn request_metadata_records_context_ids_without_using_cache_or_request_ids() {
    let request = serde_json::json!({"model":"claude-test","prompt_cache_key":"not-a-session"});
    let context = crate::request_headers::RequestContext::from_http_request(
        b"POST /v1/responses HTTP/1.1\r\nthread-id: thread-test\r\nx-codex-turn-metadata: {\"turn_id\":\"turn-test\"}\r\n\r\n"
    );
    let metadata = super::extract_request_metadata_with_context(Some(&request), &context);
    assert_eq!(metadata.audit.thread_id.as_deref(), Some("thread-test"));
    assert_eq!(metadata.audit.turn_id.as_deref(), Some("turn-test"));
    let context = crate::request_headers::RequestContext::from_http_request(
        b"POST /v1/responses HTTP/1.1\r\nx-client-request-id: request-only\r\n\r\n",
    );
    assert_eq!(
        super::extract_request_metadata_with_context(Some(&request), &context)
            .audit
            .thread_id,
        None
    );
}

#[test]
fn only_old_request_bodies_are_trimmed_once_details_exceed_the_budget() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("proxy-requests.jsonl");
    let large = "请".repeat(100 * 1024);
    let records: Vec<_> = ["oldest", "middle", "newest"]
        .into_iter()
        .enumerate()
        .map(|(index, id)| {
            let mut record = sample_proxy_record(id);
            record.timestamp_ms = index as u64 + 1;
            record.request_body = large.clone();
            record.response_body = r#"{"id":"resp","status":"completed"}"#.to_string();
            super::write_detail_record(&path, &record).unwrap();
            record
        })
        .collect();
    let mut summaries: Vec<_> = records
        .iter()
        .map(super::ProxyRequestSummary::from)
        .collect();
    super::sort_summaries(&mut summaries);
    let one = std::fs::metadata(super::detail_record_path(&path, "newest"))
        .unwrap()
        .len();

    super::trim_old_request_bodies(&path, &summaries, one + 1);

    let read = |id| {
        super::read_detail_record_at_path(&path, id)
            .unwrap()
            .expect("detail stays readable")
    };
    assert_eq!(read("newest").request_body, large);
    for id in ["middle", "oldest"] {
        let record = read(id);
        assert!(
            record
                .request_body
                .ends_with(super::OLD_REQUEST_BODY_MARKER)
        );
        assert!(record.request_body.len() < 40 * 1024);
        assert_eq!(record.response_body, records[0].response_body);
        assert_eq!(record.status_code, Some(200));
    }
    // 再次执行不重复改写。
    let before = read("oldest").request_body;
    super::trim_old_request_bodies(&path, &summaries, one + 1);
    assert_eq!(read("oldest").request_body, before);
}

fn sample_proxy_record(id: &str) -> ProxyRequestRecord {
    ProxyRequestRecord {
        audit: Default::default(),
        id: id.to_string(),
        state: ProxyRequestState::Completed,
        transport: super::ProxyRequestTransport::Http,
        timestamp_ms: current_timestamp_ms(),
        method: "POST".to_string(),
        path: "/v1/responses".to_string(),
        remote_addr: Some("127.0.0.1:1".to_string()),
        model: Some("glm-5.2".to_string()),
        upstream_request_model: None,
        upstream_response_model: None,
        independent_compaction_model: None,
        independent_compaction_usage: None,
        reasoning_tokens: None,
        reasoning_effort: None,
        reasoning_source: None,
        compaction_requested: false,
        layered_compaction_triggered: false,
        layered_compaction_retain_tokens: None,
        layered_compaction_retained_items: None,
        layered_compaction_retained_chars: None,
        layered_compaction_before_response_body: None,
        service_tier: None,
        relay_id: Some("relay-test".to_string()),
        relay_name: Some("Test".to_string()),
        endpoint: Some("https://example.test/v1/chat/completions".to_string()),
        inbound_protocol: Some("responses".to_string()),
        outbound_protocol: Some("chatCompletions".to_string()),
        passthrough: Some(false),
        upstream_transport: Some("http".to_string()),
        fallback_count: Some(0),
        response_protocol: Some("chatCompletions".to_string()),
        status_code: Some(200),
        first_token_ms: None,
        duration_ms: Some(10),
        stream: false,
        request_bytes: 2,
        response_bytes: Some(2),
        response_captured_bytes: Some(2),
        response_truncated: false,
        request_body: "{}".to_string(),
        response_body: "{}".to_string(),
        error: None,
    }
}
