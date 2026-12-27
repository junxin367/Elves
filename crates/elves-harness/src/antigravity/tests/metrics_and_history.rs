//! Antigravity Token 指标、本地转录同步、自动检查点、上下文窗口、压缩与历史详情分页测试。

use super::super::*;
use super::helpers::*;
use elves_protocol_types::TurnMut;

fn complete_metrics_snapshot(turns: Vec<Value>) -> transcript_metrics::Snapshot {
    transcript_metrics::Snapshot {
        request_steps: Default::default(),
        turns,
        checkpoints: Vec::new(),
        usage: Value::Null,
        unassigned_usage: Value::Null,
        last_context_usage: None,
        context_checkpoint: None,
        complete: true,
    }
}

fn native_1m_token_usage(last_tokens: u64, total_tokens: Option<u64>) -> Value {
    let mut usage = json!({
        "last": { "totalTokens": last_tokens },
        "modelContextWindow": 1_048_576,
        "modelContextWindowSource": { "kind": "native", "key": "acp.usage_update.size" }
    });
    if let Some(total) = total_tokens {
        usage["total"] = json!({ "totalTokens": total });
    }
    usage
}

async fn reopened_first_turn(dir: &Path, tid: &str) -> Value {
    let reopened = Antigravity::open_for_test(dir).unwrap();
    let history = reopened
        .history_authorized(&json!({ "threadId": tid }), None)
        .await
        .unwrap();
    history["data"][0].clone()
}

async fn observe_single_checkpoint(
    ag: &Antigravity,
    gemini_root: &Path,
    thread_id: &str,
) -> (Conversation, Vec<Value>) {
    let evidence = transcript_metrics::read(gemini_root, "audit")
        .unwrap()
        .unwrap();
    let mut sample = ag.conversation(thread_id).await.unwrap();
    let updates = sample.observe_checkpoints(&evidence.checkpoints).unwrap();
    assert_eq!(updates.len(), 1);
    assert!(sample.observe_checkpoints(&evidence.checkpoints).is_none());
    (sample, updates)
}

#[test]
fn agy_metrics_same_text_next_day_and_corrected_transcript_do_not_keep_stale_total() {
    let mut saved = vec![json!({"id":"managed","turnStartedAtMs":1000,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}],
        "_acpUsage":{"source":"transcript","totalTokens":900}})];
    let mut native = json!({"id":"agy-local-turn-0","turnStartedAtMs":86_401_000,
        "_metricsUserHash":elves_core::sha256_hex("继续"),
        "_acpUsage":{"inputTokens":10,"uncachedInputTokens":10,"cachedReadTokens":0,
            "outputTokens":1,"totalTokens":11,"source":"transcript"}});
    sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
    assert_eq!(
        saved[0]["_acpUsage"]["totalTokens"], 900,
        "隔天同文不能匹配旧轮"
    );
    native["turnStartedAtMs"] = json!(1000);
    sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
    assert_eq!(
        saved[0]["_acpUsage"]["totalTokens"], 11,
        "同身份原生补正可以降低错误累计"
    );
    saved[0]["_acpUsage"] = json!({"totalTokens":900});
    sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
    assert_eq!(
        saved[0]["_acpUsage"]["totalTokens"], 11,
        "无来源范围的旧存量数字也不能压住补正"
    );
    saved[0]["status"] = json!("inProgress");
    saved[0]["_acpUsage"] = json!({"totalTokens":900,"source":"usage-update"});
    sync_turn_usage_from_transcript(&mut saved, &[native]);
    assert_eq!(
        saved[0]["_acpUsage"]["totalTokens"], 11,
        "单次通知不能冒充整轮累计"
    );
}

#[tokio::test]
async fn agy_metrics_complete_native_branch_overrides_unmatched_old_totals_and_missing_source_is_unknown()
 {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let rows = [
        json!({"type":"USER_INPUT","step_index":0,"created_at":"1970-01-01T00:00:01Z","content":"新分支"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"created_at":"1970-01-01T00:00:02Z",
            "input_tokens":10,"cache_read_tokens":0,"output_tokens":1}),
    ];
    write_transcript_rows(dir.path(), "audit", "transcript_full.jsonl", &rows);
    {
        let mut held = ag.saved.lock().await;
        let saved = held.conversations.get_mut("antigravity-audit").unwrap();
        saved.turns = vec![json!({"id":"old","turnStartedAtMs":1000,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"旧分支"}]}],
            "_acpUsage":{"inputTokens":800,"cachedReadTokens":0,"outputTokens":100,"totalTokens":900}})]
        .into();
    }
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let metrics = ag
        .session_metrics_from_root(c.clone(), Some(dir.path().to_owned()))
        .await
        .unwrap();
    assert_eq!(
        metrics["totalTokens"], 11,
        "完整有效分支不能被旧分支更大总数压住"
    );
    assert_ne!(metrics["totalIncomplete"], true);
    let missing = ag.session_metrics_from_root(c, None).await.unwrap();
    assert!(
        missing["totalTokens"].is_null(),
        "无原生覆盖证据时不把托管数字冒充会话全量"
    );
    assert_eq!(missing["turnTokens"], 900, "已确认本轮数字仍可单独保留");
    assert_eq!(missing["totalIncomplete"], true);
    rt.client.close().await;
}

#[test]
fn agy_metrics_delayed_transcript_does_not_fill_the_next_turn() {
    let mut saved = vec![
        json!({"id":"first","turnStartedAtMs":1000,"items":[{"type":"userMessage","content":[{"type":"text","text":"first"}]}]}),
        json!({"id":"second","turnStartedAtMs":5000,"status":"inProgress",
            "items":[{"type":"userMessage","content":[{"type":"text","text":"second"}]}]}),
    ];
    let parsed = vec![json!({"id":"agy-local-turn-0","turnStartedAtMs":1100,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"first"}]}],
        "_acpUsage":{"inputTokens":100,"outputTokens":10,"totalTokens":110}})];
    sync_turn_usage_from_transcript(&mut saved, &parsed);
    assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 110);
    assert!(
        saved[1]["_acpUsage"].is_null(),
        "迟到的上一轮日志不能填进本轮"
    );
}

