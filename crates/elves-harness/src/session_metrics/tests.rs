use super::*;
use std::io::Write;

fn request(id: &str, input: u64, output: u64) -> Value {
    json!({"type":"assistant","timestampMs":2000,
        "message":{"id":id,"model":"native-model","usage":{
            "input_tokens":input,"output_tokens":output,"cache_read_input_tokens":20,
            "cache_creation_input_tokens":30}}})
}

fn turn(id: &str) -> Value {
    json!({"id":id,"turnStartedAtMs":1000,"turnCompletedAtMs":3000,
        "items":[{"type":"userMessage"}]})
}

#[test]
fn session_fee_long_claude_history_reprices_without_guessing_or_counting_duplicates() {
    let mut reqs = serde_json::Map::new();
    let mut expected = 0;
    for i in 0..billing::MAX_PARTS + 5 {
        let n = if i % 2 == 0 { 20 } else { 1001 };
        let part = billing::responses_part(
            "model",
            &json!({"input_tokens":n,"cached_input_tokens":2,"output_tokens":1}),
            false,
            &Value::Null,
        );
        reqs.insert(
            i.to_string(),
            json!({"inputTokens":n,"outputTokens":1,"steps":1,"billingParts":[part]}),
        );
        expected += n + 1;
    }
    let saved = json!({"id":"t","items":[{"type":"userMessage"}],"_metricsRequests":reqs});
    let other =
        json!({"_metricsRetired":true,"_metricsRequests":{"0":saved["_metricsRequests"]["0"]}});
    let data = claude(&[saved, other]);
    assert_eq!(data["totalTokens"], expected);
    let cheap = json!({"model":{"input_cost_per_token":1.0,"input_cost_per_token_above_1k_tokens":2.0,
        "cache_read_input_token_cost":0.25,"output_cost_per_token":3.0}});
    let count = (billing::MAX_PARTS + 5) as u64;
    let cost = (count.div_ceil(2) as f64) * 21.5 + ((count / 2) as f64) * 2001.5;
    let billed = billing::with_prices(data.clone(), &cheap);
    assert_eq!(billed["billing"]["sessionTotalCostUsd"], cost);
    assert!(billed.get("_sessionFeeBook").is_none());
    assert!(billing::with_prices(data, &json!({}))["billing"]["sessionTotalCostUsd"].is_null());
}

#[test]
fn session_fee_legacy_claude_v2_only_restores_same_native_request() {
    let part = billing::responses_part(
        "model",
        &json!({"input_tokens":10,"cached_input_tokens":5,"output_tokens":2}),
        false,
        &Value::Null,
    );
    let native = json!({"a":{"inputTokens":10,"outputTokens":2,"billingParts":[part]}});
    let mut legacy =
        json!({"_metricsVersion":2,"_metricsRequests":{"a":{"inputTokens":10,"outputTokens":2}}});
    assert!(!claude_billing_checked(&legacy));
    let mut live = legacy.clone();
    live["_metricsRequests"]["a"]["outputTokens"] = json!(3);
    restore_claude_billing(&mut live, &native);
    assert!(live["_metricsRequests"]["a"]["billingParts"].is_null());
    restore_claude_billing(&mut legacy, &native);
    assert!(claude_billing_checked(&legacy));
    assert_eq!(
        billing::parts_total(&legacy["_metricsRequests"]["a"]["billingParts"]),
        Some(12)
    );
}

#[test]
#[ignore = "只读指定 Elves Claude 会话用量副本和本地价格表，不启动 CLI"]
fn replay_session_fee_claude() {
    let read = |key| {
        serde_json::from_reader::<_, Value>(File::open(std::env::var_os(key).unwrap()).unwrap())
            .unwrap()
    };
    let turns = read("ELVES_REPLAY_CLAUDE_TURNS");
    let value = claude(turns.as_array().unwrap());
    let bill = billing::with_prices(value, &read("ELVES_REPLAY_PRICES")["models"]);
    assert!(bill["billing"]["sessionTotalCostUsd"].is_number());
    println!(
        "Claude total={} usd={}",
        bill["totalTokens"], bill["billing"]["sessionTotalCostUsd"]
    );
}

#[test]
fn generation_timing_counts_only_output_spans_and_rejects_unknown_clock_and_scope() {
    use crate::generation_metrics::GenerationTiming;
    let mut timing = GenerationTiming::new("turn");
    assert_eq!(timing.duration(), None);
    timing.token(1000);
    assert_eq!(timing.duration(), Some(0));
    timing.token(1500);
    timing.boundary();
    timing.token(50000);
    timing.token(50020);
    assert_eq!(timing.duration(), Some(520));
    let saved = serde_json::to_value(&timing).unwrap();
    let mut recovered: GenerationTiming = serde_json::from_value(saved).unwrap();
    recovered.disconnect();
    assert_eq!(recovered.duration(), None);
    timing.finish();
    timing.token(999999);
    timing.disconnect();
    assert_eq!(timing.duration(), Some(520));
    let mut wrong = json!({"turnId":"next"});
    timing.apply(&mut wrong);
    assert!(wrong["generationDurationMs"].is_null());
    let mut backwards = GenerationTiming::new("turn");
    backwards.token(3000);
    backwards.token(2000);
    backwards.finish();
    assert_eq!(backwards.duration(), None);
}

#[test]
fn generation_timing_only_changes_visible_duration_not_request_speed() {
    use crate::generation_metrics::GenerationTiming;
    let mut timing = GenerationTiming::new("turn");
    timing.token(1_000);
    timing.token(2_000);
    timing.boundary();
    // 新的可见区间已持续 10s，但详情仍只计已封口的 1s，不动独立结算的请求速度。
    timing.token(50_000);
    timing.token(60_000);
    let mut metrics = json!({"turnId":"turn","outputTokens":100,"tokensPerSecond":5.0});
    timing.apply(&mut metrics);
    assert_eq!(metrics["generationDurationMs"], 1_000);
    assert_eq!(metrics["tokensPerSecond"], 5.0);

    // 单帧产生 0ms 可见耗时，不覆盖已有请求速度。
    let mut zero_timing = GenerationTiming::new("turn");
    zero_timing.token(1_000);
    zero_timing.finish();
    let mut preserved = json!({"turnId":"turn","outputTokens":100,"tokensPerSecond":12.5});
    zero_timing.apply(&mut preserved);
    assert_eq!(preserved["generationDurationMs"], 0);
    assert_eq!(preserved["tokensPerSecond"], 12.5);

    // R1-P1-1：第 1 步单分片封口（completed_ms=0）后第 2 步正在流式输出 5000ms 未结算，
    // 弹窗生成耗时保持已封口的 0ms，不得拿第 2 步的流式区间替换已结算请求的分母。
    let mut single_chunk_then_stream = GenerationTiming::new("turn");
    single_chunk_then_stream.token(1_000);
    single_chunk_then_stream.boundary();
    single_chunk_then_stream.token(10_000);
    single_chunk_then_stream.token(15_000);
    let mut m1 = json!({"turnId":"turn","outputTokens":50,"tokensPerSecond":25.0});
    single_chunk_then_stream.apply(&mut m1);
    assert_eq!(m1["generationDurationMs"], 0);
    assert_eq!(m1["tokensPerSecond"], 25.0);

    // R1-P1-1：第 1 步纯工具无文本分片（segments=0）后第 2 步流式 5000ms 未结算，
    // 无已封口段时不展示生成耗时，同样保留独立取得的请求速度。
    let mut tool_only_then_stream = GenerationTiming::new("turn");
    tool_only_then_stream.token(10_000);
    tool_only_then_stream.token(15_000);
    let mut m2 = json!({"turnId":"turn","outputTokens":50,"tokensPerSecond":25.0});
    tool_only_then_stream.apply(&mut m2);
    assert!(m2["generationDurationMs"].is_null());
    assert_eq!(m2["tokensPerSecond"], 25.0);
}

