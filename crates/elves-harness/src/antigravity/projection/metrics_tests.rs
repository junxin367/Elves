use super::*;

#[test]
fn agy_metrics_missing_old_turn_keeps_current_usage_but_not_false_total() {
    let turns = vec![
        json!({"id":"old","items":[{"type":"userMessage"}]}),
        json!({"id":"current","_acpUsage":{"inputTokens":210,"cachedReadTokens":45,
            "outputTokens":25,"totalTokens":280}}),
    ];
    let metrics = compute_session_metrics(&turns, &Value::Null, "", 1000);
    assert_eq!(metrics["turnTokens"], 280);
    assert!(metrics["totalTokens"].is_null());
    assert_eq!(metrics["totalIncomplete"], true);
    let aggregate = aggregate_instance_acp_tokens(&BTreeMap::from([("session".into(), metrics)]));
    assert!(
        aggregate["totalTokens"].is_null(),
        "实例本地汇总不能把未知会话补零"
    );
    assert_eq!(aggregate["totalIncomplete"], true);
}

#[test]
fn agy_metrics_context_updates_are_not_billable_tokens_or_model_steps() {
    let usage = normalize_usage_update(&json!({"used": 12000, "size": 100000})).unwrap();
    let turns = vec![
        json!({"id":"current","status":"inProgress","turnStartedAtMs":1000,
        "items":[{"type":"agentMessage","text":"native output"},{"type":"commandExecution","id":"tool"}]}),
    ];
    let metrics = compute_session_metrics(&turns, &usage, "gemini-4-neon", 3000);
    assert!(
        metrics["totalTokens"].is_null(),
        "上下文占用不能充当累计 Token"
    );
    assert!(
        metrics["steps"].is_null(),
        "正文和工具数量不能推算模型调用次数"
    );
}

#[test]
fn agy_metrics_usage_time_sets_cache_expiry_but_does_not_supply_request_speed() {
    let turn = json!({"id":"current","status":"inProgress","turnStartedAtMs":1000,
        "firstTokenAtMs":1200,"_acpUsage":{"inputTokens":100,"outputTokens":60,
            "cachedReadTokens":20,"lastObservedAtMs":3000,"model":"gemini-4-neon","steps":1}});
    let first = compute_session_metrics(&[turn.clone()], &Value::Null, "", 4000);
    let later = compute_session_metrics(&[turn], &Value::Null, "", 9000);
    assert!(first["tokensPerSecond"].is_null());
    assert_eq!(
        later["tokensPerSecond"], first["tokensPerSecond"],
        "等待工具或轮询不能凭空产生速度"
    );
    assert_eq!(first["cacheObservedAtMs"], 3000);
    assert_eq!(
        first["cacheTtlMs"], 900_000,
        "AGY Gemini 缓存倒计时应为 15 分钟"
    );
    assert_eq!(first["cacheExpiresAtMs"], 3000 + 900_000);
    assert_eq!(
        later["cacheExpiresAtMs"], first["cacheExpiresAtMs"],
        "轮询不能延长缓存倒计时"
    );

    let claude_turn = json!({"id":"current-claude","status":"inProgress","turnStartedAtMs":1000,
        "_acpUsage":{"inputTokens":2048,"outputTokens":60,
            "cachedReadTokens":20,"lastObservedAtMs":3000,"model":"claude-sonnet-5-5-high","steps":1}});
    let claude_metrics = compute_session_metrics(&[claude_turn], &Value::Null, "", 4000);
    assert_eq!(
        claude_metrics["cacheTtlMs"], 300_000,
        "AGY Claude 缓存倒计时保持 5 分钟不变"
    );
    assert_eq!(claude_metrics["cacheExpiresAtMs"], 3000 + 300_000);
}