#[test]
fn token_001_rewound_resets_observed_step_and_reconciled_handles_empty_native_and_wsl_clock_lag() {
    // 1. retire_rewound_turns 回退时必须清空 observed_usage_step，并清理已移除轮次的步号与待生效引导记录（T3）。
    let mut conv = edited_discovery_store(&EnvConfig::default())
        .conversations
        .remove("antigravity-before-edit")
        .unwrap();
    conv.observed_usage_step = Some(9);
    conv.turns = vec![
        json!({"id":"t0","turnStartedAtMs":1000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"Q0"}]}]}),
        json!({"id":"t1","turnStartedAtMs":2000,"items":[{"id":"u1","type":"userMessage","content":[{"type":"text","text":"Q1"}]}]}),
    ]
    .into();
    conv.confirmed_input_steps.insert("u0".into(), 2);
    conv.confirmed_input_steps.insert("u1".into(), 6);
    conv.pending_steering_records.insert(
        "t1-steer-1".into(),
        PendingSteeringRecord {
            item_id: "t1-steer-1".into(),
            turn_id: "t1".into(),
            message_id: "s1".into(),
            payload: json!({"prompt":"s1"}),
            compact: false,
            queued_created_at: 2000,
            dispatched_at_ms: 2000,
            before_ids: Vec::new(),
            after_ids: Vec::new(),
            direct: false,
            expected_text: Some("s1".into()),
            media_count: 0,
            injected_side_boundary: false,
        },
    );
    let active = vec![
        json!({"id":"agy-local-turn-0","turnStartedAtMs":1000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"Q0"}]}]}),
    ];
    let rewound = vec![
        json!({"id":"agy-local-turn-1","turnStartedAtMs":2000,"items":[{"id":"u1","type":"userMessage","content":[{"type":"text","text":"Q1"}]}]}),
    ];
    assert!(conv.retire_rewound_turns(&active, &rewound));
    assert_eq!(
        conv.observed_usage_step, None,
        "原生回退清空后续轮次后必须重置 observed_usage_step"
    );
    assert_eq!(
        conv.confirmed_input_steps.get("u0"),
        Some(&2),
        "T3：外部回退保留仍在 turns 中的 u0 步号"
    );
    assert!(
        !conv.confirmed_input_steps.contains_key("u1"),
        "T3：外部回退必须移除已删除轮次 u1 的步号"
    );
    assert!(
        conv.pending_steering_records.is_empty(),
        "T3：外部回退必须移除已删除轮次的 pending_steering_records"
    );
    // 1b. merge_local_turns 截断并替换外部尾部时同样清理不在 turns 中的残留步号（T3）。
    conv.turns = vec![
        json!({"id":"agy-turn-0","status":"completed","turnStartedAtMs":1000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"Q0"}]}]}),
        json!({"id":"agy-local-turn-1","status":"completed","turnStartedAtMs":2000,"items":[{"id":"u-ext-old","type":"userMessage","content":[{"type":"text","text":"Old"}]}]}),
    ]
    .into();
    conv.confirmed_input_steps.insert("u-ext-old".into(), 9);
    let _ = conv.merge_local_turns(
        vec![
            json!({"id":"agy-local-turn-0","status":"completed","turnStartedAtMs":1000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"Q0"}]}]}),
            json!({"id":"agy-local-turn-2","status":"completed","turnStartedAtMs":3000,"items":[{"id":"u-ext-new","type":"userMessage","content":[{"type":"text","text":"New"}]}]}),
        ],
        &[],
        &[],
    );
    assert_eq!(conv.confirmed_input_steps.get("u0"), Some(&2));
    assert!(
        !conv.confirmed_input_steps.contains_key("u-ext-old"),
        "T3：merge_local_turns 截断外部旧尾后必须清理已不存在的 u-ext-old 步号"
    );

    // 2. reconciled_session_usage：USER_INPUT 已落盘但 PLANNER_RESPONSE 尚未落盘（空原生轮）时，
    //    允许通过 include_empty_native 匹配并保留 ACP PromptResponse.usage，同时容忍 2 秒负向 WSL 时钟偏差。
    let saved_turns = vec![json!({
        "id": "managed-1",
        "turnStartedAtMs": 100_000,
        "items": [{"type": "userMessage", "content": [{"type": "text", "text": "wsl clock test"}]}],
        "_acpUsage": {
            "inputTokens": 300,
            "uncachedInputTokens": 200,
            "cachedReadTokens": 100,
            "outputTokens": 50,
            "totalTokens": 350,
            "source": "prompt",
            "promptScope": "single",
            "turnId": "managed-1"
        }
    })];
    let snapshot = complete_metrics_snapshot(vec![json!({
        "id": "agy-local-turn-0",
        // 比宿主机 turnStartedAtMs 早 2 秒（模拟 WSL 时钟偏移）
        "turnStartedAtMs": 98_000,
        "_metricsUserHash": elves_core::sha256_hex("wsl clock test"),
        "_acpUsage": null
    })]);
    let reconciled = reconciled_session_usage(&saved_turns, &snapshot);
    assert_eq!(
        reconciled["totalTokens"], 350,
        "原生空轮且 WSL 时钟早 2s 时应能匹配并带出托管 PromptResponse 用量"
    );

    // 超出 10s 负向容差（如早 20s）不得误匹配历史轮。
    let too_old = complete_metrics_snapshot(vec![json!({
        "id": "agy-local-turn-0",
        "turnStartedAtMs": 80_000,
        "_metricsUserHash": elves_core::sha256_hex("wsl clock test"),
        "_acpUsage": {"totalTokens": 999, "source": "transcript"}
    })]);
    let mut copy = saved_turns.clone();
    sync_turn_usage_from_transcript(&mut copy, &too_old.turns);
    assert_eq!(
        copy[0]["_acpUsage"]["totalTokens"], 350,
        "早于 turnStartedAtMs 20s 的历史记录不能误匹配新轮"
    );

    // 3. 无时钟偏差时 5 秒内连发两条相同文本，第 1 轮原生转录必须精准命中第 1 轮而非被负向容差吸给第 2 轮。
    let mut two_same = vec![
        json!({
            "id": "m-1",
            "turnStartedAtMs": 100_000,
            "items": [{"type": "userMessage", "content": [{"type": "text", "text": "继续"}]}]
        }),
        json!({
            "id": "m-2",
            "status": "inProgress",
            "turnStartedAtMs": 105_000,
            "items": [{"type": "userMessage", "content": [{"type": "text", "text": "继续"}]}],
            "_acpUsage": {
                "inputTokens": 250, "uncachedInputTokens": 250, "cachedReadTokens": 0,
                "outputTokens": 50, "totalTokens": 300, "source": "prompt",
                "promptScope": "single", "turnId": "m-2"
            }
        }),
    ];
    let first_native = vec![json!({
        "id": "agy-local-turn-0",
        "turnStartedAtMs": 100_000,
        "_metricsUserHash": elves_core::sha256_hex("继续"),
        "_acpUsage": {
            "inputTokens": 4500, "uncachedInputTokens": 4500, "cachedReadTokens": 0,
            "outputTokens": 500, "totalTokens": 5000, "source": "transcript"
        }
    })];
    sync_turn_usage_from_transcript(&mut two_same, &first_native);
    assert_eq!(
        two_same[0]["_acpUsage"]["totalTokens"], 5000,
        "第 1 轮必须拿到 5000"
    );
    assert_eq!(
        two_same[1]["_acpUsage"]["totalTokens"], 300,
        "第 2 轮不得抢占第 1 轮用量"
    );
    let snap_two = complete_metrics_snapshot(first_native);
    let combined_two = reconciled_session_usage(&two_same, &snap_two);
    assert_eq!(
        combined_two["totalTokens"], 5000,
        "第 2 轮不得通过错配把第 1 轮 5000 覆盖成 300"
    );

    // 4. WSL -2s 时钟滞后下 5 秒内连发两轮同文（98s 与 103s 对应 100s 与 105s）：
    //    必须一对一精准归属第 1 轮与第 2 轮，不得将两轮合并进第 1 轮或吞掉第 2 轮。
    let mut wsl_two = vec![
        json!({"id":"w1","turnStartedAtMs":100_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
        json!({"id":"w2","turnStartedAtMs":105_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
    ];
    let wsl_native = vec![
        json!({"id":"n0","turnStartedAtMs":98_000,"_metricsUserHash":elves_core::sha256_hex("继续"),
            "_acpUsage":{"inputTokens":4500,"uncachedInputTokens":4500,"cachedReadTokens":0,"outputTokens":500,"totalTokens":5000,"source":"transcript"}}),
        json!({"id":"n1","turnStartedAtMs":103_000,"_metricsUserHash":elves_core::sha256_hex("继续"),
            "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"transcript"}}),
    ];
    sync_turn_usage_from_transcript(&mut wsl_two, &wsl_native);
    assert_eq!(wsl_two[0]["_acpUsage"]["totalTokens"], 5000);
    assert_eq!(wsl_two[1]["_acpUsage"]["totalTokens"], 300);

    // 4b. WSL -2s 滞后下第 1 轮为空用量原生轮（如取消/无回复），5 秒后同文重发第 2 轮成功：
    //     空用量原生轮也必须占用第 1 轮槽位，确保第 2 轮的 300 Token 精准归属第 2 轮而非串账进第 1 轮。
    let mut wsl_empty_then_retry = vec![
        json!({"id":"e1","turnStartedAtMs":100_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
        json!({"id":"e2","turnStartedAtMs":105_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
    ];
    let wsl_empty_native = vec![
        json!({"id":"ne0","turnStartedAtMs":98_000,"_metricsUserHash":elves_core::sha256_hex("继续"),"_acpUsage":null}),
        json!({"id":"ne1","turnStartedAtMs":103_000,"_metricsUserHash":elves_core::sha256_hex("继续"),
            "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"transcript"}}),
    ];
    sync_turn_usage_from_transcript(&mut wsl_empty_then_retry, &wsl_empty_native);
    assert!(
        wsl_empty_then_retry[0]["_acpUsage"].is_null(),
        "第 2 轮用量不得串账进空用量第 1 轮"
    );
    assert_eq!(wsl_empty_then_retry[1]["_acpUsage"]["totalTokens"], 300);

    // 5. 负向容差不得越过前序不同文本轮次吸附早于前序轮的旧原生记录；且后续 turnStartedAtMs == 0 不封杀前序轮。
    let saved_with_prev = vec![
        json!({"id":"p0","turnStartedAtMs":100_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"问题A"}]}]}),
        json!({"id":"p1","status":"inProgress","turnStartedAtMs":105_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}],
            "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"prompt","promptScope":"single","turnId":"p1"}}),
        json!({"id":"p2","turnStartedAtMs":0,"items":[{"type":"userMessage","content":[{"type":"text","text":"无时间戳轮"}]}]}),
    ];
    let snap_prev = complete_metrics_snapshot(vec![
        json!({"id":"n-old","turnStartedAtMs":97_000,"_metricsUserHash":elves_core::sha256_hex("继续"),
            "_acpUsage":{"inputTokens":4500,"uncachedInputTokens":4500,"cachedReadTokens":0,"outputTokens":500,"totalTokens":5000,"source":"transcript"}}),
        json!({"id":"n-a","turnStartedAtMs":100_000,"_metricsUserHash":elves_core::sha256_hex("问题A"),
            "_acpUsage":{"inputTokens":90,"uncachedInputTokens":90,"cachedReadTokens":0,"outputTokens":10,"totalTokens":100,"source":"transcript"}}),
        json!({"id":"n-b","turnStartedAtMs":105_000,"_metricsUserHash":elves_core::sha256_hex("继续"),
            "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"transcript"}}),
    ]);
    let combined_prev = reconciled_session_usage(&saved_with_prev, &snap_prev);
    assert_eq!(
        combined_prev["totalTokens"], 5400,
        "97s 旧记录不得越过 100s 前序轮被 105s 吞掉，且 0 时间戳后继轮不得封杀 105s"
    );
}

#[tokio::test]
async fn background_task_records_read_native_identity_without_replacing_managed_history() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let id = AUDIT_THREAD_ID;
    let rows = [
        json!({"type":"USER_INPUT","step_index":0,"content":"测试"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,
            "tool_calls":[{"name":"run_command","args":{"CommandLine":"test","IsDaemon":true}}]}),
        json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":2,
            "content":"Tool is running as a background task with task id: audit/task-2"}),
        json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":3,
            "content":"The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T01:00:05Z sender=audit/task-2 priority=MESSAGE_PRIORITY_LOW content=Task id \"audit/task-2\" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>"}),
    ];
    let path = write_transcript_rows(dir.path(), "audit", "transcript_full.jsonl", &rows);
    let before = ag.conversation(id).await.unwrap();
    let view = ag
        .task_records_from_root(id, &before, dir.path().to_owned(), None)
        .await
        .unwrap();
    assert_eq!(view["records"].as_array().unwrap().len(), 1);
    assert_eq!(view["records"][0]["id"], "audit/task-2");
    assert_eq!(view["records"][0]["status"], "cancelled");
    let detail = ag
        .task_records_from_root(id, &before, dir.path().to_owned(), Some("audit/task-2"))
        .await
        .unwrap();
    assert_eq!(detail["task"]["command"], "test");
    assert_eq!(detail["task"]["canStop"], false);
    let foreign = ag
        .task_records_from_root(id, &before, dir.path().to_owned(), Some("other/task-2"))
        .await
        .unwrap();
    assert!(foreign["task"].is_null());
    assert_eq!(ag.conversation(id).await.unwrap().turns, before.turns);
    let mut stale = before.clone();
    stale.edit_history_head.push_str("-old");
    assert!(
        ag.task_records_from_root(id, &stale, dir.path().to_owned(), None)
            .await
            .is_err()
    );
    std::fs::remove_file(&path).unwrap();
    assert!(
        ag.task_records_from_root(id, &before, dir.path().to_owned(), None)
            .await
            .is_err(),
        "读取失败不能变成空任务列表"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn automatic_checkpoint_live_projection_is_scoped_idempotent_and_survives_reread() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let id = AUDIT_THREAD_ID;
    let rows = [
        json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"1970-01-01T00:00:02Z","content":"检查"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"created_at":"1970-01-01T00:00:03Z","content":"before"}),
        json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":2,"created_at":"1970-01-01T00:00:04Z"}),
        json!({"type":"PLANNER_RESPONSE","step_index":3,"created_at":"1970-01-01T00:00:05Z","content":"after"}),
    ];
    let path = write_transcript_rows(dir.path(), "audit", "transcript_full.jsonl", &rows);
    let raw = json!([
        {"type":"userMessage","id":"input","sentAtMs":2090,"content":[{"type":"text","text":"检查"}]},
        {"type":"commandExecution","id":"tool","startedAtMs":3012},
        {"type":"agentMessage","id":"reply","startedAtMs":5488,"text":"after","status":"inProgress"}]);
    {
        let mut held = ag.saved.lock().await;
        let c = held.conversations.get_mut(id).unwrap();
        c.active_turn_id = Some("agy-turn-test".into());
        c.turns[0] =
            json!({"id":"agy-turn-test","status":"inProgress","turnStartedAtMs":2090,"items":raw});
    }
    let (_sample, updates) = observe_single_checkpoint(&ag, dir.path(), id).await;
    assert_eq!(updates[0]["turnId"], "agy-turn-test");
    assert_eq!(updates[0]["item"]["beforeItemId"], "reply");
    assert_eq!(updates[0]["item"]["completed"], true);
    assert_eq!(updates[0]["item"]["durationMs"], 1_000);
    assert_eq!(updates[0]["item"]["compactionDurationSource"], "calculated");
    assert!(serde_json::to_vec(&updates).unwrap().len() < 1024);
    for _ in 0..2 {
        ag.session_metrics_from_root(
            ag.conversation(id).await.unwrap(),
            Some(dir.path().to_owned()),
        )
        .await
        .unwrap();
    }
    let c = ag.conversation(id).await.unwrap();
    assert_eq!(
        c.turns[0]["items"], raw,
        "侧带标记不能拆开正在流式更新的回复"
    );
    let shown = c.displayed_turn(&c.turns[0]);
    assert!(shown.get("_agyCheckpoints").is_none());
    assert_eq!(shown["items"].as_array().unwrap().len(), 4);
    assert_eq!(shown["items"][2]["source"], "automatic");
    assert_eq!(shown["items"][2]["beforeItemId"], "reply");
    let snapshot = transcript_metrics::read_file(&path).unwrap();
    let mut external = c.clone();
    external.discovered = true;
    external.turns.clear();
    assert_eq!(
        external.observe_checkpoints(&snapshot.checkpoints),
        Some(vec![]),
        "无锚点的外部会话仍补读"
    );
    assert!(
        external
            .observe_checkpoints(&snapshot.checkpoints)
            .is_none(),
        "同一检查点不重复刷新"
    );
    assert!(
        external.turns.is_empty(),
        "外部会话等待所属原生历史，不在当前页猜造一轮"
    );
    let mut ambiguous = vec![c.turns[0].clone(), c.turns[0].clone()];
    for t in &mut ambiguous {
        t.as_object_mut().unwrap().remove("_agyCheckpoints");
    }
    assert!(!checkpoints::merge(&mut ambiguous, &snapshot.checkpoints));
    assert!(checkpoints::recent_updates(&mut ambiguous, &snapshot.checkpoints).is_empty());
    let mut wrong = ambiguous.remove(0);
    wrong["items"][0]["content"][0]["text"] = json!("别的输入");
    assert!(!checkpoints::merge(
        std::slice::from_mut(&mut wrong),
        &snapshot.checkpoints
    ));
    // 旧转录缓存长度/时间完全相同但投影版本落后时，重新读取；不需要改动原生文件。
    let (_, mtime, len) = local_store::find_local_transcript_file(dir.path(), "audit").unwrap();
    {
        let mut held = ag.saved.lock().await;
        let c = held.conversations.get_mut(id).unwrap();
        c.active_turn_id = None;
        c.discovered = true;
        c.turns = vec![json!({"id":"agy-local-turn-0","items":[],"status":"completed"})].into();
        c.local_transcript_mtime_ms = mtime;
        c.local_transcript_len = len;
    }
    ag.sync_local_transcript_from_root(
        id,
        ag.conversation(id).await.unwrap(),
        dir.path().to_owned(),
    )
    .await;
    let c = ag.conversation(id).await.unwrap();
    assert_eq!(c.turns.len(), 1);
    assert_eq!(
        c.displayed_turn(&c.turns[0])["items"][2]["source"],
        "automatic"
    );
    assert_eq!(
        c.displayed_turn(&c.turns[0])["items"][2]["durationMs"],
        1_000
    );
    assert_eq!(
        Antigravity::open_for_test(dir.path())
            .unwrap()
            .conversation(id)
            .await
            .unwrap()
            .turns,
        c.turns
    );
    rt.client.close().await;
}

#[tokio::test]
async fn automatic_checkpoint_uses_acp_observation_before_next_step_flushes() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let id = AUDIT_THREAD_ID;
    let rows = [
        json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"1970-01-01T00:00:02Z","content":"继续"}),
        json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":2,"created_at":"1970-01-01T00:00:04Z","input_tokens":500000,"cache_read_tokens":16524,"output_tokens":4894}),
    ];
    let path = write_transcript_rows(dir.path(), "audit", "transcript_full.jsonl", &rows);
    {
        let mut held = ag.saved.lock().await;
        let c = held.conversations.get_mut(id).unwrap();
        c.active_turn_id = Some("agy-turn-live".into());
        c.turns[0] = json!({
            "id": "agy-turn-live",
            "status": "inProgress",
            "turnStartedAtMs": 2000,
            "_acpUsageObservations": [
                {"tokens": 509453, "atMs": 2500},
                {"tokens": 521418, "atMs": 53458}
            ],
            "items": [{"type":"userMessage","id":"u1","sentAtMs":2000,"content":[{"type":"text","text":"继续"}]}]
        });
    }
    let (mut sample, updates) = observe_single_checkpoint(&ag, dir.path(), id).await;
    assert_eq!(updates[0]["item"]["durationMs"], 49_000);
    assert_eq!(updates[0]["item"]["compactionDurationSource"], "calculated");

    // 下一步 PLANNER_RESPONSE 刷盘后计算结果与 ACP 观测一致，且补齐推定型号。
    let flushed = [
        rows[0].clone(),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","step_index":1,"created_at":"1970-01-01T00:00:03Z","model":"gemini-4-neon","content":"a"}),
        rows[1].clone(),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","step_index":3,"created_at":"1970-01-01T00:00:53Z","model":"gemini-4-neon","content":"b"}),
    ];
    write_jsonl_rows(&path, &flushed);
    let evidence2 = transcript_metrics::read_file(&path).unwrap();
    let updates2 = sample.observe_checkpoints(&evidence2.checkpoints).unwrap();
    assert_eq!(updates2[0]["item"]["durationMs"], 49_000);
    assert_eq!(updates2[0]["item"]["compactionModel"], "gemini-4-neon");
    rt.client.close().await;
}

#[tokio::test]
async fn discovered_session_manual_compaction_duration_survives_local_transcript_sync() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let id = "antigravity-audit";
    {
        let mut held = ag.saved.lock().await;
        let c = held.conversations.get_mut(id).unwrap();
        c.discovered = true;
        c.turns = vec![
            json!({"id":"agy-local-turn-0","status":"completed","items":[{"type":"userMessage","id":"agy-local-user-0","content":[{"type":"text","text":"hi"}]}]}),
            json!({"id":"agy-compact-turn-1","status":"completed","items":[{
                "id":"agy-compact-1","type":"contextCompaction","backend":"antigravity","source":"manual",
                "status":"completed","completed":true,"durationMs":12345,"compactionDurationSource":"observed",
                "compactionModel":"gemini-4-flash","compactionModelSource":"specified"
            }]}),
        ].into();
        let local_reread = vec![
            json!({"id":"agy-local-turn-0","status":"completed","items":[{"type":"userMessage","id":"agy-local-user-0","content":[{"type":"text","text":"hi"}]}]}),
            json!({"id":"agy-local-compact-turn-3","status":"completed","items":[{
                "id":"agy-local-compact-3","type":"contextCompaction","backend":"antigravity","source":"manual",
                "status":"completed","completed":true
            }]}),
        ];
        c.sync_local_turns(local_reread, &[]);
        assert_eq!(c.turns.len(), 2);
        assert_eq!(c.turns[1]["id"], "agy-compact-turn-1");
        assert_eq!(c.turns[1]["items"][0]["durationMs"], 12345);
        assert_eq!(
            c.turns[1]["items"][0]["compactionDurationSource"],
            "observed"
        );
        assert_eq!(c.turns[1]["items"][0]["compactionModelSource"], "specified");
    }
    rt.client.close().await;
}

#[test]
fn agy_metrics_same_length_transcript_still_checks_message_identity() {
    let mut saved = vec![json!({"id":"current","turnStartedAtMs":5000,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"new"}]}]})];
    let parsed = vec![json!({"id":"agy-local-turn-0","turnStartedAtMs":1000,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"old"}]}],
        "_acpUsage":{"inputTokens":100,"outputTokens":10,"totalTokens":110}})];
    sync_turn_usage_from_transcript(&mut saved, &parsed);
    assert!(saved[0]["_acpUsage"].is_null());
}