#[test]
fn request_speed_starts_at_first_settlement_and_weights_by_request_time() {
    let mut totals = crate::request_metrics::RequestTotals::default();
    let mut metrics = json!({"turnId":"turn","outputTokens":3000});
    totals.apply(&mut metrics);
    assert!(metrics["tokensPerSecond"].is_null());
    totals.add(40, 10_000, 1).unwrap();
    totals.apply(&mut metrics);
    assert_eq!(metrics["tokensPerSecond"], 4000.0, "不按快慢排除真实短请求");
    assert!(totals.add(500, 0, 1).is_none());
    totals.add(60, 990_000, 1).unwrap();
    totals.apply(&mut metrics);
    assert_eq!(metrics["tokensPerSecond"], 100.0);
    assert_eq!(metrics["timedOutputTokens"], 100);
    assert_eq!(metrics["requestDurationMs"], 1000.0);
    assert_eq!(metrics["timedRequests"], 2);
}

#[test]
#[ignore = "显式指定原生转录、线程、轮次，仅读取同响应的代理摘要回放"]
fn replay_codex_request_metrics() {
    let path = PathBuf::from(std::env::var_os("ELVES_REPLAY_ROLLOUT").unwrap());
    let thread = std::env::var("ELVES_REPLAY_THREAD").unwrap();
    let turn = std::env::var("ELVES_REPLAY_TURN").unwrap();
    use std::io::{BufRead, BufReader};
    let mut parser = CodexMetrics::default();
    for l in BufReader::new(File::open(path).unwrap()).lines() {
        let line = l.unwrap();
        parser.consume(line.as_bytes());
        if parser.turn_id == turn && parser.ended.is_some() {
            break;
        }
    }
    assert_eq!(parser.turn_id, turn);
    assert_eq!(parser.response_thread.as_deref(), Some(thread.as_str()));
    assert!(!parser.response_ambiguous);
    assert!(!parser.response_outputs.is_empty());
    let matched = crate::proxy_log::matched_request_timing_rows(
        &crate::proxy_log::default_log_path(),
        &thread,
        &turn,
        &parser.response_outputs,
    )
    .unwrap_or_default();
    let mut totals = crate::request_metrics::RequestTotals::default();
    assert!(matched.len() <= parser.response_outputs.len());
    for &(out, ms, first_ms) in matched.values() {
        totals
            .add_with_first_token(out, ms * 1000, first_ms.map(|v| v * 1000), 1)
            .unwrap();
    }
    let mut metrics = json!({});
    totals.apply(&mut metrics);
    assert_eq!(
        metrics.get("tokensPerSecond").is_some(),
        !matched.is_empty()
    );
    println!(
        "rolloutRequests={} rolloutOutput={} proxyMatches={} {metrics}",
        parser.response_outputs.len(),
        parser.output,
        matched.len()
    );
}

#[test]
fn claude_speed_requires_native_result_even_after_all_visible_output_is_settled() {
    let mut live = json!({"id":"t1","status":"inProgress","turnStartedAtMs":1_000,
        "_nativeUserId":"u1","items":[{"type":"userMessage"}]});
    observe_claude(&mut live, &request("req-1", 100, 400));
    observe_claude(&mut live, &request("req-2", 100, 300));
    observe_claude(&mut live, &request("req-3", 100, 600));
    let mut turns = vec![live];
    // 可见区间并不等于 API 请求耗时；未收到本轮原生结果时保持未知。
    let partial = json!({"session_id":"s1","messages":[
        {"message_id":"req-1","duration_ms":4_000},
        {"message_id":"req-2","duration_ms":0}
    ]});
    observe_claude_generation_timings(&mut turns, &partial, "s1");
    let mid = claude_at(&turns, Some(20_000));
    assert!(mid["generationDurationMs"].is_null());
    assert!(mid["tokensPerSecond"].is_null());

    // 生成时间 10s 仍不能当分母；三条真实请求合计 1300 输出，整轮 API 时间 20s。
    let done = json!({"session_id":"s1","messages":[
        {"message_id":"req-1","duration_ms":4_000},
        {"message_id":"req-2","duration_ms":0},
        {"message_id":"req-3","duration_ms":6_000}
    ]});
    observe_claude_generation_timings(&mut turns, &done, "s1");
    assert!(claude_at(&turns, Some(20_000))["tokensPerSecond"].is_null());
    let receipt = json!({"session_id":"s1","user_id":"u1","message_ids":["req-1","req-2","req-3"],"duration_ms":20_000});
    let (i, ms) = claude_api_timing_update(&turns, &receipt, "s1").unwrap();
    turns[i]["_metricsLlmDurationMs"] = json!(ms);
    let finished = claude_at(&turns, Some(20_000));
    assert_eq!(finished["generationDurationMs"], 10_000);
    assert_eq!(finished["tokensPerSecond"], 65.0);
    assert_eq!(
        finished["avgTokensPerSecond"], 65.0,
        "单轮有效时同样输出平均速度"
    );
    assert_eq!(finished["avgSpeedTurns"], 1);
}

#[test]
fn claude_session_average_speed_uses_arithmetic_mean_of_valid_active_turns() {
    let mut t1 = json!({"id":"t1","status":"completed","turnStartedAtMs":1_000,
        "_nativeUserId":"u1","items":[{"type":"userMessage"}]});
    observe_claude(&mut t1, &request("req-1", 100, 1_000));
    t1["_metricsLlmDurationMs"] = json!(10_000); // 100 tk/s

    let mut t2 = json!({"id":"t2","status":"completed","turnStartedAtMs":20_000,
        "_nativeUserId":"u2","items":[{"type":"userMessage"}]});
    observe_claude(&mut t2, &request("req-2", 100, 50));
    t2["_metricsLlmDurationMs"] = json!(2_500); // 20 tk/s

    let mut zero_out = json!({"id":"t-zero","status":"completed","turnStartedAtMs":25_000,
        "_nativeUserId":"uz","items":[{"type":"userMessage"}]});
    observe_claude(&mut zero_out, &request("req-z", 100, 0));
    zero_out["_metricsLlmDurationMs"] = json!(1_000);

    let mut failed = json!({"id":"t3","status":"failed","turnStartedAtMs":30_000,
        "_nativeUserId":"u3","items":[{"type":"userMessage"}]});
    observe_claude(&mut failed, &request("req-3", 100, 500));
    failed["_metricsLlmDurationMs"] = json!(1_000);

    let mut retired = json!({"id":"t-old","status":"completed","_metricsRetired":true,
        "_nativeUserId":"u0","items":[{"type":"userMessage"}]});
    observe_claude(&mut retired, &request("req-0", 100, 9_000));
    retired["_metricsLlmDurationMs"] = json!(1_000);

    // 算术平均 = (100 + 20) / 2 = 60 tk/s（若按加权则为 1050 / 12.5 = 84 tk/s），排除 0 输出、失败与已退役轮。
    let metrics = claude_at(&[retired, t1, t2, zero_out, failed], None);
    assert!(
        metrics["tokensPerSecond"].is_null(),
        "最新轮失败不输出本轮输出速度"
    );
    assert_eq!(metrics["avgTokensPerSecond"], 60.0);
    assert_eq!(metrics["avgSpeedTurns"], 2);
}