#[test]
fn agy_metrics_live_wall_time_advances_without_turning_visible_duration_into_speed() {
    let mut turn = json!({
        "id": "current",
        "status": "inProgress",
        "turnStartedAtMs": 1_000_000,
        "_acpUsage": {
            "inputTokens": 100_000,
            "outputTokens": 20_000,
            "cachedReadTokens": 90_000,
            "lastObservedAtMs": 1_673_000,
            "model": "gemini-4-neon",
            "steps": 26
        },
        "_generationTiming": crate::generation_metrics::GenerationTiming::new("current"),
        "items": []
    });
    let chunk =
        |text| json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}});
    apply_session_update(&mut turn, &chunk("part1"), 1_010_000);
    apply_session_update(&mut turn, &chunk("part2"), 1_210_000);
    // 仅携带 {used, size} 的 usage_update 也应封口本步可见生成耗时（200s），不把后续等待算入其中。
    apply_session_update(
        &mut turn,
        &json!({"sessionUpdate":"usage_update","used":120_000,"size":1_000_000}),
        1_673_000,
    );
    // 30 分钟后台等待后（总已运行 41m03s = 2_463_000ms）：
    let metrics =
        compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 3_463_000);
    assert_eq!(
        metrics["durationMs"], 2_463_000,
        "运行中本轮耗时应跟随墙钟推进，而非冻结在 11m13s"
    );
    assert_eq!(metrics["generationDurationMs"], 200_000);
    assert!(
        metrics["tokensPerSecond"].is_null(),
        "可见输出时间不是请求耗时"
    );

    // 新步正在流式输出，但没有原生请求耗时；已有可见区间再长也不能补出速度。
    apply_session_update(&mut turn, &chunk("streaming"), 3_464_000);
    apply_session_update(&mut turn, &chunk("more"), 3_564_000);
    let during_stream =
        compute_session_metrics(&[turn.clone()], &Value::Null, "gemini-4-neon", 3_564_000);
    assert!(during_stream["tokensPerSecond"].is_null());

    // 被动唤醒重置墙钟并作废旧可见区间；没有同批请求计时时，追加输出不产生速度。
    turn["status"] = json!("completed");
    turn["turnCompletedAtMs"] = json!(3_600_000);
    finalize_turn_items(&mut turn, false, false, 3_600_000);
    crate::generation_metrics::update_turn(&mut turn, |timing| timing.invalidate());
    turn["_acpUsage"]["outputTokens"] = json!(52_000);
    let passive = compute_session_metrics_with_passive(
        &[turn.clone()],
        &Value::Null,
        "gemini-4-neon",
        4_030_000,
        Some(("current", 4_000_000)),
    );
    assert_eq!(
        passive["durationMs"], 30_000,
        "被动唤醒期间应按本次唤醒起点推进墙钟"
    );
    assert!(
        passive["generationDurationMs"].is_null(),
        "被动唤醒追加输出后旧生成计时应失效隐藏"
    );
    assert!(
        passive["tokensPerSecond"].is_null(),
        "不能拿新输出除以旧轮墙钟"
    );

    // R2-P2-2：被动唤醒时刻相同（0ms）或时钟回拨（now_ms < started）绝不穿透回唤醒前旧主轮耗时。
    let passive_zero = compute_session_metrics_with_passive(
        &[turn.clone()],
        &Value::Null,
        "gemini-4-neon",
        4_000_000,
        Some(("current", 4_000_000)),
    );
    assert!(passive_zero["durationMs"].is_null());
    let passive_skew = compute_session_metrics_with_passive(
        &[turn],
        &Value::Null,
        "gemini-4-neon",
        3_999_000,
        Some(("current", 4_000_000)),
    );
    assert!(
        passive_skew["durationMs"].is_null(),
        "时钟回拨不得穿透回旧主轮耗时"
    );
}

#[test]
fn agy_metrics_partial_usage_does_not_invent_cache_hits() {
    let normalized = normalize_usage_update(&json!({"inputTokens":100,"outputTokens":10})).unwrap();
    assert!(normalized["last"]["cachedInputTokens"].is_null());
    assert!(
        normalized["last"]["totalTokens"].is_null(),
        "缺失缓存量时不能把输入输出之和当完整总量"
    );
}

#[test]
fn agy_metrics_explicit_zero_context_replaces_the_previous_usage() {
    let old = normalize_usage_update(&json!({"used":1200,"size":10000})).unwrap();
    let zero = normalize_usage_update(&json!({"used":0,"size":10000})).unwrap();
    assert_eq!(merge_token_usage(&old, &zero, "")["last"]["totalTokens"], 0);
    let window_only = normalize_usage_update(&json!({"size":20000})).unwrap();
    assert_eq!(
        merge_token_usage(&zero, &window_only, "")["last"]["totalTokens"],
        0
    );
    assert_eq!(
        merge_token_usage(&old, &window_only, "")["last"]["totalTokens"],
        1200
    );
}

#[test]
fn agy_metrics_history_timestamps_do_not_claim_stream_latency() {
    let native = super::super::local_store::parse_transcript_jsonl(
        concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"history\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"1970-01-01T00:00:01Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":100,\"cache_read_tokens\":20,\"output_tokens\":10}\n"
        ),
        "test",
    );
    let metrics = compute_session_metrics(&native.turns, &native.token_usage, &native.model, 10000);
    assert_eq!(metrics["turnTokens"], 130);
    assert!(metrics["firstTokenMs"].is_null());
    assert!(metrics["durationMs"].is_null());
    assert!(metrics["tokensPerSecond"].is_null());
    assert!(
        metrics["cacheObservedAtMs"].is_null(),
        "请求开始时间不能当作缓存写入或读取完成时间"
    );
}

#[test]
fn session_metrics_antigravity_separates_current_turn_and_session_totals() {
    let turns = vec![
        json!({"id":"first","_acpUsage":{"inputTokens":100,"uncachedInputTokens":60,
            "cachedReadTokens":40,"outputTokens":10,"totalTokens":110}}),
        json!({"id":"last","_acpUsage":{"inputTokens":200,"uncachedInputTokens":50,
            "cachedReadTokens":150,"outputTokens":20,"totalTokens":220}}),
    ];
    let metrics = compute_session_metrics(&turns, &Value::Null, "model", 1000);
    assert_eq!(metrics["inputTokens"], 200);
    assert_eq!(metrics["cachedInputTokens"], 150);
    assert_eq!(metrics["turnTokens"], 220);
    assert_eq!(metrics["totalTokens"], 330);
    let aggregate = aggregate_instance_acp_tokens(&BTreeMap::from([("session".into(), metrics)]));
    assert_eq!(aggregate["inputTokens"], 300);
    assert_eq!(aggregate["cachedInputTokens"], 190);
    assert_eq!(aggregate["totalTokens"], 330);
}