#[tokio::test]
async fn agy_metrics_reads_model_steps_while_running_without_replacing_messages() {
    use std::io::Write;
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let path = transcript_logs_dir(dir.path(), "audit").join("transcript_full.jsonl");
    let first = concat!(
        "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"first\"}\n",
        "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"1970-01-01T00:00:01Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":100,\"cache_read_tokens\":20,\"output_tokens\":10}\n"
    );
    std::fs::write(&path, first).unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let turn = &mut saved
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .turns[0];
        turn["turnStartedAtMs"] = json!(1000);
        turn["firstTokenAtMs"] = json!(1200);
        turn["items"] = json!([{"id":"live-user","type":"userMessage","content":[{"type":"text","text":"first"}]}]);
        turn["_acpUsageObservations"] =
            json!([{"tokens":130,"atMs":3000},{"tokens":150,"atMs":5000}]);
    }
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let first_metrics = ag
        .session_metrics_from_root(c, Some(dir.path().to_owned()))
        .await
        .unwrap();
    assert_eq!(first_metrics["turnTokens"], 130);
    assert_eq!(first_metrics["steps"], 1);
    assert!(first_metrics["tokensPerSecond"].is_null());
    assert_eq!(first_metrics["cacheObservedAtMs"], 3000);
    // 已落盘第一步 130，ACP 提前报告两步累计 280。重放及迟到的第一步都不能增记或回退。
    let update = json!({"sessionUpdate":"usage_update","used":150,"size":1_048_576,
        "_meta":{"antigravity":{"turnUsage":{"inputTokens":210,"cachedReadTokens":45,
            "cachedWriteTokens":0,"outputTokens":25,"thoughtTokens":7,"totalTokens":280}}}});
    ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
    ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
    ag.handle_session_update(
        AUDIT_THREAD_ID,
        &json!({"sessionUpdate":"usage_update",
        "_meta":{"antigravity":{"turnUsage":{"inputTokens":100,"cachedReadTokens":20,
        "outputTokens":10,"totalTokens":130}}}}),
    )
    .await;
    let running = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    let live = ag
        .session_metrics_from_root(running.clone(), Some(dir.path().to_owned()))
        .await
        .unwrap();
    assert_eq!(running.token_usage["last"]["totalTokens"], 150);
    assert_eq!(live["turnTokens"], 280);
    assert_eq!(live["totalTokens"], 280);
    assert_eq!(live["inputTokens"], 255);
    assert_eq!(live["cachedInputTokens"], 45);
    assert_eq!(live["sessionTokens"]["reasoningTokens"], 7);
    assert_eq!(live["_billingParts"][0]["inputTokens"], 210);
    assert_eq!(live["_billingParts"][0]["outputTokens"], 25);
    assert_eq!(live["_billingParts"][0]["cachedInputTokens"], 45);
    assert!(live["tokensPerSecond"].is_null());
    let priced = crate::session_metrics_cost::with_prices(
        live,
        &json!({
            "test-model":{"input_cost_per_token":1.0,"output_cost_per_token":2.0,"cache_read_input_token_cost":0.5}
        }),
    );
    assert_eq!(priced["billing"]["totalCostUsd"], 282.5);
    assert_eq!(priced["billing"]["sessionTotalCostUsd"], 282.5);
    let mut completed = ag.conversation("antigravity-audit").await.unwrap();
    completed.turns[0]["_acpUsage"] = json!({
        "inputTokens":210,"cachedReadTokens":45,"outputTokens":25,"totalTokens":280
    });
    let before_log_flush = ag
        .session_metrics_from_root(completed.clone(), Some(dir.path().to_owned()))
        .await
        .unwrap();
    assert_eq!(before_log_flush["turnTokens"], 280);
    assert_eq!(
        before_log_flush["totalTokens"], 280,
        "最终回执先于日志落盘时不能回退已确认累计"
    );
    assert_eq!(before_log_flush["sessionTokens"]["inputTokens"], 255);
    completed.turns[0]["status"] = json!("completed");
    completed.turns[0]["_acpUsage"]["source"] = json!("prompt");
    completed.turns[0]["_acpUsage"]["promptScope"] = json!("single");
    let prompt_turn_id = completed.turns[0]["id"].clone();
    completed.turns[0]["_acpUsage"]["turnId"] = prompt_turn_id;
    let final_before_flush = ag
        .session_metrics_from_root(completed, Some(dir.path().to_owned()))
        .await
        .unwrap();
    assert_eq!(
        final_before_flush["totalTokens"], 280,
        "已完成且范围已确认的最终回执仍可先于日志"
    );
    let second = "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":3,\"created_at\":\"1970-01-01T00:00:03Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":110,\"cache_read_tokens\":25,\"output_tokens\":15}\n";
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    file.write_all(second.as_bytes()).unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let second_metrics = ag
        .session_metrics_from_root(c, Some(dir.path().to_owned()))
        .await
        .unwrap();
    assert_eq!(second_metrics["turnTokens"], 280);
    assert_eq!(second_metrics["totalTokens"], 280);
    assert_eq!(second_metrics["cachedInputTokens"], 45);
    assert_eq!(second_metrics["steps"], 2);
    assert!(second_metrics["tokensPerSecond"].is_null());
    assert_eq!(second_metrics["cacheObservedAtMs"], 5000);
    assert_eq!(second_metrics["_billingParts"].as_array().unwrap().len(), 2);
    file.write_all(second.as_bytes()).unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let repeated = ag
        .session_metrics_from_root(c, Some(dir.path().to_owned()))
        .await
        .unwrap();
    let saved = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert_eq!(repeated["totalTokens"], 280);
    assert_eq!(repeated["steps"], 2);
    assert!(saved.active());
    assert_eq!(saved.turns[0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(saved.turns[0]["items"][0]["id"], "live-user");
    assert_eq!(
        saved.turns[0]["_acpUsage"], running.turns[0]["_acpUsage"],
        "统计读取不覆盖原生流式快照或伪造完成状态"
    );
}

#[tokio::test]
async fn agy_turn_usage_pump_commits_last_snapshot_before_cancel_receipt() {
    let script = r#"if(q.method==="session/prompt"){
        const send=update=>console.log(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:q.params.sessionId,update}}));
        send({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"partial"}});
        for (const totalTokens of [130,280,280]) {
            const turnUsage={inputTokens:totalTokens-30,outputTokens:10,cachedReadTokens:20,totalTokens};
            send({sessionUpdate:"usage_update",used:150,size:1000,_meta:{antigravity:{turnUsage}}});
        }
        console.log(JSON.stringify({id:q.id,result:{stopReason:"cancelled",usage:{size:1000}}}));
    }else console.log(JSON.stringify({id:q.id,result:{}}));"#;
    let (dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
    ag.dispatch_turn(
        AUDIT_THREAD_ID,
        &rt,
        &json!({"prompt":"first","clientUserMessageId":"live-test"}),
    )
    .await
    .unwrap();
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    rt.client.close().await;
    let reopened = Antigravity::open_for_test(dir.path()).unwrap();
    let c = reopened.conversation(AUDIT_THREAD_ID).await.unwrap();
    assert_eq!(c.turns[0]["status"], "interrupted");
    assert_eq!(c.turns[0]["_acpUsage"]["totalTokens"], 280);
    assert_eq!(c.token_usage["last"]["totalTokens"], 150);
}

#[tokio::test]
async fn agy_turn_usage_survives_cancel_or_disconnect_without_a_final_bill() {
    for (result, status) in [
        (Ok(json!({"stopReason":"cancelled"})), "interrupted"),
        (Err(anyhow::anyhow!("connection closed")), "failed"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::open_for_test(dir.path()).unwrap();
        let mut c = test_conversation(AUDIT_THREAD_ID, "audit", missing_agy_env_config(dir.path()));
        c.model = "gemini-4-neon-high".into();
        c.active_turn_id = Some("turn-1".into());
        c.turns.push(
            json!({"id":"turn-1","status":"inProgress","turnStartedAtMs":1000,
            "items":[{"type":"userMessage","content":[{"type":"text","text":"first"}]}]}),
        );
        ag.saved
            .lock()
            .await
            .conversations
            .insert(AUDIT_THREAD_ID.into(), c);
        let mut update = json!({"sessionUpdate":"usage_update","used":24_397,"size":1_048_576,
            "_meta":{"antigravity":{"turnUsage":{"inputTokens":24_372,"outputTokens":25,
                "cachedReadTokens":0,"cachedWriteTokens":0,"thoughtTokens":23,"totalTokens":24_397}}}});
        ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
        let first = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
        assert_eq!(first.turns[0]["_acpUsage"]["totalTokens"], 24_397);
        update["used"] = json!(12_000);
        update["_meta"]["antigravity"]["turnUsage"] = json!({"inputTokens":25_000,"cachedReadTokens":10_000,
            "cachedWriteTokens":300,"outputTokens":200,"thoughtTokens":100,"totalTokens":35_500});
        ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
        ag.finish_turn(AUDIT_THREAD_ID, "turn-1", result).await;
        update["_meta"]["antigravity"]["turnUsage"] = json!({"inputTokens":45_000,"outputTokens":5,"cachedReadTokens":0,"totalTokens":45_005});
        ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
        assert_eq!(
            ag.conversation(AUDIT_THREAD_ID).await.unwrap().turns[0]["_acpUsage"]["totalTokens"],
            35_500
        );
        let reopened = Antigravity::open_for_test(dir.path()).unwrap();
        let saved = reopened.conversation(AUDIT_THREAD_ID).await.unwrap();
        assert_eq!(saved.turns[0]["status"], status);
        assert_eq!(saved.token_usage["last"]["totalTokens"], 12_000);
        let metrics = reopened
            .session_metrics_from_root(saved.clone(), None)
            .await
            .unwrap();
        assert_eq!(metrics["turnTokens"], 35_500);
        assert_eq!(metrics["inputTokens"], 35_300);
        assert_eq!(metrics["outputTokens"], 200);
        assert_eq!(metrics["_billingParts"][0]["cacheWriteTokens"], 300);
        assert_eq!(metrics["_billingParts"][0]["inputTokens"], 25_000);
        assert!(
            metrics["totalTokens"].is_null(),
            "没有完整历史不能推算会话总量"
        );
        let priced = crate::session_metrics_cost::with_prices(
            metrics,
            &json!({
                "gemini-4-neon":{"input_cost_per_token":1.0,"output_cost_per_token":2.0,
                    "cache_read_input_token_cost":0.5,"cache_creation_input_token_cost":3.0}
            }),
        );
        assert_eq!(priced["billing"]["totalTokens"], 35_500);
        assert!(
            priced["billing"]["totalCostUsd"].is_null(),
            "写入没有 TTL 时不猜价格"
        );
        let path = transcript_logs_dir(dir.path(), "audit").join("transcript_full.jsonl");
        std::fs::write(path, concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"first\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"1970-01-01T00:00:01Z\",\"input_tokens\":24372,\"cache_read_tokens\":0,\"output_tokens\":25}\n"
        )).unwrap();
        let delayed = reopened
            .session_metrics_from_root(saved, Some(dir.path().to_owned()))
            .await
            .unwrap();
        assert_eq!(delayed["turnTokens"], 35_500);
        assert_eq!(
            delayed["totalTokens"], 35_500,
            "中断后不能用迟到的第一步覆盖最后确认值"
        );
    }
}

#[tokio::test]
async fn agy_turn_usage_rejects_ambiguous_or_malformed_frames_and_preserves_legacy_updates() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let update = json!({"sessionUpdate":"usage_update","used":40,"size":1000,
        "_meta":{"antigravity":{"turnUsage":{"inputTokens":90,"cachedReadTokens":5,"outputTokens":5,"totalTokens":100}}}});
    {
        let mut saved = ag.saved.lock().await;
        let turn = &mut saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap().turns[0];
        turn["items"] = json!([{"type":"userMessage"},{"type":"userMessage"}]);
    }
    ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
    {
        let mut saved = ag.saved.lock().await;
        let turn = &mut saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap().turns[0];
        assert!(turn["_acpUsage"].is_null());
        turn["items"] = json!([{"type":"userMessage"}]);
        TurnMut::new(turn).set_pending_prompts(2);
    }
    ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
    {
        let mut saved = ag.saved.lock().await;
        let turn = &mut saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap().turns[0];
        assert!(turn["_acpUsage"].is_null());
        TurnMut::new(turn).set_pending_prompts(1);
    }
    ag.handle_session_update(
        AUDIT_THREAD_ID,
        &json!({"sessionUpdate":"usage_update",
        "inputTokens":20,"outputTokens":2,"cachedReadTokens":0,"totalTokens":22}),
    )
    .await;
    assert_eq!(
        ag.conversation(AUDIT_THREAD_ID).await.unwrap().turns[0]["_acpUsage"]["totalTokens"],
        22
    );
    ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
    for (key, bad) in [
        ("inputTokens", json!(-1)),
        ("totalTokens", json!(102)),
        ("outputTokens", json!(9_007_199_254_740_992_u64)),
    ] {
        let mut invalid = update.clone();
        invalid["_meta"]["antigravity"]["turnUsage"][key] = bad;
        ag.handle_session_update(AUDIT_THREAD_ID, &invalid).await;
    }
    ag.handle_session_update(
        AUDIT_THREAD_ID,
        &json!({"sessionUpdate":"usage_update","used":0,"size":1000}),
    )
    .await;
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    assert_eq!(c.turns[0]["_acpUsage"]["totalTokens"], 100);
    assert_eq!(c.token_usage["last"]["totalTokens"], 0);
    let message = ag
        .saved
        .lock()
        .await
        .conversations
        .get_mut(AUDIT_THREAD_ID)
        .unwrap()
        .remote_queue
        .enqueue(
            json!({"prompt":"more","clientUserMessageId":"second"}),
            now_ms(),
        );
    let more_blocks = vec![json!({"type": "text", "text": "more"})];
    ag.confirm_steering_message_with_boundary(steering::ConfirmSteeringRequest {
        id: AUDIT_THREAD_ID,
        native_id: "audit",
        turn_id: "turn-1",
        message: &message,
        acp_text: Some("more"),
        inline_files: &[],
        dispatched_blocks: &more_blocks,
        dispatched_at: now_ms(),
        matched_step: None,
        mode: steering::SteeringConfirmMode::Direct {
            require_active: true,
            confirm_by: "test",
        },
        injected_side_boundary: false,
    })
    .await
    .unwrap();
    ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
    let steered = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    rt.client.close().await;
    let metrics =
        projection::compute_session_metrics(steered.turns.as_arcs(), &Value::Null, "", 100);
    assert!(
        metrics["turnTokens"].is_null(),
        "追加引导后先前快照不能冒充整轮"
    );
    assert!(metrics["totalTokens"].is_null());
}

#[test]
fn restore_prefix_token_usage_after_rewind_recovers_last_step_and_respects_compaction() {
    let turns = vec![
        json!({
            "id": "t1",
            "items": [{"type": "userMessage"}],
            "_acpUsage": { "lastStepTokens": 120_000, "lastStepIndex": 10, "model": "gemini-4-neon" }
        }),
        json!({
            "id": "t2",
            "items": [{"type": "userMessage"}, {"type": "agentMessage"}],
            "_acpUsage": { "lastStepTokens": 255_150, "lastStepIndex": 165, "model": "gemini-4-neon" }
        }),
    ];
    let existing = json!({
        "last": { "totalTokens": 280_000 },
        "modelContextWindow": 1_048_576,
        "modelContextWindowSource": { "kind": "native", "model": "gemini-4-neon" }
    });
    let (step, restored) =
        restore_prefix_token_usage_after_rewind(&turns, &existing, "gemini-4-neon");
    assert_eq!(step, Some(165));
    assert_eq!(restored["last"]["totalTokens"], 255_150);
    assert_eq!(restored["modelContextWindow"], 1_048_576);
    assert_eq!(restored["modelContextWindowSource"]["kind"], "native");

    // 截断后剩余前缀尾部紧跟压缩项时，保守返回空值避免误展示压缩前旧占用。
    let compacted = vec![json!({
        "id": "t2",
        "items": [{"type": "agentMessage"}, {"type": "contextCompaction", "stepIndex": 166}],
        "_acpUsage": { "lastStepTokens": 255_150, "lastStepIndex": 165, "model": "gemini-4-neon" }
    })];
    let (step_cp, usage_cp) =
        restore_prefix_token_usage_after_rewind(&compacted, &existing, "gemini-4-neon");
    assert_eq!(step_cp, None);
    assert!(usage_cp.is_null());

    // 单轮清空后无剩余前缀，返回空值。
    let (step_empty, usage_empty) =
        restore_prefix_token_usage_after_rewind(&[] as &[Value], &existing, "gemini-4-neon");
    assert_eq!(step_empty, None);
    assert!(usage_empty.is_null());
}

