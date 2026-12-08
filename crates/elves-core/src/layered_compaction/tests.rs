use super::*;

fn tagged_response(text: &str) -> Value {
    json!({"status":"completed","output":[{
        "type":"message","role":"assistant","content":[{"type":"output_text","text":text}]
    }]})
}

#[test]
fn compaction_contract_rollout_reference_is_relative_and_matches_session_metadata() {
    let root = tempfile::tempdir().unwrap();
    let key = "01a0ea47-0de4-72e2-be5b-dfd63296920c";
    let request = json!({"prompt_cache_key":key});
    assert!(verified_rollout_reference(&request, root.path()).is_none());
    let day = root.path().join("sessions/2026/09/29");
    std::fs::create_dir_all(&day).unwrap();
    let file = day.join(format!("rollout-2026-09-29T07-08-40-{key}.jsonl"));
    std::fs::write(
        &file,
        "{\"type\":\"session_meta\",\"payload\":{\"id\":\"different\"}}\n",
    )
    .unwrap();
    assert!(verified_rollout_reference(&request, root.path()).is_none());
    std::fs::write(
        &file,
        format!("{}\n", json!({"type":"session_meta","payload":{"id":key}})),
    )
    .unwrap();
    let reference = verified_rollout_reference(&request, root.path()).unwrap();
    assert_eq!(
        reference,
        std::path::PathBuf::from("sessions/2026/09/29").join(file.file_name().unwrap())
    );
    assert!(!reference.is_absolute());
    assert!(
        verified_rollout_reference(&json!({"prompt_cache_key":"../invalid"}), root.path())
            .is_none()
    );
}

#[test]
fn compaction_contract_routes_and_preserves_cache_prefix() {
    assert!(model_supports_native_remote_compaction_v2("gpt-5.4"));
    let request = json!({
        "model":"claude-opus-5-5","instructions":"main system","system":"main",
        "tools":[{"type":"function","name":"read","parameters":{"type":"object"}}],
        "tool_choice":"auto","parallel_tool_calls":true,
        "thinking":{"type":"adaptive"},"output_config":{"effort":"max"},
        "reasoning":{"effort":"max"},"prompt_cache_key":"unchanged",
        "input":[
            {"type":"message","role":"developer","content":"stable developer rules"},
            {"type":"additional_tools","tools":[{"type":"function","name":"write","parameters":{}}]},
            user_message("earlier"),{"type":"reasoning","summary":[{"text":"reasoning"}]},
            assistant_message("done"),user_message("next")
        ]
    });
    for model in [
        "gpt-6-astra",
        "o4-mini",
        "claude-opus-5-5",
        "deepseek-v4.1-flash",
    ] {
        for kind in [CompactionKind::Legacy, CompactionKind::RemoteV2] {
            let mut source = request.clone();
            source["model"] = json!(model);
            source["input"].as_array_mut().unwrap().push(match kind {
                CompactionKind::Legacy => compaction_prompt_item(),
                CompactionKind::RemoteV2 => json!({"type":"compaction_trigger"}),
            });
            for retain in [false, true] {
                let prepared = prepare_compaction_attempt_request(
                    &source,
                    kind,
                    CompactionRoute::CacheReuse,
                    &CompactionOptions {
                        retain_recent_round: retain,
                        ..Default::default()
                    },
                    CompactionAttempt::First,
                );
                let retry = compaction_retry_request(&prepared);
                for sent in [&prepared, &retry] {
                    for (key, value) in source.as_object().unwrap() {
                        if key != "input" {
                            assert_eq!(&sent[key], value, "{model}: {key}");
                        }
                    }
                }
                let first_input = prepared["input"].as_array().unwrap();
                let kept = first_input.len() - 1;
                assert_eq!(
                    &first_input[..kept],
                    &source["input"].as_array().unwrap()[..kept]
                );
                let retry_input = retry["input"].as_array().unwrap();
                assert_eq!(&retry_input[..first_input.len()], first_input);
                assert_eq!(retry_input.len(), first_input.len() + 1);
                assert_eq!(
                    item_text(retry_input.last().unwrap()),
                    COMPACTION_RETRY_INSTRUCTION
                );
            }
        }
    }
    let source = json!({"model":"claude-test","input":{"type":"compaction_trigger"}});
    let prepared = prepare_remote_compaction_v2_bridge_request(&source);
    assert!(prepared["input"].is_array());
    assert_eq!(prepared["input"].as_array().unwrap().len(), 1);
    let retry = compaction_retry_request(&prepared);
    assert_eq!(retry["input"][0], prepared["input"][0]);
    assert_eq!(item_text(&retry["input"][1]), COMPACTION_RETRY_INSTRUCTION);
}

#[test]
fn local_compaction_disables_forced_tools_and_structured_output() {
    for tool_choice in [
        json!("required"),
        json!({"type":"required"}),
        json!({"type":"function","name":"read"}),
        json!({"type":"custom","name":"apply_patch"}),
        json!({"type":"allowed_tools","mode":"required","tools":[
            {"type":"function","name":"read"}
        ]}),
    ] {
        let request = json!({
            "model":"gpt-test",
            "instructions":"stable",
            "tools":[{"type":"function","name":"read","parameters":{"type":"object"}}],
            "tool_choice":tool_choice,
            "text":{"verbosity":"high","format":{
                "type":"json_schema","name":"answer",
                "schema":{"type":"object"}
            }},
            "response_format":{"type":"json_object"},
            "output_config":{"effort":"high","format":{"type":"json_schema","schema":{}}},
            "input":[user_message("history"),compaction_prompt_item()]
        });
        let prepared = prepare_compaction_attempt_request(
            &request,
            CompactionKind::Legacy,
            CompactionRoute::CacheReuse,
            &CompactionOptions::default(),
            CompactionAttempt::First,
        );
        assert_eq!(prepared["tools"], request["tools"]);
        assert_eq!(prepared["instructions"], request["instructions"]);
        assert_eq!(prepared["tool_choice"], "none");
        assert_eq!(prepared["text"]["verbosity"], "high");
        assert_eq!(prepared["text"]["format"], json!({"type":"text"}));
        assert_eq!(prepared["response_format"], json!({"type":"text"}));
        assert!(prepared["output_config"].get("format").is_none());
        assert_eq!(prepared["output_config"]["effort"], "high");

        let retry = compaction_retry_request(&prepared);
        assert_eq!(retry["tool_choice"], "none");
        assert_eq!(retry["text"]["format"], json!({"type":"text"}));
        assert_eq!(retry["response_format"], json!({"type":"text"}));
        assert!(retry["output_config"].get("format").is_none());
    }
}

#[test]
fn compaction_contract_instruction_order_and_strict_validation() {
    assert_eq!(
        compaction_instruction("custom"),
        format!("{COMPACTION_INSTRUCTION_PREFIX}\n\ncustom\n\n{COMPACTION_INSTRUCTION_SUFFIX}")
    );
    assert_eq!(
        compaction_instruction(""),
        format!(
            "{COMPACTION_INSTRUCTION_PREFIX}\n\n{DEFAULT_COMPACTION_PROMPT}\n\n{COMPACTION_INSTRUCTION_SUFFIX}"
        )
    );
    // 已确认事故形态：completed 的任务继续执行文本，不能被当作摘要。
    for text in [
        "我先把相关文件找出来。",
        "<analysis>notes</analysis>",
        "   ",
    ] {
        assert_eq!(
            validate_compaction_response(&tagged_response(text)),
            Err(CompactionValidationFailure::SummaryTagMissing)
        );
    }
    assert_eq!(
        validate_compaction_response(&tagged_response("<summary> \n </summary>")),
        Err(CompactionValidationFailure::SummaryEmpty)
    );
    assert_eq!(
        validate_compaction_response(&tagged_response(
            "<analysis>example <summary>discard</summary></analysis><summary> kept </summary>outside"
        )),
        Ok("kept".to_string())
    );
    let tool_sse = format!(
        "data: {}\n\ndata: {}\n\n",
        json!({"type":"response.output_item.added","item":{"type":"function_call"}}),
        json!({"type":"response.completed","response":tagged_response("<summary>done</summary>")})
    );
    assert_eq!(
        validate_compaction_sse(&tool_sse).1,
        Err(CompactionValidationFailure::ToolCallOutput)
    );
    let mut response = tagged_response("<summary>done</summary>");
    for kind in [
        "function_call",
        "custom_tool_call",
        "mcp_call",
        "web_search_call",
        "tool_use",
    ] {
        response["output"].as_array_mut().unwrap().truncate(1);
        response["output"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":kind}));
        assert_eq!(
            validate_compaction_response(&response),
            Err(CompactionValidationFailure::ToolCallOutput)
        );
    }
    response["output"].as_array_mut().unwrap().truncate(1);
    response["status"] = json!("incomplete");
    assert_eq!(
        validate_compaction_response(&response),
        Err(CompactionValidationFailure::NotCompleted)
    );
    for kind in [CompactionKind::Legacy, CompactionKind::RemoteV2] {
        let failed = compaction_validation_failure_response(
            &json!({}),
            kind,
            Some(&response),
            CompactionValidationFailure::SummaryTagMissing,
        );
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["output"], json!([]));
        let sse = compaction_payload_sse(kind, &failed);
        assert!(sse.contains("event: response.failed"));
        assert!(!sse.contains("event: response.completed"));
    }
}

fn compaction_prompt_item() -> Value {
    json!({
        "type": "message",
        "role": "user",
        "content": [{
            "type": "input_text",
            "text": format!("{COMPACTION_PROMPT_PREFIX}. Create a handoff summary.\n")
        }]
    })
}

#[test]
fn legacy_completed_without_summary_fails_instead_of_losing_the_retained_tail() {
    let request = json!({"input":[
        user_message("earlier"), assistant_message("anchor"),
        user_message("current task"), compaction_prompt_item()
    ]});
    for content in [
        json!([]),
        json!([{
            "type":"message","role":"assistant",
            "content":[{"type":"output_text","text":" \n "}]
        }]),
    ] {
        let source = format!(
            "event: response.completed\ndata: {}\n\n",
            json!({
                "type":"response.completed",
                "response":{"id":"resp-empty","status":"completed","output":content}
            })
        );
        let result = apply_layered_compaction_to_responses_sse(
            &request,
            true,
            DEFAULT_RETAIN_TOKENS,
            source,
        );
        assert!(!result.triggered);
        assert!(
            result
                .sse_text
                .contains("layered_compaction_summary_missing")
        );
        assert!(!result.sse_text.contains("event: response.completed"));
    }
}

#[test]
fn retained_duplicates_require_consistent_identity_and_complete_content() {
    let mut original = user_message("check this screenshot");
    original["id"] = json!("msg-a");
    original["content"].as_array_mut().unwrap().push(json!({
        "type":"input_image","image_url":"https://example.invalid/a.png"
    }));
    let mut other = original.clone();
    other["id"] = json!("msg-b");
    assert!(!retained_message_matches(&original, &other));
    original.as_object_mut().unwrap().remove("id");
    other.as_object_mut().unwrap().remove("id");
    other["content"][1]["image_url"] = json!("https://example.invalid/b.png");
    original["internal_chat_message_metadata_passthrough"] = json!({"turn_id":"turn-1"});
    other["internal_chat_message_metadata_passthrough"] = json!({"turn_id":"turn-1"});
    assert!(!retained_message_matches(&original, &other));
    assert!(retained_message_matches(&original, &original));
    other = original.clone();
    other["internal_chat_message_metadata_passthrough"]["turn_id"] = json!("turn-2");
    assert!(!retained_message_matches(&original, &other));
}