#[test]
fn configured_context_window_uses_min_of_setting_and_native_window() {
    let gemini_1m = normalize_usage_update(&json!({"used": 150_000, "size": 1_048_576})).unwrap();
    let capped = apply_configured_context_window(&gemini_1m, "gemini-4-neon-high", Some(600_000));
    assert_eq!(capped["modelContextWindow"], 600_000);
    assert_eq!(
        capped["modelContextWindowSource"]["kind"],
        "instance-setting"
    );
    assert_eq!(
        capped["modelContextWindowSource"]["nativeWindow"],
        1_048_576
    );
    // 清空配置或配置值大于原生窗口时保持原生容量（如 200k 模型不被 600k 设置放大）。
    let restored = apply_configured_context_window(&gemini_1m, "gemini-4-neon-high", None);
    assert_eq!(restored["modelContextWindow"], 1_048_576);
    let claude_200k = normalize_usage_update(&json!({"used": 50_000, "size": 200_000})).unwrap();
    let kept = apply_configured_context_window(&claude_200k, "claude-sonnet-4-6", Some(600_000));
    assert_eq!(kept["modelContextWindow"], 200_000);
    assert_eq!(kept["modelContextWindowSource"]["kind"], "native");
    // 原生未返回 size 时按已知模型默认窗口与设置值取较小值；未知模型直接采用设置值。
    let no_size = json!({"last": {"totalTokens": 30_000}});
    let known_small = apply_configured_context_window(&no_size, "claude-sonnet-4-6", Some(600_000));
    assert_eq!(known_small["modelContextWindow"], 200_000);
    let unknown_model =
        apply_configured_context_window(&no_size, "custom-unknown-model", Some(600_000));
    assert_eq!(unknown_model["modelContextWindow"], 600_000);
    // 无用量数据时保持 Null，不虚构上下文占用。
    assert!(
        apply_configured_context_window(&Value::Null, "gemini-4-neon-high", Some(600_000))
            .is_null()
    );
}

#[test]
fn agy_prompt_response_cumulative_usage_does_not_overwrite_context_occupancy() {
    // 同时出现 used 与 totalTokens 时优先取单次上下文占用 used，不被累计总量遮蔽。
    let mixed = normalize_usage_update(&json!({
        "used": 349_666,
        "totalTokens": 1_727_496,
        "size": 1_048_576,
    }))
    .unwrap();
    assert_eq!(mixed["last"]["totalTokens"], 349_666);
    assert_eq!(mixed["modelContextWindow"], 1_048_576);

    // PromptResponse.usage 为整轮多步累计总和（不含 used/size），不能生成上下文占用覆盖。
    let cumulative_prompt = json!({
        "inputTokens": 14_023,
        "cachedReadTokens": 1_707_895,
        "outputTokens": 5_578,
        "totalTokens": 1_727_496,
    });
    assert!(normalize_context_usage_from_prompt(&cumulative_prompt).is_none());

    // 仅含 size 的回执合并时须保留已有单步占用。
    let size_only = normalize_context_usage_from_prompt(&json!({"size": 1_048_576})).unwrap();
    let kept = merge_token_usage(&mixed, &size_only, "gemini-4-neon");
    assert_eq!(kept["last"]["totalTokens"], 349_666);
    assert_eq!(kept["modelContextWindow"], 1_048_576);

    // 本地转录同窗口默认来源合并时保留原生 acp.usage_update.size 来源标记。
    let from_transcript = json!({
        "last": { "totalTokens": 349_666 },
        "modelContextWindow": 1_048_576,
        "modelContextWindowSource": { "kind": "model-default", "key": "gemini-4-neon" },
    });
    let merged = merge_token_usage(&mixed, &from_transcript, "gemini-4-neon");
    assert_eq!(merged["modelContextWindowSource"]["kind"], "native");
    assert!(!context_usage_display_changed(&mixed, &merged));
}