#[test]
fn agy_metrics_incremental_reader_waits_for_newline_and_detects_rewrite() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("transcript.jsonl");
    let user = "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"first\"}\n";
    let call = "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"1970-01-01T00:00:01Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":100,\"cache_read_tokens\":20,\"output_tokens\":10}";
    std::fs::write(&path, format!("{user}{call}")).unwrap();
    let pending = transcript_metrics::read_file(&path).unwrap();
    assert!(pending.usage.is_null());
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    file.write_all(b"\n").unwrap();
    let complete = transcript_metrics::read_file(&path).unwrap();
    assert_eq!(complete.usage["totalTokens"], 130);
    assert!(
        complete.turns[0].get("items").is_none(),
        "统计缓存只存输入指纹，不复制正文"
    );
    let cached = transcript_metrics::read_file(&path).unwrap();
    assert!(Arc::ptr_eq(&complete, &cached), "未变化文件复用统计快照");
    writeln!(
        file,
        "{}",
        json!({"type":"USER_INPUT","step_index":2,
        "created_at":"1970-01-01T00:00:03Z","content":"second"})
    )
    .unwrap();
    writeln!(file, "{call}").unwrap();
    let repeated = transcript_metrics::read_file(&path).unwrap();
    assert_eq!(
        repeated.turns[0]["_acpUsage"]["totalTokens"], 130,
        "迟到旧步骤仍属于原输入"
    );
    assert!(
        repeated.turns[1]["_acpUsage"].is_null(),
        "旧步骤重复写入不能转移到新轮次"
    );
    assert_eq!(repeated.usage["totalTokens"], 130);
    drop(file);
    std::fs::write(&path, user).unwrap();
    let rewritten = transcript_metrics::read_file(&path).unwrap();
    assert!(rewritten.usage.is_null(), "截断后的原文件不能沿用旧累计");
}

#[test]
fn agy_metrics_large_transcript_tail_does_not_claim_a_session_total() {
    let dir = tempfile::tempdir().unwrap();
    let path = transcript_logs_dir(dir.path(), "audit").join("transcript_full.jsonl");
    write_sparse_transcript_tail(
        &path,
        33 * 1024 * 1024,
        concat!(
            "\n",
            "{\"type\":\"USER_INPUT\",\"step_index\":100,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"tail\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":101,\"created_at\":\"1970-01-01T00:00:01Z\",\"input_tokens\":10,\"cache_read_tokens\":5,\"output_tokens\":2}\n"
        )
        .as_bytes(),
    );
    let snapshot = transcript_metrics::read(dir.path(), "audit")
        .unwrap()
        .unwrap();
    assert!(!snapshot.complete);
    assert_eq!(snapshot.turns[0]["_acpUsage"]["totalTokens"], 17);
}

#[test]
fn agy_metrics_retiring_call_details_keeps_totals_and_deduplicates_old_steps() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("transcript.jsonl");
    let mut file = std::fs::File::create(&path).unwrap();
    writeln!(
        file,
        "{}",
        json!({"type":"USER_INPUT","step_index":0,
        "created_at":"1970-01-01T00:00:01Z","content":"long"})
    )
    .unwrap();
    let count = crate::session_metrics_cost::MAX_PARTS as u64 + 2;
    for step in 1..=count {
        writeln!(
            file,
            "{}",
            json!({"type":"PLANNER_RESPONSE","step_index":step,
            "created_at":"1970-01-01T00:00:02Z","model":"gemini-4-neon-high",
            "input_tokens":1,"cache_read_tokens":1,"output_tokens":1})
        )
        .unwrap();
    }
    let before = transcript_metrics::read_file(&path).unwrap();
    assert!(before.complete);
    assert_eq!(before.usage["totalTokens"], count * 3);
    assert_eq!(before.turns[0]["_acpUsage"]["steps"], count);
    assert_eq!(before.turns[0]["_acpUsage"]["billingComplete"], false);
    writeln!(
        file,
        "{}",
        json!({"type":"PLANNER_RESPONSE","step_index":1,
        "created_at":"1970-01-01T00:00:02Z","model":"gemini-4-neon-high",
        "input_tokens":1,"cache_read_tokens":1,"output_tokens":1})
    )
    .unwrap();
    let repeated = transcript_metrics::read_file(&path).unwrap();
    assert_eq!(repeated.usage["totalTokens"], count * 3);
    assert_eq!(repeated.turns[0]["_acpUsage"]["steps"], count);
}

#[tokio::test]
async fn agy_metrics_rejects_snapshot_after_native_session_changes() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let old = ag.conversation("antigravity-audit").await.unwrap();
    ag.saved
        .lock()
        .await
        .conversations
        .get_mut("antigravity-audit")
        .unwrap()
        .native_id = "changed".into();
    let stale = ag
        .session_metrics_from_root(old, Some(dir.path().to_owned()))
        .await
        .unwrap();
    rt.client.close().await;
    assert!(stale.is_null());
}

#[test]
fn agy_metrics_ambiguous_repeated_input_does_not_cross_turns() {
    let mut turns = vec![
        json!({"id":"one","turnStartedAtMs":1100,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}]}),
        json!({"id":"two","turnStartedAtMs":1500,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}]}),
    ];
    let parsed = vec![json!({"turnStartedAtMs":1000,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}],
        "_acpUsage":{"inputTokens":10,"uncachedInputTokens":5,"cachedReadTokens":5,"outputTokens":2,"totalTokens":12}})];
    sync_turn_usage_from_transcript(&mut turns, &parsed);
    assert!(turns.iter().all(|t| t["_acpUsage"].is_null()));
}

#[test]
fn agy_native_error_preserves_text_and_only_explicit_details() {
    let message = "RESOURCE_EXHAUSTED";
    let detail = "Your weekly quota is exhausted.\nResets 2:40pm (America/Los_Angeles)";
    for data in [
        json!(detail),
        json!({"message":detail}),
        json!({"details":detail}),
        json!({"error":{"message":detail}}),
        json!({"message":"","details":detail}),
        json!({"message":message,"details":detail}),
    ] {
        let failure = acp::map_acp_rpc_error(-32603, message, Some(&data));
        let api = failure.downcast_ref::<ApiError>().unwrap();
        assert!(!api.outcome_unknown);
        assert_eq!(api.message, message, "HTTP 回执也不能拼接或改写实例主错误");
        let projected = acp::turn_error(&failure);
        assert_eq!(projected["source"], "antigravity");
        assert_eq!(projected["nativeMessage"], message);
        assert_eq!(
            projected["nativeDetails"]
                .as_array()
                .unwrap()
                .last()
                .unwrap(),
            detail
        );
        assert_eq!(projected["code"], -32603);
    }
    let opaque = json!({"headers":{"Authorization":"fixture-secret"},"retryAfter":60});
    let failure = acp::map_acp_rpc_error(429, message, Some(&opaque));
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        429
    );
    assert_eq!(acp::turn_error(&failure)["nativeMessage"], message);
    assert!(
        !acp::turn_error(&failure)
            .to_string()
            .contains("fixture-secret")
    );
    let duplicate = acp::map_acp_rpc_error(429, detail, Some(&json!({"message":detail})));
    assert_eq!(acp::turn_error(&duplicate)["nativeMessage"], detail);
    assert!(acp::turn_error(&duplicate).get("nativeDetails").is_none());
    for (code, raw) in [
        (
            -32603,
            " \tQuota  exceeded\r\n重置时间：2:40pm (America/Los_Angeles)  \n",
        ),
        (-32602, "Invalid params"),
        (-32601, "Method not found"),
        (-32000, "Authentication required"),
        (-32603, "subscription_required"),
        (-32603, "trajectory not found"),
    ] {
        let failure = acp::map_acp_rpc_error(code, raw, None);
        assert_eq!(failure.to_string(), raw, "不翻译、不补前后缀、不裁剪空白");
        assert_eq!(failure.downcast_ref::<ApiError>().unwrap().message, raw);
        assert_eq!(acp::turn_error(&failure)["nativeMessage"], raw);
    }
    let transport = anyhow::Error::new(ApiError::new(503, "connection closed"));
    assert!(acp::turn_error(&transport).get("nativeMessage").is_none());
    let auth = acp::map_acp_rpc_error(-32000, "Authentication required", None);
    let auth_api = auth.downcast_ref::<ApiError>().unwrap();
    assert_eq!(auth_api.status_code(), crate::BACKEND_AUTH_REQUIRED_STATUS);
    assert!(auth_api.is_backend_auth_required());
    assert_eq!(acp::turn_error(&auth)["statusCode"], 401);
}

#[tokio::test]
async fn agy_quota_terminal_error_is_persisted_without_retry_or_unknown_receipt() {
    let script = r#"if(q.method==="session/prompt"){
            globalThis.prompts=(globalThis.prompts||0)+1;
            console.log(JSON.stringify({id:q.id,error:{code:-32603,message:"RESOURCE_EXHAUSTED",
                data:{message:"Weekly quota exhausted.\nResets 2:40pm (America/Los_Angeles)"}}}));
        } else {console.log(JSON.stringify({id:q.id,result:{prompts:globalThis.prompts||0}}));}"#;
    let (dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.goal = json!({"status":"active","objective":"fixture","iterations":1});
        c.remote_queue
            .enqueue(json!({"clientUserMessageId":"later","prompt":"queued"}), 1);
    }
    let result = ag
        .dispatch_turn(
            "antigravity-audit",
            &rt,
            &json!({
                "prompt":"limited","clientUserMessageId":"limited"
            }),
        )
        .await;
    let failure = result.unwrap_err();
    assert!(
        !failure.downcast_ref::<ApiError>().unwrap().outcome_unknown,
        "原生明确拒绝即使映射到 503 也不属于送达未知"
    );
    wait_until_inactive(&ag, AUDIT_THREAD_ID, AUDIT_ACTION_TIMEOUT).await;
    ag.drain_queues().await;
    let count = rt
        .client
        .request_with_timeout("fixture/count", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap();
    rt.client.close().await;
    assert_eq!(count["prompts"], 1, "限额后不得自动续发或派发后续队列");
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    assert_eq!(c.turns.len(), 1);
    assert_eq!(c.turns[0]["status"], "failed");
    assert_eq!(c.turns[0]["error"]["nativeMessage"], "RESOURCE_EXHAUSTED");
    assert_eq!(
        c.turns[0]["error"]["nativeDetails"],
        json!(["Weekly quota exhausted.\nResets 2:40pm (America/Los_Angeles)"])
    );
    assert!(
        c.turns[0]["items"].as_array().unwrap().is_empty(),
        "拒绝不能伪造已接收的用户消息"
    );
    assert!(c.remote_queue.paused);
    assert!(
        c.goal.is_null(),
        "单轮目标失败结束时应自动清空，不伪造 paused"
    );
    let persisted_turn = reopened_first_turn(dir.path(), AUDIT_THREAD_ID).await;
    assert_eq!(persisted_turn["error"], c.turns[0]["error"]);
    assert!(persisted_turn.get("_promptError").is_none());
}

#[tokio::test]
async fn agy_quota_error_survives_pending_prompts_and_local_history_refresh() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.discovered = true;
        c.turns[0]["id"] = json!("agy-turn-managed");
        c.active_turn_id = Some("agy-turn-managed".into());
        c.turns[0]["_pendingPrompts"] = json!(2);
        c.turns[0]["items"] = json!([{"id":"reply","type":"agentMessage","text":"partial reply"}]);
    }
    let failure = acp::map_acp_rpc_error(429, "Quota exceeded", None);
    ag.finish_turn("antigravity-audit", "agy-turn-managed", Err(failure))
        .await;
    assert!(ag.conversation("antigravity-audit").await.unwrap().active());
    ag.finish_turn(
        "antigravity-audit",
        "agy-turn-managed",
        Ok(json!({"stopReason":"end_turn"})),
    )
    .await;
    rt.client.close().await;
    let mut c = ag.conversation("antigravity-audit").await.unwrap();
    let before = c.turns.clone();
    c.sync_local_turns(
        vec![json!({"id":"agy-local-turn-0","status":"completed","items":[]})],
        &[],
    );
    assert_eq!(c.turns, before, "转录刷新不能清除已确认正文与最终原生错误");
    assert_eq!(c.turns[0]["status"], "failed");
    assert_eq!(c.turns[0]["error"]["nativeMessage"], "Quota exceeded");
    c.turns.clear();
    c.sync_local_turns(vec![json!({"id":"agy-local-turn-0","items":[]})], &[]);
    assert_eq!(
        c.turns[0]["id"], "agy-local-turn-0",
        "尚未接续执行的外部历史仍正常导入"
    );
    c.sync_local_turns(vec![json!({"id":"agy-local-turn-1","items":[]})], &[]);
    assert_eq!(c.turns[0]["id"], "agy-local-turn-1");
}