#[test]
fn quoted_compaction_payload_remains_a_user_message() {
    let encoded = format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        json!({
            "summary":"quoted summary", "retained_tail":[user_message("quoted user")]
        })
    );
    for text in [
        encoded.clone(),
        format!("Analyze this log: {encoded}"),
        format!("```json\n{encoded}\n```"),
    ] {
        let request = json!({"input":[user_message(&text)]});
        assert!(!contains_synthetic_local_compaction(&request));
        assert_eq!(expand_synthetic_local_compaction_request(&request), request);
    }
    assert!(structured_local_compaction_payload(&format!("log: {encoded}")).is_none());
}

#[test]
fn compaction_decoder_accepts_protocol_and_legacy_wrapper_but_not_mixed_content() {
    let retained = user_message("current task");
    let encoded = format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        json!({
            "summary":"earlier summary", "retained_tail":[retained.clone()]
        })
    );
    let wrapped = format!("{LEGACY_COMPACTION_SUMMARY_PREFIX}\n\n{encoded}");
    for item in [
        synthetic_structured_compaction_item(&encoded),
        user_message(&wrapped),
        json!({"role":"user","content":wrapped}),
    ] {
        let request = json!({"input":[item]});
        assert!(contains_synthetic_local_compaction(&request));
        let expanded = expand_synthetic_local_compaction_request(&request);
        assert_eq!(
            expanded["input"].as_array().unwrap().last(),
            Some(&retained)
        );
        assert!(
            !expanded
                .to_string()
                .contains(LOCAL_COMPACTION_V3_STRUCTURED_PREFIX)
        );
    }
    let mut mixed = user_message(&wrapped);
    mixed["content"].as_array_mut().unwrap().push(json!({
        "type":"input_image","image_url":"https://example.invalid/screenshot.png"
    }));
    for item in [mixed, user_message(&format!("Please inspect:\n{wrapped}"))] {
        let request = json!({"input":[item]});
        assert!(!contains_synthetic_local_compaction(&request));
        assert_eq!(expand_synthetic_local_compaction_request(&request), request);
    }
}

#[test]
fn expansion_does_not_remove_another_user_image_with_the_same_caption() {
    let mut first = user_message("check screenshot");
    first["id"] = json!("msg-a");
    first["content"].as_array_mut().unwrap().push(json!({
        "type":"input_image","image_url":"https://example.invalid/a.png"
    }));
    let mut retained = first.clone();
    retained["id"] = json!("msg-b");
    retained["content"][1]["image_url"] = json!("https://example.invalid/b.png");
    let encoded = format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        json!({
            "summary":"earlier summary","retained_tail":[retained]
        })
    );
    let request = json!({"input":[
        user_message("other question"),first.clone(),synthetic_structured_compaction_item(&encoded)
    ]});
    let expanded = expand_synthetic_local_compaction_request(&request);
    assert!(expanded["input"].as_array().unwrap().contains(&first));
    assert!(
        expanded
            .to_string()
            .contains("https://example.invalid/b.png")
    );
}

fn user_message(text: &str) -> Value {
    json!({
        "type": "message",
        "role": "user",
        "content": [{ "type": "input_text", "text": text }]
    })
}

fn assistant_message(text: &str) -> Value {
    json!({
        "type": "message",
        "role": "assistant",
        "content": [{ "type": "output_text", "text": text }]
    })
}

fn assert_short_marker(marker: &str, kind: &str) {
    assert!(
        marker.starts_with(&format!("<truncated:{kind};~")),
        "marker must use the short English angle-bracket format: {marker}"
    );
    assert!(
        marker.ends_with("t>"),
        "marker must end with a token estimate: {marker}"
    );
    assert!(
        !marker.contains("characters") && !marker.contains("Elves"),
        "marker must not carry the old verbose character-count explanation: {marker}"
    );
}

fn short_marker_in(text: &str) -> &str {
    text.lines()
        .find(|line| line.starts_with("<truncated:"))
        .expect("trimmed text must contain a short marker")
}

fn remote_compaction_v2_request() -> Value {
    json!({
        "model": "claude-sonnet-5",
        "stream": true,
        "input": [
            user_message("implement the fix"),
            {
                "type": "compaction_trigger"
            }
        ],
        "tools": [{
            "type": "function",
            "name": "exec_command",
            "parameters": { "type": "object" }
        }],
        "tool_choice": "auto",
        "parallel_tool_calls": true
    })
}

/// 上游返回的压缩摘要 SSE（单条 assistant message，completed）。
fn summary_sse(summary: &str) -> String {
    let response = json!({
        "id": "resp_test",
        "object": "response",
        "created_at": 123,
        "status": "completed",
        "model": "gpt-5.6-sol",
        "output": [{
            "id": "resp_test_msg",
            "type": "message",
            "status": "completed",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": format!("<summary>{summary}</summary>"), "annotations": [] }]
        }],
        "usage": { "input_tokens": 10, "output_tokens": 5, "total_tokens": 15 }
    });
    format!(
        "event: response.completed\ndata: {}\n\ndata: [DONE]\n\n",
        serde_json::to_string(&json!({
            "type": "response.completed",
            "response": response
        }))
        .unwrap()
    )
}

#[test]
fn detects_compaction_request_by_trailing_instruction() {
    let request = json!({
        "input": [user_message("hi"), compaction_prompt_item()]
    });
    assert!(is_compaction_request(Some(&request)));
}

#[test]
fn ignores_normal_request() {
    let request = json!({ "input": [user_message("just a normal question")] });
    assert!(!is_compaction_request(Some(&request)));
}

#[test]
fn detects_remote_compaction_v2_trigger() {
    assert!(is_remote_compaction_v2_request(Some(
        &remote_compaction_v2_request()
    )));
    assert!(!is_remote_compaction_v2_request(Some(&json!({
        "input": [user_message("normal")]
    }))));
}

#[test]
fn effective_prompt_uses_project_default_for_blank_override() {
    assert_eq!(effective_compaction_prompt(""), DEFAULT_COMPACTION_PROMPT);
    assert_eq!(
        effective_compaction_prompt(" \r\n\t"),
        DEFAULT_COMPACTION_PROMPT
    );
    assert_eq!(
        effective_compaction_prompt("  CUSTOM SUMMARY PROMPT  "),
        "CUSTOM SUMMARY PROMPT"
    );
}

#[test]
fn project_default_prompt_preserves_continuation_execution_point() {
    assert!(DEFAULT_COMPACTION_PROMPT.starts_with(
        "You are writing a continuation checkpoint for an agent task that is still in progress."
    ));
    assert!(!DEFAULT_COMPACTION_PROMPT.starts_with('#'));
    assert!(DEFAULT_COMPACTION_PROMPT.contains("the exact point where work stopped"));
    assert!(DEFAULT_COMPACTION_PROMPT.contains("## Execution point"));
    assert!(DEFAULT_COMPACTION_PROMPT.contains("## Do not redo"));
    assert!(DEFAULT_COMPACTION_PROMPT.contains("BLOCKING"));
    assert!(DEFAULT_COMPACTION_PROMPT.contains("DEFAULTED"));
    assert!(DEFAULT_COMPACTION_PROMPT.contains("DEFERRED"));
    assert!(DEFAULT_COMPACTION_PROMPT.contains("## Silent final check (do not output)"));
}

#[test]
fn remote_compaction_v2_bridge_replaces_trigger_and_preserves_claude_tools() {
    let rewritten =
        prepare_remote_compaction_v2_bridge_request(&remote_compaction_v2_request());
    assert_eq!(rewritten["tools"], remote_compaction_v2_request()["tools"]);
    assert_eq!(
        rewritten["tool_choice"],
        remote_compaction_v2_request()["tool_choice"]
    );
    assert_eq!(
        rewritten["parallel_tool_calls"],
        remote_compaction_v2_request()["parallel_tool_calls"]
    );
    let input = rewritten.get("input").and_then(Value::as_array).unwrap();
    assert_eq!(input.len(), 2);
    assert_eq!(input[1]["type"], "message");
    assert_eq!(input[1]["role"], "user");
    assert!(item_text(&input[1]).starts_with(COMPACTION_INSTRUCTION_PREFIX));
}

#[test]
fn remote_compaction_v2_bridge_uses_layered_custom_prompt() {
    let rewritten = prepare_remote_compaction_v2_bridge_request_with_prompt(
        &remote_compaction_v2_request(),
        Some("CUSTOM LAYERED COMPACTION PROMPT"),
    );
    let input = rewritten.get("input").and_then(Value::as_array).unwrap();
    assert_eq!(
        item_text(input.last().unwrap()),
        compaction_instruction("CUSTOM LAYERED COMPACTION PROMPT")
    );
}

#[test]
fn remote_compaction_v2_bridge_uses_project_default_for_blank_override() {
    let rewritten = prepare_remote_compaction_v2_bridge_request_with_prompt(
        &remote_compaction_v2_request(),
        Some(""),
    );
    let input = rewritten.get("input").and_then(Value::as_array).unwrap();
    assert_eq!(item_text(input.last().unwrap()), compaction_instruction(""));
}

#[test]
fn remote_compaction_v2_response_contains_exactly_one_compaction_item() {
    let source = json!({
        "id": "resp_bridge",
        "object": "response",
        "created_at": 123,
        "status": "completed",
        "model": "claude-sonnet-5",
        "output": [
            {
                "id": "msg_bridge",
                "type": "message",
                "role": "assistant",
                "content": [{ "type": "output_text", "text": "<summary>SUMMARY</summary>", "annotations": [] }]
            },
            {
                "type": "function_call",
                "call_id": "call_unexpected",
                "name": "exec_command",
                "arguments": "{}"
            }
        ],
        "usage": { "input_tokens": 100, "output_tokens": 10, "total_tokens": 110 }
    });
    let rewritten =
        rewrite_remote_compaction_v2_response(&remote_compaction_v2_request(), &source)
            .expect("V2 response should be rewritten");
    assert_eq!(rewritten["status"], "failed");
    assert_eq!(rewritten["output"], json!([]));
}

#[test]
fn synthetic_remote_compaction_is_limited_to_decodable_size() {
    let summary = format!("{}界", "x".repeat(MAX_REMOTE_COMPACTION_V2_SYNTHETIC_BYTES));
    let item = synthetic_remote_compaction_item(&summary);
    let restored = synthetic_remote_compaction_history_text(&item)
        .expect("size-limited synthetic compaction should remain decodable");

    assert!(restored.ends_with('x'));
    assert!(!restored.ends_with('界'));
}

#[test]
fn synthetic_remote_compaction_writes_plain_text_and_reads_legacy_base64() {
    let item = synthetic_remote_compaction_item("中文摘要\n带换行与\"引号\"");
    let encrypted_content = item["encrypted_content"].as_str().unwrap();
    // 新写入一律为 v2 明文，不再携带 Base64 膨胀。
    assert!(encrypted_content.starts_with(REMOTE_COMPACTION_V2_SYNTHETIC_PREFIX));
    assert!(encrypted_content.contains("中文摘要\n带换行与\"引号\""));
    let restored = synthetic_remote_compaction_history_text(&item)
        .expect("v2 plain-text compaction should be readable");
    assert!(restored.contains("中文摘要"));
    assert!(restored.contains("带换行与\"引号\""));

    // TODO(0.3.7): 兼容期结束后连同该断言一并删除。
    let legacy = json!({
        "type": "compaction",
        "encrypted_content": format!(
            "{REMOTE_COMPACTION_V2_LEGACY_BASE64_PREFIX}{}",
            URL_SAFE_NO_PAD.encode("LEGACY SUMMARY".as_bytes())
        )
    });
    let restored_legacy = synthetic_remote_compaction_history_text(&legacy)
        .expect("v1 base64 compaction should stay readable");
    assert!(restored_legacy.contains("LEGACY SUMMARY"));
}