#[test]
fn agy_claude_native_window_is_not_overwritten_by_transcript_default() {
    // 默认表：第 5 代 Claude 按 agy ACP 实测 1M，旧代 Claude 仍为 200k。
    use super::super::local_store::known_antigravity_context_window as table;
    assert_eq!(table("claude-opus-5-5-high"), Some(1_000_000));
    assert_eq!(table("claude-sonnet-5-5"), Some(1_000_000));
    assert_eq!(table("claude-sonnet-4-6"), Some(200_000));
    assert_eq!(table("claude-3-5-sonnet"), Some(200_000));

    // 执行中收到 ACP 原生容量，记录所属模型。
    let live = normalize_usage_update(&json!({"used": 120_000, "size": 1_000_000})).unwrap();
    let live = merge_token_usage(&Value::Null, &live, "claude-opus-5-5");
    assert_eq!(live["modelContextWindowSource"]["model"], "claude-opus-5-5");

    // 空闲后本地转录同步给出同模型（带思考深度后缀）的不同默认值，仍保留原生 1M。
    let from_transcript = json!({
        "last": { "totalTokens": 130_000 },
        "modelContextWindow": 200_000,
        "modelContextWindowSource": { "kind": "model-default", "key": "claude-opus-5-5-high" },
    });
    let merged = merge_token_usage(&live, &from_transcript, "claude-opus-5-5");
    assert_eq!(merged["modelContextWindow"], 1_000_000);
    assert_eq!(merged["modelContextWindowSource"]["kind"], "native");
    assert_eq!(merged["last"]["totalTokens"], 130_000);

    // 切换到其他模型后，采用新模型的默认值，不沿用旧模型的原生容量。
    let switched = json!({
        "last": { "totalTokens": 10_000 },
        "modelContextWindow": 1_048_576,
        "modelContextWindowSource": { "kind": "model-default", "key": "gemini-4-neon-high" },
    });
    let merged = merge_token_usage(&live, &switched, "gemini-4-neon");
    assert_eq!(merged["modelContextWindow"], 1_048_576);
    assert_eq!(merged["modelContextWindowSource"]["kind"], "model-default");
}

#[test]
fn agy_live_message_timestamps_only_commit_on_completion_and_never_fabricate_on_replay() {
    let mut turn = json!({
        "id": "agy-turn-1",
        "status": "inProgress",
        "turnStartedAtMs": 1_700_000_000_000u64,
        "items": [{
            "id": "agy-turn-1-user",
            "type": "userMessage",
            "content": [{ "type": "text", "text": "查一下" }],
            "sentAtMs": 1_700_000_000_000u64,
        }],
    });

    // 1) 流式首段回复：有 startedAtMs，但未完成前绝不提前写入 sentAtMs。
    let _ = apply_session_update(
        &mut turn,
        &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "先检查" } }),
        1_700_000_001_000,
    );
    assert_eq!(turn["items"][1]["status"], "inProgress");
    assert_eq!(turn["items"][1]["startedAtMs"], 1_700_000_001_000u64);
    assert!(turn["items"][1].get("sentAtMs").is_none());

    // 2) 中途发起工具调用：前序正文转为 completed 并落位 sentAtMs = startedAtMs。
    let _ = apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call-1",
            "kind": "execute",
            "title": "echo ok",
            "status": "in_progress",
        }),
        1_700_000_002_000,
    );
    assert_eq!(turn["items"][1]["status"], "completed");
    assert_eq!(turn["items"][1]["sentAtMs"], 1_700_000_001_000u64);

    // 3) 最终回复流式输出期间无 sentAtMs，轮次收尾后落位为 startedAtMs。
    let _ = apply_session_update(
        &mut turn,
        &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "已完成" } }),
        1_700_000_003_500,
    );
    assert_eq!(turn["items"][3]["status"], "inProgress");
    assert!(turn["items"][3].get("sentAtMs").is_none());

    finalize_turn_items(&mut turn, false, false, 1_700_000_005_000);
    assert_eq!(turn["items"][3]["status"], "completed");
    assert_eq!(turn["items"][3]["sentAtMs"], 1_700_000_003_500u64);
    assert_eq!(turn["items"][3]["completedAtMs"], 1_700_000_005_000u64);

    // 4) ACP session/load 回放不含原生时间戳：即使中途经历工具切换与收尾，也绝不写入回放时钟 now_ms。
    let replayed = collect_replay_turns(
        &[
            json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "历史问题" } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "过渡说明" } }),
            json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "kind": "read", "title": "read", "status": "completed" }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "最终结论" } }),
        ],
        1_799_999_999_000,
    );
    assert_eq!(replayed.len(), 1);
    assert_eq!(replayed[0]["_agyReplayedWithoutTimestamps"], true);
    for item in replayed[0]["items"].as_array().unwrap() {
        assert!(
            item.get("sentAtMs").is_none(),
            "ACP 回放轮次项 {} 不应伪造 sentAtMs",
            item["id"]
        );
    }
}

