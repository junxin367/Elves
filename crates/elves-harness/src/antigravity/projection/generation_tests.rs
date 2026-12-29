use super::*;

#[test]
fn generation_timing_agy_ignores_tool_results_polling_and_terminal_delay() {
    let mut turn = json!({"id":"turn","status":"inProgress","items":[],
        "_generationTiming":crate::generation_metrics::GenerationTiming::new("turn")});
    let chunk = |kind, text| json!({"sessionUpdate":kind,"content":{"type":"text","text":text}});
    apply_session_update(&mut turn, &chunk("agent_thought_chunk", "think"), 1000);
    apply_session_update(&mut turn, &chunk("agent_message_chunk", "answer"), 1300);
    // 非终态新 tool_call 到达代表模型刚吐完工具调用参数（工具尚未执行），将尾边界推进至 9000ms 再封口（8000ms）；
    // 随后 9000..30000 的工具执行与下一步首字等待仍完全不计入。
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call","toolCallId":"tool","status":"in_progress"}),
        9000,
    );
    apply_session_update(&mut turn, &chunk("agent_message_chunk", "next"), 30000);
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call_update","toolCallId":"tool","status":"completed"}),
        31000,
    );
    apply_session_update(&mut turn, &chunk("agent_message_chunk", "done"), 32000);
    finalize_turn_items(&mut turn, false, false, 99999);
    let value = compute_session_metrics(&[turn.clone()], &Value::Null, "", 100000);
    assert_eq!(value["generationDurationMs"], 10000);
    assert_eq!(
        compute_session_metrics(&[turn], &Value::Null, "", 200000)["generationDurationMs"],
        10000
    );
}

#[test]
fn generation_timing_agy_counts_visible_spans_without_inferring_request_speed_from_usage() {
    let mut turn = json!({
        "id": "turn",
        "status": "inProgress",
        "turnStartedAtMs": 1_000,
        "items": [],
        "_generationTiming": crate::generation_metrics::GenerationTiming::new("turn"),
    });
    let chunk = |kind, text| json!({"sessionUpdate":kind,"content":{"type":"text","text":text}});
    // 第 1 步（静默纯工具步：无任何思考或正文分片，输出 4000 token）
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call","toolCallId":"silent-1","status":"in_progress"}),
        10_000,
    );
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"usage_update","used":20_000,"size":1_000_000}),
        11_000,
    );
    // 第 2 步（有思考 + 发起工具，4s，输出 400 token）
    apply_session_update(&mut turn, &chunk("agent_thought_chunk", "plan"), 20_000);
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call","toolCallId":"vis-1","status":"in_progress"}),
        24_000,
    );
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"usage_update","used":30_000,"size":1_000_000}),
        25_000,
    );
    // 第 3 步（正在流式输出 39s 尚未封口，但本地转录已抢先落盘该步 6000 token）
    apply_session_update(&mut turn, &chunk("agent_message_chunk", "part1"), 30_000);
    apply_session_update(&mut turn, &chunk("agent_message_chunk", "part2"), 69_000);
    turn["_acpUsage"] = json!({
        "inputTokens": 50_000,
        "outputTokens": 10_400, // 4000 (静默) + 400 (第2步) + 6000 (第3步抢先落盘)
        "cachedReadTokens": 40_000,
        "steps": 3,
        "visibleStreamComplete": true,
        "visibleStreamStepOutputs": [400, 6_000],
        "lastObservedAtMs": 69_000,
        "model": "gemini-4-neon",
    });
    // 运行中只有第 2 步的 4s 可见区间已封口；即使用量先落盘，也不能用这 4s 计算速度。
    let mid = compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 70_000);
    assert_eq!(mid["generationDurationMs"], 4_000);
    assert!(mid["tokensPerSecond"].is_null());

    // 轮末新增 39s 可见生成时间；没有原生请求计时，仍不显示速度。
    turn["status"] = json!("completed");
    turn["turnCompletedAtMs"] = json!(70_000);
    finalize_turn_items(&mut turn, false, false, 70_000);
    let done = compute_session_metrics(&[turn], &Value::Null, "gemini-4-neon", 71_000);
    assert_eq!(done["generationDurationMs"], 43_000);
    assert!(done["tokensPerSecond"].is_null());
}