#[test]
fn remote_compaction_v2_uses_layered_tail_when_enabled() {
    let request = json!({
        "model": "claude-sonnet-5",
        "input": [
            user_message("USER CONTEXT KEPT NATIVELY"),
            assistant_message("KEEP THIS ASSISTANT CONTEXT"),
            { "type": "compaction_trigger" }
        ]
    });
    let source = json!({
        "id": "resp_bridge",
        "object": "response",
        "created_at": 123,
        "status": "completed",
        "model": "claude-sonnet-5",
        "output": [{
            "id": "msg_bridge",
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": "<summary>SUMMARY</summary>", "annotations": [] }]
        }]
    });
    let rewritten = rewrite_remote_compaction_v2_response_with_layered_compaction(
        &request,
        &source,
        true,
        MIN_RETAIN_TOKENS,
    )
    .expect("V2 layered response should be rewritten");
    assert!(rewritten.layered.triggered);
    // 最近一轮 = 最后一条 user → 结尾：此例为 [user, assistant]。
    assert_eq!(rewritten.layered.retained_items, 2);
    let payload = synthetic_local_compaction_payload(&rewritten.response["output"][0]).unwrap();
    assert_eq!(payload.summary, "SUMMARY");
    assert_eq!(
        payload.retained_tail,
        vec![
            user_message("USER CONTEXT KEPT NATIVELY"),
            assistant_message("KEEP THIS ASSISTANT CONTEXT")
        ]
    );

    let plain = rewrite_remote_compaction_v2_response_with_layered_compaction(
        &request,
        &source,
        false,
        MIN_RETAIN_TOKENS,
    )
    .expect("V2 plain response should be rewritten");
    assert!(!plain.layered.triggered);
    let restored_plain =
        synthetic_remote_compaction_history_text(&plain.response["output"][0]).unwrap();
    assert!(restored_plain.contains("SUMMARY"));
    assert!(!restored_plain.contains("USER CONTEXT KEPT NATIVELY"));
    assert!(!restored_plain.contains("KEEP THIS ASSISTANT CONTEXT"));
}

#[test]
fn remote_compaction_v2_sse_emits_only_one_done_output_item() {
    let rewritten = rewrite_remote_compaction_v2_responses_sse(
        &remote_compaction_v2_request(),
        summary_sse("SUMMARY"),
    )
    .expect("V2 SSE should be rewritten");
    let done_items = rewritten
        .split("\n\n")
        .filter(|event| event.starts_with("event: response.output_item.done"))
        .collect::<Vec<_>>();
    assert_eq!(done_items.len(), 1);
    assert!(done_items[0].contains("\"type\":\"compaction\""));
    assert!(!rewritten.contains("\"type\":\"message\",\"status\":\"completed\""));
    let terminal = crate::protocol_proxy::extract_terminal_response_object(&rewritten)
        .expect("rewritten SSE has terminal response");
    assert_eq!(
        terminal
            .get("output")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(1)
    );
    assert_eq!(terminal["output"][0]["type"], "compaction");
}

#[test]
fn remote_compaction_v2_without_summary_fails_closed() {
    let source = json!({
        "id": "resp_bridge",
        "object": "response",
        "created_at": 123,
        "status": "completed",
        "model": "claude-sonnet-5",
        "output": [{
            "type": "function_call",
            "call_id": "call_only",
            "name": "exec_command",
            "arguments": "{}"
        }],
        "usage": { "input_tokens": 100, "output_tokens": 10, "total_tokens": 110 }
    });
    let rewritten =
        rewrite_remote_compaction_v2_response(&remote_compaction_v2_request(), &source)
            .expect("V2 completed response must never fall back to ordinary outputs");
    assert_eq!(rewritten["status"], "failed");
    assert_eq!(rewritten["output"], json!([]));
    assert_eq!(
        rewritten["error"]["code"],
        "remote_compaction_summary_missing"
    );
}

#[test]
fn remote_compaction_v2_sse_without_summary_emits_failed_terminal_event() {
    let response = json!({
        "id": "resp_bridge",
        "object": "response",
        "created_at": 123,
        "status": "completed",
        "model": "claude-sonnet-5",
        "output": [{
            "type": "function_call",
            "call_id": "call_only",
            "name": "exec_command",
            "arguments": "{}"
        }],
        "usage": { "input_tokens": 100, "output_tokens": 10, "total_tokens": 110 }
    });
    let source = format!(
        "event: response.completed\ndata: {}\n\ndata: [DONE]\n\n",
        serde_json::to_string(&json!({
            "type": "response.completed",
            "response": response
        }))
        .unwrap()
    );
    let rewritten =
        rewrite_remote_compaction_v2_responses_sse(&remote_compaction_v2_request(), source)
            .expect("V2 SSE must fail closed");
    assert!(rewritten.contains("event: response.failed"));
    assert!(rewritten.contains("remote_compaction_summary_missing"));
    assert!(!rewritten.contains("event: response.output_item.done"));
    assert!(!rewritten.contains("event: response.completed"));
}

#[test]
fn remote_compaction_v2_incomplete_response_fails_closed() {
    let source = json!({
        "id": "resp_bridge",
        "object": "response",
        "created_at": 123,
        "status": "incomplete",
        "model": "claude-sonnet-5",
        "output": [{
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": "PARTIAL SUMMARY" }]
        }],
        "incomplete_details": { "reason": "max_output_tokens" }
    });
    let rewritten =
        rewrite_remote_compaction_v2_response(&remote_compaction_v2_request(), &source)
            .expect("V2 incomplete response must fail closed");
    assert_eq!(rewritten["status"], "failed");
    assert_eq!(rewritten["output"], json!([]));
    assert_eq!(
        rewritten["error"]["code"],
        "remote_compaction_upstream_incomplete"
    );
    assert!(rewritten.get("incomplete_details").is_none());
}

#[test]
fn remote_compaction_v2_sse_without_terminal_event_fails_closed() {
    let source = "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_bridge\",\"status\":\"in_progress\"}}\n\n".to_string();
    let rewritten =
        rewrite_remote_compaction_v2_responses_sse(&remote_compaction_v2_request(), source)
            .expect("V2 SSE without terminal response must fail closed");
    assert!(rewritten.contains("event: response.failed"));
    assert!(rewritten.contains("remote_compaction_terminal_response_missing"));
    assert!(!rewritten.contains("event: response.output_item.done"));
}

#[test]
fn remote_compaction_v2_malformed_sse_event_fails_even_if_completed_follows() {
    let source = format!(
        "event: response.output_text.delta\ndata: {{malformed-json}}\n\n{}",
        summary_sse("SUMMARY MUST NOT BE USED")
    );
    let rewritten =
        rewrite_remote_compaction_v2_responses_sse(&remote_compaction_v2_request(), source)
            .expect("malformed V2 SSE must fail closed");
    assert!(rewritten.contains("event: response.failed"));
    assert!(rewritten.contains("remote_compaction_sse_parse_failed"));
    assert!(!rewritten.contains("event: response.output_item.done"));
    assert!(!rewritten.contains("SUMMARY MUST NOT BE USED"));
}

#[test]
fn remote_compaction_v2_multiple_terminal_events_fail_closed() {
    let failed = serde_json::to_string(&json!({
        "type": "response.failed",
        "response": {
            "id": "resp_duplicate_terminal",
            "status": "failed",
            "output": [],
            "error": { "message": "first terminal failed" }
        }
    }))
    .unwrap();
    let source = format!(
        "event: response.failed\ndata: {failed}\n\n{}",
        summary_sse("LATE SUMMARY MUST NOT BE USED")
    );
    let rewritten =
        rewrite_remote_compaction_v2_responses_sse(&remote_compaction_v2_request(), source)
            .expect("multiple V2 terminal events must fail closed");
    assert!(rewritten.contains("event: response.failed"));
    assert!(rewritten.contains("remote_compaction_multiple_terminal_responses"));
    assert!(!rewritten.contains("event: response.completed"));
    assert!(!rewritten.contains("LATE SUMMARY MUST NOT BE USED"));
}

#[test]
fn remote_compaction_v2_terminal_event_status_mismatch_fails_closed() {
    let source = serde_json::to_string(&json!({
        "type": "response.failed",
        "response": {
            "id": "resp_mismatched_terminal",
            "status": "completed",
            "output": [{
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "output_text",
                    "text": "MISMATCHED SUMMARY MUST NOT BE USED"
                }]
            }]
        }
    }))
    .unwrap();
    let rewritten = rewrite_remote_compaction_v2_responses_sse(
        &remote_compaction_v2_request(),
        format!("event: response.failed\ndata: {source}\n\n"),
    )
    .expect("mismatched V2 terminal must fail closed");
    assert!(rewritten.contains("event: response.failed"));
    assert!(rewritten.contains("remote_compaction_terminal_response_invalid"));
    assert!(!rewritten.contains("event: response.completed"));
    assert!(!rewritten.contains("MISMATCHED SUMMARY MUST NOT BE USED"));
}

#[test]
fn remote_compaction_v2_error_event_fails_even_if_completed_follows() {
    let source = format!(
        "event: error\ndata: {{\"type\":\"error\",\"error\":{{\"message\":\"upstream failed\"}}}}\n\n{}",
        summary_sse("SUMMARY AFTER ERROR MUST NOT BE USED")
    );
    let rewritten =
        rewrite_remote_compaction_v2_responses_sse(&remote_compaction_v2_request(), source)
            .expect("V2 error event must fail closed");
    assert!(rewritten.contains("event: response.failed"));
    assert!(rewritten.contains("remote_compaction_upstream_failed"));
    assert!(!rewritten.contains("event: response.completed"));
    assert!(!rewritten.contains("SUMMARY AFTER ERROR MUST NOT BE USED"));
}

#[test]
fn remote_compaction_v2_accepts_crlf_sse_event_boundaries() {
    let source = summary_sse("CRLF SUMMARY").replace('\n', "\r\n");
    let rewritten =
        rewrite_remote_compaction_v2_responses_sse(&remote_compaction_v2_request(), source)
            .expect("valid CRLF V2 SSE should be rewritten");
    assert!(rewritten.contains("event: response.completed"));
    assert!(rewritten.contains("\"type\":\"compaction\""));
    assert!(!rewritten.contains("remote_compaction_sse_parse_failed"));
}

#[test]
fn remote_compaction_v2_tail_keeps_latest_item_after_non_trailing_trigger() {
    let request = json!({
        "model": "claude-sonnet-5",
        "input": [
            user_message("earlier context"),
            { "type": "compaction_trigger" },
            assistant_message("latest context after trigger")
        ]
    });
    let source = json!({
        "id": "resp_non_trailing_trigger",
        "status": "completed",
        "output": [{
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": "<summary>SUMMARY</summary>" }]
        }]
    });
    let rewritten = rewrite_remote_compaction_v2_response_with_layered_compaction(
        &request,
        &source,
        true,
        DEFAULT_RETAIN_TOKENS,
    )
    .expect("V2 request should be rewritten");
    let payload = synthetic_local_compaction_payload(&rewritten.response["output"][0]).unwrap();
    assert_eq!(
        payload.retained_tail,
        vec![
            user_message("earlier context"),
            assistant_message("latest context after trigger")
        ]
    );
}

#[test]
fn custom_prompt_replaces_last_input_item_text() {
    let request = json!({
        "input": [user_message("hi"), compaction_prompt_item()]
    });
    let rewritten = apply_custom_compaction_prompt(&request, "自定义压缩提示词");
    let input = rewritten.get("input").and_then(Value::as_array).unwrap();
    assert_eq!(input.len(), 2, "不应增减 item 数量");
    assert_eq!(item_text(&input[1]), "自定义压缩提示词");
    assert_eq!(input[1]["role"], "user");
    // 未受影响的其他 item 保持不变。
    assert_eq!(item_text(&input[0]), "hi");
}