#[test]
fn acp_error_chunk_splits_into_standalone_error_item_without_merging_into_reply() {
    let mut turn = json!({
        "id": "agy-turn-err-split",
        "status": "inProgress",
        "turnStartedAtMs": 1_700_000_000_000u64,
        "items": [{
            "id": "agy-turn-err-split-user",
            "type": "userMessage",
            "content": [{ "type": "text", "text": "启动多轮subagent" }],
            "sentAtMs": 1_700_000_000_000u64,
        }],
    });

    let _ = apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": {
                "type": "text",
                "text": "\n\n第 1 轮后端与前端双路对抗审查 subagent 已并行启动，等待审查结果返回。"
            }
        }),
        1_700_000_001_000,
    );
    assert_eq!(turn["items"][1]["type"], "agentMessage");
    assert_eq!(turn["items"][1]["status"], "inProgress");

    // 官方 agy acp 将错误步骤包装为 `\n⚠ %s\n` 经 agent_message_chunk 下发：
    // 必须先收尾前序正文并拆出独立 error 项，绝不能拼进上一条回复末尾。
    let err_msg = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
    let err_effect = apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": format!("\n⚠ {err_msg}\n") }
        }),
        1_700_000_460_000,
    );
    assert_eq!(err_effect.closed_items.len(), 1);
    assert_eq!(err_effect.closed_items[0]["id"], "agy-msg-2");
    assert_eq!(err_effect.closed_items[0]["status"], "completed");
    assert_eq!(err_effect.closed_items[0]["sentAtMs"], 1_700_000_001_000u64);
    assert_eq!(
        turn["items"][1]["text"],
        "\n\n第 1 轮后端与前端双路对抗审查 subagent 已并行启动，等待审查结果返回。"
    );
    assert_eq!(err_effect.changed_items.len(), 1);
    assert_eq!(turn["items"][2]["id"], "agy-error-3");
    assert_eq!(turn["items"][2]["type"], "error");
    assert_eq!(turn["items"][2]["source"], "antigravity");
    assert_eq!(turn["items"][2]["message"], err_msg);
    assert_eq!(turn["items"][2]["nativeMessage"], err_msg);
    assert_eq!(turn["items"][2]["recordedAtMs"], 1_700_000_460_000u64);

    // 报错之后若自动重试恢复并产出新正文，须新建独立 agentMessage，且普通正文中的 `⚠` 不得误判为报错帧。
    let _ = apply_session_update(
        &mut turn,
        &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "已恢复，注意：" } }),
        1_700_000_465_000,
    );
    let _ = apply_session_update(
        &mut turn,
        &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "⚠ 请核对代理区域" } }),
        1_700_000_466_000,
    );
    assert_eq!(turn["items"][3]["id"], "agy-msg-4");
    assert_eq!(turn["items"][3]["type"], "agentMessage");
    assert_eq!(turn["items"][3]["text"], "已恢复，注意：⚠ 请核对代理区域");

    // ACP session/load 回放中的错误帧同样拆为独立 error 项，且不伪造 recordedAtMs。
    let replayed = collect_replay_turns(
        &[
            json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "继续" } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "处理中" } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("\n⚠ {err_msg}\n") } }),
        ],
        1_799_999_999_000,
    );
    assert_eq!(replayed[0]["items"][1]["type"], "agentMessage");
    assert_eq!(replayed[0]["items"][1]["text"], "处理中");
    assert_eq!(replayed[0]["items"][2]["type"], "error");
    assert_eq!(replayed[0]["items"][2]["message"], err_msg);
    assert!(replayed[0]["items"][2].get("recordedAtMs").is_none());
}

#[test]
fn edit_file_multi_edits_and_multi_diff_hunks_merge_per_path() {
    // 1) agy 1.5.22 `edit_file` Edits 数组兜底/本地转录投影
    let changes = build_changes_from_tool_input(
        "edit_file",
        &json!({
            "Path": "/repo/src/lib.rs",
            "Edits": [
                { "Target": "let a = 1;\n", "Replacement": "let a = 2;\n" },
                { "Target": "let b = 3;\n", "Replacement": "let b = 4;\n" }
            ]
        }),
    );
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0]["path"], "/repo/src/lib.rs");
    assert_eq!(changes[0]["kind"], "update");
    let diff = changes[0]["diff"].as_str().unwrap();
    assert!(
        diff.contains("-let a = 1;") && diff.contains("+let a = 2;"),
        "{diff}"
    );
    assert!(
        diff.contains("-let b = 3;") && diff.contains("+let b = 4;"),
        "{diff}"
    );

    // 2) agy 1.5.22 ACP `content` 为同一路径下发多个 diff hunk 时须合并为单条路径变更
    let (merged, from_content) = extract_tool_diffs(
        &json!([
            { "type": "diff", "path": "/repo/src/lib.rs", "oldText": "foo\n", "newText": "bar\n" },
            { "type": "diff", "path": "/repo/src/lib.rs", "oldText": "baz\n", "newText": "qux\n" },
            { "type": "diff", "path": "/repo/src/other.rs", "oldText": "x\n", "newText": "y\n" }
        ]),
        &json!([]),
        &json!({ "Path": "/repo/src/lib.rs", "Edits": [] }),
        "edit_file",
    );
    assert!(from_content);
    assert_eq!(merged.len(), 2, "同路径多个 diff hunk 应合并为一条变更");
    assert_eq!(merged[0]["path"], "/repo/src/lib.rs");
    let merged_diff = merged[0]["diff"].as_str().unwrap();
    assert!(
        merged_diff.contains("-foo") && merged_diff.contains("+bar"),
        "{merged_diff}"
    );
    assert!(
        merged_diff.contains("-baz") && merged_diff.contains("+qux"),
        "{merged_diff}"
    );
    assert_eq!(merged[1]["path"], "/repo/src/other.rs");
}