#[test]
fn codex_rollout_timing_context_handles_pagination_aborted_and_ambiguous_turns() {
    let mut parser = CodexMetrics::default();
    parser.consume(br#"{"type":"session_meta","payload":{"id":"th-1","history_base":{"thread_id":"00000000-0000-4000-8000-000000000001","end_byte_offset":100,"end_ordinal_exclusive":5}}}"#);
    parser.consume(br#"{"type":"event_msg","timestamp":"2026-12-10T00:00:01Z","payload":{"type":"task_started","turn_id":"t1"}}"#);
    parser.consume(br#"{"type":"token_usage_record","payload":{"thread_id":"th-1","turn_id":"t1","response_id":"r1","usage":{"output_tokens":100}}}"#);
    parser.consume(br#"{"type":"event_msg","timestamp":"2026-12-10T00:00:02Z","payload":{"type":"task_complete","turn_id":"t1"}}"#);
    parser.consume(br#"{"type":"event_msg","timestamp":"2026-12-10T00:00:03Z","payload":{"type":"task_started","turn_id":"t2"}}"#);
    parser.consume(br#"{"type":"token_usage_record","payload":{"thread_id":"th-1","turn_id":"t2","response_id":"r2","usage":{"output_tokens":200}}}"#);
    parser.consume(br#"{"type":"event_msg","timestamp":"2026-12-10T00:00:04Z","payload":{"type":"turn_aborted","turn_id":"t2"}}"#);
    parser.consume(br#"{"type":"event_msg","timestamp":"2026-12-10T00:00:05Z","payload":{"type":"task_started","turn_id":"t3"}}"#);
    parser.consume(br#"{"type":"token_usage_record","payload":{"thread_id":"th-1","turn_id":"t3","response_id":"r3","usage":{"output_tokens":300}}}"#);
    parser.consume(br#"{"type":"token_usage_record","payload":{"thread_id":"th-other","turn_id":"t3","response_id":"r4","usage":{"output_tokens":400}}}"#);
    let ctx = parser.timing_context("th-1");
    assert!(
        ctx.allowed_turns.is_none(),
        "含 history_base 跨分页 rollout 不以末页 seen_turns 截断前段历史轮"
    );
    assert!(ctx.witnesses_by_turn.contains_key("t1"));
    assert!(ctx.witnesses_by_turn.contains_key("t2"));
    assert!(
        !ctx.witnesses_by_turn.contains_key("t3"),
        "跨线程冲突轮不保留 witness"
    );
    assert!(
        ctx.excluded_turns.contains("t3"),
        "响应归属歧义轮必须进入 excluded_turns 防止绕过"
    );
    assert!(
        ctx.excluded_from_avg.contains("t2"),
        "turn_aborted 轮不计入平均速度"
    );
}

#[test]
fn claude_visible_duration_and_live_wall_clock_never_supply_request_speed() {
    let mut live = json!({"id":"t1","status":"inProgress","turnStartedAtMs":1_000,
        "_nativeUserId":"u1","items":[{"type":"userMessage"}]});
    observe_claude(&mut live, &request("req-1", 100, 50));
    // 运行中 durationMs 随墙钟推进。
    let fallback = claude_at(&[live.clone()], Some(61_000));
    assert_eq!(fallback["durationMs"], 60_000);
    assert!(fallback["tokensPerSecond"].is_null());

    // R1-P1-3：已结束/中断但缺终态时间戳的旧轮次，即使传入 live_now_ms 也绝不能覆写为墙钟。
    let mut stopped = live.clone();
    stopped["status"] = json!("interrupted");
    let stopped_metrics = claude_at(&[stopped], Some(999_000));
    assert_eq!(stopped_metrics["durationMs"], 1_000);

    // 可显示 500ms 的生成耗时，但不能拿它算速度。
    let receipt = json!({"session_id":"s1","messages":[{"message_id":"req-1","duration_ms":500}]});
    let mut with_gen = vec![live];
    observe_claude_generation_timings(&mut with_gen, &receipt, "s1");
    let upgraded = claude_at(&with_gen, Some(61_000));
    assert_eq!(upgraded["durationMs"], 60_000);
    assert_eq!(upgraded["generationDurationMs"], 500);
    assert!(upgraded["tokensPerSecond"].is_null());
}

#[test]
fn codex_live_duration_requires_active_turn_and_never_invents_speed() {
    // R1-P1-5：Codex rollout 主会话仅在 live_turn 匹配且未 ended 时推进墙钟；崩溃残留（None）绝不误算。
    let mut parser = CodexMetrics::default();
    parser.consume(br#"{"type":"event_msg","timestamp":"1970-01-01T00:00:01Z","payload":{"type":"task_started","turn_id":"t-live"}}"#);
    parser.consume(br#"{"type":"event_msg","timestamp":"1970-01-01T00:00:03Z","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":150},"last_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":50,"total_tokens":150}}}}"#);
    let crashed = parser.value_with_first_token_at(None, None);
    assert_eq!(crashed["durationMs"], 2_000);
    assert!(crashed["tokensPerSecond"].is_null());
    let live = parser.value_with_first_token_at(None, Some(&("t-live".into(), 61_000)));
    assert_eq!(live["durationMs"], 60_000);
    assert!(live["tokensPerSecond"].is_null(), "墙钟不是请求时间");

    // Codex 临时侧边仅在 live_now_ms=Some 且 status==inProgress 时推进墙钟。
    let mut side = CodexSideMetrics::default();
    side.observe("st1", &json!({"total":{"totalTokens":150},"last":{"inputTokens":100,"cachedInputTokens":0,"outputTokens":50,"totalTokens":150}}), "gpt-5", 3_000, true);
    let turns = vec![json!({"id":"st1","status":"inProgress","turnStartedAtMs":1_000})];
    let side_live = side.value_at(&turns, None, Some(61_000));
    assert_eq!(side_live["durationMs"], 60_000);
    assert!(side_live["tokensPerSecond"].is_null());
    let side_idle = side.value_at(&turns, None, None);
    assert_eq!(side_idle["durationMs"], 2_000);
}

#[test]
fn generation_timing_claude_requires_each_native_response_and_survives_history_refresh() {
    let mut current = turn("web-turn");
    current["_nativeUserId"] = json!("native-user");
    observe_claude(&mut current, &request("request-a", 10, 1));
    observe_claude(&mut current, &request("request-b", 20, 2));
    let mut turns = vec![current];
    let partial =
        json!({"session_id":"session","messages":[{"message_id":"request-a","duration_ms":137}]});
    observe_claude_generation_timings(&mut turns, &partial, "other");
    assert!(claude(&turns)["generationDurationMs"].is_null());
    observe_claude_generation_timings(&mut turns, &partial, "session");
    assert!(claude(&turns)["generationDurationMs"].is_null());
    let final_receipt = json!({"session_id":"session","messages":[{"message_id":"request-a","duration_ms":137},
        {"message_id":"request-b","duration_ms":63},{"message_id":"unrelated","duration_ms":9999}]});
    observe_claude_generation_timings(&mut turns, &final_receipt, "session");
    assert_eq!(claude(&turns)["generationDurationMs"], 200);
    observe_claude_generation_timings(&mut turns, &final_receipt, "session");
    assert_eq!(claude(&turns)["generationDurationMs"], 200);
    let mut refreshed = turns.clone();
    refreshed[0]
        .as_object_mut()
        .unwrap()
        .remove("_metricsGenerationRequests");
    retain_claude_generation_timings(&mut refreshed, &turns);
    assert_eq!(claude(&refreshed)["generationDurationMs"], 200);
    observe_claude(&mut refreshed[0], &request("request-c", 1, 1));
    assert!(claude(&refreshed)["generationDurationMs"].is_null());
}

fn event(kind: &str, at: &str, fields: Value) -> Value {
    let mut payload = fields;
    payload["type"] = json!(kind);
    json!({"type":"event_msg","timestamp":at,"payload":payload})
}

fn usage(total: u64, last: u64) -> Value {
    event(
        "token_count",
        "2026-11-13T00:00:02Z",
        json!({"info":{"total_token_usage":{"total_tokens":total},
            "last_token_usage":{"total_tokens":last,"input_tokens":last-20,"output_tokens":20,
                "cached_input_tokens":(last-20)/2}}}),
    )
}

#[test]
fn session_metrics_llm_duration_needs_the_same_session_user_and_complete_request_set() {
    let mut turn = turn("web-id");
    turn["_nativeUserId"] = json!("native-user");
    observe_claude(&mut turn, &request("message-a", 10, 1));
    observe_claude(&mut turn, &request("message-b", 20, 2));
    let receipt = json!({"session_id":"session","user_id":"native-user","duration_ms":137,
        "message_ids":["message-b","message-a"]});
    let apply = |old: &[Value], receipt: &Value, session: &str, t: &Value| {
        let mut current = vec![t.clone()];
        retain_claude_api_timings(&mut current, old);
        if let Some((index, ms)) = claude_api_timing_update(&current, receipt, session) {
            current[index]["_metricsLlmDurationMs"] = json!(ms);
        }
        current
    };
    let ok = apply(&[], &receipt, "session", &turn);
    assert_eq!(claude(&ok)["llmDurationMs"], 137);
    assert_eq!(claude_api_timing_update(&ok, &receipt, "session"), None);
    assert_eq!(
        claude(&apply(&ok, &Value::Null, "session", &turn))["llmDurationMs"],
        137
    );
    assert!(claude(&apply(&[], &receipt, "other", &turn))["llmDurationMs"].is_null());
    for (key, value) in [
        ("user_id", json!("other")),
        ("message_ids", json!(["message-b"])),
        ("message_ids", json!(["message-a", "message-a"])),
        ("duration_ms", json!(-1)),
    ] {
        let mut bad = receipt.clone();
        bad[key] = value;
        assert!(claude(&apply(&[], &bad, "session", &turn))["llmDurationMs"].is_null());
    }
    observe_claude(&mut turn, &request("new-message", 30, 3));
    assert!(claude(&apply(&ok, &receipt, "session", &turn))["llmDurationMs"].is_null());
}

#[test]
fn session_metrics_claude_cache_ttl_comes_from_native_usage_and_replay_does_not_extend_it() {
    let mut current = turn("cache");
    let mut row = request("cache-request", 100, 40);
    row["message"]["model"] = json!("claude-haiku-5-5");
    row["message"]["usage"]["cache_creation"] = json!({"ephemeral_1h_input_tokens":30});
    observe_claude(&mut current, &row);
    let first = claude(&[current.clone()]);
    assert_eq!(first["cacheExpiresAtMs"], 2000 + 3_600_000);
    assert_eq!(first["cacheExpirySource"], "response");
    row["timestampMs"] = json!(100_000);
    observe_claude(&mut current, &row);
    let replay = claude(&[current]);
    assert_eq!(replay["cacheExpiresAtMs"], first["cacheExpiresAtMs"]);
    assert_eq!(
        replay["cacheRemainingMs"], 0,
        "旧记录已过期，不能因读取旧历史重新激活缓存"
    );
}

#[test]
fn session_metrics_old_proxy_observation_cannot_override_another_turn_model_or_new_native_response()
{
    let mut snapshot = SessionCacheExpiry {
        expiry: None,
        model: "gpt-6.1-sol".into(),
        turn_id: Some("turn".into()),
        completed_at_ms: 1000,
    };
    assert!(proxy_cache_matches(
        &json!({"turnId":"turn","cacheModel":"gpt-6.1-sol"}),
        &snapshot
    ));
    assert!(!proxy_cache_matches(
        &json!({"turnId":"next","cacheModel":"gpt-6.1-sol"}),
        &snapshot
    ));
    assert!(!proxy_cache_matches(
        &json!({"turnId":"turn","cacheModel":"claude-haiku-5-5"}),
        &snapshot
    ));
    snapshot.turn_id = None;
    assert!(!proxy_cache_matches(
        &json!({"cacheModel":"gpt-6.1-sol","cacheObservedAtMs":2000}),
        &snapshot
    ));
    snapshot.turn_id = Some("turn".into());
    assert!(!proxy_cache_matches(
        &json!({"turnId":"turn","cacheModel":"gpt-6.1-sol",
        "cacheObservedAtMs":2000,"cacheExpirySource":"response"}),
        &snapshot
    ));
}

#[test]
fn session_metrics_claude_new_unknown_cache_result_does_not_inherit_an_old_models_ttl() {
    let mut previous = turn("previous");
    let mut row = request("previous-request", 100, 40);
    row["message"]["usage"]["cache_creation"] = json!({"ephemeral_1h_input_tokens":30});
    observe_claude(&mut previous, &row);
    let mut current = turn("new-model");
    row["message"]["id"] = json!("new-request");
    row["message"]["usage"]
        .as_object_mut()
        .unwrap()
        .remove("cache_creation");
    row["timestampMs"] = json!(3000);
    observe_claude(&mut current, &row);
    assert!(claude(&[previous, current])["cacheExpiresAtMs"].is_null());
}

#[test]
fn session_metrics_codex_native_model_default_and_request_hint_keep_original_timestamp() {
    let mut parser = CodexMetrics::default();
    parser.consume(
        json!({"type":"turn_context","payload":{"model":"gpt-6.1-sol"}})
            .to_string()
            .as_bytes(),
    );
    let row = usage(2000, 1400);
    parser.consume(row.to_string().as_bytes());
    let at = timestamp(&row["timestamp"]).unwrap();
    assert_eq!(parser.value()["cacheExpiresAtMs"], at + 1_800_000);
    parser.consume(row.to_string().as_bytes());
    assert_eq!(parser.value()["cacheExpiresAtMs"], at + 1_800_000);
    parser.consume(json!({"type":"turn_context","payload":{"model":"gpt-5.5","prompt_cache_retention":"in_memory"}}).to_string().as_bytes());
    parser.consume(usage(4000, 1400).to_string().as_bytes());
    assert_eq!(parser.value()["cacheExpiresAtMs"], at + 300_000);
    assert_eq!(parser.value()["cacheExpirySource"], "request");
}

#[test]
fn session_metrics_codex_side_cache_uses_own_model_and_does_not_renew_replayed_usage() {
    let current = json!({"id":"side-turn"});
    let usage = json!({"total":{"totalTokens":12053},"last":{
        "inputTokens":2048,"cachedInputTokens":1024,"outputTokens":5,"totalTokens":2053}});
    let mut side = CodexSideMetrics::default();
    side.observe("side-turn", &usage, "gpt-6.1-sol", 1000, true);
    side.observe("side-turn", &usage, "gpt-6.1-sol", 100_000, true);
    let metrics = side.value(&[current], None);
    assert_eq!(metrics["cacheExpiresAtMs"], 1000 + 1_800_000);
    assert_eq!(metrics["totalTokens"], 2053);
    assert_eq!(metrics["steps"], 1);
}

#[test]
fn session_metrics_codex_side_sums_only_last_usage_and_deduplicates_native_totals() {
    let current = json!({"id":"side-turn","startedAt":1,"completedAt":5,
        "tokenUsage":{"total":{"totalTokens":999999}},"items":[{"type":"userMessage"}]});
    let mut side = CodexSideMetrics::default();
    for (cumulative, input, cached, output) in [
        (100140, 100, 20, 40),
        (100140, 100, 20, 40),
        (100400, 200, 100, 60),
    ] {
        side.observe("side-turn",
            &json!({"total":{"totalTokens":cumulative},"last":{
                "inputTokens":input,"cachedInputTokens":cached,"outputTokens":output,"totalTokens":input+output}}),
            "", 3000, true);
    }
    let value = side.value(&[current], Some(("side-turn".into(), 2000)));
    assert_eq!(value["source"], "codex-side");
    assert_eq!(value["totalTokens"], 400);
    assert_eq!(value["turnTokens"], 400);
    assert_eq!(value["steps"], 2);
    assert!(value["tokensPerSecond"].is_null());
    assert_eq!(value["firstTokenMs"], 1000);
    assert_eq!(value["cacheHitRate"], 0.4);
}

#[test]
fn session_metrics_codex_side_missing_cache_does_not_hide_other_usage() {
    let current = json!({"id":"side-turn","startedAt":1,"items":[{"type":"userMessage"}]});
    let mut side = CodexSideMetrics::default();
    side.observe(
        "side-turn",
        &json!({"total":{"totalTokens":1140},"last":{
        "inputTokens":100,"outputTokens":40,"totalTokens":140}}),
        "",
        3000,
        true,
    );
    let value = side.value(&[current], None);
    assert_eq!(value["turnTokens"], 140);
    assert_eq!(value["durationMs"], 2000);
    assert!(value["cacheHitRate"].is_null());
}

#[test]
fn session_metrics_codex_side_skips_context_estimates_and_flags_usage_gaps() {
    let turns = [
        json!({"id":"first"}),
        json!({"id":"second"}),
        json!({"id":"third"}),
    ];
    let mut side = CodexSideMetrics::default();
    let usage = |total| {
        json!({"total":{"totalTokens":total},
        "last":{"inputTokens":100,"outputTokens":40,"totalTokens":140}})
    };
    side.observe("first", &usage(1140), "", 1000, true);
    side.observe(
        "second",
        &json!({"total":{"totalTokens":1140},
        "last":{"inputTokens":0,"outputTokens":0,"totalTokens":887}}),
        "",
        1200,
        true,
    );
    assert_eq!(side.value(&turns, None)["turnId"], "first");
    side.observe("second", &usage(1420), "", 2000, true);
    assert!(side.value(&turns, None)["totalTokens"].is_null());
    assert!(side.value(&turns, None)["turnTokens"].is_null());
    side.observe("third", &usage(1560), "", 3000, true);
    assert!(side.value(&turns, None)["totalTokens"].is_null());
    assert_eq!(side.value(&turns, None)["turnTokens"], 140);
}

#[test]
fn session_metrics_claude_counts_model_calls_once_per_native_request() {
    let mut current = turn("first");
    let row = request("same-request", 100, 40);
    observe_claude(&mut current, &row);
    observe_claude(&mut current, &row);
    observe_claude(&mut current, &request("same-request", 100, 10));
    let value = claude(&[current]);
    assert_eq!(value["steps"], 1);
    assert_eq!(value["turnTokens"], 190);
    assert!(value["tokensPerSecond"].is_null());
    assert_eq!(value["cacheHitRate"], 20.0 / 150.0);
}

#[test]
fn session_metrics_claude_first_token_uses_only_real_stream_delta() {
    let mut current = turn("stream");
    for (at, text) in [(1240, "首"), (1300, "个")] {
        observe_claude(
            &mut current,
            &json!({"type":"stream_event","timestampMs":at,
            "event":{"type":"content_block_delta","delta":{"type":"text_delta","text":text}}}),
        );
    }
    observe_claude(&mut current, &request("request", 100, 40));
    let value = claude(&[current.clone()]);
    assert_eq!(value["firstTokenMs"], 240);
    assert_eq!(value["cacheHitRate"], 20.0 / 150.0);

    let mut historical = turn("historical");
    observe_claude(&mut historical, &request("complete-only", 100, 40));
    assert!(claude(&[historical])["firstTokenMs"].is_null());
}

#[test]
fn session_metrics_claude_missing_cache_field_hides_only_the_rate() {
    let mut current = turn("missing-cache");
    let mut row = request("request", 100, 40);
    row["message"]["usage"]
        .as_object_mut()
        .unwrap()
        .remove("cache_read_input_tokens");
    observe_claude(&mut current, &row);
    let value = claude(&[current]);
    assert_eq!(value["turnTokens"], 170);
    assert!(value["cacheHitRate"].is_null());
}

#[test]
fn session_metrics_claude_iterations_replace_top_level_and_preserve_cache_tokens() {
    let mut current = turn("iterations");
    let mut row = request("request", 9000, 9000);
    row["message"]["usage"]["iterations"] = json!([
        {"type":"message","input_tokens":100,"output_tokens":20,"cache_read_input_tokens":50},
        {"type":"compaction","input_tokens":10,"output_tokens":5},
        {"type":"advisor_message","input_tokens":9999,"output_tokens":9999}
    ]);
    observe_claude(&mut current, &row);
    let value = claude(&[current]);
    assert_eq!(value["steps"], 3);
    assert_eq!(value["turnTokens"], 20183);
    assert_eq!(value["totalTokens"], 20183);
}

#[test]
fn session_metrics_claude_new_turn_does_not_relabel_previous_turn_usage() {
    let mut previous = turn("previous");
    observe_claude(&mut previous, &request("one", 100, 40));
    let next = turn("next");
    let value = claude(&[previous, next]);
    assert_eq!(value["totalTokens"], 190);
    assert_eq!(value["turnId"], "next");
    assert!(value["turnTokens"].is_null());
    assert!(value["steps"].is_null());
    assert!(value["tokensPerSecond"].is_null());
}

#[test]
fn session_metrics_claude_split_message_keeps_input_and_final_output_without_counting_twice() {
    let mut current = turn("split");
    observe_claude(&mut current, &request("same", 100, 0));
    observe_claude(&mut current, &request("same", 0, 40));
    let value = claude(&[current]);
    assert_eq!(value["steps"], 1);
    assert_eq!(value["inputTokens"], 150);
    assert_eq!(value["outputTokens"], 40);
    assert_eq!(value["turnTokens"], 190);
    let detail = billing::with_prices(value, &Value::Null);
    assert_eq!(detail["billing"]["rows"][0]["tokens"], 100);
    assert_eq!(detail["billing"]["rows"][1]["tokens"], 40);
    assert_eq!(detail["billing"]["rows"][2]["tokens"], 20);
    assert_eq!(detail["billing"]["rows"][3]["tokens"], 30);
    assert!(detail["billing"]["totalCostUsd"].is_null());
}

#[test]
fn session_metrics_codex_keeps_model_and_tier_for_each_native_call() {
    let mut parser = CodexMetrics::default();
    for row in [
        event(
            "task_started",
            "2026-11-27T00:00:00Z",
            json!({"turn_id":"turn"}),
        ),
        json!({"type":"turn_context","payload":{"model":"first-model","service_tier":"priority"}}),
        usage(200, 200),
        json!({"type":"turn_context","payload":{"model":"second-model","service_tier":"flex"}}),
        usage(500, 300),
        usage(500, 300),
    ] {
        parser.consume(&serde_json::to_vec(&row).unwrap());
    }
    let value = parser.value();
    assert_eq!(value["_billingParts"].as_array().unwrap().len(), 2);
    assert_eq!(value["_billingParts"][0]["model"], "first-model");
    assert_eq!(value["_billingParts"][0]["serviceTier"], "priority");
    assert_eq!(value["_billingParts"][1]["model"], "second-model");
    assert_eq!(value["_billingParts"][1]["serviceTier"], "flex");
    assert_eq!(billing::parts_total(&value["_billingParts"]), Some(500));
}

#[test]
fn session_metrics_codex_attached_total_excludes_parent_and_hides_partial_history() {
    let mut parser = CodexMetrics {
        own_complete: true,
        ..Default::default()
    };
    for row in [
        event(
            "task_started",
            "2026-11-18T00:00:00Z",
            json!({"turn_id":"side"}),
        ),
        usage(10200, 200),
        usage(10200, 200),
        usage(10500, 300),
    ] {
        parser.consume(&serde_json::to_vec(&row).unwrap());
    }
    assert_eq!(parser.value()["totalTokens"], 10500);
    let side = parser.value_for_thread(None, true);
    assert_eq!(side["source"], "codex-side");
    assert_eq!(side["totalTokens"], 500);
    assert_eq!(side["turnTokens"], 500);
    parser.own_complete = false;
    assert!(parser.value_for_thread(None, true)["totalTokens"].is_null());
    assert_eq!(parser.value_for_thread(None, true)["turnTokens"], 500);
}

#[test]
fn session_metrics_codex_repeated_usage_and_rate_updates_do_not_increase_steps() {
    let mut parser = CodexMetrics::default();
    for row in [
        event(
            "task_started",
            "2026-11-13T00:00:00Z",
            json!({"turn_id":"turn"}),
        ),
        usage(1200, 200),
        usage(1200, 200),
        event(
            "token_count",
            "2026-11-13T00:00:03Z",
            json!({"rate_limits":{}}),
        ),
        usage(1500, 300),
        event(
            "task_complete",
            "2026-11-13T00:00:04Z",
            json!({"turn_id":"turn"}),
        ),
    ] {
        parser.consume(&serde_json::to_vec(&row).unwrap());
    }
    let value = parser.value();
    assert_eq!(value["turnTokens"], 500);
    assert_eq!(value["totalTokens"], 1500);
    assert_eq!(value["steps"], 2);
    assert!(value["tokensPerSecond"].is_null());
    assert_eq!(value["cacheHitRate"], 0.5);
    let first_token_at = timestamp(&json!("2026-11-13T00:00:01.240Z")).unwrap();
    let live = parser.value_with_first_token(Some(("turn".into(), first_token_at)));
    assert_eq!(live["firstTokenMs"], 1240);
    assert!(
        parser.value_with_first_token(Some(("other-turn".into(), first_token_at)))["firstTokenMs"]
            .is_null()
    );
}

#[test]
fn session_metrics_codex_missing_cache_field_does_not_invent_zero_rate() {
    let mut parser = CodexMetrics::default();
    let started = event(
        "task_started",
        "2026-11-13T00:00:00Z",
        json!({"turn_id":"turn"}),
    );
    let mut missing = usage(1200, 200);
    missing["payload"]["info"]["last_token_usage"]
        .as_object_mut()
        .unwrap()
        .remove("cached_input_tokens");
    for row in [started, missing] {
        parser.consume(&serde_json::to_vec(&row).unwrap());
    }
    let value = parser.value();
    assert_eq!(value["turnTokens"], 200);
    assert!(value["cacheHitRate"].is_null());
}

#[test]
fn session_metrics_codex_new_turn_skips_previous_request_snapshot() {
    let mut parser = CodexMetrics::default();
    for row in [
        event(
            "task_started",
            "2026-11-13T00:00:00Z",
            json!({"turn_id":"previous"}),
        ),
        usage(1200, 200),
        event(
            "task_started",
            "2026-11-13T00:00:03Z",
            json!({"turn_id":"next"}),
        ),
        usage(1200, 200),
    ] {
        parser.consume(&serde_json::to_vec(&row).unwrap());
    }
    assert_eq!(parser.value()["totalTokens"], 1200);
    assert!(parser.value()["turnTokens"].is_null());
    assert!(parser.value()["steps"].is_null());
}

#[test]
fn session_metrics_codex_cache_only_accepts_complete_appended_lines_and_detects_rewrite() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("rollout.jsonl");
    let started = event(
        "task_started",
        "2026-11-13T00:00:00Z",
        json!({"turn_id":"turn"}),
    );
    std::fs::write(&path, format!("{started}\n{}\n", usage(1200, 200))).unwrap();
    assert_eq!(read_codex(&path).unwrap()["steps"], 1);
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    let line = serde_json::to_string(&usage(1500, 300)).unwrap();
    file.write_all(line.as_bytes()).unwrap();
    assert_eq!(read_codex(&path).unwrap()["steps"], 1);
    file.write_all(b"\n").unwrap();
    assert_eq!(read_codex(&path).unwrap()["steps"], 2);
    drop(file);
    std::fs::write(&path, format!("{started}\n{}\n", usage(900, 100))).unwrap();
    let rewritten = read_codex(&path).unwrap();
    assert_eq!(rewritten["totalTokens"], 900);
    assert_eq!(rewritten["steps"], 1);
}

#[test]
fn session_metrics_cache_is_valid_checks_expiry_and_model_matching() {
    assert!(!cache_is_valid(&Value::Null, "gpt-6.1-sol", 5_000));
    assert!(!cache_is_valid(
        &json!({"cacheModel": "gpt-6.1-sol"}),
        "gpt-6.1-sol",
        5_000
    ));
    assert!(cache_is_valid(
        &json!({"cacheModel": "gpt-6.1-sol", "cacheExpiresAtMs": 10_000}),
        "gpt-6.1-sol",
        5_000
    ));
    assert!(!cache_is_valid(
        &json!({"cacheModel": "gpt-6.1-sol", "cacheExpiresAtMs": 5_000}),
        "gpt-6.1-sol",
        5_000
    ));
    assert!(!cache_is_valid(
        &json!({"cacheModel": "claude-opus-5-5", "cacheExpiresAtMs": 10_000}),
        "claude-sonnet-5-5",
        5_000
    ));
    assert!(cache_is_valid(
        &json!({"cacheModel": "gemini-4-neon-high", "cacheExpiresAtMs": 10_000}),
        "gemini-4-neon",
        5_000
    ));
    assert!(cache_is_valid(
        &json!({"cacheModel": "gemini-4-neon", "cacheRemainingMs": 1_500}),
        "gemini-4-neon",
        5_000
    ));
}

#[test]
fn token_001_codex_compaction_estimate_post_end_and_invalid_cache_guards() {
    let mut parser = CodexMetrics::default();
    let ctx = json!({"type": "turn_context", "timestamp": "2026-11-13T00:00:00Z", "payload": {"model": "gpt-5.4"}});
    let started = event(
        "task_started",
        "2026-11-13T00:00:00Z",
        json!({"turn_id": "t1"}),
    );
    let real_call = event(
        "token_count",
        "2026-11-13T00:00:02Z",
        json!({
            "info": {
                "total_token_usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100, "total_tokens": 1100},
                "last_token_usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100, "total_tokens": 1100}
            }
        }),
    );
    // 压缩后常见上下文估测帧（即使携带增长后的 total_token_usage=1650）：
    // 绝不能当作模型调用步、污染 totalTokens、擦除缓存倒计时，或占用 previous_total 槽位吞掉紧随其后的真实调用帧！
    let estimate_frame = event(
        "token_count",
        "2026-11-13T00:00:03Z",
        json!({
            "info": {
                "total_token_usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100, "total_tokens": 1650},
                "last_token_usage": {"input_tokens": 0, "cached_input_tokens": 0, "output_tokens": 0, "total_tokens": 887}
            }
        }),
    );
    let ended = event("task_complete", "2026-11-13T00:00:04Z", json!({}));
    // 同轮 task_complete 后异步落盘的最终真实 token_count（total_tokens 恰与前面估测帧相同=1650）：
    // 必须被正常接收计入本轮，不被估测帧吞掉也不被 task_complete 拦掉。
    let late_real_call = event(
        "token_count",
        "2026-11-13T00:00:05Z",
        json!({
            "info": {
                "total_token_usage": {"input_tokens": 1500, "cached_input_tokens": 500, "output_tokens": 150, "total_tokens": 1650},
                "last_token_usage": {"input_tokens": 500, "cached_input_tokens": 100, "output_tokens": 50, "total_tokens": 550}
            }
        }),
    );
    for row in [&ctx, &started, &real_call, &estimate_frame] {
        parser.consume(&serde_json::to_vec(row).unwrap());
    }
    let mid = parser.value();
    assert_eq!(mid["steps"], 1);
    assert_eq!(mid["totalTokens"], 1100, "估测帧不得污染会话 totalTokens");
    assert_eq!(mid["turnTokens"], 1100);
    assert_eq!(mid["cacheHitRate"], 0.4);
    assert!(
        mid["cacheExpiresAtMs"].is_u64(),
        "上下文估测帧不得擦除已有 cacheExpiresAtMs"
    );
    for row in [&ended, &late_real_call] {
        parser.consume(&serde_json::to_vec(row).unwrap());
    }
    let value = parser.value();
    assert_eq!(
        value["steps"], 2,
        "同轮迟到真实帧不应被估测帧或 task_complete 吞掉"
    );
    assert_eq!(value["totalTokens"], 1650);
    assert_eq!(value["turnTokens"], 1650);

    // 单步 cached > input 时必须标记缓存未知，不得产出 >100% 或虚假命中率。
    let mut bad_cache = CodexMetrics::default();
    let bad_step = event(
        "token_count",
        "2026-11-13T00:00:02Z",
        json!({
            "info": {
                "total_token_usage": {"input_tokens": 100, "cached_input_tokens": 150, "output_tokens": 20, "total_tokens": 120},
                "last_token_usage": {"input_tokens": 100, "cached_input_tokens": 150, "output_tokens": 20, "total_tokens": 120}
            }
        }),
    );
    for row in [&started, &bad_step] {
        bad_cache.consume(&serde_json::to_vec(row).unwrap());
    }
    assert!(bad_cache.value()["cacheHitRate"].is_null());

    let mut side = CodexSideMetrics::default();
    side.observe(
        "t1",
        &json!({
            "total": {"inputTokens": 100, "cachedInputTokens": 150, "outputTokens": 20, "totalTokens": 120},
            "last": {"inputTokens": 100, "cachedInputTokens": 150, "outputTokens": 20, "totalTokens": 120}
        }),
        "gpt-5.4",
        1_000,
        true,
    );
    let side_val = side.value(&[json!({"id": "t1"})], None);
    assert_eq!(side_val["turnTokens"], 120);
    assert!(side_val["cachedInputTokens"].is_null());
    assert!(side_val["cacheHitRate"].is_null());

    // 1) 非空父会话 fork 首轮前执行无基线独立压缩（base > 0）：保守定基线、标 totalIncomplete 且不伪造缓存倒计时；
    //    随后首轮 tokenUsage 早于 item 到达（has_model_output == false）因基线已建立仍须正常入账，不静默吞步。
    let mut forked_side = CodexSideMetrics::default();
    forked_side.observe_non_round_usage(
        &json!({
            "total": {"inputTokens": 102_500, "outputTokens": 500, "totalTokens": 103_000},
            "last": {"inputTokens": 2_500, "outputTokens": 500, "totalTokens": 3_000}
        }),
        "gpt-5.4",
        10_000,
        |base| {
            if base > 0 {
                MissingBaselineDecision::BaselineOnly {
                    mark_incomplete: true,
                }
            } else {
                MissingBaselineDecision::Record
            }
        },
    );
    assert!(
        forked_side.cache.is_none(),
        "无基线且 base > 0 的首帧独立压缩不得伪造缓存倒计时"
    );
    assert!(forked_side.total_incomplete);
    forked_side.observe(
        "t1",
        &json!({
            "total": {"inputTokens": 102_900, "outputTokens": 600, "totalTokens": 103_500},
            "last": {"inputTokens": 400, "cachedInputTokens": 100, "outputTokens": 100, "totalTokens": 500}
        }),
        "gpt-5.4",
        12_000,
        false,
    );
    let forked_val = forked_side.value(&[json!({"id": "t1"})], None);
    assert_eq!(
        forked_val["turnTokens"], 500,
        "已建基线后首轮早于 item 的 tokenUsage 不得被静默吞掉"
    );

    // 2) 非空父会话 fork 首轮有模型输出但迟到（observe_non_round_usage）必须计入本步增量 tokens（不含父基线）。
    let mut late_fork = CodexSideMetrics::default();
    late_fork.observe_non_round_usage(
        &json!({
            "total": {"inputTokens": 101_200, "outputTokens": 300, "totalTokens": 101_500},
            "last": {"inputTokens": 1_200, "cachedInputTokens": 200, "outputTokens": 300, "totalTokens": 1_500}
        }),
        "gpt-5.4",
        20_000,
        |_| MissingBaselineDecision::Record,
    );
    late_fork.observe(
        "t2",
        &json!({
            "total": {"inputTokens": 101_600, "outputTokens": 400, "totalTokens": 102_000},
            "last": {"inputTokens": 400, "cachedInputTokens": 100, "outputTokens": 100, "totalTokens": 500}
        }),
        "gpt-5.4",
        25_000,
        true,
    );
    let late_val = late_fork.value(&[json!({"id": "t1"}), json!({"id": "t2"})], None);
    assert_eq!(
        late_val["totalTokens"], 2_000,
        "非空父会话 fork 首轮迟到不得静默吞掉 1500 tokens"
    );
    assert!(late_val["totalIncomplete"].is_null());
}

#[test]
fn token_001_codex_partial_tail_anchor_and_attached_incomplete_flag() {
    // 持久侧边未观测到父链边界（own_complete=false）时，必须明确返回 totalIncomplete=true 且不输出伪总数。
    let mut attached_parser = CodexMetrics::default();
    attached_parser.consume(
        &serde_json::to_vec(&event(
            "task_started",
            "2026-11-13T00:00:00Z",
            json!({"turn_id": "t1"}),
        ))
        .unwrap(),
    );
    attached_parser.consume(&serde_json::to_vec(&usage(1200, 200)).unwrap());
    let attached_val = attached_parser.value_for_thread(None, true);
    assert!(attached_val["totalTokens"].is_null());
    assert_eq!(attached_val["totalIncomplete"], true);

    // read_codex_kind 在文件尾部出现未换行半行后，必须保留原 tail 锚点以便后续重写仍能被检测到。
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("partial-rewrite.jsonl");
    let started = event(
        "task_started",
        "2026-11-13T00:00:00Z",
        json!({"turn_id": "t1"}),
    );
    let first_line = usage(1200, 200);
    std::fs::write(&path, format!("{started}\n{first_line}\n")).unwrap();
    assert_eq!(read_codex(&path).unwrap()["totalTokens"], 1200);
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    f.write_all(b"{\"type\":\"event_msg\"").unwrap();
    drop(f);
    assert_eq!(read_codex(&path).unwrap()["totalTokens"], 1200);
    // 覆写为更长但开头变化的新内容（长度更大避免仅靠 len < offset 触发，依赖 tail 字节比对）。
    let alt_started = event(
        "task_started",
        "2026-11-13T00:00:00Z",
        json!({"turn_id": "t2"}),
    );
    let alt_line = usage(3400, 400);
    std::fs::write(
        &path,
        format!("{alt_started}\n{alt_line}\n{}\n", usage(3600, 200)),
    )
    .unwrap();
    let reread = read_codex(&path).unwrap();
    assert_eq!(reread["totalTokens"], 3600);
    assert_eq!(reread["steps"], 2);
}

#[test]
fn token_001_claude_unmetered_null_cache_empty_id_retired_and_cross_turn_max() {
    let live_ts = 1_794_528_660_000_u64;
    let retired_ts = live_ts + 3_600_000;
    let mut retired_turn = json!({"id": "retired", "_metricsRetired": true, "items": []});
    observe_claude(
        &mut retired_turn,
        &json!({
            "type": "assistant",
            "uuid": "u-ret",
            "timestampMs": retired_ts,
            "message": {
                "id": "shared-req",
                "model": "claude-sonnet-5-5",
                "usage": {
                    "input_tokens": 100,
                    "output_tokens": 10,
                    "cache_read_input_tokens": 50,
                    "cache_creation_input_tokens": 20,
                    "cache_creation": {"ephemeral_5m_input_tokens": 20}
                }
            }
        }),
    );
    let mut live_turn = json!({
        "id": "live",
        "items": [{"type": "userMessage", "content": [{"type": "text", "text": "hello"}]}]
    });
    // isUnmetered 必须跳过
    observe_claude(
        &mut live_turn,
        &json!({
            "type": "assistant",
            "uuid": "u-unmetered",
            "isUnmetered": true,
            "timestampMs": live_ts - 60_000,
            "message": {
                "id": "unmetered-1",
                "model": "claude-sonnet-5-5",
                "usage": {"input_tokens": 9999, "output_tokens": 999}
            }
        }),
    );
    // message.id 为空串时回退 uuid；显式 null 缓存字段视为缺失而不丢弃整步（放在带缓存请求之前，保留最新缓存校验）
    observe_claude(
        &mut live_turn,
        &json!({
            "type": "assistant",
            "uuid": "fallback-uuid-1",
            "timestampMs": live_ts - 30_000,
            "message": {
                "id": "",
                "model": "claude-sonnet-5-5",
                "usage": {"input_tokens": 200, "output_tokens": 30, "cache_read_input_tokens": null, "cache_creation_input_tokens": null}
            }
        }),
    );
    // 与 retired 同 id，但 output 更新为 40，应跨轮合并取 max（总和 100+50+20+40=210，不双算）
    observe_claude(
        &mut live_turn,
        &json!({
            "type": "assistant",
            "uuid": "u-live-1",
            "timestampMs": live_ts,
            "message": {
                "id": "shared-req",
                "model": "claude-sonnet-5-5",
                "usage": {
                    "input_tokens": 100,
                    "output_tokens": 40,
                    "cache_read_input_tokens": 50,
                    "cache_creation_input_tokens": 20,
                    "cache_creation": {"ephemeral_5m_input_tokens": 20}
                }
            }
        }),
    );
    let turns = vec![retired_turn, live_turn];
    let out = claude(&turns);
    // shared-req (210) + fallback-uuid-1 (230) = 440；unmetered 被忽略
    assert_eq!(out["totalTokens"], 440);
    assert_eq!(out["turnTokens"], 440);
    assert_eq!(out["steps"], 2);
    // cacheExpiresAtMs 必须来自 live 轮次（live_ts + 5m），而不是 retired 更晚的 retired_ts
    assert_eq!(out["cacheExpiresAtMs"], live_ts + 300_000);
}

#[test]
fn session_billing_aggregates_across_turns_for_codex_side_and_claude() {
    let prices = json!({
        "model-a": {
            "input_cost_per_token": 2e-6,
            "output_cost_per_token": 1e-5,
            "cache_read_input_token_cost": 2e-7
        },
        "claude-sonnet-5-5": {
            "input_cost_per_token": 3e-6,
            "output_cost_per_token": 1.5e-5,
            "cache_read_input_token_cost": 3e-7,
            "cache_creation_input_token_cost": 3.75e-6
        }
    });

    // 1) Codex 主会话 rollout 跨两轮累计费用
    let mut codex = CodexMetrics::default();
    for line in [
        json!({"type":"turn_context","payload":{"model":"model-a"}}),
        json!({"type":"event_msg","timestamp":1000,"payload":{"type":"task_started","turn_id":"t1"}}),
        json!({"type":"event_msg","timestamp":1100,"payload":{"type":"token_count","info":{
            "total_token_usage":{"total_tokens":1100},
            "last_token_usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":100,"total_tokens":1100}
        }}}),
        json!({"type":"event_msg","timestamp":2000,"payload":{"type":"task_started","turn_id":"t2"}}),
        json!({"type":"event_msg","timestamp":2100,"payload":{"type":"token_count","info":{
            "total_token_usage":{"total_tokens":3300},
            "last_token_usage":{"input_tokens":2000,"cached_input_tokens":1500,"output_tokens":200,"total_tokens":2200}
        }}}),
    ] {
        codex.consume(line.to_string().as_bytes());
    }
    let codex_billed = billing::with_prices(codex.value(), &prices);
    let c1 = 600.0 * 2e-6 + 100.0 * 1e-5 + 400.0 * 2e-7;
    let c2 = 500.0 * 2e-6 + 200.0 * 1e-5 + 1500.0 * 2e-7;
    assert!((codex_billed["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
    assert!(
        (codex_billed["billing"]["sessionTotalCostUsd"]
            .as_f64()
            .unwrap()
            - (c1 + c2))
            .abs()
            < 1e-10
    );

    // 2) Codex 临时侧边多轮 + 独立 /compact 均计入整会话累计费用
    let mut side = CodexSideMetrics::default();
    side.observe(
        "s1",
        &json!({"total":{"totalTokens":1100},"last":{"inputTokens":1000,"cachedInputTokens":400,"outputTokens":100,"totalTokens":1100}}),
        "model-a",
        1000,
        true,
    );
    side.observe_non_round_usage(
        &json!({"total":{"totalTokens":1600},"last":{"inputTokens":450,"cachedInputTokens":0,"outputTokens":50,"totalTokens":500}}),
        "model-a",
        1500,
        |base| {
            if base > 0 {
                MissingBaselineDecision::BaselineOnly {
                    mark_incomplete: true,
                }
            } else {
                MissingBaselineDecision::Record
            }
        },
    );
    side.observe(
        "s2",
        &json!({"total":{"totalTokens":3800},"last":{"inputTokens":2000,"cachedInputTokens":1500,"outputTokens":200,"totalTokens":2200}}),
        "model-a",
        2000,
        true,
    );
    let side_turns = [
        json!({"id":"s1","turnStartedAtMs":900}),
        json!({"id":"s2","turnStartedAtMs":1900}),
    ];
    let side_billed = billing::with_prices(side.value(&side_turns, None), &prices);
    let c_compact = 450.0 * 2e-6 + 50.0 * 1e-5;
    assert!((side_billed["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
    assert!(
        (side_billed["billing"]["sessionTotalCostUsd"]
            .as_f64()
            .unwrap()
            - (c1 + c_compact + c2))
            .abs()
            < 1e-10
    );

    // 3) Claude 跨轮累计（含跨轮同 id 请求去重，不重复计费）
    let mut t1 =
        json!({"id":"c1","items":[{"type":"userMessage","content":[{"type":"text","text":"hi"}]}]});
    observe_claude(
        &mut t1,
        &json!({"type":"assistant","uuid":"u1","timestampMs":1000,"message":{
            "id":"req-1","model":"claude-sonnet-5-5",
            "usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":50,"cache_creation_input_tokens":0}
        }}),
    );
    let mut t2 = json!({"id":"c2","items":[{"type":"userMessage","content":[{"type":"text","text":"next"}]}]});
    observe_claude(
        &mut t2,
        &json!({"type":"assistant","uuid":"u2","timestampMs":2000,"message":{
            "id":"req-2","model":"claude-sonnet-5-5",
            "usage":{"input_tokens":200,"output_tokens":40,"cache_read_input_tokens":100,"cache_creation_input_tokens":10,
                "cache_creation":{"ephemeral_5m_input_tokens":10}}
        }}),
    );
    let claude_billed = billing::with_prices(claude(&[t1, t2]), &prices);
    let cl1 = 100.0 * 3e-6 + 20.0 * 1.5e-5 + 50.0 * 3e-7;
    let cl2 = 200.0 * 3e-6 + 40.0 * 1.5e-5 + 100.0 * 3e-7 + 10.0 * 3.75e-6;
    assert!((claude_billed["billing"]["totalCostUsd"].as_f64().unwrap() - cl2).abs() < 1e-10);
    assert!(
        (claude_billed["billing"]["sessionTotalCostUsd"]
            .as_f64()
            .unwrap()
            - (cl1 + cl2))
            .abs()
            < 1e-10
    );

    // 4) Codex rollout 发生尾部跳读（tail_skipped=true）及持久侧边（attached=true & own_complete=false）时：
    // 保留本轮 totalCostUsd，整会话 sessionTotalCostUsd 必须诚实置 null。
    let mut partial = CodexMetrics::default();
    partial.tail_skipped = true;
    partial.own_complete = false;
    for line in [
        json!({"type":"turn_context","payload":{"model":"model-a"}}),
        json!({"type":"event_msg","timestamp":2000,"payload":{"type":"task_started","turn_id":"t2"}}),
        json!({"type":"event_msg","timestamp":2100,"payload":{"type":"token_count","info":{
            "total_token_usage":{"total_tokens":3300},
            "last_token_usage":{"input_tokens":2000,"cached_input_tokens":1500,"output_tokens":200,"total_tokens":2200}
        }}}),
    ] {
        partial.consume(line.to_string().as_bytes());
    }
    let partial_main = billing::with_prices(partial.value_for_thread(None, false), &prices);
    assert!((partial_main["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
    assert!(partial_main["billing"]["sessionTotalCostUsd"].is_null());
    let partial_side = billing::with_prices(partial.value_for_thread(None, true), &prices);
    assert_eq!(partial_side["totalIncomplete"], true);
    assert!((partial_side["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
    assert!(partial_side["billing"]["sessionTotalCostUsd"].is_null());
}