#[test]
fn legacy_layered_request_uses_effective_prompt_and_preserves_tools() {
    let request = json!({
        "model": "gpt-5.6",
        "input": [user_message("hi"), compaction_prompt_item()],
        "tools": [{ "type": "function", "name": "exec_command" }],
        "tool_choice": "auto",
        "parallel_tool_calls": true
    });
    let rewritten = prepare_legacy_layered_compaction_request(&request, "");
    let input = rewritten.get("input").and_then(Value::as_array).unwrap();

    assert_eq!(item_text(input.last().unwrap()), compaction_instruction(""));
    for field in ["tools", "tool_choice", "parallel_tool_calls"] {
        assert_eq!(rewritten[field], request[field], "{field}");
    }
    assert_eq!(
        item_text(&request["input"][1]),
        item_text(&compaction_prompt_item())
    );
}

#[test]
fn legacy_prompt_only_keeps_recent_original_items_in_summary_request() {
    let request = json!({
        "input": [
            user_message("earlier request"),
            assistant_message("recent answer"),
            user_message("recent request"),
            compaction_prompt_item()
        ]
    });
    let rewritten = prepare_legacy_layered_compaction_request_with_options(
        &request,
        "CUSTOM PROMPT",
        false,
    );
    let input = rewritten["input"].as_array().unwrap();
    assert_eq!(&input[..3], &request["input"].as_array().unwrap()[..3]);
    assert_eq!(
        item_text(input.last().unwrap()),
        compaction_instruction("CUSTOM PROMPT")
    );
}

#[test]
fn bridged_remote_prompt_only_keeps_recent_original_items() {
    let request = json!({
        "input": [
            user_message("earlier request"),
            assistant_message("recent answer"),
            user_message("recent request"),
            { "type": "compaction_trigger" }
        ]
    });
    let rewritten = prepare_remote_compaction_v2_bridge_request_with_options(
        &request,
        Some("CUSTOM PROMPT"),
        false,
    );
    let input = rewritten["input"].as_array().unwrap();
    assert_eq!(&input[..3], &request["input"].as_array().unwrap()[..3]);
    assert_eq!(
        item_text(input.last().unwrap()),
        compaction_instruction("CUSTOM PROMPT")
    );
}

#[test]
fn prompt_only_compaction_expands_previous_structured_history_once() {
    let retained_user = user_message("previous recent request");
    let retained_answer = assistant_message("previous recent answer");
    let encoded = format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        json!({
            "summary": "previous summary",
            "retained_tail": [retained_user.clone(), retained_answer.clone()]
        })
    );
    let request = json!({
        "model": "gpt-5.6",
        "input": [
            user_message("older request"),
            retained_user.clone(),
            synthetic_structured_compaction_item(&encoded),
            compaction_prompt_item()
        ]
    });
    let prepared =
        prepare_legacy_layered_compaction_request_with_options(&request, "NEW PROMPT", false);
    assert_eq!(
        &prepared["input"].as_array().unwrap()[..3],
        &request["input"].as_array().unwrap()[..3]
    );
    let prepared = expand_synthetic_local_compaction_request_for_upstream(&prepared);
    let input = prepared["input"].as_array().unwrap();

    assert_eq!(
        input.iter().filter(|item| *item == &retained_user).count(),
        1
    );
    assert!(input.contains(&retained_answer));
    assert!(prepared.to_string().contains("previous summary"));
    assert!(
        !prepared
            .to_string()
            .contains(LOCAL_COMPACTION_V3_STRUCTURED_PREFIX)
    );
    assert_eq!(
        item_text(input.last().unwrap()),
        compaction_instruction("NEW PROMPT")
    );
}

#[test]
fn empty_custom_prompt_keeps_default_codex_prompt() {
    let request = json!({
        "input": [user_message("hi"), compaction_prompt_item()]
    });
    let rewritten = apply_custom_compaction_prompt(&request, "   ");
    assert_eq!(
        rewritten, request,
        "空自定义提示词应原样返回（继续用 codex 默认提示词）"
    );
}

#[test]
fn custom_prompt_ignored_for_non_compaction_request() {
    let request = json!({ "input": [user_message("just a normal question")] });
    let rewritten = apply_custom_compaction_prompt(&request, "自定义提示词");
    assert_eq!(rewritten, request, "非压缩请求不应被改写");
}

#[test]
fn disabled_returns_unchanged() {
    let request = json!({
        "input": [user_message("hi"), assistant_message("ok"), compaction_prompt_item()]
    });
    let sse = summary_sse("SUMMARY");
    let result = apply_layered_compaction_to_responses_sse(
        &request,
        false,
        DEFAULT_RETAIN_TOKENS,
        sse.clone(),
    );
    assert!(!result.triggered);
    assert_eq!(result.sse_text, sse);
}

fn function_call_item(call_id: &str, name: &str) -> Value {
    json!({
        "type": "function_call",
        "call_id": call_id,
        "name": name,
        "arguments": "{}"
    })
}

fn function_call_output_item(call_id: &str, output: &str) -> Value {
    json!({
        "type": "function_call_output",
        "call_id": call_id,
        "output": output
    })
}

fn legacy_tool_call_item(call_id: &str, name: &str, input: Value) -> Value {
    json!({
        "type": "tool_call",
        "tool_use": {
            "id": call_id,
            "name": name,
            "input": input
        }
    })
}

fn legacy_tool_result_item(call_id: &str, content: Value) -> Value {
    json!({
        "type": "tool_result",
        "content": {
            "tool_use_id": call_id,
            "content": content
        }
    })
}

#[test]
fn legacy_summary_request_excludes_anchor_and_raw_tail() {
    let request = json!({
        "model": "gpt-5.6",
        "input": [
            user_message("更早历史"),
            assistant_message("推荐方案：执行方案 1"),
            user_message("按推荐处理"),
            function_call_item("call_1", "shell_command"),
            function_call_output_item("call_1", "ok"),
            compaction_prompt_item()
        ],
        "tools": [{ "type": "function", "name": "shell_command" }]
    });
    let prepared = prepare_legacy_layered_compaction_request(&request, "");
    let input = prepared["input"].as_array().unwrap();

    assert_eq!(input.len(), 2);
    assert_eq!(item_text(&input[0]), "更早历史");
    assert_eq!(item_text(&input[1]), compaction_instruction(""));
    assert!(!prepared.to_string().contains("推荐方案：执行方案 1"));
    assert!(!prepared.to_string().contains("按推荐处理"));
    assert!(!prepared.to_string().contains("call_1"));
    assert_eq!(prepared["tools"], request["tools"]);
}

#[test]
fn structured_payload_preserves_anchor_user_and_tool_items_exactly() {
    let anchor = assistant_message("推荐方案：执行方案 1");
    let mut user = user_message("按推荐处理");
    user["id"] = json!("msg-user");
    user["content"] = json!([
        { "type": "input_text", "text": "按推荐处理" },
        { "type": "input_image", "image_url": "data:image/png;base64,AAAA" }
    ]);
    let call = function_call_item("call_1", "shell_command");
    let output = function_call_output_item("call_1", "probe ready");
    let request = json!({
        "input": [
            user_message("更早历史"),
            anchor.clone(),
            user.clone(),
            call.clone(),
            output.clone(),
            compaction_prompt_item()
        ]
    });
    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        DEFAULT_RETAIN_TOKENS,
        summary_sse("较早历史摘要"),
    );
    assert!(result.triggered);
    assert_eq!(result.retained_items, 4);
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("structured legacy response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    assert_eq!(payload.summary, "较早历史摘要");
    assert_eq!(
        payload.retained_tail,
        vec![anchor, user, call, output],
        "roles, content blocks and call ids must remain byte-for-byte JSON equivalent"
    );
}

#[test]
fn structured_payload_retains_reasoning_with_the_assistant_tail() {
    let reasoning = json!({
        "type": "reasoning",
        "id": "rs_1",
        "summary": [{ "type": "summary_text", "text": "保留思考" }],
        "encrypted_content": "sig_1"
    });
    let commentary = assistant_message("正在整理结果");
    let anchor = assistant_message("上一轮回答");
    let user = user_message("继续处理");
    let request = json!({
        "input": [
            user_message("更早历史"),
            reasoning.clone(),
            commentary.clone(),
            anchor.clone(),
            user.clone(),
            compaction_prompt_item()
        ]
    });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        DEFAULT_RETAIN_TOKENS,
        summary_sse("较早历史摘要"),
    );
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("structured response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    assert!(payload.retained_tail.contains(&reasoning));
    assert_eq!(
        payload.retained_tail,
        vec![reasoning, commentary, anchor, user],
        "reasoning before the retained assistant answer must not be cut off"
    );
}

#[test]
fn expansion_removes_codex_user_duplicate_and_restores_original_order() {
    let anchor = assistant_message("推荐方案：执行方案 1");
    let user = json!({
        "type": "message",
        "id": "msg-user",
        "role": "user",
        "content": [{ "type": "input_text", "text": "按推荐处理" }],
        "internal_chat_message_metadata_passthrough": { "turn_id": "turn-1" }
    });
    let call = function_call_item("call_1", "shell_command");
    let output = function_call_output_item("call_1", "probe ready");
    let payload = StructuredLocalCompactionPayload {
        summary: "较早历史摘要".to_string(),
        retained_tail: vec![anchor.clone(), user.clone(), call.clone(), output.clone()],
    };
    let item = synthetic_structured_compaction_item(&format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        serde_json::to_string(&payload).unwrap()
    ));
    let request = json!({
        "input": [
            user_message("更早保留的 user"),
            user.clone(),
            item
        ]
    });
    let expanded = expand_synthetic_local_compaction_request(&request);
    let input = expanded["input"].as_array().unwrap();

    assert_eq!(input.len(), 6);
    assert_eq!(item_text(&input[0]), "更早保留的 user");
    assert_eq!(input[1]["role"], "assistant");
    assert!(item_text(&input[1]).contains("较早历史摘要"));
    assert_eq!(&input[2..], &[anchor, user, call, output]);
    assert_eq!(
        input
            .iter()
            .filter(|item| item.get("id").and_then(Value::as_str) == Some("msg-user"))
            .count(),
        1
    );
}

#[test]
fn upstream_context_expansion_prunes_old_non_gpt_users_and_images() {
    let mut old_image = user_message("旧截图");
    old_image["content"].as_array_mut().unwrap().push(json!({
        "type": "input_image",
        "image_url": "data:image/png;base64,OLD_IMAGE_BYTES"
    }));
    let canonical_context = json!({
        "type": "message",
        "role": "user",
        "content": [{ "type": "input_text", "text": "canonical developer context" }],
        "internal_chat_message_metadata_passthrough": {
            "content_item_kinds": [
                "generic.developer_instructions",
                "environments.environment_context"
            ]
        }
    });
    let request = json!({
        "model": "claude-sonnet-5",
        "input": [
            user_message("旧问题 1"),
            old_image,
            canonical_context.clone(),
            synthetic_remote_compaction_item("压缩后的完整交接摘要"),
            user_message("压缩后的新问题")
        ]
    });

    let expanded = expand_synthetic_local_compaction_request_as_context_for_upstream(&request);
    let input = expanded["input"].as_array().unwrap();
    let serialized = expanded.to_string();

    assert_eq!(input.len(), 3);
    assert_eq!(input[0], canonical_context);
    assert_eq!(input[1]["role"], "user");
    assert!(item_text(&input[1]).contains("压缩后的完整交接摘要"));
    assert_eq!(item_text(&input[2]), "压缩后的新问题");
    assert!(!serialized.contains("旧问题 1"));
    assert!(!serialized.contains("OLD_IMAGE_BYTES"));
    assert!(!serialized.contains("旧截图"));
}