#[test]
fn generation_timing_agy_prompt_summary_never_divides_full_output_by_single_visible_segment() {
    let mut turn = json!({
        "id": "turn-edited",
        "status": "completed",
        "turnStartedAtMs": 1_000,
        "turnCompletedAtMs": 29_425,
        "items": [],
        "_generationTiming": crate::generation_metrics::GenerationTiming::new("turn-edited"),
    });
    let chunk = |kind, text| json!({"sessionUpdate":kind,"content":{"type":"text","text":text}});
    // 前 2 步为静默纯工具步（无流式输出），仅第 3 步有 843ms 可见最终回复。
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call","toolCallId":"t1","status":"in_progress"}),
        5_000,
    );
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call","toolCallId":"t2","status":"in_progress"}),
        15_000,
    );
    apply_session_update(&mut turn, &chunk("agent_message_chunk", "done-1"), 28_150);
    apply_session_update(&mut turn, &chunk("agent_message_chunk", "done-2"), 28_993);
    finalize_turn_items(&mut turn, false, false, 29_425);

    // PromptResponse.usage 先到达：含前 2 步静默工具在内的整轮输出 616，但无 visibleStreamComplete。
    turn["_acpUsage"] = json!({
        "inputTokens": 762_552,
        "outputTokens": 616,
        "cachedReadTokens": 503_961,
        "source": "prompt",
        "promptScope": "single",
        "turnId": "turn-edited",
        "lastObservedAtMs": 29_425,
        "model": "gemini-4-neon",
    });
    let before_transcript =
        compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 30_000);
    assert_eq!(before_transcript["generationDurationMs"], 843);
    assert!(before_transcript["tokensPerSecond"].is_null());

    // 转录即使补出可见步骤的 256 个输出 token，843ms 仍不是模型请求耗时。
    turn["_acpUsage"]["source"] = json!("transcript");
    turn["_acpUsage"]["visibleStreamComplete"] = json!(true);
    turn["_acpUsage"]["visibleStreamStepOutputs"] = json!([256]);
    let after_transcript = compute_session_metrics(&[turn], &Value::Null, "gemini-4-neon", 31_000);
    assert_eq!(after_transcript["generationDurationMs"], 843);
    assert!(after_transcript["tokensPerSecond"].is_null());
}

#[test]
fn generation_timing_agy_does_not_time_imported_full_messages_or_incomplete_restarts() {
    let mut old = json!({"id":"old","items":[]});
    apply_session_update(
        &mut old,
        &json!({"sessionUpdate":"agent_message","content":{"type":"text","text":"history"}}),
        1000,
    );
    assert!(
        compute_session_metrics(&[old], &Value::Null, "", 10000)["generationDurationMs"].is_null()
    );
    let mut current = json!({"id":"current","items":[],
        "_generationTiming":crate::generation_metrics::GenerationTiming::new("current")});
    apply_session_update(
        &mut current,
        &json!({"sessionUpdate":"agent_message_chunk","content":{"text":"x"}}),
        1000,
    );
    crate::generation_metrics::update_turn(&mut current, |timing| timing.disconnect());
    finalize_turn_items(&mut current, false, true, 9000);
    assert!(
        compute_session_metrics(&[current], &Value::Null, "", 10000)["generationDurationMs"]
            .is_null()
    );
}