#[tokio::test]
async fn agy_compaction_failure_preserves_native_error_and_history() {
    let raw = " \tQuota exhausted\r\n原生错误  ";
    let detail = "  Resets 2:40pm (America/Los_Angeles)\r\n";
    let response_error = json!({"code":-32603,"message":raw,"data":{"message":detail}});
    let script = format!(
        "if(q.method==='session/prompt')console.log(JSON.stringify({{id:q.id,error:{response_error}}}));"
    );
    let (dir, ag, _auth, rt) = audit_fixture(&script, false, true).await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.token_usage = native_1m_token_usage(18_420, None);
        c.active_turn_id = Some("agy-compact-audit".into());
        c.compaction = json!({"state":"running"});
        c.turns.push(json!({"id":"agy-compact-audit","status":"inProgress","items":[
            {"id":"compact-item","type":"contextCompaction","status":"inProgress","completed":false}
        ]}));
        c.remote_queue
            .enqueue(json!({"clientUserMessageId":"later","prompt":"queued"}), 1);
    }
    ag.handle_session_update(AUDIT_THREAD_ID, &json!({"sessionUpdate":"usage_update","totalTokens":500_000,"inputTokens":499_000,"outputTokens":1_000})).await;
    ag.handle_session_update(AUDIT_THREAD_ID, &json!({"sessionUpdate":"usage_update","size":1_048_576,
        "_meta":{"antigravity":{"turnUsage":{"inputTokens":100,"cachedReadTokens":0,"outputTokens":10,"totalTokens":110}}}})).await;
    assert!(ag.conversation(AUDIT_THREAD_ID).await.unwrap().turns[0]["_acpUsage"].is_null());
    let result = rt
        .client
        .session_prompt("audit", vec![json!({"type":"text","text":"/compact"})])
        .await;
    assert!(result.is_err());
    ag.finish_compaction(
        "antigravity-audit",
        "agy-compact-audit",
        "compact-item",
        &rt,
        None,
        1200,
        200,
        result,
    )
    .await;
    rt.client.close().await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(c.token_usage["last"]["totalTokens"], 18_420);
    assert!(!c.active());
    assert!(c.remote_queue.paused);
    assert_eq!(c.turns[0]["status"], "failed");
    assert_eq!(c.turns[0]["items"][0]["status"], "failed");
    let event = &c.turns[0]["items"][0];
    assert_eq!(event["durationMs"], 200);
    assert_eq!(event["recordedAtMs"], 1200);
    assert_eq!(event["compactionDurationSource"], "observed");
    assert!(event["postTokens"].is_null() && event["summaryOutputTokens"].is_null());
    assert_eq!(c.turns[0]["error"]["source"], "antigravity");
    assert_eq!(c.turns[0]["error"]["nativeMessage"], raw);
    assert_eq!(c.turns[0]["error"]["nativeDetails"], json!([detail]));
    let persisted_turn = reopened_first_turn(dir.path(), AUDIT_THREAD_ID).await;
    assert_eq!(persisted_turn["error"], c.turns[0]["error"]);
}

#[tokio::test]
async fn agy_compaction_invalidates_only_previous_context_when_usage_is_missing() {
    let (_dir, ag, _auth, rt) = audit_fixture("", false, true).await;
    // 真实 `agy acp`（1.5.25 ~ 1.6.x）执行裸 `/compact` 时仅运行摘要生成调用并在 `end_turn` 前发送一次 `usage_update`：
    // 其 `used` / `totalTokens` 均为压缩前上下文或摘要调用本身的占用（例如 797,000 ≈ 76%），绝非压缩后剩余上下文。
    // 压缩成功结束时必须统一将 `token_usage.last` 置空失效（圆环更新为 `—`），并保留会话模型窗口。
    for (index, (live_update, usage)) in [
        (None, json!({"totalTokens":450_000,"outputTokens":350})),
        (None, json!({"size":1_048_576})),
        (
            Some(json!({"sessionUpdate":"usage_update","used":797_000,"size":1_048_576})),
            json!({}),
        ),
        (
            Some(json!({"sessionUpdate":"usage_update","used":797_000,"size":1_048_576})),
            json!({"used":797_000,"totalTokens":800_500,"outputTokens":3_500}),
        ),
        (None, json!({"used":0})),
    ]
    .into_iter()
    .enumerate()
    {
        let turn_id = format!("agy-compact-turn-{index}");
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap();
            c.token_usage = native_1m_token_usage(797_000, None);
            c.active_turn_id = Some(turn_id.clone());
            c.compaction = json!({"state":"running","turnId":turn_id});
            c.turns.push(json!({"id":turn_id,"status":"inProgress","turnStartedAtMs":1000,"items":[
                {"id":"compact-item","type":"contextCompaction","status":"inProgress","completed":false}
            ]}));
        }
        if let Some(update) = live_update {
            ag.handle_session_update(AUDIT_THREAD_ID, &update).await;
            let during = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
            assert_eq!(
                during.token_usage["last"]["totalTokens"], 797_000,
                "压缩尚未确认完成前保留原占用（若随后压缩失败不丢失旧值）"
            );
            assert!(
                elves_protocol_types::TurnRef::new(during.turns.last().unwrap())
                    .acp_usage_observations()
                    .is_none(),
                "手动 /compact 期间的摘要 usage_update 不得记入 ACP 用量观测列表"
            );
        }
        ag.finish_compaction(
            AUDIT_THREAD_ID,
            &turn_id,
            "compact-item",
            &rt,
            None,
            1200,
            200,
            Ok(json!({"stopReason":"end_turn","usage":usage})),
        )
        .await;
        let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
        assert!(
            c.token_usage["last"]["totalTokens"].is_null(),
            "case {index}: 裸 /compact 完成后必须失效压缩前/摘要占用，不得滞留 76%"
        );
        assert_eq!(c.token_usage["modelContextWindow"], 1_048_576);
    }

    // 回归：压缩结束时若 used 未知（null），context_updated_at_ms 仅锚定到压缩开始时间，不压掉随后转录回填；
    // 且即使 active_turn_id 在模型恢复/重连期间已被清空，仍须结算本次压缩轮的上下文占用。
    let detached_turn = "agy-compact-turn-detached";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap();
        c.token_usage = native_1m_token_usage(42_000, None);
        c.context_updated_at_ms = 500;
        c.active_turn_id = None;
        c.compaction = json!({"state":"running","turnId":detached_turn});
        c.turns.push(json!({"id":detached_turn,"status":"inProgress","turnStartedAtMs":1000,"items":[
            {"id":"compact-detached","type":"contextCompaction","status":"inProgress","completed":false}
        ]}));
    }
    ag.finish_compaction(
        AUDIT_THREAD_ID,
        detached_turn,
        "compact-detached",
        &rt,
        None,
        5000,
        200,
        Ok(json!({"stopReason":"end_turn","usage":{}})),
    )
    .await;
    let c = ag.conversation(AUDIT_THREAD_ID).await.unwrap();
    assert!(
        c.token_usage["last"]["totalTokens"].is_null(),
        "active_turn_id 已被清空且无更新用量时仍须完成压缩失效"
    );
    assert_eq!(
        c.context_updated_at_ms, 1000,
        "used 未知时时间戳只锚定到 turnStartedAtMs，不得抬高到完成时刻 5000 拦截压缩后转录"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn agy_start_compaction_applies_selected_model_and_publishes_settings_update() {
    let script = r#"if(q.method==='session/set_config_option')console.log(JSON.stringify({id:q.id,result:{configOptions:[{id:'thought_level',currentValue:'medium'}]}}));else if(q.method==='session/prompt')setTimeout(()=>console.log(JSON.stringify({id:q.id,result:{stopReason:'end_turn'}})),40);else console.log(JSON.stringify({id:q.id,result:{}}));"#;
    let (_dir, ag, auth, rt) = audit_fixture(script, false, true).await;
    let tid = "antigravity-audit";
    let resp = ag
        .command(
            "compact",
            &json!({
                "threadId": tid,
                "model": "gemini-4-pro",
                "reasoningEffort": "xhigh"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(resp["model"], "gemini-4-pro");
    assert_eq!(resp["reasoningEffort"], "xhigh");
    let conv = ag.conversation(tid).await.unwrap();
    assert_eq!(conv.model, "gemini-4-pro");
    assert_eq!(conv.effort, "xhigh");
    {
        let events = ag.published_events.lock().unwrap();
        assert!(
            events
                .iter()
                .any(|ev| ev["method"] == "thread/settings/updated"
                    && ev["params"]["threadId"] == tid
                    && ev["params"]["model"] == "gemini-4-pro"
                    && ev["params"]["reasoningEffort"] == "xhigh"),
            "手动压缩应用新模型/思考深度后必须广播 thread/settings/updated"
        );
    }
    // 等待后台压缩任务收尾再关闭 mock client，避免悬空日志干扰。
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    rt.client.close().await;
}

#[tokio::test]
async fn audit_history_keeps_per_turn_plan_without_session_plan() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    ag.saved
        .lock()
        .await
        .conversations
        .get_mut("antigravity-audit")
        .unwrap()
        .turns = vec![
        json!({"id":"turn-1","status":"completed","items":[],"plan":[{"step":"old","status":"completed"}]}),
        json!({"id":"turn-2","status":"completed","items":[]}),
        json!({"id":"turn-3","status":"completed","items":[],"plan":[]}),
    ].into();
    let history = ag
        .history_authorized(&json!({"threadId":"antigravity-audit"}), None)
        .await
        .unwrap();
    rt.client.close().await;
    assert!(
        history.get("sessionPlan").is_none(),
        "Antigravity 按轮次展示 update_steps，不应下发会话级 sessionPlan"
    );
    let data = history["data"].as_array().unwrap();
    assert_eq!(data.len(), 3);
    assert_eq!(data[0]["id"], "turn-3");
    assert_eq!(data[0]["plan"], json!([]));
    assert_eq!(data[1]["id"], "turn-2");
    assert!(
        data[1].get("plan").is_none(),
        "未更新计划的后续轮次不得继承前序轮次清单"
    );
    assert_eq!(data[2]["id"], "turn-1");
    assert_eq!(
        data[2]["plan"],
        json!([{"step":"old","status":"completed"}])
    );
}

#[test]
fn audit_zero_cache_is_known_but_missing_cache_is_unknown() {
    let base =
        json!({"id":"t","_acpUsage":{"inputTokens":100,"outputTokens":10,"cachedReadTokens":0}});
    let metrics = projection::compute_session_metrics(&[base.clone()], &Value::Null, "", 1);
    assert_eq!(metrics["cacheHitRate"], 0.0);
    let mut missing = base;
    missing["_acpUsage"]
        .as_object_mut()
        .unwrap()
        .remove("cachedReadTokens");
    let metrics = projection::compute_session_metrics(&[missing], &Value::Null, "", 1);
    assert!(metrics["cacheHitRate"].is_null());
}

#[test]
fn syncs_multi_step_turn_usage_and_computes_complete_session_metrics() {
    let mut saved_turns = vec![json!({
        "id": "agy-turn-1",
        "status": "completed",
        "turnStartedAtMs": 1_000,
        "firstTokenAtMs": 1_400,
        "turnCompletedAtMs": 3_400,
        "items": [{
            "id": "agy-turn-1-user",
            "type": "userMessage",
            "content": [{ "type": "text", "text": "排查问题" }]
        }, {
            "id": "agy-turn-1-msg",
            "type": "agentMessage",
            "text": "已完成"
        }]
    })];
    let parsed = local_store::parse_transcript_jsonl(
        &[
            r#"{"type":"USER_INPUT","step_index":0,"created_at":"1970-01-01T00:00:01Z","content":"<USER_REQUEST>排查问题</USER_REQUEST>"}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"1970-01-01T00:00:01Z","model":"gemini-4-neon-xhigh","input_tokens":1000,"cache_read_tokens":9000,"output_tokens":200,"thinking":"step1","tool_calls":[{"name":"read_file","args":{"Path":"a.rs"}}]}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"1970-01-01T00:00:02Z","model":"gemini-4-neon-xhigh","input_tokens":1200,"cache_read_tokens":9500,"output_tokens":300,"content":"已完成"}"#,
        ]
        .join("\n"),
        "test",
    );
    assert_eq!(parsed.token_usage["modelContextWindow"], 1_048_576);
    sync_turn_usage_from_transcript(&mut saved_turns, &parsed.turns);
    let now = chrono::DateTime::parse_from_rfc3339("1970-01-01T00:01:04Z")
        .unwrap()
        .timestamp_millis() as u64;
    let metrics = projection::compute_session_metrics(
        &saved_turns,
        &parsed.token_usage,
        "gemini-4-neon",
        now,
    );
    assert_eq!(metrics["source"], "antigravity-acp");
    assert_eq!(metrics["turnId"], "agy-turn-1");
    assert_eq!(metrics["steps"], 2);
    assert_eq!(metrics["turnTokens"], 21_200);
    assert_eq!(metrics["totalTokens"], 21_200);
    assert_eq!(metrics["firstTokenMs"], 400);
    assert_eq!(metrics["durationMs"], 2_400);
    assert!(metrics["tokensPerSecond"].is_null());
    assert!(metrics["cacheHitRate"].as_f64().unwrap() <= 1.0);
    assert_eq!(metrics["cacheExpirySource"], "model-default");
    assert_eq!(
        metrics["cacheObservedAtMs"], 3_400,
        "缓存依据实际结束时间，不采用原生请求开始时间"
    );
    assert!(metrics["cacheRemainingMs"].as_u64().unwrap() > 0);
}

#[tokio::test]
async fn configured_context_window_updates_detail_metrics_and_closes_idle_runtime() {
    let (dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.model = "gemini-4-neon-high".into();
        c.turns = vec![json!({
            "id": "turn-1",
            "status": "completed",
            "_acpUsage": {
                "inputTokens": 120_000,
                "uncachedInputTokens": 20_000,
                "cachedReadTokens": 100_000,
                "outputTokens": 1_000,
                "totalTokens": 121_000
            }
        })]
        .into();
        c.token_usage = json!({
            "last": { "totalTokens": 120_000 },
            "modelContextWindow": 1_048_576,
            "modelContextWindowSource": { "kind": "native", "key": "acp.usage_update.size" }
        });
    }
    // 未设置 contextWindow 时保留原生 1M 上下文窗口。
    let before = ag
        .detail_authorized("antigravity-audit", Some(&auth))
        .await
        .unwrap();
    assert_eq!(
        before["thread"]["tokenUsage"]["modelContextWindow"],
        1_048_576
    );

    // 设置实例 contextWindow = 600,000 后，detail 与 session_metrics 均按 min(600k, 1M) = 600k 显示。
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({
            "instances": { "antigravity:local": { "contextWindow": 600_000 } }
        }))
        .unwrap(),
    )
    .unwrap();
    let after = ag
        .detail_authorized("antigravity-audit", Some(&auth))
        .await
        .unwrap();
    assert_eq!(after["thread"]["tokenUsage"]["modelContextWindow"], 600_000);
    assert_eq!(
        after["thread"]["tokenUsage"]["modelContextWindowSource"]["kind"],
        "instance-setting"
    );
    let metrics = ag.session_metrics("antigravity-audit").await.unwrap();
    assert_eq!(metrics["modelContextWindow"], 600_000);

    // 切到原生 200k 模型时，取 min(600k, 200k) = 200k，不误显示为 600k。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.model = "claude-sonnet-4-6".into();
        c.token_usage["modelContextWindow"] = json!(200_000);
    }
    let small_model = ag
        .detail_authorized("antigravity-audit", Some(&auth))
        .await
        .unwrap();
    assert_eq!(
        small_model["thread"]["tokenUsage"]["modelContextWindow"],
        200_000
    );

    // 切回 1M 模型并清空 contextWindow 后，恢复原生 1M（未丢失原窗口）。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.model = "gemini-4-neon-high".into();
        c.token_usage["modelContextWindow"] = json!(1_048_576);
    }
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({ "instances": { "antigravity:local": {} } })).unwrap(),
    )
    .unwrap();
    let cleared = ag
        .detail_authorized("antigravity-audit", Some(&auth))
        .await
        .unwrap();
    assert_eq!(
        cleared["thread"]["tokenUsage"]["modelContextWindow"],
        1_048_576
    );

    // on_context_settings_changed 应关闭空闲 runtime，避免沿用旧 AGY_CLI_AUTO_COMPACT_OVERRIDE 环境变量。
    assert!(ag.runtimes.lock().await.contains_key("antigravity-audit"));
    ag.on_context_settings_changed("antigravity:local").await;
    assert!(!ag.runtimes.lock().await.contains_key("antigravity-audit"));
    rt.client.close().await;
}