#[test]
fn upstream_assistant_expansion_keeps_only_a_text_user_anchor() {
    let mut old_image = user_message("旧截图");
    old_image["content"].as_array_mut().unwrap().push(json!({
        "type": "input_image",
        "image_url": "data:image/png;base64,OLD_IMAGE_BYTES"
    }));
    let request = json!({
        "model": "deepseek-v4.1-flash",
        "input": [
            old_image,
            user_message("最后一个纯文本 user 锚点"),
            synthetic_remote_compaction_item("较早历史摘要"),
            user_message("新问题")
        ]
    });

    let expanded = expand_synthetic_local_compaction_request_for_upstream(&request);
    let input = expanded["input"].as_array().unwrap();

    assert_eq!(input.len(), 3);
    assert_eq!(item_text(&input[0]), "最后一个纯文本 user 锚点");
    assert_eq!(input[1]["role"], "assistant");
    assert!(item_text(&input[1]).contains("较早历史摘要"));
    assert_eq!(item_text(&input[2]), "新问题");
    assert!(!expanded.to_string().contains("OLD_IMAGE_BYTES"));
}

#[test]
fn upstream_compaction_expansion_uses_the_same_history_as_normal_requests() {
    let mut old_image = user_message("压缩前截图");
    old_image["content"].as_array_mut().unwrap().push(json!({
        "type": "input_image",
        "image_url": "data:image/png;base64,CACHE_PREFIX_IMAGE"
    }));
    let request = json!({
        "model": "claude-sonnet-5",
        "input": [
            old_image,
            synthetic_remote_compaction_item("上一轮压缩摘要"),
            user_message("本轮需要压缩的内容"),
            compaction_prompt_item()
        ]
    });
    assert!(is_any_compaction_request(&request));
    let prepared = prepare_compaction_attempt_request(
        &request,
        CompactionKind::Legacy,
        CompactionRoute::CacheReuse,
        &CompactionOptions {
            user_prompt: String::new(),
            retain_recent_round: false,
            retain_tokens: DEFAULT_RETAIN_TOKENS,
        },
        CompactionAttempt::First,
    );
    assert!(!is_any_compaction_request(&prepared));
    let expanded = expand_synthetic_local_compaction_request_for_upstream(&prepared);
    let serialized = expanded.to_string();

    assert!(!serialized.contains("CACHE_PREFIX_IMAGE"));
    assert!(!serialized.contains("压缩前截图"));
    assert!(serialized.contains("本轮需要压缩的内容"));
    assert!(
        item_text(expanded["input"].as_array().unwrap().last().unwrap())
            .starts_with(COMPACTION_INSTRUCTION_PREFIX)
    );
    let mut normal = request.clone();
    normal["input"].as_array_mut().unwrap().pop();
    let normal = expand_synthetic_local_compaction_request_for_upstream(&normal);
    let expanded_input = expanded["input"].as_array().unwrap();
    assert_eq!(
        &expanded_input[..expanded_input.len() - 1],
        normal["input"].as_array().unwrap()
    );
    let raw = expand_synthetic_local_compaction_request_for_upstream(&request);
    assert!(!raw.to_string().contains("CACHE_PREFIX_IMAGE"));
}

#[test]
fn upstream_expansion_projects_legacy_and_tagged_context_per_text_block() {
    for kinds in [
        Value::Null,
        json!(["agents_md.instructions", "user.image", "user.text"]),
        json!("agents_md.instructions"),
        json!(["agents_md.instructions", "user.image"]),
    ] {
        let rule = "# AGENTS.md instructions for E:\\project\nPROJECT_RULE";
        let context = json!({
            "type": "message",
            "role": "user",
            "content": [
                {"type": "input_text", "text": rule},
                {"type": "input_image", "image_url": "data:image/png;base64,OLD_IMAGE"},
                {"type": "input_text", "text": "OLD_QUESTION"}
            ],
            "internal_chat_message_metadata_passthrough": {"content_item_kinds": kinds}
        });
        let request = json!({
            "model": "claude-test",
            "input": [
                context,
                user_message("<environment_context><cwd>E:\\project</cwd></environment_context>"),
                user_message("<INSTRUCTIONS>GLOBAL_RULE</INSTRUCTIONS>"),
                synthetic_remote_compaction_item("summary"),
                user_message("new question")
            ]
        });
        let expanded =
            expand_synthetic_local_compaction_request_as_context_for_upstream(&request);
        let serialized = expanded.to_string();
        assert!(serialized.contains("PROJECT_RULE"), "{kinds}");
        assert!(serialized.contains("GLOBAL_RULE"), "{kinds}");
        assert!(serialized.contains("environment_context"), "{kinds}");
        assert!(!serialized.contains("OLD_IMAGE"), "{kinds}");
        if !kinds.is_string() {
            assert!(!serialized.contains("OLD_QUESTION"), "{kinds}");
        }
    }
}

#[test]
fn upstream_assistant_anchor_rejects_files_unknown_parts_and_unbounded_text() {
    for content in [
        json!([{"type": "input_file", "file_url": "https://example.invalid/old.pdf"}]),
        json!([{"type": "future_multimodal", "text": "NOT_TEXT_ONLY"}]),
        json!([{"type": "input_text", "text": "x".repeat(MAX_COMPACTION_USER_ANCHOR_BYTES)}]),
        json!([{"type": "input_text", "text": "caption", "file_data": "FILE_BYTES"}]),
        json!([{"type": "input_text", "text": format!("{LEGACY_COMPACTION_SUMMARY_PREFIX}\nold summary")}]),
    ] {
        let request = json!({
            "model": "glm-test",
            "input": [
                {"type": "message", "role": "user", "content": content},
                synthetic_remote_compaction_item("fresh handoff"),
                user_message("new question")
            ]
        });
        let expanded = expand_synthetic_local_compaction_request_for_upstream(&request);
        let input = expanded["input"].as_array().unwrap();
        assert_eq!(input.len(), 2);
        assert_eq!(input[0]["role"], "user");
        assert!(item_text(&input[0]).contains("fresh handoff"));
    }
}

#[test]
fn upstream_expansion_preserves_declarations_inside_older_structured_compaction() {
    let declaration = json!({
        "type": "additional_tools",
        "tools": [{"type": "function", "name": "read_file", "parameters": {}}]
    });
    let encoded = format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        json!({"summary": "older summary", "retained_tail": [
            declaration.clone(),
            user_message("# AGENTS.md instructions for E:\\project\nPROJECT_RULE"),
            user_message("OLD_QUESTION")
        ]})
    );
    let request = json!({
        "model": "claude-test",
        "input": [
            synthetic_structured_compaction_item(&encoded),
            synthetic_remote_compaction_item("new summary"),
            user_message("current task")
        ]
    });
    let expanded = expand_synthetic_local_compaction_request_as_context_for_upstream(&request);
    assert_eq!(expanded["input"][0], declaration);
    assert!(expanded.to_string().contains("PROJECT_RULE"));
    assert!(!expanded.to_string().contains("OLD_QUESTION"));
    assert!(!expanded.to_string().contains("older summary"));
}

#[test]
fn repeated_compaction_does_not_retain_files_from_before_the_previous_checkpoint() {
    let request = json!({
        "model": "claude-test",
        "input": [
            {"type": "message", "role": "user", "content": [
                {"type": "input_file", "file_url": "https://example.invalid/old.pdf"}
            ]},
            synthetic_remote_compaction_item("previous summary"),
            compaction_prompt_item()
        ]
    });
    assert!(matches!(
        build_structured_local_compaction(&request, "new summary", DEFAULT_RETAIN_TOKENS),
        Ok(None)
    ));
}

#[test]
fn upstream_expansion_does_not_prune_gpt_native_history() {
    let mut old_image = user_message("GPT 历史截图");
    old_image["content"].as_array_mut().unwrap().push(json!({
        "type": "input_image",
        "image_url": "data:image/png;base64,GPT_IMAGE"
    }));
    let request = json!({
        "model": "gpt-5.6-sol",
        "input": [
            old_image,
            synthetic_remote_compaction_item("原生模型摘要"),
            user_message("新问题")
        ]
    });

    let expanded = expand_synthetic_local_compaction_request_for_upstream(&request);

    assert!(expanded.to_string().contains("GPT_IMAGE"));
    assert!(expanded.to_string().contains("GPT 历史截图"));
}

#[test]
fn upstream_v3_expansion_restores_retained_tail_once_after_pruning() {
    let retained = json!({
        "type": "message",
        "id": "retained-user",
        "role": "user",
        "content": [{ "type": "input_text", "text": "保留的当前任务" }],
        "internal_chat_message_metadata_passthrough": {
            "content_item_kinds": ["multi_agent.mode_instructions"]
        }
    });
    let payload = StructuredLocalCompactionPayload {
        summary: "较早历史摘要".to_string(),
        retained_tail: vec![retained.clone()],
    };
    let item = synthetic_structured_compaction_item(&format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        serde_json::to_string(&payload).unwrap()
    ));
    let request = json!({
        "model": "claude-opus-5",
        "input": [
            user_message("应被删除的旧历史"),
            retained,
            item,
            user_message("压缩后的新输入")
        ]
    });

    let expanded = expand_synthetic_local_compaction_request_as_context_for_upstream(&request);
    let input = expanded["input"].as_array().unwrap();

    assert!(!expanded.to_string().contains("应被删除的旧历史"));
    assert_eq!(
        input
            .iter()
            .filter(|item| { item.get("id").and_then(Value::as_str) == Some("retained-user") })
            .count(),
        1
    );
    assert_eq!(item_text(input.last().unwrap()), "压缩后的新输入");
}

#[test]
fn oversized_text_tool_output_is_trimmed_without_breaking_pair() {
    let huge_output = format!("BEGIN\n{}\nEND", "界".repeat(30_000));
    let call = function_call_item("call_1", "shell_command");
    let request = json!({
        "input": [
            assistant_message("推荐方案"),
            user_message("按推荐处理"),
            call.clone(),
            function_call_output_item("call_1", &huge_output),
            compaction_prompt_item()
        ]
    });
    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    assert!(!result.sse_text.contains("response.failed"));
    assert!(
        !result
            .sse_text
            .contains("local_compaction_retained_tail_too_large")
    );
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    assert_eq!(payload.summary, "SUMMARY");
    assert_eq!(payload.retained_tail.len(), 4);
    assert_eq!(payload.retained_tail[2], call);
    assert_eq!(payload.retained_tail[3]["type"], "function_call_output");
    assert_eq!(payload.retained_tail[3]["call_id"], "call_1");
    let trimmed = payload.retained_tail[3]["output"]
        .as_str()
        .expect("text output remains text");
    assert!(trimmed.starts_with("BEGIN"));
    assert!(trimmed.ends_with("END"));
    let marker = trimmed
        .lines()
        .find(|line| line.starts_with("<truncated:"))
        .expect("trimmed tool output must carry a short marker");
    assert_short_marker(marker, "tool");
    assert!(
        trimmed.chars().count() < huge_output.chars().count(),
        "tool output details must actually be reduced"
    );
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            <= u64::from(MIN_RETAIN_TOKENS)
    );
}