#[test]
fn wave_terminal_reply_seals_both_main_and_passive_wakeup_waves_and_marks_commentary() {
    let mut turn = json!({
        "id": "agy-wave-turn",
        "status": "inProgress",
        "turnStartedAtMs": 1_000,
        "items": [],
    });
    let chunk =
        |text| json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}});

    // 首波：工具前文本 -> 工具调用 -> 无工具终态主回复
    apply_session_update(&mut turn, &chunk("先查日志"), 1_500);
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call","toolCallId":"t1","status":"in_progress","name":"run_command"}),
        2_000,
    );
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed"}),
        3_000,
    );
    apply_session_update(&mut turn, &chunk("首波主回复"), 4_000);
    finalize_turn_items(&mut turn, false, false, 5_000);
    turn["status"] = json!("completed");
    turn["durationMs"] = json!(4_000);
    let sealed_w1 = mark_settled_wave_terminal_reply(&mut turn, Some(1_000), Some(5_000))
        .expect("首波终态回复必须被封口");
    assert_eq!(sealed_w1["phase"], "final_answer");
    assert_eq!(sealed_w1["waveCompleted"], true);
    assert_eq!(sealed_w1["waveDurationMs"], 4_000);
    let wave1_items = turn["items"].as_array().unwrap();
    let pre_tool = wave1_items
        .iter()
        .find(|it| it["text"] == "先查日志")
        .expect("应保留工具前过渡说明");
    assert_eq!(pre_tool["phase"], "commentary");
    assert!(pre_tool["waveCompleted"].is_null());

    // 次波（被动唤醒续跑）：工具前过渡说明 -> 工具调用 -> 次波终态主回复
    apply_session_update(&mut turn, &chunk("收到后台回执，继续核验"), 10_500);
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call","toolCallId":"t2","status":"in_progress","name":"run_command"}),
        11_000,
    );
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"tool_call_update","toolCallId":"t2","status":"completed"}),
        12_000,
    );
    apply_session_update(&mut turn, &chunk("次波主回复"), 13_000);
    finalize_turn_items(&mut turn, false, false, 15_000);
    let sealed_w2 = mark_settled_wave_terminal_reply(&mut turn, Some(10_000), Some(15_000))
        .expect("次波被动唤醒终态回复也必须被封口");
    assert_eq!(sealed_w2["phase"], "final_answer");
    assert_eq!(sealed_w2["waveCompleted"], true);
    assert_eq!(sealed_w2["waveDurationMs"], 5_000);

    let items = turn["items"].as_array().unwrap();
    let msgs: Vec<&Value> = items
        .iter()
        .filter(|it| it["type"] == "agentMessage")
        .collect();
    assert_eq!(msgs.len(), 4);
    assert_eq!(msgs[0]["phase"], "commentary");
    assert_eq!(msgs[1]["phase"], "final_answer");
    assert_eq!(msgs[1]["waveCompleted"], true);
    assert_eq!(msgs[2]["phase"], "commentary");
    assert_eq!(msgs[3]["phase"], "final_answer");
    assert_eq!(msgs[3]["waveCompleted"], true);
}

#[test]
fn daemon_command_projection_sets_and_preserves_public_is_daemon() {
    let mut turn = json!({
        "id": "turn-daemon-flag",
        "status": "inProgress",
        "turnStartedAtMs": 1_000,
        "items": [],
    });
    // 1) 实时 ACP 显式 IsDaemon: true 守护命令必须在 commandExecution 写入公开 isDaemon: true
    apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "daemon-1",
            "kind": "execute",
            "title": "Start watcher daemon",
            "status": "in_progress",
            "rawInput": {
                "CommandLine": "python watchctl.py run",
                "IsDaemon": true,
                "WaitMsBeforeAsync": 1000
            }
        }),
        2_000,
    );
    // 后续 tool_call_update 不再携带 rawInput 时仍须保留 isDaemon: true
    apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "daemon-1",
            "kind": "execute",
            "status": "in_progress",
            "content": [{"type": "content", "content": {"type": "text", "text": "watcher started"}}]
        }),
        3_000,
    );
    // 2) 非守护普通命令不得误标 isDaemon
    apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "fg-1",
            "kind": "execute",
            "title": "Run tests",
            "status": "in_progress",
            "rawInput": {
                "CommandLine": "cargo test",
                "WaitMsBeforeAsync": 5000
            }
        }),
        4_000,
    );
    let items = turn["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["type"], "commandExecution");
    assert_eq!(items[0]["isDaemon"], true);
    assert!(items[1]["isDaemon"].is_null());

    // 3) 经下发脱敏（sanitize_emitted_item 与 public_sanitize）后，公开字段 isDaemon: true 必须完整保留而内部 _acpRawInput 被剥离
    let emitted = crate::antigravity::turn_sync::sanitize_emitted_item(items[0].clone());
    assert_eq!(emitted["isDaemon"], true);
    assert!(emitted.get("_acpRawInput").is_none());
    let mut public_val = items[0].clone();
    elves_protocol_types::public_sanitize::sanitize_public_item(
        &mut public_val,
        elves_protocol_types::public_sanitize::SanitizeProfile::Strict,
    );
    assert_eq!(public_val["isDaemon"], true);
    assert!(public_val.get("_acpRawInput").is_none());
}
