use super::*;

#[test]
fn generation_timing_agy_ignores_tool_results_polling_and_terminal_delay() {
    let mut turn = json!({"id":"turn","status":"inProgress","items":[],
        "_generationTiming":crate::generation_metrics::GenerationTiming::new("turn")});
    let chunk = |kind, text| json!({"sessionUpdate":kind,"content":{"type":"text","text":text}});
    apply_session_update(&mut turn, &chunk("agent_thought_chunk","think"), 1000);
    apply_session_update(&mut turn, &chunk("agent_message_chunk","answer"), 1300);
    // 非终态新 tool_call 到达代表模型刚吐完工具调用参数（工具尚未执行），将尾边界推进至 9000ms 再封口（8000ms）；
    // 随后 9000..30000 的工具执行与下一步首字等待仍完全不计入。
    apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"tool","status":"in_progress"}), 9000);
    apply_session_update(&mut turn, &chunk("agent_message_chunk","next"), 30000);
    apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call_update","toolCallId":"tool","status":"completed"}), 31000);
    apply_session_update(&mut turn, &chunk("agent_message_chunk","done"), 32000);
    finalize_turn_items(&mut turn, false, false, 99999);
    let value = compute_session_metrics(&[turn.clone()], &Value::Null, "", 100000);
    assert_eq!(value["generationDurationMs"], 10000);
    assert_eq!(compute_session_metrics(&[turn], &Value::Null, "", 200000)["generationDurationMs"], 10000);
}

#[test]
fn generation_timing_agy_pairs_visible_steps_and_excludes_silent_tool_steps_and_ahead_transcript() {
    let mut turn = json!({
        "id": "turn",
        "status": "inProgress",
        "turnStartedAtMs": 1_000,
        "items": [],
        "_generationTiming": crate::generation_metrics::GenerationTiming::new("turn"),
    });
    let chunk = |kind, text| json!({"sessionUpdate":kind,"content":{"type":"text","text":text}});
    // 第 1 步（静默纯工具步：无任何思考或正文分片，输出 4000 token）
    apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"silent-1","status":"in_progress"}), 10_000);
    apply_session_update(&mut turn, &json!({"sessionUpdate":"usage_update","used":20_000,"size":1_000_000}), 11_000);
    // 第 2 步（有思考 + 发起工具，4s，输出 400 token）
    apply_session_update(&mut turn, &chunk("agent_thought_chunk", "plan"), 20_000);
    apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"vis-1","status":"in_progress"}), 24_000);
    apply_session_update(&mut turn, &json!({"sessionUpdate":"usage_update","used":30_000,"size":1_000_000}), 25_000);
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
    // 运行中：只配对双方都已结算的第 2 步 (400 / 4s = 100 tk/s)，
    // 弹窗生成耗时同步显示 4s（绝不显示 43s 并把第 3 步 6000 token 除进 4s 虚高成 2600 tk/s）。
    let mid = compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 70_000);
    assert_eq!(mid["generationDurationMs"], 4_000);
    assert_eq!(mid["tokensPerSecond"], 100.0);

    // 轮次结束：第 3 步 39s 封口，配对 (400 + 6000) / (4s + 39s) = 6400 / 43s，仍剔除静默第 1 步的 4000 token。
    turn["status"] = json!("completed");
    turn["turnCompletedAtMs"] = json!(70_000);
    finalize_turn_items(&mut turn, false, false, 70_000);
    let done = compute_session_metrics(&[turn], &Value::Null, "gemini-4-neon", 71_000);
    assert_eq!(done["generationDurationMs"], 43_000);
    let expected = 6_400.0 / 43.0;
    assert!((done["tokensPerSecond"].as_f64().unwrap() - expected).abs() < 1e-6);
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
    apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"t1","status":"in_progress"}), 5_000);
    apply_session_update(&mut turn, &json!({"sessionUpdate":"tool_call","toolCallId":"t2","status":"in_progress"}), 15_000);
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
    let before_transcript = compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 30_000);
    assert_eq!(before_transcript["generationDurationMs"], 843);
    let fallback_tps = before_transcript["tokensPerSecond"].as_f64().unwrap();
    assert!(
        fallback_tps < 50.0,
        "source=prompt 整轮汇总绝不能拿 616 除以单步 843ms 暴涨至 731 tk/s，实际 {fallback_tps}"
    );

    // 转录刷盘提供逐照明细后，按可见步 (256, 843ms) 精确配对。
    turn["_acpUsage"]["source"] = json!("transcript");
    turn["_acpUsage"]["visibleStreamComplete"] = json!(true);
    turn["_acpUsage"]["visibleStreamStepOutputs"] = json!([256]);
    let after_transcript = compute_session_metrics(&[turn], &Value::Null, "gemini-4-neon", 31_000);
    assert_eq!(after_transcript["generationDurationMs"], 843);
    let expected = 256.0 / 0.843;
    assert!((after_transcript["tokensPerSecond"].as_f64().unwrap() - expected).abs() < 1e-6);
}

#[test]
fn generation_timing_agy_does_not_time_imported_full_messages_or_incomplete_restarts() {
    let mut old = json!({"id":"old","items":[]});
    apply_session_update(&mut old, &json!({"sessionUpdate":"agent_message","content":{"type":"text","text":"history"}}), 1000);
    assert!(compute_session_metrics(&[old], &Value::Null, "", 10000)["generationDurationMs"].is_null());
    let mut current = json!({"id":"current","items":[],
        "_generationTiming":crate::generation_metrics::GenerationTiming::new("current")});
    apply_session_update(&mut current, &json!({"sessionUpdate":"agent_message_chunk","content":{"text":"x"}}), 1000);
    crate::generation_metrics::update_turn(&mut current, |timing| timing.disconnect());
    finalize_turn_items(&mut current, false, true, 9000);
    assert!(compute_session_metrics(&[current], &Value::Null, "", 10000)["generationDurationMs"].is_null());
}