#[test]
fn image_tool_output_from_failed_session_is_replaced_with_text_marker() {
    let image_url = format!("data:image/png;base64,{}", "A".repeat(136_760));
    let call = json!({
        "type": "function_call",
        "id": "fc_view_image",
        "call_id": "call_view_image",
        "name": "view_image",
        "arguments": "{\"path\":\"temp/picker-dark.png\"}",
        "internal_chat_message_metadata_passthrough": { "turn_id": "turn-session" }
    });
    let output = json!({
        "type": "function_call_output",
        "id": "fco_view_image",
        "call_id": "call_view_image",
        "output": [{
            "type": "input_image",
            "image_url": image_url,
            "detail": "high"
        }],
        "internal_chat_message_metadata_passthrough": { "turn_id": "turn-session" }
    });
    let request = json!({
        "input": [
            assistant_message("亲自验收视觉效果"),
            user_message("继续"),
            call.clone(),
            output,
            assistant_message("视觉验收通过"),
            compaction_prompt_item()
        ]
    });

    assert!(
        estimate_json_value_tokens(&Value::Array(
            request["input"].as_array().unwrap()[..5].to_vec()
        )) > u64::from(MIN_RETAIN_TOKENS),
        "fixture must reproduce an oversized retained tail"
    );

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    assert!(!result.sse_text.contains("response.failed"));
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    assert_eq!(payload.retained_tail.len(), 5);
    assert_eq!(payload.retained_tail[2], call);
    let trimmed_output = &payload.retained_tail[3];
    assert_eq!(trimmed_output["type"], "function_call_output");
    assert_eq!(trimmed_output["id"], "fco_view_image");
    assert_eq!(trimmed_output["call_id"], "call_view_image");
    assert_eq!(
        trimmed_output["internal_chat_message_metadata_passthrough"]["turn_id"],
        "turn-session"
    );
    let marker = trimmed_output["output"]
        .as_str()
        .expect("structured image output becomes a valid text result");
    assert_short_marker(marker, "media");
    assert!(
        !serde_json::to_string(&payload)
            .unwrap()
            .contains("data:image/png;base64")
    );
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            <= u64::from(MIN_RETAIN_TOKENS)
    );
}

#[test]
fn oversized_tool_arguments_are_preserved_even_when_tail_exceeds_target() {
    let arguments = serde_json::to_string(&json!({
        "patch": format!("BEGIN_PATCH{}END_PATCH", "x".repeat(100_000))
    }))
    .unwrap();
    let call = json!({
        "type": "function_call",
        "id": "fc_patch",
        "call_id": "call_patch",
        "name": "apply_patch",
        "arguments": arguments
    });
    let output = function_call_output_item("call_patch", "Done!");
    let request = json!({
        "input": [
            assistant_message("开始修改"),
            user_message("继续"),
            call.clone(),
            output.clone(),
            compaction_prompt_item()
        ]
    });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    assert!(!result.sse_text.contains("response.failed"));
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    assert_eq!(
        payload.retained_tail[2], call,
        "function call arguments must remain exactly as supplied"
    );
    assert_eq!(payload.retained_tail[3], output);
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            > u64::from(MIN_RETAIN_TOKENS),
        "an oversized immutable argument may leave the soft target exceeded"
    );
}

#[test]
fn oversized_legacy_tool_result_preserves_nested_tool_use_id() {
    let call = legacy_tool_call_item("call_legacy", "lookup", json!({ "query": "weather" }));
    let output = legacy_tool_result_item(
        "call_legacy",
        json!(format!("BEGIN\n{}\nEND", "界".repeat(30_000))),
    );
    let request = json!({
        "input": [
            assistant_message("开始查询"),
            user_message("继续"),
            call.clone(),
            output,
            compaction_prompt_item()
        ]
    });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    assert_eq!(payload.retained_tail[2], call);
    let trimmed_result = &payload.retained_tail[3];
    assert_eq!(trimmed_result["type"], "tool_result");
    assert_eq!(
        trimmed_result["content"]["tool_use_id"],
        json!("call_legacy")
    );
    let trimmed = trimmed_result["content"]["content"]
        .as_str()
        .expect("legacy result content remains nested text");
    assert!(trimmed.starts_with("BEGIN"));
    assert!(trimmed.ends_with("END"));
    let marker = trimmed
        .lines()
        .find(|line| line.starts_with("<truncated:"))
        .expect("legacy result must carry a short marker");
    assert_short_marker(marker, "tool");
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            <= u64::from(MIN_RETAIN_TOKENS)
    );
}

#[test]
fn oversized_legacy_tool_call_input_is_preserved_even_when_tail_exceeds_target() {
    let call = legacy_tool_call_item(
        "call_legacy",
        "lookup",
        json!({ "query": format!("BEGIN{}END", "x".repeat(100_000)) }),
    );
    let output = legacy_tool_result_item("call_legacy", json!("found"));
    let request = json!({
        "input": [
            assistant_message("开始查询"),
            user_message("继续"),
            call.clone(),
            output.clone(),
            compaction_prompt_item()
        ]
    });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    assert_eq!(
        payload.retained_tail[2], call,
        "legacy tool input must remain exactly as supplied"
    );
    assert_eq!(payload.retained_tail[3], output);
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            > u64::from(MIN_RETAIN_TOKENS),
        "an oversized immutable legacy input may leave the soft target exceeded"
    );
}

#[test]
fn oversized_tool_search_descriptions_are_trimmed_without_losing_tool_schema() {
    let parameters = json!({
        "type": "object",
        "properties": {
            "step": {
                "type": "string",
                "description": format!(
                    "PARAMETER_SCHEMA_MUST_REMAIN_UNCHANGED data:image/png;base64,{} END_SCHEMA",
                    "S".repeat(12_000)
                )
            }
        },
        "required": ["step"],
        "additionalProperties": false
    });
    let call = json!({
        "type": "tool_search_call",
        "call_id": "call_search",
        "status": "completed",
        "execution": "client",
        "arguments": { "query": "consensus" }
    });
    let output = json!({
        "type": "tool_search_output",
        "call_id": "call_search",
        "status": "completed",
        "execution": "client",
        "tools": [{
            "type": "namespace",
            "name": "mcp__pal",
            "description": format!("BEGIN_NAMESPACE{}END_NAMESPACE", "界".repeat(12_000)),
            "tools": [{
                "type": "function",
                "name": "consensus",
                "description": format!("BEGIN_TOOL{}END_TOOL", "界".repeat(12_000)),
                "parameters": parameters.clone()
            }]
        }]
    });
    let request = json!({
        "input": [
            assistant_message("查找工具"),
            user_message("继续"),
            call.clone(),
            output,
            compaction_prompt_item()
        ]
    });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    assert_eq!(payload.retained_tail[2], call);
    let trimmed_output = &payload.retained_tail[3];
    assert_eq!(trimmed_output["call_id"], "call_search");
    assert_eq!(trimmed_output["tools"][0]["name"], "mcp__pal");
    assert_eq!(trimmed_output["tools"][0]["tools"][0]["name"], "consensus");
    assert_eq!(
        trimmed_output["tools"][0]["tools"][0]["parameters"], parameters,
        "tool parameter schema must remain byte-for-byte equivalent as JSON"
    );
    assert_short_marker(
        short_marker_in(trimmed_output["tools"][0]["description"].as_str().unwrap()),
        "tool-desc",
    );
    assert_short_marker(
        short_marker_in(
            trimmed_output["tools"][0]["tools"][0]["description"]
                .as_str()
                .unwrap(),
        ),
        "tool-desc",
    );
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            <= u64::from(MIN_RETAIN_TOKENS)
    );
}

#[test]
fn tool_search_output_with_output_and_tools_redacts_media_description() {
    let call = json!({
        "type": "tool_search_call",
        "call_id": "call_search_media",
        "status": "completed",
        "execution": "client",
        "arguments": { "query": "vision" }
    });
    let request = json!({
        "input": [
            assistant_message("查找视觉工具"),
            user_message("继续"),
            call.clone(),
            {
                "type": "tool_search_output",
                "call_id": "call_search_media",
                "status": "completed",
                "execution": "client",
                "output": "ok",
                "tools": [{
                    "type": "namespace",
                    "name": "mcp__vision",
                    "description": "vision namespace",
                    "tools": [{
                        "type": "function",
                        "name": "inspect",
                        "description": format!(
                            "preview data:image/png;base64,{} done",
                            "I".repeat(100_000)
                        ),
                        "parameters": {
                            "type": "object",
                            "properties": {},
                            "additionalProperties": false
                        }
                    }]
                }]
            },
            compaction_prompt_item()
        ]
    });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");
    let retained_json = serde_json::to_string(&payload.retained_tail).unwrap();
    let output = payload
        .retained_tail
        .iter()
        .find(|item| item.get("type").and_then(Value::as_str) == Some("tool_search_output"))
        .expect("tool search output remains");

    assert_eq!(payload.retained_tail[2], call);
    assert_eq!(output["call_id"], "call_search_media");
    assert_eq!(output["output"], "ok");
    assert_eq!(output["tools"][0]["name"], "mcp__vision");
    assert_eq!(output["tools"][0]["tools"][0]["name"], "inspect");
    assert_short_marker(
        output["tools"][0]["tools"][0]["description"]
            .as_str()
            .unwrap(),
        "media",
    );
    assert!(!contains_media_data_url(&retained_json));
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            <= u64::from(MIN_RETAIN_TOKENS)
    );
}

#[test]
fn embedded_data_url_tool_output_is_replaced_instead_of_partially_truncated() {
    let output = format!(
        "screenshot: data:image/png;base64,{} :done",
        "A".repeat(100_000)
    );
    let request = json!({
        "input": [
            assistant_message("检查截图"),
            user_message("继续"),
            function_call_item("call_image", "view_image"),
            function_call_output_item("call_image", &output),
            compaction_prompt_item()
        ]
    });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");
    let trimmed = payload.retained_tail[3]["output"]
        .as_str()
        .expect("media output becomes text marker");

    assert_short_marker(trimmed, "media");
    assert!(!trimmed.contains("data:image/"));
    assert!(!trimmed.contains(&"A".repeat(1_000)));
}

#[test]
fn media_output_is_redacted_but_call_arguments_stay_original() {
    let video_arguments = serde_json::to_string(&json!({
        "source": format!("prefix DATA:VIDEO/mp4;base64,{} suffix", "V".repeat(128))
    }))
    .unwrap();
    let request = json!({
        "input": [
            assistant_message("处理多个工具结果"),
            user_message("继续"),
            function_call_item("call_large", "shell_command"),
            function_call_output_item("call_large", &"L".repeat(100_000)),
            function_call_item("call_audio", "inspect_audio"),
            function_call_output_item(
                "call_audio",
                &format!("prefix data:audio/wav;base64,{} suffix", "A".repeat(128))
            ),
            {
                "type": "function_call",
                "call_id": "call_video",
                "name": "inspect_video",
                "arguments": video_arguments.clone()
            },
            function_call_output_item("call_video", "ok"),
            compaction_prompt_item()
        ]
    });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");
    let retained_json = serde_json::to_string(&payload.retained_tail).unwrap();

    let audio_output = payload
        .retained_tail
        .iter()
        .find(|item| {
            item.get("call_id").and_then(Value::as_str) == Some("call_audio")
                && item.get("type").and_then(Value::as_str) == Some("function_call_output")
        })
        .expect("audio output remains paired");
    assert_short_marker(audio_output["output"].as_str().unwrap(), "media");
    let video_call = payload
        .retained_tail
        .iter()
        .find(|item| {
            item.get("call_id").and_then(Value::as_str) == Some("call_video")
                && item.get("type").and_then(Value::as_str) == Some("function_call")
        })
        .expect("video call remains paired");
    assert_eq!(
        video_call["arguments"], video_arguments,
        "function call arguments must not be redacted even when they contain media"
    );
    assert!(
        contains_media_data_url(&retained_json),
        "the original media data URL remains only inside the untouched call arguments"
    );
}