#[test]
fn permission_request_exposes_native_options_and_honors_explicit_option_id() {
    let mapped = map_permission_request(
        "antigravity-t1",
        "req-1",
        &json!({
            "toolCall": {
                "toolCallId": "call-1",
                "kind": "execute",
                "title": "Run git status",
                "rawInput": { "CommandLine": "git status" }
            },
            "options": [
                { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
                { "optionId": "allow_session", "kind": "allow_always", "name": "Allow for this conversation" },
                { "optionId": "allow_rule", "kind": "allow_always", "name": "Always allow git status" },
                { "optionId": "reject_once", "kind": "reject_once", "name": "Deny" }
            ]
        }),
    );
    let native_opts = mapped.elves_request["params"]["nativeOptions"]
        .as_array()
        .expect("应透传 nativeOptions");
    assert_eq!(native_opts.len(), 4);
    assert_eq!(native_opts[1]["optionId"], "allow_session");
    assert_eq!(native_opts[2]["name"], "Always allow git status");

    // 指定第二个 allow_always 的 optionId 时应精确返回该项，而非退回第一个 allow_always。
    let resp = build_permission_response(
        &mapped,
        "approve",
        &json!({ "decision": "acceptForSession", "optionId": "allow_rule" }),
    );
    assert_eq!(resp["outcome"]["outcome"], "selected");
    assert_eq!(resp["outcome"]["optionId"], "allow_rule");

    // 方向冲突时不得误选（例如 decline 带 allow_once 的 optionId）。
    let mismatched = build_permission_response(
        &mapped,
        "approve",
        &json!({ "decision": "decline", "optionId": "allow_once" }),
    );
    assert_eq!(mismatched["outcome"]["optionId"], "reject_once");

    // cancel 必须优先返回 cancelled。
    let cancelled = build_permission_response(
        &mapped,
        "approve",
        &json!({ "decision": "cancel", "optionId": "allow_once" }),
    );
    assert_eq!(cancelled["outcome"]["outcome"], "cancelled");

    // 严禁权限边界越权：accept 携带 allow_always 必须回落到 allow_once；acceptForSession 携带 allow_once 必须回落到 allow_always。
    let escalated_accept = build_permission_response(
        &mapped,
        "approve",
        &json!({ "decision": "accept", "optionId": "allow_session" }),
    );
    assert_eq!(escalated_accept["outcome"]["optionId"], "allow_once");
    let downgraded_session = build_permission_response(
        &mapped,
        "approve",
        &json!({ "decision": "acceptForSession", "optionId": "allow_once" }),
    );
    assert_eq!(downgraded_session["outcome"]["optionId"], "allow_session");

    // reject_always 排在 reject_once 之前且包含重复 optionId 时：去重且 decline 不得静默升级为 reject_always。
    let mapped_reject_order = map_permission_request(
        "antigravity-t1",
        "req-2",
        &json!({
            "toolCall": {
                "toolCallId": "call-2",
                "kind": "execute",
                "title": "Run rm",
                "rawInput": { "CommandLine": "rm -rf tmp" }
            },
            "options": [
                { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
                { "optionId": "allow_once", "kind": "allow_once", "name": "Duplicate" },
                { "optionId": "reject_always", "kind": "reject_always", "name": "Always deny" },
                { "optionId": "reject_once", "kind": "reject_once", "name": "Deny once" }
            ]
        }),
    );
    assert_eq!(
        mapped_reject_order.options.len(),
        3,
        "重复 optionId 必须去重"
    );
    let safe_decline = build_permission_response(
        &mapped_reject_order,
        "approve",
        &json!({ "decision": "decline", "optionId": "reject_always" }),
    );
    assert_eq!(
        safe_decline["outcome"]["optionId"], "reject_once",
        "存在 reject_once 时 decline 不得静默升级为 reject_always"
    );

    // 仅有 allow_always + reject_once（无 allow_once）时，单次 accept 必须取消，绝不得越权落入 allow_always 或误选 reject_once。
    let only_always = map_permission_request(
        "antigravity-t1",
        "req-3",
        &json!({
            "toolCall": { "toolCallId": "call-3", "kind": "execute", "title": "Run cmd" },
            "options": [
                { "optionId": "allow_rule", "kind": "allow_always", "name": "Always allow" },
                { "optionId": "reject_once", "kind": "reject_once", "name": "Deny" }
            ]
        }),
    );
    let blocked_escalation =
        build_permission_response(&only_always, "approve", &json!({ "decision": "accept" }));
    assert_eq!(
        blocked_escalation["outcome"]["outcome"], "cancelled",
        "缺少 allow_once 时 accept 绝不得回退到 allow_always"
    );
    let only_reject = map_permission_request(
        "antigravity-t1",
        "req-4",
        &json!({
            "toolCall": { "toolCallId": "call-4", "kind": "execute", "title": "Run cmd" },
            "options": [
                { "optionId": "reject_once", "kind": "reject_once", "name": "Deny" }
            ]
        }),
    );
    let blocked_wrong_dir =
        build_permission_response(&only_reject, "approve", &json!({ "decision": "accept" }));
    assert_eq!(
        blocked_wrong_dir["outcome"]["outcome"], "cancelled",
        "仅有 reject_once 时 accept 绝不得回退选中 reject_once"
    );

    // OPT-020：显式通过 declineAlways + optionId 选择 reject_always 应精确放行（普通 decline 仍由上方护栏拦住）。
    let explicit_reject_always = build_permission_response(
        &mapped_reject_order,
        "approve",
        &json!({ "decision": "declineAlways", "optionId": "reject_always" }),
    );
    assert_eq!(explicit_reject_always["outcome"]["outcome"], "selected");
    assert_eq!(
        explicit_reject_always["outcome"]["optionId"],
        "reject_always"
    );

    // OPT-020：AGY MCP 工具必须归类为 mcp、不塞入 approvalCommand，并把 autoReview 升级原因译成可读中文。
    let mapped_mcp = map_permission_request(
        "antigravity-t1",
        "req-mcp-1",
        &json!({
            "toolCall": {
                "toolCallId": "call-mcp-1",
                "kind": "execute",
                "name": "call_mcp_tool",
                "title": "MCP Tool mcp-server-tapd__get_bug",
                "rawInput": {
                    "ServerName": "mcp-server-tapd",
                    "ToolName": "get_bug",
                    "Arguments": { "id": "12345" }
                }
            },
            "options": [
                { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
                { "optionId": "reject_once", "kind": "reject_once", "name": "Deny" }
            ],
            "_meta": {
                "antigravity": {
                    "autoReview": {
                        "decision": "escalated",
                        "mode": "auto",
                        "trigger": { "type": "default_grant", "detail": "call_mcp_tool(get_bug)" }
                    }
                }
            }
        }),
    );
    assert_eq!(
        mapped_mcp.elves_request["params"]["approvalCategory"],
        "mcp"
    );
    assert_eq!(
        mapped_mcp.elves_request["params"]["approvalTitle"],
        "允许调用 mcp-server-tapd / get_bug？"
    );
    assert!(
        mapped_mcp.elves_request["params"]
            .get("approvalCommand")
            .is_none(),
        "MCP 工具审批不得塞入终端命令框"
    );
    assert_eq!(mapped_mcp.elves_request["params"]["riskLevel"], "high");
    let desc = mapped_mcp.elves_request["params"]["approvalDescription"]
        .as_str()
        .expect("autoReview 升级审批应产出中文原因说明");
    assert!(
        desc.contains("自动模式") && !desc.contains("default_grant"),
        "应翻译为面向用户的中文说明，不裸露内部 trigger.type：{desc}"
    );
}

#[test]
fn multi_hunk_diff_overflow_clears_entire_diff_and_advances_line_starts_monotonically() {
    // 1) 单 hunk 超 512 KiB 时，即使同文件另有 1 行小修改，也不得产出残缺 diff。
    let huge = "a".repeat(MAX_PROJECTED_DIFF_BYTES + 1024);
    let (overflow_first, _) = extract_tool_diffs(
        &json!([
            { "type": "diff", "path": "/repo/big.txt", "oldText": "old", "newText": huge },
            { "type": "diff", "path": "/repo/big.txt", "oldText": "x", "newText": "y" }
        ]),
        &Value::Null,
        &json!({ "Path": "/repo/big.txt", "Edits": [] }),
        "edit_file",
    );
    assert_eq!(
        overflow_first[0]["diff"], "",
        "首 hunk 超限时整文件 diff 必须安全置空"
    );

    let (overflow_second, _) = extract_tool_diffs(
        &json!([
            { "type": "diff", "path": "/repo/big.txt", "oldText": "x", "newText": "y" },
            { "type": "diff", "path": "/repo/big.txt", "oldText": "old", "newText": huge }
        ]),
        &Value::Null,
        &json!({ "Path": "/repo/big.txt", "Edits": [] }),
        "edit_file",
    );
    assert_eq!(
        overflow_second[0]["diff"], "",
        "后续 hunk 超限时整文件 diff 必须安全置空"
    );

    let edits_overflow = build_changes_from_tool_input(
        "edit_file",
        &json!({
            "Path": "/repo/big.txt",
            "Edits": [
                { "Target": "x", "Replacement": "y" },
                { "Target": "old", "Replacement": huge }
            ]
        }),
    );
    assert_eq!(
        edits_overflow[0]["diff"], "",
        "Edits 任一 hunk 超限时 diff 必须安全置空"
    );

    // 2) 同文件多段 edit_file 合成基准行号必须单调递增并保留至少 1 行未触及间隔，避免跨 hunk 抵消。
    let edits_multi = build_changes_from_tool_input(
        "edit_file",
        &json!({
            "Path": "/repo/src/a.rs",
            "Edits": [
                { "Target": "a", "Replacement": "a\nx" },
                { "Target": "x", "Replacement": "" }
            ]
        }),
    );
    let diff_str = edits_multi[0]["diff"].as_str().unwrap();
    let headers: Vec<&str> = diff_str.lines().filter(|l| l.starts_with("@@ ")).collect();
    assert_eq!(headers.len(), 2, "{diff_str}");
    assert!(headers[0].starts_with("@@ -1,"), "{headers:?}");
    assert!(
        headers[1].starts_with("@@ -3,"),
        "第二个 hunk 行号必须预留 1 行未触及原始行间隔：{headers:?}"
    );

    // 3) 失败/中断的多段 edit_file（仅提供 Edits 数组）降级为 dynamicToolCall 时必须保留 edit_file 工具名并归一化路径。
    let failed_edit = project_tool_call(
        "agy-tool-edit-fail",
        None,
        &json!({
            "toolCallId": "edit-fail",
            "kind": "edit",
            "title": "File /E:/repo/src/a.rs",
            "status": "failed",
            "rawInput": {
                "Path": "/E:/repo/src/a.rs",
                "Edits": [{ "Target": "old", "Replacement": "new" }]
            }
        }),
        1000,
    );
    assert_eq!(failed_edit["type"], "dynamicToolCall");
    assert_eq!(failed_edit["tool"], "edit_file");
    assert_eq!(failed_edit["arguments"]["Path"], r"E:\repo\src\a.rs");
}

#[test]
fn run_workflow_emits_related_threads_changed_on_in_progress_and_terminal_transitions() {
    let mut turn = json!({ "id": "turn-1", "items": [] });
    let start_effect = apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "wf-1",
            "title": "run_workflow",
            "status": "in_progress",
            "rawInput": { "Description": "fan out" }
        }),
        1000,
    );
    assert!(
        start_effect.related_threads_changed,
        "run_workflow 进入 inProgress 时必须发出 related_threads_changed"
    );
    let dup_effect = apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "wf-1",
            "title": "run_workflow",
            "status": "in_progress"
        }),
        1100,
    );
    assert!(
        !dup_effect.related_threads_changed,
        "run_workflow 同状态重复更新不重复刷屏"
    );
    let fail_effect = apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "wf-1",
            "title": "run_workflow",
            "status": "failed"
        }),
        1200,
    );
    assert!(
        fail_effect.related_threads_changed,
        "run_workflow 转为 failed 终态时也必须发出 related_threads_changed"
    );
}