#[tokio::test]
async fn managed_session_appends_and_updates_external_cli_turns_preserving_managed_prefix() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let id = AUDIT_THREAD_ID;

    // 构造真实混合场景：第 1 轮含引导消息，第 2 轮重复同一文本且失败，第 3 轮普通完成，之后在外部 CLI 续聊 2 轮。
    let rows_v1 = [
        json!({"step_index":10,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:20:00Z","content":"<USER_REQUEST>\n安装程序优化\n</USER_REQUEST>"}),
        json!({"step_index":11,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T02:20:05Z","model":"gemini-4-neon","content":"处理中"}),
        json!({"step_index":12,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:30:05Z","content":"<USER_REQUEST>\n离线升级\n</USER_REQUEST>"}),
        json!({"step_index":13,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:30:18Z","content":"<USER_REQUEST>\n离线升级\n</USER_REQUEST>"}),
        json!({"step_index":14,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:36:23Z","content":"<USER_REQUEST>\n给我命令行\n</USER_REQUEST>"}),
        json!({"step_index":15,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T02:36:52Z","model":"gemini-4-neon","content":"agy --resume audit"}),
        json!({"step_index":20,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T02:38:05Z","content":"<USER_REQUEST>\n可以继续了\n</USER_REQUEST>"}),
        json!({"step_index":21,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T02:38:10Z","model":"gemini-4-neon","content":"命令行第一步完成"}),
        json!({"step_index":30,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T04:13:46Z","content":"<USER_REQUEST>\n完成了吗\n</USER_REQUEST>"}),
        json!({"step_index":31,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:13:50Z","model":"gemini-4-neon","input_tokens":100,"cache_read_tokens":200,"output_tokens":50,"content":"已完成"}),
    ];
    let path = write_transcript_rows(dir.path(), "audit", "transcript_full.jsonl", &rows_v1);
    let (_, mtime_v1, len_v1) =
        local_store::find_local_transcript_file(dir.path(), "audit").unwrap();

    let ts = rfc3339_ms;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.discovered = false;
        c.history_loaded = true;
        // 模拟旧版 v4 已缓存当前文件的 mtime/len 但尚未补回外部轮次的状态，验证版本升级会自动回补。
        c.local_projection_version = 4;
        c.local_transcript_mtime_ms = mtime_v1;
        c.local_transcript_len = len_v1;
        c.updated_at = ts("2026-12-01T02:37:04Z");
        c.edit_history_head = "agy-head-3".into();
        c.turns = vec![
            json!({
                "id": "agy-turn-1",
                "status": "interrupted",
                "turnStartedAtMs": ts("2026-12-01T02:20:00Z") + 200,
                "turnCompletedAtMs": ts("2026-12-01T02:30:10Z"),
                "items": [
                    {"id":"agy-turn-1-user","type":"userMessage","sentAtMs":ts("2026-12-01T02:20:00Z") + 200,"content":[{"type":"text","text":"安装程序优化"}]},
                    {"id":"agy-turn-1-steer-1","type":"userMessage","sentAtMs":ts("2026-12-01T02:28:00Z"),"content":[{"type":"text","text":"离线升级"}]}
                ]
            }),
            json!({
                "id": "agy-turn-2",
                "status": "failed",
                "turnStartedAtMs": ts("2026-12-01T02:30:18Z") + 500,
                "turnCompletedAtMs": ts("2026-12-01T02:32:59Z"),
                "error": {"source":"antigravity","nativeMessage":"ACP exited"},
                "items": [
                    {"id":"agy-turn-2-user","type":"userMessage","sentAtMs":ts("2026-12-01T02:30:18Z") + 500,"content":[{"type":"text","text":"离线升级"}]}
                ]
            }),
            json!({
                "id": "agy-turn-3",
                "status": "completed",
                "turnStartedAtMs": ts("2026-12-01T02:36:22Z") + 900,
                "turnCompletedAtMs": ts("2026-12-01T02:37:04Z"),
                "items": [
                    {"id":"agy-turn-3-user","type":"userMessage","sentAtMs":ts("2026-12-01T02:36:22Z") + 900,"content":[{"type":"text","text":"给我命令行"}]},
                    {"id":"agy-turn-3-msg","type":"agentMessage","text":"agy --resume audit"}
                ]
            }),
        ].into();
    }

    assert!(ag.runtimes.lock().await.contains_key(id));
    let c0 = ag.conversation(id).await.unwrap();
    let synced = ag
        .sync_local_transcript_from_root(id, c0, dir.path().to_path_buf())
        .await;
    assert!(synced, "v4 缓存升级到 v5 后必须触发重读并补回外部轮次");
    assert!(
        !ag.runtimes.lock().await.contains_key(id),
        "外部新增轮次后应关闭旧的空闲 ACP runtime"
    );
    let c1 = ag.conversation(id).await.unwrap();
    assert_eq!(c1.turns.len(), 5, "3 条托管轮次 + 2 条 CLI 新增轮次");
    assert_eq!(c1.turns[0]["id"], "agy-turn-1");
    assert_eq!(c1.turns[1]["id"], "agy-turn-2");
    assert_eq!(
        c1.turns[1]["error"]["nativeMessage"], "ACP exited",
        "保留原有托管错误"
    );
    assert_eq!(c1.turns[2]["id"], "agy-turn-3");
    assert_eq!(c1.turns[3]["id"], "agy-local-turn-20");
    assert_eq!(c1.turns[4]["id"], "agy-local-turn-30");
    assert_eq!(c1.updated_at, ts("2026-12-01T04:13:50Z"));
    assert_ne!(c1.edit_history_head, "agy-head-3");

    // 外部 CLI 在 step 30 继续补充回复并新增 step 40：尾部应就地更新并继续追加。
    let mut rows_v2 = rows_v1.to_vec();
    rows_v2.push(json!({"step_index":32,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:14:10Z","model":"gemini-4-neon","content":"补充说明"}));
    rows_v2.push(json!({"step_index":40,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T04:15:00Z","content":"<USER_REQUEST>\n再查一次\n</USER_REQUEST>"}));
    rows_v2.push(json!({"step_index":41,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:15:05Z","model":"gemini-4-neon","content":"核对完毕"}));
    write_jsonl_rows(&path, &rows_v2);
    let synced2 = ag
        .sync_local_transcript_from_root(id, c1, dir.path().to_path_buf())
        .await;
    assert!(synced2);
    let c2 = ag.conversation(id).await.unwrap();
    assert_eq!(c2.turns.len(), 6);
    assert_eq!(c2.turns[4]["id"], "agy-local-turn-30");
    assert!(
        c2.turns[4]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["text"] == "补充说明"),
        "尾部未完结的外部轮次应同步最新追加回复"
    );
    assert_eq!(c2.turns[5]["id"], "agy-local-turn-40");
    assert_eq!(c2.updated_at, ts("2026-12-01T04:15:05Z"));

    // 交替执行：回到 Elves 发托管轮 agy-turn-4，随后又去 CLI 续聊 step 60。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.turns.push(json!({
            "id": "agy-turn-4",
            "status": "completed",
            "turnStartedAtMs": ts("2026-12-01T04:16:00Z"),
            "turnCompletedAtMs": ts("2026-12-01T04:16:10Z"),
            "items": [
                {"id":"agy-turn-4-user","type":"userMessage","sentAtMs":ts("2026-12-01T04:16:00Z"),"content":[{"type":"text","text":"Elves 接回"}]},
                {"id":"agy-turn-4-msg","type":"agentMessage","text":"已接回"}
            ]
        }));
    }
    let mut rows_v3 = rows_v2;
    rows_v3.push(json!({"step_index":50,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T04:16:00Z","content":"<USER_REQUEST>\nElves 接回\n</USER_REQUEST>"}));
    rows_v3.push(json!({"step_index":51,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:16:09Z","model":"gemini-4-neon","content":"已接回"}));
    rows_v3.push(json!({"step_index":60,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T04:18:00Z","content":"<USER_REQUEST>\n又去命令行了\n</USER_REQUEST>"}));
    rows_v3.push(json!({"step_index":61,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T04:18:06Z","model":"gemini-4-neon","content":"命令行再续"}));
    write_jsonl_rows(&path, &rows_v3);
    let c3_before = ag.conversation(id).await.unwrap();
    assert!(
        ag.sync_local_transcript_from_root(id, c3_before, dir.path().to_path_buf())
            .await
    );
    let c3 = ag.conversation(id).await.unwrap();
    let ids: Vec<&str> = c3.turns.iter().filter_map(|t| t["id"].as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "agy-turn-1",
            "agy-turn-2",
            "agy-turn-3",
            "agy-local-turn-20",
            "agy-local-turn-30",
            "agy-local-turn-40",
            "agy-turn-4",
            "agy-local-turn-60",
        ]
    );
    rt.client.close().await;
}

#[test]
fn sync_local_turns_handles_manual_compact_unflushed_failure_and_inherited_history() {
    let mk_conv = |turns: Vec<Value>, discovered: bool| {
        sync_test_conversation("antigravity-edge", "edge", turns, discovered)
    };

    // 1) 已发现会话含手动 /compact（带实测耗时与指定模型），之后在 CLI 续聊一轮。
    let mut compact_conv = mk_conv(
        vec![
            json!({"id":"agy-local-turn-0","status":"completed","createdAt":10_000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"hi"}]}]}),
            json!({"id":"agy-compact-turn-1","status":"completed","turnStartedAtMs":20_000,"turnCompletedAtMs":25_000,"items":[{
                "id":"c1","type":"contextCompaction","source":"manual","durationMs":5000,
                "compactionDurationSource":"observed","compactionModel":"gemini-4-flash","compactionModelSource":"specified"
            }]}),
        ],
        true,
    );
    let parsed_after_compact = vec![
        json!({"id":"agy-local-turn-0","status":"completed","createdAt":10_000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"hi"}]}]}),
        json!({"id":"agy-local-compact-turn-3","status":"completed","createdAt":20_000,"turnStartedAtMs":20_000,"items":[{"id":"lc3","type":"contextCompaction","source":"manual"}]}),
        json!({"id":"agy-local-turn-5","status":"completed","createdAt":30_000,"turnStartedAtMs":30_000,"completedAt":31_000,"items":[{"id":"u5","type":"userMessage","content":[{"type":"text","text":"CLI 续聊"}]}]}),
    ];
    let out = compact_conv.sync_local_turns(parsed_after_compact, &[]);
    assert!(out.tail_changed);
    assert_eq!(out.latest_external_at_ms, 31_000);
    assert_eq!(compact_conv.turns.len(), 3);
    assert_eq!(compact_conv.turns[1]["id"], "agy-compact-turn-1");
    assert_eq!(compact_conv.turns[1]["items"][0]["durationMs"], 5000);
    assert_eq!(compact_conv.turns[2]["id"], "agy-local-turn-5");

    // 2) 末轮 429 拒绝未落盘（且带重启收尾写入的更晚 item.completedAtMs）：未续聊不重复追加，之后 CLI 续聊仅追加晚于水线的新轮。
    let mut failed_conv = mk_conv(
        vec![
            json!({"id":"agy-turn-1","status":"completed","turnStartedAtMs":10_000,"turnCompletedAtMs":12_000,"items":[{"id":"u1","type":"userMessage","sentAtMs":10_000,"content":[{"type":"text","text":"第一轮"}]}]}),
            json!({"id":"agy-turn-2","status":"failed","turnStartedAtMs":20_000,"turnCompletedAtMs":21_000,"error":{"nativeMessage":"RESOURCE_EXHAUSTED"},"items":[{"id":"tool","type":"commandExecution","completedAtMs":99_000}]}),
        ],
        false,
    );
    let only_old = vec![
        json!({"id":"agy-local-turn-1","status":"completed","createdAt":10_000,"turnStartedAtMs":10_000,"items":[{"id":"u1","type":"userMessage","content":[{"type":"text","text":"第一轮"}]}]}),
    ];
    assert!(
        !failed_conv
            .sync_local_turns(only_old.clone(), &[])
            .tail_changed
    );
    assert_eq!(failed_conv.turns.len(), 2);

    let mut with_cli = only_old;
    with_cli.push(json!({"id":"agy-local-turn-8","status":"completed","createdAt":30_000,"turnStartedAtMs":30_000,"completedAt":32_000,"items":[{"id":"u8","type":"userMessage","content":[{"type":"text","text":"CLI 新轮"}]}]}));
    let out2 = failed_conv.sync_local_turns(with_cli, &[]);
    assert!(out2.tail_changed);
    assert_eq!(failed_conv.turns.len(), 3);
    assert_eq!(
        failed_conv.turns[1]["error"]["nativeMessage"],
        "RESOURCE_EXHAUSTED"
    );
    assert_eq!(failed_conv.turns[2]["id"], "agy-local-turn-8");

    // 3) 历史编辑后（仅含继承旧轮次 + 新原生会话 1 轮托管），新原生会话经 CLI 续聊只追加新轮，不破坏继承历史。
    let mut edited_conv = mk_conv(
        vec![
            json!({"id":"agy-turn-old","status":"completed","_agyInheritedHistory":true,"turnStartedAtMs":50_000,"items":[{"id":"uo","type":"userMessage","sentAtMs":50_000,"content":[{"type":"text","text":"旧历史"}]}]}),
            json!({"id":"agy-turn-edited","status":"completed","turnStartedAtMs":60_000,"turnCompletedAtMs":62_000,"items":[{"id":"ue","type":"userMessage","sentAtMs":60_000,"content":[{"type":"text","text":"编辑后发送"}]}]}),
        ],
        false,
    );
    let new_native_parsed = vec![
        json!({"id":"agy-local-turn-0","status":"completed","createdAt":60_000,"turnStartedAtMs":60_000,"items":[{"id":"u0","type":"userMessage","content":[{"type":"text","text":"编辑后发送"}]}]}),
        json!({"id":"agy-local-turn-2","status":"completed","createdAt":70_000,"turnStartedAtMs":70_000,"completedAt":72_000,"items":[{"id":"u2","type":"userMessage","content":[{"type":"text","text":"新原生 CLI 续聊"}]}]}),
    ];
    assert!(
        edited_conv
            .sync_local_turns(new_native_parsed, &[])
            .tail_changed
    );
    assert_eq!(edited_conv.turns.len(), 3);
    assert_eq!(edited_conv.turns[0]["id"], "agy-turn-old");
    assert_eq!(edited_conv.turns[1]["id"], "agy-turn-edited");
    assert_eq!(edited_conv.turns[2]["id"], "agy-local-turn-2");
}

#[tokio::test]
async fn history_turn_items_scope_returns_single_turn_and_validates_cursor() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let id = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.turns = vec![
            json!({
                "id": "agy-turn-first",
                "status": "completed",
                "items": [{
                    "id": "agy-turn-first-user",
                    "type": "userMessage",
                    "content": [{"type": "text", "text": "第一轮"}]
                }]
            }),
            json!({
                "id": "agy-turn-image",
                "status": "interrupted",
                "items": [{
                    "id": "agy-turn-image-user",
                    "type": "userMessage",
                    "content": [
                        {"type": "text", "text": "这个是什么问题"},
                        {"type": "image", "url": "data:image/png;base64,iVBORw0KGgo="}
                    ]
                }]
            }),
        ]
        .into();
    }

    let res = ag
        .history_authorized(
            &json!({"threadId": id, "turnId": "agy-turn-image", "itemCursor": null}),
            None,
        )
        .await
        .unwrap();
    assert_eq!(res["scope"], "items");
    assert_eq!(res["threadId"], id);
    assert_eq!(res["turnId"], "agy-turn-image");
    assert_eq!(res["itemsComplete"], true);
    assert!(res["itemsNextCursor"].is_null());
    let items = res["data"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "agy-turn-image-user");
    assert_eq!(
        items[0]["content"][1]["url"],
        "data:image/png;base64,iVBORw0KGgo="
    );

    // 未知轮次、空轮次标识与非空消息游标均明确报错。
    assert!(
        ag.history_authorized(&json!({"threadId": id, "turnId": "missing-turn"}), None)
            .await
            .is_err()
    );
    assert!(
        ag.history_authorized(&json!({"threadId": id, "turnId": ""}), None)
            .await
            .is_err()
    );
    assert!(
        ag.history_authorized(
            &json!({"threadId": id, "turnId": "agy-turn-image", "itemCursor": "cursor-1"}),
            None,
        )
        .await
        .is_err()
    );
    rt.client.close().await;
}

#[tokio::test]
async fn finish_turn_preserves_last_context_usage_instead_of_overwriting_with_turn_cumulative_prompt_usage()
 {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let id = "antigravity-context-preserve-1";
    let turn_id = "agy-turn-1";
    {
        let mut conv = test_conversation(id, "context-preserve-1", default_local_env_config());
        conv.cwd = r"C:\work".into();
        conv.title = "上下文保护测试".into();
        conv.model = "gemini-4-neon".into();
        conv.effort = "xhigh".into();
        conv.permission_mode = Some("bypassPermissions".into());
        conv.permission_revision = 1;
        conv.available_modes = vec!["default".into(), "bypassPermissions".into()];
        conv.edit_history_head = "agy-head-1".into();
        conv.token_usage = native_1m_token_usage(349_666, Some(349_666));
        conv.active_turn_id = Some(turn_id.into());
        conv.turns = vec![json!({
            "id": turn_id,
            "status": "inProgress",
            "turnStartedAtMs": 1_000,
            "items": [{
                "id": "u1",
                "type": "userMessage",
                "content": [{"type": "text", "text": "五步任务"}]
            }]
        })]
        .into();
        ag.saved.lock().await.conversations.insert(id.into(), conv);
    }

    // 流式快照不必携带上下文；正常结束时由最终回执校正（包括向下校正），不是相加或取大值。
    ag.handle_session_update(
        id,
        &json!({"sessionUpdate":"usage_update",
        "_meta":{"antigravity":{"turnUsage":{"inputTokens":1_800_000,"cachedReadTokens":0,
        "outputTokens":123,"totalTokens":1_800_123}}}}),
    )
    .await;
    assert_eq!(
        ag.conversation(id).await.unwrap().turns[0]["_acpUsage"]["totalTokens"],
        1_800_123
    );
    // 模拟多步轮次结束：PromptResponse.usage 返回整轮 5 步总和 1,727,496（不含 used/size）。
    ag.finish_turn(
        id,
        turn_id,
        Ok(json!({
            "stopReason": "end_turn",
            "usage": {
                "inputTokens": 14_023,
                "cachedReadTokens": 1_707_895,
                "outputTokens": 5_578,
                "totalTokens": 1_727_496
            }
        })),
    )
    .await;

    let conv = ag.conversation(id).await.unwrap();
    assert_eq!(
        conv.token_usage["last"]["totalTokens"], 349_666,
        "整轮累计 PromptResponse.usage 不得覆盖最后一次请求上下文占用"
    );
    assert_eq!(conv.token_usage["modelContextWindow"], 1_048_576);
    assert_eq!(
        conv.turns[0]["_acpUsage"]["totalTokens"], 1_727_496,
        "底栏累计统计仍须保留完整整轮 PromptResponse.usage"
    );
}

#[tokio::test]
async fn session_metrics_syncs_context_usage_when_idle_and_skips_when_active_or_post_checkpoint() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini");
    let native_id = "context-poll-sync-1";
    let transcript_path = transcript_logs_dir(&gemini_root, native_id).join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"2026-12-01T04:00:00Z\",\"content\":\"hi\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"2026-12-01T04:00:01Z\",\"model\":\"gemini-4-neon-xhigh\",\"input_tokens\":100,\"cache_read_tokens\":200,\"output_tokens\":50}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":2,\"created_at\":\"2026-12-01T04:00:05Z\",\"model\":\"gemini-4-neon-xhigh\",\"input_tokens\":200,\"cache_read_tokens\":300,\"output_tokens\":60}\n"
        ),
    )
    .unwrap();

    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let id = "antigravity-context-poll-sync-1";
    {
        let mut conv = test_conversation(id, native_id, default_local_env_config());
        conv.cwd = r"C:\work".into();
        conv.title = "转录同步测试".into();
        conv.model = "gemini-4-neon".into();
        conv.effort = "xhigh".into();
        conv.permission_revision = 1;
        conv.edit_history_head = "agy-head-1".into();
        conv.token_usage = native_1m_token_usage(999, None);
        conv.active_turn_id = Some("agy-turn-active".into());
        conv.turns = vec![json!({
            "id": "agy-turn-active",
            "status": "inProgress",
            "turnStartedAtMs": 1_000,
            "items": []
        })]
        .into();
        ag.saved.lock().await.conversations.insert(id.into(), conv);
    }

    // 1) Elves 托管执行中：统计轮询不能用滞后的本地转录覆写实时 ACP usage_update（999）。
    let active_conv = ag.conversation(id).await.unwrap();
    let _ = ag
        .session_metrics_from_root(active_conv, Some(gemini_root.clone()))
        .await
        .unwrap();
    assert_eq!(
        ag.conversation(id).await.unwrap().token_usage["last"]["totalTokens"],
        999
    );

    // 2) 空闲/外部推进状态：统计轮询同步最新末步单次占用（560，而非两步之和 910），且保留原生窗口来源。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(id).unwrap();
        conv.active_turn_id = None;
        conv.turns[0]["status"] = json!("completed");
    }
    let idle_conv = ag.conversation(id).await.unwrap();
    let _ = ag
        .session_metrics_from_root(idle_conv, Some(gemini_root.clone()))
        .await
        .unwrap();
    let synced = ag.conversation(id).await.unwrap();
    assert_eq!(synced.token_usage["last"]["totalTokens"], 560);
    assert_eq!(synced.token_usage["modelContextWindow"], 1_048_576);
    assert_eq!(
        synced.token_usage["modelContextWindowSource"]["kind"],
        "native"
    );

    // 3) 自动压缩后没有新步骤时，先使旧值失效；同一检查点重读不能再抹掉后来的实时占用。
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&transcript_path)
            .unwrap();
        writeln!(
            f,
            "{{\"type\":\"CHECKPOINT\",\"source\":\"SYSTEM\",\"status\":\"DONE\",\"step_index\":3,\"created_at\":\"2026-12-01T04:00:10Z\",\"content\":\"# Resuming from a compaction\"}}"
        )
        .unwrap();
    }
    ag.session_metrics_from_root(synced, Some(gemini_root.clone()))
        .await
        .unwrap();
    let unknown = ag.conversation(id).await.unwrap();
    assert!(unknown.token_usage["last"]["totalTokens"].is_null());
    assert_eq!(unknown.token_usage["modelContextWindow"], 1_048_576);
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(id).unwrap();
        conv.token_usage["last"]["totalTokens"] = json!(24_000);
        conv.observed_usage_step = None;
    }
    let post_cp_conv = ag.conversation(id).await.unwrap();
    let _ = ag
        .session_metrics_from_root(post_cp_conv, Some(gemini_root.clone()))
        .await
        .unwrap();
    assert_eq!(
        ag.conversation(id).await.unwrap().token_usage["last"]["totalTokens"],
        24_000,
        "自动压缩检查点之后尚无新模型调用时，不得把上下文回退到压缩前步数"
    );
    // 同一次增量读取先发现压缩、再发现新请求：执行中也要直接显示末次请求，不能停留在旧占用。
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&transcript_path)
            .unwrap();
        for row in [
            json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":4,"created_at":"2026-12-01T04:00:20Z"}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":5,"created_at":"2026-12-01T04:00:21Z",
                "model":"gemini-4-neon-xhigh","input_tokens":3_000,"cache_read_tokens":500,"output_tokens":200}),
        ] {
            writeln!(f, "{row}").unwrap();
        }
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(id).unwrap();
        conv.active_turn_id = Some("agy-turn-active".into());
        conv.turns[0]["status"] = json!("inProgress");
    }
    ag.session_metrics_from_root(
        ag.conversation(id).await.unwrap(),
        Some(gemini_root.clone()),
    )
    .await
    .unwrap();
    assert_eq!(
        ag.conversation(id).await.unwrap().token_usage["last"]["totalTokens"],
        3_700
    );
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&transcript_path)
            .unwrap();
        writeln!(f, "{}", json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":6,"created_at":"2026-12-01T04:00:30Z"})).unwrap();
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(id).unwrap();
        conv.active_turn_id = None;
        conv.turns[0]["status"] = json!("completed");
    }
    ag.sync_local_transcript_from_root(id, ag.conversation(id).await.unwrap(), gemini_root)
        .await;
    assert!(ag.conversation(id).await.unwrap().token_usage["last"]["totalTokens"].is_null());
}

#[tokio::test]
async fn agy_displayed_turn_projects_real_timestamps_and_skips_streaming_or_replay() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let id = "antigravity-ts-display";
    {
        let mut conv = test_conversation(id, "native-ts-display", default_local_env_config());
        conv.cwd = dir.path().to_string_lossy().into_owned();
        conv.title = "时间展示测试".into();
        conv.model = "gemini-3-pro".into();
        conv.permission_revision = 1;
        conv.created_at = 1_700_000_000_000;
        conv.updated_at = 1_700_000_010_000;
        ag.saved
            .lock()
            .await
            .conversations
            .insert(id.to_owned(), conv);
    }
    let conv = ag.conversation(id).await.unwrap();

    // 1) 流式进行中：用户消息有 sentAtMs，流式 agentMessage 不提前投影 sentAtMs。
    let streaming = conv.displayed_turn(&json!({
        "id": "agy-turn-live",
        "status": "inProgress",
        "turnStartedAtMs": 1_700_000_001_000u64,
        "items": [
            { "id": "u-live", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "你好" }] },
            { "id": "a-live", "type": "agentMessage", "status": "inProgress", "startedAtMs": 1_700_000_002_000u64, "text": "正在回复" },
        ]
    }));
    assert_eq!(streaming["items"][0]["sentAtMs"], 1_700_000_001_000u64);
    assert_eq!(streaming["items"][0]["messageMetadata"]["editable"], false);
    assert!(streaming["items"][1].get("sentAtMs").is_none());

    // 2) 旧版已落盘托管轮次（升级前未写 item.sentAtMs）：自动从 startedAtMs / turnCompletedAtMs 恢复；async 保持隐藏。
    let legacy_started = conv.displayed_turn(&json!({
        "id": "agy-turn-legacy-1",
        "status": "completed",
        "turnStartedAtMs": 1_700_000_010_000u64,
        "turnCompletedAtMs": 1_700_000_015_000u64,
        "items": [
            { "id": "u-1", "type": "userMessage", "content": [{ "type": "text", "text": "旧轮次 1" }] },
            { "id": "a-1", "type": "agentMessage", "status": "completed", "startedAtMs": 1_700_000_012_000u64, "text": "有 startedAtMs" },
            { "id": "a-async", "type": "agentMessage", "delivery": "async", "status": "completed", "startedAtMs": 1_700_000_013_000u64, "text": "后台通知" },
        ]
    }));
    assert_eq!(legacy_started["items"][0]["sentAtMs"], 1_700_000_010_000u64);
    assert_eq!(legacy_started["items"][1]["sentAtMs"], 1_700_000_012_000u64);
    assert!(legacy_started["items"][2].get("sentAtMs").is_none());

    let legacy_turn_end = conv.displayed_turn(&json!({
        "id": "agy-turn-legacy-2",
        "status": "completed",
        "turnStartedAtMs": 1_700_000_020_000u64,
        "turnCompletedAtMs": 1_700_000_026_000u64,
        "items": [
            { "id": "u-2", "type": "userMessage", "content": [{ "type": "text", "text": "旧轮次 2" }] },
            { "id": "a-2", "type": "agentMessage", "status": "completed", "text": "仅有轮次完成时间" },
        ]
    }));
    assert_eq!(
        legacy_turn_end["items"][1]["sentAtMs"],
        1_700_000_026_000u64
    );

    // 3) ACP session/load 无时间戳回放轮次：剥离内部标记且绝不投影伪造时间。
    let replayed_turns = projection::collect_replay_turns(
        &[
            json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "回放问" } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "回放答" } }),
        ],
        1_799_999_999_000,
    );
    let displayed_replay = conv.displayed_turn(&replayed_turns[0]);
    assert!(
        displayed_replay
            .get("_agyReplayedWithoutTimestamps")
            .is_none()
    );
    assert!(displayed_replay["items"][0].get("sentAtMs").is_none());
    assert!(displayed_replay["items"][1].get("sentAtMs").is_none());
}

#[tokio::test]
async fn antigravity_detail_history_fingerprint_and_page_limit() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    // 隔离宿主机真实 ~/.gemini 目录，避免测试触及开发者本机数据。
    *ag.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
    let id = "agy-12345678-1234-4123-8123-123456789abc";
    let turns: Vec<Value> = (1..=6)
        .map(|i| {
            json!({
                "id": format!("agy-turn-{i}"),
                "status": "completed",
                "items": [
                    {
                        "id": format!("agy-user-{i}"),
                        "type": "userMessage",
                        "status": "completed",
                        "content": [{ "type": "text", "text": format!("问题 {i}") }]
                    },
                    {
                        "id": format!("agy-msg-{i}"),
                        "type": "agentMessage",
                        "status": "completed",
                        "text": format!("回复 {i}")
                    }
                ]
            })
        })
        .collect();
    {
        let mut conv = test_conversation(
            id,
            "12345678-1234-4123-8123-123456789abc",
            default_local_env_config(),
        );
        conv.cwd = dir.path().to_string_lossy().into_owned();
        conv.title = "指纹与轻分页测试".into();
        conv.model = "gemini-4-neon".into();
        conv.effort = "high".into();
        conv.permission_revision = 1;
        conv.created_at = 1_700_000_000_000;
        conv.updated_at = 1_700_000_060_000;
        conv.turns = turns.into();
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(id.to_owned(), conv);
        ag.persist_locked(&mut saved, Some(id)).await.unwrap();
    }

    // 1) detail_authorized 返回与展示出口对齐的完整 historyFingerprint（含 UTF-16 长度与非终态计数）
    let detail = ag.detail_authorized(id, None).await.unwrap();
    let fp = &detail["thread"]["historyFingerprint"];
    assert_eq!(fp["turnCount"], 6);
    assert_eq!(fp["latestTurnId"], "agy-turn-6");
    assert_eq!(fp["latestTurnStatus"], "completed");
    assert_eq!(fp["latestItemCount"], 2);
    assert_eq!(fp["latestItemId"], "agy-msg-6");
    assert_eq!(fp["latestItemStatus"], "completed");
    assert_eq!(fp["incompleteItemCount"], 0);
    assert_eq!(fp["latestItemContentLen"], "回复 6".encode_utf16().count());
    assert_eq!(fp["truncatable"], false);

    // 2) history_authorized 首屏 limit=4 返回最近 4 轮且游标衔接剩余 2 轮；非法 limit 返回 400
    let first = ag
        .history_authorized(
            &json!({ "threadId": id, "cursor": Value::Null, "limit": 4 }),
            None,
        )
        .await
        .unwrap();
    let first_ids: Vec<&str> = first["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        first_ids,
        vec!["agy-turn-6", "agy-turn-5", "agy-turn-4", "agy-turn-3"]
    );
    assert_eq!(first["nextCursor"], "2");

    let second = ag
        .history_authorized(&json!({ "threadId": id, "cursor": "2" }), None)
        .await
        .unwrap();
    let second_ids: Vec<&str> = second["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert_eq!(second_ids, vec!["agy-turn-2", "agy-turn-1"]);
    assert!(second["nextCursor"].is_null());

    for bad in [json!(0), json!(-1), json!("4"), json!(true)] {
        assert!(
            ag.history_authorized(
                &json!({ "threadId": id, "cursor": Value::Null, "limit": bad }),
                None
            )
            .await
            .is_err(),
            "非法 limit {bad} 必须被拒绝"
        );
    }

    // 3) 未传 limit 保持默认 10 轮兼容旧调用
    let default_page = ag
        .history_authorized(&json!({ "threadId": id, "cursor": Value::Null }), None)
        .await
        .unwrap();
    assert_eq!(default_page["data"].as_array().unwrap().len(), 6);
    assert!(default_page["nextCursor"].is_null());

    // 4) 子智能体发现缓存真实命中、活跃态 has_live_subagents() 及 1500ms 短 TTL 失效验证
    let conv = ag.conversation(id).await.unwrap();
    let mem_sig = subagents::turns_subagent_signature(&conv.turns);
    let active_sentinel = subagents::ResolvedSubagent::test_sentinel(
        id,
        "12345678-1234-4123-8123-123456789abc",
        "active",
        None,
    );
    let active_discovery = subagents::ResolvedDiscovery {
        resolved: vec![active_sentinel],
        complete: true,
        error: None,
    };
    assert!(
        active_discovery.has_live_subagents(),
        "status=active 且 outcome=None 的子智能体必须被判定为活跃态"
    );
    let done_discovery = subagents::ResolvedDiscovery {
        resolved: vec![subagents::ResolvedSubagent::test_sentinel(
            id,
            "12345678-1234-4123-8123-123456789abc",
            "idle",
            Some("completed"),
        )],
        complete: true,
        error: None,
    };
    assert!(!done_discovery.has_live_subagents());

    {
        let mut cache = ag.subagent_discovery_cache.lock().await;
        cache.insert(
            id.to_owned(),
            CachedSubagentDiscovery {
                created_at: Instant::now(),
                last_accessed_at: Instant::now(),
                scan_seq: 1,
                parent_native_id: "12345678-1234-4123-8123-123456789abc".to_owned(),
                parent_turn_count: 6,
                parent_active: false,
                transcript_sig: None,
                summary_db_sig: 0,
                memory_subagents_sig: mem_sig,
                discovery: active_discovery,
            },
        );
    }
    // 1500ms 内应真实命中返回 sentinel 子代理
    let hit = ag.discover_resolved_subagents(&conv, None).await.unwrap();
    assert_eq!(
        hit.resolved.len(),
        1,
        "TTL 内应真实命中缓存返回 sentinel 子代理"
    );

    // 超过 1500ms 后活跃态缓存自动失效并触发重扫（测试隔离目录无子转录 -> 空列表）
    {
        let mut cache = ag.subagent_discovery_cache.lock().await;
        cache.get_mut(id).unwrap().created_at = Instant::now() - std::time::Duration::from_secs(2);
    }
    let expired = ag.discover_resolved_subagents(&conv, None).await.unwrap();
    assert!(
        expired.resolved.is_empty(),
        "活跃态或无父转录超过 1500ms 后必须失效重扫"
    );

    // 5) /rewind 缩减轮次后，缓存不得被旧 parent_turn_count 永久锁死，新扫描 scan_seq 更大应正常写回
    let mut rewound = conv.clone();
    rewound.turns.truncate(3);
    let rewound_res = ag
        .discover_resolved_subagents(&rewound, None)
        .await
        .unwrap();
    assert!(rewound_res.complete);
    {
        let cache = ag.subagent_discovery_cache.lock().await;
        let entry = cache.get(id).expect("缩轮后新扫描必须成功写回缓存");
        assert_eq!(
            entry.parent_turn_count, 3,
            "缩轮后的缓存条目必须更新为新的轮次数"
        );
    }

    // 6) turns_subagent_signature 必须覆盖 AGY collect_from_turns 实际读取的全部字段
    let base_turn = vec![json!({
        "id": "t1",
        "turnStartedAtMs": 1000,
        "items": [{
            "id": "call-1",
            "type": "dynamicToolCall",
            "tool": "invoke_subagent",
            "status": "completed",
            "displayStatus": "active",
            "displayName": "Worker",
            "_agySubagentNativeId": "child-1",
            "startedAtMs": 1000,
            "completedAtMs": 1200,
            "result": { "text": "Created" },
            "_acpRawOutput": "raw-1",
            "arguments": { "Role": "Worker", "Action": "kill", "Recipient": "child-1", "ConversationIds": ["child-1"] }
        }]
    })];
    let base_sig = subagents::turns_subagent_signature(&base_turn);
    let mut mutated_output = base_turn.clone();
    mutated_output[0]["items"][0]["result"]["text"] = json!("Created-2");
    assert_ne!(
        base_sig,
        subagents::turns_subagent_signature(&mutated_output)
    );
    let mut mutated_arg = base_turn.clone();
    mutated_arg[0]["items"][0]["arguments"]["Action"] = json!("kill_all");
    assert_ne!(base_sig, subagents::turns_subagent_signature(&mutated_arg));
    let mut mutated_native = base_turn.clone();
    mutated_native[0]["items"][0]["_agySubagentNativeId"] = json!("child-2");
    assert_ne!(
        base_sig,
        subagents::turns_subagent_signature(&mutated_native)
    );

    // 7) 并发 discover_resolved_subagents 单飞去重后 inflight 表必须清空无残留
    ag.subagent_discovery_cache.lock().await.remove(id);
    let (r1, r2) = tokio::join!(
        ag.discover_resolved_subagents(&rewound, None),
        ag.discover_resolved_subagents(&rewound, None),
    );
    assert!(r1.unwrap().complete);
    assert!(r2.unwrap().complete);
    assert!(
        ag.subagent_inflight.lock().unwrap().is_empty(),
        "并发单飞完成后 subagent_inflight 不得残留键"
    );
}

#[tokio::test]
async fn mark_read_short_circuits_when_already_read_and_shared_turns_cow() {
    // 1) SharedTurns：clone 零深拷贝共享 Arc，写入时按轮次写时复制（既有轮次 0 拷贝）互不干扰。
    let shared_a: SharedTurns = vec![json!({ "id": "t-1", "status": "completed" })].into();
    let mut shared_b = shared_a.clone();
    assert!(
        Arc::ptr_eq(shared_a.items_arc(), shared_b.items_arc()),
        "SharedTurns clone 必须共享底层 Arc 指针避免锁内深拷贝历史"
    );
    shared_b.push(json!({ "id": "t-2", "status": "completed" }));
    assert!(
        !Arc::ptr_eq(shared_a.items_arc(), shared_b.items_arc()),
        "写入时应触发外层指针数组写时复制"
    );
    assert!(
        Arc::ptr_eq(&shared_a.as_arcs()[0], &shared_b.as_arcs()[0]),
        "未修改的既有轮次必须保持同一 Arc 指针（按轮次共享 0 拷贝）"
    );
    assert_eq!(shared_a.len(), 1);
    assert_eq!(shared_b.len(), 2);

    // 2) 已读会话 markRead 幂等短路：不写盘也不广播 remote/sidebarChanged。
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
    let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
    let id = "agy-mark-read-idempotent";
    {
        let mut conv = test_conversation(
            id,
            "11111111-1111-4111-8111-111111111111",
            default_local_env_config(),
        );
        conv.cwd = dir.path().to_string_lossy().into_owned();
        conv.title = "已读幂等测试".into();
        conv.model = "gemini-4-neon".into();
        conv.effort = "high".into();
        conv.permission_revision = 1;
        conv.created_at = 1_700_000_000_000;
        conv.updated_at = 1_700_000_060_000;
        conv.turns = shared_a;
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(id.to_owned(), conv);
        ag.persist_locked(&mut saved, None).await.unwrap();
    }
    let before_changes = crate::storage::test_changes(dir.path());
    let mut events = auth.controller.tunnel.subscribe_events();

    let resp = ag
        .command("markRead", &json!({ "threadId": id }), &auth)
        .await
        .unwrap();
    assert_eq!(resp["ok"], true);
    assert_eq!(
        crate::storage::test_changes(dir.path()),
        before_changes,
        "已读 Antigravity 会话重复 markRead 不得触发写盘"
    );
    assert!(
        matches!(
            events.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ),
        "已读 Antigravity 会话重复 markRead 不得广播 remote/sidebarChanged"
    );

    // 未读会话仍须正常清除未读并写盘。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(id).unwrap().unread = true;
        ag.persist_locked(&mut saved, None).await.unwrap();
    }
    let after_unread = crate::storage::test_changes(dir.path());
    let resp_unread = ag
        .command("markRead", &json!({ "threadId": id }), &auth)
        .await
        .unwrap();
    assert_eq!(resp_unread["ok"], true);
    assert!(!ag.conversation(id).await.unwrap().unread);
    assert!(
        crate::storage::test_changes(dir.path()) > after_unread,
        "未读 Antigravity 会话 markRead 必须落盘清除未读"
    );
}

#[tokio::test]
async fn mark_unread_persists_broadcasts_rejects_side_and_active() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
    let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
    let _ = ag.controller.set(Arc::downgrade(&auth.controller));
    let mut events = auth.controller.tunnel.subscribe_events();

    let main_id = "antigravity-mark-unread-main";
    let side_id = "antigravity-mark-unread-side";
    {
        let mut main_conv = test_conversation(
            main_id,
            "22222222-2222-4222-8222-222222222222",
            default_local_env_config(),
        );
        main_conv.cwd = dir.path().to_string_lossy().into_owned();
        main_conv.title = "主会话标未读测试".into();
        main_conv.unread = false;

        let mut side_conv = test_conversation(
            side_id,
            "33333333-3333-4333-8333-333333333333",
            default_local_env_config(),
        );
        side_conv.cwd = dir.path().to_string_lossy().into_owned();
        side_conv.title = "侧边会话".into();
        side_conv.side = Some(SideConversationState {
            parent_id: main_id.to_owned(),
            parent_native_id: Some("22222222-2222-4222-8222-222222222222".to_owned()),
            ephemeral: false,
            anchor_user_turns: None,
            boundary_injected: false,
            fork_parent_latest_turn_ms: None,
            forked_at_ms: 1,
            closed: false,
            expired: false,
            idle_released: false,
            idle_release_unknown: false,
            native_cleaned: false,
            initial_title_applied: true,
            default_title_fallback: None,
        });

        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(main_id.to_owned(), main_conv);
        saved.conversations.insert(side_id.to_owned(), side_conv);
        ag.persist_locked(&mut saved, None).await.unwrap();
    }
    while events.try_recv().is_ok() {}

    // 1) 主会话标未读落盘、广播 reason="unread"，重开实例后持久保留。
    let before = crate::storage::test_changes(dir.path());
    let resp = ag
        .command("markUnread", &json!({ "threadId": main_id }), &auth)
        .await
        .unwrap();
    assert_eq!(resp["ok"], true);
    assert_eq!(resp["changed"], true);
    assert!(ag.conversation(main_id).await.unwrap().unread);
    assert!(crate::storage::test_changes(dir.path()) > before);
    let mut saw_unread_event = false;
    while let Ok(ev) = events.try_recv() {
        if ev["method"] == "remote/sidebarChanged"
            && ev["params"]["threadId"] == main_id
            && ev["params"]["reason"] == "unread"
        {
            saw_unread_event = true;
        }
    }
    assert!(
        saw_unread_event,
        "Antigravity markUnread 必须广播 reason=unread"
    );

    let reopened = Antigravity::open_for_test(dir.path()).unwrap();
    assert!(
        reopened.conversation(main_id).await.unwrap().unread,
        "重开服务后 Antigravity 手动未读必须持久保留"
    );

    // 2) 重复 markUnread 幂等短路。
    let after_first = crate::storage::test_changes(dir.path());
    let dup = ag
        .command("markUnread", &json!({ "threadId": main_id }), &auth)
        .await
        .unwrap();
    assert_eq!(dup["ok"], true);
    assert_eq!(dup["changed"], false);
    assert_eq!(crate::storage::test_changes(dir.path()), after_first);

    // 3) 侧边会话、待处理请求与执行中主会话一律拒绝（409）。
    let side_err = ag
        .command("markUnread", &json!({ "threadId": side_id }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        side_err
            .downcast_ref::<crate::ApiError>()
            .unwrap()
            .status_code(),
        409
    );

    ag.command("markRead", &json!({ "threadId": main_id }), &auth)
        .await
        .unwrap();
    assert!(!ag.conversation(main_id).await.unwrap().unread);

    let dummy_runtime = Arc::new(ActiveRuntime::standalone(
        acp::AcpClient::test_closed_writer(),
        "22222222-2222-4222-8222-222222222222".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    ag.requests.lock().await.insert(
        main_id.to_owned(),
        [(
            "req-agy-1".into(),
            PendingRequest {
                rpc_id: json!(7),
                runtime: dummy_runtime,
                turn_id: None,
                response_gate: Arc::new(tokio::sync::Mutex::new(())),
                kind: PendingRequestKind::Permission(projection::map_permission_request(
                    main_id,
                    "req-agy-1",
                    &json!({}),
                )),
            },
        )]
        .into_iter()
        .collect(),
    );
    let waiting_err = ag
        .command("markUnread", &json!({ "threadId": main_id }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        waiting_err
            .downcast_ref::<crate::ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    ag.requests.lock().await.remove(main_id);

    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(main_id).unwrap().active_turn_id = Some("turn-running".into());
    }
    let active_err = ag
        .command("markUnread", &json!({ "threadId": main_id }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        active_err
            .downcast_ref::<crate::ApiError>()
            .unwrap()
            .status_code(),
        409
    );
}