#[test]
fn sanitized_failed_session_shape_keeps_all_25_items_and_reaches_token_target() {
    let image_url = format!(
        "data:image/png;base64,{}{}",
        "A".repeat(136_760),
        "/".repeat(10_809)
    );
    let original_tail = vec![
        assistant_message("anchor"),
        function_call_item("call_wait", "wait_agent"),
        function_call_output_item("call_wait", "done"),
        user_message("notification"),
        assistant_message("inspect"),
        function_call_item("call_shell_1", "shell_command"),
        function_call_output_item("call_shell_1", "ok"),
        function_call_item("call_image", "view_image"),
        json!({
            "type": "function_call_output",
            "call_id": "call_image",
            "output": [{
                "type": "input_image",
                "image_url": image_url,
                "detail": "high"
            }]
        }),
        assistant_message("visual result"),
        function_call_item("call_shell_2", "shell_command"),
        function_call_item("call_shell_3", "shell_command"),
        function_call_output_item("call_shell_2", "ok"),
        function_call_output_item("call_shell_3", "ok"),
        assistant_message("verify"),
        function_call_item("call_shell_4", "shell_command"),
        function_call_item("call_shell_5", "shell_command"),
        function_call_output_item("call_shell_4", "ok"),
        function_call_output_item("call_shell_5", "ok"),
        assistant_message("cleanup"),
        function_call_item("call_shell_6", "shell_command"),
        function_call_item("call_shell_7", "shell_command"),
        function_call_output_item("call_shell_6", "ok"),
        function_call_output_item("call_shell_7", "ok"),
        assistant_message("final"),
    ];
    assert_eq!(original_tail.len(), 25);
    assert_eq!(
        estimate_json_value_tokens(&Value::Array(original_tail.clone())),
        45_754
    );
    let mut input = original_tail.clone();
    input.push(json!({ "type": "compaction_trigger" }));
    let request = json!({
        "model": "claude-sonnet-5",
        "input": input
    });
    let source = json!({
        "id": "resp_sanitized_session",
        "status": "completed",
        "model": "claude-sonnet-5",
        "output": [{
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": "<summary>SUMMARY</summary>" }]
        }]
    });

    let result = rewrite_remote_compaction_v2_response_with_layered_compaction(
        &request,
        &source,
        true,
        MIN_RETAIN_TOKENS,
    )
    .expect("trimmed remote compaction response");
    assert!(result.layered.triggered);
    assert_eq!(result.layered.retained_items, 25);
    let payload = synthetic_local_compaction_payload(&result.response["output"][0])
        .expect("v3 payload should decode");

    for (original, retained) in original_tail.iter().zip(&payload.retained_tail) {
        for field in ["type", "id", "call_id", "name", "role"] {
            assert_eq!(
                retained.get(field),
                original.get(field),
                "identity field {field} must remain unchanged"
            );
        }
    }
    assert_short_marker(
        payload.retained_tail[8]["output"].as_str().unwrap(),
        "media",
    );
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            <= u64::from(MIN_RETAIN_TOKENS)
    );
}

#[test]
fn multiple_large_tool_outputs_fall_back_to_marker_only_until_under_target() {
    let mut input = vec![assistant_message("执行批量检查"), user_message("继续")];
    for index in 0..8 {
        let call_id = format!("call_{index}");
        input.push(function_call_item(&call_id, "shell_command"));
        input.push(function_call_output_item(
            &call_id,
            &format!("BEGIN_{index}{}END_{index}", "界".repeat(4_000)),
        ));
    }
    input.push(compaction_prompt_item());
    let request = json!({ "input": input });

    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );
    assert!(result.triggered);
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("trimmed compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");

    let marker_only_outputs = payload
        .retained_tail
        .iter()
        .filter(|item| {
            item.get("type").and_then(Value::as_str) == Some("function_call_output")
                && item
                    .get("output")
                    .and_then(Value::as_str)
                    .is_some_and(|output| output.starts_with("<truncated:tool;~"))
        })
        .count();
    assert!(
        marker_only_outputs > 0,
        "the second pass must collapse at least one preview to marker-only"
    );
    for index in 0..8 {
        let call_id = format!("call_{index}");
        assert_eq!(
            payload
                .retained_tail
                .iter()
                .filter(|item| {
                    item.get("call_id").and_then(Value::as_str) == Some(call_id.as_str())
                })
                .count(),
            2,
            "each tool call/output pair must remain present"
        );
    }
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            <= u64::from(MIN_RETAIN_TOKENS)
    );
}

#[test]
fn oversized_message_tail_redacts_images_first_and_falls_back_to_summary_only_above_2mib() {
    // 1) 超 2 MiB 但由消息内大图造成：先将图片替换为占位文本，成功保留其余文本尾部。
    let large_image_url = format!("data:image/png;base64,{}", "A".repeat(2_300_000));
    let image_request = json!({
        "model": "claude-sonnet-5",
        "input": [
            assistant_message("保留助手上下文"),
            {
                "type": "message",
                "role": "user",
                "content": [
                    { "type": "input_text", "text": "请看这张超大截图" },
                    { "type": "input_image", "image_url": large_image_url }
                ]
            },
            { "type": "compaction_trigger" }
        ]
    });
    let source = json!({
        "id": "resp_payload_too_large",
        "status": "completed",
        "model": "claude-sonnet-5",
        "output": [{
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": "<summary>SUMMARY</summary>" }]
        }]
    });

    let redacted = rewrite_remote_compaction_v2_response_with_layered_compaction(
        &image_request,
        &source,
        true,
        MIN_RETAIN_TOKENS,
    )
    .expect("remote compaction response");
    assert_eq!(redacted.response["status"], "completed");
    assert!(redacted.layered.triggered);
    let payload = synthetic_local_compaction_payload(&redacted.response["output"][0])
        .expect("v3 payload after image redaction");
    let tail_json = serde_json::to_string(&payload.retained_tail).unwrap();
    assert!(tail_json.contains("请看这张超大截图"));
    assert!(!tail_json.contains("data:image/"));
    assert!(tail_json.contains("<truncated:media;~"));

    // 2) 脱敏图片后单条纯文本仍超 2 MiB：优雅降级为纯摘要，不把已成功的摘要改写成失败。
    let text_request = json!({
        "model": "claude-sonnet-5",
        "input": [
            assistant_message("不可裁剪的助手原文"),
            user_message(&"界".repeat(700_000)),
            { "type": "compaction_trigger" }
        ]
    });
    let fallback = rewrite_remote_compaction_v2_response_with_layered_compaction(
        &text_request,
        &source,
        true,
        MIN_RETAIN_TOKENS,
    )
    .expect("remote compaction response");
    assert_eq!(fallback.response["status"], "completed");
    assert!(!fallback.layered.triggered);
    assert_eq!(fallback.response["output"][0]["type"], "compaction");
    let encrypted = fallback.response["output"][0]["encrypted_content"]
        .as_str()
        .unwrap();
    assert!(encrypted.starts_with(REMOTE_COMPACTION_V2_SYNTHETIC_PREFIX));
    assert_eq!(
        encrypted.strip_prefix(REMOTE_COMPACTION_V2_SYNTHETIC_PREFIX),
        Some("SUMMARY")
    );
}

#[test]
fn oversized_non_tool_tail_uses_configured_limit_as_soft_target() {
    let anchor = assistant_message("不可裁剪的助手原文");
    let user = user_message(&"界".repeat(30_000));
    let request = json!({
        "input": [
            anchor.clone(),
            user.clone(),
            compaction_prompt_item()
        ]
    });
    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        MIN_RETAIN_TOKENS,
        summary_sse("SUMMARY"),
    );

    assert!(result.triggered);
    assert!(!result.sse_text.contains("response.failed"));
    assert!(
        !result
            .sse_text
            .contains("local_compaction_retained_tail_too_large")
    );
    let response = crate::protocol_proxy::extract_terminal_response_object(&result.sse_text)
        .expect("soft-limit compaction response");
    let encoded = extract_message_text(&response).expect("structured payload text");
    let payload =
        structured_local_compaction_payload(&encoded).expect("v3 payload should decode");
    assert_eq!(payload.retained_tail, vec![anchor, user]);
    assert!(
        estimate_json_value_tokens(&Value::Array(payload.retained_tail))
            > u64::from(MIN_RETAIN_TOKENS),
        "non-tool dialogue remains intact even when the configured target cannot be met"
    );
}

#[test]
fn claude_prefill_pause_depends_on_restored_tail_side() {
    let assistant_payload = StructuredLocalCompactionPayload {
        summary: "summary".to_string(),
        retained_tail: vec![
            user_message("按推荐处理"),
            assistant_message("已经开始执行"),
        ],
    };
    let assistant_item = synthetic_structured_compaction_item(&format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        serde_json::to_string(&assistant_payload).unwrap()
    ));
    let assistant_request = json!({
        "model": "claude-sonnet-5",
        "input": [user_message("older"), assistant_item]
    });
    assert!(local_compaction_requires_real_user(
        &assistant_request,
        "claude-sonnet-5"
    ));
    assert!(!local_compaction_requires_real_user(
        &assistant_request,
        "gpt-5.6"
    ));
    assert!(!local_compaction_requires_real_user(
        &assistant_request,
        "deepseek-v4.1-flash"
    ));
    let legacy_v1_request = json!({
        "model": "claude-sonnet-5",
        "input": [
            user_message("older"),
            {
                "type": "compaction",
                "encrypted_content": format!(
                    "{REMOTE_COMPACTION_V2_LEGACY_BASE64_PREFIX}c3VtbWFyeQ"
                )
            }
        ]
    });
    assert!(local_compaction_requires_real_user(
        &legacy_v1_request,
        "claude-sonnet-5"
    ));

    let user_payload = StructuredLocalCompactionPayload {
        summary: "summary".to_string(),
        retained_tail: vec![assistant_message("推荐方案"), user_message("按推荐处理")],
    };
    let user_request = json!({
        "model": "claude-sonnet-5",
        "input": [
            user_message("older"),
            synthetic_structured_compaction_item(&format!(
                "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
                serde_json::to_string(&user_payload).unwrap()
            ))
        ]
    });
    assert!(!local_compaction_requires_real_user(
        &user_request,
        "claude-sonnet-5"
    ));

    let tool_payload = StructuredLocalCompactionPayload {
        summary: "summary".to_string(),
        retained_tail: vec![
            user_message("按推荐处理"),
            function_call_item("call_1", "shell_command"),
            function_call_output_item("call_1", "ok"),
        ],
    };
    let tool_request = json!({
        "model": "claude-sonnet-5",
        "input": [
            user_message("older"),
            synthetic_structured_compaction_item(&format!(
                "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
                serde_json::to_string(&tool_payload).unwrap()
            ))
        ]
    });
    assert!(!local_compaction_requires_real_user(
        &tool_request,
        "claude-sonnet-5"
    ));
}