#[test]
fn normalize_available_commands_filters_goal_compact_and_fork() {
    let out = normalize_available_commands(&[
        json!({ "name": "goal", "description": "Set goal" }),
        json!({ "name": "compact", "description": "Compact context" }),
        json!({ "name": "/fork", "description": "Fork chat" }),
        json!({ "name": "FORK", "description": "Fork chat uppercase" }),
        json!({ "name": "review", "description": "Code review", "input": { "hint": "[path]" } }),
    ]);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0]["name"], "review");
    assert_eq!(out[0]["argumentHint"], "[path]");
}

#[test]
fn agy_prompt_summary_bills_current_turn_and_session_uniformly() {
    // 用户要求（2026-12-09）：已完成轮次保留单轮 ACP prompt 汇总时，本轮分项/本轮合计与整会话累计统一计价，
    // 阶梯价型号缺单次上下文时回退按基础档估算，不再让弹窗标题退化或金额显示为 —。
    let turns = vec![json!({
        "id": "t-prompt",
        "status": "completed",
        "_acpUsage": {
            "inputTokens": 10,
            "cachedReadTokens": 30,
            "outputTokens": 2,
            "thoughtTokens": 1,
            "totalTokens": 42,
            "source": "prompt",
            "promptScope": "single",
            "model": "gemini-4-neon-high"
        }
    })];
    let raw = compute_session_metrics(&turns, &Value::Null, "gemini-4-neon-high", 10_000);
    let tiered_prices = json!({
        "gemini-4-neon": {
            "input_cost_per_token": 1.0,
            "input_cost_per_token_above_200k_tokens": 2.0,
            "output_cost_per_token": 2.0,
            "cache_read_input_token_cost": 0.5
        }
    });
    let billed = crate::session_metrics_cost::with_prices(raw, &tiered_prices);
    assert_eq!(billed["billing"]["models"], json!(["gemini-4-neon"]));
    assert_eq!(billed["billing"]["totalTokens"], 42);
    assert_eq!(billed["billing"]["totalCostUsd"].as_f64(), Some(29.0));
    assert_eq!(
        billed["billing"]["sessionTotalCostUsd"].as_f64(),
        Some(29.0)
    );
    let rows = billed["billing"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(
        rows[0],
        json!({"kind": "input", "tokens": 10, "costUsd": 10.0})
    );
    assert_eq!(
        rows[1],
        json!({"kind": "output", "tokens": 2, "costUsd": 4.0})
    );
    assert_eq!(
        rows[2],
        json!({"kind": "cacheRead", "tokens": 30, "costUsd": 15.0})
    );

    // 未确认单轮范围（promptScope != "single"）时仍不猜测本轮与整会话费用。
    let mut unknown_scope = turns;
    unknown_scope[0]["_acpUsage"]["promptScope"] = json!("unknown");
    let unknown_raw =
        compute_session_metrics(&unknown_scope, &Value::Null, "gemini-4-neon-high", 10_000);
    let unknown_billed = crate::session_metrics_cost::with_prices(unknown_raw, &tiered_prices);
    assert!(
        unknown_billed["billing"]["models"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(unknown_billed["billing"]["totalCostUsd"].is_null());
    assert!(unknown_billed["billing"]["sessionTotalCostUsd"].is_null());
}