#[test]
fn compaction_retry_preserves_wrapped_tool_catalog_and_replay_pairs() {
    let call = function_call_item("retained-call", "read");
    let output = function_call_output_item("retained-call", "file contents");
    let encoded = format!(
        "{LOCAL_COMPACTION_V3_STRUCTURED_PREFIX}{}",
        json!({
            "summary": "previous summary",
            "retained_tail": [
                {"type": "additional_tools", "tools": [
                    {"type": "function", "name": "read", "parameters": {}}
                ]},
                {"type": "tool_search_output", "call_id": "search", "tools": [
                    {"type": "function", "name": "write", "parameters": {}}
                ]},
                call.clone(), output.clone()
            ]
        })
    );
    for wrapper in [false, true] {
        let marker = if wrapper {
            user_message(&format!("{LEGACY_COMPACTION_SUMMARY_PREFIX}\n\n{encoded}"))
        } else {
            synthetic_structured_compaction_item(&encoded)
        };
        let source = json!({"model": "deepseek-chat", "input": [
            marker.clone(), user_message("current task")
        ]});
        let retry = compaction_retry_request(&source);
        assert!(contains_synthetic_local_compaction(&retry));
        assert_eq!(source["input"][0], marker);
        assert_eq!(
            &retry["input"].as_array().unwrap()[..2],
            source["input"].as_array().unwrap()
        );
        let payload = synthetic_local_compaction_payload(&retry["input"][0]).unwrap();
        assert_eq!(payload.summary, "previous summary");
        assert_eq!(payload.retained_tail[0]["type"], "additional_tools");
        assert_eq!(payload.retained_tail[1]["type"], "tool_search_output");
        assert_eq!(payload.retained_tail[1]["call_id"], "search");
        assert_eq!(
            payload.retained_tail[1]["tools"].as_array().unwrap().len(),
            1
        );
        assert_eq!(&payload.retained_tail[2..], &[call.clone(), output.clone()]);
    }
}

#[test]
fn explicit_compaction_is_not_mistaken_for_assistant_tail_continuation() {
    for control in [
        compaction_prompt_item(),
        json!({"type": "compaction_trigger"}),
    ] {
        let request = json!({"model": "claude-test", "input": [
            synthetic_remote_compaction_item("previous summary"),
            assistant_message("completed work"),
            control
        ]});
        assert!(is_any_compaction_request(&request));
        assert!(!local_compaction_requires_real_user(
            &request,
            "claude-test"
        ));
    }
}

#[test]
fn wait_for_user_response_has_no_output_items() {
    let request = json!({ "model": "claude-sonnet-5" });
    let response = local_compaction_wait_for_user_response(&request);
    assert_eq!(response["status"], "completed");
    assert_eq!(response["output"], json!([]));

    let sse = local_compaction_wait_for_user_sse(&request);
    assert!(sse.contains("event: response.completed"));
    assert!(!sse.contains("response.output_item.added"));
    assert!(!sse.contains("response.output_item.done"));
}

#[test]
fn non_completed_status_unchanged() {
    let request = json!({
        "input": [user_message("hi"), assistant_message("ok"), compaction_prompt_item()]
    });
    let sse = "event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"status\":\"incomplete\",\"output\":[]}}\n\n".to_string();
    let result = apply_layered_compaction_to_responses_sse(
        &request,
        true,
        DEFAULT_RETAIN_TOKENS,
        sse.clone(),
    );
    assert!(!result.triggered);
    assert_eq!(result.sse_text, sse);
}

#[test]
fn model_supports_native_v2_strips_provider_prefix() {
    assert!(model_supports_native_remote_compaction_v2("gpt-5.4"));
    assert!(model_supports_native_remote_compaction_v2("openai/gpt-5.4"));
    assert!(model_supports_native_remote_compaction_v2("  OpenAI/GPT-5.6-sol "));
    assert!(!model_supports_native_remote_compaction_v2("anthropic/claude-opus-4-6"));
    assert!(!model_supports_native_remote_compaction_v2("google/gemini-3.1-pro"));
}

#[test]
fn compaction_options_disable_custom_prompt_and_tail_when_layered_switch_is_off() {
    let settings = crate::settings::BackendSettings {
        layered_compaction_enabled: false,
        layered_compaction_retain_recent_round_enabled: true,
        layered_compaction_prompt_override: "CUSTOM_PROMPT".to_string(),
        ..Default::default()
    };
    let opts = CompactionOptions::from_settings(&settings);
    assert_eq!(opts.user_prompt, "");
    assert!(!opts.retain_recent_round);
}

#[test]
fn apply_confirmed_model_override_respects_reasoning_capability_and_cleans_stale_fields() {
    let base = json!({
        "model": "claude-opus-4-7",
        "thinking": {"type": "adaptive"},
        "output_config": {"effort": "max"},
        "reasoning": {"effort": "max"},
        "temperature": 0.4,
        "top_p": 0.9,
        "input": [
            {"type": "reasoning", "summary": [{"text": "old"}]},
            user_message("hello")
        ]
    });

    // 切到非推理 GPT（gpt-4o-mini / gpt-4.1-mini）：清除旧思考字段且绝不注入 reasoning。
    for non_reasoning in ["gpt-4o-mini", "gpt-4.1-mini", "gemini-2.0-flash"] {
        let out = apply_confirmed_compaction_model_override(&base, non_reasoning);
        assert_eq!(out["model"], non_reasoning);
        assert!(out.get("reasoning").is_none(), "{non_reasoning}");
        assert!(out.get("thinking").is_none(), "{non_reasoning}");
        assert!(out.get("output_config").is_none(), "{non_reasoning}");
        assert_eq!(out["input"].as_array().unwrap().len(), 1);
    }

    // 切到 OpenAI 推理模型（gpt-5.4-mini）：注入适配 effort 且移除 temperature/top_p。
    let gpt5 = apply_confirmed_compaction_model_override(&base, "gpt-5.4-mini");
    assert_eq!(gpt5["reasoning"]["effort"], "xhigh");
    assert!(gpt5.get("temperature").is_none());
    assert!(gpt5.get("top_p").is_none());
    assert!(gpt5.get("thinking").is_none());
    assert!(gpt5.get("output_config").is_none());

    // 切到 Gemini 3.1 Pro：钳位到 high（不强塞 xhigh）。
    let gem3 = apply_confirmed_compaction_model_override(&base, "gemini-3.1-pro");
    assert_eq!(gem3["reasoning"]["effort"], "high");

    // 切到 DeepSeek：映射到 max。
    let ds = apply_confirmed_compaction_model_override(&base, "deepseek-reasoner");
    assert_eq!(ds["reasoning"]["effort"], "max");
}

#[test]
fn extract_summary_block_handles_nested_html_details_summary_and_unbalanced_fallback() {
    let nested = "<analysis>draft <summary>ignore</summary></analysis>\
            <summary>前半段\n<details><summary>展开详情</summary>内部内容</details>\n后半段</summary>忽略尾部";
    assert_eq!(
        validate_compaction_response(&tagged_response(nested)).unwrap(),
        "前半段\n<details><summary>展开详情</summary>内部内容</details>\n后半段"
    );

    let unbalanced = "<summary>说明：请使用 <summary> 标签包裹摘要，不能漏写闭合。</summary>trailing";
    assert_eq!(
        validate_compaction_response(&tagged_response(unbalanced)).unwrap(),
        "说明：请使用 <summary> 标签包裹摘要，不能漏写闭合。"
    );
}

#[test]
fn effective_history_side_includes_tool_search_call_and_split_closes_cross_boundary_call_ids() {
    let tool_search_call = json!({
        "type": "tool_search_call",
        "call_id": "search_1",
        "arguments": {"query": "files"}
    });
    assert_eq!(
        effective_history_side(&tool_search_call),
        Some(EffectiveHistorySide::Assistant)
    );

    let tool_search_output = json!({
        "type": "tool_search_output",
        "call_id": "search_1",
        "tools": [{"type": "function", "name": "read", "parameters": {}}]
    });
    let call_a = function_call_item("call_cross", "read");
    let output_a = function_call_output_item("call_cross", "file content");

    // 构造一个跨边界场景：call_cross 与 tool_search_call 位于初始 assistant 锚点之前，
    // 但其对应的 output 出现在最近一轮末尾。切分后必须闭环向前扩展保留完整配对。
    let input = vec![
        user_message("very old"),
        tool_search_call.clone(),
        tool_search_output.clone(),
        assistant_message("prep"),
        call_a.clone(),
        user_message("interjection before tool result"),
        assistant_message("anchor before latest user"),
        user_message("latest user"),
        output_a.clone(),
        compaction_prompt_item(),
    ];
    let split = split_local_compaction_input(&input, LocalCompactionControlKind::LegacyPrompt);
    assert!(
        split.retained_tail.contains(&call_a),
        "retained tail must pull in call_cross to pair with its output"
    );
    assert!(split.retained_tail.contains(&output_a));
    assert!(
        !split.summary_input.contains(&call_a),
        "call_cross must not remain orphaned in summary_input"
    );
}

#[test]
fn verified_rollout_reference_skips_corrupt_sibling_and_finds_valid_rollout() {
    let root = tempfile::tempdir().unwrap();
    let key = "01a0ea47-0de4-72e2-be5b-dfd63296920c";
    let request = json!({"prompt_cache_key": key});
    let day1 = root.path().join("sessions/2026/09/28");
    let day2 = root.path().join("sessions/2026/09/29");
    std::fs::create_dir_all(&day1).unwrap();
    std::fs::create_dir_all(&day2).unwrap();
    // 兄弟目录放一个同名后缀但首行损坏的 JSONL，不能中断其余目录扫描。
    std::fs::write(
        day1.join(format!("rollout-2026-09-28T00-00-00-{key}.jsonl")),
        "{corrupt json\n",
    )
    .unwrap();
    let valid_file = day2.join(format!("rollout-2026-09-29T07-08-40-{key}.jsonl"));
    std::fs::write(
        &valid_file,
        format!("{}\n", json!({"type":"session_meta","payload":{"id":key}})),
    )
    .unwrap();
    let found = verified_rollout_reference(&request, root.path()).unwrap();
    assert_eq!(
        found,
        std::path::PathBuf::from("sessions/2026/09/29").join(valid_file.file_name().unwrap())
    );
}

#[test]
fn apply_confirmed_model_override_cleans_reasoning_include_and_prompt_cache_retention() {
    let single_include = json!({
        "model": "gpt-5.6",
        "reasoning": {"effort": "xhigh"},
        "include": ["reasoning.encrypted_content"],
        "prompt_cache_retention": "24h",
        "input": [user_message("hello")]
    });

    // 切至非推理模型：移除 prompt_cache_retention 并清理 reasoning.encrypted_content，空 include 整键删除。
    for non_reasoning in ["gpt-4o-mini", "gpt-4.1-mini", "gemini-2.0-flash"] {
        let out = apply_confirmed_compaction_model_override(&single_include, non_reasoning);
        assert!(out.get("include").is_none(), "{non_reasoning}");
        assert!(
            out.get("prompt_cache_retention").is_none(),
            "{non_reasoning}"
        );
        assert!(out.get("reasoning").is_none(), "{non_reasoning}");
    }

    // include 含其他字段时只过滤 reasoning.encrypted_content，保留其余项。
    let mixed_include = json!({
        "model": "gpt-5.6",
        "include": ["reasoning.encrypted_content", "file_search_call.results"],
        "prompt_cache_retention": "24h",
        "input": [user_message("hello")]
    });
    let non_reasoning_mixed =
        apply_confirmed_compaction_model_override(&mixed_include, "gpt-4.1-mini");
    assert_eq!(
        non_reasoning_mixed["include"],
        json!(["file_search_call.results"])
    );
    assert!(non_reasoning_mixed.get("prompt_cache_retention").is_none());

    // 切至推理模型：同样移除原模型的 prompt_cache_retention，但保留 include 中的 reasoning.encrypted_content。
    let reasoning_out =
        apply_confirmed_compaction_model_override(&single_include, "gpt-5.4-mini");
    assert!(reasoning_out.get("prompt_cache_retention").is_none());
    assert_eq!(
        reasoning_out["include"],
        json!(["reasoning.encrypted_content"])
    );

    // 同模型未切换时保持原样。
    let same_model = apply_confirmed_compaction_model_override(&single_include, "gpt-5.6");
    assert_eq!(same_model["prompt_cache_retention"], "24h");
    assert_eq!(same_model["include"], json!(["reasoning.encrypted_content"]));
}
